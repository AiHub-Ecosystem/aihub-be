#!/usr/bin/env bash
# Read-only report of what is deployed on the production host: for each AIHUB
# container, the commit it runs, dependency readiness, restarts, and error-like
# log lines since it started. Changes nothing.
#
# Nothing is installed on the host; the script travels over stdin:
#
#   ssh <user>@<host> 'bash -s -- <expected-commit-sha>' < ops/status.sh
#
# The expected commit is optional. With it, a container on any other commit is a
# failure, which is how "is the latest code live?" gets a yes or no.
#
# Needs `sudo -n docker`, the same access the deploy uses. Exit status is 1 when
# a container is missing, not running, not healthy, failing its /health or
# /ready probe, or on a commit other than the expected one.

set -u

expected="${1:-}"
api_config=/etc/nginx/conf.d/aihub-api.conf
sandbox_config=/etc/nginx/conf.d/sandbox.conf
docker=(sudo -n docker)
repository_url=https://github.com/AiHub-Ecosystem/aihub-be
app_log_dir="${AIHUB_APP_LOG_DIR:-/var/log}"
app_rsyslog_config="${AIHUB_RSYSLOG_CONFIG_PATH:-/etc/rsyslog.d/30-aihub-app-logs.conf}"
status=0

# nginx reaches a slot through its published port or, once the apps listen on a
# Unix socket, through the socket file named after its Compose service.
# Only what proxy_pass references counts: a name resolves to the `server` lines
# of that upstream block, and a variable to its map's `default`, because the
# other map branches belong to another tier's config. Every reference must agree
# on one loopback or socket address; anything else is refused, never guessed.
# A per-slot scrape upstream (#2313), whose server line carries the
# `# aihub-slot-scrape` marker, names a slot whether or not it serves traffic,
# so its references never count.
active_upstream() {
  awk '
    $1 == "server" && /# aihub-slot-scrape [ab][[:space:]]*$/ { scrape[name] = 1; next }
    { sub(/^[[:space:]]*#.*/, ""); value = $2; sub(/;.*/, "", value) }
    $1 == "upstream" { block = "upstream"; name = $2; next }
    $1 == "map" { block = "map"; name = $3; next }
    $1 == "}" { block = ""; next }
    $1 == "server" && block == "upstream" { servers[name] = servers[name] " " value }
    $1 == "default" && block == "map" { defaults[name] = value }
    $1 == "proxy_pass" { references[value] = 1 }
    END {
      for (reference in references) {
        target = reference
        sub(/^http:\/\//, "", target)
        # Drop the optional URI; a socket path ends at the next colon.
        if (match(target, /^unix:[^:]+/)) target = substr(target, 1, RLENGTH)
        else sub(/\/.*/, "", target)
        if (target ~ /^\$/) target = defaults[target]
        if (target in scrape) continue
        if (target in servers) {
          total = split(servers[target], members, " ")
          for (i = 1; i <= total; i++) found[members[i]] = 1
        } else found[target] = 1
      }
      for (address in found) { count++; selected = address }
      if (count != 1 || selected !~ /^(127\.0\.0\.1:[0-9]+|unix:[^:]+)$/) exit 1
      print selected
    }
  ' "$1"
}

container_for_upstream() {
  local tier="$1" upstream="$2" service id selected= matches=0 match
  local -a ids=()
  case "$upstream" in
    unix:*)
      service="${upstream##*/}"
      match="label=com.docker.compose.service=${service%.sock}"
      ;;
    *) match="publish=${upstream##*:}" ;;
  esac
  mapfile -t ids < <("${docker[@]}" ps --all --quiet --filter "$match" \
    --filter "label=org.opencontainers.image.source=$repository_url")
  for id in "${ids[@]}"; do
    service="$("${docker[@]}" inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$id" \
      </dev/null 2>/dev/null)" || continue
    case "$tier:$service" in
      production:app | production:app-slot-b | sandbox:app-sandbox | sandbox:app-sandbox-slot-b) ;;
      *) continue ;;
    esac
    selected="$id"
    matches=$((matches + 1))
  done
  [ "$matches" -eq 1 ] || return 1
  printf '%s\n' "$selected"
}

# One definition of "this log line is an error", used by both log branches.
# A line that carries a `level` field is judged by that field alone: plenty of
# healthy lines name an exception without being one, because HttpExceptionFilter
# logs every 4xx rejection as `warn`. Only a line with no level at all falls
# back to the word heuristic.
error_rule_awk='
  function is_error_line(text,   lower, level) {
    lower = tolower(text)
    if (match(text, /"level"[[:space:]]*:[[:space:]]*"[^"]*"/)) {
      level = substr(text, RSTART, RLENGTH)
      sub(/^.*:[[:space:]]*"/, "", level)
      sub(/".*$/, "", level)
      return tolower(level) ~ /^(error|fatal)$/
    }
    return lower ~ /(^|[^[:alnum:]_])(error|fatal)([^[:alnum:]_]|$)/ ||
      lower ~ /unhandled|exception/
  }
'

app_error_count_since() {
  local tier="$1" started="$2" started_seconds started_nanos started_microseconds started_ms started_us started_ns file
  local timestamped_format_after_start=false config_updated config_updated_ns
  local -a app_log_files=()
  started_seconds="$(date -u -d "$started" +%s 2>/dev/null)" || return 1
  started_nanos="$(date -u -d "$started" +%N 2>/dev/null)" || return 1
  [[ "$started_seconds" =~ ^[0-9]+$ && "$started_nanos" =~ ^[0-9]{9}$ ]] || return 1
  started_microseconds=$((10#$started_nanos / 1000))
  started_ms=$((started_seconds * 1000 + (10#$started_nanos + 999999) / 1000000))
  started_us=$((started_seconds * 1000000 + started_microseconds))
  started_ns=$((started_seconds * 1000000000 + 10#$started_nanos))
  if [[ -f "$app_rsyslog_config" && ! -L "$app_rsyslog_config" ]] &&
    grep -Fq 'template(name="AIHUBAppTimestamped" type="list")' "$app_rsyslog_config" &&
    grep -Fq 'constant(value="AIHUBSYSLOG:")' "$app_rsyslog_config" &&
    grep -Fq 'property(name="timegenerated" dateFormat="unixtimestamp")' "$app_rsyslog_config" &&
    grep -Fq 'property(name="timegenerated" dateFormat="subseconds")' "$app_rsyslog_config" &&
    [[ "$(grep -Fc 'template="AIHUBAppTimestamped"' "$app_rsyslog_config")" == 2 ]] &&
    config_updated="$(stat -c %y "$app_rsyslog_config" 2>/dev/null)" &&
    config_updated_ns="$(date -u -d "$config_updated" +%s%N 2>/dev/null)" &&
    [[ "$config_updated_ns" =~ ^[0-9]{19}$ ]] &&
    (( started_ns > config_updated_ns )); then
    timestamped_format_after_start=true
  fi

  shopt -s nullglob
  app_log_files=("$app_log_dir/aihub-app-$tier.log" "$app_log_dir/aihub-app-$tier.log".*)
  shopt -u nullglob
  ((${#app_log_files[@]} > 0)) || return 1
  for file in "${app_log_files[@]}"; do
    [[ -f "$file" && ! -L "$file" ]] || return 1
  done

  zcat -f -- "${app_log_files[@]}" 2>/dev/null | awk \
    -v since="$started_ms" \
    -v since_seconds="$started_seconds" \
    -v since_us="$started_us" \
    -v timestamped_format_after_start="$timestamped_format_after_start" \
    "$error_rule_awk"'
    {
      message = $0
      syslog_time = ""
      syslog_precision = ""
      syslog_seconds = ""
      syslog_microseconds = ""
      if (index(message, "AIHUBSYSLOG:") == 1) {
        if (match(message, /^AIHUBSYSLOG:[0-9]+\.[0-9]+\|/)) {
          syslog_time = substr(message, 13, RLENGTH - 13)
          separator = index(syslog_time, ".")
          syslog_seconds = substr(syslog_time, 1, separator - 1)
          syslog_microseconds = substr(syslog_time, separator + 1)
          syslog_precision = "microseconds"
          sub(/^AIHUBSYSLOG:[0-9]+\.[0-9]+\|/, "", message)
          if (length(syslog_microseconds) != 6) {
            if (is_error_line(message)) incomplete = 1
            next
          }
        } else if (match(message, /^AIHUBSYSLOG:[0-9]+\|/)) {
          syslog_seconds = substr(message, 13, RLENGTH - 13)
          syslog_precision = "seconds"
          sub(/^AIHUBSYSLOG:[0-9]+\|/, "", message)
        } else {
          if (is_error_line(message)) incomplete = 1
          next
        }
      }
      is_error = is_error_line(message)
      if (!match(message, /"time"[[:space:]]*:[[:space:]]*[0-9]+/)) {
        if (syslog_precision == "microseconds") {
          timestamp = syslog_seconds * 1000 + int(syslog_microseconds / 1000)
          if (!have_time || timestamp < oldest) oldest = timestamp
          have_time = 1
          timestamp_us = syslog_seconds * 1000000 + syslog_microseconds
          if (timestamp_us == since_us && is_error) incomplete = 1
          if (timestamp_us > since_us && is_error) errors++
        } else if (syslog_precision == "seconds") {
          timestamp = syslog_seconds * 1000
          if (!have_time || timestamp < oldest) oldest = timestamp
          have_time = 1
          if (syslog_seconds == since_seconds && is_error) incomplete = 1
          if (syslog_seconds > since_seconds && is_error) errors++
        } else if (is_error && timestamped_format_after_start != "true") {
          incomplete = 1
        }
        next
      }
      timestamp = substr(message, RSTART, RLENGTH)
      sub(/^.*:[[:space:]]*/, "", timestamp)
      timestamp += 0
      if (!have_time || timestamp < oldest) oldest = timestamp
      have_time = 1
      if (timestamp >= since && is_error) errors++
    }
    END {
      # Bounded rotation cannot prove completeness when its oldest line is newer than container start.
      if (incomplete || !have_time || oldest > since) exit 1
      print errors + 0
    }
  '
}

for label in production sandbox; do
  config="$api_config"
  if [ "$label" = sandbox ]; then
    config="$sandbox_config"
    if [ ! -f "$config" ]; then
      printf '%-10s SKIP disabled\n' "$label"
      continue
    fi
  fi
  if ! upstream="$(active_upstream "$config")"; then
    printf '%-10s FAIL cannot read a single active nginx upstream\n' "$label"
    status=1
    continue
  fi
  if ! container="$(container_for_upstream "$label" "$upstream")"; then
    printf '%-10s FAIL no unique AIHUB container for nginx upstream=%s\n' "$label" "$upstream"
    status=1
    continue
  fi

  info=$("${docker[@]}" inspect "$container" --format \
    '{{index .Config.Labels "org.opencontainers.image.revision"}} {{.State.Status}} {{.State.Health.Status}} {{.RestartCount}} {{.State.StartedAt}}' \
    </dev/null 2>/dev/null) || {
    printf '%-10s MISSING container for upstream=%s\n' "$label" "$upstream"
    status=1
    continue
  }
  read -r revision state health restarts started <<<"$info"

  log_driver=$("${docker[@]}" inspect "$container" --format '{{.HostConfig.LogConfig.Type}}' \
    </dev/null 2>/dev/null) || log_driver=unavailable
  if [[ "$log_driver" == json-file ]]; then
    # Lines since this container started, so an old crash does not count.
    errors=$("${docker[@]}" logs --since "$started" "$container" </dev/null 2>&1 \
      | awk "$error_rule_awk"'{ if (is_error_line($0)) count++ } END { print count + 0 }')
  elif [[ "$log_driver" == syslog ]]; then
    if errors="$(app_error_count_since "$label" "$started")"; then
      :
    else
      errors=unavailable
    fi
  else
    errors=unavailable
  fi

  health_probe=$("${docker[@]}" exec "$container" node -e \
    "fetch('http://127.0.0.1:3000/health').then(r=>console.log(r.status)).catch(()=>console.log('ERR'))" \
    </dev/null 2>&1 | tail -n 1)
  readiness_result=$("${docker[@]}" exec "$container" node -e '
    const unavailable = (status = "ERR") =>
      console.log(`${status}|unavailable|fail`);

    fetch("http://127.0.0.1:3000/ready", {
      signal: AbortSignal.timeout(2_000),
    }).then(async (response) => {
      let body;
      try {
        body = await response.json();
      } catch {
        unavailable(response.status);
        return;
      }

      const isRecord = typeof body === "object" && body !== null && !Array.isArray(body);
      const dependencies = isRecord ? body.dependencies : null;
      const entries =
        typeof dependencies === "object" && dependencies !== null && !Array.isArray(dependencies)
          ? Object.entries(dependencies)
          : [];
      const valid =
        isRecord &&
        ["ok", "error"].includes(body.status) &&
        entries.length > 0 &&
        // HealthModule always registers these; control-plane probes can be deduplicated by URL.
        ["runtime-postgres", "redis"].every((required) =>
          entries.some(([name]) => name === required)
        ) &&
        entries.every(([name, state]) =>
          /^[a-z0-9][a-z0-9-]{0,63}$/.test(name) && ["up", "down"].includes(state)
        );
      if (!valid) {
        unavailable(response.status);
        return;
      }

      const states = entries.map(([name, state]) => `${name}=${state}`).join(",");
      const healthy =
        response.status === 200 &&
        body.status === "ok" &&
        entries.every(([, state]) => state === "up");
      console.log(`${response.status}|${states}|${healthy ? "ok" : "fail"}`);
    }).catch(() => unavailable());
  ' </dev/null 2>&1 | tail -n 1)
  IFS='|' read -r readiness_probe readiness_dependencies readiness_verdict <<<"$readiness_result"
  if [[ ! "$readiness_probe" =~ ^(ERR|[0-9]{3})$ ||
    ! "$readiness_verdict" =~ ^(ok|fail)$ ||
    ( "$readiness_dependencies" != unavailable &&
      ! "$readiness_dependencies" =~ ^[a-z0-9-]+=(up|down)(,[a-z0-9-]+=(up|down))*$ ) ]]; then
    readiness_probe=ERR
    readiness_dependencies=unavailable
    readiness_verdict=fail
  fi

  verdict=ok
  [ "$state" = running ] || verdict=FAIL
  [ "$health" = healthy ] || verdict=FAIL
  [ "$health_probe" = 200 ] || verdict=FAIL
  [ "$readiness_probe" = 200 ] || verdict=FAIL
  [ "$readiness_verdict" = ok ] || verdict=FAIL
  wanted=
  if [ -n "$expected" ] && [ "${revision#"$expected"}" = "$revision" ]; then
    verdict=FAIL
    wanted=" expected=${expected:0:7}"
  fi
  [ "$verdict" = ok ] || status=1

  printf '%-10s %-4s revision=%s state=%s health=%s health_probe=%s readiness_probe=%s readiness_dependencies=%s restarts=%s errors=%s since=%s%s\n' \
    "$label" "$verdict" "${revision:0:7}" "$state" "$health" "$health_probe" "$readiness_probe" "$readiness_dependencies" "$restarts" "$errors" "$started" "$wanted"
done

exit "$status"
