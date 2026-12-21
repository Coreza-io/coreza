# L5 live paper comparison and isolated trial

## Run a comparison with live market data

Use one backend process and a fresh, inactive workflow with an Alpaca stream listener,
Alpaca broker nodes set to paper and a Portfolio node in Alpaca broker mode.
Use only paper credentials. The activation check inspects node settings. It cannot
authenticate credentials, prevent arbitrary external calls or redirect real orders.

1. Stop the services. In `coreza-backend/.env`, set the following values. Replace the
   placeholders with the owner's Supabase Auth user ID and the saved workflow ID,
   both lowercase UUIDs. The setup launcher filters shell environment overrides.

   ```dotenv
   LIVE_HISTORY_STORAGE_MODE=shadow
   LIVE_HISTORY_SHADOW_USER_ID=<user-uuid>
   LIVE_HISTORY_SHADOW_WORKFLOW_ID=<workflow-uuid>
   LIVE_HISTORY_SHADOW_TARGET=memory
   ```

2. Start the configured installation from the repository root with
   `node setup/setup.js --start-services`. In PowerShell, run
   `(Invoke-RestMethod http://localhost:8000/health).liveHistory`.
   Confirm `mode` is `shadow` and `target` is `memory` before activating the workflow.
   These fields confirm configuration only.
3. Activate the workflow normally. After market events and the next SQL sync
   (normally every 10 seconds), check the same endpoint. Look for rising `admitted`,
   `verified` and `packs`. After stopping the workflow, leave the backend running
   until `awaitingSql`, `queued` and `inFlight` are zero. A clean comparison needs
   `verified == admitted > 0` with zero `failed`, `skipped`, `unmatched` and
   `cleanupErrors`. An unmatched SQL receipt can also indicate a cleanup retry.
4. To disable, set `LIVE_HISTORY_STORAGE_MODE=sql` or remove the settings and restart.

The runner records the Redis entry ID for each admitted run. After SQL confirms
the corresponding linked row, the observer packs a copy of the serialized result,
reads the pack back and checks frame hashes and SQL run IDs. A timer groups up to
64 results with a 1 MiB target. A larger result goes alone subject to the 8 MiB
frame limit. The observer caps pending correlations at 10,000 and its waiting
queue at 1,024 samples or 16 MiB of estimated payload. Overload can lose samples.
`rawBytes` counts verified frames, `packedBytes` includes the index, and `gzipBlocks`
counts compressed data blocks. The codec keeps raw blocks when compression does
not help. These figures measure extra work alongside the existing SQL writes.

By default, comparison packs are discarded from memory. To include a Storage round
trip, create a dedicated **private** Supabase bucket named `live-history-shadow`
with no client access policies, set `LIVE_HISTORY_SHADOW_TARGET=supabase` and restart.
This sends full results to Storage. The observer uploads, downloads and requests
deletion of each temporary pack under `comparison/`. A cleanup error suspends
further uploads. Inspect and remove leftovers after a crash or failure before restarting.

SQL still owns visible history, cleanup and recovery. The observer never acknowledges
an event or runs a strategy. Its IDs, pending samples and counters are process-local.
Restarting loses them. This comparison does not provide a durable archive, independent
SQL readback, production recovery or a compressed-only mode.

## Original isolated trial at 549bf440


Reviewed [the revised plan](live-market-l5-continuous-compressed-history.md) on
[dev 4d597332](https://github.com/Coreza-io/coreza/tree/4d597332d18e2442feb33f1387826764af914f0a).
This includes the L4 merge. The last migration and bootstrap entry are
`20261217080400_stream_history_lifecycle.sql`. No deployed migration state was inspected.

**P0 decision — defer production selection.** Keep SQL for all activations. Use A for the isolated
experiment. The [qualification record](live-market-l1a-2-redis-qualification-record.md) covers a
disposable target. Intended provider, volume, permissions, capacity, Q1 recovery, linked admission
and order safety still need evidence. No production schema, new dependency, rollout switch or
background registration is part of this trial.

| Candidate | Work and costs to compare | Decision condition |
| --- | --- | --- |
| SQL control | Managed Redis write, sync and cleanup, reference RPC, one detailed row per event, indexes, WAL, network, query and retention cost | Keep unless the alternative wins for equal verified work |
| A, Redis first | One immutable FULL per pending outcome, descriptors, source mapping, persistence confirmation, AOF and rewrite, object PUT and verification GET, catalog, reads and deletes | Requires one qualified authority for outcome and journal, confirmed before ACK, sufficient outage runway and measured net benefit |
| B, local | Retain the Redis obligation plus receipt, private persistent volume, UUID, lock, quota, checkpoints, disk allocation, fsync tails, restart affinity and recovery | If A misses a gate, compare isolated per-event sync and 1/5/10 ms group commits across independent workflows before selecting B |

The [L1A model](live-market-l1a-storage-decision.md) targets zero lost acknowledged results after
process death and Redis restart on intact verified storage. A disconnect, missing fsync or changed
server identity stops progress. Reconcile the original operation and establish a fresh write barrier.
Automatic promotion, host or volume loss require independent protection or a blocked cohort.
Do not infer restart guarantees from AOF configuration. The trial only permits process resume on
the same Redis incarnation. It never reads source streams, issues permits, submits orders or ACKs.

## What the trial covers

- [Codec](../../coreza-backend/src/live/history/LiveHistoryCodec.ts) and
  [pack](../../coreza-backend/src/live/history/LiveArchivePack.ts) bind linked source, graph reference,
  generation, exact decimal sequence and deterministic event/run identity. Frames retain L3 result
  bytes separately from metadata. Each block and index chooses raw or asynchronous gzip. The
  catalog carries the directory. A page reads each requested block once per immutable pack, even
  when multiple rows need their long errors. The reader retains the original bounded locators and
  counts range requests, stored bytes, decoded bytes and within-page block reuses separately.
  The runtime envelope is versioned separately and supports actual nonconsecutive Redis entry IDs.
  Existing trial frames retain their original binding and bytes.
- [Journal](../../coreza-backend/scripts/live-history/TrialJournal.ts) uses one private hash per
  synthetic generation, no expiry, exact prior-state comparison, one HSET per transition, then
  same-connection WAITAOF and readback. A new revision fences competing attempts. The synthetic
  source guarantees contiguous ordinal entry IDs. This assumption is invalid for real streams.
- [Archive](../../coreza-backend/scripts/live-history/TrialArchive.ts) coalesces sealed rows until
  the oldest deadline, pressure or stop. A frozen claim binds the exact directory. It links a
  synced file without overwrite, verifies stored and decoded bytes against all descriptors, then
  publishes, confirms and releases staged bytes in batches of 64. Mappings, receipts and compact
  metadata remain. Resume compares the captured source prefix with the original synthetic trace
  before repairing claims. Capture can append to the open tail during compression or upload of an
  earlier sealed range. Only short journal transitions share a queue. A resumed writer fences the
  old process through the existing Redis state comparison. Each cleanup write checks the current state, publication, receipt,
  entry mappings, verified descriptors and staged lengths together. This relies on the private
  trial writer having exclusive control of the hash. It never overwrites a populated slot on append.
  The same Redis hash models the catalog. Local files model private objects. These cannot exercise
  cross-store SQL races, remote storage permissions or network costs.
- [Driver](../../coreza-backend/scripts/live-history/benchmark.ts) runs one synthetic linked
  generation. It defaults to a virtual clock and serial scheduling. An optional real-time timer
  schedules archive work independently of appends, including during sparse input. It reads active and
  stopped history, sums exact counts, merges competitive indexes by time and ID for the last 50,
  and reads detail. Hydrating long errors preserves the original index locator. The publication
  timestamp is wall time, separate from virtual deadlines. Older trial snapshots have no timestamp
  until the next publication. A closed empty trace has an explicit zero cutoff. It models reference row JSON
  size separately from framed data, indexes, objects and catalog metadata.

For a future authorized run use a dedicated Linux standalone Redis 7.4.12+ on loopback, a
non-default port, DB 0, authentication required, AOF always, no skipped rewrite fsync,
noeviction and truncated loading disabled. Supply `L5_DISPOSABLE=synthetic-only`,
`L5_REDIS_PORT`, `L5_REDIS_USER`, `L5_REDIS_PASSWORD`, `L5_REDIS_DIR` and the independently
observed `L5_REDIS_RUN_ID` privately. Set `L5_OBJECT_DIR` to an existing canonical owner-only
directory on a separate private filesystem supporting hard links and fsync. Never reuse application
credentials, a shared instance, the backtest spool or real payloads.

From `coreza-backend` the entry point is
`./node_modules/.bin/tsx scripts/live-history/benchmark.ts steady 1 15 new`.
Use `empty|sparse|steady|burst|large`, raw or gzip `0|1|3|6`, and `15|60|300` seconds.
Append `--real-time` for the timer-driven trial. Parallel comparisons get distinct archive
generations and reuse deterministic synthetic event identities. The regression suite is in
[tests/live/liveHistoryPack.test.ts](../../coreza-backend/tests/live/liveHistoryPack.test.ts).
Its Redis case uses the existing owned Linux fixture when `L5_FIXTURE_ARGS` supplies the JSON
array of opt-in port and approved artifact arguments accepted by `readAuthorityFixtureArgs`.
For process recovery replace `new` with the original generation directory UUID and keep the policy
and environment fixed. Preserve failed attempts. Retire the disposable instance and private trial
directory together after evidence review. There is no application cleanup command.

## Sizing and acceptance worksheet

These are experiment inputs and proposed review targets only. No timings or benefits have been
measured for this change.

| Input | Calculation or proposed target |
| --- | --- |
| Trial bounds | 0, 12 or 600 events. Seal at 256 rows, 1 MiB or 5 s. One pack in flight. Up to 512 rows and 4 MiB per block, singleton up to 8 MiB framed, 64 KiB header, 8 blocks, 1,536 rows, 12 MiB raw fallback plus 4 MiB index, 16 KiB external directory. Larger records block the experiment. Size the real maximum before admission. |
| Rate and outage | Illustrative 100 × 1 event/s × 8,360 B = 836,000 B/s. One hour needs 360,000 records and 3,009,600,000 raw bytes before amplification. Add descriptors, in-flight work, AOF rewrite, open packs, verification, cache and emergency reserve. |
| Runway and recovery | Take the minimum of free slots / events per second, usable bytes / amplified ingress and authority runway. The managed list at 10,000 gives at most 100 s here. To drain one hour in one hour while ingesting, reclaim at least 1,672,000 original B/s. A nonpositive net rate fails. |
| Latency and visibility | Propose at most 5% p95 and p99 decision and ACK regression, first visible prefix within 60 s, p95 history page and detail within 500 ms. Compare longer timers for cost and quantify any need for an authorized summary tail. |
| Memory and cost | Propose at least 25% free headroom after worst concurrent peak and rewrite, and lower total cost per million verified events than SQL at identical retention. Include replicas, SQL metadata, object count, requests, egress, verification, reads and deletes. Timer-only 15/60/300 s at the illustrative rate gives 156,000/39,000/7,800 objects per 6.5-hour session. |
| Retention | Preserve linked policy and graph pins. Unlinked remains SQL with active binding protection and the 24-hour per-result completion cutoff after release. |

The driver reports append samples, elapsed and CPU time, sampled RSS, staging high water, AOF
and Redis snapshots, object and verification bytes, range reads and stop costs. Virtual deadlines
are independent of wall time. SQL JSON bytes exclude transport, indexes and WAL. Payloads are
synthetic and compressible. Compare matched cold and steady runs with the same ordered trace,
resources, concurrency and logging, at least five repetitions per case. Record revisions,
dispersion, sample counts, p50/p95/p99, worst payloads, lag, drain and costs. Use L0
`utils/liveTiming.ts` decision, outcome, ACK and history boundaries on the actual control and
candidate. Sampled RSS and small trace tails cannot establish capacity or latency guarantees.

## Consumer and rollout record

| Current dependency | Required before cutover |
| --- | --- |
| WorkflowQueryService, WorkflowRunRepository, workflow router, useExecutionHistoryScope, useExecutionHistory | Owned version and scope, list, filters, snapshot cursors, direct detail, graph, freshness, clear and realtime compatibility |
| Dashboard and agentSystem run lookup | Merge SQL roots with published indexes, weighted counts, exact errors and scoped run lookup. Inventory external exports and reporting separately. |
| WorkflowRunner, redisRunStorage, RunSyncService, live strategies, lifecycle and streaming adapter | Durable admission and disposition, gate version, cleanup and stop proof on the same route |
| workflowWorker, jobQueueManager, WorkflowRecoveryService, backtest HistorySink, JournalDatabase and HistoryArchiveWorker | Keep queued, cluster, interrupted, manual and backtest contracts and status checks separate |
| Graph, protected history/retirement, clear, prune, activation, queued and backtest SQL functions and guards | Preserve uniqueness, graph holds and deletion manifests. Audit deployed SQL dependencies, permissions and retention before enabling. |
| Bootstrap manifest, setup management, validation and market startup checks, generated types | Add the approved catalog, RPC and private bucket readiness, install and upgrade evidence together |

| Cohort | Implementation status | Verified / deployed / enabled |
| --- | --- | --- |
| Synthetic linked | P0 comparison and fixture portions of P1–P6, P7 measurement hooks | Source review only / no / no |
| Managed linked paper, then live | Planned. Missing qualified L1 admission, atomic mode binding, production catalog, worker, readers, stop, deletion and P7 parity | No / no / no |
| Unlinked | Deferred for private identity, newest scope, null execution ID, mixed-age expiry and deletion | No / no / no |
| Protected | Deferred for membership receipts, uniqueness, holds, retirement and repeated fifth-event progress. Four slots leave at most three after compaction. Ordinary timers cannot qualify this path. | No / no / no |

No runtime, fault, browser, performance, permission or rollback rehearsal was performed. Require
approved budgets, failure model and retention, then the plan's full qualification matrix. Keep new
activations on SQL. If future expansion stops, retain every selected generation's original writer,
reader, credentials, graph pins and recovery path. Never replay strategy effects to repair history.

## PR 1116 follow-up status

[Follow-up plan](live-market-l5-pr-1116-integration-and-fixes.md). F1 adds grouped detail reads,
a separate runtime envelope, and regressions for locator reuse, scope, truncation and nonconsecutive
IDs. F2 adds the concurrent prefix prototype and a blocked-upload regression covering a new append,
takeover and stale cleanup. The prototype retains its per-event trial metadata. Bounded physical
compaction and the production worker belong to the next increment. Prior fault probes and the
partial-reclaim and lost-reply matrix still need committed coverage and execution.

For the next comparison, pin the SQL baseline to the same graph, feed, credentials, warmup,
resources and ordered trace. Confirm reporting linkage and ordinary streaming mode through the
activation claim, then verify the actual Alpaca paper account and endpoint for every reachable
order destination. Portfolio mode detection alone does not establish paper eligibility. The
database catalog, mode binding, SQL-owned observer, production readers and L1 release gates
remain open. Verification of this follow-up is limited to source and diff review.
