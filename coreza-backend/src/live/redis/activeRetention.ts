import { createHash } from "node:crypto";
import { decodeRetentionProjection, CONTROL_BYTES, MAX_CONTINUOUS_COUNT, MAX_ROWS, RETENTION_BYTES } from "../../../market-stream-service/ordered-source.cjs";
import { hasExactFields, isCanonicalUuid, parseRedisEntryId } from "../eventIdentity";
import type { RedisEntryId } from "../eventLedger";
import type { RetentionRows } from "./durableOwnershipWriter";
import { OUTCOME_STATE_LIMIT } from "./outcomeLedger";
import { encodeRecord } from "./recordBytes";

export type ActiveRetentionIntent = Readonly<{
  operation: string; control: string; bootstrap: string;
  oldProjection: string; maintenanceProjection: string; nextProjection: string;
  removed: number; sequence: number; batch: number; boundary: RedisEntryId;
  cutoffMs: number; preDisposed: number; preInventory: string; postInventory: string;
  oldState: string; preparedState: string; appliedState: string; finalState: string;
  oldLedger: string; newLedger: string;
}> & (Readonly<{ version: 1; anchorCheckpoint?: never }> | Readonly<{ version: 2; anchorCheckpoint: string }>);
export const retentionHash = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const bounded = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= limit;
const count = (value: unknown, minimum: number, maximum: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;

export function inventoryDigest(disposed: number, rows: RetentionRows["rows"]) {
  return retentionHash(encodeRecord({ disposed, rows: rows.map(row => [row.id, row.raw.length, retentionHash(row.raw)]) }));
}

export function readActiveRetentionIntent(bytes: Buffer, binding: string): ActiveRetentionIntent | null {
  if (bytes.length < 1 || bytes.length > 32 * 1024) return null;
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    const fields = ["version", "operation", "control", "bootstrap", "oldProjection", "maintenanceProjection",
      "nextProjection", "removed", "sequence", "batch", "boundary", "cutoffMs", "preDisposed", "preInventory", "postInventory",
      "oldState", "preparedState", "appliedState", "finalState", "oldLedger", "newLedger"] as const;
    if (!hasExactFields(value, fields) && !hasExactFields(value, [...fields, "anchorCheckpoint"])) return null;
    const version = value.version === 1 && !("anchorCheckpoint" in value) ? { version: 1 as const } :
      value.version === 2 && "anchorCheckpoint" in value && digest(value.anchorCheckpoint)
        ? { version: 2 as const, anchorCheckpoint: value.anchorCheckpoint } : null;
    if (!version || !isCanonicalUuid(value.operation) || !bounded(value.control, CONTROL_BYTES) ||
      !digest(value.bootstrap) || !bounded(value.oldProjection, RETENTION_BYTES) ||
      !bounded(value.maintenanceProjection, RETENTION_BYTES) || !bounded(value.nextProjection, RETENTION_BYTES) ||
      !count(value.removed, 1, MAX_CONTINUOUS_COUNT) || !count(value.sequence, 1, value.removed) ||
      !count(value.batch, 1, MAX_ROWS - 1) || !count(value.preDisposed, value.batch + 1, MAX_ROWS) ||
      !count(value.cutoffMs, 1, Number.MAX_SAFE_INTEGER) || !digest(value.preInventory) || !digest(value.postInventory) ||
      !bounded(value.oldState, OUTCOME_STATE_LIMIT) || !bounded(value.preparedState, OUTCOME_STATE_LIMIT) ||
      !bounded(value.appliedState, OUTCOME_STATE_LIMIT) || !bounded(value.finalState, OUTCOME_STATE_LIMIT) ||
      !digest(value.oldLedger) || !digest(value.newLedger) || value.oldLedger === value.newLedger) return null;
    const boundary = parseRedisEntryId(value.boundary);
    const old = decodeRetentionProjection(value.oldProjection, binding);
    const maintenance = decodeRetentionProjection(value.maintenanceProjection, binding);
    const next = decodeRetentionProjection(value.nextProjection, binding);
    if (!boundary || !old || !maintenance || !next || old.phase !== "ready" || next.phase !== "ready" ||
      maintenance.phase !== "maintenance" || maintenance.operation !== value.operation ||
      JSON.stringify({ ...old, phase: "maintenance", operation: value.operation }) !== value.maintenanceProjection ||
      next.sequence !== old.sequence + 1 || next.sequence !== value.sequence || next.removed !== value.removed ||
      next.removed !== old.removed + value.batch || next.maxDeletedEntryId !== old.maxDeletedEntryId) return null;
    const canonical: ActiveRetentionIntent = { ...version, operation: value.operation, control: value.control,
      bootstrap: value.bootstrap, oldProjection: value.oldProjection, maintenanceProjection: value.maintenanceProjection,
      nextProjection: value.nextProjection, removed: value.removed, sequence: value.sequence, batch: value.batch,
      boundary, cutoffMs: value.cutoffMs, preDisposed: value.preDisposed, preInventory: value.preInventory,
      postInventory: value.postInventory, oldState: value.oldState, preparedState: value.preparedState,
      appliedState: value.appliedState, finalState: value.finalState, oldLedger: value.oldLedger, newLedger: value.newLedger };
    return encodeRecord(canonical).equals(bytes) ? canonical : null;
  } catch { return null; }
}

export function retentionProjections(intent: ActiveRetentionIntent): readonly [string, string, string] {
  return [intent.oldProjection, intent.maintenanceProjection, intent.nextProjection];
}
