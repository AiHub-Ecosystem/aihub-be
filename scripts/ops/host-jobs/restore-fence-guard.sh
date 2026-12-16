#!/usr/bin/env bash
# Shared restore-fence guard (#2436, ADR-0263 decision 6), sourced by every
# script a restore must stop: it defines functions only. The fence marker
# lives in the deployment directory, so it survives a CD release attempt
# (CD copies individual files and never deletes unknown ones).
#
#   aihub_restore_fence_marker_path   marker path (env override for tests)
#   aihub_restore_fence_holds         true while the marker exists
#   aihub_refuse_if_restore_fenced    prints why and returns 1 while fenced

aihub_restore_fence_marker_path() {
  if [[ -n "${AIHUB_RESTORE_FENCE_MARKER:-}" ]]; then
    printf '%s\n' "$AIHUB_RESTORE_FENCE_MARKER"
  elif [[ -n "${APP_DIR:-}" ]]; then
    printf '%s\n' "$APP_DIR/.aihub-restore-fence"
  else
    printf '%s\n' "$HOME/.aihub-restore-fence"
  fi
}

aihub_restore_fence_holds() {
  [[ -e "$(aihub_restore_fence_marker_path)" ]]
}

aihub_refuse_if_restore_fenced() {
  local marker
  marker="$(aihub_restore_fence_marker_path)"
  if [[ -e "$marker" ]]; then
    printf 'refusing: restore fence holds (%s); lift it with scripts/ops/backups/restore-fence.sh lift (#2436)\n' "$marker" >&2
    return 1
  fi
  return 0
}
