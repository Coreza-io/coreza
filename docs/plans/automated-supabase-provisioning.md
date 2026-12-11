# Automated Supabase provisioning for Coreza

Status: proposed implementation plan (documentation only).
Target: `dev`. Scope: installer and setup tooling, not trading/runtime architecture.

## 1. Goal and success criteria

A first-time hosted Supabase user should be able to run `node setup/setup.js`, provide exactly two mandatory Supabase credentials (a personal access token and a user-chosen database password), select/confirm an organization and region, approve resource creation, and obtain a working Coreza installation. No manual project creation, project ref, URL, publishable key or secret key entry for the new-project path. The installer must never generate a database password or offer an automatic password mode. This reduces manual Supabase inputs from five to two (60%); confirmation of the same password is not a third credential. Supabase account registration and PAT creation still happen in the user's browser. A PAT is a powerful account credential; explain its access and local storage, prefer the least-privileged suitable token, and document replacement and revocation. Retain both user-provided setup credentials by default in the private repository-root `.env.setup.local`, with explicit opt-out. Normal runtime startup never requires either credential. Do not claim all accounts can provision free resources.

Default to Automatic setup (new dedicated project); offer Advanced setup (existing project/manual credentials). Existing deployments should be detected before new provisioning; offer resume/reuse and never silently replace a configured project. Do not change application runtime credentials, database schema semantics, encryption, brokers, Redis, workflow engine, market-stream, backtesting or deployment defaults. OAuth, local/self-hosted Supabase provisioning and automatic existing-project upgrades are out of scope.

## 2. Current dev baseline

- [setup/setup.js](../../setup/setup.js): run() currently checks prerequisites, installs dependencies, collects credentials, generates encryption key, writes env files, runs CLI, starts Redis, validates. collectSupabaseCredentials() prompts for project ref/URL, publishable key, secret key, PAT and DB password (five manual values; URL is derived).
- Supabase CLI is pinned to 3.0.0. inspectDatabase() uses POST /v1/projects/{ref}/database/query/read-only. runSupabaseCli() links the selected ref and checks the database state. Fresh-only bootstrap stages setup/database-schema.sql as 00000000000000_coreza_initial_schema.sql plus 20261209090000_backtest_history_archive.sql, rechecks emptiness and uses explicit remote db push --yes --skip-vault; verifies setup/database-contract.sql. Existing projects are checked without DDL or history modification.
- [setup/validate.js](../../setup/validate.js) currently warns (not errors) about missing PAT/password or project-ref entries in the repository-root .env.setup.local; runtime env files are separately validated. The installer itself requires PAT/password for its CLI path.
- [docs/SETUP.md](../SETUP.md) documents existing-project upgrade safeguards, history spool provisioning, runtime environment preservation and deployment. Preserve all of them, including the rls_auto_enable() exception, no Edge Functions/seed deployment and no automatic repair/replay of migration history.
- The installer currently publishes runtime config before the remote schema checks. Automatic provisioning should stage it and publish only after the target passes the contract; preserve existing env values and journal identities on upgrades.

## 3. User experience and decision flow

```text
Start -> detect existing installation / pending state
  -> completed, consistent installation + normal startup: validate runtime only; start services
  -> incomplete checkpoint: resume same target, reauthenticate as needed
  -> explicit maintenance or advanced reuse (explicit target; no new project without consent)
  -> otherwise Automatic (default)
     -> reuse saved credentials if applicable, otherwise hidden PAT + user-chosen DB password + hidden confirmation; validate locally
     -> disclose default local credential retention and explicit opt-out
     -> validate token, discover organizations and check available permissions
     -> successful empty list? confirm creation, checkpoint intent, save credentials privately by default, then create organization
     -> one org? display and confirm
     -> multiple orgs? select by slug (show names, role, plan if available)
     -> list existing projects for selected org; show possible costs/limits
     -> choose name (Coreza by default), available region, confirm create
     -> checkpoint non-secret approved project provisioning intent; ensure both credentials privately saved by default before project creation
     -> create dedicated project, checkpoint returned ref and bind retained credentials to confirmed ref
     -> poll service readiness
     -> retrieve modern API keys; create missing keys only for confirmed new project
     -> reuse existing schema inspection + explicit remote CLI migration path
     -> verify database contract, including archive requirement derived from intended history configuration
     -> stage and publish env + preserve history setup behavior
     -> Redis/local validation/runtime smoke tests
     -> success; retain private setup credentials unless opted out, clear transient copies, show project dashboard and next steps
```

Organization/project/region choices and consent are not extra credentials. Require explicit approval for each new resource (a combined approval is acceptable only if both resources and costs are known); when no organization exists, confirm organization creation first and then confirm project cost/placement. Do not default to a paid plan or compute addon. If quota, billing, price or permission is uncertain, explain and require user action; no silent fallback to paid resources. Existing organizations are never upgraded automatically. A successful empty list only means no organizations visible to this token; display that caveat and offer retry with correct access or creation. HTTP errors are never treated as an empty list.

### Mandatory user-provided database password

```text
Supabase Access Token (hidden):
New Supabase Database Password (hidden):
Confirm Database Password (hidden):
```

- Collect both credentials before remote resource creation. Require masked entry and confirmation; reject missing, mismatched, weak or provider-incompatible passwords before provisioning. Do not trim, transform, echo or store the confirmation. Document current provider constraints and a local strength policy; support valid special characters without shell interpolation. Remind the user to retain the password in their password manager.
- Use the exact user-supplied password for project creation (`db_pass`) and CLI migrations (`SUPABASE_DB_PASSWORD`). No generated passwords, mode selection or generated-password recovery mechanism. For an existing project use its actual password when required, not a new password. Never reset passwords automatically.
- Noninteractive provisioning requires both `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DB_PASSWORD` from a trusted environment/secret store, plus explicit approval; validate without interactive confirmation and fail before any remote mutation if either is absent. No secrets in CLI arguments.
- Retain both PAT and database password by default in repository-root `.env.setup.local` as specified below. Reuse them on resume and explicit maintenance; prompt only for missing, rejected or explicitly replaced credentials. No new mandatory OS vault dependency.

### Setup credential retention (default on)

The repository-root `.env.setup.local` is separate from all runtime env files. After successful project creation it contains:

```dotenv
SUPABASE_PROJECT_ID=<confirmed-project-ref>
SUPABASE_ACCESS_TOKEN=<user-provided-personal-access-token>
SUPABASE_DB_PASSWORD=<user-provided-database-password>
```

- Retain both credentials by default. Remove the requirement for `COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS=true`; unset or `true` means retain, `false` is an explicit opt-out for the invocation, and invalid values fail validation. Inform users this is local plaintext protected by filesystem permissions, not encrypted storage, and a PAT can grant broad account access. Document opting out in ephemeral CI and never export the file in caches/artifacts.
- After validation and consent, persist both credentials privately before the first approved remote mutation so interruption is recoverable. Before a project exists, omit `SUPABASE_PROJECT_ID`; bind the file to the pending installation via the non-secret provisioning record. Once project creation is confirmed, atomically persist the verified ref. Reconcile any crash between these writes before reuse. Unbound credentials never authorize duplicate creation; never overwrite unrelated saved credentials or cross-project config.
- Reuse PR #1041's `publishPrivateEnv` helper with atomic replacement, POSIX 0600 or equivalent Windows current-user ACL, regular-file/symlink and ownership checks, safe dotenv round-trip serialization and private staging/backup files. Check permissions before reusing existing secrets; reject or explicitly repair unsafe storage. Exclude the setup file and temporary copies from Git, Docker build contexts/images, release bundles, CI artifacts/caches and frontend builds. Never echo or log secrets.
- If private persistence fails before remote mutation, stop with actionable instructions or allow explicit opt-out. If persistence fails after mutation, preserve the checkpoint and recover the same resource; do not claim credentials saved or create duplicates. Never silently fall back to insecure storage.
- Trusted explicitly supplied environment credentials override saved values for the same verified project. Interactive users may replace expired/revoked PATs or correct passwords without reprovisioning. Validate replacement access/password as applicable before updating the file. No automatic database password reset. Noninteractive errors fail clearly. Opt-out prevents new persistence/updates; it does not silently delete an existing file. Document explicit removal and token revocation.
- Normal startup ignores retained setup credentials; no management API, CLI linking or migrations. Only setup/resume/maintenance loads them. Never pass them to runtime services or unrelated subprocesses.

## 4. Management API integration

Use native Node fetch in a small setup-only client with fixed https://api.supabase.com origin, Bearer PAT, validated request/response schemas, request timeout, bounded read retries, Retry-After, redacted diagnostics and injectable fetch/clock for tests. No dependency or new service unless justified. Validate project refs and org slugs before using them in URLs or commands. Never follow credential-bearing cross-origin redirects. Treat 401 as invalid/expired PAT, 403 as insufficient access; distinguish quota/billing, 429 and transient failures.

| Operation | API |
| --- | --- |
| Discover orgs | GET /v1/organizations |
| Create org if explicitly approved | POST /v1/organizations (name) |
| Check entitlement/available project regions | GET /v1/organizations/{slug}/entitlements and GET /v1/projects/available-regions (verify current schema) |
| Discover projects | GET /v1/projects (filter by selected organization); use documented org-specific list if appropriate |
| Create project | POST /v1/projects (name, organization_slug, db_pass, documented region_selection; verify current supported fields) |
| Project status / readiness | GET /v1/projects/{ref}, GET /v1/projects/{ref}/health |
| Read keys | GET /v1/projects/{ref}/api-keys?reveal=true |
| Create missing modern keys | POST /v1/projects/{ref}/api-keys (secret reveal where documented; confirm only for newly created target) |
| Read-only schema inspection | POST /v1/projects/{ref}/database/query/read-only |

Reference API schemas before coding; verify entitlement/region fields, list pagination, role/scope support, health/status enum and key response shapes in disposable-project integration tests. Do not rely on name matching or a guessed API shape. Use the documented smart region selection or supported specific region. Do not set desired_instance_size blindly: check plan and cost; if API cannot establish a safe default, ask the user to confirm dashboard pricing.

Obtain the new database password through validated user input (or explicitly supplied noninteractive secret) before any remote creation; never generate it. Do not try retrieving an existing database password from the API; never reset it for an existing project. Derive hosted URL from validated ref. Select a supported sb_publishable_ key and sb_secret_ key, preferably default when unambiguous. If absent, create as documented after readiness and consent, then re-list. Never accidentally select legacy anon/service_role keys for the automatic modern-key path; explain unsupported account/API capability and offer manual mode. Do not rotate/delete existing keys.

Retain pinned CLI 3.0.0 and its tested migration ledger semantics. Supabase's Management API migration endpoint is restricted to select customers per platform docs; do not depend on it, raw SQL migration substitutes, passwordless DB access, or CLI upgrade for this phase. Inject PAT + user-provided DB password only into scoped CLI subprocess env and retain explicit target. Check pinned CLI help and real project behavior.

### PAT authorization and provider capability gate

Scoped PATs are rolling out and may be restricted to existing organizations/projects. A syntactically valid token or successful list response does not establish write access. Before implementation, verify the documented permission matrix for organization discovery/creation, organization-level project creation, project settings and health, API-key read/reveal and creation, database read-only inspection and every operation invoked by pinned CLI link/db push. Check roles and scopes via documented nonmutating capabilities where available; do not probe write permission by creating unwanted resources. In particular, test whether a token issued before organization/project creation can access the newly created resource. Prefer a minimally scoped token that actually supports the workflow. If scoped access cannot provision or reach new resources, explain the limitation and offer an explicitly authorized short-lived classic PAT (broad account access), or advanced mode. If no suitable token is available, stop safely, preserving confirmed resource IDs; never create replacements on reauthorization. Do not claim to verify permissions that the API does not expose. Publish exact verified scope/role requirements and the [PAT guide](https://supabase.com/docs/guides/platform/personal-access-tokens); do not assume scoped tokens are universally available or default.

## 5. Implementation phases

### Phase A — Installer refactor and tests
- Extract proposed modules under setup/: supabase-management.js (API client), supabase-provisioning.js (orchestrator/state), setup-secrets.js (hidden prompts/secure persistence) and tests using node:test or existing setup test harness. Filenames are proposals, adapt to actual structure.
- Keep current collectSupabaseCredentials() as advanced path. Normalize both modes into current config fields. Add mode selection, detect existing runtime config and checkpoint before any create action; check project-ref consistency across env files/config/checkpoint; reject mismatches unless explicitly resolved.
- Preserve existing noninteractive env-driven setup. Add documented explicit automation flags/env values (e.g. COREZA_SETUP_SUPABASE_MODE, COREZA_SETUP_ORG_SLUG, COREZA_SETUP_PROJECT_NAME, COREZA_SETUP_REGION, COREZA_SETUP_APPROVE_CREATE); require explicit creation approval and target for CI, never block waiting for stdin or silently incur charges. No secrets in command-line flags. Require user-provided password in interactive and noninteractive runs, with hidden confirmation for interactive runs and fail-fast validation in CI.
- Implement default-on retention and explicit opt-out, project binding, credential replacement, secure persistence failure handling and tests. Revise PR #1041's opt-in-only retention; reuse its private atomic file writer. Keep current dependency/prerequisite checks, encryption-key preservation, local history provisioning and Redis logic. Update installer/launcher/main.go (currently calls setup/setup.js at startup) and any other setup entrypoints to distinguish explicit install/resume/maintenance from normal launch. Add mock-based tests before enabling automatic setup.
- Introduce a secret-free, versioned completion marker bound to the selected project ref, verified schema/installer contract version and committed runtime env configuration. Validate marker and matching runtime env/config locally; no PAT, password, management calls, CLI link or migrations on ordinary starts. Missing/incomplete/inconsistent markers must not trigger automatic creation. Existing installations without a marker must enter a safe adoption or explicit maintenance path; document how to adopt and verify without creating another project. If a new installer version needs a database upgrade, show actionable explicit maintenance instructions rather than silently migrating or declaring stale schema verified. Do not use a stale marker to bypass pending recovery.

### Phase B — Organization/project provisioning
- Validate PAT with organization discovery and the authorization gate above. Handle 0/1/many visible organizations, roles, plan/quota checks and creation consent. Checkpoint returned slug/ID, no creation when discovery failed. Verify free-project allowance, available region/compute, billing status and expected costs using supported endpoints or dashboard confirmation where unavailable. Require explicit consent to any potentially billable creation; CI requires explicit noninteractive target and approved cost policy. Never choose paid addons or upgrade plans automatically.
- Display existing projects and avoid reusing arbitrary same-name projects. If already configured or explicitly selected, validate ref and schema; existing project reuse remains advanced (may require DB password); no new credentials required solely for starting an already configured runtime.
- Collect and validate the user's database password before remote creation; use the identical value for the API and CLI. Save both setup credentials privately by default before the first approved mutation, record non-secret operation intent before each mutation, and bind the saved credentials to the confirmed project ref immediately after success. Poll required service readiness (DB, Auth, REST and any necessary Realtime/Storage) using bounded intervals/backoff and overall timeout; do not publish env while provisioning is incomplete.
- Fetch modern keys as above. Support partial availability without creating duplicate keys; reconcile after ambiguous POST response.
- Preserve manual path on permission or feature failures, without abandoning/recreating an in-progress project blindly.

### Phase C — Migration, environment, completion
- Reuse existing read-only classifier, staged fresh bootstrap, archive migration and contract verifier; do not replay full migration directory. Unknown inspection shape or unexpected public objects/history must stop. For existing compatible projects verify read-only and leave history unchanged; incompatible projects follow docs/SETUP.md explicit upgrade procedure.
- Compute an explicit requiresArchiveContract from the fresh-bootstrap/resume lineage and intended history configuration before changing setup order. Current verifyDatabaseContract checks archive_missing only when historyProvisioned or migrated flags are true; these are transient and can be false before env/history provisioning or on resume. Require the archive contract for fresh bootstrap (both staged migrations) and whenever local journal/archive features require it (including enabled remote archive cleanup without a local spool); preserve existing-project compatibility when history is not required. Recheck after history configuration is resolved and before publishing runtime configuration; ensure completed fresh bootstrap has both expected ledger versions and schema contract, not merely a compatible base schema.
- Keep reinspection immediately before push. Use per-install lock and explicit target checks to avoid concurrent writes. If interruption leaves a partially migrated DB, inspect ledger/contract and stop for reviewed recovery; never auto-repair, reset, drop or rerun full DDL. Already-completed contract can be verified and resumed.
- Stage runtime env and validate project/key pairing before publishing. Reuse existing safe env helpers and preserve encryption key, journal UUID/directory/settings, user config, Redis values and ports; no cross-project migration of history or broker credentials. Atomic per-file writes with protected backups/checkpoint and deterministic recovery across files; stop backend before changes, never allow mixed-project startup.
- Map project URL/ref + publishable key to current VITE_ fields; backend gets URL/ref, publishable and secret; market-stream gets URL and secret. Preserve existing runtime env template behavior. PAT/DB password must never enter frontend/backend/market-stream env, root Compose runtime env, frontend build, logs, telemetry or Git.
- Revise setup/validate.js to distinguish runtime readiness from setup/upgrade authorization. Missing PAT/password after successful automatic install must not make runtime validation fail or generate misleading warnings; current missing-value checks are warnings, not errors. Maintenance mode must explicitly require and validate actual nonempty credentials for the pinned CLI path. Runtime validation must check project consistency, nonempty required runtime values (including market-stream), completion/publication state and relevant local configuration without cloud management credentials. Maintenance validation loads saved or explicitly supplied credentials only when needed.
- Verify database contract, expected API grants/RLS, Auth and Data API connectivity, backend health, market-stream connectivity and Redis/local history readiness (per existing platform rules). No broker credentials, orders or production trades needed for setup success.
- Update README, docs/SETUP.md, setup/.env.setup.local.example, ignore rules and any Windows/native/Docker/CI entrypoints that invoke setup. Explain creation costs, mandatory user-provided database password, default local plaintext retention and opt-out, permission safeguards, credential replacement/removal, advanced mode, normal startup versus maintenance, resume, revocation and manual future upgrades.

## 6. State, reliability and security

Proposed durable state machine:
`CREDENTIALS_VALIDATED -> ORGANIZATION_DISCOVERED -> ORG_APPROVED -> ORG_CREATE_INTENT (if needed) -> ORGANIZATION_READY -> PROJECT_APPROVED -> PROJECT_CREATE_INTENT -> PROJECT_CREATED -> SERVICES_READY -> KEY_CREATE_INTENT (per missing key) -> KEYS_READY -> MIGRATION_INTENT (fresh only) -> SCHEMA_VERIFIED -> ENV_PUBLISH_INTENT -> ENV_PUBLISHED -> INSTALLATION_COMPLETE`.

Any uncertain operation transitions to `RECOVERY_REQUIRED` with its pending operation and verified target identity. Existing-resource branches skip creation intents. Record each mutating request intent before execution, including organization, project, individual key creation, migration and multi-file publication; record results separately after confirmation. Never mark complete until local/runtime validation succeeds. Persist completion atomically; block launch while publication is incomplete.
Include failure/recovery metadata, schema version, chosen org slug/ref, operation nonce and plan/region, no raw credentials in JSON. States represent confirmed effects, not attempted requests. Keep local state in a gitignored private path; use restricted permissions (POSIX 0600/0700; Windows user-only ACL or OS credential store). PAT and database password are retained by default in root `.env.setup.local` per Section 3; checkpoint and completion marker remain secret-free. Reuse saved credentials for resume/maintenance or accept explicitly supplied trusted replacements for the same verified project. Verify access and password before migrations; wrong/unavailable password or revoked PAT requires corrective input, not reset or reprovisioning. Opt-out prevents new persistence; no mandatory OS vault. Do not overwrite unrelated credentials or silently delete existing ones. On completion remove temporary copies but retain the private setup file by default; do not claim memory can be securely erased in JavaScript. Keep runtime secret and encryption key in existing protected service env files. Explain how to revoke/replace PAT and remove saved credentials. Normal startup remains independent of the setup file.

Single-process installer lock plus remote target verification. Store intent before network mutation; no blind retry of POST on timeout, 429 or 5xx with unknown outcome. Use unique per-install correlation/name or documented provider idempotency if available; re-list in the same org and require explicit disambiguation if identity cannot be proven. On interrupted org/project/key creation, resume by verified identity; never automatically delete an org/project or reset a database/password as rollback. Recovery shows known ref and dashboard URL and manual remediation. GET retry with bounded exponential jitter; no infinite poll. On cancellation or timeout preserve safe state and report next action. If credentials are revoked mid-run, reauthenticate against the same target.

Use hidden input for all secrets; sanitize error bodies, subprocess stderr and URLs; no shell interpolation of secret values. Only permit child env to contain required credentials. No logging key prefix beyond safe type label. Restrict files/backup permissions and clean temp dirs. Never weaken RLS/grants or Auth configuration to make tests pass. Existing-project config changes, password rotation, Edge Functions, project deletion, plan upgrades and paid addons require separate explicit action, not installer fallback.

## 7. Test matrix / release gates

| Scenario | Expected result |
| --- | --- |
| Valid PAT, zero visible orgs | Warn about visibility; confirm create; exactly one org/project; two manual credentials |
| User-provided password | Hidden entry and confirmation; exact value passed to API and CLI; no generated password |
| Weak/invalid password or mismatch | Retry or cancel before any remote creation; no password exposure |
| CI credentials supplied/missing | Validate trusted inputs without prompts; fail before provisioning if either missing |
| Password with supported special characters | API and CLI receive identical value without quoting/escaping errors or logging |
| Interrupted provisioning | Reuse saved credentials and reconcile same project; prompt if missing/rejected; no automatic reset |
| Default credential retention | PAT and password saved privately without opt-in; exact values round-trip and confirmed ref is bound |
| Crash around organization/project creation | Saved credentials and non-secret checkpoint support same-target recovery; unbound credentials cannot authorize duplicates |
| Credential persistence failure | Stop before mutation or explicit opt-out; after mutation preserve checkpoint; never duplicate resources |
| Expired/revoked retained PAT | Runtime unaffected; maintenance can replace token for same project |
| Retained password correction | Verify actual password before updating saved value; no automatic password reset |
| Unsafe setup file, symlink or permissions | Reject or explicitly correct protection; no insecure reading/writing |
| CI/build and packaging exclusion | No setup file, staging or backups in Git, Docker, release bundles or CI artifacts/caches |
| Scoped PAT cannot create or reach new resources | Explain authorization gap; reauthorize same target or stop without duplicate creation |
| Fresh bootstrap resume, missing archive contract or ledger | Stop; no completion marker or replay of full schema |
| History-enabled existing project, reordered setup | Required archive contract checked before env publish |
| Existing compatible project with history disabled | Preserve current conditional archive contract behaviour |
| Completed install, missing/revoked PAT and DB password | Launcher starts via runtime validation; zero management calls or CLI migrations |
| Missing/stale completion marker or partially published env | Block unsafe launch or enter explicit adoption/maintenance; never silently create project |
| Explicit retention opt-out | No new setup-only secret file or updates; existing file unchanged unless explicitly removed; no mandatory vault dependency |
| One / multiple organizations | Correct selection, no unwanted org creation |
| User declines resource creation | No corresponding POST, no local runtime changes |
| Invalid PAT / 403 / empty malformed response | Clear error; no resource creation on error |
| Quota reached / paid-only region or size | Stop or explicit user-approved alternative; no silent charge |
| 429 / transient GET / timeout | Bounded retries, safe checkpoint |
| Lost response to org/project/key POST | Reconcile or stop for disambiguation; no duplicate create |
| Crash after each state, including before/after env publication | Resume same project; no mixed env or duplicate resource |
| Project provisioning fails / service unhealthy | No migration or runtime publish until ready |
| Modern keys missing or malformed | Create only missing approved keys or stop; no legacy substitution |
| Fresh install | Exact two staged migrations; valid ledger and contract |
| Existing compatible project / repeat install | No DDL, no password reset, no new project, encryption/journal unchanged |
| Existing incompatible or partially migrated project | Refuse destructive action, reviewed upgrade/recovery instructions |
| Revoked PAT after completion | Runtime and runtime validation still succeed; maintenance reauth explicit |
| Windows / Linux / supported macOS and CI | Hidden prompt, locks, secure persistence and launchers behave correctly |
| Secret leak tests | No PAT, DB password or secret key in logs, Git, frontend assets or inappropriate env |
| Two-user isolation and backend checks | Auth, owner RLS, explicit grants, storage/realtime as used, workflow CRUD, history and health pass; no live orders |

Unit/mock tests for every branch, malformed payload, redaction and checkpoint transition; integration against disposable Supabase project with permission to create resources and an explicit budget, including a normal account without privileged migrations endpoint. Verify zero-org behavior using mocks and, if feasible, a real eligible account; never delete user's existing resources to manufacture that condition. Test actual pinned CLI on supported OS/network (including IPv4/pooler path if needed). Run existing setup/env/history tests and backend/frontend smoke tests. Inspect git diff and secret scanning. Record project references only (no secrets) and results in PR. Production readiness requires all gates; no assertion of successful cloud setup until actually tested.

## 8. Delivery sequence and definition of done

1. PR A: refactor credential collection, management client, default-on setup credential retention with opt-out, startup/maintenance separation and mocked tests. Address PR #1041 review gaps before automatic provisioning; no automatic setup default until tests pass.
2. PR B: provisioning state machine, organization/project selection/creation, mandatory user-supplied password, private default-on setup credential retention and recovery; test opt-in automatic path.
3. PR C: integrate existing migrations, explicit archive contract checks, staged env publishing, startup/maintenance separation, validation and docs; run end-to-end matrix; switch new-install default to Automatic only after gates pass. Preserve Advanced and existing-install behavior.

Done means a brand-new supported hosted installation needs exactly two manually entered Supabase credentials (PAT and user-chosen database password), automatically obtains all remaining Supabase configuration, boots successfully, saves both credentials in private `.env.setup.local` by default for maintenance/recovery (unless explicitly opted out), can restart without PAT or DB password, cannot accidentally mutate another project or bill without approval, and survives interruption safely. No automatic database password generation, no generated-password recovery, no mandatory credential-vault dependency. No new runtime dependencies, no changes to trading logic or migration contract. Future OAuth/zero-copy-paste onboarding can be a separate plan.

## 9. Official references

- [Personal access tokens and permission matrix](https://supabase.com/docs/guides/platform/personal-access-tokens)
- [Management API overview](https://supabase.com/docs/reference/api/introduction)
- [Create organization](https://supabase.com/docs/reference/api/v1-create-an-organization)
- [Supabase for Platforms: project creation, health, API keys, migration API restrictions](https://supabase.com/docs/guides/integrations/supabase-for-platforms)
- [API keys](https://supabase.com/docs/guides/getting-started/api-keys)
- [CLI reference](https://supabase.com/docs/reference/cli/introduction)

API details are subject to provider changes. Current docs confirm the provisioning primitives, not Coreza end-to-end behavior. Recheck current changelog, request schemas and account capabilities during implementation. No actual organization/project/database was created while preparing this plan.
