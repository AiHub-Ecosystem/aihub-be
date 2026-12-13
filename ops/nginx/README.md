# Managed nginx configuration

`aihub-api.conf` and `sandbox.conf` are the AIHUB virtual hosts. The separate
`00-aihub-log-format.conf` defines their minimal access-log format in nginx's
`http` context, and `aihub-access-logrotate` bounds its local rolling log. The
mixed host file remains operator-owned and is intentionally not captured or
synced from this repository. See [the VPS runbook](../../docs/operations/deploy-vps.md#managed-nginx-configuration)
for the one-time supervised migration and helper bootstrap.

`s3-wispace-avatar-upload-limit.conf` is not an AIHUB virtual host and is not
deployed by CD. It is the reviewed fragment an operator installs into the
shared, operator-owned `s3.wispace.app` server block to bound Avatar uploads at
2 MiB (ADR-0199, #2008). See [Bounding Avatar uploads at the S3
ingress](../../docs/operations/deploy-vps.md#bounding-avatar-uploads-at-the-s3-ingress)
for installation, verification, and rollback. `test/ops/avatar-upload-limit.spec.sh`
runs it against a local nginx and a stub S3 upstream.

The operator installs `aihub-nginx-apply` as root-owned
`/usr/local/sbin/aihub-nginx-apply` and grants the deploy user one exact
`NOPASSWD` sudoers entry for that no-argument path. CD stages fixed config data
in `/var/lib/aihub-nginx-staging`; the helper manages the two AIHUB virtual
hosts, their log-format include, both AIHUB logrotate policies, and the
AIHUB-only rsyslog receiver. It creates or tightens the active log files
without truncating them, validates logrotate, rsyslog, and nginx, restarts
rsyslog only when its config changes, and restores the previous config files
on failure. The deploy script requires helper version 4 before it changes
application containers. The operator must review and install helper updates;
CD never installs or updates its own privileged helper.

The helper pins each staged logrotate and rsyslog file's SHA-256 because the
policies and service restart run as root. Changing one of those files also
requires an operator-reviewed helper update. If a later config step fails, the
helper restores its managed config files but keeps the active logs and their
restrictive permissions; it never truncates or deletes log records during
rollback.

Production and Sandbox app containers send only their JSON message payloads to
the TCP receiver on `127.0.0.1:1514`. The fixed `aihub-production` and
`aihub-sandbox` tags route to separate files; other tags are discarded. Docker's remote log cache is disabled, and each app container uses a bounded
16 MiB non-blocking buffer. A full buffer can drop new messages. `docker logs`
is therefore unavailable for these app containers; use
`scripts/ops/logs/request-log-lookup.sh` to search the local files and any
legacy `json-file` containers during migration. Rsyslog rotates each active
app log at 10 MiB to its `.1` file; the daily logrotate policy keeps two
archives. This bounds the two tiers' app-log files to about 60 MiB total, with
small threshold overshoot, when both rotation mechanisms run successfully. It
does not cap other files on the host or total disk usage. The 10 MiB threshold
reuses the existing logrotate setting and must be checked against the seven-day
source-volume sample before app logging is enabled for collection.

AIHUB access records contain the Unix timestamp, observed address, upstream
`X-Request-Id`, method, path without a query string, and status. The path is
normally `$uri`. When nginx rejects the request line before selecting a
location, the log keeps the method and path parsed from that line instead, so
the record still describes what arrived. The timestamp allows daily byte
totals to be grouped by UTC date without retaining raw lines.
Both AIHUB
hosts use `/var/log/aihub-access.log`; the shared `/var/log/nginx/access.log`
and other sites are not changed. Rotation runs daily with numeric archive
names to keep existing `.1` and `.2.gz` generations in the same retention
chain. It keeps the existing 10 MiB `maxsize` threshold and four rotated
generations; `maxage 28` removes older segments on the daily run. `ifempty`
ensures cleanup also runs when the active file is empty. A segment contains at
most one day's records, and the daily cleanup can run up to one day after a
segment reaches the 28-day cutoff, so a record expires within 30 days when the
host's daily logrotate timer is running. The four-generation count limit can
expire records sooner; the active file may exceed 10 MiB between host logrotate
runs. Date-stamped daily filenames are not enabled because they would exclude
the current numeric archives from rotation and age cleanup. The helper creates
the active file as
`root:adm` mode `0640` (or tightens those permissions without truncating it),
and logrotate preserves that mode for new active files. The rotation policy
uses `su root adm` because this host's shared `/var/log` directory is group
writable.

Both TLS server blocks carry `real_ip_header CF-Connecting-IP` and one
`set_real_ip_from` line per Cloudflare range (ADR-0086, #2416). nginx uses the
header as the caller only when the connecting peer is a Cloudflare edge, so the
directives are dormant while `api.` and `sandbox.` are DNS-only and ready for
the edge switch in #575. Keep the two lists identical:
`bun run check:cloudflare-ranges` fails CI when they differ, and the daily
`Cloudflare edge ranges` workflow fails when they drift from Cloudflare's
published lists. To update them, replace the lines in both files with
`https://www.cloudflare.com/ips-v4` and `ips-v6`, then run
`node scripts/ops/firewall/check-cloudflare-ranges.mjs --remote`.

Run `bash ops/nginx/check-gzip.sh` with nginx, logrotate, and sudo installed to
prove the access-log fields and query redaction, validate rotation syntax, and
check the two Speaking grading locations against the captured verdict fixture.
It also verifies that `/metrics` is served only through the loopback scrape
listeners and remains unavailable on both public hosts, with the Sandbox block
exercised alongside the API block, and that a forged `CF-Connecting-IP` from a
non-edge peer is ignored while an edge peer's header becomes the caller.
