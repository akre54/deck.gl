// deck.gl
// SPDX-License-Identifier: MIT
// Copyright (c) vis.gl contributors

import {
  LayerExtension,
  log,
  picking,
  type Layer,
  type LayerContext,
  type UpdateParameters
} from '@deck.gl/core';
import type {ShaderPlugin} from '@luma.gl/shaders';
import type {SQLParameters} from '@math.gl/sql/parser';
import type {Table} from 'apache-arrow';
import type {GPURowQuery} from './gpu-row-query';

/** Hides rows whose mask is zero in both the visible and picking passes. */
const QUERY_MASK_PLUGIN: ShaderPlugin = {
  name: 'gpu-query-mask',
  module: {name: 'gpuQueryMask', dependencies: [picking], source: ''},
  vertexInputs: {gpuQueryMask: 'u32'},
  interStageVariables: {gpuQueryMask_selected: {type: 'f32'}},
  injections: {
    'wgsl:vs:#main-start': 'gpuQueryMask_selected = f32(gpuQueryMask);',
    // Collapses the geometry, so unselected rows produce no fragments.
    'wgsl:vs:DECKGL_FILTER_SIZE': '*size *= gpuQueryMask_selected;',
    'wgsl:fs:DECKGL_FILTER_COLOR': 'if (gpuQueryMask_selected == 0.0) { discard; }'
  }
};

/** Returns the GPU query that produced the layer's current data, if there is one. */
export function getGPURowQuery(layer: Layer): GPURowQuery | null {
  return (layer.internalState?.extensionQuery as GPURowQuery | null | undefined) ?? null;
}

/**
 * Proof of concept. Runs a layer's `query` with luma.gl GPU SQL on WebGPU, and hides the rows it
 * rejects. The layer keeps the unfiltered table, so picking returns source rows. Queries that do
 * not qualify run on the CPU as they do without the extension.
 *
 * Supports layers that draw one instance per row and use the attribute manager.
 */
export class GPUQueryExtension extends LayerExtension {
  static override extensionName = 'GPUQueryExtension';

  override getShaders(this: Layer): {plugins: ShaderPlugin[]} | null {
    return this.context.device.type === 'webgpu' ? {plugins: [QUERY_MASK_PLUGIN]} : null;
  }

  override initializeState(this: Layer, {device}: LayerContext): void {
    if (device.type !== 'webgpu') return;
    this.getAttributeManager()?.add({
      gpuQueryMask: {
        size: 1,
        type: 'uint32',
        stepMode: 'dynamic',
        noAlloc: true,
        update: (attribute, {numInstances}) => {
          const query = getGPURowQuery(this.getCurrentLayer() ?? this);
          attribute.setData(
            query
              ? {buffer: query.selectionMask}
              : {value: new Uint32Array(Math.max(numInstances, 1)).fill(1)}
          );
        }
      }
    });
  }

  override updateState(this: Layer, _params: UpdateParameters<Layer>): void {
    const query = getGPURowQuery(this);
    if (this.state.gpuRowQuery !== query) {
      this.setState({gpuRowQuery: query});
      this.getAttributeManager()?.invalidate('gpuQueryMask');
    }
  }

  override prepareQuery(
    this: Layer,
    input: {source: Table; query: string; parameters: SQLParameters}
  ): Promise<GPURowQuery | null> | null {
    const {device} = this.context;
    if (device.type !== 'webgpu' || !this.getAttributeManager()) return null;
    return import('./gpu-row-query').then(({prepareGPURowQuery}) => {
      const result = prepareGPURowQuery(device, input);
      if ('reason' in result) {
        log.info(`${this.id}: running query on the CPU. ${result.reason}`)();
        return null;
      }
      return result;
    });
  }
}
