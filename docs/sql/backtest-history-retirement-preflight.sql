-- Run on an explicitly authorized target using its pre-retirement schema.
-- Missing legacy relations stop this report. No data is modified or cleared.
-- Inspect local spools and Storage separately before making a cutover decision.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '2s';

SELECT to_regclass('public.backtest_history_archive_events') AS legacy_events,
       to_regclass('public.backtest_history_archives') AS archives,
       to_regclass('public.backtest_history_archive_segments') AS segments,
       to_regclass('public.backtest_history_archive_usage') AS usage,
       to_regclass('public.direct_backtest_leases') AS direct_leases,
       to_regclass('supabase_migrations.schema_migrations') AS migration_ledger;

-- A missing ledger stops the inventory. Compare with the installer lineage.
SELECT version FROM supabase_migrations.schema_migrations ORDER BY version;

SELECT format_version, transport, capture_state,
       (discarded_at IS NOT NULL) AS discarded,
       local_removed, count(*) AS runs,
       sum(archived_events) AS indexed_events,
       sum(archived_segments) AS archived_segments
FROM public.backtest_history_archives
GROUP BY 1,2,3,4,5 ORDER BY 1,2,3,4,5;

SELECT count(*) AS v1_event_rows
FROM public.backtest_history_archive_events;

SELECT h.format_version, (s.directory IS NULL) AS legacy_segment,
       s.published, (s.cleanup_after IS NOT NULL) AS cleanup_scheduled,
       (s.cleaned_at IS NOT NULL) AS first_removal_confirmed,
       count(*) AS objects, sum(s.object_bytes) AS bytes
FROM public.backtest_history_archive_segments s
JOIN public.backtest_history_archives h
  ON (h.run_id,h.generation) = (s.run_id,s.generation)
GROUP BY 1,2,3,4,5 ORDER BY 1,2,3,4,5;

-- Must be zero; even expired-but-not-discarded V1 runs block retirement.
SELECT count(*) AS undrained_v1_runs
FROM public.backtest_history_archives
WHERE format_version = 1
  AND (discarded_at IS NULL OR NOT local_removed);

SELECT count(*) AS remaining_legacy_segments
FROM public.backtest_history_archive_segments s
JOIN public.backtest_history_archives h
  ON (h.run_id,h.generation) = (s.run_id,s.generation)
WHERE h.format_version = 1 OR s.directory IS NULL;

-- V2 invariants: a directory-bearing object is part of the V2 archive.
SELECT count(*) AS inconsistent_segments
FROM public.backtest_history_archive_segments s
JOIN public.backtest_history_archives h
  ON (h.run_id,h.generation) = (s.run_id,s.generation)
WHERE (h.format_version = 2) IS DISTINCT FROM (s.directory IS NOT NULL);

SELECT count(*) AS possible_legacy_storage_objects
FROM storage.objects
WHERE bucket_id = 'backtest-history' AND name LIKE '%.ndjson';

-- Snapshot old quota state before retiring it; V2 nonzero reserved bytes are expected.
-- Inspect mismatches before any DDL; do NOT zero or delete usage rows manually.
WITH charged AS (
  SELECT h.user_id, sum(s.object_bytes)::bigint AS bytes
  FROM public.backtest_history_archive_segments s
  JOIN public.backtest_history_archives h
    ON (h.run_id,h.generation) = (s.run_id,s.generation)
  WHERE s.directory IS NOT NULL GROUP BY h.user_id
), held AS (
  SELECT user_id, sum(admission_held_bytes)::bigint AS bytes
  FROM public.backtest_history_archives GROUP BY user_id
), owners AS (
  SELECT user_id FROM charged UNION SELECT user_id FROM held
  UNION SELECT user_id FROM public.backtest_history_archive_usage
)
SELECT count(*) AS quota_mismatch_users
FROM owners o
LEFT JOIN charged c USING (user_id)
LEFT JOIN held h USING (user_id)
LEFT JOIN public.backtest_history_archive_usage u USING (user_id)
WHERE coalesce(u.reserved_bytes,0) <> coalesce(c.bytes,0)
   OR coalesce(u.admission_bytes,0) <> coalesce(h.bytes,0);

-- Capture aggregate accounting and quota-blocked retries for audit.
SELECT count(*) AS usage_users,
       coalesce(sum(reserved_bytes),0) AS charged_bytes,
       coalesce(sum(admission_bytes),0) AS held_bytes
FROM public.backtest_history_archive_usage;

SELECT count(*) FILTER (WHERE quota_blocked) AS blocked_archives,
       count(*) FILTER (WHERE admission_held_bytes > 0) AS held_archives,
       coalesce(sum(admission_held_bytes),0) AS held_bytes
FROM public.backtest_history_archives;

SELECT status, count(*) FROM public.workflow_runs
WHERE status IN ('pending','queued','running','cancelling')
GROUP BY status;

SELECT count(*) FILTER (WHERE w.is_active) AS active_workflows,
       count(*) FILTER (WHERE w.active_workflow_version_id IS NOT NULL) AS active_version_pins,
       count(*) FILTER (WHERE EXISTS (
         SELECT FROM public.live_strategies a WHERE a.workflow_id=w.id AND a.user_id=w.user_id
           AND (a.id=w.active_execution_id OR a.execution_id=w.active_execution_id)
       )) AS current_live_activations
FROM public.workflows w;

SELECT count(*) FILTER (WHERE claim_until > statement_timestamp()) AS unexpired_upload_claims,
       count(*) AS unpublished_segments
FROM public.backtest_history_archive_segments WHERE NOT published AND cleanup_after IS NULL;

SELECT to_regprocedure('pg_catalog.sha256(bytea)') AS hash_function,
       to_regprocedure('pg_catalog.uuid_send(uuid)') AS uuid_encoder;

SELECT conname, convalidated, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid='public.direct_backtest_leases'::regclass;

-- Check all existing function bodies: pg_depend alone misses dynamic SQL.
SELECT n.nspname AS schema_name, p.proname,
       pg_get_function_identity_arguments(p.oid) AS arguments
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE p.prokind IN ('f','p') AND n.nspname NOT IN ('pg_catalog','information_schema')
  AND (p.prosrc ILIKE '%backtest_history_archive_events%'
    OR p.prosrc ILIKE '%backtest_history_archive_usage%'
    OR p.prosrc ILIKE '%admission_held_bytes%'
    OR p.prosrc ILIKE '%quota_blocked%'
    OR p.prosrc ILIKE '%direct_backtest_leases%');

-- Additional tracked dependencies, e.g. views, constraints, indexes.
SELECT pg_describe_object(d.classid,d.objid,d.objsubid) AS dependency, d.deptype
FROM pg_depend d
WHERE d.refclassid = 'pg_class'::regclass
  AND d.refobjid IN (
    'public.backtest_history_archive_events'::regclass,
    'public.backtest_history_archive_usage'::regclass,
    'public.direct_backtest_leases'::regclass);

SELECT count(*) AS total_leases,
       count(*) FILTER (WHERE r.id IS NULL) AS orphan_leases,
       count(*) FILTER (WHERE l.owner_token IS NULL OR l.expires_at IS NULL) AS incomplete_leases,
       count(*) FILTER (WHERE r.status IN ('queued','running','cancelling','pending')) AS active_lease_runs,
       count(*) FILTER (WHERE w.is_active AND w.active_execution_id = l.run_id) AS active_workflow_owners,
       count(*) FILTER (WHERE l.expires_at > clock_timestamp()) AS not_yet_expired
FROM public.direct_backtest_leases l
LEFT JOIN public.workflow_runs r ON r.id = l.run_id
LEFT JOIN public.workflows w ON w.id = r.workflow_id;

SELECT count(*) AS missing_or_unexpected_marker
FROM public.workflow_runs r
LEFT JOIN public.direct_backtest_leases l ON l.run_id = r.id
WHERE coalesce(r.scope_snapshot @> '{"directBacktestLease":true}'::jsonb,false)
      IS DISTINCT FROM (l.run_id IS NOT NULL);

SELECT grantee, privilege_type
FROM information_schema.table_privileges
WHERE table_schema='public' AND table_name='workflow_runs'
ORDER BY grantee, privilege_type;

SELECT pubname, schemaname, tablename
FROM pg_publication_tables
WHERE schemaname='public' AND tablename='workflow_runs';

SELECT tgname, pg_get_triggerdef(oid)
FROM pg_trigger
WHERE tgrelid='public.workflow_runs'::regclass AND NOT tgisinternal;

COMMIT;
