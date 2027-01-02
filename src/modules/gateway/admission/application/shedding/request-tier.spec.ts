import { operationEntries } from '@/catalog/operations/operation-id';
import { PUBLIC_ROUTE_TIERS } from '@/catalog/operations/request-tiers';
import { publicRouteEntries } from '@/catalog/public-routes';
import { compatibleRoutePaths } from '@/catalog/route-compatibility';
import {
  clampSheddingLevel,
  requestTierOf,
  shedsAtLevel,
} from './request-tier';

describe('requestTierOf', () => {
  it('ranks every dispatch operation best-effort', () => {
    for (const [, operation] of operationEntries()) {
      expect(requestTierOf(operation.method, operation.path)).toBe(
        'best-effort',
      );
    }
  });

  it('keeps authentication and organization control-plane routes critical', () => {
    expect(requestTierOf('POST', '/v1/auth/login')).toBe('critical');
    expect(requestTierOf('POST', '/v1/auth/refresh')).toBe('critical');
    expect(requestTierOf('POST', '/v1/sandbox/assertions')).toBe('critical');
  });

  it('ranks the rest of the public routes standard', () => {
    expect(requestTierOf('GET', '/v1/ielts/speaking/questions')).toBe(
      'standard',
    );
    expect(requestTierOf('POST', '/v1/me/avatar/uploads')).toBe('standard');
  });

  it('matches path parameters, not a prefix of them', () => {
    expect(
      requestTierOf('GET', '/v1/organizations/org_123/members?limit=10'),
    ).toBe('critical');
    expect(
      requestTierOf('GET', '/v1/organizations/org_123/members/extra'),
    ).toBe('critical');
  });

  it('treats an unknown path as critical so its 404 still reaches the caller', () => {
    expect(requestTierOf('GET', '/v1/not-a-route')).toBe('critical');
  });

  it('never sheds infrastructure paths', () => {
    expect(requestTierOf('GET', '/health')).toBe('critical');
    expect(requestTierOf('GET', '/metrics')).toBe('critical');
  });

  it('gives an implicit HEAD the tier of the GET it runs, except refused metered GETs', () => {
    expect(requestTierOf('HEAD', '/v1/ielts/speaking/questions')).toBe(
      'standard',
    );
    expect(requestTierOf('HEAD', '/v2/ielts/speaking/grading-jobs/job_1')).toBe(
      'standard',
    );
    expect(requestTierOf('HEAD', '/v1/auth/login')).toBe('critical');
    expect(requestTierOf('GET', '/v2/ielts/writing/progress-insights')).toBe(
      'best-effort',
    );
    expect(requestTierOf('HEAD', '/v2/ielts/writing/progress-insights')).toBe(
      'critical',
    );
  });

  it('covers every public route exactly once', () => {
    for (const [routeId, route] of publicRouteEntries()) {
      // Compares the lookup result with the table, so a template that fails to
      // compile or an exact route shadowed by another one shows up here.
      for (const path of compatibleRoutePaths(routeId)) {
        expect(requestTierOf(route.method, path)).toBe(
          PUBLIC_ROUTE_TIERS[routeId],
        );
      }
    }
  });
});

describe('shedsAtLevel', () => {
  it('sheds only the tier that calls an AI Service (ADR-0279)', () => {
    expect(shedsAtLevel('best-effort', 0)).toBe(false);
    expect(shedsAtLevel('best-effort', 1)).toBe(true);
    expect(shedsAtLevel('standard', 1)).toBe(false);
    expect(shedsAtLevel('critical', 1)).toBe(false);
    // A peer on the previous release can still publish level 2.
    expect(shedsAtLevel('standard', 2)).toBe(false);
    expect(shedsAtLevel('best-effort', 9)).toBe(true);
  });

  it('clamps a level read from Redis or a peer', () => {
    expect(clampSheddingLevel(-1)).toBe(0);
    expect(clampSheddingLevel(1.7)).toBe(1);
    expect(clampSheddingLevel(99)).toBe(1);
    expect(clampSheddingLevel(Number.NaN)).toBe(0);
  });
});
