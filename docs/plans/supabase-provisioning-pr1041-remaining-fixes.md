# Supabase provisioning — PR #1041 remaining fixes and Phase A release gates

Status: proposed follow-up implementation plan.
Target: dev, based on the updated [automated provisioning plan](automated-supabase-provisioning.md).
Reviewed implementation: [PR #1041](https://github.com/Coreza-io/coreza/pull/1041), head 7a1fefa7f0486d1a722d069ec374a7930aa2cb3f. At review time PR #1041 was open; implement on that PR branch or a follow-up branch after it merges, not against the pre-PR installer in isolation. Recheck current head and avoid duplicating changes.

## 1. Objective and scope

Finish the remaining installer foundation safety gaps before enabling automatic organization/project provisioning. The existing manual hosted-project path must work reliably, retain setup credentials by default and support normal startup without them. This is not a rewrite of the installer.

Retain:
- User-provided PAT and database password; never generate the database password. Current advanced/manual path still needs project ref and runtime keys until Phase B.
- Repository-root .env.setup.local contains SUPABASE_PROJECT_ID, SUPABASE_ACCESS_TOKEN, SUPABASE_DB_PASSWORD, with default-on private persistence. COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS=false prevents new writes; it does not silently delete existing credentials. Keep verified replacement flags, private file checks, atomic writes and plaintext disclosure.
- Runtime launch without setup credentials; Windows explicit --setup-only vs normal launch, credential-filtered subprocesses, local completion binding.
- Existing pinned CLI 3.0.0, staged fresh-only bootstrap, explicit remote targeting, read-only existing-project checks, RLS/grants, history spool identity and archive safeguards.
- No changes to trading engine, backtesting semantics, live execution, broker credentials or database schema contract beyond adding setup-only inspection/validation metadata. No automatic existing-project upgrades, migration repair, password reset or resource deletion.

PR review identified: incomplete fresh migration recovery (high), API key pairing (medium), lock acquired after dependency writes (medium), no functional tests (high), and partial multi-file recovery (medium). Treat these as release gates; do not claim that full automatic provisioning is implemented.

## 2. Fix A — Durable fresh migration intent and ledger verification (P0)

### Evidence

[setup/setup.js](https://github.com/Coreza-io/coreza/blob/7a1fefa7f0486d1a722d069ec374a7930aa2cb3f/setup/setup.js#L506-L568) persists verified credentials before fresh db push, but writes its publishing checkpoint only after runSupabaseCli returns (lines 52–54). [setup/setup-state.js](https://github.com/Coreza-io/coreza/blob/7a1fefa7f0486d1a722d069ec374a7930aa2cb3f/setup/setup-state.js) recognizes only publishing and complete. [setup/database-contract.sql](https://github.com/Coreza-io/coreza/blob/7a1fefa7f0486d1a722d069ec374a7930aa2cb3f/setup/database-contract.sql#L175-L179) returns a boolean history_present, not the expected migration versions.

If the initial migration succeeds and archive migration fails, the next invocation may classify the database as existing and skip the archive check when journal/cleanup are disabled. A successful base schema contract is insufficient to prove completed bootstrap.

### Implementation

1. Extract one authoritative staged migration manifest from the actual installer paths: 00000000000000_coreza_initial_schema.sql (from setup/database-schema.sql) and 20261209090000_backtest_history_archive.sql. Record expected versions, manifest identity/digest, and target project in a versioned secret-free state before any fresh DDL. Keep future manifest changes explicit; never silently replace an in-flight manifest.
2. Extend setup-state.js with validated states migration-intent, schema-verified, publishing, complete and recovery-required (or equivalent). Include lineage fresh-bootstrap vs existing-project, expected versions for fresh install, pending action, project ref, contract version and safe recovery metadata. Maintain compatibility with PR #1041's version-1 complete/publishing records: do not infer fresh lineage just from an old complete marker. For an ambiguous old publishing marker verify actual ledger and contract; stop if uncertain. Validate all state shapes and reject target mismatch.
3. Acquire setup lock, verify project/PAT and actual DB connectivity, prepare required configuration, perform the last fresh preflight, persist credentials privately if enabled, then durably persist migration-intent before executing the existing CLI db push. Recheck target and database state immediately before DDL. Store no raw secrets in JSON.
4. Inspect the actual remote ledger through a read-only mechanism. Preserve the existing catalog probe that safely detects missing history relation. If history_present is true, execute a separately guarded fixed read-only query for versions in supabase_migrations.schema_migrations using the Management API or a verified equivalent pinned CLI read; do not unconditionally reference a missing table in SQL (parse-time failure). Validate exact response shape; no history repair and no writes. Never use CLI exit success alone as proof of ledger contents.
5. For a fresh bootstrap, success requires BOTH expected versions plus base and archive contracts, irrespective of history settings. For known existing historical lineage, maintain existing read-only behavior and require archive when enabled via intended history config, including remote cleanup without a spool. An installer bootstrap version in the ledger is evidence of installer lineage even if no new marker exists; if bootstrap exists but archive is absent, refuse success and provide explicit reviewed recovery steps. Do not require unrelated historical migration versions for legitimate existing projects.
6. Recovery decisions:
   - Intent + provably empty untouched DB: explicit same-target retry only after verified emptiness, matching manifest and reviewed safe state; do not blindly replay on uncertain response.
   - Intent + both expected ledger entries + valid base/archive contracts: verify and proceed to publication without DDL.
   - Intent + partial versions, missing objects, unknown ledger/contract or unexpected changes: recovery-required, block launch; report missing versions/contract names (no secrets), instruct reviewed forward migration according to docs/SETUP.md. Never reset, repair, drop or replay full bootstrap.
   - Known existing project: verify current contract only; no migrations triggered by retry or adoption.
7. Record schema-verified only after verification succeeds; do not write complete until runtime publication and validation pass. Resume must be safe if process exits at any transition. Keep local stale lock recovery instructions; deleting a lock alone must not delete migration intent.

Acceptance: simulate first migration success + second failure + history off, rerun and prove no complete marker and no repeated DDL. Simulate process death after both migrations and prove a same-target verification-only resume. Fresh success requires both ledger entries and archive contract. A genuine compatible existing project without journal/cleanup still follows the explicit existing-project rules.

## 3. Fix B — Verify runtime API keys against the selected project (P0)

### Evidence

setup/setup.js validates publishable key prefix and nonempty secret key; Management API inspection uses PAT. setup-state.js hashes runtime values, which detects later changes but does not establish key validity. A project can pass PAT/DB checks and still have runtime keys for another project.

### Implementation

- Add a small setup-only runtime credential verifier (e.g. setup/supabase-runtime-validation.js), injectable fetch and bounded timeout/retries. Construct hosted endpoint from the validated selected ref, HTTPS only, no redirects. Never use arbitrary supplied URL for secret transmission. Do not reuse PAT as a runtime key.
- Verify the selected publishable key and backend secret key independently against the selected hosted project before runtime env publication or any fresh DDL where readiness permits. Prefer provider-documented authenticated nonmutating endpoint(s) or key metadata lookup with the PAT where authorized. Confirm actual API-key authentication, not just public health: reject a test endpoint that returns success without checking the key. Confirm with a disposable project and wrong-project keys; document exact endpoints, headers and response semantics. Modern sb_publishable_/sb_secret_ keys are opaque, not JWTs; do not treat them as Bearer user JWTs. Preserve the manual path's supported legacy backend service-role key only if verified and deliberately supported; never accept publishable/anon/PAT as the backend privileged key.
- When using key listing/reveal, never print raw response; verify exact values against the correct project and key type. Handle restricted PAT scopes distinctly; use authenticated runtime check when possible instead of demanding unnecessary account-wide scope. A valid key for project A must fail for project B. Check that the frontend key is not privileged and backend/market-stream use the verified backend key.
- After migrations, perform a read-only Data API/auth connectivity smoke check against an expected contract endpoint/table with the appropriate roles. Do not create users, send emails, place orders, disable RLS, or write data in a real installation as a connectivity probe. Distinguish unavailable service/timeout, invalid key and denied permissions. Treat unknown result as failure; redact response bodies, credentials, query headers and exception details.
- Provide actionable replacement instructions for incorrect runtime keys in the advanced installer, without rotating provider keys automatically. Verify replacements before publishing them. Normal startup remains local and does not depend on PAT or Management API; it detects changed local binding and directs explicit maintenance when necessary.

Acceptance: valid keys for target pass; mismatched project, invalid key, wrong key type, revoked key, redirect or unverified public-only response fails before completion/publication; no raw credentials appear in logs.

## 4. Fix C — Lock the entire installer and coordinate startup (P1)

### Evidence

[setup/setup.js](https://github.com/Coreza-io/coreza/blob/7a1fefa7f0486d1a722d069ec374a7930aa2cb3f/setup/setup.js#L33-L44) acquires the lock only after checkPrerequisites and npm install. Concurrent installs can mutate dependencies and normal launch can race maintenance after its one-time lock check.

### Implementation

- Make lock acquisition available without loading backend-installed dotenv (extract dependency-free private lock/file primitives into a small module; reuse private creation rather than introducing an insecure lock). Acquire before CLI/npm prerequisites that mutate caches/worktree and before any dependency install, state/config/env changes or migrations. Pure preflight checks may precede it only if nonmutating.
- Keep exclusive per-install lock until setup success/failure cleanup; release only the lock owned by that invocation. Use owner nonce/PID metadata without secrets and explicit stale-lock instructions; do not automatically break a potentially live lock based solely on age/PID reuse. Test Windows and POSIX, including cancellation/exception and concurrent creation. Lock creation failure stops setup before mutations.
- Coordinate launcher validation and service spawn with maintenance. Hold a shared startup admission/exclusive setup guard across validation and service launch (or equivalent atomic handoff); require backend/market-stream stopped for maintenance and verify this under the guard where supported. Define ownership/cleanup and safe handling of service startup failure. A one-time existsSync check alone is not enough. Document limits: local lock does not serialize another machine or arbitrary direct npm commands; preserve explicit remote target and preflight, and require direct-start users to stop services before maintenance.
- Do not introduce a runtime requirement for PAT or DB password, CLI install, network inspection or dependency installation on ordinary starts. Do not silently alter Redis or start trading workflows as part of validation.

Acceptance: two concurrent installers -> exactly one performs mutations; fresh npm dependencies not installed before acquiring guard; startup while setup or publication is active refuses safely; setup cannot race guarded launcher service spawn. Crash leaves durable state and an actionable stale-lock path.

## 5. Fix D — Complete publication recovery and credential hardening (P1)

The existing per-file private writer is useful, but sequential backend/frontend/market-stream writes are not a transaction. The publishing marker blocks normal launcher startup; deterministic recovery across all files is not yet complete.

- Prepare and verify all runtime env snapshots, target and key pairing before any publication. Capture expected per-file configuration identities, including preserved encryption key and history spool/project binding, without raw credentials in state. Stage private files using existing helper; maintain a protected recovery manifest and, where needed, private backups. Avoid writing raw secrets to JSON; protect and gitignore every staged/backup path, exclude from Docker/CI/release/frontend builds.
- Persist publication intent before the first write. Check snapshots and staging readiness; publish atomically per file. Mark progress and reconcile by actual file identities after interruption. Handle crash before/after each rename, before history completion, before final marker, and during cleanup. Keep old state until recovery is unambiguous. Where recovery cannot be proven, stop and instruct same-target explicit maintenance. Never regenerate an encryption key once any published service config depends on it; reuse the original verified key and journal spool identity. No mixed-project launch; no silent config overwrite when changed by user.
- Before complete, check all runtime files contain nonempty expected values and consistent project/key bindings, local history validation as applicable, and required archive contract. Preserve settings unrelated to provisioning. If needed, improve runtimeBinding to validate effective frontend dev overrides, service overrides, matching shared secret/encryption values, and both required Redis endpoints under documented legacy fallback rules. Verify that actual launchers load the configuration validated by the marker. Explicitly separate normal local validation from cloud smoke tests.
- Preserve default-on .env.setup.local retention. Keep POSIX owner-only permissions/ownership, Windows current-user ACL, no symlink/nonregular files, atomic safe dotenv encoding, special-character round trip and override/replacement rules. Verify saved credentials against project before replacement. If private storage is unavailable, stop before remote mutation or allow explicit opt-out; never silently write insecure file. Retention opt-out must not erase prior saved secrets. Validate no secret exposure in unrelated subprocesses, including launcher and Redis. Add secret-exclusion tests for Git/Docker/CI artifacts and staging files; check ordinary runtime .env exclusions too.
- Keep explicit scope limits: automatic organization/project creation is Phase B. Pending pre-project credentials without ref and organization/project creation intents will be implemented there using the parent plan. No need to implement that new cloud creation logic in this follow-up.

Acceptance: injected write failure after each individual file leaves launcher blocked; same-project resume either deterministically completes with identical encryption/spool binding or refuses safely with recovery instructions. No insecure storage, raw secret state/logs, or accidental duplicate project.

## 6. Fix E — Automated functional tests and CI (P0)

No functional tests were added in the reviewed PR. The Windows launcher build passed in [run 48754357667](https://github.com/Coreza-io/coreza/actions/runs/48754357667), but a compile is not a behavior test. Add tests using node:test or existing project test conventions; inject fetch, CLI subprocess runner, clock, file operations or fixture root where appropriate. Do not invoke real cloud resources from mock tests. Add a focused setup-test script and CI job on Linux/Windows; include Go launcher unit tests/build for argument routing and filtered environment. Run relevant existing history/env tests.

| Test group | Required cases |
| --- | --- |
| Management API | Valid/invalid PAT, 401/403/429, bounded transient retries, timeouts, redirect, malformed responses, invalid ref, redaction |
| Credential persistence | Unset/true/false/invalid retention flag; exact PAT/password round-trip incl #, quotes, spaces and other supported chars; private ACL/mode; unsafe file and symlink; replacement validated; wrong password not saved; opt-out preserves existing file |
| Migration recovery | Fresh two versions; failure after first; both applied but crash; absent ledger; wrong/extra unexpected state; legacy existing project; history off vs journal/cleanup on; no unsafe DDL replay |
| Runtime keys | Correct target/key types; invalid/revoked/wrong-project keys; public endpoint false positives; scoped PAT limitations; read-only verification and redaction |
| Locking | Two installers; early lock before npm; setup/startup contention; cancellation; stale lock; owned release; Windows and POSIX |
| Publication | Fail each stage/rename; changed snapshot; restart/resume; mixed-project prevention; preserved encryption key and history spool; completion marker not written early |
| Startup | Missing/revoked PAT and DB password; no Management API, CLI or npm calls; stale/missing marker; changed contract/config; pending recovery; runtime overrides; market-stream/Redis validation; credential-filtered launcher |
| Security/package | No real secrets in fixtures/logs/state; ignore file and all temp variants; no PAT/password propagated to runtime child processes |

Functional integration gates before release (not automated cloud creation in CI):
- Use a disposable manually created Supabase hosted project, an explicitly authorized budget and a real PAT/DB password; no user's production DB changes. Verify pinned CLI 3.0.0 flags using --help and actual connection; prove wrong DB password fails (including if provider offers alternative authentication) before persistence/migration, prove correct password is used by staged CLI workspace. Confirm modern runtime keys and contract/ledger results.
- Run fresh/manual setup, restart without setup credentials, explicit maintenance with saved credentials, opt-out, revoked/replaced PAT, wrong-project keys, and interruption/recovery exercises. Test Linux and Windows native launch/private ACL with actual supported environments; record evidence. Preserve no-order safety; perform only controlled read-only/fixture operations.
- Verify no real credentials committed or included in build output; no accidental cloud resources. Report tests run, pass/fail, commands and limitations. Do not label missing integration evidence as passing.

## 7. Implementation sequencing and acceptance

| Work package | Deliverable | Gate |
| --- | --- | --- |
| A1 | Early lock primitives and test harness | No pre-lock mutations; reproducible fixture tests |
| A2 | Durable migration intent and ledger verification | Partial bootstrap cannot pass; no unsafe replay |
| A3 | Runtime key pairing and verified replacement | Wrong-project keys rejected before completion |
| A4 | Publication recovery and startup coordination | Interrupted publication cannot lead to mixed startup |
| A5 | Full mock/functional regression tests and CI | All required tests pass; supported-platform evidence |

Implement in small commits or follow-up PRs. Prioritize migration recovery, key verification and functional tests as blockers; lock/publication safety must be in place before relying on the completion marker as a release guarantee. Do not weaken approved credential policy to work around failures.

Definition of done for this follow-up:
- All above cases implemented or explicitly documented as unsupported with fail-safe behavior and release scope; no blind retry or silent incomplete installation success.
- Saved PAT + DB password by default, secure opt-out, no generated DB password, normal startup independent of both.
- Fresh migration ledger + schema/archive verified, exact target and runtime keys verified, no automatic migration on legitimate existing project.
- Locks and durable state protect installation and guarded launcher, deterministic env publication recovery, preserves encryption/journal identity.
- Automated test evidence and disposable project/platform integration results available; no unintended changes to trading/runtime database semantics.

## 8. What remains after Phase A

Continue the parent plan's Phase B (organization discovery/creation, approved project creation, mandatory user-provided DB password, pre-project credential retention, readiness polling, automatic runtime keys, scoped PAT permissions, billing/quotas and full remote mutation reconciliation). Then complete Phase C end-to-end two-credential onboarding and release gates. PR #1041 and this follow-up do not by themselves reduce the current advanced/manual path from five inputs to two.

This document is a plan based on static review and the available launcher CI build, not evidence of implemented fixes or live tests.
