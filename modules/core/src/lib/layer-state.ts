// deck.gl
// SPDX-License-Identifier: MIT
// Copyright (c) vis.gl contributors

// deck.gl, MIT license
import type {ResolvedScale} from '@math.gl/core/color';
import type {CRSDescriptor} from '@math.gl/geospatial/projection-core';
import {compareLoaderOptions} from '@loaders.gl/core';
import ComponentState, {type StreamProcessor} from '../lifecycle/component-state';
import type {ArrowStreamProcessor} from '../arrow/arrow-stream-processor';
import {isArrowTable} from '../arrow/upstream-math/is-arrow-table';
import {unwrapLoaderArrowResult} from '../utils/loader-utils';

import Layer from './layer';
import type {Table, Vector} from 'apache-arrow';
import type {SQLParameters} from '@math.gl/sql/parser';
import type {SQLFunctions, SQLParser} from '../types/layer-props';
import type {LayerQueryResult} from './layer-extension';
import {deepEqual} from '../utils/deep-equal';
import type AttributeManager from './attribute/attribute-manager';
import type Viewport from '../viewports/viewport';
import type {PickingInfo} from './picking/pick-info';
import type UniformTransitionManager from './uniform-transition-manager';

export type ChangeFlags = {
  // Primary changeFlags, can be strings stating reason for change
  dataChanged: string | false | {startRow: number; endRow?: number}[];
  propsChanged: string | false;
  updateTriggersChanged: Record<string, true> | false;
  extensionsChanged: boolean;
  viewportChanged: boolean;
  /** The viewport input-to-common conversion or its tessellation configuration changed. */
  projectionChanged: boolean;
  stateChanged: boolean;

  // Derived changeFlags
  propsOrDataChanged: boolean;
  somethingChanged: boolean;
};

export default class LayerState<LayerT extends Layer> extends ComponentState<LayerT> {
  /** Evaluation of SQL accessors for the current loaded data. */
  accessorQueries?: {
    source: unknown;
    expressions: Record<string, string>;
    parseExpression: SQLParser['parseExpression'];
    /** Effective function declarations used by this evaluation. */
    functions?: SQLFunctions;
    pending: boolean;
    table?: Table;
    columns?: Record<string, Vector>;
    /** Resolved scales for the colors currently applied to the layer. */
    scales?: Readonly<Record<string, ResolvedScale>>;
  };
  /** Query run by an extension for the current data. Null when the CPU executor produced the data. */
  extensionQuery: LayerQueryResult | null = null;
  /** Prepared for a data value that has not been published yet. */
  private pendingExtensionQuery: LayerQueryResult | null = null;
  /** Replaced results that the models still bind until the next layer update. */
  private retiredExtensionQueries: LayerQueryResult[] = [];
  /** Identifies the latest data request, so superseded preparations release their resources. */
  private dataRequestVersion = 0;
  /** Placeholder values used by the current data request. */
  private queryParameters: SQLParameters = {};
  /** Options and parser used by the current data request. */
  private dataRequest?: {
    query?: string | null;
    mode?: LayerT['props']['_dataLoadOptions'];
    parser: SQLParser['parseQuery'];
    fetch?: Layer['props']['fetch'];
    loaders?: Layer['props']['loaders'];
    options: unknown;
  };

  /** Last hovered object, used to refresh highlight callbacks during layer updates. */
  hoverHighlightInfo: PickingInfo | null = null;
  /** Color convention used for the most recent picking module update. */
  normalizedHighlightColor = false;

  attributeManager: AttributeManager | null;
  needsRedraw: boolean;
  needsUpdate: boolean;
  /**
   * Sublayers rendered in a previous cycle
   */
  subLayers: Layer[] | null;
  /**
   * If the layer is using the shared instancedPickingColors buffer
   */
  usesPickingColorCache: boolean;
  /**
   * If the layer has a picking buffer
   * (rowIndexes, pickingColors or instancePickingColors)
   */
  hasPickingBuffer?: boolean;
  /**
   * Object indices temporarily excluded from builtin instance-index picking.
   * Used by pickMultipleObjects between picking passes.
   */
  disabledPickingIndices: number[];
  /**
   * Dirty flags of the layer's props and state
   */
  changeFlags!: ChangeFlags;

  /** CRS of the input positions after modelMatrix and coordinateOrigin. */
  sourceCrs: CRSDescriptor | null = null;
  /** CRS of packed attributes, after any CPU conversion. */
  packedCrs: CRSDescriptor | null = null;
  /** Source-CRS positions to the packed attribute CRS, excluding layer transforms. */
  preproject: ((position: number[]) => [number, number, number]) | null = null;
  /** Packed attribute positions back to the source CRS. */
  unpreproject: ((position: number[]) => [number, number, number]) | null = null;
  /** Input/target identity used to retain a conversion pair across camera changes. */
  preprojectionSignature: string | null = null;
  /** Packed position conversion changed since the last attribute update. */
  preprojectionChanged = false;
  /** Target geometry configuration, independent of the packed attribute CRS. */
  tessellationSignature: string | null = null;

  /** First eligible viewport, retained for attribute and sublayer updates. */
  viewport?: Viewport;

  uniformTransitions!: UniformTransitionManager;
  /** Populated during uniform transition to replace user-supplied values */
  propsInTransition?: LayerT['props'];

  constructor({
    attributeManager,
    layer
  }: {
    attributeManager: AttributeManager | null;
    layer: LayerT;
  }) {
    super(layer);
    this.attributeManager = attributeManager;
    this.needsRedraw = true;
    this.needsUpdate = true;
    this.subLayers = null;
    this.usesPickingColorCache = false;
    this.disabledPickingIndices = [];
  }

  get layer(): LayerT | null {
    return this.component;
  }

  /* Override base Component methods with Layer-specific handling */

  /** Reloads the same layer's data if its query parser is replaced or installed. */
  refreshQueryParser(): void {
    const layer = this.layer;
    if (layer?.props.query && this.dataRequest?.parser !== layer.context.sqlParser?.parseQuery) {
      this.setAsyncProps(layer.props);
    }
  }

  /** Detects changes to the data request even when the original data is unchanged. */
  protected _didAsyncRequestChange(propName: string, value: unknown): boolean {
    if (propName !== 'data') {
      return false;
    }
    const layer = this.layer;
    const query = layer?.props.query;
    const isURL = typeof value === 'string';
    const mode = layer?.props._dataLoadOptions ?? 'auto';
    const request =
      layer && (query || (isURL && mode !== 'auto'))
        ? {
            query,
            mode: isURL && !query ? mode : undefined,
            parser: query ? layer.context.sqlParser?.parseQuery : undefined,
            fetch: isURL && query ? layer.props.fetch : undefined,
            loaders: isURL ? layer.props.loaders : undefined,
            options: isURL ? layer.getLoadOptions() : undefined
          }
        : undefined;
    let changed = !compareLoaderOptions(this.dataRequest, request);
    this.dataRequest = request;
    const parameters = (query && layer?.props.reactiveQueryParameters) || {};
    if (!deepEqual(parameters, this.queryParameters, 1)) {
      this.queryParameters = parameters;
      if (this.extensionQuery && !changed && !this.isAsyncPropLoading('data')) {
        changed = !this.extensionQuery.setParameters(parameters);
        layer?.setNeedsRedraw();
      } else {
        changed = true;
      }
    }
    return changed;
  }

  /** Releases the extension query along with the layer. */
  finalize(): void {
    this.dataRequestVersion++;
    this.extensionQuery?.destroy();
    this.pendingExtensionQuery?.destroy();
    this.extensionQuery = this.pendingExtensionQuery = null;
    super.finalize();
  }

  /** Ends an update interval. The models have bound the current result by now. */
  resetOldProps(): void {
    super.resetOldProps();
    // The base constructor calls this before the field is initialized.
    for (const query of this.retiredExtensionQueries ?? []) query.destroy();
    this.retiredExtensionQueries = [];
  }

  /** Offers the query to the layer's extensions. Returns false when the CPU has to run it. */
  private async prepareExtensionQuery(data: unknown, query: string): Promise<boolean> {
    const {layer, dataRequestVersion: version} = this;
    const source = unwrapLoaderArrowResult(data);
    // `dataTransform` could reorder or drop rows, which would misalign a row mask.
    if (!layer || layer.props.dataTransform || !isArrowTable(source)) {
      return false;
    }
    for (const extension of layer.props.extensions) {
      const result = await extension.prepareQuery.call(
        layer,
        {source, query, parameters: this.queryParameters},
        extension
      );
      if (result && version !== this.dataRequestVersion) {
        result.destroy();
        return true;
      }
      if (result) {
        this.pendingExtensionQuery = result;
        return true;
      }
    }
    return false;
  }

  /** Counts a new data request and drops a preparation it supersedes. */
  private beginDataRequest(): void {
    this.dataRequestVersion++;
    this.pendingExtensionQuery?.destroy();
    this.pendingExtensionQuery = null;
  }

  /** Unwraps loader results before a layer sees its resolved data. */
  protected override _normalizeAsyncValue(propName: string, value: unknown): unknown {
    return propName === 'data' ? unwrapLoaderArrowResult(value) : value;
  }

  /** Accumulates row or Arrow chunks using the layer's current load options. */
  protected override _createStreamProcessor(
    propName: string,
    isCurrent: () => boolean
  ): StreamProcessor {
    if (propName !== 'data') {
      return super._createStreamProcessor(propName, isCurrent);
    }
    let data: any[] = [];
    let count = 0;
    let kind: 'rows' | 'arrow' | undefined;
    let arrowStream: ArrowStreamProcessor | undefined;

    return chunk => {
      if (chunk?.batchType === 'metadata' || chunk?.shape === 'metadata') {
        return null;
      }
      const {dataTransform, _dataLoadOptions = 'auto'} = this.layer!.props;
      const arrow = unwrapLoaderArrowResult(chunk);
      if (isArrowTable(arrow)) {
        if (kind === 'rows') {
          throw new Error('Cannot mix Arrow and row chunks');
        }
        kind = 'arrow';
        const snapshot = _dataLoadOptions === 'snapshots';
        if (arrowStream) {
          return {value: arrowStream(arrow, snapshot, dataTransform)};
        }
        return import('../arrow/arrow-stream-processor').then(({createArrowStreamProcessor}) => {
          if (!isCurrent()) {
            return null;
          }
          arrowStream = createArrowStreamProcessor();
          return {value: arrowStream(arrow, snapshot, dataTransform)};
        });
      }
      if (_dataLoadOptions === 'snapshots') {
        throw new Error('snapshots requires Arrow chunks');
      }
      if (kind === 'arrow') {
        throw new Error('Cannot mix Arrow and row chunks');
      }
      kind = 'rows';
      const rows =
        (chunk?.shape === 'object-row-table' ||
          chunk?.shape === 'array-row-table' ||
          chunk?.shape === 'unknown') &&
        Array.isArray(chunk.data)
          ? chunk.data
          : chunk;
      data = dataTransform ? dataTransform(rows, data) : data.concat(rows);
      // Used by the default _dataDiff function.
      Object.defineProperty(data, '__diff', {
        enumerable: false,
        value: [{startRow: count, endRow: data.length}]
      });
      count = data.length;
      return {value: data};
    };
  }

  protected _onProgress(propName: string, value: unknown) {
    const layer = this.layer;
    if (propName === 'data' && layer) {
      layer.props.onDataProgress?.(value, {propName, layer});
    }
  }

  /** Evaluates SQL against the original input before resolving the data prop. */
  protected _prepareAsyncInput(propName: string, value: unknown): unknown {
    const request = propName === 'data' ? this.dataRequest : undefined;
    if (propName === 'data') {
      this.beginDataRequest();
    }
    if (!request?.query) {
      return value;
    }
    const {query, parser} = request;
    const parameters = this.queryParameters;
    return Promise.resolve(value).then(async data => {
      // A custom parser owns its grammar, so its queries stay on the CPU.
      if (!parser && (await this.prepareExtensionQuery(data, query))) {
        return data;
      }
      const {queryLayerData} = await import('../arrow/data-query');
      return queryLayerData(data, query, undefined, undefined, parser, parameters);
    });
  }

  protected _fetch(propName, url: string) {
    const layer = this.layer;
    const request = propName === 'data' ? this.dataRequest : undefined;
    const fetch = layer?.props.fetch;
    if (request?.query && layer) {
      layer.context.resourceManager?.unsubscribe({consumerId: layer.id, requestId: propName});
      const {fetch: defaultFetch} = Layer.defaultProps as {fetch: {value: Layer['props']['fetch']}};
      if (fetch && fetch !== defaultFetch.value) {
        return this._prepareAsyncInput(propName, fetch(url, {propName, layer}));
      }
      const {query} = request;
      const parameters = this.queryParameters;
      this.beginDataRequest();
      return import('../arrow/data-query').then(({queryLayerData}) =>
        queryLayerData(url, query, request.loaders, request.options, request.parser, parameters)
      );
    }
    if (fetch) {
      return fetch(url, {propName, layer});
    }
    return super._fetch(propName, url);
  }

  protected _onResolve(propName: string, value: any) {
    if (propName === 'data') {
      // The previous result stays bound until the data it was replaced with is published.
      const previous = this.extensionQuery;
      this.extensionQuery = this.pendingExtensionQuery;
      this.pendingExtensionQuery = null;
      if (previous !== this.extensionQuery) {
        if (previous) this.retiredExtensionQueries.push(previous);
        // A new query over the same table leaves `data` unchanged, so request the update here.
        this.layer?.setChangeFlags({propsChanged: 'query result changed'});
        this.layer?.setNeedsUpdate();
      }
    }
    const layer = this.layer;
    if (layer) {
      const onDataLoad = layer.props.onDataLoad;
      if (propName === 'data' && onDataLoad) {
        onDataLoad(value, {propName, layer});
      }
    }
  }

  protected _onError(propName: string, error: Error) {
    const layer = this.layer;
    if (layer) {
      layer.raiseError(error, `loading ${propName} of ${this.layer}`);
    }
  }
}
