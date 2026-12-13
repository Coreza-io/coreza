# L1A-2 — Atomic event ownership, fencing and durable admission

**Status:** proposed, documentation only (2026-12-13). **Target:** new focused implementation PR against dev. **Dependencies:** merged [#1070](https://github.com/Coreza-io/coreza/pull/1070) (L1A-0), merged [#1071](https://github.com/Coreza-io/coreza/pull/1071) (L1A-1). No dependency on merging #1069. Read [eventLedger.ts](../../coreza-backend/src/live/eventLedger.ts), [L1A-0 ADR](live-market-l1a-storage-decision.md), [L1A-1](live-market-l1a-1-deterministic-event-identity.md), [0V](live-market-l1a-0v-redis-modernization-and-durability-validation.md) and [Redis runbook](../redis.md). Re-fetch dev and pin its SHA before implementation. This plan does not authorize protected rollout.

## 1. Evidence and sequencing

Operator-reported local validation (not independently rerun):
- Backend L1A-1 focused suite: 31/31 passed; market-stream suite: 27/27 passed. Both passed known-answer identity and validation fixtures. Not full builds, financial parity or end-to-end protected execution.
- After normal managed WSL2 startup, both read-only audits: Redis 8.0.5, same primary run ID and selected DB 0, standalone master, no replicas/Sentinel, authenticated, ACL sample verified, XADD/XREADGROUP/XAUTOCLAIM/XACK/EVAL/MULTI/EXEC/WAITAOF present, AOF enabled/always, rewrite fsync not skipped, healthy write/rewrite, noeviction, candidate true; pinned false (different version), protectedReady false. Do not commit credentials or private endpoints.
- Outstanding: isolated shared transport challenge, disposable abrupt process restart and ambiguous-confirmation evidence, writable persistent volume/disk capacity, aof-load-truncated readback, setup/reinstall compatibility evidence (including Windows process-check timeout), and matched live baseline. Candidate audit alone does not prove persistence/continuity or runtime routing.
- Existing recovery harness requires exact 7.4.12 and launches with empty environment; managed WSL private dependencies may require a verified library path. Resolve or qualify separately on a disposable supported executable before integration. Never alter/kill the existing user's Redis, switch its port, install another provider, or run write probes on the active stream. Record failures/unknowns; do not waive minimum V1.3 gate. Baseline and full integrated acceptance remain separate.

Proceed with planning now as requested; do not require all end-to-end L1 tests before this slice. Before actual provisional Redis integration beyond pure contracts/identity, complete minimum 0V gate in the approved target/test environment. If evidence is missing, prepare design/pure helpers only, or keep implementation blocked pending qualification; no protected runner wiring or activation. No claim of gate completion from this document.

## 2. Goal and boundaries

Implement the first real Redis authority component for registered activations, ownership, monotonic fence, durable recovery blocks and one fresh event claim. A stale owner cannot mutate protected records; an interrupted or uncertain claim cannot generate another execution permit. Retain original input and predecessor checkpoint. No automatic replay. Use existing market_stream explicit Redis route, not fallback queue/cache or a new database service. Redis is provisional authority, Supabase remains asynchronous reporting/history. Broker is truth for executions, PortfolioManager for allocation.

Deliver a callable but inactive authority module and isolated harness using actual production-intended scripts. Do not replace the active WorkflowRunner randomUUID, createRunInRedis, stream envelope, reader, producer XADD, ACK, legacy restart/stop behavior or run sync. No live registration cutover, broker calls, real orders, new flags for enabling trading, schema, new dependencies, changes to existing financial calculations or backtest/manual/editor/scheduled behavior. No general recovery engine or duplicate OMS prototype.

A2 implements a deliberately conservative single-inflight admission subset; A3 expands registration coordination, ordered read/reclaim/gap/quarantine/retention and approved recovery workflow. C1/C2 implement outcome, ACK and history publication, B1/B2 order intent/reservation/fill reconciliation. An A2 harness may create a synthetic valid initial checkpoint and event, claim once and block on further claims; it must never fabricate outcome or ACK to advance progress. Do not ship unsafe stub implementations of remaining LiveEventAuthority methods. Use a typed Pick/subinterface for implemented methods and explicit unsupported future capabilities; no type assertions pretending full authority.

## 3. Design A2.1 — Redis authority and registration anchor

Suggested backend src/live/redis/ modules for key codec, record codec, bounded transition scripts, connection/durability wrapper and ownership/admission authority; adapt to current repo structure. Reuse L1A-1 eventIdentity/protectedDelivery and A0 contracts; avoid duplicate serialization code. No source import across separately built packages.

- Specify versioned keys/records and canonical encoding. Root activation anchor keyed by trusted tenant/workflow/reporting activation (not mutable owner, graph, group, epoch or generation); record binds workflow version, graph revision, stream key, generation, group, authority epoch and DB. Changing any binding cannot create a second claim namespace for an existing activation. New activation/generation creation requires trusted never-used registration evidence, no arbitrary creation from payload, no recreation of missing fence/state on restart. Keep generation uniqueness and event identity conflict checks across authority/group changes; use stable root binding plus scoped delivery/event index, not separate namespaces that permit same event ID to be executed twice. Global continuity/newness evidence is a prerequisite supplied by trusted control plane; not proven by Redis runId or absent key. A2 isolated bootstrap only with trusted explicit new-scope proof; production producer registration lifecycle in A3. Verify initial checkpoint bytes/digest/version and progress; cannot establish from missing RAM. No implicit default checkpoint.
- Use one qualified standalone primary, database and verified epoch; check explicit route on connection/reconnect, no automatic reconnect/retry/resend on protected writer. Storage epoch is durable and distinct from process run ID; after restart verify continuity independently, and never auto-resume merely because epoch marker matches. Unsupported topology, uncertain continuity or missing evidence fails closed.
- Persist activation lifecycle, retained fence, lease owner/expiry, revision, checkpoint and progress, oldest unresolved, recovery block/evidence and event claim/index. No expiry/eviction/deletion of safety state; lease expiry is a field, not key TTL. Do not remove on stop/release. Keep references immutable and scoped. Initial A2 can inline bounded artifact bytes/base64; reject unverified external refs rather than introduce cross-store transaction. Validate exact decoded length/digest, canonical bytes, identity and predecessor, copy input before mutation. Do not trust caller-supplied digest without verification. Pin artifact/version mapping and scope.
- Choose bounded record representation allowing atomic mutation and no unhandled partial script writes. Prefer single final HSET of bounded changed fields in one stable activation hash (state/claim/index/counters) if suitable; avoid serializing all historical claims every event. If multiple keys required, document failure behavior and recoverable protocol before implementing. No KEYS, unbounded scans, full-history fetch, per-event global locks, or implicit key TTL. Retain root and fences through rollback. Enforce per-record/count/byte quotas before admission and reserve headroom for recovery writes; document conservative provisional limits and measure later. No trimming or garbage collection in A2; A3 owns safe source retention, C2 cleanup. Account for OOM and disk errors; no permit on uncertain mutation.

## 4. A2.2 — Atomic ownership and revision rules

Use checked Lua transitions (or justified equivalent) with Redis TIME inside transition. Lua atomic visibility is not rollback: preflight argument bounds, record/key type, schema, expected versions, every read and all conditions before first mutation; avoid fallible commands after mutation. If partial failure possible, treat as uncertain, retain evidence and block. Scripts return bounded structured codes; wrapper maps to contracts. No unsafe Lua tonumber for fence, revision or stream ID; canonical arbitrary-precision decimal increment/compare (bounded length, exhaustion fail closed), never wrap/reset. Lease time can use safe millisecond arithmetic with explicit bounds. Owner ID unique per runner instance; lease TTL/renew interval configurable within safe tested bounds. No wall-clock timestamp as fence. Redis clock discontinuity/uncertain expiry requires conservative pause; fencing always enforced.

| Transition | Required checks and state |
|---|---|
| readActivation/readDelivery | Verified binding and exact data; absent only under verified continuity; errors/missing expected records uncertain |
| acquire | Compare observed revision and ownership, prove newness for initial scope, eligible release/expiry, advance fence, retain all records; takeover of unresolved work persists recovery block, never grants execution |
| renew | Current matching owner/fence, expected revision, unexpired eligible lease; no resurrection, no new fence |
| beginDrain | Current valid owner/revision, prohibit new admission; retain claim/effects |
| release | Current owner/fence/revision, drain/settlement policy, retain last fence and unresolved evidence; never clear a block |
| markRecoveryRequired | Current valid owner/revision, persist exact bounded block; preserve earlier unresolved obligations; unavailable authority => local stop and uncertainty |

Resolve revision contention explicitly: serialize writer transitions per activation in the process, return current revision with successful mutations, renew outside per-event hot path when appropriate. Revision conflict never grants permission; read and compare current exact state to classify, retry only known non-mutating rejection with current preconditions. Never blindly retry an uncertain transition. Expired owner cannot renew or resolve; takeover for reconciliation permitted only after continuity and eligibility. Lease expiry between write and fsync/return cannot result in usable stale permit: recheck validity using verified authority and conservative time bound; eventual consumer checks live owner/fence immediately before protected effect (B1) and commit (C1). Fencing cannot cancel already authorized HTTP requests; no broker dispatch in A2.

## 5. A2.3 — Same-connection durable transition wrapper

Dedicated bounded writer with serialized command/confirmation pair, no offline queue, auto-resend, transparent reconnect, pooled connection swap or retries after unknown reply. Read/blocking connections separate. EVALSHA only with safe explicit NOSCRIPT fallback (known not executed); no fallback after timeout/disconnect/ambiguous errors. Capture connection generation and verified authority; mutation reply followed by WAITAOF 1 0 bounded timeout on exact same connection; require local count 1 and unchanged authority/connection. AOF always, no skipped rewrite fsync, no truncated loading, noeviction and persistent storage are qualification constraints. Distinguish confirmed rejection/no mutation, confirmed applied/recovery_required and uncertain. No success on mere Redis reply. Do not issue permit on lost result, failed/insufficient barrier or lease lost during barrier. Fail closed locally even when unable to persist recovery block; reconcile before any new admission. Keep timeouts bounded and instrument separately. Do not pipeline a permit ahead of durability.

For recovered activation evidence, implement conditional non-no-op reaffirmation of exact activation revision/record under verified continuity and current owner, using same barrier. No permit from readback or reaffirmation. Reaffirmation cannot reset fence, clear block or advance state. Other recovery targets (outcomes, ACK receipts, order intents) deferred to C/B; expose only supported subset. No generic clearRecovery or operator bypass: actual approved evidence-based resolveRecovery workflow A3/B/C; A2 may preserve blocks indefinitely, never silently unblock.

## 6. A2.4 — Atomic claim/admission

Future caller must use validated trusted delivery (A1), actual binary-safe Redis field, provider/event-kind validation and exact checkpoint. Do not consider generic data-object shape to be financial event validation. Resolve normalized exact IDs/decimals and event schema at protected provider integration, not by changing legacy market parser. A1 generic encoder bounds recommendation should be tracked/hardened before exposing to untrusted input.

Admission takes owner fence, expected activation revision, exact EventInput and expected predecessor. Verify in same transition:
1. Root record, trusted registration/epoch/DB/group, active unexpired current owner, lifecycle running, no active recovery block, known initial checkpoint and capacity.
2. Locate original record/index by stable delivery identity before checking a new predecessor. Verify source, graph/version, event/run ID, semantic digest and original immutable input. Same delivery with timing-only differences uses retained original evidence; conflicting graph/digest/source => durable block, never overwrite. Validate artifacts at boundary; inside transition compare exact validated bytes/versions, not only untrusted metadata.
3. For fresh claim, verify actual stream entry exists, exact stream bytes match input and is pending in expected group for authorized reader (pin mapping of runner/consumer IDs); reject stale/missing group or entry, unexpected generation or ordering. Enforce no older unresolved or pending entry; for A2 harness only one eligible entry and provably controlled registration/cursor (no unverified earlier unread/gap). Check bounded XPENDING/XRANGE/XINFO evidence as necessary under same atomic authority and reject if cannot establish ordering. A3 owns continuous cursor/PEL/reclaim, producer fence and full ordering proof. Do not infer continuity from entry-ID arithmetic or caller-supplied booleans; no admission on unknown order.
4. Verify exact expected predecessor against authority checkpoint and applied watermark; only advance admitted progress on valid fresh claim, leave applied progress unchanged. Atomically persist executing claim, original predecessor, event/delivery identity index, oldest unresolved, admitted watermark and new activation revision, with bounded quota accounting.
5. Issue single-use process-local permit only after fresh mutation response plus verified durability and current authority. Never reconstruct from persisted claim or reissue after lost response. Keep permit opaque, tied to original claim/owner/fence; future consumption/commit must validate it, not merely TS branding. No broker or strategy execution call in A2. Test local one-use semantics without invoking engine.

| Existing record / condition | Result |
|---|---|
| No record, eligible and verified | Fresh confirmed execution permit |
| Executing original claim (even same owner) | No new permit; interrupted/uncertain => recovery block, never replay |
| Committed exact original record (future C1 fixture) | ACK-only evidence, not authorization or XACK; if unsupported schema, fail closed |
| Quarantined (future A3 fixture) | Evidence only, no strategy run; ACK processing deferred |
| Conflicting provenance/content or missing checkpoint | Recovery-required if durably recorded, otherwise uncertain |
| Stale fence/revision or drain | Rejected, no execution |
| Connection failure or unknown script result | Uncertain, local stop |

No fake commit/outcome/ACK, no forward progress on invalid deliveries. Without C1, one fresh claim remains unresolved; A2 is not an independently functioning trading path. Do not wire active WorkflowRunner/MarketDataSubscriber or use a second execution engine. Provide inactive module interfaces for future wiring and document where manager/runner will consume them.

## 7. Implementation sequence

| Step | Deliverable |
|---|---|
| A2.0 | Capture minimum 0V evidence or blockers; review current dev, actual registration, existing Redis connection code and A1 helper limits |
| A2.1 | Versioned record/key codecs, explicit bootstrap/newness contract, bounded artifact and state validation |
| A2.2 | Atomic ownership/read/drain/release/recovery block scripts and lossless fences/revisions |
| A2.3 | Dedicated writer, same-connection durability confirmation, uncertainty mapping and activation reaffirmation |
| A2.4 | Conservative atomic fresh claim, one-use permit and conflict/order guards |
| A2.5 | Focused disposable integration fixtures, timing instrumentation, docs and static review |
| A2.6 | Merge after review and required verification; no protected enablement; proceed A3 |

Prefer small files and existing logging/metrics conventions; no noisy per-event logs or raw payload/credentials. Expose recovery reason even with LOG_LEVEL=silent via status/evidence, not debug log dependency. No new dependencies. Record any scope decisions/deferred methods.

## 8. Acceptance and fault matrix

Run focused unit/known-answer tests and real Redis disposable integration only on harness-owned isolated process/volume. Never target active Coreza Redis or broker. No fake Redis-only concurrency claims. If tests skipped by explicit user direction, report unverified and keep runtime gate closed. Require actual backend/producer builds before integrated rollout; baseline and full V2 tests deferred.

| Test | Expected |
|---|---|
| Concurrent acquire by two processes | Exactly one owner; monotonic fence, compare-and-set |
| Owner expiry, takeover, old runner resumes | Old fence rejected for all protected mutations; new owner cannot replay unresolved claim |
| Release/reacquire, backend/Redis restart | Retained fence, revision and evidence never reset |
| Existing expected record missing / wrong epoch, DB, group or version | Fail closed; never initialize as new |
| Fence/revision above JS safe integer, exhaustion | Exact increment/compare; no wrap |
| Fresh claim with correct predecessor | One durable executing record and one permit; applied watermark unchanged |
| Same entry concurrent/duplicate, same or different owner | At most one fresh permit; no replay |
| Timing-only change / changed semantic digest or graph | Original retained / conflict block respectively |
| Missing pending source, earlier pending, unknown cursor or mismatched exact input | No fresh claim; recovery required or uncertain |
| Invalid artifact, wrong length/digest, stale predecessor | No claim/permit; original checkpoint retained |
| Lease renewal/drain races with admission | Valid revision/fence required; no new claim after drain |
| Crash/lost reply before/after claim write and before/after fsync | No permit from unknown reply/readback; exact durable evidence survives intact-storage recovery |
| WAITAOF timeout, insufficient result, disconnect/reconnect | No permit; local pause and explicit uncertainty |
| Wrong type/corrupt record, script failure, capacity pressure | No unsafe partial success; bounded recovery reserve retained |
| Confirmed recovery block across stop/restart/takeover | Persists; no generic reset; reaffirmation yields no permit |
| Other workflow/tenant same entry ID | Independent records; no cross-scope mutation |
| Old legacy path | Unchanged source, engine, accounting, history and ACK call sites |

Use independent expected-state manifest, exact record/byte digest and fence checks, controlled concurrency and injected faults. Keep logs sanitized. Distinguish test harness observations from formal durability guarantees. Benchmark actual A2 script and confirmation separately: p50/p95/p99, round trips, payload/record sizes, lease/recovery cost, throughput under isolated same/different activations. No invented latency numbers. Normal fresh admission aims at one atomic transition plus same-connection confirmation; any extra necessary checks measured and justified. No synchronous SQL per event. Full parent p95 targets (compute 10 ms, processing 20 ms, external waits separately) validated later on actual integrated path, not guaranteed by this slice.

## 9. Exit conditions and next steps

A2 completes when actual reviewed authority subset and durable admission pass isolated qualification/fault tests, with no new active runtime wiring, no unsafe stubs and no weakened contract. Outstanding 0V checks remain blockers as applicable. Preserve protectedReady false. A3 adds ordered pending/reclaim and producer registration/retention/gap handling; B1/B2 durable broker effects and accounting; C1/C2 outcome/ACK/history. Only integrated validation plus explicit operator approval can enable protected live/paper workflows. Standalone Redis recovery assumes intact verified storage; no claim of host-loss, rollback, failover or universal exactly-once broker safety.

This documentation commit does not run tests, change runtime, waive the readiness gate, or approve any live cutover.

## Pure preparation on dev

The L1A-0 and L1A-1 prerequisites are merged. The reported WSL2 candidate audits leave V1.3 open. Verified isolated transport, abrupt restart and uncertain-confirmation evidence, persistent-volume and capacity evidence, and startup compatibility are still outstanding. Work at this stage is limited to A2.1 preparation. The Redis writer, recovery transitions, admission scripts and harness depend on qualification. The current live route can reconnect, so the future authority writer needs its own uninterrupted connection for the durability barrier. [V1.3 minimum readiness](live-market-l1a-0v-redis-modernization-and-durability-validation.md#v13-minimum-readiness-gate-complete-before-advancing-beyond-contractidentity-work) · [Redis runbook](../redis.md)

- The v1 root key is `coreza:live:v1:activation:<tenantId>:<workflowId>:<reportingActivationId>`. The three canonical UUIDs suffice for lookup before the reader has a full source binding. The bootstrap record binds the complete source, including graph version and revision, stream key, group, generation, authority epoch and DB. It names a new-scope evidence reference that the future authority must verify independently before creation. The reader takes the original bytes, rejects malformed UTF-8 and noncanonical records, and compares the source, evidence reference and initial checkpoint against independently supplied registration evidence. A failed decode is a recovery condition for an expected record. [Bootstrap codec](../../coreza-backend/src/live/redis/activationBootstrap.ts)
- Bootstrap revision `1` starts ready with no owner, no unresolved delivery and empty progress. Preparation and readback require an independently approved checkpoint binding covering both revisions, the null applied watermark, and the artifact version, byte length and SHA-256 digest. The `live-checkpoint/v1` inline artifact accepts 1 byte through 1 MiB. It checks canonical base64, decoded length, SHA-256 and the checkpoint position. The bootstrap record allows up to another 64 KiB for metadata beyond the maximum base64 size. These bounds are provisional and do not qualify storage capacity. Checkpoint recovery will still need to verify the state against the engine's snapshot contract. [Inline record codec](../../coreza-backend/src/live/redis/inlineRecords.ts)
- Event preparation reuses the L1A-1 decoder and its byte limit. It packages the exact validated field bytes, length and digest as `live-envelope/v1` and keeps the semantic digest separately. Store the input as canonical UTF-8 JSON with the fields `delivery`, `identity`, `payloadDigest` and `input`, in that order. Keep those bytes intact when embedding the input in a future claim. The bounded reader rebuilds the record from the retained envelope and independently supplied source, delivery ID and `claim:<entryId>` / `event:<eventId>` fields. A byte mismatch rejects the record. The future authority must distinguish missing records from invalid records and cross-check both fields within the root. Admission still requires authoritative pending-entry evidence, predecessor checks and provider-specific validation. [Inline record codec](../../coreza-backend/src/live/redis/inlineRecords.ts)
- The shared v1 identity encoder accepts dense arrays with at most 64 elements per list, two nested framed-list levels, 256 frames, and 80 KiB of encoded bytes. The depth limit rejects cycles and allows the full 64-step action path. The existing framing and known-answer vectors apply to both packages. [L1A-1 protected delivery](live-market-l1a-1-deterministic-event-identity.md)

The focused fixtures cover bootstrap object identity, checkpoint substitution, event record readback and shared encoder bounds.

### Ownership-state codec

The v1 mutable record is canonical UTF-8 JSON with `version`, `bootstrapEvidenceRef`, and `state`. The reader matches the reference, source and exact checkpoint against the independently decoded, immutable bootstrap. A module-private WeakSet identifies the exact objects returned by successful bootstrap decodes. Its byte ceiling is the base64 capacity for a 1 MiB checkpoint plus 128 KiB of metadata. Ownership-only records retain the bootstrap checkpoint and null progress. A recovery block may retain a delivery locator under the same source. A separate unresolved claim requires the A2.4 reader. The codec checks record bytes and scope before returning snapshot evidence. [Ownership-state codec](../../coreza-backend/src/live/redis/activationState.ts)

The ready record has revision `1` and no owner. Running requires an active held lease, draining requires a draining held lease, stopped retains its released fence, and recovery-required retains a held lease and a recorded block. Held and released fences are strictly below the snapshot revision. Draining and stopped require a revision beyond the earliest possible grant for that fence. Both counters are positive decimals of at most 32 digits, with exact increment and rejection on exhaustion. Lease and block timestamps are positive safe integers in authority milliseconds. The future Redis authority checks expiry, monotonic transitions and eligibility to use a lease.

Redis transitions and the dedicated durable writer still require the outstanding V1.3 evidence and verified prerequisite merge. Lease duration policy, mutation and reaffirmation fields, and recovery capacity are part of that implementation. [Ownership and durable writer plan](live-market-l1a-2-ownership-fencing-and-durable-writer.md)
