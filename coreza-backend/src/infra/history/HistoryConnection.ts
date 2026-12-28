import { Worker } from "node:worker_threads";
import { HistoryAdmissionError } from "./HistoryAdmissionError";

type WorkerReply = {
  id: number;
  value?: unknown;
  error?: { code: HistoryAdmissionError["code"]; message: string; statusCode: HistoryAdmissionError["statusCode"] };
};
type Pending = { resolve(value: unknown): void; reject(error: unknown): void };
export const unavailable = () => new HistoryAdmissionError("HISTORY_BACKEND_UNAVAILABLE", "The SQLite history worker is unavailable.");

export class HistoryConnection<T extends Record<keyof T, (...args: any[]) => any> & { close(): void }> {
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private next = 1;
  private fault?: HistoryAdmissionError;
  private closing?: Promise<void>;
  readonly ready: Promise<void>;
  private readonly exited: Promise<number>;

  constructor(entry: string, options: object) {
    // Production uses the compiled worker, and the development entry uses tsx like the backend.
    this.worker = new Worker(`
      const { workerData } = require("node:worker_threads");
      if (workerData.entry.endsWith(".ts")) require(require.resolve("tsx/cjs", { paths: [require("node:path").dirname(workerData.entry)] }));
      require(workerData.entry);
    `, { eval: true, workerData: { entry, options } });
    this.ready = new Promise<void>((resolve, reject) => this.pending.set(0, { resolve: () => resolve(), reject }));
    this.worker.on("message", ({ id, value, error }: WorkerReply) => {
      const task = this.pending.get(id);
      this.pending.delete(id);
      if (error) task?.reject(new HistoryAdmissionError(error.code, error.message, error.statusCode));
      else task?.resolve(value);
    });
    this.worker.on("error", () => this.fail());
    this.exited = new Promise(resolve => this.worker.once("exit", code => {
      this.fail();
      resolve(code);
    }));
  }

  get canServeLocalRead() { return !this.fault && !this.closing && this.pending.size < 4; }

  get failure() { return this.fault; }

  private fail() {
    this.fault ??= unavailable();
    for (const task of this.pending.values()) task.reject(this.fault);
    this.pending.clear();
  }

  request<K extends keyof T>(method: K, args: Parameters<T[K]>, transfer?: ArrayBuffer):
    Promise<ReturnType<T[K]>> {
    if (this.fault || (this.closing && method !== "close")) return Promise.reject(this.fault ?? unavailable());
    // The two active runs and the two maintenance sweeps each await their own request.
    if (this.pending.size >= 16 && method !== "close") {
      return Promise.reject(new HistoryAdmissionError("HISTORY_CONCURRENCY_LIMIT", "The SQLite history worker is busy.", 429));
    }
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as ReturnType<T[K]>), reject });
      try {
        this.worker.postMessage({ id, method, args }, transfer ? [transfer] : []);
      } catch {
        this.pending.delete(id);
        reject(unavailable());
      }
    });
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      try {
        await this.request("close", [] as unknown as Parameters<T["close"]>);
        await this.exited;
      } catch {
        await this.worker.terminate();
      }
    })();
  }
}
