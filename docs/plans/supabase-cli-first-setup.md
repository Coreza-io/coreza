# Supabase CLI-first setup wizard

**Status:** Proposed implementation plan; not implemented or runtime-verified.
**Baseline:** dev at `6e190d2b474e4bef5ad0b0e35c87cdb5e3a175e7`.
**Implementation branch:** `feat/supabase-cli-first-setup` targeting `dev`.
**Delivery:** One implementation feature branch/PR, no separate approval gates between phases. Combined end-to-end verification before release. This document does not change runtime behaviour.

## 1. Objective and scope

Make `node setup/setup.js --wizard` the simplest way to install Coreza with hosted Supabase on Windows, macOS and Linux. Use the official pinned Supabase CLI browser login to obtain a setup-only PAT after explicit user consent. Eliminate manual organization/project creation, custom OAuth app registration, callback configuration, client ID/secret and manual PAT generation for the default path. A Supabase account, network access, explicit authorization, and approval of proposed cloud resources are still required.

Retain manual PAT and existing custom OAuth paths as alternatives, including terminal/noninteractive and existing-project maintenance. Local Docker-hosted Supabase is a separate project, outside this scope. Do not change financial calculations, workflow engine, trading logic, database migrations, or runtime authentication architecture.

### Current baseline

- CLI pinned to Supabase 3.0.0 in `setup/setup.js`.
- PAT-based organization/project creation, project readiness, API key retrieval, migration manifest, schema validation and environment publication already exist.
- Current browser wizard assumes OAuth in several places, including startup of the local broker and organization-specific provisioning. Separate UI from authentication.
- PR #1043 fixed literal localhost OAuth callback, Windows file identity and frontend UUID compatibility; PR #1044 fixed provider-aware credential creation; PR #1045 allocates unique history spool directories; PR #1046 prompts for local OAuth app credentials. Preserve these changes.
- A fresh wizard currently defaults to creating a project when none is configured. Add explicit existing-project selection to prevent duplicates.
- Native macOS detailed history remains unsupported; Windows history remains experimental; Linux uses supported native filesystems. Do not expand those guarantees in this change.

## 2. Feasibility and verification boundary

Source inspection of official Supabase CLI v3.0.0 confirms:
- Official browser login with verification code, token name option, and token persistence.
- `SUPABASE_HOME` isolates CLI state; `SUPABASE_NO_KEYRING=1` bypasses OS keyring; fallback token path is `<SUPABASE_HOME>/access-token`.
- CLI accepts access token from environment for subsequent commands. Browser login must not inherit a token that bypasses interactive login.
- CLI browser login currently issues a PAT with broad account-level permissions (subject to the account's actual roles and quotas). Explain this before login; never imply authorization beyond the account.

References:
- [Supabase CLI login](https://supabase.com/docs/reference/cli/supabase-login)
- [Pinned CLI home documentation](https://github.com/supabase/cli/blob/v3.0.0/apps/cli/docs/supabase-home.md)
- [Pinned login handler](https://github.com/supabase/cli/blob/v3.0.0/apps/cli/src/commands/login/login.handler.ts)
- [Pinned browser login](https://github.com/supabase/cli/blob/v3.0.0/apps/cli/src/command-internal/ensure-login.ts)
- [Pinned credential storage](https://github.com/supabase/cli/blob/v3.0.0/apps/cli/src/auth/command-credentials.layer.ts)
- [Supabase Management API](https://supabase.com/docs/reference/api/introduction)

Source support is not a live login test. Verify CLI 3.0.0 installed through npm, actual token format/path, prompt and browser behaviour, child cancellation and private-file semantics on all three platforms. Do not rely on unverified output parsing or private auth endpoints. If isolated browser login cannot be supported safely on a platform, offer the manual PAT path with an actionable explanation rather than touching the user's normal CLI credentials or silently changing the pinned version.

## 3. Target experience

1. Run `node setup/setup.js --wizard`; lock setup, check prerequisites and launch local setup UI.
2. Choose authentication (CLI browser login default, manual PAT, custom OAuth advanced).
3. Review full-account-access disclosure and explicitly initiate CLI login; sign in through official Supabase flow and enter verification code if prompted.
4. Acquire and validate a setup-only token; list authorized organizations.
5. Select an existing organization or approve creating a new one, including account/quota/billing constraints.
6. Select an existing project or review creating a new project (name, region, plan/cost and password).
7. For an existing project, supply its existing database password; never reset it automatically. For new project, choose/confirm or optionally generate a strong password and provide a safe way for user to save it.
8. Provision/verify cloud resources, retrieve keys, prepare environments, apply the explicit migration manifest, verify database/schema and initialize approved history/Redis configuration.
9. Clean up temporary CLI credentials, show installation outcome, provide named-token revocation guidance and start Coreza normally without setup credentials.

Manual PAT and custom OAuth remain available. For headless/CI use existing explicit terminal/noninteractive input path; no automatic browser launch or prompting when required input is unavailable. Do not initiate cloud mutation before explicit review/approval. A configured project or unresolved provisioning intent takes precedence over a new selection.

## 4. Implementation phases

### Phase 1 — Official CLI login and isolated credential handoff

New module `setup/supabase-cli-auth.js`.

- Reuse a shared pinned CLI command/version definition; do not introduce a floating version or second installation mechanism.
- Allocate a unique, installer-owned private directory outside checkout and cloud-sync paths. POSIX permissions 0700 directory and 0600 file; Windows current-user ACL with trusted system principals, verified before writing. Reuse existing private-file primitives where applicable. Reject links, junctions, unexpected file types, unsafe ownership/permissions and path escapes; read bounded token file via safe open and identity checks.
- Launch pinned `npx --yes supabase@3.0.0 login` with a unique, non-secret setup token name (verify `--name` contract), using argument arrays and the existing safe Windows executable-launch approach. No secrets in arguments.
- Child environment: restricted allowlist for OS/runtime/network needs, explicit isolated `SUPABASE_HOME` and `SUPABASE_NO_KEYRING=1`. Exclude inherited `SUPABASE_ACCESS_TOKEN`, OAuth secrets, database passwords, runtime keys, profile/config overrides and any other credential leakage. Avoid inheriting a project profile that redirects token storage; run with a controlled working directory. Do not disable TLS verification.
- Verification-code entry: use official CLI prompt in terminal with exclusive stdin ownership, or supported wizard integration if proven reliable on all OSes. Inspect the actual pinned behaviour; piped non-TTY stdin may be treated as a token, not browser login. Do not implement a fake TTY or unofficial auth protocol without review. UI must clearly instruct user where to enter code and support copy/paste. Do not scrape sensitive stdout or expose a reusable token in logs.
- Bound login duration; support cancellation and clean up owned subprocess tree, including npm child and browser launch behaviour. Never kill unrelated CLI/browser processes.
- On successful exit, read only the expected private access-token file; validate with existing `isPersonalAccessToken` and confirm actual account access through Management API. A success message alone is not authentication proof. Do not write the token to parent process.env.
- Delete isolated token directory promptly after validated handoff, and on all completion/error/cancel paths. Record non-secret ownership metadata for safe stale-directory recovery after process termination; never sweep unrelated temp directories. If cleanup fails, report it and provide exact safe remediation and revocation instructions.

### Phase 2 — Unify authentication paths

- Decouple setup UI lifecycle from auth mode. Start local OAuth broker only when OAuth selected; CLI/PAT never require port 8787, app credentials or OAuth callback. Retain custom OAuth behaviour and hosted HTTPS broker validation.
- Introduce explicit auth modes CLI/manual PAT/custom OAuth. CLI mode obtains a PAT, not a new credential architecture. Route CLI and manual PAT through existing PAT Management API and Supabase CLI command handling.
- Preserve supplied environment credentials, explicit mode overrides, `.env.setup.local` maintenance, and noninteractive semantics; define precedence in docs and reject conflicting modes/credentials. Pending installation target and persisted binding cannot be silently replaced by newly selected auth.
- Remove unconditional `this.oauth.org` and UI-implies-OAuth assumptions in `setup/setup.js` and provisioning; distinguish OAuth organization-restricted grants from PAT account access. Maintain OAuth grant checks and refresh behaviour.
- Verify authentication once before resource selection. Use the setup token only in scoped Management API calls and the existing CLI subprocess environment, never npm installs, browser-launch child environment, frontend/backend/market-stream runtime or logs.

### Phase 3 — Organization selection/creation

- Reuse `listOrganizations()` and `createOrganization(name)` in `setup/supabase-management.js`.
- Offer existing organization selection (including one visible organization), and explicit new organization creation where the token/account permits it.
- Zero organizations: offer new organization creation, not an implicit mutation. Multiple organizations: display names/slugs, plan information when provided, and require selection.
- Record approved creation intent before mutation; reconcile known results and ambiguous timeouts through existing provisioning record logic. Never retry an ambiguous POST blindly, or select an unrelated organization by name alone.
- Surface account restrictions, quota, pricing, insufficient permissions and unsupported scoped PAT grants. OAuth mode remains tied to authorized organization; no automatic privilege escalation.

### Phase 4 — Project selection and password handling

- List authorized projects in chosen organization through existing Management API. Offer new project or existing project; do not create a duplicate simply because fresh checkout lacks local environment.
- Existing project: require explicit selection, verify its org/project identity and access, inspect supported database/migration state, request existing postgres password, and preserve runtime keys and encryption key where existing installation provides them. No password reset. Use existing project bootstrap/adoption checks; do not apply Coreza migrations to an unrelated nonempty database.
- New project: choose name/region; show organization, plan/default compute and possible charges before approval. Require strong password and confirmation; optional secure generation must be explicitly chosen and recoverable by user.
- Respect pending provisioning record, existing runtime binding and explicit project selection. Preserve project IDs and pending intent across retry; reject incompatible target switches. Keep approval specific to the exact resource and operation.
- Reuse ready polling, approved key creation and retrieval, and existing API key validation; never silently regenerate/delete keys or projects.

### Phase 5 — Reuse provisioning and runtime configuration

- Keep explicit Supabase CLI 3.0.0 target/flag contract, database inspection, baseline/migration ledger guards, migration manifest, schema and runtime access verification, atomic/private environment publication and setup phase state.
- Preserve existing encryption keys and local history spool binding. New spools use unique project-ref/spool-UUID paths from PR #1045; existing path/UUID, ownership, retention, quotas, platform checks and explicit overrides remain intact. No automatic spool adoption/deletion.
- Preserve supported Redis startup and dependency checks. Clearly report missing Redis, Node/npm, platform/native module or filesystem prerequisites.
- Continue to validate runtime configuration before declaring success. Coreza normal startup must not need a PAT, browser login or running OAuth broker.

### Phase 6 — Credential security and cleanup

- Clearly disclose that CLI login creates a broad account-level PAT; recommend scoped/manual PAT alternative when feasible. User must consent; do not silently authenticate or create resources.
- Default CLI-generated PAT to temporary use only, independent of existing manual PAT/OAuth retention defaults. Do not write it to `.env.setup.local`, runtime files, source, logs or telemetry. Keep optional DB password retention separate from PAT retention so retry can be safe without retaining full access.
- On a new CLI auth attempt, preserve unrelated pre-existing retained credentials unless explicitly replacing them; do not accidentally read saved OAuth tokens as the new PAT. Cleanup must target only credentials created by the current setup.
- Clear in-memory references and scoped child environments on exit (best effort; JavaScript strings are not guaranteed zeroized). Protect runtime secret key/encryption key; only publishable key belongs in frontend.
- Delete isolated credentials on success/failure/cancel. Local deletion does NOT revoke the remote PAT. Display named-token revocation guidance and dashboard link: https://supabase.com/dashboard/account/tokens . Verify any supported remote revocation mechanism before implementing automatic revocation; never revoke other tokens. Do not use ordinary CLI logout against the user's normal profile. Ensure a failed login that minted a token can still be identified and revoked.
- Document that re-running setup may require new browser authorization; runtime restart does not.

### Phase 7 — Recovery and failure handling

| Failure | Required response |
| --- | --- |
| Browser cannot open | Show official login URL/instructions, keep authorization bounded |
| Denial, wrong code or cancellation | Retry through supported CLI flow or return to auth selection; cleanup |
| Expired/revoked/invalid token | Reauthenticate, preserve provisioning state |
| No account access / insufficient scope | Explain required permission; do not bypass |
| Cloud quota/cost/region failure | Stop with actionable result; preserve approved target/intent |
| Ambiguous organization/project creation | Reconcile exact persisted intent before retry; never blindly duplicate |
| Wrong DB password | Prompt for existing password; no reset |
| Key/migration/schema failure | Preserve existing credentials/config and explicit project binding; resume existing safeguards |
| History or Redis failure | Preserve cloud project and provisioning records; report actual blocker |
| Process killed or stale setup lock | Recover safely using ownership/lock checks; do not remove another active process's lock |
| Temporary directory cleanup failure | Report, provide safe cleanup and token revocation instructions |

Use bounded retries for safe reads only; mutation retries must follow existing intent reconciliation. Do not automatically delete cloud resources as rollback.

### Phase 8 — Documentation and cross-platform validation

Update README, docs/SETUP.md and existing OAuth broker README with new default flow, advanced modes, prerequisites, full-access warning, token retention/revocation, copy/paste and recovery instructions. Document pinned CLI and platform-specific limitations.

Windows: private ACL and Windows launch/cancel semantics, fixed NTFS journal experimental opt-in.
macOS: Intel/Apple Silicon, POSIX permissions, Docker/Linux container or history off for detailed journal.
Linux: POSIX permissions, supported filesystem and flock, Redis and journal readiness.
Do not claim support until verified on the actual platform.

## 5. Proposed file changes

| File | Change |
| --- | --- |
| setup/supabase-cli-auth.js | New CLI login, isolated token acquisition, cleanup |
| setup/setup.js | Auth selection, lifecycle and integration |
| setup/supabase-management.js | Reuse/review organization/project operations |
| setup/supabase-provisioning.js | UI-independent auth, target selection and intent reconciliation |
| setup/setup-ui.js | Wizard authentication/selection states and cancellation |
| setup/ui/setup-client.js | Authentication chooser and safe prompts |
| setup/ui/index.html, setup/ui/setup.css | Only necessary wizard UI changes |
| setup/setup-secrets.js, setup/backendEnv.js | Reuse/extend scoped env and private-file helpers as needed |
| README.md, docs/SETUP.md, services/supabase-oauth-broker/README.md | Updated setup instructions |

Avoid changes outside installer/docs except necessary focused test fixtures. No additional dependencies unless justified by verified cross-platform need.

## 6. Combined acceptance and release gates

One feature PR, no separate approval gates between phases. Verify the final combined implementation; no live verification is claimed by this plan.

### Authentication
- [ ] Clean `--wizard` without any OAuth env variables starts official CLI browser login after consent.
- [ ] Pinned CLI completes verification and token handoff on Windows, macOS and Linux.
- [ ] Existing user CLI home, keychain, token and profile are unaffected.
- [ ] Manual PAT, custom local/hosted OAuth and headless terminal paths continue working.
- [ ] Denied/cancelled/timed-out login stops only owned child processes and cleans temporary credentials.

### Provisioning
- [ ] Zero, one and multiple organizations: safe selection and explicit creation approval.
- [ ] Create new project and connect existing project using existing password, no reset.
- [ ] Quota, insufficient permission and wrong database password produce clear actionable errors.
- [ ] Interrupted creation/retry does not duplicate organizations/projects; configured project preserved.
- [ ] Correct API keys, migration ledger, schema validation, private env publication and startup binding.

### Security
- [ ] PAT absent from logs, arguments, runtime env files, npm/browser child processes and retained setup files by default in CLI mode.
- [ ] Private token path, ownership, permission and link/reparse-point guards on supported OSes.
- [ ] No default keychain/profile modification; stale owned temp directory recovered safely.
- [ ] Named token revocation guidance; no misleading claim that local removal revokes remote PAT.
- [ ] Restart without PAT or OAuth broker.

### Fresh installation and Coreza functionality
- [ ] Windows clean install (including pre-existing history spool from another checkout).
- [ ] macOS Intel/Apple Silicon where supported, history off or supported container.
- [ ] Linux clean install with supported history journal.
- [ ] Redis/backend/market-stream/frontend healthy; create workflow on localhost and supported LAN access (HTTPS for sensitive network access).
- [ ] Connect Alpaca credential from Backtest Init; existing provider-switch stale credential issue tracked separately.
- [ ] Complete representative backtest, verify results and history where supported.
- [ ] Retry, upgrade and restart preserve existing project and history binding.

Record platform/version, exact scenarios, observed outcomes, unresolved limitations and release verdict. Do not substitute code review for runtime authentication/installation validation. Use disposable Supabase projects with explicit approval for cloud mutations. No production readiness claim until release gates pass.

## 7. Final decision

Default interactive cloud onboarding should be official Supabase CLI browser login, with manual PAT and custom OAuth retained. Validate isolated token handoff first within the implementation branch; reuse the existing setup architecture rather than duplicating provisioning. If CLI compatibility or private credential storage fails, keep the safe supported manual PAT alternative. No custom OAuth app registration is required for the proposed default path.

The plan assumes user-authorized account access and cloud resource approval. It does not guarantee free quota, automatic account signup, local self-hosting, or flawless cross-platform execution before validation.
