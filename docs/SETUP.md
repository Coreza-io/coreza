# Installing and upgrading Coreza

Run `node setup/setup.js --wizard` from the repository root for interactive hosted
setup. Use `node setup/setup.js` for terminal setup and maintenance, or
`setup.exe --setup-only` on Windows. Install Node.js, npm and [Redis](redis.md), and use a
terminal with browser and network access for the wizard. Setup uses Supabase
CLI **3.0.0**, an explicit remote target and the existing encryption key when
one is configured.

### Install dependencies

The wizard begins with **Install dependencies**, then moves through
**Install Redis**, **Connect Supabase**, and **Finish setup**. Account connection,
project selection and database configuration (including migrations and verification)
are internal stages of **Connect Supabase**, not separate navigation items. The first step checks prerequisites (including the pinned
Supabase CLI) and installs the frontend, backend and market-stream npm
dependencies in order. Its progress meter counts completed tasks out of four,
not elapsed time or individual npm packages. A task is marked done only after
its check or installation succeeds. A failure leaves the wizard on the
dependency step with the error; cancellation stops advancing once any current
npm operation returns. Detailed npm output remains in the terminal.
The optional native browser-login bridge is installed, if needed, during the
subsequent Supabase authentication step.

### Connect Supabase in your browser

The wizard directly starts the **Supabase CLI browser login** flow without an
authentication-method dropdown. Approve creating a temporary PAT with broad
account access, subject to your Supabase roles. Declining stops setup without
starting CLI authentication. Use an explicitly selected scoped manual PAT if it
can perform the required operations.

Click **Sign in to Supabase** in the wizard, authorize the login in the new tab,
and paste the verification code into the masked wizard field. Click **Verify and
continue**. The official pinned CLI still performs authentication and stores the
PAT in its isolated home; the optional setup-only node-pty 1.1.0 bridge supplies
its interactive terminal. The browser receives only the validated official login
URL and never receives the PAT. Login has a five-minute limit. If the bridge is
unavailable, stop and rerun with `COREZA_SETUP_SUPABASE_AUTH_MODE=cli-terminal`,
open the link printed in the terminal and paste the code there. Manual PAT
remains available through explicit configuration.
Windows/macOS/Linux native bridge behaviour requires live validation; optional
native dependency installation failure does not disable terminal/PAT/OAuth setup.

Select an existing project and supply its current postgres password. Setup
checks the project and its database before saving the selection. If you select
an unused project, the wizard asks whether to apply the initial Coreza schema.
For a new project,
review the organization, region, plan, default compute and possible charges
before approving. Choose and confirm a strong password and save it in your
password manager. Existing bindings and pending provisioning records are
resumed before setup offers any new target.

The CLI login uses POSIX owner-only files on Linux/macOS and a protected
current-user ACL under local AppData on Windows. On an unsupported terminal
or when the private directory cannot be verified, use explicit manual PAT mode. The
CLI login flow still needs live validation on Windows, macOS and Linux.
Windows detailed history uses experimental fixed NTFS support. On Intel and
Apple Silicon macOS, keep detailed history off or use a supported Linux
container. Linux detailed history requires a supported local filesystem
and `flock`.

### Authentication modes and precedence

Set `COREZA_SETUP_SUPABASE_AUTH_MODE=cli`, `cli-terminal`, `pat` or `oauth` to select an
authentication mode explicitly. A `SUPABASE_ACCESS_TOKEN` supplied in the shell
or `--replace-supabase-token` selects PAT and conflicts with an explicit CLI or
OAuth mode. Without an explicit mode or supplied PAT, the wizard uses browser
CLI login, including when a saved PAT or OAuth grant exists. Saved credentials
are not automatically selected or deleted. Terminal setup retains its existing
supplied/saved PAT or saved OAuth precedence. Browser CLI login requires
`--wizard`; terminal CLI login also requires an interactive terminal.

Advanced authentication modes are not displayed in the normal wizard. To use
one, set the environment variable before starting setup. For example, in
PowerShell (set the value to `pat` or `oauth` for those modes):

```powershell
$env:COREZA_SETUP_SUPABASE_AUTH_MODE = "cli-terminal"
node setup/setup.js --wizard
Remove-Item Env:COREZA_SETUP_SUPABASE_AUTH_MODE
```

In a POSIX shell use `COREZA_SETUP_SUPABASE_AUTH_MODE=cli-terminal node setup/setup.js --wizard`.
A failed browser login stops setup with fallback instructions rather than
showing the old method selector or repeatedly retrying. Preserve the existing
provisioning records when restarting.

Custom OAuth uses the organization and projects covered by the authorized
grant. Set `COREZA_SETUP_SUPABASE_AUTH_MODE=oauth` before running the wizard and follow the
[OAuth broker instructions](../services/supabase-oauth-broker/README.md) to
configure the local app or a trusted hosted HTTPS broker.

### Automatic and Advanced setup

The browser wizard obtains setup authorization through CLI login and offers
existing/new project selection. In terminal setup, choose **Automatic** at the
prompt or set `COREZA_SETUP_SUPABASE_MODE=automatic` and supply a PAT.
For a new project, provide a database password you choose. Coreza requires at least 12 characters and
three of uppercase, lowercase, number and symbol for a new password. The wizard
asks you to confirm a password entered interactively. You choose an organization
and a currently available region. Setup asks before creating an organization,
project, or missing modern API key. It waits for project services, retrieves the
keys, and runs the same database and environment verification as Advanced setup.

Use the dashboard to verify available quota and project costs. The API exposes
the organization's plan and supported regions, while availability and the
smallest default compute do not establish the final price. Setup requests the
smallest default compute and keeps the organization's current plan. A result
with zero visible organizations can also indicate limited token scope.

**Advanced** is the terminal maintenance path for a configured project. Supply the existing project ref
or hosted URL, publishable and secret keys, PAT, and current database password.
If a project was confirmed by Automatic setup but key discovery is unavailable,
use `COREZA_SETUP_SUPABASE_MODE=advanced` to supply keys for that same project.

For noninteractive Automatic setup, supply `SUPABASE_ACCESS_TOKEN` and
`SUPABASE_DB_PASSWORD` through a trusted secret source. A matching private setup
file can resume a previous invocation. Set the following in the setup process:

| Variable | Value |
| --- | --- |
| `COREZA_SETUP_SUPABASE_MODE` | `automatic` |
| `COREZA_SETUP_ORG_SLUG` | A visible organization slug. |
| `COREZA_SETUP_ORG_NAME` | Name for a new organization. Use this in place of the slug. |
| `COREZA_SETUP_PROJECT_NAME` | Project name, default `Coreza`. |
| `COREZA_SETUP_REGION` | A region code available to the organization. |
| `COREZA_SETUP_APPROVE_CREATE` | `true` to authorize the supplied creation inputs, including any required modern keys. |
| `COREZA_SETUP_APPROVE_COST` | `dashboard-verified` after reviewing quota and pricing. |

Use a PAT with the fewest permissions that work for the selected organization
and project. Automatic setup needs organization and project discovery, project
creation, health and secret-key reads, and writes for missing keys. Organization
creation requires its own account permission. A token restricted to one project
cannot create or access a different project. If supported scopes are insufficient,
use Advanced for a manually created project or explicitly provide a suitable PAT
after reviewing its access. The provider documents [PAT permissions](https://supabase.com/docs/guides/platform/personal-access-tokens)
and the [Management API](https://supabase.com/docs/reference/api/introduction).

For an existing project, Advanced setup checks the selected project's
read-only SQL endpoint, database contract, migration history and (when present)
encrypted credential inventory before requesting runtime credentials. A successful
browser login or organization listing alone is not sufficient. The Management
API [read-only query endpoint](https://supabase.com/docs/reference/api/v1-read-only-query)
requires the fine-grained PAT permission `database_read` (Database read) or
OAuth scope `database:read`, and access to the selected project. The account
role must also permit the required reads.

On HTTP 401 or 403, the interactive existing-project wizard offers up to two
recovery attempts: sign in again using the correct account (when using CLI
login), enter a new PAT in masked input, or stop. The project reference,
existing runtime keys, database password and encryption key are retained.
A PAT must be scoped to the same project and have any additional permissions
required for CLI linking and setup. Only known permission identifiers from
provider error responses are displayed; raw error bodies are never shown.
Revoke any CLI-generated tokens named in the terminal after setup or failure.

Explicit process PATs, OAuth grants, unattended runs and automatic provisioning
do not switch authorization silently. For these modes, or if authorization
changes later during setup, correct the token/role and rerun with the same
project. No database privilege, RLS or encryption check is bypassed. A 403
without permission identifiers may still mean project scope, role or database
access is insufficient; retrying does not grant missing privileges.

The browser wizard is the recommended interactive installer. Terminal automatic
provisioning remains explicit; cross-platform and restart verification remain
release gates. See the [release gates](plans/supabase-automated-setup-remaining-phases.md#9-verification-and-release-gates).

The installer hides credential input. For noninteractive setup, supply missing
values through the process environment or the optional root `.env.setup.local`.
Setup stops if frontend, backend, market-stream, local setup, or CLI link
settings point to different hosted projects. Review and align those settings
before rerunning the installer. Setup prepares the service env files in memory
and publishes them only after the database contract passes. The archive contract
is required for a freshly bootstrapped database, a configured history spool,
or `BACKTEST_HISTORY_ARCHIVE_CLEANUP=true`, including cleanup without a spool.

### Advanced environment variable reference

The recommended browser wizard obtains these values automatically or prompts
for the database password. You do not need to manually collect API keys or
create a PAT for normal wizard installation. The following reference is for
manual/headless setup and maintenance only. Replace `YOUR_PROJECT_REF` in
dashboard links with your project reference.

| Variable | Where it is used | Required format / notes | Where to get it |
| --- | --- | --- | --- |
| `VITE_SUPABASE_URL` / `SUPABASE_URL` | Frontend + backend runtime | `https://<project-ref>.supabase.co` | [Project Settings → General](https://supabase.com/dashboard/project/YOUR_PROJECT_REF/settings/general): use the project reference to form the hosted project URL. |
| `VITE_SUPABASE_PROJECT_ID` / `SUPABASE_PROJECT_ID` | Frontend + backend + setup | Derived from Supabase URL project ref | [Project Settings → General](https://supabase.com/dashboard/project/YOUR_PROJECT_REF/settings/general): copy the Project ID/reference. |
| `VITE_SUPABASE_PUBLISHABLE_KEY` / `SUPABASE_PUBLISHABLE_KEY` | Frontend + backend runtime | Must start with `sb_publishable_` | [Project Settings → API Keys](https://supabase.com/dashboard/project/YOUR_PROJECT_REF/settings/api-keys): copy the Publishable key. |
| `SUPABASE_SECRET_KEY` | Backend + market-stream runtime | Secret key (backend-only; no prefix requirement) | [Project Settings → API Keys](https://supabase.com/dashboard/project/YOUR_PROJECT_REF/settings/api-keys): copy or create a Secret key. |
| `SUPABASE_ACCESS_TOKEN` | Setup-only CLI auth (environment or optional `.env.setup.local`) | Must start with `sbp_` (Supabase account access token) | [Account → Access Tokens](https://supabase.com/dashboard/account/tokens): generate a personal access token. |
| `SUPABASE_DB_PASSWORD` | Setup-only CLI migrations (environment or optional `.env.setup.local`) | Postgres DB password required for non-interactive `supabase db push` | Use the database password saved when creating the project. |
| `COREZA_ENCRYPTION_KEY` | Backend + market-stream runtime | Auto-generated by setup if missing | Generated locally by setup; keep the existing value on subsequent installs. |
| `REDIS_MARKET_STREAM_URL` | Backend + market-stream runtime | Configured during setup | Same primary and database in both services. [Upgrade and cutover](redis.md). |
| `REDIS_QUEUE_URL`, `REDIS_CACHE_URL` | Backend + market-stream runtime | Defaults to `redis://localhost:6379` | Your local Redis instance or your Redis provider's connection details. |

> `SUPABASE_ACCESS_TOKEN` is an account access token, not a publishable,
> anon, service-role or secret API key. An existing encryption key must be
> preserved when adopting a database with encrypted credentials.

### Setup credentials

The CLI login PAT is used for setup only, with an isolated CLI home and keyring
access disabled. The installer removes the local CLI token after authentication.
Revoke the named `Coreza-…` token listed in the terminal at
[Supabase access tokens](https://supabase.com/dashboard/account/tokens) after
setup, cancellation or failed sign-in. Local cleanup leaves the remote token
active. A later setup run may need new browser authorization. Normal Coreza
startup uses the published runtime files.

The optional private `.env.setup.local` retains the database password for
retries independently of CLI login. Manual PAT and OAuth keep their existing
retention defaults. This file contains local plaintext protected by file
permissions on Linux/macOS or a current-user ACL on Windows. Keep it out of
shared folders, builds, images, artifacts and cache uploads.
On reinstall, when credential retention is enabled (the default), setup repairs an existing regular, single-link `.env.setup.local`
owned by the current account to owner-only permissions before reading it. It
preserves the file contents and rechecks permissions; other ownership, unsafe
links or failed repairs still stop setup. If the file was previously exposed,
review access and rotate affected Supabase setup credentials as appropriate.

Set `COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS=false` to leave the private file
untouched for this run, including its permissions. If it fails the strict privacy check, repair it manually before retrying. Keep the database password in a password manager.

During maintenance, values supplied through `SUPABASE_ACCESS_TOKEN` and
`SUPABASE_DB_PASSWORD` override saved credentials for the same project. To prompt
for a replacement, pass `--replace-supabase-token` or `--replace-supabase-password`
to the setup script, or pass the same flag with `setup.exe --setup-only`. Enter
the current database password if you rotated it in Supabase. Setup verifies the
replacement before saving it.

A saved OAuth connection can refresh during explicit setup. A failed or
interrupted refresh requires `--wizard` to reconnect to the same organization
and project. To switch to PAT authentication, supply `SUPABASE_ACCESS_TOKEN` or
use `--replace-supabase-token` in terminal setup. An opted-out run leaves the
private file intact. A retained OAuth refresh token is a long-lived credential,
so keep it private alongside the database password. Removing the file only
removes the local copy. Revoke app access in the Supabase dashboard to disconnect
the grant. Normal Coreza startup uses the runtime files without the broker.
[Manage OAuth app access](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration/manage-oauth-app-access)

To replace runtime keys, supply `SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SECRET_KEY`
from the same project through the setup process environment. Resolve any
conflicting Vite overrides before running maintenance. Setup checks each key
against `GET /auth/v1/settings` on the selected hosted project with the `apikey`
header. It requires HTTP 401 for missing and invalid keys and a recognized Auth
settings response for each supplied key. A legacy backend `service_role` JWT is
also sent as a Bearer token. After schema verification, setup checks frontend
Auth again and uses a backend-key `HEAD /rest/v1/users?select=id&limit=0` request
to verify read access without returning user data.
[Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys)

### Interrupted CLI commands

CLI login has a five-minute timeout. The version check, project link and
migration list have three minutes each. The migration push has fifteen minutes.
These limits apply to CLI, PAT and OAuth setup. Cancel in the wizard or
interrupt the terminal command to stop the owned CLI process tree. An
interrupted migration push preserves its local bootstrap intent. Inspect
the remote schema and ledger before following the setup recovery steps below.

Each CLI command runs with a private, checkout-scoped temporary home. Setup
removes it after confirming the command stopped and recovers confirmed inactive
homes on a later run. If the installer reports ambiguous ownership, a surviving
child, or a cleanup failure, keep the printed directory and any retained
`.coreza-setup.lock` until you confirm the recorded setup and CLI processes
have stopped. Then remove only the printed directory and the inactive setup
lock. On Windows an interrupted tree may require this manual confirmation.
Revoke the named login token if one was created. Older unmarked
`coreza-cli-<UUID>` directories may belong to other checkouts. Inspect them
individually and remove only directories you can identify after all relevant
setup and CLI processes have stopped.

### Starting Coreza

After setup completes, run `setup.exe` to start the services on Windows.
`node setup/validate.js` checks the installation locally. Normal launcher startup
checks the local completion record and runtime environment files without the
setup credentials or the Supabase CLI. For an existing installation without a
completion record, run explicit setup once to verify it. If publication was
interrupted or the runtime binding or contract changed, rerun explicit setup
against the same installed project before launching.

Stop the frontend, backend, and market-stream before setup or maintenance. The
installer lock covers one checkout, and the launcher checks it at startup. Direct
`npm` starts bypass launcher validation. Wait for maintenance to finish before
launching any service.

Backend environment defaults come from `coreza-backend/.env.example`, including
Redis/BullMQ, ports, workflow attempts, listener/polling limits, backtest mode,
logging and live timing. Setup preserves existing values for those template keys
and fills missing values from the example. A legacy `REDIS_URL` is carried into
`REDIS_QUEUE_URL` and `REDIS_CACHE_URL` unless dedicated URLs already exist.
The market-stream environment is generated from
`coreza-backend/market-stream-service/.env.example` with the same preservation
and legacy Redis URL rules, including its port, Redis TLS, logging and timing
settings. `WEBSOCKET_PORT` belongs to the backend and is not generated for the
market-stream service; its HTTP listener uses `MARKET_STREAM_PORT`.
Broker OAuth callback URL variables are no longer generated. New installs keep
logs silent and clock verification disabled; enable `LOG_LEVEL=debug` for logs
and set `LIVE_TIMING_CLOCKS_VERIFIED=true` only after checking service clocks.

## Detailed backtest history

Enable **Log backtest execution history** in a workflow to record detailed
history. The backend requires a ready local journal for those runs. History-off
runs and financial reports remain available independently of journal readiness.

- On supported Linux filesystems, native setup offers to create a private spool
  and records its UUID before opening it. Windows uses a local fixed NTFS spool
  and is enabled by default on fresh browser-wizard installs. Terminal setup still requires explicit experimental opt-in. Setup runs under the backend's
  account and uses the same directory and spool checks as the backend.
- For noninteractive native setup, set `COREZA_SETUP_HISTORY=auto` on Linux or
  `COREZA_SETUP_HISTORY=experimental` on Windows to approve provisioning and
  the starter limits of 2 GiB per spool, 512 MiB per run, a 256 MiB free-space
  reserve and 4 GiB per account for remote archives. Fresh native journal
  provisioning also defaults to remote cleanup enabled and 7-day retention
  for new archives. The benchmark dataset digest is disabled by default. Use
  `COREZA_SETUP_HISTORY_DIR` for a new dedicated absolute path under an existing
  trusted parent. Use `COREZA_SETUP_HISTORY=off` to skip local preflight and keep
  detailed history off. Native macOS can use a supported Linux container for
  detailed history.
- Fresh native journal provisioning automatically selects
  `CorezaBacktestHistory-<project-ref>-<spool-uuid>` under `LOCALAPPDATA` on
  Windows or the user's home directory on Linux. Each new spool gets a unique
  path, including independent checkouts using the same Supabase project.
  Setup records the directory and UUID before creation and reuses that binding
  on retries and upgrades, including older installations with the original
  directory name. Explicit `COREZA_SETUP_HISTORY_DIR` overrides must still
  point to a new, nonexistent directory for fresh provisioning. Setup never
  automatically adopts, deletes or overwrites another installation's spool.
  Keep existing Supabase and history provisioning records when retrying setup.
- Stop the backend before setup or `node setup/validate.js --offline-history`.
  To adopt an existing manually configured spool, confirm its original project
  interactively or set `COREZA_SETUP_ADOPT_HISTORY` to that project reference.
  Keep the original directory, UUID, limits and installer provisioning record
  during upgrades. Setup removes retired writer settings only after the journal
  preflight succeeds. Remove retired shell overrides before rerunning setup.
  Remove the four retired history settings from existing backend environment
  files: `BACKTEST_HISTORY_SINK`, `BACKTEST_HISTORY_UNSUPPORTED_FALLBACK`,
  `BACKTEST_HISTORY_BATCH_PROFILE` and `BACKTEST_HISTORY_ADMISSION`.
  The runtime no longer reads these settings. A valid journal configuration is
  required for detailed history regardless of any leftover values. For remote
  cleanup without a local spool, explicitly set `BACKTEST_HISTORY_ARCHIVE_CLEANUP=true`.
  Existing explicit settings are preserved. For an existing or adopted spool,
  unset retention remains unset; setup does not introduce an expiry policy
  during an upgrade. To change retention, configure it explicitly.
- For an existing Supabase project that lacks the archive schema, inspect its
  schema and migration ledger before applying the [archive migration](../supabase/legacy/20261209090000_backtest_history_archive.sql)
  through the existing-project procedure. After startup, check `backtestHistory` in `/health` for
  journal readiness, local recovery and remote cleanup. Local preflight verifies
  the spool and leaves remote publication to the running backend.
- Docker Compose reads the journal UUID and limits from the root `.env` and maps
  the persistent volume to `/app/backtest-history`. Use a supported local Linux
  filesystem, one writer and one stable UUID per volume. Verify the mount and
  backend account permissions inside the container. Keep the volume on redeploy.
  `docker compose down -v` deletes the volume and any history pending upload.

The journal-only cutover requires the [native W5 and rollout gates](plans/backtest-history-journal-only-cutover.md).
Keep legacy archive recovery and readers until existing data has been reviewed
under the cutover plan. During the drain, set `BACKTEST_HISTORY_ARCHIVE_CLEANUP=true`
on deployments recovering legacy direct archives without a local journal. Compose
uses this setting from the root `.env`.

The V2 parent reader migration is additive. Use the preceding release to
drain V1 history. Then use the [read-only database inventory](sql/backtest-history-retirement-preflight.sql)
against the intended project and match its results to each local spool and the
private Storage bucket. Resolve any V1 data before the cutover. V2 quota
balances and terminal lease rows can be populated.

Migration `20261228090000_retire_backtest_history_v1.sql` removes the V1 event
index and remote backtest quota accounting, and transfers direct execution
leases to their existing parent runs. It preserves V2 packs, local capacity
limits, retention, and cleanup. The next migration shares one private `history_segments` table between
backtests and the live journal. It preserves their pack keys and cleanup
state, removes the live journal's per-owner remote usage ledger, and leaves
local disk and Storage provider limits in effect. Stop old archive workers
before upgrading and restart with the matching backend after setup completes.

For upgrades, stop all Coreza writers and archive workers, verify the drain and
lease inventory, and take a coordinated database, Storage, and spool backup.
Approve retirement in interactive setup. For noninteractive setup, set
`COREZA_SETUP_APPROVE_BACKTEST_RETIREMENT` to the verified project reference
after completing those checks. The migration repeats database checks while
holding locks. Install the matching application release before starting workers.

If the migration fails before commit, keep the previous release and resolve the
reported condition. If it commits, keep writers stopped during forward repair.
App-only rollback cannot restore the retired RPCs or lease tokens. Use a tested
coherent backup for rollback. Keep lease tokens in access-controlled backups.

### Ordinary live journal and PostgreSQL pack retirement

New reporting-linked streaming activations use ordinary live journaling.
It requires a dedicated market Redis route with local AOF. Stop
the backend and run Coreza Setup to provision or validate the persistent spool
and apply any required schema updates. Restart the backend and check
`liveJournal` in `/health` before activating.
See the [journal runbook](plans/live-market-l5-journal-replay.md) for restart and
stop behavior.

#### First-time Alpaca R15 enrollment

On a verified unused project with a newly provisioned original spool, Setup
records eligibility for native financial state on the configured Redis target.
The first eligible Alpaca paper or live activation initializes that state
automatically. Check `nativeFinancial` in `/health` for the last readiness
result. Remove `LIVE_R15_BOOTSTRAP_REDIS_RUN_ID` from old environment files.
The backend ignores it.

For a verified pre-R15 installation, stop the backend and all live workflows
and rerun Setup interactively. Confirm first-time enrollment only when
independent records establish that the original spool is intact and R15 never
initialized or dispatched an order. Setup checks the original spool, journal
and configured Redis for conflicting evidence. An ambiguous upgrade requires
manual reconciliation. Keep the original AOF and spool when restarting,
moving a host, or restoring from backup. A missing root with a prior local
watermark requires recovery using the retained stores.

Windows, WSL, Linux and container deployments use the same persistent journal
and matching cache and market Redis database. For a custom deployment, use
Setup against that original spool and its effective Redis endpoint, with the
backend stopped and the spool mounted at its configured path.


Setup applies [the PostgreSQL live pack retirement migration](../supabase/legacy/20261230100000_remove_live_postgres_packs.sql)
only when upgrading older projects that still need it. It permanently deletes archived
run history backed by `live_history_members` and `live_history_packs`, including
dangling legacy result locators, then drops both tables and their RPCs.
Take a coordinated backup before upgrading if you need to retain that history.

Stop Coreza writers and finish active workflows before upgrading. The migration
also checks for active workflows and unfinished runs under database locks.
Old tagged Redis entries with complete results can drain through the upgraded
worker's inline history path when their normal activation checks still pass.

## Fresh Supabase project

Setup inspects the selected project through the Supabase Management API's
read-only SQL endpoint. A fresh project must have no application objects in
`public` and no existing migration history table. The preflight ignores the
zero-argument `public.rls_auto_enable()` helper when counting public objects,
as it can be present on an otherwise unused Supabase project. This exception
does not drop or modify the helper, permit other public objects, or bypass
the migration-history check. If the inspection fails or returns an unknown
format, setup stops before attempting schema changes.
When connecting a project created outside the installer, the preflight also
checks for Auth users, Storage buckets and custom schemas before treating the
database as unused.

For an empty Supabase project on PostgreSQL 17, Setup records its intent and
stages the [Coreza baseline](../supabase/migrations/20261231000000_coreza_baseline.sql)
in a temporary workspace. The baseline includes the current schema through
`20261230100000`, private history buckets and Storage policies. Fresh installs
skip the historical sequence that created and dropped retired objects.
It rechecks that the project is empty immediately before pushing, then verifies
the migration ledger and the base, archive, protected history, retirement, and
workflow graph contracts.

`node_executions` is no longer created or required by setup; existing copies are
left in place. Per-node SQL history endpoints retain their empty response shape.

The bootstrap includes the active workflow tables and revision/save RPC,
hierarchy writer guard/readiness, run validation and partial schedule-key index,
shared Live/Backtest reporting, equity OHLC fields, selected-market preferences,
chat memory, RLS, explicit grants and Realtime publications. It creates none of the
retired snapshot, SQL-variable, legacy-reporting or billing tables/RPCs listed in
[the retirement audit](database-retirement-audit.md).

Supabase Edge Functions are not installed or deployed. The local Edge Runtime and
seed-file loading are disabled. Credential encryption stays in the backend using
`COREZA_ENCRYPTION_KEY`; setup does not upload it as a Supabase secret.

## Existing project or repeat installation

Use `node setup/setup.js` or the wizard for installs and upgrades. Setup checks
the schema and Supabase ledger, previews pending SQL, applies each missing
version once and verifies the result. It never replaces existing ledger entries
with the baseline version. Avoid running `supabase db push` directly from this
checkout. It cannot select the correct upgrade path or track individual updates
inside the baseline.

- Projects with `20261231000000` skip the initial schema on reinstall.
- Older installations keep their original history. Setup uses the frozen
  [legacy files](../supabase/legacy/) to verify previous installer manifests,
  resume interrupted installs and apply missing supported upgrades. It skips
  the baseline's initial schema. Older SQL for manual recovery is available in
  the [pre-consolidation repository](https://github.com/Coreza-io/coreza/tree/ff584210e71507bff3030f2ff4d601cc3a44ac48/supabase/migrations).
- Both paths receive subsequent updates from the same baseline file.

Before an upgrade, stop old writers, stop active workflows and drain queued
runs and buffered history. Setup checks for active workflows and unfinished
runs before applying migrations. Projects missing the required base schema or
with an ambiguous migration ledger need the manual upgrade steps below.
Protected execution still requires separate qualification.

Keep the original Base64 `COREZA_ENCRYPTION_KEY` when adopting or
maintaining a populated Coreza project. Existing keys must decode to at least
32 bytes and their encoded text must not exceed 128 characters (at most 96
decoded bytes). The runtime derives the actual 32-byte AES key via HKDF-SHA256,
so a longer original master key (for example 48 or 64 bytes) is supported
without truncation, rotation or ciphertext changes. Strict Base64 validation
and authentication against all existing encrypted records still apply. On reinstall, setup reads the existing
backend and market-stream environment files and reuses the original valid key.
It verifies the key against every stored encrypted credential before accepting
it and checks again before publishing configuration. Both services receive the
same verified key. No key rotation or ciphertext migration is performed.

Invalid local key values are reported by filename without printing their values.
Equivalent Base64 representations of the same decoded key do not conflict.
Different valid keys or invalid (including empty) process-level overrides stop
setup; correct the conflicting settings before retrying. If an original key is
missing or does not authenticate the stored credentials, the interactive
installer prompts for the original key using masked input. Headless setup
requires a valid original key in a service environment file or the process
environment.

A fresh unused project with no configured key receives a new random 32-byte
master key. For a populated project with no encrypted credentials, or an
installation with invalid local key values, generating a replacement requires
explicit interactive approval after verifying that the inventory is empty.
If encrypted records exist, setup does not generate a replacement key.
Verification requires Supabase read-only SQL access that sees every credential
row. Setup stops on mixed keys, malformed or unsupported records, incomplete
visibility, or an inventory exceeding 256 encrypted records or 32 KiB of encoded
ciphertext per record.

For projects that need base-schema changes or migration history review, use
these manual upgrade steps before rerunning setup:

1. Inspect the actual schema and remote migration ledger for the selected project.
   Distinguish projects bootstrapped by the installer from projects with the
   historical timestamped migration lineage. A matching version alone does not
   prove that all current objects are present.
2. Select only the forward changes needed for that lineage. For an older installer
   bootstrap, account for workflow revision/save and hierarchy protection, OHLC,
   and selected-market updates. Apply the [workflow execution settings migration](https://github.com/Coreza-io/coreza/blob/ff584210e71507bff3030f2ff4d601cc3a44ac48/supabase/migrations/20261129112529_workflow_execution_settings.sql)
   if the project is missing those settings columns. Never apply the full fresh
   bootstrap over an existing project or replay the repository's entire historical directory.
   For protected live history, review and stage the [additive history migration](../supabase/legacy/20261214152000_protected_live_history.sql)
   after the existing reporting and pinned-version schema. It supplies nullable
   `workflow_runs.variable_revision` metadata on installer projects and checks that
   historical-lineage projects use the compatible text column. Stage the
   [retirement migration](../supabase/legacy/20261215045024_protected_live_retirement.sql)
   after protected history and before using the isolated retirement path.
   The five workflow graph history migrations follow retirement in ledger order. Before
   upgrading the application, stop live activations and drain existing producer,
   queue, and pending history work. Keep old live writers stopped through the
   migration and reader/worker upgrade. See the [L4 status](plans/live-market-l4-implementation-status.md)
   for unresolved release gates.
3. Stage the reviewed migration set and project configuration in a separate
   workspace. With CLI 3.0.0, use an explicit `--remote` target and preview with
   `db push --remote --dry-run` before applying selected migrations. Reconcile
   missing ledger entries manually only after confirming their schema effects;
   setup never marks versions reverted or retries failed DDL automatically.
4. Apply historical migrations that drop retired objects separately after
   deployed consumers have moved off those objects. Setup applies only the
   installer manifest above automatically.
5. Rerun `node setup/setup.js` to check the current contract and finish setup.

Already-deployed legacy Edge Functions are not deleted by this installer. Their
source and deployment steps have been removed from the repository.

### Making future database changes

Keep the baseline as the only SQL file in `supabase/migrations/`. Leave
released SQL and the files in `supabase/legacy/` unchanged. Append each
forward change immediately before the baseline's final `COMMIT;`, starting
with a line of the form `-- coreza:upgrade YYYYMMDDHHMMSS`. Use a unique
14-digit UTC timestamp greater than `20261231000000` and every previous
section. Follow it with transaction-safe SQL using schema-qualified names.
Omit transaction wrappers inside sections. Update contract and readiness
checks as needed so the previous schema can pass the upgrade preflight.

Setup stages each section as a temporary CLI migration and records its version
in the Supabase ledger together with the SQL. Editing an applied section cannot
upgrade an existing database and can invalidate a saved installation digest.

### Windows npm dependency cleanup

An `npm warn cleanup` with EPERM/EBUSY/EACCES and exit code 0 is nonfatal;
setup reports successful installation with a cleanup warning. For a fatal npm
permission error on Windows, setup retries once. If it persists, stop existing
Coreza service terminals and close programs holding dependency files before
retrying. Setup never kills unrelated processes, disables antivirus or deletes
an entire node_modules directory automatically.

### Interrupted setup

- Keep `.coreza-supabase-provisioning.json` during Automatic setup. If Supabase
  confirmed the project, rerun setup to continue with the same ref. If a creation
  request timed out or returned an uncertain result, first locate the resource in
  the Supabase dashboard. Rerun with `COREZA_SETUP_RECONCILE_ORG_SLUG`,
  `COREZA_SETUP_RECONCILE_PROJECT_REF`, or `COREZA_SETUP_RECONCILE_KEY_ID` set to
  the confirmed resource identifier for that operation. Setup checks it against
  the saved intent. If you cannot identify the resource, stop and resolve the
  request with Supabase before making another creation attempt.
- Keep `.coreza-setup-state.json`. A lock from a dead installer is automatically
  removed only if its recorded phase is quiescent (no outstanding child work).
  Active, legacy, malformed or uncertain-work locks are not deleted automatically.
  If `.coreza-setup.lock` or `.coreza-setup.lock.recovery` remains, confirm all
  installer and launcher processes have exited and services have stopped before
  removing the exact stale file. Never force-delete a live lock. Then rerun explicit setup for the same
  project. Remove a stale `.coreza-setup-state.json.setup.tmp` only after checking
  that the committed state record is intact.
- If the recorded bootstrap versions are applied, setup verifies the schema and resumes
  without replaying SQL. For a partly applied bootstrap, inspect the actual
  ledger and schema and apply only the missing forward migration after review.
  Follow the existing-project procedure above. Keep the bootstrap files from the
  recorded installer version until recovery finishes.
- If an outstanding `migration-intent` refers to a project you have confirmed
  is still untouched, set `COREZA_SETUP_RETRY_FRESH_BOOTSTRAP` to that exact
  project reference for an explicit retry. Setup requires the original manifest
  and checks for an empty `public` schema and absent migration ledger again.
- If publication is interrupted, leave the committed runtime files and journal
  record in place. Rerun explicit setup for the same project to verify the
  database and publish fresh configuration from the existing files. Startup
  stays blocked until setup finishes.

## Frontend production delivery

The Compose `production` profile builds the Dockerfile's `production` target and
serves compiled `dist` assets through Nginx on port 80. The Vite `frontend`
service belongs to the separate `frontend-development` profile. Use
`docker compose --profile frontend-development up` for the Vite frontend with its
existing backend dependency, without selecting `coreza-backend-dev`. The default
Dockerfile target and Windows launcher retain the development workflow.

Before a production build, set these public frontend values in the build environment
(or Compose's root `.env`):

- `VITE_BACKEND_URL`: a complete public URL without a trailing slash. For the
  same-origin Nginx path, use `https://app.example.com/api`.
- `VITE_WS_URL`: the public WebSocket URL, such as `wss://app.example.com/ws`.
  All frontend socket consumers honor this setting. For local development, setup
  generates `VITE_WS_URL=ws://localhost:8081`.
- `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`: the public Supabase
  configuration. Never supply a secret/service-role key to a frontend build.

For existing frontend `.env` files, rename `VITE_BACKEND_WS_URL` to `VITE_WS_URL`
and remove the unused frontend `WEBSOCKET_PORT` entry. The backend's
`WEBSOCKET_PORT` remains its listener setting; the frontend uses the public URL.

Vite embeds these settings at build time; changing container runtime variables
requires rebuilding the frontend. Local development keeps its existing localhost
defaults. Nginx removes `/api` before forwarding to `coreza-backend:8000` and
forwards `/ws` to `coreza-backend:8081`. Direct backend routes remain unchanged.
Fingerprint assets are immutable; HTML and stable-path public icons revalidate.
API responses remain private/no-store, with no shared proxy cache. `/api/metrics`
is blocked; monitoring remains available through the IP-restricted `/metrics` path.

The supplied Nginx server listens for HTTP only. Configure TLS termination and
HTTP/2 at the actual ingress/hosting edge; the mounted certificate directory and
published port 443 alone do not enable TLS. An HTTPS frontend requires a working
secure WebSocket ingress forwarding `/ws` to this proxy.

Render serves `dist` separately: set `VITE_BACKEND_URL` to the backend's complete
public HTTPS URL (for example `https://coreza-backend.example.com`, without `/api`
when connecting directly). Set `VITE_WS_URL` to a separately configured public
WSS endpoint reaching the backend WebSocket listener. Render's backend hostname
and `WEBSOCKET_PORT=10001` do not by themselves expose that listener publicly.
Rebuild the static frontend after changing either URL. This configuration does
not deploy services or provision TLS/WebSocket ingress.

### Troubleshooting Supabase CLI link failures

The pinned CLI 3.0.0 link step does not check the database password. A link
failure now reports a safe diagnostic category (npm/cache, CLI launch,
authorization, project status, network/TLS, local files, configuration, API
response or unknown). Retry linking the same project or stop and reauthenticate;
re-entering the database password is only relevant to subsequent database
connection verification. Never reset the password or delete/recreate a project
just because linking fails. Keep the provisioning record when retrying.

Noninteractive CLI stdout/stderr are drained into bounded memory and classified;
only fixed diagnostic messages are displayed, not raw subprocess output that
may include secrets. An unknown category means the precise cause is not known,
not that the password is incorrect. Report the category, operation, exit code
and OS/version; do not share PATs, passwords or connection strings.

The optional native bridge is prepared only after approving browser login. If the
expected login prompt does not appear within 90 seconds, the installer stops the
owned CLI process and reports how to rerun with explicit terminal login when cleanup is confirmed. The
five-minute overall authentication limit still applies. All pinned CLI invocations
use npm-level `--yes`; this does not authorize a Supabase mutation.

## Automatic launch after wizard setup

After verified installation and setup-lock release, the wizard detects the calling terminal. Inside a local trusted VS Code folder, it uses the bundled **Coreza Terminal Bridge** extension (coreza-local.coreza-terminal-bridge, version 1.0.2). The installer automatically installs the locally built VSIX through the official VS Code CLI if the bundled version is missing, and reuses an existing matching version. No separate setup bridge-installation prompt is shown. This applies to both the wizard and `--start-services`; `--wizard --no-start` skips automatic service startup and bridge installation. The extension independently checks the live process ancestry against the terminals in the existing window and automatically opens only two integrated terminals for a valid request in that trusted workspace, without the extra Coreza approval popup (backend and market stream), and does not open another window or use folderOpen tasks. The frontend runs in the original installation terminal after those two runners acknowledge startup. The extension receives only the bounded non-secret launch batch and fixed local runner path; it does not receive setup tokens. The original terminal remains busy running the frontend after the wizard closes. The extension is removable through VS Code Extensions; no trust/automatic-task permissions are changed. If activation is blocked, run **Coreza: Activate Terminal Bridge** from the Command Palette in the original window. If the CLI installed the extension in another profile or it is not enabled, run `node setup/vscode-bridge/build-vsix.js` to build a local VSIX, then use **Extensions: Install from VSIX** in the original profile with the printed path. Remove the temporary VSIX directory after installation. Reload only if VS Code requires it and after setup exits, then run `node setup/setup.js --start-services`. Stop any partially launched services first. Remote VS Code, noninteractive terminals, untrusted workspaces and unsupported/disabled extensions are not guaranteed to work. From ordinary PowerShell/CMD, the wizard opens three separate CMD windows on Windows; macOS/Linux use native desktop terminals. No VS Code installation is required outside VS Code.

After dependency installation, the Install Redis step lets the user choose Docker, WSL2, Redis Windows (native) or Manual. The wizard checks the selected runtime, asks approval before provisioning, shows progress, and returns to the same dropdown on a missing runtime, declined approval or failed verification. Docker and WSL2 must already be installed; the wizard never installs them. Manual only verifies the user-installed Redis. Managed methods create private durable configuration and publish matching role URLs in both service environment files. It uses port 6379 by default and preserves explicitly configured endpoints. A running old or incompatible service requires reconciliation and release of the configured port; setup does not stop arbitrary services or migrate state silently. Subsequent launches start only the verified [selected managed profile](redis.md#native-local-installation). Use `--no-start` or Windows `--setup-only` to skip startup. Before launching, setup validates against the same allowlisted environment passed to npm and checks queue, cache and configured market endpoints with PING and audits the live stream role (including configured TLS/Sentinel). Put required runtime overrides in the appropriate published service .env files; setup-only credentials are never inherited by the services. Occupied ports prevent a new batch. Manual and automatic tasks share exclusive per-service startup locks, retained throughout the npm process lifetime. Ctrl+C requests shutdown of the owned service tree. A confirmed stop and free service ports release its lock; POSIX runners forward shutdown signals to an isolated process group and Windows uses an identity-checked tree stop on interruption. POSIX service terminals display logs but do not forward interactive stdin shortcuts. Before queuing a new launch batch, setup checks all three service locks. A dead
runner with a recorded pre-spawn or confirmed-stopped phase can be recovered
automatically after checking the current and recorded service ports. On POSIX,
a dead runner and npm child with a stopped owned process group can also be
recovered. A live runner/child, occupied port, malformed record or unconfirmed
process query blocks recovery. For legacy or uncertain Windows locks, setup
automatically inspects the local process inventory using a bounded CIM query.
It checks recorded PIDs, surviving parent links, process creation times and
actual service entrypoints. Generic VS Code/TypeScript tooling, positively
identified foreign checkout services and process trees that predate the old
runner do not block recovery solely for resembling a Node development process.
Unattributed service commands and inaccessible command lines without evidence
of unrelated ownership still block. The process and port checks are repeated
under the recovery guard before removing the unchanged stale lock. No approval
prompt is shown. The failure reports the safe blocker category and PID (when
available), not command lines or environment values. An unavailable CIM
inventory remains a failure rather than permission to remove the lock.
This is best-effort process attribution, not Windows Job Object containment;
it cannot guarantee identification of arbitrary detached descendants.
Uncertain non-Windows pre-spawn records remain blocked. No process is killed
automatically. If a lock recovery
itself was interrupted, inspect the exact .coreza-service-lock-<service>.recovery
file and confirm recovery processes have stopped before manually removing it.
No unrelated process is terminated, and locks coordinate installer-managed
launches in this checkout, not unrelated direct npm commands. Use
`node setup/setup.js --start-services` to retry startup without reinstalling.

Each launch batch has one-shot, expiring requests. Inside VS Code setup first waits up to 120 seconds for both new terminal runners to acknowledge, then starts the frontend in the current terminal. Setup waits up to 120 seconds for acknowledgements from all three owned service runners, the frontend Vite page/client, backend /health with closed Redis circuit breakers, backend WebSocket TCP port and market-stream /health. It rechecks Redis and service health before requesting the default browser to open the frontend, and checks the OS launcher exit status (not whether the browser actually rendered the page). If any check fails, automatic browser launch is skipped, the installation remains complete and setup reports the missing checks. Cancellation or timeout invalidates the launch batch, clears unconsumed requests, and prevents claimed automatic requests from starting after their preflight if invalidation has already occurred. It does not kill services already launched or guarantee cancellation of an in-flight spawn. Check the terminals and start only missing services; after a failed monitor, open the frontend manually when all services are ready. No readiness probe guarantees broker connectivity, trading readiness or later availability.

Use node setup/setup.js --start-services for an already verified installation; --wizard --no-start skips service launch. Ordinary terminal setup prepares Redis without opening application terminals. Windows setup.exe --setup-only skips Redis startup too. The standalone start-only launcher uses the same Redis preflight. On verified startup, the wizard closes its local server and attempts to close its tab; browser policy may leave it open. The original PowerShell/IDE terminal is not killed. Revoke named setup PATs using the terminal message or Supabase access tokens dashboard.

Fresh wizard installs use the recommended local history capacity and retention defaults without asking for confirmation on supported Linux and Windows systems (Windows remains experimental and still requires preflight). Set `COREZA_SETUP_HISTORY=off` before setup to disable history provisioning. Existing bindings, explicit history settings, unsupported-platform behaviour and adoption confirmation remain unchanged. These defaults govern local disk capacity and archive retention.
