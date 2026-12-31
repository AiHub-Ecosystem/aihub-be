#!/usr/bin/env bash
# Off-host restore rehearsal for Postgres backups (#281, #2454, ADR-0286).
# Intended to run on an ephemeral CI runner, never on the Production host.
#
#   restore-postgres-rehearsal.sh <aihub|aihub_sandbox|ielts_speaking_db> <hourly|daily|monthly|random-daily>
#     < AIHUB-REHEARSAL-AGE-KEY.txt
#
# The age identity arrives on stdin, is passed through a process-substitution
# pipe, and is never written to disk or placed in arguments, container
# environment variables, or logs. R2 settings come from a mode-0600 file; no
# AGE_RECIPIENT or host database container is required.
#
# Selects only complete dump/manifest pairs, checks Restore point freshness
# against the tier limit (for random-daily: past and within 30-day retention
# plus one day), validates the version-1 manifest and ciphertext size/SHA-256
# before restoring into a disposable network-isolated Postgres container pinned
# to docker-compose.production.yml's digest, and compares the restored database
# against the manifest using backup-snapshot.sql verbatim.
set -uo pipefail
umask 077

# Must match docker-compose.production.yml's aihub-postgres image exactly;
# scripts/ci/image/check-image-digests.ts rejects overrides or drift.
readonly POSTGRES_IMAGE=postgres:16.15-alpine@sha256:aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139
readonly POSTGRES_MEMORY_LIMIT=1g
readonly POSTGRES_CPU_LIMIT=1
readonly POSTGRES_PIDS_LIMIT=256
readonly STEP_TIMEOUT_SECONDS=${AIHUB_REHEARSAL_STEP_TIMEOUT_SECONDS:-900}
readonly CONFIG_FILE=${AIHUB_BACKUP_CONFIG:-$HOME/.aihub-backup.env}
readonly LOG_FILE=${AIHUB_REHEARSAL_LOG:-$HOME/aihub-postgres-restore-rehearsal.log}
readonly TOOLS_DIR=${AIHUB_BACKUP_TOOLS_DIR:-$HOME/.aihub-backup-tools}
readonly NOW=${AIHUB_REHEARSAL_NOW:-now}
readonly MAX_AGE_HOURLY=8400
readonly MAX_AGE_DAILY=93600
readonly MAX_AGE_MONTHLY=2764800
# For random-daily, the freshness limit does not apply; the pair must only lie
# in the past and within the 30-day retention plus one day.
readonly MAX_AGE_RANDOM_DAILY=$((31 * 86400))

if [[ -z "${BASH_SOURCE[0]}" ]]; then
  printf 'cannot resolve the rehearsal script location; run it by path\n' >&2
  exit 1
fi
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly SNAPSHOT_SQL="$SCRIPT_DIR/backup-snapshot.sql"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/backup-shared.sh" || exit 1
# shellcheck disable=SC1091
source "$SCRIPT_DIR/restore-point.sh" || exit 1

usage() {
  printf 'usage: %s <aihub|aihub_sandbox|ielts_speaking_db> <hourly|daily|monthly|random-daily>  (age identity on stdin)\n' "$0" >&2
  exit 2
}

(( $# == 2 )) || usage
readonly DB=$1
readonly TIER=$2
case "$DB" in
  aihub | aihub_sandbox | ielts_speaking_db) ;;
  *) usage ;;
esac
case "$TIER" in
  hourly) readonly PREFIX=hourly MAX_AGE_SECONDS=$MAX_AGE_HOURLY ;;
  daily) readonly PREFIX=daily MAX_AGE_SECONDS=$MAX_AGE_DAILY ;;
  monthly) readonly PREFIX=monthly MAX_AGE_SECONDS=$MAX_AGE_MONTHLY ;;
  random-daily) readonly PREFIX=daily MAX_AGE_SECONDS=$MAX_AGE_RANDOM_DAILY ;;
  *) usage ;;
esac

tmp_path=
plain_dir=
rclone_data_dir=
rclone_env=
age_bin=
identity=
container=
container_started=false
child_pid=
selected_object=
selected_restore_point=
loss_window_seconds=
fail_detail=

log_line() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$1" | tee -a "$LOG_FILE"; }

fail() {
  local reason=$1 extra=
  [[ -n "$fail_detail" ]] && extra+=" detail=$fail_detail"
  [[ -n "$selected_object" ]] && extra+=" object=$selected_object"
  [[ -n "$selected_restore_point" ]] && extra+=" restore_point=$selected_restore_point"
  [[ -n "$loss_window_seconds" ]] && extra+=" loss_window_seconds=$loss_window_seconds"
  log_line "rehearsal $DB tier=$TIER failed reason=$reason$extra"
  exit 1
}

cleanup() {
  unset identity
  if [[ -n "$container" && "$container_started" == true ]]; then
    # The Postgres image stores the restored rows in an anonymous volume.
    timeout --signal=TERM --kill-after=5s 30s sudo -n docker rm -f --volumes "$container" >/dev/null 2>&1 || true
    container_started=false
  fi
  [[ -n "$tmp_path" ]] && rm -rf -- "$tmp_path"
}

on_exit() {
  local rc=$?
  cleanup
  exit "$rc"
}

on_signal() {
  local sig=$1 code=$2
  trap - EXIT INT TERM
  if [[ -n "$child_pid" ]]; then
    kill -TERM "$child_pid" 2>/dev/null || true
    wait "$child_pid" 2>/dev/null || true
    child_pid=
  fi
  cleanup
  log_line "rehearsal $DB tier=$TIER failed reason=interrupted_$sig"
  exit "$code"
}

trap on_exit EXIT
trap 'on_signal INT 130' INT
trap 'on_signal TERM 143' TERM

# Backgrounding and waiting lets bash run INT/TERM traps immediately instead of
# deferring them until a long-running child command finishes. Without job
# control bash redirects background stdin to /dev/null unless <&0 is explicit.
run_interruptible() {
  "$@" <&0 &
  child_pid=$!
  local rc=0
  wait "$child_pid" || rc=$?
  child_pid=
  return "$rc"
}

now_epoch() { date -u -d "$NOW" +%s; }

validate_manifest_and_pair() {
  local manifest_file=$1 expected_db=$2 expected_object=$3 expected_rp=$4
  node - "$manifest_file" "$expected_db" "$expected_object" "$expected_rp" <<'NODE'
const fs = require('node:fs');
const [manifestFile, expectedDb, expectedObject, expectedRestorePoint] = process.argv.slice(2);
const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const hex64Pattern = /^[0-9a-f]{64}$/;
const recipientPattern = /^sha256:[0-9a-f]{16}$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fail = (reason) => {
  process.stdout.write(reason);
  process.exit(1);
};

let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
} catch {
  fail('manifest_invalid');
}
if (!isObject(manifest)) fail('manifest_invalid');
if (manifest.schema_version !== 1) fail('manifest_unsupported_version');

if (typeof manifest.database !== 'string' || manifest.database.length === 0) fail('manifest_invalid');
if (typeof manifest.dump_object !== 'string' || manifest.dump_object.length === 0) fail('manifest_invalid');
if (typeof manifest.host !== 'string' || manifest.host.length === 0) fail('manifest_invalid');
if (typeof manifest.restore_point !== 'string' || !isoPattern.test(manifest.restore_point)) fail('manifest_invalid');
if (!Number.isSafeInteger(manifest.encrypted_size_bytes) || manifest.encrypted_size_bytes < 0) fail('manifest_invalid');
if (typeof manifest.encrypted_sha256 !== 'string' || !hex64Pattern.test(manifest.encrypted_sha256)) fail('manifest_invalid');
if (!Array.isArray(manifest.recipients) || manifest.recipients.length === 0) fail('manifest_invalid');
for (const entry of manifest.recipients) {
  if (typeof entry !== 'string' || !recipientPattern.test(entry)) fail('manifest_invalid');
}
if (!Array.isArray(manifest.tables) || manifest.tables.length === 0) fail('manifest_invalid');
const seenTables = new Set();
for (const row of manifest.tables) {
  if (!isObject(row)) fail('manifest_invalid');
  if (typeof row.schema !== 'string' || row.schema.length === 0) fail('manifest_invalid');
  if (typeof row.table !== 'string' || row.table.length === 0) fail('manifest_invalid');
  if (!Number.isSafeInteger(row.rows) || row.rows < 0) fail('manifest_invalid');
  const key = JSON.stringify([row.schema, row.table]);
  if (seenTables.has(key)) fail('manifest_invalid');
  seenTables.add(key);
}
const migration = manifest.newest_migration;
const validMigration =
  isObject(migration) &&
  typeof migration.filename === 'string' &&
  migration.filename.length > 0 &&
  (migration.source === 'alembic_version'
    ? migration.applied_at === null &&
      typeof migration.observed_at === 'string' &&
      isoPattern.test(migration.observed_at)
    : (migration.source === undefined || migration.source === 'schema_migrations') &&
      typeof migration.applied_at === 'string' &&
      isoPattern.test(migration.applied_at));
if (!validMigration) {
  fail('manifest_invalid');
}

if (manifest.database !== expectedDb) fail('pair_mismatch_database');
if (manifest.dump_object !== expectedObject) fail('pair_mismatch_dump_object');
if (manifest.restore_point !== expectedRestorePoint) fail('pair_mismatch_restore_point');
process.stdout.write('ok');
NODE
}

validate_ciphertext() {
  local manifest_file=$1 actual_size=$2 actual_sha256=$3
  node - "$manifest_file" "$actual_size" "$actual_sha256" <<'NODE'
const fs = require('node:fs');
const [manifestFile, actualSizeText, actualSha256] = process.argv.slice(2);
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const actualSize = Number(actualSizeText);
if (!Number.isSafeInteger(actualSize) || manifest.encrypted_size_bytes !== actualSize) {
  process.stdout.write('dump_size_mismatch');
  process.exit(1);
}
if (manifest.encrypted_sha256 !== actualSha256) {
  process.stdout.write('dump_digest_mismatch');
  process.exit(1);
}
process.stdout.write('ok');
NODE
}

compare_snapshot_with_manifest() {
  local manifest_file=$1 actual_file=$2
  node - "$manifest_file" "$actual_file" <<'NODE'
const fs = require('node:fs');
const [manifestFile, actualFile] = process.argv.slice(2);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const snapshotPattern = /^[0-9A-F]+-[0-9A-F]+-[0-9]+$/;
const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SAMPLE_LIMIT = 5;
const sanitize = (name) => name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
const formatSample = (names) => {
  const shown = names.slice(0, SAMPLE_LIMIT).map(sanitize);
  if (names.length > SAMPLE_LIMIT) shown.push(`+${names.length - SAMPLE_LIMIT}_more`);
  return shown.join(',');
};

const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const rawLines = fs.readFileSync(actualFile, 'utf8').split(/\r?\n/);
while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
if (rawLines.length < 3 || !snapshotPattern.test(rawLines[0])) {
  process.stdout.write('snapshot_output_invalid');
  process.exit(1);
}

const actualTables = new Map();
const actualNames = new Map();
let index = 1;
while (index < rawLines.length && rawLines[index] !== '__COUNTS_DONE__') {
  let row;
  try {
    row = JSON.parse(rawLines[index]);
  } catch {
    process.stdout.write('snapshot_output_invalid');
    process.exit(1);
  }
  if (
    !isObject(row) ||
    typeof row.schema !== 'string' ||
    typeof row.table !== 'string' ||
    !Number.isSafeInteger(row.rows) ||
    row.rows < 0
  ) {
    process.stdout.write('snapshot_output_invalid');
    process.exit(1);
  }
  const key = JSON.stringify([row.schema, row.table]);
  if (actualTables.has(key)) {
    process.stdout.write('snapshot_output_invalid');
    process.exit(1);
  }
  actualTables.set(key, row.rows);
  actualNames.set(key, `${row.schema}.${row.table}`);
  index += 1;
}
if (index >= rawLines.length || rawLines[index] !== '__COUNTS_DONE__') {
  process.stdout.write('snapshot_output_invalid');
  process.exit(1);
}
index += 1;
if (index >= rawLines.length) {
  process.stdout.write('snapshot_output_invalid');
  process.exit(1);
}
if (rawLines[index] === '__READY__') {
  process.stdout.write('migration_history_empty');
  process.exit(1);
}
let actualMigration;
try {
  actualMigration = JSON.parse(rawLines[index]);
} catch {
  process.stdout.write('snapshot_output_invalid');
  process.exit(1);
}
const validActualMigration =
  isObject(actualMigration) &&
  typeof actualMigration.filename === 'string' &&
  actualMigration.filename.length > 0 &&
  (actualMigration.source === 'alembic_version'
    ? actualMigration.applied_at === null &&
      typeof actualMigration.observed_at === 'string' &&
      isoPattern.test(actualMigration.observed_at)
    : (actualMigration.source === undefined || actualMigration.source === 'schema_migrations') &&
      typeof actualMigration.applied_at === 'string' &&
      isoPattern.test(actualMigration.applied_at));
if (!validActualMigration) {
  process.stdout.write('snapshot_output_invalid');
  process.exit(1);
}
if (index + 1 !== rawLines.length - 1 || rawLines[index + 1] !== '__READY__') {
  process.stdout.write('snapshot_output_invalid');
  process.exit(1);
}

const manifestTables = new Map();
const manifestNames = new Map();
for (const row of manifest.tables) {
  const key = JSON.stringify([row.schema, row.table]);
  manifestTables.set(key, row.rows);
  manifestNames.set(key, `${row.schema}.${row.table}`);
}

const missing = [];
const extra = [];
const countMismatches = [];
for (const [key, expectedRows] of manifestTables.entries()) {
  if (!actualTables.has(key)) {
    missing.push(manifestNames.get(key));
  } else if (actualTables.get(key) !== expectedRows) {
    countMismatches.push(manifestNames.get(key));
  }
}
for (const [key, name] of actualNames.entries()) {
  if (!manifestTables.has(key)) extra.push(name);
}
missing.sort();
extra.sort();
countMismatches.sort();

const migrationMismatch =
  manifest.newest_migration.filename !== actualMigration.filename ||
  (manifest.newest_migration.source ?? 'schema_migrations') !==
    (actualMigration.source ?? 'schema_migrations') ||
  (typeof manifest.newest_migration.applied_at === 'string' &&
    manifest.newest_migration.applied_at !== actualMigration.applied_at);

const reasons = [];
if (missing.length > 0) reasons.push('missing_tables');
if (extra.length > 0) reasons.push('extra_tables');
if (countMismatches.length > 0) reasons.push('row_count_mismatch');
if (migrationMismatch) reasons.push('migration_mismatch');

const parts = [
  `tables=${actualTables.size}`,
  `missing_tables=${missing.length}`,
  `extra_tables=${extra.length}`,
  `count_mismatches=${countMismatches.length}`,
  `migration_mismatch=${migrationMismatch ? 1 : 0}`,
];
if (reasons.length > 0) {
  parts.push(`reason=${reasons.join(',')}`);
  if (missing.length > 0) parts.push(`missing_names=${formatSample(missing)}`);
  if (extra.length > 0) parts.push(`extra_names=${formatSample(extra)}`);
  if (countMismatches.length > 0) parts.push(`count_names=${formatSample(countMismatches)}`);
}
process.stdout.write(parts.join(' '));
process.exit(reasons.length === 0 ? 0 : 10);
NODE
}

decrypt_file() { # input output fail_reason
  local input=$1 output=$2 reason=$3 rc=0
  run_interruptible timeout --signal=TERM --kill-after=10s "${STEP_TIMEOUT_SECONDS}s" \
    "$age_bin" -d -i <(printf '%s\n' "$identity") -o "$output" "$input" \
    2>"$plain_dir/age.err" || rc=$?
  if (( rc == 124 )); then
    fail "${reason}_timeout"
  elif (( rc != 0 )) || [[ ! -s "$output" ]]; then
    fail "$reason"
  fi
}

[[ "$STEP_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || fail invalid_step_timeout
# The rehearsal does not fence; its loss window ends when it starts (#2436).
started_epoch="$(now_epoch)" || fail clock
[[ ! -t 0 ]] || fail identity_not_on_stdin
identity="$(cat)"
[[ "$identity" == *AGE-SECRET-KEY-* ]] || fail identity_invalid

load_r2_config
command -v node >/dev/null 2>&1 || fail node_unavailable
command -v timeout >/dev/null 2>&1 || fail timeout_unavailable
setup_age
setup_rclone rw
plain_dir="$tmp_path/plain"
mkdir -p -- "$plain_dir" && chmod 700 "$plain_dir" || fail tmp_dir
container_suffix="$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')" || fail container_name
container="aihub-restore-rehearsal-$$-${container_suffix}"

started=$SECONDS
rc=0
run_interruptible rclone_exec lsf --files-only "$(remote_prefix "$PREFIX" "$DB")/" \
  >"$plain_dir/listing" 2>"$plain_dir/lsf.err" || rc=$?
if (( rc == 124 )); then
  fail r2_list_timeout
elif (( rc != 0 )); then
  fail r2_list_failed
fi

pairs="$(complete_dump_pairs <"$plain_dir/listing")"
if [[ -z "$pairs" ]]; then
  if grep -Eq '\.dump\.age$' "$plain_dir/listing"; then
    fail_detail=manifest_missing
  fi
  fail no_dump
fi

selected_pair=
restore_point_epoch=
if [[ "$TIER" == random-daily ]]; then
  eligible_pairs=()
  saw_stale=false
  saw_future=false
  while IFS= read -r pair; do
    [[ -n "$pair" ]] || continue
    cand_dump=${pair%% *}
    cand_epoch="$(aihub_restore_point_epoch "$cand_dump")" || continue
    cand_age=$((started_epoch - cand_epoch))
    if (( cand_age < 0 )); then
      saw_future=true
    elif (( cand_age > MAX_AGE_SECONDS )); then
      saw_stale=true
    else
      eligible_pairs+=("$pair")
    fi
  done <<<"$pairs"
  if (( ${#eligible_pairs[@]} == 0 )); then
    [[ "$saw_stale" == true ]] && fail stale_dump
    [[ "$saw_future" == true ]] && fail negative_loss_window
    fail no_dump
  fi
  selected_pair="$(printf '%s\n' "${eligible_pairs[@]}" | shuf -n 1)"
else
  selected_pair=${pairs%%$'\n'*}
fi

selected_object=${selected_pair%% *}
manifest_object=${selected_pair##* }
restore_point_epoch="$(aihub_restore_point_epoch "$selected_object")" || fail restore_point_unparseable
selected_restore_point="$(aihub_restore_point_iso "$restore_point_epoch")" || fail restore_point_unparseable
loss_window_seconds=$((started_epoch - restore_point_epoch))
(( loss_window_seconds >= 0 )) || fail negative_loss_window
(( loss_window_seconds <= MAX_AGE_SECONDS )) || fail stale_dump

rc=0
run_interruptible rclone_exec copyto \
  "$(remote_prefix "$PREFIX" "$DB")/$manifest_object" "/data/manifest.age" \
  2>"$plain_dir/download.err" || rc=$?
if (( rc == 124 )); then
  fail r2_download_timeout
elif (( rc != 0 )) || [[ ! -s "$rclone_data_dir/manifest.age" ]]; then
  fail manifest_missing
fi

decrypt_file "$rclone_data_dir/manifest.age" "$plain_dir/manifest.json" manifest_decrypt
manifest_check="$(validate_manifest_and_pair "$plain_dir/manifest.json" "$DB" "$selected_object" "$selected_restore_point")" ||
  fail "${manifest_check:-manifest_invalid}"

rc=0
run_interruptible rclone_exec copyto \
  "$(remote_prefix "$PREFIX" "$DB")/$selected_object" "/data/backup.age" \
  2>"$plain_dir/download.err" || rc=$?
if (( rc == 124 )); then
  fail r2_download_timeout
elif (( rc != 0 )) || [[ ! -s "$rclone_data_dir/backup.age" ]]; then
  fail dump_download_failed
fi

actual_size="$(stat -c %s "$rclone_data_dir/backup.age")" || fail dump_stat_failed
actual_sha256="$(sha256sum "$rclone_data_dir/backup.age" | cut -d' ' -f1)" || fail dump_hash_failed
ciphertext_check="$(validate_ciphertext "$plain_dir/manifest.json" "$actual_size" "$actual_sha256")" ||
  fail "${ciphertext_check:-dump_integrity_failed}"

decrypt_file "$rclone_data_dir/backup.age" "$plain_dir/backup.dump" dump_decrypt
unset identity

container_started=true
rc=0
run_interruptible timeout --signal=TERM --kill-after=10s "${STEP_TIMEOUT_SECONDS}s" \
  sudo -n docker run -d --name "$container" --network none \
  --memory="$POSTGRES_MEMORY_LIMIT" --cpus="$POSTGRES_CPU_LIMIT" --pids-limit="$POSTGRES_PIDS_LIMIT" \
  -e POSTGRES_PASSWORD=rehearsal -e POSTGRES_DB=rehearsal \
  -v "$plain_dir/backup.dump:/backup.dump:ro" "$POSTGRES_IMAGE" \
  >/dev/null 2>"$plain_dir/docker.err" || rc=$?
if (( rc == 124 )); then
  fail container_start_timeout
elif (( rc != 0 )); then
  fail container_start
fi

# The image's entrypoint runs initdb behind a temporary server that already
# answers pg_isready, then restarts it. Wait for the init to finish first.
ready=false
for _ in $(seq 1 90); do
  if sudo -n docker logs "$container" 2>&1 | grep -q 'PostgreSQL init process complete' &&
    sudo -n docker exec "$container" pg_isready -U postgres -d rehearsal >/dev/null 2>&1; then
    ready=true
    break
  fi
  run_interruptible sleep 1 || true
done
[[ "$ready" == true ]] || fail container_not_ready

rc=0
run_interruptible timeout --signal=TERM --kill-after=10s "${STEP_TIMEOUT_SECONDS}s" \
  sudo -n docker exec "$container" pg_restore -U postgres -d rehearsal \
  --exit-on-error --no-owner --no-privileges /backup.dump \
  >/dev/null 2>"$plain_dir/restore.err" || rc=$?
if (( rc == 124 )); then
  fail restore_timeout
elif (( rc != 0 )); then
  # Omit raw pg_restore stderr because COPY errors can quote row data.
  fail "restore_failed_exit_$rc"
fi

{
  printf "SET statement_timeout = '%ss';\n" "$STEP_TIMEOUT_SECONDS"
  printf 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n'
  cat -- "$SNAPSHOT_SQL"
  printf '\nROLLBACK;\n'
} >"$plain_dir/snapshot-query.sql" || fail count_query_prepare

rc=0
run_interruptible timeout --signal=TERM --kill-after=10s "${STEP_TIMEOUT_SECONDS}s" \
  sudo -n docker exec -i "$container" \
  psql -X -q -A -t -v ON_ERROR_STOP=1 -U postgres -d rehearsal \
  <"$plain_dir/snapshot-query.sql" >"$plain_dir/actual.out" 2>"$plain_dir/count.err" || rc=$?
if (( rc == 124 )); then
  fail count_timeout
elif (( rc != 0 )); then
  fail count_restored
fi

compare_rc=0
compare_summary="$(compare_snapshot_with_manifest "$plain_dir/manifest.json" "$plain_dir/actual.out")" || compare_rc=$?
if (( compare_rc == 0 )); then
  log_line "rehearsal $DB tier=$TIER result=ok object=$selected_object restore_point=$selected_restore_point loss_window_seconds=$loss_window_seconds $compare_summary seconds=$((SECONDS - started))"
  exit 0
elif (( compare_rc == 10 )); then
  log_line "rehearsal $DB tier=$TIER result=mismatch object=$selected_object restore_point=$selected_restore_point loss_window_seconds=$loss_window_seconds $compare_summary seconds=$((SECONDS - started))"
  exit 1
else
  fail "${compare_summary:-count_compare_failed}"
fi
