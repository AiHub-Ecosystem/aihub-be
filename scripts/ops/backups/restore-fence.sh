#!/usr/bin/env bash
# Restore fence (#2436, ADR-0263 decision 6): stop every AIHUB writer so a
# Postgres restore cannot race traffic, then reopen only through `lift`.
# A failed final Security journal flush remains visible and does not block it.
#
#   restore-fence.sh fence                 write the marker, suspend the
#                                          host schedule, stop every running
#                                          app slot of both tiers
#   restore-fence.sh status                marker, steps, elapsed times
#   restore-fence.sh record <step> [--restore-point <dump stamp>]
#   restore-fence.sh waive <step> --reason <text>
#   restore-fence.sh lift                  reopen after the checklist, the
#                                          960 s JWT wait, and the slot check
#
# While the marker exists, the backup job, the host-scheduled wrapper, the
# container watchdog, the scheduled Security journal shipper (its flush mode
# still runs), the host-job installer (install/restore) and the blue-green
# host script refuse to run (restore-fence-guard.sh). Postgres,
# Redis, the Vault agents, PgBouncer and nginx keep running; nginx answers
# 502 because the app containers are stopped. App services use
# `restart: unless-stopped`, so a stopped slot stays down across a host
# reboot. Recovery commands run as one-off containers (restore runbook in
# docs/operations/deploy-vps.md); only the HTTP bootstrap starts pollers and
# schedulers, and the CLI dispatcher never loads it.
set -uo pipefail
umask 077

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
readonly APP_DIR="${APP_DIR:-$(cd -- "$SCRIPT_DIR/../../.." && pwd -P)}"
export APP_DIR
# shellcheck disable=SC1090,SC1091
source "$SCRIPT_DIR/../host-jobs/restore-fence-guard.sh"
# shellcheck disable=SC1090,SC1091
source "$SCRIPT_DIR/restore-point.sh"

readonly MARKER="$(aihub_restore_fence_marker_path)"
readonly LOG_FILE="${AIHUB_RESTORE_LOG:-$HOME/aihub-restore.log}"
# The backup job keeps the cutover container in ~/.aihub-backup.env; read the
# same setting so the slot check reaches the database the backup uses.
db_container="${AIHUB_POSTGRES_CONTAINER:-}"
if [[ -z "$db_container" && -f "$HOME/.aihub-backup.env" ]]; then
  db_container="$(sed -n 's/^AIHUB_POSTGRES_CONTAINER=//p' "$HOME/.aihub-backup.env" | tail -n 1 | tr -d '\r')"
fi
readonly DB_CONTAINER="${db_container:-aihub-db}"
readonly LIVE_DATABASES="${AIHUB_RESTORE_LIVE_DATABASES:-aihub aihub_sandbox}"
readonly JWT_WAIT_SECONDS=960
# Mandatory reopen checklist, in order (#2436): baseline capture and evidence
# recovery are #2440, restore:reapply is #2438, email:restore-recover is
# #2439, and #2437 owns the session reset, cache purge and closed-account
# erasure. email:restore-recover follows restore-validate-swap so a missing
# payload key surfaces before account erasure decrypts related queued email.
# A step whose command does not exist yet can only be waived with a reason,
# which the restore log keeps.
readonly MANDATORY_STEPS=(
  baseline-capture
  restore-validate-swap
  email-restore-recover
  restore-reapply
  session-token-reset
  closed-account-reerase
  identity-cache-purge
  restore-evidence
)
# A waive-only step becomes recordable once its owning command ships and the
# operator declares it available; until then record refuses and waive keeps
# the gap visible (#2436, #2438, #2440).
readonly WAIVE_ONLY_STEPS=(baseline-capture restore-reapply restore-evidence)
readonly APP_SERVICES=(app app-slot-b app-sandbox app-sandbox-slot-b)

cd "$APP_DIR" || { printf 'cannot enter AIHUB deployment directory: %s\n' "$APP_DIR" >&2; exit 1; }
compose=(sudo -n docker compose --env-file .env.production)
if [[ -f .aihub-deploy.env ]]; then
  compose+=(--env-file .aihub-deploy.env)
fi
compose+=(--profile blue-green --profile sandbox -f docker-compose.production.yml)

# Tests pin the clock; production uses the current time.
readonly NOW=${AIHUB_RESTORE_NOW:-now}
utc_now() { date -u -d "$NOW" +%FT%TZ; }
epoch_now() { date -u -d "$NOW" +%s; }

log_line() {
  printf '%s %s\n' "$(utc_now)" "$1" >>"$LOG_FILE" || \
    printf 'cannot append restore log: %s\n' "$LOG_FILE" >&2
}

marker_get() {
  local line
  line="$(grep -m 1 "^$1=" "$MARKER" 2>/dev/null || true)"
  printf '%s' "${line#*=}"
}

run_evidence_command() (
  local service=$1
  shift
  require_marker || exit 1
  chmod o+r -- "$MARKER" || {
    printf 'cannot grant the evidence one-off read access to the fence marker\n' >&2
    exit 1
  }
  trap 'chmod o-r -- "$MARKER" || printf "warning: could not remove temporary fence-marker read access\\n" >&2' EXIT
  "${compose[@]}" --profile ops run --rm --no-deps -T "$service" "$@"
)

cmd_evidence_run() {
  local service=${1:-}
  shift || true
  case "$service" in
    ops-evidence|ops-evidence-sandbox) ;;
    *)
      printf 'usage: %s evidence-run <ops-evidence|ops-evidence-sandbox> <command...>\n' "$0" >&2
      return 2
      ;;
  esac
  if (( $# == 0 )); then
    printf 'evidence-run requires a command\n' >&2
    return 2
  fi
  if command -v flock >/dev/null 2>&1; then
    (
      flock -w 30 7 || {
        printf 'cannot acquire the restore fence lock for evidence run\n' >&2
        exit 1
      }
      run_evidence_command "$service" "$@"
    ) 7>"$APP_DIR/.aihub-restore-fence.lock"
  else
    run_evidence_command "$service" "$@"
  fi
}

apply_marker_edit() {
  awk -v k="$key" -v v="$value" '
    BEGIN { FS = "=" }
    $1 == k { if (!done) { print k "=" v; done = 1 } next }
    { print }
    END { if (!done) print k "=" v }
  ' "$MARKER" >"$tmp" && mv -f -- "$tmp" "$MARKER"
}

# Read-modify-write under one lock: two operators can record steps at once
# during a long restore. The production host always has flock; a test host
# without it edits serially.
marker_set() {
  local key=$1 value=$2 tmp
  tmp="$(mktemp "$APP_DIR/.aihub-restore-fence.XXXXXX")" || return 1
  if command -v flock >/dev/null 2>&1; then
    (flock -w 30 7 && apply_marker_edit) 7>"$APP_DIR/.aihub-restore-fence.lock" || {
      rm -f -- "$tmp"
      return 1
    }
  else
    apply_marker_edit || { rm -f -- "$tmp"; return 1; }
  fi
}

require_marker() {
  if [[ ! -e "$MARKER" ]]; then
    printf 'no restore fence (%s); run restore-fence.sh fence first\n' "$MARKER" >&2
    return 1
  fi
}

step_in_list() {
  local step=$1 candidate
  shift
  for candidate in "$@"; do
    [[ "$candidate" == "$step" ]] && return 0
  done
  return 1
}

step_state() {
  marker_get "step.$1.status"
}

require_step() {
  local step=$1 usage=$2
  [[ -n "$step" ]] || { printf '%s\n' "$usage" >&2; return 2; }
  step_in_list "$step" "${MANDATORY_STEPS[@]}" || {
    printf 'unknown step: %s (mandatory steps: %s)\n' "$step" "${MANDATORY_STEPS[*]}" >&2
    return 1
  }
}

cmd_fence() {
  if [[ -e "$MARKER" ]]; then
    printf 'restore fence already holds (%s); see restore-fence.sh status\n' "$MARKER" >&2
    return 1
  fi
  local running service picked joined
  running="$("${compose[@]}" ps --status running --services)" || {
    printf 'cannot list running services\n' >&2
    return 1
  }
  picked=()
  while IFS= read -r service; do
    [[ -n "$service" ]] || continue
    step_in_list "$service" "${APP_SERVICES[@]}" && picked+=("$service")
  done <<<"$running"
  joined="$(IFS=' '; printf '%s' "${picked[*]:-}")"

  : >"$MARKER" || { printf 'cannot write restore fence marker: %s\n' "$MARKER" >&2; return 1; }
  marker_set fence_time "$(utc_now)"
  marker_set fence_epoch "$(epoch_now)"
  marker_set services "$joined"

  if ! bash "$APP_DIR/scripts/ops/host-jobs/install-host-jobs.sh" suspend; then
    rm -f -- "$MARKER"
    printf 'cannot suspend AIHUB host jobs; fence marker removed so the fence is not believed while apps may still write\n' >&2
    return 1
  fi
  if (( ${#picked[@]} > 0 )); then
    if ! "${compose[@]}" stop "${picked[@]}"; then
      # Undo the suspension we just made: a failed fence must not leave the
      # host with every managed job disabled while apps may still write
      # (#2459 review).
      if ! bash "$APP_DIR/scripts/ops/host-jobs/install-host-jobs.sh" restore; then
        printf 'cannot restore host-job schedule after failed fence; repair it by hand with install-host-jobs.sh restore\n' >&2
      fi
      rm -f -- "$MARKER"
      printf 'cannot stop every app slot; fence marker removed and host-job schedule restored\n' >&2
      return 1
    fi
  fi
  marker_set writers_stopped_time "$(utc_now)"
  marker_set writers_stopped_epoch "$(epoch_now)"
  marker_set security_journal_flush failed
  marker_set security_journal_flush_warning 'acts from about the last minute may be missing'
  if timeout --signal=TERM --kill-after=70s 120s \
    bash "$APP_DIR/scripts/ops/backups/ship-security-journal.sh" flush; then
    marker_set security_journal_flush success
    log_line 'restore fence security_journal_flush=success'
  else
    marker_set security_journal_flush failed
    marker_set security_journal_flush_warning 'acts from about the last minute may be missing'
    log_line 'restore fence security_journal_flush=failed possible_missing=last_minute'
    printf 'warning: final Security journal flush failed; acts from about the last minute may be missing (see status and restore log)\n' >&2
  fi
  log_line "restore fence writers_stopped services=${joined:-none}"
  printf 'restore fence holds (%s): host jobs suspended, app slots stopped: %s\n' \
    "$MARKER" "${joined:-none}"
}

cmd_status() {
  if [[ ! -e "$MARKER" ]]; then
    printf 'no restore fence (%s)\n' "$MARKER"
    return 0
  fi
  local step state writers_epoch now
  printf 'fence_time=%s\n' "$(marker_get fence_time)"
  printf 'writers_stopped_time=%s\n' "$(marker_get writers_stopped_time)"
  printf 'services=%s\n' "$(marker_get services)"
  printf 'security_journal_flush=%s\n' "$(marker_get security_journal_flush)"
  if [[ "$(marker_get security_journal_flush)" == failed ]]; then
    printf 'warning=%s\n' "$(marker_get security_journal_flush_warning)"
  fi
  printf 'fence_elapsed_seconds=%s\n' "$(( $(epoch_now) - $(marker_get fence_epoch) ))"
  for step in "${MANDATORY_STEPS[@]}"; do
    state="$(step_state "$step")"
    case "$state" in
      recorded) printf 'step %s: recorded\n' "$step" ;;
      waived) printf 'step %s: waived (%s)\n' "$step" "$(marker_get "step.$step.reason")" ;;
      *) printf 'step %s: missing\n' "$step" ;;
    esac
  done
  writers_epoch="$(marker_get writers_stopped_epoch)"
  now="$(epoch_now)"
  if [[ "$writers_epoch" =~ ^[0-9]+$ ]]; then
    if (( now - writers_epoch < JWT_WAIT_SECONDS )); then
      printf 'jwt_wait: %ss remaining of %ss\n' "$((JWT_WAIT_SECONDS - (now - writers_epoch)))" "$JWT_WAIT_SECONDS"
    else
      printf 'jwt_wait: satisfied\n'
    fi
  fi
}

cmd_record() {
  local step=${1:-} epoch
  require_marker || return 1
  require_step "$step" 'usage: record <step> [--restore-point <dump stamp>]' || return $?
  if step_in_list "$step" "${WAIVE_ONLY_STEPS[@]}" &&
    [[ "${AIHUB_RESTORE_COMMANDS_AVAILABLE:-}" != *"$step"* ]]; then
    printf 'step %s cannot be recorded yet: its command does not exist; waive it with --reason\n' "$step" >&2
    return 1
  fi
  shift
  if [[ "${1:-}" == --restore-point ]]; then
    epoch="$(aihub_restore_point_epoch "${2:-}" 2>/dev/null)" || \
      epoch="$(date -u -d "${2:-}" +%s 2>/dev/null)" || {
      printf 'cannot parse Restore point: %s\n' "${2:-}" >&2
      return 1
    }
    marker_set restore_point "$(aihub_restore_point_iso "$epoch")"
    marker_set restore_point_epoch "$epoch"
    shift 2
  fi
  (( $# == 0 )) || { printf 'usage: record <step> [--restore-point <dump stamp>]\n' >&2; return 2; }
  marker_set "step.$step.status" recorded
  marker_set "step.$step.at" "$(utc_now)"
  log_line "restore recorded step=$step"
  printf 'step %s recorded\n' "$step"
}

cmd_waive() {
  local step=${1:-} reason
  require_marker || return 1
  require_step "$step" 'usage: waive <step> --reason <text>' || return $?
  shift
  [[ "${1:-}" == --reason ]] || {
    printf 'waive requires a non-empty --reason <text>\n' >&2
    return 2
  }
  shift
  reason="$*"
  reason="${reason//$'\n'/ }"
  [[ -n "${reason//[[:space:]]/}" ]] || {
    printf 'waive requires a non-empty --reason <text>\n' >&2
    return 2
  }
  marker_set "step.$step.status" waived
  marker_set "step.$step.at" "$(utc_now)"
  marker_set "step.$step.reason" "$reason"
  log_line "restore waived step=$step reason=$reason"
  printf 'step %s waived: %s\n' "$step" "$reason"
}

# Replication slots belong to one database but pg_replication_slots lists the
# whole cluster, so both counts filter by the database they ask about.
slot_count() { # <database to query from> <SQL>
  sudo -n docker exec "$DB_CONTAINER" sh -c \
    'psql -U "$POSTGRES_USER" -d "$1" -Atc "$2"' sh "$1" "$2"
}

check_replication_slots() {
  local db pre count exists pre_count
  for db in $LIVE_DATABASES; do
    count="$(slot_count "$db" "SELECT count(*) FROM pg_replication_slots WHERE database = '$db'")" || return 1
    if [[ "$count" != 1 ]]; then
      printf 'lift refused: live database %s has %s replication slots, expected exactly 1\n' "$db" "$count" >&2
      return 1
    fi
    pre="${db}_pre_restore"
    exists="$(slot_count "$db" "SELECT count(*) FROM pg_database WHERE datname = '$pre'")" || return 1
    if [[ "$exists" == 1 ]]; then
      pre_count="$(slot_count "$db" "SELECT count(*) FROM pg_replication_slots WHERE database = '$pre'")" || return 1
      if [[ "$pre_count" != 0 ]]; then
        printf 'lift refused: kept pre-restore database %s still has %s replication slots, expected 0\n' "$pre" "$pre_count" >&2
        return 1
      fi
    fi
  done
}

cmd_lift() {
  require_marker || return 1
  local writers_epoch writers_iso restore_point restore_epoch fence_epoch
  local now lifted elapsed step state services loss_window
  local -a missing=() waived_steps=() service_list=()
  writers_epoch="$(marker_get writers_stopped_epoch)"
  writers_iso="$(marker_get writers_stopped_time)"
  restore_point="$(marker_get restore_point)"
  restore_epoch="$(marker_get restore_point_epoch)"
  fence_epoch="$(marker_get fence_epoch)"
  [[ "$writers_epoch" =~ ^[0-9]+$ ]] || {
    printf 'lift refused: marker has no writers_stopped_epoch\n' >&2
    return 1
  }
  now="$(epoch_now)"
  elapsed=$((now - writers_epoch))
  if (( elapsed < JWT_WAIT_SECONDS )); then
    printf 'lift refused: only %ss since the last writer stopped; the 960s User Access JWT wait has no waiver\n' "$elapsed" >&2
    return 1
  fi
  for step in "${MANDATORY_STEPS[@]}"; do
    case "$(step_state "$step")" in
      recorded) ;;
      waived) waived_steps+=("$step") ;;
      *) missing+=("$step") ;;
    esac
  done
  if (( ${#missing[@]} > 0 )); then
    printf 'lift refused: mandatory steps not recorded or waived: %s\n' "${missing[*]}" >&2
    return 1
  fi
  check_replication_slots || return 1

  services="$(marker_get services)"
  if [[ -n "$services" ]]; then
    read -ra service_list <<<"$services"
    "${compose[@]}" start "${service_list[@]}" || {
      printf 'lift refused: cannot start recorded services; marker kept\n' >&2
      return 1
    }
    local health_url="${AIHUB_RESTORE_HEALTH_URL:-http://127.0.0.1:3021/health}"
    local deadline=$((SECONDS + ${AIHUB_RESTORE_HEALTH_TIMEOUT_SECONDS:-180}))
    until curl -fsS --max-time 5 "$health_url" >/dev/null 2>&1; do
      if (( SECONDS >= deadline )); then
        # The marker guards host jobs, not app traffic: stop the slots we
        # started so no writer runs behind a fence operators still believe
        # is holding (#2459 review).
        "${compose[@]}" stop "${service_list[@]}" || printf 'warning: could not stop services after failed health wait; stop them by hand\n' >&2
        printf 'lift refused: %s did not become healthy; services stopped, marker kept\n' "$health_url" >&2
        return 1
      fi
      sleep 2
    done
  fi

  rm -f -- "$MARKER"
  AIHUB_BACKUP_POST_RESTORE=1 \
    bash "$APP_DIR/scripts/ops/host-jobs/install-host-jobs.sh" restore || {
    log_line "restore lift host_jobs_restore=failed"
    printf 'warning: host-job schedule restore failed after lift; restore it by hand (see deploy-vps.md)\n' >&2
    return 1
  }
  # The schedule's restore runs no catch-up (AIHUB_BACKUP_POST_RESTORE), so
  # this is the only mandatory post-lift backup: the restore is now older
  # than the newest dump, and the catch-up's freshness check would otherwise
  # run a second one. It runs in the operator mode that waits for the backup
  # lock and fails with 75 instead of reporting a skipped run as success
  # (#2451 round-2 finding 4).
  if ! bash "$APP_DIR/scripts/ops/backups/backup-postgres.sh" post-restore; then
    log_line "restore lift backup=failed"
    printf 'warning: the post-lift backup failed; run backup-postgres.sh by hand\n' >&2
    return 1
  fi

  # Downtime runs from the last writer stopping to traffic reopening, so it
  # is measured after the health wait, not when it started.
  lifted="$(epoch_now)"
  loss_window=unknown
  if [[ "$restore_epoch" =~ ^[0-9]+$ ]]; then
    loss_window=$((writers_epoch - restore_epoch))
  fi
  log_line "restore lift restore_point=${restore_point:-unknown} writers_stopped=$writers_iso lift_time=$(utc_now) loss_window_seconds=$loss_window downtime_seconds=$((lifted - writers_epoch)) waived_steps=${waived_steps[*]:-none} fence_epoch=${fence_epoch:-unknown}"
  printf 'restore fence lifted: traffic reopened, schedule restored, backup taken\n'
}

case "${1:-}" in
  fence) cmd_fence ;;
  status) cmd_status ;;
  record) shift; cmd_record "$@" ;;
  waive) shift; cmd_waive "$@" ;;
  evidence-run) shift; cmd_evidence_run "$@" ;;
  lift) cmd_lift ;;
  *)
    printf 'usage: %s fence|status|record <step> [--restore-point <dump stamp>]|waive <step> --reason <text>|evidence-run <ops-evidence|ops-evidence-sandbox> <command...>|lift\n' "$0" >&2
    exit 2
    ;;
esac
