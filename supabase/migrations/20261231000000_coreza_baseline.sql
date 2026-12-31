-- Coreza consolidated schema for fresh Supabase projects
-- Source: dev ff584210, including migration 20261230100000.
-- Run as the postgres migration role on an empty, provisioned Supabase project.
-- Supabase supplies the platform schemas, roles, and supabase_realtime publication.
-- For existing projects, use Coreza Setup. Append forward changes as described in docs/SETUP.md.
-- Contains application DDL and the two required Storage bucket definitions.

BEGIN;

DO $coreza_fresh_project$
BEGIN
  IF EXISTS (
    SELECT FROM pg_catalog.pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  ) OR EXISTS (
    SELECT FROM storage.buckets WHERE id IN ('backtest-history', 'live-history')
  ) THEN
    RAISE EXCEPTION 'The Coreza baseline requires a fresh Supabase project';
  END IF;
END
$coreza_fresh_project$;

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

SET LOCAL standard_conforming_strings = on;
SET LOCAL search_path = '';
SET LOCAL check_function_bodies = false;

--
-- Name: admit_queued_live_run("uuid", "uuid", "uuid", "uuid", bigint, "text"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."admit_queued_live_run"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_activation_id" "uuid", "p_version_id" "uuid", "p_revision" bigint, "p_schedule_key" "text") RETURNS "uuid"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
DECLARE w public.workflows; a public.live_strategies; v public.workflow_versions; run_id uuid;
BEGIN
  IF p_activation_id IS NULL OR p_version_id IS NULL OR p_revision IS NULL
    OR NOT public.queued_live_graph_references_ready() THEN
    RAISE EXCEPTION 'Queued live graph binding is missing' USING ERRCODE = '40001';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('protected-live-history:' || p_activation_id::text, 0));
  SELECT * INTO w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND OR NOT w.is_active OR w.active_execution_id IS DISTINCT FROM p_activation_id THEN RETURN NULL; END IF;
  IF w.active_workflow_version_id IS NULL THEN
    SELECT * INTO a FROM public.live_strategies WHERE id = p_activation_id AND execution_id = id
      AND user_id = w.user_id AND workflow_id = w.id AND mode = 'live' AND status = 'running'
      AND protected_live_source IS NULL AND NOT (coalesce(metrics_context, '{}'::jsonb) ? 'stop_token')
      AND metrics_context ->> 'executionMode' IS DISTINCT FROM 'protected' AND history_cleared_at IS NULL
      AND workflow_version_id = p_version_id AND source_workflow_revision = p_revision FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  ELSIF w.active_workflow_version_id IS DISTINCT FROM p_version_id THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v FROM public.workflow_versions WHERE id = p_version_id AND workflow_id = w.id
    AND source_workflow_revision = p_revision FOR SHARE;
  IF NOT FOUND OR v.node_count IS DISTINCT FROM jsonb_array_length(v.nodes)
    OR v.edge_count IS DISTINCT FROM jsonb_array_length(v.edges)
    OR NOT (CASE WHEN p_schedule_key IS NOT NULL THEN v.nodes @> '[{"name":"Scheduler"}]'::jsonb
      ELSE v.nodes @> '[{"node_type":"trigger","executionMode":"webhook_listening"}]'::jsonb
        OR v.nodes @> '[{"node_type":"trigger","subCategory":"webhook"}]'::jsonb END) THEN
    RAISE EXCEPTION 'Invalid queued live graph reference' USING ERRCODE = '40001';
  END IF;
  INSERT INTO public.workflow_runs (workflow_id, initiated_by, execution_id, workflow_version_id, source_workflow_revision,
    status, schedule_key, scope_snapshot, nodes, edges, node_clusters, node_count, edge_count)
  VALUES (w.id, w.user_id, a.id, v.id, v.source_workflow_revision, 'queued', p_schedule_key,
    jsonb_build_object('liveActivationId', p_activation_id), NULL, NULL, '[]'::jsonb, v.node_count, v.edge_count)
  RETURNING id INTO run_id;
  RETURN run_id;
END $$;


--
-- Name: backtest_history_retirement_issue(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."backtest_history_retirement_issue"() RETURNS "text"
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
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


--
-- Name: backtest_history_retirement_ready(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."backtest_history_retirement_ready"() RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  SELECT public.backtest_history_retirement_issue() IS NULL;
$$;


--
-- Name: backtest_journal_archive_progress("uuid", "uuid", "uuid", boolean, boolean, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."backtest_journal_archive_progress"("p_run_id" "uuid", "p_generation" "uuid", "p_spool_id" "uuid", "p_local_removed" boolean, "p_failed" boolean, "p_missing" boolean) RETURNS "void"
    LANGUAGE "sql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  UPDATE public.backtest_history_archives SET local_removed=local_removed OR p_local_removed,
    archive_error=discarded_at IS NULL AND archived_at IS NULL AND p_failed,
    archive_attempts=CASE WHEN discarded_at IS NULL AND p_failed THEN least(archive_attempts+1,7) ELSE 0 END,
    archive_retry_at=CASE WHEN discarded_at IS NULL AND p_failed THEN
      clock_timestamp()+(least(300,5*(2^archive_attempts))+random()*5)*interval '1 second' END,
    local_missing=discarded_at IS NULL AND p_missing AND archived_at IS NULL
  WHERE run_id=p_run_id AND generation=p_generation AND spool_id=p_spool_id;
$$;


--
-- Name: backtest_journal_is_readable("uuid", "uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."backtest_journal_is_readable"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_generation" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.backtest_history_archives h
    JOIN public.workflow_runs r ON (r.id,r.workflow_id,r.initiated_by)=(h.run_id,h.workflow_id,h.user_id)
    JOIN public.workflows w ON w.id=h.workflow_id AND w.user_id=h.user_id
    WHERE h.run_id=p_run_id AND h.workflow_id=p_workflow_id AND h.user_id=p_user_id
      AND h.generation=p_generation AND h.format_version=2 AND h.discarded_at IS NULL AND h.expired_at IS NULL
      AND (h.expires_at IS NULL OR h.expires_at>statement_timestamp())
  );
$$;


--
-- Name: capture_workflow_version("uuid", "uuid", bigint, "text", "jsonb", "jsonb", "jsonb", boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."capture_workflow_version"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_revision" bigint, "p_name" "text", "p_nodes" "jsonb", "p_edges" "jsonb", "p_clusters" "jsonb", "p_is_active" boolean DEFAULT false) RETURNS "uuid"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE current_name text; existing public.workflow_versions; version_id uuid;
BEGIN
  IF p_revision IS NULL THEN RETURN NULL; END IF;

  -- Serialize version numbering across saves and run starts.
  SELECT w.name INTO STRICT current_name
  FROM public.workflows w WHERE w.id = p_workflow_id AND w.user_id = p_user_id FOR UPDATE;
  SELECT * INTO existing FROM public.workflow_versions
  WHERE workflow_id = p_workflow_id AND source_workflow_revision = p_revision FOR KEY SHARE;

  IF FOUND THEN
    IF (existing.nodes, existing.edges, existing.node_clusters)
      IS DISTINCT FROM (p_nodes, p_edges, p_clusters) THEN
      RAISE EXCEPTION 'Workflow revision does not match its saved run version' USING ERRCODE='40001';
    END IF;
    RETURN existing.id;
  END IF;

  INSERT INTO public.workflow_versions (
    workflow_id, version_number, source_workflow_revision, name, nodes, edges,
    node_clusters, is_active, node_count, edge_count, created_by
  )
  SELECT p_workflow_id, COALESCE(MAX(version_number), 0) + 1, p_revision,
    COALESCE(p_name, current_name), p_nodes, p_edges, p_clusters, p_is_active,
    jsonb_array_length(p_nodes), jsonb_array_length(p_edges), p_user_id
  FROM public.workflow_versions WHERE workflow_id = p_workflow_id
  RETURNING id INTO version_id;
  RETURN version_id;
END $$;


--
-- Name: claim_backtest_history_pack("uuid", "uuid", "uuid", "jsonb", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."claim_backtest_history_pack"("p_run_id" "uuid", "p_generation" "uuid", "p_spool_id" "uuid", "p_segment" "jsonb", "p_claim" "uuid", "p_owner_token" "uuid" DEFAULT NULL::"uuid") RETURNS "text"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: claim_live_journal("jsonb"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."claim_live_journal"("p_registration" "jsonb") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $_$
DECLARE
  src jsonb := p_registration->'source';
  a jsonb := src#>'{provenance,activation}';
  uid uuid := (a->>'tenantId')::uuid; wid uuid := (a->>'workflowId')::uuid;
  aid uuid := (a->>'reportingActivationId')::uuid; rev bigint := (a->>'graphRevision')::bigint;
  gen uuid := (p_registration->>'generation')::uuid; volume uuid := (p_registration->>'spool')::uuid;
  token uuid := (p_registration->>'fence')::uuid;
  g public.live_journal_generations; pin uuid; protected_digest text := p_registration->>'protectedSource';
  ordinary boolean := protected_digest IS NULL
    AND (src#>>'{provenance,consumerGroup}') IS NOT DISTINCT FROM ('strategy-group:'||aid::text)
    AND coalesce(src#>>'{authority,epoch}','') ~ '^[a-f0-9]{40}$';
BEGIN
  IF public.live_journal_ready() IS NOT TRUE OR octet_length(src::text)>16384
      OR (protected_digest IS NULL AND ((NOT ordinary AND src#>>'{provenance,consumerGroup}' IS DISTINCT FROM 'synthetic')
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
      || CASE WHEN ordinary THEN '{"ordinaryJournal":true}'::jsonb ELSE '{}'::jsonb END
      WHERE id=aid;
  ELSIF (g.id,g.owner_id,g.workflow,g.revision,g.spool,g.fence,g.source,g.state,g.protected_source) IS DISTINCT FROM
    (gen,uid,wid,rev,volume,token,jsonb_set(src,'{provenance,activation,workflowVersionId}',to_jsonb(g.version_id)),'claimed'::text,protected_digest)
    OR (protected_digest IS NULL AND NOT public.claim_stream_history_activation(uid,wid,aid,rev,true,true))
    THEN RAISE EXCEPTION 'Conflicting journal claim'; END IF;
  RETURN g.source;
END $_$;


--
-- Name: claim_protected_reporting_activation("uuid", "uuid", "uuid", bigint, "uuid", "text", boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."claim_protected_reporting_activation"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_activation_id" "uuid", "p_expected_revision" bigint, "p_version_id" "uuid", "p_source_digest" "text", "p_verify_only" boolean) RETURNS "text"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $_$
BEGIN
  IF p_user_id IS NULL OR p_workflow_id IS NULL OR p_activation_id IS NULL OR p_version_id IS NULL
      OR p_expected_revision IS NULL OR p_expected_revision < 0 OR p_verify_only IS NULL
      OR p_source_digest IS NULL OR p_source_digest !~ '^[0-9a-f]{64}$' THEN RETURN 'conflict'; END IF;
  IF NOT public.protected_live_history_ready() THEN RETURN 'ineligible'; END IF;
  RETURN public.claim_reporting_activation_internal(p_user_id, p_workflow_id, p_activation_id, p_expected_revision,
    p_version_id, p_source_digest, p_verify_only);
END $_$;


--
-- Name: claim_queued_live_activation("uuid", "uuid", "uuid", bigint, boolean, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."claim_queued_live_activation"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid", "p_expected_revision" bigint, "p_reporting" boolean, "p_verify_only" boolean) RETURNS boolean
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
DECLARE w public.workflows; v public.workflow_versions; version_id uuid;
BEGIN
  IF p_user_id IS NULL OR p_workflow_id IS NULL OR p_execution_id IS NULL
    OR p_expected_revision IS NULL OR p_expected_revision NOT BETWEEN 0 AND 9007199254740991
    OR p_reporting IS NULL OR p_verify_only IS NULL OR NOT public.queued_live_graph_references_ready() THEN
    RAISE EXCEPTION 'Queued live graph reference capability unavailable' USING ERRCODE = '40001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:' || p_execution_id::text, 0));
  SELECT * INTO STRICT w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF p_verify_only THEN
    RETURN w.active_execution_id IS NOT DISTINCT FROM p_execution_id AND (
      (p_reporting AND w.is_active AND w.active_workflow_version_id IS NULL AND EXISTS (
        SELECT 1 FROM public.live_strategies a WHERE a.id = p_execution_id AND a.execution_id = a.id
          AND a.workflow_id = w.id AND a.user_id = w.user_id AND a.mode = 'live' AND a.status = 'pending'
          AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL
          AND a.source_workflow_revision = p_expected_revision AND a.workflow_version_id IS NOT NULL))
      OR (NOT p_reporting AND NOT w.is_active AND EXISTS (
        SELECT 1 FROM public.workflow_versions WHERE id = w.active_workflow_version_id
          AND workflow_id = w.id AND source_workflow_revision = p_expected_revision)));
  END IF;
  IF w.is_active OR w.active_workflow_version_id IS NOT NULL OR w.revision IS DISTINCT FROM p_expected_revision
    OR EXISTS (SELECT 1 FROM public.live_strategies WHERE id = p_execution_id)
    OR EXISTS (SELECT 1 FROM public.workflow_runs WHERE workflow_id = w.id
      AND (execution_id = p_execution_id OR scope_snapshot ->> 'liveActivationId' = p_execution_id::text)) THEN
    RAISE EXCEPTION 'Queued live activation claim conflict' USING ERRCODE = '40001';
  END IF;
  IF p_reporting THEN
    IF public.claim_reporting_activation_internal(p_user_id, p_workflow_id, p_execution_id,
        p_expected_revision, NULL, NULL, false) IS DISTINCT FROM 'claimed' THEN
      RAISE EXCEPTION 'Queued reporting claim conflict' USING ERRCODE = '40001';
    END IF;
    SELECT workflow_version_id INTO version_id FROM public.live_strategies WHERE id = p_execution_id;
  ELSE
    version_id := public.capture_workflow_version(w.user_id, w.id, w.revision, w.name, w.nodes, w.edges, w.node_clusters);
    UPDATE public.workflows SET active_execution_id = p_execution_id, active_workflow_version_id = version_id,
      schedule_cron = NULL, updated_at = now() WHERE id = w.id;
  END IF;
  SELECT * INTO v FROM public.workflow_versions WHERE id = version_id AND workflow_id = w.id FOR SHARE;
  IF NOT FOUND OR v.source_workflow_revision IS DISTINCT FROM w.revision
    OR (v.nodes, v.edges, v.node_clusters) IS DISTINCT FROM (w.nodes, w.edges, w.node_clusters)
    OR v.node_count IS DISTINCT FROM jsonb_array_length(v.nodes)
    OR v.edge_count IS DISTINCT FROM jsonb_array_length(v.edges)
    OR NOT (v.nodes @> '[{"name":"Scheduler"}]'::jsonb
      OR v.nodes @> '[{"node_type":"trigger","executionMode":"webhook_listening"}]'::jsonb
      OR v.nodes @> '[{"node_type":"trigger","subCategory":"webhook"}]'::jsonb) THEN
    RAISE EXCEPTION 'Queued live graph version unavailable' USING ERRCODE = '40001';
  END IF;
  RETURN true;
END $$;


--
-- Name: claim_reference_live_activation("uuid", "uuid", "uuid", bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."claim_reference_live_activation"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid", "p_expected_revision" bigint) RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: claim_reporting_activation("uuid", "uuid", "uuid", bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."claim_reporting_activation"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid", "p_expected_revision" bigint DEFAULT NULL::bigint) RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
BEGIN
  PERFORM public.claim_reporting_activation_internal(p_user_id, p_workflow_id, p_execution_id, p_expected_revision, NULL, NULL, false);
END $$;


--
-- Name: claim_reporting_activation_internal("uuid", "uuid", "uuid", bigint, "uuid", "text", boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."claim_reporting_activation_internal"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_activation_id" "uuid", "p_expected_revision" bigint, "p_version_id" "uuid", "p_source_digest" "text", "p_verify_only" boolean) RETURNS "text"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE
  w public.workflows;
  activation public.live_strategies;
  graph public.workflow_versions;
  version_id uuid;
BEGIN
  -- Order: activation advisory key, workflow, version, reporting activation.
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:' || p_activation_id::text, 0));
  SELECT * INTO STRICT w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF p_source_digest IS NOT NULL THEN
    SELECT * INTO graph FROM public.workflow_versions
      WHERE id = p_version_id AND workflow_id = w.id AND source_workflow_revision = p_expected_revision FOR SHARE;
    IF NOT FOUND THEN RETURN 'conflict'; END IF;
    SELECT * INTO activation FROM public.live_strategies WHERE id = p_activation_id FOR SHARE;
    IF FOUND THEN
      IF activation.mode = 'live' AND activation.user_id = p_user_id AND activation.workflow_id = w.id
          AND activation.execution_id = p_activation_id AND activation.workflow_version_id = graph.id
          AND activation.source_workflow_revision = p_expected_revision AND activation.protected_live_source = p_source_digest
          AND activation.history_cleared_at IS NULL AND activation.status = 'pending'
          AND w.is_active AND w.active_execution_id = p_activation_id THEN RETURN 'verified'; END IF;
      RETURN 'conflict';
    END IF;
    IF p_verify_only THEN RETURN 'absent'; END IF;
    IF w.is_active IS DISTINCT FROM false OR w.active_execution_id IS NOT NULL
        OR w.revision IS DISTINCT FROM p_expected_revision
        OR (graph.nodes, graph.edges, graph.node_clusters) IS DISTINCT FROM (w.nodes, w.edges, w.node_clusters)
        OR EXISTS (SELECT 1 FROM public.workflow_runs WHERE execution_id = p_activation_id) THEN RETURN 'conflict'; END IF;
  END IF;

  IF w.is_active THEN RAISE EXCEPTION 'Workflow is already active' USING ERRCODE = '40001'; END IF;
  IF p_expected_revision IS NOT NULL AND w.revision IS DISTINCT FROM p_expected_revision THEN
    RAISE EXCEPTION 'Workflow changed during activation. Retry with the latest revision.' USING ERRCODE = '40001';
  END IF;
  version_id := public.capture_workflow_version(p_user_id, w.id, w.revision, w.name, w.nodes, w.edges, w.node_clusters);
  IF p_source_digest IS NOT NULL AND version_id IS DISTINCT FROM p_version_id THEN RETURN 'conflict'; END IF;
  INSERT INTO public.live_strategies (id, mode, user_id, workflow_id, execution_id, name, status, started_at,
    source_workflow_revision, workflow_version_id, metrics_context, protected_live_source)
  VALUES (p_activation_id, 'live', p_user_id, w.id, p_activation_id, w.name, 'pending', now(), w.revision, version_id,
    '{"source":"live","granularity":"intraday","initial_capital":"unavailable","average_trade_return_unit":"percent","avg_holding_period_unit":"milliseconds"}'::jsonb
      || CASE WHEN p_source_digest IS NULL THEN '{}'::jsonb ELSE '{"executionMode":"protected"}'::jsonb END,
    p_source_digest);
  UPDATE public.workflows SET is_active = true, active_execution_id = p_activation_id, updated_at = now() WHERE id = w.id;
  RETURN 'claimed';
END $$;


--
-- Name: claim_reporting_stop("uuid", "uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."claim_reporting_stop"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid", "p_token" "uuid") RETURNS boolean
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE w public.workflows; r public.live_strategies;
BEGIN
  SELECT * INTO STRICT w FROM public.workflows WHERE id=p_workflow_id AND user_id=p_user_id FOR UPDATE;
  IF NOT w.is_active OR w.active_execution_id IS DISTINCT FROM p_execution_id THEN RETURN false; END IF;
  SELECT * INTO STRICT r FROM public.live_strategies WHERE id=p_execution_id AND mode='live' AND user_id=p_user_id AND workflow_id=p_workflow_id FOR UPDATE;
  IF r.status='pending' THEN RAISE EXCEPTION 'Activation is still starting'; END IF;
  IF r.metrics_context ? 'stop_token' THEN RAISE EXCEPTION 'Activation stop is in progress'; END IF;
  UPDATE public.live_strategies SET metrics_context=metrics_context || jsonb_build_object('stop_token',p_token::text,'data_revision',(coalesce((metrics_context->>'data_revision')::bigint,0)+1)::text) WHERE id=r.id;
  RETURN true;
END $$;


--
-- Name: claim_stream_history_activation("uuid", "uuid", "uuid", bigint, boolean, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."claim_stream_history_activation"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid", "p_revision" bigint, "p_reporting" boolean, "p_verify_only" boolean) RETURNS boolean
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: clear_backtest_execution_history("uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."clear_backtest_execution_history"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_run_id" "uuid") RETURNS bigint
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE run_status text; deleted bigint; cleared bigint;
BEGIN
  SELECT r.status INTO run_status FROM public.workflow_runs r
  WHERE r.id = p_run_id AND r.workflow_id = p_workflow_id AND r.initiated_by = p_user_id
    AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
    AND (r.scope_snapshot ->> 'executionMode' = 'backtest' OR r.scope_snapshot ->> 'barHistory' = 'true')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest run not found' USING ERRCODE='P0002'; END IF;
  IF run_status NOT IN ('success','failed','cancelled') THEN
    RAISE EXCEPTION 'Wait for the backtest to finish before clearing its history' USING ERRCODE='40001';
  END IF;
  DELETE FROM public.workflow_runs
  WHERE workflow_id = p_workflow_id AND initiated_by = p_user_id
    AND scope_snapshot ->> 'backtestParentRunId' = p_run_id::text AND status IN ('success','failed','cancelled');
  GET DIAGNOSTICS deleted = ROW_COUNT;
  UPDATE public.workflow_runs SET result = NULL WHERE id = p_run_id AND result IS NOT NULL;
  GET DIAGNOSTICS cleared = ROW_COUNT;
  RETURN deleted + cleared;
END $$;


--
-- Name: clear_backtest_execution_history_batch("uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."clear_backtest_execution_history_batch"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_run_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE
  batch_size CONSTANT integer := 250;
  run_status text;
  deleted bigint;
  cleared bigint;
BEGIN
  SELECT r.status INTO run_status FROM public.workflow_runs r
  WHERE r.id = p_run_id AND r.workflow_id = p_workflow_id AND r.initiated_by = p_user_id
    AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
    AND (r.scope_snapshot ->> 'executionMode' = 'backtest' OR r.scope_snapshot ->> 'barHistory' = 'true')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest run not found' USING ERRCODE='P0002'; END IF;
  IF run_status NOT IN ('success','failed','cancelled') THEN
    RAISE EXCEPTION 'Wait for the backtest to finish before clearing its history' USING ERRCODE='40001';
  END IF;
  DELETE FROM public.workflow_runs r
  WHERE r.id = ANY(ARRAY(
    SELECT id FROM public.workflow_runs
    WHERE workflow_id = p_workflow_id AND initiated_by = p_user_id
      AND scope_snapshot ->> 'backtestParentRunId' = p_run_id::text AND status IN ('success','failed','cancelled')
    ORDER BY started_at, id LIMIT batch_size
    FOR UPDATE
  ));
  GET DIAGNOSTICS deleted = ROW_COUNT;
  -- Keep the parent and its workflow version. Clear its log after the bar rows.
  IF deleted = batch_size THEN
    RETURN jsonb_build_object('deleted', deleted, 'hasMore', true);
  END IF;
  UPDATE public.workflow_runs SET result = NULL WHERE id = p_run_id AND result IS NOT NULL;
  GET DIAGNOSTICS cleared = ROW_COUNT;
  RETURN jsonb_build_object('deleted', deleted + cleared, 'hasMore', false);
END $$;


--
-- Name: clear_backtest_journal("uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."clear_backtest_journal"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_run_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
DECLARE result jsonb;
BEGIN
  PERFORM 1 FROM public.users WHERE user_id=p_user_id FOR KEY SHARE;
  PERFORM 1 FROM public.workflows WHERE id=p_workflow_id AND user_id=p_user_id FOR KEY SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Backtest workflow not found' USING ERRCODE='P0002'; END IF;
  result := public.clear_backtest_execution_history_batch(p_user_id,p_workflow_id,p_run_id);
  RETURN result || jsonb_build_object('deleted',(result->>'deleted')::bigint + public.discard_backtest_journal(p_run_id));
END $$;


--
-- Name: clear_legacy_live_execution_history_batch("uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."clear_legacy_live_execution_history_batch"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE
  batch_size CONSTANT integer := 250;
  deleted bigint;
  active_id uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM public.workflow_runs r WHERE r.workflow_id = p_workflow_id
      AND r.initiated_by = p_user_id AND r.execution_id = p_execution_id
      AND r.scope_snapshot ->> 'liveActivationId' = p_execution_id::text) THEN
    SELECT w.active_execution_id INTO STRICT active_id FROM public.workflows w
      WHERE w.id = p_workflow_id AND w.user_id = p_user_id FOR UPDATE;
    IF active_id = p_execution_id OR EXISTS (SELECT 1 FROM public.workflow_runs r
        WHERE r.workflow_id = p_workflow_id AND r.initiated_by = p_user_id AND r.execution_id = p_execution_id
          AND r.status IN ('queued','running','cancelling')) THEN
      RAISE EXCEPTION 'Queued live activation is still draining' USING ERRCODE = '40001';
    END IF;
  END IF;
  PERFORM 1 FROM public.live_strategies
  WHERE id = p_execution_id AND mode = 'live' AND user_id = p_user_id AND workflow_id = p_workflow_id
    AND status IN ('completed','failed','cancelled')
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Live activation is unavailable or still running' USING ERRCODE='40001'; END IF;
  DELETE FROM public.workflow_runs r
  WHERE r.id = ANY(ARRAY(
    SELECT id FROM public.workflow_runs
    WHERE workflow_id = p_workflow_id AND initiated_by = p_user_id AND execution_id = p_execution_id
      AND scope_snapshot ->> 'backtestParentRunId' IS NULL AND status IN ('success','failed','cancelled')
    ORDER BY started_at, id LIMIT batch_size
    FOR UPDATE
  ));
  GET DIAGNOSTICS deleted = ROW_COUNT;
  -- Leave the history visible and retryable until the last batch succeeds.
  IF deleted < batch_size THEN
    UPDATE public.live_strategies SET history_cleared_at = now()
    WHERE id = p_execution_id AND history_cleared_at IS NULL;
  END IF;
  RETURN jsonb_build_object('deleted', deleted, 'hasMore', deleted = batch_size);
END $$;


--
-- Name: clear_live_execution_history("uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."clear_live_execution_history"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid") RETURNS bigint
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE deleted bigint;
BEGIN
  UPDATE public.live_strategies SET history_cleared_at = COALESCE(history_cleared_at, now())
  WHERE id = p_execution_id AND mode = 'live' AND user_id = p_user_id AND workflow_id = p_workflow_id
    AND status IN ('completed','failed','cancelled');
  IF NOT FOUND THEN RAISE EXCEPTION 'Live activation is unavailable or still running' USING ERRCODE='40001'; END IF;
  DELETE FROM public.workflow_runs
  WHERE workflow_id = p_workflow_id AND initiated_by = p_user_id AND execution_id = p_execution_id
    AND scope_snapshot ->> 'backtestParentRunId' IS NULL AND status IN ('success','failed','cancelled');
  GET DIAGNOSTICS deleted = ROW_COUNT;
  RETURN deleted;
END $$;


--
-- Name: clear_live_execution_history_batch("uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."clear_live_execution_history_batch"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: cluster_hierarchy_write_ready(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."cluster_hierarchy_write_ready"() RETURNS boolean
    LANGUAGE "sql" SECURITY DEFINER
    SET "search_path" TO 'pg_catalog', 'public'
    AS $$
  SELECT to_regprocedure('public.save_workflow_document(uuid,uuid,bigint,text,jsonb,jsonb,jsonb,uuid,integer)') IS NOT NULL
    AND NOT has_table_privilege('authenticated', 'public.workflows', 'UPDATE')
    AND NOT has_table_privilege('authenticated', 'public.workflows', 'INSERT')
    AND NOT has_table_privilege('anon', 'public.workflows', 'UPDATE')
    AND NOT has_table_privilege('anon', 'public.workflows', 'INSERT')
    AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_nested_workflow_writer'
      AND tgrelid = 'public.workflows'::regclass AND tgenabled = 'O');
$$;


--
-- Name: complete_direct_backtest_report("uuid", "uuid", timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."complete_direct_backtest_report"("p_report_id" "uuid", "p_owner_token" "uuid", "p_completed_at" timestamp with time zone) RETURNS boolean
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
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


--
-- Name: complete_reporting_activation("uuid", "uuid", "uuid", "text"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."complete_reporting_activation"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid", "p_schedule_cron" "text") RETURNS "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE w public.workflows;
BEGIN
  SELECT * INTO STRICT w FROM public.workflows WHERE id=p_workflow_id AND user_id=p_user_id FOR UPDATE;
  IF NOT w.is_active OR w.active_execution_id IS DISTINCT FROM p_execution_id THEN
    RAISE EXCEPTION 'Activation ownership changed during startup'; END IF;
  UPDATE public.live_strategies SET status='running',updated_at=now()
    WHERE id=p_execution_id AND mode='live' AND user_id=p_user_id AND workflow_id=p_workflow_id AND status='pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'Activation is no longer pending'; END IF;
  UPDATE public.workflows SET schedule_cron=p_schedule_cron,updated_at=now() WHERE id=w.id RETURNING * INTO w;
  RETURN to_jsonb(w);
END $$;


--
-- Name: confirm_backtest_journal_cleanup("uuid", "uuid", integer, timestamp with time zone, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."confirm_backtest_journal_cleanup"("p_run_id" "uuid", "p_generation" "uuid", "p_index" integer, "p_cleanup_after" timestamp with time zone, "p_removed" boolean) RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: create_workflow_reference_run("uuid", "uuid", bigint, "uuid", "text"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."create_workflow_reference_run"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_revision" bigint, "p_idempotency_key" "uuid", "p_request_fingerprint" "text") RETURNS "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE
  w public.workflows;
  run public.workflow_runs;
  version_id uuid;
BEGIN
  SELECT * INTO STRICT w FROM public.workflows
    WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF p_revision IS NULL OR w.revision IS DISTINCT FROM p_revision THEN
    RAISE EXCEPTION 'Workflow changed during run admission' USING ERRCODE = '40001';
  END IF;
  PERFORM 1 FROM public.workflow_versions
    WHERE workflow_id = w.id AND source_workflow_revision = w.revision FOR SHARE;
  version_id := public.capture_workflow_version(w.user_id, w.id, w.revision, w.name, w.nodes, w.edges, w.node_clusters);
  INSERT INTO public.workflow_runs (
    workflow_id, initiated_by, status, workflow_version_id, source_workflow_revision,
    nodes, edges, node_clusters, node_count, edge_count, idempotency_key, request_fingerprint
  ) VALUES (
    w.id, w.user_id, 'queued', version_id, w.revision,
    NULL, NULL, '[]'::jsonb, jsonb_array_length(w.nodes), jsonb_array_length(w.edges), p_idempotency_key, p_request_fingerprint
  ) RETURNING * INTO run;
  RETURN jsonb_build_object('id', run.id, 'status', run.status, 'workflow_version_id', run.workflow_version_id,
    'request_fingerprint', run.request_fingerprint);
END $$;


--
-- Name: discard_backtest_journal("uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."discard_backtest_journal"("p_run_id" "uuid") RETURNS bigint
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
DECLARE archived bigint;
BEGIN
  UPDATE public.backtest_history_archives SET discarded_at=clock_timestamp()
    WHERE run_id=p_run_id AND discarded_at IS NULL RETURNING archived_events INTO archived;
  IF NOT FOUND THEN RETURN 0; END IF;
  UPDATE public.history_backtest_segments SET cleanup_after=greatest(claim_until,clock_timestamp())+interval '2 minutes'
    WHERE run_id=p_run_id AND cleanup_after IS NULL;
  RETURN archived;
END $$;


--
-- Name: discard_deleted_backtest_journal(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."discard_deleted_backtest_journal"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
BEGIN
  PERFORM public.discard_backtest_journal(OLD.id);
  RETURN OLD;
END $$;


--
-- Name: expire_backtest_history_archives(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."expire_backtest_history_archives"() RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: finish_direct_backtest("uuid", "uuid", "uuid", "uuid", "text", "text", "jsonb"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."finish_direct_backtest"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_owner_token" "uuid", "p_status" "text", "p_message" "text", "p_result" "jsonb") RETURNS "text"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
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


--
-- Name: finish_direct_backtest_journal("uuid", "uuid", "uuid", "uuid", "text", "text", "jsonb", "uuid", "jsonb", integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."finish_direct_backtest_journal"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_owner_token" "uuid", "p_status" "text", "p_message" "text", "p_result" "jsonb", "p_generation" "uuid", "p_seal" "jsonb", "p_source_events" integer DEFAULT NULL::integer) RETURNS "text"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: finish_stream_history_stop("uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."finish_stream_history_stop"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: guard_backtest_history_insert(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_backtest_history_insert"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  PERFORM public.lock_backtest_history_parent(
    (NEW.scope_snapshot ->> 'backtestParentRunId')::uuid, NEW.workflow_id, NEW.initiated_by
  );
  RETURN NEW;
END $$;


--
-- Name: guard_backtest_workflow_run(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_backtest_workflow_run"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.workflow_run_id IS NOT NULL
    AND (NEW.workflow_id, NEW.user_id) IS DISTINCT FROM (OLD.workflow_id, OLD.user_id) THEN
    RAISE EXCEPTION 'Backtest workflow run ownership is immutable';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.workflow_run_id IS NOT DISTINCT FROM OLD.workflow_run_id THEN
    RETURN NEW;
  END IF;
  IF auth.uid() IS NOT NULL THEN
    IF NEW.workflow_run_id IS NULL AND (TG_OP = 'INSERT' OR pg_trigger_depth() > 1) THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'Backtest workflow run links are managed by the backend';
  END IF;
  IF NEW.workflow_run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.workflow_runs r
    WHERE r.id = NEW.workflow_run_id AND r.workflow_id = NEW.workflow_id AND r.initiated_by = NEW.user_id
      AND r.scope_snapshot ->> 'executionMode' = 'backtest'
      AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
  ) THEN RAISE EXCEPTION 'Invalid backtest workflow run'; END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_direct_backtest_owner(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_direct_backtest_owner"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: guard_direct_backtest_verifier(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_direct_backtest_verifier"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  RAISE EXCEPTION 'Direct backtest verifier is immutable' USING ERRCODE='P0002';
END $$;


--
-- Name: guard_journal_activation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_journal_activation"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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
      OR NEW.metrics_context->>'ordinaryJournal' IS DISTINCT FROM (CASE
        WHEN g.protected_source IS NULL AND g.source#>>'{provenance,consumerGroup}' = 'strategy-group:'||g.activation::text
        THEN 'true' END)
      OR NEW.stream_history_drained AND g.state<>'settled' OR
      (NEW.id,NEW.mode,NEW.execution_id,NEW.workflow_id,NEW.user_id,NEW.workflow_version_id,NEW.source_workflow_revision,NEW.protected_live_source)
       IS DISTINCT FROM (OLD.id,OLD.mode,OLD.execution_id,OLD.workflow_id,OLD.user_id,OLD.workflow_version_id,OLD.source_workflow_revision,OLD.protected_live_source)
      THEN RAISE EXCEPTION 'Journal binding retained' USING ERRCODE='40001'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_journal_run(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_journal_run"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
BEGIN
  IF EXISTS (SELECT FROM public.live_journal_generations WHERE activation=NEW.execution_id) THEN
    RAISE EXCEPTION 'Journal history cannot also publish SQL runs' USING ERRCODE='40001';
  END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_leased_backtest_report(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_leased_backtest_report"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: guard_live_graph_activation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_live_graph_activation"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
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


--
-- Name: guard_live_graph_run(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_live_graph_run"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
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


--
-- Name: guard_live_graph_version(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_live_graph_version"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  IF TG_OP = 'DELETE' OR
    (NEW.id, NEW.workflow_id, NEW.source_workflow_revision, NEW.nodes, NEW.edges, NEW.node_clusters, NEW.node_count, NEW.edge_count)
    IS DISTINCT FROM (OLD.id, OLD.workflow_id, OLD.source_workflow_revision, OLD.nodes, OLD.edges, OLD.node_clusters, OLD.node_count, OLD.edge_count)
  THEN
    IF EXISTS (SELECT 1 FROM public.live_strategies a WHERE a.workflow_version_id = OLD.id AND public.has_retained_live_stream_graph(a))
      OR EXISTS (SELECT 1 FROM public.workflows w WHERE w.active_workflow_version_id = OLD.id)
      OR (TG_OP = 'UPDATE' AND (
        EXISTS (SELECT 1 FROM public.workflow_runs r WHERE r.workflow_version_id = OLD.id)
        OR EXISTS (SELECT 1 FROM public.live_strategies a WHERE a.workflow_version_id = OLD.id AND a.mode = 'live'
          AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL)))
    THEN RAISE EXCEPTION 'Referenced workflow version is immutable' USING ERRCODE = '40001'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_live_graph_workflow(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_live_graph_workflow"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    IF EXISTS (SELECT 1 FROM public.live_strategies a WHERE a.workflow_id = OLD.id AND public.has_retained_live_stream_graph(a))
    THEN RAISE EXCEPTION 'Live graph history requires retained workflow ownership' USING ERRCODE = '40001'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_nested_workflow_writer(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_nested_workflow_writer"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF (NEW.nodes IS DISTINCT FROM OLD.nodes OR NEW.edges IS DISTINCT FROM OLD.edges OR NEW.node_clusters IS DISTINCT FROM OLD.node_clusters)
     AND (EXISTS (SELECT 1 FROM jsonb_array_elements(OLD.node_clusters) c WHERE c ? 'parentClusterId')
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.node_clusters) c WHERE c ? 'parentClusterId'))
     AND current_setting('coreza.cluster_format_version', true) IS DISTINCT FROM '2' THEN
    RAISE EXCEPTION 'cluster-writer-upgrade-required';
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: guard_protected_live_activation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_protected_live_activation"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.protected_live_source IS NOT NULL THEN
      RAISE EXCEPTION 'Protected live activation cannot be deleted' USING ERRCODE = '40001';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.protected_live_source IS NOT NULL THEN
    IF (NEW.id, NEW.execution_id, NEW.mode, NEW.workflow_id, NEW.user_id, NEW.workflow_version_id,
        NEW.source_workflow_revision, NEW.history_cleared_at, NEW.protected_live_source)
       IS DISTINCT FROM (OLD.id, OLD.execution_id, OLD.mode, OLD.workflow_id, OLD.user_id, OLD.workflow_version_id,
        OLD.source_workflow_revision, OLD.history_cleared_at, OLD.protected_live_source)
    THEN RAISE EXCEPTION 'Protected live activation identity is immutable' USING ERRCODE = '40001'; END IF;
  ELSIF NEW.protected_live_source IS NOT NULL AND (TG_OP <> 'INSERT'
      OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid =
        'public.claim_protected_reporting_activation(uuid,uuid,uuid,bigint,uuid,text,boolean)'::regprocedure)))
  THEN RAISE EXCEPTION 'Protected history enrollment authorization required' USING ERRCODE = '40001'; END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_protected_live_run(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_protected_live_run"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE source_digest text;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.protected_live_publication IS NOT NULL THEN
    RAISE EXCEPTION 'Protected live history is immutable' USING ERRCODE = '40001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND NEW.execution_id IS NOT DISTINCT FROM OLD.execution_id
      AND NEW.protected_live_publication IS NULL THEN RETURN NEW; END IF;
  IF NEW.execution_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('protected-live-history:' || NEW.execution_id::text, 0));
    SELECT protected_live_source INTO source_digest FROM public.live_strategies
      WHERE execution_id = NEW.execution_id;
  END IF;
  IF NEW.protected_live_publication IS NOT NULL OR source_digest IS NOT NULL THEN
    IF TG_OP <> 'INSERT' OR source_digest IS NULL
        OR NEW.protected_live_publication ->> 'sourceDigest' IS DISTINCT FROM source_digest
        OR current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid =
          'public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean)'::regprocedure))
        THEN RAISE EXCEPTION 'Protected publication authorization required' USING ERRCODE = '40001'; END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_protected_live_terminal(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_protected_live_terminal"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.protected_live_terminal IS NOT NULL THEN
    IF (NEW.protected_live_terminal, NEW.status, NEW.completed_at)
       IS DISTINCT FROM (OLD.protected_live_terminal, OLD.status, OLD.completed_at)
    THEN RAISE EXCEPTION 'Protected retirement is immutable' USING ERRCODE = '40001'; END IF;
  ELSIF NEW.protected_live_terminal IS NOT NULL AND (TG_OP <> 'UPDATE' OR
    current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc WHERE oid =
      'public.retire_protected_live_activation(uuid,uuid,uuid,bigint,uuid,text,text,text,boolean)'::regprocedure)))
  THEN RAISE EXCEPTION 'Protected retirement authorization required' USING ERRCODE = '40001'; END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_protected_live_version(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_protected_live_version"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (NEW.id, NEW.workflow_id, NEW.source_workflow_revision, NEW.nodes, NEW.edges,
      NEW.node_clusters, NEW.node_count, NEW.edge_count) IS DISTINCT FROM
      (OLD.id, OLD.workflow_id, OLD.source_workflow_revision, OLD.nodes, OLD.edges,
       OLD.node_clusters, OLD.node_count, OLD.edge_count) THEN
    IF EXISTS (SELECT 1 FROM public.live_strategies WHERE workflow_version_id = OLD.id AND protected_live_source IS NOT NULL)
    THEN RAISE EXCEPTION 'Protected live workflow version is immutable' USING ERRCODE = '40001'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_protected_live_workflow_owner(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_protected_live_workflow_owner"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE protected public.live_strategies;
BEGIN
  IF NEW.user_id IS DISTINCT FROM OLD.user_id AND EXISTS (
    SELECT 1 FROM public.live_strategies WHERE workflow_id = OLD.id AND protected_live_source IS NOT NULL
  ) THEN RAISE EXCEPTION 'Protected live workflow owner is immutable' USING ERRCODE = '40001'; END IF;
  IF (NEW.is_active, NEW.active_execution_id) IS DISTINCT FROM (OLD.is_active, OLD.active_execution_id) THEN
    SELECT * INTO protected FROM public.live_strategies WHERE workflow_id = OLD.id
      AND execution_id = OLD.active_execution_id AND protected_live_source IS NOT NULL;
    IF FOUND AND (protected.protected_live_terminal IS NULL OR NEW.is_active IS DISTINCT FROM false
        OR NEW.active_execution_id IS NOT NULL OR current_user IS DISTINCT FROM pg_get_userbyid((
          SELECT proowner FROM pg_proc WHERE oid =
          'public.retire_protected_live_activation(uuid,uuid,uuid,bigint,uuid,text,text,text,boolean)'::regprocedure)))
    THEN RAISE EXCEPTION 'Protected live activation requires isolated lifecycle ownership' USING ERRCODE = '40001'; END IF;
    IF EXISTS (SELECT 1 FROM public.live_strategies WHERE execution_id = NEW.active_execution_id
        AND protected_live_terminal IS NOT NULL)
    THEN RAISE EXCEPTION 'Retired activation cannot be resumed' USING ERRCODE = '40001'; END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_queued_live_pin(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_queued_live_pin"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.active_workflow_version_id IS NOT NULL
      OR (OLD.is_active AND EXISTS (
        SELECT 1 FROM public.live_strategies a WHERE a.workflow_id = OLD.id AND a.id = OLD.active_execution_id
          AND a.mode = 'live' AND a.protected_live_source IS NULL AND a.workflow_version_id IS NOT NULL
      )) OR EXISTS (
      SELECT 1 FROM public.workflow_runs r WHERE r.workflow_id = OLD.id
        AND r.scope_snapshot ->> 'liveActivationId' IS NOT NULL AND r.status IN ('queued','running','cancelling')
    ) THEN RAISE EXCEPTION 'Queued live activation is still starting or draining' USING ERRCODE = '40001'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id
      OR (NEW.active_execution_id IS DISTINCT FROM OLD.active_execution_id AND NEW.active_execution_id IS NOT NULL))
    AND EXISTS (
      SELECT 1 FROM public.workflow_runs r WHERE r.workflow_id = OLD.id
        AND r.scope_snapshot ->> 'liveActivationId' IS NOT NULL
        AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR r.status IN ('queued','running','cancelling'))
    ) THEN RAISE EXCEPTION 'Queued live activation is still draining or retains history' USING ERRCODE = '40001'; END IF;
  IF (NEW.active_workflow_version_id IS NOT NULL OR (TG_OP = 'UPDATE' AND OLD.active_workflow_version_id IS NOT NULL))
    AND (TG_OP = 'INSERT' OR
      (NEW.user_id, NEW.active_execution_id, NEW.active_workflow_version_id, NEW.is_active)
      IS DISTINCT FROM (OLD.user_id, OLD.active_execution_id, OLD.active_workflow_version_id, OLD.is_active))
    AND current_user IS DISTINCT FROM pg_get_userbyid((SELECT proowner FROM pg_proc
      WHERE oid = to_regprocedure('public.claim_queued_live_activation(uuid,uuid,uuid,bigint,boolean,boolean)')))
  THEN RAISE EXCEPTION 'Queued live pin requires scoped lifecycle authority' USING ERRCODE = '40001'; END IF;
  RETURN NEW;
END $$;


--
-- Name: guard_terminal_backtest_history(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."guard_terminal_backtest_history"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Backtest history run is already terminal' USING ERRCODE='P0002';
  END IF;
  IF NEW.result IS NOT NULL THEN NEW.result := OLD.result; END IF;
  RETURN NEW;
END $$;


--
-- Name: handle_new_user(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."handle_new_user"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
BEGIN
  INSERT INTO public.users (user_id, first_name, last_name)
  VALUES (NEW.id, COALESCE(NEW.raw_user_meta_data->>'first_name', ''), COALESCE(NEW.raw_user_meta_data->>'last_name', ''));
  RETURN NEW;
END;
$$;


SET LOCAL default_table_access_method = "heap";

--
-- Name: live_strategies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."live_strategies" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "mode" "text" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "workflow_id" "uuid" NOT NULL,
    "backtest_id" "uuid",
    "execution_id" "uuid",
    "name" "text" NOT NULL,
    "source_workflow_revision" bigint,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "started_at" timestamp with time zone,
    "completed_at" timestamp with time zone,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "error_message" "text",
    "initial_capital" numeric,
    "base_currency" "text",
    "metrics_updated_at" timestamp with time zone,
    "metrics_context" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "total_return" numeric,
    "annualized_return" numeric,
    "sharpe_ratio" numeric,
    "sortino_ratio" numeric,
    "calmar_ratio" numeric,
    "max_drawdown" numeric,
    "win_rate" numeric,
    "profit_factor" numeric,
    "expectancy" numeric,
    "total_trades" integer,
    "profitable_trades" integer,
    "losing_trades" integer,
    "avg_win" numeric,
    "avg_loss" numeric,
    "largest_win" numeric,
    "largest_loss" numeric,
    "average_trade_return" numeric,
    "avg_holding_period" numeric,
    "net_profit" numeric,
    "final_portfolio_value" numeric,
    "total_commission" numeric,
    "total_slippage" numeric,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "history_cleared_at" timestamp with time zone,
    "workflow_version_id" "uuid",
    "protected_live_source" "text",
    "protected_live_terminal" "text",
    "stream_history_drained" boolean DEFAULT false NOT NULL,
    CONSTRAINT "live_strategies_protected_source_valid" CHECK ((("protected_live_source" IS NULL) OR (("mode" = 'live'::"text") AND ("history_cleared_at" IS NULL) AND ("workflow_version_id" IS NOT NULL) AND ("protected_live_source" ~ '^[0-9a-f]{64}$'::"text") AND (NOT (("metrics_context" ->> 'executionMode'::"text") IS DISTINCT FROM 'protected'::"text"))))),
    CONSTRAINT "live_strategies_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'running'::"text", 'completed'::"text", 'failed'::"text", 'cancelled'::"text"]))),
    CONSTRAINT "live_strategies_terminal_valid" CHECK ((("protected_live_terminal" IS NULL) OR (("protected_live_source" IS NOT NULL) AND ("protected_live_terminal" ~ '^[0-9a-f]{64}$'::"text") AND ("status" = ANY (ARRAY['failed'::"text", 'cancelled'::"text"])) AND ("completed_at" IS NOT NULL)))),
    CONSTRAINT "reporting_mode_identity" CHECK (((("mode" = 'backtest'::"text") AND ("backtest_id" IS NOT NULL) AND ("execution_id" IS NULL)) OR (("mode" = 'live'::"text") AND ("backtest_id" IS NULL) AND ("execution_id" IS NOT NULL) AND ("id" = "execution_id"))))
);


--
-- Name: has_retained_live_stream_graph("public"."live_strategies"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."has_retained_live_stream_graph"("a" "public"."live_strategies") RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  SELECT coalesce(a.mode = 'live' AND a.id = a.execution_id
    AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL AND NOT a.stream_history_drained
    AND a.workflow_version_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.workflow_versions v WHERE v.id = a.workflow_version_id
        AND v.workflow_id = a.workflow_id
        AND v.nodes @> '[{"node_type":"trigger","executionMode":"streaming"}]'::jsonb
    ), false);
$$;


--
-- Name: workflow_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."workflow_runs" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "workflow_id" "uuid" NOT NULL,
    "initiated_by" "uuid",
    "status" "text" NOT NULL,
    "started_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "completed_at" timestamp with time zone,
    "result" "jsonb",
    "error_message" "text",
    "nodes" "jsonb",
    "edges" "jsonb",
    "node_clusters" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "node_count" integer,
    "edge_count" integer,
    "schedule_key" "text",
    "execution_id" "uuid",
    "source_workflow_revision" bigint,
    "scope_kind" "text" DEFAULT 'workflow'::"text" NOT NULL,
    "scope_cluster_id" "uuid",
    "scope_snapshot" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "idempotency_key" "uuid",
    "request_fingerprint" "text",
    "cancel_requested_at" timestamp with time zone,
    "cancel_acknowledged_at" timestamp with time zone,
    "workflow_version_id" "uuid",
    "variable_revision" "text",
    "protected_live_publication" "jsonb",
    "lease_owner_hash" "bytea",
    "lease_expires_at" timestamp with time zone,
    CONSTRAINT "workflow_runs_direct_lease_pair" CHECK (((COALESCE(("scope_snapshot" @> '{"directBacktestLease": true}'::"jsonb"), false) = ("lease_owner_hash" IS NOT NULL)) AND ((("lease_owner_hash" IS NULL) AND ("lease_expires_at" IS NULL)) OR (("lease_owner_hash" IS NOT NULL) AND ("octet_length"("lease_owner_hash") = 32) AND ("lease_expires_at" IS NOT NULL) AND (NOT ("scope_kind" IS DISTINCT FROM 'workflow'::"text")) AND (NOT (("scope_snapshot" ->> 'executionMode'::"text") IS DISTINCT FROM 'backtest'::"text")) AND (("scope_snapshot" ->> 'backtestParentRunId'::"text") IS NULL))))),
    CONSTRAINT "workflow_runs_node_clusters_check" CHECK (("jsonb_typeof"("node_clusters") = 'array'::"text")),
    CONSTRAINT "workflow_runs_protected_revision_valid" CHECK (((("variable_revision" IS NULL) OR ("variable_revision" ~ '^[0-9]+$'::"text")) AND (("protected_live_publication" IS NULL) OR (("variable_revision" IS NOT NULL) AND ("variable_revision" ~ '^(0|[1-9][0-9]{0,31})$'::"text"))))),
    CONSTRAINT "workflow_runs_scope_kind_check" CHECK (("scope_kind" = ANY (ARRAY['workflow'::"text", 'cluster'::"text"])))
);


--
-- Name: is_live_graph_reference("public"."workflow_runs"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."is_live_graph_reference"("r" "public"."workflow_runs") RETURNS boolean
    LANGUAGE "sql" IMMUTABLE
    SET "search_path" TO ''
    AS $$
  SELECT r.execution_id IS NOT NULL AND r.workflow_version_id IS NOT NULL
    AND (r.nodes IS NULL OR r.edges IS NULL)
    AND r.scope_snapshot ->> 'backtestParentRunId' IS NULL
    AND r.scope_snapshot ->> 'executionMode' IS DISTINCT FROM 'backtest';
$$;


--
-- Name: list_backtest_archive_parent_v2("uuid", "uuid", "uuid", "text", boolean, timestamp with time zone, timestamp with time zone, timestamp with time zone, "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."list_backtest_archive_parent_v2"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_status" "text" DEFAULT NULL::"text", "p_ascending" boolean DEFAULT false, "p_date_from" timestamp with time zone DEFAULT NULL::timestamp with time zone, "p_date_to" timestamp with time zone DEFAULT NULL::timestamp with time zone, "p_after_time" timestamp with time zone DEFAULT NULL::timestamp with time zone, "p_after_id" "uuid" DEFAULT NULL::"uuid") RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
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


--
-- Name: live_graph_references_ready(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."live_graph_references_ready"() RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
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


--
-- Name: live_journal_change("text", "jsonb"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."live_journal_change"("p_action" "text", "p_input" "jsonb") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $_$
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
END $_$;


--
-- Name: live_journal_read("text", "jsonb"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."live_journal_read"("p_action" "text", "p_input" "jsonb") RETURNS "jsonb"
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: live_journal_ready(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."live_journal_ready"() RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  SELECT public.stream_history_lifecycle_ready()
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


--
-- Name: locate_backtest_history_pack("uuid", "uuid", "uuid", integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."locate_backtest_history_pack"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_sequence" integer) RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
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


--
-- Name: lock_backtest_history_parent("uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."lock_backtest_history_parent"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid") RETURNS "void"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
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


--
-- Name: mark_reporting_changes(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."mark_reporting_changes"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  UPDATE public.live_strategies r SET metrics_context=r.metrics_context || jsonb_build_object(
    'refresh_pending',true,'data_revision',(coalesce((r.metrics_context->>'data_revision')::bigint,0)+1)::text,
    'finalization_pending',r.status IN ('completed','failed','cancelled') OR coalesce((r.metrics_context->>'finalization_pending')::boolean,false))
  WHERE r.mode='live' AND r.id IN (SELECT DISTINCT live_strategy_id FROM reporting_changed);
  RETURN NULL;
END $$;


--
-- Name: mirror_backtest_reporting(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."mirror_backtest_reporting"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND auth.uid()<>NEW.user_id THEN RAISE EXCEPTION 'Backtest ownership mismatch'; END IF;
  INSERT INTO public.live_strategies(backtest_id,mode,user_id,workflow_id,name,status,started_at,completed_at,error_message,initial_capital,source_workflow_revision,metrics_context)
  VALUES(NEW.id,'backtest',NEW.user_id,NEW.workflow_id,NEW.name,NEW.status,NEW.started_at,NEW.completed_at,NEW.error_message,NEW.initial_capital,
    CASE WHEN NEW.workflow_run_id IS NOT NULL THEN (
      SELECT r.source_workflow_revision FROM public.workflow_runs r
      WHERE r.id=NEW.workflow_run_id AND r.workflow_id=NEW.workflow_id AND r.initiated_by=NEW.user_id
    ) ELSE (SELECT revision FROM public.workflows WHERE id=NEW.workflow_id) END,
    '{"source":"backtest","granularity":"daily","average_trade_return_unit":"currency","avg_holding_period_unit":"bars"}')
  ON CONFLICT(backtest_id) DO UPDATE SET status=EXCLUDED.status,started_at=EXCLUDED.started_at,
    completed_at=EXCLUDED.completed_at,error_message=EXCLUDED.error_message,updated_at=now();
  RETURN NEW;
END $$;


--
-- Name: open_direct_backtest("uuid", "uuid", "uuid", "uuid", bigint, "text", "jsonb", "jsonb", "jsonb", boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."open_direct_backtest"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_owner_token" "uuid", "p_revision" bigint, "p_name" "text", "p_nodes" "jsonb", "p_edges" "jsonb", "p_clusters" "jsonb", "p_bar_history" boolean) RETURNS "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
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


--
-- Name: open_direct_backtest_archive_v2("uuid", "uuid", "uuid", "uuid", bigint, "text", "jsonb", "jsonb", "jsonb", boolean, "uuid", "uuid", boolean, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."open_direct_backtest_archive_v2"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_owner_token" "uuid", "p_revision" bigint, "p_name" "text", "p_nodes" "jsonb", "p_edges" "jsonb", "p_clusters" "jsonb", "p_bar_history" boolean, "p_generation" "uuid", "p_spool_id" "uuid", "p_direct" boolean, "p_retention_days" integer) RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: page_backtest_history_packs("uuid", "uuid", "uuid", boolean, boolean, timestamp with time zone, timestamp with time zone, timestamp with time zone, timestamp with time zone, integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."page_backtest_history_packs"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_bar" boolean, "p_ascending" boolean, "p_from" timestamp with time zone, "p_to" timestamp with time zone, "p_after" timestamp with time zone, "p_cursor_time" timestamp with time zone, "p_cursor_index" integer, "p_through" integer) RETURNS "jsonb"
    LANGUAGE "plpgsql" STABLE
    SET "search_path" TO ''
    AS $_$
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
END $_$;


--
-- Name: protected_live_history_ready(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."protected_live_history_ready"() RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('public.workflow_runs'::regclass, 'variable_revision', 'text'::regtype),
      ('public.workflow_runs'::regclass, 'protected_live_publication', 'jsonb'::regtype),
      ('public.live_strategies'::regclass, 'protected_live_source', 'text'::regtype)
    ) r(relation, name, data_type)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = r.relation AND a.attname = r.name AND a.atttypid = r.data_type
        AND NOT a.attisdropped AND NOT a.attnotnull AND a.attgenerated = '' AND NOT a.atthasdef)
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('public.live_strategies'::regclass, 'live_strategies_protected_source_valid', 'guard_protected_live_activation'),
      ('public.workflow_runs'::regclass, 'workflow_runs_protected_revision_valid', 'guard_protected_live_run'),
      ('public.workflow_versions'::regclass, NULL, 'guard_protected_live_version'),
      ('public.workflows'::regclass, NULL, 'guard_protected_live_workflow_owner')
    ) r(relation, constraint_name, trigger_name)
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = r.relation AND t.tgname = r.trigger_name AND t.tgenabled = 'O'
        AND t.tgfoid = to_regprocedure('public.' || r.trigger_name || '()'))
      OR (r.constraint_name IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = r.relation AND c.conname = r.constraint_name AND c.convalidated))
  ) AND (
    SELECT count(*) = 2 FROM pg_catalog.pg_index WHERE indrelid = 'public.workflow_runs'::regclass
      AND indexrelid IN (to_regclass('public.workflow_runs_protected_event_idx'), to_regclass('public.workflow_runs_protected_entry_idx'))
      AND indisvalid AND indisunique AND pg_get_expr(indpred,indrelid) = '(protected_live_publication IS NOT NULL)'
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES ('public.workflow_runs'::regclass), ('public.live_strategies'::regclass),
      ('public.workflow_versions'::regclass)) r(relation)
    WHERE has_table_privilege('service_role',r.relation,'TRUNCATE')
      OR has_table_privilege('anon',r.relation,'TRUNCATE') OR has_table_privilege('authenticated',r.relation,'TRUNCATE')
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES
      ('public.claim_protected_reporting_activation(uuid,uuid,uuid,bigint,uuid,text,boolean)', true),
      ('public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean)', true),
      ('public.protected_live_history_ready()', true),
      ('public.claim_reporting_activation_internal(uuid,uuid,uuid,bigint,uuid,text,boolean)', false)
    ) r(signature, service_access)
    LEFT JOIN pg_catalog.pg_proc p ON p.oid = to_regprocedure(r.signature)
    WHERE p.oid IS NULL OR has_function_privilege('service_role',p.oid,'EXECUTE') IS DISTINCT FROM r.service_access
      OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')
  );
$$;


--
-- Name: protected_live_retirement_ready(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."protected_live_retirement_ready"() RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  SELECT public.protected_live_history_ready() AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'public.live_strategies'::regclass
      AND conname = 'live_strategies_terminal_valid' AND convalidated
  ) AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.live_strategies'::regclass
      AND tgname = 'guard_protected_live_terminal' AND tgenabled = 'O'
      AND tgfoid = 'public.guard_protected_live_terminal()'::regprocedure
  ) AND NOT EXISTS (
    SELECT 1 FROM (VALUES ('public.protected_live_retirement_ready()'),
      ('public.retire_protected_live_activation(uuid,uuid,uuid,bigint,uuid,text,text,text,boolean)')) r(signature)
    LEFT JOIN pg_catalog.pg_proc p ON p.oid = to_regprocedure(r.signature)
    WHERE p.oid IS NULL OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
      OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')
  );
$$;


--
-- Name: prune_unlinked_execution_history(timestamp with time zone, integer, "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."prune_unlinked_execution_history"("p_cutoff" timestamp with time zone, "p_batch_size" integer, "p_workflow_id" "uuid" DEFAULT NULL::"uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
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


--
-- Name: publish_backtest_history_pack("uuid", "uuid", "uuid", integer, "uuid", timestamp with time zone, "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."publish_backtest_history_pack"("p_run_id" "uuid", "p_generation" "uuid", "p_spool_id" "uuid", "p_index" integer, "p_claim" "uuid", "p_verified_at" timestamp with time zone, "p_owner_token" "uuid" DEFAULT NULL::"uuid") RETURNS boolean
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: publish_protected_live_history("uuid", "uuid", "uuid", "uuid", "text", "uuid", "text", "text", "text", boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."publish_protected_live_history"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_activation_id" "uuid", "p_version_id" "uuid", "p_source_digest" "text", "p_run_id" "uuid", "p_event_id" "text", "p_digest" "text", "p_full" "text", "p_verify_only" boolean) RETURNS "text"
    LANGUAGE "sql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  SELECT public.publish_protected_live_history_projection(p_user_id,p_workflow_id,p_activation_id,p_version_id,p_source_digest,p_run_id,p_event_id,p_digest,p_full,p_verify_only, false);
$$;


--
-- Name: publish_protected_live_history_projection("uuid", "uuid", "uuid", "uuid", "text", "uuid", "text", "text", "text", boolean, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."publish_protected_live_history_projection"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_activation_id" "uuid", "p_version_id" "uuid", "p_source_digest" "text", "p_run_id" "uuid", "p_event_id" "text", "p_digest" "text", "p_full" "text", "p_verify_only" boolean, "p_reference" boolean) RETURNS "text"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $_$
DECLARE
  activation public.live_strategies;
  graph public.workflow_versions;
  existing public.workflow_runs;
  full_record jsonb;
  publication jsonb;
  started timestamptz;
  completed timestamptz;
  full_fields constant text[] := ARRAY['version', 'tenantId', 'workflowId', 'activationId', 'workflowVersionId',
    'sourceDigest', 'entryId', 'eventId', 'runId', 'status', 'startedAt', 'completedAt', 'result', 'errorMessage',
    'variableRevision', 'nodes', 'edges', 'nodeClusters'];
BEGIN
  IF p_activation_id IS NULL OR p_verify_only IS NULL OR p_full IS NULL OR octet_length(p_full) NOT BETWEEN 1 AND 131072
      OR p_event_id IS NULL OR p_event_id !~ '^[0-9a-f]{64}$' OR p_run_id IS NULL
      OR p_digest IS DISTINCT FROM encode(sha256(convert_to(p_full, 'UTF8')), 'hex') THEN RETURN 'conflict'; END IF;
  IF NOT public.protected_live_history_ready() OR p_reference IS NULL THEN RETURN 'ineligible'; END IF;
  IF p_reference AND NOT public.live_graph_references_ready() THEN RETURN 'ineligible'; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('protected-live-history:' || p_activation_id::text, 0));
  SELECT * INTO activation FROM public.live_strategies
    WHERE id = p_activation_id AND execution_id = p_activation_id AND mode = 'live'
      AND user_id = p_user_id AND workflow_id = p_workflow_id AND workflow_version_id = p_version_id
      AND history_cleared_at IS NULL AND protected_live_source = p_source_digest
    FOR SHARE;
  IF NOT FOUND THEN RETURN 'ineligible'; END IF;
  SELECT v.* INTO graph FROM public.workflow_versions v
    JOIN public.workflows w ON w.id = v.workflow_id
    WHERE v.id = p_version_id AND w.id = p_workflow_id AND w.user_id = p_user_id;
  IF NOT FOUND OR activation.source_workflow_revision IS DISTINCT FROM graph.source_workflow_revision
    THEN RETURN 'ineligible'; END IF;

  IF p_full IS NOT JSON OBJECT WITH UNIQUE KEYS THEN RETURN 'conflict'; END IF;
  full_record := p_full::jsonb;
  publication := jsonb_build_object('version', 'live-full/v1', 'eventId', p_event_id,
    'sourceDigest', p_source_digest, 'entryId', full_record ->> 'entryId', 'digest', p_digest);
  IF jsonb_typeof(full_record) IS DISTINCT FROM 'object'
      OR NOT (full_record ?& full_fields) OR full_record - full_fields <> '{}'::jsonb
      OR full_record ->> 'version' IS DISTINCT FROM 'live-full/v1'
      OR full_record ->> 'tenantId' IS DISTINCT FROM p_user_id::text
      OR full_record ->> 'workflowId' IS DISTINCT FROM p_workflow_id::text
      OR full_record ->> 'activationId' IS DISTINCT FROM p_activation_id::text
      OR full_record ->> 'workflowVersionId' IS DISTINCT FROM p_version_id::text
      OR full_record ->> 'runId' IS DISTINCT FROM p_run_id::text
      OR full_record ->> 'eventId' IS DISTINCT FROM p_event_id
      OR full_record ->> 'sourceDigest' IS DISTINCT FROM p_source_digest
      OR coalesce(full_record ->> 'entryId', '') !~ '^(0|[1-9][0-9]{0,19})-(0|[1-9][0-9]{0,19})$'
      OR full_record ->> 'entryId' = '0-0'
      OR split_part(full_record ->> 'entryId', '-', 1)::numeric > 18446744073709551615
      OR split_part(full_record ->> 'entryId', '-', 2)::numeric > 18446744073709551615
      OR coalesce(full_record ->> 'status', '') NOT IN ('success', 'failed')
      OR jsonb_typeof(full_record -> 'result') IS DISTINCT FROM 'object'
      OR full_record #> '{result,success}' IS DISTINCT FROM to_jsonb(full_record ->> 'status' = 'success')
      OR coalesce(jsonb_typeof(full_record -> 'errorMessage'), '') NOT IN ('null', 'string')
      OR jsonb_typeof(full_record -> 'variableRevision') IS DISTINCT FROM 'string'
      OR coalesce(full_record ->> 'variableRevision', '') !~ '^(0|[1-9][0-9]{0,31})$'
      OR coalesce(full_record ->> 'startedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
      OR coalesce(full_record ->> 'completedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
      OR full_record -> 'nodes' IS DISTINCT FROM graph.nodes
      OR full_record -> 'edges' IS DISTINCT FROM graph.edges
      OR full_record -> 'nodeClusters' IS DISTINCT FROM graph.node_clusters
      THEN RETURN 'conflict'; END IF;
  started := (full_record ->> 'startedAt')::timestamptz;
  completed := (full_record ->> 'completedAt')::timestamptz;
  IF completed < started
      OR to_char(started AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') <> full_record ->> 'startedAt'
      OR to_char(completed AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') <> full_record ->> 'completedAt'
      THEN RETURN 'conflict'; END IF;

  IF NOT p_verify_only THEN
    INSERT INTO public.workflow_runs (
      id, initiated_by, workflow_id, execution_id, workflow_version_id, source_workflow_revision,
      status, started_at, completed_at, result, error_message, variable_revision,
      nodes, edges, node_clusters, node_count, edge_count, protected_live_publication
    ) VALUES (
      p_run_id, p_user_id, p_workflow_id, p_activation_id, p_version_id, graph.source_workflow_revision,
      full_record ->> 'status', started, completed, full_record -> 'result',
      full_record ->> 'errorMessage', full_record ->> 'variableRevision',
      CASE WHEN p_reference THEN NULL ELSE graph.nodes END,
      CASE WHEN p_reference THEN NULL ELSE graph.edges END,
      CASE WHEN p_reference THEN '[]'::jsonb ELSE graph.node_clusters END,
      graph.node_count, graph.edge_count, publication
    ) ON CONFLICT DO NOTHING;
  END IF;
  SELECT * INTO existing FROM public.workflow_runs WHERE id = p_run_id
    AND initiated_by = p_user_id AND workflow_id = p_workflow_id AND execution_id = p_activation_id
    AND workflow_version_id = p_version_id;
  IF NOT FOUND THEN
    IF EXISTS (SELECT 1 FROM public.workflow_runs WHERE id = p_run_id OR (
      execution_id = p_activation_id AND protected_live_publication IS NOT NULL AND (
        protected_live_publication ->> 'eventId' = p_event_id
        OR protected_live_publication ->> 'entryId' = publication ->> 'entryId'
      )
    )) THEN RETURN 'conflict'; END IF;
    RETURN 'absent';
  END IF;
  -- Verify the existing row's actual graph shape, not today's writer preference.
  IF existing.nodes IS NULL AND existing.edges IS NULL THEN
    IF NOT public.live_graph_references_ready() THEN RETURN 'ineligible'; END IF;
    IF existing.node_clusters IS DISTINCT FROM '[]'::jsonb THEN RETURN 'conflict'; END IF;
  ELSIF (existing.nodes::jsonb, existing.edges::jsonb, existing.node_clusters::jsonb)
      IS DISTINCT FROM (graph.nodes, graph.edges, graph.node_clusters) THEN RETURN 'conflict';
  END IF;
  IF existing.protected_live_publication IS DISTINCT FROM publication
      OR existing.status IS DISTINCT FROM full_record ->> 'status'
      OR existing.started_at IS DISTINCT FROM started OR existing.completed_at IS DISTINCT FROM completed
      OR existing.result::jsonb IS DISTINCT FROM full_record -> 'result'
      OR existing.error_message IS DISTINCT FROM full_record ->> 'errorMessage'
      OR existing.variable_revision IS DISTINCT FROM full_record ->> 'variableRevision'
      OR existing.node_count IS DISTINCT FROM graph.node_count OR existing.edge_count IS DISTINCT FROM graph.edge_count
      OR existing.source_workflow_revision IS DISTINCT FROM graph.source_workflow_revision THEN RETURN 'conflict'; END IF;
  RETURN 'verified';
EXCEPTION WHEN data_exception THEN
  RETURN 'conflict';
END $_$;


--
-- Name: publish_protected_live_history_reference("uuid", "uuid", "uuid", "uuid", "text", "uuid", "text", "text", "text", boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."publish_protected_live_history_reference"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_activation_id" "uuid", "p_version_id" "uuid", "p_source_digest" "text", "p_run_id" "uuid", "p_event_id" "text", "p_digest" "text", "p_full" "text", "p_verify_only" boolean) RETURNS "text"
    LANGUAGE "sql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
  SELECT public.publish_protected_live_history_projection(p_user_id,p_workflow_id,p_activation_id,p_version_id,p_source_digest,p_run_id,p_event_id,p_digest,p_full,p_verify_only, true);
$$;


--
-- Name: publish_reference_live_runs("jsonb"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."publish_reference_live_runs"("p_rows" "jsonb") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $_$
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
END $_$;


--
-- Name: queued_live_graph_references_ready(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."queued_live_graph_references_ready"() RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  SELECT public.live_graph_references_ready()
    AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.workflows'::regclass
      AND tgname = 'guard_queued_live_pin' AND tgenabled = 'O'
      AND tgfoid = to_regprocedure('public.guard_queued_live_pin()'))
    AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.workflows'::regclass
      AND conname = 'workflows_active_workflow_version_id_fkey' AND contype = 'f' AND convalidated
      AND confrelid = 'public.workflow_versions'::regclass)
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('public.claim_queued_live_activation(uuid,uuid,uuid,bigint,boolean,boolean)'),
        ('public.transition_unlinked_queued_activation(uuid,uuid,uuid,text,text)'),
        ('public.admit_queued_live_run(uuid,uuid,uuid,uuid,bigint,text)'),
        ('public.start_queued_live_run(uuid,uuid,uuid,uuid,uuid)'),
        ('public.queued_live_graph_references_ready()')
      ) r(signature)
      LEFT JOIN pg_proc p ON p.oid = to_regprocedure(r.signature)
      WHERE p.oid IS NULL OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
        OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')
    );
$$;


--
-- Name: reconcile_backtest_journal("uuid", "uuid", "uuid", integer, integer, boolean, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."reconcile_backtest_journal"("p_run_id" "uuid", "p_generation" "uuid", "p_spool_id" "uuid", "p_events" integer, "p_segments" integer, "p_complete" boolean, "p_source_events" integer DEFAULT NULL::integer) RETURNS boolean
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: record_reporting_baseline("uuid", "uuid", "uuid", numeric, "jsonb"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."record_reporting_baseline"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid", "p_capital" numeric, "p_source" "jsonb") RETURNS "void"
    LANGUAGE "sql"
    SET "search_path" TO ''
    AS $$
  UPDATE public.live_strategies SET initial_capital=p_capital,base_currency=p_source->>'base_currency',
    metrics_context=metrics_context || jsonb_build_object('initial_capital','recorded','snapshot_source',p_source,
      'refresh_pending',true,'data_revision',(coalesce((metrics_context->>'data_revision')::bigint,0)+1)::text)
  WHERE id=p_execution_id AND mode='live' AND user_id=p_user_id AND workflow_id=p_workflow_id
    AND status IN ('pending','running') AND initial_capital IS NULL AND p_capital>0
    AND (NOT(metrics_context ? 'snapshot_source') OR metrics_context->'snapshot_source'=p_source);
$$;


--
-- Name: recover_abandoned_direct_history(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."recover_abandoned_direct_history"() RETURNS "void"
    LANGUAGE "sql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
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


--
-- Name: recover_direct_backtests(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."recover_direct_backtests"() RETURNS "uuid"[]
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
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


--
-- Name: release_reporting_stop("uuid", "uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."release_reporting_stop"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_execution_id" "uuid", "p_token" "uuid") RETURNS "void"
    LANGUAGE "sql"
    SET "search_path" TO ''
    AS $$
  UPDATE public.live_strategies SET metrics_context=(metrics_context-'stop_token') || jsonb_build_object('data_revision',(coalesce((metrics_context->>'data_revision')::bigint,0)+1)::text)
    WHERE id=p_execution_id AND mode='live' AND user_id=p_user_id AND workflow_id=p_workflow_id AND metrics_context->>'stop_token'=p_token::text;
$$;


--
-- Name: renew_direct_backtest("uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."renew_direct_backtest"("p_run_id" "uuid", "p_owner_token" "uuid") RETURNS boolean
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  UPDATE public.workflow_runs SET lease_expires_at=clock_timestamp()+interval '90 seconds'
    WHERE id=p_run_id AND p_owner_token IS NOT NULL AND lease_owner_hash=pg_catalog.sha256(pg_catalog.uuid_send(p_owner_token))
      AND lease_expires_at>clock_timestamp() AND status IN ('queued','running','cancelling');
  RETURN FOUND;
END $$;


--
-- Name: reporting_trade_aggregate("uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."reporting_trade_aggregate"("p_live_strategy_id" "uuid") RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
  SELECT jsonb_build_object(
    'count',count(*),'wins',count(*) FILTER(WHERE net_pnl>0),'losses',count(*) FILTER(WHERE net_pnl<0),
    'pnl',coalesce(sum(net_pnl),0),'win_pnl',coalesce(sum(net_pnl) FILTER(WHERE net_pnl>0),0),
    'loss_pnl',coalesce(sum(net_pnl) FILTER(WHERE net_pnl<0),0),
    'largest_win',coalesce(max(net_pnl) FILTER(WHERE net_pnl>0),0),
    'largest_loss',min(net_pnl) FILTER(WHERE net_pnl<0),
    'commission',coalesce(sum(commission),0),'slippage',coalesce(sum(slippage),0),
    'holding_ms',avg(extract(epoch FROM ("exitTime"-"entryTime"))*1000) FILTER(WHERE "exitTime">="entryTime")
  ) FROM public.trades WHERE live_strategy_id=p_live_strategy_id;
$$;


--
-- Name: require_direct_backtest_owner("uuid", boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."require_direct_backtest_owner"("p_run_id" "uuid", "p_require_live" boolean) RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $_$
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
END $_$;


--
-- Name: retire_protected_live_activation("uuid", "uuid", "uuid", bigint, "uuid", "text", "text", "text", boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."retire_protected_live_activation"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_activation_id" "uuid", "p_expected_revision" bigint, "p_version_id" "uuid", "p_source_digest" "text", "p_terminal_digest" "text", "p_status" "text", "p_verify_only" boolean) RETURNS "text"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $_$
DECLARE
  w public.workflows;
  activation public.live_strategies;
BEGIN
  IF p_activation_id IS NULL OR p_verify_only IS NULL OR p_terminal_digest IS NULL
      OR p_terminal_digest !~ '^[0-9a-f]{64}$' OR p_status IS NULL OR p_status NOT IN ('failed','cancelled')
      OR NOT public.protected_live_retirement_ready() THEN RETURN 'ineligible'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('protected-live-history:' || p_activation_id::text, 0));
  SELECT * INTO w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'ineligible'; END IF;
  PERFORM 1 FROM public.workflow_versions WHERE id = p_version_id AND workflow_id = w.id
    AND source_workflow_revision = p_expected_revision FOR SHARE;
  IF NOT FOUND THEN RETURN 'conflict'; END IF;
  SELECT * INTO activation FROM public.live_strategies WHERE id = p_activation_id AND execution_id = p_activation_id
    AND mode = 'live' AND workflow_id = w.id AND user_id = w.user_id AND workflow_version_id = p_version_id
    AND source_workflow_revision = p_expected_revision AND protected_live_source = p_source_digest
    AND history_cleared_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'conflict'; END IF;
  IF activation.protected_live_terminal IS NOT NULL THEN
    IF activation.protected_live_terminal = p_terminal_digest AND activation.status = p_status
        AND w.active_execution_id IS DISTINCT FROM p_activation_id THEN RETURN 'verified'; END IF;
    RETURN 'conflict';
  END IF;
  IF w.is_active IS DISTINCT FROM true OR w.active_execution_id IS DISTINCT FROM p_activation_id
      OR activation.status NOT IN ('pending','running') THEN RETURN 'conflict'; END IF;
  IF p_verify_only THEN RETURN 'absent'; END IF;
  UPDATE public.live_strategies SET protected_live_terminal = p_terminal_digest,
    status = p_status, completed_at = now(), updated_at = now() WHERE id = p_activation_id;
  UPDATE public.workflows SET is_active = false, active_execution_id = NULL, schedule_cron = NULL, updated_at = now()
    WHERE id = w.id AND active_execution_id = p_activation_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Protected activation changed' USING ERRCODE = '40001'; END IF;
  RETURN 'retired';
END $_$;


--
-- Name: workflows; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."workflows" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "project_id" "uuid",
    "name" "text" NOT NULL,
    "nodes" "jsonb" NOT NULL,
    "edges" "jsonb" NOT NULL,
    "node_clusters" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "revision" bigint DEFAULT 0 NOT NULL,
    "backtest_execution_history_enabled" boolean,
    "execute_all_node_delay_seconds" double precision DEFAULT 0.5 NOT NULL,
    "schedule_cron" "text",
    "is_active" boolean,
    "persistent_state" "jsonb" DEFAULT '{}'::"jsonb",
    "active_execution_id" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    "active_workflow_version_id" "uuid",
    CONSTRAINT "workflows_execute_all_node_delay_seconds_check" CHECK ((("execute_all_node_delay_seconds" >= (0)::double precision) AND ("execute_all_node_delay_seconds" <= (2147483.647)::double precision))),
    CONSTRAINT "workflows_node_clusters_check" CHECK (("jsonb_typeof"("node_clusters") = 'array'::"text"))
);

ALTER TABLE ONLY "public"."workflows" REPLICA IDENTITY FULL;


--
-- Name: save_workflow_document("uuid", "uuid", bigint, "text", "jsonb", "jsonb", "jsonb", "uuid", integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."save_workflow_document"("p_workflow_id" "uuid", "p_user_id" "uuid", "p_expected_revision" bigint, "p_name" "text" DEFAULT NULL::"text", "p_nodes" "jsonb" DEFAULT NULL::"jsonb", "p_edges" "jsonb" DEFAULT NULL::"jsonb", "p_node_clusters" "jsonb" DEFAULT NULL::"jsonb", "p_project_id" "uuid" DEFAULT NULL::"uuid", "p_cluster_format_version" integer DEFAULT NULL::integer) RETURNS "public"."workflows"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'pg_catalog', 'public'
    AS $$
DECLARE
  current_row public.workflows%ROWTYPE;
  next_name text;
  next_nodes jsonb;
  next_edges jsonb;
  next_clusters jsonb;
  next_project_id uuid;
BEGIN
  SELECT * INTO current_row FROM public.workflows
    WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'workflow-not-found'; END IF;
  IF current_row.revision <> p_expected_revision THEN
    RAISE EXCEPTION 'workflow-revision-conflict' USING ERRCODE = '40001';
  END IF;

  IF (EXISTS (SELECT 1 FROM jsonb_array_elements(current_row.node_clusters) c WHERE c ? 'parentClusterId')
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p_node_clusters, '[]'::jsonb)) c WHERE c ? 'parentClusterId'))
      AND p_cluster_format_version IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'cluster-writer-upgrade-required';
  END IF;
  PERFORM set_config('coreza.cluster_format_version', COALESCE(p_cluster_format_version::text, ''), true);

  next_name := COALESCE(p_name, current_row.name);
  next_nodes := COALESCE(p_nodes, current_row.nodes);
  next_edges := COALESCE(p_edges, current_row.edges);
  next_clusters := COALESCE(p_node_clusters, current_row.node_clusters);
  next_project_id := p_project_id;

  IF jsonb_array_length(current_row.nodes) > 0 AND jsonb_array_length(next_nodes) = 0 THEN
    RAISE EXCEPTION 'empty-workflow';
  END IF;

  IF next_name = current_row.name AND next_nodes = current_row.nodes
     AND next_edges = current_row.edges AND next_clusters = current_row.node_clusters
     AND next_project_id IS NOT DISTINCT FROM current_row.project_id THEN
    RETURN current_row;
  END IF;

  PERFORM public.capture_workflow_version(
    p_user_id, current_row.id, current_row.revision, current_row.name,
    current_row.nodes, current_row.edges, current_row.node_clusters, current_row.is_active
  );

  UPDATE public.workflows SET
    name = next_name, nodes = next_nodes, edges = next_edges,
    node_clusters = next_clusters, project_id = next_project_id,
    revision = revision + 1, updated_at = now()
  WHERE id = current_row.id
  RETURNING * INTO current_row;
  RETURN current_row;
END;
$$;


--
-- Name: start_backtest_history_run("uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."start_backtest_history_run"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_run_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE run public.workflow_runs; version_id uuid;
BEGIN
  -- Match the activation/saving lock order before locking the run.
  PERFORM 1 FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT * INTO run FROM public.workflow_runs
  WHERE id = p_run_id AND workflow_id = p_workflow_id AND initiated_by = p_user_id
    AND status = 'queued' AND scope_snapshot ->> 'executionMode' = 'backtest'
    AND scope_snapshot ->> 'backtestParentRunId' IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  version_id := public.capture_workflow_version(
    p_user_id, p_workflow_id, run.source_workflow_revision, run.scope_snapshot ->> 'workflowName',
    run.nodes, run.edges, run.node_clusters
  );
  run.scope_snapshot := run.scope_snapshot || '{"backtestStarted":true}'::jsonb;
  UPDATE public.workflow_runs SET
    status = 'running', started_at = now(), workflow_version_id = version_id,
    nodes = CASE WHEN version_id IS NULL THEN nodes ELSE NULL END,
    edges = CASE WHEN version_id IS NULL THEN edges ELSE NULL END,
    node_clusters = CASE WHEN version_id IS NULL THEN node_clusters ELSE '[]'::jsonb END,
    scope_snapshot = run.scope_snapshot
  WHERE id = run.id;
  RETURN run.scope_snapshot;
END $$;


--
-- Name: start_queued_live_run("uuid", "uuid", "uuid", "uuid", "uuid"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."start_queued_live_run"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_activation_id" "uuid", "p_run_id" "uuid", "p_version_id" "uuid") RETURNS boolean
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE w public.workflows;
BEGIN
  SELECT * INTO w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id FOR UPDATE;
  IF NOT FOUND OR NOT w.is_active OR w.active_execution_id IS DISTINCT FROM p_activation_id THEN RETURN false; END IF;
  UPDATE public.workflow_runs r SET status = 'running'
  WHERE r.id = p_run_id AND r.workflow_id = w.id AND r.initiated_by = w.user_id AND r.status = 'queued'
    AND r.workflow_version_id = p_version_id AND r.scope_snapshot ->> 'liveActivationId' = p_activation_id::text
    AND ((r.execution_id IS NULL AND w.active_workflow_version_id = p_version_id)
      OR (r.execution_id = p_activation_id AND EXISTS (
        SELECT 1 FROM public.live_strategies a WHERE a.id = p_activation_id AND a.execution_id = a.id
          AND a.workflow_id = w.id AND a.user_id = w.user_id AND a.mode = 'live' AND a.status = 'running'
          AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL
          AND NOT (coalesce(a.metrics_context, '{}'::jsonb) ? 'stop_token')
          AND a.workflow_version_id = p_version_id)));
  RETURN FOUND;
END $$;


--
-- Name: stream_history_lifecycle_ready(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."stream_history_lifecycle_ready"() RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO ''
    AS $$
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


--
-- Name: transition_unlinked_queued_activation("uuid", "uuid", "uuid", "text", "text"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."transition_unlinked_queued_activation"("p_user_id" "uuid", "p_workflow_id" "uuid", "p_activation_id" "uuid", "p_action" "text", "p_schedule_cron" "text" DEFAULT NULL::"text") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO ''
    AS $$
DECLARE w public.workflows;
BEGIN
  SELECT * INTO w FROM public.workflows WHERE id = p_workflow_id AND user_id = p_user_id
    AND active_execution_id = p_activation_id AND active_workflow_version_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_action = 'start' AND NOT w.is_active THEN
    UPDATE public.workflows SET is_active = true, schedule_cron = p_schedule_cron, updated_at = now()
      WHERE id = w.id RETURNING * INTO w;
  ELSIF p_action = 'cutoff' AND w.is_active THEN
    UPDATE public.workflows SET is_active = false, updated_at = now() WHERE id = w.id RETURNING * INTO w;
  ELSIF p_action = 'release' AND NOT w.is_active THEN
    UPDATE public.workflows SET active_execution_id = NULL, active_workflow_version_id = NULL,
      schedule_cron = NULL, updated_at = now() WHERE id = w.id RETURNING * INTO w;
  ELSE
    RETURN NULL;
  END IF;
  RETURN to_jsonb(w);
END $$;


--
-- Name: update_updated_at_column(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."update_updated_at_column"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;


--
-- Name: user_credentials_set_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."user_credentials_set_updated_at"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;


--
-- Name: validate_reporting_scope(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."validate_reporting_scope"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
DECLARE parent public.live_strategies;
BEGIN
  IF TG_OP='UPDATE' AND NEW.id IS DISTINCT FROM OLD.id THEN RAISE EXCEPTION 'Reporting ID is immutable'; END IF;
  IF TG_TABLE_NAME='live_strategies' THEN
    IF NOT EXISTS(SELECT 1 FROM public.workflows w WHERE w.id=NEW.workflow_id AND w.user_id=NEW.user_id) THEN
      RAISE EXCEPTION 'Reporting workflow ownership mismatch'; END IF;
    IF NEW.mode='backtest' AND NOT EXISTS(SELECT 1 FROM public.backtests b WHERE b.id=NEW.backtest_id AND b.workflow_id=NEW.workflow_id AND b.user_id=NEW.user_id) THEN
      RAISE EXCEPTION 'Reporting backtest identity mismatch'; END IF;
    IF NEW.mode='live' AND NEW.status IN ('completed','failed','cancelled') AND
      (TG_OP='INSERT' OR NEW.status IS DISTINCT FROM OLD.status) THEN
      NEW.metrics_context:=NEW.metrics_context || '{"finalization_pending":true}'::jsonb;
    END IF;
    IF TG_OP='UPDATE' AND (NEW.mode,NEW.user_id,NEW.workflow_id,NEW.backtest_id,NEW.execution_id) IS DISTINCT FROM (OLD.mode,OLD.user_id,OLD.workflow_id,OLD.backtest_id,OLD.execution_id) THEN
      RAISE EXCEPTION 'Reporting identity is immutable'; END IF;
  ELSE
    IF TG_OP='UPDATE' AND NEW.live_strategy_id IS DISTINCT FROM OLD.live_strategy_id THEN
      RAISE EXCEPTION 'Reporting child parent is immutable'; END IF;
    SELECT * INTO STRICT parent FROM public.live_strategies WHERE id=NEW.live_strategy_id;
    IF (NEW.user_id IS NOT NULL AND NEW.user_id<>parent.user_id) OR
       (NEW.workflow_id IS NOT NULL AND NEW.workflow_id<>parent.workflow_id) OR
       (NEW.execution_id IS NOT NULL AND NEW.execution_id IS DISTINCT FROM parent.execution_id) THEN
      RAISE EXCEPTION 'Reporting child identity mismatch'; END IF;
    NEW.user_id:=parent.user_id; NEW.workflow_id:=parent.workflow_id;
    IF TG_TABLE_NAME='portfolio' THEN
      IF (parent.mode='live' AND NEW.snapshot_at IS NULL) OR (parent.mode='backtest' AND NEW.date IS NULL) THEN
        RAISE EXCEPTION 'Reporting snapshot source timestamp missing'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: validate_workflow_run_contract(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."validate_workflow_run_contract"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF NEW.status NOT IN ('pending', 'queued', 'running', 'cancelling', 'success', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'invalid-workflow-run-status';
  END IF;
  IF NEW.scope_kind NOT IN ('workflow', 'cluster') THEN
    RAISE EXCEPTION 'invalid-workflow-run-scope-kind';
  END IF;
  IF (NEW.scope_kind = 'cluster') <> (NEW.scope_cluster_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid-workflow-run-cluster-scope';
  END IF;
  IF jsonb_typeof(NEW.scope_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'invalid-workflow-run-scope-snapshot';
  END IF;
  IF NEW.scope_kind = 'cluster' AND (NEW.source_workflow_revision IS NULL OR NEW.idempotency_key IS NULL OR NEW.request_fingerprint IS NULL OR length(NEW.request_fingerprint) = 0) THEN
    RAISE EXCEPTION 'incomplete-cluster-run-contract';
  END IF;
  IF NEW.cancel_acknowledged_at IS NOT NULL AND NEW.cancel_requested_at IS NULL THEN
    RAISE EXCEPTION 'invalid-workflow-run-cancellation-state';
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: write_backtest_history_batch("uuid", "uuid", "uuid", "jsonb"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."write_backtest_history_batch"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_rows" "jsonb") RETURNS "void"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $_$
DECLARE
  row_count integer;
  inserted_count integer;
  uuid_schema text;
  invalid_id boolean;
BEGIN
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Expected a backtest history batch' USING ERRCODE='22023';
  END IF;
  row_count := jsonb_array_length(p_rows);
  -- JSONB text includes formatting spaces absent from the client byte count.
  IF row_count NOT BETWEEN 1 AND 1000
    OR octet_length(p_rows::text) > (CASE WHEN row_count = 1 THEN 16777216 ELSE 8388608 END) THEN
    RAISE EXCEPTION 'Backtest history batch exceeds its size limit' USING ERRCODE='22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_rows) AS row_data(
      id uuid, workflow_id uuid, initiated_by uuid, scope_snapshot jsonb,
      started_at timestamptz, completed_at timestamptz, status text, result jsonb
    )
    WHERE row_data.id IS NULL OR row_data.workflow_id IS DISTINCT FROM p_workflow_id
      OR row_data.initiated_by IS DISTINCT FROM p_user_id
      OR row_data.scope_snapshot ->> 'backtestParentRunId' IS DISTINCT FROM p_run_id::text
      OR jsonb_typeof(row_data.scope_snapshot -> 'backtestBarSequence') IS DISTINCT FROM 'number'
      OR NOT (row_data.scope_snapshot ->> 'backtestBarSequence' ~ '^(0|[1-9][0-9]{0,15})$')
      OR (row_data.scope_snapshot ->> 'backtestBarSequence')::numeric > 9007199254740991
      OR jsonb_typeof(row_data.scope_snapshot -> 'backtestBarIndex') IS DISTINCT FROM 'number'
      OR NOT (row_data.scope_snapshot ->> 'backtestBarIndex' ~ '^-?[0-9]+$')
      OR jsonb_typeof(row_data.scope_snapshot -> 'backtestBarSymbol') IS DISTINCT FROM 'string'
      OR btrim(row_data.scope_snapshot ->> 'backtestBarSymbol') = ''
      OR jsonb_typeof(row_data.scope_snapshot -> 'backtestBarTime') IS DISTINCT FROM 'string'
      OR NOT isfinite((row_data.scope_snapshot ->> 'backtestBarTime')::timestamptz)
      OR isfinite(row_data.started_at) IS DISTINCT FROM true
      OR isfinite(row_data.completed_at) IS DISTINCT FROM true
      OR row_data.status IS NULL OR row_data.status NOT IN ('success','failed','cancelled')
      OR row_data.result -> 'success' IS DISTINCT FROM to_jsonb(row_data.status = 'success')
      OR row_data.result -> 'resultFinalized' IS DISTINCT FROM 'true'::jsonb
      OR jsonb_typeof(row_data.result -> 'nodeResults') IS DISTINCT FROM 'object'
      OR jsonb_typeof(row_data.result -> 'executionOrder') IS DISTINCT FROM 'array'
      OR jsonb_typeof(row_data.result -> 'nodeOutcomes') IS DISTINCT FROM 'object'
  ) THEN
    RAISE EXCEPTION 'Invalid backtest history row' USING ERRCODE='22023';
  END IF;

  -- Supabase and older installations can place uuid-ossp in different schemas.
  SELECT n.nspname INTO STRICT uuid_schema
  FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'uuid-ossp';
  EXECUTE format(
    'SELECT EXISTS (
      SELECT 1 FROM jsonb_to_recordset($1) AS r(id uuid, scope_snapshot jsonb)
      WHERE r.id IS DISTINCT FROM %I.uuid_generate_v5($2, ''backtest-bar:'' || (r.scope_snapshot ->> ''backtestBarSequence''))
    )', uuid_schema
  ) INTO invalid_id USING p_rows, p_run_id;
  IF invalid_id THEN RAISE EXCEPTION 'Invalid backtest history row ID' USING ERRCODE='22023'; END IF;

  PERFORM public.lock_backtest_history_parent(p_run_id, p_workflow_id, p_user_id);
  INSERT INTO public.workflow_runs (
    id, workflow_id, initiated_by, scope_snapshot, started_at, completed_at, status, result, error_message
  )
  SELECT r.id, p_workflow_id, p_user_id,
    jsonb_build_object('backtestParentRunId', p_run_id, 'backtestBarSequence', r.scope_snapshot -> 'backtestBarSequence',
      'backtestBarIndex', r.scope_snapshot -> 'backtestBarIndex', 'backtestBarSymbol', r.scope_snapshot -> 'backtestBarSymbol',
      'backtestBarTime', r.scope_snapshot -> 'backtestBarTime'),
    r.started_at, r.completed_at, r.status, r.result, r.error_message
  FROM jsonb_to_recordset(p_rows) AS r(
    id uuid, scope_snapshot jsonb, started_at timestamptz, completed_at timestamptz, status text, result jsonb, error_message text
  )
  ON CONFLICT (id) DO NOTHING;

  -- Rows inserted above already have the expected identity. Check stored
  -- identities only if ON CONFLICT skipped at least one row.
  GET DIAGNOSTICS inserted_count = ROW_COUNT;
  IF inserted_count = row_count THEN RETURN; END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_rows) AS r(id uuid, scope_snapshot jsonb)
    LEFT JOIN public.workflow_runs written ON written.id = r.id
    WHERE written.workflow_id IS DISTINCT FROM p_workflow_id
      OR written.initiated_by IS DISTINCT FROM p_user_id
      OR written.scope_snapshot ->> 'backtestParentRunId' IS DISTINCT FROM p_run_id::text
      OR written.scope_snapshot -> 'backtestBarSequence' IS DISTINCT FROM r.scope_snapshot -> 'backtestBarSequence'
  ) THEN
    RAISE EXCEPTION 'Backtest history row ID is already in use' USING ERRCODE='23505';
  END IF;
END $_$;


--
-- Name: write_leased_backtest_history_batch("uuid", "uuid", "uuid", "uuid", "jsonb"); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION "public"."write_leased_backtest_history_batch"("p_run_id" "uuid", "p_workflow_id" "uuid", "p_user_id" "uuid", "p_owner_token" "uuid", "p_rows" "jsonb") RETURNS "void"
    LANGUAGE "plpgsql"
    SET "search_path" TO ''
    AS $$
BEGIN
  PERFORM set_config('coreza.backtest_owner', p_owner_token::text, true);
  PERFORM public.write_backtest_history_batch(p_run_id, p_workflow_id, p_user_id, p_rows);
END $$;


--
-- Name: backtest_history_archives; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."backtest_history_archives" (
    "run_id" "uuid" NOT NULL,
    "workflow_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "generation" "uuid" NOT NULL,
    "spool_id" "uuid" NOT NULL,
    "format_version" smallint DEFAULT 2 NOT NULL,
    "transport" "text" DEFAULT 'journal'::"text" NOT NULL,
    "raw_archived_bytes" bigint DEFAULT 0 NOT NULL,
    "stored_archived_bytes" bigint DEFAULT 0 NOT NULL,
    "capture_state" "text" DEFAULT 'capturing'::"text" NOT NULL,
    "source_events" integer,
    "expected_events" integer,
    "expected_segments" integer,
    "archived_events" integer DEFAULT 0 NOT NULL,
    "archived_segments" integer DEFAULT 0 NOT NULL,
    "archived_objects" integer DEFAULT 0 NOT NULL,
    "archive_error" boolean DEFAULT false NOT NULL,
    "archive_attempts" integer DEFAULT 0 NOT NULL,
    "archive_retry_at" timestamp with time zone,
    "local_missing" boolean DEFAULT false NOT NULL,
    "storage_verified_at" timestamp with time zone,
    "archived_at" timestamp with time zone,
    "discarded_at" timestamp with time zone,
    "retention_days" integer,
    "expires_at" timestamp with time zone,
    "expired_at" timestamp with time zone,
    "local_removed" boolean DEFAULT false NOT NULL,
    CONSTRAINT "backtest_history_archives_capture_state_check" CHECK (("capture_state" = ANY (ARRAY['capturing'::"text", 'complete'::"text", 'incomplete'::"text", 'failed'::"text"]))),
    CONSTRAINT "backtest_history_archives_expected_events_check" CHECK (("expected_events" >= 0)),
    CONSTRAINT "backtest_history_archives_expected_segments_check" CHECK (("expected_segments" >= 0)),
    CONSTRAINT "backtest_history_archives_format_version_check" CHECK (("format_version" = ANY (ARRAY[1, 2]))),
    CONSTRAINT "backtest_history_archives_source_events_check" CHECK (("source_events" >= 0)),
    CONSTRAINT "backtest_history_archives_transport_check" CHECK (("transport" = ANY (ARRAY['journal'::"text", 'direct'::"text"]))),
    CONSTRAINT "backtest_history_v2_or_drained" CHECK ((("format_version" = 2) OR (("format_version" = 1) AND ("discarded_at" IS NOT NULL) AND "local_removed")))
);


--
-- Name: backtests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."backtests" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "workflow_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "description" "text",
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "start_date" "date" NOT NULL,
    "end_date" "date" NOT NULL,
    "initial_capital" numeric DEFAULT 100000 NOT NULL,
    "commission_rate" numeric,
    "slippage_rate" numeric,
    "data_frequency" "text" DEFAULT '1D'::"text" NOT NULL,
    "started_at" timestamp with time zone,
    "completed_at" timestamp with time zone,
    "error_message" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "workflow_run_id" "uuid"
);


--
-- Name: coreza_chat_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."coreza_chat_history" (
    "id" bigint NOT NULL,
    "session_id" "text" NOT NULL,
    "message" "jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


--
-- Name: coreza_chat_history_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE "public"."coreza_chat_history_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: coreza_chat_history_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE "public"."coreza_chat_history_id_seq" OWNED BY "public"."coreza_chat_history"."id";


--
-- Name: history_segments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."history_segments" (
    "run_id" "uuid",
    "generation" "uuid" NOT NULL,
    "segment_index" integer,
    "segment_id" "uuid",
    "first_sequence" integer,
    "event_count" integer,
    "object_bytes" integer NOT NULL,
    "object_hash" "text",
    "payload_hash" "text",
    "directory" "jsonb" NOT NULL,
    "raw_bytes" integer,
    "started_min" timestamp with time zone,
    "started_max" timestamp with time zone,
    "bar_min" timestamp with time zone,
    "bar_max" timestamp with time zone,
    "object_key" "text" NOT NULL,
    "claim_token" "uuid" NOT NULL,
    "claim_until" timestamp with time zone NOT NULL,
    "published" boolean DEFAULT false NOT NULL,
    "cleanup_after" timestamp with time zone,
    "cleaned_at" timestamp with time zone,
    "cleanup_attempts" integer DEFAULT 0 NOT NULL,
    "live_generation" "uuid" GENERATED ALWAYS AS (
CASE
    WHEN ("run_id" IS NULL) THEN "generation"
    ELSE NULL::"uuid"
END) STORED,
    "first_seq" bigint,
    "last_seq" bigint,
    "runs" "uuid"[],
    "latest_run" "uuid",
    "published_at" timestamp with time zone,
    "cleanup_claim" "uuid",
    "cleanup_expires_at" timestamp with time zone,
    CONSTRAINT "backtest_history_archive_segments_event_count_check" CHECK (("event_count" > 0)),
    CONSTRAINT "backtest_history_archive_segments_first_sequence_check" CHECK (("first_sequence" >= 0)),
    CONSTRAINT "backtest_history_archive_segments_object_bytes_check" CHECK ((("object_bytes" >= 1) AND ("object_bytes" <= 16777216))),
    CONSTRAINT "backtest_history_archive_segments_object_hash_check" CHECK (("object_hash" ~ '^[0-9a-f]{64}$'::"text")),
    CONSTRAINT "backtest_history_archive_segments_payload_hash_check" CHECK (("payload_hash" ~ '^[0-9a-f]{64}$'::"text")),
    CONSTRAINT "backtest_history_archive_segments_segment_index_check" CHECK (("segment_index" >= 0)),
    CONSTRAINT "history_segments_owner_shape" CHECK (((("run_id" IS NOT NULL) AND ("segment_index" IS NOT NULL) AND ("segment_id" IS NOT NULL) AND ("first_sequence" IS NOT NULL) AND ("event_count" IS NOT NULL) AND ("object_hash" IS NOT NULL) AND ("payload_hash" IS NOT NULL) AND ("first_seq" IS NULL) AND ("last_seq" IS NULL) AND ("runs" IS NULL) AND ("latest_run" IS NULL) AND ("published_at" IS NULL) AND ("cleanup_claim" IS NULL) AND ("cleanup_expires_at" IS NULL)) OR (("run_id" IS NULL) AND ("segment_index" IS NULL) AND ("segment_id" IS NULL) AND ("first_sequence" IS NULL) AND ("event_count" IS NULL) AND ("object_hash" IS NULL) AND ("payload_hash" IS NULL) AND ("first_seq" IS NOT NULL) AND ("first_seq" > 0) AND ("last_seq" IS NOT NULL) AND ("last_seq" >= "first_seq") AND (("last_seq" - "first_seq") < 1536) AND ("runs" IS NOT NULL) AND ("cardinality"("runs") = (("last_seq" - "first_seq") + 1)) AND ("latest_run" IS NOT NULL) AND ("array_position"("runs", "latest_run") IS NOT NULL) AND ("started_min" IS NOT NULL) AND ("started_max" IS NOT NULL) AND ("started_min" <= "started_max") AND (NOT "published") AND (("cleanup_claim" IS NULL) = ("cleanup_expires_at" IS NULL)))))
);


--
-- Name: history_backtest_segments; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW "public"."history_backtest_segments" WITH ("security_barrier"='true') AS
 SELECT "run_id",
    "generation",
    "segment_index",
    "segment_id",
    "first_sequence",
    "event_count",
    "object_bytes",
    "object_hash",
    "payload_hash",
    "directory",
    "raw_bytes",
    "started_min",
    "started_max",
    "bar_min",
    "bar_max",
    "object_key",
    "claim_token",
    "claim_until",
    "published",
    "cleanup_after",
    "cleaned_at",
    "cleanup_attempts"
   FROM "public"."history_segments"
  WHERE ("run_id" IS NOT NULL)
  WITH LOCAL CHECK OPTION;


--
-- Name: history_live_segments; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW "public"."history_live_segments" WITH ("security_barrier"='true') AS
 SELECT "generation",
    "first_seq",
    "last_seq",
    "directory" AS "descriptor",
    "object_key",
    "claim_token" AS "claim",
    "runs",
    "object_bytes" AS "bytes",
    "started_min" AS "earliest",
    "started_max" AS "latest",
    "latest_run",
    "claim_until" AS "expires_at",
    "published_at",
    "cleanup_attempts" AS "retries",
    "cleanup_after" AS "remove_after",
    "cleaned_at" AS "removed_at",
    "cleanup_claim",
    "cleanup_expires_at"
   FROM "public"."history_segments"
  WHERE ("run_id" IS NULL)
  WITH LOCAL CHECK OPTION;


--
-- Name: live_fills; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."live_fills" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "fill_id" "text" NOT NULL,
    "broker" "text" NOT NULL,
    "credential_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "workflow_id" "uuid",
    "execution_id" "uuid",
    "symbol" "text" NOT NULL,
    "side" "text" NOT NULL,
    "qty" numeric NOT NULL,
    "price" numeric NOT NULL,
    "commission" numeric DEFAULT 0 NOT NULL,
    "commission_asset" "text",
    "quote_qty" numeric,
    "order_id" "text",
    "order_type" "text",
    "timeInForce" "text",
    "limit_price" numeric,
    "stop_price" numeric,
    "trail_price" numeric,
    "trail_percent" numeric,
    "tag" "text",
    "fill_status" "text",
    "reject_reason" "text",
    "algo_id" "text",
    "event_time" timestamp with time zone NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


--
-- Name: live_journal_generations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."live_journal_generations" (
    "id" "uuid" NOT NULL,
    "activation" "uuid" NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "workflow" "uuid" NOT NULL,
    "version_id" "uuid" NOT NULL,
    "revision" bigint NOT NULL,
    "spool" "uuid" NOT NULL,
    "fence" "uuid" NOT NULL,
    "mode" "text" DEFAULT 'journal_storage_v1'::"text" NOT NULL,
    "source" "jsonb" NOT NULL,
    "protected_source" "text",
    "binding" "text",
    "state" "text" DEFAULT 'claimed'::"text" NOT NULL,
    "published" bigint DEFAULT 0 NOT NULL,
    "confirmed" bigint DEFAULT 0 NOT NULL,
    "cutoff" bigint,
    "clear_epoch" integer DEFAULT 0 NOT NULL,
    "successes" bigint DEFAULT 0 NOT NULL,
    "failures" bigint DEFAULT 0 NOT NULL,
    "cancellations" bigint DEFAULT 0 NOT NULL,
    CONSTRAINT "live_journal_generations_binding_check" CHECK (("binding" ~ '^[a-f0-9]{64}$'::"text")),
    CONSTRAINT "live_journal_generations_check" CHECK ((("confirmed" >= 0) AND ("confirmed" <= "published"))),
    CONSTRAINT "live_journal_generations_check1" CHECK ((("published" = (("successes" + "failures") + "cancellations")) AND ("published" >= 0) AND ("published" <= "cutoff"))),
    CONSTRAINT "live_journal_generations_mode_check" CHECK (("mode" = 'journal_storage_v1'::"text")),
    CONSTRAINT "live_journal_generations_protected_source_check" CHECK (("protected_source" ~ '^[a-f0-9]{64}$'::"text")),
    CONSTRAINT "live_journal_generations_state_check" CHECK (("state" = ANY (ARRAY['claimed'::"text", 'open'::"text", 'closing'::"text", 'settled'::"text", 'cleared'::"text"])))
);


--
-- Name: portfolio; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."portfolio" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "live_strategy_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "workflow_id" "uuid" NOT NULL,
    "execution_id" "uuid",
    "date" "date",
    "total_value" numeric,
    "equity_open" numeric,
    "equity_high" numeric,
    "equity_low" numeric,
    "equity_close" numeric,
    "equity_sample_count" integer,
    "cash_balance" numeric,
    "stock_value" numeric,
    "daily_return" numeric,
    "snapshot_at" timestamp with time zone,
    "broker" "text",
    "credential_id" "uuid",
    "base_currency" "text",
    "balances" "jsonb",
    "cash" numeric,
    "equity" numeric,
    "realized_pnl" numeric,
    "unrealized_pnl" numeric,
    "positions_count" integer,
    "total_value_usdt" numeric,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "portfolio_equity_ohlc_valid" CHECK ((("num_nonnulls"("equity_open", "equity_high", "equity_low", "equity_close", "equity_sample_count") = 0) OR (("num_nonnulls"("equity_open", "equity_high", "equity_low", "equity_close", "equity_sample_count") = 5) AND ("equity_sample_count" > 0) AND ("total_value" IS NOT NULL) AND ("equity_close" = "total_value") AND ("equity_high" >= GREATEST("equity_open", "equity_close")) AND ("equity_low" <= LEAST("equity_open", "equity_close")) AND ("equity_high" >= "equity_low") AND ("equity_low" > '-Infinity'::numeric) AND ("equity_high" < 'Infinity'::numeric))))
);


--
-- Name: COLUMN "portfolio"."equity_open"; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN "public"."portfolio"."equity_open" IS 'First observed portfolio equity in the UTC reporting day; not a security price.';


--
-- Name: COLUMN "portfolio"."equity_sample_count"; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN "public"."portfolio"."equity_sample_count" IS 'Distinct observed valuation timestamps in the UTC day. One observation produces a sparse doji.';


--
-- Name: projects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."projects" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "description" "text",
    "status" "text" DEFAULT 'active'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


--
-- Name: trades; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."trades" (
    "id" "uuid" NOT NULL,
    "live_strategy_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "workflow_id" "uuid" NOT NULL,
    "execution_id" "uuid",
    "symbol" "text" NOT NULL,
    "action" "text" NOT NULL,
    "quantity" numeric NOT NULL,
    "entryPrice" numeric,
    "exitPrice" numeric NOT NULL,
    "entryTime" timestamp with time zone,
    "exitTime" timestamp with time zone NOT NULL,
    "commission" numeric,
    "slippage" numeric,
    "return_pct" numeric,
    "net_pnl" numeric,
    "gross_pnl" numeric,
    "portfolio_value_before" numeric,
    "portfolio_value_after" numeric,
    "holding_period_bars" integer,
    "exit_reason" "text",
    "entry_order_id" "text",
    "exit_order_id" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


--
-- Name: user_credentials; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."user_credentials" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "service_type" "text" NOT NULL,
    "name" "text" NOT NULL,
    "enc_payload" "text",
    "iv" "text",
    "auth_tag" "text",
    "dek_wrapped" "text",
    "is_encrypted" boolean DEFAULT false,
    "enc_version" smallint DEFAULT 1,
    "key_algo" "text" DEFAULT 'AES-256-GCM'::"text",
    "key_ref" "text" DEFAULT 'env:v1'::"text",
    "scopes" "text",
    "client_json" "jsonb" DEFAULT '{}'::"jsonb",
    "token_json" "jsonb" DEFAULT '{}'::"jsonb",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"()
);


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."users" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid",
    "first_name" character varying NOT NULL,
    "last_name" character varying NOT NULL,
    "phone" "text",
    "location" "text",
    "timezone" "text",
    "selected_markets" "text"[],
    "created_at" timestamp with time zone DEFAULT "now"(),
    "updated_at" timestamp with time zone DEFAULT "now"(),
    CONSTRAINT "users_selected_markets_allowed" CHECK ((("selected_markets" IS NULL) OR (("selected_markets" <@ ARRAY['nyse'::"text", 'nasdaq'::"text", 'nse'::"text", 'bse'::"text", 'crypto'::"text"]) AND ("array_position"("selected_markets", NULL::"text") IS NULL) AND (("cardinality"("selected_markets") = 0) OR ("array_ndims"("selected_markets") = 1)))))
);


--
-- Name: COLUMN "users"."selected_markets"; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN "public"."users"."selected_markets" IS 'Dashboard market display IDs. NULL defaults to NYSE/NASDAQ; empty array means none. No trading subscription effects.';


--
-- Name: workflow_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE "public"."workflow_versions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "workflow_id" "uuid" NOT NULL,
    "version_number" integer NOT NULL,
    "name" "text" NOT NULL,
    "nodes" "jsonb" NOT NULL,
    "edges" "jsonb" NOT NULL,
    "node_clusters" "jsonb" DEFAULT '[]'::"jsonb" NOT NULL,
    "node_count" integer NOT NULL,
    "edge_count" integer NOT NULL,
    "change_description" "text",
    "is_active" boolean DEFAULT false,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "source_workflow_revision" bigint,
    CONSTRAINT "workflow_versions_node_clusters_check" CHECK (("jsonb_typeof"("node_clusters") = 'array'::"text"))
);


--
-- Name: coreza_chat_history id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."coreza_chat_history" ALTER COLUMN "id" SET DEFAULT "nextval"('"public"."coreza_chat_history_id_seq"'::"regclass");


--
-- Name: history_segments backtest_history_archive_segments_object_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."history_segments"
    ADD CONSTRAINT "backtest_history_archive_segments_object_key_key" UNIQUE ("object_key");


--
-- Name: backtest_history_archives backtest_history_archives_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."backtest_history_archives"
    ADD CONSTRAINT "backtest_history_archives_pkey" PRIMARY KEY ("run_id");


--
-- Name: backtest_history_archives backtest_history_archives_run_id_generation_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."backtest_history_archives"
    ADD CONSTRAINT "backtest_history_archives_run_id_generation_key" UNIQUE ("run_id", "generation");


--
-- Name: backtests backtests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."backtests"
    ADD CONSTRAINT "backtests_pkey" PRIMARY KEY ("id");


--
-- Name: coreza_chat_history coreza_chat_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."coreza_chat_history"
    ADD CONSTRAINT "coreza_chat_history_pkey" PRIMARY KEY ("id");


--
-- Name: live_fills live_fills_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_fills"
    ADD CONSTRAINT "live_fills_pkey" PRIMARY KEY ("id");


--
-- Name: live_journal_generations live_journal_generations_activation_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_journal_generations"
    ADD CONSTRAINT "live_journal_generations_activation_key" UNIQUE ("activation");


--
-- Name: live_journal_generations live_journal_generations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_journal_generations"
    ADD CONSTRAINT "live_journal_generations_pkey" PRIMARY KEY ("id");


--
-- Name: live_strategies live_strategies_backtest_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_strategies"
    ADD CONSTRAINT "live_strategies_backtest_id_key" UNIQUE ("backtest_id");


--
-- Name: live_strategies live_strategies_execution_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_strategies"
    ADD CONSTRAINT "live_strategies_execution_id_key" UNIQUE ("execution_id");


--
-- Name: live_strategies live_strategies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_strategies"
    ADD CONSTRAINT "live_strategies_pkey" PRIMARY KEY ("id");


--
-- Name: portfolio portfolio_live_strategy_id_date_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."portfolio"
    ADD CONSTRAINT "portfolio_live_strategy_id_date_key" UNIQUE ("live_strategy_id", "date");


--
-- Name: portfolio portfolio_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."portfolio"
    ADD CONSTRAINT "portfolio_pkey" PRIMARY KEY ("id");


--
-- Name: projects projects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."projects"
    ADD CONSTRAINT "projects_pkey" PRIMARY KEY ("id");


--
-- Name: trades trades_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."trades"
    ADD CONSTRAINT "trades_pkey" PRIMARY KEY ("id");


--
-- Name: live_fills uq_live_fills_dedup; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_fills"
    ADD CONSTRAINT "uq_live_fills_dedup" UNIQUE ("user_id", "broker", "symbol", "fill_id");


--
-- Name: user_credentials user_credentials_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."user_credentials"
    ADD CONSTRAINT "user_credentials_pkey" PRIMARY KEY ("id");


--
-- Name: user_credentials user_credentials_user_service_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."user_credentials"
    ADD CONSTRAINT "user_credentials_user_service_name_key" UNIQUE ("user_id", "service_type", "name");


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."users"
    ADD CONSTRAINT "users_pkey" PRIMARY KEY ("id");


--
-- Name: users users_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."users"
    ADD CONSTRAINT "users_user_id_key" UNIQUE ("user_id");


--
-- Name: workflow_runs workflow_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflow_runs"
    ADD CONSTRAINT "workflow_runs_pkey" PRIMARY KEY ("id");


--
-- Name: workflow_versions workflow_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflow_versions"
    ADD CONSTRAINT "workflow_versions_pkey" PRIMARY KEY ("id");


--
-- Name: workflow_versions workflow_versions_workflow_version_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflow_versions"
    ADD CONSTRAINT "workflow_versions_workflow_version_unique" UNIQUE ("workflow_id", "version_number");


--
-- Name: workflows workflows_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflows"
    ADD CONSTRAINT "workflows_pkey" PRIMARY KEY ("id");


--
-- Name: backtest_history_direct_recovery; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtest_history_direct_recovery" ON "public"."backtest_history_archives" USING "btree" ("run_id") WHERE (("transport" = 'direct'::"text") AND ("capture_state" = 'capturing'::"text") AND ("discarded_at" IS NULL));


--
-- Name: backtest_history_expires; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtest_history_expires" ON "public"."backtest_history_archives" USING "btree" ("expires_at", "run_id") WHERE (("discarded_at" IS NULL) AND ("expires_at" IS NOT NULL));


--
-- Name: backtest_history_packs_bar_max; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtest_history_packs_bar_max" ON "public"."history_segments" USING "btree" ("run_id", "generation", "bar_max" DESC, "segment_index") WHERE ("published" AND ("directory" IS NOT NULL));


--
-- Name: backtest_history_packs_bar_min; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtest_history_packs_bar_min" ON "public"."history_segments" USING "btree" ("run_id", "generation", "bar_min", "segment_index") WHERE ("published" AND ("directory" IS NOT NULL));


--
-- Name: backtest_history_packs_sequence; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtest_history_packs_sequence" ON "public"."history_segments" USING "btree" ("run_id", "generation", "first_sequence") WHERE ("published" AND ("directory" IS NOT NULL));


--
-- Name: backtest_history_packs_started_max; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtest_history_packs_started_max" ON "public"."history_segments" USING "btree" ("run_id", "generation", "started_max" DESC, "segment_index") WHERE ("published" AND ("directory" IS NOT NULL));


--
-- Name: backtest_history_packs_started_min; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtest_history_packs_started_min" ON "public"."history_segments" USING "btree" ("run_id", "generation", "started_min", "segment_index") WHERE ("published" AND ("directory" IS NOT NULL));


--
-- Name: backtest_history_pending_archive; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtest_history_pending_archive" ON "public"."backtest_history_archives" USING "btree" ("spool_id", "run_id") WHERE (("transport" = 'journal'::"text") AND ("discarded_at" IS NULL) AND ("archived_at" IS NULL) AND (NOT "local_missing"));


--
-- Name: backtest_history_pending_local_cleanup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtest_history_pending_local_cleanup" ON "public"."backtest_history_archives" USING "btree" ("spool_id", "run_id") WHERE ((NOT "local_removed") AND (("discarded_at" IS NOT NULL) OR ("archived_at" IS NOT NULL)));


--
-- Name: backtests_workflow_history_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "backtests_workflow_history_idx" ON "public"."backtests" USING "btree" ("workflow_id", "started_at" DESC, "id" DESC);


--
-- Name: backtests_workflow_run_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "backtests_workflow_run_id_idx" ON "public"."backtests" USING "btree" ("workflow_run_id") WHERE ("workflow_run_id" IS NOT NULL);


--
-- Name: history_segments_backtest_cleanup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "history_segments_backtest_cleanup" ON "public"."history_segments" USING "btree" ("cleanup_after") WHERE (("run_id" IS NOT NULL) AND ("cleanup_after" IS NOT NULL));


--
-- Name: history_segments_backtest_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "history_segments_backtest_key" ON "public"."history_segments" USING "btree" ("run_id", "generation", "segment_index") WHERE ("run_id" IS NOT NULL);


--
-- Name: history_segments_live_by_run; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "history_segments_live_by_run" ON "public"."history_segments" USING "gin" ("runs") WHERE ("run_id" IS NULL);


--
-- Name: history_segments_live_claim; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "history_segments_live_claim" ON "public"."history_segments" USING "btree" ("generation") WHERE (("run_id" IS NULL) AND ("published_at" IS NULL));


--
-- Name: history_segments_live_cleanup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "history_segments_live_cleanup" ON "public"."history_segments" USING "btree" ("cleanup_after", "generation", "first_seq") WHERE (("run_id" IS NULL) AND ("cleanup_after" IS NOT NULL));


--
-- Name: history_segments_live_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "history_segments_live_key" ON "public"."history_segments" USING "btree" ("generation", "first_seq") WHERE ("run_id" IS NULL);


--
-- Name: history_segments_live_recent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "history_segments_live_recent" ON "public"."history_segments" USING "btree" ("generation", "started_max" DESC, "latest_run" DESC) WHERE ("run_id" IS NULL);


--
-- Name: idx_coreza_chat_history_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "idx_coreza_chat_history_session" ON "public"."coreza_chat_history" USING "btree" ("session_id", "id");


--
-- Name: idx_live_fills_user_symbol; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "idx_live_fills_user_symbol" ON "public"."live_fills" USING "btree" ("user_id", "broker", "symbol", "fill_id");


--
-- Name: idx_workflow_runs_schedule_key_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "idx_workflow_runs_schedule_key_unique" ON "public"."workflow_runs" USING "btree" ("workflow_id", "schedule_key") WHERE ("schedule_key" IS NOT NULL);


--
-- Name: idx_workflow_runs_workflow_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "idx_workflow_runs_workflow_id" ON "public"."workflow_runs" USING "btree" ("workflow_id");


--
-- Name: live_journal_one_writer; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "live_journal_one_writer" ON "public"."live_journal_generations" USING "btree" ("spool") WHERE ("state" = ANY (ARRAY['claimed'::"text", 'open'::"text", 'closing'::"text"]));


--
-- Name: live_journal_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "live_journal_owner" ON "public"."live_journal_generations" USING "btree" ("owner_id", "workflow");


--
-- Name: live_strategies_owner_mode_start; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "live_strategies_owner_mode_start" ON "public"."live_strategies" USING "btree" ("user_id", "mode", "started_at" DESC, "id" DESC);


--
-- Name: live_strategies_owner_mode_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "live_strategies_owner_mode_status" ON "public"."live_strategies" USING "btree" ("user_id", "mode", "status");


--
-- Name: live_strategies_pending_metrics; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "live_strategies_pending_metrics" ON "public"."live_strategies" USING "btree" ("id") WHERE (("mode" = 'live'::"text") AND (("metrics_updated_at" IS NULL) OR (("metrics_context" ->> 'refresh_pending'::"text") = 'true'::"text") OR (("metrics_context" ->> 'finalization_pending'::"text") = 'true'::"text")));


--
-- Name: live_strategies_version_ref_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "live_strategies_version_ref_idx" ON "public"."live_strategies" USING "btree" ("workflow_version_id") WHERE ("workflow_version_id" IS NOT NULL);


--
-- Name: live_strategies_workflow_history_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "live_strategies_workflow_history_idx" ON "public"."live_strategies" USING "btree" ("workflow_id", "mode", "started_at" DESC, "id" DESC);


--
-- Name: portfolio_snapshot_source; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "portfolio_snapshot_source" ON "public"."portfolio" USING "btree" ("live_strategy_id", "broker", "credential_id", "base_currency", "snapshot_at", "id");


--
-- Name: portfolio_strategy_snapshot; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "portfolio_strategy_snapshot" ON "public"."portfolio" USING "btree" ("live_strategy_id", "snapshot_at", "id");


--
-- Name: trades_strategy_exit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "trades_strategy_exit" ON "public"."trades" USING "btree" ("live_strategy_id", "exitTime", "id");


--
-- Name: workflow_runs_activation_history_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "workflow_runs_activation_history_idx" ON "public"."workflow_runs" USING "btree" ("workflow_id", "execution_id", "started_at", "id") WHERE ("execution_id" IS NOT NULL);


--
-- Name: workflow_runs_active_cluster_lookup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "workflow_runs_active_cluster_lookup" ON "public"."workflow_runs" USING "btree" ("workflow_id", "initiated_by", "scope_cluster_id", "started_at" DESC) WHERE (("scope_kind" = 'cluster'::"text") AND ("status" = ANY (ARRAY['pending'::"text", 'queued'::"text", 'running'::"text", 'cancelling'::"text"])));


--
-- Name: workflow_runs_backtest_parent_history_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "workflow_runs_backtest_parent_history_idx" ON "public"."workflow_runs" USING "btree" ("workflow_id", (("scope_snapshot" ->> 'backtestParentRunId'::"text")), "started_at", "id") WHERE (("scope_snapshot" ->> 'backtestParentRunId'::"text") IS NOT NULL);


--
-- Name: workflow_runs_cancellation_pending; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "workflow_runs_cancellation_pending" ON "public"."workflow_runs" USING "btree" ("cancel_requested_at") WHERE (("cancel_requested_at" IS NOT NULL) AND ("cancel_acknowledged_at" IS NULL));


--
-- Name: workflow_runs_direct_lease_expiry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "workflow_runs_direct_lease_expiry_idx" ON "public"."workflow_runs" USING "btree" ("lease_expires_at", "id") WHERE ("lease_owner_hash" IS NOT NULL);


--
-- Name: workflow_runs_manual_idempotency; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "workflow_runs_manual_idempotency" ON "public"."workflow_runs" USING "btree" ("workflow_id", "initiated_by", "idempotency_key") WHERE ("idempotency_key" IS NOT NULL);


--
-- Name: workflow_runs_protected_entry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "workflow_runs_protected_entry_idx" ON "public"."workflow_runs" USING "btree" ("execution_id", (("protected_live_publication" ->> 'entryId'::"text"))) WHERE ("protected_live_publication" IS NOT NULL);


--
-- Name: workflow_runs_protected_event_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "workflow_runs_protected_event_idx" ON "public"."workflow_runs" USING "btree" ("execution_id", (("protected_live_publication" ->> 'eventId'::"text"))) WHERE ("protected_live_publication" IS NOT NULL);


--
-- Name: workflow_runs_started_backtest_history_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "workflow_runs_started_backtest_history_idx" ON "public"."workflow_runs" USING "btree" ("workflow_id", "started_at" DESC, "id" DESC) WHERE ((("scope_snapshot" ->> 'executionMode'::"text") = 'backtest'::"text") AND (("scope_snapshot" ->> 'backtestStarted'::"text") = 'true'::"text") AND (("scope_snapshot" ->> 'backtestParentRunId'::"text") IS NULL));


--
-- Name: workflow_runs_version_ref_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "workflow_runs_version_ref_idx" ON "public"."workflow_runs" USING "btree" ("workflow_version_id") WHERE ("workflow_version_id" IS NOT NULL);


--
-- Name: workflow_versions_source_revision_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "workflow_versions_source_revision_idx" ON "public"."workflow_versions" USING "btree" ("workflow_id", "source_workflow_revision") WHERE ("source_workflow_revision" IS NOT NULL);


--
-- Name: backtests backtest_reporting_lifecycle; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "backtest_reporting_lifecycle" AFTER INSERT OR UPDATE OF "status", "started_at", "completed_at", "error_message" ON "public"."backtests" FOR EACH ROW EXECUTE FUNCTION "public"."mirror_backtest_reporting"();


--
-- Name: workflow_runs discard_deleted_backtest_journal; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "discard_deleted_backtest_journal" AFTER DELETE ON "public"."workflow_runs" FOR EACH ROW WHEN ((("old"."scope_snapshot" ->> 'historyJournal'::"text") = 'true'::"text")) EXECUTE FUNCTION "public"."discard_deleted_backtest_journal"();


--
-- Name: workflow_runs guard_backtest_history_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_backtest_history_insert" BEFORE INSERT ON "public"."workflow_runs" FOR EACH ROW WHEN ((("new"."scope_snapshot" ->> 'backtestParentRunId'::"text") IS NOT NULL)) EXECUTE FUNCTION "public"."guard_backtest_history_insert"();


--
-- Name: backtests guard_backtest_workflow_run; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_backtest_workflow_run" BEFORE INSERT OR UPDATE OF "workflow_run_id", "workflow_id", "user_id" ON "public"."backtests" FOR EACH ROW EXECUTE FUNCTION "public"."guard_backtest_workflow_run"();


--
-- Name: workflows guard_direct_backtest_activation_owner; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_direct_backtest_activation_owner" BEFORE UPDATE OF "is_active", "active_execution_id" ON "public"."workflows" FOR EACH ROW WHEN (("old"."active_execution_id" IS NOT NULL)) EXECUTE FUNCTION "public"."guard_direct_backtest_owner"();


--
-- Name: workflow_runs guard_direct_backtest_run_owner; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_direct_backtest_run_owner" BEFORE UPDATE OF "status" ON "public"."workflow_runs" FOR EACH ROW WHEN (((("old"."scope_snapshot" ->> 'executionMode'::"text") = 'backtest'::"text") AND (("old"."scope_snapshot" ->> 'backtestParentRunId'::"text") IS NULL))) EXECUTE FUNCTION "public"."guard_direct_backtest_owner"();


--
-- Name: workflow_runs guard_direct_backtest_verifier; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_direct_backtest_verifier" BEFORE UPDATE OF "lease_owner_hash" ON "public"."workflow_runs" FOR EACH ROW WHEN (("new"."lease_owner_hash" IS DISTINCT FROM "old"."lease_owner_hash")) EXECUTE FUNCTION "public"."guard_direct_backtest_verifier"();


--
-- Name: live_strategies guard_journal_activation; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_journal_activation" BEFORE DELETE OR UPDATE ON "public"."live_strategies" FOR EACH ROW EXECUTE FUNCTION "public"."guard_journal_activation"();


--
-- Name: workflow_runs guard_journal_run; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_journal_run" BEFORE INSERT OR UPDATE OF "execution_id" ON "public"."workflow_runs" FOR EACH ROW WHEN (("new"."execution_id" IS NOT NULL)) EXECUTE FUNCTION "public"."guard_journal_run"();


--
-- Name: backtests guard_leased_backtest_report; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_leased_backtest_report" BEFORE INSERT ON "public"."backtests" FOR EACH ROW WHEN (("new"."workflow_run_id" IS NOT NULL)) EXECUTE FUNCTION "public"."guard_leased_backtest_report"();


--
-- Name: backtests guard_leased_backtest_report_completion; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_leased_backtest_report_completion" BEFORE UPDATE OF "status" ON "public"."backtests" FOR EACH ROW WHEN (("old"."workflow_run_id" IS NOT NULL)) EXECUTE FUNCTION "public"."guard_leased_backtest_report"();


--
-- Name: live_strategies guard_live_graph_activation; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_live_graph_activation" BEFORE INSERT OR DELETE OR UPDATE ON "public"."live_strategies" FOR EACH ROW EXECUTE FUNCTION "public"."guard_live_graph_activation"();


--
-- Name: workflow_runs guard_live_graph_run; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_live_graph_run" BEFORE INSERT OR DELETE OR UPDATE ON "public"."workflow_runs" FOR EACH ROW EXECUTE FUNCTION "public"."guard_live_graph_run"();


--
-- Name: workflow_versions guard_live_graph_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_live_graph_version" BEFORE DELETE OR UPDATE ON "public"."workflow_versions" FOR EACH ROW EXECUTE FUNCTION "public"."guard_live_graph_version"();


--
-- Name: workflows guard_live_graph_workflow; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_live_graph_workflow" BEFORE DELETE OR UPDATE OF "user_id" ON "public"."workflows" FOR EACH ROW EXECUTE FUNCTION "public"."guard_live_graph_workflow"();


--
-- Name: workflows guard_nested_workflow_writer; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_nested_workflow_writer" BEFORE UPDATE ON "public"."workflows" FOR EACH ROW EXECUTE FUNCTION "public"."guard_nested_workflow_writer"();


--
-- Name: live_strategies guard_protected_live_activation; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_protected_live_activation" BEFORE INSERT OR DELETE OR UPDATE ON "public"."live_strategies" FOR EACH ROW EXECUTE FUNCTION "public"."guard_protected_live_activation"();


--
-- Name: workflow_runs guard_protected_live_run; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_protected_live_run" BEFORE INSERT OR DELETE OR UPDATE ON "public"."workflow_runs" FOR EACH ROW EXECUTE FUNCTION "public"."guard_protected_live_run"();


--
-- Name: live_strategies guard_protected_live_terminal; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_protected_live_terminal" BEFORE INSERT OR UPDATE ON "public"."live_strategies" FOR EACH ROW EXECUTE FUNCTION "public"."guard_protected_live_terminal"();


--
-- Name: workflow_versions guard_protected_live_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_protected_live_version" BEFORE DELETE OR UPDATE ON "public"."workflow_versions" FOR EACH ROW EXECUTE FUNCTION "public"."guard_protected_live_version"();


--
-- Name: workflows guard_protected_live_workflow_owner; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_protected_live_workflow_owner" BEFORE UPDATE OF "user_id", "is_active", "active_execution_id" ON "public"."workflows" FOR EACH ROW EXECUTE FUNCTION "public"."guard_protected_live_workflow_owner"();


--
-- Name: workflows guard_queued_live_pin; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_queued_live_pin" BEFORE INSERT OR DELETE OR UPDATE OF "user_id", "active_execution_id", "active_workflow_version_id", "is_active" ON "public"."workflows" FOR EACH ROW EXECUTE FUNCTION "public"."guard_queued_live_pin"();


--
-- Name: workflow_runs guard_terminal_backtest_history; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "guard_terminal_backtest_history" BEFORE UPDATE OF "status", "result" ON "public"."workflow_runs" FOR EACH ROW WHEN ((("old"."status" = ANY (ARRAY['success'::"text", 'failed'::"text", 'cancelled'::"text"])) AND ("old"."scope_snapshot" @> '{"barHistory": true, "executionMode": "backtest", "backtestStarted": true}'::"jsonb") AND (("old"."scope_snapshot" ->> 'backtestParentRunId'::"text") IS NULL))) EXECUTE FUNCTION "public"."guard_terminal_backtest_history"();


--
-- Name: live_strategies reporting_header_scope; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "reporting_header_scope" BEFORE INSERT OR UPDATE ON "public"."live_strategies" FOR EACH ROW EXECUTE FUNCTION "public"."validate_reporting_scope"();


--
-- Name: portfolio reporting_portfolio_scope; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "reporting_portfolio_scope" BEFORE INSERT OR UPDATE ON "public"."portfolio" FOR EACH ROW EXECUTE FUNCTION "public"."validate_reporting_scope"();


--
-- Name: portfolio reporting_snapshot_inserted; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "reporting_snapshot_inserted" AFTER INSERT ON "public"."portfolio" REFERENCING NEW TABLE AS "reporting_changed" FOR EACH STATEMENT EXECUTE FUNCTION "public"."mark_reporting_changes"();


--
-- Name: portfolio reporting_snapshot_updated; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "reporting_snapshot_updated" AFTER UPDATE ON "public"."portfolio" REFERENCING NEW TABLE AS "reporting_changed" FOR EACH STATEMENT EXECUTE FUNCTION "public"."mark_reporting_changes"();


--
-- Name: trades reporting_trade_inserted; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "reporting_trade_inserted" AFTER INSERT ON "public"."trades" REFERENCING NEW TABLE AS "reporting_changed" FOR EACH STATEMENT EXECUTE FUNCTION "public"."mark_reporting_changes"();


--
-- Name: trades reporting_trade_scope; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "reporting_trade_scope" BEFORE INSERT OR UPDATE ON "public"."trades" FOR EACH ROW EXECUTE FUNCTION "public"."validate_reporting_scope"();


--
-- Name: trades reporting_trade_updated; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "reporting_trade_updated" AFTER UPDATE ON "public"."trades" REFERENCING NEW TABLE AS "reporting_changed" FOR EACH STATEMENT EXECUTE FUNCTION "public"."mark_reporting_changes"();


--
-- Name: projects update_projects_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "update_projects_updated_at" BEFORE UPDATE ON "public"."projects" FOR EACH ROW EXECUTE FUNCTION "public"."update_updated_at_column"();


--
-- Name: user_credentials update_user_credentials_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "update_user_credentials_updated_at" BEFORE UPDATE ON "public"."user_credentials" FOR EACH ROW EXECUTE FUNCTION "public"."user_credentials_set_updated_at"();


--
-- Name: workflows update_workflows_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "update_workflows_updated_at" BEFORE UPDATE ON "public"."workflows" FOR EACH ROW EXECUTE FUNCTION "public"."update_updated_at_column"();


--
-- Name: workflow_runs workflow_runs_validate_contract; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER "workflow_runs_validate_contract" BEFORE INSERT OR UPDATE OF "status", "scope_kind", "scope_cluster_id", "scope_snapshot", "source_workflow_revision", "idempotency_key", "request_fingerprint", "cancel_requested_at", "cancel_acknowledged_at" ON "public"."workflow_runs" FOR EACH ROW EXECUTE FUNCTION "public"."validate_workflow_run_contract"();


--
-- Name: history_segments backtest_history_archive_segments_run_id_generation_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."history_segments"
    ADD CONSTRAINT "backtest_history_archive_segments_run_id_generation_fkey" FOREIGN KEY ("run_id", "generation") REFERENCES "public"."backtest_history_archives"("run_id", "generation");


--
-- Name: backtests backtests_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."backtests"
    ADD CONSTRAINT "backtests_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE CASCADE;


--
-- Name: backtests backtests_workflow_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."backtests"
    ADD CONSTRAINT "backtests_workflow_run_id_fkey" FOREIGN KEY ("workflow_run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE SET NULL;


--
-- Name: history_segments history_segments_live_generation_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."history_segments"
    ADD CONSTRAINT "history_segments_live_generation_fkey" FOREIGN KEY ("live_generation") REFERENCES "public"."live_journal_generations"("id");


--
-- Name: live_strategies live_strategies_backtest_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_strategies"
    ADD CONSTRAINT "live_strategies_backtest_id_fkey" FOREIGN KEY ("backtest_id") REFERENCES "public"."backtests"("id") ON DELETE CASCADE;


--
-- Name: live_strategies live_strategies_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_strategies"
    ADD CONSTRAINT "live_strategies_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE CASCADE;


--
-- Name: live_strategies live_strategies_workflow_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."live_strategies"
    ADD CONSTRAINT "live_strategies_workflow_version_id_fkey" FOREIGN KEY ("workflow_version_id") REFERENCES "public"."workflow_versions"("id") DEFERRABLE INITIALLY DEFERRED;


--
-- Name: portfolio portfolio_live_strategy_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."portfolio"
    ADD CONSTRAINT "portfolio_live_strategy_id_fkey" FOREIGN KEY ("live_strategy_id") REFERENCES "public"."live_strategies"("id") ON DELETE CASCADE;


--
-- Name: trades trades_live_strategy_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."trades"
    ADD CONSTRAINT "trades_live_strategy_id_fkey" FOREIGN KEY ("live_strategy_id") REFERENCES "public"."live_strategies"("id") ON DELETE CASCADE;


--
-- Name: user_credentials user_credentials_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."user_credentials"
    ADD CONSTRAINT "user_credentials_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE CASCADE;


--
-- Name: workflow_runs workflow_runs_initiated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflow_runs"
    ADD CONSTRAINT "workflow_runs_initiated_by_fkey" FOREIGN KEY ("initiated_by") REFERENCES "public"."users"("user_id") ON DELETE SET NULL;


--
-- Name: workflow_runs workflow_runs_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflow_runs"
    ADD CONSTRAINT "workflow_runs_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE CASCADE;


--
-- Name: workflow_runs workflow_runs_workflow_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflow_runs"
    ADD CONSTRAINT "workflow_runs_workflow_version_id_fkey" FOREIGN KEY ("workflow_version_id") REFERENCES "public"."workflow_versions"("id") DEFERRABLE INITIALLY DEFERRED;


--
-- Name: workflow_versions workflow_versions_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflow_versions"
    ADD CONSTRAINT "workflow_versions_workflow_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE CASCADE;


--
-- Name: workflows workflows_active_workflow_version_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflows"
    ADD CONSTRAINT "workflows_active_workflow_version_id_fkey" FOREIGN KEY ("active_workflow_version_id") REFERENCES "public"."workflow_versions"("id") DEFERRABLE INITIALLY DEFERRED;


--
-- Name: workflows workflows_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflows"
    ADD CONSTRAINT "workflows_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE SET NULL;


--
-- Name: workflows workflows_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY "public"."workflows"
    ADD CONSTRAINT "workflows_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE CASCADE;


--
-- Name: user_credentials Service role full access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role full access" ON "public"."user_credentials" USING (("auth"."role"() = 'service_role'::"text")) WITH CHECK (true);


--
-- Name: coreza_chat_history Service role manages chat history; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Service role manages chat history" ON "public"."coreza_chat_history" USING (("auth"."role"() = 'service_role'::"text")) WITH CHECK (("auth"."role"() = 'service_role'::"text"));


--
-- Name: workflow_runs Users can create runs for their own workflows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create runs for their own workflows" ON "public"."workflow_runs" FOR INSERT WITH CHECK (("auth"."uid"() IN ( SELECT "w"."user_id"
   FROM "public"."workflows" "w"
  WHERE ("w"."id" = "workflow_runs"."workflow_id"))));


--
-- Name: user_credentials Users can create their own credentials; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create their own credentials" ON "public"."user_credentials" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));


--
-- Name: projects Users can create their own projects; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create their own projects" ON "public"."projects" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));


--
-- Name: workflows Users can create their own workflows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create their own workflows" ON "public"."workflows" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));


--
-- Name: backtests Users can delete own rows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete own rows" ON "public"."backtests" FOR DELETE USING (("auth"."uid"() = "user_id"));


--
-- Name: user_credentials Users can delete their own credentials; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete their own credentials" ON "public"."user_credentials" FOR DELETE USING (("auth"."uid"() = "user_id"));


--
-- Name: projects Users can delete their own projects; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete their own projects" ON "public"."projects" FOR DELETE USING (("auth"."uid"() = "user_id"));


--
-- Name: workflows Users can delete their own workflows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete their own workflows" ON "public"."workflows" FOR DELETE USING (("auth"."uid"() = "user_id"));


--
-- Name: workflow_versions Users can delete their workflow versions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete their workflow versions" ON "public"."workflow_versions" FOR DELETE TO "authenticated" USING (((EXISTS ( SELECT 1
   FROM "public"."workflows" "w"
  WHERE (("w"."id" = "workflow_versions"."workflow_id") AND ("w"."user_id" = "auth"."uid"())))) AND (NOT (EXISTS ( SELECT 1
   FROM "public"."workflow_runs" "r"
  WHERE ("r"."workflow_version_id" = "workflow_versions"."id")))) AND (NOT (EXISTS ( SELECT 1
   FROM "public"."live_strategies" "s"
  WHERE ("s"."workflow_version_id" = "workflow_versions"."id"))))));


--
-- Name: backtests Users can insert own rows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can insert own rows" ON "public"."backtests" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));


--
-- Name: users Users can insert their own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can insert their own profile" ON "public"."users" FOR INSERT WITH CHECK (("auth"."uid"() = "user_id"));


--
-- Name: workflow_versions Users can insert their workflow versions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can insert their workflow versions" ON "public"."workflow_versions" FOR INSERT TO "authenticated" WITH CHECK ((("source_workflow_revision" IS NULL) AND (EXISTS ( SELECT 1
   FROM "public"."workflows" "w"
  WHERE (("w"."id" = "workflow_versions"."workflow_id") AND ("w"."user_id" = "auth"."uid"()))))));


--
-- Name: live_fills Users can manage own live fills; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can manage own live fills" ON "public"."live_fills" USING (("auth"."uid"() = "user_id")) WITH CHECK (("auth"."uid"() = "user_id"));


--
-- Name: backtests Users can update own rows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update own rows" ON "public"."backtests" FOR UPDATE USING (("auth"."uid"() = "user_id"));


--
-- Name: workflow_runs Users can update runs of their own workflows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update runs of their own workflows" ON "public"."workflow_runs" FOR UPDATE USING (("auth"."uid"() IN ( SELECT "w"."user_id"
   FROM "public"."workflows" "w"
  WHERE ("w"."id" = "workflow_runs"."workflow_id"))));


--
-- Name: user_credentials Users can update their own credentials; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update their own credentials" ON "public"."user_credentials" FOR UPDATE USING (("auth"."uid"() = "user_id"));


--
-- Name: users Users can update their own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update their own profile" ON "public"."users" FOR UPDATE USING (("auth"."uid"() = "user_id"));


--
-- Name: projects Users can update their own projects; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update their own projects" ON "public"."projects" FOR UPDATE USING (("auth"."uid"() = "user_id"));


--
-- Name: workflows Users can update their own workflows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update their own workflows" ON "public"."workflows" FOR UPDATE USING (("auth"."uid"() = "user_id"));


--
-- Name: backtests Users can view own rows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view own rows" ON "public"."backtests" FOR SELECT USING (("auth"."uid"() = "user_id"));


--
-- Name: workflow_runs Users can view runs of their own workflows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view runs of their own workflows" ON "public"."workflow_runs" FOR SELECT USING (("auth"."uid"() IN ( SELECT "w"."user_id"
   FROM "public"."workflows" "w"
  WHERE ("w"."id" = "workflow_runs"."workflow_id"))));


--
-- Name: user_credentials Users can view their own credentials; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own credentials" ON "public"."user_credentials" FOR SELECT USING (("auth"."uid"() = "user_id"));


--
-- Name: users Users can view their own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own profile" ON "public"."users" FOR SELECT USING (("auth"."uid"() = "user_id"));


--
-- Name: projects Users can view their own projects; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own projects" ON "public"."projects" FOR SELECT USING (("auth"."uid"() = "user_id"));


--
-- Name: workflows Users can view their own workflows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own workflows" ON "public"."workflows" FOR SELECT USING (("auth"."uid"() = "user_id"));


--
-- Name: workflow_versions Users can view versions of their own workflows; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view versions of their own workflows" ON "public"."workflow_versions" FOR SELECT USING ((EXISTS ( SELECT 1
   FROM "public"."workflows"
  WHERE (("workflows"."id" = "workflow_versions"."workflow_id") AND ("workflows"."user_id" = "auth"."uid"())))));


--
-- Name: backtest_history_archives; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."backtest_history_archives" ENABLE ROW LEVEL SECURITY;

--
-- Name: backtests; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."backtests" ENABLE ROW LEVEL SECURITY;

--
-- Name: coreza_chat_history; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."coreza_chat_history" ENABLE ROW LEVEL SECURITY;

--
-- Name: history_segments; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."history_segments" ENABLE ROW LEVEL SECURITY;

--
-- Name: live_fills; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."live_fills" ENABLE ROW LEVEL SECURITY;

--
-- Name: live_journal_generations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."live_journal_generations" ENABLE ROW LEVEL SECURITY;

--
-- Name: live_strategies; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."live_strategies" ENABLE ROW LEVEL SECURITY;

--
-- Name: portfolio; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."portfolio" ENABLE ROW LEVEL SECURITY;

--
-- Name: projects; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."projects" ENABLE ROW LEVEL SECURITY;

--
-- Name: live_strategies reporting_owner; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "reporting_owner" ON "public"."live_strategies" FOR SELECT TO "authenticated" USING (("user_id" = ( SELECT "auth"."uid"() AS "uid")));


--
-- Name: portfolio reporting_portfolio_owner; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "reporting_portfolio_owner" ON "public"."portfolio" FOR SELECT TO "authenticated" USING (("live_strategy_id" IN ( SELECT "live_strategies"."id"
   FROM "public"."live_strategies"
  WHERE ("live_strategies"."user_id" = ( SELECT "auth"."uid"() AS "uid")))));


--
-- Name: trades reporting_trade_owner; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "reporting_trade_owner" ON "public"."trades" FOR SELECT TO "authenticated" USING (("live_strategy_id" IN ( SELECT "live_strategies"."id"
   FROM "public"."live_strategies"
  WHERE ("live_strategies"."user_id" = ( SELECT "auth"."uid"() AS "uid")))));


--
-- Name: trades; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."trades" ENABLE ROW LEVEL SECURITY;

--
-- Name: user_credentials; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."user_credentials" ENABLE ROW LEVEL SECURITY;

--
-- Name: users; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."users" ENABLE ROW LEVEL SECURITY;

--
-- Name: workflow_runs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."workflow_runs" ENABLE ROW LEVEL SECURITY;

--
-- Name: workflow_versions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."workflow_versions" ENABLE ROW LEVEL SECURITY;

--
-- Name: workflows; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE "public"."workflows" ENABLE ROW LEVEL SECURITY;

-- Explicit application privileges for the Supabase API roles.
REVOKE ALL ON FUNCTION public.admit_queued_live_run(uuid,uuid,uuid,uuid,bigint,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admit_queued_live_run(uuid,uuid,uuid,uuid,bigint,text) TO service_role;
REVOKE ALL ON FUNCTION public.backtest_history_retirement_issue() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.backtest_history_retirement_ready() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.backtest_history_retirement_ready() TO service_role;
REVOKE ALL ON FUNCTION public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.backtest_journal_archive_progress(uuid,uuid,uuid,boolean,boolean,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.backtest_journal_is_readable(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.backtest_journal_is_readable(uuid,uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.capture_workflow_version(uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.capture_workflow_version(uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_backtest_history_pack(uuid,uuid,uuid,jsonb,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.claim_live_journal(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_live_journal(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.claim_protected_reporting_activation(uuid,uuid,uuid,bigint,uuid,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_protected_reporting_activation(uuid,uuid,uuid,bigint,uuid,text,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.claim_queued_live_activation(uuid,uuid,uuid,bigint,boolean,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_queued_live_activation(uuid,uuid,uuid,bigint,boolean,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.claim_reference_live_activation(uuid,uuid,uuid,bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_reference_live_activation(uuid,uuid,uuid,bigint) TO service_role;
REVOKE ALL ON FUNCTION public.claim_reporting_activation(uuid,uuid,uuid,bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_reporting_activation(uuid,uuid,uuid,bigint) TO service_role;
REVOKE ALL ON FUNCTION public.claim_reporting_activation_internal(uuid,uuid,uuid,bigint,uuid,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.claim_reporting_stop(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_reporting_stop(uuid,uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.claim_stream_history_activation(uuid,uuid,uuid,bigint,boolean,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_stream_history_activation(uuid,uuid,uuid,bigint,boolean,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.clear_backtest_execution_history(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.clear_backtest_execution_history(uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.clear_backtest_execution_history_batch(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.clear_backtest_execution_history_batch(uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.clear_backtest_journal(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.clear_backtest_journal(uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.clear_legacy_live_execution_history_batch(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.clear_live_execution_history(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.clear_live_execution_history(uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.clear_live_execution_history_batch(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.clear_live_execution_history_batch(uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.cluster_hierarchy_write_ready() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cluster_hierarchy_write_ready() TO service_role;
REVOKE ALL ON FUNCTION public.complete_direct_backtest_report(uuid,uuid,timestamp with time zone) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_direct_backtest_report(uuid,uuid,timestamp with time zone) TO service_role;
REVOKE ALL ON FUNCTION public.complete_reporting_activation(uuid,uuid,uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_reporting_activation(uuid,uuid,uuid,text) TO service_role;
REVOKE ALL ON FUNCTION public.confirm_backtest_journal_cleanup(uuid,uuid,integer,timestamp with time zone,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.confirm_backtest_journal_cleanup(uuid,uuid,integer,timestamp with time zone,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.create_workflow_reference_run(uuid,uuid,bigint,uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_workflow_reference_run(uuid,uuid,bigint,uuid,text) TO service_role;
REVOKE ALL ON FUNCTION public.discard_backtest_journal(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.discard_backtest_journal(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.discard_deleted_backtest_journal() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.discard_deleted_backtest_journal() TO service_role;
REVOKE ALL ON FUNCTION public.expire_backtest_history_archives() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.expire_backtest_history_archives() TO service_role;
REVOKE ALL ON FUNCTION public.finish_direct_backtest(uuid,uuid,uuid,uuid,text,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finish_direct_backtest(uuid,uuid,uuid,uuid,text,text,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.finish_direct_backtest_journal(uuid,uuid,uuid,uuid,text,text,jsonb,uuid,jsonb,integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finish_direct_backtest_journal(uuid,uuid,uuid,uuid,text,text,jsonb,uuid,jsonb,integer) TO service_role;
REVOKE ALL ON FUNCTION public.finish_stream_history_stop(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finish_stream_history_stop(uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.guard_backtest_history_insert() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_backtest_history_insert() TO service_role;
REVOKE ALL ON FUNCTION public.guard_backtest_workflow_run() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_backtest_workflow_run() TO service_role;
REVOKE ALL ON FUNCTION public.guard_direct_backtest_owner() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_direct_backtest_owner() TO service_role;
REVOKE ALL ON FUNCTION public.guard_direct_backtest_verifier() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_direct_backtest_verifier() TO service_role;
REVOKE ALL ON FUNCTION public.guard_journal_activation() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_journal_activation() TO service_role;
REVOKE ALL ON FUNCTION public.guard_journal_run() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_journal_run() TO service_role;
REVOKE ALL ON FUNCTION public.guard_leased_backtest_report() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_leased_backtest_report() TO service_role;
REVOKE ALL ON FUNCTION public.guard_live_graph_activation() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_live_graph_run() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_live_graph_version() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_live_graph_workflow() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_nested_workflow_writer() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_nested_workflow_writer() TO service_role;
REVOKE ALL ON FUNCTION public.guard_protected_live_activation() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_protected_live_run() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_protected_live_terminal() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_protected_live_version() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_protected_live_workflow_owner() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_queued_live_pin() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_terminal_backtest_history() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.guard_terminal_backtest_history() TO service_role;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.handle_new_user() TO service_role;
REVOKE ALL ON FUNCTION public.has_retained_live_stream_graph(public.live_strategies) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_retained_live_stream_graph(public.live_strategies) TO authenticated;
GRANT EXECUTE ON FUNCTION public.has_retained_live_stream_graph(public.live_strategies) TO service_role;
REVOKE ALL ON FUNCTION public.is_live_graph_reference(public.workflow_runs) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_live_graph_reference(public.workflow_runs) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_live_graph_reference(public.workflow_runs) TO service_role;
REVOKE ALL ON FUNCTION public.list_backtest_archive_parent_v2(uuid,uuid,uuid,text,boolean,timestamp with time zone,timestamp with time zone,timestamp with time zone,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.list_backtest_archive_parent_v2(uuid,uuid,uuid,text,boolean,timestamp with time zone,timestamp with time zone,timestamp with time zone,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.live_graph_references_ready() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.live_graph_references_ready() TO service_role;
REVOKE ALL ON FUNCTION public.live_journal_change(text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.live_journal_change(text,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.live_journal_read(text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.live_journal_read(text,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.live_journal_ready() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.live_journal_ready() TO service_role;
REVOKE ALL ON FUNCTION public.locate_backtest_history_pack(uuid,uuid,uuid,integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.locate_backtest_history_pack(uuid,uuid,uuid,integer) TO service_role;
REVOKE ALL ON FUNCTION public.lock_backtest_history_parent(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.lock_backtest_history_parent(uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.mark_reporting_changes() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mark_reporting_changes() TO service_role;
REVOKE ALL ON FUNCTION public.mirror_backtest_reporting() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mirror_backtest_reporting() TO service_role;
REVOKE ALL ON FUNCTION public.open_direct_backtest(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.open_direct_backtest(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.open_direct_backtest_archive_v2(uuid,uuid,uuid,uuid,bigint,text,jsonb,jsonb,jsonb,boolean,uuid,uuid,boolean,integer) TO service_role;
REVOKE ALL ON FUNCTION public.page_backtest_history_packs(uuid,uuid,uuid,boolean,boolean,timestamp with time zone,timestamp with time zone,timestamp with time zone,timestamp with time zone,integer,integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.page_backtest_history_packs(uuid,uuid,uuid,boolean,boolean,timestamp with time zone,timestamp with time zone,timestamp with time zone,timestamp with time zone,integer,integer) TO service_role;
REVOKE ALL ON FUNCTION public.protected_live_history_ready() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.protected_live_history_ready() TO service_role;
REVOKE ALL ON FUNCTION public.protected_live_retirement_ready() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.protected_live_retirement_ready() TO service_role;
REVOKE ALL ON FUNCTION public.prune_unlinked_execution_history(timestamp with time zone,integer,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.prune_unlinked_execution_history(timestamp with time zone,integer,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.publish_backtest_history_pack(uuid,uuid,uuid,integer,uuid,timestamp with time zone,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.publish_backtest_history_pack(uuid,uuid,uuid,integer,uuid,timestamp with time zone,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.publish_protected_live_history(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.publish_protected_live_history_projection(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean,boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.publish_protected_live_history_reference(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.publish_protected_live_history_reference(uuid,uuid,uuid,uuid,text,uuid,text,text,text,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.publish_reference_live_runs(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.publish_reference_live_runs(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.queued_live_graph_references_ready() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.queued_live_graph_references_ready() TO service_role;
REVOKE ALL ON FUNCTION public.reconcile_backtest_journal(uuid,uuid,uuid,integer,integer,boolean,integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_backtest_journal(uuid,uuid,uuid,integer,integer,boolean,integer) TO service_role;
REVOKE ALL ON FUNCTION public.record_reporting_baseline(uuid,uuid,uuid,numeric,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_reporting_baseline(uuid,uuid,uuid,numeric,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.recover_abandoned_direct_history() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.recover_abandoned_direct_history() TO service_role;
REVOKE ALL ON FUNCTION public.recover_direct_backtests() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.recover_direct_backtests() TO service_role;
REVOKE ALL ON FUNCTION public.release_reporting_stop(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.release_reporting_stop(uuid,uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.renew_direct_backtest(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.renew_direct_backtest(uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.reporting_trade_aggregate(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reporting_trade_aggregate(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.require_direct_backtest_owner(uuid,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.require_direct_backtest_owner(uuid,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.retire_protected_live_activation(uuid,uuid,uuid,bigint,uuid,text,text,text,boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.retire_protected_live_activation(uuid,uuid,uuid,bigint,uuid,text,text,text,boolean) TO service_role;
REVOKE ALL ON FUNCTION public.save_workflow_document(uuid,uuid,bigint,text,jsonb,jsonb,jsonb,uuid,integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_workflow_document(uuid,uuid,bigint,text,jsonb,jsonb,jsonb,uuid,integer) TO service_role;
REVOKE ALL ON FUNCTION public.start_backtest_history_run(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.start_backtest_history_run(uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.start_queued_live_run(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.start_queued_live_run(uuid,uuid,uuid,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION public.stream_history_lifecycle_ready() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.stream_history_lifecycle_ready() TO service_role;
REVOKE ALL ON FUNCTION public.transition_unlinked_queued_activation(uuid,uuid,uuid,text,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.transition_unlinked_queued_activation(uuid,uuid,uuid,text,text) TO service_role;
REVOKE ALL ON FUNCTION public.update_updated_at_column() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_updated_at_column() TO service_role;
REVOKE ALL ON FUNCTION public.user_credentials_set_updated_at() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.user_credentials_set_updated_at() TO service_role;
REVOKE ALL ON FUNCTION public.validate_reporting_scope() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.validate_reporting_scope() TO service_role;
REVOKE ALL ON FUNCTION public.validate_workflow_run_contract() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.validate_workflow_run_contract() TO service_role;
REVOKE ALL ON FUNCTION public.write_backtest_history_batch(uuid,uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.write_backtest_history_batch(uuid,uuid,uuid,jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.write_leased_backtest_history_batch(uuid,uuid,uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.write_leased_backtest_history_batch(uuid,uuid,uuid,uuid,jsonb) TO service_role;
REVOKE ALL ON SEQUENCE public.coreza_chat_history_id_seq FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON SEQUENCE public.coreza_chat_history_id_seq TO authenticated;
GRANT SELECT ON SEQUENCE public.coreza_chat_history_id_seq TO service_role;
GRANT UPDATE ON SEQUENCE public.coreza_chat_history_id_seq TO service_role;
GRANT USAGE ON SEQUENCE public.coreza_chat_history_id_seq TO authenticated;
GRANT USAGE ON SEQUENCE public.coreza_chat_history_id_seq TO service_role;
REVOKE ALL ON TABLE public.backtest_history_archives FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.backtest_history_archives TO service_role;
REVOKE ALL ON TABLE public.backtests FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.backtests TO authenticated;
GRANT DELETE ON TABLE public.backtests TO service_role;
GRANT INSERT ON TABLE public.backtests TO authenticated;
GRANT INSERT ON TABLE public.backtests TO service_role;
GRANT MAINTAIN ON TABLE public.backtests TO service_role;
GRANT REFERENCES ON TABLE public.backtests TO service_role;
GRANT SELECT ON TABLE public.backtests TO authenticated;
GRANT SELECT ON TABLE public.backtests TO service_role;
GRANT TRIGGER ON TABLE public.backtests TO service_role;
GRANT TRUNCATE ON TABLE public.backtests TO service_role;
GRANT UPDATE ON TABLE public.backtests TO authenticated;
GRANT UPDATE ON TABLE public.backtests TO service_role;
REVOKE ALL ON TABLE public.coreza_chat_history FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.coreza_chat_history TO authenticated;
GRANT DELETE ON TABLE public.coreza_chat_history TO service_role;
GRANT INSERT ON TABLE public.coreza_chat_history TO authenticated;
GRANT INSERT ON TABLE public.coreza_chat_history TO service_role;
GRANT MAINTAIN ON TABLE public.coreza_chat_history TO service_role;
GRANT REFERENCES ON TABLE public.coreza_chat_history TO service_role;
GRANT SELECT ON TABLE public.coreza_chat_history TO authenticated;
GRANT SELECT ON TABLE public.coreza_chat_history TO service_role;
GRANT TRIGGER ON TABLE public.coreza_chat_history TO service_role;
GRANT TRUNCATE ON TABLE public.coreza_chat_history TO service_role;
GRANT UPDATE ON TABLE public.coreza_chat_history TO authenticated;
GRANT UPDATE ON TABLE public.coreza_chat_history TO service_role;
REVOKE ALL ON TABLE public.history_backtest_segments FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.history_backtest_segments TO service_role;
REVOKE ALL ON TABLE public.history_live_segments FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.history_segments FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.live_fills FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.live_fills TO service_role;
GRANT INSERT ON TABLE public.live_fills TO service_role;
GRANT MAINTAIN ON TABLE public.live_fills TO service_role;
GRANT REFERENCES ON TABLE public.live_fills TO service_role;
GRANT SELECT ON TABLE public.live_fills TO authenticated;
GRANT SELECT ON TABLE public.live_fills TO service_role;
GRANT TRIGGER ON TABLE public.live_fills TO service_role;
GRANT TRUNCATE ON TABLE public.live_fills TO service_role;
GRANT UPDATE ON TABLE public.live_fills TO service_role;
REVOKE ALL ON TABLE public.live_journal_generations FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.live_strategies FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.live_strategies TO service_role;
GRANT INSERT ON TABLE public.live_strategies TO service_role;
GRANT MAINTAIN ON TABLE public.live_strategies TO service_role;
GRANT REFERENCES ON TABLE public.live_strategies TO service_role;
GRANT SELECT ON TABLE public.live_strategies TO authenticated;
GRANT SELECT ON TABLE public.live_strategies TO service_role;
GRANT TRIGGER ON TABLE public.live_strategies TO service_role;
GRANT UPDATE ON TABLE public.live_strategies TO service_role;
REVOKE ALL ON TABLE public.portfolio FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.portfolio TO service_role;
GRANT INSERT ON TABLE public.portfolio TO service_role;
GRANT MAINTAIN ON TABLE public.portfolio TO service_role;
GRANT REFERENCES ON TABLE public.portfolio TO service_role;
GRANT SELECT ON TABLE public.portfolio TO authenticated;
GRANT SELECT ON TABLE public.portfolio TO service_role;
GRANT TRIGGER ON TABLE public.portfolio TO service_role;
GRANT TRUNCATE ON TABLE public.portfolio TO service_role;
GRANT UPDATE ON TABLE public.portfolio TO service_role;
REVOKE ALL ON TABLE public.projects FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.projects TO authenticated;
GRANT DELETE ON TABLE public.projects TO service_role;
GRANT INSERT ON TABLE public.projects TO authenticated;
GRANT INSERT ON TABLE public.projects TO service_role;
GRANT MAINTAIN ON TABLE public.projects TO service_role;
GRANT REFERENCES ON TABLE public.projects TO service_role;
GRANT SELECT ON TABLE public.projects TO authenticated;
GRANT SELECT ON TABLE public.projects TO service_role;
GRANT TRIGGER ON TABLE public.projects TO service_role;
GRANT TRUNCATE ON TABLE public.projects TO service_role;
GRANT UPDATE ON TABLE public.projects TO authenticated;
GRANT UPDATE ON TABLE public.projects TO service_role;
REVOKE ALL ON TABLE public.trades FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.trades TO service_role;
GRANT INSERT ON TABLE public.trades TO service_role;
GRANT MAINTAIN ON TABLE public.trades TO service_role;
GRANT REFERENCES ON TABLE public.trades TO service_role;
GRANT SELECT ON TABLE public.trades TO authenticated;
GRANT SELECT ON TABLE public.trades TO service_role;
GRANT TRIGGER ON TABLE public.trades TO service_role;
GRANT TRUNCATE ON TABLE public.trades TO service_role;
GRANT UPDATE ON TABLE public.trades TO service_role;
REVOKE ALL ON TABLE public.user_credentials FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.user_credentials TO service_role;
GRANT INSERT ON TABLE public.user_credentials TO service_role;
GRANT MAINTAIN ON TABLE public.user_credentials TO service_role;
GRANT REFERENCES ON TABLE public.user_credentials TO service_role;
GRANT SELECT ON TABLE public.user_credentials TO authenticated;
GRANT SELECT ON TABLE public.user_credentials TO service_role;
GRANT TRIGGER ON TABLE public.user_credentials TO service_role;
GRANT TRUNCATE ON TABLE public.user_credentials TO service_role;
GRANT UPDATE ON TABLE public.user_credentials TO service_role;
REVOKE ALL ON TABLE public.users FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.users TO authenticated;
GRANT DELETE ON TABLE public.users TO service_role;
GRANT INSERT ON TABLE public.users TO authenticated;
GRANT INSERT ON TABLE public.users TO service_role;
GRANT MAINTAIN ON TABLE public.users TO service_role;
GRANT REFERENCES ON TABLE public.users TO service_role;
GRANT SELECT ON TABLE public.users TO authenticated;
GRANT SELECT ON TABLE public.users TO service_role;
GRANT TRIGGER ON TABLE public.users TO service_role;
GRANT TRUNCATE ON TABLE public.users TO service_role;
GRANT UPDATE ON TABLE public.users TO authenticated;
GRANT UPDATE ON TABLE public.users TO service_role;
REVOKE ALL ON TABLE public.workflow_runs FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.workflow_runs TO service_role;
GRANT INSERT ON TABLE public.workflow_runs TO service_role;
GRANT MAINTAIN ON TABLE public.workflow_runs TO service_role;
GRANT REFERENCES ON TABLE public.workflow_runs TO service_role;
GRANT SELECT ON TABLE public.workflow_runs TO service_role;
GRANT TRIGGER ON TABLE public.workflow_runs TO service_role;
GRANT UPDATE ON TABLE public.workflow_runs TO service_role;
GRANT SELECT (cancel_acknowledged_at) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (cancel_requested_at) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (completed_at) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (edge_count) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (edges) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (error_message) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (execution_id) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (id) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (idempotency_key) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (initiated_by) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (node_clusters) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (node_count) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (nodes) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (protected_live_publication) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (request_fingerprint) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (result) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (schedule_key) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (scope_cluster_id) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (scope_kind) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (scope_snapshot) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (source_workflow_revision) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (started_at) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (status) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (variable_revision) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (workflow_id) ON TABLE public.workflow_runs TO authenticated;
GRANT SELECT (workflow_version_id) ON TABLE public.workflow_runs TO authenticated;
REVOKE ALL ON TABLE public.workflow_versions FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.workflow_versions TO authenticated;
GRANT DELETE ON TABLE public.workflow_versions TO service_role;
GRANT INSERT ON TABLE public.workflow_versions TO authenticated;
GRANT INSERT ON TABLE public.workflow_versions TO service_role;
GRANT MAINTAIN ON TABLE public.workflow_versions TO service_role;
GRANT REFERENCES ON TABLE public.workflow_versions TO service_role;
GRANT SELECT ON TABLE public.workflow_versions TO authenticated;
GRANT SELECT ON TABLE public.workflow_versions TO service_role;
GRANT TRIGGER ON TABLE public.workflow_versions TO service_role;
GRANT UPDATE ON TABLE public.workflow_versions TO service_role;
REVOKE ALL ON TABLE public.workflows FROM PUBLIC, anon, authenticated, service_role;
GRANT DELETE ON TABLE public.workflows TO authenticated;
GRANT DELETE ON TABLE public.workflows TO service_role;
GRANT INSERT ON TABLE public.workflows TO service_role;
GRANT MAINTAIN ON TABLE public.workflows TO service_role;
GRANT REFERENCES ON TABLE public.workflows TO service_role;
GRANT SELECT ON TABLE public.workflows TO authenticated;
GRANT SELECT ON TABLE public.workflows TO service_role;
GRANT TRIGGER ON TABLE public.workflows TO service_role;
GRANT TRUNCATE ON TABLE public.workflows TO service_role;
GRANT UPDATE ON TABLE public.workflows TO service_role;

-- Coreza objects in Supabase-managed schemas.
CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users
FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('backtest-history', 'backtest-history', false, 16777216, NULL),
  ('live-history', 'live-history', false, 16777216, ARRAY['application/octet-stream']);

CREATE POLICY backtest_history_service_only ON storage.objects AS RESTRICTIVE
FOR ALL TO anon, authenticated
USING (bucket_id <> 'backtest-history') WITH CHECK (bucket_id <> 'backtest-history');

CREATE POLICY live_history_backend_only ON storage.objects AS RESTRICTIVE
FOR ALL TO anon, authenticated
USING (bucket_id <> 'live-history') WITH CHECK (bucket_id <> 'live-history');

ALTER PUBLICATION supabase_realtime ADD TABLE
  public.live_strategies, public.portfolio, public.trades, public.workflows;

SET LOCAL search_path TO DEFAULT;
SET LOCAL check_function_bodies TO DEFAULT;
NOTIFY pgrst, 'reload schema';

-- coreza:upgrade 20261231125501
-- Credential version checks compare the saved row ID and exact updated_at.
-- Advance from the stored version even if the clock repeats or moves backward.
CREATE OR REPLACE FUNCTION public.user_credentials_set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := pg_catalog.clock_timestamp();
  IF TG_OP = 'UPDATE' THEN
    IF pg_catalog.isfinite(OLD.updated_at) THEN
      NEW.updated_at := greatest(NEW.updated_at, OLD.updated_at + interval '1 microsecond');
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER update_user_credentials_updated_at
BEFORE INSERT OR UPDATE ON public.user_credentials
FOR EACH ROW EXECUTE FUNCTION public.user_credentials_set_updated_at();

COMMIT;
