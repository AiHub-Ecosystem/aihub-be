import { createSharedPrismaClients } from './prisma-client';

const shared = 'postgres://shared';
const separate = 'postgres://separate';
const caps = {
  runtime: 4,
  'control-plane': 3,
  'control-plane-read': 2,
  'email-daily-budget': 1,
};
const configuration = {
  databaseUrl: shared,
  controlPlaneDatabaseUrl: shared,
  controlPlaneReadDatabaseUrl: shared,
  emailDailyBudgetDatabaseUrl: shared,
  poolConnections: caps,
};

describe('PostgreSQL request-admission reservation', () => {
  it('keeps existing Identity authority when no reservation is configured', async () => {
    const production = createSharedPrismaClients(configuration);
    const sandbox = createSharedPrismaClients({
      ...configuration,
      databaseScope: 'sandbox',
      controlPlaneReadDatabaseUrl: separate,
    });
    try {
      expect(production.admission === production.controlPlane).toBe(true);
      expect(sandbox.admission === sandbox.controlPlaneRead).toBe(true);
    } finally {
      await production.close();
      await sandbox.close();
    }
  });

  it('reserves independent admission capacity without increasing the same-URL cap', async () => {
    const clients = createSharedPrismaClients({
      ...configuration,
      databaseScope: 'production',
      admissionConnections: 2,
    });
    try {
      expect(clients.admission === clients.controlPlane).toBe(false);
      expect(clients.runtime === clients.controlPlane).toBe(true);
      expect(clients.controlPlaneRead === clients.controlPlane).toBe(true);
      expect(clients.emailDailyBudget === clients.controlPlane).toBe(true);
      expect(clients.admission.pool.options.max).toBe(2);
      expect(clients.runtime.pool.options.max).toBe(8);
      expect(clients.admission.pool.options.application_name).toBe(
        'aihub-be:production:admission',
      );
      expect(clients.admission.pool.options.statement_timeout).toBe(4_000);
    } finally {
      await clients.close();
    }
  });

  it('carves Production admission from the writer URL rather than a read replica', async () => {
    const clients = createSharedPrismaClients({
      ...configuration,
      databaseScope: 'production',
      controlPlaneReadDatabaseUrl: separate,
      admissionConnections: 2,
    });
    try {
      expect(clients.runtime.pool.options.max).toBe(6);
      expect(clients.controlPlaneRead.pool.options.max).toBe(2);
      expect(clients.admission.pool.options.max).toBe(2);
    } finally {
      await clients.close();
    }
  });

  it('carves Sandbox admission only from its restricted control-plane read URL', async () => {
    const clients = createSharedPrismaClients({
      ...configuration,
      databaseScope: 'sandbox',
      controlPlaneReadDatabaseUrl: separate,
      admissionConnections: 1,
      databasePoolerEnabled: true,
    });
    try {
      expect(clients.runtime.pool.options.max).toBe(8);
      expect(clients.controlPlaneRead.pool.options.max).toBe(1);
      expect(clients.admission.pool.options.max).toBe(1);
      expect(clients.admission.pool.options.statement_timeout).toBeUndefined();
      expect(clients.admission.pool.options.application_name).toBe(
        'aihub-be:sandbox:admission',
      );
    } finally {
      await clients.close();
    }
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10, 11])(
    'refuses an invalid reservation %s before creating clients',
    (admissionConnections) => {
      expect(() =>
        createSharedPrismaClients({ ...configuration, admissionConnections }),
      ).toThrow('PostgreSQL admission reservation is invalid');
    },
  );

  it('requires explicit role caps instead of treating historical defaults as an approved budget', () => {
    expect(() =>
      createSharedPrismaClients({
        ...configuration,
        poolConnections: { runtime: 4 },
        admissionConnections: 1,
      }),
    ).toThrow('PostgreSQL admission reservation requires explicit pool caps');
  });

  it('cannot borrow another URL budget when Sandbox read capacity is exhausted', () => {
    expect(() =>
      createSharedPrismaClients({
        ...configuration,
        databaseScope: 'sandbox',
        controlPlaneReadDatabaseUrl: separate,
        admissionConnections: 2,
      }),
    ).toThrow('PostgreSQL admission reservation is invalid');
  });

  it('refuses a reservation without its selected Identity database URL', () => {
    expect(() =>
      createSharedPrismaClients({
        ...configuration,
        controlPlaneDatabaseUrl: undefined,
        admissionConnections: 1,
      }),
    ).toThrow('PostgreSQL admission reservation is invalid');
  });

  it('closes each physical general and admission pool exactly once', async () => {
    const clients = createSharedPrismaClients({
      ...configuration,
      admissionConnections: 2,
    });
    const generalClose = jest.spyOn(clients.runtime, 'close');
    const admissionClose = jest.spyOn(clients.admission, 'close');
    await clients.close();
    expect(generalClose).toHaveBeenCalledTimes(1);
    expect(admissionClose).toHaveBeenCalledTimes(1);
  });
});
