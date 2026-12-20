# L4 — Full completion, Redis traffic and immutable graph history optimization

**Status:** Implementation plan only; no application changes.  
**Target branch:** dev.  
**Reviewed baseline:** d08dae7d225e84bf598a37c7f9e10f6aaef7ae49 (20 December 2026).  
**Primary scope:** ordinary live/paper market-data streaming workflows; complete the already-merged graph reference history contract for activated scheduler/webhook and full manual runs where they share it.  
**Primary objective:** reduce live event critical-path Redis overhead and background history publication traffic/CPU/memory, retain exact complete execution history, and qualify the existing L4 implementation end to end.

Related source of truth:

- [Live market performance roadmap — L4](live-market-data-workflow-performance-and-reliability.md#8-l4--graph-references-and-redis-reduction)
- [L4 implementation status](live-market-l4-implementation-status.md), including L4.0–L4.6 and outstanding release gates
- [Common graph reference history revision 5](common-workflow-graph-reference-history.md); its pre-merge scope/status is historical, superseded by PR #1103 for streaming, queued and full manual reference writers
- [PR #1103](https://github.com/Coreza-io/coreza/pull/1103) (merged into dev on 18 December 2026)
- [L0 follow-up measurements](live-market-l0-follow-up-performance-fixes.md), [unified result contract](../unified-node-result-implementation.md), [L1C remaining reliability phases](live-market-l1c-and-remaining-reliability-phases.md)
- Preserve original L401–L444 and G0–G5 acceptance requirements referenced by the implementation status; reconcile the original detailed matrix if available before release. This completion checklist does not waive an unavailable or previously unverified acceptance case.

This plan consolidates remaining work rather than restarting L4 or treating a merged PR as a qualified production release. "Full L4" means all mandatory graph, lifecycle, bounded resource, parity and rollout gates are satisfied, and conditional optimizations have a measured implementation or a recorded, reviewed no-benefit/defer decision. It does not mean every possible Redis command must be removed.

## 1. What already exists in dev — do not reimplement

| Roadmap part | Source status at reviewed baseline | Existing evidence | Remaining / completion decision |
| --- | --- | --- | --- |
| L4.0 baseline | Instrumentation exists; matched L4 measurements not supplied | WorkflowRunner, liveTiming, capture-live-metrics.cjs, PRs #1037/#1040 | R0: reproduce matched baseline; compare legacy vs reference if an isolated compatible pre-L4 ref is available |
| L4.1 graph version and access contract | Source implemented | workflow_versions, claim/capture RPCs, activation pins, graph guards and version-aware readers | R1/R4: verify exact version, ownership, retention, role/readiness and legacy reads |
| L4.2 ordinary streaming graph deduplication | Source implemented | manager resolves pinned version; runner caches graph; Redis hash has version/revision/counts; no per-event graph arrays | R1/R2: qualify startup and exact terminal/stop/publish behavior; confirm byte savings |
| L4.2 queued and full manual references | Source implemented after revision 5 | scheduler/webhook admission/start RPCs; create_workflow_reference_run; queue holds original graph/input | R1/R3: verify claim, retry/cancellation recovery and API parity. No new graph conversion |
| L4.3 batch and Redis synchronization | Partial; row/count limits, cursors and checked publish exist | RunSyncService; 500 candidate rows/pass, 20 users per page processed, 100 row/4 MiB SQL target, exact cleanup | R2/R5/R6: byte budget, fairness, uncertain reply and pending reconciliation; measure actual Redis response/argument bytes |
| L4.4 protected SQL reference projection | Source implemented separately, default OFF | LIVE_PROTECTED_SQL_GRAPH_REFERENCES; protected projection RPCs; original FULL v1 evidence unchanged | R4: isolated proof and SQL parity; no ordinary financial enablement |
| L4.5 protected FULL payload reduction | Deferred | Protected source retains FULL v1 graph bytes and witness; no new format should be inferred from SQL refs | R8: conditional architecture review and measured benefit only; not prerequisite for ordinary L4 |
| L4.6 command/stream/connection tuning | Deferred | Existing one-round-trip admission/terminal operations, runner COUNT 10/BLOCK 5000, serial event order, Redis clients | R7: experiments chosen using R0/R5/R6 evidence, preserve L1 gates |
| Deployment qualification | Open | existing migrations, installer readiness, source review | R9: isolated fault/upgrade/capacity tests and rollout approval; no runtime gain claimed |

The earlier L4 status describes pre-lifecycle and pre-queued implementation limitations as well as subsequent changes. The former are not all missing features today. Recheck each against this baseline before opening an implementation PR.

### Source map (relative to coreza-backend/src unless stated)

| Module | Authority / current behavior |
| --- | --- |
| services/workflowRunnerManager.ts, repositories/LiveStrategiesRepository.ts | resolveStreamingActivation fetches exact pinned nodes/edges/reference once and passes it to WorkflowRunner. Reporting and non-reporting activation identities remain distinct. |
| services/WorkflowRunner.ts | Reuses engine and serializedSnapshot; graph reference instead of arrays; reads one stream group, normalizes/sorts messages once, serial execution; gate check before read, admission before execution, terminal write then ACK. Default COUNT 10, BLOCK 5000; reclaim idle 60s. A 5-second blocking read is not a mandatory 5-second wait for arriving events. |
| utils/redisRunStorage.ts | Managed stream admission checks gate/server/graph/type/capacity, records obligation, hash and queue via one Lua invocation. Count cap 10,000 on activation and user queue; retries every 100 ms when full. Managed descriptors have no TTL or list trim. Terminal compare-and-set uses one Lua invocation and preserves FULL result. Legacy unmanaged queue has separate trim/TTL contract; never migrate or mix silently. |
| utils/streamHistoryGate.ts, workflow/WorkflowLifecycleService.ts, workflow/StreamingLifecycleAdapter.ts | Prepared/open/closed/drained gate bound to Redis server incarnation and exact activation; stop owner, producer/runner exclusion, history settlement then SQL pin release. Lost proof retains pin. |
| workers/RunSyncService.ts | Ordinary sync every 10s; streaming and legacy queues separated, SSCAN and LRANGE oldest-side paging, HGETALL pipeline, JSON.parse + row byte estimate, verified SQL publication, conditional Redis cleanup. Byte target applies to SQL batch, not fetch or cleanup arguments; one large row can exceed soft target. Existing protected reporting and maintenance loops are separate. |
| workflow/WorkflowRunRepository.ts, workflow/WorkflowQueryService.ts, routes/workflow.ts, src/hooks/useExecutionHistory.ts and useExecutionHistoryScope.ts (frontend) | Reference history resolves the exact authorized version; lists/details need to preserve metadata, results, old inline history, scoped views and backtest archive readers. Audit legacy full-row run list separately. |
| utils/scheduledWorkflowWorker.ts, services/WebhookService.ts, utils/workflowWorker.ts, workflow/WorkflowExecutionService.ts, workers/WorkflowRecoveryService.ts | Activated queue and full manual graph pins/run claims already exist. Original BullMQ graph/input retained. Never reconstruct a lost started run by rereading edited graph or inventing original input. |
| config/redis.ts, infra/redisKeys.ts, market-stream-service (separate package) | Canonical cache, queue and market-stream clients/keys; standalone, Sentinel and dedicated/legacy role paths need actual topology verification. Cross-role atomicity not assumed. |
| utils/workflowRunResultContract.ts | Existing L3 single encoding at live Redis outcome boundary; RunSync still decodes and estimates SQL bytes. Reuse this contract, not another node-result serializer. |

SQL changes already merged: supabase/migrations/20261217080000_live_graph_references.sql, 20261217080100_protected_live_graph_projection.sql, 20261217080200_queued_live_graph_references.sql, 20261217080300_full_workflow_graph_references.sql, 20261217080400_stream_history_lifecycle.sql. Do not rewrite applied migrations. Review setup/bootstrap-manifest.js, setup/setup.js, setup/supabase-management.js and docs/SETUP.md; #1107 and #1111 changed existing-project setup/readiness and must not be undone. Verify service-role Data API readiness separately from catalog/ledger checks. Use the actual current migration procedure rather than resurrect automatic upgrades.

## 2. Target design and boundaries

**Retain existing graph and history architecture.** One graph version per saved revision; one activation owns exact pinned version; every admitted event has its own run identifier, status, timestamps, variable revision and full node results. Repeated activation of same revision may reuse version. Editing saved graph never changes an active graph or an old run's details. Retain graph for every run and pending obligation that needs it.

```mermaid
flowchart LR
  P[SQL claim and pinned graph] --> W[Activation runner]
  U[Market stream] --> W
  W --> A[Checked admission plus bounded history capacity]
  A --> E[Existing engine / financial authority]
  E --> O[Exact terminal outcome / existing L1 ACK boundary]
  O --> Q[Pending history descriptor and result]
  Q --> S[Fair byte-bounded RunSync]
  S --> D[SQL insert or verify exact run]
  D --> C[Exact conditional cleanup and capacity release]
  D --> H[History detail resolves pinned version]
  C --> T[Stop drain and conditional pin release]
```

The diagram shows dependencies, not authorization to alter current trading order or ACK behavior. L4's ordinary history path does not magically become a durable order ledger. In particular, ordinary run IDs/reclaim and uncertain writes must be checked against L1 before any changed admission/retry/ACK/recovery behavior. Preserve protected ownership, event identity, witnesses, financial settlement, journal and checkpoint contracts. L4 must not submit orders, replay unknown effects or enable protected live routing.

### Non-goals

- No replacement workflow engine, L2 VM, generic L3 snapshot rewrite, L5 compressed live archive/SQLite spool, L6 indicator checkpoint redesign, L7 worker topology redesign, or full OMS implementation.
- No graph copies per event, hidden history sampling/truncation or omission of FULL results. No new graph table, artificial reporting activation, schema rewrite, generic transport or paid dependency justified merely by this plan.
- No elimination of broker balance/order/risk reads through cache; no stale price, credential, position or permission information. Preserve existing order and fill reconciliation, event ordering, portfolio ownership, trigger timing, variable and cluster contracts.
- No automatic activation or deployment, no production loads, no hosted database/Redis writes, no live broker calls. Do not enable protected switches as part of ordinary optimization.

## 3. Measured success and resource policy

All performance targets below are **proposed acceptance budgets**, not measured current results. Confirm or refine them from L0 and isolated capacity tests before selecting limits/defaults. Correctness is independent and mandatory.

| Metric | Required comparison / acceptance |
| --- | --- |
| Graph payload | Zero nodes/edges transferred in new eligible streaming run history; graph-related wire/SQL bytes at least 50% lower on a comparable graph-dominant legacy-vs-reference fixture; report total savings separately. No per-event graph fetch. |
| Actual Redis I/O | Separate round trips and command counts, request/response bytes per event, per role and per sync pass. Retain an experiment only if the targeted bottleneck improves beyond repeated-run noise. |
| Hot latency | p50/p95/p99 admission, outcome, ACK, runner cycle, queue wait; compare same workload. Proposed maximum 5% adverse p95/p99 change for unaffected paths after accounting for variance; investigate outliers, do not average away regressions. |
| Background overhead | RunSync fetch/cleanup/SQL bytes, JSON CPU, RSS/GC, event-loop lag, batch publication p95/p99 and oldest pending age; no user starvation or unbounded resident memory/backlog. |
| Capacity | Establish explicit per-record, per-response/argument batch, user, activation and shared Redis budgets. Derive from measured peak result sizes, safe outstanding events, outage headroom, actual Redis allocation and runtime ingress limits. Count cap alone is insufficient. |
| Completeness | Exact semantic FULL equality incl. graph, results/errors, execution order, boundary outputs, status, timing/variable metadata where deterministic; exact receipt verification and no lost acknowledged history under the explicitly qualified failure model. |
| Trading and lifecycle | Same event/decision/order-intent sequence, duplicate/unknown behavior, accounting/partial fills, startup/cutoff, owner isolation and graph retention; zero newly introduced duplicate effects or unsafe replays in mock/paper fault tests. |

Define byte units separately: UTF-8 result, total Redis hash fields, RESP request/response overhead, SQL request bytes, Postgres logical/physical size, memory allocation. Do not substitute JS string length for UTF-8 bytes or use ByteLength(JSON.stringify(row)) as a Redis response cap. Do not assert a 50% total payload saving or an absolute millisecond improvement without evidence.

**Overload policy:** never introduce a new hard limit that discards a result after an event may have executed. Determine whether ordinary admitted workflows have a provable maximum FULL outcome; baseline does not establish one. If not, design reviewed pre-admission eligibility/output budget and exact durable overflow disposition before enforcing hard pending-byte limits. Existing oversize data needs a bounded, explicitly supported drain or reconciliation path; a soft SQL batch exception is not a safe transport hard cap. No truncation, automatic drop, TTL eviction, blind retry or silent summary downgrade. If safe capacity cannot be reserved, close/pause admission and preserve already admitted outcomes. L1 decides handling of uncertain financial effects and source ACK; do not acknowledge merely because a history size limit was hit.

## 4. Ordered implementation backlog

### R0 — Inventory, baseline and reproducible L4 metrics (mandatory, first)

Dependencies: none; existing L0 instrumentation. Scope: small read/measurement increment; no behavior refactor.

- [ ] Pin baseline and workload manifests: same graph revision, broker environment/mock, input event IDs/order, market/queue/cache topology, Redis version/persistence/eviction, SQL schema and backend role, hardware, code refs, logging/telemetry and concurrency. Record which migrations are applied using read-only test project checks; inspect current role and ACL support for Lua, INFO, XREADGROUP and command stats. Do not collect tokens or payloads into shared logs.
- [ ] Reuse coreza-backend/scripts/capture-live-metrics.cjs and L0 reconciliation; extend only if necessary with bounded command/byte counters, Redis result-size distribution, queue depth/age, scan/fetch/cleanup/publish timings, SQL payload sizes and retained physical memory sampling. Distinguish per-event critical path from background traffic. Inspect cache, stream and queue roles separately; use local monotonic timings, cross-clock only when verified. Avoid Redis MONITOR, per-ID metric labels and logging full payloads.
- [ ] Benchmark reference baseline vs earlier compatible inline baseline in isolated schemas/fixtures only (if available; do not roll back a deployed project). Single simple bar flow, larger RollingWindow/results, graph-heavy vs result-heavy workflows, quote/trade-heavy synthetic streams, 1/10/100 workflows up to measured capacity, steady load/bursts, slow SQL and competing backtest. Five matched repeat windows minimum; distinguish cold/steady state; report counts, variance, p50/p95/p99 and sample sufficiency.
- [ ] Record critical-path command table, actual bytes, result sizes, pending/outage growth, GC/RSS and ingress-to-publication counts. Use measured evidence to choose candidate R5–R8 work; preserve unsuccessful experiments.

Likely files: liveTiming.ts, existing capture scripts and a focused isolated L4 fixture/report if gaps require them. Gate G0: reproducible matched manifest, no fabricated data, baseline review and known limitations. Source implementation of L4.1–L4.4 does not substitute for G0.

### R1 — Qualify the graph reference contract already implemented (mandatory)

Dependencies: R0 inventory; existing migrations on isolated target. Scope: medium; prefer tests/fixes only.

- [ ] Verify reporting/non-reporting streaming, scheduled, active backend webhook and full manual admission use exact pinned version and correct run scope. Same saved revision reused, edited revision new; activation sees old version until stop/reactivate. Full manual captures the exact saved revision admitted, not latest on worker start. No graph serialization or DB reads in the ordinary per-event history path.
- [ ] Verify RPC guards/foreign keys/ACL/RLS reject wrong tenant, workflow, activation or revision, malformed refs and unauthorized direct mutation. Retained active/pending/run references prevent graph mutation/deletion. Old inline detail, scoped editor/cluster history, inactive webhook forwarding, normal backtest and reporting/financial results unchanged.
- [ ] Confirm metadata history list and detail use the correct version after edit/restart; pagination, unlinked scope, clear/expiry and reactivation remain correct. Audit legacy GET workflows/:id/runs response; if it really returns complete rows, only propose an opt-in summary/paginated compatible path based on measured use; do not silently break the legacy API.
- [ ] Fix only demonstrated gaps. Test real SQL constraints/roles with independent owner and hostile caller; include migration replay and mixed historical row shapes.

Likely files: relevant existing SQL guards/forward migration if needed, LiveStrategiesRepository.ts, WorkflowRunRepository.ts, history hooks/routes and focused fixtures. Gate G1: exact authorized graph and history across all currently supported paths, no graph duplication or unwarranted API changes.

### R2 — Streaming lifecycle and ambiguous admission/terminal reconciliation (mandatory release blocker)

Dependencies: R1. Scope: split startup/stop and recovery into two focused PRs/tests; changes to event execution/ACK require L1 qualification and explicit review. History-only reconciliation must never decide a trade is safe to replay.

- [ ] Enumerate exact startup/stop operation owner evidence across SQL, Redis cache gate, runner and market producer. Cover lost claim response before/after SQL commit, crash before gate prepare or open, closed admission while runner starts, lost open response, stop during admission and terminal publication, process crash leaving startupOwner/stopOwner, lost SQL release response. Re-read exact bound state on uncertain response rather than using latest workflow or creating another activation.
- [ ] Keep one authoritative activation pin until producer and runner exclusion and all accepted history obligations have verified disposition. Reuse existing gate and SQL claim/finish primitives; only extend with the smallest durable operation identity/receipt if a concrete ambiguity cannot be verified today. Reconciliation must compare exact owner/activation/version/incarnation and protect successor; never force-unlock based solely on elapsed time, an empty list, status flag or an absent process. An old worker must not create rows or release new pins after cutoff.
- [ ] On Redis restart/failover, lost server-incarnation continuity, partial Lua mutation, missing hash/queue obligation, uncertain terminal/cleanup reply or owner mismatch, keep the gate conservative; enumerate exact surviving obligations, SQL row receipts, source/PEL evidence and producer/runner exclusion. L1 determines replay eligibility; do not infer resolution from SQL count alone or fabricate a missing result. If independent evidence cannot prove safe disposition, mark reconciliation required with bounded operator diagnostics and block reactivation/clear; separate an explicit approved repair path from automatic recovery.
- [ ] Add tests for zero-pending stop while producer still active, event at cutoff, repeated stop/clear/delete, failed start retaining pin, shared version retention, loss of every request response around write/ACK/publication/cleanup, stale generation and Redis restart. History publish retry must only republish exact same run; no new broker call. Existing ordinary ACK/recovery risks (including random run IDs on reclaim/uncertain outcome) are not solved by L4. If an optimization requires a stronger atomic execution permit/outcome/ACK contract, route it through L1A/B/C, not a second L4 ledger.
- [ ] Demonstrate normal safe stop/drain can release and delete without permanent blanket trigger blocks; unresolved scopes remain accessible and recoverable, not 'success' without proof.

Likely files: WorkflowLifecycleService.ts, StreamingLifecycleAdapter.ts, workflowRunnerManager.ts, streamHistoryGate.ts, redisRunStorage.ts, RunSyncService.ts, LiveStrategiesRepository.ts and focused lifecycle tests. Gate G2a: fault matrix passes in isolated supported topology; no unsafe new ACK/retry/replay or orphaned graph. Unsolvable existing L1 gaps remain explicit release blockers for affected path, not an instruction to bypass.

### R3 — Queued and manual reference recovery completion (mandatory shared-contract regression)

Dependencies: R1; independent from R2 only if writer/SQL contract remains isolated. Scope: scheduler/webhook claim recovery then full manual regression.

- [ ] Verify queued occurrences/jobs retain original run ID, owner, pinned version, schedule key, original graph/input on retry. Test lost enqueue response, duplicate delivery, exact job lookup, queue job never started vs uncertain running/cancelling, interrupted unlinked startup/cutoff retained pin, stop/reactivate and cancellation final result. Preserve existing active webhook auth/filter/payload and schedule semantics. Do not introduce webhook duplicate suppression beyond existing explicit identity.
- [ ] Add restart-safe reconciliation for provably unstarted work and conditional release of inactive queued pins after exact evidence of exclusion/disposition. Leave possibly dispatched work fenced with appropriate status; absence of a queue job is not proof that an effect did not occur. No reconstructing original input or using changed saved graph.
- [ ] Full manual run stays version-pinned in SQL with queue graph/input. Verify queued-to-running claim, ambiguous responses, history terminal update, old inline reader, cancellation and scope cleanup. Leave cluster/editor and direct backtest journal contracts unchanged.

Likely files: WorkflowRecoveryService.ts, WorkflowLifecycleService.ts, scheduledWorkflowWorker.ts, WebhookService.ts, workflowWorker.ts, WorkflowExecutionService.ts and job queue tests. Gate G2b: full recovery/cancel/retry matrix, preservation of exact results and graph; no effect replay to repair history.

### R4 — SQL schema/readiness and protected projection qualification (mandatory for contract; protected use separately gated)

Dependencies: R1 and lifecycle requirements R2/R3; schema/ACL evidence can start in R0. Scope: coordinated SQL changes only where required.

- [ ] Replay clean setup and supported upgrade from pre-L4 on disposable database; verify migration versions 0800–0804, existing version/guard functions and release/expiry semantics. Catalog checks and Data API service-role readiness: live_graph_references_ready, queued_live_graph_references_ready and stream_history_lifecycle_ready. Test grants/denials for anon/authenticated/foreign owners; schema cache readiness retry and setup missing-migration diagnostics. Respect current installer/manual existing-project upgrade flow. No rewriting already-applied versions; any correction is forward migration plus bootstrap/readiness/types/docs only as necessary.
- [ ] Protected SQL projection: test default OFF inline and isolated opt-in reference mode; same original FULL v1 bytes/digest, witness, journal, ownership, checkpoint, ACK, retention and financial settlement. Both SQL writers must verify stored row shape and exact identity on conflict/retry/lost response. No protected graph or payload format changes in this task.
- [ ] Qualify shared version retention through publish-vs-clear/prune/delete races, multiple retained runs, stop release, legacy inline rows and protected rollback. Review identity guards against untrusted writes, stale activation and scope substitution.

Likely files: migration/readiness functions only if defects proven, setup/bootstrap-manifest.js, setup/supabase-management.js, generated types and existing SQL integration tests. Gate G2c: clean/upgrade/role and exact protected projection evidence. Keep protected projection default OFF until its separately approved runtime gate; ordinary L4 does not depend on enabling it.

### R5 — Bound history memory, Redis fetch/cleanup bytes and pending capacity (mandatory L4.3 missing)

Dependencies: R0 result-size evidence, R1, R2/R3 contract; admission/outcome changes need applicable L1 review. Scope: three independently verified changes (read/transport, cleanup, pending budget); do not couple with stream tuning.

**R5.1 — Bounded fetch and SQL publication**

- [ ] Existing fetch pipeline may HGETALL up to 500 results before SQL batching. First fetch bounded identity/status/size metadata (for example HMGET/HSTRLEN with exact descriptor and current revision checks) and choose a hard response byte budget + row limit before loading FULL result. Use byte-sized chunks and a bounded pipeline/reply budget; either prove terminal immutability across metadata/full fetch or perform check-and-read atomically on same cache target. COUNT on SSCAN is a hint, not a cap. Do not issue an unbounded hash fetch before learning size.
- [ ] Keep exact SQL publish/verify contract, soft 4 MiB batch target and single-row handling only within a qualified hard maximum. Test Unicode, huge results, malformed hashes, nonterminal/changed descriptor, stale metadata, duplicate queue IDs, SQL timeout and already-published row. Avoid per-row redundant JSON encode purely for size if exact encoder length can be reused without changing normalized public output. SDK may still encode request; separate measurement from L3. Any preencoded PostgREST transport requires independent auth, error and parity review; not default.
- [ ] Bound work per pass in bytes/time/count and in-flight memory; deadline prevents new work, does not imply cancellation of uncertain Redis/SQL operations. Record fetch and serialization costs separately.

**R5.2 — Bounded exact cleanup**

- [ ] Current cleanup EVAL repeats every reference hash field (including full JSON result); batch only within hard argument/response limits. Choose smaller chunks and reuse exact existing comparison initially. If profiling proves resending JSON dominates, evaluate an immutable terminal receipt/token/digest bound to exact fields/results, set in the same verified terminal transition and matched to exact SQL receipt. A token alone is not proof: all mutation paths must enforce immutability, verify digest/owner/activation/version/status, distinguish generations, handle lost responses and legacy descriptors. No weak or mutable identity shortcut, no relaxed cleanup compare, no delete before verified publish.
- [ ] Check every command reply; preserve atomic pending/accounting decrement and conditional removal; avoid deleting newer/changed hash or decrementing twice. Keep single operation within Redis command/argument limits. Legacy exact comparisons unchanged unless separately qualified.
- [ ] Wrong-type keys, missing hash, concurrent publisher, disconnect after SQL receipt or during cleanup, retry and repeated cleanup must preserve remaining obligations and correct count. Document partial Lua mutation cases (Redis script errors do not roll back previous writes).

**R5.3 — Pending capacity and backpressure**

- [ ] Measure existing count-only caps and actual memory per workload; define hard activation/user/global budget, result-size reservation, in-flight reserve and outage headroom with documented supported envelope. Use byte counters/reservation only if atomic with current gate admission/outcome/verified cleanup and same Redis target. Reconcile counters conservatively on restart or unknown mutation; never overwrite from a partial scan. Keep existing count guards, never silently trim/expire managed unsynced records.
- [ ] Admission at cap remains interruptible by stop; consider bounded/coalesced wake-up or backoff only with lost-wakeup tests; no 100 ms retry storm under outage. Notify operator with oldest age/capacity and reason. Exact result above expected size follows preapproved overflow/reconciliation contract (§3) rather than dropping or resubmitting effects. If no safe finite bound can be established for existing FULL outputs, stop and request product/failure-model decision before enforcing it; no speculative support for arbitrary output.
- [ ] Test multiple workflows/tenants at saturation, slow/offline SQL, malformed/oversize older history, continued cleanup and recovery, restart under pressure, capacity release exactly once. Hard cap test must measure actual response and argument bytes/RSS, not just batch count.

Likely files: RunSyncService.ts, redisRunStorage.ts, streamHistoryGate.ts, redisKeys.ts if a justified minimal counter is needed, bounded telemetry, fixtures. Gate G3a: measured hard transport/RAM limits, exact history equality, capacity conservation, no silent deletion and recorded overload policy approval.

### R6 — Fair, efficient RunSync scheduling and publication work (mandatory L4.3 missing)

Dependencies: R0, R5.1/R5.2. Scope: focused background change.

- [ ] Existing streaming and legacy page cursors, oldest-side LRANGE offset, per-user quota and 1,024-offset map provide partial fairness. Demonstrate behavior with SSCAN returning duplicates/more than COUNT, concurrent LPUSH/LREM shifting offsets, unresolved old head and many active users, sparse users, users joining/leaving mid-pass, sustained hot user, streaming vs legacy and protected service competition.
- [ ] Prefer minimal cursor/rotation corrections within existing queues; bound saved cursor state and both work/bytes per user and per pass, progress oldest eligible without indefinitely skipping any retained item. Ensure unresolved entries are revisited/reconciled without busy looping; make no completed-history guarantee based solely on offset or count. If current list cannot meet fairness under churn, document failing fixture and choose smallest reviewed indexing change; no wholesale Redis data migration without approval.
- [ ] Pipeline only independent metadata/page reads; never pipeline across dependencies requiring exact verified outcome. Preserve per-user isolation and conditional registry removal. Keep one bounded synchronization owner/pass and protected maintenance priority. Test deadline mid-pass and graceful shutdown, retry sleep vs wake, SQL unavailable, continuous churn, simultaneous execution and backtest load.
- [ ] Quantify publication-lag and pending-age target from measured service rate, SQL outage tolerance and declared supported load. Compare 10s periodic sync to a bounded/coalesced wake-on-terminal candidate only if needed; cannot add one SQL request per event. Measure sparse-workflow delay, batch efficiency, Redis command count and CPU. Reject neutral or worse gains.

Likely files: RunSyncService.ts and focused sync tests/metrics. Gate G3b: every user with processable pending rows makes measurable progress within agreed test horizon, no leaked/hidden or unbounded queue state, exact publication retained, no starvation of L1 maintenance.

### R7 — Critical-path Redis round-trip / stream optimization (conditional L4.6)

Dependencies: R0 baseline and R2/G2 lifecycle; R5/R6 before selecting contention tuning. Any admission/ACK/reclaim change depends on L1A/B/C fault qualification for that path. Scope: one measurable experiment per PR.

| Candidate | Current code / reason | Experiment and safety check |
| --- | --- | --- |
| Eliminate redundant gate/identity reads | Runner checks gate before read and admission Lua checks same incarnation/phase/graph; gate also drives stop/start | Measure cost first. Remove/consolidate only a demonstrably redundant read; retain pre-read cutoff behavior and atomic admission check after every read. Never cache 'open' as authority; stop during blocked read or active admission must reject late work. |
| Reduce Lua script request overhead | Repeated EVAL sends script text and runs checks including INFO server | Compare existing EVAL vs safe registered script/EVALSHA if bytes or CPU material. Bind actual server incarnation; explicit NOSCRIPT can use verified load path; timeouts are unknown mutation, not NOSCRIPT. No unqualified retries or removed fencing. Confirm topology/client supports it; no cross-slot/cross-role atomic assumption. |
| Reduce independent Redis calls | Discovery metadata, per-activation references, cache accesses | Group truly independent reads on same role, inspect actual round trips and connections. Preserve semantic owner checks and command-level errors. Avoid making sequential dependent mutation/ACK parallel, avoid broad caches and repeated graph reads. |
| Stream read count/connection placement | COUNT 10, BLOCK 5000, dedicated reader, serial handling, reclaim idle 60s | Compare count 1/5/10/20 (illustrative) at same sparse/burst workload, measure queue age, PEL, p95/p99 and memory. BLOCK is idle timeout, not event-processing delay. Retain ordering/domain, source semantics, stop responsiveness and pending/reclaim proof. No changed source retention, ACK, autoclaim idle or XADD semantics until separate reviewed L1 proof. |
| Producer Redis traffic | Market publisher appends source events; queue/cache/market roles may share host | Verify actual XADD rate/bytes and contention. No coalescing or dropping market events; no stream payload schema change, XTRIM or writer routing change without provider/order identity and pending-event qualification. Prefer current dedicated reader and role clients; no new infrastructure by default. |
| Activation metadata / credentials | Existing activation credential/cache and graph plan paths | Profile actual misses/reads. Cache only immutable version-keyed non-authoritative data with bounded lifetime and owner isolation. Credential revision/revocation and auth remain current; no account/balance/market price/order state caching, no reuse across tenants. |

- [ ] For each candidate, document command sequence before/after (dependency edges, trust/authority and actual topology), exact tests, measured RTT/bytes/latency and keep/reject decision. If no effect beyond noise, no change needed. Do not reimplement already atomic managed admission/terminal EVAL merely to call it faster.
- [ ] Test supporting Redis versions/topologies from R0, including legacy/shared and dedicated role routes if supported, reconnect/NOSCRIPT/failover/readiness. Multi-key operations require verified same target/slot; do not claim unsupported cluster deployment works. No persistence/replication/eviction policy change by performance plan alone.

Likely files: WorkflowRunner.ts, redisRunStorage.ts, streamHistoryGate.ts, config/redis.ts, canonical Redis key helpers, possibly market service only for measured independent bottleneck. Gate G4: correctness and fault evidence first, repeated measurable benefit without financial/ordering regressions; documented defer decisions count as roadmap closure, not implementation.

### R8 — Protected FULL v2 / graph bytes decision (conditional L4.5, separate approval)

Dependencies: R4 protected SQL projection proof, R0/R5 measured protected graph-related internal bytes and L1 authority qualification. Scope: feasibility review only unless approved.

- [ ] Existing isolated protected FULL v1 contains authenticated inline graph and exact bytes bound by artifact/digest, independent witnesses, outcome CAS, journal, recovery/ACK/reporting and retention. SQL projection does not remove those original bytes. Measure graph share of protected payload and Redis/CPU cost; distinguish protected isolated results from ordinary runtime.
- [ ] If material, propose versioned FULL reference representation with exact authenticated canonical graph version/revision/digest/counts, independent trusted graph retrieval/retention during pending recovery, complete decoder and exact reconstruction. Map all readers, writers, journal/digest, witness, trim, ledger predecessors, recovery, publication and rollover. Never reinterpret v1; old required scopes need compatible continued evidence/reconciliation, and no silent migration of protected artifacts. Keep existing bounds, financial settlement and checkpoint semantics. Separate approved format, migration and failure-model review before code or flags.
- [ ] Compare exact decoded FULL with v1 across failure and success, hostile/foreign/missing graph, lost replies, restart, repeated pruning, retention and rollback. If benefit absent or proof too expensive, document deferred L4.5 with reason. No production enablement, quota expansion or L5 archive implementation.

Gate G4p: explicit keep/defer decision and, if implemented separately, full independent format/authority runtime qualification. Ordinary L4 completion requires decision record, not enabling new protected writer.

### R9 — Full integration, performance report, production release and rollback (mandatory)

Dependencies: G0, G1, G2a/b/c, G3a/b, G4/G4p decisions. Scope: coordinated validation and documentation; no production operation approved by this plan.

- [ ] Execute package-specific compiler/build and existing relevant regression tests; from coreza-backend use npm run build and npm test -- --runInBand with discovered focused suites (persistentVariableRunner.test.ts is existing; identify other L4 tests before selecting exact commands). Run relevant integration tests with isolated Redis/Supabase and market-stream service's own package build/checks, root npm run build and targeted history browser tests (npm run test:browser with applicable existing spec names). Do not claim passing based on static checks; record exact commands, environment, refs, pre-existing failures, skipped/blocked checks and remediation. Use isolated SQL migration replay/role checks and actual runtime failure injection with no real broker order placement. Tests must cover all supported topologies and data shapes, not mock success alone.
- [ ] Reproduce R0 fixture unchanged; compare after each selected optimization and final combined candidate using matched inputs, completed work, actual graph/result bytes, Redis command/response bytes and p95/p99, CPU/RSS/GC, SQL row/physical size, backlog/oldest age and effect/event accounting. Count source events/admissions/outcomes/ACK/pending/published by identity; reconcile exact per-run dispositions, distinguish intentionally invalid/duplicate source inputs and unresolved work, never just compare totals. Record measured target achievement, neutral/reverted experiments, tradeoffs and supported load/outage envelope.
- [ ] Run the fault matrix below continuously through full candidate; verify L1 gating independently and do not treat graph references as exactly-once broker execution. Hold normal rollout if any critical correctness gate or migration/role/retention proof fails.
- [ ] Release preparation: inspect actual deployed refs/config/migration state; arrange approved stop/drain for all affected pre-cutover streaming/queued/manual writers and pending history. Retain pins until verified disposition, exclude old instances and stale producers before upgrade. Apply forward migration using the documented existing-project procedure after backup/approval; confirm backend-role readiness, then coordinated reader/writer versions. Fresh setup uses bootstrap. No automatic production change.
- [ ] Rollout: isolated synthetic, mock/paper qualification, then separately approved bounded canary if L1 and L8 release approvals allow. Monitor admission/publish/ACK errors, pending bytes/age, graph mismatch, unknown effects, latency and resource budget. Stop expansion immediately if ownership/history mismatch, unexplained loss, unverified financial state or capacity breach. Adopt only positive measured changes.
- [ ] Rollback: close new admission for affected activations; drain or reconcile exact existing obligations with compatible upgraded readers/writers and schema. Keep graph pins and history, do not run an old inline writer over references, revert applied migrations or delete pending history. Disable protected projection for new eligible isolated work independently, preserve old formats/receipts. If old binary cannot handle current rows or pending refs, use compatible forward repair rather than downgrade. Re-enable starts only with explicit verified state and approval.

Gate G5: all mandatory task evidence and signoffs, no unresolved critical defects on release path, verified rollback/drain and actual benchmark report. Separately report merged source, tested, configured, activated and production-qualified state. Full L4 is not complete merely because code is merged.

## 5. Mandatory verification matrix

| ID | Test / fault injection | Pass condition | Owner task |
| --- | --- | --- | --- |
| V01 | Graph-heavy and result-heavy matched fixtures | Exact results, zero repeated graph arrays per eligible event, graph savings measured | R0/R1/R9 |
| V02 | Cross-tenant/wrong version/revision/missing pin; saved graph edit during activation | Reject incompatible binding, old detail exact, new activation new version | R1/R4 |
| V03 | Reporting vs unlinked streaming, scheduler, webhook and full manual | Correct scope/ref/result/status; no fake reporting or changed manual/backtest semantics | R1/R3 |
| V04 | Startup claim response lost; crash with prepared gate; stop before open | No execution before confirmed activation, safe exclusion/reconciliation | R2 |
| V05 | Event arriving during cutoff, stale runner or producer, restart mid-stop | Late event not admitted; accepted history settled or retained; successor untouched | R2 |
| V06 | Redis command failure/partial script/unknown response and restart/Sentinel failover | No unsafe replay, no fabricated disposition, gate/pin retained pending proof | R2/R5/R7 |
| V07 | Queue missing before start vs started unknown; scheduler duplicate or retry; manual cancellation | Exact old binding/run ID; fail provably unstarted only; no uncertain effect replay | R3 |
| V08 | Clean install, upgrade, missing readiness RPC and RLS/service-role/anon tests | Existing-project procedure works, roles enforced, no changed migration ledger | R4 |
| V09 | Protected inline/reference SQL retry and mismatch (isolated only) | Original FULL bytes/digest, ownership, receipt and ACK unchanged; wrong shape rejected | R4/R8 |
| V10 | Multi-megabyte/Unicode results, oversize/malformed descriptors and large SSCAN response | Enforced bounded fetch/cleanup and exact data preserved; explicit overflow resolution | R5 |
| V11 | SQL response lost after commit; Redis cleanup response lost; duplicate cleanup; modified hash | Same exact row verified; no deletion of newer or unverified record; capacity released once | R2/R5 |
| V12 | Backlog saturation, slow SQL, outage and stop under pressure | No managed unsynced TTL/trim, bounded memory, interruptible admission, recoverable pending data | R5/R6 |
| V13 | Hot tenant + sparse tenants, churn during page scan, pending poison head, concurrent registry removal | No starvation, sustained correct progress; protected maintenance not starved | R6 |
| V14 | Low/high rates, multiple events in same ordering domain, reclaim/reconnect, NOSCRIPT/unknown command | Correct order, identical results/effects, guarded retry; no unqualified command or config change | R7 |
| V15 | Clear/delete/prune concurrent with publication; version shared by active/pending/old run | No history resurrection or orphaned version; proven stop enables normal clear | R1/R2/R4 |
| V16 | Mock/paper fills, partial fills, repeated broker effects, no-order events, error/skip/edge/variable metadata | Same decisions/error/history and L1 guarantees; no changed order semantics or secret exposure | R9 with L1 |
| V17 | Legacy inline/manual/editor/cluster/backtest read and backtest competition | Existing output/version/history/archive contract and performance preserved | R1/R3/R9 |
| V18 | Candidate rollback after partial publish and pinned activation | Compatible reader/worker resolves exact pending obligation; no old incompatible writer, no data loss | R9 |

Use a run-by-run comparison/fixture with deterministic inputs plus independent source reconciliation. Compare semantic JSON including null/error/metadata, not wall-clock timestamps across runs; within a single stored run exact historical timestamp/graph association must be preserved. Compare full order intent sequence and normalized mock settlement where effects are involved. Mark unrun/blocked scenarios explicitly; all mandatory fault scenarios applicable to release need runtime evidence.

## 6. Suggested implementation PR sequence

| PR | Scope | Gate before next dependent change | Priority |
| --- | --- | --- | --- |
| 1 | R0 instrumentation, fixture and baseline report | G0 | P0 |
| 2 | R1 graph/read/role regression + minimal fixes | G1 | P0 |
| 3a/3b | R2 streaming ambiguous start/stop and exact history reconciliation | G2a; L1 boundary review | P0 |
| 4 | R3 queued/manual reconciliation and parity | G2b | P0 |
| 5 | R4 migration/readiness/protected projection verification and any forward repairs | G2c | P0 |
| 6a | R5.1 bounded Redis fetch and publication | verified transport cap / FULL parity | P1 |
| 6b | R5.2 bounded exact cleanup | verified receipt and retry | P1 |
| 6c | R5.3 pending byte capacity and outage policy | G3a; safe envelope and L1 decision | P1 |
| 7 | R6 sync scheduling/fairness, conditional wake | G3b | P1 |
| 8a… | R7 measured independent Redis/stream experiments only | G4 per experiment | P2 conditional |
| 9 | R8 protected FULL decision record; format PR only if separately approved | G4p | P2 conditional |
| 10 | R9 integrated fault/capacity/performance report and release procedure | G5; L1/L8 and operator approval for activation | P0 release |

PR sizing is a suggested division, not a requirement to create empty PRs. Reuse already verified work, combine strictly coupled authority changes atomically, and split oversized changes further. Independent tests/measurements may proceed concurrently only when they do not modify the same writer, authority or migration. All implementation PRs target dev. No runtime tests, benchmarks, new PRs, issue creation, migrations or deployment performed as part of this documentation commit.

## 7. Open decisions, risks and definition of done

| Issue | Decision / mitigation |
| --- | --- |
| Actual Redis topology or persistence unknown | R0 inventory; qualify each supported role. Atomic Lua is not host-loss durability. After lost incarnation, retain/reconcile rather than certify recovery. |
| Ordinary admission/effect/ACK guarantee incomplete | L1 must qualify any stronger guarantee before optimization changes those semantics; no speculative replay/ACK policy. |
| Unbounded FULL outcome | Measure and agree admitted envelope/reserve/oversize path before hard byte enforcement; no unilateral product limit or history downgrade. |
| Retained pending and unknown operation owners | Small reviewed evidence-based reconciliation only; unresolved stays fenced with actionable diagnostics. |
| Protected graph format complexity | Keep immutable FULL v1 and default-off SQL projection unless separate qualified/approved change; document defer if no benefit. |
| Actual deployment migration status and original detailed L401–L444 matrix | Verify both in authorized isolated/operational review before release; do not assume applied versions or silently waive gates. |
| Tuning regressions and mixed traffic | L0 repeated measurements, controlled experiments, kill/rollback with upgraded compatible readers and exact receipts. |

**Definition of done:** mandatory checkboxes have linked code, tests and runtime evidence; all supported graph reference paths preserve exact result and authorized graph; lifecycle and clear/delete cannot orphan or resurrect retained history; Redis response, argument, pending and CPU/memory bounds are proven; fairness and SQL idempotence are measured; migration/roles/rollback reviewed; optional L4.5/L4.6 experiments implemented and qualified or explicitly deferred with measured evidence. Report remaining L1/L3/L5/L6/L7/L8 dependencies honestly. No invented improvement percentages or production-ready claim before G5 and applicable L1/L8 gates.

**Planning review record:** root AGENTS.md and latest dev planning-and-task-breakdown, definition-of-done, performance-optimization and redis-core guidance applied. Inspected pinned GitHub source, existing implementation status/roadmap and PR evidence; docs/AGENTS.md and docs/plans/AGENTS.md absent. No local code checkout, typecheck, build, tests, live benchmark, credentials, SQL/Redis actions or production operation in this planning turn. Revalidate the reviewed ref and actual source at implementation start.
