# CCR one-copy release preparation

Canonical `MODE=apply` refuses to stop or start anything while legacy CCR
containers are active. An explicitly approved first migration of the exact
audited old layout uses `MODE=plan-migrate` / `MODE=migrate`. The usual
operation supports one healthy `claude-code-router-blue` or
`claude-code-router-green`, a single /data volume, and stable port 3458
published to the image's existing Nginx (8080). No second serving copy is
started. The first migration ran successfully on Raider on 2026-12-26. Fake Docker
regressions also cover failures and rollback; a live rollback was not invoked.

## Read-only checks

```bash
make deploy-release MODE=plan SLOT=blue
make deploy-release MODE=plan-env
```

The first reads the prepared receipt, image labels, running container identities,
port connections, and environment-variable **names**. It prints explicit
blockers (no values); it starts/stops nothing. By default the existing
`../../ORCHESTRA/company-brain/.secrets/ordinary-provider/ccr.key` link is used for model-catalog verification; override
`VERIFY_KEY_FILE=<existing-private-file>` if needed. No model calls occur.
The receipt defaults to `.tmp/release-ccr/ccr-release-source.json`, with
`RECEIPT=<existing-file-inside-project>` available. A receipt must correspond
to a prepared image, exact source base and patch, and passed wire tests;
without it the plan blocks.

`ENV_SOURCE=live` compares the exact seven current environment overrides
against the image defaults and transfers only their **names** via Docker
process environment when an approved rollout actually runs. No new
credential is generated and no value is put in command-line arguments,
receipts, or logs. `ENV_SOURCE=file ENV_FILE=<existing-private-file>` instead
requires exact matches for all seven variables; missing names block.
If no canonical file exists, `MODE=plan-env` prints only the seven names and
confirmation hash. An explicitly approved
`MODE=prepare-env CONFIRM=<hash> MAINTENANCE=confirmed` creates the **one**
ignored root `.env` with mode 0600 from the verified live source; it refuses
to overwrite. It is not necessary to enter values manually. Do not initialize
it just to run a dry-run.

## Candidate already prepared, not deployed

The verified source candidate `c60be7451c86b1de7621fd643622b6aeef9276ad`
has parent `463bbf94a1cd8aea02e289dc5b32bc534b1a2328` and precisely the
isolated fix `a91db9ab3b47d410d4ddd2ba99d19d9985aaa57a`; it does not include
the later two branch commits. Source staging used `git archive`, the pinned
gateway source `0a2c0abd48d2144ed0ac2ce4d954a661c51ffcb1` with the release
patches, and the stock Dockerfile with the existing base digest matching
all five base layers of the deployed image. Image
`claude-code-router:prepared-c60be745`:
`sha256:2ac4c3a7fe0df938062fab87bc04c730704b8ac914610c1b5929e2017c59d11d`.
The actual image's bundled gateway passed all ten synthetic public/core SSE
wire probes. No service container or model request was started in production.

## Previous legacy service layout and completed one-copy migration

Host 3458 is bound by the container named `claude-code-router`. Its live
Nginx configuration `/etc/nginx/conf.d/00-ccr-green-traffic.conf` has
`set $ccr_green claude-code-router-green-463bbf94:8080`; it proxies requests
to that application. The original process itself is not the current
model server. Legacy application ports:

- 32769: current green-463bbf94. Recent requests serve here via the original
  ingress; its data volume is `claude-code-router-green-463bbf94-data`.
- 32768: green-20261218-105637, last request log Dec 18.
- 32770: green-bd60603d, last request log Dec 18.
- 3458: the original published Nginx ingress.

All four were running before migration. The old private rollout scripts intentionally keep
the original ingress and multiple application containers active and are
not a valid one-copy operation. Current tracked Compose has a fixed
container name and loopback port binding. Do **not** call it to cut over.
In a point-in-time audit there were no established clients or explicit
container environment references to the three private legacy ports;
intermittent clients must be assessed again before downtime. Company
Brain/OpenViking/Swarm/T3/Orca depend on stable 3458 (OpenViking 3459 relay
forwards to 3458).

The initial migration required a separately approved maintenance window:
```bash
make deploy-release MODE=plan-migrate SLOT=blue
make deploy-release MODE=migrate SLOT=blue CONFIRM=<exact-dry-run-hash> MAINTENANCE=confirmed
```
Establish
no active model tasks, disable new admissions and drain established requests;
retain the exact ingress container/configuration and old serving green image
and data; reconcile the stale two legacy copies only after their clients
are checked. Stop the old ingress and serving applications; preserve the
single current volume (no concurrent writers). Establish canonical slot
names and direct stable port binding, with one application at a time,
then verify health and GET /v1/models. If initial migration fails, stop the
candidate first and restore the exact old green and original ingress
together, preserving the old route and volume. Never run old and candidate
simultaneously. Actual execution completed with exactly one healthy `claude-code-router-blue`
using the immutable prepared candidate, original serving data volume/network,
and unchanged seven environment values. Local, Tailscale, and OpenViking
relay GET catalogues each returned 74 models. The four original containers
were stopped, not removed; their images, volumes, and original ingress
configuration remain available. No key was copied, rotated, or written to
a new file; no model generation occurred. The exact live state is in the
ignored `.tmp/ccr-release-state.json` receipt.

To preview/execute an explicitly approved **rollback to the exact previous
green + original ingress** (the two historical inactive copies stay stopped):
```bash
make deploy-release MODE=plan-legacy-rollback SLOT=green
make deploy-release MODE=legacy-rollback SLOT=green CONFIRM=<exact-dry-run-hash> MAINTENANCE=confirmed
```
The rollback-plan verifies stopped container IDs, image, shared volume,
unchanged original ingress SHA, and zero active tasks/requests before action.
It stops the new sole application before restoring the original pair. If
restoration fails, it stops that pair and restarts the known candidate.
No actual rollback was performed after successful migration; both directions
were checked with fake commands.

## Canonical one-copy operation after separately verified migration

```bash
make deploy-release MODE=plan SLOT=blue
make deploy-release MODE=apply SLOT=blue CONFIRM=<exact-dry-run-hash> MAINTENANCE=confirmed
make deploy-release MODE=rollback-plan SLOT=green
make deploy-release MODE=rollback SLOT=green CONFIRM=<exact-dry-run-hash> MAINTENANCE=confirmed
```

All blockers must be absent and plan hash unchanged. The owner must first
drain and disable admissions; the controller rechecks connections immediately
before stop. It verifies source identity, candidate immutable labels, exact
existing environment, and locks against concurrent Make operations. For
this exact patch the storage schema is unchanged, so both *stopped* slots
reference the single existing data volume; concurrent writers are forbidden.
The active old slot is stopped before the candidate starts privately (no
public binding); after health + catalog GET pass, the same tested image/data
is recreated with the previous stable binding and verified publicly.
Failure stops/removes only the known candidate and restarts the previous
canonical slot. Successful rollback stops current before restarting known old
slot and verifies health/catalog. No inference is used for acceptance.
Previous stopped slot is preserved; future reuse requires reconciliation
rather than silent deletion. This does not claim a schema-changing upgrade
can reuse storage without a reviewed migration/backup.

Test the controller with
`node --test tests/system/deploy-release.test.mjs tests/system/migrate-legacy-release.test.mjs`
(fake Docker; never contacts live service).

## Stable internal network edge (verified after migration)

The existing three Company Brain relays use the historical CCR address
`10.100.2.3:8080` on `claude-code-router_default`. After the first migration
the new blue container was temporarily dynamically addressed at .2. This was
corrected with the guarded operation below, with the same container ID, image,
volume and host bindings; no application or relay elsewhere was restarted:

```bash
make deploy-release MODE=plan-network-repair SLOT=blue
make deploy-release MODE=repair-network SLOT=blue CONFIRM=<exact-dry-run-hash> MAINTENANCE=confirmed
```

The stable address and original aliases `ccr`, `claude-code-router` are now
attached to the active blue slot. The operation tests internal relay paths,
external routes and health without inference, and restores the former network
attachment if verification fails. Verified ordinary catalog 74; OpenCode
approved catalog 6, upstream 74; J-Code approved catalog 1, upstream 74;
both aliases resolve. Local, Tailscale and OpenViking relay each 74.

The exact legacy rollback mode transfers this stable network address and
aliases to the preserved original ingress only after stopping blue, and
restores blue's address on failure. Fake tests verify both directions.
Generic canonical apply/rollback is deliberately blocked for a static
network attachment until its cross-slot transfer is separately validated
and the legacy rollback copies are reconciled. This protects existing
clients; do not bypass the guard.

Full controller verification (fake Docker, no inference):
`node --test tests/system/{deploy-release,migrate-legacy-release,repair-release-network}.test.mjs`.

## Persistent request and operational journals (history release)

The approved history release used the **exact active** `c60be745` image
(`sha256:2ac4c3a7…`) plus the narrowly scoped native request retention patch
and durable service logging layer. The native source snapshot in the existing
ignored `.tmp/release-ccr` directory was checked against that exact revision;
only `request-log-store.ts` was changed. The two native bundles
`server.js` and `request-log-worker.js` were rebuilt with the original
project build options. The previously fixed gateway bundle remained
byte-identical. The Docker layer uses the prepared base and the two native
bundles; `nginx -t` and entrypoint syntax pass during build. The immutable
candidate receipt is `.tmp/release-ccr/ccr-history-release.json`.

```bash
make deploy-release MODE=plan-history SLOT=green RECEIPT=.tmp/release-ccr/ccr-history-release.json
make deploy-release MODE=history SLOT=green RECEIPT=.tmp/release-ccr/ccr-history-release.json CONFIRM=<exact-dry-run-hash> MAINTENANCE=confirmed
```

The same release lock and exact activity drain check protect the single
operation. It archives the seven original stopped CCR containers and
historical service logs into the existing active named `/data` volume,
then performs the confirmed offline logical history merge with an integrity-
checked pre-merge backup. The prepared green candidate starts on a distinct
private address, verifies health, actual logs and complete imported history,
then stops and restarts as the sole slot on the original fixed address and
aliases. The stable public endpoint and all three existing internal relay
paths are checked without generating model tokens. Source containers,
images and volumes remain stopped and preserved.

Verified actual history release:
- 744 → **957** requests and their 957 route traces; 1,064 referenced body
  blobs, and 15,243 → 15,246 accounting events; no duplicated logical
  records. Native request retention is disabled with the image's
  `CCR_REQUEST_LOG_RETENTION_DAYS=0`; upstream default remains one day.
  Authenticated native frontend RPC `/api/ccr/rpc` (`getRequestLogs`) returned HTTP 200, total 957 and oldest 2026-11-10; database integrity and physical body-file counts verified independently. The original historical raw-trace/admission deduplication receipts remain
  in their old source volumes, where they cannot reanimate old requests.
- 18 checked compressed service archives (43,220,892 bytes raw); Nginx
  access/error, exact Docker json-file streams and PM2 logs from distinct
  historical data volumes. Current PM2 logs were already persistent.
- Native Nginx logs write to `/data/logs/nginx/` via its original log path;
  the new access format excludes query strings, authorization, body and
  referer. Persistent PID1 stdout/stderr writes to
  `/data/logs/docker-stream.log`; existing native PM2 service logs remain
  at `/data/.pm2/logs/`. No additional application request payload is
  serialized by this wrapper.
- Technical log rotation: max 32 MiB per live log, five retained local
  generations. Evicted generations are first compressed and gzip-tested
  into `/data/logs/archive/rotations/`; this rolling archive has its own
  512 MiB ceiling and oldest archived generations expire only at the
  configured bound. Imported historical archives are not pruned; a
  2 GiB ingestion ceiling fails closed instead of silently deleting them.
  Docker's separate native JSON viewing buffer retains four 16 MiB files;
  stdout/stderr also persists directly to the data volume. Historic archives
  and first-run backup are private and may contain sensitive old raw logs.
- One active `claude-code-router-green`, fixed 10.100.2.3, both original
  aliases, original named data volume and unchanged existing keys. External
  catalogues 74/74/74; internal ordinary 74, OpenCode 6/74, J-Code 1/74.

**Rollback:** a failed cutover automatically stops the candidate, preserves
its stop-time history (including any new activity in a separate private
quarantine), restores the verified pre-merge backup, reattaches the old
blue's fixed address and verifies its original routes. Only then may the
old binary start, because it would otherwise prune older history. Once a
successful history release accepts traffic, generic rollback to the old
pruning binary is deliberately blocked: it would lose newly combined/new
history. The previous image/container and backup are kept; a later owner-
approved rollback requires a retention-compatible image or a separately
verified reverse migration/replay of all post-release records, not an
unconditional restart of the former binary.

Verification commands (no models, no running service change):

```bash
node --test tests/system/{deploy-release,migrate-legacy-release,repair-release-network,persistent-logs,history-release}.test.mjs
PYTHONDONTWRITEBYTECODE=1 python3 tests/system/archive-service-history.test.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/system/test_merge_request_history.py
```

## Three-day request retention and offline compaction

Owner-approved follow-up to the history release. The candidate is a metadata-
only image over the exact active history image `sha256:97007eb7…`; the
runtime filesystem layers and entrypoint are byte-identical. Its only
configuration change is `CCR_REQUEST_LOG_RETENTION_DAYS=3`. Native UTC
calendar retention keeps today plus the two preceding days. Cleanup runs on
initialization and the first request/log access of a new day; no LLM, extra
daemon, or periodic expensive inference is used. Normal SQLite freed-page
reuse avoids routine online VACUUM; existing Btrfs transparent `zstd:3`
compression remains active and preserves the native direct body range reads.

```bash
make deploy-release MODE=plan-retention SLOT=blue RECEIPT=.tmp/release-ccr/ccr-retention-release.json
make deploy-release MODE=retention SLOT=blue RECEIPT=.tmp/release-ccr/ccr-retention-release.json CONFIRM=<exact-dry-run-hash> MAINTENANCE=confirmed
```

The same guarded one-copy operation checks exact logical rows, references,
retained request rowids, accounting multiplicity, UTC cutoff, data volume,
three relay paths and all activity counters. Before starting the candidate it
creates a verified private backup of the complete current history, deletes
only native eligible requests older than the cutoff, removes only body refs
no longer referenced, checks FK integrity, checkpoints and runs **offline**
SQLite VACUUM of the request journal only. Usage/accounting is neither
compacted nor pruned. Original history archives, previous backups and all
historic source volumes remain untouched. Candidate verification checks
actual retained records, body hashes, accounting and native configuration
both privately and publicly before completion. Failure quarantines any
candidate-created data and restores the verified pre-compaction backup before
restarting the original slot. The former historical stopped Blue was renamed
`claude-code-router-history-blue` without deleting it; Green is the
immediate compatible rollback. Future canonical recycling preserves the
historic source and keeps the current predecessor as immediate rollback;
only an exact obsolete stopped container with verified persistent journals
and the same retained named volume can be recycled, never its volume/image.

Actual release results (UTC cutoff 2026-12-24T00:00:00Z):
- 957 → 744 requests, 744 route traces, 1,064 → 828 body refs; 213 eligible
  expired requests and 236 unreferenced bodies archived in the full private
  pre-compaction backup. **15,246 accounting events unchanged**, verified
  exactly by native database contents and integrity checks.
- Request SQLite 475,234,304 → 78,315,520 bytes (−83.5%), body files
  119,006,096 → 57,405,019 bytes; together 594,240,400 → 135,720,539
  bytes (−77.2% logical). WAL zero after offline checkpoint/VACUUM.
  Existing Btrfs compressed extent evidence is separate from logical file
  sizes; no ad-hoc body gzip would break native range reads.
- The authenticated native frontend RPC `/api/ccr/rpc` (`getRequestLogs`)
  returned HTTP 200, total 744, eight pages, oldest
  2026-12-26T00:03:12.626Z. This proves actual frontend uses the retained
  data, not an isolated fixture.
- One active Blue, metadata-only candidate `sha256:28f174d8…`, same
  named data volume and 10.100.2.3/aliases; external 74/74/74 and all
  internal relay baseline counts unchanged. Existing technical archive
  count remains 18 and all technical rotation limits unchanged.

After success, code rollback to the compatible former Green retaining
`CCR_REQUEST_LOG_RETENTION_DAYS=0` is possible without restoring a stale DB
over post-release data (temporarily suspends the three-day policy). The
following command is a separate approved maintenance operation; only the
read-only plan has actually been checked after release:

```bash
make deploy-release MODE=plan-retention-rollback SLOT=green RECEIPT=.tmp/release-ccr/ccr-retention-release.json
make deploy-release MODE=retention-rollback SLOT=green RECEIPT=.tmp/release-ccr/ccr-retention-release.json CONFIRM=<exact-dry-run-hash> MAINTENANCE=confirmed
```

Verification without model generation:
```bash
node --test tests/system/{deploy-release,migrate-legacy-release,repair-release-network,persistent-logs,history-release,retention-release}.test.mjs
PYTHONDONTWRITEBYTECODE=1 python3 tests/system/test_compact_request_history.py
PYTHONDONTWRITEBYTECODE=1 python3 tests/system/test_merge_request_history.py
```
