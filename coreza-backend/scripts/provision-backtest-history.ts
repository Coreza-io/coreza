import { constants } from "node:fs";
import { access, lstat, mkdir, readdir, realpath, statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { checkLinuxHistoryFilesystem } from "../src/backtest/session/history/DurableHistoryJournal";
import { HistoryAdmissionError } from "../src/backtest/session/history/HistoryAdmissionError";
import { resolveHistoryAdmission } from "../src/backtest/session/history/HistoryArchiveConfig";
import { readJournalFile } from "../src/backtest/session/history/JournalFormat";
import { privateDirectory } from "../src/backtest/session/history/JournalRecovery";
import { openHistorySpool } from "../src/backtest/session/history/openHistorySpool";
import { checkWindowsHistoryParent } from "../src/backtest/session/history/WindowsHistoryDirectory";

function unsafe() {
  return new HistoryAdmissionError("HISTORY_SPOOL_UNSAFE_PATH", "Use a private dedicated directory under a trusted local parent.");
}

async function checkLinuxParent(directory: string) {
  const parent = dirname(directory);
  if (await realpath(parent) !== parent || resolve(directory) !== directory) throw unsafe();
  const uid = process.getuid?.();
  for (let ancestor = parent; ; ancestor = dirname(ancestor)) {
    const stat = await lstat(ancestor);
    if (!stat.isDirectory() || (stat.mode & 0o022) || (stat.uid !== 0 && stat.uid !== uid)) throw unsafe();
    if (ancestor === dirname(ancestor)) break;
  }
  await checkLinuxHistoryFilesystem(parent);
  await access("/usr/bin/flock", constants.X_OK).catch(() => {
    throw new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "Install util-linux flock before provisioning the journal.");
  });
}

async function main() {
  const { spool } = resolveHistoryAdmission(process.platform, process.env);
  if (process.argv.includes("--configuration-only")) return;
  const { directory, backend, spoolId } = spool;
  const checkNew = process.argv.includes("--check-new");
  const mayCreate = process.argv.includes("--create");
  const verifyOnly = process.argv.includes("--existing");
  const existing = await lstat(directory).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (backend === "sqlite_wal") {
    const Sqlite = require("better-sqlite3") as typeof import("better-sqlite3");
    const memory = new Sqlite(":memory:");
    try { memory.prepare("SELECT 1").get(); } finally { memory.close(); }
  }

  if (checkNew && existing) throw unsafe();
  if (!existing) {
    if (!mayCreate && !checkNew) throw unsafe();
    if (backend === "sqlite_wal") await checkWindowsHistoryParent(directory);
    else await checkLinuxParent(directory);
    const { bsize, bavail } = await statfs(dirname(directory), { bigint: true });
    if (bsize * bavail <= BigInt(spool.minFreeBytes)) {
      throw new HistoryAdmissionError("HISTORY_DISK_LOW", "The selected journal volume is below its configured free-space reserve.");
    }
    if (checkNew) return;
    if (backend === "sqlite_wal") await checkWindowsHistoryParent(directory, true);
    else await mkdir(directory, { mode: 0o700 });
  } else if (!existing.isDirectory()) {
    throw unsafe();
  }

  if (backend === "linux_file") {
    if (await realpath(directory) !== directory) throw unsafe();
    await privateDirectory(directory);
  }
  const entries = await readdir(directory);
  if (backend === "linux_file" && entries.length) {
    const owner = join(directory, ".owner");
    const matches = await privateDirectory(owner).then(() => readJournalFile(join(owner, "spool-id"), 36))
      .then(id => id.toString() === spoolId).catch(() => false);
    // An interrupted first initialization may have created only the lock directory.
    const interrupted = mayCreate && entries.length === 1 && entries[0] === ".owner" &&
      await privateDirectory(owner).then(() => readdir(owner))
        .then(names => names.every(name => name === "lock" || name === "spool-id.tmp")).catch(() => false);
    if (!matches && !interrupted) {
      throw new HistoryAdmissionError("HISTORY_SPOOL_ID_MISMATCH", "The existing journal does not have the configured spool UUID.");
    }
  }

  const local = await openHistorySpool({ ...spool, initialize: !verifyOnly && (mayCreate || entries.length === 0) });
  try {
    await local.checkAdmissionSpace();
  } finally {
    await local.close();
  }
}

main().catch(error => {
  if (error instanceof HistoryAdmissionError) process.stderr.write(JSON.stringify({ code: error.code, message: error.message }));
  else process.stderr.write(JSON.stringify({
    code: "HISTORY_BACKEND_UNAVAILABLE",
    message: "Verify the directory, native dependencies and backend account. Stop any running backend before retrying.",
  }));
  process.exitCode = 1;
});
