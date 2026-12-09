# Native Windows durable history — W2–W5 implementation and acceptance plan

**Status:** implementation proposal; document only. **Target:** dev.
**Planning baseline:** `ba587640588c64d5737a5f871c14dec60fc4c01f`. **W1 dependency:** PR [#1026](https://github.com/Coreza-io/coreza/pull/1026), reviewed head `ab6ad7b3f3dae6e41f93897a1dfcf9059a7f8b8b`, open and unmerged at planning time. **Archive implementation:** merged #1025. Refresh branch state and use approved W1 implementation before coding W2–W5.

## 1. Objective, boundaries and decisions

Deliver actual `journal_archive` on a native Windows backend with durable local capture and independent remote compression/upload, rather than returning to database history. Reuse the Linux journal where supported, the direct archive option, immutable snapshots, existing V2 remote packs, tenant quotas, run/generation/lease fencing, financial reports and HistoryReadService/UI. Native Windows development must not require Docker or WSL after acceptance. Docker/WSL remain valid benchmark paths before acceptance.

This plan expands W2–W5 from [Windows journal support](backtest-history-windows-journal-support.md). Preserve its security/durability requirements and those in [PR #1025 hardening](backtest-history-archive-pr1025-completion-and-hardening.md) and [V2 archive architecture](backtest-history-scalable-archive-architecture.md). W1 is the configuration foundation, not a performance optimization. Do not implement two permanent native Windows backends without evidence. Evaluate SQLite WAL first as a potentially maintainable portable transaction mechanism and an NTFS native adapter as the alternative; W2 chooses one using measured evidence and supported failure guarantees. This ordering is a proposal, not a preselected dependency or approval to install a new package.

No changes to generic nodes, VM instructions, dynamic engine semantics, warm-up, simulated orders/fills, portfolio, financial analytics, live OMS or manual history. No #1024 merge, no remote per-event SQL index, no new paid service, no production DB mutation, no mandatory runtime upgrade. Keep database default until separately approved rollout. W2–W5 can enable a bounded native Windows development experiment; 1,000-user production rollout still requires original retention, quota, worker-isolation and conditional active-streaming gates. macOS native journal is out of scope; keep explicit unsupported handling.

## 2. Evidence and performance objective

Latest user-supplied native Windows direct_archive benchmark, ID `34eda278-204c-4a26-92e9-e8212271b164`, compiled, successful:
| Metric | Historical DB ON | Latest direct_archive |
|---|---:|---:|
| Execution runtime excluding initialization | 63,545.9 ms | 49,101.9 ms |
| Initialization | 43,140 ms | 41,557 ms |
| History time | 56,377.1 ms | 41,595.6 ms |
| Producer wait | 43,324.7 ms | 36,209.4 ms |
| Peak sampled RSS | 545,923,072 B | 426,008,576 B |
| Reference return | 148.21% | 148.21% |

OFF historical execution 5,304.8 ms. Direct run: 7,488 strategy timestamps, 21 warmup, 14,976 strategy and 42 warmup eligible events; expected/accepted/produced/remote published 15,018 each, missing/rejected/unconfirmed zero; 190,540 observed node invocations, 1,838 reported SimBroker trades. Exact financial parity requires independent comparison of actual reports and fills, not just rounded return/count. Direct encoded rows 125,545,921 B; raw archive incl framing 125,590,812 B; stored incl compressed index 12,161,867 B (index 532,337 B, already included); measured ratio ~10.33x / 90.32% reduction. Upload and full verification read each 12,161,867 B, 34 acknowledged batches/packs and 68 claim/publish RPC attempts, 0 retries/failures. Writer service 44,827.4 ms, archiveEncode 12,620.4 ms, observe 3,091.3 ms, rowEncoding 1,347.3 ms, finalDrain 1,968.1 ms. Timing intervals overlap; never sum them as exclusive CPU or network time.

Historical comparison: direct 22.73% faster than DB ON, still 84.7% runtime in history. Main target is local-seal + financial/parent completion speed; remote availability measured separately. Aspirational 8–15 s after initialization, >=25% median improvement over reproduced DB ON minimum; propose >=25% median improvement versus reproduced direct_archive as W2 materiality threshold for extra journal complexity (owner approves this additional gate). On the historical direct run that would be <=36.83 s, not the aspirational 15 s. No guaranteed speedup. Reproduce all baselines; exact hardware/region/revision/data/CPU/RAM matters. Do not call journal complete before both durable local seal and required financial/report ownership commit.

Separate independent improvement: current DirectHistoryArchive.ts timer seals block AND submits pack every 1s; submitPack awaits previous publication. 34 packs for ~12.16 MB stored; potential pack-age separation and larger packs could reduce RPC/POST/GET count. Current caps 512 events/4 MiB ordinary block, 8 blocks/32 MiB raw pack, 16 MiB stored total; theoretical >=4 packs by raw limit, actual likely more. Do not mix this optimization into Windows backend benchmark or assume 4 packs. If approved, benchmark optimized direct separately, preserving ordered coverage, exact verification and bounded memory, and compare selected journal against best valid direct. Existing 10.33x compression is sufficient to prioritize capture latency; zstd/custom dedup not prerequisite.

## 3. Target design and shared contracts

```mermaid
flowchart TD
    B[Existing compiled VM or dynamic engine] --> H[Immutable HistoryCapture]
    H --> S[HistorySinkFactory]
    S --> D[Existing direct archive]
    S --> J[Journal sink]
    J --> L[Linux file spool]
    J --> W[Selected Windows NTFS or SQLite spool]
    L --> C[Durable local seal]
    W --> C
    C --> F[Financial report and fenced parent completion]
    C --> A[Same-host independent archive worker]
    A --> P[Existing V2 pack builder]
    D --> P
    P --> O[Private Supabase Storage]
    O --> V[Verify bytes and fenced metadata publication]
    V --> R[Existing history read API and UI]
    V --> K[Verified acknowledgement and local reclamation]
```

Use a coarser spool contract rather than forcing SQLite into filesystem operations. The contract is illustrative, adapt actual types and preserve getters, cancellation and lazy immutable capture. Filesystem details may be delegated further to a JournalPlatformAdapter for the NTFS candidate.

```ts
interface LocalHistorySpool {
  readonly spoolId: string;
  readonly backend: "linux_file" | "windows_file" | "sqlite_wal";
  readonly corruption: HistoryAdmissionError | undefined;
  checkAdmissionSpace(): Promise<void>;
  reserveJournal(binding: RunBinding): JournalActivation;
  inactiveRuns(onCleanupFailure: (runId: string) => void): AsyncGenerator<string>;
  inspectRun(runId: string): Promise<LocalRunInspection>;
  recoverInactiveRun(runId: string): Promise<RecoveredJournal>;
  readSealedBlock(runId: string, index: number, signal: AbortSignal): Promise<Buffer>;
  sealedBlockBytes(runId: string, index: number): Promise<number>;
  acknowledge(runId: string, proof: ReclaimAuthorization): Promise<void>;
  isRemovalComplete(runId: string): Promise<boolean>;
  close(): Promise<void>;
}
```

Inspection returns explicit absent/incomplete/verified seal, binding and counts; errors are not converted to absent. Backend owns all path/DB security and reclamation, worker uses descriptors not filenames. ReclaimAuthorization distinguishes authoritative verified archived state from explicit fenced clear/expiry; recheck generation and terminal conditions, never delete sole copy based on claimed upload or filename. Define acknowledgement idempotence and verification of already removed state. Preserve existing `HistorySink.encodeRow/enqueue/close`, `HistorySinkFactory`, JournalActivation.binding/sourceEvents/seal/close/createSink and existing run/generation identities. Shared writer/worker accept same immutable row bytes and seal metadata. Freeze backend per spool with stable UUID + format version; never silently open existing file spool as SQLite or share one root across incompatible backends. Existing legacy file readers remain until explicit retirement; do not require converting their contents.

Suggested source changes (names indicative):
| File/area | Change |
|---|---|
| history/HistoryArchiveConfig.ts | Capability-aware native backend selection, explicit fallback and resolved mode |
| history/HistoryAdmissionError.ts | Typed unsupported backend/format/dependency/capacity failures |
| history/LocalHistorySpool.ts (new) | Shared spool interface and portable inspection/ack types |
| history/DurableHistoryJournal.ts | Existing Linux implementation adapted to interface; preserve lock, sync and file protocol |
| history/JournalFormat.ts | Separate pure row/footer/frame validation from Linux file IO |
| history/JournalRecovery.ts | Keep Linux recovery; share logical metadata/validation with chosen native backend |
| history/WindowsJournalPlatform.ts OR SQLiteHistorySpool.ts | Selected local backend, no dual permanent implementation |
| history/HistoryArchiveWorker.ts | Backend-agnostic inspect, recovery, read, deletion and missing-run checks |
| history/ArchivePack.ts, ArchivePublisher.ts, JournalStorage.ts | Reuse V2 encode, hash, storage and owner/generation publication; no unnecessary format change |
| BacktestSession.ts / BacktestBarHistory.ts | Existing source event count, capture boundary, actual backend/durability metrics |
| WorkflowLifecycleService.ts / WorkflowRunRepository.ts | Preserve admission, owner token, seal and parent outcome; verify no new run lifecycle regression |
| index.ts, .env.example, Docker config | Startup, health, shutdown, documented capabilities and platform packaging |
| scripts/, tests/ | Real capture fixture, portable proof, fault tests and benchmark report |

All references are to W1-reviewed source. Existing `HistoryJournalSpool.reserveJournal/checkAdmissionSpace/recoverInactiveRun/inactiveRuns/acknowledge/isRemovalComplete` provide starting point. Current archive worker directly joins spool.directory/runId and reads run.json, manifest.json, .sealed files, lstat sizes; replace those dependencies with contract in W4. Existing pack builder expects original validated journal segment bytes and footer; both native implementations must return identical logical block representation. Do not make reader decompress/reconstruct node results by executing strategy again.

## 4. W2 — technology selection and benchmark proof

### W2.1 Capture actual data, reproduce baselines

Use actual SNPS/CDNS workflow revision, same historical data, symbols/date/warmup/cost settings and compiled mode. Record dataset hash or immutable version, graph revision, Node/platform, disk type/filesystem, CPU/RAM, DB and storage region. The prior benchmark log alone is not a payload fixture. Generate bounded private fixture from actual HistorySink capture in isolated test run; use existing sealed Linux journal before uploader removal or test harness capturing immutable encoded frames; no #1024 dependency. Include expected count, original row digests, source manifest, read every decoded event, ignore fixture files in Git, no credentials/user data in public tests. Never turn off verification in production to collect fixture.

Run OFF, database, direct and existing Linux journal, at least five comparable runs each. Linux reference via Docker named volume/WSL native Linux FS, not Windows-mounted /mnt/c, unsupported overlay/network filesystem. Separate native Windows comparisons from virtualized Linux measurements. Measure after-init execution and separately queue, init, local durable seal, parent/report terminal commit, remote availability; sample p50/median, p95 with sample size caveat, actual memory/disk/CPU and network. Use actual same-host native proof for B/C. Benchmark raw local bytes with same logical record encoding, count/bytes/age policy, FULL sync requirement, and no compression or remote waits in local capture proof. Synthetic microbench complement actual fixture only.

### W2.2 Candidate C first proof — SQLite WAL

Evaluate a maintained, pinned Node-20-compatible binding with actual Windows x64 packaging and Linux build compatibility. Repository package engine currently >=18, Docker Node20: confirm actual supported minimum, native ABI and prebuilt availability before choosing. Do not assume node:sqlite built in on Node20, do not force runtime upgrade. Verify license, dependency integrity, install/build in clean non-admin Windows checkout; require explicit dependency approval for production. A small isolated proof may use test-only dependency in a separate experiment branch; no unapproved production dependency.

Store exact encoded frames/blocks in BLOB, single writer, bounded batches (initial 128–256 rows or 1–2 MiB, 250 ms max age; compare with existing 256/1 MiB/250ms). WAL, synchronous=FULL verified per connection, local disk only; no NORMAL/OFF shortcuts. Record transaction commit latency, WAL/database/SHM bytes, checkpoint behavior and private path ACL. Demonstrate two simultaneous owners cannot mutate same spool/run (lifetime lock or fully fenced transactional ownership with tested stale-worker prevention); SQLite serializes transactions but does not automatically give lifetime ownership. Demonstrate process kill after successful commit and before commit, restart, exact committed prefix; test busy/disk-full and recovery with bounded work. Native dependency must not initialize in OFF/direct/Linux file mode. If selecting SQLite, use worker thread for sync binding where measured; test IPC backpressure and shutdown. This is a proof not a production implementation.

### W2.3 Candidate B proof — NTFS durable file adapter

Use official Windows API references from parent plan. Demonstrate in-process OS lock via LockFileEx or reviewed equivalent, stable file handle/identity, no replacement or symlink/reparse traversal, lock release after forced process exit; regular file FlushFileBuffers or proven equivalent. Show documented/tested crash-consistent namespace/manifest commit protocol; no directory fsync no-op or ordinary rename assumption. Same-volume immutable seal, no cross-volume copy, bounded sharing violation retry. Test process death and distinguish OS/power-loss guarantee; no unsafe durability claims from kill test alone. Validate local fixed NTFS, private inheritable ACL, trusted owner/SID, secure path handling, volume/free space and allocated bytes. Evaluate native Node-API packaging, pinned dependency, x64 and actual required ARM64 support, no admin permission for normal operation. Prefer in-process native binding; helper requires parent-lifetime coupling and stale operation fencing. If native protocol cannot prove required durable boundary with acceptable complexity, reject B rather than weakening semantics.

### W2.4 Decision record and thresholds

Produce `docs/plans/backtest-history-windows-journal-w2-results.md` (proposed) with actual proof logs, raw fixture digest, benchmark tables, exactness, failure model, deployment/package risk, cost, test results and chosen backend. Candidate must pass ALL correctness/security/durability requirements before speed comparison. Compare local seal + complete run time against reproduced direct, not just write MB/s. Choose SQLite if it satisfies correctness and materially improves completion with lower maintenance risk; choose NTFS if durable file protocol and packaging are demonstrably robust and performance/maintenance tradeoff better. If neither passes, revise proof or keep direct/Linux development option and record blocker; no silent fallback and no claim Windows implemented. Native Windows requested here: deliver one viable backend if feasible even if target speed requires further tuning, with explicit performance limitation. Do not skip W2 or label both candidates implemented from sketches.

## 5. W3 — implement selected native backend

### W3.0 Common semantics

Use W1 configured/effective mode resolver, freeze mode and backend at startup/activation; `journal_archive` succeeds on win32 only after capability probe, lock, private volume identity, dependency, migration and local recovery checks. Explicit fallback=database only for truly unsupported platform if operator opts in; missing dependency, wrong UUID, corrupt spool, disk full, unavailable schema or failed durability never silently fall back. Preserve direct mode even with unused old Linux spool config, while reporting pending unsupported local recovery. No hidden mid-run mode change. Keep existing Linux ext/XFS/Btrfs checks.

Append immutable encoded records in sequence, independently validate expected source count and UUIDv5, enforce 8 MiB max row and bounded batch/segment sizes; oversized valid singleton supported within existing bounds. Keep raw cumulative per-run limit separate from actual allocated/retained spool cap and physical free reserve. Bounded queue/backpressure (initial one writer per run, <=2 concurrent journal runs consistent with baseline); no unbounded pending promises or whole-run buffers. Metrics distinguish produced/accepted/locallyDurable/remotePublished, source expected count, seal time and failure reason. Only increment durable counters for proven committed/sealed bytes, not queued or flushed-but-uncommitted metadata. Release activation reservations on all exits, reconcile uncertain disk charge conservatively. Lease loss/cancel prevents false complete; no strategy replay from recovered payload. Idempotent close, final independent source count and exact coverage.

### W3-S — SQLite WAL implementation (if chosen)

Implement local spool metadata plus per-run storage. Prefer evaluate per-run SQLite database inside a private run-scoped directory for simple physical reclamation after archive; if a single spool DB is chosen, prove bounded WAL/compaction and reusable-page accounting. Document chosen ownership and deletion protocol. Use `spool_meta`, run binding/status/expected count, block table (immutable BLOB frames incl validated footer, sequence range/count/hash/raw size), local commit/ack checkpoint. For per-run DB, root identity and lock require independent protected durable authority; creation and discovery of DB files must be crash-consistent, not acknowledge a database that may vanish from directory namespace after restart. Verify SQLite's supported VFS/durability contract on target storage; prove commit and spool discovery failure model. A single long-lived root DB may simplify durable discovery. No per-row remote SQL.

Writer thread owns connection and statements, bounded bytes/requests including transfer/copy overhead; parameterized SQL, no payload logging. Batch transaction inserts block + updates expected sequence/durable count/cumulative bytes atomically. Validate PRAGMA journal_mode=WAL and synchronous=FULL on actual write connections; bound busy waits, check errors, no async transaction callback that commits early. Flush final pending batch and atomic final seal only after expected contiguous count; seal metadata compatible with existing journalManifest (sourceEvents vs captured events distinct). If crash mid-capture, committed blocks form incomplete verified prefix; recover metadata and hashes, never mark full without committed complete seal. Reconcile parent terminal state; do not modify financial outcome from local recovery. Corruption retained privately under bounded policy, no automatic destructive repair or file deletion.

Implement readSealedBlock with bounded indexed query by run/index, verify checksum and logical frame count/binding; iterate inactive runs and snapshots without long reader transactions. Enforce same-host local spool; private ACL for DB/WAL/SHM/temp; no network share, reparse/junction/cloud sync locations. SQLite-managed locks are not enough for lifetime ownership: implement reviewed process-lifetime OS lock or transactional fencing of every mutation and remote publication; stale owner cannot read/delete/ack as authorized. Never assume timeout alone permits safe takeover. Keep lock authority until worker/producer stop. No cross-platform shared root.

Accounting includes DB/WAL/SHM/temp, allocated bytes, live reservations and conservative directory overhead. Bound checkpoint schedule, avoid long readers, account for temporary growth. Deleting records may only free reusable pages, not reduce disk size; report both and don't refund occupied bytes as physically removed. If per-run DB, close connections/checkpoint as required before fenced cleanup of DB/WAL/SHM under verified remote ack or explicit clear; idempotent crash recovery, no raw WAL deletion while open. If shared DB, safe bounded checkpoint/compaction and exact budget verification before reclaim credit. Test full disk during transaction/checkpoint, process kill, duplicate owners, stale callback, busy wait, cancellation, retained corruption and ack/deletion crash.

### W3-F — NTFS adapter implementation (if chosen)

Refactor file spool platform operations into JournalPlatformAdapter, retaining Linux existing file IO and lock. Use reviewed native APIs/binding for lock, secure handle open, ACL, local fixed NTFS filesystem identity, free/allocated bytes and durable publication. Validate absolute canonical case-insensitive Windows path and volume identity, no UNC/removable/unsupported FS, reparse ancestors/junctions/symlinks or hardlink escape. Restrict root and files to backend SID/trusted OS principals, ensure inheritable ACL for temp/sealed/quarantine, avoid POSIX mode/UID as Windows authority. Handle validation and safe cleanup race prevention under private root, no untrusted writable ancestors. Native dependency optional by platform, pinned artifact, no shell per row/admin install.

Hold exclusive stable OS lock across capture/uploader/recovery until drained, deny lock-file replacement, reject wrong UUID/backend. Existing .owner protocol untouched on Linux. Append with bounded partial-write loop, flush regular file using proven primitive, commit checksummed footer and manifest with W2-validated durable namespace/commit mechanism (same volume). No weakening fsync or seal on Windows. Validate recovery of acknowledged seal, invalid/torn prefix salvaged incomplete only; preserve source evidence and capacity. Handle sharing violations with bounded retry. Use platform-aware allocation/free-space query, BigInt-safe limits and conservative accounting for temp/metadata; no Stats.blocks undefined/NaN or permission bypass. Every writer, recovery reader and cleanup operation uses platform abstraction, not only append path.

### W3 exit

Actual native win32 implementation capable of durable FULL capture without remote archive requirement during local proof; Linux original behavior unchanged. Tests for lock takeover, crash boundaries, security, capacity, source count, idempotence and dependency absence. No production enable before W4/W5. Commit platform support docs with explicit failure model: process crash, OS/power loss subject to proven supported storage semantics, physical volume loss not covered absent remote archive. Do not imply host-loss survival from local durability.

## 6. W4 — integrate with Coreza end to end

### W4.1 Startup, configuration and lifecycle

Update HistoryArchiveConfig/HistoryArchiveWorker to instantiate selected backend after capability validation. Treat capture readiness, local recovery and remote maintenance separately. `/health.backtestHistory` reports configured/effective sink, actual backend, platform, durability mode, fallbackReason, readiness/reason, spoolRecovery and remoteCleanup; extend runtime degraded state on repeated sweep failure without misrepresenting admission. No raw directory or credentials in API. Keep W1 explicit typed errors/429 capacity/409 ownership conflicts/503 unavailable. Reconcile startup after schema probe, hold lock before scan, account existing files/DB bytes before recovery. During shutdown stop new claims and admissions, cancel/drain active sessions, stop uploader, close backend/lock last. Test startup interruption and no leaked native thread/handle.

Keep WorkflowLifecycleService reserve -> open_direct_backtest_archive_v2 -> execution -> seal -> finish_direct_backtest_journal via existing repo contract. Existing source-event count before execution and effective cancellation signal propagate through factory, unchanged finance path. Report local complete independent of remote availability. On cancellation/lease loss, retain valid incomplete history, parent outcome authoritative. Do not publish or delete after obsolete generation. No extra DB RPC per bar. No schema migration expected for local backend alone; if evidence requires migration, separate reviewed forward migration with approval, never modify already applied #1025 migration.

### W4.2 Worker refactor and archive protocol

Refactor HistoryArchiveWorker.sweepLocal/archiveBatch/archive to consume LocalHistorySpool, replacing join/lstat/readJournalFile/manifest access in archive path with inspectRun/readSealedBlock/sealedBlockBytes. For existing Linux backend implement these methods through original validation and recovery. Preserve run binding/owner/generation and spool identity, legacy reader behavior, inactive-only eligibility and explicit missing-run detection; do not treat transient I/O as missing. For native backend return exact same framed bytes/footer to ArchivePackBuilder; deterministic block index/sequence/IDs and immutable codec options. Keep V2 stored format and SQL tables unchanged, no per-event remote inserts. Preserve verified SHA-256 full GET/range and publish protocol; no checksum bypass for speed. Validate retry and already-published response, reconstruct same pack boundaries from stable configuration so ambiguous upload never becomes overlapping different pack.

Worker processes inactive sealed runs independently; local completion may precede uploader by design. Preserve remote claim/publish, quota-blocked 15-minute retry policy, expiry/discard generation fencing and separate cleanup sweep. Claim/upload/verify/publish -> verify complete expected captured coverage (or valid incomplete prefix) -> durable local ack/checkpoint -> backend reclaim -> confirm local removal. Explicit authorized clear/expiry may discard bytes under existing policy; not normal success ack. If response lost, reconcile authoritative metadata and actual objects before reclaim; no deletion solely because worker attempted upload. Test process kill after remote ack before local cleanup, after local deletion before confirmation, repeated startup, DB/storage outage, late upload after clear, mismatched hash, archive blocked by quota. Keep all data private.

Initial inactive-run-only worker remains compatible with #1025 SQL claim gating; do not casually remove capturing-state guard. A run bigger than raw per-run or available spool limit fails/admission rejects explicitly. If journal selected for production, follow H02/F3-B sealed-prefix active archival and progressive reclaim plan, extending native backend contract/checkpoint consistently. No unbounded spool during outage and no assertion that this W4 solves long-run active streaming.

### W4.3 Frontend and runtime metrics

Reuse existing V2 read path, run+sequence+UUID detail, signed continuation, bounded index reads, clear/expiry invalidation and pending/partial upload status. No browser direct access to private storage or SQLite. On parent completion, financial report available; history shows pending/partial until remote publication (no false full availability). Confirm polling/refresh after publication, expected vs local durable vs published counters, clear mid-upload. Add actual per-run backend label and durability mode to benchmark, local append/transaction/flush/queue wait/seal, worker pack encode/upload/verification/RPC/remote availability (persist bounded per-run summary or test harness correlate worker logs by run ID), actual allocated spool/peak bytes, peak heap/RSS/native buffers, rejected/unknown counts. Do not add overlapping intervals or present benchmark readiness as per-run actual sink; freeze actual backend info with activation.

Proposed native Windows config AFTER W3/W4/W5 acceptance:
```env
BACKTEST_HISTORY_SINK=journal_archive
BACKTEST_HISTORY_UNSUPPORTED_FALLBACK=none
BACKTEST_HISTORY_SPOOL_DIR=C:/Coreza/backtest-history
BACKTEST_HISTORY_SPOOL_ID=<stable UUID generated once for this spool>
BACKTEST_HISTORY_MAX_SPOOL_BYTES=2147483648
BACKTEST_HISTORY_MAX_RUN_BYTES=536870912
BACKTEST_HISTORY_MIN_FREE_BYTES=268435456
BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES=4294967296
BACKTEST_HISTORY_ARCHIVE_CLEANUP=true
BACKTEST_HISTORY_RETENTION_DAYS=7
```
If experiment needs explicit BACKTEST_HISTORY_JOURNAL_BACKEND=file|sqlite, document supported combinations, selected default and immutable spool format; no requirement to set new variable for existing Linux root. Use private existing root, not repository/OneDrive, generate UUID via PowerShell `[guid]::NewGuid().ToString()` only for new root. Example limits 2 GiB/512 MiB/256 MiB/4 GiB, 7-day retention are test settings, not approved product policy. Until accepted use explicit direct_archive on native Windows or verified Linux journal. Rollback keeps chosen backend and old root accessible for pending recovery, not erase files or switch root format.

## 7. W5 — end-to-end validation and acceptance

### W5.1 Automated and real-platform validation

Add dependency-free mode tests to W1 regression command and backend-specific unit/integration/fault harness; use existing Jest tooling only if configured dependencies actually work, otherwise Node test + tsx with clear script. Run on real Windows NTFS and Linux supported filesystem; mocked process.platform alone inadequate. Pin runtime/build matrix and dependency artifacts. Typecheck/build against baseline; existing diagnostics documented, no new errors; report exact commands/results, no claimed tests not executed. Use isolated test Supabase private bucket/project and scoped cleanup; no production migrations or destructive tests. Verify schema and actual Storage 206/Content-Range, uploaded object hashes and metadata coverage; latest schema presence alone not proof of RPC behavior.

| Area | Required cases |
|---|---|
| Configuration | valid Windows journal, unsupported/missing dependency, Linux alias, direct/database/OFF, explicit fallback only, invalid UUID/retention/limits |
| Security | ACL/owner denial, reparse/ancestor traversal, hardlinks, UNC/removable/unsupported FS, private files/DB/WAL/SHM/temp, tenant read authorization |
| Ownership | two processes one root, stable identity, forced kill and restart, stale owner, no unsafe lock deletion, clean shutdown |
| Capture | exact frames/order/IDs, both engines, warmup/missing bars, zero events, oversized row, mutable output, expected count mismatch, no silent drop |
| Local durability | commit/flush/seal boundaries, kill before/after ack, corrupt/torn data, recovery incomplete prefix, disk full, no unsafe cleanup; OS/power-loss evidence separately |
| Resource bounds | 2 active runs, spool/raw/tenant quota, low free bytes, checkpoint/temp growth, native memory, quota blocked and resume |
| Remote | outage during capture, lost upload/publish response, duplicate claim, hash mismatch, retry, clear/expiry race, late publication, crash after ack |
| UI/financial | all history pages/filters/detail oracle, pending then available, expiry/clear, exact financial reports/orders/fills/cash/positions/equity/metrics |
| Compatibility | existing Linux file spool recovery, legacy DB history, old V2 archives, direct and OFF regression, rollback while pending |
| Scale | 100k/1M+ events within approved bounds or explicit rejection, concurrent users, backlog/outage recovery, no live trading impact regression |

Fault tests explicitly verify every acknowledged durable row survives supported crash model; uncommitted buffers may be lost and marked incomplete. No forced power-cycle of user production computer; use controlled environment and document what is proven vs not. No host/disk-loss promise.

### W5.2 Performance benchmark deliverable

Run same actual SNPS/CDNS reference on native Windows with OFF/database/direct_archive/selected journal, Linux reference separately. At least five controlled repeats per shortlisted mode, same graph/data/cost/region/device, run order randomized or documented; record median and p95, warm/cold, sample limitations. Use real full history and both compiled/dynamic paths. Report init and queue separately from execution and final parent commit, local seal time, remote full availability and UI read p50/p95. Include observed/expected/captured/durable/published events, exact byte/digest round trip, stored size/object count/RPCs, local bytes retained and reclaimed, CPU/heap/RSS/external/event loop lag, writer queue and retries. Compare historical 49.10 s direct only as context, use fresh baseline for decision. Verify local completion with controlled remote history delay/outage while DB financial/report path healthy; separate Supabase DB connectivity from Storage-only outage. Never claim strategy can run with all DB connectivity lost.

Reference acceptance for successful journal: expected=15,018, accepted=15,018, local durable=15,018, final seal complete, parent successful with report, no detailed child workflow_runs inserts for this parent, remote published eventually 15,018 under healthy service, missing/rejected/unconfirmed zero, exact decoded public snapshots including event scope and node results, financial parity beyond return. Capture timestamps/real-time metrics vary across runs; compare exact payload to own captured bytes, stable trading results to controlled baseline.

Performance gates:
- Aspirational 8–15 s after init, >=25% median reduction vs controlled DB ON minimum; proposed >=25% vs controlled direct as justification for local complexity, not correctness threshold.
- OFF regression >5% investigated; no unsafe weakening durability to meet latency.
- Typical history page/detail p95 <=1s in same region as original plan target, report sparse/worst separately.
- Bounded disk/RAM with actual host headroom, no OOM, no unbounded queue, accepted bytes vs actual accounted. Storage compression should remain comparable for same payload and packing; not require identical ratio across varying boundaries.
- No duplicate visible rows, no cross-tenant leak, no silent incomplete FULL, no stale publication/deletion. Full financial and logical parity.

Publish `docs/plans/backtest-history-windows-journal-w5-validation.md` (proposed) with exact commit, environment, measured table, fault and integration results, remaining blockers, selected platform/codec/limits and rollout decision. If actual runtime misses target, profile local transaction/fsync/serialization/IPC, tune batches boundedly and rerun. If direct optimized independently, compare latest valid implementation. Do not claim production ready solely from a microbenchmark or local successful run.

## 8. Delivery order and PR boundaries

| PR | Implementation | Exit condition |
|---|---|---|
| Prerequisite W1 | Review/merge approved #1026 separately, smoke test startup/config | Effective mode correct; no fallback surprise |
| W2 | Real capture fixture + controlled baselines, SQLite/NTFS feasibility proofs | Backend selected with measured results and documented durability/packaging evidence |
| W3 | Selected native spool, portable interfaces, lock/ACL/durable commit/recovery/accounting | Native Windows and Linux tests; no unverified dependency or durability claim |
| W4 | Worker/read/delete abstraction, config/lifecycle/metrics, remote integration | Real Windows FULL run; exact 15,018 remote histories and financial parity |
| W5 | Fault tests, performance/load, rollback and validation report | Measured gates and approved bounded rollout |

W3 and W4 may be subdivided by contract, writer, recovery and integration for reviewability. W2 should produce decision first, not two competing production implementations. Do not merge #1026 as part of this planning commit; base follow-up on approved W1. W5 cannot close broader V2 production readiness gaps without F3-B (if selected), common tenant usage/retention and dedicated workers. Keep current database fallback explicit, do not delete old histories or force migration. If work cannot be validated on real Windows, keep native path experimental/disabled, list exact blocker.

**Final intended result:** native Windows can run actual durable journal capture, finish after local seal and financial commit, and independently archive the same complete V2 history to Supabase. The 49.10 s direct benchmark and 10.33x measured compression motivate reducing producer wait rather than weakening integrity. Backend choice, final speed and durability proof remain open until W2/W5 measurements. No runtime code, dependencies, migrations, existing PR or deployment changed by this document.
