#!/usr/bin/env bash
# #2313: a deployment slot keeps its own counter history through blue-green
# cutover, drain and rollback. Two real AIHUB metric producers run on the two
# Production slot ports behind the nginx policy that the blue-green deploy
# renders, and the private listener is scraped exactly as Prometheus scrapes
# it. The observed samples then drive the unchanged alert rules in promtool.
#
# Needs nginx, bun, curl and promtool; without promtool it runs the pinned
# Prometheus image through Docker, as check-monitoring-config.cjs does.
set -Eeuo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
cd "$repository_root"
test_root="$(mktemp -d)"
producer_pids=()
nginx_started=false

cleanup() {
  local pid
  if [[ "$nginx_started" == true ]]; then
    nginx -p "$test_root/" -c "$test_root/nginx.conf" -s stop 2>/dev/null || true
  fi
  for pid in "${producer_pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  rm -rf -- "$test_root"
}
trap cleanup EXIT

source test/ops/blue-green/blue-green-spec-helpers.sh

for function_name in slot_for_port slot_for_socket active_slot render_config \
  port_for_slot service_for_slot slot_target retarget_config slot_scrape_target \
  render_slot_scrape_targets; do
  definition="$(extract "$function_name" scripts/ops/blue-green/blue-green-host.sh)"
  [[ -n "$definition" ]] || fail "$function_name is missing from blue-green-host.sh"
  eval "$definition"
done

production_slot_a_port=3021
sandbox_slot_a_port=3022
socket_dir=
slot_listens_on_socket() { return 1; }
container_id() { :; }

listener=127.0.0.1:18182
declare -A producer_by_slot=()
declare -A port_by_slot=([a]=3021 [b]=3023)

# --- the rendered policy under a local nginx --------------------------------
# The same substitutions as ops/nginx/check-gzip.sh: TLS-only lines go, the
# public listeners move to high local ports, and the private scrape listener
# moves to $listener. Upstreams and locations stay exactly as rendered.
install_policy() {
  sed \
    -e '/ssl_certificate/d' \
    -e '/include \/etc\/letsencrypt\/options-ssl-nginx.conf/d' \
    -e '/ssl_dhparam/d' \
    -e "s#/var/log/aihub-access.log#$test_root/aihub-access.log#g" \
    -e 's/listen 443 ssl;/listen 127.0.0.1:18180;/' \
    -e 's/listen 80;/listen 127.0.0.1:18181;/' \
    -e "s/listen 127.0.0.1:19103;/listen ${listener};/" \
    "$1" >"$test_root/policy.conf"
  if [[ "$nginx_started" == true ]]; then
    nginx -p "$test_root/" -c "$test_root/nginx.conf" -s reload
    sleep 1
  else
    nginx -t -q -p "$test_root/" -c "$test_root/nginx.conf"
    nginx -p "$test_root/" -c "$test_root/nginx.conf"
    nginx_started=true
  fi
}

cat >"$test_root/nginx.conf" <<EOF
pid $test_root/nginx.pid;
error_log stderr;
events { worker_connections 64; }
http {
  access_log off;
  include $repository_root/ops/nginx/00-aihub-log-format.conf;
  include $test_root/policy.conf;
}
EOF

# Deploy renders the template for the slot it switches to; rollback retargets
# the policy that was serving, as apply_slots does.
deploy_to() {
  render_config production "$1" "$test_root/rendered-$1.conf"
  assert_equals "$(active_slot production "$test_root/rendered-$1.conf")" "$1" "rendered policy serves $1"
  install_policy "$test_root/rendered-$1.conf"
}

roll_back_to() {
  retarget_config production "$1" "$test_root/rendered-$2.conf" "$test_root/restored-$1.conf"
  assert_equals "$(active_slot production "$test_root/restored-$1.conf")" "$1" "rollback restores $1"
  install_policy "$test_root/restored-$1.conf"
}

# --- the application processes ----------------------------------------------
start_process() {
  local slot="$1" failures="$2" port="${port_by_slot[$1]}" attempt
  bun test/ops/monitoring/support/slot-metrics-producer.ts "$port" "$failures" \
    >"$test_root/producer-$slot.log" 2>&1 &
  producer_by_slot[$slot]=$!
  producer_pids+=("$!")
  for attempt in $(seq 1 100); do
    curl --silent --fail --output /dev/null "http://127.0.0.1:$port/metrics" && return 0
    sleep 0.1
  done
  cat "$test_root/producer-$slot.log" >&2
  fail "slot $slot process did not start"
}

stop_process() {
  local pid="${producer_by_slot[$1]}"
  kill "$pid"
  wait "$pid" 2>/dev/null || true
  unset 'producer_by_slot[$1]'
}

record_failure() {
  curl --silent --fail --output /dev/null --request POST \
    "http://127.0.0.1:${port_by_slot[$1]}/__test/record-failure"
}

# --- scraping as Prometheus does --------------------------------------------
# One scrape of PATH: the counter value, or `_` when the slot has no process.
scrape() {
  local body
  body="$(curl --silent --show-error --fail "http://${listener}$1")" ||
    fail "scrape of $1 failed; Prometheus would read up=0"
  if grep -Fxq 'aihub_scrape_slot_process_unavailable 1' <<<"$body"; then
    printf '_\n'
    return 0
  fi
  sed -nE 's/^aihub_email_delivery_failed_total\{kind="verification_email"\} ([0-9]+)$/\1/p' <<<"$body" |
    grep -E '^[0-9]+$' || fail "no terminal-failure counter in $1"
}

# Records one observation of the routed path and both slot paths.
observe() {
  printf '%s %s %s\n' "$(scrape /metrics)" "$(scrape /metrics/slot-a)" "$(scrape /metrics/slot-b)"
}

# --- promtool ---------------------------------------------------------------
# Expands COUNT copies of an observation column into promtool sample tokens.
# A series that stops gets a staleness marker, as Prometheus writes one when a
# scraped series disappears.
samples=()
append_samples() {
  local value="$1" count="$2" index last
  for ((index = 0; index < count; index += 1)); do
    last=_
    ((${#samples[@]} == 0)) || last="${samples[-1]}"
    if [[ "$value" == _ && "$last" != _ && "$last" != stale ]]; then
      samples+=(stale)
    elif [[ "$value" == _ ]]; then
      samples+=(_)
    else
      samples+=("$value")
    fi
  done
}

# series NAME COLUMN COUNT OBSERVATION [COUNT OBSERVATION ...]
# COLUMN 1 is the routed path, 2 slot A, 3 slot B.
series_values() {
  local column="$1" count observation
  shift
  samples=()
  while (($#)); do
    count="$1" observation="$2"
    shift 2
    append_samples "$(cut -d' ' -f"$column" <<<"$observation")" "$count"
  done
  printf '%s' "${samples[*]}"
}

rules_dir=/rules
test_file="$test_root/slot-scrape-identity.test.yml"
{
  printf '%s\n' "# Generated by test/ops/monitoring/slot-scrape-identity.spec.sh." \
    'rule_files:' "  - ${rules_dir}/alert.rules.yml" '' 'evaluation_interval: 30s' '' 'tests:'
} >"$test_file"

counter='aihub_email_delivery_failed_total'
slot_labels() {
  printf 'job="aihub-production-app",instance="172.27.0.1:19103",host="production",environment="production",slot="%s",kind="verification_email"' "$1"
}
routed_labels='job="aihub-production-app",instance="172.27.0.1:19103",host="production",environment="production",kind="verification_email"'

# test_group NAME EXPECT TIMES SERIES...: one promtool test at a 30-second
# cadence. EXPECT is `quiet` or `firing`; SERIES are `labels|values` pairs.
test_group() {
  local name="$1" expect="$2" times="$3" pair time
  shift 3
  {
    printf '  # %s\n  - interval: 30s\n    input_series:\n' "$name"
    for pair in "$@"; do
      printf "      - series: '%s{%s}'\n        values: \"%s\"\n" "$counter" "${pair%%|*}" "${pair#*|}"
    done
    printf '    alert_rule_test:\n'
    for time in $times; do
      printf '      - eval_time: %s\n        alertname: AIHUBEmailDeliveryTerminalFailure\n' "$time"
      if [[ "$expect" == quiet ]]; then
        printf '        exp_alerts: []\n'
      else
        cat <<'EOF'
        exp_alerts:
          - exp_labels:
              severity: warning
              owner: aihub-operations
              job: aihub-production-app
              kind: verification_email
            exp_annotations:
              summary: "An AIHUB email gave up without provider acceptance"
              description: "A verification_email email on aihub-production-app used all its attempts in the last 15 minutes and was never accepted by the provider. Check the error code and the recipient domain or from address for that kind."
              runbook_url: https://github.com/AiHub-Ecosystem/aihub-be/blob/main/docs/operations/email-outbox.md#terminal-delivery-failure
EOF
      fi
    done
  } >>"$test_file"
}

# Per-slot series of a timeline: `labels|values` for slots A and B.
slot_series() {
  printf '%s|%s\n' "$(slot_labels a)" "$(series_values 2 "$@")"
  printf '%s|%s\n' "$(slot_labels b)" "$(series_values 3 "$@")"
}

# =============================================================================
# 1. A to B to A with no new failures. A holds 100 earlier failures, flat for
#    the whole 15-minute window; B starts at 0, serves one scrape interval,
#    fails its smoke and is stopped.
start_process a 100
deploy_to a
pre="$(observe)"
assert_equals "$pre" "100 100 _" "A serving, B stopped"
start_process b 0
deploy_to b
candidate="$(observe)"
assert_equals "$candidate" "0 100 0" "B serving, A draining"
roll_back_to a b
stop_process b
restored="$(observe)"
assert_equals "$restored" "100 100 _" "A restored, B stopped"

mapfile -t rollback < <(slot_series 31 "$pre" 1 "$candidate" 8 "$restored")
test_group 'A-to-B-to-A, per-slot scrape: no new failure, no alert' quiet '16m 16m30s 17m 19m' "${rollback[@]}"
# The routed path splices A's history into B's and back: this is the false
# alert of #2313, and why no scrape job reads /metrics any more.
test_group 'A-to-B-to-A, routed /metrics: spliced counter fires falsely' firing '17m 19m' \
  "${routed_labels}|$(series_values 1 31 "$pre" 1 "$candidate" 8 "$restored")"
# Control: no switch at all.
mapfile -t steady < <(slot_series 40 "$pre")
test_group 'no switch: quiet' quiet '16m 19m' "${steady[@]}"

# =============================================================================
# 2. A finishes a new failure after B takes traffic. The draining process stays
#    scraped, so the failure counts; the routed path loses it.
start_process b 0
deploy_to b
overlap="$(observe)"
assert_equals "$overlap" "0 100 0" "B serving, A draining"
record_failure a
late="$(observe)"
assert_equals "$late" "0 101 0" "A's late failure is visible on its own slot"

mapfile -t late_failure < <(slot_series 31 "$pre" 1 "$overlap" 7 "$late")
test_group 'late failure on draining A: counted' firing '17m 19m' "${late_failure[@]}"
test_group 'late failure on draining A, routed /metrics: lost' quiet '17m 19m' \
  "${routed_labels}|$(series_values 1 31 "$pre" 1 "$overlap" 7 "$late")"
mapfile -t late_quiet < <(slot_series 31 "$pre" 8 "$overlap")
test_group 'draining A without a failure: quiet' quiet '17m 19m' "${late_quiet[@]}"

# Final-scrape boundary: a failure A records after its last scrape, just before
# it exits, is never observed. A's last scraped value, 101, is flat across the
# window; the 102nd failure is lost. This loss is documented, not alerted.
record_failure a
stop_process a
drained="$(observe)"
assert_equals "$drained" "0 _ 0" "A drained and stopped"
mapfile -t boundary < <(slot_series 32 "$late" 7 "$drained")
test_group 'failure after the final scrape of a stopping process: lost' quiet '17m 19m' "${boundary[@]}"

# =============================================================================
# 3. A genuine process reset and a same-release replacement in one slot: the
#    new process of the same release starts at 0, which Prometheus reads as a
#    counter reset, not a failure. Its own first failure still fires.
start_process a 100
deploy_to a
before="$(observe)"
assert_equals "$before" "100 100 0" "A serving beside a running B"
stop_process b
stop_process a
start_process a 0
replaced="$(observe)"
assert_equals "$replaced" "0 0 _" "A replaced by a fresh process"
record_failure a
fresh_failure="$(observe)"
assert_equals "$fresh_failure" "1 1 _" "the fresh process records its own failure"

mapfile -t reset < <(slot_series 31 "$before" 8 "$replaced")
test_group 'process reset and same-release replacement: quiet' quiet '16m 19m' "${reset[@]}"
mapfile -t reset_failure < <(slot_series 31 "$before" 2 "$replaced" 6 "$fresh_failure")
test_group 'first failure of the replacement process: fires' firing '17m 19m' "${reset_failure[@]}"

# --- run the generated tests against the unchanged rules --------------------
if command -v promtool >/dev/null 2>&1; then
  sed -i "s#${rules_dir}/alert.rules.yml#${repository_root}/ops/monitoring/alert.rules.yml#" "$test_file"
  promtool test rules "$test_file"
else
  image="$(sed -nE "s#^[[:space:]]*'(prom/prometheus:[^']+)';?\$#\\1#p" scripts/ops/monitoring/check-monitoring-config.cjs | head -n 1)"
  [[ -n "$image" ]] || fail "no pinned Prometheus image in check-monitoring-config.cjs"
  # The image runs as nobody, and mktemp made the directory private.
  chmod 755 "$test_root"
  chmod 644 "$test_file"
  docker run --rm --entrypoint promtool \
    -v "$repository_root/ops/monitoring:${rules_dir}:ro" \
    -v "$test_root:/work:ro" \
    "$image" test rules /work/slot-scrape-identity.test.yml
fi

printf 'slot scrape identity spec: ok\n'
