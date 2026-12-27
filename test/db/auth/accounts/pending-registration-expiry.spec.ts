import { createHash, randomBytes } from 'node:crypto';

import type { Pool } from 'pg';
import { ulid } from 'ulid';

import { PostgresPendingRegistrationRecords } from '@/modules/auth/accounts/infrastructure/postgres-pending-registration-records';
import { PostgresUserAccountRepository } from '@/modules/auth/accounts/infrastructure/postgres-user-account.repository';
import { PostgresEmailCredentialRepository } from '@/modules/auth/email-delivery/infrastructure/postgres/postgres-email-credential.repository';
import { ARGON2ID_DUMMY_HASH } from '@/modules/auth/local-credentials/application/argon2id-parameters';
import { UNUSED_EMAIL_OUTBOX } from '@/modules/auth/testing/stubs/email-outbox.stub';
import { findInvitationCredential } from '@/modules/identity/invitations/infrastructure/postgres-invitation-credentials';
import { membershipRetentionPredicate } from '@/modules/identity/membership/infrastructure/membership-retention-predicate';
import { PostgresOrganizationFirstOwnerRepository } from '@/modules/identity/organizations/infrastructure/postgres-organization-first-owner.repository';
import { createPostgresAuthClient } from '../postgres-auth.client';

import {
  createTestPool,
  resetIdentityTables,
  testDatabaseUrl,
} from '../../shared/database';

const DAY_MS = 24 * 60 * 60 * 1000;
const CUTOFF = new Date('2026-10-23T00:00:00.000Z');
const LEGAL_ACCEPTANCE = {
  termsOfServiceVersion: '2026-01-01',
  privacyPolicyVersion: '2026-01-01',
};

let pool: Pool;
let client: ReturnType<typeof createPostgresAuthClient>;
let accounts: PostgresUserAccountRepository;
let records: PostgresPendingRegistrationRecords;
let firstOwners: PostgresOrganizationFirstOwnerRepository;

function newTokenHash(): string {
  return createHash('sha256')
    .update(randomBytes(32).toString('base64url'), 'utf8')
    .digest('hex');
}

/** A pending registration made at `at`, with its identity and one open token. */
async function register(
  name: string,
  at: Date,
  tokenHash = newTokenHash(),
  legalAcceptance?: typeof LEGAL_ACCEPTANCE,
): Promise<string> {
  await accounts.register({
    email: `${name}@example.com`,
    username: name,
    passwordHash: ARGON2ID_DUMMY_HASH,
    tokenId: `evt_${ulid()}`,
    tokenHash,
    tokenExpiresAt: new Date(at.getTime() + DAY_MS),
    requiresPassword: false,
    now: at,
    ...(legalAcceptance === undefined ? {} : { legalAcceptance }),
  });
  return tokenHash;
}

async function usernames(): Promise<string[]> {
  const { rows } = await pool.query<{ username: string }>(
    'SELECT username FROM user_accounts ORDER BY username',
  );
  return rows.map((row) => row.username);
}

async function counts() {
  const { rows } = await pool.query<{ table: string; count: string }>(`
    SELECT 'accounts' AS "table", count(*) FROM user_accounts
    UNION ALL SELECT 'identities', count(*) FROM auth_identities
    UNION ALL SELECT 'tokens', count(*) FROM email_verification_tokens
  `);
  return Object.fromEntries(rows.map((row) => [row.table, Number(row.count)]));
}

function expire(limit = 100) {
  return records.deleteExpiredPending({ expiredAtOrBefore: CUTOFF, limit });
}

function retained() {
  return records.countRetainedPending({ expiredAtOrBefore: CUTOFF });
}

/**
 * Registers a pending `owner`, seeds an Organization and an active operator
 * account, and attaches the pending account as the first owner through the
 * real attach path (ADR-0045), so the sweep sees a Membership-retained
 * pending account (#1041).
 */
async function attachPendingFirstOwner(
  ownerAgeMs: number,
  legalAcceptance?: typeof LEGAL_ACCEPTANCE,
): Promise<string> {
  await register(
    'owner',
    new Date(CUTOFF.getTime() - ownerAgeMs),
    newTokenHash(),
    legalAcceptance,
  );
  const organizationId = `org_${ulid()}`;
  await pool.query(
    `INSERT INTO organizations (id, name, entitlements) VALUES ($1, 'Acme', ARRAY['writing'])`,
    [organizationId],
  );
  await pool.query(
    `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
     VALUES ($1, 'ops', 'active', $2, $2)`,
    [`usr_${ulid()}`, CUTOFF],
  );
  await expect(
    firstOwners.attachFirstOwner({
      organizationId,
      ownerUsername: 'owner',
      actorUsername: 'ops',
      requestId: `req_${ulid()}`,
      occurredAt: CUTOFF,
    }),
  ).resolves.toEqual({ kind: 'attached' });
  return organizationId;
}

beforeAll(() => {
  pool = createTestPool();
  client = createPostgresAuthClient(testDatabaseUrl());
  accounts = new PostgresUserAccountRepository(client, UNUSED_EMAIL_OUTBOX);
  records = new PostgresPendingRegistrationRecords(
    client,
    membershipRetentionPredicate,
  );
  firstOwners = new PostgresOrganizationFirstOwnerRepository(client);
});

afterAll(async () => {
  await client.close();
  await pool.end();
});

beforeEach(async () => {
  await resetIdentityTables(pool);
});

describe('expiring pending registrations against PostgreSQL', () => {
  it('deletes an expired pending account with its identity and tokens, and leaves the rest', async () => {
    await register('old_pending', new Date(CUTOFF.getTime() - DAY_MS));
    await register('fresh_pending', new Date(CUTOFF.getTime() + DAY_MS));
    await register('old_active', new Date(CUTOFF.getTime() - DAY_MS));
    await register('old_disabled', new Date(CUTOFF.getTime() - DAY_MS));
    await pool.query(
      "UPDATE user_accounts SET status = 'active' WHERE username = 'old_active'",
    );
    await pool.query(
      "UPDATE user_accounts SET status = 'disabled' WHERE username = 'old_disabled'",
    );

    await expect(expire()).resolves.toBe(1);

    await expect(usernames()).resolves.toEqual([
      'fresh_pending',
      'old_active',
      'old_disabled',
    ]);
    await expect(counts()).resolves.toEqual({
      accounts: 3,
      identities: 3,
      tokens: 3,
    });
  });

  it('releases the email and username of a deleted registration', async () => {
    await register('taken_name', new Date(CUTOFF.getTime() - DAY_MS));
    await expire();

    await expect(
      register('taken_name', new Date(CUTOFF.getTime() + DAY_MS)),
    ).resolves.toEqual(expect.any(String));
    await expect(usernames()).resolves.toEqual(['taken_name']);
  });

  it('treats the cutoff as inclusive and one millisecond later as still inside the window', async () => {
    await register('at_cutoff', CUTOFF);
    await register('just_after', new Date(CUTOFF.getTime() + 1));

    await expect(expire()).resolves.toBe(1);

    await expect(usernames()).resolves.toEqual(['just_after']);
  });

  it('counts a replaced registration from its replacement', async () => {
    await register('replaced', new Date(CUTOFF.getTime() - 6 * DAY_MS));
    await register('replaced', new Date(CUTOFF.getTime() + DAY_MS));

    await expect(expire()).resolves.toBe(0);

    await expect(usernames()).resolves.toEqual(['replaced']);
  });

  it('deletes at most the limit and the rest on the next call', async () => {
    for (const name of ['a_old', 'b_old', 'c_old']) {
      await register(name, new Date(CUTOFF.getTime() - DAY_MS));
    }

    await expect(expire(2)).resolves.toBe(2);
    await expect(expire(2)).resolves.toBe(1);
    await expect(expire(2)).resolves.toBe(0);
  });

  it('skips an account another transaction holds, instead of waiting on it', async () => {
    await register('held', new Date(CUTOFF.getTime() - DAY_MS));
    await register('free', new Date(CUTOFF.getTime() - DAY_MS));
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        "SELECT id FROM user_accounts WHERE username = 'held' FOR UPDATE",
      );

      await expect(expire()).resolves.toBe(1);
      await holder.query('COMMIT');
    } finally {
      holder.release(true);
    }

    await expect(usernames()).resolves.toEqual(['held']);
  });

  it('leaves no actionable token for an email still queued for a deleted registration', async () => {
    const tokenHash = await register(
      'queued_mail',
      new Date(CUTOFF.getTime() - DAY_MS),
    );
    await expire();

    await expect(
      new PostgresEmailCredentialRepository(
        client,
        findInvitationCredential,
      ).check({
        kind: 'verification_email',
        tokenHash,
        now: CUTOFF,
      }),
    ).resolves.toBe('missing');
  });

  it('skips an account an operator audit references, so the batch still deletes the rest', async () => {
    const operatorId = (
      await pool.query<{ id: string }>(
        `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
         VALUES ($1, 'operator', 'active', $2, $2) RETURNING id`,
        [`usr_${ulid()}`, CUTOFF],
      )
    ).rows[0]?.id;
    if (operatorId === undefined) throw new Error('operator expected');
    const recovered = (
      await pool.query<{ id: string }>(
        `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
         VALUES ($1, 'recovered', 'pending_verification', $2, $2) RETURNING id`,
        [`usr_${ulid()}`, CUTOFF],
      )
    ).rows[0]?.id;
    if (recovered === undefined) throw new Error('recovered expected');
    await pool.query(
      `INSERT INTO user_account_status_audits
         (id, user_account_id, actor_user_account_id, actor_source, action,
          from_status, to_status, request_id, occurred_at)
       VALUES ($1, $2, $3, 'self_declared_operator',
               'user_account.verification_reopened', 'disabled',
               'pending_verification', 'req_expiry_01', $4)`,
      [`uasa_${ulid()}`, recovered, operatorId, CUTOFF],
    );
    await register('abandoned', new Date(CUTOFF.getTime() - DAY_MS));

    // The audited account would make a single-statement delete fail on its
    // append-only audit; skipping it keeps the sweep working.
    await expect(expire()).resolves.toBe(1);
    await expect(usernames()).resolves.toEqual(['operator', 'recovered']);
  });

  it('retains a pending first owner and still deletes an unrelated expired registration', async () => {
    // A pending account attached as an Organization's first owner (ADR-0045),
    // made through the real attach path, then aged past the cutoff (#1041).
    const organizationId = await attachPendingFirstOwner(DAY_MS);
    await register('abandoned', new Date(CUTOFF.getTime() - DAY_MS));

    // The owner's membership foreign key would fail the delete; the sweep must
    // skip it and still remove the abandoned registration, even at limit one.
    await expect(expire(1)).resolves.toBe(1);
    await expect(retained()).resolves.toBe(1);

    await expect(usernames()).resolves.toEqual(['ops', 'owner']);
    await expect(counts()).resolves.toEqual({
      accounts: 2,
      identities: 1,
      tokens: 1,
    });
    await expect(
      pool.query<{ role: string; status: string }>(
        `SELECT role, status FROM organization_members WHERE organization_id = $1`,
        [organizationId],
      ),
    ).resolves.toEqual(
      expect.objectContaining({ rows: [{ role: 'owner', status: 'active' }] }),
    );
  });

  it('does not starve later eligible accounts when the oldest is a retained owner', async () => {
    // The oldest pending account is protected, so a bounded run must not fail
    // or repeatedly re-select it; the next eligible account is still removed.
    await attachPendingFirstOwner(2 * DAY_MS);
    await register('newer', new Date(CUTOFF.getTime() - DAY_MS));

    // Batch limit one: the protected owner is the oldest, yet the sweep still
    // reaches the newer account on the same or a following pass.
    await expect(expire(1)).resolves.toBe(1);
    await expect(retained()).resolves.toBe(1);
    await expect(usernames()).resolves.toEqual(['ops', 'owner']);
    // A repeat removes nothing more and stays green, so the sweep neither
    // fails nor starves on repeated runs.
    await expect(expire(1)).resolves.toBe(0);
  });

  it('retains an account with a Legal Acceptance and still deletes the rest of the batch', async () => {
    // Its append-only evidence would fail a single-statement delete (ADR-0285).
    // It is the oldest, so a limit of one also proves it starves nobody.
    await register(
      'accepted',
      new Date(CUTOFF.getTime() - 2 * DAY_MS),
      newTokenHash(),
      LEGAL_ACCEPTANCE,
    );
    await register('abandoned_a', new Date(CUTOFF.getTime() - DAY_MS));
    await register('abandoned_b', new Date(CUTOFF.getTime() - DAY_MS));

    await expect(expire(1)).resolves.toBe(1);
    await expect(expire()).resolves.toBe(1);
    await expect(retained()).resolves.toBe(1);

    await expect(usernames()).resolves.toEqual(['accepted']);
    await expect(counts()).resolves.toEqual({
      accounts: 1,
      identities: 1,
      tokens: 1,
    });
    const { rows } = await pool.query<{ document_kind: string }>(
      'SELECT document_kind FROM legal_acceptances ORDER BY document_kind',
    );
    expect(rows.map((row) => row.document_kind)).toEqual([
      'privacy_policy',
      'terms_of_service',
    ]);
  });

  it('counts an account that both a Membership and a Legal Acceptance retain once', async () => {
    await attachPendingFirstOwner(DAY_MS, LEGAL_ACCEPTANCE);

    await expect(expire()).resolves.toBe(0);
    await expect(retained()).resolves.toBe(1);
    await expect(usernames()).resolves.toEqual(['ops', 'owner']);
  });
});
