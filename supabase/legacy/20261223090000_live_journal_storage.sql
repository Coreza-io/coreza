BEGIN;
INSERT INTO storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
VALUES ('live-history','live-history',false,16777216,ARRAY['application/octet-stream'])
ON CONFLICT (id) DO NOTHING;
CREATE POLICY live_history_backend_only ON storage.objects AS RESTRICTIVE FOR ALL TO anon, authenticated
  USING (bucket_id <> 'live-history') WITH CHECK (bucket_id <> 'live-history');

-- Keep the catalog and removal receipts past parent deletion. Membership is
-- checked against the original activation and graph on every visible read.
CREATE TABLE public.live_journal_generations (
  id uuid PRIMARY KEY, activation uuid UNIQUE NOT NULL, owner_id uuid NOT NULL, workflow uuid NOT NULL,
  version_id uuid NOT NULL, revision bigint NOT NULL, spool uuid NOT NULL, fence uuid NOT NULL,
  mode text NOT NULL DEFAULT 'journal_storage_v1' CHECK (mode = 'journal_storage_v1'),
  source jsonb NOT NULL, protected_source text CHECK(protected_source ~ '^[a-f0-9]{64}$'), binding text CHECK (binding ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'claimed' CHECK (state IN ('claimed','open','closing','settled','cleared')),
  published bigint NOT NULL DEFAULT 0, confirmed bigint NOT NULL DEFAULT 0 CHECK(confirmed BETWEEN 0 AND published), cutoff bigint, clear_epoch integer NOT NULL DEFAULT 0,
  successes bigint NOT NULL DEFAULT 0, failures bigint NOT NULL DEFAULT 0, cancellations bigint NOT NULL DEFAULT 0,
  CHECK (published = successes + failures + cancellations AND published >= 0 AND published <= cutoff)
);
CREATE INDEX live_journal_owner ON public.live_journal_generations(owner_id,workflow);
CREATE UNIQUE INDEX live_journal_one_writer ON public.live_journal_generations(spool)
  WHERE state IN ('claimed','open','closing');
CREATE TABLE public.live_journal_segments (
  generation uuid NOT NULL REFERENCES public.live_journal_generations, first_seq bigint NOT NULL CHECK(first_seq > 0),
  last_seq bigint NOT NULL, descriptor jsonb NOT NULL, object_key text UNIQUE NOT NULL, claim uuid NOT NULL,
  -- One bounded UUID locator array per pack. No individual event rows or payloads.
  runs uuid[] NOT NULL, bytes integer NOT NULL CHECK(bytes BETWEEN 1 AND 16777216),
  earliest timestamptz NOT NULL, latest timestamptz NOT NULL, latest_run uuid NOT NULL CHECK (latest_run=ANY(runs)),
  expires_at timestamptz NOT NULL,
  published_at timestamptz, retries integer NOT NULL DEFAULT 0, remove_after timestamptz, removed_at timestamptz,
  cleanup_claim uuid, cleanup_expires_at timestamptz,
  PRIMARY KEY(generation, first_seq),
  CHECK (last_seq >= first_seq AND last_seq-first_seq < 1536 AND cardinality(runs)=last_seq-first_seq+1 AND earliest <= latest),
  CHECK ((cleanup_claim IS NULL) = (cleanup_expires_at IS NULL))
);
CREATE UNIQUE INDEX live_journal_one_claim ON public.live_journal_segments(generation) WHERE published_at IS NULL;
CREATE INDEX live_journal_by_run ON public.live_journal_segments USING gin(runs);
CREATE INDEX live_journal_recent ON public.live_journal_segments(generation,latest DESC,latest_run DESC);
CREATE INDEX live_journal_cleanup ON public.live_journal_segments(remove_after, generation, first_seq) WHERE remove_after IS NOT NULL;
CREATE TABLE public.live_journal_usage (
  owner_id uuid PRIMARY KEY, reserved bigint NOT NULL DEFAULT 0 CHECK(reserved >= 0),
  stored bigint NOT NULL DEFAULT 0 CHECK(stored >= 0), last_cleanup_claim timestamptz
);
ALTER TABLE public.live_journal_generations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.live_journal_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.live_journal_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_journal_generations, public.live_journal_segments, public.live_journal_usage
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.claim_live_journal(p_registration jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  src jsonb := p_registration->'source';
  a jsonb := src#>'{provenance,activation}';
  uid uuid := (a->>'tenantId')::uuid; wid uuid := (a->>'workflowId')::uuid;
  aid uuid := (a->>'reportingActivationId')::uuid; rev bigint := (a->>'graphRevision')::bigint;
  gen uuid := (p_registration->>'generation')::uuid; volume uuid := (p_registration->>'spool')::uuid;
  token uuid := (p_registration->>'fence')::uuid;
  g public.live_journal_generations; pin uuid; protected_digest text := p_registration->>'protectedSource';
BEGIN
  IF public.live_journal_ready() IS NOT TRUE OR octet_length(src::text)>16384
      OR (protected_digest IS NULL AND (src#>>'{provenance,consumerGroup}' IS DISTINCT FROM 'synthetic'
      OR src#>>'{provenance,activation,workflowVersionId}' IS DISTINCT FROM '00000000-0000-0000-0000-000000000000')) THEN RAISE EXCEPTION 'Journal unavailable'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:'||aid::text,0));
  SELECT * INTO g FROM public.live_journal_generations WHERE activation=aid FOR UPDATE;
  IF NOT FOUND THEN
    IF protected_digest IS NULL THEN
      IF public.claim_stream_history_activation(uid,wid,aid,rev,true,false) IS NOT TRUE THEN RAISE EXCEPTION 'Claim failed'; END IF;
    ELSIF NOT EXISTS (SELECT FROM public.live_strategies a JOIN public.workflows w ON w.id=a.workflow_id
      WHERE a.id=aid AND a.execution_id=aid AND a.user_id=uid AND a.workflow_id=wid AND a.mode='live'
        AND a.protected_live_source=protected_digest AND a.workflow_version_id=(src#>>'{provenance,activation,workflowVersionId}')::uuid
        AND a.source_workflow_revision=rev AND a.status='pending' AND a.history_cleared_at IS NULL
        AND a.protected_live_terminal IS NULL AND w.user_id=uid AND w.is_active AND w.active_execution_id=aid)
      OR EXISTS (SELECT FROM public.workflow_runs WHERE execution_id=aid)
    THEN RAISE EXCEPTION 'Protected journal claim failed'; END IF;
    SELECT workflow_version_id INTO STRICT pin FROM public.live_strategies WHERE id=aid AND user_id=uid AND workflow_id=wid;
    INSERT INTO public.live_journal_generations(id,activation,owner_id,workflow,version_id,revision,spool,fence,source,protected_source)
      VALUES(gen,aid,uid,wid,pin,rev,volume,token,jsonb_set(src,'{provenance,activation,workflowVersionId}',to_jsonb(pin)),protected_digest)
      RETURNING * INTO g;
    UPDATE public.live_strategies SET metrics_context=metrics_context || jsonb_build_object('journalGeneration',gen)
      WHERE id=aid;
  ELSIF (g.id,g.owner_id,g.workflow,g.revision,g.spool,g.fence,g.source,g.state,g.protected_source) IS DISTINCT FROM
    (gen,uid,wid,rev,volume,token,jsonb_set(src,'{provenance,activation,workflowVersionId}',to_jsonb(g.version_id)),'claimed'::text,protected_digest)
    OR (protected_digest IS NULL AND NOT public.claim_stream_history_activation(uid,wid,aid,rev,true,true))
    THEN RAISE EXCEPTION 'Conflicting journal claim'; END IF;
  RETURN g.source;
END $$;

CREATE FUNCTION public.live_journal_change(p_action text, p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g public.live_journal_generations; s public.live_journal_segments;
  d jsonb := p_input->'directory'; lo bigint := (d->>'first')::bigint; hi bigint := (d->>'last')::bigint;
  n integer := (d->>'bytes')::int; token uuid := (p_input->>'claim')::uuid;
  newest uuid := (p_input->>'latestRun')::uuid;
  ids uuid[]; final bigint := (p_input->>'cutoff')::bigint;
BEGIN
  IF p_action='claimCleanup' THEN
    IF token IS NULL THEN RAISE EXCEPTION 'Missing cleanup claim'; END IF;
    WITH due AS (
      SELECT candidate.generation,candidate.first_seq
      FROM public.live_journal_segments candidate
      JOIN public.live_journal_generations parent ON parent.id=candidate.generation AND parent.state='cleared'
      JOIN public.live_journal_usage usage ON usage.owner_id=parent.owner_id
      WHERE candidate.remove_after<=now() AND (candidate.cleanup_expires_at IS NULL OR candidate.cleanup_expires_at<=now())
      ORDER BY usage.last_cleanup_claim NULLS FIRST,candidate.remove_after,candidate.generation,candidate.first_seq
      LIMIT 1 FOR UPDATE OF candidate SKIP LOCKED
    )
    UPDATE public.live_journal_segments segment
      SET cleanup_claim=token,cleanup_expires_at=now()+interval '2 minutes'
      FROM due WHERE segment.generation=due.generation AND segment.first_seq=due.first_seq
      RETURNING segment.* INTO s;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT * INTO STRICT g FROM public.live_journal_generations WHERE id=s.generation;
    UPDATE public.live_journal_usage SET last_cleanup_claim=now() WHERE owner_id=g.owner_id;
    RETURN jsonb_build_object('key',s.object_key,'generation',g.id,'epoch',g.clear_epoch,'fence',g.fence,
      'spool',g.spool,'claim',token,'due',s.remove_after);
  END IF;
  SELECT * INTO STRICT g FROM public.live_journal_generations WHERE id=(p_input->>'generation')::uuid
    AND spool=(p_input->>'spool')::uuid AND fence=(p_input->>'fence')::uuid
    AND clear_epoch=(p_input->>'epoch')::integer FOR UPDATE;
  IF p_action IN ('defer','removed') AND g.state='cleared' THEN
    SELECT * INTO s FROM public.live_journal_segments WHERE generation=g.id AND object_key=p_input->>'key'
      AND cleanup_claim=token AND cleanup_expires_at>now() FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Stale journal cleanup claim'; END IF;
    IF p_action='defer' THEN
      UPDATE public.live_journal_segments SET retries=least(1000,retries+1),
        remove_after=now()+make_interval(secs=>least(3600,10*power(2,least(retries,9)))+random()*5),
        cleanup_claim=NULL,cleanup_expires_at=NULL WHERE generation=g.id AND first_seq=s.first_seq;
    ELSE
      -- Confirm absence again after the upload timeout. Release the charge
      -- on the first confirmed removal, even when a cleanup reply was lost.
      UPDATE public.live_journal_segments SET removed_at=coalesce(s.removed_at,now()),retries=0,
        remove_after=CASE WHEN s.removed_at IS NULL THEN now()+interval '2 minutes' END,
        cleanup_claim=NULL,cleanup_expires_at=NULL WHERE generation=g.id AND first_seq=s.first_seq;
      IF s.removed_at IS NULL THEN
        IF s.published_at IS NULL THEN
          UPDATE public.live_journal_usage SET reserved=reserved-s.bytes WHERE owner_id=g.owner_id;
        ELSE
          UPDATE public.live_journal_usage SET stored=stored-s.bytes WHERE owner_id=g.owner_id;
        END IF;
        IF NOT FOUND THEN RAISE EXCEPTION 'Missing journal cleanup charge'; END IF;
      END IF;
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
     AND NOT EXISTS (SELECT FROM public.live_journal_segments WHERE generation=g.id AND last_seq>final) THEN
    UPDATE public.live_journal_generations SET cutoff=final,state=CASE WHEN state='settled' THEN state ELSE 'closing' END WHERE id=g.id;
    RETURN 'true';
  END IF;
  IF p_action='confirm' AND final=g.published AND EXISTS (
    SELECT FROM public.live_journal_segments WHERE generation=g.id AND last_seq=final AND published_at IS NOT NULL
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
  SELECT * INTO s FROM public.live_journal_segments WHERE generation=g.id AND first_seq=lo;
  IF FOUND THEN
    IF (s.claim,s.descriptor,s.runs,s.latest_run) IS DISTINCT FROM (token,d,ids,newest) THEN RAISE EXCEPTION 'Conflicting journal range'; END IF;
  ELSE
    IF p_action<>'reserve' OR g.confirmed<>g.published OR lo<>g.published+1 OR cardinality(ids)<>(SELECT count(DISTINCT x) FROM unnest(ids) x)
      OR EXISTS (SELECT FROM public.live_journal_segments WHERE runs && ids)
      THEN RAISE EXCEPTION 'Invalid next range'; END IF;
    INSERT INTO public.live_journal_usage(owner_id) VALUES(g.owner_id) ON CONFLICT DO NOTHING;
    UPDATE public.live_journal_usage SET reserved=reserved+n WHERE owner_id=g.owner_id AND stored+reserved+n<=4294967296;
    IF NOT FOUND THEN RAISE EXCEPTION 'Journal quota exceeded' USING ERRCODE='P0004'; END IF;
    INSERT INTO public.live_journal_segments(generation,first_seq,last_seq,descriptor,object_key,claim,runs,bytes,earliest,latest,latest_run,expires_at)
      VALUES(g.id,lo,hi,d,g.id::text||'/'||lo||'-'||hi||'-'||(d->>'hash')||'.pack',token,ids,n,
        (d->>'startedMin')::timestamptz,(d->>'startedMax')::timestamptz,newest,now()+interval '2 minutes') RETURNING * INTO s;
  END IF;
  IF p_action='reserve' AND s.published_at IS NULL THEN
    UPDATE public.live_journal_segments SET expires_at=now()+interval '2 minutes' WHERE generation=g.id AND first_seq=lo;
  END IF;
  IF p_action='publish' AND s.published_at IS NULL THEN
    IF s.expires_at<=now() THEN RAISE EXCEPTION 'Expired journal claim'; END IF;
    IF lo<>g.published+1 THEN RAISE EXCEPTION 'Missing journal prefix'; END IF;
    UPDATE public.live_journal_segments SET published_at=now() WHERE generation=g.id AND first_seq=lo RETURNING * INTO s;
    UPDATE public.live_journal_generations SET published=hi,successes=successes+(d#>>'{totals,success}')::int,
      failures=failures+(d#>>'{totals,failed}')::int,cancellations=cancellations+(d#>>'{totals,cancelled}')::int WHERE id=g.id;
    UPDATE public.live_journal_usage SET reserved=reserved-n,stored=stored+n WHERE owner_id=g.owner_id;
  END IF;
  RETURN jsonb_build_object('key',s.object_key,'published',s.published_at IS NOT NULL);
END $$;

-- A settled generation has already recorded local confirmation through cutoff.
-- Apply the same rule to the original stop RPC and all cascade/clear paths.
CREATE FUNCTION public.guard_journal_activation() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE g public.live_journal_generations;
BEGIN
  SELECT * INTO g FROM public.live_journal_generations WHERE activation=OLD.id AND state<>'cleared' FOR UPDATE;
  IF FOUND THEN
    IF TG_OP='DELETE' OR NEW.history_cleared_at IS NOT NULL THEN
      IF g.state<>'settled' OR NOT (OLD.stream_history_drained OR OLD.protected_live_terminal IS NOT NULL) THEN RAISE EXCEPTION 'Journal still draining' USING ERRCODE='40001'; END IF;
      UPDATE public.live_journal_generations SET state='cleared',clear_epoch=clear_epoch+1 WHERE id=g.id;
      UPDATE public.live_journal_segments SET remove_after=greatest(now(),expires_at) WHERE generation=g.id;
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
CREATE TRIGGER guard_journal_activation BEFORE UPDATE OR DELETE ON public.live_strategies
  FOR EACH ROW EXECUTE FUNCTION public.guard_journal_activation();

CREATE FUNCTION public.guard_journal_run() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS (SELECT FROM public.live_journal_generations WHERE activation=NEW.execution_id) THEN
    RAISE EXCEPTION 'Journal history cannot also publish SQL runs' USING ERRCODE='40001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_journal_run BEFORE INSERT OR UPDATE OF execution_id ON public.workflow_runs
  FOR EACH ROW WHEN (NEW.execution_id IS NOT NULL) EXECUTE FUNCTION public.guard_journal_run();

ALTER FUNCTION public.clear_live_execution_history_batch(uuid,uuid,uuid)
  RENAME TO clear_legacy_live_execution_history_batch;
REVOKE ALL ON FUNCTION public.clear_legacy_live_execution_history_batch(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Tombstone only the journal. In particular, keep the protected activation,
-- graph, source and terminal evidence under their existing immutable contract.
CREATE FUNCTION public.clear_live_execution_history_batch(p_user_id uuid,p_workflow_id uuid,p_execution_id uuid)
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
  UPDATE public.live_journal_segments SET remove_after=greatest(now(),expires_at) WHERE generation=g.id;
  RETURN jsonb_build_object('deleted',g.published,'hasMore',false);
END $$;
REVOKE ALL ON FUNCTION public.clear_live_execution_history_batch(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.clear_live_execution_history_batch(uuid,uuid,uuid) TO service_role;

CREATE FUNCTION public.live_journal_read(p_action text,p_input jsonb) RETURNS jsonb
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
          AND EXISTS (SELECT FROM public.live_journal_segments s WHERE s.generation=g.id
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
    FROM public.live_journal_segments s JOIN public.live_journal_generations g ON g.id=s.generation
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

CREATE FUNCTION public.live_journal_ready() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT public.live_history_packs_ready()
    AND EXISTS (SELECT FROM storage.buckets WHERE id='live-history' AND NOT public AND file_size_limit=16777216
      AND allowed_mime_types=ARRAY['application/octet-stream'])
    AND EXISTS (SELECT FROM pg_policy WHERE polrelid='storage.objects'::regclass AND polname='live_history_backend_only' AND NOT polpermissive)
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.workflow_runs'::regclass AND tgname='guard_journal_run' AND tgenabled='O')
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.live_strategies'::regclass AND tgname='guard_journal_activation' AND tgenabled='O')
    AND NOT EXISTS (SELECT FROM pg_class c WHERE c.oid IN ('public.live_journal_generations'::regclass,
      'public.live_journal_segments'::regclass,'public.live_journal_usage'::regclass) AND (NOT relrowsecurity
      OR has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE') OR has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('service_role',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')))
    AND NOT EXISTS (SELECT FROM (VALUES ('public.live_journal_change(text,jsonb)'),('public.live_journal_read(text,jsonb)'),
      ('public.claim_live_journal(jsonb)'),('public.live_journal_ready()')) r(signature)
      LEFT JOIN pg_proc p ON p.oid=to_regprocedure(r.signature) WHERE p.oid IS NULL OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
      OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE'));
$$;
REVOKE ALL ON FUNCTION public.guard_journal_run(),public.guard_journal_activation(),public.live_journal_read(text,jsonb),public.live_journal_change(text,jsonb),
  public.claim_live_journal(jsonb),public.live_journal_ready() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.live_journal_read(text,jsonb),public.live_journal_change(text,jsonb),
  public.claim_live_journal(jsonb),public.live_journal_ready() TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
