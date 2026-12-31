#!/usr/bin/env bash
# Pins how a manual rollback gets its image (#1383): an image already on the
# host is used without a registry call, an absent one is pulled, and an absent
# one that cannot be pulled stops the rollback before it changes anything. The
# functions are lifted out of the deploy script and run against stand-ins for
# Docker and Compose, so no Docker, nginx or sudo is needed.
set -Eeuo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
cd "$repository_root"
test_root="$(mktemp -d)"
STATE_DIR="$test_root/state"
mkdir -p "$STATE_DIR"
trap 'rm -rf -- "$test_root"' EXIT

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

assert_equals() {
  [[ "$1" == "$2" ]] || fail "$3: expected '$2', got '$1'"
}

# Prints one top-level function definition: from `name() {` to the first `}`
# in column 0.
extract() {
  awk -v name="$1" '
    $0 == name "() {" { printing = 1 }
    printing { print }
    printing && $0 == "}" { exit }
  ' "$2"
}

for function_name in ensure_local_image prepare_candidate rollback rollback_image verify_container_release_identity image_repo_digest container_revision record_release write_image_env write_app_logging_override compose_override_supported record_rollback_attempt start_rollback_record finish_rollback_record check_tier_vault_agents; do
  definition="$(extract "$function_name" scripts/ops/blue-green/blue-green-host.sh)"
  [[ -n "$definition" ]] || fail "$function_name is missing from blue-green-host.sh"
  eval "$definition"
done

old_sha=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
new_sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
older_sha=cccccccccccccccccccccccccccccccccccccccc
failed_sha=dddddddddddddddddddddddddddddddddddddddd
evil_sha=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee
old_digest="sha256:$(printf 'b%.0s' {1..64})"
new_digest="sha256:$(printf 'a%.0s' {1..64})"
failed_digest="sha256:$(printf 'd%.0s' {1..64})"
evil_digest="sha256:$(printf 'e%.0s' {1..64})"
old_image_id="sha256:$(printf '1%.0s' {1..64})"
new_image_id="sha256:$(printf '2%.0s' {1..64})"
failed_image_id="sha256:$(printf '3%.0s' {1..64})"
evil_image_id="sha256:$(printf '4%.0s' {1..64})"
old_image="ghcr.io/aihub-ecosystem/aihub-be@$old_digest"
new_image="ghcr.io/aihub-ecosystem/aihub-be@$new_digest"
failed_image="ghcr.io/aihub-ecosystem/aihub-be@$failed_digest"
evil_image="ghcr.io/aihub-ecosystem/aihub-be@$evil_digest"

# The host accepts an image only as an immutable digest reference (#366): a tag
# can be overwritten after CI booted the image it names.
DEPLOY_ENV="$test_root/accepted.env"
AIHUB_SIGNER_IMAGE=
write_image_env "$old_image" || fail "a digest image reference should be accepted"
assert_equals "$(cat "$DEPLOY_ENV")" "AIHUB_IMAGE=$old_image" "the digest reference written for Compose"
for rejected in \
  "ghcr.io/aihub-ecosystem/aihub-be:$old_sha" \
  "ghcr.io/aihub-ecosystem/aihub-be:$old_sha@$old_digest" \
  "ghcr.io/aihub-ecosystem/aihub-be@sha256:abc" \
  "ghcr.io/other/aihub-be@$old_digest" \
  "ghcr.io/aihub-ecosystem/aihub-be:latest"; do
  if write_image_env "$rejected" 2>/dev/null; then
    fail "write_image_env accepted '$rejected'"
  fi
done

signer_image="ghcr.io/aihub-ecosystem/aihub-be@sha256:$(printf 'f%.0s' {1..64})"
AIHUB_SIGNER_IMAGE="$signer_image"
write_image_env "$old_image" || fail "valid app and signer digest references should be accepted"
assert_equals "$(cat "$DEPLOY_ENV")" "$(printf 'AIHUB_IMAGE=%s\nAIHUB_SIGNER_IMAGE=%s' "$old_image" "$signer_image")" "the app and signer digest references written for Compose"
for rejected_signer in \
  "ghcr.io/aihub-ecosystem/aihub-be:$old_sha" \
  "ghcr.io/aihub-ecosystem/aihub-be@sha256:abc" \
  "ghcr.io/other/aihub-be@$old_digest" \
  "ghcr.io/aihub-ecosystem/aihub-be:latest"; do
  AIHUB_SIGNER_IMAGE="$rejected_signer"
  if write_image_env "$old_image" 2>/dev/null; then
    fail "write_image_env accepted signer image '$rejected_signer'"
  fi
done
AIHUB_SIGNER_IMAGE=

# record_release keeps the image of a release so a later rollback can pull it by
# digest; a tab-separated row stays one record per release.
HISTORY_FILE="$test_root/recorded.tsv"
record_release deploy sandbox a "$old_sha" b "$new_sha" "$new_image"
assert_equals "$(awk -F '\t' '{ print NF ":" $8 }' "$HISTORY_FILE")" "8:$new_image" "history columns and image"

# Stand-ins for Docker. `local_images` is what the host holds; `registry_up`
# decides whether a pull can succeed. Associative arrays model immutable
# container/image metadata separately from mutable tag lookups.
calls=()
local_images=()
registry_up=true
declare -A FAKE_CONTAINER_IMAGES=()
declare -A FAKE_CONTAINER_IMAGE_IDS=()
declare -A FAKE_CONTAINER_REVISIONS=()
declare -A FAKE_IMAGE_REVISIONS=()
declare -A FAKE_IMAGE_REPO_DIGESTS=()
sudo() { [[ "$1" != -n ]] || shift; "$@"; }
docker() {
  calls+=("docker $*")
  case "$1 $2" in
    "compose version") printf '%s\n' "$FAKE_COMPOSE_VERSION" ;;
    "inspect --format")
      local format="$3" target="$4"
      case "$format" in
        '{{.Config.Image}}')
          printf '%s\n' "${FAKE_CONTAINER_IMAGES[$target]-${FAKE_CONTAINER_IMAGE:-}}"
          ;;
        '{{.Image}}')
          printf '%s\n' "${FAKE_CONTAINER_IMAGE_IDS[$target]-}"
          ;;
        '{{index .Config.Labels "org.opencontainers.image.revision"}}')
          printf '%s\n' "${FAKE_CONTAINER_REVISIONS[$target]-}"
          ;;
        '{{.State.Health.Status}}')
          printf 'healthy\n'
          ;;
        *) fail "unexpected docker inspect format: $format" ;;
      esac
      ;;
    "image inspect")
      if [[ "$3" == --format ]]; then
        local format="$4" target="$5"
        case "$format" in
          '{{index .RepoDigests 0}}')
            printf '%s\n' "${FAKE_IMAGE_REPO_DIGESTS[$target]-${FAKE_REPO_DIGEST:-}}"
            [[ -n "${FAKE_IMAGE_REPO_DIGESTS[$target]-${FAKE_REPO_DIGEST:-}}" ]]
            return
            ;;
          '{{range .RepoDigests}}{{println .}}{{end}}')
            [[ -n "${FAKE_IMAGE_REPO_DIGESTS[$target]+x}" ]] || return 1
            printf '%s' "${FAKE_IMAGE_REPO_DIGESTS[$target]}"
            return 0
            ;;
          '{{index .Config.Labels "org.opencontainers.image.revision"}}')
            [[ -n "${FAKE_IMAGE_REVISIONS[$target]+x}" ]] || return 1
            printf '%s\n' "${FAKE_IMAGE_REVISIONS[$target]}"
            return 0
            ;;
          *) fail "unexpected docker image inspect format: $format" ;;
        esac
      fi
      local image
      for image in "${local_images[@]}"; do
        [[ "$image" != "$3" ]] || return 0
      done
      return 1
      ;;
    "pull "*)
      [[ "$registry_up" == true ]] || { printf 'unauthorized\n' >&2; return 1; }
      local_images+=("$2")
      ;;
  esac
}
compose_stand_in() { calls+=("compose $*"); }
compose=(compose_stand_in)

reset_calls() {
  calls=()
  local_images=()
  registry_up=true
  skip_candidate_pull=false
}

reset_fake_docker() {
  FAKE_CONTAINER_IMAGES=()
  FAKE_CONTAINER_IMAGE_IDS=()
  FAKE_CONTAINER_REVISIONS=()
  FAKE_IMAGE_REVISIONS=()
  FAKE_IMAGE_REPO_DIGESTS=()
  unset FAKE_CONTAINER_IMAGE FAKE_REPO_DIGEST
}

assert_no_call() {
  local call
  for call in "${calls[@]}"; do
    [[ "$call" != $1* ]] || fail "$2: unexpected call '$call'"
  done
}

# An image already on the host is not pulled.
reset_calls
local_images=("$old_image")
ensure_local_image "$old_image" || fail "a local image should be accepted"
assert_no_call "docker pull" "local image"

# An absent image is pulled, once.
reset_calls
ensure_local_image "$old_image" || fail "a pullable image should be accepted"
assert_equals "$(printf '%s\n' "${calls[@]}" | grep -c '^docker pull ')" 1 "pulls of an absent image"

# An absent image that cannot be pulled is refused, and the message names it.
reset_calls
registry_up=false
if message="$(ensure_local_image "$old_image" 2>&1 >/dev/null)"; then
  fail "an image that is absent and unpullable should be refused"
fi
[[ "$message" == *"$old_image"* ]] || fail "the message should name the image: $message"

# Candidate startup skips the Compose pull once the rollback has the image.
capture_running_app_baseline() { :; }
save_service_logs() { :; }
assert_container_count() { :; }
wait_service_ready() { :; }
capture_resources() { :; }
container_id() { printf ''; }
candidate_restart_baseline=0

reset_calls
skip_candidate_pull=true
prepare_candidate app-sandbox-slot-b 3 false
assert_no_call "compose pull" "rollback candidate"

reset_calls
prepare_candidate app-sandbox-slot-b 3 true
[[ " ${calls[*]} " == *"compose pull app-sandbox-slot-b"* ]] || fail "a deploy candidate should still pull its image"

# A rollback whose image cannot be had stops before it changes anything.
HISTORY_FILE="$test_root/releases.tsv"
write_history() {
  printf '2026-10-27T09:00:00Z\tdeploy\tsandbox\ta\t%s\tb\t%s\t%s\n' "$older_sha" "$old_sha" "$old_image" >"$HISTORY_FILE"
  printf '2026-10-28T17:36:47Z\tdeploy\tsandbox\tb\t%s\ta\t%s\t%s\n' "$old_sha" "$new_sha" "$new_image" >>"$HISTORY_FILE"
}
write_history
sandbox_enabled=true
changed=()
load_sandbox_route_state() { :; }
check_vault_agent() { :; }
select_rollback_inputs() { :; }
snapshot_live_configs() { changed+=(snapshot); }
write_image_env() { changed+=(image_env); }

reset_calls
FAKE_COMPOSE_VERSION=2.24.3
if message="$(rollback sandbox 2>&1 >/dev/null)"; then
  fail "rollback should refuse Compose older than 2.24.4"
fi
[[ "$message" == *'Docker Compose 2.24.4 or newer'* ]] || fail "rollback should explain its Compose requirement: $message"
assert_equals "${#changed[@]}" 0 "state changed before the Compose version was checked"
assert_no_call "docker pull" "rollback with unsupported Compose"

FAKE_COMPOSE_VERSION=2.24.4
registry_up=false
if message="$(rollback sandbox 2>&1 >/dev/null)"; then
  fail "rollback should fail when its image is absent and unpullable"
fi
[[ "$message" == *"$old_image"* ]] || fail "rollback should name the missing image: $message"
assert_equals "${#changed[@]}" 0 "state changed before the image was secured"
assert_no_call "compose" "rollback with a missing image"

# The image comes from the digest recorded for the release being restored, not
# from a tag built out of its revision.
assert_equals "$(rollback_image sandbox b "$old_sha")" "$old_image" "digest recorded for the release"

# Malformed recorded digest or revision refuses without falling back to a slot container.
printf '2026-10-27T09:00:00Z\tdeploy\tsandbox\ta\t%s\tb\t%s\tghcr.io/aihub-ecosystem/aihub-be:%s\n' "$older_sha" "$old_sha" "$old_sha" >"$HISTORY_FILE"
service_for_slot() { printf 'app-sandbox-slot-b\n'; }
container_id() { printf 'retained-container\n'; }
reset_fake_docker
FAKE_CONTAINER_IMAGES[retained-container]="ghcr.io/aihub-ecosystem/aihub-be:$old_sha"
FAKE_CONTAINER_IMAGE_IDS[retained-container]="$old_image_id"
FAKE_CONTAINER_REVISIONS[retained-container]="$old_sha"
FAKE_IMAGE_REVISIONS[$old_image_id]="$old_sha"
FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$old_image"$'\n'
if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
  fail "a malformed recorded digest should be refused without legacy fallback"
fi
if rollback_image sandbox b "not-a-sha" >/dev/null 2>&1; then
  fail "an invalid rollback revision should be refused"
fi

# A release recorded before digests were kept has no image column. The host
# checks the retained container's revision and the immutable image ID it ran,
# never its mutable tag string (#366).
printf '2026-10-28T17:36:47Z\tdeploy\tsandbox\tb\t%s\ta\t%s\n' "$old_sha" "$new_sha" >"$HISTORY_FILE"
reset_fake_docker
FAKE_CONTAINER_IMAGES[retained-container]="ghcr.io/aihub-ecosystem/aihub-be:$old_sha"
FAKE_CONTAINER_IMAGE_IDS[retained-container]="$old_image_id"
FAKE_CONTAINER_REVISIONS[retained-container]="$old_sha"
FAKE_IMAGE_REVISIONS[$old_image_id]="$old_sha"
FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="ghcr.io/other/aihub-be@$evil_digest"$'\n'"$old_image"$'\n'"$old_image"$'\n'
# Repoint the local tag in the mock so any tag lookup returns the wrong image/revision.
FAKE_IMAGE_REVISIONS["ghcr.io/aihub-ecosystem/aihub-be:$old_sha"]="$evil_sha"
FAKE_IMAGE_REPO_DIGESTS["ghcr.io/aihub-ecosystem/aihub-be:$old_sha"]="$evil_image"$'\n'
reset_calls
assert_equals "$(rollback_image sandbox b "$old_sha")" "$old_image" "legacy fallback ignores repointed tag and foreign repo digest"
assert_no_call "docker image inspect --format {{range .RepoDigests}}{{println .}}{{end}} ghcr.io/aihub-ecosystem/aihub-be:$old_sha" "legacy fallback must not inspect the mutable tag"
assert_no_call "docker image inspect --format {{index .Config.Labels \"org.opencontainers.image.revision\"}} ghcr.io/aihub-ecosystem/aihub-be:$old_sha" "legacy fallback must not inspect the mutable tag revision"
# Registry-independent local reuse after legacy resolution.
local_images=("$old_image")
registry_up=false
ensure_local_image "$old_image" || fail "legacy resolved image already on host should not need the registry"
assert_no_call "docker pull" "legacy local image"

# A retained container created by digest must still match its immutable image's RepoDigests.
reset_fake_docker
FAKE_CONTAINER_IMAGES[retained-container]="$old_image"
FAKE_CONTAINER_IMAGE_IDS[retained-container]="$old_image_id"
FAKE_CONTAINER_REVISIONS[retained-container]="$old_sha"
FAKE_IMAGE_REVISIONS[$old_image_id]="$old_sha"
FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$new_image"$'\n'"$old_image"$'\n'
assert_equals "$(rollback_image sandbox b "$old_sha")" "$old_image" "digest reference verified against retained image RepoDigests"
FAKE_IMAGE_REPO_DIGESTS[$old_image_id]=""
if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
  fail "a digest reference without matching image RepoDigests should be refused"
fi
FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$evil_image"$'\n'
if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
  fail "a digest reference mismatched with image RepoDigests should be refused"
fi

# Malformed digest references in Config.Image fail closed.
for bad_config_image in \
  "ghcr.io/aihub-ecosystem/aihub-be:$old_sha@$old_digest" \
  "ghcr.io/other/aihub-be@$old_digest"; do
  FAKE_CONTAINER_IMAGES[retained-container]="$bad_config_image"
  FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$old_image"$'\n'
  if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
    fail "legacy fallback should refuse malformed configured digest '$bad_config_image'"
  fi
done

# Missing, invalid, or ambiguous image evidence fails closed.
reset_fake_docker
FAKE_CONTAINER_IMAGES[retained-container]="ghcr.io/aihub-ecosystem/aihub-be:$old_sha"
FAKE_CONTAINER_IMAGE_IDS[retained-container]="$old_image_id"
FAKE_CONTAINER_REVISIONS[retained-container]="$old_sha"
FAKE_IMAGE_REVISIONS[$old_image_id]="$old_sha"
FAKE_IMAGE_REPO_DIGESTS[$old_image_id]=""
if message="$(rollback_image sandbox b "$old_sha" 2>&1)"; then
  fail "a rollback with no verifiable digest should be refused"
fi
[[ "$message" == *"$old_sha"* ]] || fail "the refusal should name the revision: $message"

FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$old_image"$'\n'"$evil_image"$'\n'
if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
  fail "multiple distinct repository digests on a tag-referenced legacy image should be refused"
fi

FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="ghcr.io/other/aihub-be@$old_digest"$'\n'
if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
  fail "only foreign repository digests on a legacy image should be refused"
fi

# Missing or mismatched container/image revision and invalid image ID fail closed.
FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$old_image"$'\n'
for bad_container_rev in "" "<no value>" "$failed_sha"; do
  FAKE_CONTAINER_REVISIONS[retained-container]="$bad_container_rev"
  if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
    fail "legacy fallback should refuse container revision '$bad_container_rev'"
  fi
done
FAKE_CONTAINER_REVISIONS[retained-container]="$old_sha"
for bad_image_rev in "" "<no value>" "$failed_sha"; do
  FAKE_IMAGE_REVISIONS[$old_image_id]="$bad_image_rev"
  if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
    fail "legacy fallback should refuse image revision '$bad_image_rev'"
  fi
done
FAKE_IMAGE_REVISIONS[$old_image_id]="$old_sha"
for bad_image_id in "" "not-an-id" "sha256:abc"; do
  FAKE_CONTAINER_IMAGE_IDS[retained-container]="$bad_image_id"
  if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
    fail "legacy fallback should refuse image ID '$bad_image_id'"
  fi
done
container_id() { printf '\n'; }
if rollback_image sandbox b "$old_sha" >/dev/null 2>&1; then
  fail "legacy fallback should refuse when the retained container is missing"
fi

# A stopped failed candidate (N+1) replacing the legacy slot (N-1) fails
# closed in rollback() before image-env, snapshot, Compose, or routing mutation.
printf '2026-10-28T17:36:47Z\tdeploy\tsandbox\tb\t%s\ta\t%s\n' "$old_sha" "$new_sha" >"$HISTORY_FILE"
service_for_slot() {
  if [[ "$1:$2" == sandbox:b ]]; then printf 'app-sandbox-slot-b\n'; else printf 'app-sandbox\n'; fi
}
container_id() {
  case "$1" in
    app-sandbox) printf 'active-sandbox-container\n' ;;
    app-sandbox-slot-b) printf 'stopped-failed-candidate\n' ;;
    *) return 1 ;;
  esac
}
reset_fake_docker
FAKE_CONTAINER_IMAGES[stopped-failed-candidate]="ghcr.io/aihub-ecosystem/aihub-be:$failed_sha"
FAKE_CONTAINER_IMAGE_IDS[stopped-failed-candidate]="$failed_image_id"
FAKE_CONTAINER_REVISIONS[stopped-failed-candidate]="$failed_sha"
FAKE_IMAGE_REVISIONS[$failed_image_id]="$failed_sha"
FAKE_IMAGE_REPO_DIGESTS[$failed_image_id]="$failed_image"$'\n'
changed=()
reset_calls
FAKE_COMPOSE_VERSION=2.24.4
if message="$(rollback sandbox 2>&1 >/dev/null)"; then
  fail "rollback should refuse a reused legacy slot holding a stopped failed candidate"
fi
[[ "$message" == *"$old_sha"* ]] || fail "reused-slot refusal should name the requested revision: $message"
assert_equals "${#changed[@]}" 0 "state changed when legacy slot revision mismatched"
assert_no_call "compose" "reused legacy slot"
assert_no_call "docker pull" "reused legacy slot"

write_history

# A successful manual rollback starts the candidate with only its logging
# override layered over the retained Compose file, and verifies candidate
# identity before routing and before recording/reporting success.
rate_transition_required() { printf 'false\n'; }
mkdir -p "$test_root/state"
STATE_DIR="$test_root/state"
write_history
reset_fake_docker
FAKE_CONTAINER_IMAGES[active-sandbox-container]="$new_image"
FAKE_CONTAINER_IMAGE_IDS[active-sandbox-container]="$new_image_id"
FAKE_CONTAINER_REVISIONS[active-sandbox-container]="$new_sha"
FAKE_IMAGE_REVISIONS[$new_image_id]="$new_sha"
FAKE_IMAGE_REPO_DIGESTS[$new_image_id]="$new_image"$'\n'
FAKE_CONTAINER_IMAGES[candidate-sandbox-container]="$old_image"
FAKE_CONTAINER_IMAGE_IDS[candidate-sandbox-container]="$old_image_id"
FAKE_CONTAINER_REVISIONS[candidate-sandbox-container]="$old_sha"
FAKE_IMAGE_REVISIONS[$old_image_id]="$old_sha"
FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$old_image"$'\n'
local_images=("$old_image")
sandbox_routed=true
DEPLOY_ENV="$test_root/deploy.env"
API_CONFIG="$test_root/api.conf"
SANDBOX_CONFIG="$test_root/sandbox.conf"
rollback_compose_file="$test_root/retained-compose.yml"
rollback_nginx_config="$test_root/retained-nginx.conf"
touch "$rollback_compose_file" "$rollback_nginx_config"
load_sandbox_route_state() { sandbox_routed=true; }
select_rollback_inputs() { rollback_compose_file="$test_root/retained-compose.yml"; rollback_nginx_config="$test_root/retained-nginx.conf"; }
active_slot() { printf 'a\n'; }
service_for_slot() {
  if [[ "$1:$2" == sandbox:b ]]; then printf 'app-sandbox-slot-b\n'; else printf 'app-sandbox\n'; fi
}
container_id() {
  case "$1" in
    app-sandbox) printf 'active-sandbox-container\n' ;;
    app-sandbox-slot-b) printf '%s\n' "${CANDIDATE_ID:-candidate-sandbox-container}" ;;
    *) return 1 ;;
  esac
}
container_running() { [[ "$1" == active-sandbox-container ]]; }
RECEIVER_AVAILABLE=false
RECEIVER_READY=false
ROUTED_SLOTS=()
RECORDED_RELEASES=()
RESTORED_ACTIVE=false
SWAP_AFTER_ROUTE=false
apply_slots() {
  RECEIVER_READY="$RECEIVER_AVAILABLE"
  ROUTED_SLOTS+=("$2")
  if [[ "$SWAP_AFTER_ROUTE" == true && "$2" == b ]]; then
    CANDIDATE_ID=swapped-candidate
  fi
}
restore_active_after_rollback_failure() { RESTORED_ACTIVE=true; return 0; }
start_candidate() {
  local last=$(( ${#compose[@]} - 1 ))
  [[ "${compose[last-1]}" == -f && "${compose[last]}" == *.yml ]] || fail 'added a logging override to the rollback Compose command'
  ROLLBACK_OVERRIDE_FILE="${compose[last]}"
  [[ "$RECEIVER_READY" == true ]] || { printf 'simulated rsyslog receiver is unavailable\n' >&2; return 1; }
  grep -Fq 'logging: !override' "$ROLLBACK_OVERRIDE_FILE" || fail 'used a logging-only Compose override'
  grep -Fq 'tag: aihub-sandbox' "$ROLLBACK_OVERRIDE_FILE" || fail 'used the Sandbox syslog tag'
  candidate_restart_baseline=0
}
probe_window() { :; }
probe_container_dependencies() { :; }
container_ready() { :; }
candidate_state_safe() { :; }
app_containers_safe() { :; }
drain_old_slot() { :; }
record_release() { RECORDED_RELEASES+=("$*"); }
clear_pending() { :; }
capture_resources() { :; }
edge_monitor_failures=

if rollback sandbox >"$test_root/rollback-receiver-failure.log" 2>&1; then
  fail 'refused to start a rollback candidate when the simulated receiver is unavailable'
fi
message="$(cat "$test_root/rollback-receiver-failure.log")"
[[ "$message" == *'simulated rsyslog receiver is unavailable'* ]] || fail "reported receiver unavailability: $message"
[[ ! -e "$ROLLBACK_OVERRIDE_FILE" ]] || fail 'removed the temporary override after receiver readiness failed'
[[ " ${compose[*]} " != *"$ROLLBACK_OVERRIDE_FILE"* ]] || fail 'restored the retained Compose command after receiver readiness failed'

# Wrong candidate revision or digest after startup is refused before routing or history mutation.
RECEIVER_AVAILABLE=true
for mismatch in revision digest; do
  reset_calls
  local_images=("$old_image")
  ROUTED_SLOTS=()
  RECORDED_RELEASES=()
  FAKE_CONTAINER_REVISIONS[candidate-sandbox-container]="$old_sha"
  FAKE_IMAGE_REVISIONS[$old_image_id]="$old_sha"
  FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$old_image"$'\n'
  if [[ "$mismatch" == revision ]]; then
    FAKE_CONTAINER_REVISIONS[candidate-sandbox-container]="$failed_sha"
  else
    FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$failed_image"$'\n'
  fi
  if rollback sandbox >"$test_root/rollback-mismatch.log" 2>&1; then
    fail "rollback should refuse candidate with mismatched $mismatch before routing"
  fi
  output="$(cat "$test_root/rollback-mismatch.log")"
  [[ "$output" != *"rolled back to"* ]] || fail "rollback must not report success on mismatched $mismatch"
  assert_equals " ${ROUTED_SLOTS[*]} " " a " "routed slots on mismatched $mismatch"
  assert_equals "${#RECORDED_RELEASES[@]}" 0 "recorded releases on mismatched $mismatch"
  [[ " ${calls[*]} " == *"docker compose "*" stop app-sandbox-slot-b "* ]] || fail "stopped mismatched candidate ($mismatch)"
done

# Candidate identity changed after routing and before record_release restores active slot without recording success.
reset_calls
local_images=("$old_image")
FAKE_CONTAINER_REVISIONS[candidate-sandbox-container]="$old_sha"
FAKE_IMAGE_REVISIONS[$old_image_id]="$old_sha"
FAKE_IMAGE_REPO_DIGESTS[$old_image_id]="$old_image"$'\n'
ROUTED_SLOTS=()
RECORDED_RELEASES=()
RESTORED_ACTIVE=false
SWAP_AFTER_ROUTE=true
if rollback sandbox >"$test_root/rollback-swap.log" 2>&1; then
  fail "rollback should fail if candidate identity changed before completion"
fi
output="$(cat "$test_root/rollback-swap.log")"
[[ "$output" != *"rolled back to"* ]] || fail "rollback must not report success after candidate swap"
assert_equals "$RESTORED_ACTIVE" true "restored active slot after candidate swap"
assert_equals "${#RECORDED_RELEASES[@]}" 0 "recorded releases after candidate swap"
SWAP_AFTER_ROUTE=false
unset CANDIDATE_ID

ROUTED_SLOTS=()
RECORDED_RELEASES=()
rollback sandbox >"$test_root/rollback-ok.log" || fail 'completed a manual rollback with the syslog override'
assert_equals "$RECEIVER_READY" true 'kept the simulated receiver available after applying the rollback route'
assert_equals "$(cat "$test_root/rollback-ok.log")" "sandbox rolled back to $old_sha" 'reported rollback success for verified candidate'
assert_equals "${#RECORDED_RELEASES[@]}" 1 'recorded one confirmed rollback'
assert_equals "${RECORDED_RELEASES[0]}" "rollback sandbox a $new_sha b $old_sha $old_image" 'recorded verified rollback identity'
[[ ! -e "$ROLLBACK_OVERRIDE_FILE" ]] || fail 'removed the temporary Compose override after startup'
[[ " ${compose[*]} " != *"$ROLLBACK_OVERRIDE_FILE"* ]] || fail 'restored the retained Compose command after startup'
assert_equals "$(tail -n 1 "$STATE_DIR/rollback-attempts.tsv" | cut -f5-10)" \
  "$(printf 'manual\tsandbox\t%s\t%s\tsuccess\t0' "$new_sha" "$old_sha")" 'recorded successful manual rollback timing and identity'

printf 'PASS\n'
