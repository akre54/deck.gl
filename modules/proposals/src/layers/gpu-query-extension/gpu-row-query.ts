// deck.gl
// SPDX-License-Identifier: MIT
// Copyright (c) vis.gl contributors

import type {LayerQueryResult} from '@deck.gl/core';
import {Buffer, type Device} from '@luma.gl/core';
import {GPUCommandGraph} from '@luma.gl/graph/api';
import {makeGPUAnalyticsTableFromArrowTable} from '@luma.gl/graph/arrow';
import {GPUDataFrame} from '@luma.gl/graph/gpu-dataframe';
import {GPUSQLContext} from '@luma.gl/graph/gpu-sql';
import {parseSQLSelectStatement, type SQLParameters} from '@math.gl/sql/parser';
import type {Table} from 'apache-arrow';

/** Placeholder values accepted by luma.gl at encode time. */
type GPUParameters = Readonly<Record<string, number | boolean | null>>;

/** A row filter that is compiled once and re-encoded when its placeholder values change. */
export type GPURowQuery = LayerQueryResult & {
  /** One uint32 per source row: 1 when the row is selected, otherwise 0. */
  readonly selectionMask: Buffer;
  /** Source row numbers of the selected rows, packed at the start of the buffer. */
  readonly rowIndices: Buffer;
  /** One uint32 with the number of selected rows. */
  readonly selectedCount: Buffer;
};

/** Compiles the query and runs it once, or returns the reason the CPU has to run it. */
export function prepareGPURowQuery(
  device: Device,
  {source, query, parameters}: {source: Table; query: string; parameters: SQLParameters}
): GPURowQuery | {reason: string} {
  if (!isGPUParameters(parameters)) {
    return {reason: 'A parameter is not a number, boolean or null.'};
  }
  if (!source.numRows) {
    return {reason: 'The table is empty.'};
  }
  let release = () => {};
  try {
    const columns = getFilterColumns(query);
    // One packed batch gives the layer a single mask buffer aligned to its instances.
    const frame = new GPUDataFrame({
      ...makeGPUAnalyticsTableFromArrowTable(device, source as Table, {
        columns,
        packBatches: true
      }),
      ownership: 'owned'
    });
    release = () => frame.destroy();
    const plan = new GPUSQLContext({data: frame}).query(query, {parameters});
    const compiled = plan.compile(new GPUCommandGraph(device));
    release = () => {
      compiled.destroy();
      frame.destroy();
    };
    // luma.gl allocates its mask without vertex usage, so layers read a copy.
    const selectionMask = device.createBuffer({
      id: 'gpu-row-query-mask',
      byteLength: source.numRows * Uint32Array.BYTES_PER_ELEMENT,
      usage: Buffer.VERTEX | Buffer.COPY_DST | Buffer.COPY_SRC
    });
    release = () => {
      selectionMask.destroy();
      compiled.destroy();
      frame.destroy();
    };
    const run = (values: GPUParameters) => {
      const commandEncoder = device.createCommandEncoder();
      compiled.encode(commandEncoder, values);
      commandEncoder.copyBufferToBuffer({
        sourceBuffer: getBuffer(compiled.selectionMask),
        destinationBuffer: selectionMask,
        size: selectionMask.byteLength
      });
      device.submit(commandEncoder.finish());
    };
    run(parameters);
    return {
      source,
      selectionMask,
      rowIndices: getBuffer(compiled.rowIndices),
      selectedCount: getBuffer(compiled.selectedCounts),
      setParameters(values) {
        if (!isGPUParameters(values)) return false;
        try {
          run(values);
          return true;
        } catch {
          // luma.gl checks values while encoding, such as 0.5 for an integer column.
          return false;
        }
      },
      destroy: release
    };
  } catch (error) {
    release();
    return {reason: error instanceof Error ? error.message : String(error)};
  }
}

/** Returns the single buffer behind a vector of a packed table. */
function getBuffer(vector: {data: readonly {buffer: unknown}[]}): Buffer {
  return vector.data[0].buffer as Buffer;
}

function isGPUParameters(parameters: SQLParameters): parameters is GPUParameters {
  return Object.values(parameters).every(
    value => value === null || typeof value === 'number' || typeof value === 'boolean'
  );
}

/** Returns the columns a `SELECT * FROM data WHERE ...` filter reads. Throws for other statements. */
function getFilterColumns(query: string): string[] {
  const statement = parseSQLSelectStatement(query, {
    parseParameter: () => ({type: 'Literal', value: 0, raw: '0'})
  });
  const {from, joins, where, ...others} = statement;
  if (
    from.name.toLowerCase() !== 'data' ||
    joins.length ||
    !where ||
    Object.values(others).some(clause => clause !== undefined)
  ) {
    throw new Error('Only SELECT * FROM data WHERE ... keeps source rows in place.');
  }
  const columns = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
    } else if (node && typeof node === 'object') {
      const {type, name, callee: _callee, ...children} = node as Record<string, unknown>;
      if (type === 'MemberExpression') throw new Error('Qualified columns are not supported.');
      if (type === 'Identifier') columns.add(name as string);
      Object.values(children).forEach(visit);
    }
  };
  visit(where);
  if (!columns.size) throw new Error('The filter reads no columns.');
  return [...columns];
}
