# PR #1047 — Supabase CLI-first setup review fixes

**Status:** Proposed follow-up plan; implementation and live validation pending.
**Target:** Update existing PR [#1047](https://github.com/Coreza-io/coreza/pull/1047), branch `feat/supabase-cli-first-setup`, targeting `dev`.
**Reviewed head:** `07fedb7f410c75a737e699024e790d485c8dcbbf`.
**Parent plan:** [Supabase CLI-first setup](./supabase-cli-first-setup.md).

## 1. Scope and priorities

Resolve the three actionable findings from the PR review without redesigning the installer. Implement the fixes together in the existing PR, then conduct combined acceptance validation. Keep the approved CLI/PAT/OAuth modes, existing organization/project provisioning, migration ledger protections, private environment publication and history spool binding.

| Finding | Priority | Required outcome |
| --- | --- | --- |
| Existing encryption key may be replaced when adopting populated project | High / merge blocker | Preserve and verify original key before publication or resource changes |
| Cancellation and timeout missing for post-login CLI operations | Medium / required | Bound all installer-owned CLI subprocesses and preserve recovery state |
| Stale isolated homes lack complete recovery | Medium / required | Use one private ownership-aware lifecycle for login and subsequent commands |

The documented manual official login link and terminal verification code are acceptable for this release. Automatic browser launch and generated database passwords are optional enhancements, outside this follow-up. No changes to trading calculations, workflow execution, credential cryptographic format, database migrations or broker runtime behaviour.

## 2. Fix 1 — Existing-project encryption key safety

### Problem

In reviewed `setup/setup.js` L635–643, `generateEncryptionKey()` generates a random 32-byte key whenever the local key is missing. Newly selected existing Coreza projects can already contain encrypted broker credentials, while a new checkout has no original backend or market-stream environment. A valid Supabase password and runtime keys do not prove the original encryption key is present. Replacing the local master key breaks authenticated decryption of existing records; it does not actually rotate their ciphertext.

### Source contract

- `setup/database-schema.sql`: `public.user_credentials` has `id`, `user_id`, `enc_payload`, `iv`, `auth_tag`, `is_encrypted`, `enc_version`, `key_ref`, `key_algo` and other fields.
- `coreza-backend/src/utils/credentialManager.ts` and `ClientEncryption.ts`: actual current credential decryption uses per-user HKDF-SHA256 (salt `coreza-salt-${userId}`, info `coreza-credentials-v1`), AES-256-GCM, 12-byte IV and 16-byte tag, and existing bytea-hex/base64 conversion. Match the actual stored data format; do not assume SQL text values are plain base64. Review existing version/key_ref handling and fail closed for unsupported/malformed encrypted rows.
- `setup/setup.js` currently reconciles keys from backend env, market-stream env and process env. Preserve this conflict check. Do not read keys from frontend configuration.

### Implementation

1. Add a read-only Management API inspection method for existing credential material. Use fixed, parameter-safe SQL restricted to credential IDs/user IDs, cryptographic metadata and encrypted triplet; never select plaintext `client_json`, `token_json`, names or unrelated data. Return bounded batches, with deterministic ordering and strict response validation. An empty schema must be distinguished from a failed or denied query. Detect encrypted payloads even if metadata flags are inconsistent; do not treat malformed records as proof there is no encrypted data.
2. Introduce a setup-only verifier using built-in Node crypto, or a dependency-free shared primitive proven equivalent to the existing runtime. Keep setup entrypoint usable before npm dependency installation. Validate key format and decoded 32-byte length, normalize supported stored encodings exactly as runtime, derive per-user key, authenticate GCM tag and validate decrypted structure locally. Never send master key or decrypted credentials to Supabase, UI status, logs, CLI arguments, files or external brokers. Do not mutate credential records. Limit memory and response sizes, discard transient plaintext promptly and avoid logging exceptions containing payloads. JavaScript strings cannot be guaranteed zeroized.
3. Run this check for adopted existing projects and maintenance of configured installations before creating missing API keys, generating a replacement key, or publishing runtime config. For newly selected targets, verify database/schema and key prerequisites before persisting the adoption where practical. Preserve existing binding on retry. Recheck just before environment publication to detect newly added/changed credentials during setup; fail safely if verification no longer matches.
4. Decide using the following policy:

| Target state | Required action |
| --- | --- |
| New project / verified unused project | Generate a secure key only when no existing key is configured |
| Existing project, no encrypted credential material | Reuse existing key if available; otherwise generate only after explicitly confirming that no encrypted data needs the original key |
| Existing encrypted records, original key available locally | Verify original key against authenticated records; retain unchanged |
| Existing encrypted records, local key missing | Ask for original COREZA_ENCRYPTION_KEY through masked wizard/terminal input or explicit environment override |
| Wrong key, corrupt or unsupported encrypted record | Block installation publication; offer bounded re-entry for wrong key, explain recovery for corrupt/unsupported records |
| Discovery/verification unavailable | Fail closed; never assume project is empty |

5. Verify every relevant encrypted record in bounded batches (not just one record that could hide mixed-key or corrupted data); if limits are exceeded, stop safely or implement bounded pagination with consistent snapshot/change detection. Never silently accept an unverified key. A single valid record establishes that record's key, not all records.
6. Headless setup must fail with actionable instructions if a required key is absent or invalid; do not block on a prompt. Never reset, regenerate or overwrite the original key without a separate deliberate recovery/rotation process (out of scope).
7. Publish the verified master key only to existing protected backend/market-stream configuration via the current atomic environment publication flow. Reuse the same key on both services. Ensure no credential mutation, migration ledger repair, or automatic key rotation is introduced.

### Suggested files

- `setup/setup.js`: key policy, ordering, masked retry and publication guard.
- `setup/supabase-management.js`: bounded read-only credential inspection.
- New `setup/supabase-encryption-verification.js`: dependency-free verification against current cryptographic contract.
- `docs/SETUP.md`: existing-project adoption and recovery instructions.

### Acceptance

- New project gets a valid generated master key, shared by backend and market-stream.
- New checkout adopting a populated Coreza project asks for original key; correct key preserves ability to decrypt stored credentials.
- Wrong key, mixed-key rows, unsupported encoding and corrupt tag fail closed with no runtime publication or credential writes.
- Existing local key is verified and preserved; conflicting local keys still rejected.
- Empty existing project can initialize only after existing approval checks.
- PAT/read-only inspection permission failures cannot trigger key generation.
- No secrets or decrypted broker credentials appear in wizard status, logs, command arguments, diagnostics or frontend.
- Noninteractive path succeeds with valid supplied key and fails clearly if required key is absent.

## 3. Fix 2 — Unified CLI cancellation and timeout

### Problem

Reviewed `setup/setup.js` L771–796 (`runOrThrow`) spawns link, migration list and db push through a shell and awaits close without a bounded timeout or abort listener. Login has a separate process tree stop mechanism, but cancellation later in setup can leave an operation running or delay the installer indefinitely.

### Implementation

1. Extract/reuse a shared installer-owned subprocess runner (e.g. `setup/setup-child-process.js`) for login and remote Supabase CLI commands. Use explicit executable/argument arrays; retain safe Windows cmd.exe invocation for npx.cmd with fixed or validated arguments. Preserve pinned CLI 3.0.0, explicit hosted profile/workdir and exact remote-ref validation. Do not pass secrets through arguments.
2. Accept AbortSignal, per-operation bounded timeout, controlled environment, cwd and stdio mode. Login keeps interactive stdin/TTY with terminal restoration; other CLI operations suppress sensitive output. Verify POSIX process-group/terminal semantics against real terminal, and Windows owned-tree termination. Never terminate unrelated browser, npm, CLI or Coreza processes. Account for child exit/error/abort races, abort already set at spawn, signal registration race, cleanup errors and PID reuse.
3. Set explicit documented timeouts (proposed login 5 minutes unchanged, link/list 3 minutes each, migration push 15 minutes; adjust with evidence rather than unlimited waiting). Implement cancellation with a bounded stop/termination sequence; confirm owned tree has exited before removing its isolated home or releasing the setup lock. If exit cannot be confirmed, retain directory and owner metadata, report exact recovery path, and stop further setup. Do not return successful completion on cancellation.
4. Attach lifecycle management to every Supabase CLI invocation, including manual PAT/OAuth paths; isolate CLI-generated-token paths as already designed. Do not alter npm dependency installation beyond necessary safe handling of cancellation boundaries. Check UI abort before each new operation and before publishing.
5. Read-only link/list failures may be retried with explicit user action; distinguish timeout/cancel/network/auth/password failures where possible without logging secrets. Do not mislabel an interrupted migration as a wrong DB password.
6. Preserve existing `migration-intent` record before db push, do not blindly retry a mutation, and retain or mark recovery-required if outcome is uncertain. Re-inspect migration ledger and schema through the existing recovery flow. Do not roll back automatically, repair ledger automatically, delete a project, or apply a duplicate bootstrap.
7. Clean up timers, listeners, stdin ownership and terminal modes on all settled outcomes. Ensure UI/terminal reports cancellation, timeout, cleanup failure or success accurately. Keep named-token revocation guidance.

### Suggested files

- `setup/supabase-cli-auth.js`, `setup/setup.js`: consolidate lifecycle and use runner in `runOrThrow`.
- New `setup/setup-child-process.js` if helpful.
- `docs/SETUP.md`: timeouts and interrupted mutation recovery.

### Acceptance

- Cancel login, link, migration list and db push; owned processes stop, no further mutation starts, and existing intent remains.
- Stalled commands hit the operation timeout rather than hang indefinitely.
- Windows/macOS/Linux process trees and terminal state recover correctly; unrelated processes unaffected.
- Interrupt after remote migration commit but before local confirmation: next run inspects ledger/contract and does not blindly replay bootstrap.
- Child launch error, early exit, simultaneous abort and timeout each settle once; no leaked listener, timer or credential directory.
- Existing successful PAT/OAuth and CLI paths retain exact remote target and migration behaviour.

## 4. Fix 3 — Complete isolated CLI-home ownership and recovery

### Problem

Reviewed `setup/supabase-cli-auth.js` L171–179 uses `withCliHome()` to create `coreza-cli-<UUID>` directories for subsequent CLI commands. They are cleaned in finally during normal execution, but unlike login directories they lack a recoverable owner marker. A forced installer exit can leave stale directories or still-running children. Login recovery also needs to distinguish interruption before PID marker completion from an unknown owner, without guessing.

### Implementation

1. Replace separate login/command directory allocation with one ownership-aware isolated-home abstraction. Every home has a checkout-derived namespace, unique UUID, operation type and non-secret owner record (setup PID, child/process-group identifier when available, process identity/start marker where supported, creation time and token name for login). Persist marker before work begins, update child identity promptly, and handle the unavoidable spawn/marker crash window conservatively. No credentials in marker.
2. Reuse existing private directory/file creation, Windows current-user protected ACL, POSIX 0700/0600, reparse/link and identity guards. Create outside checkout/cloud-sync paths. Verify canonical parent, expected namespace and private ownership before any recovery or recursive removal. Never follow links or junctions; never delete an arbitrary path supplied by a record.
3. Keep home ownership valid for the entire subprocess lifetime. Only remove after child tree exit is confirmed. Verify failure/cancel paths and normal exit. Cleanup failure must not be swallowed or treated as successful setup.
4. On new setup (before new CLI authentication or CLI command allocation), scan only current checkout's owned namespace. Verify setup process and child identity/liveness; never infer safe deletion from setup PID absence alone. If owner is alive, PID identity is ambiguous, marker is missing/invalid, or a child may remain, preserve the directory and display actionable instructions. Do not automatically kill stale processes. Require operator confirmation of termination when proof is unavailable.
5. For a verified stale directory whose owned process tree has stopped, remove it safely and display named remote token revocation guidance when applicable. Do not revoke unrelated PATs or touch normal Supabase CLI home/keyring. Local deletion is not remote revocation.
6. Previously created unmarked `coreza-cli-<UUID>` directories cannot be attributed safely to a checkout/process; do not sweep them. Document manual inspection/removal only after all relevant setup and CLI processes stop.
7. Coordinate with Fix 2 so cancellation/timeout cannot race directory removal. Keep setup lock and non-secret recovery records consistent on failure.

### Suggested files

- `setup/supabase-cli-auth.js`: use shared isolated home abstraction for login and command execution.
- `setup/private-files.js`: reuse or extend private ownership primitives, no weakened ACL checks.
- New `setup/supabase-cli-home.js` if helpful.
- `setup/setup.js`: call recovery at correct setup boundary, propagate cleanup failures.
- `docs/SETUP.md`: safe interrupted-run cleanup and remote token revocation.

### Acceptance

- Normal login and all subsequent CLI commands leave no isolated homes behind.
- Forced parent termination during login/link/list/push: next run safely recognizes owned stale state, removes only confirmed inactive homes, preserves pending cloud/migration records.
- Active owner, reused PID, missing marker, unverified ownership, junction/symlink and unrelated directory remain untouched.
- Forced cancellation with surviving process or failed deletion reports precise directory/token name and blocks unsafe continuation.
- User's original Supabase CLI profile/keychain/cache and unrelated checkouts remain unaffected.

## 5. Implementation order and delivery

1. Fix 1: implement existing-project credential verification and enforce key preservation.
2. Fix 2: introduce bounded subprocess lifecycle and preserve mutation recovery.
3. Fix 3: consolidate isolated-home lifecycle and coordinate with subprocess shutdown.
4. Update setup documentation; inspect all touched call sites and error paths against parent plan.
5. Update existing PR #1047, not a separate feature PR. Keep changes narrowly scoped. No changes to runtime encryption algorithm, workflow execution, migration contents, trading logic, or unrelated improvements.

Do not introduce independent phase approval gates. Conduct combined validation after all fixes. Report actual checks executed rather than claiming unperformed tests.

## 6. Combined release acceptance checklist

- [ ] Existing project with encrypted credentials: missing key prompts, correct key verified, wrong key refused, no overwrite.
- [ ] Existing key conflict and malformed/unsupported encrypted data fail safely.
- [ ] New project and unused existing project still work without unnecessary key prompt.
- [ ] No sensitive plaintext/master key/PAT in logs, UI state, arguments or frontend.
- [ ] Default CLI, manual PAT, advanced OAuth and noninteractive paths preserve their contracts.
- [ ] Login/link/list/push timeout and cancellation verified, including interruption during mutation.
- [ ] Recovery detects ambiguous cloud/migration outcomes without duplicate creation or ledger rewrite.
- [ ] Normal, failed and forcibly interrupted CLI homes recovered safely; live/unrelated homes preserved.
- [ ] Windows, macOS and Linux fresh installs validated (existing history platform restrictions unchanged).
- [ ] Existing project adoption and restart without PAT verified.
- [ ] Representative broker credential retrieval and backtest verified after setup; no financial logic modifications.

Use disposable test projects and explicit approval for actual cloud mutations. Capture observed results, platform/version, any unverified cases and final readiness verdict. Syntax checks and static review alone do not establish cross-platform production readiness.

## 7. Merge recommendation

The three required review findings should be addressed before merging PR #1047. Manual login-link opening and optional password generation are accepted as-is. Re-review the exact updated PR head against this plan and the original plan, then perform combined end-to-end validation; do not imply the current plan itself fixes code.
