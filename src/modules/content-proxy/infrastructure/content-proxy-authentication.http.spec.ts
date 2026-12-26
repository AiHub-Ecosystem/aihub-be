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

  const LIST_ROUTES = ROUTES.slice(0, 5);
  const DETAIL_ROUTES = ROUTES.slice(5);
  const PERMITTED_KEYS = [
    KEYS.writing,
    KEYS.speaking,
    KEYS.exercise,
    KEYS.practice,
  ] as const;
  const FORBIDDEN_FIELDS =
    /"(type_id|source_id|book_id|test_id|original_id|card_id|test_ref|section_number|passage_id|userId|userName|attemptCount)"/;

  it.each(LIST_ROUTES)(
    '%s accepts every permitted scope, returns one item with next_cursor null, and removes only the listed fields',
    async (route) => {
      for (const key of PERMITTED_KEYS) {
        const response = await harness.production.request(route, key);
        expect(response.statusCode).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        const body: unknown = response.json();
        if (!isRecord(body) || !isRecord(body['data']))
          throw new Error('Expected content envelope');
        const data = body['data'];
        const items = Object.values(data).find(Array.isArray);
        expect(items).toHaveLength(1);
        expect(data['next_cursor']).toBeNull();
        expect(response.body).not.toMatch(FORBIDDEN_FIELDS);
        expect(harness.production.state.lookupBudgetCalls).toBe(0);
      }
    },
  );

  it.each(DETAIL_ROUTES)(
    '%s accepts every permitted scope and removes only the listed fields',
    async (route) => {
      for (const key of PERMITTED_KEYS) {
        const response = await harness.production.request(route, key);
        expect(response.statusCode).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        const body: unknown = response.json();
        if (
          !isRecord(body) ||
          !isRecord(body['data']) ||
          !isRecord(body['data']['test'])
        )
          throw new Error('Expected detail envelope');
        const parts = body['data']['test']['parts'];
        expect(Array.isArray(parts)).toBe(true);
        expect((parts as unknown[]).length).toBeGreaterThan(0);
        expect(response.body).not.toMatch(FORBIDDEN_FIELDS);
        expect(harness.production.state.lookupBudgetCalls).toBe(0);
      }
    },
  );

  it.each(LIST_ROUTES)(
    '%s accepts and ignores limit and cursor while rejecting malformed queries',
    async (route) => {
      const accepted = await harness.production.request(
        `${route}?limit=500&cursor=anything-non-empty`,
        KEYS.writing,
      );
      expect(accepted.statusCode).toBe(200);
      const body = accepted.json<{ data: Record<string, unknown> }>();
      const items = Object.values(body.data).find(Array.isArray);
      expect(items).toHaveLength(1);
      expect(body.data['next_cursor']).toBeNull();

      harness.production.reset();
      for (const query of ['limit=abc', 'limit=0', 'cursor=', 'extra=1']) {
        const refused = await harness.production.request(
          `${route}?${query}`,
          KEYS.writing,
        );
        expect(refused.statusCode).toBe(400);
        expect(refused.json()).toMatchObject({
          error: { code: 'INVALID_REQUEST' },
        });
      }
      expect(harness.production.state.upstreamCalls).toBe(0);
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
