#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

readonly REPOSITORY_URL=https://github.com/AiHub-Ecosystem/aihub-be
readonly API_CONFIG=/etc/nginx/conf.d/aihub-api.conf
readonly SANDBOX_CONFIG=/etc/nginx/conf.d/sandbox.conf
readonly NGINX_STAGING=/var/lib/aihub-nginx-staging
readonly NGINX_HELPER=/usr/local/sbin/aihub-nginx-apply
readonly BACKEND_NETWORK=aihub-production_backend
readonly BACKEND_SUBNET=172.16.7.0/24
readonly BACKEND_GATEWAY=172.16.7.1
readonly STATE_DIR=.aihub-deploy-state
readonly HISTORY_FILE=$STATE_DIR/releases.tsv
readonly PENDING_FILE=$STATE_DIR/pending.tsv
readonly GATE_FILE=$STATE_DIR/caller-ip-gate.tsv
# Known-good Compose and nginx inputs, one directory per tier and release SHA.
readonly CONFIG_DIR=$STATE_DIR/config
readonly CONFIG_KEEP=3
# Marks the Sandbox practice-session location the script blocks (ADR-0215, #2208).
readonly PRACTICE_BLOCK_MARKER='# aihub-managed: writing-practice-session-block (#2208)'
readonly DEPLOY_ENV=.aihub-deploy.env
readonly LOCK_FILE=.aihub-deploy.lock
RESOURCE_LOG=

APP_DIR=${APP_DIR:?APP_DIR is required}
AIHUB_IMAGE=${AIHUB_IMAGE:-}
COMMAND=${1:-}
TIER=${2:-}
candidate_restart_baseline=0
edge_monitor_pid=""
edge_monitor_flag=""
edge_monitor_offset=0
edge_monitor_failures=""
edge_monitor_phase="idle"
EDGE_MONITOR_FAILURE_THRESHOLD="${EDGE_MONITOR_FAILURE_THRESHOLD:-3}"
app_container_baseline_ids=()
app_container_baseline_restarts=()
# The nginx config the next apply_slots uses for a tier: empty keeps the live
# one, `template` renders the synced template, a path retargets that file.
# apply_slots reads and clears both, so an override never outlives one call.
nginx_override_production=""
nginx_override_sandbox=""
# What select_rollback_inputs chose for a manual rollback.
rollback_nginx_config=""
rollback_compose_file=docker-compose.production.yml
# True once a rollback holds its image locally, so the candidate is not pulled.
skip_candidate_pull=false

cd "$APP_DIR"
# While a restore fence holds, no deployment starts app slots against a
# database being restored (#2436).
source scripts/ops/host-jobs/restore-fence-guard.sh
aihub_refuse_if_restore_fenced || exit 1
source scripts/ops/blue-green/rate-counter-cutover.sh
source scripts/ops/blue-green/route-withdrawal.sh
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
if ! acquire_deploy_lock "$LOCK_FILE" 180; then
  printf 'another AIHUB deployment or rollback is already running\n' >&2
  exit 1
fi
cleanup_stale_route_snapshots || exit 1

read_env() {
  local key="$1"
  sed -n "s/^${key}=//p" .env.production | tail -n 1 | tr -d '\r'
}

check_backend_network() {
  local actual
  if [[ "$(read_env AIHUB_TRUSTED_PROXY_IP)" != "$BACKEND_GATEWAY" ]]; then
    printf 'AIHUB_TRUSTED_PROXY_IP must match the backend Docker gateway\n' >&2
    return 1
  fi
  if ! actual="$(sudo -n docker network inspect --format \
    '{{range .IPAM.Config}}{{.Subnet}} {{.Gateway}}{{end}}' "$BACKEND_NETWORK" 2>/dev/null)"; then
    printf 'required backend Docker network %s is missing\n' "$BACKEND_NETWORK" >&2
    return 1
  fi
  if [[ "$actual" != "$BACKEND_SUBNET $BACKEND_GATEWAY" ]]; then
    printf 'backend Docker network %s has unexpected IPAM configuration\n' \
      "$BACKEND_NETWORK" >&2
    return 1
  fi
}

check_socket_dir() {
  if [[ -z "$socket_dir" ]]; then
    # Compose bind-mounts this default even while the socket is off; creating it
    # here keeps Docker from creating it as root inside the deployment directory.
    mkdir -p .aihub-socket
    return 0
  fi
  if [[ ! -d "$socket_dir" ]]; then
    printf 'AIHUB_SOCKET_DIR %s is not a directory\n' "$socket_dir" >&2
    return 1
  fi
}

configured_port() {
  local key="$1" default="$2" value
  value="$(read_env "$key")"
  [[ -n "$value" ]] || value="$default"
  if ! [[ "$value" =~ ^[0-9]{1,5}$ ]] || ((10#$value < 1 || 10#$value > 65535)); then
    printf '%s must be a valid TCP port\n' "$key" >&2
    return 1
  fi
  printf '%s\n' "$((10#$value))"
}

sandbox_enabled="$(read_env AIHUB_SANDBOX_ENABLED)"
if [[ -z "$sandbox_enabled" ]]; then
  sandbox_enabled=false
fi
if [[ "$sandbox_enabled" != true && "$sandbox_enabled" != false ]]; then
  printf 'AIHUB_SANDBOX_ENABLED must be true or false\n' >&2
  exit 1
fi
sandbox_routed=false
sandbox_active_slot=a

production_slot_a_port="$(configured_port AIHUB_APP_PORT 3021)"
sandbox_slot_a_port="$(configured_port AIHUB_SANDBOX_APP_PORT 3022)"
reserved_ports=("$production_slot_a_port" 3023)
if [[ "$sandbox_enabled" == true ]]; then
  reserved_ports+=("$sandbox_slot_a_port" 3024)
fi
for ((i = 0; i < ${#reserved_ports[@]}; i += 1)); do
  for ((j = i + 1; j < ${#reserved_ports[@]}; j += 1)); do
    if [[ "${reserved_ports[i]}" == "${reserved_ports[j]}" ]]; then
      printf 'AIHUB deployment slots cannot share port %s\n' "${reserved_ports[i]}" >&2
      exit 1
    fi
  done
done

# Optional. Set, the apps also listen on a Unix socket in this host directory and
# nginx reaches a slot through it; unset, nginx keeps using the published ports.
socket_dir="$(read_env AIHUB_SOCKET_DIR)"
if [[ -n "$socket_dir" ]] && ! [[ "$socket_dir" =~ ^/[A-Za-z0-9._/-]*[A-Za-z0-9._-]$ ]]; then
  printf 'AIHUB_SOCKET_DIR must be an absolute path without spaces or a trailing slash\n' >&2
  exit 1
fi

production_host="$(read_env AIHUB_PRODUCTION_HOST)"
sandbox_host="$(read_env AIHUB_SANDBOX_HOST)"
valid_hostname() {
  local hostname="$1" label
  local -a labels=()
  [[ -n "$hostname" && ${#hostname} -le 253 && "$hostname" != *[!A-Za-z0-9.-]* ]] || return 1
  [[ "$hostname" != .* && "$hostname" != *. ]] || return 1
  IFS=. read -r -a labels <<<"$hostname"
  for label in "${labels[@]}"; do
    [[ -n "$label" && ${#label} -le 63 && "$label" != -* && "$label" != *- ]] || return 1
  done
}
if [[ -z "$production_host" ]]; then
  printf 'AIHUB_PRODUCTION_HOST is required\n' >&2
  exit 1
fi
if ! valid_hostname "$production_host"; then
  printf 'AIHUB_PRODUCTION_HOST must be a DNS hostname\n' >&2
  exit 1
fi
if [[ "$sandbox_enabled" == true && -z "$sandbox_host" ]]; then
  printf 'AIHUB_SANDBOX_HOST is required when Sandbox is enabled\n' >&2
  exit 1
fi
if [[ "$sandbox_enabled" == true ]] && ! valid_hostname "$sandbox_host"; then
  printf 'AIHUB_SANDBOX_HOST must be a DNS hostname\n' >&2
  exit 1
fi
if [[ "$sandbox_enabled" == true && -z "$(read_env AIHUB_SANDBOX_ORG_IDS)" ]]; then
  printf 'AIHUB_SANDBOX_ORG_IDS is required when Sandbox is enabled\n' >&2
  exit 1
fi

write_image_env() {
  local image="$1" signer_image="${AIHUB_SIGNER_IMAGE:-}"
  # A digest, not a tag: a tag can be overwritten after CI booted the image (#366).
  [[ "$image" =~ ^ghcr\.io/aihub-ecosystem/aihub-be@sha256:[a-f0-9]{64}$ ]] || {
    printf 'AIHUB_IMAGE must be an AIHUB image digest reference (ghcr.io/aihub-ecosystem/aihub-be@sha256:<digest>)\n' >&2
    return 1
  }
  if [[ -n "$signer_image" && ! "$signer_image" =~ ^ghcr\.io/aihub-ecosystem/aihub-be@sha256:[a-f0-9]{64}$ ]]; then
    printf 'AIHUB_SIGNER_IMAGE must be an AIHUB image digest reference (ghcr.io/aihub-ecosystem/aihub-be@sha256:<digest>)\n' >&2
    return 1
  fi
  # Compose runs through sudo, which does not preserve CI's image variables.
  {
    printf 'AIHUB_IMAGE=%s\n' "$image"
    if [[ -n "$signer_image" ]]; then
      printf 'AIHUB_SIGNER_IMAGE=%s\n' "$signer_image"
    fi
  } >"$DEPLOY_ENV"
  chmod 600 "$DEPLOY_ENV"
  AIHUB_IMAGE="$image"
}

disable_sandbox_config() {
  local tmp
  tmp="$(mktemp .env.production.XXXXXX)" || return 1
  awk '!/^AIHUB_SANDBOX_ENABLED=/' .env.production >"$tmp" || {
    rm -f "$tmp"
    return 1
  }
  printf 'AIHUB_SANDBOX_ENABLED=false\n' >>"$tmp" || {
    rm -f "$tmp"
    return 1
  }
  chmod --reference=.env.production "$tmp" && mv "$tmp" .env.production || {
    rm -f "$tmp"
    return 1
  }
}

if [[ -n "$AIHUB_IMAGE" && ( "$COMMAND" == deploy || "$COMMAND" == rehearse ) ]]; then
  write_image_env "$AIHUB_IMAGE"
fi

compose=(sudo -n docker compose --env-file .env.production)
if [[ -f "$DEPLOY_ENV" ]]; then
  compose+=(--env-file "$DEPLOY_ENV")
fi
compose+=(-f docker-compose.production.yml --profile blue-green)
compose+=(--profile sandbox)

slot_for_port() {
  local tier="$1" port="$2"
  if [[ "$tier:$port" == "production:$production_slot_a_port" || \
    "$tier:$port" == "sandbox:$sandbox_slot_a_port" ]]; then
    printf a
    return 0
  fi
  case "$tier:$port" in
    production:3023 | sandbox:3024) printf b ;;
    *) printf 'unsupported %s upstream port: %s\n' "$tier" "$port" >&2; return 1 ;;
  esac
}

# The slot a socket path belongs to. Only the file name counts, so a config that
# still names a socket stays readable after AIHUB_SOCKET_DIR is unset.
slot_for_socket() {
  local tier="$1" path="$2"
  case "$tier:${path##*/}" in
    production:app.sock | sandbox:app-sandbox.sock) printf a ;;
    production:app-slot-b.sock | sandbox:app-sandbox-slot-b.sock) printf b ;;
    *) printf 'unsupported %s upstream socket: %s\n' "$tier" "$path" >&2; return 1 ;;
  esac
}

# True when the slot's running container was started with a socket, which is
# what decides how nginx must reach it: such a container listens on TCP only on
# its own loopback, so its published port leads nowhere. A container started
# before the socket was enabled, such as the one a rollback returns to, is
# still reached through its port.
slot_listens_on_socket() {
  local service id
  service="$(service_for_slot "$1" "$2")" || return 1
  id="$(container_id "$service")"
  [[ -n "$id" ]] || return 1
  sudo -n docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id" 2>/dev/null \
    | grep -Fxq "AIHUB_LISTEN_SOCKET=/run/aihub-sock/$service.sock"
}

port_for_slot() {
  case "$1:$2" in
    production:a) printf '%s' "$production_slot_a_port" ;;
    production:b) printf 3023 ;;
    sandbox:a) printf '%s' "$sandbox_slot_a_port" ;;
    sandbox:b) printf 3024 ;;
    *) printf 'unknown deployment slot: %s %s\n' "$1" "$2" >&2; return 1 ;;
  esac
}

other_slot() {
  [[ "$1" == a ]] && printf b || printf a
}

service_for_slot() {
  case "$1:$2" in
    production:a) printf app ;;
    production:b) printf app-slot-b ;;
    sandbox:a) printf app-sandbox ;;
    sandbox:b) printf app-sandbox-slot-b ;;
    *) printf 'unknown deployment slot: %s %s\n' "$1" "$2" >&2; return 1 ;;
  esac
}

active_slot() {
  local tier="$1" config="$2"
  if ! resolve_nginx_upstream "$config"; then
    printf '%s nginx config must have exactly one active upstream\n' "$tier" >&2
    return 1
  fi
  case "$nginx_upstream_address" in
    unix:*) slot_for_socket "$tier" "${nginx_upstream_address#unix:}" ;;
    *) slot_for_port "$tier" "${nginx_upstream_address##*:}" ;;
  esac
}

container_id() {
  local service="$1"
  "${compose[@]}" ps --all --quiet "$service" | head -n 1
}

container_revision() {
  local id="$1"
  [[ -n "$id" ]] || { printf 'missing application container\n' >&2; return 1; }
  sudo -n docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$id"
}

save_service_logs() {
  local service="$1" id revision stamp log_dir log_driver snapshot temporary_snapshot temporary_name
  id="$(container_id "$service")"
  [[ -n "$id" ]] || return 0
  revision="$(container_revision "$id")" || return 1
  [[ "$revision" =~ ^[a-f0-9]{40}$ ]] || revision=unknown
  log_driver="$(sudo -n docker inspect --format '{{.HostConfig.LogConfig.Type}}' "$id" 2>/dev/null)" || return 1
  [[ "$log_driver" == json-file ]] || return 0
  log_dir=deploy-logs
  mkdir -p "$log_dir" && chmod 700 "$log_dir" || return 1
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  temporary_snapshot="$(mktemp "$log_dir/.$service-${revision:0:7}-$stamp.XXXXXX.tmp")" || return 1
  temporary_name="${temporary_snapshot##*/}"
  snapshot="$log_dir/${temporary_name#.}"
  snapshot="${snapshot%.tmp}.log"
  if ! sudo -n docker logs --since 24h --timestamps "$id" 2>&1 \
    | tail -c 20000000 \
    | awk '/^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/' \
      >"$temporary_snapshot"; then
    rm -f -- "$temporary_snapshot"
    return 1
  fi
  if [[ -s "$temporary_snapshot" ]]; then
    mv -- "$temporary_snapshot" "$snapshot" || {
      rm -f -- "$temporary_snapshot"
      return 1
    }
  else
    rm -f -- "$temporary_snapshot"
  fi
}

write_app_logging_override() {
  local service="$1" destination="$2" app_tag
  case "$service" in
    app | app-slot-b) app_tag=aihub-production ;;
    app-sandbox | app-sandbox-slot-b) app_tag=aihub-sandbox ;;
    *) printf 'unsupported app service for log override: %s\n' "$service" >&2; return 1 ;;
  esac
  cat >"$destination" <<EOF
services:
  $service:
    logging: !override
      driver: syslog
      options:
        syslog-address: tcp://127.0.0.1:1514
        syslog-format: rfc5424micro
        cache-disabled: "true"
        mode: non-blocking
        max-buffer-size: 16m
        tag: $app_tag
EOF
  chmod 0600 "$destination"
}

refresh_stopped_app_logging() {
  local tier="$1" service="$2" old_sha="$3"
  local id driver cache_disabled image replacement_id replacement_driver replacement_cache env_file logging_override
  local release_compose compose_index status=0
  local -a release_compose_command replacement_compose restore_compose
  id="$(container_id "$service")"
  [[ -n "$id" ]] || return 0
  driver="$(sudo -n docker inspect --format '{{.HostConfig.LogConfig.Type}}' "$id")" || return 1
  cache_disabled="$(sudo -n docker inspect --format '{{index .HostConfig.LogConfig.Config "cache-disabled"}}' "$id")" || return 1
  if [[ "$driver" == syslog && "$cache_disabled" == true ]]; then
    return 0
  fi
  case "$tier:$service" in
    production:app | production:app-slot-b) ;;
    sandbox:app-sandbox | sandbox:app-sandbox-slot-b) ;;
    *) printf 'unsupported app service for log refresh: %s/%s\n' "$tier" "$service" >&2; return 1 ;;
  esac
  if [[ "$driver" != json-file && "$driver" != syslog ]]; then
    printf '%s has unsupported app log driver %s\n' "$service" "$driver" >&2
    return 1
  fi
  if [[ "$(sudo -n docker inspect --format '{{.State.Running}}' "$id")" == true ]]; then
    printf '%s must be stopped before its logging config is refreshed\n' "$service" >&2
    return 1
  fi
  [[ "$old_sha" =~ ^[a-f0-9]{40}$ ]] || return 1
  release_compose="$(retained_dir "$tier" "$old_sha")/docker-compose.production.yml"
  if [[ ! -s "$release_compose" ]]; then
    printf 'missing retained Compose config for %s release %s; preserving its container\n' "$tier" "$old_sha" >&2
    return 1
  fi
  [[ "$driver" != json-file ]] || save_service_logs "$service" || return 1
  image="$(sudo -n docker inspect --format '{{.Config.Image}}' "$id")" || return 1
  [[ -n "$image" ]] || return 1
  env_file="$(mktemp "$STATE_DIR/legacy-app-image.XXXXXX")" || return 1
  logging_override="$(mktemp "$STATE_DIR/legacy-app-logging.XXXXXX.yml")" || {
    rm -f -- "$env_file"
    return 1
  }
  if ! printf 'AIHUB_IMAGE=%s\n' "$image" >"$env_file" || ! chmod 0600 "$env_file"; then
    rm -f -- "$env_file" "$logging_override"
    return 1
  fi
  write_app_logging_override "$service" "$logging_override" || {
    rm -f -- "$env_file" "$logging_override"
    return 1
  }

  for ((compose_index = 0; compose_index < ${#compose[@]}; compose_index += 1)); do
    case "${compose[compose_index]}" in
      -f | --file | --project-directory) compose_index=$((compose_index + 1)) ;;
      *) release_compose_command+=("${compose[compose_index]}") ;;
    esac
  done
  release_compose_command+=(--env-file "$env_file" --project-directory "$PWD" -f "$release_compose")
  restore_compose=("${release_compose_command[@]}")
  replacement_compose=("${release_compose_command[@]}" -f "$logging_override")
  "${replacement_compose[@]}" up --no-start --force-recreate --no-deps --no-build "$service" || status=$?
  if [[ "$status" -eq 0 ]]; then
    replacement_id="$(container_id "$service")"
    if [[ -z "$replacement_id" || "$replacement_id" == "$id" ]]; then
      printf '%s logging refresh did not replace its legacy container\n' "$service" >&2
      status=1
    else
      replacement_driver="$(sudo -n docker inspect --format '{{.HostConfig.LogConfig.Type}}' "$replacement_id")" || status=$?
      replacement_cache="$(sudo -n docker inspect --format '{{index .HostConfig.LogConfig.Config "cache-disabled"}}' "$replacement_id")" || status=$?
      if [[ "$replacement_driver" != syslog || "$replacement_cache" != true ]]; then
        printf '%s logging refresh did not apply the bounded syslog driver\n' "$service" >&2
        status=1
      elif ! replace_app_container_baseline "$id" "$replacement_id"; then
        status=1
      fi
    fi
  fi
  if [[ "$status" -ne 0 ]]; then
    printf 'restoring stopped %s from its retained Compose config after log refresh failure\n' "$service" >&2
    if ! "${restore_compose[@]}" up --no-start --force-recreate --no-deps --no-build "$service"; then
      printf 'could not restore stopped %s; operator recovery is required\n' "$service" >&2
      rm -f -- "$env_file" "$logging_override"
      return 1
    fi
    replacement_id="$(container_id "$service")"
    if [[ -z "$replacement_id" ]] || ! replace_app_container_baseline "$id" "$replacement_id"; then
      printf 'could not verify the restored %s container baseline\n' "$service" >&2
      rm -f -- "$env_file" "$logging_override"
      return 1
    fi
    rm -f -- "$env_file" "$logging_override"
    return 1
  fi
  rm -f -- "$env_file" "$logging_override"
}

container_running() {
  local id="$1"
  [[ "$(sudo -n docker inspect --format '{{.State.Running}}' "$id")" == true ]]
}

container_probe_path() {
  local id="$1" allow_legacy="${2:-false}"
  local current=/app/scripts/ops/monitoring/probe-runtime-dependencies.cjs
  local legacy=/app/scripts/ops/probe-runtime-dependencies.cjs
  if sudo -n docker exec "$id" test -f "$current"; then
    printf '%s\n' "$current"
  elif [[ "$allow_legacy" == true ]] && sudo -n docker exec "$id" test -f "$legacy"; then
    printf '%s\n' "$legacy"
  else
    printf 'runtime dependency probe is missing from container %s\n' "$id" >&2
    return 1
  fi
}

# The slot's Runtime tier comes from its Compose service name, not from the
# container's own declaration, so a container declared with the wrong tier
# cannot vouch for itself (ADR-0243).
container_expected_tier() {
  local id="$1" service
  service="$(sudo -n docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$id")" || return 1
  if [[ -z "$service" ]]; then
    printf 'container %s has no Compose service label\n' "$id" >&2
    return 1
  fi
  if [[ "$service" == *sandbox* ]]; then printf 'sandbox\n'; else printf 'production\n'; fi
}

container_ready() {
  local id="$1" status="$2" probe_path tier probe_command
  [[ "$status" == healthy ]] || return 1
  tier="$(container_expected_tier "$id")" || return 1
  probe_command='
    require(process.argv[1]).probeReadiness(undefined, process.env.AIHUB_EXPECTED_RUNTIME_TIER)
      .then((result) => {
        console.log(result.name + ": " + (result.ok ? "PASS" : "FAIL") + " (" + result.result + ")");
        process.exitCode = result.ok ? 0 : 1;
      })
      .catch(() => {
        console.error("readiness probe failed unexpectedly");
        process.exitCode = 1;
      });
  '
  if [[ -n "${AIHUB_IMAGE:-}" ]]; then
    # Use the release image's probe against older slots before cutover.
    sudo -n docker run --rm --network "container:$id" \
      -e "AIHUB_EXPECTED_RUNTIME_TIER=$tier" --entrypoint node "$AIHUB_IMAGE" \
      -e "$probe_command" /app/scripts/ops/monitoring/probe-runtime-dependencies.cjs
  else
    probe_path="$(container_probe_path "$id" true)" || return 1
    sudo -n docker exec -e "AIHUB_EXPECTED_RUNTIME_TIER=$tier" "$id" \
      node -e "$probe_command" "$probe_path"
  fi
}

candidate_state_safe() {
  local id="$1" baseline_restart_count="$2" state status oom_killed restart_count
  state="$(sudo -n docker inspect --format '{{.State.Status}} {{.State.OOMKilled}} {{.RestartCount}}' "$id")" || return 1
  read -r status oom_killed restart_count <<<"$state"
  if [[ "$status" != running || "$oom_killed" != false || "$restart_count" != "$baseline_restart_count" ]]; then
    printf 'candidate state is unsafe status=%s oom_killed=%s restart_count=%s baseline=%s\n' \
      "$status" "$oom_killed" "$restart_count" "$baseline_restart_count" >&2
    return 1
  fi
}

capture_running_app_baseline() {
  local id state status oom_killed restart_count
  local -a ids=()
  app_container_baseline_ids=()
  app_container_baseline_restarts=()
  mapfile -t ids < <(sudo -n docker ps --no-trunc --quiet --filter "label=org.opencontainers.image.source=${REPOSITORY_URL}")
  if [[ "${#ids[@]}" -eq 0 ]]; then
    printf 'no running AIHUB application containers found for rollout baseline\n' >&2
    return 1
  fi
  for id in "${ids[@]}"; do
    state="$(sudo -n docker inspect --format '{{.State.Status}} {{.State.OOMKilled}} {{.RestartCount}}' "$id")" || return 1
    read -r status oom_killed restart_count <<<"$state"
    if [[ "$status" != running || "$oom_killed" != false ]]; then
      printf 'AIHUB application container is unsafe before candidate start id=%s status=%s oom_killed=%s\n' \
        "$id" "$status" "$oom_killed" >&2
      return 1
    fi
    app_container_baseline_ids+=("$id")
    app_container_baseline_restarts+=("$restart_count")
  done
}

replace_app_container_baseline() {
  local previous_id="$1" replacement_id="$2" state status oom_killed restart_count index
  state="$(sudo -n docker inspect --format '{{.State.Status}} {{.State.OOMKilled}} {{.RestartCount}}' "$replacement_id")" || return 1
  read -r status oom_killed restart_count <<<"$state"
  if [[ ( "$status" != created && "$status" != exited ) || "$oom_killed" != false ]]; then
    printf 'refreshed app container has unsafe baseline state id=%s status=%s oom_killed=%s\n' \
      "$replacement_id" "$status" "$oom_killed" >&2
    return 1
  fi
  for ((index = 0; index < ${#app_container_baseline_ids[@]}; index += 1)); do
    if [[ "${app_container_baseline_ids[index]}" == "$previous_id" ]]; then
      app_container_baseline_ids[index]="$replacement_id"
      app_container_baseline_restarts[index]="$restart_count"
      return 0
    fi
  done
  printf 'refreshed app container was not in the rollout baseline id=%s\n' "$previous_id" >&2
  return 1
}

app_containers_safe() {
  local excluded_id="${1:-}" candidate_id="${2:-}" id current_id known_id known state status oom_killed restart_count expected_restart_count i running_ids_output
  local -a running_ids=()
  running_ids_output="$(sudo -n docker ps --no-trunc --quiet --filter "label=org.opencontainers.image.source=${REPOSITORY_URL}")" || return 1
  if [[ -n "$running_ids_output" ]]; then
    mapfile -t running_ids <<<"$running_ids_output"
  fi
  for current_id in "${running_ids[@]}"; do
    if [[ "$current_id" == "$excluded_id" ]]; then
      printf 'drained AIHUB application container is still running id=%s\n' "$current_id" >&2
      return 1
    fi
    [[ -n "$candidate_id" && "$current_id" == "$candidate_id" ]] && continue
    known=false
    for known_id in "${app_container_baseline_ids[@]}"; do
      [[ "$current_id" == "$known_id" ]] && known=true && break
    done
    if [[ "$known" != true ]]; then
      printf 'unexpected running AIHUB application container id=%s\n' "$current_id" >&2
      return 1
    fi
  done
  for ((i = 0; i < ${#app_container_baseline_ids[@]}; i += 1)); do
    id="${app_container_baseline_ids[i]}"
    expected_restart_count="${app_container_baseline_restarts[i]}"
    state="$(sudo -n docker inspect --format '{{.State.Status}} {{.State.OOMKilled}} {{.RestartCount}}' "$id")" || {
      printf 'could not inspect baseline AIHUB application container id=%s\n' "$id" >&2
      return 1
    }
    read -r status oom_killed restart_count <<<"$state"
    if [[ "$id" == "$excluded_id" ]]; then
      # A drained container is allowed to be stopped, but never to have OOMed or
      # restarted while it was finishing an in-flight request.
      if [[ "$oom_killed" != false || "$restart_count" != "$expected_restart_count" ]]; then
        printf 'drained AIHUB application container changed id=%s status=%s oom_killed=%s restart_count=%s baseline=%s\n' \
          "$id" "$status" "$oom_killed" "$restart_count" "$expected_restart_count" >&2
        return 1
      fi
      continue
    fi
    if [[ "$status" != running || "$oom_killed" != false || "$restart_count" != "$expected_restart_count" ]]; then
      printf 'baseline AIHUB application container changed id=%s status=%s oom_killed=%s restart_count=%s baseline=%s\n' \
        "$id" "$status" "$oom_killed" "$restart_count" "$expected_restart_count" >&2
      return 1
    fi
  done
}

compose_override_supported() {
  local version major minor patch
  version="$(sudo -n docker compose version --short 2>/dev/null)" || return 1
  version="${version#v}"
  [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || return 1
  major="${BASH_REMATCH[1]}"
  minor="${BASH_REMATCH[2]}"
  patch="${BASH_REMATCH[3]}"
  ((major > 2 || (major == 2 && (minor > 24 || (minor == 24 && patch >= 4)))))
}

probe_container_dependencies() {
  local id="$1" allow_legacy="${2:-false}" probe_path tier
  probe_path="$(container_probe_path "$id" "$allow_legacy")" || return 1
  tier="$(container_expected_tier "$id")" || return 1
  sudo -n docker exec -e "AIHUB_EXPECTED_RUNTIME_TIER=$tier" "$id" node "$probe_path"
}

probe_host() {
  local tier="$1" hostname="$2" phase="${3:-${edge_monitor_phase:-idle}}"
  local started_at ended_at raw code status duration
  started_at="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  raw="$(curl --silent --show-error --max-time 4 -o /dev/null -w '%{http_code}\t%{time_total}' \
    "https://${hostname}/health" 2>/dev/null || true)"
  [[ -n "$raw" ]] || raw=$'000request_error\t4.000'
  ended_at="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  code="${raw%%$'\t'*}"
  duration="${raw#*$'\t'}"
  if [[ "$code" == "000" || -z "$code" ]]; then
    status="000request_error"
  else
    status="$code"
  fi
  [[ -n "$duration" && "$duration" != "$code" ]] || duration="0.000"
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$started_at" "$ended_at" "$tier" "$status" "$duration" "$phase" \
    >>"$STATE_DIR/edge-probes.tsv" || {
    printf 'could not record public edge probe for %s\n' "$tier" >&2
    return 1
  }
  if [[ "$status" =~ ^2[0-9][0-9]$ ]]; then
    return 0
  fi
  printf 'public /health failed for %s: %s (phase=%s duration=%ss)\n' "$tier" "$status" "$phase" "$duration" >&2
  return 1
}

probe_all() {
  local phase="${1:-preflight}" failed=0 production_pid sandbox_pid=
  probe_host production "$production_host" "$phase" &
  production_pid="$!"
  if [[ "$sandbox_routed" == true ]]; then
    probe_host sandbox "$sandbox_host" "$phase" &
    sandbox_pid="$!"
  fi
  wait "$production_pid" || failed=1
  [[ -z "$sandbox_pid" ]] || wait "$sandbox_pid" || failed=1
  return "$failed"
}

probe_window() {
  # An optional stop file ends the window early, but only once every probe it
  # already launched has appended its sample; otherwise a shutdown could race
  # an in-flight curl and lose the failure it recorded. With a stop file, a
  # zero-second window runs until that file appears.
  local seconds="$1" stop_file="${2:-}" phase="${3:-${edge_monitor_phase:-window}}"
  local attempt=0 next_at delay running_pids pid
  local log="$STATE_DIR/edge-probes.tsv" offset=0
  [[ -f "$log" ]] && offset="$(stat -c %s "$log")"
  local -a probe_pids=() pending_pids=() failed_tiers=()
  next_at=$SECONDS
  while [[ -n "$stop_file" && ! -f "$stop_file" ]] ||
    { [[ -z "$stop_file" ]] && ((attempt < seconds)); }; do
    delay=$((next_at - SECONDS))
    if ((delay > 0)); then sleep "$delay"; fi
    if [[ -z "$stop_file" || ! -f "$stop_file" ]]; then
      probe_host production "$production_host" "$phase" &
      probe_pids+=("$!")
      if [[ "$sandbox_routed" == true ]]; then
        probe_host sandbox "$sandbox_host" "$phase" &
        probe_pids+=("$!")
      fi
    fi
    next_at=$((next_at + 1))
    running_pids=" $(jobs -pr | tr '\n' ' ') "
    pending_pids=()
    for pid in "${probe_pids[@]}"; do
      if [[ "$running_pids" == *" $pid "* ]]; then
        pending_pids+=("$pid")
      else
        wait "$pid" || true
      fi
    done
    probe_pids=("${pending_pids[@]}")
    if [[ -n "$stop_file" && -f "$stop_file" && "${#probe_pids[@]}" -eq 0 ]]; then
      break
    fi
    attempt=$((attempt + 1))
  done
  for pid in "${probe_pids[@]}"; do
    wait "$pid" || true
  done
  mapfile -t failed_tiers < <(failed_edge_tiers "$offset")
  for tier in "${failed_tiers[@]}"; do
    [[ -n "$tier" ]] && return 1
  done
  return 0
}

# The upstream nginx reaches a slot through.
slot_target() {
  local tier="$1" slot="$2"
  if [[ -n "$socket_dir" ]] && slot_listens_on_socket "$tier" "$slot"; then
    printf 'unix:%s/%s.sock\n' "$socket_dir" "$(service_for_slot "$tier" "$slot")"
  else
    printf '127.0.0.1:%s\n' "$(port_for_slot "$tier" "$slot")"
  fi
}

# The tier and slot a Compose service runs as; inverse of service_for_slot.
tier_slot_for_service() {
  case "$1" in
    app) printf 'production a\n' ;;
    app-slot-b) printf 'production b\n' ;;
    app-sandbox) printf 'sandbox a\n' ;;
    app-sandbox-slot-b) printf 'sandbox b\n' ;;
    *) printf 'unknown application service: %s\n' "$1" >&2; return 1 ;;
  esac
}

# True when the configured ingress nginx will use for this service accepts HTTP
# from the host: its Unix socket when slot_target renders one, else its
# published port. Loopback health inside the container proves neither, since
# the app opens TCP before its socket (src/main.ts). curl is already a host
# dependency of this script (probe_host), so --unix-socket adds none.
probe_service_ingress() {
  local service="$1" tier slot target pair
  pair="$(tier_slot_for_service "$service")" || return 1
  read -r tier slot <<<"$pair"
  target="$(slot_target "$tier" "$slot")" || return 1
  if [[ "$target" == unix:* ]]; then
    curl --silent --fail --max-time 2 --output /dev/null \
      --unix-socket "${target#unix:}" http://localhost/health
  else
    curl --silent --fail --max-time 2 --output /dev/null "http://${target}/health"
  fi
}

# The address the per-slot scrape upstream of a slot names (#2313). A slot with
# a container follows that container, as slot_target does. With the socket on,
# a slot with no container yet gets its socket, because the next container
# Compose starts there listens on it.
slot_scrape_target() {
  local tier="$1" slot="$2" service
  if [[ -n "$socket_dir" ]]; then
    service="$(service_for_slot "$tier" "$slot")" || return 1
    if [[ -z "$(container_id "$service")" ]] || slot_listens_on_socket "$tier" "$slot"; then
      printf 'unix:%s/%s.sock\n' "$socket_dir" "$service"
      return 0
    fi
  fi
  printf '127.0.0.1:%s\n' "$(port_for_slot "$tier" "$slot")"
}

# Points each marked per-slot scrape upstream of a rendered config at its own
# slot, whichever slot serves traffic (#2313). The lines keep their max_fails
# parameter, which keeps them out of the active-upstream readers.
render_slot_scrape_targets() {
  local tier="$1" config="$2" slot target rendered expressions=()
  for slot in a b; do
    target="$(slot_scrape_target "$tier" "$slot")" || return 1
    expressions+=(-e "s|^([[:space:]]*server[[:space:]]+)[^[:space:];]+([[:space:]]+max_fails=0;[[:space:]]*# aihub-slot-scrape ${slot})[[:space:]]*\$|\\1${target}\\2|")
  done
  rendered="$(mktemp "${config}.slots.XXXXXX")" || return 1
  if sed -E "${expressions[@]}" "$config" >"$rendered" && cat "$rendered" >"$config"; then
    rm -f "$rendered"
    return 0
  fi
  rm -f "$rendered"
  return 1
}

# An already rendered config with every upstream pointed at another slot. Used to
# keep a policy that is not the current template: the live one, or the one a
# release was serving with.
retarget_config() {
  local tier="$1" slot="$2" source="$3" output="$4" target
  target="$(slot_target "$tier" "$slot")" || return 1
  rewrite_nginx_upstream "$tier" "$target" "$source" "$output" || return 1
  render_slot_scrape_targets "$tier" "$output"
}

# Which nginx config a tier is rendered from: an override, else the live config
# so a change to one tier leaves the other's policy alone, else the template.
config_source() {
  local tier="$1" override="$nginx_override_production" live="$API_CONFIG"
  if [[ "$tier" == sandbox ]]; then
    override="$nginx_override_sandbox"
    live="$SANDBOX_CONFIG"
  fi
  if [[ -n "$override" ]]; then
    printf '%s\n' "$override"
  elif [[ -s "$live" ]]; then
    printf '%s\n' "$live"
  else
    printf 'template\n'
  fi
}

render_config() {
  local tier="$1" slot="$2" output="$3" source="${4:-template}" template default_port target
  if [[ "$source" != template ]]; then
    retarget_config "$tier" "$slot" "$source" "$output"
    return
  fi
  default_port=3021
  template=ops/nginx/aihub-api.conf
  if [[ "$tier" == sandbox ]]; then
    default_port=3022
    template=ops/nginx/sandbox.conf
  fi
  if ! resolve_nginx_upstream "$template" || [[ "$nginx_upstream_address" != "127.0.0.1:$default_port" ]]; then
    printf '%s nginx source must use its slot-A port %s\n' "$tier" "$default_port" >&2
    return 1
  fi
  target="$(slot_target "$tier" "$slot")" || return 1
  rewrite_nginx_upstream "$tier" "$target" "$template" "$output" || return 1
  render_slot_scrape_targets "$tier" "$output"
}

# ADR-0215 (#2208): an image that predates stored Writing practice-session
# assignments and the Dev pause ships no 0083 migration. While such an image
# serves Sandbox, its practice-session route is blocked at the edge. An image
# that cannot be inspected counts as one of those.
practice_sessions_honored() {
  local service id
  service="$(service_for_slot sandbox "$1")" || return 1
  id="$(container_id "$service")"
  [[ -n "$id" ]] || return 1
  sudo -n docker cp \
    "$id:/app/prisma/migrations/0083_writing_practice_session_routing/migration.sql" - >/dev/null 2>&1
}

# Rewrites the practice-session location of a rendered Sandbox policy into the
# managed block, or keeps the block it already is. Any other form is refused:
# the route is never guessed open. The block repeats the server's HSTS header,
# because a location's own add_header stops nginx inheriting the server's.
block_practice_sessions() {
  local config="$1" block status=0
  block="$(printf '%s\n' \
    'location ^~ /v2/ielts/writing/practice-sessions/ {' \
    "    $PRACTICE_BLOCK_MARKER" \
    '    # The serving image predates stored practice-session assignments (ADR-0215).' \
    '    __AIHUB_SERVER_HSTS__' \
    '    default_type application/json;' \
    '    add_header X-AIHUB-Edge-Block writing-practice-session always;' \
    '    add_header Retry-After 300 always;' \
    "    return 503 '{\"error\":{\"code\":\"AI_SERVICE_UNAVAILABLE\",\"message\":\"Writing practice sessions are temporarily unavailable.\",\"request_id\":\"\$request_id\",\"retryable\":true,\"retry_after_ms\":300000}}';" \
    '}')"
  PRACTICE_BLOCK="$block" PRACTICE_BLOCK_MARKER="$PRACTICE_BLOCK_MARKER" awk '
    BEGIN { lines = split(ENVIRON["PRACTICE_BLOCK"], block, "\n") }
    state == 0 && hsts == "" && /^[[:space:]]*add_header[[:space:]]+Strict-Transport-Security[[:space:]]/ {
      hsts = $0
      sub(/^[[:space:]]+/, "", hsts)
    }
    state == 0 && /^[[:space:]]*location \^~ \/v2\/ielts\/writing\/practice-sessions\/ \{[[:space:]]*$/ {
      indent = $0
      sub(/location.*/, "", indent)
      head = $0
      body = ""
      state = 1
      found++
      next
    }
    state == 1 && /^[[:space:]]*}[[:space:]]*$/ {
      if (index(body, ENVIRON["PRACTICE_BLOCK_MARKER"]) > 0) {
        printf "%s\n%s%s\n", head, body, $0
      } else if (body ~ /proxy_pass[[:space:]]/) {
        for (i = 1; i <= lines; i++) {
          if (block[i] !~ /__AIHUB_SERVER_HSTS__/) print indent block[i]
          else if (hsts != "") print indent "    " hsts
        }
      } else {
        exit 3
      }
      state = 0
      next
    }
    state == 1 { body = body $0 "\n"; next }
    { print }
    END {
      if (state != 0) exit 3
      if (found != 1) exit 2
    }
  ' "$config" >"$config.blocked" || status=$?
  if [[ "$status" -ne 0 ]]; then
    rm -f "$config.blocked"
    printf 'the Sandbox practice-session location is missing or not recognised, so a pre-assignment image cannot be exposed (ADR-0215). Restore it from ops/nginx/sandbox.conf or block it per docs/operations/sandbox-provisioning.md#writing-practice-session-routing\n' >&2
    return 1
  fi
  mv -f "$config.blocked" "$config"
}

# Decides the practice-session route for the Sandbox slot a rendered policy will
# serve. Prints `true` when that policy carries a block the edge has to prove.
render_practice_policy() {
  local slot="$1" config="$2"
  if ! practice_sessions_honored "$slot"; then
    block_practice_sessions "$config" || return 1
    printf 'true\n'
    return 0
  fi
  if grep -Fq "$PRACTICE_BLOCK_MARKER" "$config"; then
    printf 'warning: Sandbox slot %s honors practice-session assignments, but its nginx policy keeps the practice-session block; restore the route per docs/operations/sandbox-provisioning.md#writing-practice-session-routing\n' \
      "$slot" >&2
  fi
  printf 'false\n'
}

practice_block_answered() {
  [[ "$1" =~ ^HTTP/[0-9.]+\ 503 ]] &&
    grep -qi '^x-aihub-edge-block: writing-practice-session' <<<"$1"
}

# Proves on the public edge that the reloaded policy answers the route itself,
# on the Sandbox hostname and for a Sandbox key on the Production one.
# nginx returns before proxying, so the probe reaches neither AIHUB nor Writing.
verify_practice_block() {
  local headers="" shared_headers=""
  local path=/v2/ielts/writing/practice-sessions/00000000-0000-4000-8000-000000000000/micro-exercises
  if [[ -e "$STATE_DIR/rate-maintenance-sandbox" ]]; then verify_rate_maintenance sandbox; return $?; fi
  if route_withdrawn sandbox "$(active_slot sandbox "$SANDBOX_CONFIG")"; then verify_route_withdrawal sandbox; return $?; fi
  if grep -Fq "$PRACTICE_BLOCK_MARKER" "$SANDBOX_CONFIG"; then
    headers="$(curl --silent --max-time 4 --output /dev/null --dump-header - --request POST \
      "https://${sandbox_host}${path}" 2>/dev/null)" || headers=""
    shared_headers="$(curl_as_sandbox_key --output /dev/null --dump-header - --request POST \
      "https://${production_host}${path}" 2>/dev/null)" || shared_headers=""
  fi
  if practice_block_answered "$headers" && practice_block_answered "$shared_headers"; then
    return 0
  fi
  printf 'practice-session block not verified on sandbox: the practice-session route may reach a pre-assignment image. Block it per docs/operations/sandbox-provisioning.md#writing-practice-session-routing\n' >&2
  return 1
}

apply_slots() {
  local api_slot="$1" sandbox_slot="$2" include_sandbox="${3:-$sandbox_routed}" api_tmp sandbox_tmp
  local api_source sandbox_source helper_status practice_block=false preserve_policy="${4:-false}"
  api_source="$(config_source production)"
  sandbox_source="$(config_source sandbox)"
  nginx_override_production=""
  nginx_override_sandbox=""
  api_tmp="$(mktemp)"
  sandbox_tmp="$(mktemp)"
  if [[ "$preserve_policy" == true ]]; then cp "$api_source" "$api_tmp" || return 1;
  else render_config production "$api_slot" "$api_tmp" "$api_source" || return 1; fi
  render_route_withdrawal production "$api_slot" "$api_tmp" || return 1
  render_rate_maintenance production "$api_tmp" || return 1
  if [[ "$include_sandbox" == true ]]; then
    if [[ "$preserve_policy" == true ]]; then cp "$sandbox_source" "$sandbox_tmp" || return 1;
    else render_config sandbox "$sandbox_slot" "$sandbox_tmp" "$sandbox_source" || return 1; fi
    render_route_withdrawal sandbox "$sandbox_slot" "$sandbox_tmp" || return 1
    render_rate_maintenance sandbox "$sandbox_tmp" || return 1
    # Decided before the one reload that switches the slot, so the route never
    # reaches a pre-assignment image unblocked.
    if [[ "$preserve_policy" != true ]]; then
      practice_block="$(render_practice_policy "$sandbox_slot" "$sandbox_tmp")" || {
      rm -f "$api_tmp" "$sandbox_tmp"
      return 1
      }
    fi
    render_sandbox_key_gates "$api_tmp" "$sandbox_tmp" || return 1
    render_sandbox_key_route "$api_tmp" "$sandbox_tmp" || return 1
    # A policy this reload leaves as it is was proven when it went live; a
    # Production deploy must not hinge on probing it again. The first apply that
    # adds the gate to the Production policy still has to prove it.
    if [[ "$practice_block" == true ]] && cmp -s "$sandbox_tmp" "$SANDBOX_CONFIG" &&
      [[ -n "$(sandbox_key_gate "$API_CONFIG")" ]]; then
      practice_block=false
    fi
  else
    render_sandbox_key_gates "$api_tmp" || return 1
    render_sandbox_key_route "$api_tmp" || return 1
  fi
  install -o "$(id -u)" -g "$(id -g)" -m 0644 "$api_tmp" "$NGINX_STAGING/aihub-api.conf"
  if [[ "$include_sandbox" == true ]]; then
    install -o "$(id -u)" -g "$(id -g)" -m 0644 "$sandbox_tmp" "$NGINX_STAGING/sandbox.conf"
  else
    rm -f "$NGINX_STAGING/sandbox.conf"
  fi
  install -o "$(id -u)" -g "$(id -g)" -m 0644 \
    ops/nginx/00-aihub-log-format.conf "$NGINX_STAGING/00-aihub-log-format.conf"
  install -o "$(id -u)" -g "$(id -g)" -m 0644 \
    ops/nginx/aihub-access-logrotate "$NGINX_STAGING/aihub-access-logrotate"
  install -o "$(id -u)" -g "$(id -g)" -m 0644 \
    ops/logs/30-aihub-app-logs.conf "$NGINX_STAGING/30-aihub-app-logs.conf"
  install -o "$(id -u)" -g "$(id -g)" -m 0644 \
    ops/logs/aihub-app-logrotate "$NGINX_STAGING/aihub-app-logrotate"
  rm -f "$api_tmp" "$sandbox_tmp"
  helper_status="$(sudo -n "$NGINX_HELPER" | tail -n 1)"
  if [[ "$helper_status" != AIHUB_HOST_CONFIG_VERSION=6 ]]; then
    printf 'The installed AIHUB host helper does not support the managed app-log sink.\n' >&2
    return 1
  fi
  [[ "$(active_slot production "$API_CONFIG")" == "$api_slot" ]] || return 1
  if [[ "$include_sandbox" == true ]]; then
    [[ "$(active_slot sandbox "$SANDBOX_CONFIG")" == "$sandbox_slot" ]] || return 1
    [[ "$practice_block" == false ]] || verify_practice_block
  else
    clear_route_state sandbox || return 1
  fi
}

app_container_names() {
  sudo -n docker ps --filter "label=org.opencontainers.image.source=${REPOSITORY_URL}" --format '{{.Names}} {{.Status}}'
}

assert_container_count() {
  local expected="$1" names count
  names="$(app_container_names)"
  count="$(printf '%s\n' "$names" | sed '/^[[:space:]]*$/d' | wc -l | tr -d ' ')"
  if [[ "$count" -ne "$expected" ]]; then
    printf 'AIHUB application container count is %s; expected %s. Review unmanaged or stale containers before rollout.\n%s\n' \
      "$count" "$expected" "$names" >&2
    return 1
  fi
}

stop_sandbox_services() {
  local service id
  for service in app-sandbox app-sandbox-slot-b; do
    id="$(container_id "$service")"
    if [[ -n "$id" ]] && container_running "$id"; then
      "${compose[@]}" stop "$service" || return 1
    fi
  done
}

load_sandbox_route_state() {
  sandbox_routed=false
  sandbox_active_slot=a
  if [[ -f "$SANDBOX_CONFIG" ]]; then
    sandbox_active_slot="$(active_slot sandbox "$SANDBOX_CONFIG")" || return 1
    sandbox_routed=true
  fi
}

reconcile_sandbox_configuration() {
  local api_slot
  if [[ "$sandbox_enabled" == true ]]; then
    load_sandbox_route_state || return 1
    if [[ "$sandbox_routed" != true ]]; then
      # With no managed route, stale direct-Compose Sandbox containers are not serving traffic.
      stop_sandbox_services || return 1
      assert_container_count 1 || return 1
    fi
    return 0
  fi

  api_slot="$(active_slot production "$API_CONFIG")" || return 1
  if [[ -f "$SANDBOX_CONFIG" ]]; then
    apply_slots "$api_slot" a false || return 1
  fi
  sandbox_routed=false
  clear_route_state sandbox || return 1
  stop_sandbox_services || return 1
  assert_container_count 1
}

capture_resources() {
  local label="$1" log="$RESOURCE_LOG" total_before idle_before total_after idle_after host_cpu_percent vcpus ids
  if [[ -z "$log" ]]; then
    log="$STATE_DIR/resources-$(date -u +%Y%m%dT%H%M%SZ).log"
    RESOURCE_LOG="$log"
  fi
  read -r total_before idle_before < <(
    awk '$1 == "cpu" { print $2 + $3 + $4 + $5 + $6 + $7 + $8 + $9, $5 + $6; exit }' /proc/stat
  ) || return 1
  sleep 1 || return 1
  read -r total_after idle_after < <(
    awk '$1 == "cpu" { print $2 + $3 + $4 + $5 + $6 + $7 + $8 + $9, $5 + $6; exit }' /proc/stat
  ) || return 1
  host_cpu_percent="$(awk -v total_before="$total_before" -v idle_before="$idle_before" \
    -v total_after="$total_after" -v idle_after="$idle_after" \
    'BEGIN { delta = total_after - total_before; if (delta <= 0) exit 1; printf "%.2f", 100 * (delta - idle_after + idle_before) / delta }')" || return 1
  vcpus="$(nproc)" || return 1
  ids="$(sudo -n docker ps -aq --filter "label=org.opencontainers.image.source=${REPOSITORY_URL}")" || return 1
  {
    printf 'label=%s at=%s\n' "$label" "$(date -u +%FT%TZ)" || return 1
    printf 'vcpus=%s\n' "$vcpus" || return 1
    printf 'host_cpu_percent=%s\n' "$host_cpu_percent" || return 1
    free -b || return 1
    sudo -n docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}} {{.MemPerc}}' || return 1
    while IFS= read -r id; do
      [[ -n "$id" ]] || continue
      sudo -n docker inspect --format \
        '{{.Name}} revision={{index .Config.Labels "org.opencontainers.image.revision"}} state={{.State.Status}} oom_killed={{.State.OOMKilled}} restart_count={{.RestartCount}}' \
        "$id" || return 1
    done <<<"$ids"
  } >>"$log" || return 1
  chmod 600 "$log" || return 1
  printf 'resource evidence: %s\n' "$log"
}

write_pending() {
  local tier="$1" old_slot="$2" old_sha="$3" new_slot="$4" new_sha="$5"
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$(date -u +%FT%TZ)" "$tier" "$old_slot" "$old_sha" "$new_slot" "$new_sha" >"$PENDING_FILE.tmp"
  chmod 600 "$PENDING_FILE.tmp"
  mv "$PENDING_FILE.tmp" "$PENDING_FILE"
}

clear_pending() {
  rm -f "$PENDING_FILE" "$PENDING_FILE.tmp"
}

record_rollback_attempt() {
  local result="$1" code="$2" finished=- elapsed=-
  local from="${rollback_record_from:-unknown}" to="${rollback_record_to:-unknown}"
  [[ "$from" =~ ^[a-f0-9]{40}$ || "$from" == disabled ]] || from=unknown
  [[ "$to" =~ ^[a-f0-9]{40}$ || "$to" == disabled ]] || to=unknown
  if [[ "$result" != started ]]; then
    finished="$(date -u +%FT%TZ)" || finished=unknown
    elapsed=$((SECONDS - rollback_record_seconds))
    if ((elapsed < 0)); then elapsed=0; fi
  fi
  # Evidence failure must not prevent an incident rollback or mask its status.
  if ! { printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$rollback_record_id" "$rollback_record_started" "$finished" "$elapsed" \
    "$rollback_record_mode" "$rollback_record_tier" "$from" "$to" "$result" "$code" \
    >>"$STATE_DIR/rollback-attempts.tsv" && chmod 600 "$STATE_DIR/rollback-attempts.tsv"; }; then
    printf 'warning: could not record rollback evidence; recovery checks are unchanged\n' >&2
  fi
}

start_rollback_record() {
  finish_rollback_record failed 1
  rollback_record_pid="$BASHPID"
  rollback_record_sequence=$((${rollback_record_sequence:-0} + 1))
  rollback_record_started="$(date -u +%FT%TZ)" || rollback_record_started=unknown
  rollback_record_seconds=$SECONDS
  rollback_record_id="$rollback_record_started-$BASHPID-$rollback_record_sequence"
  rollback_record_mode="$1"
  rollback_record_tier="$2"
  rollback_record_from="$3"
  rollback_record_to="$4"
  record_rollback_attempt started -
}

finish_rollback_record() {
  [[ -n "${rollback_record_id:-}" && "${rollback_record_pid:-}" == "$BASHPID" ]] || return 0
  local result="$1" code="$2"
  if [[ "$result" == failed && "$code" == 0 ]]; then code=1; fi
  record_rollback_attempt "$result" "$code"
  rollback_record_id=
}

install_rollback_recording() {
  trap 'finish_rollback_record failed "$?"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

# The eighth column is the image digest reference the release ran, so a later
# rollback pulls that digest instead of a tag (#366). Rows written before it
# existed have seven columns.
record_release() {
  local operation="$1" tier="$2" old_slot="$3" old_sha="$4" new_slot="$5" new_sha="$6" image="${7:-}"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$(date -u +%FT%TZ)" "$operation" "$tier" "$old_slot" "$old_sha" "$new_slot" "$new_sha" "$image" >>"$HISTORY_FILE" || return 1
  chmod 600 "$HISTORY_FILE" || return 1
  rm -f "$STATE_DIR/route-probe-$tier" || return 1
  if [[ -e "$STATE_DIR/route-withdrawn-$tier" ]] && ! route_withdrawn "$tier" "$new_slot"; then
    rm "$STATE_DIR/route-withdrawn-$tier" || return 1
    record_route_metrics || return 1
  fi
}

image_repo_digest() {
  local image_id="$1" preferred_image="${2:-}" raw line seen=" " count=0 chosen=""
  [[ "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  if [[ -n "$preferred_image" ]]; then
    [[ "$preferred_image" =~ ^ghcr\.io/aihub-ecosystem/aihub-be@sha256:[a-f0-9]{64}$ ]] || return 1
  fi
  raw="$(sudo -n docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image_id" 2>/dev/null)" || return 1
  while IFS= read -r line; do
    [[ "$line" =~ ^ghcr\.io/aihub-ecosystem/aihub-be@sha256:[a-f0-9]{64}$ ]] || continue
    if [[ "$seen" != *" $line "* ]]; then
      seen+="$line "
      chosen="$line"
      count=$((count + 1))
    fi
  done <<<"$raw"
  if [[ -n "$preferred_image" ]]; then
    [[ "$seen" == *" $preferred_image "* ]] || return 1
    printf '%s\n' "$preferred_image"
    return 0
  fi
  # Without a pinned digest reference, fail closed if zero or multiple distinct
  # digests for this repository map to the same local image ID.
  [[ "$count" -eq 1 ]] || return 1
  printf '%s\n' "$chosen"
}

verify_container_release_identity() {
  local id="$1" expected_sha="$2" expected_image="${3:-}"
  local revision image_id image_revision configured_image preferred_image="" resolved_image
  [[ -n "$id" ]] || return 1
  [[ "$expected_sha" =~ ^[a-f0-9]{40}$ ]] || return 1
  revision="$(container_revision "$id" 2>/dev/null)" || return 1
  [[ "$revision" == "$expected_sha" ]] || return 1
  image_id="$(sudo -n docker inspect --format '{{.Image}}' "$id" 2>/dev/null)" || return 1
  [[ "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
  image_revision="$(sudo -n docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image_id" 2>/dev/null)" || return 1
  [[ "$image_revision" == "$expected_sha" ]] || return 1
  configured_image="$(sudo -n docker inspect --format '{{.Config.Image}}' "$id" 2>/dev/null)" || return 1
  if [[ -n "$expected_image" ]]; then
    [[ "$configured_image" != *@sha256:* || "$configured_image" == "$expected_image" ]] || return 1
    preferred_image="$expected_image"
  elif [[ "$configured_image" == *@sha256:* ]]; then
    [[ "$configured_image" =~ ^ghcr\.io/aihub-ecosystem/aihub-be@sha256:[a-f0-9]{64}$ ]] || return 1
    preferred_image="$configured_image"
  fi
  resolved_image="$(image_repo_digest "$image_id" "$preferred_image")" || return 1
  printf '%s\n' "$resolved_image"
}

# The image digest reference of the release a rollback restores. A release
# recorded before digests were kept falls back to the retained container's
# verified revision and immutable image ID digest, never its mutable tag (#366).
rollback_image() {
  local tier="$1" slot="$2" sha="$3" image service id
  [[ "$sha" =~ ^[a-f0-9]{40}$ ]] || {
    printf 'invalid rollback revision for %s; refusing to roll back\n' "$tier" >&2
    return 1
  }
  image="$(awk -F '\t' -v tier="$tier" -v sha="$sha" '$3 == tier && $7 == sha && $8 != "" { image = $8 } END { print image }' "$HISTORY_FILE")"
  if [[ -z "$image" ]]; then
    service="$(service_for_slot "$tier" "$slot")" || return 1
    id="$(container_id "$service")" || {
      printf 'could not inspect retained %s slot %s for release %s; refusing legacy rollback\n' "$tier" "$slot" "$sha" >&2
      return 1
    }
    if [[ -z "$id" ]]; then
      printf 'no retained %s container in slot %s for release %s; refusing to roll back by tag\n' "$tier" "$slot" "$sha" >&2
      return 1
    fi
    if ! image="$(verify_container_release_identity "$id" "$sha")"; then
      printf 'retained %s container in slot %s does not match release %s or has no verifiable image digest; refusing legacy rollback\n' \
        "$tier" "$slot" "$sha" >&2
      return 1
    fi
  fi
  [[ "$image" =~ ^ghcr\.io/aihub-ecosystem/aihub-be@sha256:[a-f0-9]{64}$ ]] || {
    printf 'no image digest is recorded for %s release %s; refusing to roll back by tag\n' "$tier" "$sha" >&2
    return 1
  }
  printf '%s\n' "$image"
}

retained_dir() {
  printf '%s/%s/%s\n' "$CONFIG_DIR" "$1" "$2"
}

live_config_for() {
  if [[ "$1" == sandbox ]]; then
    printf '%s\n' "$SANDBOX_CONFIG"
  else
    printf '%s\n' "$API_CONFIG"
  fi
}

# Keeps the policy a tier is serving under the release that serves it, unless
# one is already kept. It runs before a cutover, so a release that predates
# retention still has a known-good policy to return to.
retain_live_nginx() {
  local tier="$1" sha="$2" dir live
  [[ "$sha" =~ ^[a-f0-9]{40}$ ]] || return 1
  dir="$(retained_dir "$tier" "$sha")"
  [[ -s "$dir/nginx.conf" ]] && return 0
  live="$(live_config_for "$tier")"
  [[ -s "$live" ]] || return 1
  mkdir -p "$dir" || return 1
  install -m 0600 "$live" "$dir/nginx.conf.tmp" || return 1
  mv -f "$dir/nginx.conf.tmp" "$dir/nginx.conf"
}

prune_retained() {
  local tier="$1" old
  while IFS= read -r old; do
    [[ "$old" =~ ^[a-f0-9]{40}$ ]] || continue
    rm -rf -- "${CONFIG_DIR:?}/$tier/$old"
  done < <(ls -1t "$CONFIG_DIR/$tier" 2>/dev/null | tail -n +$((CONFIG_KEEP + 1)))
}

# Called once a release is committed: its live nginx policy and the Compose file
# it ran with are known good for that image. Holds no secrets; the Vault bundle
# and .env.production are not part of it.
retain_release_inputs() {
  local tier="$1" sha="$2" dir live
  [[ "$sha" =~ ^[a-f0-9]{40}$ ]] || return 1
  dir="$(retained_dir "$tier" "$sha")"
  live="$(live_config_for "$tier")"
  [[ -s "$live" && -s docker-compose.production.yml ]] || return 1
  mkdir -p "$dir" || return 1
  install -m 0600 "$live" "$dir/nginx.conf" || return 1
  install -m 0600 docker-compose.production.yml "$dir/docker-compose.production.yml" || return 1
  prune_retained "$tier"
}

# The inputs a manual rollback to `sha` runs with. Missing ones stop it before
# anything changes, unless the operator accepts the current files for a release
# that predates retention.
select_rollback_inputs() {
  local tier="$1" sha="$2" dir
  dir="$(retained_dir "$tier" "$sha")"
  rollback_nginx_config=""
  rollback_compose_file=docker-compose.production.yml
  if [[ -s "$dir/nginx.conf" && -s "$dir/docker-compose.production.yml" ]]; then
    rollback_nginx_config="$dir/nginx.conf"
    rollback_compose_file="$dir/docker-compose.production.yml"
    return 0
  fi
  if [[ "${AIHUB_ROLLBACK_UNRETAINED:-false}" == true ]]; then
    printf 'warning: no retained configuration for %s release %s; rolling back with the current Compose and nginx files\n' \
      "$tier" "$sha" >&2
    rollback_nginx_config=template
    return 0
  fi
  printf 'no retained known-good configuration for %s release %s. Rollback would run the old image with the current Compose and nginx files. If that is acceptable, rerun with AIHUB_ROLLBACK_UNRETAINED=true.\n' \
    "$tier" "$sha" >&2
  return 1
}

# Sets the nginx config the next apply_slots uses for the tier a rollback returns
# to, from what its release kept. Only the nginx policy is needed: the old
# container already runs with its own Compose options.
set_rollback_nginx_override() {
  local tier="$1" sha="$2" config
  config="$(retained_dir "$tier" "$sha")/nginx.conf"
  if [[ ! -s "$config" ]]; then
    printf 'no retained nginx policy for %s release %s; refusing to roll back with the current templates\n' \
      "$tier" "$sha" >&2
    return 1
  fi
  if [[ "$tier" == sandbox ]]; then
    nginx_override_sandbox="$config"
  else
    nginx_override_production="$config"
  fi
}

wait_service_ready() {
  local service="$1" timeout_seconds="${2:-120}" expected_id="${3:-}" expected_restart_count="${4:-}" check_edge="${5:-true}" check_app_containers="${6:-false}" id status
  for ((attempt = 0; attempt < timeout_seconds; attempt += 1)); do
    if [[ "$check_edge" == true ]]; then
      probe_all || return 1
    fi
    id="$(container_id "$service")"
    if [[ -n "$id" ]]; then
      if [[ -n "$expected_restart_count" ]]; then
        [[ "$id" == "$expected_id" ]] && candidate_state_safe "$id" "$expected_restart_count" || return 1
        if [[ "$check_app_containers" == true ]]; then
          app_containers_safe "" "$expected_id" || return 1
        fi
      fi
      status="$(sudo -n docker inspect --format '{{.State.Health.Status}}' "$id" 2>/dev/null || true)"
      # Loopback health/readiness alone does not qualify: the configured
      # ingress (socket or published port) must accept too, polled here so a
      # socket that opens after TCP gets the same timeout budget.
      if container_ready "$id" "$status" && probe_service_ingress "$service"; then
        printf '%s ready revision=%s\n' "$service" "$(container_revision "$id")"
        return 0
      fi
      if [[ "$status" == unhealthy ]]; then
        sudo -n docker inspect --format \
          'container state={{.State.Status}} exit_code={{.State.ExitCode}} restart_count={{.RestartCount}}' "$id" >&2 || true
        return 1
      fi
    fi
    sleep 1
  done
  printf '%s did not become ready within %ss\n' "$service" "$timeout_seconds" >&2
  return 1
}

# Sampling every enabled hostname for the whole of some slow step (an image
# pull, a drain). start/stop own the lifecycle so no caller has to reap a
# monitor by hand; edge_monitor_failures then names the tiers that failed.
edge_monitor_start() {
  local window="${1:-0}" phase="${2:-edge-monitor}"
  local log="$STATE_DIR/edge-probes.tsv"
  edge_monitor_phase="$phase"
  edge_monitor_pid=""
  edge_monitor_flag="$STATE_DIR/edge-monitor.stop"
  edge_monitor_failures=""
  edge_monitor_offset=0
  [[ -f "$log" ]] && edge_monitor_offset="$(stat -c %s "$log")"
  rm -f "$edge_monitor_flag"
  probe_window "$window" "$edge_monitor_flag" "$phase" &
  edge_monitor_pid="$!"
}

edge_monitor_stop() {
  [[ -n "$edge_monitor_pid" ]] || return 0
  : >"$edge_monitor_flag"
  wait "$edge_monitor_pid" 2>/dev/null || true
  rm -f "$edge_monitor_flag"
  edge_monitor_pid=""
  edge_monitor_failures="$(failed_edge_tiers "$edge_monitor_offset")"
  edge_monitor_phase="idle"
}

start_candidate() {
  local service="$1" expected_count="$2" check_edge="${3:-true}" status=0
  # Only monitor where the active edge is expected to be healthy: the manual
  # rollback starts its candidate while the public edge is known to be failing.
  if [[ "$check_edge" == true ]]; then
    edge_monitor_start 0 "candidate-${service}"
  else
    edge_monitor_failures=""
  fi
  prepare_candidate "$service" "$expected_count" "$check_edge" || status=$?
  edge_monitor_stop
  if [[ "$status" -eq 0 && -n "$edge_monitor_failures" ]]; then
    printf 'public edge probe failed while %s started: %s\n' "$service" "$edge_monitor_failures" >&2
    status=1
  fi
  return "$status"
}

# A rollback target is a release that already ran here, so its image is
# normally local and the registry, which may be the thing that is failing, is
# not needed. It is pulled only when the host no longer holds it (#1383).
ensure_local_image() {
  local image="$1"
  sudo -n docker image inspect "$image" >/dev/null 2>&1 && return 0
  sudo -n docker pull "$image" >/dev/null || {
    printf 'image %s is not on this host and could not be pulled\n' "$image" >&2
    return 1
  }
}

prepare_candidate() {
  local service="$1" expected_count="$2" check_edge="$3" previous_id previous_restart_count id
  previous_id="$(container_id "$service")"
  previous_restart_count=0
  if [[ -n "$previous_id" ]]; then
    previous_restart_count="$(sudo -n docker inspect --format '{{.RestartCount}}' "$previous_id")"
  fi
  if [[ "$expected_count" -eq 1 && -e "$STATE_DIR/rate-maintenance-production" &&
    "${AIHUB_RATE_FORMAT_MAINTENANCE:-false}" == true ]]; then
    # Production is the only tier: maintenance deliberately stopped its writers.
    app_container_baseline_ids=()
    app_container_baseline_restarts=()
  else
    capture_running_app_baseline || return 1
  fi
  save_service_logs "$service" || return 1
  [[ "$skip_candidate_pull" == true ]] || "${compose[@]}" pull "$service" || return 1
  assert_container_count "$((expected_count - 1))" || return 1
  "${compose[@]}" up -d --no-deps --no-build "$service" || return 1
  id="$(container_id "$service")"
  candidate_restart_baseline=0
  if [[ -n "$id" && "$id" == "$previous_id" ]]; then
    candidate_restart_baseline="$previous_restart_count"
  fi
  assert_container_count "$expected_count" || return 1
  wait_service_ready "$service" 120 "$id" "$candidate_restart_baseline" "$check_edge" true || return 1
  capture_resources "candidate-${service}"
}

drain_old_slot() {
  local service="$1" status=0
  # Compose waits out stop_grace_period (630s) on in-flight work, so the edge
  # monitor has to span the drain and record_release has to see its samples.
  edge_monitor_start 0 "drain-${service}"
  "${compose[@]}" stop "$service" || status=$?
  edge_monitor_stop
  return "$status"
}

rollback_current_tier() {
  local tier="$1" old_slot="$2" new_slot="$3" old_sha="$4" old_service new_service old_id new_id api_slot sandbox_slot
  local mode=automatic
  [[ "${COMMAND:-}" != rehearse ]] || mode=rehearsal
  start_rollback_record "$mode" "$tier" unknown "$old_sha"
  check_tier_vault_agents "$tier" || return 1
  # The tier returns to the policy its old release kept; the other tier keeps
  # its live one, because apply_slots leaves a tier with no override alone.
  set_rollback_nginx_override "$tier" "$old_sha" || return 1
  old_service="$(service_for_slot "$tier" "$old_slot")"
  new_service="$(service_for_slot "$tier" "$new_slot")"
  rollback_record_from="$(container_revision "$(container_id "$new_service")")" || rollback_record_from=unknown
  api_slot="$(active_slot production "$API_CONFIG")"
  sandbox_slot=a
  if [[ "$sandbox_routed" == true ]]; then
    sandbox_slot="$(active_slot sandbox "$SANDBOX_CONFIG")"
  fi
  if ! container_running "$(container_id "$old_service")"; then
    "${compose[@]}" start "$old_service" || return 1
    wait_service_ready "$old_service" 120 "" "" false || return 1
  fi
  if [[ "$tier" == production ]]; then
    api_slot="$old_slot"
  else
    sandbox_slot="$old_slot"
  fi
  apply_slots "$api_slot" "$sandbox_slot" || return 1
  if ! probe_window 10 "" "rollback-smoke-${tier}"; then
    printf 'rollback could not be confirmed; both slots remain available\n' >&2
    return 1
  fi
  local tier_host="$production_host"
  [[ "$tier" == sandbox ]] && tier_host="$sandbox_host"
  if ! probe_host "$tier" "$tier_host"; then
    printf 'rollback edge check failed; both slots remain available\n' >&2
    return 1
  fi
  old_id="$(container_id "$old_service")"
  if ! probe_container_dependencies "$old_id" true; then
    printf 'rollback dependency smoke failed; both slots remain available\n' >&2
    return 1
  fi
  new_id="$(container_id "$new_service")"
  if ! app_containers_safe "" "$new_id"; then
    printf 'rollback could not be confirmed; an application container restarted or OOMed\n' >&2
    return 1
  fi
  "${compose[@]}" stop "$new_service" || return 1
  record_release rollback "$tier" "$new_slot" "$(container_revision "$(container_id "$new_service")")" \
    "$old_slot" "$(container_revision "$(container_id "$old_service")")" || return 1
  clear_pending || return 1
  finish_rollback_record success 0
  printf '%s rollback confirmed\n' "$tier"
}

deploy_tier() {
  local tier="$1" inject_failure="${2:-false}" api_slot sandbox_slot old_slot new_slot old_service new_service
  local old_id old_sha new_id failed drain_status rate_transition
  api_slot="$(active_slot production "$API_CONFIG")"
  sandbox_slot=a
  if [[ "$sandbox_routed" == true ]]; then
    sandbox_slot="$(active_slot sandbox "$SANDBOX_CONFIG")"
  fi
  old_slot="$api_slot"
  [[ "$tier" == sandbox ]] && old_slot="$sandbox_slot"
  new_slot="$(other_slot "$old_slot")"
  old_service="$(service_for_slot "$tier" "$old_slot")"
  new_service="$(service_for_slot "$tier" "$new_slot")"
  old_id="$(container_id "$old_service")"
  if [[ -z "$old_id" ]] || { ! container_running "$old_id" && [[ ! -e "$STATE_DIR/rate-maintenance-$tier" ]]; }; then
    printf 'active %s slot %s is not running\n' "$tier" "$old_slot" >&2
    return 1
  fi
  old_sha="$(container_revision "$old_id")"
  rate_transition="$(rate_transition_required "$tier" "$old_id" "$AIHUB_IMAGE")" || return 1
  if [[ "$inject_failure" == true && "$rate_transition" == true ]]; then
    printf 'rollback rehearsal requires matching rate-counter formats; use the reviewed maintenance procedure for a transition\n' >&2
    return 1
  fi
  # Before anything changes: the policy the old release serves with is kept, so a
  # rollback has a known-good one to return to even if no earlier deploy kept it.
  if ! retain_live_nginx "$tier" "$old_sha"; then
    printf 'could not retain the live %s nginx policy; nothing was changed\n' "$tier" >&2
    return 1
  fi
  write_pending "$tier" "$old_slot" "$old_sha" "$new_slot" "$AIHUB_IMAGE"
  if [[ "$rate_transition" == true ]]; then
    rate_format_cutover deploy "$tier" "$old_slot" "$new_slot" "$old_sha" "$AIHUB_IMAGE" template
    return $?
  fi

  local expected_count=3
  [[ "$sandbox_routed" == false ]] && expected_count=2
  start_candidate "$new_service" "$expected_count" || {
    capture_resources "failed-candidate-${new_service}" || true
    "${compose[@]}" stop "$new_service" >/dev/null 2>&1 || true
    clear_pending
    return 1
  }

  # The deployed tier takes the synced template; the other tier keeps its live policy.
  if [[ "$tier" == production ]]; then
    api_slot="$new_slot"
    nginx_override_production=template
  else
    sandbox_slot="$new_slot"
    nginx_override_sandbox=template
  fi
  # Downstream reachability gates the switch: /health does not depend on AI
  # Services, so probing only after apply_slots would move traffic to a
  # candidate that cannot grade. Sandbox bootstrap already probes before
  # routing; the post-cutover probe below stays as a safety check.
  new_id="$(container_id "$new_service")"
  if ! probe_container_dependencies "$new_id"; then
    printf '%s candidate dependency probe failed before cutover; route unchanged\n' "$tier" >&2
    capture_resources "failed-dependencies-${tier}" || true
    "${compose[@]}" stop "$new_service" >/dev/null 2>&1 || true
    clear_pending
    return 1
  fi
  failed=0
  apply_slots "$api_slot" "$sandbox_slot" || failed=1
  probe_window 15 "" "cutover-smoke-${tier}" || failed=1
  if [[ "$inject_failure" == true ]]; then
    printf 'rehearsal: injecting a failed post-cutover smoke for %s\n' "$tier" >&2
    failed=1
  fi
  if ! probe_container_dependencies "$new_id"; then
    printf '%s candidate dependency smoke failed\n' "$tier" >&2
    failed=1
  fi
  if ! container_ready "$new_id" "$(sudo -n docker inspect --format '{{.State.Health.Status}}' "$new_id")"; then
    failed=1
  fi
  if ! candidate_state_safe "$new_id" "$candidate_restart_baseline"; then
    failed=1
  fi
  if ! app_containers_safe "" "$new_id"; then
    failed=1
  fi
  capture_resources "post-cutover-${tier}" || failed=1
  if [[ "$failed" -eq 1 ]]; then
    capture_resources "failed-cutover-${tier}" || true
    rollback_current_tier "$tier" "$old_slot" "$new_slot" "$old_sha" || return 1
    if [[ "$inject_failure" == true ]]; then
      printf '%s rollback rehearsal passed\n' "$tier"
      return 0
    fi
    printf '%s smoke failed; previous slot restored\n' "$tier" >&2
    return 1
  fi

  drain_status=0
  drain_old_slot "$old_service" || drain_status=$?
  if [[ "$drain_status" -eq 0 ]]; then
    app_containers_safe "$old_id" "$new_id" || drain_status=$?
  fi
  if [[ "$drain_status" -eq 0 ]]; then
    refresh_stopped_app_logging "$tier" "$old_service" "$old_sha" || drain_status=$?
    old_id="$(container_id "$old_service")"
  fi
  resource_status=0
  capture_resources "drained-${tier}" || resource_status=1
  if [[ "$drain_status" -ne 0 || "$resource_status" -ne 0 || -n "$edge_monitor_failures" ]] ||
    ! candidate_state_safe "$new_id" "$candidate_restart_baseline" ||
    ! app_containers_safe "$old_id" "$new_id"; then
    capture_resources "failed-drain-${tier}" || true
    rollback_current_tier "$tier" "$old_slot" "$new_slot" "$old_sha" || return 1
    printf '%s failed while the old slot drained; previous slot restored\n' "$tier" >&2
    return 1
  fi
  # The release is live and healthy: keep the Compose file and policy it ran with.
  # A failure here does not undo a good deploy; the next manual rollback to this
  # release then needs AIHUB_ROLLBACK_UNRETAINED=true.
  retain_release_inputs "$tier" "$(container_revision "$new_id")" ||
    printf 'warning: could not retain the %s release inputs\n' "$tier" >&2
  record_release deploy "$tier" "$old_slot" "$old_sha" "$new_slot" "$(container_revision "$new_id")" "$AIHUB_IMAGE"
  clear_pending
  capture_resources "committed-${tier}"
  printf '%s cutover complete old=%s new=%s\n' "$tier" "$old_sha" "$(container_revision "$new_id")"
}

cleanup_sandbox_bootstrap() {
  local api_slot="$1" service="$2" recovering="$sandbox_routed"
  if [[ "$recovering" == true ]]; then
    start_rollback_record automatic sandbox unknown disabled
    rollback_record_from="$(container_revision "$(container_id "$service")")" || rollback_record_from=unknown
    check_tier_vault_agents sandbox || return 1
  fi
  if ! apply_slots "$api_slot" a false; then
    if ! load_sandbox_route_state || [[ "$sandbox_routed" == true ]]; then
      printf 'Sandbox bootstrap route could not be removed; preserve its container for operator repair\n' >&2
      return 1
    fi
  fi
  sandbox_routed=false
  "${compose[@]}" stop "$service" || return 1
  if [[ "$recovering" == true ]] && ! probe_window 10 "" rollback-bootstrap-sandbox; then
    printf 'Sandbox bootstrap rollback health could not be confirmed; keep pending state for operator repair\n' >&2
    return 1
  fi
  clear_pending || return 1
  if [[ "$recovering" == true ]]; then finish_rollback_record success 0; fi
}

bootstrap_sandbox() {
  local service=app-sandbox api_slot id failed=0
  clear_route_state sandbox || return 1
  api_slot="$(active_slot production "$API_CONFIG")"
  write_pending sandbox disabled disabled a "$AIHUB_IMAGE"
  if ! start_candidate "$service" 2 false; then
    capture_resources failed-sandbox-bootstrap || true
    "${compose[@]}" stop "$service" >/dev/null 2>&1 || true
    clear_pending
    return 1
  fi
  id="$(container_id "$service")"
  if ! probe_container_dependencies "$id"; then
    cleanup_sandbox_bootstrap "$api_slot" "$service" || return 1
    printf 'Sandbox bootstrap dependency smoke failed\n' >&2
    return 1
  fi
  if ! apply_slots "$api_slot" a true; then
    load_sandbox_route_state || return 1
    if [[ "$sandbox_routed" == true ]]; then
      cleanup_sandbox_bootstrap "$api_slot" "$service" || return 1
    else
      "${compose[@]}" stop "$service" || return 1
      clear_pending
    fi
    return 1
  fi
  sandbox_routed=true

  probe_window 15 "" "bootstrap-sandbox" || failed=1
  candidate_state_safe "$id" "$candidate_restart_baseline" || failed=1
  app_containers_safe "" "$id" || failed=1
  capture_resources post-cutover-sandbox-bootstrap || failed=1
  if [[ "$failed" -eq 1 ]]; then
    capture_resources failed-sandbox-bootstrap || true
    cleanup_sandbox_bootstrap "$api_slot" "$service" || return 1
    printf 'Sandbox bootstrap smoke failed; its route and container were removed\n' >&2
    return 1
  fi

  retain_release_inputs sandbox "$(container_revision "$id")" ||
    printf 'warning: could not retain the sandbox release inputs\n' >&2
  record_release deploy sandbox disabled disabled a "$(container_revision "$id")" "$AIHUB_IMAGE"
  clear_pending
  printf 'Sandbox enabled active=%s\n' "$(container_revision "$id")"
}

preflight() {
  [[ -f .env.production && -f docker-compose.production.yml ]] || {
    printf 'production Compose files are missing\n' >&2
    return 1
  }
  [[ -d "$NGINX_STAGING" && -w "$NGINX_STAGING" ]] || {
    printf 'managed nginx staging directory is unavailable\n' >&2
    return 1
  }
  [[ -x "$NGINX_HELPER" ]] || {
    printf 'managed nginx helper is unavailable\n' >&2
    return 1
  }
  compose_override_supported || {
    printf 'Docker Compose 2.24.4 or newer is required for safe app-log migration\n' >&2
    return 1
  }
  [[ ! -e "$PENDING_FILE" ]] || {
    printf 'an earlier rollout has pending state; recover it before continuing\n' >&2
    return 1
  }
  check_backend_network || return 1
  check_socket_dir || return 1
  "${compose[@]}" config --quiet
  check_tier_vault_agents "${tier:-production}" || return 1
  local expected_count=2
  [[ "$sandbox_routed" == false ]] && expected_count=1
  assert_container_count "$expected_count"
  local api_slot sandbox_slot=a service id status
  api_slot="$(active_slot production "$API_CONFIG")"
  service="$(service_for_slot production "$api_slot")"
  id="$(container_id "$service")"
  status="$(sudo -n docker inspect --format '{{.State.Health.Status}}' "$id")"
  container_ready "$id" "$status" || {
    printf 'active Production slot is not healthy and ready\n' >&2
    return 1
  }
  if [[ "$sandbox_routed" == true ]]; then
    sandbox_slot="$(active_slot sandbox "$SANDBOX_CONFIG")"
    service="$(service_for_slot sandbox "$sandbox_slot")"
    id="$(container_id "$service")"
    status="$(sudo -n docker inspect --format '{{.State.Health.Status}}' "$id")"
    container_ready "$id" "$status" || {
      printf 'active Sandbox slot is not healthy and ready\n' >&2
      return 1
    }
  fi
  apply_slots "$api_slot" "$sandbox_slot" || {
    printf 'could not initialize the managed app-log receiver before starting a candidate\n' >&2
    return 1
  }
  probe_all
}

check_tier_vault_agents() {
  # Rollback is called in conditionals, where errexit cannot enforce preflight.
  check_vault_agent || return 1
  if [[ "$1" == sandbox ]]; then
    check_vault_agent vault-agent-sandbox || return 1
  fi
}

# The Production agent, or vault-agent-sandbox for the Sandbox realm (ADR-0244).
check_vault_agent() {
  local service="${1:-vault-agent}" id running logs
  if ! id="$(container_id "$service" 2>/dev/null)"; then
    printf '%s container lookup failed\n' "$service" >&2
    return 1
  fi
  if [[ -z "$id" ]]; then
    printf '%s container is missing\n' "$service" >&2
    return 1
  fi
  if ! running="$(sudo -n docker inspect --format '{{.State.Running}}' "$id" 2>/dev/null)" || [[ "$running" != true ]]; then
    printf '%s is not running or its state is unavailable\n' "$service" >&2
    return 1
  fi
  if ! sudo -n docker exec "$id" sh -ec '
    test -s /run/secrets/aihub/runtime-secrets.json
    test -s /run/secrets/aihub/auth-mfa-secrets.json
    test -s /run/secrets/aihub/connection-secrets.json
    test -s /run/secrets/aihub/email-wal-secrets.json
    wget -q -T 2 -O /dev/null "http://127.0.0.1:8220/agent/v1/metrics?format=prometheus"
  ' >/dev/null 2>&1; then
    printf '%s bundles or metrics endpoint failed checks\n' "$service" >&2
    return 1
  fi
  if ! logs="$("${compose[@]}" logs --no-color --since 1h "$service" 2>&1)"; then
    printf '%s authentication evidence could not be read\n' "$service" >&2
    return 1
  fi
  case "$logs" in
    *"authentication successful"* | *"renewed auth token"*) ;;
    *)
      printf '%s has not authenticated in the last hour\n' "$service" >&2
      return 1
      ;;
  esac
}

failed_edge_tiers() {
  local log="$STATE_DIR/edge-probes.tsv" offset="${1:-0}" tier host
  local threshold="${EDGE_MONITOR_FAILURE_THRESHOLD:-3}"
  local -a tiers=()
  local -A seen_tiers=()
  local kind name
  if [[ -f "$log" ]]; then
    while read -r kind name; do
      if [[ "$kind" == "SEEN" ]]; then
        seen_tiers["$name"]=1
      elif [[ "$kind" == "FAILED" ]]; then
        tiers+=("$name")
      fi
    done < <(
      tail -c "+$((offset + 1))" "$log" 2>/dev/null | awk -F '\t' -v threshold="$threshold" '
        NF >= 4 {
          tier = $3
          status = $4
          seen[tier]++
          if (status !~ /^2[0-9][0-9]$/) {
            consecutive[tier]++
            if (consecutive[tier] >= threshold) {
              failed[tier] = 1
            }
          } else {
            consecutive[tier] = 0
          }
        }
        END {
          for (t in seen) {
            print "SEEN", t
          }
          for (t in failed) {
            if (failed[t]) print "FAILED", t
          }
        }
      '
    )
  fi
  # Fallback: if an active tier had no samples in this window, probe it once
  for tier in production sandbox; do
    if [[ "$tier" == sandbox && "$sandbox_routed" != true ]]; then
      continue
    fi
    if [[ -z "${seen_tiers[$tier]:-}" ]]; then
      host="$production_host"
      if [[ "$tier" == sandbox ]]; then
        host="$sandbox_host"
      fi
      probe_host "$tier" "$host" fallback || tiers+=("$tier")
    fi
  done
  local -a unique_tiers=()
  if [[ "${#tiers[@]}" -gt 0 ]]; then
    mapfile -t unique_tiers < <(printf '%s\n' "${tiers[@]}" | grep -v '^$' | sort -u)
  fi
  for tier in "${unique_tiers[@]}"; do
    [[ -n "$tier" ]] && printf '%s\n' "$tier"
  done
}

final_edge_window() {
  local seconds="$1" log="$STATE_DIR/edge-probes.tsv" offset=0 tier
  local -a failing_tiers=()
  final_rollback_failed=false
  [[ -f "$log" ]] && offset="$(stat -c %s "$log")"
  probe_window "$seconds" "" "final-window" && return 0
  # Both tiers already stopped their old services, so a failure here has to
  # restore the recorded release instead of exiting with the outage live.
  mapfile -t failing_tiers < <(failed_edge_tiers "$offset")
  for tier in "${failing_tiers[@]}"; do
    [[ -n "$tier" ]] || continue
    printf 'final edge probe failed for %s; rolling that tier back\n' "$tier" >&2
    rollback "$tier" || {
      final_rollback_failed=true
      printf '%s rollback was not confirmed; preserve both slots for operator repair\n' "$tier" >&2
    }
  done
  return 1
}

write_gate() {
  [[ "$1" == production || "$1" == sandbox ]] || return 2
  printf '%s\n' "$1" >"$GATE_FILE"
  chmod 600 "$GATE_FILE"
}

clear_gate() {
  rm -f -- "$GATE_FILE"
}

gate_state() {
  [[ -f "$GATE_FILE" ]] || return 0
  cat "$GATE_FILE"
}

assert_gate_transition() {
  if { [[ -e "$STATE_DIR/rate-maintenance-production" ]] || [[ -e "$STATE_DIR/rate-maintenance-sandbox" ]]; } &&
    [[ "${AIHUB_RATE_FORMAT_MAINTENANCE:-false}" != true && "$COMMAND" != status ]]; then
    printf 'rate-counter maintenance remains active; use the guarded maintenance procedure\n' >&2
    return 1
  fi
  local gate
  gate="$(gate_state)"
  if [[ -z "$gate" ]]; then
    case "$COMMAND:$TIER" in
      deploy: | deploy:production | deploy:all | rollback:production | rollback:sandbox | \
        resume:production | public-host:production | public-host:sandbox | sandbox-enabled: | status: | rehearse:sandbox)
        return 0
        ;;
    esac
  else
    case "$COMMAND:$TIER:$gate" in
      deploy:sandbox:production | finalize::production | finalize::sandbox | \
      recover-gate::production | recover-gate::sandbox | \
        rollback:production:production | rollback:sandbox:sandbox | \
        public-host:production:production | public-host:sandbox:production | \
        public-host:production:sandbox | public-host:sandbox:sandbox | \
        sandbox-enabled::production | sandbox-enabled::sandbox | status::production | status::sandbox)
        return 0
        ;;
    esac
  fi
  printf 'command is not allowed while caller-IP gate state is %s\n' "${gate:-none}" >&2
  return 1
}

# A re-run of a half-finished release finds Production already on the target, so
# CD skips its cutover and no gate is written; the Sandbox deploy is refused
# without one (#1381, #1382). This writes the gate that cutover would have, and
# only when Production really runs the target and nothing is mid-rollout.
resume_production() {
  local target_sha slot service active_sha
  [[ -z "$(gate_state)" ]] || {
    printf 'a caller-IP gate is already set; refusing to resume Production\n' >&2
    return 1
  }
  [[ ! -s "$PENDING_FILE" ]] || {
    printf 'a rollout is pending; refusing to resume Production\n' >&2
    return 1
  }
  # The image is a digest, which names no commit; CD passes the revision it deploys.
  target_sha="${AIHUB_REVISION:-}"
  [[ "$target_sha" =~ ^[a-f0-9]{40}$ ]] || {
    printf 'AIHUB_REVISION with a commit SHA is required to resume Production\n' >&2
    return 1
  }
  slot="$(active_slot production "$API_CONFIG")" || return 1
  service="$(service_for_slot production "$slot")" || return 1
  active_sha="$(container_revision "$(container_id "$service")")" || return 1
  [[ "$active_sha" == "$target_sha" ]] || {
    printf 'Production does not run the target revision; refusing to resume it\n' >&2
    return 1
  }
  write_gate production
}

deploy() {
  local tier="${1:-all}"
  local migration_failure=''
  [[ "$tier" == all || "$tier" == production || "$tier" == sandbox ]] || {
    printf 'deploy tier must be production, sandbox, or all\n' >&2
    return 2
  }
  [[ -n "$AIHUB_IMAGE" ]] || { printf 'AIHUB_IMAGE is required\n' >&2; return 1; }
  if [[ "$tier" != sandbox && -z "${AIHUB_SIGNER_IMAGE:-}" ]]; then
    printf 'AIHUB_SIGNER_IMAGE is required for database signing\n' >&2
    return 1
  fi
  preflight
  capture_resources baseline
  # Baseline before the migrations: start_candidate rebaselines per tier, so a
  # restart or OOM caused here would otherwise become the accepted baseline.
  capture_running_app_baseline || return 1
  if [[ "$tier" != sandbox ]]; then
    compose_migrate=("${compose[@]}" --profile migration)
    edge_monitor_start 0 migration
    "${compose_migrate[@]}" run --pull always --no-deps --rm migrate </dev/null || migration_failure='production migration failed'
    if [[ -z "$migration_failure" ]]; then
      "${compose_migrate[@]}" run --pull always --no-deps --rm sign-contract </dev/null || migration_failure='production contract signing failed'
    fi
    if [[ "$sandbox_enabled" == true && -z "$migration_failure" ]]; then
      compose_sandbox_migrate=("${compose[@]}" --profile migration)
      "${compose_sandbox_migrate[@]}" run --pull always --no-deps --rm migrate-sandbox </dev/null || migration_failure='sandbox migration failed'
      if [[ -z "$migration_failure" ]]; then
        "${compose_sandbox_migrate[@]}" run --pull always --no-deps --rm sign-contract-sandbox </dev/null || migration_failure='sandbox contract signing failed'
      fi
    fi
    edge_monitor_stop
    capture_resources after-migrations || migration_failure="${migration_failure:-resource capture failed after migrations}"
    if [[ -n "$migration_failure" ]]; then
      capture_resources failed-migration || true
      printf '%s\n' "$migration_failure" >&2
      return 1
    fi
    if [[ -n "$edge_monitor_failures" ]]; then
      capture_resources failed-migration || true
      printf 'public edge probe failed while migrations ran: %s\n' "$edge_monitor_failures" >&2
      return 1
    fi
    if ! app_containers_safe "" ""; then
      capture_resources failed-migration || true
      printf 'an application container restarted or OOMed while migrations ran\n' >&2
      return 1
    fi
    probe_all
  fi

  if [[ "$tier" != sandbox ]]; then
    deploy_tier production
  fi
  if [[ "$tier" != production && "$sandbox_enabled" == true ]]; then
    if [[ "$sandbox_routed" == true ]]; then
      deploy_tier sandbox
    else
      bootstrap_sandbox
    fi
  elif [[ "$tier" == sandbox ]]; then
    printf 'Sandbox disabled; skipped\n'
    return 0
  fi
  if [[ "$tier" == all ]]; then
    final_edge_window 10
  fi
}

# The live nginx configs as a manual rollback found them, so a failed rollback
# restores exactly the policy it replaced rather than re-rendering templates.
snapshot_live_configs() {
  local tier live
  for tier in production sandbox; do
    live="$(live_config_for "$tier")"
    rm -f "$STATE_DIR/live-before-rollback-$tier.conf"
    if [[ -s "$live" ]]; then
      install -m 0600 "$live" "$STATE_DIR/live-before-rollback-$tier.conf" || return 1
    fi
  done
}

restore_active_after_rollback_failure() {
  local service="$1" id="$2" api_slot="$3" sandbox_slot="$4"
  if ! container_running "$id"; then
    "${compose[@]}" start "$service" || return 1
    wait_service_ready "$service" 120 "" "" false || return 1
  fi
  if [[ -s "$STATE_DIR/live-before-rollback-production.conf" ]]; then
    nginx_override_production="$STATE_DIR/live-before-rollback-production.conf"
  fi
  if [[ -s "$STATE_DIR/live-before-rollback-sandbox.conf" ]]; then
    nginx_override_sandbox="$STATE_DIR/live-before-rollback-sandbox.conf"
  fi
  apply_slots "$api_slot" "$sandbox_slot" || return 1
  probe_window 10 "" "recover-active" || return 1
  probe_container_dependencies "$id" true || return 1
  rollback_routes_confirmed=true
}

rollback_sandbox_to_disabled() {
  local slot="$1" sha="$2" api_slot service id
  load_sandbox_route_state || return 1
  [[ "$sandbox_routed" == true && "$sandbox_active_slot" == "$slot" ]] || {
    printf 'Sandbox route does not match the recorded enabled release; refusing rollback\n' >&2
    return 1
  }
  service="$(service_for_slot sandbox "$slot")"
  id="$(container_id "$service")"
  if [[ -z "$id" ]] || ! container_running "$id"; then
    printf 'active Sandbox slot %s is not running; refusing rollback\n' "$slot" >&2
    return 1
  fi
  api_slot="$(active_slot production "$API_CONFIG")"
  write_pending sandbox "$slot" "$sha" disabled disabled
  apply_slots "$api_slot" "$slot" false || return 1
  sandbox_routed=false
  if ! probe_window 10 "" "withdraw-sandbox"; then
    if ! container_running "$id"; then
      "${compose[@]}" start "$service" || return 1
      wait_service_ready "$service" 120 "" "" false || return 1
    fi
    apply_slots "$api_slot" "$slot" true || return 1
    sandbox_routed=true
    if probe_window 10 "" "recover-sandbox"; then
      clear_pending
    fi
    printf 'Production probe failed; Sandbox route was restored\n' >&2
    return 1
  fi
  if ! stop_sandbox_services; then
    if ! container_running "$id"; then
      "${compose[@]}" start "$service" || return 1
      wait_service_ready "$service" 120 "" "" false || return 1
    fi
    apply_slots "$api_slot" "$slot" true || return 1
    sandbox_routed=true
    clear_pending
    printf 'Sandbox service could not be stopped; its route was restored\n' >&2
    return 1
  fi
  disable_sandbox_config || return 1
  assert_container_count 1 || return 1
  record_release rollback sandbox "$slot" "$sha" disabled disabled || return 1
  clear_pending || return 1
  finish_rollback_record success 0
  printf 'Sandbox disabled rollback confirmed\n'
}

rollback() {
  local tier="$1" line old_slot old_sha new_slot new_sha _image rollback_target logging_override
  [[ "$tier" == production || "$tier" == sandbox ]] || {
    printf 'rollback tier must be production or sandbox\n' >&2
    return 1
  }
  local mode=automatic
  [[ "${COMMAND:-rollback}" != rollback ]] || mode=manual
  start_rollback_record "$mode" "$tier" unknown unknown
  [[ "$tier" != sandbox || "$sandbox_enabled" == true ]] || {
    printf 'Sandbox is not enabled\n' >&2
    return 1
  }
  load_sandbox_route_state || return 1
  [[ -s "$HISTORY_FILE" ]] || { printf 'no release history exists\n' >&2; return 1; }
  line="$(awk -F '\t' -v tier="$tier" '$2 == "deploy" && $3 == tier { line=$0 } END { print line }' "$HISTORY_FILE")"
  [[ -n "$line" ]] || { printf 'no successful release history for %s\n' "$tier" >&2; return 1; }
  check_tier_vault_agents "$tier" || return 1
  IFS=$'\t' read -r _ _ _ old_slot old_sha new_slot new_sha _image <<<"$line"
  rollback_record_from="$new_sha"
  rollback_record_to="$old_sha"
  if [[ "$tier" == sandbox && "$old_slot" == disabled ]]; then
    rollback_routes_confirmed=false
    rollback_sandbox_to_disabled "$new_slot" "$new_sha"
    return $?
  fi
  compose_override_supported || {
    printf 'Docker Compose 2.24.4 or newer is required for safe app-log migration\n' >&2
    return 1
  }
  # Before the image override changes: a rollback without a retained known-good
  # configuration stops here with both slots as they were.
  select_rollback_inputs "$tier" "$old_sha" || return 1
  rollback_target="$(rollback_image "$tier" "$old_slot" "$old_sha")" || return 1
  ensure_local_image "$rollback_target" || return 1
  skip_candidate_pull=true
  snapshot_live_configs || return 1
  AIHUB_IMAGE="$rollback_target"
  # The release's own Compose file; --project-directory keeps its relative paths
  # and the project name on this directory, as they are for the current file.
  compose=(sudo -n docker compose --env-file .env.production --env-file "$DEPLOY_ENV" --project-directory "$PWD" -f "$rollback_compose_file" --profile blue-green)
  compose+=(--profile sandbox)

  local current_api current_sandbox current_slot candidate_service active_service active_id candidate_id
  local active_api active_sandbox expected_count failed rate_transition
  local -a rollback_compose
  current_api="$(active_slot production "$API_CONFIG")"
  current_sandbox=a
  if [[ "$sandbox_routed" == true ]]; then
    current_sandbox="$(active_slot sandbox "$SANDBOX_CONFIG")"
  fi
  current_slot="$current_api"
  [[ "$tier" == production ]] || current_slot="$current_sandbox"
  [[ "$current_slot" == "$new_slot" ]] || {
    printf 'active %s upstream does not match the latest recorded release; refusing rollback\n' "$tier" >&2
    return 1
  }
  candidate_service="$(service_for_slot "$tier" "$old_slot")"
  active_service="$(service_for_slot "$tier" "$new_slot")"
  active_id="$(container_id "$active_service")"
  if [[ -z "$active_id" ]] || { ! container_running "$active_id" && [[ ! -e "$STATE_DIR/rate-maintenance-$tier" ]]; }; then
    printf 'active %s slot %s is not running; refusing manual rollback\n' "$tier" "$new_slot" >&2
    return 1
  fi
  active_api="$current_api"
  rate_transition="$(rate_transition_required "$tier" "$active_id" "$AIHUB_IMAGE")" || return 1
  if [[ "$rate_transition" == true ]]; then
    rollback_routes_confirmed=false
    write_image_env "$AIHUB_IMAGE"
    rate_format_cutover rollback "$tier" "$new_slot" "$old_slot" "$new_sha" "$AIHUB_IMAGE" "$rollback_nginx_config" "$old_sha" || return $?
    finish_rollback_record success 0
    return 0
  fi
  write_image_env "$AIHUB_IMAGE"
  active_sandbox="$current_sandbox"
  expected_count=3
  [[ "$sandbox_routed" == true ]] || expected_count=2
  # nginx still points at the slot being replaced, so probing the edge here would
  # only re-confirm the failure that triggered this rollback; it is validated
  # after apply_slots instead.
  rollback_routes_confirmed=false
  apply_slots "$current_api" "$current_sandbox" || return 1
  rollback_routes_confirmed=true
  logging_override="$(mktemp "$STATE_DIR/manual-rollback-logging.XXXXXX.yml")" || return 1
  write_app_logging_override "$candidate_service" "$logging_override" || {
    rm -f -- "$logging_override"
    return 1
  }
  rollback_compose=("${compose[@]}")
  compose+=( -f "$logging_override" )
  start_candidate "$candidate_service" "$expected_count" false || {
    compose=("${rollback_compose[@]}")
    rm -f -- "$logging_override"
    capture_resources "failed-rollback-${tier}" || true
    "${compose[@]}" stop "$candidate_service" >/dev/null 2>&1 || true
    return 1
  }
  compose=("${rollback_compose[@]}")
  rm -f -- "$logging_override"
  candidate_id="$(container_id "$candidate_service")"
  if ! verify_container_release_identity "$candidate_id" "$old_sha" "$AIHUB_IMAGE" >/dev/null; then
    printf 'manual rollback candidate %s did not match release %s and digest %s; refusing to route or record rollback\n' \
      "$candidate_service" "$old_sha" "$AIHUB_IMAGE" >&2
    capture_resources "failed-rollback-identity-${tier}" || true
    "${compose[@]}" stop "$candidate_service" >/dev/null 2>&1 || true
    return 1
  fi
  if [[ "$tier" == production ]]; then
    current_api="$old_slot"
  else
    current_sandbox="$old_slot"
  fi
  # The tier returns to its release's policy; the other tier keeps its live one.
  if [[ "$tier" == production ]]; then
    nginx_override_production="$rollback_nginx_config"
  else
    nginx_override_sandbox="$rollback_nginx_config"
  fi
  # The files can show the original slots even if nginx recovery probes fail.
  rollback_routes_confirmed=false
  if ! apply_slots "$current_api" "$current_sandbox"; then
    if restore_active_after_rollback_failure "$active_service" "$active_id" "$active_api" "$active_sandbox"; then
      "${compose[@]}" stop "$candidate_service" || return 1
    else
      printf 'manual rollback failed and restoring the active slot was not confirmed\n' >&2
    fi
    return 1
  fi
  failed=0
  probe_window 15 "" "rollback-smoke-${tier}" || failed=1
  probe_container_dependencies "$candidate_id" true || failed=1
  if ! container_ready "$candidate_id" "$(sudo -n docker inspect --format '{{.State.Health.Status}}' "$candidate_id")"; then
    failed=1
  fi
  candidate_state_safe "$candidate_id" "$candidate_restart_baseline" || failed=1
  app_containers_safe "" "$candidate_id" || failed=1
  if [[ "$failed" -eq 1 ]]; then
    capture_resources "failed-rollback-smoke-${tier}" || true
    if restore_active_after_rollback_failure "$active_service" "$active_id" "$active_api" "$active_sandbox"; then
      "${compose[@]}" stop "$candidate_service" || return 1
      printf 'manual rollback smoke failed; previous release remains active\n' >&2
    else
      printf 'manual rollback was not confirmed; preserve both slots for operator repair\n' >&2
    fi
    return 1
  fi
  if ! drain_old_slot "$active_service"; then
    capture_resources "failed-rollback-drain-${tier}" || true
    if restore_active_after_rollback_failure "$active_service" "$active_id" "$active_api" "$active_sandbox"; then
      "${compose[@]}" stop "$candidate_service" || return 1
    else
      printf 'manual rollback stop failed and recovery was not confirmed; preserve both slots for operator repair\n' >&2
    fi
    return 1
  fi
  if [[ -n "$edge_monitor_failures" ]] || ! candidate_state_safe "$candidate_id" "$candidate_restart_baseline" ||
    ! app_containers_safe "$active_id" "$candidate_id"; then
    capture_resources "failed-rollback-drain-${tier}" || true
    if restore_active_after_rollback_failure "$active_service" "$active_id" "$active_api" "$active_sandbox"; then
      "${compose[@]}" stop "$candidate_service" || return 1
      printf 'manual rollback failed while the active slot drained; previous release restored\n' >&2
    else
      printf 'manual rollback drain failed and recovery was not confirmed; preserve both slots for operator repair\n' >&2
    fi
    return 1
  fi
  if [[ "$(container_id "$candidate_service")" != "$candidate_id" ]] ||
    ! verify_container_release_identity "$candidate_id" "$old_sha" "$AIHUB_IMAGE" >/dev/null; then
    capture_resources "failed-rollback-identity-${tier}" || true
    if restore_active_after_rollback_failure "$active_service" "$active_id" "$active_api" "$active_sandbox"; then
      "${compose[@]}" stop "$candidate_service" || return 1
      printf 'manual rollback candidate identity changed before completion; previous release restored\n' >&2
    else
      printf 'manual rollback candidate identity changed and recovery was not confirmed; preserve both slots for operator repair\n' >&2
    fi
    return 1
  fi
  record_release rollback "$tier" "$new_slot" "$(container_revision "$active_id")" "$old_slot" "$old_sha" "$AIHUB_IMAGE" || return 1
  clear_pending || return 1
  capture_resources "rollback-confirmed-${tier}" || true
  finish_rollback_record success 0
  printf '%s rolled back to %s\n' "$tier" "$old_sha"
}

status_tier() {
  local tier="$1" slot service id sha config="$API_CONFIG"
  [[ "$tier" != sandbox ]] || config="$SANDBOX_CONFIG"
  if ! slot="$(active_slot "$tier" "$config")"; then
    printf '%s active_slot=unknown sha=unavailable\n' "$tier"
    return 0
  fi
  service="$(service_for_slot "$tier" "$slot")"
  if ! id="$(container_id "$service" 2>/dev/null)"; then
    printf '%s active_slot=%s compose_error service=%s\n' "$tier" "$slot" "$service"
    return 0
  fi
  if [[ -z "$id" ]]; then
    printf '%s active_slot=%s sha=unavailable service=%s\n' "$tier" "$slot" "$service"
    return 0
  fi
  sha="$(container_revision "$id" 2>/dev/null || true)"
  [[ "$sha" =~ ^[a-f0-9]{40}$ ]] || sha=unknown
  printf '%s active_slot=%s sha=%s service=%s\n' "$tier" "$slot" "$sha" "$service"
}

status() {
  status_tier production
  if [[ "$sandbox_routed" == true ]]; then
    status_tier sandbox
  elif [[ "$sandbox_enabled" == true ]]; then
    printf 'sandbox enabled but not routed\n'
  else
    printf 'sandbox disabled\n'
  fi
  if [[ -f "$GATE_FILE" ]]; then
    printf 'caller_ip_gate=%s\n' "$(cat "$GATE_FILE")"
  fi
  if [[ -s "$PENDING_FILE" ]]; then
    printf 'pending=%s\n' "$(tr '\t' ' ' <"$PENDING_FILE")"
  fi
  local tier
  for tier in production sandbox; do
    if [[ -e "$STATE_DIR/route-withdrawn-$tier" ]]; then
      printf 'route_withdrawn=%s slot=%s\n' "$tier" "$(cat "$STATE_DIR/route-withdrawn-$tier")"
    fi
    if [[ -e "$STATE_DIR/rate-maintenance-$tier" ]]; then
      printf 'rate_counter_maintenance=%s\n' "$tier"
    fi
  done
}

install_rollback_recording

case "$COMMAND" in
  withdraw | restore | reconcile)
    [[ ! -s "$GATE_FILE" ]] || { printf 'caller-IP gate is set; refusing route change\n' >&2; exit 1; }
    route_change "$COMMAND" "$TIER"
    ;;
  deploy)
    assert_gate_transition || exit 1
    if [[ "$TIER" == sandbox && "$sandbox_enabled" != true ]]; then
      printf 'Sandbox disabled; skipped\n'
      exit 0
    fi
    if [[ "$TIER" == production || "$TIER" == sandbox ]]; then
      write_gate "$TIER" || exit 1
    fi
    reconcile_sandbox_configuration || exit 1
    expected=2
    [[ "$sandbox_routed" == false ]] && expected=1
    active_count="$(printf '%s\n' "$(app_container_names)" | sed '/^[[:space:]]*$/d' | wc -l | tr -d ' ')"
    if [[ "$active_count" -ne "$expected" && !( "${AIHUB_RATE_FORMAT_MAINTENANCE:-false}" == true && -e "$STATE_DIR/rate-maintenance-$TIER" && "$active_count" -eq "$((expected - 1))" ) ]]; then
      printf 'refusing rollout before migrations: found %s AIHUB application containers, expected %s active tier container(s)\n' \
        "$active_count" "$expected" >&2
      app_container_names >&2
      exit 1
    fi
    deploy "$TIER"
    ;;
  resume)
    assert_gate_transition || exit 1
    resume_production || exit 1
    printf 'Production already runs the target; caller-IP gate reopened\n'
    ;;
  rollback)
    assert_gate_transition || exit 1
    retained_state=
    # CD and earlier attempts own their saved schedules until a verified rollout.
    if [[ ! -e .aihub-host-jobs-state && ! -L .aihub-host-jobs-state ]]; then
      retained_state="$(./scripts/ops/blue-green/blue-green-host.sh status)" || retained_state=
    fi
    if ! ./scripts/ops/host-jobs/install-host-jobs.sh suspend; then
      printf 'rollback stopped before routing: inspect the managed crontab and running AIHUB jobs before retrying\n' >&2
      exit 1
    fi
    rollback_routes_confirmed=true
    rollback_code=0
    if rollback "$TIER"; then
      [[ ! -f "$GATE_FILE" ]] || clear_gate
    else
      rollback_code=$?
      [[ "$rollback_routes_confirmed" == true ]] || retained_state=
    fi
    ./scripts/ops/host-jobs/finish-host-jobs.sh rollback "$retained_state" ||
      printf 'host-job reconciliation failed; inspect the suspension and retry CD after recovery\n' >&2
    exit "$rollback_code"
    ;;
  status)
    assert_gate_transition || exit 1
    load_sandbox_route_state || exit 1
    status
    ;;
  public-host)
    assert_gate_transition || exit 1
    case "$TIER" in
      production) printf '%s\n' "$production_host" ;;
      sandbox)
        [[ "$sandbox_enabled" == true ]] || { printf 'Sandbox is disabled\n' >&2; exit 1; }
        printf '%s\n' "$sandbox_host"
        ;;
      *) printf 'public-host tier must be production or sandbox\n' >&2; exit 2 ;;
    esac
    ;;
  sandbox-enabled)
    assert_gate_transition || exit 1
    printf '%s\n' "$sandbox_enabled"
    ;;
  finalize)
    assert_gate_transition || exit 1
    reconcile_sandbox_configuration || exit 1
    preflight
    if final_edge_window 10; then
      clear_gate
    else
      [[ "$final_rollback_failed" == true || -s "$PENDING_FILE" ]] || clear_gate
      exit 1
    fi
    ;;
  recover-gate)
    assert_gate_transition || exit 1
    [[ ! -s "$PENDING_FILE" ]] || {
      printf 'a rollout is pending; refusing to recover the caller-IP gate\n' >&2
      exit 1
    }
    target_sha="${AIHUB_REVISION:-}"
    [[ "$target_sha" =~ ^[a-f0-9]{40}$ ]] || {
      printf 'AIHUB_REVISION with a commit SHA is required to clear the caller-IP gate\n' >&2
      exit 1
    }
    gate="$(gate_state)"
    if [[ "$gate" == production ]]; then
      slot="$(active_slot production "$API_CONFIG")"
      service="$(service_for_slot production "$slot")"
    else
      load_sandbox_route_state || exit 1
      [[ "$sandbox_routed" == true ]] || {
        printf 'Sandbox route is unresolved; refusing to clear the caller-IP gate\n' >&2
        exit 1
      }
      service="$(service_for_slot sandbox "$sandbox_active_slot")"
    fi
    active_sha="$(container_revision "$(container_id "$service")")"
    if [[ "$active_sha" == "$target_sha" ]]; then
      rollback "$gate" || exit 1
      [[ ! -f "$GATE_FILE" ]] || clear_gate
      printf 'caller-IP gate release rolled back\n'
    else
      clear_gate
      printf 'caller-IP gate cleared\n'
    fi
    ;;
  rehearse)
    assert_gate_transition || exit 1
    load_sandbox_route_state || exit 1
    [[ "$TIER" == sandbox && "$sandbox_enabled" == true && "$sandbox_routed" == true ]] || {
      printf 'rollback rehearsal is limited to enabled Sandbox\n' >&2
      exit 1
    }
    [[ -n "$AIHUB_IMAGE" ]] || { printf 'AIHUB_IMAGE is required\n' >&2; exit 1; }
    preflight
    deploy_tier sandbox true
    ;;
  *)
    printf 'usage: %s deploy [production|sandbox|all] | rollback <production|sandbox> | withdraw <production|sandbox> | restore <production|sandbox> | resume production | rehearse sandbox | status | public-host <production|sandbox> | sandbox-enabled | finalize | recover-gate\n' "$0" >&2
    exit 2
    ;;
esac
