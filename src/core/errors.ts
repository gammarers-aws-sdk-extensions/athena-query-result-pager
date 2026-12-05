import { QueryExecutionState } from '@aws-sdk/client-athena';
import { MAX_MAX_RESULTS, MIN_MAX_RESULTS, MIN_WAIT_INTERVAL_MS } from './consts';

const EMPTY_QUERY_EXECUTION_ID_MESSAGE = 'queryExecutionId must be a non-empty string';

const ABORTED_MESSAGE = 'the call was aborted';

const CONCURRENT_ACCESS_MESSAGE =
  'concurrent fetch or iteration is not allowed on the same AthenaQueryExecutionPager';

const describeInvalidMaxResults = (maxResults: number): string =>
  `options.maxResults must be an integer between ${MIN_MAX_RESULTS} and ${MAX_MAX_RESULTS}, got ${String(maxResults)}`;

const describeInvalidWaitInterval = (intervalMs: number): string =>
  `options.intervalMs must be a finite number greater than or equal to ${MIN_WAIT_INTERVAL_MS}, got ${String(intervalMs)}`;

const describeQueryNotSucceeded = (
  queryExecutionId: string,
  state: string | undefined,
  stateChangeReason: string | undefined,
): string => {
  const actual = state ?? 'missing';
  if (stateChangeReason === undefined || stateChangeReason === '') {
    return `Query ${queryExecutionId} is ${actual}, expected SUCCEEDED.`;
  }

  return `Query ${queryExecutionId} is ${actual}, expected SUCCEEDED. ${stateChangeReason}`;
};

/**
 * Base error thrown by {@link ../pager.AthenaQueryResultPager} validation.
 *
 * Catch this type to handle every pager-initiated failure, or catch a subclass for a
 * specific case. {@link code} is a stable machine-readable identifier.
 *
 * Errors propagated from {@link athena-query-result-parser.AthenaQueryResultParser} are **not** wrapped; they
 * remain {@link athena-query-result-parser.AthenaQueryResultParserError} (or subclasses) when thrown by the parser.
 */
export abstract class AthenaQueryResultPagerError extends Error {
  override readonly name: string = 'AthenaQueryResultPagerError';

  /**
   * Stable error code for logging, metrics, and programmatic handling.
   */
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, AthenaQueryResultPagerError.prototype);
  }
}

/**
 * Thrown when paging or {@link ../pager.AthenaQueryResultPager.waitUntilSucceeded} is cancelled
 * through an {@link AbortSignal}.
 *
 * {@link Error.cause} is the SDK rejection when abortion interrupts a request already in flight.
 * It is absent when the signal was already aborted before the call, or when it aborts while waiting
 * between calls.
 */
export class AthenaQueryResultPagerAbortError extends AthenaQueryResultPagerError {
  override readonly name: string = 'AthenaQueryResultPagerAbortError';
  readonly code = 'aborted' as const;

  /**
   * SDK rejection when abortion interrupts a request already in flight.
   * Absent when the signal was already aborted before the call.
   */
  readonly cause?: unknown;

  constructor(cause?: unknown) {
    super(ABORTED_MESSAGE);
    this.cause = cause;
    Object.setPrototypeOf(this, AthenaQueryResultPagerAbortError.prototype);
  }
}

/**
 * Thrown when `queryExecutionId` is empty or whitespace only
 * (for example on {@link ../pager.AthenaQueryResultPager.forExecution} or {@link ../pager.AthenaQueryResultPager.waitUntilSucceeded}).
 * A non-blank id is stored with leading and trailing whitespace removed.
 */
export class AthenaQueryResultPagerEmptyQueryExecutionIdError extends AthenaQueryResultPagerError {
  override readonly name: string = 'AthenaQueryResultPagerEmptyQueryExecutionIdError';
  readonly code = 'empty-query-execution-id' as const;

  constructor() {
    super(EMPTY_QUERY_EXECUTION_ID_MESSAGE);
    Object.setPrototypeOf(this, AthenaQueryResultPagerEmptyQueryExecutionIdError.prototype);
  }
}

/**
 * Thrown when `options.maxResults` is not an integer in `1..1000` inclusive.
 */
export class AthenaQueryResultPagerInvalidMaxResultsError extends AthenaQueryResultPagerError {
  override readonly name: string = 'AthenaQueryResultPagerInvalidMaxResultsError';
  readonly code = 'invalid-max-results' as const;

  /**
   * The invalid `maxResults` value that was supplied.
   */
  readonly maxResults: number;

  constructor(maxResults: number) {
    super(describeInvalidMaxResults(maxResults));
    this.maxResults = maxResults;
    Object.setPrototypeOf(this, AthenaQueryResultPagerInvalidMaxResultsError.prototype);
  }
}

/**
 * Thrown when a second fetch or iteration starts on the same execution handle
 * while another operation is still in flight.
 */
export class AthenaQueryResultPagerConcurrentAccessError extends AthenaQueryResultPagerError {
  override readonly name: string = 'AthenaQueryResultPagerConcurrentAccessError';
  readonly code = 'concurrent-access' as const;

  constructor() {
    super(CONCURRENT_ACCESS_MESSAGE);
    Object.setPrototypeOf(this, AthenaQueryResultPagerConcurrentAccessError.prototype);
  }
}

/**
 * Thrown when `waitUntilSucceeded` `options.intervalMs` is not a finite number greater than or equal to 0.
 */
export class AthenaQueryResultPagerInvalidWaitIntervalError extends AthenaQueryResultPagerError {
  override readonly name: string = 'AthenaQueryResultPagerInvalidWaitIntervalError';
  readonly code = 'invalid-wait-interval' as const;

  /**
   * The invalid `intervalMs` value that was supplied.
   */
  readonly intervalMs: number;

  constructor(intervalMs: number) {
    super(describeInvalidWaitInterval(intervalMs));
    this.intervalMs = intervalMs;
    Object.setPrototypeOf(this, AthenaQueryResultPagerInvalidWaitIntervalError.prototype);
  }
}

/**
 * Thrown when a waited query ends `FAILED`, or in a state this helper does not keep waiting for.
 */
export class AthenaQueryResultPagerQueryFailedError extends AthenaQueryResultPagerError {
  override readonly name: string = 'AthenaQueryResultPagerQueryFailedError';
  readonly code = 'query-failed' as const;

  /** Athena query execution identifier that was checked, with surrounding whitespace removed. */
  readonly queryExecutionId: string;

  /** Reported state, or `undefined` when Athena omitted it. */
  readonly state: string | undefined;

  /** Athena `StateChangeReason` when the response included one. */
  readonly stateChangeReason: string | undefined;

  constructor(queryExecutionId: string, state: string | undefined, stateChangeReason: string | undefined) {
    super(describeQueryNotSucceeded(queryExecutionId, state, stateChangeReason));
    this.queryExecutionId = queryExecutionId;
    this.state = state;
    this.stateChangeReason = stateChangeReason;
    Object.setPrototypeOf(this, AthenaQueryResultPagerQueryFailedError.prototype);
  }
}

/**
 * Thrown when a waited query ends `CANCELLED`.
 */
export class AthenaQueryResultPagerQueryCancelledError extends AthenaQueryResultPagerError {
  override readonly name: string = 'AthenaQueryResultPagerQueryCancelledError';
  readonly code = 'query-cancelled' as const;

  /** Athena query execution identifier that was checked, with surrounding whitespace removed. */
  readonly queryExecutionId: string;

  /** Athena `StateChangeReason` when the response included one. */
  readonly stateChangeReason: string | undefined;

  constructor(queryExecutionId: string, stateChangeReason: string | undefined) {
    super(describeQueryNotSucceeded(queryExecutionId, QueryExecutionState.CANCELLED, stateChangeReason));
    this.queryExecutionId = queryExecutionId;
    this.stateChangeReason = stateChangeReason;
    Object.setPrototypeOf(this, AthenaQueryResultPagerQueryCancelledError.prototype);
  }
}
