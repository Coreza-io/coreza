import { createHash } from "node:crypto";
import { z } from "zod";
import { deriveEventIdentity, isCanonicalUuid, parseRedisEntryId } from "../eventIdentity";
import type { SourceBinding } from "../eventLedger";
import { isSourceBinding, protectedHistorySourceDigest } from "../protectedDelivery";

// Limits shared by the trial and opt-in paper comparison. A larger frame gets its own block.
export const MiB = 1024 * 1024;
export const MAX_FRAME = 8 * MiB;
const MAX_HEADER = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const sequence = z.string().refine(s =>
  /^[1-9][0-9]{0,18}$/.test(s) && BigInt(s) <= 9223372036854775807n);
export const timestamp = z.string().datetime({ precision: 3 }).refine(s =>
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);
export const terminal = z.enum(["success", "failed", "cancelled"]);
const count = z.number().int().nonnegative().max(2147483647);
export type LiveScope = Readonly<{
  source: SourceBinding; generation: string; sink: "linked-trial/v1" | "linked-runtime/v1" | "linked-shadow/v1";
}>;
const recordFormats = { "linked-trial/v1": "linked-full/v1", "linked-runtime/v1": "runtime-full/v1", "linked-shadow/v1": "shadow-full/v1" } as const;

export function scopeDigest(scope: LiveScope): string {
  const { source, generation, sink } = scope;
  if ((sink !== "linked-trial/v1" && sink !== "linked-runtime/v1" && sink !== "linked-shadow/v1") || !isSourceBinding(source) || !isCanonicalUuid(generation) ||
      generation === source.provenance.generation || generation === source.provenance.activation.reportingActivationId ||
      generation === source.authority.epoch) throw new Error("Invalid live history binding");
  const revision = source.provenance.activation.graphRevision;
  if (revision !== "0") sequence.parse(revision);
  return sha256(JSON.stringify([sink, generation, protectedHistorySourceDigest(source)]));
}

const outcome = z.object({
  entry: z.string().max(41), status: terminal, started_at: timestamp, completed_at: timestamp,
  node_count: count, edge_count: count, variable_revision: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
  error_message: z.string().max(MAX_HEADER).nullable(),
}).strict();

const header = outcome.extend({
  format: z.enum(["linked-full/v1", "runtime-full/v1", "shadow-full/v1"]), scope: digest, sequence, event: digest, run: z.string().uuid(),
  result: z.enum(["absent", "null", "json"]), bytes: z.number().int().min(0).max(MAX_FRAME), hash: digest,
}).strict();

export type LiveHeader = z.infer<typeof header>;
export type LiveOutcome = z.infer<typeof outcome> & { result?: Buffer | null };

function checkResult(data: LiveHeader, result: Buffer): void {
  if (data.started_at > data.completed_at || data.bytes !== result.length || sha256(result) !== data.hash ||
      (data.status === "success" && data.result !== "json") || (data.result === "json") !== (result.length > 0)) {
    throw new Error("Invalid live terminal result");
  }
  if (result.length) {
    const value: unknown = JSON.parse(utf8.decode(result));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid live result shape");
  }
}

// Only accept the already validated result bytes. Never rebuild FULL from parsed node outputs.
export function encodeLiveRecord(scope: LiveScope, slot: string, input: LiveOutcome, sqlRunId?: string): Buffer {
  const { result, ...fields } = input;
  const entry = parseRedisEntryId(fields.entry);
  if (!entry || (result != null && !Buffer.isBuffer(result)) || (result?.length ?? 0) > MAX_FRAME) {
    throw new Error("Invalid live artifact");
  }
  const { eventId, runId } = deriveEventIdentity(scope.source.provenance, entry);
  // Managed SQL runs have independent UUIDs. Keep them only in the comparison format.
  if (scope.sink === "linked-shadow/v1" ? !isCanonicalUuid(sqlRunId) : sqlRunId !== undefined) {
    throw new Error("Invalid shadow run binding");
  }
  const bytes = result ?? Buffer.alloc(0);
  const data = header.parse({
    ...outcome.parse(fields), format: recordFormats[scope.sink], scope: scopeDigest(scope), sequence: slot,
    event: eventId, run: sqlRunId ?? runId, result: result === undefined ? "absent" : result === null ? "null" : "json",
    bytes: bytes.length, hash: sha256(bytes),
  });
  checkResult(data, bytes);
  const meta = Buffer.from(JSON.stringify(data));
  if (meta.length > MAX_HEADER || 4 + meta.length + bytes.length > MAX_FRAME) throw new Error("Live frame too large");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(meta.length);
  return Buffer.concat([length, meta, bytes]);
}

export function readLiveRecord(scope: LiveScope, slot: string, block: Buffer, offset = 0) {
  const length = block.readUInt32BE(offset);
  const start = offset + 4 + length;
  if (!length || length > MAX_HEADER || start > block.length) throw new Error("Invalid live header length");
  const data = header.parse(JSON.parse(utf8.decode(block.subarray(offset + 4, start))));
  const end = start + data.bytes;
  const entry = parseRedisEntryId(data.entry);
  if (!entry || data.format !== recordFormats[scope.sink] || data.scope !== scopeDigest(scope) || data.sequence !== slot || end > block.length ||
      end - offset > MAX_FRAME) throw new Error("Invalid live frame binding");
  const identity = deriveEventIdentity(scope.source.provenance, entry);
  if (identity.eventId !== data.event || (scope.sink !== "linked-shadow/v1" && identity.runId !== data.run)) throw new Error("Invalid live source identity");
  const bytes = block.subarray(start, end);
  checkResult(data, bytes);
  return { data, end, result: data.result === "absent" ? undefined : data.result === "null" ? null : bytes };
}

export const summary = outcome.pick({ status: true, started_at: true, completed_at: true,
  node_count: true, edge_count: true }).extend({
  sequence, block: z.number().int().min(0).max(7), record: z.number().int().min(0).max(511),
  id: z.string().uuid(), workflow_id: z.string().uuid(), execution_id: z.string().uuid(),
  initiated_by: z.string().uuid(), error_message: z.string().max(256).nullable(), deferredError: z.boolean(),
  parent_run_id: z.null(), bar_symbol: z.null(), bar_time: z.null(), bar_index: z.null(),
  execution_mode: z.null(), bar_history: z.null(), elapsed_ms: z.null(),
}).strict();

export type LiveSummary = z.infer<typeof summary>;

export function summarize(scope: LiveScope, row: LiveHeader, block: number, record: number): LiveSummary {
  const activation = scope.source.provenance.activation;
  const deferredError = Buffer.byteLength(row.error_message ?? "") > 256;
  return {
    sequence: row.sequence, block, record, id: row.run, workflow_id: activation.workflowId,
    execution_id: activation.reportingActivationId, initiated_by: activation.tenantId,
    status: row.status, started_at: row.started_at, completed_at: row.completed_at,
    node_count: row.node_count, edge_count: row.edge_count, deferredError,
    error_message: deferredError ? null : row.error_message,
    parent_run_id: null, bar_symbol: null, bar_time: null, bar_index: null,
    execution_mode: null, bar_history: null, elapsed_ms: null,
  };
}
