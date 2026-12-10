import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';

import { AppModule } from '@/app.module';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import {
  NO_USER_ACCESS_TOKEN_REVOCATIONS,
  verifiedUserAccessToken,
} from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import { userAccountStatus } from '@/modules/auth/testing/stubs/user-account-status.stub';
import { USER_ACCESS_TOKEN_REVOCATION_RECORD } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import {
  USER_ACCESS_TOKEN_ISSUER,
  USER_ACCESS_TOKEN_VERIFIER,
  type UserAccessTokenIssuerPort,
  type UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import {
  type ListOrganizationAuditEventsInput,
  ORGANIZATION_AUDIT_EVENT_READ,
  type OrganizationAuditEventReadPort,
} from '@/modules/identity/audit/application/organization-audit-event-read.port';
import {
  type ListOpenOrganizationInvitationsInput,
  OPEN_ORGANIZATION_INVITATION_RECORD,
  type OpenOrganizationInvitationRecordPort,
} from '@/modules/identity/invitations/application/organization-invitation.port';
import { type OrganizationReadSurface } from '@/modules/identity/membership/application/organization-admission';
import {
  type ListRosterInput,
  ORGANIZATION_MEMBERSHIP,
  type OrganizationMembershipPort,
  type OrganizationMembershipRole,
  type OrganizationMembershipStatus,
} from '@/modules/identity/membership/application/organization-membership.port';
import {
  ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
  type OrganizationIdentityConfigRepositoryPort,
} from '@/modules/identity/organization-identity-configuration/application/organization-identity-config-repository.port';

export const USER_ID = 'usr_01J00000000000000000000000';
export const ORGANIZATION_ID = 'org_acme';
export const REQUEST_ID = 'req_01J00000000000000000000000';

import type { OrganizationStatus } from '@/modules/identity/organizations/application/organization-status.port';

export const ROUTES: Readonly<Record<OrganizationReadSurface, string>> = {
  membership_list: `/v1/organizations/${ORGANIZATION_ID}/members`,
  open_invitations: `/v1/organizations/${ORGANIZATION_ID}/invitations`,
  audit_read: `/v1/organizations/${ORGANIZATION_ID}/audit-events`,
  identity_configuration: `/v1/organizations/${ORGANIZATION_ID}/identity-config`,
};

/** The three surfaces whose admission settles in the application tier. */
export const APPLICATION_TIER: readonly OrganizationReadSurface[] = [
  'open_invitations',
  'audit_read',
  'identity_configuration',
];

export type CallerKind =
  | 'owner of an active Organization'
  | 'admin of an active Organization'
  | 'member of an active Organization'
  | 'a disabled membership'
  | 'a caller outside the Organization'
  | 'an owner of a suspended Organization'
  | 'an admin of a suspended Organization';

export function arrangeCaller(kind: CallerKind): {
  role: OrganizationMembershipRole;
  status: OrganizationMembershipStatus;
  exists: boolean;
  organizationStatus: OrganizationStatus;
} {
  switch (kind) {
    case 'owner of an active Organization':
      return {
        role: 'owner',
        status: 'active',
        exists: true,
        organizationStatus: 'active',
      };
    case 'admin of an active Organization':
      return {
        role: 'admin',
        status: 'active',
        exists: true,
        organizationStatus: 'active',
      };
    case 'member of an active Organization':
      return {
        role: 'member',
        status: 'active',
        exists: true,
        organizationStatus: 'active',
      };
    case 'a disabled membership':
      return {
        role: 'owner',
        status: 'disabled',
        exists: true,
        organizationStatus: 'active',
      };
    case 'a caller outside the Organization':
      return {
        role: 'owner',
        status: 'active',
        exists: false,
        organizationStatus: 'active',
      };
    case 'an owner of a suspended Organization':
      return {
        role: 'owner',
        status: 'active',
        exists: true,
        organizationStatus: 'suspended',
      };
    case 'an admin of a suspended Organization':
      return {
        role: 'admin',
        status: 'active',
        exists: true,
        organizationStatus: 'suspended',
      };
  }
}

export const CALLER_KINDS: readonly CallerKind[] = [
  'owner of an active Organization',
  'admin of an active Organization',
  'member of an active Organization',
  'a disabled membership',
  'a caller outside the Organization',
  'an owner of a suspended Organization',
  'an admin of a suspended Organization',
];

export const EXPECTED: Readonly<
  Record<
    OrganizationReadSurface,
    Readonly<Record<CallerKind, 'read' | 'refused'>>
  >
> = {
  // Not driven through the application tier: its admission settles inside its
  // own query under ADR-0051, and the database lane is where it is covered.
  membership_list: {
    'owner of an active Organization': 'read',
    'admin of an active Organization': 'read',
    'member of an active Organization': 'refused',
    'a disabled membership': 'refused',
    'a caller outside the Organization': 'refused',
    'an owner of a suspended Organization': 'refused',
    'an admin of a suspended Organization': 'refused',
  },
  open_invitations: {
    'owner of an active Organization': 'read',
    'admin of an active Organization': 'read',
    'member of an active Organization': 'refused',
    'a disabled membership': 'refused',
    'a caller outside the Organization': 'refused',
    'an owner of a suspended Organization': 'refused',
    'an admin of a suspended Organization': 'refused',
  },
  audit_read: {
    'owner of an active Organization': 'read',
    'admin of an active Organization': 'read',
    'member of an active Organization': 'refused',
    'a disabled membership': 'refused',
    'a caller outside the Organization': 'refused',
    // ADR-0040: the trail is evidence, and a suspended Organization's owner is
    // the one who needs it.
    'an owner of a suspended Organization': 'read',
    'an admin of a suspended Organization': 'read',
  },
  identity_configuration: {
    'owner of an active Organization': 'read',
    // ADR-0055: an admin manages membership and API keys, but does not hold
    // the Organization's assertion trust anchor.
    'admin of an active Organization': 'refused',
    'member of an active Organization': 'refused',
    'a disabled membership': 'refused',
    'a caller outside the Organization': 'refused',
    'an owner of a suspended Organization': 'refused',
    'an admin of a suspended Organization': 'refused',
  },
};

/**
 * Every surface's refusal text, written out by hand and never read from the
 * policy table. A string edited in the table has to be edited here too, which
 * is the point: the published wording is pinned, not derived.
 */
export const PUBLISHED_REFUSALS: Readonly<
  Record<OrganizationReadSurface, string>
> = {
  membership_list: 'Organization membership list access is forbidden',
  open_invitations: 'Organization invitation access is forbidden',
  audit_read: 'Organization audit access is forbidden',
  identity_configuration:
    'Organization identity configuration access is forbidden',
};
export class OrganizationReadAdmissionHarness {
  app!: NestFastifyApplication;
  membership!: jest.Mocked<OrganizationMembershipPort>;
  invitations!: jest.Mocked<OpenOrganizationInvitationRecordPort>;
  auditEvents!: jest.Mocked<OrganizationAuditEventReadPort>;
  identityConfigs!: jest.Mocked<OrganizationIdentityConfigRepositoryPort>;
  caller: ReturnType<typeof arrangeCaller> = arrangeCaller(
    'owner of an active Organization',
  );

  async init(): Promise<void> {
    this.membership = {
      resolveMembership: jest.fn(async ({ organizationId, userId }) => {
        if (!this.caller.exists) {
          return { kind: 'missing' as const };
        }
        const record = {
          organizationId,
          userId,
          organizationStatus: this.caller.organizationStatus,
          role: this.caller.role,
          status: this.caller.status,
        };
        return this.caller.status === 'active'
          ? { kind: 'active' as const, membership: record }
          : { kind: 'disabled' as const, membership: record };
      }),
      listRoster: jest.fn(async (_input: ListRosterInput) => ({
        organizations: [],
      })),
      changeRole: jest.fn(),
      disable: jest.fn(),
      transfer: jest.fn(),
    };
    this.invitations = {
      listOpenInvitations: jest.fn(
        async (_input: ListOpenOrganizationInvitationsInput) => [],
      ),
    };
    this.auditEvents = {
      listAuditEvents: jest.fn(
        async (_input: ListOrganizationAuditEventsInput) => [],
      ),
    };
    this.identityConfigs = {
      findByOrganizationId: jest.fn(async (_organizationId: string) => null),
      findActiveByOrganizationId: jest.fn(
        async (_organizationId: string) => null,
      ),
      saveForOwner: jest.fn(),
    };

    const tokenIssuer: jest.Mocked<UserAccessTokenIssuerPort> = {
      issue: jest.fn(async (_userId: string) => ({
        token: 'reissued.token.value',
        expiresIn: 900,
      })),
    };
    const verifier: UserAccessTokenVerifierPort = {
      verify: async (token: string) => {
        if (token !== 'valid.token.value') {
          throw new Error('invalid token');
        }
        return verifiedUserAccessToken(USER_ID, 'jti_01');
      },
    };
    const userAccounts = userAccountStatus();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ORGANIZATION_MEMBERSHIP)
      .useValue(this.membership)
      .overrideProvider(OPEN_ORGANIZATION_INVITATION_RECORD)
      .useValue(this.invitations)
      .overrideProvider(ORGANIZATION_AUDIT_EVENT_READ)
      .useValue(this.auditEvents)
      .overrideProvider(ORGANIZATION_IDENTITY_CONFIG_REPOSITORY)
      .useValue(this.identityConfigs)
      .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
      .useValue(verifier)
      .overrideProvider(USER_ACCESS_TOKEN_ISSUER)
      .useValue(tokenIssuer)
      .overrideProvider(USER_ACCOUNT_REPOSITORY)
      .useValue(userAccounts)
      .overrideProvider(USER_ACCESS_TOKEN_REVOCATION_RECORD)
      .useValue(NO_USER_ACCESS_TOKEN_REVOCATIONS)
      .compile();

    this.app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter({ genReqId: () => REQUEST_ID }),
    );
    await this.app.init();
    await this.app.getHttpAdapter().getInstance().ready();
  }

  async close(): Promise<void> {
    await this.app.close();
  }

  reset(): void {
    this.caller = arrangeCaller('owner of an active Organization');
    jest.clearAllMocks();
    this.invitations.listOpenInvitations.mockResolvedValue([]);
    this.auditEvents.listAuditEvents.mockResolvedValue([]);
    this.identityConfigs.findByOrganizationId.mockResolvedValue(null);
  }

  read(surface: OrganizationReadSurface, organizationId = ORGANIZATION_ID) {
    return this.app.inject({
      method: 'GET',
      url: ROUTES[surface].replace(ORGANIZATION_ID, organizationId),
      headers: { authorization: 'Bearer valid.token.value' },
    });
  }
}
