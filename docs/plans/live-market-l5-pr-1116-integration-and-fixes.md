# L5 follow-up — Integrate compressed history with the live runner and fix PR #1116

**Status** — The minimal [live memory comparison](live-market-l5-trial.md) introduced in PR #1116 is enabled automatically for reporting-linked streaming activations with an immutable graph reference, independent of broker and environment. The paper qualification milestone below remains the recommended validation scenario. The four proposed L5 environment settings are not used by the runtime. The mode-switch and selected-cohort instructions below describe future qualification work, which remains open along with durable archival, independent readback and compressed-only storage. This document does not authorize trading.

**Baselines** — [dev 4d597332](https://github.com/Coreza-io/coreza/tree/4d597332d18e2442feb33f1387826764af914f0a), [draft PR #1116](https://github.com/Coreza-io/coreza/pull/1116) at [e8ab8026](https://github.com/Coreza-io/coreza/tree/e8ab80265f4696a935c3f058db1fbc0a8f9ad77f), [trial record](https://github.com/Coreza-io/coreza/blob/e8ab80265f4696a935c3f058db1fbc0a8f9ad77f/docs/plans/live-market-l5-trial.md). Check both tips again when implementing. Paths starting with `src/` refer to `coreza-backend/` unless marked frontend.

## Decision and first useful milestone

Use the existing market-stream service, Redis consumer group, `WorkflowRunner`, execution engine and history UI. Keep SQL as the default. Deliver an observable paper workflow with real market input early, while keeping the offline harness for deterministic regressions. Run each strategy once per input. Compare two history representations of that single execution.

The first milestone is **one approved, reporting-linked Alpaca paper workflow running on the ordinary streaming path**. SQL continues to own the visible history. A background observer archives copies and checks them against the originals. Demonstrate multiple publications, verified detail reads and reclaimed staging while the workflow remains active. Delaying the archive must leave SQL execution and acknowledgements operational. This milestone measures integration overhead and parity. It cannot establish the savings from replacing SQL.

The second milestone selects compressed history as the only detailed history writer for a fresh qualified paper activation. That is the first valid comparison of SQL versus compressed operation. Real-money qualification is a separate release decision.

This changes the delivery order of [the L5 plan](live-market-l5-continuous-compressed-history.md). The trial is no longer the only environment used to evaluate the implementation. Keep P0's production decision open, allow a reversible comparison on the actual runner before final selection, and retain P1–P7, [L1 Redis authority](live-market-l1a-storage-decision.md), [L4 stop and recovery](live-market-l4-pr-1115-remaining-fixes.md) and [L8](live-market-data-workflow-performance-and-reliability.md) gates. Use the existing Redis-first candidate. Consider a separate local spool only if the agreed gates fail and a separate comparison supports it.

## 1. Review findings and ownership

| Finding at e8ab8026 | Work | Required evidence |
| --- | --- | --- |
| Codec and pack work in isolation. The trial uses `linked-trial/v1`, synthetic ordinal stream IDs and a local directory. | F1, F2 · retain verified primitives, separate test and runtime bindings | Existing trial remains readable. Real, nonconsecutive delivery IDs round-trip. |
| [Serial driver](https://github.com/Coreza-io/coreza/blob/e8ab80265f4696a935c3f058db1fbc0a8f9ad77f/coreza-backend/scripts/live-history/benchmark.ts#L140-L166) awaits archive work. [Append](https://github.com/Coreza-io/coreza/blob/e8ab80265f4696a935c3f058db1fbc0a8f9ad77f/coreza-backend/scripts/live-history/TrialJournal.ts#L101-L126) blocks during a claim. | F2–F4 · independently advance capture, publication and reclaim | Append N+1 during a blocked upload of 1–N. A stale worker cannot release N+1. |
| Synthetic Redis and local files do not cover real admission, catalog, Storage or source ACK. | F3–F5 · SQL-owned comparison first, then qualified exclusive writer | Only one strategy invocation, one source disposition and one visible history entry per eligible event. |
| [Recent history](https://github.com/Coreza-io/coreza/blob/e8ab80265f4696a935c3f058db1fbc0a8f9ad77f/coreza-backend/scripts/live-history/TrialArchive.ts#L186-L196) requested a 2,370,669-byte block four times on one observed 50-row page. | F1, F6 · group requests by immutable block | One range read and decode per distinct required block per page. Same row order, detail, errors and locators. |
| [Reclaim](https://github.com/Coreza-io/coreza/blob/e8ab80265f4696a935c3f058db1fbc0a8f9ad77f/coreza-backend/scripts/live-history/TrialJournal.ts#L189-L210) blanks FULL fields but leaves mappings, descriptors and receipts indefinitely. | F4, F7 · compact verified prefixes and separate safety evidence | Bound retained field count and allocated bytes over many rotations. Preserve dedupe through its approved horizon. |
| Modeled SQL bytes, virtual time and compressible fixtures cannot establish live savings. | F8 · matched workload and live observation | Measured decision/ACK, service rate, read cost and total retained cost at equal completed work. |

**Evidence already available** — Prior review exercised five trace shapes, six process-interruption points on the same Redis incarnation, corruption rejection and a two-block codec probe. Preserve those cases as committed regressions. Local type checking reported 113 diagnostics on both revisions and seven shared module-boundary failures in that environment. Rebaseline on a clean install. No production durability, restart on a different Redis instance, remote storage, paper or live performance claim follows from those results.

## 2. Configuration and activation contract

Proposed setting in the backend environment, parsed once at startup with explicit validation.

```dotenv
LIVE_HISTORY_STORAGE_MODE=sql
```

| Configured value | New activation selected for the experiment | History and ACK ownership |
| --- | --- | --- |
| `sql` or absent | Existing behavior | Existing Redis admission, SQL publication, L1/L4 cleanup and source ACK rules |
| `shadow` | SQL plus a private, bounded comparison copy | SQL remains authoritative. Shadow cannot ACK, settle gate pending counts, release graph pins or feed production readers. |
| `compressed` | Qualified journal plus private packs and compact SQL metadata | The existing L1 authority issues permits and determines ACK eligibility. Only the packed writer publishes detailed history for that activation. |

- [ ] Add typed parsing and readiness under `src/config/`. Reject unknown values. Scope experiments by an explicit server-side owner/workflow allowlist on a dedicated paper installation. An empty allowlist selects nobody. Nonselected workflows keep their current route. An explicitly selected but ineligible workflow must report the reason before opening, with no silent downgrade or switch to a funded account.
- [ ] Start with broker portfolio streaming only. `reporting/liveWorkflowFilter.ts::isBrokerPortfolioWorkflow` detects broker mode. It does not verify paper credentials. Require a trusted paper account and matching execution endpoint at setup and dispatch. Revalidate every reachable order path, including branches and credential aliases. Reject mixed, unknown or dynamically unresolved destinations. Use no funded credentials in the paper environment. Block unapproved external effects. Market data source and order destination are independent.
- [ ] Keep manual, editor, cluster, queued, backtest, unlinked, protected and pre-existing activations unchanged. Use SQL for pre-migration records only when positively identified as legacy. A missing new-mode binding is a recovery error. Never infer the sink from missing history rows.
- [ ] Expose requested mode, effective mode, cohort eligibility, last verified publication, pending count/age and blocked stage to the authorized operator. Redact payloads and credentials. A setting change affects new activations only. Existing generations retain their writers, readers and recovery until disposition is verified.

## 3. Implementation sequence

### F1 — Fix the reusable code in PR #1116

**Dependencies** — Start from the PR head. Keep the scripts runnable independently. Do not import `scripts/live-history/` from the application.

- [ ] In `src/live/history/LiveArchivePack.ts` add a bounded multi-detail read. After choosing the final page, group its first detail and deferred errors by authorized generation, immutable object hash and block range. Validate index and locator first. Read, verify and decompress once, scan records once, resolve all requested ordinals, restore original ordering and release the block. Retain the bounded index summary as the locator even when hydrating a long error. Preserve single-detail callers. Avoid collecting an entire decoded block into an array per requested row.
- [ ] Update `TrialArchive.history` and later the production reader to share this helper. Limit concurrent decoded bytes and cancel stale reads. Test repeated locators, tied timestamps, identical block numbers in different packs, mismatched scope and truncated ranges. Count range requests, stored bytes, decoded bytes and cache hits separately.
- [ ] Separate the trial namespace from the versioned runtime envelope in `LiveHistoryCodec.ts`. Keep old fixtures byte compatible. Use actual trusted source provenance, the existing event identity codec, immutable graph binding and original L3 bytes. Preserve absent versus null, errors, cancellations, repeated loop invocations, decimal values and exact sequence numbers. Account for header and index overhead and bound decompression before allocation. Keep `$vars` registries out of all records.
- [ ] Turn the prior review probes into package tests. Use deterministic fixture inputs and IDs for matched comparisons, separate physical namespaces for independent runs and a real timer mode in addition to virtual time. Keep recorded faults, including loss of replies, in the reproducible harness. Never treat a trial receipt as an application receipt.

**Done when** the original sparse, burst, steady, empty and large cases pass, the repeated-block case reads once, and the new format rejects foreign or malformed inputs without changing existing backtest reads.

### F2 — Separate capture from the archive worker

**Depends on F1's contract.** Replace the trial's shared mutable state for runtime use. Retain its original fixed-trace behavior for comparison. Build one reusable archive loop under `src/live/history/` with lifecycle registration in `src/index.ts` and worker scheduling under `src/workers/`.

1. Maintain an append-only open tail, immutable sealed ranges, a fenced claim for the oldest unpublished range and separate verified receipt and reclaim positions. The capture owner advances the tail. The worker compares the claimed range and fence at each protected write. An append must neither invalidate a valid claim on an older range nor be overwritten by a worker's stale whole-state snapshot.
2. Preserve `reclaimed ≤ confirmed ≤ published ≤ sealed ≤ captured`. Assign a sequence once in the same durable handoff as the event mapping. Keep archive sequence separate from stream ID and source disposition. Use exact decimal bigint arithmetic. A retry resolves the original slot. A verified duplicate creates no second row. Conflicts stop that generation.
3. Rotate by count, raw bytes, oldest age, shutdown or stop. Use a durable due time with a timer for sparse traffic. Combine small segments within the parent plan's pack limits. Compare 15/60/300 seconds on the eligible ordinary route. Pressure can flush earlier. Seal oversized records separately within proven limits. Never truncate or discard an executed outcome.
4. Capture returns after its required durability barrier. Never await gzip, object I/O, remote catalog calls or physical cleanup inside the runner. Keep source ordering and existing strategy concurrency unchanged. Bound compression, range reads, uploads and verification by both count and bytes. Move CPU-heavy serialization/verification off the runner's event loop if measured lag exceeds budget. One claim per generation, fair turns across tenants, reserved capacity for live execution and reconciliation.
5. Discover pending work from a durable, bounded index on startup and periodically. Notifications only accelerate discovery. Persist recoverable retry state with deadlines, backoff and jitter. Stop accepting new claims during shutdown and preserve unfinished claims. Recover with a new fence. Keep pressure on an affected generation from starving other generations.

**Concurrency proof** — Hold publication of 1–256. Append 257–410 within capacity. Release publication, interrupt cleanup after 64, then resume. Verify only 1–256 are reclaimed, 257–410 remain intact and the next publication begins at 257. Repeat with a lost upload reply, competing worker, stale owner and stop during the hold. Do not require a second live event to flush a sparse tail.

### F3 — Add a real Supabase catalog, private Storage and activation binding

**Depends on the F1–F2 formats.** Use additive migrations after the current migration tip and the parent P1 schema. Scope the first deployment to a disposable or explicitly approved paper project.

- [ ] Add generations, immutable pack descriptors, usage/reservations, deletion state and private `live-history` objects. Distinguish comparison data from authoritative generations. Uniquely bind owner, workflow, activation, graph version/revision, archive generation, source route/epoch and mode. Enforce one authoritative sink per activation. Keep compact SQL totals and time bounds at publication, never a SQL update per captured event in compressed mode.
- [ ] Extend `LiveStrategiesRepository.claimStreaming`, `resolveStreamingActivation`, `WorkflowLifecycleService`, `StreamingLifecycleAdapter` and `services/workflowRunnerManager.ts::startRunner`. Persist the binding in the activation claim transaction. Verify the same fields on lost replies and worker restart. Install and read back the matching journal binding before opening compressed admission. Keep an unconfirmed cross-store setup closed and recoverable. Preserve the never-opened rollback. Shadow has no authority over the normal gate.
- [ ] Create scoped RPCs for claim/renew, exact publication readback, completion, usage and deletion. Check owner, predecessor, generation, claim fence, binding and tombstone inside each mutation. Keep network operations outside SQL locks. Enforce RLS, narrow function grants and backend-controlled object paths. No direct browser bucket access. Add generated types, bootstrap manifest, setup readiness, deployment instructions and compatible rollback readers. Verify existing-project upgrade and clean install separately.
- [ ] Deploy reader support and worker recovery before compressed admission. Refuse obsolete writers for packed activations at the write boundary, including `publish_reference_live_runs` and legacy upsert paths. Check that every backend process that can resume work understands the pinned mode.

**Done when** wrong-owner, stale-claim, overlapping-range, missing permission and old-writer cases fail safely. A retry after ambiguous activation creation resolves the original binding without opening a second generation.

### F4 — Exercise the real runner in shadow mode and reclaim safely

**Depends on F1–F3. This is the first integrated paper milestone.**

- [ ] Start the ordinary workflow through the existing UI, activation service, market subscriber and runner. In `workers/RunSyncService.ts::syncPendingQueue`, after a linked terminal row receives a verified SQL disposition, offer its already fetched immutable result bytes and metadata to the bounded comparison worker before releasing the in-memory batch. The offer must be nonblocking and exception-isolated. Do not add a second engine call, order dispatch, stream consumer group or synchronous storage call. Do not fetch FULL again for comparison.
- [ ] If provenance is unavailable at sync, carry a bounded correlation from admission through the observer using the existing run ID and trusted activation/source context. Preserve the actual SQL run ID. Use a separate comparison identity where required. Never manufacture a market stream ID from an ordinal or pretend an ordinary random run ID is L1 deterministic identity. Do not add unknown fields to legacy managed hashes. Invalidate comparison evidence on missing or conflicting provenance.
- [ ] Sampling starts with one complete selected activation. A failed or saturated observer increments explicit missing/failed counters, marks the trial incomplete and leaves the SQL path alone. Reconcile reviewed SQL root counts and scoped identities against unique shadow records after drain, including retry duplicates. A missing or duplicate result invalidates parity. Do not make a lossy observer authoritative.
- [ ] Claim the next contiguous range, reserve quota once, create an immutable object without overwrite, verify the full stored bytes and decoded coverage, then atomically publish metadata and advance the catalog prefix. Read back ambiguous results. Persist the exact receipt under the journal's fence before reclaiming only the matching range. Recover each transition from its durable evidence. An existing object with different bytes blocks publication.
- [ ] Replace per-event empty fields with bounded removal of verified payloads and obsolete descriptors. Maintain compact range checkpoints with generation, last sequence, coverage digest and receipt references. Keep only required hot lookups. Route late duplicates through the retained L1 proof or verified compact locator. If identity can no longer be proven, enter reconciliation. Never expire pending work, financial holds or authoritative dedupe proof by age alone.
- [ ] Put shadow data in an isolated namespace with separate quotas, access checks and explicit cleanup. Compare exact original bytes to decoded bytes and separately compare legacy SQL presentation semantics. Compare history and Dashboard outputs through an authorized diagnostic reader. Exclude comparison copies from regular counts, lists and notifications.

**Done when** one active paper workflow produces multiple verified packs before stop. Pause uploads, resume them, and verify no interference with SQL execution, source ACK or order count. Record shadow loss explicitly. Show bounded retained metadata over repeated rotations after the approved dedupe horizon.

### F5 — Enable exclusive compressed capture on a qualified paper route

**Depends on F4 parity, confirmed P0 storage selection, qualified L1 for this exact route, and F6–F7 before activation.** Develop behind closed admission using isolated integration fixtures. The SQL shadow milestone does not require this cutover.

- [ ] Prove target persistence, permissions, storage epoch, producer registration, delivery provenance, owner fencing and route continuity. The managed cache Redis and explicit market Redis may differ. A cache write cannot act as atomic authority for trading on another Redis instance. Follow the L1 storage decision for same-connection `WAITAOF`, restart reconciliation and the supported failure model. A timeout stops the affected transition. Reconnection alone provides no evidence for the previous write.
- [ ] At `WorkflowRunner.executeMessage` select the immutable activation binding before admission. Preserve existing SQL behavior. For compressed mode use the qualified admission and execution permit to bind a stable event/run identity and reserve count and byte capacity before effects. Check the physical account, existing order identity, reservations, partial fills and recovery evidence. Never route a committed redelivery through the engine. Preserve invalid-input dispositions and gaps separately from history sequences.
- [ ] Integrate `recordSuccess`, `recordFailure`, `utils/redisRunStorage.ts` and `utils/streamHistoryGate.ts` with a versioned packed contract. Atomically bind terminal outcome, exact FULL bytes or approved independently durable reference, descriptor, sequence, dedupe mapping and pending obligation on the qualified authority. A lost reply resolves by exact ownership and digest readback plus required durability confirmation. Never turn an uncertain success into a second failed outcome.
- [ ] Permit source ACK only when the durable history handoff **and** existing L1 execution, order, financial and recovery checks pass. Verify ACK outcomes independently. Failed ACK retains reconciliation evidence. Remote archive publication may lag safely within capacity. Keep the packed pending index separate from generic SQL sync. Update gate shape, pending accounting, stop verification and restart together. Decrement each pending obligation exactly once after its remote receipt is durable. Retain pending physical cleanup separately.
- [ ] If capacity is exhausted, stop new affected admissions before safety reserve is consumed. Keep cancellation, stop, fills and broker reconciliation available. Retain unresolved input and outcomes. Never switch an active packed generation to SQL or trim pending input to regain throughput.
- [ ] Leave protected and unlinked routes out of this first switch. The protected four-record ledger requires separate publication/compaction proof through repeated fifth-event admission and financial holds. Unlinked streams require their own private identity, nullable reporting ID, scope and retention proof. Keep existing SQL paths until those conditions pass.

**Done when** every acknowledged required result remains reconstructable through process loss and supported Redis restart, each eligible event has one logical history entry and no detailed SQL root, and no broker effect is repeated. If L1 is missing, continue shadow measurement and leave compressed admission unavailable.

### F6 — Complete history, Dashboard and reporting parity

**Depends on F1 and F3.** Build against fixtures while F4–F5 proceed.

- [ ] Extend `workflow/WorkflowRunRepository.ts`, `WorkflowQueryService.ts` and `routes/workflow.ts`. Return authorized scope, mode, generation, exact graph version, visibility watermark, pending count/age, clear epoch and status. Add bounded list and detail routes for packed activations. Preserve legacy SQL and backtest readers, version omission and historical links.
- [ ] In frontend `src/hooks/useExecutionHistoryScope.ts` and `useExecutionHistory.ts`, use the returned binding. Keep stable time/ID ordering, filters, pagination, direct run links, cancellation of stale requests and explicit partial/retry states. Use signed scope-bound snapshot cursors. Refresh on watermark change. Recheck access and visibility on cached and in-flight results. Preserve Output Data, canonical node and cluster identity, loops and historical graphs.
- [ ] Measure published-prefix latency first. If the visibility target requires it, merge only a bounded authorized durable summary tail above a frozen published prefix. Resolve moved rows in the catalog during reclamation. Do not omit unresolved gaps. The same cutoff must govern list, detail, counts and recent roots.
- [ ] Update frontend `src/pages/Dashboard.tsx` to merge legacy and packed root totals and recent 50 without scanning every archive. Compute percentage from total successes divided by total eligible roots, including the empty case. Reuse F1 block grouping. Audit `src/nodes/logic/agentSystem.ts`, exports, run lookups and deletion dependencies. A consumer that still requires an absent detailed SQL row blocks its cohort.

**Done when** browser and API parity hold before and after publication, restart, concurrent pagination and clear. Foreign owners, stale cursors and unauthorized comparison objects return no data.

### F7 — Stop, recovery, retention and rollback

**Depends on F2–F3 and the F5 contract.**

- [ ] Stop trading immediately through the existing cutoff even when remote storage is down. Settle producer and runner proofs, pending and unread stream entries, final outcomes and fills. Seal the final short range with a verified source cutoff, including explicit zero-event closure. Never wait indefinitely in the stop request.
- [ ] Shadow failure never holds the SQL graph pin or delays SQL stop. For compressed history, keep the gate closed, the original pin retained and pending work visible until contiguous publication and receipts cover the cutoff. Include the failed stage and activation ID on reconciliation. Resume from verified progress with a fresh authorized attempt. Extend `finish_stream_history_stop` and readback to verify the exact bound generation. A stale attempt cannot release a successor.
- [ ] Reconcile catalog, journal and objects before restart. Restore archive processing only. Never replay trading effects, rebuild lost `$vars` or resume a variable-dependent activation that lost RAM. Use bounded checkpoints during ordinary restart and reserve full historical scans for explicit integrity repair. Preserve unreclaimed ranges, flags and pins on uncertainty.
- [ ] Fence clear and workflow/version deletion against open, unresolved or retained data. For stopped, settled history first tombstone and hide, invalidate all cursors and caches, then retry physical deletion in bounded batches. Preserve deletion manifests and usage until absence is confirmed. Verify orphan cleanup after delayed uploads. Keep existing linked retention. For future unlinked support, preserve active protection and the individual 24-hour completion cutoff. Keep all financial and safety ledgers outside history deletion.

**Done when** interrupted stops and deletes resume without resurrection or data loss, and the application can service old SQL and packed history side by side after rollback.

## 4. F8 — Qualification with the real execution engine

Start with SQL baseline collection in parallel with F1. Use a dedicated paper installation, paper-only credentials and approved test data. Reconfirm the exact target before any later hosted operation. No real-money order is part of this plan.

| Stage | Procedure | Decision |
| --- | --- | --- |
| A · SQL control | Record pinned revision, workflow, feed, warmup, account setup, logging and resource limits. Run the normal workflow on recorded market fixtures with deterministic broker simulation. Collect a separate real-feed paper baseline. | Establish current latency, cost, ordering and exact allowed outputs. |
| B · SQL plus shadow | Set `LIVE_HISTORY_STORAGE_MODE=shadow` for the selected paper workflow, reload the backend configuration and start a fresh activation. Confirm effective mode before observing traffic. Observe real market input, multiple rotations, delayed upload, reads and stop. | Require complete parity and no added broker dispatch. Measure overhead only. A missing sample disqualifies the run. |
| C · Compressed paper | After F5–F7 and the route gates, select `compressed` on a fresh paper activation. Repeat controlled fixtures through the same engine and then observe real-feed paper operation. | Prove safe ACK, read parity, bounded resource use and net savings without a detailed SQL copy. |
| D · Rollback | Set `sql` for subsequent activations. Stop the packed workflow, interrupt an upload, restart recovery and inspect both old and new history. | Confirm existing bindings survive config changes, recovery finishes and new runs use SQL. |

**Fair comparison** — Use identical ordered trace bytes, graph, initial portfolio, warmup, resources, logging and concurrency for matched runs. Use the same application ingestion and execution paths. Replay only against isolated broker simulators with no external effects. Use at least five matched repetitions per case, separate cold and steady results and report dispersion and sample counts. Two different live market windows cannot prove an improvement. Do not submit an order twice to compare storage.

**Acceptance worksheet** — Adapt the trial record's proposed budgets before comparing candidates. These proposed targets require validation.

| Measure | Proposed gate |
| --- | --- |
| Correctness | Zero missing acknowledged FULL results, duplicate logical entries, repeated order intents, cross-tenant reads or unexpected financial/graph differences. Verify partial fills, cancellation, order reconciliation and failure outcomes. |
| Decision and ACK | Compare L0 p50/p95/p99 separately for decision, durable outcome and ACK. Proposed maximum 5% relative regression at p95 and p99 versus matched SQL. Report external waits and instrumentation overhead separately. |
| Visibility and reads | First visible prefix within 60 seconds, p95 page and detail within 500 ms, one decode per distinct required block per request. A 300-second flush alone cannot meet a 60-second visibility target on a sparse stream. |
| Capacity | Track queue depth, age, fields, bytes, AOF growth and rewrite, CPU, RSS, GC, event-loop lag and storage requests. Proposed 25% free headroom after measured peak. Require a stable hot metadata footprint and positive backlog drain margin. |
| Outage | Compute runway as the minimum of available slots / events per second, free usable bytes / measured amplified byte rate and L1 limits. At 100 events/s for one user a 10,000-entry list lasts at most 100 seconds without drain. An hour needs 360,000 entries before reserve. Never claim a longer outage from byte capacity alone. |
| Cost | Include object writes, verification downloads, range reads, deletes, request counts, Redis memory and persistence, SQL metadata, indexes, WAL and egress per million verified events at identical retention. Require lower total cost for the selected workload. |

**Required fault matrix** — Inject before and after durable append, ACK, seal, claim, upload, SQL commit, receipt and partial reclaim. Cover lost responses, two workers, credential or route change, process death, supported Redis restart, unavailable storage, quota exhaustion, corrupt objects, stale owner, late append, empty stop and clear during reads. Exercise long-running sparse and burst traffic alongside backtests. On unsupported storage loss or failover, require blocked recovery with explicit operator evidence. No silent fallback.

**Repository checks** — Run backend `npm run validate:module-boundaries`, `npm run build`, focused Jest suites for live history, delivery, cancellation, identity, result contracts and reporting. Include separate type checking for scripts outside `src/`. Run affected market-stream checks, root build, scoped Playwright history and Dashboard cases, isolated migration replay, upgrade and role checks. Record exact commands, revisions, baseline failures and blocked tests. No skipped required check counts as proof.

## 5. Suggested PR boundaries and release decision

| Change targeting dev | Deliverable | Safe stopping point |
| --- | --- | --- |
| 1 · Finish #1116 | F1 regression fixes, F2 concurrent prefix prototype and tests. Keep the trial document accurate. | Reusable code with no live behavior change. |
| 2 · Live paper comparison | F2 runtime worker, F3 additive catalog and mode binding, F4 observer and diagnostic reads, F8 A/B. | Real runner and market feed with existing SQL authority. No compressed activation yet. |
| 3 · Complete integration | F5 admission and journal, F6 readers, F7 recovery and cleanup. Land readers before enabling writers. Keep coupled authority and gate changes together. | Exclusive writer remains disabled until every applicable prerequisite passes. |
| 4 · Qualification | F8 C/D, measured evidence, setup documentation and operator runbook. | Approve, revise or defer the selected paper cohort. Real-money rollout requires its own explicit decision. |

Record each cohort separately as planned, implemented, tested, deployed and enabled. Publish the evidence and unresolved exceptions at each boundary. If a gate fails, stop expansion, keep new activations on SQL and retain the original recovery worker and readers for outstanding packed generations. Do not roll back to binaries that ignore existing bindings.

**Immediate next change** — Add the one-block page regression and blocked-upload concurrency test to #1116, then implement the corresponding fixes. Prepare the SQL control and paper eligibility checks alongside them. No further synthetic-only benchmark phase is required before building the shadow integration.
