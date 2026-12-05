import {
  AthenaClient,
  GetQueryExecutionCommand,
  GetQueryResultsCommand,
  QueryExecutionState,
  QueryResultType,
  type GetQueryExecutionCommandOutput,
  type GetQueryResultsCommandInput,
  type GetQueryResultsCommandOutput,
  type QueryExecution,
} from '@aws-sdk/client-athena';
import {
  AthenaQueryResultParser,
  type HeaderRowDecision,
  type ParseResultSetDiagnostics,
  type ParseResultSetOptions,
  type ParsedRow,
  type RowParser,
} from 'athena-query-result-parser';
import { DEFAULT_MAX_RESULTS, DEFAULT_WAIT_INTERVAL_MS, MAX_MAX_RESULTS, MIN_MAX_RESULTS, MIN_WAIT_INTERVAL_MS } from './core/consts';
import {
  AthenaQueryResultPagerAbortError,
  AthenaQueryResultPagerConcurrentAccessError,
  AthenaQueryResultPagerEmptyQueryExecutionIdError,
  AthenaQueryResultPagerInvalidMaxResultsError,
  AthenaQueryResultPagerInvalidWaitIntervalError,
  AthenaQueryResultPagerQueryCancelledError,
  AthenaQueryResultPagerQueryFailedError,
} from './core/errors';
import { hasNextPageToken, isAbortRequested, isBlankQueryExecutionId, isInProgressQueryExecutionState, normalizeQueryExecutionId } from './core/pager-predicates';

/** Default `QueryResultType` forwarded to Athena `GetQueryResults`. */
const DEFAULT_QUERY_RESULT_TYPE = QueryResultType.DATA_ROWS;

/**
 * One page of Athena query results returned by {@link AthenaQueryExecutionPager} after a fetch or generator step.
 *
 * @typeParam T - Row representation; use {@link ParsedRow} or a type produced by {@link RowParser}.
 */
export interface PageResult<T> {
  /** Parsed rows for this page only. */
  rows: T[];
  /** Continuation token for the following page (`undefined` when this is the last page). */
  nextToken?: string;
  /** Same as `rows.length` for convenience. */
  rowCount: number;
  /**
   * Zero-based index of this page among pages this handle has returned since construction
   * or {@link AthenaQueryExecutionPager.reset}.
   * The index follows call order on that handle, not the Athena continuation token.
   */
  pageIndex: number;
  /**
   * Parsed rows returned by this handle through this page, including {@link PageResult.rowCount}.
   * Counted since construction or {@link AthenaQueryExecutionPager.reset}.
   */
  cumulativeRowCount: number;
  /**
   * Rows affected by an INSERT, CTAS, or similar statement (`GetQueryResults` `UpdateCount`).
   * Omitted when Athena does not send `UpdateCount`, which is typical for SELECT.
   * A returned `0` is kept.
   */
  updateCount?: number;
}

/**
 * One page of Athena query results with {@link ParseResultSetDiagnostics} from
 * {@link AthenaQueryResultParser.parseResultSetDetailed}.
 *
 * @typeParam T - Row representation. Defaults to {@link ParsedRow}. A {@link RowParser} page uses that parser's output type.
 */
export interface PageDetailedResult<T = ParsedRow> extends PageResult<T> {
  /** Parser diagnostics for this page only (header-row decision, raw row count, truncation, …). */
  diagnostics: ParseResultSetDiagnostics;
}

/**
 * One row from {@link AthenaQueryExecutionPager.iterateRowsDetailed}, plus the diagnostics of the page that produced it.
 *
 * Diagnostics describe the page, so every row from the same page shares one {@link RowDetailedResult.diagnostics} value.
 * {@link RowDetailedResult.cumulativeRowCount} is that page's {@link PageResult.cumulativeRowCount}, not a count of rows yielded so far.
 *
 * @typeParam T - {@link ParsedRow}, or the output of a {@link RowParser}.
 */
export interface RowDetailedResult<T> {
  /** This row. `null` rows from a {@link RowParser} are omitted before a result is built. */
  row: T;
  /** Parser diagnostics for the page that produced {@link RowDetailedResult.row}. */
  diagnostics: ParseResultSetDiagnostics;
  /** {@link PageResult.pageIndex} of the page that produced {@link RowDetailedResult.row}. */
  pageIndex: number;
  /** {@link PageResult.cumulativeRowCount} of the page that produced {@link RowDetailedResult.row}. */
  cumulativeRowCount: number;
  /**
   * {@link PageResult.updateCount} of the page that produced {@link RowDetailedResult.row}.
   * Omitted when that page omits it. A returned `0` is kept.
   */
  updateCount?: number;
}

/**
 * Settings applied to every `GetQueryResults` invocation made by {@link AthenaQueryExecutionPager}.
 */
export interface PagerOptions {
  /**
   * `MaxResults` per request — must be an integer from 1 through 1000 (Athena limits).
   * @defaultValue 1000
   */
  maxResults?: number;
  /**
   * Athena `GetQueryResults` {@link QueryResultType} — any member of the AWS SDK enum
   * (for example {@link QueryResultType.DATA_ROWS} for tabular rows or {@link QueryResultType.DATA_MANIFEST}
   * for CTAS / UNLOAD / INSERT manifest outputs when Athena supports them).
   * @defaultValue {@link QueryResultType.DATA_ROWS}
   */
  queryResultType?: QueryResultType;
  /**
   * Options forwarded to every {@link AthenaQueryResultParser.parseResultSet} /
   * {@link AthenaQueryResultParser.parseResultSetWith} call (for example
   * `columnCountMismatchBehavior`, `skipHeaderRow`, `headerRowDetectionStrategy`,
   * `unavailableResultBehavior`, `maxRows`).
   *
   * @see ParseResultSetOptions
   */
  parseResultSetOptions?: ParseResultSetOptions;
}

/**
 * Cancellation shared by fetch and iterate calls.
 */
export interface PagerAbortOptions {
  /**
   * Cancels the in-flight `GetQueryResults` request and stops further paging.
   * Aborted calls throw {@link AthenaQueryResultPagerAbortError}.
   */
  readonly abortSignal?: AbortSignal;
}

/**
 * Options for a single page fetch.
 *
 * Pass this object when a call needs {@link PagerAbortOptions.abortSignal}.
 * A positional continuation-token string is still accepted.
 */
export interface FetchPageOptions extends PagerAbortOptions {
  /**
   * Continuation token from the previous page. Omit on the first page.
   */
  readonly nextToken?: string;
}

/**
 * Options for {@link AthenaQueryResultPager.waitUntilSucceeded}.
 */
export interface WaitUntilSucceededOptions extends PagerAbortOptions {
  /**
   * Delay between `GetQueryExecution` calls, in milliseconds.
   * A finite number greater than or equal to 0.
   * @defaultValue 1000
   */
  readonly intervalMs?: number;
}

/**
 * Arguments for {@link AthenaQueryResultPager.forExecution}.
 *
 * `forExecution(queryExecutionId)` still works.
 */
export interface ForExecutionOptions {
  /**
   * Athena query execution identifier.
   * Leading and trailing whitespace is removed before the id is stored.
   */
  readonly queryExecutionId: string;
}

/**
 * Arguments for the options form of {@link AthenaQueryResultPager.waitUntilSucceeded}.
 *
 * `waitUntilSucceeded(queryExecutionId, options?)` still works.
 * That positional form keeps the id out of {@link WaitUntilSucceededOptions}.
 */
export interface WaitUntilSucceededRequest extends WaitUntilSucceededOptions {
  /**
   * Athena query execution identifier.
   * Leading and trailing whitespace is removed before the id is sent.
   */
  readonly queryExecutionId: string;
}

/**
 * Arguments for the options form of `fetchPageWith` and `fetchPageWithDetailed`.
 *
 * `fetchPageWith(rowParser, nextTokenOrOptions?)` still works.
 */
export interface FetchPageWithOptions<T> extends FetchPageOptions {
  /**
   * Converts each dictionary row into `T`. `null` drops the row.
   */
  readonly rowParser: RowParser<T>;
}

/**
 * Arguments for the options form of a page or row walk that maps rows.
 *
 * The positional `rowParser` argument still works.
 * Walks that do not map rows keep using {@link PagerAbortOptions}.
 */
export interface RowParserCallOptions<T> extends PagerAbortOptions {
  /**
   * Converts each dictionary row into `T`. `null` drops the row.
   */
  readonly rowParser: RowParser<T>;
}

type NormalizedPagerOptions = Required<Pick<PagerOptions, 'maxResults' | 'queryResultType'>>;

const resolveFetchPageArguments = (
  nextTokenOrOptions?: string | FetchPageOptions,
): FetchPageOptions => {
  if (typeof nextTokenOrOptions === 'string') {
    return { nextToken: nextTokenOrOptions };
  }

  return nextTokenOrOptions ?? {};
};

const isRowParser = <T>(
  value: RowParser<T> | PagerAbortOptions | undefined,
): value is RowParser<T> => typeof value === 'function';

const queryExecutionIdOf = (
  queryExecutionIdOrOptions: string | ForExecutionOptions,
): string => {
  if (typeof queryExecutionIdOrOptions === 'string') {
    return queryExecutionIdOrOptions;
  }

  return queryExecutionIdOrOptions.queryExecutionId;
};

const resolveWaitUntilSucceededArguments = (
  queryExecutionIdOrOptions: string | WaitUntilSucceededRequest,
  options?: WaitUntilSucceededOptions,
): {
  readonly queryExecutionId: string;
  readonly intervalMs?: number;
  readonly abortSignal?: AbortSignal;
} => {
  if (typeof queryExecutionIdOrOptions === 'string') {
    return {
      queryExecutionId: queryExecutionIdOrOptions,
      intervalMs: options?.intervalMs,
      abortSignal: options?.abortSignal,
    };
  }

  return {
    queryExecutionId: queryExecutionIdOrOptions.queryExecutionId,
    intervalMs: queryExecutionIdOrOptions.intervalMs,
    abortSignal: queryExecutionIdOrOptions.abortSignal,
  };
};

const resolveFetchPageWithArguments = <T>(
  rowParserOrOptions: RowParser<T> | FetchPageWithOptions<T>,
  nextTokenOrOptions?: string | FetchPageOptions,
): { readonly rowParser: RowParser<T>; readonly nextToken?: string; readonly abortSignal?: AbortSignal } => {
  if (isRowParser(rowParserOrOptions)) {
    const page = resolveFetchPageArguments(nextTokenOrOptions);
    return {
      rowParser: rowParserOrOptions,
      nextToken: page.nextToken,
      abortSignal: page.abortSignal,
    };
  }

  return {
    rowParser: rowParserOrOptions.rowParser,
    nextToken: rowParserOrOptions.nextToken,
    abortSignal: rowParserOrOptions.abortSignal,
  };
};

const isRowParserCall = <T>(
  value: PagerAbortOptions,
): value is RowParserCallOptions<T> => 'rowParser' in value;

const resolveRequiredRowParserCall = <T>(
  rowParserOrOptions: RowParser<T> | RowParserCallOptions<T>,
  options?: PagerAbortOptions,
): { readonly rowParser: RowParser<T>; readonly abortSignal?: AbortSignal } => {
  if (isRowParser(rowParserOrOptions)) {
    return {
      rowParser: rowParserOrOptions,
      abortSignal: options?.abortSignal,
    };
  }

  return {
    rowParser: rowParserOrOptions.rowParser,
    abortSignal: rowParserOrOptions.abortSignal,
  };
};

const resolveIterateRowsArguments = <T>(
  rowParserOrOptions?: RowParser<T> | PagerAbortOptions,
  options?: PagerAbortOptions,
): { readonly rowParser?: RowParser<T>; readonly abortSignal?: AbortSignal } => {
  if (isRowParser(rowParserOrOptions)) {
    return {
      rowParser: rowParserOrOptions,
      abortSignal: options?.abortSignal,
    };
  }

  if (rowParserOrOptions !== undefined && isRowParserCall<T>(rowParserOrOptions)) {
    return {
      rowParser: rowParserOrOptions.rowParser,
      abortSignal: rowParserOrOptions.abortSignal,
    };
  }

  return { abortSignal: rowParserOrOptions?.abortSignal };
};

/**
 * Stops paging when the caller has already aborted.
 *
 * @param signal - Abort signal from the caller, if any.
 * @throws {AthenaQueryResultPagerAbortError} When `signal` is already aborted.
 */
const ensureNotAborted = (signal: AbortSignal | undefined): void => {
  if (!isAbortRequested(signal)) {
    return;
  }

  throw new AthenaQueryResultPagerAbortError();
};

/**
 * Waits between `GetQueryExecution` calls.
 *
 * A zero interval returns immediately so a caller can retry without sleeping.
 * An abort during the wait rejects and does not start the next request.
 */
const waitForInterval = (intervalMs: number, abortSignal: AbortSignal | undefined): Promise<void> => {
  ensureNotAborted(abortSignal);
  if (intervalMs === MIN_WAIT_INTERVAL_MS) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = (): void => {
      finish(() => {
        reject(new AthenaQueryResultPagerAbortError());
      });
    };
    const timer = setTimeout(() => {
      finish(resolve);
    }, intervalMs);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
};

/**
 * Copies one `GetQueryResults` response onto a page before position counters are applied.
 *
 * `updateCount` is included only when Athena sends `UpdateCount`, including `0`.
 * SELECT responses omit that field, so the property is left off the page.
 */
const resultPageFromResponse = <T>(
  response: GetQueryResultsCommandOutput,
  rows: T[],
): Omit<PageResult<T>, 'pageIndex' | 'cumulativeRowCount'> => {
  const page: Omit<PageResult<T>, 'pageIndex' | 'cumulativeRowCount'> = {
    rows,
    nextToken: response.NextToken,
    rowCount: rows.length,
  };
  if (typeof response.UpdateCount !== 'number') {
    return page;
  }

  return {
    ...page,
    updateCount: response.UpdateCount,
  };
};

/**
 * Maps parsed rows the same way {@link AthenaQueryResultParser.parseResultSetWith} does.
 *
 * Only `null` drops a row, matching that method's filter.
 */
const mapParsedRows = <T>(rows: readonly ParsedRow[], rowParser: RowParser<T>): T[] => {
  const mapped: T[] = [];
  for (const row of rows) {
    const parsed = rowParser(row);
    if (parsed === null) {
      continue;
    }

    mapped.push(parsed);
  }

  return mapped;
};

/**
 * Attaches one page's diagnostics and counters to a single row.
 *
 * `updateCount` stays off the result when the page omitted it.
 */
const rowDetailedFromPage = <T>(page: PageDetailedResult<T>, row: T): RowDetailedResult<T> => {
  const detailed: RowDetailedResult<T> = {
    row,
    diagnostics: page.diagnostics,
    pageIndex: page.pageIndex,
    cumulativeRowCount: page.cumulativeRowCount,
  };
  if (typeof page.updateCount !== 'number') {
    return detailed;
  }

  return {
    ...detailed,
    updateCount: page.updateCount,
  };
};

/**
 * Factory for execution-scoped Athena result pagers.
 *
 * Holds shared `AthenaClient` and {@link PagerOptions} only. Call {@link AthenaQueryResultPager.forExecution}
 * to obtain an {@link AthenaQueryExecutionPager} with its own parser state.
 *
 * Does not start queries or add Athena-specific retry. Call {@link AthenaQueryResultPager.waitUntilSucceeded}
 * or wait yourself until the execution succeeds, and configure SDK / application-level retry for throttling.
 *
 * @see {@link https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/athena/command/GetQueryResultsCommand/ | GetQueryResultsCommand (AWS SDK)}
 */
export class AthenaQueryResultPager {

  /**
   * Reports whether another results page is available for the same query execution.
   *
   * @typeParam T - Row type held in {@link PageResult.rows}.
   * @param pageResult - The most recently retrieved page from `fetchPage`, `fetchPageWith`, or a page iterator.
   * @returns `true` when {@link PageResult.nextToken} is defined and another page should be fetched.
   */
  static readonly hasNextPage = <T>(pageResult: PageResult<T>): boolean =>
    hasNextPageToken(pageResult.nextToken);

  /** SDK v3 client used for `GetQueryResults` and `GetQueryExecution`. */
  private readonly client: AthenaClient;
  /** Normalized pager settings (every field set after merging defaults). */
  private readonly options: NormalizedPagerOptions;
  /** Parser options applied on every page parse (undefined uses parser defaults). */
  private readonly parseResultSetOptions?: ParseResultSetOptions;

  /**
   * Creates a pager bound to `client` with optional per-request defaults.
   *
   * @param client - SDK v3 `AthenaClient` used to call `GetQueryResults` and `GetQueryExecution`.
   * @param options - Optional `MaxResults`, `QueryResultType`, and `ParseResultSetOptions`; defaults apply when omitted.
   * @throws {AthenaQueryResultPagerInvalidMaxResultsError} When `maxResults` is not an integer in `1..1000` inclusive.
   */
  constructor(client: AthenaClient, options: PagerOptions = {}) {
    const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
    if (
      !Number.isInteger(maxResults)
      || maxResults < MIN_MAX_RESULTS
      || maxResults > MAX_MAX_RESULTS
    ) {
      throw new AthenaQueryResultPagerInvalidMaxResultsError(maxResults);
    }

    this.client = client;
    this.options = {
      maxResults,
      queryResultType: options.queryResultType ?? DEFAULT_QUERY_RESULT_TYPE,
    };
    this.parseResultSetOptions = options.parseResultSetOptions;
  }

  /**
   * Returns an execution-scoped handle with its own parser state.
   *
   * Pass {@link ForExecutionOptions}. `forExecution(queryExecutionId)` still works.
   * Separate handles may run concurrently. Concurrent fetch or iteration on the **same** handle
   * throws {@link AthenaQueryResultPagerConcurrentAccessError}.
   * Leading and trailing whitespace is removed before the id is stored.
   *
   * @param options - {@link ForExecutionOptions}.
   * @param queryExecutionId - Athena query execution identifier.
   * @returns A handle bound to the trimmed `queryExecutionId`.
   * @throws {AthenaQueryResultPagerEmptyQueryExecutionIdError} When `queryExecutionId` is empty or whitespace only.
   */
  readonly forExecution: {
    /**
     * Returns an execution-scoped handle with its own parser state.
     *
     * Pass {@link ForExecutionOptions}. `forExecution(queryExecutionId)` still works.
     * Separate handles may run concurrently. Concurrent fetch or iteration on the **same** handle
     * throws {@link AthenaQueryResultPagerConcurrentAccessError}.
     * Leading and trailing whitespace is removed before the id is stored.
     *
     * @param options - {@link ForExecutionOptions}.
     * @returns A handle bound to the trimmed `queryExecutionId`.
     * @throws {AthenaQueryResultPagerEmptyQueryExecutionIdError} When `queryExecutionId` is empty or whitespace only.
     */
    (options: ForExecutionOptions): AthenaQueryExecutionPager;
    /**
     * Returns an execution-scoped handle with its own parser state.
     *
     * Pass {@link ForExecutionOptions}. `forExecution(queryExecutionId)` still works.
     * Separate handles may run concurrently. Concurrent fetch or iteration on the **same** handle
     * throws {@link AthenaQueryResultPagerConcurrentAccessError}.
     * Leading and trailing whitespace is removed before the id is stored.
     *
     * @param queryExecutionId - Athena query execution identifier.
     * @returns A handle bound to the trimmed `queryExecutionId`.
     * @throws {AthenaQueryResultPagerEmptyQueryExecutionIdError} When `queryExecutionId` is empty or whitespace only.
     */
    (queryExecutionId: string): AthenaQueryExecutionPager;
  } = (queryExecutionIdOrOptions: string | ForExecutionOptions): AthenaQueryExecutionPager => {
      const queryExecutionId = queryExecutionIdOf(queryExecutionIdOrOptions);
      if (isBlankQueryExecutionId(queryExecutionId)) {
        throw new AthenaQueryResultPagerEmptyQueryExecutionIdError();
      }

      return AthenaQueryExecutionPager.create(
        this.client,
        this.options,
        this.parseResultSetOptions,
        queryExecutionId,
      );
    };

  /**
   * Reads one `GetQueryExecution` response (caller already validated the id).
   *
   * @param queryExecutionId - Trimmed Athena query execution identifier.
   * @param abortSignal - Cancels this request when aborted.
   * @returns The execution payload from this response.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during `send`.
   * @throws {AthenaQueryResultPagerQueryFailedError} When Athena omits `QueryExecution`.
   */
  private readonly sendGetQueryExecution = async (
    queryExecutionId: string,
    abortSignal?: AbortSignal,
  ): Promise<QueryExecution> => {
    ensureNotAborted(abortSignal);

    const command = new GetQueryExecutionCommand({ QueryExecutionId: queryExecutionId });
    const sendCommand = (): Promise<GetQueryExecutionCommandOutput> => {
      if (abortSignal === undefined) {
        return this.client.send(command);
      }

      return this.client.send(command, { abortSignal });
    };

    let response: GetQueryExecutionCommandOutput;
    try {
      response = await sendCommand();
    } catch (error) {
      if (!isAbortRequested(abortSignal)) {
        throw error;
      }

      throw new AthenaQueryResultPagerAbortError(error);
    }

    ensureNotAborted(abortSignal);
    if (response.QueryExecution === undefined) {
      throw new AthenaQueryResultPagerQueryFailedError(queryExecutionId, undefined, undefined);
    }

    return response.QueryExecution;
  };

  /**
   * Calls `GetQueryExecution` until the execution state is `SUCCEEDED`.
   *
   * Does not start the query. `QUEUED` and `RUNNING` wait and try again.
   * Pass {@link WaitUntilSucceededRequest}. `waitUntilSucceeded(queryExecutionId, options?)` still works.
   * Leading and trailing whitespace is removed from `queryExecutionId` before it is sent.
   *
   * @param options - {@link WaitUntilSucceededRequest}, or {@link WaitUntilSucceededOptions} when the id is positional.
   * @param queryExecutionId - Athena query execution identifier.
   * @returns The succeeded {@link QueryExecution}.
   * @throws {AthenaQueryResultPagerEmptyQueryExecutionIdError} When `queryExecutionId` is empty or whitespace only.
   * @throws {AthenaQueryResultPagerInvalidWaitIntervalError} When `intervalMs` is not a finite number greater than or equal to 0.
   * @throws {AthenaQueryResultPagerQueryFailedError} When the state is `FAILED`, missing, or not a known in-progress state.
   * @throws {AthenaQueryResultPagerQueryCancelledError} When the state is `CANCELLED`.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` aborts before a call, during a call, or while waiting.
   */
  readonly waitUntilSucceeded: {
    /**
     * Calls `GetQueryExecution` until the execution state is `SUCCEEDED`.
     *
     * Does not start the query. `QUEUED` and `RUNNING` wait and try again.
     * Pass {@link WaitUntilSucceededRequest}. `waitUntilSucceeded(queryExecutionId, options?)` still works.
     * Leading and trailing whitespace is removed from `queryExecutionId` before it is sent.
     *
     * @param options - {@link WaitUntilSucceededRequest}.
     * @returns The succeeded {@link QueryExecution}.
     * @throws {AthenaQueryResultPagerEmptyQueryExecutionIdError} When `queryExecutionId` is empty or whitespace only.
     * @throws {AthenaQueryResultPagerInvalidWaitIntervalError} When `intervalMs` is not a finite number greater than or equal to 0.
     * @throws {AthenaQueryResultPagerQueryFailedError} When the state is `FAILED`, missing, or not a known in-progress state.
     * @throws {AthenaQueryResultPagerQueryCancelledError} When the state is `CANCELLED`.
     * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` aborts before a call, during a call, or while waiting.
     */
    (options: WaitUntilSucceededRequest): Promise<QueryExecution>;
    /**
     * Calls `GetQueryExecution` until the execution state is `SUCCEEDED`.
     *
     * Does not start the query. `QUEUED` and `RUNNING` wait and try again.
     * Pass {@link WaitUntilSucceededRequest}. `waitUntilSucceeded(queryExecutionId, options?)` still works.
     * Leading and trailing whitespace is removed from `queryExecutionId` before it is sent.
     *
     * @param queryExecutionId - Athena query execution identifier.
     * @param options - {@link WaitUntilSucceededOptions}. Abort signal and delay between calls.
     * @returns The succeeded {@link QueryExecution}.
     * @throws {AthenaQueryResultPagerEmptyQueryExecutionIdError} When `queryExecutionId` is empty or whitespace only.
     * @throws {AthenaQueryResultPagerInvalidWaitIntervalError} When `intervalMs` is not a finite number greater than or equal to 0.
     * @throws {AthenaQueryResultPagerQueryFailedError} When the state is `FAILED`, missing, or not a known in-progress state.
     * @throws {AthenaQueryResultPagerQueryCancelledError} When the state is `CANCELLED`.
     * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` aborts before a call, during a call, or while waiting.
     */
    (queryExecutionId: string, options?: WaitUntilSucceededOptions): Promise<QueryExecution>;
  } = async (
      queryExecutionIdOrOptions: string | WaitUntilSucceededRequest,
      options?: WaitUntilSucceededOptions,
    ): Promise<QueryExecution> => {
      const resolved = resolveWaitUntilSucceededArguments(queryExecutionIdOrOptions, options);
      if (isBlankQueryExecutionId(resolved.queryExecutionId)) {
        throw new AthenaQueryResultPagerEmptyQueryExecutionIdError();
      }

      const intervalMs = resolved.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS;
      if (!Number.isFinite(intervalMs) || intervalMs < MIN_WAIT_INTERVAL_MS) {
        throw new AthenaQueryResultPagerInvalidWaitIntervalError(intervalMs);
      }

      const normalizedQueryExecutionId = normalizeQueryExecutionId(resolved.queryExecutionId);
      const abortSignal = resolved.abortSignal;
      let execution = await this.sendGetQueryExecution(normalizedQueryExecutionId, abortSignal);

      while (isInProgressQueryExecutionState(execution.Status?.State)) {
        await waitForInterval(intervalMs, abortSignal);
        execution = await this.sendGetQueryExecution(normalizedQueryExecutionId, abortSignal);
      }

      const state = execution.Status?.State;
      if (state === QueryExecutionState.SUCCEEDED) {
        return execution;
      }
      if (state === QueryExecutionState.CANCELLED) {
        throw new AthenaQueryResultPagerQueryCancelledError(
          normalizedQueryExecutionId,
          execution.Status?.StateChangeReason,
        );
      }

      throw new AthenaQueryResultPagerQueryFailedError(
        normalizedQueryExecutionId,
        state,
        execution.Status?.StateChangeReason,
      );
    };
}

/**
 * Paginates `GetQueryResults` for a single Athena query execution.
 *
 * Owns a dedicated {@link AthenaQueryResultParser} so header-row state stays isolated per execution.
 * Overlapping fetch or iteration on this instance throws {@link AthenaQueryResultPagerConcurrentAccessError}.
 *
 * Provides paired APIs for raw {@link ParsedRow} access versus custom {@link RowParser} mapping at the page level
 * (`fetchPage` / `fetchPageWith`, `iteratePages` / `iteratePagesWith`) and at the row level
 * (`iterateRows` with or without `rowParser`). Detailed variants add {@link ParseResultSetDiagnostics}:
 * `fetchPageDetailed` / `fetchPageWithDetailed`, `iteratePagesDetailed` / `iteratePagesWithDetailed`,
 * and `iterateRowsDetailed` with or without `rowParser`.
 *
 * Pass {@link PagerAbortOptions.abortSignal} to cancel the in-flight `GetQueryResults` call and to stop
 * before the next page or row. Cancelled calls throw {@link AthenaQueryResultPagerAbortError}.
 *
 * Create via {@link AthenaQueryResultPager.forExecution}.
 */
export class AthenaQueryExecutionPager {

  /**
   * Prefer {@link AthenaQueryResultPager.forExecution}. Builds an execution-scoped handle.
   *
   * @param client - SDK v3 `AthenaClient` used to call `GetQueryResults`.
   * @param options - Normalized `MaxResults` and `QueryResultType`.
   * @param parseResultSetOptions - Options forwarded to every parse call.
   * @param queryExecutionId - Athena query execution identifier. Leading and trailing whitespace is removed before the id is stored.
   * @returns A new execution-scoped pager.
   * @throws {AthenaQueryResultPagerEmptyQueryExecutionIdError} When `queryExecutionId` is empty or whitespace only.
   */
  static readonly create = (
    client: AthenaClient,
    options: NormalizedPagerOptions,
    parseResultSetOptions: ParseResultSetOptions | undefined,
    queryExecutionId: string,
  ): AthenaQueryExecutionPager =>
    new AthenaQueryExecutionPager(client, options, parseResultSetOptions, queryExecutionId);

  /** SDK v3 client used for every `GetQueryResults` call. */
  private readonly client: AthenaClient;
  /** Normalized pager settings from the parent {@link AthenaQueryResultPager}. */
  private readonly options: NormalizedPagerOptions;
  /** Parser options applied on every page parse (undefined uses parser defaults). */
  private readonly parseResultSetOptions?: ParseResultSetOptions;
  /** Bound Athena query execution identifier, with surrounding whitespace removed. */
  private readonly queryExecutionId: string;
  /** Stateful parser reused across pages of this execution only. */
  private readonly parser: AthenaQueryResultParser;
  /** True while a fetch or iteration holds exclusive access to this handle. */
  private inFlight = false;
  /** Pages successfully returned since construction or {@link AthenaQueryExecutionPager.reset}. The next page uses this as {@link PageResult.pageIndex}. */
  private fetchedPageCount = 0;
  /** Sum of parsed {@link PageResult.rowCount} values returned since construction or {@link AthenaQueryExecutionPager.reset}. */
  private cumulativeRowCount = 0;

  /**
   * @param client - SDK v3 `AthenaClient` used to call `GetQueryResults`.
   * @param options - Normalized `MaxResults` and `QueryResultType`.
   * @param parseResultSetOptions - Options forwarded to every parse call.
   * @param queryExecutionId - Athena query execution identifier. Leading and trailing whitespace is removed before the id is stored.
   * @throws {AthenaQueryResultPagerEmptyQueryExecutionIdError} When `queryExecutionId` is empty or whitespace only.
   */
  private constructor(
    client: AthenaClient,
    options: NormalizedPagerOptions,
    parseResultSetOptions: ParseResultSetOptions | undefined,
    queryExecutionId: string,
  ) {
    if (isBlankQueryExecutionId(queryExecutionId)) {
      throw new AthenaQueryResultPagerEmptyQueryExecutionIdError();
    }

    this.client = client;
    this.options = options;
    this.parseResultSetOptions = parseResultSetOptions;
    // Athena receives the trimmed id, so a copied value with surrounding spaces still matches the execution.
    this.queryExecutionId = normalizeQueryExecutionId(queryExecutionId);
    // Default reusePolicy is 'paginate': retain headers / header-row-dropped across pages of one query.
    this.parser = AthenaQueryResultParser.create();
  }

  /**
   * Marks this handle busy; throws when another operation is already in flight.
   */
  private readonly enter = (): void => {
    if (this.inFlight) {
      throw new AthenaQueryResultPagerConcurrentAccessError();
    }
    this.inFlight = true;
  };

  /**
   * Clears the in-flight flag after an exclusive operation finishes.
   */
  private readonly leave = (): void => {
    this.inFlight = false;
  };

  /**
   * Runs `operation` under exclusive access to this handle.
   *
   * @typeParam T - Result type of `operation`.
   * @param operation - Async work that must not overlap with other uses of this handle.
   * @returns The result of `operation`.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   */
  private readonly runExclusive = async <T>(operation: () => Promise<T>): Promise<T> => {
    this.enter();
    try {
      return await operation();
    } finally {
      this.leave();
    }
  };

  /**
   * Invokes `GetQueryResults` for the bound execution (caller must already hold exclusive access).
   *
   * Forwards `abortSignal` so an in-flight HTTP call stops without waiting out the client timeout.
   * A response that arrives after abort is not treated as a successful page.
   *
   * @param nextToken - Continuation token from a prior page, if any.
   * @param abortSignal - Cancels this request when aborted.
   * @returns Raw AWS response for the requested page.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during `send`.
   */
  private readonly sendGetQueryResults = async (
    nextToken?: string,
    abortSignal?: AbortSignal,
  ): Promise<GetQueryResultsCommandOutput> => {
    ensureNotAborted(abortSignal);

    const input: GetQueryResultsCommandInput = {
      QueryExecutionId: this.queryExecutionId,
      NextToken: nextToken,
      MaxResults: this.options.maxResults,
      QueryResultType: this.options.queryResultType,
    };
    const command = new GetQueryResultsCommand(input);
    const sendCommand = (): Promise<GetQueryResultsCommandOutput> => {
      if (abortSignal === undefined) {
        return this.client.send(command);
      }

      // Forward the signal so the SDK aborts the HTTP call instead of waiting out the client timeout.
      return this.client.send(command, { abortSignal });
    };

    let response: GetQueryResultsCommandOutput;
    try {
      response = await sendCommand();
    } catch (error) {
      if (!isAbortRequested(abortSignal)) {
        throw error;
      }

      throw new AthenaQueryResultPagerAbortError(error);
    }

    ensureNotAborted(abortSignal);
    return response;
  };

  /**
   * Fetches one {@link ParsedRow} page without taking exclusive access (caller must already hold it).
   *
   * @param nextToken - Continuation token from a prior page, if any.
   * @param abortSignal - Cancels this request when aborted.
   * @returns Parsed rows plus pagination metadata from this response only.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` aborts before the page is returned.
   */
  private readonly fetchPageUnlocked = async (
    nextToken?: string,
    abortSignal?: AbortSignal,
  ): Promise<PageResult<ParsedRow>> => {
    const response = await this.sendGetQueryResults(nextToken, abortSignal);
    const rows = this.parser.parseResultSet(response.ResultSet, this.parseResultSetOptions);

    ensureNotAborted(abortSignal);

    return this.withPagePosition(resultPageFromResponse(response, rows));
  };

  /**
   * Fetches one detailed page without taking exclusive access (caller must already hold it).
   *
   * @param nextToken - Continuation token from a prior page, if any.
   * @param abortSignal - Cancels this request when aborted.
   * @returns Parsed rows, pagination metadata, and parser diagnostics for this response only.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` aborts before the page is returned.
   */
  private readonly fetchPageDetailedUnlocked = async (
    nextToken?: string,
    abortSignal?: AbortSignal,
  ): Promise<PageDetailedResult> => {
    const response = await this.sendGetQueryResults(nextToken, abortSignal);
    const parsed = this.parser.parseResultSetDetailed(response.ResultSet, this.parseResultSetOptions);

    ensureNotAborted(abortSignal);

    return this.withPagePosition({
      ...resultPageFromResponse(response, parsed.rows),
      diagnostics: parsed.diagnostics,
    });
  };

  /**
   * Fetches one mapped page without taking exclusive access (caller must already hold it).
   *
   * @typeParam T - Output type produced by `rowParser`.
   * @param rowParser - Converts each dictionary row into `T`.
   * @param nextToken - Continuation token from a prior page, if any.
   * @param abortSignal - Cancels this request when aborted.
   * @returns Transformed rows plus pagination metadata from this response only.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` aborts before the page is returned.
   */
  private readonly fetchPageWithUnlocked = async <T>(
    rowParser: RowParser<T>,
    nextToken?: string,
    abortSignal?: AbortSignal,
  ): Promise<PageResult<T>> => {
    const response = await this.sendGetQueryResults(nextToken, abortSignal);
    const rows = this.parser.parseResultSetWith(
      response.ResultSet,
      rowParser,
      this.parseResultSetOptions,
    );

    ensureNotAborted(abortSignal);

    return this.withPagePosition(resultPageFromResponse(response, rows));
  };

  /**
   * Fetches one mapped page with diagnostics without taking exclusive access (caller must already hold it).
   *
   * Uses {@link AthenaQueryResultParser.parseResultSetDetailed}, then applies `rowParser`.
   * `rowCount` is the mapped length. Diagnostics stay the parser's, before `null` rows are dropped.
   *
   * @typeParam T - Output type produced by `rowParser`.
   * @param rowParser - Converts each dictionary row into `T`. `null` drops the row.
   * @param nextToken - Continuation token from a prior page, if any.
   * @param abortSignal - Cancels this request when aborted.
   * @returns Transformed rows, pagination metadata, and parser diagnostics for this response only.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` aborts before the page is returned.
   */
  private readonly fetchPageWithDetailedUnlocked = async <T>(
    rowParser: RowParser<T>,
    nextToken?: string,
    abortSignal?: AbortSignal,
  ): Promise<PageDetailedResult<T>> => {
    const response = await this.sendGetQueryResults(nextToken, abortSignal);
    const parsed = this.parser.parseResultSetDetailed(response.ResultSet, this.parseResultSetOptions);
    const rows = mapParsedRows(parsed.rows, rowParser);

    ensureNotAborted(abortSignal);

    return this.withPagePosition({
      ...resultPageFromResponse(response, rows),
      diagnostics: parsed.diagnostics,
    });
  };

  /**
   * Records a successfully parsed page on this handle.
   *
   * Failed or aborted fetches do not call this, so their rows are not part of the running totals.
   *
   * @typeParam T - Row type held in the page.
   * @typeParam TPage - Page payload without position fields. Extra fields such as diagnostics are kept.
   * @param page - Parsed page for this response only.
   * @returns The same page plus {@link PageResult.pageIndex} and {@link PageResult.cumulativeRowCount}.
   */
  private readonly withPagePosition = <T, TPage extends Omit<PageResult<T>, 'pageIndex' | 'cumulativeRowCount'>>(
    page: TPage,
  ): TPage & Pick<PageResult<T>, 'pageIndex' | 'cumulativeRowCount'> => {
    const pageIndex = this.fetchedPageCount;
    this.fetchedPageCount += 1;
    this.cumulativeRowCount += page.rowCount;

    return {
      ...page,
      pageIndex,
      cumulativeRowCount: this.cumulativeRowCount,
    };
  };

  /**
   * Retrieves a single results page as dictionary-shaped {@link ParsedRow} values.
   *
   * Uses {@link AthenaQueryResultParser.parseResultSet} on the AWS response.
   * Pass a continuation-token string, or {@link FetchPageOptions} when the call also needs
   * {@link FetchPageOptions.abortSignal}. `fetchPage(page.nextToken)` still works.
   *
   * @param nextTokenOrOptions - Continuation token, or fetch options (`nextToken`, `abortSignal`).
   * @returns Parsed rows plus pagination metadata from this response only.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during the request.
   */
  readonly fetchPage = async (
    nextTokenOrOptions?: string | FetchPageOptions,
  ): Promise<PageResult<ParsedRow>> => {
    const { nextToken, abortSignal } = resolveFetchPageArguments(nextTokenOrOptions);

    return this.runExclusive(() => this.fetchPageUnlocked(nextToken, abortSignal));
  };

  /**
   * Retrieves one page as {@link ParsedRow} values plus {@link ParseResultSetDiagnostics}.
   *
   * Uses {@link AthenaQueryResultParser.parseResultSetDetailed} on the AWS response.
   * Pass a continuation-token string, or {@link FetchPageOptions} when the call also needs
   * {@link FetchPageOptions.abortSignal}. `fetchPageDetailed(page.nextToken)` still works.
   *
   * @param nextTokenOrOptions - Continuation token, or fetch options (`nextToken`, `abortSignal`).
   * @returns Parsed rows, pagination metadata, and parser diagnostics for this response only.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during the request.
   */
  readonly fetchPageDetailed = async (
    nextTokenOrOptions?: string | FetchPageOptions,
  ): Promise<PageDetailedResult> => {
    const { nextToken, abortSignal } = resolveFetchPageArguments(nextTokenOrOptions);

    return this.runExclusive(() => this.fetchPageDetailedUnlocked(nextToken, abortSignal));
  };

  /**
   * Retrieves one page and maps each {@link ParsedRow} through `rowParser`.
   *
   * Uses {@link AthenaQueryResultParser.parseResultSetWith} on the AWS response.
   * Pass {@link FetchPageWithOptions}. `fetchPageWith(rowParser, page.nextToken)` still works.
   * The second argument is a continuation-token string, or {@link FetchPageOptions} when the call
   * also needs {@link FetchPageOptions.abortSignal}.
   *
   * @typeParam T - Output type produced by `rowParser`.
   * @param options - {@link FetchPageWithOptions}.
   * @param rowParser - Converts each dictionary row into `T`.
   * @param nextTokenOrOptions - Continuation token, or fetch options (`nextToken`, `abortSignal`).
   * @returns Transformed rows plus pagination metadata from this response only.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during the request.
   */
  readonly fetchPageWith: {
    /**
     * Retrieves one page and maps each {@link ParsedRow} through `rowParser`.
     *
     * Uses {@link AthenaQueryResultParser.parseResultSetWith} on the AWS response.
     * Pass {@link FetchPageWithOptions}. `fetchPageWith(rowParser, page.nextToken)` still works.
     *
     * @typeParam T - Output type produced by `rowParser`.
     * @param options - {@link FetchPageWithOptions}.
     * @returns Transformed rows plus pagination metadata from this response only.
     * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
     * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during the request.
     */
    <T>(options: FetchPageWithOptions<T>): Promise<PageResult<T>>;
    /**
     * Retrieves one page and maps each {@link ParsedRow} through `rowParser`.
     *
     * Uses {@link AthenaQueryResultParser.parseResultSetWith} on the AWS response.
     * `fetchPageWith(rowParser, page.nextToken)` still works.
     * The second argument is a continuation-token string, or {@link FetchPageOptions} when the call
     * also needs {@link FetchPageOptions.abortSignal}.
     *
     * @typeParam T - Output type produced by `rowParser`.
     * @param rowParser - Converts each dictionary row into `T`.
     * @param nextTokenOrOptions - Continuation token, or fetch options (`nextToken`, `abortSignal`).
     * @returns Transformed rows plus pagination metadata from this response only.
     * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
     * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during the request.
     */
    <T>(rowParser: RowParser<T>, nextTokenOrOptions?: string | FetchPageOptions): Promise<PageResult<T>>;
  } = async <T>(
      rowParserOrOptions: RowParser<T> | FetchPageWithOptions<T>,
      nextTokenOrOptions?: string | FetchPageOptions,
    ): Promise<PageResult<T>> => {
      const { rowParser, nextToken, abortSignal } = resolveFetchPageWithArguments(
        rowParserOrOptions,
        nextTokenOrOptions,
      );

      return this.runExclusive(() => this.fetchPageWithUnlocked(rowParser, nextToken, abortSignal));
    };

  /**
   * Retrieves one page, maps each {@link ParsedRow} through `rowParser`, and includes parser diagnostics.
   *
   * Uses {@link AthenaQueryResultParser.parseResultSetDetailed}, then applies `rowParser`.
   * `rowCount` is the number of mapped rows. {@link PageDetailedResult.diagnostics} still counts rows
   * before `null` results are dropped.
   * Pass {@link FetchPageWithOptions}. `fetchPageWithDetailed(rowParser, page.nextToken)` still works.
   * The second argument is a continuation-token string, or {@link FetchPageOptions} when the call
   * also needs {@link FetchPageOptions.abortSignal}.
   *
   * @typeParam T - Output type produced by `rowParser`.
   * @param options - {@link FetchPageWithOptions}.
   * @param rowParser - Converts each dictionary row into `T`. `null` drops the row.
   * @param nextTokenOrOptions - Continuation token, or fetch options (`nextToken`, `abortSignal`).
   * @returns Transformed rows, pagination metadata, and parser diagnostics for this response only.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during the request.
   */
  readonly fetchPageWithDetailed: {
    /**
     * Retrieves one page, maps each {@link ParsedRow} through `rowParser`, and includes parser diagnostics.
     *
     * Uses {@link AthenaQueryResultParser.parseResultSetDetailed}, then applies `rowParser`.
     * `rowCount` is the number of mapped rows. {@link PageDetailedResult.diagnostics} still counts rows
     * before `null` results are dropped.
     * Pass {@link FetchPageWithOptions}. `fetchPageWithDetailed(rowParser, page.nextToken)` still works.
     *
     * @typeParam T - Output type produced by `rowParser`.
     * @param options - {@link FetchPageWithOptions}.
     * @returns Transformed rows, pagination metadata, and parser diagnostics for this response only.
     * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
     * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during the request.
     */
    <T>(options: FetchPageWithOptions<T>): Promise<PageDetailedResult<T>>;
    /**
     * Retrieves one page, maps each {@link ParsedRow} through `rowParser`, and includes parser diagnostics.
     *
     * Uses {@link AthenaQueryResultParser.parseResultSetDetailed}, then applies `rowParser`.
     * `rowCount` is the number of mapped rows. {@link PageDetailedResult.diagnostics} still counts rows
     * before `null` results are dropped.
     * `fetchPageWithDetailed(rowParser, page.nextToken)` still works.
     * The second argument is a continuation-token string, or {@link FetchPageOptions} when the call
     * also needs {@link FetchPageOptions.abortSignal}.
     *
     * @typeParam T - Output type produced by `rowParser`.
     * @param rowParser - Converts each dictionary row into `T`. `null` drops the row.
     * @param nextTokenOrOptions - Continuation token, or fetch options (`nextToken`, `abortSignal`).
     * @returns Transformed rows, pagination metadata, and parser diagnostics for this response only.
     * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
     * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during the request.
     */
    <T>(rowParser: RowParser<T>, nextTokenOrOptions?: string | FetchPageOptions): Promise<PageDetailedResult<T>>;
  } = async <T>(
      rowParserOrOptions: RowParser<T> | FetchPageWithOptions<T>,
      nextTokenOrOptions?: string | FetchPageOptions,
    ): Promise<PageDetailedResult<T>> => {
      const { rowParser, nextToken, abortSignal } = resolveFetchPageWithArguments(
        rowParserOrOptions,
        nextTokenOrOptions,
      );

      return this.runExclusive(() => this.fetchPageWithDetailedUnlocked(rowParser, nextToken, abortSignal));
    };

  /**
   * Lazily walks all pages for this execution, yielding one {@link PageResult} of {@link ParsedRow} per step.
   *
   * Holds exclusive access for the entire iteration (from first `next()` until completion or early return).
   * Checks {@link PagerAbortOptions.abortSignal} before each page so a cancel does not start another request.
   *
   * @param options - Optional abort signal for the whole walk.
   * @yields One page at a time until AWS returns no `NextToken`.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  async *iteratePages(options?: PagerAbortOptions): AsyncGenerator<PageResult<ParsedRow>> {
    const abortSignal = options?.abortSignal;

    this.enter();
    try {
      let nextToken: string | undefined;

      do {
        ensureNotAborted(abortSignal);
        const page = await this.fetchPageUnlocked(nextToken, abortSignal);
        yield page;
        nextToken = page.nextToken;
      } while (hasNextPageToken(nextToken));
    } finally {
      this.leave();
    }
  }

  /**
   * Lazily walks all pages for this execution, yielding one {@link PageDetailedResult} per step.
   *
   * Holds exclusive access for the entire iteration (from first `next()` until completion or early return).
   * Checks {@link PagerAbortOptions.abortSignal} before each page so a cancel does not start another request.
   *
   * @param options - Optional abort signal for the whole walk.
   * @yields One page at a time (with diagnostics) until AWS returns no `NextToken`.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  async *iteratePagesDetailed(options?: PagerAbortOptions): AsyncGenerator<PageDetailedResult> {
    const abortSignal = options?.abortSignal;

    this.enter();
    try {
      let nextToken: string | undefined;

      do {
        ensureNotAborted(abortSignal);
        const page = await this.fetchPageDetailedUnlocked(nextToken, abortSignal);
        yield page;
        nextToken = page.nextToken;
      } while (hasNextPageToken(nextToken));
    } finally {
      this.leave();
    }
  }

  /**
   * Same as {@link AthenaQueryExecutionPager.iteratePages} but maps each row through `rowParser` on every page.
   *
   * Pass {@link RowParserCallOptions}. `iteratePagesWith(rowParser, options?)` still works.
   * Holds exclusive access for the entire iteration (from first `next()` until completion or early return).
   * Checks {@link PagerAbortOptions.abortSignal} before each page so a cancel does not start another request.
   *
   * @typeParam T - Output type emitted in {@link PageResult.rows}.
   * @param options - `rowParser` and an optional abort signal for the whole walk.
   * @yields Successive {@link PageResult} values whose `rows` are typed as `T`.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iteratePagesWith<T>(options: RowParserCallOptions<T>): AsyncGenerator<PageResult<T>>;

  /**
   * Positional form of {@link AthenaQueryExecutionPager.iteratePagesWith}.
   * `iteratePagesWith({ rowParser })` is the preferred call.
   *
   * @typeParam T - Output type emitted in {@link PageResult.rows}.
   * @param rowParser - Converts each parsed row into `T`.
   * @param options - Optional abort signal for the whole walk.
   * @yields Successive {@link PageResult} values whose `rows` are typed as `T`.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iteratePagesWith<T>(
    rowParser: RowParser<T>,
    options?: PagerAbortOptions,
  ): AsyncGenerator<PageResult<T>>;

  /**
   * Shared implementation for {@link AthenaQueryExecutionPager.iteratePagesWith} overloads.
   */
  async *iteratePagesWith<T>(
    rowParserOrOptions: RowParser<T> | RowParserCallOptions<T>,
    options?: PagerAbortOptions,
  ): AsyncGenerator<PageResult<T>> {
    const { rowParser, abortSignal } = resolveRequiredRowParserCall(rowParserOrOptions, options);

    this.enter();
    try {
      let nextToken: string | undefined;

      do {
        ensureNotAborted(abortSignal);
        const page = await this.fetchPageWithUnlocked(rowParser, nextToken, abortSignal);
        yield page;
        nextToken = page.nextToken;
      } while (hasNextPageToken(nextToken));
    } finally {
      this.leave();
    }
  }

  /**
   * Same as {@link AthenaQueryExecutionPager.iteratePagesWith} but each page includes parser diagnostics.
   *
   * Pass {@link RowParserCallOptions}. `iteratePagesWithDetailed(rowParser, options?)` still works.
   * Holds exclusive access for the entire iteration (from first `next()` until completion or early return).
   * Checks {@link PagerAbortOptions.abortSignal} before each page so a cancel does not start another request.
   * `rowCount` is the mapped length. Diagnostics still describe the parse before `null` rows are dropped.
   *
   * @typeParam T - Output type emitted in {@link PageResult.rows}.
   * @param options - `rowParser` and an optional abort signal for the whole walk.
   * @yields Successive {@link PageDetailedResult} values whose `rows` are typed as `T`.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iteratePagesWithDetailed<T>(options: RowParserCallOptions<T>): AsyncGenerator<PageDetailedResult<T>>;

  /**
   * Positional form of {@link AthenaQueryExecutionPager.iteratePagesWithDetailed}.
   * `iteratePagesWithDetailed({ rowParser })` is the preferred call.
   *
   * @typeParam T - Output type emitted in {@link PageResult.rows}.
   * @param rowParser - Converts each parsed row into `T`. `null` drops the row.
   * @param options - Optional abort signal for the whole walk.
   * @yields Successive {@link PageDetailedResult} values whose `rows` are typed as `T`.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iteratePagesWithDetailed<T>(
    rowParser: RowParser<T>,
    options?: PagerAbortOptions,
  ): AsyncGenerator<PageDetailedResult<T>>;

  /**
   * Shared implementation for {@link AthenaQueryExecutionPager.iteratePagesWithDetailed} overloads.
   */
  async *iteratePagesWithDetailed<T>(
    rowParserOrOptions: RowParser<T> | RowParserCallOptions<T>,
    options?: PagerAbortOptions,
  ): AsyncGenerator<PageDetailedResult<T>> {
    const { rowParser, abortSignal } = resolveRequiredRowParserCall(rowParserOrOptions, options);

    this.enter();
    try {
      let nextToken: string | undefined;

      do {
        ensureNotAborted(abortSignal);
        const page = await this.fetchPageWithDetailedUnlocked(rowParser, nextToken, abortSignal);
        yield page;
        nextToken = page.nextToken;
      } while (hasNextPageToken(nextToken));
    } finally {
      this.leave();
    }
  }

  /**
   * Flattens pages into individual {@link ParsedRow} values (one row per `next()`).
   *
   * Only one page of rows is held in memory at a time.
   * Pass {@link PagerAbortOptions} to cancel before the next page or the next row.
   *
   * @param options - Optional abort signal for the whole walk.
   * @yields Each dictionary-shaped row in execution order.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iterateRows(options?: PagerAbortOptions): AsyncGenerator<ParsedRow>;

  /**
   * Flattens pages into individual `T` values (one row per `next()`).
   *
   * Pass {@link RowParserCallOptions}. `iterateRows(rowParser, options?)` still works.
   * Only one page of rows is held in memory at a time.
   * Checks {@link PagerAbortOptions.abortSignal} before each row so a cancel stops mid-page.
   *
   * @typeParam T - Output type produced by `rowParser`.
   * @param options - `rowParser` and an optional abort signal for the whole walk.
   * @yields Each transformed row in execution order.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iterateRows<T>(options: RowParserCallOptions<T>): AsyncGenerator<T>;

  /**
   * Positional form of mapped {@link AthenaQueryExecutionPager.iterateRows}.
   * `iterateRows({ rowParser })` is the preferred call.
   *
   * @typeParam T - Output type produced by `rowParser`.
   * @param rowParser - Converts each parsed row into `T`.
   * @param options - Optional abort signal for the whole walk.
   * @yields Each transformed row in execution order.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iterateRows<T>(rowParser: RowParser<T>, options?: PagerAbortOptions): AsyncGenerator<T>;

  /**
   * Shared implementation for {@link AthenaQueryExecutionPager.iterateRows} overloads.
   *
   * Holds exclusive access for the entire iteration. Delegates to unlocked page fetches so the
   * lock is not nested under {@link AthenaQueryExecutionPager.fetchPage}.
   * Stops before the next row when the caller aborts, including rows already parsed on the current page.
   */
  async *iterateRows<T>(
    rowParserOrOptions?: RowParser<T> | PagerAbortOptions,
    options?: PagerAbortOptions,
  ): AsyncGenerator<ParsedRow | T> {
    const { rowParser, abortSignal } = resolveIterateRowsArguments(rowParserOrOptions, options);

    this.enter();
    try {
      let nextToken: string | undefined;

      do {
        ensureNotAborted(abortSignal);
        const page = rowParser
          ? await this.fetchPageWithUnlocked(rowParser, nextToken, abortSignal)
          : await this.fetchPageUnlocked(nextToken, abortSignal);

        for (const row of page.rows) {
          ensureNotAborted(abortSignal);
          yield row;
        }
        nextToken = page.nextToken;
      } while (hasNextPageToken(nextToken));
    } finally {
      this.leave();
    }
  }

  /**
   * Flattens pages into {@link RowDetailedResult} values of {@link ParsedRow} (one row per `next()`).
   *
   * Only one page of rows is held in memory at a time.
   * Pass {@link PagerAbortOptions} to cancel before the next page or the next row.
   * Each row carries the diagnostics of the page that produced it.
   *
   * @param options - Optional abort signal for the whole walk.
   * @yields Each dictionary-shaped row with that page's diagnostics, in execution order.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iterateRowsDetailed(options?: PagerAbortOptions): AsyncGenerator<RowDetailedResult<ParsedRow>>;

  /**
   * Flattens pages into {@link RowDetailedResult} values of `T` (one row per `next()`).
   *
   * Pass {@link RowParserCallOptions}. `iterateRowsDetailed(rowParser, options?)` still works.
   * Only one page of rows is held in memory at a time.
   * Checks {@link PagerAbortOptions.abortSignal} before each row so a cancel stops mid-page.
   * `null` rows from `rowParser` are omitted. Diagnostics still describe the parse before those rows are dropped.
   *
   * @typeParam T - Output type produced by `rowParser`.
   * @param options - `rowParser` and an optional abort signal for the whole walk.
   * @yields Each transformed row with that page's diagnostics, in execution order.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iterateRowsDetailed<T>(options: RowParserCallOptions<T>): AsyncGenerator<RowDetailedResult<T>>;

  /**
   * Positional form of mapped {@link AthenaQueryExecutionPager.iterateRowsDetailed}.
   * `iterateRowsDetailed({ rowParser })` is the preferred call.
   *
   * @typeParam T - Output type produced by `rowParser`.
   * @param rowParser - Converts each parsed row into `T`. `null` drops the row.
   * @param options - Optional abort signal for the whole walk.
   * @yields Each transformed row with that page's diagnostics, in execution order.
   * @throws {AthenaQueryResultPagerConcurrentAccessError} When another operation is already in flight.
   * @throws {AthenaQueryResultPagerAbortError} When `abortSignal` is already aborted or aborts during a request.
   */
  iterateRowsDetailed<T>(
    rowParser: RowParser<T>,
    options?: PagerAbortOptions,
  ): AsyncGenerator<RowDetailedResult<T>>;

  /**
   * Shared implementation for {@link AthenaQueryExecutionPager.iterateRowsDetailed} overloads.
   *
   * Holds exclusive access for the entire iteration. Stops before the next row when the caller aborts,
   * including rows already parsed on the current page.
   */
  async *iterateRowsDetailed<T>(
    rowParserOrOptions?: RowParser<T> | PagerAbortOptions,
    options?: PagerAbortOptions,
  ): AsyncGenerator<RowDetailedResult<ParsedRow> | RowDetailedResult<T>> {
    const { rowParser, abortSignal } = resolveIterateRowsArguments(rowParserOrOptions, options);

    this.enter();
    try {
      let nextToken: string | undefined;

      if (!rowParser) {
        do {
          ensureNotAborted(abortSignal);
          const page = await this.fetchPageDetailedUnlocked(nextToken, abortSignal);

          for (const row of page.rows) {
            ensureNotAborted(abortSignal);
            yield rowDetailedFromPage(page, row);
          }
          nextToken = page.nextToken;
        } while (hasNextPageToken(nextToken));
        return;
      }

      do {
        ensureNotAborted(abortSignal);
        const page = await this.fetchPageWithDetailedUnlocked(rowParser, nextToken, abortSignal);

        for (const row of page.rows) {
          ensureNotAborted(abortSignal);
          yield rowDetailedFromPage(page, row);
        }
        nextToken = page.nextToken;
      } while (hasNextPageToken(nextToken));
    } finally {
      this.leave();
    }
  }

  /**
   * Returns this handle's most recent header-row decision.
   *
   * Useful when {@link PagerOptions.parseResultSetOptions} uses `skipHeaderRow: 'auto'`.
   *
   * @returns The last {@link HeaderRowDecision}, or `null` before any parse / after {@link AthenaQueryExecutionPager.reset}.
   */
  readonly getLastHeaderRowDecision = (): HeaderRowDecision | null =>
    this.parser.getLastHeaderRowDecision();

  /**
   * Clears this handle's {@link AthenaQueryResultParser} state and page counters.
   *
   * After this call, {@link AthenaQueryExecutionPager.getLastHeaderRowDecision} returns `null`,
   * and the next successful page is {@link PageResult.pageIndex} `0` with a fresh
   * {@link PageResult.cumulativeRowCount}.
   * Prefer a new {@link AthenaQueryResultPager.forExecution} handle for a different query.
   */
  readonly reset = (): void => {
    this.parser.reset();
    this.fetchedPageCount = 0;
    this.cumulativeRowCount = 0;
  };
}
