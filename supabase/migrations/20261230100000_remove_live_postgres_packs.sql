BEGIN;

DO $remove_live_postgres_packs$
BEGIN
  SET LOCAL lock_timeout = '3s';
  LOCK TABLE public.workflows, public.live_strategies, public.workflow_runs IN ACCESS EXCLUSIVE MODE;

  IF EXISTS (SELECT FROM public.workflows WHERE is_active OR active_workflow_version_id IS NOT NULL)
     OR EXISTS (SELECT FROM public.workflow_runs WHERE status IN ('pending','queued','running','cancelling'))
  THEN RAISE EXCEPTION 'Stop workflows and drain unfinished runs before live pack retirement'; END IF;

  IF public.live_journal_ready() IS NOT TRUE
     OR pg_get_functiondef('public.live_journal_ready()'::regprocedure) LIKE '%live_history_packs_ready%'
  THEN RAISE EXCEPTION 'Install the independent live journal catalog before retirement'; END IF;

  -- Delete only old pack-backed run history. The membership FK cascades, but
  -- the per-row pack cleanup trigger is unnecessary when retiring all packs.
  IF to_regclass('public.live_history_members') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS release_live_history_pack ON public.live_history_members;
    DELETE FROM public.workflow_runs r USING public.live_history_members m WHERE r.id = m.run_id;
  END IF;

  -- Remove any old locator whose membership is already missing.
  DELETE FROM public.workflow_runs
    WHERE scope_snapshot ? 'streamHistoryActivationId'
      AND jsonb_typeof(result::jsonb) = 'object'
      AND result::jsonb ?& ARRAY['corezaLivePackV1','entry','length']
      AND result::jsonb - ARRAY['corezaLivePackV1','entry','length'] = '{}'::jsonb
      AND result->>'corezaLivePackV1' ~ '^[a-f0-9]{64}$';

  DROP FUNCTION IF EXISTS public.publish_live_history_pack(jsonb,jsonb,text) RESTRICT;
  DROP FUNCTION IF EXISTS public.read_live_history_pack(uuid,uuid,uuid,uuid,uuid) RESTRICT;
  DROP FUNCTION IF EXISTS public.live_history_packs_ready() RESTRICT;
  DROP TABLE IF EXISTS public.live_history_members RESTRICT;
  DROP FUNCTION IF EXISTS public.release_live_history_pack() RESTRICT;
  DROP TABLE IF EXISTS public.live_history_packs RESTRICT;
  NOTIFY pgrst,'reload schema';
END
$remove_live_postgres_packs$;

COMMIT;
