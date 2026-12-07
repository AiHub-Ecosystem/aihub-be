import { Logger } from '@nestjs/common';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import ConnectionParameters from 'pg/lib/connection-parameters';

import { createPostgresPool } from './postgres-pool';
import { utcPostgresConfig } from './postgres-session';
import { isPostgresUnavailable } from './postgres-unavailable-error';

describe('effective PostgreSQL startup options', () => {
  it.each<PoolConfig>([
    {},
    { options: '' },
    { connectionString: '' },
    { connectionString: 'postgres://example/test' },
    {
      connectionString: 'postgres://example/test?options=',
      options: '-c search_path=ignored',
    },
  ])('preserves inherited options for %j', (config) => {
    const previous = process.env['PGOPTIONS'];
    process.env['PGOPTIONS'] =
      '-c search_path=tenant_schema -c DateStyle=ISO,YMD -c TimeZone=America/New_York';
    try {
      expect(new ConnectionParameters(utcPostgresConfig(config)).options).toBe(
        '-c search_path=tenant_schema -c DateStyle=ISO,YMD -c TimeZone=America/New_York -c TimeZone=UTC',
      );
    } finally {
      if (previous === undefined) delete process.env['PGOPTIONS'];
      else process.env['PGOPTIONS'] = previous;
    }
  });
});

describe('managed PostgreSQL session verification', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function connection(
    query = jest.fn().mockResolvedValue({ rows: [{ utc: true }] }),
  ) {
    const release = jest.fn();
    const client = {
      query,
      release,
      getTransactionStatus: () => 'I',
    } as unknown as PoolClient;
    jest
      .spyOn(Pool.prototype, 'connect')
      .mockImplementation(((
        callback: (
          error: Error | undefined,
          borrowed: PoolClient,
          done: (error?: Error | boolean) => void,
        ) => void,
      ) => callback(undefined, client, release)) as never);
    const pool = createPostgresPool('runtime', { max: 1 }, ['runtime']);
    return { pool, client, query, release };
  }

  it('is lazy and verifies once, not before each business checkout', async () => {
    const { pool, query } = connection();
    expect(query).not.toHaveBeenCalled();
    (await pool.connect()).release();
    (await pool.connect()).release();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each(['mismatch', 'query_failure'] as const)(
    'refuses and disposes a %s without exposing the driver error',
    async (reason) => {
      jest.spyOn(Math, 'random').mockReturnValue(0);
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const query =
        reason === 'mismatch'
          ? jest.fn().mockResolvedValue({ rows: [{ utc: false }] })
          : jest
              .fn()
              .mockRejectedValue(
                new Error('postgres://secret:password@host/private'),
              );
      const { pool, release } = connection(query);
      let failure: unknown;
      try {
        await pool.connect();
      } catch (error) {
        failure = error;
      }
      expect(isPostgresUnavailable(failure)).toBe(true);
      expect(release).toHaveBeenCalledWith(true);
      expect(warn).toHaveBeenCalledWith({
        event: 'postgres_session_verification_failed',
        pool: 'runtime',
        roles: ['runtime'],
        reason,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
      query.mockResolvedValue({ rows: [{ utc: true }] });
      (await pool.connect()).release();
    },
  );

  it('disposes a timed-out verification and ignores its late success while capacity recovers', async () => {
    jest.useFakeTimers();
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    let complete: ((value: { rows: { utc: boolean }[] }) => void) | undefined;
    const query = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      )
      .mockResolvedValue({ rows: [{ utc: true }] });
    const { pool, release } = connection(query);
    const pending = pool.connect().catch((error: unknown) => error);
    jest.advanceTimersByTime(3_000);
    expect(await pending).toMatchObject({ code: 'P2024' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'timeout' }),
    );
    complete?.({ rows: [{ utc: true }] });
    await Promise.resolve();
    (await pool.connect()).release();
    expect(query).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'includes verification in the original attempt deadline (retried=%s)',
    async (retried) => {
      jest.useFakeTimers();
      jest.spyOn(Math, 'random').mockReturnValue(0.999);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const callbacks: ((
        error: Error | undefined,
        client: PoolClient | undefined,
        done: (error?: boolean) => void,
      ) => void)[] = [];
      jest.spyOn(Pool.prototype, 'connect').mockImplementation(((
        callback: (typeof callbacks)[number],
      ) => {
        callbacks.push(callback);
      }) as never);
      const pool = createPostgresPool('runtime', { max: 1 });
      const started = Date.now();
      const pending = pool.connect().catch((error: unknown) => error);
      if (retried) {
        jest.advanceTimersByTime(215);
        callbacks[0]?.(
          Object.assign(new Error('connect ECONNREFUSED'), {
            code: 'ECONNREFUSED',
          }),
          undefined,
          () => undefined,
        );
        jest.advanceTimersByTime(30);
      }
      jest.advanceTimersByTime(retried ? 654 : 2_899);
      const query = jest
        .fn()
        .mockImplementation(() => new Promise(() => undefined));
      const dispose = jest.fn();
      callbacks.at(-1)?.(
        undefined,
        { query } as unknown as PoolClient,
        dispose,
      );
      expect(query).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(101);
      expect(await pending).toMatchObject({ code: 'P2024' });
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledWith(true);
      expect(Date.now() - started).toBe(retried ? 1_000 : 3_000);
    },
  );
});
