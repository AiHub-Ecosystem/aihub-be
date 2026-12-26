# Sourced by the host deployment command. No side effects on source.
rate_counter_format() {
  local format
  format="$(sudo -n docker inspect --format '{{index .Config.Labels "io.aihub.rate-counter-format"}}' "$1")" || return 1
  case "$format" in
    '' | '<no value>' | 1) printf '1\n' ;;
    2) printf '2\n' ;;
    3) printf '3\n' ;;
    *) printf 'unknown rate-counter format; refusing transition\n' >&2; return 1 ;;
  esac
}

assert_rate_transition_allowed() {
  local tier="$1" outgoing="$2" incoming="$3"
  if [[ "$outgoing" == "$incoming" && ! -e "$STATE_DIR/rate-maintenance-$tier" ]]; then return 0; fi
  if [[ "${AIHUB_RATE_FORMAT_MAINTENANCE:-false}" == true ]]; then return 0; fi
  printf 'rate-counter format transition requires AIHUB_RATE_FORMAT_MAINTENANCE=true (%s: %s -> %s)\n' \
    "$tier" "$outgoing" "$incoming" >&2
  return 1
}

rate_transition_required() {
  local tier="$1" outgoing incoming
  outgoing="$(rate_counter_format "$2")" || return 1
  ensure_local_image "$3" || return 1
  incoming="$(rate_counter_format "$3")" || return 1
  assert_rate_transition_allowed "$tier" "$outgoing" "$incoming" || return 1
  if [[ "$outgoing" != "$incoming" || -e "$STATE_DIR/rate-maintenance-$tier" ]]; then
    printf 'true\n'
  else
    printf 'false\n'
  fi
}

render_rate_maintenance() {
  local tier="$1" file="$2" rendered hsts
  rendered="$(mktemp)" || return 1
  hsts="$(awk '/^[[:space:]]*add_header[[:space:]]+Strict-Transport-Security[[:space:]]/ { sub(/^[[:space:]]+/, ""); print; exit }' "$file")"
  awk \
    -v gate="$([[ -e "$STATE_DIR/rate-maintenance-$tier" ]] && printf 1 || printf 0)" \
    -v hsts="$hsts" '
    /# aihub-rate-maintenance-begin/ { skipping=1; next }
    /# aihub-rate-maintenance-end/ { skipping=0; next }
    skipping { next }
    { print }
    /server_name / && gate == 1 {
      print "    # aihub-rate-maintenance-begin"
      print "    if ($uri !~ \"^/(health|ready)$\") { return 503; }"
      print "    error_page 503 = @aihub_rate_maintenance;"
      print "    location @aihub_rate_maintenance {"
      print "        default_type application/json;"
      if (hsts != "") print "        " hsts
      print "        add_header Retry-After 120 always;"
      print "        add_header X-AIHUB-Rate-Maintenance true always;"
      print "        return 503 '\''{\"error\":{\"code\":\"AI_SERVICE_UNAVAILABLE\",\"message\":\"Planned maintenance\",\"request_id\":\"$request_id\",\"retryable\":true,\"retry_after_ms\":120000}}'\'';"
      print "    }"
      print "    # aihub-rate-maintenance-end"
    }
  ' "$file" >"$rendered" && cat "$rendered" >"$file"
  local status=$?
  rm -f -- "$rendered"
  return "$status"
}

verify_rate_maintenance() {
  local host="$production_host" path headers attempt=1 ok
  [[ "$1" != sandbox ]] || host="$sandbox_host"
  # A just-reloaded nginx can answer one request from an old worker before the
  # maintenance gate is visible. Retry within a bounded window instead of
  # failing a cutover on that race; a gate that never appears still fails.
  while (( attempt <= 5 )); do
    ok=true
    for path in /v1/auth/session /v1/ielts/writing/task1/grade; do
      headers="$(curl --silent --show-error --max-time 5 -D - -o /dev/null "https://$host$path")" || { ok=false; break; }
      [[ "$headers" =~ ^HTTP/[0-9.]+\ 503 ]] || { ok=false; break; }
      grep -qi '^x-aihub-rate-maintenance: true' <<<"$headers" || { ok=false; break; }
    done
    if [[ "$ok" == true && "$1" == sandbox ]]; then
      headers="$(curl_as_sandbox_key -D - -o /dev/null "https://$production_host/v1/auth/session")" || ok=false
      [[ "$headers" =~ ^HTTP/[0-9.]+\ 503 ]] &&
        grep -qi '^x-aihub-rate-maintenance: true' <<<"$headers" || ok=false
    fi
    [[ "$ok" == true ]] && return 0
    (( attempt >= 5 )) && break
    sleep 1
    (( attempt += 1 ))
  done
  return 1
}

rate_redis_time() {
  sudo -n docker exec "$1" node -e '
    const { loadRuntimeConnectionEnvironment } = require("./dist/modules/secrets/infrastructure/runtime-connection.environment.js");
    const Redis = require("ioredis");
    (async () => {
      loadRuntimeConnectionEnvironment({env: process.env});
      const redis = new Redis(process.env.REDIS_URL, {lazyConnect:true, connectTimeout:4000, commandTimeout:4000, maxRetriesPerRequest:0});
      redis.on("error", () => {});
      try {
        await redis.connect();
        const [s, us] = await redis.time();
        console.log(Number(s) * 1000 + Math.floor(Number(us) / 1000));
      } finally { redis.disconnect(); }
    })().catch(() => { console.error("Cannot verify Redis time"); process.exitCode=1; });
  '
}

wait_rate_counter_expiry() {
  local id="$1" started now previous
  started="$(rate_redis_time "$id")" || return 1
  [[ "$started" =~ ^[0-9]{13}$ ]] || return 1
  previous="$started"
  while true; do
    now="$(rate_redis_time "$id")" || return 1
    [[ "$now" =~ ^[0-9]{13}$ && "$now" -ge "$previous" ]] || return 1
    if ((now - started >= 120000)); then return 0; fi
    previous="$now"
    sleep 1
  done
}

rate_format_cutover() {
  local action="$1" tier="$2" old_slot="$3" new_slot="$4" old_sha="$5" image="$6" source="$7" expected_sha="${8:-}"
  local api_slot sandbox_slot service id expected_count format logging_override status
  local -a retained_compose
  format="$(rate_counter_format "$image")" || return 1
  api_slot="$(active_slot production "$API_CONFIG")" || return 1
  sandbox_slot=a
  [[ "$sandbox_routed" != true ]] || sandbox_slot="$(active_slot sandbox "$SANDBOX_CONFIG")" || return 1
  printf '%s\n' "$image" >"$STATE_DIR/rate-maintenance-$tier" || return 1
  write_pending "$tier" "$old_slot" "$old_sha" "$new_slot" "$image" || return 1
  apply_slots "$api_slot" "$sandbox_slot" || return 1
  verify_rate_maintenance "$tier" || return 1
  # stop waits for graceful HTTP/background drain; verify both slots are stopped.
  for service in "$(service_for_slot "$tier" a)" "$(service_for_slot "$tier" b)"; do
    "${compose[@]}" stop "$service" || return 1
    id="$(container_id "$service")"
    if [[ -n "$id" ]]; then
      status="$(sudo -n docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$id")" || return 1
      [[ "$status" == 'exited 0' || "$status" == 'created 0' ]] || return 1
    fi
  done
  service="$(service_for_slot "$tier" "$new_slot")"
  expected_count=2
  [[ "$sandbox_routed" == true ]] || expected_count=1
  # Retained legacy Compose inputs still need the current host log receiver.
  logging_override="$(mktemp "$STATE_DIR/rate-logging.XXXXXX.yml")" || return 1
  write_app_logging_override "$service" "$logging_override" || { rm -f -- "$logging_override"; return 1; }
  retained_compose=("${compose[@]}")
  compose+=( -f "$logging_override" )
  status=0
  start_candidate "$service" "$expected_count" false || status=$?
  compose=("${retained_compose[@]}")
  rm -f -- "$logging_override"
  [[ "$status" -eq 0 ]] || return 1
  id="$(container_id "$service")"
  if [[ -n "$expected_sha" ]]; then
    verify_container_release_identity "$id" "$expected_sha" "$image" >/dev/null || return 1
  else
    [[ "$(sudo -n docker inspect --format '{{.Config.Image}}' "$id")" == "$image" ]] || return 1
    [[ "$(container_revision "$id")" =~ ^[a-f0-9]{40}$ ]] || return 1
  fi
  [[ "$(rate_counter_format "$id")" == "$format" ]] || return 1
  wait_rate_counter_expiry "$id" || return 1
  verify_rate_maintenance "$tier" || return 1
  probe_container_dependencies "$id" true || return 1
  candidate_state_safe "$id" "$candidate_restart_baseline" || return 1
  app_containers_safe "" "$id" || return 1
  if [[ "$tier" == production ]]; then
    api_slot="$new_slot"
    nginx_override_production="$source"
  else
    sandbox_slot="$new_slot"
    nginx_override_sandbox="$source"
  fi
  # Verify the candidate through the maintained edge before the final reopening.
  apply_slots "$api_slot" "$sandbox_slot" || return 1
  probe_all rate-maintenance || return 1
  verify_rate_maintenance "$tier" || return 1
  app_containers_safe "" "$id" || return 1
  if [[ -n "$expected_sha" ]]; then
    [[ "$(container_id "$service")" == "$id" ]] || return 1
    verify_container_release_identity "$id" "$expected_sha" "$image" >/dev/null || return 1
  fi
  rm -- "$STATE_DIR/rate-maintenance-$tier" || return 1
  if ! apply_slots "$api_slot" "$sandbox_slot"; then
    printf '%s\n' "$image" >"$STATE_DIR/rate-maintenance-$tier"
    apply_slots "$api_slot" "$sandbox_slot" || true
    return 1
  fi
  if { [[ "$action" == deploy ]] && ! retain_release_inputs "$tier" "$(container_revision "$id")"; } ||
    ! record_release "$action" "$tier" "$old_slot" "$old_sha" "$new_slot" "$(container_revision "$id")" "$image" ||
    ! clear_pending; then
    printf '%s\n' "$image" >"$STATE_DIR/rate-maintenance-$tier"
    apply_slots "$api_slot" "$sandbox_slot" || true
    return 1
  fi
}
