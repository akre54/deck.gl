// deck.gl
// SPDX-License-Identifier: MIT
// Copyright (c) vis.gl contributors

import {Deck, OrthographicView} from '@deck.gl/core';
import {ScatterplotLayer} from '@deck.gl/layers';
import {GPUQueryExtension, getGPURowQuery} from '@deck.gl/proposals/layers';
import {Buffer, luma, type Device} from '@luma.gl/core';
import {webgpuAdapter} from '@luma.gl/core/webgpu';
import {Float32, Float64, Int32, Table, vectorFromArray, type RecordBatch} from 'apache-arrow';
import {queryLayerData} from '../../../modules/core/src/arrow/data-query';
import {prepareGPURowQuery} from '../../../modules/proposals/src/layers/gpu-query-extension/gpu-row-query';
import {afterEach, beforeEach, expect, test, vi} from 'vitest';

const SIZE = 128;
const QUERY = 'SELECT * FROM data WHERE value >= :minimum';

/** Rows after the four visible points, so a repeated column upload is easy to tell from controls. */
const PADDING_ROWS = 4096;

/** Four visible points and offscreen padding in two record batches. The third value is null. */
function makeTable(type: Float32 | Float64 = new Float32()): Table {
  const padding = new Array(PADDING_ROWS).fill(-1000);
  const table = new Table({
    x: vectorFromArray([16, 48, 80, 112, ...padding], new Float32()),
    value: vectorFromArray([1, 2, null, 4, ...padding], type)
  });
  return new Table(
    table.schema,
    [table.slice(0, 2), table.slice(2)].flatMap(slice => slice.batches as RecordBatch[])
  );
}

type TestLayerProps = {
  data?: Table;
  query?: string | null;
  parameters?: Record<string, unknown>;
  gpu?: boolean;
};

let device: Device;
let deck: Deck<OrthographicView>;
let container: HTMLDivElement;
let errors: Error[];

beforeEach(async context => {
  if (!navigator.gpu || !(await navigator.gpu.requestAdapter())) {
    context.skip();
  }
  container = document.createElement('div');
  container.style.cssText = `position:absolute;top:0;left:0;width:${SIZE}px;height:${SIZE}px`;
  document.body.append(container);
  device = await luma.createDevice({
    type: 'webgpu',
    adapters: [webgpuAdapter],
    createCanvasContext: {container, width: SIZE, height: SIZE, useDevicePixels: false}
  });
  (device.handle as GPUDevice).pushErrorScope('validation');
  errors = [];
  deck = new Deck({
    device,
    parent: container,
    width: SIZE,
    height: SIZE,
    useDevicePixels: false,
    views: new OrthographicView({flipY: true}),
    initialViewState: {target: [SIZE / 2, SIZE / 2, 0], zoom: 0},
    onError: error => errors.push(error)
  });
});

afterEach(async () => {
  if (!device) return;
  const validation = await (device.handle as GPUDevice).popErrorScope();
  deck.finalize();
  device.destroy();
  container.remove();
  expect(validation?.message ?? null).toBeNull();
  expect(errors).toEqual([]);
});

function makeLayer({data = makeTable(), query = QUERY, parameters, gpu = true}: TestLayerProps) {
  return new ScatterplotLayer({
    id: 'points',
    data,
    query,
    reactiveQueryParameters: parameters as any,
    getPosition: ((_: unknown, {index, data: table}: any) => [
      table.getChild('x').get(index),
      SIZE / 2
    ]) as any,
    getRadius: 10,
    radiusUnits: 'pixels',
    pickable: true,
    extensions: gpu ? [new GPUQueryExtension()] : []
  });
}

/** Renders the layer once its query has finished. */
async function render(props: TestLayerProps) {
  const layer = makeLayer(props);
  deck.setProps({layers: [layer]});
  await vi.waitFor(() => {
    expect(layer.isLoaded).toBe(true);
    expect(layer.needsUpdate(), 'the layer has applied the result').toBe(false);
  });
  await new Promise<void>(resolve => {
    deck.setProps({onAfterRender: () => resolve()});
    deck.redraw('test');
  });
  return layer;
}

/** Returns the sorted row indices of every point that can be picked. */
async function pickRows(): Promise<number[]> {
  const infos = await deck.pickObjectsAsync({x: 0, y: 0, width: SIZE, height: SIZE});
  return infos.map(info => info.index).sort((a, b) => a - b);
}

async function readUint32(buffer: Buffer, length: number): Promise<number[]> {
  const bytes = await buffer.readAsync(0, length * 4);
  return Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset, length));
}

test('a parameter change re-encodes the query without compiling or uploading the source', async () => {
  const data = makeTable();
  const layer = await render({data, parameters: {minimum: 2}});
  const query = getGPURowQuery(layer)!;
  expect(query, 'the query runs on the GPU').toBeTruthy();
  expect(layer.props.data, 'the layer keeps the source table').toBe(data);
  expect(await readUint32(query.selectionMask, 4)).toEqual([0, 1, 0, 1]);
  expect(await readUint32(query.selectedCount, 1)).toEqual([2]);
  expect(await readUint32(query.rowIndices, 2)).toEqual([1, 3]);
  expect(await pickRows(), 'picking returns source rows').toEqual([1, 3]);

  const positions = layer.getAttributeManager()!.getAttributes().instancePositions.getBuffer();
  const handle = device.handle as GPUDevice;
  const compileSpies = [
    vi.spyOn(handle, 'createShaderModule'),
    vi.spyOn(handle, 'createComputePipeline'),
    vi.spyOn(handle, 'createComputePipelineAsync'),
    vi.spyOn(handle, 'createRenderPipeline'),
    vi.spyOn(handle, 'createRenderPipelineAsync')
  ];
  const createBuffer = vi.spyOn(handle, 'createBuffer');
  const writeBuffer = vi.spyOn(handle.queue, 'writeBuffer');

  const next = await render({data, parameters: {minimum: 4}});

  for (const spy of compileSpies) {
    expect(spy, spy.getMockName()).not.toHaveBeenCalled();
  }
  // Includes the uniforms of the redraw. One column is more than 16 kB.
  const sizes = [
    ...createBuffer.mock.calls.map(([descriptor]) => descriptor.size),
    ...writeBuffer.mock.calls.map(([, , source, , size]) => size ?? source.byteLength)
  ];
  expect(Math.max(0, ...sizes)).toBeLessThan(PADDING_ROWS);
  vi.restoreAllMocks();

  expect(getGPURowQuery(next), 'the compiled query is reused').toBe(query);
  expect(await readUint32(query.selectionMask, 4)).toEqual([0, 0, 0, 1]);
  expect(await pickRows()).toEqual([3]);
  expect(next.getAttributeManager()!.getAttributes().instancePositions.getBuffer()).toBe(positions);
});

test('changing the SQL replaces the compiled query, and removing it shows every row', async () => {
  const data = makeTable();
  const first = getGPURowQuery(await render({data, parameters: {minimum: 2}}))!;
  const second = getGPURowQuery(
    await render({
      data,
      query: 'SELECT * FROM data WHERE value < :minimum',
      parameters: {minimum: 2}
    })
  )!;
  expect(second).not.toBe(first);
  expect(first.selectionMask.destroyed, 'the replaced query is released').toBe(true);
  expect(await pickRows()).toEqual([0]);

  const layer = await render({data, query: null});
  expect(getGPURowQuery(layer)).toBe(null);
  expect(second.selectionMask.destroyed).toBe(true);
  expect(await pickRows()).toEqual([0, 1, 2, 3]);

  const last = getGPURowQuery(await render({data, parameters: {minimum: 2}}))!;
  deck.setProps({layers: []});
  await vi.waitFor(() =>
    expect(last.selectionMask.destroyed, 'released with the layer').toBe(true)
  );
});

test.each([
  ['a Float64 column', makeTable(new Float64()), QUERY],
  ['a LIMIT', makeTable(), `${QUERY} LIMIT 10`],
  ['a projection', makeTable(), QUERY.replace('*', 'x, value')]
])('%s falls back to the CPU and still accepts parameters', async (_name, data, query) => {
  const layer = await render({data, query, parameters: {minimum: 2}});
  expect(getGPURowQuery(layer)).toBe(null);
  expect((layer.props.data as Table).numRows).toBe(2);
  expect(await pickRows(), 'picking returns result rows').toEqual([0, 1]);
  const next = await render({data, query, parameters: {minimum: 4}});
  await vi.waitFor(() => expect((next.props.data as Table).numRows).toBe(1));
});

test('a value the compiled query cannot encode sends the query to the CPU', async () => {
  const data = new Table({
    x: vectorFromArray([16, 48, 80, 112], new Float32()),
    value: vectorFromArray([1, 2, 3, 4], new Int32())
  });
  expect(getGPURowQuery(await render({data, parameters: {minimum: 2}}))).toBeTruthy();
  const layer = await render({data, parameters: {minimum: 2.5}});
  await vi.waitFor(() => expect((layer.props.data as Table).numRows).toBe(2));
  expect(getGPURowQuery(layer)).toBe(null);
});

type Parameters = Record<string, number | null>;

/** Runs one filter on both backends and returns the selected source rows, or why it cannot run. */
async function compareBackends(
  where: string,
  parameters: Parameters = {},
  values: (number | null)[] = [0.1, -0, null, 1, 3, 100]
) {
  const source = new Table({
    row: vectorFromArray([0, 1, 2, 3, 4, 5], new Int32()),
    value: vectorFromArray(values, new Float32()),
    count: vectorFromArray([1, 0, 3, null, 16777217, -5], new Int32())
  });
  const query = `SELECT * FROM data WHERE ${where}`;
  const cpu = await queryLayerData(source, query, undefined, undefined, undefined, parameters)
    .then(table => Array.from((table as Table).getChild('row')!) as number[])
    .catch((error: Error) => error.message);
  const result = prepareGPURowQuery(device, {source, query, parameters});
  if ('reason' in result) return {cpu, gpu: result.reason};
  const [count] = await readUint32(result.selectedCount, 1);
  const gpu = count ? await readUint32(result.rowIndices, count) : [];
  result.destroy();
  return {cpu, gpu};
}

test('filters over finite values select the same rows on the CPU and the GPU', async () => {
  const cases: [string, Parameters?][] = [
    ['value >= :p', {p: 0}],
    ['value <> :p', {p: 3}],
    ['NOT (value > :p)', {p: 1}],
    ['value IS NULL'],
    ['value IS NOT NULL'],
    ['value >= :p', {p: null}],
    ['value > 0 OR count > 0'],
    ['value IN (3, 100)'],
    ['value * 2 > :p', {p: 1}],
    ['TRY(1 / value) > 1'],
    ['count >= :p', {p: 1}],
    ['count = 16777217']
  ];
  for (const [where, parameters] of cases) {
    const {cpu, gpu} = await compareBackends(where, parameters);
    expect(gpu, where).toEqual(cpu);
    expect(cpu, where).toBeInstanceOf(Array);
  }
});

test('documents where the backends differ', async () => {
  const nonFinite = [0.1, -0, null, NaN, 3, Infinity];
  const cases: [string, Parameters, unknown, number[], (number | null)[]?][] = [
    // The GPU rounds 0.1 to Float32, so it equals the stored value. The CPU compares as Float64.
    ['value = :p', {p: 0.1}, [], [0]],
    ['value <= :p', {p: 0.1}, [1], [0, 1]],
    ['value > :p', {p: 0.1}, [0, 3, 4, 5], [3, 4, 5]],
    // The CPU rejects the whole query. The GPU follows IEEE comparisons.
    ['value >= :p', {p: 0}, expect.stringContaining('non-finite'), [0, 1, 4, 5], nonFinite],
    ['NOT (value > :p)', {p: 1}, expect.stringContaining('non-finite'), [0, 1, 3], nonFinite],
    // The CPU raises checked errors. The GPU turns them into nulls, which a filter drops.
    ['1 / value > 1', {}, 'Division by zero', [0]],
    ['value * 3e38 > 1', {}, 'Floating expression overflow', [0, 3]],
    ['count * 200 > 1', {}, 'Integer expression overflow', [0, 2]]
  ];
  for (const [where, parameters, cpu, gpu, values] of cases) {
    const result = await compareBackends(where, parameters, values);
    expect(result, where).toEqual({cpu, gpu});
  }
});
