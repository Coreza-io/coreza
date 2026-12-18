# L4 implementation — activation-time graph capture

## Expanded graph history scope

Graph history applies to workflows with or without a trigger and with or without
portfolio reporting. An active workflow pins its version for the lifetime of the
activation. Each admitted streaming event, scheduler occurrence, or backend
webhook invocation keeps an independent run record. A full manual workflow run
pins the exact saved revision it executes, even when the workflow has no trigger.
Full manual admission pins the version and creates the history row in one SQL
transaction. BullMQ keeps the original graph and input, and the worker must
claim the queued row before execution. When that job is lost, recovery can mark
an unstarted row failed. It leaves an uncertain started run for reconciliation
instead of reconstructing a job without its original input. Existing inline
snapshots are still readable. Scoped runs retain the exact graph subset that
executed through their existing snapshot. Backtests retain their existing version
and journal contract.

This expands revision 5 to full manual executions. Streaming now uses the
activation version for reporting and unlinked workflows. The runner waits on a
closed Redis gate until SQL confirms startup. Admission adds an exact pending
obligation and run descriptor in one Redis operation. Streaming pending work
uses a bounded queue without TTL or trimming on those descriptors. Once the
producer and runner are stopped, verified SQL receipts drive cleanup and the
backend releases the activation pin.

The new path requires the same Redis server incarnation through retirement.
If a Redis restart, lost stop ownership, or an unverified producer/runner stop
breaks that proof, retention remains in force and reconciliation is required.
Existing streaming activations and buffered legacy writes must be drained
before cutover. Dedicated market Redis also retains its existing unread and
pending stream-group handoff checks. The protected path keeps its independent
authority and FULL v1 contract. Runtime and migration qualification are pending.

## Revision 5 implementation update

Activated scheduler and backend webhook admissions use the exact activation
version for reporting and unlinked workflows. Reporting keeps the
`live_strategies` version. Unlinked queued activations use the nullable
`workflows.active_workflow_version_id` foreign key paired with the existing
activation ID. Every queued reference takes its own foreign key before BullMQ
enqueue. Workers can execute only after an owner- and activation-checked
queued-to-running transition. Duplicate queue delivery cannot repeat an
execution from an uncertain running or terminal row. Runtime results and
terminal status publish together. Unlinked history continues to use its
existing history scope and expiry, and detail resolves the referenced version.

Stop closes queued admission before cancelling or unscheduling. Active queued
executions retain their pins through their run rows, and clear, delete, and
successor starts reject unfinished queued executions. A process loss between
an unlinked queued activation's cutoff and cleanup can leave its pin held.
Recovering that state requires a restart-safe way to establish exclusive
ownership of the pending lifecycle operation. Interrupted running jobs also
require reconciliation before their history can be cleared or the workflow
restarted.

Non-reporting streaming remains on its existing path. Its pending Redis writer
needs a durable activation/version association that survives stop and can be
retired only after producer and runner exclusion and exact pending disposition.
The local runner stop and pending Redis index alone cannot establish that
proof across process loss, expiry or bounded queue truncation. Reporting
streaming retains the existing conservative clear/delete protection. No
protected FULL v1 publication or financial execution changes are included.

The queued migration is forward-only and follows both existing L4 files.
Source review and Git whitespace checks were performed. Tests, builds, schema
replay, Redis/BullMQ runtime checks, release qualification and performance
measurements remain outstanding. Keep this PR draft pending those checks and
the streaming release blocker.


Target: dev `7d059105`. Based on L4 immutable graph references and Redis optimization, revision 3.

## Scope and rollout

Existing claim/capture_workflow_version remains authoritative. Ordinary reporting streaming activations always use their pinned version, independent of Redis topology; unchanged saved revisions reuse the same SQL version. No new storage-mode columns or ordinary feature flag. The runner submits only version/revision, existing IDs/counts and result metadata per event. Existing inline rows remain readable. Unlinked streaming workflows without a reporting activation, scheduled/manual/backtest history and protected FULL v1 are unchanged.

The two L4 migrations are draft migrations, revised before merge on the assumption that no shared schema has applied them. If previously applied anywhere, stop and prepare a separate forward repair for that environment; never rewrite applied migration history. Deploy the revised migrations on an isolated test schema first. Stop ordinary streaming activations and drain their inline pending history before cutover; exclude old writers, upgrade all backend readers/workers/runners and frontend, then resume starts. Ordinary reference history is now mandatory for eligible new activations; there is no downgrade flag. Until migration, mixed-version and isolated runtime gates pass, do not deploy this PR. Existing inline rows are preserved; no historical data is deleted.

- Protected SQL projection remains a separate, default-off `LIVE_PROTECTED_SQL_GRAPH_REFERENCES` option. Both publication RPCs verify the stored row's actual graph shape; original FULL bytes, digest, independent witness, ACK, journaled claim arguments and financial code are unchanged.
- Legacy reference history clear and workflow deletion remain blocked until verified stopped producer and runner exclusion and exact pending disposition. The managed streaming lifecycle above supplies that proof for new activations. It does not treat existing pre-cutover pins as retired or relax protected lifecycle guards.

## Pre-lifecycle implementation review and outstanding verification

| Plan | Source status / limitations |
| --- | --- |
| L4.0 | Reviewed existing source and historical diagnostics; exact runtime baseline, payload/physical size and migration/role qualification pending. |
| L4.1 | Existing graph-shape and binding validation, version/activation/owner guards, version-aware history scope and detail readers. New schema and RLS verification unrun. |
| L4.2 | Ordinary eligible claim pins existing version/revision; runner reuses RAM graph and does not serialize or transfer graph arrays in ref history. Ref terminal update checks the existing descriptor atomically. Existing ordinary admission/ACK policy unchanged. |
| L4.3 | Batch insert-or-verify RPC and scoped conditional cleanup, bounded aggregate row count and SQL byte target, scan/cursor progress and bounded flush; unresolved or conflicting records retained within existing ordinary bounds. The 4 MiB SQL batch target permits one larger existing complete result alone; Redis fetch/cleanup bytes remain dependent on result size. Stopped clear/disposal proof deferred rather than deleting ambiguous records. |
| L4.4 | Protected SQL reference projection with unchanged v1 proof, explicit separate opt-in and stored graph-shape-aware verification. Independent runtime proof unrun. |
| L4.5 | Deferred; requires separately approved format/decoder and independent graph authentication with measured benefit. |
| L4.6 | Deferred until comparable G2 measurements; no changes to persistence, XADD, blocking read interval, stream trimming, leases, fencing or financial state. |

No tests, builds, runtime SQL/Redis or new benchmarks were executed, per request. No hosted project or real broker accessed. None of G0–G5 is runtime-qualified by this source implementation. Rollback stops ordinary streaming starts and retains upgraded readers, worker, migrations and graph pins until pending obligations are verified and safely disposed; do not run old binaries over new pending refs. Protected SQL projection can still be disabled independently. Do not claim exact once or ordinary crash-safe history. Verify the original L401–L444 matrix as applicable before release.
