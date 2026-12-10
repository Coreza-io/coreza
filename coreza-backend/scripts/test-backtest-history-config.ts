// Run without Jest or a database: npx tsx --test scripts/test-backtest-history-config.ts
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { resolveHistoryAdmission } from "../src/backtest/session/history/HistoryArchiveConfig";
import { HistoryAdmissionError } from "../src/backtest/session/history/HistoryAdmissionError";

const env = {
  BACKTEST_HISTORY_MAX_SPOOL_BYTES: "2147483648",
  BACKTEST_HISTORY_MAX_RUN_BYTES: "536870912",
  BACKTEST_HISTORY_MIN_FREE_BYTES: "268435456",
  BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES: "4294967296",
  BACKTEST_HISTORY_SPOOL_ID: "12345678-abcd-4abc-8abc-123456789abc",
  BACKTEST_HISTORY_SPOOL_DIR: "/app/backtest-history",
};
const expectCode = (fn: () => unknown, code: string) =>
  assert.throws(fn, (error: unknown) => error instanceof HistoryAdmissionError && error.code === code);

test("Windows requires explicit opt-in and unsupported platforms reject FULL", () => {
  expectCode(() => resolveHistoryAdmission("win32", env), "HISTORY_PLATFORM_UNSUPPORTED");
  expectCode(() => resolveHistoryAdmission("darwin", env), "HISTORY_PLATFORM_UNSUPPORTED");
  const admission = resolveHistoryAdmission("win32", {
    ...env, BACKTEST_HISTORY_WINDOWS_JOURNAL: "experimental", BACKTEST_HISTORY_SPOOL_DIR: "C:/CorezaHistory",
  });
  assert.equal(admission.spool.backend, "sqlite_wal");
});

test("Linux requires a valid journal binding and rejects retired non-journal sinks", () => {
  const admission = resolveHistoryAdmission("linux", env);
  assert.equal(admission.spool.backend, "linux_file");
  assert.equal(admission.admissionBytes, 536870912);
  assert.equal(admission.retentionDays, null);
  expectCode(() => resolveHistoryAdmission("linux", {}), "HISTORY_SPOOL_INVALID_CONFIG");
  expectCode(() => resolveHistoryAdmission("linux", { ...env, BACKTEST_HISTORY_SINK: "database" }),
    "HISTORY_SPOOL_INVALID_CONFIG");
  expectCode(() => resolveHistoryAdmission("linux", { ...env, BACKTEST_HISTORY_SINK: "direct_archive" }),
    "HISTORY_SPOOL_INVALID_CONFIG");
  expectCode(() => resolveHistoryAdmission("linux", { ...env, BACKTEST_HISTORY_RETENTION_DAYS: "7.5" }),
    "HISTORY_SPOOL_INVALID_CONFIG");
});

test("Existing journal settings do not block an otherwise valid journal installation", () => {
  const windows = {
    ...env, BACKTEST_HISTORY_WINDOWS_JOURNAL: "experimental", BACKTEST_HISTORY_SPOOL_DIR: "C:/CorezaHistory",
  };
  const retired = {
    BACKTEST_HISTORY_SINK: "journal_archive",
    BACKTEST_HISTORY_UNSUPPORTED_FALLBACK: "none",
    BACKTEST_HISTORY_BATCH_PROFILE: "baseline",
    BACKTEST_HISTORY_ADMISSION: "reserved",
  };
  assert.deepEqual(resolveHistoryAdmission("win32", { ...windows, ...retired }),
    resolveHistoryAdmission("win32", windows));
  assert.deepEqual(resolveHistoryAdmission("linux", { ...env, ...retired, BACKTEST_HISTORY_SINK: "journal" }),
    resolveHistoryAdmission("linux", env));
  expectCode(() => resolveHistoryAdmission("win32", { ...windows, ...retired, BACKTEST_HISTORY_SPOOL_ID: "" }),
    "HISTORY_SPOOL_INVALID_CONFIG");
  expectCode(() => resolveHistoryAdmission("win32", { ...windows, ...retired, BACKTEST_HISTORY_WINDOWS_JOURNAL: "" }),
    "HISTORY_PLATFORM_UNSUPPORTED");
});

// Microsoft documents the TrustedInstaller SID at:
// https://learn.microsoft.com/en-us/archive/msdn-magazine/2008/november/access-control-understanding-windows-file-and-registry-permissions
test("Windows journal probe trusts the actual TrustedInstaller service SID", () => {
  const source = readFileSync(join(__dirname, "../src/backtest/session/history/WindowsHistoryDirectory.ts"), "utf8");
  const trusted = source.match(/\$trusted = @\([\s\S]*?\)\r?\n\$sid =/);
  assert.ok(trusted, "Windows probe trusted principal list must exist");
  const serviceSids = trusted[0].match(/S-1-5-80-(?:\d+-){4}\d+/g);
  assert.deepEqual(serviceSids, ["S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"]);
});
