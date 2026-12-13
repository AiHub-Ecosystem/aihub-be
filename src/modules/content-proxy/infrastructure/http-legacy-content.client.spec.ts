import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { Response, type fetch as undiciFetch } from 'undici/index.js';

import { encodeCursor } from '@/modules/content-proxy/application/cursor-pagination';
import {
  BASE_URL,
  REQ_ID,
  fixture,
  stubFetch,
} from '../../../../test/support/content-proxy/http-legacy-content.client.spec-support';
import { HttpLegacyContentClient } from './http-legacy-content.client';
import { MAX_LEGACY_CONTENT_RESPONSE_BYTES } from './legacy-content-transport';

describe('HttpLegacyContentClient /v2', () => {
  it('fetches Task 1 templates, applies cursor pagination and snake_case mapping', async () => {
    const { fetchFn, calls } = stubFetch(
      fixture('writing-template-task1.200.json'),
    );

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    const result = await client.fetchWritingTask1Templates(5, 1, REQ_ID);

    expect(calls).toEqual([
      { url: `${BASE_URL}/api/WritingTemplate`, taskType: 'task 1' },
    ]);
    expect(result.data.templates).toHaveLength(5);
    expect(result.data.next_cursor).toBe(encodeCursor({ page: 2, limit: 5 }));
    expect(result.meta.request_id).toBe(REQ_ID);

    const first = result.data.templates[0];
    expect(first?.task_type).toBe('Task 1');
    expect(first?.image_url).toBeDefined();
    expect(JSON.stringify(result)).not.toMatch(
      /"(type_id|source_id|book_id|test_id)"/,
    );
    expect(JSON.stringify(result)).not.toMatch(/"user(Id|Name)"/);
  });

  it('shares one upstream call between concurrent identical requests (#2144)', async () => {
    const urls: string[] = [];
    const fetchFn: typeof undiciFetch = async (input) => {
      urls.push(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      // real-timer-ok: the delay holds the first request in flight while the second arrives
      await new Promise((resolve) => setTimeout(resolve, 25));
      return new Response(fixture('writing-template-task1.200.json'), {
        status: 200,
      });
    };
    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);

    const [first, second] = await Promise.all([
      client.fetchWritingTask1Templates(5, 1, 'req_01J00000000000000000000001'),
      client.fetchWritingTask1Templates(5, 1, 'req_01J00000000000000000000002'),
    ]);

    expect(urls).toEqual([`${BASE_URL}/api/WritingTemplate`]);
    expect(first.data.templates).toHaveLength(5);
    expect(second.data.templates).toHaveLength(5);
    expect(first.meta.request_id).toBe('req_01J00000000000000000000001');
    expect(second.meta.request_id).toBe('req_01J00000000000000000000002');

    await client.fetchWritingTask1Templates(
      5,
      1,
      'req_01J00000000000000000000003',
    );
    expect(urls).toHaveLength(2);
  });

  it('fetches Task 2 templates without image_url', async () => {
    const { fetchFn, calls } = stubFetch(
      fixture('writing-template-task2.200.json'),
    );

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    const result = await client.fetchWritingTask2Templates(50, 1, REQ_ID);

    expect(calls).toEqual([
      { url: `${BASE_URL}/api/WritingTemplate`, taskType: 'task 2' },
    ]);
    expect(result.data.templates.length).toBeGreaterThan(0);
    expect(result.data.next_cursor).toBeNull();

    const first = result.data.templates[0];
    expect(first?.task_type).toBe('Task 2');
    expect(
      (first as unknown as Record<string, unknown>)['image_url'],
    ).toBeUndefined();
  });

  it('forwards Speaking library paging and maps to topics', async () => {
    const { fetchFn, calls } = stubFetch(fixture('speaking-library.200.json'));

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    const result = await client.fetchSpeakingLibrary(10, 1, REQ_ID);

    expect(calls[0]?.url).toBe(
      `${BASE_URL}/api/Speaking/library?page=1&pageSize=10`,
    );
    expect(result.data.topics.length).toBeGreaterThan(0);
    expect(result.data.next_cursor).toBe(encodeCursor({ page: 2, limit: 10 }));

    const first = result.data.topics[0];
    expect(first).not.toHaveProperty('original_id');
    expect(first?.created_at).toBeDefined();
    expect(first?.permanent_topic).toBeDefined();
  });

  it.each(['task1', 'task2'] as const)(
    'preserves book and test names in Writing %s templates',
    async (task) => {
      const { fetchFn } = stubFetch(
        fixture(`writing-template-${task}.200.json`),
      );
      const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
      const result =
        task === 'task1'
          ? await client.fetchWritingTask1Templates(50, 1, REQ_ID)
          : await client.fetchWritingTask2Templates(50, 1, REQ_ID);

      expect(JSON.stringify(result)).toContain(
        '"book_name":"Cambridge IELTS 18"',
      );
      expect(JSON.stringify(result)).toContain('"test_name":"Test 1"');
    },
  );

  it('fetches Listening tests with cursor pagination', async () => {
    const { fetchFn, calls } = stubFetch(fixture('listening-tests.200.json'));

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    const result = await client.fetchListeningTests(5, 1, REQ_ID);

    expect(calls[0]?.url).toBe(
      `${BASE_URL}/v1/listening/tests?page=1&pageSize=5&unitMode=full`,
    );
    expect(result.data.tests.length).toBeGreaterThan(0);
    expect(result.data.next_cursor).toBeNull();
    expect(JSON.stringify(result)).not.toMatch(
      /"(card_id|test_id|test_ref|section_number)"/,
    );
  });

  it('fetches Reading tests with cursor pagination', async () => {
    const { fetchFn, calls } = stubFetch(fixture('reading-tests.200.json'));

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    const result = await client.fetchReadingTests(5, 1, REQ_ID);

    expect(calls[0]?.url).toBe(
      `${BASE_URL}/v1/reading/tests?page=1&pageSize=5&unitMode=full`,
    );
    expect(result.data.tests.length).toBeGreaterThan(0);
    expect(result.data.next_cursor).toBeNull();
    expect(JSON.stringify(result)).not.toMatch(
      /"(card_id|test_id|passage_id)"/,
    );
  });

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
    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    await expect(
      filename.startsWith('writing')
        ? client.fetchWritingTask1Templates(5, 1, REQ_ID)
        : client.fetchSpeakingLibrary(5, 1, REQ_ID),
    ).resolves.toBeDefined();
  });

  it.each([
    [
      'Listening',
      'listening-tests.200.json',
      (client: HttpLegacyContentClient) =>
        client.fetchListeningTests(10, 1, REQ_ID),
    ],
    [
      'Reading',
      'reading-tests.200.json',
      (client: HttpLegacyContentClient) =>
        client.fetchReadingTests(10, 1, REQ_ID),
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

      await expect(
        fetchTests(new HttpLegacyContentClient(BASE_URL, fetchFn)),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        retryable: false,
      });
    },
  );

  it('refuses malformed upstream payload shape as AI_SERVICE_CONTRACT_VIOLATION', async () => {
    const { fetchFn } = stubFetch(JSON.stringify({ unexpected: true }));

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    await expect(
      client.fetchSpeakingLibrary(10, 1, REQ_ID),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
    });
  });

  it.each([
    [
      'Listening',
      (client: HttpLegacyContentClient) =>
        client.fetchListeningTests(10, 1, REQ_ID),
    ],
    [
      'Reading',
      (client: HttpLegacyContentClient) =>
        client.fetchReadingTests(10, 1, REQ_ID),
    ],
  ])(
    'refuses a partial %s item as AI_SERVICE_CONTRACT_VIOLATION',
    async (_name, fetchTests) => {
      const body = JSON.stringify({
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

      await expect(
        fetchTests(new HttpLegacyContentClient(BASE_URL, fetchFn)),
      ).rejects.toMatchObject({
        code: 'AI_SERVICE_CONTRACT_VIOLATION',
        retryable: false,
      });
    },
  );

  it('refuses malformed upstream Writing payload as AI_SERVICE_CONTRACT_VIOLATION', async () => {
    const { fetchFn } = stubFetch(JSON.stringify({ notAnArray: true }));

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    await expect(
      client.fetchWritingTask1Templates(10, 1, REQ_ID),
    ).rejects.toMatchObject({
      code: 'AI_SERVICE_CONTRACT_VIOLATION',
      retryable: false,
    });
  });

  it('refuses invalid JSON as AI_SERVICE_CONTRACT_VIOLATION', async () => {
    const { fetchFn } = stubFetch('<html>bad gateway</html>');

    const client = new HttpLegacyContentClient(BASE_URL, fetchFn);
    await expect(
      client.fetchSpeakingLibrary(10, 1, REQ_ID),
    ).rejects.toMatchObject({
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
    await expect(
      client.fetchListeningTests(10, 1, REQ_ID),
    ).rejects.toMatchObject({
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
    await expect(client.fetchReadingTests(10, 1, REQ_ID)).rejects.toMatchObject(
      {
        code: 'AI_SERVICE_UNAVAILABLE',
        downstreamStatus: 502,
      },
    );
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
        client.fetchWritingTask1Templates(1, 1, REQ_ID),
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
        ).fetchWritingTask1Templates(1, 1, REQ_ID),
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
          10,
          1,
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
          10,
          1,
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
          10,
          1,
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
      new HttpLegacyContentClient(BASE_URL, fetchFn).fetchReadingTests(
        10,
        1,
        REQ_ID,
      ),
    ).rejects.toMatchObject({ code });
  });
});
