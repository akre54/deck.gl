// deck.gl
// SPDX-License-Identifier: MIT
// Copyright (c) vis.gl contributors

import {Deck, OrthographicView} from '@deck.gl/core';
import {ScatterplotLayer} from '@deck.gl/layers';
import {GPUQueryExtension, getGPURowQuery} from '@deck.gl/proposals/layers';
import {luma, type Device} from '@luma.gl/core';
import {webgpuAdapter} from '@luma.gl/core/webgpu';
import {Float32, RecordBatch, Struct, Table, Vector, makeData, Field, Schema} from 'apache-arrow';
import {expect, test} from 'vitest';
import {queryLayerData} from '../../../modules/core/src/arrow/data-query';

const QUERY = 'SELECT * FROM data WHERE value >= :minimum';
const CHANGES = 12;
/** Row count and record batch size. DuckDB-Wasm returns batches of 2048 rows. */
const CASES = JSON.parse(import.meta.env.VITE_GPU_QUERY_CASES ?? '[]');

/** Random points split into record batches of the given size. */
function makeTable(rows: number, batchRows: number): Table {
  const schema = new Schema(['x', 'y', 'value'].map(name => new Field(name, new Float32(), false)));
  const batches: RecordBatch[] = [];
  for (let start = 0; start < rows; start += batchRows) {
    const length = Math.min(batchRows, rows - start);
    const children = [512, 512, 1].map(scale =>
      makeData({
        type: new Float32(),
        length,
        nullCount: 0,
        data: Float32Array.from({length}, () => Math.random() * scale)
      })
    );
    batches.push(
      new RecordBatch(
        schema,
        makeData({type: new Struct(schema.fields), length, nullCount: 0, children})
      )
    );
  }
  return new Table(schema, batches);
}

const nextTask = () =>
  new Promise<void>(resolve => {
    const {port1, port2} = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });

const summarize = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => Number(sorted[Math.floor((sorted.length - 1) * q)].toFixed(2));
  return {median: at(0.5), min: at(0), max: at(1)};
};

async function measure(device: Device, data: Table, gpu: boolean, accessors: 'sql' | 'function') {
  const container = document.createElement('div');
  document.body.append(container);
  const errors: Error[] = [];
  const deck = new Deck({
    device,
    parent: container,
    width: 64,
    height: 64,
    useDevicePixels: false,
    views: new OrthographicView(),
    initialViewState: {target: [256, 256, 0], zoom: -3},
    onError: error => errors.push(error)
  });
  const initDeadline = performance.now() + 5000;
  while (!deck.isInitialized) {
    await new Promise(resolve => setTimeout(resolve, 10));
    if (performance.now() > initDeadline) throw new Error('deck did not initialize');
  }
  const queue = (device.handle as GPUDevice).queue;
  const makeLayer = (minimum: number) =>
    new ScatterplotLayer({
      id: 'points',
      data,
      query: QUERY,
      reactiveQueryParameters: {minimum},
      getPosition: (accessors === 'sql'
        ? {sql: 'FLOAT32x2(x, y)'}
        : (_: unknown, {index, data: table, target}: any) => {
            target[0] = table.getChild('x').get(index);
            target[1] = table.getChild('y').get(index);
            target[2] = 0;
            return target;
          }) as any,
      radiusUnits: 'pixels',
      extensions: gpu ? [new GPUQueryExtension()] : []
    });
  /** Applies one value. `ready` stops when the layer holds the result, `done` when the GPU idles. */
  const change = async (minimum: number) => {
    await queue.onSubmittedWorkDone();
    const layer = makeLayer(minimum);
    const start = performance.now();
    deck.setProps({layers: [layer]});
    const manager = (deck as any).layerManager;
    manager.updateLayers();
    const deadline = start + 8000;
    while (!layer.isLoaded || layer.needsUpdate() || (layer.state as any).columns?.loading) {
      await nextTask();
      manager.updateLayers();
      if (errors.length) throw errors[0];
      if (performance.now() > deadline) {
        throw new Error(
          `timeout loaded=${layer.isLoaded} needsUpdate=${layer.needsUpdate()} columns=${(layer.state as any)?.columns?.loading}`
        );
      }
    }
    const ready = performance.now() - start;
    await queue.onSubmittedWorkDone();
    return {layer, ready, done: performance.now() - start};
  };
  const first = await change(0.5);
  expect(Boolean(getGPURowQuery(first.layer))).toBe(gpu);
  const ready: number[] = [];
  const done: number[] = [];
  const stop = performance.now() + 5000;
  for (let index = 0; index < CHANGES && performance.now() < stop; index++) {
    const sample = await change(0.4 + (index % 5) * 0.05);
    ready.push(sample.ready);
    done.push(sample.done);
  }
  // Checks that the timed work produced the right rows.
  const last = await change(0.75);
  const query = getGPURowQuery(last.layer);
  const values = data.getChild('value')!.toArray() as Float32Array;
  const expected = values.reduce((count, value) => count + Number(value >= 0.75), 0);
  const selected = query
    ? new Uint32Array((await query.selectedCount.readAsync(0, 4)).slice().buffer)[0]
    : (last.layer.props.data as Table).numRows;
  expect(selected).toBe(expected);
  deck.finalize();
  container.remove();
  return {first: Number(first.done.toFixed(1)), ready: summarize(ready), done: summarize(done)};
}

// Opt-in, for example VITE_GPU_QUERY_CASES='[[1000000,2048]]' with --silent=false. The headless
// project uses a software adapter. For real timings, launch Chromium with `channel: 'chromium'`
// and without the SwiftShader flags. The first output line names the adapter.
test.skipIf(!CASES.length)(
  'query parameter changes on the GPU and the CPU',
  {timeout: Number(import.meta.env.VITE_BENCH_TIMEOUT ?? 90000)},
  async () => {
    const device = await luma.createDevice({
      type: 'webgpu',
      adapters: [webgpuAdapter],
      createCanvasContext: {width: 64, height: 64}
    });
    const {vendor, architecture, description} = (device.handle as GPUDevice).adapterInfo;
    console.log(
      'BENCH',
      JSON.stringify({
        vendor,
        architecture,
        description,
        info: device.info.gpu,
        type: device.info.gpuType
      })
    );
    for (const [rows, batchRows] of CASES) {
      const data = makeTable(rows, batchRows);
      for (const [gpu, accessors] of [
        [true, 'sql'],
        [false, 'sql'],
        [false, 'function']
      ] as const) {
        // Vector.get() searches the batches on every call, which would dominate this case.
        if (accessors === 'function' && data.batches.length > 1) continue;
        const result: any = await measure(device, data, gpu, accessors).catch(e => ({
          error: e.message
        }));
        console.log(
          'BENCH',
          JSON.stringify({rows, batchRows, path: gpu ? 'gpu' : 'cpu', accessors, ...result})
        );
      }
      const times: number[] = [];
      for (let index = 0; index < 5; index++) {
        const start = performance.now();
        await queryLayerData(data, QUERY, undefined, undefined, undefined, {minimum: 0.5});
        times.push(performance.now() - start);
      }
      console.log(
        'BENCH',
        JSON.stringify({rows, batchRows, path: 'cpu query only', ...summarize(times)})
      );
    }
    device.destroy();
  }
);
