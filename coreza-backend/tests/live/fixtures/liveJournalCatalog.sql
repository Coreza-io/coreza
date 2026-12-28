-- Run only against a disposable PostgreSQL/Supabase database with the exact installer manifest applied.
BEGIN;
SET LOCAL plpgsql.check_asserts=on;

DO $$
DECLARE
  uid uuid := gen_random_uuid(); other_owner uuid := gen_random_uuid();
  wid uuid := gen_random_uuid(); aid uuid := gen_random_uuid();
  gen uuid := gen_random_uuid(); spool uuid := gen_random_uuid(); fence uuid := gen_random_uuid();
  graph uuid; token uuid := gen_random_uuid(); run_id uuid := gen_random_uuid();
  source_digest text := repeat('a',64); binding text := repeat('b',64);
  member jsonb; registration jsonb; authority jsonb; segment jsonb; receipt jsonb; cleanup jsonb;
  descriptor jsonb := jsonb_build_object('format','live-pack/v1','scope',binding,'hash',repeat('c',64),
    'count',1,'first','1','last','1','bytes',1000,'startedMin','2026-12-20T00:00:00.000Z',
    'startedMax','2026-12-20T00:00:00.000Z','totals',jsonb_build_object('success',1,'failed',0,'cancelled',0));
BEGIN
  ASSERT public.live_history_packs_ready() AND public.live_journal_ready(), 'installer readiness';
  ASSERT NOT has_table_privilege('authenticated','public.live_journal_generations','SELECT'), 'catalog privacy';
  ASSERT NOT has_function_privilege('authenticated','public.live_journal_read(text,jsonb)','EXECUTE'), 'RPC privacy';
  ASSERT NOT has_function_privilege('service_role','public.clear_legacy_live_execution_history_batch(uuid,uuid,uuid)','EXECUTE'),
    'legacy clear must route through owner and journal checks';

  INSERT INTO public.users(user_id,first_name,last_name) VALUES (uid,'Journal','Fixture');
  INSERT INTO public.workflows(id,user_id,name,nodes,edges,is_active)
    VALUES (wid,uid,'Journal fixture','[{"node_type":"trigger","executionMode":"streaming"}]','[]',false);
  SELECT public.capture_workflow_version(uid,wid,0,w.name,w.nodes,w.edges,w.node_clusters)
    INTO graph FROM public.workflows w WHERE id=wid;
  ASSERT public.claim_protected_reporting_activation(uid,wid,aid,0,graph,source_digest,false)='claimed', 'protected claim';

  member := jsonb_build_object('owner',uid,'workflow',wid,'activation',aid);
  registration := jsonb_build_object('generation',gen,'spool',spool,'fence',fence,'protectedSource',source_digest,
    'source',jsonb_build_object('provenance',jsonb_build_object('consumerGroup','fixture',
      'activation',jsonb_build_object('tenantId',uid,'workflowId',wid,'reportingActivationId',aid,'workflowVersionId',graph,'graphRevision','0'))));
  ASSERT public.claim_live_journal(registration)=registration->'source', 'journal claim';
  ASSERT public.claim_live_journal(registration)=registration->'source', 'journal claim retry';

  authority := jsonb_build_object('generation',gen,'spool',spool,'fence',fence,'epoch',0,'binding',binding);
  ASSERT public.live_journal_change('bind',authority)='true'::jsonb, 'bind';
  ASSERT public.live_journal_change('bind',authority)='true'::jsonb, 'bind retry';
  ASSERT public.live_journal_read('resolve',member)->>'protectedSource'=source_digest, 'exact source binding';
  ASSERT public.live_journal_read('resolve',member||jsonb_build_object('owner',other_owner)) IS NULL, 'cross-tenant activation';
  segment := authority||jsonb_build_object('claim',token,'directory',descriptor,'runs',jsonb_build_array(run_id),'latestRun',run_id);

  BEGIN
    PERFORM public.live_journal_change('reserve',segment||jsonb_build_object('fence',gen_random_uuid()));
    RAISE EXCEPTION 'stale fence accepted';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
  receipt := public.live_journal_change('reserve',segment);
  ASSERT receipt->>'published'='false', 'initial reservation';
  ASSERT public.live_journal_change('reserve',segment)=receipt, 'duplicate reservation';
  ASSERT (SELECT reserved=1000 AND stored=0 FROM public.live_journal_usage WHERE owner_id=uid), 'single reservation charge';
  BEGIN
    PERFORM public.live_journal_change('reserve',segment||jsonb_build_object('claim',gen_random_uuid()));
    RAISE EXCEPTION 'unexpected reserve success' USING ERRCODE='P0009';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
  ASSERT public.live_journal_change('publish',segment)->>'published'='true', 'publish';
  ASSERT public.live_journal_change('publish',segment)->>'published'='true', 'publish retry';
  ASSERT (SELECT reserved=0 AND stored=1000 FROM public.live_journal_usage WHERE owner_id=uid), 'single publication charge';
  ASSERT jsonb_array_length(public.live_journal_read('packs',member||jsonb_build_object('run',run_id)))=1, 'UUID pack lookup';
  ASSERT public.live_journal_read('packs',member||jsonb_build_object('owner',other_owner))='[]'::jsonb, 'cross-tenant packs';

  BEGIN
    PERFORM public.clear_live_execution_history_batch(uid,wid,aid);
    RAISE EXCEPTION 'active journal cleared';
  EXCEPTION WHEN serialization_failure THEN NULL;
  END;
  ASSERT public.live_journal_change('close',authority||'{"cutoff":"1"}')='true'::jsonb, 'freeze publication';
  ASSERT public.live_journal_change('confirm',authority||'{"cutoff":"1"}'||jsonb_build_object('key',receipt->>'key'))='true'::jsonb,
    'confirm local receipt';
  ASSERT public.live_journal_change('settle',authority||'{"cutoff":"1"}')='true'::jsonb, 'settle';
  ASSERT public.retire_protected_live_activation(uid,wid,aid,0,graph,source_digest,repeat('d',64),'cancelled',false)='retired',
    'protected retirement';
  BEGIN
    PERFORM public.clear_live_execution_history_batch(other_owner,wid,aid);
    RAISE EXCEPTION 'cross-tenant clear succeeded';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
  ASSERT public.clear_live_execution_history_batch(uid,wid,aid)->>'deleted'='1', 'journal tombstone';
  ASSERT public.clear_live_execution_history_batch(uid,wid,aid)->>'deleted'='0', 'clear retry';
  ASSERT public.live_journal_read('resolve',member)->>'epoch'='1', 'clear epoch';
  ASSERT public.live_journal_read('packs',member)='[]'::jsonb, 'cleared packs hidden';
  ASSERT (SELECT protected_live_terminal=repeat('d',64) AND history_cleared_at IS NULL FROM public.live_strategies WHERE id=aid),
    'protected ledger anchor retained';

  UPDATE public.live_journal_segments SET remove_after=now() WHERE generation=gen;
  cleanup := public.live_journal_change('claimCleanup',jsonb_build_object('claim',gen_random_uuid()));
  ASSERT cleanup->>'key'=receipt->>'key', 'cleanup key';
  ASSERT public.live_journal_change('claimCleanup',jsonb_build_object('claim',gen_random_uuid())) IS NULL, 'exclusive cleanup lease';
  BEGIN
    PERFORM public.live_journal_change('removed',cleanup||jsonb_build_object('claim',gen_random_uuid()));
    RAISE EXCEPTION 'wrong cleanup token accepted' USING ERRCODE='P0009';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
  ASSERT (SELECT reserved=0 AND stored=1000 FROM public.live_journal_usage WHERE owner_id=uid), 'stale cleanup retained charge';
  ASSERT public.live_journal_change('removed',cleanup)='true'::jsonb, 'first verified removal';
  UPDATE public.live_journal_segments SET remove_after=now() WHERE generation=gen;
  cleanup := public.live_journal_change('claimCleanup',jsonb_build_object('claim',gen_random_uuid()));
  ASSERT public.live_journal_change('removed',cleanup)='true'::jsonb, 'late-upload check';
  ASSERT (SELECT reserved=0 AND stored=0 FROM public.live_journal_usage WHERE owner_id=uid), 'cleanup released charge once';
  ASSERT public.live_journal_change('claimCleanup',jsonb_build_object('claim',gen_random_uuid())) IS NULL, 'no cleanup remains';
END $$;

-- The restrictive rule applies even to databases with a broad object policy.
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    INSERT INTO storage.objects(bucket_id,name) VALUES ('live-history','fixture');
    RAISE EXCEPTION 'browser can write journal Storage';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
ROLLBACK;
