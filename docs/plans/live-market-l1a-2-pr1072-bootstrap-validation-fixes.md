# L1A-2 — PR #1072 bootstrap validation review fixes

**Status:** proposed, 2026-12-13. **Target:** dev documentation; implementation in existing [PR #1072](https://github.com/Coreza-io/coreza/pull/1072) if still open, otherwise a focused fix PR against dev. Reviewed head: 1333fc851f072e40d7c3a4fe5620f6239b526d6d (open, unmerged at plan creation). Re-fetch actual head before implementing. Parent [L1A-2 plan](live-market-l1a-2-atomic-event-ownership-and-admission.md), [R1 follow-up](live-market-l1a-2-pr1072-follow-up.md), [ownership and durable writer](live-market-l1a-2-ownership-fencing-and-durable-writer.md), [L1A-0 ADR](live-market-l1a-storage-decision.md).

## 1. Scope and findings

The current PR implements pure activation/bootstrap/event/ownership-state codecs, record readback, bounded identity encoder and lossless counter helpers. Previous R1 fixes remain intact. The mutable-state codec preserves the bootstrap checkpoint and rejects invented event progress. No Redis ownership transition or durable writer exists yet.

| Finding | Priority | Resolution |
|---|---|---|
| F1: reflectable symbol used as proof of decoded bootstrap | P2 | Module-private WeakSet membership plus immutable decoded value |
| F2: registration evidence does not independently bind the original checkpoint | P2 | Require explicit independently supplied checkpoint binding at prepare and decode boundaries; actual trusted verifier remains A2.2 |
| F3: valid snapshot is not authorized transition | P3 / deferred | Preserve distinction and require atomic previous-state checks in existing A2.2/A2.3 plan |

Only F1 and F2 pure-codec changes and focused fixture/documentation updates are authorized by this fix plan. F3 is a future implementation requirement, not a request to implement Redis scripts prematurely. No new dependencies, Redis calls, SQL, broker, active runner/producer changes, financial calculation changes or protected enablement.

## 2. F1 — Nonforgeable-by-copy bootstrap identification

File: coreza-backend/src/live/redis/activationBootstrap.ts, current lines 15, 40–45 and 110–117.

Current decoder freezes the canonical record and nested source/checkpoint/progress/state, and adds a private symbol property with value true. isDecodedActivationBootstrap checks that symbol and top-level frozen state. A symbol is discoverable through Reflect.ownKeys/Object.getOwnPropertySymbols and can be copied to another frozen object; it does not establish object identity.

Implement a module-private WeakSet<object> of successfully decoded bootstrap objects. Add only the exact canonical object returned after all validation, canonical-byte comparison and nested freezing succeed. isDecodedActivationBootstrap must test membership of the supplied object, reject null/primitives and wrappers/proxies/clones, and avoid property traversal on untrusted input. Preserve TypeScript nominal branding if useful, but use the symbol only as a type-level brand, never runtime authorization; no public function for adding arbitrary objects. Keep recursive freezing of the existing known nested objects. No global strong-reference cache, persistent token registry or new crypto secret. A new decode of valid bytes creates a new independently validated member. WeakSet membership is process/module-local evidence of this decoder's successful validation, not proof of operator permission, newness, storage durability or security against arbitrary code execution.

Preserve the existing canonical serialized format; runtime branding must not become a serialized field. activationState.ts should continue to require the genuine decoded bootstrap in encodeActivationState/decodeActivationState. No changes to L1A-1 event/run/action identity formats, namespace or digest rules.

## 3. F2 — Independently bind initial checkpoint

Files: activationBootstrap.ts, inlineRecords.ts if a shared bounded validator is useful, activationState.ts for integration only if required. Current BootstrapRegistrationEvidence contains source and evidenceRef. decodeActivationBootstrap reconstructs the canonical record using its checkpoint from stored bytes. That proves internal consistency but not that this was the approved checkpoint: substituting both bootstrap and mutable snapshot with another correctly hashed checkpoint can otherwise pass.

Extend the pure trusted-evidence input contract to require the independently approved initial checkpoint binding, not merely a reference or digest supplied by the stored record. Suggested shape (adapt to existing types): initialCheckpoint with stateRevision, variableRevision, appliedThrough fixed null, and artifact version, byteLength and SHA-256 digest. Require the supported inline artifact version, valid positive bounded byte length, canonical lowercase digest, exact revision strings and null watermark. Reuse existing readInlineCheckpoint for actual artifact byte validation, avoid duplicate hashing and unnecessary copying. Check all expected fields against validated checkpoint; never infer missing expected values from stored state. A raw-byte digest alone would not bind the state/variable revisions; include those and version/length/position. Do not introduce a separate signature scheme, database, external reference store or engine normalization.

- prepareActivationBootstrap must reject a caller checkpoint differing from the independently supplied binding, even if self-consistent and correctly hashed. The proposal grants no ownership.
- decodeActivationBootstrap must require the same expected binding and verify exact source, evidence reference, checkpoint metadata and validated bytes before registering object identity in WeakSet. Missing/malformed/mismatched evidence returns null; no permissive old-signature fallback. Preserve original canonical persisted v1 bootstrap/state bytes when the approved input is unchanged; the new independent evidence is a verifier input, not a second self-asserted persisted proof.
- Mutable state continues to compare its checkpoint against the genuine immutable decoded bootstrap. Reject a coordinated replacement of bootstrap and mutable state under the original independent evidence.
- Update all affected pure call sites and fixtures; do not silently invent an approved checkpoint from a retrieved record. Test fixtures may derive their expected digest from the independently constructed known checkpoint before constructing/mutating stored records. Production A2.2 must obtain this evidence from a trusted control-plane verification boundary bound to source, registration/newness, checkpoint and authority continuity. A caller-created object, Redis absence, stored evidenceRef or digest is not authorization. No production verifier or runtime wiring in this fix.
- Keep existing byte limits, canonical validation, no aliasing and exact-byte readback. Treat failed decode of an expected record as invalid/uncertain, not verified absence or permission to initialize again.

## 4. F3 — Carry forward actual transition guards

Snapshot codec must not claim that a structurally valid fence/revision, expiry or recovery block was obtained legitimately. No owner lease authorization from codec output alone. Retain positive decimal 32-digit counters and existing v1 state subset. Actual A2.2/A2.3 must implement verified registration/continuity, atomic exact prior-state compare-and-set, authority TIME, unexpired current owner/fence/revision, monotonic grant/revision rules, legal lifecycle changes, preserved checkpoint/progress/unresolved block, same-connection WAITAOF and uncertainty latch. See the existing ownership and durable-writer plan. Do not implement fake transition success, permits, block resolution, or future event progress here.

## 5. Focused acceptance fixtures

Extend coreza-backend/tests/live/authorityCodecs.test.ts, keeping earlier fixtures and producer/backend identity parity. Add cases:

| Scenario | Expected |
|---|---|
| Genuine decoded bootstrap and normal state round trip | Accepted |
| Frozen clone, copied all own symbol descriptors, prototype wrapper, proxy or fabricated object | Rejected by membership check; encode/decodeActivationState reject it |
| Separate successful decode of same approved bytes | Accepted as separately validated object |
| Failed decode or preparation-only record/object | Never receives validated membership |
| Mutation of decoded nested source/checkpoint/progress | Cannot modify retained evidence |
| Correct approved checkpoint binding | Prepare/decode succeeds, unchanged canonical persisted bytes |
| Missing or malformed expected binding, wrong version/length/digest/revision/position | Rejected; no fallback |
| Correctly rehashed different checkpoint under original evidence | Both preparation and readback reject |
| Same artifact bytes but changed state or variable revision | Rejected |
| Coordinated substitute bootstrap and mutable state | Rejected against original independent binding |
| Altered source or registration evidence | Rejected |
| Existing counter, lifecycle, canonical-record and event/identity tests | Remain unchanged in behavior |

Use independent fixture inputs and adversarial copies, not just a test of the same helper against itself. Verify no reflected marker is sufficient; freeze a modified clone carrying any discovered symbols. Preserve exact expected event/run/action golden answers. Run focused suites and typecheck/build when authorized; if skipped, explicitly record pending results rather than claim pass. Earlier 58 passing A1 cases are not verification of updated #1072. Previous review counted 77 expected cases before these fixes; report actual current totals if executed. No Redis, broker or Supabase access for pure fixtures.

## 6. Merge and next phase

Review F1/F2 changes in #1072, verify focused tests/builds as applicable, merge only with explicit approval. Do not expand #1072 to actual Redis ownership. Q1/V1.3 qualification remains outstanding: isolated transport, disposable crash/uncertain confirmation, persistence/capacity and startup evidence; prior matching WSL2 Redis 8.0.5 candidate audits are insufficient. Existing plan [Q1](live-market-l1a-2-pr1072-follow-up.md#3-q1--minimum-v13-gate-before-r2-redis-integration) controls qualification. Never target/kill active Redis or bypass probe safeguards. After prerequisite merge and qualification, implement actual atomic ownership and durable writer together in a new PR using the existing dedicated plan. A2.4 admission and A3/B/C remain later work. No protected activation or automatic replay.

Documentation only: no implementation, test execution, Redis validation, merge or runtime changes performed by this plan.
