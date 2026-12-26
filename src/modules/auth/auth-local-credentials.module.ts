import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';

import { appConfig } from '@/config/runtime-configuration';
import { RuntimeConfigurationModule } from '@/config/runtime-configuration.module';
import { EMAIL_OUTBOX } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { EmailDeliveryModule } from '@/modules/auth/email-delivery/email-delivery.module';
import { AUTH_MFA_SERVICE } from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { PASSWORD_RESET_TOKEN_REPOSITORY } from '@/modules/auth/password-reset/application/password-reset-token-repository.port';
import { PASSWORD_RESET_TOKEN } from '@/modules/auth/password-reset/application/password-reset-token.port';
import type { LegalDocumentVersions } from '@/modules/auth/public/legal-acceptance';
import { AUTH_RATE_LIMITER } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import { AUTH_CLOCK } from '@/modules/auth/shared/application/auth-clock';
import { AUTH_SECURITY_EVENT_RECORDER } from '@/modules/auth/shared/application/auth-security-event.port';
import { VERIFICATION_TOKEN_REPOSITORY } from '@/modules/auth/verification/application/verification-token-repository.port';
import { VERIFICATION_TOKEN } from '@/modules/auth/verification/application/verification-token.port';
import { USER_ACCESS_TOKEN_ISSUER } from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import { REFRESH_SESSION_REPOSITORY } from '@/modules/auth/web-sessions/application/refresh/refresh-session-repository.port';
import { REFRESH_TOKEN_ISSUER } from '@/modules/auth/web-sessions/application/refresh/refresh-token.port';
import {
  PersistenceModule,
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import {
  RUNTIME_SECRET_PROVIDER,
  type RuntimeSecretProvider,
} from '@/modules/secrets/application/runtime-secret-provider.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';
import { USER_ACCOUNT_REPOSITORY } from './accounts/application/user-account.port';
import { AuthRuntimeModule } from './auth-runtime.module';
import type { CredentialCheckPorts } from './local-credentials/application/local-credentials';
import { PASSWORD_CHANGE_REPOSITORY } from './local-credentials/application/password-change/password-change-repository.port';
import { PASSWORD_CHANGE } from './local-credentials/application/password-change/password-change.port';
import { PasswordChangeService } from './local-credentials/application/password-change/password-change.service';
import { PASSWORD_HASHER } from './local-credentials/application/password-hasher.port';
import { PASSWORD_RECOVERY } from './local-credentials/application/password-recovery/password-recovery.port';
import { PasswordRecoveryService } from './local-credentials/application/password-recovery/password-recovery.service';
import { LOCAL_REGISTRATION } from './local-credentials/application/registration/local-registration.port';
import { LocalRegistrationService } from './local-credentials/application/registration/local-registration.service';
import {
  REGISTRATION_ATTEMPT_COUNTER,
  type RegistrationAttemptCounterPort,
} from './local-credentials/application/registration/registration-attempt-counter.port';
import type { SessionTokenIssuers } from './local-credentials/application/session-token-issuers';
import { LOCAL_SESSION } from './local-credentials/application/sessions/local-session.port';
import { LocalSessionService } from './local-credentials/application/sessions/local-session.service';
import { countRegistrationAttempt } from './local-credentials/infrastructure/postgres-registration-attempt-counter';
import { LocalAuthController } from './local-credentials/presentation/local-auth.controller';
import { PasswordChangeController } from './local-credentials/presentation/password-change.controller';
import { PasswordResetController } from './password-reset/presentation/password-reset.controller';
import { VerificationController } from './verification/presentation/verification.controller';

const EMAIL_VERIFICATION_REQUIRES_PASSWORD = Symbol(
  'EMAIL_VERIFICATION_REQUIRES_PASSWORD',
);
const CREDENTIAL_CHECK_PORTS = Symbol('CREDENTIAL_CHECK_PORTS');
const SESSION_TOKEN_ISSUERS = Symbol('SESSION_TOKEN_ISSUERS');

@Module({
  imports: [
    RuntimeConfigurationModule,
    PersistenceModule,
    SecretsModule,
    EmailDeliveryModule,
    AuthRuntimeModule,
  ],
  controllers: [
    LocalAuthController,
    PasswordChangeController,
    PasswordResetController,
    VerificationController,
  ],
  providers: [
    {
      provide: REGISTRATION_ATTEMPT_COUNTER,
      inject: [RUNTIME_PRISMA_CLIENT, RUNTIME_SECRET_PROVIDER],
      useFactory: (
        runtime: PrismaClientHolder,
        secrets: RuntimeSecretProvider,
      ): RegistrationAttemptCounterPort => ({
        count: async (input) =>
          countRegistrationAttempt(
            runtime.prisma,
            secrets.getSnapshot().emailOutbox,
            input,
          ),
      }),
    },
    {
      provide: EMAIL_VERIFICATION_REQUIRES_PASSWORD,
      inject: [appConfig.KEY],
      useFactory: (configuration: ConfigType<typeof appConfig>): boolean =>
        configuration.AIHUB_EMAIL_VERIFICATION_REQUIRES_PASSWORD,
    },
    {
      provide: CREDENTIAL_CHECK_PORTS,
      inject: [USER_ACCOUNT_REPOSITORY, PASSWORD_HASHER, AUTH_RATE_LIMITER],
      useFactory: (
        userAccounts: CredentialCheckPorts['userAccounts'],
        passwordHasher: CredentialCheckPorts['passwordHasher'],
        rateLimiter: CredentialCheckPorts['rateLimiter'],
      ): CredentialCheckPorts => ({
        userAccounts,
        passwordHasher,
        rateLimiter,
      }),
    },
    {
      provide: SESSION_TOKEN_ISSUERS,
      inject: [USER_ACCESS_TOKEN_ISSUER, REFRESH_TOKEN_ISSUER],
      useFactory: (
        accessTokens: SessionTokenIssuers['accessTokens'],
        refreshTokens: SessionTokenIssuers['refreshTokens'],
      ): SessionTokenIssuers => ({ accessTokens, refreshTokens }),
    },
    {
      provide: LOCAL_REGISTRATION,
      useFactory: (
        credentials: CredentialCheckPorts,
        attempts: RegistrationAttemptCounterPort,
        tokens: ConstructorParameters<typeof LocalRegistrationService>[2],
        issuer: ConstructorParameters<typeof LocalRegistrationService>[3],
        outbox: ConstructorParameters<typeof LocalRegistrationService>[4],
        issuers: SessionTokenIssuers,
        clock: ConstructorParameters<typeof LocalRegistrationService>[6],
        requirePassword: boolean,
        securityEvents: ConstructorParameters<
          typeof LocalRegistrationService
        >[8],
        configuration: ConfigType<typeof appConfig>,
      ) =>
        new LocalRegistrationService(
          credentials,
          attempts,
          tokens,
          issuer,
          outbox,
          issuers,
          clock,
          requirePassword,
          securityEvents,
          {
            termsOfService: configuration.AIHUB_TERMS_VERSION,
            privacyPolicy: configuration.AIHUB_PRIVACY_POLICY_VERSION,
          } satisfies LegalDocumentVersions,
        ),
      inject: [
        CREDENTIAL_CHECK_PORTS,
        REGISTRATION_ATTEMPT_COUNTER,
        VERIFICATION_TOKEN_REPOSITORY,
        VERIFICATION_TOKEN,
        EMAIL_OUTBOX,
        SESSION_TOKEN_ISSUERS,
        AUTH_CLOCK,
        EMAIL_VERIFICATION_REQUIRES_PASSWORD,
        AUTH_SECURITY_EVENT_RECORDER,
        appConfig.KEY,
      ],
    },
    {
      provide: PASSWORD_RECOVERY,
      useFactory: (
        ...ports: ConstructorParameters<typeof PasswordRecoveryService>
      ) => new PasswordRecoveryService(...ports),
      inject: [
        PASSWORD_RESET_TOKEN_REPOSITORY,
        PASSWORD_RESET_TOKEN,
        PASSWORD_HASHER,
        EMAIL_OUTBOX,
        AUTH_RATE_LIMITER,
        AUTH_CLOCK,
        AUTH_SECURITY_EVENT_RECORDER,
      ],
    },
    {
      provide: PASSWORD_CHANGE,
      useFactory: (
        ...ports: ConstructorParameters<typeof PasswordChangeService>
      ) => new PasswordChangeService(...ports),
      inject: [
        USER_ACCOUNT_REPOSITORY,
        PASSWORD_HASHER,
        AUTH_RATE_LIMITER,
        PASSWORD_CHANGE_REPOSITORY,
        AUTH_CLOCK,
      ],
    },
    {
      provide: LOCAL_SESSION,
      useFactory: (
        credentials: CredentialCheckPorts,
        refreshSessions: ConstructorParameters<typeof LocalSessionService>[1],
        issuers: SessionTokenIssuers,
        clock: ConstructorParameters<typeof LocalSessionService>[3],
        mfa: ConstructorParameters<typeof LocalSessionService>[4],
        securityEvents: ConstructorParameters<typeof LocalSessionService>[5],
        configuration: ConfigType<typeof appConfig>,
      ) =>
        new LocalSessionService(
          credentials,
          refreshSessions,
          issuers,
          clock,
          mfa,
          securityEvents,
          {
            termsOfService: configuration.AIHUB_TERMS_VERSION,
            privacyPolicy: configuration.AIHUB_PRIVACY_POLICY_VERSION,
          },
        ),
      inject: [
        CREDENTIAL_CHECK_PORTS,
        REFRESH_SESSION_REPOSITORY,
        SESSION_TOKEN_ISSUERS,
        AUTH_CLOCK,
        AUTH_MFA_SERVICE,
        AUTH_SECURITY_EVENT_RECORDER,
        appConfig.KEY,
      ],
    },
  ],
  exports: [LOCAL_SESSION],
})
export class LocalCredentialsModule {}
