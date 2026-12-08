import { RuntimeConnectionConfigurationError } from './runtime-connection.environment';
import { verifyRuntimeTier } from './runtime-tier.verification';

const PASSWORD = 'hunter2-secret';

function deployedEnv(
  scope: 'production' | 'sandbox',
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const database = scope === 'sandbox' ? 'aihub_sandbox' : 'aihub';
  const redisIndex = scope === 'sandbox' ? 1 : 0;
  return {
    NODE_ENV: 'production',
    AIHUB_RUNTIME_DATABASE_SCOPE: scope,
    DATABASE_URL: `postgresql://app:${PASSWORD}@pooler:6432/${database}`,
    AIHUB_EMAIL_WAL_DATABASE_URL: `postgresql://wal:${PASSWORD}@db:5432/${database}`,
    REDIS_URL: `redis://app:${PASSWORD}@redis:6379/${redisIndex}`,
    ...overrides,
  };
}

async function failure(promise: Promise<void>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error('expected the Runtime tier check to fail');
}

describe('verifyRuntimeTier', () => {
  it.each([
    ['production', 'aihub'],
    ['sandbox', 'aihub_sandbox'],
  ] as const)('accepts a %s process that reached %s', async (scope, name) => {
    await expect(
      verifyRuntimeTier(deployedEnv(scope), async () => name),
    ).resolves.toBeUndefined();
  });

  it('refuses a Sandbox-declared process that reached the Production database', async () => {
    const error = await failure(
      verifyRuntimeTier(deployedEnv('sandbox'), async () => 'aihub'),
    );

    expect(error).toBeInstanceOf(RuntimeConnectionConfigurationError);
    expect(error.message).toBe(
      'Runtime tier mismatch: declared sandbox expects database aihub_sandbox, reached aihub',
    );
  });

  it('refuses a Production-declared process that reached the Sandbox database', async () => {
    const error = await failure(
      verifyRuntimeTier(deployedEnv('production'), async () => 'aihub_sandbox'),
    );

    expect(error.message).toBe(
      'Runtime tier mismatch: declared production expects database aihub, reached aihub_sandbox',
    );
  });

  it('asks the database itself rather than trusting the URL path', async () => {
    const reached: string[] = [];
    await verifyRuntimeTier(deployedEnv('production'), async (url) => {
      reached.push(url);
      return 'aihub';
    });

    expect(reached).toEqual([`postgresql://app:${PASSWORD}@pooler:6432/aihub`]);
  });

  it('refuses an email WAL connection to the other tier, which would take its replication slot', async () => {
    const error = await failure(
      verifyRuntimeTier(
        deployedEnv('sandbox', {
          AIHUB_EMAIL_WAL_DATABASE_URL: `postgresql://wal:${PASSWORD}@db:5432/aihub`,
        }),
        async () => 'aihub_sandbox',
      ),
    );

    expect(error.message).toBe(
      'Runtime tier mismatch: declared sandbox expects email WAL database aihub_sandbox, reached aihub',
    );
  });

  it.each([
    ['sandbox', `redis://app:${PASSWORD}@redis:6379/0`, 1, 0],
    ['production', `redis://app:${PASSWORD}@redis:6379/1`, 0, 1],
    ['sandbox', `redis://app:${PASSWORD}@redis:6379`, 1, 0],
  ] as const)(
    'refuses a %s process whose Redis URL %s selects the other logical database',
    async (scope, redisUrl, expected, reached) => {
      const error = await failure(
        verifyRuntimeTier(
          deployedEnv(scope, { REDIS_URL: redisUrl }),
          async () => (scope === 'sandbox' ? 'aihub_sandbox' : 'aihub'),
        ),
      );

      expect(error.message).toBe(
        `Runtime tier mismatch: declared ${scope} expects Redis database ${expected}, reached ${reached}`,
      );
    },
  );

  it('fails closed without naming the connection when the database cannot be reached', async () => {
    const error = await failure(
      verifyRuntimeTier(deployedEnv('production'), async () => {
        throw new Error(`connect to app:${PASSWORD}@pooler failed`);
      }),
    );

    expect(error.message).toBe(
      'Runtime tier cannot be verified: the database did not answer',
    );
  });

  it('never prints a credential, whatever fails', async () => {
    const messages = await Promise.all([
      failure(verifyRuntimeTier(deployedEnv('sandbox'), async () => 'aihub')),
      failure(
        verifyRuntimeTier(
          deployedEnv('sandbox', { REDIS_URL: 'not a url' }),
          async () => 'aihub_sandbox',
        ),
      ),
      failure(
        verifyRuntimeTier(deployedEnv('production'), async () => {
          throw new Error(PASSWORD);
        }),
      ),
    ]);

    for (const { message } of messages) {
      expect(message).not.toContain(PASSWORD);
      expect(message).not.toContain('pooler');
    }
  });

  it('requires the runtime database URL in deployed modes', async () => {
    const error = await failure(
      verifyRuntimeTier(
        deployedEnv('production', { DATABASE_URL: undefined }),
        async () => 'aihub',
      ),
    );

    expect(error.message).toBe(
      'Runtime tier cannot be verified: DATABASE_URL is missing',
    );
  });

  it('applies in staging, which shares production requirements', async () => {
    const error = await failure(
      verifyRuntimeTier(
        deployedEnv('production', { NODE_ENV: 'staging' }),
        async () => 'aihub_staging',
      ),
    );

    expect(error.message).toContain('reached aihub_staging');
  });

  it.each(['development', 'test', undefined])(
    'does not connect when NODE_ENV is %s',
    async (nodeEnv) => {
      const currentDatabase = jest.fn(async () => 'anything');

      await verifyRuntimeTier(
        deployedEnv('sandbox', { NODE_ENV: nodeEnv }),
        currentDatabase,
      );

      expect(currentDatabase).not.toHaveBeenCalled();
    },
  );
});
