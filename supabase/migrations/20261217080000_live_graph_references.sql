BEGIN;

-- No storage-mode columns: derive ordinary streaming scope from the existing
-- activation pin and its immutable graph. Existing inline rows remain readable.
-- Keep this predicate aligned with triggerClassifier.ts for valid saved graphs.
CREATE FUNCTION public.has_retained_live_stream_graph(a public.live_strategies) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(a.mode = 'live' AND a.id = a.execution_id
    AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL
    AND a.workflow_version_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.workflow_versions v WHERE v.id = a.workflow_version_id
        AND v.workflow_id = a.workflow_id
        AND v.nodes @> '[{"node_type":"trigger","executionMode":"streaming"}]'::jsonb
    ), false);
$$;

-- A reference row is identified by the existing execution/version binding and
-- omitted inline arrays, not by a second persisted copy of that information.
-- Partial omission is treated as a candidate and rejected by the writer guard.
CREATE FUNCTION public.is_live_graph_reference(r public.workflow_runs) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT r.execution_id IS NOT NULL AND r.workflow_version_id IS NOT NULL
    AND (r.nodes IS NULL OR r.edges IS NULL)
    AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
    AND r.scope_snapshot ->> 'executionMode' IS DISTINCT FROM 'backtest';
$$;

CREATE FUNCTION public.guard_live_graph_activation() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF public.has_retained_live_stream_graph(OLD) THEN
      RAISE EXCEPTION 'Live graph activation has retained or pending references' USING ERRCODE = '40001';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND
    (NEW.id, NEW.mode, NEW.user_id, NEW.workflow_id, NEW.execution_id, NEW.workflow_version_id,
     NEW.source_workflow_revision, NEW.history_cleared_at, NEW.protected_live_source)
    IS DISTINCT FROM
    (OLD.id, OLD.mode, OLD.user_id, OLD.workflow_id, OLD.execution_id, OLD.workflow_version_id,
     OLD.source_workflow_revision, OLD.history_cleared_at, OLD.protected_live_source)
    AND public.has_retained_live_stream_graph(OLD)
  THEN RAISE EXCEPTION 'Live graph activation pin is immutable; clear requires verified disposition' USING ERRCODE = '40001'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_live_graph_activation BEFORE INSERT OR UPDATE OR DELETE ON public.live_strategies
FOR EACH ROW EXECUTE FUNCTION public.guard_live_graph_activation();

CREATE FUNCTION public.guard_live_graph_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' OR
    (NEW.id, NEW.workflow_id, NEW.source_workflow_revision, NEW.nodes, NEW.edges, NEW.node_clusters, NEW.node_count, NEW.edge_count)
    IS DISTINCT FROM (OLD.id, OLD.workflow_id, OLD.source_workflow_revision, OLD.nodes, OLD.edges, OLD.node_clusters, OLD.node_count, OLD.edge_count)
  THEN
    IF EXISTS (SELECT 1 FROM public.live_strategies a WHERE a.workflow_version_id = OLD.id AND public.has_retained_live_stream_graph(a))
    THEN RAISE EXCEPTION 'Referenced live workflow version is immutable' USING ERRCODE = '40001'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_live_graph_version BEFORE UPDATE OR DELETE ON public.workflow_versions
FOR EACH ROW EXECUTE FUNCTION public.guard_live_graph_version();

CREATE FUNCTION public.guard_live_graph_workflow() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    IF EXISTS (SELECT 1 FROM public.live_strategies a WHERE a.workflow_id = OLD.id AND public.has_retained_live_stream_graph(a))
    THEN RAISE EXCEPTION 'Live graph history requires retained workflow ownership' USING ERRCODE = '40001'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_live_graph_workflow BEFORE UPDATE OF user_id OR DELETE ON public.workflows
FOR EACH ROW EXECUTE FUNCTION public.guard_live_graph_workflow();

CREATE FUNCTION public.guard_live_graph_run() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE activation public.live_strategies; reference boolean;
BEGIN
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
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_live_graph_run BEFORE INSERT OR UPDATE OR DELETE ON public.workflow_runs
FOR EACH ROW EXECUTE FUNCTION public.guard_live_graph_run();

-- Only the original activation transaction captures the version; no new graph
-- store, mutable post-start mode update, or per-event graph query is introduced.
CREATE FUNCTION public.claim_reference_live_activation(
  p_user_id uuid, p_workflow_id uuid, p_execution_id uuid, p_expected_revision bigint
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE pinned uuid;
BEGIN
  IF p_user_id IS NULL OR p_workflow_id IS NULL OR p_execution_id IS NULL
     OR p_expected_revision IS NULL OR p_expected_revision < 0 OR p_expected_revision > 9007199254740991
     OR NOT public.live_graph_references_ready() THEN
    RAISE EXCEPTION 'Live graph reference capability unavailable' USING ERRCODE = '40001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:' || p_execution_id::text, 0));
  IF EXISTS (SELECT 1 FROM public.workflow_runs WHERE execution_id = p_execution_id) THEN
    RAISE EXCEPTION 'Live activation already has history' USING ERRCODE = '40001';
  END IF;
  IF public.claim_reporting_activation_internal(p_user_id, p_workflow_id, p_execution_id,
      p_expected_revision, NULL, NULL, false) IS DISTINCT FROM 'claimed' THEN
    RAISE EXCEPTION 'Live graph activation claim conflict' USING ERRCODE = '40001';
  END IF;
  SELECT v.id INTO pinned FROM public.live_strategies a
    JOIN public.workflow_versions v ON v.id = a.workflow_version_id
    JOIN public.workflows w ON w.id = a.workflow_id AND w.id = v.workflow_id
    WHERE a.id = p_execution_id AND a.user_id = p_user_id AND w.user_id = p_user_id
      AND w.id = p_workflow_id AND a.source_workflow_revision = p_expected_revision
      AND v.source_workflow_revision = p_expected_revision
      AND a.execution_id = p_execution_id AND a.mode = 'live'
      AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL
      AND v.nodes @> '[{"node_type":"trigger","executionMode":"streaming"}]'::jsonb
      AND (v.nodes, v.edges, v.node_clusters) IS NOT DISTINCT FROM (w.nodes, w.edges, w.node_clusters)
      AND v.node_count = jsonb_array_length(v.nodes) AND v.edge_count = jsonb_array_length(v.edges)
    FOR SHARE OF v;
  IF NOT FOUND THEN RAISE EXCEPTION 'Live graph version unavailable' USING ERRCODE = '40001'; END IF;
  -- The original claim already stores the immutable version and revision.
END $$;

-- Stable insert-or-verify; each result applies only to the exact submitted run.
-- No per-event database call in the execution path.
CREATE FUNCTION public.publish_reference_live_runs(p_rows jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE item jsonb; candidate public.workflow_runs; existing public.workflow_runs;
  activation public.live_strategies;
  replies jsonb := '[]'::jsonb; disposition text;
  verified_stream_versions uuid[] := '{}'::uuid[];
  fields constant text[] := ARRAY['id','workflow_id','initiated_by','execution_id','workflow_version_id',
    'source_workflow_revision','status','started_at','completed_at','result',
    'error_message','variable_revision','node_count','edge_count'];
BEGIN
  IF NOT public.live_graph_references_ready() OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Invalid reference history batch' USING ERRCODE = '22023';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    disposition := 'conflict';
    BEGIN
      IF jsonb_typeof(item) = 'object' AND item ?& fields AND item - fields = '{}'::jsonb THEN
        candidate := jsonb_populate_record(NULL::public.workflow_runs, item);
        IF candidate.id IS NOT NULL AND candidate.initiated_by IS NOT NULL AND candidate.workflow_id IS NOT NULL
          AND candidate.execution_id IS NOT NULL AND candidate.workflow_version_id IS NOT NULL
          AND candidate.source_workflow_revision >= 0
          AND candidate.status IN ('success','failed','cancelled')
          AND candidate.started_at IS NOT NULL AND candidate.completed_at >= candidate.started_at
          AND candidate.node_count >= 0 AND candidate.edge_count >= 0
          AND candidate.variable_revision ~ '^(0|[1-9][0-9]*)$'
          AND (candidate.result IS NULL OR jsonb_typeof(candidate.result::jsonb) = 'object')
          AND (candidate.status <> 'success' OR candidate.result IS NOT NULL) THEN
          PERFORM pg_advisory_xact_lock_shared(hashtextextended('protected-live-history:' || candidate.execution_id::text, 0));
          SELECT * INTO activation FROM public.live_strategies
            WHERE id = candidate.execution_id AND execution_id = candidate.execution_id
              AND user_id = candidate.initiated_by AND workflow_id = candidate.workflow_id
              AND mode = 'live'
              AND protected_live_source IS NULL AND history_cleared_at IS NULL
              AND workflow_version_id = candidate.workflow_version_id
              AND source_workflow_revision = candidate.source_workflow_revision FOR SHARE;
          IF NOT FOUND THEN disposition := 'ineligible';
          ELSE
            PERFORM 1 FROM public.workflow_versions v JOIN public.workflows w ON w.id = v.workflow_id
              WHERE v.id = activation.workflow_version_id AND w.id = activation.workflow_id AND w.user_id = activation.user_id
                AND v.source_workflow_revision = candidate.source_workflow_revision
                AND v.node_count = candidate.node_count AND v.edge_count = candidate.edge_count
                -- A successfully verified version is immutable and locked for
                -- this transaction. Do not inspect its graph again for each event.
                AND CASE WHEN v.id = ANY(verified_stream_versions) THEN true
                  ELSE v.nodes @> '[{"node_type":"trigger","executionMode":"streaming"}]'::jsonb END
                FOR SHARE OF v;
            IF NOT FOUND THEN disposition := 'ineligible';
            ELSE
              INSERT INTO public.workflow_runs (id, workflow_id, initiated_by, execution_id, workflow_version_id,
                source_workflow_revision, status, started_at, completed_at, result, error_message,
                variable_revision, node_count, edge_count, nodes, edges, node_clusters)
              VALUES (candidate.id, candidate.workflow_id, candidate.initiated_by, candidate.execution_id,
                candidate.workflow_version_id, candidate.source_workflow_revision,
                candidate.status, candidate.started_at, candidate.completed_at, candidate.result, candidate.error_message,
                candidate.variable_revision, candidate.node_count, candidate.edge_count, NULL, NULL, '[]'::jsonb)
              ON CONFLICT DO NOTHING;
              SELECT * INTO existing FROM public.workflow_runs WHERE id = candidate.id;
              IF FOUND AND (existing.workflow_id, existing.initiated_by, existing.execution_id,
                existing.workflow_version_id, existing.source_workflow_revision,
                existing.status, existing.started_at, existing.completed_at, existing.result::jsonb, existing.error_message,
                existing.variable_revision, existing.node_count, existing.edge_count)
                IS NOT DISTINCT FROM (candidate.workflow_id, candidate.initiated_by, candidate.execution_id,
                candidate.workflow_version_id, candidate.source_workflow_revision,
                candidate.status, candidate.started_at, candidate.completed_at, candidate.result::jsonb, candidate.error_message,
                candidate.variable_revision, candidate.node_count, candidate.edge_count)
                AND existing.nodes IS NULL AND existing.edges IS NULL AND existing.node_clusters = '[]'::jsonb
                AND existing.protected_live_publication IS NULL THEN
                disposition := 'verified';
                IF NOT (activation.workflow_version_id = ANY(verified_stream_versions)) THEN
                  verified_stream_versions := array_append(verified_stream_versions, activation.workflow_version_id);
                END IF;
              END IF;
            END IF;
          END IF;
        END IF;
      END IF;
    EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
      disposition := 'conflict';
    END;
    replies := replies || jsonb_build_array(jsonb_build_object('id', item ->> 'id', 'status', disposition));
  END LOOP;
  RETURN replies;
END $$;

-- Reference clear is deliberately refused until the ordinary path can prove
-- producer/runner exclusion and disposition of all known pending history.
-- The trigger also prevents old direct clear/delete paths from bypassing it.
CREATE FUNCTION public.live_graph_references_ready() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('public.live_strategies'::regclass, 'guard_live_graph_activation'),
      ('public.workflow_runs'::regclass, 'guard_live_graph_run'),
      ('public.workflow_versions'::regclass, 'guard_live_graph_version'),
      ('public.workflows'::regclass, 'guard_live_graph_workflow')
    ) r(relation, trigger_name)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = r.relation
      AND t.tgname = r.trigger_name AND t.tgenabled = 'O'
      AND t.tgfoid = to_regprocedure('public.' || r.trigger_name || '()'))
  ) AND to_regprocedure('public.has_retained_live_stream_graph(public.live_strategies)') IS NOT NULL
    AND to_regprocedure('public.is_live_graph_reference(public.workflow_runs)') IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM (VALUES ('public.workflow_runs'::regclass), ('public.live_strategies'::regclass)) r(relation)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_attribute a ON a.attrelid = r.relation AND a.attname = 'workflow_version_id'
      WHERE c.conrelid = r.relation AND c.contype = 'f' AND c.convalidated
        AND c.confrelid = 'public.workflow_versions'::regclass AND c.conkey = ARRAY[a.attnum])
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES ('public.workflow_runs'::regclass), ('public.live_strategies'::regclass), ('public.workflow_versions'::regclass)) r(relation)
    WHERE has_table_privilege('service_role', r.relation, 'TRUNCATE')
      OR has_table_privilege('anon', r.relation, 'TRUNCATE') OR has_table_privilege('authenticated', r.relation, 'TRUNCATE')
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES ('public.claim_reference_live_activation(uuid,uuid,uuid,bigint)'),
      ('public.publish_reference_live_runs(jsonb)'), ('public.live_graph_references_ready()')) r(signature)
    LEFT JOIN pg_catalog.pg_proc p ON p.oid = to_regprocedure(r.signature)
    WHERE p.oid IS NULL OR NOT has_function_privilege('service_role', p.oid, 'EXECUTE')
      OR has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
  );
$$;

REVOKE ALL ON FUNCTION public.has_retained_live_stream_graph(public.live_strategies),
  public.is_live_graph_reference(public.workflow_runs) FROM PUBLIC, anon, authenticated, service_role;
-- Invoker-only predicates are used by existing table triggers. They cannot bypass RLS.
GRANT EXECUTE ON FUNCTION public.has_retained_live_stream_graph(public.live_strategies),
  public.is_live_graph_reference(public.workflow_runs) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_live_graph_activation(), public.guard_live_graph_version(),
  public.guard_live_graph_workflow(), public.guard_live_graph_run() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.claim_reference_live_activation(uuid,uuid,uuid,bigint),
  public.publish_reference_live_runs(jsonb), public.live_graph_references_ready() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_reference_live_activation(uuid,uuid,uuid,bigint),
  public.publish_reference_live_runs(jsonb), public.live_graph_references_ready() TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
