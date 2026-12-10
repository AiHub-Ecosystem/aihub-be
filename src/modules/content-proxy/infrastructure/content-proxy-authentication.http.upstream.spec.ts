import {
  ContentProxyAuthHarness,
  KEYS,
} from '../../../../test/support/content-proxy/content-proxy-authentication.http.spec-support';

describe('Practice Content authentication HTTP behavior', () => {
  const harness = new ContentProxyAuthHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());

  it.each(['listening', 'reading'])(
    'rejects invalid %s detail ids without an upstream call',
    async (skill) => {
      for (const id of [
        '0',
        '-1',
        '+1',
        '01',
        '1.5',
        'abc',
        '2147483648',
        '99999999999',
        '1%0A',
        '1%0D',
      ]) {
        const response = await harness.production.request(
          `/v2/ielts/${skill}/tests/${id}`,
          KEYS.writing,
        );
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          error: { code: 'INVALID_REQUEST' },
        });
      }
      expect(harness.production.state.upstreamCalls).toBe(0);
    },
  );

  it.each(['listening', 'reading'])(
    'accepts the maximum %s id and envelopes an upstream 404',
    async (skill) => {
      const response = await harness.production.request(
        `/v2/ielts/${skill}/tests/2147483647`,
        KEYS.writing,
      );
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({
        error: { code: 'NOT_FOUND', retryable: false },
      });
      expect(
        response.json<{ error: { request_id: string } }>().error.request_id,
      ).toMatch(/^req_/);
      expect(harness.production.state.upstreamCalls).toBe(1);
    },
  );

  it.each([
    ['listening', 5],
    ['reading', 33],
  ])(
    'envelopes a mismatched %s detail as a contract violation',
    async (skill, id) => {
      const response = await harness.production.request(
        `/v2/ielts/${skill}/tests/${id}`,
        KEYS.writing,
      );
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        error: { code: 'AI_SERVICE_CONTRACT_VIOLATION', retryable: false },
      });
    },
  );
});
