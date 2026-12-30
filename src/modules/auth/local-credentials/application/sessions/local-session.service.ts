import type { LoginRequest } from '@/contracts/auth/local-auth';
import {
  type AuthenticatedCredentials,
  type CredentialCheckPorts,
  rejectCredentials,
} from '@/modules/auth/local-credentials/application/local-credentials';
import { signInWithPassword } from '@/modules/auth/local-credentials/application/password-sign-in';
import {
  type IssuedSession,
  type SessionTokenIssuers,
  issueSession,
} from '@/modules/auth/local-credentials/application/session-token-issuers';
import type {
  AuthMfaServicePort,
  MfaSessionProof,
} from '@/modules/auth/mfa/application/auth-mfa-repository.port';
import {
  type LegalDocumentVersions,
  legalAcceptanceRequiredError,
} from '@/modules/auth/public/legal-acceptance';
import {
  authCallerGroup,
  enforceAuthRateLimits,
} from '@/modules/auth/rate-limit/public/auth-rate-limit';
import type { AuthClock } from '@/modules/auth/shared/application/auth-clock';
import type { AuthSecurityEventRecorderPort } from '@/modules/auth/shared/application/auth-security-event.port';
import {
  invalidRefreshToken,
  invalidUserAccessToken,
} from '@/modules/auth/shared/application/local-auth-errors';
import type { RefreshSessionRepositoryPort } from '@/modules/auth/web-sessions/application/refresh/refresh-session-repository.port';
import {
  type LocalSessionPort,
  type LoginOutcome,
  RefreshRotationCommittedError,
} from './local-session.port';

const SESSION_RATE_LIMITS = {
  refresh: {
    ip: { scope: 'refresh_ip', limit: 20, windowMs: 5 * 60 * 1000 },
    token: { scope: 'refresh_token', limit: 5, windowMs: 15 * 60 * 1000 },
  },
} as const;

/**
 * Login, refresh rotation, logout, and the current-user read. Built by the auth
 * composition root, which passes every collaborator explicitly.
 */
export class LocalSessionService implements LocalSessionPort {
  constructor(
    private readonly credentials: CredentialCheckPorts,
    private readonly refreshSessions: RefreshSessionRepositoryPort,
    private readonly sessionIssuers: SessionTokenIssuers,
    private readonly clock: AuthClock,
    private readonly mfa: AuthMfaServicePort,
    private readonly securityEvents: AuthSecurityEventRecorderPort,
    private readonly legalDocumentVersions: LegalDocumentVersions,
  ) {}

  async currentUser(
    userId: string,
  ): Promise<Awaited<ReturnType<LocalSessionPort['currentUser']>>> {
    const username =
      await this.credentials.userAccounts.findActiveUsername(userId);
    if (username === undefined) {
      throw invalidUserAccessToken();
    }
    const legal = await this.credentials.userAccounts.legalAcceptanceStatus(
      userId,
      {
        termsOfService: this.legalDocumentVersions.termsOfService,
        privacyPolicy: this.legalDocumentVersions.privacyPolicy,
      },
    );
    return {
      username,
      legalAcceptance: {
        current: {
          termsOfService: this.legalDocumentVersions.termsOfService,
          privacyPolicy: this.legalDocumentVersions.privacyPolicy,
        },
        accepted: legal.accepted,
        requiresAcceptance: legal.requiresAcceptance,
      },
    };
  }

  async acceptLegal(
    userId: string,
    input: {
      readonly termsOfServiceVersion?: string;
      readonly privacyPolicyVersion?: string;
    },
  ): Promise<Awaited<ReturnType<LocalSessionPort['currentUser']>>> {
    if (
      (input.termsOfServiceVersion !== undefined &&
        input.termsOfServiceVersion !==
          this.legalDocumentVersions.termsOfService) ||
      (input.privacyPolicyVersion !== undefined &&
        input.privacyPolicyVersion !== this.legalDocumentVersions.privacyPolicy)
    ) {
      throw legalAcceptanceRequiredError();
    }
    const kinds = [
      ...(input.termsOfServiceVersion === undefined
        ? []
        : [
            {
              documentKind: 'terms_of_service' as const,
              documentVersion: this.legalDocumentVersions.termsOfService,
            },
          ]),
      ...(input.privacyPolicyVersion === undefined
        ? []
        : [
            {
              documentKind: 'privacy_policy' as const,
              documentVersion: this.legalDocumentVersions.privacyPolicy,
            },
          ]),
    ];
    const result = await this.credentials.userAccounts.recordLegalAcceptances(
      userId,
      kinds,
      this.clock.now(),
      this.legalDocumentVersions,
    );
    if (result.kind === 'account_inactive') throw invalidUserAccessToken();
    return this.currentUser(userId);
  }

  async login(input: LoginRequest, ip: string): Promise<LoginOutcome> {
    return signInWithPassword(
      {
        credentials: this.credentials,
        mfa: this.mfa,
        clock: this.clock,
        securityEvents: this.securityEvents,
      },
      input,
      ip,
      {
        issue: async (credentials, now, callerIp, mfaProof) =>
          this.startLoginSession(credentials, now, callerIp, mfaProof),
      },
    );
  }

  /**
   * Login mints both tokens and then persists the Refresh Session. The access
   * token is minted first, so a session write failure reaches the client
   * without an access token it could not pair with a cookie.
   */
  private async startLoginSession(
    credentials: AuthenticatedCredentials,
    now: Date,
    ip: string,
    mfaProof?: MfaSessionProof,
  ): Promise<IssuedSession> {
    const refreshToken = this.sessionIssuers.refreshTokens.issue(now);
    const session = await issueSession(
      this.sessionIssuers,
      credentials.userId,
      refreshToken,
    );
    const created = await this.refreshSessions.createRefreshSession({
      userId: credentials.userId,
      token: refreshToken,
      issuedAt: now,
      expectedPasswordHash: credentials.passwordHash,
      ...(mfaProof === undefined ? {} : { mfaProof }),
    });
    if (!created) {
      await rejectCredentials(
        this.credentials.rateLimiter,
        ip,
        credentials.email,
      );
    }
    return session;
  }

  async refresh(
    rawToken: string | undefined,
    ip: string,
  ): Promise<IssuedSession> {
    if (rawToken === undefined || rawToken.length === 0) {
      await this.enforceRefreshFailureLimits(ip);
      throw invalidRefreshToken();
    }

    const tokenHash = this.sessionIssuers.refreshTokens.hash(rawToken);
    const current =
      await this.refreshSessions.findRefreshTokenByHash(tokenHash);
    if (current === undefined) {
      await this.enforceRefreshFailureLimits(ip, tokenHash);
      throw invalidRefreshToken();
    }

    const now = this.clock.now();
    const successor = this.sessionIssuers.refreshTokens.issue(
      now,
      current.familyId,
    );
    const rotation = await this.refreshSessions.rotateRefreshToken({
      tokenId: current.tokenId,
      tokenHash,
      successor,
      now,
    });
    if (rotation.kind === 'invalid') {
      if (rotation.reason === 'used' || rotation.reason === 'revoked') {
        this.securityEvents.record({
          event: 'refresh_reuse',
          userAccountId: current.userId,
          occurredAt: now,
        });
      }
      await this.enforceRefreshFailureLimits(ip, tokenHash);
      throw invalidRefreshToken();
    }
    if (rotation.kind === 'grace_rotated') {
      // The retry of a lost refresh response is not reuse, but it stays
      // visible and distinguishable from ordinary rotation.
      this.securityEvents.record({
        event: 'refresh_grace_reuse',
        userAccountId: rotation.userId,
        occurredAt: now,
      });
    }

    try {
      return await issueSession(
        this.sessionIssuers,
        rotation.userId,
        successor,
      );
    } catch {
      // The successor is durable but unreachable because no response carried
      // it. Revoke the family so that orphan cannot remain live; the cleared
      // cookie sends the caller back to sign-in.
      await this.refreshSessions.revokeRefreshFamilyByTokenHash({
        tokenHash,
        now,
      });
      throw new RefreshRotationCommittedError();
    }
  }

  async logout(rawToken: string | undefined): Promise<void> {
    if (rawToken === undefined || rawToken.length === 0) {
      return;
    }

    await this.refreshSessions.revokeRefreshFamilyByTokenHash({
      tokenHash: this.sessionIssuers.refreshTokens.hash(rawToken),
      now: this.clock.now(),
    });
  }

  private async enforceRefreshFailureLimits(
    ip: string,
    tokenHash?: string,
  ): Promise<void> {
    await enforceAuthRateLimits(this.credentials.rateLimiter, [
      {
        ...SESSION_RATE_LIMITS.refresh.ip,
        key: authCallerGroup(ip),
      },
      ...(tokenHash === undefined
        ? []
        : [
            {
              ...SESSION_RATE_LIMITS.refresh.token,
              key: tokenHash,
            },
          ]),
    ]);
  }
}
