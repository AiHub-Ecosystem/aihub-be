# Resolves only the nginx upstream selected by proxy_pass. The status script
# carries a separate copy because it is sent to the host over stdin.
resolve_nginx_upstream() {
  local config="$1" output kind value
  nginx_upstream_address=""
  nginx_upstream_blocks=()
  nginx_upstream_direct=false
  output="$(awk '
    $1 == "server" && /# aihub-slot-scrape [ab][[:space:]]*$/ {
      sub(/^[[:space:]]*#.*/, "", $0)
      value = $2; sub(/;.*/, "", value)
      scrape[name] = 1
      next
    }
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
        if (match(target, /^unix:[^:]+/)) target = substr(target, 1, RLENGTH)
        else sub(/\/.*/, "", target)
        if (target ~ /^\$/) target = defaults[target]
        if (!target) { failed = 1; continue }
        if (target in scrape) continue
        if (target in servers) {
          blocks[target] = 1
          total = split(servers[target], members, " ")
          for (i = 1; i <= total; i++) if (members[i]) found[members[i]] = 1
        } else {
          direct = 1
          found[target] = 1
        }
      }
      for (address in found) { count++; selected = address }
      if (failed || count != 1 || selected !~ /^(127\.0\.0\.1:[0-9]+|unix:[^:]+)$/) exit 1
      print "address\t" selected
      if (direct) print "direct\ttrue"
      for (name in blocks) print "block\t" name
    }
  ' "$config")" || return 1
  while IFS=$'\t' read -r kind value; do
    case "$kind" in
      address) nginx_upstream_address="$value" ;;
      direct) nginx_upstream_direct=true ;;
      block) nginx_upstream_blocks+=("$value") ;;
    esac
  done <<<"$output"
  [[ -n "$nginx_upstream_address" ]]
}

rewrite_nginx_upstream() {
  local tier="$1" target="$2" source="$3" output="$4" separator= address escaped expression block_pattern
  resolve_nginx_upstream "$source" || {
    printf 'retained %s nginx config %s has no single supported application upstream\n' "$tier" "$source" >&2
    return 1
  }
  address="$nginx_upstream_address"
  if [[ "$target" == unix:* ]]; then separator=:; fi
  local -a expressions=()
  if [[ "$nginx_upstream_direct" == true ]]; then
    escaped="${address//./\\.}"
    expressions+=(
      -e "s#(proxy_pass[[:space:]]+http://)${escaped}(/[^;[:space:]]*);#\\1${target}${separator}\\2;#g"
      -e "s#(proxy_pass[[:space:]]+http://)${escaped}(:/[^;[:space:]]*);#\\1${target}${separator}\\2;#g"
      -e "s#(proxy_pass[[:space:]]+http://)${escaped};#\\1${target};#g"
    )
  fi
  for expression in "${nginx_upstream_blocks[@]}"; do
    block_pattern="${expression//./\\.}"
    expressions+=(
      -e "/^[[:space:]]*upstream[[:space:]]+${block_pattern}[[:space:]]*\\{/,/^[[:space:]]*}/ s#(^[[:space:]]*server[[:space:]]+)${address//./\\.}([[:space:]]*;.*|[[:space:]]+[^;]*;.*)#\\1${target}\\2#"
    )
  done
  sed -E "${expressions[@]}" "$source" >"$output" || return 1
}
