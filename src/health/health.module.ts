import { Module } from '@nestjs/common';

import { AuthModule } from '@/modules/auth/auth.module';
import {
  AUTH_POSTGRES_READINESS,
  type AuthPostgresReadiness,
} from '@/modules/auth/public/postgres-readiness';
import { GatewayModule } from '@/modules/gateway/gateway.module';
import {
  GATEWAY_REDIS_READINESS,
  type GatewayRedisReadiness,
} from '@/modules/gateway/public/redis-readiness';
import { IdentityModule } from '@/modules/identity/identity.module';
import {
  IDENTITY_POSTGRES_READINESS,
  type IdentityPostgresReadiness,
} from '@/modules/identity/public/postgres-readiness';
import {
  RUNTIME_CONNECTION_CONFIGURATION,
  type RuntimeConnectionConfigurationPort,
} from '@/modules/secrets/application/runtime-connection-configuration.port';
import { SecretsModule } from '@/modules/secrets/secrets.module';

import { HealthController } from './health.controller';
import {
  READINESS_PROBES,
  RUNTIME_TIER_REPORT,
  type ReadinessProbe,
  type RuntimeTierReport,
} from './readiness-probes';
import { ReadinessTerminusModule } from './readiness-terminus.module';

export function uniquePostgresProbes(
  probes: readonly ReadinessProbe[],
): ReadinessProbe[] {
  const seenPools = new Set<string>();
  return probes.filter((probe) => {
    const url = probe.databaseUrl?.trim();
    if (url === undefined || url.length === 0) {
      return true;
    }
    const pool = `${probe.poolGroup ?? 'general'}:${url}`;
    if (seenPools.has(pool)) {
      return false;
    }
    seenPools.add(pool);
    return true;
  });
}

export function createReadinessProbes(
  configuration: Pick<
    RuntimeConnectionConfigurationPort,
    | 'databaseScope'
    | 'databaseUrl'
    | 'controlPlaneDatabaseUrl'
    | 'controlPlaneReadDatabaseUrl'
    | 'admissionConnections'
  >,
  runtimePostgres: AuthPostgresReadiness,
  identityPostgres: IdentityPostgresReadiness,
  redis: GatewayRedisReadiness,
): ReadinessProbe[] {
  const probes: ReadinessProbe[] = [
    {
      name: 'runtime-postgres',
      databaseUrl: configuration.databaseUrl,
      check: async (timeoutMs) => runtimePostgres.check(timeoutMs),
    },
    {
      name: 'control-plane-write-postgres',
      databaseUrl: configuration.controlPlaneDatabaseUrl,
      check: async (timeoutMs) =>
        identityPostgres.checkControlPlaneWrite(timeoutMs),
    },
    {
      name: 'control-plane-read-postgres',
      databaseUrl: configuration.controlPlaneReadDatabaseUrl,
      check: async (timeoutMs) =>
        identityPostgres.checkControlPlaneRead(timeoutMs),
    },
  ];
  if (configuration.admissionConnections !== undefined) {
    probes.push({
      name: 'admission-postgres',
      databaseUrl:
        configuration.databaseScope === 'sandbox'
          ? configuration.controlPlaneReadDatabaseUrl
          : configuration.controlPlaneDatabaseUrl,
      poolGroup: 'admission',
      check: async (timeoutMs) => identityPostgres.checkAdmission(timeoutMs),
    });
  }
  probes.push({ name: 'redis', check: async () => redis.check() });
  return uniquePostgresProbes(probes);
}

@Module({
  imports: [
    ReadinessTerminusModule,
    SecretsModule,
    AuthModule,
    GatewayModule,
    IdentityModule,
  ],
  controllers: [HealthController],
  providers: [
    {
      provide: READINESS_PROBES,
      inject: [
        RUNTIME_CONNECTION_CONFIGURATION,
        AUTH_POSTGRES_READINESS,
        IDENTITY_POSTGRES_READINESS,
        GATEWAY_REDIS_READINESS,
      ],
      useFactory: createReadinessProbes,
    },
    {
      provide: RUNTIME_TIER_REPORT,
      inject: [RUNTIME_CONNECTION_CONFIGURATION, AUTH_POSTGRES_READINESS],
      useFactory: (
        configuration: RuntimeConnectionConfigurationPort,
        runtimePostgres: AuthPostgresReadiness,
      ): RuntimeTierReport => ({
        tier: configuration.databaseScope,
        currentDatabase: async (timeoutMs) =>
          runtimePostgres.currentDatabase(timeoutMs),
      }),
    },
  ],
})
export class HealthModule {}
