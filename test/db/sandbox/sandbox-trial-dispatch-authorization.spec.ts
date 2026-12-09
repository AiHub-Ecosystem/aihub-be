import type { Pool } from 'pg';

import { createRequestContext } from '@/common/request-context/request-context.factory';
import { authorizeTrialDispatch } from '@/modules/identity/sandbox-trial/application/authorize-trial-dispatch';
import { readTrialDispatchKey } from '@/modules/identity/sandbox-trial/infrastructure/read-trial-dispatch-key';
import {
  type IdentityFixtureClient,
  createPostgresIdentityClient,
} from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../shared/database';

const ORGANIZATION_ID = 'org_dispatch_trial';
const KEY_ID = 'ak_trial_dispatch';
const USER_ID = 'usr_trial_dispatch';
const VALID_PROJECTION = {
  status: 'active',
  expiresAt: new Date(Date.now() + 3_600_000),
  organizationStatus: 'active',
  entitlements: ['writing'],
  readFromStandby: false,
};

const STALE_TRANSITIONS: readonly {
  readonly transition: string;
  readonly expectedError: { readonly code: string; readonly message: string };
}[] = [
  {
    transition: 'a revoked API key',
    expectedError: {
      code: 'UNAUTHORIZED',
      message: 'API key is invalid or expired',
    },
  },
  {
    transition: 'an expired API key',
    expectedError: {
      code: 'UNAUTHORIZED',
      message: 'API key is invalid or expired',
    },
  },
  {
    transition: 'a suspended Organization',
    expectedError: {
      code: 'FORBIDDEN',
      message: 'Sandbox trial is unavailable',
    },
  },
  {
    transition: 'a removed writing entitlement',
    expectedError: {
      code: 'FORBIDDEN',
      message: 'Sandbox trial is unavailable',
    },
  },
];

let pool: Pool;
let writerClient: IdentityFixtureClient;
let approvedMonth: string;

beforeAll(() => {
  pool = createTestPool();
  writerClient = createPostgresIdentityClient(testDatabaseUrl());
});

afterAll(async () => {
  await writerClient.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
  const { rows } = await pool.query<{ month: string }>(
    "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM') AS month",
  );
  approvedMonth = rows[0]?.month ?? '';
  await pool.query(
    `INSERT INTO organizations (id, name, entitlements)
     VALUES ($1, 'Trial', ARRAY['writing'])`,
    [ORGANIZATION_ID],
  );
  await pool.query(
    `INSERT INTO api_keys (id, organization_id, key_hash, key_prefix, name,
        allowed_environments, scopes, status, created_at, expires_at,
        trial_user_id, trial_caller_group)
     VALUES ($1, $2, decode(lpad('7', 64, '7'), 'hex'), 'aihub_sandbox',
        'Trial dispatch', ARRAY['sandbox'], ARRAY['trial.restricted'],
        'active', clock_timestamp(), clock_timestamp() + interval '1 hour', $3,
        'caller_dispatch_trial')`,
    [KEY_ID, ORGANIZATION_ID, USER_ID],
  );
});

function authorize(
  readKey: ReturnType<typeof readTrialDispatchKey>,
): Promise<void> | undefined {
  return authorizeTrialDispatch(
    readKey,
    ORGANIZATION_ID,
    approvedMonth,
  )(
    createRequestContext({
      requestId: 'req_01J8QK3M7XW2P5NRTVA9BCDEFG',
      receivedAt: new Date(),
      deadlineMs: 5_000,
      organizationId: ORGANIZATION_ID,
      apiKeyId: KEY_ID,
      userId: USER_ID,
      environment: 'sandbox',
      scopes: [],
    }),
  );
}

async function applyTransition(transition: string): Promise<void> {
  switch (transition) {
    case 'a revoked API key':
      await pool.query("UPDATE api_keys SET status = 'revoked' WHERE id = $1", [
        KEY_ID,
      ]);
      break;
    case 'an expired API key':
      await pool.query(
        'UPDATE api_keys SET expires_at = clock_timestamp() WHERE id = $1',
        [KEY_ID],
      );
      break;
    case 'a suspended Organization':
      await pool.query(
        "UPDATE organizations SET status = 'suspended' WHERE id = $1",
        [ORGANIZATION_ID],
      );
      break;
    default:
      await pool.query(
        'UPDATE organizations SET entitlements = ARRAY[]::text[] WHERE id = $1',
        [ORGANIZATION_ID],
      );
      break;
  }
}

describe('Sandbox trial dispatch authorization', () => {
  it('authorizes the current writer state before the downstream call', async () => {
    await expect(
      authorize(readTrialDispatchKey(writerClient)),
    ).resolves.toBeUndefined();
  });

  for (const { transition, expectedError } of STALE_TRANSITIONS) {
    it(`refuses dispatch after ${transition} while a read replica is stale`, async () => {
      const staleReaderProjection = {
        ...VALID_PROJECTION,
        readFromStandby: true,
      };

      await applyTransition(transition);

      await expect(
        authorize(readTrialDispatchKey(writerClient)),
      ).rejects.toMatchObject(expectedError);
      const staleReader = async () => staleReaderProjection;
      await expect(authorize(staleReader)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'API key is invalid or expired',
      });
    });
  }

  it('refuses a Sandbox reader that reaches a standby even when its projection is fresh', async () => {
    const standbyProjection = { ...VALID_PROJECTION, readFromStandby: true };
    await expect(
      authorize(async () => standbyProjection),
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'API key is invalid or expired',
    });
    expect(standbyProjection.readFromStandby).toBe(true);
  });
});
