import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { AppModule } from '@/app.module';
import { getMetrics } from '@/common/observability/metrics/metrics';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import { legalAcceptanceRequiredError } from '@/modules/auth/public/legal-acceptance';
import {
  NO_USER_ACCESS_TOKEN_REVOCATIONS,
  verifiedUserAccessToken,
} from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import { userAccountStatus } from '@/modules/auth/testing/stubs/user-account-status.stub';
import { USER_ACCESS_TOKEN_REVOCATION_RECORD } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import {
  USER_ACCESS_TOKEN_VERIFIER,
  type UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyExecutionInput,
  type IdempotencyReplayDecoder,
  type IdempotencyServicePort,
  type IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  CREATE_ORGANIZATION,
  type CreateOrganizationPort,
} from '@/modules/identity/organizations/application/create-organization.port';

const USER_ID = 'usr_01J00000000000000000000000';
const REQUEST_ID = 'req_01J00000000000000000000000';

const storedOrganization = {
  organizationId: 'org_acme',
  name: 'Acme',
  status: 'active',
  role: 'owner',
} as const;

describe('Organization create replay', () => {
  let app: NestFastifyApplication;
  let create: jest.Mocked<CreateOrganizationPort>;
  let idempotency: jest.Mocked<IdempotencyServicePort>;

  beforeAll(async () => {
    create = { create: jest.fn() };
    idempotency = {
      execute: jest.fn(),
    } as jest.Mocked<IdempotencyServicePort>;
    const verifier: UserAccessTokenVerifierPort = {
      verify: async () => verifiedUserAccessToken(USER_ID, 'jti_01'),
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CREATE_ORGANIZATION)
      .useValue(create)
      .overrideProvider(IDEMPOTENCY_SERVICE)
      .useValue(idempotency)
      .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
      .useValue(verifier)
      .overrideProvider(USER_ACCOUNT_REPOSITORY)
      .useValue(userAccountStatus())
      .overrideProvider(USER_ACCESS_TOKEN_REVOCATION_RECORD)
      .useValue(NO_USER_ACCESS_TOKEN_REVOCATIONS)
      .compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => REQUEST_ID }),
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    create.create.mockReset();
    idempotency.execute.mockReset();
  });

  function replayStored(stored: unknown): void {
    idempotency.execute.mockImplementationOnce(
      async (
        _input: IdempotencyExecutionInput,
        _work: IdempotencyWork<unknown>,
        decodeReplay: IdempotencyReplayDecoder<unknown>,
      ) => ({ result: decodeReplay(stored), replay: true }),
    );
  }

  function post(
    path: '/v1' | '/v2' = '/v1',
    payload: object = { name: 'Acme' },
  ) {
    return app.inject({
      method: 'POST',
      url: `${path}/organizations`,
      headers: {
        authorization: 'Bearer valid.token.value',
        'idempotency-key': 'create-1',
      },
      payload,
    });
  }

  function runCreateOnce(): void {
    create.create.mockResolvedValue(storedOrganization);
    idempotency.execute.mockImplementationOnce(async (input, work) => ({
      result: await work({
        signal: input.signal,
        deadlineAt: input.deadlineAt,
      }),
      replay: false,
    }));
  }

  function omissionCount(metrics: string): number {
    return Number(
      metrics.match(
        /aihub_legal_acceptance_omitted_total\{route="organizations_create"\} ([0-9.]+)/,
      )?.[1] ?? 0,
    );
  }

  it('replays a stored body that carries members a newer release added', async () => {
    replayStored({ ...storedOrganization, plan: 'team' });

    const response = await post();

    expect(response.statusCode).toBe(201);
    expect(response.headers['idempotent-replay']).toBe('true');
    expect(response.json<unknown>()).toEqual({
      data: {
        organization: {
          organization_id: 'org_acme',
          name: 'Acme',
          status: 'active',
        },
        role: 'owner',
      },
      meta: { request_id: REQUEST_ID },
    });
    expect(create.create.mock.calls).toHaveLength(0);
  });

  it('still refuses a stored body whose role this release cannot report', async () => {
    replayStored({ ...storedOrganization, role: 'billing_admin' });

    const response = await post();

    expect(response.statusCode).toBe(500);
    expect(create.create.mock.calls).toHaveLength(0);
  });

  it.each(['/v1', '/v2'] as const)(
    '%s forwards the matching terms version to creation and preserves the response shape',
    async (path) => {
      runCreateOnce();
      const response = await post(path, {
        name: 'Acme',
        terms_of_service_version: '2026-01-01-dev',
      });
      expect(response.statusCode).toBe(201);
      expect(response.json<unknown>()).toEqual({
        data: {
          organization: {
            organization_id: 'org_acme',
            name: 'Acme',
            status: 'active',
          },
          role: 'owner',
        },
        meta: { request_id: REQUEST_ID },
      });
      expect(create.create.mock.calls[0]?.[0].termsOfServiceVersion).toBe(
        '2026-01-01-dev',
      );
    },
  );

  it.each(['/v1', '/v2'] as const)(
    '%s completed replay with supplied terms does not record a second acceptance',
    async (path) => {
      const acceptanceWrites: string[] = [];
      runCreateOnce();
      create.create.mockImplementation(async (input) => {
        if (input.termsOfServiceVersion !== undefined) {
          acceptanceWrites.push(input.termsOfServiceVersion);
        }
        return storedOrganization;
      });
      const payload = {
        name: 'Acme',
        terms_of_service_version: '2026-01-01-dev',
      };
      const first = await post(path, payload);
      replayStored(storedOrganization);
      const replay = await post(path, payload);

      expect(first.statusCode).toBe(201);
      expect(replay.statusCode).toBe(201);
      expect(replay.headers['idempotent-replay']).toBe('true');
      expect(create.create.mock.calls).toHaveLength(1);
      expect(acceptanceWrites).toEqual(['2026-01-01-dev']);
    },
  );

  it.each(['/v1', '/v2'] as const)(
    '%s refuses stale terms and counts omitted terms while preserving completed replay behavior',
    async (path) => {
      runCreateOnce();
      create.create.mockRejectedValueOnce(legalAcceptanceRequiredError());
      const stale = await post(path, {
        name: 'Acme',
        terms_of_service_version: 'stale',
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json<unknown>()).toMatchObject({
        error: { code: 'LEGAL_ACCEPTANCE_REQUIRED' },
      });

      const before = omissionCount(await getMetrics());
      runCreateOnce();
      const initial = await post(path, { name: 'Acme' });
      expect(initial.statusCode).toBe(201);
      replayStored(storedOrganization);
      const replay = await post(path, { name: 'Acme' });
      expect(replay.statusCode).toBe(201);
      expect(replay.headers['idempotent-replay']).toBe('true');
      expect(omissionCount(await getMetrics())).toBe(before + 2);
      expect(idempotency.execute.mock.calls.at(-2)?.[0].requestBody).toEqual({
        name: 'Acme',
      });
      expect(idempotency.execute.mock.calls.at(-1)?.[0].requestBody).toEqual({
        name: 'Acme',
      });
      expect(create.create.mock.calls).toHaveLength(2);
    },
  );
});
