BEGIN;

-- Apply separately after the journal release and the explicit operator drain
-- documented in docs/SETUP.md. Coreza Setup does not stage this migration.
DO $retire_live_postgres_packs$
BEGIN
  SET LOCAL lock_timeout = '3s';
  LOCK TABLE public.workflows, public.workflow_runs, public.live_strategies,
    public.live_history_members, public.live_history_packs IN ACCESS EXCLUSIVE MODE;

  IF EXISTS (SELECT FROM public.workflows WHERE is_active OR active_workflow_version_id IS NOT NULL)
     OR EXISTS (SELECT FROM public.workflow_runs WHERE status IN ('pending','queued','running','cancelling'))
  THEN RAISE EXCEPTION 'Stop live producers, executors and archive workers before retirement'; END IF;

  IF public.live_journal_ready() IS NOT TRUE
     OR pg_get_functiondef('public.live_journal_ready()'::regprocedure) LIKE '%live_history_packs_ready%'
  THEN RAISE EXCEPTION 'Install the independent live journal catalog before retirement'; END IF;

  IF EXISTS (SELECT FROM public.live_history_members)
     OR EXISTS (SELECT FROM public.live_history_packs)
     OR EXISTS (SELECT FROM public.workflow_runs
       WHERE scope_snapshot ? 'streamHistoryActivationId' AND result ? 'corezaLivePackV1')
  THEN RAISE EXCEPTION 'Retained PostgreSQL live pack history blocks retirement'; END IF;

  -- Old binaries see the legacy feature as unavailable. A queued legacy
  -- publish still fails closed because the old writer RPC is removed.
  CREATE OR REPLACE FUNCTION public.live_history_packs_ready() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$ SELECT false $$;

  DROP FUNCTION public.publish_live_history_pack(jsonb,jsonb,text) RESTRICT;
  DROP FUNCTION public.read_live_history_pack(uuid,uuid,uuid,uuid,uuid) RESTRICT;
  DROP TABLE public.live_history_members RESTRICT;
  DROP FUNCTION public.release_live_history_pack() RESTRICT;
  DROP TABLE public.live_history_packs RESTRICT;
  NOTIFY pgrst,'reload schema';
END
$retire_live_postgres_packs$;

COMMIT;
