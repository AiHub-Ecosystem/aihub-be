import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { ulid } from 'ulid';

import { runSecurityJournalReapplyCommand } from '@/cli/commands/restore/security-journal-reapply';
import type { SecurityJournalErasureFactory } from '@/cli/commands/restore/security-journal-reapply-user-account-acts';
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
import { erasureRehearsalGroup } from './security-journal-restore-rehearsal-erasure';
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
const ERASURE_ENVIRONMENT = {
  AIHUB_RUNTIME_DATABASE_SCOPE: 'production',
  SEAWEEDFS_USER_ASSET_BUCKET: 'aihub-user-assets',
  SEAWEEDFS_USER_ASSET_STAGING_BUCKET: 'aihub-user-assets-staging',
  SEAWEEDFS_ACCESS_KEY_ID: 'rehearsal-access',
  SEAWEEDFS_SECRET_ACCESS_KEY: 'rehearsal-storage-secret',
  EMAIL_OUTBOX_CURRENT_KEY_ID: 'rehearsal',
  EMAIL_OUTBOX_KEYS: JSON.stringify({
    rehearsal: Buffer.alloc(32, 0x45).toString('base64'),
  }),
};

type OwnedDatabase = Awaited<ReturnType<typeof createOwnedSandboxDatabase>>;

export interface LiveContext {
  readonly database: OwnedDatabase;
  readonly actor: string;
  readonly actorId: string;
  readonly identity: ReturnType<typeof createPostgresIdentityClient>;
  readonly environment: Readonly<Record<string, string>>;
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
  sensitiveValues?(): readonly string[];
  erasureFactory?: SecurityJournalErasureFactory;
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
    accountErasureWorkflows,
    accountErasureSteps,
    endUserWorkflows,
    endUserSteps,
    avatars,
    avatarAudits,
    avatarUploadGrants,
    writingEmbedConfigs,
    emailRequests,
    invitations,
  ] = await Promise.all([
    database.pool.query('SELECT * FROM organizations'),
    database.pool.query('SELECT * FROM organization_members'),
    database.pool.query('SELECT * FROM api_keys'),
    database.pool.query('SELECT * FROM organization_audit_events'),
    database.pool.query<{
      id: string;
      act: string;
      organization_id: string;
      user_account_id: string | null;
      state: Record<string, unknown>;
      shipped_at: Date | null;
    }>('SELECT * FROM security_journal'),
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
    }>(`SELECT * FROM organization_identity_configs`),
    database.pool.query('SELECT * FROM user_accounts'),
    database.pool.query(`SELECT * FROM auth_identities`),
    database.pool.query(`SELECT * FROM user_mfa_factors`),
    database.pool.query(`SELECT * FROM user_mfa_recovery_codes`),
    database.pool.query(`SELECT * FROM web_sessions`),
    database.pool.query(`SELECT * FROM refresh_tokens`),
    database.pool.query(`SELECT * FROM email_verification_tokens`),
    database.pool.query(`SELECT * FROM password_reset_tokens`),
    database.pool.query(`SELECT * FROM user_account_status_audits`),
    database.pool.query(`SELECT * FROM user_account_erasure_workflows`),
    database.pool.query(`SELECT * FROM user_account_erasure_steps`),
    database.pool.query(`SELECT * FROM end_user_erasure_workflows`),
    database.pool.query(`SELECT * FROM end_user_erasure_steps`),
    database.pool.query(`SELECT * FROM user_avatars`),
    database.pool.query(`SELECT * FROM user_avatar_audits`),
    database.pool.query(`SELECT * FROM user_avatar_upload_grants`),
    database.pool.query(`SELECT * FROM writing_embed_configs`),
    database.pool.query(`SELECT * FROM email_delivery_requests`),
    database.pool.query(`SELECT * FROM organization_invitations`),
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
    accountErasureWorkflows: ordered(accountErasureWorkflows.rows),
    accountErasureSteps: ordered(accountErasureSteps.rows),
    endUserWorkflows: ordered(endUserWorkflows.rows),
    endUserSteps: ordered(endUserSteps.rows),
    avatars: ordered(avatars.rows),
    avatarAudits: ordered(avatarAudits.rows),
    avatarUploadGrants: ordered(avatarUploadGrants.rows),
    writingEmbedConfigs: ordered(writingEmbedConfigs.rows),
    emailRequests: ordered(emailRequests.rows),
    invitations: ordered(invitations.rows),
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
  errorMessages: readonly string[];
  sensitiveValues: readonly string[];
  databaseTableNames(): Promise<string[]>;
  cleanup(): Promise<void>;
}

export async function createSecurityJournalRestoreRehearsal(
  groups: readonly RehearsalGroup[] = [
    organizationRehearsalGroup,
    identityRehearsalGroup,
    accountRehearsalGroup,
    erasureRehearsalGroup,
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
      environment: ERASURE_ENVIRONMENT,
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
      environment: ERASURE_ENVIRONMENT,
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
      errors: string[],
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
          ...(groups.find((group) => group.erasureFactory)?.erasureFactory ===
          undefined
            ? {}
            : {
                erasureFactory: groups.find((group) => group.erasureFactory)!
                  .erasureFactory,
              }),
          env: {
            ...ERASURE_ENVIRONMENT,
            AIHUB_RESTORE_FENCE_MARKER: markerPath,
          },
          emit: (line) => lines.push(line),
        });
        return 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const match =
          /^security journal reapply has (\d+) unresolved entry or entries$/.exec(
            message,
          );
        if (match?.[1] !== undefined) {
          errors.push(message);
          return Number(match[1]);
        }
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
        environment: ERASURE_ENVIRONMENT,
      };
      const beforeObservations = await Promise.all(
        groups.map(async (group) => await group.observe(restoredContext)),
      );
      const before = await snapshot(restored);
      const previewLines: string[] = [];
      const errorMessages: string[] = [];
      await linesFor(false, previewLines, errorMessages);
      const afterPreview = await snapshot(restored);
      const applyLines: string[] = [];
      const unresolvedApply = await linesFor(true, applyLines, errorMessages);
      const afterObservations = await Promise.all(
        groups.map(async (group) => await group.observe(restoredContext)),
      );
      const afterApply = await snapshot(restored);
      const secondApplyLines: string[] = [];
      const unresolvedSecondApply = await linesFor(
        true,
        secondApplyLines,
        errorMessages,
      );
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
        errorMessages,
        sensitiveValues: [
          actor,
          ...groups.flatMap((group) => [...(group.sensitiveValues?.() ?? [])]),
        ],
        databaseTableNames: async () => {
          return (
            await restored!.pool.query<{ table_name: string }>(
              `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
            )
          ).rows.map(({ table_name }) => table_name);
        },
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
