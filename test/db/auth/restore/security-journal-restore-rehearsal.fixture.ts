import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { ulid } from 'ulid';

import { runSecurityJournalReapplyCommand } from '@/cli/commands/restore/security-journal-reapply';
import { createPostgresIdentityClient } from '@/modules/identity/shared/infrastructure/postgres/postgres-identity.client';
import {
  DATABASE_LANE_POSTGRES_TIMEOUTS,
  adminDatabaseUrl,
} from '../../shared/database';
import { createFixturePrismaClient } from '../../shared/fixture-prisma-client';
import { createOwnedSandboxDatabase } from '../../shared/owned-sandbox-database';
import {
  prepareTenantIsolationTestRoles,
  releaseTenantIsolationTestRoles,
  resetTenantIsolationTestRolePrivileges,
} from '../../shared/tenant-isolation-test-roles';
import { accountRehearsalGroup } from './security-journal-restore-rehearsal-account';
import { identityRehearsalGroup } from './security-journal-restore-rehearsal-identity';
import { organizationRehearsalGroup } from './security-journal-restore-rehearsal-organization';

const RESTORE_POINT = '2026-12-20T09:00:00.000Z';
const LIVE_DATABASE = 'aihub_journal_rehearsal_live';
const RESTORED_DATABASE = 'aihub_journal_rehearsal_restored';
const selectSql = readFileSync(
  'scripts/ops/backups/security-journal-select.sql',
  'utf8',
);
const payloadSql = readFileSync(
  'scripts/ops/backups/security-journal-payload.sql',
  'utf8',
);

type OwnedDatabase = Awaited<ReturnType<typeof createOwnedSandboxDatabase>>;

export interface LiveContext {
  readonly database: OwnedDatabase;
  readonly actor: string;
  readonly actorId: string;
  readonly identity: ReturnType<typeof createPostgresIdentityClient>;
}

export interface RestoredContext extends LiveContext {
  readonly runtime: ReturnType<typeof createFixturePrismaClient>;
}

export interface RehearsalGroup {
  /** Rows on live before the clone. */
  seed(live: LiveContext): Promise<void>;
  /** The acts on live after the clone, through the real services. */
  perform(live: LiveContext): Promise<void>;
  /** What a request would see on restored, before and after apply. */
  observe(restored: RestoredContext): Promise<Record<string, unknown>>;
  cleanup?(): Promise<void>;
}

async function resetRuntimePrivileges(databaseName: string): Promise<void> {
  const databaseUrl = new URL(adminDatabaseUrl());
  databaseUrl.pathname = `/${databaseName}`;
  const client = new Client({
    connectionString: databaseUrl.toString(),
    ...DATABASE_LANE_POSTGRES_TIMEOUTS,
  });
  await client.connect();
  try {
    await resetTenantIsolationTestRolePrivileges(client);
  } finally {
    await client.end();
  }
}

async function snapshot(database: OwnedDatabase) {
  const [
    organizations,
    members,
    keys,
    audits,
    journal,
    identityConfigs,
    accounts,
    authIdentities,
    mfaFactors,
    recoveryCodes,
    webSessions,
    refreshTokens,
    verificationTokens,
    passwordResetTokens,
    statusAudits,
  ] = await Promise.all([
    database.pool.query('SELECT id, status FROM organizations'),
    database.pool.query(
      'SELECT organization_id, user_account_id, role, status FROM organization_members',
    ),
    database.pool.query(
      'SELECT id, organization_id, status, revoked_at, last_used_at FROM api_keys',
    ),
    database.pool.query(
      'SELECT organization_id, action, detail FROM organization_audit_events',
    ),
    database.pool.query<{
      id: string;
      act: string;
      organization_id: string;
      user_account_id: string | null;
      state: Record<string, unknown>;
      shipped_at: Date | null;
    }>(
      `SELECT id, act, organization_id, user_account_id, state, shipped_at FROM security_journal
       `,
    ),
    database.pool.query<{
      organization_id: string;
      issuer: string;
      jwks_url: string | null;
      public_keys_jwks: unknown;
      allowed_algorithms: string[];
      max_assertion_ttl_seconds: number;
      status: string;
      revision: string;
      jwks_cache_version: string;
      issuer_claimed: boolean;
    }>(
      `SELECT organization_id, issuer, jwks_url, public_keys_jwks,
              allowed_algorithms, max_assertion_ttl_seconds, status,
              revision, jwks_cache_version, issuer_claimed
       FROM organization_identity_configs`,
    ),
    database.pool.query(
      'SELECT id, username, status, updated_at FROM user_accounts',
    ),
    database.pool.query(
      `SELECT id, user_account_id, provider, canonical_email, password_hash,
                created_at, updated_at FROM auth_identities`,
    ),
    database.pool.query(
      `SELECT factor_id, user_account_id, secret_key_id, secret_ciphertext,
                status, last_totp_step::text, recovery_codes_revision::text,
                created_at, updated_at FROM user_mfa_factors`,
    ),
    database.pool.query(
      `SELECT user_account_id, code_hash, created_at, consumed_at
         FROM user_mfa_recovery_codes`,
    ),
    database.pool.query(
      `SELECT id, user_account_id, token_hash, created_at, expires_at,
                last_renewed_at, revoked_at, proof_key_jkt FROM web_sessions`,
    ),
    database.pool.query(
      `SELECT id, family_id, user_account_id, token_hash, issued_at,
                expires_at, used_at, revoked_at FROM refresh_tokens`,
    ),
    database.pool.query(
      `SELECT id, user_account_id, token_hash, expires_at, consumed_at,
                created_at, consumed_reason, browser_binding_hash, signed_in_at,
                requires_password, password_failures FROM email_verification_tokens`,
    ),
    database.pool.query(
      `SELECT id, user_account_id, token_hash, expires_at, consumed_at,
                created_at FROM password_reset_tokens`,
    ),
    database.pool.query(
      `SELECT id, user_account_id, actor_user_account_id, actor_source,
                action, reason, from_status, to_status, request_id, occurred_at
         FROM user_account_status_audits`,
    ),
  ]);
  const ordered = <T>(rows: T[]): T[] =>
    rows.sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );
  return {
    organizations: ordered(organizations.rows),
    members: ordered(members.rows),
    keys: ordered(keys.rows),
    audits: ordered(audits.rows),
    journal: ordered(journal.rows),
    identityConfigs: ordered(identityConfigs.rows),
    issuerClaims: ordered(
      identityConfigs.rows
        .filter((row) => row['issuer_claimed'])
        .map((row) => ({
          organization_id: row['organization_id'],
          issuer: row['issuer'],
        })),
    ),
    accounts: ordered(accounts.rows),
    authIdentities: ordered(authIdentities.rows),
    mfaFactors: ordered(mfaFactors.rows),
    recoveryCodes: ordered(recoveryCodes.rows),
    webSessions: ordered(webSessions.rows),
    refreshTokens: ordered(refreshTokens.rows),
    verificationTokens: ordered(verificationTokens.rows),
    passwordResetTokens: ordered(passwordResetTokens.rows),
    statusAudits: ordered(statusAudits.rows),
  };
}

async function exportPayload(database: OwnedDatabase): Promise<string> {
  const ids = (
    await database.pool.query<{ id: string }>(
      selectSql.replace(/:'batch_size'/, "'1000'"),
    )
  ).rows.map(({ id }) => id);
  const rows = await database.pool.query<{ json_build_object: string }>(
    payloadSql.replace(/:'ids'/g, `'${ids.join(',')}'`),
  );
  return rows.rows
    .map(({ json_build_object }) => json_build_object)
    .map((line) => {
      const record = JSON.parse(line) as Record<string, unknown>;
      return JSON.stringify({ ...record, database: 'aihub' });
    })
    .join('\n');
}

export interface SecurityJournalRestoreRehearsal {
  actor: string;
  actorId: string;
  beforeObservations: readonly Record<string, unknown>[];
  afterObservations: readonly Record<string, unknown>[];
  before: Awaited<ReturnType<typeof snapshot>>;
  afterPreview: Awaited<ReturnType<typeof snapshot>>;
  afterApply: Awaited<ReturnType<typeof snapshot>>;
  afterSecondApply: Awaited<ReturnType<typeof snapshot>>;
  previewLines: string[];
  applyLines: string[];
  secondApplyLines: string[];
  unresolvedApply: number;
  unresolvedSecondApply: number;
  cleanup(): Promise<void>;
}

export async function createSecurityJournalRestoreRehearsal(
  groups: readonly RehearsalGroup[] = [
    organizationRehearsalGroup,
    identityRehearsalGroup,
    accountRehearsalGroup,
  ],
): Promise<SecurityJournalRestoreRehearsal> {
  const admin = new Client({ connectionString: adminDatabaseUrl() });
  let rolesPrepared = false;
  let live: OwnedDatabase | undefined;
  let restored: OwnedDatabase | undefined;
  let liveIdentity: ReturnType<typeof createPostgresIdentityClient> | undefined;
  let restoredRuntime: ReturnType<typeof createFixturePrismaClient> | undefined;
  let restoredIdentity:
    | ReturnType<typeof createPostgresIdentityClient>
    | undefined;
  const removeOwnedDatabases = async (): Promise<void> => {
    const results = await Promise.allSettled([
      restored?.close(),
      live?.close(),
    ]);
    if (results.some(({ status }) => status === 'rejected'))
      throw new Error('failed to drop an owned rehearsal database');
  };
  const closeClients = async (): Promise<void> => {
    const clientResults = await Promise.allSettled([
      liveIdentity?.close(),
      restoredIdentity?.close(),
      restoredRuntime?.close(),
    ]);
    let firstError: unknown = clientResults.some(
      (result) => result.status === 'rejected',
    )
      ? new Error('failed to close rehearsal clients')
      : undefined;
    try {
      await removeOwnedDatabases();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) throw firstError;
  };
  const cleanupResources = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (const group of groups) {
      try {
        await group.cleanup?.();
      } catch (error) {
        errors.push(error);
      }
    }
    if (rolesPrepared) {
      const releaseAdmin = new Client({
        connectionString: adminDatabaseUrl(),
      });
      try {
        await releaseTenantIsolationTestRoles(releaseAdmin, closeClients);
      } catch (error) {
        errors.push(error);
      }
    } else {
      try {
        await closeClients();
      } catch (error) {
        errors.push(error);
      }
    }
    const firstError = errors[0];
    if (firstError !== undefined) throw firstError;
  };

  try {
    await admin.connect();
    await prepareTenantIsolationTestRoles(admin);
    rolesPrepared = true;
    await admin.end();

    live = await createOwnedSandboxDatabase('Security journal rehearsal live', {
      databaseName: LIVE_DATABASE,
    });
    const actor = `rehearsal-${ulid().slice(0, 20).toLowerCase()}`;
    const actorId = `usr_${ulid()}`;
    await live.pool.query(
      `INSERT INTO user_accounts (id, username, status, created_at, updated_at)
       VALUES ($1, $2, 'active', clock_timestamp(), clock_timestamp())`,
      [actorId, actor],
    );
    liveIdentity = createPostgresIdentityClient(live.connectionString);
    const liveContext: LiveContext = {
      database: live,
      actor,
      actorId,
      identity: liveIdentity,
    };
    for (const group of groups) await group.seed(liveContext);

    await liveIdentity.close();
    liveIdentity = undefined;
    await live.closeConnections();
    restored = await createOwnedSandboxDatabase(
      'Security journal rehearsal restored snapshot',
      { databaseName: RESTORED_DATABASE, templateName: LIVE_DATABASE },
    );
    live.reopen();
    await resetRuntimePrivileges(RESTORED_DATABASE);
    const restoredUrl = new URL(restored.connectionString);
    restoredUrl.searchParams.set('options', '-c role=aihub_production_runtime');
    restoredRuntime = createFixturePrismaClient(restoredUrl.toString());
    restoredIdentity = createPostgresIdentityClient(restoredUrl.toString());
    liveIdentity = createPostgresIdentityClient(live.connectionString);
    const liveAfterClone: LiveContext = {
      database: live,
      actor,
      actorId,
      identity: liveIdentity,
    };
    for (const group of groups) await group.perform(liveAfterClone);
    const payload = await exportPayload(live);

    const markerDirectory = mkdtempSync(
      join(tmpdir(), 'security-journal-rehearsal-'),
    );
    const markerPath = join(markerDirectory, 'fence');
    writeFileSync(
      markerPath,
      `restore_point=2026-12-20T09:00:00.000Z\nfence_time=2026-12-20T09:10:00.000Z\n`,
    );
    const linesFor = async (
      apply: boolean,
      lines: string[],
    ): Promise<number> => {
      if (restoredRuntime === undefined)
        throw new Error('restored runtime client is unavailable');
      try {
        await runSecurityJournalReapplyCommand({
          databaseUrl: restored!.connectionString,
          database: 'aihub',
          actor,
          since: RESTORE_POINT,
          apply,
          allowEmpty: false,
          payload,
          client: restoredRuntime,
          env: { AIHUB_RESTORE_FENCE_MARKER: markerPath },
          emit: (line) => lines.push(line),
        });
        return 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const match =
          /^security journal reapply has (\d+) unresolved entry or entries$/.exec(
            message,
          );
        if (match?.[1] !== undefined) return Number(match[1]);
        throw new Error(`${message}\n${lines.join('\n')}`);
      }
    };

    try {
      const restoredContext: RestoredContext = {
        database: restored,
        actor,
        actorId,
        identity: restoredIdentity,
        runtime: restoredRuntime,
      };
      const beforeObservations = await Promise.all(
        groups.map(async (group) => await group.observe(restoredContext)),
      );
      const before = await snapshot(restored);
      const previewLines: string[] = [];
      await linesFor(false, previewLines);
      const afterPreview = await snapshot(restored);
      const applyLines: string[] = [];
      const unresolvedApply = await linesFor(true, applyLines);
      const afterObservations = await Promise.all(
        groups.map(async (group) => await group.observe(restoredContext)),
      );
      const afterApply = await snapshot(restored);
      const secondApplyLines: string[] = [];
      const unresolvedSecondApply = await linesFor(true, secondApplyLines);
      const afterSecondApply = await snapshot(restored);
      return {
        actor,
        actorId,
        beforeObservations,
        afterObservations,
        before,
        afterPreview,
        afterApply,
        afterSecondApply,
        previewLines,
        applyLines,
        secondApplyLines,
        unresolvedApply,
        unresolvedSecondApply,
        cleanup: async () => {
          rmSync(markerDirectory, { recursive: true, force: true });
          await cleanupResources();
        },
      };
    } catch (error) {
      rmSync(markerDirectory, { recursive: true, force: true });
      throw error;
    }
  } catch (error) {
    await admin.end().catch(() => undefined);
    await Promise.allSettled([
      liveIdentity?.close(),
      restoredIdentity?.close(),
      restoredRuntime?.close(),
    ]);
    await cleanupResources().catch(() => undefined);
    throw error;
  }
}
