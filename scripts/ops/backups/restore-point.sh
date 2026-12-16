#!/usr/bin/env bash
# Restore point helpers (#2436), shared by the restore fence and the
# restore rehearsal: it defines functions only.
#
#   aihub_restore_point_epoch <dump object name>
#   aihub_restore_point_iso <epoch>   YYYY-MM-DDTHH:MM:SSZ
#
# The Restore point is the UTC timestamp in the dump object name, taken
# before pg_dump starts, so it errs early.

aihub_restore_point_epoch() {
  local object=$1 iso
  if [[ "$object" =~ ([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z ]]; then
    iso="${BASH_REMATCH[1]}-${BASH_REMATCH[2]}-${BASH_REMATCH[3]}T${BASH_REMATCH[4]}:${BASH_REMATCH[5]}:${BASH_REMATCH[6]}Z"
    date -u -d "$iso" +%s 2>/dev/null
  else
    return 1
  fi
}

aihub_restore_point_iso() {
  date -u -d "@$1" +%FT%TZ 2>/dev/null
}
