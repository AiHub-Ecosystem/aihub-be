#!/usr/bin/env bash
# Forced-command receiver for one restricted authorized_keys entry (#2454).
# Records restore-rehearsal and backup-bucket-rules outcomes into the
# node-exporter textfile collector directory so AIHUBScheduledJobFailed and
# AIHUBScheduledJobMissed apply without giving the workflow shell access.
#
#   command="/path/to/record-restore-rehearsal.sh",restrict ssh-ed25519 ...
#
# Never evaluates SSH_ORIGINAL_COMMAND; only exact fixed strings are accepted.
set -uo pipefail
umask 077

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly METRICS_DIR=${AIHUB_HOST_JOB_METRICS_DIR:-$HOME/.aihub-host-job-metrics}
readonly LOG_FILE=${AIHUB_REHEARSAL_RECORD_LOG:-$HOME/aihub-restore-rehearsal-record.log}
# shellcheck disable=SC1091
source "$SCRIPT_DIR/backup-shared.sh" || exit 1

original_command=${SSH_ORIGINAL_COMMAND:-}
task=
outcome=
max_age_seconds=

case "$original_command" in
  true)
    # scripts/ci/deploy/route-ssh-through-tunnel.sh proves the tunnel by
    # running `true` over SSH; accept it as a no-op with no metric or log write.
    exit 0
    ;;
  'restore-rehearsal success')
    task=restore-rehearsal
    outcome=success
    # 8 days: weekly schedule plus one day for runner delays or retries.
    max_age_seconds=691200
    ;;
  'restore-rehearsal failure')
    task=restore-rehearsal
    outcome=failure
    ;;
  'backup-bucket-rules success')
    task=backup-bucket-rules
    outcome=success
    # 2 days: daily schedule; GitHub can start a scheduled workflow hours late.
    max_age_seconds=172800
    ;;
  'backup-bucket-rules failure')
    task=backup-bucket-rules
    outcome=failure
    ;;
  *)
    printf 'rejected SSH_ORIGINAL_COMMAND\n' >&2
    exit 2
    ;;
esac

epoch="$(date +%s)"
{
  printf 'aihub_host_job_last_%s_timestamp_seconds{task="%s"} %s\n' "$outcome" "$task" "$epoch"
  if [[ "$outcome" == success ]]; then
    printf 'aihub_host_job_max_age_seconds{task="%s"} %s\n' "$task" "$max_age_seconds"
  fi
} | write_metrics_file "$METRICS_DIR/$task-$outcome.prom" || {
  printf 'cannot write rehearsal metrics file\n' >&2
  exit 1
}

printf '%s %s outcome=%s\n' "$(date -u +%FT%TZ)" "$task" "$outcome" >>"$LOG_FILE" || {
  printf 'cannot append rehearsal record log\n' >&2
  exit 1
}
