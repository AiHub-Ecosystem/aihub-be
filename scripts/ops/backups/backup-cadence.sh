#!/usr/bin/env bash
# Cadence tracking for the Postgres backup (#2451), sourced by
# backup-postgres.sh: it defines functions and two tables. The caller sets
# DATABASES, STATE_DIR, METRICS_DIR, LOG_FILE, RUN_EPOCH, prefixes, tmp_path,
# ENCRYPTED_BYTES and ENCRYPTED_SHA256, and provides state_get, state_set,
# log_line, now_epoch, remote_prefix, remote_bytes, remote_sha256,
# list_dump_pairs, publish_prefix and aihub_restore_point_epoch.
#
#   detect_missing_periods            record elapsed slots without a pair
#   record_cadence_outcome            one success or failure per database and cadence
#   write_cadence_metrics            the bounded per-cadence textfile metrics
#   activate_cadences                persist activation before any success
#   cmd_acknowledge                  accept one missing period with a reason
#   cmd_repair                       refill one period from its own original pair

declare -A CADENCE=(
  [hourly_window]=8400 [daily_window]=93600 [monthly_window]=2764800
  [hourly_scan_limit]=48 [daily_scan_limit]=30 [monthly_scan_limit]=12
  [hourly_step]=3600 [daily_step]=86400 [monthly_step]=calendar
  [hourly_format]=%Y%m%dT%H [daily_format]=%Y-%m-%d [monthly_format]=%Y-%m
  [hourly_pattern]=^[0-9]{8}T[0-9]{2}$ [daily_pattern]=^[0-9]{4}-[0-9]{2}-[0-9]{2}$
  [monthly_pattern]=^[0-9]{4}-[0-9]{2}$
)
# The exported metric for each persisted cadence-state key.
declare -A CADENCE_METRIC=(
  [activated_at]=aihub_backup_cadence_activated_timestamp_seconds
  [last_success_at]=aihub_backup_cadence_last_success_timestamp_seconds
  [covered_restore_point]=aihub_backup_cadence_covered_restore_point_seconds
  [last_failure_at]=aihub_backup_cadence_last_failure_timestamp_seconds
)

cadence_state_file() { printf '%s/cadence/%s-%s.state' "$STATE_DIR" "$1" "$2"; }
missing_record_file() { printf '%s/missing/%s-%s-%s.state' "$STATE_DIR" "$1" "$2" "$3"; }
cadence_window() { printf '%s' "${CADENCE[${1}_window]}"; }
cadence_scan_limit() { printf '%s' "${CADENCE[${1}_scan_limit]}"; }
period_format() { printf '%s' "${CADENCE[${1}_format]}"; }
parse_period() { [[ "${2:-}" =~ ${CADENCE[${1}_pattern]:-^$} ]]; }

# The start of the scheduled slot a period names: hourly YYYYMMDDTHH, daily
# YYYY-MM-DD, monthly YYYY-MM, all at 00 UTC. The key is also the slot's date
# string, so the step can be applied to it directly.
period_slot() { # cadence period
  local iso
  case "$1" in
    hourly) iso="${2:0:4}-${2:4:2}-${2:6:2}T${2:9:2}:00:00Z" ;;
    daily) iso="${2}T00:00:00Z" ;;
    monthly) iso="${2}-01T00:00:00Z" ;;
  esac
  date -u -d "$iso" +%s
}

# Seconds from one slot to the next. GNU date accepts only seconds after an
# @epoch (`@epoch +1 month` is rejected), so a calendar step is applied to the
# slot's own date string, where a month is valid.
slot_step_seconds() { # cadence epoch
  local step=${CADENCE[${1}_step]}
  if [[ "$step" == calendar ]]; then
    local month_start next_month
    month_start=$(date -u -d "@$2" +%Y-%m-01) || return 1
    next_month=$(date -u -d "$month_start +1 month" +%s) || return 1
    printf '%s' $(( next_month - $(date -u -d "$month_start" +%s) ))
  else
    printf '%s' "$step"
  fi
}

next_slot_epoch() { # cadence epoch
  local step
  step=$(slot_step_seconds "$1" "$2") || return 1
  printf '%s' $(( $2 + step ))
}

# The period key of the slot an epoch falls in: the newest slot whose start is
# at or before it. The key is the slot's own date string, one per cadence.
period_of_epoch() { # cadence epoch
  date -u -d "@$2" +"$(period_format "$1")"
}

# Record elapsed periods before a newer success advances
# coverage. The current period is excluded when this run will publish its pair.
# Settled records are never rewritten after newer successes.
detect_missing_periods() {
  local db cadence file window ref ref_slot slot_epoch key now current_period
  local current_slot attempted cursor through scan_until current_through limit count last_scanned next_period
  now=$RUN_EPOCH
  for db in "${DATABASES[@]}"; do
    for cadence in "$@"; do
      file=$(cadence_state_file "$db" "$cadence")
      [[ -f "$file" ]] || continue
      ref=$(state_get "$file" covered_restore_point) ||
        ref=$(state_get "$file" activated_at) || continue
      [[ "$ref" =~ ^[0-9]+$ ]] || continue
      key=$(period_of_epoch "$cadence" "$ref") || continue
      ref_slot=$(period_slot "$cadence" "$key") || continue
      cursor=$(state_get "$file" missing_scan_after 2>/dev/null) || cursor=$ref_slot
      [[ "$cursor" =~ ^[0-9]+$ ]] || cursor=$ref_slot
      through=$(state_get "$file" missing_scan_through 2>/dev/null) || through=0
      [[ "$through" =~ ^[0-9]+$ ]] || through=0
      if (( through == 0 && cursor < ref_slot )); then
        cursor=$ref_slot
      fi
      current_period=$(period_of_epoch "$cadence" "$now") || continue
      current_slot=$(period_slot "$cadence" "$current_period") || continue
      attempted=false
      for key in "${prefixes[@]}"; do
        [[ "$key" == "$cadence" ]] && attempted=true
      done
      window=$(cadence_window "$cadence")
      if [[ "$cadence" == hourly ]]; then
        next_period=$(period_of_epoch "$cadence" "$(( now - window ))") || continue
        current_through=$(period_slot "$cadence" "$next_period") || continue
      elif [[ "$attempted" == true ]]; then
        next_period=$(period_of_epoch "$cadence" "$(( current_slot - 1 ))") || continue
        current_through=$(period_slot "$cadence" "$next_period") || continue
      else
        current_through=$current_slot
      fi
      if (( through == 0 )); then
        through=$current_through
      fi
      # Keep the original pending boundary across successful uploads, while
      # postponing slots beyond the current time if the host clock moves back.
      scan_until=$through
      (( scan_until <= current_through )) || scan_until=$current_through
      slot_epoch=$(next_slot_epoch "$cadence" "$cursor") || continue
      count=0
      last_scanned=$cursor
      limit=$(cadence_scan_limit "$cadence")
      while (( slot_epoch <= scan_until && count < limit )); do
        key=$(period_of_epoch "$cadence" "$slot_epoch") || break
        record_missing_period "$db" "$cadence" "$key" "$slot_epoch" ||
          return 1
        last_scanned=$slot_epoch
        slot_epoch=$(next_slot_epoch "$cadence" "$slot_epoch") || break
        count=$((count + 1))
      done
      if (( slot_epoch > scan_until && scan_until >= through )); then
        through=0
      fi
      state_set "$file" "missing_scan_after=$last_scanned" "missing_scan_through=$through" ||
        return 1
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

# Records one cadence's success or failure for a database.
record_cadence_outcome() { # db cadence success|failure [restore_point_epoch]
  local file period
  file=$(cadence_state_file "$1" "$2")
  if [[ ! -f "$file" ]]; then
    state_set "$file" "activated_at=$(now_epoch)" || return 1
  fi
  if [[ "$3" == success ]]; then
    state_set "$file" "last_success_at=$(now_epoch)" "covered_restore_point=$4"
  else
    state_set "$file" "last_failure_at=$(now_epoch)" || return 1
    period=$(period_of_epoch "$2" "$4") || return 1
    record_missing_period "$1" "$2" "$period" "$4"
  fi
}

# Bounded labels only (two databases, three cadences); the per-period detail
# stays in STATE_DIR for the operator.
write_cadence_metrics() {
  local db cadence file key value record count
  {
    for cadence in hourly daily monthly; do
      printf 'aihub_backup_cadence_max_age_seconds{cadence="%s"} %s\n' \
        "$cadence" "$(cadence_window "$cadence")"
    done
    for db in "${DATABASES[@]}"; do
      for cadence in hourly daily monthly; do
        file=$(cadence_state_file "$db" "$cadence")
        if [[ -f "$file" ]]; then
          for key in "${!CADENCE_METRIC[@]}"; do
            value=$(state_get "$file" "$key") || continue
            [[ "$value" =~ ^[0-9]+$ ]] || continue
            printf '%s{cadence="%s",database="%s"} %s\n' \
              "${CADENCE_METRIC[$key]}" "$cadence" "$db" "$value"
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
  } | write_metrics_file "$METRICS_DIR/postgres-backup-cadence.prom" || {
    log_line 'backup metrics_write_failed outcome=cadence'
    return 1
  }
}

# Both backup metrics files need the same atomic textfile publication.
write_metrics_file() { # destination, content on stdin
  local file=$1 dir=${1%/*} tmp="$1.tmp"
  mkdir -p -- "$dir" && chmod 755 "$dir" &&
    cat >"$tmp" && chmod 644 "$tmp" && mv -f -- "$tmp" "$file" || {
    rm -f -- "$tmp"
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

# The hourly pair from the missing period's own original slot. A record from a
# missed slot stores the slot boundary and accepts a pair within that hour; a
# failed run stores its actual Restore point and only that exact pair qualifies.
# A later hour or next period is never relabeled (ADR-0276).
find_pair_for_period() { # db cadence period
  local db=$1 cadence=$2 period=$3 dump epoch slot slot_end record expected
  local expected_period expected_slot pairs pair
  record=$(missing_record_file "$db" "$cadence" "$period")
  expected=$(state_get "$record" expected_at) || expected=
  if [[ "$expected" =~ ^[0-9]+$ ]] && (( expected > 0 )); then
    expected_period=$(period_of_epoch "$cadence" "$expected") || return 1
    [[ "$expected_period" == "$period" ]] || return 1
    expected_slot=$(period_slot "$cadence" "$period") || return 1
    slot=$expected
    if (( expected == expected_slot )); then
      slot=$(period_slot hourly "$(period_of_epoch hourly "$expected")") || return 1
    fi
  else
    slot=$(period_slot "$cadence" "$period") || return 1
  fi
  # Only the slot's own hour counts: the pair is stamped just before its
  # snapshot, so it sits at or after the slot start, never a later hour. The
  # listing is newest first, so the earliest match is the original pair.
  slot_end=$((slot + 3600))
  if [[ "$expected" =~ ^[0-9]+$ ]] && (( expected > 0 && expected != expected_slot )); then
    slot_end=$((slot + 1))
  fi
  pairs=$(list_dump_pairs "$db") || return 1
  while IFS= read -r pair; do
    [[ -n "$pair" ]] || continue
    dump=${pair%% *}
    epoch=$(aihub_restore_point_epoch "$dump") || continue
    if (( epoch >= slot && epoch < slot_end )); then
      printf '%s' "$pair"
      return 0
    fi
  done <<<"$(printf '%s\n' "$pairs" | sort -r)"
  return 1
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
    printf 'no retained hourly pair from the original slot of %s %s %s; it stays missing until acknowledged\n' \
      "$db" "$cadence" "$period" >&2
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
  ENCRYPTED_SHA256=$(remote_sha256 "$(remote_prefix hourly "$db")/$object") || {
    printf 'could not verify the digest of %s\n' "$object" >&2
    return 1
  }
  publish_prefix "$cadence" "$db" "$object" "${pair##* }" || {
    printf 'could not publish %s %s %s\n' "$db" "$cadence" "$period" >&2
    return 1
  }
  record=$(missing_record_file "$db" "$cadence" "$period")
  # The actual operation time is now; the covered Restore point stays the
  # pair's, so a late repair cannot make an old snapshot look fresh. Keep the
  # gap unresolved until both cadence writes have succeeded.
  file=$(cadence_state_file "$db" "$cadence")
  state_set "$file" "last_success_at=$(now_epoch)" || {
    printf 'repaired %s but could not record its success time\n' "$period" >&2
    return 1
  }
  covered=$(state_get "$file" covered_restore_point) || covered=0
  if (( restore_epoch > covered )); then
    state_set "$file" "covered_restore_point=$restore_epoch" || {
      printf 'repaired %s but could not record its Restore point\n' "$period" >&2
      return 1
    }
  fi
  state_set "$record" status=repaired "repaired_at=$(now_epoch)" \
    "restore_point=$restore_epoch" "object=$object" || return 1
  log_line "backup $db cadence=$cadence period=$period repaired object=$object restore_point=$(date -u -d "@$restore_epoch" +%FT%TZ)"
  printf 'repaired %s %s %s from %s\n' "$db" "$cadence" "$period" "$object"
}
