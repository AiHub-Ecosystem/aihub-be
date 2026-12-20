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
#   backup-postgres.sh repair <db> <cadence> <period>
#   backup-postgres.sh acknowledge <db> <cadence> <period> --reason <text>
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
readonly STEP_TIMEOUT_SECONDS=900
readonly CONFIG_FILE=${AIHUB_BACKUP_CONFIG:-$HOME/.aihub-backup.env}
readonly LOG_FILE=${AIHUB_BACKUP_LOG:-$HOME/aihub-postgres-backup.log}
readonly METRICS_DIR=${AIHUB_HOST_JOB_METRICS_DIR:-$HOME/.aihub-host-job-metrics}
# Independent windows per cadence (#2451): hourly is two missed hours plus 20
# minutes, daily one cadence plus two hours, monthly one cadence plus 32 hours.
readonly HOURLY_MAX_AGE_SECONDS=8400
readonly DAILY_MAX_AGE_SECONDS=93600
readonly MONTHLY_MAX_AGE_SECONDS=2764800
# A catch-up runs only when hourly evidence is older than this.
readonly CATCH_UP_MAX_AGE_SECONDS=3600
readonly TOOLS_DIR=${AIHUB_BACKUP_TOOLS_DIR:-$HOME/.aihub-backup-tools}
readonly STATE_DIR=${AIHUB_BACKUP_STATE_DIR:-$HOME/.aihub-backup-state}
# Tests pin the clock; production uses the current time.
readonly NOW=${AIHUB_BACKUP_NOW:-now}
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly APP_DIR="${APP_DIR:-$(cd -- "$SCRIPT_DIR/../../.." && pwd -P)}"
readonly SNAPSHOT_SQL="$SCRIPT_DIR/backup-snapshot.sql"

MODE=run
case "${1:-}" in
  repair | acknowledge | catch-up)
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
      printf 'aihub_host_job_max_age_seconds{task="postgres-backup"} %s\n' "$HOURLY_MAX_AGE_SECONDS"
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

cadence_state_file() { printf '%s/cadence/%s-%s.state' "$STATE_DIR" "$1" "$2"; }
missing_record_file() { printf '%s/missing/%s-%s-%s.state' "$STATE_DIR" "$1" "$2" "$3"; }

cadence_window() {
  case "$1" in
    hourly) printf '%s' "$HOURLY_MAX_AGE_SECONDS" ;;
    daily) printf '%s' "$DAILY_MAX_AGE_SECONDS" ;;
    monthly) printf '%s' "$MONTHLY_MAX_AGE_SECONDS" ;;
  esac
}

cadence_retention() {
  case "$1" in
    hourly) printf 48 ;;
    daily) printf 30 ;;
    monthly) printf 12 ;;
  esac
}

period_format() {
  case "$1" in
    hourly) printf '%%Y%%m%%dT%%H' ;;
    daily) printf '%%Y-%%m-%%d' ;;
    monthly) printf '%%Y-%%m' ;;
  esac
}

# The first scheduled slot strictly after the point evidence covers.
first_slot_after() { # cadence epoch
  local floor
  case "$1" in
    hourly)
      floor=$(date -u -d "@$2" +%FT%H:00:00Z)
      date -u -d "$floor +1 hour" +%FT%H:00:00Z
      ;;
    daily)
      floor=$(date -u -d "@$2" +%FT00:00:00Z)
      date -u -d "$floor +1 day" +%FT00:00:00Z
      ;;
    monthly)
      floor=$(date -u -d "@$2" +%Y-%m-01T00:00:00Z)
      date -u -d "$floor +1 month" +%FT00:00:00Z
      ;;
  esac
}

next_slot() { # cadence slot iso
  case "$1" in
    hourly) date -u -d "$2 +1 hour" +%FT%H:00:00Z ;;
    daily) date -u -d "$2 +1 day" +%FT00:00:00Z ;;
    monthly) date -u -d "$2 +1 month" +%FT01:00:00Z ;;
  esac
}

# Every scheduled slot whose window passed without evidence becomes one
# missing-period record, capped by retention so a long outage stays bounded.
# Records are never rewritten: repaired and acknowledged ones keep their
# outcome after newer successes, so a newer backup cannot rewrite history.
detect_missing_periods() {
  local db cadence file window ref slot_epoch step cap count key record now
  now=$(now_epoch)
  for db in "${DATABASES[@]}"; do
    for cadence in hourly daily monthly; do
      file=$(cadence_state_file "$db" "$cadence")
      [[ -f "$file" ]] || continue
      window=$(cadence_window "$cadence")
      ref=$(state_get "$file" covered_restore_point) ||
        ref=$(state_get "$file" activated_at) || continue
      [[ "$ref" =~ ^[0-9]+$ ]] || continue
      slot_epoch=$(date -u -d "$(first_slot_after "$cadence" "$ref")" +%s) || continue
      case "$cadence" in
        hourly) step=3600 ;;
        daily) step=86400 ;;
        monthly) step= ;;
      esac
      cap=$(cadence_retention "$cadence")
      count=0
      while (( count < cap )); do
        (( slot_epoch + window <= now )) || break
        key=$(date -u -d "@$slot_epoch" +"$(period_format "$cadence")") || break
        record=$(missing_record_file "$db" "$cadence" "$key")
        if [[ ! -e "$record" ]]; then
          state_set "$record" status=missing "first_seen=$now" "expected_at=$slot_epoch" ||
            return 1
          log_line "backup $db cadence=$cadence missing_period=$key"
        fi
        if [[ -n "$step" ]]; then
          slot_epoch=$((slot_epoch + step))
        else
          slot_epoch=$(date -u -d "@$slot_epoch +1 month" +%s) || break
        fi
        count=$((count + 1))
      done
    done
  done
}

record_cadence_outcome() { # db cadence success|failure [restore_point_epoch]
  local file
  file=$(cadence_state_file "$1" "$2")
  if [[ ! -f "$file" ]]; then
    state_set "$file" "activated_at=$(now_epoch)" || return 1
  fi
  if [[ "$3" == success ]]; then
    state_set "$file" "last_success_at=$(now_epoch)" "covered_restore_point=$4"
  else
    state_set "$file" "last_failure_at=$(now_epoch)"
  fi
}

# Bounded labels only (two databases, three cadences); the per-period detail
# stays in STATE_DIR for the operator.
write_cadence_metrics() {
  local db cadence file key value metric record count tmp
  tmp="$METRICS_DIR/postgres-backup-cadence.prom.tmp"
  mkdir -p -- "$METRICS_DIR" && chmod 755 "$METRICS_DIR" || return 1
  {
    for cadence in hourly daily monthly; do
      printf 'aihub_backup_cadence_max_age_seconds{cadence="%s"} %s\n' \
        "$cadence" "$(cadence_window "$cadence")"
    done
    for db in "${DATABASES[@]}"; do
      for cadence in hourly daily monthly; do
        file=$(cadence_state_file "$db" "$cadence")
        if [[ -f "$file" ]]; then
          for key in activated_at last_success_at covered_restore_point last_failure_at; do
            value=$(state_get "$file" "$key") || continue
            [[ "$value" =~ ^[0-9]+$ ]] || continue
            case "$key" in
              activated_at) metric=aihub_backup_cadence_activated_timestamp_seconds ;;
              last_success_at) metric=aihub_backup_cadence_last_success_timestamp_seconds ;;
              covered_restore_point) metric=aihub_backup_cadence_covered_restore_point_seconds ;;
              last_failure_at) metric=aihub_backup_cadence_last_failure_timestamp_seconds ;;
            esac
            printf '%s{cadence="%s",database="%s"} %s\n' "$metric" "$cadence" "$db" "$value"
          done
        fi
        count=0
        for record in "$STATE_DIR/missing/$db-$cadence-"*.state; do
          [[ -e "$record" ]] || continue
          [[ "$(state_get "$record" status)" == missing ]] && count=$((count + 1))
        done
        printf 'aihub_backup_cadence_missing_periods{cadence="%s",database="%s"} %s\n' \
          "$cadence" "$db" "$count"
      done
    done
  } >"$tmp" && chmod 644 "$tmp" && mv -f -- "$tmp" "$METRICS_DIR/postgres-backup-cadence.prom" || {
    rm -f -- "$tmp"
    log_line 'backup metrics_write_failed outcome=cadence'
    return 1
  }
}

activate_cadences() {
  local db cadence file
  for db in "${DATABASES[@]}"; do
    for cadence in hourly daily monthly; do
      file=$(cadence_state_file "$db" "$cadence")
      [[ -f "$file" ]] || state_set "$file" "activated_at=$(now_epoch)" || return 1
    done
  done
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

# The newest hourly dump that has its matching manifest, as "<object> <manifest>".
newest_remote_pair() { # db prefix
  local db=$1 prefix=$2 dump manifest
  while IFS= read -r dump; do
    [[ -n "$dump" ]] || continue
    manifest=${dump%.dump.age}.manifest.age
    if remote_has "$(remote_prefix "$prefix" "$db")/$manifest"; then
      printf '%s %s' "$dump" "$manifest"
      return 0
    fi
  done < <(rclone lsf --files-only "$(remote_prefix "$prefix" "$db")/" 2>/dev/null |
    grep -E '\.dump\.age$' | sort -r)
  return 1
}

# ---- snapshot session ----

snapshot_open() { # db application_name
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
}

# ---- shrink guard ----

# Consumes the one-run override: the line leaves the mode-0600 config
# atomically, so a retry cannot spend it again. Called only after the lock and
# fence checks and only when the guard would otherwise fail.
consume_shrink_override() { # db
  local target reason tmp
  [[ -n "${AIHUB_BACKUP_SHRINK_OVERRIDE:-}" ]] || return 1
  target=${AIHUB_BACKUP_SHRINK_OVERRIDE%%:*}
  reason=${AIHUB_BACKUP_SHRINK_OVERRIDE#*:}
  [[ "$target" == "$1" && -n "$reason" ]] || return 1
  tmp="$CONFIG_FILE.tmp.$$"
  awk '!/^[[:space:]]*(export[[:space:]]+)?AIHUB_BACKUP_SHRINK_OVERRIDE=/' "$CONFIG_FILE" >"$tmp" &&
    chmod 600 "$tmp" && mv -f -- "$tmp" "$CONFIG_FILE" || {
    rm -f -- "$tmp"
    return 1
  }
  unset AIHUB_BACKUP_SHRINK_OVERRIDE
  printf '%s' "$reason"
}

# Sets SHRINK_BASELINE (the baseline to persist after a complete hourly pair).
# Fails before publication when the encrypted dump is strictly below half the
# previous accepted size; exactly half stays admissible. The baseline advances
# only after a complete hourly pair.
check_shrink_guard() { # db encrypted_bytes
  local db=$1 bytes=$2 file="$STATE_DIR/shrink/$1" baseline prior reason
  if [[ -f "$file" ]]; then
    baseline=$(sed -n 's/^baseline=//p' "$file" | head -n 1)
    if [[ ! "$baseline" =~ ^[0-9]+$ ]]; then
      log_line "backup $db failed step=shrink_guard reason=baseline_corrupt"
      return 1
    fi
    if (( 2 * bytes < baseline )); then
      if reason=$(consume_shrink_override "$db"); then
        log_line "backup $db shrink_override used database=$db reason=$reason previous_bytes=$baseline current_bytes=$bytes"
      else
        log_line "backup $db failed step=shrink_guard reason=below_half previous_bytes=$baseline current_bytes=$bytes"
        return 1
      fi
    fi
    SHRINK_BASELINE=$bytes
    return 0
  fi
  # First run: bootstrap from the newest complete prior hourly pair when it is
  # readable, or record the bootstrap explicitly. Either way the first pair is
  # not compared, so a rollout cannot create a false shrink failure.
  if prior=$(newest_remote_pair "$db" hourly) &&
    baseline=$(remote_bytes "$(remote_prefix hourly "$db")/${prior%% *}"); then
    log_line "backup $db shrink_baseline initialized bytes=$baseline source=prior_hourly"
  else
    log_line "backup $db shrink_baseline bootstrap bytes=$bytes reason=no_prior_evidence"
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
# dump fails, and a retained dump must match the local ciphertext size before
# its manifest is filled in. Returns 0 only for a complete pair.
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
  elif [[ "$manifest_exists" == false ]] &&
    [[ "$(remote_bytes "$target_dump")" != "${ENCRYPTED_BYTES:-}" ]]; then
    log_line "backup $db failed step=publish prefix=$prefix reason=dump_size_mismatch"
    return 1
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

backup_one_database() { # db
  local db=$1 scope=production application_name name manifest manifest_plain
  local file manifest_file restore_point started=$SECONDS snapshot_id migration_line=
  local -a table_lines=() codes=()
  local prefix db_ok=true
  [[ "$db" == aihub_sandbox ]] && scope=sandbox
  application_name="aihub-be:$scope:backup"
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

  timeout --signal=TERM --kill-after=10s "${STEP_TIMEOUT_SECONDS}s" \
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
      record_cadence_outcome "$db" "$prefix" failure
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

# ---- operator subcommands ----

parse_period() { # cadence period
  case "$1" in
    hourly) [[ "$2" =~ ^[0-9]{8}T[0-9]{2}$ ]] ;;
    daily) [[ "$2" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] ;;
    monthly) [[ "$2" =~ ^[0-9]{4}-[0-9]{2}$ ]] ;;
    *) return 1 ;;
  esac
}

require_missing_record() { # db cadence period
  local record
  record=$(missing_record_file "$1" "$2" "$3")
  [[ -f "$record" ]] || {
    printf 'no missing period recorded for %s %s %s\n' "$1" "$2" "$3" >&2
    return 1
  }
  [[ "$(state_get "$record" status)" == missing ]] || {
    printf 'missing period %s %s %s is already %s\n' "$1" "$2" "$3" \
      "$(state_get "$record" status)" >&2
    return 1
  }
}

cmd_acknowledge() { # db cadence period --reason text
  local db=${1:-} cadence=${2:-} period=${3:-} reason=
  if [[ "${4:-}" == --reason ]]; then
    shift 4
    reason=$*
  fi
  if [[ -z "$reason" ]]; then
    printf 'usage: %s acknowledge <db> <hourly|daily|monthly> <period> --reason <text>\n' "$0" >&2
    return 2
  fi
  parse_period "$cadence" "$period" || {
    printf 'invalid cadence or period\n' >&2
    return 2
  }
  require_missing_record "$db" "$cadence" "$period" || return 1
  reason=${reason//$'\n'/ }
  state_set "$(missing_record_file "$db" "$cadence" "$period")" \
    status=acknowledged "acknowledged_at=$(now_epoch)" "reason=$reason" || return 1
  log_line "backup $db cadence=$cadence period=$period acknowledged reason=$reason"
  printf 'acknowledged %s %s %s: %s\n' "$db" "$cadence" "$period" "$reason"
}

# The hourly pair whose Restore point falls in the period's slot.
find_pair_for_period() { # db cadence period
  local db=$1 cadence=$2 period=$3 dump manifest epoch slot slot_end
  slot=$(period_slot_iso "$cadence" "$period") || return 1
  slot=$(date -u -d "$slot" +%s) || return 1
  slot_end=$(date -u -d "$(next_slot "$cadence" "$(period_slot_iso "$cadence" "$period")")" +%s) || return 1
  while IFS= read -r dump; do
    [[ -n "$dump" ]] || continue
    manifest=${dump%.dump.age}.manifest.age
    remote_has "$(remote_prefix hourly "$db")/$manifest" || continue
    epoch=$(aihub_restore_point_epoch "$dump") || continue
    if (( epoch >= slot && epoch < slot_end )); then
      printf '%s %s' "$dump" "$manifest"
      return 0
    fi
  done < <(rclone lsf --files-only "$(remote_prefix hourly "$db")/" 2>/dev/null |
    grep -E '\.dump\.age$' | sort -r)
  return 1
}

period_slot_iso() { # cadence period
  case "$1" in
    hourly) printf '%s-%s-%sT%s:00:00Z' "${2:0:4}" "${2:4:2}" "${2:6:2}" "${2:9:2}" ;;
    daily) printf '%sT00:00:00Z' "$2" ;;
    monthly) printf '%s-01T00:00:00Z' "$2" ;;
  esac
}

# Repairs a period from its original retained hourly pair, never from a later
# dump. The pair's contents are validated by the Restore rehearsal (#2454),
# since this host cannot decrypt them.
cmd_repair() { # db cadence period
  local db=${1:-} cadence=${2:-} period=${3:-} pair object manifest restore_epoch file covered record
  parse_period "$cadence" "$period" || {
    printf 'invalid cadence or period\n' >&2
    return 2
  }
  require_missing_record "$db" "$cadence" "$period" || return 1
  pair=$(find_pair_for_period "$db" "$cadence" "$period") || {
    printf 'no retained hourly pair covers %s %s %s\n' "$db" "$cadence" "$period" >&2
    return 1
  }
  object=${pair%% *}
  manifest=${pair##* }
  restore_epoch=$(aihub_restore_point_epoch "$object") || {
    printf 'selected pair %s has no Restore point\n' "$object" >&2
    return 1
  }
  if ! rclone copyto "$(remote_prefix hourly "$db")/$object" \
    "$(remote_prefix "$cadence" "$db")/$object" 2>"$tmp_path/repair.err"; then
    printf 'could not copy the original dump: %s\n' "$(reason_of "$tmp_path/repair.err")" >&2
    return 1
  fi
  if ! rclone copyto "$(remote_prefix hourly "$db")/$manifest" \
    "$(remote_prefix "$cadence" "$db")/$manifest" 2>"$tmp_path/repair.err"; then
    printf 'could not copy the original manifest: %s\n' "$(reason_of "$tmp_path/repair.err")" >&2
    return 1
  fi
  record=$(missing_record_file "$db" "$cadence" "$period")
  state_set "$record" status=repaired "repaired_at=$(now_epoch)" \
    "restore_point=$restore_epoch" "object=$object" || return 1
  # The actual operation time is now; the covered Restore point stays the
  # pair's, so a late repair cannot make an old snapshot look fresh.
  file=$(cadence_state_file "$db" "$cadence")
  state_set "$file" "last_success_at=$(now_epoch)"
  covered=$(state_get "$file" covered_restore_point) || covered=0
  if (( restore_epoch > covered )); then
    state_set "$file" "covered_restore_point=$restore_epoch"
  fi
  log_line "backup $db cadence=$cadence period=$period repaired object=$object restore_point=$(date -u -d "@$restore_epoch" +%FT%TZ)"
  printf 'repaired %s %s %s from %s\n' "$db" "$cadence" "$period" "$object"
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
if ! flock -n 9; then
  log_line 'backup skipped reason=already_running'
  exit 0
fi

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

stamp="$(date -u -d "$NOW" +%Y%m%dT%H%M%SZ)" || fail clock
stamp_epoch="$(date -u -d "$NOW" +%s)" || fail clock
hour="$(date -u -d "$NOW" +%H)"
day="$(date -u -d "$NOW" +%d)"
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
  if ! backup_one_database "$db"; then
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
