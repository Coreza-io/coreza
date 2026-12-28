BEGIN;

INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('backtest-history', 'backtest-history', false, 16777216)
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit;
CREATE POLICY backtest_history_service_only ON storage.objects AS RESTRICTIVE FOR ALL TO anon, authenticated
  USING (bucket_id <> 'backtest-history') WITH CHECK (bucket_id <> 'backtest-history');

-- Keep tombstones and object claims across workflow/user deletion for Storage reconciliation.
CREATE TABLE public.backtest_history_archives (
  run_id uuid PRIMARY KEY,
  workflow_id uuid NOT NULL,
  user_id uuid NOT NULL,
  generation uuid NOT NULL,
  spool_id uuid NOT NULL,
  format_version smallint NOT NULL DEFAULT 1 CHECK (format_version IN (1,2)),
  transport text NOT NULL DEFAULT 'journal' CHECK (transport IN ('journal','direct')),
  raw_archived_bytes bigint NOT NULL DEFAULT 0,
  stored_archived_bytes bigint NOT NULL DEFAULT 0,
  capture_state text NOT NULL DEFAULT 'capturing' CHECK (capture_state IN ('capturing','complete','incomplete','failed')),
  source_events integer CHECK (source_events >= 0),
  -- Expected archive coverage is the durable prefix, including for incomplete runs.
  expected_events integer CHECK (expected_events >= 0),
  expected_segments integer CHECK (expected_segments >= 0),
  archived_events integer NOT NULL DEFAULT 0,
  archived_segments integer NOT NULL DEFAULT 0,
  archived_objects integer NOT NULL DEFAULT 0,
  archive_error boolean NOT NULL DEFAULT false,
  quota_blocked boolean NOT NULL DEFAULT false,
  admission_held_bytes bigint NOT NULL DEFAULT 0 CHECK (admission_held_bytes >= 0),
  archive_attempts integer NOT NULL DEFAULT 0,
  archive_retry_at timestamptz,
  local_missing boolean NOT NULL DEFAULT false,
  storage_verified_at timestamptz,
  archived_at timestamptz,
  discarded_at timestamptz,
  retention_days integer,
  expires_at timestamptz,
  expired_at timestamptz,
  local_removed boolean NOT NULL DEFAULT false,
  UNIQUE (run_id, generation)
);

CREATE INDEX backtest_history_pending_local_cleanup ON public.backtest_history_archives (spool_id, run_id)
  WHERE NOT local_removed AND (discarded_at IS NOT NULL OR archived_at IS NOT NULL);
CREATE INDEX backtest_history_expires ON public.backtest_history_archives (expires_at,run_id)
  WHERE discarded_at IS NULL AND expires_at IS NOT NULL;
CREATE INDEX backtest_history_pending_archive ON public.backtest_history_archives (spool_id, run_id)
  WHERE transport='journal' AND discarded_at IS NULL AND archived_at IS NULL AND NOT local_missing;

CREATE TABLE public.backtest_history_archive_segments (
  run_id uuid NOT NULL,
  generation uuid NOT NULL,
  segment_index integer NOT NULL CHECK (segment_index >= 0),
  segment_id uuid NOT NULL,
  first_sequence integer NOT NULL CHECK (first_sequence >= 0),
  event_count integer NOT NULL CHECK (event_count > 0),
  object_bytes integer NOT NULL CHECK (object_bytes BETWEEN 1 AND 16777216),
  object_hash text NOT NULL CHECK (object_hash ~ '^[0-9a-f]{64}$'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  directory jsonb,
  raw_bytes integer,
  started_min timestamptz,
  started_max timestamptz,
  bar_min timestamptz,
  bar_max timestamptz,
  object_key text NOT NULL UNIQUE,
  claim_token uuid NOT NULL,
  claim_until timestamptz NOT NULL,
  published boolean NOT NULL DEFAULT false,
  cleanup_after timestamptz,
  cleaned_at timestamptz,
  cleanup_attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, generation, segment_index),
  FOREIGN KEY (run_id, generation) REFERENCES public.backtest_history_archives (run_id, generation)
);
CREATE INDEX backtest_history_archive_cleanup ON public.backtest_history_archive_segments (cleanup_after)
  WHERE cleanup_after IS NOT NULL;

CREATE TABLE public.backtest_history_archive_events (
  run_id uuid NOT NULL,
  generation uuid NOT NULL,
  segment_index integer NOT NULL,
  sequence integer NOT NULL CHECK (sequence >= 0),
  id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('success','failed','cancelled')),
  started_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL,
  bar_time timestamptz NOT NULL,
  bar_index integer NOT NULL,
  bar_symbol text NOT NULL,
  PRIMARY KEY (run_id, generation, id),
  UNIQUE (run_id, generation, sequence),
  FOREIGN KEY (run_id, generation, segment_index)
    REFERENCES public.backtest_history_archive_segments (run_id, generation, segment_index)
);
CREATE INDEX backtest_history_archive_started ON public.backtest_history_archive_events (run_id, generation, started_at, id);
CREATE INDEX backtest_history_archive_bar ON public.backtest_history_archive_events (run_id, generation, bar_time, id);
CREATE INDEX backtest_history_archive_symbol ON public.backtest_history_archive_events (run_id, generation, bar_symbol, bar_time, id);
CREATE INDEX backtest_history_archive_event_segment ON public.backtest_history_archive_events (run_id, generation, segment_index);

CREATE INDEX backtest_history_packs_started_min ON public.backtest_history_archive_segments (run_id,generation,started_min,segment_index) WHERE published AND directory IS NOT NULL;
CREATE INDEX backtest_history_packs_started_max ON public.backtest_history_archive_segments (run_id,generation,started_max DESC,segment_index) WHERE published AND directory IS NOT NULL;
CREATE INDEX backtest_history_packs_bar_min ON public.backtest_history_archive_segments (run_id,generation,bar_min,segment_index) WHERE published AND directory IS NOT NULL;
CREATE INDEX backtest_history_packs_bar_max ON public.backtest_history_archive_segments (run_id,generation,bar_max DESC,segment_index) WHERE published AND directory IS NOT NULL;

-- Object charges survive until verified removal. Admission holds cover unused capacity.
CREATE TABLE public.backtest_history_archive_usage (
  user_id uuid PRIMARY KEY,
  reserved_bytes bigint NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  admission_bytes bigint NOT NULL DEFAULT 0 CHECK (admission_bytes >= 0)
);
ALTER TABLE public.backtest_history_archive_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.backtest_history_archive_usage FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.backtest_history_archives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.backtest_history_archive_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.backtest_history_archive_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.backtest_history_archives, public.backtest_history_archive_segments,
  public.backtest_history_archive_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.backtest_history_archives, public.backtest_history_archive_segments,
  public.backtest_history_archive_events TO service_role;

-- Lifecycle updates already hold the run row before taking the tenant usage row.
CREATE FUNCTION public.release_backtest_history_admission() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NEW.admission_held_bytes>0 AND (NEW.discarded_at IS NOT NULL OR NEW.archived_at IS NOT NULL OR NEW.local_missing) THEN
    UPDATE public.backtest_history_archive_usage SET admission_bytes=admission_bytes-NEW.admission_held_bytes
      WHERE user_id=NEW.user_id;
    NEW.admission_held_bytes := 0;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.release_backtest_history_admission() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER release_backtest_history_admission BEFORE UPDATE OF archived_at,discarded_at,local_missing
  ON public.backtest_history_archives FOR EACH ROW EXECUTE FUNCTION public.release_backtest_history_admission();

CREATE FUNCTION public.open_direct_backtest_journal(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_owner_token uuid,
  p_revision bigint, p_name text, p_nodes jsonb, p_edges jsonb, p_clusters jsonb, p_bar_history boolean,
  p_generation uuid, p_spool_id uuid
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE scope jsonb;
BEGIN
  IF p_bar_history IS DISTINCT FROM true THEN RAISE EXCEPTION 'Journal activation requires history' USING ERRCODE='22023'; END IF;
  scope := public.open_direct_backtest(p_run_id, p_workflow_id, p_user_id, p_owner_token,
    p_revision, p_name, p_nodes, p_edges, p_clusters, p_bar_history) || '{"historyJournal":true}'::jsonb;
  UPDATE public.workflow_runs SET scope_snapshot = scope WHERE id = p_run_id;
  INSERT INTO public.backtest_history_archives (run_id,workflow_id,user_id,generation,spool_id)
    VALUES (p_run_id,p_workflow_id,p_user_id,p_generation,p_spool_id);
  RETURN scope;
END $$;

CREATE FUNCTION public.finish_direct_backtest_journal(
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
    OR (h.format_version=2 AND p_seal->>'state'='complete' AND source_count IS DISTINCT FROM (p_seal->>'events')::integer)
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

-- The spool uses this after lease recovery or an unconfirmed finalization. It cannot change execution status.
CREATE FUNCTION public.reconcile_backtest_journal(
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
    capture_state=CASE WHEN p_complete AND (format_version=1 OR p_source_events=p_events) THEN 'complete'
      WHEN p_events=0 THEN 'failed' ELSE 'incomplete' END,
    source_events=coalesce(p_source_events,source_events), expected_events=p_events, expected_segments=p_segments,
    archived_at=CASE WHEN p_segments=0 AND p_events=0 THEN clock_timestamp() END,
    expires_at=coalesce(expires_at,clock_timestamp()+make_interval(days => retention_days))
    WHERE run_id=p_run_id AND generation=p_generation AND spool_id=p_spool_id AND discarded_at IS NULL
      AND (source_events IS NULL OR p_source_events IS NULL OR source_events=p_source_events)
      AND expected_events IS NULL AND archived_events=0;
  RETURN FOUND;
END $$;

CREATE FUNCTION public.claim_backtest_history_segment(
  p_run_id uuid, p_generation uuid, p_spool_id uuid, p_segment jsonb, p_claim uuid
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE h public.backtest_history_archives; s public.backtest_history_archive_segments;
  segment_index integer := (p_segment->>'index')::integer;
  segment_id uuid := (p_segment->>'id')::uuid;
  first_sequence integer := (p_segment->>'first')::integer;
  event_count integer := (p_segment->>'count')::integer;
BEGIN
  SELECT * INTO h FROM public.backtest_history_archives WHERE run_id=p_run_id AND generation=p_generation
    AND spool_id=p_spool_id FOR UPDATE;
  IF NOT FOUND OR h.format_version<>1 OR h.discarded_at IS NOT NULL OR h.expires_at<=clock_timestamp() OR h.capture_state='capturing' OR h.expected_events IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO s FROM public.backtest_history_archive_segments b WHERE b.run_id=p_run_id AND b.generation=p_generation
    AND b.segment_index=(p_segment->>'index')::integer;
  IF FOUND THEN
    IF (s.segment_id,s.first_sequence,s.event_count,s.object_bytes,s.object_hash,s.payload_hash) IS DISTINCT FROM
      (segment_id,first_sequence,event_count,(p_segment->>'bytes')::integer,p_segment->>'hash',p_segment->>'payloadHash') THEN
      RAISE EXCEPTION 'Conflicting archived segment identity' USING ERRCODE='23505';
    END IF;
    IF s.published THEN RETURN 'published'; END IF;
    IF s.claim_token<>p_claim AND s.claim_until>clock_timestamp() THEN RETURN NULL; END IF;
  END IF;
  IF segment_index<>h.archived_segments OR first_sequence<>h.archived_events
    OR segment_index>=h.expected_segments OR first_sequence::bigint+event_count>h.expected_events
    OR (segment_index+1=h.expected_segments) IS DISTINCT FROM (first_sequence::bigint+event_count=h.expected_events) THEN
    RAISE EXCEPTION 'Backtest archive segment is outside the expected range' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.backtest_history_archive_segments (
    run_id,generation,segment_index,segment_id,first_sequence,event_count,object_bytes,object_hash,payload_hash,
    object_key,claim_token,claim_until
  ) VALUES (
    p_run_id,p_generation,segment_index,segment_id,first_sequence,event_count,(p_segment->>'bytes')::integer,
    p_segment->>'hash',p_segment->>'payloadHash',
    h.user_id::text||'/'||p_run_id::text||'/'||p_generation::text||'/'||segment_id::text||'.ndjson',
    p_claim,clock_timestamp()+interval '2 minutes'
  ) ON CONFLICT ON CONSTRAINT backtest_history_archive_segments_pkey DO UPDATE
    SET claim_token=EXCLUDED.claim_token, claim_until=EXCLUDED.claim_until;
  RETURN h.user_id::text||'/'||p_run_id::text||'/'||p_generation::text||'/'||segment_id::text||'.ndjson';
END $$;

CREATE FUNCTION public.publish_backtest_history_segment(
  p_run_id uuid, p_generation uuid, p_spool_id uuid, p_index integer, p_claim uuid, p_events jsonb, p_verified_at timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE h public.backtest_history_archives; s public.backtest_history_archive_segments; checked integer;
BEGIN
  SELECT * INTO h FROM public.backtest_history_archives WHERE run_id=p_run_id AND generation=p_generation
    AND spool_id=p_spool_id FOR UPDATE;
  IF NOT FOUND OR h.format_version<>1 OR h.discarded_at IS NOT NULL OR h.expires_at<=clock_timestamp() THEN RETURN false; END IF;
  SELECT * INTO s FROM public.backtest_history_archive_segments WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
  IF NOT FOUND OR s.claim_token<>p_claim THEN RETURN false; END IF;
  IF s.published THEN RETURN true; END IF;
  IF s.claim_until<=clock_timestamp() OR s.segment_index<>h.archived_segments OR s.first_sequence<>h.archived_events
    OR jsonb_array_length(p_events) IS DISTINCT FROM s.event_count THEN RETURN false; END IF;
  INSERT INTO public.backtest_history_archive_events
    (run_id,generation,segment_index,sequence,id,status,started_at,completed_at,bar_time,bar_index,bar_symbol)
    SELECT p_run_id,p_generation,p_index,e.sequence,e.id,e.status,e.started_at,e.completed_at,e.bar_time,e.bar_index,e.bar_symbol
      FROM jsonb_to_recordset(p_events) AS e(sequence integer,id uuid,status text,started_at timestamptz,
        completed_at timestamptz,bar_time timestamptz,bar_index integer,bar_symbol text)
      WHERE e.sequence>=s.first_sequence AND e.sequence<s.first_sequence::bigint+s.event_count;
  GET DIAGNOSTICS checked = ROW_COUNT;
  IF checked<>s.event_count THEN RAISE EXCEPTION 'Backtest archive index did not cover the segment' USING ERRCODE='22023'; END IF;
  UPDATE public.backtest_history_archive_segments SET published=true
    WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
  UPDATE public.backtest_history_archives SET archived_events=archived_events+s.event_count,
    archived_segments=archived_segments+1, archived_objects=archived_objects+1, archive_error=false, archive_attempts=0, archive_retry_at=NULL, local_missing=false,
    storage_verified_at=least(p_verified_at, clock_timestamp()),
    archived_at=CASE WHEN archived_segments+1=expected_segments AND archived_events+s.event_count=expected_events
      THEN clock_timestamp() END
    WHERE run_id=p_run_id;
  RETURN true;
END $$;

CREATE FUNCTION public.backtest_journal_archive_progress(
  p_run_id uuid, p_generation uuid, p_spool_id uuid, p_local_removed boolean, p_failed boolean, p_missing boolean,
  p_quota_blocked boolean DEFAULT false
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
  UPDATE public.backtest_history_archives SET local_removed=local_removed OR p_local_removed,
    archive_error=discarded_at IS NULL AND archived_at IS NULL AND p_failed,
    quota_blocked=discarded_at IS NULL AND archived_at IS NULL AND p_quota_blocked,
    archive_attempts=CASE WHEN discarded_at IS NULL AND p_failed THEN least(archive_attempts+1,7) ELSE 0 END,
    archive_retry_at=CASE WHEN discarded_at IS NULL AND p_quota_blocked THEN clock_timestamp()+interval '15 minutes'
      WHEN discarded_at IS NULL AND p_failed THEN
      clock_timestamp()+(least(300,5*(2^archive_attempts))+random()*5)*interval '1 second' END,
    local_missing=discarded_at IS NULL AND p_missing AND archived_at IS NULL
  WHERE run_id=p_run_id AND generation=p_generation AND spool_id=p_spool_id;
$$;

CREATE FUNCTION public.discard_backtest_journal(p_run_id uuid) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE archived bigint;
BEGIN
  UPDATE public.backtest_history_archives SET discarded_at=clock_timestamp()
    WHERE run_id=p_run_id AND discarded_at IS NULL RETURNING archived_events INTO archived;
  IF NOT FOUND THEN RETURN 0; END IF;
  UPDATE public.backtest_history_archive_segments SET cleanup_after=greatest(claim_until,clock_timestamp())+interval '2 minutes'
    WHERE run_id=p_run_id AND cleanup_after IS NULL;
  RETURN archived;
END $$;

CREATE FUNCTION public.clear_backtest_journal(p_user_id uuid, p_workflow_id uuid, p_run_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb;
BEGIN
  PERFORM 1 FROM public.users WHERE user_id=p_user_id FOR KEY SHARE;
  PERFORM 1 FROM public.workflows WHERE id=p_workflow_id AND user_id=p_user_id FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest workflow not found' USING ERRCODE='P0002'; END IF;
  result := public.clear_backtest_execution_history_batch(p_user_id,p_workflow_id,p_run_id);
  RETURN result || jsonb_build_object('deleted',(result->>'deleted')::bigint + public.discard_backtest_journal(p_run_id));
END $$;

CREATE FUNCTION public.discard_deleted_backtest_journal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM public.discard_backtest_journal(OLD.id);
  RETURN OLD;
END $$;
CREATE TRIGGER discard_deleted_backtest_journal AFTER DELETE ON public.workflow_runs
  FOR EACH ROW WHEN (OLD.scope_snapshot->>'historyJournal'='true') EXECUTE FUNCTION public.discard_deleted_backtest_journal();

CREATE FUNCTION public.confirm_backtest_journal_cleanup(
  p_run_id uuid,p_generation uuid,p_index integer,p_cleanup_after timestamptz,p_removed boolean
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE freed integer; prior_removal timestamptz; legacy boolean;
BEGIN
  PERFORM 1 FROM public.backtest_history_archives h WHERE h.run_id=p_run_id AND h.generation=p_generation
    AND (h.discarded_at IS NOT NULL OR (h.transport='direct' AND h.capture_state<>'capturing' AND EXISTS (
      SELECT 1 FROM public.backtest_history_archive_segments s WHERE s.run_id=h.run_id
        AND s.generation=h.generation AND s.segment_index=p_index AND NOT s.published AND s.cleanup_after IS NOT NULL
    ))) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  -- A confirmation applies to the scheduled attempt the worker actually observed.
  SELECT s.cleaned_at,s.directory IS NULL INTO prior_removal,legacy FROM public.backtest_history_archive_segments s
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
    IF legacy THEN
      DELETE FROM public.backtest_history_archive_events WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
    END IF;
    UPDATE public.backtest_history_archive_segments
      SET cleanup_after=clock_timestamp()+interval '1 day',cleaned_at=clock_timestamp(),cleanup_attempts=0
      WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
    RETURN;
  END IF;
  -- After the second verified absence, only the run tombstone is needed to fence publication.
  DELETE FROM public.backtest_history_archive_segments
    WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index
    RETURNING CASE WHEN directory IS NOT NULL THEN object_bytes END INTO freed;
  IF freed IS NOT NULL THEN
    UPDATE public.backtest_history_archive_usage SET reserved_bytes=reserved_bytes-freed
      WHERE user_id=(SELECT user_id FROM public.backtest_history_archives WHERE run_id=p_run_id);
  END IF;
END $$;

-- Use one database snapshot for authorization, the clear marker, and each page.
CREATE FUNCTION public.list_backtest_journal_history(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_status text, p_ascending boolean,
  p_date_from timestamptz, p_date_to timestamptz, p_bar_symbol text, p_bar_from timestamptz, p_bar_to timestamptz,
  p_hide_warmup boolean, p_after_time timestamptz, p_after_id uuid
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE
  bar_filter boolean := p_bar_symbol IS NOT NULL OR p_bar_from IS NOT NULL OR p_bar_to IS NOT NULL;
  time_column text := CASE WHEN bar_filter THEN 'bar_time' ELSE 'started_at' END;
  sort_order text := CASE WHEN p_ascending THEN 'ASC' ELSE 'DESC' END;
  cursor_op text := CASE WHEN p_ascending THEN '>' ELSE '<' END;
  rows jsonb;
BEGIN
  EXECUTE format($query$
    WITH owned AS MATERIALIZED (
      SELECT h.generation,(h.discarded_at IS NULL AND coalesce(h.expires_at>statement_timestamp(),true)) AS readable,r.id,r.workflow_id,r.initiated_by,r.status,r.execution_id,
        r.started_at,r.completed_at,r.error_message,r.node_count,r.edge_count
      FROM public.backtest_history_archives h
      JOIN public.workflow_runs r ON (r.id,r.workflow_id,r.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
      JOIN public.workflows w ON w.id=h.workflow_id AND w.user_id=h.user_id
      WHERE h.run_id=$1 AND h.workflow_id=$2 AND h.user_id=$3
    ), candidates AS (
      SELECT e.id,e.%1$I AS sort_time,to_jsonb(e)-'run_id'-'generation'-'sequence'-'segment_index' ||
        jsonb_build_object('workflow_id',o.workflow_id,'initiated_by',o.initiated_by,'parent_run_id',o.id,
          'execution_id',NULL,'error_message',NULL,'node_count',NULL,'edge_count',NULL,'execution_mode',NULL,'bar_history',NULL) AS item
      FROM owned o
      CROSS JOIN LATERAL (
        SELECT e.* FROM public.backtest_history_archive_events e
        WHERE e.run_id=$1 AND e.generation=o.generation AND o.readable
          AND ($4 IS NULL OR e.status=$4) AND ($5 IS NULL OR e.started_at>=$5)
          AND ($6 IS NULL OR e.started_at<$6) AND ($7 IS NULL OR e.bar_symbol=$7)
          AND ($8 IS NULL OR e.bar_time>=$8) AND ($9 IS NULL OR e.bar_time<=$9)
          AND (NOT $10 OR e.bar_index>=0) AND ($11 IS NULL OR (e.%1$I,e.id) %2$s ($11,$12))
        ORDER BY e.%1$I %3$s,e.id %3$s LIMIT 20
      ) e
      UNION ALL
      SELECT o.id,o.started_at,to_jsonb(o)-'generation'-'readable' ||
        jsonb_build_object('parent_run_id',NULL,'bar_symbol',NULL,'bar_time',NULL,
          'bar_index',NULL,'execution_mode','backtest','bar_history',true)
      FROM owned o
      WHERE NOT $13 AND o.readable AND o.started_at IS NOT NULL
        AND ($4 IS NULL OR o.status=$4) AND ($5 IS NULL OR o.started_at>=$5)
        AND ($6 IS NULL OR o.started_at<$6) AND ($11 IS NULL OR (o.started_at,o.id) %2$s ($11,$12))
    )
    SELECT CASE WHEN EXISTS (SELECT 1 FROM owned) THEN COALESCE((
      SELECT jsonb_agg(item ORDER BY sort_time %3$s,id %3$s)
      FROM (SELECT * FROM candidates ORDER BY sort_time %3$s,id %3$s LIMIT 20) page
    ), '[]'::jsonb) END
  $query$, time_column, cursor_op, sort_order)
  INTO rows USING p_run_id,p_workflow_id,p_user_id,nullif(p_status,'all'),p_date_from,p_date_to,p_bar_symbol,
    p_bar_from,p_bar_to,p_hide_warmup,p_after_time,p_after_id,bar_filter;
  RETURN rows;
END $$;

CREATE FUNCTION public.locate_backtest_journal_event(p_run_id uuid,p_workflow_id uuid,p_user_id uuid,p_event_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT jsonb_build_object('event',to_jsonb(e),'segment',to_jsonb(s)-'claim_token')
  FROM public.backtest_history_archives h
  JOIN public.workflow_runs r ON (r.id,r.workflow_id,r.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
  JOIN public.workflows w ON w.id=h.workflow_id AND w.user_id=h.user_id
  JOIN public.backtest_history_archive_events e ON (e.run_id,e.generation)=(h.run_id,h.generation)
  JOIN public.backtest_history_archive_segments s ON (s.run_id,s.generation,s.segment_index)=(e.run_id,e.generation,e.segment_index)
  WHERE h.run_id=p_run_id AND h.workflow_id=p_workflow_id AND h.user_id=p_user_id
    AND h.discarded_at IS NULL AND (h.expires_at IS NULL OR h.expires_at>statement_timestamp()) AND e.id=p_event_id AND s.published;
$$;

CREATE FUNCTION public.backtest_journal_is_readable(p_run_id uuid,p_workflow_id uuid,p_user_id uuid,p_generation uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.backtest_history_archives h
    JOIN public.workflow_runs r ON (r.id,r.workflow_id,r.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
    JOIN public.workflows w ON w.id=h.workflow_id AND w.user_id=h.user_id
    WHERE h.run_id=p_run_id AND h.workflow_id=p_workflow_id AND h.user_id=p_user_id
      AND h.generation=p_generation AND h.discarded_at IS NULL
      AND (h.expires_at IS NULL OR h.expires_at>statement_timestamp())
  );
$$;

REVOKE ALL ON FUNCTION
  public.open_direct_backtest_journal(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid),
  public.finish_direct_backtest_journal(uuid,uuid,uuid,uuid,text,text,jsonb,uuid,jsonb,integer),
  public.reconcile_backtest_journal(uuid,uuid,uuid,integer,integer,boolean,integer),
  public.claim_backtest_history_segment(uuid,uuid,uuid,jsonb,uuid),
  public.publish_backtest_history_segment(uuid,uuid,uuid,integer,uuid,jsonb,timestamptz),
  public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean,boolean),
  public.clear_backtest_journal(uuid,uuid,uuid),
  public.confirm_backtest_journal_cleanup(uuid,uuid,integer,timestamptz,boolean),
  public.list_backtest_journal_history(uuid,uuid,uuid,text,boolean,timestamptz,timestamptz,text,timestamptz,timestamptz,boolean,timestamptz,uuid),
  public.locate_backtest_journal_event(uuid,uuid,uuid,uuid), public.backtest_journal_is_readable(uuid,uuid,uuid,uuid),
  public.discard_backtest_journal(uuid), public.discard_deleted_backtest_journal()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.open_direct_backtest_journal(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid),
  public.finish_direct_backtest_journal(uuid,uuid,uuid,uuid,text,text,jsonb,uuid,jsonb,integer),
  public.reconcile_backtest_journal(uuid,uuid,uuid,integer,integer,boolean,integer),
  public.claim_backtest_history_segment(uuid,uuid,uuid,jsonb,uuid),
  public.publish_backtest_history_segment(uuid,uuid,uuid,integer,uuid,jsonb,timestamptz),
  public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean,boolean),
  public.clear_backtest_journal(uuid,uuid,uuid),
  public.confirm_backtest_journal_cleanup(uuid,uuid,integer,timestamptz,boolean),
  public.list_backtest_journal_history(uuid,uuid,uuid,text,boolean,timestamptz,timestamptz,text,timestamptz,timestamptz,boolean,timestamptz,uuid),
  public.locate_backtest_journal_event(uuid,uuid,uuid,uuid), public.backtest_journal_is_readable(uuid,uuid,uuid,uuid)
  TO service_role;

CREATE FUNCTION public.open_direct_backtest_archive_v2(
  p_run_id uuid, p_workflow_id uuid, p_user_id uuid, p_owner_token uuid,
  p_revision bigint, p_name text, p_nodes jsonb, p_edges jsonb, p_clusters jsonb, p_bar_history boolean,
  p_generation uuid, p_spool_id uuid, p_direct boolean, p_retention_days integer,
  p_quota bigint, p_admission_bytes bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE scope jsonb;
BEGIN
  IF p_retention_days IS NOT NULL AND p_retention_days NOT BETWEEN 1 AND 3650 THEN
    RAISE EXCEPTION 'Invalid archive retention window' USING ERRCODE='22023';
  END IF;
  IF p_quota IS NULL OR p_admission_bytes IS NULL OR p_admission_bytes<1 OR p_admission_bytes>p_quota THEN
    RAISE EXCEPTION 'Invalid backtest archive admission limit' USING ERRCODE='22023';
  END IF;
  scope := public.open_direct_backtest_journal(p_run_id,p_workflow_id,p_user_id,p_owner_token,
    p_revision,p_name,p_nodes,p_edges,p_clusters,p_bar_history,p_generation,p_spool_id);
  UPDATE public.backtest_history_archives SET format_version=2,
    transport=CASE WHEN p_direct THEN 'direct' ELSE 'journal' END,local_removed=p_direct,
    retention_days=p_retention_days,admission_held_bytes=p_admission_bytes WHERE run_id=p_run_id;
  INSERT INTO public.backtest_history_archive_usage (user_id) VALUES (p_user_id) ON CONFLICT DO NOTHING;
  UPDATE public.backtest_history_archive_usage SET admission_bytes=admission_bytes+p_admission_bytes
    WHERE user_id=p_user_id AND reserved_bytes<=p_quota-admission_bytes-p_admission_bytes;
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest archive user byte quota exceeded' USING ERRCODE='P1025'; END IF;
  RETURN scope;
END $$;

CREATE FUNCTION public.claim_backtest_history_pack(
  p_run_id uuid,p_generation uuid,p_spool_id uuid,p_segment jsonb,p_claim uuid,p_quota bigint,p_owner_token uuid DEFAULT NULL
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
  covered bigint;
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
      SELECT 1 FROM public.direct_backtest_leases WHERE run_id=p_run_id
        AND owner_token=p_owner_token AND expires_at>clock_timestamp()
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
    OR n IS NULL OR n NOT BETWEEN 1 AND 4096 OR p_quota IS NULL OR p_quota<1
    OR (h.transport='journal' AND (idx+blocks>h.expected_segments OR first_seq::bigint+n>h.expected_events
       OR (idx+blocks=h.expected_segments) IS DISTINCT FROM (first_seq::bigint+n=h.expected_events)))
  THEN RAISE EXCEPTION 'Backtest archive pack is outside its limits' USING ERRCODE='22023'; END IF;

  covered := least(h.admission_held_bytes,b);
  INSERT INTO public.backtest_history_archive_usage (user_id) VALUES (h.user_id) ON CONFLICT DO NOTHING;
  UPDATE public.backtest_history_archive_usage SET reserved_bytes=reserved_bytes+b,admission_bytes=admission_bytes-covered
    WHERE user_id=h.user_id AND reserved_bytes<=p_quota-admission_bytes-(b-covered);
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest archive user byte quota exceeded' USING ERRCODE='P1025'; END IF;
  UPDATE public.backtest_history_archives SET admission_held_bytes=admission_held_bytes-covered,
    source_events=coalesce(source_events,source_count) WHERE run_id=p_run_id;
  key := h.user_id::text||'/'||p_run_id::text||'/'||p_generation::text||'/'||sid::text||'.pack';
  INSERT INTO public.backtest_history_archive_segments (run_id,generation,segment_index,segment_id,
    first_sequence,event_count,object_bytes,object_hash,payload_hash,directory,raw_bytes,
    started_min,started_max,bar_min,bar_max,object_key,claim_token,claim_until)
  VALUES (p_run_id,p_generation,idx,sid,first_seq,n,b,p_segment->>'hash',dir->'index'->>'rawHash',dir,raw,
    (dir->>'startedMin')::timestamptz,(dir->>'startedMax')::timestamptz,
    (dir->>'barMin')::timestamptz,(dir->>'barMax')::timestamptz,key,p_claim,clock_timestamp()+interval '2 minutes');
  RETURN key;
END $$;

CREATE FUNCTION public.publish_backtest_history_pack(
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
    SELECT 1 FROM public.direct_backtest_leases WHERE run_id=p_run_id
      AND owner_token=p_owner_token AND expires_at>clock_timestamp()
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
    stored_archived_bytes=stored_archived_bytes+s.object_bytes,archive_error=false,quota_blocked=false,
    archive_attempts=0,archive_retry_at=NULL,local_missing=false,
    storage_verified_at=least(p_verified_at,clock_timestamp()),
    archived_at=CASE WHEN archived_segments+blocks=expected_segments AND archived_events+s.event_count=expected_events
      THEN clock_timestamp() END
    WHERE run_id=p_run_id;
  RETURN true;
END $$;

-- Archive headers are service-only. Indexed bounds prune the scan and supply a safe stopping point.
CREATE FUNCTION public.page_backtest_history_packs(
  p_run_id uuid,p_workflow_id uuid,p_user_id uuid,p_bar boolean,p_ascending boolean,
  p_from timestamptz,p_to timestamptz,p_after timestamptz,p_cursor_time timestamptz,p_cursor_index integer,p_through integer
) RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path='' AS $$
DECLARE
  lo text := CASE WHEN p_bar THEN 'bar_min' ELSE 'started_min' END;
  hi text := CASE WHEN p_bar THEN 'bar_max' ELSE 'started_max' END;
  boundary text := CASE WHEN p_ascending THEN lo ELSE hi END;
  direction text := CASE WHEN p_ascending THEN 'ASC' ELSE 'DESC' END;
  op text := CASE WHEN p_ascending THEN '>' ELSE '<' END;
  rows jsonb;
BEGIN
  EXECUTE format($query$
    WITH allowed AS MATERIALIZED (
      SELECT h.generation,(h.discarded_at IS NULL AND coalesce(h.expires_at>statement_timestamp(),true)) AS readable
      FROM public.backtest_history_archives h
      JOIN public.workflow_runs r ON (r.id,r.workflow_id,r.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
      JOIN public.workflows w ON w.id=h.workflow_id AND w.user_id=h.user_id
      WHERE h.run_id=$1 AND h.workflow_id=$2 AND h.user_id=$3 AND h.format_version=2
    )
    SELECT CASE WHEN EXISTS (SELECT 1 FROM allowed) THEN coalesce((
      SELECT jsonb_agg(to_jsonb(s) ORDER BY bound %4$s,segment_index %4$s)
      FROM (
        SELECT s.segment_index,s.first_sequence,s.event_count,s.object_bytes,s.object_key,s.directory,s.%3$I AS bound
        FROM allowed a JOIN public.backtest_history_archive_segments s ON s.run_id=$1 AND s.generation=a.generation
        WHERE a.readable AND s.published AND s.directory IS NOT NULL
          AND ($4 IS NULL OR s.%2$I >= $4) AND ($5 IS NULL OR s.%1$I <= $5)
          AND ($6 IS NULL OR (CASE WHEN $7 THEN s.%2$I >= $6 ELSE s.%1$I <= $6 END))
          AND s.segment_index<$10 AND ($8 IS NULL OR (s.%3$I,s.segment_index) %5$s ($8,$9))
        ORDER BY bound %4$s,s.segment_index %4$s LIMIT 9
      ) s
    ),'[]'::jsonb) END
  $query$, lo,hi,boundary,direction,op)
  INTO rows USING p_run_id,p_workflow_id,p_user_id,p_from,p_to,p_after,p_ascending,p_cursor_time,p_cursor_index,p_through;
  RETURN rows;
END $$;

CREATE FUNCTION public.locate_backtest_history_pack(p_run_id uuid,p_workflow_id uuid,p_user_id uuid,p_sequence integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT jsonb_build_object('segment_index',s.segment_index,'first_sequence',s.first_sequence,'event_count',s.event_count,
    'object_bytes',s.object_bytes,'object_key',s.object_key,'directory',s.directory,'generation',s.generation)
  FROM public.backtest_history_archives h
  JOIN public.workflow_runs r ON (r.id,r.workflow_id,r.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
  JOIN public.workflows w ON w.id=h.workflow_id AND w.user_id=h.user_id
  JOIN public.backtest_history_archive_segments s ON (s.run_id,s.generation)=(h.run_id,h.generation)
  WHERE h.run_id=p_run_id AND h.workflow_id=p_workflow_id AND h.user_id=p_user_id AND h.format_version=2
    AND h.discarded_at IS NULL AND (h.expires_at IS NULL OR h.expires_at>statement_timestamp())
    AND s.published AND s.directory IS NOT NULL
    AND s.first_sequence<=p_sequence AND s.first_sequence+s.event_count>p_sequence
  ORDER BY s.first_sequence DESC LIMIT 1;
$$;

CREATE INDEX backtest_history_packs_sequence ON public.backtest_history_archive_segments (run_id,generation,first_sequence)
  WHERE published AND directory IS NOT NULL;

REVOKE ALL ON FUNCTION public.open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer,bigint,bigint),
  public.claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,bigint,uuid),
  public.publish_backtest_history_pack(uuid,uuid,uuid,integer,uuid,timestamptz,uuid),
  public.page_backtest_history_packs(uuid,uuid,uuid,boolean,boolean,timestamptz,timestamptz,timestamptz,timestamptz,integer,integer),
  public.locate_backtest_history_pack(uuid,uuid,uuid,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer,bigint,bigint),
  public.claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,bigint,uuid),
  public.publish_backtest_history_pack(uuid,uuid,uuid,integer,uuid,timestamptz,uuid),
  public.page_backtest_history_packs(uuid,uuid,uuid,boolean,boolean,timestamptz,timestamptz,timestamptz,timestamptz,integer,integer),
  public.locate_backtest_history_pack(uuid,uuid,uuid,integer) TO service_role;

-- A lost direct producer cannot replay its in-memory capture. Preserve the published prefix.
CREATE FUNCTION public.recover_abandoned_direct_history()
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
  WITH stale AS MATERIALIZED (
    SELECT h.run_id FROM public.backtest_history_archives h
    JOIN public.workflow_runs r ON r.id=h.run_id
    WHERE h.transport='direct' AND h.capture_state='capturing' AND h.discarded_at IS NULL
      AND r.status IN ('success','failed','cancelled')
    ORDER BY h.run_id LIMIT 16 FOR UPDATE OF h SKIP LOCKED
  ), recovered AS (
    UPDATE public.backtest_history_archives h SET capture_state=CASE WHEN archived_events=0 THEN 'failed' ELSE 'incomplete' END,
      expected_events=archived_events,expected_segments=archived_segments,archived_at=clock_timestamp(),
      expires_at=coalesce(expires_at,clock_timestamp()+make_interval(days => retention_days))
    FROM stale WHERE h.run_id=stale.run_id RETURNING h.run_id,h.generation
  )
  UPDATE public.backtest_history_archive_segments s SET cleanup_after=greatest(s.claim_until,clock_timestamp())+interval '2 minutes'
  FROM recovered r WHERE (s.run_id,s.generation)=(r.run_id,r.generation) AND NOT s.published AND s.cleanup_after IS NULL;
$$;
CREATE INDEX backtest_history_direct_recovery ON public.backtest_history_archives (run_id)
  WHERE transport='direct' AND capture_state='capturing' AND discarded_at IS NULL;

REVOKE ALL ON FUNCTION public.recover_abandoned_direct_history() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_abandoned_direct_history() TO service_role;

CREATE FUNCTION public.expire_backtest_history_archives()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE expired_run uuid;
BEGIN
  FOR expired_run IN SELECT run_id FROM public.backtest_history_archives
    WHERE discarded_at IS NULL AND expires_at<=clock_timestamp()
    ORDER BY expires_at,run_id LIMIT 16 FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.backtest_history_archives SET expired_at=clock_timestamp() WHERE run_id=expired_run;
    PERFORM public.discard_backtest_journal(expired_run);
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.expire_backtest_history_archives() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_backtest_history_archives() TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
