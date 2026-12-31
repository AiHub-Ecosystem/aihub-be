#!/usr/bin/env bash
# End-to-end restore rehearsal test against real PostgreSQL and real pinned
# age (#2454, ADR-0286). Runs in CI's shell-specs job with
# RESTORE_REHEARSAL_REQUIRE_RUNTIME=1.
#
# Uses the real backup-postgres.sh code path to produce a multi-recipient
# dump/manifest pair, then exercises restore-postgres-rehearsal.sh against a
# disposable network-isolated Postgres container using the exact image pinned in
# docker-compose.production.yml. Only rclone (R2 transport) is stubbed to a
# local directory; Postgres, pg_dump, pg_restore, psql, and age are real.
set -euo pipefail

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  if [[ "${RESTORE_REHEARSAL_REQUIRE_RUNTIME:-0}" == 1 ]]; then
    echo 'Docker is required for restore-postgres-rehearsal-postgres.spec.sh' >&2
    exit 1
  fi
  echo 'SKIP: Docker is not available'
  exit 0
fi

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
backup_script="$repository_root/scripts/ops/backups/backup-postgres.sh"
rehearsal_script="$repository_root/scripts/ops/backups/restore-postgres-rehearsal.sh"
shared_script="$repository_root/scripts/ops/backups/backup-shared.sh"

postgres_image="$(sed -n 's/^readonly POSTGRES_IMAGE=//p' "$rehearsal_script")"
age_version="$(sed -n 's/^readonly AGE_VERSION=//p' "$shared_script")"
age_sha256="$(sed -n 's/^readonly AGE_TARBALL_SHA256=//p' "$shared_script")"
rclone_image="$(sed -n 's/^readonly RCLONE_IMAGE=//p' "$shared_script")"
real_docker="$(command -v docker)"

test_root="$(mktemp -d)"
source_container="aihub-rehearsal-src-$$"
cleanup() {
  "$real_docker" rm -f --volumes "$source_container" >/dev/null 2>&1 || true
  [[ -n "${KEEP:-}" ]] || rm -rf -- "$test_root"
}
trap cleanup EXIT
trap 'printf "Real-Postgres restore rehearsal spec failed at line %s\n" "$LINENO" >&2' ERR

bin_dir="$test_root/bin"
home_dir="$test_root/home"
bucket="$test_root/bucket"
tools_dir="$home_dir/.aihub-backup-tools"
backup_log="$test_root/backup.log"
rehearsal_log="$test_root/rehearsal.log"
state_dir="$home_dir/.aihub-backup-state"
metrics_dir="$home_dir/.aihub-host-job-metrics"
mkdir -p "$bin_dir" "$home_dir" "$bucket" "$tools_dir/age-$age_version" "$state_dir" "$metrics_dir"

# Install pinned age and age-keygen using the SHA-256 from backup-shared.sh.
age_tar="$test_root/age-$age_version.tar.gz"
curl -fsSL --max-time 120 -o "$age_tar" \
  "https://github.com/FiloSottile/age/releases/download/$age_version/age-$age_version-linux-amd64.tar.gz"
printf '%s  %s\n' "$age_sha256" "$age_tar" | sha256sum -c --status -
tar -xzf "$age_tar" -C "$tools_dir/age-$age_version" --strip-components=1 age/age age/age-keygen
age_bin="$tools_dir/age-$age_version/age"
age_keygen="$tools_dir/age-$age_version/age-keygen"

# Generate two throwaway age keypairs (custodian + rehearsal); never committed.
custodian_key="$test_root/custodian.key"
rehearsal_key="$test_root/rehearsal.key"
custodian_pub="$("$age_keygen" -o "$custodian_key" 2>&1 | sed -n 's/^Public key: //p')"
rehearsal_pub="$("$age_keygen" -o "$rehearsal_key" 2>&1 | sed -n 's/^Public key: //p')"
[[ "$custodian_pub" == age1* && "$rehearsal_pub" == age1* ]]
rehearsal_identity="$(grep '^AGE-SECRET-KEY-' "$rehearsal_key")"

# Stub sudo so PATH keeps our docker wrapper (Ubuntu sudo resets PATH via secure_path).
cat >"$bin_dir/sudo" <<'STUB'
#!/usr/bin/env bash
[[ "$1" == -n ]] && shift
exec "$@"
STUB

# Intercept only the pinned rclone image to serve a local directory bucket;
# forward every Postgres container command straight to real docker.
cat >"$bin_dir/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == run && " $* " == *" $REAL_RCLONE_IMAGE "* ]]; then
  shift
  mount=
  while (( $# )); do
    case "$1" in
      --rm) ;;
      --env-file) shift ;;
      -v) mount=$2; shift ;;
      "$REAL_RCLONE_IMAGE") shift; break ;;
      *) ;;
    esac
    shift
  done
  data_dir=${mount%:/data:*}
  remote_path() { printf '%s' "${1#r2:aihub-backups/}"; }
  case "${1:-}" in
    lsf)
      [[ "${2:-}" == --files-only ]] && shift
      dir="$(remote_path "$2")"; dir=${dir%/}
      [[ -d "$FAKE_BUCKET/$dir" ]] || exit 0
      (cd "$FAKE_BUCKET/$dir" && ls -1)
      ;;
    size)
      [[ "${2:-}" == --json ]] && shift
      obj="$FAKE_BUCKET/$(remote_path "$2")"
      [[ -f "$obj" ]] || exit 3
      printf '{"count":1,"bytes":%s}\n' "$(stat -c %s "$obj")"
      ;;
    hashsum)
      [[ "${2:-}" == sha256 && "${4:-}" == --download ]] || exit 6
      obj="$FAKE_BUCKET/$(remote_path "$3")"
      [[ -f "$obj" ]] || exit 3
      sha256sum "$obj" | cut -d' ' -f1
      ;;
    copyto)
      src=$2; dst=$3
      if [[ "$src" == /data/* ]]; then
        mkdir -p -- "$FAKE_BUCKET/$(dirname -- "$(remote_path "$dst")")"
        cp -- "$data_dir/${src#/data/}" "$FAKE_BUCKET/$(remote_path "$dst")"
      elif [[ "$dst" == /data/* ]]; then
        cp -- "$FAKE_BUCKET/$(remote_path "$src")" "$data_dir/${dst#/data/}"
      else
        mkdir -p -- "$FAKE_BUCKET/$(dirname -- "$(remote_path "$dst")")"
        cp -- "$FAKE_BUCKET/$(remote_path "$src")" "$FAKE_BUCKET/$(remote_path "$dst")"
      fi
      ;;
    *) exit 9 ;;
  esac
  exit 0
fi
exec "$REAL_DOCKER" "$@"
STUB
chmod 755 "$bin_dir"/*

backup_config="$home_dir/.aihub-backup.env"
cat >"$backup_config" <<CONF
R2_ACCOUNT_ID=test
R2_ACCESS_KEY_ID=test-key
R2_SECRET_ACCESS_KEY=test-secret
R2_BUCKET=aihub-backups
AGE_RECIPIENT="$custodian_pub $rehearsal_pub"
AIHUB_POSTGRES_CONTAINER=$source_container
AIHUB_SPEAKING_POSTGRES_CONTAINER=$source_container
CONF
chmod 600 "$backup_config"

rehearsal_config="$home_dir/.aihub-rehearsal.env"
cat >"$rehearsal_config" <<'CONF'
R2_ACCOUNT_ID=test
R2_ACCESS_KEY_ID=test-key
R2_SECRET_ACCESS_KEY=test-secret
R2_BUCKET=aihub-backups
CONF
chmod 600 "$rehearsal_config"

# Start source Postgres with the AIHUB, Sandbox, and Speaking databases, empty table,
# partitioned table, non-public schema table, schema_migrations, and Alembic.
"$real_docker" run -d --name "$source_container" \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=sourcepass -e POSTGRES_DB=aihub \
  "$postgres_image" >/dev/null
ready=false
for _ in $(seq 1 90); do
  if "$real_docker" logs "$source_container" 2>&1 | grep -q 'PostgreSQL init process complete' &&
    "$real_docker" exec "$source_container" pg_isready -U postgres -d aihub >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == true ]] || { echo 'source Postgres failed to start' >&2; exit 1; }

"$real_docker" exec "$source_container" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE aihub_sandbox;' >/dev/null
"$real_docker" exec "$source_container" psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE ielts_speaking_db;' >/dev/null
# Provision Production-shaped roles, grants, RLS policies (no TO <role> clause,
# matching migrations 0108 and 0115), empty publications, pg_stat_statements,
# and aihub_monitoring so CI proves a real dump restores into a plain container
# with --exit-on-error --no-owner --no-privileges.
"$real_docker" exec -i "$source_container" psql -U postgres -d postgres -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
CREATE ROLE aihub_production_owner LOGIN;
CREATE ROLE aihub_production_runtime LOGIN;
CREATE ROLE aihub_sandbox_owner LOGIN;
CREATE ROLE aihub_sandbox_runtime LOGIN;
CREATE ROLE aihub_sandbox_reader LOGIN;
CREATE ROLE aihub_email_budget LOGIN;
CREATE ROLE aihub_monitoring LOGIN;
SQL
for db in aihub aihub_sandbox; do
  "$real_docker" exec -i "$source_container" psql -U postgres -d "$db" -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
CREATE TABLE schema_migrations (
  filename text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO schema_migrations (filename, applied_at) VALUES
  ('0010_init.sql', '2026-10-01T00:00:00Z'),
  ('0020_items.sql', '2026-10-02T00:00:00Z');
CREATE TABLE public.items (id integer PRIMARY KEY, label text NOT NULL);
INSERT INTO public.items VALUES (1, 'alpha'), (2, 'beta'), (3, 'gamma');
CREATE TABLE public.empty_items (id integer PRIMARY KEY);
CREATE TABLE public.events (id integer NOT NULL, at date NOT NULL) PARTITION BY RANGE (at);
CREATE TABLE public.events_2026 PARTITION OF public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
CREATE TABLE public.events_2027 PARTITION OF public.events FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');
INSERT INTO public.events VALUES (1, '2026-06-01'), (2, '2027-06-01');
CREATE SCHEMA audit_probe;
CREATE TABLE audit_probe.entries (id integer PRIMARY KEY);
INSERT INTO audit_probe.entries VALUES (10), (20);
CREATE FUNCTION public.aihub_current_organization() RETURNS text LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN current_setting('aihub.organization_id', true);
END
$$;
CREATE TABLE public.organization_identity_configs (organization_id text PRIMARY KEY);
INSERT INTO public.organization_identity_configs VALUES ('org_probe');
CREATE POLICY organization_identity_configs_tenant_isolation
  ON public.organization_identity_configs FOR ALL
  USING (organization_id = public.aihub_current_organization())
  WITH CHECK (organization_id = public.aihub_current_organization());
ALTER TABLE public.organization_identity_configs ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.end_user_erasure_workflows (operation_id text PRIMARY KEY, status text NOT NULL);
CREATE TABLE public.end_user_erasure_steps (id text PRIMARY KEY, operation_id text NOT NULL, environment text NOT NULL, status text NOT NULL);
CREATE POLICY end_user_erasure_steps_access ON public.end_user_erasure_steps FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY end_user_erasure_steps_sandbox_update ON public.end_user_erasure_steps AS RESTRICTIVE FOR UPDATE
  USING (current_user <> 'aihub_sandbox_reader' OR environment = 'sandbox')
  WITH CHECK (current_user <> 'aihub_sandbox_reader' OR environment = 'sandbox');
ALTER TABLE public.end_user_erasure_steps ENABLE ROW LEVEL SECURITY;
CREATE POLICY end_user_erasure_workflows_access ON public.end_user_erasure_workflows FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY end_user_erasure_workflows_sandbox_update ON public.end_user_erasure_workflows AS RESTRICTIVE FOR UPDATE
  USING (current_user <> 'aihub_sandbox_reader' OR status IN ('in_progress', 'action_required'))
  WITH CHECK (current_user <> 'aihub_sandbox_reader' OR status IN ('in_progress', 'action_required'));
ALTER TABLE public.end_user_erasure_workflows ENABLE ROW LEVEL SECURITY;
SQL
done
"$real_docker" exec -i "$source_container" psql -U postgres -d ielts_speaking_db -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
CREATE TABLE public.alembic_version (version_num varchar(32) NOT NULL);
INSERT INTO public.alembic_version VALUES ('0009_privacy_erasure');
CREATE TABLE public.speaking_results (id integer PRIMARY KEY, score integer NOT NULL);
INSERT INTO public.speaking_results VALUES (1, 8);
SQL
"$real_docker" exec -i "$source_container" psql -U postgres -d aihub -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
GRANT SELECT ON public.items TO aihub_sandbox_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.items TO aihub_production_runtime;
CREATE PUBLICATION aihub_email_delivery;
SQL
"$real_docker" exec -i "$source_container" psql -U postgres -d aihub_sandbox -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
GRANT SELECT, INSERT, UPDATE, DELETE ON public.items TO aihub_sandbox_runtime;
CREATE PUBLICATION aihub_sandbox_email_delivery;
SQL
"$real_docker" exec -i "$source_container" psql -U postgres -d aihub -v ON_ERROR_STOP=1 \
  <"$repository_root/ops/monitoring/postgres-snapshot.sql" >/dev/null
for db in aihub aihub_sandbox; do
  "$real_docker" exec -i "$source_container" psql -U postgres -d "$db" -v ON_ERROR_STOP=1 \
    <"$repository_root/ops/monitoring/postgres-statements.sql" >/dev/null
done

common_env=(
  PATH="$bin_dir:$PATH"
  HOME="$home_dir"
  AIHUB_BACKUP_TOOLS_DIR="$tools_dir"
  AIHUB_BACKUP_AGE_BIN="$age_bin"
  AIHUB_BACKUP_LOG="$backup_log"
  AIHUB_BACKUP_STATE_DIR="$state_dir"
  AIHUB_HOST_JOB_METRICS_DIR="$metrics_dir"
  REAL_DOCKER="$real_docker"
  REAL_RCLONE_IMAGE="$rclone_image"
  FAKE_BUCKET="$bucket"
)

now_iso="$(date -u +%FT%TZ)"
run_rehearsal() { # db tier [expect_code]
  local db=$1 tier=$2 expected=${3:-0} rc=0
  : >"$rehearsal_log"
  env "${common_env[@]}" \
    AIHUB_BACKUP_CONFIG="$rehearsal_config" \
    AIHUB_REHEARSAL_LOG="$rehearsal_log" \
    AIHUB_REHEARSAL_NOW="$now_iso" \
    bash "$rehearsal_script" "$db" "$tier" <<<"$rehearsal_identity" >/dev/null || rc=$?
  [[ "$rc" -eq "$expected" ]] || {
    printf 'expected exit %s, got %s (log=%s)\n' "$expected" "$rc" "$(<"$rehearsal_log")" >&2
    exit 1
  }
}

# Helper to replace the pair's dump with a tampered pg_dump while keeping the
# manifest's size and digest aligned so the post-restore check is what catches it.
replace_dump_keep_manifest_evidence() { # target_dir dump_object extra_pg_dump_args...
  local dir=$1 dump_object=$2
  shift 2
  local manifest_object="${dump_object%.dump.age}.manifest.age"
  local dump_file="$dir/$dump_object"
  local manifest_file="$dir/$manifest_object"
  local manifest_plain="$test_root/tampered.manifest.json"
  "$real_docker" exec "$source_container" pg_dump -Fc -U postgres -d aihub "$@" |
    "$age_bin" -r "$rehearsal_pub" -o "$dump_file"
  local size digest
  size="$(stat -c %s "$dump_file")"
  digest="$(sha256sum "$dump_file" | cut -d' ' -f1)"
  "$age_bin" -d -i "$rehearsal_key" -o "$manifest_plain" "$manifest_file"
  node - "$manifest_plain" "$size" "$digest" <<'NODE'
const fs = require('node:fs');
const [file, size, digest] = process.argv.slice(2);
const m = JSON.parse(fs.readFileSync(file, 'utf8'));
m.encrypted_size_bytes = Number(size);
m.encrypted_sha256 = digest;
fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
NODE
  "$age_bin" -r "$rehearsal_pub" -o "$manifest_file" "$manifest_plain"
  rm -f -- "$manifest_plain"
}

# 1. Complete AIHUB, Sandbox, and Speaking dumps produced by real backup-postgres.sh restore.
# Would fail if backup-postgres.sh and restore-postgres-rehearsal.sh disagreed on
# manifest schema, recipient encryption, or backup-snapshot.sql output.
if ! env "${common_env[@]}" AIHUB_BACKUP_CONFIG="$backup_config" AIHUB_BACKUP_NOW="$now_iso" \
  bash "$backup_script"; then
  cat "$backup_log" >&2
  exit 1
fi
run_rehearsal aihub hourly 0
grep -Fq 'rehearsal aihub tier=hourly result=ok' "$rehearsal_log"
grep -Fq 'missing_tables=0 extra_tables=0 count_mismatches=0 migration_mismatch=0' "$rehearsal_log"
! grep -Fq "$rehearsal_identity" "$rehearsal_log"
run_rehearsal aihub_sandbox hourly 0
grep -Fq 'rehearsal aihub_sandbox tier=hourly result=ok' "$rehearsal_log"
run_rehearsal ielts_speaking_db hourly 0
grep -Fq 'rehearsal ielts_speaking_db tier=hourly result=ok' "$rehearsal_log"

# 2. Rows deleted from source after the snapshot do not fail a valid restore.
# Would fail if the rehearsal compared against the live database instead of the manifest.
"$real_docker" exec "$source_container" psql -U postgres -d aihub -v ON_ERROR_STOP=1 \
  -c 'DELETE FROM public.items WHERE id IN (1, 2);' >/dev/null
run_rehearsal aihub hourly 0
grep -Fq 'rehearsal aihub tier=hourly result=ok' "$rehearsal_log"

# Restore the deleted rows before taking the next tampered dumps.
"$real_docker" exec "$source_container" psql -U postgres -d aihub -v ON_ERROR_STOP=1 \
  -c "INSERT INTO public.items VALUES (1, 'alpha'), (2, 'beta');" >/dev/null

hourly_dir="$bucket/hourly/aihub"
latest_dump="$(ls -1 "$hourly_dir" | grep -E '\.dump\.age$' | sort | tail -n 1)"

# 3. Dump lacking one table's data fails with row_count_mismatch.
# Would fail if post-restore comparison ignored row counts.
cp "$hourly_dir/$latest_dump" "$test_root/orig.dump.age"
cp "$hourly_dir/${latest_dump%.dump.age}.manifest.age" "$test_root/orig.manifest.age"
replace_dump_keep_manifest_evidence "$hourly_dir" "$latest_dump" --exclude-table-data=public.items
run_rehearsal aihub hourly 1
grep -Fq 'result=mismatch' "$rehearsal_log"
grep -Fq 'reason=row_count_mismatch' "$rehearsal_log"
grep -Fq 'count_names=public.items' "$rehearsal_log"

# 4. Dump lacking a table fails with missing_tables.
# Would fail if post-restore comparison ignored missing tables.
cp "$test_root/orig.dump.age" "$hourly_dir/$latest_dump"
cp "$test_root/orig.manifest.age" "$hourly_dir/${latest_dump%.dump.age}.manifest.age"
replace_dump_keep_manifest_evidence "$hourly_dir" "$latest_dump" --exclude-table=public.items
run_rehearsal aihub hourly 1
grep -Fq 'result=mismatch' "$rehearsal_log"
grep -Fq 'reason=missing_tables' "$rehearsal_log"
grep -Fq 'missing_names=public.items' "$rehearsal_log"

# 5. Older newest migration fails with migration_mismatch, and applied_at beats
# filename order (0001_backfill.sql applied later than 0020_items.sql).
# Would fail if backup-snapshot.sql ordered by filename DESC or rehearsal ignored newest_migration.
"$real_docker" exec "$source_container" psql -U postgres -d aihub -v ON_ERROR_STOP=1 \
  -c "INSERT INTO schema_migrations (filename, applied_at) VALUES ('0001_backfill.sql', '2026-10-03T00:00:00Z');" >/dev/null
later_iso="$(date -u -d "@$(( $(date -u -d "$now_iso" +%s) + 60 ))" +%FT%TZ)"
env "${common_env[@]}" AIHUB_BACKUP_CONFIG="$backup_config" AIHUB_BACKUP_NOW="$later_iso" \
  bash "$backup_script"
newer_dump="$(ls -1 "$hourly_dir" | grep -E '\.dump\.age$' | sort | tail -n 1)"
"$real_docker" exec "$source_container" psql -U postgres -d aihub -v ON_ERROR_STOP=1 \
  -c "UPDATE schema_migrations SET applied_at = '2000-01-01T00:00:00Z' WHERE filename = '0001_backfill.sql';" >/dev/null
replace_dump_keep_manifest_evidence "$hourly_dir" "$newer_dump"
now_iso="$later_iso"
run_rehearsal aihub hourly 1
grep -Fq 'result=mismatch' "$rehearsal_log"
grep -Fq 'reason=migration_mismatch' "$rehearsal_log"
grep -Fq 'migration_mismatch=1' "$rehearsal_log"

# 6. No disposable rehearsal containers remain.
leftover="$("$real_docker" ps -a --filter 'name=aihub-restore-rehearsal-' --format '{{.Names}}')"
[[ -z "$leftover" ]] || { printf 'leftover rehearsal containers: %s\n' "$leftover" >&2; exit 1; }

printf 'Real-Postgres restore rehearsal spec passed: AIHUB, Sandbox, and Speaking backups, post-snapshot delete, missing data, missing table, migration mismatch (applied_at tie-breaker), cleanup\n'
