import { invalidUserAccessToken } from '@/modules/auth/shared/application/local-auth-errors';
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { AppError } from '@/common/errors/app-error';
import { authenticationConfigurationInvalid } from '@/common/errors/auth-boundary-errors';
import { isRecord } from '@/common/is-record';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import {
  databaseUnavailableError,
  isPostgresUnavailable,
} from '@/common/postgres/postgres-unavailable-error';
import {
  USER_ACCOUNT_REPOSITORY,
  type UserAccountRepositoryPort,
} from '@/modules/auth/accounts/application/user-account.port';
import type { LocalAccountStatus } from '@/modules/auth/local-credentials/public/local-auth';
import {
  AUTH_RATE_LIMITER,
  type AuthRateLimiterPort,
} from '@/modules/auth/rate-limit/application/auth-rate-limiter.port';
import {
  authCallerGroup,
  authRateLimited,
  enforceAuthRateLimitsWithRejectionMetric,
} from '@/modules/auth/rate-limit/public/auth-rate-limit';
import {
  USER_ACCESS_TOKEN_REVOCATION_RECORD,
  type UserAccessTokenRevocationRecordPort,
} from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import {
  type DpopGuardPolicy,
  USER_ACCESS_DPOP_POLICY,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';
import {
  USER_ACCESS_TOKEN_VERIFIER,
  type UserAccessSession,
  type UserAccessTokenVerifierPort,
  type VerifiedUserAccessToken,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import {
  USER_ACCESS_VERIFICATION_ADMISSION,
  type UserAccessVerificationAdmission,
  type UserAccessVerificationTicket,
} from '@/modules/auth/web-sessions/application/access-token/user-access-verification-admission';
import { PositiveUserAccessTokenRevocationCache } from './positive-user-access-token-revocation-cache';

declare module 'fastify' {
  interface FastifyRequest {
    aihubUser?: {
      readonly userId: string;
      readonly session?: UserAccessSession;
      readonly proofKeyJkt?: string;
    };
  }
}

function requiredToken(): AppError {
  return new AppError({
    code: 'AUTH_USER_ACCESS_TOKEN_REQUIRED',
    message: 'User access token is required',
    retryable: false,
  });
}

const BEARER_CHALLENGE = 'Bearer';
const DPOP_CHALLENGE = 'DPoP algs="ES256"';
const BEARER_REQUEST_RATE_LIMIT = {
  scope: 'bearer_user',
  limit: 120,
  windowMs: 60_000,
} as const;

function challenge(
  context: ExecutionContext,
  value: string = BEARER_CHALLENGE,
): void {
  const response = context
    .switchToHttp()
    .getResponse<FastifyReply | undefined>();
  response?.header('WWW-Authenticate', value);
}

function replayStateUnavailable(cause: unknown): AppError {
  return new AppError({
    code: 'REDIS_UNAVAILABLE',
    message: 'User access controls are temporarily unavailable',
    retryable: true,
    diagnostic: 'dpop-replay-cache-unavailable',
    cause,
  });
}

/** The request URL the proof must name: trusted-proxy scheme and host, path only. */
function proofTargetUrl(request: FastifyRequest): string {
  const path = request.url.split(/[?#]/u, 1)[0] ?? '';
  return `${request.protocol}://${request.host}${path}`;
}

function verificationOverloaded(): AppError {
  return new AppError({
    code: 'SERVICE_OVERLOADED',
    message: 'User access verification is temporarily overloaded',
    retryable: true,
    retryAfterMs: 1_000,
  });
}

/**
 * ADR-0253: admission is keyed by the trusted peer address only (Fastify's
 * `request.ip`, resolved through the single trusted proxy hop), never by
 * anything inside the unverified token or a caller-written header.
 */
function admitVerification(
  admission: UserAccessVerificationAdmission,
  request: FastifyRequest,
): UserAccessVerificationTicket {
  const decision = admission.admit(authCallerGroup(request.ip));
  if (decision.admitted) return decision.ticket;
  if (decision.reason === 'caller_budget') {
    recordRejected('rate_limit');
    throw authRateLimited(decision.retryAfterMs);
  }
  recordRejected('concurrency');
  throw verificationOverloaded();
}

const ALTERNATE_TOKEN_PARAMETERS = new Set([
  'access_token',
  'accesstoken',
  'authorization',
  'token',
]);

function hasAlternateTokenParameter(source: unknown): boolean {
  if (!isRecord(source)) return false;
  for (const key in source) {
    if (
      Object.hasOwn(source, key) &&
      ALTERNATE_TOKEN_PARAMETERS.has(key.toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

function hasAlternateTokenSource(request: FastifyRequest): boolean {
  const cookies = (request as FastifyRequest & { readonly cookies?: unknown })
    .cookies;
  return (
    hasAlternateTokenParameter(request.query) ||
    hasAlternateTokenParameter(cookies)
  );
}

/** Counts the two separators of a three-part JWT without splitting it. */
function hasThreeJwtSegments(token: string): boolean {
  let separators = 0;
  for (let index = 0; index < token.length; index += 1) {
    if (token.charCodeAt(index) === 46) {
      separators += 1;
      if (separators > 2) return false;
    }
  }
  return separators === 2;
}

@Injectable()
export class UserAccessJwtGuard implements CanActivate {
  private readonly revokedTokenCache =
    new PositiveUserAccessTokenRevocationCache();

  constructor(
    @Inject(USER_ACCESS_TOKEN_VERIFIER)
    private readonly verifier: UserAccessTokenVerifierPort,
    @Inject(USER_ACCOUNT_REPOSITORY)
    private readonly userAccounts: Pick<
      UserAccountRepositoryPort,
      'findUserAccountStatus'
    >,
    @Inject(USER_ACCESS_TOKEN_REVOCATION_RECORD)
    private readonly revocations: UserAccessTokenRevocationRecordPort,
    @Inject(USER_ACCESS_DPOP_POLICY)
    private readonly dpop: DpopGuardPolicy,
    @Inject(AUTH_RATE_LIMITER)
    private readonly rateLimiter: AuthRateLimiterPort,
    @Inject(USER_ACCESS_VERIFICATION_ADMISSION)
    private readonly admission: UserAccessVerificationAdmission,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const header = request.headers.authorization;
    if (hasAlternateTokenSource(request)) {
      challenge(context);
      throw invalidUserAccessToken();
    }
    if (header === undefined) {
      challenge(context);
      throw requiredToken();
    }

    if (typeof header !== 'string') {
      challenge(context);
      throw invalidUserAccessToken();
    }

    const parts = header.trim().split(/\s+/u);
    const token = parts[1];
    const scheme = parts[0]?.toLowerCase();
    const dpopScheme = scheme === 'dpop' && this.dpop.mode !== 'off';
    const failure = this.dpop.mode === 'enforce' ? DPOP_CHALLENGE : undefined;
    if (
      parts.length !== 2 ||
      (scheme !== 'bearer' && !dpopScheme) ||
      token === undefined ||
      !hasThreeJwtSegments(token)
    ) {
      challenge(context, failure);
      throw invalidUserAccessToken();
    }

    const ticket = admitVerification(this.admission, request);
    let verified: VerifiedUserAccessToken;
    try {
      try {
        verified = await this.verifier.verify(token);
      } catch {
        challenge(context, failure);
        throw invalidUserAccessToken();
      }

      // Counted before any refusal below, so Bearer use that `enforce` turns away
      // still shows up as traffic that has not migrated.
      this.dpop.recordUse?.({
        scheme: dpopScheme ? 'dpop' : 'bearer',
        session: verified.session?.kind ?? 'none',
      });

      if (dpopScheme) {
        await this.verifyProof(context, request, token, verified, () =>
          ticket.verificationFinished(),
        );
      } else if (
        this.dpop.mode === 'enforce' &&
        verified.session?.kind === 'web'
      ) {
        // A web-session token must prove possession of its key; Bearer no longer qualifies.
        challenge(context, DPOP_CHALLENGE);
        throw invalidUserAccessToken();
      }
      // ADR-0253: an accepted credential owes the address nothing; only refused
      // verification work stays charged.
      ticket.accepted();
    } finally {
      ticket.verificationFinished();
    }

    if (
      this.revokedTokenCache.has({
        issuer: verified.issuer,
        jti: verified.jti,
        now: new Date(),
      })
    ) {
      challenge(context);
      throw invalidUserAccessToken();
    }

    // ADR-0229: unknown revocation state spends before authoritative reads, so
    // a budget refusal costs no database round trip.
    await enforceAuthRateLimitsWithRejectionMetric(this.rateLimiter, [
      { ...BEARER_REQUEST_RATE_LIMIT, key: verified.userId },
    ]);

    let status: LocalAccountStatus | undefined;
    try {
      status = await this.userAccounts.findUserAccountStatus(verified.userId);
    } catch (error) {
      if (error instanceof AppError && error.code === 'DATABASE_UNAVAILABLE') {
        throw error;
      }
      if (isPostgresUnavailable(error)) {
        throw databaseUnavailableError(error);
      }
      throw authenticationConfigurationInvalid({ cause: error });
    }
    if (status !== 'active') {
      challenge(context);
      throw invalidUserAccessToken();
    }

    const now = new Date();
    const revoked = await this.revocations.isRevoked({
      issuer: verified.issuer,
      jti: verified.jti,
      now,
    });
    if (revoked) {
      this.revokedTokenCache.remember({
        issuer: verified.issuer,
        jti: verified.jti,
        validUntil: verified.validUntil,
        now,
      });
      challenge(context);
      throw invalidUserAccessToken();
    }

    request.aihubUser = {
      userId: verified.userId,
      ...(verified.session === undefined ? {} : { session: verified.session }),
      ...(dpopScheme && verified.jkt !== undefined
        ? { proofKeyJkt: verified.jkt }
        : {}),
    };

    return true;
  }

  private async verifyProof(
    context: ExecutionContext,
    request: FastifyRequest,
    accessToken: string,
    verified: VerifiedUserAccessToken,
    onCryptoFinished: () => void,
  ): Promise<void> {
    const proof = request.headers['dpop'];
    if (typeof proof !== 'string' || verified.jkt === undefined) {
      challenge(context, DPOP_CHALLENGE);
      throw invalidUserAccessToken();
    }
    try {
      await this.dpop.verifier.verify(
        {
          proof,
          method: request.method,
          url: proofTargetUrl(request),
          accessToken,
          expectedJkt: verified.jkt,
          issuer: verified.issuer,
        },
        onCryptoFinished,
      );
    } catch (error) {
      if (error instanceof AppError) {
        challenge(context, DPOP_CHALLENGE);
        throw error;
      }
      // Replay state could not be read: refuse rather than trust an unchecked proof.
      throw replayStateUnavailable(error);
    }
  }
}
