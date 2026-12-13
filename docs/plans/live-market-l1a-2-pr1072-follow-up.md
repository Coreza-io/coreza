# L1A-2 — PR #1072 review fixes and remaining implementation

**Status:** proposed follow-up plan, 2026-12-13. **Target:** dev. Reviewed [PR #1072](https://github.com/Coreza-io/coreza/pull/1072) at 6054069a98dcf4c3bd3b0334faa6037a1d823083 (open, not merged when this plan was written). Parent: [L1A-2 plan](live-market-l1a-2-atomic-event-ownership-and-admission.md). Contracts: [L1A-0 ADR](live-market-l1a-storage-decision.md), [eventLedger.ts](../../coreza-backend/src/live/eventLedger.ts), [L1A-1 identity plan](live-market-l1a-1-deterministic-event-identity.md). Qualification: [L1A-0V V1.3](live-market-l1a-0v-redis-modernization-and-durability-validation.md#v13-minimum-readiness-gate-complete-before-advancing-beyond-contractidentity-work), [Redis runbook](../redis.md). Re-fetch current dev and PR head before work. PR #1069 is not a merge dependency.

## 1. Status and delivery strategy

#1072 implements only the pure preparation portion of A2.1: stable activation root, initial bootstrap record, bounded inline checkpoint validation, source binding comparison, and event input/index preparation. It contains no Redis authority writes, leases, fencing implementation, durability barrier, atomic admission or tests for these new codecs. Static review found no critical blocker in its intended limited scope. Do not call full L1A-2 complete.

Split delivery into:
- **R1:** update existing #1072 (if still open) with focused pure-codec hardening and fixtures. If already merged, use a small new fix PR against dev. Do not add Redis runtime integration here.
- **Q1:** complete minimum Redis qualification on an approved disposable environment; address existing harness/audit limitations where necessary in a separate focused PR. This can proceed independently of R1.
- **R2:** once R1 is merged and Q1 is verified, implement actual inactive A2 authority in one or more focused PRs against dev: A2.2 ownership, A2.3 durable writer, A2.4 atomic admission, A2.5 verification. Preserve original parent plan invariants and fault matrix. Do not advance to A3 solely on merge of the preparation slice.

## 2. R1 — Pure preparation review fixes

### R1.1 (P2): Add focused codec fixtures

Review findings apply to coreza-backend/src/live/redis/activationBootstrap.ts and inlineRecords.ts. Add pure Jest tests following existing backend test conventions; no Redis, broker or Supabase connection. Preserve existing A1 fixtures. Run focused tests/build/typecheck when authorized and report actual results; if execution is skipped, explicitly record unverified. The earlier 31 backend + 27 producer tests cover A1, not A2.1.

Required acceptance:
- Stable root with identical tenant/workflow/reporting activation, despite changed owner (where applicable), graph, group, generation or authority. Distinct tenant/workflow/activation produces distinct key. Invalid/noncanonical UUID rejected.
- Canonical initial record round-trip: revision 1, ready, no owner/block/unresolved delivery, null progress, caller-supplied exact checkpoint. Reject absent/empty evidence reference, source/evidence mismatch, altered initial lifecycle/revision/ownership/progress, malformed UTF-8/BOM, noncanonical serialized representation, duplicate keys and trailing data. Verify bounded encoded size, including JSON escape overhead. Never treat a failed decode as verified absence.
- Checkpoint accepts valid bounded inline artifact only. Reject wrong version/kind, reference, corrupt digest, wrong decoded length, noncanonical base64, invalid revision/entry ID, empty/oversized artifact and non-null initial applied watermark. Include boundary cases at 1 MiB. Verify original input objects/bytes cannot mutate returned evidence via aliasing.
- Event preparation uses the actual delivery ID and trusted binding, retains exact original bytes, length and raw digest plus semantic digest, correct deterministic event/run ID and scoped claim/index fields. Timing-only change does not change semantic identity; changed semantic content changes digest but not Event ID. Invalid trusted context has no trusted locator. Malformed untrusted input remains classified without fabricated event identity.
- New source-binding exports and UUID exports preserve A1 behavior and producer parity.

### R1.2 (P2): Persisted event input readback contract and decoder

Currently prepareEventInput only creates the record. Implement a matching pure bounded readback helper (name illustrative: readInlineEventInput) in inlineRecords.ts or a narrowly scoped adjacent module. No Redis reads here. Validate complete stored EventInput against independently supplied expected source, expected delivery entry ID and field/index identity; never derive trusted context solely from stored bytes. Use exact schema, artifact version live-envelope/v1, canonical base64, decoded byte length and SHA-256. Reuse the protected decoder on retained bytes and compare recomputed event/run ID, raw digest and semantic digest, source and entry. Reconstruct canonical record or otherwise verify every field. Reject corrupted/missing/oversized/mismatched record and unsupported version; no silent overwrite, guessed identity, permit or ACK. Bound bytes before decoding and avoid redundant hashes when reusing validated results.

Pin a persisted representation before Redis implementation. If serializing record JSON, enforce canonical encoding and bounded exact byte input; ensure future Lua writes and TypeScript reads agree (do not rely on cjson object ordering or number conversion for identifiers). Keep bootstrap-only decoder distinct from mutable activation-state decoder, which belongs to R2. Exact-byte canonicalization is not proof of authorization. Later authority must distinguish record absent vs invalid/corrupt/unavailable, cross-check claim/event index and persist recovery block as appropriate. A2.2/A2.4 add full claim, predecessor, owner and state validation; this fix covers input only, not fictitious committed/outcome records.

Fixtures: valid round trip, changed tenant/epoch/DB/group/generation/graph/entry, wrong Event ID or Run ID, corrupted raw bytes/length/base64/digests/version, semantic mismatch with correct raw digest, inconsistent index names, canonical representation violations, copied record under another activation, and timing-only variants of valid original bytes. No valid readback yields execution permission.

### R1.3 (P3): Bound generic identity encoder

The exported recursive encodeIdentity in both eventIdentity.ts files currently relies on bounded callers. Either narrow visibility to supported bounded codecs or add explicit max recursion, element count, total encoded bytes, type/array checks and cycle rejection (or bounded iterative traversal). Preserve exact bytes for all valid v1 event/run/action known-answer vectors; do not change domains, namespace or field order. Keep mirrored implementation and shared test vectors aligned. Include excessive nesting/count/bytes, malformed arrays, cyclic structures and allowed max invocation path (64 steps). No new dependency or changes to active runtime. Document limits. No arbitrary untrusted object traversal.

R1 exit: all three items reviewed, code fixtures present, focused validation results recorded, both package mirrors consistent, no new runtime connection or activation. A2.1 complete for pure bootstrap/input codecs only. No artificial claim of durable state.

## 3. Q1 — Minimum V1.3 gate (before R2 Redis integration)

Already reported by operator: A1 focused suites 58/58 passed; both managed WSL2 Redis 8.0.5 read-only audits matched primary and DB 0, ACL sample verified, candidate true, AOF always, noeviction, WAITAOF available, no replicas/Sentinel. Pinned false reflects different version. protectedReady false is correct. No new test performed for this plan.

Outstanding evidence:
1. Isolated shared transport write/read/group/reclaim/ACK probe with both services' probe connections, using an approved disposable endpoint and separate environment, no modifications to active service .env files or active market stream. Verify real runtime routing separately at future integration. Respect probe restrictions; do not bypass port safeguards.
2. Disposable abrupt restart on intact private storage, exact synthetic fence/intent/checkpoint/history and stream pending evidence retained after confirmed local fsync. Add explicit ambiguous response/failed barrier cases. Existing redis-recovery-smoke.cjs requires pinned 7.4.12 and starts child with empty env; if testing compatible 8.0.5/managed WSL binary, either use verified supported disposable executable or narrowly improve harness to check supported version, exact executable/PID/directory and approved dependency path, not inherit arbitrary environment. Keep no TCP port/private socket, only harness child kill, preserve evidence on failure. Never kill current Redis, WSL distro or unrelated process.
3. Audit/independent readback of aof-load-truncated=no (not currently emitted), verified writable persistent storage and disk/capacity evidence, noeviction, healthy AOF, same-connection WAITAOF, qualified standalone topology, secure ACL. Audit capability is not proof of actual successful durability.
4. Startup/reinstall and existing config preservation evidence; version rejection and occupied-port safety, unresolved Windows process identity timeout for native provider if claiming that support. Qualify only supported target environment; document unsupported/unknown cases without silently widening support. No migration or reinstall unless separately requested.
5. Capture matched existing Binance testnet baseline before comparing integrated performance. This is a separate performance activity, not a substitute for V1.3.

Record sanitized exact evidence, executable/version, environment, command, observed results and remaining scope. No credentials. Until minimum gate passes, only R1/pure design may proceed; R2 actual Redis integration remains blocked. No production protected enablement even after gate passes.

## 4. R2 — Remaining L1A-2 implementation after qualification

### R2.1 / A2.2 — Actual ownership and recovery authority

Use the stable root from #1072. Pin hash field schema for immutable bootstrap evidence, mutable activation record, claim/index and quota counters. Provide a bounded full activation state/claim decoder; retain initial checkpoint identity and original immutable evidence. Do not reuse bootstrap-only decoder for running/held state. Verify new-scope authorization independently, atomic creation only with trusted never-used registration and verified epoch/DB/continuity. Absence under uncertainty cannot create a new owner or reset fence. Reject changed binding on same root. Use Redis TIME inside checked atomic transitions and unique runner owner IDs.

Implement typed subset of LiveEventAuthority: readActivation, readDelivery, acquire, renew, beginDrain, release, markRecoveryRequired; use bounded decimal fences/revisions without JS or Lua number conversion. Acquire compares expected state, increments retained fence, blocks if unresolved work; renew current nonexpired owner only; drain stops admission; release retains fence and all obligations. No key TTL for safety records. Preserve blocks across restart/takeover; no generic reset/resolve bypass. Conditional revision checks, process-local serialization and explicit contention policy; never blindly retry uncertain result. Return bounded status, expose recovery independent of debug logs. All checks before final mutation; Lua scripts do not roll back on error. No unbounded scans; capacity/reserved recovery headroom. Do not fake full interface for deferred methods.

### R2.2 / A2.3 — Durable writer and reaffirmation

Dedicated qualified writer on explicit market route; no reconnect, offline queue, auto-resend, retry after unknown reply, or pool swap during mutation plus WAITAOF. Validate connection/primary/DB/epoch continuity; separate blocking reader. On confirmed script mutation, WAITAOF 1 0 bounded timeout on same connection, require local fsync count 1 and unchanged verified authority. Map known precondition rejection vs confirmed applied/recovery_required vs uncertain. Lost response/barrier => local pause and reconcile, not success. EVALSHA fallback only on known NOSCRIPT. Ensure permit cannot be used if lease expires or fence changes before use. Conditional non-no-op reaffirmation for exact activation version/record under current fence and verified continuity; grants no permit, never clears blocks. Order/outcome/ACK reaffirmation deferred B/C. Integrate durability wrapper with ownership mutations before any successful public authority response.

### R2.3 / A2.4 — Conservative atomic event claim

Reuse validated A1/R1 data. Only approved isolated single-inflight harness scope: verified registration, actual stream/group/cursor/PEL, exact stream bytes and authorized reader, no earlier unread/pending/unknown gap. Require current active owner/fence/revision, no recovery block, exact verified predecessor and capacity. Lookup claim and event index before fresh predecessor check. Compare original trusted binding and semantic digest; conflict => durable recovery block; timing-only redelivery retains exact original record. Missing/corrupt index, source or artifact => fail closed. Persist executing claim, immutable predecessor and original input, indexes, admitted watermark and oldest unresolved atomically; applied watermark unchanged. Use bounded final mutation and no fallible trailing writes. Return process-local one-use permit only on fresh confirmed transition and valid authority, never from replay/readback. One unresolved claim blocks later work. No fake outcomes, XACK, strategy execution, broker effect or cleanup. Full ordered pending/reclaim and producer coordination A3; OMS B; outcome/ACK/history C.

### R2.4 / A2.5 — Verification and review

Use actual intended scripts with disposable Redis, independent expected-state evidence and fault injection. Required cases: competing acquire and claim; stale owner/takeover/renew/release/drain; exact large fences/revisions; restart retains block and claim; corrupted records/index; changed binding/input; earlier pending/unknown cursor; stale predecessor; missing newness evidence; capacity exhaustion and wrong type; lost mutation response, insufficient WAITAOF, disconnect between write/barrier, lease expiry and stale permit; exact reaffirmation without re-execution; tenant isolation; legacy paths unchanged. Measure script and durability barrier p50/p95/p99, network round trips, payload size, quota and lease/recovery overhead; no synchronous SQL. One atomic fresh admission plus durability confirmation remains target, not a measured guarantee. Report actual focused test/build results and evidence, or explicit pending status if not run. No production endpoint/broker access.

## 5. Delivery checklist

| Slice | Where | Completion condition |
|---|---|---|
| R1 | Existing #1072 if open, otherwise focused fix PR | Pure codec tests, readback validation, bounded encoder |
| Q1 | Separate qualification/evidence work | V1.3 minimum gate verified on approved disposable target |
| R2.1 + R2.2 | New implementation PR(s) after Q1 | Fenced durable owner/recovery authority, no unsafe stubs |
| R2.3 | New PR or same focused authority PR if cohesive | Atomic fresh claim and one-use permit, inactive |
| R2.4 | Isolated verification in implementation PR(s) | Actual fault and performance evidence, static review |
| A2 exit | Review and merge approved work | Parent invariants met; no protected activation |
| A3 | Subsequent plan | Coordinated registration, ordered recovery, gaps/quarantine/retention |

No changes to existing WorkflowRunner/MarketDataSubscriber call sites, legacy run IDs, Redis streams, ACK/history paths, portfolio, broker, manual/editor/scheduled/backtest execution, schema, dependencies or infrastructure from this plan. No automatic replay or live cutover. Keep protectedReady false until integrated L1A/B/C acceptance and explicit operator approval. This commit is documentation only; no implementation, merge, test or qualification performed.
