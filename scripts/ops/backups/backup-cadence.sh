#!/usr/bin/env bash
# Cadence tracking for the Postgres backup (#2451), sourced by
# backup-postgres.sh: it defines functions and one table, and expects the
# caller to have set DATABASES, STATE_DIR, METRICS_DIR, NOW, LOG_FILE,
# SHRINK_BASELINE, ENCRYPTED_BYTES, tmp_path, and to provide state_get,
# state_set, log_line, now_epoch, prefix_of, list_dump_pairs and publish_prefix.
#
#   detect_missing_periods            record every window that passed without a pair
#   record_cadence_outcome           one success or failure per database and cadence
#   write_cadence_metrics            the bounded per-cadence textfile metrics
#   activate_cadences                persist activation before any success
#   cmd_acknowledge                  accept one missing period with a reason
#   cmd_repair                       refill one period from its own original pair

declare -A CADENCE=(
  [hourly_window]=8400 [daily_window]=93600 [monthly_window]=2764800
  [hourly_retention]=48 [daily_retention]=30 [monthly_retention]=12
  [hourly_step]=3600 [daily_step]=86400 [monthly_step]=calendar
  [hourly_format]=%Y%m%dT%H [daily_format]=%Y-%m-%d [monthly_format]=%Y-%m
  [hourly_pattern]=^[0-9]{8}T[0-9]{2}$ [daily_pattern]=^[0-9]{4}-[0-9]{2}-[0-9]{2}$
  [monthly_pattern]=^[0-9]{4}-[0-9]{2}$
)

cadence_state_file() { printf '%s/cadence/%s-%s.state' "$STATE_DIR" "$1" "$2"; }
missing_record_file() { printf '%s/missing/%s-%s-%s.state' "$STATE_DIR" "$1" "$2" "$3"; }
cadence_window() { printf '%s' "${CADENCE[${1}_window]}"; }
cadence_retention() { printf '%s' "${CADENCE[${1}_retention]}"; }
period_format() { printf '%s' "${CADENCE[${1}_format]}"; }
parse_period() { [[ "${2:-}" =~ ${CADENCE[${1}_pattern]:-^$} ]]; }

# The start of the scheduled slot a period names: hourly YYYYMMDDTHH, daily
# YYYY-MM-DD, monthly YYYY-MM, all at 00 UTC.
period_slot() { # cadence period
  local iso
  case "$1" in
    hourly) iso="${2:0:4}-${2:4:2}-${2:6:2}T${2:9:2}:00:00Z" ;;
    daily) iso="${2}T00:00:00Z" ;;
    monthly) iso="${2}-01T00:00:00Z" ;;
  esac
  date -u -d "$iso" +%s
}

# The first scheduled slot strictly after the point evidence covers.
first_slot_after() { # cadence epoch
  local floor
  case "$1" in
    hourly) floor=$(date -u -d "@$2" +%FT%H:00:00Z); date -u -d "$floor +1 hour" +%FT%H:00:00Z ;;
    daily) floor=$(date -u -d "@$2" +%FT00:00:00Z); date -u -d "$floor +1 day" +%FT00:00:00Z ;;
    monthly) floor=$(date -u -d "@$2" +%Y-%m-01T00:00:00Z); date -u -d "$floor +1 month" +%FT00:00:00Z ;;
  esac
}

# Every scheduled slot whose window passed without evidence becomes one
# missing-period record, capped by retention so a long outage stays bounded.
# Records are never rewritten: repaired and acknowledged ones keep their
# outcome after newer successes, so a newer backup cannot rewrite history.
detect_missing_periods() {
  local db cadence file window ref slot_epoch step cap count key now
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
      step=${CADENCE[${cadence}_step]}
      cap=$(cadence_retention "$cadence")
      count=0
      while (( count < cap )); do
        (( slot_epoch + window <= now )) || break
        key=$(date -u -d "@$slot_epoch" +"$(period_format "$cadence")") || break
        record_missing_period "$db" "$cadence" "$key" "$slot_epoch" ||
          return 1
        if [[ "$step" == calendar ]]; then
          slot_epoch=$(date -u -d "@$slot_epoch +1 month" +%s) || break
        else
          slot_epoch=$((slot_epoch + step))
        fi
        count=$((count + 1))
      done
    done
  done
}

record_missing_period() { # db cadence period expected_epoch
  local record
  record=$(missing_record_file "$1" "$2" "$3")
  [[ -e "$record" ]] && return 0
  state_set "$record" status=missing "first_seen=$(now_epoch)" "expected_at=$4" || return 1
  log_line "backup $1 cadence=$2 missing_period=$3"
}

# A failed daily or monthly publication is a gap the moment it happens:
# recording it now means a later success, which moves covered_restore_point
# past it, cannot erase it. A missed hourly run is covered by the hourly
# window on purpose (one skipped hour is still inside the RPO target). The
# period is the one the dump was for, named by its Restore point, not by the
# run start, which can fall in the next slot when a run crosses midnight.
record_cadence_outcome() { # db cadence success|failure [restore_point_epoch]
  local file period_epoch=${4:-$RUN_EPOCH}
  file=$(cadence_state_file "$1" "$2")
  if [[ ! -f "$file" ]]; then
    state_set "$file" "activated_at=$(now_epoch)" || return 1
  fi
  if [[ "$3" == success ]]; then
    state_set "$file" "last_success_at=$(now_epoch)" "covered_restore_point=$4"
  else
    state_set "$file" "last_failure_at=$(now_epoch)" || return 1
    # A failed copy is the newest gap; the retention cap only bounds the
    # back-fill in detect_missing_periods, so it must not hide this one.
    [[ "$2" == hourly ]] ||
      record_missing_period "$1" "$2" \
        "$(date -u -d "@$period_epoch" +"$(period_format "$2")")" "$period_epoch"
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

# The earliest hourly pair inside the period's own slot: a pair from the next
# period, or a later hour inside the window, is never relabeled as it.
find_pair_for_period() { # db cadence period
  local db=$1 cadence=$2 period=$3 dump manifest epoch slot slot_end step selected=
  slot=$(period_slot "$cadence" "$period") || return 1
  step=${CADENCE[${cadence}_step]}
  if [[ "$step" == calendar ]]; then
    slot_end=$(date -u -d "@$slot +1 month" +%s) || return 1
  else
    slot_end=$((slot + step)) || return 1
  fi
  while IFS= read -r pair; do
    [[ -n "$pair" ]] || continue
    dump=${pair%% *}
    epoch=$(aihub_restore_point_epoch "$dump") || continue
    if (( epoch >= slot && epoch < slot_end )); then
      # The listing is newest first, so the last match is the period's
      # original pair, not a later hour that also falls inside the slot.
      selected=$pair
    fi
  done < <(list_dump_pairs "$db")
  [[ -n "$selected" ]] || return 1
  printf '%s' "$selected"
}

# Repairs a period from its original retained hourly pair, never from a later
# dump, through the same publication guards as a normal run. The pair's
# contents are validated by the Restore rehearsal (#2454), since this host
# cannot decrypt them.
cmd_repair() { # db cadence period
  local db=${1:-} cadence=${2:-} period=${3:-} pair object restore_epoch file covered record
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
  restore_epoch=$(aihub_restore_point_epoch "$object") || {
    printf 'selected pair %s has no Restore point\n' "$object" >&2
    return 1
  }
  ENCRYPTED_BYTES=$(remote_bytes "$(remote_prefix hourly "$db")/$object") || {
    printf 'could not read the size of %s\n' "$object" >&2
    return 1
  }
  publish_prefix "$cadence" "$db" "$object" "${pair##* }" || {
    printf 'could not publish %s %s %s\n' "$db" "$cadence" "$period" >&2
    return 1
  }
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
