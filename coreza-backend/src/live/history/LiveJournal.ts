import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import client from "prom-client";
import { uploadVerifiedPack } from "../../infra/history/VerifiedStorage";
import { LiveStrategiesRepository } from "../../repositories/LiveStrategiesRepository";
import { supabase } from "../../config/supabase";
import { deriveEventIdentity, isCanonicalUuid, parseRedisEntryId } from "../eventIdentity";
import { sameSourceBinding, protectedHistorySourceDigest } from "../protectedDelivery";
import { journalReceipt, type JournalReservation, type JournalReceipt } from "./JournalHandoff";
import type { SourceBinding, Checkpoint, RedisEntryId } from "../eventLedger";
import { buildLivePack, readDirectory, verifyLivePack, type LiveDirectory } from "./LiveArchivePack";
import { encodeLiveRecord, MAX_FRAME, MiB, readLiveRecord, scopeDigest, sequence, sha256, type LiveOutcome, type LiveScope } from "./LiveHistoryCodec";
import { catalog, membership, objectKey, resolveJournal, type Registration } from "./JournalCatalog";
import { getMarketStreamRedis, hasMarketStream } from "../../config/redis";
import { RedisKeys } from "../../infra/redisKeys";
import { streamHistoryGate } from "../../utils/streamHistoryGate";
import { openVolume, type Changes, type Volume } from "./JournalVolume";
import { createError } from "../../middleware/errorHandler";
import { isNodeResult } from "../../contracts/nodeResult";
import { NATIVE_ENROLLMENT, NATIVE_PENDING, NATIVE_WATERMARK, type NativeEnrollment } from "../redis/nativeFinancialProvisioning";

export class JournalAdmissionUnavailable extends Error {}
export type NativeDeliveryCommit = Readonly<{ run: string; staged: Buffer; confirmed: Buffer; referenceDigest?: string }>;
const nativeDeliveryKey = (run: string) => {
  if (!isCanonicalUuid(run)) throw new Error("Invalid financial delivery identity");
  return `native-delivery-${run}`;
};

type Receipt = JournalReceipt;
type InlineFull = Extract<Checkpoint["state"], { kind: "inline" }>;
type Reservation = JournalReservation;
type JournalAdmission =
  | Readonly<{ kind: "reserved"; reservation: Reservation }>
  | Readonly<{ kind: "recorded"; generation: string; receipt: Receipt }>;
type Seal = { directory: LiveDirectory; latestRun: string; claim: string; runs: string[] };
type State = {
  scope: LiveScope; spool: string; fence: string; binding: string;
  nodes: number; edges: number; captured: string; confirmed: string; reclaimed: string; pending: Receipt[];
  checkpointUnconfirmed?: Reservation;
  retiredCheckpoint?: { reservation: Reservation; receipt: Receipt };
  unresolvedReservation?: { kind: "delivery_unresolved"; reservation: Reservation };
  recordedDelivery?: { reservation: Reservation; receipt: Receipt; unresolved?: true };
  authorityConfirmed?: string; protectedSource?: string; reservation?: Reservation; closing: boolean; settled?: boolean; seal?: Seal; proof?: { key: string; last: string }; blocked?: boolean;
};
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const next = (value: string) => sequence.parse(String(BigInt(value) + 1n));
const pendingBytes = (s: State) => s.pending.reduce((sum, row) => sum + row.bytes, 0);
const age = (s: State) => s.pending.length ? Math.max(0, Date.now() - s.pending[0].at) : 0;
const prefix = (s: State) => ({ generation: s.scope.generation, spool: s.spool, fence: s.fence, epoch: 0, binding: s.binding });
const activity = new client.Counter({ name: "coreza_live_journal_operations_total", help: "Local journal operations", labelNames: ["operation"] });
const duration = new client.Histogram({ name: "coreza_live_journal_seconds", help: "Journal operation latency", labelNames: ["operation"] });
const gauge = new client.Gauge({ name: "coreza_live_journal_bytes", help: "Local journal volume and archive bytes", labelNames: ["kind"] });
const watermarks = new client.Gauge({ name: "coreza_live_journal_progress", help: "Last contiguous sequence in the bounded replay", labelNames: ["stage"] });
const oldest = new client.Gauge({ name: "coreza_live_journal_oldest_seconds", help: "Oldest unpublished live frame" });
export const observeJournalAck = () => duration.startTimer({ operation: "ack" });

const ordinaryGroup = (activation: string) => "strategy-group:" + activation;
const ordinaryScope = ({ source }: LiveScope) =>
  source.provenance.consumerGroup === ordinaryGroup(source.provenance.activation.reportingActivationId);

// One activation per volume. No broker callbacks,
// consumer-group access, execution permit or source ACK authority here.
class LiveJournal {
  private current?: State;
  private ordinaryReader = false;
  private busy = false;
  private tail = Promise.resolve();
  private paused = false;
  private stopping = false;
  private retries = 0;
  private published?: string;
  private timer?: NodeJS.Timeout;
  private work?: Promise<void>;

  constructor(private readonly volume: Volume) {}

  // The volume records a single in-flight Redis transition alongside the root watermark.
  nativeFinancialWatermark() {
    return this.volume.get(NATIVE_WATERMARK);
  }

  nativeFinancialPending() {
    return this.volume.get(NATIVE_PENDING);
  }

  nativeFinancialEnrollment() { return this.volume.get(NATIVE_ENROLLMENT); }

  nativeArchivePending() { return this.volume.get("native-financial-archive-pending"); }
  stageNativeFinancialTransition(value: Buffer, archive?: Buffer) {
    return this.volume.commit({ [NATIVE_PENDING]: value, ...(archive && { "native-financial-archive-pending": archive }) });
  }

  confirmNativeFinancialWatermark(value: Buffer, enrollment?: NativeEnrollment, retiredRuns: string[] = []) {
    return this.volume.commit({ [NATIVE_WATERMARK]: value, [NATIVE_PENDING]: null, "native-financial-archive-pending": null,
      ...Object.fromEntries(retiredRuns.map(run => [nativeDeliveryKey(run), null])),
      ...(enrollment && { [NATIVE_ENROLLMENT]: json(enrollment) }) });
  }

  nativeFinancialAnchor() { return this.volume.spool; }
  nativeDeliveryEvidence(run: string) { return this.volume.get(nativeDeliveryKey(run)); }

  async stageNativeDelivery(evidence: NativeDeliveryCommit) {
    const key = nativeDeliveryKey(evidence.run);
    const previous = await this.volume.get(key);
    if (previous && !previous.equals(evidence.staged)) throw new Error("Financial delivery proof already exists");
    if (!previous) await this.volume.commit({ [key]: evidence.staged });
  }

  private async nativeDeliveryConfirmation(evidence?: NativeDeliveryCommit): Promise<Changes> {
    if (!evidence) return {};
    const key = nativeDeliveryKey(evidence.run);
    const previous = await this.volume.get(key);
    if (previous?.equals(evidence.confirmed)) return {};
    if (!previous?.equals(evidence.staged)) throw new Error("Financial delivery proof changed");
    return { [key]: evidence.confirmed };
  }

  async confirmNativeReferenceDelivery(evidence: NativeDeliveryCommit) {
    await this.volume.commit(await this.nativeDeliveryConfirmation(evidence));
  }

  nativeSourceBinding(reservation: Reservation): SourceBinding {
    const state = this.current;
    if (!state || state.protectedSource || !this.ordinaryReader || !isDeepStrictEqual(state.reservation, reservation)) {
      throw new Error("Native order requires the original journal reservation");
    }
    return state.scope.source;
  }

  pending(generation: string, published: string) {
    const s = this.current;
    if (!s || generation !== s.scope.generation) return;
    const pending = s.pending.filter(r => BigInt(r.sequence) > BigInt(published));
    return { count: pending.length, oldestMs: pending.length ? Math.max(0, Date.now() - pending[0].at) : 0 };
  }

  inspectCheckpoint(owner: string, workflow: string, activation?: string, versionId?: string, revision?: number) {
    const state = this.current;
    if (!state || !ordinaryScope(state.scope) || state.protectedSource) return undefined;
    const scope = membership(state.scope);
    const pinned = state.scope.source.provenance.activation;
    if (scope.owner !== owner || scope.workflow !== workflow || (activation && scope.activation !== activation) ||
        (versionId !== undefined && pinned.workflowVersionId !== versionId) ||
        (revision !== undefined && pinned.graphRevision !== String(revision))) return undefined;

    const checkpoint = state.checkpointUnconfirmed;
    if (checkpoint) {
      return { activationId: scope.activation, kind: "checkpoint_unconfirmed", entry: checkpoint.entry, runId: checkpoint.run } as const;
    }
    const recorded = state.recordedDelivery;
    const unresolved = state.unresolvedReservation?.reservation ??
      (recorded?.unresolved || state.blocked || this.paused ? recorded?.reservation ?? state.reservation : undefined);
    if (unresolved) {
      return { activationId: scope.activation, kind: "delivery_unresolved", entry: unresolved.entry, runId: unresolved.run } as const;
    }
    return undefined;
  }

  status() {
    const s = this.current;
    return { mode: "journal_storage_v1", tradingWriter: Boolean(s?.protectedSource || (s && ordinaryScope(s.scope))), retries: this.retries, paused: this.paused || Boolean(s?.blocked) || this.retries >= 5,
      settled: s?.settled, checkpointUnconfirmed: Boolean(s?.checkpointUnconfirmed), awaitingSettlement: Boolean(s?.recordedDelivery), published: this.published, authorityConfirmed: s?.authorityConfirmed, captured: s?.captured, sealed: s?.seal?.directory.last ?? s?.confirmed, confirmed: s?.confirmed,
      reclaimed: s?.reclaimed, reserved: s?.reservation ? 1 : 0, pending: s?.pending.length, pendingBytes: s && pendingBytes(s), oldestMs: s && age(s) };
  }

  // Rebase each local commit on the latest manifest. Upload and compression
  // run outside this queue, so their completion cannot erase newer appends.
  private mutate(update: (s: State) => Changes) {
    const result = this.tail.then(async () => {
      if (!this.current) throw new Error("No live journal");
      const state = { ...this.current, pending: [...this.current.pending] };
      const changes = update(state);
      await this.volume.commit({ ...changes, state: json(state) });
      this.current = state;
    });
    this.tail = result.catch(() => { this.paused = true; });
    return result;
  }

  async recover() {
    const saved = await this.volume.get("state");
    if (saved) {
      const s: State = JSON.parse(saved.toString());
      if (s.scope.sink !== "linked-runtime/v1" || s.spool !== this.volume.spool || s.binding !== scopeDigest(s.scope) ||
          !isCanonicalUuid(s.fence) || s.pending.length > 1024 || BigInt(s.reclaimed) > BigInt(s.confirmed) ||
          BigInt(s.captured) !== BigInt(s.reclaimed) + BigInt(s.pending.length)) throw new Error("Invalid journal checkpoint");
      for (const value of [s.reclaimed, s.confirmed, s.captured]) {
        if (value !== "0") sequence.parse(value);
      }
      if (BigInt(s.confirmed) > BigInt(s.captured)) throw new Error("Invalid journal publication prefix");
      if (s.protectedSource) {
        if (s.protectedSource !== protectedHistorySourceDigest(s.scope.source) || s.authorityConfirmed === undefined ||
            (s.authorityConfirmed !== "0" && !sequence.safeParse(s.authorityConfirmed).success) ||
            BigInt(s.confirmed) > BigInt(s.authorityConfirmed) || BigInt(s.authorityConfirmed) > BigInt(s.captured)) {
          throw new Error("Invalid protected journal checkpoint");
        }
      } else if (s.authorityConfirmed !== undefined) throw new Error("Unexpected journal authority prefix");
      let last = s.reclaimed;
      for (const r of s.pending) {
        if (r.sequence !== next(last) || r.binding !== s.binding || !isDeepStrictEqual(r, await this.receipt(r.event))) {
          throw new Error("Broken journal prefix");
        }
        await this.frame(r);
        last = r.sequence;
      }
      if (s.reservation) {
        const entry = parseRedisEntryId(s.reservation.entry);
        if (!entry || s.closing || s.settled ||
            !isDeepStrictEqual(s.reservation, this.reservationFor(s, entry, next(s.captured))) ||
            await this.receipt(s.reservation.event)) throw new Error("Invalid journal reservation");
      }
      const unresolved = s.unresolvedReservation;
      if (unresolved !== undefined &&
          (!unresolved || unresolved.kind !== "delivery_unresolved" || !s.blocked || !ordinaryScope(s.scope) ||
            s.protectedSource || s.closing || s.settled || s.checkpointUnconfirmed || !s.reservation ||
            !isDeepStrictEqual(unresolved.reservation, s.reservation))) {
        throw new Error("Invalid unresolved journal reservation");
      }
      const checkpoint = s.checkpointUnconfirmed;
      if (checkpoint) {
        const entry = parseRedisEntryId(checkpoint.entry);
        if (!s.blocked || !ordinaryScope(s.scope) || s.closing || s.settled || s.reservation || !entry ||
            !isDeepStrictEqual(checkpoint, this.reservationFor(s, entry, s.captured)) ||
            s.pending.at(-1)?.event !== checkpoint.event) throw new Error("Invalid unconfirmed indicator checkpoint");
      }
      const recorded = s.recordedDelivery;
      if (recorded !== undefined) {
        const entry = parseRedisEntryId(recorded?.reservation?.entry);
        if (!entry || !ordinaryScope(s.scope) || s.protectedSource || s.closing || s.settled || s.reservation ||
            !isDeepStrictEqual(recorded.reservation, this.reservationFor(s, entry, s.captured)) ||
            !isDeepStrictEqual(recorded.receipt, s.pending.at(-1)) ||
            recorded.receipt?.sequence !== s.captured || recorded.receipt.event !== recorded.reservation.event ||
            recorded.receipt.run !== recorded.reservation.run ||
            (recorded.unresolved !== undefined && (recorded.unresolved !== true || !s.blocked)) ||
            (checkpoint && !isDeepStrictEqual(checkpoint, recorded.reservation))) {
          throw new Error("Invalid recorded journal delivery");
        }
      }
      const retired = s.retiredCheckpoint;
      if (retired) {
        const entry = parseRedisEntryId(retired.reservation.entry);
        if (!entry || !ordinaryScope(s.scope) || s.protectedSource || s.blocked || s.reservation ||
            s.checkpointUnconfirmed || s.recordedDelivery || s.unresolvedReservation ||
            !isDeepStrictEqual(retired.reservation, this.reservationFor(s, entry, s.captured)) ||
            !isDeepStrictEqual(retired.receipt, await this.receipt(retired.reservation.event)) ||
            retired.receipt.sequence !== s.captured || BigInt(s.confirmed) < BigInt(s.captured)) {
          throw new Error("Invalid retired indicator checkpoint");
        }
      }
      this.current = s;
      this.paused = true; // Explicit recorded-input resume only, even on an intact volume.
    }
    this.schedule(0);
  }

  async claim(registration: Registration, mode: "synthetic" | "ordinary" | "protected" = "synthetic") {
    const previous = this.current;
    const { consumerGroup, activation } = registration.source.provenance;
    if (this.busy || (previous && (mode !== "ordinary" || previous.protectedSource ||
          !ordinaryScope(previous.scope) || !previous.settled)) ||
        this.stopping || registration.spool !== this.volume.spool ||
        registration.protectedSource !== undefined ||
        (mode === "synthetic" && consumerGroup !== "synthetic") ||
        (mode === "ordinary" && consumerGroup !== ordinaryGroup(activation.reportingActivationId)) ||
        !isCanonicalUuid(registration.fence)) throw new Error("Live journal unavailable");
    this.busy = true;
    try {
      scopeDigest({ source: registration.source, generation: registration.generation, sink: "linked-runtime/v1" });
      if (previous) {
        const prior = await resolveJournal(membership(previous.scope));
        if (prior?.generation !== previous.scope.generation || !prior.drained ||
            (prior.state !== "settled" && prior.state !== "cleared") ||
            previous.captured !== previous.reclaimed || previous.pending.length || previous.reservation || previous.recordedDelivery) {
          throw new Error("Previous live journal cutoff is unconfirmed");
        }
      }
      const { tenantId, workflowId, reportingActivationId, graphRevision } = registration.source.provenance.activation;
      const revision = Number(graphRevision);
      if (!Number.isSafeInteger(revision)) throw new Error("Unsupported graph revision");
      if (await this.volume.free() < 384n * 1024n * 1024n) throw new Error("Insufficient live journal capacity");
      const protectedSource = mode === "protected" ? protectedHistorySourceDigest(registration.source) : undefined;
      const source = await LiveStrategiesRepository.claimStreaming(tenantId, workflowId, reportingActivationId, revision, true,
        { ...registration, ...(protectedSource && { protectedSource }) });
      if (!source) throw new Error("Missing activation pin");
      const pinned = source.provenance.activation;
      if (!isDeepStrictEqual(source, { ...registration.source, provenance: { ...registration.source.provenance,
        activation: { ...registration.source.provenance.activation, workflowVersionId: pinned.workflowVersionId } } })) {
        throw new Error("Activation provenance changed");
      }
      const scope = { source, sink: "linked-runtime/v1", generation: registration.generation } as const;
      const remote = await resolveJournal(membership(scope));
      if (remote?.generation !== scope.generation || remote.state !== "claimed" ||
          remote.version !== source.provenance.activation.workflowVersionId ||
          (remote.protectedSource ?? null) !== (protectedSource ?? null) ||
          (protectedSource && !sameSourceBinding(source, registration.source))) throw new Error("Unconfirmed graph pin");
      const state: State = { nodes: remote.nodes, edges: remote.edges, scope, binding: scopeDigest(scope), spool: registration.spool, fence: registration.fence,
        captured: "0", confirmed: "0", reclaimed: "0", pending: [], closing: false, ...(protectedSource && { protectedSource, authorityConfirmed: "0" }) };
      await this.volume.commit({ state: json(state) });
      if (!(await this.volume.get("state"))?.equals(json(state))) throw new Error("Journal binding unconfirmed");
      this.current = state;
      this.published = undefined;
      this.ordinaryReader = false;
      this.paused = true;
      await catalog("bind", prefix(state));
      this.paused = false;
      return structuredClone(scope);
    } finally { this.busy = false; }
  }

  async claimOrdinary(owner: string, workflow: string, activation: string, revision: number) {
    if (!hasMarketStream) throw new Error("Live journal requires a dedicated market Redis route");
    const redis = getMarketStreamRedis();
    const epoch = (await redis.info("server")).match(/^run_id:([a-f0-9]{40})\r?$/m)?.[1];
    if (!epoch) throw new Error("Live journal source identity is unavailable");
    const durable = await redis.call("WAITAOF", 1, 0, 1000);
    if (!Array.isArray(durable) || durable[0] !== 1) throw new Error("Live journal requires market Redis local AOF");
    await this.claim({ generation: randomUUID(), spool: this.volume.spool, fence: randomUUID(), source: {
      provenance: {
        activation: { tenantId: owner, workflowId: workflow, reportingActivationId: activation,
          workflowVersionId: "00000000-0000-0000-0000-000000000000", graphRevision: String(revision) },
        streamKey: RedisKeys.strategyStream(owner, workflow),
        generation: randomUUID(), consumerGroup: ordinaryGroup(activation),
      },
      authority: { epoch, database: redis.options.db ?? 0 },
    } }, "ordinary");
  }

  bindOrdinaryReader(owner: string, workflow: string, activation: string, generation: string) {
    const s = this.admissionState(generation, true);
    if (!ordinaryScope(s.scope) || s.protectedSource || this.ordinaryReader || s.captured !== "0" || s.reservation ||
        !isDeepStrictEqual(membership(s.scope), { owner, workflow, activation })) {
      throw new Error("Live journal reader requires reconciliation");
    }
    this.ordinaryReader = true;
    return { ...s.scope.source.authority };
  }

  async finishOrdinary(owner: string, workflow: string, activation: string, generation: string) {
    const s = this.current;
    if (!s || !ordinaryScope(s.scope) || s.protectedSource || s.scope.generation !== generation ||
        !isDeepStrictEqual(membership(s.scope), { owner, workflow, activation })) {
      throw new Error("Live journal cutoff is unavailable");
    }
    await this.finish(generation);
  }

  async bindProtected(registration: Registration, initialize = false) {
    if (!this.current) {
      if (!initialize) throw new Error("Missing protected journal checkpoint");
      return this.claim(registration, "protected");
    }
    this.validateProtectedBinding(registration.source, registration);
    await this.resume(registration.generation);
  }

  generationFor(source: SourceBinding) {
    const s = this.current;
    if (!s || !s.protectedSource || !sameSourceBinding(s.scope.source, source)) throw new Error("Protected journal volume unavailable");
    return s.scope.generation;
  }

  validateProtectedBinding(source: SourceBinding, enrollment: Pick<Registration, "generation" | "spool" | "fence">) {
    const s = this.current;
    if (!s || this.generationFor(source) !== enrollment.generation || s.spool !== enrollment.spool ||
        s.fence !== enrollment.fence || s.protectedSource !== protectedHistorySourceDigest(source)) {
      throw new Error("Protected journal enrollment changed");
    }
  }

  async verifyProtectedOpening(source: SourceBinding) {
    const generation = this.generationFor(source);
    const s = this.current!;
    const remote = await resolveJournal(membership(s.scope));
    if (this.paused || s.closing || s.blocked || remote?.generation !== generation ||
        remote.binding !== s.binding || remote.protectedSource !== s.protectedSource ||
        remote.epoch !== 0 || remote.state !== "open" || remote.cutoff !== null) {
      throw new Error("Protected journal admission closed");
    }
  }

  async commitProtected(source: SourceBinding, reservation: Reservation, full: InlineFull) {
    if (this.generationFor(source) !== reservation.generation) throw new Error("Protected outcome binding changed");
    const outcome = this.protectedOutcome(source, reservation, full);
    if (outcome.entry !== reservation.entry) throw new Error("Protected outcome identity changed");
    // The ledger verifies byte-for-byte re-encoding. Use the decoder's field order even on replay.
    return journalReceipt.parse(await this.record({ kind: "reserved", reservation }, outcome));
  }

  private protectedOutcome(source: SourceBinding, identity: Pick<Receipt, "run" | "event">, full: InlineFull): LiveOutcome {
    const bytes = Buffer.from(full.base64, "base64");
    if (full.kind !== "inline" || full.version !== "live-full/v1" ||
        bytes.length !== full.byteLength || bytes.toString("base64") !== full.base64 || sha256(bytes) !== full.digest) throw new Error("Protected outcome binding changed");
    const value = JSON.parse(bytes.toString());
    const activation = source.provenance.activation;
    if (value.version !== "live-full/v1" || value.tenantId !== activation.tenantId || value.workflowId !== activation.workflowId ||
        value.activationId !== activation.reportingActivationId || value.workflowVersionId !== activation.workflowVersionId ||
        value.runId !== identity.run || value.eventId !== identity.event ||
        value.sourceDigest !== protectedHistorySourceDigest(source) || !Array.isArray(value.nodes) || !Array.isArray(value.edges) ||
        (value.errorMessage !== null && typeof value.errorMessage !== "string")) {
      throw new Error("Protected outcome identity changed");
    }
    return {
      entry: value.entryId, status: value.status, started_at: value.startedAt, completed_at: value.completedAt,
      node_count: value.nodes.length, edge_count: value.edges.length, variable_revision: value.variableRevision,
      // Keep a bounded error preview in the frame header. FULL retains the
      // original message for detail and evidence, including escaped bytes.
      error_message: value.errorMessage?.slice(0, 4096) ?? null, result: bytes,
    };
  }

  async releaseUnadmitted(source: SourceBinding, admittedEntries: readonly string[]) {
    this.generationFor(source);
    await this.mutate(state => {
      if (!state.reservation) return {};
      if (admittedEntries.includes(state.reservation.entry)) throw new Error("Admitted event needs reconciliation");
      delete state.reservation;
      return {};
    });
  }

  async confirmProtected(source: SourceBinding, receipt: Receipt) {
    this.generationFor(source);
    if (!isDeepStrictEqual(await this.receipt(receipt.event), receipt)) throw new Error("Protected receipt unconfirmed");
    if (BigInt(receipt.sequence) <= BigInt(this.current!.authorityConfirmed ?? "0")) return;
    await this.mutate(state => {
      const previous = state.authorityConfirmed ?? "0";
      if (BigInt(receipt.sequence) <= BigInt(previous)) return {};
      if (receipt.sequence !== next(previous) || BigInt(receipt.sequence) > BigInt(state.captured)) {
        throw new Error("Protected outcome prefix moved");
      }
      state.authorityConfirmed = receipt.sequence;
      return {};
    });
  }

  async verifyProtected(source: SourceBinding, receipt: Receipt, published = false, full?: InlineFull | string) {
    const generation = this.generationFor(source);
    const s = this.current!;
    if (!isDeepStrictEqual(await this.receipt(receipt.event), receipt)) throw new Error("Protected receipt unconfirmed");
    const fullDigest = typeof full === "string" ? full : full?.digest;
    if (!published && BigInt(s.reclaimed) < BigInt(receipt.sequence)) {
      const frame = await this.volume.get("frame-" + receipt.sequence);
      if (frame) {
        if (frame.length !== receipt.bytes || sha256(frame) !== receipt.hash ||
            (fullDigest && readLiveRecord(s.scope, receipt.sequence, frame).data.hash !== fullDigest)) {
          throw new Error("Protected frame corrupt");
        }
        return true;
      }
      if (BigInt(this.current!.reclaimed) < BigInt(receipt.sequence)) throw new Error("Protected frame missing");
    }
    // Reclaim can win the race with ACK or reporting. Bind the retained FULL
    // bytes to the exact frame receipt before accepting a published prefix.
    if (full && typeof full !== "string") {
      const frame = encodeLiveRecord(s.scope, receipt.sequence, this.protectedOutcome(source, receipt, full));
      if (frame.length !== receipt.bytes || sha256(frame) !== receipt.hash) throw new Error("Protected outcome mismatch");
    }
    const remote = await resolveJournal(membership(s.scope));
    if (!remote || remote.generation !== generation || remote.binding !== s.binding || remote.epoch !== 0 ||
        remote.protectedSource !== s.protectedSource) throw new Error("Protected journal ownership changed");
    return BigInt(remote.published) >= BigInt(receipt.sequence);
  }

  async resume(generation: string) {
    const s = this.current;
    if (!s || s.scope.generation !== generation || s.closing || s.settled || s.blocked || s.retiredCheckpoint) throw new Error("Journal resume denied");
    const remote = await resolveJournal(membership(s.scope));
    if (!remote || remote.generation !== generation || remote.epoch !== 0 || remote.cutoff !== null ||
        (remote.protectedSource ?? null) !== (s.protectedSource ?? null) ||
        (remote.published !== s.confirmed && remote.published !== s.seal?.directory.last)) {
      throw new Error("Journal requires reconciliation");
    }
    await catalog("bind", prefix(s));
    this.paused = false;
    return structuredClone(s.scope);
  }

  verifyRegistration(registration: Registration) {
    const s = this.current;
    const a = registration.source.provenance.activation;
    if (!s || s.protectedSource || ordinaryScope(s.scope) || s.spool !== registration.spool || s.fence !== registration.fence || s.scope.generation !== registration.generation ||
        a.workflowVersionId !== "00000000-0000-0000-0000-000000000000" || !isDeepStrictEqual(registration.source, {
          ...s.scope.source, provenance: { ...s.scope.source.provenance,
            activation: { ...s.scope.source.provenance.activation, workflowVersionId: a.workflowVersionId } },
        })) throw new Error("Replay registration mismatch");
  }

  private async receipt(event: string): Promise<Receipt | undefined> {
    const saved = await this.volume.get("event-" + event);
    return saved && JSON.parse(saved.toString());
  }

  private async frame(r: Receipt) {
    const frame = await this.volume.get("frame-" + r.sequence);
    if (!frame || frame.length !== r.bytes || sha256(frame) !== r.hash) throw new Error("Journal frame corrupt");
    return frame;
  }

  private reservationFor(s: State, entry: RedisEntryId, slot: string): Reservation {
    const { eventId, runId } = deriveEventIdentity(s.scope.source.provenance, entry);
    return { generation: s.scope.generation, binding: s.binding, fence: s.fence, entry,
      event: eventId, run: runId, sequence: slot };
  }

  private admissionState(generation: string, accepting: boolean) {
    const s = this.current;
    if (!s || s.scope.generation !== generation || this.stopping || this.busy || s.closing || s.blocked ||
        (accepting && (this.paused || s.recordedDelivery || this.retries >= 5))) {
      throw new JournalAdmissionUnavailable("Live journal admission closed");
    }
    return s;
  }

  // Compaction keeps the last disposed outcome. Its receipt must still match
  // the local tip, even when an older volume snapshot has the same spool ID.
  async verifyProtectedTip(source: SourceBinding, last?: Receipt) {
    this.generationFor(source);
    const s = this.current!;
    if (s.authorityConfirmed !== s.captured || s.captured !== (last?.sequence ?? "0") ||
        (last && !isDeepStrictEqual(await this.receipt(last.event), last))) {
      throw new Error("Protected journal needs reconciliation");
    }
  }

  // This reserves journal capacity only. The execution authority must issue
  // its own durable permit before any effectful work can begin.
  async reserve(generation: string, sourceEntry: string, last?: Receipt): Promise<JournalAdmission> {
    const s = this.admissionState(generation, true);
    const entry = parseRedisEntryId(sourceEntry);
    if (!entry) throw new Error("Invalid journal source entry");
    this.busy = true;
    const done = duration.startTimer({ operation: "reserve" });
    try {
      if (s.protectedSource) await this.verifyProtectedTip(s.scope.source, last);
      const reservation = this.reservationFor(s, entry, next(s.captured));
      const old = await this.receipt(reservation.event);
      if (old) {
        if (old.binding !== s.binding || old.event !== reservation.event || old.run !== reservation.run ||
            BigInt(sequence.parse(old.sequence)) > BigInt(s.captured)) throw new Error("Invalid journal receipt");
        return { kind: "recorded", generation, receipt: old };
      }
      if (s.reservation) {
        if (!isDeepStrictEqual(s.reservation, reservation)) throw new Error("Another source entry owns the journal reservation");
        if (!s.protectedSource && ordinaryScope(s.scope)) throw new Error("Unresolved ordinary journal admission");
        // Replay already holds the result. A protected retry still needs a new permit.
        if (!s.protectedSource) return { kind: "reserved", reservation };
      }
      const free = await this.volume.free();
      gauge.set({ kind: "free" }, Number(free));
      if (s.pending.length >= 1024 || pendingBytes(s) + MAX_FRAME > 256 * MiB ||
          free < 384n * 1024n * 1024n || age(s) > 300_000 || BigInt(reservation.sequence) > 100_000n) {
        activity.inc({ operation: "capacity_rejected" });
        throw new JournalAdmissionUnavailable("Live journal capacity exhausted");
      }
      if (this.paused || this.retries >= 5 || this.stopping) throw new JournalAdmissionUnavailable("Live journal admission closed");
      if (s.reservation) return { kind: "reserved", reservation };
      await this.mutate(state => {
        if (state.captured !== s.captured || state.closing || state.blocked || state.reservation) throw new Error("Journal moved");
        state.reservation = reservation;
        return {};
      });
      const saved = await this.volume.get("state");
      const readback: State | undefined = saved && JSON.parse(saved.toString());
      if (!isDeepStrictEqual(readback?.reservation, reservation) || this.paused || this.stopping) {
        this.paused = true;
        throw new Error("Journal reservation unconfirmed");
      }
      activity.inc({ operation: "reserved" });
      return { kind: "reserved", reservation: { ...reservation } };
    } catch (error) {
      if (ordinaryScope(s.scope) && !s.protectedSource && !(error instanceof JournalAdmissionUnavailable)) this.paused = true;
      throw error;
    } finally { done(); this.busy = false; }
  }

  // Only the original reader, before execution, can release its exact
  // capacity reservation when the irreversible activation cutoff proves that
  // no journal admission took place. No run or receipt is manufactured.
  async releaseOrdinaryUnadmitted(reservation: Reservation, startupToken: string, readerBinding: string): Promise<void> {
    const s = this.current;
    const eligible = (state: State) => ordinaryScope(state.scope) && !state.protectedSource &&
      !state.closing && !state.blocked && !state.recordedDelivery && !state.checkpointUnconfirmed &&
      !state.unresolvedReservation && isDeepStrictEqual(state.reservation, reservation);
    if (!s || !this.ordinaryReader || this.busy || this.stopping || !eligible(s)) {
      throw new Error("Ordinary journal reservation cannot be released");
    }
    const a = s.scope.source.provenance.activation;
    await streamHistoryGate(a.tenantId, a.workflowId, a.reportingActivationId, "journalUnadmitted", startupToken,
      `${a.workflowVersionId}:${a.graphRevision}`, readerBinding);
    if (await this.receipt(reservation.event)) throw new Error("Journal event already recorded");
    await this.mutate(state => {
      if (this.busy || this.stopping || !eligible(state) || state.binding !== s.binding) {
        throw new Error("Ordinary journal reservation moved");
      }
      delete state.reservation;
      return {};
    });
  }

  async markOrdinaryDeliveryUnresolved(owner: string, workflow: string, activation: string,
    versionId: string, revision: string, reservation: Reservation): Promise<void> {
    const entry = parseRedisEntryId(reservation.entry);
    if (!entry) throw new Error("Invalid journal source entry");
    this.paused = true;
    const committed = this.current?.recordedDelivery;
    if (committed && (!isDeepStrictEqual(committed.reservation, reservation) ||
        !isDeepStrictEqual(await this.receipt(reservation.event), committed.receipt))) {
      throw new Error("Journal recovery receipt unconfirmed");
    }
    await this.mutate(state => {
      const pinned = state.scope.source.provenance.activation;
      if (!ordinaryScope(state.scope) || state.protectedSource || state.closing || state.settled ||
          !isDeepStrictEqual(membership(state.scope), { owner, workflow, activation }) ||
          pinned.workflowVersionId !== versionId || pinned.graphRevision !== revision ||
          !isDeepStrictEqual(reservation, this.reservationFor(state, entry, reservation.sequence))) {
        throw new Error("Journal recovery reservation binding changed");
      }
      if (committed && isDeepStrictEqual(state.recordedDelivery, committed)) {
        state.recordedDelivery = { ...committed, unresolved: true };
      } else {
        if (!isDeepStrictEqual(state.reservation, reservation) ||
            !isDeepStrictEqual(reservation, this.reservationFor(state, entry, next(state.captured)))) {
          throw new Error("Journal recovery reservation changed");
        }
        state.unresolvedReservation = { kind: "delivery_unresolved", reservation };
      }
      state.blocked = true;
      return {};
    });
    const saved = await this.volume.get("state");
    const state: State | undefined = saved && JSON.parse(saved.toString());
    if (!state?.blocked || (committed
      ? !isDeepStrictEqual(state.recordedDelivery, { ...committed, unresolved: true })
      : !isDeepStrictEqual(state.unresolvedReservation, { kind: "delivery_unresolved", reservation }))) {
      throw new Error("Journal recovery delivery commit unconfirmed");
    }
  }

  // Only the original joined reader may hand off a recorded obligation.
  // Admission remains paused; the stop adapter will independently prove the
  // producer cutoff, native orders, and durable source acknowledgement.
  async releaseOrdinaryReaderForStop(owner: string, workflow: string, activation: string,
    generation: string, entry: string, stopToken: string, graph: string) {
    const s = this.current;
    const delivery = s?.recordedDelivery;
    if (!s || !delivery || !this.paused || this.busy || this.stopping || s.closing || s.settled ||
        !ordinaryScope(s.scope) || s.protectedSource || !s.blocked || s.reservation || s.unresolvedReservation ||
        s.scope.generation !== generation || delivery.reservation.entry !== entry ||
        (!delivery.unresolved && !isDeepStrictEqual(s.checkpointUnconfirmed, delivery.reservation)) ||
        !isDeepStrictEqual(membership(s.scope), { owner, workflow, activation })) {
      throw new Error("Stopped journal delivery handoff unavailable");
    }
    if (await streamHistoryGate(owner, workflow, activation, "verifyStop", stopToken, graph) !== "closed") {
      throw new Error("Stopped journal delivery cutoff changed");
    }
    this.ordinaryReader = false;
  }

  // Stop-only recovery after a backend restart or an irreversible joined-reader
  // handoff. The old activation's indicator state must never be resumed.
  async verifyCheckpointStop(owner: string, workflow: string, activation: string, graph: string,
    checkpoint = true) {
    const s = this.current;
    if (!s || this.ordinaryReader || !this.paused || this.busy || this.stopping || s.closing || s.settled ||
        !ordinaryScope(s.scope) || s.protectedSource || s.reservation || s.unresolvedReservation ||
        !isDeepStrictEqual(membership(s.scope), { owner, workflow, activation })) {
      throw new Error("Original stopped journal is unavailable");
    }
    const pinned = s.scope.source.provenance.activation;
    if (graph !== pinned.workflowVersionId + ":" + pinned.graphRevision) throw new Error("Journal graph changed");
    const delivery = s.retiredCheckpoint ?? s.recordedDelivery;
    if (!delivery || !isDeepStrictEqual(delivery.receipt, await this.receipt(delivery.reservation.event)) ||
        delivery.reservation.sequence !== s.captured || BigInt(s.confirmed) < BigInt(s.captured)) {
      throw new Error("Checkpoint stop requires a published execution receipt");
    }
    const { reservation, receipt } = delivery;
    if (!s.retiredCheckpoint) {
      if (!s.blocked || (checkpoint ? !isDeepStrictEqual(s.checkpointUnconfirmed, reservation)
          : !!s.checkpointUnconfirmed || s.recordedDelivery?.unresolved !== true) ||
          !isDeepStrictEqual(s.pending.at(-1), receipt)) throw new Error("Checkpoint stop evidence changed");
      const record = readLiveRecord(s.scope, receipt.sequence, await this.frame(receipt));
      const result = record.result && JSON.parse(record.result.toString());
      const status = result?.success === true ? "success" : result?.success === false
        ? result.error?.code === "CANCELLED" ? "cancelled" : "failed" : undefined;
      // A stopped activation will not resume indicator state or replay this
      // delivery. Its immutable terminal result need not have succeeded.
      if (record.data.status !== status || record.data.entry !== reservation.entry ||
          record.data.run !== reservation.run || !result || !result.nodeResults ||
          typeof result.nodeResults !== "object" || Array.isArray(result.nodeResults)) {
        throw new Error("Execution outcome requires reconciliation");
      }
      // Do not infer safety from a failed node or absent action. Explicitly
      // unknown broker outcomes stay held, including cross-delivery uncertainty.
      // The stop caller must independently verify the original native ledger
      // and every retained action before acknowledging the source entry.
      if (result.error?.code === "ORDER_STATUS_UNKNOWN" ||
          Object.values(result.nodeResults).some(node => !isNodeResult(node) ||
            node.details?.code === "ORDER_STATUS_UNKNOWN")) {
        throw new Error("Execution outcome requires reconciliation");
      }
    }
    return { reservation, receipt, source: s.scope.source };
  }

  // Called only after the exact checkpoint delivery's ACK is durably witnessed.
  // Keep a local retry witness even if the published frame is reclaimed.
  async retireStoppedCheckpoint(reservation: Reservation, receipt: Receipt, checkpoint = true, financial?: NativeDeliveryCommit) {
    if (financial && financial.run !== reservation.run) throw new Error("Financial delivery run changed");
    const evidence = await this.nativeDeliveryConfirmation(financial);
    await this.mutate(state => {
      const retired = { reservation, receipt };
      if (this.ordinaryReader || this.stopping || state.closing || state.settled ||
          state.captured !== reservation.sequence || state.reservation || state.unresolvedReservation) {
        throw new Error("Checkpoint stop journal changed");
      }
      if (isDeepStrictEqual(state.retiredCheckpoint, retired)) return evidence;
      if (!state.blocked || (checkpoint ? !isDeepStrictEqual(state.checkpointUnconfirmed, reservation)
          : !!state.checkpointUnconfirmed || state.recordedDelivery?.unresolved !== true) ||
          !isDeepStrictEqual(state.recordedDelivery?.reservation, reservation) ||
          !isDeepStrictEqual(state.recordedDelivery?.receipt, receipt)) throw new Error("Checkpoint stop journal changed");
      state.retiredCheckpoint = retired;
      delete state.checkpointUnconfirmed;
      delete state.recordedDelivery;
      delete state.blocked;
      return evidence;
    });
  }

  // The bound ordinary runner calls this only after source ACK and gate settlement.
  nativeRecordedDelivery() {
    const state = this.current;
    if (this.ordinaryReader || !state || state.protectedSource || state.checkpointUnconfirmed || !ordinaryScope(state.scope)) return;
    return state.recordedDelivery;
  }

  async settleOrdinaryDelivery(reservation: Reservation, receipt: Receipt, financial?: NativeDeliveryCommit, recovering = false): Promise<void> {
    if (financial && financial.run !== reservation.run) throw new Error("Financial delivery run changed");
    const evidence = await this.nativeDeliveryConfirmation(financial);
    await this.mutate(state => {
      const recorded = state.recordedDelivery;
      if ((recovering && (!financial || this.ordinaryReader || state.checkpointUnconfirmed || state.unresolvedReservation)) ||
          (state.blocked && !(recovering && recorded?.unresolved)) || state.closing || state.captured !== reservation.sequence ||
          !isDeepStrictEqual(recorded?.reservation, reservation) || !isDeepStrictEqual(recorded?.receipt, receipt)) {
        throw new Error("Journal delivery settlement changed");
      }
      delete state.recordedDelivery;
      if (recovering) delete state.blocked;
      return evidence;
    });
  }

  async record(admission: JournalAdmission, outcome: LiveOutcome, checkpointUnconfirmed = false): Promise<Receipt> {
    const generation = admission.kind === "reserved" ? admission.reservation.generation : admission.generation;
    // Publishing backpressure stops new reservations. A previously reserved
    // result still needs its reserved slot.
    const s = this.admissionState(generation, false);
    if (checkpointUnconfirmed && (!ordinaryScope(s.scope) || admission.kind !== "reserved")) {
      throw new Error("Indicator checkpoint requires an ordinary journal reservation");
    }
    const entry = parseRedisEntryId(outcome.entry);
    if (!entry) throw new Error("Invalid journal source entry");
    this.busy = true;
    const done = duration.startTimer({ operation: "append" });
    try {
      const reservation = this.reservationFor(s, entry, next(s.captured));
      const { event, run } = reservation;
      const old = await this.receipt(event);
      if (admission.kind === "recorded" && !isDeepStrictEqual(old, admission.receipt)) throw new Error("Journal receipt moved");
      if (admission.kind === "reserved" &&
          (!isDeepStrictEqual(this.reservationFor(s, entry, admission.reservation.sequence), admission.reservation) ||
            (old ? old.sequence !== admission.reservation.sequence : !isDeepStrictEqual(s.reservation, admission.reservation)))) {
        throw new Error("Journal reservation mismatch");
      }
      const slot = old?.sequence ?? reservation.sequence;
      let frame: Buffer;
      try {
        if (outcome.node_count !== s.nodes || outcome.edge_count !== s.edges) throw new Error("Graph count mismatch");
        frame = encodeLiveRecord(s.scope, slot, outcome);
      } catch (error) {
        const { result, ...fields } = outcome;
        await this.mutate(state => {
          state.blocked = true;
          return { rejected: json({ fields, result: result?.toString("base64") ?? result }) };
        });
        throw error;
      }
      const receipt = { binding: s.binding, sequence: slot, event, run, hash: sha256(frame), bytes: frame.length, at: old?.at ?? Date.now() };
      if (old) {
        if (isDeepStrictEqual(old, receipt)) return old;
        await this.mutate(state => { state.blocked = true; return {}; });
        throw new Error("Conflicting recorded outcome");
      }
      await this.mutate(state => {
        if (state.captured !== s.captured || state.closing || !isDeepStrictEqual(state.reservation, reservation)) {
          throw new Error("Journal moved");
        }
        delete state.reservation;
        state.captured = slot;
        state.pending.push({ ...receipt });
        if (!state.protectedSource && ordinaryScope(state.scope)) {
          state.recordedDelivery = { reservation, receipt };
        }
        if (checkpointUnconfirmed) {
          state.checkpointUnconfirmed = reservation;
          state.blocked = true;
        }
        return { ["frame-" + slot]: frame, ["event-" + event]: json(receipt) };
      });
      // Wake the idle worker before the sparse-pack age limit.
      if (!this.work && !this.retries && !s.pending.length) {
        clearTimeout(this.timer);
        this.schedule(250);
      }
      if (!isDeepStrictEqual(await this.receipt(event), receipt)) {
        this.paused = true;
        throw new Error("Journal receipt unconfirmed");
      }
      activity.inc({ operation: "append" });
      return receipt;
    } finally { done(); this.busy = false; }
  }

  // Called after the same-connection source seal has proved clean coverage.
  async closeProtected(source: SourceBinding, admittedEntries: readonly string[]) {
    this.generationFor(source);
    this.paused = true;
    await this.mutate(state => {
      if (state.blocked || state.authorityConfirmed !== state.captured ||
          (state.reservation && admittedEntries.includes(state.reservation.entry))) {
        throw new Error("Protected journal needs reconciliation");
      }
      delete state.reservation;
      state.closing = true;
      return {};
    });
  }

  async finish(generation: string) {
    if (this.stopping || this.busy || !this.current || this.current.scope.generation !== generation ||
        this.current.blocked || this.current.reservation || this.current.recordedDelivery ||
        (this.current.protectedSource && this.current.authorityConfirmed !== this.current.captured)) {
      throw new Error("Unsettled live journal");
    }
    this.paused = true;
    // A claim may have reached disk just before the initial bind request failed.
    // Resolve that transition before irreversibly closing local admission.
    if (!this.current.closing) {
      await catalog("bind", prefix(this.current));
      await this.mutate(s => { s.closing = true; return {}; });
    }
    while (!this.current.settled && !this.stopping) {
      await this.flush();
      if (this.retries) throw new Error("Journal close pending recovery");
      await delay(25);
    }
    if (!this.current.settled) throw new Error("Journal close interrupted");
  }

  private async publish(s: State) {
    let seal = s.seal;
    let bytes: Buffer;
    if (!seal) {
      let size = 0;
      const frames: Buffer[] = [];
      const retained = s.recordedDelivery?.reservation ?? s.checkpointUnconfirmed;
      for (const row of s.pending) {
        if (s.protectedSource && BigInt(row.sequence) > BigInt(s.authorityConfirmed ?? "0")) break;
        // Publish older outcomes in their own pack so they can be reclaimed independently.
        if (frames.length && row.sequence === retained?.sequence) break;
        if (frames.length >= 512 || (frames.length && size + row.bytes > 4 * MiB)) break;
        frames.push(await this.frame(row));
        size += row.bytes;
      }
      if (!frames.length) return;
      const built = await buildLivePack(s.scope, next(s.confirmed), frames, 1);
      bytes = built.bytes;
      seal = { directory: built.metadata, latestRun: built.latestRun, claim: randomUUID(), runs: s.pending.slice(0, frames.length).map(row => row.run) };
      await this.mutate(state => { state.seal = seal; return { staged: bytes }; });
    } else {
      const saved = await this.volume.get("staged");
      if (!saved) throw new Error("Lost sealed object");
      bytes = saved;
    }
    const d = readDirectory(s.scope, JSON.stringify(seal.directory));
    const runs = seal.runs;
    if (d.first !== next(s.confirmed) || sha256(bytes) !== d.hash) throw new Error("Invalid seal");
    const args = { ...prefix(s), ...seal };
    const key = objectKey(s.scope.generation, d);
    type Reply = { key: string; published: boolean };
    const claim = await catalog<Reply>("reserve", args);
    if (claim.key !== key || typeof claim.published !== "boolean") throw new Error("Invalid journal key");
    if (!claim.published) {
      const stored = Buffer.alloc(bytes.length);
      await uploadVerifiedPack("live-history/" + key, bytes, d.hash, AbortSignal.timeout(45_000), undefined, stored);
      const verified = await verifyLivePack(s.scope, d, stored).catch(error => {
        activity.inc({ operation: "verification_failure" });
        throw error;
      });
      if (verified.some((v, i) => {
        const r = s.pending[i];
        return !r || r.event !== v.event || r.run !== v.run || r.hash !== v.hash || r.bytes !== v.bytes || runs[i] !== v.run;
      })) throw new Error("Journal coverage mismatch");
      const reply = await catalog<Reply>("publish", args);
      if (reply.key !== key || reply.published !== true) throw new Error("Unconfirmed journal publication");
    }
    this.published = d.last;
    await this.mutate(state => {
      state.confirmed = d.last;
      state.proof = { key, last: d.last };
      return {};
    });
    gauge.set({ kind: "last_object" }, bytes.length);
    activity.inc({ operation: "published" });
  }

  private async sweep() {
    const s = this.current;
    if (!s || (s.blocked && !s.checkpointUnconfirmed && !s.unresolvedReservation && !s.recordedDelivery) ||
        s.settled || (!s.closing && !s.pending.length)) return;
    // Publish verified history but retain the pack containing the unresolved frame.
    const retained = s.recordedDelivery?.reservation ?? s.checkpointUnconfirmed;
    if (retained && BigInt(s.confirmed) >= BigInt(retained.sequence)) return;
    if (!s.closing && !s.seal && s.authorityConfirmed === s.confirmed) return;
    if (!s.closing && !s.seal && s.pending.length < 512 && pendingBytes(s) < 4 * MiB && age(s) < 5000) return;
    const remote = await resolveJournal(membership(s.scope));
    if (!remote || remote.generation !== s.scope.generation || remote.epoch !== 0 ||
        (remote.cutoff !== null && (!s.closing || remote.cutoff !== s.captured)) ||
        remote.binding !== s.binding || BigInt(remote.published) < BigInt(s.confirmed) ||
        (remote.published !== s.confirmed && remote.published !== s.seal?.directory.last)) {
      this.paused = true;
      throw new Error("Live journal requires reconciliation");
    }
    this.published = remote.published;
    const input = { ...prefix(s), cutoff: s.captured };
    if (s.closing && remote.state === "open") await catalog("close", input);
    if (s.reclaimed !== s.confirmed) {
      const d = s.seal && readDirectory(s.scope, JSON.stringify(s.seal.directory));
      if (!d || d.first !== next(s.reclaimed) || d.last !== s.confirmed || s.pending[d.count - 1]?.sequence !== d.last ||
          !s.proof || s.proof.last !== d.last || s.proof.key !== objectKey(s.scope.generation, d)) {
        throw new Error("Invalid reclamation proof");
      }
      await catalog("confirm", { ...input, cutoff: s.confirmed, key: s.proof.key });
      await this.mutate(state => {
        const changes: Changes = { staged: null };
        for (const row of state.pending.splice(0, d.count)) changes["frame-" + row.sequence] = null;
        state.reclaimed = d.last;
        delete state.seal;
        return changes;
      });
    } else if (s.pending.length) {
      const done = duration.startTimer({ operation: "publish" });
      try { await this.publish(s); } finally { done(); }
    } else if (s.closing) {
      if (!remote.drained) {
        await catalog("settle", input);
        const { owner, workflow, activation } = membership(s.scope);
        if (!s.protectedSource && !ordinaryScope(s.scope)) await LiveStrategiesRepository.finishStreamingStop(owner, workflow, activation,
          remote.version + ":" + s.scope.source.provenance.activation.graphRevision);
      }
      await this.mutate(state => { state.settled = true; return {}; });
    }
  }

  private flush() {
    return this.work ??= (async () => {
      try {
        await this.sweep();
        this.retries = 0;
      } catch {
        activity.inc({ operation: "retry" });
        // Retry backpressure clears after a successful sweep. Ownership and
        // local durability faults still require an explicit recovery boundary.
        this.retries++;
      }
      const s = this.current;
      gauge.set({ kind: "pending" }, s ? pendingBytes(s) : 0);
      oldest.set(s ? age(s) / 1000 : 0);
      if (s) {
        // Gauge values are samples only. All comparisons and persistence use decimal strings.
        for (const [stage, value] of Object.entries({ captured: s.captured, sealed: s.seal?.directory.last ?? s.confirmed,
          published: this.published ?? s.confirmed, confirmed: s.confirmed, reclaimed: s.reclaimed })) {
          watermarks.set({ stage }, parseInt(value, 10));
        }
      }

    })().finally(() => { this.work = undefined; });
  }

  private schedule(ms: number) {
    if (this.stopping) return;
    this.timer = setTimeout(async () => {
      await this.flush();
      const delay = this.retries ? Math.min(60_000, 1000 * 2 ** Math.min(this.retries, 6)) :
        this.current?.pending.length ? 250 : 10_000;
      this.schedule(delay + Math.random() * delay / 5);
    }, ms);
    this.timer.unref();
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.timer);
    while (this.busy) await delay(25);
    await this.work;
    await this.tail;
    await this.volume.close();
  }
}

let worker: LiveJournal | undefined;
let startupIssue = "Live journal is starting.";
export const protectedLiveJournal = () => {
  if (!worker) throw new Error("Protected live journal unavailable");
  return worker;
};
export const ordinaryLiveJournal = () => {
  if (!worker) throw createError(startupIssue, 503);
  return worker;
};
export const inspectOrdinaryJournalCheckpoint = (owner: string, workflow: string, activation?: string, versionId?: string, revision?: number) =>
  worker?.inspectCheckpoint(owner, workflow, activation, versionId, revision);
export const journalPending = (generation: string, published: string) => worker?.pending(generation, published);
export const liveJournalStatus = () => worker?.status() ?? {
  mode: "disabled",
  tradingWriter: false,
  startupIssue,
};
export const stopLiveJournal = () => worker?.stop();
export async function startLiveJournal() {
  const { LIVE_HISTORY_SPOOL_DIR: dir, LIVE_HISTORY_SPOOL_ID: id } = process.env;
  if (worker) throw new Error("Live journal is already running");
  startupIssue = "Live journal requires LIVE_HISTORY_SPOOL_DIR and LIVE_HISTORY_SPOOL_ID. Run Coreza Setup, then restart the backend.";
  if (!dir || !id) throw new Error(startupIssue);
  startupIssue = "Live journal schema is unavailable. Verify the selected Supabase project in Coreza Setup.";
  const { data, error } = await supabase.rpc("live_journal_ready").abortSignal(AbortSignal.timeout(5000));
  if (error || data !== true) throw new Error("Journal schema unavailable");
  startupIssue = "Live journal could not open the configured volume. Verify the spool directory and ID in Coreza Setup.";
  const volume = await openVolume(dir, id);
  try {
    startupIssue = "Live journal could not recover the configured volume. Preserve the volume for reconciliation.";
    const journal = new LiveJournal(volume);
    await journal.recover();
    worker = journal;
    return journal;
  } catch (error) { await volume.close(); throw error; }
}
