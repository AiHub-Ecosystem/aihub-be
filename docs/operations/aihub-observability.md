# AIHUB host and dependency observability

This runbook covers the host, container, shared PostgreSQL, Redis, and TLS signals requested by [#474](https://github.com/AiHub-Ecosystem/aihub-be/issues/474). It leaves the separate IELTS-writing monitoring worktree untouched. The AIHUB-owned overlay runs a separate Prometheus and sends alerts to the existing Alertmanager.

## Monitoring stack recovery policy

The shared stack's non-secret source of truth is the private [aihub-monitoring-config repository](https://github.com/AiHub-Ecosystem/aihub-monitoring-config). The host's environment and mounted secret files are restored from Vault and stay outside that checkout. The clean-host runbook is below. On 2026-11-05 the owner confirmed that its rehearsal met the four-hour objective; that rehearsal predates Loki/Alloy and is not evidence for the expanded objective. Attach a new dated start/finish log and measured RTO to #237.

The monitoring data volumes are local. A lost monitoring host means complete loss of retained Prometheus, Tempo, and Loki history; this recovery plan does not restore history. Loki has no off-host backup. The tracked settings and 2026-10-27 deployment evidence show 30 days for the shared Prometheus, 35 days/2 GB for AIHUB Prometheus (ADR-0261; measured 2026-12-14), and 48 hours for Tempo. These are retention limits, not backups.

The clean-host recovery objective is four hours from declaring the monitoring host lost. Complete recovery means expected targets are healthy, rules are loaded and evaluating, Grafana and OTLP HTTPS are ready, Grafana login works, Tempo and Loki are ready, a healthy Alloy log path ships Production and Sandbox logs, and a controlled Sandbox alert reaches its configured route. A controlled post-recovery log record must be searchable and correlate by request ID to its Tempo trace and usage record. The objective excludes history restoration. The owner confirmed on 2026-11-05 that the earlier rehearsal met the old objective; it predates Loki/Alloy and does not establish this expanded RTO. #826 separately owns the monitoring-host reboot drill. The monitoring-host owner register is tracked in [#362](https://github.com/AiHub-Ecosystem/aihub-be/issues/362); the linked joint-host-loss recovery work is tracked in [#454](https://github.com/AiHub-Ecosystem/aihub-be/issues/454).

## Clean-host recovery runbook

The Loki push password is required in two host-side forms: `/etc/aihub/alloy.env` on the app host and `/etc/nginx/aihub-loki-push.htpasswd` on the monitoring host. The deployment record must identify the approved Vault record for recovering this credential before the rehearsal starts. Keep the locator in the operator's secret inventory, not in this repository.

Use the Compose files, Nginx sites, Tempo configuration, dashboards, and AIHUB Prometheus snapshot from the version-controlled monitoring repository. Restore Loki configuration, Alloy configuration, and Grafana datasource provisioning from that repository. Restore the protected environment files and mounted credentials from Vault; keep them outside the checkout with owner-only permissions. The recovery also needs the existing `monitoring` and `redis_default` Docker networks and the dependent shared-stack services that own them.

1. Start the four-hour timer when monitoring-host loss is declared. Provision the replacement host, restore SSH access and firewall policy, and point `grafana.aihubproduction.com` and `otel.aihubproduction.com` to it. Preserve the OTLP allowlist for the Production/Sandbox egress address `76.13.218.96/32`.
2. Restore the protected shared-stack and AIHUB environment files and secret files from Vault. Keep `/home/ngoc_anh/infra/monitoring/.env` and the AIHUB exporter secrets outside Git; set the files to mode `0600` and their secret directory to `0700`.
3. Clone `AiHub-Ecosystem/aihub-monitoring-config` to `/home/ngoc_anh/aihub-monitoring-config`. Keep the Compose project name `monitoring` so its named volumes attach if the old host is still available; on a truly clean host, create empty volumes and accept the history loss described above.
4. Install `nginx/grafana-otel-bootstrap.conf`, reload Nginx, and issue the two-name certificate with Certbot's webroot at `/var/www/letsencrypt`. Install `certbot/deploy-hook.sh` and verify certificate renewal is enabled.
5. Validate and start the shared stack with `docker compose --project-name monitoring --env-file /home/ngoc_anh/infra/monitoring/.env config --quiet` and the same command with `up -d`. Verify Loki readiness and the provisioned Grafana datasource UID loki.
6. From the repository's `aihub/` directory, validate and start `exporters.compose.yml` with the protected AIHUB environment file and `--profile monitoring`. This restores AIHUB Prometheus, exporters, and the restricted Production SSH tunnel. Restore its host-job cron entries and scheduled drift check from the tracked operations instructions.
7. Restore `/etc/nginx/aihub-loki-push.htpasswd` from its approved Vault record with owner `root:www-data` and mode `0640`. Install `nginx/grafana-otel.conf`, run `nginx -t`, reload Nginx, and verify the Loki push path remains restricted to `76.13.218.96/32` and requires basic authentication.
8. On the application host, restore `/etc/aihub/alloy.env` from Vault with mode `0600`. Install `alloy/config.alloy` as `/etc/aihub/alloy/config.alloy`, install `alloy/alloy.service` as `/etc/systemd/system/aihub-alloy.service`, create `/var/lib/aihub-alloy`, then run `systemctl daemon-reload` and `systemctl enable --now aihub-alloy`. Verify `systemctl is-active aihub-alloy` and that the service stays active across a restart. Reader positions are local state; on a clean app host Alloy starts at the end of current files and ships new entries.
9. Verify both HTTPS routes, Grafana authentication, Tempo and Loki readiness, all expected Prometheus targets, loaded rule health and fingerprint, certificate probes, and a searchable real AIHUB trace. Generate controlled Production and Sandbox requests. Search their log entries in Loki, follow each request ID to its Tempo trace and usage record, and confirm the local request-log lookup still works. Run the controlled Sandbox L.4 alert drill and confirm the configured notification route receives it before stopping the timer. Metrics continue to scrape Prometheus directly and traces continue to export directly to Tempo; do not route either through Alloy.

Stop the timer only after every check passes or the four-hour objective is declared missed. Record UTC start/end, elapsed RTO, restored `aihub-monitoring-config` commit, Loki/Alloy/Grafana checks, controlled request IDs and trace IDs (never credentials or log payloads), alert drill result, and gaps in the dated rehearsal record. Explicitly state that all Loki history from the lost host is unrecoverable because there is no off-host backup. Attach the record to #237 and link this runbook section from #454. Keep #1907 open until a timed clean-host drill passes; this procedure is not rehearsal evidence.

## Centralized log pipeline

ADR-0190 accepts Loki on the monitoring host and Alloy on the Production/Sandbox
application host. Alloy's collection boundary is the AIHUB app containers and
AIHUB-specific Nginx access logs only. Loki and the Grafana datasource are
operator-only; no customer access or per-Organization dashboards are part of
this decision. Traces continue directly to Tempo.

Use Loki as the primary historical search path. Keep
`scripts/ops/logs/request-log-lookup.sh` as the local fallback for the
Production/Sandbox app files, legacy `json-file` containers during migration,
deploy snapshots, and AIHUB Nginx files. Follow the request ID from a Loki log
line to the matching Tempo trace and usage record. The local app sink accepts
only the Production and Sandbox tags over loopback, preserves each JSON message
payload, and discards other tags. Daily rotation uses a 10 MiB threshold,
`maxage 28`, and two rotated files; size and generation bounds can expire logs
sooner. Docker caches are disabled, so `docker logs` does not read app output.
Blue-green snapshots are limited to 20 MB and the previous 24 hours for legacy
`json-file` containers; the daily monitored prune job removes records by their
embedded Docker timestamps after 28 days. With that daily job and the host
logrotate timer running, all local app records expire within 30 days.

A read-only host check on 2026-11-14 confirmed managed host-helper version 2,
the loopback app syslog receiver, all four Production/Sandbox app service
configurations on the receiver, and the daily logrotate timer. The local rsyslog
files had only partial-day data. Deployment reports on #1905/#1906 dated
2026-11-16 subsequently recorded searchable Sandbox, Production, and Nginx
records, with 720-hour Loki retention. Those reports also recorded provisional
resource caps and outstanding sizing, alert, full-disk, container-replacement,
and usage-correlation evidence. The fresh Sandbox check below confirms the
request-ID lookup path on 2026-11-30. Check #1904/#1905/#1906 for the remaining
acceptance evidence. Record the seven-day volume measurement, derived 30-day
storage needs, approved CPU/memory/disk caps, and full-disk behavior in the
private monitoring configuration repository under ADR-0190. Keep all credentials
in Vault. Loki history is stored solely on the monitoring host and is lost
with that host.

### Find the observed caller by request ID

Use the AIHUB-generated `X-Request-Id` returned for the individual upstream
attempt. A retry receives its own identifier. Operator access to the Grafana
Loki datasource (`uid=loki`) is required. Choose the UTC interval containing the
request and query the application and ingress files separately. Use the
following Sandbox queries with the request ID being investigated.

```logql
{deployment="aihub-app-host", filename="/var/log/aihub-app-sandbox.log"}
  |= "req_01ARZ3NDEKTSV4RRFFQ69G5FAV"
  | json | __error__=""
  | request_id="req_01ARZ3NDEKTSV4RRFFQ69G5FAV"
  | event="request_completed"
```

```logql
{deployment="aihub-app-host", filename="/var/log/aihub-access.log"}
  |= "req_01ARZ3NDEKTSV4RRFFQ69G5FAV"
  | json | __error__=""
  | request_id="req_01ARZ3NDEKTSV4RRFFQ69G5FAV"
```

For Production, select `/var/log/aihub-app-production.log`. The shared
AIHUB-specific Nginx stream contains requests for both tiers, and its observed
`tier="production"` label also covered the Sandbox probe on 2026-11-30. Select
that stream by filename and exact request ID. Record the actual selector,
UTC interval, query, and access used in the investigation.

Read `client_ip` and `client_ip_source` from the completion event, then compare
the address with Nginx `client_ip` and the independently established backend
egress. Compare parsed IP values, accounting for compressed/expanded IPv6 and
IPv4-mapped IPv6 representations. For example, Python's standard-library
`ipaddress.ip_address` parses both families and `IPv6Address.ipv4_mapped`
identifies the corresponding IPv4 value. Keep full address precision for this
comparison. ADR-0203 defines IPv6 `/64` grouping for authentication counters.

`nginx` attributes the caller through the trusted ingress hop. A guarded
`customer_web_bff` event records the observed BFF address. `direct_peer`
identifies a socket peer and needs its own topology evidence. A signature or a
shared BFF client secret establishes the asserting Organization or credential
holder. Identifying a particular backend instance requires additional evidence.
An address may represent shared NAT, VPN, or proxy egress.

When Loki is unavailable, use an account with existing read access to the
AIHUB log files and deployment snapshots, plus non-interactive Docker access for
legacy containers. App files are `syslog:adm` and Nginx files are `root:adm`,
mode `0640`. From the AIHUB deployment checkout, run:

```sh
./scripts/ops/logs/request-log-lookup.sh req_01ARZ3NDEKTSV4RRFFQ69G5FAV
```

The diagnostic output includes application route/status/outcome, `client_ip`
and `client_ip_source`, and Nginx method/path/status and `client_ip`. It reads
the existing fields from active/rotated files, retained snapshots, and legacy
Docker logs. A completed search with a missing record exits `1`. Incomplete
access, source parsing, or address/source evidence produces exit `2`.
Usable route diagnostics remain visible when an address field is absent or
unsafe to print. Preserve the permissions of source files and treat the output
as personal data. Record only sanitized findings on GitHub.

The release gate's `verify` mode emits PASS/FAIL and requires
`client_ip_source=nginx` with textually equal application/Nginx addresses. Use
the diagnostic output and parsed-address comparison for guarded BFF calls and
equivalent IP spellings.

### Follow the request back to a visitor

Start from the exact AIHUB request ID and find the originating backend's
recorded mapping from that upstream attempt to its incoming request. Include
every retry's returned ID. Then inspect its retained ingress/application
evidence for the visitor address, recording the store, observation point,
forwarding trust, permissions, and retention. Time proximity or a common
backend egress alone cannot establish the mapping.

Customer Web forwards Nginx-overwritten `X-Real-IP` as
`X-AIHUB-End-User-IP` after BFF authentication. #436 recorded completion on
2026-10-13. Auth uses the BFF-forwarded visitor IP for selected rate limits,
while completion logs record the observed BFF address. The reader checks
IP-literal syntax with `isIP()`. #622 tracks routable-address validation. The
current Signed User Assertion contract consumes End-User ID through `sub` and
has no IP claim. Customer-supplied address evidence remains attributable to the
Organization supplying it.

Record the investigation's evidence gap using the applicable outcome below.

- **Missing correlation mapping** when the backend has no recorded link from
  this AIHUB request ID to its incoming request.
- **Unrecorded address** when the incoming request is identified but its
  visitor address was never retained.
- **Expired evidence** when the identified source's retention removed the
  required record.
- **Inaccessible evidence** when the source is identified but operator access
  is unavailable.

Customer Web's reviewed `postAihubWebSession` helper and login handler do not
retain the returned AIHUB request ID or a mapping to the incoming request.
That source observation alone does not establish the deployed ingress's
logging behavior. Obtain its evidence and version before concluding whether
a visitor lookup is available.

Every AIHUB log copy, including Loki, local files, legacy Docker logs, deploy
snapshots, and investigation exports, has a 30-day maximum under ADR-0190.
Size limits can remove records earlier. Record originating-backend retention
separately. A follow-up adding visitor evidence must specify its source identity,
routes/outcomes, validated input boundary, precision/purpose, access, and
retention for each copy. Identify amendments to ADR-0081/ADR-0093 and inventory
A8, plus the assertion ADRs for a signed claim. BFF-forwarded logging depends
on #622 and needs the relevant logging/redaction coverage tracked by #620.

### Evaluation evidence for #2088

On 2026-11-30 at 06:09:11 UTC, a diagnostic client on the monitoring host used
the existing internal Sandbox-probe credential to call
`POST /v1/sandbox/assertions`. The response had the expected status `200` and
`X-Request-Id` of `req_01M8NH4P1ZB4JX9VACJ8C56SJA`. Both API tiers reported
revision `e59e6e1`, healthy with readiness `200`. The client discarded the
credential-bearing response without reading or storing it. The flow stopped
after assertion minting. The topology was monitoring-host egress, public Sandbox
Nginx, then the Sandbox application.

Using datasource `loki`, selector `{deployment="aihub-app-host"}`, UTC window
06:08:00–06:12:00, and an exact JSON `request_id` filter returned one Sandbox
completion event and one Nginx access record. The application source was
`nginx` and both statuses were `200`. Both caller addresses matched the backend
egress, independently observed before the request. Running the updated local
lookup over SSH, without installing it on the host, also found both records
and matched both addresses, exit `0`. Address comparisons remained in process,
with only their sanitized outcomes recorded here.

The initial probe established authenticated caller lookup. The controlled
visitor-backed evaluation subsequently ran on 2026-11-30, 09:30:29–09:30:39 UTC,
against Sandbox API revision `5369f102eea4a1ffea424606683e456f87437b03`.

The BFF preview from #2008 still pointed to Sandbox on loopback port `3102`,
with build ID `aac5521e92e41d499cd16d97ca5ead9beada36a4`. CD had removed its
public `/app` route. For the evaluation, the operator temporarily exposed only
the login POST and an ephemeral test-backend path through Sandbox Nginx,
allowlisted to the monitoring-host visitor. The login location used the existing
preview snippet's forwarding directives. Nginx overwrote incoming `X-Real-IP`
and `X-Forwarded-For`, including deliberately supplied documentation-address
values. The configuration was restored byte-for-byte after the calls.

The visitor's public egress was established through an independent HTTPS echo
before the calls. The BFF's pre-call TCP socket source to Sandbox matched its
Docker network address. This co-located BFF reaches host Nginx through the
Docker bridge, so its observed caller is a private container address. The test
backend's separate external egress observation matched the source address of
its actual API sockets. All address comparisons used parsed IP values, including
IPv4-mapped IPv6 normalization. Raw addresses are omitted from this record.

| Controlled flow                                                      | AIHUB request ID                 | Expected and observed result                                                                             |
| -------------------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------- |
| BFF password login, `POST /v1/auth/web-sessions`                     | `req_01M8NWNEBVK9XWYBSNRD3GVXFS` | `401 AUTH_CREDENTIALS_INVALID` for a nonexistent test identity, with BFF `303` to the invalid-login page |
| Visitor-backed backend, `POST /v1/sandbox/assertions`, first attempt | `req_01M8NWNF69GQYAQXAGNCWS19Z8` | API-key authentication and assertion minting returned `200`                                              |
| Same incoming backend request, deliberate second upstream attempt    | `req_01M8NWNFDCDJ9RGA5TZA1EQ0B3` | A separate AIHUB request ID and `200`                                                                    |

The BFF observer identified the sole matching completion event using the
controlled interval, route, independently known socket source, and exact
150-byte upstream request length. BFF ingress recorded the independently known
visitor, with an empty upstream request-ID field. Response and container-log
inspection classified the AIHUB request-ID mapping as unavailable. Source
inspection of the deployed auth helper chunks confirmed the correlation gap. Operational
lookup therefore reports **missing correlation mapping** for this BFF flow.
The experiment's isolated observation supplies the evaluation request ID.

The operator-owned customer-like backend received one visitor request and
recorded each returned AIHUB request ID against incoming request
`0d25647c-14fe-4ce2-80f6-a1a7a4c36211` and the Nginx-observed visitor address.
Its mode-`0600` JSONL ledger held both attempts, so visitor lookup was available
for each ID during inspection. The ledger was deleted at evaluation cleanup.
It was outside Alloy collection and accessible to its SSH account and root.
Both assertion response bodies were discarded unread, and the flow ended
before grading or billing. A customer-operated equivalent needs its own
attributable mapping, authorized access, and stated retention.

Fresh Loki lookup used operator access to datasource `loki`, UTC interval
09:29:30–09:31:30, and selector
`{deployment="aihub-app-host", filename=~"/var/log/(aihub-app-sandbox|aihub-access)\\.log"}`,
followed by exact JSON `request_id` filtering for the three IDs above. Each ID
returned a completion event and an AIHUB Nginx access record. Parsed caller
addresses matched the independently known backend sources. The BFF source was
`customer_web_bff`, and both mint attempts used `nginx`. A separate auth failure
event and mint audit events were also present.

AIHUB copies retain the 30-day maximum and existing size limits described
above. The originating preview's container stdout uses size-only rotation with
three 10 MiB generations. Its per-request mapping was unavailable for this
probe. Its ingress evidence was in the AIHUB-specific Nginx file with the
AIHUB retention policy. Reading local files requires the existing operator
account's log access, and container inspection requires its Docker capability.
After cleanup, both API tiers remained healthy on the expected revision,
with `/health` and `/ready` returning `200`, zero restarts, and zero error-like
lines since startup.

The evaluation decision is to **adopt the existing caller lookup and
source-backend evidence paths** and **decline additional AIHUB visitor-IP fields
or signed IP claims**. Caller evidence is available for both flows. Visitor
evidence depends on the originating backend's mapping, with an explicit BFF
correlation gap and a working controlled-backend example. Additional logging
requires a concrete investigation need and the scoped follow-up requirements
above. #1905/#1906's broader remaining criteria are tracked separately.

## Grafana and OTLP HTTPS routes

The deployed HTTPS routes are `https://grafana.aihubproduction.com` and `https://otel.aihubproduction.com/v1/traces`. Grafana requires login; anonymous access and sign-up are disabled. OTLP accepts only the shared Production/Sandbox egress `76.13.218.96/32`, and Nginx returns 404 for other OTLP paths. The SAN certificate covers both names, Certbot renewal is enabled, and the certificate-expiry probes are provisioned. Grafana and Tempo container ports remain bound to loopback.

- `grafana.aihubproduction.com` terminates TLS at the monitoring host's existing Nginx and proxies to Grafana on `127.0.0.1:3100`. Keep Grafana login required, with anonymous access and sign-up disabled.
- `otel.aihubproduction.com/v1/traces` terminates TLS and proxies only the OTLP/HTTP traces route to Tempo's private receiver. Allow only the fixed Production egress IP, which also carries Sandbox traffic; deny other sources. Do not publish Tempo's receiver port directly.

Keep these virtual hosts, TLS renewal, source-IP allowlists, and both certificate probes in the dedicated monitoring configuration repository. The fixed Production/Sandbox egress is `76.13.218.96`; update the allowlist if that source changes. A real Sandbox trace has been verified through the HTTPS OTLP endpoint.

Production and staging refuse a non-empty `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` whose scheme is not `https:`. Local development and tests can still use an HTTP collector. If the deployed egress address changes, update the allowlist before recreating `app` and `app-sandbox`; a valid URL alone does not prove receiver delivery.

## Trace delivery

When tracing is enabled, `/metrics` exposes the label-free counters `aihub_otel_export_failures_total` and `aihub_otel_dropped_spans_total`. The first counts failed OTLP batches; the second counts spans in failed batches and spans dropped when the bounded OpenTelemetry export queue fills. The production image enables the SDK's queue-full self-observation and bridges it into the application registry every five seconds. A failed receiver produces one safe warning log until an export succeeds; the log contains no endpoint, response body, or span data.

The app adds bounded resource attributes `deployment.environment` and `deployment.environment.name` from `AIHUB_RUNTIME_DATABASE_SCOPE`; Tempo's span-metrics generator includes the latter as the `deployment_environment_name` label and remote-writes samples to AIHUB Prometheus. `AIHUBTraceReceiverNotReceiving` matches Production or Sandbox customer-operation requests to received spans from that same tier. It excludes `operation="unmatched"`, so health checks and scrapes alone are quiet; no customer-operation traffic is also a no-alert case. Export failures and dropped spans have separate per-tier alerts, so partial loss is visible even while other traces still arrive.

When it fires, check the app's OTLP failure/drop counters and safe outage log first, then DNS/TLS and the source-IP allowlist for `otel.aihubproduction.com`, Tempo receiver readiness, and the metrics-generator remote-write path. Confirm recovery with a new searchable `service.name=aihub-be` trace; exporter success alone is not proof of delivery.

`/metrics` also exposes `aihub_speaking_audio_url_rejected_total{reason}` for
Speaking `grading-json` audio URL policy refusals. That route is retired
(ADR-0292), so the counter no longer grows. Its bounded reasons are
`malformed`, `traversal`, `foreign_tenant`, and `unapproved_bucket`; it carries
no Organization ID, URL, or object-key label and is separate from the
admission-only `aihub_rejected_total`.

`/metrics` also exposes `aihub_idempotency_unstored_results_total{reason}` for
results the AI Service returned that completion storage gave up on
(ADR-0256, #498). Its bounded reasons are `foreground_retries_exhausted`,
`background_retries_exhausted`, and `mark_failed_failed`; the last means the
row was also left `pending`, which needs investigation rather than waiting
for expiry. Each increment logs `idempotency_result_unstored` with the
reason, request ID, and operation only — never a result body or an
idempotency key.

`aihub_auth_web_session_client_secret_failures_total` has no labels and counts
every Web Session client-secret refusal (#437 TM-04); see
[Web Session client-secret rejections](#web-session-client-secret-rejections).

## Existing collectors audited

| Service             | Existing behavior                                                                                                                                                                                             | AIHUB Prometheus coverage                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `dashboard_backend` | Its FastAPI source has no `/metrics` route. `alerts_checker.py` runs application-level checks over `llm_usage_logs` for error rate, request spikes, latency, and daily cost, and sends Discord notifications. | No duplicate application alerts; #237 owns application metrics.                                                                            |
| `s3-vps-watchdog`   | Every 60 seconds it checks the SeaweedFS filer, S3, a public object, and the `s3.wispace.app` certificate; it exposes only loopback `/healthz` on port 9909.                                                  | No Prometheus metrics. Blackbox exports scheduled certificate samples for all five agreed hostnames so expiry can use the #474 alert rule. |

## Scrape path

```mermaid
flowchart LR
  Prom[AIHUB Prometheus on monitoring host]
  Net[Existing private monitoring Docker network]
  Mon[Monitoring node exporter and private Redis/blackbox exporters]
  Tunnel[Restricted SSH local forwards]
  Prod[Loopback node, cAdvisor, and PostgreSQL exporters on Production]
  AM[Existing Alertmanager]
  Public[Nine public AIHUB/asset TLS targets]
  Prom --> Net
  Net --> Mon
  Net --> AM
  Prom -->|172.27.0.1:19100-19104| Tunnel
  Tunnel -->|SSH, fixed loopback destinations| Prod
  Prod -->|loopback Nginx metrics listeners| App[Production and Sandbox app slots]
  Prom -->|blackbox TLS probes every hour| Public
```

The `monitoring` Docker network is the existing `172.27.0.0/16` bridge; its observed gateway is `172.27.0.1`. AIHUB Prometheus reserves `172.27.0.12` on that bridge so the host firewall can allow only this scraper. On the monitoring host, UFW allows TCP from `172.27.0.12` through the `monitoring` bridge to `172.27.0.1:9100` and `172.27.0.1:19100-19106`; its default-deny input policy blocks other sources. No exporter on the monitoring host publishes a host port. Prometheus publishes only `127.0.0.1:9094`; operators reach it with an SSH local forward. #237 owns the shared monitoring stack's configuration source and clean-host recovery, with non-secret configuration versioned in the private monitoring repository. If this Docker network is recreated or its subnet changes, update the reserved address and matching firewall rules before restarting AIHUB Prometheus.

On Production, node_exporter listens on `127.0.0.1:9100`, cAdvisor on `127.0.0.1:19101`, postgres_exporter on `127.0.0.1:9187`, redis_exporter on `127.0.0.1:9121`, and Nginx exposes app metrics on loopback ports `19103` (Production) and `19104` (Sandbox). redis_exporter joins the `backend` network, because `redis-production` and `redis-sandbox` publish no port, and publishes only that loopback port (ADR-0245). Those Nginx listeners proxy `/metrics/slot-a` and `/metrics/slot-b` to their own deployment slot and the exact `/metrics` path to the routed slot; all other paths return 404. Prometheus scrapes only the two slot paths, as described in [Per-slot application scrape](#per-slot-application-scrape). Public API and Sandbox listeners continue to return 404 for `/metrics`. The restricted key's `authorized_keys` `permitopen` list must allow only the approved loopback destinations `9100`, `19101`, `9187`, `19103`, `19104`, `19105`, and `9121`. The monitoring-host tunnel binds the forwards to `172.27.0.1:19100-19106`, with `19106` forwarding to `9121`. The SSH host key is pinned in a separate `known_hosts` file.

### Per-slot application scrape

Prometheus scrapes each deployment slot as its own target (#2313). Jobs `aihub-production-app` and `aihub-sandbox-app` each have two targets on the existing forward, one per slot, labelled `slot="a"` or `slot="b"` and read through `/metrics/slot-a` or `/metrics/slot-b`. The `aihub_api_slot_*` and `aihub_sandbox_slot_*` upstreams in the tier policies name their own slot whichever slot serves traffic: the blue-green deploy renders each from its `# aihub-slot-scrape` marker at every cutover and rollback, with the slot's port, or with its socket once `AIHUB_SOCKET_DIR` is set (a slot with no container yet gets its future socket). Their `max_fails=0` parameter keeps them out of the deploy scripts that read the active upstream, which match only a bare `server ADDRESS;` line, and `ops/status.sh` skips every upstream whose server line carries the marker.

This keeps each process's cumulative series apart through candidate startup, cutover, a failed-smoke rollback, drain and replacement:

- **Rollback:** a process restored to traffic keeps its own counter history. The routed `/metrics` path used to splice the old process's value into the candidate's series, so an A to B to A rollback raised `AIHUBEmailDeliveryTerminalFailure` with no new failure. No scrape job reads `/metrics` any more; it stays for manual checks and for a Prometheus that has not yet loaded the slot targets.
- **Drain:** a process still finishing HTTP or background work after traffic switches stays scraped, so its later failures count. Rules apply `rate` or `increase` to each slot's series before they aggregate; the current rules already do, and new rules must keep that order.
- **Replacement:** two processes running at the same time are always in different slots. A new process in the same slot, the same release or not, starts its counters at 0, which Prometheus reads as a counter reset, not as new events.

A slot with no running process answers `200` with only `aihub_scrape_slot_process_unavailable 1`. An expected stopped or not-yet-started slot therefore keeps `up=1` and pages nothing. `up=0` on a slot target means the Nginx listener, the forward or the tunnel is gone, and `AIHUBMonitoringTargetDown` pages for it. A routed slot that stops answering is caught by `AIHUBEdgeProbeFailed` on its public `/health`. The listeners stay on Production loopback behind the same restricted forwards, ports and firewall rules, so the monitoring boundary is unchanged.

The final-scrape boundary is one scrape interval (30 seconds): an increment a process records after its last successful scrape, just before it exits, is never observed. The drain budget in ADR-0085 keeps a draining process scraped while it works, but this last interval is an accepted loss, not an alert.

The live target count stays within ADR-0085's overlap: each tier has two slot targets, and at most two processes per tier (three application containers in all) emit series at once. Active application series are the per-process series count times the processes running in that tier: the same as before outside a rollout, at most twice it during overlap. Retained series over the 35-day window are at most twice the per-process count per tier, one set per slot, because the only new label, `slot`, has two values derived from the deployment lifecycle. Read both with `count by (job, slot) ({job=~"aihub-(production|sandbox)-app"})` and `prometheus_tsdb_head_series` after rollout.

Roll the change out in this order. Deploy the application first, so both tier policies carry the slot paths, then publish the Prometheus and Sandbox target files as in [Alert rule changes](#alert-rule-changes). Loaded the other way round, the slot targets read `404` and page as down. Adding the `slot` label starts every application series once; the old unlabelled series go stale and the new ones begin at their current value, which `increase` does not count. Until every retained release carries the slot paths, a rollback to a policy rendered before #2313 has no slot paths, so the slot targets of that tier read `404` until the next deploy renders the template.

On the monitoring host, node_exporter listens on `172.27.0.1:9100`. Blackbox exporter has no published port and join only their required private Docker networks. The certificate job probes `api.aihubproduction.com`, `sandbox.aihubproduction.com`, `aihubproduction.com`, `www.aihubproduction.com`, `grafana.aihubproduction.com`, `otel.aihubproduction.com`, `s3.wispace.app`, `api-ielts-writing.aihubproduction.com`, and `api-ielts-speaking.aihubproduction.com` once per hour.

Run the PostgreSQL exporter as the Production host's unprivileged account, and the Redis exporter and SSH tunnel as the monitoring host's unprivileged account. Set `AIHUB_PRODUCTION_UID_GID` and `AIHUB_MONITORING_UID_GID` to the corresponding numeric `id -u:id -g` values so each process can read its mode-0600 secret without running as root.
The SSH tunnel image creates a passwd entry for that monitoring UID/GID because OpenSSH requires one when run under a numeric account.

## Resource ceilings

| Host       | Services                                                                 | Memory ceiling | CPU ceiling |                          Persistent metrics |
| ---------- | ------------------------------------------------------------------------ | -------------: | ----------: | ------------------------------------------: |
| Production | AIHUB app container                                                      |        768 MiB |    1.50 CPU |                                        None |
| Production | node_exporter, cAdvisor, postgres_exporter                               |        384 MiB |    0.45 CPU |                                        None |
| Monitoring | Prometheus, node_exporter, Redis exporter, blackbox exporter, SSH tunnel |        512 MiB |    0.70 CPU | 2 GB TSDB retention-size budget and 35 days |

Memory/CPU are hard container ceilings approved for this rollout. The app exports `aihub_process_cpu_seconds_total`, a label-free counter of Node process user and system CPU seconds; its five-minute rate is CPU cores. `AIHUBProcessCpuNearLimit` warns when one Production or Sandbox process sustains 1.2 CPU (80% of the 1.5 CPU ceiling) for five minutes, matching the capacity benchmark's headroom threshold. It measures the Node process, not aggregate host CPU. TSDB retention size bounds stored blocks but is not a filesystem quota; WAL can add disk usage. The disk budget for AIHUB Prometheus is 2 GB plus its WAL (ADR-0261); `AIHUBHostDiskAbove80Percent` remains the filesystem guard. On 2026-12-14 the TSDB held 424 MB for about 14 days (about 30 MB per day) against a 512 MB cap, and the root filesystem was 96 GB with 36 GB free. Record observed `docker stats` and host memory/disk before considering the budget satisfied.

<a id="prometheus-retention"></a>

### Prometheus retention

`prometheus-aihub` runs with `--storage.tsdb.retention.time=35d` and `--storage.tsdb.retention.size=2GB` (ADR-0261, #1960). The time limit is the 30-day SLO window plus five days of margin. The size budget is about twice the projected 35-day size and is a guard, not a target: if it is reached, Prometheus deletes the oldest blocks early, which shortens the measured window and makes an objective read "at target" on partial data. That event is therefore alerted, not silent: `prometheus-aihub` scrapes itself as job `aihub-prometheus`, and `AIHUBPrometheusRetentionBySize` (warning) fires when `increase(prometheus_tsdb_size_retentions_total[1h]) > 0`. Until the raised retention fills the full window (about 16 days after deployment), objectives report unknown — see the coverage query in [the SLO document](slo.md#coverage).

## Secrets and data boundaries

Store monitoring credentials in Vault and provision host-side files under `~/aihub-monitoring/secrets` of the operator account, outside the checkout, with owner-only directory access. Compose files contain file paths only.

PostgreSQL uses a dedicated `aihub_monitoring` login that can execute one fixed `SECURITY DEFINER` function owned by `aihub_admin` and read the fixed aggregate `operator_redis_failures` rows. The function returns aggregate connection and lock counts plus `aihub`/`aihub_sandbox` sizes and transaction durations; the table contains only a bounded seam and total. It exports no SQL text or per-role activity and grants neither `pg_monitor` nor `pg_read_all_stats`. The postgres_exporter `v0.20.1` query extension is deprecated upstream; keep the image pinned and replace this compatibility path before upgrading past its support.

Application auth security events use the five fixed names in the observability
inventory and emit one structured JSON line per request-path event, with
request ID, occurrence time, and account ID when known. The recorder uses an
info-level child logger, so these lines remain emitted with `LOG_LEVEL=warn`,
`error`, `fatal`, or `silent` without lowering the root logger or changing
other log levels. Event lines omit email, passwords, raw tokens or hashes,
session cookies, raw IP addresses, and request bodies.

Each AIHUB Redis has an `aihub_exporter` user with only `PING`, aggregate `INFO`, `CLIENT SETNAME`, `LATENCY LATEST`, and `MEMORY STATS`. Key-reading and `CONFIG` commands are denied. The exporter reads a JSON file mapping each `redis://aihub_exporter@<instance>:6379` URI to its password, and Prometheus scrapes each instance through `/scrape?target=`. The memory alert compares each instance with its own `maxmemory`.

## Deploy and validate

Keep the Compose file, Prometheus config/rules, blackbox config, PostgreSQL aggregate query/function, and statement installer/report under `~/aihub-monitoring` of the operator account on each host. Keep `.env` and secret files outside that directory's tracked source if it is a checkout; set directory/file permissions before starting containers.

After migration `0051_operator_redis_failures` is applied to the shared `aihub` database, apply [`operator-redis-failures.sql`](../../ops/monitoring/operator-redis-failures.sql) there as the database owner. Copy the updated `postgres-queries.yml` to the Production monitoring directory and recreate only `postgres-exporter` to load the query. This counter is shared by the one-shot Operator CLIs against the control-plane database; do not install the grant in `aihub_sandbox`.

On Production, set `AIHUB_METRICS_BIND_IP=127.0.0.1`, `AIHUB_POSTGRES_EXPORTER_URI=127.0.0.1:5434/aihub?sslmode=disable` (the loopback port `aihub-postgres` publishes, ADR-0246), the secret-file path, and `AIHUB_HOST_JOB_METRICS_DIR` to the operator's `~/.aihub-host-job-metrics` (absolute path). On the monitoring host, point `AIHUB_HOST_JOB_METRICS_DIR` at an empty directory. Set `AIHUB_REDIS_EXPORTER_PASSWORD_FILE` to the exporter password map, owned by the Production account with mode `0400`. Enable `production` and `container-metrics` profiles. On the monitoring host, set `AIHUB_METRICS_BIND_IP=172.27.0.1`, the restricted SSH identity, and its pinned host key; enable the `monitoring` profile. The `.env` file on each host must satisfy Compose interpolation for the complete file, including fields for inactive profiles.

Before the tunnel starts, update the restricted key's `permitopen` entries and the monitoring-host UFW rule for forwarded ports `19103` and `19104`. Keep `sandbox-targets/targets.yml` aligned with `AIHUB_SANDBOX_ENABLED`: leave its two slot targets in place when Sandbox is enabled, and replace its contents with `[]` while Sandbox is disabled. Prometheus watches the mounted directory and updates the target set without a restart. Start Production exporters and monitoring-host node/blackbox exporters first. Verify their loopback or private-network `/metrics` endpoints. Start the restricted SSH tunnel and check all five forwarded endpoints when Sandbox is enabled, or the four active endpoints when it is disabled. Verify `curl http://127.0.0.1:19103/metrics/slot-a` and `/metrics/slot-b` on Production: the serving slot returns application metrics and a stopped slot returns only `aihub_scrape_slot_process_unavailable 1`. Verify other paths on that port return 404. When Sandbox is enabled, check the same paths on `19104`. Check both public API hosts still return 404 for `/metrics`. Start `prometheus-aihub` last so the initial target set is available before alert evaluation.

Run the repository config checks before rollout:

```sh
bun run test:monitoring-config
bun run check:monitoring-config
```

On each host, also render the exact `.env` and profiles with `docker compose ... config`. On the monitoring host, run `promtool check config` and `promtool check rules` using `prom/prometheus:v3.13.4`; check the blackbox config with its pinned image. Do not touch the separate monitoring worktree.

Inspect `http://127.0.0.1:9094/api/v1/targets` through SSH. Every `aihub-*` target must be `UP`. Confirm samples for:

```promql
node_uname_info{job=~"aihub-(production|monitoring)-node"}
container_memory_usage_bytes{job="aihub-production-containers",name=~"aihub.*"}
aihub_postgres_snapshot_value{job="aihub-postgres",metric="connections_total"}
aihub_redis_unavailable_total{job="aihub-postgres",seam="api_key_cache_invalidation_revoke"}
redis_memory_used_bytes{job="aihub-redis"}
redis_commands_duration_seconds_total{job="aihub-redis"}
probe_ssl_earliest_cert_expiry{job="aihub-certificate-expiry"}
probe_success{job="aihub-edge-health"}
aihub_host_job_last_success_timestamp_seconds{job="aihub-production-node"}
aihub_email_outbox_oldest_queued_age_seconds{job=~"aihub-(production|sandbox)-app"}
aihub_email_delivery_cancelled_timestamp_seconds{job=~"aihub-(production|sandbox)-app",reason="credential_expired"}
```

`aihub_redis_unavailable_total` also appears on the Production and Sandbox app
targets for request-path failures. Combine CLI and app samples with
`sum by (seam) (rate(aihub_redis_unavailable_total[5m]))`; the sources are
disjoint because only Operator CLI failures are persisted by PostgreSQL.

Also confirm the Postgres scrape exposes only the custom aggregate families and the Redis exporter has no key/config access. cAdvisor's read-only Docker and containerd sockets still give it root-equivalent runtime API access; its metric relabel filter keeps only container names beginning `aihub`.

From a workstation outside both hosts, probe `9100`, `9115`, `9121`, `9187`, `9094`, and `19100-19104` on both hosts. All must be closed or filtered while the host remains reachable. A `closed` result is valid for the loopback Prometheus UI; its operator access is through SSH. Ports `19103` and `19104` bind only to Production loopback and are reachable to Prometheus through the restricted SSH forwards.

Compare per-container `docker stats` and `free -m`/disk use with the ceilings above before and after rollout. Record the values and check that no unrelated container restarted. Certificate target configuration is hourly; verify a new sample on a later scrape as well as the initial sample.

## Alert thresholds and routing

The rule slice for this issue is listed in the [host, app, and dependency alert catalog](alert-catalog.md), a scoped contribution to #412, not completion of the full #412 catalog. The existing Alertmanager currently routes `warning` to `discord-warning`, and `critical` to `discord-critical`, Pushover, and Telegram. Disk 80%, PostgreSQL connections 80% of measured `max_connections`, and certificate expiry within 14 days are issue-defined thresholds. The app CPU alert uses the capacity benchmark's 80% operating threshold. The five-second clock bound, memory below 10%, Redis memory above 80% of the observed bound, Redis mean command latency above 100 ms, restart loop, and failed-probe severity are proposals for the #412 review. The owner approved collector and resource scope; this does not approve a general paging policy.

The Redis threshold is static because its exporter is explicitly forbidden from calling `CONFIG`. The target-down alert covers every `aihub-*` scrape job. Do not claim alert delivery has been exercised unless it was deliberately tested through the configured receiver route.

### Host disk

Use the `AIHUBHostDiskAbove80Percent` series to identify the host and mountpoint; confirm the filesystem with `df -h` over SSH before cleanup or expansion. Do not delete files from another service's data directory.

### Host memory

Use `AIHUBHostMemoryPressure` and `node_memory_MemAvailable_bytes`; compare with `free -m` and container usage before restarting a service.

### Host clock

Use `node_timex_offset_seconds` and `node_timex_sync_status` for Production and monitoring. `AIHUBHostClockUnsynchronizedOrOffsetAboveBound` warns when synchronization is lost or absolute offset exceeds the proposed five-second bound for one minute. Five seconds is below the 30-second TOTP step and the 60-second JWT/assertion skew allowance. Confirm the host's time-service state before changing its configuration; #412 owns the final alert-policy review.

### Containers

Use the cAdvisor `name` label to identify the affected `aihub...` container, then inspect `docker stats`, `docker ps -a`, and that container's restart history. cAdvisor has no stopped-container history, so its OOM/restart series are not a complete event log.

`AIHUBContainerRestartLoop` reads the Production cAdvisor job, `aihub-production-containers`. An OOM kill of a Production container fires `AIHUBContainerOOMKilled` from the [container watchdog](container-watchdog.md#oom-kill), not a cAdvisor rule.

**Known gap (#1962):** nothing alerts on an OOM kill or a restart loop of the monitoring host's own containers: Prometheus, Grafana, Tempo and Alertmanager. The monitoring host runs the `monitoring` profile only, so no cAdvisor there produces those series. `AIHUBHostMemoryPressure` still covers that host's memory. Before enabling cAdvisor on it, add its scrape job and rules together, and apply the Docker Engine API containment criterion of [#474](https://github.com/AiHub-Ecosystem/aihub-be/issues/474) to that instance.

### Process CPU

`AIHUBProcessCpuNearLimit` fires per Production or Sandbox target when the rate of `aihub_process_cpu_seconds_total` is at least 1.2 cores for five minutes. Check the `job` and `instance` labels, compare with event-loop lag and request load, and inspect recent workload or deployment changes. The signal measures Node process CPU; use `docker stats` to inspect the whole container.

`aihub_process_pressure_event_loop_cpu_cores` is a label-free histogram with one observation for each approximately one-second process-pressure sample at or above the configured event-loop enter threshold, including count-only mode and samples that do not start a pressure episode. Each value is process CPU used over that interval as a fraction of one core: `0.01` is one percent of a core and `1` is one full core. It measures AIHUB's Node process, not host CPU or CPU steal. These queries show the total qualifying samples and their median CPU use over a seven-day observation, per process slot:

```promql
sum by (job, instance, slot) (
  increase(aihub_process_pressure_event_loop_cpu_cores_count[7d])
)
```

```promql
histogram_quantile(0.50, sum by (job, instance, slot, le) (
  increase(aihub_process_pressure_event_loop_cpu_cores_bucket[7d])
))
```

Check that the selected seven-day range includes deploys before using it to compare the observed stalls.

For the proposed, unaccepted ADR-0280 amendment, use the cumulative bucket
counts for Production and the benchmark arms with AIHUB at 1.5 CPU and 1 CPU.
For a candidate bucket boundary `X`, require at least 20 observations in each
set, at least 95% of Production observations at or below `X`, and at most 5% of
the observations in each benchmark arm at or below the same `X`. Fewer than 20
observations makes the comparison inconclusive. This proposed 5% tail tolerance
allows isolated outliers; `X` remains unchosen.

### Metering write failures

`AIHUBMeteringWriteFailed` fires on any increase of `aihub_metering_write_failed_total`, per `job` and `reason`. The caller got their response, but the `usage_records` row was not confirmed: `error` means the insert was rejected within the 100 ms bound; `timeout` means it exceeded 100 ms, failed later, and one repeat of the idempotent insert failed too (so any quota unit that finalization counted was released). A slow insert that lands late, or whose repeat insert lands, emits no loss metric or log line. A process that exits before the insert settles leaves no loss log; stored results are still recovered by the sweep. `usage:report` reads only rows that exist, so a green report does not show that every graded request has a row.

1. Check PostgreSQL health.
2. Find the `metering_write_failed` log events. Each carries `record` with the request ID, Organization, API key, operation, environment, outcome, billable count, usage, models and timings.
3. Look up each `record.requestId` in `usage_records`. If the row exists, nothing is lost.
4. A missing row whose result AIHUB stored (an idempotency record or a Speaking grading job) is rewritten by the recovery sweep. What it cannot write appears under [Unmetered results](#unmetered-results).
5. For any other missing row with `billableRequests: 1`, rebuild the charge from the log line with `billing:adjust` (command under [Unmetered results](#unmetered-results)), using the line's Organization, operation and request ID, for the month the request ran or, if that month is closed, the next open one. Never insert into `usage_records` by hand.

### Unmetered results

`AIHUBUnmeteredResultsPresent` fires when `aihub_unmetered_results` stays above zero for fifteen minutes. The gauge is computed at scrape time from results AIHUB stored and can serve whose original Metering record is missing and which the recovery sweep (ADR-0257, #510) cannot write. It carries one series per reason:

| Reason                   | Meaning                                                                                                                              | Resolution                                                                                                                                                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `closed_month`           | The result's billing month is already closed, so the sweep never writes into it.                                                     | Record a billing adjustment in the next open month naming the closed period, with `billing:adjust` (below).                                                                                                                                        |
| `write_failed_after_1h`  | The result committed over an hour ago and the sweep's write is still failing.                                                        | Check PostgreSQL health and the `unmetered_result_recovery_failed` log event first; once writes succeed the sweep recovers the row on its next tick. If the evidence row is gone or the month closes meanwhile, resolve with a billing adjustment. |
| `expiring_without_usage` | An idempotency record has under an hour before expiry and still has no usage row; after expiry the result can no longer be replayed. | Act before expiry: confirm the sweep can write (see `write_failed_after_1h`), and if the write cannot land in time, resolve with a billing adjustment naming the request ID.                                                                       |

To list the affected requests for one reason, query the stored evidence whose request ID has no `usage_records` row, for example for idempotency records:

```sql
SELECT request_id, operation, completed_at, expires_at,
       metering_evidence->>'organizationId' AS organization_id
FROM idempotency_records
WHERE state = 'completed'
  AND metering_evidence IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM usage_records
    WHERE request_id = metering_evidence->>'requestId'
  )
ORDER BY completed_at;
```

Speaking grading jobs follow the same shape over `speaking_grading_jobs` (`status IN ('succeeded', 'failed')`, evidenced by `job_id`). Resolve each unrecoverable result with an operator billing adjustment in the next open month (ADR-0097); never edit `usage_records` by hand:

```text
billing:adjust --id <badj_ULID> --org <organization_id> --month YYYY-MM \
  --operation <operation> --requests +1 \
  --reason "unmetered result <request_id>: recovery cannot write to closed month" \
  --actor <username> --request-ids <request_id>
```

The adjustment `--id` is the retry identity: reuse the same ID with the same values when the acknowledgement is uncertain. After the adjustment, the gauge series returns to zero once the stored row expires or is cleaned up; a closed-month series stays until the idempotency record or speaking job is retired.

### PostgreSQL

Compare `connections_total` with `max_connections`; investigate the shared cluster using its approved operator workflow. The exporter function exposes counts and durations only, not SQL text or per-role activity.

`AIHUBPostgresPoolWaiting` fires while a process has PostgreSQL pool waiters for five minutes. `AIHUBPostgresPoolErrors` fires after any pool error in five minutes. Check `pool`, the pool error counter, and the application logs; a collector read failure is reported separately by `AIHUBMetricsCollectorFailed` and does not emit a zero pool gauge.

The L.4 PostgreSQL disk alert is still blocked: the current exporter reports each AIHUB database's size, but not the shared cluster's storage capacity or free space. The host disk rule covers the AIHUB VPS filesystems, not the managed PostgreSQL volume. Do not infer an 80% storage threshold from database size alone; add a capacity signal after the database owner provides an authoritative denominator.

### PgBouncer

`aihub-pgbouncer` scrapes the restricted loopback metrics endpoint through SSH
forward `19105`. PgBouncer is not deployed yet (Compose profile
`database-pooler`), so the job is absent from `prometheus.yml`; restore it in
the pooler rollout. The forward, `permitopen` entry and firewall rule are
already in place. The exporter exposes client and PostgreSQL backend connections
by database alias/state, waiting clients, oldest wait duration, and whether the
administrative stats scrape succeeded. `AIHUBPgBouncerMetricsUnavailable`
fires when the endpoint or stats scrape stays unavailable for two minutes.
Investigate the PgBouncer Agent, container health, Vault-rendered files, and the
restricted tunnel. Client/backend utilization and queue alert thresholds remain
pending staging measurements and #412 approval; do not treat the old
PostgreSQL connection alert threshold as a PgBouncer target.

#### Statement statistics and privacy gate

The read-only production check on 2026-10-16 found PostgreSQL 16.15 with an empty `shared_preload_libraries`, `compute_query_id=auto`, and `pg_stat_statements` 1.10 available but not installed in any connectable database. PostgreSQL last started at `2026-10-12 08:11:15 UTC`. The `aihub_monitoring` login exists, is a non-superuser, and is not a member of `pg_monitor` or `pg_read_all_stats`. The database container belongs to the separate Compose project `/home/VietHXQ/aihub`; #362 has not recorded its owner contact or a change-notification agreement. Do not change or restart it without a maintenance window coordinated with every affected application owner.

`pg_stat_statements` must be loaded through the cluster-wide `shared_preload_libraries` setting and requires a PostgreSQL restart. Loading it collects statement statistics across the shared cluster; install the extension only in `aihub` and `aihub_sandbox` ([PostgreSQL 16 documentation](https://www.postgresql.org/docs/16/pgstatstatements.html)). The current shared `aihub_admin` superuser is used by multiple applications (#298), so the cluster owner and affected application owners must review this data exposure before enabling it.

After the coordinated restart, verify the module is loaded and `compute_query_id` is not `off`, then run [`postgres-statements.sql`](../../ops/monitoring/postgres-statements.sql) separately in `aihub` and `aihub_sandbox` as the `postgres` superuser (the functions are owned by `CURRENT_USER`, whoever installs them, and read cluster-wide statistics). Its database guard rejects other databases. Verify the extension exists in those two databases only. The `aihub_monitoring.statement_stats()` `SECURITY DEFINER` function filters rows to the current database and returns only `queryid`, database name, calls, total execution time, and mean execution time. It never returns statement text. Do not grant `pg_monitor`, `pg_read_all_stats`, or direct access to query text.

Before accepting the privacy gate, review a sample of normalized statement text in a privileged, private session, filtered to one AIHUB database. Do not copy the text to a terminal transcript, issue, or report. PostgreSQL usually replaces constants with parameter markers, but may expose original constants when entries are frequently evicted; if a sample contains personal data or credentials, disable the feature and resolve the exposure before continuing. Record only pass/fail and the sample count ([normalization caveat](https://www.postgresql.org/docs/16/pgstatstatements.html)).

Use [`postgres-statements-report.sql`](../../ops/monitoring/postgres-statements-report.sql) with the `aihub_monitoring` login to produce separate top-20 lists by total and mean execution time. The report deliberately omits SQL text; `calls` provides context for high mean times. Preserve the cumulative statistics and do not reset them during verification.

### Redis

Check `redis_memory_used_bytes` against `redis_memory_max_bytes` and command latency, using the `redis` label for the instance. Use the Redis operator's ACL-safe checks; do not enable key collection or `CONFIG` access to investigate an alert.

`AIHUBRedisCommandLatencyAboveBound` evaluates mean command latency only when the five-minute command rate is positive. An idle Redis instance therefore has no latency sample and cannot create an infinite ratio from a zero denominator. The 100 ms threshold remains a candidate pending Redis owner and #412 review.

`AIHUBRedisProtectionUnavailable` fires on an increase in any Production or Sandbox request-path protection/cache seam. It excludes `email_send_rate`, which has a separate 10-minute alert. Use the `seam` label to identify the failing decision, then check `redis_up` and the application's safe logs. The counters expose every bounded seam at zero from process start so Prometheus can see its first failure after a restart.

`aihub_gateway_concurrency_cleanup_pending` is the number of concurrency
leases whose acquire or release reply was ambiguous and which this process is
still trying to remove. It is bounded at 1,000 per process and all entries
share one retry timer (ADR-0274). The matching
`aihub_gateway_concurrency_cleanup_outcomes_total{outcome}` counter separates
successful `removed` cleanups, `retry_failed` attempts, `stale_window_expired`
handoffs to the acquire script's pruning, `shutdown_cancelled` work ended by
the drain budget, and `backlog_full` leases left to the stale window. A full
backlog with a rising Redis-unavailable counter means Redis is not recovering
fast enough; admission remains closed and no lease lives past its 310-second
stale window. Do not restart an instance to clear the gauge: shutdown
cancellation settles only the in-process retry work.

#### Token revocation subscriber

`aihub_token_revocation_subscriber_up` is `1` while a Production or Sandbox process holds its subscription to the revocation channel and `0` while it does not; it is absent on a process with no subscriber. `AIHUBTokenRevocationSubscriberDown` fires after ten minutes at `0`, which is past the adapter's five attempts five seconds apart, so the process will stay down until it restarts (#1997).

A lost subscription cannot let a revoked token through: `isRevoked` always asks PostgreSQL, so the in-process filter is only a synchronization aid and a missed broadcast costs nothing but a slower check. Confirm with `redis_up` and the `token_revocation` seam of `aihub_redis_unavailable_total` whether Redis itself is unreachable, and with the safe logs whether the adapter reported a subscribe failure or a restored subscription. Restart the instance only to re-establish the subscription; do not treat this alert as evidence that revocation is broken.

### Downstream circuit breakers

`aihub_breaker_state` is labeled by operation: `0` is closed, `1` is open, and `2` is half-open. `AIHUBDownstreamCircuitBreakerOpen` fires when any Production or Sandbox instance keeps one operation open for two minutes. Check the alert's `job`, `environment`, and `operation` labels, then compare the operation's request errors and latency with the downstream service's health and recent changes. The breaker opens after at least 20 calls in its rolling 10-second window fail at or above the 50% threshold; it uses a 30-second reset timeout and closes after a successful half-open call. The Wispace Sandbox pilot reports its independent breaker as `writing.v2.practice-sessions.micro-exercises.create:preview`. Do not edit the gauge or restart an instance just to clear the alert. This uses the existing non-page warning route; #412 owns final severity and tier-routing policy.

`aihub_downstream_pool_queued`, `aihub_downstream_pool_active`, and `aihub_downstream_pool_connections` show queue depth, active requests, and open connections for each configured origin; `aihub_downstream_pool_connection_limit` gives that pool's configured limit. #894 owns downstream saturation alert thresholds. A failed stats read clears those gauges and increments the collector failure signal instead of reporting an empty pool.

### AI Service recovery ramp

`aihub_breaker_recovery_admitted_total{downstream}` counts outbound starts this process admitted during a recovery phase through the shared ramp for a capacity pool (`ai-writing` or `ai-speaking`), including first attempts, probes, AIHUB retries and provider result reads. Steady-phase admissions are not counted. Local polling and stored replays spend no permit. The ramp is off unless `AIHUB_BREAKER_RECOVERY_PHASES` is configured; a Redis URL without phases is valid and leaves the gate off with no Redis connection opened, while phases without a URL fail startup.

The coordinator gauges are read from the shared Redis state on every scrape, so they include admissions from overlapping slots and tiers: `aihub_breaker_recovery_coordinator_admitted_total{downstream}` is the cumulative shared count of recovery-phase admissions, `aihub_breaker_recovery_active{downstream}` is `1` while a recovery phase is active and `0` at steady admission, and `aihub_breaker_recovery_phase_rate_per_second{downstream}` and `aihub_breaker_recovery_phase_burst{downstream}` are the active phase's allowance. A breaker opening starts the lowest phase; the ramp advances one phase at a time after the minimum observation period has elapsed and a dispatch admitted in the current phase succeeded. A provider `5xx`, `408`, `429` or timeout during recovery returns the pool to the lowest phase. When the snapshot fails, no coordinator samples are exposed for that scrape.

`AIHUBBreakerRecoveryAbovePhaseAllowance` fires when the shared recovery admission count over five minutes exceeds `max_over_time(rate_per_second[5m]) * 300 + max_over_time(burst[5m])` for an active phase, with a margin for `increase()` extrapolation. A normal burst within the allowance, a scrape gap and a drop to a lower phase stay quiet. The rule reads only the shared coordinator data; it cannot see traffic that bypasses the coordinator. Check that the phase gauges match the configured schedule and that every active, candidate and rollback slot participates in the gate. Refusals answer `503 AI_SERVICE_UNAVAILABLE` with aligned retry hints, and a Redis failure fails closed and increments `aihub_redis_unavailable_total{seam="breaker_recovery"}`. Activation still requires the capacity evidence in #273 and #327. This uses the existing non-page warning route; #412 owns final severity and tier-routing policy.

### Downstream credential rejections

`aihub_downstream_credential_failures_total` counts AI Service answers of 401 or 403, labeled by `operation` and `downstream` (#845). `AIHUBDownstreamCredentialRejected` fires when one operation in one tier sees at least three in five minutes, sustained for two minutes; a single stray rejection does not fire it. The pilot uses the `ai-writing-practice-preview` downstream label. First check the `downstream_credential_rejected` log lines for the alert's `operation` and `downstream`: each carries the request ID, the status, and the private path, and never a token. Then compare the time of the first rejection with the last change to the AI Service credential, the internal token issuer, or the AI Service itself. Customers receive a retryable `503 AI_SERVICE_UNAVAILABLE` meanwhile, and these answers also count toward the circuit breaker, so `AIHUBDownstreamCircuitBreakerOpen` usually follows. Fix the credential; do not restart an instance just to clear the alert. This uses the existing non-page warning route; #412 owns final severity and tier-routing policy.

### Prioritized load shedding

`aihub_shed_level` is the level the gateway applies: `0` sheds nothing, `1`
refuses `best-effort` grading. `standard` and `critical` routes call no AI
Service and are never refused. Shedding starts when a dispatch waits out its 2 s
fair-share bound although its Organization is below its share, not when slots are
full (ADR-0279); it ends after 20 s below 75% of the adaptive limit. `aihub_shed_requests_total` and `aihub_tier_requests_total`
are labeled by `tier`, and `aihub:shed_ratio:rate5m` is their ratio per tier and
per `instance`, so one saturated process is not averaged against an idle peer.
`AIHUBSheddingSustained` fires when one process refuses more than 20% of a
tier's arrivals for ten minutes, and carries that `tier` and its `instance`. Read the level, then `aihub:shed_ratio:rate5m`, then the
downstream concurrency gauges (`aihub_downstream_concurrency_limit`) and the AI
Services' own health. Shedding is the correct answer to real saturation; the
alert exists because ten minutes of it means capacity has to change. The level
is shared through Redis and refreshed every second, so an instance that cannot
read Redis keeps its last known peer level for the key's lifetime and an
outage alone never sheds;
`aihub_redis_unavailable_total{seam="shedding_level"}` counts those reads.

### JWKS resolver capacity

`aihub_jwks_resolver_full_total` counts JWKS resolutions that hit the process-wide resolver ceiling of 8 concurrent Organizations (ADR-0255 section 8; #2421). It has no labels: an Organization ID, `kid`, URL, or credential never appears there. `aihub_jwks_refresh_failures_total` stays the broader counter of failed refreshes, and a resolver-full refusal increments it too, because the refresh it was waiting for did not happen.

`AIHUBJwksRefreshFailures` fires after at least three refresh failures for a process in five minutes and two further minutes at that rate. The count threshold is provisional pending #412. Check the `jwks_source_unavailable` diagnostics and safe logs; never add a customer URL, key ID, or Organization label to these metrics.

A resolver-full refusal answers the caller the same retryable `503 IDENTITY_JWKS_SOURCE_UNAVAILABLE` as an unreachable customer source, so the two are told apart in the log, not the envelope: the refusal line carries `diagnostic: identity:jwks_resolver_full`, while a customer endpoint failure carries none. Read the counter first, then the `jwks_source_unavailable` log lines by that diagnostic, then the downstream concurrency gauges. A rising counter with healthy sources means this process's 8 resolver slots are saturated: check for slow customer JWKS endpoints holding slots, and do not raise the ceiling without the measurement in `docs/operations/capacity-benchmark.md`.

### Web Session client-secret rejections

`aihub_auth_web_session_client_secret_failures_total` counts requests the Customer Web BFF routes (`/v1/auth/web-sessions/*` and the optional-secret auth routes) refused for a missing or wrong `x-aihub-client-secret` (#437 TM-04). It carries no secret, no caller address, and no token. `AIHUBWebSessionClientSecretRejected` fires when a Production or Sandbox process refuses at least three in five minutes for two minutes. A single refusal is a misconfigured client and stays quiet.

Check the BFF's deployed `client_secret` against the `web-session.json` bundle the app reads; a rotation that reached one side only is the common cause. The app refuses a secret shorter than 32 random bytes at boot, so a shorter value means the bundle itself is wrong. A steady refusal rate with a matching configuration means someone is guessing: confirm the BFF source IPs at the edge and rotate the secret. Do not restart an instance just to clear the alert.

### Target health

Inspect `/api/v1/targets` through the loopback Prometheus tunnel and check the affected exporter and SSH forward. A target-down alert can indicate either source unavailability or the monitoring path. On `aihub-production-app` and `aihub-sandbox-app`, a stopped slot is not down: it reports `aihub_scrape_slot_process_unavailable 1` with `up=1`, so a down slot target points at the Nginx listener or the forward (see [Per-slot application scrape](#per-slot-application-scrape)).

### Metrics collectors

Application scrapes have a 10-second Prometheus timeout. The unresolved dispatch-attempt collector has a 9-second deadline so it can return its `timeout` outcome before the scrape ends. `AIHUBMetricsCollectorFailed` reports a Postgres pool, downstream pool, or dispatch-attempt collection that answered with `failure` or `timeout`; it is separate from `up == 0`, which points to a missing listener, tunnel, or scrape transport. The collector counter and duration histogram use only fixed collector and outcome labels.

The dispatch collector keeps one timed-out read singleflight until the runtime Postgres source's 3-second connection-acquisition and 5-second query bounds settle (8 seconds sequentially). It discards late samples and then a fresh scrape can recover without stacking abandoned reads.

The route can return HTTP 200 with partial metrics when a collector fails. The affected gauges are omitted after a failed snapshot, and `aihub_metrics_collector_runs_total` retains the failure evidence. Check the alert's `collector` and `outcome`, the application logs, and database/network health. A later successful read repopulates the gauges; do not interpret missing samples as zero.

### Object storage

`aihub_object_storage_request_duration_seconds` measures AIHUB's S3 request through completion of a streamed `GetObject` body. `operation` is one of `get_object`, `put_object`, `head_object`, `delete_object`, or `other`; `outcome` is `success`, `failure`, or `cancelled`. It contains no bucket, object key, URL, customer identity, or error text. Compare successful and failed request latency separately:

```promql
histogram_quantile(0.95, sum by (le, operation, outcome) (rate(aihub_object_storage_request_duration_seconds_bucket{job="aihub-production-app"}[5m])))
histogram_quantile(0.99, sum by (le, operation, outcome) (rate(aihub_object_storage_request_duration_seconds_bucket{job="aihub-production-app"}[5m])))
```

`AIHUBObjectStorageFailures` reports the existing bounded failure reason counter. `AIHUBObjectStorageSaturated` fires when all in-flight slots in the S3 client bulkhead remain occupied for two minutes; compare `aihub_object_storage_in_flight_requests` with `aihub_object_storage_request_limit`, then inspect the safe storage logs and latency histogram.

### Certificates

Inspect the `probe_success` and `probe_ssl_earliest_cert_expiry` series for the named hostname. The probe runs hourly; a failed probe is distinct from an expiry threshold alert.

### AI service contract probe

The `aihub-ai-service-contract` job (#2320) asks the monitoring host's blackbox
exporter to send a bodyless, credential-free `GET` every minute to the contract
route AIHUB calls on each private AI service hostname:

| Target                                                                             | Success when                                                |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `https://api-ielts-writing.aihubproduction.com/v3/grading-feedback-task1`          | The route answers `405 Method Not Allowed` (`allow: POST`). |
| `https://api-ielts-speaking.aihubproduction.com/api/v2/speaking/questions/grading` | The same.                                                   |

The probe treats `405` as success and every other outcome, including `404`,
DNS failure, and TLS failure, as failure. It sends no body and calls no grading
logic. `AIHUBAIServiceContractProbeFailed` fires after five minutes without a
`405`. A `404` means the service is serving a different path: on 2026-12-06 AI
Writing answered `POST /v3/grading-feedback-task1` with `404` because it served
`/grading-feedback-task1` without the version prefix. Check
`probe_http_status_code` and the certificate series for the instance before
assuming the route changed.

On 2026-12-06, plain `GET` requests to both routes returned `405` with
`allow: POST`, while a made-up path returned `404`. The provider contracts
under `docs/contracts/ai-services/` do not describe wrong-method handling, so
the `405` is observed behaviour, not a documented guarantee. A provider
framework change that answers a different status breaks the probe; the alert then
points at the provider, and the status must be re-checked before changing the
module.

Limits:

- The probe runs on the monitoring host, which is the same machine as the AI
  Writing VPS (`69.62.74.196`). It cannot report that host being down: a dead
  host and a dead monitoring stack silence the probe together.
- It resolves DNS as the public does, not through the resolver cache on the
  AIHUB host. The Production CD dependency smoke
  (`scripts/ops/monitoring/probe-runtime-dependencies.cjs`) remains the
  AIHUB-side view of whether AIHUB can reach the service.
- An external vantage point belongs to #1664.

The rules reach Prometheus only after the monitoring snapshot is published
([Alert rule changes](#alert-rule-changes)); until then the hourly drift check
reports the difference.

### Edge probe

The `aihub-edge-health` job (#291) asks the monitoring host's blackbox exporter to fetch, every 30 seconds through the public edge:

| Target                                       | When it fails                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| `https://api.aihubproduction.com/health`     | Production is unreachable for customers: DNS, TLS, nginx, or the active app slot.     |
| `https://sandbox.aihubproduction.com/health` | The same for the Sandbox tier.                                                        |
| `https://aihubproduction.com/`               | The Customer Web is down. Replace with its health route once AiHub-Frontend#94 lands. |

`AIHUBEdgeProbeFailed` fires after two minutes without a 2xx. `/health` is liveness only, so a process that answers but cannot reach Postgres or Redis still passes; the [authenticated Sandbox probe](#authenticated-sandbox-probe) covers that case. Read `probe_http_status_code` and `probe_duration_seconds` for the instance, then check the host with `ops/status.sh` ([deploy-vps.md](deploy-vps.md#checking-deployed-state)). The probe runs on the monitoring host, so that host being down silences it; the watchdog for that is #412's.

### Speaking grading job queue

`AIHUBSpeakingGradingJobQueueAgeAboveBound` warns when the oldest Production
job stays queued for more than five minutes for two minutes. The gauge
`aihub_speaking_grading_job_oldest_queued_age_seconds{queue_environment}` reads
Postgres at scrape time. An empty queue reports zero. If the series is
missing while the target is up, check the app's database connectivity.

1. Check the Production app and Redis health. Confirm the Speaking worker and
   sweep are running and BullMQ is delivering wake-ups.
2. Watch the queue age and `aihub_speaking_grading_job_outcomes_total`. The
   sweep re-enqueues eligible jobs and settles interruptions and expiries.
   Allow the sweep to recover queued jobs. The worker only dispatches jobs
   that win the durable claim and dispatch mark.
3. If the oldest age recovers but failed outcomes keep rising, inspect the
   [worker dispatch measurements](slo.md#speaking-v2-worker-dispatch-baseline)
   and the worker's bounded error codes to distinguish AI Service failures
   from job settlement or expiry.

### Speaking grading job sweep

The scheduler exports `aihub_speaking_grading_job_sweep_passes_total{outcome}` (`success`, `partial_failure`, or `rejected`), `aihub_speaking_grading_job_sweep_failed_steps_total{step}`, and the last-success, never-succeeded, and max-age gauges. Step labels come from a fixed vocabulary. `AIHUBSpeakingGradingSweepFailed` warns after two partial or rejected passes in ten minutes; that count is provisional pending #412. `AIHUBSpeakingGradingSweepNeverSucceeded` fires when a process has no successful pass within five minutes of startup. `AIHUBSpeakingGradingSweepStale` fires when the last success stays older than three configured sweep intervals for five minutes, or when a previously successful series disappears. Check failed step counts and safe scheduler logs, then confirm the next full pass updates the last-success timestamp.

### SLO alerts

The [SLO declaration](slo.md) defines the 30-day objectives, exact queries,
and burn-rate windows. Fast-burn rules are critical at 14.4x across 5-minute
and 1-hour windows; sustained-burn rules are warning at 6x across 30-minute
and 6-hour windows. Gateway alerts carry `journey`; AI Service alerts carry
`provider` (`ai-writing` or `ai-speaking`). Provider rules cover every catalog
operation for that provider (`writing\..+` for AI Writing; `speaking\..+`
excluding `speaking\.gradingJobs\..+` for AI Speaking), exclude
`transport="worker"` from latency, use a 30-second bound for deadlines of
60 seconds or less and 90 seconds for longer deadlines. Provider alerts and
gateway latency alerts (per journey) require at least 3 bad requests in the
long window (`> 2.5` against `rate() * window`); gateway availability alerts
stay ratio-only. Histogram matchers use Prometheus 3 decimal bounds
(`le="1.0"`, `le="30.0"`, `le="90.0"`).

For a gateway alert, inspect `aihub:critical_journey:gateway_error_ratio:*`
or `aihub:critical_journey:gateway_slow_ratio:*` for the affected journey.
For a provider alert, inspect its `aihub:ai_service:*` rates and the matching
`aihub_requests_total`/`aihub_downstream_duration_seconds` operation series.
Gateway error ratios exclude client and downstream errors. Treat provider
failures as provider-owned unless separate gateway evidence identifies an
AIHUB fault. If a rolling 30-day objective is below target, follow the
error-budget release policy in `slo.md`.

### Scheduled jobs

Every scheduled run of `scripts/ops/host-jobs/host-scheduled-job.sh` and `scripts/ops/backups/backup-postgres.sh` (plus forced-command reports received by `scripts/ops/backups/record-restore-rehearsal.sh`) writes its result to `~/.aihub-host-job-metrics/<task>-success.prom` or `<task>-failure.prom` on Production (#291). A completed report or quota reconciliation can also write `<task>-attention.prom` when its summary needs operator action. Production's node exporter reads that directory with its textfile collector, so Prometheus on the monitoring host sees:

- `aihub_host_job_last_success_timestamp_seconds{task}` and `aihub_host_job_max_age_seconds{task}`, written on success;
- `aihub_host_job_last_failure_timestamp_seconds{task}`, written on failure.
- `aihub_host_job_last_attention_timestamp_seconds{task}`, written when
  `usage:report` finds missing usage above 1% or quota reconciliation repairs
  any nonzero Redis-to-Postgres count difference.
- `aihub_host_job_expected_since_timestamp_seconds{task}` and
  `aihub_host_job_expected_max_age_seconds{task}`, written by the schedule
  installer independently of task success files. Existing expectation start
  times survive reinstall, so a previously missed task does not get a fresh
  grace window during deployment.

`AIHUBScheduledJobAttention` fires for the newest attention outcome and clears
when a newer healthy success or failure is recorded. The failure rule similarly
clears when attention is newer; infrastructure failures remain
`AIHUBScheduledJobFailed`.

| Task                                                                                                                                      | Window before `AIHUBScheduledJobMissed` |
| ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `quota`, `prune`, `ttl-audit`, `avatar-sweep`, `speaking-upload-sweep`, `notification-sweep`, `registration-sweep`, `idempotency-cleanup` | 25 hours                                |
| `report`, `postgres-backup`                                                                                                               | 2 hours 20 minutes                      |
| `security-journal`                                                                                                                        | 5 minutes                               |
| `chart-upload-sweep`, `end-user-erase-sweep`                                                                                              | 50 minutes                              |
| `sandbox-mint-probe` (monitoring host, below)                                                                                             | 5 minutes                               |
| `alert-rule-drift` (monitoring host, below)                                                                                               | 2 hours 20 minutes                      |
| `restore-rehearsal` (off-host workflow via `record-restore-rehearsal.sh`)                                                                 | 8 days                                  |
| `backup-bucket-rules` (off-host workflow via `record-restore-rehearsal.sh`)                                                               | 2 days                                  |

`AIHUBScheduledJobStale` is the escalation: it is `critical` and fires when the
condition of `AIHUBScheduledJobFailed` has held for 24 hours (#2132). By then,
fix the job, or open an issue that names the cause and an owner and silence the
alert for that `task` with a link to it.

`AIHUBScheduledJobFailed` fires as soon as a run's failure is newer than its last success, and clears on the next success. `AIHUBScheduledJobMissed` fires when no success arrived inside the window, which covers a stopped cron, a schedule CD left suspended, a deferred run (`deferred reason=host_job_active` is not a failure), and a host that is down. Faster jobs get two cadences so one run skipped during a deploy does not page. CD also records an unresolved host-job suspension as `aihub_host_jobs_suspended{reason}`; `AIHUBHostJobsSuspended` alerts immediately and names the reason, before the next scheduled job can be missed. Follow [the deployment runbook](deploy-vps.md#scheduled-operator-jobs) to resolve and clear it.

The Postgres backup also exports per-cadence evidence (`aihub_backup_cadence_*`, bounded to three databases and three cadences) from `~/.aihub-backup-state/`. `AIHUBPostgresBackupCadenceMissed` compares each cadence's oldest covered Restore point across all three databases against its window (hourly 8400 s, daily 26 h, monthly 32 days), falling back to activation time for a database that never succeeded; an hourly success cannot clear a stale daily or monthly one. `AIHUBPostgresBackupMissingPeriod` follows the count of unresolved periods per database and cadence, so it clears only when each gap is repaired or acknowledged with a reason. The per-period detail stays in the state directory for the operator (`backup-postgres.sh repair|acknowledge`); the deploy runbook's [Postgres backups](deploy-vps.md#postgres-backups) section explains both.

The Security journal shipper keeps the last successfully queried oldest
unshipped row timestamp for `aihub` and `aihub_sandbox`. A successful empty query clears that
database's series; a failed query, missing config, or restore fence preserves
the previous value. Host jobs are suspended during deploys, so a deploy longer
than five minutes can fire `AIHUBScheduledJobMissed` for `security-journal`;
the alert clears on the next run. `AIHUBSecurityJournalUnshippedOldest` fires
when the timestamp is more than five minutes old; no series means there are no
unshipped rows after a successful query.

Manual reruns with `--from`/`--to`, `--month`, or `--dry-run` write nothing. For either alert, read the newest lines of the job's log ([deploy-vps.md](deploy-vps.md#scheduled-operator-jobs)); the failure detail is there, never in the metric. For tasks installed by Production's `install-host-jobs.sh`, the installer writes the expected task set before any job succeeds, so `AIHUBScheduledJobMissed` also fires when an expected task has never produced a success sample or that sample disappears. `AIHUBScheduledJobExpectationsMissing` means the Production node is reachable but its independent expectation file is absent; `AIHUBScheduledJobExpectationMissing` identifies a missing per-task start or maximum-age series while the expectation set remains present. Repair the textfile install before evaluating individual jobs. Monitoring-host and off-host workflows retain their existing success-based missed-job checks.

### Authenticated Sandbox probe

`scripts/ops/monitoring/probe-sandbox-mint.sh` runs every minute from the monitoring host's crontab, between the `AIHUB SANDBOX PROBE` markers, and mints a Sandbox assertion through the public edge (#291). The mint looks up the API key (Redis cache or Postgres), takes a Redis rate-limit slot, and reads the Organization's identity configuration from Postgres, so it fails when the process answers `/health` but its dependencies are gone. It calls no AI service, consumes no quota, and writes only the key's throttled `last_used_at`.

It reports as task `sandbox-mint-probe` in the scheduled-job format to the monitoring host's node exporter (`AIHUB_HOST_JOB_METRICS_DIR` there), so `AIHUBScheduledJobFailed` fires on a failed mint after one retry and `AIHUBScheduledJobMissed` after five minutes without a success. A failure is logged to `~/aihub-sandbox-probe.log` with the HTTP status and the API error code only.

Host setup, once:

- An internal key in the Sandbox allowlist Organization, issued with `key:create --scopes writing.grade --envs sandbox --internal true` ([sandbox-provisioning.md](sandbox-provisioning.md)), stored in `~/aihub-monitoring/secrets/sandbox-probe-api-key` with mode `0600`. Pipe the command's stdout straight into that file; never print the key.
- The script copied to `~/aihub-monitoring/ops/probe-sandbox-mint.sh`, mode `0755`, and the crontab line `* * * * * $HOME/aihub-monitoring/ops/probe-sandbox-mint.sh >/dev/null 2>&1`.

A `403 FORBIDDEN` means the key's Organization left `AIHUB_SANDBOX_ORG_IDS`; a `401` means the key was revoked. Issue a new key rather than widening the allowlist.

### Alert rule changes

CD deploys the application, not the monitoring stack. The AIHUB overlay in
`ops/monitoring/` is the source of truth. The private monitoring repository's
`aihub/` snapshot is the deployment source, and the monitoring host's
bind-mounted rule file is what Prometheus loads. Publishing a change in the
monitoring configuration repository is a separate deployment authorization.
After the source change is on `origin/main`, an operator copies the changed
`ops/monitoring/alert.rules.yml`, `alert.rules.test.yml` and
`alert.rules.long.test.yml` (and any changed
Prometheus, Compose, or blackbox files) byte-for-byte into the monitoring
repository's `aihub/` directory, commits that snapshot, and then performs these
steps on the monitoring host. The hourly drift check compares the host file
with this application repository's `main`, so a source-only or canonical-repo-only
update leaves the drift alert firing until all three copies match:

1. Copy `alert.rules.yml`, `alert.rules.test.yml` and
   `alert.rules.long.test.yml` to a new staging directory under `~/aihub-monitoring` on the monitoring host (mode `0755`, so the
   `nobody` user of the Prometheus image can read it).
2. Run `node scripts/ops/monitoring/update-alert-rules-fingerprint.mjs` before
   validation. This updates the recording-rule fingerprint for the source file;
   CI checks that it matches the expressions, labels, and annotations.
3. Run `promtool check rules` and `promtool test rules` on the staged files with
   `prom/prometheus:v3.13.4`. Stop if either fails.
   A test that simulates a day or more and checks at whole hours belongs in
   `alert.rules.long.test.yml`, which steps by the hour: `promtool` evaluates every rule at every step.
4. Keep a dated backup of the three files in `~/aihub-monitoring/ops/monitoring`.
5. Replace `alert.rules.yml` **in place** (`cat staged > alert.rules.yml`). It
   is bind-mounted on its own, so a new inode (`mv`, `cp` over a new file) is
   not seen by the container. Keep the test files beside it for the next check.
6. Reload with `docker kill -s HUP aihub-monitoring-exporters-prometheus-aihub-1`
   (the container has no lifecycle API).
7. Read `http://127.0.0.1:9094/api/v1/rules` and confirm the alert names and
   `aihub:alert_rules_fingerprint` match the file and every rule reports
   `health: ok`. Remove the staging directory.

### Alert rule drift

`scripts/ops/monitoring/check-alert-rule-drift.sh` runs every hour from the
monitoring host's crontab, between the `AIHUB ALERT RULE DRIFT` markers (#1016).
It only reports; copying and reloading stay the steps above. It fails when:

- the host's `alert.rules.yml` differs from the one on `main`
  (`reason=repo_differs`, with the alert names missing or extra on the host and
  both short hashes);
- an alert in that file is not loaded in Prometheus, or Prometheus has one the
  file does not (`reason=not_loaded`): the copy was not reloaded;
- the loaded `aihub:alert_rules_fingerprint` does not match the current source
  (`reason=loaded_definition_differs`), including a missed reload where names
  and counts stayed the same but an expression, label, or annotation changed;
- `main`, the file or Prometheus cannot be read.

It reports as task `alert-rule-drift` in the scheduled-job format to the
monitoring host's node exporter, so `AIHUBScheduledJobFailed` fires on a drift
and `AIHUBScheduledJobMissed` when the check stops running. A failure is logged
to `~/aihub-alert-rule-drift.log`. After a merge that changes the rules, expect
it to fire within the hour until the copy above is done.

Host setup, once: copy the script to
`~/aihub-monitoring/ops/check-alert-rule-drift.sh`, mode `0755`, and add between
the markers:

```text
# BEGIN AIHUB ALERT RULE DRIFT
50 * * * * $HOME/aihub-monitoring/ops/check-alert-rule-drift.sh >/dev/null 2>&1
# END AIHUB ALERT RULE DRIFT
```

## Deployment evidence

2026-10-18: the AIHUB Prometheus container had been stopped since the monitoring host's reboot on 2026-10-16 at 14:12 UTC. It exited cleanly and did not come back, although every exporter did. For about two days none of the rules in the [alert catalog](alert-catalog.md) were evaluated, and nothing reported it: a stopped Prometheus cannot fire its own target-down alert. It was started again on 2026-10-18; all six non-certificate targets were `UP` and all 11 rules loaded and inactive. A watchdog outside this Prometheus is tracked in #412. After any monitoring-host reboot, check that `prometheus-aihub` is running.

On 2026-10-16, a temporary `AIHUBAlertDeliveryTest` warning alert was accepted by Alertmanager's v2 API (`HTTP 200`) and routed to `discord-warning`. During the 35-second observation window, the Discord notification-latency sample count rose from 209 to 211 and Discord notification failure counters remained zero. The canary was absent from the active alert groups after its five-minute expiry. These are aggregate counters and do not confirm a human saw the message. Critical/Pushover/Telegram receivers were not exercised.

2026-10-16 rollout: UFW is active with default-deny input and allows only Prometheus `172.27.0.12` over bridge `br-21a4afb75b60` to gateway `172.27.0.1` on TCP `9100` and `19100-19102`. AIHUB Prometheus now reserves `.12`; access from another monitoring-network container timed out while the configured Prometheus container reached all four exporter endpoints. The AIHUB Prometheus UI and candidate exporter ports `9094`, `9100`, `9115`, `9121`, `9187`, and `19100-19102` were closed/filtered from the operator workstation on both hosts. Production Docker reports the `overlayfs` containerd snapshotter, so cAdvisor also mounts the read-only containerd socket; both runtime sockets remain root-equivalent access.

Prometheus returns two `node_uname_info` series and two clock offset/synchronization series (both hosts report synchronized; Production offset 0 seconds and monitoring offset about -1.7 ms), eight `aihub...` container memory series, one PostgreSQL connection sample, one Redis memory sample, and Redis command-latency series. All six non-certificate AIHUB scrape targets are `UP`. During the 2026-10-16 post-deploy check, Prometheus reported all five certificate targets `UP`; range queries over the hourly samples returned `probe_success=1` and `probe_ssl_earliest_cert_expiry` for every hostname, with sample ages below 38 minutes. Use a range query such as `probe_success{job="aihub-certificate-expiry"}[70m]` and confirm `lastScrape` in `/api/v1/targets`; an instant query can omit hourly samples between scrapes.

At the sample, Production had 3.3 GiB available RAM, no swap, and 28% disk use; its three exporters used about 122 MiB together. Monitoring had 1.8 GiB available RAM, no swap, and 60% disk use; its five AIHUB monitoring containers used about 66 MiB together. Both resource sets are below the approved container ceilings. The 16 candidate exporter/UI TCP ports were closed or filtered from the operator workstation on both hosts. The dedicated PostgreSQL aggregate query and Redis ACL boundary were verified during rollout; Redis key and configuration commands remain denied.

Do not record secrets, raw connection strings, or IPs from request data here.

## Close criteria for #474

- Existing dashboard and watchdog behavior is recorded above, with their app-level work not duplicated.
- Production and monitoring host metrics, AIHUB container metrics, shared PostgreSQL metrics, and AIHUB Redis metrics are `UP` with expected samples.
- Both hosts expose clock offset and synchronization status, with the clock alert listed in the #412 catalog.
- No exporter or Prometheus UI is reachable from the internet; outside-port results are recorded.
- The certificate job completes an hourly scrape for all five agreed hostnames and emits fresh expiry data.
- `pg_stat_statements` is enabled and privacy-checked after a shared-cluster restart coordinated with all affected service owners.
- The monitoring role can read only AIHUB database/queryid timing fields through the restricted function; the top-statements report contains no SQL text.
- All #474 rules have entries in the #412 alert catalog.
- PostgreSQL and Redis access is verified at the restricted-function/ACL boundary.
- Measured service and host resource use fits the approved ceilings.

### Sandbox dispatch budget

`aihub_sandbox_dispatch_reservations` and `aihub_sandbox_dispatch_limit` expose
current UTC-month usage and configured ceilings for the bounded `environment`,
`customer`, and `standing` pools. Each scrape reads committed reservation counts,
so releases, restarts, other instances, and month rollover appear on the next
scrape. Unreadable usage omits the samples until the next successful read.

`AIHUBSandboxDispatchBudgetHalfUsed` warns after five minutes at or above 50%
usage on UTC days 1 through 15. Inspect aggregate usage and remaining days.
Review customer demand and account-creation abuse before changing limits. Use
`AIHUB_SANDBOX_ENVIRONMENT_MONTHLY_LIMIT` (500),
`AIHUB_SANDBOX_ACCOUNT_MONTHLY_LIMIT` (10), and
`AIHUB_SANDBOX_STANDING_MONTHLY_RESERVE` (100) for approved budgets. The
standing reserve must be smaller than the environment ceiling. Organization and
environment concurrency defaults are 1 and 10 through the corresponding
`AIHUB_SANDBOX_*_MAX_CONCURRENT` settings.

The Operator CLI accepts `sandbox_standing` with `org:grant-entitlement`, and
`org:set-terms --entitlements` removes it when the new list leaves it out.
Existing reservations retain their pool through entitlement changes. New
reservations read current entitlements directly from the control plane.
The Organization's own allowance still applies. See
[ADR-0222](../adr/0222-sandbox-dispatch-budget-creator-account-cap.md) for rollout
compatibility and the 5,000-dispatch lock-capacity review threshold.

### Speaking grading-job metrics

Use these queries to compare durable queue wait across Organization classes
and to set the #2272 admission bound from observed job duration:

```promql
histogram_quantile(0.95, sum by (le, queue_environment) (
  rate(aihub_speaking_grading_job_duration_seconds_bucket[5m])
))
```

```promql
histogram_quantile(0.95, sum by (le, queue_environment, organization_class) (
  rate(aihub_speaking_grading_job_queue_wait_seconds_bucket[5m])
))
```

The two independent refusal/expiry rates are:

```promql
sum by (queue_environment, organization_class) (
  rate(aihub_speaking_grading_job_expired_total[5m])
)
```

```promql
sum by (queue_environment) (
  rate(aihub_speaking_grading_job_permit_refusals_total[5m])
)
```
