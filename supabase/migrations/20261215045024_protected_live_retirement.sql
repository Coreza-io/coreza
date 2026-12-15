BEGIN;

-- The digest binds the independently witnessed, sealed source. Reporting keeps
-- using the immutable activation and source even after the active link is gone.
ALTER TABLE public.live_strategies ADD COLUMN protected_live_terminal text
  CONSTRAINT live_strategies_terminal_valid CHECK (protected_live_terminal IS NULL OR
    (protected_live_source IS NOT NULL AND protected_live_terminal ~ '^[0-9a-f]{64}$'
      AND status IN ('failed','cancelled') AND completed_at IS NOT NULL));

CREATE FUNCTION public.guard_protected_live_terminal()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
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
CREATE TRIGGER guard_protected_live_terminal BEFORE INSERT OR UPDATE ON public.live_strategies
  FOR EACH ROW EXECUTE FUNCTION public.guard_protected_live_terminal();

CREATE OR REPLACE FUNCTION public.guard_protected_live_workflow_owner()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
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

CREATE FUNCTION public.retire_protected_live_activation(
  p_user_id uuid, p_workflow_id uuid, p_activation_id uuid, p_expected_revision bigint,
  p_version_id uuid, p_source_digest text, p_terminal_digest text, p_status text, p_verify_only boolean
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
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
END $$;

CREATE FUNCTION public.protected_live_retirement_ready() RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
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
REVOKE ALL ON FUNCTION public.guard_protected_live_terminal() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.protected_live_retirement_ready(),
  public.retire_protected_live_activation(uuid,uuid,uuid,bigint,uuid,text,text,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.protected_live_retirement_ready(),
  public.retire_protected_live_activation(uuid,uuid,uuid,bigint,uuid,text,text,text,boolean) TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
