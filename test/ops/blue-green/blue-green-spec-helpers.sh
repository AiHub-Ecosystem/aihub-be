# Assertions and the function extractor shared by the blue-green shell specs.
# Source it after `set -Eeuo pipefail`; it defines functions only.
source scripts/ops/blue-green/route-withdrawal.sh

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

assert_equals() {
  [[ "$1" == "$2" ]] || fail "$3: expected '$2', got '$1'"
}

assert_fails() {
  if "$@" >/dev/null 2>&1; then
    fail "expected failure: $*"
  fi
}

assert_contains() {
  grep -Fq -- "$2" "$1" || fail "$3: '$2' not found in $1"
}

assert_lacks() {
  if grep -Fq -- "$2" "$1"; then
    fail "$3: '$2' found in $1"
  fi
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
