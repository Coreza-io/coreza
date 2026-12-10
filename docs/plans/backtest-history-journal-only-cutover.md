# Journal-only backtest history — remove legacy capture modes

**Status:** proposed implementation plan; documentation only. **Target:** dev. **Reviewed baseline:** `cebbcf993c6381da7102dd2380c2b99125734efa`. Related: [setup and env provisioning](backtest-history-setup-and-env-provisioning.md), [Windows W5 acceptance](backtest-history-windows-journal-w5-validation.md), [archive hardening](backtest-history-archive-pr1025-completion-and-hardening.md), [next performance optimization](backtest-next-performance-optimization.md).

## 1. Decision and scope

Standardize all newly captured persistent backtest execution history on the existing durable local journal + verified remote compressed archive. Remove the database detailed-history writer, direct remote archive writer, legacy journal mode alias and automatic fallback. Keep one platform-neutral journal contract with native Windows SQLite WAL and Linux file journal backends. Keep the existing per-workflow history ON/OFF setting; OFF means no detailed history, not a third storage mode. Keep ephemeral/preview runs and ordinary non-backtest execution behavior unchanged. Do not remove Supabase financial reporting, workflow parent records, orders/trades/equity, normal live/manual/scheduled run history, ownership leases, or archive infrastructure. No changes to strategy execution or data provider behavior.

Reference SNPS/CDNS benchmark: 7,488 strategy bars, 15,018 history rows, 190,540 node invocations, approximately 120 MiB raw. Execution after initialization: historical database 63.5459 s, direct archive 49.1019 s, initial SQLite 13.447 s, latest SQLite 10.402 s, history OFF 5.3048 s. Latest vs original 83.63% lower (6.11x speedup), but these are individual runs and subsequent optimizations contribute. Previous verified remote publication reached 15,018/15,018 events in 16 packs. Latest local capture all 15,018 durable, 121/121 batches, no failures; latest remote publication, exact financial parity and production fault/load acceptance not independently verified. Candle initialization remains ~40 s and is outside this change. Do not claim removing branches further speeds the hot path without measurement.

Target is no compatibility **writers** or fallback modes. Existing retained history formats and cleanup are a separate data-lifecycle issue. Prefer full retirement where safely possible, without indefinite dual capture implementations. No old history deletion, retention change or production DB mutation is authorized by this planning request. If owner explicitly elects no legacy read compatibility, retire old history via the approved scoped disposal/export procedure in R6, never silently delete it. V1 journal objects are not automatically obsolete just because database/direct writers are retired.

## 2. Current source and dependency map

Reviewed baseline:
- `coreza-backend/src/backtest/session/BacktestHistoryWriter.ts` (398 lines): old SQL detail writer, leased/nonleased batch RPCs, reservation and batch profiles, retries. Remove after all callers are converted.
- `history/DirectHistoryArchive.ts`: direct producer, active-user capacity, in-memory blocks, pack publication awaited, remote durability seal. Remove direct producer only. `ArchivePublisher.ts` is shared with journal worker.
- `history/HistoryArchiveConfig.ts`: ArchiveMode, ConfiguredMode, EffectiveMode, Admission union, database default, journal alias, unsupported platform fallback, Windows experimental opt-in. Simplify into journal config and platform validation; preserve quota/retention checks.
- `history/HistoryArchiveWorker.ts:38–180`: ArchiveActivation union, optional return from reserveBacktestJournal, direct producer branch, mode-based startup/readiness, existing recovery-only path. :315–479 handles packed and V1 legacy local journal publication. :514+ cleanup includes recover_abandoned_direct_history. Separate new-capture removal from historical recovery and reclamation.
- `BacktestSession.ts:182–200`: FULL capture currently falls back to BacktestHistoryWriter if no historySink. Remove fallback; require journal factory and exact source count for persistent FULL; no writer when OFF or ephemeral. :544+ actual history/durability metrics, :708/709, :920/921, :996+ failure/drain behavior depends on presence of factory. Simplify without weakening cancellation/final seal.
- `BacktestBarHistory.ts`: sinkMode default database, mode-specific missingDurableRows and metrics; expectedSourceEvents nullable today. Make source coverage mandatory for persistent journal capture. Keep archive metrics useful to background worker. `history/HistorySink.ts` is shared contract, not a legacy file.
- `history/LocalHistorySpool.ts`: existing backend labels linux_file, windows_file, sqlite_wal. Linux and SQLite are actual deployed implementations; check windows_file usage before pruning unused type. Do not rename actual labels arbitrarily.
- `workflow/WorkflowLifecycleService.ts:166–250`: reserves journal only if logHistory; opens open_direct_backtest_archive_v2 with p_direct derived from transport, otherwise open_direct_backtest; checks seal and terminalizes. `WorkflowRunRepository.ts:20–46`: finish_direct_backtest_journal vs finish_direct_backtest. The latter is necessary for OFF and used by journal SQL internally.
- `infra/jobQueue/jobQueueManager.ts`: startBacktest lease/nonlease entry, historySink optional, old start_backtest_history_run path. Trace callers across BacktestLifecycleAdapter, BacktestExecutor, session manager, direct and any queue paths. Do not leave an alternate persistent FULL path that silently omits journal admission.
- `WorkflowRunRepository.ts:189–215,282–300`: journal-aware history listing and clear routing. Inventory actual HTTP routes/controllers, UI hooks, history cursor/filter logic, parent/child cleanup and authorization tests before removing old readers. Ordinary workflow_runs rows and parent records still needed.
- `history/JournalDatabase.ts`: ArchiveRun.transport journal/direct, RPC union and schema type wrappers; keep shared RPCs. `HistoryReadService.ts` / `PackedHistoryRead.ts`: V1 and V2 read paths, owner checks, range checks, read cache invalidation. V2 direct and journal archives use same pack reader.
- `supabase/migrations/20261208070000_fence_backtest_history_writes.sql`, `20261208080000_direct_backtest_leases.sql`, `20261208090000_backtest_history_batch_limits.sql`, `20261209090000_backtest_history_archive.sql`: historical applied SQL; do not rewrite. Latest archive migration contains shared open/finish/claim/publish/cleanup plus transport-specific branches. Fresh schema and contract in setup/database-schema.sql and setup/database-contract.sql must align with final forward migration.
- `coreza-backend/scripts/test-backtest-history-config.ts`: old mode/fallback tests and TrustedInstaller regression; replace obsolete assertions with journal-only tests. Keep Windows native harness, journal/pack/codec benchmarks and workflowRunExecutionHistory tests. Search all repo files including generated types, package scripts, docs, fixtures, frontend, env, monitoring and deployment before deletion.

**Name trap:** direct backtest lease is synchronous workflow activation/ownership, NOT direct_archive history persistence. Keep open_direct_backtest, renew_direct_backtest, finish_direct_backtest and related lease reconciliation/recovery until explicit replacement proven. Likewise persistence: "database" in BacktestExecutor means financial/report persistence, not old history sink. Never perform global string replacement of database, direct or archive.

## 3. Target architecture and invariant

```mermaid
flowchart TD
    A[Backtest activation] --> B{Detailed history enabled?}
    B -->|No| O[Existing owner-fenced activation without history]
    B -->|Yes| R[Reserve journal and archive quota before execution]
    R --> P{Platform backend}
    P --> W[Windows SQLite WAL]
    P --> L[Linux durable filesystem journal]
    W --> E[Existing compiled or dynamic engine]
    L --> E
    O --> E
    E --> C{FULL capture?}
    C -->|Yes| J[Immutable rows and durable exact local seal]
    C -->|No| F[Financial report persistence]
    J --> F
    F --> T[Owner-fenced terminal status]
    J --> U[Independent recovery and archive worker after inactive seal]
    U --> V[Compress verify publish V2 pack]
    V --> K[Identity and coverage checked reclamation]
    V --> H[Existing authorized history reader]
```

Logical flow: actual reserve obtains a factory before execution, journal rows produced while engine runs; parent success requires complete local seal and persisted report. Worker must not publish an active run's unfinished prefix under current design. Remote archive availability independent of successful local completion. Full durability definition remains local_seal, not remote publication or host-loss guarantee. Retain atomic transactions, WAL FULL, Linux fsync/rename, exclusive spool ownership, limits, stable spool UUID, cancellation, independent source counts, verification and reclaim proof. No fallback to SQL, direct upload or in-memory success. Missing/unready journal rejects FULL before effects, or fails active capture with explicit incomplete state. History OFF continues without spool admission (global backend health may report degraded history); no silent downgrade from FULL. Unsupported native OS can run OFF if otherwise supported, or use supported Linux container. Native macOS FULL unavailable until an actual supported backend exists.

## 4. R1 — inventory, preconditions and cutover gate

Before modifying runtime, produce exact reference inventory and read-only audit in authorized project(s); no production credentials in docs. List all callers of retired writer classes, RPCs and config; check SQL dependencies via pg_depend and function definitions, grants/triggers, generated API schema, route/client contracts. Identify active backtest leases, old pending DB writes, direct archive capturing/unpublished segments, discarded objects awaiting cleanup, quota and reservations, local journal spools and pending runs, V1/V2 archived format counts, workflow_runs detail rows versus parent/manual/live/scheduled rows. Do not treat transport direct as all legacy or scope_snapshot historyJournal alone as sufficient to identify format. Read-only audit must prove what data exists before any retirement; none performed in this plan commit.

Complete original W5 gates (Windows native fault tests, Linux real supported filesystem run, recovered exact payload, financial parity, local cleanup, outages, repeated benchmark and memory/capacity). Include actual Windows and Linux installation preflight from setup plan before switching sole writer default. If W5 not yet pass, code can be developed behind unshipped cutover branch, but do not deploy removal or default switch. Coordinate maintenance: pause new persistent backtest activations, allow old runs to finish or safely cancel and reconcile via old version, drain verified archives/cleanup and inspect outstanding reservations. Stop old producers before SQL contract change. Record baseline commit, schema migration level, tested runtime, rollback package, retained spool directory/UUID and project; no secrets. Old deployment rollback is version rollback under controlled schema compatibility, not reintroducing runtime fallback. No destructive SQL until approved disposition and rollback decision.

## 5. R2 — remove database history capture

1. Trace all persistent FULL entry points. Introduce explicit type/contract for history disabled vs journal activation; avoid optional factory meaning database fallback. Reserve journal at activation before engine starts, propagate factory and immutable binding to session. Validate mismatch between requested and scope-returned history flag; fail safely if FULL lacks a valid reservation. No normal runtime admission bypass via queue/manual direct calls. Preview/ephemeral session does not persist detailed history; preserve intended public behavior.
2. Remove BacktestHistoryWriter import/constructor fallback in BacktestSession. Always count expectedSourceEvents independently from complete aligned warmup/strategy input for FULL. Retain observe/result serialization, exact immutable snapshots, both engines, failure handling, close/drain, cancellation and parent terminalization. Keep parent success fence on complete seal and exact count, including zero-event handling if valid under existing contract. Preserve expected/produced/submitted/local durable metrics.
3. Delete BacktestHistoryWriter.ts after zero consumers. Retire database writer-specific batch configuration, admission reservation, SQL request/retry telemetry and tests only after verifying shared archive/benchmark metric consumers. Do not remove generic memory bounds, byte caps, retry counts, observer metrics or archive reservation/quota enforcement. Keep generic backtest performance instrumentation and actual SQLite commit counters. Historical benchmark docs remain as historical evidence.
4. Remove runtime calls to write_backtest_history_batch and write_leased_backtest_history_batch where exclusively retired. Keep migration functions until R6 gate and retain ordinary workflow_runs writes. Audit start_backtest_history_run and related lease helpers; no drop until all legitimate OFF/legacy recovery consumers understood.

Exit: no new persistent bar-history rows through old SQL writer; FULL with missing journal fails closed before execution, OFF runs without journal, both engines and financial reports unchanged. No references to deleted class in active source.

## 6. R3 — remove direct archive capture

Remove DirectHistoryArchive.ts, reserveDirectHistoryArchive import/branch and producer-specific activeUsers/timer/backpressure logic. ArchiveActivation becomes journal-only and reservation returns definite activation or throws; no optional database return. Keep JournalActivation live getters (binding, sourceEvents, seal), release/close idempotency and ownership fences; avoid spreading getter values prematurely. Preserve stable spool ID (not random per run) and distinct generation. Keep archive compression/upload/verification entirely in independent worker. Keep ArchivePublisher, ArchivePack, HistoryChunkBuilder, HistoryCodec, JournalFormat, JournalRecovery, JournalStorage, LocalHistorySpool and both actual spool backends; delete only demonstrably unused direct-specific helpers/args after tracing all callers. Worker still archives inactive sealed runs and recovery prefixes; no change to active-archive scope in this PR.

Pass p_direct=false to existing open_direct_backtest_archive_v2 until a journal-only SQL API is introduced by R6. Retain shared claim/publish and finish functions; direct owner token argument in shared publisher may be removed only after SQL/consumer audit. Do not remove direct lease or archive cleanup merely by naming. Existing direct V2 packs remain readable through shared reader with no need for a new capture writer. Direct in-progress recovery can be retained as temporary maintenance-only code until drain/retirement proof. After gate, remove recover_abandoned_direct_history worker call/function/index if no remaining obligations. Direct discarded/unpublished object cleanup and quota release must complete or remain supported until retired. No reinterpretation of transport direct as journal: direct spool IDs are not local volume identities.

Exit: no direct_archive writer or new direct transport admission; journal V2 pack publication byte/decoded parity and remote coverage unchanged; existing authorized data disposition explicitly verified.

## 7. R4 — simplify configuration, health and activation lifecycle

Proposed final contract: one journal-only configuration object containing validated directory, UUID, capacity limits, quota, retention, cleanup policy, supported OS/backend, Windows maturity gate while needed. Retire ArchiveMode/ConfiguredMode/EffectiveMode unions, database default, journal alias, unsupported fallback selection. Remove BACKTEST_HISTORY_SINK, BACKTEST_HISTORY_UNSUPPORTED_FALLBACK, BACKTEST_HISTORY_BATCH_PROFILE and BACKTEST_HISTORY_ADMISSION from final active configuration, env and compose after confirming usage. These last two are old writer knobs, not journal batch profile limits. A temporary upgrade-time config translator may explicitly report and remove retired keys after confirmed provisioning; no runtime compatibility branch or automatic change in existing data. If stale env values conflict during cutover, surface actionable upgrade error, not silently ignore unsafe intent. Do not remove BACKTEST_HISTORY_WINDOWS_JOURNAL=experimental until W5 and explicit release approval; once supported, backend selection by platform only. Keep optional history OFF setting and no fallback.

Keep health endpoint stable or coordinate UI/monitoring clients: configured/effective label journal_archive (constant when appropriate), actual journalBackend linux_file/sqlite_wal, local_seal, readiness/reason, remoteCleanup and spoolRecovery distinct. Remove fallbackReason only after consumer updates or retain constant null telemetry without legacy mode logic. Health must report missing config, native dependency, unsafe path, unsupported FS/platform, locks, disk reserve, quota/backlog and remote errors accurately. A failing journal shouldn't block unrelated live trading or OFF if backend otherwise ready. Use explicit history unavailable state, not success. Local recovery/remote cleanup continue for already-bound spool even if new admission disabled by error, insofar as safe. Do not suppress unknown/missing spool signals.

Simplify WorkflowLifecycleService and WorkflowRunRepository using explicit FULL vs OFF path. Keep open_direct_backtest/renew_direct_backtest/finish_direct_backtest for OFF and shared lease protocol, and finish_direct_backtest_journal for FULL. Preserve parent/report commit checks, lease heartbeat, cancel precedence, retry idempotency, failure on unknown ownership and close in finally. Shared journal RPCs must not mark run success on missing/incomplete FULL seal. Keep all financial data SQL and ordinary histories. Update current API types and frontend history statuses if changed; no user-facing sink selection, history ON/OFF unchanged.

Exit: single writer path on supported platforms, no fallback, invalid config/unsupported platform explicit and independently testable. Old config tests replaced by journal-only, OFF, unsupported/missing config, native gate, quota and actual backend health assertions. Retain TrustedInstaller SID regression.

## 8. R5 — integrate setup and environment provisioning

The journal-only decision supersedes mode chooser and database/direct fallback portions of [setup plan](backtest-history-setup-and-env-provisioning.md), effective at gated cutover. Keep S1 env preservation and S2–S6 safe directory/ACL/UUID/validation design. Implement S1 before rollout: setup currently drops values for commented .env.example variables on rerun. Preserve existing spool path/UUID/limits/project binding/retention and unrelated credentials. Remove old sink/fallback/profile/admission keys only through explicit validated upgrade transform, not wholesale template rewrite. Existing installations using legacy modes need setup to provision journal before enabling FULL; do not force a destructive fresh spool if existing identity is missing. New spool randomUUID once, persistent protected provisioning marker, atomic env write, resumable interruptions, same user/UID as backend. Zero manual PowerShell commands on normal supported setup; use existing Windows security validator (no diagnostic regex extraction). No root drive/parent ACL changes or silent permissions bypass. Native addon smoke + real backend open/close preflight offline; active spool gets health check instead.

Final example for native Windows local setup (actual directory/ID generated):
```dotenv
BACKTEST_HISTORY_SPOOL_DIR=<validated-private-NTFS-directory>
BACKTEST_HISTORY_SPOOL_ID=<stable-uuid>
BACKTEST_HISTORY_MAX_SPOOL_BYTES=2147483648
BACKTEST_HISTORY_MAX_RUN_BYTES=536870912
BACKTEST_HISTORY_MIN_FREE_BYTES=268435456
BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES=4294967296
BACKTEST_HISTORY_ARCHIVE_CLEANUP=true
# BACKTEST_HISTORY_RETENTION_DAYS=7
# BACKTEST_HISTORY_WINDOWS_JOURNAL=experimental (until W5 release approval)
```
Limits illustrative and must respect actual disk/approved policy. Retention remains unset unless explicitly approved; cleanup/expiry semantics must be disclosed. No new mode selector; installer provisions journal on supported OS, reports readiness. If unable, explicit retry/correct path or choose installation without FULL support (history OFF at workflow level); never fallback to retired writer. Windows remains experimental until gate; unsupported OS guidance Linux Docker or OFF. Linux uses existing local supported filesystem and flock; Docker compose persistent /app/backtest-history, dedicated volume per spool/writer, stable UUID, correct UID and disk limits. Never reuse native Windows SQLite files as Linux file spool. Update root compose .env example/passthrough, backend template, setup.js/validate.js, launcher summary, docs/SETUP.md and deployment runbook. No requirement to manually edit journal env for normal supported installation. Setup does not silently apply DB migrations to existing projects; preserve current schema contract policy.

Exit: fresh install, existing manual journal, rerun/upgrade, interruption, active backend, invalid ACL, missing addon, wrong UUID, unsupported OS, Linux persistent volume all tested; no loss of pending history, no stale mode env configuration. Runtime health separately verified after launch.

## 9. R6 — retire legacy read/recovery and SQL safely

Separate writer removal from destructive data/schema cleanup. Default plan: preserve existing retained histories using shared V2 reader and only minimal read/cleanup compatibility needed until approved retirement. No legacy writers. User can explicitly choose no backward compatibility for old detail histories; document what will become inaccessible, scope of export/retention/disposal, and obtain approval before deletion. Never affect parent run, financial report, workflow version, live/manual/scheduled history, or valid journal archive. Existing V1 journal history may be legitimate and must be inventoried separately; do not remove V1 reader or archiveLegacy recovery unless no retained/pending V1 obligations or approved disposition.

Migration sequence:
- Inventory exact SQL dependencies and live callers, drain old versions and direct capture/recovery, verify archive object and reservation cleanup. Read-only report includes active leases, pending/unpublished, discarded/cleaned flags, reserved/stored quota, local_missing, archive error and ownership. Preserve evidence and backup/export if requested. If pending, block retirement or explicitly retain bounded maintenance-only code.
- Introduce journal-only activation RPC or constrain existing p_direct=false under forward migration; keep existing shared internal open/finish lease semantics. Update callers and generated types, privileges and setup schema/contract. Do not drop functions by name. Verify shared finish_direct_backtest_journal has direct-specific branches, claim/publish pack has direct lease branches, confirm cleanup has direct conditions; remove only if no legacy direct metadata obligations remain. Transport column/check/index can remain for historical rows; drop direct enum value/column only after approved disposition and all dependencies tested. Avoid risky rewrite for cosmetic cleanup; schema simplification conditional on evidence.
- Retire write_backtest_history_batch and write_leased_backtest_history_batch signatures and exclusively used old writer functions/indices/triggers after verifying no active callers/dependencies. Remove old child-row read/clear path only if explicit disposition approved and normal history/parent cleanup unaffected. Keep clear_backtest_journal, discard_deleted_backtest_journal, expiration and quota release, pack listing/locate, journal read authorization and verification. Keep archive segment/events tables as needed for formats still supported. No blanket delete from workflow_runs, no CASCADE drop without dependency audit, no storage prefix delete without scoped verified cleanup.
- Use **new forward migration(s)** (do not edit/remove applied migration history). Refresh setup/database-schema.sql and setup/database-contract.sql to final contract and regenerated types; validate clean install and existing project upgrade. Follow existing setup's explicit migration application policy. Service-role-only privileges/RLS/ownership, search_path and grants reviewed; no broad new grants or security definer bypass. Test migration in isolated Supabase project, verify exact RPC signatures and rollback procedure. No apply to user production without explicit authorization.
- Coordinated deployment: stop old producers, apply compatible additive changes first if needed, deploy journal-only runtime/setup, run health and FULL/OFF tests, then apply irreversible retirement only after verification and approval. If migration/removal fails, stop cutover; rollback version/config with same spool/UUID and compatible schema, continue recovery. Never restore a stale spool snapshot into active owner or resubmit old runs.

Exit: zero active old writer consumers; direct pending obligations resolved; retained data either readable or explicitly retired; only approved unused SQL removed; clean install and upgraded DB pass same contract. Keep historical docs explaining previous architectures; don't erase benchmark history.

## 10. R7 — verification and rollout

| Area | Acceptance |
|---|---|
| Build and static audit | Typecheck/build/test results documented; zero active imports of deleted writer classes; no mode branching/fallback configuration in final path |
| FULL compiled and dynamic | Exact source count, same immutable public results, local seal before parent success, 15,018 events reference and verified V2 readback |
| OFF and ephemeral | No detailed history writer or spool reservation; correct report behavior; no regression |
| Ownership/cancel | No stale lease write, correct status with cancellation and lost response, no success on incomplete seal |
| Financial parity | Exact same aligned dataset SHA-256 and controlled orders/trades/cash/positions/equity, metrics and fees/slippage; count/rounded return alone insufficient |
| Failure | Missing/unsafe spool, wrong UUID, low disk, failed commit, native addon missing, remote outage, process crash before/after commit/seal and reclaim, no silent downgrade |
| Archive | Exact remote coverage/hash, retry/idempotency, quota/expiry/clear races, local reclamation only after proof, retained legacy objects policy |
| Install | Windows and Linux fresh/rerun/upgrade, Docker persistent volume, valid generated env, no manual diagnostic commands |
| Other execution modes | Live/paper/manual/scheduled unaffected, ordinary workflow history and shared DB reporting untouched |
| Performance | >=5 controlled repeated trials FULL/OFF, median and p95 with caveat, no >5% median after-init regression without explanation/approval; separate candle fetch and remote completion; native Linux measured independently |
| Load/scale | Concurrent captures, bounded memory/disk, backlog and outage headroom; no assumed 1000-user capacity |

Use disposable test directories/isolated database; never run forced disk-full or destructive tests on user production. W5 gates remain mandatory before release. Test actual Windows and Linux journal implementations with same fixture, full reader and financial parity; no fallback masks test failure. Rollout readiness report records all executed commands, failures, open risks, approved data disposition and final default decision. History OFF remains available. No real-money or production destructive tests.

## 11. Delivery sequence and completion definition

| Phase | Deliverable | Gate |
|---|---|---|
| R1 | Dependency inventory, read-only data audit, W5 baseline | Safe cutover preconditions identified |
| R2 | Remove database writer and fallback | FULL strict journal factory, OFF works |
| R3 | Remove direct archive producer | Shared remote archive preserved |
| R4 | Journal-only config and lifecycle | No runtime mode selection or fallback |
| R5 | Setup/env provisioning (S1 first, S2–S6 reconciled) | Secure idempotent install and upgrade |
| R6 | Forward SQL/reader retirement | Explicit legacy data decision, drain, verified schema |
| R7 | Native fault/load/parity and rollout | All gates pass before sole-mode release |

R1/S1 and setup provisioning can precede R2–R4; develop removal in coordinated PRs with no broken intermediate release. R6 destructive portions last, only with explicit approval. Final target: one capture architecture, two supported platform backends, one common V2 archive pipeline, FULL/OFF only; no database/direct writer code or obsolete environment selection. Minimal legacy reader/maintenance compatibility is conditional on retained data, not permanent architecture. This plan changes no runtime code, database data/schema, env files, dependencies or deployed configuration. Actual live database inventory, W5 evidence and legacy history disposition remain outstanding. No permission to delete existing histories is inferred from the request to remove modes.
