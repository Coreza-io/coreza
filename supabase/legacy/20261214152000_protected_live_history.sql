BEGIN;

ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS variable_revision text;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.workflow_runs'::regclass
      AND attname = 'variable_revision' AND NOT attisdropped AND atttypid = 'text'::regtype
      AND NOT attnotnull AND attgenerated = '' AND NOT atthasdef
  ) THEN RAISE EXCEPTION 'workflow_runs.variable_revision must be nullable text without a default'; END IF;
END $$;

ALTER TABLE public.live_strategies ADD COLUMN protected_live_source text
  CONSTRAINT live_strategies_protected_source_valid CHECK (protected_live_source IS NULL OR (
    mode = 'live' AND history_cleared_at IS NULL AND workflow_version_id IS NOT NULL
    AND protected_live_source ~ '^[0-9a-f]{64}$'
    AND metrics_context ->> 'executionMode' IS NOT DISTINCT FROM 'protected'
  ));
ALTER TABLE public.workflow_runs ADD COLUMN protected_live_publication jsonb;
ALTER TABLE public.workflow_runs ADD CONSTRAINT workflow_runs_protected_revision_valid CHECK (
  (variable_revision IS NULL OR variable_revision ~ '^[0-9]+$') AND
  (protected_live_publication IS NULL OR (variable_revision IS NOT NULL AND variable_revision ~ '^(0|[1-9][0-9]{0,31})$'))
);
CREATE UNIQUE INDEX workflow_runs_protected_event_idx
  ON public.workflow_runs (execution_id, (protected_live_publication ->> 'eventId'))
  WHERE protected_live_publication IS NOT NULL;
CREATE UNIQUE INDEX workflow_runs_protected_entry_idx
  ON public.workflow_runs (execution_id, (protected_live_publication ->> 'entryId'))
  WHERE protected_live_publication IS NOT NULL;

-- Both service entry points use the same activation transaction. Only the protected
-- entry point supplies the independently approved version and source marker.
CREATE FUNCTION public.claim_reporting_activation_internal(
  p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_expected_revision bigint,
  p_version_id uuid, p_source_digest text, p_verify_only boolean
) RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  w public.workflows;
  activation public.live_strategies;
  graph public.workflow_versions;
  version_id uuid;
BEGIN
  -- Order: activation advisory key, workflow, version, reporting activation.
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:' || p_activation_id::text, 0));
  SELECT * INTO STRICT w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF p_source_digest IS NOT NULL THEN
    SELECT * INTO graph FROM public.workflow_versions
      WHERE id = p_version_id AND workflow_id = w.id AND source_workflow_revision = p_expected_revision FOR SHARE;
    IF NOT FOUND THEN RETURN 'conflict'; END IF;
    SELECT * INTO activation FROM public.live_strategies WHERE id = p_activation_id FOR SHARE;
    IF FOUND THEN
      IF activation.mode = 'live' AND activation.user_id = p_user_id AND activation.workflow_id = w.id
          AND activation.execution_id = p_activation_id AND activation.workflow_version_id = graph.id
          AND activation.source_workflow_revision = p_expected_revision AND activation.protected_live_source = p_source_digest
          AND activation.history_cleared_at IS NULL AND activation.status = 'pending'
          AND w.is_active AND w.active_execution_id = p_activation_id THEN RETURN 'verified'; END IF;
      RETURN 'conflict';
    END IF;
    IF p_verify_only THEN RETURN 'absent'; END IF;
    IF w.is_active IS DISTINCT FROM false OR w.active_execution_id IS NOT NULL
        OR w.revision IS DISTINCT FROM p_expected_revision
        OR (graph.nodes, graph.edges, graph.node_clusters) IS DISTINCT FROM (w.nodes, w.edges, w.node_clusters)
        OR EXISTS (SELECT 1 FROM public.workflow_runs WHERE execution_id = p_activation_id) THEN RETURN 'conflict'; END IF;
  END IF;

  IF w.is_active THEN RAISE EXCEPTION 'Workflow is already active' USING ERRCODE = '40001'; END IF;
  IF p_expected_revision IS NOT NULL AND w.revision IS DISTINCT FROM p_expected_revision THEN
    RAISE EXCEPTION 'Workflow changed during activation. Retry with the latest revision.' USING ERRCODE = '40001';
  END IF;
  version_id := public.capture_workflow_version(p_user_id, w.id, w.revision, w.name, w.nodes, w.edges, w.node_clusters);
  IF p_source_digest IS NOT NULL AND version_id IS DISTINCT FROM p_version_id THEN RETURN 'conflict'; END IF;
  INSERT INTO public.live_strategies (id, mode, user_id, workflow_id, execution_id, name, status, started_at,
    source_workflow_revision, workflow_version_id, metrics_context, protected_live_source)
  VALUES (p_activation_id, 'live', p_user_id, w.id, p_activation_id, w.name, 'pending', now(), w.revision, version_id,
    '{"source":"live","granularity":"intraday","initial_capital":"unavailable","average_trade_return_unit":"percent","avg_holding_period_unit":"milliseconds"}'::jsonb
      || CASE WHEN p_source_digest IS NULL THEN '{}'::jsonb ELSE '{"executionMode":"protected"}'::jsonb END,
    p_source_digest);
  UPDATE public.workflows SET is_active = true, active_execution_id = p_activation_id, updated_at = now() WHERE id = w.id;
  RETURN 'claimed';
END $$;

CREATE OR REPLACE FUNCTION public.claim_reporting_activation(
  p_user_id uuid, p_workflow_id uuid, p_execution_id uuid, p_expected_revision bigint DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM public.claim_reporting_activation_internal(p_user_id, p_workflow_id, p_execution_id, p_expected_revision, NULL, NULL, false);
END $$;

CREATE FUNCTION public.claim_protected_reporting_activation(
  p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_expected_revision bigint,
  p_version_id uuid, p_source_digest text, p_verify_only boolean
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_user_id IS NULL OR p_workflow_id IS NULL OR p_activation_id IS NULL OR p_version_id IS NULL
      OR p_expected_revision IS NULL OR p_expected_revision < 0 OR p_verify_only IS NULL
      OR p_source_digest IS NULL OR p_source_digest !~ '^[0-9a-f]{64}$' THEN RETURN 'conflict'; END IF;
  IF NOT public.protected_live_history_ready() THEN RETURN 'ineligible'; END IF;
  RETURN public.claim_reporting_activation_internal(p_user_id, p_workflow_id, p_activation_id, p_expected_revision,
    p_version_id, p_source_digest, p_verify_only);
END $$;

-- The SQL representation preserves explicit JSON nulls and all nested result fields.
-- JSONB comparison normalizes object key order. The digest covers the original UTF-8 FULL text.
CREATE FUNCTION public.publish_protected_live_history(
  p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_version_id uuid, p_source_digest text,
  p_run_id uuid, p_event_id text, p_digest text, p_full text, p_verify_only boolean
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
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
  IF NOT public.protected_live_history_ready() THEN RETURN 'ineligible'; END IF;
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
      graph.nodes, graph.edges, graph.node_clusters, graph.node_count, graph.edge_count, publication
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
  IF existing.protected_live_publication IS DISTINCT FROM publication
      OR existing.status IS DISTINCT FROM full_record ->> 'status'
      OR existing.started_at IS DISTINCT FROM started OR existing.completed_at IS DISTINCT FROM completed
      OR existing.result::jsonb IS DISTINCT FROM full_record -> 'result'
      OR existing.error_message IS DISTINCT FROM full_record ->> 'errorMessage'
      OR existing.variable_revision IS DISTINCT FROM full_record ->> 'variableRevision'
      OR existing.nodes::jsonb IS DISTINCT FROM graph.nodes OR existing.edges::jsonb IS DISTINCT FROM graph.edges
      OR existing.node_clusters::jsonb IS DISTINCT FROM graph.node_clusters
      OR existing.node_count IS DISTINCT FROM graph.node_count OR existing.edge_count IS DISTINCT FROM graph.edge_count
      OR existing.source_workflow_revision IS DISTINCT FROM graph.source_workflow_revision THEN RETURN 'conflict'; END IF;
  RETURN 'verified';
EXCEPTION WHEN data_exception THEN
  RETURN 'conflict';
END $$;

-- Existing history writers cannot attach a legacy row to a marked activation.
-- The lock also serializes a legacy insert with the initial enrollment check.
CREATE FUNCTION public.guard_protected_live_run()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE source_digest text;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.protected_live_publication IS NOT NULL THEN
    RAISE EXCEPTION 'Protected live history is immutable' USING ERRCODE = '40001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND NEW.execution_id IS NOT DISTINCT FROM OLD.execution_id
      AND NEW.protected_live_publication IS NULL THEN RETURN NEW; END IF;
  IF NEW.execution_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('protected-live-history:' || NEW.execution_id::text, 0));
    SELECT protected_live_source INTO source_digest FROM public.live_strategies
      WHERE execution_id = NEW.execution_id;
  END IF;
  IF NEW.protected_live_publication IS NOT NULL OR source_digest IS NOT NULL THEN
    IF TG_OP <> 'INSERT' OR source_digest IS NULL
        OR NEW.protected_live_publication ->> 'sourceDigest' IS DISTINCT FROM source_digest
        OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid =
          'public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean)'::regprocedure))
        THEN RAISE EXCEPTION 'Protected publication authorization required' USING ERRCODE = '40001'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_protected_live_run BEFORE INSERT OR UPDATE OR DELETE ON public.workflow_runs
  FOR EACH ROW EXECUTE FUNCTION public.guard_protected_live_run();

CREATE FUNCTION public.guard_protected_live_activation()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.protected_live_source IS NOT NULL THEN
      RAISE EXCEPTION 'Protected live activation cannot be deleted' USING ERRCODE = '40001';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.protected_live_source IS NOT NULL THEN
    IF (NEW.id, NEW.execution_id, NEW.mode, NEW.workflow_id, NEW.user_id, NEW.workflow_version_id,
        NEW.source_workflow_revision, NEW.history_cleared_at, NEW.protected_live_source)
       IS DISTINCT FROM (OLD.id, OLD.execution_id, OLD.mode, OLD.workflow_id, OLD.user_id, OLD.workflow_version_id,
        OLD.source_workflow_revision, OLD.history_cleared_at, OLD.protected_live_source)
    THEN RAISE EXCEPTION 'Protected live activation identity is immutable' USING ERRCODE = '40001'; END IF;
  ELSIF NEW.protected_live_source IS NOT NULL AND (TG_OP <> 'INSERT'
      OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid =
        'public.claim_protected_reporting_activation(uuid,uuid,uuid,bigint,uuid,text,boolean)'::regprocedure)))
  THEN RAISE EXCEPTION 'Protected history enrollment authorization required' USING ERRCODE = '40001'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_protected_live_activation BEFORE INSERT OR UPDATE OR DELETE ON public.live_strategies
  FOR EACH ROW EXECUTE FUNCTION public.guard_protected_live_activation();

CREATE FUNCTION public.guard_protected_live_version()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (NEW.id, NEW.workflow_id, NEW.source_workflow_revision, NEW.nodes, NEW.edges,
      NEW.node_clusters, NEW.node_count, NEW.edge_count) IS DISTINCT FROM
      (OLD.id, OLD.workflow_id, OLD.source_workflow_revision, OLD.nodes, OLD.edges,
       OLD.node_clusters, OLD.node_count, OLD.edge_count) THEN
    IF EXISTS (SELECT 1 FROM public.live_strategies WHERE workflow_version_id = OLD.id AND protected_live_source IS NOT NULL)
    THEN RAISE EXCEPTION 'Protected live workflow version is immutable' USING ERRCODE = '40001'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_protected_live_version BEFORE UPDATE OR DELETE ON public.workflow_versions
  FOR EACH ROW EXECUTE FUNCTION public.guard_protected_live_version();

CREATE FUNCTION public.guard_protected_live_workflow_owner()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.user_id IS DISTINCT FROM OLD.user_id AND EXISTS (
    SELECT 1 FROM public.live_strategies WHERE workflow_id = OLD.id AND protected_live_source IS NOT NULL
  ) THEN RAISE EXCEPTION 'Protected live workflow owner is immutable' USING ERRCODE = '40001'; END IF;
  IF (NEW.is_active, NEW.active_execution_id) IS DISTINCT FROM (OLD.is_active, OLD.active_execution_id) AND EXISTS (
    SELECT 1 FROM public.live_strategies WHERE workflow_id = OLD.id AND execution_id = OLD.active_execution_id
      AND protected_live_source IS NOT NULL
  ) THEN RAISE EXCEPTION 'Protected live activation requires isolated lifecycle ownership' USING ERRCODE = '40001'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_protected_live_workflow_owner BEFORE UPDATE OF user_id, is_active, active_execution_id ON public.workflows
  FOR EACH ROW EXECUTE FUNCTION public.guard_protected_live_workflow_owner();

CREATE FUNCTION public.protected_live_history_ready() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('public.workflow_runs'::regclass, 'variable_revision', 'text'::regtype),
      ('public.workflow_runs'::regclass, 'protected_live_publication', 'jsonb'::regtype),
      ('public.live_strategies'::regclass, 'protected_live_source', 'text'::regtype)
    ) r(relation, name, data_type)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = r.relation AND a.attname = r.name AND a.atttypid = r.data_type
        AND NOT a.attisdropped AND NOT a.attnotnull AND a.attgenerated = '' AND NOT a.atthasdef)
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('public.live_strategies'::regclass, 'live_strategies_protected_source_valid', 'guard_protected_live_activation'),
      ('public.workflow_runs'::regclass, 'workflow_runs_protected_revision_valid', 'guard_protected_live_run'),
      ('public.workflow_versions'::regclass, NULL, 'guard_protected_live_version'),
      ('public.workflows'::regclass, NULL, 'guard_protected_live_workflow_owner')
    ) r(relation, constraint_name, trigger_name)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = r.relation AND t.tgname = r.trigger_name AND t.tgenabled = 'O'
        AND t.tgfoid = to_regprocedure('public.' || r.trigger_name || '()'))
      OR (r.constraint_name IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = r.relation AND c.conname = r.constraint_name AND c.convalidated))
  ) AND (
    SELECT count(*) = 2 FROM pg_catalog.pg_index WHERE indrelid = 'public.workflow_runs'::regclass
      AND indexrelid IN (to_regclass('public.workflow_runs_protected_event_idx'), to_regclass('public.workflow_runs_protected_entry_idx'))
      AND indisvalid AND indisunique AND pg_get_expr(indpred,indrelid) = '(protected_live_publication IS NOT NULL)'
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES ('public.workflow_runs'::regclass), ('public.live_strategies'::regclass),
      ('public.workflow_versions'::regclass)) r(relation)
    WHERE has_table_privilege('service_role',r.relation,'TRUNCATE')
      OR has_table_privilege('anon',r.relation,'TRUNCATE') OR has_table_privilege('authenticated',r.relation,'TRUNCATE')
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('public.claim_protected_reporting_activation(uuid,uuid,uuid,bigint,uuid,text,boolean)', true),
      ('public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean)', true),
      ('public.protected_live_history_ready()', true),
      ('public.claim_reporting_activation_internal(uuid,uuid,uuid,bigint,uuid,text,boolean)', false)
    ) r(signature, service_access)
    LEFT JOIN pg_catalog.pg_proc p ON p.oid = to_regprocedure(r.signature)
    WHERE p.oid IS NULL OR has_function_privilege('service_role',p.oid,'EXECUTE') IS DISTINCT FROM r.service_access
      OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')
  );
$$;

-- Row triggers do not cover TRUNCATE. The application roles do not own these tables.
REVOKE TRUNCATE ON public.workflow_runs, public.live_strategies, public.workflow_versions FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_protected_live_run(), public.guard_protected_live_activation(),
  public.guard_protected_live_version(), public.guard_protected_live_workflow_owner()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.claim_reporting_activation_internal(uuid,uuid,uuid,bigint,uuid,text,boolean)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.claim_reporting_activation(uuid,uuid,uuid,bigint),
  public.protected_live_history_ready(),
  public.claim_protected_reporting_activation(uuid,uuid,uuid,bigint,uuid,text,boolean),
  public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_reporting_activation(uuid,uuid,uuid,bigint),
  public.protected_live_history_ready(),
  public.claim_protected_reporting_activation(uuid,uuid,uuid,bigint,uuid,text,boolean),
  public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
