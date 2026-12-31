#!/usr/bin/env bash
# Exercises scripts/ops/backups/restore-postgres-rehearsal.sh with stubbed sudo,
# docker, and age against a local fake R2 bucket (#2454, ADR-0286).
# Each case names the production change that would make it fail.
set -euo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
script="$repository_root/scripts/ops/backups/restore-postgres-rehearsal.sh"
expected_postgres_image="$(
  awk '/^[[:space:]]+aihub-postgres:[[:space:]]*$/ { in_pg = 1; next }
       in_pg && /^[[:space:]]+image:/ { print $2; exit }' \
    "$repository_root/docker-compose.production.yml"
)"
[[ -n "$expected_postgres_image" ]] || { echo 'could not read aihub-postgres image from docker-compose.production.yml' >&2; exit 1; }

test_root="$(mktemp -d)"
trap '[[ -n "${KEEP:-}" ]] || rm -rf -- "$test_root"' EXIT
trap 'printf "Restore rehearsal spec failed at line %s\n" "$LINENO" >&2' ERR

bin_dir="$test_root/bin"
real_stat="$(command -v stat)"
home_dir="$test_root/home"
bucket="$test_root/bucket"
log_file="$test_root/rehearsal.log"
state_dir="$test_root/state"
mkdir -p "$bin_dir" "$home_dir" "$bucket" "$state_dir"

assert_contains() {
  grep -Fq -- "$2" "$1" || { printf 'expected %s to contain: %s\n' "$1" "$2" >&2; cat "$1" >&2; exit 1; }
}
assert_not_contains() {
  if grep -Fq -- "$2" "$1"; then printf 'expected %s not to contain: %s\n' "$1" "$2" >&2; cat "$1" >&2; exit 1; fi
}
assert_eq() {
  [[ "$1" == "$2" ]] || { printf 'expected %s, got %s (%s)\n' "$2" "$1" "${3:-}" >&2; exit 1; }
}
fail_test() { printf 'FAILED: %s\n' "$1" >&2; exit 1; }
grep -Fq 'for db in aihub aihub_sandbox ielts_speaking_db; do' \
  "$repository_root/.github/workflows/restore-rehearsal.yml" ||
  fail_test 'weekly workflow omits the Speaking database'

key_sentinel='AGE-SECRET-KEY-1TESTSENTINEL0000000000000000000000000000000000'
row_sentinel='ROW_DATA_SECRET_SENTINEL'
fp1="$(printf '%s' age1rehearsaltestrecipient | sha256sum | cut -c1-16)"
now_iso='2026-12-27T12:00:00Z'
now_epoch="$(date -u -d "$now_iso" +%s)"

# Config intentionally omits AGE_RECIPIENT and AIHUB_POSTGRES_CONTAINER:
# rehearsal must only require the four R2 keys in a mode-0600 file.
config="$home_dir/.aihub-backup.env"
cat >"$config" <<'CONF'
R2_ACCOUNT_ID=acct123
R2_ACCESS_KEY_ID=AKIDREHEARSAL
R2_SECRET_ACCESS_KEY=r2-secret-sentinel
R2_BUCKET=aihub-backups
CONF
chmod 600 "$config"

cat >"$bin_dir/sudo" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == -n ]] && shift
exec "$@"
STUB

cat >"$bin_dir/stat" <<'STUB'
#!/usr/bin/env bash
if [[ "$1" == -c && "$2" == %a && -n "${FAKE_CONFIG_MODE:-}" && "$3" == "$AIHUB_BACKUP_CONFIG" ]]; then
  printf '%s\n' "$FAKE_CONFIG_MODE"
  exit 0
fi
exec "$REAL_STAT" "$@"
STUB

cat >"$bin_dir/age" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
# Record argv and verify the identity never appears in argv or as a regular file on disk.
printf '%s\n' "$*" >>"$FAKE_AGE_ARGS"
identity_file= out= input=
while (( $# )); do
  case "$1" in
    -d) ;;
    -i) identity_file=$2; shift ;;
    -o) out=$2; shift ;;
    *) input=$1 ;;
  esac
  shift
done
if [[ -f "$identity_file" && ! -p "$identity_file" && "$identity_file" != /dev/fd/* && "$identity_file" != /proc/* ]]; then
  printf 'identity_on_regular_file=%s\n' "$identity_file" >>"$FAKE_SECURITY_FAIL"
fi
grep -q 'AGE-SECRET-KEY-' "$identity_file" || { echo 'age stub received no identity' >&2; exit 2; }
if [[ "$*" == *AGE-SECRET-KEY-* ]]; then
  echo 'identity_in_argv' >>"$FAKE_SECURITY_FAIL"
fi
# Check no file under tmp_path/home contains the secret identity.
if grep -rqs 'AGE-SECRET-KEY-' "$(dirname -- "$out")/.."; then
  echo 'identity_found_under_tmp_path' >>"$FAKE_SECURITY_FAIL"
fi
cat -- "$input" | sed '1s/^age-encrypted://' >"$out"
STUB

cat >"$bin_dir/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
cmd=${1:-}; shift || true
case "$cmd" in
  run)
    detached=false env_file= mount= container_name=
    args=("$@")
    printf 'run %s\n' "$*" >>"$FAKE_DOCKER_CALLS"
    if [[ "$*" == *AGE-SECRET-KEY-* ]]; then
      echo 'identity_in_docker_run' >>"$FAKE_SECURITY_FAIL"
    fi
    while (( $# )); do
      case "$1" in
        -d) detached=true ;;
        --rm) ;;
        --name) container_name=$2; shift ;;
        --env-file) env_file=$2; shift ;;
        -e) shift ;;
        --network | --memory | --cpus | --pids-limit) shift ;;
        --network=* | --memory=* | --cpus=* | --pids-limit=*) ;;
        -v) mount=$2; shift ;;
        *) break ;;
      esac
      shift
    done
    image=${1:-}; shift || true
    if [[ "$detached" == true ]]; then
      printf '%s\n' "$container_name" >"$FAKE_CONTAINER_NAME"
      printf '%s\n' "$image" >"$FAKE_POSTGRES_IMAGE"
      printf '%s\n' "${args[*]}" >"$FAKE_POSTGRES_RUN_ARGS"
      dump_src=${mount%:/backup.dump:ro}
      printf '%s\n' "$(dirname -- "$dump_src")" >"$FAKE_PLAIN_DIR"
      [[ -s "$dump_src" ]] || { echo 'missing mounted dump' >&2; exit 3; }
      exit 0
    fi
    [[ -f "$env_file" ]] || { echo 'missing rclone env file' >&2; exit 3; }
    grep -q '^RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=' "$env_file" || exit 3
    if grep -q 'AGE-SECRET-KEY-' "$env_file"; then
      echo 'identity_in_rclone_env' >>"$FAKE_SECURITY_FAIL"
    fi
    data_dir=${mount%:/data:rw}
    remote_path() { printf '%s' "${1#r2:aihub-backups/}"; }
    case "${1:-}" in
      lsf)
        [[ "${2:-}" == --files-only ]] && shift
        [[ -z "${FAKE_RCLONE_LSF_SLEEP:-}" ]] || sleep "$FAKE_RCLONE_LSF_SLEEP"
        dir="$(remote_path "$2")"; dir=${dir%/}
        [[ -d "$FAKE_BUCKET/$dir" ]] || exit 0
        (cd "$FAKE_BUCKET/$dir" && ls -1)
        ;;
      copyto)
        [[ -z "${FAKE_RCLONE_COPY_SLEEP:-}" ]] || sleep "$FAKE_RCLONE_COPY_SLEEP"
        src="$(remote_path "$2")"
        dst="$data_dir/${3#/data/}"
        [[ -f "$FAKE_BUCKET/$src" ]] || { echo 'object not found' >&2; exit 3; }
        cp -- "$FAKE_BUCKET/$src" "$dst"
        printf '%s -> %s\n' "$2" "$3" >>"$FAKE_RCLONE_CALLS"
        ;;
      *) exit 9 ;;
    esac
    ;;
  logs)
    echo 'PostgreSQL init process complete; ready for start up.'
    ;;
  exec)
    [[ "${1:-}" == -i ]] && shift
    container=$1; shift
    printf 'exec %s %s\n' "$container" "$*" >>"$FAKE_DOCKER_CALLS"
    case "${1:-}" in
      pg_isready) exit 0 ;;
      pg_restore)
        if [[ -n "${FAKE_RESTORE_SLEEP:-}" ]]; then
          : >"$FAKE_RESTORE_STARTED"
          sleep "$FAKE_RESTORE_SLEEP"
        fi
        if [[ "${FAKE_RESTORE_FAIL:-}" == 1 ]]; then
          printf 'DETAIL: Failing row contains (%s).\n' "$FAKE_ROW_SENTINEL" >&2
          exit 2
        fi
        exit 0
        ;;
      psql)
        received_sql="$(cat)"
        expected_snapshot="$(cat -- "$SNAPSHOT_SQL_PATH")"
        if [[ "$received_sql" != *"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;"* ||
          "$received_sql" != *"$expected_snapshot"* ||
          "$received_sql" != *"ROLLBACK;"* ]]; then
          echo 'psql stub did not receive backup-snapshot.sql on stdin' >&2
          exit 91
        fi
        cat -- "$FAKE_ACTUAL_SNAPSHOT"
        ;;
      *) exit 9 ;;
    esac
    ;;
  rm)
    printf 'rm %s\n' "$*" >>"$FAKE_DOCKER_CALLS"
    printf '%s\n' "$*" >>"$FAKE_REMOVED_CONTAINERS"
    ;;
  *) exit 9 ;;
esac
STUB
chmod 755 "$bin_dir"/*

reset_state() {
  rm -rf -- "$bucket"/* "$state_dir"/* "$log_file"
  mkdir -p "$bucket" "$state_dir"
  : >"$state_dir/age.args"
  : >"$state_dir/docker.calls"
  : >"$state_dir/rclone.calls"
  : >"$state_dir/security.fail"
  : >"$state_dir/removed.containers"
  : >"$log_file"
  cat >"$state_dir/actual.out" <<'SNAP'
00000003-0000001B-1
{"schema":"audit_probe","table":"events","rows":2}
{"schema":"public","table":"empty_table","rows":0}
{"schema":"public","table":"users","rows":3}
__COUNTS_DONE__
{"filename":"0100_users.sql","applied_at":"2026-12-20T01:02:03Z"}
__READY__
SNAP
}

write_pair() { # prefix db stamp [overrides]
  local prefix=$1 db=$2 stamp=$3
  local manifest_db=${OVERRIDE_DB:-$db}
  local manifest_version=${OVERRIDE_VERSION:-1}
  local manifest_object=${OVERRIDE_OBJECT:-$db-$stamp.dump.age}
  local rp_iso
  rp_iso="$(date -u -d "${stamp:0:4}-${stamp:4:2}-${stamp:6:2}T${stamp:9:2}:${stamp:11:2}:${stamp:13:2}Z" +%FT%TZ)"
  local manifest_rp=${OVERRIDE_RP:-$rp_iso}
  local dir="$bucket/$prefix/$db"
  mkdir -p "$dir"
  local dump_file="$dir/$db-$stamp.dump.age"
  local manifest_file="$dir/$db-$stamp.manifest.age"
  printf 'age-encrypted:PGDMP dump for %s %s\n' "$db" "$stamp" >"$dump_file"
  local size digest
  size="$(stat -c %s "$dump_file")"
  digest="$(sha256sum "$dump_file" | cut -d' ' -f1)"
  [[ -z "${OVERRIDE_SIZE:-}" ]] || size=$OVERRIDE_SIZE
  [[ -z "${OVERRIDE_DIGEST:-}" ]] || digest=$OVERRIDE_DIGEST
  local tables_json=${OVERRIDE_TABLES:-'    {"schema":"audit_probe","table":"events","rows":2},
    {"schema":"public","table":"empty_table","rows":0},
    {"schema":"public","table":"users","rows":3}'}
  local mig_json=${OVERRIDE_MIGRATION:-'{"filename":"0100_users.sql","applied_at":"2026-12-20T01:02:03Z"}'}
  {
    printf 'age-encrypted:{\n'
    printf '  "schema_version": %s,\n' "$manifest_version"
    printf '  "dump_object": "%s",\n' "$manifest_object"
    printf '  "restore_point": "%s",\n' "$manifest_rp"
    printf '  "database": "%s",\n' "$manifest_db"
    printf '  "host": "backup-host",\n'
    printf '  "encrypted_size_bytes": %s,\n' "$size"
    printf '  "encrypted_sha256": "%s",\n' "$digest"
    printf '  "recipients": ["sha256:%s"],\n' "$fp1"
    printf '  "tables": [\n%s\n  ],\n' "$tables_json"
    printf '  "newest_migration": %s\n' "$mig_json"
    printf '}\n'
  } >"$manifest_file"
}

stamp_ago() { # seconds ago from $now_epoch
  date -u -d "@$((now_epoch - $1))" +%Y%m%dT%H%M%SZ
}

run_rehearsal() { # [env vars...] db tier
  PATH="$bin_dir:$PATH" HOME="$home_dir" \
    AIHUB_BACKUP_CONFIG="$config" \
    AIHUB_BACKUP_AGE_BIN="$bin_dir/age" \
    AIHUB_REHEARSAL_LOG="$log_file" \
    AIHUB_REHEARSAL_NOW="$now_iso" \
    FAKE_BUCKET="$bucket" \
    FAKE_AGE_ARGS="$state_dir/age.args" \
    FAKE_DOCKER_CALLS="$state_dir/docker.calls" \
    FAKE_RCLONE_CALLS="$state_dir/rclone.calls" \
    FAKE_SECURITY_FAIL="$state_dir/security.fail" \
    FAKE_CONTAINER_NAME="$state_dir/container.name" \
    FAKE_POSTGRES_IMAGE="$state_dir/postgres.image" \
    FAKE_POSTGRES_RUN_ARGS="$state_dir/postgres.args" \
    FAKE_PLAIN_DIR="$state_dir/plain.dir" \
    FAKE_REMOVED_CONTAINERS="$state_dir/removed.containers" \
    FAKE_ACTUAL_SNAPSHOT="$state_dir/actual.out" \
    SNAPSHOT_SQL_PATH="$repository_root/scripts/ops/backups/backup-snapshot.sql" \
    FAKE_RESTORE_STARTED="$state_dir/restore.started" \
    FAKE_ROW_SENTINEL="$row_sentinel" \
    REAL_STAT="$real_stat" \
    "$@" <<<"$key_sentinel"
}

run_expect_fail() { # expected_code [env ...] bash $script db tier
  local expected=$1; shift
  set +e
  run_rehearsal "$@" >"$state_dir/out" 2>"$state_dir/err"
  local rc=$?
  set -e
  assert_eq "$rc" "$expected" "unexpected exit code (out=$(cat "$state_dir/out") err=$(cat "$state_dir/err"))"
}

# 1. Invalid CLI arguments exit 2.
# Would fail if CLI validation accepted unknown DB/tier or extra arguments.
reset_state
run_expect_fail 2 bash "$script" bad_db hourly
run_expect_fail 2 bash "$script" aihub bad_tier
run_expect_fail 2 bash "$script" aihub
run_expect_fail 2 bash "$script" aihub hourly extra

# 2. Config missing or not mode 0600 fails before R2.
# Would fail if load_r2_config skipped file existence or permission checks.
reset_state
run_expect_fail 1 env FAKE_CONFIG_MODE=644 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=config_not_mode_600'
mv "$config" "$config.away"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=config_missing'
mv "$config.away" "$config"

# 3. Fresh, stale, and missing dumps for hourly (8400s), daily (93600s), monthly (2764800s).
# Would fail if prefix mapping, age limits, or empty-listing handling changed.
for spec in 'hourly:hourly:8400' 'daily:daily:93600' 'monthly:monthly:2764800'; do
  IFS=: read -r tier prefix limit <<<"$spec"

  # Fresh at exact boundary.
  reset_state
  stamp="$(stamp_ago "$limit")"
  write_pair "$prefix" aihub "$stamp"
  run_rehearsal env AIHUB_REHEARSAL_POSTGRES_IMAGE=postgres:latest bash "$script" aihub "$tier" >"$state_dir/out"
  assert_contains "$log_file" "rehearsal aihub tier=$tier result=ok object=aihub-$stamp.dump.age"
  assert_contains "$log_file" "loss_window_seconds=$limit"
  assert_contains "$log_file" 'restore_point='
  assert_contains "$log_file" 'tables=3 missing_tables=0 extra_tables=0 count_mismatches=0 migration_mismatch=0'
  assert_eq "$(<"$state_dir/postgres.image")" "$expected_postgres_image" 'rehearsal ignored Compose digest pin or allowed override'
  assert_contains "$state_dir/postgres.args" '--network none'
  assert_contains "$state_dir/postgres.args" '--memory='
  assert_contains "$state_dir/postgres.args" '--cpus='
  assert_contains "$state_dir/postgres.args" '--pids-limit='
  assert_not_contains "$log_file" "$key_sentinel"
  assert_not_contains "$log_file" 'r2-secret-sentinel'
  [[ ! -s "$state_dir/security.fail" ]] || fail_test "identity hygiene failed: $(<"$state_dir/security.fail")"
  assert_contains "$state_dir/removed.containers" "--volumes $(<"$state_dir/container.name")"
  [[ ! -e "$(<"$state_dir/plain.dir")" ]] || fail_test 'plaintext directory remained after EXIT'

  # Stale by 1 second.
  reset_state
  stamp="$(stamp_ago "$((limit + 1))")"
  write_pair "$prefix" aihub "$stamp"
  run_expect_fail 1 bash "$script" aihub "$tier"
  assert_contains "$log_file" "rehearsal aihub tier=$tier failed reason=stale_dump"
  assert_contains "$log_file" "loss_window_seconds=$((limit + 1))"
  [[ ! -s "$state_dir/postgres.image" ]] || fail_test 'stale dump still started Postgres'

  # Missing (empty prefix).
  reset_state
  run_expect_fail 1 bash "$script" aihub "$tier"
  assert_contains "$log_file" "rehearsal aihub tier=$tier failed reason=no_dump"
done

# Speaking uses Alembic, which has a revision but no applied timestamp. The
# observation time may differ between backups; revision identity is what the
# restored snapshot must match.
reset_state
stamp="$(stamp_ago 300)"
OVERRIDE_MIGRATION='{"filename":"0009_privacy_erasure","applied_at":null,"source":"alembic_version","observed_at":"2026-12-27T11:59:00Z"}' \
  write_pair hourly ielts_speaking_db "$stamp"
sed -i 's/0100_users.sql/0009_privacy_erasure/; s/"applied_at":"2026-12-20T01:02:03Z"/"applied_at":null,"source":"alembic_version","observed_at":"2026-12-27T12:00:00Z"/' "$state_dir/actual.out"
run_rehearsal bash "$script" ielts_speaking_db hourly >"$state_dir/out"
assert_contains "$log_file" "rehearsal ielts_speaking_db tier=hourly result=ok object=ielts_speaking_db-$stamp.dump.age"
assert_contains "$log_file" 'migration_mismatch=0'

# 4. random-daily: ignores 26h daily freshness limit, allows up to 31 days,
# rejects > 31 days (stale_dump), rejects future (negative_loss_window),
# skips out-of-window pairs when an eligible pair exists, and fails no_dump when empty.
# Would fail if random-daily enforced 26h freshness or dropped the 31-day/past bounds.
reset_state
stamp="$(stamp_ago "$((20 * 86400))")"
write_pair daily aihub "$stamp"
run_rehearsal bash "$script" aihub random-daily >"$state_dir/out"
assert_contains "$log_file" "rehearsal aihub tier=random-daily result=ok object=aihub-$stamp.dump.age"

reset_state
stamp="$(stamp_ago "$((31 * 86400))")"
write_pair daily aihub "$stamp"
run_rehearsal bash "$script" aihub random-daily >"$state_dir/out"
assert_contains "$log_file" "tier=random-daily result=ok"

reset_state
stale_stamp="$(stamp_ago "$((35 * 86400))")"
valid_stamp="$(stamp_ago "$((10 * 86400))")"
write_pair daily aihub "$stale_stamp"
write_pair daily aihub "$valid_stamp"
run_rehearsal bash "$script" aihub random-daily >"$state_dir/out"
assert_contains "$log_file" "result=ok object=aihub-$valid_stamp.dump.age"

reset_state
write_pair daily aihub "$(stamp_ago "$((32 * 86400))")"
run_expect_fail 1 bash "$script" aihub random-daily
assert_contains "$log_file" 'reason=stale_dump'

reset_state
write_pair daily aihub "$(date -u -d "@$((now_epoch + 600))" +%Y%m%dT%H%M%SZ)"
run_expect_fail 1 bash "$script" aihub random-daily
assert_contains "$log_file" 'reason=negative_loss_window'

reset_state
run_expect_fail 1 bash "$script" aihub random-daily
assert_contains "$log_file" 'reason=no_dump'

# 5. Dumps without a matching manifest fail reason=no_dump with
# detail=manifest_missing; a newer orphan dump does not block selecting an
# older complete pair.
# Would fail if complete_dump_pairs accepted unpaired dumps or missing manifest
# omitted reason=no_dump or detail=manifest_missing.
reset_state
mkdir -p "$bucket/hourly/aihub"
printf 'age-encrypted:orphan\n' >"$bucket/hourly/aihub/aihub-$(stamp_ago 60).dump.age"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=no_dump detail=manifest_missing'

complete_stamp="$(stamp_ago 300)"
write_pair hourly aihub "$complete_stamp"
run_rehearsal bash "$script" aihub hourly >"$state_dir/out"
assert_contains "$log_file" "result=ok object=aihub-$complete_stamp.dump.age"

# 6. Unsupported manifest version fails before downloading or starting Postgres.
# Would fail if schema_version check accepted versions != 1.
reset_state
stamp="$(stamp_ago 300)"
OVERRIDE_VERSION=2 write_pair hourly aihub "$stamp"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=manifest_unsupported_version'
assert_not_contains "$state_dir/rclone.calls" "$stamp.dump.age"
[[ ! -s "$state_dir/postgres.image" ]] || fail_test 'unsupported manifest started Postgres'

# 7. Mismatched pair (database, dump_object, restore_point) fails before restore.
# Would fail if any manifest pair-identity comparison were removed.
reset_state
stamp="$(stamp_ago 300)"
OVERRIDE_DB=aihub_sandbox write_pair hourly aihub "$stamp"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=pair_mismatch_database'

reset_state
stamp="$(stamp_ago 300)"
OVERRIDE_OBJECT="aihub-$(stamp_ago 900).dump.age" write_pair hourly aihub "$stamp"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=pair_mismatch_dump_object'

reset_state
stamp="$(stamp_ago 300)"
OVERRIDE_RP='2026-12-27T11:00:00Z' write_pair hourly aihub "$stamp"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=pair_mismatch_restore_point'

# 8. Wrong ciphertext size and wrong digest (same size) fail before dump decrypt or restore.
# Would fail if validate_ciphertext skipped size or SHA-256 verification.
reset_state
stamp="$(stamp_ago 300)"
OVERRIDE_SIZE=999999 write_pair hourly aihub "$stamp"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=dump_size_mismatch'
assert_not_contains "$state_dir/age.args" 'backup.age'

reset_state
stamp="$(stamp_ago 300)"
OVERRIDE_DIGEST=0000000000000000000000000000000000000000000000000000000000000000 write_pair hourly aihub "$stamp"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=dump_digest_mismatch'
assert_not_contains "$state_dir/age.args" 'backup.age'

# 9. Post-restore completeness comparison catches missing tables (bounded names),
# extra tables, row-count mismatches, and migration mismatches without row data.
# Would fail if compare_snapshot_with_manifest dropped a check or failed to bound names.
reset_state
stamp="$(stamp_ago 300)"
OVERRIDE_TABLES='    {"schema":"public","table":"t1","rows":1},
    {"schema":"public","table":"t2","rows":1},
    {"schema":"public","table":"t3","rows":1},
    {"schema":"public","table":"t4","rows":1},
    {"schema":"public","table":"t5","rows":1},
    {"schema":"public","table":"t6","rows":1},
    {"schema":"public","table":"t7","rows":1},
    {"schema":"public","table":"users","rows":3}' \
  write_pair hourly aihub "$stamp"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'result=mismatch'
assert_contains "$log_file" 'reason=missing_tables,extra_tables'
assert_contains "$log_file" 'missing_names=public.t1,public.t2,public.t3,public.t4,public.t5,+2_more'
assert_contains "$log_file" 'extra_names=audit_probe.events,public.empty_table'

reset_state
stamp="$(stamp_ago 300)"
write_pair hourly aihub "$stamp"
sed -i 's/"rows":3/"rows":2/' "$state_dir/actual.out"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=row_count_mismatch'
assert_contains "$log_file" 'count_names=public.users'

reset_state
stamp="$(stamp_ago 300)"
write_pair hourly aihub "$stamp"
sed -i 's/0100_users.sql/0099_older.sql/' "$state_dir/actual.out"
run_expect_fail 1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=migration_mismatch'
assert_contains "$log_file" 'migration_mismatch=1'

# Failed pg_restore never leaks row data from stderr into the log.
# Would fail if restore stderr were logged directly.
reset_state
stamp="$(stamp_ago 300)"
write_pair hourly aihub "$stamp"
run_expect_fail 1 env FAKE_RESTORE_FAIL=1 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=restore_failed_exit_2'
assert_not_contains "$log_file" "$row_sentinel"

# 10. A hung R2 call times out.
# Would fail if rclone_exec lacked timeout or exit 124 were misclassified.
reset_state
stamp="$(stamp_ago 300)"
write_pair hourly aihub "$stamp"
run_expect_fail 1 env AIHUB_REHEARSAL_STEP_TIMEOUT_SECONDS=1 FAKE_RCLONE_LSF_SLEEP=10 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=r2_list_timeout'

reset_state
stamp="$(stamp_ago 300)"
write_pair hourly aihub "$stamp"
run_expect_fail 1 env AIHUB_REHEARSAL_STEP_TIMEOUT_SECONDS=1 FAKE_RCLONE_COPY_SLEEP=10 bash "$script" aihub hourly
assert_contains "$log_file" 'reason=r2_download_timeout'

# 11. TERM during restore removes plaintext scratch dir and disposable container immediately.
# Would fail if pg_restore ran in the foreground (deferring the trap) or cleanup skipped rm.
reset_state
stamp="$(stamp_ago 300)"
write_pair hourly aihub "$stamp"
rm -f -- "$state_dir/restore.started" "$state_dir/plain.dir" "$state_dir/container.name"
(
  export PATH="$bin_dir:$PATH" HOME="$home_dir"
  export AIHUB_BACKUP_CONFIG="$config" AIHUB_BACKUP_AGE_BIN="$bin_dir/age"
  export AIHUB_REHEARSAL_LOG="$log_file" AIHUB_REHEARSAL_NOW="$now_iso"
  export FAKE_BUCKET="$bucket" FAKE_AGE_ARGS="$state_dir/age.args"
  export FAKE_DOCKER_CALLS="$state_dir/docker.calls" FAKE_RCLONE_CALLS="$state_dir/rclone.calls"
  export FAKE_SECURITY_FAIL="$state_dir/security.fail" FAKE_CONTAINER_NAME="$state_dir/container.name"
  export FAKE_POSTGRES_IMAGE="$state_dir/postgres.image" FAKE_POSTGRES_RUN_ARGS="$state_dir/postgres.args"
  export FAKE_PLAIN_DIR="$state_dir/plain.dir" FAKE_REMOVED_CONTAINERS="$state_dir/removed.containers"
  export FAKE_ACTUAL_SNAPSHOT="$state_dir/actual.out" FAKE_RESTORE_STARTED="$state_dir/restore.started"
  export SNAPSHOT_SQL_PATH="$repository_root/scripts/ops/backups/backup-snapshot.sql"
  export FAKE_RESTORE_SLEEP=15 FAKE_ROW_SENTINEL="$row_sentinel"
  export REAL_STAT="$real_stat"
  exec bash "$script" aihub hourly <<<"$key_sentinel"
) >/dev/null 2>&1 &
rehearsal_pid=$!
for _ in {1..200}; do [[ -f "$state_dir/restore.started" && -f "$state_dir/plain.dir" ]] && break; sleep 0.05; done
[[ -f "$state_dir/restore.started" ]] || fail_test "rehearsal did not reach pg_restore for TERM test (log=$(cat "$log_file" 2>/dev/null || true))"
plain_path="$(<"$state_dir/plain.dir")"
container_name="$(<"$state_dir/container.name")"
[[ -f "$plain_path/backup.dump" ]] || fail_test 'expected plaintext dump to exist during restore'
kill -TERM "$rehearsal_pid"
trap - ERR
set +e
wait "$rehearsal_pid"
term_rc=$?
set -e
trap 'printf "Restore rehearsal spec failed at line %s\n" "$LINENO" >&2' ERR
assert_eq "$term_rc" 143 'TERM did not terminate rehearsal with 143'
[[ ! -e "$plain_path" ]] || fail_test "TERM left plaintext directory behind: $plain_path"
assert_contains "$state_dir/removed.containers" "--volumes $container_name"
assert_contains "$log_file" 'reason=interrupted_TERM'

printf 'Restore rehearsal spec passed: CLI, config, tiers, random-daily, manifest validation, integrity, completeness, hygiene, timeouts, TERM cleanup\n'
