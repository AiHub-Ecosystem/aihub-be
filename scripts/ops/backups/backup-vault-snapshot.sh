#!/usr/bin/env bash
# Copies a validated Vault Raft snapshot to the encrypted off-host vault/ prefix.
set -uo pipefail
umask 077

readonly STEP_TIMEOUT_SECONDS=900
readonly MAX_SNAPSHOT_AGE_SECONDS=3600
readonly METRIC_MAX_AGE_SECONDS=90000
readonly CONFIG_FILE=${AIHUB_BACKUP_CONFIG:-$HOME/.aihub-backup.env}
readonly LOG_FILE=${AIHUB_VAULT_BACKUP_LOG:-$HOME/aihub-vault-backup.log}
readonly METRICS_DIR=${AIHUB_HOST_JOB_METRICS_DIR:-$HOME/.aihub-host-job-metrics}
readonly TOOLS_DIR=${AIHUB_BACKUP_TOOLS_DIR:-$HOME/.aihub-backup-tools}
readonly SNAPSHOT_DIR=${AIHUB_VAULT_SNAPSHOT_DIR:-$HOME/wispace-vault/snapshots}
readonly NOW=${AIHUB_BACKUP_NOW:-now}
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"

tmp_path=
age_bin=
rclone_env=
scheduled=false
if (( $# == 1 )) && [[ "$1" == --scheduled ]]; then
  scheduled=true
elif (( $# != 0 )); then
  printf 'usage: %s [--scheduled]\n' "$0" >&2
  exit 2
fi

log_line() {
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$1" >>"$LOG_FILE"
}

record_job_result() {
  local outcome=$1
  [[ "$scheduled" == true ]] || return 0
  {
    printf 'aihub_host_job_last_%s_timestamp_seconds{task="vault-snapshot"} %s\n' \
      "$outcome" "$(date +%s)"
    if [[ "$outcome" == success ]]; then
      printf 'aihub_host_job_max_age_seconds{task="vault-snapshot"} %s\n' \
        "$METRIC_MAX_AGE_SECONDS"
    fi
  } | write_metrics_file "$METRICS_DIR/vault-snapshot-$outcome.prom"
}

fail() {
  log_line "vault-snapshot failed reason=$1" || true
  record_job_result failure || true
  exit 1
}

# shellcheck disable=SC1091
source "$SCRIPT_DIR/backup-shared.sh" || exit 1

cleanup() {
  [[ -z "$tmp_path" ]] || rm -rf -- "$tmp_path"
}
trap cleanup EXIT
trap 'exit 143' TERM INT HUP

if ! command -v flock >/dev/null 2>&1 || ! command -v timeout >/dev/null 2>&1; then
  fail required_command_missing
fi
if ! mkdir -p -- "$HOME/.aihub-host-job-locks" ||
  ! chmod 700 "$HOME/.aihub-host-job-locks"; then
  fail lock_directory_unavailable
fi
exec 9>"$HOME/.aihub-host-job-locks/vault-snapshot.lock" || fail lock_file_unavailable
if ! flock -n 9; then
  log_line 'vault-snapshot skipped reason=already_running' || true
  exit 0
fi

load_r2_config
# Vault snapshots must not use the Postgres rehearsal recipient, whose private
# key is intentionally available to GitHub Actions.
AGE_RECIPIENT=${VAULT_AGE_RECIPIENT:-}
parse_age_recipients
(( ${#age_recipients[@]} >= 2 )) || fail config_missing_second_custodian_recipient

if [[ ! -d "$SNAPSHOT_DIR" ]]; then
  fail snapshot_directory_missing
fi
snapshot_name="$(find "$SNAPSHOT_DIR" -maxdepth 1 -type f -name 'vault-snapshot-*.snap' -printf '%f\n' | LC_ALL=C sort -r | head -n 1)" ||
  fail snapshot_search_failed
[[ -n "$snapshot_name" ]] || fail snapshot_missing
[[ "$snapshot_name" =~ ^vault-snapshot-([0-9]{8})-([0-9]{6})\.snap$ ]] ||
  fail snapshot_name_invalid
snapshot_path="$SNAPSHOT_DIR/$snapshot_name"
[[ -f "$snapshot_path" && ! -L "$snapshot_path" ]] || fail snapshot_file_invalid

date_part=${BASH_REMATCH[1]}
time_part=${BASH_REMATCH[2]}
snapshot_epoch="$(date -u -d "${date_part:0:4}-${date_part:4:2}-${date_part:6:2} ${time_part:0:2}:${time_part:2:2}:${time_part:4:2}" +%s 2>/dev/null)" ||
  fail snapshot_timestamp_invalid
now_epoch="$(date -u -d "$NOW" +%s 2>/dev/null)" || fail clock_invalid
(( snapshot_epoch <= now_epoch && now_epoch - snapshot_epoch <= MAX_SNAPSHOT_AGE_SECONDS )) ||
  fail snapshot_stale
timeout --signal=TERM --kill-after=10s "${STEP_TIMEOUT_SECONDS}s" gzip -t -- "$snapshot_path" >/dev/null 2>&1 ||
  fail snapshot_integrity_check_failed

setup_age
setup_rclone rw
encrypted_path="$tmp_path/$snapshot_name.age"
"$age_bin" "${age_recipient_args[@]}" -o "$encrypted_path" "$snapshot_path" >/dev/null 2>&1 ||
  fail encryption_failed
[[ -s "$encrypted_path" ]] || fail encrypted_snapshot_empty
chmod 600 "$encrypted_path" || fail encrypted_snapshot_permissions

upload_stamp="$(date -u +%Y%m%dT%H%M%SZ)"
object_name="${snapshot_name%.snap}-${upload_stamp}-$$.snap.age"
cp -- "$encrypted_path" "$rclone_data_dir/$object_name" || fail stage_upload_failed
chmod 600 "$rclone_data_dir/$object_name" || fail stage_upload_permissions
remote_object="$(remote_prefix vault "$object_name")"
rclone copyto "/data/$object_name" "$remote_object" >/dev/null 2>&1 || fail upload_failed

local_sha256="$(sha256sum -- "$encrypted_path" | awk '{print $1}')" || fail local_hash_failed
remote_sha256="$(rclone hashsum sha256 "$remote_object" --download 2>/dev/null | awk 'NR == 1 {print $1}')" ||
  fail remote_hash_failed
[[ "$remote_sha256" =~ ^[0-9a-f]{64}$ && "$remote_sha256" == "$local_sha256" ]] ||
  fail remote_hash_mismatch

log_line "vault-snapshot success source=$snapshot_name ciphertext_sha256=${local_sha256:0:16}" ||
  fail log_write_failed
record_job_result success || fail metrics_write_failed
