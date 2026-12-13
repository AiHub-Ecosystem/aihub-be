import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import {
  OPAQUE_TOKEN_BINDINGS,
  opaqueTokenIssuer,
} from '@/common/security/opaque-token-issuer';
import {
  appConfig,
  getRuntimeSecretEnvironment,
} from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import {
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import { USER_ACCOUNT_REPOSITORY } from './accounts/application/user-account.port';
import { PostgresUserAccountRepository } from './accounts/infrastructure/postgres-user-account.repository';
import { webSessionServiceProvider } from './auth-web-session.provider';
import {
  EMAIL_OUTBOX,
  type EmailOutboxPort,
} from './email-delivery/application/ports/email-outbox.port';
import { EmailDeliveryModule } from './email-delivery/email-delivery.module';
import { PASSWORD_CHANGE_REPOSITORY } from './local-credentials/application/password-change/password-change-repository.port';
import { PASSWORD_HASHER } from './local-credentials/application/password-hasher.port';
import { Argon2PasswordHasher } from './local-credentials/infrastructure/argon2-password.hasher';
import { PostgresPasswordChangeRepository } from './local-credentials/infrastructure/postgres-password-change.repository';
import {
  AUTH_MFA_CIPHER,
  AUTH_MFA_ID,
  AUTH_MFA_REPOSITORY,
  AUTH_MFA_SERVICE,
} from './mfa/application/auth-mfa-repository.port';
import { AuthMfaService } from './mfa/application/auth-mfa.service';
import { createAuthMfaCipher } from './mfa/infrastructure/auth-mfa-secret.cipher';
import { MfaKeyringStartupLogger } from './mfa/infrastructure/mfa-keyring-startup.logger';
import { PostgresAuthMfaRepository } from './mfa/infrastructure/postgres-auth-mfa.repository';
import { MfaController } from './mfa/presentation/mfa.controller';
import { PASSWORD_RESET_TOKEN_REPOSITORY } from './password-reset/application/password-reset-token-repository.port';
import {
  PASSWORD_RESET_TOKEN,
  type PasswordResetTokenPort,
} from './password-reset/application/password-reset-token.port';
import { PostgresPasswordResetTokenRepository } from './password-reset/infrastructure/postgres-password-reset-token.repository';
import {
  AUTH_POSTGRES_READINESS,
  type AuthPostgresReadiness,
} from './public/postgres-readiness';
import { AUTH_RATE_LIMITER } from './rate-limit/application/auth-rate-limiter.port';
import { AuthRateLimitModule } from './rate-limit/public/auth-rate-limit.module';
import { AUTH_CLOCK, type AuthClock } from './shared/application/auth-clock';
import { AUTH_SECURITY_EVENT_RECORDER } from './shared/application/auth-security-event.port';
import { AuthSecurityEventRecorder } from './shared/infrastructure/security-events/auth-security-event-recorder';
import {
  REVOKE_USER_ACCESS_TOKEN,
  type RevokeUserAccessTokenPort,
} from './user-access-tokens/application/revoke-user-access-token.port';
import { RevokeUserAccessTokenService } from './user-access-tokens/application/revoke-user-access-token.service';
import { USER_ACCESS_TOKEN_REVOCATION_RECORD } from './user-access-tokens/application/user-access-token-revocation-record.port';
import { PostgresUserAccessTokenRevocationRepository } from './user-access-tokens/infrastructure/postgres-user-access-token-revocation.repository';
import { USER_ACCESS_TOKEN_REVOCATION_PROVIDERS } from './user-access-tokens/infrastructure/user-access-token-revocation.providers';
import { UserAccessTokenController } from './user-access-tokens/presentation/user-access-token.controller';
import { VERIFICATION_TOKEN_REPOSITORY } from './verification/application/verification-token-repository.port';
import {
  VERIFICATION_TOKEN,
  type VerificationTokenPort,
} from './verification/application/verification-token.port';
import { PostgresVerificationTokenRepository } from './verification/infrastructure/postgres-verification-token.repository';
import { USER_ACCESS_DPOP_POLICY } from './web-sessions/application/access-token/user-access-token-dpop.port';
import {
  USER_ACCESS_TOKEN_ISSUER,
  USER_ACCESS_TOKEN_VERIFIER,
} from './web-sessions/application/access-token/user-access-token.port';
import { USER_ACCESS_VERIFICATION_ADMISSION } from './web-sessions/application/access-token/user-access-verification-admission';
import { REFRESH_SESSION_REPOSITORY } from './web-sessions/application/refresh/refresh-session-repository.port';
import { REFRESH_TOKEN_ISSUER } from './web-sessions/application/refresh/refresh-token.port';
import { WEB_SESSION_CLIENT_SECRET } from './web-sessions/application/web-session-client-secret.port';
import { CryptoRefreshToken } from './web-sessions/infrastructure/crypto-refresh-token';
import { PostgresRefreshSessionRepository } from './web-sessions/infrastructure/postgres-refresh-session.repository';
import {
  USER_ACCESS_TOKEN_CRYPTO_PROVIDERS,
  WEB_SESSION_PROVIDERS,
} from './web-sessions/infrastructure/web-session.providers';
import { UserAccessJwtGuard } from './web-sessions/presentation/guards/user-access-jwt.guard';
import {
  OptionalWebSessionClientGuard,
  WebSessionClientGuard,
} from './web-sessions/presentation/guards/web-session-client.guard';
import { WebSessionController } from './web-sessions/presentation/web-session/web-session.controller';

/** Shared by User Access JWT verification and DPoP proof `iat` checks. */

@Module({
  imports: [
    RuntimeConfigurationModule,
    PersistenceModule,
    SecretsModule,
    EmailDeliveryModule,
    AuthRateLimitModule,
  ],
  controllers: [MfaController, WebSessionController, UserAccessTokenController],
  providers: [
    {
      provide: AUTH_POSTGRES_READINESS,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (runtime: PrismaClientHolder): AuthPostgresReadiness => ({
        check: async (timeoutMs) => runtime.checkConnection(timeoutMs),
        currentDatabase: async (timeoutMs) =>
          runtime.currentDatabase(timeoutMs),
      }),
    },
    // One adapter per aggregate, all four over the shared runtime client: the
    // SQL and the transaction rules of one aggregate read in one file, so a
    // change to refresh-family revocation is no longer reviewed beside a change
    // to registration. The operations that cross aggregates still run one
    // transaction by writing the other tables through the shared statements.
    {
      provide: PostgresUserAccountRepository,
      inject: [RUNTIME_PRISMA_CLIENT, EMAIL_OUTBOX],
      useFactory: (
        runtime: PrismaClientHolder,
        emailOutbox: EmailOutboxPort,
      ): PostgresUserAccountRepository =>
        new PostgresUserAccountRepository(runtime.prisma, emailOutbox),
    },
    {
      provide: PostgresVerificationTokenRepository,
      inject: [RUNTIME_PRISMA_CLIENT, EMAIL_OUTBOX],
      useFactory: (
        runtime: PrismaClientHolder,
        emailOutbox: EmailOutboxPort,
      ): PostgresVerificationTokenRepository =>
        new PostgresVerificationTokenRepository(runtime.prisma, emailOutbox),
    },
    {
      provide: PostgresPasswordResetTokenRepository,
      inject: [RUNTIME_PRISMA_CLIENT, EMAIL_OUTBOX],
      useFactory: (
        runtime: PrismaClientHolder,
        emailOutbox: EmailOutboxPort,
      ): PostgresPasswordResetTokenRepository =>
        new PostgresPasswordResetTokenRepository(runtime.prisma, emailOutbox),
    },
    {
      provide: PostgresRefreshSessionRepository,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): PostgresRefreshSessionRepository =>
        new PostgresRefreshSessionRepository(runtime.prisma),
    },
    {
      provide: PostgresUserAccessTokenRevocationRepository,
      inject: [RUNTIME_PRISMA_CLIENT],
      useFactory: (
        runtime: PrismaClientHolder,
      ): PostgresUserAccessTokenRevocationRepository =>
        new PostgresUserAccessTokenRevocationRepository(runtime.prisma),
    },
    {
      provide: AUTH_MFA_REPOSITORY,
      inject: [RUNTIME_PRISMA_CLIENT, EMAIL_OUTBOX],
      useFactory: (
        runtime: PrismaClientHolder,
        emailOutbox: EmailOutboxPort,
      ): PostgresAuthMfaRepository =>
        new PostgresAuthMfaRepository(runtime.prisma, emailOutbox),
    },
    {
      provide: PostgresPasswordChangeRepository,
      inject: [RUNTIME_PRISMA_CLIENT, EMAIL_OUTBOX],
      useFactory: (
        runtime: PrismaClientHolder,
        emailOutbox: EmailOutboxPort,
      ): PostgresPasswordChangeRepository =>
        new PostgresPasswordChangeRepository(runtime.prisma, emailOutbox),
    },
    {
      provide: PASSWORD_CHANGE_REPOSITORY,
      useExisting: PostgresPasswordChangeRepository,
    },
    {
      provide: AUTH_MFA_CIPHER,
      inject: [appConfig.KEY],
      useFactory: (configuration: ConfigType<typeof appConfig>) =>
        createAuthMfaCipher({
          source: configuration.AIHUB_RUNTIME_SECRET_SOURCE,
          secretsFile: configuration.AIHUB_AUTH_MFA_SECRETS_FILE,
          values: getRuntimeSecretEnvironment(),
        }),
    },
    { provide: AUTH_MFA_ID, useFactory: () => prefixedIdGenerator('mfa_') },
    MfaKeyringStartupLogger,
    {
      provide: AUTH_MFA_SERVICE,
      useFactory: (...ports: ConstructorParameters<typeof AuthMfaService>) =>
        new AuthMfaService(...ports),
      inject: [
        AUTH_MFA_REPOSITORY,
        AUTH_MFA_CIPHER,
        USER_ACCOUNT_REPOSITORY,
        PASSWORD_HASHER,
        AUTH_RATE_LIMITER,
        AUTH_MFA_ID,
        AUTH_CLOCK,
        AUTH_SECURITY_EVENT_RECORDER,
      ],
    },
    {
      provide: USER_ACCOUNT_REPOSITORY,
      useExisting: PostgresUserAccountRepository,
    },
    {
      provide: VERIFICATION_TOKEN_REPOSITORY,
      useExisting: PostgresVerificationTokenRepository,
    },
    {
      provide: PASSWORD_RESET_TOKEN_REPOSITORY,
      useExisting: PostgresPasswordResetTokenRepository,
    },
    {
      provide: REFRESH_SESSION_REPOSITORY,
      useExisting: PostgresRefreshSessionRepository,
    },
    ...USER_ACCESS_TOKEN_REVOCATION_PROVIDERS,
    ...WEB_SESSION_PROVIDERS,
    webSessionServiceProvider,
    {
      provide: PASSWORD_HASHER,
      inject: [appConfig.KEY],
      useFactory: (
        configuration: ConfigType<typeof appConfig>,
      ): Argon2PasswordHasher =>
        new Argon2PasswordHasher(
          configuration.AIHUB_AUTH_ARGON2_MAX_CONCURRENCY,
        ),
    },
    {
      provide: PASSWORD_RESET_TOKEN,
      useFactory: (): PasswordResetTokenPort =>
        opaqueTokenIssuer(
          OPAQUE_TOKEN_BINDINGS.passwordReset.prefix,
          OPAQUE_TOKEN_BINDINGS.passwordReset.ttlMs,
        ),
    },
    { provide: REFRESH_TOKEN_ISSUER, useClass: CryptoRefreshToken },
    {
      provide: VERIFICATION_TOKEN,
      useFactory: (): VerificationTokenPort =>
        opaqueTokenIssuer(
          OPAQUE_TOKEN_BINDINGS.verification.prefix,
          OPAQUE_TOKEN_BINDINGS.verification.ttlMs,
        ),
    },
    {
      provide: AUTH_CLOCK,
      useFactory: (): AuthClock => ({ now: () => new Date() }),
    },
    ...USER_ACCESS_TOKEN_CRYPTO_PROVIDERS,
    {
      provide: REVOKE_USER_ACCESS_TOKEN,
      useFactory: (
        ...ports: ConstructorParameters<typeof RevokeUserAccessTokenService>
      ): RevokeUserAccessTokenPort =>
        new RevokeUserAccessTokenService(...ports),
      inject: [USER_ACCESS_TOKEN_VERIFIER, USER_ACCESS_TOKEN_REVOCATION_RECORD],
    },
    {
      provide: AUTH_SECURITY_EVENT_RECORDER,
      useClass: AuthSecurityEventRecorder,
    },
    UserAccessJwtGuard,
    OptionalWebSessionClientGuard,
    WebSessionClientGuard,
  ],
  exports: [
    AUTH_POSTGRES_READINESS,
    EmailDeliveryModule,
    AuthRateLimitModule,
    USER_ACCOUNT_REPOSITORY,
    VERIFICATION_TOKEN_REPOSITORY,
    PASSWORD_RESET_TOKEN_REPOSITORY,
    USER_ACCESS_TOKEN_ISSUER,
    REFRESH_TOKEN_ISSUER,
    VERIFICATION_TOKEN,
    PASSWORD_RESET_TOKEN,
    AUTH_CLOCK,
    AUTH_SECURITY_EVENT_RECORDER,
    AUTH_MFA_SERVICE,
    PASSWORD_HASHER,
    PASSWORD_CHANGE_REPOSITORY,
    OptionalWebSessionClientGuard,
    REFRESH_SESSION_REPOSITORY,
    USER_ACCESS_TOKEN_VERIFIER,
    USER_ACCESS_TOKEN_REVOCATION_RECORD,
    USER_ACCESS_DPOP_POLICY,
    USER_ACCESS_VERIFICATION_ADMISSION,
    WEB_SESSION_CLIENT_SECRET,
    UserAccessJwtGuard,
    WebSessionClientGuard,
  ],
})
export class AuthRuntimeModule {}
