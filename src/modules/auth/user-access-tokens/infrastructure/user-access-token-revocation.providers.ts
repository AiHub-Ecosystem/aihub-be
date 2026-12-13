import type { Provider } from '@nestjs/common';
import Redis from 'ioredis';

import {
  REDIS_NO_REPLAY_OPTIONS,
  createRedisClient,
} from '@/common/redis/create-redis-client';
import {
  RUNTIME_CONNECTION_CONFIGURATION,
  type RuntimeConnectionConfigurationPort,
} from '@/modules/secrets/application/runtime-connection-configuration.port';

import { USER_ACCESS_TOKEN_REVOCATION_RECORD } from '@/modules/auth/user-access-tokens/application/user-access-token-revocation-record.port';
import {
  type PrismaClientHolder,
  RUNTIME_PRISMA_CLIENT,
} from '@/modules/persistence/persistence.module';
import { BloomFilterUserAccessTokenRevocationAdapter } from './bloom-filter/bloom-filter-user-access-token-revocation.adapter';
import { PostgresUserAccessTokenRevocationRepository } from './postgres-user-access-token-revocation.repository';

export const USER_ACCESS_TOKEN_REVOCATION_PROVIDERS: Provider[] = [
  {
    provide: BloomFilterUserAccessTokenRevocationAdapter,
    inject: [
      PostgresUserAccessTokenRevocationRepository,
      RUNTIME_PRISMA_CLIENT,
      RUNTIME_CONNECTION_CONFIGURATION,
    ],
    useFactory: (
      underlying: PostgresUserAccessTokenRevocationRepository,
      runtime: PrismaClientHolder,
      connectionConfig: RuntimeConnectionConfigurationPort,
    ): BloomFilterUserAccessTokenRevocationAdapter => {
      const redisUrl = connectionConfig.redisUrl?.trim();
      let publisher: Redis | undefined;
      let subscriber: Redis | undefined;
      if (redisUrl !== undefined && redisUrl.length > 0) {
        publisher = createRedisClient(redisUrl, {
          commandTimeoutMs: 500,
          ...REDIS_NO_REPLAY_OPTIONS,
        });
        // arch-check: pub/sub subscriber only, not request-path; it needs the offline queue and unlimited retries so a SUBSCRIBE survives a reconnect (#1993).
        subscriber = new Redis(redisUrl, {
          lazyConnect: true,
          enableOfflineQueue: true,
          maxRetriesPerRequest: null,
          connectTimeout: 1_000,
        });
        subscriber.on('error', () => undefined);
      }
      return new BloomFilterUserAccessTokenRevocationAdapter({
        underlying,
        checkStoreReady: async (timeoutMs) =>
          runtime.checkConnection(timeoutMs),
        redisPublisher: publisher,
        redisSubscriber: subscriber,
      });
    },
  },
  {
    provide: USER_ACCESS_TOKEN_REVOCATION_RECORD,
    useExisting: BloomFilterUserAccessTokenRevocationAdapter,
  },
];
