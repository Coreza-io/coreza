# L1A-3 — PR #1090 advisory improvements

**Status:** proposed, 2026-12-14. Plan-only commit on dev. Existing [PR #1090](https://github.com/Coreza-io/coreza/pull/1090), reviewed head `c2866d36b24c8d79540b8d2e868f79305937def4`, actual base/dev before this plan `5998eb27a0801478160a73d145428305bda6674e`, branch `feat/l1a3-ordered-source-recovery`, open draft/unmerged. If maintainer chooses to implement this optional follow-up before merge, update that PR; otherwise carry it into a separate focused change after merge. Refresh refs and integrate the plan-only commit first. This plan does not authorize a merge or implementation.

Maintainer's previous constraints apply: minimal changes, inactive code only, no new tests/fixtures, test execution, builds, compiler checks, Redis commands or benchmarks. Static review only. Do not interpret this as acceptance or as permission to defer mandatory gates past activation.

## 1. Context and objectives

The latest corrective review closed H1–H4 and M1–M3 statically. Two non-blocking advisories remain: the short nonrenewable producer authorization window and the increasing size of the authority module. Neither is a demonstrated runtime defect. Address maintainability with a narrow mechanical extraction; record the timing question for existing F3/F4/F6 acceptance instead of tuning unknown bottlenecks.

References:
- [A3 implementation plan and status](https://github.com/Coreza-io/coreza/blob/c2866d36b24c8d79540b8d2e868f79305937def4/docs/plans/live-market-l1a-3-ordered-recovery-and-source-retention.md)
- [PR1090 corrective plan](live-market-l1a-3-pr1090-review-fixes.md), especially H1–H4, M1–M3 and P1/P2.
- [A2.5/A2.6 Redis integration and optimization](live-market-l1a-2-5-6-redis-integration-and-optimization.md), [qualification record](live-market-l1a-2-redis-qualification-record.md), parent [L1](live-market-l1-event-ownership-and-order-reliability.md).
- Root AGENTS.md, redis-core, Karpathy and applicable architecture/planning/review skills.

| Advisory | Source evidence at reviewed head | Decision |
|---|---|---|
| A1 | redisOwnershipAuthority.ts:825 (grant), 530–569 (admission), 603–642 (consumption); ownershipTransitions.ts constants; orderedSourcePublisher.ts clock/expiry guards | Document timing and future evidence; no runtime timing changes now. |
| A2 | redisOwnershipAuthority.ts 1,220 lines; durableOwnershipWriter.ts 690 lines; orderedSourceRecovery.ts 178 lines; existing module-boundary validator | One cohesive source-control extraction, if mechanically safe; leave writer and recovery loop intact. |

## 2. A1 — Authorization-window availability

Current producer fence is 1; a single producer grant lasts 30,000ms from the authority sample at grant, not from successful publisher opening. One publisher connection and one normal reader are allowed. The execution-owner lease also lasts 30,000ms but starts independently. Atomic admission requires at least 17,250ms remaining on both authorizations, and confirmed issuance requires the existing consumption margin. Hence the theoretical producer preparation interval is 30,000 - 17,250 = 12,750ms, before elapsed work and clock tolerance. This is arithmetic, not an observed latency or available guarantee. Registration before the producer grant does not spend this interval; grant persistence/confirmation, publisher opening, reader approval, acquire, initial publication/delivery and admission preparation do.

### A1.1 Immediate documentation only

Add a short advisory note to the existing A3 implementation record: effective deadline is the earlier of producer and execution expiry; a valid connected publisher may expire; a known no-write insufficient-margin rejection does not justify regrant, changing expiry, retrying an uncertain append or clearing journal evidence. A durable executing claim without permit stays retained for recovery. Current 30-second single-use producer is appropriate only for isolated synthetic development, not continuous trading. No production SLO or availability claim.

Retain existing 30s lease and grant, 10s ordinary renewal, 17,250ms admission budget/renewal window, 1s queue and sample, 3s command, 1.5s fsync, 250ms clock tolerance, 10s admission work, 6s consumption work and conservative target capacity policy. No automatic producer renewal, new timer, TTL cache, replacement authorization, lease extension, weakening of H1–H4, increased source capacity or scheduling change. Do not add unneeded instrumentation to inactive code solely to satisfy this documentation task.

### A1.2 Future measurement in already planned F6/F3/F4 acceptance (not now)

Extend the existing baseline plan/acceptance record when authorized, rather than adding a separate performance harness. Use approved isolated Redis, exact integrated SHA, actual ACL/AOF, bounded synthetic workload, existing fixture and sanitized report. Trace monotonic elapsed durations and sampled conservative authority time:
- Grant mutation/fsync/readback and journal confirmation.
- Publisher executable/storage and target audits, ACL dry-run, authentication and independent approval.
- Normal reader opening, journal reservation/confirmation and acquisition.
- Append, ordered step, queue wait, prefix proof, claim mutation, fsync/readback, permit issuance and consumption.
- Remaining producer and owner margins at each relevant boundary, outcome/rejection reasons, uncertainty, command counts and stage latency distribution.
- Cold/warm setup, small/full bounded stream (0–128 rows, up to 8KiB raw), multiple disjoint enrolled scopes and controlled delays/faults. Respect single-use enrollment: use fresh independently enrolled activations for repeated attempts, not reuse/reset of existing claims or source records.
Record p50/p95/p99 where sample size permits, sample count and variance, actual CPU/memory/AOF and disk as already required by F3/F4, and fraction of otherwise eligible attempts rejected by insufficient producer margin. Distinguish known no-write rejection, possible durable claim without permit, expiry, and unknown effect. No fabricated values or skipped suite treated as pass.

Decision gate: if measured window suffices for intended isolated acceptance, keep current policy; if overhead is material, first optimize only measured redundant checks under F3 with equivalent safety and rerun acceptance. Continuous renewable producer ownership, replacement/reconciliation and cross-process continuity require a separately approved future design with monotonic fencing, independent session evidence, atomic revoke/renew, loss handling, revalidation and actual failure verification. Do not solve continuous availability by extending a fixed grant or treating reconnect as continuity. No producer lifecycle design/implementation in this advisory slice.

**Completion now:** documented limitation and measurement handoff only. A1 runtime/performance evidence remains open, not marked fixed by a measurement plan.

## 3. A2 — Focused source-control module separation

### Existing responsibility map

redisOwnershipAuthority.ts owns independent factory/approval and frozen façade (218–360), one private writer and permit/scan state (362 onward), snapshot/ownership checks, atomic admit/redelivery/consume (493–642), bootstrap (651–688), ordered source management (690–890), ordered reader and recovery (892–1013), and owner transitions (1015 onward). The writer owns queue, sockets, verification, session clock anchors, mutation and same-socket WAITAOF. orderedSourceRecovery.ts already owns control/coverage codecs, retention and source Lua scripts. Shared market-stream-service/ordered-source.cjs already owns shared source proof/append protocol. No need for another service or data store.

Alternatives:
1. Leave files as-is: safest, no behavior change; acceptable if extraction increases dependency complexity.
2. Extract one cohesive source-control orchestration module: selected optional minimal improvement, analogous to prior mechanical writer separation.
3. Split whole authority/writer, create generic ports, transaction framework or inheritance/mixins: reject. Line count alone is not a defect; avoid expanding authority access.

### A2.1 Boundary and target layout

Add one internal same-directory module, suggested name `orderedSourceControl.ts`. Move named ordered source lifecycle/publisher approval operation bodies from initializeOrderedSource (730–768), authorizeOrderedPublisher (770–801) and changeOrderedSource (803–857), with relevant exact source-control read and publisher identity helpers (88–101, 690–703) where they can be reused cleanly. Keep the existing public methods on RedisOwnershipAuthority as thin wrappers and all existing scope/session checks, writer.run boundaries/deadlines and public return types. Keep source inspection (859–890) and approveOrderedReader (705–728) in authority if moving them would require access to scan/permit/reader state; don't relocate solely to meet a line-count target. Move pure helpers only once, reuse orderedSourceRecovery codecs and scripts. Existing public factory, caller approval, credential creation, bootstrap, snapshot verification, admission, permit map, scan state, block transitions and owner lifecycle remain in authority.

Preferred implementation is named internal async functions for the already-queued operation bodies, called from existing authority wrappers. Use narrowly typed explicit parameters for independently validated scope/approval/target, journal and exact operation-specific helpers. If needed pass small closures bound to existing private snapshot/writeBootstrap/readSource/changeSource/readProducerClock/check functions; no generic EVAL, raw Redis, arbitrary command callback, writer.run callback or independently constructible controller. Do not hand an entire authority instance or expose private writer/client fields. Avoid new circular runtime imports; shared structural types may be type-only or moved without changing the public interface. Keep one existing queue; do not nest writer.run or change the ordering of any await. Keep authority as only module importing/constructing durableOwnershipWriter, including the existing module boundary validator. Do not weaken validator or widen its allowlist for extraction. A type-only or pure helper must not introduce a runtime dependency back into the authority. If these constraints require a large new adapter or duplicated types/guards, stop and leave orchestration in authority; modest pure-helper separation or no change is preferable.

Suggested resulting modules:
| File | Responsibility |
|---|---|
| redisOwnershipAuthority.ts | Public approved factory, authority boundary, execution ownership, bootstrap/admission/permit, ordered reader coordination and recovery blocks, wrappers owning serialized execution |
| orderedSourceControl.ts | Named internal source initialization, publisher authorization, grant/pause/retire orchestration and exact source/identity helpers |
| orderedSourceRecovery.ts | Existing bounded codecs, source transitions, retention and proof utilities |
| durableOwnershipWriter.ts | Existing private writer, queue, sockets, clock, ACL, mutation and durability; unchanged implementation |
| market-stream-service/ordered-source.cjs / publisher | Existing shared proof and publisher protocol; unchanged |

No extra index/barrel export, service, queue, state machine, duplicate journal, dependencies, build packaging changes or new config. Do not split durableOwnershipWriter in this pass: its timing/queue/socket coupling is deliberate and changing it has higher risk than benefit. No change to source keys, persisted schema, producer approval digest property ordering, identity serialization or independent journal reservations. Existing A2 code and all H1–H4/M1–M3 remain exact.

### A2.2 Surgical implementation sequence

1. Refresh PR head/base, capture exact bodies and import graph at current ref. Inspect applicable AGENTS.md, existing module-boundary validator, package/tsconfig. List dependencies and private state for each candidate; only move cohesive logic.
2. Move publisher identity serialization/snapshot and source-control read helper if they have clean shared use. Preserve exact key derivation, field order, freeze/detach behavior and unknown vs absent/corrupt distinctions. No new serialization format.
3. Extract source initialization queued body with explicit operation-specific dependencies. Keep independent source reservation before existing bootstrap reservation, all absence checks, three staged writes and fsync/readback, journal confirmation and final root/source readback; preserve exact 30s work deadline and rejected/uncertain outcomes. No queue nesting.
4. Extract publisher approval queued body and grant/pause/retire body, retaining exact profile, manifest/disk minimum, principal, provenance, reservation and control checks. Preserve before/after producer clock, journal reservation, null pause entry normalization, exact activation state comparison and failure handling. Preserve current 10s work deadline and return semantics. Do not introduce retry or new sessions. Keep outer validation in wrappers before any queued operation and avoid duplicated guards.
5. Leave reader proof, orderedStep, cursor/backoff, source interruption, first blocked quarantine, ownership/admission/consumption, recovery and scan/permit invalidation in authority. Existing helper call sites including inspection must retain behavior.
6. Review before/after method bodies mechanically: compare normalized function bodies after only allowed substitutions (this.field/method -> exact injected dependency), import references, call order, all branch/result shapes and defaults, same serialized records/digests, error types and timing. Do not require literal equality when wrapper parameters mechanically change, but account for every changed statement. No unexplained behavioral edits. Remove only new orphan imports. Update A3 status and PR description with actual scope and limitations.

**Static acceptance:** one real responsibility boundary reduces main authority size without changing logic, public API, module access or queued execution. No numerical line target; report before/after actual counts and dependency tradeoffs. If extraction fails to simplify, abandon and keep old class. No second corrective refactor cycle solely for style.

## 4. Scope and verification

| Requirement | Static completion now | Deferred acceptance |
|---|---|---|
| A1 timing | Existing constants and all expiry checks unchanged; documentation/measurement handoff | Actual stage timings, availability/expiry evidence during F6/F3/F4 |
| A2 extraction | Same frozen façade/API, same queue/deadlines, exact helper/operation semantics, no raw writer import outside authority; report actual moved methods | Compiler/module validator, existing regression and real integration/clock/failure matrix |
| H1–H4 and M1–M3 | Preserve target profile, full root CAS, clock anchors, expiry, pause mapping and documented caller loop | Original corrective plan gates |
| Active execution | No changes to WorkflowRunner, manager, market subscriber, Redis legacy append, portfolio, broker, compiled/dynamic engine, backtest/paper/live or $vars | Integrated B/C and rollout approval |

No tests added or run, compiler/build, Redis command, benchmark or production operations. Static source/diff review only; do not report unrun checks as passing. Future authorized verification must compare exact baseline/candidate with existing opt-in F6 fixture, run current identity/codec regressions, module boundary validator and package checks, and all inherited A2/A3 actual Redis cases. No new tests in current slice. No measured performance claims. Retain A2.5/A2.6, D1/D2, full F6, F3/F4, Q1 and A3 runtime acceptance gates, protectedReady=false, C1/C2 outcome/ACK/trim, B/C reconciliation and rollout gates. No merge or activation without separate approval.

Rollback: revert mechanical extraction only, without touching stored root/claim/source/journal, producer/runner fences or groups; no reset, reauthorization or fallback. A1 documentation can be retained. If source extraction exposes a real behavioral issue, report separately; do not silently fix it in a mechanical refactor. After this optional slice and static review, proceed to L1B-1 under maintainer direction rather than another stylistic improvement cycle.

## 5. Planning record

Reviewed actual dev and PR head via GitHub, prior A3 corrective and F6/F3/F4 plans, authority/writer/recovery method boundaries and existing module validator; consulted root AGENTS.md, planning-and-task-breakdown, software-architecture-analysis, redis-core and karpathy-guidelines. Decision without explicit naming guidance: one source-control module is preferred, writer remains intact; A1 is documentation/future measurement only. The advisories are non-blocking; if implementation increases complexity, keep current code. This plan adds documentation only; no application change, tests, builds, Redis operations, benchmarks, PR mutation or merge performed.
