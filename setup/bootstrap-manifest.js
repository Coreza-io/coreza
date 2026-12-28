const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const migrations = [
  ["00000000000000_coreza_initial_schema.sql", "setup/database-schema.sql"],
  ["20261209090000_backtest_history_archive.sql", "supabase/migrations/20261209090000_backtest_history_archive.sql"],
  ["20261214152000_protected_live_history.sql", "supabase/migrations/20261214152000_protected_live_history.sql"],
  ["20261215045024_protected_live_retirement.sql", "supabase/migrations/20261215045024_protected_live_retirement.sql"],
  ["20261217080000_live_graph_references.sql", "supabase/migrations/20261217080000_live_graph_references.sql"],
  ["20261217080100_protected_live_graph_projection.sql", "supabase/migrations/20261217080100_protected_live_graph_projection.sql"],
  ["20261217080200_queued_live_graph_references.sql", "supabase/migrations/20261217080200_queued_live_graph_references.sql"],
  ["20261217080300_full_workflow_graph_references.sql", "supabase/migrations/20261217080300_full_workflow_graph_references.sql"],
  ["20261217080400_stream_history_lifecycle.sql", "supabase/migrations/20261217080400_stream_history_lifecycle.sql"],
  ["20261222090000_live_history_packs.sql", "supabase/migrations/20261222090000_live_history_packs.sql"],
  ["20261223090000_live_journal_storage.sql", "supabase/migrations/20261223090000_live_journal_storage.sql"],
  ["20261227090000_backtest_archive_parent_v2.sql", "supabase/migrations/20261227090000_backtest_archive_parent_v2.sql"],
  ["20261228090000_retire_backtest_history_v1.sql", "supabase/migrations/20261228090000_retire_backtest_history_v1.sql"],
  ["20261229090000_share_history_segments.sql", "supabase/migrations/20261229090000_share_history_segments.sql"],
  ["20261230090000_enroll_ordinary_live_journal.sql", "supabase/migrations/20261230090000_enroll_ordinary_live_journal.sql"],
  ["20261230100000_remove_live_postgres_packs.sql", "supabase/migrations/20261230100000_remove_live_postgres_packs.sql"],
];
const versions = migrations.map(([file]) => file.split("_", 1)[0]);

function manifestIdentity(files) {
  const digest = createHash("sha256").update(JSON.stringify(files.map(([name, sql]) =>
    [name, sql.replace(/\r\n/g, "\n")]))).digest("hex");
  return { versions: files.map(([name]) => name.split("_", 1)[0]), digest };
}

function bootstrapManifest(root) {
  const files = migrations.map(([name, source]) => [name, fs.readFileSync(path.join(root, source), "utf8")]);
  return { files, identity: manifestIdentity(files), legacyIdentities: [2, 3, 4, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(count => manifestIdentity(files.slice(0, count))) };
}

module.exports = { bootstrapManifest, versions, protectedHistoryVersion: versions[2], retirementVersion: versions[3], liveGraphVersion: versions[4], queuedLiveGraphVersion: versions[6], fullWorkflowGraphVersion: versions[7], streamHistoryVersion: versions[8], livePacksVersion: versions[9], liveJournalVersion: versions[10], backtestArchiveParentVersion: versions[11], backtestHistoryRetirementVersion: versions[12], sharedHistorySegmentsVersion: versions[13], ordinaryLiveJournalVersion: versions[14], livePostgresPackRetirementVersion: versions[15] };
