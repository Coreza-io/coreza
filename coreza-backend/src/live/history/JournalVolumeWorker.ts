import { parentPort, workerData } from "node:worker_threads";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { WINDOWS_HISTORY_DATABASE } from "../../infra/history/WindowsHistoryDirectory";
import type { Changes } from "./JournalVolume";

function openStore({ directory, create, spool }: { directory: string; create: boolean; spool: string }) {
  const Sqlite = require("better-sqlite3") as typeof Database;
  const db = new Sqlite(join(directory, WINDOWS_HISTORY_DATABASE), { timeout: 0, fileMustExist: !create });
  const pragma = (sql: string) => db.pragma(sql, { simple: true });
  if (pragma("locking_mode=EXCLUSIVE") !== "exclusive") throw new Error("Lock failed");
  if (!create) {
    const identity = db.prepare("SELECT value FROM journal WHERE key='identity'").pluck().get();
    if (pragma("user_version") !== 1 || !Buffer.isBuffer(identity) || identity.toString() !== "live-journal/v1:" + spool) {
      throw new Error("Unknown journal");
    }
  }
  if (pragma("journal_mode=WAL") !== "wal") throw new Error("WAL unavailable");
  db.pragma("synchronous=FULL");
  if (pragma("synchronous") !== 2) throw new Error("Unsafe journal");
  if (create) db.exec("CREATE TABLE journal (key TEXT PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID; PRAGMA user_version=1");
  if (pragma("user_version") !== 1) throw new Error("Unknown volume");
  db.exec("BEGIN EXCLUSIVE; COMMIT");
  const put = db.prepare("INSERT OR REPLACE INTO journal VALUES (?,?)");
  const del = db.prepare("DELETE FROM journal WHERE key=?");
  const read = db.prepare("SELECT value FROM journal WHERE key=?").pluck();
  const write = db.transaction((changes: Changes) => {
    for (const [key, bytes] of Object.entries(changes)) {
      if (bytes === null) del.run(key);
      else put.run(key, Buffer.from(bytes));
    }
  });
  return {
    get: (key: string) => read.get(key) as Buffer | undefined,
    commit(changes: Changes) { write(changes); },
    close() { db.close(); },
  };
}
export type JournalStore = ReturnType<typeof openStore>;

const port = parentPort!;
const store = openStore(workerData.options);
port.postMessage({ id: 0 });
port.on("message", ({ id, method, args }) => {
  try {
    const value = method === "get" ? store.get(args[0]) : method === "commit" ? store.commit(args[0]) : store.close();
    port.postMessage({ id, value });
  } catch {
    port.postMessage({ id, error: { code: "HISTORY_BACKEND_UNAVAILABLE", message: "Live journal I/O failed", statusCode: 503 } });
  } finally { if (method === "close") port.close(); }
});
