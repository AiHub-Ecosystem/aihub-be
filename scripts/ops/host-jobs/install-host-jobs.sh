#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

APP_DIR=${APP_DIR:?APP_DIR is required}
APP_DIR="$(cd -- "$APP_DIR" && pwd -P)"
if [[ ! "$APP_DIR" =~ ^/[A-Za-z0-9_./\ -]+$ ]]; then
  printf 'APP_DIR contains characters that cron cannot safely represent\n' >&2
  exit 1
fi

command=${1:-install}
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# While a restore fence holds, install/restore refuse so a CD release cannot
# re-enable the schedule mid-restore; suspend stays allowed (#2436).
# shellcheck disable=SC1090
source "$SCRIPT_DIR/restore-fence-guard.sh"
if [[ "$command" == install || "$command" == restore ]]; then
  aihub_refuse_if_restore_fenced || exit 1
fi
candidate_dir="$APP_DIR/.aihub-host-jobs-candidate"
candidate_wrapper="$candidate_dir/host-scheduled-job.sh"
candidate_template="$candidate_dir/aihub.crontab"
wrapper="$APP_DIR/scripts/ops/host-jobs/host-scheduled-job.sh"
template="$APP_DIR/ops/host-jobs/aihub.crontab"
state_dir="$APP_DIR/.aihub-host-jobs-state"
metrics_dir=${AIHUB_HOST_JOB_METRICS_DIR:-$HOME/.aihub-host-job-metrics}
suspension_metric="$metrics_dir/host-jobs-suspended.prom"
expected_metrics="$metrics_dir/host-jobs-expected.prom"
expected_metrics_next=
# Keep these windows aligned with the max_age_seconds values in the task
# wrappers; this file exists before any individual task has succeeded.
expected_jobs=(
  'quota 90000' 'prune 90000' 'report 8400' 'ttl-audit 90000'
  'avatar-sweep 90000' 'chart-upload-sweep 3000' 'end-user-erase-sweep 3000'
  'speaking-upload-sweep 90000' 'notification-sweep 90000'
  'registration-sweep 90000' 'idempotency-cleanup 90000'
  'postgres-backup 8400' 'security-journal 300' 'container-watchdog 300'
)
tmp_dir="$(mktemp -d)"
trap 'rm -rf -- "$tmp_dir"' EXIT
current="$tmp_dir/current"
filtered="$tmp_dir/filtered"
next="$tmp_dir/next"
readback="$tmp_dir/readback"
had_crontab=false

read_crontab() {
  if LC_ALL=C crontab -l >"$current" 2>"$tmp_dir/crontab.err"; then
    had_crontab=true
  else
    local code=$?
    if [[ "$code" != 1 || -s "$current" || $(<"$tmp_dir/crontab.err") != "no crontab for $(id -un)" ]]; then
      printf 'cannot read the current crontab; inspect crontab -l before retrying\n' >&2
      return "$code"
    fi
    had_crontab=false
  fi
}

filter_managed_crontab() {
  awk -v managed="${3:-/dev/null}" '
    /^# BEGIN AIHUB MANAGED JOBS$/ {
      if (inside || seen_begin) invalid = 1
      seen_begin = 1
      inside = 1
    }
    /^# END AIHUB MANAGED JOBS$/ {
      if (!inside || seen_end) invalid = 1
      seen_end = 1
      inside = 0
      print > managed
      next
    }
    inside || /\/aihub-(ops-job|avatar-sweep)\.sh([[:space:]]|$)/ { print > managed; next }
    { print }
    END { if (inside || invalid) exit 1 }
  ' "$1" >"$2" || {
    printf 'inspect the crontab for malformed AIHUB markers before retrying\n' >&2
    return 1
  }
}

# Writes the lines kept from the existing crontab, then one separator line.
# Trailing blank lines are dropped first; otherwise every suspend and every
# install would add one more.
write_kept_lines() {
  awk 'NF { while (blanks > 0) { print ""; blanks-- } print; next } { blanks++ }' \
    "$filtered" >"$next" || return 1
  if [[ -s "$next" ]]; then
    printf '\n' >>"$next"
  fi
}

verify_crontab() {
  crontab -l >"$readback" || return 1
  cmp -s "$1" "$readback"
}

record_suspension() {
  [[ -e "$suspension_metric" ]] && return 0
  mkdir -p -- "$metrics_dir" && chmod 755 "$metrics_dir" || return 1
  local now tmp
  now=${1:-$(date +%s)}
  tmp="$suspension_metric.tmp"
  {
    printf 'aihub_host_jobs_suspended{reason="deployment"} 1\n'
    printf 'aihub_host_jobs_suspended_since_timestamp_seconds %s\n' "$now"
  } >"$tmp" && chmod 644 "$tmp" && mv -f -- "$tmp" "$suspension_metric" || {
    rm -f -- "$tmp"
    return 1
  }
}

clear_suspension() {
  rm -f -- "$suspension_metric" "$suspension_metric.tmp"
}

invalid_suspension_state() {
  printf 'saved AIHUB host-job suspension state is invalid at %s; inspect the saved backup before manual recovery\n' \
    "$state_dir" >&2
  return 1
}

validate_suspension_state() {
  [[ -d "$state_dir" && ! -L "$state_dir" &&
    -f "$state_dir/crontab" && ! -L "$state_dir/crontab" ]] || {
    invalid_suspension_state
    return 1
  }
  if [[ -e "$state_dir/crontab-present" || -L "$state_dir/crontab-present" ]]; then
    [[ -f "$state_dir/crontab-present" && ! -L "$state_dir/crontab-present" &&
      ! -s "$state_dir/crontab-present" ]] || {
      invalid_suspension_state
      return 1
    }
  elif [[ -s "$state_dir/crontab" ]]; then
    invalid_suspension_state
    return 1
  fi
}

restore_suspended_crontab() {
  local saved="$state_dir/crontab" managed="$tmp_dir/managed" live="$tmp_dir/live"
  filter_managed_crontab "$saved" "$filtered" "$managed" || return 1
  write_kept_lines || return 1
  read_crontab || return 1
  local unchanged=false
  if [[ $had_crontab == true ]] && cmp -s "$current" "$next"; then unchanged=true; fi
  if [[ ${1:-} == --if-unchanged && $unchanged == false ]]; then
    printf 'crontab changed during rollback; inspect the saved schedule before restoring AIHUB jobs\n' >&2
    return 1
  fi
  # A failed suspend may have left the original schedule in place.
  if [[ -f "$state_dir/crontab-present" ]] && cmp -s "$current" "$saved"; then
    return 0
  fi
  filter_managed_crontab "$current" "$filtered" || return 1
  if ! cmp -s "$current" "$filtered" ||
    grep -Eq '^[[:space:]]*# *(BEGIN|END) AIHUB MANAGED JOBS' "$current" ||
    grep -Fq -- "$wrapper" "$current"; then
    printf 'inspect conflicting live AIHUB jobs and the saved schedule before retrying restore\n' >&2
    return 1
  fi
  if [[ $unchanged == true ]]; then
    # Preserve the original placement only when the suspended schedule is unchanged.
    cp "$saved" "$next" || return 1
  elif [[ -s "$managed" ]]; then
    cat "$current" "$managed" >"$next" || return 1
  else
    return 0
  fi

  # Narrow the race with other writers. crontab has no conditional replace.
  local present=$had_crontab
  mv "$current" "$live" || return 1
  read_crontab || return 1
  if [[ $present != "$had_crontab" ]] || ! cmp -s "$live" "$current"; then
    printf 'crontab changed during restore; inspect live jobs and retry when edits stop\n' >&2
    return 1
  fi
  if [[ -f "$state_dir/crontab-present" ]]; then
    resumed_at=$(date +%s) || return 1
    crontab "$next" && verify_crontab "$next"
  elif [[ $had_crontab == true ]]; then
    # Only remove the empty crontab created by suspend.
    [[ ! -s "$current" ]] && crontab -r && read_crontab && [[ $had_crontab == false ]]
  fi
}

drain_host_jobs() {
  command -v pgrep >/dev/null || {
    printf 'pgrep is required to drain scheduled host jobs before deployment\n' >&2
    return 1
  }
  local app_dir_pattern="${APP_DIR//./\\.}"
  local job_pattern="$app_dir_pattern/scripts/ops/host-jobs/host-scheduled-job\\.sh|$app_dir_pattern/scripts/ops/host-scheduled-job\\.sh|$app_dir_pattern/scripts/ops/host-jobs/container-watchdog\\.sh|$app_dir_pattern/scripts/ops/backups/backup-postgres\\.sh([[:space:]]|$)|$app_dir_pattern/scripts/ops/backups/backup-vault-snapshot\\.sh([[:space:]]|$)|$app_dir_pattern/scripts/ops/backups/ship-security-journal\\.sh([[:space:]]|$)|(^|/)aihub-ops-job\\.sh([[:space:]]|$)|(^|/)aihub-avatar-sweep\\.sh([[:space:]]|$)"
  local drain_deadline=$((SECONDS + 900))
  local code
  while true; do
    pgrep -f "$job_pattern" >/dev/null || {
      code=$?
      [[ "$code" != 1 ]] || return 0
      printf 'cannot verify scheduled host jobs drained: pgrep exited %s\n' "$code" >&2
      return 1
    }
    if ((SECONDS >= drain_deadline)); then
      printf 'scheduled host jobs did not drain within 15 minutes\n' >&2
      return 1
    fi
    sleep 1
  done
}

# Read only bare daily calls to the installed wrapper inside the verified block.
# UTC days have fixed length. A long suspension owes one run per job, at its
# latest missed slot, even when the window crosses midnight.
daily_jobs_due() {
  awk -v since="$1" -v until="$2" -v wrapper="'$wrapper'" '
    /^# BEGIN AIHUB MANAGED JOBS$/ { inside = 1; next }
    /^# END AIHUB MANAGED JOBS$/ { inside = 0; next }
    !inside || $1 !~ /^[0-9]+$/ || $2 !~ /^[0-9]+$/ || $1 > 59 || $2 > 23 { next }
    $3 == "*" && $4 == "*" && $5 == "*" {
      slot = until - (until % 86400) + $2 * 3600 + $1 * 60
      if (slot >= until) slot -= 86400
      if (slot < since) next
      sub(/^[[:space:]]*[0-9]+[[:space:]]+[0-9]+[[:space:]]+\*[[:space:]]+\*[[:space:]]+\*[[:space:]]+/, "")
      if (index($0, wrapper) != 1) next
      $0 = substr($0, length(wrapper) + 1)
      if ($0 !~ /^[[:space:]]/ || !(NF == 1 || (NF == 3 && $2 == ">/dev/null" && $3 == "2>&1"))) next
      if ($1 ~ /^[a-z][a-z0-9-]*$/ && slot > latest[$1]) latest[$1] = slot
    }
    END { for (job in latest) printf "%.0f %s\n", latest[job], job }
  ' "$readback" | sort -n
}

run_daily_catch_up() {
  trap - EXIT
  trap '' HUP
  local slot job scheduled deadline code
  while read -r slot job; do
    scheduled=$(date -u -d "@$slot" +%FT%TZ)
    deadline=$((SECONDS + 5400))
    printf '%s %s catch-up scheduled_at=%s starting\n' "$(date -u +%FT%TZ)" "$job" "$scheduled"
    while true; do
      if [[ -e "$state_dir" || -L "$state_dir" ]] || ! aihub_refuse_if_restore_fenced; then
        printf '%s %s catch-up scheduled_at=%s stopped reason=suspended_or_fenced\n' "$(date -u +%FT%TZ)" "$job" "$scheduled"
        return 0
      fi
      code=0
      AIHUB_HOST_JOB_CATCH_UP_AT="$scheduled" "$wrapper" "$job" </dev/null >/dev/null || code=$?
      # Only a lock deferral is safe to retry; a failed command may have written.
      (( code == 75 && SECONDS < deadline )) || break
      sleep 5
    done
    printf '%s %s catch-up scheduled_at=%s exit=%s\n' "$(date -u +%FT%TZ)" "$job" "$scheduled" "$code"
  done <<<"$1"
}

finish_suspension() {
  local since='' due='' log=${AIHUB_HOST_JOB_LOG:-$HOME/aihub-ops-job.log}
  if [[ -d "$state_dir" ]]; then
    if [[ -s "$readback" ]]; then
      since=$(awk '$1 == "aihub_host_jobs_suspended_since_timestamp_seconds" { print $2 }' "$suspension_metric") || since=''
      if [[ $since =~ ^[1-9][0-9]*$ ]]; then
        due=$(daily_jobs_due "$since" "$resumed_at") || printf 'warning: cannot determine missed daily jobs\n' >&2
      else
        printf 'warning: cannot determine missed daily jobs without a suspension timestamp\n' >&2
      fi
    fi
    rm -rf -- "$state_dir"
  fi
  clear_suspension
  [[ -n "$due" ]] || return 0
  # Drop the SSH streams and inherited rollback lock. The worker owns no
  # installer temp files and its result cannot change the committed release.
  run_daily_catch_up "$due" </dev/null >>"$log" 2>&1 8>&- &
}

# #2451: after the schedule is installed or restored, one catch-up backup runs
# only when hourly evidence is stale. The backup takes its own lock and rechecks
# freshness under it, and it refuses while the restore fence holds, so this can
# never duplicate a concurrent cron run or touch a half-restored database. A
# failed catch-up is reported but does not undo the committed schedule: release
# status and backup status stay separate.
run_backup_catch_up() {
  local backup="$APP_DIR/scripts/ops/backups/backup-postgres.sh"
  [[ -x "$backup" ]] || return 0
  # A restore-fence lift restores the schedule and takes its one mandatory
  # backup itself (#2451 story 38), so this path takes no second one.
  [[ -z "${AIHUB_BACKUP_POST_RESTORE:-}" ]] || return 0
  if ! "$backup" catch-up; then
    printf 'warning: the post-install backup catch-up failed; the schedule stays installed and backup freshness will alert (see %s)\n' \
      "${AIHUB_BACKUP_LOG:-$HOME/aihub-postgres-backup.log}" >&2
  fi
  return 0
}

case "$command" in
  suspend)
    if [[ -e "$state_dir" || -L "$state_dir" ]]; then
      validate_suspension_state || exit 1
      read_crontab
      filter_managed_crontab "$current" "$filtered"
      if ! cmp -s "$current" "$filtered"; then
        printf 'AIHUB host-job suspension backup exists but managed jobs remain in the crontab\n' >&2
        exit 1
      fi
      record_suspension || exit 1
      drain_host_jobs || exit 1
      printf 'AIHUB host jobs are already suspended and drained\n'
      exit 0
    fi
    read_crontab
    filter_managed_crontab "$current" "$filtered"
    write_kept_lines
    mkdir "$state_dir"
    install -m 600 "$current" "$state_dir/crontab"
    if [[ "$had_crontab" == true ]]; then
      : >"$state_dir/crontab-present"
      chmod 600 "$state_dir/crontab-present"
    fi
    suspended_at=$(date +%s)
    if ! crontab "$next" || ! verify_crontab "$next"; then
      if restore_suspended_crontab; then
        rm -rf -- "$state_dir"
        clear_suspension
      else
        printf 'could not restore the saved crontab; backup retained at %s\n' "$state_dir" >&2
        record_suspension "$suspended_at" || true
      fi
      printf 'could not suspend AIHUB host jobs\n' >&2
      exit 1
    fi
    record_suspension "$suspended_at" || {
      if restore_suspended_crontab; then rm -rf -- "$state_dir"; fi
      printf 'could not record the AIHUB host-job suspension\n' >&2
      exit 1
    }
    if ! drain_host_jobs; then
      if restore_suspended_crontab; then
        rm -rf -- "$state_dir"
        clear_suspension
      else
        record_suspension || true
      fi
      exit 1
    fi
    printf 'suspended and drained AIHUB host jobs\n'
    exit 0
    ;;
  restore)
    if [[ ! -e "$state_dir" && ! -L "$state_dir" ]]; then
      printf 'no suspended AIHUB host-job schedule to restore\n'
      exit 0
    fi
    validate_suspension_state || exit 1
    if ! restore_suspended_crontab "${2:-}"; then
      printf 'could not restore the saved crontab; backup retained at %s\n' "$state_dir" >&2
      exit 1
    fi
    finish_suspension
    printf 'restored the previous AIHUB host-job schedule\n'
    run_backup_catch_up
    exit 0
    ;;
  install) ;;
  *)
    printf 'usage: %s [install|suspend|restore]\n' "$0" >&2
    exit 2
    ;;
esac

if [[ -e "$state_dir" || -L "$state_dir" ]]; then
  validate_suspension_state || exit 1
fi

[[ -s "$candidate_wrapper" && -s "$candidate_template" ]] || {
  printf 'scheduled-job wrapper or crontab template is missing\n' >&2
  exit 1
}
if awk '$1 !~ /^#/ && /backup-vault-snapshot\.sh/ { found = 1 } END { exit !found }' "$candidate_template"; then
  expected_jobs+=('vault-snapshot 90000')
fi
bash -n "$candidate_wrapper"

wrapper_next="$(mktemp "$wrapper.XXXXXX")"
template_next="$(mktemp "$template.XXXXXX")"
transaction_active=false
had_wrapper=false
had_template=false
had_crontab=false
preserve_backup=false
cleanup() {
  local status=$?
  if [[ "$transaction_active" == true ]]; then
    printf 'scheduled host job activation failed; restoring the suspended state\n' >&2
    if ! restore_previous; then
      printf 'scheduled host job rollback failed; manual recovery is required\n' >&2
      printf 'previous state backup retained at %s\n' "$tmp_dir" >&2
      preserve_backup=true
      status=1
    fi
  fi
  [[ "$preserve_backup" == true ]] || rm -rf -- "$tmp_dir"
  rm -f -- "$wrapper_next" "$template_next"
  [[ -z "$expected_metrics_next" ]] || rm -f -- "$expected_metrics_next"
  exit "$status"
}
restore_file() {
  local backup="$1" destination="$2" mode="$3" restore_next
  if [[ -e "$backup" ]]; then
    restore_next="$(mktemp "$destination.XXXXXX")" || return 1
    if ! install -m "$mode" "$backup" "$restore_next" || ! mv -f -- "$restore_next" "$destination"; then
      rm -f -- "$restore_next"
      return 1
    fi
  else
    rm -f -- "$destination" || return 1
  fi
  return 0
}
restore_previous() {
  local status=0
  restore_file "$tmp_dir/wrapper.old" "$wrapper" 755 || status=1
  restore_file "$tmp_dir/template.old" "$template" 644 || status=1
  restore_file "$tmp_dir/expected-metrics.old" "$expected_metrics" 644 || status=1
  if [[ "$had_crontab" == true ]]; then
    crontab "$current" || status=1
  else
    crontab -r || status=1
  fi
  return "$status"
}
trap cleanup EXIT

read_crontab || exit $?
filter_managed_crontab "$current" "$filtered"

write_kept_lines
awk -v app_dir="$APP_DIR" '
  {
    if ($0 ~ /@AIHUB_APP_DIR@/) {
      gsub(/@AIHUB_APP_DIR@/, app_dir)
      replaced++
    }
    print
  }
  END { if (replaced == 0) exit 1 }
' "$candidate_template" >>"$next" || {
  printf 'crontab template did not contain the deployment path token\n' >&2
  exit 1
}

run_candidate_report_smoke() {
  local attempt code=1
  for attempt in 1 2 3; do
    if APP_DIR="$APP_DIR" bash "$candidate_wrapper" report; then
      return 0
    else
      code=$?
    fi
    if ((attempt < 3)); then
      printf 'candidate scheduled-job smoke failed (attempt %s/3); retrying\n' "$attempt" >&2
      sleep 2
    fi
  done
  printf 'candidate scheduled-job smoke failed before wrapper promotion\n' >&2
  return "$code"
}

if run_candidate_report_smoke; then
  :
else
  code=$?
  exit "$code"
fi

mkdir -p -- "$metrics_dir" && chmod 755 "$metrics_dir" || {
  printf 'cannot prepare expected scheduled-job metrics directory\n' >&2
  exit 1
}
if [[ -L "$expected_metrics" || ( -e "$expected_metrics" && ! -f "$expected_metrics" ) ]]; then
  printf 'expected scheduled-job metrics file is not a regular file\n' >&2
  exit 1
fi
if [[ -e "$expected_metrics" ]]; then
  cp -p -- "$expected_metrics" "$tmp_dir/expected-metrics.old"
fi
expected_metrics_next="$(mktemp "$expected_metrics.XXXXXX")"
{
  now=$(date +%s)
  for entry in "${expected_jobs[@]}"; do
    job=${entry%% *}
    max_age=${entry#* }
    expected_since=
    if [[ -f "$expected_metrics" ]]; then
      expected_since=$(awk -v task="$job" \
        '$1 ~ /^aihub_host_job_expected_since_timestamp_seconds/ && index($0, "{task=\"" task "\"}") { print $2; exit }' \
        "$expected_metrics" || true)
    fi
    [[ "$expected_since" =~ ^[1-9][0-9]*$ ]] || expected_since=$now
    printf 'aihub_host_job_expected_since_timestamp_seconds{task="%s"} %s\n' \
      "$job" "$expected_since"
    printf 'aihub_host_job_expected_max_age_seconds{task="%s"} %s\n' \
      "$job" "$max_age"
  done
} >"$expected_metrics_next"
chmod 644 "$expected_metrics_next"

if [[ -e "$wrapper" ]]; then
  cp -p -- "$wrapper" "$tmp_dir/wrapper.old"
fi
if [[ -e "$template" ]]; then
  cp -p -- "$template" "$tmp_dir/template.old"
fi
install -m 755 "$candidate_wrapper" "$wrapper_next"
install -m 644 "$candidate_template" "$template_next"

transaction_active=true
mv -f -- "$wrapper_next" "$wrapper"
mv -f -- "$template_next" "$template"
mv -f -- "$expected_metrics_next" "$expected_metrics"
if "$wrapper" report; then
  :
else
  code=$?
  printf 'installed scheduled-job smoke failed\n' >&2
  exit "$code"
fi
resumed_at=$(date +%s)
crontab "$next"
crontab -l >"$readback"
if ! cmp -s "$next" "$readback"; then
  printf 'installed crontab differs from the versioned AIHUB schedule\n' >&2
  exit 1
fi
transaction_active=false
finish_suspension
printf 'installed AIHUB scheduled jobs from %s\n' "$APP_DIR"
run_backup_catch_up
