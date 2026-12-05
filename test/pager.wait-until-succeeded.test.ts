import { AthenaClient, GetQueryExecutionCommand, QueryExecutionState } from '@aws-sdk/client-athena';
import type { QueryExecution } from '@aws-sdk/client-athena';
import {
  AthenaQueryResultPager,
  AthenaQueryResultPagerAbortError,
  AthenaQueryResultPagerEmptyQueryExecutionIdError,
  AthenaQueryResultPagerInvalidWaitIntervalError,
  AthenaQueryResultPagerQueryCancelledError,
  AthenaQueryResultPagerQueryFailedError,
} from '../src';

const queryExecution = (
  state?: QueryExecutionState,
  stateChangeReason?: string,
): QueryExecution => ({
  QueryExecutionId: 'exec-1',
  Status: {
    State: state,
    StateChangeReason: stateChangeReason,
  },
});

const outputFor = (execution: QueryExecution | undefined) => ({
  $metadata: {},
  QueryExecution: execution,
});

describe('waitUntilSucceeded', () => {
  it('should return the query execution when the first state is SUCCEEDED', async () => {
    const execution = queryExecution(QueryExecutionState.SUCCEEDED);
    const send = jest.fn().mockResolvedValue(outputFor(execution));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1')).resolves.toBe(execution);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetQueryExecutionCommand);
    expect(send.mock.calls[0][0].input).toEqual({ QueryExecutionId: 'exec-1' });
  });

  it('should trim queryExecutionId before GetQueryExecution', async () => {
    const send = jest.fn().mockResolvedValue(outputFor(queryExecution(QueryExecutionState.SUCCEEDED)));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await pager.waitUntilSucceeded('  exec-1  ');

    expect(send.mock.calls[0][0].input.QueryExecutionId).toBe('exec-1');
  });

  it('should call GetQueryExecution again after QUEUED and RUNNING', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce(outputFor(queryExecution(QueryExecutionState.QUEUED)))
      .mockResolvedValueOnce(outputFor(queryExecution(QueryExecutionState.RUNNING)))
      .mockResolvedValueOnce(outputFor(queryExecution(QueryExecutionState.SUCCEEDED)));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1', { intervalMs: 0 })).resolves.toMatchObject({
      Status: { State: QueryExecutionState.SUCCEEDED },
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('should wait the default interval between GetQueryExecution calls', async () => {
    jest.useFakeTimers();
    try {
      const send = jest.fn()
        .mockResolvedValueOnce(outputFor(queryExecution(QueryExecutionState.QUEUED)))
        .mockResolvedValueOnce(outputFor(queryExecution(QueryExecutionState.SUCCEEDED)));
      const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);
      const pending = pager.waitUntilSucceeded('exec-1');

      await jest.advanceTimersByTimeAsync(999);
      expect(send).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({
        Status: { State: QueryExecutionState.SUCCEEDED },
      });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('should throw query-failed when the state is FAILED', async () => {
    const send = jest.fn().mockResolvedValue(
      outputFor(queryExecution(QueryExecutionState.FAILED, 'syntax error')),
    );
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1')).rejects.toMatchObject({
      name: 'AthenaQueryResultPagerQueryFailedError',
      code: 'query-failed',
      queryExecutionId: 'exec-1',
      state: QueryExecutionState.FAILED,
      stateChangeReason: 'syntax error',
      message: 'Query exec-1 is FAILED, expected SUCCEEDED. syntax error',
    });
    await expect(pager.waitUntilSucceeded('exec-1')).rejects.toBeInstanceOf(
      AthenaQueryResultPagerQueryFailedError,
    );
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('should throw query-cancelled when the state is CANCELLED', async () => {
    const send = jest.fn().mockResolvedValue(outputFor(queryExecution(QueryExecutionState.CANCELLED)));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1')).rejects.toMatchObject({
      name: 'AthenaQueryResultPagerQueryCancelledError',
      code: 'query-cancelled',
      queryExecutionId: 'exec-1',
      stateChangeReason: undefined,
      message: 'Query exec-1 is CANCELLED, expected SUCCEEDED.',
    });
    await expect(pager.waitUntilSucceeded('exec-1')).rejects.toBeInstanceOf(
      AthenaQueryResultPagerQueryCancelledError,
    );
  });

  it('should throw query-failed when the state is missing', async () => {
    const send = jest.fn().mockResolvedValue(outputFor({ QueryExecutionId: 'exec-1' }));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1')).rejects.toMatchObject({
      code: 'query-failed',
      queryExecutionId: 'exec-1',
      state: undefined,
      message: 'Query exec-1 is missing, expected SUCCEEDED.',
    });
  });

  it('should throw query-failed when Athena omits QueryExecution', async () => {
    const send = jest.fn().mockResolvedValue(outputFor(undefined));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1')).rejects.toMatchObject({
      code: 'query-failed',
      state: undefined,
      message: 'Query exec-1 is missing, expected SUCCEEDED.',
    });
  });

  it('should throw query-failed for an unexpected state', async () => {
    const send = jest.fn().mockResolvedValue(outputFor(
      // QueryExecutionState accepts only the SDK states.
      // 'BOGUS' is outside that type and is passed to lock the runtime rejection.
      queryExecution('BOGUS' as QueryExecutionState, ''),
    ));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1')).rejects.toMatchObject({
      code: 'query-failed',
      state: 'BOGUS',
      stateChangeReason: '',
      message: 'Query exec-1 is BOGUS, expected SUCCEEDED.',
    });
  });

  it('should throw when queryExecutionId is blank and not call GetQueryExecution', async () => {
    const send = jest.fn();
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('   ')).rejects.toBeInstanceOf(
      AthenaQueryResultPagerEmptyQueryExecutionIdError,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    Number.NaN,
    -1,
    Number.POSITIVE_INFINITY,
  ])('should reject intervalMs %p before calling GetQueryExecution', async (intervalMs) => {
    const send = jest.fn();
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1', { intervalMs })).rejects.toMatchObject({
      name: 'AthenaQueryResultPagerInvalidWaitIntervalError',
      code: 'invalid-wait-interval',
      intervalMs,
    });
    await expect(pager.waitUntilSucceeded('exec-1', { intervalMs })).rejects.toBeInstanceOf(
      AthenaQueryResultPagerInvalidWaitIntervalError,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('should forward abortSignal and stop before GetQueryExecution when it is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const send = jest.fn();
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1', { abortSignal: controller.signal })).rejects.toMatchObject({
      code: 'aborted',
      cause: undefined,
    });
    await expect(pager.waitUntilSucceeded('exec-1', { abortSignal: controller.signal })).rejects.toBeInstanceOf(
      AthenaQueryResultPagerAbortError,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('should forward abortSignal to GetQueryExecution', async () => {
    const controller = new AbortController();
    const send = jest.fn().mockResolvedValue(outputFor(queryExecution(QueryExecutionState.SUCCEEDED)));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await pager.waitUntilSucceeded('exec-1', { abortSignal: controller.signal });

    expect(send.mock.calls[0][1]).toEqual({ abortSignal: controller.signal });
  });

  it('should stop waiting when the signal aborts before the next GetQueryExecution', async () => {
    const controller = new AbortController();
    const send = jest.fn().mockImplementation(() => {
      setTimeout(() => {
        controller.abort();
      }, 5);
      return Promise.resolve(outputFor(queryExecution(QueryExecutionState.QUEUED)));
    });
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1', {
      abortSignal: controller.signal,
      intervalMs: 30,
    })).rejects.toBeInstanceOf(AthenaQueryResultPagerAbortError);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('should ignore a wait timer that fires after the signal aborts that wait', async () => {
    const controller = new AbortController();
    let fireTimer: (() => void) | undefined;
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation((callback) => {
      fireTimer = () => {
        if (typeof callback === 'function') {
          callback();
        }
      };
      return 0 as unknown as ReturnType<typeof setTimeout>;
    });
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout').mockImplementation(() => undefined);

    try {
      const send = jest.fn().mockResolvedValue(outputFor(queryExecution(QueryExecutionState.QUEUED)));
      const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);
      const pending = pager.waitUntilSucceeded('exec-1', {
        abortSignal: controller.signal,
        intervalMs: 5,
      });

      for (let attempt = 0; fireTimer === undefined && attempt < 10; attempt += 1) {
        await Promise.resolve();
      }
      controller.abort();
      fireTimer?.();

      await expect(pending).rejects.toBeInstanceOf(AthenaQueryResultPagerAbortError);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('should wrap an in-flight GetQueryExecution abort', async () => {
    const controller = new AbortController();
    const sdkError = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    let markSendReached!: () => void;
    const sendReached = new Promise<void>((resolve) => {
      markSendReached = resolve;
    });
    const send = jest.fn().mockImplementation((
      _command: GetQueryExecutionCommand,
      options?: { abortSignal?: AbortSignal },
    ) => new Promise((_resolve, reject) => {
      markSendReached();
      const abort = (): void => {
        reject(sdkError);
      };
      if (options?.abortSignal?.aborted) {
        abort();
        return;
      }
      options?.abortSignal?.addEventListener('abort', abort, { once: true });
    }));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);
    const pending = pager.waitUntilSucceeded('exec-1', { abortSignal: controller.signal });
    const settled = pending.then(() => {
      throw new Error('expected abort');
    }, (error: unknown) => error);

    await sendReached;
    controller.abort();

    const error = await settled;
    expect(error).toBeInstanceOf(AthenaQueryResultPagerAbortError);
    expect(error).toMatchObject({ code: 'aborted', cause: sdkError });
  });

  it('should propagate a non-abort GetQueryExecution failure', async () => {
    const send = jest.fn().mockRejectedValue(Object.assign(new Error('throttled'), { name: 'ThrottlingException' }));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded('exec-1')).rejects.toThrow('throttled');
    await expect(pager.waitUntilSucceeded('exec-1')).rejects.not.toBeInstanceOf(AthenaQueryResultPagerAbortError);
  });
});
