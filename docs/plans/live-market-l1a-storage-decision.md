# L1A-0 · Storage and recovery for live market events

**Proposed for review** against `dev` at `1d42db5bb4123ec47a70488f7dd8d53fd061eb85`.
[Delivery plan](live-market-l1-event-ownership-and-order-reliability.md) · [TypeScript contract](../../coreza-backend/src/live/eventLedger.ts)

Choose the existing Supabase PostgreSQL primary for protected admission, fencing, checkpoints and the FULL history outbox. Keep Redis Streams for transport. Use the same database for a separate account-wide intent and reservation transaction. The broker remains authoritative for executions and inventory. Keep protected activations disabled. This decision adds no schema, deployment, dependency or runner behavior.

## Why Redis cannot own these records today

`MarketDataSubscriber.appendToWorkflowStream` writes through cache Redis with approximate MAXLEN 1000. `WorkflowRunner` uses `createDedicatedStreamConnection` on queue Redis. Both derive the same user/workflow key. The endpoints can differ.

| Configuration inspected | Consequence |
|---|---|
| [Compose](../../docker-compose.yml) runs separate Redis 7 servers. Queue has 256 MiB, allkeys-lru, no snapshots or AOF. Cache has 512 MiB, volatile-lru and volume-backed AOF with default everysec fsync. | The runner can create an empty group on a different server. Queue restart can lose everything. Cache can lose recent writes (typically about a second, potentially longer under stalls), evict expiring keys or refuse writes. Neither has a configured replica or backup here. |
| [Installer](../../setup/setup.js) starts Redis with just port 6379. Both service examples use localhost DB 0. [Startup](../../setup/service-startup.js) checks PING. [Render](../../render.yaml) references one service. Overrides and Sentinel can select distinct masters. | Shared defaults allow delivery. Connectivity cannot establish persistence, safe promotion, capacity or restore behavior. |

No running Redis instance or configured deployment endpoints were available in this workspace. Before cutover, verify both clients against the same primary, logical DB and generation with a disposable stream round trip, including after reconnect. Inspect version, persistence and fsync settings, replication lag/promotion, eviction, memory, disk headroom, backup and restore evidence on the target. Require no eviction and bounded retention. Refuse startup on mismatch or missing evidence. Neither Lua atomicity nor Sentinel prevents rollback of an acknowledged fence.

**Failure budget.** Require zero lost committed ledger writes across runner crashes and database restarts on intact storage with WAL flush and synchronous commit. Redis restart may lose unadmitted input. Pause on uncertain coverage and reconcile admitted events from SQL. Pub/Sub delivery before admission has no lossless guarantee. Primary promotion, host/disk loss and point-in-time restore are outside automatic recovery. Fence old writers, prove continuity of commits and fence counters, reconcile broker state and source coverage, then require operator approval. Never resume from a rolled-back counter. No deployment is certified by this decision.

## Identity and retention

1. Bind the authenticated owner, workflow and nonempty reporting activation UUID to the exact `live_strategies.workflow_version_id` and source revision captured by `claim_reporting_activation`. Create one generation UUID and generation-specific key per stream lifecycle. Retain the binding through reconnect and takeover. Recreation requires a new generation after reconciliation. Never derive it from gateway timing.
2. The independently built [producer](../../coreza-backend/market-stream-service/src/types/marketEvent.ts) and [consumer](../../coreza-backend/src/live/eventLedger.ts) mirror the v1 envelope. Require provenance on every protected entry. Match it against the durable registration and the actual stream key. Use the Redis reply for the entry ID. Quarantine missing, foreign or stale provenance. Record only a bounded reason against the trusted source and entry. Keep legacy and editor deliveries separate.
3. Hash compact UTF-8 JSON of the fixed array `["coreza.live.event",1,userId,workflowId,activationId,generation,streamKey,entryId]` with SHA-256. Require canonical lowercase UUIDs, exact key bytes and canonical unsigned decimal Redis ID components. Store the lowercase hex digest and full tuple. Derive run UUIDv5 with activation UUID as namespace and `coreza.live.run.v1/<digest>` as name. Keep activation as history execution ID. Use the versioned event digest for protected variable invocation tokens, retaining node and invocation ordinal.
4. Hash canonical JSON (RFC 8785) of validated `data` separately. Exclude envelope timing. Treat any change to the original payload, graph, predecessor or variable revision as a conflict. Never use payload equality to deduplicate broker events. Keep only bounded secret-free metadata and references to immutable recovery data. Treat variable revision as a guard. Never persist the live variable registry in a checkpoint.

## Conditional transactions

After separate schema approval, add private tables with RLS, no client grants and service-role-only RPCs with fixed search paths. Recheck tenant, workflow, active reporting ID, graph and generation on every runner write. After acquisition also require the current owner UUID, matching fence and unexpired lease. Allow scoped reconciliation and history publication after stop. Lock workflow then activation in a consistent order. Use database time after locking, bounded requests and finite lock deadlines. Never hold SQL locks over Redis or broker calls.

| Record and key | Atomic change |
|---|---|
| Activation keyed by tenant, workflow and activation, one current generation | Compare expected owner and bigint fence. Acquire only if free or expired, increment on every acquisition including takeover. Renew, drain and release require the matching live owner and fence. Retain the counter on release. Takeover preserves unresolved work. |
| Event unique by source tuple, full digest and run UUID independently | Resolve existing entries first using their original claim. Pause on tuple, digest, graph or run ID conflict. For a new entry only, compare the engine checkpoint, variable revision and watermark with the durable predecessor. Claim the oldest eligible entry, pin its verified input and predecessor, and advance the admitted watermark and unresolved entry together. |
| Event progress under current fence | Advance claimed → executing → decided → committed → acknowledged by expected state. Only a fresh transition into executing permits engine work. Record timestamps, decision (including failure before any action), intent links and recovery reason. Reconciliation preserves the last proven state. |
| Account reservation and intent keyed by physical account/environment and unique logical effect | Lock the account, verify workflow allocation and available balance, reserve exact amounts and persist intent, fingerprint and client ID together. Authorize a single attempt under fence before dispatch. Retain unknown attempts across takeover. Reconcile fills through FillSyncWorker and PortfolioManager with scoped execution dedup. Require isolation from bypassing writers. |
| Outcome, checkpoint and FULL outbox keyed by event and immutable version | Commit outcome, verified intent links, recoverable post-state, applied watermark and history obligation together. Clear the unresolved entry only when safe to advance. Publish asynchronously by run UUID and version. Verify publication by scoped run, version and digest before clearing only that version. Retain the publication receipt. Keep unknown broker effects reserved independently. |

**Durable handoff.** Redis delivery stays pending while SQL claims the event. Store immutable inputs, checkpoints and FULL payloads in the same database. Each referencing transaction must insert or verify and retain the exact content before commit. A Redis key or hash alone cannot restore input. Keep referenced data through recovery and retention. Exclude it from cascading deletes and ordinary history cleanup.

## Recovery and rollout

- On timeout, read the primary by scoped identity. Without proof, stop admission and leave the entry pending. An existing claim never grants replay. Block later entries on missing input, lost variable RAM, unresolved risk or a source gap. Preserve the existing fresh-activation rule for interrupted variable workflows.
- Inspect the oldest pending entry at startup, takeover and periodically. Follow XAUTOCLAIM cursors in bounded pages through empty results to completion. Older pending entries block admission even before they qualify for reclaim. Order the activation by numeric stream ID, checking producer sequence within its domain. Pause on deleted IDs, stale signals or unexplained sequence regressions. Reconcile delayed fills independently. Trim only below the earliest unread, pending or recovery reference. Reserve recovery capacity and pause producers on count, byte or age limits.
- Issue an ACK target only after verifying the committed checkpoint, intent references and exact FULL outbox record or publication receipt. Use a generation-specific consumer group. Recheck that target under fence when recording acknowledgement. A committed redelivery can only repeat acknowledgement. After timeout or zero, verify generation, group continuity, delivery and pending state before marking acknowledged. Missing evidence requires recovery. Expose the blocking entry and reason to authorized operators even with logging silent.
- Drain legacy registrations before cutover. Keep protected records outside `StreamingLifecycleAdapter.clearSessionData`, runner key scans, run TTLs and history clears. On rollback stop new admissions, drain or fence active work and retain readers, reconciliation, pending history and dedup records through the redelivery and audit horizon. Never downgrade an active generation or expire unresolved records.

## Compatibility and fault cases for implementation

| Input or failure | Required result |
|---|---|
| Same entry with optional timing present or absent, reordered data keys and a new consumer | Producer and consumer agree on provenance. Payload digest, event digest and run UUID stay identical. |
| Same Redis ID under a new generation, or an old envelope copied to the new key | The fresh binding yields a distinct identity. Quarantine the copied envelope without overwriting an existing claim. |
| Entry A committed, B advanced the checkpoint, A redelivered | Resolve A against its original pins and history version. Never rewind B or create a second run. Changed payload or corrupted original pins require recovery. |
| Lost claim response, owner takeover or delayed dispatch | No execution permit from readback. Reject stale writes, retain any authorized attempt as potentially sent and block replacement until reconciled. |
| History published before XACK response loss | Use the exact publication receipt and group evidence. A different version or a missing pending entry alone cannot prove success. |

**Review gates.** L0 v2 means were 1.626 ms for Redis run creation, 3.050 ms for outcome, 1.466 ms for ACK and 125.11 ms for asynchronous SQL batch upsert. Individual RPC latency remains unknown. Limit synchronous writes to safety transitions and durable handoff. Measure claim, dispatch authorization, commit and recovery separately under contention, including tail latency, retained bytes and operating cost. Require approval of topology, capacity, schema, account policy and the [fault matrix](live-market-l1-event-ownership-and-order-reliability.md#8-acceptance-and-fault-matrix) before rollout. No new measurements or fault validation in this slice.
