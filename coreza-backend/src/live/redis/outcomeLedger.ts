import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { compareRedisEntryIds, hasExactFields, isCanonicalUuid, parseRedisEntryId } from "../eventIdentity";
import type { ActivationRevision, Checkpoint, DeliveryRecord, EventClaim, EventOutcome, Fence, RedisEntryId, Sha256Digest } from "../eventLedger";
import { protectedHistorySourceDigest } from "../protectedDelivery";
import { readProtectedEnvelope } from "../protectedJson";
import type { DecodedActivationBootstrap } from "./activationBootstrap";
import { actualEventInput, MAX_ADMISSION_BYTES } from "./admissionClaim";
import { CHECKPOINT_ARTIFACT_VERSION, readVerifiedInlineArtifact } from "./inlineRecords";
import { decodeRecord, encodeRecord } from "./recordBytes";

export const OUTCOME_RECORD_LIMIT = 4;
export const OUTCOME_CHECKPOINT_LIMIT = 64 * 1024;
const OUTCOME_FULL_LIMIT = 128 * 1024;
const OUTCOME_FULL_VERSION = "live-full/v1";
export const OUTCOME_STATE_LIMIT = 4096;
export const OUTCOME_ROOT_LIMIT = 2 * 1024 * 1024;
export const EMPTY_OUTCOME_STATE = '{"revision":"1","checkpoint":"bootstrap"}';
export const EMPTY_OUTCOME_LEDGER = "[]";
export const OUTCOME_COMPLETION_RESERVE =
  4 * Math.ceil(OUTCOME_CHECKPOINT_LIMIT / 3) + 4 * Math.ceil(OUTCOME_FULL_LIMIT / 3) + 4096;

type Committed = Extract<DeliveryRecord, { kind: "committed" }>;
type InlineArtifact = Extract<Checkpoint["state"], { kind: "inline" }>;
type OutcomeOwner = Readonly<{ id: string; fence: Fence; expiresAtMs: number }>;
export type OutcomeState = Readonly<{
  revision: ActivationRevision;
  checkpoint: "bootstrap" | RedisEntryId;
  owner?: OutcomeOwner;
  block?: Readonly<{ entry: RedisEntryId; reason: "ack_unverified" | "interrupted_execution"; at: number }>;
}>;
export type OutcomeRecord = Readonly<{
  entry: RedisEntryId;
  raw: string;
  owner: string;
  fence: Fence;
  admittedAt: number;
  status: "executing" | "committed";
  completion?: Readonly<{ at: number; checkpoint: InlineArtifact; full: InlineArtifact | Sha256Digest }>;
  ackIntent?: Readonly<{ owner: string; at: number }>;
  ack?: Readonly<{ owner: string; at: number }>;
  publication?: Sha256Digest;
}>;
export type OutcomeLedger = Readonly<{ state: OutcomeState; records: readonly OutcomeRecord[];
  deliveries: readonly (Extract<DeliveryRecord, { kind: "executing" }> | Committed)[] }>;

function counter(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,31}$/.test(value) && !/[^0-9]/.test(value);
}

function time(value: unknown, limit = 8_640_000_000_000_000): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= limit
    && value <= 8_640_000_000_000_000;
}

function digest(value: unknown): value is Sha256Digest {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]+$/.test(value);
}

function artifact(version: string, content: object): InlineArtifact {
  const bytes = encodeRecord(content);
  return { kind: "inline", version, byteLength: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex") as Sha256Digest, base64: bytes.toString("base64") };
}

function syntheticCheckpoint(count: number, eventId: string | null, entry: RedisEntryId | null): Checkpoint & { state: InlineArtifact } {
  return { stateRevision: String(count + 1), variableRevision: "0", appliedThrough: entry,
    state: artifact(CHECKPOINT_ARTIFACT_VERSION, { version: 1, count, eventId }) };
}

export function supportsOutcomeBootstrap(bootstrap: DecodedActivationBootstrap): boolean {
  return isDeepStrictEqual(bootstrap.state.checkpoint, syntheticCheckpoint(0, null, null));
}

/** The only reducer in this slice is for an independently verified empty pinned graph. */
export function completeSyntheticEvent(claim: EventClaim, count: number, completedAt: number) {
  if (claim.input.kind !== "inline" || !time(completedAt) || completedAt < claim.admittedAtMs) return null;
  const original = readProtectedEnvelope(Buffer.from(claim.input.base64, "base64"));
  if (original.kind !== "valid" || !hasExactFields(original.envelope.payload.data, ["kind", "id"])) return null;
  const { tenantId, workflowId, reportingActivationId, workflowVersionId } = claim.delivery.source.provenance.activation;
  const { eventId, runId } = claim.identity;
  const entryId = claim.delivery.entryId;
  const checkpoint = syntheticCheckpoint(count, eventId, entryId);
  const payload = artifact(OUTCOME_FULL_VERSION, {
    version: OUTCOME_FULL_VERSION, tenantId, workflowId, activationId: reportingActivationId, workflowVersionId,
    sourceDigest: protectedHistorySourceDigest(claim.delivery.source), entryId, eventId, runId, status: "success",
    startedAt: new Date(claim.admittedAtMs).toISOString(), completedAt: new Date(completedAt).toISOString(),
    result: { success: true, data: { inputId: original.envelope.payload.data.id, processed: count }, nodeResults: {} },
    errorMessage: null, variableRevision: "0", nodes: [], edges: [], nodeClusters: [],
  });
  const history = { tenantId, runId, version: payload.version, digest: payload.digest };
  const outcome: EventOutcome = { version: "live-outcome/v1", status: "succeeded", checkpoint, actionIds: [],
    progress: { admittedOrDisposedThrough: entryId, appliedThrough: entryId },
    fullHistory: { kind: "pending", history, payload } };
  return { outcome, history, checkpoint, payload };
}

function readState(bytes: Buffer, writtenAt: number): OutcomeState | null {
  const value = decodeRecord(bytes, OUTCOME_STATE_LIMIT)?.value;
  if (!hasExactFields(value, ["revision", "checkpoint", "owner", "block"]) ||
      !counter(value.revision) || !hasExactFields(value.owner, ["id", "fence", "expiresAtMs"]) ||
      !isCanonicalUuid(value.owner.id) || !counter(value.owner.fence) || BigInt(value.owner.fence) > BigInt(value.revision) ||
      !time(value.owner.expiresAtMs) || value.owner.expiresAtMs - writtenAt > 30_000) return null;
  const checkpoint = value.checkpoint === "bootstrap" ? value.checkpoint : parseRedisEntryId(value.checkpoint);
  if (!checkpoint) return null;
  const block = value.block;
  if (block !== null && (!hasExactFields(block, ["entry", "reason", "at"]) || !parseRedisEntryId(block.entry) ||
      (block.reason !== "ack_unverified" && block.reason !== "interrupted_execution") || !time(block.at, writtenAt))) return null;
  const state: OutcomeState = { revision: value.revision as ActivationRevision, checkpoint, owner: { id: value.owner.id,
    fence: value.owner.fence as Fence, expiresAtMs: value.owner.expiresAtMs },
    ...(block && { block: { entry: parseRedisEntryId(block.entry)!, reason: block.reason, at: block.at } }) };
  return encodeOutcomeState(state).equals(bytes) ? state : null;
}

/** Reconstructs every retained record from exact input, predecessor and immutable artifacts. */
export function readOutcomeLedger(bootstrap: DecodedActivationBootstrap, stateBytes: Buffer,
  ledgerBytes: Buffer, writtenAt: number): OutcomeLedger | null {
  if (stateBytes.equals(Buffer.from(EMPTY_OUTCOME_STATE)) && ledgerBytes.equals(Buffer.from(EMPTY_OUTCOME_LEDGER))) {
    return { state: { revision: "1" as ActivationRevision, checkpoint: "bootstrap" }, records: [], deliveries: [] };
  }
  if (!supportsOutcomeBootstrap(bootstrap)) return null;
  const state = readState(stateBytes, writtenAt);
  const decoded = decodeRecord(ledgerBytes, OUTCOME_ROOT_LIMIT)?.value;
  if (!state?.owner || !Array.isArray(decoded) || decoded.length === 0 || decoded.length > OUTCOME_RECORD_LIMIT ||
      !encodeRecord(decoded).equals(ledgerBytes)) return null;
  const records: OutcomeRecord[] = [];
  const deliveries: OutcomeLedger["deliveries"][number][] = [];
  const source = bootstrap.state.source;
  let predecessor: Checkpoint = bootstrap.state.checkpoint;
  let previousEntry: RedisEntryId | null = null;
  for (const [index, candidate] of decoded.entries()) {
    const value: unknown = candidate;
    if (!hasExactFields(value, ["entry", "raw", "owner", "fence", "admittedAt", "status", "completion", "ackIntent", "ack", "publication"]) ||
        typeof value.raw !== "string" || value.raw.length > 4 * Math.ceil(MAX_ADMISSION_BYTES / 3) ||
        !isCanonicalUuid(value.owner) || !counter(value.fence) || !time(value.admittedAt, writtenAt)) return null;
    const entry = parseRedisEntryId(value.entry);
    if (!entry || (previousEntry && compareRedisEntryIds(previousEntry, entry) >= 0)) return null;
    const raw = Buffer.from(value.raw, "base64");
    const input = raw.toString("base64") === value.raw && actualEventInput(source, entry, raw);
    if (!input) return null;
    const owner = value.owner;
    const fence = value.fence as Fence;
    const previous = records[index - 1];
    if (previous && (BigInt(fence) <= BigInt(previous.fence) || value.admittedAt < (previous.ack?.at ?? Infinity))) return null;
    const claim: EventClaim = { ...input, predecessor, admittedBy: { source, ownerId: owner, fence }, admittedAtMs: value.admittedAt };
    const record = { entry, raw: value.raw, owner, fence, admittedAt: value.admittedAt };
    previousEntry = entry;
    if (value.status === "executing") {
      if (index !== decoded.length - 1 || value.completion !== null || value.ackIntent !== null || value.ack !== null || value.publication !== null) return null;
      records.push({ ...record, status: "executing" });
      deliveries.push({ kind: "executing", claim });
      continue;
    }
    const completion = value.completion;
    if (value.status !== "committed" || !hasExactFields(completion, ["at", "checkpoint", "full"]) ||
        !time(completion.at, writtenAt) || completion.at >= (index === decoded.length - 1 ? state.owner.expiresAtMs : Infinity)) return null;
    const complete = completeSyntheticEvent(claim, index + 1, completion.at);
    if (!complete || !isDeepStrictEqual(completion.checkpoint, complete.checkpoint.state)) return null;
    const publication = value.publication;
    if (publication !== null && (!digest(publication) || publication !== complete.payload.digest || value.ack === null)) return null;
    const outcome: EventOutcome = publication === null ? complete.outcome : { ...complete.outcome,
      fullHistory: { kind: "published", receipt: { history: complete.history, evidenceRef: complete.payload.digest } } };
    const full = completion.full;
    if (digest(full)) {
      if (publication !== full) return null;
    } else {
      if (!readVerifiedInlineArtifact(full, OUTCOME_FULL_VERSION, OUTCOME_FULL_LIMIT) || !isDeepStrictEqual(full, complete.payload)) return null;
    }
    const intent = value.ackIntent;
    if (intent !== null && (!hasExactFields(intent, ["owner", "at"]) || !isCanonicalUuid(intent.owner) ||
        !time(intent.at, writtenAt) || intent.at < completion.at)) return null;
    const ack = value.ack;
    let receipt: Committed["receipt"] = null;
    if (ack !== null) {
      if (!intent || !hasExactFields(ack, ["owner", "at"]) || ack.owner !== intent.owner || !time(ack.at, writtenAt) || ack.at < intent.at) return null;
      receipt = { owner: { source, ownerId: intent.owner, fence }, recordedAtMs: ack.at, evidence: { kind: "xack", acknowledged: 1 },
        target: { kind: "committed", delivery: claim.delivery, identity: claim.identity, outcomeVersion: outcome.version, history: complete.history } };
    } else if (index !== decoded.length - 1) return null;
    predecessor = complete.checkpoint;
    records.push({ ...record, status: "committed", completion: { at: completion.at, checkpoint: complete.checkpoint.state,
      full: digest(full) ? full : complete.payload }, ...(intent && { ackIntent: { owner: intent.owner, at: intent.at } }),
      ...(receipt && { ack: { owner: receipt.owner.ownerId, at: receipt.recordedAtMs } }),
      ...(digest(publication) && { publication }) });
    deliveries.push({ kind: "committed", claim, outcome, receipt });
  }
  const last = records[records.length - 1];
  if (last.owner !== state.owner.id || last.fence !== state.owner.fence ||
      state.checkpoint !== (predecessor.appliedThrough ?? "bootstrap") ||
      (state.block && (state.block.entry !== last.entry || last.ack || state.block.at < last.admittedAt)) ||
      !encodeOutcomeLedger(records).equals(ledgerBytes)) return null;
  return { state, records, deliveries };
}

export function encodeOutcomeLedger(records: readonly OutcomeRecord[]): Buffer {
  return encodeRecord(records.map(({ completion, ackIntent, ack, publication, ...record }) =>
    ({ ...record, completion: completion ?? null, ackIntent: ackIntent ?? null, ack: ack ?? null, publication: publication ?? null })));
}

export function encodeOutcomeState(state: OutcomeState): Buffer {
  return encodeRecord({ revision: state.revision, checkpoint: state.checkpoint, owner: state.owner ?? null, block: state.block ?? null });
}
