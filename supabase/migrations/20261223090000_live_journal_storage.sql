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
  source jsonb NOT NULL, binding text CHECK (binding ~ '^[a-f0-9]{64}$'),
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
  PRIMARY KEY(generation, first_seq),
  CHECK (last_seq >= first_seq AND last_seq-first_seq < 1536 AND cardinality(runs)=last_seq-first_seq+1 AND earliest <= latest)
);
CREATE UNIQUE INDEX live_journal_one_claim ON public.live_journal_segments(generation) WHERE published_at IS NULL;
CREATE INDEX live_journal_by_run ON public.live_journal_segments USING gin(runs);
CREATE INDEX live_journal_recent ON public.live_journal_segments(generation,latest DESC,latest_run DESC);
CREATE INDEX live_journal_cleanup ON public.live_journal_segments(remove_after) WHERE removed_at IS NULL;
CREATE TABLE public.live_journal_usage (
  owner_id uuid PRIMARY KEY, reserved bigint NOT NULL DEFAULT 0 CHECK(reserved >= 0),
  stored bigint NOT NULL DEFAULT 0 CHECK(stored >= 0)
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
  g public.live_journal_generations; pin uuid;
BEGIN
  IF public.live_journal_ready() IS NOT TRUE OR octet_length(src::text)>16384
      OR src#>>'{provenance,consumerGroup}' IS DISTINCT FROM 'synthetic'
      OR src#>>'{provenance,activation,workflowVersionId}' IS DISTINCT FROM '00000000-0000-0000-0000-000000000000' THEN RAISE EXCEPTION 'Journal unavailable'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:'||aid::text,0));
  SELECT * INTO g FROM public.live_journal_generations WHERE activation=aid FOR UPDATE;
  IF NOT FOUND THEN
    IF public.claim_stream_history_activation(uid,wid,aid,rev,true,false) IS NOT TRUE THEN RAISE EXCEPTION 'Claim failed'; END IF;
    SELECT workflow_version_id INTO STRICT pin FROM public.live_strategies WHERE id=aid AND user_id=uid AND workflow_id=wid;
    INSERT INTO public.live_journal_generations(id,activation,owner_id,workflow,version_id,revision,spool,fence,source)
      VALUES(gen,aid,uid,wid,pin,rev,volume,token,jsonb_set(src,'{provenance,activation,workflowVersionId}',to_jsonb(pin)))
      RETURNING * INTO g;
    UPDATE public.live_strategies SET metrics_context=metrics_context || jsonb_build_object('journalGeneration',gen)
      WHERE id=aid;
  ELSIF (g.id,g.owner_id,g.workflow,g.revision,g.spool,g.fence,g.source,g.state) IS DISTINCT FROM
    (gen,uid,wid,rev,volume,token,jsonb_set(src,'{provenance,activation,workflowVersionId}',to_jsonb(g.version_id)),'claimed'::text)
    OR NOT public.claim_stream_history_activation(uid,wid,aid,rev,true,true)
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
  SELECT * INTO STRICT g FROM public.live_journal_generations WHERE id=(p_input->>'generation')::uuid
    AND spool=(p_input->>'spool')::uuid AND fence=(p_input->>'fence')::uuid
    AND clear_epoch=(p_input->>'epoch')::integer FOR UPDATE;
  IF p_action='defer' AND g.state='cleared' THEN
    UPDATE public.live_journal_segments SET retries=retries+1,
      remove_after=now()+make_interval(secs=>least(3600, 10 * power(2,least(retries,9))) + random()*5)
      WHERE generation=g.id AND object_key=p_input->>'key' AND removed_at IS NULL;
    RETURN 'true';
  END IF;
  IF p_action='removed' AND g.state='cleared' THEN
    UPDATE public.live_journal_segments SET removed_at=now() WHERE generation=g.id AND object_key=p_input->>'key'
      AND remove_after <= now() AND removed_at IS NULL RETURNING * INTO s;
    IF FOUND THEN UPDATE public.live_journal_usage SET stored=stored-s.bytes WHERE owner_id=g.owner_id; END IF;
    RETURN 'true';
  END IF;
  IF g.state='cleared' OR NOT EXISTS (
    SELECT FROM public.live_strategies a JOIN public.workflows w ON w.id=a.workflow_id AND w.user_id=a.user_id
      JOIN public.workflow_versions v ON v.id=a.workflow_version_id AND v.workflow_id=w.id
    WHERE a.id=g.activation AND a.execution_id=g.activation AND a.user_id=g.owner_id AND a.workflow_id=g.workflow
      AND a.workflow_version_id=g.version_id AND a.source_workflow_revision=g.revision AND v.source_workflow_revision=g.revision
      AND a.history_cleared_at IS NULL AND a.protected_live_source IS NULL AND a.mode='live'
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
      IF g.state<>'settled' OR NOT OLD.stream_history_drained THEN RAISE EXCEPTION 'Journal still draining' USING ERRCODE='40001'; END IF;
      UPDATE public.live_journal_generations SET state='cleared',clear_epoch=clear_epoch+1 WHERE id=g.id;
      UPDATE public.live_journal_segments SET remove_after=greatest(now(),expires_at) WHERE generation=g.id;
    ELSIF NEW.metrics_context->>'journalGeneration' IS DISTINCT FROM g.id::text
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

CREATE FUNCTION public.live_journal_read(p_action text,p_input jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE uid uuid := (p_input->>'owner')::uuid; wid uuid := (p_input->>'workflow')::uuid;
  aid uuid := (p_input->>'activation')::uuid; rid uuid := (p_input->>'run')::uuid;
  asc_order boolean := coalesce((p_input->>'ascending')::boolean,false);
  result jsonb;
BEGIN
  IF p_action='cleanup' THEN
    SELECT jsonb_build_object('key',s.object_key,'generation',g.id,'epoch',g.clear_epoch,'fence',g.fence,'spool',g.spool)
      INTO result FROM public.live_journal_segments s JOIN public.live_journal_generations g ON g.id=s.generation
      WHERE g.spool=(p_input->>'spool')::uuid AND g.state='cleared' AND s.removed_at IS NULL AND s.remove_after<=now()
      ORDER BY s.remove_after LIMIT 1;
    RETURN result;
  END IF;
  IF p_action='resolve' THEN
    SELECT jsonb_build_object('mode',g.mode,'generation',g.id,'version',g.version_id,'binding',g.binding,
      'nodes',v.node_count,'edges',v.edge_count,'epoch',g.clear_epoch,'published',g.published::text,'cutoff',g.cutoff::text,'state',g.state,'drained',a.stream_history_drained)
      INTO result FROM public.live_journal_generations g JOIN public.live_strategies a ON a.id=g.activation
      JOIN public.workflows w ON w.id=g.workflow AND w.user_id=g.owner_id
      JOIN public.workflow_versions v ON v.id=g.version_id AND v.workflow_id=g.workflow AND v.source_workflow_revision=g.revision
      WHERE g.owner_id=uid AND g.workflow=wid AND g.activation=aid AND a.user_id=uid AND a.workflow_id=wid
      AND a.execution_id=aid AND a.workflow_version_id=g.version_id AND a.source_workflow_revision=g.revision
      AND a.mode='live' AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL AND g.state<>'cleared' AND a.metrics_context->>'journalGeneration'=g.id::text;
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
  IF p_action='dashboard' THEN
    SELECT jsonb_build_object('total',count(*),'success',count(*) FILTER (WHERE r.status='success'))
      INTO result FROM public.workflow_runs r JOIN public.workflows w ON w.id=r.workflow_id
      WHERE w.user_id=uid AND r.scope_snapshot->>'backtestParentRunId' IS NULL;
    RETURN (SELECT jsonb_build_object('total',(result->>'total')::bigint+coalesce(sum(g.published),0),
      'success',(result->>'success')::bigint+coalesce(sum(g.successes),0))
      FROM public.live_journal_generations g JOIN public.workflows w ON w.id=g.workflow AND w.user_id=uid
      WHERE g.owner_id=uid AND g.state<>'cleared');
  END IF;
  IF p_action IS DISTINCT FROM 'packs' OR uid IS NULL THEN RAISE EXCEPTION 'Invalid journal read'; END IF;
  SELECT coalesce(jsonb_agg(pack),'[]'::jsonb) INTO result FROM (
    SELECT jsonb_build_object('generation',g.id,'source',g.source,'epoch',g.clear_epoch,'name',w.name,
      'directory',s.descriptor,'key',s.object_key) pack
    FROM public.live_journal_segments s JOIN public.live_journal_generations g ON g.id=s.generation
    JOIN public.live_strategies a ON a.id=g.activation AND a.execution_id=g.activation AND a.user_id=g.owner_id
      AND a.workflow_id=g.workflow AND a.workflow_version_id=g.version_id AND a.source_workflow_revision=g.revision
    JOIN public.workflows w ON w.id=g.workflow AND w.user_id=g.owner_id
    JOIN public.workflow_versions v ON v.id=g.version_id AND v.workflow_id=g.workflow AND v.source_workflow_revision=g.revision
    WHERE a.mode='live' AND a.protected_live_source IS NULL AND g.owner_id=uid AND (wid IS NULL OR g.workflow=wid) AND (aid IS NULL OR g.activation=aid)
      AND g.state<>'cleared' AND a.history_cleared_at IS NULL AND s.published_at IS NOT NULL
      AND a.metrics_context->>'journalGeneration'=g.id::text
      AND s.last_seq<=least(g.published,(p_input->>'cutoff')::bigint)
      AND (rid IS NULL OR s.runs @> ARRAY[rid])
      AND (NOT (p_input ? 'keys') OR (p_input->'keys') ? s.object_key)
      AND (p_input->>'from' IS NULL OR s.latest>=(p_input->>'from')::timestamptz)
      AND (p_input->>'to' IS NULL OR s.earliest<(p_input->>'to')::timestamptz)
    ORDER BY CASE WHEN asc_order THEN s.earliest END, CASE WHEN NOT asc_order THEN s.latest END DESC,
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
