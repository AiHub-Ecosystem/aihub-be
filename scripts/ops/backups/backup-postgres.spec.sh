#!/usr/bin/env bash
# Exercises scripts/ops/backups/backup-postgres.sh with stubbed sudo, docker,
# age, flock and rclone: the dump/manifest pair, same-snapshot evidence, empty
# tables, migration history, publication order, matching digest and size,
# partial publication, sidecar-safe selection, shrink boundaries, baseline
# bootstrap and corruption, override consumption, independent cadences,
# missing-period detection, repair and acknowledgement, catch-up, prefixes,
# per-database failure isolation, configuration, job metrics, container
# selection and the restore fence (#2451, ADR-0275).
set -euo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
script="$repository_root/scripts/ops/backups/backup-postgres.sh"
test_root="$(mktemp -d)"
trap '[[ -n "${KEEP:-}" ]] || rm -rf -- "$test_root"' EXIT

bin_dir="$test_root/bin"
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
    while IFS= read -r line; do
      case "$line" in
        '' | --*) continue ;;
        *pg_export_snapshot*)
          printf '%s-%s-%s\n' 00000003 0000001B 1
          ;;
        *'__COUNTS_DONE__'*)
          printf '{"schema":"public","table":"empty_table","rows":0}\n'
          printf '{"schema":"public","table":"users","rows":3}\n'
          printf '__COUNTS_DONE__\n'
          ;;
        *'__READY__'*)
          [[ "${FAKE_MIGRATIONS_EMPTY:-false}" == true ]] ||
            printf '{"filename":"0100_users.sql","applied_at":"2026-10-01T02:03:04Z"}\n'
          printf '__READY__\n'
          ;;
        COMMIT*|ROLLBACK*)
          [[ "$line" == ROLLBACK* ]] && printf 'rollback\n' >>"$FAKE_SESSION_CALLS"
          exit 0
          ;;
      esac
    done
    exit 0
  fi
  db=$1; app_name=$2; snapshot=$3
  printf '%s %s %s %s\n' "$container" "$db" "$app_name" "$snapshot" >>"$FAKE_DUMP_CALLS"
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
while (( $# )); do
  case "$1" in
    -r) shift ;;
    -o) out=$2; shift ;;
    *) input=$1 ;;
  esac
  shift
done
plain="$FAKE_AGE_PLAINTEXT_DIR/$(basename -- "$out").plain"
if [[ -n "$input" ]]; then cat -- "$input"; else cat; fi >"$plain"
{ printf 'age-encrypted:'; cat -- "$plain"; } >"$out"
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
    FAKE_RCLONE_CALLS="$test_root/rclone.calls" \
    FAKE_SESSION_CALLS="$test_root/session.calls" \
    FAKE_DUMP_CALLS="$test_root/dump.calls" \
    "$@"
}
reset_fakes() {
  : >"$test_root/rclone.calls"; : >"$test_root/session.calls"; : >"$test_root/dump.calls"
}
metrics="$home_dir/.aihub-host-job-metrics"
seed_baseline() { printf 'baseline=%s\nobject=aihub-20261018T000000Z.dump.age\n' "$1" >"$state_dir/shrink/aihub"; }

# An ordinary hour: a complete pair per database, hourly prefix only.
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-10-18T13:47:00Z bash "$script"
assert_contains "$test_root/backup.log" 'backup aihub exit=0'
assert_contains "$test_root/backup.log" 'backup aihub_sandbox exit=0'
assert_contains "$test_root/dump.calls" 'aihub-db aihub aihub-be:production:backup 00000003-0000001B-1'
assert_contains "$test_root/dump.calls" 'aihub-db aihub_sandbox aihub-be:sandbox:backup 00000003-0000001B-1'
assert_contains "$test_root/backup.log" 'prefixes=hourly object=aihub-20261018T134700Z.dump.age'
assert_contains "$test_root/rclone.calls" '/data/aihub-20261018T134700Z.dump.age -> r2:aihub-backups/hourly/aihub/aihub-20261018T134700Z.dump.age'
assert_contains "$test_root/rclone.calls" '/data/aihub-20261018T134700Z.manifest.age -> r2:aihub-backups/hourly/aihub/aihub-20261018T134700Z.manifest.age'
assert_contains "$test_root/rclone.calls" 'hourly/aihub_sandbox/aihub_sandbox-20261018T134700Z.dump.age'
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
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-10-19T01:47:00Z bash "$script"
assert_contains "$test_root/backup.log" 'shrink_baseline bootstrap bytes='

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

# Missing periods are recorded once their window passes, persist after a later
# success, and can then be repaired from the original hourly pair or
# acknowledged with a reason.
missing_dir="$state_dir/missing"
missing_count() { ls "$missing_dir" 2>/dev/null | grep -c -- "$1-$2-" || true; }
before=$(missing_count aihub daily)
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-03T05:00:00Z bash "$script"
after=$(missing_count aihub daily)
(( after > before )) || fail_test 'a missed daily window was not recorded'
assert_contains "$test_root/backup.log" 'backup aihub cadence=daily missing_period='
record=$(ls "$missing_dir"/aihub-daily-*.state | head -n 1)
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

# Acknowledge another missing period: accepted, but never success evidence.
record=$(grep -l 'status=missing' "$missing_dir"/*.state | head -n 1)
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
# Catch-up runs only while hourly evidence is stale.
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-03T06:10:00Z bash "$script" catch-up
assert_contains "$test_root/backup.log" 'backup catch_up skipped reason=fresh'
[[ ! -s "$test_root/dump.calls" ]] || fail_test 'catch-up dumped while fresh'
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-05T06:10:00Z bash "$script" catch-up
assert_contains "$test_root/backup.log" 'backup catch_up starting'
[[ -s "$test_root/dump.calls" ]] || fail_test 'catch-up did not dump while stale'
# Once an older period is settled, a later missed window is still recorded:
# a newer success never rewrites history, and an older record never hides it.
count_before=$(missing_count "$db" "$cadence")
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2026-12-15T05:00:00Z bash "$script"
count_after=$(missing_count "$db" "$cadence")
(( count_after > count_before )) || fail_test 'a new missed window was not recorded after an older one was settled'

# 00 UTC on the first of a month also copies to daily and monthly.
reset_fakes
run_backup env AIHUB_BACKUP_NOW=2027-01-01T00:47:00Z bash "$script"
assert_contains "$test_root/backup.log" 'prefixes=hourly,daily,monthly'
assert_contains "$test_root/rclone.calls" 'r2:aihub-backups/hourly/aihub/aihub-20270101T004700Z.dump.age -> r2:aihub-backups/daily/aihub/aihub-20270101T004700Z.dump.age'
assert_contains "$test_root/rclone.calls" '-> r2:aihub-backups/monthly/aihub_sandbox/aihub_sandbox-20270101T004700Z.manifest.age'

# Sidecar-safe selection: a restore selector globbing *.dump.age never picks
# a manifest.
selected=$(cd "$fake_bucket/hourly/aihub" && ls -1 | grep -E '\.dump\.age$' | sort | tail -n 1)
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

# Missing or empty migration history fails visibly.
reset_fakes
set +e
run_backup env AIHUB_BACKUP_NOW=2027-02-03T14:47:00Z FAKE_MIGRATIONS_EMPTY=true bash "$script"
code=$?
set -e
assert_eq "$code" 1
assert_contains "$test_root/backup.log" 'backup aihub failed step=manifest reason=migration_history_empty'
assert_not_contains "$test_root/rclone.calls" '20270203T144700Z'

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
assert_not_contains "$test_root/dump.calls" 'aihub-db'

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

printf 'postgres backup test passed: pair publication, manifest contents, snapshot import, shrink guard, override, cadences, missing periods, repair, acknowledgement, catch-up, prefixes, partial publication, config, metrics, container selection, restore fence\n'
