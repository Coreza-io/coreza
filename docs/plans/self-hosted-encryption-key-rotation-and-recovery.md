# Self-hosted encryption key rotation and credential recovery

**Status:** Proposed implementation plan; not implemented, activated or verified.
**Scope:** Self-hosted Coreza only (including a locally operated Coreza connected to hosted Supabase). No Coreza Cloud, KMS, BYOK or new managed service.
**Source baseline:** [dev at 7757b9f300315f92170f33c95923f6d28137028c](https://github.com/Coreza-io/coreza/tree/7757b9f300315f92170f33c95923f6d28137028c).
**Decision:** Retain AES-256-GCM/HKDF-SHA256; implement administrator-initiated, versioned, resumable master-key rotation with a controlled maintenance window first. Preserve credential identity and contents. Never promise uninterrupted live trading during rotation.

## 1. Problem and requirements

An installation administrator who still has the original COREZA_ENCRYPTION_KEY must be able to replace it, including after suspected exposure, without recreating all encrypted broker/node/API credentials or workflow references. Directly replacing an environment variable is not rotation. The encrypted data and all key consumers must transition consistently.

- R1: Preserve all supported encrypted credential payloads, row IDs, owners, service types, names, scopes, creation timestamps, and user-visible credential lifecycle semantics. No workflow graph, strategy, portfolio, historical run or order mutation as part of rotation.
- R2: Authenticate original data and new key before enabling execution. Generate a fresh 32-byte random root for new rotations; keep support for existing valid master keys under the actual legacy decoding contract.
- R3: Independently version the master-key identity and encryption format. Preserve existing v2 decrypt compatibility and enable future algorithm migration without silently changing the present algorithm.
- R4: Prevent concurrent writers, stale processes, caches, setup and alternate services from producing mixed-key data or using retired credentials. Fail closed on uncertain ownership/configuration.
- R5: Make rotation resumable after any crash, including between database writes and local environment publication; never destroy the only decryptable copy.
- R6: Provide an owner-operated local command, status/preflight, backup/recovery and routine vs suspected-compromise procedures. Never transmit key material via frontend, HTTP administration, CLI args, logs or database.
- R7: Preserve live/paper/backtest semantics and order safety. Require deliberate admission stop, orderly drain and explicit recovery/restart; no automatic live reactivation or duplicate order replay.
- R8: Test all relevant writer/reader paths, schema upgrades, negative cases, partial failures and supported operating systems with synthetic credentials, isolated infrastructure and mock brokers.
- R9: Keep no real credentials in artifacts, test fixtures, telemetry, errors, migrations or reports. Restrict administrative authorization and data access.
- R10: Distinguish key exposure from lost key and upstream provider credential exposure. Preserve records when possible, but do not claim that re-encryption revokes a stolen secret.

### Non-goals

No cloud KMS, envelope encryption, new key-management service, per-user rotation feature, frontend key editor, automatic periodic rotation, online dual-key traffic, new cipher, post-quantum TLS changes, secret-history rewriting, or automatic broker credential revocation. A future online/Cloud design must be separately justified. Do not add speculative provider abstractions. A metadata/AAD format upgrade is a separate decision; do not mix it into the v2 key-only migration unless Phase 0 establishes a necessary security prerequisite and documents compatibility and tests.

## 2. Current implementation and evidence

Observed from repository source (not deployed behavior):

| Surface | Evidence and implications |
|---|---|
| Backend crypto | `coreza-backend/src/utils/ClientEncryption.ts` and `credentialManager.ts`: HKDF-SHA256 with salt coreza-salt-<userId>, info coreza-credentials-v1, 32-byte derived key, AES-256-GCM random 12-byte IV and 16-byte tag. Master from process env. getDecryptedCredentials/getCredentialRecords decrypt v2; storeCredentials upserts by user_id/service_type/name. |
| Stream service | `coreza-backend/market-stream-service/src/utils/{ClientEncryption,credentialManager,credentialCache}.ts`: separate implementations using the same root, including store/save/delete and migrateCredential/batchMigrateUser paths. Must inventory legacy fallback/migration callers; a backend-only change is incomplete. |
| DB | `setup/database-schema.sql` lines 108–127, 295–304, 328–358, 408–417: user_credentials includes encrypted triplet, dek_wrapped, client_json/token_json, enc_version/key_algo/key_ref, UUID PK and composite uniqueness; owner RLS and authenticated/service-role grants; updated_at trigger. Current v2 writes use key_ref=user:v2, not a unique master generation. Schema defaults still allow legacy shapes. |
| Cache | Both credentialCache.ts implementations have local plaintext L1 and encrypted Redis L2 with daily HKDF context credential-cache-v1. Backend L1 30 s/L2 300 s, process-local cached derived key and invalidation. TTL alone is not a rotation barrier. Discover additional long-lived broker clients, tokens, sessions, queues and workers. |
| OAuth | `coreza-backend/src/utils/oauthTokenManager.ts`, oauthTokenLifecycle.ts and services/oauthService.ts: refresh/update, Redis lock, fresh reads. Must trace every provider and stream-side writer; rotation must not overwrite a refresh. |
| Setup | `setup/setup.js` verifyProjectEncryption, prepareEnvironmentFiles and key resolution; `setup/supabase-encryption-verification.js` checks all supplied v2 rows with one master, rejects mixed/unsupported/corrupt data. `setup/supabase-management.js` inspectEncryptedCredentials verifies unfiltered visibility and bounded inventory (256 rows, 32 KiB ciphertext text). Current verifier must not be weakened to sample records or accept unexplained mixed keys. |
| Local protection | `setup/backendEnv.js` publishPrivateEnv uses exclusive temp, fsync, snapshot comparison, rename and parent sync; `setup/private-files.js` has POSIX/Windows private file helpers. Individual file publication is not a multi-file transaction. `setup/service-startup.js` tracks per-service locks and uncertain processes. Reuse safeguards rather than inventing an unrelated setup system. |
| UI references | `src/hooks/useNodeCredentials.ts` obtains IDs/names from credentials list; preserve existing API response and references. |
| Tests | `setup/test/supabase-setup-safety.test.js` contains synthetic WebCrypto compatibility and wrong/mixed-key tests. `tests/credentialManager.test.ts` references older helper names; do not assume it is current or executed by package Jest. Confirm actual test discovery. |

Known gaps: no complete caller inventory, deployed DB/permissions inspection, process topology validation or runtime qualification performed for this plan. No confirmed vulnerability is asserted. Phase 0 closes source gaps and records exact paths/symbols; production verification is installation-owner responsibility. No real secret files or credentials were inspected.

## 3. Architecture decision

| Alternative | Decision |
|---|---|
| Change .env directly | Reject: loses access to existing ciphertext. |
| One giant DB transaction plus env rewrite | Reject as sole mechanism: local files and remote DB cannot commit atomically; unbounded inventory and crash recovery. |
| Versioned offline migration, bounded batches | Choose: simplest safe first release, explicit maintenance and durable progress. |
| Online dual-read/dual-write rotation | Defer: distributed admission, fencing, caches, refresh and mixed-binary complexity; requires separate proof. |
| Cloud KMS / per-record envelope encryption | Defer; no new infrastructure needed for first self-hosted release. |

### Authority and boundaries

- PostgreSQL (the selected Supabase project) owns credential rows, key-generation metadata, maintenance gate and rotation job progress. No raw key, derived key, plaintext, password or credential backup in metadata. Redis is cache, not migration authority.
- A private installation-local recovery bundle owns key material. Keep a verified old key and staged new key until DB transition, environment publication and recovery checks finish. Use existing private-file primitives, exclusive creation, fsync and verified permissions; never place material in repository paths that can be committed, sync folders or ordinary backup/log artifacts. Document safe independent encrypted/offline backup by operator, not a home-grown backup cipher.
- Project identity must be independently checked against resolved Supabase target, installation identity and DB metadata; no acceptance based on project display name or directory alone. One coordinated installation per database for this release; multiple consumers must be explicitly inventoried and stopped. Unverifiable topology blocks rotation. Remote DB owner/root is trusted; malicious DB administrator or compromised OS is outside this confidentiality guarantee.
- DB writer guard is authoritative even if a local lock expires or process dies. Local exclusive operation lock prevents competing setup/rotation/launch on the host. No time-based automatic reopening of maintenance or force-stealing a job without owner recovery and new fencing epoch.

### Data contract (proposed names, finalize in implementation)

Keep enc_version=2 and AES-256-GCM/HKDF inputs unchanged for key-only rotation. Add explicit master_key_id (opaque non-secret generation UUID; distinct from enc_version). Existing validated legacy rows use NULL generation and key_ref=user:v2 until adoption; explicit generation rows use an unambiguous versioned key_ref marker (e.g. user:v2:<generation>) consistent with master_key_id, so old v2 readers are not treated as supported after cutover. No trial-decrypting arbitrary keys, unknown generations, downgrade or plaintext fallback. Do not claim new master IDs add cryptographic AAD; assess record substitution separately.

Private metadata tables or restricted schema: installation/project binding, active generation, monotonic admission epoch, state, job ID, source/target generations, reason (routine/compromise), bounded counters/cursor, fencing token, timestamps and sanitized errors. No key bytes. A key generation ID identifies exactly one root; do not reuse an ID for different bytes. Persist a safe key-confirmation mechanism bound to installation/generation (authenticated synthetic challenge with separate HKDF context, fresh IV and strict validation) so empty stores and restarted processes can confirm the right high-entropy key. Legacy weak or invalid roots block normal rotation pending recovery; no public password verifier or exposure of key confirmation via client APIs.

Use credential mutation RPCs with narrow execute grants, explicit server-established owner predicates and validated epoch/generation (normal backend/stream writer) or job/fence (rotation writer). SECURITY DEFINER, if needed, fixed search_path, fully qualified objects, restricted ownership and no arbitrary SQL. Remove direct ordinary credential table write grants or enforce equivalent database-level guard that covers authenticated, anon and service-role clients (RLS alone is insufficient). Ensure legacy direct updates, insert, upsert, deletes, account cascades and migration paths cannot bypass freeze. Account deletion must be rejected/deferred safely during freeze; do not silently lose rows. Metadata-only listing should not expose rotation privileges. Define admin/service authority at deployment; a browser user JWT must not authorize installation-wide rotation.

Serialize normal writes and maintenance transition on the same authoritative metadata lock (normal transaction reads/locks state, rotation changes state under exclusive lock). Check expected epoch inside each mutation transaction, not just before an RPC. Prevent lost updates with row identity and expected revision/compare-and-swap; generation plus ciphertext/row revision guards retries. Backfill/adoption and migration are separate from provider credential updates. Preserve business timestamps, especially OAuth created_at; updated_at trigger currently advances on any update, so implement a narrowly scoped authorized rotation write preserving its prior value or document and prove equivalent lifecycle semantics. No generic trigger bypass. Preserve ID, owner, name, scopes and JSON payload bytes; legacy nonempty plaintext fields, wrapped/unknown/corrupt rows are inventory blockers, not silently erased/migrated.

## 4. Rotation workflow

```mermaid
flowchart TD
    A[Local admin preflight] --> B[Drain and stop credential consumers]
    B --> C[DB maintenance gate and fenced job]
    C --> D[Verify complete stable inventory and old key]
    D --> E[Durably stage new root and recovery bundle]
    E --> F[Bounded authenticated re-encryption batches]
    F --> G[Verify all target rows and invariant metadata]
    G --> H[Publish both service configurations privately]
    H --> I[Verify config and DB key generation]
    I --> J[Open admission for new generation]
    J --> K[Explicit service restart and health checks]
    K --> L[Retire old online key after recovery gate]
    F --> M[Interrupted: remain closed]
    H --> M
    M --> N[Owner resume using durable job and bundle]
    N --> F
```

### State machine and sequencing

1. **READY / preflight** (read-only): identify project and installation, confirm schema/version/backup readiness, enumerate every credential consumer and writer, inspect complete inventory using owner-authorized DB visibility. Check old key against all supported records, size limits and format. Reject missing/wrong/mixed keys outside an existing documented job, unknown formats, corrupt rows, partial RLS results, unverified old-key backup, active job, conflicting env overrides or unknown processes. For an empty store verify actual zero relevant records and key confirmation; never infer emptiness from an API failure. Show counts/reason only.
2. **QUIESCING**: administrator stops new manual/scheduled/webhook/live/paper/backtest work that uses credentials. Use existing workflow shutdown and broker reconciliation mechanisms only where verified. Drain in-flight credential writes, refresh and order-related operations; stop all backend/stream workers, runner descendants, Docker replicas and alternate hosts. Inspect live orders and exposure through owner-approved operational procedure. Never cancel or liquidate automatically. If existing APIs cannot prove quiescence, block and require controlled manual stop and owner confirmation. No claim that work in a queue is safe to replay. Emergency mode can immediately restrict new operations, but must surface unmanaged/open orders and preserve truthful state.
3. **FROZEN**: acquire installation lock and DB maintenance epoch/job, atomically fence normal credential mutations and settle any already-in-flight transactions. Keep startup/admission closed. Confirm quiescence again. Inventory under frozen DB state (stable keyset ordering, bounded pages, visibility proof and complete counts; fail if limits exceeded). Do not use setup's 256-row aggregate as a scalable rotation engine or weaken existing limits. Implement bounded paging with explicit total/byte/row budgets and resumable cursor; no skipping or truncation. Authenticate all original ciphertext and validate payloads before mutation. Record expected count and nonsecret invariant inventory evidence in restricted metadata; do not persist plaintext.
4. **STAGED**: fresh CSPRNG master; durable private backup/recovery bundle containing old/new roots and bound generation/job/target identities, with owner-controlled offline backup of keys and ciphertext. Verify backup can recover synthetic/actual ciphertext in the authorized local process without displaying plaintext. Stage and verify before first re-encryption. If staging fails no credential mutation; keep gate closed until safe explicit abort.
5. **MIGRATING**: bounded batches, one record at a time inside batch memory. Select exact source-generation row, authenticate/decrypt, validate JSON shape, encrypt same bytes using target-derived key and fresh random IV; independently verify new ciphertext decrypts to identical bytes before committing. In one DB transaction update triplet, generation marker and progress with expected identity/revision/job/fence; never insert/delete records or overwrite newer changes. Only the rotation command may access old and new roots; no live service uses old decrypt-only key during mixed state. A lost response is resolved by rereading committed job/row status, not blindly re-encrypting. Already-target rows must authenticate with target and are not re-encrypted again. Reject any third generation, unknown row or count mismatch. No plaintext in RPC parameters (only ciphertext and metadata). Bound allocations and wipe buffers where practical; JS zeroization not guaranteed.
6. **VERIFIED**: scan every row under gate, require target generation and valid target authentication, zero source/unknown/unsupported rows, same row IDs/count/owners/service/name/scopes and required timestamps; verify each migrated payload equivalence was checked precommit. Any discrepancy remains frozen; report sanitized location/count only. Empty store follows same key confirmation workflow.
7. **PUBLISHING**: while still frozen, write both backend and market-stream environment files with existing private atomic publication helpers, preserve unrelated settings, reject changed snapshots or conflicting process overrides. Journal per-file nonsecret progress; local key bundle persists. Re-read both configured roots privately, compare to target confirmation, check permissions, file durability and Docker/other secret-source consistency. Do not put root in frontend or local state visible to browser. A crash between files is a recoverable closed state; reconcile actual contents against job rather than assume both succeeded.
8. **COMMITTED / RESTART_REQUIRED**: atomic DB finalization changes active generation and admission epoch only after verified all-target inventory and local config proof; CLI recovery handles lost commit response. Versioned startup guards in both services check DB schema, state, epoch, generation and key confirmation before workers/HTTP execution become ready. Stop all stale binary instances and ensure guarded DML rejects their writes. Admission only opens with target configuration; new epoch namespace prevents stale L2 reads. Start normal services explicitly, verify safe health/credential access without real broker actions during tests. Do not auto-resume prior live activations; follow reconciliation/fresh activation policy and owner review.
9. **RETIRED**: after recovery verification and owner confirmation, remove old key from active runtime/local staging according to retention policy; keep only authorized protected backups needed for pre-rotation backup restore. Document what restoring a pre-rotation snapshot requires. Compromised keys must not return to active service; minimize restricted recovery retention, and document tradeoff between backup recoverability and destruction. Never claim secure erasure of SSDs or JS memory.

### Abort, rollback, resume

- Before first credential mutation: abort only after verifying original complete inventory/key and consistent old config, then release DB gate with new epoch. Destroy unused staged new key only after proof it encrypted no committed row.
- After first mutation: do not roll back by changing .env or deploying old binaries. Default forward resume with both protected keys, current fenced job and actual row generations. A new process acquires a new fence only after proving former owner stopped; stale command cannot write. No TTL-only takeover.
- If target key lost mid-migration, recover it from verified backup; otherwise target ciphertext cannot be recovered by old key. Keep frozen, report recovery blocker. Restore only an owner-approved consistent DB/key backup with explicit assessment of intervening data/order effects. Do not automatically restore whole project or discard newer data. Reverse rotation, if ever needed, is a separate fully verified migration; never reactivate a compromised key.
- If old root permanently lost and no usable backup/recovery exists, existing ciphertext cannot be decrypted; preserve records and workflow references and provide owner-guided replacement of provider credentials, not fake recovery. No auto-generation over encrypted rows.

## 5. Routine versus suspected compromise

Routine: schedule maintenance, retain old root solely for recovery, migrate unchanged payloads, verify and resume only when safe.

Suspected exposure: restrict access to affected hosts, isolate compromised environment, stop new credential-dependent execution, preserve incident evidence without secrets, rotate using a clean trusted host/configuration and owner-controlled procedure. If attacker may have old key plus ciphertext or plaintext, re-encryption cannot invalidate historical copies. Revoke/replace affected broker API keys, OAuth refresh/access tokens and node secrets at providers; maintain existing credential IDs via authorized updates after rotation. Treat compromised provider credentials as unusable until resolved; require owner acknowledgement and block affected live activation. Never auto-call provider revocation or trade APIs as part of rotation. Record nonsecret remediation status and distinguish master key rotation complete from incident containment complete.

## 6. Phased implementation plan

### P0 — Baseline inventory and qualification (R1–R10)
- [ ] Read AGENTS.md and skills crypto-secrets, security-audit, architecture-analysis/design, planning, supabase, redis-core and TDD as relevant. Inventory every root use, credential reader/writer, plaintext fallback, direct Supabase access, setup/env override, stream-side migration, Docker/Windows/Linux startup, credential cache/client and execution admission path. Produce source path/symbol matrix; identify unsupported legacy rows and actual package tests. Review AAD/nonce/strict decoding and master-key handling; separate unrelated fixes unless required for safe rotation.
- [ ] Decide supported deployment matrix, database migration/bootstrap conventions, privilege model, bounded inventory/row limits, stable row revision, timestamp contract and stop/reconciliation runbook. Confirm actual quiescence mechanisms; unsupported topologies must fail preflight.
- Gate: complete source-grounded inventory, documented decisions and regression fixtures; no production credentials or writes. No claiming readiness based on analysis.

### P1 — Versioned credential contract and DB authority (R1–R4, R8–R9)
- [ ] Add additive migration and fresh bootstrap/contract verification for generation metadata, job/fence, writer guard and restricted RPCs; confirm migration ledger and setup readiness semantics. Preserve existing v2 reads before activation. Implement normal guarded upsert/delete/refresh in both packages, owner checks and account-cascade behavior. No key bytes in DB.
- [ ] Build minimal shared crypto contract consumed by backend, market-stream and setup (reuse code where package boundaries/build permit; otherwise contract tests enforce identical behavior). Strict input parsing, known-answer/legacy tests, generation dispatch, independent key confirmation, fail-closed paths, correct key/ref marker. Current root remains readable during migration deployment; no key regeneration.
- [ ] Establish guarded startup and activation cutover: install compatible readers and writers before enabling versioned authoring; coordinate stop of old processes. Schema guard prevents old DML even using service role; old readers not supported after activation. Normal operations work using current root and same credential IDs. Rollback before enabling new generation only if schema/guard compatibility proven; after cutover retain readers/guards.
- Gate: both services and setup operate against synthetic legacy data; integration tests prove owner isolation, old-writer rejection, epoch checks, freeze vs in-flight mutation and no plaintext fallback. No migration job available yet unless all guard paths verified.

### P2 — Self-hosted maintenance, local key retention and rotation core (R1–R6, R8–R9)
- [ ] Integrate local admin CLI with existing setup private files/locks, project binding, masked inputs, preflight, status, owner confirmation and durable backup bundle. Proposed commands `node setup/rotate-encryption-key.js --status|--preflight|--rotate|--resume`; final names follow repo conventions. No secret args, web endpoints or automatic key rotation. Handle conflicting setup/launch, stale runner and unknown topology fail closed.
- [ ] Implement drain/stop gate and fenced DB job with stable complete inventory, explicit bounds, staged target, transactional bounded migration, re-read on uncertain commit and resumable progress. Preserve metadata/timestamps; compare plaintext bytes before write. Handle no rows, corrupt/unknown legacy, duplicate retry, wrong old/new key and interrupted job.
- [ ] Integrate setup/supabase-encryption-verification.js and supabase-management.js with generation-aware bounded verification. Existing mixed-key rejection remains for ordinary setup; only an explicit authorized job recovery path may handle known source/target rows. Never auto-recover by overwriting keys or treating missing metadata as empty.
- Gate: synthetic DB integration proves complete row preservation, wrong key/no data loss, no ordinary writes during freeze, all crash points resumable, stale fences rejected; setup cannot bypass gate.

### P3 — Runtime cutover and execution safety (R3–R8)
- [ ] Publish/verify both service configs with existing private helpers and durable recovery state. Startup gates enforce current project/generation/epoch and ready state before workers start. Docker and supported manual startup must share guard, not just setup wizard. Reject mixed configuration/unknown state.
- [ ] Namespace encrypted L2 caches by installation/generation/epoch, use separate HKDF purpose and appropriate authenticated identity binding for new cache entries. Restart clears all L1, derived keys and long-lived clients. Delete only old credential-cache namespace when safe; no FLUSHALL or removal of orders/history/queues. Prevent old process or in-flight repopulation from reaching new epoch.
- [ ] Integrate operator runbook for safe stop/drain/reconciliation, queued work disposition and explicit restart. Preserve order state and partial fills; don't fake successful cancellation or replay stale order work. Validate all consumers and OAuth refresh before/after using mocks.
- Gate: end-to-end synthetic rotate -> both services read new ciphertext -> new writes work -> cache miss/hit works -> setup rerun preserves new root. Fault injection between each config write, DB finalization and restart. No stale consumer accepted. No automatic live reactivation.

### P4 — Recovery, incident workflow and operator documentation (R5–R10)
- [ ] Implement/verify status, recovery and safe pre-write abort; durable job/backup reconciliation. Restore tests with protected key backup and isolated DB copies for pre/post rotation. Explicit incident-mode restrictions and provider recredentialing instructions; preserve credential ID on replacement. Old key retirement requires owner confirmation and verified recovery.
- [ ] Document supported installations, maintenance window, affected broker order risks, exact commands, key backup, OS ACL expectations, unsupported cases, recovery/rollback and compromised-key limitations. UI may display nonsecret status/help in Settings → Security later; no browser master-key entry or generation.
- Gate: owner-facing drill passes in supported Windows/Linux/Docker test environments or explicitly mark unsupported combinations. Evidence for routine/compromise/lost-key scenarios, no secret-bearing output.

### P5 — Final verification and release gate
- [ ] Review against R1–R10, AGENTS.md and crypto-secrets/security-audit/code-review-and-quality. Run relevant tests/builds; resolve defects within scope. Document static vs isolated runtime vs unverified deployed properties; independently review migration/crypto changes.
- [ ] Release only after required schema readiness, rollback/recovery drill, exact credential-preservation evidence, writer guard and startup/cache isolation are verified. Document supported topologies and estimated maintenance duration from synthetic benchmarks, not invented timings. Installation operator approves each actual rotation; implementation approval does not authorize operational rotation.
- Gate: all blocking acceptance criteria satisfied with evidence. No deployment, merge or real key rotation implied by plan or tests.

## 7. Verification matrix

| Requirement | Phase | Required evidence |
|---|---|---|
| R1 identity and value preservation | P1–P3 | Compare entire synthetic before/after inventory, decrypted byte equality per row, unchanged IDs/names/scopes/timestamps and workflow references; node/broker mocks use same values. |
| R2 strong key + authentication | P1/P2 | Independent HKDF/AES-GCM vectors, legacy hex/base64 fixtures, tampered tag/IV/ciphertext, wrong key, malformed/oversized payload, fresh nonces and no plaintext on failure. |
| R3 format and generation | P1/P3 | Legacy v2 reader, explicit target generation, unknown/retired key rejected, no downgrade; both services and setup agree. |
| R4 concurrent mutation and stale cache | P1–P3 | Actual isolated PG role/RLS/guard tests (anon/authenticated/service role), old direct writes rejected, in-flight refresh/upsert/delete vs freeze, stale fence, old epoch cache unreachable, Redis failure handling. |
| R5 recovery | P2–P4 | Kill process before/after staging, before/after batch commit, lost response, between env writes, before/after finalize; restart and resume exact counts; corrupt/missing bundle blocks. |
| R6 admin operations | P2/P4 | Local permissions, project mismatch, process overrides, second instance/setup race, no args/env dumps, preflight/no mutation, safe abort; no browser secret handling. |
| R7 execution safety | P0/P3 | Mock active run/order/partial fill/refresh, stop admission, drain or block, no unintended cancellation/trade/replay, explicit reactivation. |
| R8 end-to-end coverage | P0–P5 | Backend, market-stream, setup, bootstrap/upgrades, supported OS/Docker drills, isolated DB/Redis and synthetic broker integration. |
| R9 redaction | P1–P5 | Synthetic sentinel values absent from logs, errors, command output, RPC plaintext, SQL, frontend bundles, exports, test artifacts. Inspect private file permissions and cleanup paths. |
| R10 compromise/lost key | P4 | Routine preserves credentials; emergency reports provider rotation outstanding; lost old/new key paths remain closed with honest recovery instructions. |

Use actual package commands after checking manifests/test discovery: backend `npm test -- --runInBand`, `npm run build`, `npm run validate:module-boundaries`; market-stream-service `npm test -- --runInBand` and `npm run build`; root `node --test setup/test/supabase-setup-safety.test.js` and new focused setup tests, plus applicable frontend build if UI changes later. Verify SQL grants and RPC concurrency against isolated real PostgreSQL/Supabase, cache against isolated Redis, provider calls against mocks only. Add bounded batch scale test beyond current 256-row setup limit and explicit byte-limit failure. Report actual counts, wall time and memory if measured. No real broker trades, live production DB, credential validity calls or load testing external services.

## 8. Principal risks and mitigations

| Risk | Control |
|---|---|
| Root or staged key lost | Verified independent recovery bundle before any write; never replace missing key automatically. |
| Concurrent refresh or old writer | DB transaction gate, fencing, narrow RPC grants, stopped processes; reject legacy writer even service role. |
| Local/remote atomicity gap | DB state + private recovery bundle + resumable publish and startup guard; fail closed. |
| Unseen or corrupt rows | Complete authorized bounded inventory, authenticate all, no partial completion, unknown formats block. |
| Live orders during downtime | Planned stop/drain and reconciliation; explicit operator handling, no automatic liquidation/replay. |
| Credential exposure in tooling | Synthetic fixtures, full redaction, protected local files, no scanner or live-secret inspection. |
| Historic ciphertext stolen | Rotation cannot revoke historical copies; provider secret revocation/replacement and incident response. |
| Unsafe rollback | Forward resume preferred; no old binaries or compromised key reuse after cutover. |

## 9. Skills and evidence record

Planning consulted AGENTS.md, software-architecture-analysis, software-architecture,
planning-and-task-breakdown, crypto-secrets and its Coreza reference at the
source baseline. The crypto-secrets skill is guidance, not a runtime implementation.
Authoritative references: [OWASP Cryptographic Storage](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html),
[Key Management](https://cheatsheetseries.owasp.org/cheatsheets/Key_Management_Cheat_Sheet.html),
[Secrets Management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html),
[RFC 5869](https://www.rfc-editor.org/rfc/rfc5869), [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final).
No compliance claim. All phases unchecked; source inspection only, no runtime tests,
schema changes, secret access, operational action or deployment. Next eligible task:
P0, followed by P1 only once source inventory and guard contract are complete.
