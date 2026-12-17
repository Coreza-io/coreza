# L4 implementation — activation-time graph capture

Target: dev `7d059105`. Based on L4 immutable graph references and Redis optimization, revision 3.

## Scope and rollout

Existing claim/capture_workflow_version remains authoritative. An ordinary reporting streaming activation on the explicit market-stream route may opt into `version_ref_v1`; unchanged revisions reuse the same SQL version. The runner gets the graph at startup and submits only the version, revision, existing IDs/counts and result metadata per event. Old inline records, scheduled/manual/backtest storage and protected FULL v1 remain unchanged in representation.

Deploy the forward migrations `20261217080000_live_graph_references.sql` and (separate protected SQL projection) `20261217080100_protected_live_graph_projection.sql` using the existing explicit migration procedure on an isolated test schema first. No existing migration rewritten. Existing setup/bootstrap defaults are unchanged; both migrations are explicit prerequisites for their respective opt-in, including on fresh bootstrap installations. Upgrade the backend scope reader/API before deploying the updated frontend; upgrade all history readers, backend runners and sync workers before enabling; stop/drain old binaries (the SQL guard rejects an old inline writer against a reference activation, but cannot prevent an old Redis writer from admitting an event). Do not enable either mode until the plan's actual migration, mixed-version and isolated runtime gates have passed. The flags are disabled by default.

- `LIVE_GRAPH_REFERENCES=true`: fresh eligible ordinary reference activation claims only; durable mode never switches after claim. Disabling the flag does not stop reading or publishing already admitted reference history.
- `LIVE_PROTECTED_SQL_GRAPH_REFERENCES=true`: separate protected SQL projection selection for new rows only. Old and new publication RPCs verify the already stored mode, not the current preference; original FULL bytes, digest, independent witness, ACK, journaled claim arguments and financial code remain unchanged. This reduces SQL row duplication, not protected Redis/RPC bytes.

Reference history clear and workflow deletion are **blocked**, including direct SQL attempts, until safe stopped producer/runner exclusion and exact pending disposition can be proven. Existing ordinary TTL, pending list cap and non-atomic admission remain limitations, not protected durability. Do not release reference mode to general users without resolving this lifecycle/product gate. No new ledger, forced loss, rewrite, or TTL relaxation was introduced.

## Source implementation and outstanding verification

| Plan | Source status / limitations |
| --- | --- |
| L4.0 | Reviewed existing source and historical diagnostics; exact runtime baseline, payload/physical size and migration/role qualification pending. |
| L4.1 | Reference discriminator, version/activation/owner guards, version-aware history scope and detail readers. New schema and RLS verification unrun. |
| L4.2 | Ordinary eligible claim pins mode/version; runner reuses RAM graph and does not serialize or transfer graph arrays in ref history. Ref terminal update checks the existing descriptor atomically. Existing ordinary admission/ACK policy unchanged. |
| L4.3 | Batch insert-or-verify RPC and scoped conditional cleanup, bounded aggregate row count and SQL byte target, scan/cursor progress and bounded flush; unresolved or conflicting records retained within existing ordinary bounds. The 4 MiB SQL batch target permits one larger existing complete result alone; Redis fetch/cleanup bytes remain dependent on result size. Stopped clear/disposal proof deferred rather than deleting ambiguous records. |
| L4.4 | Protected SQL reference projection with unchanged v1 proof, explicit separate opt-in and row-mode-aware verification. Independent runtime proof unrun. |
| L4.5 | Deferred; requires separately approved format/decoder and independent graph authentication with measured benefit. |
| L4.6 | Deferred until comparable G2 measurements; no changes to persistence, XADD, blocking read interval, stream trimming, leases, fencing or financial state. |

No tests, builds, runtime SQL/Redis or new benchmarks were executed, per request. No hosted project or real broker accessed. None of G0–G5 is runtime-qualified by this source implementation. Rollback disables new claims/projections and retains upgraded readers, worker, migrations and graph pins until pending obligations are verified and safely disposed; do not run old binaries over new pending refs. Do not claim exact once or ordinary crash-safe history. Verify the original L401–L444 matrix as applicable before release.
