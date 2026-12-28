-- Use a disposable database with the full installer manifest.
BEGIN;
SET LOCAL plpgsql.check_asserts=on;

DO $$
DECLARE
  uid uuid := gen_random_uuid();
  wid uuid := gen_random_uuid();
  rid uuid := gen_random_uuid();
  started timestamptz := '2026-12-23T12:00:00.000123Z';
  parent jsonb;
  fn regprocedure := 'public.list_backtest_archive_parent_v2(uuid,uuid,uuid,text,boolean,timestamptz,timestamptz,timestamptz,uuid)'::regprocedure;
BEGIN
  ASSERT has_function_privilege('service_role', fn, 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', fn, 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', fn, 'EXECUTE');

  INSERT INTO public.users(user_id,first_name,last_name) VALUES (uid,'Backtest','Fixture');
  INSERT INTO public.workflows(id,user_id,name,nodes,edges) VALUES (wid,uid,'Parent fixture','[]','[]');
  INSERT INTO public.workflow_runs(id,workflow_id,initiated_by,status,started_at,completed_at,result)
    VALUES (rid,wid,uid,'success',started,started,'{"fixture":true}');
  INSERT INTO public.backtest_history_archives(run_id,workflow_id,user_id,generation,spool_id,format_version)
    VALUES (rid,wid,uid,gen_random_uuid(),gen_random_uuid(),2);

  parent := public.list_backtest_archive_parent_v2(rid,wid,uid,'all');
  ASSERT parent = jsonb_build_array(jsonb_build_object(
    'id',rid,'workflow_id',wid,'initiated_by',uid,'status','success','execution_id',NULL,
    'started_at',started,'completed_at',started,'error_message',NULL,'node_count',NULL,'edge_count',NULL,
    'parent_run_id',NULL,'bar_symbol',NULL,'bar_time',NULL,'bar_index',NULL,
    'execution_mode','backtest','bar_history',true)), 'parent projection';
  ASSERT jsonb_array_length(parent) = 1 AND NOT (parent->0 ? 'result'), 'summary only';
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,gen_random_uuid()) IS NULL, 'owner scope';
  ASSERT public.list_backtest_archive_parent_v2(rid,gen_random_uuid(),uid) IS NULL, 'workflow scope';
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,uid,'failed') = '[]'::jsonb, 'status filter';
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,uid,NULL,false,started) = parent, 'inclusive date';
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,uid,NULL,false,NULL,started) = '[]'::jsonb, 'exclusive date';
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,uid,NULL,false,NULL,NULL,started,rid) = '[]'::jsonb, 'exact cursor';
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,uid,NULL,true,NULL,NULL,
    started,'00000000-0000-0000-0000-000000000000') = parent, 'ascending tie';
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,uid,NULL,false,NULL,NULL,
    started,'ffffffff-ffff-ffff-ffff-ffffffffffff') = parent, 'descending tie';

  UPDATE public.backtest_history_archives SET format_version=1,discarded_at=now(),local_removed=true WHERE run_id=rid;
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,uid) IS NULL, 'V1 excluded';
  UPDATE public.backtest_history_archives SET format_version=2,discarded_at=NULL,expires_at=now() WHERE run_id=rid;
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,uid) = '[]'::jsonb, 'expired parent hidden';
  UPDATE public.backtest_history_archives SET expires_at=NULL, discarded_at=now() WHERE run_id=rid;
  ASSERT public.list_backtest_archive_parent_v2(rid,wid,uid) = '[]'::jsonb, 'discarded parent hidden';
END $$;

ROLLBACK;
