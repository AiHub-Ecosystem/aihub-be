#!/usr/bin/env bash
# Shared host backup configuration and pinned tools.
# Callers define fail, CONFIG_FILE, TOOLS_DIR, and STEP_TIMEOUT_SECONDS.
# This file sets tmp_path, rclone_env, rclone_data_dir, rclone_mount_mode,
# age_bin, age_recipients, age_recipient_args, and both database containers.
readonly AGE_VERSION=v1.3.2
readonly AGE_TARBALL_SHA256=cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10
readonly RCLONE_IMAGE=rclone/rclone:1.75.1@sha256:45401ad7410db1d67ffdb58e19059ad20b0d8e0285a60e38bbec55cc1019c7a5
readonly DATABASES=(aihub aihub_sandbox ielts_speaking_db)
age_recipients=()
age_recipient_args=()
rclone_data_dir=
rclone_mount_mode=ro

load_r2_config() {
  [[ -f "$CONFIG_FILE" ]] || fail config_missing
  [[ "$(stat -c %a "$CONFIG_FILE")" == 600 ]] || fail config_not_mode_600
  # shellcheck disable=SC1090
  source "$CONFIG_FILE" || fail config_unreadable
  local name
  for name in R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET; do
    [[ -n "${!name:-}" ]] || fail "config_missing_$name"
  done
}

# AGE_RECIPIENT holds one or more space-separated age1... public keys.
# Reject empty lists, malformed entries, and duplicates before any upload.
parse_age_recipients() {
  [[ -n "${AGE_RECIPIENT:-}" ]] || fail config_missing_AGE_RECIPIENT
  [[ "$AGE_RECIPIENT" != *$'\n'* && "$AGE_RECIPIENT" != *$'\r'* ]] || fail config_invalid_AGE_RECIPIENT
  local -a raw_recipients=()
  local -A seen=()
  local recipient
  IFS=' ' read -r -a raw_recipients <<<"$AGE_RECIPIENT"
  (( ${#raw_recipients[@]} > 0 )) || fail config_invalid_AGE_RECIPIENT
  age_recipients=()
  age_recipient_args=()
  for recipient in "${raw_recipients[@]}"; do
    [[ "$recipient" =~ ^age1[0-9a-z]+$ ]] || fail config_invalid_AGE_RECIPIENT
    [[ -z "${seen[$recipient]:-}" ]] || fail config_duplicate_AGE_RECIPIENT
    seen["$recipient"]=1
    age_recipients+=("$recipient")
    age_recipient_args+=(-r "$recipient")
  done
}

load_config() {
  load_r2_config
  parse_age_recipients
  # AIHUB databases can move during cutover; Speaking remains on the shared legacy cluster.
  aihub_db_container=${AIHUB_POSTGRES_CONTAINER:-aihub-db}
  db_container=$aihub_db_container
  speaking_db_container=${AIHUB_SPEAKING_POSTGRES_CONTAINER:-aihub-db}
}

database_container() { # db
  case "$1" in
    aihub | aihub_sandbox) printf '%s' "$aihub_db_container" ;;
    ielts_speaking_db) printf '%s' "$speaking_db_container" ;;
    *) return 1 ;;
  esac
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

setup_rclone() { # [ro|rw]
  local mode=${1:-ro}
  [[ "$mode" == ro || "$mode" == rw ]] || fail invalid_rclone_mount_mode
  tmp_path="$(mktemp -d)" || fail tmp_dir
  chmod 700 "$tmp_path"
  rclone_mount_mode=$mode
  if [[ "$mode" == rw ]]; then
    # Keep rclone.env and any decrypted files outside the writable mount.
    rclone_data_dir="$tmp_path/data"
    mkdir -p -- "$rclone_data_dir" && chmod 700 "$rclone_data_dir" || fail tmp_dir
  else
    rclone_data_dir=$tmp_path
  fi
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

# Replaces the calling subshell with timeout so signals sent to a backgrounded
# call reach timeout directly instead of stopping at a wrapper shell.
rclone_exec() {
  exec timeout --signal=TERM --kill-after=10s "${STEP_TIMEOUT_SECONDS}s" \
    sudo -n docker run --rm --env-file "$rclone_env" \
    -v "$rclone_data_dir:/data:$rclone_mount_mode" "$RCLONE_IMAGE" "$@"
}

rclone() { (rclone_exec "$@"); }

remote_prefix() { printf 'r2:%s/%s/%s' "$R2_BUCKET" "$1" "$2"; }

# Filters an `rclone lsf --files-only` listing on stdin down to complete
# dump/manifest pairs, newest first, as "<dump> <manifest>" lines.
complete_dump_pairs() {
  awk '
    /\.dump\.age$/ { dumps[substr($0, 1, length($0) - 9)] = 1; next }
    /\.manifest\.age$/ { manifests[substr($0, 1, length($0) - 13)] = 1 }
    END {
      for (key in dumps)
        if (key in manifests) printf "%s.dump.age %s.manifest.age\n", key, key
    }
  ' | LC_ALL=C sort -t- -k2,2r
}

# One listing of a prefix's complete dump/manifest pairs, newest first, as
# "<dump> <manifest>" lines. Selectors glob *.dump.age only, never the
# manifest sidecar, and the listing is read once instead of one call per
# candidate.
list_dump_pairs() { # db [prefix]
  local db=$1 prefix=${2:-hourly} listing
  listing="$(rclone lsf --files-only "$(remote_prefix "$prefix" "$db")/" 2>/dev/null)" || return $?
  printf '%s\n' "$listing" | complete_dump_pairs
}

write_metrics_file() { # destination, content on stdin
  local file=$1 dir=${1%/*} tmp="$1.tmp"
  mkdir -p -- "$dir" && chmod 755 "$dir" &&
    cat >"$tmp" && chmod 644 "$tmp" && mv -f -- "$tmp" "$file" || {
      rm -f -- "$tmp"
      return 1
    }
}
