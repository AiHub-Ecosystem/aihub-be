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
import { isRecord } from '@/common/is-record';
import { generateRequestId } from '@/common/request-context/request-id';
import { CONTENT_RATE_LIMITER } from '@/modules/content-proxy/application/content-rate-limiter.port';
import { FETCH_LEGACY_CONTENT_PORT } from '@/modules/content-proxy/application/legacy-content.port';
import { ContentProxyController } from '@/modules/content-proxy/presentation/content-proxy.controller';
import { ContentRateLimitGuard } from '@/modules/content-proxy/presentation/content-rate-limit.guard';
import { PracticeContentApiKeyGuard } from '@/modules/identity/public/practice-content-api-key-guard';
import { HttpExceptionFilter } from '@/modules/metering/public/http-exception-filter';
import { getMeteringEvidence } from '@/modules/metering/public/metering-evidence';
import type { MeteringFinalizeInput } from '@/modules/metering/usage-recording/application/ports/metering-finalizer.port';
import { RUNTIME_PRESENTATION_CONFIGURATION } from '@/modules/secrets/application/runtime-connection-configuration.port';
import {
  API_KEY_AUTHENTICATOR,
  ApiKeyAuthenticator,
  type ApiKeyRecord,
  hashApiKey,
} from '../../../../test/support/gateway/cross-module-identity';
import { HttpLegacyContentClient } from './http-legacy-content.client';
import { RedisContentRateLimiter } from './redis-content-rate-limiter';

const TRUSTED_PROXY = '172.16.7.1';
const ORG_A = 'org_content_a';
const ORG_B = 'org_content_b';
const TRIAL_ORG = 'org_trial';
const KEYS = {
  writing: `aihub_prod_${'A'.repeat(43)}`,
  speaking: `aihub_prod_${'B'.repeat(43)}`,
  exercise: `aihub_prod_${'C'.repeat(43)}`,
  practice: `aihub_prod_${'D'.repeat(43)}`,
  otherOrganization: `aihub_prod_${'E'.repeat(43)}`,
  noScope: `aihub_prod_${'F'.repeat(43)}`,
  sandbox: `aihub_sandbox_${'G'.repeat(43)}`,
  trial: `aihub_sandbox_${'H'.repeat(43)}`,
} as const;
const ROUTES = [
  '/v2/ielts/writing/task1/templates',
  '/v2/ielts/writing/task2/templates',
  '/v2/ielts/speaking/library',
  '/v2/ielts/listening/tests',
  '/v2/ielts/reading/tests',
  '/v2/ielts/listening/tests/4',
  '/v2/ielts/reading/tests/32',
] as const;

const baseRecord: ApiKeyRecord = {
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
const recordEntries: readonly (readonly [string, ApiKeyRecord])[] = [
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
const records = new Map(
  recordEntries.map(([key, record]) => [hashApiKey(key), record]),
);

const fixtures = new Map(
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

async function createApp(scope: 'production' | 'sandbox') {
  const state = {
    consumed: [] as string[],
    evidence: [] as unknown[],
    usage: [] as MeteringFinalizeInput[],
    upstreamCalls: 0,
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
        provide: RUNTIME_PRESENTATION_CONFIGURATION,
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
        ),
      },
    ],
  }).compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      ...createAppFastifyProxyOptions(TRUSTED_PROXY),
      genReqId: generateRequestId,
    }),
  );
  app.useGlobalFilters(
    new HttpExceptionFilter({
      async finalize(input) {
        state.usage.push(input);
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
      state.consumed.length = 0;
      state.evidence.length = 0;
      state.usage.length = 0;
      state.upstreamCalls = 0;
      state.lookupBudgetCalls = 0;
      state.sandboxLookupCalls = 0;
      limiter = new RedisContentRateLimiter('', () => 1_000);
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

describe('Practice Content authentication HTTP behavior', () => {
  let production: Awaited<ReturnType<typeof createApp>>;
  let sandbox: Awaited<ReturnType<typeof createApp>>;
  beforeAll(async () => {
    production = await createApp('production');
    sandbox = await createApp('sandbox');
  });
  afterAll(async () => {
    await production.app.close();
    await sandbox.app.close();
  });
  beforeEach(() => {
    production.reset();
    sandbox.reset();
  });

  it.each(ROUTES)(
    '%s requires a caller API key before spending any budget',
    async (route) => {
      const response = await production.request(route);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({
        error: { code: 'UNAUTHORIZED' },
      });
      expect(production.state.consumed).toEqual([]);
      expect(production.state.upstreamCalls).toBe(0);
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
        const response = await production.request(route, key);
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
        expect(production.state.lookupBudgetCalls).toBe(0);
      }
    },
  );

  it.each(ROUTES)('%s refuses a key with no accepted scope', async (route) => {
    const response = await production.request(route, KEYS.noScope);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(production.state.consumed).toEqual([]);
  });

  it.each(ROUTES)(
    '%s refuses keys from the other environment',
    async (route) => {
      for (const response of [
        await production.request(route, KEYS.sandbox),
        await sandbox.request(route, KEYS.writing),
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
      expect((await sandbox.request(route, KEYS.trial)).statusCode).toBe(200);
      expect(sandbox.state.lookupBudgetCalls).toBe(0);
      expect(sandbox.state.sandboxLookupCalls).toBe(0);
      expect(sandbox.state.evidence).toEqual([undefined]);
      expect(sandbox.state.usage).toEqual([]);
    },
  );

  it('shares one Organization budget across routes and API keys without affecting another Organization', async () => {
    for (let index = 0; index < 120; index += 1) {
      const route = ROUTES[index % ROUTES.length];
      if (route === undefined) throw new Error('Expected a content route');
      expect(
        (
          await production.request(
            route,
            index % 2 ? KEYS.writing : KEYS.speaking,
          )
        ).statusCode,
      ).toBe(200);
    }
    const blocked = await production.request(ROUTES[4], KEYS.writing);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect(blocked.headers['retry-after']).toBe('60');
    for (const route of ROUTES.slice(-2)) {
      expect((await production.request(route, KEYS.writing)).statusCode).toBe(
        429,
      );
    }
    expect(
      (await production.request(ROUTES[4], KEYS.otherOrganization)).statusCode,
    ).toBe(200);
  });

  it('opens no metering evidence or usage record with zero quota on successful or refused content requests', async () => {
    for (const route of ROUTES) {
      expect((await production.request(route, KEYS.writing)).statusCode).toBe(
        200,
      );
      expect((await production.request(route, KEYS.noScope)).statusCode).toBe(
        403,
      );
    }
    expect(production.state.evidence).toEqual(
      Array.from({ length: ROUTES.length * 2 }, () => undefined),
    );
    expect(production.state.usage).toEqual([]);
  });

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
        const response = await production.request(
          `/v2/ielts/${skill}/tests/${id}`,
          KEYS.writing,
        );
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({
          error: { code: 'INVALID_REQUEST' },
        });
      }
      expect(production.state.upstreamCalls).toBe(0);
    },
  );

  it.each(['listening', 'reading'])(
    'accepts the maximum %s id and envelopes an upstream 404',
    async (skill) => {
      const response = await production.request(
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
      expect(production.state.upstreamCalls).toBe(1);
    },
  );

  it.each([
    ['listening', 5],
    ['reading', 33],
  ])(
    'envelopes a mismatched %s detail as a contract violation',
    async (skill, id) => {
      const response = await production.request(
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
