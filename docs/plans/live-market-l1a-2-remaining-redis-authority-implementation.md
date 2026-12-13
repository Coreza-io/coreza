# L1A-2 — Remaining Redis authority implementation after PR #1075

**Status:** actionable implementation plan, 2026-12-13. **Target:** dev. **Preparation prerequisite:** [PR #1075](https://github.com/Coreza-io/coreza/pull/1075) at reviewed head 987d83c744d5c312f30cce0dec50ed1d0dcd28ee; it includes #1072 and F1/F2. Both PRs are open at plan creation. Confirm latest heads and merge only with explicit approval. Merge #1075, not both overlapping implementations, unless the maintainer explicitly chooses to consolidate them another way. Close superseded #1072 only with approval. This document supersedes the older execution sequence's reference to merging #1072, not its technical safety requirements.

**Normative references:** [Redis-first ADR](live-market-l1a-storage-decision.md), [EventLedger](../../coreza-backend/src/live/eventLedger.ts), [minimum V1.3 qualification](live-market-l1a-0v-redis-modernization-and-durability-validation.md#v13-minimum-readiness-gate-complete-before-advancing-beyond-contractidentity-work), [consolidated detailed design and fixes](live-market-l1a-2-pr1072-bootstrap-validation-fixes.md), [ownership/durable writer](live-market-l1a-2-ownership-fencing-and-durable-writer.md), [parent admission plan](live-market-l1a-2-atomic-event-ownership-and-admission.md), [Redis runbook](../redis.md). Read these before implementation. Preserve their safety semantics and detailed fault matrices. This is the execution handoff for remaining work, not another request to implement only codecs.

## 1. Current evidence and delivery order

#1075 contains stable root, bootstrap/initial checkpoint binding, genuine decoded-object WeakSet, exact bounded mutable state and event input codecs, lossless 32-digit counters, bounded mirrored identity encoder and pure fixtures. Reported verification: backend focused 53/53, producer 29/29, focused strict TS check and producer build passed. Full backend build reportedly has the same 60 diagnostics on dev and PR head; producer installation used --no-package-lock because of a UUID lockfile mismatch. No CI runs were returned during review. These are reported results, not new verification by this plan. Record/reproduce on the merged head using normal dependencies where possible; track build and lockfile baseline defects separately, do not claim full clean build. No need to redo F1/F2 or introduce another preparation-only PR unless a concrete regression is found.

| Work package | Deliverable | Completion gate |
|---|---|---|
| M0 | Accept preparation prerequisite #1075 | Review/verify actual head and authorized merge; record build limitations |
| Q1 | Complete minimum Redis qualification | Actual evidence on approved disposable target and supported provider, not another design |
| A2.2 + A2.3 | Actual Redis ownership transitions + dedicated durable writer | Reviewed inactive authority implementation, real Redis concurrency and fault tests |
| A2.4 | Actual atomic admission + one-use execution permits | Reviewed inactive admission implementation, actual Redis source/PEL and duplicate/fault tests |
| A2.5 | Combined L1A-2 acceptance | Evidence for all gates and measured costs; no active trading integration |
| A3 | Next phase, not part of this slice | Ordered source recovery and coordinated registration/retention |

Q1 can start independently of M0. Actual Redis integration starts only after both M0 and Q1 are satisfied. Do not abandon the remaining implementation at another pure-state codec: the next eligible task when qualification is missing is to fix/run the qualification harness, record evidence and resolve real blockers. If a necessary test cannot be performed or the user explicitly requests skipping it, stop at that gate with exact outstanding command/evidence and reason. Do not waive V1.3 or describe missing scripts/writer as completed. User may explicitly authorize a separate qualification PR; this plan itself is not merge or cutover authorization.

## 2. Q1 — Execute the outstanding qualification (first actual task)

Historical operator evidence: both service audits on managed WSL2 Redis 8.0.5 matched primary/run ID and DB 0, candidate=true, standalone master, ACL sampled, XAUTOCLAIM/WAITAOF capability, AOF always, noeviction and healthy AOF. Pinned=false; persistentVolume and diskFree unknown; protectedReady=false. Earlier A1 tests 58/58. This does not establish actual transport, crash durability, storage continuity or current runtime readiness. Re-audit current intended target as needed. Qualify the approved version/build and intended provider; a disposable pinned Linux/Compose result cannot by itself qualify a different WSL2/native/Render deployment.

### Q1.1 Safe harness and audit fixes

Inspect actual dev files:
- coreza-backend/market-stream-service/redis-market.cjs (inspectRedis, redisOptions, probe)
- coreza-backend/scripts/redis-recovery-smoke.cjs
- docs/redis.md and existing setup provider tests.

Current smoke requires report.pinned=true (exact 7.4.12) and spawns the binary with env={}. It accepts a verified absolute Linux/WSL/macOS executable path, creates private Unix socket and temp directory, checks connected PID and dir, kills its own child and compares restored exact synthetic records/stream/PEL. Preserve those guards. Choose either verified pinned disposable executable already supported by harness, or a narrowly reviewed extension to qualify the approved compatible build (>=7.4.12, explicitly pinned/verified artifact identity for that test, required actual commands/config). Never replace pinned check with an unconditional candidate=true bypass. If managed WSL2 dependencies require LD_LIBRARY_PATH, allow only independently verified private executable/library directory from approved provider, not arbitrary inherited environment or shell. Keep --port 0 for crash harness, private dir/socket, child identity check and bounded exit; kill only verified owned child, no unrelated listeners/WSL shutdown. Preserve failure evidence with sanitized paths/identifiers as appropriate. Add focused guard tests and explicit negative confirmation case. Do not write a parallel ledger or OMS in the smoke harness.

Extend read-only qualification evidence to check aof-load-truncated=no, no-appendfsync-on-rewrite=no, healthy AOF/write state, noeviction, actual writable persistent storage, free disk/headroom and required capabilities. Audit sampled ACL alone does not prove actual authority-key permissions; verify intended isolated key/command ACL. No credentials in output. If a config command is denied/unknown, record unknown, not pass.

#### Q1.1a Authority command and ACL matrix (review refinement R6)

The current audit command list and representative strategy-key ACL sample do not qualify all future authority operations. Before accepting Q1 for the intended implementation, pin the actual Lua/reader/writer command inventory and verify capabilities and permissions using the intended isolated principal and exact disposable authority-root/stream key patterns. Use ACL DRYRUN where supported and bounded actual disposable operations to verify the final script, including commands executed inside Lua; a successful EVAL permission alone does not prove permission for its subcommands. Never broaden production ACLs to make an isolated fixture pass. Recheck the matrix when A2.4 adds commands.

| Required command / family | Purpose / bound |
|---|---|
| TYPE, EXISTS, PTTL | Verify root/schema eligibility and no TTL; distinguish missing from wrong type |
| HLEN, HSTRLEN, HGET/HMGET | Bound known field count and lengths before fetching exact named fields; atomic check/read to avoid size-check race |
| HSET | Single final bounded atomic mutation after all checks |
| TIME | Authority lease and block timestamp; safe millisecond arithmetic |
| EVAL or EVALSHA, SCRIPT LOAD if used | Actual operation-specific scripts; bounded arguments/results; only known NOSCRIPT fallback |
| WAITAOF | Same uninterrupted writing connection; positive bounded timeout, expected local count one |
| XRANGE | First eligible/exact entry with explicit COUNT; binary-safe fields, bound field sizes before returning bytes |
| XPENDING | Bounded range/count and expected consumer; reject unexpected earlier pending |
| XINFO GROUPS (and STREAM if needed) | Controlled registration/group cursor/stream metadata; bound group count and reply size; do not treat lag as proof |
| INFO, CLIENT INFO, CONFIG GET and other verified identity/ACL checks | Actual role, selected DB, config and authority connection evidence |

Inventory every additional command used by the chosen implementation, including script helpers and connection setup. Keep the probe-only XADD/XGROUP/XREADGROUP/XAUTOCLAIM/XACK/EXPIRE/DEL permissions separate from authority mutation permissions; A2.4 does not acquire permission to ACK, trim or delete real safety records. Do not assume client-side reply checking bounds server-side work: use fixed manifest limits for streams/groups/fields, bounded command arguments and preflight known field sizes; reject unknown or unbounded shapes before returning large values. Where a command cannot bound its own response, enforce the isolated source construction limits independently and fail closed on unexpected metadata; document limits and test them. Add denied-command, denied-key, oversized value, unexpected group-count and wrong-type cases. Q1 qualifies the minimum target and command set; final A2.2/A2.3 and A2.4 acceptance additionally verifies their actual script command inventory.

### Q1.2 Transport, recovery and provider evidence

Use separate approved disposable TCP endpoint for cross-service probe; do not point either existing active .env file at it or modify active port. Use temporary environment files/overrides scoped to test shells and verify actual effective route and selected DB in both package contexts. Existing produce/consume CLI disallows default port except isolated redis-durable Compose service; respect guard. Confirm endpoint ownership before writes. #### Q1.2a Executable Windows/PowerShell transport procedure (review refinement R1)

1. Inspect the existing approved provider/Compose configuration and choose a disposable instance on a separate free port (the runbook suggests 6381; check availability and never stop an occupying listener). Use a new private persistent directory/volume and isolated credentials, AOF always, noeviction, aof-load-truncated=no, no Sentinel. Record the exact approved launch command, binary/image identity, PID/container, endpoint, DB and storage path; verify the endpoint actually belongs to that instance. Do not launch through ordinary Coreza startup or reuse the active service profile. If no approved executable/provider is available, report that concrete blocker; do not invent a path or install a runtime.
2. Create a new private temporary dotenv file containing only the verified disposable route (REDIS_MARKET_STREAM_URL with percent-encoded credentials and explicit DB path), plus required verified TLS settings if applicable. Do not copy active .env files or echo credentials. Restrict access to the file and do not commit it. Use a clean child environment or remove conflicting inherited Redis settings in a dedicated test PowerShell session; Node --env-file does not override existing process environment values. Both contexts must resolve the same disposable route. Use the same absolute env file from both working directories. Do not disable TLS certificate verification.
3. Run both audits before generating the probe challenge. Verify candidate settings, identical runId and DB and independently verified disposable endpoint ownership; if anything mismatches, stop before any write. The existing challenge expires after 120 seconds, so immediately consume the returned challenge. No additional audit or dependency install between produce and consume. Use only the approved disposable file in the following script, started from the repository root in a dedicated PowerShell session with both packages' dependencies available.

```powershell
$root = (Get-Location).Path
$envFile = (Resolve-Path -LiteralPath (Read-Host 'Absolute private disposable env file path')).Path
# Dedicated test shell ONLY: remove inherited Redis overrides before loading this file.
Get-ChildItem Env: | Where-Object { $_.Name -like 'REDIS_*' } | ForEach-Object {
    Remove-Item -LiteralPath ('Env:' + $_.Name)
}
function Invoke-Probe([string]$dir, [string]$script, [string]$action, [string]$token = '') {
    Push-Location (Join-Path $root $dir)
    try {
        $argsForNode = @("--env-file=$envFile", $script, $action)
        if ($token) { $argsForNode += $token }
        $result = & node @argsForNode
        if ($LASTEXITCODE -ne 0) { throw "Disposable Redis $action failed" }
        return (($result -join "`n") | ConvertFrom-Json -ErrorAction Stop)
    } finally { Pop-Location }
}
$producer = Invoke-Probe 'coreza-backend/market-stream-service' 'redis-market.cjs' 'audit'
$backend = Invoke-Probe 'coreza-backend' 'market-stream-service/redis-market.cjs' 'audit'
if ($producer.candidate -ne $true -or $backend.candidate -ne $true -or
    -not $producer.runId -or $producer.runId -ne $backend.runId -or
    $producer.db -ne $backend.db -or $producer.db -ne $producer.selectedDb -or
    $backend.db -ne $backend.selectedDb) { throw 'Qualification audit mismatch; no writes' }
# Audit is not independent proof of ownership. Compare with the verified
# disposable instance manifest and required Q1 settings before continuing.
$producer | Select-Object version, runId, db, selectedDb, candidate, pinned, protectedReady
$backend | Select-Object version, runId, db, selectedDb, candidate, pinned, protectedReady
if ((Read-Host 'Verified BOTH identities match the owned disposable instance? Type YES') -cne 'YES') {
    throw 'No probe write authorized'
}
$challenge = (Invoke-Probe 'coreza-backend/market-stream-service' 'redis-market.cjs' 'produce').challenge
if (-not $challenge) { throw 'No confirmed challenge' }
$transport = Invoke-Probe 'coreza-backend' 'market-stream-service/redis-market.cjs' 'consume' $challenge
if ($transport.probeTransport -ne 'verified' -or $transport.runId -ne $producer.runId -or
    $transport.db -ne $producer.db) { throw 'Transport unverified' }
$transport
```

The script is an operator template requiring the independently verified disposable environment; it is not an automatic provider installation or permission to probe an arbitrary endpoint. Harden any automated version to compare the connected identity to the independently recorded manifest immediately before each write, not merely rely on the interactive confirmation or previous audit. If challenge expires, record failure and use a fresh verified probe; never reuse stale challenge or bypass the guard. Remove only the temporary test dotenv file when finished and stop only the owned disposable instance through the approved harness. Preserve sanitized evidence. Run wrong-route/timeout negative fixtures on separate owned disposable instances.

The CLI challenge is bounded and uses random expiring probe stream only; require matching primary/DB, exact nonce/entry, group read, reconnect/XAUTOCLAIM, ACK and exact cleanup, probeTransport=verified. Add wrong-DB/wrong-authority and timeout negative evidence. No claiming runtime producer/runner registration proof from probe connections.

Run independent crash fixture from Linux/WSL2/macOS with backend dependencies and verified disposable redis-server:
```sh
node coreza-backend/scripts/redis-recovery-smoke.cjs /absolute/verified/path/to/redis-server
```
Confirm [1,0] WAITAOF reply on same writer before killing child, restart same owned intact storage, new runId, exact original fence/intent/checkpoint/history sentinels and stream rows/PEL, reclaim/ACK evidence. Exercise insufficient barrier and lost connection cases: no confirmed success, no implicit retry; distinguish simulated transport faults from actual process kill. Failure results preserve evidence. This is process crash recovery, not power loss/host failover guarantee.

Complete provider setup/start/reinstall, occupied port/version rejection, config preservation and unrelated-listener evidence on an approved isolated setup. Native Windows timeout and cloud qualification remain separate blockers for claiming those platforms. No installation of WSL/Docker or destructive migration without authorization. Existing active trading/storage untouched.

### Q1.3 Explicit gate record

Commit a concise sanitized evidence report with date/head, target provider/version/executable identity, exact command and result, pass/fail/unknown for every V1.3 row, before/after digests, primary/DB match, configuration, persistence and capacity evidence, and supported target limitations. A passing candidate audit alone is insufficient. Actual cutover is not required/authorized here. If unknown/fail, report exact next action and do not implement protected Redis integration. If complete, proceed directly to actual A2.2/A2.3; no further planning-only stage. Capture existing matched live baseline separately for later integrated comparison, no real broker activity for smoke.

## 3. A2.2/A2.3 — Implement real atomic ownership AND durable writer

Use actual merged #1075 codecs; no repeated codec-only implementation. Suggested additions under coreza-backend/src/live/redis/: authorityKeys.ts (if useful), ownershipTransitions.ts and bundled Lua, durableWriter.ts, redisOwnershipAuthority.ts. Names may follow repo conventions. Existing activationState.ts and inlineRecords.ts extended only as necessary. No new dependency. Implement real callable but inactive authority on isolated qualified Redis, not mock or hypothetical stubs. Publish narrow typed subset of LiveEventAuthority (readActivation/acquire/renew/beginDrain/release/markRecoveryRequired, explicit bootstrap and activation-only reaffirmation); no fake full-interface cast, no readDelivery=null placeholder. No live wiring.

### 3.1 Persisted layout and registration verification

Reuse stable root tenant/workflow/reportingActivationId from #1075. Hash with version, immutable bootstrap bytes, mutable canonical state, reaffirmation marker and bounded counters; reserve future claim:<entryId> and event:<eventId>. Pin names/types/allowed count and schema compatibility before scripts. Approved initial checkpoint binding is independently verified; storage copy of evidence does not authorize itself. Test-only independent bounded registration/continuity manifest with never-created/expected-existing/retired/unknown states and non-reusable bootstrap authorization. **Restart-safe initialization evidence (review refinement R5):** use a small independently retained harness-owned manifest/journal outside the Redis data directory/history being tested, or require independently verified evidence from the operator. In-memory-only newness tracking is insufficient. Bind manifest version, test instance/epoch/DB, exact activation root/source, checkpoint binding, registration reference and unique initialization authorization. Persist an irrevocable reserved/attempted state before the first possible Redis bootstrap mutation, using exclusive/atomic durable update of the independent journal (file sync and directory sync where supported); coordinate separate contender processes against the same manifest. A crash before Redis creation may leave an attempted-but-absent root: deliberately fail closed rather than regrant newness. On confirmed initialization, retain expected-existing evidence; do not release an attempted authorization on timeout, process restart or a missing Redis key. If journal missing, unreadable, corrupt, rolled back or continuity unknown, start reconciliation-only, not never-created. Test process crash before/after reservation and write, two competing initialization attempts, Redis root loss and missing journal. A small disposable-harness journal is sufficient; no new production database or production control plane. This does not establish host-loss safety. Consume newness conservatively before ambiguous write; lost response requires reconcile, never retry absence as fresh. Existing activation missing => uncertain. No implicit acquire(null) initialization; explicit durable bootstrap then compare observed revision and entire ownership on acquire. Production control plane and epoch management remain A3. Require source, graph, generation, group, primary/DB, independent continuity. No root TTL, deletion, unsafe trim or reset of safety records. Verify root type, PTTL=-1 when present, schema/size and exact immutable fields; bounded atomic reads (no full history/KEYS). Pin provisional numeric per-record/root/tenant/authority budgets and recovery reserve; bounded manifest can allocate disjoint scope budgets whose sum fits actual target capacity. Account actual bytes, base64 duplication and AOF/disk headroom. No claim of dynamic global quota from root counters. Unknown capacity/continuity => pause.

### 3.2 Checked atomic transitions

Use operation-specific Lua or equivalent single final atomic write; preflight all arguments, schema, bounded reads, exact expected bytes, binding, lifecycle, owner/fence/revision, quota and time before any mutation. Redis scripts are not rollback transactions. Avoid generic arbitrary-next-state CAS. For ownership, bounded validated pre-read + exact prior-byte CAS acceptable. Pin canonical TS/Lua serialization: do not cjson reserialize canonical blobs or convert fence/revision/entry to floating-point. Dynamic timestamps use checked Redis TIME inside transition or validated server sample with atomic freshness bound; no client wall time as authority. Set explicit finite lease/renewal/clock-jump tolerances and conservative monotonic expiry bounds.

| Operation | Required behavior |
|---|---|
| Bootstrap | Atomically create ready revision 1 only for independently authorized fresh scope; never overwrite |
| Read | Return exact validated evidence; absent only if independently verified, otherwise uncertain |
| Acquire | Check expected full ownership/revision and eligibility, first fence 1 or increment retained fence; live competing grant rejects |
| Renew | Same current owner/fence, unexpired lease, legal lifecycle; preserve fence, increment revision; no resurrection |
| Drain | Stop admission; preserve checkpoint, claim/block, held fence; legal state transition |
| Release | Valid drained/safely retained owner; stopped retains last fence and all evidence; no block clear |
| Takeover | Expired/released eligible owner, higher fence; unresolved/block => recovery-only, never clean-running |
| Mark recovery | Persist original scoped block ID/reason/locator/time; preserve earlier obligations |
| Reaffirm activation | Exact current target and valid recovery owner; real non-no-op write, no permit or state reset |

**Owner identity (review refinement R2):** allocate a fresh server-generated cryptographically random owner ID per runner instance (e.g. node:crypto randomUUID), including restarts/recreated instances; never derive it from workflow ID, hostname, process ID alone, or reusable worker label. Carry the same owner ID through renew/drain/release for that instance; new instance must acquire a new fence. Map authorized reader/consumer identity to that exact owner/source/generation at the trusted registration boundary. Never accept self-asserted arbitrary owner or consumer mapping as authorization. Add a same-workflow separate-runner/restart fixture and reject reuse of the former owner/fence after takeover.

Counters exact positive canonical decimal up to 32 digits, no wrap; first revision 1, increment each state mutation; fence increments only on grant. Reject exhausted counters. Enforce lifecycle matrix of consolidated section 8.2.1. Unknown expiry/clock discontinuity pauses, expired owner cannot mutate. Serialize per activation and per writer command/barrier; no distributed global lock. Never fabricate recovery_required if persistence uncertain. Use confirmed TransitionResult values and current revision, known rejection only when no mutation proven. Recovery-only acquisition must not return normal runnable ownership. Keep no automatic resolve/replay. After A2.4, transitions must preserve actual unresolved claim/index state; extend validator then, do not silently drop records that current ownership-only codec rejects.

### 3.3 Dedicated writer and recovery

Separate bounded ioredis writer using explicit market route, qualified standalone authenticated primary/DB/epoch; no queue/cache fallback, automatic reconnect/resend/offline queue or retry after uncertain reply. Inspect existing options and connection identity verification; ordinary reconnecting market route cannot serve as writer. Separate reader/blocking connections. Bound queue and deadlines; use exact connection generation. Serialize one actual mutation followed by WAITAOF 1 0 bounded positive timeout on the same physical connection, outside Lua/MULTI, no interleaved write. Require local fsync count exactly 1 and verified unchanged authority; validate replies. EVALSHA fallback only confirmed NOSCRIPT (known not executed), otherwise uncertain. Recheck exact current fence/state/lease after barrier before usable owner/permit; released mutation does not need held lease. Confirmed historical write is not perpetual authorization. On lost reply, timeout, insufficient fsync, connection change or corruption, latch affected scopes (all on writer if authority unknown), invalidate handles, stop queued normal work and quarantine connection. Reopen only explicit verified reconciliation, no automatic latch reset on process restart. Readback cannot retrospectively return fresh success. Activation reaffirmation conditionally writes new unique bounded marker bound to exact record/revision/fence and verified continuity; same writer fsync, no permit or recovery-block clear. No unrelated/no-op write as proof. Expose sanitized status even at LOG_LEVEL=silent.

### 3.4 Actual implementation exit

Include real Redis tests with two independent contenders, duplicate owner, stale fence, renew/drain/release races, expiry/takeover, large/exhausted counters, missing/corrupt root, TTL/wrong type/wrong source/DB, interrupted bootstrap, lost reply, disconnect between script/barrier, insufficient WAITAOF, delayed lease validity, crash/restart exact block/fence, reaffirmation, capacity and tenant isolation. Verify actual persisted bytes and exact previous state, not just return codes. No unsafe mock-only claim. Report actual focused tests, typecheck/build baseline and timings pre-read/script/barrier/post-check separately. Do not close this slice unless real ownership transitions and durable writer are implemented and reviewed. No active runner/producer import, no order or SQL calls.

## 4. A2.4 — Implement actual atomic event admission

Start after A2.2/A2.3 acceptance. Extend ownership-state codec to explicit single unresolved executing claim; preserve immutable bootstrap and original predecessor. Support bounded claim reader and cross-checked claim/event indexes, exact original input and semantic/raw digests, admittedBy owner/fence/time, event/run identity, progress and quota. Unknown/invalid state never absent. readDelivery null only for verified absence; throw/fail on uncertainty. No committed/quarantine fake fixture authorization, no ACK/outcome/history or broker effects. Use same root and writer, no second authority.

Pin isolated conservative source registration: fresh never-used group at 0-0, known empty initial progress, exclusive authorized producer/reader, no trim/delete/group recreation/cursor reset/out-of-band changes. Verify actual first stream entry, exact raw field bytes/name (binary-safe), group continuity, bounded XPENDING and authorized consumer, no older pending/unread/unknown gap; for first slice require one pending first entry and last-delivered-id matches. Lag is not proof. Full general ordered recovery in A3. Provider/event-kind validation for supported synthetic events before admission, preserve exact IDs/decimals; no generic object-only approval or production parser changes.

Atomic admission checks current source/epoch/DB/group, active unexpired owner/fence/revision, running state, no recovery block, exact checkpoint and capacity. Look up claim and event index together before fresh predecessor check; one-sided index, binding/content conflict or corrupt original => durable block when safely possible, otherwise uncertain. Exact redelivery and timing-only semantic variant retain original claim and never grant new permit. Changed actual immutable stream bytes under same entry => continuity conflict, not harmless timing change. For fresh claim atomically persist exact executing claim, both indexes, admitted watermark, oldest unresolved, revision, quota; applied watermark unchanged. Confirm same writer WAITAOF then revalidate current authority. Issue one opaque process-local permit only for a fresh confirmed transition. Bounded private runtime registry, immutable claim/source/fence/issuance revision/session; consume once before async handoff; copied/forged/stale/expired/draining/uncertain handle rejected. Never reconstruct from readback/reaffirmation/restart. In first slice changed revision invalidates permit; no reissue. **Renewal/consumption coordination (review refinement R4):** use the same bounded per-activation local serialization for admit, lease renewal, drain and permit consumption. Renew ahead of admission when the conservative remaining lease budget cannot cover mutation, fsync and consumption/revalidation, then use the returned confirmed revision. Do not deliberately delay necessary renewal or extend expiry to keep a permit alive; if renewal or another mutation intervenes, invalidate the old handle and retain the unresolved claim for recovery. Prefer immediate isolated consumption after confirmation within a bounded lease window, with an atomic local consume-once reservation before any asynchronous revalidation; on failed check or exception burn the handle, never reissue. Concurrent external takeover/revision changes must still fail live authority checks. Tests: renew before admit, renew after issue before consume, renewal/drain concurrent with consume, delayed fsync/expiry, and no second permit after invalidation. Keep the exact-revision rule in A2.4; a future fenced continuation policy may separately distinguish same-owner renewal from ownership/claim changes only with reviewed commit/OMS guards. Revalidation cost measured separately. Future OMS/commit must independently check live fence; local permit does not make HTTP atomic. No actual strategy execution, XACK, fake terminal outcome, automatic replay or releasing unresolved claim. One unresolved claim blocks subsequent admission.

### 4.1 Exact admission result contract (review refinement R3)

Use the existing AdmissionResult union; do not introduce a generic success for duplicate deliveries. Only a fresh, confirmed transition can return execute. Validate trusted source before any block write; do not let a mismatched caller mutate another activation. On existing record lookup, validate both indexes and original claim before evaluating fresh predecessor. Apply the following mapping:

| Condition | Required result / state |
|---|---|
| Eligible fresh claim, mutation and same-writer barrier confirmed, current authority verified | execute with one genuine permit and confirmed revision |
| Exact executing claim / timing-only semantic variant, valid current authority, no new execution | Never execute again; if already durably blocked return the existing block only with verified durability evidence (conditional reaffirmation if needed); otherwise known no-write precondition_failed when original work remains valid and no interruption is established |
| Interrupted or uncertain original execution, conflicting trusted claim/digest/index | Persist or preserve scoped recovery block atomically; recovery_required only after same-writer durability confirmation; otherwise uncertain and local pause |
| Stale owner, revision, drain, ineligible precondition | rejected with matching existing reason only if no mutation proven; no permit |
| Foreign/unverified source or missing known state | Reject known non-mutating source_mismatch when verifiable; otherwise uncertain; never create a new activation or cross-scope block |
| Unsupported committed/quarantined state | Fail closed (uncertain or confirmed recovery_required if safely recorded); no synthetic ack_only and no XACK |
| Unknown mutation reply, failed barrier, expired/lost authority before usable result | uncertain and local pause; no permit even if readback later finds claim |

Exact redelivery alone must not erase or replace an existing block or prematurely disrupt a genuinely in-flight original claim; retain the first unresolved obligation and original evidence. Any inability to establish safe original execution state requires reconciliation, not automatic replay. If an existing block is merely observed rather than confirmed durable, return uncertain or perform the separately authorized exact reaffirmation procedure before reporting recovery_required. No readback can produce an execution permit. Add explicit result-kind/reason assertions, including no-write revision preservation, confirmed block revision, uncertain failure and original-byte preservation.

Tests with actual isolated scripts: simultaneous duplicate claims across processes, same/different owner redelivery, timing-only vs content conflict, one-sided index, malformed field, wrong group/consumer/entry, earlier pending/unread/source gap, deletion/recreation/cursor reset, stale predecessor/lease/revision, drain/takeover, capacity, lost mutation response, disconnect and insufficient barrier, restart exact original claim, stale/forged/repeated consumption, tenant isolation. Assert no unintended ACK/effect and no applied progress advance. Measure fresh admission, fsync and permit recheck p50/p95/p99, round trips, bytes and memory/AOF costs. Target one atomic mutation plus durability confirmation, not an asserted one-round-trip end-to-end result.

## 5. A2.5 — Combined acceptance and handoff

Record head SHA, verified target configuration, evidence for Q1, actual ownership+writer+admission results, tests/builds, fault method, exact retained record digests, known baseline failures and residual blockers. Run actual intended scripts only on harness-owned isolated Redis. Recheck preserved A1 identities, pure codec fixtures, no active legacy call-site changes and financial logic unchanged. No sync Supabase per event, new dependency or per-event lease renewal. Benchmark actual path with matched workloads and report p50/p95/p99, throughput/backpressure, memory/AOF and capacity; integrated parent at least five repeats, p95 compute 10ms/processing 20ms targets remain later measured acceptance, external waits separate. If additional necessary safety reads cost latency, quantify rather than omit. No proof of host-loss/failover or exactly-once broker safety.

### 5.1 Review refinements acceptance checklist

| Refinement | Required acceptance evidence |
|---|---|
| R1 — Executable qualification procedure | Both audits before challenge, verified owned target, matching DB/primary, consume within 120 seconds; failures do not touch active instance |
| R2 — Unique instance owner ID | Separate instances and restart receive different IDs; old owner/fence rejected |
| R3 — Exact duplicate result mapping | No second permit; known rejection versus confirmed recovery block versus uncertainty tested |
| R4 — Renewal and permit coordination | Renew-before-admit, intervening revision invalidation, concurrent consumption and expiry; no reissue |
| R5 — Restart-safe initialization proof | Independent attempted/expected-existing record survives crash; missing root/journal cannot create fresh authorization |
| R6 — Bounded commands and ACLs | Actual per-script inventory and disposable ACL/size/response tests; denied/unknown fail closed |

All six are mandatory within their respective phase; they are refinements to the existing work packages, not six new preparation PRs.

**Definition of done:** M0 and Q1 accepted, actual atomic ownership plus durable writer and actual single-inflight atomic admission implemented and verified, all six review refinements satisfied, no fake future methods or active execution changes. Otherwise explicitly partial and name next eligible action. Keep protectedReady=false. A3 registration/order/reclaim/gap/retention, B1/B2 intents/reservations/broker/fills and C1/C2 outcome/ACK/history plus integrated rollout approval remain mandatory. Existing PortfolioManager, FillSyncWorker, RunSyncService, backtest/editor/manual/scheduled and legacy live trading unchanged.

This document is a plan only. No tests, qualification, source changes, PR merge or closure performed by its creation.
