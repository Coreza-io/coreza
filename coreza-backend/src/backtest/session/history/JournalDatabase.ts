import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "../../../config/supabase";
import type { ArchiveDirectory } from "./ArchivePack";
import type { Database } from "../../../types/supabase";

export type ArchiveRun = {
  run_id: string;
  user_id: string;
  workflow_id: string;
  generation: string;
  spool_id: string;
  format_version: 1 | 2;
  transport: "journal" | "direct";
  raw_archived_bytes: number;
  stored_archived_bytes: number;
  capture_state: "capturing" | "complete" | "incomplete" | "failed";
  source_events: number | null;
  expected_events: number | null;
  expected_segments: number | null;
  archived_events: number;
  archived_segments: number;
  archived_objects: number;
  archive_error: boolean;
  quota_blocked: boolean;
  archive_retry_at: string | null;
  local_missing: boolean;
  storage_verified_at: string | null;
  archived_at: string | null;
  expires_at: string | null;
  retention_days: number | null;
  expired_at: string | null;
  discarded_at: string | null;
  local_removed: boolean;
};

export type ArchiveSegment = {
  run_id: string;
  generation: string;
  segment_index: number;
  first_sequence: number;
  event_count: number;
  object_bytes: number;
  object_hash: string;
  object_key: string;
  published: boolean;
  directory: ArchiveDirectory | null;
  cleanup_after: string | null;
  cleaned_at: string | null;
};

export type ArchiveEvent = {
  run_id: string;
  generation: string;
  segment_index: number;
  sequence: number;
  id: string;
  status: string;
  started_at: string;
  completed_at: string;
  bar_time: string;
  bar_index: number;
  bar_symbol: string;
};

type ReadTable<T> = { Row: T; Insert: never; Update: never; Relationships: [] };
type JournalFunction =
  | "open_direct_backtest_journal" | "finish_direct_backtest_journal" | "reconcile_backtest_journal"
  | "claim_backtest_history_segment" | "publish_backtest_history_segment" | "backtest_journal_archive_progress"
  | "clear_backtest_journal" | "confirm_backtest_journal_cleanup"
  | "open_direct_backtest_archive_v2" | "claim_backtest_history_pack" | "publish_backtest_history_pack"
  | "expire_backtest_history_archives" | "recover_abandoned_direct_history" | "page_backtest_history_packs" | "locate_backtest_history_pack"
  | "list_backtest_archive_parent_v2" | "list_backtest_journal_history" | "locate_backtest_journal_event" | "backtest_journal_is_readable";

type SourceSchema = Database["public"];
type WorkflowRun = SourceSchema["Tables"]["workflow_runs"]["Row"];

type Schema = {
  Tables: {
    workflows: ReadTable<{ id: string; user_id: string }>;
    workflow_runs: ReadTable<Pick<WorkflowRun, "id" | "workflow_id" | "initiated_by" | "status" | "execution_id"
      | "started_at" | "completed_at" | "error_message" | "node_count" | "edge_count" | "scope_snapshot">>;
    backtest_history_archives: ReadTable<ArchiveRun>;
    backtest_history_archive_segments: ReadTable<ArchiveSegment>;
    backtest_history_archive_events: ReadTable<ArchiveEvent>;
  };
  Views: {};
  Functions: Record<JournalFunction, { Args: Record<string, unknown>; Returns: unknown }>
    & Pick<SourceSchema["Functions"], "open_direct_backtest" | "finish_direct_backtest" | "renew_direct_backtest">;
};

export const journalDb = supabase as unknown as SupabaseClient<{ public: Schema }>;

export async function journalRpc<T>(name: JournalFunction, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(10_000);
  const { data, error } = await journalDb.rpc(name, args).abortSignal(signal ? AbortSignal.any([timeout, signal]) : timeout);
  if (error) throw new JournalDatabaseError(error.code);
  return data as T;
}

export class JournalDatabaseError extends Error {
  constructor(readonly code: string) {
    super("Backtest journal database operation failed");
  }
}
