import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, statfs } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { HistoryConnection } from "../../infra/history/HistoryConnection";
import { checkLinuxHistoryFilesystem, lockHistoryDirectory } from "../../infra/history/LinuxHistoryLock";
import { checkWindowsHistoryDirectory, checkWindowsHistoryParent } from "../../infra/history/WindowsHistoryDirectory";
import { isCanonicalUuid } from "../eventIdentity";
import { MiB, sha256 } from "./LiveHistoryCodec";
import type { JournalStore } from "./JournalVolumeWorker";
import { NATIVE_ENROLLMENT, type NativeEnrollment } from "../redis/nativeFinancialProvisioning";

export type Changes = Record<string, Buffer | null>;
type Store = {
  get(key: string): Promise<Buffer | undefined>;
  commit(changes: Changes): Promise<void>;
  close(): Promise<void>;
};

function validate(key: string) {
  if (!/^[a-z][a-z0-9-]{0,100}$/.test(key)) throw new Error("Invalid journal key");
}

// One immutable frame per segment. A synced rename publishes a redo record
// before changing the index, so recovery never infers commitment from file size.
async function linuxStore(dir: string, spool: string, create: boolean): Promise<Store> {
  await checkLinuxHistoryFilesystem(dir);
  const stat = await lstat(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.() || await realpath(dir) !== dir) {
    throw new Error("Unsafe live journal directory");
  }
  const lock = await lockHistoryDirectory(dir);
  const directory = await open(dir, "r").catch(async error => { await lock.close(); throw error; });
  const close = async () => { await directory.close(); await lock.close(); };
  const tmp = join(dir, ".pending");
  async function put(key: string, value: Buffer) {
    const file = await open(tmp, "wx", 0o600);
    try {
      await file.writeFile(Buffer.concat([Buffer.from(sha256(value)), value]));
      await file.sync();
    } finally { await file.close(); }
    await rename(tmp, join(dir, key));
  }
  async function get(key: string) {
    const file = await open(join(dir, key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!file) return;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 20 * MiB || (info.mode & 0o077) || info.uid !== process.getuid?.()) {
        throw new Error("Unsafe journal file");
      }
      const data = await file.readFile();
      const value = data.subarray(64);
      if (sha256(value) !== data.subarray(0, 64).toString()) throw new Error("Journal checksum mismatch");
      return value;
    } finally { await file.close(); }
  }
  async function apply(redo: Buffer) {
    if (redo.length < 4 || redo.length > 19 * MiB) throw new Error("Invalid journal transaction size");
    const length = redo.readUInt32BE();
    if (!length || length > 256 * 1024 || length + 4 > redo.length) throw new Error("Invalid journal transaction header");
    const entries: unknown = JSON.parse(redo.subarray(4, length + 4).toString());
    if (!Array.isArray(entries) || entries.length > 1538) throw new Error("Invalid journal transaction entries");
    let start = length + 4;
    const changes = new Map<string, Buffer | null>();
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" ||
          !Number.isSafeInteger(entry[1]) || entry[1] < -1 || start + entry[1] > redo.length) {
        throw new Error("Invalid journal transaction entry");
      }
      const [key, bytes] = entry;
      validate(key);
      if (changes.has(key)) throw new Error("Duplicate journal transaction key");
      changes.set(key, bytes === -1 ? null : redo.subarray(start, start + bytes));
      if (bytes !== -1) start += bytes;
    }
    if (start !== redo.length) throw new Error("Invalid journal transaction payload");
    for (const [key, bytes] of changes) {
      if (bytes === null) await rm(join(dir, key), { force: true });
      else await put(key, bytes);
    }
    await directory.sync();
    await rm(join(dir, ".commit"));
    await directory.sync();
  }
  try {
    if (!create && (await get("identity"))?.toString() !== "live-journal/v1:" + spool) throw new Error("Unknown journal");
    await rm(tmp, { force: true });
    const redo = await get(".commit");
    if (redo) await apply(redo);
    return { get, close, async commit(changes) {
      const entries = Object.entries(changes);
      const header = Buffer.from(JSON.stringify(entries.map(([key, value]) => [key, value?.length ?? -1])));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(header.length);
      const redo = Buffer.concat([size, header, ...entries.flatMap(([, value]) => value ? [value] : [])]);
      if (redo.length > 19 * MiB) throw new Error("Journal transaction too large");
      await put(".commit", redo);
      await directory.sync();
      await apply(redo);
    } };
  } catch (error) { await close(); throw error; }
}

export async function openVolume(directory: string, spool: string, create = false, enrollment?: NativeEnrollment) {
  if (!isAbsolute(directory) || resolve(directory) !== directory || !isCanonicalUuid(spool)) throw new Error("Invalid live volume");
  let store: Store;
  if (process.platform === "win32") {
    if (create) await checkWindowsHistoryParent(directory, true);
    await checkWindowsHistoryDirectory(directory);
    const worker = new HistoryConnection<JournalStore>(require.resolve("./JournalVolumeWorker"), { directory, create, spool });
    await worker.ready;
    store = {
      async get(key) {
        const value = await worker.request("get", [key]);
        return value ? Buffer.from(value) : undefined;
      },
      commit: changes => worker.request("commit", [changes]), close: () => worker.close(),
    };
  } else {
    const parent = dirname(directory);
    if (await realpath(parent) !== parent) throw new Error("Indirect journal path");
    for (let path = parent; ; path = dirname(path)) {
      const stat = await lstat(path);
      if ((stat.mode & 0o022) || (stat.uid !== 0 && stat.uid !== process.getuid?.())) throw new Error("Unsafe journal parent");
      if (path === dirname(path)) break;
    }
    if (create) {
      await checkLinuxHistoryFilesystem(parent);
      await mkdir(directory, { mode: 0o700 });
      const handle = await open(parent, "r");
      try { await handle.sync(); } finally { await handle.close(); }
    }
    store = await linuxStore(directory, spool, create);
  }
  try {
    const identity = "live-journal/v1:" + spool;
    if (create) await store.commit({ identity: Buffer.from(identity),
      ...(enrollment && { [NATIVE_ENROLLMENT]: Buffer.from(JSON.stringify(enrollment)) }) });
    if ((await store.get("identity"))?.toString() !== identity) throw new Error("Live volume mismatch");
  } catch (error) { await store.close(); throw error; }

  // Serialize file mutations, never remote requests. A failed sync fences this
  // process until the volume is reopened and any committed redo is recovered.
  let tail = Promise.resolve();
  let failed = false;
  function enqueue<T>(fn: () => Promise<T>) {
    const result = tail.then(() => {
      if (failed) throw new Error("Journal requires recovery");
      return fn();
    });
    tail = result.then(() => {}, () => { failed = true; });
    return result;
  }
  return {
    spool,
    get(key: string) { validate(key); return enqueue(() => store.get(key)); },
    commit(changes: Changes) { Object.keys(changes).forEach(validate); return enqueue(() => store.commit(changes)); },
    async free() {
      const { bsize, bavail } = await statfs(directory, { bigint: true });
      return bsize * bavail;
    },
    async close() { await tail; await store.close(); },
  };
}
export type Volume = Awaited<ReturnType<typeof openVolume>>;
