import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

// Directory names are schema_migrations keys (ADR-0088). Freeze the exact
// collisions predating #1753 so a new migration cannot reuse even these numbers.
const historicalGroups = new Map([
  ['0063', ['0063_api_key_handling_attribution', '0063_speaking_grading_jobs']],
  [
    '0088',
    [
      '0088_operation_suspension',
      '0088_sandbox_dispatch_budget_account_cap',
      '0088_undeliverable_recipients',
    ],
  ],
  [
    '0089',
    [
      '0089_email_delivery_provider_message_id',
      '0089_validate_sandbox_dispatch_budget_pool',
    ],
  ],
  [
    '0090',
    ['0090_invitation_replay_email_check', '0090_resend_webhook_events'],
  ],
  ['0099', ['0099_undelivered_responses', '0099_writing_practice_exercises']],
  [
    '0107',
    ['0107_end_user_erasure', '0107_organization_identity_readiness_function'],
  ],
  [
    '0109',
    [
      '0109_email_verification_proof_and_status_audit',
      '0109_writing_chart_unresolved_publication',
    ],
  ],
  ['0121', ['0121_legal_acceptances', '0121_writing_embed_sessions']],
]);

const root = 'prisma/migrations';
const readFlags =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);
const directories = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

/** @type {Map<string, string[]>} */
const groups = new Map();
const errors = [];
for (const name of directories) {
  if (!/^\d{4}_[a-z0-9_]+$/.test(name) || name.startsWith('0000_')) {
    errors.push(
      `Invalid migration directory ${name}: expected NNNN_lowercase_name starting at 0001.`,
    );
    continue;
  }
  const prefix = name.slice(0, 4);
  const group = groups.get(prefix) ?? [];
  group.push(name);
  groups.set(prefix, group);

  const path = `${root}/${name}/migration.sql`;
  try {
    const fd = openSync(path, readFlags);
    try {
      if (!fstatSync(fd).isFile()) throw new Error('expected a regular file');
      readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    errors.push(
      `Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

let next = 1;
if (groups.size === 0) errors.push('Missing migration prefix 0001.');
for (const [prefix, names] of groups) {
  if (Number(prefix) !== next) {
    errors.push(
      `Missing migration prefix ${String(next).padStart(4, '0')} before ${prefix}.`,
    );
  }
  next = Number(prefix) + 1;

  const historical = historicalGroups.get(prefix);
  if (historical !== undefined && isDeepStrictEqual(names, historical))
    continue;
  if (names.length > 1) {
    errors.push(
      `Duplicate migration prefix ${prefix}: ${names.join(', ')}. Rebase and renumber only the new, unapplied migration.`,
    );
  } else if (historical !== undefined) {
    errors.push(
      `Restore the historical migrations for ${prefix}: ${historical.join(', ')}.`,
    );
  }
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    `Migration directory check passed: ${directories.length} directories, ${groups.size} distinct prefixes.`,
  );
}
