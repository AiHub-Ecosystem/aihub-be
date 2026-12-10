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

  it('shares one Organization budget across routes and API keys without affecting another Organization', async () => {
    for (let index = 0; index < 120; index += 1) {
      const route = ROUTES[index % ROUTES.length];
      if (route === undefined) throw new Error('Expected a content route');
      expect(
        (
          await harness.production.request(
            route,
            index % 2 ? KEYS.writing : KEYS.speaking,
          )
        ).statusCode,
      ).toBe(200);
    }
    const blocked = await harness.production.request(ROUTES[4], KEYS.writing);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect(blocked.headers['retry-after']).toBe('60');
    for (const route of ROUTES.slice(-2)) {
      expect(
        (await harness.production.request(route, KEYS.writing)).statusCode,
      ).toBe(429);
    }
    expect(
      (await harness.production.request(ROUTES[4], KEYS.otherOrganization))
        .statusCode,
    ).toBe(200);
  });

  it('opens no metering evidence or usage record with zero quota on successful or refused content requests', async () => {
    for (const route of ROUTES) {
      expect(
        (await harness.production.request(route, KEYS.writing)).statusCode,
      ).toBe(200);
      expect(
        (await harness.production.request(route, KEYS.noScope)).statusCode,
      ).toBe(403);
    }
    expect(harness.production.state.evidence).toEqual(
      Array.from({ length: ROUTES.length * 2 }, () => undefined),
    );
    expect(harness.production.state.usage).toEqual([]);
  });
});
