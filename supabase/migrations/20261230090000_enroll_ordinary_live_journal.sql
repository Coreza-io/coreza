BEGIN;

CREATE OR REPLACE FUNCTION public.claim_live_journal(p_registration jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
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

-- Storage journals have their own catalog and no dependency on PostgreSQL packs.
CREATE OR REPLACE FUNCTION public.live_journal_ready() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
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

NOTIFY pgrst,'reload schema';
COMMIT;
