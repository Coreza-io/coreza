import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { validate as isUuid, v5 as uuidv5 } from "uuid";
import type { WorkflowExecutionResult } from "../../../engine/types";
import { serializeWorkflowRunResult } from "../../../utils/workflowRunResultContract";
import { historyBarId, MAX_HISTORY_ROW_BYTES, type BarRow } from "./HistorySink";
import { checkJournalNode, materializeJournalNode, type JournalNodeSnapshot } from "./JournalNodeSnapshot";

export const JOURNAL_VERSION = 1;
export const MAX_METADATA_BYTES = 4096;
export const SEGMENT_NAME = /^(0|[1-9]\d*)\.(open|sealed)$/;
export const CREATE_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type RunBinding = Readonly<{ runId: string; workflowId: string; userId: string }>;
export type JournalBinding = RunBinding & Readonly<{ version: 1; spoolId: string; generation: string }>;

export function journalUuid(value: unknown): value is string {
  return typeof value === "string" && value === value.toLowerCase() && isUuid(value);
}

export function journalObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function matchesMetadata(value: unknown, expected: Record<string, unknown>): boolean {
  return journalObject(value) && Object.keys(expected).every(key => value[key] === expected[key]);
}

export function decodeJournalJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch {
    // Parsing errors can quote the source, which may contain private node data.
    throw new Error("Invalid UTF-8 or JSON in backtest history journal");
  }
}

export function checkRow(row: unknown, binding: RunBinding, sequence: number): void {
  if (!journalObject(row) || !journalObject(row.result) || !journalObject(row.result.nodeResults)) {
    throw new Error(`Invalid backtest journal row at sequence ${sequence}`);
  }
  checkRowEnvelope(row, binding, sequence);
}

function checkRowEnvelope(row: unknown, binding: RunBinding, sequence: number): void {
  if (!journalObject(row) || !journalObject(row.scope_snapshot) || !journalObject(row.result)
    || !Array.isArray(row.result.executionOrder)
    || !journalObject(row.result.nodeOutcomes) || !journalObject(row.result.timing)
    || row.result.resultFinalized !== true || row.result.success !== (row.status === "success")
    || (row.status !== "success" && row.status !== "failed" && row.status !== "cancelled")
    || typeof row.started_at !== "string" || typeof row.completed_at !== "string"
    || (row.error_message !== null && typeof row.error_message !== "string")
    || row.initiated_by !== binding.userId || row.workflow_id !== binding.workflowId
    || row.scope_snapshot.backtestParentRunId !== binding.runId || row.scope_snapshot.backtestBarSequence !== sequence
    || !Number.isSafeInteger(row.scope_snapshot.backtestBarIndex)
    || typeof row.scope_snapshot.backtestBarSymbol !== "string" || typeof row.scope_snapshot.backtestBarTime !== "string"
    || row.id !== historyBarId(binding.runId, sequence)) {
    throw new Error(`Invalid backtest journal row at sequence ${sequence}`);
  }
}

export function journalSegmentId(generation: string, index: number): string {
  return uuidv5(`history-segment:${index}`, generation);
}

export function segmentFooter(
  binding: JournalBinding, segment: number, firstSequence: number, eventCount: number, bytes: number, sha256: string,
) {
  return {
    ...binding,
    segment,
    segmentId: journalSegmentId(binding.generation, segment),
    firstSequence,
    lastSequence: firstSequence + eventCount - 1,
    eventCount,
    bytes,
    sha256,
  };
}

export async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export async function writeFrames(file: FileHandle, frames: Buffer[]): Promise<void> {
  let remaining = frames;
  while (remaining.length) {
    let { bytesWritten } = await file.writev(remaining);
    if (!bytesWritten) throw new Error("Backtest journal append wrote zero bytes");
    let index = 0;
    while (index < remaining.length && bytesWritten >= remaining[index].length) {
      bytesWritten -= remaining[index++].length;
    }
    if (index === remaining.length) return;
    remaining = remaining.slice(index);
    if (bytesWritten) remaining[0] = remaining[0].subarray(bytesWritten);
  }
}

export async function replaceMetadata(directory: string, name: string, bytes: Buffer): Promise<void> {
  if (bytes.length > MAX_METADATA_BYTES) throw new Error("Backtest journal metadata exceeds its limit");
  const temporary = join(directory, `${name}.tmp`);
  const file = await open(temporary, CREATE_FILE, 0o600);
  try {
    await writeFrames(file, [bytes]);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, join(directory, name));
  await syncDirectory(directory);
}

export async function readJournalFile(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > maxBytes
      || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Invalid backtest journal file");
    }
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Truncated backtest journal file");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

export function readSegment(
  raw: Buffer, binding: JournalBinding, segment: number, firstSequence: number, sealed: boolean,
  onRow?: (row: Record<string, unknown>, sequence: number, endOffset: number) => void,
  onSeal?: (hash: string, recovered: boolean) => void,
): number {
  let offset = 0;
  let events = 0;
  while (offset < raw.length) {
    const end = raw.indexOf(10, offset);
    if (end < 0 && !sealed && raw.length - offset < MAX_HISTORY_ROW_BYTES) return events;
    if (end < 0 || end === offset || end - offset + 2 > MAX_HISTORY_ROW_BYTES) {
      throw new Error("Invalid frame in backtest history segment");
    }
    const value = decodeJournalJson(raw.subarray(offset, end));
    if (journalObject(value) && "segmentId" in value) {
      const hash = createHash("sha256").update(raw.subarray(0, offset)).digest("hex");
      if (!events || end + 1 !== raw.length || end - offset + 1 > MAX_METADATA_BYTES
        || !matchesMetadata(value, segmentFooter(binding, segment, firstSequence, events, offset, hash))) {
        throw new Error("Invalid backtest history segment footer or checksum");
      }
      onSeal?.(hash, value.recovered === true);
      return events;
    }
    checkRow(value, binding, firstSequence + events);
    onRow?.(value as Record<string, unknown>, firstSequence + events, end + 1);
    events++;
    offset = end + 1;
  }
  if (sealed) throw new Error("Missing backtest history segment footer");
  return events;
}

const encodedBrand: unique symbol = Symbol("encoded history row");
export type EncodedHistoryRow = Readonly<{ [encodedBrand]: true; bytes: number }>;
export type CapturedHistoryResult = Omit<WorkflowExecutionResult, "nodeResults"> & {
  nodeResults: Readonly<Record<string, JournalNodeSnapshot>>;
};

type BoundFrame = { frame: Buffer; binding: RunBinding; sequence: number; success: boolean };
const frames = new WeakMap<EncodedHistoryRow, BoundFrame>();

function bindFrame(frame: Buffer, row: unknown, captured: boolean): EncodedHistoryRow {
  if (!journalObject(row) || !journalObject(row.result) || !journalObject(row.scope_snapshot)
    || typeof row.workflow_id !== "string" || typeof row.initiated_by !== "string"
    || typeof row.scope_snapshot.backtestParentRunId !== "string"
    || typeof row.scope_snapshot.backtestBarSequence !== "number"
    || !Number.isSafeInteger(row.scope_snapshot.backtestBarSequence) || row.scope_snapshot.backtestBarSequence < 0) {
    throw new Error("Invalid backtest journal row metadata");
  }
  const binding = {
    runId: row.scope_snapshot.backtestParentRunId, workflowId: row.workflow_id, userId: row.initiated_by,
  };
  const sequence = row.scope_snapshot.backtestBarSequence;
  if (captured) checkRowEnvelope(row, binding, sequence);
  else checkRow(row, binding, sequence);
  return storeFrame(frame, binding, sequence, row.status === "success");
}

function storeFrame(frame: Buffer, binding: RunBinding, sequence: number, success: boolean): EncodedHistoryRow {
  const encoded: EncodedHistoryRow = Object.freeze({ [encodedBrand]: true as const, bytes: frame.length });
  const { runId, workflowId, userId } = binding;
  frames.set(encoded, { frame, binding: { runId, workflowId, userId }, sequence, success });
  return encoded;
}

export function takeJournalFrame(row: EncodedHistoryRow, binding: RunBinding, sequence: number): BoundFrame {
  const bound = frames.get(row);
  if (!bound || bound.sequence !== sequence || bound.binding.runId !== binding.runId
    || bound.binding.workflowId !== binding.workflowId || bound.binding.userId !== binding.userId) {
    throw new Error(`Invalid backtest journal row at sequence ${sequence}`);
  }
  frames.delete(row);
  return bound;
}

function journalRowJson(row: BarRow): string {
  // Keep the original wrapper depth for the native serializer's deep-output handling.
  return JSON.stringify({ p_rows: [row] }).slice('{"p_rows":['.length, -2);
}

export function encodeJournalRow(row: BarRow): EncodedHistoryRow {
  return encodeMaterializedFrame(journalRowJson(row));
}

function encodeMaterializedFrame(json: string): EncodedHistoryRow {
  if (json.length + 2 > MAX_HISTORY_ROW_BYTES
    || (json.length * 3 + 2 > MAX_HISTORY_ROW_BYTES && Buffer.byteLength(json) + 2 > MAX_HISTORY_ROW_BYTES)) {
    throw new Error("Backtest journal row exceeds the 8 MiB history envelope");
  }
  return bindFrame(Buffer.from(`${json}\n`), JSON.parse(json), false);
}

/** Reuse one sealed-segment validation when replaying exact benchmark frames. */
export function readSealedReplayFrames(raw: Buffer, binding: JournalBinding, segment: number, firstSequence: number) {
  const rows: EncodedHistoryRow[] = [];
  let offset = 0;
  readSegment(raw, binding, segment, firstSequence, true, (row, sequence, end) => {
    rows.push(storeFrame(Buffer.from(raw.subarray(offset, end)), binding, sequence, row.status === "success"));
    offset = end;
  });
  return { rows, bytes: offset };
}

export function encodeCapturedJournalRow(
  row: Omit<BarRow, "result">, result: CapturedHistoryResult,
): EncodedHistoryRow {
  const { error_message, ...fields } = row;
  const { success, resultFinalized, nodeResults, ...resultFields } = result;
  const entries = Object.entries(nodeResults);
  let useReference = false;
  for (const [, snapshot] of entries) {
    checkJournalNode(snapshot);
    useReference ||= snapshot.referenceEncoding;
  }

  let shell: string | undefined;
  if (!useReference) {
    try {
      shell = journalRowJson({ ...fields, result: { success, resultFinalized, nodeResults: null, ...resultFields },
        error_message } as BarRow);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  if (shell !== undefined) {
    const encoded = spliceJournalNodes(shell, entries);
    if (encoded) return encoded;
  }

  const materialized: WorkflowExecutionResult = {
    ...result, nodeResults: Object.fromEntries(entries.map(([id, snapshot]) => [id, materializeJournalNode(snapshot)])),
  };
  let json: string;
  try {
    json = journalRowJson({ ...fields, result: materialized, error_message } as BarRow);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // Preserve the legacy deep-output diagnostics and rejection behavior.
    json = journalRowJson({ ...fields, result: serializeWorkflowRunResult(materialized), error_message } as BarRow);
  }
  return encodeMaterializedFrame(json);
}

function spliceJournalNodes(shell: string, entries: [string, JournalNodeSnapshot][]): EncodedHistoryRow | undefined {
  const marker = ',"nodeResults":null,"executionOrder":';
  const slot = shell.indexOf(marker);
  if (slot < 0 || slot !== shell.lastIndexOf(marker)) return;
  const metadata: unknown = JSON.parse(shell);
  if (!journalObject(metadata) || !journalObject(metadata.result) || metadata.result.nodeResults !== null) return;

  const offset = slot + ',"nodeResults":'.length;
  const prefix = shell.slice(0, offset);
  const suffix = shell.slice(offset + "null".length);
  const parts = [prefix, "{"];
  // Reserve two bytes for the braces and two for the legacy row size limit.
  let bytes = Buffer.byteLength(prefix) + Buffer.byteLength(suffix) + 4;
  if (bytes > MAX_HISTORY_ROW_BYTES) throw new Error("Backtest journal row exceeds the 8 MiB history envelope");
  for (const [id, snapshot] of entries) {
    const key = JSON.stringify(id);
    const separator = parts.length > 2 ? "," : "";
    bytes += Buffer.byteLength(key) + separator.length + 1 + snapshot.bytes;
    if (bytes > MAX_HISTORY_ROW_BYTES) throw new Error("Backtest journal row exceeds the 8 MiB history envelope");
    parts.push(separator, key, ":", snapshot.json);
  }
  parts.push("}", suffix, "\n");
  // Validate the serialized metadata separately. The checked snapshot map is
  // the sole source of the nodeResults encoded into the actual frame.
  return bindFrame(Buffer.from(parts.join("")), metadata, true);
}
