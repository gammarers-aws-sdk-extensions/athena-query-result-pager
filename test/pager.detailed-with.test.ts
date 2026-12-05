import { AthenaClient } from '@aws-sdk/client-athena';
import type { GetQueryResultsCommandOutput } from '@aws-sdk/client-athena';
import {
  AthenaQueryResultPager,
  AthenaQueryResultPagerAbortError,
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
  pages: Array<{ rows: ParsedRow[]; nextToken?: string; updateCount?: number }>,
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
    const response: GetQueryResultsCommandOutput = {
      $metadata: {},
      ResultSet: createMockResultSet(allRows),
      NextToken: page?.nextToken,
    };
    if (page?.updateCount !== undefined) {
      response.UpdateCount = page.updateCount;
    }
    return Promise.resolve(response);
  });
  return send;
};

const keepNamed: RowParser<{ id: string; name: string }> = (row) => {
  if (row.name == null || row.name === '') {
    return null;
  }
  return { id: row.id ?? '', name: row.name };
};

describe('detailed parser pairs', () => {
  it('should map fetchPageWithDetailed and keep diagnostics from before the row parser', async () => {
    const send = createMockSend([
      {
        rows: [
          { id: '1', name: 'Ada' },
          { id: '2', name: '' },
        ],
        nextToken: 'token-2',
        updateCount: 3,
      },
    ]);
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');

    const page = await execution.fetchPageWithDetailed(keepNamed);

    expect(page.rows).toEqual([{ id: '1', name: 'Ada' }]);
    expect(page.rowCount).toBe(1);
    expect(page.updateCount).toBe(3);
    expect(page.nextToken).toBe('token-2');
    expect(page.pageIndex).toBe(0);
    expect(page.cumulativeRowCount).toBe(1);
    expect(page.diagnostics.parsedRowCount).toBe(2);
    expect(page.diagnostics.headers).toEqual(['id', 'name']);
  });

  it('should forward a positional nextToken from fetchPageWithDetailed', async () => {
    const send = createMockSend([
      { rows: [{ id: '1', name: 'Ada' }], nextToken: 'token-2' },
      { rows: [{ id: '2', name: 'Bea' }], nextToken: undefined },
    ]);
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');

    await execution.fetchPageWithDetailed(keepNamed);
    await execution.fetchPageWithDetailed(keepNamed, 'token-2');

    expect(send.mock.calls[1][0].input.NextToken).toBe('token-2');
  });

  it('should yield iteratePagesWithDetailed pages with diagnostics', async () => {
    const send = createMockSend([
      { rows: [{ id: '1', name: 'Ada' }], nextToken: 't2' },
      { rows: [{ id: '2', name: '' }], nextToken: undefined },
    ]);
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');
    const pages = [];

    for await (const page of execution.iteratePagesWithDetailed(keepNamed)) {
      pages.push({
        rowCount: page.rowCount,
        parsedRowCount: page.diagnostics.parsedRowCount,
        pageIndex: page.pageIndex,
      });
    }

    expect(pages).toEqual([
      { rowCount: 1, parsedRowCount: 1, pageIndex: 0 },
      { rowCount: 0, parsedRowCount: 1, pageIndex: 1 },
    ]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('should repeat page diagnostics and updateCount on each iterateRowsDetailed row', async () => {
    const send = createMockSend([
      {
        rows: [
          { id: '1', name: 'Ada' },
          { id: '2', name: 'Bea' },
        ],
        nextToken: 't2',
        updateCount: 0,
      },
      { rows: [{ id: '3', name: 'Cy' }], nextToken: undefined },
    ]);
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');
    const items = [];

    for await (const item of execution.iterateRowsDetailed()) {
      items.push(item);
    }

    expect(items.map((item) => item.row.id)).toEqual(['1', '2', '3']);
    expect(items[0].diagnostics).toBe(items[1].diagnostics);
    expect(items[0].pageIndex).toBe(0);
    expect(items[1].pageIndex).toBe(0);
    expect(items[0].cumulativeRowCount).toBe(2);
    expect(items[0].updateCount).toBe(0);
    expect(items[2].pageIndex).toBe(1);
    expect(items[2].cumulativeRowCount).toBe(3);
    expect(items[2].diagnostics).not.toBe(items[0].diagnostics);
    expect('updateCount' in items[2]).toBe(false);
  });

  it('should drop null rows from iterateRowsDetailed and still walk the next page', async () => {
    const send = createMockSend([
      { rows: [{ id: '1', name: '' }], nextToken: 't2' },
      { rows: [{ id: '2', name: 'Bea' }], nextToken: undefined, updateCount: 5 },
    ]);
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');
    const items = [];

    for await (const item of execution.iterateRowsDetailed(keepNamed)) {
      items.push(item);
    }

    expect(items).toHaveLength(1);
    expect(items[0].row).toEqual({ id: '2', name: 'Bea' });
    expect(items[0].pageIndex).toBe(1);
    expect(items[0].cumulativeRowCount).toBe(1);
    expect(items[0].updateCount).toBe(5);
    expect(items[0].diagnostics.parsedRowCount).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('should not call GetQueryResults from iteratePagesWithDetailed when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const send = jest.fn();
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');

    await expect((async () => {
      for await (const page of execution.iteratePagesWithDetailed(keepNamed, { abortSignal: controller.signal })) {
        throw new Error(`unexpected page ${String(page.pageIndex)}`);
      }
    })()).rejects.toBeInstanceOf(AthenaQueryResultPagerAbortError);
    expect(send).not.toHaveBeenCalled();
  });

  it('should not call GetQueryResults from fetchPageWithDetailed when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const send = jest.fn();
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');

    await expect(execution.fetchPageWithDetailed(keepNamed, { abortSignal: controller.signal }))
      .rejects.toBeInstanceOf(AthenaQueryResultPagerAbortError);
    expect(send).not.toHaveBeenCalled();
  });

  it('should stop iterateRowsDetailed before the next row when aborted', async () => {
    const controller = new AbortController();
    const send = createMockSend([
      {
        rows: [
          { id: '1', name: 'Ada' },
          { id: '2', name: 'Bea' },
        ],
        nextToken: 't2',
      },
    ]);
    const execution = new AthenaQueryResultPager({ send } as unknown as AthenaClient).forExecution('exec-1');
    const ids: string[] = [];

    await expect((async () => {
      for await (const item of execution.iterateRowsDetailed({ abortSignal: controller.signal })) {
        ids.push(String(item.row.id));
        controller.abort();
      }
    })()).rejects.toBeInstanceOf(AthenaQueryResultPagerAbortError);

    expect(ids).toEqual(['1']);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
