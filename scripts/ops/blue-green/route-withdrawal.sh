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

route_state_mismatch() {
  local state="$1" tier="$2" config="$3" flag=false live=false
  [[ ! -e "$state/route-withdrawn-$tier" || -e "$state/rate-maintenance-$tier" ]] || flag=true
  route_config_withdrawn "$config" && live=true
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

render_route_withdrawal() {
  local tier="$1" slot="$2" file="$3" rendered hsts gate=0
  if route_withdrawn "$tier" "$slot" && [[ ! -e "$STATE_DIR/rate-maintenance-$tier" ]]; then gate=1; fi
  rendered="$(mktemp)" || return 1
  hsts="$(awk '/^[[:space:]]*add_header[[:space:]]+Strict-Transport-Security[[:space:]]/ { sub(/^[[:space:]]+/, ""); print; exit }' "$file")"
  awk -v gate="$gate" -v hsts="$hsts" '
    /# aihub-route-withdrawn-begin/ { skipping=1; next }
    /# aihub-route-withdrawn-end/ { skipping=0; next }
    skipping { next }
    function withdrawal() {
      print "    # aihub-route-withdrawn-begin"
      print "    return 503;"
      print "    error_page 503 = @aihub_route_withdrawn;"
      print "    location @aihub_route_withdrawn {"
      print "        default_type application/json;"
      if (hsts != "") print "        " hsts
      print "        add_header Retry-After 120 always;"
      print "        add_header X-AIHUB-Route-Withdrawn true always;"
      print "        return 503 '\''{\"error\":{\"code\":\"AI_SERVICE_UNAVAILABLE\",\"message\":\"Runtime slot temporarily unavailable\",\"request_id\":\"$request_id\",\"retryable\":true,\"retry_after_ms\":120000}}'\'';"
      print "    }"
      print "    # aihub-route-withdrawn-end"
    }
    function server(    line_number, public_host, private_listener, redirect) {
      for (line_number = 1; line_number <= count; line_number++) {
        if (lines[line_number] ~ /server_name[[:space:]]+[^_[:space:]]/) public_host=1
        if (lines[line_number] ~ /listen[[:space:]]+(127\.|\[::1\])/) private_listener=1
        if (lines[line_number] ~ /return[[:space:]]+30[1278][[:space:]]/) redirect=1
      }
      for (line_number = 1; line_number <= count; line_number++) {
        print lines[line_number]
        if (gate && public_host && !private_listener && !redirect && lines[line_number] ~ /server_name /) withdrawal()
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
  local status=$?
  rm -f "$rendered"
  return "$status"
}

verify_route_withdrawal() {
  local host="$production_host" response path
  [[ "$1" != sandbox ]] || host="$sandbox_host"
  for path in /health /ready /metrics /v1/auth/session; do
    response="$(curl --silent --show-error --max-time 5 -i "https://$host$path")" || return 1
    [[ "$response" =~ ^HTTP/[0-9.]+\ 503 ]] &&
      grep -qi '^x-aihub-route-withdrawn: true' <<<"$response" &&
      grep -qi '^retry-after: 120' <<<"$response" &&
      grep -Fq '"code":"AI_SERVICE_UNAVAILABLE"' <<<"$response" &&
      grep -Fq '"retryable":true' <<<"$response" || return 1
  done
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
