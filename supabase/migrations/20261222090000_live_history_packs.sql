BEGIN;

-- The run summary, block and offsets commit together under the existing activation lock.
CREATE TABLE public.live_history_packs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  activation_id uuid NOT NULL,
  block jsonb NOT NULL,
  payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 8388608),
  CHECK (octet_length(payload) = (block->>'bytes')::int),
  CHECK (encode(sha256(payload), 'hex') = block->>'hash')
);
ALTER TABLE public.live_history_packs ALTER COLUMN payload SET STORAGE EXTERNAL;
CREATE TABLE public.live_history_members (
  run_id uuid PRIMARY KEY REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  pack_id uuid NOT NULL REFERENCES public.live_history_packs(id),
  start_byte integer NOT NULL CHECK (start_byte BETWEEN 0 AND 8388607),
  UNIQUE (pack_id, start_byte)
);
ALTER TABLE public.live_history_packs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.live_history_members ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.live_history_packs, public.live_history_members FROM PUBLIC, anon, authenticated, service_role;

-- Batched history clears must leave the block intact until the last root is gone.
CREATE FUNCTION public.release_live_history_pack() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.live_history_packs WHERE id = OLD.pack_id FOR UPDATE;
  DELETE FROM public.live_history_packs p WHERE p.id = OLD.pack_id
    AND NOT EXISTS (SELECT FROM public.live_history_members m WHERE m.pack_id = p.id);
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.release_live_history_pack() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER release_live_history_pack AFTER DELETE ON public.live_history_members
FOR EACH ROW EXECUTE FUNCTION public.release_live_history_pack();

CREATE FUNCTION public.publish_live_history_pack(p_rows jsonb, p_block jsonb, p_payload text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  activation uuid := (p_rows->0->>'execution_id')::uuid;
  pack uuid;
  item jsonb;
  pointer jsonb;
  replies jsonb;
  verified jsonb := '[]'::jsonb;
  payload_bytes bytea;
  pos integer := 0;
  n integer := 0;
  inserted boolean;
  fields constant text[] := ARRAY['codec','offset','hash','rawHash','rawBytes','bytes'];
BEGIN
  IF activation IS NULL OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 64
    OR p_payload IS NULL OR octet_length(p_payload) > 11184812
    OR jsonb_typeof(p_block) IS DISTINCT FROM 'object'
    OR NOT (p_block ?& fields) OR p_block - fields <> '{}'::jsonb
    OR jsonb_strip_nulls(p_block) IS DISTINCT FROM p_block
    OR p_block->>'codec' NOT IN ('raw','gzip') OR p_block->'offset' <> '0'::jsonb
    OR p_block->>'hash' !~ '^[a-f0-9]{64}$' OR p_block->>'rawHash' !~ '^[a-f0-9]{64}$'
    OR jsonb_typeof(p_block->'bytes') <> 'number' OR jsonb_typeof(p_block->'rawBytes') <> 'number'
    OR (p_block->>'rawBytes')::int NOT BETWEEN 1 AND 8388608
    OR (p_block->>'bytes')::int NOT BETWEEN 1 AND (p_block->>'rawBytes')::int
  THEN RAISE EXCEPTION 'Invalid live history pack'; END IF;
  payload_bytes := decode(p_payload, 'base64');
  IF octet_length(payload_bytes) <> (p_block->>'bytes')::int
    OR encode(sha256(payload_bytes), 'hex') <> p_block->>'hash'
    OR (p_block->>'codec' = 'raw' AND (p_block->>'hash' <> p_block->>'rawHash'
      OR p_block->>'bytes' <> p_block->>'rawBytes'))
  THEN RAISE EXCEPTION 'Live block checksum or length mismatch'; END IF;

  -- Reuse owner, graph, revision, status and exact insert-or-verify checks.
  -- Any rejected row rolls back the whole publication.
  replies := public.publish_reference_live_runs(p_rows);
  FOR item IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    pointer := item->'result';
    IF item->>'execution_id' IS DISTINCT FROM activation::text
      OR item->>'history_activation_id' IS DISTINCT FROM activation::text
      OR replies->n->>'id' IS DISTINCT FROM item->>'id'
      OR replies->n->>'status' IS DISTINCT FROM 'verified'
      OR jsonb_typeof(pointer) IS DISTINCT FROM 'object'
      OR pointer - ARRAY['corezaLivePackV1','entry','length'] <> '{}'::jsonb
      OR coalesce(pointer->>'corezaLivePackV1','') !~ '^[a-f0-9]{64}$'
      OR coalesce(pointer->>'entry','') !~ '^[0-9]{1,20}-[0-9]{1,20}$'
      OR jsonb_typeof(pointer->'length') IS DISTINCT FROM 'number'
      OR coalesce((pointer->>'length')::int, 0) NOT BETWEEN 1 AND 8388608
    THEN RAISE EXCEPTION 'Invalid live history receipt'; END IF;

    -- A replay may regroup events. Keep any previously committed locator.
    SELECT NOT EXISTS (
      SELECT FROM public.live_history_members m JOIN public.live_history_packs p ON p.id=m.pack_id
      WHERE m.run_id=(item->>'id')::uuid AND p.activation_id=activation
        AND m.start_byte + (pointer->>'length')::int <= (p.block->>'rawBytes')::int
        AND encode(sha256(p.payload),'hex') = p.block->>'hash'
    ) INTO inserted;
    IF inserted THEN
      IF pack IS NULL THEN
        INSERT INTO public.live_history_packs(activation_id, block, payload)
          VALUES (activation, p_block, payload_bytes) RETURNING id INTO pack;
      END IF;
      INSERT INTO public.live_history_members(run_id,pack_id,start_byte)
        VALUES ((item->>'id')::uuid,pack,pos);
    END IF;
    verified := verified || jsonb_build_array((replies->n) || jsonb_build_object('inserted',inserted));
    pos := pos + (pointer->>'length')::int;
    n := n+1;
  END LOOP;
  IF pos <> (p_block->>'rawBytes')::int THEN RAISE EXCEPTION 'Live pack coverage mismatch'; END IF;
  RETURN verified;
END $$;

CREATE FUNCTION public.read_live_history_pack(
  p_run_id uuid, p_owner uuid, p_workflow uuid, p_activation uuid, p_version uuid
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('block', p.block, 'payload', encode(p.payload, 'base64'),
    'members', (SELECT jsonb_agg(jsonb_build_object('id', m.run_id, 'start', m.start_byte))
      FROM public.live_history_members m WHERE m.pack_id = p.id))
  FROM public.live_history_members locator
  JOIN public.live_history_packs p ON p.id = locator.pack_id
  JOIN public.workflow_runs r ON r.id = locator.run_id
  JOIN public.workflows w ON w.id = r.workflow_id AND w.user_id = r.initiated_by
  JOIN public.live_strategies a ON a.id = r.execution_id AND a.execution_id = r.execution_id
    AND a.user_id = w.user_id AND a.workflow_id = w.id AND a.mode = 'live'
  WHERE locator.run_id = p_run_id AND p.activation_id = p_activation
    AND w.id = p_workflow AND w.user_id = p_owner AND r.execution_id = p_activation
    AND r.workflow_version_id = p_version AND a.workflow_version_id = p_version
    AND a.source_workflow_revision = r.source_workflow_revision
    AND r.scope_snapshot->>'streamHistoryActivationId' = p_activation::text
    AND a.protected_live_source IS NULL AND a.history_cleared_at IS NULL
    AND a.metrics_context->>'executionMode' IS DISTINCT FROM 'protected';
$$;

CREATE FUNCTION public.live_history_packs_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.stream_history_lifecycle_ready()
    AND EXISTS (SELECT FROM pg_trigger WHERE tgrelid = 'public.live_history_members'::regclass
      AND tgname = 'release_live_history_pack' AND tgenabled = 'O')
    AND NOT EXISTS (
      SELECT FROM (VALUES ('public.live_history_packs'::regclass), ('public.live_history_members'::regclass)) t(rel)
      JOIN pg_class c ON c.oid = t.rel
      WHERE NOT c.relrowsecurity OR has_table_privilege('anon', t.rel, 'SELECT,INSERT,UPDATE,DELETE')
        OR has_table_privilege('authenticated', t.rel, 'SELECT,INSERT,UPDATE,DELETE')
        OR has_table_privilege('service_role', t.rel, 'INSERT,UPDATE,DELETE,TRUNCATE'))
    AND NOT EXISTS (
      SELECT FROM (VALUES ('public.publish_live_history_pack(jsonb,jsonb,text)'),
        ('public.read_live_history_pack(uuid,uuid,uuid,uuid,uuid)'), ('public.live_history_packs_ready()')) r(signature)
      LEFT JOIN pg_proc p ON p.oid = to_regprocedure(r.signature)
      WHERE p.oid IS NULL OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
        OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE'));
$$;
REVOKE ALL ON FUNCTION public.publish_live_history_pack(jsonb,jsonb,text),
  public.read_live_history_pack(uuid,uuid,uuid,uuid,uuid), public.live_history_packs_ready()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.publish_live_history_pack(jsonb,jsonb,text),
  public.read_live_history_pack(uuid,uuid,uuid,uuid,uuid), public.live_history_packs_ready()
  TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
