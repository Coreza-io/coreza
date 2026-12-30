# Redis setup, verification and rollback

Coreza requires Redis **7.4.12 or newer**, with actual command, ACL and persistence checks for durability candidates. Version alone is not production approval.

## Native local installation

Run the usual setup wizard: `node setup/setup.js --wizard`. A fresh local installation defaults to `127.0.0.1:6379/0`. Existing explicitly configured ports and external endpoints are respected. After dependency installation and before connecting Supabase, the wizard first checks for a compatible local Redis or an existing checkout-owned managed profile. If found, it reuses the existing configuration and verifies or starts the recorded provider without asking for a provisioning method. Otherwise it shows an Install Redis dropdown, explicit approval for provisioning, progress messages and a recoverable error on the same page. The user can select another method or retry. No new installation method is silently substituted. The milestone meter and detailed activity log show actual setup progress. A failed new attempt is rolled back only when ownership and safe shutdown are confirmed; failed profile/data are archived, Docker volumes that may contain data are retained, and ambiguous resources are left untouched with a recovery message.

- **Redis Windows (native):** on Windows x64 setup checks the configured running server and installed `redis-server.exe` first. If no compatible binary is available it downloads [Redis 8.4.7 for Windows](https://github.com/redis-windows/redis-windows/releases/tag/8.4.7), the MSYS2 x64 community archive pinned in `setup/redis-install.js`. It verifies the publisher's pinned SHA-256 before extraction, verifies the executable version and retains all package files in a private user directory. This is a community port intended for local development, not an official Redis distribution or production certification. Review the upstream Redis license, package provenance and security maintenance before upgrading the pin or adopting it in production.
- **Docker:** requires a locally accessible, already-running Linux Docker engine (Docker Desktop on Windows; local default Unix socket elsewhere). After approval setup pulls the digest-pinned Redis image, creates a dedicated named volume and loopback-bound container, stores private credentials and records exact container/image identities. Missing or unavailable Docker returns to the method dropdown; it is not installed or started automatically.
- **WSL2:** requires an existing WSL2 distribution on Windows with a non-root user and compatible Redis binary or Debian/Ubuntu package and dependencies. After approval setup uses the installed binary or resolves the distro package transaction and downloads/extracts Redis, redis-tools and missing dependency packages into a private prefix without installing system services. It verifies executable viability and version, creates dedicated Linux-side persistent configuration, then starts and checks localhost connectivity. Some dependencies may still require manual package installation; no system package or service is replaced automatically. If the available package is too old, dependencies are missing, or forwarding is unavailable, choose another method. No WSL feature, distribution or package repository is installed automatically.
- **Manual:** the user installs, starts and configures Redis, then confirms readiness. Setup does not install or start it during this stage. Both service URLs must be reachable and compatible; custom external endpoints are retained. Noninteractive setup verifies detected Redis or defaults to manual verification if none is detected; it stops on an ambiguous or incompatible detected listener. Interactive terminal setup also offers the four choices.
- **Linux/macOS native:** setup reuses a compatible native binary on PATH and automatically configures the same managed profile; install or upgrade the OS package first if a compatible executable is unavailable.
- **Existing local service:** reuse a running compatible, durable instance. Setup never kills an unknown listener, rewrites a shared service or replaces its data. Reconcile outstanding workflows and orders and preserve required data before stopping an incompatible old instance. For an existing offline local configuration the wizard asks approval before creating a fresh managed authority. The old installation and its storage remain intact. Existing managed profiles are reused with their saved connection settings, including credentials for older installs, even when a different provisioning method was selected. Foreign, incompatible or invalid profiles still require explicit reconciliation or migration. A compatible but unqualified server may be reused after explicit approval without modifying its configuration; protected trading remains disabled. Upgrades of live or unowned instances still require operator-managed quiescence and migration; Coreza never terminates or rewrites them automatically.
- **External Redis:** preserve explicit role URLs, TLS and Sentinel settings. A custom topology must have a common explicit market stream role. Use verified TLS for remote endpoints and verify the actual server version and capabilities.

New native and WSL installations use password-free Redis bound to loopback with protected mode enabled. Docker uses generated authentication for the container network. Protected live trading still requires a qualified, authenticated Redis instance. Setup writes private ACL and durable configuration (`appendonly yes`, `appendfsync always`, `no-appendfsync-on-rewrite no`, `aof-load-truncated no`, `maxmemory-policy noeviction`). It binds the managed server to loopback. Configuration, persistent data, binary identity and private retry connection information live outside the repository, under `%LOCALAPPDATA%\\Coreza\\redis\\<port>` on Windows or `~/.config/coreza/redis/<port>` on Linux/macOS. No manual profile, password or environment editing is required for a fresh Windows x64 install. Never share the private connection record or runtime .env files.

The normal setup publication path writes the same generated `REDIS_URL`, `REDIS_QUEUE_URL`, `REDIS_CACHE_URL` and `REDIS_MARKET_STREAM_URL` in both backend and market service environments. The existing launch flow reuses a healthy server or starts the exact selected native binary, approved Docker container or WSL2 profile. Manually managed servers must be started by their operator. It verifies executable identity, version, selected port, persistent directory and Redis readiness. Normal starts never download a release or run an installer. `--no-start` and `--setup-only` skip service startup. Setup still validates saved local profile identity and verifies reachable Redis; only a verified offline owned profile defers live checks until normal launch. If a port is occupied or an existing profile cannot be validated, the launcher stops with an actionable error; it does not silently select a different port. Only remove stale locks after verifying the owning setup or launcher has exited.

## Optional deployment environments

For existing Compose deployments, Redis 7.4.12 remains the pinned official image reference. For a fresh Compose project use a unique unused `COREZA_REDIS_QUEUE_VOLUME` and explicit shared `REDIS_MARKET_STREAM_URL=redis://redis-durable:6379/0`. Follow the migration section for existing deployments. Queue and market share a persistent primary; cache retains its separate policy. The network is internal. Never remove volumes during upgrades. Compose deployment is separate from native local setup.

## Select and verify the live transport

Set the **same** `REDIS_MARKET_STREAM_URL` (including logical DB) in both service environments. Use plain Redis URLs with percent-encoded credentials and no query options. With `REDIS_SENTINEL_HOSTS`, use only `REDIS_SENTINEL_MASTER_MARKET_STREAM` and the existing Sentinel authentication/TLS settings. Sentinel and Cluster remain outside protected support. Queue still serves BullMQ and fills. Editor traffic stays on cache. An omitted live role preserves the legacy cache producer and queue reader. A detected split blocks live registration. Legacy editor and backtest startup can continue. If INFO is restricted, legacy registration compares configured endpoints and databases.

The launcher checks the saved service files. Direct starts use process overrides ahead of dotenv. The read-only startup audit checks the connected server. `LOG_LEVEL=debug` adds sanitized details. A failed PING blocks launch. Legacy incompatibility warns. With the explicit role, the launcher rejects one-sided or unverified routes. Live registration compares the connected primary run ID, selected DB and Sentinel master identity across the running services. The runner verifies its dedicated connection before joining the activation group. Clock probes verify their duplicate connections too. Shared connections must revalidate the same identity after reconnect. After a primary restart or change, reconcile outstanding work before restarting both services and activating again.

The ACL audit uses read-only `ACL DRYRUN` checks against a representative strategy key, including the stream, trimming, cleanup and scripting operations. A denial or unknown result blocks candidate approval. A successful sample cannot establish access to every tenant key.

### Explicit live delivery and reconciliation

A fresh activation creates an activation-specific consumer group. Appends validate the group and trim only the acknowledged prefix at the 1,000-entry limit. A drained existing group can be replaced atomically at its last-delivered cursor without deleting the stream or replaying its acknowledged entries, only after both producer and runner write clean-stop consumer markers in that group. These are lifecycle-only writes, not a per-event protocol. Old-group appends and reads are rejected. No per-event producer confirmation request, temporary response list, extra blocking request or cross-domain serialization is introduced. Existing per-domain ingress scheduling remains. The runner checks the locally observed route generation; producer append failures still pause that producer locally and surface health diagnostics. This is not a coordinated gap/admission fence: a buffered event may still execute before the runner observes a producer failure. Full coordination is deferred to L1A-3. Do not treat this path as protected execution. No SQL request is added.

An ambiguous append, route interruption, failed terminal write or uncertain ACK requires reconciliation. A paused individual workflow is exposed as deliveryStatus=reconciliation_required in market /health without blocking the frontend startup needed to reconcile it; an unavailable market route still reports HTTP 503. Check market `/health`, the activation status and recovery diagnostics. A confirmed terminal workflow failure can be acknowledged. Unconfirmed outcomes stay pending. A previously authorized broker action may still complete.

**Reactivation.** Stops retain the stream and order evidence. Normal clean stop/start may reuse a stream only if the sole earlier activation group contains both clean-stop markers, has no pending deliveries and has no unread tail. An immediate restart before the producer finishes unregistering may conservatively refuse; retry only after both stops are confirmed. A runner stopped while actively executing an event does not write clean-stop evidence, even if the event later settles; reconcile possible external effects before reactivation. This is a transport check, not proof of financial reconciliation or gap-free history. On any known interruption, uncertain broker effects, unexpected group, missing cursor or pending/unread input, isolate writers and readers, reconcile broker and run state, preserve evidence and explicitly resolve the old stream before reactivation. Restored explicit registrations stay paused. Do not replay unknown effects. Full ordered recovery and protected execution remain deferred.

### Qualify a disposable Redis target

Use Node 20.6+ and an approved disposable instance with a private data directory, isolated credentials and an unused port such as 6381. Record its version and artifact identity, provider, process or container identity, run ID, database and data volume independently of the service probes. Configure both package contexts with a private temporary dotenv file containing only the disposable route and required TLS settings. Clear inherited `REDIS_*` overrides in the dedicated test shell first. Run both read-only audits before producing a challenge. Compare both reports to the recorded instance and verify `candidate: true`, matching run IDs and selected databases, and verified TLS when applicable.

```sh
# In coreza-backend/market-stream-service
node --env-file="$DISPOSABLE_ENV" redis-market.cjs audit
# In coreza-backend
node --env-file="$DISPOSABLE_ENV" market-stream-service/redis-market.cjs audit
# After BOTH audits match the independently verified disposable instance
# In coreza-backend/market-stream-service, with EXPECTED set to <run-id>:<db>
node --env-file="$DISPOSABLE_ENV" redis-market.cjs produce "$EXPECTED"
# In coreza-backend, set CHALLENGE to the returned value and consume within 120 seconds
node --env-file="$DISPOSABLE_ENV" market-stream-service/redis-market.cjs consume "$CHALLENGE" "$EXPECTED"
```

For PowerShell, start in the repository root in a dedicated test shell. Supply the run ID and DB from the independently verified instance record.

```powershell
$root = (Get-Location).Path
$envFile = (Resolve-Path -LiteralPath (Read-Host 'Absolute private disposable dotenv file')).Path
$expected = Read-Host 'Independently verified disposable run ID and DB in <run-id>:<db> form'
Get-ChildItem Env: | Where-Object Name -Like 'REDIS_*' | ForEach-Object {
    Remove-Item -LiteralPath ('Env:' + $_.Name)
}

function Invoke-DisposableRedis([string]$dir, [string]$script, [string[]]$probeArgs) {
    Push-Location (Join-Path $root $dir)
    try {
        $result = & node "--env-file=$envFile" $script @probeArgs
        if ($LASTEXITCODE -ne 0) { throw 'Disposable Redis command failed' }
        return ($result | ConvertFrom-Json -ErrorAction Stop)
    } finally { Pop-Location }
}

$market = 'coreza-backend/market-stream-service'
$backend = 'coreza-backend'
$producer = Invoke-DisposableRedis $market 'redis-market.cjs' @('audit')
$reader = Invoke-DisposableRedis $backend 'market-stream-service/redis-market.cjs' @('audit')
foreach ($audit in @($producer, $reader)) {
    if ($audit.candidate -ne $true -or $audit.db -ne $audit.selectedDb -or
        "$($audit.runId):$($audit.selectedDb)" -cne $expected) {
        throw 'Disposable audit mismatch'
    }
}
$challenge = (Invoke-DisposableRedis $market 'redis-market.cjs' @('produce', $expected)).challenge
if (-not $challenge) { throw 'No confirmed challenge' }
$transport = Invoke-DisposableRedis $backend 'market-stream-service/redis-market.cjs' @('consume', $challenge, $expected)
if ($transport.probeTransport -cne 'verified' -or "$($transport.runId):$($transport.db)" -cne $expected) {
    throw 'Disposable transport unverified'
}
$transport
```

Use `audit queue` and `audit cache` to inspect the existing roles separately. For qualification, use a direct IP address with no proxy or load balancer. With TLS, use a certificate valid for that address. An isolated authenticated Compose service named `redis-durable` can use its direct service name and port 6379 on the private network. The probe checks the primary, database and socket peer, and requires `NOAUTH` on a credential-free connection to that peer, including after reconnect. It uses a random expiring stream and requires a local WAITAOF on the writing connection. The first consumer validates the stream and creates the group and pending delivery in one Redis script. Redis checks the exact stream and group before reclaim, then checks pending ownership by the second consumer before ACK and cleanup. Save both phase identities and the `probeTransport: verified` result. Collect wrong-route, wrong-DB and timeout evidence on owned disposable instances. Expired challenges require a fresh verified probe. Confirm runtime registration and reader ownership separately.

#### Authenticated Compose qualification

Use an approved Redis image and a fresh Compose project with a unique project name and unused loopback port. Put the following files in an operator-owned private directory outside the repository. In `users.acl`, configure the default user with a SHA-256 password verifier for a fresh high-entropy disposable password and the permissions needed by the probe and audits. Keep the directory private and the mounted files readable by the Redis container user. Store the plaintext password only in the private qualification dotenv file used by the two package commands.

```yaml
# compose.yaml
services:
  redis:
    image: redis:7.4.12-alpine
    command: ["redis-server", "/qualification/redis.conf"]
    ports: ["127.0.0.1:6381:6379"]
    volumes:
      - ./redis.conf:/qualification/redis.conf:ro
      - ./users.acl:/qualification/users.acl:ro
      - qualification-data:/data
volumes:
  qualification-data:
```

```text
# redis.conf
bind 0.0.0.0
protected-mode yes
aclfile /qualification/users.acl
dir /data
save ""
appendonly yes
appendfsync always
no-appendfsync-on-rewrite no
aof-load-truncated no
maxmemory-policy noeviction
```

Start the disposable service with `docker compose -f "$QUAL_DIR/compose.yaml" -p "$QUAL_PROJECT" up -d redis`. Record the image digest, container identity and mounted volume, and obtain the server run ID and selected DB independently through the owned instance. Set the private dotenv's `REDIS_MARKET_STREAM_URL` to the authenticated loopback route on port 6381 and run the two package procedures above. If the intended authority uses a narrower ACL principal, verify that principal separately with the matrix below. The stock deployment service uses a different configuration and does not supply the required authentication.

Run the read-only minimum authority ACL matrix using the isolated authority principal and exact disposable root, source stream and group from the instance record.

```sh
# In coreza-backend
node --env-file="$DISPOSABLE_ENV" market-stream-service/redis-market.cjs \
  audit-authority "$EXPECTED" "$ACTIVATION_ROOT" "$SOURCE_STREAM" "$CONSUMER_GROUP"
```

The matrix covers hash, TTL, clock, Lua, fsync, stream, pending-entry and identity/config inspection commands. A denied operation reports `denied`. Missing evidence, including inability to run `ACL DRYRUN`, reports `unknown`. Both leave the matrix unverified. Verify the final scripts, including commands called inside Lua, against the same isolated key patterns before accepting the authority. Keep the transport probe's write, reclaim and cleanup permissions on its `coreza:probe:*` namespace. Supply provider evidence for persistent volume identity and measured memory and disk headroom. Redis CONFIG GET and INFO alone leave writable-volume and disk-free evidence unknown.

For the independent crash check, run the following from the repository root on Linux, WSL2 or macOS with backend dependencies. For the default path, supply the SHA-256 of an independently verified Redis 7.4.12 executable that runs with an empty environment.

```sh
node coreza-backend/scripts/redis-recovery-smoke.cjs /absolute/verified/path/to/redis-server "$APPROVED_SHA256"
node coreza-backend/scripts/redis-recovery-smoke.cjs /absolute/verified/path/to/redis-server "$APPROVED_SHA256" --simulate-insufficient-fsync
node coreza-backend/scripts/redis-recovery-smoke.cjs /absolute/verified/path/to/redis-server "$APPROVED_SHA256" --disconnect-before-fsync
```

For an independently approved compatible build, use a version 1 JSON manifest and its independently approved SHA-256.

```sh
node coreza-backend/scripts/redis-recovery-smoke.cjs --manifest "$APPROVED_MANIFEST" "$APPROVED_MANIFEST_SHA256"
node coreza-backend/scripts/redis-recovery-smoke.cjs --manifest "$APPROVED_MANIFEST" "$APPROVED_MANIFEST_SHA256" --simulate-insufficient-fsync
node coreza-backend/scripts/redis-recovery-smoke.cjs --manifest "$APPROVED_MANIFEST" "$APPROVED_MANIFEST_SHA256" --disconnect-before-fsync
```

The manifest has exactly these fields.

| Field | Approved value |
|---|---|
| `schema` | `1` |
| `provider` | `standalone` or `wsl2-extracted` |
| `version` | Exact maintained Redis version, at least 7.4.12 |
| `binary` | Absolute `redis-server` invocation path |
| `resolvedBinary` | Exact absolute executable path after resolving the invocation, including a multicall executable if used by the provider |
| `executableSha256` | Lowercase SHA-256 of the independently verified executable |
| `packageRoot` | `null` for standalone, or the absolute private extracted `pkg` path for WSL2 |
| `libraryTrees` | Empty for standalone. For WSL2, ordered `{"directory":"...","sha256":"..."}` entries for the required provider library paths inside `pkg`. |

Prepare the manifest from independently verified provider or distribution artifacts. For the extracted WSL2 mode, use the provider's `pkg` layout and library search order. The verifier rechecks the executable and approved library trees at each launch, preserves the original `redis-server` invocation, and supplies only the verified library search path to the child's environment. Library digests cover the sorted tree inventory, file contents and approved symlink targets. Library symlinks must resolve within `pkg`. To compute the tree digest from the independently verified package copy, use the following from repository root.

```sh
node -e 'console.log(require("./coreza-backend/scripts/redis-smoke-artifact.cjs").libraryTreeDigest(process.argv[1], process.argv[2]))' "$APPROVED_LIBRARY_DIR" "$APPROVED_PACKAGE_ROOT"
```

Use canonical paths with trusted owners and no group or world write access, including every directory traversed when following executable or library symlinks. The crash harness uses a private Unix socket and temporary data directory with TCP disabled. It checks the pre-launch executable, connected PID, directory, AOF settings and free disk space. Linux additionally checks the running executable through `/proc`. macOS reports pre-launch path and connected PID evidence only. The harness requires a `[1, 0]` WAITAOF reply on the writing connection before killing its child and checks exact record, stream and pending-entry recovery after restart. Preserve the JSON evidence and private failure evidence. Both negative modes report `expected-rejection` and identify whether the check used a simulated reply or a real connection close. The crash result applies to the private temporary filesystem. Verify the intended persistent volume and authenticated TCP transport separately.

The focused qualification fixtures use `node --test setup/test/redis-qualification.test.js` from repository root. For the disposable cross-package fixture, set `COREZA_DISPOSABLE_REDIS_TEST_ENV` to the absolute private dotenv path and `COREZA_DISPOSABLE_REDIS_TEST_IDENTITY` to the independently verified `<run-id>:<db>`. Collect provider startup and reinstall evidence separately using the existing setup workflows on the approved provider.

**Gate.** Record the tested commit, target and exact commands, matching candidate audits, transport and both confirmation failure cases, crash recovery digests, writable persistent storage and capacity, and setup/start/reinstall and occupied-port/version/config-preservation results. Mark each item pass, fail or unknown. Qualification applies to the verified provider and build. Protected trading stays disabled. The provisional model covers process crashes on intact storage with verified fsync. Disk loss, rollback, failover, uncertain continuity or missing input require isolation of old writers, independent epoch evidence and operator reconciliation.

[PR #1075 qualification record](plans/live-market-l1a-2-redis-qualification-record.md)

## Native Alpaca financial ledger

The native root uses the existing 256 KiB hot-state limit. On the first
activation after upgrade, the original journal verifies and stages the
schema 3 to schema 4 transition. Use the new writer with a schema 4 root.
The archive hashes under `coreza:live:v1:native-financial-archive:*` retain
terminal actions, scoped lookup indexes and replay fences. Keep them on the
same standalone Redis database and original persistent AOF as the root.
Allow the backend's hash and field-expiry inspection commands for these keys.
Native settlement stamps under `coreza:live:v1:native-financial-settlement:*`
also require `SET`, `GET`, `PTTL` and `DEL`. Exclude all of these keys from
cache clearing and eviction.

Confirmed source settlement uses the original journal receipt or the exact
reference run outcome, checkpoint, ACK and gate evidence. The gate writes
the exact settlement stamp after the durable ACK. On restart, Coreza can
finish an interrupted local confirmation from the matching stamp. The
stamp is removed when the final action for the delivery is archived. Actions
with missing evidence stay active. The archive can grow as completed actions leave
the hot root. Size Redis memory and AOF disk for sustained use, including
rewrite headroom. `LIVE_R15_ROOT_HIGH_WATER_PERCENT` and
`LIVE_R15_ROOT_LOW_WATER_PERCENT` default to 70 and 50.
`LIVE_R15_ARCHIVE_MAX_BYTES` defaults to 1 GiB of logical archive fields
and values. New admissions hold at 85% of this limit or of a configured
Redis memory limit. Monitor the actual Redis memory and AOF gauges alongside
the ledger metrics. Recovery from simultaneous loss or rollback of both
stores requires independent evidence and operator reconciliation.

## Authorized migration and rollback

1. Identify the exact Coreza process or container, effective endpoints, storage and clients. Preserve the original service and private settings. Inventory active workflows, broker orders, reservations, positions and fills, consumer groups, unread and pending IDs, BullMQ jobs, run history backlog, variable state and required TTLs. Exclude unrelated services.
2. Prepare a separate empty target and complete the checks above. For Compose, use the [authenticated Compose qualification procedure](#authenticated-compose-qualification) in its own staging project. Keep the original Redis services and volumes available for export. Leave orphan removal disabled, including `COMPOSE_REMOVE_ORPHANS`. Do not run a full stack update or recreate the original container before the approved cutover.
3. In an approved maintenance window stop admissions and quiesce writers. Reconcile broker state, pending and unknown effects. Preserve broker-held protection. Drain or explicitly preserve outstanding work. Interrupted variable-dependent workflows require fresh activation. Stop on any uncertainty.
4. Take a consistent encrypted backup while the old service is accessible. Rehearse version-compatible restore or typed migration on disposable storage. Compare required keys, types, TTLs, digests, group cursors, pending IDs, jobs and history. Require approval for omissions. Never overwrite either volume.
5. Switch both services together, retaining encryption keys and checking process overrides. Verify transport, continuity and legacy operation with mock or paper only. Do not relabel stale events or run dual writers.
6. To roll back, stop new writers and reconcile all changes and effects since cutover before selecting an authority. Never resume from a stale backup. Retain both evidence sets, pending history and unknown orders. Retire only a verified Coreza-owned instance with separate approval.
