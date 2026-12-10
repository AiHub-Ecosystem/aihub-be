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

  const routes: readonly (readonly [
    string,
    string,
    (client: HttpLegacyContentClient) => Promise<unknown>,
  ])[] = [
    [
      'Writing Task 1 templates',
      'writing-template-task1.200.json',
      (client) => client.fetchWritingTask1Templates(5, 1, REQ_ID),
    ],
    [
      'Writing Task 2 templates',
      'writing-template-task2.200.json',
      (client) => client.fetchWritingTask2Templates(5, 1, REQ_ID),
    ],
    [
      'the Speaking library',
      'speaking-library.200.json',
      (client) => client.fetchSpeakingLibrary(5, 1, REQ_ID),
    ],
    [
      'Listening tests',
      'listening-tests.200.json',
      (client) => client.fetchListeningTests(5, 1, REQ_ID),
    ],
    [
      'Reading tests',
      'reading-tests.200.json',
      (client) => client.fetchReadingTests(5, 1, REQ_ID),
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
    'sends the internal key upstream for %s',
    async (_name, file, call) => {
      const { fetchFn, sentKeys } = keyRecordingFetch(fixture(file));

      await call(new HttpLegacyContentClient(BASE_URL, fetchFn, INTERNAL_KEY));

      expect(sentKeys).toEqual([INTERNAL_KEY]);
    },
  );

  it.each(routes)(
    'sends no internal key for %s when none is provisioned',
    async (_name, file, call) => {
      const { fetchFn, sentKeys } = keyRecordingFetch(fixture(file));

      await call(new HttpLegacyContentClient(BASE_URL, fetchFn));

      expect(sentKeys).toEqual([null]);
    },
  );

  it('keeps the internal key out of the error an upstream rejection raises', async () => {
    const fetchFn: typeof undiciFetch = async () =>
      new Response('{"title":"Unauthorized"}', { status: 401 });
    const client = new HttpLegacyContentClient(BASE_URL, fetchFn, INTERNAL_KEY);

    const error: unknown = await client
      .fetchReadingTests(5, 1, REQ_ID)
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'AI_SERVICE_ERROR',
      downstreamStatus: 401,
    });
    expect(inspect(error, { depth: null })).not.toContain(INTERNAL_KEY);
  });
});
