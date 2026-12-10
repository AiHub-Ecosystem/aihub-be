import { isRecord } from '@/common/is-record';
import {
  ContentProxyAuthHarness,
  KEYS,
  ROUTES,
} from '../../../../test/support/content-proxy/content-proxy-authentication.http.spec-support';

describe('Practice Content authentication HTTP behavior', () => {
  const harness = new ContentProxyAuthHarness();

  beforeAll(() => harness.init());

  afterAll(() => harness.close());

  beforeEach(() => harness.reset());

  it.each(ROUTES)(
    '%s requires a caller API key before spending any budget',
    async (route) => {
      const response = await harness.production.request(route);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({
        error: { code: 'UNAUTHORIZED' },
      });
      expect(harness.production.state.consumed).toEqual([]);
      expect(harness.production.state.upstreamCalls).toBe(0);
    },
  );

  it.each(ROUTES)(
    '%s accepts every permitted scope and removes only the listed fields',
    async (route) => {
      for (const key of [
        KEYS.writing,
        KEYS.speaking,
        KEYS.exercise,
        KEYS.practice,
      ]) {
        const response = await harness.production.request(route, key);
        expect(response.statusCode).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        const body: unknown = response.json();
        if (!isRecord(body) || !isRecord(body['data']))
          throw new Error('Expected content envelope');
        const data = body['data'];
        const items: unknown = isRecord(data['test'])
          ? data['test']['parts']
          : Object.values(data).find(Array.isArray);
        expect(Array.isArray(items) && items.length > 0).toBe(true);
        expect(response.body).not.toMatch(
          /"(type_id|source_id|book_id|test_id|original_id|card_id|test_ref|section_number|passage_id|userId|userName|attemptCount)"/,
        );
        expect(harness.production.state.lookupBudgetCalls).toBe(0);
      }
    },
  );

  it.each(ROUTES)('%s refuses a key with no accepted scope', async (route) => {
    const response = await harness.production.request(route, KEYS.noScope);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(harness.production.state.consumed).toEqual([]);
  });

  it.each(ROUTES)(
    '%s refuses keys from the other environment',
    async (route) => {
      for (const response of [
        await harness.production.request(route, KEYS.sandbox),
        await harness.sandbox.request(route, KEYS.writing),
      ]) {
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({
          error: { code: 'ENVIRONMENT_NOT_ALLOWED' },
        });
      }
    },
  );

  it.each(ROUTES)(
    '%s admits a cached Sandbox trial key without lookup or dispatch allowance',
    async (route) => {
      expect(
        (await harness.sandbox.request(route, KEYS.trial)).statusCode,
      ).toBe(200);
      expect(harness.sandbox.state.lookupBudgetCalls).toBe(0);
      expect(harness.sandbox.state.sandboxLookupCalls).toBe(0);
      expect(harness.sandbox.state.evidence).toEqual([undefined]);
      expect(harness.sandbox.state.usage).toEqual([]);
    },
  );
});
