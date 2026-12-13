# L1A-2 Redis qualification record

On 2026-12-13 the review examined PR #1075 at `ea9d35de8d8204cd22366d8794bc745197fc7396`. The review used code inspection. The user's no-testing request left the Redis commands unexecuted. No provider, primary, database, volume, executable digest or recovery digest was verified for this revision. Earlier audits of managed WSL2 Redis 8.0.5 are historical.

| V1.3 check | Result | Evidence still due on the approved disposable target |
|---|---|---|
| Modern server and ACL | Unknown | Run both package audits and `audit-authority`. Record the pinned artifact, version, matching primary and selected DB, and the command and key permissions. |
| Persistence and capacity | Unknown | Record the persistent volume identity, writeability, free disk and memory headroom, and the AOF and eviction settings. |
| Crash recovery | Unknown | Run the pinned crash harness and record the matching before/after digests, changed Redis run ID, and restored pending-entry evidence. |
| Uncertain durability | Unknown | Run the `--simulate-insufficient-fsync` and `--disconnect-before-fsync` modes. Record the separate rejection results. |
| Cross-service transport | Unknown | Run `produce` and `consume` against the same audited identity. Record transport success and wrong-route, wrong-DB and timeout results. |
| Provider compatibility | Unknown | Record setup, start, reinstall, occupied-port and version rejection, configuration preservation and unrelated-listener results on the intended provider. |
| Cutover | Outside this approval | Separate operator approval and reconciliation are required for any cutover. |

Use the exact commands in the [Redis runbook](../redis.md#qualify-a-disposable-redis-target). The crash harness currently requires an independently verified Redis 7.4.12 executable that runs with an empty environment. Results from that executable qualify only the build and provider exercised. The next gate is Q1 verification on the approved target. Atomic ownership, the durable writer and event admission require both Q1 acceptance and the prerequisite merge of PR #1075. `protectedReady` remains false.
