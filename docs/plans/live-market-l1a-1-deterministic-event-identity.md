# L1A-1 — Deterministic live event, run and action identity

**Status:** proposed implementation plan, Dec 13, 2026. **Target:** dev, fresh implementation PR. **Prerequisite:** [PR #1070](https://github.com/Coreza-io/coreza/pull/1070) is merged (reviewed head 18fea543508f5834e2b1e0685feff7f283ed8a93). PR #1069 need not merge. Authority contracts: [eventLedger.ts](../../coreza-backend/src/live/eventLedger.ts) and [L1A-0 decision](live-market-l1a-storage-decision.md). Related: [L1 parent](live-market-l1-event-ownership-and-order-reliability.md), [0V qualification](live-market-l1a-0v-redis-modernization-and-durability-validation.md), [#1070 remediation](live-market-l1a-pr1070-review-fixes.md). Re-fetch current dev and pin commit before implementation.

## 1. Goal and strict scope

Create pure deterministic, validated identity/provenance helpers for the future protected live path. A repeated delivery of the same event must resolve to the same event ID and run UUID, and each intentional broker effect must have a stable logical action identity. Different activations/generations/entries must stay distinct. Graph and payload changes on the same delivery are conflicts, not new identities. This slice does not implement deduplication, durable claims, ownership or orders.

Current WorkflowRunner.executeMessage creates a randomUUID run ID after legacy envelope parsing. MarketDataSubscriber uses the existing event envelope and Redis transport. Keep both unchanged. **Do not replace randomUUID in the current runner**, change the active wire format, Redis key/group naming, registration, XADD/XACK, reclaim, order IDs, history sync, portfolio calculations, broker adapters, backtest or scheduled/manual/editor behavior. Do not generate a new generation on each reconnect or market event. A1 only validates/models generation and provides pure helpers; trusted generation allocation/persistence and actual routing belong to A2/A3. No new dependencies, paid infrastructure, schema, runtime flag, SQL/Redis calls or protected activation. No minimum 0V gate needed for pure A1; A2+ requires it.

## 2. Package layout and compatibility

Both packages compile independently (backend rootDir src, ES2022; market-stream-service rootDir src, ES2020; producer Docker context is its own directory). Do not import backend source from producer or assume monorepo parent files are present in its image. Prefer small mirrored dependency-free codec modules under each package's src/live/ (illustrative eventIdentity.ts), using Node crypto and Buffer only. Backend imports existing eventLedger types via type-only imports. Producer mirrors only necessary wire and identity types, not the whole ledger/OMS. Keep ordinary CorezaMarketEvent unchanged; add distinct protected envelope types in a separate module or type-only export. Pin same codec/version/domain/namespace and golden vectors in both independently runnable fixture sets; document mirror maintenance. No packaging/build refactor. Use ES2020-compatible syntax in shared logic.

## 3. Trusted provenance and validation

Use the merged v1 contracts: ActivationBinding (tenantId, workflowId, reportingActivationId, workflowVersionId, graphRevision), StreamProvenance (activation, streamKey, generation, consumerGroup), LiveSourceEnvelope {version:1, provenance, payload}, SourceBinding (provenance, authority epoch/database), DeliveryLocator (source, actual Redis entryId). Producer-provided provenance is an assertion, not authorization. Expected binding is supplied by a trusted caller in future integration. Validate every required field, canonical representation and exact equality against expected source; never construct trusted identity from unverified input. Compare actual read stream key/group and verified authority/DB with expected binding; do not accept these from payload. No requirement to connect Redis in helper.

For UUID-typed identifiers verify canonical lowercase hyphenated representation where existing schema/registration guarantees UUIDs; inspect actual field types first, do not silently coerce arbitrary IDs or lowercase opaque identifiers, keys or graph revisions. Validate nonempty bounded opaque strings, well-formed Unicode (no unpaired surrogates), exact key bytes, canonical generation ID (new protected generation UUID), safe integer DB and authority epoch. Redis entry ID is two canonical unsigned decimal uint64 components, no leading zeros except zero, no signs/whitespace, no wildcard or range markers, actual deliverable ID not 0-0. Compare numerically using BigInt or validated decimal length/lexical comparison, never JS Number. Do not interpret stream IDs as contiguous sequence.

Design decodeProtectedDelivery(expected, actualDeliveryContext, raw) as a pure discriminated result: valid with trusted locator, identity, validated payload, semantic digest and exact raw bytes/digest/length; invalid with bounded reason from InvalidDelivery; trusted context mismatch must fail closed (distinct from untrusted malformed payload). No fake run/history for quarantine, no writes, ACK or side effects. Preserve original raw bytes separately from semantic payload digest; future ledger retains them. Accept only explicit protected v1 envelope, not legacy shapes. Bound bytes/depth/nodes/field lengths before costly processing with documented configurable helper limits for fixtures; production sizing deferred. Reject malformed JSON, duplicate keys (including escaped-equivalent names), unsupported version, missing/extra envelope or provenance fields, mismatched binding and invalid payload shape. Do not log raw input or secrets. If trusted context invalid, do not issue a trusted quarantine locator. Do not extend legacy decoder behavior.

## 4. Identity codec

Pin an unambiguous versioned binary format in ADR/codec documentation: domain string and version, typed fields in specified order, explicit big-endian byte lengths for UTF-8 strings, explicit collection count for path, canonical unsigned decimal encodings for numeric ordinals. Proposed framing: each string is tag 0x01 + uint32-BE byte length + UTF-8 bytes; unsigned integer field tag 0x02 + length + canonical decimal ASCII; list tag 0x03 + uint32-BE count + framed elements. Domain itself framed; document exact sequence and limits. Reject ill-formed Unicode before UTF-8 encoding, avoid replacement-character collisions. Do not join with delimiters, trim, normalize Unicode or hash unspecified JSON property order. Keep version constants immutable after merge; incompatible changes need a new version.

Event ID v1: SHA-256 lowercase hex over domain "coreza.live.event", version 1 and exactly tenantId, workflowId, reportingActivationId, generation, streamKey, actual entryId in that order. Use branded EventId. Do NOT include graphRevision, workflowVersionId, payload digest, timing, owner, fence, retry count, consumer identity, current time or random UUID. Authority epoch/DB and group remain trusted delivery-locator guards; they are not event ID fields. Same identity across different authority/group binding must be rejected as conflict by future ledger, not considered a fresh event; generation must never be reused across recreation. A1 documents conflict semantics and provides pure comparison helper if useful, not a persistence check.

Run ID v1: RFC 9562 UUIDv5 using a fixed, explicitly documented Coreza namespace UUID (pin one constant in both packages, not generated at runtime) and UTF-8 name "coreza.live.run.v1/" + eventId. Use Node crypto SHA-1 for UUIDv5 only, with correct namespace byte parsing, version and variant bits; SHA-256 remains event/action/content digest. No new uuid dependency in backend. Return canonical lowercase UUID branded RunId. Pin independent golden expected UUID and hash vectors; don't generate expected values from the implementation under test.

Action ID v1: separate domain "coreza.live.action", version 1, eventId, nodeId, ordered deterministic invocationPath (nodeId, ordinal), effectSlot. Validate ordinals/slot as nonnegative safe integers with canonical encoding. Different intentional effects/loop invocations must differ; same logical action keeps identity even if account, operation or quantity changes. Do not use timestamps, async completion order or random identifiers as invocation path. Actual engine invocation path integration is B1, not this PR. Include pure action helper in backend; producer need not implement broker-specific helpers. Independent normalized intent fingerprint belongs to B1 (can define pure canonical fingerprint helper only if normalized request contract already available and reviewed; do not invent broker normalization). Changed intent fingerprint means reconciliation, not another action ID. Fill scope normalization/dedup remains B2.

## 5. Semantic payload digest

Define deterministic canonical JSON on validated JSON data (prefer documented RFC 8785/JCS-compatible rules using existing language primitives; specify supported subset and exact key sorting/number serialization). Stable key order using UTF-16 code-unit comparison, preserved array order, JSON string escaping, finite ECMAScript numbers, reject unsupported values, unsafe integer ambiguity where exact identifiers/quantities are required, invalid Unicode, cycles, sparse arrays/accessors/non-plain objects in object helper. Use strings for lossless large IDs/decimal values; do not silently round or change existing provider fields. Strict raw parsing must not silently collapse duplicate keys or precision-sensitive integer tokens; document allowed numeric semantics, reject unrepresentable exact IDs. Bound input and recursion. No new dependency without approval. SHA-256 over canonical UTF-8 bytes of semantic payload; exclude only the known top-level payload._timing instrumentation field, never recursively strip arbitrary fields named _timing. Keep event timestamp t, _seq, _orderingDomain, broker/order/fill metadata and all other semantic content. If transport timing is represented differently, pin v1 placement explicitly, do not change active legacy envelopes. Keep original raw payload separately for recovery. Timing-only differences yield same semantic digest; changed semantic fields conflict for same event identity. Never dedup distinct source deliveries by payload equality. Do not claim upstream exactly-once or gap-free coverage.

## 6. Implementation deliverables and sequence

| Step | Deliverable | Boundary |
|---|---|---|
| A1.1 | Review actual dev types, wire layout and independent builds; pin v1 format/domain/namespace | No runtime changes |
| A1.2 | Backend pure validators, entry ID comparator, event/run/action codecs, payload digest and protected decoder | No authority calls |
| A1.3 | Producer mirror of protected wire/identity codec and validation; compatibility vectors | No producer registration or XADD integration |
| A1.4 | Focused fixtures and documentation of exact encoding, trusted inputs, bounded validation and conflict cases | No broker/Redis/Supabase connections |
| A1.5 | Static review, independent build/typecheck and focused tests when authorized | No protected enablement; record actual evidence |

Illustrative API names: parseRedisEntryId, compareRedisEntryIds, deriveEventIdentity, deriveActionIdentity, digestSemanticPayload, decodeProtectedDelivery. Adapt to existing style. Keep pure helpers side-effect-free, no runtime module imports into WorkflowRunner/MarketDataSubscriber. Minimize exports and duplicate code, preserve branded types; do not use unchecked casts to brand unvalidated input.

## 7. Acceptance matrix

| Case | Expected |
|---|---|
| Same source and entry delivered to different consumers/restarts | Identical event ID and run UUID |
| Same entry ID in new activation/generation or different tenant/workflow/key | Different IDs |
| Delimiter-like characters, Unicode, multi-byte IDs | No framing ambiguity; malformed Unicode rejected |
| Redis IDs above JS safe integer, leading zeros, negative, overflow | Exact comparisons for valid IDs; invalid rejected |
| Reordered object keys, timing enabled/disabled | Same semantic digest; original bytes can differ |
| Changed event time, sequence, numeric quantity, nested _timing, array order | Changed semantic digest |
| Identical payload on distinct entries | Different event IDs |
| Graph/version change on same delivery | Same logical event ID, conflict guard rejects inconsistent binding |
| Wrong tenant/group/DB/epoch/key, copied old-generation envelope | No valid delivery; no permits or trusted identity from untrusted envelope |
| Missing payload, malformed JSON, duplicate escaped keys, unsupported v1 shape | Bounded failure reason; no raw secret output |
| Large input/depth/unsafe exact integer or non-finite value | Reject safely before expensive work |
| Same action with changed account/quantity or retry | Same logical ID; fingerprint conflict policy deferred B1 |
| Different effectSlot or invocation path | Distinct action IDs |
| Backend vs producer independent fixtures | Identical v1 bytes/hash/run UUID/digest for common vectors |
| Existing legacy flow/build | No behavior change or cross-package dependency |

Use focused pure Jest fixtures in both packages following actual test setup; independent known-answer hashes and UUIDv5 reference vectors, positive/negative and cross-package parity. Verify no runtime call sites changed via diff. Run package builds/typecheck and focused tests when authorized; if user requests no testing, explicitly record skipped and keep execution evidence pending. Tests are proposed here, not executed. No real-money or paper broker calls needed in A1.

## 8. Exit and next phase

A1 is ready for review when the versioned codec, canonical validation, mirrored producer contract and pure helpers match merged A0 invariants and acceptance cases; no runtime integration, no new DB/Redis calls. Do not equate deterministic identity with duplicate prevention or execution safety. Actual original-claim lookup, durable generation and conflict persistence, execution permits, owner fencing and recovery are A2/A3. A2 only starts after minimum 0V qualification (same authority/DB, disposable transport and restart recovery, storage evidence); current local provider success and Windows CI timeout are not a substitute. B1/B2 OMS and C1/C2 durable outcome/ACK/history still mandatory before protected rollout. Keep current runtime unchanged and protectedReady false. No tests, builds, broker requests or runtime changes performed by this documentation commit.
