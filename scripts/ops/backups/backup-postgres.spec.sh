#!/usr/bin/env bash
# Exercises scripts/ops/backups/backup-postgres.sh with stubbed sudo, docker,
# age, flock and rclone: the dump/manifest pair, same-snapshot evidence, empty
# tables, migration history, publication order, matching digest and size,
# partial publication, sidecar-safe selection, shrink boundaries, baseline
# bootstrap and corruption, override consumption, independent cadences,
# missing-period detection, repair and acknowledgement, catch-up, prefixes,
# per-database failure isolation, configuration, job metrics, container
# selection and the restore fence (#2451, ADR-0276).
set -euo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
script="$repository_root/scripts/ops/backups/backup-postgres.sh"
test_root="$(mktemp -d)"
trap '[[ -n "${KEEP:-}" ]] || rm -rf -- "$test_root"' EXIT

bin_dir="$test_root/bin"
# The timeout stub delegates to the real timeout; PATH puts the stub first.
real_timeout="$(command -v timeout)"
real_mv="$(command -v mv)"
home_dir="$test_root/home"
state_dir="$home_dir/.aihub-backup-state"
mkdir -p "$bin_dir" "$home_dir"

assert_contains() {
  grep -Fq -- "$2" "$1" || { printf 'expected %s to contain: %s\n' "$1" "$2" >&2; cat "$1" >&2; exit 1; }
}
assert_not_contains() {
  if grep -Fq -- "$2" "$1"; then printf 'expected %s not to contain: %s\n' "$1" "$2" >&2; exit 1; fi
}
assert_eq() {
  [[ "$1" == "$2" ]] || { printf 'expected %s, got %s (%s)\n' "$2" "$1" "${3:-}" >&2; exit 1; }
}
fail_test() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }

cat >"$bin_dir/sudo" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == -n ]] && shift
exec "$@"
STUB
cat >"$bin_dir/flock" <<'STUB'
#!/usr/bin/env bash
[[ "${FAKE_FLOCK_BUSY:-false}" == true ]] && exit 1
# Waiting for the lock gives a concurrent cron run time to succeed.
if [[ "${FAKE_FLOCK_AFTER_WAIT:-}" == recheck && " $* " == *" -w "* ]]; then
  fresh_epoch=$(date -u -d "${AIHUB_BACKUP_NOW:-now}" +%s)
  for state in "$HOME/.aihub-backup-state/cadence"/*-hourly.state; do
    sed -i \
      -e "s/^last_success_at=.*/last_success_at=$fresh_epoch/" \
      -e "s/^covered_restore_point=.*/covered_restore_point=$fresh_epoch/" \
      "$state"
  done
fi
exit 0
STUB
# docker exec -i <c> sh -c '...psql...' sh <db> <app>
#   -> the snapshot session: reads SQL from stdin and answers like psql -A -t.
# docker exec <c> sh -c '...pg_dump...' sh <db> <app> <snapshot>
#   -> the dump; it must import the snapshot the session exported.
# docker run --rm --env-file <f> -v <dir>:/data:ro <image> <rclone args>
#   -> a local fake bucket under $FAKE_BUCKET.
cat >"$bin_dir/docker" <<'STUB'
#!/usr/bin/env bash
if [[ "$1" == exec ]]; then
  shift
  if [[ "${1:-}" == -i ]]; then interactive=true; shift; else interactive=false; fi
  container=$1; shift
  [[ "$1" == sh && "$2" == -c ]] || exit 10
  command_text=$3; shift 3
  shift # the arg0 after sh -c
  if [[ "$command_text" == *psql* ]]; then
    db=$1; app_name=$2
    printf '%s %s %s\n' "$container" "$db" "$app_name" >>"$FAKE_SESSION_CALLS"
    # The session spends part of the shared 900 s deadline before the dump.
    [[ -z "${FAKE_SNAPSHOT_SECONDS:-}" ]] || sleep "$FAKE_SNAPSHOT_SECONDS"
    while IFS= read -r line; do
      # The SQL file arrives as one line per statement, but a statement may
      # span lines: scan each line for every marker in protocol order.
      [[ "$line" == --* ]] && continue
      if [[ "$line" == *pg_export_snapshot* ]]; then
        printf '%s-%s-%s\n' 00000003 0000001B 1
      fi
      if [[ "$line" == *'__COUNTS_DONE__'* ]]; then
        printf '{"schema":"public","table":"empty_table","rows":0}\n'
        printf '{"schema":"public","table":"users","rows":3}\n'
        printf '__COUNTS_DONE__\n'
      fi
      if [[ "$line" == *'__READY__'* ]]; then
        if [[ "$db" == ielts_speaking_db ]]; then
          printf '{"filename":"0009_privacy_erasure","applied_at":null,"source":"alembic_version","observed_at":"2026-10-01T02:03:04Z"}\n'
        elif [[ "${FAKE_MIGRATIONS_EMPTY:-false}" != true ]]; then
          printf '{"filename":"0100_users.sql","applied_at":"2026-10-01T02:03:04Z"}\n'
        fi
        printf '__READY__\n'
      fi
      if [[ "$line" == COMMIT* || "$line" == ROLLBACK* ]]; then
        [[ "$line" == ROLLBACK* ]] && printf 'rollback\n' >>"$FAKE_SESSION_CALLS"
        exit 0
      fi
    done
    exit 0
  fi
  db=$1; app_name=$2; snapshot=$3
  printf '%s %s %s %s\n' "$container" "$db" "$app_name" "$snapshot" >>"$FAKE_DUMP_CALLS"
  # The first database's dump takes time, so a later database must stamp its
  # own Restore point rather than reuse the run start.
  if [[ -n "${FAKE_SNAPSHOT_ADVANCE_SECONDS:-}" && "$db" == aihub ]]; then
    if [[ -n "${FAKE_DATE_OFFSET_FILE:-}" ]]; then
      printf '%s\n' "$FAKE_SNAPSHOT_ADVANCE_SECONDS" >"$FAKE_DATE_OFFSET_FILE"
    else
      sleep "$FAKE_SNAPSHOT_ADVANCE_SECONDS"
    fi
  fi
  [[ "$snapshot" == 00000003-0000001B-1 ]] || { echo 'pg_dump did not import the exported snapshot' >&2; exit 11; }
  [[ "$db" == "${FAKE_DUMP_FAIL:-none}" ]] && { echo "pg_dump: database \"$db\" is broken" >&2; exit 1; }
  printf 'PGDMP fake dump of %s\n' "$db"
  if [[ -n "${FAKE_DUMP_SIZE:-}" && "$db" == "${FAKE_DUMP_SIZE_DB:-aihub}" ]]; then
    header="PGDMP fake dump of $db"$'\n'
    pad=$((${FAKE_DUMP_SIZE} - ${#header}))
    (( pad >= 0 )) || { echo 'FAKE_DUMP_SIZE below the header' >&2; exit 12; }
    (( pad == 0 )) || head -c "$pad" /dev/zero
  fi
  exit 0
fi
if [[ "$1" == run ]]; then
  env_file= mount=
  shift
  while [[ "${1:-}" == -* ]]; do
    case "$1" in
      --env-file) env_file=$2; shift 2 ;;
      -v) mount=${2%%:/data:ro}; shift 2 ;;
      --rm) shift ;;
      *) shift ;;
    esac
  done
  shift # the rclone image
  grep -q '^RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=' "$env_file" || exit 3
  remote_path() { printf '%s' "${1#r2:aihub-backups/}"; }
  case "$1" in
    lsf)
      [[ "$2" == --files-only ]] && shift
      dir="$(remote_path "$2")"; dir=${dir%/}
      [[ -d "$FAKE_BUCKET/$dir" ]] || exit 0
      (cd "$FAKE_BUCKET/$dir" && ls -1)
      ;;
    size)
      [[ "$2" == --json ]] && shift
      object="$FAKE_BUCKET/$(remote_path "$2")"
      [[ -f "$object" ]] || { echo 'object not found' >&2; exit 3; }
      printf '{"count":1,"bytes":%s}\n' "$(stat -c %s "$object")"
      ;;
    hashsum)
      # The R2/S3 backend exposes only MD5 natively, so rclone returns no
      # SHA-256 without --download; refuse like the real backend would.
      [[ "${2:-}" == sha256 && "${4:-}" == --download ]] || {
        echo 'hash type not supported without --download' >&2
        exit 6
      }
      object="$FAKE_BUCKET/$(remote_path "$3")"
      [[ -f "$object" ]] || { echo 'object not found' >&2; exit 3; }
      # A stored object never changes, so hash a copy: the script appends to
      # its log during the run, and the fake bucket may hold that log.
      snapshot="$(mktemp)"
      cp -- "$object" "$snapshot"
      sha256sum "$snapshot" | cut -d' ' -f1
      rm -f -- "$snapshot"
      ;;
    copyto)
      source=$2; destination=$3
      [[ -z "${FAKE_UPLOAD_FAIL:-}" || "$destination" != *"$FAKE_UPLOAD_FAIL"* ]] ||
        { echo 'upload failed' >&2; exit 5; }
      if [[ "$source" == /data/* ]]; then
        local_file="$mount/${source#/data/}"
        [[ -s "$local_file" ]] || exit 4
        mkdir -p -- "$FAKE_BUCKET/$(dirname -- "$(remote_path "$destination")")"
        cp -- "$local_file" "$FAKE_BUCKET/$(remote_path "$destination")"
      else
        source_file="$FAKE_BUCKET/$(remote_path "$source")"
        [[ -f "$source_file" ]] || { echo 'source object not found' >&2; exit 3; }
        mkdir -p -- "$FAKE_BUCKET/$(dirname -- "$(remote_path "$destination")")"
        cp -- "$source_file" "$FAKE_BUCKET/$(remote_path "$destination")"
      fi
      printf '%s -> %s\n' "$source" "$destination" >>"$FAKE_RCLONE_CALLS"
      ;;
    *) exit 9 ;;
  esac
  exit 0
fi
exit 9
STUB
# age -r <recipient> -o <file> [<input>]: keeps the plaintext it encrypted so
# the spec can inspect the manifest without decrypting it.
cat >"$bin_dir/age" <<'STUB'
#!/usr/bin/env bash
out= input=
recipients=()
while (( $# )); do
  case "$1" in
    -r) recipients+=("$2"); shift ;;
    -o) out=$2; shift ;;
    *) input=$1 ;;
  esac
  shift
done
[[ -z "${FAKE_AGE_CALLS:-}" ]] || printf '%s recipients=%s\n' "$(basename -- "$out")" "${recipients[*]}" >>"$FAKE_AGE_CALLS"
plain="$FAKE_AGE_PLAINTEXT_DIR/$(basename -- "$out").plain"
if [[ -n "$input" ]]; then cat -- "$input"; else cat; fi >"$plain"
{ printf 'age-encrypted:'; cat -- "$plain"; } >"$out"
STUB
# Records the dump timeout so the shared 900 s deadline is observable: the
# snapshot session's elapsed time is published through FAKE_SNAPSHOT_SECONDS.
cat >"$bin_dir/timeout" <<'STUB'
#!/usr/bin/env bash
# Log the duration of each timed command; it follows the two options
# (--signal=TERM --kill-after=10s). The deadline is shared, so a dump's
# duration reflects how long the snapshot session already ran.
duration=
for argument in "$@"; do
  if [[ "$argument" =~ ^[0-9]+s$ ]]; then duration=$argument; break; fi
done
printf '%s\n' "$duration" >>"$FAKE_TIMEOUT_CALLS"
[[ " $* " != *" pg_dump "* ]] || printf '%s\n' "$duration" >>"$FAKE_TIMEOUT_CALLS.dump"
if [[ " $* " == *" pg_dump "* && -n "${FAKE_SNAPSHOT_SECONDS:-}" ]] &&
  (( ${duration%s} >= 900 )); then
  echo "pg_dump got ${duration}, but the snapshot already spent part of the shared deadline" >&2
  exit 1
fi
exec "$REAL_TIMEOUT" "$@"
STUB
cat >"$bin_dir/mv" <<'STUB'
#!/usr/bin/env bash
target=${!#}
if [[ "$target" == "$HOME/.aihub-backup-state/cadence/aihub-daily.state" &&
  -n "${FAKE_CADENCE_MV_FAIL_AT:-}" ]]; then
  count_file="$HOME/.aihub-backup-state/cadence-mv-count"
  count=0
  [[ ! -f "$count_file" ]] || read -r count <"$count_file"
  count=$((count + 1))
  printf '%s\n' "$count" >"$count_file"
  [[ "$count" != "$FAKE_CADENCE_MV_FAIL_AT" ]] || exit 1
fi
[[ "${FAKE_SHRINK_MV_FAIL:-}" != true || "$target" != "$HOME/.aihub-backup-state/shrink/aihub" ]] || exit 1
exec "$REAL_MV" "$@"
STUB
chmod 755 "$bin_dir"/*

config="$home_dir/.aihub-backup.env"
write_config() {
  cat >"$config" <<'CONF'
R2_ACCOUNT_ID=acct123
R2_ACCESS_KEY_ID=AKIDTEST
R2_SECRET_ACCESS_KEY=super-secret-value
R2_BUCKET=aihub-backups
AGE_RECIPIENT=age1testrecipient
CONF
  chmod 600 "$config"
}
write_config

fake_bucket="$test_root/bucket"
plain_dir="$test_root/plaintext"
mkdir -p "$fake_bucket" "$plain_dir"

# run_backup wraps the environment and then runs the given command, so callers
# write the full invocation: run_backup env VAR=... bash "$script" [mode ...].
run_backup() {
  PATH="$bin_dir:$PATH" HOME="$home_dir" \
    AIHUB_BACKUP_AGE_BIN="$bin_dir/age" \
    AIHUB_BACKUP_LOG="$test_root/backup.log" \
    AIHUB_BACKUP_HOST=backup-host \
    FAKE_BUCKET="$fake_bucket" \
    FAKE_AGE_PLAINTEXT_DIR="$plain_dir" \
    FAKE_AGE_CALLS="$test_root/age.calls" \
    FAKE_RCLONE_CALLS="$test_root/rclone.calls" \
    FAKE_SESSION_CALLS="$test_root/session.calls" \
    FAKE_DUMP_CALLS="$test_root/dump.calls" \
    FAKE_TIMEOUT_CALLS="$test_root/timeout.calls" \
    REAL_TIMEOUT="$real_timeout" \
    REAL_MV="$real_mv" \
    "$@"
}
reset_fakes() {
  : >"$test_root/age.calls"
  : >"$test_root/rclone.calls"; : >"$test_root/session.calls"; : >"$test_root/dump.calls"
  : >"$test_root/timeout.calls"
  rm -f -- "$test_root/timeout.calls.dump"
}
metrics="$home_dir/.aihub-host-job-metrics"
seed_baseline() { printf 'baseline=%s\nobject=aihub-20261018T000000Z.dump.age\n' "$1" >"$state_dir/shrink/aihub"; }

# An ordinary hour: a complete pair per database, hourly prefix only.
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-10-18T13:47:00Z bash "$script"
assert_contains "$test_root/backup.log" 'backup aihub exit=0'
assert_contains "$test_root/backup.log" 'backup aihub_sandbox exit=0'
assert_contains "$test_root/backup.log" 'backup ielts_speaking_db exit=0'
assert_contains "$test_root/dump.calls" 'aihub-db aihub aihub-be:production:backup 00000003-0000001B-1'
assert_contains "$test_root/dump.calls" 'aihub-db aihub_sandbox aihub-be:sandbox:backup 00000003-0000001B-1'
assert_contains "$test_root/dump.calls" 'aihub-db ielts_speaking_db aihub-be:speaking:backup 00000003-0000001B-1'
assert_contains "$test_root/backup.log" 'prefixes=hourly object=aihub-20261018T134700Z.dump.age'
assert_contains "$test_root/rclone.calls" '/data/aihub-20261018T134700Z.dump.age -> r2:aihub-backups/hourly/aihub/aihub-20261018T134700Z.dump.age'
assert_contains "$test_root/rclone.calls" '/data/aihub-20261018T134700Z.manifest.age -> r2:aihub-backups/hourly/aihub/aihub-20261018T134700Z.manifest.age'
assert_contains "$test_root/rclone.calls" 'hourly/aihub_sandbox/aihub_sandbox-20261018T134700Z.dump.age'
assert_contains "$test_root/rclone.calls" 'hourly/ielts_speaking_db/ielts_speaking_db-20261018T134700Z.dump.age'
assert_not_contains "$test_root/rclone.calls" 'daily/'
[[ -f "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" ]] || fail_test 'hourly dump not published'
[[ -f "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" ]] || fail_test 'hourly manifest not published'
assert_contains "$metrics/postgres-backup-success.prom" 'aihub_host_job_last_success_timestamp_seconds{task="postgres-backup"} '
assert_contains "$metrics/postgres-backup-success.prom" 'aihub_host_job_max_age_seconds{task="postgres-backup"} 8400'
[[ "$(stat -c %a "$metrics/postgres-backup-success.prom")" == 644 ]] || fail_test 'success metric mode'
[[ ! -e "$metrics/postgres-backup-failure.prom" ]] || fail_test 'unexpected failure metric'
assert_contains "$metrics/postgres-backup-cadence.prom" 'aihub_backup_cadence_missing_periods{cadence="daily",database="aihub"} 0'
assert_contains "$metrics/postgres-backup-cadence.prom" 'aihub_backup_cadence_max_age_seconds{cadence="monthly"} 2764800'
assert_contains "$metrics/postgres-backup-cadence.prom" 'aihub_backup_cadence_activated_timestamp_seconds{cadence="monthly",database="aihub_sandbox"} '

# The manifest describes the pair: version, dump object, Restore point,
# identity, ciphertext size and digest, recipient fingerprint, an empty
# table, and the newest migration.
dump_object="$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age"
dump_size=$(stat -c %s "$dump_object")
dump_digest=$(sha256sum "$dump_object" | cut -d' ' -f1)
manifest_plain="$plain_dir/aihub-20261018T134700Z.manifest.age.plain"
assert_contains "$manifest_plain" '"schema_version": 1'
assert_contains "$manifest_plain" '"dump_object": "aihub-20261018T134700Z.dump.age"'
assert_contains "$manifest_plain" '"restore_point": "2026-10-18T13:47:00Z"'
assert_contains "$manifest_plain" '"database": "aihub"'
assert_contains "$manifest_plain" '"host": "backup-host"'
assert_contains "$manifest_plain" "\"encrypted_size_bytes\": $dump_size"
assert_contains "$manifest_plain" "\"encrypted_sha256\": \"$dump_digest\""
assert_contains "$manifest_plain" '"recipients": ["sha256:'
expected_fingerprint="$(printf '%s' age1testrecipient | sha256sum | cut -c1-16)"
assert_contains "$manifest_plain" "\"recipients\": [\"sha256:$expected_fingerprint\"]"
sandbox_manifest="$plain_dir/aihub_sandbox-20261018T134700Z.manifest.age.plain"
assert_contains "$sandbox_manifest" '"database": "aihub_sandbox"'
assert_contains "$sandbox_manifest" '"host": "backup-host"'
assert_contains "$sandbox_manifest" '"dump_object": "aihub_sandbox-20261018T134700Z.dump.age"'
speaking_manifest="$plain_dir/ielts_speaking_db-20261018T134700Z.manifest.age.plain"
assert_contains "$speaking_manifest" '"database": "ielts_speaking_db"'
assert_contains "$speaking_manifest" '"newest_migration": {"filename":"0009_privacy_erasure","applied_at":null,"source":"alembic_version","observed_at":"2026-10-01T02:03:04Z"}'
assert_contains "$manifest_plain" '{"schema":"public","table":"empty_table","rows":0}'
assert_contains "$manifest_plain" '{"schema":"public","table":"users","rows":3}'
assert_contains "$manifest_plain" '"newest_migration": {"filename":"0100_users.sql","applied_at":"2026-10-01T02:03:04Z"}'
assert_not_contains "$manifest_plain" 'super-secret-value'
# The manifest in the bucket is age ciphertext, not readable metadata.
grep -q '^age-encrypted:' "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" ||
  fail_test 'manifest is not encrypted'
# Publication order: each dump precedes its manifest.
awk '/hourly\/aihub\/aihub-20261018T134700Z\.dump\.age$/ { d = NR }
     /hourly\/aihub\/aihub-20261018T134700Z\.manifest\.age$/ { m = NR }
     END { exit !(d && m && d < m) }' "$test_root/rclone.calls" ||
  fail_test 'manifest published before its dump'

# A repair must refuse a same-sized but different retained dump instead of
# publishing the original pair's manifest beside it (finding 5).
repair_period=2026-10-19
repair_expected=$(date -u -d "${repair_period}T00:00:00Z" +%s)
repair_record="$state_dir/missing/aihub-daily-$repair_period.state"
repair_dump="$fake_bucket/hourly/aihub/aihub-20261019T004700Z.dump.age"
repair_manifest="${repair_dump%.dump.age}.manifest.age"
target_dump="$fake_bucket/daily/aihub/$(basename -- "$repair_dump")"
target_manifest="${target_dump%.dump.age}.manifest.age"
mkdir -p -- "$(dirname -- "$repair_record")" "$(dirname -- "$target_dump")"
printf 'status=missing\nfirst_seen=1\nexpected_at=%s\n' "$repair_expected" >"$repair_record"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" "$repair_dump"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" "$repair_manifest"
repair_size=$(stat -c %s "$repair_dump")
head -c "$repair_size" /dev/zero | tr '\0' x >"$target_dump"
reset_fakes
set +e
run_backup bash "$script" repair aihub daily "$repair_period" >"$test_root/repair.out" 2>&1
code=$?
set -e
assert_eq "$code" 1 'repair must reject a same-sized dump with another digest'
assert_contains "$test_root/backup.log" 'reason=dump_digest_mismatch'
assert_contains "$repair_record" 'status=missing'
[[ ! -e "$target_manifest" ]] || fail_test 'repair published a manifest beside a different dump'
rm -f -- "$repair_record" "$repair_dump" "$repair_manifest" "$target_dump" "$target_manifest"

# Shrink guard: exactly half the previous accepted size is admissible, one
# byte fewer fails before publication. The baseline is seeded explicitly so
# each case sees a known previous size.
mkdir -p "$state_dir/shrink"
seed_baseline 2000
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-10-18T14:47:00Z FAKE_DUMP_SIZE=1000 bash "$script"
assert_contains "$test_root/backup.log" 'backup aihub exit=0'
assert_not_contains "$test_root/backup.log" 'step=shrink_guard'
seed_baseline 2000
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-10-18T15:47:00Z FAKE_DUMP_SIZE=985 bash "$script"
code=$?
set -e
assert_eq "$code" 1 'a dump below half the baseline must fail'
assert_contains "$test_root/backup.log" 'backup aihub failed step=shrink_guard reason=below_half'
assert_not_contains "$test_root/rclone.calls" 'hourly/aihub/aihub-20261018T154700Z.dump.age'
assert_contains "$test_root/backup.log" 'backup aihub_sandbox exit=0'

printf 'AIHUB_BACKUP_SHRINK_OVERRIDE=aihub\n' >>"$config"
chmod 600 "$config"
seed_baseline 2000
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-10-18T15:55:00Z FAKE_DUMP_SIZE=985 bash "$script"
code=$?
set -e
assert_eq "$code" 1 'malformed config override must not admit a shrinking dump'
assert_contains "$test_root/backup.log" 'backup shrink_override invalid; ignoring it'
assert_contains "$test_root/backup.log" 'backup aihub failed step=shrink_guard reason=below_half'
sed -i '/AIHUB_BACKUP_SHRINK_OVERRIDE=aihub$/d' "$config"
chmod 600 "$config"

# A corrupt baseline fails visibly instead of deciding from damaged state.
printf 'baseline=not-a-number\n' >"$state_dir/shrink/aihub"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-10-18T16:47:00Z bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup aihub failed step=shrink_guard reason=baseline_corrupt'
# A valid baseline again, then the durable baseline survives a process restart
# and does not advance when a long-retention publication fails, while the
# hourly outcome still succeeds.
seed_baseline 2000
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-11-01T00:47:00Z FAKE_DUMP_SIZE=1500 FAKE_UPLOAD_FAIL=daily/aihub bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup aihub failed step=publish prefix=daily'
assert_eq "$(sed -n 's/^baseline=//p' "$state_dir/shrink/aihub")" 2000 \
  'baseline advanced without a complete pair'
assert_contains "$metrics/postgres-backup-cadence.prom" 'aihub_backup_cadence_last_failure_timestamp_seconds{cadence="daily",database="aihub"} '
assert_contains "$metrics/postgres-backup-cadence.prom" 'aihub_backup_cadence_last_success_timestamp_seconds{cadence="hourly",database="aihub"} '
# A complete hourly pair does advance it.
seed_baseline 2000
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-10-18T17:47:00Z FAKE_DUMP_SIZE=1500 bash "$script"
assert_eq "$(sed -n 's/^baseline=//p' "$state_dir/shrink/aihub")" 1514 'baseline did not advance'
assert_contains "$state_dir/shrink/aihub" 'object=aihub-20261018T174700Z.dump.age'

# The one-run, database-scoped override is consumed atomically after the lock
# and fence checks, the config keeps its mode, and it is never logged with
# secret values.
seed_baseline 2000
printf 'AIHUB_BACKUP_SHRINK_OVERRIDE=aihub:deliberate_purge\n' >>"$config"
chmod 600 "$config"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-10-18T18:47:00Z FAKE_DUMP_SIZE=985 bash "$script"
assert_contains "$test_root/backup.log" 'shrink_override used database=aihub reason=deliberate_purge'
assert_not_contains "$config" 'AIHUB_BACKUP_SHRINK_OVERRIDE'
# The rewrite keeps every other line and the file in place; the mode is
# enforced by the producer's own 600 check on a real host.
assert_contains "$config" 'R2_ACCESS_KEY_ID=AKIDTEST'
# It is gone: a second shrunken run fails again.
seed_baseline 2000
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-10-18T19:47:00Z FAKE_DUMP_SIZE=985 bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup aihub failed step=shrink_guard reason=below_half'
# A restore-fenced invocation does not consume it.
printf 'AIHUB_BACKUP_SHRINK_OVERRIDE=aihub:purge\n' >>"$config"
chmod 600 "$config"
: >"$test_root/restore-fence"
set +e
run_backup env AIHUB_RESTORE_FENCE_MARKER="$test_root/restore-fence" \
  AIHUB_BACKUP_NOW=2026-10-18T20:47:00Z bash "$script" >"$test_root/fence.out" 2>"$test_root/fence.err"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/fence.err" 'restore fence'
assert_contains "$config" 'AIHUB_BACKUP_SHRINK_OVERRIDE=aihub:purge'
rm "$test_root/restore-fence"
# Another database's override does not admit this one's shrink.
seed_baseline 2000
printf 'AIHUB_BACKUP_SHRINK_OVERRIDE=aihub_sandbox:purge\n' >>"$config"
chmod 600 "$config"
set +e
run_backup env AIHUB_BACKUP_NOW=2026-10-18T20:55:00Z FAKE_DUMP_SIZE=985 bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$config" 'AIHUB_BACKUP_SHRINK_OVERRIDE=aihub_sandbox:purge'
# The override is spent by the run it admits, and only that once.
printf 'AIHUB_BACKUP_SHRINK_OVERRIDE=aihub:purge\n' >"$test_root/override"
sed -i '/AIHUB_BACKUP_SHRINK_OVERRIDE/d' "$config"
cat "$test_root/override" >>"$config"
chmod 600 "$config"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-10-18T21:47:00Z FAKE_DUMP_SIZE=985 bash "$script"
assert_not_contains "$config" 'AIHUB_BACKUP_SHRINK_OVERRIDE'

# First-run bootstrap records itself explicitly when no prior evidence exists.
rm -rf -- "$state_dir/shrink"
mv "$fake_bucket/hourly" "$test_root/hourly.saved"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-10-19T01:47:00Z bash "$script"
assert_contains "$test_root/backup.log" 'shrink_baseline bootstrap bytes='
assert_contains "$test_root/backup.log" 'reason=no_prior_evidence'
rm -rf -- "$fake_bucket/hourly"
mv "$test_root/hourly.saved" "$fake_bucket/hourly"
# The 2026-11-05 pair seeded above was written while hourly was saved away;
# later cases repair from it, so put it back.
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" \
  "$fake_bucket/hourly/aihub/aihub-20261105T004700Z.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
  "$fake_bucket/hourly/aihub/aihub-20261105T004700Z.manifest.age"

# First-run bootstrap from reliable prior evidence applies the same half-size
# check: a shrunken first run fails instead of silently resetting the baseline.
rm -rf -- "$state_dir/shrink"
# The fake rclone reads the bucket from its environment, which run_backup would
# otherwise set only for the backup process.
export FAKE_BUCKET="$fake_bucket"
# Newer than every pair an earlier case left in the bucket, so this is the one
# the bootstrap reads.
prior_object="$fake_bucket/hourly/aihub/aihub-20261215T004700Z.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" "$prior_object"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
  "${prior_object%.dump.age}.manifest.age"
# A fixed prior size, independent of the fake dump's content.
truncate -s 2000 "$prior_object"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-12-15T01:47:00Z FAKE_DUMP_SIZE=985 bash "$script"
code=$?
set -e
assert_eq "$code" 1 'a shrunken first run against prior evidence must fail'
sed -n '/shrink_baseline/p' "$test_root/backup.log" >"$test_root/p4.debug"
assert_contains "$test_root/backup.log" 'backup aihub failed step=shrink_guard reason=below_half previous_bytes='
assert_not_contains "$test_root/rclone.calls" 'hourly/aihub/aihub-20261020T014700Z.dump.age'
rm -f -- "$prior_object" "${prior_object%.dump.age}.manifest.age"
unset FAKE_BUCKET

# A failed daily copy must retain the baseline from the previously accepted
# pair. The next run cannot silently bootstrap from the newer hourly-only pair.
rm -rf -- "$state_dir/shrink"
prior_object="$fake_bucket/hourly/aihub/aihub-20261214T004700Z.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" "$prior_object"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
  "${prior_object%.dump.age}.manifest.age"
truncate -s 2000 "$prior_object"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-12-15T00:47:00Z FAKE_DUMP_SIZE=1000 \
  FAKE_UPLOAD_FAIL=daily/aihub bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$state_dir/shrink/aihub" 'baseline=2000'
assert_contains "$state_dir/shrink/aihub" 'object=aihub-20261214T004700Z.dump.age'
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-12-16T00:47:00Z FAKE_DUMP_SIZE=985 bash "$script"
code=$?
set -e
assert_eq "$code" 1 'a failed daily copy advanced the first-run baseline'
assert_contains "$test_root/backup.log" 'step=shrink_guard reason=below_half previous_bytes=2000 current_bytes='
assert_not_contains "$test_root/rclone.calls" 'hourly/aihub/aihub-20261216T004700Z.dump.age'
rm -f -- "$prior_object" "${prior_object%.dump.age}.manifest.age"
rm -f -- "$fake_bucket/hourly/aihub/aihub-20261215T004700Z".*
rm -rf -- "$state_dir/shrink"

# Independent hourly/daily/monthly outcomes: a failed monthly copy for one
# database fails the run while that database's hourly copy still succeeds.
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-12-01T00:47:00Z FAKE_UPLOAD_FAIL=monthly/aihub_sandbox bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup aihub_sandbox failed step=publish prefix=monthly'
assert_contains "$test_root/backup.log" 'backup aihub exit=0'
assert_contains "$metrics/postgres-backup-cadence.prom" 'aihub_backup_cadence_last_failure_timestamp_seconds{cadence="monthly",database="aihub_sandbox"} '
assert_contains "$metrics/postgres-backup-cadence.prom" 'aihub_backup_cadence_last_success_timestamp_seconds{cadence="hourly",database="aihub_sandbox"} '

# Calendar advancement uses GNU date on the actual month starts: both
# consecutive missed months are found, rather than stopping after November.
missing_dir="$state_dir/missing"
rm -f -- "$missing_dir"/aihub-monthly-*.state
monthly_state="$state_dir/cadence/aihub-monthly.state"
covered_before=$(date -u -d '2026-10-01T00:00:00Z' +%s)
sed -i \
  -e "s/^covered_restore_point=.*/covered_restore_point=$covered_before/" \
  -e "s/^missing_scan_after=.*/missing_scan_after=$covered_before/" \
  -e 's/^missing_scan_through=.*/missing_scan_through=0/' "$monthly_state"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-03T05:00:00Z bash "$script"
assert_contains "$missing_dir/aihub-monthly-2026-11.state" 'status=missing'
assert_contains "$missing_dir/aihub-monthly-2026-12.state" 'status=missing'

# A dump failure before the publish loop is an unresolved daily period
# immediately, even when the next day's run succeeds: later evidence must not
# erase that gap (stories 25, 26, 30).
cp -a "$state_dir" "$test_root/state.before-p1"
seed_baseline 10
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-12-04T00:47:00Z FAKE_DUMP_FAIL=aihub bash "$script"
code=$?
set -e
assert_eq "$code" 1
failed_period_record="$state_dir/missing/aihub-daily-2026-12-04.state"
assert_contains "$failed_period_record" 'status=missing'
cadence_count() { sed -n "s/^aihub_backup_cadence_missing_periods{cadence=\"$1\",database=\"$2\"} //p" "$metrics/postgres-backup-cadence.prom"; }
(( $(cadence_count daily aihub) > 0 )) || fail_test "the failed daily copy is not counted"
count_before=$(cadence_count daily aihub)
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-05T00:47:00Z bash "$script"
assert_contains "$failed_period_record" 'status=missing'
assert_eq "$(cadence_count daily aihub)" "$count_before" 'a later success changed the gap count'
# Keep the state this case produced: the next case measures new gaps against it.

# A day with no 00 UTC invocation is detected on the next hourly run, and a
# later daily success does not clear that missed slot.
missing_dir="$state_dir/missing"
daily_state="$state_dir/cadence/aihub-daily.state"
skipped_slot=$(date -u -d '2026-12-09T00:00:00Z' +%s)
covered_before=$(date -u -d '2026-12-08T00:00:00Z' +%s)
sed -i \
  -e "s/^covered_restore_point=.*/covered_restore_point=$covered_before/" \
  -e "s/^missing_scan_after=.*/missing_scan_after=$covered_before/" \
  -e 's/^missing_scan_through=.*/missing_scan_through=0/' "$daily_state"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-09T01:47:00Z bash "$script"
skipped_record="$missing_dir/aihub-daily-2026-12-09.state"
assert_contains "$skipped_record" 'status=missing'
assert_contains "$skipped_record" "expected_at=$skipped_slot"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-10T00:47:00Z bash "$script"
assert_contains "$skipped_record" 'status=missing'

# Missing periods are recorded once their window passes, persist after a later
# success, and can then be repaired from the original hourly pair or
# acknowledged with a reason. The run moves past the latest covered point, so
# a new window is due even though earlier gaps already exist.
missing_dir="$state_dir/missing"
missing_count() { ls "$missing_dir" 2>/dev/null | grep -c -- "$1-$2-" || true; }
before=$(missing_count aihub daily)
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-20T05:00:00Z bash "$script"
after=$(missing_count aihub daily)
(( after > before )) || fail_test 'a missed daily window was not recorded'
assert_contains "$test_root/backup.log" 'backup aihub cadence=daily missing_period='
# No `| head -n 1`: closing the pipe early fails under pipefail.
record=$(ls "$missing_dir"/aihub-daily-*.state)
record=${record%%$'\n'*}
assert_contains "$record" 'status=missing'
# A newer success does not rewrite the record.
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-03T06:00:00Z bash "$script"
assert_contains "$record" 'status=missing'
# Seed the original hourly pair for that day, then repair.
period=$(basename -- "$record" .state)
period=${period#aihub-daily-}
day_stamp="${period//-/}T004700Z"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" \
  "$fake_bucket/hourly/aihub/aihub-$day_stamp.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
  "$fake_bucket/hourly/aihub/aihub-$day_stamp.manifest.age"
success_before=$(sed -n 's/^last_success_at=//p' "$state_dir/cadence/aihub-daily.state")
covered_before=$(sed -n 's/^covered_restore_point=//p' "$state_dir/cadence/aihub-daily.state")
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-03T07:00:00Z bash "$script" repair aihub daily "$period" \
  >"$test_root/repair.out" 2>&1
assert_contains "$record" 'status=repaired'
repaired_object=$(sed -n 's/^repaired .* from //p' "$test_root/repair.out")
[[ -n "$repaired_object" ]] || fail_test 'repair named no object'
assert_contains "$test_root/rclone.calls" "hourly/aihub/$repaired_object -> r2:aihub-backups/daily/aihub/$repaired_object"
assert_eq "$(sed -n 's/^covered_restore_point=//p' "$state_dir/cadence/aihub-daily.state")" \
  "$covered_before" 'repair moved freshness to the pair Restore point'
[[ "$(sed -n 's/^last_success_at=//p' "$state_dir/cadence/aihub-daily.state")" != "$success_before" ]] ||
  fail_test 'repair did not record the actual operation time'
# A repaired period cannot be repaired again.
set +e
run_backup bash "$script" repair aihub daily "$period" >"$test_root/repair.out" 2>&1
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/repair.out" 'already repaired'

# A repair that published but cannot record its state fails instead of
# printing repaired and exiting 0 (finding 8): both the success time and the
# covered Restore point are checked. The fake mv fails only the requested
# cadence-state replacement, matching state_set's atomic replacement path.
for failure in last_success_at covered_restore_point; do
  target_period=2026-11-09
  [[ "$failure" == last_success_at ]] && target_period=2026-11-08
  target_record="$missing_dir/aihub-daily-$target_period.state"
  expected_at=$(date -u -d "${target_period}T00:00:00Z" +%s)
  printf 'status=missing\nfirst_seen=1\nexpected_at=%s\n' "$expected_at" >"$target_record"
  stamp="${target_period//-/}T004700Z"
  cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" \
    "$fake_bucket/hourly/aihub/aihub-$stamp.dump.age"
  cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
    "$fake_bucket/hourly/aihub/aihub-$stamp.manifest.age"
  state="$state_dir/cadence/aihub-daily.state"
  cp "$state" "$state.saved"
  # A lower covered point makes the covered_restore_point write run.
  sed -i 's/^covered_restore_point=.*/covered_restore_point=1/' "$state"
  fail_at=1
  [[ "$failure" == covered_restore_point ]] && fail_at=2
  rm -f -- "$home_dir/.aihub-backup-state/cadence-mv-count"
  set +e
  run_backup env FAKE_CADENCE_MV_FAIL_AT="$fail_at" \
    bash "$script" repair aihub daily "$target_period" >"$test_root/repair.out" 2>&1
  code=$?
  set -e
  cp "$state.saved" "$state"
  assert_eq "$code" 1 "a repair that cannot record $failure must fail"
  assert_contains "$test_root/repair.out" 'could not record its'
  assert_not_contains "$test_root/repair.out" 'repaired aihub daily'
  assert_contains "$target_record" 'status=missing'
done

# A period is repaired only from its own original Restore point. A nearby time
# or the next period's pair cannot be relabeled as the missing period (story 31).
target_period=2026-11-05
target_record="$missing_dir/aihub-daily-$target_period.state"
expected_at=$(date -u -d "${target_period}T00:47:00Z" +%s)
printf 'status=missing\nfirst_seen=1\nexpected_at=%s\n' "$expected_at" >"$target_record"
# The original 00:47 Restore-point pair is absent; nearby times and the next
# day's pair cannot stand in for it.
rm -f -- "$fake_bucket/hourly/aihub/aihub-20261105T004700Z".*
for neighbour in 20261106T004700Z 20261105T234700Z 20261105T014700Z 20261105T001500Z; do
  cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" \
    "$fake_bucket/hourly/aihub/aihub-$neighbour.dump.age"
  cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
    "$fake_bucket/hourly/aihub/aihub-$neighbour.manifest.age"
done
reset_fakes
set +e
run_backup bash "$script" repair aihub daily "$target_period" >"$test_root/repair.out" 2>&1
code=$?
set -e
assert_eq "$code" 1 'repair must fail when the original Restore-point pair is absent'
assert_contains "$test_root/repair.out" 'no retained hourly pair from the original slot'
assert_contains "$target_record" 'status=missing'
assert_not_contains "$test_root/rclone.calls" 'daily/aihub/'
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" \
  "$fake_bucket/hourly/aihub/aihub-20261105T004700Z.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
  "$fake_bucket/hourly/aihub/aihub-20261105T004700Z.manifest.age"
reset_fakes
run_backup bash "$script" repair aihub daily "$target_period" >"$test_root/repair.out" 2>&1
assert_contains "$target_record" 'status=repaired'
assert_contains "$test_root/rclone.calls" 'hourly/aihub/aihub-20261105T004700Z.dump.age -> r2:aihub-backups/daily/aihub/aihub-20261105T004700Z.dump.age'
assert_not_contains "$test_root/rclone.calls" 'daily/aihub/aihub-20261106T004700Z'
assert_not_contains "$test_root/rclone.calls" 'daily/aihub/aihub-20261105T234700Z'

# December 1's pair cannot fill November's period, even when both pairs are
# retained. Seed November's own 00 UTC pair so repair can succeed only from it.
monthly_record="$missing_dir/aihub-monthly-2026-11.state"
expected_at=$(date -u -d '2026-11-01T00:00:00Z' +%s)
printf 'status=missing\nfirst_seen=1\nexpected_at=%s\n' "$expected_at" >"$monthly_record"
# The earlier November backup used a different dump; clear that destination.
rm -f -- "$fake_bucket/monthly/aihub/aihub-20261101T004700Z".*
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" \
  "$fake_bucket/hourly/aihub/aihub-20261101T004700Z.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
  "$fake_bucket/hourly/aihub/aihub-20261101T004700Z.manifest.age"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" \
  "$fake_bucket/hourly/aihub/aihub-20261201T004700Z.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
  "$fake_bucket/hourly/aihub/aihub-20261201T004700Z.manifest.age"
reset_fakes
run_backup bash "$script" repair aihub monthly 2026-11 >"$test_root/repair.out" 2>&1
assert_contains "$monthly_record" 'status=repaired'
assert_contains "$test_root/repair.out" 'from aihub-20261101T004700Z.dump.age'
assert_not_contains "$test_root/rclone.calls" 'monthly/aihub/aihub-20261201T004700Z'
rm -f -- "$fake_bucket/hourly/aihub/aihub-20261201T004700Z".*

# Acknowledge another missing period: accepted, but never success evidence.
record=$(grep -l 'status=missing' "$missing_dir"/*.state)
record=${record%%$'\n'*}
db=$(basename -- "$record" | cut -d- -f1)
cadence=$(basename -- "$record" | cut -d- -f2)
period=$(basename -- "$record" .state | cut -d- -f3-)
success_before=$(sed -n 's/^last_success_at=//p' "$state_dir/cadence/$db-$cadence.state")
run_backup bash "$script" acknowledge "$db" "$cadence" "$period" --reason 'provider outage accepted'
assert_contains "$record" 'status=acknowledged'
assert_contains "$record" 'reason=provider outage accepted'
assert_eq "$(sed -n 's/^last_success_at=//p' "$state_dir/cadence/$db-$cadence.state")" \
  "$success_before" 'acknowledgement advanced success'

# A gap stays isolated: repairing or acknowledging one period leaves the
# other unresolved periods of the same database and cadence missing.
for missing_record in "$missing_dir/$db-$cadence-"*.state; do
  [[ -e "$missing_record" ]] || continue
  [[ "$(sed -n 's/^status=//p' "$missing_record")" == missing ]] || continue
  other_period=$(basename -- "$missing_record" .state)
  other_period=${other_period#"$db-$cadence-"}
  run_backup bash "$script" acknowledge "$db" "$cadence" "$other_period" --reason 'accepted gap'
  assert_contains "$missing_record" 'status=acknowledged'
  assert_contains "$record" 'status=acknowledged'
  break
done
# Catch-up uses the covered Restore point, not the later operation time.
# Fresh completion with stale evidence must still run a catch-up.
covered_before=$(date -u -d 2026-12-03T05:50:00Z +%s)
printf 'activated_at=%s\nlast_success_at=%s\ncovered_restore_point=%s\n' \
  "$covered_before" "$(date -u -d 2026-12-03T06:05:00Z +%s)" "$covered_before" \
  >"$state_dir/cadence/aihub-hourly.state"
printf 'activated_at=%s\nlast_success_at=%s\ncovered_restore_point=%s\n' \
  "$covered_before" "$(date -u -d 2026-12-03T06:05:00Z +%s)" "$covered_before" \
  >"$state_dir/cadence/aihub_sandbox-hourly.state"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-03T06:10:00Z bash "$script" catch-up
assert_contains "$test_root/backup.log" 'backup catch_up skipped reason=fresh'
[[ ! -s "$test_root/dump.calls" ]] || fail_test 'catch-up dumped while fresh'
reset_fakes
covered_before=$(date -u -d 2026-12-05T04:30:00Z +%s)
printf 'activated_at=%s\nlast_success_at=%s\ncovered_restore_point=%s\n' \
  "$covered_before" "$(date -u -d 2026-12-05T06:05:00Z +%s)" "$covered_before" \
  >"$state_dir/cadence/aihub-hourly.state"
printf 'activated_at=%s\nlast_success_at=%s\ncovered_restore_point=%s\n' \
  "$covered_before" "$(date -u -d 2026-12-05T06:05:00Z +%s)" "$covered_before" \
  >"$state_dir/cadence/aihub_sandbox-hourly.state"
run_backup env AIHUB_BACKUP_NOW=2026-12-05T06:10:00Z bash "$script" catch-up
assert_contains "$test_root/backup.log" 'backup catch_up starting'
[[ -s "$test_root/dump.calls" ]] || fail_test 'catch-up did not dump while stale'
# A cadence state write failure stops the run before any dump or publication;
# otherwise a later success could advance past gaps that were never recorded.
cp "$state_dir/cadence/aihub-daily.state" "$test_root/daily-state.saved"
rm -f -- "$home_dir/.aihub-backup-state/cadence-mv-count"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-12-05T06:11:00Z FAKE_CADENCE_MV_FAIL_AT=1 bash "$script"
code=$?
set -e
cp "$test_root/daily-state.saved" "$state_dir/cadence/aihub-daily.state"
assert_eq "$code" 1 'a failed missing-period state write must fail the run'
assert_contains "$test_root/backup.log" 'backup failed reason=missing_period_detection_failed'
[[ ! -s "$test_root/dump.calls" && ! -s "$test_root/rclone.calls" ]] ||
  fail_test 'backup continued after a missing-period state write failed'

# Catch-up rechecks freshness under the lock, after the pre-lock check said
# stale: a concurrent cron run that just succeeded leaves no second dump.
for state in aihub aihub_sandbox; do
  sed -i "s/^last_success_at=.*/last_success_at=$(date -u -d 2026-12-05T06:09:00Z +%s)/" \
    "$state_dir/cadence/$state-hourly.state"
done
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-05T06:10:00Z FAKE_FLOCK_AFTER_WAIT=recheck bash "$script" catch-up
assert_contains "$test_root/backup.log" 'backup catch_up skipped reason=fresh'
[[ ! -s "$test_root/dump.calls" ]] || fail_test 'catch-up dumped after a concurrent run made it fresh'
# With no hourly state at all, catch-up treats every database as stale.
rm -f -- "$state_dir/cadence/aihub-hourly.state" "$state_dir/cadence/aihub_sandbox-hourly.state"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-05T06:10:00Z bash "$script" catch-up
assert_contains "$test_root/backup.log" 'backup catch_up starting reason=stale database=aihub aihub_sandbox'
[[ -s "$test_root/dump.calls" ]] || fail_test 'catch-up did not dump without hourly state'
# A successful run must not discard hourly gaps beyond the per-run scan limit.
rm -f -- "$missing_dir"/aihub-hourly-*.state
covered_before=$(date -u -d '2026-12-03T00:00:00Z' +%s)
printf 'activated_at=%s\nlast_success_at=%s\ncovered_restore_point=%s\n' \
  "$covered_before" "$covered_before" "$covered_before" \
  >"$state_dir/cadence/aihub-hourly.state"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-05T06:10:00Z bash "$script"
assert_contains "$missing_dir/aihub-hourly-20261203T01.state" 'status=missing'
assert_eq "$(missing_count aihub hourly)" 48 'the first scan should stop at its per-run limit'
assert_contains "$state_dir/cadence/aihub-hourly.state" 'missing_scan_through='
# A clock rollback must preserve the pending range without recording future slots.
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2026-12-04T00:10:00Z FAKE_DUMP_FAIL=aihub bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_eq "$(missing_count aihub hourly)" 48 'a clock rollback scanned future slots'
[[ ! -e "$missing_dir/aihub-hourly-2026-12-05T01.state" ]] ||
  fail_test 'a clock rollback recorded a future hourly slot'
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-05T06:20:00Z bash "$script"
(( $(missing_count aihub hourly) > 48 )) || fail_test 'a successful backup discarded the remaining gap scan'
assert_contains "$state_dir/cadence/aihub-hourly.state" 'missing_scan_through=0'
# A later run never rewrites history: the settled records keep their status
# even though their periods are long past the newest covered Restore point.
acked_record=$(grep -l 'status=acknowledged' "$missing_dir/$db-$cadence-"*.state)
acked_record=${acked_record%%$'\n'*}
other_missing=$(grep -l 'status=missing' "$missing_dir/$db-$cadence-"*.state)
other_missing=${other_missing%%$'\n'*}
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-20T05:00:00Z bash "$script"
assert_contains "$acked_record" 'status=acknowledged'
assert_contains "$other_missing" 'status=missing'

# The bucket and cadence state are reset before the prefix cases: earlier
# cases left deliberately mismatched objects behind, and these runs test
# publication, not their leftovers.
rm -rf -- "$fake_bucket/hourly" "$state_dir/cadence"
mkdir -p "$fake_bucket/hourly" "$state_dir/cadence"
# 00 UTC on the first of a month also copies to daily and monthly.
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2027-01-01T00:47:00Z bash "$script"
assert_contains "$test_root/backup.log" 'prefixes=hourly,daily,monthly'
assert_contains "$test_root/rclone.calls" 'r2:aihub-backups/hourly/aihub/aihub-20270101T004700Z.dump.age -> r2:aihub-backups/daily/aihub/aihub-20270101T004700Z.dump.age'
assert_contains "$test_root/rclone.calls" '-> r2:aihub-backups/monthly/aihub_sandbox/aihub_sandbox-20270101T004700Z.manifest.age'

# Sidecar-safe selection: a restore selector globbing *.dump.age never picks
# a manifest.
selected=$(cd "$fake_bucket/hourly/aihub" && ls -1 | grep -E '\.dump\.age$' | sort)
selected=${selected##*$'\n'}
[[ "$selected" == *.dump.age ]] || fail_test 'selector picked a non-dump object'

# Partial publication: a manifest without its dump is incomplete and is
# never paired, and a retained dump of another size is not paired either.
rm -f -- "$fake_bucket/hourly/aihub/aihub-20270109T004700Z.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20270101T004700Z.manifest.age" \
  "$fake_bucket/hourly/aihub/aihub-20270109T004700Z.manifest.age"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-01-09T00:47:00Z bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup aihub failed step=publish prefix=hourly reason=manifest_without_dump'
printf 'different\n' >"$fake_bucket/hourly/aihub/aihub-20270110T004700Z.dump.age"
rm -f -- "$fake_bucket/hourly/aihub/aihub-20270110T004700Z.manifest.age"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-01-10T00:47:00Z bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup aihub failed step=publish prefix=hourly reason=dump_size_mismatch'
# A verified missing half of the same pair is filled without re-uploading the dump.
cp "$fake_bucket/hourly/aihub/aihub-20270101T004700Z.dump.age" \
  "$fake_bucket/hourly/aihub/aihub-20270111T004700Z.dump.age"
rm -f -- "$fake_bucket/hourly/aihub/aihub-20270111T004700Z.manifest.age"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2027-01-11T00:47:00Z bash "$script"
assert_not_contains "$test_root/rclone.calls" '/data/aihub-20270111T004700Z.dump.age ->'
assert_contains "$test_root/rclone.calls" '/data/aihub-20270111T004700Z.manifest.age -> r2:aihub-backups/hourly/aihub/aihub-20270111T004700Z.manifest.age'

# An existing pair is accepted only when its dump is the local ciphertext: a
# same-size object with another digest is refused, and a fully existing pair is
# verified too, not returned blindly (story 12).
# The fake dump's text is deterministic, so a stale object must have the same
# size as the new ciphertext but different content for this to be a real test.
head -c 39 /dev/zero | tr '\0' 'x' >"$fake_bucket/hourly/aihub/aihub-20270112T004700Z.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20270101T004700Z.manifest.age" \
  "$fake_bucket/hourly/aihub/aihub-20270112T004700Z.manifest.age"
head -c 39 /dev/zero | tr '\0' 'x' >"$fake_bucket/hourly/aihub/aihub-20270113T004700Z.dump.age"
rm -f -- "$fake_bucket/hourly/aihub/aihub-20270113T004700Z.manifest.age"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-01-12T00:47:00Z bash "$script"
code=$?
set -e
assert_eq "$code" 1 'a retained dump with another digest was accepted'
assert_contains "$test_root/backup.log" 'backup aihub failed step=publish prefix=hourly reason=dump_digest_mismatch'
assert_not_contains "$test_root/rclone.calls" '-> r2:aihub-backups/hourly/aihub/aihub-20270112T004700Z.manifest.age'
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-01-13T00:47:00Z bash "$script"
code=$?
set -e
assert_eq "$code" 1 'a retained half with another digest was paired'
assert_contains "$test_root/backup.log" 'backup aihub failed step=publish prefix=hourly reason=dump_digest_mismatch'

# A failed dump fails the run but does not stop the other database.
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-02-02T14:47:00Z FAKE_DUMP_FAIL=aihub_sandbox bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup aihub_sandbox failed step=dump dump_exit=1'
assert_contains "$test_root/backup.log" 'error=pg_dump:_database_"aihub_sandbox"_is_broken'
assert_contains "$test_root/rclone.calls" 'hourly/aihub/aihub-20270202T144700Z.dump.age'
assert_not_contains "$test_root/rclone.calls" 'aihub_sandbox-20270202T144700Z'
assert_contains "$metrics/postgres-backup-failure.prom" 'aihub_host_job_last_failure_timestamp_seconds{task="postgres-backup"} '
# Each database's object carries its own Restore point, taken just before its
# snapshot: the clock advances during the first database's dump, so the second
# database is stamped later instead of reusing the run start. The script honours
# the pinned clock, so the stub adds the elapsed time to the pinned instant.
reset_fakes
cat >"$bin_dir/date" <<'STUB'
#!/usr/bin/env bash
if [[ "$1" == -u && "$2" == -d && "$4" == +%s && -n "${FAKE_DATE_OFFSET_FILE:-}" ]]; then
  printf '%s\n' $(( $(@REAL_DATE@ -u -d "$3" +%s) + $(cat "$FAKE_DATE_OFFSET_FILE") ))
  exit 0
fi
exec @REAL_DATE@ "$@"
STUB
sed -i "s|@REAL_DATE@|$(command -v date)|g" "$bin_dir/date"
chmod 755 "$bin_dir/date"
reset_fakes
printf '0\n' >"$test_root/date-offset"
run_backup env AIHUB_BACKUP_NOW=2027-02-07T14:47:00Z \
  FAKE_DATE_OFFSET_FILE="$test_root/date-offset" FAKE_SNAPSHOT_ADVANCE_SECONDS=90 bash "$script"
rm -f -- "$bin_dir/date"
production_stamp=$(sed -n 's/^.*object=aihub-\([0-9]*T[0-9]*Z\)\.dump\.age.*$/\1/p' "$test_root/backup.log" | tail -n 1)
sandbox_stamp=$(sed -n 's/^.*object=aihub_sandbox-\([0-9]*T[0-9]*Z\)\.dump\.age.*$/\1/p' "$test_root/backup.log" | tail -n 1)
[[ "$production_stamp" == 20270207T144700Z ]] ||
  fail_test "production Restore point $production_stamp is not its own snapshot time"
[[ "$sandbox_stamp" == 20270207T144830Z ]] ||
  fail_test "sandbox Restore point $sandbox_stamp did not advance with its own snapshot"
assert_contains "$plain_dir/aihub_sandbox-$sandbox_stamp.manifest.age.plain" \
  "\"restore_point\": \"$(date -u -d '2027-02-07T14:48:30Z' +%FT%TZ)\""

# One 900 s deadline covers snapshot acquisition, counts and dump: the dump gets
# only what the snapshot session left.
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2027-02-08T14:47:00Z FAKE_SNAPSHOT_SECONDS=2 bash "$script"
assert_contains "$test_root/backup.log" 'backup aihub exit=0'
assert_not_contains "$test_root/timeout.calls.dump" '900s'

# Missing or empty migration history fails visibly.
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-02-03T14:47:00Z FAKE_MIGRATIONS_EMPTY=true bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup aihub failed step=manifest reason=migration_history_empty'
assert_not_contains "$test_root/rclone.calls" 'aihub-20270203T144700Z'
assert_not_contains "$test_root/rclone.calls" 'aihub_sandbox-20270203T144700Z'
assert_contains "$test_root/rclone.calls" 'ielts_speaking_db-20270203T144700Z'

# No credential ever reaches the log.
assert_not_contains "$test_root/backup.log" 'super-secret-value'
assert_not_contains "$test_root/backup.log" 'AKIDTEST'

# A missing configuration fails before any dump.
mv "$config" "$config.away"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-02-04T15:47:00Z bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup failed reason=config_missing'
[[ ! -s "$test_root/dump.calls" ]] || fail_test 'dumped without configuration'
mv "$config.away" "$config"

# The host config repoints the backup at the cutover container (#298).
printf 'AIHUB_POSTGRES_CONTAINER=aihub-production-aihub-postgres-1\n' >>"$config"
chmod 600 "$config"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2027-02-05T16:47:00Z bash "$script"
assert_contains "$test_root/dump.calls" 'aihub-production-aihub-postgres-1 aihub aihub-be:production:backup'
assert_contains "$test_root/dump.calls" 'aihub-production-aihub-postgres-1 aihub_sandbox aihub-be:sandbox:backup'
assert_contains "$test_root/dump.calls" 'aihub-db ielts_speaking_db aihub-be:speaking:backup'
assert_not_contains "$test_root/dump.calls" 'aihub-production-aihub-postgres-1 ielts_speaking_db'
printf 'AIHUB_SPEAKING_POSTGRES_CONTAINER=aihspeaking-db\n' >>"$config"
chmod 600 "$config"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2027-02-05T17:47:00Z bash "$script"
assert_contains "$test_root/dump.calls" 'aihub-production-aihub-postgres-1 aihub aihub-be:production:backup'
assert_contains "$test_root/dump.calls" 'aihspeaking-db ielts_speaking_db aihub-be:speaking:backup'

# While the restore fence holds, nothing is dumped or published; catch-up is
# fenced too, so it never runs against a half-restored database.
: >"$test_root/restore-fence"
reset_fakes
set +e
run_backup env AIHUB_RESTORE_FENCE_MARKER="$test_root/restore-fence" \
  AIHUB_BACKUP_NOW=2027-02-06T17:47:00Z bash "$script" >"$test_root/fence.out" 2>"$test_root/fence.err"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/fence.err" 'restore fence'
[[ ! -s "$test_root/rclone.calls" && ! -s "$test_root/dump.calls" ]] ||
  fail_test 'backup ran while the restore fence held'
set +e
run_backup env AIHUB_RESTORE_FENCE_MARKER="$test_root/restore-fence" \
  AIHUB_BACKUP_NOW=2027-02-06T18:47:00Z bash "$script" catch-up >"$test_root/fence.out" 2>"$test_root/fence.err"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/fence.err" 'restore fence'
rm "$test_root/restore-fence"

# A held lock skips the cron run, but an operator mode must not report success
# without doing anything: repair and acknowledge fail with a distinct code.
target_period=2026-11-07
target_record="$missing_dir/aihub-daily-$target_period.state"
expected_at=$(date -u -d "${target_period}T00:00:00Z" +%s)
printf 'status=missing\nfirst_seen=1\nexpected_at=%s\n' "$expected_at" >"$target_record"
# Earlier cases may have pruned the seed pair; a repair needs one.
[[ -f "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" ]] || {
  cp "$fake_bucket/hourly/aihub/aihub-20270101T004700Z.dump.age" \
    "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age"
  cp "$fake_bucket/hourly/aihub/aihub-20270101T004700Z.manifest.age" \
    "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age"
}
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.dump.age" \
  "$fake_bucket/hourly/aihub/aihub-20261107T004700Z.dump.age"
cp "$fake_bucket/hourly/aihub/aihub-20261018T134700Z.manifest.age" \
  "$fake_bucket/hourly/aihub/aihub-20261107T004700Z.manifest.age"
reset_fakes
set +e
run_backup env FAKE_FLOCK_BUSY=true AIHUB_BACKUP_NOW=2027-03-01T05:00:00Z bash "$script" repair aihub daily "$target_period" \
  >"$test_root/lock.out" 2>&1
code=$?
set -e
assert_eq "$code" 75 'repair under a held lock must not exit 0'
assert_contains "$test_root/lock.out" 'backup lock is held'
assert_contains "$target_record" 'status=missing'
set +e
run_backup env FAKE_FLOCK_BUSY=true bash "$script" acknowledge aihub daily "$target_period" --reason 'x' \
  >"$test_root/lock.out" 2>&1
code=$?
set -e
assert_eq "$code" 75 'acknowledge under a held lock must not exit 0'
assert_contains "$target_record" 'status=missing'
set +e
run_backup env FAKE_FLOCK_BUSY=true bash "$script" >"$test_root/lock.out" 2>&1
code=$?
set -e
assert_eq "$code" 0 'a cron run under a held lock is skipped, not failed'
assert_contains "$test_root/backup.log" 'backup skipped reason=already_running'

# An hour missed just before the recovery run is recorded by that run: the
# success that follows moves coverage past it, so no later scan can see it.
rm -f -- "$missing_dir"/aihub-hourly-*.state
covered_before=$(date -u -d '2027-02-10T00:47:00Z' +%s)
printf 'activated_at=%s\nlast_success_at=%s\ncovered_restore_point=%s\n' \
  "$covered_before" "$covered_before" "$covered_before" \
  >"$state_dir/cadence/aihub-hourly.state"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2027-02-10T05:47:00Z bash "$script"
assert_contains "$missing_dir/aihub-hourly-20270210T04.state" 'status=missing'
[[ ! -e "$missing_dir/aihub-hourly-20270210T05.state" ]] ||
  fail_test 'the hour being published was recorded as missing'

# A published pair whose shrink baseline cannot be stored fails the run.
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-02-10T06:47:00Z FAKE_SHRINK_MV_FAIL=true bash "$script"
code=$?
set -e
assert_eq "$code" 1 'an unsaved shrink baseline must fail the run'
assert_contains "$test_root/backup.log" 'backup aihub failed step=shrink_baseline reason=persist'

# Multiple space-separated AGE_RECIPIENT entries (#2454, ADR-0286):
# - Two recipients encrypt both dump and manifest to both keys and record both
#   fingerprints in order. Fails if backup-shared.sh rejects spaces,
#   backup-postgres.sh passes only one recipient, or the manifest lists one.
write_config
sed -i 's/^AGE_RECIPIENT=.*/AGE_RECIPIENT="age1firstrecipient age1secondrecipient"/' "$config"
chmod 600 "$config"
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2027-02-11T14:47:00Z bash "$script"
assert_contains "$test_root/age.calls" 'aihub-20270211T144700Z.dump.age recipients=age1firstrecipient age1secondrecipient'
assert_contains "$test_root/age.calls" 'aihub-20270211T144700Z.manifest.age recipients=age1firstrecipient age1secondrecipient'
assert_contains "$test_root/age.calls" 'aihub_sandbox-20270211T144700Z.dump.age recipients=age1firstrecipient age1secondrecipient'
fp1="$(printf '%s' age1firstrecipient | sha256sum | cut -c1-16)"
fp2="$(printf '%s' age1secondrecipient | sha256sum | cut -c1-16)"
assert_contains "$plain_dir/aihub-20270211T144700Z.manifest.age.plain" \
  "\"recipients\": [\"sha256:$fp1\", \"sha256:$fp2\"]"

# - An invalid second recipient fails before any dump or upload. Fails if
#   parse_age_recipients checks only the prefix or validates after uploading.
sed -i 's/^AGE_RECIPIENT=.*/AGE_RECIPIENT="age1firstrecipient invalid-second"/' "$config"
chmod 600 "$config"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-02-11T15:47:00Z bash "$script"
code=$?
set -e
assert_eq "$code" 1 'an invalid second recipient must fail before upload'
assert_contains "$test_root/backup.log" 'backup failed reason=config_invalid_AGE_RECIPIENT'
[[ ! -s "$test_root/dump.calls" && ! -s "$test_root/rclone.calls" ]] ||
  fail_test 'invalid second recipient ran dump or upload'

# - Duplicate recipients fail before any dump or upload. Fails if
#   parse_age_recipients stops tracking seen entries.
sed -i 's/^AGE_RECIPIENT=.*/AGE_RECIPIENT="age1firstrecipient age1firstrecipient"/' "$config"
chmod 600 "$config"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-02-11T16:47:00Z bash "$script"
code=$?
set -e
assert_eq "$code" 1 'duplicate recipients must fail before upload'
assert_contains "$test_root/backup.log" 'backup failed reason=config_duplicate_AGE_RECIPIENT'
[[ ! -s "$test_root/dump.calls" && ! -s "$test_root/rclone.calls" ]] ||
  fail_test 'duplicate recipient ran dump or upload'

# - A whitespace-only recipient list fails before any dump or upload. Fails if
#   parse_age_recipients accepts an empty parsed list.
sed -i 's/^AGE_RECIPIENT=.*/AGE_RECIPIENT="   "/' "$config"
chmod 600 "$config"
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-02-11T17:47:00Z bash "$script"
code=$?
set -e
assert_eq "$code" 1 'whitespace-only AGE_RECIPIENT must fail before upload'
assert_contains "$test_root/backup.log" 'backup failed reason=config_invalid_AGE_RECIPIENT'
[[ ! -s "$test_root/dump.calls" && ! -s "$test_root/rclone.calls" ]] ||
  fail_test 'whitespace-only AGE_RECIPIENT ran dump or upload'
write_config

printf 'postgres backup test passed: pair publication, manifest contents, multi-recipient encryption, snapshot import, shrink guard, override, cadences, missing periods, repair, acknowledgement, catch-up, prefixes, partial publication, config, metrics, container selection, restore fence\n'
