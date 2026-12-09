import { HistoryAdmissionError } from "./HistoryAdmissionError";

export type ArchiveMode = "journal_archive" | "direct_archive";
export type ConfiguredMode = ArchiveMode | "database" | "journal";
export type EffectiveMode = ArchiveMode | "database";
export type Admission = ({ mode: "database" } | {
  mode: ArchiveMode; quota: number; maxRunBytes: number; admissionBytes: number; retentionDays: number | null;
}) & { fallbackReason: "HISTORY_PLATFORM_UNSUPPORTED" | null };

export function historyDurabilityMode(mode: EffectiveMode) {
  return mode === "journal_archive" ? "local_seal"
    : mode === "direct_archive" ? "remote_publication" : "database";
}

export function resolveHistoryAdmission(
  mode: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv,
): Admission {
  if (mode !== "database" && mode !== "journal" && mode !== "journal_archive" && mode !== "direct_archive") {
    throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_SINK to database, direct_archive, or journal_archive.");
  }
  const fallback = env.BACKTEST_HISTORY_UNSUPPORTED_FALLBACK ?? "none";
  if (fallback !== "none" && fallback !== "database") {
    throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_UNSUPPORTED_FALLBACK to none or database.");
  }
  if (mode === "database") return { mode, fallbackReason: null };
  const windowsJournal = env.BACKTEST_HISTORY_WINDOWS_JOURNAL;
  if (mode !== "direct_archive" && platform === "win32" && windowsJournal && windowsJournal !== "experimental") {
    throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_WINDOWS_JOURNAL to experimental or leave it unset.");
  }
  const nativeWindows = platform === "win32" && windowsJournal === "experimental";
  if (mode !== "direct_archive" && platform !== "linux" && !nativeWindows) {
    if (fallback !== "database") {
      throw new HistoryAdmissionError("HISTORY_PLATFORM_UNSUPPORTED",
        platform === "win32"
          ? "Set BACKTEST_HISTORY_WINDOWS_JOURNAL=experimental to opt into Windows journal capture, or select direct_archive or database."
          : "Journal history is unavailable on this platform. Select direct_archive or database.");
    }
    return { mode: "database", fallbackReason: "HISTORY_PLATFORM_UNSUPPORTED" };
  }
  const byteLimit = (variable: string) => {
    const bytes = Number(env[variable]);
    if (!Number.isSafeInteger(bytes) || bytes < 1) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", `Set a positive byte limit in ${variable}`);
    }
    return bytes;
  };
  const quota = byteLimit("BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES");
  const maxRunBytes = byteLimit("BACKTEST_HISTORY_MAX_RUN_BYTES");
  const configuredRetention = env.BACKTEST_HISTORY_RETENTION_DAYS;
  const retentionDays = configuredRetention ? Number(configuredRetention) : null;
  if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650)) {
    throw new HistoryAdmissionError("HISTORY_SPOOL_INVALID_CONFIG", "Set BACKTEST_HISTORY_RETENTION_DAYS to a whole number from 1 to 3650.");
  }
  return { mode: mode === "journal" ? "journal_archive" : mode, quota, maxRunBytes,
    admissionBytes: Math.min(quota, maxRunBytes), retentionDays, fallbackReason: null };
}
