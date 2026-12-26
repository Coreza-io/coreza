# L5 journal replay and release boundaries

This implements the isolated recorded-outcome path from the [journal plan](live-market-l5-local-journal-and-supabase-storage.md) on the dev baseline `b71c1214`. No trading route is qualified. The new catalog requires migration `20261223090000` after the existing pack migration. Install the schema before backend readers, then upgrade the UI. Drain old processes before any replay. Keep the original [trial](live-market-l5-trial.md) for baseline comparisons.

## Ownership and consumers

| Path | Write and recovery owner | Read and retirement |
| --- | --- | --- |
| WorkflowExecutionService, queued jobs, scheduler, webhook, direct backtest | Existing job, lease and graph contracts | SQL roots and the existing backtest reader, retention and clear |
| WorkflowLifecycleService, StreamingLifecycleAdapter, workflowRunnerManager, WorkflowRunner | Ordinary Redis gate, random run ID, redisRunStorage and RunSyncService. Hash completion and XACK do not establish L1 recovery. | Inline SQL or #1119 marker hydration. Shadow is memory-only. Unlinked streams keep the existing 24-hour pruning. |
| Protected sync pass | Isolated Redis authority retains FULL, order, financial and source evidence | Existing protected SQL publication and retirement only |
| Recorded synthetic activation | One exclusive volume, one generation, one append at a time. SQL pins the owner, graph and revision. No ordinary runner or Redis pending record. | Private verified packs, signed summary snapshots, UUID lookup, transactional clear and retained removal manifest |
| Execution history, selected Output Data, historical graph | Workflow API checks scope and pinned version. Only published results are selectable. | Watermark polling for the journal, existing realtime paths for other runs |
| Dashboard, agent and workflow API | Owner-scoped counts and recent 50 include published packs. Agent and status lookup try SQL before the indexed journal locator. | Existing runs export retains its SQL response. `includeJournal=1` adds up to 50 recent summaries. Use the paged live-history API for full traversal. Financial reports remain separate. |

## Isolated replay protocol

Use a disposable loopback Supabase installation, a synthetic streaming workflow and sanitized simulated outcomes only. No shared or production project. The normal installer provisions an independent private directory only when `COREZA_SETUP_LIVE_HISTORY=experimental` is selected, with optional absolute `COREZA_SETUP_LIVE_HISTORY_DIR`. Preserve its provisioning record, volume and generated `LIVE_HISTORY_SPOOL_ID`. The backend requires both the ID and `LIVE_HISTORY_SPOOL_DIR`. For a standalone local environment the provisioning script accepts these same settings with `--create` for a new private directory or `--existing` for verification. Never reinitialize a missing expected volume.

The backend and `scripts/live-history/replay-journal.ts` take the same exclusive lock. Stop the other owner first. The script requires `L5_DISPOSABLE=synthetic-only`, the dedicated local backend environment and two arguments, the NDJSON file and the action. The first line is a registration with UUID fields `generation`, `spool`, `fence` and the existing `SourceBinding` in `source`. Use consumer group `synthetic`, the saved graph revision as a decimal string and the nil UUID for the version placeholder. SQL supplies the actual graph pin before event derivation. All later lines are trusted, already validated `LiveOutcome` records from a simulated source with canonical base64 for the exact result bytes. Preserve null and omitted results. Use matching graph counts and unique qualified source entry IDs.

- `claim` opens a new generation and records the supplied outcomes. Keep the registration and original inputs through reconciliation.
- `resume` requires the same registration and an intact volume. It can replay already-recorded bytes, or append a later input file. Conflicting results halt capture.
- `finish` uses the registration only. Invoke after independently confirming input coverage. It freezes the local cutoff, drains publication and closes the streaming activation. Retry an interrupted close with the same registration. Use the ordinary history clear action after settlement.
- The backend resumes archival and removal independently. It never resumes trading. Stop new claims for rollback and keep the migration, credentials, readers and owner available until obligations settle.

A receipt contains the scope digest, deterministic event and run IDs, decimal sequence, frame SHA-256, byte length and capture time. The 8 MiB frame includes a four-byte prefix and at most 64 KiB of header. Initial replay limits are 100,000 events per dedicated volume, 1,024 pending frames, 256 MiB pending, 384 MiB minimum free, five minutes maximum pending age and 4 GiB per owner remotely. A pack targets 4 MiB or 512 frames or five seconds, with a larger frame isolated. These are experimental bounds. Each pack stores one bounded UUID array with a GIN index for direct lookup. SQL row count follows pack count, while locator bytes still scale with event count. Ties spanning more than 50 candidate packs can exhaust the recent-read budget and return an error.

## Remaining gates

Only process restart with the original volume is in scope for evaluation. Linux requires local ext, XFS or Btrfs with flock and directory sync. Windows requires private fixed NTFS and the native SQLite worker. Neither is qualified. For reattachment, stop and fence the old owner, detach the volume and verify the original UUID and catalog continuity. No automatic takeover or fence replacement is implemented. Quarantine stale snapshots, missing source evidence or lost volumes. Never reconstruct variables, orders or execution effects from history.

Before any paper selection, integrate the actual qualified execution authority, pre-permit reservation, financial reconciliation, same-connection persistence proof, source coverage and verified ACK. Establish independent cleanup and retention limits for more than one generation per volume, and qualify abandoned claims and late uploads. Exercise schema upgrade and clean install, tenant and bucket isolation, interrupted writes and publication, mixed histories, stop and clear, and broker uncertainty. Compare identical traces across inline, #1119 and journal modes using the plan's latency, catch-up, capacity and cost criteria. No runtime evidence or release approval is recorded here.
