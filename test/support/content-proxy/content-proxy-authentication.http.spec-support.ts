import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyInstance } from 'fastify';
import { Headers, Response, type fetch as undiciFetch } from 'undici/index.js';

import { createAppFastifyProxyOptions } from '@/app-fastify-proxy-options';
import { registerSecurityHeaders } from '@/common/http/hooks/security-headers.hook';
import { generateRequestId } from '@/common/request-context/request-id';
import { CONTENT_RATE_LIMITER } from '@/modules/content-proxy/application/content-rate-limiter.port';
import { FETCH_LEGACY_CONTENT_PORT } from '@/modules/content-proxy/application/legacy-content.port';
import { HttpLegacyContentClient } from '@/modules/content-proxy/infrastructure/http-legacy-content.client';
import { RedisContentRateLimiter } from '@/modules/content-proxy/infrastructure/redis-content-rate-limiter';
import { ContentProxyController } from '@/modules/content-proxy/presentation/content-proxy.controller';
import { ContentRateLimitGuard } from '@/modules/content-proxy/presentation/content-rate-limit.guard';
import { PracticeContentApiKeyGuard } from '@/modules/identity/public/practice-content-api-key-guard';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import { HttpExceptionFilter } from '@/modules/metering/public/http-exception-filter';
import { getMeteringEvidence } from '@/modules/metering/public/metering-evidence';
import type { MeteringFinalizeInput } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import {
  API_KEY_AUTHENTICATOR,
  ApiKeyAuthenticator,
  type ApiKeyRecord,
  hashApiKey,
} from '../gateway/cross-module-identity';

export const TRUSTED_PROXY = '172.16.7.1';
export const ORG_A = 'org_content_a';
export const ORG_B = 'org_content_b';
export const TRIAL_ORG = 'org_trial';
export const KEYS = {
  writing: `aihub_prod_${'A'.repeat(43)}`,
  speaking: `aihub_prod_${'B'.repeat(43)}`,
  exercise: `aihub_prod_${'C'.repeat(43)}`,
  practice: `aihub_prod_${'D'.repeat(43)}`,
  otherOrganization: `aihub_prod_${'E'.repeat(43)}`,
  noScope: `aihub_prod_${'F'.repeat(43)}`,
  sandbox: `aihub_sandbox_${'G'.repeat(43)}`,
  trial: `aihub_sandbox_${'H'.repeat(43)}`,
} as const;
export const ROUTES = [
  '/v2/ielts/writing/task1/templates',
  '/v2/ielts/writing/task2/templates',
  '/v2/ielts/speaking/library',
  '/v2/ielts/listening/tests',
  '/v2/ielts/reading/tests',
  '/v2/ielts/listening/tests/4',
  '/v2/ielts/reading/tests/32',
] as const;

export const baseRecord: ApiKeyRecord = {
  organizationId: ORG_A,
  apiKeyId: 'ak_content',
  organizationStatus: 'active',
  status: 'active',
  scopes: ['writing.grade'],
  entitlements: ['writing', 'speaking', 'practice'],
  allowedEnvironments: ['production'],
  expiresAt: null,
  rateLimitRpm: 60,
  maxConcurrent: 3,
  monthlyRequestQuota: 0,
  hardStopOnQuota: true,
};
export const recordEntries: readonly (readonly [string, ApiKeyRecord])[] = [
  [KEYS.writing, baseRecord],
  [KEYS.speaking, { ...baseRecord, scopes: ['speaking.grade'] }],
  [KEYS.exercise, { ...baseRecord, scopes: ['writing.exercise'] }],
  [KEYS.practice, { ...baseRecord, scopes: ['practice.read'] }],
  [KEYS.otherOrganization, { ...baseRecord, organizationId: ORG_B }],
  [KEYS.noScope, { ...baseRecord, scopes: ['speaking.exercise'] }],
  [KEYS.sandbox, { ...baseRecord, allowedEnvironments: ['sandbox'] }],
  [
    KEYS.trial,
    {
      ...baseRecord,
      organizationId: TRIAL_ORG,
      allowedEnvironments: ['sandbox'],
      trialUserId: '83802919-2519-44c9-bbd6-bbd66fe59871',
      scopes: ['trial.restricted'],
    },
  ],
];
export const records = new Map(
  recordEntries.map(([key, record]) => [hashApiKey(key), record]),
);

export const fixtures = new Map(
  [
    ['task 1', 'writing-template-task1.200.json'],
    ['task 2', 'writing-template-task2.200.json'],
    ['/api/Speaking/library', 'speaking-library.200.json'],
    ['/v1/listening/tests', 'listening-tests.200.json'],
    ['/v1/reading/tests', 'reading-tests.200.json'],
    ['/v1/listening/tests/4', 'listening-test-detail.200.json'],
    ['/v1/reading/tests/32', 'reading-test-detail.200.json'],
    ['/v1/listening/tests/5', 'listening-test-detail.200.json'],
    ['/v1/reading/tests/33', 'reading-test-detail.200.json'],
  ].map(([key, filename]) => [
    key,
    readFileSync(
      join(process.cwd(), 'test/fixtures/legacy-backend', String(filename)),
      'utf8',
    ),
  ]),
);

export async function createApp(
  scope: 'production' | 'sandbox',
  trustedProxyIp = TRUSTED_PROXY,
) {
  let upstreamResponse:
    | ((signal: AbortSignal) => Response | Promise<Response>)
    | undefined;
  const state = {
    consumed: [] as string[],
    evidence: [] as unknown[],
    usage: [] as MeteringFinalizeInput[],
    upstreamCalls: 0,
    upstreamSignal: undefined as AbortSignal | undefined,
    lookupBudgetCalls: 0,
    sandboxLookupCalls: 0,
  };
  let limiter = new RedisContentRateLimiter('', () => 1_000);
  const authenticator = new ApiKeyAuthenticator(
    {
      findByHash: async (hash) => records.get(hash) ?? null,
      touchLastUsed: async () => undefined,
    },
    {
      get: async (hash) => records.get(hash),
      beginPositiveFill: () => ({
        freshUntil: Date.now() + 60_000,
        invalidationSequence: 0,
      }),
      set: async () => undefined,
      setMiss: async () => undefined,
      delete: async () => undefined,
    },
    {
      get: async () => 0,
      recordFailure: async () => 1,
      async consumeSandboxKeyLookup() {
        state.sandboxLookupCalls += 1;
        return false;
      },
      async consumeUncachedLookup() {
        state.lookupBudgetCalls += 1;
        return { allowed: false, retryAfterMs: 60_000 };
      },
    },
  );
  const fetchFn: typeof undiciFetch = async (input, init) => {
    state.upstreamCalls += 1;
    if (init?.signal !== undefined)
      state.upstreamSignal = init.signal as AbortSignal;
    const url = new URL(
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const headers = new Headers(init?.headers);
    expect(headers.has('x-api-key')).toBe(false);
    expect(headers.get('x-internal-key')).toBe('test-internal-key');
    if (upstreamResponse !== undefined)
      return upstreamResponse(init?.signal as AbortSignal);
    if (url.pathname.startsWith('/v1/reading/tests/')) {
      expect(url.searchParams.get('includePassages')).toBe('true');
    }
    if (url.pathname.endsWith('/2147483647')) {
      return new Response('{"message":"Sample message"}', { status: 404 });
    }
    const fixture = fixtures.get(headers.get('x-task-type') ?? url.pathname);
    if (fixture === undefined)
      throw new Error('Unexpected upstream content route');
    return new Response(fixture);
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [ContentProxyController],
    providers: [
      PracticeContentApiKeyGuard,
      ContentRateLimitGuard,
      { provide: API_KEY_AUTHENTICATOR, useValue: authenticator },
      {
        provide: REQUEST_ENVIRONMENT_CONFIG,
        useValue: {
          NODE_ENV: 'test',
          AIHUB_ALLOW_UNAUTHENTICATED_DEV: false,
          AIHUB_RUNTIME_DATABASE_SCOPE: scope,
          AIHUB_PRODUCTION_HOST: 'api.aihub.test',
          AIHUB_SANDBOX_HOST: 'sandbox.aihub.test',
          AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID: TRIAL_ORG,
          AIHUB_SANDBOX_TRIAL_APPROVED_MONTH: new Date()
            .toISOString()
            .slice(0, 7),
        },
      },
      {
        provide: CONTENT_RATE_LIMITER,
        useValue: {
          async consume(organizationId: string) {
            state.consumed.push(organizationId);
            return limiter.consume(organizationId);
          },
        },
      },
      {
        provide: FETCH_LEGACY_CONTENT_PORT,
        useValue: new HttpLegacyContentClient(
          'https://backend.example.invalid',
          fetchFn,
          'test-internal-key',
          () => 0,
        ),
      },
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      ...createAppFastifyProxyOptions(trustedProxyIp),
      genReqId: generateRequestId,
    }),
  );
  app.useGlobalFilters(
    new HttpExceptionFilter({
      async finalize(input) {
        state.usage.push(input);
        return 'landed';
      },
      async recordUndeliveredResponse() {
        return undefined;
      },
    }),
  );
  const fastify: FastifyInstance = app.getHttpAdapter().getInstance();
  registerSecurityHeaders(fastify);
  fastify.addHook('onSend', async (request, _reply, payload) => {
    state.evidence.push(getMeteringEvidence(request));
    return payload;
  });
  await app.init();
  await fastify.ready();
  return {
    app,
    state,
    reset() {
      upstreamResponse = undefined;
      state.consumed.length = 0;
      state.evidence.length = 0;
      state.usage.length = 0;
      state.upstreamCalls = 0;
      state.upstreamSignal = undefined;
      state.lookupBudgetCalls = 0;
      state.sandboxLookupCalls = 0;
      limiter = new RedisContentRateLimiter('', () => 1_000);
    },
    setUpstreamResponse(
      response: (signal: AbortSignal) => Response | Promise<Response>,
    ) {
      upstreamResponse = response;
    },
    request(route: string, apiKey?: string) {
      return app.inject({
        method: 'GET',
        url: route,
        remoteAddress: TRUSTED_PROXY,
        headers: {
          host:
            scope === 'production' ? 'api.aihub.test' : 'sandbox.aihub.test',
          ...(apiKey === undefined ? {} : { 'x-api-key': apiKey }),
        },
      });
    },
  };
}

export class ContentProxyAuthHarness {
  production!: Awaited<ReturnType<typeof createApp>>;
  sandbox!: Awaited<ReturnType<typeof createApp>>;

  async init(trustedProxyIp = TRUSTED_PROXY): Promise<void> {
    this.production = await createApp('production', trustedProxyIp);
    this.sandbox = await createApp('sandbox', trustedProxyIp);
  }

  async close(): Promise<void> {
    await this.production.app.close();
    await this.sandbox.app.close();
  }

  reset(): void {
    this.production.reset();
    this.sandbox.reset();
  }
}
