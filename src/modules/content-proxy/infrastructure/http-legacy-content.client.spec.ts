import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { Response, type fetch as undiciFetch } from 'undici/index.js';

import {
  BASE_URL,
  REQ_ID,
  fixture,
  stubFetch,
} from '../../../../test/support/content-proxy/http-legacy-content.client.spec-support';
import { HttpLegacyContentClient } from './http-legacy-content.client';
import { MAX_LEGACY_CONTENT_RESPONSE_BYTES } from './legacy-content-transport';

interface FixturePage {
  readonly items: Record<string, unknown>[];
  [key: string]: unknown;
}

function requestUrl(input: Parameters<typeof undiciFetch>[0]): string {
  return typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}

function pagedFixtureItems(filename: string): Record<string, unknown>[] {
  const parsed = JSON.parse(fixture(filename)) as FixturePage;
  return parsed.items.slice(0, 3);
}

function sequenceRandom(values: readonly number[]): () => number {
  let index = 0;
  return () => {
    const value = values[index] ?? 0;
    index += 1;
    return value;
  };
}

function pagedFetch(
  pages: ReadonlyMap<number, { body: string; status?: number }>,
): { fetchFn: typeof undiciFetch; urls: string[] } {
  const urls: string[] = [];
  const fetchFn: typeof undiciFetch = async (input) => {
    const url = requestUrl(input);
    urls.push(url);
    const page = Number(new URL(url).searchParams.get('page'));
    const entry = pages.get(page);
    if (entry === undefined) {
      throw new Error(`Unexpected page ${page} for ${url}`);
    }
    return new Response(entry.body, { status: entry.status ?? 200 });
  };
  return { fetchFn, urls };
}

function pagePayload(
  totalKey: 'totalPages' | 'total_pages',
  total: number,
  items: readonly Record<string, unknown>[],
): string {
  return JSON.stringify({ [totalKey]: total, items });
}

interface PagedSourceCase {
  readonly name: string;
  readonly file: string;
  readonly totalKey: 'totalPages' | 'total_pages';
  readonly path: string;
  readonly extraQuery: string;
  readonly collectionKey: 'topics' | 'tests';
  readonly call: (
    client: HttpLegacyContentClient,
    requestId?: string,
  ) => Promise<{
    data: Record<string, unknown>;
    meta: { request_id: string };
  }>;
}

const PAGED_SOURCES: readonly PagedSourceCase[] = [
  {
    name: 'Speaking',
    file: 'speaking-library.200.json',
    totalKey: 'totalPages',
    path: '/api/Speaking/library',
    extraQuery: '',
    collectionKey: 'topics',
    call: (client, requestId = REQ_ID) =>
      client.fetchSpeakingLibrary(requestId),
  },
  {
    name: 'Listening',
    file: 'listening-tests.200.json',
    totalKey: 'total_pages',
    path: '/v1/listening/tests',
    extraQuery: '&unitMode=full',
    collectionKey: 'tests',
    call: (client, requestId = REQ_ID) => client.fetchListeningTests(requestId),
  },
  {
    name: 'Reading',
    file: 'reading-tests.200.json',
    totalKey: 'total_pages',
    path: '/v1/reading/tests',
    extraQuery: '&unitMode=full',
    collectionKey: 'tests',
    call: (client, requestId = REQ_ID) => client.fetchReadingTests(requestId),
  },
];

function extractItems(
  result: { data: Record<string, unknown> },
  key: 'topics' | 'tests',
): { id: number }[] {
  return result.data[key] as { id: number }[];
}

function createClient(
  fetchFn: typeof undiciFetch,
  random: () => number = () => 0,
): HttpLegacyContentClient {
  return new HttpLegacyContentClient(BASE_URL, fetchFn, undefined, random);
}

const WRITING_SOURCES = [
  {
    name: 'Task 1',
    file: 'writing-template-task1.200.json',
    taskHeader: 'task 1',
    hasImageUrl: true,
    call: (client: HttpLegacyContentClient) =>
      client.fetchWritingTask1Templates(REQ_ID),
  },
  {
    name: 'Task 2',
    file: 'writing-template-task2.200.json',
    taskHeader: 'task 2',
    hasImageUrl: false,
    call: (client: HttpLegacyContentClient) =>
      client.fetchWritingTask2Templates(REQ_ID),
  },
] as const;

describe('HttpLegacyContentClient /v2', () => {
  describe.each(WRITING_SOURCES)(
    'Writing $name random selection',
    ({ name, file, taskHeader, hasImageUrl, call }) => {
      it.each([
        ['first', 0],
        ['middle', 0.5],
        ['last', 0.999],
      ])(
        'picks the %s template for fixed random %s with next_cursor null',
        async (_label, sample) => {
          const body = fixture(file);
          const raw = JSON.parse(body) as { id: number }[];
          const expected = raw[Math.floor(sample * raw.length)];
          const { fetchFn, calls } = stubFetch(body);

          const result = await call(createClient(fetchFn, () => sample));

          expect(calls).toEqual([
            { url: `${BASE_URL}/api/WritingTemplate`, taskType: taskHeader },
          ]);
          expect(result.data.templates).toHaveLength(1);
          expect(result.data.templates[0]?.id).toBe(expected?.id);
          expect(result.data.templates[0]?.task_type).toBe(name);
          expect(result.data.next_cursor).toBeNull();
          expect(result.meta.request_id).toBe(REQ_ID);
          const [item] = result.data.templates;
          expect(item !== undefined && 'image_url' in item).toBe(hasImageUrl);
          expect(JSON.stringify(result)).not.toMatch(
            /"(type_id|source_id|book_id|test_id)"/,
          );
          expect(JSON.stringify(result)).not.toMatch(/"user(Id|Name)"/);
        },
      );
    },
  );

  it('returns an empty Writing list when the upstream bank is empty', async () => {
    const { fetchFn, calls } = stubFetch('[]');
    const client = createClient(fetchFn, () => 0.5);

    const task1 = await client.fetchWritingTask1Templates(REQ_ID);
    const task2 = await client.fetchWritingTask2Templates(REQ_ID);

    expect(calls).toHaveLength(2);
    expect(task1.data).toEqual({ templates: [], next_cursor: null });
    expect(task2.data).toEqual({ templates: [], next_cursor: null });
  });

  it('shares one upstream call between concurrent Writing requests while picking independently (#2144)', async () => {
    const raw = JSON.parse(fixture('writing-template-task1.200.json')) as {
      id: number;
    }[];
    const urls: string[] = [];
    const fetchFn: typeof undiciFetch = async (input) => {
      urls.push(requestUrl(input));
      // real-timer-ok: the delay holds the first request in flight while the second arrives
      await new Promise((resolve) => setTimeout(resolve, 25));
      return new Response(fixture('writing-template-task1.200.json'), {
        status: 200,
      });
    };
    const client = createClient(fetchFn, sequenceRandom([0, 0.999]));

    const [first, second] = await Promise.all([
      client.fetchWritingTask1Templates('req_01J00000000000000000000001'),
      client.fetchWritingTask1Templates('req_01J00000000000000000000002'),
    ]);

    expect(urls).toEqual([`${BASE_URL}/api/WritingTemplate`]);
    expect(first.data.templates).toHaveLength(1);
    expect(second.data.templates).toHaveLength(1);
    expect(first.data.templates[0]?.id).toBe(raw[0]?.id);
    expect(second.data.templates[0]?.id).toBe(raw[raw.length - 1]?.id);
    expect(first.data.next_cursor).toBeNull();
    expect(second.data.next_cursor).toBeNull();
    expect(first.meta.request_id).toBe('req_01J00000000000000000000001');
    expect(second.meta.request_id).toBe('req_01J00000000000000000000002');

    await client.fetchWritingTask1Templates('req_01J00000000000000000000003');
    expect(urls).toHaveLength(2);
  });

  it('still validates every item in an unpicked Writing bank', async () => {
    const raw = JSON.parse(
      fixture('writing-template-task1.200.json'),
    ) as Record<string, unknown>[];
    const last = raw[raw.length - 1];
    if (last === undefined) throw new Error('Expected Writing fixture items');
    delete last['question'];
    const { fetchFn } = stubFetch(JSON.stringify(raw));

    await expect(
      createClient(fetchFn).fetchWritingTask1Templates(REQ_ID),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
    });
  });

  it.each(['task1', 'task2'] as const)(
    'preserves book and test names in Writing %s templates',
    async (task) => {
      const body = fixture(`writing-template-${task}.200.json`);
      const arr = JSON.parse(body) as {
        bookName?: string;
        testName?: string;
      }[];
      const index = arr.findIndex(
        (item) =>
          item.bookName === 'Cambridge IELTS 18' && item.testName === 'Test 1',
      );
      expect(index).toBeGreaterThanOrEqual(0);
      const { fetchFn } = stubFetch(body);
      const client = createClient(fetchFn, () => (index + 0.1) / arr.length);
      const result =
        task === 'task1'
          ? await client.fetchWritingTask1Templates(REQ_ID)
          : await client.fetchWritingTask2Templates(REQ_ID);

      expect(JSON.stringify(result)).toContain(
        '"book_name":"Cambridge IELTS 18"',
      );
      expect(JSON.stringify(result)).toContain('"test_name":"Test 1"');
    },
  );

  describe.each(PAGED_SOURCES)(
    '$name paged random selection',
    ({ file, totalKey, path, extraQuery, collectionKey, call }) => {
      it.each([
        ['first', 0, 1, 0],
        ['middle', 0.5, 2, 1],
        ['last', 0.99, 3, 2],
      ])(
        'picks the %s page for fixed random %s with exact upstream URLs',
        async (_label, sample, expectedPage, expectedItemIndex) => {
          const items = pagedFixtureItems(file);
          const pages = new Map([
            [1, { body: pagePayload(totalKey, 3, [items[0]!]) }],
            [2, { body: pagePayload(totalKey, 3, [items[1]!]) }],
            [3, { body: pagePayload(totalKey, 3, [items[2]!]) }],
          ]);
          const { fetchFn, urls } = pagedFetch(pages);
          const result = await call(createClient(fetchFn, () => sample));
          const returned = extractItems(result, collectionKey);

          const expectedUrls = [
            `${BASE_URL}${path}?page=1&pageSize=1${extraQuery}`,
            ...(expectedPage === 1
              ? []
              : [
                  `${BASE_URL}${path}?page=${expectedPage}&pageSize=1${extraQuery}`,
                ]),
          ];
          expect(urls).toEqual(expectedUrls);
          expect(returned).toHaveLength(1);
          expect(returned[0]?.id).toBe(items[expectedItemIndex]?.['id']);
          expect(result.data['next_cursor']).toBeNull();
          expect(result.meta.request_id).toBe(REQ_ID);
          expect(JSON.stringify(result)).not.toMatch(
            /"(original_id|card_id|test_id|test_ref|section_number|passage_id)"/,
          );
        },
      );

      it('returns an empty list and makes one call for an empty bank', async () => {
        const { fetchFn, urls } = pagedFetch(
          new Map([[1, { body: pagePayload(totalKey, 0, []) }]]),
        );
        const result = await call(createClient(fetchFn, () => 0.5));

        expect(urls).toEqual([
          `${BASE_URL}${path}?page=1&pageSize=1${extraQuery}`,
        ]);
        expect(extractItems(result, collectionKey)).toEqual([]);
        expect(result.data['next_cursor']).toBeNull();
      });

      it('falls back to page 1 when the chosen second page is empty', async () => {
        const items = pagedFixtureItems(file);
        const { fetchFn, urls } = pagedFetch(
          new Map([
            [1, { body: pagePayload(totalKey, 3, [items[0]!]) }],
            [2, { body: pagePayload(totalKey, 3, []) }],
          ]),
        );
        const result = await call(createClient(fetchFn, () => 0.5));

        expect(urls).toEqual([
          `${BASE_URL}${path}?page=1&pageSize=1${extraQuery}`,
          `${BASE_URL}${path}?page=2&pageSize=1${extraQuery}`,
        ]);
        expect(
          extractItems(result, collectionKey).map((item) => item.id),
        ).toEqual([items[0]?.['id']]);
        expect(result.data['next_cursor']).toBeNull();
      });

      it.each([
        ['missing', undefined],
        ['null', null],
        ['string', '3'],
        ['decimal', 1.5],
        ['negative', -1],
      ])(
        'rejects a %s total page count as AI_SERVICE_CONTRACT_VIOLATION',
        async (_label, total) => {
          const payload: Record<string, unknown> = {
            items: pagedFixtureItems(file).slice(0, 1),
          };
          if (total !== undefined) {
            payload[totalKey] = total;
          }
          const { fetchFn } = stubFetch(JSON.stringify(payload));

          await expect(call(createClient(fetchFn))).rejects.toMatchObject({
            code: 'AI_SERVICE_CONTRACT_VIOLATION',
            retryable: false,
          });
        },
      );

      it.each([
        [
          'invalid JSON',
          '<html>bad gateway</html>',
          200,
          'AI_SERVICE_CONTRACT_VIOLATION',
        ],
        [
          'missing total',
          JSON.stringify({ items: [] }),
          200,
          'AI_SERVICE_CONTRACT_VIOLATION',
        ],
        ['upstream 502', '{}', 502, 'AI_SERVICE_UNAVAILABLE'],
      ])(
        'propagates %s from the second page',
        async (_label, secondBody, status, code) => {
          const items = pagedFixtureItems(file);
          const { fetchFn } = pagedFetch(
            new Map([
              [1, { body: pagePayload(totalKey, 3, [items[0]!]) }],
              [2, { body: secondBody, status }],
            ]),
          );

          await expect(
            call(createClient(fetchFn, () => 0.5)),
          ).rejects.toMatchObject({ code });
        },
      );

      it('returns one item even when upstream ignores pageSize on page 1', async () => {
        const items = pagedFixtureItems(file);
        const { fetchFn, urls } = pagedFetch(
          new Map([[1, { body: pagePayload(totalKey, 1, items) }]]),
        );

        const result = await call(createClient(fetchFn, () => 0.99));

        expect(urls).toEqual([
          `${BASE_URL}${path}?page=1&pageSize=1${extraQuery}`,
        ]);
        expect(
          extractItems(result, collectionKey).map((item) => item.id),
        ).toEqual([items[2]?.['id']]);
        expect(result.data['next_cursor']).toBeNull();
      });

      it.each([
        [2, 0.5],
        [3, 0.99],
      ])(
        'returns one item when upstream ignores pageSize on page %i',
        async (targetPage, pageSample) => {
          const items = pagedFixtureItems(file);
          const { fetchFn, urls } = pagedFetch(
            new Map([
              [1, { body: pagePayload(totalKey, 3, [items[0]!]) }],
              [targetPage, { body: pagePayload(totalKey, 3, items) }],
            ]),
          );

          const result = await call(
            createClient(fetchFn, sequenceRandom([pageSample, 0.5])),
          );

          expect(urls).toEqual([
            `${BASE_URL}${path}?page=1&pageSize=1${extraQuery}`,
            `${BASE_URL}${path}?page=${targetPage}&pageSize=1${extraQuery}`,
          ]);
          expect(
            extractItems(result, collectionKey).map((item) => item.id),
          ).toEqual([items[1]?.['id']]);
          expect(result.data['next_cursor']).toBeNull();
        },
      );

      it('returns one item from page 1 when the chosen page is empty and page 1 ignores pageSize', async () => {
        const items = pagedFixtureItems(file);
        const { fetchFn, urls } = pagedFetch(
          new Map([
            [1, { body: pagePayload(totalKey, 3, items) }],
            [2, { body: pagePayload(totalKey, 3, []) }],
          ]),
        );

        const result = await call(
          createClient(fetchFn, sequenceRandom([0.5, 0.99])),
        );

        expect(urls).toEqual([
          `${BASE_URL}${path}?page=1&pageSize=1${extraQuery}`,
          `${BASE_URL}${path}?page=2&pageSize=1${extraQuery}`,
        ]);
        expect(
          extractItems(result, collectionKey).map((item) => item.id),
        ).toEqual([items[2]?.['id']]);
        expect(result.data['next_cursor']).toBeNull();
      });

      it('shares the page-1 probe across concurrent callers while picking independently (#2144)', async () => {
        const items = pagedFixtureItems(file);
        const urls: string[] = [];
        let releasePage1!: () => void;
        const page1Gate = new Promise<void>((resolve) => {
          releasePage1 = resolve;
        });
        let page1Arrived!: () => void;
        const page1Started = new Promise<void>((resolve) => {
          page1Arrived = resolve;
        });

        const fetchFn: typeof undiciFetch = async (input) => {
          const url = requestUrl(input);
          urls.push(url);
          const page = Number(new URL(url).searchParams.get('page'));
          if (page === 1) {
            page1Arrived();
            await page1Gate;
            return new Response(pagePayload(totalKey, 3, [items[0]!]), {
              status: 200,
            });
          }
          if (page === 3) {
            return new Response(pagePayload(totalKey, 3, [items[2]!]), {
              status: 200,
            });
          }
          throw new Error(`Unexpected page ${page}`);
        };

        const client = createClient(fetchFn, sequenceRandom([0, 0, 0.99, 0]));

        const firstPromise = call(client, 'req_01J00000000000000000000001');
        const secondPromise = call(client, 'req_01J00000000000000000000002');
        await page1Started;
        releasePage1();
        const [first, second] = await Promise.all([
          firstPromise,
          secondPromise,
        ]);

        expect(urls).toEqual([
          `${BASE_URL}${path}?page=1&pageSize=1${extraQuery}`,
          `${BASE_URL}${path}?page=3&pageSize=1${extraQuery}`,
        ]);
        expect(
          extractItems(first, collectionKey).map((item) => item.id),
        ).toEqual([items[0]?.['id']]);
        expect(
          extractItems(second, collectionKey).map((item) => item.id),
        ).toEqual([items[2]?.['id']]);
        expect(first.meta.request_id).toBe('req_01J00000000000000000000001');
        expect(second.meta.request_id).toBe('req_01J00000000000000000000002');
      });
    },
  );

  it.each([
    [
      'Writing foreign keys',
      'writing-template-task1.200.json',
      ['typeId', 'sourceId'],
    ],
    ['Speaking import id', 'speaking-library.200.json', ['originalId']],
  ])('does not require %s from upstream', async (_name, filename, fields) => {
    const payload: unknown = JSON.parse(fixture(filename));
    const remove = (item: Record<string, unknown>) => {
      for (const field of fields) delete item[field];
    };
    if (Array.isArray(payload)) {
      for (const item of payload) remove(item as Record<string, unknown>);
    } else if (payload !== null && typeof payload === 'object') {
      const items = (payload as Record<string, unknown>)['items'];
      if (Array.isArray(items)) {
        for (const item of items) remove(item as Record<string, unknown>);
      }
    }
    const { fetchFn } = stubFetch(JSON.stringify(payload));
    const client = createClient(fetchFn);
    await expect(
      filename.startsWith('writing')
        ? client.fetchWritingTask1Templates(REQ_ID)
        : client.fetchSpeakingLibrary(REQ_ID),
    ).resolves.toBeDefined();
  });

  it.each([
    [
      'Listening',
      'listening-tests.200.json',
      (client: HttpLegacyContentClient) => client.fetchListeningTests(REQ_ID),
    ],
    [
      'Reading',
      'reading-tests.200.json',
      (client: HttpLegacyContentClient) => client.fetchReadingTests(REQ_ID),
    ],
  ])(
    'still requires upstream test_id for %s full-test validation',
    async (_name, filename, fetchTests) => {
      const payload = JSON.parse(fixture(filename)) as {
        items: Record<string, unknown>[];
      };
      const first = payload.items[0];
      if (first === undefined)
        throw new Error('Fixture must contain a test item');
      delete first['test_id'];
      const { fetchFn } = stubFetch(JSON.stringify(payload));

      await expect(fetchTests(createClient(fetchFn))).rejects.toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        retryable: false,
      });
    },
  );

  it('refuses malformed upstream payload shape as AI_SERVICE_CONTRACT_VIOLATION', async () => {
    const { fetchFn } = stubFetch(JSON.stringify({ unexpected: true }));

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    await expect(client.fetchSpeakingLibrary(REQ_ID)).rejects.toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
    });
  });

  it.each([
    [
      'Listening',
      (client: HttpLegacyContentClient) => client.fetchListeningTests(REQ_ID),
    ],
    [
      'Reading',
      (client: HttpLegacyContentClient) => client.fetchReadingTests(REQ_ID),
    ],
  ])(
    'refuses a partial %s item as AI_SERVICE_CONTRACT_VIOLATION',
    async (_name, fetchTests) => {
      const body = JSON.stringify({
        total_pages: 1,
        items: [
          {
            id: 1001,
            card_id: '1-s1',
            test_id: 1,
            parts: [1],
            title: 'Test',
            source: 'Source',
            total_questions: 10,
          },
        ],
      });
      const { fetchFn } = stubFetch(body);

      await expect(fetchTests(createClient(fetchFn))).rejects.toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        retryable: false,
      });
    },
  );

  it('refuses malformed upstream Writing payload as AI_SERVICE_CONTRACT_VIOLATION', async () => {
    const { fetchFn } = stubFetch(JSON.stringify({ notAnArray: true }));

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    await expect(
      client.fetchWritingTask1Templates(REQ_ID),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
    });
  });

  it('refuses invalid JSON as AI_SERVICE_CONTRACT_VIOLATION', async () => {
    const { fetchFn } = stubFetch('<html>bad gateway</html>');

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    await expect(client.fetchSpeakingLibrary(REQ_ID)).rejects.toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
    });
  });

  it('maps timeout while streaming body to AI_SERVICE_TIMEOUT', async () => {
    const fetchFn: typeof undiciFetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"items":['));
            controller.error(new DOMException('timed out', 'TimeoutError'));
          },
        }),
      );

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    await expect(client.fetchListeningTests(REQ_ID)).rejects.toMatchObject({
      code: 'AI_SERVICE_TIMEOUT',
      retryable: true,
    });
  });

  it('releases body of refused upstream response', async () => {
    let cancelled = false;
    const fetchFn: typeof undiciFetch = async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 502 },
      );

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    await expect(client.fetchReadingTests(REQ_ID)).rejects.toMatchObject({
      code: 'AI_SERVICE_UNAVAILABLE',
      downstreamStatus: 502,
    });
    expect(cancelled).toBe(true);
  });

  describe('bounds the upstream response body (#2302)', () => {
    const LIMIT = MAX_LEGACY_CONTENT_RESPONSE_BYTES;
    const templates = (padding: number) =>
      JSON.stringify([
        {
          id: 1,
          question: 'Question',
          typeName: 'Type',
          sourceName: 'Source',
          imageAnalysisStatus: false,
          topic: 'x'.repeat(padding),
        },
      ]);
    const fetchBody =
      (
        body: string,
        headers: Record<string, string> = {},
      ): typeof undiciFetch =>
      async () =>
        new Response(body, { status: 200, headers });

    it.each([
      ['below the limit', LIMIT - 1],
      ['exactly at the limit', LIMIT],
    ])('accepts a body %s', async (_name, size) => {
      const body = templates(size - Buffer.byteLength(templates(0)));
      expect(Buffer.byteLength(body)).toBe(size);
      const client = new HttpLegacyContentClient(BASE_URL, fetchBody(body));
      await expect(
        client.fetchWritingTask1Templates(REQ_ID),
      ).resolves.toBeDefined();
    });

    it('refuses a body one byte over the limit and cancels it', async () => {
      let cancelled = false;
      const body = templates(LIMIT + 1 - Buffer.byteLength(templates(0)));
      const fetchFn: typeof undiciFetch = async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(body));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        );

      await expect(
        new HttpLegacyContentClient(
          BASE_URL,
          fetchFn,
        ).fetchWritingTask1Templates(REQ_ID),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        retryable: false,
      });
      expect(cancelled).toBe(true);
    });

    it('refuses an oversized declared Content-Length without reading the body', async () => {
      let cancelled = false;
      const fetchFn: typeof undiciFetch = async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { 'content-length': String(LIMIT + 1) } },
        );

      await expect(
        new HttpLegacyContentClient(BASE_URL, fetchFn).fetchSpeakingLibrary(
          REQ_ID,
        ),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        retryable: false,
      });
      expect(cancelled).toBe(true);
    });

    it('refuses chunked data over the limit even without Content-Length', async () => {
      const chunk = new Uint8Array(1024 * 1024);
      let cancelled = false;
      const fetchFn: typeof undiciFetch = async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (let sent = 0; sent <= LIMIT; sent += chunk.byteLength) {
                controller.enqueue(chunk);
              }
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        );

      await expect(
        new HttpLegacyContentClient(BASE_URL, fetchFn).fetchReadingTests(
          REQ_ID,
        ),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        retryable: false,
      });
      expect(cancelled).toBe(true);
    });

    it('refuses a streamed body that understates its Content-Length', async () => {
      const chunk = new Uint8Array(1024 * 1024);
      const fetchFn: typeof undiciFetch = async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (let sent = 0; sent <= LIMIT; sent += chunk.byteLength) {
                controller.enqueue(chunk);
              }
            },
          }),
          { status: 200, headers: { 'content-length': '10' } },
        );

      await expect(
        new HttpLegacyContentClient(BASE_URL, fetchFn).fetchReadingTests(
          REQ_ID,
        ),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        retryable: false,
      });
    });

    it('holds every captured legacy fixture under the shared limit', () => {
      const oversized = readdirSync(
        join(process.cwd(), 'test', 'fixtures', 'legacy-backend'),
      )
        .filter((name) => name.endsWith('.json'))
        .map((fixtureName) => ({
          fixture: fixtureName,
          bytes: Buffer.byteLength(fixture(fixtureName)),
        }))
        .filter(({ bytes }) => bytes > MAX_LEGACY_CONTENT_RESPONSE_BYTES);

      expect(oversized).toEqual([]);
    });
  });

  it.each([
    [404, 'AI_SERVICE_ERROR'],
    [503, 'AI_SERVICE_UNAVAILABLE'],
  ])('keeps upstream %i mapped to %s', async (status, code) => {
    const fetchFn: typeof undiciFetch = async () =>
      new Response('error', { status });
    await expect(
      new HttpLegacyContentClient(BASE_URL, fetchFn).fetchReadingTests(REQ_ID),
    ).rejects.toMatchObject({ code });
  });

  it('cancels an upstream request when its only caller disconnects', async () => {
    const caller = new AbortController();
    let upstreamSignal: AbortSignal | undefined;
    const fetchFn: typeof undiciFetch = async (_input, init) => {
      upstreamSignal = init?.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        upstreamSignal?.addEventListener(
          'abort',
          () => reject(upstreamSignal?.reason),
          { once: true },
        );
      });
    };
    const pending = new HttpLegacyContentClient(
      BASE_URL,
      fetchFn,
    ).fetchReadingTests(REQ_ID, caller.signal);

    await Promise.resolve();
    caller.abort();
    await expect(pending).rejects.toMatchObject({
      name: 'CallerDisconnectedError',
    });
    expect(upstreamSignal?.aborted).toBe(true);
  });

  it('keeps a coalesced upstream request alive for a caller that is still waiting', async () => {
    let finish!: (response: Response) => void;
    let upstreamSignal: AbortSignal | undefined;
    const fetchFn: typeof undiciFetch = async (_input, init) => {
      upstreamSignal = init?.signal as AbortSignal;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    };
    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    const first = new AbortController();
    const second = new AbortController();
    const firstRead = client.fetchReadingTests(REQ_ID, first.signal);
    const secondRead = client.fetchReadingTests(REQ_ID, second.signal);

    await Promise.resolve();
    first.abort();
    await expect(firstRead).rejects.toMatchObject({
      name: 'CallerDisconnectedError',
    });
    expect(upstreamSignal?.aborted).toBe(false);
    finish(new Response(fixture('reading-tests.200.json')));
    const result = await secondRead;
    expect(Array.isArray(result.data.tests)).toBe(true);
  });
});
