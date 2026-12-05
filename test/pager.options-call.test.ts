import { AthenaClient, GetQueryExecutionCommand, GetQueryResultsCommand, QueryExecutionState } from '@aws-sdk/client-athena';
import type { GetQueryResultsCommandOutput, QueryExecution } from '@aws-sdk/client-athena';
import {
  AthenaQueryResultPager,
  AthenaQueryResultPagerAbortError,
  AthenaQueryResultPagerEmptyQueryExecutionIdError,
  AthenaQueryResultPagerInvalidWaitIntervalError,
  type ParsedRow,
  type RowParser,
} from '../src';

const createMockResultSet = (
  rows: Array<Record<string, string | null>>,
): GetQueryResultsCommandOutput['ResultSet'] => {
  const columns = Object.keys(rows[0] ?? {});
  return {
    ResultSetMetadata: {
      ColumnInfo: columns.map((name) => ({ Name: name, Type: 'varchar' })),
    },
    Rows: rows.map((row) => ({
      Data: columns.map((col) => ({ VarCharValue: row[col] ?? undefined })),
    })),
  };
};

const createMockSend = (
  pages: Array<{ rows: ParsedRow[]; nextToken?: string }>,
): jest.Mock => {
  const send = jest.fn();
  let callIndex = 0;
  send.mockImplementation((command: { input: { NextToken?: string } }) => {
    const page = pages[callIndex];
    callIndex += 1;
    const isFirstPage = command.input.NextToken === undefined;
    const headerRow = Object.keys(page?.rows[0] ?? {}).reduce<Record<string, string | null>>(
      (acc, col) => {
        acc[col] = col;
        return acc;
      },
      {},
    );
    const dataRows = page?.rows ?? [];
    const allRows = isFirstPage ? [headerRow, ...dataRows] : dataRows;
    return Promise.resolve({
      ResultSet: createMockResultSet(allRows),
      NextToken: page?.nextToken,
    });
  });
  return send;
};

const idOf: RowParser<string> = (row) => row.id ?? null;

const executionOutput = (state: QueryExecutionState): { $metadata: Record<string, never>; QueryExecution: QueryExecution } => ({
  $metadata: {},
  QueryExecution: {
    QueryExecutionId: 'exec-1',
    Status: { State: state },
  },
});

describe('options call', () => {
  it('should accept forExecution options and trim the id', async () => {
    const send = createMockSend([{ rows: [{ id: '1' }] }]);
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    const page = await pager.forExecution({ queryExecutionId: '  exec-1  ' }).fetchPage();

    expect(page.rows).toEqual([{ id: '1' }]);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetQueryResultsCommand);
    expect(send.mock.calls[0][0].input.QueryExecutionId).toBe('exec-1');
  });

  it('should reject a blank id in forExecution options', () => {
    const send = jest.fn();
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    expect(() => pager.forExecution({ queryExecutionId: '   ' })).toThrow(AthenaQueryResultPagerEmptyQueryExecutionIdError);
    expect(send).not.toHaveBeenCalled();
  });

  it('should read wait options from the request object', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce(executionOutput(QueryExecutionState.QUEUED))
      .mockResolvedValueOnce(executionOutput(QueryExecutionState.SUCCEEDED));
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded({
      queryExecutionId: '  exec-1  ',
      intervalMs: 0,
    })).resolves.toMatchObject({
      Status: { State: QueryExecutionState.SUCCEEDED },
    });

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetQueryExecutionCommand);
    expect(send.mock.calls[0][0].input).toEqual({ QueryExecutionId: 'exec-1' });
  });

  it('should reject an invalid intervalMs on the wait request', async () => {
    const send = jest.fn();
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);

    await expect(pager.waitUntilSucceeded({
      queryExecutionId: 'exec-1',
      intervalMs: Number.NaN,
    })).rejects.toBeInstanceOf(AthenaQueryResultPagerInvalidWaitIntervalError);
    expect(send).not.toHaveBeenCalled();
  });

  it('should abort a wait requested with abortSignal on the request object', async () => {
    const send = jest.fn();
    const pager = new AthenaQueryResultPager({ send } as unknown as AthenaClient);
    const controller = new AbortController();
    controller.abort();

    await expect(pager.waitUntilSucceeded({
      queryExecutionId: 'exec-1',
      abortSignal: controller.signal,
    })).rejects.toBeInstanceOf(AthenaQueryResultPagerAbortError);
    expect(send).not.toHaveBeenCalled();
  });

  it('should map a page from FetchPageWithOptions', async () => {
    const send = createMockSend([
      { rows: [{ id: '1' }], nextToken: 'token-2' },
      { rows: [{ id: '2' }] },
    ]);
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient)
      .forExecution({ queryExecutionId: 'exec-1' });

    const first = await execution.fetchPageWith({ rowParser: idOf });
    const second = await execution.fetchPageWith({ rowParser: idOf, nextToken: 'token-2' });

    expect(first.rows).toEqual(['1']);
    expect(second.rows).toEqual(['2']);
    expect(send.mock.calls[1][0].input.NextToken).toBe('token-2');
  });

  it('should abort fetchPageWithDetailed from options', async () => {
    const send = createMockSend([{ rows: [{ id: '1' }] }]);
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');
    const controller = new AbortController();
    controller.abort();

    await expect(execution.fetchPageWithDetailed({
      rowParser: idOf,
      abortSignal: controller.signal,
    })).rejects.toBeInstanceOf(AthenaQueryResultPagerAbortError);
    expect(send).not.toHaveBeenCalled();
  });

  it('should walk mapped pages and rows from row parser options', async () => {
    const read = async <T>(iterate: (execution: ReturnType<AthenaQueryResultPager['forExecution']>) => AsyncIterable<T>): Promise<T[]> => {
      const send = createMockSend([{ rows: [{ id: '1' }, { id: '2' }] }]);
      const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');
      const values: T[] = [];
      for await (const value of iterate(execution)) {
        values.push(value);
      }
      return values;
    };

    const pageRows = await read((execution) => execution.iteratePagesWith({ rowParser: idOf }));
    const detailedPages = await read((execution) => execution.iteratePagesWithDetailed({ rowParser: idOf }));
    const flat = await read((execution) => execution.iterateRows({ rowParser: idOf }));
    const detailedFlat = await read((execution) => execution.iterateRowsDetailed({ rowParser: idOf }));

    expect(pageRows.map((page) => page.rows)).toEqual([['1', '2']]);
    expect(detailedPages.map((page) => page.rows)).toEqual([['1', '2']]);
    expect(flat).toEqual(['1', '2']);
    expect(detailedFlat.map((item) => item.row)).toEqual(['1', '2']);
  });
});
