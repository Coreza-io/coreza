BEGIN;

CREATE OR REPLACE FUNCTION public.clear_backtest_execution_history_batch(
  p_user_id uuid, p_workflow_id uuid, p_run_id uuid
) RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  batch_size CONSTANT integer := 250;
  run_status text;
  deleted bigint;
  cleared bigint;
BEGIN
  SELECT r.status INTO run_status FROM public.workflow_runs r
  WHERE r.id = p_run_id AND r.workflow_id = p_workflow_id AND r.initiated_by = p_user_id
    AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
    AND (r.scope_snapshot ->> 'executionMode' = 'backtest' OR r.scope_snapshot ->> 'barHistory' = 'true')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest run not found' USING ERRCODE='P0002'; END IF;
  IF run_status NOT IN ('success','failed','cancelled') THEN
    RAISE EXCEPTION 'Wait for the backtest to finish before clearing its history' USING ERRCODE='40001';
  END IF;
  DELETE FROM public.workflow_runs r
  WHERE r.id = ANY(ARRAY(
    SELECT id FROM public.workflow_runs
    WHERE workflow_id = p_workflow_id AND initiated_by = p_user_id
      AND scope_snapshot ->> 'backtestParentRunId' = p_run_id::text AND status IN ('success','failed','cancelled')
    ORDER BY started_at, id LIMIT batch_size
    FOR UPDATE
  ));
  GET DIAGNOSTICS deleted = ROW_COUNT;
  -- Keep the parent and its workflow version. Clear its log after the bar rows.
  IF deleted = batch_size THEN
    RETURN jsonb_build_object('deleted', deleted, 'hasMore', true);
  END IF;
  UPDATE public.workflow_runs SET result = NULL WHERE id = p_run_id AND result IS NOT NULL;
  GET DIAGNOSTICS cleared = ROW_COUNT;
  RETURN jsonb_build_object('deleted', deleted + cleared, 'hasMore', false);
END $$;
REVOKE ALL ON FUNCTION public.clear_backtest_execution_history_batch(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.clear_backtest_execution_history_batch(uuid,uuid,uuid) TO service_role;

-- Keep the activation snapshot, including when buffered event rows arrive after Clear.
CREATE OR REPLACE FUNCTION public.clear_live_execution_history_batch(
  p_user_id uuid, p_workflow_id uuid, p_execution_id uuid
) RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  batch_size CONSTANT integer := 250;
  deleted bigint;
BEGIN
  PERFORM 1 FROM public.live_strategies
  WHERE id = p_execution_id AND mode = 'live' AND user_id = p_user_id AND workflow_id = p_workflow_id
    AND status IN ('completed','failed','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Live activation is unavailable or still running' USING ERRCODE='40001'; END IF;
  DELETE FROM public.workflow_runs r
  WHERE r.id = ANY(ARRAY(
    SELECT id FROM public.workflow_runs
    WHERE workflow_id = p_workflow_id AND initiated_by = p_user_id AND execution_id = p_execution_id
      AND scope_snapshot ->> 'backtestParentRunId' IS NULL AND status IN ('success','failed','cancelled')
    ORDER BY started_at, id LIMIT batch_size
    FOR UPDATE
  ));
  GET DIAGNOSTICS deleted = ROW_COUNT;
  -- Leave the history visible and retryable until the last batch succeeds.
  IF deleted < batch_size THEN
    UPDATE public.live_strategies SET history_cleared_at = now()
    WHERE id = p_execution_id AND history_cleared_at IS NULL;
  END IF;
  RETURN jsonb_build_object('deleted', deleted, 'hasMore', deleted = batch_size);
END $$;
REVOKE ALL ON FUNCTION public.clear_live_execution_history_batch(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.clear_live_execution_history_batch(uuid,uuid,uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
