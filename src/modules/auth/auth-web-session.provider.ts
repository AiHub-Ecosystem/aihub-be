import type { FactoryProvider } from '@nestjs/common';

import { USER_ACCOUNT_REPOSITORY } from './accounts/application/user-account.port';
import { PASSWORD_HASHER } from './local-credentials/application/password-hasher.port';
import type { CredentialCheckPorts } from './local-credentials/public/credential-check';
import {
  AUTH_MFA_SERVICE,
  type AuthMfaServicePort,
} from './mfa/application/auth-mfa-repository.port';
import { AUTH_RATE_LIMITER } from './rate-limit/application/auth-rate-limiter.port';
import { AUTH_CLOCK, type AuthClock } from './shared/application/auth-clock';
import {
  AUTH_SECURITY_EVENT_RECORDER,
  type AuthSecurityEventRecorderPort,
} from './shared/application/auth-security-event.port';
import { VERIFICATION_TOKEN_REPOSITORY } from './verification/application/verification-token-repository.port';
import { VERIFICATION_TOKEN } from './verification/application/verification-token.port';
import { USER_ACCESS_TOKEN_ISSUER } from './web-sessions/application/access-token/user-access-token.port';
import {
  WEB_SESSION_REPOSITORY,
  type WebSessionRepositoryPort,
} from './web-sessions/application/web-session-repository.port';
import { WEB_SESSION_SERVICE } from './web-sessions/application/web-session-service.port';
import {
  WEB_SESSION_ID,
  WEB_SESSION_TOKEN_ISSUER,
} from './web-sessions/application/web-session-token.port';
import {
  type WebSessionIssuers,
  WebSessionService,
  type WebSessionVerificationTokens,
} from './web-sessions/application/web-session.service';

export const webSessionServiceProvider: FactoryProvider<WebSessionService> = {
  provide: WEB_SESSION_SERVICE,
  inject: [
    WEB_SESSION_REPOSITORY,
    WEB_SESSION_TOKEN_ISSUER,
    WEB_SESSION_ID,
    USER_ACCOUNT_REPOSITORY,
    PASSWORD_HASHER,
    AUTH_RATE_LIMITER,
    AUTH_CLOCK,
    VERIFICATION_TOKEN_REPOSITORY,
    VERIFICATION_TOKEN,
    USER_ACCESS_TOKEN_ISSUER,
    AUTH_MFA_SERVICE,
    AUTH_SECURITY_EVENT_RECORDER,
  ],
  useFactory: (
    webSessions: WebSessionRepositoryPort,
    sessionTokens: WebSessionIssuers['sessionTokens'],
    newSessionId: WebSessionIssuers['newSessionId'],
    userAccounts: CredentialCheckPorts['userAccounts'],
    passwordHasher: CredentialCheckPorts['passwordHasher'],
    rateLimiter: CredentialCheckPorts['rateLimiter'],
    clock: AuthClock,
    store: WebSessionVerificationTokens['store'],
    tokens: WebSessionVerificationTokens['tokens'],
    accessTokens: WebSessionIssuers['accessTokens'],
    mfa: AuthMfaServicePort,
    securityEvents: AuthSecurityEventRecorderPort,
  ): WebSessionService =>
    new WebSessionService(
      webSessions,
      { sessionTokens, accessTokens, newSessionId },
      { userAccounts, passwordHasher, rateLimiter },
      clock,
      { store, tokens },
      mfa,
      securityEvents,
    ),
};
