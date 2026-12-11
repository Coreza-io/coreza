# Single-token Supabase provisioning for Coreza

Status: proposed implementation plan (documentation only).
Target: `dev`. Scope: installer and setup tooling, not trading/runtime architecture.

## 1. Goal and success criteria

A first-time hosted Supabase user should be able to run `node setup/setup.js`, paste one personal access token (PAT), select/confirm an organization and region, approve resource creation, and obtain a working Coreza installation. No manual project creation, project ref, URL, publishable key or secret key entry for the new-project path. Database password generation is the default (one manual credential total); users may optionally enter and confirm their own database password (two manual credentials total). Supabase account registration and PAT creation still happen in the user's browser. A PAT is a powerful account credential; explain its access and recommend revocation when no longer needed. Do not claim all accounts can provision free resources.

Default to Automatic setup (new dedicated project); offer Advanced setup (existing project/manual credentials). Existing deployments should be detected before new provisioning; offer resume/reuse and never silently replace a configured project. Do not change application runtime credentials, database schema semantics, encryption, brokers, Redis, workflow engine, market-stream, backtesting or deployment defaults. OAuth, local/self-hosted Supabase provisioning and automatic existing-project upgrades are out of scope.

## 2. Current dev baseline

- [setup/setup.js](../../setup/setup.js): run() currently checks prerequisites, installs dependencies, collects credentials, generates encryption key, writes env files, runs CLI, starts Redis, validates. collectSupabaseCredentials() prompts for project ref/URL, publishable key, secret key, PAT and DB password (five manual values; URL is derived).
- Supabase CLI is pinned to 3.0.0. inspectDatabase() uses POST /v1/projects/{ref}/database/query/read-only. runSupabaseCli() links the selected ref and checks the database state. Fresh-only bootstrap stages setup/database-schema.sql as 00000000000000_coreza_initial_schema.sql plus 20261209090000_backtest_history_archive.sql, rechecks emptiness and uses explicit remote db push --yes --skip-vault; verifies setup/database-contract.sql. Existing projects are checked without DDL or history modification.
- [setup/validate.js](../../setup/validate.js) currently requires PAT and password in setup/.env.setup.local; runtime env files are separately validated.
- [docs/SETUP.md](../SETUP.md) documents existing-project upgrade safeguards, history spool provisioning, runtime environment preservation and deployment. Preserve all of them, including the rls_auto_enable() exception, no Edge Functions/seed deployment and no automatic repair/replay of migration history.
- The installer currently publishes runtime config before the remote schema checks. Automatic provisioning should stage it and publish only after the target passes the contract; preserve existing env values and journal identities on upgrades.

## 3. User experience and decision flow

```text
Start -> detect existing installation / pending state
  -> resume or advanced reuse (explicit target; no new project)
  -> otherwise Automatic (default)
     -> hidden PAT prompt, validate and list organizations
     -> successful empty list? confirm and create organization
     -> one org? display and confirm
     -> multiple orgs? select by slug (show names, role, plan if available)
     -> list existing projects for selected org; show possible costs/limits
     -> choose name (Coreza by default), available region, confirm create
     -> choose DB password: auto-generate (default) or enter own (hidden + confirm)
     -> validate and checkpoint chosen DB password securely
     -> create dedicated project, checkpoint returned ref
     -> poll service readiness
     -> retrieve modern API keys; create missing keys only for confirmed new project
     -> reuse existing schema inspection + explicit remote CLI migration path
     -> verify database contract
     -> stage and publish env + preserve history setup behavior
     -> Redis/local validation/runtime smoke tests
     -> success; clear transient secrets, show project dashboard and next steps
```

Organization/project/region choices and consent are not extra credentials. Use zero or one explicit confirmation for resource creation only where both intended resources and their costs are known; when no organization exists, confirm organization creation first and then confirm project cost/placement. Do not default to a paid plan or compute addon. If quota, billing, price or permission is uncertain, explain and require user action; no silent fallback to paid resources. Existing organizations are never upgraded automatically. A successful empty list only means no organizations visible to this token; display that caveat and offer retry with correct access or creation. HTTP errors are never treated as an empty list.

### Database password choice (new project only)

```text
Supabase Database Password
1. Automatically generate a secure password (Recommended)
2. Enter your own password
Select an option [1]:
```

- Default: generate a provider-compatible password using cryptographically secure randomness; no additional credential entry.
- Custom: accept the user's new password through masked input, ask for confirmation through masked input, reject mismatches or weak/provider-incompatible values before project creation, and offer retry or return to generation. Do not silently trim or transform the password. Do not echo either input or store the confirmation. Use current Supabase password constraints and a documented local strength policy; support valid special characters without shell interpolation.
- Both options use the same selected password for project creation (`db_pass`) and CLI migrations (`SUPABASE_DB_PASSWORD`). Securely checkpoint before POST and make it available for maintenance in user-approved protected storage. Never generate a replacement password on resume after creation may have occurred.
- For noninteractive automatic setup, generate by default when no password is supplied; allow an explicitly supplied `SUPABASE_DB_PASSWORD` from a trusted secret environment/store as the custom option. Validate it without interactive confirmation in CI. Never accept a password through command-line flags or log it. If custom mode is explicitly selected without a password, fail before provisioning rather than prompting in CI.
- This choice is only for a newly created project. Existing-project mode uses its actual existing password where required; never reset an existing database password automatically.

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

Obtain the new database password before project creation using the selected password mode: default generation via crypto.randomBytes (at least 32 bytes of entropy, provider-compatible format), or validated, confirmed user input (or explicitly supplied noninteractive secret). Do not try retrieving an existing database password from the API; never reset it for an existing project. Derive hosted URL from validated ref. Select a supported sb_publishable_ key and sb_secret_ key, preferably default when unambiguous. If absent, create as documented after readiness and consent, then re-list. Never accidentally select legacy anon/service_role keys for the automatic modern-key path; explain unsupported account/API capability and offer manual mode. Do not rotate/delete existing keys.

Retain pinned CLI 3.0.0 and its tested migration ledger semantics. Supabase's Management API migration endpoint is restricted to select customers per platform docs; do not depend on it, raw SQL migration substitutes, passwordless DB access, or CLI upgrade for this phase. Inject PAT + selected DB password only into scoped CLI subprocess env and retain explicit target. Check pinned CLI help and real project behavior.

## 5. Implementation phases

### Phase A — Installer refactor and tests
- Extract proposed modules under setup/: supabase-management.js (API client), supabase-provisioning.js (orchestrator/state), setup-secrets.js (hidden prompts/secure persistence) and tests using node:test or existing setup test harness. Filenames are proposals, adapt to actual structure.
- Keep current collectSupabaseCredentials() as advanced path. Normalize both modes into current config fields. Add mode selection, detect existing runtime config and checkpoint before any create action; check project-ref consistency across env files/config/checkpoint; reject mismatches unless explicitly resolved.
- Preserve existing noninteractive env-driven setup. Add documented explicit automation flags/env values (e.g. COREZA_SETUP_SUPABASE_MODE, COREZA_SETUP_ORG_SLUG, COREZA_SETUP_PROJECT_NAME, COREZA_SETUP_REGION, COREZA_SETUP_APPROVE_CREATE); require explicit creation approval and target for CI, never block waiting for stdin or silently incur charges. No secrets in command-line flags. Support both password choices in the shared secret-input layer, including explicit custom-mode validation for noninteractive runs.
- Keep current dependency/prerequisite checks, encryption-key preservation, local history provisioning, Redis logic and launcher behavior. Add mock-based tests before enabling automatic setup.

### Phase B — Organization/project provisioning
- Validate PAT with organization discovery. Handle 0/1/many visible organizations, roles, plan/quota checks and creation consent. Checkpoint returned slug/ID, no creation when discovery failed.
- Display existing projects and avoid reusing arbitrary same-name projects. If already configured or explicitly selected, validate ref and schema; existing project reuse remains advanced (may require DB password); no new credentials required solely for starting an already configured runtime.
- Obtain and securely checkpoint the selected database password before project creation; use the identical value for the API and CLI. Persist operation intent before mutating calls and project ref immediately after success. Poll required service readiness (DB, Auth, REST and any necessary Realtime/Storage) using bounded intervals/backoff and overall timeout; do not publish env while provisioning is incomplete.
- Fetch modern keys as above. Support partial availability without creating duplicate keys; reconcile after ambiguous POST response.
- Preserve manual path on permission or feature failures, without abandoning/recreating an in-progress project blindly.

### Phase C — Migration, environment, completion
- Reuse existing read-only classifier, staged fresh bootstrap, archive migration and contract verifier; do not replay full migration directory. Unknown inspection shape or unexpected public objects/history must stop. For existing compatible projects verify read-only and leave history unchanged; incompatible projects follow docs/SETUP.md explicit upgrade procedure.
- Keep reinspection immediately before push. Use per-install lock and explicit target checks to avoid concurrent writes. If interruption leaves a partially migrated DB, inspect ledger/contract and stop for reviewed recovery; never auto-repair, reset, drop or rerun full DDL. Already-completed contract can be verified and resumed.
- Stage runtime env and validate project/key pairing before publishing. Reuse existing safe env helpers and preserve encryption key, journal UUID/directory/settings, user config, Redis values and ports; no cross-project migration of history or broker credentials. Atomic per-file writes with protected backups/checkpoint and deterministic recovery across files; stop backend before changes, never allow mixed-project startup.
- Map project URL/ref + publishable key to current VITE_ fields; backend gets URL/ref, publishable and secret; market-stream gets URL and secret. Preserve existing runtime env template behavior. PAT/DB password must never enter frontend/backend/market-stream env, root Compose runtime env, frontend build, logs, telemetry or Git.
- Revise setup/validate.js to distinguish runtime readiness from setup/upgrade authorization. Missing PAT/password after successful automatic install must not make runtime validation fail. Keep explicit CLI credential validation for maintenance and advanced setup.
- Verify database contract, expected API grants/RLS, Auth and Data API connectivity, backend health, market-stream connectivity and Redis/local history readiness (per existing platform rules). No broker credentials, orders or production trades needed for setup success.
- Update README, docs/SETUP.md, setup/.env.setup.local.example, ignore rules and any Windows/native/Docker/CI entrypoints that invoke setup. Explain creation costs, both database password choices and secure recovery, advanced mode, resume, revocation and manual future upgrades.

## 6. State, reliability and security

Proposed durable state machine:
`DISCOVERED -> ORG_APPROVED -> ORG_READY -> PROJECT_APPROVED -> CREATE_INTENT -> PROJECT_CREATED -> SERVICES_READY -> KEYS_READY -> SCHEMA_VERIFIED -> ENV_PUBLISHED -> COMPLETE`.
Include failure/recovery metadata, schema version, chosen org slug/ref, operation nonce and plan/region, no raw credentials in JSON. States represent confirmed effects, not attempted requests. Keep local state in a gitignored private path; use restricted permissions (POSIX 0600/0700; Windows user-only ACL or OS credential store). Persist the selected password (generated or user-defined) before POST in an OS-backed protected store or encrypted store with independent key; never pretend encryption is safe if its key is next to ciphertext. PAT is ephemeral by default; on resume request it again unless explicitly supplied securely. If safe secret persistence is unavailable, stop before remote creation or require explicit secure storage fallback. On completion remove temporary secret copies and keep DB password in user's approved protected storage for future maintenance; never silently discard the only copy. For a resumed installation, recover the original selected password or request the same password securely when necessary; if unavailable, stop for explicit user-managed recovery rather than generating a new password or resetting the database. Existing explicitly retained setup-only credentials remain supported for advanced/CI use. Explain how to revoke PAT and reauthorize upgrades.

Single-process installer lock plus remote target verification. Store intent before network mutation; no blind retry of POST on timeout, 429 or 5xx with unknown outcome. Use unique per-install correlation/name or documented provider idempotency if available; re-list in the same org and require explicit disambiguation if identity cannot be proven. On interrupted org/project/key creation, resume by verified identity; never automatically delete an org/project or reset a database/password as rollback. Recovery shows known ref and dashboard URL and manual remediation. GET retry with bounded exponential jitter; no infinite poll. On cancellation or timeout preserve safe state and report next action. If credentials are revoked mid-run, reauthenticate against the same target.

Use hidden input for all secrets; sanitize error bodies, subprocess stderr and URLs; no shell interpolation of secret values. Only permit child env to contain required credentials. No logging key prefix beyond safe type label. Restrict files/backup permissions and clean temp dirs. Never weaken RLS/grants or Auth configuration to make tests pass. Existing-project config changes, password rotation, Edge Functions, project deletion, plan upgrades and paid addons require separate explicit action, not installer fallback.

## 7. Test matrix / release gates

| Scenario | Expected result |
| --- | --- |
| Valid PAT, zero visible orgs | Warn about visibility; confirm create; exactly one org/project; only one manual credential with default password mode |
| Default password mode | Secure generated password; same value used for project creation and migrations; no additional credential prompt |
| Custom password mode | Hidden entry and confirmation; accepted password used unchanged for creation and migrations; two manual credentials total |
| Weak/invalid password or mismatch | Retry or switch to generation before project creation; no password exposure |
| CI custom password supplied/missing | Validate trusted secret input without prompts; fail before provisioning if custom mode lacks password |
| Password with supported special characters | API and CLI receive identical value without quoting/escaping errors or logging |
| Interrupted provisioning in either password mode | Resume with original password; no replacement generation or automatic reset |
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

1. PR A: refactor existing credential collection, management client and mocked tests; no changed default until tests pass.
2. PR B: provisioning state machine, organization/project selection/creation, secure secrets and recovery; test opt-in automatic path.
3. PR C: integrate existing migrations, staged env publishing, validation and docs; run end-to-end matrix; switch new-install default to Automatic only after gates pass. Preserve Advanced and existing-install behavior.

Done means a brand-new supported hosted installation needs one manually entered Supabase credential, automatically obtains all remaining required values (including a generated password by default, with an optional user-defined password), boots successfully, can restart without PAT, cannot accidentally mutate another project or bill without approval, and survives interruption safely. No new runtime dependencies, no changes to trading logic or migration contract. Future OAuth/zero-copy-paste onboarding can be a separate plan.

## 9. Official references

- [Management API overview](https://supabase.com/docs/reference/api/introduction)
- [Create organization](https://supabase.com/docs/reference/api/v1-create-an-organization)
- [Supabase for Platforms: project creation, health, API keys, migration API restrictions](https://supabase.com/docs/guides/integrations/supabase-for-platforms)
- [API keys](https://supabase.com/docs/guides/getting-started/api-keys)
- [CLI reference](https://supabase.com/docs/reference/cli/introduction)

API details are subject to provider changes. Current docs confirm the provisioning primitives, not Coreza end-to-end behavior. Recheck current changelog, request schemas and account capabilities during implementation. No actual organization/project/database was created while preparing this plan.
