import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';

import { getMetrics } from '@/common/observability/metrics/metrics';
import type { RateLimiterPort } from '@/modules/gateway/admission/application/rate-limiter.port';
import { RateLimitGuard, SANDBOX_EMBED_RATE_LIMIT } from './rate-limit.guard';

const authenticated = {
  organizationId: 'org_acme',
  apiKeyId: 'ak_backend',
  environment: 'production',
  scopes: ['writing.grade'],
  rateLimitRpm: 600,
  maxConcurrent: 20,
  monthlyRequestQuota: 5,
  hardStopOnQuota: false,
  allowedEnvironments: ['production'],
} as const;

const standing = { limit: 600, remaining: 41, resetInMs: 12_001 };

function contextFor(headers = new Map<string, string>()): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ aihubAuth: authenticated }),
      getResponse: () => ({
        header: (name: string, value: string) => headers.set(name, value),
      }),
    }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
}

/** The guard reads its bound from Nest metadata; these stubs pin both paths. */
function reflectorFor(embedBound: boolean): Reflector {
  return {
    getAllAndOverride: () => (embedBound ? true : undefined),
  } as unknown as Reflector;
}

async function rejectedCount(reason: string): Promise<number> {
  const line = (await getMetrics())
    .split('\n')
    .find((sample) =>
      sample.startsWith(`aihub_rejected_total{reason="${reason}"} `),
    );
  return Number(line?.split(' ').at(-1) ?? 0);
}

describe('RateLimitGuard', () => {
  it('limits a route outside the graded chain by the key limit', async () => {
    const consume = jest.fn<
      ReturnType<RateLimiterPort['consume']>,
      Parameters<RateLimiterPort['consume']>
    >(async () => ({ allowed: true }));
    const guard = new RateLimitGuard({ consume }, reflectorFor(false));

    await expect(guard.canActivate(contextFor())).resolves.toBe(true);

    expect(consume).toHaveBeenCalledWith({
      organizationId: authenticated.organizationId,
      apiKeyId: authenticated.apiKeyId,
      rateLimitRpm: authenticated.rateLimitRpm,
    });
  });

  it('keeps the Sandbox per-key cap separate from the Organization allowance', async () => {
    const sandbox = {
      ...authenticated,
      environment: 'sandbox',
      sandboxRateLimitRpm: 5,
    } as const;
    const consume = jest.fn<
      ReturnType<RateLimiterPort['consume']>,
      Parameters<RateLimiterPort['consume']>
    >(async () => ({ allowed: true }));
    const guard = new RateLimitGuard({ consume }, reflectorFor(false));
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ aihubAuth: sandbox }),
        getResponse: () => ({ header: jest.fn() }),
      }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(consume).toHaveBeenCalledWith({
      organizationId: sandbox.organizationId,
      apiKeyId: sandbox.apiKeyId,
      rateLimitRpm: sandbox.rateLimitRpm,
      sandboxRateLimitRpm: 5,
    });
  });

  it('spends the Sandbox embed bound instead of the per-key cap on a declared route', async () => {
    const sandbox = {
      ...authenticated,
      environment: 'sandbox',
      sandboxRateLimitRpm: 5,
    } as const;
    const consume = jest.fn<
      ReturnType<RateLimiterPort['consume']>,
      Parameters<RateLimiterPort['consume']>
    >(async () => ({ allowed: true }));
    const guard = new RateLimitGuard({ consume }, reflectorFor(true));
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ aihubAuth: sandbox }),
        getResponse: () => ({ header: jest.fn() }),
      }),
      getHandler: () => ({}),
      getClass: () => ({ [SANDBOX_EMBED_RATE_LIMIT]: true }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(consume).toHaveBeenCalledWith({
      organizationId: sandbox.organizationId,
      apiKeyId: sandbox.apiKeyId,
      rateLimitRpm: sandbox.rateLimitRpm,
      sandboxEmbedRateLimitRpm: 120,
    });
  });

  it('reports the Organization standing in the RateLimit fields', async () => {
    const headers = new Map<string, string>();
    const guard = new RateLimitGuard(
      {
        consume: async () => ({ allowed: true, standing }),
      },
      reflectorFor(false),
    );

    await guard.canActivate(contextFor(headers));

    expect(Object.fromEntries(headers)).toEqual({
      'RateLimit-Policy': '"organization";q=600;w=60',
      RateLimit: '"organization";r=41;t=13',
    });
  });

  it('reports the standing on a 429 too, next to the retry hint', async () => {
    const before = await rejectedCount('rate_limit');
    const headers = new Map<string, string>();
    const guard = new RateLimitGuard(
      {
        consume: async () => ({
          allowed: false,
          retryAfterMs: 12_500,
          standing: { ...standing, remaining: 0 },
        }),
      },
      reflectorFor(false),
    );

    await expect(guard.canActivate(contextFor(headers))).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterMs: 12_500,
    });
    expect(headers.get('RateLimit')).toBe('"organization";r=0;t=13');
    expect(await rejectedCount('rate_limit')).toBe(before + 1);
  });
});
