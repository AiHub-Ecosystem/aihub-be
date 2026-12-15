import { CommandBus } from '@nestjs/cqrs';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import { OrganizationApiKeySecretResponseSchema } from '@/contracts/organization/api-key';
import { createIdempotencyFingerprint } from '@/modules/idempotency/application/idempotency-fingerprint';
import { IDEMPOTENCY_REPOSITORY } from '@/modules/idempotency/application/idempotency-repository.port';
import { InMemoryIdempotencyRepository } from '@/modules/idempotency/testing/in-memory-idempotency.repository';
import {
  type CreateOrganizationApiKeyRecordInput,
  ORGANIZATION_API_KEY,
  type OrganizationApiKeyPort,
} from '@/modules/identity/api-keys/application/organization-api-key.port';
import { CreateOrganizationApiKeyCommand } from '@/modules/identity/api-keys/presentation/organization-api-key/organization-api-key.cqrs';
import {
  DEFAULT_USER_ID,
  OrganizationAdmissionHarness,
  applyOrganizationAdmissionModuleOverrides,
  createMockOrganizationApiKeyPort,
  expectAuthorizationDenial,
  initOrganizationTestApp,
} from '@/modules/identity/testing/organization-admission.spec-support';

const ORGANIZATION_ID = 'org_acme';
const REQUEST_ID = 'req_01J00000000000000000000000';
const KEYS_URL = `/v1/organizations/${ORGANIZATION_ID}/api-keys`;
const CREATED_AT = new Date('2026-09-21T10:00:00.000Z');

function secretBody(response: { json(): unknown }) {
  return Value.Parse(OrganizationApiKeySecretResponseSchema, response.json());
}

/** The first-response raw credential; a replay's `api_key` is null by design. */
function rawCredentialOf(response: { json(): unknown }): string {
  const rawKey = secretBody(response).data.api_key;
  if (typeof rawKey !== 'string') {
    throw new Error('expected the first response to carry a raw credential');
  }
  return rawKey;
}

function expectErrorCode(response: { json(): unknown }, code: string): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

describe('Organization API key creation HTTP flow', () => {
  let app: NestFastifyApplication;
  let apiKeys: jest.Mocked<OrganizationApiKeyPort>;
  const admission = new OrganizationAdmissionHarness();
  const idempotencyRepository = new InMemoryIdempotencyRepository();

  beforeAll(async () => {
    apiKeys = createMockOrganizationApiKeyPort({
      createApiKey: jest.fn().mockResolvedValue({
        kind: 'created',
        createdAt: CREATED_AT,
      }),
    });

    const moduleRef = await applyOrganizationAdmissionModuleOverrides(
      Test.createTestingModule({
        imports: [AppModule],
      })
        .overrideProvider(ORGANIZATION_API_KEY)
        .useValue(apiKeys)
        .overrideProvider(IDEMPOTENCY_REPOSITORY)
        .useValue(idempotencyRepository),
      admission,
    ).compile();

    app = await initOrganizationTestApp(moduleRef, {
      requestId: REQUEST_ID,
      securityHeaders: true,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    admission.reset();
    jest.clearAllMocks();
    apiKeys.createApiKey.mockResolvedValue({
      kind: 'created',
      createdAt: CREATED_AT,
    });
  });

  function create(
    payload: object = {
      name: 'Prod backend',
      scopes: ['writing.grade'],
      allowed_environments: ['production'],
    },
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = KEYS_URL,
  ) {
    return app.inject({ method: 'POST', url, headers, payload });
  }

  function createCall(): CreateOrganizationApiKeyRecordInput {
    const call = apiKeys.createApiKey.mock.calls[0];
    if (call === undefined) {
      throw new Error('createApiKey was not called');
    }
    return call[0];
  }

  it('returns the raw credential once with the durable key metadata', async () => {
    const execute = jest.spyOn(app.get(CommandBus), 'execute');
    const response = await create();

    expect(execute).toHaveBeenCalledWith(
      expect.any(CreateOrganizationApiKeyCommand),
    );
    expect(response.statusCode).toBe(201);
    const body = secretBody(response);
    expect(body.data.api_key).toMatch(/^aihub_prod_[A-Za-z0-9]{43}$/);
    expect(body.data.id).toMatch(/^ak_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(body.data.key_prefix).toMatch(/^aihub_prod_[A-Za-z0-9]{6}$/);
    expect(body).toEqual({
      data: {
        api_key: body.data.api_key,
        id: body.data.id,
        name: 'Prod backend',
        key_prefix: body.data.key_prefix,
        scopes: ['writing.grade'],
        allowed_environments: ['production'],
        status: 'active',
        expires_at: null,
        last_used_at: null,
        created_at: CREATED_AT.toISOString(),
        created_by: null,
        last_rotated_by: null,
      },
      meta: { request_id: REQUEST_ID },
    });
  });

  it.each([['production'], ['sandbox']])(
    'returns a %s key in a body the published response contract accepts',
    async (environment) => {
      const response = await create({
        name: 'Demo key',
        scopes: ['writing.grade', 'speaking.grade'],
        allowed_environments: [environment],
      });

      // The contract is what integrators generate clients from, so a response
      // the published schema rejects is a broken contract, not a passing test.
      // Its credential pattern lists the prefixes literally, so this is also
      // what catches a new prefix that never reached the contract.
      expect(secretBody(response).data.api_key).toMatch(
        new RegExp(
          `^aihub_(${environment === 'sandbox' ? 'sandbox' : 'prod'}_)[A-Za-z0-9]{43}$`,
        ),
      );
    },
  );

  it('derives the display prefix from the raw credential it returns', async () => {
    const response = await create();

    const prefix = secretBody(response).data.key_prefix;
    expect(prefix).toBe(rawCredentialOf(response).slice(0, 17));
  });

  it('marks the credential response uncacheable', async () => {
    const response = await create();

    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('persists only the credential hash, never the raw credential', async () => {
    const response = await create();

    const persisted = createCall();
    const rawKey = rawCredentialOf(response);
    expect(persisted.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(persisted.keyHash).not.toContain(rawKey);
    expect(JSON.stringify(persisted)).not.toContain(rawKey);
    expect(persisted.organizationId).toBe(ORGANIZATION_ID);
    expect(persisted.keyPrefix).toBe(rawKey.slice(0, 17));
  });

  it('creates a key for an organization admin', async () => {
    admission.callerRole = 'admin';

    const response = await create();

    expect(response.statusCode).toBe(201);
  });

  // One literal for every caller outside this route's authority: each case
  // equals it, so no two refusals can differ by status, code, or message.
  it.each<[string, () => void, boolean]>(
    admission.mutationDenialCases(() => {
      apiKeys.createApiKey.mockResolvedValue({
        kind: 'organization_unavailable',
      });
    }),
  )('gives %s the same denial', async (_label, arrange, storeReached) => {
    arrange();

    const response = await create();

    expectAuthorizationDenial(response, {
      message: 'Organization API key creation is forbidden',
      requestId: REQUEST_ID,
    });
    expect(apiKeys.createApiKey.mock.calls.length > 0).toBe(storeReached);
  });

  it('rejects a scope no operation requires', async () => {
    const response = await create({
      name: 'Prod backend',
      scopes: ['billing.admin'],
    });

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(0);
  });

  it('rejects an empty scope list', async () => {
    const response = await create({ name: 'Prod backend', scopes: [] });

    expect(response.statusCode).toBe(400);
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(0);
  });

  it('forwards the entitlements the requested scopes require', async () => {
    await create({
      name: 'Prod backend',
      scopes: ['writing.grade', 'speaking.grade'],
      allowed_environments: ['production'],
    });

    expect(createCall().requiredEntitlements).toEqual(['writing', 'speaking']);
  });

  it('denies a scope the organization is not entitled to', async () => {
    apiKeys.createApiKey.mockResolvedValue({ kind: 'entitlements_missing' });

    const response = await create({
      name: 'Prod backend',
      scopes: ['speaking.grade'],
      allowed_environments: ['production'],
    });

    expect(response.statusCode).toBe(403);
    expectErrorCode(response, 'FORBIDDEN');
  });

  it('denies creation once the organization reaches its active key limit', async () => {
    apiKeys.createApiKey.mockResolvedValue({ kind: 'limit_reached' });

    const response = await create();

    expect(response.statusCode).toBe(403);
    expectErrorCode(response, 'FORBIDDEN');
  });

  it('rejects a Staging-only customer key request', async () => {
    const response = await create({
      name: 'Staging backend',
      scopes: ['writing.grade'],
      allowed_environments: ['staging'],
    });

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
  });

  it.each([
    { name: 'Writing-only', scopes: ['writing.grade'] },
    { name: 'Speaking-only', scopes: ['speaking.grade'] },
    {
      name: 'Writing and Speaking',
      scopes: ['writing.grade', 'speaking.grade'],
    },
  ])('creates a Sandbox $name key', async ({ scopes }) => {
    const response = await create({
      name: 'Sandbox demo key',
      scopes,
      allowed_environments: ['sandbox'],
    });

    expect(response.statusCode).toBe(201);
    const body = secretBody(response);
    expect(body.data.allowed_environments).toEqual(['sandbox']);
    expect(body.data.scopes).toEqual(scopes);
    expect(createCall().allowedEnvironments).toEqual(['sandbox']);
    expect(createCall().scopes).toEqual(scopes);
  });

  it('rejects an environment that is not customer-facing', async () => {
    const response = await create({
      name: 'Sneaky',
      scopes: ['writing.grade'],
      allowed_environments: ['development'],
    });

    expect(response.statusCode).toBe(400);
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(0);
  });

  it.each([
    {
      name: 'combines sandbox with another environment',
      payload: {
        name: 'Sandbox and production',
        scopes: ['writing.grade'],
        allowed_environments: ['sandbox', 'production'],
      },
    },
  ])('rejects a Sandbox key that $name', async ({ payload }) => {
    const response = await create(payload);

    expect(response.statusCode).toBe(400);
    expectErrorCode(response, 'INVALID_REQUEST');
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(0);
  });

  it('rejects an empty environment list', async () => {
    const response = await create({
      name: 'Prod backend',
      scopes: ['writing.grade'],
      allowed_environments: [],
    });

    expect(response.statusCode).toBe(400);
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(0);
  });

  it('stores no expiry when none is requested', async () => {
    await create();

    expect(createCall().expiresAt).toBeNull();
  });

  it('binds the requested expiry to the key', async () => {
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const response = await create({
      name: 'Short lived',
      scopes: ['writing.grade'],
      allowed_environments: ['production'],
      expires_at: expiresAt.toISOString(),
    });

    expect(response.statusCode).toBe(201);
    expect(secretBody(response).data.expires_at).toBe(expiresAt.toISOString());
    expect(createCall().expiresAt).toEqual(expiresAt);
  });

  it('rejects an expiry in the past', async () => {
    const response = await create({
      name: 'Dead on arrival',
      scopes: ['writing.grade'],
      expires_at: new Date(Date.now() - 1_000).toISOString(),
    });

    expect(response.statusCode).toBe(400);
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(0);
  });

  it('rejects an expiry beyond the maximum key lifetime', async () => {
    const response = await create({
      name: 'Forever',
      scopes: ['writing.grade'],
      expires_at: new Date(
        Date.now() + 366 * 24 * 60 * 60 * 1000,
      ).toISOString(),
    });

    expect(response.statusCode).toBe(400);
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(0);
  });

  it('rejects an unknown request property', async () => {
    const response = await create({
      name: 'Prod backend',
      scopes: ['writing.grade'],
      status: 'revoked',
    });

    expect(response.statusCode).toBe(400);
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(0);
  });

  it('rejects an unauthenticated request', async () => {
    const response = await create(
      { name: 'Prod backend', scopes: ['writing.grade'] },
      {},
    );

    expect(response.statusCode).toBe(401);
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(0);
  });

  it('issues a distinct credential on every creation', async () => {
    const first = await create();
    const second = await create();

    expect(secretBody(first).data.api_key).not.toBe(
      secretBody(second).data.api_key,
    );
    expect(secretBody(first).data.id).not.toBe(secretBody(second).data.id);
  });

  it('replays a completed creation without minting a second key or re-disclosing the raw credential', async () => {
    const payload = {
      name: 'Prod backend',
      scopes: ['writing.grade'],
      allowed_environments: ['production'],
    };
    const headers = {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'create-replay-303-1',
    };

    const first = await create(payload, headers);
    const firstBody = secretBody(first);
    expect(first.statusCode).toBe(201);
    expect(first.headers['idempotent-replay']).toBeUndefined();

    const second = await create(payload, headers);
    const secondBody = secretBody(second);

    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replay']).toBe('true');
    expect(second.headers['cache-control']).toBe('no-store');
    expect(secondBody.data.api_key).toBeNull();
    expect(secondBody.data.id).toBe(firstBody.data.id);
    expect(secondBody.data.key_prefix).toBe(firstBody.data.key_prefix);
    expect(secondBody.data.created_at).toBe(firstBody.data.created_at);
    expect(second.body).not.toContain(rawCredentialOf(first));
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(1);

    const stored = await idempotencyRepository.findCompletedMatch({
      organizationId: ORGANIZATION_ID,
      operation: 'organizations.apiKeys.create',
      actorScope: DEFAULT_USER_ID,
      idempotencyKey: 'create-replay-303-1',
      fingerprintHex: createIdempotencyFingerprint({
        organizationId: ORGANIZATION_ID,
        operation: 'organizations.apiKeys.create',
        environment: null,
        actorId: DEFAULT_USER_ID,
        requestBody: payload,
      }),
    });
    expect(stored).toBeDefined();
    expect(JSON.stringify(stored?.responseBody)).not.toContain(
      rawCredentialOf(first),
    );
  });

  it('refuses the same idempotency key with a different body as a conflict', async () => {
    const headers = {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'create-conflict-303-1',
    };
    const first = await create(undefined, headers);
    expect(first.statusCode).toBe(201);

    const second = await create(
      {
        name: 'Other backend',
        scopes: ['writing.grade'],
        allowed_environments: ['production'],
      },
      headers,
    );

    expect(second.statusCode).toBe(409);
    expectErrorCode(second, 'IDEMPOTENCY_CONFLICT');
    expect(second.body).not.toContain(rawCredentialOf(first));
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(1);
  });

  it.each([
    {
      label: 'a caller demoted to member',
      idempotencyKey: 'create-replay-denied-member-303-1',
      arrange: () => {
        admission.callerRole = 'member';
      },
    },
    {
      label: 'a disabled membership',
      idempotencyKey: 'create-replay-denied-disabled-303-1',
      arrange: () => {
        admission.callerStatus = 'disabled';
      },
    },
    {
      label: 'a suspended organization',
      idempotencyKey: 'create-replay-denied-suspended-303-1',
      arrange: () => {
        admission.organizationStatus = 'suspended';
      },
    },
  ])('refuses a replay to $label, disclosing nothing', async (denied) => {
    const headers = {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': denied.idempotencyKey,
    };
    const first = await create(undefined, headers);
    const firstBody = secretBody(first);
    expect(first.statusCode).toBe(201);

    denied.arrange();
    const second = await create(undefined, headers);

    expectAuthorizationDenial(second, {
      message: 'Organization API key creation is forbidden',
      requestId: REQUEST_ID,
    });
    expect(second.body).not.toContain(rawCredentialOf(first));
    expect(second.body).not.toContain(firstBody.data.id);
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(1);
  });

  it('still replays for an owner demoted to admin, whom creation admission admits', async () => {
    const headers = {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'create-replay-admin-303-1',
    };
    const first = await create(undefined, headers);
    const firstBody = secretBody(first);
    expect(first.statusCode).toBe(201);

    admission.callerRole = 'admin';
    const second = await create(undefined, headers);
    const secondBody = secretBody(second);

    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replay']).toBe('true');
    expect(secondBody.data.api_key).toBeNull();
    expect(secondBody.data.id).toBe(firstBody.data.id);
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(1);
  });

  it('replays the as-minted snapshot after the result key is no longer live', async () => {
    const headers = {
      authorization: 'Bearer valid.token.value',
      'idempotency-key': 'create-replay-dead-result-303-1',
    };
    const first = await create(undefined, headers);
    const firstBody = secretBody(first);
    expect(first.statusCode).toBe(201);

    // The minted key has since been revoked or rotated again: the store no
    // longer reports it live and would refuse a fresh write for that caller.
    apiKeys.findApiKeyRecord.mockResolvedValue(undefined);
    apiKeys.listApiKeys.mockResolvedValue([]);
    apiKeys.createApiKey.mockResolvedValue({
      kind: 'caller_not_authorized',
    });

    const second = await create(undefined, headers);

    // Defined outcome (ADR-0038 as amended): the as-minted snapshot with
    // api_key null — no mint, no reactivation, no re-disclosure.
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replay']).toBe('true');
    expect(secretBody(second).data).toEqual({
      ...firstBody.data,
      api_key: null,
    });
    expect(second.body).not.toContain(rawCredentialOf(first));
    expect(apiKeys.createApiKey.mock.calls).toHaveLength(1);
  });
});
