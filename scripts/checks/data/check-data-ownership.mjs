#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';

const root = process.cwd();
const schemaPath = join(root, 'prisma', 'schema.prisma');
const srcModules = join(root, 'src', 'modules');

const schema = readFileSync(schemaPath, 'utf8');
const businessModules = new Set(
  readdirSync(srcModules, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name),
);
let failed = false;
/** @typedef {{model: string, owner: string | null, table: string | null}} OwnedTable */
/** @type {OwnedTable[]} */
const tables = [];
/** @type {string | null} */
let lastOwner = null;
/** @type {OwnedTable | null} */
let current = null;
for (const line of schema.split(/\r?\n/)) {
  const om = /^\s*\/\/\/\s*@owner\s+(\w+)/.exec(line);
  if (om) {
    lastOwner = om[1];
    continue;
  }
  const mm = /^\s*model\s+(\w+)\s*\{/.exec(line);
  if (mm) {
    current = { model: mm[1], owner: lastOwner, table: null };
    continue;
  }
  if (current) {
    const tm = /@@map\("([^"]+)"\)/.exec(line);
    if (tm) current.table = tm[1];
    if (/^\s*\}/.test(line)) {
      if (current.table === undefined || current.table === '') {
        current.table = current.model.replace(
          /([A-Z])/g,
          (c, i) => (i > 0 ? '_' : '') + c.toLowerCase(),
        );
      }
      if (current.owner === null) {
        console.error(`Model ${current.model} has no @owner annotation.`);
        failed = true;
      } else if (!businessModules.has(current.owner)) {
        console.error(
          `Model ${current.model} names owner \`${current.owner}\`, which is not a business module.`,
        );
        failed = true;
      }
      tables.push(current);
      current = null;
      lastOwner = null;
    }
  }
}

/** @param {string} dir @returns {string[]} */
function collectFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.spec.ts'),
    )
    .map((entry) => join(entry.parentPath, entry.name));
}

/** @type {Map<string, string>} */
const allowlist = new Map([
  [
    'src/modules/identity/organizations/infrastructure/postgres-organization-creation.repository.ts::user_accounts',
    'locks auth-owned account row during org creation (lock order recorded)',
  ],
  [
    'src/modules/identity/shared/infrastructure/active-account.ts::user_accounts',
    'reads active status for identity flows',
  ],
  [
    'src/modules/identity/membership/infrastructure/postgres-organization-membership-read-sql.ts::user_accounts',
    'reads account usernames for membership roster and member list',
  ],
  [
    'src/modules/identity/membership/infrastructure/postgres-organization-membership-mutation-sql.ts::user_accounts',
    'matches the exact target username while locking membership rows',
  ],
  [
    'src/modules/identity/audit/infrastructure/postgres-organization-audit-read.repository.ts::user_accounts',
    'display actor status',
  ],
  [
    'src/modules/identity/organizations/infrastructure/postgres-organization-first-owner.repository.ts::user_accounts',
    'Prisma read of account for first owner',
  ],
  [
    'src/modules/identity/invitations/infrastructure/postgres-organization-invitation-accept.repository.ts::user_accounts',
    'account status check, held shared against a concurrent Account closure (ADR-0210)',
  ],
  [
    'src/modules/identity/membership/infrastructure/postgres-account-closure-memberships.ts::user_accounts',
    'reads the closing account username for its membership.disabled events (ADR-0210)',
  ],
  [
    'src/modules/identity/invitations/infrastructure/postgres-organization-invitation-accept.repository.ts::auth_identities',
    'account identity check',
  ],
  [
    'src/modules/identity/notifications/infrastructure/postgres-api-key-near-expiry-notices.ts::user_accounts',
    'near-expiry notice recipients must hold an active account (ADR-0120)',
  ],
  [
    'src/modules/identity/shared/infrastructure/organization-api-key-attribution.ts::user_accounts',
    'joins creator/rotator usernames for key handling attribution (ADR-0027 as amended, #447)',
  ],
  [
    'src/modules/identity/notifications/infrastructure/postgres-api-key-near-expiry-notices.ts::auth_identities',
    'near-expiry notice reads the recipient email at dispatch (ADR-0120)',
  ],
  [
    'src/modules/metering/billing/infrastructure/postgres-billing-statement.repository.ts::api_keys',
    'display key metadata on billing statement',
  ],
  [
    'src/modules/metering/quota/infrastructure/postgres-quota-reconciliation.repository.ts::organizations',
    'quota reconciliation by org',
  ],
  [
    'src/modules/metering/billing/infrastructure/postgres-billing-statement.repository.ts::organizations',
    'reads the quota and Hard stop a statement caps at (ADR-0260, #2433)',
  ],
  [
    'src/modules/metering/quota/infrastructure/unverified-usage/postgres-quota-unverified.repository.ts::organizations',
    'read-only join of hard_stop_on_quota for the unverified quota gauge (#1971, ADR-0026 amendment)',
  ],
  [
    'src/modules/speaking/grading-jobs/infrastructure/postgres/postgres-speaking-grading-job.repository.ts::organizations',
    'read-only join of created_by_user_account_id for the grading-job metric Organization class (#2271, ADR-0159 amendment)',
  ],
  [
    'src/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-worker-claims.ts::organizations',
    'read-only join of created_by_user_account_id for the grading-job metric Organization class (#2271, ADR-0159 amendment)',
  ],
  [
    'src/modules/gateway/admission/infrastructure/sandbox-budget/postgres-sandbox-dispatch-budget-support.ts::organizations',
    'read-only authoritative Sandbox pool and creator-cap policy on the PostgreSQL writer (#2355, ADR-0182)',
  ],
  [
    'src/modules/speaking/grading-jobs/infrastructure/postgres/speaking-grading-job-row.ts::usage_records',
    'excludes a job the meter already counted from the in-flight quota count (#1950)',
  ],
  [
    'src/modules/metering/usage-recording/infrastructure/postgres/postgres-unmetered-result-recovery.repository.ts::idempotency_records',
    'reads evidence stored with completed results to recover missing usage rows (#510, ADR-0257)',
  ],
  [
    'src/modules/metering/usage-recording/infrastructure/postgres/postgres-unmetered-result-recovery.repository.ts::speaking_grading_jobs',
    'reads evidence stored with Speaking jobs to recover missing usage rows (#510, ADR-0257)',
  ],
  [
    'src/modules/writing/grading/infrastructure/postgres-writing-embed-config.repository.ts::organizations',
    'locks the organization row while an operator changes embed origins (#2412)',
  ],
  [
    'src/modules/auth/accounts/infrastructure/postgres-pending-registration-records.ts::organization_members',
    'skips a pending account a Membership retains so expiry never fails on the foreign key (#1041)',
  ],
  [
    'src/modules/identity/invitations/infrastructure/postgres-organization-invitation-create.repository.ts::user_accounts',
    'reads the inviter username for the invitation email (ADR-0121)',
  ],
  [
    'src/modules/identity/invitations/infrastructure/postgres-organization-invitation-create.repository.ts::auth_identities',
    'checks whether the invitee email belongs to an active password member',
  ],
  [
    'src/modules/identity/membership/infrastructure/postgres-organization-membership-mutation.repository.ts::user_accounts',
    'checks and reads the account becoming the new Organization owner',
  ],
  [
    'src/modules/writing/chart-uploads/infrastructure/postgres-writing-chart-revocation-audit.repository.ts::user_accounts',
    'checks the active operator account before writing the revocation audit',
  ],
  [
    'src/modules/gateway/admission/infrastructure/operation-suspension/postgres-operation-suspension.ts::user_accounts',
    'checks the operator account before recording an operation suspension',
  ],
]);

/** @param {string} s @returns {string} */
function esc(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

for (const file of collectFiles(srcModules)) {
  const rel = relative(root, file).replace(/\\/g, '/');
  const module = rel.split('/')[2];
  const source = readFileSync(file, 'utf8');
  for (const t of tables) {
    if (t.owner === module) continue;
    if (t.owner === null) continue;
    if (t.table === null)
      throw new Error(`Model ${t.model} has no table name.`);
    // Detect actual table reference: SQL keyword preceding table name, or Prisma accessor.
    const sqlRe = new RegExp(
      `\\b(?:FROM|INTO|JOIN|UPDATE|DELETE\\s+FROM|TABLE)\\s+[\`"']?${esc(t.table)}[\`"']?\\b`,
      'i',
    );
    const prismaRe = new RegExp(`\\.\\s*${esc(t.model)}\\b`);
    if (!sqlRe.test(source) && !prismaRe.test(source)) continue;
    // Allowlist entries cover reads and row locks only, never writes. A
    // `SELECT ... FOR UPDATE` has no table name after UPDATE, so it stays valid.
    const sqlWriteRe = new RegExp(
      `\\b(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+[\`"']?${esc(t.table)}[\`"']?\\b`,
      'i',
    );
    const prismaWriteRe = new RegExp(
      `\\.\\s*${esc(t.model)}\\s*\\.\\s*(?:create|createManyAndReturn|createMany|updateMany|update|upsert|deleteMany|delete)\\b`,
    );
    if (sqlWriteRe.test(source) || prismaWriteRe.test(source)) {
      console.error(
        `${rel}: writes table \`${t.table}\` owned by module \`${t.owner}\`; allowlist entries cover reads and locks only.`,
      );
      failed = true;
      continue;
    }
    const key = `${rel}::${t.table}`;
    if (allowlist.has(key)) continue;
    console.error(
      `${rel}: references table \`${t.table}\` owned by module \`${t.owner}\` without an allowlist entry.`,
    );
    failed = true;
  }
}

if (failed) process.exitCode = 1;
else console.log('Data ownership check passed.');
