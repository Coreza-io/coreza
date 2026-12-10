# Automated backtest history journal provisioning in setup and environment files

**Status:** implementation plan only. **Target:** dev. **Reviewed baseline:** `f5fd38907375bcaaf93fd6c199696bf8f6c4d2ed` (merged PR #1029). Related: [Windows journal W5 validation](backtest-history-windows-journal-w5-validation.md), [Windows implementation plan](backtest-history-windows-journal-w2-w5-implementation.md), [next performance optimization](backtest-next-performance-optimization.md), [setup guide](../SETUP.md).

> **Journal-only cutover update:** The later [journal-only architecture plan](backtest-history-journal-only-cutover.md) supersedes this document's mode selection, database default, direct archive option and fallback-mode sections at the gated cutover. Keep S1 environment preservation, secure provisioning, stable spool identity, runtime validation and upgrade/recovery safeguards. Do not implement a new mode chooser for the journal-only target. Current runtime remains unchanged until the cutover and W5 gates pass.

## 1. Goal and scope

A user installing Coreza through setup.exe or `node setup/setup.js` should not have to manually run PowerShell commands to create a native Windows history journal, adjust its ACLs, generate a spool UUID, or edit all journal environment values. The installer should provision and validate a secure local spool when the user explicitly selects journal mode, and preserve existing configuration and pending history on reruns and upgrades.

The current Windows SQLite backend is experimental; retain database as the fresh-install default unless a separate rollout decision follows W5 evidence. Offer the optimized journal as a clear opt-in, not a silent switch. Linux native setup should support the existing filesystem journal with equivalent identity and permissions checks; Docker/cloud uses its own persistent-volume provisioning path. Direct archive remains an explicit alternative. No changes to trading logic, history coverage, storage formats, SQLite synchronous FULL, archive verification, security checks, database migration policy or retention of existing history. This plan does not approve production rollout or introduce new paid infrastructure.

The manually executed diagnostic that reads WindowsHistoryDirectory.ts, extracts the embedded PowerShell probe with a regex, replaces exit codes with exceptions and executes the scriptblock is **not** a provisioning step. It was used to debug HISTORY_SPOOL_UNSAFE_PATH; PR #1028 corrected the TrustedInstaller SID. Do not ship that source-extraction script in setup, bypass the check or ask ordinary users to run it. Reuse the real validator. PowerShell may be invoked internally on Windows.

## 2. Source audit and confirmed gap

- `installer/launcher/main.go:36–61,117–126`: setup.exe delegates to Node setup with inherited stdio; --setup-only and --start-only exist. Nonzero setup prevents launcher startup. Keep one setup implementation; do not duplicate provisioning in Go. Start-only must never mutate identity or permissions.
- `setup/setup.js:41–60`: checkPrerequisites -> installDependencies -> collectSupabaseCredentials -> generateEncryptionKey -> setupEnvironmentFiles -> runSupabaseCli -> checkAndStartRedis -> validateSetup -> completion. Insert journal selection/provisioning after dependencies and before publishing backend env; final validation after existing DB contract verification.
- `setup/setup.js:339–425`: backendValues merges existing values, but backendEnv replaces only uncommented assignment lines in .env.example. Every journal setting except BACKTEST_HISTORY_SINK is currently commented in the template. Thus a rerun can keep journal_archive mode but omit its spool path/UUID/limits/Windows opt-in/cleanup/recovery settings from the rewritten .env. This is a source-confirmed omission risk, not proof that a user's data was lost. Fix preservation before automating selection.
- `setup/validate.js` and `setup/setup.js:549–610`: existing validation checks required environment keys and DB contract; no journal-specific validation.
- `coreza-backend/.env.example:67–88`: database default; archive settings are optional comments. Root .env and market-stream env have different scopes. Never put backend spool config or secrets in VITE_*.
- `coreza-backend/src/backtest/session/history/HistoryArchiveConfig.ts`: authoritative mode/platform/positive limits/retention admission checks; journal alias, explicit unsupported platform fallback. Reuse rather than maintain a divergent setup validator.
- `WindowsHistoryDirectory.ts`: requires existing absolute canonical fixed NTFS directory, no links/reparse points, private ACL, trusted owner/ancestor chain, backend identity inheritable Modify grant, allowed files only (history.sqlite and -wal/-shm/-journal), no hard links or orphan sidecars. Calls real WindowsPowerShell internally. Correct TrustedInstaller SID from #1028 must be retained.
- `SqliteHistorySpool.ts:100–119`, `SqliteHistoryStore.ts:80–158`: checks native dependency, UUID and limits, verifies existing SQLite application/version and stored spool ID, obtains exclusive lock, creates metadata only on new spool. Use same backend opening path for validation; never directly edit spool metadata or open an active spool with a competing writer.
- `DurableHistoryJournal.ts`: Linux local ext2/3/4, XFS, Btrfs, private directory and owner, util-linux flock, persistent .owner/spool-id, exclusive ownership. `HistoryArchiveWorker.ts`: selects backend by platform, opens configured spool even in recovery-only rollback paths, scopes remote metadata by spool ID.
- `docker-compose.yml`: named backtest-history volume mounted at /app/backtest-history and explicit root environment passthrough. Native Windows host path must never be sent into Linux Docker container. Dockerfile/runtime ownership and flock installation must be validated.
- `docs/SETUP.md`: current install and existing-project schema contract; preserve fresh-install-only DB bootstrap behavior. No automatic repairs or migration replay.

## 3. Proposed setup flow

```mermaid
flowchart TD
    A[setup.exe or node setup/setup.js] --> B[Prerequisites and dependencies]
    B --> C[Read existing backend env and installation identity]
    C --> D{Existing spool configuration?}
    D -->|Yes| E[Preserve mode path UUID limits and recovery binding]
    D -->|No| F[Choose database or explicit optimized history opt-in]
    F --> G{Selected mode}
    G -->|database/direct archive| H[Validate selected settings]
    G -->|journal| I[Detect native Windows or Linux]
    I --> J[Choose private persistent directory]
    J --> K[Safe provisioning and existing identity verification]
    E --> K
    K --> L[Run shared backend preflight and close lock]
    L -->|Pass| H
    L -->|Fail| M[Actionable error; no destructive changes]
    H --> N[Safely persist backend env]
    N --> O[Existing Supabase contract and Redis checks]
    O --> P[Final validation and honest setup summary]
    P --> Q[Launch services; verify runtime health]
```

Diagram is logical: existing database-only installs with no retained spool skip journal preflight; retained spools in recovery-only mode still validate. Setup should not launch archive publication or write remote history metadata merely to probe a directory. New spool initialization may create local metadata and must be recoverable if setup is interrupted. Existing services must be stopped before offline spool validation/provisioning or env replacement that changes running configuration. If an active spool is detected, fail with stop-service instructions rather than killing the process or changing ACLs beneath it.

## 4. S1 — lossless environment handling (first PR)

Add focused env helper and tests; reuse runtime-compatible dotenv parsing/escaping or verified equivalent. Explicit allowlist of backend history keys:
- BACKTEST_HISTORY_SINK, BACKTEST_HISTORY_WINDOWS_JOURNAL, BACKTEST_HISTORY_UNSUPPORTED_FALLBACK
- BACKTEST_HISTORY_SPOOL_DIR, BACKTEST_HISTORY_SPOOL_ID
- BACKTEST_HISTORY_MAX_SPOOL_BYTES, BACKTEST_HISTORY_MAX_RUN_BYTES, BACKTEST_HISTORY_MIN_FREE_BYTES
- BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES, BACKTEST_HISTORY_ARCHIVE_CLEANUP, BACKTEST_HISTORY_RETENTION_DAYS
- Preserve existing history batch/admission and benchmark digest values as well; inspect full current template and runtime readers before implementation.

Preserve valid existing explicit assignments even when template lines are commented or absent. Do not use truthiness to conflate absent and explicitly empty values, false or 0; reject invalid according to runtime. Unset optional retention remains unset (not 7 days automatically). Handle quoted paths, spaces, Unicode, backslashes, CRLF/LF, comments, duplicate keys and environment override precedence; detect conflicting duplicates/overrides, do not silently choose a different identity. Never activate commented example placeholders. Preserve unrelated existing backend settings where safe and retain existing legacy Redis handling and encryption key. Avoid rewriting frontend and market-stream unrelated settings as part of this scoped fix. Do not print full env, credentials, tokens or secrets.

Use a temp file in same directory with private permissions (Windows ACL appropriate to secret file), validate rendered contents and atomically replace where supported; preserve previous file on failure, no plaintext backup copied into public directories or git. Use an installer lock / detect concurrent modification; no lost concurrent edits. Existing spool path/UUID/limits/retention/project binding must survive --setup-only, repeated setup, upgrade and rollback to database/direct archive. Never unset path/ID just because new capture mode changes. No automatic quota reset, purge, expiry or retention change. If env has missing/mismatched identity and nonempty spool, stop with recovery guidance; don't generate a new UUID to make it pass.

Acceptance: regression fixture with journal enabled and all values manually set in backend env, including commented template keys, survives setup render and repeat unchanged. Test rollback with pending spool, no enabled placeholder, valid false, explicit unset retention, paths containing spaces and #, secrets unchanged and never leaked. Validate actual emitted env with backend's loader.

## 5. S2 — mode selection and stable provisioning contract

For fresh native setup, prompt once: Database (default, no local history journal); optimized journal (Windows experimental / supported Linux); direct archive (remote publication before completion) if user chooses advanced settings. Noninteractive setup requires explicit mode opt-in or preserves existing choice; no new interactive blocker for existing automation. Existing installations preserve mode without reprompting unless user explicitly requests a change. Proposed setup flag or env override must be documented and deterministic; existing process environment conflicts should be surfaced. No implicit database fallback on provisioning error. Allow explicit user choice to keep database mode on new install; existing pending recovery stays configured.

New proposed module `setup/historyProvisioning.js` orchestrates selection, validated inputs and env staging. Use backend helper CLI (e.g. `coreza-backend/scripts/provision-backtest-history.ts`) launched with installed backend tooling using execFile/spawn argument array and a minimal environment; verify actual package scripts and availability. Reuse authoritative HistoryArchiveConfig, WindowsHistoryDirectory and LocalHistorySpool implementation. No regex extraction of TypeScript, no user values interpolated into shell/PowerShell source. Pass paths as literal arguments/env with explicit bounds, timeout and sanitized typed errors. For existing installation verify effective OS, path, identity and local binding; do not auto-migrate Windows SQLite files to Linux or vice versa. Bind installer-owned identity metadata outside the spool directory to canonical path, backend type and Supabase project reference, without secrets, so a changed project cannot accidentally archive prior project data; existing unmarked spools must be explicitly verified before adopting. Do not claim installer metadata replaces runtime ownership/fencing. Same volume reattached uses same ID.

Use node:crypto randomUUID() only when provisioning a genuinely new empty, exclusively claimed spool and no prior ID exists. Persist proposed identity before initializing spool, via a protected installer-owned provisioning record outside the spool (existing Windows validator rejects extra files). Use atomic durable write and explicit pending/complete state so crash between directory creation, SQLite initialization and env publication cannot orphan or regenerate identity. On rerun verify marker + path + project + actual spool ID. If setup cannot prove identity, stop and guide recovery; never automatically copy, delete, recreate, repair or rebind history. New empty directory with explicit preexisting valid UUID uses that UUID. If backend data remains after env loss, require supported offline identity recovery procedure (read-only inspection after service stop; no direct writes, no guessed UUID). Prevent two installers racing on the same directory; rely on exclusive backend lock plus setup provisioning lock. Do not remove existing .owner, WAL or sidecar files.

## 6. S3 — native Windows provisioning

Select a dedicated private directory on fixed local NTFS outside source checkout, temp, OneDrive/cloud sync, network paths or removable drive. Candidate per-user local application data location, e.g. a Coreza directory under LOCALAPPDATA, only if full ancestor and path validation passes. Do not assume every Windows profile path passes existing ancestor checks. Allow explicit custom absolute path; if no acceptable location, provide actionable error/choice without weakening validator or modifying arbitrary ancestors. Do not hardcode C:/Coreza for all installations.

Run under the same Windows account that will run backend; launcher uses inherited user identity. Use OS-provided current SID, never guess username, never grant Everyone/Users/Authenticated Users. Provision a newly installer-owned private directory with inheritable Modify for backend account, SYSTEM and trusted administrators as required, protected DACL (remove unsafe inherited ACEs on newly created directory only), trusted owner. Use literal path and SID, fixed WindowsPowerShell executable and bounded invocation. Prefer secure creation with final ACL applied at creation; otherwise provision under already verified trusted parent and minimize exposure, verify after creation. Validate ancestors and canonical path before any mutation, recheck after, reject junctions/reparse points/symlinks and path substitution. Do not recursively take ownership, alter root drive ACL, change profile directory permissions, disable UAC, elevate unnecessarily, or silently grant broad rights. If a new safe directory cannot be created without admin rights, let operator choose a suitable path; no automatic elevation. Existing custom directory: validation-only by default; refuse unsafe or nonempty unknown directories, explain issue. Repair only explicitly authorized installer-owned safe paths after stopping backend, with no broad ACL modifications. Do not relax trusted SID list or private file requirements. Preserve file ACLs and data on upgrades.

Verify better-sqlite3 native addon loads using backend's Node runtime and installed dependency (optional dependency install success alone is insufficient); memory smoke test and actual spool open/close via backend helper using exact UUID and limits. Retain exclusive lock and WAL FULL settings. Validate actual filesystem/disk reserve, directory contents/sidecars, stored application ID/version/spool ID, capacity. A missing binary or incompatible Node architecture should fail opt-in with clear remediation, not silently switch modes. Diagnostic probe remains internal startup validation; no manual Get-Content/regex/ScriptBlock procedure. Native Windows experimental flag remains explicit until W5 approval.

## 7. S4 — Linux and cloud deployment boundaries

Native Linux setup: verify supported filesystem ext2/3/4, XFS or Btrfs, util-linux flock, absolute canonical directory, correct backend UID, private 0700 directory/files, no symlinks and stable ID. Create only dedicated installer-owned directory, no blanket chmod/chown or sudo. Reuse existing Linux journal open/close and capacity checks. Unsupported filesystem -> actionable error, explicit alternative only.

Docker/cloud provisioning is not performed by native Windows setup; use mounted persistent Linux volume, correct container UID, same path (/app/backtest-history), stable UUID per volume, and deployment-specific sizing. Validate actual Docker runtime filesystem and flock, not host OS. One writer/spool; replicas have distinct persistent volumes and IDs. Document compose root .env passthrough and deployment provisioning commands separately; do not copy Windows flag/path into container. No ephemeral overlay or network filesystem workaround. Preserve volume on redeploy; warn about docker compose down -v and deleting unarchived history. No new infrastructure automation by default. Verify existing compose mapping and Dockerfile before any changes.

## 8. S5 — generated backend .env and configuration defaults

Keep `coreza-backend/.env.example` authoritative for supported modes and documentation. Proposed opt-in native Windows example (actual generated values):
```dotenv
BACKTEST_HISTORY_SINK=journal_archive
BACKTEST_HISTORY_WINDOWS_JOURNAL=experimental
BACKTEST_HISTORY_UNSUPPORTED_FALLBACK=none
BACKTEST_HISTORY_SPOOL_DIR=<validated private absolute path, safely encoded>
BACKTEST_HISTORY_SPOOL_ID=<persistent UUID generated once>
BACKTEST_HISTORY_MAX_SPOOL_BYTES=2147483648
BACKTEST_HISTORY_MAX_RUN_BYTES=536870912
BACKTEST_HISTORY_MIN_FREE_BYTES=268435456
BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES=4294967296
BACKTEST_HISTORY_ARCHIVE_CLEANUP=true
# BACKTEST_HISTORY_RETENTION_DAYS=7
```
Values are proposed local starter limits from existing Windows trial documentation, not guaranteed capacity or approved global policy. Check actual free space and reserve; require positive safe integers, max run <= max spool, minimum valid block capacity and runtime quota constraints. Show limits to user, preserve overrides; choose smaller or larger only explicitly. Archive cleanup enables recovery/expiry machinery; disclose impact, respect existing choice and only enable automatically for newly opted-in setup with explained policy. Seven-day retention is an example, not automatic deletion policy; prompt/explicit configuration needed, preserve unset semantics. Linux journal uses equivalent keys without Windows experimental opt-in; direct archive needs remote quota/run limits and optional approved retention/cleanup, not a new spool unless recovery is already configured. Database no new spool required; preserve all recovery settings if present. Keep current default database. Never enable fallback silently. Update template comments and SETUP.md with fresh/upgrade/rollback examples; no actual UUIDs or credentials in repository. Validate environment override behavior of actual backend config. No migration changes from this plan.

## 9. S6 — validation, launcher and recovery UX

Both setup/setup.js validateSetup and standalone setup/validate.js should call shared config checks, with explicit offline spool preflight mode where service stopped. For active backend, read health endpoint rather than acquire competing spool lock; distinguish configured vs effective sink, journal backend, durabilityMode, readiness, spoolRecovery and remoteCleanup. Health response is runtime evidence only when queried from actual backend; offline setup must say local provisioning verified, backend health pending startup. Do not report remote archive readiness solely from local SQLite test. Existing database contract verification remains mandatory; confirm required archive metadata/functions/schema and bucket setup are already included via existing contract, document missing requirements instead of silently repairing. Setup success summary displays selected history mode, backend expected, private path (local console only), ID preserved/generated, configured capacities, recovery and runtime health status. No secret output.

setup.exe currently delegates to Node and fails on nonzero; reuse existing behavior. Consider bounded post-launch health check with actual configured backend port and clear result if startup not ready (no hidden retries, no accidental unrelated service match). --setup-only does not launch services; --start-only reads existing settings and backend startup validates without provisioning. On unsupported OS, permissions failure, missing addon, invalid/missing UUID, locked spool, disk reserve violation, unknown project/identity, return actionable typed error and preserve all prior data/config. No automatic archive cleanup, no destructive repair, no fallback behind user's back. If failure after creation of new spool, leave safely resumable pending record. Provide upgrade instructions for currently manually configured Windows spool, no need to rerun prior diagnostic script. Document stop-backend, preserve volume+UUID, rerun setup, health checks, explicit rollback and recovery-only behavior. Existing manual setup remains supported.

## 10. Test plan and acceptance gates

Use unit tests for env rendering, policy, input validation and provisioning state machine; inject filesystem/command adapters for error cases, real native platform integration on disposable dedicated spools for OS guarantees. No tests against user's actual journal or production archive. Test both setup.exe and direct Node entry, actual installed Node version/ABI (Windows x64 and supported ARM64 where applicable), Linux Docker actual volume. No destructive production migration.

| Scenario | Required result |
|---|---|
| Fresh default database | No journal provisioning, no manual PowerShell |
| Fresh opted-in Windows | Secure private NTFS path, valid persistent UUID, addon smoke, backend opens sqlite_wal/local_seal |
| Fresh opted-in Linux | Supported filesystem, private ownership, flock, backend opens Linux journal |
| Existing manual journal env | Preserve exact path/UUID/mode/limits/retention; no permission change |
| Repeat setup / upgrade | Same identity, no data loss, all formerly commented env values retained |
| Rollback with pending history | New runs use chosen mode; original spool still recoverable |
| Crash during provisioning or env write | Resume same identity, old env intact or valid new env, no orphan silently overwritten |
| Existing spool + missing or different UUID | Refuse, preserve data, guide verified offline recovery |
| Project switch / backend type change | No silent archive rebinding or platform migration |
| Two setup instances / active backend | No competing writers, no changes beneath active spool |
| Untrusted ACL, ancestor, link/junction, hardlink, orphan sidecar, wrong filesystem | Reject, no security bypass or parent ACL rewrite |
| Paths with spaces, Unicode, #, CRLF | Correct literal path and env round-trip |
| Missing native addon / wrong ABI / low disk / unsupported OS | Clear failure or explicit alternative; no silent fallback |
| --setup-only / --start-only | Accurate setup state; start-only non-mutating |
| Docker persistent volume restart | Same ID, recovery, no Windows paths in Linux |
| Remote archive outage and restart | Previously committed records retained; verified publication before reclaim |
| Full reference backtest | 15,018 expected/durable/reconstructed events; matching aligned dataset and financial outputs |

Acceptance: normal opted-in fresh Windows setup requires zero user-entered PowerShell commands and no manual journal env editing; the existing security validator remains authoritative. Reinstall/upgrade/rollback preserve pending history and identity. Automated env regression test passes. Runtime health shows actual expected mode, backend and durability, separately reports remote recovery. Run W5 crash/power-loss/host failure model, exact readback, financial parity and repeated benchmark requirements before changing default or declaring Windows production-ready. Document tests actually executed vs pending. No guarantees of identical cloud performance based on local benchmark.

## 11. Delivery sequence

| PR | Scope | Exit gate |
|---|---|---|
| S1 | Environment preservation and regression tests | Existing journal config survives setup |
| S2 | Shared selection/provisioning identity contract | Safe idempotent setup, restart interruption tests |
| S3 | Windows directory ACL and SQLite preflight | Real Windows opted-in setup, security/fault tests |
| S4 | Native Linux and Docker deployment validation | Persistent supported volume/ownership checks |
| S5 | Template, env defaults and setup validation | Generated env matches runtime config, no override loss |
| S6 | Launcher UX, docs, end-to-end acceptance | Zero manual diagnostic commands, recovery and W5 gates |

Suggested first implement S1 before provisioning features. S2/S3/S5 may ship together after S1 to provide a usable Windows setup. S4 cloud-specific work can follow separately. No changes to runtime or environment files were made by this plan commit. Decisions requiring owner approval: journal default after W5, preferred native directory policy, explicit retention/cleanup policy, quota sizes, project binding adoption procedure and cloud sizing. Native Windows support remains experimental; automatic provisioning is not proof of production durability.
