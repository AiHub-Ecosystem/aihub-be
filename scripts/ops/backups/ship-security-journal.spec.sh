#!/usr/bin/env bash
# Exercises upload ordering, per-database isolation, privacy, locking, fencing,
# config validation, and SQL pruning boundaries for the Security journal job.
set -euo pipefail
repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
script="$repository_root/scripts/ops/backups/ship-security-journal.sh"
test_root="$(mktemp -d)"
trap '[[ -n "${KEEP:-}" ]] || rm -rf -- "$test_root"' EXIT
trap 'printf "Security journal shipper spec failed at line %s\n" "$LINENO" >&2' ERR
bin="$test_root/bin"; home="$test_root/home"; mkdir -p "$bin" "$home"
config="$home/.aihub-backup.env"
printf "R2_ACCOUNT_ID=test\nR2_ACCESS_KEY_ID=credential\nR2_SECRET_ACCESS_KEY=secret\nR2_BUCKET=bucket\nAGE_RECIPIENT=age1test\nAIHUB_POSTGRES_CONTAINER=test-db\n" >"$config"
chmod 600 "$config"
id1=sj_01J00000000000000000000001
id2=sj_01J00000000000000000000002
cat >"$bin/sudo" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == -n ]] && shift
exec "$@"
STUB
cat >"$bin/flock" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_FLOCK_CALLS"
if [[ "${FAKE_LOCK_BUSY:-}" == 1 && " $* " == *' -n '* ]]; then exit 1; fi
if [[ "${FAKE_FLUSH_LOCK_WAIT:-}" == 1 && " $* " == *' -w '* ]]; then
  : >"$FAKE_FLUSH_LOCK_WAITED"
fi
exit 0
STUB
cat >"$bin/stat" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == -c && "$2" == %a ]] || exit 2
printf '%s\n' "${FAKE_CONFIG_MODE:-600}"
STUB
cat >"$bin/age" <<'STUB'
#!/usr/bin/env bash
recipients=()
while [[ "$1" != -o ]]; do
  if [[ "$1" == -r ]]; then recipients+=("$2"); shift 2; else shift; fi
done
shift
[[ -z "${FAKE_AGE_CALLS:-}" ]] || printf '%s\n' "${recipients[*]}" >>"$FAKE_AGE_CALLS"
if awk '/PLAIN_ROW_SENTINEL/ { found = 1 } END { exit !found }'; then
  : >"$FAKE_AGE_SAW_PLAINTEXT"
fi
printf 'encrypted\n' >"$1"
[[ "${FAKE_AGE_FAIL:-}" != 1 ]] || exit 7
STUB
cat >"$bin/docker" <<'STUB'
#!/usr/bin/env bash
if [[ "$1" == run ]]; then
  printf '%s\n' "$*" >>"$FAKE_RCLONE_CALLS"
  mount=
  for arg in "$@"; do [[ "$arg" == *:/data:ro ]] && mount=${arg%%:/data:ro}; done
  printf '%s\n' "$mount" >"$FAKE_TMP_PATH"
  if find "$mount" -maxdepth 1 -type f -name '*.jsonl' | grep -q .; then
    : >"$FAKE_PLAINTEXT_TEMP_FAILURE"
    exit 81
  fi
  ! grep -q PLAIN_ROW_SENTINEL "$mount"/* || exit 82
  : >"$FAKE_UPLOAD_TEMP_OK"
  [[ -z "${FAKE_UPLOAD_SLEEP:-}" ]] || sleep "$FAKE_UPLOAD_SLEEP"
  [[ "${FAKE_UPLOAD_FAIL:-}" != 1 ]]
  exit $?
fi
[[ "$1" == exec ]] || exit 90
shift; [[ "$1" == -i ]] && shift
container=$1; shift
cmd=$3; shift 4
db=$1; shift
sql=$(cat)
printf '%s %s\n' "$db" "$sql" >>"$FAKE_SQL_CALLS"
if [[ "$sql" == *"LIMIT :'batch_size'::int"* ]]; then
  [[ "${FAKE_DATABASE_FAIL:-}" != "$db" ]] || exit 9
  index_file="$FAKE_STATE/$db.select"
  index=0; [[ ! -f "$index_file" ]] || index=$(<"$index_file")
  index=$((index + 1)); printf '%s' "$index" >"$index_file"
  IFS='|' read -ra batches <<<"${FAKE_BATCHES:-}"
  response=${batches[$((index - 1))]:-}
  [[ -z "$response" ]] || printf '%s\n' "$response" | tr ',' '\n'
elif [[ "$sql" == *"'state', state"* ]]; then
  if [[ "${FAKE_PAYLOAD_FAIL_DB:-}" == "$db" || "${FAKE_PAYLOAD_FAIL_DB:-}" == all ]]; then
    printf '{"partial":"PLAIN_ROW_SENTINEL"}\n'
    exit 9
  fi
  ids_arg=${*: -1}; ids_arg=${ids_arg#*=}
  IFS=, read -ra ids <<<"$ids_arg"
  [[ "${FAKE_PAYLOAD_SHORT:-}" != 1 ]] || ids=("${ids[0]}")
  for id in "${ids[@]}"; do printf '{"id":"%s","state":"PLAIN_ROW_SENTINEL"}\n' "$id"; done
elif [[ "$sql" == *'UPDATE security_journal'* ]]; then
  ids_arg=${*: -1}; ids_arg=${ids_arg#*=}
  printf 'mark %s ids=%s\n' "$db" "$ids_arg" >>"$FAKE_MARK_CALLS"
  [[ "${FAKE_MARK_FAIL:-}" != 1 ]]
elif [[ "$sql" == *'DELETE FROM security_journal'* ]]; then
  printf 'prune %s\n' "$db" >>"$FAKE_PRUNE_CALLS"
elif [[ "$sql" == *'extract(epoch FROM min(recorded_at))'* ]]; then
  [[ "${FAKE_OLDEST_FAIL:-}" != "$db" ]] || exit 8
  printf '%s\n' "${FAKE_OLDEST:-}"
fi
STUB
chmod 755 "$bin"/*
age="$bin/age"
reset() {
  rm -f "$FAKE_STATE"/* "$FAKE_RCLONE_CALLS" "$FAKE_SQL_CALLS" "$FAKE_MARK_CALLS" "$FAKE_PRUNE_CALLS" "$FAKE_LOG" "$FAKE_AGE_SAW_PLAINTEXT" "$FAKE_AGE_CALLS" "$FAKE_FLOCK_CALLS" "$FAKE_FLUSH_LOCK_WAITED" "$FAKE_TMP_PATH" "$FAKE_UPLOAD_TEMP_OK" "$FAKE_PLAINTEXT_TEMP_FAILURE" 2>/dev/null || true
  mkdir -p "$FAKE_STATE"
  : >"$FAKE_RCLONE_CALLS"; : >"$FAKE_SQL_CALLS"; : >"$FAKE_MARK_CALLS"; : >"$FAKE_PRUNE_CALLS"; : >"$FAKE_LOG"; : >"$FAKE_AGE_CALLS"
}
run() {
  PATH="$bin:$PATH" HOME="$home" TMPDIR="$test_root" AIHUB_BACKUP_CONFIG="$config" \
    AIHUB_BACKUP_AGE_BIN="$age" AIHUB_SECURITY_JOURNAL_LOG="$FAKE_LOG" \
    AIHUB_SECURITY_JOURNAL_LOCK="$test_root/job.lock" \
    AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics" APP_DIR="$repository_root" \
    FAKE_STATE="$FAKE_STATE" FAKE_RCLONE_CALLS="$FAKE_RCLONE_CALLS" \
    FAKE_SQL_CALLS="$FAKE_SQL_CALLS" FAKE_MARK_CALLS="$FAKE_MARK_CALLS" \
    FAKE_PRUNE_CALLS="$FAKE_PRUNE_CALLS" \
    FAKE_FLOCK_CALLS="$FAKE_FLOCK_CALLS" FAKE_FLUSH_LOCK_WAITED="$FAKE_FLUSH_LOCK_WAITED" \
    FAKE_TMP_PATH="$FAKE_TMP_PATH" FAKE_UPLOAD_TEMP_OK="$FAKE_UPLOAD_TEMP_OK" \
    FAKE_PLAINTEXT_TEMP_FAILURE="$FAKE_PLAINTEXT_TEMP_FAILURE" \
    FAKE_AGE_SAW_PLAINTEXT="$FAKE_AGE_SAW_PLAINTEXT" FAKE_AGE_CALLS="$FAKE_AGE_CALLS" "$@"
}
FAKE_STATE="$test_root/state"; FAKE_RCLONE_CALLS="$test_root/rclone.calls"
FAKE_SQL_CALLS="$test_root/sql.calls"; FAKE_MARK_CALLS="$test_root/mark.calls"
FAKE_PRUNE_CALLS="$test_root/prune.calls"; FAKE_LOG="$test_root/job.log"
FAKE_FLOCK_CALLS="$test_root/flock.calls"; FAKE_FLUSH_LOCK_WAITED="$test_root/flush-lock-waited"
FAKE_TMP_PATH="$test_root/tmp-path"; FAKE_UPLOAD_TEMP_OK="$test_root/upload-temp-ok"
FAKE_PLAINTEXT_TEMP_FAILURE="$test_root/plaintext-temp-failure"
FAKE_AGE_SAW_PLAINTEXT="$test_root/age-saw-plaintext"
FAKE_AGE_CALLS="$test_root/age.calls"

reset
run env FAKE_BATCHES= bash "$script" >/dev/null
[[ ! -s "$FAKE_RCLONE_CALLS" ]] || { echo 'empty journal uploaded an object' >&2; exit 1; }

reset
run env FAKE_BATCHES="$id1,$id2" bash "$script" >/dev/null 2>&1 || true
[[ "$(wc -l <"$FAKE_RCLONE_CALLS")" == 2 ]] || { echo 'one batch must upload once per database' >&2; exit 1; }
[[ ! -f "$FAKE_PLAINTEXT_TEMP_FAILURE" ]] || { echo 'plaintext file existed in temp directory at upload' >&2; exit 1; }
grep -Eq 'journal/aihub/20[0-9]{6}T[0-9]{6}Z-[0-9a-f]{16}\.jsonl\.age' "$FAKE_RCLONE_CALLS" || { echo 'object name is not a timestamp plus random suffix' >&2; exit 1; }
[[ "$(wc -l <"$FAKE_MARK_CALLS")" == 2 ]] || { echo 'upload did not precede one mark per database' >&2; exit 1; }
grep -Fxq "mark aihub ids=$id1,$id2" "$FAKE_MARK_CALLS" || { echo 'mark ids differ from uploaded object ids' >&2; exit 1; }
grep -Fxq "mark aihub_sandbox ids=$id1,$id2" "$FAKE_MARK_CALLS" || { echo 'sandbox mark ids differ from uploaded object ids' >&2; exit 1; }
[[ -f "$FAKE_AGE_SAW_PLAINTEXT" ]] || { echo 'plaintext did not pipe to age' >&2; exit 1; }
[[ -f "$FAKE_UPLOAD_TEMP_OK" ]] || { echo 'upload temp privacy check did not run' >&2; exit 1; }
[[ -f "$test_root/metrics/security-journal-success.prom" ]] || { echo 'success metrics missing' >&2; exit 1; }
for file in "$FAKE_LOG" "$FAKE_RCLONE_CALLS" "$FAKE_SQL_CALLS" "$FAKE_MARK_CALLS"; do
  ! grep -q PLAIN_ROW_SENTINEL "$file" || { echo 'journal plaintext reached a log or command record' >&2; exit 1; }
done

reset
run env FAKE_BATCHES="$id1|$id2" bash "$script" >/dev/null
[[ "$(wc -l <"$FAKE_RCLONE_CALLS")" == 4 ]] || { echo 'multiple batches were not drained' >&2; exit 1; }

reset
if run env FAKE_BATCHES="$id1" FAKE_DATABASE_FAIL=aihub bash "$script" >/dev/null 2>&1; then echo 'database failure returned success' >&2; exit 1; fi
grep -q 'journal/aihub_sandbox/' "$FAKE_RCLONE_CALLS" || { echo 'sandbox stopped after production failure' >&2; exit 1; }

reset
if run env FAKE_BATCHES="$id1,$id2" FAKE_PAYLOAD_FAIL_DB=all bash "$script" >/dev/null 2>&1; then echo 'mid-payload failure succeeded' >&2; exit 1; fi
[[ ! -s "$FAKE_RCLONE_CALLS" && ! -s "$FAKE_MARK_CALLS" ]] || { echo 'mid-payload failure uploaded or marked rows' >&2; exit 1; }

reset
if run env FAKE_BATCHES="$id1,$id2" FAKE_PAYLOAD_SHORT=1 bash "$script" >/dev/null 2>&1; then echo 'short payload succeeded' >&2; exit 1; fi
[[ ! -s "$FAKE_RCLONE_CALLS" && ! -s "$FAKE_MARK_CALLS" ]] || { echo 'short payload uploaded or marked rows' >&2; exit 1; }

reset
if run env FAKE_BATCHES="sj_bad'--" bash "$script" >/dev/null 2>&1; then echo 'malformed selected id succeeded' >&2; exit 1; fi
[[ ! -s "$FAKE_RCLONE_CALLS" && ! -s "$FAKE_MARK_CALLS" ]] || { echo 'malformed selected id uploaded or marked rows' >&2; exit 1; }

reset
rm -f "$test_root/metrics/security-journal-failure.prom"
if run env AIHUB_SECURITY_JOURNAL_FLUSH_DEADLINE_SECONDS=0 \
  FAKE_BATCHES="$id1|$id2|$id1" bash "$script" flush >/dev/null 2>&1; then
  echo 'expired flush deadline succeeded with rows remaining' >&2; exit 1
fi
[[ ! -s "$FAKE_RCLONE_CALLS" ]] || { echo 'expired flush uploaded another batch' >&2; exit 1; }
grep -q 'step=deadline error=rows_remain' "$FAKE_LOG" || { echo 'expired flush reason was not logged' >&2; exit 1; }
[[ -f "$test_root/metrics/security-journal-failure.prom" ]] || { echo 'expired flush failure metric missing' >&2; exit 1; }
reset
run env AIHUB_SECURITY_JOURNAL_FLUSH_DEADLINE_SECONDS=0 FAKE_BATCHES= bash "$script" flush >/dev/null
[[ ! -s "$FAKE_RCLONE_CALLS" ]] || { echo 'empty expired flush uploaded an object' >&2; exit 1; }
reset
run env AIHUB_SECURITY_JOURNAL_FLUSH_DEADLINE_SECONDS=0 FAKE_BATCHES="$id1" bash "$script" >/dev/null
[[ "$(wc -l <"$FAKE_RCLONE_CALLS")" == 2 ]] || { echo 'scheduled run applied the flush deadline' >&2; exit 1; }

reset
if run env FAKE_BATCHES="$id1" FAKE_AGE_FAIL=1 bash "$script" >/dev/null 2>&1; then echo 'failed age succeeded' >&2; exit 1; fi
[[ ! -s "$FAKE_RCLONE_CALLS" && ! -s "$FAKE_MARK_CALLS" ]] || { echo 'age failure uploaded or marked rows' >&2; exit 1; }

reset
if run env FAKE_BATCHES="$id1" FAKE_UPLOAD_FAIL=1 bash "$script" >/dev/null 2>&1; then echo 'failed upload succeeded' >&2; exit 1; fi
[[ ! -s "$FAKE_MARK_CALLS" ]] || { echo 'failed upload marked rows shipped' >&2; exit 1; }

reset
if run env FAKE_BATCHES="$id1" FAKE_MARK_FAIL=1 bash "$script" >/dev/null 2>&1; then echo 'failed update succeeded' >&2; exit 1; fi
rm -f "$FAKE_STATE"/*
run env FAKE_BATCHES="$id1" bash "$script" >/dev/null
[[ "$(wc -l <"$FAKE_RCLONE_CALLS")" == 4 ]] || { echo 'unmarked upload was not safely retried' >&2; exit 1; }

reset
run env FAKE_LOCK_BUSY=1 bash "$script" >/dev/null
[[ ! -s "$FAKE_SQL_CALLS" ]] || { echo 'held lock still queried Postgres' >&2; exit 1; }

reset
fence="$test_root/fence"; : >"$fence"
if run env AIHUB_RESTORE_FENCE_MARKER="$fence" FAKE_BATCHES="$id1" bash "$script" >/dev/null 2>&1; then echo 'scheduled shipper ignored restore fence' >&2; exit 1; fi
run env AIHUB_RESTORE_FENCE_MARKER="$fence" FAKE_BATCHES="$id1" bash "$script" flush >/dev/null
reset
if ! run env FAKE_LOCK_BUSY=1 FAKE_FLUSH_LOCK_WAIT=1 FAKE_BATCHES= bash "$script" flush >/dev/null; then echo 'flush did not wait for its lock' >&2; exit 1; fi
[[ -f "$FAKE_FLUSH_LOCK_WAITED" ]] || { echo 'flush skipped instead of waiting for its lock' >&2; exit 1; }
rm -f "$fence"

reset
run env FAKE_OLDEST=123 FAKE_BATCHES= bash "$script" >/dev/null
metric="$test_root/metrics/security-journal-oldest-aihub.prom"
grep -Fxq 'aihub_security_journal_oldest_unshipped_timestamp_seconds{database="aihub"} 123' "$metric" || { echo 'oldest unshipped metric was not written' >&2; exit 1; }
run env FAKE_OLDEST= FAKE_BATCHES= bash "$script" >/dev/null
[[ ! -s "$metric" ]] || { echo 'empty query did not clear oldest metric' >&2; exit 1; }
run env FAKE_OLDEST=123 FAKE_BATCHES= bash "$script" >/dev/null
cp "$metric" "$test_root/metric.before"
if run env FAKE_OLDEST_FAIL=aihub FAKE_BATCHES= bash "$script" >/dev/null 2>&1; then echo 'oldest query failure returned success' >&2; exit 1; fi
cmp -s "$metric" "$test_root/metric.before" || { echo 'failed query changed oldest metric' >&2; exit 1; }

reset
(
  export PATH="$bin:$PATH" HOME="$home" AIHUB_BACKUP_CONFIG="$config"
  export TMPDIR="$test_root"
  export AIHUB_BACKUP_AGE_BIN="$age" AIHUB_SECURITY_JOURNAL_LOG="$FAKE_LOG"
  export AIHUB_SECURITY_JOURNAL_LOCK="$test_root/job.lock" AIHUB_HOST_JOB_METRICS_DIR="$test_root/metrics"
  export APP_DIR="$repository_root" FAKE_STATE FAKE_RCLONE_CALLS FAKE_SQL_CALLS FAKE_MARK_CALLS
  export FAKE_PRUNE_CALLS FAKE_AGE_SAW_PLAINTEXT FAKE_FLOCK_CALLS FAKE_FLUSH_LOCK_WAITED
  export FAKE_TMP_PATH FAKE_UPLOAD_TEMP_OK FAKE_PLAINTEXT_TEMP_FAILURE FAKE_BATCHES="$id1" FAKE_UPLOAD_SLEEP=2
  exec bash "$script"
) >/dev/null 2>&1 &
shipper_pid=$!
for _ in {1..100}; do [[ -f "$FAKE_TMP_PATH" && -f "$FAKE_UPLOAD_TEMP_OK" ]] && break; sleep 0.05; done
[[ -f "$FAKE_TMP_PATH" && -f "$FAKE_UPLOAD_TEMP_OK" ]] || { echo 'shipper did not reach upload for TERM cleanup test' >&2; exit 1; }
shipper_tmp=$(<"$FAKE_TMP_PATH")
kill -TERM "$shipper_pid"
set +e
wait "$shipper_pid" || true
set -e
[[ ! -e "$shipper_tmp" ]] || { echo "TERM left the secret temp directory behind: $shipper_tmp" >&2; exit 1; }

if run env FAKE_CONFIG_MODE=644 FAKE_BATCHES= bash "$script" >/dev/null 2>&1; then echo 'unsafe config mode accepted' >&2; exit 1; fi
mv "$config" "$config.away"
if run env FAKE_BATCHES= bash "$script" >/dev/null 2>&1; then echo 'missing config accepted' >&2; exit 1; fi
mv "$config.away" "$config"

# Multiple recipients (#2454, ADR-0286):
# - Two recipients are both passed to age. Fails if ship-security-journal.sh
#   passes -r "$AGE_RECIPIENT" instead of "${age_recipient_args[@]}".
printf 'R2_ACCOUNT_ID=test\nR2_ACCESS_KEY_ID=credential\nR2_SECRET_ACCESS_KEY=secret\nR2_BUCKET=bucket\nAGE_RECIPIENT="age1first age1second"\nAIHUB_POSTGRES_CONTAINER=test-db\n' >"$config"
chmod 600 "$config"
reset
run env FAKE_BATCHES="$id1" bash "$script" >/dev/null
[[ "$(wc -l <"$FAKE_AGE_CALLS")" == 2 ]] || { echo 'expected one age call per database' >&2; exit 1; }
grep -Fxq 'age1first age1second' "$FAKE_AGE_CALLS" || { echo 'age did not receive both recipients' >&2; exit 1; }

# - Invalid second recipient fails before any SQL query or upload. Fails if
#   parse_age_recipients checks only the prefix of AGE_RECIPIENT.
printf 'R2_ACCOUNT_ID=test\nR2_ACCESS_KEY_ID=credential\nR2_SECRET_ACCESS_KEY=secret\nR2_BUCKET=bucket\nAGE_RECIPIENT="age1first invalid-second"\nAIHUB_POSTGRES_CONTAINER=test-db\n' >"$config"
chmod 600 "$config"
reset
if run env FAKE_BATCHES="$id1" bash "$script" >/dev/null 2>&1; then echo 'invalid second recipient accepted' >&2; exit 1; fi
[[ ! -s "$FAKE_SQL_CALLS" && ! -s "$FAKE_RCLONE_CALLS" && ! -s "$FAKE_MARK_CALLS" ]] || { echo 'invalid second recipient ran SQL or uploaded' >&2; exit 1; }

# - Duplicate recipient fails before any SQL query or upload. Fails if
#   parse_age_recipients drops duplicate detection.
printf 'R2_ACCOUNT_ID=test\nR2_ACCESS_KEY_ID=credential\nR2_SECRET_ACCESS_KEY=secret\nR2_BUCKET=bucket\nAGE_RECIPIENT="age1first age1first"\nAIHUB_POSTGRES_CONTAINER=test-db\n' >"$config"
chmod 600 "$config"
reset
if run env FAKE_BATCHES="$id1" bash "$script" >/dev/null 2>&1; then echo 'duplicate recipient accepted' >&2; exit 1; fi
[[ ! -s "$FAKE_SQL_CALLS" && ! -s "$FAKE_RCLONE_CALLS" && ! -s "$FAKE_MARK_CALLS" ]] || { echo 'duplicate recipient ran SQL or uploaded' >&2; exit 1; }

printf 'Security journal shipper spec passed: batching, upload/mark order, isolation, lock, fence, privacy, config, multi-recipient, pruning\n'
