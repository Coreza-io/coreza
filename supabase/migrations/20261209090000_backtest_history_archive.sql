BEGIN;

INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('backtest-history', 'backtest-history', false, 8392704)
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
  capture_state text NOT NULL DEFAULT 'capturing' CHECK (capture_state IN ('capturing','complete','incomplete','failed')),
  expected_events integer CHECK (expected_events >= 0),
  expected_segments integer CHECK (expected_segments >= 0),
  archived_events integer NOT NULL DEFAULT 0,
  archived_segments integer NOT NULL DEFAULT 0,
  archive_error boolean NOT NULL DEFAULT false,
  local_missing boolean NOT NULL DEFAULT false,
  storage_verified_at timestamptz,
  archived_at timestamptz,
  discarded_at timestamptz,
  local_removed boolean NOT NULL DEFAULT false,
  UNIQUE (run_id, generation)
);

CREATE INDEX backtest_history_pending_local_cleanup ON public.backtest_history_archives (spool_id, discarded_at)
  WHERE discarded_at IS NOT NULL AND NOT local_removed;
CREATE INDEX backtest_history_pending_archive ON public.backtest_history_archives (spool_id, run_id)
  WHERE discarded_at IS NULL AND archived_at IS NULL AND expected_events > 0 AND NOT local_missing;

CREATE TABLE public.backtest_history_archive_segments (
  run_id uuid NOT NULL,
  generation uuid NOT NULL,
  segment_index integer NOT NULL CHECK (segment_index >= 0),
  segment_id uuid NOT NULL,
  first_sequence integer NOT NULL CHECK (first_sequence >= 0),
  event_count integer NOT NULL CHECK (event_count > 0),
  object_bytes integer NOT NULL CHECK (object_bytes BETWEEN 1 AND 8392704),
  object_hash text NOT NULL CHECK (object_hash ~ '^[0-9a-f]{64}$'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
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

ALTER TABLE public.backtest_history_archives ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.backtest_history_archive_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.backtest_history_archive_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.backtest_history_archives, public.backtest_history_archive_segments,
  public.backtest_history_archive_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.backtest_history_archives, public.backtest_history_archive_segments,
  public.backtest_history_archive_events TO service_role;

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
  p_status text, p_message text, p_result jsonb, p_generation uuid, p_seal jsonb
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE outcome text; h public.backtest_history_archives;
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
    OR (p_seal->>'lastSequence')::bigint IS DISTINCT FROM (p_seal->>'events')::bigint-1
    OR ((p_seal->>'events')::integer=0) IS DISTINCT FROM ((p_seal->>'segments')::integer=0)
  ) THEN
    RAISE EXCEPTION 'Backtest journal seal does not match its generation' USING ERRCODE='22023';
  END IF;
  IF outcome = 'success' AND p_seal->>'state' IS DISTINCT FROM 'complete' THEN
    RAISE EXCEPTION 'Successful journal capture requires a durable local seal' USING ERRCODE='22023';
  END IF;
  UPDATE public.backtest_history_archives
    SET expected_events=(p_seal->>'events')::integer, expected_segments=(p_seal->>'segments')::integer,
      capture_state=CASE WHEN p_seal IS NULL THEN 'failed'
        WHEN outcome='success' AND p_seal->>'state'='complete' THEN 'complete' ELSE 'incomplete' END,
      archived_at=CASE WHEN (p_seal->>'segments')::integer=0 AND (p_seal->>'events')::integer=0
        THEN clock_timestamp() END
    WHERE run_id=p_run_id;
  RETURN outcome;
END $$;

-- The spool uses this after lease recovery or an unconfirmed finalization. It cannot change execution status.
CREATE FUNCTION public.reconcile_backtest_journal(
  p_run_id uuid, p_generation uuid, p_spool_id uuid, p_events integer, p_segments integer
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE outcome text;
BEGIN
  SELECT p.status INTO outcome FROM public.workflow_runs p JOIN public.backtest_history_archives h
    ON (p.id,p.workflow_id,p.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
    WHERE h.run_id=p_run_id AND h.generation=p_generation AND h.spool_id=p_spool_id
      AND p.status IN ('success','failed','cancelled') FOR KEY SHARE OF p;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.backtest_history_archives SET capture_state='incomplete', expected_events=p_events, expected_segments=p_segments,
    archived_at=CASE WHEN p_segments=0 AND p_events=0 THEN clock_timestamp() END
    WHERE run_id=p_run_id AND generation=p_generation AND spool_id=p_spool_id AND discarded_at IS NULL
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
  IF NOT FOUND OR h.discarded_at IS NOT NULL OR h.capture_state='capturing' OR h.expected_events IS NULL THEN RETURN NULL; END IF;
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
  IF NOT FOUND OR h.discarded_at IS NOT NULL THEN RETURN false; END IF;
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
    archived_segments=archived_segments+1, archive_error=false, local_missing=false,
    storage_verified_at=least(p_verified_at, clock_timestamp()),
    archived_at=CASE WHEN archived_segments+1=expected_segments AND archived_events+s.event_count=expected_events
      THEN clock_timestamp() END
    WHERE run_id=p_run_id;
  RETURN true;
END $$;

CREATE FUNCTION public.backtest_journal_archive_progress(
  p_run_id uuid, p_generation uuid, p_spool_id uuid, p_local_removed boolean, p_failed boolean, p_missing boolean
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
  UPDATE public.backtest_history_archives SET local_removed=local_removed OR p_local_removed,
    archive_error=discarded_at IS NULL AND p_failed,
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
    WHERE run_id=p_run_id;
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

CREATE FUNCTION public.confirm_backtest_journal_cleanup(p_run_id uuid,p_generation uuid,p_index integer,p_removed boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM 1 FROM public.backtest_history_archives WHERE run_id=p_run_id AND generation=p_generation
    AND discarded_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT p_removed THEN
    UPDATE public.backtest_history_archive_segments SET cleanup_attempts=least(cleanup_attempts+1,10),
      cleanup_after=clock_timestamp()+(least(3600,10*(2^cleanup_attempts))+random()*10)*interval '1 second'
      WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index AND cleanup_after<=clock_timestamp();
    RETURN;
  END IF;
  DELETE FROM public.backtest_history_archive_events WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
  -- Resweep once after a grace period in case Storage committed a timed-out upload late.
  UPDATE public.backtest_history_archive_segments SET cleanup_after=CASE WHEN cleaned_at IS NULL
    THEN clock_timestamp()+interval '1 day' ELSE NULL END,cleaned_at=clock_timestamp(),cleanup_attempts=0
    WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index AND cleanup_after<=clock_timestamp();
END $$;

REVOKE ALL ON FUNCTION
  public.open_direct_backtest_journal(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid),
  public.finish_direct_backtest_journal(uuid,uuid,uuid,uuid,text,text,jsonb,uuid,jsonb),
  public.reconcile_backtest_journal(uuid,uuid,uuid,integer,integer),
  public.claim_backtest_history_segment(uuid,uuid,uuid,jsonb,uuid),
  public.publish_backtest_history_segment(uuid,uuid,uuid,integer,uuid,jsonb,timestamptz),
  public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean),
  public.clear_backtest_journal(uuid,uuid,uuid),
  public.confirm_backtest_journal_cleanup(uuid,uuid,integer,boolean),
  public.discard_backtest_journal(uuid), public.discard_deleted_backtest_journal()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.open_direct_backtest_journal(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid),
  public.finish_direct_backtest_journal(uuid,uuid,uuid,uuid,text,text,jsonb,uuid,jsonb),
  public.reconcile_backtest_journal(uuid,uuid,uuid,integer,integer),
  public.claim_backtest_history_segment(uuid,uuid,uuid,jsonb,uuid),
  public.publish_backtest_history_segment(uuid,uuid,uuid,integer,uuid,jsonb,timestamptz),
  public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean),
  public.clear_backtest_journal(uuid,uuid,uuid),
  public.confirm_backtest_journal_cleanup(uuid,uuid,integer,boolean)
  TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
