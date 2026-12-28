BEGIN;

-- Setup strips the outer transaction wrapper before handing SQL to the CLI.
-- Keep the locks, guards and DDL in one statement so they share a transaction
-- even when the CLI runs statements without an explicit transaction block.
DO $backtest_retirement$
BEGIN
-- The installer first verifies maintenance and the drain. Recheck under locks
-- so another transaction cannot create a run, reservation, lease or object.
SET LOCAL lock_timeout = '3s';
LOCK TABLE public.workflows, public.workflow_runs, public.direct_backtest_leases,
  public.backtest_history_archives, public.backtest_history_archive_segments,
  public.backtest_history_archive_events, public.backtest_history_archive_usage IN ACCESS EXCLUSIVE MODE;
LOCK TABLE storage.objects IN SHARE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT FROM public.backtest_history_archive_events)
    OR EXISTS (SELECT FROM public.backtest_history_archives
      WHERE format_version=1 AND (discarded_at IS NULL OR NOT local_removed))
    OR EXISTS (SELECT FROM public.backtest_history_archive_segments s
      JOIN public.backtest_history_archives h USING (run_id,generation)
      WHERE h.format_version=1 OR s.directory IS NULL)
    OR EXISTS (SELECT FROM storage.objects WHERE bucket_id='backtest-history' AND name LIKE '%.ndjson')
  THEN RAISE EXCEPTION 'Drain V1 history before retiring it'; END IF;

  IF EXISTS (SELECT FROM public.workflows w WHERE w.is_active OR w.active_workflow_version_id IS NOT NULL
       OR EXISTS (SELECT FROM public.live_strategies a WHERE a.workflow_id=w.id AND a.user_id=w.user_id
          AND (a.id=w.active_execution_id OR a.execution_id=w.active_execution_id)))
    OR EXISTS (SELECT FROM public.workflow_runs WHERE status IN ('pending','queued','running','cancelling'))
    OR EXISTS (SELECT FROM public.backtest_history_archive_segments WHERE NOT published AND cleanup_after IS NULL
       AND claim_until>statement_timestamp())
  THEN RAISE EXCEPTION 'Stop active Coreza processes and wait for archive claims before retirement'; END IF;

  IF EXISTS (SELECT FROM public.workflow_runs r FULL JOIN public.direct_backtest_leases l ON l.run_id=r.id
    WHERE coalesce(r.scope_snapshot @> '{"directBacktestLease":true}'::jsonb,false) IS DISTINCT FROM (l.run_id IS NOT NULL)
      OR (l.run_id IS NOT NULL AND (l.owner_token IS NULL OR l.expires_at IS NULL
        OR r.scope_kind IS DISTINCT FROM 'workflow'
        OR r.scope_snapshot->>'executionMode' IS DISTINCT FROM 'backtest'
        OR r.scope_snapshot->>'backtestParentRunId' IS NOT NULL)))
  THEN RAISE EXCEPTION 'Backtest lease ownership does not match its parent'; END IF;
END $$;

ALTER TABLE public.workflow_runs ADD COLUMN lease_owner_hash bytea, ADD COLUMN lease_expires_at timestamptz;

-- Preserve existing browser columns and RLS. Column-list publication protects
-- the lease metadata even when a replication consumer runs as a privileged role.
REVOKE SELECT ON TABLE public.workflow_runs FROM PUBLIC, anon, authenticated;
DO $$
DECLARE cols text; entry record;
BEGIN
  SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) INTO cols
  FROM pg_attribute WHERE attrelid='public.workflow_runs'::regclass AND attnum>0 AND NOT attisdropped
    AND attname NOT IN ('lease_owner_hash','lease_expires_at');
  EXECUTE 'GRANT SELECT ('||cols||') ON public.workflow_runs TO authenticated';

  FOR entry IN SELECT t.pubname,t.rowfilter,
      (SELECT string_agg(quote_ident(c),',') FROM unnest(t.attnames) c
        WHERE c NOT IN ('lease_owner_hash','lease_expires_at')) AS published_columns
    FROM pg_publication_tables t WHERE t.schemaname='public' AND t.tablename='workflow_runs'
  LOOP
    IF NOT EXISTS (SELECT FROM pg_publication_rel r JOIN pg_publication p ON p.oid=r.prpubid
        WHERE p.pubname=entry.pubname AND r.prrelid='public.workflow_runs'::regclass)
      OR entry.rowfilter IS NOT NULL THEN
      RAISE EXCEPTION 'Review workflow_runs publication scope before migrating leases';
    END IF;
    EXECUTE format('ALTER PUBLICATION %I DROP TABLE public.workflow_runs', entry.pubname);
    EXECUTE format('ALTER PUBLICATION %I ADD TABLE public.workflow_runs (%s)', entry.pubname, entry.published_columns);
  END LOOP;

  IF EXISTS (SELECT FROM pg_publication_tables WHERE schemaname='public' AND tablename='workflow_runs'
        AND attnames && ARRAY['lease_owner_hash','lease_expires_at']::name[])
    OR EXISTS (SELECT FROM unnest(ARRAY['anon','authenticated']) AS roles(role_name),
           unnest(ARRAY['lease_owner_hash','lease_expires_at']) AS fields(col)
      WHERE has_column_privilege(role_name,'public.workflow_runs',col,'SELECT,INSERT,UPDATE,REFERENCES'))
  THEN RAISE EXCEPTION 'Private backtest lease fields would be exposed'; END IF;
END $$;

UPDATE public.workflow_runs r
SET lease_owner_hash=pg_catalog.sha256(pg_catalog.uuid_send(l.owner_token)), lease_expires_at=l.expires_at
FROM public.direct_backtest_leases l WHERE r.id=l.run_id;
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.direct_backtest_leases l JOIN public.workflow_runs r ON r.id=l.run_id
     WHERE (r.lease_owner_hash,r.lease_expires_at) IS DISTINCT FROM
       (pg_catalog.sha256(pg_catalog.uuid_send(l.owner_token)),l.expires_at))
     OR (SELECT count(*) FROM public.workflow_runs WHERE lease_owner_hash IS NOT NULL)
       <> (SELECT count(*) FROM public.direct_backtest_leases)
  THEN RAISE EXCEPTION 'Direct backtest lease transfer did not match'; END IF;
END $$;

ALTER TABLE public.workflow_runs ADD CONSTRAINT workflow_runs_direct_lease_pair CHECK (
  coalesce(scope_snapshot @> '{"directBacktestLease":true}'::jsonb,false) = (lease_owner_hash IS NOT NULL)
  AND ((lease_owner_hash IS NULL AND lease_expires_at IS NULL)
    OR (lease_owner_hash IS NOT NULL AND octet_length(lease_owner_hash)=32 AND lease_expires_at IS NOT NULL
      AND scope_kind IS NOT DISTINCT FROM 'workflow'
      AND scope_snapshot->>'executionMode' IS NOT DISTINCT FROM 'backtest'
      AND scope_snapshot->>'backtestParentRunId' IS NULL)));
CREATE INDEX workflow_runs_direct_lease_expiry_idx ON public.workflow_runs(lease_expires_at,id)
  WHERE lease_owner_hash IS NOT NULL;

CREATE FUNCTION public.guard_direct_backtest_verifier() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  RAISE EXCEPTION 'Direct backtest verifier is immutable' USING ERRCODE='P0002';
END $$;
CREATE TRIGGER guard_direct_backtest_verifier BEFORE UPDATE OF lease_owner_hash ON public.workflow_runs
  FOR EACH ROW WHEN (NEW.lease_owner_hash IS DISTINCT FROM OLD.lease_owner_hash)
  EXECUTE FUNCTION public.guard_direct_backtest_verifier();
REVOKE ALL ON FUNCTION public.guard_direct_backtest_verifier() FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.require_direct_backtest_owner(p_run_id uuid,p_require_live boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE verifier bytea; expiry timestamptz;
  token text := current_setting('coreza.backtest_owner',true);
BEGIN
  SELECT lease_owner_hash,lease_expires_at INTO verifier,expiry FROM public.workflow_runs WHERE id=p_run_id;
  IF verifier IS NULL THEN RETURN; END IF;
  -- The role GUC is PostgreSQL's SET ROLE, independent of request claims.
  -- PostgREST sets it to service_role for privileged RPCs.
  IF p_require_live IS FALSE AND expiry<=clock_timestamp()
    AND p_run_id::text=current_setting('coreza.backtest_recovery_run',true)
    AND (session_user='service_role'
      OR (current_setting('role',true)='service_role' AND pg_has_role(session_user,'service_role','MEMBER')))
  THEN RETURN; END IF;
  IF token ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    IF verifier=pg_catalog.sha256(pg_catalog.uuid_send(token::uuid))
      AND (p_require_live IS FALSE OR expiry>clock_timestamp()) THEN RETURN; END IF;
  END IF;
  RAISE EXCEPTION 'Direct backtest lease is no longer owned' USING ERRCODE='P0002';
END $$;

-- Expired-run authorization applies only to failure/cancellation and to
-- releasing that run's activation. History/report writers still require live ownership.
CREATE OR REPLACE FUNCTION public.guard_direct_backtest_owner()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF TG_TABLE_NAME = 'workflows' THEN
    IF OLD.is_active AND (NEW.active_execution_id,NEW.is_active)
      IS DISTINCT FROM (OLD.active_execution_id,OLD.is_active) THEN
      PERFORM public.require_direct_backtest_owner(OLD.active_execution_id,
        NEW.is_active IS DISTINCT FROM false OR NEW.active_execution_id IS NOT NULL);
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'cancelling' THEN
    PERFORM public.require_direct_backtest_owner(OLD.id,NEW.status NOT IN ('failed','cancelled'));
  END IF;
  RETURN NEW;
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

  IF p_owner_token IS NULL THEN RAISE EXCEPTION 'Missing backtest owner token' USING ERRCODE='22023'; END IF;
  INSERT INTO public.workflow_runs (
    id, workflow_id, initiated_by, status, nodes, edges, node_clusters, source_workflow_revision,
    scope_kind, scope_snapshot, node_count, edge_count, lease_owner_hash, lease_expires_at
  ) VALUES (
    p_run_id, p_workflow_id, p_user_id, 'queued', p_nodes, p_edges, COALESCE(p_clusters, '[]'::jsonb), p_revision,
    'workflow', jsonb_build_object('executionMode','backtest','workflowName',p_name,'barHistory',p_bar_history,'directBacktestLease',true),
    jsonb_array_length(p_nodes), jsonb_array_length(p_edges), pg_catalog.sha256(pg_catalog.uuid_send(p_owner_token)), clock_timestamp() + interval '90 seconds'
  );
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
  UPDATE public.workflow_runs SET lease_expires_at=clock_timestamp()+interval '90 seconds'
    WHERE id=p_run_id AND p_owner_token IS NOT NULL AND lease_owner_hash=pg_catalog.sha256(pg_catalog.uuid_send(p_owner_token))
      AND lease_expires_at>clock_timestamp() AND status IN ('queued','running','cancelling');
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION public.finish_direct_backtest(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_owner_token uuid,
  p_status text, p_message text, p_result jsonb
) RETURNS text LANGUAGE plpgsql SET search_path='' AS $$
DECLARE run public.workflow_runs; outcome text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('success','failed') THEN RAISE EXCEPTION 'Invalid backtest outcome' USING ERRCODE='22023'; END IF;
  PERFORM 1 FROM public.users WHERE user_id = p_user_id FOR KEY SHARE;
  PERFORM 1 FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO run FROM public.workflow_runs
    WHERE id = p_run_id AND workflow_id = p_workflow_id AND initiated_by = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_owner_token IS NULL OR run.lease_owner_hash IS DISTINCT FROM pg_catalog.sha256(pg_catalog.uuid_send(p_owner_token))
    THEN RETURN NULL; END IF;
  IF run.status IN ('success','failed','cancelled') THEN RETURN run.status; END IF;
  IF run.lease_expires_at <= clock_timestamp() OR NOT EXISTS (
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
  IF NOT EXISTS (SELECT 1 FROM public.workflow_runs WHERE id = NEW.workflow_run_id AND lease_owner_hash IS NOT NULL) THEN RETURN NEW; END IF;
  PERFORM 1 FROM public.users WHERE user_id = NEW.user_id FOR KEY SHARE;
  PERFORM 1 FROM public.workflows WHERE id = NEW.workflow_id AND user_id = NEW.user_id FOR KEY SHARE;
  SELECT status INTO run_status FROM public.workflow_runs WHERE id = NEW.workflow_run_id
    AND workflow_id = NEW.workflow_id AND initiated_by = NEW.user_id FOR UPDATE;
  IF run_status IS DISTINCT FROM 'running' OR NOT EXISTS (
    SELECT 1 FROM public.workflow_runs WHERE id = NEW.workflow_run_id AND lease_owner_hash IS NOT NULL AND lease_expires_at > clock_timestamp()
  ) THEN RAISE EXCEPTION 'Backtest run is no longer accepting reports' USING ERRCODE='P0002'; END IF;
  RETURN NEW;
END $$;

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
  IF NOT EXISTS (SELECT 1 FROM public.workflow_runs WHERE id = report.workflow_run_id
    AND p_owner_token IS NOT NULL AND lease_owner_hash=pg_catalog.sha256(pg_catalog.uuid_send(p_owner_token)) AND lease_expires_at > clock_timestamp()) THEN RETURN false; END IF;
  PERFORM set_config('coreza.backtest_owner', p_owner_token::text, true);
  UPDATE public.backtests SET status = 'completed', completed_at = p_completed_at
    WHERE id = p_report_id AND status IN ('pending','running');
  IF FOUND THEN RETURN true; END IF;
  RETURN EXISTS (SELECT 1 FROM public.backtests WHERE id = p_report_id AND status = 'completed');
END $$;

CREATE OR REPLACE FUNCTION public.recover_direct_backtests()
RETURNS uuid[] LANGUAGE plpgsql SET search_path='' AS $$
DECLARE candidate record; run public.workflow_runs; outcome text;
  prior_recovery text := coalesce(current_setting('coreza.backtest_recovery_run',true),'');
  recovered uuid[] := '{}'::uuid[];
BEGIN
  FOR candidate IN
    SELECT r.id AS run_id, r.workflow_id, r.initiated_by
    FROM public.workflow_runs r
    JOIN public.workflows w ON w.id = r.workflow_id AND w.user_id = r.initiated_by
    WHERE r.lease_owner_hash IS NOT NULL AND r.lease_expires_at <= statement_timestamp() AND (
      r.status IN ('queued','running','cancelling') OR (w.is_active AND w.active_execution_id = r.id))
    ORDER BY r.lease_expires_at, r.id LIMIT 25
  LOOP
    PERFORM 1 FROM public.users WHERE user_id = candidate.initiated_by FOR KEY SHARE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;
    PERFORM 1 FROM public.workflows WHERE id = candidate.workflow_id AND user_id = candidate.initiated_by FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;
    SELECT * INTO run FROM public.workflow_runs WHERE id = candidate.run_id FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;
    IF run.lease_owner_hash IS NULL OR run.lease_expires_at > clock_timestamp() THEN CONTINUE; END IF;
    IF run.status NOT IN ('queued','running','cancelling') AND NOT EXISTS (
      SELECT 1 FROM public.workflows WHERE id = run.workflow_id AND is_active AND active_execution_id = run.id
    ) THEN CONTINUE; END IF;

    PERFORM set_config('coreza.backtest_recovery_run',run.id::text,true);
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
    PERFORM set_config('coreza.backtest_recovery_run',prior_recovery,true);
    recovered := array_append(recovered, run.id);
  END LOOP;
  RETURN recovered;
END $$;

CREATE OR REPLACE FUNCTION public.finish_direct_backtest_journal(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_owner_token uuid,
  p_status text, p_message text, p_result jsonb, p_generation uuid, p_seal jsonb, p_source_events integer DEFAULT NULL
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE outcome text; h public.backtest_history_archives;
  source_count integer := coalesce(p_source_events,(p_seal->>'sourceEvents')::integer);
BEGIN
  -- The existing RPC acquires user, workflow, parent and lease locks and preserves cancellation.
  outcome := public.finish_direct_backtest(p_run_id,p_workflow_id,p_user_id,p_owner_token,p_status,p_message,p_result);
  IF outcome IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO h FROM public.backtest_history_archives
    WHERE run_id=p_run_id AND workflow_id=p_workflow_id AND user_id=p_user_id AND generation=p_generation FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid backtest journal generation' USING ERRCODE='P0002'; END IF;
  IF h.capture_state <> 'capturing' OR h.discarded_at IS NOT NULL THEN RETURN outcome; END IF;
  IF h.format_version<>2 THEN RAISE EXCEPTION 'Retired backtest archive format' USING ERRCODE='22023'; END IF;
  IF p_seal IS NOT NULL AND (
    p_seal->>'version' IS DISTINCT FROM '1' OR p_seal->>'runId' IS DISTINCT FROM h.run_id::text
    OR p_seal->>'userId' IS DISTINCT FROM h.user_id::text OR p_seal->>'workflowId' IS DISTINCT FROM h.workflow_id::text
    OR p_seal->>'generation' IS DISTINCT FROM h.generation::text OR p_seal->>'spoolId' IS DISTINCT FROM h.spool_id::text
    OR p_seal->>'state' IS NULL OR p_seal->>'state' NOT IN ('complete','incomplete')
    OR (p_seal->>'events')::integer IS NULL OR (p_seal->>'segments')::integer IS NULL
    OR (p_seal->>'events')::integer<0 OR (p_seal->>'segments')::integer<0
    OR (p_seal->>'lastSequence')::bigint IS DISTINCT FROM (p_seal->>'events')::bigint-1
    OR ((p_seal->>'events')::integer=0) IS DISTINCT FROM ((p_seal->>'segments')::integer=0)
    OR (p_source_events IS NOT NULL AND (p_seal->>'sourceEvents')::integer IS DISTINCT FROM p_source_events)
    OR (source_count IS NOT NULL AND source_count<(p_seal->>'events')::integer)
    OR (h.source_events IS NOT NULL AND source_count IS DISTINCT FROM h.source_events)
    OR (p_seal->>'state'='complete' AND source_count IS DISTINCT FROM (p_seal->>'events')::integer)
  ) THEN
    RAISE EXCEPTION 'Backtest journal seal does not match its generation' USING ERRCODE='22023';
  END IF;
  IF outcome = 'success' AND p_seal->>'state' IS DISTINCT FROM 'complete' THEN
    RAISE EXCEPTION 'Successful history capture requires a complete seal' USING ERRCODE='22023';
  END IF;
  IF h.transport='direct' AND p_seal->>'state'='complete' AND (
    (p_seal->>'events')::integer IS DISTINCT FROM h.archived_events
    OR (p_seal->>'segments')::integer IS DISTINCT FROM h.archived_segments
  ) THEN
    RAISE EXCEPTION 'Direct capture has unacknowledged archive data' USING ERRCODE='22023';
  END IF;
  UPDATE public.backtest_history_archives
    SET source_events=coalesce(source_count,source_events),
      expected_events=CASE WHEN h.transport='direct' THEN archived_events ELSE (p_seal->>'events')::integer END,
      expected_segments=CASE WHEN h.transport='direct' THEN archived_segments ELSE (p_seal->>'segments')::integer END,
      capture_state=CASE WHEN p_seal IS NULL THEN 'failed'
        WHEN p_seal->>'state'='complete' THEN 'complete' ELSE 'incomplete' END,
      archived_at=CASE WHEN h.transport='direct' OR (p_seal->>'segments')::integer=archived_segments AND (p_seal->>'events')::integer=archived_events
        THEN clock_timestamp() END,
    expires_at=clock_timestamp()+make_interval(days => retention_days)
    WHERE run_id=p_run_id;
  IF h.transport='direct' THEN
    UPDATE public.backtest_history_archive_segments
      SET cleanup_after=greatest(claim_until,clock_timestamp())+interval '2 minutes'
      WHERE run_id=p_run_id AND generation=p_generation AND NOT published AND cleanup_after IS NULL;
  END IF;
  RETURN outcome;
END $$;

CREATE OR REPLACE FUNCTION public.reconcile_backtest_journal(
  p_run_id uuid, p_generation uuid, p_spool_id uuid, p_events integer, p_segments integer, p_complete boolean,
  p_source_events integer DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE outcome text;
BEGIN
  IF p_source_events IS NOT NULL AND p_source_events<p_events THEN
    RAISE EXCEPTION 'Recovered journal exceeds its expected source coverage' USING ERRCODE='22023';
  END IF;
  SELECT p.status INTO outcome FROM public.workflow_runs p JOIN public.backtest_history_archives h
    ON (p.id,p.workflow_id,p.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
    WHERE h.run_id=p_run_id AND h.generation=p_generation AND h.spool_id=p_spool_id
      AND p.status IN ('success','failed','cancelled') FOR KEY SHARE OF p;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.backtest_history_archives SET
    capture_state=CASE WHEN p_complete AND p_source_events=p_events THEN 'complete'
      WHEN p_events=0 THEN 'failed' ELSE 'incomplete' END,
    source_events=coalesce(p_source_events,source_events), expected_events=p_events, expected_segments=p_segments,
    archived_at=CASE WHEN p_segments=0 AND p_events=0 THEN clock_timestamp() END,
    expires_at=coalesce(expires_at,clock_timestamp()+make_interval(days => retention_days))
    WHERE run_id=p_run_id AND generation=p_generation AND spool_id=p_spool_id AND format_version=2 AND discarded_at IS NULL
      AND (source_events IS NULL OR p_source_events IS NULL OR source_events=p_source_events)
      AND expected_events IS NULL AND archived_events=0;
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION public.backtest_journal_is_readable(p_run_id uuid,p_workflow_id uuid,p_user_id uuid,p_generation uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.backtest_history_archives h
    JOIN public.workflow_runs r ON (r.id,r.workflow_id,r.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
    JOIN public.workflows w ON w.id=h.workflow_id AND w.user_id=h.user_id
    WHERE h.run_id=p_run_id AND h.workflow_id=p_workflow_id AND h.user_id=p_user_id
      AND h.generation=p_generation AND h.format_version=2 AND h.discarded_at IS NULL AND h.expired_at IS NULL
      AND (h.expires_at IS NULL OR h.expires_at>statement_timestamp())
  );
$$;

CREATE FUNCTION public.backtest_journal_archive_progress(
  p_run_id uuid, p_generation uuid, p_spool_id uuid, p_local_removed boolean, p_failed boolean, p_missing boolean
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
  UPDATE public.backtest_history_archives SET local_removed=local_removed OR p_local_removed,
    archive_error=discarded_at IS NULL AND archived_at IS NULL AND p_failed,
    archive_attempts=CASE WHEN discarded_at IS NULL AND p_failed THEN least(archive_attempts+1,7) ELSE 0 END,
    archive_retry_at=CASE WHEN discarded_at IS NULL AND p_failed THEN
      clock_timestamp()+(least(300,5*(2^archive_attempts))+random()*5)*interval '1 second' END,
    local_missing=discarded_at IS NULL AND p_missing AND archived_at IS NULL
  WHERE run_id=p_run_id AND generation=p_generation AND spool_id=p_spool_id;
$$;

CREATE OR REPLACE FUNCTION public.confirm_backtest_journal_cleanup(
  p_run_id uuid,p_generation uuid,p_index integer,p_cleanup_after timestamptz,p_removed boolean
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE prior_removal timestamptz;
BEGIN
  PERFORM 1 FROM public.backtest_history_archives h WHERE h.run_id=p_run_id AND h.generation=p_generation
    AND (h.discarded_at IS NOT NULL OR (h.transport='direct' AND h.capture_state<>'capturing' AND EXISTS (
      SELECT 1 FROM public.backtest_history_archive_segments s WHERE s.run_id=h.run_id
        AND s.generation=h.generation AND s.segment_index=p_index AND NOT s.published AND s.cleanup_after IS NOT NULL
    ))) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  -- A confirmation applies to the scheduled attempt the worker actually observed.
  SELECT s.cleaned_at INTO prior_removal FROM public.backtest_history_archive_segments s
    WHERE s.run_id=p_run_id AND s.generation=p_generation AND s.segment_index=p_index
      AND s.cleanup_after=p_cleanup_after AND s.cleanup_after<=clock_timestamp();
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT p_removed THEN
    UPDATE public.backtest_history_archive_segments SET cleanup_attempts=least(cleanup_attempts+1,10),
      cleanup_after=clock_timestamp()+(least(3600,10*(2^cleanup_attempts))+random()*10)*interval '1 second'
      WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
    RETURN;
  END IF;
  -- Resweep once after a grace period in case Storage committed a timed-out upload late.
  IF prior_removal IS NULL THEN
    UPDATE public.backtest_history_archive_segments
      SET cleanup_after=clock_timestamp()+interval '1 day',cleaned_at=clock_timestamp(),cleanup_attempts=0
      WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
    RETURN;
  END IF;
  -- After the second verified absence, only the run tombstone is needed to fence publication.
  DELETE FROM public.backtest_history_archive_segments
    WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
END $$;

CREATE FUNCTION public.open_direct_backtest_archive_v2(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_owner_token uuid,
  p_revision bigint, p_name text, p_nodes jsonb, p_edges jsonb, p_clusters jsonb, p_bar_history boolean,
  p_generation uuid, p_spool_id uuid, p_direct boolean, p_retention_days integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE scope jsonb;
BEGIN
  IF p_retention_days IS NOT NULL AND p_retention_days NOT BETWEEN 1 AND 3650 THEN
    RAISE EXCEPTION 'Invalid archive retention window' USING ERRCODE='22023';
  END IF;

  IF p_bar_history IS DISTINCT FROM true OR p_direct IS NULL THEN
    RAISE EXCEPTION 'Invalid V2 journal activation' USING ERRCODE='22023';
  END IF;
  scope := public.open_direct_backtest(p_run_id,p_workflow_id,p_user_id,p_owner_token,
    p_revision,p_name,p_nodes,p_edges,p_clusters,p_bar_history) || '{"historyJournal":true}'::jsonb;
  UPDATE public.workflow_runs SET scope_snapshot=scope WHERE id=p_run_id;
  INSERT INTO public.backtest_history_archives
    (run_id,workflow_id,user_id,generation,spool_id,format_version,transport,local_removed,retention_days)
  VALUES (p_run_id,p_workflow_id,p_user_id,p_generation,p_spool_id,2,
    CASE WHEN p_direct THEN 'direct' ELSE 'journal' END,p_direct,p_retention_days);
  RETURN scope;
END $$;

CREATE FUNCTION public.claim_backtest_history_pack(
  p_run_id uuid,p_generation uuid,p_spool_id uuid,p_segment jsonb,p_claim uuid,p_owner_token uuid DEFAULT NULL
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE h public.backtest_history_archives; s public.backtest_history_archive_segments;
  idx integer := (p_segment->>'index')::integer;
  sid uuid := (p_segment->>'id')::uuid;
  first_seq integer := (p_segment->>'first')::integer;
  n integer := (p_segment->>'count')::integer;
  b integer := (p_segment->>'bytes')::integer;
  raw integer := (p_segment->>'rawBytes')::integer;
  dir jsonb := p_segment->'directory';
  blocks integer := jsonb_array_length(dir->'blocks');
  source_count integer := (p_segment->>'sourceEvents')::integer;
  key text;
BEGIN
  -- Direct operations lock the parent before the archive, in finish/clear order.
  IF p_owner_token IS NOT NULL THEN
    PERFORM 1 FROM public.workflow_runs WHERE id=p_run_id AND status='running' FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  SELECT * INTO h FROM public.backtest_history_archives WHERE run_id=p_run_id AND generation=p_generation
    AND spool_id=p_spool_id FOR UPDATE;
  IF NOT FOUND OR h.format_version<>2 OR h.discarded_at IS NOT NULL OR h.expires_at<=clock_timestamp() THEN RETURN NULL; END IF;
  IF h.transport='direct' THEN
    IF h.capture_state<>'capturing' OR NOT EXISTS (
      SELECT 1 FROM public.workflow_runs r JOIN public.workflows w ON w.id=r.workflow_id
        WHERE r.id=p_run_id AND r.workflow_id=h.workflow_id AND r.initiated_by=h.user_id
          AND w.user_id=h.user_id AND w.is_active AND w.active_execution_id=r.id AND r.status='running'
          AND p_owner_token IS NOT NULL AND r.lease_owner_hash=pg_catalog.sha256(pg_catalog.uuid_send(p_owner_token))
          AND r.lease_expires_at>clock_timestamp()
    ) THEN RETURN NULL; END IF;
    IF source_count IS NULL OR source_count<first_seq::bigint+n
      OR (h.source_events IS NOT NULL AND source_count IS DISTINCT FROM h.source_events) THEN
      RAISE EXCEPTION 'Backtest archive pack exceeds its expected source coverage' USING ERRCODE='22023';
    END IF;
  ELSIF h.capture_state='capturing' OR h.expected_events IS NULL THEN RETURN NULL;
  END IF;
  SELECT * INTO s FROM public.backtest_history_archive_segments WHERE run_id=p_run_id
    AND generation=p_generation AND segment_index=idx;
  IF FOUND THEN
    IF (s.segment_id,s.first_sequence,s.event_count,s.object_bytes,s.object_hash,s.raw_bytes,s.directory) IS DISTINCT FROM
      (sid,first_seq,n,b,p_segment->>'hash',raw,dir) THEN
      RAISE EXCEPTION 'Conflicting backtest archive pack' USING ERRCODE='23505';
    END IF;
    IF s.published THEN RETURN 'published'; END IF;
    IF s.claim_token<>p_claim AND s.claim_until>clock_timestamp() THEN RETURN NULL; END IF;
    UPDATE public.backtest_history_archive_segments SET claim_token=p_claim,claim_until=clock_timestamp()+interval '2 minutes'
      WHERE run_id=p_run_id AND generation=p_generation AND segment_index=idx;
    RETURN s.object_key;
  END IF;
  IF idx IS DISTINCT FROM h.archived_segments OR first_seq IS DISTINCT FROM h.archived_events
    OR blocks IS NULL OR blocks NOT BETWEEN 1 AND 8 OR dir->>'version' IS DISTINCT FROM '2'
    OR b IS NULL OR b NOT BETWEEN 1 AND 16777216 OR raw IS NULL OR raw NOT BETWEEN 1 AND 33554432
    OR n IS NULL OR n NOT BETWEEN 1 AND 4096
    OR (h.transport='journal' AND (idx+blocks>h.expected_segments OR first_seq::bigint+n>h.expected_events
       OR (idx+blocks=h.expected_segments) IS DISTINCT FROM (first_seq::bigint+n=h.expected_events)))
  THEN RAISE EXCEPTION 'Backtest archive pack is outside its limits' USING ERRCODE='22023'; END IF;

  UPDATE public.backtest_history_archives SET source_events=coalesce(source_events,source_count) WHERE run_id=p_run_id;
  key := h.user_id::text||'/'||p_run_id::text||'/'||p_generation::text||'/'||sid::text||'.pack';
  INSERT INTO public.backtest_history_archive_segments (run_id,generation,segment_index,segment_id,
    first_sequence,event_count,object_bytes,object_hash,payload_hash,directory,raw_bytes,
    started_min,started_max,bar_min,bar_max,object_key,claim_token,claim_until)
  VALUES (p_run_id,p_generation,idx,sid,first_seq,n,b,p_segment->>'hash',dir->'index'->>'rawHash',dir,raw,
    (dir->>'startedMin')::timestamptz,(dir->>'startedMax')::timestamptz,
    (dir->>'barMin')::timestamptz,(dir->>'barMax')::timestamptz,key,p_claim,clock_timestamp()+interval '2 minutes');
  RETURN key;
END $$;

CREATE OR REPLACE FUNCTION public.publish_backtest_history_pack(
  p_run_id uuid,p_generation uuid,p_spool_id uuid,p_index integer,p_claim uuid,p_verified_at timestamptz,
  p_owner_token uuid DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE h public.backtest_history_archives; s public.backtest_history_archive_segments; blocks integer;
BEGIN
  IF p_owner_token IS NOT NULL THEN
    PERFORM 1 FROM public.workflow_runs WHERE id=p_run_id AND status='running' FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  SELECT * INTO h FROM public.backtest_history_archives WHERE run_id=p_run_id AND generation=p_generation
    AND spool_id=p_spool_id FOR UPDATE;
  IF NOT FOUND OR h.format_version<>2 OR h.discarded_at IS NOT NULL OR h.expires_at<=clock_timestamp() THEN RETURN false; END IF;
  SELECT * INTO s FROM public.backtest_history_archive_segments WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
  IF NOT FOUND OR s.claim_token<>p_claim THEN RETURN false; END IF;
  IF h.transport='direct' AND (h.capture_state<>'capturing' OR NOT EXISTS (
    SELECT 1 FROM public.workflow_runs r JOIN public.workflows w ON w.id=r.workflow_id
        WHERE r.id=p_run_id AND r.workflow_id=h.workflow_id AND r.initiated_by=h.user_id
          AND w.user_id=h.user_id AND w.is_active AND w.active_execution_id=r.id AND r.status='running'
          AND p_owner_token IS NOT NULL AND r.lease_owner_hash=pg_catalog.sha256(pg_catalog.uuid_send(p_owner_token))
          AND r.lease_expires_at>clock_timestamp()
  )) THEN RETURN false; END IF;
  IF s.published THEN RETURN true; END IF;
  IF s.claim_until<=clock_timestamp() OR s.segment_index<>h.archived_segments OR s.first_sequence<>h.archived_events THEN
    RETURN false;
  END IF;
  blocks := jsonb_array_length(s.directory->'blocks');
  UPDATE public.backtest_history_archive_segments SET published=true
    WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
  UPDATE public.backtest_history_archives SET archived_events=archived_events+s.event_count,
    archived_segments=archived_segments+blocks, archived_objects=archived_objects+1, raw_archived_bytes=raw_archived_bytes+s.raw_bytes,
    stored_archived_bytes=stored_archived_bytes+s.object_bytes,archive_error=false,
    archive_attempts=0,archive_retry_at=NULL,local_missing=false,
    storage_verified_at=least(p_verified_at,clock_timestamp()),
    archived_at=CASE WHEN archived_segments+blocks=expected_segments AND archived_events+s.event_count=expected_events
      THEN clock_timestamp() END
    WHERE run_id=p_run_id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION
  public.open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer),
  public.claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,uuid),
  public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION
  public.open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer),
  public.claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,uuid),
  public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean) TO service_role;

DROP FUNCTION public.open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer,bigint,bigint);
DROP FUNCTION public.open_direct_backtest_journal(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid);
DROP FUNCTION public.claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,bigint,uuid);
DROP FUNCTION public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean,boolean);
DROP FUNCTION public.claim_backtest_history_segment(uuid,uuid,uuid,jsonb,uuid);
DROP FUNCTION public.publish_backtest_history_segment(uuid,uuid,uuid,integer,uuid,jsonb,timestamptz);
DROP FUNCTION public.list_backtest_journal_history(uuid,uuid,uuid,text,boolean,timestamptz,timestamptz,text,timestamptz,timestamptz,boolean,timestamptz,uuid);
DROP FUNCTION public.locate_backtest_journal_event(uuid,uuid,uuid,uuid);
DROP TRIGGER release_backtest_history_admission ON public.backtest_history_archives;
DROP FUNCTION public.release_backtest_history_admission();

UPDATE public.backtest_history_archives SET archive_retry_at=NULL
  WHERE format_version=2 AND quota_blocked AND discarded_at IS NULL AND archived_at IS NULL;
ALTER TABLE public.backtest_history_archives
  DROP COLUMN quota_blocked, DROP COLUMN admission_held_bytes,
  ALTER COLUMN format_version SET DEFAULT 2,
  ADD CONSTRAINT backtest_history_v2_or_drained CHECK
    (format_version=2 OR (format_version=1 AND discarded_at IS NOT NULL AND local_removed));
ALTER TABLE public.backtest_history_archive_segments ALTER COLUMN directory SET NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog','information_schema')
      AND p.prosrc ~* '\m(backtest_history_archive_events|backtest_history_archive_usage|direct_backtest_leases|admission_held_bytes|quota_blocked)\M')
  THEN RAISE EXCEPTION 'Unexpected routine still depends on retired backtest history or lease state'; END IF;
END $$;
DROP TABLE public.backtest_history_archive_events RESTRICT;
DROP TABLE public.backtest_history_archive_usage RESTRICT;
DROP TABLE public.direct_backtest_leases RESTRICT;

-- Return catalog diagnostics only. The public readiness RPC stays boolean.
CREATE FUNCTION public.backtest_history_retirement_issue() RETURNS text
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT CASE
    WHEN to_regclass('public.backtest_history_archive_events') IS NOT NULL THEN 'legacy event table remains'
    WHEN to_regclass('public.backtest_history_archive_usage') IS NOT NULL THEN 'legacy quota table remains'
    WHEN to_regclass('public.direct_backtest_leases') IS NOT NULL THEN 'legacy lease table remains'
    WHEN to_regprocedure('public.open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer,bigint,bigint)') IS NOT NULL THEN 'quota-bearing open RPC remains'
    WHEN to_regprocedure('public.claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,bigint,uuid)') IS NOT NULL THEN 'quota-bearing pack claim RPC remains'
    WHEN to_regprocedure('public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean,boolean)') IS NOT NULL THEN 'quota-bearing progress RPC remains'
    WHEN to_regprocedure('public.list_backtest_journal_history(uuid,uuid,uuid,text,boolean,timestamptz,timestamptz,text,timestamptz,timestamptz,boolean,timestamptz,uuid)') IS NOT NULL THEN 'legacy list RPC remains'
    WHEN to_regprocedure('public.locate_backtest_journal_event(uuid,uuid,uuid,uuid)') IS NOT NULL THEN 'legacy lookup RPC remains'
    WHEN to_regprocedure('public.claim_backtest_history_segment(uuid,uuid,uuid,jsonb,uuid)') IS NOT NULL THEN 'legacy segment claim RPC remains'
    WHEN to_regprocedure('public.publish_backtest_history_segment(uuid,uuid,uuid,integer,uuid,jsonb,timestamptz)') IS NOT NULL THEN 'legacy segment publish RPC remains'
    WHEN to_regprocedure('public.release_backtest_history_admission()') IS NOT NULL THEN 'quota release trigger function remains'
    WHEN ((SELECT count(*)=2 FROM pg_class WHERE oid IN (to_regclass('public.backtest_history_archives'),
      to_regclass('public.backtest_history_archive_segments')) AND relrowsecurity)) IS NOT TRUE THEN 'archive table or archive RLS missing'
    WHEN (NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('public.backtest_history_archives')
      AND attname IN ('admission_held_bytes','quota_blocked') AND NOT attisdropped)) IS NOT TRUE THEN 'legacy quota column remains'
    WHEN (EXISTS (SELECT FROM pg_constraint WHERE conrelid=to_regclass('public.backtest_history_archives')
      AND conname='backtest_history_v2_or_drained' AND convalidated)) IS NOT TRUE THEN 'V2 archive format constraint missing'
    WHEN (EXISTS (SELECT FROM pg_constraint WHERE conrelid=to_regclass('public.workflow_runs')
      AND conname='workflow_runs_direct_lease_pair' AND convalidated)) IS NOT TRUE THEN 'parent lease pair constraint missing'
    WHEN (EXISTS (SELECT FROM pg_index WHERE indexrelid=to_regclass('public.workflow_runs_direct_lease_expiry_idx') AND indisvalid)) IS NOT TRUE THEN 'parent lease expiry index missing'
    WHEN (EXISTS (SELECT FROM pg_trigger WHERE tgrelid=to_regclass('public.workflow_runs')
      AND tgname='guard_direct_backtest_verifier' AND tgenabled='O')) IS NOT TRUE THEN 'parent lease verifier trigger missing'
    WHEN (NOT EXISTS (SELECT FROM pg_publication_tables WHERE schemaname='public' AND tablename='workflow_runs'
      AND attnames && ARRAY['lease_owner_hash','lease_expires_at']::name[])) IS NOT TRUE THEN 'lease fields are included in a publication'
    WHEN (NOT EXISTS (SELECT FROM unnest(ARRAY['anon','authenticated']) AS roles(role_name),
      unnest(ARRAY['lease_owner_hash','lease_expires_at']) AS fields(col)
      WHERE coalesce(has_column_privilege(role_name,'public.workflow_runs',col,'SELECT,INSERT,UPDATE,REFERENCES'),true))) IS NOT TRUE THEN 'browser role has access to lease fields'
    WHEN failed_rpcs <> '' THEN 'required backtest RPC missing or has unexpected grants: ' || failed_rpcs
    WHEN (EXISTS (SELECT FROM storage.buckets WHERE id='backtest-history' AND NOT public AND file_size_limit=16777216)) IS NOT TRUE THEN 'private backtest bucket or its size limit does not match'
  END
  FROM (SELECT (
      SELECT coalesce(string_agg(
        rpc.signature || CASE WHEN p.oid IS NULL THEN ' (missing)' ELSE ' (grants)' END,
        ', ' ORDER BY rpc.signature),'') FROM (VALUES
        ('public.open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer)'),
        ('public.open_direct_backtest(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean)'),
        ('public.renew_direct_backtest(uuid,uuid)'),
        ('public.finish_direct_backtest(uuid,uuid,uuid,uuid,text,text,jsonb)'),
        ('public.recover_direct_backtests()'), ('public.complete_direct_backtest_report(uuid,uuid,timestamptz)'),
        ('public.finish_direct_backtest_journal(uuid,uuid,uuid,uuid,text,text,jsonb,uuid,jsonb,integer)'),
        ('public.claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,uuid)'),
        ('public.publish_backtest_history_pack(uuid,uuid,uuid,integer,uuid,timestamptz,uuid)'),
        ('public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean)'),
        ('public.recover_abandoned_direct_history()'), ('public.expire_backtest_history_archives()'),
        ('public.clear_backtest_journal(uuid,uuid,uuid)'),
        ('public.confirm_backtest_journal_cleanup(uuid,uuid,integer,timestamptz,boolean)'),
        ('public.backtest_journal_is_readable(uuid,uuid,uuid,uuid)'),
        ('public.page_backtest_history_packs(uuid,uuid,uuid,uuid,boolean,boolean,timestamptz,timestamptz,timestamptz,timestamptz,integer,integer)'),
        ('public.locate_backtest_history_pack(uuid,uuid,uuid,integer)'),
        ('public.list_backtest_archive_parent_v2(uuid,uuid,uuid,text,boolean,timestamptz,timestamptz,timestamptz,uuid)')
      ) AS rpc(signature)
      LEFT JOIN pg_proc p ON p.oid=to_regprocedure(rpc.signature)
      WHERE p.oid IS NULL OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
        OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')) AS failed_rpcs) checks;
$$;
REVOKE ALL ON FUNCTION public.backtest_history_retirement_issue() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.backtest_history_retirement_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT public.backtest_history_retirement_issue() IS NULL;
$$;
REVOKE ALL ON FUNCTION public.backtest_history_retirement_ready() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.backtest_history_retirement_ready() TO service_role;

DO $$
DECLARE issue text := public.backtest_history_retirement_issue();
BEGIN
  IF issue IS NOT NULL THEN
    RAISE EXCEPTION 'Final backtest history retirement contract failed: %', issue;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
END
$backtest_retirement$;

COMMIT;
