BEGIN;

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;

CREATE OR REPLACE FUNCTION public.lock_backtest_history_parent(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid
) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  -- Take the foreign-key locks before the run lock. Workflow and user deletes
  -- can then cascade without a history insert taking the opposite lock order.
  PERFORM 1 FROM public.users WHERE user_id = p_user_id FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest history owner is unavailable' USING ERRCODE='P0002'; END IF;
  PERFORM 1 FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest history workflow is unavailable' USING ERRCODE='P0002'; END IF;
  PERFORM 1 FROM public.workflow_runs r
  WHERE r.id = p_run_id AND r.workflow_id = p_workflow_id AND r.initiated_by = p_user_id
    AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
    AND r.scope_snapshot ->> 'executionMode' = 'backtest'
    AND r.scope_snapshot @> '{"backtestStarted":true,"barHistory":true}'::jsonb
    AND r.status IN ('running', 'cancelling')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest run is not accepting history' USING ERRCODE='P0002'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.lock_backtest_history_parent(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.lock_backtest_history_parent(uuid,uuid,uuid) TO service_role;

-- Protect direct upserts from older backend processes during the rollout too.
CREATE OR REPLACE FUNCTION public.guard_backtest_history_insert()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  PERFORM public.lock_backtest_history_parent(
    (NEW.scope_snapshot ->> 'backtestParentRunId')::uuid, NEW.workflow_id, NEW.initiated_by
  );
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_backtest_history_insert() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.guard_backtest_history_insert() TO service_role;
DROP TRIGGER IF EXISTS guard_backtest_history_insert ON public.workflow_runs;
CREATE TRIGGER guard_backtest_history_insert BEFORE INSERT ON public.workflow_runs
  FOR EACH ROW WHEN (NEW.scope_snapshot ->> 'backtestParentRunId' IS NOT NULL)
  EXECUTE FUNCTION public.guard_backtest_history_insert();

-- Older backends can retry a terminal cancellation after Clear History.
CREATE OR REPLACE FUNCTION public.guard_terminal_backtest_history()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Backtest history run is already terminal' USING ERRCODE='P0002';
  END IF;
  IF NEW.result IS NOT NULL THEN NEW.result := OLD.result; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_terminal_backtest_history() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.guard_terminal_backtest_history() TO service_role;
DROP TRIGGER IF EXISTS guard_terminal_backtest_history ON public.workflow_runs;
CREATE TRIGGER guard_terminal_backtest_history BEFORE UPDATE OF status, result ON public.workflow_runs
  FOR EACH ROW WHEN (
    OLD.status IN ('success','failed','cancelled')
    AND OLD.scope_snapshot @> '{"executionMode":"backtest","backtestStarted":true,"barHistory":true}'::jsonb
    AND OLD.scope_snapshot ->> 'backtestParentRunId' IS NULL
  )
  EXECUTE FUNCTION public.guard_terminal_backtest_history();

CREATE OR REPLACE FUNCTION public.write_backtest_history_batch(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_rows jsonb
) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  row_count integer;
  uuid_schema text;
  invalid_id boolean;
BEGIN
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Expected a backtest history batch' USING ERRCODE='22023';
  END IF;
  row_count := jsonb_array_length(p_rows);
  -- JSONB text includes formatting spaces absent from the client byte count.
  IF row_count NOT BETWEEN 1 AND 200
    OR octet_length(p_rows::text) > (CASE WHEN row_count = 1 THEN 16777216 ELSE 2097152 END) THEN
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
