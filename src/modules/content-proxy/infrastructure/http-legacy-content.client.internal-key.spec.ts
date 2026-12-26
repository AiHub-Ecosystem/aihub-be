import { inspect } from 'node:util';
import { Headers, Response, type fetch as undiciFetch } from 'undici/index.js';

import {
  BASE_URL,
  REQ_ID,
  fixture,
} from '../../../../test/support/content-proxy/http-legacy-content.client.spec-support';
import { HttpLegacyContentClient } from './http-legacy-content.client';

describe('HttpLegacyContentClient internal key', () => {
  const INTERNAL_KEY = 'legacy-content-internal-key';

  function withTotalPages(filename: string, field: string, total: number) {
    const payload = JSON.parse(fixture(filename)) as Record<string, unknown>;
    payload[field] = total;
    return JSON.stringify(payload);
  }

  const routes: readonly (readonly [
    string,
    string,
    number,
    (client: HttpLegacyContentClient) => Promise<unknown>,
  ])[] = [
    [
      'Writing Task 1 templates',
      fixture('writing-template-task1.200.json'),
      1,
      (client) => client.fetchWritingTask1Templates(REQ_ID),
    ],
    [
      'Writing Task 2 templates',
      fixture('writing-template-task2.200.json'),
      1,
      (client) => client.fetchWritingTask2Templates(REQ_ID),
    ],
    [
      'the Speaking library',
      fixture('speaking-library.200.json'),
      2,
      (client) => client.fetchSpeakingLibrary(REQ_ID),
    ],
    [
      'Listening tests',
      withTotalPages('listening-tests.200.json', 'total_pages', 3),
      2,
      (client) => client.fetchListeningTests(REQ_ID),
    ],
    [
      'Reading tests',
      withTotalPages('reading-tests.200.json', 'total_pages', 3),
      2,
      (client) => client.fetchReadingTests(REQ_ID),
    ],
  ];

  function keyRecordingFetch(body: string): {
    fetchFn: typeof undiciFetch;
    sentKeys: (string | null)[];
  } {
    const sentKeys: (string | null)[] = [];
    const fetchFn: typeof undiciFetch = async (_input, init) => {
      sentKeys.push(new Headers(init?.headers).get('x-internal-key'));
      return new Response(body, { status: 200 });
    };
    return { fetchFn, sentKeys };
  }

  it.each(routes)(
    'sends the internal key upstream on every request for %s',
    async (_name, body, expectedCalls, call) => {
      const { fetchFn, sentKeys } = keyRecordingFetch(body);

      await call(
        new HttpLegacyContentClient(BASE_URL, fetchFn, INTERNAL_KEY, () => 0.5),
      );

      expect(sentKeys).toEqual(Array(expectedCalls).fill(INTERNAL_KEY));
    },
  );

  it.each(routes)(
    'sends no internal key for %s when none is provisioned',
    async (_name, body, expectedCalls, call) => {
      const { fetchFn, sentKeys } = keyRecordingFetch(body);

      await call(
        new HttpLegacyContentClient(BASE_URL, fetchFn, undefined, () => 0.5),
      );

      expect(sentKeys).toEqual(Array(expectedCalls).fill(null));
    },
  );

  it('keeps the internal key out of the error an upstream rejection raises', async () => {
    const fetchFn: typeof undiciFetch = async () =>
      new Response('{"title":"Unauthorized"}', { status: 401 });
    const client = new HttpLegacyContentClient(BASE_URL, fetchFn, INTERNAL_KEY);

    const error: unknown = await client
      .fetchReadingTests(REQ_ID)
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'AI_SERVICE_ERROR',
      downstreamStatus: 401,
    });
    expect(inspect(error, { depth: null })).not.toContain(INTERNAL_KEY);
  });
});
