import { createHmac } from 'node:crypto';

import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { AppModule } from '@/app.module';
import { registerSecurityHeaders } from '@/common/http/hooks/security-headers.hook';
import { generateRequestId } from '@/common/request-context/request-id';
import { appConfig } from '@/config/runtime-configuration';
import type { SandboxTrialResponse } from '@/contracts/sandbox/demo-trial-key';
import { WEB_SESSION_CLIENT_SECRET } from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import {
  IssueSandboxTrial,
  SANDBOX_TRIAL_ISSUER,
  type SandboxTrialRecordPort,
} from '@/modules/identity/sandbox-trial/application/issue-sandbox-trial';
import { createSandboxTrialGrant } from '@/modules/identity/sandbox-trial/application/sandbox-trial-policy';

const WEB_SESSION_SECRET = 'test-bff-client-secret';
const TRIAL_CREDENTIAL = createHmac('sha256', WEB_SESSION_SECRET)
  .update('aihub-sandbox-trial-issuance:v1')
  .digest('base64url');

describe('Sandbox trial issuance HTTP flow', () => {
  let app: NestFastifyApplication;
  let store: SandboxTrialRecordPort;
  let configured: boolean;

  beforeAll(async () => {
    const issuer: Pick<IssueSandboxTrial, 'issue'> = {
      issue: (callerGroup) =>
        new IssueSandboxTrial(
          store,
          configured ? 'org_trial' : undefined,
          configured ? '2026-11' : undefined,
        ).issue(callerGroup),
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(appConfig.KEY)
      .useValue({
        ...appConfig(),
        NODE_ENV: 'test',
        AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
        AIHUB_PRODUCTION_HOST: 'production.example.test',
        AIHUB_STAGING_HOST: 'staging.example.test',
        AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID: undefined,
        AIHUB_SANDBOX_TRIAL_APPROVED_MONTH: undefined,
      })
      .overrideProvider(WEB_SESSION_CLIENT_SECRET)
      .useValue({ resolve: () => WEB_SESSION_SECRET })
      .overrideProvider(SANDBOX_TRIAL_ISSUER)
      .useValue(issuer)
      .compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => generateRequestId() }),
    );
    registerSecurityHeaders(app.getHttpAdapter().getInstance());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    configured = false;
    store = {
      issue: async () => {
        throw new Error('Issuance is not configured');
      },
    };
  });

  function issue(
    payload: Record<string, never> | { organization_id: string } = {},
    headers: Readonly<Record<string, string>> = {},
  ) {
    return app.inject({
      method: 'POST',
      url: '/v1/sandbox/demo/api-keys/trial',
      headers: {
        host: 'production.example.test',
        'x-aihub-client-secret': TRIAL_CREDENTIAL,
        'x-aihub-visitor-ip': '203.0.113.7',
        ...headers,
      },
      payload,
    });
  }

  it.each(['invalid', WEB_SESSION_SECRET])(
    'rejects credentials outside the trial issuance capability',
    async (credential) => {
      const response = await issue({}, { 'x-aihub-client-secret': credential });

      expect(response.statusCode).toBe(401);
      expect(response.headers['cache-control']).toBe('no-store');
    },
  );

  it('cannot use the trial credential for Web Session operations', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/web-sessions/logout',
      headers: {
        host: 'production.example.test',
        'x-aihub-client-secret': TRIAL_CREDENTIAL,
      },
      payload: {},
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects an Organization supplied by the caller', async () => {
    const response = await issue({ organization_id: 'org_visitor' });

    expect(response.statusCode).toBe(400);
  });

  it('rejects a request served on a non-Production API host', async () => {
    const response = await issue({}, { host: 'staging.example.test' });

    expect(response.statusCode).toBe(403);
  });

  it('returns a separate key and Declared User ID as a no-store response', async () => {
    configured = true;
    const now = new Date('2026-11-29T12:00:00Z');
    store = {
      issue: async () => ({
        kind: 'issued',
        grant: createSandboxTrialGrant(now),
      }),
    };

    const response = await issue();
    const next = await issue();

    expect(response.statusCode).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = response.json<{
      data: SandboxTrialResponse;
      meta: { request_id: string };
    }>();
    const nextBody = next.json<{ data: SandboxTrialResponse }>();
    expect(Object.keys(body).sort()).toEqual(['data', 'meta']);
    expect(Object.keys(body.data).sort()).toEqual([
      'api_key',
      'expires_at',
      'user_id',
    ]);
    expect(body.data.api_key).toMatch(/^aihub_sandbox_[a-zA-Z0-9]{43}$/);
    expect(body.data.user_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.data.expires_at).toBe('2026-11-29T13:00:00.000Z');
    expect(body.meta.request_id).toMatch(/^req_/);
    expect(nextBody.data.api_key).not.toBe(body.data.api_key);
    expect(nextBody.data.user_id).not.toBe(body.data.user_id);
  });

  it('fails closed for malformed visitor forwarding', async () => {
    const response = await issue(
      {},
      { 'x-aihub-visitor-ip': '192.0.2.1, 192.0.2.2' },
    );

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
  });

  it('groups caller addresses by IPv6 /64 before storing a digest', async () => {
    configured = true;
    const digests = new Set<string>();
    store = {
      issue: async ({ callerGroupHash }) => {
        if (digests.has(callerGroupHash)) return { kind: 'caller_limit' };
        digests.add(callerGroupHash);
        return { kind: 'issued', grant: createSandboxTrialGrant(new Date()) };
      },
    };

    expect(
      (await issue({}, { 'x-aihub-visitor-ip': '2001:db8:1234:5678::5' }))
        .statusCode,
    ).toBe(201);
    expect(
      (await issue({}, { 'x-aihub-visitor-ip': '2001:db8:1234:5678::6' }))
        .statusCode,
    ).toBe(429);
    expect(
      (await issue({}, { 'x-aihub-visitor-ip': '2001:db8:1234:5679::5' }))
        .statusCode,
    ).toBe(201);
    expect([...digests]).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}$/),
      expect.stringMatching(/^[0-9a-f]{64}$/),
    ]);
  });

  it('fails closed without explicit approval for the current month', async () => {
    const response = await issue();

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
  });
});
