# Coreza — Simplified automated Supabase setup: remaining phases

Status: proposed consolidated implementation plan.
Target branch: dev.
Reference implementation: [PR #1041](https://github.com/Coreza-io/coreza/pull/1041), reviewed head 420f21d28fbed4040263d3d3294dcea879e1a8f5 (open at planning time).
This document supersedes the remaining implementation scope of [the original provisioning plan](automated-supabase-provisioning.md) and [the PR #1041 follow-up plan](supabase-provisioning-pr1041-remaining-fixes.md). Keep those files as historical references; use this single document as the implementation checklist. Rebase on the final merged PR #1041 or build on its current branch; do not reimplement completed work.

## 1. Objective

A new Coreza user who has a Supabase account should supply only two Supabase credentials:
1. Personal access token (PAT).
2. User-chosen database password (hidden confirmation in interactive new-project setup).

Coreza discovers an organization, offers to create one if needed, creates a dedicated hosted project with approval, waits until ready, obtains the API keys, applies the existing fresh schema, writes runtime configuration, and completes setup. No manual project ref, URL or API key input on the automatic path. Organization/region/name selection and resource/cost approval are choices, not additional credentials. Account registration and PAT creation remain browser actions.

Keep advanced/manual existing-project setup. Preserve default-on private retention of both setup credentials; no generated database passwords. Normal runtime needs neither setup credential.

## 2. Explicit simplifications and exclusions

The latest PR intentionally removes the complex Windows launcher/setup coordination and multi-file configuration publication recovery. Do not reintroduce either in this plan.

| Area | In scope |
| --- | --- |
| Windows launcher | Preserve the existing simple explicit setup (--setup-only) and runtime-only startup (--startup) paths in the latest PR. No additional launcher redesign. |
| Concurrent setup | Retain the existing local installer lock before dependency work. No shared long-lived startup guard, listener/port polling or runtime process orchestration. Require users to stop all three services before explicit maintenance; document local lock limitations. |
| Runtime env publication | Prepare in memory, validate before writes, use existing private atomic per-file writer and simple publishing/complete marker. |
| Interrupted local env writes | Report failure, leave completion marker non-complete, and instruct user to rerun explicit setup against the same project or resolve conflicting values manually. No staging manifest, per-file recovery journal, backups transaction, rollback coordinator or new environment-publication module. |
| Remote mutation safety | Retain minimal durable intent and confirmed IDs for cloud creation/migration. This is distinct from the removed local-file recovery mechanism; never blindly create duplicate billable resources or replay DDL. |

Do not implement OAuth, local/self-hosted Supabase, automatic password rotation, automatic existing-project upgrades, account signup, cloud resource deletion, paid plan upgrades, new runtime services, broker/order changes, trading/backtesting changes or historical database migration redesign. No mandatory OS credential vault. Keep setup Node/CommonJS and pinned Supabase CLI 3.0.0.

Tradeoff accepted: individual atomic env writes are not a multi-file transaction; interrupted publication may require manual intervention, and the simple launcher does not serialize startup with maintenance after its local check. Direct npm starts bypass launcher validation. Do not claim these guarantees exist. Keep the simple incomplete marker and document stop-services/rerun workflow; do not launch from the installer after any failure.

## 3. Baseline and Phase A closure

Latest PR #1041 already contains:
- setup/setup-secrets.js: hidden prompts and subprocess secret filtering.
- setup/private-files.js and setup/backendEnv.js: private atomic writes, permission checks, dotenv serialization.
- setup/setup-state.js: local lock, fresh-bootstrap lineage, migration intent, publishing/complete markers, runtime binding validation.
- setup/bootstrap-manifest.js and setup/supabase-management.js: staged migration manifest, fixed-origin read-only database inspection, actual remote ledger reads.
- setup/supabase-runtime-validation.js: project-scoped key checks and read-only Auth/Data API smoke checks.
- setup/setup.js: manual existing-project path, verified DB connection, default-on setup credential retention, per-file env publication.
- installer/launcher/main.go: simple normal launch vs explicit setup, filtered runtime environment.

Verify these are still present in the final PR before building on them. Do not reinstate environment-publication.js, service-ports.js, --launcher-guard or cross-process startup handshake removed by the simplification.

Phase A remaining work is targeted validation and any actual defects uncovered, not another architecture refactor. Check that partial fresh migration cannot be accepted as compatible historical project; that credentials round-trip and wrong DB password/key is rejected; that simple publishing marker remains incomplete on failure; that successful restart does not require setup credentials; and that existing encryption/journal identity is preserved. Existing PR no-testing scope means functional evidence is not yet available. Keep the verification gate in Section 9, not a claim that tests passed.

## 4. Phase B1 — Automatic mode and credential collection

Extend setup/setup.js with minimal automatic/advanced mode selection and normalize both to the existing config fields. Keep collectSupabaseCredentials or an equivalent helper for Advanced mode. Use a small setup/supabase-provisioning.js orchestration module only if it simplifies setup.js; no generic workflow engine or new dependency.

Mode rules:
- Completed/configured existing project: normal launch stays local; explicit setup defaults to reuse/advanced verification against that exact project. Do not create a new cloud project over an installed one.
- Pending automatic provisioning: resume or reconcile the same approved target, never prompt for a fresh resource as the default.
- New unconfigured installation: Automatic (default); Advanced allows manual project ref, publishable/secret keys, PAT and existing DB password.
- Reject mismatched runtime/setup/CLI/state project references before remote mutation. Advanced fallback for a partially created automatic project must keep that verified ref.

Automatic wizard:
```text
Supabase Access Token (hidden):
New Database Password (hidden):
Confirm Database Password (hidden):
Select organization / approve creation if needed
Select project name and supported region / approve cost
```

Validate nonempty PAT format and actual access, password strength and current provider constraints. Do not trim/transform password, store confirmation, generate password or reset an existing one. Support valid special characters without shell interpolation. On invalid input retry or cancel before mutation. Existing-project passwords are checked for actual connectivity, not forced to meet new-password strength rules.

Noninteractive mode uses trusted process env or a correctly bound private setup file, documented flags such as COREZA_SETUP_SUPABASE_MODE=automatic|advanced, COREZA_SETUP_ORG_SLUG, COREZA_SETUP_ORG_NAME (if creating), COREZA_SETUP_PROJECT_NAME, COREZA_SETUP_REGION, COREZA_SETUP_APPROVE_CREATE and explicit cost approval policy. Require all necessary approvals and inputs before mutation; never block for stdin or assume approval in CI. No credentials in command arguments.

## 5. Phase B2 — Management API and organization/project provisioning

Extend the existing fixed-origin Management API client rather than replacing it. Reuse injectable fetch, timeouts, bounded read retries, Retry-After, strict response parsing and sanitized diagnostics. Verify exact request fields, responses, pagination, health enums, entitlements and permission scopes against the current official reference/changelog before coding. The following are intended operations, not assertions that every account has access.

| Operation | Endpoint |
| --- | --- |
| Discover organizations | GET /v1/organizations |
| Create organization | POST /v1/organizations (approved name) |
| Check entitlements and available regions | Documented org entitlement and region endpoints; verify current availability |
| Discover projects | GET /v1/projects or documented org-specific listing |
| Create project | POST /v1/projects (organization_slug, name, db_pass, documented region_selection) |
| Get project and service readiness | GET /v1/projects/{ref}, GET /v1/projects/{ref}/health |
| List API keys | GET /v1/projects/{ref}/api-keys?reveal=true |
| Create missing modern key | POST /v1/projects/{ref}/api-keys (documented type/secret reveal fields) |

### Organization selection

Successful list with zero visible orgs is not proof the account has no organizations. Explain token visibility, allow user to correct scope or explicitly approve creation. On one org, display name/slug and confirm; on multiple, require selection. Never treat 401/403, malformed payload or network failure as empty. Do not create an organization without approval. Save confirmed org slug immediately.

### Project selection and creation

List selected org's projects; do not reuse arbitrary same-name matches. Show available region, organization and expected costs/quotas; default to free provisioning when verifiably available, without setting paid compute or upgrading plans. If cost/entitlement cannot be established from documented API, ask user to verify dashboard pricing and explicitly approve; noninteractive mode stops unless explicit policy covers the uncertainty. Obtain project creation consent before POST. Use exact user-chosen db_pass. Record returned valid ref immediately and derive https://<ref>.supabase.co.

Prefer least-privileged PAT that actually supports the operations, including newly created resources. A project-scoped token may not permit creation/access; distinguish 401 invalid/expired, 403 insufficient scope/role, 402/billing, quota/region restrictions and rate limits. If no scoped token supports the path, explain broader classic-token access and request an explicitly authorized suitable PAT or advanced mode. Do not claim permissions can be fully preflighted when the provider has no nonmutating check. Reauthorization must continue same target, not create a replacement.

### Readiness and API keys

Bound readiness polling with timeout and backoff; check documented project status plus DB/Auth/REST and other required service health. Do not migrate until ready. On timeout leave confirmed project ref and next-step instructions; rerun checks same project.

Retrieve modern publishable and secret keys for the confirmed project. Select default when unambiguous; if missing, create only the missing type using documented API and consent for the dedicated new project, then re-list. Do not rotate/delete existing keys, substitute PAT, or publish a privileged key to frontend. Never log raw response containing keys. If key discovery unavailable, offer same-project Advanced mode and explain manual inputs. Validate both keys using existing runtime verifier before schema changes where possible; do not infer ownership from prefix alone.

## 6. Phase B3 — Minimal persistence and remote creation safety

Keep one small versioned non-secret provisioning record (extend current setup-state.js with discriminated pre-project states or use one dedicated private pending record; choose the smaller change). Existing migration/complete state validation remains strict. Before project creation, a project ref is absent by design, not a fabricated placeholder. After project confirmation bind all state and credentials to that ref and hand off to the existing migration path. Do not build a generic event-sourced state machine.

Minimal milestones:
```text
approved organization intent (only if creation needed)
-> confirmed organization
-> approved project intent
-> confirmed project ref
-> services ready
-> keys ready
-> existing migration-intent / contract verification
-> publishing
-> complete
```

Persist intent before each approved remote creation (organization, project, missing key) and confirmed IDs immediately afterward; keep only necessary metadata such as operation type, nonce, selected org slug/name, requested region/name, approval and known resource IDs. Never put raw PAT, DB password or API keys in JSON. For unconfirmed POST outcome, use documented idempotency if available or compare pre/post listing and require explicit disambiguation; do not blindly retry on timeout, 429 or 5xx. Name alone is insufficient. If identity cannot be established, stop with manual dashboard reconciliation instructions. Do not auto-delete resources or create new ones to recover.

Default-on credentials:
```dotenv
SUPABASE_PROJECT_ID=<confirmed-project-ref>
SUPABASE_ACCESS_TOKEN=<user-provided-PAT>
SUPABASE_DB_PASSWORD=<user-provided-password>
```
- Save both privately in root .env.setup.local after input/consent validation and before the first approved remote mutation, unless COREZA_SETUP_RETAIN_SUPABASE_CREDENTIALS=false. Before project exists, omit project ref and bind the file to the pending installation identity in the non-secret record. Pending unbound credentials may be reused only with a matching approved pending record, never as permission to create another project. Do not overwrite a different existing project's file.
- After confirmed creation, atomically add verified ref; if interrupted between confirmed record and credential binding, reconcile same target before proceeding. Verify actual DB connectivity before treating credentials as verified for maintenance. If password is wrong/unavailable, ask for original/correct value; no automatic reset.
- Retain existing private writer, 0600/current-user ACL, safe dotenv round-trip, ownership/nonregular/symlink checks and default retention semantics. If private write fails, stop before mutation or allow explicit opt-out; do not fall back to insecure storage. Existing opted-out file stays unchanged. Reuse saved credentials and explicit replacements. Warn about plaintext and PAT account scope; never expose secrets to logs, Git, runtime env, build output, Docker images or CI artifacts.
- No complex local env recovery is required by this section. This small record exists to avoid duplicate cloud resources and unsafe migration retry, which are separate from local env writes.

## 7. Phase C — Integrate with current migration and environment flow

Do not replace runSupabaseCli, bootstrap-manifest.js, database-contract.sql or runtime verification with a new engine. Supply the automatically obtained project ref, URL, keys, PAT and DB password to the same config object as advanced mode. Check pinned CLI 3.0.0 help and real authentication path; verify DB password is actually used, not masked by alternate auth.

1. Verify project identity and readiness, runtime key pairing, and actual DB password with existing pinned CLI path; retain the explicit remote ref and scoped secret subprocess environment.
2. Inspect database read-only. For a confirmed fresh empty project only, stage exactly 00000000000000_coreza_initial_schema.sql and 20261209090000_backtest_history_archive.sql. Persist migration intent and manifest before push; recheck empty database and target immediately before DDL. Require both ledger versions plus base and archive contracts after bootstrap.
3. Existing project: read-only compatible contract verification. Preserve journal/remote archive requirement and recognized historical lineage. Incomplete fresh bootstrap blocks completion and needs explicit reviewed forward recovery, never blind replay or repair. If both migrations and contracts already verified, proceed without reapplying.
4. Prepare env in memory, preserve existing encryption key and journal settings, validate required values and shared project/key bindings. Check runtime connectivity using existing verifier. No database schema/RLS weakening or production data writes for setup testing.
5. Mark publishing before first runtime write. Write frontend root .env (public ref/URL/publishable key), backend .env (runtime secret and encryption key), market-stream .env (runtime secret and shared encryption key) using existing private per-file writer. Keep Redis, ports, existing template defaults and local journal behavior. Do not put PAT/DB password into any runtime file. On failure no complete marker; user reruns explicit setup against same project or resolves conflicts manually. Never overwrite a conflicting encryption/spool identity. No multi-file staging/rollback/recovery mechanism.
6. Run existing local Redis/history and config validation, verify completion binding, write complete marker only on success. Show selected project/dashboard URL and normal start instructions. Normal launcher remains unchanged from latest simplified PR; no PAT/password, cloud management, CLI migrations or dependency installs during ordinary startup.

Existing-project upgrades remain explicit. Preserve all schema contract checks, no migration history edits, no full historical migration replay, no auto Edge Functions/seed deployment. No changes to trading engine, portfolio, workflow, backtest, live execution or broker configuration.

## 8. Docs and delivery sequence

Update README, docs/SETUP.md, setup/.env.setup.local.example and existing ignore rules only as necessary. Explain two credentials, advanced mode, token scope, region/cost confirmation, default local plaintext retention/opt-out, CI inputs, same-target cloud recovery, credential replacement, explicit maintenance, and manual rerun after partial env writes. Tell users to stop frontend, backend and market-stream before setup/maintenance; describe limits of local lock and normal launcher. Do not add new launcher orchestration or packaging architecture.

| Phase | Work | Acceptance |
| --- | --- | --- |
| A | Preserve latest simplified PR, fix only demonstrated baseline issues | No regression of approved safeguards |
| B1 | Automatic/advanced selection, input collection | Two credentials on fresh auto path; advanced unchanged |
| B2 | Organization, project, readiness and API keys | Confirmed target, no unwanted billing or duplicate creation |
| B3 | Minimal intent and credential binding | Same-target resume; safe stop on uncertainty |
| C | Existing migration/env integration and documentation | Full two-credential setup, normal startup independent |
| Verification | Focused validation and supported-platform smoke | Release gates satisfied or clearly unverified |

These are logical work packages within one plan; implementation may use one PR or small commits. Reuse existing helpers and keep diff minimal; no additional plans required. Initially allow explicit automatic mode for controlled testing; enable default automatic for unconfigured installs only after the acceptance gates.

## 9. Verification and release gates

Prior PRs skipped tests at user request. This is not permission to claim correctness. Keep test/CI work proportionate: focused existing-harness or node:test fixtures (no large framework or launcher-specific test suite required), plus manual disposable-project smoke when authorized. If implementation is explicitly no-testing, record these gates as pending and do not call it production-ready.

| Scenario | Expected |
| --- | --- |
| Zero visible organizations | Explain visibility; create only after consent; confirmed org |
| One/multiple organizations | Correct selection; no unexpected org |
| Invalid or insufficient PAT | Fail with actionable scope/auth message; no create |
| Declined creation or quota/cost uncertainty | No unauthorized remote mutation or paid upgrade |
| Password mismatch/missing/unsupported | Reject before create; no generated password |
| Noninteractive inputs/approval missing | Fail without stdin prompt or resources |
| Lost response to org/project/key POST | Reconcile same target or stop; no duplicates |
| Project not ready | Bounded polling; no migration or env publication |
| Missing/invalid/wrong-project keys | Create only approved missing keys or stop; no secret leakage |
| Default retention/false/unsafe file | Both credentials private by default; opt-out preserves old file; unsafe writes rejected |
| Pre-project credential binding interruption | Same pending intent/ref; no duplicate create |
| Fresh migration success and partial failure | Both ledger entries and contracts required; no blind DDL replay |
| Existing compatible/incompatible project | Read-only verification; incompatible blocks |
| Interrupted per-file publication | Non-complete marker; explicit same-target rerun/manual resolution; no promise of automatic recovery |
| Normal startup without PAT/DB password | No cloud management/CLI migration; simple launcher remains |
| Existing encryption key/journal identity | Unchanged; conflicting identity blocks |
| Secret handling | No PAT/password/backend secret in frontend assets, inappropriate env, logs, Git or images |

For authorized end-to-end testing, create a disposable hosted project (explicit cost/creation approval) through the automatic path, verify actual provider permissions/API shapes, modern API key authentication and pinned CLI DB password behavior, expected remote ledger, schema/roles, read-only Auth/Data API, local service startup and reuse on repeat invocation. Check Windows/Linux supported paths and private file permissions; no production DB, broker orders or live trades. Report exact tested commit, commands, outcomes and unverified assumptions. Recheck official docs before implementing.

## 10. Definition of done

- New supported hosted install requires only PAT + user-selected DB password, with no automatic password generation.
- Organization/project provisioning, readiness and API keys automated where account permissions and plan allow; choices/cost approval explicit.
- Both setup credentials saved privately by default with opt-out and same-project reuse; runtime needs neither.
- Existing fresh-only migrations, ledger verification, archive contract, key verification and existing-project protection preserved.
- Minimal remote intent reconciliation prevents blind duplicate creation; simple atomic env writes and publishing marker retained without complex multi-file recovery.
- Current simple Windows launcher preserved; no new coordination or service-port guards.
- Setup docs and verification gates complete; unresolved provider/platform tests explicitly disclosed. No runtime trading logic changes.

References: [Supabase Management API](https://supabase.com/docs/reference/api/introduction), [Supabase for Platforms](https://supabase.com/docs/guides/integrations/supabase-for-platforms), [PAT permissions](https://supabase.com/docs/guides/platform/personal-access-tokens), [API keys](https://supabase.com/docs/guides/getting-started/api-keys), [CLI](https://supabase.com/docs/reference/cli/introduction), [changelog](https://supabase.com/changelog). No cloud resources or application code were changed when writing this plan.
