# Coreza — OAuth-first Supabase setup (Dyad-style)

Status: proposed implementation plan; target dev. Delivery decision: implement the entire OAuth-first feature in one integrated implementation effort/PR. Phases are logical work packages, not sequential approval or test gates. Perform the combined functional, security and live compatibility validation only after the complete implementation is ready; do not stop after Phase 0 or Phase 1 for separate validation or user approval. Preserve in-product authorization, project/cost consent and all fail-closed runtime checks.
Supersedes the onboarding/authentication direction in [the consolidated PAT provisioning plan](supabase-automated-setup-remaining-phases.md), while retaining its provisioning, migration and simple installer safeguards. Earlier plans remain historical references.
Baseline: [PR #1041](https://github.com/Coreza-io/coreza/pull/1041), head ecbc33a7ef3ba950878a07d54a16e44db409af1a, open at planning time. PR description reports opt-in PAT-based automatic provisioning, syntax checks and diff checks, but no functional/live verification. Rebase on final accepted implementation; do not duplicate its organization/project/key provisioning.

## 1. Objective and final user experience

The user opens Coreza setup, clicks Connect Supabase, authorizes Coreza in their system browser, returns to setup, enters and confirms their own database password, selects/confirms project name, region and cost, and clicks Create Coreza Project. Coreza automatically obtains delegated access, provisions the user's hosted Supabase project, retrieves runtime keys, applies the existing schema and completes installation.

One manually entered Supabase credential (the user-chosen DB password); confirmation is not a second credential. Browser login, organization selection, authorization, project choices and resource approval still require user actions. No manual PAT generation/copy, project ref, URL or API keys on the successful OAuth automatic path.

Suggested local wizard (small setup-only browser page, not the trading application):
- Step 1: Connect Supabase; opens provider authorization. Show connecting, authorized organization, reconnect and cancel states.
- Step 2: masked Database Password / Confirm Database Password. Reject mismatch or invalid values; never auto-generate or reset the password.
- Step 3: organization, proposed name Coreza, supported region, expected cost/quota and Create Coreza Project confirmation.
- Step 4: progress (project creation, readiness, keys, migration, validation), final success and start instructions. Failure shows actionable redacted error and confirmed project ref when known.
- Advanced setup link: retain manual PAT automatic mode and existing-project manual setup; use current CLI prompts for headless/CI. Existing installations default to same-project verification, never silently provision a new project.

The setup UI must start before the user's Supabase project or Coreza runtime exists. Do not make initial setup depend on React/Vite, backend, Redis, user authentication tables or an already configured user database.

## 2. Research and architectural decision

Supabase Management OAuth (not Supabase Auth signInWithOAuth for end users) uses authorization code, state, PKCE S256 and confidential client authentication at token exchange. See [official OAuth guide](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration). The app is registered once by Coreza maintainers; users need not register their own OAuth app.

Dyad's public implementation provides useful precedent:
- [supabase_return_handler.ts](https://github.com/dyad-sh/dyad/blob/main/src/supabase_admin/supabase_return_handler.ts) receives access/refresh tokens and stores them with organization and expiry information.
- [supabase_management_client.ts](https://github.com/dyad-sh/dyad/blob/main/src/supabase_admin/supabase_management_client.ts) sends refresh requests to https://supabase-oauth.dyad.sh/api/connect-supabase/refresh.
- [Dyad integration guide](https://www.dyad.sh/docs/integrations/supabase).
This confirms a local client plus hosted OAuth service pattern; it does not establish Dyad's complete server-side implementation or license permission to copy code. Implement Coreza's own secure flow. Do not call Dyad's service.

Recommended design: local setup-only Node process + minimal Coreza-operated HTTPS OAuth broker. Broker is a separate deployment, not the user's Supabase project, and is not required by trading runtime. It holds OAuth client secret and handles provider exchange/refresh; provisioning API calls and database password remain local. Hosting implementation can be a small serverless service (existing suitable Coreza-owned hosting preferred; no assumed host or account). Use placeholder https://<coreza-oauth-host> until actual domain is registered and deployed.

Do not distribute OAuth client secret in GitHub, public env examples, Windows binary, browser bundle, frontend VITE_ variables or local installer. Do not use a public-client flow unless Supabase explicitly supports that mode for Management OAuth and the final integrated verification proves it; PKCE alone does not remove confidential-client authentication.

## 3. Phase 0 — Provider integration design and maintainer prerequisites

Implement this work package alongside Phases 1–4, without a separate feasibility spike, live test, validation checkpoint or approval between phases. Use current official API documentation and pinned CLI source to guide implementation. External app registration, secret injection, deployed broker and actual provider authorization are prerequisites for the final integrated test, not blockers to implementing the source code, UI, configuration templates and other phases. Do not embed credentials or fabricate deployment details. The live verification tasks below all belong to the combined final validation in Section 9:
1. Implement dev/production OAuth configuration and document how Coreza maintainers register apps (dashboard Organization Settings > OAuth Apps), publishing/approval requirements, exact HTTPS callback and grant options. Actual registration, hosted deployment and secret configuration must be available for the final integrated validation. Do not publish production app or create paid resources without authorization.
2. Document provider-supported grants for organization-wide future projects, project creation, project/health/readiness, org list/entitlement/region, key listing/reveal/create, read-only SQL and pooler/CLI metadata. Verify endpoint-specific scopes in [OAuth scope guide](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration/oauth-scopes) and [scoped access](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration/scoped-access). Do not request unrelated storage/auth write, deletion or edge-function privileges. Some provider scopes bundle read/write actions; document unavoidable broad permission and request consent. Do not assume a scope name from a PAT maps directly to OAuth.
3. Verify the authorization covers newly created projects. Prefer organization-wide grant for Automatic; project-restricted grant cannot be assumed to cover new projects. Read actual returned grant/scope/project_refs and verify subsequent API access. For a user with no org, default OAuth flow should guide creation in Supabase dashboard then reconnect; do not promise OAuth can create organizations before an organization grant exists. PAT fallback can retain approved org-creation feature where provider permits. Supabase says new accounts normally receive a default org; account roles/visibility can differ.
4. **Final integrated compatibility check: pinned CLI 3.0.0.** Current setup/supabase-management.js explicitly rejects anything except sbp_ PAT; CLI may also validate token prefix or use endpoints outside OAuth grant. During final validation, test real OAuth token with exact pinned CLI and current link, migration list, staged db push flags against a disposable project with correct/incorrect DB passwords. Inspect pinned source and actual help; do not claim the token works just because HTTP Management API accepts it. Verify auth scope, actual password usage, remote target and ledger. Never rename or fake token prefix, silently use unrelated cached CLI PAT, or bypass checks.
5. If CLI accepts OAuth and scope is sufficient, reuse existing linked migration path unchanged. If not, assess password-authenticated CLI direct database target mode using documented --db-url or supported equivalent; preserve exact migration files, transaction/ledger semantics, TLS and pooler/IPv4 support. Do not pass secret-bearing DB URL in process args if exposed; use a supported secure credential transport (verified CLI env/credential mechanism) and percent-encode URL components when needed. Confirm target identity, no accidental local DB, wrong password fails, same ledger and contract checks. Implement the documented secure route in the integrated change where source inspection supports it; enable the route for released users only after final equivalence and secret-safety tests. No raw SQL substitute, manual migration ledger writes, automatic CLI upgrade or assumption of privileged Management API migration endpoint; [platform guide](https://supabase.com/docs/guides/integrations/supabase-for-platforms) limits that endpoint to approved customers. If no secure supported route works, keep PAT mode with clear explanation and block OAuth automatic default until resolved. One-password setup remains a target, not a proven guarantee.
6. Verify read-only schema/ledger endpoint permits selected OAuth grants, key retrieval and readiness for normal user org; test scope denial and expired/revoked grants. If scope cannot support required operation, show reauthorization/advanced fallback; do not silently broaden access or create another project.
7. At the final combined validation, record compatibility evidence (commit, commands, token types redacted, actual API statuses, permission matrix, tested account type and limits). No actual provider credentials in the plan. Do not halt the other implementation work packages while live evidence is pending. If prerequisites fail, fix within the integrated implementation or leave the unsupported OAuth path disabled; stop before release, not before implementing other phases.

## 4. Phase 1 — Coreza OAuth application and small broker

Register separate dev/prod client IDs, secrets and exact callback URLs. Maintain secret in hosting secret manager/environment (SUPABASE_OAUTH_CLIENT_SECRET), never in repository. Public configuration only: broker HTTPS base URL, public client ID if needed, local setup UI settings. Local installer must use trusted configured broker, not arbitrary callback URL. Maintainer custom build can use own broker/client config; document deployment.

Proposed broker endpoints (Coreza-owned, not Supabase endpoints):
| Endpoint | Purpose |
| --- | --- |
| POST /v1/supabase/connect/start | Initialize bounded short-lived session; return session ID, authorization URL and expiration |
| GET /v1/supabase/connect/callback | Exact registered provider redirect; verify state, exchange code securely |
| POST /v1/supabase/connect/result | Authenticated session result polling/one-time token delivery |
| POST /v1/supabase/connect/refresh | Refresh delegated tokens via provider |
| POST /v1/supabase/connect/cancel | Invalidate pending session |
| GET /health | Minimal availability (no secrets) |

Choose simple short-lived server-side session storage with TTL and atomic consume (existing managed KV/database if available; no long-lived user token vault). Sessions store random state, verifier, hashed local retrieval secret, expiry and result only for handoff. Encrypt transient tokens at rest with server-held key, delete on acknowledged delivery or expiry. No persistent provider token database, no database passwords, no user project runtime API keys or order/trading data at broker. No need for new permanent Coreza account signup. Do not store raw tokens/codes in analytics, reverse proxy/access logs, error trackers or request dumps.

OAuth sequence:
```text
Local installer -> broker start (high-entropy local retrieval capability)
Broker -> returns exact Supabase authorization URL, opaque session ID
System browser -> https://api.supabase.com/v1/oauth/authorize
User -> signs in, selects organization and grants Coreza scopes
Supabase -> HTTPS broker callback with code + state
Broker -> validate one-time state, expiry, code and session; exchange at
          POST https://api.supabase.com/v1/oauth/token using client auth + PKCE
Broker -> browser shows success/return to setup (no tokens in page or URL)
Installer -> authenticated bounded polling, receives token bundle over TLS
Installer -> verify grant/organization, persist locally if enabled, acknowledge
Broker -> delete result; local installer proceeds with provisioning
```

Use provider-required response_type=code, client_id, exact redirect_uri, random state, S256 challenge and verifier; scope configured in OAuth app per docs. No arbitrary redirect supplied by client, no open redirect, no token in URL/deep link. Prefer polling over installing custom protocol handler or Windows-specific changes. Use independently random >=256-bit state/verifier/retrieval secret, constant-time secret comparisons, single-use code/state, expiry (e.g. 10 minutes), bounded poll rate/timeout, rate limits, TLS, strict request/response validation, no redirects for token requests, no-cache responses. Result endpoint must prove possession of local retrieval secret; session ID alone insufficient. Support safe re-delivery only to same authenticated session if acknowledgement lost, without re-exchanging code. Cancel/expired session fails closed; no result for another invocation. Browser denial or state mismatch must not advance provisioning. Use fixed provider URLs and explicit error categories.

Refresh request sends current refresh token in POST body over TLS to Coreza broker; broker authenticates to Supabase and returns validated new bundle, never logs request. Rate-limit abuse and prevent arbitrary provider proxy operations. Handle refresh rotation, concurrent refresh and lost response; if refresh state cannot safely be recovered, require browser reauthorization for same org/project, not new provisioning. Local single-flight refresh under setup lock; atomic token update with verified expiry. No infinite retry, no automatic retry of ambiguous refresh or resource-creation mutation. Revoke/disconnect instructions link to provider dashboard; local deletion alone does not revoke access. Verify provider revocation API before exposing remote revoke action.

Operational requirements: stable domain, HTTPS, secret rotation, service owner, minimal telemetry (counts/status/latency only), security review, availability and hosting cost estimate from actual chosen provider. Broker outage affects onboarding/explicit maintenance only; runtime must still launch/trade normally. No hosting resources created by this plan.

## 5. Phase 2 — Local setup-only browser wizard

Implement small Node HTTP server within setup/ (e.g. setup/setup-ui.js + static HTML/CSS/JS) using existing setup prerequisites, no trading frontend dependency. Bind only 127.0.0.1 on available port; open system browser using safe argument handling per OS. Reuse current CorezaSetup orchestration; do not duplicate installer logic in UI. Entry e.g. node setup/setup.js --wizard; make it default for interactive fresh setup only after acceptance gates. Existing setup.exe --setup-only may invoke the existing entrypoint as now; do not redesign launcher or add startup guards. Keep terminal advanced path for no browser/headless/CI.

Local UI security:
- Random local session capability, exact Host/Origin validation, CSRF-protected POST actions, no wildcard CORS, no external scripts, CSP/no-store, reject cross-origin requests and DNS-rebinding attempts. Capability must not leak in logs/referrer; bootstrap via local one-time page token then authenticated session. Only one active installer under existing lock.
- Browser UI sends DB password only to loopback setup process, never to broker. Do not use browser localStorage/sessionStorage for secret values; clear input after submission and on cancel. No PAT or OAuth token displayed or serialized back to page.
- Browser does not call provider token exchange directly. Node process owns OAuth connection and provisioning, uses redacted progress events/polling. Only explicit Create Project action authorizes remote project creation after showing target/region/cost. Cancel before POST performs no mutation; after POST report pending/confirmed resource without automatic delete.
- No public network listener, remote control surface, custom deep link or permanent setup web server. Close server after completion/cancel/timeout; terminal prints safe link if browser launch fails.
- UI follows the requested two-step Connect Supabase / Configure Database presentation, with cost and target confirmation before actual creation; keep it simple.

## 6. Phase 3 — Credential model, local persistence and Management API adapter

Keep PAT path intact as fallback. Introduce small discriminated setup auth provider (PAT or OAuth) with getAccessToken, refresh/reconnect and safe metadata, consumed by existing Management API client. PAT-only sbp_ validation remains at PAT input boundary; OAuth tokens treated as opaque validated provider response (never rewrite prefix). Replace fixed captured PAT in client with provider-supplied fresh bearer for each request. Keep fixed HTTPS origin, timeout, strict response schemas, read-only retry limits, no secret logging. On 401, refresh once where safe and retry read only; for mutation reconcile outcome before any retry. 403 scope/role denial prompts appropriate reconnection, not infinite refresh.

Default-on private repository-root .env.setup.local for setup credentials:
```dotenv
SUPABASE_SETUP_AUTH_MODE=oauth
SUPABASE_PROJECT_ID=<confirmed-ref>
SUPABASE_OAUTH_ORG_SLUG=<authorized-org>
SUPABASE_OAUTH_ACCESS_TOKEN=<delegated-token>
SUPABASE_OAUTH_REFRESH_TOKEN=<rotating-refresh-token>
SUPABASE_OAUTH_EXPIRES_AT=<validated-UTC-expiry>
SUPABASE_DB_PASSWORD=<user-chosen-password>
```
PAT mode retains existing SUPABASE_ACCESS_TOKEN and SUPABASE_DB_PASSWORD conventions; don't ambiguously store competing active credentials. Keep exact scope/project grant metadata where needed in validated non-secret state. OAuth client secret never saved locally. No token in state JSON or runtime config. Explicit opt-out COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS=false preserves existing file and avoids new writes; on resume/reconnect collect necessary inputs again. Disclose plaintext and long-lived refresh-token risk; existing private atomic writer, owner-only permissions/ACL, dotenv round-trip, symlink/ownership checks. No mandatory OS vault. Extend filters/ignore rules, Docker/release/CI exclusion to new OAuth variable names and temp files; don't expose to frontend/backend/market-stream, Redis/npm or unrelated child processes. Pass only needed token/password to verified CLI path. No auto-generated DB password.

Save authorized token bundle locally when consent permits and before approved remote mutation; bind to pending installation and org before ref exists, then exact confirmed ref. Avoid overwriting a different project's credentials; validate replacement against same target. Reconnect with new OAuth grant if access revoked/expired or refresh fails, verify same project and selected org. Do not refresh at runtime startup. No need for users to manually paste refresh tokens. PAT mode and existing setup files remain supported. Explicit maintenance uses saved auth or browser reconnect; verify no second project creation.

## 7. Phase 4 — Reuse current automatic provisioning

Build on PR #1041's existing organization/project/readiness/key provisioning and minimal durable intents, not a separate OAuth provisioning engine. Normalize OAuth/PAT into same configuration and auth provider.
- List authorized organizations and projects; automatic selects authorized org (show confirmation), never choose arbitrary same-name project. Zero visible org: guide dashboard organization creation/reconnect or explicit PAT fallback. Project-only grant: reauthorize org-wide or choose advanced existing project.
- Check actual plan/entitlement, project quota, supported regions and cost. Require explicit approval before cloud mutation; no silent paid upgrade or addon. Same confirmed user-chosen db_pass used for project creation and migrations.
- Persist approved remote creation intent before POST, confirmed IDs immediately after; no blind retries on timeouts/429/5xx. Reconcile ambiguous organization/project/key creation against verified identity; stop for dashboard review if uncertain. Retain minimal existing checkpoint, no general workflow engine.
- Poll readiness bounded, obtain modern publishable/secret keys from exact project, create only missing approved types, verify both keys against project using existing verifier. Do not rotate/delete keys, log key responses or substitute PAT/OAuth token as runtime key. If scopes insufficient, stop or explicit same-project advanced fallback.
- Before DDL validate actual DB password, project ref, runtime keys and fresh-empty classifier. Reuse bootstrap manifest, exact two migration versions, explicit remote target and base/archive contract verification. Preserve existing historical-project compatibility and no automatic upgrades, no ledger repair/replay. Fresh partial migration must remain blocked; verified complete bootstrap resumes without DDL.
- Keep existing atomic per-file env writes and simple publishing/complete marker. No multi-file publication journal, staging manifest or rollback, no complex Windows launcher coordination/port guard. On interruption block launcher until explicit same-project setup completes; conflicts require manual correction. Stop all three services before maintenance. Document direct npm starts bypass marker and local lock doesn't cover other machines. Retain existing encryption/journal identity, Redis settings, runtime environment mapping and validation. No application schema or trading logic changes.
- Complete only after DB contract/ledger, read-only Auth/Data API checks, runtime config and existing local validation pass. Normal startup remains independent of OAuth broker, PAT, OAuth token refresh and DB password.

## 8. Proposed files and ownership

| Area | Proposed change |
| --- | --- |
| setup/setup.js | Mode routing, UI integration, shared auth provider and existing provisioning orchestration |
| setup/supabase-oauth.js | Local connection, result handoff, refresh, scope/grant validation |
| setup/setup-ui.js + setup/ui/ | Minimal loopback wizard and progress |
| setup/supabase-management.js | Auth-provider adapter; preserve current methods and safety |
| setup/supabase-provisioning.js / existing provisioning module | Reuse existing intent, organization/project/key logic, add OAuth grant restrictions |
| setup/setup-secrets.js, backendEnv.js, private-files.js | Extend secure local persistence and secret filtering; reuse helpers |
| setup/setup-state.js | Preserve project/migration/complete bindings; non-secret OAuth org/grant metadata only if needed |
| setup/bootstrap-manifest.js, supabase-runtime-validation.js | Reuse; changes only if demonstrated needed |
| services/supabase-oauth-broker/ (proposed) | Small standalone HTTPS service, deployment docs, secret env example; select actual hosting for final deployment/validation |
| README.md, docs/SETUP.md, setup/.env.setup.local.example | Connect Supabase flow, prerequisites, advanced/headless, security and recovery |
| .gitignore / .dockerignore / release workflows | Exclude OAuth credentials and local state; never package broker secrets |

Adapt names to actual merged tree, keep CommonJS setup and minimal dependencies. No changes to workflow engine, portfolio accounting, backtest, live data or brokers.

## 9. Phase 5 — Verification and rollout

All functional, security, platform and live compatibility verification is consolidated here, after the complete implementation (provider integration, broker, local UI, credential handling, provisioning, migration integration and docs) is finished. No separate Phase 0/1/2/3/4 test gate or approval round. Implement all required security and fail-closed behavior from the start; deferring developer validation does not remove runtime validation, resource approval or credential checks. Source review and syntax/type checks may be used while coding without a phase sign-off. Implement in one PR by default; final validation may follow as a separate explicit activity against the completed code. If tests have not been run, label them pending and do not claim production readiness. Focused mock/unit fixtures and disposable-project verification, not elaborate new testing framework.

| Scenario | Expected |
| --- | --- |
| Successful browser consent | Authorized org/grant and tokens received locally; no manual PAT |
| Denial/cancel/timeout/browser closed | No project creation; safe retry |
| State mismatch, replay, stolen session ID, wrong retrieval secret | Reject; no token leakage or cross-session delivery |
| Callback/ack lost | Same-session safe result or explicit reconnect; no duplicate exchange |
| OAuth grant lacks future project access or scope | Reauthorize or advanced; no duplicate creation |
| No organization / no available free quota | Dashboard guidance/explicit cost decision; no silent charges |
| Broker down or revoked grant | Setup actionable failure; existing runtime unaffected |
| Expired access token / rotated refresh token | Bounded refresh and atomic persistence; no stale overwrite |
| Wrong DB password or key | Reject before completion; no automatic reset |
| CLI OAuth and alternative password-only route | Exact pinned version tested; secure credentials, target, ledger and contract parity |
| Default persistence and opt-out | Private setup-only OAuth tokens + password; old file preserved on opt-out |
| Secret scanning | No OAuth client secret shipped, no token/password in logs/URLs/frontend/artifacts |
| Fresh/partial migration | Exact versions and archive contract; no blind replay |
| Interrupted env writes | Incomplete marker; explicit rerun/manual conflict resolution |
| Repeat setup/maintenance | Same project, no unintended cloud mutation |
| Windows/Linux/macOS supported paths | Local browser opens or safe manual URL; headless PAT fallback |
| Normal startup offline from broker | No setup auth or OAuth refresh; existing services use runtime configuration |

End-to-end only with authorized disposable account/project, explicit cost limits, actual OAuth app and broker, actual provider grant, correct/wrong key and DB password, migration ledger/contracts, restart with broker unavailable. Do not create production resources or place trades. Record evidence and limitations. Implement the full OAuth path and feature selection together. Keep OAuth available for controlled validation via --wizard or equivalent and PAT as safe default until the single final integrated compatibility/security validation passes; then enable OAuth as default for fresh interactive installs. Advanced fallback always available. Existing users need not reauthorize until explicit maintenance or opt-in. Roll back feature flag to PAT mode if broker/provider issue; no resource deletion or database rollback.

## 10. Single integrated delivery and acceptance

Implement all phases in one PR against the latest accepted provisioning baseline. Do not split the feature into prerequisite phase PRs or wait for intermediate validation. Logical modules may be developed in dependency order or in parallel; they must be integrated and delivered together. No phase-by-phase acceptance or user sign-off.

| Work package | Deliverable |
| --- | --- |
| O0 | Provider app/scopes configuration, documented prerequisites and CLI auth integration design |
| O1 | Minimal hosted broker and secure local OAuth handoff/refresh |
| O2 | Local Connect Supabase wizard and credential storage/auth adapter |
| O3 | Integrate existing automated project/key/migration flow and grant-safe recovery |
| O4 | Complete docs, feature selection and verification fixtures |
| Final validation (after O0–O4) | Configure actual OAuth app/broker, verify scope and pinned CLI compatibility, run combined security/functional/platform/end-to-end checks, correct defects, then approve default rollout |

Implementation is complete when all feature modules and configuration/deployment instructions are integrated, even if live credentials/deployment and final test evidence are pending. Production readiness requires the combined final validation to pass. Do not bypass a failed final gate or claim that the one-password path is proven before testing.

Definition of done: supported fresh interactive install needs exactly one manually entered database credential; user authorizes through browser, picks org/region and approves creation; Coreza provisions exact target and verifies database with existing safeguards; no distributed OAuth client secret, no DB password at broker, no normal runtime dependency on OAuth; private retention default with opt-out and PAT/headless fallback; no complex launcher/local-file recovery mechanisms reintroduced. If provider/CLI prerequisite cannot be satisfied, keep PAT route and report one-password path as blocked rather than claiming success.

Sources checked during planning: official [Management OAuth guide](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration), [OAuth scopes](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration/oauth-scopes), [scoped access](https://supabase.com/docs/guides/integrations/build-a-supabase-oauth-integration/scoped-access), [platform guide](https://supabase.com/docs/guides/integrations/supabase-for-platforms), [CLI reference](https://supabase.com/docs/reference/cli/introduction), Dyad public code linked above. Recheck current docs/changelog at implementation time. No OAuth app, broker, Supabase resources or application code were created/modified in this planning task. This revision changes delivery and validation sequencing only; all previously specified functional and security requirements remain in scope.
