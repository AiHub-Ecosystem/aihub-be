import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Headers, Response, type fetch as undiciFetch } from 'undici/index.js';

import { isRecord } from '@/common/is-record';
import { HttpLegacyContentClient } from './http-legacy-content.client';

const BASE_URL = 'https://backend.example.invalid';
const REQ_ID = 'req_01J00000000000000000000000';

function fixture(filename: string): string {
  return readFileSync(
    join(process.cwd(), 'test/fixtures/legacy-backend', filename),
    'utf8',
  );
}

describe('HttpLegacyContentClient test details', () => {
  it('fetches Reading with embedded passages and preserves their HTML and footnotes', async () => {
    const calls: string[] = [];
    const fetchFn: typeof undiciFetch = async (input, init) => {
      calls.push(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      expect(new Headers(init?.headers).get('x-internal-key')).toBe('test-key');
      return new Response(fixture('reading-test-detail.200.json'));
    };

    const result = await new HttpLegacyContentClient(
      BASE_URL,
      fetchFn,
      'test-key',
    ).fetchReadingTest(32, REQ_ID);

    expect(calls).toEqual([
      `${BASE_URL}/v1/reading/tests/32?includePassages=true`,
    ]);
    expect(result.data.test).toMatchObject({ id: 32, test_type: 'reading' });
    expect(result.meta.request_id).toBe(REQ_ID);
    expect(result.data.test.parts[0]?.passage?.paragraphs[0]).toMatchObject({
      id: 'p1',
      html: '<p>Sample html.</p>',
      sentences: [{ index: 0, text: 'Sample text' }],
    });
    expect(result.data.test.parts[1]?.passage?.footnotes).toEqual([
      'Sample footnotes',
    ]);
    expect(result.data.test.parts[1]?.question_groups[1]?.content).toContain(
      '{{q_30}}',
    );
    expect(JSON.stringify(result)).not.toMatch(
      /"(passage_id|user_attempt_count)"/,
    );
    expect(result.data.test.parts[0]?.passage).not.toHaveProperty(
      'thumbnail_url',
    );
  });

  it('fetches a full Listening test with its internal key and audio array', async () => {
    const calls: { url: string; internalKey: string | null }[] = [];
    const fetchFn: typeof undiciFetch = async (input, init) => {
      calls.push({
        url:
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        internalKey: new Headers(init?.headers).get('x-internal-key'),
      });
      return new Response(fixture('listening-test-detail.200.json'));
    };
    const client = new HttpLegacyContentClient(BASE_URL, fetchFn, 'test-key');

    const result = await client.fetchListeningTest(4, REQ_ID);

    expect(calls).toEqual([
      { url: `${BASE_URL}/v1/listening/tests/4`, internalKey: 'test-key' },
    ]);
    expect(result.meta.request_id).toBe(REQ_ID);
    expect(result.data.test).toMatchObject({ id: 4, test_type: 'full' });
    expect(result.data.test.audios).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'la_cam16_t4_s1', duration_ms: 438400 }),
        expect.objectContaining({ id: 'la_cam16_t4_s2' }),
      ]),
    );
    for (const part of result.data.test.parts) {
      expect(result.data.test.audios.map((audio) => audio.id)).toContain(
        part.audio_id,
      );
    }
    expect(result.data.test.parts[0]?.question_groups[0]).toMatchObject({
      instruction: '<p>Sample instruction.</p>',
      constraint: { max_words: 1, allow_numbers: true },
    });
    expect(result.data.test.parts[0]?.question_groups[0]?.content).toContain(
      '{{q_1}}',
    );
    expect(result.data.test).not.toHaveProperty('test_ref');
    expect(result.data.test).not.toHaveProperty('user_attempt_count');
  });

  const skills = [
    [
      'Listening',
      'listening',
      4,
      (client: HttpLegacyContentClient) => client.fetchListeningTest(4, REQ_ID),
    ],
    [
      'Reading',
      'reading',
      32,
      (client: HttpLegacyContentClient) => client.fetchReadingTest(32, REQ_ID),
    ],
  ] as const;

  it.each(skills)(
    'drops unknown fields at every level of %s detail',
    async (_name, skill, _id, call) => {
      const raw: unknown = JSON.parse(fixture(`${skill}-test-detail.200.json`));
      const inject = (value: unknown): void => {
        if (Array.isArray(value)) {
          value.forEach(inject);
        } else if (value !== null && typeof value === 'object') {
          Object.values(value).forEach(inject);
          Object.assign(value, {
            answer: 'secret-answer',
            transcripts: 'secret-transcript',
          });
        }
      };
      inject(raw);
      // The audio dictionary's values must remain audio objects, so inject inside entries only.
      if (isRecord(raw) && isRecord(raw['audios'])) {
        delete raw['audios']['answer'];
        delete raw['audios']['transcripts'];
      }
      const client = new HttpLegacyContentClient(
        BASE_URL,
        async () => new Response(JSON.stringify(raw)),
      );
      const result = await call(client);
      expect(JSON.stringify(result)).not.toMatch(
        /secret-answer|secret-transcript|"answer"|"transcripts"/,
      );
    },
  );

  it.each(skills)(
    'maps an upstream 404 to NOT_FOUND for %s detail',
    async (_name, _skill, _id, call) => {
      const client = new HttpLegacyContentClient(
        BASE_URL,
        async () =>
          new Response(fixture('listening-test-detail.404.json'), {
            status: 404,
          }),
      );
      await expect(call(client)).rejects.toMatchObject({
        code: 'NOT_FOUND',
        httpStatus: 404,
        retryable: false,
      });
    },
  );

  it.each(skills)(
    'rejects a mismatched id or test_type for %s detail',
    async (_name, skill, id, call) => {
      for (const mismatch of [{ id: id + 1 }, { test_type: 'section' }]) {
        const raw: unknown = JSON.parse(
          fixture(`${skill}-test-detail.200.json`),
        );
        if (!isRecord(raw)) throw new Error('Expected fixture object');
        const client = new HttpLegacyContentClient(
          BASE_URL,
          async () => new Response(JSON.stringify({ ...raw, ...mismatch })),
        );
        await expect(call(client)).rejects.toMatchObject({
          code: 'AI_SERVICE_CONTRACT_VIOLATION',
          httpStatus: 502,
          retryable: false,
        });
      }
    },
  );

  it('accepts a Reading part without a stored passage and optional test metadata', async () => {
    const raw: unknown = JSON.parse(fixture('reading-test-detail.200.json'));
    if (
      !isRecord(raw) ||
      !Array.isArray(raw['parts']) ||
      !isRecord(raw['parts'][0])
    )
      throw new Error('Expected Reading parts');
    delete raw['parts'][0]['passage'];
    delete raw['thumbnail_url'];
    const result = await new HttpLegacyContentClient(
      BASE_URL,
      async () => new Response(JSON.stringify(raw)),
    ).fetchReadingTest(32, REQ_ID);
    expect(result.data.test.parts[0]).not.toHaveProperty('passage');
    expect(result.data.test).not.toHaveProperty('thumbnail_url');
    expect(result.data.test).not.toHaveProperty('topic');
  });

  it('rejects a Listening part whose audio_id is absent from audios', async () => {
    const raw: unknown = JSON.parse(fixture('listening-test-detail.200.json'));
    if (
      !isRecord(raw) ||
      !Array.isArray(raw['parts']) ||
      !isRecord(raw['parts'][0])
    )
      throw new Error('Expected Listening parts');
    raw['parts'][0]['audio_id'] = 'missing-audio';
    await expect(
      new HttpLegacyContentClient(
        BASE_URL,
        async () => new Response(JSON.stringify(raw)),
      ).fetchListeningTest(4, REQ_ID),
    ).rejects.toMatchObject({ code: 'AI_SERVICE_CONTRACT_VIOLATION' });
  });

  it.each(skills)(
    'preserves other upstream failure mappings for %s detail',
    async (_name, _skill, _id, call) => {
      for (const [status, code] of [
        [401, 'AI_SERVICE_ERROR'],
        [429, 'AI_SERVICE_ERROR'],
        [500, 'AI_SERVICE_UNAVAILABLE'],
        [503, 'AI_SERVICE_UNAVAILABLE'],
      ] as const) {
        await expect(
          call(
            new HttpLegacyContentClient(
              BASE_URL,
              async () => new Response('{}', { status }),
            ),
          ),
        ).rejects.toMatchObject({ code, downstreamStatus: status });
      }
      for (const [error, code] of [
        [new DOMException('timeout', 'TimeoutError'), 'AI_SERVICE_TIMEOUT'],
        [new Error('connection refused'), 'AI_SERVICE_UNAVAILABLE'],
      ] as const) {
        await expect(
          call(
            new HttpLegacyContentClient(BASE_URL, async () => {
              throw error;
            }),
          ),
        ).rejects.toMatchObject({ code, retryable: true });
      }
      for (const body of ['<html>invalid JSON</html>', '{}', 'null']) {
        await expect(
          call(
            new HttpLegacyContentClient(
              BASE_URL,
              async () => new Response(body),
            ),
          ),
        ).rejects.toMatchObject({
          code: 'AI_SERVICE_CONTRACT_VIOLATION',
          retryable: false,
        });
      }
    },
  );
});
