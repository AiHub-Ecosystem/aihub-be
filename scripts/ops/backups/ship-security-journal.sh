#!/usr/bin/env bash
# Ships bounded, encrypted journal batches from both database tiers.
set -uo pipefail
umask 077

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly APP_DIR="${APP_DIR:-$(cd -- "$SCRIPT_DIR/../../.." && pwd -P)}"
readonly CONFIG_FILE=${AIHUB_BACKUP_CONFIG:-$HOME/.aihub-backup.env}
readonly LOG_FILE=${AIHUB_SECURITY_JOURNAL_LOG:-$HOME/aihub-security-journal.log}
readonly METRICS_DIR=${AIHUB_HOST_JOB_METRICS_DIR:-$HOME/.aihub-host-job-metrics}
readonly TOOLS_DIR=${AIHUB_BACKUP_TOOLS_DIR:-$HOME/.aihub-backup-tools}
readonly LOCK_FILE=${AIHUB_SECURITY_JOURNAL_LOCK:-$HOME/.aihub-host-job-locks/security-journal.lock}
readonly STEP_TIMEOUT_SECONDS=45
readonly LOCK_WAIT_SECONDS=10
readonly FLUSH_DEADLINE_SECONDS=${AIHUB_SECURITY_JOURNAL_FLUSH_DEADLINE_SECONDS:-60}
readonly BATCH_SIZE=500
readonly IDS_SQL="$SCRIPT_DIR/security-journal-select.sql"
readonly PAYLOAD_SQL="$SCRIPT_DIR/security-journal-payload.sql"
readonly MARK_SQL="$SCRIPT_DIR/security-journal-mark.sql"
readonly PRUNE_SQL="$SCRIPT_DIR/security-journal-prune.sql"
readonly OLDEST_SQL="$SCRIPT_DIR/security-journal-oldest.sql"
readonly JOURNAL_DATABASES=(aihub aihub_sandbox)

MODE=${1:-run}
[[ "$MODE" == run || "$MODE" == flush ]] || { printf 'usage: %s [flush]\n' "$0" >&2; exit 2; }
readonly MODE
tmp_path=
age_bin=
rclone_env=
db_container=
overall=0
trap '[[ -z "$tmp_path" ]] || rm -rf -- "$tmp_path"' EXIT
trap 'exit 143' TERM INT HUP

log_line() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$1" >>"$LOG_FILE"; }
fail() {
  log_line "security-journal failed reason=$1"
  declare -F record_result >/dev/null && record_result failure || true
  exit 1
}
source "$SCRIPT_DIR/backup-shared.sh" || fail shared_config_unavailable

record_result() {
  local outcome=$1 job_file="$METRICS_DIR/security-journal-$1.prom" db oldest
  for db in "${JOURNAL_DATABASES[@]}"; do
    [[ -n "$db_container" ]] || continue
    oldest=$(query_oldest "$db" 2>/dev/null) || {
      [[ "$outcome" != success ]] || return 1
      continue
    }
    if [[ -n "$oldest" ]]; then
      printf 'aihub_security_journal_oldest_unshipped_timestamp_seconds{database="%s"} %s\n' "$db" "$oldest" |
        write_metrics_file "$METRICS_DIR/security-journal-oldest-$db.prom" || return 1
    else
      : | write_metrics_file "$METRICS_DIR/security-journal-oldest-$db.prom" || return 1
    fi
  done
  {
    printf 'aihub_host_job_last_%s_timestamp_seconds{task="security-journal"} %s\n' "$outcome" "$(date +%s)"
    [[ "$outcome" != success ]] || printf 'aihub_host_job_max_age_seconds{task="security-journal"} 300\n'
  } | write_metrics_file "$job_file"
}

run_psql() { # db sql-file [psql variables]
  local db=$1 sql=$2
  shift 2
  timeout --signal=TERM --kill-after=3s "${STEP_TIMEOUT_SECONDS}s" \
    sudo -n docker exec -i "$db_container" sh -c \
    'db=$1; shift; exec psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$db" "$@"' \
    sh "$db" "$@" <"$sql"
}

query_oldest() { run_psql "$1" "$OLDEST_SQL"; }

ship_database() { # db
  local db=$1 ids_csv id object stamp encrypted count selected random
  local -a ids=()
  while :; do
    selected=$(run_psql "$db" "$IDS_SQL" -v "batch_size=$BATCH_SIZE" 2>/dev/null) || {
      log_line "security-journal database=$db failed step=select error=query_failed"
      return 1
    }
    ids=()
    [[ -n "$selected" ]] && mapfile -t ids <<<"$selected"
    (( ${#ids[@]} > 0 )) || break
    for id in "${ids[@]}"; do
      [[ "$id" =~ ^sj_[0-9A-HJKMNP-TV-Z]{26}$ ]] || {
        log_line "security-journal database=$db failed step=ids error=invalid_id"
        return 1
      }
    done
    if [[ "$MODE" == flush ]] && (( SECONDS >= flush_deadline )); then
      log_line "security-journal database=$db failed step=deadline error=rows_remain"
      return 1
    fi
    ids_csv=$(IFS=,; printf '%s' "${ids[*]}")
    stamp=$(timeout 5s date -u +%Y%m%dT%H%M%SZ) || return 1
    random=$(timeout 5s od -An -N8 -tx1 /dev/urandom | tr -d ' \n') || return 1
    object="$stamp-$random.jsonl.age"
    encrypted="$tmp_path/$db-$object"
    count=${#ids[@]}
    if ! run_psql "$db" "$PAYLOAD_SQL" -v "ids=$ids_csv" 2>/dev/null |
      awk -v expected="$count" 'NF { print; count++ } END { if (count != expected) exit 1 }' |
      timeout --signal=TERM --kill-after=3s 30s "$age_bin" "${age_recipient_args[@]}" -o "$encrypted" 2>/dev/null; then
      rm -f -- "$encrypted"
      log_line "security-journal database=$db failed step=encrypt error=payload_or_encryption_failed"
      return 1
    fi
    if ! rclone copyto "/data/$(basename -- "$encrypted")" \
      "$(remote_prefix journal "$db")/$object" >/dev/null 2>&1; then
      log_line "security-journal database=$db failed step=upload error=upload_failed"
      return 1
    fi
    if ! run_psql "$db" "$MARK_SQL" -v "ids=$ids_csv" >/dev/null 2>&1; then
      log_line "security-journal database=$db failed step=mark error=mark_failed object=$object"
      return 1
    fi
    log_line "security-journal database=$db uploaded rows=$count object=$object"
    rm -f -- "$encrypted"
  done
  run_psql "$db" "$PRUNE_SQL" >/dev/null 2>&1 || {
    log_line "security-journal database=$db failed step=prune error=prune_failed"
    return 1
  }
}

mkdir -p -- "$(dirname -- "$LOCK_FILE")" || fail lock_directory_unavailable
exec 9>"$LOCK_FILE" || fail lock_file_unavailable
if [[ "$MODE" == run ]]; then
  flock -n 9 || exit 0
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/../host-jobs/restore-fence-guard.sh"
  aihub_refuse_if_restore_fenced || { record_result failure || true; exit 1; }
else
  flock -w "$LOCK_WAIT_SECONDS" 9 || fail lock_busy
fi

flush_deadline=0
if [[ "$MODE" == flush ]]; then
  [[ "$FLUSH_DEADLINE_SECONDS" =~ ^[0-9]+$ ]] || fail config_invalid_SECURITY_JOURNAL_FLUSH_DEADLINE_SECONDS
  flush_deadline=$((SECONDS + 10#$FLUSH_DEADLINE_SECONDS))
fi
load_config
setup_rclone
setup_age
[[ -x "$age_bin" ]] || fail age_unavailable

for database in "${JOURNAL_DATABASES[@]}"; do
  ship_database "$database" || {
    log_line "security-journal database=$database failed error=database_job_failed"
    overall=1
  }
done
if (( overall == 0 )); then
  record_result success || {
    overall=1
    record_result failure || true
  }
else
  record_result failure || true
fi
exit "$overall"
