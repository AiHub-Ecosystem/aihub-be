import { createReadinessProbes, uniquePostgresProbes } from './health.module';
import type { ReadinessProbe } from './readiness-probes';

const runtimePostgres = {
  check: async () => undefined,
  currentDatabase: async () => 'aihub',
};
const identityPostgres = {
  checkControlPlaneWrite: async () => undefined,
  checkControlPlaneRead: async () => undefined,
  checkAdmission: async () => undefined,
};
const redis = { check: async () => undefined };
const connection = {
  databaseUrl: 'postgres://db/app',
  controlPlaneDatabaseUrl: 'postgres://db/app',
  controlPlaneReadDatabaseUrl: 'postgres://reader/app',
};

describe('createReadinessProbes', () => {
  it('keeps the existing general probes when no admission reservation is configured', () => {
    const probes = createReadinessProbes(
      { ...connection, databaseScope: 'production' },
      runtimePostgres,
      identityPostgres,
      redis,
    );

    expect(probes.map(({ name }) => name)).toEqual([
      'runtime-postgres',
      'control-plane-read-postgres',
      'redis',
    ]);
  });

  it.each(['production', 'sandbox'] as const)(
    'warms the %s admission pool separately using its own deadline',
    async (databaseScope) => {
      const deadlines: number[] = [];
      const probes = createReadinessProbes(
        { ...connection, databaseScope, admissionConnections: 1 },
        runtimePostgres,
        {
          ...identityPostgres,
          checkAdmission: async (timeoutMs) => {
            deadlines.push(timeoutMs);
          },
        },
        redis,
      );
      const admission = probes.find(
        ({ name }) => name === 'admission-postgres',
      );

      expect(admission).toMatchObject({
        poolGroup: 'admission',
        databaseUrl:
          databaseScope === 'sandbox'
            ? connection.controlPlaneReadDatabaseUrl
            : connection.controlPlaneDatabaseUrl,
      });
      await admission?.check(123);
      expect(deadlines).toEqual([123]);
    },
  );

  it('reports an unavailable admission pool even when the general pool is healthy', async () => {
    const unavailable = new Error('admission unavailable');
    const probes = createReadinessProbes(
      { ...connection, databaseScope: 'production', admissionConnections: 1 },
      runtimePostgres,
      {
        ...identityPostgres,
        checkAdmission: async () => {
          throw unavailable;
        },
      },
      redis,
    );
    const admission = probes.find(({ name }) => name === 'admission-postgres');

    expect(admission).toBeDefined();
    await expect(admission?.check(123)).rejects.toBe(unavailable);
  });
});

describe('uniquePostgresProbes', () => {
  it('keeps a separate admission pool probe when its URL matches general capacity', () => {
    const probes: ReadinessProbe[] = [
      {
        name: 'runtime-postgres',
        databaseUrl: 'postgres://db/app',
        check: async () => undefined,
      },
      {
        name: 'control-plane-write-postgres',
        databaseUrl: 'postgres://db/app',
        check: async () => undefined,
      },
      {
        name: 'admission-postgres',
        databaseUrl: 'postgres://db/app',
        poolGroup: 'admission',
        check: async () => undefined,
      },
    ];

    expect(uniquePostgresProbes(probes).map(({ name }) => name)).toEqual([
      'runtime-postgres',
      'admission-postgres',
    ]);
  });

  it('keeps one existing-pool probe per configured URL and preserves unconfigured roles', () => {
    const probes: ReadinessProbe[] = [
      {
        name: 'runtime-postgres',
        databaseUrl: 'postgres://db/app',
        check: async () => undefined,
      },
      {
        name: 'control-plane-write-postgres',
        databaseUrl: 'postgres://db/app',
        check: async () => undefined,
      },
      {
        name: 'control-plane-read-postgres',
        databaseUrl: 'postgres://reader/app',
        check: async () => undefined,
      },
      {
        name: 'missing-runtime-postgres',
        databaseUrl: undefined,
        check: async () => undefined,
      },
      {
        name: 'missing-control-plane-postgres',
        databaseUrl: undefined,
        check: async () => undefined,
      },
      { name: 'redis', check: async () => undefined },
    ];

    expect(uniquePostgresProbes(probes).map(({ name }) => name)).toEqual([
      'runtime-postgres',
      'control-plane-read-postgres',
      'missing-runtime-postgres',
      'missing-control-plane-postgres',
      'redis',
    ]);
  });
});
