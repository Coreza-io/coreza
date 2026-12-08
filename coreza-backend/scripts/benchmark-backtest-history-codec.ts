import { createReadStream } from "node:fs";
import {
  HistoryChunkBuilder, type HistoryChunkInput, MAX_HISTORY_CHUNK_BYTES, readHistoryEvent,
} from "../src/backtest/session/history/HistoryChunkBuilder";
import {
  decodeHistoryChunk, encodeHistoryChunk, historyFormats,
} from "../src/backtest/session/history/HistoryCodec";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

async function* readLines(path: string): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  let bytes = 0;
  for await (const buffer of createReadStream(path)) {
    let start = 0;
    while (start < buffer.length) {
      const newline = buffer.indexOf(10, start);
      const end = newline < 0 ? buffer.length : newline;
      const part = buffer.subarray(start, end);
      bytes += part.length;
      if (bytes > MAX_HISTORY_CHUNK_BYTES) throw new Error("Fixture line exceeds 8 MiB");
      if (part.length) parts.push(part);
      if (newline < 0) break;
      if (bytes) yield utf8.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes));
      parts = [];
      bytes = 0;
      start = newline + 1;
    }
  }
  if (bytes) yield utf8.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes));
}

async function main() {
  const [, , path, eventsArg = "512", mibArg = "2"] = process.argv;
  if (!path) throw new Error("Usage: tsx scripts/benchmark-backtest-history-codec.ts <fixture.ndjson> [events] [MiB]");

  const builder = new HistoryChunkBuilder(Number(eventsArg), Number(mibArg) * 1024 * 1024);
  const totals = Object.fromEntries(historyFormats.map(format => [format, {
    payloadBytes: 0, codecBytes: 0, encodeMs: 0, decodeMs: 0, formatCounts: {} as Record<string, number>,
  }]));
  const nodes = new Map<string, { outputs: number; bytes: number }>();
  const otherNodes = { outputs: 0, bytes: 0 };
  let logicalBytes = 0;
  let events = 0;
  let chunks = 0;
  let peakRssBytes = 0;
  let buildMs = 0;

  async function measure(chunk: HistoryChunkInput) {
    logicalBytes += chunk.raw.length;
    events += chunk.eventCount;
    chunks++;
    const raw = chunk.raw.toString("utf8");
    for (const format of historyFormats) {
      const total = totals[format];
      const encodeStart = performance.now();
      const encoded = await encodeHistoryChunk(chunk, format);
      total.encodeMs += performance.now() - encodeStart;
      const decodeStart = performance.now();
      const decoded = await decodeHistoryChunk(encoded);
      total.decodeMs += performance.now() - decodeStart;
      const restored = `[${decoded.map(row => JSON.stringify(row)).join(",")}]`;
      if (restored !== raw) throw new Error(`History round trip changed chunk ${chunk.firstSequence}`);
      total.payloadBytes += encoded.payload.length;
      total.codecBytes += encoded.codecBytes;
      total.formatCounts[encoded.format] = (total.formatCounts[encoded.format] ?? 0) + 1;
      peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
    }
  }

  for await (const line of readLines(path)) {
    if (!line.trim()) continue;
    const event = readHistoryEvent(JSON.parse(line));
    for (const [name, output] of Object.entries(event.result.nodeResults)) {
      let total = nodes.get(name);
      if (!total && nodes.size < 256) {
        total = { outputs: 0, bytes: 0 };
        nodes.set(name, total);
      }
      const metric = total ?? otherNodes;
      metric.outputs++;
      metric.bytes += Buffer.byteLength(JSON.stringify(output));
    }
    const startedAt = performance.now();
    const chunk = builder.append(event);
    buildMs += performance.now() - startedAt;
    if (chunk) await measure(chunk);
  }
  const startedAt = performance.now();
  const finalChunk = builder.flush();
  buildMs += performance.now() - startedAt;
  if (finalChunk) await measure(finalChunk);
  if (!events) throw new Error("Fixture contains no history events");

  console.log(JSON.stringify({
    events, chunks, logicalBytes, buildMs, peakSampledRssBytes: peakRssBytes,
    formats: totals, nodeOutputs: Object.fromEntries(nodes), otherNodes,
  }, null, 2));
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
