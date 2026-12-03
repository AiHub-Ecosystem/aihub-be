import { createHash, createHmac, randomBytes } from 'node:crypto';

import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { LightMyRequestResponse } from 'fastify';
import { exportPKCS8 } from 'jose';
import { ulid } from 'ulid';

import { AppModule } from '@/app.module';
import { AppError } from '@/common/errors/app-error';
import { registerRequestLifecycle } from '@/common/http/hooks/request-lifecycle.hook';
import { registerSecurityHeaders } from '@/common/http/hooks/security-headers.hook';
import { generateRequestId } from '@/common/request-context/request-id';
import { stableOffsetMs } from '@/common/stable-offset';
import {
  type RuntimeConnectionConfiguration,
  appConfig,
} from '@/config/runtime-configuration';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import { verifiedUserAccessToken } from '@/modules/auth/testing/user-access-token-verifier.stub';
import { userAccountStatus } from '@/modules/auth/testing/user-account-status.stub';
import {
  USER_ACCESS_TOKEN_VERIFIER,
  type UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/user-access-token.port';
import { WEB_SESSION_CLIENT_SECRET } from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import { GRADED_ADMISSION } from '@/modules/gateway/application/graded-admission.port';
import {
  RATE_WINDOW_MS,
  rateLimitWindow,
} from '@/modules/gateway/application/rate-limit-window';
import { DownstreamHttpClient } from '@/modules/gateway/infrastructure/dispatch/downstream-http.client';
import {
  REDIS_GATEWAY_CLIENT,
  type RedisGatewayClient,
} from '@/modules/gateway/infrastructure/redis-gateway.client';
import { RedisGradedAdmission } from '@/modules/gateway/infrastructure/redis-graded-admission';
import { generateApiKey } from '@/modules/identity/api-keys/application/organization-api-key-generator';
import { RedisIdentityStore } from '@/modules/identity/shared/infrastructure/redis-identity.store';
import { USER_ASSERTION_REPLAY_MARKER } from '@/modules/identity/user-assertions/application/user-assertion-replay-marker.port';
import {
  DISPATCH_ATTEMPT_RECORD,
  type DispatchAttemptRecordPort,
} from '@/modules/metering/public/dispatch-attempts';
import {
  QUOTA_COUNTER_SEED,
  type QuotaCounterSeedPort,
} from '@/modules/metering/public/quota-counter';
import { RUNTIME_CONNECTION_CONFIGURATION } from '@/modules/secrets/application/runtime-connection-configuration.port';
import { flushOwnedRedisDatabase } from '../../../scripts/checks/db-lane/ownership';
import { fixtureJson } from '../../support/json-fixtures';
import { TcpFaultProxy } from '../../support/tcp-fault-proxy';
import { withWritingErrorPriorityCapture } from '../../support/writing-error-priority-fixture';
import {
  createSandboxTestPool,
  createSandboxTestRedis,
  createTestPool,
  sandboxTestDatabaseUrl,
  sandboxTestRedisUrl,
  testDatabaseUrl,
} from '../shared/database';
import { openFlushedSandboxRedis } from '../shared/flushed-sandbox-redis';
import { waitFor } from '../shared/wait-for';
import {
  createTenantIdentity,
  signUserAssertion,
} from '../tenant-isolation/fixtures';

const ORGANIZATION_ID = 'org_sandbox_customer';
const OTHER_ORGANIZATION_ID = 'org_sandbox_customer_replay_scope';
const DEMO_ORGANIZATION_ID = 'org_sandbox_demo_config_test';
const TRIAL_ORGANIZATION_ID = 'org_sandbox_trial';
const TEST_BFF_SECRET = 'test-customer-web-client-secret';
const TEST_TRIAL_CREDENTIAL = createHmac('sha256', TEST_BFF_SECRET)
  .update('aihub-sandbox-trial-issuance:v1')
  .digest('base64url');
const ASSERTION_ISSUER = 'https://identity.customer.test';
const GRADE_PATH = '/v1/ielts/writing/task1/grade';
const TASK2_PATH = '/v1/ielts/writing/task2/grade';
const TRIAL_TASK2_PATH = '/v2/ielts/writing/task2/grade';
const GRADE_REQUEST_FIXTURE = fixtureJson(
  'ai-writing',
  'grade-task1.request.json',
) as {
  question: string;
  topic: string;
  essay: string;
  url: string;
};
const GRADE_INPUT = {
  question: GRADE_REQUEST_FIXTURE.question,
  chart_type: GRADE_REQUEST_FIXTURE.topic,
  essay: GRADE_REQUEST_FIXTURE.essay,
  image_url: GRADE_REQUEST_FIXTURE.url,
};
const GRADE_RESPONSE: unknown = fixtureJson(
  'ai-writing',
  'grade-task1.response.json',
);
const TASK2_REQUEST_FIXTURE = fixtureJson(
  'ai-writing',
  'grade-task2.request.json',
) as { question: string; topic: string; essay: string };
const TASK2_INPUT = {
  question: TASK2_REQUEST_FIXTURE.question,
  topic: TASK2_REQUEST_FIXTURE.topic,
  essay: TASK2_REQUEST_FIXTURE.essay,
};
const TASK2_RESPONSE: unknown = fixtureJson(
  'ai-writing',
  'grade-task2.response.json',
);
const TRIAL_TASK2_RESPONSE = withWritingErrorPriorityCapture(
  fixtureJson('ai-writing', 'grade-v3-task2.response.json') as Record<
    string,
    unknown
  >,
  2,
);
const SPEAKING_RESPONSE: unknown = fixtureJson(
  'ai-speaking',
  'grading.response.json',
);

function redisQuotaKey(): string {
  const now = new Date();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return `aihub:v1:quota:${ORGANIZATION_ID}:${month}`;
}

let controlPlane: ReturnType<typeof createTestPool>;
let sandbox: ReturnType<typeof createSandboxTestPool>;

/**
 * Metering bounds its insert at 100 ms and answers without it, so the usage
 * row can commit just after the response (#2182).
 */
function usageRecorded(): Promise<boolean> {
  return waitFor(async () => {
    const result = await sandbox.query(
      'SELECT 1 FROM usage_records WHERE organization_id = $1',
      [ORGANIZATION_ID],
    );
    return (result.rowCount ?? 0) > 0;
  }, 5_000);
}
let redis: ReturnType<typeof createSandboxTestRedis>;
let app: NestFastifyApplication;
let controlPlaneApp: NestFastifyApplication;
type MutableAppConfiguration = {
  -readonly [Key in keyof ReturnType<typeof appConfig>]: ReturnType<
    typeof appConfig
  >[Key];
};
type MutableConnectionConfiguration = {
  -readonly [Key in keyof RuntimeConnectionConfiguration]: RuntimeConnectionConfiguration[Key];
};
let appConfiguration: MutableAppConfiguration;
let controlPlaneConfiguration: MutableAppConfiguration;
let appConnectionConfiguration: MutableConnectionConfiguration;
let controlPlaneConnectionConfiguration: MutableConnectionConfiguration;
let apiKey: {
  readonly id: string;
  readonly raw: string;
  readonly hash: string;
};
let apiKeyCreation: LightMyRequestResponse;
let customerIdentity: Awaited<ReturnType<typeof createTenantIdentity>>;
let otherCustomerIdentity: Awaited<ReturnType<typeof createTenantIdentity>>;
let downstreamCalls: number;
let replayProxy: TcpFaultProxy;
let replayRedisUrl: string;
let replayStore: RedisIdentityStore;
let controlPlaneReaderRole: string;
let ownerUserId: string;
let adminUserId: string;
let memberUserId: string;

/**
 * The rate-limit test must not depend on when it runs (#295). The limiter
 * counts in fixed one-minute windows, so six requests that straddle a minute
 * boundary split across two buckets, neither reaches five, and the sixth comes
 * back `200`. This is the instant the gateway computes the window from instead
 * of the wall clock; `undefined` means read the real one.
 */
let rateLimitClock: number | undefined;

/**
 * A time at the end of `keyId`'s *next* window, which no earlier request in
 * this suite has counted against. A key's window starts at its own offset into
 * the minute, not at the top of it (#403), so the instant is derived from the
 * key rather than assumed. Landing on the window's last millisecond also
 * covers the boundary that failed on CI.
 */
function unusedRateLimitWindow(keyId: string): number {
  const current = rateLimitWindow(keyId, Date.now());
  // Window `k` covers real time `[k * W + offset, (k + 1) * W + offset)`, so
  // the last millisecond of window `current.index + 1` is derived from the
  // index rather than from `resetInMs`: adding the remaining time twice lands
  // one window too early on a key whose offset is large.
  const nextWindowEnd =
    (current.index + 2) * RATE_WINDOW_MS +
    stableOffsetMs(keyId, RATE_WINDOW_MS);
  return nextWindowEnd - 1;
}

beforeAll(async () => {
  controlPlane = createTestPool();
  sandbox = createSandboxTestPool();
  redis = await openFlushedSandboxRedis();
  await sandbox.query(
    `TRUNCATE organization_audit_events, organization_identity_configs,
       api_keys, organization_invitations, organization_members,
       auth_identities, user_accounts, idempotency_records, dispatch_attempts,
       usage_records,
       sandbox_dispatch_reservations, organizations CASCADE`,
  );
  await controlPlane.query(
    `TRUNCATE organization_audit_events, organization_identity_configs,
      api_keys, organization_invitations, organization_members,
      auth_identities, user_accounts, organizations CASCADE`,
  );

  controlPlaneReaderRole = `sandbox_reader_${ulid().toLowerCase()}`;
  const controlPlaneReaderPassword = randomBytes(24).toString('hex');
  await controlPlane.query(
    `CREATE ROLE ${controlPlaneReaderRole} LOGIN PASSWORD '${controlPlaneReaderPassword}'`,
  );
  const controlPlaneDatabaseName = new URL(testDatabaseUrl()).pathname.slice(1);
  await controlPlane.query(
    `GRANT CONNECT ON DATABASE "${controlPlaneDatabaseName}" TO ${controlPlaneReaderRole}`,
  );
  await controlPlane.query(
    `GRANT USAGE ON SCHEMA public TO ${controlPlaneReaderRole}`,
  );
  await controlPlane.query(
    `GRANT SELECT (id, status, entitlements, rate_limit_rpm, max_concurrent,
       monthly_request_quota, hard_stop_on_quota, created_by_user_account_id)
     ON organizations TO ${controlPlaneReaderRole}`,
  );
  await controlPlane.query(
    `GRANT SELECT (id, organization_id, key_hash, status, scopes,
       allowed_environments, expires_at, last_used_at, trial_user_id),
       UPDATE (last_used_at) ON api_keys TO ${controlPlaneReaderRole}`,
  );
  await controlPlane.query(
    `GRANT SELECT (organization_id, issuer, jwks_url, public_keys_jwks,
       allowed_algorithms, max_assertion_ttl_seconds, status,
       jwks_cache_version)
     ON organization_identity_configs TO ${controlPlaneReaderRole}`,
  );
  const controlPlaneReaderUrl = new URL(testDatabaseUrl());
  controlPlaneReaderUrl.username = controlPlaneReaderRole;
  controlPlaneReaderUrl.password = controlPlaneReaderPassword;
  customerIdentity = await createTenantIdentity(
    ASSERTION_ISSUER,
    'customer-sandbox-key',
  );

  await controlPlane.query(
    `INSERT INTO organizations
       (id, name, entitlements, rate_limit_rpm, max_concurrent,
        monthly_request_quota, hard_stop_on_quota)
      VALUES ($1, 'Sandbox customer', ARRAY['writing', 'speaking'], 600, 20, 0, true)`,
    [ORGANIZATION_ID],
  );
  await controlPlane.query(
    `INSERT INTO organization_identity_configs
       (organization_id, issuer, jwks_url, public_keys_jwks,
        allowed_algorithms, max_assertion_ttl_seconds, status)
     VALUES ($1, $2, NULL, $3::jsonb, ARRAY['RS256'], 300, 'active')`,
    [
      ORGANIZATION_ID,
      customerIdentity.issuer,
      JSON.stringify(customerIdentity.jwks),
    ],
  );

  for (const role of ['owner', 'admin', 'member'] as const) {
    const id = `usr_${ulid()}`;
    if (role === 'owner') ownerUserId = id;
    if (role === 'admin') adminUserId = id;
    if (role === 'member') memberUserId = id;
    const username = `s-${id.slice(-16).toLowerCase()}`;
    await controlPlane.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', now(), now())`,
      [id, username],
    );
    await controlPlane.query(
      `INSERT INTO organization_members
         (organization_id, user_account_id, role, status)
       VALUES ($1, $2, $3, 'active')`,
      [ORGANIZATION_ID, id, role],
    );
  }

  await controlPlane.query(
    'UPDATE organizations SET created_by_user_account_id = $1 WHERE id = $2',
    [ownerUserId, ORGANIZATION_ID],
  );

  otherCustomerIdentity = await createTenantIdentity(
    'https://identity.customer-replay-scope.test',
    'customer-replay-scope-key',
  );
  await controlPlane.query(
    `INSERT INTO organizations
       (id, name, entitlements, rate_limit_rpm, max_concurrent,
        monthly_request_quota, hard_stop_on_quota)
      VALUES ($1, 'Replay scope customer', ARRAY['writing'], 600, 20, 0, true)`,
    [OTHER_ORGANIZATION_ID],
  );
  await controlPlane.query(
    'UPDATE organizations SET created_by_user_account_id = $1 WHERE id = $2',
    [ownerUserId, OTHER_ORGANIZATION_ID],
  );
  await controlPlane.query(
    `INSERT INTO organization_identity_configs
       (organization_id, issuer, jwks_url, public_keys_jwks,
        allowed_algorithms, max_assertion_ttl_seconds, status)
     VALUES ($1, $2, NULL, $3::jsonb, ARRAY['RS256'], 300, 'active')`,
    [
      OTHER_ORGANIZATION_ID,
      otherCustomerIdentity.issuer,
      JSON.stringify(otherCustomerIdentity.jwks),
    ],
  );
  await controlPlane.query(
    `INSERT INTO organization_members
       (organization_id, user_account_id, role, status)
     VALUES ($1, $2, 'owner', 'active')`,
    [OTHER_ORGANIZATION_ID, ownerUserId],
  );

  await controlPlane.query(
    "INSERT INTO organizations (id, name, entitlements) VALUES ($1, 'Trial', ARRAY['writing'])",
    [TRIAL_ORGANIZATION_ID],
  );

  controlPlaneConfiguration = createAppConfiguration('production');
  controlPlaneConnectionConfiguration = createConnectionConfiguration(
    testDatabaseUrl(),
    testDatabaseUrl(),
    controlPlaneReaderUrl.toString(),
    'production',
  );
  const verifier: UserAccessTokenVerifierPort = {
    verify: async (token) =>
      verifiedUserAccessToken(token.split('.')[0] ?? '', 'test-jti'),
  };
  const userAccounts = userAccountStatus(async (userId) => {
    const result = await controlPlane.query<{ status: 'active' | 'disabled' }>(
      'SELECT status FROM user_accounts WHERE id = $1',
      [userId],
    );
    return result.rows[0]?.status;
  });
  const controlPlaneModule = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(appConfig.KEY)
    .useValue(controlPlaneConfiguration)
    .overrideProvider(RUNTIME_CONNECTION_CONFIGURATION)
    .useValue(controlPlaneConnectionConfiguration)
    .overrideProvider(WEB_SESSION_CLIENT_SECRET)
    .useValue({ resolve: () => TEST_BFF_SECRET })
    .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
    .useValue(verifier)
    .overrideProvider(USER_ACCOUNT_REPOSITORY)
    .useValue(userAccounts)
    .compile();
  controlPlaneApp =
    controlPlaneModule.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
  registerSecurityHeaders(controlPlaneApp.getHttpAdapter().getInstance());
  await controlPlaneApp.init();
  await controlPlaneApp.getHttpAdapter().getInstance().ready();

  apiKeyCreation = await createSandboxKey(ownerUserId);
  if (apiKeyCreation.statusCode !== 201) {
    throw new Error(
      `Sandbox API-key creation returned ${apiKeyCreation.statusCode}`,
    );
  }
  const createdKey = apiKeyCreation.json<{
    data: { id: string; api_key: string };
  }>().data;
  apiKey = {
    id: createdKey.id,
    raw: createdKey.api_key,
    hash: createHash('sha256').update(createdKey.api_key).digest('hex'),
  };

  appConfiguration = createAppConfiguration();
  appConnectionConfiguration = createConnectionConfiguration(
    sandboxTestDatabaseUrl(),
    sandboxTestDatabaseUrl(),
    controlPlaneReaderUrl.toString(),
    'sandbox',
  );
  const sandboxRedisUrl = new URL(sandboxTestRedisUrl());
  replayProxy = new TcpFaultProxy({
    host: '127.0.0.1',
    port: Number(sandboxRedisUrl.port || 6379),
  });
  const replayProxyPort = await replayProxy.listen();
  sandboxRedisUrl.hostname = '127.0.0.1';
  sandboxRedisUrl.port = String(replayProxyPort);
  replayRedisUrl = sandboxRedisUrl.toString();
  replayStore = new RedisIdentityStore(replayRedisUrl);

  downstreamCalls = 0;
  const downstreamStub = {
    async request(request: { readonly path: string }) {
      downstreamCalls += 1;
      return {
        status: 200,
        headers: {},
        body: request.path.includes('/speaking/')
          ? SPEAKING_RESPONSE
          : request.path === '/v3/grading-feedback-task2'
            ? TRIAL_TASK2_RESPONSE
            : request.path.includes('task2')
              ? TASK2_RESPONSE
              : GRADE_RESPONSE,
      };
    },
    // The shedding governor samples this on a timer; a sandbox that never
    // saturates stays at level 0.
    concurrencySnapshot: () => [],
    async close() {},
  } as unknown as DownstreamHttpClient;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(appConfig.KEY)
    .useValue(appConfiguration)
    .overrideProvider(RUNTIME_CONNECTION_CONFIGURATION)
    .useValue(appConnectionConfiguration)
    .overrideProvider(USER_ASSERTION_REPLAY_MARKER)
    .useValue({
      currentTimeSeconds: () => replayStore.currentTimeSeconds(),
      reserve: (input: Parameters<RedisIdentityStore['reserve']>[0]) =>
        replayStore.reserve(input),
    })
    .overrideProvider(DownstreamHttpClient)
    .useValue(downstreamStub)
    // Graded requests are admitted by the pipeline's admission, not by the
    // plain RateLimitGuard, so this is the clock the per-key window is derived
    // from. Everything else stays real: the Redis client, the counter, the Lua
    // script. Only the instant the window is computed from is the test's to
    // decide (#295).
    .overrideProvider(GRADED_ADMISSION)
    .useFactory({
      factory: (
        client: RedisGatewayClient | undefined,
        seeder: QuotaCounterSeedPort | undefined,
      ) =>
        new RedisGradedAdmission(
          client,
          () => rateLimitClock ?? Date.now(),
          undefined,
          undefined,
          seeder,
        ),
      inject: [REDIS_GATEWAY_CLIENT, QUOTA_COUNTER_SEED],
    })
    .compile();
  app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({ genReqId: () => generateRequestId() }),
  );
  const fastify = app.getHttpAdapter().getInstance();
  registerRequestLifecycle(fastify);
  await app.init();
  await fastify.ready();
});

function createAppConfiguration(
  scope: 'production' | 'sandbox' = 'sandbox',
): MutableAppConfiguration {
  return {
    ...appConfig(),
    NODE_ENV: 'test',
    AIHUB_PRODUCTION_HOST: 'api.production.test',
    AIHUB_STAGING_HOST: 'api.staging.test',
    AIHUB_DEVELOPMENT_HOST: 'api.development.test',
    AIHUB_SANDBOX_HOST: 'api.sandbox.test',
    AIHUB_RUNTIME_DATABASE_SCOPE: scope,
    AIHUB_SANDBOX_ORG_IDS: undefined,
    AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID: TRIAL_ORGANIZATION_ID,
    AIHUB_SANDBOX_TRIAL_APPROVED_MONTH: new Date().toISOString().slice(0, 7),
  };
}

function createConnectionConfiguration(
  databaseUrl: string,
  controlPlaneDatabaseUrl: string,
  controlPlaneReadDatabaseUrl: string,
  scope: 'production' | 'sandbox',
): MutableConnectionConfiguration {
  return {
    databaseScope: scope,
    databasePoolerEnabled: false,
    poolConnections: {
      runtime: undefined,
      'control-plane': undefined,
      'control-plane-read': undefined,
      'email-daily-budget': undefined,
    },
    databaseUrl,
    controlPlaneDatabaseUrl,
    controlPlaneReadDatabaseUrl,
    emailDailyBudgetDatabaseUrl: testDatabaseUrl(),
    emailWalDatabaseUrl: testDatabaseUrl(),
    redisUrl: sandboxTestRedisUrl(),
    identityCacheHmacKey: undefined,
    emailSendRateRedisUrl: sandboxTestRedisUrl(),
    sandboxAssertionPrivateKey: undefined,
    sandboxAssertionKeyId: undefined,
  };
}

beforeEach(async () => {
  await replayProxy.setMode('normal');
  downstreamCalls = 0;
  await flushOwnedRedisDatabase(
    redis.duplicate({ db: 0, enableOfflineQueue: true }),
    () => redis.flushdb(),
    'SANDBOX_TEST_REDIS_URL',
  );
  await sandbox.query(
    'TRUNCATE sandbox_dispatch_reservations, idempotency_records, dispatch_attempts, usage_records',
  );
  await controlPlane.query(
    "UPDATE organizations SET status = 'active' WHERE id = $1",
    [ORGANIZATION_ID],
  );
  await controlPlane.query('UPDATE api_keys SET status = $1 WHERE id = $2', [
    'active',
    apiKey.id,
  ]);
});

afterAll(async () => {
  await app?.close();
  await controlPlaneApp?.close();
  await replayStore?.onModuleDestroy();
  await replayProxy?.close();
  await redis?.quit().catch(() => undefined);
  if (controlPlaneReaderRole !== undefined) {
    await controlPlane
      ?.query(`DROP OWNED BY ${controlPlaneReaderRole}`)
      .catch(() => undefined);
    await controlPlane
      ?.query(`DROP ROLE IF EXISTS ${controlPlaneReaderRole}`)
      .catch(() => undefined);
  }
  await controlPlane?.end().catch(() => undefined);
  await sandbox?.end().catch(() => undefined);
});

async function requestGrade(
  path: string,
  payload: Record<string, string>,
  idempotencyKey: string,
  host = 'api.sandbox.test',
  userIdentity?: string,
  apiKeyValue = apiKey.raw,
): Promise<LightMyRequestResponse> {
  const assertion =
    userIdentity ??
    (await signUserAssertion(customerIdentity, new Date(), 'aihub:sandbox'));
  return await app
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: 'POST',
      url: path,
      headers: {
        host,
        'content-type': 'application/json',
        'x-api-key': apiKeyValue,
        'x-user-identity': assertion,
        'idempotency-key': idempotencyKey,
      },
      payload,
    });
}

async function issueTrialGrant(visitorIp: string) {
  const issued = await controlPlaneApp.inject({
    method: 'POST',
    url: '/v1/sandbox/demo/api-keys/trial',
    headers: {
      host: 'api.production.test',
      'x-aihub-client-secret': TEST_TRIAL_CREDENTIAL,
      'x-aihub-visitor-ip': visitorIp,
    },
    payload: {},
  });
  expect(issued.statusCode).toBe(201);
  expect(issued.headers['cache-control']).toBe('no-store');
  const grant = issued.json<{
    data: { api_key: string; user_id: string };
  }>().data;
  return {
    userId: grant.user_id,
    submit: (submission: string, userId = grant.user_id) =>
      requestGrade(
        TRIAL_TASK2_PATH,
        TASK2_INPUT,
        submission,
        'api.sandbox.test',
        userId,
        grant.api_key,
      ),
  };
}

function createSandboxKey(
  userId: string,
  name = 'Sandbox integration',
  scopes: readonly string[] = ['writing.grade'],
  organizationId = ORGANIZATION_ID,
): Promise<LightMyRequestResponse> {
  return controlPlaneApp
    .getHttpAdapter()
    .getInstance()
    .inject({
      method: 'POST',
      url: `/v1/organizations/${organizationId}/api-keys`,
      headers: { authorization: `Bearer ${userId}.test.token` },
      payload: {
        name,
        scopes,
        allowed_environments: ['sandbox'],
      },
    });
}

function grade(
  idempotencyKey: string,
  host = 'api.sandbox.test',
  userIdentity?: string,
  apiKeyValue = apiKey.raw,
): Promise<LightMyRequestResponse> {
  return requestGrade(
    GRADE_PATH,
    GRADE_INPUT,
    idempotencyKey,
    host,
    userIdentity,
    apiKeyValue,
  );
}

describe('Customer Sandbox over Nest/Fastify, Postgres, and Redis', () => {
  it('refuses Sandbox management before touching either control-plane database', async () => {
    const sandboxOrganization = await sandbox.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM organizations',
    );
    const controlPlaneOrganizations = await controlPlane.query<{
      count: number;
    }>('SELECT count(*)::int AS count FROM organizations');
    expect(sandboxOrganization.rows[0]?.count).toBe(0);
    expect(controlPlaneOrganizations.rows[0]?.count).toBe(3);

    const [identityConfig, createOrganization] = await Promise.all([
      app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'GET',
          url: `/v1/organizations/${ORGANIZATION_ID}/identity-config`,
          headers: { host: 'api.sandbox.test' },
        }),
      app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'POST',
          url: '/v1/organizations',
          headers: { host: 'api.sandbox.test' },
          payload: { name: 'Unsupported Sandbox organization' },
        }),
    ]);

    expect(identityConfig.statusCode).toBe(403);
    expect(identityConfig.json()).toMatchObject({
      error: { code: 'ENVIRONMENT_NOT_ALLOWED' },
    });
    expect(createOrganization.statusCode).toBe(403);
    expect(createOrganization.json()).toMatchObject({
      error: { code: 'ENVIRONMENT_NOT_ALLOWED' },
    });
    await expect(
      sandbox.query('SELECT count(*)::int AS count FROM organizations'),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await expect(
      controlPlane.query('SELECT count(*)::int AS count FROM organizations'),
    ).resolves.toMatchObject({ rows: [{ count: 3 }] });
  });

  it('keeps the migrated demo key usable for assertion minting and Speaking', async () => {
    const demoOrganizationId = DEMO_ORGANIZATION_ID;
    const demoKey = generateApiKey(`ak_sandbox_demo_${ulid().toLowerCase()}`);
    const demoIdentity = await createTenantIdentity(
      'https://demo.identity.test',
      'demo-sandbox-http',
    );
    const demoPrivateKey = await exportPKCS8(demoIdentity.privateKey);
    const savedConfiguration = {
      organizations: appConfiguration.AIHUB_SANDBOX_ORG_IDS,
      privateKey: appConnectionConfiguration.sandboxAssertionPrivateKey,
      keyId: appConnectionConfiguration.sandboxAssertionKeyId,
    };

    // The demo Organization, its key, and its identity configuration live in
    // the production control plane (ADR-0056), so the fixture seeds them
    // directly there rather than reproducing a cutover.
    await controlPlane.query(
      `INSERT INTO organizations
         (id, name, entitlements, rate_limit_rpm, max_concurrent,
          monthly_request_quota, hard_stop_on_quota)
       VALUES ($1, 'Demo Sandbox', ARRAY['speaking', 'sandbox_standing'], 60, 3, 10, true)`,
      [demoOrganizationId],
    );
    await controlPlane.query(
      `INSERT INTO api_keys
         (id, organization_id, key_hash, key_prefix, name, scopes,
          allowed_environments, status)
       VALUES ($1, $2, decode($3, 'hex'), $4, 'BFF demo key',
         ARRAY['speaking.grade'], ARRAY['sandbox'], 'active')`,
      [demoKey.id, demoOrganizationId, demoKey.hash, demoKey.prefix],
    );
    await controlPlane.query(
      `INSERT INTO organization_identity_configs
         (organization_id, issuer, jwks_url, public_keys_jwks,
          allowed_algorithms, max_assertion_ttl_seconds, status)
       VALUES ($1, $2, NULL, $3::jsonb,
         ARRAY['RS256'], 300, 'active')`,
      [
        demoOrganizationId,
        demoIdentity.issuer,
        JSON.stringify(demoIdentity.jwks),
      ],
    );

    try {
      appConfiguration.AIHUB_SANDBOX_ORG_IDS = demoOrganizationId;
      appConnectionConfiguration.sandboxAssertionPrivateKey = demoPrivateKey;
      appConnectionConfiguration.sandboxAssertionKeyId = demoIdentity.keyId;
      const minted = await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'POST',
          url: '/v1/sandbox/assertions',
          headers: {
            host: 'api.sandbox.test',
            'content-type': 'application/json',
            'x-api-key': demoKey.raw,
          },
          payload: { user_id: 'demo-user-123' },
        });
      expect(minted.statusCode).toBe(200);
      const mintedAssertion = minted.json<{
        data: { assertion: string; user_id: string };
      }>().data.assertion;
      expect(minted.json()).toMatchObject({
        data: { user_id: 'demo-user-123' },
      });
      const speaking = await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'POST',
          url: '/v1/ielts/speaking/grading-json',
          headers: {
            host: 'api.sandbox.test',
            'content-type': 'application/json',
            'x-api-key': demoKey.raw,
            'x-user-identity': mintedAssertion,
          },
          payload: {
            audio_url:
              'https://s3.wispace.app/ielts-task1/speaking-answers/part-1/do-you-enjoy-living-in-your-city-or-hometown.webm',
            part: 1,
            question_id: 'p1_hometown',
          },
        });

      expect(speaking.statusCode).toBe(200);
      expect(
        speaking.json<{ meta: { operation: string } }>().meta.operation,
      ).toBe('speaking.grading-json');
      expect(downstreamCalls).toBe(1);
    } finally {
      appConfiguration.AIHUB_SANDBOX_ORG_IDS = savedConfiguration.organizations;
      appConnectionConfiguration.sandboxAssertionPrivateKey =
        savedConfiguration.privateKey;
      appConnectionConfiguration.sandboxAssertionKeyId =
        savedConfiguration.keyId;
      await controlPlane.query(
        'DELETE FROM api_keys WHERE organization_id = $1',
        [demoOrganizationId],
      );
      await controlPlane.query(
        'DELETE FROM organization_identity_configs WHERE organization_id = $1',
        [demoOrganizationId],
      );
      await controlPlane.query('DELETE FROM organizations WHERE id = $1', [
        demoOrganizationId,
      ]);
    }
  });

  it('creates an owner Sandbox key over HTTP and persists only its hash', async () => {
    expect(apiKeyCreation.statusCode).toBe(201);
    expect(apiKeyCreation.headers['cache-control']).toBe('no-store');
    expect(apiKeyCreation.json()).toMatchObject({
      data: {
        id: apiKey.id,
        allowed_environments: ['sandbox'],
        scopes: ['writing.grade'],
      },
    });
    expect(
      apiKeyCreation.json<{ data: { api_key: string } }>().data.api_key,
    ).toBe(apiKey.raw);

    const stored = await controlPlane.query<{
      key_hash: string;
      scopes: string[];
      allowed_environments: string[];
    }>(
      `SELECT encode(key_hash, 'hex') AS key_hash, scopes, allowed_environments
       FROM api_keys WHERE id = $1`,
      [apiKey.id],
    );
    expect(stored.rows).toEqual([
      {
        key_hash: apiKey.hash,
        scopes: ['writing.grade'],
        allowed_environments: ['sandbox'],
      },
    ]);
  });

  it('creates one Sandbox key with both public-demo grading scopes', async () => {
    const response = await createSandboxKey(ownerUserId, 'Scoring demo key', [
      'writing.grade',
      'speaking.grade',
    ]);

    expect(response.statusCode).toBe(201);
    expect(response.json<{ data: unknown }>().data).toMatchObject({
      scopes: ['writing.grade', 'speaking.grade'],
      allowed_environments: ['sandbox'],
    });
  });

  it('allows an Organization admin to create a Sandbox-only Writing key', async () => {
    const response = await createSandboxKey(adminUserId, 'Admin Sandbox key');

    expect(response.statusCode).toBe(201);
    expect(response.json<{ data: unknown }>().data).toMatchObject({
      scopes: ['writing.grade'],
      allowed_environments: ['sandbox'],
    });
  });

  it('denies an ordinary Organization member Sandbox key creation', async () => {
    const response = await createSandboxKey(memberUserId, 'Member Sandbox key');

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
  });

  it('rejects a replayed Signed User Assertion before dispatching twice', async () => {
    const assertion = await signUserAssertion(
      customerIdentity,
      new Date(),
      'aihub:sandbox',
    );
    const first = await grade(
      'sandbox-http-assertion-first',
      'api.sandbox.test',
      assertion,
    );
    const replay = await grade(
      'sandbox-http-assertion-replay',
      'api.sandbox.test',
      assertion,
    );

    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({
      error: { code: 'INVALID_USER_IDENTITY' },
    });
    expect(downstreamCalls).toBe(1);
  });

  it('rejects a used assertion when it is sent to another Writing operation', async () => {
    const assertion = await signUserAssertion(
      customerIdentity,
      new Date(),
      'aihub:sandbox',
    );
    const first = await grade(
      'sandbox-http-cross-operation-first',
      undefined,
      assertion,
    );
    const replay = await requestGrade(
      TASK2_PATH,
      TASK2_INPUT,
      'sandbox-http-cross-operation-replay',
      'api.sandbox.test',
      assertion,
    );

    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({
      error: { code: 'INVALID_USER_IDENTITY' },
    });
    expect(downstreamCalls).toBe(1);
  });

  it('rejects a used assertion when another API key of the Organization sends it', async () => {
    const secondKeyResponse = await createSandboxKey(
      ownerUserId,
      'Second replay-test key',
    );
    const secondKey = secondKeyResponse.json<{
      data: { api_key: string };
    }>().data.api_key;
    const assertion = await signUserAssertion(
      customerIdentity,
      new Date(),
      'aihub:sandbox',
    );
    const first = await grade(
      'sandbox-http-cross-key-first',
      undefined,
      assertion,
    );
    const replay = await grade(
      'sandbox-http-cross-key-replay',
      'api.sandbox.test',
      assertion,
      secondKey,
    );

    expect(secondKeyResponse.statusCode).toBe(201);
    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({
      error: { code: 'INVALID_USER_IDENTITY' },
    });
    expect(downstreamCalls).toBe(1);
  });

  it('scopes a shared jti to its Organization over HTTP', async () => {
    const secondKeyResponse = await createSandboxKey(
      ownerUserId,
      'Other Organization replay-scope key',
      ['writing.grade'],
      OTHER_ORGANIZATION_ID,
    );
    const secondKey = secondKeyResponse.json<{
      data: { api_key: string };
    }>().data.api_key;
    const jti = '00000000-0000-4000-8000-000000000281';
    const assertionA = await signUserAssertion(
      customerIdentity,
      new Date(),
      'aihub:sandbox',
      jti,
    );
    const assertionB = await signUserAssertion(
      otherCustomerIdentity,
      new Date(),
      'aihub:sandbox',
      jti,
    );

    const firstOrganization = await grade(
      'sandbox-http-org-scope-a',
      'api.sandbox.test',
      assertionA,
    );
    const secondOrganization = await grade(
      'sandbox-http-org-scope-b',
      'api.sandbox.test',
      assertionB,
      secondKey,
    );
    const replayFirstOrganization = await grade(
      'sandbox-http-org-scope-a-replay',
      'api.sandbox.test',
      assertionA,
    );

    expect(secondKeyResponse.statusCode).toBe(201);
    expect(firstOrganization.statusCode).toBe(200);
    expect(secondOrganization.statusCode).toBe(200);
    expect(replayFirstOrganization.statusCode).toBe(401);
    expect(replayFirstOrganization.json()).toMatchObject({
      error: { code: 'INVALID_USER_IDENTITY' },
    });
    expect(downstreamCalls).toBe(2);
  });

  it('accepts at most one concurrent request with the same assertion', async () => {
    const assertion = await signUserAssertion(
      customerIdentity,
      new Date(),
      'aihub:sandbox',
    );
    const responses = await Promise.all([
      grade('sandbox-http-concurrent-first', undefined, assertion),
      grade('sandbox-http-concurrent-second', undefined, assertion),
    ]);

    expect(
      responses
        .map(({ statusCode }) => statusCode)
        .sort((left, right) => left - right),
    ).toEqual([200, 401]);
    expect(
      responses.find(({ statusCode }) => statusCode === 401)?.json(),
    ).toMatchObject({ error: { code: 'INVALID_USER_IDENTITY' } });
    expect(downstreamCalls).toBe(1);
  });

  it('keeps an assertion consumed when body validation fails', async () => {
    const assertion = await signUserAssertion(
      customerIdentity,
      new Date(),
      'aihub:sandbox',
    );
    const invalidBody = await requestGrade(
      GRADE_PATH,
      {} as Record<string, string>,
      'sandbox-http-invalid-body-first',
      'api.sandbox.test',
      assertion,
    );
    const replay = await grade(
      'sandbox-http-invalid-body-replay',
      'api.sandbox.test',
      assertion,
    );

    expect(invalidBody.statusCode).toBe(400);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({
      error: { code: 'INVALID_USER_IDENTITY' },
    });
    expect(downstreamCalls).toBe(0);
  });

  it('accepts only the Sandbox audience without consuming an assertion with the wrong audience', async () => {
    const jti = '00000000-0000-4000-8000-000000000280';
    const productionAssertion = await signUserAssertion(
      customerIdentity,
      new Date(),
      'aihub',
      jti,
    );
    const sandboxAssertion = await signUserAssertion(
      customerIdentity,
      new Date(),
      'aihub:sandbox',
      jti,
    );
    const productionAudience = await grade(
      'sandbox-http-production-audience',
      'api.sandbox.test',
      productionAssertion,
    );
    const sandboxAudience = await grade(
      'sandbox-http-sandbox-audience',
      'api.sandbox.test',
      sandboxAssertion,
    );

    expect(productionAudience.statusCode).toBe(401);
    expect(productionAudience.json()).toMatchObject({
      error: { code: 'INVALID_USER_IDENTITY' },
    });
    expect(sandboxAudience.statusCode).toBe(200);
    expect(downstreamCalls).toBe(1);
  });

  it.each(['refuse', 'hang'] as const)(
    'returns retryable 503 before dispatch when replay Redis is %s',
    async (mode) => {
      const assertion = await signUserAssertion(
        customerIdentity,
        new Date(),
        'aihub:sandbox',
      );
      await replayProxy.setMode(mode);

      let response: LightMyRequestResponse;
      try {
        response = await grade(
          `sandbox-http-replay-redis-${mode}`,
          'api.sandbox.test',
          assertion,
        );
      } finally {
        await replayProxy.setMode('normal');
        await replayStore.onModuleDestroy();
        replayStore = new RedisIdentityStore(replayRedisUrl);
      }

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        error: {
          code: 'IDENTITY_PROVIDER_UNAVAILABLE',
          retryable: true,
        },
      });
      expect(downstreamCalls).toBe(0);
    },
  );

  it('reads control-plane identity while writing usage, idempotency, and dispatch budget only to Sandbox', async () => {
    const response = await grade('sandbox-http-success-1');
    if (response.statusCode !== 200) {
      throw new Error(
        `Unexpected HTTP ${response.statusCode}: ${response.body}`,
      );
    }

    expect(response.statusCode).toBe(200);
    expect(downstreamCalls).toBe(1);
    await expect(
      controlPlane.query(
        'SELECT count(*)::int AS count FROM organizations WHERE id = $1',
        [ORGANIZATION_ID],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 1 }] });
    await expect(
      sandbox.query(
        'SELECT count(*)::int AS count FROM organizations WHERE id = $1',
        [ORGANIZATION_ID],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
    expect(await usageRecorded()).toBe(true);
    await expect(
      sandbox.query(
        `SELECT environment, billable_requests FROM usage_records
         WHERE organization_id = $1`,
        [ORGANIZATION_ID],
      ),
    ).resolves.toMatchObject({
      rows: [{ environment: 'sandbox', billable_requests: 1 }],
    });
    await expect(
      sandbox.query(
        'SELECT count(*)::int AS count FROM idempotency_records WHERE organization_id = $1',
        [ORGANIZATION_ID],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 1 }] });
    await expect(
      sandbox.query(
        'SELECT count(*)::int AS count FROM sandbox_dispatch_reservations WHERE organization_id = $1 AND status = $2',
        [ORGANIZATION_ID, 'reserved'],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 1 }] });
    await expect(redis.get(redisQuotaKey())).resolves.toBeNull();
  });

  it('allows a completed replay after the Sandbox dispatch cap is exhausted', async () => {
    const first = await grade('sandbox-http-replay-1');
    expect(first.statusCode).toBe(200);
    await sandbox.query(
      `INSERT INTO sandbox_dispatch_reservations
         (request_id, organization_id, month_start)
       SELECT 'seed-' || n, $1,
         date_trunc('month', now() AT TIME ZONE 'UTC')::date
       FROM generate_series(1, 24) AS n`,
      [ORGANIZATION_ID],
    );

    const replay = await grade('sandbox-http-replay-1');
    const denied = await grade('sandbox-http-replay-new-key');

    expect(replay.statusCode).toBe(200);
    expect(denied.statusCode).toBe(429);
    expect(denied.json()).toMatchObject({ error: { code: 'QUOTA_EXCEEDED' } });
    expect(downstreamCalls).toBe(1);
    await expect(
      sandbox.query(
        'SELECT count(*)::int AS count FROM sandbox_dispatch_reservations WHERE status = $1',
        ['reserved'],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 25 }] });
  });

  it('grades Writing Task 2 with a customer Sandbox key', async () => {
    const response = await requestGrade(
      TASK2_PATH,
      TASK2_INPUT,
      'sandbox-http-task2-1',
    );

    expect(response.statusCode).toBe(200);
    expect(downstreamCalls).toBe(1);
    expect(await usageRecorded()).toBe(true);
    await expect(
      sandbox.query(
        'SELECT operation FROM sandbox_dispatch_reservations r JOIN usage_records u USING (request_id) WHERE u.organization_id = $1',
        [ORGANIZATION_ID],
      ),
    ).resolves.toMatchObject({ rows: [{ operation: 'writing.task2.grade' }] });
  });

  it('issues a trial key on Production and grades only bound Sandbox Task 2 requests within its budget', async () => {
    const { submit } = await issueTrialGrant('203.0.113.7');
    expect((await submit('trial-first', 'other-visitor')).statusCode).toBe(401);
    expect((await submit('trial-first')).statusCode).toBe(200);
    expect((await submit('trial-second')).statusCode).toBe(200);
    expect((await submit('trial-first')).statusCode).toBe(200);

    const exhausted = await submit('trial-third');
    expect(exhausted.statusCode).toBe(429);
    expect(exhausted.json()).toMatchObject({
      error: { code: 'QUOTA_EXCEEDED', retryable: false },
    });
    expect(downstreamCalls).toBe(2);
  });

  it.each([
    ['suspension', 403],
    ['revocation', 401],
    ['expiry', 401],
  ] as const)(
    'checks trial %s again after reserving a dispatch',
    async (change, status) => {
      const { submit, userId } = await issueTrialGrant('203.0.113.8');
      const attempts = app.get<DispatchAttemptRecordPort>(
        DISPATCH_ATTEMPT_RECORD,
      );
      const beginAttempt = attempts.beginAttempt.bind(attempts);
      const transition = jest
        .spyOn(attempts, 'beginAttempt')
        .mockImplementationOnce(async (input) => {
          if (change === 'suspension') {
            await controlPlane.query(
              "UPDATE organizations SET status = 'suspended' WHERE id = $1",
              [TRIAL_ORGANIZATION_ID],
            );
          } else if (change === 'revocation') {
            await controlPlane.query(
              "UPDATE api_keys SET status = 'revoked' WHERE trial_user_id = $1",
              [userId],
            );
          } else {
            await controlPlane.query(
              'UPDATE api_keys SET expires_at = clock_timestamp() WHERE trial_user_id = $1',
              [userId],
            );
          }
          return beginAttempt(input);
        });
      try {
        expect((await submit('trial-interrupted')).statusCode).toBe(status);
        expect(downstreamCalls).toBe(0);
        await expect(
          sandbox.query('SELECT status FROM sandbox_dispatch_reservations'),
        ).resolves.toMatchObject({ rows: [{ status: 'released' }] });
      } finally {
        transition.mockRestore();
        await controlPlane.query(
          "UPDATE organizations SET status = 'active' WHERE id = $1",
          [TRIAL_ORGANIZATION_ID],
        );
      }
    },
  );

  it('counts a timeout after dispatch against the trial key', async () => {
    const { submit } = await issueTrialGrant('203.0.113.9');
    const client = app.get(DownstreamHttpClient);
    const timeout = jest
      .spyOn(client, 'request')
      .mockImplementationOnce(async () => {
        downstreamCalls += 1;
        throw new AppError({
          code: 'AI_SERVICE_TIMEOUT',
          message: 'Downstream timed out after dispatch',
          retryable: true,
        });
      });
    try {
      const timedOut = await submit('trial-timeout');
      expect(timedOut.statusCode).toBe(504);
      expect((await submit('trial-after-timeout')).statusCode).toBe(200);
      const exhausted = await submit('trial-no-slot');
      expect(exhausted.statusCode).toBe(429);
      expect(exhausted.json()).toMatchObject({
        error: { code: 'QUOTA_EXCEEDED', retryable: false },
      });
      expect(downstreamCalls).toBe(2);
    } finally {
      timeout.mockRestore();
    }
  });

  it('accepts a Declared User ID when the Organization has no active identity configuration', async () => {
    await controlPlane.query(
      "UPDATE organization_identity_configs SET status = 'disabled' WHERE organization_id = $1",
      [ORGANIZATION_ID],
    );

    let response: LightMyRequestResponse;
    try {
      response = await requestGrade(
        GRADE_PATH,
        GRADE_INPUT,
        'sandbox-http-declared-user',
        'api.sandbox.test',
        'customer-user-123',
      );
    } finally {
      await controlPlane.query(
        "UPDATE organization_identity_configs SET status = 'active' WHERE organization_id = $1",
        [ORGANIZATION_ID],
      );
    }

    expect(response.statusCode).toBe(200);
    expect(downstreamCalls).toBe(1);
  });

  it('rejects the Sandbox-only key on the production hostname', async () => {
    const response = await grade(
      'sandbox-http-wrong-host',
      'api.production.test',
    );

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'ENVIRONMENT_NOT_ALLOWED' },
    });
    expect(downstreamCalls).toBe(0);
  });

  it('limits a Sandbox API key to five requests per minute', async () => {
    // Fix the admission clock inside one of this key's windows, so the six
    // requests cannot straddle a minute boundary and split across two buckets
    // (#295). The instant is the last millisecond of the window, which is the
    // case that failed on CI.
    rateLimitClock = unusedRateLimitWindow(apiKey.id);
    try {
      const responses = [];
      for (let index = 0; index < 6; index += 1) {
        responses.push(await grade(`sandbox-http-rate-${String(index)}`));
      }

      expect(responses.map((response) => response.statusCode)).toEqual([
        200, 200, 200, 200, 200, 429,
      ]);
      expect(responses[5]?.json()).toMatchObject({
        error: { code: 'RATE_LIMITED' },
      });
      expect(downstreamCalls).toBe(5);
    } finally {
      // Every later test keeps real time, and this key's counter is left to
      // expire on its own rather than being read at a fixed instant.
      rateLimitClock = undefined;
    }
  });

  it('honors API-key revocation on the next request without a successful-key cache', async () => {
    expect((await grade('sandbox-http-revoke-first')).statusCode).toBe(200);
    await controlPlane.query('UPDATE api_keys SET status = $1 WHERE id = $2', [
      'revoked',
      apiKey.id,
    ]);

    const revoked = await grade('sandbox-http-revoke-next');

    expect(revoked.statusCode).toBe(401);
    expect(downstreamCalls).toBe(1);
  });

  it('honors Organization suspension on the next request', async () => {
    expect((await grade('sandbox-http-suspension-first')).statusCode).toBe(200);
    await controlPlane.query(
      "UPDATE organizations SET status = 'suspended' WHERE id = $1",
      [ORGANIZATION_ID],
    );

    const suspended = await grade('sandbox-http-suspension-next');

    expect(suspended.statusCode).toBe(403);
    expect(suspended.json()).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    expect(downstreamCalls).toBe(1);
  });

  it('fails closed when the Sandbox control-plane connection cannot read API keys', async () => {
    await controlPlane.query(
      `REVOKE SELECT (key_hash) ON api_keys FROM ${controlPlaneReaderRole}`,
    );

    let response: LightMyRequestResponse;
    try {
      response = await grade('sandbox-http-control-plane-down');
    } finally {
      await controlPlane.query(
        `GRANT SELECT (key_hash) ON api_keys TO ${controlPlaneReaderRole}`,
      );
    }

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      error: { code: 'INTERNAL_ERROR' },
    });
    expect(downstreamCalls).toBe(0);
  });

  it('returns a retryable internal error when creator policy cannot be read', async () => {
    await controlPlane.query(
      `REVOKE SELECT (created_by_user_account_id) ON organizations FROM ${controlPlaneReaderRole}`,
    );

    let response: LightMyRequestResponse;
    try {
      response = await grade('sandbox-http-creator-policy-down');
    } finally {
      await controlPlane.query(
        `GRANT SELECT (created_by_user_account_id) ON organizations TO ${controlPlaneReaderRole}`,
      );
    }

    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      error: { code: 'INTERNAL_ERROR', retryable: true },
    });
    expect(downstreamCalls).toBe(0);
  });
});
