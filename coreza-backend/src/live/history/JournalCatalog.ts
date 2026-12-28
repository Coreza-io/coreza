import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/supabase";
import { supabase } from "../../config/supabase";
import { createError } from "../../middleware/errorHandler";
import type { LiveScope } from "./LiveHistoryCodec";
import type { LiveDirectory } from "./LiveArchivePack";

// Scope RPC inference to the catalog, independent of legacy table definitions.
type CatalogSchema = {
  Tables: {}; Views: {};
  Functions: Pick<Database["public"]["Functions"], "live_journal_read" | "live_journal_change">;
};
const catalogDb = supabase as unknown as SupabaseClient<{ public: CatalogSchema }>;

export type Owner = { owner: string; workflow: string; activation: string };
export type Registration = Pick<LiveScope, "source" | "generation"> & { spool: string; fence: string; protectedSource?: string };
export type Progress = {
  protectedSource?: string | null; generation: string; version: string; mode: "journal_storage_v1"; published: string; cutoff: string | null;
  nodes: number; edges: number; epoch: number; state: "claimed" | "open" | "closing" | "settled" | "cleared"; binding: string | null; drained: boolean;
};

export function membership(scope: LiveScope): Owner {
  const { tenantId, workflowId, reportingActivationId } = scope.source.provenance.activation;
  return { owner: tenantId, workflow: workflowId, activation: reportingActivationId };
}

export function objectKey(generation: string, d: LiveDirectory) {
  return generation + "/" + d.first + "-" + d.last + "-" + d.hash + ".pack";
}

export async function catalog<T>(action: string, input: object, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(8000);
  const read = ["resolve", "packs", "dashboard", "dashboardSnapshot", "exportHeads", "recent"].includes(action);
  const { data, error } = await catalogDb.rpc(read ? "live_journal_read" : "live_journal_change",
    { p_action: action, p_input: input }).abortSignal(signal ? AbortSignal.any([timeout, signal]) : timeout);
  if (error) throw createError(error.code === "P0004" ? "Live journal quota exceeded" : "Live journal unavailable", 503);
  // A successful HTTP response alone is insufficient for binding, reclamation or stop.
  if (!read && action !== "reserve" && action !== "publish" && action !== "claimCleanup" && data !== true) {
    throw createError("Live journal transition unconfirmed", 503);
  }
  return data as T;
}

export const resolveJournal = (owner: Owner, signal?: AbortSignal) => catalog<Progress | null>("resolve", owner, signal);
