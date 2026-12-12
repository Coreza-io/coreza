# Redis setup, verification and rollback

[Upgrade scope](plans/live-market-l1a-0v-redis-modernization-and-durability-validation.md) · Review fixes based on `dev` at `4178d92018bab45cbe50caa9842977ae51bed1c2`.

**Existing installation?** Read the migration section before starting a new image or changing a URL. Setup reuses configured endpoints and automatically starts only explicitly provisioned local profiles. Leave the unrelated service on port 6380 and its shared Windows installation untouched.

## Choose a deployment

The reference is [Redis 7.4.12](https://github.com/redis/redis/blob/7.4.12/00-RELEASENOTES) from the [official image list](https://github.com/docker-library/official-images/blob/master/library/redis), under [RSALv2 or SSPLv1](https://github.com/redis/redis/blob/7.4.12/LICENSE.txt). Check upstream security support, license, package signatures or image digest before installation. Review newer patches before changing the pin. Redis 7.2 is the capability floor. Other releases can qualify as compatibility candidates after the command, ACL, role and persistence checks. Review maintenance status, provenance and recovery separately for every release. Redis 5 remains legacy only.

- **Compose, fresh installation.** Set `COREZA_REDIS_QUEUE_VOLUME` to a unique unused volume name and `REDIS_MARKET_STREAM_URL=redis://redis-durable:6379/0` in the Compose environment. Compose requires both values even for staging and the development profile. Use `docker compose up -d redis-durable redis-cache` only for a fresh project with free container names and new volumes. Queue and market share one persistent primary. Cache has a separate eviction policy. The Redis network is internal with no published ports. Allow only trusted containers. The named volumes survive restarts. Never remove volumes during an upgrade.
- **Windows.** Native Windows PowerShell/VS Code can automatically start a previously provisioned dedicated Redis container on the local Docker Desktop Linux engine (see Windows profile below). Docker Desktop must already be installed, approved and running; Coreza does not install or start the Docker engine. Alternatively run Coreza inside WSL2 and use the Linux profile. Externally managed WSL/Compose/native services retain their own service managers. Do not replace a shared native package or enable virtualization automatically.
- **Linux, WSL2 or macOS.** Choose the managed profile below or an independently managed service. Give each instance one startup owner.
- **Render or other external provider.** Use private networking, verified TLS for remote URLs (`rediss://`), an ACL and the provider secret store. Restrict inbound clients. Render leaves the explicit market role opt-in. Set it on both services only after a reviewed cutover. Ask the provider for storage, ACL, restart, backup, eviction and promotion evidence if inspection is denied. Never run CONFIG SET or REWRITE on existing services.

## One-time managed startup profile

On Linux, inside WSL2, or on macOS, the account running Coreza can explicitly approve one native Redis per port. Use a non-root account, a verified 7.4.12 binary and a new private data directory. Keep the existing Coreza installation on 6379 until its approved cutover. Use a free side-by-side port such as 6381. Local 6380 is excluded, including aliases and Sentinel destinations. Authenticated remote providers using 6380 are supported after DNS and local interface checks. Use verified TLS for remote endpoints.

1. Create `~/.config/coreza/redis/6381/` and its `data/` directory with mode 0700. Keep them outside the checkout. Use canonical absolute paths without symlinks. Save the three profile files below with mode 0600, owned by the same account.
2. Put one ACL rule in `users.acl` beginning with `user default on #<sha256-of-password> ` followed by the approved key, channel and command permissions. Use a unique high-entropy password. Include the permissions required by the selected services, INFO, CLIENT INFO, CONFIG GET, COMMAND INFO, ACL WHOAMI and ACL DRYRUN. Use a dedicated server. Never grant a shared server's administration rights to application users.
3. Save `profile.json` with the canonical checkout path, reviewed binary and SHA-256 digests of the binary and exact ACL file bytes. The executable must be owned by this account or root and protected against writes by others. Replace all example values.

```json
{
  "project": "/home/operator/coreza",
  "port": 6381,
  "version": "7.4.12",
  "executable": "/opt/coreza/redis-7.4.12/redis-server",
  "sha256": "<approved-binary-digest>",
  "aclSha256": "<approved-acl-file-digest>"
}
```

4. Save `redis.conf` with exactly these directives and the actual profile paths. The launcher checks the entire file before spawning the approved executable with this config as its sole argument.

```conf
bind 127.0.0.1
protected-mode yes
port 6381
daemonize no
dir "/home/operator/.config/coreza/redis/6381/data"
aclfile "/home/operator/.config/coreza/redis/6381/users.acl"
appendonly yes
appendfsync always
no-appendfsync-on-rewrite no
aof-load-truncated no
maxmemory-policy noeviction
```

5. After the migration checks, set the appropriate role URLs in both private service environment files using `redis://default:<encoded-password>@127.0.0.1:6381/0`. Use literal 127.0.0.1 for managed profiles. Only select the new authority after cutover approval. A profile alone never changes routing.

Normal setup, reinstall, `--startup`, `--start-services` and direct service launches check the selected endpoints. Healthy servers are reused. For a stopped managed profile, the launcher locks the profile, probes again, checks the port and starts one process. It verifies the connected PID, executable, config, directory, version, database and persistence before service launch. A stale `startup.lock` requires operator verification that no launcher is still starting the profile. No PATH fallback, automatic installation or data migration occurs. Explicit `--no-start` and Windows `--setup-only` skip launch. Native Windows services, external endpoints and containers without the specific approved profile use their own service manager. Launch Coreza inside WSL2 to use the Linux profile there. The Windows Docker Desktop profile below is the supported native-host auto-start option.

### Native Windows (Docker Desktop) managed profile

This is a one-time operator-approved provisioning step, not an installer action. Use Docker Desktop's local Linux engine with the pinned Redis image. Do not reuse the unrelated local 6380 service or the existing 6379 data. Choose a free host port (for example 6381), a dedicated named persistent volume and an immutable dedicated container. Provision its private `/data/users.acl` in the volume beforehand, readable by the Redis container user, with the required default-user password hash and command/key/channel ACLs; never place the password in container command arguments. Use only the selected volume. The following command assumes that volume and ACL have already been prepared and the image provenance approved. Run in PowerShell:

```powershell
docker --host npipe:////./pipe/dockerDesktopLinuxEngine create --name coreza-redis-local --label com.coreza.managed-redis=true --publish 127.0.0.1:6381:6379 --mount source=coreza-redis-local-data,target=/data,type=volume redis:7.4.12-alpine redis-server --bind 0.0.0.0 --protected-mode yes --port 6379 --dir /data --aclfile /data/users.acl --appendonly yes --appendfsync always --no-appendfsync-on-rewrite no --aof-load-truncated no --maxmemory-policy noeviction
```

Verify container inspect reports the exact command array, official entrypoint, loopback-only host publication and the named volume. Do not start application writers or switch URLs until migration approval. Save `%LOCALAPPDATA%\\Coreza\\redis\\6381\\profile.json` in a canonical directory with current-account-only protected Windows ACL on both directory and file, following the private-file policy in [setup](SETUP.md). Example:

```json
{
  "kind": "docker-desktop",
  "project": "C:\\Users\\operator\\coreza",
  "port": 6381,
  "version": "7.4.12",
  "executable": "C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe",
  "sha256": "<approved docker.exe SHA-256>",
  "containerId": "<full 64-character container ID>",
  "imageId": "sha256:<approved 64-character image ID>",
  "volume": "coreza-redis-local-data"
}
```

Use actual canonical paths, SHA-256 from the approved executable, and actual full IDs from Docker inspect; do not use placeholder values. After approved cutover, set both services' selected Redis URLs to `redis://default:<encoded-password>@127.0.0.1:6381/0` as appropriate. Setup starts the exact stopped container through the fixed local engine pipe and verifies Redis persistence, selected DB and process identity before launching services. It will not create/pull/replace a container, alter Docker context, change its restart policy, start Docker Desktop itself, or stop unrelated resources. A failed readiness check leaves the approved container for operator inspection and prevents application launch. Existing Redis endpoints remain unchanged until approved cutover.

Size memory and disk before setting a limit. Budget retained input, pending history, AOF growth, rewrite space, burst load and recovery headroom. Record per-deployment count, byte and oldest-age limits. Pause admission before any limit, eviction, write error or loss of headroom. Separate logical databases still compete for memory.

## Select and verify the live transport

Set the **same** `REDIS_MARKET_STREAM_URL` (including logical DB) in both service environments. Use plain Redis URLs with percent-encoded credentials and no query options. With `REDIS_SENTINEL_HOSTS`, use only `REDIS_SENTINEL_MASTER_MARKET_STREAM` and the existing Sentinel authentication/TLS settings. Sentinel and Cluster remain outside protected support. Queue still serves BullMQ and fills. Editor traffic stays on cache. An omitted live role preserves the legacy cache producer and queue reader. A detected split blocks live registration. Legacy editor and backtest startup can continue. If INFO is restricted, legacy registration compares configured endpoints and databases.

The launcher checks the saved service files. Direct starts use process overrides ahead of dotenv. The read-only startup audit checks the connected server. `LOG_LEVEL=debug` adds sanitized details. A failed PING blocks launch. Legacy incompatibility warns. With the explicit role, the launcher rejects one-sided or unverified routes. Live registration compares the connected primary run ID, selected DB and Sentinel master identity across the running services. The runner verifies its dedicated connection before joining the activation group. Clock probes verify their duplicate connections too. Shared connections must revalidate the same identity after reconnect. After a primary restart or change, reconcile outstanding work before restarting both services and activating again.

The ACL audit uses read-only `ACL DRYRUN` checks against a representative strategy key, including the stream, trimming, cleanup and scripting operations. A denial or unknown result blocks candidate approval. A successful sample cannot establish access to every tenant key.

### Explicit live delivery and reconciliation

A fresh activation creates an activation-specific consumer group. Appends validate the group and trim only the acknowledged prefix at the 1,000-entry limit. A drained existing group can be replaced atomically at its last-delivered cursor without deleting the stream or replaying its acknowledged entries, only after both producer and runner write clean-stop consumer markers in that group. These are lifecycle-only writes, not a per-event protocol. Old-group appends and reads are rejected. No per-event producer confirmation request, temporary response list, extra blocking request or cross-domain serialization is introduced. Existing per-domain ingress scheduling remains. The runner checks the locally observed route generation; producer append failures still pause that producer locally and surface health diagnostics. This is not a coordinated gap/admission fence: a buffered event may still execute before the runner observes a producer failure. Full coordination is deferred to L1A-3. Do not treat this path as protected execution. No SQL request is added.

An ambiguous append, route interruption, failed terminal write or uncertain ACK requires reconciliation. A paused individual workflow is exposed as deliveryStatus=reconciliation_required in market /health without blocking the frontend startup needed to reconcile it; an unavailable market route still reports HTTP 503. Check market `/health`, the activation status and recovery diagnostics. A confirmed terminal workflow failure can be acknowledged. Unconfirmed outcomes stay pending. A previously authorized broker action may still complete.

**Reactivation.** Stops retain the stream and order evidence. Normal clean stop/start may reuse a stream only if the sole earlier activation group contains both clean-stop markers, has no pending deliveries and has no unread tail. An immediate restart before the producer finishes unregistering may conservatively refuse; retry only after both stops are confirmed. A runner stopped while actively executing an event does not write clean-stop evidence, even if the event later settles; reconcile possible external effects before reactivation. This is a transport check, not proof of financial reconciliation or gap-free history. On any known interruption, uncertain broker effects, unexpected group, missing cursor or pending/unread input, isolate writers and readers, reconcile broker and run state, preserve evidence and explicitly resolve the old stream before reactivation. Restored explicit registrations stay paused. Do not replay unknown effects. Full ordered recovery and protected execution remain deferred.

For an authorized candidate, run the following in each service's actual environment with Node 20.6+ (omit `--env-file=.env` when the runtime supplies the environment). The backend script path is `market-stream-service/redis-market.cjs` and the producer path is `redis-market.cjs`. In Compose use `docker compose exec` in the respective container.

```sh
# In coreza-backend/market-stream-service
node --env-file=.env redis-market.cjs audit
node --env-file=.env redis-market.cjs produce
# In coreza-backend, set CHALLENGE to the returned value and consume within 120 seconds
node --env-file=.env market-stream-service/redis-market.cjs audit
node --env-file=.env market-stream-service/redis-market.cjs consume "$CHALLENGE"
```

Use `audit queue` and `audit cache` to inspect the two existing roles separately. Only `produce` and `consume` write a random expiring probe stream. The writer requires local WAITAOF on its original connection. The reader verifies primary identity, selected DB, entry and nonce, reads via a group, reconnects, checks the three-part XAUTOCLAIM response, acknowledges and deletes that exact probe. Check for `probeTransport: verified`. This covers the probe connections only. Confirm the runtime registration and reader checks separately. Mismatch, timeout or insufficient access leaves the gate unverified. Use a separate port such as 6381. The write probe excludes port 6379 except for the isolated Compose service named `redis-durable`. Repeat after changing or reconnecting the services.

For the independent crash check run `node coreza-backend/scripts/redis-recovery-smoke.cjs /absolute/path/to/redis-server` on Linux, WSL2 or macOS with backend dependencies available. It starts its own private Unix socket and temporary data directory. It checks the connected PID, directory and configuration, confirms local WAITAOF on the original connection, kills only its child and checks exact recovery after restarting on that directory. Preserve the JSON evidence. Inspect retained private evidence on failure.

**Gate.** Require matching candidate audits, verified transport, a passing disposable recovery result and operator evidence of writable persistent storage, capacity and startup compatibility. Unknown or denied evidence blocks approval. A candidate report covers observable server settings only. Protected trading stays disabled. The provisional model covers process crashes on intact storage with verified fsync. A process kill cannot establish power-loss safety. Disk loss, rollback, failover, uncertain continuity or missing input require isolation of old writers, independent epoch evidence and operator reconciliation. No automatic replay. Supabase history and audit remain asynchronous.

## Authorized migration and rollback

1. Identify the exact Coreza process or container, effective endpoints, storage and clients. Preserve the original service and private settings. Inventory active workflows, broker orders, reservations, positions and fills, consumer groups, unread and pending IDs, BullMQ jobs, run history backlog, variable state and required TTLs. Exclude unrelated services.
2. Prepare a separate empty target and complete the checks above. For Compose, supply a new `COREZA_REDIS_QUEUE_VOLUME` and the candidate `REDIS_MARKET_STREAM_URL` in a separate staging environment and start only `docker compose up -d --no-deps redis-durable`. This uses a separate container and preserves the volatile `redis-queue` for export. Leave orphan removal disabled, including `COMPOSE_REMOVE_ORPHANS`. Do not run a full stack update or recreate the original container before the approved cutover.
3. In an approved maintenance window stop admissions and quiesce writers. Reconcile broker state, pending and unknown effects. Preserve broker-held protection. Drain or explicitly preserve outstanding work. Interrupted variable-dependent workflows require fresh activation. Stop on any uncertainty.
4. Take a consistent encrypted backup while the old service is accessible. Rehearse version-compatible restore or typed migration on disposable storage. Compare required keys, types, TTLs, digests, group cursors, pending IDs, jobs and history. Require approval for omissions. Never overwrite either volume.
5. Switch both services together, retaining encryption keys and checking process overrides. Verify transport, continuity and legacy operation with mock or paper only. Do not relabel stale events or run dual writers.
6. To roll back, stop new writers and reconcile all changes and effects since cutover before selecting an authority. Never resume from a stale backup. Retain both evidence sets, pending history and unknown orders. Retire only a verified Coreza-owned instance with separate approval.
