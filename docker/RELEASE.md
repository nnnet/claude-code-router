# CCR one-copy release preparation

This operation is **not a migration of the old ingress**. It refuses to stop
or start anything while legacy CCR containers are active. It supports a
canonical future layout with one healthy `claude-code-router-blue` or
`claude-code-router-green`, a single /data volume, and stable port 3458
published to the image's existing Nginx (8080). No second serving copy is
started. This controller is tested with fake Docker, not with a live cutover.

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

## Actual legacy service layout: explicit blocker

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

All four are running. The old private rollout scripts intentionally keep
the original ingress and multiple application containers active and are
not a valid one-copy operation. Current tracked Compose has a fixed
container name and loopback port binding. Do **not** call it to cut over.
In a point-in-time audit there were no established clients or explicit
container environment references to the three private legacy ports;
intermittent clients must be assessed again before downtime. Company
Brain/OpenViking/Swarm/T3/Orca depend on stable 3458 (OpenViking 3459 relay
forwards to 3458).

**Next step requires a separately approved maintenance window**: establish
no active model tasks, disable new admissions and drain established requests;
retain the exact ingress container/configuration and old serving green image
and data; reconcile the stale two legacy copies only after their clients
are checked. Stop the old ingress and serving applications; preserve the
single current volume (no concurrent writers). Establish canonical slot
names and direct stable port binding, with one application at a time,
then verify health and GET /v1/models. If initial migration fails, stop the
candidate first and restore the exact old green and original ingress
together, preserving the old route and volume. Never run old and candidate
simultaneously. This initial migration has **not** been executed or
fault-injected against real infrastructure; automation below deliberately
refuses the current four-container layout.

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

Test the controller with `node --test tests/system/deploy-release.test.mjs`
(fake Docker; never contacts live service).
