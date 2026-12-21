import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  buildLivePack, DATA, MAX_ROWS, readDirectory, readLiveDetails, readLiveIndex, verifyLivePack,
  type GzipLevel, type LiveDirectory, type ReadRange, type readLiveDetail,
} from "../../src/live/history/LiveArchivePack";
import { MiB, type LiveSummary } from "../../src/live/history/LiveHistoryCodec";
import type { TrialJournal } from "./TrialJournal";

// Files stand in for the private object store. Never overwrite a conflicting object.
async function createObject(directory: string, path: string, bytes: Buffer) {
  const temporary = join(directory, randomUUID() + ".tmp");
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temporary, path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  } finally {
    await unlink(temporary);
  }
}

export class TrialArchive {
  readonly metrics = { encodeMs: 0, verifyMs: 0, verificationBytes: 0, rangeBytes: 0, ranges: 0,
    detailStoredBytes: 0, detailDecodedBytes: 0, detailBlockReuses: 0, activePacks: 0, peakPendingBytes: 0, maxAgeMs: 0, peakRss: 0 };

  constructor(private readonly journal: TrialJournal, private readonly directory: string,
    private readonly level: GzipLevel, private readonly delay: number,
    private readonly beforeUpload?: () => Promise<void>) {}

  private path(d: LiveDirectory) {
    return join(this.directory, d.scope + "-" + d.first + "-" + d.hash + ".pack");
  }

  private reader(d: LiveDirectory, verify = false): ReadRange {
    return async (offset, length) => {
      const file = await open(this.path(d), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== d.bytes || offset < 0 || length <= 0 || offset + length > stat.size) {
          throw new Error("Invalid trial object size");
        }
        const bytes = Buffer.alloc(length);
        const result = await file.read(bytes, 0, length, offset);
        if (result.bytesRead !== length) throw new Error("Short trial range");
        if (verify) this.metrics.verificationBytes += length;
        else {
          this.metrics.rangeBytes += length;
          this.metrics.ranges++;
        }
        return bytes;
      } finally {
        await file.close();
      }
    };
  }

  async tick(now: number, stop = false, reserve = 0) {
    const s = this.journal.state;
    const count = BigInt(s.captured);
    const age = now - s.oldest;
    this.metrics.peakPendingBytes = Math.max(this.metrics.peakPendingBytes, s.pendingBytes);
    this.metrics.peakRss = Math.max(this.metrics.peakRss, process.memoryUsage.rss());
    const flush = stop || s.closed || !!s.claim || age >= this.delay ||
      count - BigInt(s.reclaimed) >= BigInt(MAX_ROWS) || s.pendingBytes + reserve > DATA ||
      reserve > 4 * MiB || s.pendingBytes > 4 * MiB && count - BigInt(s.reclaimed) === 1n;
    if (!s.claim && ((stop && !s.closed) || (s.openBytes && (flush || count - BigInt(s.sealed) >= 256n ||
        s.openBytes >= MiB || now - s.opened >= 5000)))) await this.journal.seal(stop);
    if (!s.pendingBytes || !flush) return;
    this.metrics.maxAgeMs = Math.max(this.metrics.maxAgeMs, age);
    await this.publish();
    if (!this.journal.state.closed) this.metrics.activePacks++;
  }

  private async publish() {
    const journal = this.journal;
    const s = journal.state;
    const scope = journal.scope;
    let json = s.claim;
    if (!json || s.published !== s.sealed) {
      const first = String(BigInt(s.published) + 1n);
      const frames = await journal.frames(first, s.sealed, s.pendingBytes - s.openBytes);
      const start = performance.now();
      const { bytes, metadata } = await buildLivePack(scope, first, frames, this.level);
      this.metrics.encodeMs += performance.now() - start;
      const candidate = JSON.stringify(metadata);
      if (json && json !== candidate) throw new Error("Incompatible trial rebuild");
      if (!json) await journal.claim(s.sealed, candidate);
      json = candidate;
      await this.beforeUpload?.();
      await createObject(this.directory, this.path(metadata), bytes);
      const folder = await open(this.directory, "r");
      try { await folder.sync(); } finally { await folder.close(); }
    }
    const d = readDirectory(scope, json);
    if (d.last !== s.sealed || d.level !== this.level || BigInt(d.first) > BigInt(s.reclaimed) + 1n ||
        BigInt(s.reclaimed) >= BigInt(d.last)) throw new Error("Invalid trial recovery range");
    const verified = await this.verify(d);
    let pending = 0;
    for (const [i, meta] of verified.entries()) {
      if (BigInt(d.first) + BigInt(i) > BigInt(s.reclaimed)) pending += meta.bytes;
    }
    if (pending !== s.pendingBytes - s.openBytes) throw new Error("Trial cleanup size mismatch");
    if (s.published !== d.last) await journal.publish(d.first, d.last, json);
    if (s.confirmed !== d.last) await journal.confirm(d.first, json);
    await journal.reclaim(d.first, json, verified);
  }

  private async verify(d: LiveDirectory) {
    const start = performance.now();
    const stored = await this.reader(d, true)(0, d.bytes);
    const verified = await verifyLivePack(this.journal.scope, d, stored);
    for (const [i, row] of verified.entries()) {
      const meta = await this.journal.describe(String(BigInt(d.first) + BigInt(i)));
      if (meta.hash !== row.hash || meta.bytes !== row.bytes || meta.event !== row.event || meta.run !== row.run) {
        throw new Error("Trial source coverage mismatch");
      }
    }
    this.metrics.verifyMs += performance.now() - start;
    return verified;
  }

  // A resumed fixture cannot continue on an unverifiable catalog, even if Redis kept the prefix.
  async recover() {
    const { scope, state } = this.journal;
    let first = 1n;
    while (first <= BigInt(state.published)) {
      const json = await this.journal.published(String(first));
      const d = readDirectory(scope, json);
      if (BigInt(d.first) !== first || BigInt(d.last) > BigInt(state.published)) throw new Error("Trial recovery gap");
      if (state.claim && d.last === state.published && state.published === state.sealed) {
        // publish() verifies this object before repairing a receipt or finishing cleanup.
        if (json !== state.claim) throw new Error("Trial claim differs from catalog");
      } else {
        if (BigInt(d.last) > BigInt(state.confirmed)) throw new Error("Missing trial receipt");
        await this.journal.checkReceipt(d.first, json);
        await this.verify(d);
      }
      first = BigInt(d.last) + 1n;
    }
    if (state.claim) {
      if (state.openBytes) {
        await this.journal.frames(String(BigInt(state.sealed) + 1n), state.captured, state.openBytes);
      }
      await this.publish();
    } else if (state.pendingBytes) {
      await this.journal.frames(String(first), state.captured, state.pendingBytes);
    }
  }

  // Fixed snapshot for one bounded trace. Merge by the UI's stable time/ID order, including ties.
  async history(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const limit = 50;
    const candidates: LiveDirectory[] = [];
    const { scope, state } = this.journal;
    let first = 1n;
    const totals = { success: 0, failed: 0, cancelled: 0 };
    const recent: { row: LiveSummary; pack: LiveDirectory }[] = [];
    let objects = 0, storedBytes = 0, rawBytes = 0, indexBytes = 0, catalogBytes = 0;
    while (first <= BigInt(state.published)) {
      const json = await this.journal.published(String(first));
      const d = readDirectory(scope, json);
      if (BigInt(d.first) !== first || BigInt(d.last) > BigInt(state.published)) throw new Error("Trial catalog gap");
      first = BigInt(d.last) + 1n;
      objects++;
      storedBytes += d.bytes;
      catalogBytes += Buffer.byteLength(json);
      indexBytes += d.index.bytes;
      rawBytes += d.blocks.reduce((n, part) => n + part.rawBytes, 0);
      totals.success += d.totals.success;
      totals.failed += d.totals.failed;
      totals.cancelled += d.totals.cancelled;
      candidates.push(d);
    }
    candidates.sort((a, b) => b.startedMax.localeCompare(a.startedMax));
    for (const d of candidates) {
      signal?.throwIfAborted();
      if (recent.length === limit && recent[limit - 1].row.started_at > d.startedMax) break;
      const rows = await readLiveIndex(scope, d, this.reader(d));
      for (const row of rows) recent.push({ row, pack: d });
      recent.sort(({ row: a }, { row: b }) => b.started_at.localeCompare(a.started_at) || b.id.localeCompare(a.id));
      recent.length = Math.min(limit, recent.length);
    }
    const total = totals.success + totals.failed + totals.cancelled;
    const rows = recent.map(({ row, pack }) => ({ ...row, locator: { first: pack.first, summary: row } }));
    const groups = new Map<LiveDirectory, number[]>();
    for (const [i, { row, pack }] of recent.entries()) {
      if (i !== 0 && !row.deferredError) continue;
      const group = groups.get(pack);
      if (group) group.push(i);
      else groups.set(pack, [i]);
    }
    let detail: Awaited<ReturnType<typeof readLiveDetail>> | undefined;
    for (const [pack, indices] of groups) {
      await readLiveDetails(scope, pack, indices.map(i => recent[i].row), this.reader(pack), (resolved, index) => {
        const i = indices[index];
        rows[i].error_message = resolved.data.error_message;
        rows[i].deferredError = false;
        if (i === 0) detail = { ...resolved, result: resolved.result ? Buffer.from(resolved.result) : resolved.result };
      }, { signal, onBlock: (stored, decoded, reused) => {
        this.metrics.detailStoredBytes += stored;
        this.metrics.detailDecodedBytes += decoded;
        this.metrics.detailBlockReuses += reused;
      } });
    }
    signal?.throwIfAborted();
    return { rows, detail, totals, total, successRate: total ? totals.success / total : 0, objects, storedBytes,
      rawBytes, indexBytes, catalogBytes, watermark: state.published, lastPublishedAt: state.lastPublishedAt ?? null,
      pending: String(BigInt(state.captured) - BigInt(state.published)),
      complete: state.closed && state.captured === state.published && state.confirmed === state.published };
  }
}
