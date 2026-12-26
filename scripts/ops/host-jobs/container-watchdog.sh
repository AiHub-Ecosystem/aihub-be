#!/usr/bin/env bash
# Runs every minute from the managed crontab (#396). Docker restarts a
# container whose process exits, never one that stays unhealthy, so this
# restarts an AIHUB app container that Docker reports unhealthy, at most
# RESTART_LIMIT times in RESTART_WINDOW_SECONDS, and then leaves it for the
# still-unhealthy alert. It also writes, for the node-exporter textfile
# collector, what Docker and the kernel reported since the last run:
# unhealthy transitions, OOM kills, exits nobody asked for, and its own
# restarts.
# Runbook: docs/operations/container-watchdog.md.
set -uo pipefail
umask 077

readonly PROJECT=${AIHUB_COMPOSE_PROJECT:-aihub-production}
readonly METRICS_DIR=${AIHUB_HOST_JOB_METRICS_DIR:-$HOME/.aihub-host-job-metrics}
readonly STATE_DIR=${AIHUB_CONTAINER_WATCHDOG_STATE_DIR:-$HOME/.aihub-container-watchdog}
readonly LOG_FILE=${AIHUB_CONTAINER_WATCHDOG_LOG:-$HOME/aihub-container-watchdog.log}
readonly RESTART_LIMIT=3
readonly RESTART_WINDOW_SECONDS=3600
readonly MAX_AGE_SECONDS=300
# An event series is dropped this long after its last event, so the state
# does not grow with every deployed revision.
readonly EVENT_RETENTION_SECONDS=604800
# Longer than the Agent's 5-minute maximum auth and render retry backoff, so a
# failure that keeps retrying is never read as healthy between two retries.
readonly AGENT_ERROR_WINDOW_SECONDS=600
# vault-agent is watched but never restarted: Agent restarts stay
# operator-managed (deploy-vps.md), so it reaches the still-unhealthy alert.
readonly WATCHED_SERVICES=' app app-slot-b app-sandbox app-sandbox-slot-b vault-agent '
readonly RESTARTABLE_SERVICES=' app app-slot-b app-sandbox app-sandbox-slot-b '
readonly APP_DIR="${APP_DIR:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)}"
readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
# While a restore fence holds, the watchdog must not restart stopped apps (#2436).
# shellcheck disable=SC1090
source "$SCRIPT_DIR/restore-fence-guard.sh"
aihub_refuse_if_restore_fenced || exit 1

# A route change prints the whole nginx apply transcript; keep it only on failure.
run_route_command() {
  local output status=0
  output="$(mktemp)" || return 1
  route_command "$@" >"$output" 2>&1 || status=$?
  ((status == 0)) || cat "$output" >>"$LOG_FILE"
  rm -f "$output"
  return "$status"
}

watchdog_route_step() {
  local tier="$1" config="$2" production_config="$3"
  local probe_status outcome previous= count=0 flag
  acquire_deploy_lock "$APP_DIR/.aihub-deploy.lock" || return $?
  mkdir -p "$APP_DIR/.aihub-deploy-state" || return 1
  cleanup_stale_route_snapshots "$APP_DIR/.aihub-deploy-state" || return 1
  if route_flag_stale "$APP_DIR/.aihub-deploy-state" "$tier" "$config"; then
    rm -f "$APP_DIR/.aihub-deploy-state/route-withdrawn-$tier" || return 1
    log_line "route_flag_stale tier=$tier"
  fi
  if [[ "$tier" == sandbox && ! -f "$config" ]] &&
    [[ "$(sed -n 's/^AIHUB_SANDBOX_ENABLED=//p' "$APP_DIR/.env.production" | tail -n 1 | tr -d '\r')" != true ]]; then return 0; fi
  [[ -f "$config" ]] || { log_line "route_probe_failed tier=$tier reason=config_missing"; return 1; }
  if route_state_mismatch "$APP_DIR/.aihub-deploy-state" "$tier" "$config" "$production_config"; then
    log_line "route_state_mismatch tier=$tier"
    run_route_command reconcile "$tier" ||
      { log_line "route_reconcile_failed tier=$tier"; return 1; }
    return 0
  fi
  outcome="$(probe_slot_health "$tier" "$config")"
  probe_status=$?
  case "$outcome" in
    success | failed) ;;
    *)
      log_line "route_probe_unknown tier=$tier status=$probe_status"
      return 1
      ;;
  esac
  read -r previous count 2>/dev/null <"$APP_DIR/.aihub-deploy-state/route-probe-$tier" || true
  [[ "$count" =~ ^[12]$ && "$previous" == "$outcome" ]] || count=0
  ((count < 2)) && count=$((count + 1))
  printf '%s %s\n' "$outcome" "$count" >"$APP_DIR/.aihub-deploy-state/route-probe-$tier" || return 1
  flag="$APP_DIR/.aihub-deploy-state/route-withdrawn-$tier"
  if [[ "$count" == 2 ]]; then
    if [[ "$outcome" == failed && ! -e "$flag" ]]; then
      run_route_command withdraw "$tier" ||
        { log_line "route_withdraw_failed tier=$tier"; return 1; }
      log_line "route_withdrawn tier=$tier"
    elif [[ "$outcome" == success && -e "$flag" ]]; then
      run_route_command restore "$tier" ||
        { log_line "route_restore_failed tier=$tier"; return 1; }
      log_line "route_restored tier=$tier"
    fi
  fi
}

watchdog_routes() {
  local tier enabled config result
  local production_config="${1:-/etc/nginx/conf.d/aihub-api.conf}"
  local sandbox_config="${2:-/etc/nginx/conf.d/sandbox.conf}"
  for tier in production sandbox; do
    enabled="$(sed -n "s/^AIHUB_ROUTE_WITHDRAWAL_${tier^^}_ENABLED=//p" "$APP_DIR/.env.production" 2>/dev/null | tail -n 1 | tr -d '\r')"
    case "$enabled" in
      '' | false) rm -f "$APP_DIR/.aihub-deploy-state/route-probe-$tier"; continue ;;
      true) ;;
      *) log_line "route_probe_failed tier=$tier reason=invalid_enablement"; status=1; continue ;;
    esac
    config="$production_config"
    [[ "$tier" != sandbox ]] || config="$sandbox_config"
    result=0
    (watchdog_route_step "$tier" "$config" "$production_config") || result=$?
    if [[ "$result" != 0 && "$result" != 75 ]]; then
      log_line "route_probe_failed tier=$tier reason=route_step status=$result"
      status=1
    fi
  done
  record_route_metrics "$APP_DIR/.aihub-deploy-state" "$production_config" "$sandbox_config" || status=1
}

log_line() {
  printf '%s container-watchdog %s\n' "$(date -u +%FT%TZ)" "$1" >>"$LOG_FILE" || true
}

# Same textfile format as host-scheduled-job.sh, read by the
# AIHUBScheduledJobFailed and AIHUBScheduledJobMissed rules.
record_job_result() {
  local outcome=$1 file="$METRICS_DIR/container-watchdog-$1.prom"
  {
    printf 'aihub_host_job_last_%s_timestamp_seconds{task="container-watchdog"} %s\n' "$outcome" "$(date +%s)"
    if [[ "$outcome" == success ]]; then
      printf 'aihub_host_job_max_age_seconds{task="container-watchdog"} %s\n' "$MAX_AGE_SECONDS"
    fi
  } >"$file.tmp" && chmod 644 "$file.tmp" && mv -f -- "$file.tmp" "$file" || {
    rm -f -- "$file.tmp"
    log_line "metrics_write_failed outcome=$outcome"
  }
}

if ! mkdir -p -- "$STATE_DIR" "$METRICS_DIR" "$HOME/.aihub-host-job-locks" || ! chmod 755 "$METRICS_DIR"; then
  log_line 'failed reason=directory_unavailable'
  exit 1
fi
exec 9>"$HOME/.aihub-host-job-locks/container-watchdog.lock" || exit 1
flock -n 9 || exit 0

docker=(timeout --signal=TERM --kill-after=5s 30s sudo -n docker)
status=0
now=$(date +%s)
since=$(cat "$STATE_DIR/events-until" 2>/dev/null) || since=$((now - 120))
[[ "$since" =~ ^[0-9]+$ ]] || since=$((now - 120))
synthetic_events=

if ! containers=$("${docker[@]}" ps -a --no-trunc --filter "label=com.docker.compose.project=$PROJECT" \
  --format '{{.ID}}|{{.Names}}|{{.Label "com.docker.compose.service"}}|{{.Label "org.opencontainers.image.revision"}}|{{.Status}}'); then
  log_line 'failed reason=docker_ps'
  record_job_result failure
  exit 1
fi

gauges=
agent=
apps=()
declare -A by_id=()
while IFS='|' read -r id name service revision state; do
  [[ -n "$name" && "$WATCHED_SERVICES" == *" $service "* ]] || continue
  by_id[$id]="$name|$service||$revision"
  [[ "$state" == Up* ]] || continue
  if [[ "$service" == vault-agent ]]; then
    agent=$name
  else
    apps+=("$name|${revision:-unknown}")
  fi
  unhealthy=0
  if [[ "$state" == *'(unhealthy)'* ]]; then
    unhealthy=1
    if [[ "$RESTARTABLE_SERVICES" == *" $service "* ]]; then
      history="$STATE_DIR/restarts-$name"
      recent=$(awk -v cutoff=$((now - RESTART_WINDOW_SECONDS)) '$1 > cutoff' "$history" 2>/dev/null)
      if (($(grep -c . <<<"$recent") >= RESTART_LIMIT)); then
        log_line "restart_skipped name=$name revision=${revision:-unknown} reason=limit restarts=$RESTART_LIMIT window_seconds=$RESTART_WINDOW_SECONDS"
      # Drain budget comes from the container's own stop timeout, which Compose
      # sets from stop_grace_period, so a watchdog restart gets the same budget a
      # deploy does (#832); never guess a shorter one when it cannot be read.
      elif ! stop_timeout_seconds=$("${docker[@]}" inspect -f '{{.Config.StopTimeout}}' "$name" 2>/dev/null) \
        || [[ ! "$stop_timeout_seconds" =~ ^[0-9]+$ ]] || ((stop_timeout_seconds == 0)); then
        log_line "restart_skipped name=$name revision=${revision:-unknown} reason=stop_timeout_unavailable"
        status=1
      elif timeout --signal=TERM --kill-after=5s $((stop_timeout_seconds + 60))s \
        sudo -n docker restart -t "$stop_timeout_seconds" "$name" >/dev/null 2>&1; then
        printf '%s\n' "$recent" "$now" | grep . >"$history"
        synthetic_events+="watchdog_restart|-|$name|$service||$revision|$now"$'\n'
        log_line "restarted name=$name revision=${revision:-unknown} reason=unhealthy"
        unhealthy=0
      else
        log_line "restart_failed name=$name revision=${revision:-unknown}"
        status=1
      fi
    fi
  fi
  gauges+="$name|$revision|$unhealthy"$'\n'
done <<<"$containers"

# A die that follows a stop request (deploy, docker restart, compose down) is
# expected; any other die is reported as an exit with its code.
# ponytail: the daemon replays only its last 256 events, about two minutes
# under healthcheck exec traffic, so events during a longer gap (CD suspends
# this cron while it deploys) are not seen.
events_read=1
if ! events=$("${docker[@]}" events --since "$since" --until "$now" \
  --filter type=container --filter "label=com.docker.compose.project=$PROJECT" \
  --filter event=die --filter event=stop --filter event=health_status \
  --format '{{.Action}}|{{.Actor.ID}}|{{index .Actor.Attributes "name"}}|{{index .Actor.Attributes "com.docker.compose.service"}}|{{index .Actor.Attributes "exitCode"}}|{{index .Actor.Attributes "org.opencontainers.image.revision"}}|{{.Time}}'); then
  log_line 'failed reason=docker_events'
  status=1
  events=
  events_read=0
fi

# OOM kills come from the kernel log, not Docker's oom event: on this host's
# cgroup v2 Docker reported one of three OOM kills in the #396 drill, and
# cAdvisor none. The kernel names the container's cgroup by its full ID.
if kernel_ooms=$(journalctl -k -q --no-pager -o short-unix --since "@$since" --until "@$now" |
  sed -n 's/^\([0-9]*\)\..*oom-kill:.*task_memcg=[^,]*docker-\([0-9a-f]\{64\}\)\.scope.*/\1 \2/p'); then
  while read -r time id; do
    [[ -n "$id" && -n "${by_id[$id]:-}" ]] && synthetic_events+="kernel_oom|$id|${by_id[$id]}|$time"$'\n'
  done <<<"$kernel_ooms"
else
  log_line 'failed reason=kernel_log'
  status=1
  events_read=0
fi

# Secret delivery (#825). The app reads the rendered bundle once at start, and
# Vault Agent rewrites a file only when its content changes, so a file's age
# does not show whether rendering still works, and the Agent's own metrics are
# kept for one minute. This records the last run at which rendering could
# succeed: Vault answered unsealed and the Agent logged no error in the last
# AGENT_ERROR_WINDOW_SECONDS. It also flags an app started before the bundle
# last changed.
extra_lines=
if [[ -n "$agent" ]]; then
  reason=ok
  vault_code=0
  "${docker[@]}" exec "$agent" vault status >/dev/null 2>&1 || vault_code=$?
  case "$vault_code" in
    0) ;;
    2) reason=vault_sealed ;;
    *) reason=vault_unreachable ;;
  esac
  if ! agent_log=$("${docker[@]}" logs --since "$((now - AGENT_ERROR_WINDOW_SECONDS))" --until "$now" "$agent" 2>&1); then
    reason=agent_unavailable
  elif [[ "$reason" == ok ]] && grep -q '\[ERROR\]' <<<"$agent_log"; then
    reason=agent_error
  fi
  healthy_file="$STATE_DIR/secret-delivery-healthy"
  if [[ "$reason" == ok || ! -s "$healthy_file" ]]; then
    printf '%s\n' "$now" >"$healthy_file"
  fi
  previous_reason=$(cat "$STATE_DIR/secret-delivery-reason" 2>/dev/null)
  if [[ "$reason" != "${previous_reason:-ok}" ]]; then
    log_line "secret_delivery reason=$reason"
  fi
  printf '%s\n' "$reason" >"$STATE_DIR/secret-delivery-reason"
  extra_lines+="aihub_secret_delivery_last_healthy_timestamp_seconds $(cat "$healthy_file")"$'\n'
  extra_lines+="aihub_secret_delivery_healthy{reason=\"$reason\"} $([[ "$reason" == ok ]] && echo 1 || echo 0)"$'\n'

  if modified=$("${docker[@]}" exec "$agent" sh -c 'stat -c %Y /run/secrets/aihub/*.json' | sort -n | tail -n 1) &&
    [[ "$modified" =~ ^[0-9]+$ ]]; then
    extra_lines+="aihub_runtime_secrets_modified_timestamp_seconds $modified"$'\n'
    for app in "${apps[@]}"; do
      started=$("${docker[@]}" inspect -f '{{.State.StartedAt}}' "${app%%|*}") &&
        started=$(date -d "$started" +%s) || continue
      extra_lines+="aihub_runtime_secrets_restart_required{name=\"${app%%|*}\",revision=\"${app#*|}\"} $((modified > started ? 1 : 0))"$'\n'
    done
  else
    log_line 'failed reason=secret_bundle_stat'
    status=1
  fi
fi

# SSH logins (#570). sshd accepts keys only, so this reports a password login
# that should be impossible, a key that has never logged in before, and a
# count of failed attempts for the burst alert. A new source address is not
# reported: the maintainer's ISP hands out a new address almost daily and CI
# logs in from a new cloud address on every run, so it would fire several
# times a day. The deploy user reads the sshd journal through group adm.
ssh_known="$STATE_DIR/ssh-known-keys"
ssh_events="$STATE_DIR/ssh-events"
parse_ssh_logins() {
  awk '/Accepted / {
    key = "-"
    for (i = 1; i <= NF; i++) {
      if ($i == "Accepted") method = $(i + 1)
      if ($i == "for") user = $(i + 1)
      if ($i ~ /^SHA256:/) key = substr($i, 8, 16)
    }
    print int($1), user, method, key
  }'
}
if [[ ! -f "$ssh_known" ]]; then
  # First run: learn the keys of the last 30 days without reporting them.
  journalctl -u ssh -q --no-pager -o short-unix --since -30d | parse_ssh_logins |
    awk '$3 == "publickey" { print $2, $4 }' | sort -u >"$ssh_known"
fi
if ssh_log=$(journalctl -u ssh -q --no-pager -o short-unix --since "@$since" --until "@$now"); then
  failures=$(grep -a -c -E 'Invalid user|Failed (password|publickey)|Connection closed by (authenticating|invalid) user' <<<"$ssh_log")
  failures_total=$(($(cat "$STATE_DIR/ssh-auth-failures" 2>/dev/null || echo 0) + failures))
  printf '%s\n' "$failures_total" >"$STATE_DIR/ssh-auth-failures"
  extra_lines+="aihub_ssh_auth_failures_total $failures_total"$'\n'
  while read -r time user method key; do
    [[ -n "$user" ]] || continue
    if [[ "$method" != publickey ]]; then
      reason=password
    elif ! grep -qxF "$user $key" "$ssh_known"; then
      printf '%s %s\n' "$user" "$key" >>"$ssh_known"
      reason=new_key
    else
      continue
    fi
    printf '%s %s %s %s\n' "$time" "$user" "$key" "$reason" >>"$ssh_events"
    log_line "ssh_login reason=$reason user=$user key=$key"
  done < <(parse_ssh_logins <<<"$ssh_log")
else
  log_line 'failed reason=ssh_log'
  status=1
fi
# Keep a day of reported logins, one series per user, key, and reason.
touch "$ssh_events"
awk -v cutoff=$((now - 86400)) '$1 > cutoff' "$ssh_events" >"$ssh_events.next" &&
  mv -f -- "$ssh_events.next" "$ssh_events"
ssh_lines=$(awk '
  { key = $2 " " $3 " " $4; if ($1 > last[key]) last[key] = $1 }
  END {
    for (key in last) {
      split(key, k, " ")
      printf "aihub_ssh_unexpected_login_timestamp_seconds{user=\"%s\",key=\"%s\",reason=\"%s\"} %d\n", k[1], k[2], k[3], last[key]
    }
  }' "$ssh_events")
[[ -n "$ssh_lines" ]] && extra_lines+="$ssh_lines"$'\n'

touch "$STATE_DIR/events"
if ! GAUGES="$gauges" awk -F'|' -v watched="$WATCHED_SERVICES" -v now="$now" -v keep="$EVENT_RETENTION_SECONDS" \
  -v state_out="$STATE_DIR/events.next" '
  function clean(value) { gsub(/[^A-Za-z0-9_.-]/, "_", value); return value }
  FILENAME == ARGV[1] { count[$1 FS $2 FS $3 FS $4] = $5; last[$1 FS $2 FS $3 FS $4] = $6; next }
  index(watched, " " $4 " ") == 0 { next }
  $1 == "stop" { stopped[$2] = 1; next }
  { lines[++n] = $0 }
  END {
    printf "" > state_out
    for (i = 1; i <= n; i++) {
      split(lines[i], f, FS)
      code = ""
      if (f[1] == "kernel_oom") event = "oom"
      else if (f[1] == "health_status: unhealthy") event = "unhealthy"
      else if (f[1] == "watchdog_restart") event = "watchdog_restart"
      else if (f[1] == "die" && !(f[2] in stopped)) { event = "exit"; code = clean(f[5]) }
      else continue
      key = clean(f[3]) FS (f[6] == "" ? "unknown" : clean(f[6])) FS event FS code
      count[key]++
      if (f[7] + 0 > last[key] + 0) last[key] = f[7]
    }
    for (key in count) {
      if (now - last[key] > keep) continue
      split(key, k, FS)
      print key FS count[key] FS last[key] > state_out
      labels = sprintf("name=\"%s\",revision=\"%s\",event=\"%s\",exit_code=\"%s\"", k[1], k[2], k[3], k[4])
      printf "aihub_container_events_total{%s} %d\n", labels, count[key]
      printf "aihub_container_last_event_timestamp_seconds{%s} %d\n", labels, last[key]
    }
    close(state_out)
    rows = split(ENVIRON["GAUGES"], g, "\n")
    for (i = 1; i <= rows; i++) {
      if (split(g[i], f, FS) != 3) continue
      printf "aihub_container_unhealthy{name=\"%s\",revision=\"%s\"} %d\n", clean(f[1]), (f[2] == "" ? "unknown" : clean(f[2])), f[3]
    }
  }
' "$STATE_DIR/events" <(printf '%s\n%s' "$events" "$synthetic_events") >"$METRICS_DIR/container-watchdog-containers.prom.tmp"; then
  log_line 'failed reason=metrics_render'
  rm -f -- "$METRICS_DIR/container-watchdog-containers.prom.tmp" "$STATE_DIR/events.next"
  record_job_result failure
  exit 1
fi
mv -f -- "$STATE_DIR/events.next" "$STATE_DIR/events"
if ((events_read)); then printf '%s\n' "$now" >"$STATE_DIR/events-until"; fi
printf '%s' "$extra_lines" >>"$METRICS_DIR/container-watchdog-containers.prom.tmp"
chmod 644 "$METRICS_DIR/container-watchdog-containers.prom.tmp"
mv -f -- "$METRICS_DIR/container-watchdog-containers.prom.tmp" "$METRICS_DIR/container-watchdog-containers.prom"

# Route checks stay after event, kernel, secret, and metric collection so a slow
# change cannot lose them. They stay before the heartbeat so their failure is
# recorded, even though a slow change delays that heartbeat.
if source "$APP_DIR/scripts/ops/blue-green/route-withdrawal.sh"; then watchdog_routes;
else log_line 'route_probe_failed reason=helper_unavailable'; status=1; fi

if [[ "$status" == 0 ]]; then
  record_job_result success
else
  record_job_result failure
fi
exit "$status"
