import { parentPort, workerData } from "node:worker_threads";
import { openSqliteHistoryStore, sqliteHistoryError, type SqliteHistoryOptions, type SqliteHistoryStore } from "./SqliteHistoryStore";

const port = parentPort!;
let store: SqliteHistoryStore | undefined;
function failure(id: number, error: unknown) {
  const { code, message, statusCode } = sqliteHistoryError(error);
  port.postMessage({ id, error: { code, message, statusCode } });
}

try {
  store = openSqliteHistoryStore(workerData.options as SqliteHistoryOptions);
  port.postMessage({ id: 0 });
} catch (error) {
  failure(0, error);
  port.close();
}

if (store) {
  const operations = store as unknown as Record<string, (...args: unknown[]) => unknown>;
  port.on("message", ({ id, method, args }: { id: number; method: keyof SqliteHistoryStore; args: unknown[] }) => {
    try {
      port.postMessage({ id, value: operations[method](...args) });
    } catch (error) {
      failure(id, error);
    } finally {
      if (method === "close") port.close();
    }
  });
}
