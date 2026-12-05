/** Minimum `MaxResults` value allowed by Athena `GetQueryResults`. */
export const MIN_MAX_RESULTS = 1;

/** Maximum `MaxResults` value allowed by Athena `GetQueryResults`. */
export const MAX_MAX_RESULTS = 1000;

/** Default `MaxResults` when pager options omit `maxResults`. */
export const DEFAULT_MAX_RESULTS = MAX_MAX_RESULTS;

/** Lowest accepted `waitUntilSucceeded` `intervalMs`. */
export const MIN_WAIT_INTERVAL_MS = 0;

/** Delay between GetQueryExecution calls when `intervalMs` is omitted. */
export const DEFAULT_WAIT_INTERVAL_MS = 1000;
