import { WRITING_EMBED_SESSION_ROUTES } from '@/catalog/public-routes/writing-embed-session-routes';
import { AppError } from '@/common/errors/app-error';
import { recordRejected } from '@/common/observability/metrics/rejected-metric';
import { databaseUnavailableError } from '@/common/postgres/postgres-unavailable-error';
import {
  RATE_LIMITER,
  type RateLimiterPort,
} from '@/modules/gateway/admission/application/rate-limiter.port';
import {
  API_KEY_AUTHENTICATOR,
  type ApiKeyAuthenticatorPort,
  type AuthenticatedApiKey,
} from '@/modules/identity/api-keys/application/authentication/api-key-authenticator.port';
import {
  REQUEST_ENVIRONMENT_CONFIG,
  type RequestEnvironmentConfig,
} from '@/modules/identity/shared/application/request-environment-config.port';
import type { AuthenticatedRequest } from '@/modules/identity/shared/presentation/user-identity/authenticated-request';
import {
  END_USER_ERASURE_FENCE,
  type EndUserErasureFencePort,
} from '@/modules/privacy/public/end-user-erasure-fence';
import type { WritingEmbedSession } from '@/modules/writing/grading/application/embed-session/writing-embed-session.port';
import { WritingEmbedSessions } from '@/modules/writing/grading/application/embed-session/writing-embed-sessions';
import {
  WRITING_EMBED_CONFIG_REPOSITORY,
  type WritingEmbedConfigRepositoryPort,
  isValidWritingEmbedOrigin,
} from '@/modules/writing/grading/application/writing-embed-config.port';
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { releaseWritingEmbedPermit } from './embed-session/writing-embed-concurrency-gate';

/**
 * Only question-image reads declare this metadata; they spend a dedicated
 * per-session limit instead of the session's 30 RPM, the Organization's
 * `rate_limit_rpm`, or the Sandbox embed bucket.
 */
export const WRITING_EMBED_SESSION_IMAGE_RATE_LIMIT =
  'aihub:writing-embed-session-image-rate-limit';

const SESSION_RATE_LIMIT_RPM = 30;
const SESSION_IMAGE_RATE_LIMIT_RPM = 120;

declare module 'fastify' {
  interface FastifyRequest {
    aihubWritingEmbedSession?: WritingEmbedSession;
  }
}

@Injectable()
export class WritingEmbedSessionGuard implements CanActivate {
  constructor(
    @Inject(WritingEmbedSessions)
    private readonly sessions: WritingEmbedSessions,
    @Inject(API_KEY_AUTHENTICATOR)
    private readonly authenticator: ApiKeyAuthenticatorPort,
    @Inject(WRITING_EMBED_CONFIG_REPOSITORY)
    private readonly configs: WritingEmbedConfigRepositoryPort,
    @Inject(END_USER_ERASURE_FENCE)
    private readonly fence: EndUserErasureFencePort,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiterPort,
    @Inject(REQUEST_ENVIRONMENT_CONFIG)
    private readonly config: RequestEnvironmentConfig,
    @Inject(Reflector)
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const isGradeRoute =
      request.routeOptions.url === WRITING_EMBED_SESSION_ROUTES.grades.path;
    let authorized = false;
    try {
      authorized = await this.authorize(context, request);
      return authorized;
    } finally {
      if (isGradeRoute && !authorized) releaseWritingEmbedPermit(request.raw);
    }
  }

  private async authorize(
    context: ExecutionContext,
    request: AuthenticatedRequest,
  ): Promise<boolean> {
    this.sessions.requireEnabled();
    const token = this.token(request.headers.authorization);
    const session =
      token === undefined ? undefined : await this.sessions.find(token);
    if (session === undefined || session.expiresAt.getTime() <= Date.now())
      throw this.sessions.unauthorizedSession();
    const environment = this.config.AIHUB_RUNTIME_DATABASE_SCOPE;
    if (environment !== session.environment)
      throw this.sessions.unauthorizedSession();

    let key: AuthenticatedApiKey;
    try {
      key = await this.authenticator.authenticateByHash({
        hash: session.apiKeyHash,
        environment,
        forceFresh: true,
      });
    } catch (error) {
      if (
        error instanceof AppError &&
        ['UNAUTHORIZED', 'FORBIDDEN', 'ENVIRONMENT_NOT_ALLOWED'].includes(
          error.code,
        )
      )
        throw this.sessions.unauthorizedSession();
      throw error;
    }
    if (
      key.organizationId !== session.organizationId ||
      !key.scopes.includes('writing.exercise')
    ) {
      recordRejected('auth');
      throw this.sessions.unauthorizedSession();
    }

    const embed = await this.configs.findByEmbedId(session.embedId);
    if (
      embed === undefined ||
      embed.organizationId !== session.organizationId ||
      embed.environment !== session.environment ||
      !isValidWritingEmbedOrigin(session.parentOrigin, session.environment) ||
      !embed.origins.includes(session.parentOrigin)
    )
      throw this.sessions.unauthorizedSession();
    try {
      if (
        await this.fence.isFenced({
          organizationId: session.organizationId,
          endUserId: session.endUserId,
        })
      )
        throw this.sessions.unauthorizedSession();
    } catch (error) {
      if (error instanceof AppError && error.code === 'UNAUTHORIZED')
        throw this.sessions.unauthorizedSession();
      throw databaseUnavailableError(
        error,
        'End-user erasure fence unavailable',
      );
    }

    const imageRoute = this.reflector.getAllAndOverride<boolean>(
      WRITING_EMBED_SESSION_IMAGE_RATE_LIMIT,
      [context.getHandler(), context.getClass()],
    );
    const bucket = imageRoute
      ? `writing-embed-session-image:${session.tokenHash}`
      : `writing-embed-session:${session.tokenHash}`;
    const sessionLimit = await this.limiter.consume({
      organizationId: bucket,
      apiKeyId: bucket,
      rateLimitRpm: imageRoute
        ? SESSION_IMAGE_RATE_LIMIT_RPM
        : SESSION_RATE_LIMIT_RPM,
    });
    if (!sessionLimit.allowed) {
      recordRejected('rate_limit');
      throw new AppError({
        code: 'RATE_LIMITED',
        message: 'Rate limit exceeded',
        retryable: true,
        ...(sessionLimit.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: sessionLimit.retryAfterMs }),
      });
    }
    request.aihubAuth = key;
    request.aihubWritingEmbedSession = session;
    return true;
  }

  private token(header: unknown): string | undefined {
    if (typeof header !== 'string') return undefined;
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(header);
    return match?.[1];
  }
}
