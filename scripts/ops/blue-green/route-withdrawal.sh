acquire_deploy_lock() {
  [[ "$1" -ef /proc/self/fd/8 ]] || { exec 8>"$1" || return 2; }
  flock -E 75 -w "${2:-0}" 8
}

route_withdrawn() {
  [[ -f "$STATE_DIR/route-withdrawn-$1" ]] &&
    [[ "$(cat "$STATE_DIR/route-withdrawn-$1")" == "$2" ]]
}

route_config_withdrawn() {
  grep -Fq '# aihub-route-withdrawn-begin' "$1" 2>/dev/null
}

route_config_slot() {
  local tier="$1" config="$2" upstreams=() upstream port
  mapfile -t upstreams < <(sed -nE \
    -e 's#^[[:space:]]*proxy_pass http://(127\.0\.0\.1:[0-9]+)(/[^;[:space:]]*)?;.*#\1#p' \
    -e 's#^[[:space:]]*proxy_pass http://(unix:[^[:space:];:]+)(:/[^;[:space:]]*)?;.*#\1#p' \
    -e 's#^[[:space:]]*server[[:space:]]+(127\.0\.0\.1:[0-9]+);.*#\1#p' \
    -e 's#^[[:space:]]*server[[:space:]]+(unix:[^[:space:];]+);.*#\1#p' \
    "$config" | sort -u)
  [[ "${#upstreams[@]}" == 1 ]] || return 1
  upstream="${upstreams[0]}"
  case "$tier:$upstream" in
    production:unix:*/app.sock | sandbox:unix:*/app-sandbox.sock) printf a ;;
    production:unix:*/app-slot-b.sock | sandbox:unix:*/app-sandbox-slot-b.sock) printf b ;;
    *)
      port="${upstream##*:}"
      case "$tier:$port" in
        production:3023 | sandbox:3024) printf b ;;
        *) printf a ;;
      esac
      ;;
  esac
}

route_flag_stale() {
  local state="$1" tier="$2" config="$3" current
  [[ -e "$state/route-withdrawn-$tier" ]] || return 1
  current="$(route_config_slot "$tier" "$config")" || return 1
  [[ "$(cat "$state/route-withdrawn-$tier")" != "$current" ]]
}

# API_CONFIG is given for Sandbox, whose withdrawal also gates Sandbox keys on
# the Production hostname.
route_state_mismatch() {
  local state="$1" tier="$2" config="$3" api_config="${4:-}" flag=false live=false
  [[ ! -e "$state/route-withdrawn-$tier" || -e "$state/rate-maintenance-$tier" ]] || flag=true
  route_config_withdrawn "$config" && live=true
  [[ "$flag" == "$live" ]] || return 0
  [[ "$tier" == sandbox && -f "$api_config" ]] || return 1
  live=false
  [[ "$(sandbox_key_gate "$api_config")" != withdrawn ]] || live=true
  [[ "$flag" != "$live" ]]
}

cleanup_stale_route_snapshots() {
  local state="${1:-$STATE_DIR}" dir
  for dir in "$state"/route-change.*; do
    [[ -d "$dir" ]] || continue
    rm -rf -- "$dir" || return 1
  done
}

retain_route_snapshot() {
  local snapshot="$1" retained
  retained="$STATE_DIR/route-change-repair.${snapshot##*.}"
  mv -- "$snapshot" "$retained" && printf '%s\n' "$retained" || printf '%s\n' "$snapshot"
}

clear_route_state() {
  [[ -e "$STATE_DIR/route-withdrawn-$1" || -e "$STATE_DIR/route-probe-$1" ]] || return 0
  rm -f "$STATE_DIR/route-withdrawn-$1" "$STATE_DIR/route-probe-$1" && record_route_metrics
}

record_route_metrics() {
  local state="${1:-$STATE_DIR}"
  local production_config="${2:-${API_CONFIG:-/etc/nginx/conf.d/aihub-api.conf}}"
  local sandbox_config="${3:-${SANDBOX_CONFIG:-/etc/nginx/conf.d/sandbox.conf}}"
  local tier config withdrawn metrics="${AIHUB_HOST_JOB_METRICS_DIR:-$HOME/.aihub-host-job-metrics}"
  mkdir -p "$metrics" && chmod 755 "$metrics" || return 1
  {
    for tier in production sandbox; do
      config="$production_config"
      [[ "$tier" != sandbox ]] || config="$sandbox_config"
      withdrawn=0
      [[ ! -e "$state/route-withdrawn-$tier" ]] || withdrawn=1
      route_config_withdrawn "$config" && withdrawn=1
      printf 'aihub_route_withdrawn{tier="%s"} %s\n' "$tier" "$withdrawn"
    done
  } >"$metrics/route-withdrawal.prom.tmp" && chmod 644 "$metrics/route-withdrawal.prom.tmp" &&
    mv -f "$metrics/route-withdrawal.prom.tmp" "$metrics/route-withdrawal.prom"
}

probe_slot_health() {
  local tier="$1" config="$2" service id upstreams=() code status
  mapfile -t upstreams < <(sed -nE \
    -e 's#^[[:space:]]*proxy_pass http://(127\.0\.0\.1:[0-9]+)(/[^;[:space:]]*)?;.*#\1#p' \
    -e 's#^[[:space:]]*proxy_pass http://(unix:[^[:space:];:]+)(:/[^;[:space:]]*)?;.*#\1#p' \
    -e 's#^[[:space:]]*server[[:space:]]+(127\.0\.0\.1:[0-9]+);.*#\1#p' \
    -e 's#^[[:space:]]*server[[:space:]]+(unix:[^[:space:];]+);.*#\1#p' \
    "$config" | sort -u)
  if [[ "${#upstreams[@]}" != 1 ]]; then
    printf 'unknown\n'
    return 2
  fi
  if [[ "${upstreams[0]}" != unix:* ]]; then
    code="$(curl --silent --show-error --max-time 5 -o /dev/null -w '%{http_code}' "http://${upstreams[0]}/health" 2>/dev/null)"
    status=$?
    if ((status == 126 || status == 127)); then
      printf 'unknown\n'
      return 2
    fi
    if ((status == 0)) && [[ "$code" =~ ^2[0-9][0-9]$ ]]; then
      printf 'success\n'
      return 0
    fi
    printf 'failed\n'
    return 1
  fi
  service="${upstreams[0]##*/}"
  service="${service%.sock}"
  case "$tier:$service" in
    production:app | production:app-slot-b | sandbox:app-sandbox | sandbox:app-sandbox-slot-b) ;;
    *)
      printf 'unknown\n'
      return 2
      ;;
  esac
  id="$(timeout --signal=TERM --kill-after=1s 5s sudo -n docker ps --filter "label=com.docker.compose.project=${AIHUB_COMPOSE_PROJECT:-aihub-production}" \
    --filter "label=com.docker.compose.service=$service" --filter status=running --format '{{.ID}}')" || {
    printf 'unknown\n'
    return 2
  }
  if [[ "$id" == *$'\n'* ]]; then printf 'unknown\n'; return 2; fi
  if [[ -z "$id" ]]; then
    printf 'failed\n'
    return 1
  fi
  code="$(timeout --signal=TERM --kill-after=1s 8s sudo -n docker exec "$id" node -e '
    const http = require("node:http");
    const finish = outcome => { console.log(outcome); process.exit(0); };
    const request = http.get({socketPath: process.argv[1], path: "/health"}, response => {
      finish(response.statusCode >= 200 && response.statusCode < 300 ? "success" : "failed");
    });
    request.on("error", () => finish("failed"));
    setTimeout(() => finish("failed"), 5000);
  ' "/run/aihub-sock/$service.sock" 2>/dev/null)" || { printf 'unknown\n'; return 2; }
  case "$code" in
    success)
      printf 'success\n'
      return 0
      ;;
    failed)
      printf 'failed\n'
      return 1
      ;;
    *)
      printf 'unknown\n'
      return 2
      ;;
  esac
}

# Replaces the managed block NAME in every public HTTPS server of FILE with
# BLOCK, or only removes it when BLOCK is empty. Private listeners and the
# HTTP redirect are left alone.
render_public_server_block() {
  local file="$1" name="$2" block="$3" rendered status
  rendered="$(mktemp)" || return 1
  MANAGED_BLOCK="$block" awk -v begin="# $name-begin" -v end="# $name-end" '
    index($0, begin) { skipping=1; next }
    index($0, end) { skipping=0; next }
    skipping { next }
    function server(    line_number, public_host, private_listener, redirect) {
      for (line_number = 1; line_number <= count; line_number++) {
        if (lines[line_number] ~ /server_name[[:space:]]+[^_[:space:]]/) public_host=1
        if (lines[line_number] ~ /listen[[:space:]]+(127\.|\[::1\])/) private_listener=1
        if (lines[line_number] ~ /return[[:space:]]+30[1278][[:space:]]/) redirect=1
      }
      for (line_number = 1; line_number <= count; line_number++) {
        print lines[line_number]
        if (ENVIRON["MANAGED_BLOCK"] != "" && public_host && !private_listener && !redirect &&
          lines[line_number] ~ /server_name /) print ENVIRON["MANAGED_BLOCK"]
      }
      delete lines
      count=0
    }
    /^[[:space:]]*server[[:space:]]*\{/ { collecting=1 }
    collecting {
      lines[++count]=$0
      braces=$0
      depth+=gsub(/\{/, "{", braces)-gsub(/\}/, "}", braces)
      if (depth == 0) { server(); collecting=0 }
      next
    }
    { print }
  ' "$file" >"$rendered" && cat "$rendered" >"$file"
  status=$?
  rm -f "$rendered"
  return "$status"
}

# The server's own HSTS directive, repeated in a managed location because a
# location's add_header stops nginx inheriting the server's.
server_hsts() {
  awk '/^[[:space:]]*add_header[[:space:]]+Strict-Transport-Security[[:space:]]/ { sub(/^[[:space:]]+/, ""); print "        " $0; exit }' "$1"
}

# The managed named location NAME answering a retryable 503.
unavailable_location() {
  local name="$1" hsts="$2" header="$3" retry_after="$4" message="$5"
  printf '%s\n' "    location $name {" '        default_type application/json;'
  [[ -z "$hsts" ]] || printf '%s\n' "$hsts"
  printf '%s\n' \
    "        add_header Retry-After $retry_after always;" \
    "        add_header $header always;" \
    "        return 503 '{\"error\":{\"code\":\"AI_SERVICE_UNAVAILABLE\",\"message\":\"$message\",\"request_id\":\"\$request_id\",\"retryable\":true,\"retry_after_ms\":${retry_after}000}}';" \
    '    }'
}

render_route_withdrawal() {
  local tier="$1" slot="$2" file="$3" block=
  if route_withdrawn "$tier" "$slot" && [[ ! -e "$STATE_DIR/rate-maintenance-$tier" ]]; then
    block="$(
      printf '%s\n' \
        '    # aihub-route-withdrawn-begin' \
        '    return 503;' \
        '    error_page 503 = @aihub_route_withdrawn;'
      unavailable_location @aihub_route_withdrawn "$(server_hsts "$file")" \
        'X-AIHUB-Route-Withdrawn true' 120 'Runtime slot temporarily unavailable'
      printf '    # aihub-route-withdrawn-end\n'
    )"
  fi
  render_public_server_block "$file" aihub-route-withdrawn "$block"
}

# What the edge matches and its probe sends; key issuance owns the prefix.
SANDBOX_KEY_PREFIX=aihub_sandbox_

# The Sandbox gate the Production policy FILE carries for Sandbox-key requests:
# withdrawn, maintenance, practice, or nothing.
sandbox_key_gate() {
  sed -nE '/^[[:space:]]*# aihub-sandbox-key-gate-begin [a-z]+$/{s/.* //p;q;}' "$1" 2>/dev/null
}

# A Sandbox key may arrive on the Production hostname (ADR-0277), so whatever
# gates the rendered Sandbox policy also gates those requests there. The gate is
# read from that policy, so the two hostnames cannot disagree. Without a Sandbox
# policy, or without a gate in it, the Production policy carries no block.
#
# Render it after the Production tier's own gates: it goes first in the server,
# so a Sandbox-key request always gets the Sandbox answer. Status 460 is internal
# and keeps this gate apart from Production's own error_page 503.
render_sandbox_key_gates() {
  local file="$1" sandbox_policy="${2:-}" gate= pattern header retry_after=120 message block=
  if [[ -n "$sandbox_policy" ]]; then
    if route_config_withdrawn "$sandbox_policy"; then
      gate=withdrawn
      pattern='^sandbox:'
      header='X-AIHUB-Route-Withdrawn true'
      message='Runtime slot temporarily unavailable'
    elif grep -Fq '# aihub-rate-maintenance-begin' "$sandbox_policy"; then
      gate=maintenance
      pattern='^sandbox:(?!/(health|ready)$)'
      header='X-AIHUB-Rate-Maintenance true'
      message='Planned maintenance'
    elif grep -Fq 'X-AIHUB-Edge-Block writing-practice-session' "$sandbox_policy"; then
      gate=practice
      pattern='^sandbox:/v2/ielts/writing/practice-sessions/'
      header='X-AIHUB-Edge-Block writing-practice-session'
      retry_after=300
      message='Writing practice sessions are temporarily unavailable.'
    fi
  fi
  if [[ -n "$gate" ]]; then
    block="$(
      printf '%s\n' \
        "    # aihub-sandbox-key-gate-begin $gate" \
        '    set $aihub_sandbox_key_request "";' \
        "    if (\$http_x_api_key ~ \"^$SANDBOX_KEY_PREFIX\") { set \$aihub_sandbox_key_request \"sandbox:\$uri\"; }" \
        "    if (\$aihub_sandbox_key_request ~ \"$pattern\") { return 460; }" \
        '    error_page 460 = @aihub_sandbox_key_gate;'
      unavailable_location @aihub_sandbox_key_gate "$(server_hsts "$file")" \
        "$header" "$retry_after" "$message"
      printf '    # aihub-sandbox-key-gate-end\n'
    )"
  fi
  render_public_server_block "$file" aihub-sandbox-key-gate "$block"
}

# Sends Sandbox keys on the Production hostname to Sandbox (ADR-0277), but only
# while SANDBOX_POLICY defines the upstream they need. Otherwise the line goes
# and those keys reach Production, which refuses them. A retained policy older
# than the routing has no map to fill and stays as it was.
render_sandbox_key_route() {
  local file="$1" sandbox_policy="${2:-}" line="    ~^$SANDBOX_KEY_PREFIX sandbox;" routed=false
  [[ -z "$sandbox_policy" ]] || ! grep -Eq '^upstream aihub_sandbox_app \{' "$sandbox_policy" || routed=true
  sed -i -e "/^[[:space:]]*~^$SANDBOX_KEY_PREFIX sandbox;\$/d" "$file" || return 1
  [[ "$routed" == true ]] || return 0
  sed -i -e "/^map \$http_x_api_key \$aihub_api_tier {\$/a\\$line" "$file"
}

# Requests URL on the Production hostname as a Sandbox key would. The value is
# not a key: it only carries the prefix the edge matches.
curl_as_sandbox_key() {
  curl --silent --show-error --max-time 5 -H "X-API-Key: ${SANDBOX_KEY_PREFIX}edge-gate-probe" "$@"
}

response_withdrawn() {
  [[ "$1" =~ ^HTTP/[0-9.]+\ 503 ]] &&
    grep -qi '^x-aihub-route-withdrawn: true' <<<"$1" &&
    grep -qi '^retry-after: 120' <<<"$1" &&
    grep -Fq '"code":"AI_SERVICE_UNAVAILABLE"' <<<"$1" &&
    grep -Fq '"retryable":true' <<<"$1"
}

verify_route_withdrawal() {
  local host="$production_host" response path
  [[ "$1" != sandbox ]] || host="$sandbox_host"
  for path in /health /ready /metrics /v1/auth/session; do
    response="$(curl --silent --show-error --max-time 5 -i "https://$host$path")" || return 1
    response_withdrawn "$response" || return 1
  done
  [[ "$1" == sandbox ]] || return 0
  # One path is enough: the gate matches every path, and each extra request
  # spends the 150-second route-command deadline three times over.
  response="$(curl_as_sandbox_key -i "https://$production_host/health")" || return 1
  response_withdrawn "$response"
}

route_command() {
  timeout --signal=TERM --kill-after=5s 150s env APP_DIR="$APP_DIR" \
    bash "$APP_DIR/scripts/ops/blue-green/blue-green-host.sh" "$1" "$2"
}

verify_route_change() {
  local action="$1" tier="$2" host="$3" attempt
  for attempt in 1 2 3; do
    if [[ -e "$STATE_DIR/rate-maintenance-$tier" ]]; then
      verify_rate_maintenance "$tier" && return 0
    elif [[ "$action" == withdraw ]]; then
      verify_route_withdrawal "$tier" && return 0
    else
      probe_host "$tier" "$host" route-restore && return 0
    fi
    [[ "$attempt" == 3 ]] || sleep 1
  done
  return 1
}

route_change() {
  local action="$1" tier="$2" api_slot sandbox_slot=a slot prior=false snapshot failed=0 host="$production_host"
  [[ "$tier" == production || "$tier" == sandbox ]] || {
    printf '%s tier must be production or sandbox\n' "$action" >&2
    return 2
  }
  [[ ! -s "$PENDING_FILE" ]] || { printf 'a rollout is pending; refusing route change\n' >&2; return 1; }
  load_sandbox_route_state || return 1
  [[ "$tier" != sandbox || "$sandbox_routed" == true ]] || return 1
  api_slot="$(active_slot production "$API_CONFIG")" || return 1
  [[ "$sandbox_routed" != true ]] || sandbox_slot="$(active_slot sandbox "$SANDBOX_CONFIG")" || return 1
  slot="$api_slot"
  [[ "$tier" != sandbox ]] || { slot="$sandbox_slot"; host="$sandbox_host"; }
  cleanup_stale_route_snapshots || return 1
  [[ "$action" == reconcile ]] || rm -f "$STATE_DIR/route-probe-$tier" || return 1
  snapshot="$(mktemp -d "$STATE_DIR/route-change.XXXXXX")" || return 1
  trap 'record_route_metrics || true; rm -rf -- "$snapshot"; exit 143' TERM INT HUP
  cp "$API_CONFIG" "$snapshot/production.conf" || { trap - TERM INT HUP; rm -rf "$snapshot"; return 1; }
  if [[ "$sandbox_routed" == true ]]; then
    cp "$SANDBOX_CONFIG" "$snapshot/sandbox.conf" || { trap - TERM INT HUP; rm -rf "$snapshot"; return 1; }
  fi
  if [[ -e "$STATE_DIR/route-withdrawn-$tier" ]]; then
    cp "$STATE_DIR/route-withdrawn-$tier" "$snapshot/flag" || { trap - TERM INT HUP; rm -rf "$snapshot"; return 1; }
    prior=true
  fi
  if [[ "$action" == withdraw ]]; then
    { printf '%s\n' "$slot" >"$snapshot/next-flag" && mv -f "$snapshot/next-flag" "$STATE_DIR/route-withdrawn-$tier"; } || failed=1
  elif [[ "$action" == restore ]]; then
    rm -f "$STATE_DIR/route-withdrawn-$tier" || failed=1
  fi
  record_route_metrics || failed=1
  if ((failed == 0)); then apply_slots "$api_slot" "$sandbox_slot" "$sandbox_routed" true || failed=1; fi
  if ((failed == 0)) && [[ "$action" != reconcile ]]; then verify_route_change "$action" "$tier" "$host" || failed=1; fi
  if ((failed)); then
    if { [[ "$prior" == true ]] && ! { cp "$snapshot/flag" "$snapshot/next-flag" && mv -f "$snapshot/next-flag" "$STATE_DIR/route-withdrawn-$tier"; }; } ||
      { [[ "$prior" == false ]] && ! rm -f "$STATE_DIR/route-withdrawn-$tier"; }; then
      trap - TERM INT HUP
      printf 'prior flag could not be restored; operator repair required; snapshot=%s\n' \
        "$(retain_route_snapshot "$snapshot")" >&2
      record_route_metrics || true
      return 1
    fi
    nginx_override_production="$snapshot/production.conf"
    [[ "$sandbox_routed" != true ]] || nginx_override_sandbox="$snapshot/sandbox.conf"
    if ! apply_slots "$api_slot" "$sandbox_slot" "$sandbox_routed" true; then
      trap - TERM INT HUP
      printf 'prior routing could not be restored; operator repair required; snapshot=%s\n' \
        "$(retain_route_snapshot "$snapshot")" >&2
      record_route_metrics || true
      return 1
    fi
  fi
  trap - TERM INT HUP
  rm -rf "$snapshot"
  record_route_metrics || return 1
  return "$failed"
}
