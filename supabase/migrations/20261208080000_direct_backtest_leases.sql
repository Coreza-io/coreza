BEGIN;

-- Only direct backtest activations created by the new producer acquire leases.
CREATE TABLE IF NOT EXISTS public.direct_backtest_leases (
  run_id uuid PRIMARY KEY REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  owner_token uuid NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS direct_backtest_leases_expiry_idx
  ON public.direct_backtest_leases (expires_at, run_id);
ALTER TABLE public.direct_backtest_leases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.direct_backtest_leases FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.direct_backtest_leases TO service_role;

-- The transaction setting carries the secret from scoped RPCs. Each guard
-- compares it to the private lease; setting an arbitrary flag grants nothing.
CREATE OR REPLACE FUNCTION public.require_direct_backtest_owner(
  p_run_id uuid, p_require_live boolean
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.direct_backtest_leases
    WHERE run_id = p_run_id
      AND (owner_token::text IS DISTINCT FROM current_setting('coreza.backtest_owner', true)
        OR (p_require_live AND expires_at <= clock_timestamp()))
  ) THEN
    RAISE EXCEPTION 'Direct backtest lease is no longer owned' USING ERRCODE='P0002';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.guard_direct_backtest_owner()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF TG_TABLE_NAME = 'workflows' THEN
    IF OLD.is_active AND (NEW.active_execution_id, NEW.is_active)
      IS DISTINCT FROM (OLD.active_execution_id, OLD.is_active) THEN
      PERFORM public.require_direct_backtest_owner(OLD.active_execution_id, false);
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'cancelling' THEN
    PERFORM public.require_direct_backtest_owner(OLD.id, false);
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_direct_backtest_run_owner ON public.workflow_runs;
CREATE TRIGGER guard_direct_backtest_run_owner BEFORE UPDATE OF status ON public.workflow_runs
  FOR EACH ROW WHEN (OLD.scope_snapshot ->> 'executionMode' = 'backtest'
    AND OLD.scope_snapshot ->> 'backtestParentRunId' IS NULL)
  EXECUTE FUNCTION public.guard_direct_backtest_owner();
DROP TRIGGER IF EXISTS guard_direct_backtest_activation_owner ON public.workflows;
CREATE TRIGGER guard_direct_backtest_activation_owner BEFORE UPDATE OF is_active, active_execution_id ON public.workflows
  FOR EACH ROW WHEN (OLD.active_execution_id IS NOT NULL)
  EXECUTE FUNCTION public.guard_direct_backtest_owner();

CREATE OR REPLACE FUNCTION public.lock_backtest_history_parent(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid
) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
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
  PERFORM public.require_direct_backtest_owner(p_run_id, true);
END $$;

CREATE OR REPLACE FUNCTION public.write_leased_backtest_history_batch(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_owner_token uuid, p_rows jsonb
) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  PERFORM set_config('coreza.backtest_owner', p_owner_token::text, true);
  PERFORM public.write_backtest_history_batch(p_run_id, p_workflow_id, p_user_id, p_rows);
END $$;

CREATE OR REPLACE FUNCTION public.open_direct_backtest(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_owner_token uuid,
  p_revision bigint, p_name text, p_nodes jsonb, p_edges jsonb, p_clusters jsonb, p_bar_history boolean
) RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE workflow public.workflows; started_scope jsonb;
BEGIN
  PERFORM 1 FROM public.users WHERE user_id = p_user_id FOR KEY SHARE;
  SELECT * INTO workflow FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Workflow not found' USING ERRCODE='P0002'; END IF;
  IF workflow.is_active OR workflow.revision IS DISTINCT FROM p_revision THEN
    RAISE EXCEPTION 'Workflow is active or changed during activation' USING ERRCODE='23505';
  END IF;

  INSERT INTO public.workflow_runs (
    id, workflow_id, initiated_by, status, nodes, edges, node_clusters, source_workflow_revision,
    scope_kind, scope_snapshot, node_count, edge_count
  ) VALUES (
    p_run_id, p_workflow_id, p_user_id, 'queued', p_nodes, p_edges, COALESCE(p_clusters, '[]'::jsonb), p_revision,
    'workflow', jsonb_build_object('executionMode','backtest','workflowName',p_name,'barHistory',p_bar_history,'directBacktestLease',true),
    jsonb_array_length(p_nodes), jsonb_array_length(p_edges)
  );
  INSERT INTO public.direct_backtest_leases VALUES (p_run_id, p_owner_token, clock_timestamp() + interval '90 seconds');
  PERFORM set_config('coreza.backtest_owner', p_owner_token::text, true);
  UPDATE public.workflows SET is_active = true, active_execution_id = p_run_id, schedule_cron = NULL, updated_at = now()
    WHERE id = p_workflow_id;
  started_scope := public.start_backtest_history_run(p_user_id, p_workflow_id, p_run_id);
  IF started_scope IS NULL THEN
    RAISE EXCEPTION 'Direct backtest could not start' USING ERRCODE='P0002';
  END IF;
  RETURN started_scope;
END $$;

CREATE OR REPLACE FUNCTION public.renew_direct_backtest(
  p_run_id uuid, p_owner_token uuid
) RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  UPDATE public.direct_backtest_leases SET expires_at = clock_timestamp() + interval '90 seconds'
    WHERE run_id = p_run_id AND owner_token = p_owner_token AND expires_at > clock_timestamp()
      AND EXISTS (SELECT 1 FROM public.workflow_runs WHERE id = p_run_id AND status IN ('queued','running','cancelling'));
  RETURN FOUND;
END $$;

-- Caller locks user, workflow, parent, then lease. Report completion uses the same order.
CREATE OR REPLACE FUNCTION public.finish_direct_backtest(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_owner_token uuid,
  p_status text, p_message text, p_result jsonb
) RETURNS text LANGUAGE plpgsql SET search_path='' AS $$
DECLARE run public.workflow_runs; lease public.direct_backtest_leases; outcome text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('success','failed') THEN RAISE EXCEPTION 'Invalid backtest outcome' USING ERRCODE='22023'; END IF;
  PERFORM 1 FROM public.users WHERE user_id = p_user_id FOR KEY SHARE;
  PERFORM 1 FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO run FROM public.workflow_runs
    WHERE id = p_run_id AND workflow_id = p_workflow_id AND initiated_by = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO lease FROM public.direct_backtest_leases WHERE run_id = p_run_id FOR UPDATE;
  IF NOT FOUND OR lease.owner_token IS DISTINCT FROM p_owner_token THEN RETURN NULL; END IF;
  IF run.status IN ('success','failed','cancelled') THEN RETURN run.status; END IF;
  IF lease.expires_at <= clock_timestamp() OR NOT EXISTS (
    SELECT 1 FROM public.workflows WHERE id = p_workflow_id AND is_active AND active_execution_id = p_run_id
  ) THEN RETURN NULL; END IF;

  PERFORM set_config('coreza.backtest_owner', p_owner_token::text, true);
  outcome := CASE WHEN run.status = 'cancelling' THEN 'cancelled' ELSE p_status END;
  IF outcome = 'cancelled' THEN
    p_message := COALESCE(p_message, 'Run cancelled by user');
    IF p_result IS NOT NULL THEN
      p_result := p_result || jsonb_build_object('success',false,'error',
        COALESCE(p_result -> 'error', jsonb_build_object('code','CANCELLED','message',p_message,'phase','execute')));
    END IF;
  END IF;
  UPDATE public.workflow_runs SET status = outcome, completed_at = now(), error_message = p_message,
    result = COALESCE(p_result, result),
    cancel_acknowledged_at = CASE WHEN outcome = 'cancelled' THEN now() ELSE cancel_acknowledged_at END
    WHERE id = p_run_id;
  IF outcome <> 'success' THEN
    UPDATE public.backtests SET status = outcome, completed_at = now(), error_message = p_message
      WHERE workflow_run_id = p_run_id AND status IN ('pending','running');
  END IF;
  UPDATE public.workflows SET is_active = false, active_execution_id = NULL, schedule_cron = NULL, updated_at = now()
    WHERE id = p_workflow_id AND active_execution_id = p_run_id;
  RETURN outcome;
END $$;

CREATE OR REPLACE FUNCTION public.guard_leased_backtest_report()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE run_status text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status = 'completed' AND OLD.status IS DISTINCT FROM NEW.status THEN
      PERFORM public.require_direct_backtest_owner(OLD.workflow_run_id, true);
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.direct_backtest_leases WHERE run_id = NEW.workflow_run_id) THEN RETURN NEW; END IF;
  PERFORM 1 FROM public.users WHERE user_id = NEW.user_id FOR KEY SHARE;
  PERFORM 1 FROM public.workflows WHERE id = NEW.workflow_id AND user_id = NEW.user_id FOR KEY SHARE;
  SELECT status INTO run_status FROM public.workflow_runs WHERE id = NEW.workflow_run_id
    AND workflow_id = NEW.workflow_id AND initiated_by = NEW.user_id FOR UPDATE;
  IF run_status IS DISTINCT FROM 'running' OR NOT EXISTS (
    SELECT 1 FROM public.direct_backtest_leases WHERE run_id = NEW.workflow_run_id AND expires_at > clock_timestamp()
  ) THEN RAISE EXCEPTION 'Backtest run is no longer accepting reports' USING ERRCODE='P0002'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_leased_backtest_report ON public.backtests;
CREATE TRIGGER guard_leased_backtest_report BEFORE INSERT ON public.backtests
  FOR EACH ROW WHEN (NEW.workflow_run_id IS NOT NULL)
  EXECUTE FUNCTION public.guard_leased_backtest_report();
DROP TRIGGER IF EXISTS guard_leased_backtest_report_completion ON public.backtests;
CREATE TRIGGER guard_leased_backtest_report_completion BEFORE UPDATE OF status ON public.backtests
  FOR EACH ROW WHEN (OLD.workflow_run_id IS NOT NULL)
  EXECUTE FUNCTION public.guard_leased_backtest_report();

CREATE OR REPLACE FUNCTION public.complete_direct_backtest_report(
  p_report_id uuid, p_owner_token uuid, p_completed_at timestamptz
) RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
DECLARE report public.backtests;
BEGIN
  SELECT * INTO report FROM public.backtests WHERE id = p_report_id;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.users WHERE user_id = report.user_id FOR KEY SHARE;
  PERFORM 1 FROM public.workflows WHERE id = report.workflow_id AND user_id = report.user_id FOR KEY SHARE;
  PERFORM 1 FROM public.workflow_runs WHERE id = report.workflow_run_id AND status = 'running' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.direct_backtest_leases WHERE run_id = report.workflow_run_id
    AND owner_token = p_owner_token AND expires_at > clock_timestamp()) THEN RETURN false; END IF;
  PERFORM set_config('coreza.backtest_owner', p_owner_token::text, true);
  UPDATE public.backtests SET status = 'completed', completed_at = p_completed_at
    WHERE id = p_report_id AND status IN ('pending','running');
  IF FOUND THEN RETURN true; END IF;
  RETURN EXISTS (SELECT 1 FROM public.backtests WHERE id = p_report_id AND status = 'completed');
END $$;

CREATE OR REPLACE FUNCTION public.recover_direct_backtests()
RETURNS uuid[] LANGUAGE plpgsql SET search_path='' AS $$
DECLARE candidate record; lease public.direct_backtest_leases; run public.workflow_runs; outcome text;
  recovered uuid[] := '{}'::uuid[];
BEGIN
  FOR candidate IN
    SELECT l.run_id, r.workflow_id, r.initiated_by
    FROM public.direct_backtest_leases l JOIN public.workflow_runs r ON r.id = l.run_id
    JOIN public.workflows w ON w.id = r.workflow_id AND w.user_id = r.initiated_by
    WHERE l.expires_at <= statement_timestamp() AND (
      r.status IN ('queued','running','cancelling') OR (w.is_active AND w.active_execution_id = r.id))
    ORDER BY l.expires_at, l.run_id LIMIT 25
  LOOP
    PERFORM 1 FROM public.users WHERE user_id = candidate.initiated_by FOR KEY SHARE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;
    PERFORM 1 FROM public.workflows WHERE id = candidate.workflow_id AND user_id = candidate.initiated_by FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;
    SELECT * INTO run FROM public.workflow_runs WHERE id = candidate.run_id FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;
    SELECT * INTO lease FROM public.direct_backtest_leases WHERE run_id = run.id FOR UPDATE SKIP LOCKED;
    IF NOT FOUND OR lease.expires_at > clock_timestamp() THEN CONTINUE; END IF;
    IF run.status NOT IN ('queued','running','cancelling') AND NOT EXISTS (
      SELECT 1 FROM public.workflows WHERE id = run.workflow_id AND is_active AND active_execution_id = run.id
    ) THEN CONTINUE; END IF;

    PERFORM set_config('coreza.backtest_owner', lease.owner_token::text, true);
    outcome := CASE WHEN run.status IN ('cancelling','cancelled') THEN 'cancelled' ELSE 'failed' END;
    IF run.status IN ('queued','running','cancelling') THEN
      UPDATE public.workflow_runs SET status = outcome, completed_at = now(),
        cancel_acknowledged_at = CASE WHEN outcome = 'cancelled' THEN now() ELSE cancel_acknowledged_at END,
        error_message = 'Backtest owner lease expired. Outstanding history writes or run outcomes may be unconfirmed.'
        WHERE id = run.id;
    END IF;
    UPDATE public.backtests SET status = outcome, completed_at = now(),
      error_message = 'Backtest owner lease expired. Outstanding history writes or run outcomes may be unconfirmed.'
      WHERE workflow_run_id = run.id AND status IN ('pending','running');
    UPDATE public.workflows SET is_active = false, active_execution_id = NULL, schedule_cron = NULL, updated_at = now()
      WHERE id = run.workflow_id AND active_execution_id = run.id;
    recovered := array_append(recovered, run.id);
  END LOOP;
  RETURN recovered;
END $$;

REVOKE ALL ON FUNCTION public.require_direct_backtest_owner(uuid,boolean), public.guard_direct_backtest_owner(),
  public.write_leased_backtest_history_batch(uuid,uuid,uuid,uuid,jsonb),
  public.open_direct_backtest(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean),
  public.renew_direct_backtest(uuid,uuid), public.finish_direct_backtest(uuid,uuid,uuid,uuid,text,text,jsonb),
  public.guard_leased_backtest_report(), public.complete_direct_backtest_report(uuid,uuid,timestamptz),
  public.recover_direct_backtests() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.require_direct_backtest_owner(uuid,boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.write_leased_backtest_history_batch(uuid,uuid,uuid,uuid,jsonb),
  public.open_direct_backtest(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean),
  public.renew_direct_backtest(uuid,uuid), public.finish_direct_backtest(uuid,uuid,uuid,uuid,text,text,jsonb),
  public.complete_direct_backtest_report(uuid,uuid,timestamptz),
  public.recover_direct_backtests() TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
