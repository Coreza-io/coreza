import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { v5 as uuidv5 } from "uuid";
import {
  type HistoryChunkInput, type HistoryEvent, isHistoryObject,
  MAX_HISTORY_CHUNK_BYTES, MAX_HISTORY_CHUNK_EVENTS, readHistoryEvent,
} from "./HistoryChunkBuilder";

export const historyFormats = ["json", "gzip", "dictionary", "dictionary-gzip"] as const;
export type HistoryFormat = typeof historyFormats[number];

export type EncodedHistoryChunk = Omit<HistoryChunkInput, "raw"> & {
  version: 1;
  id: string;
  format: HistoryFormat;
  logicalBytes: number;
  codecBytes: number;
  checksum: string;
  payload: Buffer;
};

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MAX_DICTIONARY_ENTRIES = 4096;
const MAX_DICTIONARY_NODES = 64 * 1024;
const MAX_DICTIONARY_BYTES = 2 * 1024 * 1024;
const MAX_CANDIDATE_BYTES = 64 * 1024;
const MIN_CANDIDATE_BYTES = 24;

type Candidate = { value: unknown; bytes: number; count: number; index?: number };

function dictionaryPayload(raw: Buffer): Buffer | undefined {
  const candidates = new Map<string, Candidate>();
  let trackedBytes = 0;
  let nodeCount = 0;
  const rows: Array<{ row: HistoryEvent; nodes: Array<{ name: string; value: unknown; candidate?: Candidate }> }> = [];
  for (const row of JSON.parse(raw.toString("utf8")) as HistoryEvent[]) {
    const entries = Object.entries(row.result.nodeResults);
    nodeCount += entries.length;
    if (nodeCount > MAX_DICTIONARY_NODES) return;
    const nodes = entries.map(([name, value]) => {
      // The exact serialized value is the key. No node-specific assumptions or hash collisions.
      const serialized = JSON.stringify(value);
      let candidate = candidates.get(serialized);
      if (candidate) {
        candidate.count++;
      } else {
        const bytes = Buffer.byteLength(serialized);
        if (bytes >= MIN_CANDIDATE_BYTES && bytes <= MAX_CANDIDATE_BYTES
          && candidates.size < MAX_DICTIONARY_ENTRIES && trackedBytes + bytes <= MAX_DICTIONARY_BYTES) {
          candidate = { value, bytes, count: 1 };
          candidates.set(serialized, candidate);
          trackedBytes += bytes;
        }
      }
      return { name, value, candidate };
    });
    rows.push({ row, nodes });
  }

  const values: unknown[] = [];
  for (const candidate of candidates.values()) {
    const index = values.length;
    if (candidate.count > 1 && (candidate.count - 1) * candidate.bytes > candidate.count * String(index).length + 1) {
      candidate.index = index;
      values.push(candidate.value);
    }
  }
  if (!values.length) return;

  // These tuples belong to the format, never to a user-supplied node result.
  try {
    const encoded = Buffer.from(JSON.stringify({
      values,
      rows: rows.map(({ row, nodes }) => ({
        ...row,
        result: {
          ...row.result,
          nodeResults: nodes.map(({ name, value, candidate }) => candidate?.index === undefined
            ? [name, 0, value] : [name, 1, candidate.index]),
        },
      })),
    }));
    if (encoded.length <= MAX_HISTORY_CHUNK_BYTES) return encoded;
  } catch (error) {
    // The extra envelope can exceed the encoder stack for an otherwise valid raw chunk.
    if (!(error instanceof RangeError)) throw error;
  }
}

function checksum(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function chunkId(
  { parentRunId, firstSequence, lastSequence }: Pick<HistoryChunkInput, "parentRunId" | "firstSequence" | "lastSequence">,
  format: HistoryFormat,
): string {
  return uuidv5(`backtest-history-chunk:v1:${format}:${firstSequence}:${lastSequence}`, parentRunId);
}

export async function encodeHistoryChunk(
  { raw, ...range }: HistoryChunkInput, requested: HistoryFormat,
): Promise<EncodedHistoryChunk> {
  const dictionary = requested === "dictionary" || requested === "dictionary-gzip"
    ? dictionaryPayload(raw) : undefined;
  const useDictionary = dictionary !== undefined && (requested === "dictionary-gzip" || dictionary.length < raw.length);
  const encoded = (useDictionary ? dictionary : undefined) ?? raw;
  const zipped = requested === "gzip" || requested === "dictionary-gzip"
    ? await compress(encoded) : undefined;
  let payload = raw;
  let format: HistoryFormat = "json";
  let codecBytes = raw.length;
  if (zipped && zipped.length < Math.min(encoded.length, raw.length)) {
    payload = zipped;
    format = useDictionary ? "dictionary-gzip" : "gzip";
    codecBytes = encoded.length;
  } else if (useDictionary && encoded.length < raw.length) {
    payload = encoded;
    format = "dictionary";
    codecBytes = encoded.length;
  }
  return {
    ...range,
    version: 1,
    id: chunkId(range, format),
    format,
    logicalBytes: raw.length,
    codecBytes,
    checksum: checksum(payload),
    payload,
  };
}

function decodeDictionary(value: unknown, logicalBytes: number): unknown[] {
  if (!isHistoryObject(value) || !Array.isArray(value.values) || !Array.isArray(value.rows)
    || value.values.length > MAX_DICTIONARY_ENTRIES || value.rows.length > MAX_HISTORY_CHUNK_EVENTS) {
    throw new Error("Invalid backtest history dictionary");
  }
  let dictionaryBytes = 0;
  const dictionary = value.values.map(entry => {
    const json = JSON.stringify(entry);
    const bytes = Buffer.byteLength(json);
    dictionaryBytes += bytes;
    if (bytes > MAX_CANDIDATE_BYTES || dictionaryBytes > MAX_DICTIONARY_BYTES) {
      throw new Error("Backtest history dictionary exceeds its byte limit");
    }
    return { json, bytes };
  });

  let restoredBytes = 2;
  let nodeCount = 0;
  const rows = value.rows.map((row, index) => {
    if (!isHistoryObject(row) || !isHistoryObject(row.result) || !Array.isArray(row.result.nodeResults)) {
      throw new Error("Invalid backtest history dictionary row");
    }
    nodeCount += row.result.nodeResults.length;
    if (nodeCount > MAX_DICTIONARY_NODES) throw new Error("Backtest history node count exceeds its limit");
    let referenceBytes = 0;
    const nodes: Record<string, unknown> = Object.create(null);
    for (const entry of row.result.nodeResults) {
      if (!Array.isArray(entry) || entry.length !== 3 || typeof entry[0] !== "string"
        || Object.hasOwn(nodes, entry[0])) {
        throw new Error("Invalid backtest history node entry");
      }
      const [name, tag, data] = entry;
      if (tag === 0) {
        nodes[name] = data;
        continue;
      }
      if (tag !== 1 || !Number.isSafeInteger(data) || data < 0 || data >= dictionary.length) {
        throw new Error("Invalid backtest history dictionary reference");
      }
      const target = dictionary[data];
      referenceBytes += target.bytes;
      if (restoredBytes + referenceBytes > logicalBytes) {
        throw new Error("Backtest history references exceed the logical size");
      }
      nodes[name] = JSON.parse(target.json);
    }
    const restored = { ...row, result: { ...row.result, nodeResults: { ...nodes } } };
    restoredBytes += Buffer.byteLength(JSON.stringify(restored)) + Number(index > 0);
    if (restoredBytes > logicalBytes) throw new Error("Backtest history logical size mismatch");
    return restored;
  });
  if (restoredBytes !== logicalBytes) throw new Error("Backtest history logical size mismatch");
  return rows;
}

export async function decodeHistoryChunk(chunk: EncodedHistoryChunk): Promise<HistoryEvent[]> {
  const { format, payload, codecBytes, logicalBytes, eventCount } = chunk;
  if (chunk.version !== 1 || !historyFormats.includes(format)
    || !Number.isSafeInteger(eventCount) || eventCount < 1 || eventCount > MAX_HISTORY_CHUNK_EVENTS
    || !Number.isSafeInteger(codecBytes) || codecBytes < 1 || codecBytes > MAX_HISTORY_CHUNK_BYTES
    || !Number.isSafeInteger(logicalBytes) || logicalBytes < 1 || logicalBytes > MAX_HISTORY_CHUNK_BYTES
    || payload.length > MAX_HISTORY_CHUNK_BYTES || checksum(payload) !== chunk.checksum
    || chunkId(chunk, format) !== chunk.id) {
    throw new Error("Invalid backtest history chunk");
  }

  const encoded = format === "gzip" || format === "dictionary-gzip"
    ? await decompress(payload, { maxOutputLength: codecBytes }) : payload;
  if (encoded.length !== codecBytes) throw new Error("Backtest history chunk size mismatch");
  const hasDictionary = format === "dictionary" || format === "dictionary-gzip";
  if (!hasDictionary && encoded.length !== logicalBytes) throw new Error("Backtest history logical size mismatch");
  const parsed: unknown = JSON.parse(utf8.decode(encoded));
  const rows = hasDictionary ? decodeDictionary(parsed, logicalBytes) : parsed;
  if (!Array.isArray(rows) || rows.length !== eventCount) throw new Error("Backtest history event count mismatch");
  let lastSequence = -1;
  return rows.map((value, index) => {
    const row = readHistoryEvent(value);
    const { backtestParentRunId, backtestBarSequence } = row.scope_snapshot;
    if (backtestParentRunId !== chunk.parentRunId || backtestBarSequence <= lastSequence
      || (index === 0 && backtestBarSequence !== chunk.firstSequence)
      || (index === rows.length - 1 && backtestBarSequence !== chunk.lastSequence)) {
      throw new Error("Backtest history sequence mismatch");
    }
    lastSequence = backtestBarSequence;
    return row;
  });
}
