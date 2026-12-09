// Run without Jest or a database: npx tsx --test scripts/test-backtest-history-config.ts
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { historyDurabilityMode, resolveHistoryAdmission } from "../src/backtest/session/history/HistoryArchiveConfig";
import { HistoryAdmissionError } from "../src/backtest/session/history/HistoryAdmissionError";

const env = {
  BACKTEST_HISTORY_MAX_RUN_BYTES: "536870912",
  BACKTEST_HISTORY_MAX_USER_ARCHIVE_BYTES: "4294967296",
  BACKTEST_HISTORY_RETENTION_DAYS: "7",
  BACKTEST_HISTORY_SPOOL_DIR: "/app/backtest-history",
};
const expectCode = (fn: () => unknown, code: string) =>
  assert.throws(fn, (error: unknown) => error instanceof HistoryAdmissionError && error.code === code);

test("Windows still requires explicit opt-in, and unsupported platforms never silently fall back", () => {
  for (const platform of ["win32", "darwin"] as const) {
    for (const mode of ["journal", "journal_archive"]) {
      expectCode(() => resolveHistoryAdmission(mode, platform, env), "HISTORY_PLATFORM_UNSUPPORTED");
      assert.deepEqual(resolveHistoryAdmission(mode, platform, { ...env, BACKTEST_HISTORY_UNSUPPORTED_FALLBACK: "database" }),
        { mode: "database", fallbackReason: "HISTORY_PLATFORM_UNSUPPORTED" });
    }
  }
});

test("native Windows selects SQLite journal capture with explicit opt-in", () => {
  const experimental = { ...env, BACKTEST_HISTORY_WINDOWS_JOURNAL: "experimental", BACKTEST_HISTORY_UNSUPPORTED_FALLBACK: "database" };
  for (const mode of ["journal", "journal_archive"]) {
    const admission = resolveHistoryAdmission(mode, "win32", experimental);
    assert.equal(admission.mode, "journal_archive");
    assert.equal(admission.fallbackReason, null);
  }
  expectCode(() => resolveHistoryAdmission("journal_archive", "win32", { ...experimental, BACKTEST_HISTORY_MAX_RUN_BYTES: "0" }),
    "HISTORY_SPOOL_INVALID_CONFIG");
});

test("direct archive selection is independent of old spool variables", () => {
  for (const platform of ["win32", "darwin", "linux"] as const) {
    const admission = resolveHistoryAdmission("direct_archive", platform, env);
    assert.equal(admission.mode, "direct_archive");
    assert.equal(admission.fallbackReason, null);
    assert.ok("admissionBytes" in admission);
    assert.equal(admission.admissionBytes, 536870912);
    assert.equal(admission.retentionDays, 7);
  }
});

test("Linux journal alias resolves to journal without fallback", () => {
  for (const mode of ["journal", "journal_archive"]) {
    const admission = resolveHistoryAdmission(mode, "linux", env);
    assert.equal(admission.mode, "journal_archive");
    assert.equal(admission.fallbackReason, null);
  }
});

test("database mode does not require archive limits", () => {
  assert.deepEqual(resolveHistoryAdmission("database", "win32", {}), { mode: "database", fallbackReason: null });
});

test("invalid archive config is rejected rather than falling back", () => {
  expectCode(() => resolveHistoryAdmission("unknown", "win32", env), "HISTORY_SPOOL_INVALID_CONFIG");
  expectCode(() => resolveHistoryAdmission("direct_archive", "win32", { ...env, BACKTEST_HISTORY_UNSUPPORTED_FALLBACK: "yes" }), "HISTORY_SPOOL_INVALID_CONFIG");
  expectCode(() => resolveHistoryAdmission("direct_archive", "win32", { ...env, BACKTEST_HISTORY_MAX_RUN_BYTES: "0" }), "HISTORY_SPOOL_INVALID_CONFIG");
  expectCode(() => resolveHistoryAdmission("journal_archive", "linux", { ...env, BACKTEST_HISTORY_RETENTION_DAYS: "7.5", BACKTEST_HISTORY_UNSUPPORTED_FALLBACK: "database" }), "HISTORY_SPOOL_INVALID_CONFIG");
});

test("durability labels identify actual sink rather than process readiness", () => {
  assert.equal(historyDurabilityMode("database"), "database");
  assert.equal(historyDurabilityMode("journal_archive"), "local_seal");
  assert.equal(historyDurabilityMode("direct_archive"), "remote_publication");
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
