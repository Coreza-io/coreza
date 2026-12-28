BEGIN;

ALTER TABLE public.workflows ADD COLUMN active_workflow_version_id uuid
  REFERENCES public.workflow_versions(id) DEFERRABLE INITIALLY DEFERRED;

-- A queued activation has no asynchronous graph publisher: every admitted run
-- takes its own FK before it can enter BullMQ. The workflow pin can then be
-- released after admission closes, without waiting for history publication.
CREATE FUNCTION public.claim_queued_live_activation(
  p_user_id uuid, p_workflow_id uuid, p_execution_id uuid, p_expected_revision bigint,
  p_reporting boolean, p_verify_only boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE w public.workflows; v public.workflow_versions; version_id uuid;
BEGIN
  IF p_user_id IS NULL OR p_workflow_id IS NULL OR p_execution_id IS NULL
    OR p_expected_revision IS NULL OR p_expected_revision NOT BETWEEN 0 AND 9007199254740991
    OR p_reporting IS NULL OR p_verify_only IS NULL OR NOT public.queued_live_graph_references_ready() THEN
    RAISE EXCEPTION 'Queued live graph reference capability unavailable' USING ERRCODE = '40001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:' || p_execution_id::text, 0));
  SELECT * INTO STRICT w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF p_verify_only THEN
    RETURN w.active_execution_id IS NOT DISTINCT FROM p_execution_id AND (
      (p_reporting AND w.is_active AND w.active_workflow_version_id IS NULL AND EXISTS (
        SELECT 1 FROM public.live_strategies a WHERE a.id = p_execution_id AND a.execution_id = a.id
          AND a.workflow_id = w.id AND a.user_id = w.user_id AND a.mode = 'live' AND a.status = 'pending'
          AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL
          AND a.source_workflow_revision = p_expected_revision AND a.workflow_version_id IS NOT NULL))
      OR (NOT p_reporting AND NOT w.is_active AND EXISTS (
        SELECT 1 FROM public.workflow_versions WHERE id = w.active_workflow_version_id
          AND workflow_id = w.id AND source_workflow_revision = p_expected_revision)));
  END IF;
  IF w.is_active OR w.active_workflow_version_id IS NOT NULL OR w.revision IS DISTINCT FROM p_expected_revision
    OR EXISTS (SELECT 1 FROM public.live_strategies WHERE id = p_execution_id)
    OR EXISTS (SELECT 1 FROM public.workflow_runs WHERE workflow_id = w.id
      AND (execution_id = p_execution_id OR scope_snapshot ->> 'liveActivationId' = p_execution_id::text)) THEN
    RAISE EXCEPTION 'Queued live activation claim conflict' USING ERRCODE = '40001';
  END IF;
  IF p_reporting THEN
    IF public.claim_reporting_activation_internal(p_user_id, p_workflow_id, p_execution_id,
        p_expected_revision, NULL, NULL, false) IS DISTINCT FROM 'claimed' THEN
      RAISE EXCEPTION 'Queued reporting claim conflict' USING ERRCODE = '40001';
    END IF;
    SELECT workflow_version_id INTO version_id FROM public.live_strategies WHERE id = p_execution_id;
  ELSE
    version_id := public.capture_workflow_version(w.user_id, w.id, w.revision, w.name, w.nodes, w.edges, w.node_clusters);
    UPDATE public.workflows SET active_execution_id = p_execution_id, active_workflow_version_id = version_id,
      schedule_cron = NULL, updated_at = now() WHERE id = w.id;
  END IF;
  SELECT * INTO v FROM public.workflow_versions WHERE id = version_id AND workflow_id = w.id FOR SHARE;
  IF NOT FOUND OR v.source_workflow_revision IS DISTINCT FROM w.revision
    OR (v.nodes, v.edges, v.node_clusters) IS DISTINCT FROM (w.nodes, w.edges, w.node_clusters)
    OR v.node_count IS DISTINCT FROM jsonb_array_length(v.nodes)
    OR v.edge_count IS DISTINCT FROM jsonb_array_length(v.edges)
    OR NOT (v.nodes @> '[{"name":"Scheduler"}]'::jsonb
      OR v.nodes @> '[{"node_type":"trigger","executionMode":"webhook_listening"}]'::jsonb
      OR v.nodes @> '[{"node_type":"trigger","subCategory":"webhook"}]'::jsonb) THEN
    RAISE EXCEPTION 'Queued live graph version unavailable' USING ERRCODE = '40001';
  END IF;
  RETURN true;
END $$;

-- The workflow row serializes admission and worker startup against the cutoff.
CREATE FUNCTION public.admit_queued_live_run(
  p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_version_id uuid,
  p_revision bigint, p_schedule_key text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE w public.workflows; a public.live_strategies; v public.workflow_versions; run_id uuid;
BEGIN
  IF p_activation_id IS NULL OR p_version_id IS NULL OR p_revision IS NULL
    OR NOT public.queued_live_graph_references_ready() THEN
    RAISE EXCEPTION 'Queued live graph binding is missing' USING ERRCODE = '40001';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('protected-live-history:' || p_activation_id::text, 0));
  SELECT * INTO w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND OR NOT w.is_active OR w.active_execution_id IS DISTINCT FROM p_activation_id THEN RETURN NULL; END IF;
  IF w.active_workflow_version_id IS NULL THEN
    SELECT * INTO a FROM public.live_strategies WHERE id = p_activation_id AND execution_id = id
      AND user_id = w.user_id AND workflow_id = w.id AND mode = 'live' AND status = 'running'
      AND protected_live_source IS NULL AND NOT (coalesce(metrics_context, '{}'::jsonb) ? 'stop_token')
      AND metrics_context ->> 'executionMode' IS DISTINCT FROM 'protected' AND history_cleared_at IS NULL
      AND workflow_version_id = p_version_id AND source_workflow_revision = p_revision FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  ELSIF w.active_workflow_version_id IS DISTINCT FROM p_version_id THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v FROM public.workflow_versions WHERE id = p_version_id AND workflow_id = w.id
    AND source_workflow_revision = p_revision FOR SHARE;
  IF NOT FOUND OR v.node_count IS DISTINCT FROM jsonb_array_length(v.nodes)
    OR v.edge_count IS DISTINCT FROM jsonb_array_length(v.edges)
    OR NOT (CASE WHEN p_schedule_key IS NOT NULL THEN v.nodes @> '[{"name":"Scheduler"}]'::jsonb
      ELSE v.nodes @> '[{"node_type":"trigger","executionMode":"webhook_listening"}]'::jsonb
        OR v.nodes @> '[{"node_type":"trigger","subCategory":"webhook"}]'::jsonb END) THEN
    RAISE EXCEPTION 'Invalid queued live graph reference' USING ERRCODE = '40001';
  END IF;
  INSERT INTO public.workflow_runs (workflow_id, initiated_by, execution_id, workflow_version_id, source_workflow_revision,
    status, schedule_key, scope_snapshot, nodes, edges, node_clusters, node_count, edge_count)
  VALUES (w.id, w.user_id, a.id, v.id, v.source_workflow_revision, 'queued', p_schedule_key,
    jsonb_build_object('liveActivationId', p_activation_id), NULL, NULL, '[]'::jsonb, v.node_count, v.edge_count)
  RETURNING id INTO run_id;
  RETURN run_id;
END $$;

CREATE FUNCTION public.start_queued_live_run(
  p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_run_id uuid, p_version_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE w public.workflows;
BEGIN
  SELECT * INTO w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND OR NOT w.is_active OR w.active_execution_id IS DISTINCT FROM p_activation_id THEN RETURN false; END IF;
  UPDATE public.workflow_runs r SET status = 'running'
  WHERE r.id = p_run_id AND r.workflow_id = w.id AND r.initiated_by = w.user_id AND r.status = 'queued'
    AND r.workflow_version_id = p_version_id AND r.scope_snapshot ->> 'liveActivationId' = p_activation_id::text
    AND ((r.execution_id IS NULL AND w.active_workflow_version_id = p_version_id)
      OR (r.execution_id = p_activation_id AND EXISTS (
        SELECT 1 FROM public.live_strategies a WHERE a.id = p_activation_id AND a.execution_id = a.id
          AND a.workflow_id = w.id AND a.user_id = w.user_id AND a.mode = 'live' AND a.status = 'running'
          AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL
          AND NOT (coalesce(a.metrics_context, '{}'::jsonb) ? 'stop_token')
          AND a.workflow_version_id = p_version_id)));
  RETURN FOUND;
END $$;

CREATE FUNCTION public.guard_queued_live_pin() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.active_workflow_version_id IS NOT NULL
      OR (OLD.is_active AND EXISTS (
        SELECT 1 FROM public.live_strategies a WHERE a.workflow_id = OLD.id AND a.id = OLD.active_execution_id
          AND a.mode = 'live' AND a.protected_live_source IS NULL AND a.workflow_version_id IS NOT NULL
      )) OR EXISTS (
      SELECT 1 FROM public.workflow_runs r WHERE r.workflow_id = OLD.id
        AND r.scope_snapshot ->> 'liveActivationId' IS NOT NULL AND r.status IN ('queued','running','cancelling')
    ) THEN RAISE EXCEPTION 'Queued live activation is still starting or draining' USING ERRCODE = '40001'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id
      OR (NEW.active_execution_id IS DISTINCT FROM OLD.active_execution_id AND NEW.active_execution_id IS NOT NULL))
    AND EXISTS (
      SELECT 1 FROM public.workflow_runs r WHERE r.workflow_id = OLD.id
        AND r.scope_snapshot ->> 'liveActivationId' IS NOT NULL
        AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR r.status IN ('queued','running','cancelling'))
    ) THEN RAISE EXCEPTION 'Queued live activation is still draining or retains history' USING ERRCODE = '40001'; END IF;
  IF (NEW.active_workflow_version_id IS NOT NULL OR (TG_OP = 'UPDATE' AND OLD.active_workflow_version_id IS NOT NULL))
    AND (TG_OP = 'INSERT' OR
      (NEW.user_id, NEW.active_execution_id, NEW.active_workflow_version_id, NEW.is_active)
      IS DISTINCT FROM (OLD.user_id, OLD.active_execution_id, OLD.active_workflow_version_id, OLD.is_active))
    AND current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc
      WHERE oid = to_regprocedure('public.claim_queued_live_activation(uuid,uuid,uuid,bigint,boolean,boolean)')))
  THEN RAISE EXCEPTION 'Queued live pin requires scoped lifecycle authority' USING ERRCODE = '40001'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_queued_live_pin BEFORE INSERT OR UPDATE OF user_id, active_execution_id, active_workflow_version_id, is_active
  OR DELETE ON public.workflows FOR EACH ROW EXECUTE FUNCTION public.guard_queued_live_pin();

CREATE FUNCTION public.transition_unlinked_queued_activation(
  p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_action text, p_schedule_cron text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE w public.workflows;
BEGIN
  SELECT * INTO w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id
    AND active_execution_id = p_activation_id AND active_workflow_version_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_action = 'start' AND NOT w.is_active THEN
    UPDATE public.workflows SET is_active = true, schedule_cron = p_schedule_cron, updated_at = now()
      WHERE id = w.id RETURNING * INTO w;
  ELSIF p_action = 'cutoff' AND w.is_active THEN
    UPDATE public.workflows SET is_active = false, updated_at = now() WHERE id = w.id RETURNING * INTO w;
  ELSIF p_action = 'release' AND NOT w.is_active THEN
    UPDATE public.workflows SET active_execution_id = NULL, active_workflow_version_id = NULL,
      schedule_cron = NULL, updated_at = now() WHERE id = w.id RETURNING * INTO w;
  ELSE
    RETURN NULL;
  END IF;
  RETURN to_jsonb(w);
END $$;

-- Reuse the original guard for streaming and protected projections. The new
-- queued shape is identified by its activation provenance, with or without a
-- reporting link. Only the scoped admission function can create it.
CREATE OR REPLACE FUNCTION public.guard_live_graph_run() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE activation public.live_strategies; reference boolean;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.scope_snapshot ->> 'liveActivationId' IS NOT NULL THEN
    IF TG_OP = 'DELETE' THEN
      IF OLD.status NOT IN ('success','failed','cancelled','interrupted') THEN
        RAISE EXCEPTION 'Queued live history is still running' USING ERRCODE = '40001';
      END IF;
      RETURN OLD;
    END IF;
    IF (to_jsonb(NEW) - ARRAY['status','result','error_message','completed_at','cancel_requested_at','cancel_acknowledged_at','variable_revision'])
        IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status','result','error_message','completed_at','cancel_requested_at','cancel_acknowledged_at','variable_revision'])
      OR (NEW.status IS DISTINCT FROM OLD.status AND (
        OLD.status NOT IN ('queued','running','cancelling') OR NEW.status NOT IN ('running','cancelling','success','failed','cancelled','interrupted')
        OR (OLD.status = 'cancelling' AND NEW.status = 'running')))
      OR OLD.status IN ('success','failed','cancelled','interrupted') AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'Queued live graph binding or terminal history is immutable' USING ERRCODE = '40001';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.scope_snapshot ->> 'liveActivationId' IS NOT NULL THEN
    IF TG_OP <> 'INSERT' OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc
        WHERE oid = to_regprocedure('public.admit_queued_live_run(uuid,uuid,uuid,uuid,bigint,text)')))
      OR NEW.nodes IS NOT NULL OR NEW.edges IS NOT NULL OR NEW.node_clusters IS DISTINCT FROM '[]'::jsonb
      OR NEW.workflow_version_id IS NULL OR NEW.protected_live_publication IS NOT NULL OR NEW.status <> 'queued' THEN
      RAISE EXCEPTION 'Queued live history requires scoped admission' USING ERRCODE = '40001';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'INSERT' AND public.is_live_graph_reference(OLD) THEN
    RAISE EXCEPTION 'Reference history is immutable; clear requires verified disposition' USING ERRCODE = '40001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  reference := public.is_live_graph_reference(NEW);
  IF TG_OP = 'UPDATE' AND NEW.execution_id IS NOT DISTINCT FROM OLD.execution_id
      AND NOT reference THEN RETURN NEW; END IF;
  IF NEW.execution_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('protected-live-history:' || NEW.execution_id::text, 0));
    SELECT * INTO activation FROM public.live_strategies WHERE execution_id = NEW.execution_id;
  END IF;
  IF reference THEN
    IF TG_OP <> 'INSERT' OR activation.id IS DISTINCT FROM NEW.execution_id
      OR activation.mode IS DISTINCT FROM 'live' OR activation.history_cleared_at IS NOT NULL
      OR NEW.initiated_by IS NULL OR NEW.initiated_by IS DISTINCT FROM activation.user_id
      OR NEW.workflow_id IS DISTINCT FROM activation.workflow_id
      OR NEW.workflow_version_id IS DISTINCT FROM activation.workflow_version_id
      OR NEW.source_workflow_revision IS NULL OR NEW.source_workflow_revision < 0
      OR NEW.source_workflow_revision IS DISTINCT FROM activation.source_workflow_revision
      OR NEW.nodes IS NOT NULL OR NEW.edges IS NOT NULL OR NEW.node_clusters IS DISTINCT FROM '[]'::jsonb
      THEN RAISE EXCEPTION 'Invalid reference history binding' USING ERRCODE = '40001'; END IF;

    IF NEW.protected_live_publication IS NOT NULL THEN
      -- The original protected guard separately enforces its receipt and authority.
      IF activation.protected_live_source IS NULL
        OR NEW.protected_live_publication ->> 'sourceDigest' IS DISTINCT FROM activation.protected_live_source
        OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc
          WHERE oid = to_regprocedure('public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean)')))
      THEN RAISE EXCEPTION 'Protected graph projection requires original publication authority' USING ERRCODE = '40001'; END IF;
    ELSIF activation.protected_live_source IS NOT NULL
      OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc
        WHERE oid = to_regprocedure('public.publish_reference_live_runs(jsonb)')))
    THEN RAISE EXCEPTION 'Reference history requires scoped publication' USING ERRCODE = '40001'; END IF;
  ELSIF public.has_retained_live_stream_graph(activation) THEN
    -- Old inline writers must be drained before the default-format cutover.
    RAISE EXCEPTION 'Ordinary streaming history requires the activation graph reference' USING ERRCODE = '40001';
  ELSIF TG_OP = 'INSERT' AND NEW.status = 'queued' AND (
    (activation.id IS NOT NULL AND activation.mode = 'live' AND activation.protected_live_source IS NULL
      AND EXISTS (
        SELECT 1 FROM public.workflow_versions v WHERE v.id = activation.workflow_version_id
          AND v.workflow_id = NEW.workflow_id AND (v.nodes @> '[{"name":"Scheduler"}]'::jsonb
            OR v.nodes @> '[{"node_type":"trigger","executionMode":"webhook_listening"}]'::jsonb
            OR v.nodes @> '[{"node_type":"trigger","subCategory":"webhook"}]'::jsonb)
      ))
    OR (NEW.schedule_key IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.workflows w WHERE w.id = NEW.workflow_id AND w.active_workflow_version_id IS NOT NULL
    ))
  ) THEN
    RAISE EXCEPTION 'Queued live history requires the activation graph reference' USING ERRCODE = '40001';
  END IF;
  RETURN NEW;
END $$;
-- A retained version can still be used by a live pin or a run after stop.
CREATE OR REPLACE FUNCTION public.guard_live_graph_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' OR
    (NEW.id, NEW.workflow_id, NEW.source_workflow_revision, NEW.nodes, NEW.edges, NEW.node_clusters, NEW.node_count, NEW.edge_count)
    IS DISTINCT FROM (OLD.id, OLD.workflow_id, OLD.source_workflow_revision, OLD.nodes, OLD.edges, OLD.node_clusters, OLD.node_count, OLD.edge_count)
  THEN
    IF EXISTS (SELECT 1 FROM public.live_strategies a WHERE a.workflow_version_id = OLD.id AND public.has_retained_live_stream_graph(a))
      OR EXISTS (SELECT 1 FROM public.workflows w WHERE w.active_workflow_version_id = OLD.id)
      OR (TG_OP = 'UPDATE' AND (
        EXISTS (SELECT 1 FROM public.workflow_runs r WHERE r.workflow_version_id = OLD.id
          AND r.scope_snapshot ->> 'liveActivationId' IS NOT NULL)
        OR EXISTS (SELECT 1 FROM public.live_strategies a WHERE a.workflow_version_id = OLD.id AND a.mode = 'live'
          AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL)))
    THEN RAISE EXCEPTION 'Referenced live workflow version is immutable' USING ERRCODE = '40001'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.clear_live_execution_history_batch(
  p_user_id uuid, p_workflow_id uuid, p_execution_id uuid
) RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  batch_size CONSTANT integer := 250;
  deleted bigint;
  active_id uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM public.workflow_runs r WHERE r.workflow_id = p_workflow_id
      AND r.initiated_by = p_user_id AND r.execution_id = p_execution_id
      AND r.scope_snapshot ->> 'liveActivationId' = p_execution_id::text) THEN
    SELECT w.active_execution_id INTO STRICT active_id FROM public.workflows w
      WHERE w.id = p_workflow_id AND w.user_id = p_user_id FOR UPDATE;
    IF active_id = p_execution_id OR EXISTS (SELECT 1 FROM public.workflow_runs r
        WHERE r.workflow_id = p_workflow_id AND r.initiated_by = p_user_id AND r.execution_id = p_execution_id
          AND r.status IN ('queued','running','cancelling')) THEN
      RAISE EXCEPTION 'Queued live activation is still draining' USING ERRCODE = '40001';
    END IF;
  END IF;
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

CREATE OR REPLACE FUNCTION public.prune_unlinked_execution_history(
  p_cutoff timestamptz, p_batch_size integer, p_workflow_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE deleted_counts jsonb;
BEGIN
  -- Explicit clear serializes with admission and rejects active or draining
  -- queued activations. Age-based expiry still prunes terminal unlinked rows.
  IF p_workflow_id IS NOT NULL THEN
    PERFORM 1 FROM public.workflows WHERE id = p_workflow_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM public.workflows WHERE id = p_workflow_id AND active_workflow_version_id IS NOT NULL)
      OR EXISTS (SELECT 1 FROM public.workflow_runs r WHERE r.workflow_id = p_workflow_id
        AND r.execution_id IS NULL AND r.scope_snapshot ->> 'liveActivationId' IS NOT NULL
        AND r.status IN ('queued','running','cancelling')) THEN
      RAISE EXCEPTION 'Queued live activation is still starting or draining' USING ERRCODE = '40001';
    END IF;
  END IF;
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
  SELECT jsonb_build_object('roots', (SELECT count(*) FROM roots), 'deleted', (SELECT count(*) FROM deleted)) INTO deleted_counts;
  RETURN deleted_counts;
END $$;

CREATE FUNCTION public.queued_live_graph_references_ready() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT public.live_graph_references_ready()
    AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.workflows'::regclass
      AND tgname = 'guard_queued_live_pin' AND tgenabled = 'O'
      AND tgfoid = to_regprocedure('public.guard_queued_live_pin()'))
    AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.workflows'::regclass
      AND conname = 'workflows_active_workflow_version_id_fkey' AND contype = 'f' AND convalidated
      AND confrelid = 'public.workflow_versions'::regclass)
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('public.claim_queued_live_activation(uuid,uuid,uuid,bigint,boolean,boolean)'),
        ('public.transition_unlinked_queued_activation(uuid,uuid,uuid,text,text)'),
        ('public.admit_queued_live_run(uuid,uuid,uuid,uuid,bigint,text)'),
        ('public.start_queued_live_run(uuid,uuid,uuid,uuid,uuid)'),
        ('public.queued_live_graph_references_ready()')
      ) r(signature)
      LEFT JOIN pg_proc p ON p.oid = to_regprocedure(r.signature)
      WHERE p.oid IS NULL OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
        OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')
    );
$$;

REVOKE ALL ON FUNCTION public.guard_queued_live_pin() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.claim_queued_live_activation(uuid,uuid,uuid,bigint,boolean,boolean),
  public.transition_unlinked_queued_activation(uuid,uuid,uuid,text,text),
  public.admit_queued_live_run(uuid,uuid,uuid,uuid,bigint,text),
  public.start_queued_live_run(uuid,uuid,uuid,uuid,uuid), public.queued_live_graph_references_ready() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_queued_live_activation(uuid,uuid,uuid,bigint,boolean,boolean),
  public.transition_unlinked_queued_activation(uuid,uuid,uuid,text,text),
  public.admit_queued_live_run(uuid,uuid,uuid,uuid,bigint,text),
  public.start_queued_live_run(uuid,uuid,uuid,uuid,uuid), public.queued_live_graph_references_ready() TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
