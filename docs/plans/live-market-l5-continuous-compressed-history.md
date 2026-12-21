# L5 — Continuous compressed history for live market workflows

**Status** — Proposed implementation plan. Baseline [dev at 9540c9eb](https://github.com/Coreza-io/coreza/tree/9540c9ebca66bcd4e1df6f023a469776c7baec3f). All L5 tasks are open. This document changes no runtime behavior, schema, retention policy or rollout setting.

**Goal** — A live activation can run through a trading session or across many days, continuously archive complete execution results, serve recent and older history, and release verified staging bytes while execution continues. An acknowledged event with a required FULL result must have a recoverable copy throughout the approved failure model. New packed activations stop inserting detailed SQL rows for each event. Compression runs outside the decision and source acknowledgement path.

**First implementation decision** — Benchmark a durable Redis history journal first. Keep the existing SQL reporting path as the control. Compare an isolated local journal before committing to that extra operational dependency. Choose one production handoff after the evidence review in P0. Defer activation if neither meets the safety, capacity and cost gates. Do not build two production writers.

## 1. Current system and scope

Follow [the live roadmap, section 9](live-market-data-workflow-performance-and-reliability.md), [the Redis authority decision](live-market-l1a-storage-decision.md), [L4](live-market-l4-full-completion-and-redis-optimization.md), [L4 retirement fixes](live-market-l4-pr-1115-remaining-fixes.md) and [backtest H02/F3-B](backtest-history-archive-pr1025-completion-and-hardening.md). The following is source evidence at the baseline. Runtime enablement, platform qualification and measured savings are unknown. Paths starting with `src/` below are relative to `coreza-backend/` unless marked frontend.

| Feature | Backtest today | Live today | L5 deliverable and proof |
| --- | --- | --- | --- |
| GZIP | `backtest/session/history/ArchivePack.ts` encodes blocks and index, uses raw bytes when smaller | No equivalent live pack encoder on the reviewed stream path | P2 · verified exact round trip across mixed raw/gzip blocks |
| Durable history journal | `HistoryArchiveConfig.ts`, `openHistorySpool.ts`, `DurableHistoryJournal.ts` and SQLite backend support configured capture | Managed Redis run hashes and separate protected FULL obligations exist. Neither demonstrates the proposed continuous journal on all live routes | P0/P3 · durable sequence, append receipts, gap reconciliation and bounded recovery |
| Compressed packs | `ArchivePublisher.ts`, `JournalStorage.ts`, archive SQL and `PackedHistoryRead.ts` | Reference runs publish to SQL. Graph deduplication does not compress results | P1/P4 · one publication per immutable range, private objects, compact SQL metadata |
| Background worker | `HistoryArchiveWorker.ts` scans eligible runs, guards capturing runs with terminal recovery checks | `workers/RunSyncService.ts` already defers SQL work and has separate protected passes | P4 · dedicated bounded scheduling inside the existing backend |
| Continuous archive and reclaim | Terminal-oriented worker is useful precedent. No change to backtest scope | Missing verified rolling pack publication and reclamation | P4–P7 · show multiple published and reclaimed ranges before stop, including a sparse last range |

### Current write and read boundaries

- `services/WorkflowRunner.ts` allocates a random run ID in `executeMessage`, records terminal success/failure/cancellation through `utils/redisRunStorage.ts` and separately calls `XACK`. A run ID allocated again on retry cannot establish source idempotence. Managed admission uses `utils/streamHistoryGate.ts` and tracks pending work. Neither a successful Lua reply nor a zero pending count alone proves an event is safe.
- `RunSyncService.syncPendingQueue` validates managed fields, distinguishes linked and unlinked history, publishes via `publish_reference_live_runs` or the legacy upsert, then performs conditional cleanup. Its candidate iteration is not an event ordering contract. `syncProtectedRuns`, `live/redis/redisOwnershipAuthority.ts::syncOutcomeHistory` and `workflow/WorkflowRunRepository.ts::publishProtectedLiveHistory` have independent receipt and retirement requirements. `src/index.ts` calls `RunSyncService.start()` without protected options. Do not assume those protected guarantees on the ordinary route.
- `workflow/WorkflowLifecycleService.ts`, `StreamingLifecycleAdapter.ts` and `20261217080400_stream_history_lifecycle.sql` coordinate producer and runner settlement, Redis gate, SQL pin and release. Preserve the checks for unread input, pending deliveries and retryable stop. The protected SQL publication and retirement migrations enforce additional uniqueness and ownership.
- `workflow/WorkflowQueryService.ts`, `WorkflowRunRepository.getExecutionHistoryScope`, `routes/workflow.ts`, frontend `src/hooks/useExecutionHistoryScope.ts` and `useExecutionHistory.ts` select scope and graph. Live listing, detail and realtime use `workflow_runs`. Frontend `src/pages/Dashboard.tsx` queries that table for counts and the last 50 roots. These consumers must work after per-event SQL writes end.

### Eligibility and exclusions

| Path | Migration rule |
| --- | --- |
| New reporting-linked streaming activations, including eligible paper/live workflows | First candidate. Opt in per activation only after this exact route has verified L1 admission, durable outcome, order safety, recovery and ACK. Paper qualification precedes live use. |
| Unlinked streaming activations | Separate cohort after parity for null public execution ID, private activation binding, newest-scope resolution, 24-hour unlinked pruning and workflow deletion. Keep current path until P5–P7 qualify it. |
| Protected live delivery | Separate cohort after the protected authority accepts a verified packed receipt and retains equivalent event, delivery and run uniqueness, source binding and retirement proof. Keep protected SQL publication until then. |
| Already running, stopped legacy, queued manual, scheduled, webhook, editor, cluster and backtest | Preserve current writers and readers. No mass conversion, legacy inline worker revival or change to backtest logging. |

All eligible live cohorts must be accounted for before declaring L5 complete. A first-cohort release is partial. Mixed versions must never choose different sinks for the same activation. No change to broker routing, order intents, portfolio allocation, fill deduplication, warmup, indicator checkpoints, strategy scheduling, graph semantics or the lifetime of `$vars`. The archive is execution history. Broker and L1 financial evidence stay under their existing authorities.

## 2. P0 — Measure, select and qualify the handoff

**Deliverables** — Checked-in comparison, selected failure model, sizing worksheet, consumer inventory and decision before production dependencies or migrations. Recheck branch, setup and migration state. Record deployment assumptions explicitly.

| Candidate | What to measure | Failure and operating cost |
| --- | --- | --- |
| Control · current Redis to SQL | Result bytes, SQL rows, indexes, WAL, network, sync lag, CPU and history query cost | Known data contract. Keep if packed storage fails acceptance. |
| A · Redis-first journal, preferred trial | Add bounded ordered descriptors referencing exact immutable FULL bytes on a qualified primary. Measure confirmed persistence, memory, AOF growth/rewrite, network and contention. | Smallest change when outcome and journal can commit together. Requires proven persistence, no eviction of obligations, restart identity checks and capacity during a remote outage. |
| B · separate persistent local journal | Compare per-event durable sync and group commit windows of 1, 5 and 10 ms on representative storage. Measure actual allocated disk, fsync tails, CPU and recovery. | Adds a second durability boundary, volume affinity, free-space management and a handoff protocol. Host or volume loss requires independent protection if in scope. |

- [ ] Establish the supported Redis server, persistence confirmation primitive, route, connection affinity, retry semantics, topology, filesystem and restart behavior from the actual L1 qualification record. Verify atomic keys are colocated. A lease, pipeline, configured AOF or application write success alone is insufficient. Crash after write before confirmation must leave an inspectable idempotent record. Different server incarnation requires L1 requalification. Never assume automatic failover or cross-server atomicity.
- [ ] Define which failures must preserve acknowledged FULL bytes. Exercise process kill, restart, disconnected client, storage outage, host loss and failover separately. A single durable volume cannot satisfy a required volume-loss guarantee. If that guarantee is required, retain an independently durable copy before ACK or block the cohort.
- [ ] If B wins, use a separate private live directory, persistent spool UUID, ownership lock, quota and checkpoint. Never share backtest `history.sqlite`, leases or tables. Linux persistent storage is the first reference. Native Windows requires independent crash, locking, ACL, disk and recovery evidence. Reuse proven platform primitives only. B must show a benefit after including the retained Redis obligation and receipt cost.
- [ ] Compare equal complete work with L0 clocks and identical synthetic fixtures. Establish numeric budgets for p95/p99 decision and ACK regression, time to first visible history, peak memory, outage duration, catch-up time, query latency, retention and total cost before judging the candidate. Record historical payload distribution including worst supported single result, not only averages. Get explicit design approval for the selected store, retention, capacity and deployment model.

**Exit** — Select A, B or defer. Implementation can use isolated fixtures while L1 qualification proceeds. Activation requires the real supported path to pass. An unavailable authority, missing stable event identity or unconfirmed ACK protection is a blocker for that path.

## 3. P1 — Establish the live contract and durable catalog

**Depends on P0.** Proposed location `src/live/history/`. Use a narrowly scoped live history repository and typed database results. Keep lifecycle ownership in the existing services. The following names describe proposed contracts.

### Identity, ordering and completeness

- Bind every operation to server-derived tenant, workflow, activation, immutable workflow version and source revision, archive generation, sink version and source identity. Persist the selected mode once during startup before opening the gate. Use a fresh generation UUID, separate from ownership epochs and retry tokens. Reconnect never resets sequence or changes generation.
- Resolve stable event identity and delivery locator through `live/eventIdentity.ts`, `protectedDelivery.ts` and the applicable L1 authority. Use `deriveEventIdentity` and its deterministic run identity where the trusted provenance contract applies. Bind the run ID under admission and reuse it on redelivery. Keep the market-stream identity codec in sync. Reject a second mapping or mismatched FULL digest. Use positive, increasing 64-bit sequence values per generation, decimal strings across JSON and Redis boundaries. Do not derive sequence from wall time, unordered scans, UUIDs or unsafe JS numbers.
- Maintain source coverage separately from archive sequence. Each accepted terminal history obligation has exactly one FULL slot. Duplicates refer to their original disposition. Invalid/quarantined inputs retain L1 disposition evidence without fake successful rows. An unresolved input blocks a complete coverage claim even if later history exists. Keep the source-to-run binding and uniqueness proof through the approved recovery horizon.
- FULL v1 stores the original immutable result bytes or their exact documented lossless representation, status, error, timing, counts, permitted revision metadata, run identity, graph reference and source binding. Include all current node outputs, loop invocations, errors, partial results and financial precision. Preserve null versus absent and the exact protected artifact digest. Never serialize variable registries, credentials, editor projection flags or duplicate graph bodies. Preserve canonical node IDs and cluster hierarchy. Validate against the actual legacy read contract, including failed events without a result.

### Proposed schema and installation

Add forward-only migrations under `supabase/migrations/`. Do not edit the original archive, protected live history, graph-reference or stream lifecycle migrations.

| Record | Essential fields and constraints |
| --- | --- |
| `live_history_generations` | Unique owner/workflow/activation/generation and one selected mode per activation. Immutable graph binding, linked/unlinked policy, capture state, last committed sequence, final expected count when closed, coverage proof, status totals, byte totals, retention epoch and tombstone. Enforce graph retention until the final readable dependency goes away. |
| `live_history_packs` | Unique generation and pack number, first/last sequence, count, source coverage digest, format and codec policy, directory, time bounds, status counts, object key, raw/stored sizes and hashes. Record claim epoch, owner, expiry, retry state and verification. Prevent overlap, duplicate publication and gaps under a generation row lock. |
| Usage and cleanup | Transactional tenant byte reservations, committed usage and pending deletion. Reuse pack rows for cleanup state where possible. Keep tombstones and bounded retry records until stale writes and physical deletion are resolved. |
| Private `live-history` bucket | Server-generated path from validated owner, workflow, activation, generation and immutable pack identity. Never accept caller object paths. Keep public listing, direct client writes and signed-link bypass disabled. |

- [ ] Implement scoped operations for open/readiness, claim/renew, publish/readback, close/finalize, list, clear/expire and confirm deletion. Verify tenant, graph, generation, current claim and tombstone inside protected writes. Reserve quota once under lock. Define consistent lock order with existing activation locks, clear and deletion. Use database time for leases. Grant mutations only to intended backend roles, set restricted search paths, enforce RLS and revoke broad execution rights. Verify actual role behavior through the Data API.
- [ ] Keep event summaries and run locators in bounded pack indexes. SQL holds generation and pack metadata, no new detailed row per event. Retain independent safety receipts where required. Before protected cutover prove how the existing unique event/entry constraints, retirement checks and graph guards are preserved after publication. If equivalent uniqueness needs additional durable compact safety records, specify and measure these separately before enabling that cohort.
- [ ] Update generated types, `setup/bootstrap-manifest.js`, `setup/setup.js`, `setup/supabase-management.js`, readiness checks and `docs/SETUP.md` where applicable. Verify clean install and upgrade from the current schema on an isolated target. Check actual bucket permissions, RPC signatures, schema cache, limits and legacy client behavior separately from the migration ledger. Missing capabilities keep new L5 admission disabled.

**Exit** — Duplicate opens resolve to one generation. Wrong owner, stale epoch, overlapping range, quota race and stale clear are rejected. Old data stays readable. New mode cannot start with an incompatible publisher or reader.

## 4. P2 — Build and verify the pack format

**Depends on P1 format decisions.** Implement `LiveHistoryCodec.ts` and `LiveArchivePack.ts`. Share only proven byte-range, gzip and digest helpers from backtest history, extracted to a neutral location if dependency rules require it. Keep backtest V2 bytes, tuple shape, bar validators, object paths and reader behavior unchanged.

1. Encode length-delimited versioned records with explicit byte lengths. Bind each block to generation and sequence range. A live summary includes sequence, run ID, status, started/completed times, supported filter fields and block/record locator. Keep raw timestamps and precise values in FULL. Bound index bytes independently and store no complete results in summaries.
2. Seal immutable segments on the first byte, count or age threshold, on controlled stop and on shutdown where possible. Use a timer independent of new arrivals. Group compatible segments into independently decodable blocks with bounded pack assembly time. Never mix tenants, workflows, activations, graph versions or generations.
3. Benchmark async gzip levels 1, 3 and 6 against raw. Select raw per block or index when gzip is no smaller. Store format, codec, offsets, compressed and uncompressed lengths, both digests, counts and time bounds. Pin encoder settings and block membership per claimed pack. Preserve staged bytes or guarantee repeatable rebuild across upgrades. A byte mismatch on retry requires reconciliation.
4. Validate directory size, offset arithmetic, nonoverlap, count, identity, sequence continuity, compressed length/hash and capped decompression before returning data. Check decoded length, hash and record binding. Reject unsupported versions, malformed indexes, oversized output and trailing records. Never use synchronous compression in a runner.

| Starting experiment only | Candidate | Reason to change |
| --- | --- | --- |
| Segment | 256 events, 1 MiB raw or 5 seconds, whichever comes first | Smaller for visibility, larger for object cost |
| Block and pack | Up to 512 rows and 4 MiB raw per block, up to 8 blocks and 32 MiB raw per pack, 12 MiB stored data plus 4 MiB index ceiling | Backtest reference limits. Preflight raw fallback, metadata and provider limits. |
| Publish delay | Force a partial pack by 15 seconds from oldest staged event, immediately on stop | Tune against current visibility and sparse activation object count |
| Parallelism | One outstanding claim per generation, initially two uploads per backend, separately bounded compression | Reduce if CPU, event loop, DB or memory pressure affects execution |

Do not make the trial limits a smaller supported result contract. For a valid oversized event use an explicitly bounded singleton or a versioned multi-part record with exact reassembly, atomic visibility and all-part verification. Size this against P0 measurements before rollout. Unsupported sizes must be rejected before unsafe admission when knowable. An unexpected post-execution overflow preserves original evidence, blocks unsafe ACK and enters reconciliation without rerunning strategy effects.

**Exit** — Round-trip an exact FULL corpus including Unicode, large incompressible outputs, financial decimals, failed and cancelled runs. Corruption fails closed. Decode historical backtest fixtures unchanged.

## 5. P3 — Capture and acknowledge safely

**Depends on P1 and the P2 record contract.** Integrate `WorkflowLifecycleService`, `WorkflowRunner`, `redisRunStorage`, `streamHistoryGate`, the Redis key builders and the qualified protected authority. Add a live journal writer with recovery. Preserve the existing validated L3 result and L4 graph reference.

1. **Prepare.** Resolve owner, graph, reporting policy, route and generation. Reserve bounded capture capacity before allowing new work. Register exactly one writer with current authority and fencing epoch. Open only after durable mode binding, storage health, correct key placement and recovery checks. If startup fails, distinguish never-opened from possibly admitted. Retain uncertain generations for recovery.
2. **Admit.** Extend the existing qualified admission transaction with the stable run mapping, history obligation and capacity reservation. Keep execution permit, order intents and ledger authority under L1. Prevent concurrent or duplicate claims from allocating another run. Never derive trusted identity from headers or archive contents.
3. **Finalize A.** At the existing protected terminal transition, validate epoch, expected source, activation and exact outcome. Atomically record the immutable FULL artifact or protected reference, sequence mapping, pending descriptor, counter and idempotent receipt on the same qualified store. Reuse bytes where possible. Prevalidate types, sizes and conditions before writes. Handle partial script errors explicitly. Confirm durability under the selected policy on the owning connection before releasing the history obligation for source ACK. Do not place an arbitrary TTL on unresolved entries.
4. **Finalize B only if selected.** Persist the exact pending obligation under L1 first. Append by stable identity to the locked live spool, durably sync content and recovery metadata, then conditionally bind the exact append receipt back to the current authority. Reconcile both stores on ambiguous completion. A stale append can leave an orphan but cannot authorize ACK. Keep unresolved authority evidence until the equivalent handoff is approved. Benchmark bounded group commit across independent workflows without parallel state mutation within one workflow.
5. **ACK.** Require the event's confirmed journal receipt plus every existing execution, order, financial and source disposition condition. Compression, upload and catalog publication remain asynchronous. A lost reply requires checking the exact stored receipt, current owner and durability evidence. A committed redelivery follows L1 ACK-only handling. Missing or conflicting evidence stops progress. Never execute orders again to regenerate history.
6. **Route.** Use a distinct generation-bound pending index. Ensure old `RunSyncService` scans, generic expiry and cleanup cannot select packed obligations. Preserve existing SQL routes for all other modes. Do not add unrecognized fields to a managed hash and rely on old validators to ignore them. During shadow comparison keep existing publishing and ACK as sole authority. Copy only from an isolated fixture or approved mirror with independent cleanup.

**Exit** — Crash at each boundary before and after confirmation. Every acknowledged required result is reconstructable, no duplicate execution or logical row appears, and unresolved events remain visible to recovery. No event waits for gzip, object storage or a remote pack commit.

## 6. P4 — Archive continuously and reclaim verified prefixes

**Depends on P1–P3.** Implement `src/workers/LiveHistoryArchiveWorker.ts` plus a small live publisher and private storage client. Register startup recovery, readiness, cancellation and bounded shutdown in `src/index.ts`. Reuse existing scheduling conventions. No new service or queue infrastructure is required initially.

**Progress invariant** — Within a generation, `reclaimed ≤ receiptConfirmed ≤ published ≤ sealed ≤ captured`. Each value is the last contiguous verified sequence at that stage, initially zero. Preserve a durable base checkpoint after reclaim. Gaps cannot be hidden by advancing the maximum observed number. A complete activation also needs final source coverage and the closed cutoff.

| Step | Required behavior |
| --- | --- |
| Discover | Scan a bounded fair work index on startup, timer and wakeup. Recover work after lost notifications. Round-robin tenants, reserve live resources and limit work per pass by raw bytes, rows, time and in-flight bytes. Handle sparse timers without polling every activation on every event. |
| Seal | Freeze the next contiguous range and persist the boundary, digest, count and source coverage. Allow later capture immediately. An open tail is never reclaimed. Empty timers create no objects. |
| Claim | Build a deterministic pack descriptor for that range. Atomically compare the previous published checkpoint, generation, range, quota and tombstone. Grant a renewable claim with monotonic fence and expiry. A successor resumes the same descriptor. |
| Upload | Create the immutable private object without overwrite. On conflict or timeout fetch and verify the existing bytes. Verify full size and content digest by reading the stored object, then validate directory and decoded coverage. Include verification egress in cost. Different bytes are a blocking conflict. |
| Publish | Recheck claim epoch, lease, previous prefix, graph and clear state in one SQL transaction. Commit the pack directory and receipt, advance the contiguous prefix, update counters and settle the reservation once. Readers only see committed metadata. Lost SQL responses use exact descriptor readback. |
| Confirm | Record the verified remote receipt at the journal authority, conditional on generation, epoch, range and hashes. If the publisher crashed after SQL commit, independently verify the catalog and object before repairing the missing receipt. For protected outcomes, extend `syncOutcomeHistory` to verify exact event membership and digest against the published pack before `updateOutcomeHistory` records publication. Preserve `cleanOutcomeHistory` confirmation and financial-allocation exclusion. Test head-of-line blocking when the reporting cursor exposes only the first pending record. Supply bounded read-only enumeration of eligible committed artifacts if batching requires it. Never mark a pending event published to discover the next one. |
| Reclaim | In bounded batches, compare exact retained versions and the durable receipt, remove only verified staged bytes and advance the reclaim checkpoint safely. Preserve unresolved safety records and references. Update gate pending exactly once per obligation. Never drop an entire activation key or assume SQL and Redis commit together. |

**Example** — While events 257–410 are arriving, the worker publishes 1–256. If it dies after the SQL commit, the next worker verifies that same pack and repairs the receipt for 1–256. It can then release only those staged bytes. Later events stay untouched. If 257 cannot be verified, 258 cannot advance the contiguous published checkpoint.

Use bounded exponential backoff with jitter, deadlines, abort signals and retry state. Separate transient failures from permanent identity, schema or corruption faults. A stale upload may leave an unreachable object. Reconcile orphaned objects only after checking all claims, generations and tombstones. Claim expiry alone never authorizes deletion. A failed tenant must not block another tenant or compete with order/fill recovery.

**Exit** — Publish and reclaim repeatedly during one open activation. Demonstrate a stable staging footprint over many rotations, no duplicate charge or publication after lost replies, and no deletion of the last recoverable copy.

## 7. P5 — Serve history without per-event SQL rows

**Depends on P1/P2.** Develop against fixtures while P3/P4 proceed. Deploy before enabling packed writers. Extend `WorkflowRunRepository`, `WorkflowQueryService`, `routes/workflow.ts` and the relevant frontend hooks and Dashboard.

- [ ] Return an explicit history mode from the existing execution-history scope along with authorized activation ID, version, generation, published watermark, available counts, freshness, capture state and clear epoch. Keep graph resolution and known-version omission. Resolve unlinked history through an opaque owned scope, never imply it is a reporting-linked execution.
- [ ] Add backend list and detail routes under the existing workflow router, for example `/:workflowId/live-history/:activationId` and `/:workflowId/live-history/:activationId/events/:runId`. Check authenticated owner, workflow, activation, generation, version and retention on every request including cache hits. No client-supplied storage paths. Return a generic missing result for foreign identities.
- [ ] List by pack time bounds and status aggregates, then read only required index ranges. Preserve status, date bounds, direction, stable time plus ID ordering and applicable filters. A pack sequence is not a timestamp sort. Merge overlapping ranges correctly, bound each scan and return continuation even when a filtered page is empty. Bind an opaque signed cursor to owner, scope, generation, clear epoch, filters, order, snapshot watermark and last key. New arrivals appear on refresh without shifting older pages.
- [ ] Return a verified locator with each summary. Direct links with only a run ID use bounded resumable index search or a proven compact locator. Confirm sequence and run ID inside the authorized pack. Fetch one verified block for ordinary details. Handle exceptional multipart rows within their explicit budget. Verify range responses and reject unsafe full-object fallback. Cache by owner, generation, object digest and range with byte and concurrency caps. Recheck access and tombstone before returning in-flight reads.
- [ ] Display the published prefix immediately. If P0 requires fresher history, merge a bounded read-only confirmed journal tail under the same snapshot, deduplicated at the sequence boundary. On reclamation during a read, resolve against the committed pack. Otherwise display an explicit pending count and last publication time. Never show a delayed archive as an empty completed run. Distinguish capturing, partial, complete, retrying, blocked, corrupt, clearing, cleared and expired from trading status.
- [ ] Update frontend `src/hooks/useExecutionHistory.ts` and `useExecutionHistoryScope.ts` and their types. Drive scoped refresh from the compact published watermark with bounded polling or authorized notifications. Keep current realtime behavior for legacy rows. Cancel stale requests and invalidate selected details on owner, generation, version or clear change. Preserve Output Data, loops, clusters, node identity and exact historical graph rendering.
- [ ] Replace Dashboard direct-only counts and recent roots with an owner-checked aggregation of legacy rows and published pack summaries. Merge last 50 globally by stable order and preserve existing error details safely. Exclude shadow copies and cleared generations. Inventory backend list/detail routes, exports, reporting, recovery and all SQL consumers of `workflow_runs`. Prove they remain equivalent or keep that cohort disabled. Never compute financial truth from compressed debug output.

**Exit** — Compare existing and packed responses for identical fixtures, page through concurrent publication without duplicates, and open details before and after restart. Verify counts, newest scope, direct links, permission changes, sparse filters and clear races in the browser.

## 8. P6 — Stop, retention, recovery and deletion

**Depends on P3–P5.** Extend both the Redis lifecycle and SQL stop guards. Keep capture state, publication state and strategy state distinct.

1. **Stop execution first.** Close admission with the owned token. Settle reader and producer, deliveries, final outcomes and fill obligations. Recheck the exact group, cursor, unread tail, pending entries and both retirement proofs on the correct route. An unavailable archive must never prevent requesting an immediate trading stop.
2. **Close history.** Freeze the final sequence and source coverage after settling all admitted writers. Seal the short tail immediately. A zero-event activation requires an explicit verified zero cutoff. Keep streaming history closed and graph pinned while outstanding. Return the existing reconciliation response with activation and failed stage when the bounded wait expires. A retry resumes the same generation with a current authorized token.
3. **Finish.** Require verified contiguous publication and durable receipts through the cutoff, no missing accepted outcome, settled gate counts and all L1/L4 release conditions. Atomically validate the generation completion record in the SQL stop transaction. Preserve any unfinished reclaim checkpoint independently. Keep the historical version protected separately after releasing the active pin. A stale stop cannot release a successor.
4. **Recover.** On restart reconcile the catalog, selected journal, claims, source proof and pending counters before allowing a writer. Resume archival only from proven bytes. A corrupt or missing sole copy requires reconciliation and explicit incomplete status. Never use history as a strategy checkpoint, restore `$vars`, replay a broker action or resume a variable-dependent activation that lost RAM. Preserve interrupted activation rules.
5. **Clear and expire.** Initially allow clear only on stopped, fully settled history. Reject active or unresolved clear. Under the generation lock, tombstone and fence publishing, hide reads, invalidate caches/cursors, then asynchronously delete verified objects in bounded idempotent batches. Confirm absence before releasing physical usage. Keep failed deletions retryable. Fence stale uploads and rescan orphan paths after late completions. Coordinate `clear_live_execution_history_batch`, `prune_unlinked_execution_history`, workflow/version deletion, account deletion and graph guards. Do not cascade away the sole deletion manifest.
6. **Retention.** Preserve current linked policy and unlinked 24-hour semantics unless explicitly changed. For unlinked expiry retain per-record time filtering and safe whole-pack deletion only after all eligible records expire. Resolve any required finer physical deletion before cohort rollout. No active history pruning by default. A 24/7 workflow needs an approved retained-storage budget and policy. Distinguish bounded staging from ever-growing remote storage. Quota pressure never authorizes silent history loss or removal of orders, reservations, fills, audit or dedupe evidence.

**Exit** — A stopped activation can finish after worker recovery without reopening execution. Old work cannot resurrect cleared data. An active or unresolved generation cannot lose its graph. Backtest, manual and unrelated users remain unaffected.

## 9. P7 — Capacity, performance and qualification

**Depends on P0–P6.** Record measured limits for each supported deployment. Enforce them in admission and the worker, including per-tenant fairness and separate resources for backtests.

### Capacity worksheet

- Raw input bytes/second = sum of each workflow's measured events/second × actual encoded bytes/event. Calculate burst windows from recorded totals. Include headers, descriptors and index bytes.
- Required staging = peak sustained bytes/second × supported outage seconds × measured storage amplification + in-flight events, open packs, persistence rewrite/checkpoint overhead and emergency reserve. Account for physical allocation and reusable pages separately. Include Redis, local disk if selected, concurrent raw/encoded buffers and download caches.
- Catch-up seconds = backlog bytes ÷ (verified reclaim bytes/second − continuing input bytes/second), both in original bytes. If the denominator is zero or negative, the workload is unsupported. Track oldest outstanding age as well as bytes.
- Total retained cost = actual compressed objects, indexes, SQL metadata and replicas plus request, verification, read and deletion costs. Track object count per activation at low rates. Compare with current SQL growth, indexes, WAL, retention and network. No compression ratio is guaranteed.

**Illustrative sizing only** — At 100 workflows × 1 event/s × 23,400 seconds there are 2.34 million events. At the roadmap's illustrative 8,360 bytes/event that is 19.56 GB raw per session. One hour of outage needs 3.01 GB raw before amplification or reserve. A full day at that rate is 72.23 GB raw. With a forced flush every 15 seconds, 100 continuously active independent generations could create 156,000 timer-driven packs per 6.5-hour session without other thresholds. Measure this request cost before selecting the interval. Do not extrapolate backtest compression ratios to live data.

**Backpressure** — Define measured warning and hard thresholds for retained bytes, age, free capacity, retry count and outstanding work per tenant, generation and deployment. At warning, accelerate safe draining within limits and reject new activations when headroom is insufficient. Before exhausting the emergency reserve, pause new affected admissions via L1 and preserve pending input and in-flight outcomes. Keep cancellation, broker reconciliation and fill processing available. Resume only after verified recovery below the configured recovery threshold. Never silently switch an existing generation to SQL, discard details or ACK to reduce backlog.

**Telemetry** — Extend `src/utils/metrics.ts` and backend readiness with bounded labels for mode, stage and outcome. Measure append and persistence latency, decision and ACK latency, seal age, pending bytes, event count and oldest pending age, compression CPU, ratio including raw fallback, upload and verification bytes, publish lag, claim conflicts, retries, corruption, reclaim rate, cleanup backlog, view freshness, range requests and cache footprint. Include event-loop lag, memory, GC and queue competition. Avoid payloads, credentials, raw IDs and high-cardinality metric labels.

### Required implementation evidence

| Scenario | Pass condition |
| --- | --- |
| Same ordered market trace on control and candidate | Exact FULL reconstruction, graph/version, invocation order, success/failure/cancellation, financial results, order intents, partial fills, balances and allocations match. No duplicate effects. |
| Crash before or after append, durability confirmation and ACK | Verified outcomes reconcile once. No acknowledged FULL lost. A missing proof blocks unsafe progress. |
| Append reply lost, duplicate, invalid input or source gap | Same stable identity resolves once. Quarantine and unresolved gaps never masquerade as completed history. |
| Crash at seal, claim, upload, verify, SQL commit, receipt or reclaim | Resume the correct stage. One visible range, one quota charge and no loss of the sole copy. |
| Competing workers, lease expiry, owner takeover, changed Redis identity | Stale writes, receipts and deletes are rejected. No successor can be stopped by an old generation. |
| Sparse workflow, session burst, multi-day stream and backtest contention | Age-based visibility, repeated active reclamation, stable memory, bounded fairness and positive catch-up margin. |
| Storage/DB outage, exhausted quota, disk full, corrupt or missing pack | Recovery or explicit blocked state, no unverified ACK or destructive cleanup. Critical trading recovery remains available. |
| Forged locator, foreign tenant, tampered cursor, oversized decompression or stale cache | No cross-owner access, unbounded download, stale results or partial trusted response. |
| Clear during upload/read, workflow deletion, expiry, stop/start and rollback | No resurrection, dangling graph or stranded pending work. Legacy history, Dashboard and unlinked behavior remain correct. |
| Protected delivery and retirement | Equivalent source/event/run uniqueness and protected receipt validation. Old SQL retirement rules cannot silently permit deletion. |

- [ ] Start with `coreza-backend/tests/explicitMarketDelivery.test.ts`, `workflowRunExecutionHistory.test.ts`, `workflowResultContract.test.ts`, `backtestHistoryTiming.test.ts` and related live identity, cancellation and accounting suites. Add focused journal, codec, worker, migration, integration, fault and browser cases for the table above. Capture baseline failures separately.
- [ ] From `coreza-backend/` run `npm run validate:module-boundaries`, `npm run build` and focused `npm test -- --runInBand` suites. Run market-stream package checks if touched. At the root use `npm run build` and `npm run test:browser` with relevant history and Dashboard specs. Check package scripts at implementation time.
- [ ] Use disposable Redis and Supabase including real storage permissions, role denials, range reads and independent process restarts. Simulate brokers. Never use real orders or production data for fault injection. Run matched cold and steady workloads at the same logging, runtime, resources and concurrency. Record exact revisions, repetitions, sample sizes and dispersion. Report p50/p95/p99 where supported. Count completed verified work, including backlog drain.
- [ ] Hard correctness gates are zero missing acknowledged FULL results, zero unexpected duplicates or cross-owner reads, no financial or graph divergence, no new detailed per-event SQL rows in packed mode, and demonstrable active reclaim. Require measured benefit against the control and compliance with P0 budgets. Do not infer qualification from mocked tests, a single compression ratio or a successful upload.

## 10. Delivery sequence, rollout and rollback

| Increment | Implementation boundary | Next step unlocked |
| --- | --- | --- |
| P0 | Baseline, qualification, topology and decision | Approve one production handoff or defer |
| P1–P2 | Additive catalog, role checks, codec and compatibility fixtures | Deploy inactive schema and readers |
| P3–P4 | Fenced capture, worker, receipts and recovery | Exercise continuous archival on isolated workloads |
| P5–P6 | API, UI, Dashboard, stop, deletion and recovery | Complete an isolated end-to-end rehearsal |
| P7 | Fault, capacity, cost and parity evidence | Request separately authorized rollout for the qualified cohort |

1. Deploy compatible schema, readers, mode-aware legacy sync guards and worker recovery before any packed admission. Default new activations to existing SQL mode. Do not expose L5 by enabling backtest history.
2. Shadow an approved synthetic or paper cohort first. Compare exact content, lag and cost without granting the shadow writer ACK, cleanup or public visibility authority. Remove duplicate shadow storage under its own policy.
3. After the existing L1/L8 and cohort gates, opt in a bounded set of **new** activations. Reconcile counts and digests across stop/restart, inspect lag and capacity, then expand separately by route and platform. Mark unqualified cohorts explicitly. No automatic expansion by elapsed time.
4. Halt expansion on any correctness mismatch, lost ownership, unavailable history, growing backlog, cost overrun or latency budget breach. Disable L5 for new activations. Keep current generations on their original mode with readers, recovery workers, credentials and catalog intact. If unsafe, stop affected admissions and reconcile before a fresh activation. Never downgrade to a build that cannot recognize outstanding packs.
5. Forward-repair corrupt or incompatible generations from verified retained bytes only. Preserve old decoders and pins until owners' history and cleanup obligations expire. No destructive down migration, replay of strategy effects or rollback to unsafe inline execution.

**Completion record** — For each cohort record planned, implemented, verified, deployed and enabled separately, with links to code, migrations, evidence, supported failure model, remaining risks and rollback rehearsal. L5 is a storage optimization. Its success does not establish live order safety, broker exactly-once execution or production readiness on its own.
