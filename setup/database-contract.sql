-- Read-only installer preflight and post-install contract inventory.
WITH required_tables(name) AS (
  VALUES ('users'), ('projects'), ('workflows'), ('workflow_versions'),
    ('workflow_runs'), ('user_credentials'), ('backtests'),
    ('live_fills'), ('coreza_chat_history'), ('live_strategies'), ('trades'), ('portfolio')
), required_columns(table_name, column_name) AS (
  VALUES ('users','selected_markets'), ('workflows','revision'),
    ('workflows','node_clusters'), ('workflows','active_execution_id'),
    ('workflows','backtest_execution_history_enabled'), ('workflows','execute_all_node_delay_seconds'),
    ('workflow_versions','node_clusters'), ('workflow_versions','source_workflow_revision'),
    ('workflow_runs','node_clusters'), ('workflow_runs','workflow_version_id'),
    ('backtests','workflow_run_id'), ('live_strategies','workflow_version_id'),
    ('live_strategies','history_cleared_at'),
    ('workflow_runs','source_workflow_revision'), ('workflow_runs','scope_kind'),
    ('workflow_runs','scope_cluster_id'), ('workflow_runs','scope_snapshot'),
    ('workflow_runs','idempotency_key'), ('workflow_runs','request_fingerprint'),
    ('workflow_runs','cancel_requested_at'), ('workflow_runs','cancel_acknowledged_at'),
    ('live_fills','algo_id'), ('live_fills','timeInForce'), ('portfolio','equity_open'), ('portfolio','equity_high'),
    ('portfolio','equity_low'), ('portfolio','equity_close'), ('portfolio','equity_sample_count')
), required_functions(signature) AS (
  VALUES ('update_updated_at_column()'), ('user_credentials_set_updated_at()'),
    ('handle_new_user()'), ('validate_workflow_run_contract()'),
    ('save_workflow_document(uuid,uuid,bigint,text,jsonb,jsonb,jsonb,uuid,integer)'),
    ('guard_nested_workflow_writer()'), ('cluster_hierarchy_write_ready()'),
    ('validate_reporting_scope()'), ('mirror_backtest_reporting()'),
    ('claim_reporting_activation(uuid,uuid,uuid,bigint)'),
    ('capture_workflow_version(uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean)'),
    ('start_backtest_history_run(uuid,uuid,uuid)'),
    ('clear_backtest_execution_history(uuid,uuid,uuid)'),
    ('clear_live_execution_history(uuid,uuid,uuid)'),
    ('clear_backtest_execution_history_batch(uuid,uuid,uuid)'),
    ('require_direct_backtest_owner(uuid,boolean)'),
    ('open_direct_backtest(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean)'),
    ('renew_direct_backtest(uuid,uuid)'),
    ('finish_direct_backtest(uuid,uuid,uuid,uuid,text,text,jsonb)'),
    ('complete_direct_backtest_report(uuid,uuid,timestamptz)'),
    ('recover_direct_backtests()'),
    ('clear_live_execution_history_batch(uuid,uuid,uuid)'),
    ('prune_unlinked_execution_history(timestamptz,integer,uuid)'),
    ('complete_reporting_activation(uuid,uuid,uuid,text)'),
    ('reporting_trade_aggregate(uuid)'), ('mark_reporting_changes()'),
    ('claim_reporting_stop(uuid,uuid,uuid,uuid)'),
    ('release_reporting_stop(uuid,uuid,uuid,uuid)'),
    ('record_reporting_baseline(uuid,uuid,uuid,numeric,jsonb)')
), required_constraints(table_name, name) AS (
  VALUES ('users','users_selected_markets_allowed'), ('portfolio','portfolio_equity_ohlc_valid'),
    ('workflows','workflows_execute_all_node_delay_seconds_check')
), required_triggers(schema_name, table_name, name) AS (
  VALUES ('auth','users','on_auth_user_created'),
    ('public','workflows','guard_nested_workflow_writer'),
    ('public','workflow_runs','workflow_runs_validate_contract'),
    ('public','workflow_runs','guard_backtest_history_insert'),
    ('public','workflow_runs','guard_terminal_backtest_history'),
    ('public','workflow_runs','guard_direct_backtest_run_owner'),
    ('public','workflows','guard_direct_backtest_activation_owner'),
    ('public','backtests','guard_leased_backtest_report'),
    ('public','backtests','guard_leased_backtest_report_completion'),
    ('public','backtests','backtest_reporting_lifecycle'),
    ('public','backtests','guard_backtest_workflow_run'),
    ('public','live_strategies','reporting_header_scope'),
    ('public','trades','reporting_trade_scope'),
    ('public','portfolio','reporting_portfolio_scope'),
    ('public','trades','reporting_trade_inserted'),
    ('public','trades','reporting_trade_updated'),
    ('public','portfolio','reporting_snapshot_inserted'),
    ('public','portfolio','reporting_snapshot_updated')
), missing(name) AS (
  SELECT 'table:public.' || name FROM required_tables
    WHERE pg_catalog.to_regclass('public.' || name) IS NULL
  UNION ALL
  SELECT 'column:public.' || r.table_name || '.' || r.column_name FROM required_columns r
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
      WHERE a.attrelid=pg_catalog.to_regclass('public.' || r.table_name)
        AND a.attname=r.column_name AND NOT a.attisdropped)
  UNION ALL
  SELECT 'function:public.' || signature FROM required_functions
    WHERE pg_catalog.to_regprocedure('public.' || signature) IS NULL
  UNION ALL
  SELECT 'constraint:public.' || r.table_name || '.' || r.name FROM required_constraints r
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
      WHERE c.conrelid=pg_catalog.to_regclass('public.' || r.table_name)
        AND c.conname=r.name AND c.convalidated)
  UNION ALL
  SELECT 'trigger:' || r.schema_name || '.' || r.table_name || '.' || r.name FROM required_triggers r
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid=pg_catalog.to_regclass(r.schema_name || '.' || r.table_name)
        AND t.tgname=r.name AND t.tgenabled='O')
  UNION ALL
  SELECT 'RLS:public.' || r.name FROM required_tables r
    JOIN pg_catalog.pg_class c ON c.oid=pg_catalog.to_regclass('public.' || r.name)
    WHERE NOT c.relrowsecurity
  UNION ALL
  SELECT 'authenticated SELECT:public.' || r.name FROM required_tables r
    JOIN pg_catalog.pg_class c ON c.oid=pg_catalog.to_regclass('public.' || r.name)
    WHERE CASE
      WHEN r.name='workflow_runs' AND pg_catalog.to_regprocedure('public.backtest_history_retirement_ready()') IS NOT NULL THEN
        EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a
          WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
            AND pg_catalog.has_column_privilege('authenticated',c.oid,a.attnum,'SELECT') IS DISTINCT FROM
                (a.attname NOT IN ('lease_owner_hash','lease_expires_at'))
        )
      ELSE NOT pg_catalog.has_table_privilege('authenticated',c.oid,'SELECT')
    END
  UNION ALL
  SELECT 'service_role privileges:public.' || r.name FROM required_tables r
    JOIN pg_catalog.pg_class c ON c.oid=pg_catalog.to_regclass('public.' || r.name)
    WHERE NOT (pg_catalog.has_table_privilege('service_role',c.oid,'SELECT')
      AND pg_catalog.has_table_privilege('service_role',c.oid,'INSERT')
      AND pg_catalog.has_table_privilege('service_role',c.oid,'UPDATE')
      AND pg_catalog.has_table_privilege('service_role',c.oid,'DELETE'))
  UNION ALL
  SELECT 'private table:public.direct_backtest_leases'
    WHERE to_regprocedure('public.backtest_history_retirement_ready()') IS NULL AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid=pg_catalog.to_regclass('public.direct_backtest_leases')
        AND c.relrowsecurity
        AND NOT pg_catalog.has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE')
        AND NOT pg_catalog.has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE')
        AND pg_catalog.has_table_privilege('service_role',c.oid,'SELECT')
        AND pg_catalog.has_table_privilege('service_role',c.oid,'INSERT')
        AND pg_catalog.has_table_privilege('service_role',c.oid,'UPDATE')
        AND pg_catalog.has_table_privilege('service_role',c.oid,'DELETE')
    )
  UNION ALL
  SELECT 'writer grants:public.' || c.relname FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname IN ('workflows','workflow_runs','live_strategies','trades','portfolio')
      AND (pg_catalog.has_table_privilege('authenticated',c.oid,'INSERT')
        OR pg_catalog.has_table_privilege('authenticated',c.oid,'UPDATE')
        OR pg_catalog.has_table_privilege('anon',c.oid,'INSERT')
        OR pg_catalog.has_table_privilege('anon',c.oid,'UPDATE'))
  UNION ALL
  SELECT 'RPC grants:public.' || r.signature FROM required_functions r
    JOIN pg_catalog.pg_proc p ON p.oid=pg_catalog.to_regprocedure('public.' || r.signature)
    WHERE p.prorettype <> 'pg_catalog.trigger'::regtype
      AND (NOT pg_catalog.has_function_privilege('service_role',p.oid,'EXECUTE')
        OR pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE')
        OR pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE'))
  UNION ALL
  SELECT 'index:public.idx_workflow_runs_schedule_key_unique'
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index i
      WHERE i.indexrelid=pg_catalog.to_regclass('public.idx_workflow_runs_schedule_key_unique')
        AND i.indrelid=pg_catalog.to_regclass('public.workflow_runs')
        AND i.indisunique AND i.indisvalid AND NOT i.indnullsnotdistinct
        AND pg_catalog.pg_get_expr(i.indpred,i.indrelid)='(schedule_key IS NOT NULL)')
  UNION ALL
  SELECT 'Realtime:public.' || r.name FROM (VALUES ('workflows'),('live_strategies'),('trades'),('portfolio')) r(name)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_publication_tables p
      WHERE p.pubname='supabase_realtime' AND p.schemaname='public' AND p.tablename=r.name)
), archive_functions(signature) AS (
  VALUES ('open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer,bigint,bigint)'),
    ('finish_direct_backtest_journal(uuid,uuid,uuid,uuid,text,text,jsonb,uuid,jsonb,integer)'),
    ('claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,bigint,uuid)'),
    ('publish_backtest_history_pack(uuid,uuid,uuid,integer,uuid,timestamptz,uuid)'),
    ('recover_abandoned_direct_history()'), ('expire_backtest_history_archives()')
), archive_missing(name) AS (
  SELECT 'table:public.' || name FROM (VALUES ('backtest_history_archives'),
    ('backtest_history_archive_usage'), ('backtest_history_archive_segments'), ('backtest_history_archive_events')) a(name)
  WHERE pg_catalog.to_regclass('public.' || name) IS NULL
  UNION ALL
  SELECT 'RPC:public.' || signature FROM archive_functions
  WHERE pg_catalog.to_regprocedure('public.' || signature) IS NULL
  UNION ALL
  SELECT 'RPC grants:public.' || a.signature FROM archive_functions a
  JOIN pg_catalog.pg_proc p ON p.oid = pg_catalog.to_regprocedure('public.' || a.signature)
  WHERE NOT pg_catalog.has_function_privilege('service_role',p.oid,'EXECUTE')
    OR pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE')
    OR pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE')
  UNION ALL
  SELECT 'private bucket:backtest-history'
  WHERE NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'backtest-history' AND public = false)
), protected_functions(signature, service_access) AS (
  VALUES ('claim_protected_reporting_activation(uuid,uuid,uuid,bigint,uuid,text,boolean)', true),
    ('publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean)', true),
    ('protected_live_history_ready()', true),
    ('claim_reporting_activation_internal(uuid,uuid,uuid,bigint,uuid,text,boolean)', false)
), protected_history_missing(name) AS (
  SELECT 'column:public.' || r.relation || '.' || r.name FROM (VALUES
    ('workflow_runs','variable_revision','text'), ('workflow_runs','protected_live_publication','jsonb'),
    ('live_strategies','protected_live_source','text')) r(relation,name,data_type)
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = to_regclass('public.' || r.relation) AND a.attname = r.name
      AND a.atttypid = to_regtype(r.data_type) AND NOT a.attisdropped AND NOT a.attnotnull
      AND a.attgenerated = '' AND NOT a.atthasdef)
  UNION ALL
  SELECT 'RPC:public.' || r.signature FROM protected_functions r
  LEFT JOIN pg_catalog.pg_proc p ON p.oid = to_regprocedure('public.' || r.signature)
  WHERE p.oid IS NULL OR pg_catalog.has_function_privilege('service_role',p.oid,'EXECUTE') IS DISTINCT FROM r.service_access
    OR pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE')
    OR pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE')
  UNION ALL
  SELECT 'trigger:public.' || r.relation || '.' || r.name FROM (VALUES
    ('workflow_runs','guard_protected_live_run'), ('live_strategies','guard_protected_live_activation'),
    ('workflow_versions','guard_protected_live_version'), ('workflows','guard_protected_live_workflow_owner')) r(relation,name)
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = to_regclass('public.' || r.relation) AND t.tgname = r.name AND t.tgenabled = 'O'
      AND t.tgfoid = to_regprocedure('public.' || r.name || '()'))
  UNION ALL
  SELECT 'constraint:public.' || r.relation || '.' || r.name FROM (VALUES
    ('workflow_runs','workflow_runs_protected_revision_valid'), ('live_strategies','live_strategies_protected_source_valid')) r(relation,name)
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = to_regclass('public.' || r.relation) AND c.conname = r.name AND c.convalidated)
  UNION ALL
  SELECT 'index:public.' || r.name FROM (VALUES ('workflow_runs_protected_event_idx'), ('workflow_runs_protected_entry_idx')) r(name)
  WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index i
    WHERE i.indexrelid = to_regclass('public.' || r.name) AND i.indrelid = to_regclass('public.workflow_runs')
      AND i.indisvalid AND i.indisunique AND pg_catalog.pg_get_expr(i.indpred,i.indrelid) = '(protected_live_publication IS NOT NULL)')
  UNION ALL
  SELECT 'TRUNCATE grant:public.' || c.relname FROM pg_catalog.pg_class c
  WHERE c.oid IN (to_regclass('public.workflow_runs'),to_regclass('public.live_strategies'),to_regclass('public.workflow_versions'))
    AND (pg_catalog.has_table_privilege('service_role',c.oid,'TRUNCATE') OR
      pg_catalog.has_table_privilege('authenticated',c.oid,'TRUNCATE') OR pg_catalog.has_table_privilege('anon',c.oid,'TRUNCATE'))
)
SELECT (
  (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid='pg_catalog.pg_class'::regclass AND d.objid=c.oid AND d.deptype='e'))
  + (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public'
      -- This Supabase RLS helper can pre-exist on an otherwise fresh project.
      -- Ignore only its zero-argument form for fresh-install classification;
      -- all other public functions and every public relation still count.
      AND NOT (p.proname='rls_auto_enable' AND p.pronargs=0)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid='pg_catalog.pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e'))
)::integer AS public_objects,
  pg_catalog.to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS history_present,
  COALESCE((SELECT jsonb_agg(name ORDER BY name) FROM missing),'[]'::jsonb) AS missing,
  COALESCE((SELECT jsonb_agg(name ORDER BY name) FROM archive_missing),'[]'::jsonb) AS archive_missing,
  to_regprocedure('public.backtest_history_retirement_ready()') IS NOT NULL AS archive_retirement_present,
  COALESCE((SELECT jsonb_agg(name ORDER BY name) FROM protected_history_missing),'[]'::jsonb) AS protected_history_missing;
