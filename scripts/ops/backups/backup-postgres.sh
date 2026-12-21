#!/usr/bin/env bash
# Hourly encrypted dump of the AIHUB databases to off-host object storage
# (#281), published as an inseparable dump/manifest pair taken from one
# PostgreSQL snapshot (#2451, ADR-0275).
#
# For each database, sequentially:
#   1. a read-only repeatable-read psql session exports a snapshot and, from
#      it, counts every application table and reads the newest applied
#      `schema_migrations` row (backup-snapshot.sql);
#   2. `pg_dump -Fc` inside the database container imports that snapshot, so
#      the manifest describes exactly what the dump holds;
#   3. dump and manifest are encrypted on the host with `age`, the dump
#      published first and the manifest last under every retention prefix.
# The private key never reaches this host, so a backup read off the bucket or
# the host is useless without it.
#
# Layout in the bucket, pruned by R2 lifecycle rules rather than by this script
# (spec 10 §N.4: 48 hourly, 30 daily, 12 monthly). A `.dump.age` object and its
# `.manifest.age` sidecar are one pair, and restore selectors glob `*.dump.age`
# only:
#   hourly/<db>/<db>-<UTC stamp>.dump.age        every run
#   hourly/<db>/<db>-<UTC stamp>.manifest.age    every run
#   daily|monthly/<db>/...                      the 00 UTC run, and day 01
#
# Hourly, daily and monthly outcomes are independent, so an hourly success
# cannot clear a missing long-retention copy. A missing period stays recorded
# until it is repaired from its original hourly pair or acknowledged with a
# reason, and a later dump can never be relabeled as it.
#
#   backup-postgres.sh [postgres-backup]   the scheduled run (crontab)
#   backup-postgres.sh catch-up            one run only if hourly is stale;
#                                          the host-job installer calls it
#   backup-postgres.sh post-restore         the mandatory run after a restore
#                                          fence lift; waits for the lock
#   backup-postgres.sh repair <db> <cadence> <period>
#   backup-postgres.sh acknowledge <db> <cadence> <period> --reason <text>
#
# A cron run that finds the backup lock held is skipped; an operator mode
# (repair, acknowledge, catch-up, post-restore) waits briefly and then fails
# with code 75, so it never reports success without doing its work.
#
# Configuration lives in a mode-0600 file on the host, never in the repository:
#   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, AGE_RECIPIENT
#   AIHUB_POSTGRES_CONTAINER (optional; default aihub-db)
#   AIHUB_BACKUP_SHRINK_OVERRIDE (optional; "<db>:<reason>", one run, consumed)
# One log line per database; the exit status is non-zero when any database fails.
set -uo pipefail
umask 077

readonly AGE_VERSION=v1.3.2
readonly AGE_TARBALL_SHA256=cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10
readonly RCLONE_IMAGE=rclone/rclone:1.75.1@sha256:45401ad7410db1d67ffdb58e19059ad20b0d8e0285a60e38bbec55cc1019c7a5
readonly DATABASES=(aihub aihub_sandbox)
# The shared deadline for snapshot acquisition, counts and the dump (#2451).
readonly STEP_TIMEOUT_SECONDS=900
# How long an operator mode waits for the backup lock before failing.
readonly LOCK_WAIT_SECONDS=300
readonly CONFIG_FILE=${AIHUB_BACKUP_CONFIG:-$HOME/.aihub-backup.env}
readonly LOG_FILE=${AIHUB_BACKUP_LOG:-$HOME/aihub-postgres-backup.log}
readonly METRICS_DIR=${AIHUB_HOST_JOB_METRICS_DIR:-$HOME/.aihub-host-job-metrics}
# A catch-up runs only when hourly evidence is older than this.
readonly CATCH_UP_MAX_AGE_SECONDS=3600
readonly TOOLS_DIR=${AIHUB_BACKUP_TOOLS_DIR:-$HOME/.aihub-backup-tools}
readonly STATE_DIR=${AIHUB_BACKUP_STATE_DIR:-$HOME/.aihub-backup-state}
# Tests pin the clock; production uses the current time.
readonly NOW=${AIHUB_BACKUP_NOW:-now}
if [[ -z "${BASH_SOURCE[0]}" ]]; then
  printf 'cannot resolve the backup script location; run it by path\n' >&2
  exit 1
fi
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly APP_DIR="${APP_DIR:-$(cd -- "$SCRIPT_DIR/../../.." && pwd -P)}"
readonly SNAPSHOT_SQL="$SCRIPT_DIR/backup-snapshot.sql"
readonly CADENCE_LIB="$SCRIPT_DIR/backup-cadence.sh"

MODE=run
case "${1:-}" in
  repair | acknowledge | catch-up | post-restore)
    MODE=$1
    shift
    ;;
esac

tmp_path=
db_container=
age_bin=
rclone_env=
SNAP_PID=
SNAP_IN=
SNAP_OUT=
SNAP_STARTED_EPOCH=
SHRINK_BASELINE=
ENCRYPTED_BYTES=
ENCRYPTED_SHA256=
OVERRIDE_REASON=
RUN_EPOCH=
STAMP_EPOCH=

cleanup() {
  snapshot_close failure
  [[ -n "$tmp_path" ]] && rm -rf -- "$tmp_path"
}
trap cleanup EXIT
trap 'exit 143' TERM INT HUP

# Last stderr line of a failed step, printable characters only. pg_dump, age,
# and rclone do not print credentials, and the rclone secret travels in a file.
reason_of() {
  [[ -s "$1" ]] || { printf 'none'; return; }
  tail -n 1 "$1" | tr -cd '[:print:]' | tr ' ' '_' | cut -c1-200
}

log_line() {
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$1" | tee -a "$LOG_FILE" >/dev/null || {
    printf 'cannot append backup log: %s\n' "$LOG_FILE" >&2
    exit 1
  }
}

now_epoch() { date -u -d "$NOW" +%s; }

# The same textfile-collector format as host-scheduled-job.sh, under the task
# name postgres-backup; the hourly window is the shortest cadence, while the
# per-cadence series below carry the long-retention evidence.
record_job_result() {
  local outcome=$1 file="$METRICS_DIR/postgres-backup-$1.prom" tmp
  tmp="$file.tmp"
  if mkdir -p -- "$METRICS_DIR" && chmod 755 "$METRICS_DIR" && {
    printf 'aihub_host_job_last_%s_timestamp_seconds{task="postgres-backup"} %s\n' "$outcome" "$(date +%s)"
    if [[ "$outcome" == success ]]; then
      printf 'aihub_host_job_max_age_seconds{task="postgres-backup"} %s\n' "$(cadence_window hourly)"
    fi
  } >"$tmp" && chmod 644 "$tmp" && mv -f -- "$tmp" "$file"; then
    return 0
  fi
  rm -f -- "$tmp"
  log_line "backup metrics_write_failed outcome=$outcome"
}

fail() {
  log_line "backup failed reason=$1"
  record_job_result failure
  exit 1
}

# ---- durable operator state (mode 0600, atomic replace) ----

state_get() { # file key
  local line
  [[ -f "$1" ]] || return 1
  line=$(grep -m 1 "^$2=" "$1" 2>/dev/null) || return 1
  printf '%s' "${line#*=}"
}

# state_set <file> <key>=<value>...
state_set() {
  local file=$1 tmp line pair found
  shift
  mkdir -p -- "$(dirname -- "$file")" || return 1
  tmp="$file.tmp.$$"
  {
    if [[ -f "$file" ]]; then
      while IFS= read -r line; do
        found=false
        for pair in "$@"; do
          if [[ "${line%%=*}" == "${pair%%=*}" ]]; then
            printf '%s\n' "$pair"
            found=true
            break
          fi
        done
        [[ "$found" == true ]] || printf '%s\n' "$line"
      done <"$file"
    fi
    for pair in "$@"; do
      if [[ ! -f "$file" ]] || ! grep -q "^${pair%%=*}=" "$file"; then
        printf '%s\n' "$pair"
      fi
    done
  } >"$tmp" && chmod 600 "$tmp" && mv -f -- "$tmp" "$file" || {
    rm -f -- "$tmp"
    return 1
  }
}

# ---- configuration ----

load_config() {
  [[ -f "$CONFIG_FILE" ]] || fail config_missing
  [[ "$(stat -c %a "$CONFIG_FILE")" == 600 ]] || fail config_not_mode_600
  # shellcheck disable=SC1090
  source "$CONFIG_FILE" || fail config_unreadable
  local name
  for name in R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET AGE_RECIPIENT; do
    [[ -n "${!name:-}" ]] || fail "config_missing_$name"
  done
  [[ "$AGE_RECIPIENT" == age1* ]] || fail config_invalid_AGE_RECIPIENT
  # Resolved after sourcing so the host config can repoint the backup at the
  # cutover container; the CD-managed crontab cannot (#298).
  db_container=${AIHUB_POSTGRES_CONTAINER:-aihub-db}
  # A malformed override is not consumed: it would hide a real shrink.
  if [[ -n "${AIHUB_BACKUP_SHRINK_OVERRIDE:-}" ]] &&
    [[ ! "$AIHUB_BACKUP_SHRINK_OVERRIDE" =~ ^(aihub|aihub_sandbox):[^[:space:]].*$ ]]; then
    log_line 'backup shrink_override invalid; ignoring it'
    AIHUB_BACKUP_SHRINK_OVERRIDE=
  fi
}

setup_age() {
  age_bin=${AIHUB_BACKUP_AGE_BIN:-$TOOLS_DIR/age-$AGE_VERSION/age}
  [[ -x "$age_bin" ]] && return 0
  mkdir -p -- "$TOOLS_DIR/age-$AGE_VERSION" || fail age_install_directory
  local tarball="$TOOLS_DIR/age-$AGE_VERSION.tar.gz"
  curl -fsSL --max-time 120 -o "$tarball" \
    "https://github.com/FiloSottile/age/releases/download/$AGE_VERSION/age-$AGE_VERSION-linux-amd64.tar.gz" ||
    fail age_download
  printf '%s  %s\n' "$AGE_TARBALL_SHA256" "$tarball" | sha256sum -c --status - || {
    rm -f -- "$tarball"
    fail age_checksum_mismatch
  }
  tar -xzf "$tarball" -C "$TOOLS_DIR/age-$AGE_VERSION" --strip-components=1 age/age ||
    fail age_extract
  rm -f -- "$tarball"
}

setup_rclone() {
  tmp_path="$(mktemp -d)" || fail tmp_dir
  chmod 700 "$tmp_path"
  # rclone reads its remote from the environment; the file keeps the secret
  # off the command line and out of the process list.
  rclone_env="$tmp_path/rclone.env"
  {
    printf 'RCLONE_CONFIG_R2_TYPE=s3\n'
    printf 'RCLONE_CONFIG_R2_PROVIDER=Cloudflare\n'
    printf 'RCLONE_CONFIG_R2_ACCESS_KEY_ID=%s\n' "$R2_ACCESS_KEY_ID"
    printf 'RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=%s\n' "$R2_SECRET_ACCESS_KEY"
    printf 'RCLONE_CONFIG_R2_ENDPOINT=https://%s.r2.cloudflarestorage.com\n' "$R2_ACCOUNT_ID"
    printf 'RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true\n'
  } >"$rclone_env"
}

rclone() {
  timeout --signal=TERM --kill-after=10s "${STEP_TIMEOUT_SECONDS}s" \
    sudo -n docker run --rm --env-file "$rclone_env" \
    -v "$tmp_path:/data:ro" "$RCLONE_IMAGE" "$@"
}

remote_prefix() { printf 'r2:%s/%s/%s' "$R2_BUCKET" "$1" "$2"; }

remote_has() { # remote object path
  local dir=${1%/*} name=${1##*/}
  rclone lsf --files-only "$dir/" 2>/dev/null | grep -Fxq -- "$name"
}

remote_bytes() { # remote object path
  local out
  out=$(rclone size --json "$1" 2>/dev/null) || return 1
  [[ "$out" =~ \"bytes\":([0-9]+) ]] || return 1
  printf '%s' "${BASH_REMATCH[1]}"
}

remote_sha256() { # remote object path
  local out
  # S3-compatible storage (R2) exposes only MD5 natively, so rclone returns no
  # SHA-256 unless it downloads the object to hash it (rclone docs: sha256sum
  # --download). Without --download every retry over an existing dump would
  # fail as dump_digest_mismatch.
  out=$(rclone sha256sum --download "$1" 2>/dev/null) || return 1
  out=${out%% *}
  [[ "$out" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$out"
}

# One listing of a prefix's complete dump/manifest pairs, newest first, as
# "<dump> <manifest>" lines. Selectors glob *.dump.age only, never the
# manifest sidecar, and the listing is read once instead of one call per
# candidate.
list_dump_pairs() { # db [prefix]
  local db=$1 prefix=${2:-hourly}
  rclone lsf --files-only "$(remote_prefix "$prefix" "$db")/" 2>/dev/null |
    awk '
      /\.dump\.age$/ { dumps[substr($0, 1, length($0) - 9)] = 1; next }
      /\.manifest\.age$/ { manifests[substr($0, 1, length($0) - 13)] = 1 }
      END {
        for (key in dumps)
          if (key in manifests) printf "%s.dump.age %s.manifest.age\n", key, key
      }
    ' | sort -t- -k2,2r
}

# The newest hourly pair, as "<object> <manifest>".
newest_remote_pair() { # db
  # No `| head -n 1`: closing the pipe early fails the pipeline under
  # pipefail, which would silently skip the prior-evidence branch.
  local pairs first
  pairs=$(list_dump_pairs "$1") || return 1
  first=${pairs%%$'\n'*}
  [[ -n "$first" ]] || return 1
  printf '%s' "$first"
}

# ---- snapshot session ----

snapshot_open() { # db application_name
  SNAP_STARTED_EPOCH=$SECONDS
  coproc AIHUB_SNAPSHOT {
    timeout --signal=TERM --kill-after=10s "${STEP_TIMEOUT_SECONDS}s" \
      sudo -n docker exec -i "$db_container" \
      sh -c 'export PGAPPNAME="$2"
        exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$1"' \
      sh "$1" "$2" 2>"$tmp_path/snapshot.err"
  }
  SNAP_PID=$AIHUB_SNAPSHOT_PID
  SNAP_IN=${AIHUB_SNAPSHOT[1]}
  SNAP_OUT=${AIHUB_SNAPSHOT[0]}
}

snapshot_send() { printf '%s\n' "$1" >&"$SNAP_IN"; }

snapshot_read() { # sets REPLY
  local line
  IFS= read -r line <&"$SNAP_OUT" || return 1
  REPLY=$line
}

# The exported snapshot must be released on success, failure and
# interruption; `\q` ends the session, and the transaction ends with it.
snapshot_close() {
  local outcome=${1:-failure}
  [[ -n "$SNAP_IN" ]] || return 0
  # A killed session may already have closed the descriptor; the write runs in
  # a subshell so that failure cannot print over the run's own log.
  if [[ "$outcome" == success ]]; then
    (printf 'COMMIT;\n\\q\n' >&"$SNAP_IN") 2>/dev/null || true
  else
    (printf 'ROLLBACK;\n\\q\n' >&"$SNAP_IN") 2>/dev/null || true
  fi
  eval "exec $SNAP_IN>&-" 2>/dev/null || true
  wait "$SNAP_PID" 2>/dev/null || true
  SNAP_IN=
  SNAP_OUT=
  SNAP_PID=
  SNAP_STARTED_EPOCH=
}

# ---- shrink guard ----

# Consumes the one-run override: the line leaves the mode-0600 config
# atomically, so a retry cannot spend it again. Called only after the lock and
# fence checks and only when the guard would otherwise fail. The reason comes
# back in OVERRIDE_REASON (not command substitution) so the unset happens in
# this shell.
consume_shrink_override() { # db
  local target tmp
  OVERRIDE_REASON=
  [[ -n "${AIHUB_BACKUP_SHRINK_OVERRIDE:-}" ]] || return 1
  target=${AIHUB_BACKUP_SHRINK_OVERRIDE%%:*}
  OVERRIDE_REASON=${AIHUB_BACKUP_SHRINK_OVERRIDE#*:}
  [[ "$target" == "$1" && -n "$OVERRIDE_REASON" ]] || {
    OVERRIDE_REASON=
    return 1
  }
  tmp="$CONFIG_FILE.tmp.$$"
  awk '!/^[[:space:]]*(export[[:space:]]+)?AIHUB_BACKUP_SHRINK_OVERRIDE=/' "$CONFIG_FILE" >"$tmp" &&
    chmod 600 "$tmp" && mv -f -- "$tmp" "$CONFIG_FILE" || {
    rm -f -- "$tmp"
    OVERRIDE_REASON=
    return 1
  }
  unset AIHUB_BACKUP_SHRINK_OVERRIDE
}

# Sets SHRINK_BASELINE (the baseline to persist after a complete hourly pair).
# Fails before publication when the encrypted dump is strictly below half the
# previous accepted size; exactly half stays admissible. The baseline advances
# only after a complete hourly pair.
check_shrink_guard() { # db encrypted_bytes
  local db=$1 bytes=$2 file="$STATE_DIR/shrink/$1" baseline prior
  if [[ -f "$file" ]]; then
    baseline=$(sed -n 's/^baseline=//p' "$file" | head -n 1)
    if [[ ! "$baseline" =~ ^[0-9]+$ ]]; then
      log_line "backup $db failed step=shrink_guard reason=baseline_corrupt"
      return 1
    fi
  else
    # First run: bootstrap from the newest complete prior hourly pair when it
    # is readable. That evidence is reliable, so it is compared like a stored
    # baseline; only a first run with no prior evidence skips the comparison.
    if prior=$(newest_remote_pair "$db") &&
      baseline=$(remote_bytes "$(remote_prefix hourly "$db")/${prior%% *}"); then
      log_line "backup $db shrink_baseline initialized bytes=$baseline source=prior_hourly"
    else
      log_line "backup $db shrink_baseline bootstrap bytes=$bytes reason=no_prior_evidence"
      SHRINK_BASELINE=$bytes
      return 0
    fi
  fi
  if (( 2 * bytes < baseline )); then
    if consume_shrink_override "$db"; then
      log_line "backup $db shrink_override used database=$db reason=$OVERRIDE_REASON previous_bytes=$baseline current_bytes=$bytes"
    else
      log_line "backup $db failed step=shrink_guard reason=below_half previous_bytes=$baseline current_bytes=$bytes"
      return 1
    fi
  fi
  SHRINK_BASELINE=$bytes
}

persist_shrink_baseline() { # db object
  state_set "$STATE_DIR/shrink/$1" "baseline=$SHRINK_BASELINE" "object=$2"
}

# ---- manifest ----

json_escape() {
  local text=$1
  text=${text//\\/\\\\}
  text=${text//\"/\\\"}
  text=${text//$'\n'/\\n}
  text=${text//$'\t'/\\t}
  text=${text//$'\r'/}
  printf '%s' "$text"
}

# age defines no recipient fingerprint; this is the first 16 hex digits of
# SHA-256 over the recipient string, enough to tell configured keys apart.
recipient_fingerprint() {
  printf '%s' "$AGE_RECIPIENT" | sha256sum | cut -c1-16
}

# ---- publication ----

# Publishes one prefix of one database's pair: dump first, manifest last. An
# existing half is never paired with a different dump: a manifest without its
# dump fails, and a retained dump must match the local ciphertext (size, then
# digest) before it is accepted or its manifest is filled in. Returns 0 only
# for a verified complete pair.
publish_prefix() { # prefix db dump_name manifest_name
  local prefix=$1 db=$2 name=$3 manifest=$4
  local target_dump target_manifest local_dump local_manifest
  local dump_exists=false manifest_exists=false
  target_dump="$(remote_prefix "$prefix" "$db")/$name"
  target_manifest="$(remote_prefix "$prefix" "$db")/$manifest"
  if [[ "$prefix" == hourly ]]; then
    local_dump="/data/$name"
    local_manifest="/data/$manifest"
  else
    local_dump="$(remote_prefix hourly "$db")/$name"
    local_manifest="$(remote_prefix hourly "$db")/$manifest"
  fi
  remote_has "$target_dump" && dump_exists=true
  remote_has "$target_manifest" && manifest_exists=true
  if [[ "$manifest_exists" == true && "$dump_exists" == false ]]; then
    log_line "backup $db failed step=publish prefix=$prefix reason=manifest_without_dump"
    return 1
  fi
  if [[ "$dump_exists" == false ]]; then
    if ! rclone copyto "$local_dump" "$target_dump" 2>"$tmp_path/publish.err"; then
      log_line "backup $db failed step=publish prefix=$prefix half=dump error=$(reason_of "$tmp_path/publish.err")"
      return 1
    fi
  else
    if [[ "$(remote_bytes "$target_dump")" != "${ENCRYPTED_BYTES:-}" ]]; then
      log_line "backup $db failed step=publish prefix=$prefix reason=dump_size_mismatch"
      return 1
    fi
    if [[ -n "${ENCRYPTED_SHA256:-}" ]] &&
      [[ "$(remote_sha256 "$target_dump")" != "$ENCRYPTED_SHA256" ]]; then
      log_line "backup $db failed step=publish prefix=$prefix reason=dump_digest_mismatch"
      return 1
    fi
  fi
  if [[ "$manifest_exists" == false ]]; then
    if ! rclone copyto "$local_manifest" "$target_manifest" 2>"$tmp_path/publish.err"; then
      log_line "backup $db failed step=publish prefix=$prefix half=manifest error=$(reason_of "$tmp_path/publish.err")"
      return 1
    fi
  fi
  return 0
}

# ---- one database ----

# Takes one database's snapshot, dump, manifest and publication. Sets
# STAMP_EPOCH for the caller's gap detection.
capture_one_database() { # db
  local db=$1 scope=production application_name name manifest manifest_plain
  local file manifest_file restore_point started=$SECONDS snapshot_id migration_line= dump_deadline
  local stamp stamp_epoch
  local -a table_lines=() codes=()
  local prefix db_ok=true
  [[ "$db" == aihub_sandbox ]] && scope=sandbox
  application_name="aihub-be:$scope:backup"
  # Each database carries its own Restore point, taken just before its snapshot
  # opens: the Sandbox pair is not stamped with the time the Production dump began.
  stamp_epoch=$(now_epoch) || return 1
  STAMP_EPOCH=$stamp_epoch
  stamp=$(date -u -d "@$stamp_epoch" +%Y%m%dT%H%M%SZ) || return 1
  name="$db-$stamp.dump.age"
  manifest="$db-$stamp.manifest.age"
  file="$tmp_path/$name"
  manifest_file="$tmp_path/$manifest"
  manifest_plain="$tmp_path/$db-$stamp.manifest.json"
  restore_point=$(date -u -d "@$stamp_epoch" +%FT%TZ) || return 1

  snapshot_open "$db" "$application_name" || {
    log_line "backup $db failed step=snapshot reason=session_unavailable"
    return 1
  }
  snapshot_send "SET statement_timeout = '${STEP_TIMEOUT_SECONDS}s';"
  snapshot_send 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;'
  if ! cat -- "$SNAPSHOT_SQL" >&"$SNAP_IN"; then
    log_line "backup $db failed step=snapshot reason=query_feed"
    snapshot_close failure
    return 1
  fi
  if ! snapshot_read || [[ ! "$REPLY" =~ ^[0-9A-F]+-[0-9A-F]+-[0-9]+$ ]]; then
    log_line "backup $db failed step=snapshot reason=export error=$(reason_of "$tmp_path/snapshot.err")"
    snapshot_close failure
    return 1
  fi
  snapshot_id=$REPLY
  while snapshot_read; do
    case "$REPLY" in
      __COUNTS_DONE__) break ;;
      \{*) table_lines+=("$REPLY") ;;
      *)
        log_line "backup $db failed step=manifest reason=unexpected_count_output"
        snapshot_close failure
        return 1
        ;;
    esac
  done
  if ! snapshot_read; then
    log_line "backup $db failed step=manifest reason=migration_unreadable error=$(reason_of "$tmp_path/snapshot.err")"
    snapshot_close failure
    return 1
  fi
  # Missing or empty migration history fails visibly: a healthy-looking dump
  # must not hide an unknown schema state. The row is read from the same
  # snapshot as the dump and the counts.
  if [[ "$REPLY" == \{* ]]; then
    migration_line=$REPLY
    if ! snapshot_read || [[ "$REPLY" != __READY__ ]]; then
      log_line "backup $db failed step=manifest reason=snapshot_query_incomplete"
      snapshot_close failure
      return 1
    fi
  else
    log_line "backup $db failed step=manifest reason=migration_history_empty"
    snapshot_close failure
    return 1
  fi

  # One 900 s deadline covers snapshot acquisition, counts and dump.
  dump_deadline=$((STEP_TIMEOUT_SECONDS - (SECONDS - SNAP_STARTED_EPOCH)))
  if (( dump_deadline <= 0 )); then
    log_line "backup $db failed step=dump reason=deadline_spent"
    snapshot_close failure
    return 1
  fi
  timeout --signal=TERM --kill-after=10s "${dump_deadline}s" \
    sudo -n docker exec "$db_container" \
    sh -c 'export PGAPPNAME="$2"
      exec pg_dump -Fc --snapshot="$3" -U "$POSTGRES_USER" -d "$1"' \
    sh "$db" "$application_name" "$snapshot_id" 2>"$tmp_path/dump.err" |
    "$age_bin" -r "$AGE_RECIPIENT" -o "$file" 2>"$tmp_path/age.err"
  codes=("${PIPESTATUS[@]}")
  if [[ "${codes[0]}" != 0 || "${codes[1]}" != 0 || ! -s "$file" ]]; then
    log_line "backup $db failed step=dump dump_exit=${codes[0]} encrypt_exit=${codes[1]} error=$(reason_of "$tmp_path/dump.err")"
    snapshot_close failure
    return 1
  fi
  snapshot_close success

  ENCRYPTED_BYTES=$(stat -c %s "$file") || return 1
  local digest index last
  digest=$(sha256sum "$file" | cut -d' ' -f1) || return 1
  ENCRYPTED_SHA256=$digest
  last=$((${#table_lines[@]} - 1))
  {
    printf '{\n'
    printf '  "schema_version": 1,\n'
    printf '  "dump_object": "%s",\n' "$(json_escape "$name")"
    printf '  "restore_point": "%s",\n' "$restore_point"
    printf '  "database": "%s",\n' "$(json_escape "$db")"
    printf '  "host": "%s",\n' "$(json_escape "${AIHUB_BACKUP_HOST:-$(hostname)}")"
    printf '  "encrypted_size_bytes": %s,\n' "$ENCRYPTED_BYTES"
    printf '  "encrypted_sha256": "%s",\n' "$digest"
    printf '  "recipients": ["sha256:%s"],\n' "$(recipient_fingerprint)"
    printf '  "tables": [\n'
    for ((index = 0; index <= last; index++)); do
      printf '    %s%s\n' "${table_lines[index]}" "$([[ $index -lt $last ]] && printf ,)"
    done
    printf '  ],\n'
    printf '  "newest_migration": %s\n' "$migration_line"
    printf '}\n'
  } >"$manifest_plain" || return 1
  "$age_bin" -r "$AGE_RECIPIENT" -o "$manifest_file" "$manifest_plain" 2>"$tmp_path/age.err" || {
    log_line "backup $db failed step=manifest_encrypt error=$(reason_of "$tmp_path/age.err")"
    return 1
  }

  check_shrink_guard "$db" "$ENCRYPTED_BYTES" || return 1

  for prefix in "${prefixes[@]}"; do
    if publish_prefix "$prefix" "$db" "$name" "$manifest"; then
      record_cadence_outcome "$db" "$prefix" success "$stamp_epoch"
    else
      db_ok=false
    fi
  done
  if [[ "$db_ok" == true ]]; then
    persist_shrink_baseline "$db" "$name" ||
      log_line "backup $db failed step=shrink_baseline reason=persist"
    rm -f -- "$file" "$manifest_file" "$manifest_plain"
    log_line "backup $db exit=0 bytes=$ENCRYPTED_BYTES seconds=$((SECONDS - started)) prefixes=$(IFS=,; printf '%s' "${prefixes[*]}") object=$name tables=${#table_lines[@]}"
    return 0
  fi
  log_line "backup $db failed step=publish prefixes=$(IFS=,; printf '%s' "${prefixes[*]}")"
  return 1
}

# A failed publication is a gap the moment it happens, for every prefix the
# run attempted: a later success moves covered_restore_point past it, so
# detection from covered state would never see it (story 30). The hourly gap
# is recorded too, because the same run's hourly success can cover it.
record_failed_run() { # db restore_point_epoch
  local db=$1 epoch=$2 prefix cadence file
  for prefix in "${prefixes[@]}"; do
    cadence=$prefix
    file=$(cadence_state_file "$db" "$cadence")
    [[ -f "$file" ]] || state_set "$file" "activated_at=$(now_epoch)" || return 1
    state_set "$file" "last_failure_at=$(now_epoch)" || return 1
    record_missing_period "$db" "$cadence" "$(period_of_epoch "$cadence" "$epoch")" "$epoch" ||
      return 1
  done
  return 0
}

# A run that fails before it publishes (snapshot, manifest, shrink guard) or
# whose upload fails leaves the same gap; record it now, while the run's own
# Restore point still names the period (story 30).
backup_one_database() { # db
  local db=$1 code=0
  capture_one_database "$db" || code=$?
  if (( code != 0 )) && [[ -n "$STAMP_EPOCH" ]]; then
    record_failed_run "$db" "$STAMP_EPOCH" || log_line "backup $db gap_record_failed"
  fi
  return "$code"
}

# Records every daily and monthly slot whose window has passed since the
# cadence's evidence covered it, on every run. A run that fails before it
# publishes, a skipped slot, and a failed upload all leave the same gap, and a
# later success moves covered_restore_point past it: detecting from covered
# state keeps the gap visible (story 30). A missing hourly run is covered by
# the hourly window on purpose (one skipped hour is still inside the RPO).
record_run_gaps() { # db
  local db=$1 cadence file ref window slot cap count key now
  now=$(now_epoch)
  for cadence in daily monthly; do
    file=$(cadence_state_file "$db" "$cadence")
    [[ -f "$file" ]] || continue
    ref=$(state_get "$file" covered_restore_point) ||
      ref=$(state_get "$file" activated_at) || continue
    [[ "$ref" =~ ^[0-9]+$ ]] || continue
    window=$(cadence_window "$cadence")
    key=$(period_of_epoch "$cadence" "$ref") || continue
    slot=$(next_slot_epoch "$cadence" "$(period_slot "$cadence" "$key")") || continue
    cap=$(cadence_retention "$cadence")
    count=0
    while (( count < cap )); do
      (( slot + window <= now )) || break
      key=$(period_of_epoch "$cadence" "$slot") || break
      record_missing_period "$db" "$cadence" "$key" "$slot" || return 1
      slot=$(next_slot_epoch "$cadence" "$slot") || break
      count=$((count + 1))
    done
  done
}

# shellcheck source=backup-cadence.sh
source "$CADENCE_LIB" || {
  printf 'cannot load the cadence helper: %s\n' "$CADENCE_LIB" >&2
  exit 1
}

# ---- main ----

: >>"$LOG_FILE" || { printf 'cannot write backup log: %s\n' "$LOG_FILE" >&2; exit 1; }
command -v flock >/dev/null 2>&1 || fail flock_unavailable
command -v timeout >/dev/null 2>&1 || fail timeout_unavailable
# shellcheck disable=SC1091
source "$SCRIPT_DIR/restore-point.sh"

if [[ "$MODE" == run || "$MODE" == catch-up ]]; then
  # While a restore fence holds, no dump of a half-restored database (#2436).
  # shellcheck disable=SC1090
  source "$SCRIPT_DIR/../host-jobs/restore-fence-guard.sh"
  aihub_refuse_if_restore_fenced || exit 1
fi

lock_dir="$HOME/.aihub-host-job-locks"
mkdir -p -- "$lock_dir" && chmod 700 "$lock_dir" || fail lock_directory_unavailable
exec 9>"$lock_dir/backup.lock" || fail lock_file_unavailable
# A cron run that loses the race is skipped, not failed. An operator mode must
# not report success without doing its work (a repair that never happened, or
# a lift that claims its backup was taken), so it waits briefly, then fails
# with 75 (EX_TEMPFAIL) and says why.
case "$MODE" in
  run) flock -n 9 || {
      log_line 'backup skipped reason=already_running'
      exit 0
    } ;;
  *) flock -w "$LOCK_WAIT_SECONDS" 9 || {
      printf 'backup lock is held by another run after waiting %ss; retry %s later\n' \
        "$LOCK_WAIT_SECONDS" "$MODE" >&2
      log_line "backup $MODE failed reason=lock_busy"
      exit 75
    } ;;
esac
RUN_EPOCH=$(now_epoch) || fail clock

if [[ "$MODE" == acknowledge ]]; then
  cmd_acknowledge "$@"
  code=$?
  write_cadence_metrics || true
  exit "$code"
fi

load_config

if [[ "$MODE" == repair ]]; then
  setup_rclone
  cmd_repair "$@"
  code=$?
  write_cadence_metrics || true
  exit "$code"
fi

setup_age
setup_rclone
activate_cadences || fail state_directory_unavailable

hour="$(date -u -d "@$RUN_EPOCH" +%H)"
day="$(date -u -d "@$RUN_EPOCH" +%d)"
prefixes=(hourly)
if [[ "$hour" == 00 ]]; then
  prefixes+=(daily)
  [[ "$day" == 01 ]] && prefixes+=(monthly)
fi

if [[ "$MODE" == catch-up ]]; then
  stale= db= file= success=
  for db in "${DATABASES[@]}"; do
    file=$(cadence_state_file "$db" hourly)
    success=$(state_get "$file" last_success_at 2>/dev/null) || success=
    if [[ ! "$success" =~ ^[0-9]+$ ]] ||
      (( $(now_epoch) - success >= CATCH_UP_MAX_AGE_SECONDS )); then
      stale+="$db "
    fi
  done
  if [[ -z "$stale" ]]; then
    log_line 'backup catch_up skipped reason=fresh'
    exit 0
  fi
  log_line "backup catch_up starting reason=stale database=${stale% }"
fi

status=0
for db in "${DATABASES[@]}"; do
  if backup_one_database "$db"; then
    record_run_gaps "$db" || log_line "backup $db missing_period_detection_failed"
  else
    status=1
  fi
done

detect_missing_periods || log_line 'backup missing_period_detection_failed'
if [[ "$status" == 0 ]]; then
  record_job_result success
else
  record_job_result failure
fi
write_cadence_metrics || true
exit "$status"
