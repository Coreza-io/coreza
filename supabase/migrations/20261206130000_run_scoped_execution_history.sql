BEGIN;

ALTER TABLE public.backtests
  ADD COLUMN IF NOT EXISTS workflow_run_id uuid REFERENCES public.workflow_runs(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS backtests_workflow_run_id_idx
  ON public.backtests (workflow_run_id) WHERE workflow_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS workflow_runs_activation_history_idx
  ON public.workflow_runs (workflow_id, execution_id, started_at, id) WHERE execution_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS workflow_runs_backtest_parent_history_idx
  ON public.workflow_runs (workflow_id, (scope_snapshot ->> 'backtestParentRunId'), started_at, id)
  WHERE scope_snapshot ->> 'backtestParentRunId' IS NOT NULL;
CREATE INDEX IF NOT EXISTS workflow_runs_started_backtest_history_idx
  ON public.workflow_runs (workflow_id, started_at DESC, id DESC)
  WHERE scope_snapshot ->> 'executionMode' = 'backtest'
    AND scope_snapshot ->> 'backtestStarted' = 'true'
    AND scope_snapshot ->> 'backtestParentRunId' IS NULL;
CREATE INDEX IF NOT EXISTS live_strategies_workflow_history_idx
  ON public.live_strategies (workflow_id, mode, started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS backtests_workflow_history_idx
  ON public.backtests (workflow_id, started_at DESC, id DESC);
ALTER TABLE public.live_strategies ADD COLUMN IF NOT EXISTS history_cleared_at timestamptz;

-- Recover links only from the recorded BacktestInit result of an owned parent.
WITH candidates AS (
  SELECT b.id AS backtest_id, r.id AS run_id
  FROM public.workflow_runs r
  JOIN public.backtests b ON b.workflow_id = r.workflow_id AND b.user_id = r.initiated_by
    AND b.id::text = (r.result -> 'nodeResults' -> (r.result -> 'executionOrder' ->> 0) -> 'data' ->> 'backtest_id')
  WHERE r.scope_snapshot ->> 'executionMode' = 'backtest'
    AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
), unique_candidates AS (
  SELECT backtest_id, (array_agg(run_id))[1] AS run_id
  FROM candidates GROUP BY backtest_id HAVING count(*) = 1
)
UPDATE public.backtests b SET workflow_run_id = c.run_id
FROM unique_candidates c WHERE b.id = c.backtest_id AND b.workflow_run_id IS NULL;

CREATE OR REPLACE FUNCTION public.guard_backtest_workflow_run()
RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.workflow_run_id IS NOT NULL
    AND (NEW.workflow_id, NEW.user_id) IS DISTINCT FROM (OLD.workflow_id, OLD.user_id) THEN
    RAISE EXCEPTION 'Backtest workflow run ownership is immutable';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.workflow_run_id IS NOT DISTINCT FROM OLD.workflow_run_id THEN
    RETURN NEW;
  END IF;
  IF auth.uid() IS NOT NULL THEN
    IF NEW.workflow_run_id IS NULL AND (TG_OP = 'INSERT' OR pg_trigger_depth() > 1) THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'Backtest workflow run links are managed by the backend';
  END IF;
  IF NEW.workflow_run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.workflow_runs r
    WHERE r.id = NEW.workflow_run_id AND r.workflow_id = NEW.workflow_id AND r.initiated_by = NEW.user_id
      AND r.scope_snapshot ->> 'executionMode' = 'backtest'
      AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
  ) THEN RAISE EXCEPTION 'Invalid backtest workflow run'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_backtest_workflow_run() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS guard_backtest_workflow_run ON public.backtests;
CREATE TRIGGER guard_backtest_workflow_run
  BEFORE INSERT OR UPDATE OF workflow_run_id, workflow_id, user_id ON public.backtests
  FOR EACH ROW EXECUTE FUNCTION public.guard_backtest_workflow_run();

-- A Backtest and a Live activation can share the same immutable workflow version.
ALTER TABLE public.workflow_versions ADD COLUMN IF NOT EXISTS source_workflow_revision bigint;
CREATE UNIQUE INDEX IF NOT EXISTS workflow_versions_source_revision_idx
  ON public.workflow_versions (workflow_id, source_workflow_revision)
  WHERE source_workflow_revision IS NOT NULL;
ALTER TABLE public.workflow_runs
  ADD COLUMN IF NOT EXISTS workflow_version_id uuid REFERENCES public.workflow_versions(id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE public.live_strategies
  ADD COLUMN IF NOT EXISTS workflow_version_id uuid REFERENCES public.workflow_versions(id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX IF NOT EXISTS workflow_runs_version_ref_idx
  ON public.workflow_runs (workflow_version_id) WHERE workflow_version_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS live_strategies_version_ref_idx
  ON public.live_strategies (workflow_version_id) WHERE workflow_version_id IS NOT NULL;

ALTER POLICY "Users can insert their workflow versions" ON public.workflow_versions
  WITH CHECK (source_workflow_revision IS NULL AND EXISTS (
    SELECT 1 FROM public.workflows w WHERE w.id = workflow_versions.workflow_id AND w.user_id = auth.uid()
  ));
ALTER POLICY "Users can delete their workflow versions" ON public.workflow_versions
  USING (
    EXISTS (SELECT 1 FROM public.workflows w WHERE w.id = workflow_versions.workflow_id AND w.user_id = auth.uid())
    AND NOT EXISTS (SELECT 1 FROM public.workflow_runs r WHERE r.workflow_version_id = workflow_versions.id)
    AND NOT EXISTS (SELECT 1 FROM public.live_strategies s WHERE s.workflow_version_id = workflow_versions.id)
  );
REVOKE UPDATE ON public.workflow_versions FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.capture_run_workflow_version(
  p_user_id uuid, p_workflow_id uuid, p_revision bigint,
  p_name text, p_nodes jsonb, p_edges jsonb, p_clusters jsonb
) RETURNS uuid LANGUAGE plpgsql SET search_path='' AS $$
DECLARE current_name text; existing public.workflow_versions; version_id uuid;
BEGIN
  IF p_revision IS NULL THEN RETURN NULL; END IF;

  -- Serialize version numbering with the workflow save RPC.
  SELECT w.name INTO STRICT current_name
  FROM public.workflows w WHERE w.id = p_workflow_id AND w.user_id = p_user_id FOR UPDATE;
  SELECT * INTO existing FROM public.workflow_versions
  WHERE workflow_id = p_workflow_id AND source_workflow_revision = p_revision FOR KEY SHARE;

  IF FOUND THEN
    IF (existing.nodes, existing.edges, existing.node_clusters)
      IS DISTINCT FROM (p_nodes, p_edges, p_clusters) THEN
      RAISE EXCEPTION 'Workflow revision does not match its saved run version' USING ERRCODE='40001';
    END IF;
    RETURN existing.id;
  END IF;

  INSERT INTO public.workflow_versions (
    workflow_id, version_number, source_workflow_revision, name, nodes, edges,
    node_clusters, node_count, edge_count, created_by
  )
  SELECT p_workflow_id, COALESCE(MAX(version_number), 0) + 1, p_revision,
    COALESCE(p_name, current_name), p_nodes, p_edges, p_clusters,
    jsonb_array_length(p_nodes), jsonb_array_length(p_edges), p_user_id
  FROM public.workflow_versions WHERE workflow_id = p_workflow_id
  RETURNING id INTO version_id;
  RETURN version_id;
END $$;
REVOKE ALL ON FUNCTION public.capture_run_workflow_version(uuid,uuid,bigint,text,jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.capture_run_workflow_version(uuid,uuid,bigint,text,jsonb,jsonb,jsonb) TO service_role;

DROP FUNCTION IF EXISTS public.claim_reporting_activation(uuid,uuid,uuid);
CREATE OR REPLACE FUNCTION public.claim_reporting_activation(
  p_user_id uuid, p_workflow_id uuid, p_execution_id uuid, p_expected_revision bigint DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
DECLARE w public.workflows; version_id uuid;
BEGIN
  SELECT * INTO STRICT w FROM public.workflows WHERE id=p_workflow_id AND user_id=p_user_id FOR UPDATE;
  IF w.is_active THEN RAISE EXCEPTION 'Workflow is already active' USING ERRCODE='40001'; END IF;
  IF p_expected_revision IS NOT NULL AND w.revision IS DISTINCT FROM p_expected_revision THEN
    RAISE EXCEPTION 'Workflow changed during activation. Retry with the latest revision.' USING ERRCODE='40001';
  END IF;
  version_id := public.capture_run_workflow_version(p_user_id,w.id,w.revision,w.name,w.nodes,w.edges,w.node_clusters);
  INSERT INTO public.live_strategies(id,mode,user_id,workflow_id,execution_id,name,status,started_at,source_workflow_revision,workflow_version_id,metrics_context)
  VALUES(p_execution_id,'live',p_user_id,p_workflow_id,p_execution_id,w.name,'pending',now(),w.revision,version_id,
    '{"source":"live","granularity":"intraday","initial_capital":"unavailable","average_trade_return_unit":"percent","avg_holding_period_unit":"milliseconds"}');
  UPDATE public.workflows SET is_active=true,active_execution_id=p_execution_id,updated_at=now() WHERE id=w.id;
END $$;
REVOKE ALL ON FUNCTION public.claim_reporting_activation(uuid,uuid,uuid,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_reporting_activation(uuid,uuid,uuid,bigint) TO service_role;

-- Record the start even when initialization fails before writing a backtest result.
CREATE OR REPLACE FUNCTION public.start_backtest_history_run(
  p_user_id uuid, p_workflow_id uuid, p_run_id uuid
) RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE run public.workflow_runs; version_id uuid;
BEGIN
  -- Match the activation/saving lock order before locking the run.
  PERFORM 1 FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT * INTO run FROM public.workflow_runs
  WHERE id = p_run_id AND workflow_id = p_workflow_id AND initiated_by = p_user_id
    AND status = 'queued' AND scope_snapshot ->> 'executionMode' = 'backtest'
    AND scope_snapshot ->> 'backtestParentRunId' IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  version_id := public.capture_run_workflow_version(
    p_user_id, p_workflow_id, run.source_workflow_revision, run.scope_snapshot ->> 'workflowName',
    run.nodes, run.edges, run.node_clusters
  );
  run.scope_snapshot := run.scope_snapshot || '{"backtestStarted":true}'::jsonb;
  UPDATE public.workflow_runs SET
    status = 'running', started_at = now(), workflow_version_id = version_id,
    nodes = CASE WHEN version_id IS NULL THEN nodes ELSE NULL END,
    edges = CASE WHEN version_id IS NULL THEN edges ELSE NULL END,
    node_clusters = CASE WHEN version_id IS NULL THEN node_clusters ELSE '[]'::jsonb END,
    scope_snapshot = run.scope_snapshot
  WHERE id = run.id;
  RETURN run.scope_snapshot;
END $$;
REVOKE ALL ON FUNCTION public.start_backtest_history_run(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.start_backtest_history_run(uuid,uuid,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.clear_backtest_execution_history(
  p_user_id uuid, p_workflow_id uuid, p_run_id uuid
) RETURNS bigint LANGUAGE plpgsql SET search_path='' AS $$
DECLARE run_status text; deleted bigint; cleared bigint;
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
  DELETE FROM public.workflow_runs
  WHERE workflow_id = p_workflow_id AND initiated_by = p_user_id
    AND scope_snapshot ->> 'backtestParentRunId' = p_run_id::text AND status IN ('success','failed','cancelled');
  GET DIAGNOSTICS deleted = ROW_COUNT;
  UPDATE public.workflow_runs SET result = NULL WHERE id = p_run_id AND result IS NOT NULL;
  GET DIAGNOSTICS cleared = ROW_COUNT;
  RETURN deleted + cleared;
END $$;
REVOKE ALL ON FUNCTION public.clear_backtest_execution_history(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.clear_backtest_execution_history(uuid,uuid,uuid) TO service_role;

-- Keep the activation snapshot, including when buffered event rows arrive after Clear.
CREATE OR REPLACE FUNCTION public.clear_live_execution_history(
  p_user_id uuid, p_workflow_id uuid, p_execution_id uuid
) RETURNS bigint LANGUAGE plpgsql SET search_path='' AS $$
DECLARE deleted bigint;
BEGIN
  UPDATE public.live_strategies SET history_cleared_at = COALESCE(history_cleared_at, now())
  WHERE id = p_execution_id AND mode = 'live' AND user_id = p_user_id AND workflow_id = p_workflow_id
    AND status IN ('completed','failed','cancelled');
  IF NOT FOUND THEN RAISE EXCEPTION 'Live activation is unavailable or still running' USING ERRCODE='40001'; END IF;
  DELETE FROM public.workflow_runs
  WHERE workflow_id = p_workflow_id AND initiated_by = p_user_id AND execution_id = p_execution_id
    AND scope_snapshot ->> 'backtestParentRunId' IS NULL AND status IN ('success','failed','cancelled');
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END $$;
REVOKE ALL ON FUNCTION public.clear_live_execution_history(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.clear_live_execution_history(uuid,uuid,uuid) TO service_role;

-- Both expiry and workflow-wide clearing leave associated runs for their result page.
CREATE OR REPLACE FUNCTION public.prune_unlinked_execution_history(
  p_cutoff timestamptz, p_batch_size integer, p_workflow_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE sql SET search_path='' AS $$
  WITH roots AS MATERIALIZED (
    SELECT r.id, r.workflow_id FROM public.workflow_runs r
    WHERE r.status IN ('success','failed','cancelled')
      AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
      AND (r.completed_at <= p_cutoff OR (p_workflow_id IS NOT NULL AND r.completed_at IS NULL))
      AND (p_workflow_id IS NULL OR r.workflow_id = p_workflow_id)
      AND NOT EXISTS (SELECT 1 FROM public.backtests b WHERE b.workflow_run_id = r.id)
      AND NOT EXISTS (
        SELECT 1 FROM public.live_strategies s
        WHERE s.mode = 'live' AND s.history_cleared_at IS NULL AND s.execution_id = r.execution_id
          AND s.workflow_id = r.workflow_id AND s.user_id = r.initiated_by
      )
    ORDER BY r.completed_at, r.id LIMIT p_batch_size
    FOR UPDATE OF r SKIP LOCKED
  ), deleted AS (
    DELETE FROM public.workflow_runs r USING roots
    WHERE r.workflow_id = roots.workflow_id AND r.status IN ('success','failed','cancelled')
      AND (r.id = roots.id OR r.scope_snapshot ->> 'backtestParentRunId' = roots.id::text)
    RETURNING r.id
  )
  SELECT jsonb_build_object('roots', (SELECT count(*) FROM roots), 'deleted', (SELECT count(*) FROM deleted));
$$;
REVOKE ALL ON FUNCTION public.prune_unlinked_execution_history(timestamptz,integer,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.prune_unlinked_execution_history(timestamptz,integer,uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
