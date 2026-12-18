BEGIN;

CREATE FUNCTION public.create_workflow_reference_run(
  p_user_id uuid, p_workflow_id uuid, p_revision bigint, p_idempotency_key uuid, p_request_fingerprint text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  w public.workflows;
  run public.workflow_runs;
  version_id uuid;
BEGIN
  SELECT * INTO STRICT w FROM public.workflows
    WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF p_revision IS NULL OR w.revision IS DISTINCT FROM p_revision THEN
    RAISE EXCEPTION 'Workflow changed during run admission' USING ERRCODE = '40001';
  END IF;
  PERFORM 1 FROM public.workflow_versions
    WHERE workflow_id = w.id AND source_workflow_revision = w.revision FOR SHARE;
  version_id := public.capture_workflow_version(w.user_id, w.id, w.revision, w.name, w.nodes, w.edges, w.node_clusters);
  INSERT INTO public.workflow_runs (
    workflow_id, initiated_by, status, workflow_version_id, source_workflow_revision,
    nodes, edges, node_clusters, node_count, edge_count, idempotency_key, request_fingerprint
  ) VALUES (
    w.id, w.user_id, 'queued', version_id, w.revision,
    NULL, NULL, '[]'::jsonb, jsonb_array_length(w.nodes), jsonb_array_length(w.edges), p_idempotency_key, p_request_fingerprint
  ) RETURNING * INTO run;
  RETURN jsonb_build_object('id', run.id, 'status', run.status, 'workflow_version_id', run.workflow_version_id,
    'request_fingerprint', run.request_fingerprint);
END $$;

REVOKE ALL ON FUNCTION public.create_workflow_reference_run(uuid,uuid,bigint,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_workflow_reference_run(uuid,uuid,bigint,uuid,text) TO service_role;

-- The existing version FK prevents deleting a graph that a run retains.
-- Extend the update guard to cover all history references as well.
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
        EXISTS (SELECT 1 FROM public.workflow_runs r WHERE r.workflow_version_id = OLD.id)
        OR EXISTS (SELECT 1 FROM public.live_strategies a WHERE a.workflow_version_id = OLD.id AND a.mode = 'live'
          AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL)))
    THEN RAISE EXCEPTION 'Referenced workflow version is immutable' USING ERRCODE = '40001'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
