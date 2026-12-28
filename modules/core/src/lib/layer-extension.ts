// deck.gl
// SPDX-License-Identifier: MIT
// Copyright (c) vis.gl contributors

import {deepEqual} from '../utils/deep-equal';
import type Layer from './layer';
import type CompositeLayer from './composite-layer';
import type {UpdateParameters} from './layer';
import type {LayerContext} from './layer-manager';
import type {Table} from 'apache-arrow';
import type {SQLParameters} from '@math.gl/sql/parser';

/**
 * Experimental. A layer `query` that an extension runs in place of the CPU executor.
 * The layer keeps `source` as its data and owns the result.
 */
export type LayerQueryResult = {
  /** The unfiltered table the result is aligned to. */
  readonly source: Table;
  /**
   * Applies new placeholder values without preparing the query again. Returns false when the
   * result cannot represent a value, which sends the query back through preparation.
   */
  setParameters(parameters: SQLParameters): boolean;
  /** Releases resources owned by the result. */
  destroy(): void;
};

export default abstract class LayerExtension<OptionsT = unknown> {
  static defaultProps = {};
  static extensionName = 'LayerExtension';

  static get componentName() {
    return Object.prototype.hasOwnProperty.call(this, 'extensionName') ? this.extensionName : '';
  }

  opts!: OptionsT;

  constructor(opts?: OptionsT) {
    if (opts) {
      this.opts = opts;
    }
  }

  /** Returns true if two extensions are equivalent */
  equals(extension: LayerExtension<OptionsT>): boolean {
    if (this === extension) {
      return true;
    }

    // Compare extensions shallowly
    return this.constructor === extension.constructor && deepEqual(this.opts, extension.opts, 1);
  }

  /** Only called if attached to a primitive layer */
  getShaders(this: Layer, extension: this): any {
    return null;
  }

  /**
   * Experimental. Offers an extension the layer's `query` once its Arrow table has loaded.
   * Resolve to null to leave the query to the CPU executor.
   */
  prepareQuery(
    this: Layer,
    input: {source: Table; query: string; parameters: SQLParameters},
    extension: this
  ): Promise<LayerQueryResult | null> | null {
    return null;
  }

  /** Supplies shader props for a layer's offscreen aggregation pass. */
  getAggregationShaderProps(
    this: Layer,
    extension: this,
    shaderModuleProps?: Record<string, unknown>
  ): Record<string, Record<string, unknown>> | undefined {
    return undefined;
  }

  /** Only called if attached to a CompositeLayer */
  getSubLayerProps(this: CompositeLayer, extension: this): any {
    const {defaultProps} = extension.constructor as typeof LayerExtension;
    const newProps = {
      updateTriggers: {}
    };

    /* eslint-disable max-depth */
    for (const key in defaultProps) {
      if (key in this.props) {
        const propDef = defaultProps[key];
        const propValue = this.props[key];
        newProps[key] = propValue;
        if (propDef && propDef.type === 'accessor') {
          newProps.updateTriggers[key] = this.props.updateTriggers[key];
          if (typeof propValue === 'function') {
            newProps[key] = this.getSubLayerAccessor(propValue);
          }
        }
      }
    }
    /* eslint-enable max-depth */
    return newProps;
  }

  /* eslint-disable @typescript-eslint/no-empty-function */
  initializeState(this: Layer, context: LayerContext, extension: this): void {}

  updateState(this: Layer, params: UpdateParameters<Layer>, extension: this): void {}

  onNeedsRedraw(this: Layer, extension: this): void {}

  getNeedsPickingBuffer(this: Layer, extension: this): boolean {
    return false;
  }

  draw(this: Layer, params: any, extension: this): void {}

  finalizeState(this: Layer, context: LayerContext, extension: this): void {}
}
