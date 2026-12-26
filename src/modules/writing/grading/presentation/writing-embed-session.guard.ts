import { AppError } from '@/common/errors/app-error';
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
} from '@/modules/writing/grading/application/writing-embed-config.port';
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
} from '@nestjs/common';

declare module 'fastify' {
  interface FastifyRequest {
    aihubWritingEmbedSession?: WritingEmbedSession;
  }
}

function unauthorized(): AppError {
  return new AppError({
    code: 'UNAUTHORIZED',
    message: 'Writing embed session is unavailable',
    retryable: false,
  });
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
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (this.config.AIHUB_WRITING_EMBED_SESSIONS_ENABLED !== true) {
      throw new AppError({
        code: 'FORBIDDEN',
        message: 'Writing embed sessions are disabled for this tier',
        retryable: false,
      });
    }
    const token = this.token(request.headers.authorization);
    const session =
      token === undefined ? undefined : await this.sessions.find(token);
    if (session === undefined || session.expiresAt.getTime() <= Date.now())
      throw unauthorized();
    const environment = this.config.AIHUB_RUNTIME_DATABASE_SCOPE;
    if (environment !== session.environment) throw unauthorized();

    if (this.authenticator.authenticateByHash === undefined)
      throw unauthorized();
    let key: AuthenticatedApiKey;
    try {
      key = await this.authenticator.authenticateByHash({
        hash: session.apiKeyHash,
        environment,
        clientIp: request.ip || 'unknown',
      });
    } catch (error) {
      if (
        error instanceof AppError &&
        [
          'UNAUTHORIZED',
          'FORBIDDEN',
          'ENVIRONMENT_NOT_ALLOWED',
          'RATE_LIMITED',
        ].includes(error.code)
      )
        throw unauthorized();
      throw error;
    }
    if (
      key.organizationId !== session.organizationId ||
      !key.scopes.includes('writing.exercise')
    )
      throw unauthorized();

    const embed = await this.configs.findByEmbedId(session.embedId);
    if (
      embed === undefined ||
      embed.organizationId !== session.organizationId ||
      embed.environment !== session.environment ||
      !embed.origins.includes(session.parentOrigin)
    )
      throw unauthorized();
    try {
      if (
        await this.fence.isFenced({
          organizationId: session.organizationId,
          endUserId: session.endUserId,
        })
      )
        throw unauthorized();
    } catch (error) {
      if (error instanceof AppError && error.code === 'UNAUTHORIZED')
        throw error;
      throw databaseUnavailableError(
        error,
        'End-user erasure fence unavailable',
      );
    }

    const sessionLimit = await this.limiter.consume({
      organizationId: `writing-embed-session:${session.tokenHash}`,
      apiKeyId: `writing-embed-session:${session.tokenHash}`,
      rateLimitRpm: 30,
    });
    if (!sessionLimit.allowed)
      throw new AppError({
        code: 'RATE_LIMITED',
        message: 'Rate limit exceeded',
        retryable: true,
        ...(sessionLimit.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: sessionLimit.retryAfterMs }),
      });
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
