import { internalError } from '@/common/errors/app-error';
import type { ConfigType } from '@nestjs/config';

import { prefixedIdGenerator } from '@/common/ids/prefixed-id';
import {
  REDIS_NO_REPLAY_OPTIONS,
  createRedisClient,
} from '@/common/redis/create-redis-client';
import { opaqueTokenIssuer } from '@/common/security/opaque-token-issuer';
import { appConfig } from '@/config/runtime-configuration';
import {
  RUNTIME_CONNECTION_CONFIGURATION,
  type RuntimeConnectionConfigurationPort,
} from '@/modules/secrets/application/runtime-connection-configuration.port';
import {
  RUNTIME_SECRET_PROVIDER,
  type RuntimeSecretProvider,
} from '@/modules/secrets/application/runtime-secret-provider.port';
import type { Provider } from '@nestjs/common';

import { userAccessTokenAudience } from '@/modules/auth/web-sessions/application/access-token/user-access-token-audience';
import {
  DPOP_REPLAY_CACHE,
  type DpopGuardPolicy,
  type DpopReplayCachePort,
  USER_ACCESS_DPOP_POLICY,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token-dpop.port';
import {
  USER_ACCESS_TOKEN_ISSUER,
  USER_ACCESS_TOKEN_VERIFIER,
} from '@/modules/auth/web-sessions/application/access-token/user-access-token.port';
import {
  USER_ACCESS_VERIFICATION_ADMISSION,
  USER_ACCESS_VERIFICATION_ADMISSION_LIMITS,
  UserAccessVerificationAdmission,
} from '@/modules/auth/web-sessions/application/access-token/user-access-verification-admission';
import {
  WEB_SESSION_CLIENT_SECRET,
  type WebSessionClientSecretPort,
} from '@/modules/auth/web-sessions/application/web-session-client-secret.port';
import { WEB_SESSION_POLICY } from '@/modules/auth/web-sessions/application/web-session-policy';
import { WEB_SESSION_REPOSITORY } from '@/modules/auth/web-sessions/application/web-session-repository.port';
import {
  WEB_SESSION_ID,
  WEB_SESSION_TOKEN_ISSUER,
  type WebSessionTokenIssuerPort,
} from '@/modules/auth/web-sessions/application/web-session-token.port';
import {
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { JoseDpopProofVerifier } from './jose-dpop-proof.verifier';
import {
  JoseUserAccessTokenService,
  USER_ACCESS_TOKEN_CRYPTO,
} from './jose-user-access-token.service';
import { PostgresWebSessionRepository } from './postgres-web-session.repository';
import {
  RedisDpopReplayCache,
  UNAVAILABLE_DPOP_REPLAY_CACHE,
} from './redis-dpop-replay-cache';
import { recordUserAccessTokenUse } from './user-access-token-use-metric';

/** Shared by User Access JWT verification and DPoP proof `iat` checks. */
const USER_ACCESS_CLOCK_SKEW_SECONDS = 60;

/** Binds access-token verification to the configured database scope. */
function createUserAccessTokenCrypto(
  provider: RuntimeSecretProvider,
  configuration: ConfigType<typeof appConfig>,
): JoseUserAccessTokenService {
  const issuer = configuration.AIHUB_USER_ACCESS_ISSUER?.trim();
  if (issuer === undefined || issuer.length === 0) {
    throw internalError('AIHUB_USER_ACCESS_ISSUER is required');
  }
  const runtime = provider.getSnapshot().userAccessJwt;
  return new JoseUserAccessTokenService({
    privateKeyPem: runtime.privateKeyPem,
    keyId: runtime.keyId,
    issuer,
    audience: userAccessTokenAudience(
      configuration.AIHUB_RUNTIME_DATABASE_SCOPE,
    ),
    expiresInSeconds: 900,
    clockSkewSeconds: USER_ACCESS_CLOCK_SKEW_SECONDS,
  });
}

export const WEB_SESSION_PROVIDERS: Provider[] = [
  {
    // A Redis client exists only when DPoP is on; with `off` nothing connects.
    provide: DPOP_REPLAY_CACHE,
    inject: [appConfig.KEY, RUNTIME_CONNECTION_CONFIGURATION],
    useFactory: (
      configuration: ConfigType<typeof appConfig>,
      connectionConfig: RuntimeConnectionConfigurationPort,
    ): DpopReplayCachePort => {
      const redisUrl = connectionConfig.redisUrl?.trim();
      if (
        configuration.AIHUB_DPOP_MODE === 'off' ||
        redisUrl === undefined ||
        redisUrl.length === 0
      ) {
        return UNAVAILABLE_DPOP_REPLAY_CACHE;
      }
      return new RedisDpopReplayCache(
        createRedisClient(redisUrl, {
          commandTimeoutMs: 500,
          ...REDIS_NO_REPLAY_OPTIONS,
        }),
      );
    },
  },
  {
    provide: USER_ACCESS_DPOP_POLICY,
    inject: [appConfig.KEY, DPOP_REPLAY_CACHE],
    useFactory: (
      configuration: ConfigType<typeof appConfig>,
      replayCache: DpopReplayCachePort,
    ): DpopGuardPolicy => ({
      mode: configuration.AIHUB_DPOP_MODE,
      recordUse: recordUserAccessTokenUse,
      verifier: new JoseDpopProofVerifier(replayCache, {
        clockSkewSeconds: USER_ACCESS_CLOCK_SKEW_SECONDS,
      }),
    }),
  },
  {
    // One per process: every module's UserAccessJwtGuard instance shares it,
    // so the bound is per process rather than per hosting module (ADR-0253).
    provide: USER_ACCESS_VERIFICATION_ADMISSION,
    useFactory: (): UserAccessVerificationAdmission =>
      new UserAccessVerificationAdmission(
        USER_ACCESS_VERIFICATION_ADMISSION_LIMITS,
      ),
  },
  {
    // Web Sessions live in their own table beside the four refresh tables, so
    // they get their own adapter over the same pool: the pool and its shutdown
    // stay single without this module's data living in one giant class.
    provide: PostgresWebSessionRepository,
    inject: [RUNTIME_PRISMA_CLIENT],
    useFactory: (runtime: PrismaClientHolder): PostgresWebSessionRepository =>
      new PostgresWebSessionRepository(runtime.prisma),
  },
  {
    provide: WEB_SESSION_REPOSITORY,
    useExisting: PostgresWebSessionRepository,
  },
  {
    provide: WEB_SESSION_TOKEN_ISSUER,
    useFactory: (): WebSessionTokenIssuerPort =>
      opaqueTokenIssuer(WEB_SESSION_POLICY.prefix, WEB_SESSION_POLICY.ttlMs),
  },
  {
    provide: WEB_SESSION_ID,
    useFactory: () => prefixedIdGenerator(WEB_SESSION_POLICY.prefix),
  },
  {
    // The runtime provider owns the live value; absent local configuration fails closed.
    provide: WEB_SESSION_CLIENT_SECRET,
    inject: [RUNTIME_SECRET_PROVIDER],
    useFactory: (
      provider: RuntimeSecretProvider,
    ): WebSessionClientSecretPort => ({
      resolve: () => provider.getSnapshot().webSession?.clientSecret,
    }),
  },
];

export const USER_ACCESS_TOKEN_CRYPTO_PROVIDERS: Provider[] = [
  {
    provide: USER_ACCESS_TOKEN_CRYPTO,
    useFactory: createUserAccessTokenCrypto,
    inject: [RUNTIME_SECRET_PROVIDER, appConfig.KEY],
  },
  {
    provide: USER_ACCESS_TOKEN_ISSUER,
    useExisting: USER_ACCESS_TOKEN_CRYPTO,
  },
  {
    provide: USER_ACCESS_TOKEN_VERIFIER,
    useExisting: USER_ACCESS_TOKEN_CRYPTO,
  },
];
