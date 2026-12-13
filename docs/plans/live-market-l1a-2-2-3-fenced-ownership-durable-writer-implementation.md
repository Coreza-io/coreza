# L1A-2.2 / L1A-2.3 — Implement actual fenced ownership and durable Redis writer

**Status:** approved direction for the next development slice, 2026-12-13. **Target:** a new focused implementation PR against current dev. [PR #1075](https://github.com/Coreza-io/coreza/pull/1075) is now merged (verified via GitHub; final head 624e2952a6d1a951fea2c83c5c88b731db534561). The merged codecs are present on dev. Do not redo #1072/#1075, F1/F2 or T1–T5 unless a concrete regression requires repair.

**Decision requested by maintainer:** proceed with A2.2 and A2.3 together now; defer the outstanding intended-deployment Q1/V1.3 evidence, not the durability model or real isolated correctness tests. This is a narrow change to scheduling, not a claim that Q1 passed. It supersedes the full-Q1-before-inactive-development prerequisite in older plans, including [previous next-delivery plan](live-market-l1a-2-next-atomic-ownership-and-durable-writer.md). See the amended [V1.3 gate](live-market-l1a-0v-redis-modernization-and-durability-validation.md). Production protected activation, active runtime wiring/cutover and qualification of an intended deployment remain prohibited until all applicable gates and explicit rollout approval. Keep protectedReady=false.

## 1. Evidence, scope and non-goals

Read root AGENTS.md and current [EventLedger](../../coreza-backend/src/live/eventLedger.ts), [Redis-first ADR](live-market-l1a-storage-decision.md), [remaining requirements R1–R6](live-market-l1a-2-remaining-redis-authority-implementation.md), [ownership design](live-market-l1a-2-ownership-fencing-and-durable-writer.md), [parent A2](live-market-l1a-2-atomic-event-ownership-and-admission.md), [qualification record](live-market-l1a-2-redis-qualification-record.md) and [Redis runbook](../redis.md). Earlier plan evidence: #1075 tested b0fe492 (latest head docs-only differences), reported 53 backend + 29 producer focused tests and 25 Linux qualification/setup passes, one Windows skip, actual isolated Linux 7.4.12 transport, same-connection local fsync, crash/restart exact digest/PEL, and separate simulated insufficient fsync and actual disconnect. Full backend no-emit and producer build reported pass under available dependency setup. Windows CI 49124727510 failed native TCP-owner timeout; managed WSL2/TLS, intended least-privilege principal, intended persistent volume/capacity/provider reinstall and remaining target negatives not fully verified. Prior evidence is not evidence of new authority behavior. Re-fetch current dev and applicable instructions; do not silently substitute old branch.

Current source:
- activationBootstrap.ts creates stable tenant/workflow/reportingActivation root, binds independently approved checkpoint revisions/bytes/digest, exact immutable canonical decoder and private WeakSet. It is not an independent registration verifier.
- activationState.ts validates ownership snapshots and positive 32-digit counters, retains original checkpoint and requires null progress/oldestUnresolved. It does not implement atomic transitions.
- inlineRecords.ts, recordBytes.ts, protectedDelivery.ts and eventIdentity.ts provide existing bounded codecs and scope validation.
- redis-market.cjs has explicit market URL parsing, observational candidate audit, qualification tools and requireLocalFsync. Ordinary marketRole is not a dedicated durable authority connection.
- LiveEventAuthority supplies typed ownership transitions, activation read and durability confirmation; future admission/ACK/outcome methods are not implemented by this slice.

**Deliver:** actual callable, inactive Redis authority with explicit bootstrap, bounded validated read, acquire, renew, beginDrain, release, markRecoveryRequired, fenced takeover and activation-only reaffirmation. Every reported mutation must be confirmed by dedicated writer.

**Non-goals:** A2.4 claim/admission/permits, actual producer registration, stream ACK/reclaim/trim, recovery resolution, order intent/OMS, broker calls, fill accounting, outcomes/history, SQL migration, new dependencies/services, active runner/producer wiring, financial changes or changes to editor/manual/scheduled/backtest/$vars behavior. Synthetic checkpoint is opaque; no live $vars checkpoint/handoff authorized. No Redis Cluster/Sentinel/failover, universal exactly-once or host-loss guarantee.

## 2. Revised gates — start now, verify before acceptance

| Gate | Meaning | When |
|---|---|---|
| D0 | #1075 merged; current codecs available | Satisfied at plan creation |
| D1 | Implement and run inactive authority on harness-owned disposable Redis with independently verified identity and local durability configuration | During A2.2/A2.3 development |
| D2 | Actual operation-specific Redis transitions, real fault/concurrency tests, exact records, timings, review | Before claiming A2.2/A2.3 complete |
| Q1 | Full intended-deployment qualification including remaining provider/volume/capacity/ACL/transport negatives | Deferred, mandatory before active protected integration/rollout |
| R | A2.4, A2.5/A2.6, A3, B1/B2, C1/C2 integrated gates and explicit rollout approval | Future |

Start coding immediately; no additional full Q1 paperwork/qualification-tooling PR required. Before any real authority test mutation, verify an isolated approved maintained pinned Redis >=7.4.12, explicit authenticated standalone primary and selected DB, independent owned target/epoch, actual AOF enabled/always/no skipped rewrite/no truncated load/noeviction and healthy writable private storage with finite memory/disk budget, required commands and actual key/script permissions. Reuse already tested Linux path if available/approved; not production or shared active .env. Perform actual same-connection fsync, process crash and failure tests on owned target during D2. Prior #1075 smoke evidence supports starting development, not a blanket pass for a different instance. Full provider setup/reinstall/Windows/WSL2 and intended deployment capacity/volume qualification can wait; test environment's own safe capacity cannot. If real Redis not available, implement code and fixtures but mark D1/D2 unverified, no production use and no claim of completed verification. Never bypass identity/ACL/durability checks or kill unrelated Redis. Do not install/change provider or access active trading without permission.

## 3. Chosen architecture and files

Reuse one stable activation hash and existing canonical bytes. Compare alternatives: generic distributed lock lacks atomic checkpoint/fence binding; per-operation multi-key transaction/SQL or another database increases failure surfaces and latency; Lua checked exact-byte CAS with a dedicated writer retains one existing authority and bounded operations. Use simple EVAL first (no new script cache abstraction); EVALSHA only if needed, fallback strictly confirmed NOSCRIPT. No Redlock, new service or schema migration. Keep current codecs intact where possible.

Suggested implementation files under coreza-backend/src/live/redis/:
- ownershipTransitions.ts (operation-specific bundled Lua, bounded snapshot and transition protocol);
- redisOwnershipAuthority.ts (supported typed façade, verifier and private ioredis writer with its exclusive mutation, barrier and revalidation queue);
- authorityKeys.ts only if useful for shared layout/limits; minimal additions to existing codec exports if needed.
- tests/live/ ownership/durable writer focused suites and reusable test-support isolated registration proof/journal and Redis fixture. Follow actual Jest scripts/dependency conventions. No active imports from WorkflowRunner, manager, market producer or setup startup.

Narrow interface Pick<LiveEventAuthority, "readActivation"|"acquire"|"renew"|"beginDrain"|"release"|"markRecoveryRequired"> plus explicit bootstrap and activation-only reaffirmDurability. No full-interface cast, no fake readDelivery=null or unsupported success. Use existing TransitionResult, ActivationRead, OwnerLease, DurabilityConfirmation types; private genuine confirmation construction only on successful writer path. No execution token. Snapshot caller inputs before async work; do not accept caller-supplied Redis key or proof flags. Bind allowed owner ID and consumer mapping independently for each isolated runner. Keep production construction unavailable, not a mutable enable flag.

## 4. Task A — Persisted protocol and independent registration

### A1. Fixed hash layout

Pin exact v1 fields before coding: schema, bootstrap, state, reaffirm (initial empty marker), usedBytes (canonical bounded accounting). Suggested fixed five fields; if a separate bounded authority-time high-water scalar is needed, document exact sixth field and validation. No fake claim/index fields. Preserve existing v1 canonical bootstrap/state bytes; incompatible future format must be versioned. Stable root from activationRootKey. Future claim/event fields reserved for A2.4. Atomic bounded read validates TYPE, PTTL=-1, HLEN exact, HSTRLEN per field before HGET/HMGET. Exact immutable evidence and mutable bytes, no HGETALL/KEYS/SCAN, no TTL or delete, unknown/corrupt state fails closed. No progress updates or change to original checkpoint in this slice. Use existing decodeActivationBootstrap with independent registration evidence and encode/decodeActivationState; exports for max bytes can reuse existing constants. Do not reimplement codec in Lua or use cjson reserialization as canonical bytes.

Document numeric per-record/root/tenant/authority budgets from test manifest and actual headroom, include duplicated base64 checkpoint and metadata/AOF overhead. Reserve bytes for first recovery block and marker; atomic usage validation and capacity checks on each write, normal operations cannot consume recovery reserve. Bound total scope count, arguments, field lengths and queue; independent fixed manifest assigns disjoint budgets across scopes, avoid unnecessary distributed quota subsystem. Distinguish payload accounting from Redis physical memory/disk usage; measure both. If reserve exhausted, pause uncertain; no deletion to recover space.

### A2. Registration and continuity

Test-harness verifier provides independently approved scope, source, graph/generation/group, authority epoch/DB, evidenceRef, original checkpoint digest/revisions and newness. Use bounded manifest and independently retained durable attempted marker outside Redis history under test, coordinated across contenders. Prefer exclusive creation of per-scope reservation file in harness-owned private directory with fsync file and containing directory; durable reservation must precede possible bootstrap mutation, never unlink to retry. Record expected-existing on confirmation without losing attempted identity. Reject absent/corrupt/rollback/unverified evidence; no treating absent Redis root as fresh. Existing scope loss => uncertain. A crash before write may strand a reserved scope: deliberate conservative tradeoff, operator reconciliation only, no auto repair. Use explicit verified restart continuity and isolate old writers; runId is process identity, not storage epoch. No production control-plane implementation or new database.

Unique cryptographically random server-generated owner ID per runner instance/restart (randomUUID), not workflow/PID/hostname or reusable worker label; same ID for its valid renew/drain/release. Owner grant and consumer binding tied to trusted registered instance. Independently bound expected source required at all reads and transitions. Reject foreign/unverified caller without mutating other scope. Tests O1/O2/O6.

## 5. Task B — Actual operation-specific atomic ownership (A2.2)

Prefer bounded validated TS pre-read + exact byte CAS in one Lua operation; script compares exact immutable and prior mutable record, schema, type/no TTL, quota, trusted source, full observed ownership/revision and time eligibility, checks operation-specific next state, then one final HSET. Trusted internal TS constructs canonical next bytes; do not expose arbitrary caller-provided next-state CAS. Lua validates relevant current/next scalar fields and invariants using decoded values only where safe; no numeric conversion of fence/revision, no cjson reencoding of records. Validate next bytes with existing codec; enforce unchanged checkpoint/source/progress/oldestUnresolved and preserved first block. Precompute result and perform all checks before final write. Lua atomic visibility is not rollback; no fallible trailing commands. Bounded read/checks and final mutation same root, no interleaved check/use race. No-op rejection leaves exact previous bytes unchanged.

Use Redis TIME milliseconds in atomic eligibility checks. For canonical next timestamps prefer bounded server-time sample in pre-read + checked freshness in script; compute next expiration/recordedAtMs from verified sample, reject delayed or future sample and expired lease using actual TIME. Pin finite defaults before implementation (proposed test defaults: lease 30s, renew window last 10s, command 3s, local fsync timeout 1.5s, freshness 1s; adjust together based on measured target and ensure deadline covers barrier/network). These are starting test values, not production SLOs. Use monotonic elapsed clock to reject delayed usable results and detect authority time discontinuity, preserve bounded last observed time in root/session as needed; do not claim wall-clock rollback safety without evidence. On clock uncertainty pause, do not resurrect expired ownership; require recovery after unverified continuity. Rev/fence exact 32-digit decimal, no Number/tonumber/INCR wrap; exhaustion fail closed. First ready rev1, fence1 first grant; each state-changing mutation increments revision, new grant increments fence; reaffirm marker-only keeps logical revision.

| Operation | Exact semantics |
|---|---|
| bootstrap | independently durable reserved authorization, atomic absence and creation of exact immutable+mutable root; ready rev1; confirm |
| readActivation | bounded validated snapshot; present/absent/uncertain; absent only verified fresh registration; no durability authorization from read |
| acquire | reject null expected, compare exact observed ownership/revision; ready/clean released/eligible expired clean scope; live competing/same owner rejected; fence/rev increment |
| renew | current exact owner/fence/revision, unexpired allowed lifecycle, same fence, new revision and bounded expiry; no resurrection or block clear |
| beginDrain | current exact valid owner, active -> draining, no fresh work, preserve block/checkpoint; rev+1 |
| release | current valid drained owner; stopped retained fence/block/checkpoint; rev+1; no implicit deletion/retirement |
| markRecoveryRequired | valid current scoped owner; first persisted reason/block ID/locator/time, preserve original block; confirmed recovery_required or contract-consistent applied block |
| blocked takeover | eligible expired/released blocked scope, higher fence and rev, recovery_required only; never normal running grant; retained first block |
| reaffirm activation | exact target/revision/state/owner/fence and verified continuity; new actual marker; no logical mutation/permit/clear |

Explicit lifecycle: ready (rev1/unowned), running (active/no block), draining (held draining/optional block), stopped (released/retained fence/optional block), recovery_required (held/required block). No claim or progress until A2.4; block may be synthetic scoped reason without invented claim. Define legal recovery-only renew/drain/release with no route to clean running; no resolveRecovery. Expired lease remains stored evidence. Recovery-only acquire result must not expose a normal runnable grant; current recovery owner can be inspected by validated read. Result matrix: proven no-write stale_owner/source_mismatch/revision_conflict/precondition_failed => rejected; confirmed mutation => applied; confirmed persistent recovery block => recovery_required; any ambiguous mutation, corrupt or missing expected state, unknown continuity or unconfirmed block => uncertain. Existing block readback alone not confirmed; exact reaffirmation where eligible. Do not return applied solely because new state appears in storage. All supported mutations go through Task C; no public unsafe intermediate authority.

## 6. Task C — Actual durable writer (A2.3), same PR

Use backend installed ioredis with existing explicit market URL parsing (do not use reconnecting marketRole). Strict independently verified disposable connection, no queue/cache fallback, Sentinel, pooled swap, transparent reconnect, offline queue, automatic resend, retries after uncertain replies. Verify authenticated direct peer/TLS if applicable, role/primary/DB and epoch; capture physical socket identity/session generation, not merely URL. Bound connection/command/barrier deadlines and queue/backpressure. Separate read/blocking client. Per-activation serialization and one writer-exclusive mutation+barrier pair across scopes. One writer initially; no speculative connection pool. No side effects at import.

1. Bounded snapshot and preconditions, check current writer/session and verified continuity, capture expected result and monotonic start. Execute operation-specific atomic script. Known no-write rejection needs no barrier; malformed or unknown reply uncertain.
2. For any applied/recovery block mutation issue WAITAOF 1 0 <positive bounded timeout> outside Lua/MULTI on exact same uninterrupted physical connection; require exact [1,0] via requireLocalFsync or equivalent existing helper. No interleaving other writes, no reconnect/resend, no separate-connection barrier or automatic retry. EVAL simple; only confirmed NOSCRIPT can fall back if using EVALSHA.
3. Recheck resulting exact state/fence/revision and lease authority TIME + conservative monotonic expiry and session identity before returning usable result. For release verify released target, not held lease. Historical confirmation not proof of still-current ownership. No result if post-confirmation check uncertain/expired. Every later mutation repeats atomic fence check.
4. Lost mutation reply, timeout, failed barrier, connection/authority change, corruption or delayed expiry: fail closed, latch scope or all writer scopes if session uncertain, invalidate usable handles, fail queued work, quarantine/close affected writer, structured bounded sanitized reason even LOG_LEVEL=silent. Differentiate known no-write rejection from ambiguous mutation. Do not claim durable recovery block unless confirmed. New session/restart requires independent continuity and recovery-only authorization, not automatic latch clear or resume. Reconcile exact state; readback never retrospectively grants applied result or permit.
5. Activation reaffirmation: exact current target bytes/revision/owner/fence with verified continuity and valid recovery owner, write unique bounded attempt marker tied to target revision/digest/fence (non-no-op, not unrelated write); same barrier and post-check; logical revision unchanged. Return genuine activation-only DurabilityConfirmation, bind to session/target, not normal ownership grant. No ACK, dispatch, permit or clear. Old confirmation not transferable to changed target. No host-loss/promotion promise.

Keep actual callable implementation inactive. If tests cannot run, report unverified rather than return fake success or add mock-only authority.

## 7. Task D — TDD, real failure tests and acceptance

Use approved harness-owned Redis, explicit isolated namespace/DB and independent expected-state oracle. Verify before write/fault, kill only verified owned process, retain failure evidence. Actual two independent process/connection contention; use deterministic fault injection after actual mutation separately from process crash. No active broker/SQL or real trades. Verify exact state bytes/digests and unchanged state on rejection; not only status codes.

| ID | Required case / success criterion |
|---|---|
| O1 | Concurrent bootstrap, reservation crash before/after mutation, known missing root and lost/corrupt journal; one initialization, no fresh retry |
| O2 | Competing owners, duplicate acquire, same workflow different runner/restart IDs; one eligible grant, exact fence/rev |
| O3 | Renew/drain/release, stale fence/revision, expiry and no resurrection, concurrent mutations; correct lifecycle and retained checkpoint |
| O4 | Clean takeover higher fence, blocked takeover recovery-only, first block unchanged through renew/release/restart |
| O5 | >2^53 counters, max width/exhaustion, invalid time, stale sample, clock discontinuity/delayed fsync; no wrap or stale usable lease |
| O6 | Foreign scope/DB/epoch/group, root wrong type/TTL/corruption/oversize/unsupported progress, quota/reserve; no cross-scope write or default reconstruction |
| D1 | Actual mutation and local fsync on same physical writer, serialized pairs across roots, known no-write rejections skip barrier |
| D2 | Actual mutation lost reply, disconnect before/during confirmation, insufficient/malformed barrier; no applied/usable result |
| D3 | Current lease/revision change after confirmation, queue/session invalidation, no reconnect/resend; no stale authorization |
| D4 | Abrupt Redis restart retains exact fence/block/bytes; lost in-memory latch cannot permit resume; readback alone no fresh success |
| D5 | Conditional non-no-op reaffirmation exact target; stale target/owner/continuity rejection; no grant/clear |
| A1 | Actual final script command/key permission and bounds, denied operations fail closed; tenant/workflow/activation isolation |
| R1 | Existing backend identity and authority codecs, producer parity, focused build/typecheck and unchanged active call sites |

Use package-specific commands as actually configured; prior focused backend files tests/live/eventIdentity.test.ts and tests/live/authorityCodecs.test.ts, producer tests/liveEventIdentity.test.ts. Add new ownership/durableWriter tests and explicit real integration entrypoint. Record exact commands, tested SHA/dirty state, dependencies, actual counts/fault methods, expected/actual persisted bytes, barrier observations, failure reason, CI/baseline diagnostics. No claims from skipped tests. Check existing build/lockfile limitations separately, no unrequested dependency fixes. Measure p50/p95/p99 pre-read, script, barrier, post-check, total, queue/backpressure, throughput, stored bytes, memory/AOF and reserve under matched single/contending scopes. No new sync SQL or per-event renewal; parent 10ms compute/20ms processing p95 are future integrated targets, not ownership measurements. Preserve financial and execution parity by no active path changes.

## 8. Delivery and definition of done

| Task | Requirement | Verification |
|---|---|---|
| A | Real fixed layout and independent registration/newness, unique owners | O1/O2/O6 |
| B | Actual atomic lifecycle/fence/time transitions | O2–O6 |
| C | Actual durable dedicated writer, uncertainty/reaffirmation | D1–D5 |
| D | Real isolated integration, permission/size, regression, performance | A1/R1 + O/D evidence |
| Exit | Reviewed inactive A2.2/A2.3 delivered and verified | D1/D2 gates and explicit merge approval |

Implementation order: A then B and C coupled in same PR, tests throughout, actual integration before acceptance. No separate pure preparation deliverable. Rollback before activation is removal/revert of unused code only; never delete retained evidence or reset a fence; forward repair/versioned reconciliation if fixture data invalid. No active migration. If user prohibits testing, code can be delivered with explicit unverified status; no test or production readiness claim. Q1 outstanding target rows stay recorded and mandatory before protected integration/activation. No automatic merges.

Next A2.4 uses same root/authority/writer, extends versioned claim/progress validator and actual stream/PEL ordering, duplicate mapping, one-use permits and renewal coordination; then combined A2.5/A2.6, A3 and B/C phases. Do not start admission in this PR or leave ownership/writer as stubs. Current active execution, PortfolioManager, FillSyncWorker, RunSyncService, financial quantities and $vars untouched. ProtectedReady remains false.

## 9. Inactive implementation and acceptance status

The [isolated authority](../../coreza-backend/src/live/redis/redisOwnershipAuthority.ts) exposes the supported ownership methods, bootstrap, activation reaffirmation and shutdown. It has no active runtime caller. The [Lua protocol](../../coreza-backend/src/live/redis/ownershipTransitions.ts) uses six hash fields including `clockMs` and retains the merged bootstrap and state codecs. It bounds each root at 3 MiB, reserves 64 KiB of each root quota for recovery, and caps transition arguments at 5 MiB. The provisioned manifest limits the scope count to 32 and bounds total charges by tenant and authority. These are isolated fixture limits. The provider's measured memory and disk headroom still control its actual budget.

The [journal enrollment entry point](../../coreza-backend/src/live/redis/isolatedOwnershipJournal.ts) creates a new private directory and returns the manifest digest for independent retention. Opening an authority requires the expected digest, an owned Linux Redis process on an explicit authenticated IPv4 loopback port, exact executable and private storage identities, and a fixture owner's independent authorization binding the proposed owner and its consumers to the journal and Redis history. The authorization must distinguish a fresh session from a recovery-only session and attest each scope's reservation state. The writer also checks the Redis user, DB, durability settings, a finite configured maxmemory, disk headroom and the root command permissions. The journal never recreates an enrollment or removes a reservation.

The [private writer](../../coreza-backend/src/live/redis/redisOwnershipAuthority.ts) uses a 30-second lease, a 10-second renewal window, a one-second clock sample and queue limit, and a 1.5-second same-connection local fsync barrier. State readback and lease validity are checked before returning a usable result. Uncertainty quarantines the writer and settles queued work with an uncertain result. Session restart or possible journal rollback requires independent continuity evidence. The implementation does not support Windows, Redis failover, or active protected execution.

### PR #1088 minimal review follow-up

- **F1 implemented.** The writer lives in the authority module so raw construction and mutation stay module-private. The approved factory returns only bound authority methods. Both mutation paths run in the writer queue, and bootstrap reserves its enrolled scope durably before sending the mutation.
- **F2 and F5 implemented.** An approved recovery session may take over an expired, clean held lease only by persisting a first recovery block and a higher draining fence. A current blocked active owner may also drain and then release while preserving the original block. Confirmed blocked transitions return `recovery_required`.
- **F3/F4 deferred.** The writer retains repeated target checks. `memoryBudgetBytes` is the spare physical headroom required at each check, in addition to the manifest's payload accounting. A fit within the payload quota can still fail the physical headroom check. Measurement is required before changing either guard.
- **F6 and D1/D2 open.** No fixtures or tests were added. No tests, Redis operations, builds or benchmarks ran for this follow-up. The TypeScript and Lua checks and 62 matching full-backend diagnostics reported for the original implementation are historical. Actual Redis execution, contention, fault recovery, ACL denial, and capacity and timing remain unverified. Full intended-deployment Q1 remains required before protected integration.
