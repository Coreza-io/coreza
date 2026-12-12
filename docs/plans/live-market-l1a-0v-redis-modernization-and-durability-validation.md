# L1A-0V — Redis modernization, durable OMS feasibility and storage validation

**Status:** revised, streamlined upgrade-first plan (Dec 12, 2026). Redis-first is the provisional implementation architecture, not production storage approval. Port 6380 is unrelated to Coreza and strictly excluded.
**Target:** dev. **Parents:** [L1 reliability plan](live-market-l1-event-ownership-and-order-reliability.md) and [PR #1062 review remediation](live-market-l1a-pr1062-review-fixes.md). This separate work package delivers the minimum Redis upgrade and basic readiness gate now (F4). The full F1/R5 evidence gate moves to L1 integration/acceptance, using actual implementation rather than a standalone OMS prototype. It does not replace L1A/B/C or approve protected trading.
**Objective:** retain Coreza's current Redis-first, in-memory execution and asynchronous Supabase architecture if a modern Redis deployment can satisfy event and financial ledger safety and performance. Implement Redis provisionally for BOTH event ledger and OMS behind inactive protected-path gates, with Supabase asynchronous for history/audit. Evaluate hybrid or PostgreSQL only if actual Redis implementation cannot meet required safety, supported topology or performance. Do not implement multiple candidate production stores in parallel.
**Scope now:** supported Redis upgrade, configuration/startup, canonical stream endpoint, safe migration and minimal isolated durability smoke test. **Deferred:** comprehensive integrated performance/fault fixtures and final storage decision at L1 acceptance. No real-money orders, automatic live migration, new paid infrastructure, mandatory Docker install, schema change or protected trading enablement authorized by this plan. Keep manual/editor/scheduled/backtest behavior and existing LOG_LEVEL semantics. Do not implement a second production accounting engine.

## 1. Evidence and current gaps

User-provided local Windows audit, Dec 12 2026 (sanitized; no credentials or machine-specific paths committed):

| Observation | Port 6379 (configured Coreza) | Port 6380 (unrelated service; out of scope) |
|---|---|---|
| Server | Redis 5.0.14.1, standalone | Redis 5.0.14.1, standalone |
| Startup | Detached process, --port only, no config file | Auto-start Windows service with config file |
| AOF | Disabled | Disabled |
| RDB schedule | Empty / disabled | 900 1; 300 10; 60 10000 |
| XAUTOCLAIM / WAITAOF | Both absent (COMMAND INFO nil) | Both absent |
| Binding | All IPv4/IPv6 interfaces | IPv4 loopback |
| Replicas | 0 observed | Not inspected |
| Eviction / memory cap | noeviction; maxmemory 0 | Not inspected |

Both backend and market-stream .env files specify localhost:6379 for REDIS_URL, REDIS_QUEUE_URL and REDIS_CACHE_URL; actual running process overrides and connection identity not yet verified. **The user confirmed that port 6380 is unrelated to Coreza.** Its historical read-only audit is retained for context only, not as a candidate for Coreza or a reason to change that service. No additional inspection of its keys, clients, data or configuration is needed. Port 6379 is the only existing local instance in Coreza migration scope, subject to verified effective connection and ownership. No external reachability/authentication or existing persistence files verified for 6379. AOF last-write status ok while AOF disabled is not durability evidence. Coreza's current 6379 instance fails the proposed OMS gate; no actual loss incident established.

Reopened dev sources for this plan (pin exact dev commit before each implementation PR):
- [setup/setup.js](../../setup/setup.js) checkAndStartRedis accepts a version-looking binary, starts detached redis-server with --port 6379 only, and directs Windows users to an old native port. It does not prove connected server version or persistence and can attempt startup despite another process occupying port.
- [setup/service-startup.js](../../setup/service-startup.js) redisOptions and verifyRedis resolve queue/cache per service (URL/Sentinel/TLS), then check PING. Startup success is not a ledger capability check. Reuse current launcher, env preservation and service-lock contracts.
- [docker-compose.yml](../../docker-compose.yml): Redis 7 floating tag, separate queue (no AOF/RDB, allkeys-lru, 256 MiB) and cache (AOF, volatile-lru, 512 MiB, volume). Producer appends via cache; runner uses dedicated queue connection. This is a real split-topology risk. [render.yaml](../../render.yaml) points queue/cache to one managed service, but actual capabilities unknown.
- Backend and market-service use existing ioredis; no new runtime dependency needed for prototype. Current runner attempts XAUTOCLAIM and tolerates failure; legacy Redis 5 has no such command. Current history TTL/trim, order cache TTL and GET/SET intent are independent correctness gaps: changing Redis config alone cannot implement L1.
- L0 v2 reference means: run-create 1.626 ms, outcome 3.050 ms, ACK 1.466 ms, background SQL batch 125.11 ms, gateway/eligible-bar to order-intent selection 9.67 ms (6 observations). These are not durable-write or individual RPC measurements. No performance guarantee follows.

## 2. V0 — proposed failure model and deployment contract

Proposed initial support: one modern standalone Redis authority on persistent storage with verified local fsync, no automatic promotion, abrupt backend/market-service and Redis process crash/restart on intact storage, transient network failure, memory/disk pressure and lost replies. Zero lost *durably authorized* order intents, reservations, owner fences, required input/checkpoints and acknowledged FULL history within this approved scope. Explicitly distinguish Redis command reply, durable application authorization, broker acceptance, source ACK and published audit. A command not yet durably confirmed never permits broker dispatch or source ACK.

Host/persistent disk loss, storage that lies about flush, corrupted AOF, restore to an older point, unverified failover and network partition/split brain are outside automatic standalone recovery. Require fail-closed start/resume, independent deployment/activation epoch continuity evidence (not only a marker on the same potentially rolled-back disk), old writer isolation, broker/portfolio reconciliation and explicit operator approval. If epoch/fence continuity cannot be proven, do not resume old activation or dispatch replacements. Async Supabase audit is useful evidence but cannot be claimed as zero-RPO backup. If product requires automatic host-loss/failover with zero acknowledged loss, standalone Redis is insufficient; compare other authoritative designs under that stronger failure model. No universal exactly-once external order claim.

Separate pre-admission market delivery loss (including Pub/Sub disconnects) from accepted event durability; detect source gaps where evidence exists, pause and expose coverage uncertainty. Redis stream IDs are not contiguous counters. Define freshness/order policies; late fills still reconcile. Use one authority per invariant; Redis Cluster multi-key operations require same hash slot, and workflow/account keys must not be split across atomic boundaries. Initial validation may deliberately restrict to one standalone primary; no claim of Cluster/Sentinel protected support unless separately proven.

## 3. V1 — immediate upgrade PR and minimum readiness gate

### V1.1 Supported version and Windows/Linux/macOS paths
- Require a maintained, pinned Redis release with required capabilities for protected mode; Redis >=7.2 is the proposed feature floor, not a recommendation to install an unsupported minor. Confirm XAUTOCLAIM (6.2+) including deleted-ID response shape (7+), WAITAOF (7.2+), streams, Lua/transactions, ACL and persistence behavior on actual server. Capability and topology checks are mandatory even when reported version passes.
- Windows: prefer an official Redis container with persistent volume when an approved existing Docker runtime is available, or a maintained Linux Redis inside explicitly supported WSL2. Document Windows host/WSL endpoint, automatic startup and persistent storage behavior. Native compatible implementations require separate version, command, persistence and licensing validation; do not silently install an old native port, paid server, Docker Desktop or WSL feature. Offer clear manual prerequisites/external endpoint option; do not assume admin rights, internet or virtualization. Linux/macOS use supported official packages/containers, pin release and verify package/image provenance. Check actual server, not redis-cli or PATH binary alone.
- New setup: reuse a healthy compatible configured endpoint; only start a managed local instance if explicitly selected/owned and port free. No second detached process on every setup/start. Discover Windows services and listening endpoints only as needed to verify Coreza-owned resources and port conflicts; do not stop/overwrite arbitrary Redis processes. On this installation, the unrelated auto-start Redis service on 6380 (including its process, service registration, config, persistence files and data) is explicitly excluded. Do not select it as a fallback, reuse it, migrate it, benchmark it, restart it, reconfigure it, change its startup mode or uninstall it. Match ownership by verified endpoint and process/container identity, not by service or executable name alone; do not run global redis-server process kills or shared package removal that would disrupt the unrelated service. Reuse existing VS Code/terminal startup behavior.
- Persist explicit managed configuration and data path outside source checkout, with restrictive permissions, loopback-only local bind, protected mode, appropriate auth/ACL and TLS for remote endpoints. Docker host ports loopback-only if exposed; no secrets in command line, repo or logs. Retain installer env merge/encryption-key preservation and existing cloud/Sentinel settings. Never CONFIG SET/REWRITE remote or pre-existing server automatically.
- Use AOF enabled, appendfsync always as the initial conservative local candidate (not a final performance decision), noeviction for critical authority and a persistent data volume. AOF everysec with explicit verified WAITAOF may be evaluated later on actual L1 implementation. Define bounded count/byte/age and memory/disk headroom; Set bounded memory only after sizing; no arbitrary fixed production quota. Reserve recovery capacity; pause admission before OOM/disk full. Separate eviction-eligible cache logically or physically from critical records; Redis logical DBs do not isolate eviction or process memory. No new paid infrastructure; reuse existing server only if safe.

### V1.2 Read-only audit and capability gate
Extend setup/service-startup with shared sanitized diagnostic contract and tests. Inspect effective env resolution for each process (including process-level overrides, URL/DB, Sentinel master, TLS/auth); do not print secrets. Report server version/run identity, primary role, actual capability response, AOF enabled/fsync/write/rewrite status, RDB schedule, persistence directory/volume evidence when accessible, eviction/maxmemory, memory/disk pressure, replication/failover and relevant ACL restrictions. CONFIG/INFO may be denied by managed service: request provider evidence, mark unknown rather than invent settings. PING remains readiness only. Do not equate AOF enabled or a successful probe with a passed fault test.
- For existing legacy runtime, warn/report incompatibility without silently breaking backtest or editor startup; new managed installs should use supported defaults. Future protected activation must fail closed on missing capabilities/durability evidence; keep protected runtime disabled now. Do not silently downgrade a protected activation. Use existing lifecycle status and LOG_LEVEL for optional details; safety status independent of log level.
- Add explicit canonical live stream role for both producer and consumer (candidate env `REDIS_MARKET_STREAM_URL` and matching Sentinel mapping; names/precedence reviewed before implementation). Same authenticated primary/logical DB, generation-specific registration/key/group, separate bounded producer/ledger connection from blocking consumer. Queue remains BullMQ; cache remains ordinary state/cache. Can map roles to same existing Redis if verified, no automatic third server. No silent fallback between split endpoints.
- Prove both independently running services resolve same logical stream by a bounded random challenge XADD/XREADGROUP/ACK on isolated disposable namespace and exact cleanup; never create test entries in trading stream. Include reconnect and wrong-DB/master cases. Align L0 clock probes with actual stream authority. For existing split Compose transport defect, separate reviewed routing fix/cutover; retain legacy editor/fill routing unless separately audited.
- Update Compose, env examples, setup guide and Render/external deployment instructions. Replace floating server tag with reviewed pinned supported tag/digest, managed persistent volume and explicit config for the provisional Redis role now; comprehensive benchmark approval is not a prerequisite to this upgrade. No deployment push in validation PR. Managed services with unsupported commands/persistence must not pass protected gate.

### V1.3 Minimum readiness gate (complete before advancing beyond contract/identity work)

One focused upgrade PR targeting dev, separate from #1062. Reuse available compatible Redis or provide supported installation instructions; do not automatically install an unapproved platform or replace the shared Windows Redis package. Complete safe migration procedure in section 6 before any actual Coreza cutover.

| Check | Minimum pass evidence |
|---|---|
| Modern server | Maintained pinned Redis >=7.2 and actual XAUTOCLAIM / WAITAOF capability on intended instance |
| Persistence | AOF enabled, appendfsync always (initial candidate), noeviction, persistent writable volume, healthy AOF state; no automatic failover assumption |
| Basic recovery | On a separate harness-owned disposable Redis, write uniquely identified synthetic records and confirm required local durability; abrupt process kill and restart on same volume; exact records/digests restored, stream/group pending state and fence/intent sentinel retained |
| Uncertain durability | Failed/insufficient confirmation or disconnect is not a success; smoke fixture fails closed; no live broker or new production OMS required |
| Transport | Backend and market service resolve same intended stream endpoint/DB; bounded isolated write/read/group/ACK challenge, no routing to unrelated service |
| Compatibility | Setup/start/reinstall, occupied port and existing config preservation; legacy behavior smoke checks; port 6380 remains running and unchanged |
| Cutover | Only if explicitly authorized; reconcile active trading and preserve required state per V4; no automated destructive migration |

The smoke test can use a small standalone Node/ioredis fixture with a handful of synthetic records and a disposable server, not a new ledger/OMS prototype. Record version, configuration, identities, fault method, exact readback, and pass/fail/unknown. An isolated abrupt process restart is necessary but not proof of power-loss, financial invariants or complete OMS durability. If an upgrade/check cannot be performed in the target environment, report the blocker; do not claim completion. Contract and pure identity work may proceed in parallel, but the provisional protected Redis integration requires the minimum gate and reviewed contract. No production protected activation.

## 4. V2 — deferred integrated benchmark (during L1 development/acceptance)

**Deferred, not required in the upgrade PR.** Benchmark actual L1A/B/C implementation as it becomes available, then repeat against the integrated path before protected rollout. Do not build disposable parallel OMS implementations or a comprehensive standalone comparison framework now. Reuse focused integration tests and existing L0 instrumentation. The following are optional file suggestions for the later acceptance phase (adapt to repository conventions, reuse ioredis and Node built-ins):
- `coreza-backend/scripts/benchmark-live-ledger.cjs` — run matched workload and emit JSON/CSV summaries.
- `coreza-backend/scripts/test-live-ledger-recovery.cjs` — orchestrate disposable test process and fake broker.
- `coreza-backend/tests/live-ledger/` — isolated Lua/transaction fixtures, independent expected-state oracle, regression tests.
- `docs/plans/evidence/live-ledger/` — sanitized report template; keep raw local logs/private data outside Git.
- Optional disposable compose profile and PostgreSQL fixture using separately approved test database/schema; no production schema or Supabase service-role secret in fixtures.

Safety: default mock/synthetic mode; require explicit disposable endpoint and unique test namespace. Verify test server identity and harness ownership before any kill/restart/config mutation/disk-full test. Never accept current Coreza port 6379 or unrelated port 6380 as test targets (6380 is excluded even from non-destructive benchmark workloads); use isolated ephemeral/random ports/containers, separate volumes and constrained resources. No real brokerage credentials/API calls, no production DB writes, FLUSHALL/FLUSHDB or destructive commands against user endpoints. On cleanup remove only harness-owned resources, preserve evidence on failure. Refuse if endpoint cannot be proven disposable. No setup auto-upgrade during benchmark.

### V2.1 Test candidates and durability barriers
| Candidate | Purpose |
|---|---|
| R0: existing Redis 5 / no persistence (isolated clone or historical L0 reference) | Baseline only, not eligible; no pretending modern primitives work on Redis 5 |
| R1: modern Redis no AOF | Same modern engine performance control only |
| R2: modern Redis AOF everysec, ordinary reply | Demonstrate throughput/loss window; ineligible without verified barrier |
| R3: modern Redis AOF always | Candidate for local durable writes; verify actual flush/error behavior |
| R4: modern Redis AOF everysec + explicit WAITAOF at required barriers | Candidate if measured and proven |
| P1: PostgreSQL conditional transactions with synchronous_commit and fsync/WAL verified | Fallback benchmark with same invariants and payloads |
| H1: mixed event Redis / financial PostgreSQL | Evaluate only if evidence supports split; include cross-store recovery cost |

WAITAOF must run **after** the relevant successful write on the **same uninterrupted connection to the same primary**, outside Lua/MULTI. Use dedicated bounded connection/serialized request pairing, inspect returned local/replica counts (not just command success), require approved local=1 and replica requirement where applicable, finite timeout. Do not allow automatic resend/offline queue/reconnect to substitute a new session's barrier. A timeout, disconnect, insufficient counts or ambiguous write is not dispatch permission. Reconcile by authoritative readback and approved durable transition; no reusing a lost one-time permit. Do not assume pipelining or WAIT confirms disk persistence. AOF always still needs successful write/error and storage evidence. Neither WAITAOF nor replication ensures consensus or safe arbitrary promotion.

### V2.2 Equivalent logical workloads
Exercise the actual L1 implementation with real payload sizes and invariant checks, not SET/GET microbenchmarks or a separately implemented prototype:
1. owner acquisition/renewal/takeover with monotonically increasing fence and server-time lease, exact identity and original input/graph/checkpoint verification;
2. ordered fresh event claim + one-time execution authorization when safely combined; old/invalid/conflict entries cannot execute;
3. shared physical account reservation and stable logical action ID (independent fingerprint), exact decimal quantity/cash, intent/client ID and single-use dispatch authorization committed before mock broker mutation;
4. mock broker accepts/rejects/partially fills, delays/loses response, supports deterministic client-ID query variants; independent durable mock ledger records actual accepted orders; no broker dispatch on uncertain barrier;
5. durable outcome/checkpoint, exact FULL history obligation and watermark; no ACK until durable obligations, distinct quarantine disposition/ACK target; background idempotent audit/history publication;
6. resolve exact ACK receipts and unknown effects, dedup fills and release reservation only when evidence permits. Simulate current PortfolioManager allocation semantics; do not create parallel production accounting. Same guarantees for all candidates; compare no weaker fast path against durable alternative as if equivalent.

Redis Lua must validate all inputs, key types, bounds, fence and reservation before mutation; script atomic visibility is not rollback on script/command error. Test partial errors/OOM and design recoverable transition or prevalidated bounded writes. Avoid Lua floating-point arithmetic for money/quantities or fences beyond precise integer range; use checked exact decimal/fixed-point or lossless string approach and explicit overflow limits. For same-slot or standalone atomicity, record key topology/physical broker account identity and credential alias handling; no per-workflow reservation bypass. Verify financial allocation and fill results against independent oracle. Future Cluster requires separate architecture decision if one atomic boundary spans slots.

### V2.3 Performance workloads and measurement
| Fixture | Events | Order effects | Concurrent workflows |
|---|---:|---:|---:|
| Small | 10,000 | 50 | 1 |
| Medium | 100,000 | 500 | 10 |
| Large | 1,000,000 | 5,000 | 50 |
| Order burst / shared account | configurable | high density | 2+ competing owners |
| History outage / capacity | configurable | mixed | until configured safe high watermark |

Proposed sizes, not observed production traffic. Start small; resource-limited environments may run reduced fixtures with declared limits, not pretend large passes. Match input sequences, order density, payload/checkpoint/FULL bytes and synthetic broker timing; compare same storage/durability assumptions, network topology, pinned versions, cold/warm conditions and LOG_LEVEL silent/debug. At least five matched repeats; publish samples/counts, p50/p95/p99/max for claim, reservation, authorization, barrier, outcome, ACK, queue age, total receipt-to-order-intent and total event cycle (separate mocked broker wait); throughput, CPU/RSS, Redis memory, disk/AOF/WAL growth, bytes/round-trips, background sync/backlog, rewrite overhead, costs and recovery times. Test fsync/rewrite under realistic concurrency, not just idle commands. If Redis fails and PostgreSQL comparison is needed, measure individual RPC/transaction latency, not L0 batch upsert as proxy. Compare actual local topology and intended hosted topology separately; no claim local container results predict remote managed Redis. Benchmark without trading credentials. Parent local compute p95 <=10ms, local processing excluding external waits <=20ms are retained; also report inclusive durable/queue/authority time and proposed supported sustained rate with agreed SLO. Never hide new waits by relabeling them.

## 5. V3 — deferred integrated fault injection and recovery certification

Independent fsynced test manifest outside candidate store records unique event/action IDs, acknowledged durable permits, intended reservations, expected checkpoints/history versions/digests, source ACK evidence and mock broker executions/fills. Handle lost harness observation conservatively; record attempted vs confirmed separately. Reconcile exact identities and quantities after recovery; aggregate counts alone insufficient. Inject deterministic pause/kill at each boundary with repeated seeds and timing variation; record fault type, location, confirmed authorization, restart behavior and resulting state. Graceful shutdown is only a control, not crash evidence.

| Fault | Required result |
|---|---|
| Kill backend before/after claim or authorization; lost reply | No unauthorized dispatch, no fresh permit from readback; known committed records retained, unknown paused |
| Kill Redis after raw reply vs after durability barrier (before/after fsync), restart same intact volume | Distinguish unconfirmed writes; zero confirmed durable intents/checkpoints/fences/history lost in approved scope |
| Lose connection between write and WAITAOF, reconnect, insufficient return count | No broker dispatch/ACK from unproven barrier; no success on new connection |
| Owner A paused after final fence check, B takes over, A resumes | No replacement order from lease expiry; retain outstanding authorized attempt/reservation, reconcile old request; stale state writes rejected |
| Broker accepted then lost response; delayed response, duplicate/early/late/partial fills | Exactly one accepted effect per logical action under supported mock/adapter contract; exact fill/reservation accounting; ambiguous unsupported paths paused |
| Same account 100 available, two concurrent requests 60+60; credential aliases; A=60/B=40 allocations | No over-reservation or cross-workflow liquidation; exact quantities and stable action identity |
| Action changes symbol/operation/qty at same slot; second intentional effect | Conflict/pause original; distinct stable slot for legitimate second action |
| Old pending >10, idle not yet eligible, deleted IDs, new event waiting | Bounded cursor/periodic reclaim, explicit source gap, no newer state advancement past unresolved older event |
| Malformed/stale envelope, duplicate quarantine, lost ACK, group recreation | Exact durable disposition, no fake FULL run, no false ACK or unsafe progression |
| Crash around outcome, FULL handoff, ACK or publication cleanup; SQL unavailable | No lost acknowledged FULL history, exact version/digest verification; pause before capacity exhausted |
| Memory limit/OOM, disk full, fsync error, AOF rewrite interrupted | No critical eviction or new dispatch on failed durability; recovery capacity preserved, explicit pause |
| Redis process restart vs OS/VM abrupt termination | Verify each fault separately on disposable volume; process kill alone does not certify power loss |
| AOF corruption/truncated tail, stale restore, primary promotion/partition | Detect or fail closed, no silent fence rollback or restart from stale ledger; require approved continuity and operator reconciliation |
| Stop/rollback, history clear, TTL horizon, long publisher outage | Never discard unresolved intent, reservation, required input or pending history; no unsafe fallback |
| External/manual/legacy account writer or unobservable balance drift | Shared authority or explicit account isolation; reconcile/pause, do not claim universal account consistency |

Run these tests incrementally as the corresponding L1 slices are implemented and complete them on the integrated system before protected rollout. Run no-fault and repeated fault cases; proposed minimum 20 deterministic repetitions per critical boundary plus randomized fault schedule, document sample size and failures. Zero failures in finite tests is evidence for tested configuration, not mathematical proof. If isolated OS/VM/failover testing unavailable, report unsupported/unverified scope; no production certification. Keep initial no-automatic-interrupted-replay policy from PR #1062 remediation. Focused integration tests remain mandatory in each L1A/B/C PR; neither the upgrade smoke test nor an individual slice pass is production OMS certification.

## 6. V4 — safe migration and rollback (now, only when explicitly authorized)

Do not touch the existing Coreza port 6379 during isolated validation. Port 6380 is an unrelated service confirmed by the user and is permanently outside this project's migration, backup, benchmark and rollback scope. First establish actual Coreza connections, services/clients, active workflows, open/pending/unknown orders, portfolio/fill backlog, stream PEL/unread entries, run-sync pending records, persistent/ephemeral variable state, BullMQ active/delayed jobs, cache and history keys on the verified Coreza authority only. Record only the Coreza process ownership, endpoint, configuration and data path without credentials. Do not inspect/export/migrate data from 6380; do not change its service or shared executable installation. If a candidate upgrade would affect the shared Windows Redis package or unrelated service, choose an independent side-by-side deployment or stop for operator review.

1. Install candidate side-by-side using approved deployment method and unused endpoint (e.g. isolated port 6381 if confirmed free), explicit config/volume and loopback. Perform the minimum recovery smoke test on a separate disposable instance, not the migration target; comprehensive benchmarks are deferred.
2. Before real cutover, authorized maintenance: pause new strategies/admissions, reconcile actual broker open orders/positions/fills and outstanding effects; drain or preserve pending streams/jobs/history, and honor variable activation interruption rules. Do not cancel broker-held protection automatically. If uncertainty remains, stop cutover and surface recovery state.
3. Create verified backup/export of needed live Redis state while old authority still accessible; old 6379 has no automatic persistence, so do not restart to create backup. Choose supported version-compatible backup/restore or typed migration after testing in disposable environment; no blind copy of old Windows files or all TTL/cache keys, no live dual writers. Inventory key types, TTL semantics, consumer groups/PEL, jobs, counts/identities, encryption/secret handling. Quiesce writers for final consistent snapshot; verify restore and exact required data independently. Any deliberate omission needs operator approval and documented recovery. Do not overwrite target/old volumes.
4. Switch both services' effective stream/queue/cache endpoints consistently as appropriate, using existing env merge/launcher and redacted backups; verify target identity, capabilities, group continuity and health, preserve old endpoint for rollback. No silent generation relabeling or replay of stale market signals. Start with no protected trading; validate legacy runtime separately with paper/mock only.
5. Rollback only after stopping new writers and reconciling any state/effects created on new authority; never point back to stale old Redis to resume orders. Preserve both evidence sets, unknown orders and new pending histories; allow retirement of the verified old Coreza 6379 process only with explicit approval. Never retire or alter the unrelated 6380 service, and never delete/uninstall a shared Redis package or data automatically. Provide Windows, Linux, Docker and external endpoint runbooks.
6. Protected rollout is a later L1 gate, not installer success. New install may use modern verified transport, but protected OMS stays disabled until full L1 implementation, account policy and fault acceptance.

## 7. V5 — final authority decision at L1 acceptance (deferred)

Before protected rollout, review actual Redis-first implementation evidence. PostgreSQL and hybrid comparisons are conditional fallback work only if Redis fails a required invariant, supported deployment or approved performance target; do not build or benchmark them just to begin L1. Required report: version/topology, failure budget and storage assumptions, signed-off support limits, exact workload/commit/config, raw result references (sanitized), measured round-trips/latency and storage capacity, fault manifest reconciliation, unresolved gaps and operating cost. Select one authoritative store per invariant; no implicit cross-store atomicity. For mixed authority, design explicit recoverable handoff and independent dispatch fencing: a Redis owner assertion alone cannot grant SQL mutation; unknown intent/reservation must survive cross-store failure; no automatic replay. Supabase remains asynchronous history/audit if Redis meets all approved invariants. PostgreSQL candidate itself needs verified durability, failover and benchmark evidence; do not assume it passes.

| Gate | Acceptance |
|---|---|
| Version and transport | Supported tested commands; producer/consumer same intended endpoint and DB, no silent fallback |
| Acknowledged durable intent loss | 0 within approved failure model |
| Replay-induced duplicate accepted orders | 0 in supported fixtures |
| Stale-owner state mutations / over-reservations | 0 |
| Unresolved reservation/fence/checkpoint loss | 0 |
| Acknowledged FULL history loss / false ACK | 0 |
| Critical eviction / unsafe TTL cleanup | 0 |
| Unsupported failure or unverified continuity | Explicit pause/reconciliation, no auto dispatch |
| Performance | Parent targets plus approved inclusive latency/throughput/capacity SLO; report every tradeoff |
| Existing behavior | No unintended changes to backtest/manual/editor/scheduled/runtime; separate rollout review |

Decision order: (1) approve the provisionally implemented enhanced Redis-first event + financial ledger if verified; (2) Redis event authority + PostgreSQL financial authority if financial durability cannot be met by Redis but event contract passes, with cross-store proof; (3) PostgreSQL event and/or financial authority if required and meets measured contract; (4) no eligible authority => keep protected disabled and revisit failure model/deployment with maintainers. Do not silently relax zero-loss requirements or add synchronous SQL for every event solely to obtain a passing design. No final selection from this plan.

## 8. Streamlined implementation PR sequence and dependencies

| Order | Slice | Deliverable / gate |
|---|---|---|
| Now | New PR: V0/V1 + V4 runbook | Supported Redis upgrade, explicit AOF/noeviction configuration, startup capability check, canonical stream connection verification, small isolated abrupt restart smoke test, migration/rollback safeguards; no protected activation |
| Parallel | Existing PR #1062 | Fix all five contract/ADR review findings; explicitly prefer provisional Redis-first for event and OMS, asynchronous Supabase; no production authority approval |
| Next | L1A-1 | Deterministic identity helpers and fixtures after contract review; may proceed alongside upgrade |
| Next | L1A-2 / A3 | Actual Redis-first fenced event ownership and ordered recovery behind inactive gate after minimum readiness and provisional design review |
| Next | L1B-1 / B2 | Actual Redis-first intent, reservations, single-use authorization and reconciliation; per-slice tests, reuse PortfolioManager/FillSyncWorker |
| Next | L1C-1 / C2 | Actual recoverable checkpoint, safe ACK and bounded background history sync; per-slice tests |
| Acceptance | Deferred V2/V3 | Comprehensive integrated durability/fault and performance tests using actual L1 code; scale tests as needed for supported capacity |
| Acceptance | V5 | Final Redis approval or evidence-driven hybrid/PostgreSQL fallback; only after required integrated tests, operator/rollout review |

This sequencing supersedes earlier pre-implementation comprehensive benchmark/authority signoff gates. A reviewed **provisional** Redis-first decision plus V1 minimum readiness allows isolated/inactive L1 implementation, including actual ledger code, without waiting for V5. Do not activate protected live/paper trading or mutate production ledger schema before final acceptance/explicit approval. No separate OMS prototype, mandatory PostgreSQL comparison or million-event benchmark is required to begin L1. Large load tests are required only to validate the supported capacity being claimed. If Redis fails, stop protected rollout and revisit design; no silent safety relaxation.

Keep implementation PRs reviewable; the immediate modernization PR may be split only if necessary. Test installer/launcher on supported platforms, fresh/reinstall, occupied port, unrelated Redis service on 6380 left running and unchanged, legacy Coreza service, remote endpoint, auth/ACL, process overrides, unavailable commands, no Docker/admin privileges and preserved env/encryption key. Use build/typecheck and focused regression tests for implementation PRs; disclose any skipped. L0 diagnostic flag remains LOG_LEVEL; no new logging flag.

## 9. References and status

Official Redis references for implementation review: [Windows/Docker installation](https://redis.io/docs/latest/install/install-redis/install-redis-on-windows/), [persistence](https://redis.io/docs/latest/manual/persistence/), [XAUTOCLAIM](https://redis.io/docs/latest/commands/XAUTOCLAIM/), [WAITAOF](https://redis.io/docs/latest/commands/waitaof/), [Cluster limitations](https://redis.io/docs/latest/management/scaling/). Recheck release support, license and actual server command semantics before selecting a distribution.

This documentation commit records the supplied local audit and reviewed dev source, proposed work and acceptance criteria. No Redis installation, config mutation, process stop/restart, benchmark, fault test, schema migration, source code change or PR merge performed. Actual deployment, minimum readiness smoke evidence, migration artifacts and supported failure model approval remain outstanding. PostgreSQL capability/latency comparison is deferred unless fallback evaluation is needed. Coreza's current 6379 instance must remain untouched until a safe cutover is explicitly authorized. Port 6380 is unrelated and must remain untouched throughout installation, validation, migration, rollback and cleanup; it is not eligible for Coreza cutover or retirement.
