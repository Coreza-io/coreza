BEGIN;

-- L4a.2: SQL projection only. The protected FULL v1, digest, independent
-- witness, ACK, enrollment arguments and original RPC signature are unchanged.
-- The ordinary L4 migration's guard also validates the protected reference
-- row's existing activation/source binding and original RPC owner.
CREATE FUNCTION public.publish_protected_live_history_projection(
  p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_version_id uuid, p_source_digest text,
  p_run_id uuid, p_event_id text, p_digest text, p_full text, p_verify_only boolean, p_reference boolean
) RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  activation public.live_strategies;
  graph public.workflow_versions;
  existing public.workflow_runs;
  full_record jsonb;
  publication jsonb;
  started timestamptz;
  completed timestamptz;
  full_fields constant text[] := ARRAY['version', 'tenantId', 'workflowId', 'activationId', 'workflowVersionId',
    'sourceDigest', 'entryId', 'eventId', 'runId', 'status', 'startedAt', 'completedAt', 'result', 'errorMessage',
    'variableRevision', 'nodes', 'edges', 'nodeClusters'];
BEGIN
  IF p_activation_id IS NULL OR p_verify_only IS NULL OR p_full IS NULL OR octet_length(p_full) NOT BETWEEN 1 AND 131072
      OR p_event_id IS NULL OR p_event_id !~ '^[0-9a-f]{64}$' OR p_run_id IS NULL
      OR p_digest IS DISTINCT FROM encode(sha256(convert_to(p_full, 'UTF8')), 'hex') THEN RETURN 'conflict'; END IF;
  IF NOT public.protected_live_history_ready() OR p_reference IS NULL THEN RETURN 'ineligible'; END IF;
  IF p_reference AND NOT public.live_graph_references_ready() THEN RETURN 'ineligible'; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('protected-live-history:' || p_activation_id::text, 0));
  SELECT * INTO activation FROM public.live_strategies
    WHERE id = p_activation_id AND execution_id = p_activation_id AND mode = 'live'
      AND user_id = p_user_id AND workflow_id = p_workflow_id AND workflow_version_id = p_version_id
      AND history_cleared_at IS NULL AND protected_live_source = p_source_digest
    FOR SHARE;
  IF NOT FOUND THEN RETURN 'ineligible'; END IF;
  SELECT v.* INTO graph FROM public.workflow_versions v
    JOIN public.workflows w ON w.id = v.workflow_id
    WHERE v.id = p_version_id AND w.id = p_workflow_id AND w.user_id = p_user_id;
  IF NOT FOUND OR activation.source_workflow_revision IS DISTINCT FROM graph.source_workflow_revision
    THEN RETURN 'ineligible'; END IF;

  IF p_full IS NOT JSON OBJECT WITH UNIQUE KEYS THEN RETURN 'conflict'; END IF;
  full_record := p_full::jsonb;
  publication := jsonb_build_object('version', 'live-full/v1', 'eventId', p_event_id,
    'sourceDigest', p_source_digest, 'entryId', full_record ->> 'entryId', 'digest', p_digest);
  IF jsonb_typeof(full_record) IS DISTINCT FROM 'object'
      OR NOT (full_record ?& full_fields) OR full_record - full_fields <> '{}'::jsonb
      OR full_record ->> 'version' IS DISTINCT FROM 'live-full/v1'
      OR full_record ->> 'tenantId' IS DISTINCT FROM p_user_id::text
      OR full_record ->> 'workflowId' IS DISTINCT FROM p_workflow_id::text
      OR full_record ->> 'activationId' IS DISTINCT FROM p_activation_id::text
      OR full_record ->> 'workflowVersionId' IS DISTINCT FROM p_version_id::text
      OR full_record ->> 'runId' IS DISTINCT FROM p_run_id::text
      OR full_record ->> 'eventId' IS DISTINCT FROM p_event_id
      OR full_record ->> 'sourceDigest' IS DISTINCT FROM p_source_digest
      OR coalesce(full_record ->> 'entryId', '') !~ '^(0|[1-9][0-9]{0,19})-(0|[1-9][0-9]{0,19})$'
      OR full_record ->> 'entryId' = '0-0'
      OR split_part(full_record ->> 'entryId', '-', 1)::numeric > 18446744073709551615
      OR split_part(full_record ->> 'entryId', '-', 2)::numeric > 18446744073709551615
      OR coalesce(full_record ->> 'status', '') NOT IN ('success', 'failed')
      OR jsonb_typeof(full_record -> 'result') IS DISTINCT FROM 'object'
      OR full_record #> '{result,success}' IS DISTINCT FROM to_jsonb(full_record ->> 'status' = 'success')
      OR coalesce(jsonb_typeof(full_record -> 'errorMessage'), '') NOT IN ('null', 'string')
      OR jsonb_typeof(full_record -> 'variableRevision') IS DISTINCT FROM 'string'
      OR coalesce(full_record ->> 'variableRevision', '') !~ '^(0|[1-9][0-9]{0,31})$'
      OR coalesce(full_record ->> 'startedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
      OR coalesce(full_record ->> 'completedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
      OR full_record -> 'nodes' IS DISTINCT FROM graph.nodes
      OR full_record -> 'edges' IS DISTINCT FROM graph.edges
      OR full_record -> 'nodeClusters' IS DISTINCT FROM graph.node_clusters
      THEN RETURN 'conflict'; END IF;
  started := (full_record ->> 'startedAt')::timestamptz;
  completed := (full_record ->> 'completedAt')::timestamptz;
  IF completed < started
      OR to_char(started AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') <> full_record ->> 'startedAt'
      OR to_char(completed AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') <> full_record ->> 'completedAt'
      THEN RETURN 'conflict'; END IF;

  IF NOT p_verify_only THEN
    INSERT INTO public.workflow_runs (
      id, initiated_by, workflow_id, execution_id, workflow_version_id, source_workflow_revision,
      status, started_at, completed_at, result, error_message, variable_revision,
      nodes, edges, node_clusters, node_count, edge_count, protected_live_publication
    ) VALUES (
      p_run_id, p_user_id, p_workflow_id, p_activation_id, p_version_id, graph.source_workflow_revision,
      full_record ->> 'status', started, completed, full_record -> 'result',
      full_record ->> 'errorMessage', full_record ->> 'variableRevision',
      CASE WHEN p_reference THEN NULL ELSE graph.nodes END,
      CASE WHEN p_reference THEN NULL ELSE graph.edges END,
      CASE WHEN p_reference THEN '[]'::jsonb ELSE graph.node_clusters END,
      graph.node_count, graph.edge_count, publication
    ) ON CONFLICT DO NOTHING;
  END IF;
  SELECT * INTO existing FROM public.workflow_runs WHERE id = p_run_id
    AND initiated_by = p_user_id AND workflow_id = p_workflow_id AND execution_id = p_activation_id
    AND workflow_version_id = p_version_id;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM public.workflow_runs WHERE id = p_run_id OR (
      execution_id = p_activation_id AND protected_live_publication IS NOT NULL AND (
        protected_live_publication ->> 'eventId' = p_event_id
        OR protected_live_publication ->> 'entryId' = publication ->> 'entryId'
      )
    )) THEN RETURN 'conflict'; END IF;
    RETURN 'absent';
  END IF;
  -- Verify the existing row's actual graph shape, not today's writer preference.
  IF existing.nodes IS NULL AND existing.edges IS NULL THEN
    IF NOT public.live_graph_references_ready() THEN RETURN 'ineligible'; END IF;
    IF existing.node_clusters IS DISTINCT FROM '[]'::jsonb THEN RETURN 'conflict'; END IF;
  ELSIF (existing.nodes::jsonb, existing.edges::jsonb, existing.node_clusters::jsonb)
      IS DISTINCT FROM (graph.nodes, graph.edges, graph.node_clusters) THEN RETURN 'conflict';
  END IF;
  IF existing.protected_live_publication IS DISTINCT FROM publication
      OR existing.status IS DISTINCT FROM full_record ->> 'status'
      OR existing.started_at IS DISTINCT FROM started OR existing.completed_at IS DISTINCT FROM completed
      OR existing.result::jsonb IS DISTINCT FROM full_record -> 'result'
      OR existing.error_message IS DISTINCT FROM full_record ->> 'errorMessage'
      OR existing.variable_revision IS DISTINCT FROM full_record ->> 'variableRevision'
      OR existing.node_count IS DISTINCT FROM graph.node_count OR existing.edge_count IS DISTINCT FROM graph.edge_count
      OR existing.source_workflow_revision IS DISTINCT FROM graph.source_workflow_revision THEN RETURN 'conflict'; END IF;
  RETURN 'verified';
EXCEPTION WHEN data_exception THEN
  RETURN 'conflict';
END $$;


CREATE OR REPLACE FUNCTION public.publish_protected_live_history(p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_version_id uuid, p_source_digest text,
  p_run_id uuid, p_event_id text, p_digest text, p_full text, p_verify_only boolean)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.publish_protected_live_history_projection(p_user_id,p_workflow_id,p_activation_id,p_version_id,p_source_digest,p_run_id,p_event_id,p_digest,p_full,p_verify_only, false);
$$;
CREATE FUNCTION public.publish_protected_live_history_reference(p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_version_id uuid, p_source_digest text,
  p_run_id uuid, p_event_id text, p_digest text, p_full text, p_verify_only boolean)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.publish_protected_live_history_projection(p_user_id,p_workflow_id,p_activation_id,p_version_id,p_source_digest,p_run_id,p_event_id,p_digest,p_full,p_verify_only, true);
$$;

-- The private implementation runs as the original wrapper owner, preserving
-- guard_protected_live_run's exact owner check. Do not expose it as an RPC.
DO $$ BEGIN
  IF (SELECT proowner FROM pg_proc WHERE oid = 'public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean)'::regprocedure)
      IS DISTINCT FROM (SELECT proowner FROM pg_proc WHERE oid = 'public.publish_protected_live_history_reference(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean)'::regprocedure)
  THEN RAISE EXCEPTION 'Protected publication wrappers must have the same owner'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.publish_protected_live_history_projection(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean,boolean)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.publish_protected_live_history_reference(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.publish_protected_live_history_reference(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
