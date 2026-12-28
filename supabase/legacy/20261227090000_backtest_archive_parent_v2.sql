BEGIN;

-- V2 summaries come from pack indexes. Fetch the parent independently of the
-- V1 event index while existing installations continue to drain V1 history.
CREATE FUNCTION public.list_backtest_archive_parent_v2(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_status text DEFAULT NULL, p_ascending boolean DEFAULT false,
  p_date_from timestamptz DEFAULT NULL, p_date_to timestamptz DEFAULT NULL,
  p_after_time timestamptz DEFAULT NULL, p_after_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT CASE WHEN h.discarded_at IS NULL AND h.expired_at IS NULL
      AND (h.expires_at IS NULL OR h.expires_at > statement_timestamp())
      AND r.started_at IS NOT NULL
      AND (nullif(p_status, 'all') IS NULL OR r.status = p_status)
      AND (p_date_from IS NULL OR r.started_at >= p_date_from)
      AND (p_date_to IS NULL OR r.started_at < p_date_to)
      AND (p_after_time IS NULL OR CASE WHEN p_ascending
        THEN (r.started_at, r.id) > (p_after_time, p_after_id)
        ELSE (r.started_at, r.id) < (p_after_time, p_after_id) END)
    THEN jsonb_build_array(jsonb_build_object(
      'id', r.id, 'workflow_id', r.workflow_id, 'initiated_by', r.initiated_by,
      'status', r.status, 'execution_id', r.execution_id, 'started_at', r.started_at,
      'completed_at', r.completed_at, 'error_message', r.error_message,
      'node_count', r.node_count, 'edge_count', r.edge_count, 'parent_run_id', NULL,
      'bar_symbol', NULL, 'bar_time', NULL, 'bar_index', NULL,
      'execution_mode', 'backtest', 'bar_history', true))
    ELSE '[]'::jsonb END
  FROM public.backtest_history_archives h
  JOIN public.workflow_runs r ON (r.id, r.workflow_id, r.initiated_by) = (h.run_id, h.workflow_id, h.user_id)
  JOIN public.workflows w ON w.id = h.workflow_id AND w.user_id = h.user_id
  WHERE h.run_id = p_run_id AND h.workflow_id = p_workflow_id AND h.user_id = p_user_id
    AND h.format_version = 2;
$$;

REVOKE ALL ON FUNCTION public.list_backtest_archive_parent_v2(uuid,uuid,uuid,text,boolean,timestamptz,timestamptz,timestamptz,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_backtest_archive_parent_v2(uuid,uuid,uuid,text,boolean,timestamptz,timestamptz,timestamptz,uuid)
  TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
