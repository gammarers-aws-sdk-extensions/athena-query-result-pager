import { AthenaClient } from '@aws-sdk/client-athena';
import type { GetQueryResultsCommandOutput } from '@aws-sdk/client-athena';
import {
  AthenaQueryResultPager,
  type PageDetailedResult,
  type PageResult,
  type ParsedRow,
} from '../src';

type PageMethod =
  | 'fetchPage'
  | 'fetchPageWith'
  | 'fetchPageDetailed'
  | 'iteratePages'
  | 'iteratePagesWith'
  | 'iteratePagesDetailed';

const PAGE_METHODS: readonly PageMethod[] = [
  'fetchPage',
  'fetchPageWith',
  'fetchPageDetailed',
  'iteratePages',
  'iteratePagesWith',
  'iteratePagesDetailed',
];

const identityRow = (row: ParsedRow): ParsedRow => row;

const resultSet = (): GetQueryResultsCommandOutput['ResultSet'] => ({
  ResultSetMetadata: {
    ColumnInfo: [{ Name: 'id', Type: 'varchar' }],
  },
  Rows: [
    { Data: [{ VarCharValue: 'id' }] },
    { Data: [{ VarCharValue: '1' }] },
  ],
});

const clientWithUpdateCount = (updateCount?: number): AthenaClient => {
  const response: GetQueryResultsCommandOutput = {
    $metadata: {},
    ResultSet: resultSet(),
    NextToken: undefined,
  };
  if (updateCount !== undefined) {
    response.UpdateCount = updateCount;
  }

  return { send: jest.fn().mockResolvedValue(response) } as unknown as AthenaClient;
};

const readPage = async (
  method: PageMethod,
  updateCount?: number,
): Promise<PageResult<ParsedRow> | PageDetailedResult> => {
  const execution = new AthenaQueryResultPager(clientWithUpdateCount(updateCount)).forExecution('exec-1');

  if (method === 'fetchPage') {
    return execution.fetchPage();
  }
  if (method === 'fetchPageWith') {
    return execution.fetchPageWith(identityRow);
  }
  if (method === 'fetchPageDetailed') {
    return execution.fetchPageDetailed();
  }
  if (method === 'iteratePages') {
    for await (const page of execution.iteratePages()) {
      return page;
    }
    throw new Error(`no page from ${method}`);
  }
  if (method === 'iteratePagesWith') {
    for await (const page of execution.iteratePagesWith(identityRow)) {
      return page;
    }
    throw new Error(`no page from ${method}`);
  }

  for await (const page of execution.iteratePagesDetailed()) {
    return page;
  }

  throw new Error(`no page from ${method}`);
};

describe('page updateCount', () => {
  it.each(PAGE_METHODS)('should copy UpdateCount onto %s', async (method) => {
    const page = await readPage(method, 4);

    expect(page.updateCount).toBe(4);
    expect(page.rowCount).toBe(1);
  });

  it.each(PAGE_METHODS)('should keep UpdateCount 0 on %s', async (method) => {
    const page = await readPage(method, 0);

    expect(page.updateCount).toBe(0);
  });

  it.each(PAGE_METHODS)('should omit updateCount on %s when Athena omits UpdateCount', async (method) => {
    const page = await readPage(method);

    expect('updateCount' in page).toBe(false);
  });

  it.each(['fetchPageDetailed', 'iteratePagesDetailed'] as const)(
    'should keep parser diagnostics on %s when UpdateCount is present',
    async (method) => {
      const page = await readPage(method, 2);
      if (!('diagnostics' in page)) {
        throw new Error(`expected diagnostics from ${method}`);
      }

      expect(page.updateCount).toBe(2);
      expect(page.diagnostics.parsedRowCount).toBe(1);
    },
  );
});
