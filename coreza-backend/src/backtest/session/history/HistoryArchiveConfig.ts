import { isAbsolute } from "node:path";
import { HistoryAdmissionError } from "./HistoryAdmissionError";
import { journalUuid } from "./JournalFormat";

export const retiredHistoryKeys = [
  "BACKTEST_HISTORY_SINK", "BACKTEST_HISTORY_UNSUPPORTED_FALLBACK",
  "BACKTEST_HISTORY_BATCH_PROFILE", "BACKTEST_HISTORY_ADMISSION",
] as const;

function invalid(message: string) {
  return new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", message);
}

function byteLimit(env: NodeJS.ProcessEnv, key: string) {
  const value = Number(env[key]);
  if (!Number.isSafeInteger(value) || value < 1) throw invalid(`Set a positive byte limit in ${key}.`);
  return value;
}

export function resolveHistorySpool(platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  if (platform !== "linux" && platform !== "win32") {
    throw new HistoryAdmissionError("HISTORY_PLATFORM_UNSUPPORTED",
      "Detailed backtest history requires Windows or Linux. Use a supported Linux container or turn detailed history off.");
  }

  const directory = env.BACKTEST_HISTORY_SPOOL_DIR;
  if (!directory || (platform === "win32" ? !/^[a-z]:[\\/]/i.test(directory) : !isAbsolute(directory))) {
    throw invalid("Set BACKTEST_HISTORY_SPOOL_DIR to an absolute private persistent directory.");
  }
  const spoolId = env.BACKTEST_HISTORY_SPOOL_ID;
  if (!journalUuid(spoolId)) throw invalid("Set BACKTEST_HISTORY_SPOOL_ID to the original spool UUID.");
  const maxSpoolBytes = byteLimit(env, "BACKTEST_HISTORY_MAX_SPOOL_BYTES");
  const maxRunBytes = byteLimit(env, "BACKTEST_HISTORY_MAX_RUN_BYTES");
  const minFreeBytes = byteLimit(env, "BACKTEST_HISTORY_MIN_FREE_BYTES");
  if (maxRunBytes > maxSpoolBytes || (platform === "win32" && maxSpoolBytes < 1024 * 1024)) {
    throw invalid("Set a valid spool capacity and a per-run limit within that capacity.");
  }
  const backend = platform === "win32" ? "sqlite_wal" as const : "linux_file" as const;
  return { directory, spoolId, maxSpoolBytes, maxRunBytes, minFreeBytes, backend };
}

export function resolveHistoryAdmission(platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  // Existing journal installations may still have the retired keys in their
  // environment after pulling a new version. They cannot select a writer or fallback.
  // Do not silently reinterpret an explicitly selected retired non-journal mode.
  const previousSink = env.BACKTEST_HISTORY_SINK;
  if (previousSink !== undefined && previousSink !== "journal_archive" && previousSink !== "journal") {
    throw invalid("The configured BACKTEST_HISTORY_SINK is retired. Rerun setup to provision the local journal and upgrade the configuration.");
  }
  if (platform === "win32" && env.BACKTEST_HISTORY_WINDOWS_JOURNAL !== "experimental") {
    throw new HistoryAdmissionError("HISTORY_PLATFORM_UNSUPPORTED",
      "Set BACKTEST_HISTORY_WINDOWS_JOURNAL=experimental to opt into Windows journal capture, or turn detailed history off.");
  }
  const spool = resolveHistorySpool(platform, env);
  const quota = byteLimit(env, "BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES");
  const configuredRetention = env.BACKTEST_HISTORY_RETENTION_DAYS;
  const retentionDays = configuredRetention ? Number(configuredRetention) : null;
  if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650)) {
    throw invalid("Set BACKTEST_HISTORY_RETENTION_DAYS to a whole number from 1 to 3650.");
  }
  return { spool, quota, admissionBytes: Math.min(quota, spool.maxRunBytes), retentionDays };
}

export type HistoryAdmission = ReturnType<typeof resolveHistoryAdmission>;
