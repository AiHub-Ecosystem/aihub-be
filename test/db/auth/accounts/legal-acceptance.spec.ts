import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import type { EmailOutboxPort } from '@/modules/auth/email-delivery/application/ports/email-outbox.port';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import type { LegalDocumentVersions } from '@/modules/auth/public/legal-acceptance';
import { interceptStatements } from '@/modules/persistence/testing/query-fake-client';
import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
  waitForBlockedBy,
} from '../../shared/database';
import {
  type PostgresAuthClient,
  createPostgresAuthClient,
} from '../postgres-auth.client';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const VERSIONS: LegalDocumentVersions = {
  termsOfService: 'terms-1',
  privacyPolicy: 'privacy-1',
} as const;

function emailOutbox(reserved = true, queueFailure = false): EmailOutboxPort {
  return {
    withAdmission: async (_kind, operation) => operation(),
    reserveAuthenticationEmailRecipient: async () => reserved,
    queue: async () => {
      if (queueFailure) throw new Error('test queue failure');
      return `edr_${ulid()}`;
    },
    withdraw: async () => undefined,
  };
}

let pool: Pool;
let client: PostgresAuthClient;
let accounts: PostgresUserAccountRepository;

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  accounts = new PostgresUserAccountRepository(client, emailOutbox());
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => resetIdentityTables(pool));

function registration(
  email: string,
  suffix: string,
  options: {
    readonly emailDelivery?: boolean;
    readonly versions?: LegalDocumentVersions;
  } = {},
) {
  const token = `evt_${ulid()}`;
  return {
    email,
    username: `user_${suffix}`,
    passwordHash: ARGON2ID_DUMMY_HASH,
    tokenId: token,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    tokenExpiresAt: new Date(NOW.getTime() + 60_000),
    requiresPassword: false,
    now: NOW,
    ...(options.emailDelivery === true
      ? {
          emailDelivery: {
            kind: 'verification_email' as const,
            payload: {
              email,
              token: 'secret-token',
              expiresAt: new Date(NOW.getTime() + 60_000).toISOString(),
            },
            credentialId: token,
            createdAt: NOW,
          },
        }
      : {}),
    ...(options.versions === undefined
      ? {}
      : {
          legalAcceptance: {
            termsOfServiceVersion: options.versions.termsOfService,
            privacyPolicyVersion: options.versions.privacyPolicy,
          },
        }),
  };
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const result = await pool.query<{ count: string }>(sql, values);
  return Number(result.rows[0]?.count ?? 0);
}

describe('Legal Acceptance PostgreSQL invariants (#737)', () => {
  it('rejects updates, deletes, invalid scopes, invalid kinds, and malformed versions, and restricts referenced-row deletion', async () => {
    const userId = `usr_${ulid()}`;
    const organizationId = `org_${ulid()}`;
    const acceptanceId = `lac_${ulid()}`;
    await pool.query(
      "INSERT INTO user_accounts (id, username, status, created_at, updated_at) VALUES ($1, 'legal_user', 'active', $2, $2)",
      [userId, NOW],
    );
    await pool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [
      organizationId,
      'Legal Organization',
    ]);
    await pool.query(
      "INSERT INTO legal_acceptances (id, user_account_id, scope, document_kind, document_version, accepted_at) VALUES ($1, $2, 'account', 'terms_of_service', 'terms-1', $3)",
      [acceptanceId, userId, NOW],
    );
    await pool.query(
      "INSERT INTO legal_acceptances (id, user_account_id, organization_id, scope, document_kind, document_version, accepted_at) VALUES ($1, $2, $3, 'organization', 'terms_of_service', 'terms-1', $4)",
      [`lac_${ulid()}`, userId, organizationId, NOW],
    );

    await expect(
      pool.query(
        "UPDATE legal_acceptances SET document_version = 'terms-2' WHERE id = $1",
        [acceptanceId],
      ),
    ).rejects.toThrow('append-only');
    await expect(
      pool.query('DELETE FROM legal_acceptances WHERE id = $1', [acceptanceId]),
    ).rejects.toThrow('append-only');
    await expect(
      pool.query(
        "INSERT INTO legal_acceptances (id, user_account_id, organization_id, scope, document_kind, document_version, accepted_at) VALUES ($1, $2, NULL, 'organization', 'terms_of_service', 'terms-1', $3)",
        [`lac_${ulid()}`, userId, NOW],
      ),
    ).rejects.toThrow('legal_acceptances');
    await expect(
      pool.query(
        "INSERT INTO legal_acceptances (id, user_account_id, organization_id, scope, document_kind, document_version, accepted_at) VALUES ($1, $2, $3, 'organization', 'privacy_policy', 'terms-1', $4)",
        [`lac_${ulid()}`, userId, organizationId, NOW],
      ),
    ).rejects.toThrow('legal_acceptances');
    await expect(
      pool.query(
        "INSERT INTO legal_acceptances (id, user_account_id, scope, document_kind, document_version, accepted_at) VALUES ($1, $2, 'account', 'terms_of_service', 'bad version!', $3)",
        [`lac_${ulid()}`, userId, NOW],
      ),
    ).rejects.toThrow('document_version');
    await expect(
      pool.query('DELETE FROM user_accounts WHERE id = $1', [userId]),
    ).rejects.toThrow('legal_acceptances');
    await expect(
      pool.query('DELETE FROM organizations WHERE id = $1', [organizationId]),
    ).rejects.toThrow('legal_acceptances');
  });

  it('commits registration rows together and rolls all of them back when email queueing fails', async () => {
    const input = registration('legal-atomic@example.test', 'atomic', {
      emailDelivery: true,
      versions: VERSIONS,
    });
    await expect(
      new PostgresUserAccountRepository(
        client,
        emailOutbox(true, true),
      ).register(input),
    ).rejects.toThrow('test queue failure');
    await expect(count('SELECT count(*) FROM user_accounts')).resolves.toBe(0);
    await expect(count('SELECT count(*) FROM auth_identities')).resolves.toBe(
      0,
    );
    await expect(
      count('SELECT count(*) FROM email_verification_tokens'),
    ).resolves.toBe(0);
    await expect(count('SELECT count(*) FROM legal_acceptances')).resolves.toBe(
      0,
    );

    await expect(accounts.register(input)).resolves.toBe('queued');
    await expect(count('SELECT count(*) FROM user_accounts')).resolves.toBe(1);
    await expect(count('SELECT count(*) FROM auth_identities')).resolves.toBe(
      1,
    );
    await expect(
      count('SELECT count(*) FROM email_verification_tokens'),
    ).resolves.toBe(1);
    await expect(count('SELECT count(*) FROM legal_acceptances')).resolves.toBe(
      2,
    );
  });

  it('appends pending-account versions and suppresses only the existing pending retry', async () => {
    const first = registration('legal-pending@example.test', 'pending', {
      versions: VERSIONS,
    });
    await accounts.register(first);
    const initial = await pool.query(
      'SELECT id, document_version, accepted_at FROM legal_acceptances ORDER BY id',
    );
    const secondVersions = {
      termsOfService: 'terms-2',
      privacyPolicy: 'privacy-2',
    } as const;
    await accounts.register(
      registration(first.email, 'pending', { versions: secondVersions }),
    );
    await expect(count('SELECT count(*) FROM legal_acceptances')).resolves.toBe(
      4,
    );
    const unchanged = await pool.query(
      'SELECT id, document_version, accepted_at FROM legal_acceptances WHERE document_version IN ($1, $2) ORDER BY id',
      [VERSIONS.termsOfService, VERSIONS.privacyPolicy],
    );
    expect(unchanged.rows).toEqual(initial.rows);

    const suppressed = new PostgresUserAccountRepository(
      client,
      emailOutbox(false),
    );
    await expect(
      suppressed.register(
        registration(first.email, 'retry', {
          emailDelivery: true,
          versions: VERSIONS,
        }),
      ),
    ).resolves.toBe('suppressed');
    await expect(count('SELECT count(*) FROM legal_acceptances')).resolves.toBe(
      4,
    );
  });

  it('keeps legal rows for a brand-new account when email admission suppresses delivery', async () => {
    const suppressed = new PostgresUserAccountRepository(
      client,
      emailOutbox(false),
    );
    await expect(
      suppressed.register(
        registration('legal-suppressed@example.test', 'suppressed', {
          emailDelivery: true,
          versions: VERSIONS,
        }),
      ),
    ).resolves.toBe('suppressed');
    await expect(count('SELECT count(*) FROM user_accounts')).resolves.toBe(1);
    await expect(count('SELECT count(*) FROM legal_acceptances')).resolves.toBe(
      2,
    );
  });

  it('serializes concurrent acceptance calls, preserves the first time, and reads status in one SQL snapshot', async () => {
    const userId = `usr_${ulid()}`;
    await pool.query(
      "INSERT INTO user_accounts (id, username, status, created_at, updated_at) VALUES ($1, 'legal_active', 'active', $2, $2)",
      [userId, NOW],
    );
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT 1 FROM user_accounts WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const pid = (
        await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      ).rows[0]?.pid;
      const firstAt = new Date(NOW.getTime() + 1_000);
      const first = accounts.recordLegalAcceptances(
        userId,
        [
          {
            documentKind: 'terms_of_service',
            documentVersion: VERSIONS.termsOfService,
          },
          {
            documentKind: 'privacy_policy',
            documentVersion: VERSIONS.privacyPolicy,
          },
        ],
        firstAt,
        VERSIONS,
      );
      await waitForBlockedBy(pool, pid);
      const later = accounts.recordLegalAcceptances(
        userId,
        [
          {
            documentKind: 'terms_of_service',
            documentVersion: VERSIONS.termsOfService,
          },
          {
            documentKind: 'privacy_policy',
            documentVersion: VERSIONS.privacyPolicy,
          },
        ],
        new Date(NOW.getTime() + 2_000),
        VERSIONS,
      );
      await holder.query('COMMIT');
      expect((await first).kind).toBe('recorded');
      expect((await later).kind).toBe('recorded');
    } finally {
      holder.release();
    }
    await expect(
      count(
        'SELECT count(*) FROM legal_acceptances WHERE user_account_id = $1',
        [userId],
      ),
    ).resolves.toBe(2);
    const rows = await pool.query<{ accepted_at: Date }>(
      'SELECT accepted_at FROM legal_acceptances WHERE user_account_id = $1',
      [userId],
    );
    expect(
      rows.rows.every(
        (row) => new Date(row.accepted_at).getTime() === NOW.getTime() + 1_000,
      ),
    ).toBe(true);

    const observed: string[] = [];
    const instrumented = new PostgresUserAccountRepository(
      interceptStatements(client, (statement) => {
        if (statement.kind === 'raw') observed.push(statement.text);
      }),
      emailOutbox(),
    );
    await instrumented.legalAcceptanceStatus(userId, VERSIONS);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toContain('EXISTS');
  });

  it('rechecks account status after waiting for the user-account lock', async () => {
    const userId = `usr_${ulid()}`;
    await pool.query(
      "INSERT INTO user_accounts (id, username, status, created_at, updated_at) VALUES ($1, 'legal_lock_race', 'active', $2, $2)",
      [userId, NOW],
    );
    const holder = await pool.connect();
    let committed = false;
    try {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT 1 FROM user_accounts WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const holderPid = (
        await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      ).rows[0]?.pid;

      const acceptance = accounts.recordLegalAcceptances(
        userId,
        [
          {
            documentKind: 'terms_of_service',
            documentVersion: VERSIONS.termsOfService,
          },
          {
            documentKind: 'privacy_policy',
            documentVersion: VERSIONS.privacyPolicy,
          },
        ],
        NOW,
        VERSIONS,
      );
      await waitForBlockedBy(pool, holderPid);
      await holder.query(
        "UPDATE user_accounts SET status = 'disabled' WHERE id = $1",
        [userId],
      );
      await holder.query('COMMIT');
      committed = true;

      await expect(acceptance).resolves.toEqual({ kind: 'account_inactive' });
    } finally {
      if (!committed) await holder.query('ROLLBACK');
      holder.release();
    }
    await expect(
      count(
        'SELECT count(*) FROM legal_acceptances WHERE user_account_id = $1',
        [userId],
      ),
    ).resolves.toBe(0);
  });
});
