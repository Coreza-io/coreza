# L4 implementation — activation-time graph capture

## PR #1115 follow-up on 833e4ffc

[Follow-up plan on dev](https://github.com/Coreza-io/coreza/blob/149110b92c211e18eb621377e067f7d01fe24a5b/docs/plans/live-market-l4-pr-1115-follow-up-fixes.md).
Source review only. The following decisions supersede the earlier inline root and stop guidance.

- Full manual, scheduled and active webhook jobs require the original version, revision and a confirmed SQL claim. Startup recovery retains unresolved obligations. Old inline roots and `recovery_retry` jobs cannot execute. Historical inline readers and the separate cluster, loop, editor and direct backtest paths remain.
- Both manual reuse paths check the original submission. Queued status requires the exact job in waiting, prioritized, delayed or active state and a fresh bound SQL read. An advanced SQL status wins. Unconfirmed queued admission returns 503 `workflow_admission_unconfirmed` with the existing run ID. The legacy input checks below still apply.
- Stop closes admission, requests activation-specific producer retirement and joins the original reader. A fresh cutoff owner may retry incomplete cleanup on the same runner. Dedicated proof requires the original group and consumer, both stop markers and zero pending deliveries. Shared groups use two activation-specific queue Redis records with a 24-hour TTL and server identity. Missing or expired evidence requires reconciliation.
- A final delivery or batch tail without a confirmed ACK stays pending. Keep the gate closed and the pin intact on 409. No automatic disposition exists for an unadmitted delivery. L1 must bind the stream, group, activation, ID and verified cutoff and establish that execution never started. Never use local IDs alone to ACK, replay, trim or reset the group.

### Upgrade and rollback

1. Close root admission, exclude older API, scheduler, webhook, recovery and worker processes and coordinate the activation and history drain. Require the L4 schema and compatible backend and market service before reopening.
2. Inventory waiting, delayed, active, stalled and retryable jobs against queued and other nonterminal SQL runs and live activations. Include random IDs, missing scopes and old recovery attempts. Preserve the original owner, inputs, graph and results.
3. Let admitted work settle under its original identity. Cancel or fail only proven unstarted work after excluding surviving writers. Isolate unresolved work and keep the affected path closed. Do not replay, purge or relabel it. Clean installs need no historical backfill.
4. On rollback retain the version guard, schema, compatible readers, pending entries and pins. Close affected admission and repair forward if older workers would accept inline roots.

No rollout, live inventory, runtime verification or Redis batch trial was performed.

## PR #1115 corrective review

The [corrective plan](https://github.com/Coreza-io/coreza/blob/9b214c8da12af6c527d30126a7f66f3eac33c38c/docs/plans/live-market-l4-pr-1115-fix-plan.md)
reviews `34e482e3`. The only subsequent change on dev through `9b214c8d` was the plan itself.
The observations below come from source review. No failure reproductions or runtime checks were run.

| Item | Change | Evidence still needed |
| --- | --- | --- |
| F0 · `512ea17d` | Corrected the guarded ACK description. Dispatch, replay and ACK policy are unchanged. | Count ACK attempts on guarded and legacy paths, including write errors and lost replies. |
| F1 · `00d57dff` | Read back versioned root jobs after add, compare the entire JSON submission and state against scoped SQL, and require a successful worker claim. A conflicting or missing job alone cannot fail an admission. | Exercise BullMQ 5.67.2 duplicates, outages, removal races and stale recovery. The five-second limits on add and lookup bound caller waits only. A timed-out command can still finish. Measure readback cost. |
| F2 · `b374348e` | The original runner joins startup and reads before teardown. Dedicated stop proof checks the consumer, group, cutoff owner and route. Lost marker replies allow readback and retry. Producer proof remains separate. | Verify zero-read stop and restart, cutoff under load, pending deliveries, failover, incomplete teardown and stale owners. |
| F3 · `00d57dff` | Worker reporting follows the confirmed SQL outcome, including cancellation during success or failure. Results and acknowledgement commit together. | Exercise both cancellation orderings and lost terminal replies. |
| F4 · `2531ff74` | Full manual requests include canonical input in `v2:` fingerprints. Initial lookup and unique-conflict recovery use the same comparison. Cluster fingerprints are unchanged. | Check concurrent requests, nested input types, legacy retained jobs, missing evidence and rollback. |

A producer readback can race a worker. SQL fences the claimant, but cannot authenticate the entire
original payload before dispatch. That stronger guarantee needs separate review of an admission-bound
digest. Keep uncertain claims and interrupted unlinked pins fenced.

For full manual requests, omitted input means `{}`. Changed input under the same key returns HTTP 409
`idempotency_key_conflict`. For a matching old digest, an exact retained submission is required.
Unavailable evidence returns HTTP 409 `idempotency_key_unverified` with `details.run_id` for status
inspection. Do not automatically resubmit. Drain old API writers before switching to v2 and keep
compatible key readers on rollback. No migration or rewrite of existing fingerprints is needed.

F5 and F6 remain open, including Windows CI run 50650677426, installer and SQL role checks,
mock effect counts, matched workload windows and actual serialized result sizes. No runtime
limits, measured gains or release approval follow from this review.

## Completion plan follow-up on dev c747b1cc

[Plan and gates](live-market-l4-full-completion-and-redis-optimization.md). Source review only.
The baseline is dev `c747b1cc266e2553486e7ef41241c293cf47664c`. No benchmark, build, test,
migration, hosted operation or rollout was run. All V1–V20 runtime evidence remains open.

| Task | Source evidence and decision | Open gate |
| --- | --- | --- |
| R0 | Offline workloads and optional local Redis counters below. The existing runner records create, outcome, ACK and cycle timing. RunSync now separates discovery, fetch, parse, SQL, cleanup and pass observations. | G0 needs matched windows and operator inventory. |
| R1 | The manager resolves the activation once. The runner stores counts and the version/revision. Managed sync rejects unknown fields, invalid scope markers and mixed queues. The receipt RPC compares the complete SQL projection. The metadata and detail hooks retain version-aware reads. The owner-checked legacy runs endpoint still selects full root rows. | G1 needs reporting and unlinked receipt, hostile-role, legacy, scope and retention cases. No measured reason to change the legacy API. |
| R2 | SQL claims already support exact verification. Gate transitions compare the pin and Redis incarnation. Lost cutoff/drain replies require the same stop owner. Cleanup checks the queue, registry, gate count, run marker and graph after SQL verification. A zero count cannot hide additional gate fields. Reporting retirement can be read back by activation and graph. | G2a needs crash and partial-write evidence. A missing gate, lost owner, uncertain unlinked release or absent stop proof still requires reconciliation. |
| R3 | Scheduler occurrence lookup reuses the original SQL identity. Queue acceptance checks deterministic ID, state and matching JSON. A queued-only conditional update fences unavailable unstarted jobs. Running and cancelling work stays reserved. Manual and activated jobs publish result and status together and check uncertain replies. | G2b needs restart, retry, cancellation and parity runs. Inactive unlinked queued pins lack durable evidence distinguishing interrupted startup from exclusive completed cleanup. Retain them. |
| R4 | The 0800–0804 migrations remain in order. Setup now probes the base graph RPC directly alongside queued and streaming readiness under the backend role. | G2c needs isolated clean and upgrade replay, permissions, schema cache and protected projection checks. |
| R5–R6 | Keep the 500-candidate pass, 20-user processing quota and 10-second timer. Preserve a discovery page across an expired stop deadline. The timer alone offers at most 50 candidates/s per class. The health endpoint calls the full queue count separately. | G3a and G3b remain open. The current full-page fetch and cleanup have no hard byte bound. SSCAN COUNT is a hint. No finite FULL envelope or approved overflow policy is available. |
| R7–R8 | Keep the same per-event Redis command sequence, ACK policy, script delivery, stream count, clients and credentials. The phase probe retains its atomic incarnation check without sending new stop logic. Defer protected FULL v2. The original authenticated FULL v1 evidence remains necessary and protected SQL projection stays off by default. | No measured benefit or separate protected-format approval. No throughput or CPU claim. |
| R9 | Hold rollout. Use [setup](../SETUP.md) for the actual ledger and upgrade path. Stop and drain affected writers before cutover. On rollback close admission, retain compatible readers, schema and graph pins, and reconcile exact receipts before restart. | G5, L1 and L8 remain open. Dedicated and graph-reference runners throw before ACK on an unconfirmed outcome. The legacy route lacks that guard. Per-delivery UUIDs, pending-entry reclaim and uncertain external effects remain L1 blockers. Never infer safe effect replay from history. |

### Redis command inventory

The runner checks the cache gate before the stream group read. The stream reader uses
`XREADGROUP COUNT 10 BLOCK 5000` and handles each event serially. Managed admission and
terminal publication each use one cache EVAL on success. A full queue repeats admission
after 100 ms. The runner attempts XACK on the stream target. Count reclaim, invalid input,
failure and capacity retries separately. Queue Redis controls BullMQ and producer cleanup.
Standalone, Sentinel and dedicated stream routing need separate verification.

Background discovery uses SSCAN and per-user LRANGE on cache Redis. HGETALL and conditional
cleanup EVAL run in separate pipelines around SQL publication. A pipeline can carry hundreds
of commands. Measure the added gate checks, including SISMEMBER permission, and cleanup
script bytes. Never equate a pipeline count with command count or a Lua operation with
host-loss durability.

### Isolated baseline capture

From `coreza-backend`, generate one fixture per shape and traffic pattern. These commands are
for a later isolated qualification run. The generator only emits inputs. An isolated mock
source must supply the saved graph and feed each event at its relative offset, preserving
fixture ID and order. Never route this fixture to a broker.

```sh
node scripts/build-live-history-fixture.cjs small steady > workload.json
node scripts/capture-live-metrics.cjs before http://localhost:8000/metrics http://localhost:8090/metrics cache=6379 queue=6379 market=6380
```

- Use `small`, `graph` and `variable` with `sparse`, `steady` and `burst`. The last variable event includes 4 MiB of UTF-8 padding. Check transport capacity first. Record actual received sizes and any rejected input. The 64-row and separate 4 MiB RESP reply and cleanup proposals are trial budgets only. SQL still targets 100 rows and 4 MiB with a single larger row allowed.
- Pin the workload file, graph revision, reporting scope, mock settings, concurrency, hardware, code refs, Node/Redis versions, role routing, persistence, eviction, ACLs, migration ledger, SQL role, logging and clock evidence. Use [L0](../../coreza-backend/docs/live-tick-latency.md) with identical telemetry on both revisions. Separate cold and steady runs. Capture again in a fresh directory after the window and after drain. Reject process or Redis identity changes, counter resets and mismatched work.
- Port arguments are optional and limited to isolated loopback Redis without authentication. Shared ports are sampled once. INFO deltas include observer and unrelated traffic. Use dedicated targets to attribute bytes and command CPU by role. Measure round trips separately. Compare RSS, GC, event loop lag, Redis allocation, queue depth and oldest pending age, SQL request and physical sizes. Keep private per-run evidence out of metrics.
- With debug timing enabled, compare `coreza_live_events_total` for successful run creation against `coreza_live_history_rows_total` by queue and stage. Submitted and confirmed counts include retries. Managed confirmation requires a verified receipt. Legacy upsert success has weaker semantics. Cleaned counts require a successful cleanup reply. Reconcile by identity with `scripts/reconcile-live-events.cjs`, original FULL results, SQL rows, outstanding gate markers and source pending entries. Check ordering, errors, variable metadata and mock fills independently.
- `coreza_live_history_bytes` measures result bytes per fetched terminal candidate and estimates UTF-8 RESP2 pipeline and SQL body sizes, excluding network overhead. Fetch reply estimates omit errored pipelines. `coreza_live_history_candidate_age_seconds` samples eligible terminal candidates with verified clocks. It cannot establish the oldest unseen item. Use `coreza_live_stage_seconds` for stage and pass latency and `coreza_live_events_total` for busy skips.
- Record five or more matched windows with counts, p50/p95/p99 and variation. Require cleanup capacity above admitted rate under backlog. Estimate recovery time as backlog divided by the positive difference in rates. Include inflight work, outage headroom and actual allocation. Only trial bounded transport after G0 and the early managed G1 checkpoint. Require exact parity and measured gain beyond noise, and investigate unaffected tail regressions above 5% before retaining tuning.

## Expanded graph history scope

Graph history applies to workflows with or without a trigger and with or without
portfolio reporting. An active workflow pins its version for the lifetime of the
activation. Each admitted streaming event, scheduler occurrence, or backend
webhook invocation keeps an independent run record. A full manual workflow run
pins the exact saved revision it executes, even when the workflow has no trigger.
Full manual admission pins the version and creates the history row in one SQL
transaction. BullMQ keeps the original graph and input, and the worker must
claim the queued row before execution. When that job is lost, recovery can mark
an unstarted row failed. It leaves an uncertain started run for reconciliation
instead of reconstructing a job without its original input. Existing inline
snapshots are still readable. Scoped runs retain the exact graph subset that
executed through their existing snapshot. Backtests retain their existing version
and journal contract.

This expands revision 5 to full manual executions. Streaming now uses the
activation version for reporting and unlinked workflows. The runner waits on a
closed Redis gate until SQL confirms startup. Admission adds an exact pending
obligation and run descriptor in one Redis operation. Streaming pending work
uses a bounded queue without TTL or trimming on those descriptors. Once the
producer and runner are stopped, verified SQL receipts drive cleanup and the
backend releases the activation pin.

The new path requires the same Redis server incarnation through retirement.
If a Redis restart, lost stop ownership, or an unverified producer/runner stop
breaks that proof, retention remains in force and reconciliation is required.
Existing streaming activations and buffered legacy writes must be drained
before cutover. Dedicated market Redis also retains its existing unread and
pending stream-group handoff checks. The protected path keeps its independent
authority and FULL v1 contract. Runtime and migration qualification are pending.

## Revision 5 implementation update

Activated scheduler and backend webhook admissions use the exact activation
version for reporting and unlinked workflows. Reporting keeps the
`live_strategies` version. Unlinked queued activations use the nullable
`workflows.active_workflow_version_id` foreign key paired with the existing
activation ID. Every queued reference takes its own foreign key before BullMQ
enqueue. Workers can execute only after an owner- and activation-checked
queued-to-running transition. Duplicate queue delivery cannot repeat an
execution from an uncertain running or terminal row. Runtime results and
terminal status publish together. Unlinked history continues to use its
existing history scope and expiry, and detail resolves the referenced version.

Stop closes queued admission before cancelling or unscheduling. Active queued
executions retain their pins through their run rows, and clear, delete, and
successor starts reject unfinished queued executions. A process loss between
an unlinked queued activation's cutoff and cleanup can leave its pin held.
Recovering that state requires a restart-safe way to establish exclusive
ownership of the pending lifecycle operation. Interrupted running jobs also
require reconciliation before their history can be cleared or the workflow
restarted.

Non-reporting streaming remains on its existing path. Its pending Redis writer
needs a durable activation/version association that survives stop and can be
retired only after producer and runner exclusion and exact pending disposition.
The local runner stop and pending Redis index alone cannot establish that
proof across process loss, expiry or bounded queue truncation. Reporting
streaming retains the existing conservative clear/delete protection. No
protected FULL v1 publication or financial execution changes are included.

The queued migration is forward-only and follows both existing L4 files.
Source review and Git whitespace checks were performed. Tests, builds, schema
replay, Redis/BullMQ runtime checks, release qualification and performance
measurements remain outstanding. Keep this PR draft pending those checks and
the streaming release blocker.


Target: dev `7d059105`. Based on L4 immutable graph references and Redis optimization, revision 3.

## Scope and rollout

Existing claim/capture_workflow_version remains authoritative. Ordinary reporting streaming activations always use their pinned version, independent of Redis topology; unchanged saved revisions reuse the same SQL version. No new storage-mode columns or ordinary feature flag. The runner submits only version/revision, existing IDs/counts and result metadata per event. Existing inline rows remain readable. Unlinked streaming workflows without a reporting activation, scheduled/manual/backtest history and protected FULL v1 are unchanged.

The two L4 migrations are draft migrations, revised before merge on the assumption that no shared schema has applied them. If previously applied anywhere, stop and prepare a separate forward repair for that environment; never rewrite applied migration history. Deploy the revised migrations on an isolated test schema first. Stop ordinary streaming activations and drain their inline pending history before cutover; exclude old writers, upgrade all backend readers/workers/runners and frontend, then resume starts. Ordinary reference history is now mandatory for eligible new activations; there is no downgrade flag. Until migration, mixed-version and isolated runtime gates pass, do not deploy this PR. Existing inline rows are preserved; no historical data is deleted.

- Protected SQL projection remains a separate, default-off `LIVE_PROTECTED_SQL_GRAPH_REFERENCES` option. Both publication RPCs verify the stored row's actual graph shape; original FULL bytes, digest, independent witness, ACK, journaled claim arguments and financial code are unchanged.
- Legacy reference history clear and workflow deletion remain blocked until verified stopped producer and runner exclusion and exact pending disposition. The managed streaming lifecycle above supplies that proof for new activations. It does not treat existing pre-cutover pins as retired or relax protected lifecycle guards.

## Pre-lifecycle implementation review and outstanding verification

| Plan | Source status / limitations |
| --- | --- |
| L4.0 | Reviewed existing source and historical diagnostics; exact runtime baseline, payload/physical size and migration/role qualification pending. |
| L4.1 | Existing graph-shape and binding validation, version/activation/owner guards, version-aware history scope and detail readers. New schema and RLS verification unrun. |
| L4.2 | Ordinary eligible claim pins existing version/revision; runner reuses RAM graph and does not serialize or transfer graph arrays in ref history. Ref terminal update checks the existing descriptor atomically. Existing ordinary admission/ACK policy unchanged. |
| L4.3 | Batch insert-or-verify RPC and scoped conditional cleanup, bounded aggregate row count and SQL byte target, scan/cursor progress and bounded flush; unresolved or conflicting records retained within existing ordinary bounds. The 4 MiB SQL batch target permits one larger existing complete result alone; Redis fetch/cleanup bytes remain dependent on result size. Stopped clear/disposal proof deferred rather than deleting ambiguous records. |
| L4.4 | Protected SQL reference projection with unchanged v1 proof, explicit separate opt-in and stored graph-shape-aware verification. Independent runtime proof unrun. |
| L4.5 | Deferred; requires separately approved format/decoder and independent graph authentication with measured benefit. |
| L4.6 | Deferred until comparable G2 measurements; no changes to persistence, XADD, blocking read interval, stream trimming, leases, fencing or financial state. |

No tests, builds, runtime SQL/Redis or new benchmarks were executed, per request. No hosted project or real broker accessed. None of G0–G5 is runtime-qualified by this source implementation. Rollback stops ordinary streaming starts and retains upgraded readers, worker, migrations and graph pins until pending obligations are verified and safely disposed; do not run old binaries over new pending refs. Protected SQL projection can still be disabled independently. Do not claim exact once or ordinary crash-safe history. Verify the original L401–L444 matrix as applicable before release.
