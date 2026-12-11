# Installing and upgrading Coreza

For first-time setup or maintenance, run `node setup/setup.js` from the repository
root or run `setup.exe --setup-only` on Windows. Setup uses Supabase CLI **3.0.0**,
with an explicit remote target for database changes. Supply the project URL,
publishable key, secret key, personal access token, and database password when
prompted. Existing environment-file values are reused, including the backend
encryption key.

The installer hides credential input. For noninteractive setup, supply missing
values through the process environment or the optional root `.env.setup.local`.
Setup stops if frontend, backend, market-stream, local setup, or CLI link
settings point to different hosted projects. Review and align those settings
before rerunning the installer. Setup prepares the service env files in memory
and publishes them only after the database contract passes. The archive contract
is required for a freshly bootstrapped database, a configured history spool,
or `BACKTEST_HISTORY_ARCHIVE_CLEANUP=true`, including cleanup without a spool.

### Setup credentials

The installer verifies access to the selected project and its database before
saving the personal access token and database password in the repository-root
`.env.setup.local`. The default storage is local plaintext protected by file
permissions, with owner-only access on Linux/macOS or a current-user ACL on
Windows. Use the least-privileged token that can perform setup because a personal
access token can grant broad account access. Keep this file out of shared folders,
builds, images, and artifact or cache uploads.
[Supabase personal access tokens](https://supabase.com/docs/guides/platform/personal-access-tokens)

Set `COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS=false` for ephemeral CI or to opt out
for an invocation. Existing saved credentials stay in place. Use your password
manager for the database password and explicitly remove the local setup file to
remove saved credentials. Revoke an unused or replaced token in your Supabase
account.

During maintenance, values supplied through `SUPABASE_ACCESS_TOKEN` and
`SUPABASE_DB_PASSWORD` override saved credentials for the same project. To prompt
for a replacement, pass `--replace-supabase-token` or `--replace-supabase-password`
to the setup script, or pass the same flag with `setup.exe --setup-only`. Enter
the current database password if you rotated it in Supabase. Setup verifies the
replacement before saving it.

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

### Starting Coreza

After setup completes, run `setup.exe` to start the services on Windows.
`node setup/validate.js` checks the installation locally. Normal launcher startup
checks the local completion record and runtime environment files without the
setup credentials or the Supabase CLI. For an existing installation without a
completion record, run explicit setup once to verify it. If publication was
interrupted or the runtime binding or contract changed, rerun explicit setup
against the same installed project before launching.

Close the backend and market-stream services before maintenance. The launcher
holds the same local lock as setup until the services start listening. The lock
covers one checkout. If you start services directly with npm or administer the
project from another machine, coordinate that work before running setup.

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
  and requires explicit experimental opt-in. Setup runs under the backend's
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
  schema and migration ledger before applying the [archive migration](../supabase/migrations/20261209090000_backtest_history_archive.sql)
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

## Fresh Supabase project

Setup inspects the selected project through the Supabase Management API's
read-only SQL endpoint. A fresh project must have no application objects in
`public` and no existing migration history table. The preflight ignores the
zero-argument `public.rls_auto_enable()` helper when counting public objects,
as it can be present on an otherwise unused Supabase project. This exception
does not drop or modify the helper, permit other public objects, or bypass
the migration-history check. If the inspection fails or returns an unknown
format, setup stops before attempting schema changes.

For an empty project, setup records its migration intent and stages
`00000000000000_coreza_initial_schema.sql` and
`20261209090000_backtest_history_archive.sql` in a temporary workspace. It
rechecks that the project is empty immediately before pushing. It requires both
versions in the remote ledger and verifies the base and archive contracts, even
if detailed history and cleanup are disabled. Existing projects on a separate
migration lineage use the read-only contract check.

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

Setup checks the existing database against the same current contract and makes
no schema or migration-history changes. Compatible projects can proceed to
service startup. Missing tables, columns, functions, constraints, enabled triggers,
RLS, grants, the partial schedule-key index or Realtime membership stop setup with a list of missing requirements.
This catalog check does not exercise application behavior or prove owner isolation.

Upgrade existing projects explicitly before rerunning setup:

1. Inspect the actual schema and remote migration ledger for the selected project.
   Distinguish projects bootstrapped by the installer from projects with the
   historical timestamped migration lineage. A matching version alone does not
   prove that all current objects are present.
2. Select only the forward changes needed for that lineage. For an older installer
   bootstrap, account for workflow revision/save and hierarchy protection, OHLC,
   and selected-market updates. Apply the [workflow execution settings migration](../supabase/migrations/20261129112529_workflow_execution_settings.sql)
   if the project is missing those settings columns. Never apply the full fresh
   bootstrap over an existing project or replay the repository's entire historical directory.
3. Stage the reviewed migration set and project configuration in a separate
   workspace. With CLI 3.0.0, use an explicit `--remote` target and preview with
   `db push --remote --dry-run` before applying selected migrations. Reconcile
   missing ledger entries manually only after confirming their schema effects;
   setup never marks versions reverted or retries failed DDL automatically.
4. Apply the retirement migrations separately after deployed consumers have
   moved off the retired objects. Historical data is intentionally discarded;
   no archive is required. Setup does not apply these migrations to existing
   projects automatically.
5. Rerun `node setup/setup.js` to check the current contract and finish setup.

Already-deployed legacy Edge Functions are not deleted by this installer. Their
source and deployment steps have been removed from the repository.

### Interrupted setup

- Keep `.coreza-setup-state.json`. If `.coreza-setup.lock` remains after a crash,
  confirm all installer and launcher processes have exited and services have
  stopped before removing the lock. Then rerun explicit setup for the same
  project. Remove a stale `.coreza-setup-state.json.setup.tmp` only after checking
  that the committed state record is intact.
- If both bootstrap versions are applied, setup verifies the schema and resumes
  without replaying SQL. For a partly applied bootstrap, inspect the actual
  ledger and schema and apply only the missing forward migration after review.
  Follow the existing-project procedure above. Keep the bootstrap files from the
  recorded installer version until recovery finishes.
- If an outstanding `migration-intent` refers to a project you have confirmed
  is still untouched, set `COREZA_SETUP_RETRY_FRESH_BOOTSTRAP` to that exact
  project reference for an explicit retry. Setup requires the original manifest
  and checks for an empty `public` schema and absent migration ledger again.
- For a `publishing` record, keep the private `.env.coreza-setup-stage` files.
  Setup matches each file against the recorded original or staged contents and
  resumes with the same keys and journal identity. If a file differs or a stage
  is missing, recover the matching private copy before rerunning. If staging
  stopped at `schema-verified`, no runtime file was replaced. After confirming
  that phase and stopping setup, remove orphaned `.env.coreza-setup-stage` and
  `.env.coreza-setup-stage.setup.tmp` files and rerun maintenance. Keep the
  existing runtime env files and journal record.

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
