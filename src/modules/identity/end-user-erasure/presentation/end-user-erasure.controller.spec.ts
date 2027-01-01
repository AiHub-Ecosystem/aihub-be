import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { AppModule } from '@/app.module';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { LimiterFake } from '@/modules/auth/testing/local-auth.controller.spec-support';
import { REQUEST_ENVIRONMENT_CONFIG } from '@/modules/identity/shared/application/request-environment-config.port';
import {
  DEFAULT_USER_ID,
  OrganizationAdmissionHarness,
  applyOrganizationAdmissionModuleOverrides,
  initOrganizationTestApp,
} from '@/modules/identity/testing/organization-admission.spec-support';
import {
  END_USER_ERASURE_REQUESTS,
  type EndUserErasureRequestsPort,
  type OrganizationEndUserErasureOperation,
  type StartOrganizationEndUserErasureInput,
} from '@/modules/privacy/application/end-user-erasure-requests.port';

const ORGANIZATION_ID = 'org_acme';
const OTHER_ORGANIZATION_ID = 'org_other';
const OPERATION_ID = 'eue_01J00000000000000000000001';
const URL = `/v1/organizations/${ORGANIZATION_ID}/end-user-erasures`;
const REQUEST_ID = 'req_01J00000000000000000000000';
const END_USER_ID = 'learner_secret_42';
const CREATED_AT = new Date('2026-12-29T10:00:00.000Z');
const UPDATED_AT = new Date('2026-12-29T10:05:00.000Z');

class EndUserErasureRequestsFake implements EndUserErasureRequestsPort {
  authorized = true;
  readonly operations = new Map<
    string,
    {
      organizationId: string;
      endUserId: string;
      reference: string;
      requestedBy: string;
      operation: OrganizationEndUserErasureOperation;
    }
  >();
  readonly calls: StartOrganizationEndUserErasureInput[] = [];

  async startForOrganization(input: StartOrganizationEndUserErasureInput) {
    this.calls.push(input);
    if (!this.authorized) {
      return { kind: 'caller_not_authorized' as const };
    }
    const existing = [...this.operations.values()].find(
      (entry) =>
        entry.organizationId === input.organizationId &&
        entry.endUserId === input.endUserId &&
        (entry.operation.status === 'in_progress' ||
          entry.operation.status === 'action_required'),
    );
    if (existing !== undefined) {
      return {
        kind: 'started' as const,
        operationId: existing.operation.operationId,
        status: existing.operation.status,
        created: false,
        createdAt: existing.operation.createdAt,
      };
    }
    const operation: OrganizationEndUserErasureOperation = {
      operationId: OPERATION_ID,
      status: 'in_progress',
      createdAt: CREATED_AT,
      updatedAt: UPDATED_AT,
      completedAt: null,
      steps: [
        {
          environment: 'production',
          stepName: 'drain',
          status: 'pending',
          updatedAt: UPDATED_AT,
        },
        {
          environment: 'control_plane',
          stepName: 'speaking_provider',
          status: 'action_required',
          updatedAt: UPDATED_AT,
        },
      ],
    };
    this.operations.set(operation.operationId, {
      organizationId: input.organizationId,
      endUserId: input.endUserId,
      reference: input.reference,
      requestedBy: input.actorUserId,
      operation,
    });
    return {
      kind: 'started' as const,
      operationId: operation.operationId,
      status: operation.status,
      created: true,
      createdAt: operation.createdAt,
    };
  }

  async findForOrganization(organizationId: string, operationId: string) {
    const entry = this.operations.get(operationId);
    if (entry === undefined || entry.organizationId !== organizationId) {
      return undefined;
    }
    return entry.operation;
  }
}

describe('Customer end-user erasure HTTP routes', () => {
  let app: NestFastifyApplication;
  const admission = new OrganizationAdmissionHarness();
  const requests = new EndUserErasureRequestsFake();
  const limiter = new LimiterFake(() => 0);

  beforeAll(async () => {
    const builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(limiter)
      .overrideProvider(END_USER_ERASURE_REQUESTS)
      .useValue(requests);
    applyOrganizationAdmissionModuleOverrides(builder, admission);
    const moduleRef = await builder.compile();
    app = await initOrganizationTestApp(moduleRef, {
      requestId: REQUEST_ID,
      securityHeaders: true,
    });
  });

  afterAll(async () => app.close());

  beforeEach(() => {
    admission.reset();
    requests.authorized = true;
    requests.operations.clear();
    requests.calls.length = 0;
    jest.clearAllMocks();
  });

  function start(payload: Record<string, unknown>, url = URL) {
    return app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer valid.token.value' },
      payload,
    });
  }

  function read(operationId: string, orgId = ORGANIZATION_ID) {
    return app.inject({
      method: 'GET',
      url: `/v1/organizations/${orgId}/end-user-erasures/${operationId}`,
      headers: { authorization: 'Bearer valid.token.value' },
    });
  }

  it.each(['owner', 'admin'] as const)(
    'starts, repeats, and reads an erasure for an active %s without returning the end-user id or internal fields',
    async (role) => {
      admission.callerRole = role;
      const started = await start({
        end_user_id: END_USER_ID,
        reference: '  SUPPORT-123  ',
        acknowledge_permanent_deletion: true,
      });

      expect(started.statusCode).toBe(202);
      expect(started.json()).toEqual({
        data: {
          operation_id: OPERATION_ID,
          status: 'in_progress',
          created: true,
          created_at: CREATED_AT.toISOString(),
        },
        meta: { request_id: REQUEST_ID },
      });
      expect(started.body).not.toContain(END_USER_ID);
      expect(requests.calls[0]).toMatchObject({
        organizationId: ORGANIZATION_ID,
        endUserId: END_USER_ID,
        reference: 'SUPPORT-123',
        actorUserId: DEFAULT_USER_ID,
        requestId: REQUEST_ID,
      });

      const repeated = await start({
        end_user_id: END_USER_ID,
        reference: 'SUPPORT-456',
        acknowledge_permanent_deletion: true,
      });
      expect(repeated.statusCode).toBe(202);
      expect(repeated.json()).toEqual({
        data: {
          operation_id: OPERATION_ID,
          status: 'in_progress',
          created: false,
          created_at: CREATED_AT.toISOString(),
        },
        meta: { request_id: REQUEST_ID },
      });
      expect(requests.operations.size).toBe(1);

      const status = await read(OPERATION_ID);
      expect(status.statusCode).toBe(200);
      expect(status.json()).toEqual({
        data: {
          operation_id: OPERATION_ID,
          status: 'in_progress',
          created_at: CREATED_AT.toISOString(),
          updated_at: UPDATED_AT.toISOString(),
          completed_at: null,
          steps: [
            {
              environment: 'production',
              step: 'drain',
              status: 'pending',
              updated_at: UPDATED_AT.toISOString(),
            },
            {
              environment: 'control_plane',
              step: 'speaking_provider',
              status: 'action_required',
              updated_at: UPDATED_AT.toISOString(),
            },
          ],
        },
        meta: { request_id: REQUEST_ID },
      });
      expect(status.body).not.toContain(END_USER_ID);
      expect(status.body).not.toContain('SUPPORT-123');
      expect(status.body).not.toContain(DEFAULT_USER_ID);
      expect(status.body).not.toContain('evidence');
      expect(status.body).not.toContain('last_error_code');
      expect(status.body).not.toContain('requested_by');
      expect(status.body).not.toContain('reason');
    },
  );

  it('serves the compatible /v2 paths', async () => {
    const started = await start(
      {
        end_user_id: END_USER_ID,
        reference: 'SUPPORT-123',
        acknowledge_permanent_deletion: true,
      },
      `/v2/organizations/${ORGANIZATION_ID}/end-user-erasures`,
    );
    expect(started.statusCode).toBe(202);
    const readV2 = await app.inject({
      method: 'GET',
      url: `/v2/organizations/${ORGANIZATION_ID}/end-user-erasures/${OPERATION_ID}`,
      headers: { authorization: 'Bearer valid.token.value' },
    });
    expect(readV2.statusCode).toBe(200);
  });

  it.each([
    ['member', () => (admission.callerRole = 'member')],
    ['disabled membership', () => (admission.callerStatus = 'disabled')],
    ['non-member', () => (admission.callerMembershipExists = false)],
    [
      'suspended organization',
      () => (admission.organizationStatus = 'suspended'),
    ],
  ])(
    'denies start and status for a %s without writing',
    async (_label, arrange) => {
      arrange();
      const started = await start({
        end_user_id: END_USER_ID,
        reference: 'SUPPORT-123',
        acknowledge_permanent_deletion: true,
      });
      const status = await read(OPERATION_ID);
      expect(started.statusCode).toBe(403);
      expect(status.statusCode).toBe(403);
      expect(started.json()).toMatchObject({
        error: { code: 'FORBIDDEN', request_id: REQUEST_ID },
      });
      expect(requests.calls).toHaveLength(0);
    },
  );

  it('refuses an API key credential', async () => {
    const started = await app.inject({
      method: 'POST',
      url: URL,
      headers: { 'x-api-key': 'aihub_sk_test_key' },
      payload: {
        end_user_id: END_USER_ID,
        reference: 'SUPPORT-123',
        acknowledge_permanent_deletion: true,
      },
    });
    const status = await app.inject({
      method: 'GET',
      url: `${URL}/${OPERATION_ID}`,
      headers: { 'x-api-key': 'aihub_sk_test_key' },
    });
    expect(started.statusCode).toBe(401);
    expect(status.statusCode).toBe(401);
    expect(requests.calls).toHaveLength(0);
  });

  it('denies start when transaction authority no longer admits the caller', async () => {
    requests.authorized = false;
    const response = await start({
      end_user_id: END_USER_ID,
      reference: 'SUPPORT-123',
      acknowledge_permanent_deletion: true,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'FORBIDDEN', request_id: REQUEST_ID },
    });
  });

  it('returns 404 for another organization operation or a missing operation', async () => {
    await start({
      end_user_id: END_USER_ID,
      reference: 'SUPPORT-123',
      acknowledge_permanent_deletion: true,
    });

    const foreign = await read(OPERATION_ID, OTHER_ORGANIZATION_ID);
    const missing = await read('eue_01J00000000000000000000099');
    expect(foreign.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({
      error: { code: 'NOT_FOUND', request_id: REQUEST_ID, retryable: false },
    });
  });

  it.each([
    [
      'missing acknowledgement',
      { end_user_id: END_USER_ID, reference: 'SUPPORT-123' },
      END_USER_ID,
    ],
    [
      'false acknowledgement',
      {
        end_user_id: END_USER_ID,
        reference: 'SUPPORT-123',
        acknowledge_permanent_deletion: false,
      },
      END_USER_ID,
    ],
    [
      'blank reference',
      {
        end_user_id: END_USER_ID,
        reference: '   ',
        acknowledge_permanent_deletion: true,
      },
      END_USER_ID,
    ],
    [
      'reference with control char',
      {
        end_user_id: END_USER_ID,
        reference: 'SUPPORT-123\nINJECTED',
        acknowledge_permanent_deletion: true,
      },
      END_USER_ID,
    ],
    [
      'reference longer than 500 chars',
      {
        end_user_id: END_USER_ID,
        reference: 'r'.repeat(501),
        acknowledge_permanent_deletion: true,
      },
      END_USER_ID,
    ],
    [
      'end_user_id with space',
      {
        end_user_id: 'bad learner id',
        reference: 'SUPPORT-123',
        acknowledge_permanent_deletion: true,
      },
      'bad learner id',
    ],
    [
      'end_user_id longer than 256 chars',
      {
        end_user_id: 'u'.repeat(257),
        reference: 'SUPPORT-123',
        acknowledge_permanent_deletion: true,
      },
      'u'.repeat(257),
    ],
    [
      'unknown field',
      {
        end_user_id: END_USER_ID,
        reference: 'SUPPORT-123',
        acknowledge_permanent_deletion: true,
        extra: true,
      },
      END_USER_ID,
    ],
  ])(
    'rejects %s before writing and without echoing the end-user id',
    async (_label, payload, endUserId) => {
      const response = await start(payload);
      expect(response.statusCode).toBe(400);
      expect(requests.calls).toHaveLength(0);
      expect(response.body).not.toContain(endUserId);
    },
  );

  it('refuses both routes on the Sandbox host', async () => {
    const builder = Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(limiter)
      .overrideProvider(END_USER_ERASURE_REQUESTS)
      .useValue(requests)
      .overrideProvider(REQUEST_ENVIRONMENT_CONFIG)
      .useValue({ AIHUB_RUNTIME_DATABASE_SCOPE: 'sandbox' });
    applyOrganizationAdmissionModuleOverrides(builder, admission);
    const moduleRef = await builder.compile();
    const sandboxApp = await initOrganizationTestApp(moduleRef, {
      requestId: REQUEST_ID,
    });
    try {
      const started = await sandboxApp.inject({
        method: 'POST',
        url: URL,
        headers: { authorization: 'Bearer valid.token.value' },
        payload: {
          end_user_id: END_USER_ID,
          reference: 'SUPPORT-123',
          acknowledge_permanent_deletion: true,
        },
      });
      const status = await sandboxApp.inject({
        method: 'GET',
        url: `${URL}/${OPERATION_ID}`,
        headers: { authorization: 'Bearer valid.token.value' },
      });
      expect(started.statusCode).toBe(403);
      expect(status.statusCode).toBe(403);
      expect(started.json()).toMatchObject({
        error: { code: 'ENVIRONMENT_NOT_ALLOWED', request_id: REQUEST_ID },
      });
      expect(status.json()).toMatchObject({
        error: { code: 'ENVIRONMENT_NOT_ALLOWED', request_id: REQUEST_ID },
      });
      expect(requests.calls).toHaveLength(0);
    } finally {
      await sandboxApp.close();
    }
  });
});
