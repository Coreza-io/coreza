# L1A-2 next delivery — Q1 closure and actual atomic ownership/durable writer

**Status:** W1 protocol specified for review, 2026-12-13. **Target:** `dev`. [#1075](https://github.com/Coreza-io/coreza/pull/1075) merged at `d2676d4bddce7012cab9d4e2eadf1cf5dfdc58c5` and supersedes the overlapping #1072 preparation. Its tested implementation `b0fe4923f833872b52040057ef8c62c50a8b4465` differs from the merged PR head only in documentation.

**Purpose:** finish outstanding qualification evidence, then deliver the actual A2.2 and A2.3 Redis authority in one slice. Do not redo T1–T5, F1/F2 or identity codecs absent a demonstrated defect. The next engineering deliverable is callable atomic ownership with confirmed durability, not another preparation-only PR. A2.4 admission remains the following implementation PR.

**Normative references:** [EventLedger contracts](../../coreza-backend/src/live/eventLedger.ts), [Redis-first ADR](live-market-l1a-storage-decision.md), [V1.3 gate](live-market-l1a-0v-redis-modernization-and-durability-validation.md), [remaining implementation R1–R6](live-market-l1a-2-remaining-redis-authority-implementation.md), [detailed ownership design](live-market-l1a-2-ownership-fencing-and-durable-writer.md), [latest follow-up](live-market-l1a-2-pr1075-qualification-fixes-and-remaining-implementation.md), [parent A2 plan](live-market-l1a-2-atomic-event-ownership-and-admission.md). This plan supersedes older references to merging #1072 and outdated evidence/commands, not safety invariants. Use the runbook at the actual tooling revision. Root AGENTS.md applies; do not alter current $vars lifecycle, editor/runtime, or financial execution. In particular no actual variable snapshot handoff is authorized by these opaque synthetic checkpoint records.

## 1. Current evidence and next eligible task

Latest [qualification record at reviewed head](https://github.com/Coreza-io/coreza/blob/624e2952a6d1a951fea2c83c5c88b731db534561/docs/plans/live-market-l1a-2-redis-qualification-record.md) reports:
- 53 backend and 29 producer focused tests passed; backend full TypeScript no-emit passed under compared dependencies, producer build passed. Earlier build/lockfile issues and alternate Jest runner limitations retained; do not infer clean npm ci or full CI.
- 25 Linux qualification/setup tests passed, one Windows-only skip; authenticated cross-package transport, wrong primary/DB, duplicate rejection, minimum ACL for disposable test user, exact abrupt restart with matching digest, simulated insufficient fsync and observed disconnect all reported successful in their respective expected outcomes.
- Authenticated Compose startup example reported successful; not full provider qualification. Actual crash fixture used standalone Redis 7.4.12 and private temporary storage. Manifest support for compatible versions including extracted WSL2 is implemented, actual managed WSL2 execution unverified.
- Windows native CI run 49124727510 failed, reportedly 18/19 with process-owner timeout and recovery skipped; earlier same failure reported. Do not claim Windows support qualified.
- Intended provider, intended least-privilege principal, persistent volume and capacity, provider reinstall, timeout/expiry/denial evidence remain outstanding. protectedReady=false.

| Step | Deliverable | Gate |
|---|---|---|
| G0 | Accept reviewed preparation and merge #1075 | Explicit approval; record CI limitations |
| G1 | Finish Q1 for one approved isolated integration target | Actual verified evidence, no unknown mandatory row |
| W1 | Pin actual storage layout, verifier and bounded transition protocol | Design reviewed against current codecs |
| W2 | Implement atomic ownership and dedicated writer together | No public success without durable confirmation |
| W3 | Actual Redis failure/concurrency and focused regression verification | Evidence, performance and review |
| W4 | Authorized merge inactive ownership slice | A2.2/A2.3 complete; A2.4 next |

G0 is satisfied. W1 fixes the layout, verifier, transition and writer protocol in the [ownership design](live-market-l1a-2-ownership-fencing-and-durable-writer.md). G1 remains open. The [qualification record](live-market-l1a-2-redis-qualification-record.md) has no approved provider or intended-target evidence for the mandatory rows. Finish the checks in §2 against one approved target before writing or accepting W2. No tests, builds or Redis operations were performed for this W1 revision.

G0 and G1 independent. W1 pure design may proceed in parallel; actual authority integration W2 requires both G0 and G1. If testing prohibited or approved target unavailable, report exact blockers and stop at gate; do not waive qualification. No new planning cycle after gates satisfied.

## 2. G1 — Finish qualification using existing tools

Use [Redis runbook](../redis.md#qualify-a-disposable-redis-target) and qualification record on #1075/merged dev. First obtain explicit approved isolated provider/build and target endpoint/DB, artifact or image identity, process/container and storage identity, intended ACL principal, capacity budget. Prefer the already exercised pinned Linux/Compose path **if approved** for first inactive integration; if user intends managed WSL2, exercise existing manifest procedure on that provider. Do not silently choose a different provider, install runtime, modify active service config, stop active Redis or reuse active data directory. Native Windows failing test only blocks claiming that provider; if required merge checks fail, obtain maintainer decision or fix scoped defect, never bypass branch protections.

Reuse evidence only if source, target, config, principal and scope unchanged and documented. For different provider/build, repeat applicable checks. No requirement to implement final scripts before Q1; prospective minimum authority ACL first, exact final script inventory during W3/A2.4.

| Missing evidence | Actual action / acceptance |
|---|---|
| Approved target identity | Record independent artifact/version/build, endpoint, process, DB, isolated volume and approved scope before any write |
| Authentication and transport | Both read-only audits before challenge, independently verified expected runId:DB, exact same-route producer/consumer and recovery authentication; consume within 120 seconds |
| Least-privilege ACL | audit-authority using intended isolated principal and exact root/stream/group; distinguish denied/unknown, verify negative cases; no production ACL broadening |
| Persistence/capacity | AOF always, no truncated load, no skipped rewrite fsync, noeviction, healthy write/rewrite; verify writable intended volume, free disk and memory/headroom, bounded capacity budget |
| Recovery | Existing approved executable or digest-pinned manifest smoke, same owned temporary storage, exact restored records/PEL, new run ID; document whether private filesystem differs from target; provider storage evidence separate |
| Negative checks | Run both barrier failure modes; add expiry, timeout, actual denied ACL, wrong route/DB zero-write proof via isolated key/command trace or snapshots, not only exit status |
| Provider compatibility | Existing setup/start/reinstall, occupied-port/version rejection, config preservation and unrelated listeners unchanged on chosen provider |

Use current runbook for exact PowerShell/Unix commands; no stale produce/consume signature. The existing tested CLI takes expected identity on produce and challenge+expected on consume, audit-authority takes expected/root/stream/group, crash accepts absolute verified executable+digest or --manifest approved manifest+digest. Use only approved disposable env files and identity. Do not regenerate approval from unknown local binary or pass active credentials. Run focused setup fixtures with COREZA_DISPOSABLE_REDIS_TEST_ENV and COREZA_DISPOSABLE_REDIS_TEST_IDENTITY only on owned target. Keep reported Linux evidence and actual intended-target evidence separate. Update qualification record with exact reviewed/tested code SHA, provider, commands, outcome and sanitized evidence reference, per-row pass/fail/unknown, missing action. If target evidence insufficient, stop here; no repeated helper redesign unless a reproducible failure warrants fix. Cutover excluded.

## 3. W1 — Concrete implementation boundary and files

Use current merged #1075 src/live/redis/activationBootstrap.ts (exact approved checkpoint binding and WeakSet), activationState.ts (ownership-only snapshots, 32-digit counters), inlineRecords.ts, recordBytes.ts and protectedDelivery.ts. Current codec explicitly requires unchanged initial checkpoint, null progress and oldestUnresolved=null. This slice must keep those invariants; actual unresolved claim schema extension belongs to A2.4. Do not pretend fixture unresolved claims exist in ownership-only v1.

Suggested actual files under coreza-backend/src/live/redis/:
- authorityKeys.ts only if needed, fixed field layout/limits.
- ownershipTransitions.ts with bundled bounded operation-specific Lua, no external script runtime path assumptions.
- durableWriter.ts with connection/session state, bounded serialized queue, barrier and failure latch.
- redisOwnershipAuthority.ts with narrow typed operations and exact validation.
- isolated registration verifier/journal and actual integration fixture in test support; no production verifier or additional datastore.
- focused backend tests following existing Jest conventions; reuse existing qualified harness utilities, no dependencies.

Expose Pick<LiveEventAuthority, "readActivation" | "acquire" | "renew" | "beginDrain" | "release" | "markRecoveryRequired"> plus explicit bootstrap and activation-only reaffirmation typed against existing TransitionResult and DurabilityConfirmation. Do not cast partial object to full interface. Reject acquire(null) in this slice; explicit independently authorized bootstrap then observed revision+ownership. No readDelivery null stub, resolveRecovery, admit, permit or ACK method. Keep no active imports from WorkflowRunner, market producer, backtest or editor.

### 3.1 Fixed layout and trusted verification

Reuse activationRootKey stable tenant/workflow/reportingActivationId. Pin minimal hash fields e.g. schema, bootstrap, state, reaffirm, usedBytes (names finalized before coding); immutable bootstrap and canonical mutable state; reserve future claim/event namespaces without fake entries. Explicit version, allowed exact fields/count; no TTL, no deletion or reset. Verify TYPE, PTTL=-1, HLEN, HSTRLEN before exact named HGET/HMGET; do bound check and read atomically or recheck within same script, no HGETALL/SCAN/KEYS. Validate exact source/epoch/DB/graph/generation/group, independently supplied checkpoint binding, canonical bytes, actual revision, ownership/lifecycle, block. Expose absent only when independently verified never-created; known root missing/corrupt/mismatched = uncertain. No arbitrary key or new root derived from changed epoch.

Pin numeric record/root/tenant/authority limits and recovery headroom based on actual Q1 budget, base64 and duplicated checkpoint, metadata/AOF overhead. Bounded isolated manifest preallocates per-scope budgets whose sum fits actual capacity; enforce atomic per-root accounting and independent manifest allocation, no speculative global multi-key quota system. Reserve enough to retain first recovery block and reaffirm marker; reject unsafe capacity before normal mutation; if no safe recovery write possible, uncertain pause. Bound queue and all arguments/replies. No claims of memory/disk safety from noeviction alone.

Verifier supplied by approved isolated harness, independently retained initialization journal outside Redis history under test. Bind scope, exact evidenceRef, checkpoint, source/epoch/DB and unique authorization. Persist exclusive durable attempted/reserved marker before any possible bootstrap write; coordinate contenders via safe exclusive journal operation, file and directory fsync where supported. On confirmed bootstrap retain expected-existing evidence. Crash before write leaves attempted root unavailable for automatic initialization; never retry absence as fresh. Missing/corrupt/rolled-back journal or continuity unknown => reconciliation-only. No default trust-true verifier or production initialization path. Unique randomUUID owner per runner instance, same ID through its transitions, new instance/restart new ID; authorized consumer mapping bound to source. Redis runId not storage epoch. No actual $vars persistence or live handoff.

## 4. W2 — Actual atomic ownership plus durability

### 4.1 Transition implementation

Prefer bounded validated TS pre-read + exact prior-byte CAS in operation-specific Lua. It rechecks immutable anchor/schema/type/TTL, exact previous state and ownership/revision, eligibility, capacity and authority TIME; check operation-specific next-state semantics, not generic arbitrary-next-state write. TS canonical bytes preserved, no Lua cjson reserialization equivalence assumption. Dynamic time representation choose Redis TIME sample + atomic freshness/expiry check or explicit bounded scalar fields with validated canonical codec; document choice. All conditions before single final HSET; no fallible trailing mutation, Redis Lua no rollback. Canonical 32-digit positive counters exact string arithmetic, no Number/tonumber for fence/revision; exhaust fail closed. First ready rev1, first fence1, grant increments fence, each state mutation rev+1. Separate reaffirm marker does not increment logical revision by default. Pin finite lease duration, renew window, command and barrier timeout, monotonic lease safety budget and clock discontinuity tolerance; no client wall clock authority, expired lease cannot revive.

| Operation | Required actual behavior |
|---|---|
| Explicit bootstrap | Independently reserved new-scope proof, atomic absent-root check and immutable+mutable records, confirmed ready revision 1 |
| readActivation | Bounded exact decoded snapshot with independently verified continuity; present/absent/uncertain, no success from malformed storage |
| acquire | Compare exact expected revision+ownership, eligible ready/released/expired clean state; competing valid owner including same owner rejects; increment fence and revision |
| renew | Current unexpired owner/fence/revision, same fence, new expiry/revision, preserve lifecycle/block |
| beginDrain | Current unexpired owner, prohibit new admission, preserve block/evidence, increment rev |
| release | Current valid drained/safely retained owner; stopped with retained fence/checkpoint/block, increment rev |
| markRecoveryRequired | Current exact scoped authority, retain first bounded block ID/reason/locator/time; no replacing unresolved evidence |
| takeover of blocked state | Eligible higher fence recovery-only, never running; return confirmed recovery_required with block/rev or reject/uncertain if not eligible |
| reaffirm activation | Exact current target/owner/fence/continuity, actual changed bounded marker and confirmed barrier, no execution authorization |

Lifecycle matrix: ready unowned rev1; running held active no block; draining held draining optional block; stopped released retained fence optional block; recovery_required held with block. No unsupported progress or actual event claim before A2.4. Expired lease remains evidence. Recovery-required cannot turn running through renew/drain/release/reacquire; no resolve implementation. Preserve original block; reject unknown scope without cross-tenant write. For results distinguish known rejection (proven no mutation), confirmed recovery block and uncertainty. On already retained block observation, do not claim confirmed durability merely from readback; exact reaffirmation if needed or uncertainty.

### 4.2 Durable writer implementation

Reuse approved explicit market route parser and exact fsync helper where suitable, not reconnecting ordinary marketRole runtime. Dedicated authenticated standalone primary/selected DB/verified epoch and uninterrupted physical session, bounded ioredis options: disable retry/reconnect/resend/offline queue, no fallback or pool swap. Separate reader/blocking clients. Before any write verify actual connection/primary/role/DB, qualification and continuity. Serialize per activation and across all mutation+barrier pairs on writer; bounded queue/backpressure. Prefer EVAL for initial simple implementation; if EVALSHA, only confirmed NOSCRIPT fallback; no blind retry.

For each operation:
1. Obtain checked snapshot/expected state under local serialization; verify bounded args/eligibility, capture writer generation and monotonic start.
2. Execute atomic operation-specific script. Decode exact bounded typed response. Known no-write rejection may return without barrier. Every reported state mutation or new recovery block requires durability.
3. WAITAOF 1 0 with positive bounded timeout on the same physical writing connection outside Lua/MULTI; require exact [1,0], unchanged session, role/primary/DB/continuity; no unrelated writes between pair. Client deadline covers server barrier and network budget. No success from readback.
4. Validate exact current resulting state/fence/revision, authoritative lease expiry and conservative monotonic budget before usable lease. For release check released target rather than held lease. Confirmed historical write not permanent authorization.
5. If response lost, invalid, failed barrier, expiry, authority change, timeout or unknown state, invalidate handles and latch affected scope (all queued scopes when writer identity unknown), pause, quarantine/close writer as applicable. Sanitized explicit status even LOG_LEVEL=silent. Do not report durable block unless confirmed. Explicit independently verified recovery-only session needed after restart; empty local latch is not recovery evidence.

Reaffirmation checks exact current state bytes/digest/revision and valid recovery owner/fence, independent continuity. Write a fresh unique bounded marker bound to exact target and attempt (not unrelated/no-op write), confirm same writer. Keep logical rev unchanged when marker-only, bind confirmation to target and current session. No fresh lease/permit/ACK/dispatch or block clear from reaffirmation or readback. Future B/C effects independently recheck authority. No host-loss/failover guarantee.

## 5. W3 — Actual tests, performance and acceptance

Use actual intended scripts on approved isolated Redis after Q1, not simulated-only authority. Require two independent processes/connections for contention; verify exact persisted bytes, revision, fence, checkpoint, recovery block and result kinds independently. Only harness-owned process/storage may be killed. No production SQL or broker activity. Test-driven development for transitions/faults where authorized; distinguish fault simulation from actual process kill.

| ID | Required case |
|---|---|
| O1 | Concurrent bootstrap; journal reservation survives crash before/after write; no recreation from known missing root or missing journal |
| O2 | Competing acquire, same owner repeat, separate instance IDs, exact first fence and revision; no stale grant |
| O3 | Renew/drain/release races, expired owner no resurrection, stale revision/fence and wrong binding rejected |
| O4 | Clean expired/released takeover advances fence; blocked takeover recovery-only; exact first block retained across restart |
| O5 | Counters >2^53, 32-digit exhaustion, invalid timestamp/clock discontinuity, delayed barrier expiry |
| O6 | Wrong DB/epoch/group/tenant, wrong type/TTL, oversized/corrupt field, unsupported progress, capacity and reserve, known missing state |
| D1 | Actual mutation plus local fsync same connection; queue pair serialization across scopes; known no-write rejection distinct |
| D2 | Lost reply after real mutation, disconnect before/during barrier, malformed/insufficient fsync; no applied response/usable lease |
| D3 | Lease/current revision changes after fsync; no stale authorization; latch invalidates writer queue, no auto-reconnect/resend |
| D4 | Restart retains exact durable fence/block; independent continuity needed despite lost local latch; readback grants no success |
| D5 | Exact conditional reaffirmation succeeds, stale target/no-op/foreign owner fails; no permit or block clearing |
| C1 | Actual final script command/key ACLs, denied operation fail closed; bounded responses and isolation |
| C2 | Existing identity/codec fixtures, typecheck/build, no active runtime calls/imports, zero sync SQL, no new deps |

Report exact tested SHA, dependency setup, actual suite counts, baseline diagnostics and CI. Earlier 82 focused and 25 Linux tests not evidence for W2. If tests skipped, no acceptance. Measure p50/p95/p99 of bounded pre-read, mutation, barrier, post-check and total, queue/backpressure, bytes/AOF/memory under single and competing scopes; no per-event lease renewal, no new SQL. Safety reads measured, not hidden; this is ownership not event-path benchmark. Parent integrated targets p95 compute 10ms/processing 20ms remain future measured gates; no claims of measured gains.

## 6. W4 — Exit and handoff

Complete A2.2/A2.3 only when G0/G1 accepted, actual callable inactive authority and writer exist, all supported mutations use confirmation, real isolated tests and review recorded, merge explicitly approved. No extra codec-only PR or production activation. Keep current legacy live, PortfolioManager, FillSyncWorker, RunSyncService, backtest/editor/manual/scheduled and financial quantities unchanged; protectedReady=false. If blocked, record exact missing action, provider/command and stage, do not count partial functionality as complete.

**Next:** A2.4 actual single-inflight atomic event admission, claim/index readback, original raw input/predecessor, actual stream/PEL/group ordering, one-use execution permits, R3/R4 coordination and duplicate result mapping, extension of ownership validator to real unresolved claim and progress. Reuse the same authority and writer; detailed existing [admission requirements](live-market-l1a-2-remaining-redis-authority-implementation.md#4-a24--implement-actual-atomic-event-admission) remain applicable. A2.5/A2.6 combined acceptance follows; A3, B1/B2, C1/C2 and explicit integrated rollout gates still mandatory. No live strategy/broker orders, ACK, automatic replay or new production infrastructure in this slice.

Documentation only: no source implementation, tests, qualification, merge, closure or Redis operation performed by creation of this plan. Root AGENTS.md and current contracts/plans consulted; named repository architecture/planning/Redis skill files unavailable at their specified paths during preparation; proceed with actual source and documented invariants.
