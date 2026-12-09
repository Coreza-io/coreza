# Windows journal setup and validation

The default is `database`. Set both `BACKTEST_HISTORY_SINK=journal_archive` and `BACKTEST_HISTORY_WINDOWS_JOURNAL=experimental` for a native Windows trial. Use a dedicated directory on a fixed local NTFS volume, outside cloud-synced storage. Give the Windows backend account an inheritable Modify grant on the directory and files. Restrict the directory to that account, SYSTEM and trusted administrators. The path, ancestors and database files are checked at startup. Linux journals keep their original directory, ID and backend.

For a new empty test directory, generate a UUID once with `[guid]::NewGuid().ToString()` and keep it with that spool. Example trial values follow.

```dotenv
BACKTEST_HISTORY_SINK=journal_archive
BACKTEST_HISTORY_WINDOWS_JOURNAL=experimental
BACKTEST_HISTORY_SPOOL_DIR=C:/Coreza/backtest-history
BACKTEST_HISTORY_SPOOL_ID=<UUID saved when the spool was created>
BACKTEST_HISTORY_MAX_SPOOL_BYTES=2147483648
BACKTEST_HISTORY_MAX_RUN_BYTES=536870912
BACKTEST_HISTORY_MIN_FREE_BYTES=268435456
BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES=4294967296
```

Check `/health.backtestHistory` for `sqlite_wal`, `local_seal` and the separate recovery status. To roll back new runs, switch the sink to `database` or `direct_archive` and retain the original Windows spool and all its limits so the recovery worker can publish pending runs. Keep the Windows SQLite dependency installed on the recovery host.

## Local checks

Run these from `coreza-backend` in a clean checkout. Use a private NTFS test parent with permissions that inherit to new child directories and files. The fault harness creates its own disposable spool and uses synthetic rows. It checks competing ownership, restart after forced process exit with a committed prefix or final seal, exact recovery of an oversized frame, cancellation checkpoints, acknowledgement identity and coverage, capacity reserve and hard-link rejection.

```powershell
npx tsx --test scripts/test-backtest-history-config.ts
npx tsx scripts/test-backtest-history-windows.ts C:/Coreza/private-history-test
npx tsx scripts/benchmark-backtest-history-journal.ts C:/Coreza/private-history-test
```

For a real-payload local comparison, take a private snapshot of a fully sealed Linux capture from an isolated run before cleanup. Preserve `run.json`, `manifest.json` and the numbered `.sealed` blocks. Copy the fixture to a private directory on each test host. Use the same fixture for both backends.

```powershell
npx tsx scripts/benchmark-backtest-history-journal.ts C:/Coreza/private-history-test 7488 512 C:/Coreza/private-fixtures/reference-run
```

The optional fixture path replays the exact captured row frames and verifies a source digest against every recovered row. Timings include fixture reading and validation. Use controlled workflow runs for execution, financial completion, publication and UI latency. The SQLite allocation peak is sampled, and reusable pages are reported separately from physically occupied bytes. Commit time is included in append latency. Correlate capture with the worker's archive publication logs by run ID to measure pack encoding, storage upload, verification, RPC attempts and confirmed remote coverage.

## Acceptance still pending

No native Windows runtime tests, real fixture measurements or Supabase integration tests were run for this change. Verify installation and runtime on Windows Node 20 x64 and any ARM64 hosts in use. Record forced exit before commit and during reclamation, physical disk-full and checkpoint failures, controlled power-loss behavior and recovery from published-but-not-yet-removed runs.

On an isolated Supabase project, run the SNPS/CDNS reference at least five times per mode with the same graph and data. Record local seal, parent/report commit, verified remote publication, UI read latency, exact 15,018-event coverage and financial parity. Exercise remote outage and retry, clear and expiry, rollback recovery, tenant quotas, both execution engines and substantial backlogs. Keep the Windows setting experimental until these checks establish durability and performance on the intended hardware. [Acceptance criteria](backtest-history-windows-journal-w2-w5-implementation.md#7-w5--end-to-end-validation-and-acceptance)
