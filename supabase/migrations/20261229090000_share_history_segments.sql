BEGIN;

-- Coreza Setup stages the body without the outer transaction wrapper.
DO $share_history_segments$
BEGIN
SET LOCAL lock_timeout = '3s';
LOCK TABLE public.backtest_history_archives, public.live_journal_generations,
  public.backtest_history_archive_segments, public.live_journal_segments,
  public.live_journal_usage IN ACCESS EXCLUSIVE MODE;

ALTER TABLE public.backtest_history_archive_segments RENAME TO history_segments;
ALTER TABLE public.history_segments
  DROP CONSTRAINT backtest_history_archive_segments_pkey,
  ALTER COLUMN run_id DROP NOT NULL,
  ALTER COLUMN segment_index DROP NOT NULL,
  ALTER COLUMN segment_id DROP NOT NULL,
  ALTER COLUMN first_sequence DROP NOT NULL,
  ALTER COLUMN event_count DROP NOT NULL,
  ALTER COLUMN object_hash DROP NOT NULL,
  ALTER COLUMN payload_hash DROP NOT NULL,
  ADD COLUMN live_generation uuid GENERATED ALWAYS AS (CASE WHEN run_id IS NULL THEN generation END) STORED
    REFERENCES public.live_journal_generations(id),
  ADD COLUMN first_seq bigint,
  ADD COLUMN last_seq bigint,
  ADD COLUMN runs uuid[],
  ADD COLUMN latest_run uuid,
  ADD COLUMN published_at timestamptz,
  ADD COLUMN cleanup_claim uuid,
  ADD COLUMN cleanup_expires_at timestamptz,
  ADD CONSTRAINT history_segments_owner_shape CHECK (
    (run_id IS NOT NULL AND segment_index IS NOT NULL AND segment_id IS NOT NULL AND first_sequence IS NOT NULL
      AND event_count IS NOT NULL AND object_hash IS NOT NULL AND payload_hash IS NOT NULL
      AND first_seq IS NULL AND last_seq IS NULL AND runs IS NULL AND latest_run IS NULL AND published_at IS NULL
      AND cleanup_claim IS NULL AND cleanup_expires_at IS NULL)
    OR
    (run_id IS NULL AND segment_index IS NULL AND segment_id IS NULL AND first_sequence IS NULL
      AND event_count IS NULL AND object_hash IS NULL AND payload_hash IS NULL
      AND first_seq IS NOT NULL AND first_seq>0 AND last_seq IS NOT NULL AND last_seq>=first_seq
      AND last_seq-first_seq<1536 AND runs IS NOT NULL AND cardinality(runs)=last_seq-first_seq+1
      AND latest_run IS NOT NULL AND array_position(runs,latest_run) IS NOT NULL
      AND started_min IS NOT NULL AND started_max IS NOT NULL AND started_min<=started_max
      AND NOT published AND ((cleanup_claim IS NULL)=(cleanup_expires_at IS NULL)))
  );

CREATE UNIQUE INDEX history_segments_backtest_key ON public.history_segments(run_id,generation,segment_index)
  WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX history_segments_live_key ON public.history_segments(generation,first_seq)
  WHERE run_id IS NULL;
CREATE UNIQUE INDEX history_segments_live_claim ON public.history_segments(generation)
  WHERE run_id IS NULL AND published_at IS NULL;
CREATE INDEX history_segments_live_by_run ON public.history_segments USING gin(runs) WHERE run_id IS NULL;
CREATE INDEX history_segments_live_recent ON public.history_segments(generation,started_max DESC,latest_run DESC)
  WHERE run_id IS NULL;
DROP INDEX public.backtest_history_archive_cleanup;
CREATE INDEX history_segments_backtest_cleanup ON public.history_segments(cleanup_after)
  WHERE run_id IS NOT NULL AND cleanup_after IS NOT NULL;
CREATE INDEX history_segments_live_cleanup ON public.history_segments(cleanup_after,generation,first_seq)
  WHERE run_id IS NULL AND cleanup_after IS NOT NULL;

-- Preserve object keys, range verification and in-flight cleanup receipts.
INSERT INTO public.history_segments
  (generation,first_seq,last_seq,directory,object_key,claim_token,runs,object_bytes,
   started_min,started_max,latest_run,claim_until,published_at,cleanup_attempts,
   cleanup_after,cleaned_at,cleanup_claim,cleanup_expires_at)
SELECT generation,first_seq,last_seq,descriptor,object_key,claim,runs,bytes,
  earliest,latest,latest_run,expires_at,published_at,retries,remove_after,removed_at,cleanup_claim,cleanup_expires_at
FROM public.live_journal_segments;

-- Both projections are automatically updatable. Each write must stay within
-- its own owner type. Only the backend can select from the backtest view.
CREATE VIEW public.history_backtest_segments WITH (security_barrier=true) AS
SELECT run_id,generation,segment_index,segment_id,first_sequence,event_count,object_bytes,object_hash,
  payload_hash,directory,raw_bytes,started_min,started_max,bar_min,bar_max,object_key,claim_token,
  claim_until,published,cleanup_after,cleaned_at,cleanup_attempts
FROM public.history_segments WHERE run_id IS NOT NULL WITH LOCAL CHECK OPTION;
CREATE VIEW public.history_live_segments WITH (security_barrier=true) AS
SELECT generation,first_seq,last_seq,directory AS descriptor,object_key,claim_token AS claim,runs,
  object_bytes AS bytes,started_min AS earliest,started_max AS latest,latest_run,claim_until AS expires_at,
  published_at,cleanup_attempts AS retries,cleanup_after AS remove_after,cleaned_at AS removed_at,
  cleanup_claim,cleanup_expires_at
FROM public.history_segments WHERE run_id IS NULL WITH LOCAL CHECK OPTION;

REVOKE ALL ON public.history_segments,public.history_backtest_segments,public.history_live_segments
  FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON public.history_backtest_segments TO service_role;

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
    UPDATE public.history_backtest_segments
      SET cleanup_after=greatest(claim_until,clock_timestamp())+interval '2 minutes'
      WHERE run_id=p_run_id AND generation=p_generation AND NOT published AND cleanup_after IS NULL;
  END IF;
  RETURN outcome;
END $$;

CREATE OR REPLACE FUNCTION public.confirm_backtest_journal_cleanup(
  p_run_id uuid,p_generation uuid,p_index integer,p_cleanup_after timestamptz,p_removed boolean
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE prior_removal timestamptz;
BEGIN
  PERFORM 1 FROM public.backtest_history_archives h WHERE h.run_id=p_run_id AND h.generation=p_generation
    AND (h.discarded_at IS NOT NULL OR (h.transport='direct' AND h.capture_state<>'capturing' AND EXISTS (
      SELECT 1 FROM public.history_backtest_segments s WHERE s.run_id=h.run_id
        AND s.generation=h.generation AND s.segment_index=p_index AND NOT s.published AND s.cleanup_after IS NOT NULL
    ))) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  -- A confirmation applies to the scheduled attempt the worker actually observed.
  SELECT s.cleaned_at INTO prior_removal FROM public.history_backtest_segments s
    WHERE s.run_id=p_run_id AND s.generation=p_generation AND s.segment_index=p_index
      AND s.cleanup_after=p_cleanup_after AND s.cleanup_after<=clock_timestamp();
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT p_removed THEN
    UPDATE public.history_backtest_segments SET cleanup_attempts=least(cleanup_attempts+1,10),
      cleanup_after=clock_timestamp()+(least(3600,10*(2^cleanup_attempts))+random()*10)*interval '1 second'
      WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
    RETURN;
  END IF;
  -- Resweep once after a grace period in case Storage committed a timed-out upload late.
  IF prior_removal IS NULL THEN
    UPDATE public.history_backtest_segments
      SET cleanup_after=clock_timestamp()+interval '1 day',cleaned_at=clock_timestamp(),cleanup_attempts=0
      WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
    RETURN;
  END IF;
  -- After the second verified absence, only the run tombstone is needed to fence publication.
  DELETE FROM public.history_backtest_segments
    WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
END $$;

CREATE OR REPLACE FUNCTION public.claim_backtest_history_pack(
  p_run_id uuid,p_generation uuid,p_spool_id uuid,p_segment jsonb,p_claim uuid,p_owner_token uuid DEFAULT NULL
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE h public.backtest_history_archives; s public.history_backtest_segments;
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
  SELECT * INTO s FROM public.history_backtest_segments WHERE run_id=p_run_id
    AND generation=p_generation AND segment_index=idx;
  IF FOUND THEN
    IF (s.segment_id,s.first_sequence,s.event_count,s.object_bytes,s.object_hash,s.raw_bytes,s.directory) IS DISTINCT FROM
      (sid,first_seq,n,b,p_segment->>'hash',raw,dir) THEN
      RAISE EXCEPTION 'Conflicting backtest archive pack' USING ERRCODE='23505';
    END IF;
    IF s.published THEN RETURN 'published'; END IF;
    IF s.claim_token<>p_claim AND s.claim_until>clock_timestamp() THEN RETURN NULL; END IF;
    UPDATE public.history_backtest_segments SET claim_token=p_claim,claim_until=clock_timestamp()+interval '2 minutes'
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
  INSERT INTO public.history_backtest_segments (run_id,generation,segment_index,segment_id,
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
DECLARE h public.backtest_history_archives; s public.history_backtest_segments; blocks integer;
BEGIN
  IF p_owner_token IS NOT NULL THEN
    PERFORM 1 FROM public.workflow_runs WHERE id=p_run_id AND status='running' FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  SELECT * INTO h FROM public.backtest_history_archives WHERE run_id=p_run_id AND generation=p_generation
    AND spool_id=p_spool_id FOR UPDATE;
  IF NOT FOUND OR h.format_version<>2 OR h.discarded_at IS NOT NULL OR h.expires_at<=clock_timestamp() THEN RETURN false; END IF;
  SELECT * INTO s FROM public.history_backtest_segments WHERE run_id=p_run_id AND generation=p_generation AND segment_index=p_index;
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
  UPDATE public.history_backtest_segments SET published=true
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

CREATE OR REPLACE FUNCTION public.discard_backtest_journal(p_run_id uuid) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE archived bigint;
BEGIN
  UPDATE public.backtest_history_archives SET discarded_at=clock_timestamp()
    WHERE run_id=p_run_id AND discarded_at IS NULL RETURNING archived_events INTO archived;
  IF NOT FOUND THEN RETURN 0; END IF;
  UPDATE public.history_backtest_segments SET cleanup_after=greatest(claim_until,clock_timestamp())+interval '2 minutes'
    WHERE run_id=p_run_id AND cleanup_after IS NULL;
  RETURN archived;
END $$;

CREATE OR REPLACE FUNCTION public.page_backtest_history_packs(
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
        FROM allowed a JOIN public.history_backtest_segments s ON s.run_id=$1 AND s.generation=a.generation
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

CREATE OR REPLACE FUNCTION public.locate_backtest_history_pack(p_run_id uuid,p_workflow_id uuid,p_user_id uuid,p_sequence integer)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT jsonb_build_object('segment_index',s.segment_index,'first_sequence',s.first_sequence,'event_count',s.event_count,
    'object_bytes',s.object_bytes,'object_key',s.object_key,'directory',s.directory,'generation',s.generation)
  FROM public.backtest_history_archives h
  JOIN public.workflow_runs r ON (r.id,r.workflow_id,r.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
  JOIN public.workflows w ON w.id=h.workflow_id AND w.user_id=h.user_id
  JOIN public.history_backtest_segments s ON (s.run_id,s.generation)=(h.run_id,h.generation)
  WHERE h.run_id=p_run_id AND h.workflow_id=p_workflow_id AND h.user_id=p_user_id AND h.format_version=2
    AND h.discarded_at IS NULL AND (h.expires_at IS NULL OR h.expires_at>statement_timestamp())
    AND s.published AND s.directory IS NOT NULL
    AND s.first_sequence<=p_sequence AND s.first_sequence+s.event_count>p_sequence
  ORDER BY s.first_sequence DESC LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.recover_abandoned_direct_history()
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
  UPDATE public.history_backtest_segments s SET cleanup_after=greatest(s.claim_until,clock_timestamp())+interval '2 minutes'
  FROM recovered r WHERE (s.run_id,s.generation)=(r.run_id,r.generation) AND NOT s.published AND s.cleanup_after IS NULL;
$$;

CREATE OR REPLACE FUNCTION public.live_journal_change(p_action text, p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g public.live_journal_generations; s public.history_live_segments;
  d jsonb := p_input->'directory'; lo bigint := (d->>'first')::bigint; hi bigint := (d->>'last')::bigint;
  n integer := (d->>'bytes')::int; token uuid := (p_input->>'claim')::uuid;
  newest uuid := (p_input->>'latestRun')::uuid;
  ids uuid[]; final bigint := (p_input->>'cutoff')::bigint;
BEGIN
  IF p_action='claimCleanup' THEN
    IF token IS NULL THEN RAISE EXCEPTION 'Missing cleanup claim'; END IF;
    WITH due AS (
      SELECT candidate.generation,candidate.first_seq
      FROM public.history_live_segments candidate
      JOIN public.live_journal_generations parent ON parent.id=candidate.generation AND parent.state='cleared'
      WHERE candidate.remove_after<=now() AND (candidate.cleanup_expires_at IS NULL OR candidate.cleanup_expires_at<=now())
      ORDER BY candidate.remove_after,candidate.generation,candidate.first_seq
      LIMIT 1 FOR UPDATE OF candidate SKIP LOCKED
    )
    UPDATE public.history_live_segments segment
      SET cleanup_claim=token,cleanup_expires_at=now()+interval '2 minutes'
      FROM due WHERE segment.generation=due.generation AND segment.first_seq=due.first_seq
      RETURNING segment.* INTO s;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO STRICT g FROM public.live_journal_generations WHERE id=s.generation;
    RETURN jsonb_build_object('key',s.object_key,'generation',g.id,'epoch',g.clear_epoch,'fence',g.fence,
      'spool',g.spool,'claim',token,'due',s.remove_after);
  END IF;
  SELECT * INTO STRICT g FROM public.live_journal_generations WHERE id=(p_input->>'generation')::uuid
    AND spool=(p_input->>'spool')::uuid AND fence=(p_input->>'fence')::uuid
    AND clear_epoch=(p_input->>'epoch')::integer FOR UPDATE;
  IF p_action IN ('defer','removed') AND g.state='cleared' THEN
    SELECT * INTO s FROM public.history_live_segments WHERE generation=g.id AND object_key=p_input->>'key'
      AND cleanup_claim=token AND cleanup_expires_at>now() FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Stale journal cleanup claim'; END IF;
    IF p_action='defer' THEN
      UPDATE public.history_live_segments SET retries=least(1000,retries+1),
        remove_after=now()+make_interval(secs=>least(3600,10*power(2,least(retries,9)))+random()*5),
        cleanup_claim=NULL,cleanup_expires_at=NULL WHERE generation=g.id AND first_seq=s.first_seq;
    ELSE
      -- Confirm absence again after the upload timeout to catch late objects.
      UPDATE public.history_live_segments SET removed_at=coalesce(s.removed_at,now()),retries=0,
        remove_after=CASE WHEN s.removed_at IS NULL THEN now()+interval '2 minutes' END,
        cleanup_claim=NULL,cleanup_expires_at=NULL WHERE generation=g.id AND first_seq=s.first_seq;
    END IF;
    RETURN 'true';
  END IF;
  IF g.state='cleared' OR NOT EXISTS (
    SELECT FROM public.live_strategies a JOIN public.workflows w ON w.id=a.workflow_id AND w.user_id=a.user_id
      JOIN public.workflow_versions v ON v.id=a.workflow_version_id AND v.workflow_id=w.id
    WHERE a.id=g.activation AND a.execution_id=g.activation AND a.user_id=g.owner_id AND a.workflow_id=g.workflow
      AND a.workflow_version_id=g.version_id AND a.source_workflow_revision=g.revision AND v.source_workflow_revision=g.revision
      AND a.history_cleared_at IS NULL AND a.protected_live_source IS NOT DISTINCT FROM g.protected_source AND a.mode='live'
      AND a.metrics_context->>'journalGeneration'=g.id::text
      AND (g.state='settled' OR (w.is_active AND w.active_execution_id=g.activation)))
    THEN RAISE EXCEPTION 'Journal ownership lost'; END IF;
  IF p_action='bind' AND g.state='claimed' AND p_input->>'binding' IS NOT NULL THEN
    UPDATE public.live_journal_generations SET binding=p_input->>'binding',state='open' WHERE id=g.id;
    RETURN 'true';
  END IF;
  IF g.binding IS NULL OR g.binding IS DISTINCT FROM p_input->>'binding' THEN RAISE EXCEPTION 'Invalid binding'; END IF;
  IF p_action='bind' AND g.state='open' THEN RETURN 'true'; END IF;
  IF p_action='close' AND final>=g.published AND (g.cutoff IS NULL OR g.cutoff=final)
     AND NOT EXISTS (SELECT FROM public.history_live_segments WHERE generation=g.id AND last_seq>final) THEN
    UPDATE public.live_journal_generations SET cutoff=final,state=CASE WHEN state='settled' THEN state ELSE 'closing' END WHERE id=g.id;
    RETURN 'true';
  END IF;
  IF p_action='confirm' AND final=g.published AND EXISTS (
    SELECT FROM public.history_live_segments WHERE generation=g.id AND last_seq=final AND published_at IS NOT NULL
      AND object_key=p_input->>'key') THEN
    UPDATE public.live_journal_generations SET confirmed=final WHERE id=g.id;
    RETURN 'true';
  END IF;
  IF p_action='settle' AND g.cutoff=final AND final=g.published AND final=g.confirmed AND g.state IN ('closing','settled') THEN
    UPDATE public.live_journal_generations SET state='settled' WHERE id=g.id;
    RETURN 'true';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('reserve','publish') OR g.state NOT IN ('open','closing') OR
     (d->>'format'='live-pack/v1' AND d->>'scope'=g.binding AND d->>'hash' ~ '^[a-f0-9]{64}$'
       AND hi-lo+1=(d->>'count')::int AND octet_length(d::text)<=16384 AND (g.cutoff IS NULL OR hi<=g.cutoff)) IS NOT TRUE
    THEN RAISE EXCEPTION 'Invalid journal range'; END IF;
  ids := ARRAY(SELECT jsonb_array_elements_text(p_input->'runs')::uuid);
  SELECT * INTO s FROM public.history_live_segments WHERE generation=g.id AND first_seq=lo;
  IF FOUND THEN
    IF (s.claim,s.descriptor,s.runs,s.latest_run) IS DISTINCT FROM (token,d,ids,newest) THEN RAISE EXCEPTION 'Conflicting journal range'; END IF;
  ELSE
    IF p_action<>'reserve' OR g.confirmed<>g.published OR lo<>g.published+1 OR cardinality(ids)<>(SELECT count(DISTINCT x) FROM unnest(ids) x)
      OR EXISTS (SELECT FROM public.history_live_segments WHERE runs && ids)
      THEN RAISE EXCEPTION 'Invalid next range'; END IF;
    INSERT INTO public.history_live_segments(generation,first_seq,last_seq,descriptor,object_key,claim,runs,bytes,earliest,latest,latest_run,expires_at)
      VALUES(g.id,lo,hi,d,g.id::text||'/'||lo||'-'||hi||'-'||(d->>'hash')||'.pack',token,ids,n,
        (d->>'startedMin')::timestamptz,(d->>'startedMax')::timestamptz,newest,now()+interval '2 minutes') RETURNING * INTO s;
  END IF;
  IF p_action='reserve' AND s.published_at IS NULL THEN
    UPDATE public.history_live_segments SET expires_at=now()+interval '2 minutes' WHERE generation=g.id AND first_seq=lo;
  END IF;
  IF p_action='publish' AND s.published_at IS NULL THEN
    IF s.expires_at<=now() THEN RAISE EXCEPTION 'Expired journal claim'; END IF;
    IF lo<>g.published+1 THEN RAISE EXCEPTION 'Missing journal prefix'; END IF;
    UPDATE public.history_live_segments SET published_at=now() WHERE generation=g.id AND first_seq=lo RETURNING * INTO s;
    UPDATE public.live_journal_generations SET published=hi,successes=successes+(d#>>'{totals,success}')::int,
      failures=failures+(d#>>'{totals,failed}')::int,cancellations=cancellations+(d#>>'{totals,cancelled}')::int WHERE id=g.id;
  END IF;
  RETURN jsonb_build_object('key',s.object_key,'published',s.published_at IS NOT NULL);
END $$;

CREATE OR REPLACE FUNCTION public.guard_journal_activation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g public.live_journal_generations;
BEGIN
  SELECT * INTO g FROM public.live_journal_generations WHERE activation=OLD.id AND state<>'cleared' FOR UPDATE;
  IF FOUND THEN
    IF TG_OP='DELETE' OR NEW.history_cleared_at IS NOT NULL THEN
      IF g.state<>'settled' OR NOT (OLD.stream_history_drained OR OLD.protected_live_terminal IS NOT NULL) THEN RAISE EXCEPTION 'Journal still draining' USING ERRCODE='40001'; END IF;
      UPDATE public.live_journal_generations SET state='cleared',clear_epoch=clear_epoch+1 WHERE id=g.id;
      UPDATE public.history_live_segments SET remove_after=greatest(now(),expires_at) WHERE generation=g.id;
    ELSIF (NEW.protected_live_terminal IS DISTINCT FROM OLD.protected_live_terminal AND g.state<>'settled')
      OR NEW.metrics_context->>'journalGeneration' IS DISTINCT FROM g.id::text
      OR NEW.stream_history_drained AND g.state<>'settled' OR
      (NEW.id,NEW.mode,NEW.execution_id,NEW.workflow_id,NEW.user_id,NEW.workflow_version_id,NEW.source_workflow_revision,NEW.protected_live_source)
       IS DISTINCT FROM (OLD.id,OLD.mode,OLD.execution_id,OLD.workflow_id,OLD.user_id,OLD.workflow_version_id,OLD.source_workflow_revision,OLD.protected_live_source)
      THEN RAISE EXCEPTION 'Journal binding retained' USING ERRCODE='40001'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.clear_live_execution_history_batch(p_user_id uuid,p_workflow_id uuid,p_execution_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  a public.live_strategies; g public.live_journal_generations; active uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:'||p_execution_id::text,0));
  IF NOT EXISTS (SELECT FROM public.live_journal_generations WHERE activation=p_execution_id) THEN
    RETURN public.clear_legacy_live_execution_history_batch(p_user_id,p_workflow_id,p_execution_id);
  END IF;
  SELECT active_execution_id INTO STRICT active FROM public.workflows
    WHERE id=p_workflow_id AND user_id=p_user_id FOR UPDATE;
  SELECT * INTO STRICT a FROM public.live_strategies WHERE id=p_execution_id AND execution_id=p_execution_id
    AND user_id=p_user_id AND workflow_id=p_workflow_id AND mode='live' FOR UPDATE;
  SELECT * INTO STRICT g FROM public.live_journal_generations WHERE activation=a.id
    AND owner_id=a.user_id AND workflow=a.workflow_id AND version_id=a.workflow_version_id
    AND revision=a.source_workflow_revision AND protected_source IS NOT DISTINCT FROM a.protected_live_source
    AND id::text=a.metrics_context->>'journalGeneration' FOR UPDATE;
  IF g.state='cleared' THEN RETURN jsonb_build_object('deleted',0,'hasMore',false); END IF;
  IF active=p_execution_id OR g.state<>'settled' OR g.cutoff IS DISTINCT FROM g.confirmed
      OR g.published<>g.confirmed OR a.status NOT IN ('completed','failed','cancelled')
      OR NOT (a.stream_history_drained OR a.protected_live_terminal IS NOT NULL) THEN
    RAISE EXCEPTION 'Journal still draining' USING ERRCODE='40001';
  END IF;
  UPDATE public.live_journal_generations SET state='cleared',clear_epoch=clear_epoch+1 WHERE id=g.id;
  UPDATE public.history_live_segments SET remove_after=greatest(now(),expires_at) WHERE generation=g.id;
  RETURN jsonb_build_object('deleted',g.published,'hasMore',false);
END $$;

CREATE OR REPLACE FUNCTION public.live_journal_read(p_action text,p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE uid uuid := (p_input->>'owner')::uuid; wid uuid := (p_input->>'workflow')::uuid;
  aid uuid := (p_input->>'activation')::uuid; rid uuid := (p_input->>'run')::uuid;
  asc_order boolean := coalesce((p_input->>'ascending')::boolean,false);
  result jsonb;
BEGIN
  IF p_action='resolve' THEN
    SELECT jsonb_build_object('mode',g.mode,'generation',g.id,'version',g.version_id,'binding',g.binding,
      'nodes',v.node_count,'edges',v.edge_count,'epoch',g.clear_epoch,'published',g.published::text,'cutoff',g.cutoff::text,'state',g.state,'protectedSource',g.protected_source,'drained',(a.stream_history_drained OR a.protected_live_terminal IS NOT NULL))
      INTO result FROM public.live_journal_generations g JOIN public.live_strategies a ON a.id=g.activation
      JOIN public.workflows w ON w.id=g.workflow AND w.user_id=g.owner_id
      JOIN public.workflow_versions v ON v.id=g.version_id AND v.workflow_id=g.workflow AND v.source_workflow_revision=g.revision
      WHERE g.owner_id=uid AND g.workflow=wid AND g.activation=aid AND a.user_id=uid AND a.workflow_id=wid
      AND a.execution_id=aid AND a.workflow_version_id=g.version_id AND a.source_workflow_revision=g.revision
      AND a.mode='live' AND a.protected_live_source IS NOT DISTINCT FROM g.protected_source
      AND (a.history_cleared_at IS NULL OR g.state='cleared') AND a.metrics_context->>'journalGeneration'=g.id::text;
    RETURN result;
  END IF;
  IF p_action='recent' THEN
    RETURN (SELECT coalesce(jsonb_agg(row_data),'[]'::jsonb) FROM (
      SELECT jsonb_build_object('id',r.id,'status',r.status,'started_at',r.started_at,'completed_at',r.completed_at,
        'error_message',r.error_message,'workflows',jsonb_build_object('name',w.name)) row_data
      FROM public.workflow_runs r JOIN public.workflows w ON w.id=r.workflow_id
      WHERE w.user_id=uid AND r.scope_snapshot->>'backtestParentRunId' IS NULL
      ORDER BY r.started_at DESC,r.id DESC LIMIT 50
    ) recent);
  END IF;
  IF p_action IN ('dashboard','dashboardSnapshot') THEN
    SELECT jsonb_build_object('total',count(*),'success',count(*) FILTER (WHERE r.status='success'))
      INTO result FROM public.workflow_runs r JOIN public.workflows w ON w.id=r.workflow_id
      WHERE w.user_id=uid AND r.scope_snapshot->>'backtestParentRunId' IS NULL;
    SELECT jsonb_build_object('total',(result->>'total')::bigint+coalesce(sum(g.published),0),
      'success',(result->>'success')::bigint+coalesce(sum(g.successes),0)) INTO result
      FROM public.live_journal_generations g JOIN public.workflows w ON w.id=g.workflow AND w.user_id=uid
      JOIN public.live_strategies a ON a.id=g.activation AND a.execution_id=g.activation AND a.user_id=g.owner_id
        AND a.workflow_id=g.workflow AND a.workflow_version_id=g.version_id AND a.source_workflow_revision=g.revision
      JOIN public.workflow_versions v ON v.id=g.version_id AND v.workflow_id=g.workflow AND v.source_workflow_revision=g.revision
      WHERE g.owner_id=uid AND g.state<>'cleared' AND a.mode='live' AND a.history_cleared_at IS NULL
        AND a.protected_live_source IS NOT DISTINCT FROM g.protected_source
        AND a.metrics_context->>'journalGeneration'=g.id::text;
    IF p_action='dashboardSnapshot' THEN
      RETURN result || jsonb_build_object(
        'runs',public.live_journal_read('recent',jsonb_build_object('owner',uid)),
        'packs',public.live_journal_read('packs',jsonb_build_object('owner',uid,'limit',50)));
    END IF;
    RETURN result;
  END IF;
  IF p_action='exportHeads' THEN
    RETURN jsonb_build_object('asOf',statement_timestamp(),'heads',coalesce((
      SELECT jsonb_agg(head ORDER BY id) FROM (
        SELECT g.id,jsonb_build_object('generation',g.id,'activation',g.activation,'epoch',g.clear_epoch,
          'cutoff',g.published::text) head
        FROM public.live_journal_generations g
        JOIN public.live_strategies a ON a.id=g.activation AND a.execution_id=g.activation AND a.user_id=g.owner_id
          AND a.workflow_id=g.workflow AND a.workflow_version_id=g.version_id AND a.source_workflow_revision=g.revision
        JOIN public.workflows w ON w.id=g.workflow AND w.user_id=uid
        JOIN public.workflow_versions v ON v.id=g.version_id AND v.workflow_id=g.workflow AND v.source_workflow_revision=g.revision
        WHERE g.owner_id=uid AND g.workflow=wid AND g.state<>'cleared' AND g.published>0
          AND a.mode='live' AND a.history_cleared_at IS NULL AND a.protected_live_source IS NOT DISTINCT FROM g.protected_source
          AND a.metrics_context->>'journalGeneration'=g.id::text
          AND EXISTS (SELECT FROM public.history_live_segments s WHERE s.generation=g.id
            AND s.published_at IS NOT NULL AND s.last_seq<=g.published
            AND (p_input->>'from' IS NULL OR s.latest>=(p_input->>'from')::timestamptz)
            AND (p_input->>'to' IS NULL OR s.earliest<(p_input->>'to')::timestamptz))
        ORDER BY g.id LIMIT 129
      ) export_heads
    ),'[]'::jsonb));
  END IF;
  IF p_action IS DISTINCT FROM 'packs' OR uid IS NULL THEN RAISE EXCEPTION 'Invalid journal read'; END IF;
  SELECT coalesce(jsonb_agg(pack),'[]'::jsonb) INTO result FROM (
    SELECT jsonb_build_object('generation',g.id,'source',g.source,'epoch',g.clear_epoch,'name',w.name,
      'directory',s.descriptor,'key',s.object_key,'protectedSource',g.protected_source) pack
    FROM public.history_live_segments s JOIN public.live_journal_generations g ON g.id=s.generation
    JOIN public.live_strategies a ON a.id=g.activation AND a.execution_id=g.activation AND a.user_id=g.owner_id
      AND a.workflow_id=g.workflow AND a.workflow_version_id=g.version_id AND a.source_workflow_revision=g.revision
    JOIN public.workflows w ON w.id=g.workflow AND w.user_id=g.owner_id
    JOIN public.workflow_versions v ON v.id=g.version_id AND v.workflow_id=g.workflow AND v.source_workflow_revision=g.revision
    WHERE a.mode='live' AND a.protected_live_source IS NOT DISTINCT FROM g.protected_source AND g.owner_id=uid AND (wid IS NULL OR g.workflow=wid) AND (aid IS NULL OR g.activation=aid)
      AND g.state<>'cleared' AND a.history_cleared_at IS NULL AND s.published_at IS NOT NULL
      AND a.metrics_context->>'journalGeneration'=g.id::text
      AND s.last_seq<=least(g.published,(p_input->>'cutoff')::bigint)
      AND (p_input->>'afterSeq' IS NULL OR s.last_seq>(p_input->>'afterSeq')::bigint)
      AND (rid IS NULL OR s.runs @> ARRAY[rid])
      AND (NOT (p_input ? 'keys') OR (p_input->'keys') ? s.object_key)
      AND (p_input->>'from' IS NULL OR s.latest>=(p_input->>'from')::timestamptz)
      AND (p_input->>'to' IS NULL OR s.earliest<(p_input->>'to')::timestamptz)
    ORDER BY CASE WHEN p_input ? 'afterSeq' THEN s.first_seq END,
      CASE WHEN asc_order THEN s.earliest END, CASE WHEN NOT asc_order THEN s.latest END DESC,
      CASE WHEN NOT asc_order THEN s.latest_run END DESC,g.id,s.first_seq
    LIMIT least(65,coalesce((p_input->>'limit')::int,5)) OFFSET coalesce((p_input->>'skip')::int,0)
  ) ranges;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION public.backtest_history_retirement_issue() RETURNS text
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
      to_regclass('public.history_segments')) AND relrowsecurity)) IS NOT TRUE THEN 'archive table or archive RLS missing'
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
        ('public.page_backtest_history_packs(uuid,uuid,uuid,boolean,boolean,timestamptz,timestamptz,timestamptz,timestamptz,integer,integer)'),
        ('public.locate_backtest_history_pack(uuid,uuid,uuid,integer)'),
        ('public.list_backtest_archive_parent_v2(uuid,uuid,uuid,text,boolean,timestamptz,timestamptz,timestamptz,uuid)')
      ) AS rpc(signature)
      LEFT JOIN pg_proc p ON p.oid=to_regprocedure(rpc.signature)
      WHERE p.oid IS NULL OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
        OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')) AS failed_rpcs) checks;
$$;

CREATE OR REPLACE FUNCTION public.live_journal_ready() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT public.live_history_packs_ready()
    AND to_regclass('public.backtest_history_archive_segments') IS NULL
    AND to_regclass('public.live_journal_segments') IS NULL
    AND to_regclass('public.live_journal_usage') IS NULL
    AND coalesce(has_table_privilege('service_role',to_regclass('public.history_backtest_segments'),'SELECT'),false)
    AND NOT EXISTS (
      SELECT FROM (VALUES ('anon'),('authenticated'),('service_role')) AS roles(role_name)
      CROSS JOIN (VALUES ('public.history_segments'),('public.history_backtest_segments'),
        ('public.history_live_segments')) AS relations(relation_name)
      WHERE (role_name,relation_name)<>('service_role','public.history_backtest_segments')
        AND (coalesce(has_any_column_privilege(role_name,to_regclass(relation_name),'SELECT,INSERT,UPDATE,REFERENCES'),true)
          OR coalesce(has_table_privilege(role_name,to_regclass(relation_name),'DELETE,TRUNCATE'),true))
    )
    AND NOT coalesce(has_any_column_privilege('service_role',to_regclass('public.history_backtest_segments'),
      'INSERT,UPDATE,REFERENCES'),true)
    AND NOT coalesce(has_table_privilege('service_role',to_regclass('public.history_backtest_segments'),'DELETE,TRUNCATE'),true)
    AND NOT EXISTS (SELECT FROM pg_publication_tables WHERE schemaname='public' AND tablename='history_segments')
    AND EXISTS (SELECT FROM storage.buckets WHERE id='live-history' AND NOT public AND file_size_limit=16777216
      AND allowed_mime_types=ARRAY['application/octet-stream'])
    AND EXISTS (SELECT FROM pg_policy WHERE polrelid='storage.objects'::regclass AND polname='live_history_backend_only' AND NOT polpermissive)
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.workflow_runs'::regclass AND tgname='guard_journal_run' AND tgenabled='O')
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.live_strategies'::regclass AND tgname='guard_journal_activation' AND tgenabled='O')
    AND NOT EXISTS (SELECT FROM pg_class c WHERE c.oid IN ('public.live_journal_generations'::regclass,
      'public.history_segments'::regclass) AND (NOT relrowsecurity
      OR has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE') OR has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('service_role',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')))
    AND NOT EXISTS (SELECT FROM (VALUES ('public.live_journal_change(text,jsonb)'),('public.live_journal_read(text,jsonb)'),
      ('public.claim_live_journal(jsonb)'),('public.live_journal_ready()')) r(signature)
      LEFT JOIN pg_proc p ON p.oid=to_regprocedure(r.signature) WHERE p.oid IS NULL OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
      OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE'));
$$;

-- PL/pgSQL and dynamic SQL references are not necessarily tracked dependencies.
IF EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  WHERE n.nspname NOT IN ('pg_catalog','information_schema')
    AND p.oid<>to_regprocedure('public.live_journal_ready()')
    AND p.prosrc ~* '\m(backtest_history_archive_segments|live_journal_segments|live_journal_usage)\M')
THEN RAISE EXCEPTION 'A routine still references a retired history segment catalog'; END IF;
DROP TABLE public.live_journal_segments RESTRICT;
DROP TABLE public.live_journal_usage RESTRICT;

IF public.backtest_history_retirement_ready() IS NOT TRUE OR public.live_journal_ready() IS NOT TRUE
THEN RAISE EXCEPTION 'Shared history segment catalog failed its readiness checks'; END IF;
NOTIFY pgrst,'reload schema';
END
$share_history_segments$;

COMMIT;
