# Redis setup, verification and rollback

[Upgrade scope](plans/live-market-l1a-0v-redis-modernization-and-durability-validation.md) · Reviewed against `dev` at `c360fe922a879d38e18f18014ad7221e50786273`.

**Existing installation?** Read the migration section before starting a new image or changing a URL. Setup never installs, starts, stops or reconfigures Redis. Use an existing service or explicitly provision one. Leave the unrelated service on port 6380 and its shared Windows installation untouched.

## Choose a deployment

The reference is [Redis 7.4.12](https://github.com/redis/redis/blob/7.4.12/00-RELEASENOTES) from the [official image list](https://github.com/docker-library/official-images/blob/master/library/redis), under [RSALv2 or SSPLv1](https://github.com/redis/redis/blob/7.4.12/LICENSE.txt). Check upstream security support, license, package signatures or image digest before installation. Review newer patches before changing the pin. 7.2 is the feature floor for WAITAOF.

- **Compose, fresh installation.** Set `REDIS_MARKET_STREAM_URL=redis://redis-queue:6379/0` in the Compose environment as in the root example. Use `docker compose up -d redis-queue redis-cache` only for a fresh project with free container names and new volumes. Queue and market share one persistent primary. Cache has a separate eviction policy. The Redis network is internal with no published ports. Allow only trusted containers. The named volumes survive restarts. Never remove volumes during an upgrade.
- **Windows.** Use Compose with an already approved Docker runtime, or run the Linux procedure inside WSL2. Keep data in the persistent Linux filesystem. For Windows-hosted services verify localhost forwarding to the WSL loopback endpoint. The Linux service starts when the distribution and its service manager start. Arrange approved startup before launching Coreza. Do not replace a shared native package or enable virtualization automatically.
- **Linux, WSL2 or macOS.** Use a verified package or build the pinned source. Check the intended service identity and that the selected port is free. For a side-by-side instance use a dedicated OS account and a new private directory outside the checkout (0700, files 0600). Put the configuration below there, substituting absolute paths and a free loopback port. Provision a private ACL file with unique credentials and least privilege. Use a separate systemd unit or launchd job running the pinned binary with just the config path, foreground, at boot or login. Reuse that job across reinstallations. On a port conflict stop setup and identify the listener before proceeding.
- **Render or other external provider.** Use private networking, verified TLS for remote URLs (`rediss://`), an ACL and the provider secret store. Restrict inbound clients. Render maps both live roles to the same service. Ask the provider for storage, ACL, restart, backup, eviction and promotion evidence if inspection is denied. Never run CONFIG SET or REWRITE on existing services.

```conf
bind 127.0.0.1
protected-mode yes
port 6381
dir /absolute/private/coreza/data
aclfile /absolute/private/coreza/users.acl
appendonly yes
appendfsync always
no-appendfsync-on-rewrite no
aof-load-truncated no
maxmemory-policy noeviction
```

Size memory and disk before setting a limit. Budget retained input, pending history, AOF growth, rewrite space, burst load and recovery headroom. Record per-deployment count, byte and oldest-age limits. Pause admission before any limit, eviction, write error or loss of headroom. Separate logical databases still compete for memory.

## Select and verify the live transport

Set the **same** `REDIS_MARKET_STREAM_URL` (including logical DB) in both service environments. Use plain Redis URLs with percent-encoded credentials and no query options. With `REDIS_SENTINEL_HOSTS`, use only `REDIS_SENTINEL_MASTER_MARKET_STREAM` and the existing Sentinel authentication/TLS settings. Sentinel and Cluster remain outside protected support. Queue still serves BullMQ and fills. Editor traffic stays on cache. An omitted live role preserves the legacy cache producer and queue reader. A split legacy configuration cannot deliver live events reliably. Keep it stopped until a reviewed cutover.

The launcher checks the saved service files. Direct starts use process overrides ahead of dotenv. The read-only startup audit checks the connected server. `LOG_LEVEL=debug` adds sanitized details. A failed PING blocks launch. Legacy incompatibility warns. The launcher rejects a one-sided override or an observed primary, master or DB mismatch. Direct launches require independent cross-service verification.

For an authorized candidate, run the following in each service's actual environment with Node 20.6+ (omit `--env-file=.env` when the runtime supplies the environment). The backend script path is `market-stream-service/redis-market.cjs` and the producer path is `redis-market.cjs`. In Compose use `docker compose exec` in the respective container.

```sh
# In coreza-backend/market-stream-service
node --env-file=.env redis-market.cjs audit
node --env-file=.env redis-market.cjs produce
# In coreza-backend, set CHALLENGE to the returned value and consume within 120 seconds
node --env-file=.env market-stream-service/redis-market.cjs audit
node --env-file=.env market-stream-service/redis-market.cjs consume "$CHALLENGE"
```

Use `audit queue` and `audit cache` to inspect the two existing roles separately. Only `produce` and `consume` write a random expiring probe stream. The writer requires local WAITAOF on its original connection. The reader verifies primary identity, selected DB, entry and nonce, reads via a group, reconnects, checks the three-part XAUTOCLAIM response, acknowledges and deletes that exact probe. Check for `transport: verified`. Mismatch, timeout or insufficient access leaves the gate unverified. Use a separate port such as 6381. The write probe excludes port 6379 except for the isolated Compose service named `redis-queue`. Repeat after changing or reconnecting the services.

For the independent crash check run `node coreza-backend/scripts/redis-recovery-smoke.cjs /absolute/path/to/redis-server` on Linux, WSL2 or macOS with backend dependencies available. It starts its own private Unix socket and temporary data directory. It checks the connected PID, directory and configuration, confirms local WAITAOF on the original connection, kills only its child and checks exact recovery after restarting on that directory. Preserve the JSON evidence. Inspect retained private evidence on failure.

**Gate.** Require matching candidate audits, verified transport, a passing disposable recovery result and operator evidence of writable persistent storage, capacity and startup compatibility. Unknown or denied evidence blocks approval. A candidate report covers observable server settings only. Protected trading stays disabled. The provisional model covers process crashes on intact storage with verified fsync. A process kill cannot establish power-loss safety. Disk loss, rollback, failover, uncertain continuity or missing input require isolation of old writers, independent epoch evidence and operator reconciliation. No automatic replay. Supabase history and audit remain asynchronous.

## Authorized migration and rollback

1. Identify the exact Coreza process or container, effective endpoints, storage and clients. Preserve the original service and private settings. Inventory active workflows, broker orders, reservations, positions and fills, consumer groups, unread and pending IDs, BullMQ jobs, run history backlog, variable state and required TTLs. Exclude unrelated services.
2. Prepare a separate empty target and complete the checks above. Never recreate an existing Compose queue container as a shortcut. The old queue may have no persistence. Keep it running for export.
3. In an approved maintenance window stop admissions and quiesce writers. Reconcile broker state, pending and unknown effects. Preserve broker-held protection. Drain or explicitly preserve outstanding work. Interrupted variable-dependent workflows require fresh activation. Stop on any uncertainty.
4. Take a consistent encrypted backup while the old service is accessible. Rehearse version-compatible restore or typed migration on disposable storage. Compare required keys, types, TTLs, digests, group cursors, pending IDs, jobs and history. Require approval for omissions. Never overwrite either volume.
5. Switch both services together, retaining encryption keys and checking process overrides. Verify transport, continuity and legacy operation with mock or paper only. Do not relabel stale events or run dual writers.
6. To roll back, stop new writers and reconcile all changes and effects since cutover before selecting an authority. Never resume from a stale backup. Retain both evidence sets, pending history and unknown orders. Retire only a verified Coreza-owned instance with separate approval.
