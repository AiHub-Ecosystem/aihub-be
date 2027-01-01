import { Logger, Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { CqrsModule } from '@nestjs/cqrs';

import {
  OPAQUE_TOKEN_BINDINGS,
  opaqueTokenIssuer,
} from '@/common/security/opaque-token-issuer';
import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import { AuthModule } from '@/modules/auth/auth.module';
import {
  EMAIL_NOTICE_RESOLVERS,
  type EmailNoticeResolvers,
} from '@/modules/auth/email-delivery/application/ports/email-delivery-request.port';
import {
  EMAIL_OUTBOX,
  type EmailOutboxPort,
} from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { GatewayModule } from '@/modules/gateway/gateway.module';
import {
  SANDBOX_DISPATCH_BUDGET,
  type SandboxDispatchBudgetPort,
} from '@/modules/gateway/public/sandbox-dispatch-budget';
import { IdempotencyModule } from '@/modules/idempotency/idempotency.module';
import {
  CONTROL_PLANE_PRISMA_CLIENT,
  CONTROL_PLANE_READ_PRISMA_CLIENT,
  type PrismaClientHolder,
} from '@/modules/persistence/persistence.module';
import {
  END_USER_ERASURE_REQUESTS,
  type EndUserErasureRequestsPort,
} from '@/modules/privacy/application/end-user-erasure-requests.port';
import {
  PrivacyModule,
  createEndUserErasureRequests,
} from '@/modules/privacy/privacy.module';
import {
  RUNTIME_CONNECTION_CONFIGURATION,
  type RuntimeConnectionConfigurationPort,
} from '@/modules/secrets/application/runtime-connection-configuration.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import {
  IDENTITY_POSTGRES_READINESS,
  type IdentityPostgresReadiness,
} from './public/postgres-readiness';
import {
  REQUEST_ENVIRONMENT_CONFIG,
  type RequestEnvironmentConfig,
} from './shared/application/request-environment-config.port';

import { ApiKeyAuthenticator } from './api-keys/application/authentication/api-key-authenticator';
import {
  API_KEY_AUTHENTICATOR,
  API_KEY_CACHE,
  API_KEY_REPOSITORY,
  AUTH_FAILURE_COUNTER,
  type ApiKeyCachePort,
  type ApiKeyRepositoryPort,
  type AuthFailureCounterPort,
} from './api-keys/application/authentication/api-key-authenticator.port';
import { CreateOrganizationApiKey } from './api-keys/application/manage/create-organization-api-key';
import { CREATE_ORGANIZATION_API_KEY } from './api-keys/application/manage/create-organization-api-key.port';
import { ListOrganizationApiKeys } from './api-keys/application/manage/list-organization-api-keys';
import { LIST_ORGANIZATION_API_KEYS } from './api-keys/application/manage/list-organization-api-keys.port';
import { RevokeOrganizationApiKey } from './api-keys/application/manage/revoke-organization-api-key';
import { REVOKE_ORGANIZATION_API_KEY } from './api-keys/application/manage/revoke-organization-api-key.port';
import { RotateOrganizationApiKey } from './api-keys/application/manage/rotate-organization-api-key';
import { ROTATE_ORGANIZATION_API_KEY } from './api-keys/application/manage/rotate-organization-api-key.port';
import {
  ORGANIZATION_API_KEY,
  type OrganizationApiKeyPort,
} from './api-keys/application/organization-api-key.port';
import { PostgresApiKeyRepository } from './api-keys/infrastructure/postgres-api-key.repository';
import { PostgresOrganizationApiKeyRepository } from './api-keys/infrastructure/postgres-organization-api-key.repository';
import { ApiKeyUserIdentityGuard } from './api-keys/presentation/guards/api-key-user-identity.guard';
import { ApiKeyGuard } from './api-keys/presentation/guards/api-key.guard';
import { PracticeContentApiKeyGuard } from './api-keys/presentation/guards/practice-content-api-key.guard';
import { SandboxApiKeyGuard } from './api-keys/presentation/guards/sandbox-api-key.guard';
import { SandboxDemoKeyValidationGuard } from './api-keys/presentation/guards/sandbox-demo-key-validation.guard';
import { OrganizationApiKeyController } from './api-keys/presentation/organization-api-key/organization-api-key.controller';
import {
  AuthorizeCreateOrganizationApiKeyHandler,
  AuthorizeRotateOrganizationApiKeyHandler,
  CreateOrganizationApiKeyHandler,
  ListOrganizationApiKeysHandler,
  RevokeOrganizationApiKeyHandler,
  RotateOrganizationApiKeyHandler,
} from './api-keys/presentation/organization-api-key/organization-api-key.cqrs';
import {
  ORGANIZATION_AUDIT_EVENT_READ,
  type OrganizationAuditEventReadPort,
} from './audit/application/organization-audit-event-read.port';
import { ReadOrganizationAuditEvents } from './audit/application/read-organization-audit-events';
import { READ_ORGANIZATION_AUDIT_EVENTS } from './audit/application/read-organization-audit-events.port';
import { PostgresOrganizationAuditReadRepository } from './audit/infrastructure/postgres-organization-audit-read.repository';
import { OrganizationAuditEventController } from './audit/presentation/organization-audit-event.controller';
import { EndUserErasureController } from './end-user-erasure/presentation/end-user-erasure.controller';
import { AcceptOrganizationInvitation } from './invitations/application/issuing/accept-organization-invitation';
import { ACCEPT_ORGANIZATION_INVITATION } from './invitations/application/issuing/accept-organization-invitation.port';
import { InviteOrganizationMember } from './invitations/application/issuing/invite-organization-member';
import { INVITE_ORGANIZATION_MEMBER } from './invitations/application/issuing/invite-organization-member.port';
import {
  ORGANIZATION_INVITE_TOKEN,
  type OrganizationInviteTokenPort,
} from './invitations/application/issuing/organization-invite-token.port';
import { ListOpenOrganizationInvitations } from './invitations/application/management/list-open-organization-invitations';
import { LIST_OPEN_ORGANIZATION_INVITATIONS } from './invitations/application/management/list-open-organization-invitations.port';
import { RevokeOrganizationInvitation } from './invitations/application/management/revoke-organization-invitation';
import { REVOKE_ORGANIZATION_INVITATION } from './invitations/application/management/revoke-organization-invitation.port';
import {
  OPEN_ORGANIZATION_INVITATION_RECORD,
  ORGANIZATION_INVITATION_ACCEPTANCE_RECORD,
  ORGANIZATION_INVITATION_CREATION_RECORD,
  ORGANIZATION_INVITATION_REVOCATION_RECORD,
  type OpenOrganizationInvitationRecordPort,
  type OrganizationInvitationAcceptanceRecordPort,
  type OrganizationInvitationCreationRecordPort,
  type OrganizationInvitationRevocationRecordPort,
} from './invitations/application/organization-invitation.port';
import { PostgresOrganizationInvitationAcceptRepository } from './invitations/infrastructure/postgres-organization-invitation-accept.repository';
import { PostgresOrganizationInvitationCreateRepository } from './invitations/infrastructure/postgres-organization-invitation-create.repository';
import { PostgresOrganizationInvitationReadRepository } from './invitations/infrastructure/postgres-organization-invitation-read.repository';
import { PostgresOrganizationInvitationRevokeRepository } from './invitations/infrastructure/postgres-organization-invitation-revoke.repository';
import { InvitationCredentialsModule } from './invitations/invitation-credentials.module';
import { OrganizationInvitationController } from './invitations/presentation/organization-invitation.controller';
import { ListOrganizationMemberships } from './membership/application/list-organization-memberships';
import { ManageOrganizationMembership } from './membership/application/manage-organization-membership';
import {
  ORGANIZATION_MANAGER_WRITE_AUTHORITY,
  type OrganizationManagerWriteAuthorityPort,
} from './membership/application/organization-manager-write-authority.port';
import {
  ORGANIZATION_MEMBERSHIP_LIST,
  type OrganizationMembershipListPort,
} from './membership/application/organization-membership-list.port';
import {
  ORGANIZATION_MEMBERSHIP_MUTATION,
  type OrganizationMembershipMutationPort,
} from './membership/application/organization-membership-mutation.port';
import {
  ORGANIZATION_MEMBERSHIP,
  type OrganizationMembershipPort,
} from './membership/application/organization-membership.port';
import { PostgresOrganizationManagerWriteAuthority } from './membership/infrastructure/postgres-organization-manager-write-authority';
import { PostgresOrganizationMembershipRepository } from './membership/infrastructure/postgres-organization-membership.repository';
import { OrganizationMembershipController } from './membership/presentation/organization-membership.controller';
import { PostgresApiKeyNearExpiryNotices } from './notifications/infrastructure/postgres-api-key-near-expiry-notices';
import {
  ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
  type OrganizationIdentityConfigRepositoryPort,
} from './organization-identity-configuration/application/organization-identity-config-repository.port';
import { ReadOrganizationIdentityConfig } from './organization-identity-configuration/application/read-organization-identity-config';
import { READ_ORGANIZATION_IDENTITY_CONFIG } from './organization-identity-configuration/application/read-organization-identity-config.port';
import { SetOrganizationIdentityConfig } from './organization-identity-configuration/application/set-organization-identity-config';
import { SET_ORGANIZATION_IDENTITY_CONFIG } from './organization-identity-configuration/application/set-organization-identity-config.port';
import { PostgresOrganizationIdentityConfigRepository } from './organization-identity-configuration/infrastructure/postgres-organization-identity-config.repository';
import { IdentityConfigSaveGuard } from './organization-identity-configuration/presentation/identity-config-save.guard';
import { OrganizationIdentityConfigController } from './organization-identity-configuration/presentation/organization-identity-config.controller';
import {
  CreateOrganization,
  selfServeOrganizationTerms,
} from './organizations/application/create-organization';
import { CREATE_ORGANIZATION } from './organizations/application/create-organization.port';
import {
  ORGANIZATION_CREATION_RECORD,
  type OrganizationCreationRecordPort,
} from './organizations/application/organization-creation-record.port';
import {
  ORGANIZATION_RENAME_RECORD,
  type OrganizationRenameRecordPort,
} from './organizations/application/organization-rename-record.port';
import { RenameOrganization } from './organizations/application/rename-organization';
import { RENAME_ORGANIZATION } from './organizations/application/rename-organization.port';
import { PostgresOrganizationCreationRepository } from './organizations/infrastructure/postgres-organization-creation.repository';
import { PostgresOrganizationRenameRepository } from './organizations/infrastructure/postgres-organization-rename.repository';
import { OrganizationController } from './organizations/presentation/organization.controller';
import {
  IssueSandboxTrial,
  SANDBOX_TRIAL_ISSUER,
} from './sandbox-trial/application/issue-sandbox-trial';
import { PostgresSandboxTrialRepository } from './sandbox-trial/infrastructure/postgres-sandbox-trial.repository';
import { SandboxTrialController } from './sandbox-trial/presentation/sandbox-trial.controller';
import { SandboxTrialDispatchModule } from './sandbox-trial/sandbox-trial-dispatch.module';
import {
  ORGANIZATION_AUDIT_RECORDER,
  type OrganizationAuditRecorderPort,
} from './shared/application/organization-audit-recorder.port';
import { PostgresOrganizationAuditRecorder } from './shared/infrastructure/postgres-organization-audit-recorder';
import { PostgresOrganizationErasureAccess } from './shared/infrastructure/postgres-organization-erasure-access';
import { createIdentityTransactionRunner } from './shared/infrastructure/postgres/postgres-identity.client';
import { RedisAuthFailureCounter } from './shared/infrastructure/redis/redis-auth-failure-counter';
import { RedisIdentityStore } from './shared/infrastructure/redis/redis-identity.store';
import { SandboxManagementGuard } from './shared/presentation/sandbox-management.guard';
import { UserIdentityGuard } from './shared/presentation/user-identity/user-identity.guard';
import {
  JWKS_CACHE,
  type JwksCachePort,
} from './user-assertions/application/jwks-cache.port';
import {
  JWKS_KEY_PROVIDER,
  type JwksKeyProviderPort,
} from './user-assertions/application/jwks-key-provider.port';
import { MintSandboxAssertion } from './user-assertions/application/sandbox/mint-sandbox-assertion';
import { SANDBOX_ASSERTION_MINTER } from './user-assertions/application/sandbox/sandbox-assertion-minter.port';
import { SANDBOX_ASSERTION_POLICY } from './user-assertions/application/sandbox/sandbox-assertion-policy.port';
import {
  SANDBOX_ASSERTION_SIGNER,
  type SandboxAssertionSignerPort,
} from './user-assertions/application/sandbox/sandbox-assertion-signer.port';
import { ValidateSandboxDemoKey } from './user-assertions/application/sandbox/validate-sandbox-demo-key';
import {
  USER_ASSERTION_CRYPTO,
  type UserAssertionCryptoPort,
} from './user-assertions/application/user-assertion-crypto.port';
import {
  USER_ASSERTION_FAILURE_BUDGET,
  type UserAssertionFailureBudgetPort,
} from './user-assertions/application/user-assertion-failure-budget.port';
import {
  USER_ASSERTION_REPLAY_MARKER,
  type UserAssertionReplayMarkerPort,
} from './user-assertions/application/user-assertion-replay-marker.port';
import { UserAssertionVerifier } from './user-assertions/application/user-assertion-verifier';
import { UserIdentityResolver } from './user-assertions/application/user-identity-resolver';
import { USER_IDENTITY_RESOLVER } from './user-assertions/application/user-identity-resolver.port';
import { EnvSandboxAssertionPolicy } from './user-assertions/infrastructure/env-sandbox-assertion-policy';
import { JoseSandboxAssertionSigner } from './user-assertions/infrastructure/jose-sandbox-assertion-signer';
import { JoseUserAssertionCrypto } from './user-assertions/infrastructure/jose-user-assertion-crypto';
import { JwksKeyProvider } from './user-assertions/infrastructure/jwks/jwks-key-provider';
import { readSandboxSigningMaterial } from './user-assertions/infrastructure/sandbox-assertion.config';
import { SandboxAssertionController } from './user-assertions/presentation/sandbox-assertion.controller';
import { SandboxDemoKeyValidationController } from './user-assertions/presentation/sandbox-demo-key-validation.controller';

const IDENTITY_TRANSACTION_CLIENT = Symbol('IDENTITY_TRANSACTION_CLIENT');
const API_KEY_NEAR_EXPIRY_NOTICES = Symbol('API_KEY_NEAR_EXPIRY_NOTICES');
const IDENTITY_READ_CLIENT = Symbol('IDENTITY_READ_CLIENT');
const apiKeyAuthenticatorLogger = new Logger('ApiKeyAuthenticator');
type IdentityTransactionClient = ReturnType<
  typeof createIdentityTransactionRunner
>;

@Module({
  // `RateLimitGuard` on the sandbox route consumes the gateway's rate limiter.
  imports: [
    CqrsModule.forRoot(),
    RuntimeConfigurationModule,
    SecretsModule,
    AuthModule,
    GatewayModule,
    InvitationCredentialsModule,
    SandboxTrialDispatchModule,
    IdempotencyModule,
    PrivacyModule,
  ],
  controllers: [
    SandboxAssertionController,
    SandboxDemoKeyValidationController,
    SandboxTrialController,
    OrganizationController,
    OrganizationMembershipController,
    OrganizationInvitationController,
    OrganizationApiKeyController,
    OrganizationAuditEventController,
    OrganizationIdentityConfigController,
    EndUserErasureController,
  ],
  providers: [
    {
      provide: REQUEST_ENVIRONMENT_CONFIG,
      inject: [appConfig.KEY],
      useFactory: (
        configuration: ConfigType<typeof appConfig>,
      ): RequestEnvironmentConfig => configuration,
    },
    SandboxManagementGuard,
    IdentityConfigSaveGuard,
    AuthorizeCreateOrganizationApiKeyHandler,
    CreateOrganizationApiKeyHandler,
    ListOrganizationApiKeysHandler,
    RevokeOrganizationApiKeyHandler,
    AuthorizeRotateOrganizationApiKeyHandler,
    RotateOrganizationApiKeyHandler,
    {
      provide: IDENTITY_TRANSACTION_CLIENT,
      inject: [CONTROL_PLANE_PRISMA_CLIENT],
      useFactory: (controlPlane: PrismaClientHolder) =>
        createIdentityTransactionRunner(controlPlane.prisma),
    },
    {
      provide: IDENTITY_READ_CLIENT,
      inject: [
        IDENTITY_TRANSACTION_CLIENT,
        CONTROL_PLANE_READ_PRISMA_CLIENT,
        appConfig.KEY,
      ],
      useFactory: (
        writer: IdentityTransactionClient,
        sandboxControlPlane: PrismaClientHolder,
        configuration: ConfigType<typeof appConfig>,
      ): IdentityTransactionClient =>
        // Sandbox reaches the production primary through its restricted login.
        configuration.AIHUB_RUNTIME_DATABASE_SCOPE === 'sandbox'
          ? createIdentityTransactionRunner(sandboxControlPlane.prisma)
          : writer,
    },
    // Auth dispatches the near-expiry notice but cannot import this module, so
    // the resolver is handed to Auth's slot when it is built (ADR-0120).
    {
      provide: API_KEY_NEAR_EXPIRY_NOTICES,
      inject: [
        IDENTITY_TRANSACTION_CLIENT,
        EMAIL_OUTBOX,
        EMAIL_NOTICE_RESOLVERS,
      ],
      useFactory: (
        client: IdentityTransactionClient,
        emailOutbox: EmailOutboxPort,
        notices: EmailNoticeResolvers,
      ): PostgresApiKeyNearExpiryNotices => {
        const resolver = new PostgresApiKeyNearExpiryNotices(
          client,
          emailOutbox,
        );
        notices.apiKeyNearExpiry = resolver;
        return resolver;
      },
    },
    {
      provide: IDENTITY_POSTGRES_READINESS,
      inject: [CONTROL_PLANE_PRISMA_CLIENT, CONTROL_PLANE_READ_PRISMA_CLIENT],
      useFactory: (
        controlPlane: PrismaClientHolder,
        controlPlaneRead: PrismaClientHolder,
      ): IdentityPostgresReadiness => ({
        checkControlPlaneWrite: async (timeoutMs) =>
          controlPlane.checkConnection(timeoutMs),
        checkControlPlaneRead: async (timeoutMs) =>
          controlPlaneRead.checkConnection(timeoutMs),
      }),
    },
    {
      provide: API_KEY_REPOSITORY,
      inject: [IDENTITY_READ_CLIENT, IDENTITY_TRANSACTION_CLIENT],
      useFactory: (
        readClient: IdentityTransactionClient,
        writeClient: IdentityTransactionClient,
      ) => new PostgresApiKeyRepository(readClient, writeClient),
    },
    {
      provide: ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
      useFactory: (
        client: IdentityTransactionClient,
        readClient: IdentityTransactionClient,
      ): OrganizationIdentityConfigRepositoryPort =>
        new PostgresOrganizationIdentityConfigRepository(client, readClient),
      inject: [IDENTITY_TRANSACTION_CLIENT, IDENTITY_READ_CLIENT],
    },
    {
      provide: ORGANIZATION_MEMBERSHIP,
      inject: [IDENTITY_TRANSACTION_CLIENT],
      useFactory: (
        client: IdentityTransactionClient,
      ): OrganizationMembershipPort =>
        new PostgresOrganizationMembershipRepository(client),
    },
    {
      provide: ORGANIZATION_MANAGER_WRITE_AUTHORITY,
      useClass: PostgresOrganizationManagerWriteAuthority,
    },
    {
      provide: ORGANIZATION_MEMBERSHIP_LIST,
      useExisting: ORGANIZATION_MEMBERSHIP,
    },
    {
      provide: ListOrganizationMemberships,
      useFactory: (membership: OrganizationMembershipListPort) =>
        new ListOrganizationMemberships(membership),
      inject: [ORGANIZATION_MEMBERSHIP_LIST],
    },
    {
      provide: ORGANIZATION_MEMBERSHIP_MUTATION,
      useFactory: (
        membership: OrganizationMembershipPort,
      ): OrganizationMembershipMutationPort =>
        new ManageOrganizationMembership(membership),
      inject: [ORGANIZATION_MEMBERSHIP],
    },
    {
      provide: ORGANIZATION_CREATION_RECORD,
      inject: [IDENTITY_TRANSACTION_CLIENT],
      useFactory: (
        client: IdentityTransactionClient,
      ): OrganizationCreationRecordPort =>
        new PostgresOrganizationCreationRepository(client),
    },
    {
      provide: CREATE_ORGANIZATION,
      inject: [ORGANIZATION_CREATION_RECORD, appConfig.KEY],
      useFactory: (
        organizations: OrganizationCreationRecordPort,
        configuration: ConfigType<typeof appConfig>,
      ) =>
        new CreateOrganization(organizations, selfServeOrganizationTerms(), {
          termsOfService: configuration.AIHUB_TERMS_VERSION,
          privacyPolicy: configuration.AIHUB_PRIVACY_POLICY_VERSION,
        }),
    },
    {
      provide: ORGANIZATION_RENAME_RECORD,
      inject: [IDENTITY_TRANSACTION_CLIENT],
      useFactory: (
        client: IdentityTransactionClient,
      ): OrganizationRenameRecordPort =>
        new PostgresOrganizationRenameRepository(client),
    },
    {
      provide: RENAME_ORGANIZATION,
      useFactory: (organizations: OrganizationRenameRecordPort) =>
        new RenameOrganization(organizations),
      inject: [ORGANIZATION_RENAME_RECORD],
    },
    {
      provide: ORGANIZATION_API_KEY,
      inject: [IDENTITY_TRANSACTION_CLIENT],
      useFactory: (client: IdentityTransactionClient): OrganizationApiKeyPort =>
        new PostgresOrganizationApiKeyRepository(client),
    },
    {
      provide: CREATE_ORGANIZATION_API_KEY,
      useFactory: (
        membership: OrganizationMembershipPort,
        apiKeys: OrganizationApiKeyPort,
      ) => new CreateOrganizationApiKey(membership, apiKeys),
      inject: [ORGANIZATION_MEMBERSHIP, ORGANIZATION_API_KEY],
    },
    {
      provide: ORGANIZATION_AUDIT_EVENT_READ,
      inject: [IDENTITY_READ_CLIENT],
      useFactory: (
        client: IdentityTransactionClient,
      ): OrganizationAuditEventReadPort =>
        new PostgresOrganizationAuditReadRepository(client),
    },
    {
      provide: READ_ORGANIZATION_AUDIT_EVENTS,
      useFactory: (
        membership: OrganizationMembershipPort,
        auditEvents: OrganizationAuditEventReadPort,
      ) => new ReadOrganizationAuditEvents(membership, auditEvents),
      inject: [ORGANIZATION_MEMBERSHIP, ORGANIZATION_AUDIT_EVENT_READ],
    },
    {
      provide: READ_ORGANIZATION_IDENTITY_CONFIG,
      useFactory: (
        membership: OrganizationMembershipPort,
        configs: OrganizationIdentityConfigRepositoryPort,
      ) => new ReadOrganizationIdentityConfig(membership, configs),
      inject: [
        ORGANIZATION_MEMBERSHIP,
        ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
      ],
    },
    {
      provide: SET_ORGANIZATION_IDENTITY_CONFIG,
      useFactory: (
        membership: OrganizationMembershipPort,
        configs: OrganizationIdentityConfigRepositoryPort,
        keys: JwksKeyProviderPort,
        cache: JwksCachePort,
      ) => new SetOrganizationIdentityConfig(membership, configs, keys, cache),
      inject: [
        ORGANIZATION_MEMBERSHIP,
        ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
        JWKS_KEY_PROVIDER,
        JWKS_CACHE,
      ],
    },
    {
      provide: LIST_ORGANIZATION_API_KEYS,
      useFactory: (
        membership: OrganizationMembershipPort,
        apiKeys: OrganizationApiKeyPort,
      ) => new ListOrganizationApiKeys(membership, apiKeys),
      inject: [ORGANIZATION_MEMBERSHIP, ORGANIZATION_API_KEY],
    },
    {
      provide: ROTATE_ORGANIZATION_API_KEY,
      useFactory: (
        membership: OrganizationMembershipPort,
        apiKeys: OrganizationApiKeyPort,
        cache: ApiKeyCachePort,
      ) => new RotateOrganizationApiKey(membership, apiKeys, cache),
      inject: [ORGANIZATION_MEMBERSHIP, ORGANIZATION_API_KEY, API_KEY_CACHE],
    },
    {
      provide: REVOKE_ORGANIZATION_API_KEY,
      useFactory: (
        membership: OrganizationMembershipPort,
        apiKeys: OrganizationApiKeyPort,
        cache: ApiKeyCachePort,
      ) => new RevokeOrganizationApiKey(membership, apiKeys, cache),
      inject: [ORGANIZATION_MEMBERSHIP, ORGANIZATION_API_KEY, API_KEY_CACHE],
    },
    {
      provide: ORGANIZATION_INVITATION_CREATION_RECORD,
      useFactory: (
        client: IdentityTransactionClient,
        emailOutbox: EmailOutboxPort,
      ): OrganizationInvitationCreationRecordPort =>
        new PostgresOrganizationInvitationCreateRepository(client, emailOutbox),
      inject: [IDENTITY_TRANSACTION_CLIENT, EMAIL_OUTBOX],
    },
    {
      provide: OPEN_ORGANIZATION_INVITATION_RECORD,
      useFactory: (
        client: IdentityTransactionClient,
      ): OpenOrganizationInvitationRecordPort =>
        new PostgresOrganizationInvitationReadRepository(client),
      inject: [IDENTITY_TRANSACTION_CLIENT],
    },
    {
      provide: ORGANIZATION_INVITATION_REVOCATION_RECORD,
      useFactory: (
        client: IdentityTransactionClient,
      ): OrganizationInvitationRevocationRecordPort =>
        new PostgresOrganizationInvitationRevokeRepository(client),
      inject: [IDENTITY_TRANSACTION_CLIENT],
    },
    {
      provide: ORGANIZATION_INVITATION_ACCEPTANCE_RECORD,
      useFactory: (
        client: IdentityTransactionClient,
      ): OrganizationInvitationAcceptanceRecordPort =>
        new PostgresOrganizationInvitationAcceptRepository(client),
      inject: [IDENTITY_TRANSACTION_CLIENT],
    },
    {
      provide: ORGANIZATION_INVITE_TOKEN,
      useFactory: (): OrganizationInviteTokenPort =>
        opaqueTokenIssuer(
          OPAQUE_TOKEN_BINDINGS.organizationInvite.prefix,
          OPAQUE_TOKEN_BINDINGS.organizationInvite.ttlMs,
        ),
    },
    {
      provide: INVITE_ORGANIZATION_MEMBER,
      useFactory: (
        membership: OrganizationMembershipPort,
        invitations: OrganizationInvitationCreationRecordPort,
        tokenIssuer: OrganizationInviteTokenPort,
        rateLimiter: AuthRateLimiterPort,
        emailOutbox: EmailOutboxPort,
      ) =>
        new InviteOrganizationMember(
          membership,
          invitations,
          tokenIssuer,
          rateLimiter,
          emailOutbox,
        ),
      inject: [
        ORGANIZATION_MEMBERSHIP,
        ORGANIZATION_INVITATION_CREATION_RECORD,
        ORGANIZATION_INVITE_TOKEN,
        AUTH_RATE_LIMITER,
        EMAIL_OUTBOX,
      ],
    },
    {
      provide: ACCEPT_ORGANIZATION_INVITATION,
      useFactory: (
        invitations: OrganizationInvitationAcceptanceRecordPort,
        tokenIssuer: OrganizationInviteTokenPort,
      ) => new AcceptOrganizationInvitation(invitations, tokenIssuer),
      inject: [
        ORGANIZATION_INVITATION_ACCEPTANCE_RECORD,
        ORGANIZATION_INVITE_TOKEN,
      ],
    },
    {
      provide: LIST_OPEN_ORGANIZATION_INVITATIONS,
      useFactory: (
        membership: OrganizationMembershipPort,
        invitations: OpenOrganizationInvitationRecordPort,
      ) => new ListOpenOrganizationInvitations(membership, invitations),
      inject: [ORGANIZATION_MEMBERSHIP, OPEN_ORGANIZATION_INVITATION_RECORD],
    },
    {
      provide: REVOKE_ORGANIZATION_INVITATION,
      useFactory: (
        membership: OrganizationMembershipPort,
        invitations: OrganizationInvitationRevocationRecordPort,
      ) => new RevokeOrganizationInvitation(membership, invitations),
      inject: [
        ORGANIZATION_MEMBERSHIP,
        ORGANIZATION_INVITATION_REVOCATION_RECORD,
      ],
    },
    {
      provide: API_KEY_CACHE,
      inject: [RUNTIME_CONNECTION_CONFIGURATION],
      useFactory: (configuration: RuntimeConnectionConfigurationPort) =>
        new RedisIdentityStore(
          configuration.redisUrl ?? '',
          undefined,
          configuration.identityCacheHmacKey,
        ),
    },
    {
      provide: JWKS_CACHE,
      useExisting: API_KEY_CACHE,
    },
    {
      provide: USER_ASSERTION_REPLAY_MARKER,
      useExisting: API_KEY_CACHE,
    },
    {
      provide: AUTH_FAILURE_COUNTER,
      inject: [RUNTIME_CONNECTION_CONFIGURATION],
      useFactory: (configuration: RuntimeConnectionConfigurationPort) =>
        new RedisAuthFailureCounter(configuration.redisUrl ?? ''),
    },
    {
      provide: API_KEY_AUTHENTICATOR,
      useFactory: (
        repository: ApiKeyRepositoryPort,
        cache: ApiKeyCachePort,
        failureCounter: AuthFailureCounterPort,
      ) =>
        new ApiKeyAuthenticator(
          repository,
          cache,
          failureCounter,
          undefined,
          (apiKeyId) =>
            apiKeyAuthenticatorLogger.warn(
              JSON.stringify({
                event: 'api_key_environment_refused',
                api_key_id: apiKeyId,
              }),
            ),
        ),
      inject: [API_KEY_REPOSITORY, API_KEY_CACHE, AUTH_FAILURE_COUNTER],
    },
    {
      provide: JWKS_KEY_PROVIDER,
      useFactory: (cache: JwksCachePort): JwksKeyProviderPort =>
        new JwksKeyProvider(cache),
      inject: [JWKS_CACHE],
    },
    {
      provide: USER_ASSERTION_FAILURE_BUDGET,
      useExisting: API_KEY_CACHE,
    },
    {
      provide: USER_IDENTITY_RESOLVER,
      useFactory: (
        repository: OrganizationIdentityConfigRepositoryPort,
        keyProvider: JwksKeyProviderPort,
        crypto: UserAssertionCryptoPort,
        replayMarker: UserAssertionReplayMarkerPort,
        failureBudget: UserAssertionFailureBudgetPort,
        configuration: ConfigType<typeof appConfig>,
      ) =>
        new UserIdentityResolver(
          repository,
          new UserAssertionVerifier(
            keyProvider,
            crypto,
            replayMarker,
            undefined,
            configuration.AIHUB_RUNTIME_DATABASE_SCOPE,
          ),
          failureBudget,
        ),
      inject: [
        ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
        JWKS_KEY_PROVIDER,
        USER_ASSERTION_CRYPTO,
        USER_ASSERTION_REPLAY_MARKER,
        USER_ASSERTION_FAILURE_BUDGET,
        appConfig.KEY,
      ],
    },
    {
      provide: USER_ASSERTION_CRYPTO,
      useClass: JoseUserAssertionCrypto,
    },
    {
      provide: SANDBOX_ASSERTION_POLICY,
      inject: [appConfig.KEY, RUNTIME_CONNECTION_CONFIGURATION],
      useFactory: (
        configuration: ConfigType<typeof appConfig>,
        connection: RuntimeConnectionConfigurationPort,
      ) => new EnvSandboxAssertionPolicy(configuration, connection),
    },
    {
      // The signer resolves its key on first use, not here: this factory runs
      // while the module graph is assembled, and a deployment without a
      // sandbox must still assemble.
      provide: SANDBOX_ASSERTION_SIGNER,
      inject: [RUNTIME_CONNECTION_CONFIGURATION],
      useFactory: (connection: RuntimeConnectionConfigurationPort) => {
        // A present sandbox key is validated here, at boot, so a short or
        // malformed key refuses assembly instead of failing at first mint;
        // absence remains a supported state.
        readSandboxSigningMaterial(connection);
        return new JoseSandboxAssertionSigner(() =>
          readSandboxSigningMaterial(connection),
        );
      },
    },
    {
      provide: SANDBOX_ASSERTION_MINTER,
      useFactory: (
        repository: OrganizationIdentityConfigRepositoryPort,
        signer: SandboxAssertionSignerPort,
      ) => new MintSandboxAssertion(repository, signer),
      inject: [
        ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
        SANDBOX_ASSERTION_SIGNER,
      ],
    },
    {
      provide: SANDBOX_TRIAL_ISSUER,
      inject: [IDENTITY_TRANSACTION_CLIENT, appConfig.KEY],
      useFactory: (
        client: IdentityTransactionClient,
        configuration: ConfigType<typeof appConfig>,
      ) =>
        new IssueSandboxTrial(
          new PostgresSandboxTrialRepository(client),
          configuration.AIHUB_SANDBOX_TRIAL_ORGANIZATION_ID,
          configuration.AIHUB_SANDBOX_TRIAL_APPROVED_MONTH,
        ),
    },
    {
      provide: ValidateSandboxDemoKey,
      useFactory: (
        repository: OrganizationIdentityConfigRepositoryPort,
        budget: SandboxDispatchBudgetPort,
      ) => new ValidateSandboxDemoKey(repository, budget),
      inject: [
        ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
        SANDBOX_DISPATCH_BUDGET,
      ],
    },
    ApiKeyGuard,
    PracticeContentApiKeyGuard,
    ApiKeyUserIdentityGuard,
    SandboxApiKeyGuard,
    SandboxDemoKeyValidationGuard,
    UserIdentityGuard,
    {
      provide: ORGANIZATION_AUDIT_RECORDER,
      useClass: PostgresOrganizationAuditRecorder,
    },
    {
      provide: END_USER_ERASURE_REQUESTS,
      inject: [
        CONTROL_PLANE_PRISMA_CLIENT,
        ORGANIZATION_AUDIT_RECORDER,
        ORGANIZATION_MANAGER_WRITE_AUTHORITY,
      ],
      useFactory: (
        controlPlane: PrismaClientHolder,
        auditRecorder: OrganizationAuditRecorderPort,
        managerAuthority: OrganizationManagerWriteAuthorityPort,
      ): EndUserErasureRequestsPort =>
        createEndUserErasureRequests(
          controlPlane,
          new PostgresOrganizationErasureAccess(
            auditRecorder,
            managerAuthority,
          ),
        ),
    },
  ],
  exports: [
    AuthModule,
    // Writing and Speaking controllers use the user-identity guards, which
    // inject the erasure fence, so this re-export is their seam.
    PrivacyModule,
    IDENTITY_POSTGRES_READINESS,
    API_KEY_AUTHENTICATOR,
    ApiKeyGuard,
    PracticeContentApiKeyGuard,
    ApiKeyUserIdentityGuard,
    UserIdentityGuard,
    ORGANIZATION_IDENTITY_CONFIG_REPOSITORY,
    ORGANIZATION_AUDIT_RECORDER,
    ORGANIZATION_MEMBERSHIP,
    ORGANIZATION_MANAGER_WRITE_AUTHORITY,
    SandboxManagementGuard,
    USER_IDENTITY_RESOLVER,
    REQUEST_ENVIRONMENT_CONFIG,
  ],
})
export class IdentityModule {}
export { redactAccountAudit } from './audit/infrastructure/postgres-account-audit-redaction';
export {
  eraseAccountInvitations,
  findInvitationCredentials,
  lockInvitationRecipient,
} from './invitations/infrastructure/postgres-invitation-erasure';
export { releaseClosingAccountMemberships } from './membership/infrastructure/postgres-account-closure-memberships';
