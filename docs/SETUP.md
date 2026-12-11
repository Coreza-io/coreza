# Installing and upgrading Coreza

For first-time setup or maintenance, run `node setup/setup.js` from the repository
root or run `setup.exe --setup-only` on Windows. Setup uses Supabase CLI **3.0.0**,
with an explicit remote target for database changes. Existing environment-file
values are reused, including the backend encryption key.

### Connect Supabase in your browser

For a single-user local install, register your own Supabase OAuth app with callback
`http://localhost:8787/v1/supabase/connect/callback`. Use Node.js 22.13+ and
leave `COREZA_SETUP_OAUTH_BROKER_URL` unset, then run
`node setup/setup.js --wizard`. Paste your app's Client ID and Client Secret
into the local browser wizard when prompted. The secret is masked and these
app credentials are not saved by setup. Alternatively, privately set
`SUPABASE_OAUTH_CLIENT_ID` and `SUPABASE_OAUTH_CLIENT_SECRET` in the setup shell
to skip the corresponding prompts. Setup starts and stops the loopback-only
broker; no website or hosting is needed. Port 8787 must be free. Use the same
app credentials for later explicit OAuth maintenance. Do not distribute these secrets.
Alternatively set `COREZA_SETUP_OAUTH_BROKER_URL` to a trusted hosted HTTPS broker
origin before launching the wizard.
Click **Connect Supabase** and authorize Coreza in the system browser. For a new
project, register the app with owner approval and **All projects** (not **Let them
choose**); the latter can block authorization when the organization is empty.
Authorize the organization and all current and future projects. Return
to the original setup tab without reloading it, then enter and confirm the
database password you chose. Approve the organization, project name, region,
and costs before Coreza creates the project.
The wizard runs locally and sends the database password directly to Supabase
during provisioning. The OAuth broker handles only the authorization tokens.

The browser wizard is opt-in while live OAuth, pinned CLI password and migration
behavior, and supported platforms are unverified. Use terminal setup with a PAT
for headless and CI environments or when the broker or your grant is unavailable.
The existing Windows launcher continues to use the normal local startup path.
[OAuth broker registration and deployment](../services/supabase-oauth-broker/README.md)

### Automatic and Advanced setup

For a new hosted project, choose **Automatic** at the prompt or set
`COREZA_SETUP_SUPABASE_MODE=automatic`. Provide a Supabase personal access token
and a database password you choose. Coreza requires at least 12 characters and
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

**Advanced** remains the default while release verification is pending and is
the maintenance path for a configured project. Supply the existing project ref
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
| `COREZA_SETUP_ORG_NAME` | Name for a new organization if none are visible. Use this in place of the slug. |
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

The automatic installer remains opt-in pending disposable hosted-project,
Windows/Linux, and restart verification. See the [release gates](plans/supabase-automated-setup-remaining-phases.md#9-verification-and-release-gates).

The installer hides credential input. For noninteractive setup, supply missing
values through the process environment or the optional root `.env.setup.local`.
Setup stops if frontend, backend, market-stream, local setup, or CLI link
settings point to different hosted projects. Review and align those settings
before rerunning the installer. Setup prepares the service env files in memory
and publishes them only after the database contract passes. The archive contract
is required for a freshly bootstrapped database, a configured history spool,
or `BACKTEST_HISTORY_ARCHIVE_CLEANUP=true`, including cleanup without a spool.

### Setup credentials

By default, Automatic setup saves the setup authorization and database password
before its first approved cloud creation. It binds those credentials to the
local provisioning record, then adds the confirmed project ref. Advanced setup verifies the selected
project and database before saving credentials. The repository-root
`.env.setup.local` uses local plaintext protected by file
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

- Keep `.coreza-supabase-provisioning.json` during Automatic setup. If Supabase
  confirmed the project, rerun setup to continue with the same ref. If a creation
  request timed out or returned an uncertain result, first locate the resource in
  the Supabase dashboard. Rerun with `COREZA_SETUP_RECONCILE_ORG_SLUG`,
  `COREZA_SETUP_RECONCILE_PROJECT_REF`, or `COREZA_SETUP_RECONCILE_KEY_ID` set to
  the confirmed resource identifier for that operation. Setup checks it against
  the saved intent. If you cannot identify the resource, stop and resolve the
  request with Supabase before making another creation attempt.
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
