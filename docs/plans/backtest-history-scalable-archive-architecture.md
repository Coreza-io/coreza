# Coreza — scalable backtest execution history architecture (v2)

**Status:** proposed implementation plan; no runtime or infrastructure changes. **Target:** dev. **Baseline:** `5c07f360cdeb01a1a5a38147c23b8fc5891ffdfa`. **Design horizon:** 1,000 active users and beyond.

## 1. Decision record

Replace large per-bar PostgreSQL JSONB history rows with immutable, independently compressed, run-scoped archive objects plus small searchable metadata. Preserve every logical child event when FULL history is requested. Separate financial execution, capture completeness, and remote history availability. Compare two persistence transports before committing to one: A, bounded direct compressed-object upload; B, durable local journal with independent uploader. Prefer A if it meets measured performance, memory, remote durability and cost targets on the intended hosting platform; choose B if A fails the latency target and the deployment and durability tradeoff is acceptable. Both share a file format, metadata, publication protocol and reader. No Airflow, Kafka, Loki, Temporal, ClickHouse or additional database installation is needed for this phase.

This document **supersedes the architecture selection and delivery order** in [durable journal architecture](backtest-history-durable-journal-architecture.md); preserve that plan's detailed local durability, fault recovery, fencing and security requirements wherever B is selected. It supersedes further batch tuning and premature custom deduplication as the optimization priority, not the safety protections already shipped. PR #1024 remains unmerged; no dependency on its temporary NDJSON exporter. PR #1023 codec experiments optional; retain existing #1022 timeout fallback and DB writer as rollout fallback for new runs. Do not revert existing improvements. No new paid services, migrations or retention limits authorized by this planning commit.

### Industry references (reviewed Dec 9, 2026)

- [Grafana Loki architecture](https://grafana.com/docs/loki/latest/get-started/architecture/) and [storage](https://grafana.com/docs/loki/latest/configure/storage/): separate chunk payloads from metadata indexes; adopt this pattern for run-scoped history, not a general-purpose log search service.
- [Loki retention](https://grafana.com/docs/loki/latest/operations/storage/retention/): invalidate index references before asynchronous deletion; adapt to fenced generations/tombstones.
- [OpenTelemetry resiliency](https://opentelemetry.io/docs/collector/resiliency/): persistent queues for restart recovery; bounded retry and disk-backed spool only where required.
- [Zstandard seekable format](https://github.com/meta/zstd/blob/dev/contrib/seekable_format/README.md): independently compressed frames and indexed offsets; consider interoperable format before custom container code.
- [Supabase S3 compatibility](https://supabase.com/docs/guides/storage/s3/compatibility) and [S3 uploads](https://supabase.com/docs/guides/storage/uploads/s3-uploads): documented object and multipart operations. Test range reads, exact response handling, checksums, conditional create and endpoint capabilities in Coreza's environment; do not assume all AWS semantics are implemented.
- [n8n execution data management](https://github.com/n8n-io/n8n-docs/blob/main/docs/deploy/host-n8n/configure-n8n/scaling/manage-execution-data.md): explicit history settings and pruning. Coreza must preserve selected FULL data, never silently sample.
- [Render persistent disks](https://render.com/docs/disks), [free service constraints](https://render.com/docs/free) and [scaling](https://render.com/docs/scaling): free web service cannot attach persistent disk; disk attached to one instance, preventing ordinary horizontal scaling. Do not bind main API deployment to a spool disk.

## 2. Problem and baseline

Current source: BacktestBarHistory creates one deterministic logical event per eligible symbol/bar (not market tick unless execution frequency actually is tick). Both compiled and dynamic engine use shared capture. BacktestHistoryWriter uses leased RPC and bounded memory, with remote writes and final drain still on critical path. Frontend useExecutionHistory reads workflow_runs summaries and full selected row. Preserve these contracts through an adapter.

Reference SNPS/CDNS workload, historical supplied benchmark:
- 7,488 strategy timestamps + 21 warmup, 2 symbols, 15,018 child events, 190,540 observed node invocations, 148.21% financial return.
- OFF 5.3048s; successful latest supplied baseline/actual ON 63.5459s, excluding ~43.14s initialization. 131 batches, all 15,018 acknowledged, no retries. Earlier original ON 54.35s; DB conditions vary, so reproduce baseline.
- 125,525,763 encoded row bytes (119.71 MiB); 88,962,591 observed node bytes (84.84 MiB; may count overwritten observations).
- Producer wait 43.3247s, history 56.3771s, drain 3.8872s, write attempts 61.6073s overlap producer; capture observation 3.6695s, row build 1.1702s, encoding 1.3342s. Do not add overlapping timing buckets.
- GetCDNSData 18,781,529 B, GetSNPSData 18,749,226 B, RollingWindow 15,717,175 B: 53,247,930 B (~50.78 MiB), ~59.9% observed node bytes. Repeated candles/windows are compressible candidates; not measured compression results.
- Sampled RSS ~520.63 MiB on successful ON. Current checked-in Docker limit 512M and 0.5 CPU; validate actual environment and worker headroom.
- Latest read-only table snapshot supplied in review: workflow_runs total allocated 358,285,312 bytes (~341.69 MiB), TOAST 256,417,792 (~244.54 MiB), heap 75,374,592 (~71.88 MiB), main indexes 26,443,776 (~25.22 MiB), estimated live rows 90,642. Whole table across runs, not benchmark-specific disk bytes; no automatic shrink when new architecture ships.

Do not change financial algorithms, order/fill/trade persistence, risk controls, portfolio, warmup behavior, indicators, node execution order, existing live/manual history, or node output contract. Existing reporting and OMS data are not debug history and must remain independently durable. FULL retains exact original public snapshots, including repeated nested fields, timing, errors/outcomes, warmup scope and deterministic IDs; no lossy compression, omitted node fields, replay approximation or per-node behavior changes.

## 3. Capacity model and product limits

Use exact units: 1 MiB = 1,048,576 bytes, 1 GB = 10^9 bytes, TB = 10^12 bytes. Model raw bytes R, users U, runs per user/day D, fraction FULL F, retention days T, measured raw/compressed ratio C. Daily raw FULL bytes = U*D*F*R; steady state retained FULL payload = U*D*F*T*R/C. Add reduced-mode payload, index, metadata, financial reports, versioned graph, temporary copies, orphan backlog, request/egress/compute costs. No assumed compression ratio is a guarantee.

Reference R=125,525,763 B, U=1000, F=1, T=30, C=5:
| Runs/user/day | Runs retained | Raw generation/day | Compressed retained |
|---|---:|---:|---:|
| 1 | 30,000 | 125.53 GB | 0.753 TB |
| 3 | 90,000 | 376.58 GB | 2.259 TB |
| 5 | 150,000 | 627.63 GB | 3.766 TB |
| 10 | 300,000 | 1.255 TB | 7.532 TB |
| 20 | 600,000 | 2.511 TB | 15.063 TB |

At five runs/day: 2,252,700,000 logical child events/month; 59 blocks per reference run if 256 events/block and no tighter byte limit -> 8.85M individual objects/month. At 1–3 packed payload objects/run -> 150–450k payload objects/month, plus bounded index/sidecars as actually measured. At 5x, 7 days and 25% FULL -> ~219.67 GB retained FULL payload (other modes excluded). All FULL and no expiration -> ~45.82 TB/year. Object count reduction is not compression improvement.

Reference average 8.16 KiB/event, ~2.03 MiB raw for 256 full-size average events, ~0.41 MiB compressed at 5x. A 1-minute, 5-year, 2-symbol US-equity regular-session illustration (390*252*5*2) yields ~982,800 events, ~8.21 GB raw and ~1.64 GB at 5x assuming same event size; actual data, calendar, warm-up, universe and payload sizes vary. Do not assume 120 MiB maximum. Model 100k and 1M+ events, uneven arrivals, parameter optimization, large universes and high percentile payloads.

If local raw spooling, at five runs/day and 100% FULL, average 7.26 MB/s incoming; 1h outage ~26.15 GB, 6h ~156.91 GB, 24h ~627.63 GB fleet-wide with no successful archival. Sizing is per worker and peak arrival, not just average; also include existing backlog, in-flight/temporary copies, filesystem overhead and safety reserve. Sustained upload throughput must exceed peak accepted workload over recovery interval. Forecast request counts, archive size and storage cost using current provider tariff in deployment review; no tariff assumptions baked into code.

## 4. Target architecture and shared contracts

### Visual architecture

The diagram below reproduces the architecture from the supplied screenshot, with the HistoryReadService and UI completed from the plan. Candidate A and Candidate B are alternatives to benchmark, not two required production pipelines.

```mermaid
flowchart TD
    FE["Coreza Frontend"] --> API["Coreza API<br/>Authentication · Admission · User quotas"]
    API --> LIVE["Live Trading Service<br/>Orders, fills, OMS and broker connections<br/>Isolated from backtest workload"]
    API --> Q["BullMQ<br/>Backtest scheduling"]
    Q --> POOL["Backtest Worker Pool<br/>W1 · W2 · W3"]
    POOL --> CAP["Shared History Capture &amp; Sink<br/>Preserve complete original node outputs"]
    CAP --> A["Candidate A<br/>Direct compressed archive upload"]
    CAP --> B["Candidate B<br/>Durable journal + independent uploader"]
    A --> DEC{"Select based on benchmarks"}
    B --> DEC
    DEC --> FORMAT["Shared Archive Format<br/>Independent GZIP or Zstandard blocks"]
    FORMAT --> OBJ["Object Storage<br/>Compressed child-run payloads"]
    FORMAT --> SQL["PostgreSQL<br/>Parent runs and compact archive metadata"]
    OBJ --> READ["HistoryReadService<br/>Indexed range retrieval · Authorization · Bounded cache"]
    SQL --> READ
    READ --> UI["Existing Execution History UI"]

    classDef neutral fill:#29313a,stroke:#64748b,color:#fff;
    classDef isolated fill:#133b30,stroke:#39866b,color:#fff;
    classDef choice fill:#263650,stroke:#647fa8,color:#fff;
    class FE,API,POOL,CAP,FORMAT,READ,UI neutral;
    class LIVE isolated;
    class A,B,DEC choice;
```

The visual flow is conceptual: both candidate transports use the common block/archive format; encoding happens before remote payload upload, and PostgreSQL publication is fenced and conditional on verified object durability. The live trading branch does not pass through the backtest history sink.


```text
React frontend -> API / authorization / admission -> BullMQ backtest queue (future)
                                         |                     |
                                  financial reporting       backtest workers
                                  + ownership fencing       VM / dynamic engine
                                                                |
                                                    immutable HistoryCapture
                                                                |
                                                  shared HistorySink contract
                                                      /                    \
                                      A bounded block encoder          B durable local spool
                                      + direct remote upload           + independent uploader
                                                      \                    /
                                       shared ArchiveBuilder / ArchiveStorage
                                                        |
                                         private immutable archive objects
                                       + compact fenced SQL archive directory
                                                        |
                                         authorized HistoryReadService / UI

Live trading, OMS, broker connections and fills remain isolated from history load.
```

Initially instrument existing direct backtest path rather than redesign scheduling in first PR. Decide future worker split before production capacity rollout. Common abstractions (names illustrative):
- HistorySink: ordered append/admit immutable logical row; seal local/remote boundary; close/cancel; return typed capture/archive result with counts, failure, ownership scope and metrics. DB sink implements legacy behavior, direct sink waits remote durability, journal sink waits local durability. Async append is not durable acknowledgement by itself.
- HistoryBlockEncoder/Decoder, ArchiveBuilder/Reader: same lossless versioned format for both A/B. Worker thread or bounded asynchronous compression only when measured beneficial. Serialization performed once where safe, preserve deep-output fallback and immutable snapshot semantics.
- HistoryArchiveStorage: begin/write/complete or upload bounded archive; stat/verify; readExactRange with cancellation, max bytes and strict status/length; delete; abort multipart; capability probe. Return immutable provider/key/version/checksums/size, not public URLs. Supabase first adapter; no new provider unless cost/reliability need proven.
- HistoryMetadataRepository: immutable run mode/generation, fenced publication, coverage verification, status/counters, retention/clear, quota reservations and deletion queue.
- HistoryReadService: run and generation authorization, paginated summaries, direct event locator, bounded decoder/cache.
- HistoryPolicy, HistoryQuotaService, HistoryMetrics: independent user policy, resource admission and monitoring.

Suggested location `coreza-backend/src/backtest/session/history/` for capture/sink/format; archive transport, worker, API, repositories placed according to existing conventions. Follow existing Node/TypeScript/Redis/Supabase/React stack. Do not expose storage credentials to browser.

## 5. Archive format — separate write batches, compression blocks, remote objects

Three independent tuning units (experimental defaults, not product limits):
| Unit | Starting candidate | Purpose |
|---|---|---|
| Local append/producer batch | 128–256 events or 1–2 MiB raw, age 250–500ms | Efficient admission/I/O |
| Independently decodable block | 128–512 events or 1–4 MiB raw | Bounded random access |
| Remote immutable archive | target 8–32 MiB compressed, configurable hard raw/encoded cap and max age | Reduce object count and request overhead |

Flush on count, bytes, age, end, cancellation; oversized supported row (existing 8 MiB envelope bound) dedicated block, validate exact limits/codec expansion; explicit capture error if unsupported, never truncate. Archive must also bound raw bytes, block count, index size and elapsed time: very compressible data must not create unlimited raw content in one object. Small runs may produce a single smaller object. Stream multipart/resumable upload where needed with bounded part buffers/concurrency; no requirement to hold a 32 MiB object or all compressed blocks in memory. Provider part limits, completion/abort semantics and checksum behavior verified before adoption; otherwise cap object size or use a tested bounded staging path. Never mix tenants/runs/generations in a physical archive; deletion/ACL/retention remain run scoped.

Format design decision record required: compare independent gzip members + indexed offsets, independent zstd frames / compatible seekable zstd, and simple block objects as baseline. Prefer standard formats and a small versioned manifest over inventing complex container semantics. Never one monolithic compressed stream that requires full download. A packed file can contain versioned header, independent blocks and bounded footer/index (or separately stored bounded index object if simpler). Final archive index can store per-event compact summaries in binary/JSON compressed form. Archive checksum plus block checksums; index independently authenticated by manifest hash, bounded decode. Header/footer version and byte order explicit; codec IDs include version/options, raw fallback on expansion, backwards-read support for shipped versions. No cross-run dictionary or shared mutable references. Verify compressed/stored and raw content digests separately. Reject invalid offsets, overlaps, out-of-bounds ranges, integer overflow, malicious expansion, duplicate keys/IDs and unsupported versions. Range request must receive expected 206/Content-Range and length; safe bounded fallback only where supported and within caps, no accidental full-object download.

Logical record: original BarRow fields incl id UUIDv5(parent, backtest-bar:sequence), workflow_id, initiated_by, scope_snapshot, status, timestamps, error and result (success, resultFinalized, nodeResults, executionOrder, nodeOutcomes, timing). Preserve semantic JSON equality incl arrays, number types, nulls, special keys and nesting; round-trip exact serialized fixture bytes where contract requires. Record source is original immutable capture, not a DB query or re-execution. Maintain one row for each existing eligible symbol event in FULL, including existing warmup scope but not inventing separate consolidator callbacks. Bound nesting/key/record limits consistent with public contract.

## 6. Phase 0/1 — benchmark harness and common codec first

No #1024 merge. Add an isolated harness around actual HistorySink and shared block encoder. Use current capture path (in-memory source plus bounded fixture/stream or harness using actual strategy executions), not a synthetic compressibility claim. Run same SNPS/CDNS test graph/date/data/mode and financial config; capture every event via real sink. For codec-only comparisons, generate/read private sanitized benchmark fixture with the actual sink/test harness, or feed immutable block stream through candidate codecs sequentially. Avoid entire fixture in memory; no additional full DB history write required solely to generate input. Keep benchmark fixtures ignored by Git; no user strategy data in public fixtures. Synthetic tests complement, not replace actual payload.

Codec matrix:
- raw JSON/NDJSON reference; independent gzip levels 1/3/6; independent zstd levels 1/3/6 if supported by pinned Node runtime/library; inspect actual Node version, native module/platform support and deployment cost, do not assume zstd available. If unavailable, record blocker and use gzip as candidate.
- optional #1023 whole-result dictionary + gzip only if measured benefit; further nested interning/MessagePack evaluated only after standard compression data. Compression must be lossless on exact public snapshot; no custom decoder before justified.
- block sizes 1/2/4 MiB and 128/256/512 events, archive sizes 8/16/32 MiB compressed, hard memory caps and age; use a sensible fractional matrix first, then shortlist.
- measure encoded raw bytes, compressed bytes, compression ratio, per-node logical bytes, encode/decode CPU and elapsed, memory RSS/heap/native buffers, throughput, event loop lag, random detail reads and page decode cost. Measure raw per-block vs packed object overhead, index bytes, physical/allocated storage and transfer bytes; separate frame count, object count, API calls and retries. No conflation of observed node bytes vs actual persisted data.
- Verify all 15,018 rows, contiguous source sequence and deterministic IDs, every node output/outcome/order/timing/error. Include failed/cancelled histories, warmup, long strings, Unicode, huge rows, mutable snapshots, deep JSON, reserved-looking keys and malformed data.
- Phase 1 go/no-go: exact losslessness, bounded memory, compatible runtime and reasonable encode/read latency; provisional >=60% payload reduction (2.5x) on reference; investigate >=80% (5x) not a guarantee or hard correctness gate. If standard compression not enough, inspect actual per-node duplication and benchmark structural dedup as optional format. Do not redesign all node executors to reduce logging size.

## 7. Phase 2 — fair comparison of persistence transports

Both use the same encoder, archived bytes/format, run context, compact publication contract or equivalent isolated staging benchmark, and read path. Benchmark with production-like object storage in an isolated private bucket, not production history or public uploads. Clean test artifacts through approved scoped cleanup. At this stage no production sink switch. Include remote metadata commit time in A's end-to-end measurements and local seal + critical parent/report commit in B; also measure B until full remote availability. If using benchmark stubs, label separately and rerun with real commits before selection. Include worker compression CPU, throttling, upload part count and network conditions; measure OFF and current DB baseline.

### A. Bounded direct upload (preferred simpler candidate if passes)

Producer -> bounded serialized blocks -> bounded compression -> archive upload worker -> verified immutable object -> fenced metadata publication. Local buffering only transient; may use ephemeral staging only as temporary, not claimed durable. Apply backpressure with explicit timeout/quotas. Upload and execution overlap. On close, wait for all required archive objects and manifest/index acknowledgement; only then mark FULL history complete. Do not label queued bytes or uploaded but unpublished objects durable visible history. On crash before acknowledgement, explicitly incomplete/failed capture; preserve already published verified ranges. No silent loss or pretend restart recovery of missing in-memory data. Financial status governed by critical persistence and independent capture error policy in Phase 3. Retry same identity/bytes while available, reconcile ambiguous response; if bytes lost, report incomplete, not regenerate outputs. Abort uncommitted multipart uploads and safely clean orphan objects. No persistent volume required; supports horizontally scalable worker instances subject to actual compute limits.

### B. Durable local journal + independent uploader (if A misses performance or outage tolerance)

Producer -> bounded append-only journal -> synced sealed segments + durable local manifest -> local capture acknowledgement -> report + parent terminalization -> independent compression/packing/uploader -> verified remote publish -> local deletion. Full spec in prior durable journal plan §5–8: exclusive run/generation/segment names, private mount, strict contiguous IDs, length/checksum, bounded batches, partial write handling, fsync and directory sync, atomic seal/rename/manifest, startup scan of sealed and torn records, no restart replay, idempotent close, bounded shutdown, reserve per-run and global actual disk incl temporary compression copies. Keep raw accepted-but-unsynced, local durable, remotely durable counters distinct. Store only verified data before claiming local_complete. If worker dies, recover only verified durable prefix; if volume destroyed, report loss unless replicated or remote archive already complete. Same-host uploader or verified shared volume, never arbitrary BullMQ worker receiving local path. Notifications contain IDs, not payload; scanner recovers missed jobs. Never delete before both object and manifest ack. Full history available only after coverage verification. Local storage bounded by quota/outage, not infinite. Reject new admissions or fail explicit capture under prolonged outage; no switch to DB mid-run.

### Selection scorecard and gates

| Dimension | Acceptance |
|---|---|
| Exactness | ALL events and financial parity, zero silent loss/duplicates |
| Completion speed | >=25% median improvement vs reproduced current DB writer; aim <=15s after initialization for reference (8–15s hypothesis, not promise) |
| OFF regression | investigate >5%; preserve OFF path |
| Memory | within actual worker limit with measured headroom, concurrency and native buffers; no OOM |
| Read behavior | page/detail bounded to relevant indexes/blocks, measured p50/p95 cold and warm |
| Failure semantics | explicit incomplete/failed if data unavailable; correct retries, lease loss, cancellation, cleanup |
| Deployment | A works without persistent disk; B needs durable volume and spool ownership verified |
| Durability | A remote before complete; B local before execution complete, remote independently; document host-loss tradeoff |
| Operational cost | measured objects, index, requests, egress, CPU, disk capacity and retention, including backlog |

Repeat >=5 controlled runs with actual region/CPU/RAM, same data, revision, graph, warmup, costs and mode. Compare normal, constrained bandwidth, latency, concurrent runs, injected timeouts/storage failure, 100k+ and 1M event cases. Record execution-only, local close, financial+parent commit, remote full availability, queue and end-to-end total. No hiding compression or upload work outside reported measurements. Prefer A only if it satisfies required SLOs and durability; if both pass prefer lower operational complexity and total cost. If neither passes, identify bottleneck, revisit block/encoder/storage/worker sizing, then consider more infrastructure only with evidence. Commit benchmark results and explicit architecture decision before production integration.

## 8. Phase 3 — metadata, lifecycle, fencing and ownership

Candidate schema, to be implemented as reviewed migration after format/transport selection:
- workflow_runs: existing parent, terminal execution status, graph/version, report link and existing result. No full journal/archived child payload JSONB inserts. Legacy row-based runs retained until approved expiry/clear.
- backtest_history_runs: parent PK/FK, owner/workflow binding, mode and immutable format/sink per run, generation, capture_state, archive_state, expected/produced/durable/acknowledged counts, final sequence, raw/stored bytes, expiry/pin, error codes, timestamps. Keep operational counters at bounded cadence, not per event. Optional spool ID for B.
- backtest_history_archives: deterministic archive ID, parent+generation, first/last source seq, count, time range, bounded symbol summary (or membership filter), status summary, codec version, immutable provider/key, byte lengths, checksums, index locator/hash, published_at. Unique scoped IDs and nonoverlap/range integrity. One record per archive, not per child or compression block by default. For reduced modes gaps intentional, store selection policy and explicit source-sequence ranges; do not mislabel incomplete.
- Archive-side index: per-block first/last seq, min/max time, offsets, lengths, counts, hashes, compact event summaries/lookup. Use actual archive byte offsets and bounded index size. Optional separate sidecar index counted in object-cost model. No default SQL event rows. If cross-run analytics needed, separate derived analytics tier justified by evidence, not mandatory debug payload indexing.
- Quota/cleanup tables or transactional counters/reservations, tombstone generations and durable deletion tasks. Partition/index archive metadata only when measured; target bounded indexed queries by owner/parent/generation/range/expiry. No indexing full arbitrary node outputs.

Owner/generation initialization transactional with `open_direct_backtest`. Propagate frozen capture mode/transport/run/generation through WorkflowLifecycleService -> BacktestLifecycleAdapter -> jobQueueManager -> BacktestExecutor -> BacktestSessionManager -> BacktestSession -> BacktestBarHistory. Preserve existing direct lease token and heartbeat, remote cancellation polling, owner-fenced report/terminal commit, and shutdown. Keep legacy DB child guards unchanged. A uses explicit archive publish authorization, not direct SQL inserts or weakening terminal child trigger. B separate archive claim/lease independent of terminal execution lease, bound to owner/workflow/run/generation and spool ownership. Final capture seal registered transactionally with parent terminalization or equivalent reconciled atomic contract; reconcile lost response by identity/DB outcome, do not assert success from local seal. Do not hold SQL lock during object upload. For both candidates, generation/owner/claim checks on final manifest commit; archive may publish after terminal execution only under allowed history-specific state, not obsolete execution token. Strict idempotency on ID, hash, range and count. Reject mismatched retry, stale generation, missing parent, wrong tenant or overlap. Coverage verifies final expected rows from source event count independently of produced counters; full available only when every eligible sequence is represented once. Audit all state transitions.

Two independent dimensions:
- execution queued/running/cancelling/success/failed/cancelled (existing authoritative parent/financial status). Critical financial report and terminal ownership commit must succeed; no silent financial success when execution failed.
- capture disabled/capturing/local_complete/complete/incomplete/failed and archive pending/uploading/available/failed/clearing/cleared/expired (final labels to align existing UI). A's complete boundary remote, B's local_complete explicitly not remote available. Status/counters can reflect partial archive availability. No FULL success if capture gaps. Initial fail-closed until status UI supports reporting separately; later financial success can coexist with failed/incomplete debug history only with explicit prominent warning and agreed product semantics. Cancellation after complete seal does not imply financial success; valid partial/complete history may remain for debug if policy permits. No automatic strategy replay from a crashed history job.

## 9. Phase 4 — archive storage and transport integrity

Private bucket, least-privilege backend storage credentials, owner/run/generation scoped immutable keys generated internally. Validate provider features using isolated test objects, no user-controlled paths, no public bucket. Authenticated history read API checks user ownership/generation on every request, including cache hits and after I/O; service role never shipped to frontend. Encrypt in transit/at rest per provider and volume configuration; sensitive node payload must not appear in logs, public links or fixtures. Preserve existing public result sanitization; define privacy review for arbitrary node outputs.

Protocol: reserve quota -> construct deterministic identity and bounded bytes -> upload/verify raw+stored digests -> fenced SQL publication -> confirmed remote ack -> release pending reservation/for B delete local acknowledged bytes. Same identity and exact content on retry; ambiguous create/complete, check actual object version/length/hash or download bounded verify; ETag not assumed content hash, especially multipart. If API lacks immutable conditional creation, design unique attempt staging keys + fenced canonical manifest publication with orphan cleanup; no overwriting published object. Separate content and index digests; no publishing index that points to missing object. Exponential jitter retry, bounded deadlines/concurrency, provider-specific permanent/transient classification and circuit breaker. Multipart sessions recorded/aborted or provider lifecycle verified. Avoid retry storms and competition with broker/OMS/lease/report writes. Cleanup must handle upload success + SQL failure and lost ack; durable deletion tasks, grace periods and active claims; no destructive sweep based solely on age or listing. Verify no referenced object deletion.

## 10. Phase 5 — random access read API and frontend

Review `src/hooks/useExecutionHistory.ts` (page size 20, summary queries, selected full row, graph/version, filters, clear and refresh). Introduce backend abstraction for archived run list, paged child summaries and selected detail, preserving frontend logical ExecutionRun shape. Example endpoints (names not final): GET /workflows/:workflowId/runs/:runId/history, GET .../events?cursor&symbol&status&from&to&sort, GET .../events/:sequence with expected eventId. UUIDv5 is not reversible: new list responses include source sequence and event UUID; use run+sequence locator with UUID verification. Preserve existing ID-only links via archive-side mapping/search if required; do NOT add per-event SQL solely for UUID lookup by default. Explicitly test deep links and decide migration of UI routing.

Read path: authorize -> query archive directory by run/generation and coarse ranges -> fetch bounded archive-side index -> stable cursor and exact summary filter -> select block offset -> byte-range get -> verify exact bytes, checksum and limits -> decompress only block -> locate exact event -> reconstruct original result and graph version. Range GET exact length and status check; no accidental multi-GB full download. Summary filters should not require decompression of every payload. If archive ranges overlap in time across symbols, stable order timestamp + sequence (or exact existing time/id order), implement bounded cross-archive merge and cursor semantics; benchmark real filters including sparse hits, reverse ordering, warmup exclusion, cancellation/failure. Define explicit scan/response budget and continuation for sparse filters; no inaccurate pagination. Preserve node outputs, timings, errors, selection, graph/version, and clear behavior. Legacy DB/normal live/manual history stays on existing reader. Run format/reader selected from immutable metadata, not current environment flag.

Cache bounded by bytes/entries/tenant, per-request decompression caps, concurrency, cancellation and dedup in-flight. Never cache complete large runs. Recheck generation/owner before responding; invalidate on clear/expiry, stale cursor explicit. Avoid frontend Realtime event per child; progress via throttled counters/polling or existing WS, coalesce updates. UI shows financial outcome separately from history capture/availability; counters and pending/partial/failed/expired states. No fabricated complete history or blank success for corrupt/missing data. Optional local read B only after secure host affinity and semantics proven, initially read remote published ranges only. Proposed read SLOs to benchmark and approve: page 20 p95 <=1s and selected detail p95 <=1s in region for typical archive, cold/warm separately; enforce size and scan limits, measure slower worst cases rather than promise.

## 11. Phase 6 — retention, history modes, quotas and cost controls

This is required BEFORE large-scale rollout, not optional cleanup afterward. Proposed policy for product approval; no automatic change to current history toggle, historical data or customer entitlement in this plan.

| Mode | Capture behavior |
|---|---|
| OFF | Existing financial/report data only, no debug child capture |
| ERROR | Explicitly selected failed execution event and bounded diagnostic context; define cancellation handling |
| TRADE | Explicitly selected events causing orders/fills/trades and bounded before/after context; define trigger and how associated order events are linked |
| FULL | All existing eligible logical events with complete original node data |
| Pin | Retention attribute of saved history, not a capture mode; cannot reconstruct omitted events |

Reduced modes require separate design/tests: if selecting after event, may still need capture of that event and bounded ring buffer for context; never promise near-OFF performance without measurement. Distinguish source sequence, selected count and intentional gaps. No retroactive downgrade of FULL or automatic replay to fill missing data. Existing history enabled maps to FULL unless user explicitly changes. Existing reports/trades/OMS retention is separate. Proposed default FULL retention 7–30 days, pins extended within quota, visible expiry and usage, clear/delete by user. Decide exact days, quotas and entitlements with product owner before rollout; include grandfathering notice/retention for existing data. Do not call deleting DB rows physical reclaim; VACUUM normally makes space reusable, not guaranteed immediate disk shrink; operational reclamation separately planned.

Enforce layered quotas: per user stored bytes + reserved pending bytes, per-run captured raw/encoded limits, per-user/fleet active runs, per-worker memory/CPU/disk admission, upload/read rates, pinned bytes, retention days, total queue depth. Estimate capacity from bar frequency, symbols/universe and prior observed bytes, reserve conservative amount, reconcile actual incrementally, transactional counters/reservation leases/expiry/recovery. No concurrent double-spending. Full history requested beyond limit: reject upfront with clear explanation or explicit stop/incomplete state at hard cap; never silently downgrade or truncate and mark complete. Financial-only runs may continue if approved policy and separate resources permit. Fair scheduling and per-tenant limits prevent monopolization; global resource caps enforce hard bound. Usage UI shows retained/estimated/pending bytes, expiry, and available capacity.

Clear/expiry workflow: transaction marks generation tombstone, blocks reads/publication, releases logical visibility, enqueues deletion of all referenced and known staged objects and local spool segments, retry until verified physical deletion; quota accounting distinguishes visible vs occupied/pending delete. Late upload cannot publish to tombstoned generation; orphan sweeper handles staged bytes after safe grace. Per-run archive packing enables deletion without rewriting other tenants/runs. Pin/unpin/clear races serialized; user/workflow deletion, account erasure, existing history clear and version references handled. Automatic bucket TTL is only safety net with compatible lifecycle rules; not sole source of truth or deletion before metadata invalidation. Legacy row pruning distinct; do not alter live audit retention. Monitor age, deletion failures, storage drift, estimated cost and backlog.

## 12. Phase 7 — horizontally scalable backtest workers

Repository configuration observed: render.yaml free main backend without disk; Docker Compose backend mounts logs but no dedicated spool volume, 512M/0.5 CPU, Dockerfile production NODE_ENV. Actual host/plan still needs verification. Render disk-backed services single instance; do not attach disk to horizontally scalable API. Candidate A stateless worker processes with bounded RAM/temporary staging; B individually provisioned worker with stable spool identity/persistent volume and co-located uploader, or tested shared replicated volume. If host destruction must not lose acknowledged history, use replicated volume with documented guarantee or require remote durability before completion. No infrastructure purchase in this plan.

Separate API/control plane, existing live trading/market-stream/OMS and dedicated backtest worker pool using BullMQ. Start with one dedicated worker; scale by actual queue wait, CPU/RAM, event throughput, storage bandwidth and tenant fairness. Preserve market data routing, run context, execution graph/version, simulation isolation and critical report semantics. Activation changes from synchronous direct execution to queued/worker claim only after dedicated lifecycle design: transactional parent creation + durable enqueue/outbox/reconciliation; job identity = run ID/generation, idempotent claim/lease, heartbeat, duplicate delivery fencing, activation release, queued/running cancellation, shutdown/drain, progress WS/poll, retry policy. Queue at-least-once does not mean rerun strategy after uncertain financial/report side effects; fail/reconcile explicitly, no automatic execution replay without separate proven protocol. Never queue local payloads or secrets; distribute only IDs and immutable config references, verify ownership. B worker affinity for spool scan/archival recovery, no arbitrary worker path. Resource isolation test under concurrent live signals/fills and high history compression; history priority lower, limit zlib thread pool/worker thread count, separate queues or limits, monitor Redis/DB connections and CPU. If 512M insufficient, choose appropriately sized workers after measurement.

## 13. Phase 8 — fault matrix, metrics, rollout and gates

Unit tests: serialization/format round-trip, deterministic IDs, UTF-8/JSON bounds, offset/index/checksum validation, schema version/raw fallback, streaming block/packing close, quota and cancellation, retry and ambiguous commit, path/key security.
Integration: real private bucket range/conditional or staging/multipart capabilities, exact detail and page/filter parity, metadata/RLS/tenant isolation, no unauthorized object links, old DB reader, lifecycle cancellation/lease recovery, transactional quota, clear/pin/expiry races and cleanup. Use Supabase migration tooling and review RLS/grants/lock order. Production change only after local/test migrations verified.
Fault injection: crash during encoding/upload/commit, multipart abandon, storage/DB/Redis outage, network timeout after commit, retry duplicate, checksum corrupt/missing index/object, worker replacement, B torn append/fsync failure/rename/manifest/volume loss/full disk, crash after ack before unlink, stale owner/claim/clear, shutdown deadline, sparse filtering and decompression bomb. Assert no duplicate visible events, no resurrected cleared data, no silent incomplete FULL, no cross-tenant access. Verify financial orders/fills/trades/cash/positions/equity/drawdown/metrics parity, not only return.
Load: OFF/current DB/A/B, compiled & engine, reference/100k/1M+ events, long windows/loops/large generic outputs, mixed FULL/OFF/reduced modes, multiple workers, burst and sustained tenant traffic, 30-day object/index/quota simulation, outages/recovery and reads/cleanup. Do not generate billions of rows on production for testing; scaled test and capacity extrapolation clearly labeled. Benchmark actual resource limits, warm/cold, >=5 repeats median/p95, sufficient load trials for tail SLO. Report actual compression ratio and bytes, allocated DB/TOAST/index/object/local usage and cost estimates, request/operation counts and error rates. Separate initialization/strategy/capture/encode/admission/upload/manifest/terminal/read timing (overlap accounted), raw/stored/temporary bytes, object/block counts, memory/CPU/event loop lag, disk fsync and backlog, queue fairness, age of oldest unarchived, per-user usage, checksum/sequence mismatch, delete/orphan failures. No payload/secrets in metrics, bound label cardinality. Alerts: quota high water, stalled archive, history incomplete, live latency and lease health.
Rollout: default existing DB writer; experiment feature flags for codec/transport; then per-run immutable BACKTEST_HISTORY_SINK=database|direct_archive|journal_archive (names proposed), only selected transport enabled in canary. Validate startup capability/config; reject unsupported mode, no silent mid-run fallback. Pin codec/dependency versions. Canary internal trusted workflows, then limited users; validate expiry/quotas and worker isolation before scaling. Rollback switches new runs only, keeps versioned readers, pending archive workers and deletion/recovery until settled; never abandon existing archives. Existing row-based data cleanup only by explicit approved policy. No production deployment until gate report and owner approval.

## 14. PR delivery order (do not implement all in one PR)

| PR | Deliverable | Acceptance / dependency |
|---|---|---|
| 1 | Common HistorySink + actual capture benchmark + independent gzip/zstd block experiments | Exact fixture, measured size/CPU/read/memory, OFF parity; no #1024, no schema switch |
| 2 | Packed archive format, bounded builder and private storage adapter proof | Range reads, verified hashes, bounded multipart/staging, index metrics |
| 3 | A direct upload proof, B real fsync journal proof where deployment feasible | Same bytes/fixture, controlled end-to-end A/B benchmark, select transport in decision record |
| 4 | Production metadata, fencing, independent lifecycle and selected sink integration | Migrations reviewed, exact coverage, failure/cancellation/idempotency tests |
| 5 | Authorized read API and frontend adapter | Exact logical history, page/filter/detail parity, pending/partial status |
| 6 | Quotas, retention, pin/clear/expiry and orphan cleanup | Approved policies, race tests, cost/usage counters |
| 7 | Dedicated worker service and fair scheduler | No live/OMS contention, ownership/cancellation/recovery tests |
| 8 | End-to-end performance/load/fault/security report, canary/rollback | Measured gates and owner sign-off |

If A clearly passes and no outage/local completion requirement justifies B, stop after bounded B feasibility comparison and do not build B production components. Conversely if B selected, reuse prior detailed journal requirements. Retain shared archive format independent of transport. No external orchestration engine. Keep current DB history operational until replacement validated, rather than assuming better performance from architecture alone.

**Final engineering decision:** store complete logical child history in compact seekable archives; optimize compression and persistence separately; select simplest measured transport; limit lifetime and tenant usage; isolate backtest workers from financial execution. The reference compression ratio, performance, actual endpoint behavior, host resources and retention defaults are hypotheses or open decisions, not validated implementation results.
