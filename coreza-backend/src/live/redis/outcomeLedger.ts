import { readJournalHandoff, type JournalReservation, type JournalReceipt } from "../history/JournalHandoff";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isNodeResult } from "../../contracts/nodeResult";
import { isPersistentVariableEdit } from "../../variables/contract";
import { compareRedisEntryIds, deriveEventIdentity, hasExactFields, isCanonicalUuid, parseRedisEntryId } from "../eventIdentity";
import type { ActivationRevision, Checkpoint, DeliveryRecord, EventClaim, EventOutcome, Fence, RedisEntryId, Sha256Digest, SourceBinding } from "../eventLedger";
import { deriveOrderAction, deriveOrderAttemptId, FINANCIAL_REJECTIONS, isOrderAlias, type FinancialNoEffect, type FinancialOutcomeEffect } from "../orderIdentity";
import { protectedHistorySourceDigest } from "../protectedDelivery";
import { isJsonObject, readProtectedEnvelope, readProtectedJson } from "../protectedJson";
import { STATEFUL_OUTCOME_VERSION, readProtectedStateSections, validProtectedSuccessor, type ProtectedStateSection } from "../protectedOutcomeState";
import type { DecodedActivationBootstrap } from "./activationBootstrap";
import { actualEventInput, MAX_ADMISSION_BYTES } from "./admissionClaim";
import { CHECKPOINT_ARTIFACT_VERSION, prepareEventInput, readVerifiedInlineArtifact } from "./inlineRecords";
import { decodeRecord, encodeRecord } from "./recordBytes";
import { MAX_ROWS, MAX_CONTINUOUS_COUNT, ORDERED_LEASE_MS, ISOLATED_FINANCIAL_LEASE_MS } from "../../../market-stream-service/ordered-source.cjs";

export const OUTCOME_RECORD_LIMIT = 4;
/** One execution budget for every protected event, independent of node type. */
export const OUTCOME_INVOCATION_LIMIT = 64;
export const OUTCOME_CHECKPOINT_LIMIT = 64 * 1024;
export const OUTCOME_FULL_LIMIT = 128 * 1024;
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
  block?: Readonly<{ entry: RedisEntryId; reason: "ack_unverified" | "interrupted_execution"; at: number }> |
    Readonly<{ entry: RedisEntryId; reason: "source_gap"; at: number; rawDigest: Sha256Digest; byteLength: number }>;
  trim?: Readonly<{ phase: "intent" | "confirmed"; count: number; before: number; boundary: RedisEntryId; lastRemoved: RedisEntryId }>;
  maintenance?: Readonly<{ operation: string; sequence: number }>;
}>;
export type OutcomeRecord = Readonly<{
  entry: RedisEntryId;
  raw: string;
  owner: string;
  fence: Fence;
  admittedAt: number;
  status: "executing" | "committed";
  graph?: Sha256Digest;
  financialNode?: string;
  journalReservation?: JournalReservation;
  journalReceipt?: JournalReceipt;
  completion?: Readonly<{ at: number; checkpoint: InlineArtifact; full: InlineArtifact | Sha256Digest; failed?: boolean; effect?: FinancialOutcomeEffect; noEffect?: FinancialNoEffect }>;
  ackIntent?: Readonly<{ owner: string; at: number }>;
  ack?: Readonly<{ owner: string; at: number }>;
  publication?: Sha256Digest;
}>;
type CompactedOutcome = Readonly<{ entry: RedisEntryId; raw: string; fence: Fence; owner: string; at: number; publication: Sha256Digest; witness?: Sha256Digest }>;
export type OutcomeAnchor = Readonly<{
  sequence: number; count: number; lastRemoved: RedisEntryId; fence: Fence; owner: string; at: number;
  source: Sha256Digest; digest: Sha256Digest; checkpoint: Checkpoint;
}>;
type OutcomePrefix = Readonly<{ entries: readonly CompactedOutcome[]; checkpoint: Checkpoint; anchor?: OutcomeAnchor }>;
export type OutcomeLedger = Readonly<{ state: OutcomeState; records: readonly OutcomeRecord[];
  deliveries: readonly (Extract<DeliveryRecord, { kind: "executing" }> | Committed)[]; prefix?: OutcomePrefix }>;

/** Only a committed outcome with the corresponding durable block can be reaffirmed. */
export function blockedCommittedOutcome(ledger: OutcomeLedger): Committed | null {
  const last = ledger.records.at(-1);
  const delivery = ledger.deliveries.at(-1);
  const block = ledger.state.block;
  if (!last || delivery?.kind !== "committed" || !block) return null;
  return ((block.reason === "ack_unverified" && block.entry === last.entry && !delivery.receipt) ||
    (block.reason === "source_gap" && !!delivery.receipt)) ? delivery : null;
}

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

export function outcomeGraphDigest({ nodes, edges, nodeClusters }: { nodes: unknown; edges: unknown; nodeClusters: unknown }): Sha256Digest {
  return createHash("sha256").update(encodeRecord({ nodes, edges, nodeClusters })).digest("hex") as Sha256Digest;
}

export function outcomeInput(source: SourceBinding, entryId: RedisEntryId, raw: Buffer, workflow: boolean) {
  if (!workflow) return actualEventInput(source, entryId, raw);
  if (!raw.length || raw.length > MAX_ADMISSION_BYTES) return null;
  const { streamKey, consumerGroup } = source.provenance;
  const prepared = prepareEventInput(source, { entryId, streamKey, consumerGroup, authority: source.authority }, raw);
  return prepared.kind === "valid" ? prepared.input : null;
}

function syntheticCheckpoint(count: number, eventId: string | null, entry: RedisEntryId | null): Checkpoint & { state: InlineArtifact } {
  return { stateRevision: String(count + 1), variableRevision: "0", appliedThrough: entry,
    state: artifact(CHECKPOINT_ARTIFACT_VERSION, { version: 1, count, eventId }) };
}

// A nonzero variable revision requires the matching RAM overlay. Variable values stay out of the wire.
function eventCheckpoint(source: SourceBinding, count: number, entry: RedisEntryId, graph: Sha256Digest | undefined,
  variableRevision: string, stateful?: { predecessor: Sha256Digest; sections: readonly ProtectedStateSection[] }): Checkpoint & { state: InlineArtifact } {
  const { eventId } = deriveEventIdentity(source.provenance, entry);
  if (stateful) {
    const stateRevision = String(count + 1);
    return { stateRevision, variableRevision, appliedThrough: entry,
      state: artifact(CHECKPOINT_ARTIFACT_VERSION, { version: STATEFUL_OUTCOME_VERSION, count, eventId, entry, graph,
        source: protectedHistorySourceDigest(source), predecessor: stateful.predecessor, stateRevision,
        variableRevision, sections: stateful.sections }) };
  }
  if (variableRevision === "0") return syntheticCheckpoint(count, eventId, entry);
  return { stateRevision: String(count + 1), variableRevision, appliedThrough: entry,
    state: artifact(CHECKPOINT_ARTIFACT_VERSION, { version: 2, count, eventId, entry, graph,
      source: protectedHistorySourceDigest(source), variableRevision }) };
}

function statefulContents(data: unknown) {
  const fields = ["version", "count", "eventId", "entry", "graph", "source", "predecessor", "stateRevision",
    "variableRevision", "sections"] as const;
  if (!hasExactFields(data, fields) || data.version !== STATEFUL_OUTCOME_VERSION || !digest(data.predecessor)) return null;
  const sections = readProtectedStateSections(data.sections);
  return sections && { predecessor: data.predecessor, sections };
}

/** Revision metadata binds the RAM-only overlay, not a Loop cursor or registry.
 * Use the already-recorded real invocation order, including repeated writes. */
function matchesVariableWrites(nodes: unknown, nodeResults: unknown, executionOrder: unknown, advance: bigint): boolean {
  if (!Array.isArray(nodes)) return false;
  const writers = new Set(nodes.filter(node => node && typeof node.id === "string" && isPersistentVariableEdit(node)).map(node => node.id));
  if (!writers.size) return advance === 0n;
  if (!nodeResults || typeof nodeResults !== "object" || Array.isArray(nodeResults) ||
      !Array.isArray(executionOrder) || executionOrder.length > OUTCOME_INVOCATION_LIMIT + 1) return false;
  let writes = 0;
  for (const id of executionOrder) {
    if (typeof id !== "string") return false;
    if (!writers.has(id)) continue;
    const result: unknown = Object.getOwnPropertyDescriptor(nodeResults, id)?.value;
    if (!isNodeResult(result) || result.status !== "success") return false;
    writes++;
  }
  return advance === BigInt(writes);
}

function readEventCheckpoint(source: SourceBinding, count: number, entry: RedisEntryId, graph: Sha256Digest | undefined,
  state: unknown) {
  const verified = readVerifiedInlineArtifact(state, CHECKPOINT_ARTIFACT_VERSION, OUTCOME_CHECKPOINT_LIMIT);
  if (!verified) return null;
  const data = decodeRecord(verified.bytes, OUTCOME_CHECKPOINT_LIMIT)?.value;
  if (!data || typeof data !== "object" || !("version" in data)) return null;
  const stateful = statefulContents(data);
  if (stateful) {
    if (!graph || !readProtectedJson(verified.bytes, { maxBytes: OUTCOME_CHECKPOINT_LIMIT }) ||
        stateful.sections.some(section => ((section.kind === "ema" || section.kind === "indicator") && section.state.observedBars > count) ||
          (section.kind === "window" && section.bars.length > count))) return null;
  } else if (data.version !== 1 && data.version !== 2) return null;
  const revision = "variableRevision" in data ? data.variableRevision : "0";
  if (revision !== "0" && (!graph || !counter(revision) || BigInt(revision) > BigInt(count) * BigInt(OUTCOME_INVOCATION_LIMIT))) return null;
  const checkpoint = eventCheckpoint(source, count, entry, graph, revision, stateful ?? undefined);
  return isDeepStrictEqual(state, checkpoint.state) ? { checkpoint, stateful } : null;
}

/** Validate the predecessor before distinguishing stateless progress from protected state. */
export function readOutcomeCheckpoint(checkpoint: Checkpoint, source: SourceBinding, graph: Sha256Digest) {
  if (checkpoint.appliedThrough === null) {
    return isOutcomeBootstrapCheckpoint(checkpoint) ? { checkpoint, stateful: null } : null;
  }
  const entry = parseRedisEntryId(checkpoint.appliedThrough);
  const count = Number(checkpoint.stateRevision) - 1;
  if (!entry || !Number.isSafeInteger(count) || count < 1 || count > MAX_CONTINUOUS_COUNT ||
      checkpoint.state.kind !== "inline") return null;
  const decoded = readEventCheckpoint(source, count, entry, graph, checkpoint.state);
  return decoded && isDeepStrictEqual(checkpoint, decoded.checkpoint) ? decoded : null;
}

export function readStatefulOutcomeCheckpoint(checkpoint: Checkpoint, source: SourceBinding, graph: Sha256Digest) {
  return readOutcomeCheckpoint(checkpoint, source, graph)?.stateful ?? null;
}

export function outcomeBootstrapCheckpoint(): Checkpoint {
  return syntheticCheckpoint(0, null, null);
}

export function isOutcomeBootstrapCheckpoint(checkpoint: Checkpoint): boolean {
  return isDeepStrictEqual(checkpoint, outcomeBootstrapCheckpoint());
}

export function supportsOutcomeBootstrap(bootstrap: DecodedActivationBootstrap): boolean {
  return isOutcomeBootstrapCheckpoint(bootstrap.state.checkpoint);
}

function readAnchor(value: unknown, source: SourceBinding, writtenAt: number, graph?: Sha256Digest): OutcomeAnchor | null {
  if (!hasExactFields(value, ["sequence", "count", "lastRemoved", "fence", "owner", "at", "source", "digest", "checkpoint"]) ||
      typeof value.sequence !== "number" || !Number.isSafeInteger(value.sequence) || value.sequence < 1 ||
      typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.sequence > value.count ||
      value.count < 1 || value.count > MAX_CONTINUOUS_COUNT || !counter(value.fence) ||
      !isCanonicalUuid(value.owner) || !time(value.at, writtenAt) ||
      !digest(value.source) || value.source !== protectedHistorySourceDigest(source) || !digest(value.digest)) return null;
  const entry = parseRedisEntryId(value.lastRemoved);
  const checkpoint = value.checkpoint;
  if (!entry || !hasExactFields(checkpoint, ["stateRevision", "variableRevision", "appliedThrough", "state"])) return null;
  const expected = readEventCheckpoint(source, value.count, entry, graph, checkpoint.state)?.checkpoint;
  if (!expected || !isDeepStrictEqual(checkpoint, expected)) return null;
  return { sequence: value.sequence, count: value.count, lastRemoved: entry, fence: value.fence as Fence, owner: value.owner, at: value.at,
    source: value.source, digest: value.digest, checkpoint: expected };
}

function readPrefix(input: unknown, checkpoint: unknown, source: SourceBinding, writtenAt: number, graph?: Sha256Digest,
  anchor?: OutcomeAnchor, continuous = false): OutcomePrefix | null {
  if (!Array.isArray(input) || (!input.length && !anchor) || input.length >= MAX_ROWS ||
      (anchor?.count ?? 0) + input.length > MAX_CONTINUOUS_COUNT) return null;
  const entries: CompactedOutcome[] = [];
  for (const value of input as unknown[]) {
    if (!hasExactFields(value, ["entry", "raw", "fence", "owner", "at", "publication", ...(continuous ? ["witness"] : [])]) ||
        (continuous && !digest(value.witness)) || typeof value.raw !== "string" ||
        value.raw.length > 4 * Math.ceil(MAX_ADMISSION_BYTES / 3) || !counter(value.fence) || !isCanonicalUuid(value.owner) ||
        !time(value.at, writtenAt) || !digest(value.publication)) return null;
    const entry = parseRedisEntryId(value.entry);
    const previous = entries[entries.length - 1];
    const last = previous?.entry ?? anchor?.lastRemoved;
    const fence = previous?.fence ?? anchor?.fence;
    const at = previous?.at ?? anchor?.at;
    if (!entry || (last && compareRedisEntryIds(last, entry) >= 0) ||
      (fence && BigInt(value.fence) <= BigInt(fence)) || (at !== undefined && value.at < at)) return null;
    const raw = Buffer.from(value.raw, "base64");
    if (raw.toString("base64") !== value.raw || !outcomeInput(source, entry, raw, true)) return null;
    entries.push({ entry, raw: value.raw, fence: value.fence as Fence, owner: value.owner, at: value.at, publication: value.publication,
      ...(continuous && digest(value.witness) && { witness: value.witness }) });
  }
  const last = entries[entries.length - 1]?.entry ?? anchor?.lastRemoved;
  if (!last || !hasExactFields(checkpoint, ["stateRevision", "variableRevision", "appliedThrough", "state"])) return null;
  const decoded = readEventCheckpoint(source, (anchor?.count ?? 0) + entries.length, last, graph, checkpoint.state);
  const expected = decoded?.checkpoint;
  if (anchor && !entries.length && !isDeepStrictEqual(expected, anchor.checkpoint)) return null;
  if (decoded && graph && anchor && entries.length) {
    const prior = readStatefulOutcomeCheckpoint(anchor.checkpoint, source, graph);
    const next = decoded.stateful;
    if (!!prior !== !!next ||
        (next && entries.length === 1 && (next.predecessor !== anchor.checkpoint.state.digest ||
          !validProtectedSuccessor(prior?.sections, next.sections)))) return null;
  }
  return expected && isDeepStrictEqual(checkpoint, expected) ? { entries, checkpoint: expected, ...(anchor && { anchor }) } : null;
}

/** Absolute position; retained physical rows and witness ordinals are different. */
export function outcomeOrdinalBase(ledger: Pick<OutcomeLedger, "prefix">): number {
  return (ledger.prefix?.anchor?.count ?? 0) + (ledger.prefix?.entries.length ?? 0);
}

/** Candidate only: no deletion, journal confirmation or execution permission. */
export function candidateOutcomeAnchor(ledger: OutcomeLedger, source: SourceBinding): OutcomeAnchor | null {
  const prefix = ledger.prefix;
  const last = prefix?.entries[prefix.entries.length - 1];
  if (!prefix || !last || ledger.state.block || ledger.state.trim || ledger.state.maintenance ||
      !ledger.records.length || ledger.records.some(record => !record.ack || !record.publication ||
        typeof record.completion?.full !== "string")) return null;
  const count = outcomeOrdinalBase(ledger);
  const binding = protectedHistorySourceDigest(source);
  if (!digest(binding) || !Number.isSafeInteger(count) || count < 1 || count > MAX_CONTINUOUS_COUNT ||
      (prefix.anchor && prefix.anchor.source !== binding) || prefix.checkpoint.appliedThrough !== last.entry) return null;
  const hash = createHash("sha256").update(encodeRecord({
    domain: "coreza/live/removed-prefix/v1", source: binding,
    previous: prefix.anchor?.digest ?? null, previousCount: prefix.anchor?.count ?? 0,
    entries: prefix.entries.map(row => ({ entry: row.entry, rawDigest: createHash("sha256")
      .update(Buffer.from(row.raw, "base64")).digest("hex"), fence: row.fence,
      owner: row.owner, at: row.at, publication: row.publication, witness: row.witness })),
    checkpoint: prefix.checkpoint.state.digest,
  })).digest("hex") as Sha256Digest;
  return { sequence: (prefix.anchor?.sequence ?? 0) + 1, count, lastRemoved: last.entry, fence: last.fence, owner: last.owner, at: last.at,
    source: binding, digest: hash, checkpoint: prefix.checkpoint };
}

export function outcomeDisposed(ledger: OutcomeLedger) {
  return [...(ledger.prefix?.entries ?? []), ...ledger.records.filter(record => record.ack)];
}

export function compactOutcomePrefix(ledger: OutcomeLedger, witnesses?: readonly Sha256Digest[]) {
  if (ledger.state.block || ledger.records.length < 2 || ledger.records.some(record => !record.ack ||
      !record.publication || typeof record.completion?.full !== "string")) return null;
  const count = ledger.records.length - 1;
  if (witnesses && (witnesses.length !== count || !witnesses.every(digest))) return null;
  const anchor = ledger.deliveries[count - 1];
  if (anchor.kind !== "committed") return null;
  const entries = [...(ledger.prefix?.entries ?? [])];
  for (const [index, record] of ledger.records.slice(0, count).entries()) {
    if (!record.ack || !record.publication) return null;
    entries.push({ entry: record.entry, raw: record.raw, fence: record.fence, owner: record.ack.owner,
      at: record.ack.at, publication: record.publication, ...(witnesses && { witness: witnesses[index] }) });
  }
  if (entries.length >= MAX_ROWS) return null;
  return { entries, checkpoint: anchor.outcome.checkpoint, ...(ledger.prefix?.anchor && { anchor: ledger.prefix.anchor }) };
}

/** Keeps the empty pinned graph diagnostic distinct from a shared-engine result. */
export function completeSyntheticEvent(claim: EventClaim, count: number, completedAt: number) {
  if (claim.input.kind !== "inline" || !time(completedAt) || completedAt < claim.admittedAtMs) return null;
  const original = readProtectedEnvelope(Buffer.from(claim.input.base64, "base64"));
  if (original.kind !== "valid" || !hasExactFields(original.envelope.payload.data, ["kind", "id"])) return null;
  return completeOutcome(claim, count, completedAt, { success: true,
    data: { inputId: original.envelope.payload.data.id, processed: count }, nodeResults: {} },
    { nodes: [], edges: [], nodeClusters: [] });
}

function readFinancialEffect(claim: EventClaim, nodeId: string, effect: unknown, result: unknown): FinancialOutcomeEffect | null {
  if (!hasExactFields(effect, ["nodeId", "actionId", "fingerprint", "attemptId", "attemptWitness", "financialRevision", "financialRootDigest"]) ||
      effect.nodeId !== nodeId || !digest(effect.actionId) || !digest(effect.fingerprint) ||
      !digest(effect.attemptId) || !digest(effect.attemptWitness) || !counter(effect.financialRevision) || !digest(effect.financialRootDigest)) return null;
  const action = deriveOrderAction(claim.identity.eventId, { nodeId, invocationPath: [], effectSlot: 0 });
  if (String(action.actionId) !== String(effect.actionId) || effect.attemptId !== deriveOrderAttemptId(action.actionId) ||
      !result || typeof result !== "object" ||
      !("success" in result) || result.success !== true || !("executionOrder" in result) ||
      !Array.isArray(result.executionOrder) || result.executionOrder.filter(id => id === nodeId).length !== 1 ||
      !("nodeResults" in result)) return null;
  const results = result.nodeResults;
  if (!results || typeof results !== "object" || Array.isArray(results)) return null;
  const node = (results as Record<string, unknown>)[nodeId];
  if (!isNodeResult(node) || node.status !== "success" || !hasExactFields(node.data, ["status", "actionId", "clientOrderId", "attemptId"]) ||
      node.data.status !== "simulated_submission" || node.data.actionId !== action.actionId ||
      node.data.clientOrderId !== "synthetic-" + action.actionId || node.data.attemptId !== effect.attemptId) return null;
  return { nodeId, actionId: action.actionId, fingerprint: effect.fingerprint, attemptId: effect.attemptId,
    attemptWitness: effect.attemptWitness, financialRevision: effect.financialRevision, financialRootDigest: effect.financialRootDigest };
}

function readFinancialNoEffect(claim: EventClaim, nodeId: string, evidence: unknown, result: unknown): FinancialNoEffect | null {
  const fields = ["nodeId", "actionId", "reason", "fingerprint", "financialRevision", "financialRootDigest"] as const;
  if ((!hasExactFields(evidence, fields) && !hasExactFields(evidence, [...fields, "preparedAbort"])) ||
      evidence.nodeId !== nodeId || !digest(evidence.actionId) || !counter(evidence.financialRevision) ||
      !digest(evidence.financialRootDigest) || (evidence.fingerprint !== null && !digest(evidence.fingerprint)) ||
      typeof evidence.reason !== "string" || !Object.prototype.hasOwnProperty.call(FINANCIAL_REJECTIONS, evidence.reason) ||
      !result || typeof result !== "object" || !("success" in result) || result.success !== false ||
      !("executionOrder" in result) || !Array.isArray(result.executionOrder) ||
      result.executionOrder.filter(id => id === nodeId).length !== 1 ||
      !("nodeResults" in result) || !result.nodeResults || typeof result.nodeResults !== "object" || Array.isArray(result.nodeResults)) return null;
  const { actionId } = deriveOrderAction(claim.identity.eventId, { nodeId, invocationPath: [], effectSlot: 0 });
  const node = (result.nodeResults as Record<string, unknown>)[nodeId];
  const reason = evidence.reason as FinancialNoEffect["reason"];
  const preparedAbort = "preparedAbort" in evidence ? evidence.preparedAbort : undefined;
  if (reason === "prepared_aborted" ? !digest(preparedAbort) : preparedAbort !== undefined) return null;
  if (String(actionId) !== String(evidence.actionId) || !isNodeResult(node) || node.status !== "error" || node.data !== null ||
      node.error !== FINANCIAL_REJECTIONS[reason] || (reason === "invalid_request") !== (evidence.fingerprint === null)) return null;
  return { nodeId, actionId, reason, fingerprint: evidence.fingerprint,
    financialRevision: evidence.financialRevision, financialRootDigest: evidence.financialRootDigest,
    ...(digest(preparedAbort) && { preparedAbort }) };
}

export function completeOutcome(claim: EventClaim, count: number, completedAt: number,
  result: { success: boolean; error?: { message: string }; data?: unknown; nodeResults?: unknown; executionOrder?: unknown },
  graph: { nodes: unknown; edges: unknown; nodeClusters: unknown }, variableRevision = "0",
  sections?: readonly ProtectedStateSection[], effect?: FinancialOutcomeEffect, noEffect?: FinancialNoEffect) {
  if (!time(completedAt) || completedAt < claim.admittedAtMs) return null;
  const { tenantId, workflowId, reportingActivationId, workflowVersionId } = claim.delivery.source.provenance.activation;
  const { eventId, runId } = claim.identity;
  const entryId = claim.delivery.entryId;
  if (variableRevision !== "0" && !counter(variableRevision)) return null;
  const source = claim.delivery.source;
  const graphDigest = outcomeGraphDigest(graph);
  const prior = readOutcomeCheckpoint(claim.predecessor, source, graphDigest);
  if (!prior) return null;
  const advance = BigInt(variableRevision) - BigInt(prior.checkpoint.variableRevision);
  if (sections?.length === 0 || advance < 0n || advance > BigInt(OUTCOME_INVOCATION_LIMIT) ||
      (result.success && Array.isArray(graph.nodes) && graph.nodes.length > 0 &&
        !matchesVariableWrites(graph.nodes, result.nodeResults, result.executionOrder, advance))) return null;
  if (sections) {
    if (!result.success || (!prior.stateful && prior.checkpoint.appliedThrough !== null) ||
        !validProtectedSuccessor(prior.stateful?.sections, sections)) return null;
  } else if (prior.stateful) return null;
  const checkpoint = eventCheckpoint(source, count, entryId, graphDigest, variableRevision,
    sections && { predecessor: prior.checkpoint.state.digest, sections });
  if (sections && !readStatefulOutcomeCheckpoint(checkpoint, source, graphDigest)) return null;
  if ((effect && !readFinancialEffect(claim, effect.nodeId, effect, result)) ||
      (noEffect && (effect || !readFinancialNoEffect(claim, noEffect.nodeId, noEffect, result)))) return null;
  const payload = artifact(OUTCOME_FULL_VERSION, {
    version: OUTCOME_FULL_VERSION, tenantId, workflowId, activationId: reportingActivationId, workflowVersionId,
    sourceDigest: protectedHistorySourceDigest(claim.delivery.source), entryId, eventId, runId, status: result.success ? "success" : "failed",
    startedAt: new Date(claim.admittedAtMs).toISOString(), completedAt: new Date(completedAt).toISOString(),
    result: effect ? { ...result, financialEffect: effect } : noEffect ? { ...result, financialNoEffect: noEffect } : result,
    errorMessage: result.success ? null : result.error?.message ?? "Workflow execution failed", variableRevision,
    nodes: graph.nodes, edges: graph.edges, nodeClusters: graph.nodeClusters,
  });
  if (!readProtectedJson(Buffer.from(payload.base64, "base64"), { maxBytes: OUTCOME_FULL_LIMIT })) return null;
  const history = { tenantId, runId, version: payload.version, digest: payload.digest };
  const outcome: EventOutcome = { version: "live-outcome/v1", status: result.success ? "succeeded" : "failed", checkpoint, actionIds: effect ? [effect.actionId] : [],
    progress: { admittedOrDisposedThrough: entryId, appliedThrough: entryId },
    fullHistory: { kind: "pending", history, payload } };
  return { outcome, history, checkpoint, payload };
}

function readWorkflowCompletion(claim: EventClaim, count: number, at: number, graph: Sha256Digest, failed: boolean,
  full: unknown, publication: unknown, state: unknown, financialNode?: string, effect?: unknown, noEffect?: unknown) {
  const decoded = readEventCheckpoint(claim.delivery.source, count, claim.delivery.entryId, graph, state);
  if (!decoded) return null;
  const { checkpoint, stateful } = decoded;
  const source = claim.delivery.source;
  const prior = readOutcomeCheckpoint(claim.predecessor, source, graph);
  if (!prior) return null;
  if (stateful ? (failed || stateful.predecessor !== prior.checkpoint.state.digest ||
      (!prior.stateful && prior.checkpoint.appliedThrough !== null) ||
      !validProtectedSuccessor(prior.stateful?.sections, stateful.sections)) : prior.stateful) return null;
  const advance = BigInt(checkpoint.variableRevision) - BigInt(prior.checkpoint.variableRevision);
  if (advance < 0n || advance > BigInt(OUTCOME_INVOCATION_LIMIT)) return null;
  const history = { tenantId: claim.delivery.source.provenance.activation.tenantId,
    runId: claim.identity.runId, version: OUTCOME_FULL_VERSION };
  const base = { version: "live-outcome/v1", status: failed ? "failed" as const : "succeeded" as const, checkpoint, actionIds: [],
    progress: { admittedOrDisposedThrough: claim.delivery.entryId, appliedThrough: claim.delivery.entryId } };
  if (digest(full)) {
    if (publication !== full || financialNode || effect !== undefined || noEffect !== undefined) return null;
    const published = { ...history, digest: full };
    const outcome: EventOutcome = { ...base, fullHistory: { kind: "published", receipt: { history: published, evidenceRef: full } } };
    return { outcome, history: published, checkpoint, full };
  }
  const verified = readVerifiedInlineArtifact(full, OUTCOME_FULL_VERSION, OUTCOME_FULL_LIMIT);
  const content = verified && readProtectedJson(verified.bytes, { maxBytes: OUTCOME_FULL_LIMIT })?.value;
  const { workflowId, reportingActivationId, workflowVersionId } = claim.delivery.source.provenance.activation;
  if (!verified || !content || !isJsonObject(content)) return null;
  const result = content.result;
  if (!isJsonObject(result)) return null;
  const financialEffect = financialNode && !failed ? readFinancialEffect(claim, financialNode, effect, result) : null;
  const financialNoEffect = financialNode && failed ? readFinancialNoEffect(claim, financialNode, noEffect, result) : null;
  if (financialNode && !(failed ? financialNoEffect : financialEffect)) return null;
  if (financialEffect ? !isJsonObject(result.financialEffect) ||
      !encodeRecord(financialEffect).equals(encodeRecord(result.financialEffect)) :
      effect !== undefined || "financialEffect" in result) return null;
  if (financialNoEffect ? !isJsonObject(result.financialNoEffect) ||
      !encodeRecord(financialNoEffect).equals(encodeRecord(result.financialNoEffect)) :
      noEffect !== undefined || "financialNoEffect" in result) return null;
  if (!hasExactFields(content, ["version", "tenantId", "workflowId", "activationId", "workflowVersionId", "sourceDigest",
    "entryId", "eventId", "runId", "status", "startedAt", "completedAt", "result", "errorMessage", "variableRevision", "nodes", "edges", "nodeClusters"]) ||
      !encodeRecord(content).equals(verified.bytes) || content.version !== OUTCOME_FULL_VERSION || content.tenantId !== history.tenantId ||
      content.runId !== history.runId || content.eventId !== claim.identity.eventId || content.entryId !== claim.delivery.entryId ||
      content.workflowId !== workflowId || content.activationId !== reportingActivationId || content.workflowVersionId !== workflowVersionId ||
      content.sourceDigest !== protectedHistorySourceDigest(claim.delivery.source) || content.variableRevision !== checkpoint.variableRevision ||
      content.startedAt !== new Date(claim.admittedAtMs).toISOString() || content.completedAt !== new Date(at).toISOString() ||
      at < claim.admittedAtMs || content.status !== (failed ? "failed" : "success") ||
      result.success !== !failed ||
      (!failed && Array.isArray(content.nodes) && content.nodes.length > 0 &&
        !matchesVariableWrites(content.nodes, result.nodeResults, result.executionOrder, advance)) ||
      (failed ? typeof content.errorMessage !== "string" : content.errorMessage !== null) ||
      outcomeGraphDigest({ nodes: content.nodes, edges: content.edges, nodeClusters: content.nodeClusters }) !== graph) return null;
  const payload = { ...verified.artifact, kind: "inline" as const };
  const retained = { ...history, digest: payload.digest };
  const outcome: EventOutcome = { ...base, actionIds: financialEffect ? [financialEffect.actionId] : [], fullHistory: { kind: "pending", history: retained, payload } };
  return { outcome, history: retained, checkpoint, full: payload, effect: financialEffect || undefined, noEffect: financialNoEffect || undefined };
}

function readState(bytes: Buffer, writtenAt: number, continuous: boolean, leaseCeiling: number): OutcomeState | null {
  const value = decodeRecord(bytes, OUTCOME_STATE_LIMIT)?.value;
  const hasTrim = hasExactFields(value, ["revision", "checkpoint", "owner", "block", "trim"]);
  const active = continuous && hasExactFields(value, ["revision", "checkpoint", "owner", "block", "maintenance"]);
  if ((!hasTrim && !active && !hasExactFields(value, ["revision", "checkpoint", "owner", "block"])) || !counter(value.revision)) return null;
  let maintenance: OutcomeState["maintenance"];
  if (active) {
    const marker = value.maintenance;
    if (!hasExactFields(marker, ["operation", "sequence"]) || !isCanonicalUuid(marker.operation) ||
        typeof marker.sequence !== "number" || !Number.isSafeInteger(marker.sequence) || marker.sequence < 1 || marker.sequence > MAX_CONTINUOUS_COUNT) return null;
    maintenance = { operation: marker.operation, sequence: marker.sequence };
  }
  const owner = value.owner;
  if (owner !== null && (!hasExactFields(owner, ["id", "fence", "expiresAtMs"]) ||
      !isCanonicalUuid(owner.id) || !counter(owner.fence) || BigInt(owner.fence) > BigInt(value.revision) ||
      !time(owner.expiresAtMs) || owner.expiresAtMs - writtenAt > leaseCeiling)) return null;
  const checkpoint = value.checkpoint === "bootstrap" ? value.checkpoint : parseRedisEntryId(value.checkpoint);
  if (!checkpoint) return null;
  let block: OutcomeState["block"];
  const storedBlock = value.block;
  if (storedBlock !== null) {
    const orphan = hasExactFields(storedBlock, ["entry", "reason", "at", "rawDigest", "byteLength"]);
    if (!orphan && !hasExactFields(storedBlock, ["entry", "reason", "at"])) return null;
    const { reason, at } = storedBlock;
    const entry = parseRedisEntryId(storedBlock.entry);
    if (!entry || !time(at, writtenAt)) return null;
    if (orphan) {
      const { rawDigest, byteLength } = storedBlock;
      if (reason !== "source_gap" || !digest(rawDigest) || typeof byteLength !== "number" ||
          !Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > MAX_ADMISSION_BYTES) return null;
      block = { entry, reason, at, rawDigest, byteLength };
    } else {
      if (reason !== "ack_unverified" && reason !== "interrupted_execution") return null;
      block = { entry, reason, at };
    }
  }
  let trim: OutcomeState["trim"];
  if (hasTrim) {
    const raw = value.trim;
    if (!hasExactFields(raw, ["phase", "count", "before", "boundary", "lastRemoved"]) ||
        (raw.phase !== "intent" && raw.phase !== "confirmed") || typeof raw.count !== "number" || typeof raw.before !== "number" ||
        !Number.isSafeInteger(raw.count) || !Number.isSafeInteger(raw.before) || raw.count < 1 || raw.before <= raw.count || raw.before > MAX_ROWS) return null;
    const boundary = parseRedisEntryId(raw.boundary);
    const lastRemoved = parseRedisEntryId(raw.lastRemoved);
    if (!boundary || !lastRemoved || compareRedisEntryIds(lastRemoved, boundary) >= 0) return null;
    trim = { phase: raw.phase, count: raw.count, before: raw.before, boundary, lastRemoved };
  }
  const state: OutcomeState = { revision: value.revision as ActivationRevision, checkpoint,
    ...(owner && { owner: { id: owner.id, fence: owner.fence as Fence, expiresAtMs: owner.expiresAtMs } }),
    ...(block && { block }), ...(trim && { trim }), ...(maintenance && { maintenance }) };
  return encodeOutcomeState(state).equals(bytes) ? state : null;
}

/** Reconstructs every retained record from exact input, predecessor and immutable artifacts. */
export function readOutcomeLedger(bootstrap: DecodedActivationBootstrap, stateBytes: Buffer,
  ledgerBytes: Buffer, writtenAt: number, profile: "finite" | "continuous" = "finite", leaseCeiling: number = ORDERED_LEASE_MS): OutcomeLedger | null {
  if (leaseCeiling !== ORDERED_LEASE_MS && leaseCeiling !== ISOLATED_FINANCIAL_LEASE_MS) return null;
  if (stateBytes.equals(Buffer.from(EMPTY_OUTCOME_STATE)) && ledgerBytes.equals(Buffer.from(EMPTY_OUTCOME_LEDGER))) {
    return { state: { revision: "1" as ActivationRevision, checkpoint: "bootstrap" }, records: [], deliveries: [] };
  }
  if (!supportsOutcomeBootstrap(bootstrap)) return null;
  const state = readState(stateBytes, writtenAt, profile === "continuous", leaseCeiling);
  const wire = decodeRecord(ledgerBytes, OUTCOME_ROOT_LIMIT)?.value;
  const source = bootstrap.state.source;
  const finite = hasExactFields(wire, ["version", "entries", "checkpoint", "records"]) ? wire : null;
  const continuous = hasExactFields(wire, ["version", "anchor", "entries", "checkpoint", "records"]) ? wire : null;
  if (continuous && (profile !== "continuous" || continuous.version !== 3)) return null;
  const versioned = continuous ?? finite;
  const first: unknown = versioned && Array.isArray(versioned.records) ? versioned.records[0] : undefined;
  const firstRecord: unknown = first ?? (Array.isArray(wire) ? wire[0] : undefined);
  const graph = firstRecord && typeof firstRecord === "object" && "graph" in firstRecord && digest(firstRecord.graph) ? firstRecord.graph : undefined;
  const anchor = continuous ? readAnchor(continuous.anchor, source, writtenAt, graph) : null;
  if (continuous && !anchor) return null;
  const prefix = versioned && (continuous || finite?.version === 2)
    ? readPrefix(versioned.entries, versioned.checkpoint, source, writtenAt, graph, anchor ?? undefined, profile === "continuous") : null;
  if (versioned && !prefix) return null;
  const decoded = versioned ? versioned.records : wire;
  if (!state || !Array.isArray(decoded) || decoded.length > OUTCOME_RECORD_LIMIT ||
      (prefix?.entries.length ?? 0) + decoded.length > MAX_ROWS ||
      (anchor?.count ?? 0) + (prefix?.entries.length ?? 0) + decoded.length > MAX_CONTINUOUS_COUNT) return null;
  if (!decoded.length) return !prefix && ledgerBytes.equals(Buffer.from(EMPTY_OUTCOME_LEDGER)) && state.block?.reason === "source_gap" && !state.owner && state.checkpoint === "bootstrap"
    ? { state, records: [], deliveries: [] } : null;
  if (!state.owner) return null;
  const records: OutcomeRecord[] = [];
  const deliveries: OutcomeLedger["deliveries"][number][] = [];
  let predecessor: Checkpoint = prefix?.checkpoint ?? bootstrap.state.checkpoint;
  let previousEntry = predecessor.appliedThrough;
  const lastCompacted = prefix?.entries[prefix.entries.length - 1] ?? prefix?.anchor;
  for (const [index, candidate] of decoded.entries()) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const { journalReservation, journalReceipt, ...value } = candidate as Record<string, unknown>;
    const handoff = journalReservation === undefined ? undefined : readJournalHandoff(source, value.entry as string, journalReservation, journalReceipt);
    if (journalReservation !== undefined && !handoff || journalReceipt !== undefined && !handoff?.receipt) return null;
    const baseFields = ["entry", "raw", "owner", "fence", "admittedAt", "status", "completion", "ackIntent", "ack", "publication"] as const;
    const financial = hasExactFields(value, [...baseFields, "graph", "financialNode"]);
    const workflow = financial || hasExactFields(value, [...baseFields, "graph"]) ? value.graph : undefined;
    const financialNode = financial && isOrderAlias(value.financialNode) ? value.financialNode : undefined;
    if ((!financial && !hasExactFields(value, baseFields) && !hasExactFields(value, [...baseFields, "graph"])) ||
        (financial && (!financialNode || !digest(workflow))) ||
        workflow !== graph ||
        typeof value.raw !== "string" || value.raw.length > 4 * Math.ceil(MAX_ADMISSION_BYTES / 3) ||
        !isCanonicalUuid(value.owner) || !counter(value.fence) || !time(value.admittedAt, writtenAt)) return null;
    const entry = parseRedisEntryId(value.entry);
    if (!entry || (previousEntry && compareRedisEntryIds(previousEntry, entry) >= 0)) return null;
    const raw = Buffer.from(value.raw, "base64");
    const input = raw.toString("base64") === value.raw && outcomeInput(source, entry, raw, workflow !== undefined);
    if (!input) return null;
    const owner = value.owner;
    const fence = value.fence as Fence;
    const previous = records[index - 1];
    if (previous && (BigInt(fence) <= BigInt(previous.fence) || value.admittedAt < (previous.ack?.at ?? Infinity))) return null;
    if (!previous && lastCompacted && (BigInt(fence) <= BigInt(lastCompacted.fence) || value.admittedAt < lastCompacted.at)) return null;
    const claim: EventClaim = { ...input, predecessor, admittedBy: { source, ownerId: owner, fence }, admittedAtMs: value.admittedAt };
    const record = { ...(handoff && { journalReservation: handoff.reservation, ...(handoff.receipt && { journalReceipt: handoff.receipt }) }), entry, raw: value.raw, owner, fence, admittedAt: value.admittedAt, ...(digest(workflow) && { graph: workflow }), ...(financialNode && { financialNode }) };
    previousEntry = entry;
    if (value.status === "executing") {
      if (index !== decoded.length - 1 || value.ackIntent !== null || value.ack !== null || value.publication !== null) return null;
      if (value.completion === null) {
        if (handoff?.receipt) return null;
        records.push({ ...record, status: "executing" });
        deliveries.push({ kind: "executing", claim });
        continue;
      }
    }
    if (handoff && !handoff.receipt) return null;
    const completion = value.completion;
    const completionFields = ["at", "checkpoint", "full"] as const;
    if ((value.status !== "committed" && value.status !== "executing") ||
        (!hasExactFields(completion, completionFields) && !hasExactFields(completion, [...completionFields, "failed"]) &&
          !hasExactFields(completion, [...completionFields, "failed", "effect"]) &&
          !hasExactFields(completion, [...completionFields, "failed", "noEffect"])) ||
        !time(completion.at, writtenAt) || completion.at >= (index === decoded.length - 1 ? state.owner.expiresAtMs : Infinity))
      return null;
    const failed = "failed" in completion ? completion.failed : undefined;
    const retainedEffect = "effect" in completion ? completion.effect : undefined;
    const retainedNoEffect = "noEffect" in completion ? completion.noEffect : undefined;
    if (financialNode ? (failed === false ? !retainedEffect || retainedNoEffect !== undefined :
        failed !== true || !retainedNoEffect || retainedEffect !== undefined) :
        retainedEffect !== undefined || retainedNoEffect !== undefined ||
        (workflow ? typeof failed !== "boolean" : failed !== undefined)) return null;
    const ordinal = outcomeOrdinalBase({ prefix: prefix ?? undefined }) + index + 1;
    const complete = digest(workflow) ? readWorkflowCompletion(claim, ordinal, completion.at, workflow, failed === true, completion.full, value.publication, completion.checkpoint,
      financialNode, retainedEffect, retainedNoEffect) :
      completeSyntheticEvent(claim, ordinal, completion.at);
    if (!complete || !isDeepStrictEqual(completion.checkpoint, complete.checkpoint.state)) return null;
    const noEffect = "noEffect" in complete ? complete.noEffect : undefined;
    if (value.status === "executing") {
      if (!noEffect || !("full" in complete) || digest(complete.full)) return null;
      records.push({ ...record, status: "executing",
        completion: { at: completion.at, checkpoint: complete.checkpoint.state, full: complete.full, failed: true, noEffect } });
      deliveries.push({ kind: "executing", claim });
      continue;
    }
    const publication = value.publication;
    if (publication !== null && (!digest(publication) || publication !== complete.history.digest || value.ack === null)) return null;
    const outcome: EventOutcome = publication === null ? complete.outcome : { ...complete.outcome,
      fullHistory: { kind: "published", receipt: { history: complete.history, evidenceRef: complete.history.digest } } };
    const full = completion.full;
    const expectedFull = "full" in complete ? complete.full : complete.payload;
    if (digest(full)) {
      if (publication !== full) return null;
    } else {
      if (!readVerifiedInlineArtifact(full, OUTCOME_FULL_VERSION, OUTCOME_FULL_LIMIT) || !isDeepStrictEqual(full, expectedFull)) return null;
    }
    const intent = value.ackIntent;
    const ackIntent = hasExactFields(intent, ["owner", "at"]) && isCanonicalUuid(intent.owner) && time(intent.at, writtenAt)
      ? { owner: intent.owner, at: intent.at } : undefined;
    if (intent !== null && (!ackIntent || ackIntent.at < completion.at)) return null;
    const ack = value.ack;
    let receipt: Committed["receipt"] = null;
    if (ack !== null) {
      if (!ackIntent || !hasExactFields(ack, ["owner", "at"]) || ack.owner !== ackIntent.owner || !time(ack.at, writtenAt) || ack.at < ackIntent.at) return null;
      receipt = { owner: { source, ownerId: ackIntent.owner, fence }, recordedAtMs: ack.at, evidence: { kind: "xack", acknowledged: 1 },
        target: { kind: "committed", delivery: claim.delivery, identity: claim.identity, outcomeVersion: outcome.version, history: complete.history } };
    } else if (index !== decoded.length - 1) return null;
    predecessor = complete.checkpoint;
    const effect = "effect" in complete ? complete.effect : undefined;
    records.push({ ...record, status: "committed", completion: { at: completion.at, checkpoint: complete.checkpoint.state,
      full: digest(full) ? full : expectedFull, ...(typeof failed === "boolean" && { failed }), ...(effect && { effect }), ...(noEffect && { noEffect }) }, ...(ackIntent && { ackIntent }),
      ...(receipt && { ack: { owner: receipt.owner.ownerId, at: receipt.recordedAtMs } }),
      ...(digest(publication) && { publication }) });
    deliveries.push({ kind: "committed", claim, outcome, receipt });
  }
  const last = records[records.length - 1];
  const trim = state.trim;
  if (state.maintenance && (state.block || trim || records.some(record => !record.ack || !record.publication || typeof record.completion?.full !== "string"))) return null;
  if (trim && (!prefix || prefix.anchor || state.block || trim.count !== prefix.entries.length || trim.before !== prefix.entries.length + records.length ||
      trim.lastRemoved !== prefix.entries[prefix.entries.length - 1].entry || trim.boundary !== records[0].entry ||
      records.some(record => !record.ack || !record.publication || typeof record.completion?.full !== "string"))) return null;
  if (last.owner !== state.owner.id || last.fence !== state.owner.fence ||
      state.checkpoint !== (predecessor.appliedThrough ?? "bootstrap") ||
      (state.block && (state.block.at < last.admittedAt || (state.block.reason === "source_gap" ?
        !last.ack || compareRedisEntryIds(last.entry, state.block.entry) >= 0 : state.block.entry !== last.entry || !!last.ack))) ||
      !encodeOutcomeLedger(records, prefix ?? undefined).equals(ledgerBytes)) return null;
  return { state, records, deliveries, ...(prefix && { prefix }) };
}

export function encodeOutcomeLedger(records: readonly OutcomeRecord[], prefix?: OutcomePrefix): Buffer {
  const rows = records.map(({ entry, raw, owner, fence, admittedAt, status, graph, financialNode, completion, ackIntent, ack, publication, journalReservation, journalReceipt }) =>
    ({ entry, raw, owner, fence, admittedAt, status, ...(journalReservation && { journalReservation }), ...(journalReceipt && { journalReceipt }), ...(graph && { graph }), ...(financialNode && { financialNode }), completion: completion ?? null,
      ackIntent: ackIntent ?? null, ack: ack ?? null, publication: publication ?? null }));
  return encodeRecord(prefix?.anchor ? { version: 3, anchor: prefix.anchor, entries: prefix.entries,
    checkpoint: prefix.checkpoint, records: rows } :
    prefix ? { version: 2, entries: prefix.entries, checkpoint: prefix.checkpoint, records: rows } : rows);
}

export function encodeOutcomeState(state: OutcomeState): Buffer {
  return encodeRecord({ revision: state.revision, checkpoint: state.checkpoint, owner: state.owner ?? null, block: state.block ?? null,
    ...(state.trim && { trim: state.trim }), ...(state.maintenance && { maintenance: state.maintenance }) });
}
