# RFC: Run layer queries on the GPU

- Status: Draft
- Date: December 27, 2026
- Builds on: [reactive queries #11194](https://github.com/visgl/deck.gl/pull/11194), [Arrow table RFC #11069](https://github.com/visgl/deck.gl/issues/11069), [v10.x roadmap #11362](https://github.com/visgl/deck.gl/issues/11362)

## Summary

A layer's `query` runs on the CPU today. Each change produces a new Arrow table, and the layer then rebuilds its attributes. On WebGPU, luma.gl can compile the same SQL once and take new parameter values when it encodes the work. This RFC proposes an opt-in path that uses luma.gl when the data and the query allow it, and today's CPU path otherwise.

The proof of concept covers one case: `SELECT * FROM data WHERE ...` over an Arrow table, drawn by an existing layer.

## Measurements

One change to `:minimum`, from `setProps` until the layer has the result and the GPU is idle. Median of 12 changes per run; a range covers two runs. Every run checked the final selected row count. The CPU rows use the same `ScatterplotLayer` without the extension.

| Rows | Record batches | GPU | CPU, SQL accessors | CPU, function accessors | CPU, query alone |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100,000 | 2,048 rows each | 0.8 to 0.9 ms | 56 to 68 ms | not measured | 15 to 17 ms |
| 1,000,000 | one | 0.7 to 0.8 ms | 494 to 562 ms | 283 to 284 ms | 132 to 141 ms |
| 1,000,000 | 2,048 rows each | 0.7 to 0.8 ms | 461 to 515 ms | not measured | 122 to 130 ms |

Measured on an Apple M4 Max in Chromium with luma.gl 10.0.7. Other work was running on the machine (load average 11 to 14), so treat the CPU numbers as approximate.

The first result is slower on the GPU: 686 to 781 ms at 1,000,000 rows, against 481 to 549 ms on the CPU with SQL accessors. That covers loading the code, uploading, compiling and building the layer. The GPU path is ahead after one parameter change.

The GPU path still submits every row to the vertex shader, including hidden ones. The effect on frame time was not measured. Drawing only selected rows needs a different layer.

## API

```ts
new ScatterplotLayer({
  data: arrowTable,
  query: 'SELECT * FROM data WHERE value >= :minimum',
  reactiveQueryParameters: {minimum},
  getPosition: {sql: 'FLOAT32x2(x, y)'},
  extensions: [new GPUQueryExtension()]
});
```

`reactiveQueryParameters` is the prop from #11194. Without the extension, or when the query does not qualify, changing a value reruns the query on the CPU. With it, the change writes the new value and replays the compiled passes.

If #11194 lands, the GPU path should run `reactiveQuery`, not `dataQuery`. The source read stays with loaders.gl. The proof of concept uses `query` because that prop exists today.

### Core hook

Core gets one optional extension method and no GPU SQL code:

```ts
prepareQuery({source, query, parameters}): Promise<LayerQueryResult | null> | null

type LayerQueryResult = {
  source: Table;
  setParameters(parameters): boolean;
  destroy(): void;
};
```

`null` from `prepareQuery`, or `false` from `setParameters`, sends the query to the CPU. An extension fits because the app imports it explicitly, and because hiding rows needs a shader change in the layer.

## Which queries qualify

| Query | Proof of concept | Proposed |
| --- | --- | --- |
| `SELECT * ... WHERE` | GPU | GPU |
| Computed columns, such as `value * 2 AS radius` | CPU | GPU, bound to column props such as `radii` |
| `GROUP BY` and aggregates | CPU | GPU, once a layer can draw a GPU-written row count |
| `ORDER BY`, `LIMIT` | CPU | GPU, with the same layer |
| Joins, `UNION ALL` | CPU | Later, with the multi-table work in #11362 |

The data also has to qualify:

- An in-memory Arrow table, or a promise for one. A URL query stays with the loader, which can filter before download.
- Filter columns of type Float32, Int32 or Uint32. luma.gl also accepts dictionary-encoded text. **Float64 and Int64 do not qualify.** This matters in practice: `tableFromArrays` with plain arrays gives Float64, and so does DuckDB `DOUBLE`.
- No `dataTransform`, because it could reorder the rows.
- No custom `sqlParser`, because it owns its grammar.
- A layer that draws one instance per row through the attribute manager. Paths and polygons need a lookup by row index in the shader.
- A column small enough for one storage buffer binding on the device.

luma.gl can plan a query against an empty table with the same schema. That allocates no GPU buffers, so deck.gl can check a query before it uploads anything. The proof of concept does not do this yet.

## Fallback rules

1. Fallback is per layer and per query. The extension logs the reason.
2. Only a query that cannot run on the GPU falls back. An SQL error then comes from the CPU path, as it does today.
3. A new parameter value can cause fallback. For example, `0.5` against an Int32 column runs on the CPU.
4. On WebGL the extension does nothing.
5. Not handled yet: WebGPU reports shader and memory errors later, after the query was accepted. The final version needs an error scope around the first run.

## Differences between CPU and GPU results

Tests in the proof of concept assert each of these.

| Case | CPU | GPU |
| --- | --- | --- |
| `value = 0.1`, Float32 column storing 0.1 | No match. Compares as Float64 | Match. Rounds 0.1 to Float32 |
| NaN or Infinity in a compared column | The query throws | IEEE comparison. `NOT (NaN > 1)` selects the row |
| Division by zero, integer or float overflow | The query throws | Null, so the filter drops the row |
| Null values and null parameters | Row is dropped | Same |
| Int32 above 2^24 | Exact | Same |

The first row is the one most users could meet: a slider at exactly `0.1` includes or excludes boundary rows depending on the backend. Rounding numeric parameters to Float32 on the CPU, when the column is Float32, would remove it.

Checked errors are silent on the GPU. luma.gl could return an error count that deck.gl reads back without blocking.

## Picking and row identity

The two paths give different indices, and the final API has to settle this:

- On the GPU the layer keeps the source table, so `info.index` and `info.object` refer to source rows.
- On the CPU the layer gets the filtered table, so `info.index` is a position in the result.

An app that reads `info.object` works on both. An app that uses `info.index` does not. I suggest that `info.index` always means the source row for a row-preserving query, with the CPU path keeping a source row column. Grouped rows have no source row, so there the index would be the group.

`data`, `onDataLoad` and `getBounds()` also see all source rows on the GPU path.

## Buffer ownership

- The query result owns the uploaded filter columns, the compiled graph and the mask. The layer's attributes borrow the mask.
- A replaced result stays alive until the layer's next update, because the models bind it until then. Destroying it earlier broke picking in a test.
- A result that arrives after a newer request is destroyed and never bound.
- Removing the layer destroys its result.
- Each layer uploads its own copy of the filter columns. Sharing one upload between layers belongs with the shared tables in #11362.
- Device loss is not handled.

## Bundle size

Measured with esbuild, minified and gzipped, for an app with `Deck` and `ScatterplotLayer`:

| Part | Size |
| --- | --- |
| App without the extension, loaded at start | 418 kB |
| Added at start by the extension | 43 kB |
| Added when a GPU query first runs | 159 kB |

The 159 kB includes Apache Arrow modules that an Arrow app may already load.

The dynamic import alone does not keep the start size flat. Core already imports `@luma.gl/graph/api`. Once anything in the app uses the command graph, esbuild moves that code into a chunk loaded at start, even though only the lazy part needs it. So the import must be opt-in as well as lazy: if core contained the dynamic import, every app could pay the 43 kB. A separate luma.gl entry point for the command graph might fix this. I have not tested that, or other bundlers.

## What belongs where

**deck.gl:** the props, the choice of backend, fallback, picking, ownership, and binding results to layers.

**luma.gl:** SQL planning, execution and parameters. Four additions would help:

1. Vertex usage on `selectionMask`. Computed columns have it and the mask does not, so the proof of concept copies the mask on every change.
2. A documented way to plan from a schema alone.
3. A list of the columns a plan reads. deck.gl walks the parsed SQL to find them now.
4. An error count for checked errors.

**math.gl:** one definition of comparison, NaN and overflow behavior for both backends, with shared test cases.

## When not to use this

`DataFilterExtension` already filters on up to four numeric ranges by changing a uniform, and it works on WebGL. It is the better choice for a plain range slider. A GPU query helps when the filter is an expression, has null rules, combines columns with `OR`, or comes from SQL the app already has.

## Suggested order

1. Land parameters on the CPU path through #11194.
2. Add the core hook and the row filter as an experimental extension.
3. Bind computed columns to column props.
4. Add grouped and ordered queries, using a layer that draws GPU-selected rows.

## Open questions

1. Should `info.index` mean the source row on both paths?
2. Should Float64 columns be allowed with an explicit opt-in to Float32 rounding?
3. Is an extension the right opt-in, or should `Deck` take a query backend, as it takes `sqlParser`?
