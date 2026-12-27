import { AppError } from '@/common/errors/app-error';
import type { IdMinter } from '@/common/ids/prefixed-id';
import {
  type AuthenticatedCredentials,
  type CredentialCheckPorts,
  rejectCredentials,
} from '@/modules/auth/local-credentials/public/credential-check';
import { signInWithPassword } from '@/modules/auth/local-credentials/public/password-sign-in';
import type {
  AuthMfaServicePort,
  MfaSessionProof,
} from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import { type AuthRateLimiterPort } from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  authCallerGroup,
  enforceAuthRateLimits,
} from '@/modules/auth/rate-limit/public/auth-rate-limit';
import type { AuthClock } from '@/modules/auth/shared/application/auth-clock';
import type { AuthSecurityEventRecorderPort } from '@/modules/auth/shared/application/auth-security-event.port';
import { type VerificationTokenRepositoryPort } from '@/modules/auth/verification/application/verification-token-repository.port';
import { type VerificationTokenPort } from '@/modules/auth/verification/application/verification-token.port';
import {
  enforceWebSessionVerificationRateLimit,
  signInFromVerification,
} from '@/modules/auth/verification/public/verification-sign-in';
import {
  type IssuedUserAccessToken,
  type UserAccessTokenIssuerPort,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import type { DpopProofKeyInput } from './dpop-proof-key';
import { webSessionUnavailable } from './web-session-errors';
import { WEB_SESSION_POLICY } from './web-session-policy';
import { type WebSessionRepositoryPort } from './web-session-repository.port';
import {
  type CreateWebSessionOutcome,
  type CreatedWebSession,
  type WebSessionServicePort,
} from './web-session-service.port';
import { type WebSessionTokenIssuerPort } from './web-session-token.port';

export interface WebSessionIssuers {
  readonly sessionTokens: WebSessionTokenIssuerPort;
  readonly accessTokens: UserAccessTokenIssuerPort;
  readonly newSessionId: IdMinter;
}

export interface WebSessionVerificationTokens {
  readonly store: VerificationTokenRepositoryPort;
  readonly tokens: VerificationTokenPort;
}

/** Exchange failures use a validated end-user address and the presented token hash. */
const EXCHANGE_IP_RATE_LIMIT = {
  scope: 'web_session_exchange_ip',
  limit: 20,
  windowMs: 5 * 60 * 1000,
} as const satisfies {
  readonly scope: Parameters<AuthRateLimiterPort['consume']>[0]['scope'];
  readonly limit: number;
  readonly windowMs: number;
};

const EXCHANGE_TOKEN_RATE_LIMIT = {
  scope: 'web_session_exchange_token',
  limit: 5,
  windowMs: 15 * 60 * 1000,
} as const satisfies {
  readonly scope: Parameters<AuthRateLimiterPort['consume']>[0]['scope'];
  readonly limit: number;
  readonly windowMs: number;
};

/**
 * One code for every session that cannot be exchanged: expired, revoked,
 * unknown, malformed, or belonging to an account that is no longer active. The
 * caller clears the cookie and asks for a sign-in either way, so the reason is
 * recorded for diagnostics and never published.
 */
function invalidWebSession(): AppError {
  return new AppError({
    code: 'AUTH_WEB_SESSION_INVALID',
    message: 'Web session is invalid',
    retryable: false,
  });
}

/**
 * The Web Session slice of the auth module, kept beside local login rather
 * than inside it so each Web Session route owns a method here and a route in
 * one controller: creation from a password or verification token, exchange,
 * and logout all share the same durable session boundary.
 *
 * A Web Session is not a Refresh Session: its token does not rotate, belongs to
 * no token family, and its row is `web_sessions`, not `refresh_tokens`.
 */
export class WebSessionService implements WebSessionServicePort {
  constructor(
    private readonly webSessions: WebSessionRepositoryPort,
    private readonly issuers: WebSessionIssuers,
    private readonly credentials: CredentialCheckPorts,
    private readonly clock: AuthClock,
    private readonly verification: WebSessionVerificationTokens,
    private readonly mfa: AuthMfaServicePort,
    private readonly securityEvents: AuthSecurityEventRecorderPort,
  ) {}

  async createWebSession(
    input: {
      readonly email: string;
      readonly password: string;
      readonly mfa_code?: string;
    },
    endUserIp: string,
  ): Promise<CreateWebSessionOutcome> {
    const outcome = await signInWithPassword(
      {
        credentials: this.credentials,
        mfa: this.mfa,
        clock: this.clock,
        securityEvents: this.securityEvents,
      },
      input,
      endUserIp,
      {
        mapUpgradeFailure: (error) =>
          error instanceof AppError ? error : webSessionUnavailable(error),
        issue: async (credentials, now, ip, mfaProof) =>
          this.commitSession(
            credentials,
            this.issuers.sessionTokens.issue(now),
            now,
            ip,
            mfaProof,
          ),
      },
    );
    return outcome.kind === 'mfa-required'
      ? outcome
      : { kind: 'created', session: outcome.session };
  }

  /**
   * The user is already known here: the verification token carries the account,
   * so there is no password to check and no credential check to bypass. What
   * decides the outcome is the Signup Browser Binding, compared inside the same
   * conditional claim the browser-facing verify route uses — which is what
   * makes "one token, at most one session, whatever its kind" true rather than
   * two paths hoping to agree.
   */
  async createWebSessionFromVerification(input: {
    readonly token: string;
    readonly browserBinding: string | undefined;
    readonly password?: string | undefined;
  }): Promise<CreatedWebSession | undefined> {
    return signInFromVerification(
      {
        store: this.verification.store,
        tokens: this.verification.tokens,
        passwordHasher: this.credentials.passwordHasher,
        clock: this.clock,
        securityEvents: this.securityEvents,
        enforceRateLimit: async (token) =>
          enforceWebSessionVerificationRateLimit(
            this.credentials.rateLimiter,
            this.verification.tokens.hash(token),
          ),
        mapConsumeFailure: webSessionUnavailable,
      },
      input,
      (now) => {
        // The token and its claim commit in one durable repository step.
        const token = this.issuers.sessionTokens.issue(now);
        return {
          signInSession: {
            kind: 'web-session',
            sessionId: this.issuers.newSessionId(now),
            token,
            issuedAt: now,
          },
          issue: async () => ({ token: token.raw, expiresAt: token.expiresAt }),
        };
      },
    );
  }

  /**
   * Exchange a Web Session for a JWT, claiming its first proof-key thumbprint
   * once and sliding the session expiry forward. The JWT itself is not stored.
   */
  async exchangeWebSession(
    input: {
      readonly token: string | undefined;
      readonly proofKey?: DpopProofKeyInput | undefined;
    },
    endUserIp: string | undefined,
  ): Promise<IssuedUserAccessToken> {
    if (input.token === undefined || input.token.length === 0) {
      throw invalidWebSession();
    }

    const tokenHash = this.issuers.sessionTokens.hash(input.token);
    const now = this.clock.now();

    let userId: string;
    let sessionId: string;
    let sessionProofKeyJkt: string | undefined;
    try {
      const session = await this.webSessions.findExchangeableWebSession({
        tokenHash,
        now,
      });
      // An active account is the condition of the exchange, checked beside the
      // session rather than inside it: disabling an account has to stop every
      // session it owns, not revoke them.
      if (session === undefined) {
        await this.enforceExchangeFailureLimits(tokenHash, endUserIp);
        throw invalidWebSession();
      }
      const status = await this.credentials.userAccounts.findUserAccountStatus(
        session.userId,
      );
      if (status !== 'active') {
        await this.enforceExchangeFailureLimits(tokenHash, endUserIp);
        throw invalidWebSession();
      }
      userId = session.userId;
      sessionId = session.sessionId;
      sessionProofKeyJkt = session.proofKeyJkt;
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      // The store owns the rows, so an outage here is a temporary fault the
      // caller must be able to tell from a bad session: `503`, and no
      // credential, so the BFF keeps its cookie.
      throw webSessionUnavailable(error);
    }

    // Sign before the final durable check, but publish nothing until it passes.
    // If the session already has a key, its thumbprint must stay the same; an
    // unset key can be claimed once with a compare-and-set in the repository.
    const issued = await this.issuers.accessTokens.issue(
      userId,
      { kind: 'web', id: sessionId },
      input.proofKey,
    );
    if (
      sessionProofKeyJkt !== undefined &&
      issued.proofKeyJkt !== sessionProofKeyJkt
    ) {
      await this.enforceExchangeFailureLimits(tokenHash, endUserIp);
      throw invalidWebSession();
    }
    // A bound key never changes and was just checked, so only an unbound session
    // pays for the locking claim.
    if (sessionProofKeyJkt === undefined && issued.proofKeyJkt !== undefined) {
      try {
        await this.webSessions.bindWebSessionProofKey({
          tokenHash,
          proofKeyJkt: issued.proofKeyJkt,
          now: this.clock.now(),
        });
      } catch (error) {
        throw webSessionUnavailable(error);
      }
    }

    const checkedAt = this.clock.now();
    await this.renewSession(tokenHash, checkedAt);
    let stillExchangeable;
    try {
      stillExchangeable = await this.webSessions.findExchangeableWebSession({
        tokenHash,
        now: checkedAt,
      });
    } catch (error) {
      throw webSessionUnavailable(error);
    }
    if (
      stillExchangeable === undefined ||
      stillExchangeable.proofKeyJkt !== issued.proofKeyJkt
    ) {
      await this.enforceExchangeFailureLimits(tokenHash, endUserIp);
      throw invalidWebSession();
    }
    return issued;
  }

  /**
   * End exactly the presented session, quietly and idempotently.
   *
   * No rate-limit dimension, deliberately, and this is where a reader would look
   * for one: logout has no session failure to count. Every token it is offered —
   * valid, revoked, unknown, expired, malformed, or offered in a transport it
   * refuses to read — answers the same `204`, so a counter here would only ever
   * measure how often a BFF logs somebody out. Guessing opaque tokens is what
   * the exchange's `web_session_exchange_token` dimension is for, and logout
   * does not widen it: presenting a token here does not look one up.
   *
   * Revoking by hash needs no read: the conditional update matches no row for an
   * unknown, already-revoked, or expired session, which is the same `204` as a
   * successful one.
   */
  async revokeWebSession(input: {
    readonly token: string | undefined;
  }): Promise<void> {
    if (input.token === undefined || input.token.length === 0) {
      return;
    }

    try {
      await this.webSessions.revokeWebSession({
        tokenHash: this.issuers.sessionTokens.hash(input.token),
        revokedAt: this.clock.now(),
      });
    } catch (error) {
      // The only failure logout may report. A BFF that cannot tell "could not
      // end it" from "already ended" would clear a cookie whose session is
      // still live, so an unreachable store is a retryable `503` and not the
      // quiet `204` every unusable session gets.
      throw webSessionUnavailable(error);
    }
  }

  /**
   * Forward-only sliding expiry, throttled to one write per hour. The repository
   * matches no row when the last renewal is too recent, when the session was
   * revoked or expired in between, or when another request won the update first;
   * the final session read distinguishes throttling from revocation. A
   * store that throws is a failure, and becomes `503` rather than a silently
   * unrenewed session the caller was told nothing about.
   */
  private async renewSession(tokenHash: string, now: Date): Promise<void> {
    try {
      await this.webSessions.renewWebSession({
        tokenHash,
        now,
        ttlMs: WEB_SESSION_POLICY.ttlMs,
        renewalIntervalMs: WEB_SESSION_POLICY.renewalIntervalMs,
      });
    } catch (error) {
      throw webSessionUnavailable(error);
    }
  }

  /**
   * Fail closed: the token reaches the BFF only after its row is committed. A
   * durable-store outage is a retryable 503 rather than a 500, so the BFF can
   * tell a temporary fault from a bad credential and keep no half state.
   */
  private async commitSession(
    credentials: AuthenticatedCredentials,
    token: ReturnType<WebSessionTokenIssuerPort['issue']>,
    now: Date,
    endUserIp: string,
    mfaProof?: MfaSessionProof,
  ): Promise<CreatedWebSession> {
    let created: boolean;
    try {
      created = await this.webSessions.createWebSession({
        sessionId: this.issuers.newSessionId(now),
        userId: credentials.userId,
        expectedPasswordHash: credentials.passwordHash,
        token,
        now,
        ...(mfaProof === undefined ? {} : { mfaProof }),
      });
    } catch (error) {
      throw webSessionUnavailable(error);
    }

    if (!created) {
      await rejectCredentials(
        this.credentials.rateLimiter,
        endUserIp,
        credentials.email,
      );
    }

    return { token: token.raw, expiresAt: token.expiresAt };
  }

  /**
   * Failures only, exactly as the refresh route counts them: a working BFF
   * exchanging a session it holds never touches a counter, so a rate-limited
   * caller is one that first presented a session AIHUB could not use. The token
   * dimension is keyed by the stored hash, never by the raw credential.
   */
  private async enforceExchangeFailureLimits(
    tokenHash: string,
    endUserIp: string | undefined,
  ): Promise<void> {
    // Both dimensions are spent before the refusal is built, so a caller held by
    // the token budget is also charged for the address budget and is told the
    // longer of the two waits.
    await enforceAuthRateLimits(this.credentials.rateLimiter, [
      ...(endUserIp === undefined
        ? []
        : [{ ...EXCHANGE_IP_RATE_LIMIT, key: authCallerGroup(endUserIp) }]),
      { ...EXCHANGE_TOKEN_RATE_LIMIT, key: tokenHash },
    ]);
  }
}
