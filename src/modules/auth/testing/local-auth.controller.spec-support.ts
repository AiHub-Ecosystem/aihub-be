import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyInstance } from 'fastify';

import { createAppFastifyProxyOptions } from '@/app-fastify-proxy-options';
import { AppModule } from '@/app.module';
import {
  type RequestLogStream,
  createRequestLogging,
} from '@/common/observability/logging/request-logger';
import { generateRequestId } from '@/common/request-context/request-id';
import {
  CLOSE_OWN_ACCOUNT_STORE,
  type CloseOwnAccountStore,
} from '@/modules/auth/accounts/application/close-own-account.port';
import { USER_ACCOUNT_REPOSITORY } from '@/modules/auth/accounts/application/user-account.port';
import { EmailOutboxBackpressureGate } from '@/modules/auth/email-delivery/application/outbox/email-outbox-backpressure.gate';
import type {
  BackpressureEmailKind,
  EmailOutboxQueueAgePort,
} from '@/modules/auth/email-delivery/application/ports/email-outbox-backpressure.port';
import {
  EMAIL_OUTBOX,
  type EmailOutboxPort,
} from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import {
  PASSWORD_CHANGE_REPOSITORY,
  type PasswordChangeRepositoryPort,
} from '@/modules/auth/local-credentials/application/password-change/password-change-repository.port';
import {
  PASSWORD_HASHER,
  type PasswordHasherPort,
} from '@/modules/auth/local-credentials/application/password-hasher.port';
import { REGISTRATION_ATTEMPT_COUNTER } from '@/modules/auth/local-credentials/application/registration/registration-attempt-counter.port';
import {
  AUTH_MFA_SERVICE,
  type AuthMfaServicePort,
} from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { PASSWORD_RESET_TOKEN_REPOSITORY } from '@/modules/auth/password-reset/application/password-reset-token-repository.port';
import {
  type IssuedPasswordResetToken,
  PASSWORD_RESET_TOKEN,
  type PasswordResetTokenPort,
} from '@/modules/auth/password-reset/application/password-reset-token.port';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  AUTH_SECURITY_EVENT_RECORDER,
  type AuthSecurityEvent,
  type AuthSecurityEventRecorderPort,
} from '@/modules/auth/shared/application/auth-security-event.port';
import {
  ERASE_USER_ACCOUNT,
  type EraseUserAccountPort,
} from '@/modules/auth/shared/application/user-account-erasure.port';
import {
  type InMemoryAuthState,
  createInMemoryAuthState,
  seedAccount,
} from '@/modules/auth/testing/in-memory/in-memory-auth.state';
import { InMemoryPasswordResetTokenAdapter } from '@/modules/auth/testing/in-memory/in-memory-password-reset-token.adapter';
import { InMemoryRefreshSessionAdapter } from '@/modules/auth/testing/in-memory/in-memory-refresh-session.adapter';
import { InMemoryUserAccessTokenRevocationAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-access-token-revocation.adapter';
import { InMemoryUserAccountAdapter } from '@/modules/auth/testing/in-memory/in-memory-user-account.adapter';
import { InMemoryVerificationTokenAdapter } from '@/modules/auth/testing/in-memory/in-memory-verification-token.adapter';
import { verifiedUserAccessToken } from '@/modules/auth/testing/stubs/user-access-token-verifier.stub';
import {
  USER_ACCESS_TOKEN_REVOCATION_RECORD,
  type UserAccessTokenRevocationRecordPort,
} from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import { VERIFICATION_TOKEN_REPOSITORY } from '@/modules/auth/verification/application/verification-token-repository.port';
import {
  type IssuedVerificationToken,
  VERIFICATION_TOKEN,
  type VerificationTokenPort,
} from '@/modules/auth/verification/application/verification-token.port';
import {
  type DpopGuardPolicy,
  USER_ACCESS_DPOP_POLICY,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';
import {
  USER_ACCESS_TOKEN_ISSUER,
  USER_ACCESS_TOKEN_VERIFIER,
  type UserAccessSession,
  type UserAccessTokenIssuerPort,
  type UserAccessTokenVerifierPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import {
  USER_ACCESS_VERIFICATION_ADMISSION,
  USER_ACCESS_VERIFICATION_ADMISSION_LIMITS,
  UserAccessVerificationAdmission,
} from '@/modules/auth/web-sessions/application/access-token/user-access-verification-admission';
import { REFRESH_SESSION_REPOSITORY } from '@/modules/auth/web-sessions/application/refresh/refresh-session-repository.port';
import {
  type IssuedRefreshToken,
  REFRESH_TOKEN_ISSUER,
  type RefreshTokenIssuerPort,
} from '@/modules/auth/web-sessions/application/refresh/refresh-token.port';
import { WEB_SESSION_CLIENT_SECRET } from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import { registerTestHttpApplication } from '../../../../test/support/http/register-test-http-application';

export const USER_ID = 'usr_01J00000000000000000000000';
export const EMAIL = 'person@example.com';
export const RECOVERY_MESSAGE =
  'If the account exists and is eligible, AIHUB has accepted a request to send password reset instructions.';

export class HasherFake implements PasswordHasherPort {
  result = true;
  verifyByHash = false;
  readonly hashCalls: string[] = [];

  async hash(password: string): Promise<string> {
    this.hashCalls.push(password);
    return `$argon2id$fake:${password}`;
  }

  needsRehash(): boolean {
    return false;
  }

  async verify(password: string, passwordHash: string): Promise<boolean> {
    return this.verifyByHash
      ? passwordHash === (await this.hash(password))
      : this.result;
  }
}

export class TokenFake implements VerificationTokenPort {
  issued: IssuedVerificationToken[] = [];
  private sequence = 0;

  reset(): void {
    this.issued = [];
    this.sequence = 0;
  }

  issue(now: Date): IssuedVerificationToken {
    this.sequence += 1;
    const raw = `opaque-token-${this.sequence}`;
    const token = {
      id: `evt_${this.sequence}`,
      raw,
      hash: this.hash(raw),
      expiresAt: new Date(now.getTime() + 86_400_000),
    };
    this.issued.push(token);
    return token;
  }

  hash(raw: string): string {
    return `hash:${raw}`;
  }
}

export class PasswordResetTokenFake implements PasswordResetTokenPort {
  issued: IssuedPasswordResetToken[] = [];
  private sequence = 0;

  reset(): void {
    this.issued = [];
    this.sequence = 0;
  }

  issue(now: Date): IssuedPasswordResetToken {
    this.sequence += 1;
    const raw = `reset-token-${this.sequence}`;
    const token = {
      id: `prt_${this.sequence}`,
      raw,
      hash: this.hash(raw),
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    };
    this.issued.push(token);
    return token;
  }

  hash(raw: string): string {
    return `reset-hash:${raw}`;
  }
}

export class LimiterFake implements AuthRateLimiterPort {
  allowed = true;
  calls: Parameters<AuthRateLimiterPort['consume']>[0][] = [];
  checks: Parameters<AuthRateLimiterPort['check']>[0][] = [];
  blockedKeys = new Set<string>();
  private readonly counters = new Map<
    string,
    { readonly expiresAt: number; count: number }
  >();

  constructor(private readonly now: () => number = () => Date.now()) {}

  async check(input: Parameters<AuthRateLimiterPort['check']>[0]) {
    this.checks.push(input);
    const key = `${input.scope}:${input.key}`;
    const counter = this.counters.get(key);
    const now = this.now();
    const count =
      counter !== undefined && counter.expiresAt > now ? counter.count : 0;
    if (!this.allowed || this.blockedKeys.has(key)) {
      return { allowed: false, retryAfterMs: 60_000, count };
    }
    if (count >= input.limit) {
      return {
        allowed: false,
        retryAfterMs: (counter?.expiresAt ?? now) - now,
        count,
      };
    }
    return { allowed: true, count };
  }

  async consume(
    input: Parameters<AuthRateLimiterPort['consume']>[0],
  ): Promise<{ readonly allowed: boolean; readonly retryAfterMs?: number }> {
    this.calls.push(input);
    if (!this.allowed || this.blockedKeys.has(`${input.scope}:${input.key}`)) {
      return { allowed: false, retryAfterMs: 60_000 };
    }
    const key = `${input.scope}:${input.key}`;
    const now = this.now();
    const current = this.counters.get(key);
    const counter =
      current === undefined || current.expiresAt <= now
        ? { count: 0, expiresAt: now + input.windowMs }
        : current;
    counter.count += 1;
    this.counters.set(key, counter);
    return counter.count <= input.limit
      ? { allowed: true }
      : {
          allowed: false,
          retryAfterMs: Math.max(0, counter.expiresAt - now),
        };
  }

  reset(): void {
    this.allowed = true;
    this.calls = [];
    this.checks = [];
    this.blockedKeys.clear();
    this.counters.clear();
  }
}

export class MfaFake implements AuthMfaServicePort {
  loginResult: Awaited<ReturnType<AuthMfaServicePort['loginProof']>> = {
    kind: 'none',
  };

  async loginProof() {
    return this.loginResult;
  }

  async readRecoveryCodeStatus(): Promise<never> {
    throw new Error('unused');
  }

  async regenerateRecoveryCodes(): Promise<never> {
    throw new Error('unused');
  }

  async beginEnrollment() {
    return { secret: 'A'.repeat(32), otpauthUri: 'otpauth://totp/AIHUB:test' };
  }

  async confirmEnrollment() {
    return ['ABCD-EFGH-IJKL-MNOP'];
  }

  async removeFactor(): Promise<void> {}
}

export class AccessTokenIssuerFake implements UserAccessTokenIssuerPort {
  fail = false;
  lastSession: UserAccessSession | undefined;

  async issue(
    _userId: string,
    session?: UserAccessSession,
  ): Promise<{ token: string; expiresIn: number }> {
    if (this.fail) {
      throw new Error('access token issuer unavailable');
    }
    this.lastSession = session;
    return { token: 'ey.fake.access', expiresIn: 900 };
  }
}

export class InMemoryPasswordChangeAdapter
  implements PasswordChangeRepositoryPort
{
  constructor(private readonly state: InMemoryAuthState) {}

  async changePassword(
    input: Parameters<PasswordChangeRepositoryPort['changePassword']>[0],
  ): Promise<boolean> {
    const account = this.state.accounts.get(input.userId);
    if (
      account?.status !== 'active' ||
      account.passwordHash !== input.expectedPasswordHash
    ) {
      return false;
    }

    account.passwordHash = input.passwordHash;
    for (const token of this.state.passwordResetTokens.values()) {
      if (token.userId === input.userId && token.consumedAt === undefined) {
        token.consumedAt = input.now;
      }
    }
    for (const [hash, token] of this.state.refreshTokens) {
      if (
        token.userId === input.userId &&
        token.revokedAt === undefined &&
        !(
          input.session.kind === 'refresh' &&
          token.familyId === input.session.id
        )
      ) {
        this.state.refreshTokens.set(hash, { ...token, revokedAt: input.now });
      }
    }
    for (const session of this.state.webSessions.values()) {
      if (
        session.userId === input.userId &&
        session.revokedAt === undefined &&
        !(
          input.session.kind === 'web' && session.sessionId === input.session.id
        )
      ) {
        session.revokedAt = input.now;
      }
    }
    this.state.emailDeliveryRequests.push(input.emailDelivery);
    return true;
  }
}

export class RefreshTokenIssuerFake implements RefreshTokenIssuerPort {
  private sequence = 0;

  reset(): void {
    this.sequence = 0;
  }

  issue(now: Date, familyId?: string): IssuedRefreshToken {
    this.sequence += 1;
    const raw = `refresh-${this.sequence}`;
    return {
      id: `rft_${this.sequence}`,
      familyId: familyId ?? `rfs_${this.sequence}`,
      raw,
      hash: this.hash(raw),
      expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
    };
  }

  hash(raw: string): string {
    return `hash:${raw}`;
  }
}

/** What the email outbox reports for the age of its oldest queued request. */
export class QueueAgeFake implements EmailOutboxQueueAgePort {
  ageMs: number | undefined = 0;
  failure: Error | undefined;
  refusals: BackpressureEmailKind[] = [];

  async oldestQueuedAgeSeconds(): Promise<number | undefined> {
    if (this.failure !== undefined) throw this.failure;
    return this.ageMs === undefined ? undefined : this.ageMs / 1000;
  }

  reset(): void {
    this.ageMs = 0;
    this.failure = undefined;
    this.refusals = [];
  }
}

export class AuthSecurityEventsFake implements AuthSecurityEventRecorderPort {
  readonly events: AuthSecurityEvent[] = [];

  record(event: AuthSecurityEvent): void {
    this.events.push(event);
  }

  reset(): void {
    this.events.length = 0;
  }
}

export interface LocalAuthTestContext {
  app: NestFastifyApplication;
  state: InMemoryAuthState;
  userAccounts: InMemoryUserAccountAdapter;
  verificationTokens: InMemoryVerificationTokenAdapter;
  passwordResetTokens: InMemoryPasswordResetTokenAdapter;
  refreshSessions: InMemoryRefreshSessionAdapter;
  hasher: HasherFake;
  registrationAttempts: { count: jest.Mock };
  limiter: LimiterFake;
  /** The clock `limiter` reads; advance it to cross a window boundary. */
  clock: { now: number };
  queueAge: QueueAgeFake;
  tokenIssuer: TokenFake;
  passwordResetTokenIssuer: PasswordResetTokenFake;
  refreshTokenIssuer: RefreshTokenIssuerFake;
  accessTokenIssuer: AccessTokenIssuerFake;
  revocations: InMemoryUserAccessTokenRevocationAdapter;
  mfa: MfaFake;
  securityEvents: AuthSecurityEventsFake;
  reset: () => void;
}

export interface LocalAuthTestSuite {
  readonly context: LocalAuthTestContext;
  seedActiveAccount(): void;
}

/**
 * One local-auth HTTP suite's lifecycle (register N9): create the context
 * in beforeAll, reset it before each test, close the app after all.
 */
export function createLocalAuthTestSuite(
  ...args: Parameters<typeof createLocalAuthTestContext>
): LocalAuthTestSuite {
  let context: LocalAuthTestContext | undefined;
  beforeAll(async () => {
    context = await createLocalAuthTestContext(...args);
  });
  afterAll(async () => {
    await context?.app.close();
  });
  beforeEach(() => {
    context?.reset();
  });
  const suite: LocalAuthTestSuite = {
    get context() {
      if (context === undefined) {
        throw new Error('The local Auth test context has not been initialized');
      }
      return context;
    },
    seedActiveAccount() {
      seedAccount(suite.context.state, {
        userId: USER_ID,
        email: EMAIL,
        username: 'person_01',
        passwordHash: '$argon2id$fake',
      });
    },
  };
  return suite;
}

/** Creates an isolated Auth app with in-memory adapters and optional overrides. */
export async function createLocalAuthTestContext(
  accessTokenVerifierOverride?: UserAccessTokenVerifierPort,
  requestLogStream?: RequestLogStream,
  configureFastify?: (fastify: FastifyInstance) => void,
  clientSecret?: string,
  revocationRecordOverride?: UserAccessTokenRevocationRecordPort,
  dpopPolicy: DpopGuardPolicy = {
    mode: 'off',
    verifier: { verify: async () => undefined },
  },
  closure?: {
    readonly store: CloseOwnAccountStore;
    readonly erase: EraseUserAccountPort['erase'];
  },
): Promise<LocalAuthTestContext> {
  const state = createInMemoryAuthState();
  const userAccounts = new InMemoryUserAccountAdapter(state);
  const verificationTokens = new InMemoryVerificationTokenAdapter(state);
  const passwordResetTokens = new InMemoryPasswordResetTokenAdapter(state);
  const passwordChanges = new InMemoryPasswordChangeAdapter(state);
  const refreshSessions = new InMemoryRefreshSessionAdapter(state);
  const hasher = new HasherFake();
  // Advanceable so a test can cross a rate-limit window boundary.
  const clock = { now: Date.now() };
  const limiter = new LimiterFake(() => clock.now);
  const queueAge = new QueueAgeFake();
  const tokenIssuer = new TokenFake();
  const passwordResetTokenIssuer = new PasswordResetTokenFake();
  const refreshTokenIssuer = new RefreshTokenIssuerFake();
  const accessTokenIssuer = new AccessTokenIssuerFake();
  const revocations = new InMemoryUserAccessTokenRevocationAdapter();
  const mfa = new MfaFake();
  const securityEvents = new AuthSecurityEventsFake();
  const registrationAttempts = { count: jest.fn(async () => undefined) };
  const accessTokenVerifier: UserAccessTokenVerifierPort = {
    verify: async (token) => {
      if (token === 'ey.fake.access' || token === 'valid.user.access') {
        return verifiedUserAccessToken(
          USER_ID,
          'jti_current_user',
          accessTokenIssuer.lastSession,
        );
      }
      throw new Error('invalid token');
    },
  };
  const moduleBuilder = Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(REGISTRATION_ATTEMPT_COUNTER)
    .useValue(registrationAttempts)
    .overrideProvider(USER_ACCOUNT_REPOSITORY)
    .useValue(userAccounts)
    .overrideProvider(VERIFICATION_TOKEN_REPOSITORY)
    .useValue(verificationTokens)
    .overrideProvider(PASSWORD_RESET_TOKEN_REPOSITORY)
    .useValue(passwordResetTokens)
    .overrideProvider(PASSWORD_CHANGE_REPOSITORY)
    .useValue(passwordChanges)
    .overrideProvider(REFRESH_SESSION_REPOSITORY)
    .useValue(refreshSessions)
    .overrideProvider(PASSWORD_HASHER)
    .useValue(hasher)
    .overrideProvider(VERIFICATION_TOKEN)
    .useValue(tokenIssuer)
    .overrideProvider(PASSWORD_RESET_TOKEN)
    .useValue(passwordResetTokenIssuer)
    .overrideProvider(AUTH_RATE_LIMITER)
    .useValue(limiter)
    .overrideProvider(EMAIL_OUTBOX)
    .useValue({
      withAdmission: async <T>(
        kind: BackpressureEmailKind,
        operation: () => Promise<T>,
      ): Promise<T> => {
        await new EmailOutboxBackpressureGate(
          queueAge,
          (kind) => queueAge.refusals.push(kind),
          () => 0,
        ).admit(kind);
        return operation();
      },
      reserveAuthenticationEmailRecipient: async () => true,
      queue: async () => 'edr_queued',
      withdraw: async () => undefined,
    } satisfies EmailOutboxPort)
    .overrideProvider(USER_ACCESS_TOKEN_ISSUER)
    .useValue(accessTokenIssuer)
    .overrideProvider(USER_ACCESS_TOKEN_VERIFIER)
    .useValue(accessTokenVerifierOverride ?? accessTokenVerifier)
    .overrideProvider(USER_ACCESS_TOKEN_REVOCATION_RECORD)
    .useValue(revocationRecordOverride ?? revocations)
    .overrideProvider(REFRESH_TOKEN_ISSUER)
    .useValue(refreshTokenIssuer)
    .overrideProvider(AUTH_MFA_SERVICE)
    .useValue(mfa)
    .overrideProvider(AUTH_SECURITY_EVENT_RECORDER)
    .useValue(securityEvents)
    .overrideProvider(WEB_SESSION_CLIENT_SECRET)
    .useValue({ resolve: () => clientSecret })
    .overrideProvider(USER_ACCESS_DPOP_POLICY)
    .useValue(dpopPolicy)
    .overrideProvider(USER_ACCESS_VERIFICATION_ADMISSION)
    .useValue(
      new UserAccessVerificationAdmission(
        USER_ACCESS_VERIFICATION_ADMISSION_LIMITS,
        () => clock.now,
      ),
    );
  if (closure !== undefined) {
    moduleBuilder
      .overrideProvider(CLOSE_OWN_ACCOUNT_STORE)
      .useValue(closure.store);
    moduleBuilder
      .overrideProvider(ERASE_USER_ACCOUNT)
      .useValue({ erase: closure.erase });
  }
  const moduleRef = await moduleBuilder.compile();

  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    new FastifyAdapter({
      ...createAppFastifyProxyOptions('172.16.7.1'),
      ...(requestLogStream === undefined
        ? {}
        : createRequestLogging(requestLogStream)),
      genReqId: () => generateRequestId(),
    }),
  );
  const fastify = app.getHttpAdapter().getInstance();
  registerTestHttpApplication(app);
  configureFastify?.(fastify);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  const reset = (): void => {
    state.reset();
    registrationAttempts.count.mockClear();
    hasher.hashCalls.length = 0;
    hasher.result = true;
    hasher.verifyByHash = false;
    limiter.reset();
    clock.now = Date.now();
    queueAge.reset();
    accessTokenIssuer.fail = false;
    accessTokenIssuer.lastSession = undefined;
    revocations.reset();
    refreshSessions.failCreateRefreshSession = false;
    refreshSessions.failFindRefreshToken = false;
    tokenIssuer.reset();
    mfa.loginResult = { kind: 'none' };
    passwordResetTokenIssuer.reset();
    refreshTokenIssuer.reset();
    securityEvents.reset();
  };

  return {
    app,
    state,
    userAccounts,
    verificationTokens,
    passwordResetTokens,
    refreshSessions,
    hasher,
    registrationAttempts,
    limiter,
    clock,
    queueAge,
    tokenIssuer,
    passwordResetTokenIssuer,
    refreshTokenIssuer,
    accessTokenIssuer,
    revocations,
    mfa,
    securityEvents,
    reset,
  };
}
