#!/usr/bin/env bash
# Shared host backup configuration and pinned tools.
# Callers define fail, CONFIG_FILE, TOOLS_DIR, and STEP_TIMEOUT_SECONDS.
# This file sets tmp_path, rclone_env, age_bin, and db_container.
readonly AGE_VERSION=v1.3.2
readonly AGE_TARBALL_SHA256=cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10
readonly RCLONE_IMAGE=rclone/rclone:1.75.1@sha256:45401ad7410db1d67ffdb58e19059ad20b0d8e0285a60e38bbec55cc1019c7a5
readonly DATABASES=(aihub aihub_sandbox)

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
  # Resolved after sourcing so host config can repoint at the cutover container (#298).
  db_container=${AIHUB_POSTGRES_CONTAINER:-aihub-db}
}

setup_age() {
  age_bin=${AIHUB_BACKUP_AGE_BIN:-$TOOLS_DIR/age-$AGE_VERSION/age}
  [[ -x "$age_bin" ]] && return 0
  mkdir -p -- "$TOOLS_DIR/age-$AGE_VERSION" || fail age_install_directory
  local tarball="$TOOLS_DIR/age-$AGE_VERSION.tar.gz" download_timeout=120
  (( STEP_TIMEOUT_SECONDS >= download_timeout )) || download_timeout=$STEP_TIMEOUT_SECONDS
  curl -fsSL --max-time "$download_timeout" -o "$tarball" \
    "https://github.com/FiloSottile/age/releases/download/$AGE_VERSION/age-$AGE_VERSION-linux-amd64.tar.gz" || fail age_download
  printf '%s  %s\n' "$AGE_TARBALL_SHA256" "$tarball" | sha256sum -c --status - || {
    rm -f -- "$tarball"
    fail age_checksum_mismatch
  }
  tar -xzf "$tarball" -C "$TOOLS_DIR/age-$AGE_VERSION" --strip-components=1 age/age || fail age_extract
  rm -f -- "$tarball"
}

setup_rclone() {
  tmp_path="$(mktemp -d)" || fail tmp_dir
  chmod 700 "$tmp_path"
  rclone_env="$tmp_path/rclone.env"
  # rclone reads its remote from the environment; this file keeps the secret
  # off the command line and out of the process list.
  {
    printf 'RCLONE_CONFIG_R2_TYPE=s3\nRCLONE_CONFIG_R2_PROVIDER=Cloudflare\n'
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

write_metrics_file() { # destination, content on stdin
  local file=$1 dir=${1%/*} tmp="$1.tmp"
  mkdir -p -- "$dir" && chmod 755 "$dir" &&
    cat >"$tmp" && chmod 644 "$tmp" && mv -f -- "$tmp" "$file" || {
      rm -f -- "$tmp"
      return 1
    }
}
