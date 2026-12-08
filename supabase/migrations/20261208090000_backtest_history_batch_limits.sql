BEGIN;

CREATE OR REPLACE FUNCTION public.write_backtest_history_batch(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_rows jsonb
) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  row_count integer;
  inserted_count integer;
  uuid_schema text;
  invalid_id boolean;
BEGIN
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Expected a backtest history batch' USING ERRCODE='22023';
  END IF;
  row_count := jsonb_array_length(p_rows);
  -- JSONB text includes formatting spaces absent from the client byte count.
  IF row_count NOT BETWEEN 1 AND 1000
    OR octet_length(p_rows::text) > (CASE WHEN row_count = 1 THEN 16777216 ELSE 8388608 END) THEN
    RAISE EXCEPTION 'Backtest history batch exceeds its size limit' USING ERRCODE='22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_rows) AS row_data(
      id uuid, workflow_id uuid, initiated_by uuid, scope_snapshot jsonb,
      started_at timestamptz, completed_at timestamptz, status text, result jsonb
    )
    WHERE row_data.id IS NULL OR row_data.workflow_id IS DISTINCT FROM p_workflow_id
      OR row_data.initiated_by IS DISTINCT FROM p_user_id
      OR row_data.scope_snapshot ->> 'backtestParentRunId' IS DISTINCT FROM p_run_id::text
      OR jsonb_typeof(row_data.scope_snapshot -> 'backtestBarSequence') IS DISTINCT FROM 'number'
      OR NOT (row_data.scope_snapshot ->> 'backtestBarSequence' ~ '^(0|[1-9][0-9]{0,15})$')
      OR (row_data.scope_snapshot ->> 'backtestBarSequence')::numeric > 9007199254740991
      OR jsonb_typeof(row_data.scope_snapshot -> 'backtestBarIndex') IS DISTINCT FROM 'number'
      OR NOT (row_data.scope_snapshot ->> 'backtestBarIndex' ~ '^-?[0-9]+$')
      OR jsonb_typeof(row_data.scope_snapshot -> 'backtestBarSymbol') IS DISTINCT FROM 'string'
      OR btrim(row_data.scope_snapshot ->> 'backtestBarSymbol') = ''
      OR jsonb_typeof(row_data.scope_snapshot -> 'backtestBarTime') IS DISTINCT FROM 'string'
      OR NOT isfinite((row_data.scope_snapshot ->> 'backtestBarTime')::timestamptz)
      OR isfinite(row_data.started_at) IS DISTINCT FROM true
      OR isfinite(row_data.completed_at) IS DISTINCT FROM true
      OR row_data.status IS NULL OR row_data.status NOT IN ('success','failed','cancelled')
      OR row_data.result -> 'success' IS DISTINCT FROM to_jsonb(row_data.status = 'success')
      OR row_data.result -> 'resultFinalized' IS DISTINCT FROM 'true'::jsonb
      OR jsonb_typeof(row_data.result -> 'nodeResults') IS DISTINCT FROM 'object'
      OR jsonb_typeof(row_data.result -> 'executionOrder') IS DISTINCT FROM 'array'
      OR jsonb_typeof(row_data.result -> 'nodeOutcomes') IS DISTINCT FROM 'object'
  ) THEN
    RAISE EXCEPTION 'Invalid backtest history row' USING ERRCODE='22023';
  END IF;

  -- Supabase and older installations can place uuid-ossp in different schemas.
  SELECT n.nspname INTO STRICT uuid_schema
  FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'uuid-ossp';
  EXECUTE format(
    'SELECT EXISTS (
      SELECT 1 FROM jsonb_to_recordset($1) AS r(id uuid, scope_snapshot jsonb)
      WHERE r.id IS DISTINCT FROM %I.uuid_generate_v5($2, ''backtest-bar:'' || (r.scope_snapshot ->> ''backtestBarSequence''))
    )', uuid_schema
  ) INTO invalid_id USING p_rows, p_run_id;
  IF invalid_id THEN RAISE EXCEPTION 'Invalid backtest history row ID' USING ERRCODE='22023'; END IF;

  PERFORM public.lock_backtest_history_parent(p_run_id, p_workflow_id, p_user_id);
  INSERT INTO public.workflow_runs (
    id, workflow_id, initiated_by, scope_snapshot, started_at, completed_at, status, result, error_message
  )
  SELECT r.id, p_workflow_id, p_user_id,
    jsonb_build_object('backtestParentRunId', p_run_id, 'backtestBarSequence', r.scope_snapshot -> 'backtestBarSequence',
      'backtestBarIndex', r.scope_snapshot -> 'backtestBarIndex', 'backtestBarSymbol', r.scope_snapshot -> 'backtestBarSymbol',
      'backtestBarTime', r.scope_snapshot -> 'backtestBarTime'),
    r.started_at, r.completed_at, r.status, r.result, r.error_message
  FROM jsonb_to_recordset(p_rows) AS r(
    id uuid, scope_snapshot jsonb, started_at timestamptz, completed_at timestamptz, status text, result jsonb, error_message text
  )
  ON CONFLICT (id) DO NOTHING;

  -- Rows inserted above already have the expected identity. Check stored
  -- identities only if ON CONFLICT skipped at least one row.
  GET DIAGNOSTICS inserted_count = ROW_COUNT;
  IF inserted_count = row_count THEN RETURN; END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_rows) AS r(id uuid, scope_snapshot jsonb)
    LEFT JOIN public.workflow_runs written ON written.id = r.id
    WHERE written.workflow_id IS DISTINCT FROM p_workflow_id
      OR written.initiated_by IS DISTINCT FROM p_user_id
      OR written.scope_snapshot ->> 'backtestParentRunId' IS DISTINCT FROM p_run_id::text
      OR written.scope_snapshot -> 'backtestBarSequence' IS DISTINCT FROM r.scope_snapshot -> 'backtestBarSequence'
  ) THEN
    RAISE EXCEPTION 'Backtest history row ID is already in use' USING ERRCODE='23505';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.write_backtest_history_batch(uuid,uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.write_backtest_history_batch(uuid,uuid,uuid,jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
