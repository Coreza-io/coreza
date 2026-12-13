# L1A-2 — PR #1075 qualification fixes and remaining implementation

**Status:** actionable follow-up, 2026-12-13. **Target:** dev documentation. Reviewed [PR #1075](https://github.com/Coreza-io/coreza/pull/1075) head `a1a3d8230a4935125ac95cf397a9e758470a5441` (open, unmerged). Re-fetch actual head and current dev before implementation. #1075 supersedes the overlapping #1072 preparation changes. Do not merge/close either without explicit approval.

**Use this as the next execution handoff.** [Remaining implementation plan](live-market-l1a-2-remaining-redis-authority-implementation.md) remains normative for technical requirements R1–R6, ownership, durability and admission; [Redis-first ADR](live-market-l1a-storage-decision.md), [EventLedger](../../coreza-backend/src/live/eventLedger.ts), [V1.3 gate](live-market-l1a-0v-redis-modernization-and-durability-validation.md), [parent A2 design](live-market-l1a-2-atomic-event-ownership-and-admission.md), [ownership and durable writer design](live-market-l1a-2-ownership-fencing-and-durable-writer.md) and [consolidated safety design](live-market-l1a-2-pr1072-bootstrap-validation-fixes.md) retain their guarantees. This follow-up updates the remaining-work status and supersedes outdated CLI examples. Do not weaken the earlier qualification gate or repeat the completed codec slice.

## 1. Current state and scope

The latest #1075 adds qualification tooling on top of previously reviewed #1075 head 987d83c744d5c312f30cce0dec50ed1d0dcd28ee. The incremental diff changes four files: redis-market.cjs, redis-recovery-smoke.cjs, docs/redis.md, and the qualification record. Existing codec/identity implementation and F1/F2 are retained.

Prior focused codec verification was reported as 53 backend + 29 producer tests passed; focused strict TS and producer build passed. Full backend build reportedly has 60 matching dev/head diagnostics; producer dependency setup reported UUID lockfile mismatch. Latest tooling head reports static syntax/diff checks only. No current actual Redis qualification, latest test execution or CI pass established. The [PR qualification record](https://github.com/Coreza-io/coreza/blob/a1a3d8230a4935125ac95cf397a9e758470a5441/docs/plans/live-market-l1a-2-redis-qualification-record.md) marks all six V1.3 evidence categories unknown. Historical matched managed WSL2 Redis 8.0.5 audits do not qualify the current revision or target.

| Work | Current state | Deliverable |
|---|---|---|
| A2.1, R1 codec work, F1/F2 | Implemented in #1075, merge pending | Preserve; no redundant rewrite |
| T1 (P2.1) approved compatible build and WSL provider support | Outstanding | Safe executable/dependency verification and crash harness compatibility |
| T2 (P2.2) synchronize command contract | Outstanding | One authoritative runbook, all plan examples aligned |
| T3 (P2.3) qualification regression coverage/evidence | Outstanding | Focused guards and actual disposable integration |
| T4 (P3.1) authenticated qualification | Partial | Explicit verified authentication and unknown/denied evidence |
| T5 (P3.2) exact evidence revision | Outstanding | Versioned sanitized evidence record |
| M0 | Pending | Reviewed authorized merge of #1075 |
| Q1/V1.3 | Pending | All required qualification evidence |
| A2.2 + A2.3 | Not implemented | Actual atomic Redis ownership and durable writer, together |
| A2.4 | Not implemented | Actual atomic claim and one-use execution permit |
| A2.5 | Pending | Combined fault/concurrency/performance acceptance |
| A2.6 | Pending | Review/authorized merge inactive implementation and handoff to A3 |

T1–T5 are the immediate #1075 follow-up scope, not five separate PRs. Q1 can run on reviewed tooling before or after the prerequisite merge. Actual A2.2/A2.3 integration requires both verified Q1 and merged prerequisite. A2.4 follows reviewed and verified ownership/durability. If tests are explicitly prohibited or environment unavailable, implement eligible code/documentation only, report the exact unexecuted checks and stop at the relevant gate; do not fabricate pass or bypass qualification. Do not stop at another preparation codec when the next eligible task is actual qualification.

## 2. Fix T1 — Qualify the approved Redis build safely

Files: coreza-backend/scripts/redis-recovery-smoke.cjs, coreza-backend/market-stream-service/redis-market.cjs, docs/redis.md, existing provider helpers and focused harness fixtures only as needed.

Current smoke checks independently supplied executable SHA-256, private socket/dir, connected PID and Linux /proc executable, exact recovery, but requires report.pinned=true (global VERSION 7.4.12), resolves binary with realpath and spawns env={}. Historical managed WSL2 8.0.5 is compatible but cannot pass this exact-version check; private dynamic library dependencies may also prevent launch. Do not assume 8.0.5 is currently installed or that every compatible release is approved.

- Retain the exact 7.4.12 supported path, or add explicit qualification manifest/arguments for an independently approved compatible build (actual version >=7.4.12, supported capabilities, exact executable digest and expected version, provider and approved library artifact identity). Validate manifest and reject missing/invalid/unsupported inputs. Distinguish minimum supported version, default pinned distribution and independently pinned tested artifact; do not globally change VERSION or treat candidate=true as artifact approval. Compare reported version to exact approved expected version on both starts; no version-only qualification.
- Inspect existing managed WSL2 provider launch mechanism before editing. Preserve verified invocation path/basename/argv0 where the redis-server name is a symlink to a multicall executable; compare resolved executable for identity, do not blindly launch realpath if it changes server mode. For approved private dependencies verify exact provider-owned library directory and trusted artifact/permissions; construct minimal explicit environment with required LD_LIBRARY_PATH only, never inherit arbitrary loader/preload settings or user-supplied unverified paths. Retain empty environment default for supported standalone binary. No shell interpolation, automatic WSL/Docker installation, service replacement or changes to unrelated instances.
- Verify executable and approved dependency identity before each start; check connected PID, actual executable and private real data directory; use TCP disabled, private Unix socket and temp storage, restrictive permissions and bounded waits. Do not kill by process name or port. Only terminate harness-owned child; if identity uncertain, stop and preserve failure evidence. Prevent unsafe symlink/path substitution; do not claim immutable host filesystem guarantee. Use approved disposable provider, never current active Redis data directory.
- Preserve exact records, PEL, fsync response and before/after digest comparison. Record actual build/provider, run ID change, same verified directory and free disk, actual writable storage evidence separately. Use explicit fault status for simulated insufficient fsync versus real disconnect; a passing negative fixture is not positive recovery or proof of future writer.
- If compatible managed provider cannot be safely supported in current environment, state precise blocker and alternate approved pinned target option. A Linux/Compose 7.4.12 result does not qualify WSL2 8.0.5, native Windows or Render by inference.

Acceptance: default pinned build, approved exact compatible version with matching digest, wrong version/digest/path, denied or unexpected dependency path, preserved server invocation, unrelated process untouched, genuine recovery and both fault modes. Tests on disposable target only when authorized. Do not change active setup defaults to satisfy harness.

## 3. Fix T2 — Synchronize runbook and all executable examples

The latest #1075 CLI requires independent expected primary+DB for writes. Current remaining-plan PowerShell example still calls produce/consume without this argument; its crash command lacks executable digest. Update in-place the remaining implementation plan sections Q1.2 and Q1.1, any stale actionable examples in parent/linked plans and docs/redis.md. Prefer linking to the single current executable runbook rather than duplicating commands that drift. Preserve historical commands explicitly labeled historical if needed. The exact current signatures at reviewed head are:

```sh
# In coreza-backend/market-stream-service, isolated environment
node --env-file="$DISPOSABLE_ENV" redis-market.cjs audit
# In coreza-backend
node --env-file="$DISPOSABLE_ENV" market-stream-service/redis-market.cjs audit
node --env-file="$DISPOSABLE_ENV" market-stream-service/redis-market.cjs audit-authority "$EXPECTED" "$ACTIVATION_ROOT" "$SOURCE_STREAM" "$CONSUMER_GROUP"
# After independently verifying BOTH audits, in market-stream-service
node --env-file="$DISPOSABLE_ENV" redis-market.cjs produce "$EXPECTED"
# In coreza-backend, consume immediately, within 120 seconds
node --env-file="$DISPOSABLE_ENV" market-stream-service/redis-market.cjs consume "$CHALLENGE" "$EXPECTED"
# From repo root in Linux/WSL2/macOS; current signature, synchronize if T1 extends it
node coreza-backend/scripts/redis-recovery-smoke.cjs /absolute/verified/path/to/redis-server "$APPROVED_SHA256"
node coreza-backend/scripts/redis-recovery-smoke.cjs /absolute/verified/path/to/redis-server "$APPROVED_SHA256" --simulate-insufficient-fsync
node coreza-backend/scripts/redis-recovery-smoke.cjs /absolute/verified/path/to/redis-server "$APPROVED_SHA256" --disconnect-before-fsync
```

EXPECTED is independently verified <runId>:<selectedDb> from owned disposable instance, not accepted solely from one audit. Use private temp env file with explicit route/auth/TLS, clear inherited REDIS_* overrides in dedicated test shell, correct package working directories, both read-only audits before produce, no delay/dependency installation between challenge and consume. Current runbook PowerShell example already forwards expected identity; reuse it. Verify actual command parser and final documented invocation after T1. Do not bypass port/route/identity guards or write into active configuration. Record missing provider/executable/env as concrete blockers instead of inventing values. When updating dev plan links before merge, distinguish proposed PR CLI from available dev CLI.

## 4. Fix T3 — Verify qualification tooling behavior

Add narrowly scoped regression fixtures using existing package test conventions and Node built-ins; no new dependency. Test pure guards with controlled inputs and real CLI/probe operations on approved disposable Redis. No active Redis/broker. Latest diff changes shared startup audit, so include compatibility regression with normal legacy and explicit market route startup/verification; preserve current runtime behavior and unsupported-version rejection.

| Case | Expected |
|---|---|
| Wrong expected primary or DB, invalid challenge/arguments, denied TLS verification, missing credentials | No probe writes; fail |
| Open/anonymous instance despite configured credentials | Reject authenticated qualification |
| Expected identity changes before write/reconnect | Reject; never continue on another primary/DB |
| Exact valid challenge | Original field bytes, group creation, distinct recovery consumer, positive ACK, exact cleanup and verified transport |
| Expired challenge, unexpected stream type/content, nonce mismatch, duplicate consume | No verified result or unrelated cleanup |
| Denied/unknown ACL or subcommand/key | Fail closed; distinguish denied and unknown |
| Invalid or missing AOF/config fields, memory/capacity unknown | No qualification success |
| Wrong approved executable or dependency identity | No unsafe process launch |
| Valid crash/restart | Same verified intact storage, changed process run ID, exact restored records/stream/PEL |
| Insufficient fsync simulation / observed disconnect | Expected rejection, no positive confirmation; distinguish fault method |
| Tool timeout/child failure | Bounded exit, preserve evidence, only owned process cleanup |
| Existing service startup/configuration | No unintended regression; unrelated listeners unchanged |

Verify existing probe's final XACK/DEL only matches exact disposable nonce stream, preflight all relevant commands; negative cases must not produce a false success. Audit actual authentication check on reconnect and actual selected DB, including unauthenticated probe behavior. For negative faults assert expected failure category/step rather than accepting any arbitrary error as proof. Record actual pass/fail/unknown; if user skips tests, code fixtures may be added only within requested scope, never claim tests passed. Prior 82 codec tests are not new tooling evidence. No parallel OMS or prototype in smoke.

## 5. Fix T4 — Explicit authentication and permission evidence

General inspectRedis candidate and durabilityCandidate are observational; configured credentials alone are not authentication-required proof. Keep read-only legacy startup audit semantics separate from protected qualification. Use an explicit verified/denied/unknown authentication requirement in the Q1 evidence, based on successful authorized connection and NOAUTH rejection on the same intended endpoint (verify identity using the authenticated route, reject ambiguous transport errors rather than classify them as NOAUTH). Do not silently accept a missing credential, a successful anonymous PING, or a permission error unrelated to authentication. Verify required credentials and trusted TLS when applicable. No secrets in evidence.

Existing audit-authority is a useful minimum read-only command inventory, not proof of final script permissions. Check actual intended isolated ACL user and key patterns, exact commands/subcommands inside Lua, bounds and negative tests; verify final inventory for A2.2/A2.3 and A2.4. Include TYPE/EXISTS/PTTL, HLEN/HSTRLEN/HGET/HMGET/HSET, TIME, EVAL or EVALSHA, optional SCRIPT LOAD, WAITAOF, XRANGE, XPENDING, XINFO, actual connection/identity/config commands. No ACL expansion on active Redis. Separate probe-only stream mutation permissions. Enforce bounded values/response/work in authority, not just client response checks. Keep protectedReady=false.

## 6. Fix T5 — Evidence record and Q1 completion

Update docs/plans/live-market-l1a-2-redis-qualification-record.md to identify actual reviewed and tested commit separately; current file references ea9d35de while reviewed head is a1a3d823. Record tooling source SHA tested (not a future commit hash or merely the documentation commit), provider and approved artifact version/digest, exact sanitized commands, date, actual outcomes. Preserve older evidence with its original identity; never relabel old tests as latest.

| V1.3 row | Required actual evidence |
|---|---|
| Modern server and ACL | Exact approved executable/build and capabilities, matching primary/DB, verified auth, authority ACL matrix |
| Persistence and capacity | Verified writable persistent volume, free disk and memory headroom, healthy AOF always/no skipped rewrite/no truncated load/noeviction |
| Crash recovery | Owned child abrupt termination and exact record/digest/PEL recovery on same intact storage |
| Uncertain confirmation | Separate insufficient fsync and actual connection-close results; no confirmed success |
| Transport | Both isolated package routes, exact challenge/reclaim/ACK, wrong route/DB and timeout evidence |
| Provider compatibility | Setup/start/reinstall, occupied-port/version rejection, config preservation and unrelated-listener evidence |
| Cutover | Out of scope; explicitly separate authorization and reconciliation |

Gate passes only with verified mandatory evidence for approved target; unknown/failed rows block. Report exact missing commands or unavailable approved provider, not another pure-codec plan. Q1 smoke is not proof of actual ownership/admission or host-loss safety. M0: verify latest #1075 diff and focused build/test evidence, record baseline build/lockfile defects, merge only with explicit approval; close #1072 only if authorized. No new Redis authority integration until both M0 and Q1 accepted.

## 7. Remaining actual implementation — A2.2 and A2.3 together

Follow sections 3 and 5.1 (R2/R5/R6) of the [remaining implementation plan](live-market-l1a-2-remaining-redis-authority-implementation.md) and dedicated ownership design. Deliver actual callable but inactive Redis authority, not another codec or generic prototype. Suggested files under coreza-backend/src/live/redis/: ownershipTransitions.ts (checked operation-specific Lua), durableWriter.ts, redisOwnershipAuthority.ts, authorityKeys.ts only if useful. Extend existing codec only as needed. Use narrow supported EventLedger subset; no fake readDelivery null or future methods.

### 7.1 A2.2 — Atomic ownership/fencing

Pin versioned stable activation hash, immutable approved bootstrap and exact mutable bytes, non-no-op reaffirmation marker, quotas and reserved recovery capacity, no TTL. Bound type/count/field lengths before reads; exact prior-byte CAS with operation-specific transition checks. Establish independently verified source/epoch/DB/graph/group/registration and restart-safe harness-owned attempted/expected-existing initialization journal before possible first write. Journal lost/rolled back or known root missing => uncertain, never new scope. Unique server-generated per-runner owner ID on each instance/restart, mapped to trusted consumer. Counters canonical 32-digit decimal strings, no floating-point conversion/wrap.

Implement explicit durable bootstrap (no acquire(null) fallback), readActivation (verified absent vs uncertainty), acquire, renew, beginDrain, release, markRecoveryRequired and eligible takeover. Use checked Redis TIME and finite bounded lease/clock/monotonic expiry policy, full previous revision and ownership comparison, legal lifecycle matrix, retained fence and recovery block. Live competing grant rejects even same owner; expiry cannot be resurrected; unresolved/blocked takeover is recovery-only; no clear or replay. Preserve original evidence across all transitions, including future admitted claims. Preflight all conditions and actual script ACLs before single final bounded write; Lua does not roll back earlier writes. Return confirmed typed results/revision only; known rejection requires no mutation. Do not invent production registration verifier or enable live path.

### 7.2 A2.3 — Durable writer

Implement actual bounded dedicated authenticated explicit market Redis writer, verified standalone primary, selected DB, independent epoch/continuity and physical connection/session generation. No fallback, automatic reconnect, offline queue, resend, blind retry or pooled swap. Separate reader/blocking connections. Serialize per activation and per writer mutation+barrier. Perform operation-specific script, then WAITAOF 1 0 positive bounded timeout on same uninterrupted connection (outside Lua/MULTI), exact [1,0] confirmation via existing helper where suitable, no interleaving unrelated writes. Known NOSCRIPT fallback only if not executed. Recheck exact current state/fence/revision and lease before usable authorization; release confirms released result rather than require held lease.

On timeout, unknown result, insufficient fsync, disconnect, identity/continuity change, expiry or corruption, pause and latch affected scope/writer, invalidate queued/usable handles; close/quarantine failed connection. New process does not assume safety because latch empty. Explicit recovery-only reconciliation with independent continuity. Activation-only reaffirmation conditionally writes changed marker bound to exact target revision/record/fence and attempt, confirm same writer; never clear block or issue execution/ACK/dispatch permit from readback/reaffirmation. Preserve sanitized status at LOG_LEVEL=silent.

### 7.3 Required A2.2/A2.3 acceptance

Real qualified disposable Redis tests with independent process contenders; exact prior bytes, revision and fence checks. Concurrent bootstrap/grant, same-owner repeat, stale/expired ownership, renew/drain/release, clean and blocked takeover, restart retaining fence/block, journal loss, root TTL/type/corruption/missing known state, scope isolation, large counters/exhaustion, capacity reserve, clock discontinuity, actual write/lost reply/barrier failure/disconnect and delayed expiry, explicit reaffirmation; verify no false success. Measure pre-read/script/barrier/post-check separately. Require review and applicable tests; if skipped report partial/unverified. No fake authority and no active workflow wiring.

## 8. Remaining actual implementation — A2.4 atomic event admission

After verified A2.2/A2.3. Follow remaining-plan sections 4, 4.1 and R3/R4/R6 acceptance. Extend root/state/claim codec with explicit versioned schema for one unresolved executing claim; all owner/read/reaffirmation paths must preserve and validate it. Retain exact input/predecessor checkpoint, original bytes/digests, deterministic identity, source, owner/fence, admission timestamp, indexes and quotas. Bounded readDelivery with both indexes; null only verified absence, corruption/unknown fail.

Use independently verified isolated fresh stream/generation and never-used group at 0-0, known empty progress, exclusive controlled reader/producer lifecycle. Inside atomic transition verify actual first entry/field bytes via binary-safe XRANGE, exact current PEL/consumer and group cursor, bounded source metadata and no earlier pending/unread/gap; no trim/delete/recreation/cursor reset; no caller boolean or lag inference. Support minimal exact synthetic event kind schema; reject unsupported production event kinds. Verify owner/active lease/revision/running lifecycle/no block and capacity. Existing claim/index before new predecessor; timing-only candidate difference preserves original, changed immutable stream bytes conflicts, one-sided indexes fail. Fresh claim atomically persists claim, indexes, admitted watermark, oldest unresolved and revision/quotas, applied watermark unchanged. Same writer barrier plus current authority before fresh execute result.

Implement exact AdmissionResult mapping: fresh confirmed -> execute; existing executing -> no new permit (known no-write rejection when valid in-flight, otherwise confirmed recovery block or uncertain); stale/draining -> known rejection; conflicts/interruption -> durable block if safe, otherwise uncertain; unknown reply/failed barrier -> uncertain; unsupported committed/quarantined -> fail closed, no fake ack_only. Private bounded one-use permit registry tied to immutable claim/owner/fence/revision/session, not type brand alone. Coordinate renewal, admit/drain and consume under per-activation serialization. Renew ahead of admission if lease budget inadequate; intervening revision invalidates handle, no reissue; burn once before async validation, check current authority and conservative expiry, no replay after loss. No real strategy/broker execution, XACK, terminal outcome or history, no freeing unresolved claim; later C1/A3 owns completion/recovery.

Real isolated tests: competing claims, duplicate and timing/content conflict, wrong scope/group/consumer/entry, missing/corrupt index, earlier pending/unread/unknown order, stale predecessor, renewal/drain/takeover/lease expiry, malformed source, capacity, lost reply/barrier, restart retaining exact claim, forged/copied/reused/stale permit, no unintended ACK/effect/applied progress, tenant isolation. Verify actual script ACLs/bounds. Measure admission/script/barrier/revalidation costs separately, one atomic mutation plus durability confirmation target, no sync SQL.

## 9. A2.5/A2.6 — Combined acceptance, merge and handoff

Record exact head, qualification target, actual suite counts/build status, actual state bytes/digests and fault methods, pass/fail/unknown, current blockers. Preserve A1 identity golden vectors, previous codecs, existing financial/portfolio/fill/backtest/editor/manual/scheduled and legacy live path. No new dependency, synchronous Supabase per event, active runner/producer wiring, broker calls or protected enablement. Shared audit tooling changes require startup compatibility evidence. Benchmark actual matched isolated workloads; p50/p95/p99 per phase, round trips, throughput, backlog and capacity/memory/AOF. Parent integrated >=5 matched repetitions and p95 10ms compute/20ms processing are future measured gates; external waits separate. Do not optimize away safety checks or claim unmeasured gains.

| Exit criterion | Required before declaring complete |
|---|---|
| T1–T5 | Reviewed fixes, synchronized commands, scoped verification and accurate evidence |
| M0/Q1 | Approved prerequisite merge and actual qualification |
| A2.2/A2.3 | Real callable atomic transitions + dedicated writer, tested under faults |
| A2.4 | Real durable atomic claim and one-use runtime permits, tested under faults |
| A2.5/A2.6 | Combined acceptance, review and explicit merge approval, inactive only |

Implement in sequence. A2.2/A2.3 and A2.4 should be distinct focused PRs after #1075; if maintainer chooses another packaging, gates and acceptance remain unchanged. Do not mark missing phases complete based on audit helpers. No new planning-only cycle needed; next eligible action is T1–T5 and actual Q1. A3 ordered recovery/registration/retention, B1/B2 OMS/reservations/fills, C1/C2 outcome/ACK/history and integrated rollout approval remain mandatory before protected execution. No host-loss/failover/exactly-once broker guarantee.

Documentation only: this plan creation performs no code fixes, tests, Redis operations, merges or closures.
