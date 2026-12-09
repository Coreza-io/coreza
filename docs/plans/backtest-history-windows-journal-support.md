# Native Windows support for durable backtest history journals

**Status:** proposed implementation plan; no runtime changes.
**Target:** dev. **Reviewed baseline:** `0de2aa6da27e05f1710ab1a93b7cfb599ca27ed8` (merged #1025). [PR #1026](https://github.com/Coreza-io/coreza/pull/1026), head `46a78541fcfe1308131589e6e007c4452fab24cc`, remains open at planning time. Refresh actual branch state before implementation.

## 1. Objective and scope

Allow native Windows developers to select `BACKTEST_HISTORY_SINK=journal_archive` and genuinely run the durable local history path, with the same FULL logical child events, independent remote archival and safety guarantees as Linux. No mandatory Docker/WSL for native development once implemented. Keep Linux support and existing direct_archive/database modes. macOS is not in scope for native journal support in this plan. Do not install Airflow/Kafka or a remote database. Do not change trading strategy, generic nodes, VM, portfolio accounting, orders, fills, OMS, public history payloads or packed V2 archive format.

This is a focused extension of [V2 archive plan](backtest-history-scalable-archive-architecture.md) and [#1025 hardening plan](backtest-history-archive-pr1025-completion-and-hardening.md). Both persistence candidates remain experimental until measured and validated; do not infer that journal is fastest on all disks or that native Windows support must be built before measuring A/B. The Windows task does not require implementing journal active-run streaming, dedicated backtest workers, new retention modes or pinning; those remain conditional/independent follow-up phases. No #1024 merge. Do not replace working Linux filesystem code with untested cross-platform behavior.

## 2. Root cause and existing source

Native Windows backend returned HTTP 503 "Backtest history journal cannot admit this run" from WorkflowLifecycleService.activate, before strategy execution. Backend /health may return 200 because archive initialization failure is caught and logged. Actual admission error is hidden by a generic catch. /app/backtest-history is a Linux container path, not an appropriate native Windows configuration. A stable valid UUID, private existing directory, capacity and current DB migration are also necessary.

Source at reviewed baseline (under coreza-backend/src/backtest/session/history unless otherwise stated):
- DurableHistoryJournal.ts:19–57: Linux-only filesystem allowlist ext2/3/4, XFS, Btrfs, /usr/bin/flock on inherited open-file description; .owner/lock and spool-id. Existing legacy regular .owner marker requires exclusive maintenance.
- DurableHistoryJournal.ts:84–137: absolute path, realpath equality, private directory, exclusive owner, spool UUID, initial scan; :143 onward admission and byte accounting; :200 onward recovery, directory rename/removal and statfs free space; :422 onward sync/seal.
- JournalFormat.ts:11,74–120: POSIX O_NOFOLLOW/O_DIRECTORY/O_NONBLOCK, directory fsync, exclusive temp create, sync and rename, POSIX mode and UID checks, bounded reads and link-count validation.
- JournalRecovery.ts:36 onward: private directory/ownership validation, allocated bytes via Stats.blocks*512, recovery of .open/.sealed and quarantine, directory sync and rename. Windows Stats.blocks/uid/mode and statfs filesystem type cannot be assumed equivalent; NaN or zero allocation must never bypass quota.
- HistoryArchiveWorker.ts:29–71: mode selection, migration probe, initialize spool and uploader. PR #1026 proposes mapping journal/journal_archive to database on non-Linux and ignoring spool dir on those platforms. This avoids the immediate 503 but silently changes the persistence architecture except a startup warning.
- src/index.ts:279–281 catches archive startup errors; src/workflow/WorkflowLifecycleService.ts:158–163 masks reservation errors. Existing HistorySinkFactory propagates capture signal and independent expected source count. Reuse this path and original lease/terminal fencing.
- Dockerfile uses Node 20 and Linux; docker-compose.yml has a named spool volume. Verify runtime/native dependency packaging and exact node engines from package.json, not assume current Node features on the developer machine.

**Do not simply remove the platform guard, skip ACL checks, use PID/mtime marker locks, set directory sync to no-op, or substitute ordinary rename for proven durable publication.** A crash-released lock alone does not establish power-loss durability. If a platform cannot meet the chosen guarantee, reject that configuration explicitly.

## 3. Alternatives and recommended decision gate

| Candidate | Design | Tradeoff |
|---|---|---|
| A: existing direct_archive | Windows-compatible bounded compressed object upload | Remote publication on completion path; no durable local spool |
| B: Windows file journal adapter | Preserve current local segment/manifest protocol, use NTFS-safe native operations | Minimal logical format changes; platform-specific native code and careful crash validation |
| C: SQLite WAL local journal | Embedded transaction log for encoded rows or sealed blocks and metadata, same remote V2 format | Mature portable transaction recovery; new embedded storage dependency, checkpoint/quota/ownership work |
| Linux reference | Existing journal via Docker Desktop Linux named volume or WSL2 native Linux filesystem | Immediate journal benchmark; not native Windows support |

First reproduce actual reference strategy OFF/DB/direct and Linux journal. Use Docker named volume or WSL2 native filesystem, not Windows-mounted /mnt/c or unsupported overlay/bind storage. If journal is materially faster or native offline/durability needs justify it, compare B/C with identical captured bytes and sync guarantees. Separate Windows and Linux host baselines (virtualization/storage differences confound comparisons). Prefer B if it can preserve existing protocol and supportable native dependency with strong evidence. Prefer C if native durable publication complexity is disproportionate and SQLite meets performance, memory, recovery and security requirements. Implement one production-grade Windows backend, not two permanent alternatives by default. Document decision with actual metrics and deployment costs; if no candidate meets requirements, retain explicit direct_archive on Windows and supported Linux journal. No new runtime dependency or infrastructure is approved by this plan alone.

Authoritative design references:
- Microsoft [LockFileEx](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-lockfileex): OS releases locks on handle closure/process exit (release may not be immediate).
- [CreateFile](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-createfilea), [FlushFileBuffers](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers), [MoveFileEx](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexa): examine write-through, sharing, same-volume publication and flush semantics; not a blanket guarantee that a rename is equivalent to Linux directory fsync.
- [Volume information](https://learn.microsoft.com/en-us/windows/win32/fileio/obtaining-volume-information), [symlink/reparse behavior](https://learn.microsoft.com/en-us/windows/win32/fileio/symbolic-link-effects-on-file-systems-functions), [disk free space](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getdiskfreespaceexa).
- SQLite [WAL](https://www.sqlite.org/wal.html), [PRAGMA synchronous](https://www.sqlite.org/pragma.html): FULL synchronizes WAL on transaction commit; WAL assumes same-host access, not network FS. SQLite still needs application ownership, quotas and local-to-remote acknowledgement protocol.

## 4. Target architecture

```mermaid
flowchart TD
    E[Coreza Backtest Engine] --> C[Existing immutable capture and HistorySink]
    C --> M{Effective sink fixed at activation}
    M --> DB[Existing database writer]
    M --> D[Direct archive]
    M --> J[Durable journal sink]
    J --> P{Validated local journal backend}
    P --> L[Existing Linux file backend]
    P --> W[Windows NTFS adapter OR SQLite WAL backend]
    L --> S[Verified durable sealed history]
    W --> S
    S --> F[Financial report and fenced parent completion]
    S --> U[Independent same-volume archive worker]
    U --> A[Existing V2 pack encoder]
    D --> A
    A --> O[Private object storage]
    O --> V[Verified fenced metadata publication]
    V --> R[HistoryReadService and existing UI]
    V --> K[Reclaim acknowledged local data only]
```

Keep shared logical event and remote archive representation. If B selected, extract platform-dependent operations from JournalFormat, DurableHistoryJournal and JournalRecovery into a JournalPlatformAdapter, with Linux implementation wrapping existing behavior. Worker recovery/read/delete must also use adapter (not just producer). If C selected, use a coarser LocalHistorySpool/JournalBackend abstraction exposing sealed block iteration, verified recovery and reclamation, not force SQLite into a file-API facade. Shared lifecycle and archive worker should not need OS-specific branching per bar. Freeze backend selection per spool/run; record version/backend identity in private durable metadata. Existing file spools stay readable by existing implementation; no in-place conversion, cross-OS sharing or destructive cleanup on startup. Explicit supported migration/export later only if required.

## 5. Phase 0 — mode resolution, startup diagnostics and safe test setup

Review #1026 if merged: remove implicit journal->database fallback once native support is introduced. Before then, explicitly recommend direct_archive on native Windows. Require an explicit opt-in fallback setting if compatibility requires retaining automatic fallback (proposed BACKTEST_HISTORY_UNSUPPORTED_FALLBACK=database, default none); no silent fallback for corrupt spool, full disk, missing migration or mid-run failure. Unknown sink/config fails validation. Resolve and freeze requested/effective mode and capabilities at startup; reserveBacktestJournal must use the same resolved config, not re-read mode differently on activation. Preserve separate cleanup/recovery configuration when new-run mode is database/direct. Never abandon pending journal data during rollback; maintain supported spool worker or separately deploy recovery worker. Stale unused Linux spool env on native Windows direct mode should not block startup, but log that it is not being processed; do not silently ignore an explicitly configured recovery request.

Introduce typed sanitized admission errors (names illustrative): HISTORY_PLATFORM_UNSUPPORTED, HISTORY_FILESYSTEM_UNSUPPORTED, HISTORY_SPOOL_INVALID_CONFIG, HISTORY_SPOOL_LOCKED, HISTORY_SPOOL_ID_MISMATCH, HISTORY_SPOOL_UNSAFE_PATH, HISTORY_SPOOL_CORRUPT, HISTORY_SPOOL_FULL, HISTORY_DISK_LOW, HISTORY_ARCHIVE_SCHEMA_UNAVAILABLE, HISTORY_USER_QUOTA, HISTORY_CONCURRENCY_LIMIT, HISTORY_BACKEND_UNAVAILABLE. Map configuration/readiness faults to 503, capacity/rate limits to 429 or existing appropriate API semantics, conflicts to 409 where meaningful. Preserve real cause in internal sanitized logs, expose actionable code/message without raw paths, credentials or node payload. API/live service may remain healthy while archive subsystem unavailable; expose separate readiness state and actionable reason, not misleading global health. Backtest benchmark must report configuredHistorySink, effectiveHistorySink, journalBackend, platform, durability mode, fallbackReason, readiness and actual local/remote acknowledged counts. Logging OFF unchanged; no fallback during a run.

Immediate operator paths: native Windows direct_archive (spool vars removed/commented until #1026 or equivalent accepted); Linux journal_archive in Docker/WSL with private persistent volume and stable UUID. Existing migration `20261209090000_backtest_history_archive.sql` must be present in intended test project. No migration needed merely for platform abstraction if remote schema unchanged. Do not assume production schema from a local test. Never remove .owner or existing files to bypass a lock.

## 6. Phase 1B — NTFS platform adapter (if file backend selected)

Define async platform contract for:
- capability probe and canonical local volume/root validation;
- exclusive process-lifetime spool lock, stable identity, idempotent close;
- private directory/file creation, handle-based validation, safe bounded read/open/append;
- write completion, file sync, durable seal/metadata replace/rename/reclaim protocol;
- logical and allocated bytes, free disk bytes, safe directory enumeration and deletion.

### 6.1 Native lock and platform packaging

Use a vetted maintained binding or minimal reviewed Node-API Windows native module exposing only necessary operations. Evaluate build/prebuilt strategy, pin versions and checksums, license/security/dependency review, x64 and required ARM64 support, Node 20 ABI, CI and installation on ordinary non-admin Windows accounts. Avoid spawning PowerShell per append, polling PID markers, ad hoc FFI unsafe handles, arbitrary shell strings or mandatory admin privileges. Linux runtime should not require Windows addon; optional platform-specific load, clear failure if unavailable. For a helper process instead of in-process addon, prove lifetime coupling with parent death (e.g. OS job/lifetime mechanism), no helper retaining lock after parent crash, bounded IPC, and no unsafe mutation if lock holder dies; prefer in-process OS handle.

Acquire exclusive lock on stable lock file using LockFileEx (exclusive, nonblocking or bounded wait), hold handle for entire producer/uploader/recovery lifetime. Open with appropriate share flags; prevent deletion/replacement of locked file, stable inode/file identity and no reparse traversal. On lock failure return typed error; never steal based on PID or time. Close only after producers and archival work stopped or deadline exits. Process death releases OS handles; verify actual reacquire timing. Keep spool ID separate and stable, validate existing metadata and volume identity; exclusive migration from legacy owner marker only under proven stopped owner. No cross-protocol concurrent use of same root. Test race across two processes, crash while holding, restart without manual deletion, wrong UUID/volume, normal shutdown, helper crash if used.

### 6.2 NTFS path and permission security

Initially support only verified local fixed NTFS volume; reject UNC/SMB/network shares, removable, exFAT/FAT, unsupported ReFS, cloud sync/reparse locations and ambiguous drive-relative paths. Validate with handle-based volume/path APIs, canonical case-insensitive Windows semantics, not raw realpath string equality. Reject symlinks, junctions, mount/reparse points and hard-link escapes, including ancestor traversal; use secure handle-based validation/open and restrictive root ACL so a nontrusted process cannot swap paths between check and use. Internal names from UUID/sequence, no user paths in workflow data. Do not follow links on cleanup. Verify root, lock, segment, manifest, quarantine and temp objects are ordinary files/directories owned/controlled by intended service identity; use Windows SID/DACL validation and private inheritable ACL, reject untrusted writable/readable grants. Do not rely on chmod(0700), UID or POSIX mode bits as a Windows security boundary. Document administrator/SYSTEM threat boundary, encryption-at-rest recommendation and service account requirements. Keep node payload private and outside repository, avoid OneDrive synced folders. No privilege elevation required for routine operation.

### 6.3 Durable write and seal protocol

Reuse current encoded NDJSON records, deterministic IDs, SHA256 footer, max sizes, batched append and validated recovery. Preserve partial-write handling. Windows adapter uses actual file flush (FlushFileBuffers or verified equivalent Node FileHandle.sync on regular files), not merely close or promise resolution. Keep bounded batches and periodic flush; no fsync per bar. Windows directory handles/flush semantics differ from Linux; do not assume FileHandle.sync on directory works or no-op is safe. Evaluate documented Windows write-through file and same-volume rename/replace APIs; explicitly validate crash consistency of data AND namespace/manifest. Do not use cross-volume copy fallback or overwrite sealed immutable file with different bytes. Handle sharing violations (antivirus/indexer) with bounded backoff and typed failure, never skip required flush.

If Windows cannot establish equivalent file+namespace durability with a supported protocol, use recoverable append-only/dual-generation checksummed commit records with a proven durable commit boundary, or choose SQLite. The selected protocol must guarantee recovery of acknowledged local capture under stated supported failure model; verify actual storage stack honors flushes. Distinguish process crash, OS crash/power loss and physical disk loss. Kill tests alone do not prove power-loss durability. Only claim local_complete after required file/metadata durability succeeds; if uncertain, fail closed and preserve evidence. Do not promise host-loss survival without replicated volume/remote acknowledgement.

Recovery uses same platform contract for sealed verification, .open salvage, quarantine, metadata and deletion. Existing contiguous valid prefix recovery remains incomplete, never infer strategy completion from file existence. Validate temp files, deterministic sequence/ID and footer hash. Test interruption at every append, file flush, seal publication, manifest commit, remote ack, local reclaim, and recovery staging step. Preserve sole copy until verified remote object+metadata. Any new local format version explicit; remote archive format unchanged.

### 6.4 Disk accounting and capacity

Replace reliance on POSIX Stats.blocks/UID and Linux statfs magic with platform methods. Use safe 64-bit volume/free-space and allocated file-size queries (e.g. GetDiskFreeSpaceEx and handle file allocation info); verify semantics for sparse/compressed files or disallow unsupported features. Count directories/metadata conservatively, staging/quarantine and pending bytes; never treat unavailable allocation as zero, use safe conservative reserve or reject. Guard BigInt conversion and Number bounds; no NaN/overflow bypass. Reconcile actual retained bytes before admission and after verified deletion, preserve concurrent reservations, maintain per-run/spool/global cap and min free reserve. Distinguish logical source bytes, allocated disk bytes, transient encoded buffer and remote stored bytes. Test full disk, ACL failure, external space consumption, two active runs, recovery staging near cap and actual reclamation.

## 7. Phase 1C — SQLite WAL alternative (only if selected)

SQLite is temporary local journal, not new permanent database or replacement for Supabase. Evaluate Node-20-compatible pinned library with supported Windows/Linux packaging (do not assume built-in node:sqlite exists on Node 20). Prefer worker thread or bounded async IPC for synchronous SQLite binding, measure native memory and event loop isolation. No per-bar transaction, no remote call or unbounded buffer per bar.

Design local schema (illustrative):
- spool_meta: stable spool UUID, format version, ownership epoch/backend metadata.
- runs: run/generation/user/workflow binding, expected source count, capture/seal status, cumulative accepted/durable bytes, next sequence, checksum/coverage metadata.
- blocks or records: immutable encoded original NDJSON bytes (BLOB), run+generation+first sequence PK, count, raw hash, bytes; block/batch size bounded. No duplicate full node snapshots in extra JSON columns. Exact row identity verification.
- archive_ack: deterministic object/range/hash, verified remote publication checkpoint and reclaim state.

Use journal_mode=WAL, synchronous=FULL verified on writing connections, bounded batched transactions; commit acknowledgement defines locally durable prefix. Keep final seal atomic with final block/metadata state. Keep single spool authority or robust transactional ownership/epoch protocol; SQLite transactions alone do not fence a producer across the whole run lifetime. Prefer proven process-lifetime local lock or a single-owner worker protocol where every mutation is fenced by durable epoch and stale uploader cannot delete/publish. Do not use network share, read-only temporary DB, or weaker NORMAL/OFF sync just for speed. Private directory and Windows ACL/reparse checks still required for database, -wal and -shm files. Validate corruption handling, busy timeout, bounded lock wait and crash recovery. SQLite recovery of committed transactions does not mean lost in-flight buffers were captured; mark prefix incomplete. No automatic strategy replay.

Uploader iterates committed sealed blocks from same host, uses current ArchivePackBuilder and remote fencing, not per-event SQL in PostgreSQL. Delete local records only after verified remote object + metadata and durable local ack. Bound WAL growth with checkpoint scheduling and short read transactions; avoid long readers preventing checkpoints, no VACUUM per batch. SQLite deletion may leave reusable pages, so measure DB+WAL+SHM+temporary allocation and distinguish reusable vs physically reclaimed bytes. Quota policy must account for actual occupied disk, checkpoint/reclaim behavior and peak growth; choose safe bounded compaction or per-run DB deletion after ack as justified. No manual deletion of WAL/SHM while live. If C selected, add compatible recovery and benchmark tools for its local format, keep current Linux file backend/read path until explicit migration decision. Test crash during commit/checkpoint, disk full, duplicate writer, corrupt DB, startup recovery, local ack deletion and exact remote round trip.

## 8. Phase 2 — integration, configuration and recovery parity

Suggested new Windows setup AFTER implementation and acceptance (not working today):
```env
BACKTEST_HISTORY_SINK=journal_archive
BACKTEST_HISTORY_SPOOL_DIR=C:/Coreza/backtest-history
BACKTEST_HISTORY_SPOOL_ID=<generate once per persistent volume>
BACKTEST_HISTORY_MAX_SPOOL_BYTES=2147483648
BACKTEST_HISTORY_MAX_RUN_BYTES=536870912
BACKTEST_HISTORY_MIN_FREE_BYTES=268435456
BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES=4294967296
BACKTEST_HISTORY_ARCHIVE_CLEANUP=true
BACKTEST_HISTORY_RETENTION_DAYS=7
```
Use private existing root outside source tree, provision verified permissions, stable UUID via PowerShell `[guid]::NewGuid().ToString()` only on new spool; never generate a new ID at each boot. Example capacities are test settings not product policy. If both local implementations remain temporarily for experiment, use explicit experiment config (proposed BACKTEST_HISTORY_JOURNAL_BACKEND=file|sqlite), persist choice per root and reject mismatch. Select one default only after decision. Existing Linux /app/backtest-history config stays unchanged. No mandatory Windows-specific vars for Linux.

Wire startup, HistorySinkFactory, archive worker, cleanup, graceful shutdown and readiness into the chosen backend. Ensure existing effective cancellation signal, independent expected source count, quota admission and generation fencing remain intact. Local sealing must be independent of remote archive wait in journal mode; financial report and parent ownership terminal RPC still required. Read path continues existing V2 packed archive decoder/byte-range API. No per-event PostgreSQL rows for new archive runs. Current inactive-run uploader behavior can remain initially for comparison; if journal selected for production, implement active streaming/progressive reclaim per prior hardening plan. Do not reimplement journal recovery only in producer and forget cleanup/worker startup.

Test transition from #1026 fallback: same env now yields real native journal only if capabilities pass; unsupported platform fails clearly or explicit opt-in fallback logged and measured; direct mode works regardless of unused unsupported spool vars, existing pending spool recovery not silently abandoned. No new migration if using current remote schema; any necessary new migration separately reviewed and applied only with approval. Ensure existing history retains access after rollback.

## 9. Phase 3 — validation and performance decision

Use actual SNPS/CDNS strategy, same graph/data/date/costs/capital, both VM/dynamic. Historical reference: 15,018 child events incl 42 warmup, ~119.71 MiB raw encoded, OFF 5.3048 s, DB ON 63.5459 s after data initialization, return 148.21%; historical not controlled baseline. Capture exact public outputs, all event IDs/order/outcomes/timing/errors, compare restored bytes to source from same run (wall-clock timings differ between runs). Compare orders/fills/trades/positions/cash/equity/drawdown/metrics to same financial configuration. No #1024 needed. Test at least five trials per configuration, same hardware where possible, record native Windows disk and WSL/Docker volume characteristics, Node version and memory/cpu. Test OFF, DB, direct_archive, Linux journal and selected native Windows journal; optional B/C proof on identical capture data before selecting. Report median/p95 (sample limitation), exclude initialization consistently and report separately. Report local seal time, full financial+parent completion time, remote full availability time, upload/compression/verification and metadata costs, not just producer execution. Measure actual raw/stored/index bytes, disk occupied/reusable, RSS/external memory/CPU/event loop lag and recovery throughput.

Acceptance:
- On Windows NTFS, effectiveHistorySink=journal_archive and actual local durable rows=15,018 for reference, zero detailed child workflow_runs inserts, remote count reaches 15,018 after successful archival, exact decoded payload and financial parity.
- Journal completion waits for required durable local seal + financial/parent commit, not remote per-pack publication. Local/remote counts separate.
- Aim 8–15 s after init and >=25% median improvement over reproduced DB baseline; compare against direct mode and Linux reference, no guaranteed speedup. Investigate >5% OFF regression. If Windows native is slower/unsafe, record why, retain direct or Docker path, don't weaken durability.
- Bounded actual disk/RAM and correct admission at quotas; 100k/1M events and concurrent runs where feasible, document inactive-run spool limits until streaming follow-up.
- No silent loss of acknowledged data within supported crash model, no duplicate or cross-tenant event, no late resurrection after clear/expiry, no deletion before remote ack.

CI/fault matrix (real Windows and Linux runners, not merely mocked process.platform):
| Area | Cases |
|---|---|
| Mode/config | win32/linux/darwin, aliases, explicit fallback, missing addon/schema, invalid UUID/path, unsupported FS |
| Lock/identity | concurrent processes, forced kill/Task Manager, restart, volume mismatch, no stale owner deletion |
| Security | ACL denial, junction/reparse/ancestor swap, hard link, path escape, unsafe share/permissions, ordinary service identity |
| Durability | partial write, flush/rename/transaction failure, crash at each commit boundary, torn prefix, restart, documented power-loss evidence |
| Capacity | max run/spool, free space, concurrent charges, native allocated-byte accounting, WAL/checkpoint if applicable |
| Archive | same V2 range/detail, timeout after upload, ack ambiguity, quota denial, clear/expiry race, local reclaim |
| Lifecycle | cancellation/lease loss, shutdown deadline, no automatic replay, financial parity, logging OFF/DB/direct regression |

Test under actual target FS and supported architecture; no claim that CI kill tests prove every hardware/power-loss condition. Build/typecheck against baseline, focused Jest tests plus integration harness and actual DB/Storage isolated tests; do not run destructive production tests. Pin dependency artifacts and document supported platforms. Canary only with explicit flag after all gates; production decision per original V2/hardening plan.

## 10. Delivery order

| PR | Work | Exit gate |
|---|---|---|
| W1 | Explicit mode/readiness/typed errors; Linux regression tests; Windows direct smoke | No misleading fallback or generic admission diagnosis |
| W2 | Benchmark existing direct/Linux journal, native NTFS lock+durability proof vs SQLite WAL proof | Document transport/backend decision and native packaging feasibility |
| W3 | Chosen Windows backend and shared spool abstraction; safe locking, permissions, writes, accounting, recovery | Real Windows and Linux unit/integration crash tests |
| W4 | Worker/upload/cleanup integration, config docs and benchmark metrics | Exact complete 15,018 event round-trip, no child DB writes |
| W5 | End-to-end performance/fault/load validation, rollback and canary | Measured results and owner approval; remaining V2 production gates still apply |

W2 may conclude direct_archive or existing Linux journal is sufficient for now; then defer native backend without pretending implemented. If native Windows support required regardless of benchmark, record that product decision and select the backend on durability/maintenance evidence. Preserve default database for new runs until rollout approval; rollback to explicit direct/database only for new runs, keep readers and existing spool recovery alive. PR #1026 remains a compatibility workaround, not Windows journal implementation. This commit creates only the plan; no code, migration, deployment, dependency or existing PR changes.
