const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const baselineName = "20261231000000_coreza_baseline.sql";
const baselinePath = "supabase/migrations/" + baselineName;
const baselineVersion = baselineName.split("_")[0];

// Frozen filenames and contents preserve the digests of pre-baseline installations.
const legacyFiles = [
  "00000000000000_coreza_initial_schema.sql",
  "20261209090000_backtest_history_archive.sql",
  "20261214152000_protected_live_history.sql",
  "20261215045024_protected_live_retirement.sql",
  "20261217080000_live_graph_references.sql",
  "20261217080100_protected_live_graph_projection.sql",
  "20261217080200_queued_live_graph_references.sql",
  "20261217080300_full_workflow_graph_references.sql",
  "20261217080400_stream_history_lifecycle.sql",
  "20261222090000_live_history_packs.sql",
  "20261223090000_live_journal_storage.sql",
  "20261227090000_backtest_archive_parent_v2.sql",
  "20261228090000_retire_backtest_history_v1.sql",
  "20261229090000_share_history_segments.sql",
  "20261230090000_enroll_ordinary_live_journal.sql",
  "20261230100000_remove_live_postgres_packs.sql",
];
const legacyVersions = legacyFiles.map(name => name.split("_")[0]);
const legacyLengths = [2, 3, 4, 7, 8, 9, 10, 11, 12, 13, 14, 15];

function hasBootstrap(versions) {
  return versions.includes(baselineVersion) || versions.includes(legacyVersions[0]);
}

function validBootstrapVersions(versions) {
  if (!Array.isArray(versions) || !versions.length) return false;
  const base = versions[0] === baselineVersion ? [baselineVersion] : legacyVersions;
  if (base === legacyVersions && versions.length < base.length && !legacyLengths.includes(versions.length)) return false;
  return versions.every((version, i) => i < base.length ? version === base[i] :
    typeof version === "string" && /^\d{14}$/.test(version) && version > baselineVersion && version > versions[i - 1]);
}

function manifestIdentity(files) {
  const digest = createHash("sha256").update(JSON.stringify(files.map(([name, sql]) =>
    [name, sql.replace(/\r\n/g, "\n")]))).digest("hex");
  return { versions: files.map(([name]) => name.split("_", 1)[0]), digest };
}

// A single source file can be replayed from scratch. Setup stages each later
// revision separately so an existing project only runs its missing changes.
function baselineFiles(root) {
  const sql = fs.readFileSync(path.join(root, baselinePath), "utf8").replace(/\r\n/g, "\n");
  if (!/\nCOMMIT;\s*$/.test(sql)) throw new Error("Missing final baseline COMMIT.");
  const sections = sql.replace(/\nCOMMIT;\s*$/, "").split(/^[ \t]*--[ \t]*coreza:upgrade(.*)$/gmi);
  const files = [[baselineName, sections[0].trimEnd() + "\n\nCOMMIT;\n"]];
  let previous = baselineVersion;
  for (let i = 1; i < sections.length; i += 2) {
    const version = sections[i].trim();
    const body = sections[i + 1].trim();
    if (!/^\d{14}$/.test(version) || version <= previous || !body) {
      throw new Error("Each baseline upgrade needs a strictly increasing 14-digit version and SQL.");
    }
    if (/^[ \t]*(?:BEGIN|COMMIT|ROLLBACK)\s*;/im.test(body)) {
      throw new Error("Setup manages transactions for baseline upgrades. Remove the transaction wrapper.");
    }
    files.push([version + "_coreza_upgrade.sql", "BEGIN;\n" + body + "\nCOMMIT;\n"]);
    previous = version;
  }
  return files;
}

function bootstrapManifest(root, legacy = false) {
  const files = baselineFiles(root);
  if (legacy) {
    const archived = legacyFiles.map(name => [name, fs.readFileSync(path.join(root, "supabase", "legacy", name), "utf8")]);
    files.splice(0, 1, ...archived);
  }
  const legacyIdentities = [];
  for (let count = 1; count < files.length; count++) {
    if (!legacy || count >= legacyFiles.length || legacyLengths.includes(count)) {
      legacyIdentities.push(manifestIdentity(files.slice(0, count)));
    }
  }
  return { files, identity: manifestIdentity(files), legacyIdentities };
}

module.exports = {
  bootstrapManifest, baselinePath, baselineVersion, hasBootstrap, validBootstrapVersions,
  legacyVersions,
  protectedHistoryVersion: legacyVersions[2], retirementVersion: legacyVersions[3],
  liveGraphVersion: legacyVersions[4], queuedLiveGraphVersion: legacyVersions[6],
  streamHistoryVersion: legacyVersions[8], livePacksVersion: legacyVersions[9],
  liveJournalVersion: legacyVersions[10], backtestArchiveParentVersion: legacyVersions[11],
  backtestHistoryRetirementVersion: legacyVersions[12], sharedHistorySegmentsVersion: legacyVersions[13],
  ordinaryLiveJournalVersion: legacyVersions[14], livePostgresPackRetirementVersion: legacyVersions[15],
};
