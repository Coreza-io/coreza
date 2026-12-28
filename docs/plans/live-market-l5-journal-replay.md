# L5 journal replay and release boundaries

The isolated recorded-outcome and protected execution paths implement parts of the [journal plan](live-market-l5-local-journal-and-supabase-storage.md) on the dev baseline `b71c1214`. No trading route is qualified. The new catalog requires migration `20261223090000` after the existing pack migration. Install the schema before backend readers, then upgrade the UI. Drain old processes before any replay. Keep the original [trial](live-market-l5-trial.md) for baseline comparisons.

## Ownership and consumers

| Path | Write and recovery owner | Read and retirement |
| --- | --- | --- |
| WorkflowExecutionService, queued jobs, scheduler, webhook, direct backtest | Existing job, lease and graph contracts | SQL roots and the existing backtest reader, retention and clear |
| WorkflowLifecycleService, StreamingLifecycleAdapter, workflowRunnerManager, WorkflowRunner | The ordinary Redis gate owns producer and consumer startup. Enrolled activations reserve the journal before execution and use deterministic run IDs. Other activations use redisRunStorage and RunSyncService. | Enrolled activations publish verified Storage packs. Existing SQL results and #1119 markers remain readable during the drain. Unlinked streams keep the existing 24-hour pruning. |
| Protected sync pass | Isolated Redis authority retains FULL, order, financial and source evidence. An enrolled journal reserves the event before admission and retains the exact terminal frame. | Existing SQL publication, or verified journal publication for a new enrolled activation. The protected authority controls retirement. |
| Recorded synthetic activation | One exclusive volume, one generation, one append at a time. SQL pins the owner, graph and revision. No ordinary runner or Redis pending record. | Private verified packs, signed summary snapshots, UUID lookup, transactional clear and retained removal manifest |
| Stale job recovery and loop cleanup | WorkflowRecoveryService and BullMQ own SQL roots that can remain queued or running. Protected execution owns its active delivery in Redis and excludes Loop from the supported graph profile. | Archive summaries represent terminal outcomes only. They do not drive job recovery or loop state cleanup. |
| Backtest history worker and direct SQL sinks | BacktestHistoryWorker, HistorySink and JournalDatabase own backtest roots and archived child results. | Existing backtest archive, detail, replay and retention contracts. Dashboard excludes backtest children. |
| Live history shadow | The comparison observer samples already validated ordinary outcomes. | Benchmark evidence stays separate from published history and gives no source ACK or cleanup authority. |
| Execution history, selected Output Data, historical graph | Workflow API checks scope and pinned version. Only published results are selectable. | Watermark polling for the journal, existing realtime paths for other runs |
| Dashboard, agent and workflow API | Owner-scoped counts and recent 50 include published packs. Agent and status lookup try SQL before the indexed journal locator. | The existing runs API retains its response, with up to 50 recent journal summaries on `includeJournal=1`. The versioned export traverses SQL and archived results. Financial reports remain separate. |

## Isolated replay protocol

Use a disposable loopback Supabase installation, a synthetic streaming workflow and sanitized simulated outcomes only. No shared or production project. The normal installer provisions an independent private directory only when `COREZA_SETUP_LIVE_HISTORY=experimental` is selected, with optional absolute `COREZA_SETUP_LIVE_HISTORY_DIR`. Preserve its provisioning record, volume and generated `LIVE_HISTORY_SPOOL_ID`. The backend requires both the ID and `LIVE_HISTORY_SPOOL_DIR`. For a standalone local environment the provisioning script accepts these same settings with `--create` for a new private directory or `--existing` for verification. Never reinitialize a missing expected volume.

The backend and `scripts/live-history/replay-journal.ts` take the same exclusive lock. Stop the other owner first. The script requires `L5_DISPOSABLE=synthetic-only`, the dedicated local backend environment and two arguments, the NDJSON file and the action. The first line is a registration with UUID fields `generation`, `spool`, `fence` and the existing `SourceBinding` in `source`. Use consumer group `synthetic`, the saved graph revision as a decimal string and the nil UUID for the version placeholder. SQL supplies the actual graph pin before event derivation. All later lines are trusted, already validated `LiveOutcome` records from a simulated source with canonical base64 for the exact result bytes. Preserve null and omitted results. Use matching graph counts and unique qualified source entry IDs.

- `claim` opens a new generation and records the supplied outcomes. Keep the registration and original inputs through reconciliation.
- `resume` requires the same registration and an intact volume. It can replay already-recorded bytes, or append a later input file. If interrupted after reserving an entry, supply its original outcome before any new entry. Conflicting results halt capture.
- `finish` uses the registration only. Invoke after independently confirming input coverage. An unresolved reservation blocks finish. It freezes the local cutoff, drains publication and closes the streaming activation. Retry an interrupted close with the same registration. Use the ordinary history clear action after settlement.
- The backend resumes archival and removal independently. It never resumes trading. Stop new claims for rollback and keep the migration, credentials, readers and owner available until obligations settle.

Before appending a new result, replay reserves capacity for one maximum-size frame and persists the exact source entry, event ID, run ID, next sequence and fence. The same transaction replaces that reservation with the terminal frame and receipt. A receipt contains the scope digest, deterministic event and run IDs, decimal sequence, frame SHA-256, byte length and capture time. The 8 MiB frame includes a four-byte prefix and at most 64 KiB of header. Initial replay limits are 100,000 events per dedicated volume, 1,024 pending frames, 256 MiB pending, 384 MiB minimum free, and five minutes maximum pending age. Supabase Storage provider limits still apply. A pack targets 4 MiB or 512 frames or five seconds, with a larger frame isolated. These are experimental bounds. Each pack stores one bounded UUID array with a GIN index for direct lookup. SQL row count follows pack count, while locator bytes still scale with event count. The Dashboard ranks packs by their newest start time and highest run UUID at that time, so at most 50 pack indexes are needed even on ties. Paging through live history keeps the selected snapshot until refresh or a filter or sort change.

## Opt-in ordinary paper and live streaming

Provision the live journal and set `LIVE_ORDINARY_JOURNAL=true` before starting
the backend. This enrolls new reporting-linked streaming activations on a
dedicated market Redis route that supports local AOF confirmation. Qualify
with an explicitly selected paper account before any separate decision to
enable real-money trading. One activation owns the volume at a time, and a completed
ordinary activation can release the volume after the archive and SQL stop
checks pass. Startup verifies the persisted graph and the Redis connection
before the gate opens.

The ordinary runner reserves local disk before executing a valid delivery and
uses the journal's deterministic run ID. The Redis activation gate admits
one reservation while open and holds its receipt through XACK. The runner
checks pending delivery ownership before execution and again inside the ACK
script. It clears the gate obligation after local AOF confirmation on the
reader connection. The gate runs on the cache connection, so the reader's
AOF confirmation covers the market stream only.
A failed or ambiguous execution or ACK stops the activation and preserves
available evidence for reconciliation. The ordinary runner does not reopen a
recovered execution session or repeat an unconfirmed broker action. It lacks
the isolated broker authority's independent order reconciliation. The archive
can resume from locally committed frames after restart.

The Dashboard, paged live history, run detail and export use the journal
catalog for enrolled activations. Older live SQL results still use the
existing reads. The `legacy_drain` health mode reports the PostgreSQL pack
worker while it drains already tagged results. Retire the PostgreSQL pack
tables after the coordination and drain procedure in [Setup](../SETUP.md).

## Protected execution with journal history

Enroll a fresh isolated ownership manifest with one `ordered_synthetic_v2` source. Add a `history` entry to that source's manifest scope with UUIDs for `generation`, `spool` and `fence`. The spool UUID must match `LIVE_HISTORY_SPOOL_ID`. Use the actual pinned workflow version in the protected source. The enrolled manifest digest binds this choice across initialization, producer control, execution, ACK, recovery and reporting.

Start the journal in the backend process that owns the protected sessions. Use `WorkflowRunnerManager.initializeIsolatedStrategy` to claim reporting and bind the journal before opening the producer. Configure protected reporting and recovery through `RunSyncService.start`, using the existing independent approvals. `stepIsolatedStrategy` reserves local capacity before the durable Redis permit. It stores the exact FULL bytes before attaching the receipt to the terminal Redis record. The protected ACK session checks the receipt and reaffirms the terminal record with the existing Redis durability barrier before ACK. The reporting pass waits for verified pack publication before recording publication in Redis. Inline FULL stays available where the Redis authority requires it.

Stop with `WorkflowRunnerManager.stopIsolatedStrategy`. The clean source seal checks admitted and acknowledged delivery coverage separately from the archive sequence and closes journal admission. The archive worker drains through the recorded cutoff. Independently approved terminal disposition waits for journal settlement and the Redis reporting receipts before protected SQL retirement. Keep the protected reporting pass running through stop. A missing publication receipt keeps retirement and clear pending. Recovery of an executing event whose terminal proof is missing preserves the evidence and uses protected reconciliation. Use the same volume and enrolled manifest for recovery. The isolated execution authority supports bounded graphs and simulated order submission.

## Export

Send `POST /workflows/:workflowId/runs/export` with optional `from` and `to` timestamps. Follow the returned `cursor` until it is null. The export returns SQL pages first and then archived pages. Archive pages retain each generation's published cutoff and clear epoch. SQL pages use the existing timestamp and ID ordering with an upper time bound. An older SQL result inserted during the export can still affect those pages.

## Remaining gates

Only process restart with the original volume is in scope for evaluation. Linux requires local ext, XFS or Btrfs with flock and directory sync. Windows requires private fixed NTFS and the native SQLite worker. Neither is qualified. For reattachment, stop and fence the old owner, detach the volume and verify the original UUID and catalog continuity. No automatic takeover or fence replacement is implemented. Quarantine stale snapshots, missing source evidence or lost volumes. Never reconstruct variables, orders or execution effects from history.

Before any paper selection, qualify admission, reconciliation, durability, source coverage and ACK with the intended broker and Redis deployment. Ordinary live and paper startup still lack a protected enrollment provider, and financial SQL retirement remains subject to the protected lifecycle. Establish independent cleanup and retention limits for more than one generation per volume, and qualify abandoned claims and late uploads. See the [qualification record](live-market-l5-qualification.md) for the isolated catalog checks and codec comparison. The release gates still require Storage HTTP and disk failure tests, protected execution recovery, browser parity and measurements against the intended deployment budgets.
