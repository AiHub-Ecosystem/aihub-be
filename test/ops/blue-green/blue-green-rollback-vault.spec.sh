#!/usr/bin/env bash
# Proves rollback refuses failed Vault preflight even in conditional dispatch.
set -Eeuo pipefail
cd "$(dirname "$0")/../../.."
source test/ops/blue-green/blue-green-spec-helpers.sh
mkdir -p temp
test_root="$(mktemp -d "$PWD/temp/rollback-vault.XXXXXX")"
trap 'rm -rf -- "$test_root"' EXIT

for name in rollback final_edge_window check_tier_vault_agents check_vault_agent \
  record_rollback_attempt start_rollback_record finish_rollback_record install_rollback_recording; do
  eval "$(extract "$name" scripts/ops/blue-green/blue-green-host.sh)"
done

old_sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
new_sha=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
COMMAND=rollback
sandbox_enabled=true
load_sandbox_route_state() { sandbox_routed=true; sandbox_active_slot=b; }
container_id() {
  if [[ "$1" == "$failing_agent" && "$scenario" == lookup-unavailable ]]; then
    printf 'fixture-private-value: lookup error\n' >&2
    return 1
  fi
  if [[ "$1" == "$failing_agent" && "$scenario" == missing-agent ]]; then return 0; fi
  printf '%s\n' "$1"
}
sudo() {
  [[ "$1:$2" == -n:docker ]] || fail 'test must not invoke real privileged commands'
  shift
  case "$2" in
    inspect)
      if [[ "${@: -1}" == "$failing_agent" && "$scenario" == inspect-unavailable ]]; then
        printf 'true\n'
        printf 'fixture-private-value: inspect error\n' >&2
        return 1
      fi
      if [[ "${@: -1}" == "$failing_agent" && "$scenario" == stopped-agent ]]; then
        printf 'false\n'
      else
        printf 'true\n'
      fi
      ;;
    exec)
      if [[ "$3" == "$failing_agent" && "$scenario" == missing-bundle ]]; then
        printf 'fixture-private-value: %s\n' "$scenario" >&2
        printf 'fixture-private-value: command output\n'
        return 1
      fi
      ;;
    *) fail "unexpected Docker boundary: $2" ;;
  esac
}
compose_stub() {
  [[ "$1" == logs ]] || fail "unexpected Compose mutation: $*"
  if [[ "${@: -1}" == "$failing_agent" ]]; then
    case "$scenario" in
      # Readable snapshots and local Agent metrics do not replace recent auth
      # evidence after a sealed/unreachable Vault has prevented renewal.
      sealed | unreachable | stale-auth)
        printf 'fixture-private-value: %s prevented authentication or renewal\n' "$scenario"
        return 0
        ;;
      logs-unavailable)
        printf 'authentication successful\n'
        printf 'fixture-private-value: log driver error\n' >&2
        return 1
        ;;
    esac
  fi
  if [[ "$scenario" == renewed ]]; then printf 'renewed auth token\n' >&2; else printf 'authentication successful\n'; fi
}
compose=(compose_stub)
compose_override_supported() { return 0; }
select_rollback_inputs() { return 0; }
rollback_image() { printf 'fixture-rollback-image\n'; }
ensure_local_image() { return 0; }
snapshot_live_configs() {
  printf 'saved nginx policy\n' >"$STATE_DIR/live-before-rollback-production.conf"
  return 1
}

for test_case in production:sealed production:unreachable production:missing-bundle production:stale-auth \
  sandbox:sealed sandbox:unreachable sandbox:missing-bundle sandbox:stale-auth sandbox:logs-unavailable \
  production:missing-agent production:stopped-agent production:lookup-unavailable production:inspect-unavailable sandbox:production-agent; do
  tier="${test_case%%:*}"
  scenario="${test_case#*:}"
  failing_agent=vault-agent
  [[ "$tier" != sandbox ]] || failing_agent=vault-agent-sandbox
  if [[ "$scenario" == production-agent ]]; then failing_agent=vault-agent; scenario=sealed; fi
  STATE_DIR="$test_root/$tier-$scenario-$failing_agent"
  HISTORY_FILE="$STATE_DIR/releases.tsv"
  PENDING_FILE="$STATE_DIR/pending.tsv"
  GATE_FILE="$STATE_DIR/caller-ip-gate.tsv"
  DEPLOY_ENV="$STATE_DIR/image.env"
  mkdir -p "$STATE_DIR"
  printf '2026-12-30T00:00:00Z\tdeploy\t%s\ta\t%s\tb\t%s\timage\n' "$tier" "$old_sha" "$new_sha" >"$HISTORY_FILE"
  printf 'original image\n' >"$DEPLOY_ENV"
  printf 'pending recovery\n' >"$PENDING_FILE"
  printf '%s\n' "$tier" >"$GATE_FILE"
  if rollback "$tier" >"$STATE_DIR/stdout" 2>"$STATE_DIR/stderr"; then
    fail 'rollback must fail when Vault preflight fails'
  fi
  assert_equals "$(cat "$DEPLOY_ENV")" 'original image' "$tier rollback stops before changing deployment inputs"
  [[ ! -e "$STATE_DIR/live-before-rollback-production.conf" ]] || fail "$tier rollback changed configuration recovery state after Vault refusal"
  assert_equals "$(cat "$PENDING_FILE")" 'pending recovery' 'pending evidence is preserved'
  assert_equals "$(cat "$GATE_FILE")" "$tier" 'caller-IP gate is preserved'
  assert_lacks "$STATE_DIR/stdout" fixture-private-value 'preflight does not expose raw command output'
  assert_lacks "$STATE_DIR/stderr" fixture-private-value 'preflight does not expose Agent logs or command errors'
  assert_contains "$STATE_DIR/stderr" "$failing_agent" 'diagnostic identifies the failed Agent'
  case "$scenario" in
    missing-bundle) category='bundles or metrics endpoint failed checks' ;;
    sealed | unreachable | stale-auth) category='has not authenticated in the last hour' ;;
    logs-unavailable) category='authentication evidence could not be read' ;;
    missing-agent) category='container is missing' ;;
    stopped-agent | inspect-unavailable) category='is not running' ;;
    lookup-unavailable) category='container lookup failed' ;;
  esac
  assert_contains "$STATE_DIR/stderr" "$category" 'diagnostic identifies a bounded failure category'
  finish_rollback_record failed 1
  assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f9-10)" $'failed\t1' 'Vault refusal never records successful rollback'
done

for scenario in healthy renewed; do
  for tier in production sandbox; do
    if ! check_tier_vault_agents "$tier"; then
      fail "$tier must accept successful Agent preflight"
    fi
  done
done

# Run the real dispatcher, replacing only host boundaries and scheduled jobs.
dispatcher="$(awk '/^case "\$COMMAND" in/ { printing=1 } printing' scripts/ops/blue-green/blue-green-host.sh)"
assert_gate_transition() { return 0; }
reconcile_sandbox_configuration() { return 0; }
preflight() { return 0; }
probe_window() { return 1; }
failed_edge_tiers() { printf '%s\n' "$failed_tier"; }
API_CONFIG="$test_root/production.slot"
active_slot() { [[ "$2" == "$API_CONFIG" ]] || fail 'unexpected active-slot config'; printf 'b\n'; }
service_for_slot() { printf '%s-%s\n' "$1" "$2"; }
container_revision() { printf '%s\n' "$new_sha"; }
gate_state() { cat "$GATE_FILE"; }
clear_gate() { rm -f -- "$GATE_FILE"; }
scenario=stale-auth
for command in rollback finalize recover-gate; do
  for failed_tier in production sandbox; do
    COMMAND="$command"
    TIER="$failed_tier"
    AIHUB_REVISION="$new_sha"
    STATE_DIR="$test_root/dispatch-$command-$failed_tier"
    HISTORY_FILE="$STATE_DIR/releases.tsv"
    PENDING_FILE="$STATE_DIR/pending.tsv"
    GATE_FILE="$STATE_DIR/caller-ip-gate.tsv"
    DEPLOY_ENV="$STATE_DIR/image.env"
    mkdir -p "$STATE_DIR/.aihub-host-jobs-state" "$STATE_DIR/scripts/ops/host-jobs"
    for script in install-host-jobs finish-host-jobs; do
      printf '#!/usr/bin/env bash\nexit 0\n' >"$STATE_DIR/scripts/ops/host-jobs/$script.sh"
      chmod +x "$STATE_DIR/scripts/ops/host-jobs/$script.sh"
    done
    failing_agent=vault-agent
    [[ "$failed_tier" != sandbox ]] || failing_agent=vault-agent-sandbox
    printf '2026-12-30T00:00:00Z\tdeploy\t%s\ta\t%s\tb\t%s\timage\n' "$failed_tier" "$old_sha" "$new_sha" >"$HISTORY_FILE"
    cp "$HISTORY_FILE" "$STATE_DIR/history.before"
    printf 'original image\n' >"$DEPLOY_ENV"
    printf '%s\n' "$failed_tier" >"$GATE_FILE"
    # Finalize/recover-gate start after successful deploy cleared pending.
    if [[ "$command" == rollback ]]; then printf 'pending recovery\n' >"$PENDING_FILE"; fi
    code=0
    (
      cd "$STATE_DIR"
      install_rollback_recording
      eval "$dispatcher"
    ) >"$STATE_DIR/stdout" 2>"$STATE_DIR/stderr" || code=$?
    assert_equals "$code" 1 "$command propagates failed rollback"
    [[ -s "$GATE_FILE" ]] || fail "$command must preserve the caller-IP gate after Vault refusal"
    assert_equals "$(cat "$GATE_FILE")" "$failed_tier" "$command preserves the original caller-IP gate"
    assert_equals "$(cat "$DEPLOY_ENV")" 'original image' "$command does not change image selection"
    cmp -s "$HISTORY_FILE" "$STATE_DIR/history.before" || fail "$command changed successful release history"
    if [[ "$command" == rollback ]]; then
      assert_equals "$(cat "$PENDING_FILE")" 'pending recovery' "$command preserves pending evidence"
    else
      [[ ! -e "$PENDING_FILE" ]] || fail "$command fabricated pending state"
    fi
    assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f9-10)" $'failed\t1' "$command records failed recovery"
    assert_lacks "$STATE_DIR/stderr" fixture-private-value "$command does not expose Agent logs"
    assert_lacks "$STATE_DIR/stderr" 'unbound variable' "$command runs without fixture errors"
  done
done

# Confirmed recovery still clears the gate; a failed attempt cannot poison a
# later successful final-window check through the process-local failure flag.
rollback() { return 0; }
COMMAND=finalize
code=0
( eval "$dispatcher" ) >"$STATE_DIR/stdout" 2>"$STATE_DIR/stderr" || code=$?
assert_equals "$code" 1 'failed final health window still fails deployment after confirmed rollback'
[[ ! -e "$GATE_FILE" ]] || fail 'confirmed final-window rollback should clear the gate'
printf 'sandbox\n' >"$GATE_FILE"
probe_window() { return 0; }
final_rollback_failed=true
( eval "$dispatcher" ) >"$STATE_DIR/stdout" 2>"$STATE_DIR/stderr" || fail 'healthy final window must pass'
[[ ! -e "$GATE_FILE" ]] || fail 'healthy final window should clear the gate'

printf 'blue-green rollback Vault preflight spec: ok\n'
