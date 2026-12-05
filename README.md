# Athena Query Result Pager

[![npm version](https://img.shields.io/npm/v/athena-query-result-pager?style=flat-square)](https://www.npmjs.com/package/athena-query-result-pager)
[![license](https://img.shields.io/npm/l/athena-query-result-pager?style=flat-square)](https://www.npmjs.com/package/athena-query-result-pager)
[![Node.js](https://img.shields.io/node/v/athena-query-result-pager?style=flat-square)](https://www.npmjs.com/package/athena-query-result-pager)
[![build](https://img.shields.io/github/actions/workflow/status/gammarers-aws-sdk-extensions/athena-query-result-pager/build.yml?label=build&style=flat-square)](https://github.com/gammarers-aws-sdk-extensions/athena-query-result-pager/actions/workflows/build.yml)

Paginate [AWS Athena](https://docs.aws.amazon.com/athena/latest/ug/v3-sdk.html) **`GetQueryResults`** calls with AWS SDK v3. This library walks **`NextToken`**, parses tabular rows with [athena-query-result-parser](https://www.npmjs.com/package/athena-query-result-parser) (0.8+), and forwards **`MaxResults`**, **`QueryResultType`**, and optional **`ParseResultSetOptions`** from **`PagerOptions`** on every page fetch.

## Features

- Sends paginated Athena **`GetQueryResults`** requests (`NextToken` / **`MaxResults`**).
- Isolates parser state per query via **`forExecution({ queryExecutionId })`** → **`AthenaQueryExecutionPager`** (separate handles may run concurrently; overlapping use of the same handle throws **`AthenaQueryResultPagerConcurrentAccessError`**). `forExecution(queryExecutionId)` still works.
- Forwards **`QueryResultType`** and **`parseResultSetOptions`** on every request / parse (including **`QueryResultType.DATA_MANIFEST`** when Athena supports it).
- Paired page and row APIs for raw **`ParsedRow`** or custom **`RowParser<T>`**, with or without parser diagnostics (`fetchPage` / `fetchPageWith`, `fetchPageDetailed` / `fetchPageWithDetailed`, `iteratePages` / `iteratePagesWith`, `iteratePagesDetailed` / `iteratePagesWithDetailed`, `iterateRows` / `iterateRowsDetailed`).
- Async generators walk pages or rows without holding the full result set in memory.
- Stops a long page walk when the caller aborts an **`AbortSignal`**: the in-flight **`GetQueryResults`** is cancelled and no further page is requested. Cancellation throws **`AthenaQueryResultPagerAbortError`**.
- Reports **`pageIndex`** (zero-based) and **`cumulativeRowCount`** on each page for that execution handle, in the order of successful fetches since creation or **`reset()`**.
- Copies optional **`updateCount`** from `GetQueryResults` `UpdateCount` onto each page for INSERT, CTAS, and similar statements. SELECT pages omit the property. A returned **`0`** is kept.
- Optional **`waitUntilSucceeded({ queryExecutionId })`** calls **`GetQueryExecution`** until the state is **`SUCCEEDED`** and returns that **`QueryExecution`**. It does not start the query. `waitUntilSucceeded(queryExecutionId, options?)` still works. **`FAILED`**, a missing state, or an unexpected state throws **`AthenaQueryResultPagerQueryFailedError`**. **`CANCELLED`** throws **`AthenaQueryResultPagerQueryCancelledError`**.
- Fail-fast typed errors for invalid **`maxResults`**, invalid **`intervalMs`**, and empty **`queryExecutionId`**.
- Re-exports **`QueryResultType`**, parser types, parser errors, and parser utilities from the package entry point.
- Compared with the SDK’s [`paginateGetQueryResults`](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/Package/-aws-sdk-client-athena/Function/paginateGetQueryResults/): this package returns parsed rows (and optional typed mapping) instead of raw SDK page objects.

## How it works

1. Construct **`AthenaQueryResultPager`** with an **`AthenaClient`** and optional **`PagerOptions`**.
2. Call **`forExecution({ queryExecutionId })`** to get an **`AthenaQueryExecutionPager`** with its own parser state. `forExecution(queryExecutionId)` still works.
3. The library does not start queries. Before paging, call **`waitUntilSucceeded`**, or wait yourself until the execution succeeds.
4. Use **`fetchPage`** / **`fetchPageWith`** / **`fetchPageDetailed`** / **`fetchPageWithDetailed`** or the **`iteratePages*`** / **`iterateRows`** / **`iterateRowsDetailed`** generators on that handle; pass **`nextToken`** from the previous page when paging manually. Pass **`abortSignal`** on those calls when the walk should be cancellable.

## Installation

### npm

```bash
npm install athena-query-result-pager
```

### yarn

```bash
yarn add athena-query-result-pager
```

### pnpm

```bash
pnpm add athena-query-result-pager
```

Runtime dependencies: `@aws-sdk/client-athena`, `athena-query-result-parser` **`^0.8.0`**. Your application typically already instantiates **`AthenaClient`** with credentials and Region.

## Usage

### Create a pager and execution handle

```ts
import { AthenaClient } from '@aws-sdk/client-athena';
import { AthenaQueryResultPager } from 'athena-query-result-pager';

const client = new AthenaClient();
const pager = new AthenaQueryResultPager(client, {
  parseResultSetOptions: {
    columnCountMismatchBehavior: 'throw',
    headerRowDetectionStrategy: 'safe',
  },
});

const execution = pager.forExecution({ queryExecutionId: 'query-execution-id' });
```

`pager.forExecution('query-execution-id')` still works.

### Wait until the query succeeds

```ts
const queryExecution = await pager.waitUntilSucceeded({ queryExecutionId: 'query-execution-id' });
console.log(queryExecution.Status?.State);

const execution = pager.forExecution({ queryExecutionId: 'query-execution-id' });
```

`waitUntilSucceeded('query-execution-id')` still works. `waitUntilSucceeded` does not start the query. Omit it when you already know the execution succeeded. Pass `abortSignal` to stop waiting. A blank `queryExecutionId` throws **`AthenaQueryResultPagerEmptyQueryExecutionIdError`**.

### Fetch pages

```ts
const page = await execution.fetchPage();
console.log(
  page.rows,
  page.nextToken,
  page.rowCount,
  page.pageIndex,
  page.cumulativeRowCount,
  page.updateCount,
);

if (AthenaQueryResultPager.hasNextPage(page)) {
  const nextPage = await execution.fetchPage({ nextToken: page.nextToken });
  // ...
}

const detailed = await execution.fetchPageDetailed();
console.log(detailed.diagnostics.headerRowDecision, detailed.diagnostics.rawRowCount);
```

`execution.fetchPage(page.nextToken)` still works. Prefer `{ nextToken }` when you also pass `abortSignal`.

`pageIndex` starts at `0` for the first page this handle returns. `cumulativeRowCount` is the sum of `rowCount` through that page. Both follow call order, including pages read by `iterateRows`, and `reset()` sets them back to `0`.

`updateCount` is Athena `UpdateCount` for INSERT, CTAS, and similar statements. The property is omitted when Athena does not send it. A returned `0` is kept.

### Custom row parser

```ts
import type { RowParser } from 'athena-query-result-pager';

interface MyRow {
  id: string;
  name: string;
}
const rowParser: RowParser<MyRow> = (row) => {
  if (row.name == null || row.name === '') return null;
  return { id: row['id'] ?? '', name: row.name };
};

const page = await execution.fetchPageWith({ rowParser });

const detailed = await execution.fetchPageWithDetailed({ rowParser });
console.log(detailed.rows, detailed.rowCount, detailed.diagnostics.parsedRowCount);
```

`fetchPageWith(rowParser)` and `fetchPageWithDetailed(rowParser, page.nextToken)` still work.

`rowCount` is the number of rows after the row parser drops `null`. `diagnostics.parsedRowCount` is the parser count before that drop. `iterateRowsDetailed` repeats the page's diagnostics on every row from that page.

### Iterate pages or rows

```ts
for await (const page of execution.iteratePages()) {
  console.log(page.rowCount, page.rows);
}

for await (const page of execution.iteratePagesDetailed()) {
  console.log(page.diagnostics.truncatedByMaxRows);
}

for await (const page of execution.iteratePagesWith({ rowParser })) {
  console.log(page.rows);
}

for await (const page of execution.iteratePagesWithDetailed({ rowParser })) {
  console.log(page.rows, page.diagnostics.truncatedByMaxRows);
}

for await (const row of execution.iterateRows()) {
  console.log(row);
}

for await (const row of execution.iterateRows({ rowParser })) {
  console.log(row);
}

for await (const item of execution.iterateRowsDetailed()) {
  console.log(item.row, item.pageIndex, item.diagnostics.headerRowDecision);
}

for await (const item of execution.iterateRowsDetailed({ rowParser })) {
  console.log(item.row);
}
```

`iteratePagesWith(rowParser)`, `iterateRows(rowParser)`, and the other positional `rowParser` arguments still work.

### Cancel paging

Pass `abortSignal` to stop an in-flight `GetQueryResults` and to skip later pages or rows. An aborted call throws `AthenaQueryResultPagerAbortError`.

```ts
import { AthenaQueryResultPagerAbortError } from 'athena-query-result-pager';

const controller = new AbortController();

try {
  for await (const page of execution.iteratePages({ abortSignal: controller.signal })) {
    console.log(page.rowCount);
    controller.abort();
  }
} catch (error) {
  if (error instanceof AthenaQueryResultPagerAbortError) {
    console.log(error.code);
  }
}
```

`fetchPage({ nextToken, abortSignal })` and `iterateRows({ rowParser, abortSignal })` take the same signal. `iterateRows(rowParser, { abortSignal })` still works.

### Header-row decision and reset

```ts
await execution.fetchPage();
const decision = execution.getLastHeaderRowDecision();
console.log(decision?.skipped, decision?.reason);

execution.reset();
```

### Concurrent handles

```ts
const execA = pager.forExecution({ queryExecutionId: 'exec-a' });
const execB = pager.forExecution({ queryExecutionId: 'exec-b' });
await Promise.all([execA.fetchPage(), execB.fetchPage()]); // OK

const exec = pager.forExecution({ queryExecutionId: 'exec-1' });
const pending = exec.fetchPage();
await exec.fetchPage(); // throws AthenaQueryResultPagerConcurrentAccessError
await pending;
```

### Caller responsibilities

- **Query not finished yet** — Call **`waitUntilSucceeded`**, or wait yourself until **`GetQueryExecution`** reports **`SUCCEEDED`**, before paging. The helper does not start the query.
- **Throttling and transient API errors** — Configure retry on **`AthenaClient`** or at the call site; this package does not add Athena-specific backoff.
- **Cancelling a long walk** — Pass **`abortSignal`**. This package does not impose a wall-clock timeout. Throttling retries stay on **`AthenaClient`**.
- **Failed / cancelled queries** — **`waitUntilSucceeded`** throws **`AthenaQueryResultPagerQueryFailedError`** or **`AthenaQueryResultPagerQueryCancelledError`**. A page fetch still assumes an execution that can return result pages.

AWS SDK errors and parser errors from **`athena-query-result-parser`** propagate unchanged. Aborting **`abortSignal`** reports **`AthenaQueryResultPagerAbortError`**. When a request was already in flight, **`cause`** is the SDK error.

## Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `maxResults` | `number` | `1000` | Athena `MaxResults` per request; integer **`1..1000`**. Invalid values throw **`AthenaQueryResultPagerInvalidMaxResultsError`**. |
| `queryResultType` | `QueryResultType` | `QueryResultType.DATA_ROWS` | Forwarded on every `GetQueryResults` call. Import from this package (re-exported from `@aws-sdk/client-athena`). |
| `parseResultSetOptions` | `ParseResultSetOptions` | parser defaults | Forwarded to every parse on execution handles (`skipHeaderRow`, `columnCountMismatchBehavior`, `maxRows`, …). |

**`forExecution({ queryExecutionId })`** takes **`ForExecutionOptions`**. `forExecution(queryExecutionId)` still works. Leading and trailing whitespace is removed before the id is stored. An empty or whitespace-only id throws **`AthenaQueryResultPagerEmptyQueryExecutionIdError`**.

### Per-call options

`fetchPage` and `fetchPageDetailed` take **`FetchPageOptions`**. `fetchPageWith` and `fetchPageWithDetailed` take **`FetchPageWithOptions`**. `iteratePages` and `iteratePagesDetailed` take **`PagerAbortOptions`**. `iteratePagesWith`, `iteratePagesWithDetailed`, and the mapped forms of `iterateRows` and `iterateRowsDetailed` take **`RowParserCallOptions`**. Unmapped row walks take **`PagerAbortOptions`**. Positional `nextToken` and `rowParser` arguments still work.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `abortSignal` | `AbortSignal` | omitted | Cancels the in-flight `GetQueryResults` and stops later pages or rows. Throws **`AthenaQueryResultPagerAbortError`**. |
| `nextToken` | `string` | omitted | **`FetchPageOptions`** and **`FetchPageWithOptions`**. Continuation token from the previous page. |
| `rowParser` | `RowParser<T>` | required | **`FetchPageWithOptions`** and **`RowParserCallOptions`**. Maps each row. `null` drops that row. |

### Wait options

**`waitUntilSucceeded({ queryExecutionId })`** takes **`WaitUntilSucceededRequest`**. `waitUntilSucceeded(queryExecutionId, options?)` still works and then takes **`WaitUntilSucceededOptions`**, which does not include the id. Leading and trailing whitespace is removed. An empty or whitespace-only id throws **`AthenaQueryResultPagerEmptyQueryExecutionIdError`**.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `queryExecutionId` | `string` | required | **`WaitUntilSucceededRequest`** only. Trimmed before `GetQueryExecution`. |
| `intervalMs` | `number` | `1000` | Delay between `GetQueryExecution` calls. A finite number greater than or equal to **`0`**. Invalid values throw **`AthenaQueryResultPagerInvalidWaitIntervalError`**. |
| `abortSignal` | `AbortSignal` | omitted | Stops the wait, including the in-flight `GetQueryExecution`. Throws **`AthenaQueryResultPagerAbortError`**. |

## Requirements

- Node.js **`>= 20.0.0`**
- **`@aws-sdk/client-athena`** — provide **`AthenaClient`**; **`QueryResultType`** is also re-exported by this package
- **`athena-query-result-parser`** **`^0.8.0`**

## License

This project is licensed under the (Apache-2.0) License.
