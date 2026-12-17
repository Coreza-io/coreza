# L4 implementation — activation-time graph capture

Target: dev `7d059105`. Based on L4 immutable graph references and Redis optimization, revision 3.

## Scope and rollout

Existing claim/capture_workflow_version remains authoritative. Ordinary reporting streaming activations always use their pinned version, independent of Redis topology; unchanged saved revisions reuse the same SQL version. No new storage-mode columns or ordinary feature flag. The runner submits only version/revision, existing IDs/counts and result metadata per event. Existing inline rows remain readable. Unlinked streaming workflows without a reporting activation, scheduled/manual/backtest history and protected FULL v1 are unchanged.

The two L4 migrations are draft migrations, revised before merge on the assumption that no shared schema has applied them. If previously applied anywhere, stop and prepare a separate forward repair for that environment; never rewrite applied migration history. Deploy the revised migrations on an isolated test schema first. Stop ordinary streaming activations and drain their inline pending history before cutover; exclude old writers, upgrade all backend readers/workers/runners and frontend, then resume starts. Ordinary reference history is now mandatory for eligible new activations; there is no downgrade flag. Until migration, mixed-version and isolated runtime gates pass, do not deploy this PR. Existing inline rows are preserved; no historical data is deleted.

- Protected SQL projection remains a separate, default-off `LIVE_PROTECTED_SQL_GRAPH_REFERENCES` option. Both publication RPCs verify the stored row's actual graph shape; original FULL bytes, digest, independent witness, ACK, journaled claim arguments and financial code are unchanged.
- Reference history clear and workflow deletion remain blocked until verified stopped producer/runner exclusion and exact pending disposition. Without an activation storage discriminator, this conservatively includes retained pinned ordinary streaming activations from before cutover; scheduled/manual/backtest and protected lifecycle guards remain separate. No new ledger, forced loss or TTL relaxation introduced. Ordinary existing TTL, pending cap and non-atomic admission remain limitations, not protected durability. Do not deploy until this lifecycle gate is resolved.

## Source implementation and outstanding verification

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
