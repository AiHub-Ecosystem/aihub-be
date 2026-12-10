import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { Value } from '@sinclair/typebox/value';

import { AppModule } from '@/app.module';
import {
  CreateOrganizationInvitationResponseSchema,
  ListOpenOrganizationInvitationsResponseSchema,
} from '@/contracts/organization/invitation';
import {
  EMAIL_SENDER,
  type EmailProviderResponse,
  type EmailSenderPort,
} from '@/modules/auth/email-delivery/application/ports/email-sender.port';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { verifiedUserAccessToken } from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import type {
  UserAccessTokenIssuerPort,
  UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import {
  IDEMPOTENCY_SERVICE,
  type IdempotencyExecutionInput,
  type IdempotencyReplayDecoder,
  type IdempotencyServicePort,
  type IdempotencyWork,
} from '@/modules/idempotency/application/idempotency-service.port';
import {
  type CreateOrganizationInvitationInput,
  OPEN_ORGANIZATION_INVITATION_RECORD,
  ORGANIZATION_INVITATION_CREATION_RECORD,
  ORGANIZATION_INVITATION_REVOCATION_RECORD,
  type OpenOrganizationInvitationRecord,
  type OpenOrganizationInvitationRecordPort,
  type OrganizationInvitationCreationRecordPort,
  type OrganizationInvitationRevocationRecordPort,
  type RevokeOrganizationInvitationInput,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import {
  type ListRosterInput,
  ORGANIZATION_MEMBERSHIP,
  type OrganizationMembershipPort,
  type OrganizationMembershipRole,
  type OrganizationMembershipStatus,
} from '@/modules/identity/membership/application/organization-membership.port';
import type { OrganizationStatus } from '@/modules/identity/organizations/application/organization-status.port';
import {
  applyTestAuthModuleOverrides,
  createTestAuthMocks,
  initOrganizationTestApp,
} from '@/modules/identity/testing/organization-admission.spec-support';

export const USER_ID = 'usr_01J00000000000000000000000';
export const ORGANIZATION_ID = 'org_acme';
export const REQUEST_ID = 'req_01J00000000000000000000000';
export const INVITE_URL = `/v1/organizations/${ORGANIZATION_ID}/invitations`;
export const INVITATION_ID = 'oiv_01J00000000000000000000000';
export const REVOKE_URL = `${INVITE_URL}/${INVITATION_ID}`;

export type CallerOverride = {
  readonly role?: OrganizationMembershipRole;
  readonly membershipExists?: boolean;
  readonly status?: OrganizationMembershipStatus;
  readonly organization?: OrganizationStatus;
};

export function createdInvitationBody(response: { json(): unknown }) {
  return Value.Parse(
    CreateOrganizationInvitationResponseSchema,
    response.json(),
  );
}

export function invitationListBody(response: { json(): unknown }) {
  return Value.Parse(
    ListOpenOrganizationInvitationsResponseSchema,
    response.json(),
  );
}

export function expectErrorCode(
  response: { json(): unknown },
  code: string,
): void {
  expect(response.json()).toMatchObject({ error: { code } });
}

export function expectError(
  response: { json(): unknown },
  error: object,
): void {
  expect(response.json()).toMatchObject({ error });
}

export class RateLimiterFake implements AuthRateLimiterPort {
  allowed = true;

  async check(): Promise<{ readonly allowed: boolean }> {
    return { allowed: this.allowed };
  }

  async consume(
    _input: Parameters<AuthRateLimiterPort['consume']>[0],
  ): Promise<{ readonly allowed: boolean; readonly retryAfterMs?: number }> {
    return this.allowed
      ? { allowed: true }
      : { allowed: false, retryAfterMs: 12_345 };
  }
}

export class OrganizationInvitationHarness {
  app!: NestFastifyApplication;
  invitations!: jest.Mocked<
    OrganizationInvitationCreationRecordPort &
      OpenOrganizationInvitationRecordPort &
      OrganizationInvitationRevocationRecordPort
  >;
  membership!: jest.Mocked<OrganizationMembershipPort>;
  emailSender!: jest.Mocked<EmailSenderPort>;
  tokenIssuer!: jest.Mocked<UserAccessTokenIssuerPort>;
  idempotency!: jest.Mocked<IdempotencyServicePort>;
  rateLimiter!: RateLimiterFake;
  verifiedTokens: string[] = [];
  callerRole: OrganizationMembershipRole = 'owner';
  callerStatus: OrganizationMembershipStatus = 'active';
  callerMembershipExists = true;
  organizationStatus: OrganizationStatus = 'active';

  async init(): Promise<void> {
    this.membership = {
      resolveMembership: jest.fn(async ({ organizationId, userId }) => {
        if (!this.callerMembershipExists) {
          return { kind: 'missing' as const };
        }
        const record = {
          userId,
          organizationId,
          status: this.callerStatus,
          role: this.callerRole,
          organizationStatus: this.organizationStatus,
        };
        return this.callerStatus === 'active'
          ? { membership: record, kind: 'active' as const }
          : { membership: record, kind: 'disabled' as const };
      }),
      listRoster: jest.fn(async (_input: ListRosterInput) => ({
        organizations: [],
      })),
      changeRole: jest.fn(),
      disable: jest.fn(),
      transfer: jest.fn(),
    };
    this.invitations = {
      createInvitation: jest.fn(
        async (_input: CreateOrganizationInvitationInput) =>
          ({ kind: 'created' }) as const,
      ),
      listOpenInvitations: jest.fn(
        async (
          _input,
        ): Promise<readonly OpenOrganizationInvitationRecord[]> => [],
      ),
      revokeInvitation: jest.fn(
        async (_input: RevokeOrganizationInvitationInput) => ({
          kind: 'closed' as const,
        }),
      ),
    };
    this.emailSender = {
      send: jest.fn(
        async (
          _message: Parameters<EmailSenderPort['send']>[0],
        ): Promise<EmailProviderResponse> => ({
          status: 202,
          retryAfter: undefined,
        }),
      ),
    };

    this.idempotency = {
      execute: jest.fn(),
    } as jest.Mocked<IdempotencyServicePort>;
    this.rateLimiter = new RateLimiterFake();
    this.verifiedTokens = [];
    const verifier: UserAccessTokenVerifierPort = {
      verify: async (token: string) => {
        this.verifiedTokens.push(token);
        if (token !== 'valid.token.value') {
          throw new Error('invalid token');
        }
        return verifiedUserAccessToken(USER_ID, 'jti_01');
      },
    };

    const authMocks = createTestAuthMocks({ verifier });
    this.tokenIssuer = authMocks.tokenIssuer;

    const moduleBuilder = Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ORGANIZATION_INVITATION_CREATION_RECORD)
      .useValue(this.invitations)
      .overrideProvider(OPEN_ORGANIZATION_INVITATION_RECORD)
      .useValue(this.invitations)
      .overrideProvider(ORGANIZATION_INVITATION_REVOCATION_RECORD)
      .useValue(this.invitations)
      .overrideProvider(ORGANIZATION_MEMBERSHIP)
      .useValue(this.membership)
      .overrideProvider(EMAIL_SENDER)
      .useValue(this.emailSender)
      .overrideProvider(AUTH_RATE_LIMITER)
      .useValue(this.rateLimiter)
      .overrideProvider(IDEMPOTENCY_SERVICE)
      .useValue(this.idempotency);

    applyTestAuthModuleOverrides(moduleBuilder, { authMocks });
    const moduleRef = await moduleBuilder.compile();
    this.app = await initOrganizationTestApp(moduleRef, {
      requestId: REQUEST_ID,
    });
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  reset(): void {
    this.callerRole = 'owner';
    this.callerStatus = 'active';
    this.callerMembershipExists = true;
    this.organizationStatus = 'active';
    jest.clearAllMocks();
    this.rateLimiter.allowed = true;
    this.verifiedTokens = [];
    this.invitations.createInvitation.mockResolvedValue({
      kind: 'created',
    });
    this.invitations.listOpenInvitations.mockResolvedValue([]);
    this.invitations.revokeInvitation.mockResolvedValue({ kind: 'closed' });
    this.idempotency.execute.mockImplementation(
      async <T>(
        input: IdempotencyExecutionInput,
        work: IdempotencyWork<T>,
        _decodeReplay: IdempotencyReplayDecoder<T>,
      ) => ({
        result: await work({
          signal: input.signal,
          deadlineAt: input.deadlineAt,
        }),
        replay: false,
      }),
    );
  }

  invite(
    payload: object = { email: 'invitee@example.com', role: 'member' },
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = INVITE_URL,
  ) {
    return this.app.inject({ method: 'POST', url, headers, payload });
  }

  list(
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = INVITE_URL,
  ) {
    return this.app.inject({ method: 'GET', url, headers });
  }

  revoke(
    headers: Record<string, string> = {
      authorization: 'Bearer valid.token.value',
    },
    url = REVOKE_URL,
  ) {
    return this.app.inject({ method: 'DELETE', url, headers });
  }

  createInvitationCall(): CreateOrganizationInvitationInput {
    const call = this.invitations.createInvitation.mock.calls[0];
    if (call === undefined) {
      throw new Error('createInvitation was not called');
    }
    return call[0];
  }
}
