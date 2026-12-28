BEGIN;

ALTER TABLE public.live_strategies ADD COLUMN stream_history_drained boolean NOT NULL DEFAULT false;

-- The report remains the pin for reporting streams. Other streams use the
-- same workflow pin that queued, unlinked activations already use.
CREATE FUNCTION public.claim_stream_history_activation(
  p_user_id uuid, p_workflow_id uuid, p_execution_id uuid, p_revision bigint,
  p_reporting boolean, p_verify_only boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE w public.workflows; pin uuid;
BEGIN
  IF p_execution_id IS NULL OR p_revision IS NULL OR p_reporting IS NULL OR p_verify_only IS NULL
    OR NOT public.stream_history_lifecycle_ready() THEN
    RAISE EXCEPTION 'Streaming graph history capability unavailable' USING ERRCODE = '40001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:' || p_execution_id::text, 0));
  SELECT * INTO STRICT w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF p_verify_only THEN
    IF w.active_execution_id IS DISTINCT FROM p_execution_id THEN RETURN false; END IF;
    RETURN CASE WHEN p_reporting THEN w.is_active AND w.active_workflow_version_id IS NULL AND EXISTS (
      SELECT 1 FROM public.live_strategies a JOIN public.workflow_versions v ON v.id = a.workflow_version_id
      WHERE a.id = p_execution_id AND a.execution_id = a.id AND a.user_id = w.user_id AND a.workflow_id = w.id
        AND a.mode = 'live' AND a.status = 'pending' AND a.protected_live_source IS NULL AND NOT a.stream_history_drained
        AND a.source_workflow_revision = p_revision AND v.workflow_id = w.id)
    ELSE NOT w.is_active AND EXISTS (SELECT 1 FROM public.workflow_versions v
      WHERE v.id = w.active_workflow_version_id AND v.workflow_id = w.id AND v.source_workflow_revision = p_revision)
    END;
  END IF;
  IF w.is_active OR w.active_workflow_version_id IS NOT NULL OR w.revision IS DISTINCT FROM p_revision
    OR NOT (w.nodes @> '[{"node_type":"trigger","executionMode":"streaming"}]'::jsonb)
    OR EXISTS (SELECT 1 FROM public.live_strategies WHERE id = p_execution_id)
    OR EXISTS (SELECT 1 FROM public.workflow_runs r WHERE r.workflow_id = w.id
      AND (r.execution_id = p_execution_id OR r.scope_snapshot ->> 'streamHistoryActivationId' = p_execution_id::text)) THEN
    RAISE EXCEPTION 'Streaming activation claim conflict' USING ERRCODE = '40001';
  END IF;
  IF p_reporting THEN
    PERFORM public.claim_reference_live_activation(w.user_id, w.id, p_execution_id, w.revision);
  ELSE
    pin := public.capture_workflow_version(w.user_id, w.id, w.revision, w.name, w.nodes, w.edges, w.node_clusters);
    UPDATE public.workflows SET active_execution_id = p_execution_id, active_workflow_version_id = pin,
      schedule_cron = NULL, updated_at = now() WHERE id = w.id;
  END IF;
  RETURN true;
END $$;

-- The backend calls this only after the exact Redis admission gate is closed,
-- the producer and runner have stopped, and all admitted writes have receipts.
CREATE FUNCTION public.finish_stream_history_stop(p_user_id uuid, p_workflow_id uuid, p_execution_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE w public.workflows;
BEGIN
  IF p_execution_id IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:' || p_execution_id::text, 0));
  SELECT * INTO w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id
    AND active_execution_id = p_execution_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF w.active_workflow_version_id IS NULL THEN
    UPDATE public.live_strategies a SET stream_history_drained = true,
      status = CASE WHEN a.status IN ('failed','completed','cancelled') THEN a.status ELSE 'cancelled' END,
      completed_at = coalesce(a.completed_at, now()), updated_at = now()
    FROM public.workflow_versions v
    WHERE a.id = p_execution_id AND a.execution_id = a.id AND a.workflow_id = w.id AND a.user_id = w.user_id
      AND a.mode = 'live' AND a.protected_live_source IS NULL AND v.id = a.workflow_version_id
      AND v.workflow_id = w.id AND v.nodes @> '[{"node_type":"trigger","executionMode":"streaming"}]'::jsonb;
    IF NOT FOUND THEN RETURN NULL; END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM public.workflow_versions v WHERE v.id = w.active_workflow_version_id
    AND v.workflow_id = w.id AND v.nodes @> '[{"node_type":"trigger","executionMode":"streaming"}]'::jsonb) THEN
    RETURN NULL;
  END IF;
  UPDATE public.workflows SET is_active = false, active_execution_id = NULL,
    active_workflow_version_id = NULL, schedule_cron = NULL, updated_at = now()
  WHERE id = w.id RETURNING * INTO w;
  RETURN to_jsonb(w);
END $$;

CREATE OR REPLACE FUNCTION public.has_retained_live_stream_graph(a public.live_strategies) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(a.mode = 'live' AND a.id = a.execution_id
    AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL AND NOT a.stream_history_drained
    AND a.workflow_version_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.workflow_versions v WHERE v.id = a.workflow_version_id
        AND v.workflow_id = a.workflow_id
        AND v.nodes @> '[{"node_type":"trigger","executionMode":"streaming"}]'::jsonb
    ), false);
$$;

CREATE OR REPLACE FUNCTION public.guard_live_graph_activation() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF public.has_retained_live_stream_graph(OLD) THEN
      RAISE EXCEPTION 'Live graph activation has retained or pending references' USING ERRCODE = '40001';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.stream_history_drained AND (TG_OP = 'INSERT'
      OR (NOT OLD.stream_history_drained AND current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc
        WHERE oid = to_regprocedure('public.finish_stream_history_stop(uuid,uuid,uuid)')))))
    OR (TG_OP = 'UPDATE' AND OLD.stream_history_drained AND NOT NEW.stream_history_drained)
  THEN RAISE EXCEPTION 'Streaming history retirement requires scoped authority' USING ERRCODE = '40001'; END IF;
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
CREATE OR REPLACE FUNCTION public.guard_live_graph_run() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE activation public.live_strategies; reference boolean;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.scope_snapshot ->> 'streamHistoryActivationId' IS NOT NULL THEN
    IF TG_OP = 'DELETE' AND (
      (OLD.execution_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.live_strategies a
        WHERE a.id = OLD.execution_id AND NOT a.stream_history_drained))
      OR (OLD.execution_id IS NULL AND EXISTS (SELECT 1 FROM public.workflows w
        WHERE w.id = OLD.workflow_id AND w.active_execution_id::text = OLD.scope_snapshot ->> 'streamHistoryActivationId'))
    ) THEN RAISE EXCEPTION 'Streaming history is still draining' USING ERRCODE = '40001'; END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'Streaming history is immutable' USING ERRCODE = '40001';
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.scope_snapshot ->> 'streamHistoryActivationId' IS NOT NULL THEN
    IF TG_OP <> 'INSERT' OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc
        WHERE oid = to_regprocedure('public.publish_reference_live_runs(jsonb)')))
      OR NEW.protected_live_publication IS NOT NULL
    THEN RAISE EXCEPTION 'Streaming history requires scoped publication' USING ERRCODE = '40001'; END IF;
    RETURN NEW;
  END IF;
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
  ELSIF activation.stream_history_drained THEN
    RAISE EXCEPTION 'Streaming history admission is closed' USING ERRCODE = '40001';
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
CREATE OR REPLACE FUNCTION public.publish_reference_live_runs(p_rows jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE item jsonb; candidate public.workflow_runs; existing public.workflow_runs;
  activation public.live_strategies; activation_id uuid; managed boolean; provenance jsonb;
  pinned_version uuid;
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
      IF jsonb_typeof(item) = 'object' AND item ?& fields AND item - fields - 'history_activation_id' = '{}'::jsonb THEN
        managed := item ? 'history_activation_id';
        candidate := jsonb_populate_record(NULL::public.workflow_runs, item);
        activation_id := CASE WHEN managed THEN (item ->> 'history_activation_id')::uuid ELSE candidate.execution_id END;
        provenance := CASE WHEN managed THEN jsonb_build_object('streamHistoryActivationId', activation_id) ELSE '{}'::jsonb END;
        IF candidate.id IS NOT NULL AND candidate.initiated_by IS NOT NULL AND candidate.workflow_id IS NOT NULL
          AND activation_id IS NOT NULL AND candidate.workflow_version_id IS NOT NULL
          AND (candidate.execution_id = activation_id OR (managed AND candidate.execution_id IS NULL))
          AND candidate.source_workflow_revision >= 0
          AND candidate.status IN ('success','failed','cancelled')
          AND candidate.started_at IS NOT NULL AND candidate.completed_at >= candidate.started_at
          AND candidate.node_count >= 0 AND candidate.edge_count >= 0
          AND candidate.variable_revision ~ '^(0|[1-9][0-9]*)$'
          AND (candidate.result IS NULL OR jsonb_typeof(candidate.result::jsonb) = 'object')
          AND (candidate.status <> 'success' OR candidate.result IS NOT NULL) THEN
          PERFORM pg_advisory_xact_lock_shared(hashtextextended('protected-live-history:' || activation_id::text, 0));
          pinned_version := NULL;
          IF candidate.execution_id IS NOT NULL THEN
            SELECT * INTO activation FROM public.live_strategies
              WHERE id = activation_id AND execution_id = activation_id
                AND user_id = candidate.initiated_by AND workflow_id = candidate.workflow_id AND mode = 'live'
                AND protected_live_source IS NULL AND metrics_context ->> 'executionMode' IS DISTINCT FROM 'protected'
                AND history_cleared_at IS NULL AND NOT stream_history_drained
                AND workflow_version_id = candidate.workflow_version_id
                AND source_workflow_revision = candidate.source_workflow_revision FOR SHARE;
            pinned_version := activation.workflow_version_id;
          ELSE
            SELECT w.active_workflow_version_id INTO pinned_version FROM public.workflows w
              WHERE w.id = candidate.workflow_id AND w.user_id = candidate.initiated_by
                AND w.active_execution_id = activation_id AND w.active_workflow_version_id = candidate.workflow_version_id
              FOR SHARE;
          END IF;
          IF pinned_version IS NULL THEN disposition := 'ineligible';
          ELSE
            PERFORM 1 FROM public.workflow_versions v JOIN public.workflows w ON w.id = v.workflow_id
              WHERE v.id = pinned_version AND w.id = candidate.workflow_id AND w.user_id = candidate.initiated_by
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
                variable_revision, node_count, edge_count, nodes, edges, node_clusters, scope_snapshot)
              VALUES (candidate.id, candidate.workflow_id, candidate.initiated_by, candidate.execution_id,
                candidate.workflow_version_id, candidate.source_workflow_revision,
                candidate.status, candidate.started_at, candidate.completed_at, candidate.result, candidate.error_message,
                candidate.variable_revision, candidate.node_count, candidate.edge_count, NULL, NULL, '[]'::jsonb, provenance)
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
                AND existing.protected_live_publication IS NULL AND existing.scope_snapshot = provenance THEN
                disposition := 'verified';
                IF NOT (pinned_version = ANY(verified_stream_versions)) THEN
                  verified_stream_versions := array_append(verified_stream_versions, pinned_version);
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
        SELECT 1 FROM public.workflows w WHERE w.id = r.workflow_id
          AND w.active_execution_id::text = r.scope_snapshot ->> 'streamHistoryActivationId'
      )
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

CREATE FUNCTION public.stream_history_lifecycle_ready() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT public.queued_live_graph_references_ready()
    AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.live_strategies'::regclass
      AND attname = 'stream_history_drained' AND atttypid = 'boolean'::regtype AND NOT attisdropped)
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES ('public.claim_stream_history_activation(uuid,uuid,uuid,bigint,boolean,boolean)'),
        ('public.finish_stream_history_stop(uuid,uuid,uuid)'), ('public.stream_history_lifecycle_ready()')) r(signature)
      LEFT JOIN pg_proc p ON p.oid = to_regprocedure(r.signature)
      WHERE p.oid IS NULL OR NOT has_function_privilege('service_role', p.oid, 'EXECUTE')
        OR has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
    );
$$;

REVOKE ALL ON FUNCTION public.claim_stream_history_activation(uuid,uuid,uuid,bigint,boolean,boolean),
  public.finish_stream_history_stop(uuid,uuid,uuid), public.stream_history_lifecycle_ready() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_stream_history_activation(uuid,uuid,uuid,bigint,boolean,boolean),
  public.finish_stream_history_stop(uuid,uuid,uuid), public.stream_history_lifecycle_ready() TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
