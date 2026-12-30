/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { parseRedisEntryId } from "../live/eventIdentity";
import { offerShadow } from "../live/history/LiveHistoryShadow";
import { isDeepStrictEqual } from "node:util";
import { getRedisCache } from "../config/redis";
import { supabase } from "../config/supabase";
import logger from "../utils/logger";
import { RedisKeys } from "../infra/redisKeys";
import { decodeReferenceCheckpointMarker, referenceCheckpointMarkerLua } from "../utils/streamCheckpointMarker";
import { streamHistoryRedisIdentity, STOP_RETIREMENT_FIELD } from "../utils/streamHistoryGate";
import { validLiveGraphReference } from "../utils/redisRunStorage";
import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
import { WorkflowRunRepository } from "../workflow/WorkflowRunRepository";
import { LIVE_TIMING_ENABLED, countHistory, countLive, observeHistoryBytes, observeHistoryCandidate,
  observeHistoryPublish, observeStage, timingNow } from "../utils/liveTiming";
import { IsolatedOwnershipJournal, MAX_SCOPES } from "../live/redis/isolatedOwnershipJournal";
import { activationRootKey } from "../live/redis/activationBootstrap";
import { financialAuthorityAnchor } from "../live/redis/protectedPortfolioContinuity";
import { copySourceBinding, sameSourceBinding } from "../live/protectedDelivery";
import type { SourceBinding } from "../live/eventLedger";
import type { IsolatedOwnershipOptions, IsolatedRedisOwnershipAuthority, RunnerApproval, OutcomeDrainAck } from "../live/redis/redisOwnershipAuthority";

import { financialAllocation, type OrderEvidence } from "../live/redis/orderIntentState";
import { MAX_RECOVERY_EVENTS, readRecoveryObservation } from "../live/redis/orderRecovery";
import { PortfolioManager } from "../simulation/PortfolioManager";
import { orderDigest } from "../live/orderIdentity";
import { durableFillId } from "../live/fillIdentity";
import { encodeRecord } from "../live/redis/recordBytes";

export type ProtectedLifecycleOptions = Readonly<{
  initialization?: IsolatedOwnershipOptions;
  inspection?: IsolatedOwnershipOptions;
  recovery?: IsolatedOwnershipOptions;
  control?: IsolatedOwnershipOptions;
  financial?: Readonly<{
    inspection: IsolatedOwnershipOptions;
    recovery: IsolatedOwnershipOptions;
    /** Trusted isolated fixture evidence only. This callback has no dispatch capability. */
    observe: (order: OrderEvidence, signal: AbortSignal) => Promise<readonly unknown[]>;
  }>;
}>;

// RESP2 arrays of bulk strings, including the array header and both CRLFs per value.
// Only used for diagnostics. The client has already materialized fetch replies.
function respBytes(parts: string[]): number {
  let bytes = 3 + String(parts.length).length;
  for (const part of parts) {
    const size = Buffer.byteLength(part);
    bytes += size + String(size).length + 5;
  }
  return bytes;
}

// Only the managed writer's known descriptor can be projected without losing fields.
const managedFields = new Set([
  "id", "workflow_id", "initiated_by", "status", "started_at", "completed_at", "completed_clock_verified",
  "source", "workflow_version_id", "source_workflow_revision", "node_count", "edge_count", "variable_revision",
  "execution_id", "history_activation_id", "unlinked_history", "result", "error_message", "live_pack_entry",
]);

type ApprovalPurpose = NonNullable<Parameters<IsolatedOwnershipOptions["authorize"]>[3]>;
type OrderedApproval = NonNullable<RunnerApproval["scopes"][number]["ordered"]>;
type ApprovalEvidence = Parameters<IsolatedOwnershipOptions["authorize"]>[4];
const OBSERVATION_ORDER = { order: 0, fill: 1, terminal: 2 } as const;

function compareRecoveryObservations(left: ReturnType<typeof readRecoveryObservation>, right: ReturnType<typeof readRecoveryObservation>) {
  if (left.kind !== "fill" || right.kind !== "fill") return OBSERVATION_ORDER[left.kind] - OBSERVATION_ORDER[right.kind];
  const byTime = left.executedAtMs - right.executedAtMs;
  if (byTime) return byTime;
  const leftId = durableFillId(left.identity), rightId = durableFillId(right.identity);
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

/**
 * RunSyncService - Periodically syncs workflow runs from Redis to Supabase
 *
 * This service reduces database write load by:
 * 1. Storing workflow run metadata in Redis during high-frequency execution
 * 2. Batch syncing completed runs to Supabase every N seconds
 * 3. Cleaning up synced runs from Redis
 *
 * Pending lists are user-scoped: `runqueue:userId:${userId}:pending`
 * Active users are discovered from: `registry:runs:pending`
 * Data keys are user-scoped: `run:userId:${userId}:runId:${runId}`
 */
export class RunSyncService {
  private static instance: RunSyncService;
  private syncInterval: NodeJS.Timeout | null = null;
  private readonly SYNC_INTERVAL_MS = 10000; // 10 seconds
  private readonly BATCH_SIZE = 500;
  private readonly runRepository = new WorkflowRunRepository();
  private nextHistoryCleanupAt = 0;
  private isRunning = false;
  // Separate the bounded streaming queue from the legacy trim-on-write queue.
  private readonly runPages = [
    { cursor: "0", users: [] as string[], offsets: new Map<string, number>() },
    { cursor: "0", users: [] as string[], offsets: new Map<string, number>() },
  ];
  private readonly financialPasses = new Set<string>();
  private readonly lastFinancialOrder = new Map<string, string>();
  private protectedOptions: IsolatedOwnershipOptions | undefined;
  private retentionOptions: IsolatedOwnershipOptions | undefined;
  private protectedLifecycle: ProtectedLifecycleOptions | undefined;
  private protectedRoots: readonly string[] = [];
  private readonly protectedPasses = new Map<string, { controller: AbortController; work: Promise<void> }>();
  private protectedCursor = 0;
  private readonly protectedHistoryNext = new Set<string>();
  private readonly continuousMaintenance = new Map<string, { source: SourceBinding; live: () => boolean;
    reclaim: (options: IsolatedOwnershipOptions, signal: AbortSignal, source: SourceBinding) => Promise<"reclaimed" | "deferred" | "uncertain"> }>();

  private constructor() {}

  static getInstance(): RunSyncService {
    if (!RunSyncService.instance) {
      RunSyncService.instance = new RunSyncService();
    }
    return RunSyncService.instance;
  }

  /** Registration comes from the existing actual isolated reader/publisher
   * manager, not a user request or a newly created worker. */
  registerContinuousMaintenance(source: SourceBinding, coordinator: {
    live: () => boolean; reclaim: (options: IsolatedOwnershipOptions, signal: AbortSignal, source: SourceBinding) => Promise<"reclaimed" | "deferred" | "uncertain">;
  }): void {
    const root = activationRootKey(source.provenance.activation);
    for (const [key, entry] of this.continuousMaintenance) if (!entry.live()) this.continuousMaintenance.delete(key);
    if (!root || this.continuousMaintenance.has(root) || this.continuousMaintenance.size >= MAX_SCOPES || !coordinator.live())
      throw new Error("Continuous maintenance participant conflict");
    this.continuousMaintenance.set(root, { source: copySourceBinding(source), ...coordinator });
  }

  /**
   * Start the periodic sync service
   */
  start(protectedOptions?: IsolatedOwnershipOptions, retention?: IsolatedOwnershipOptions, lifecycle?: ProtectedLifecycleOptions): void {
    if (protectedOptions && !this.protectedOptions) {
      const { principal, ...target } = protectedOptions.target;
      const principals = new Set([principal]);
      for (const role of [retention, lifecycle?.initialization, lifecycle?.inspection, lifecycle?.recovery, lifecycle?.control]) {
        if (!role) continue;
        const { principal: rolePrincipal, ...roleTarget } = role.target;
        if (role.manifestSha256 !== protectedOptions.manifestSha256 || role.journalDirectory !== protectedOptions.journalDirectory ||
            principals.has(rolePrincipal) || !isDeepStrictEqual(target, roleTarget)) throw new Error("Mismatched protected lifecycle role");
        principals.add(rolePrincipal);
      }
      this.protectedLifecycle = lifecycle && { ...lifecycle };
      this.protectedRoots = IsolatedOwnershipJournal.reportingRoots(protectedOptions.manifest, protectedOptions.manifestSha256);
      this.protectedOptions = protectedOptions;
      this.retentionOptions = retention;
    }
    if (this.syncInterval) {
      if (protectedOptions) this.runProtectedPass();
      else logger.warn("RunSyncService already running");
      return;
    }

    logger.info(
      { intervalMs: this.SYNC_INTERVAL_MS },
      "Starting RunSyncService",
    );

    // Run immediately on start
    this.syncPendingRuns(Infinity, "startup");
    this.runProtectedPass();

    // Then run periodically
    this.syncInterval = setInterval(() => {
      this.syncPendingRuns(Infinity, "timer");
      this.runProtectedPass();
    }, this.SYNC_INTERVAL_MS);
  }

  /**
   * Stop the periodic sync service
   */
  async stop(): Promise<void> {
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
      logger.info("RunSyncService stopped");
    }
    const manifest = this.protectedOptions?.manifest;
    const enrollment = manifest?.financial;
    const financial = this.protectedLifecycle?.financial;
    if (manifest && enrollment && financial) {
      const anchors = [financial.inspection, financial.recovery].map(role =>
        financialAuthorityAnchor(role.manifestSha256, enrollment.domainId, role.target));
      for (const { evidence } of manifest.scopes) {
        if (anchors.some(anchor => PortfolioManager.existingProtectedInstance(evidence.source, enrollment.reconciliationGeneration, anchor))) {
          const { tenantId, reportingActivationId } = evidence.source.provenance.activation;
          PortfolioManager.retireInstance(tenantId, reportingActivationId);
        }
      }
    }
    this.protectedOptions = undefined;
    this.retentionOptions = undefined;
    this.protectedLifecycle = undefined;
    this.protectedRoots = [];
    this.protectedHistoryNext.clear();
    this.lastFinancialOrder.clear();
    const passes = [...this.protectedPasses.values()];
    for (const { controller } of passes) controller.abort();
    // Keep even a non-cooperating callback tracked and fenced across a restart.
    if (passes.length) await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        logger.warn({ count: this.protectedPasses.size }, "Protected reporting still draining after cancellation");
        resolve();
      }, 5_000);
      void Promise.all(passes.map(pass => pass.work)).then(() => { clearTimeout(timer); resolve(); });
    });
  }

  /** Coalesced wake after a confirmed ACK; no additional queue or worker. */
  requestContinuousPass(source: SourceBinding): void {
    const root = activationRootKey(source.provenance.activation);
    const entry = root && this.continuousMaintenance.get(root);
    if (root && entry && sameSourceBinding(entry.source, source) && entry.live() && this.protectedRoots.includes(root))
      this.runProtectedPass(root);
  }

  requestProtectedPass(source: SourceBinding): void {
    const root = activationRootKey(source.provenance.activation);
    if (root && this.protectedRoots.includes(root)) this.runProtectedPass(root);
  }

  /** A drain uses the same bounded scope slot and shutdown cancellation as scheduled work. */
  async acknowledgeProtectedDrain(source: SourceBinding, expected: OutcomeDrainAck, signal?: AbortSignal): Promise<boolean> {
    const config = this.protectedLifecycle?.recovery;
    const root = activationRootKey(source.provenance.activation);
    if (!config || !root || !this.protectedRoots.includes(root) || this.protectedPasses.has(root) ||
        this.protectedPasses.size >= MAX_SCOPES || signal?.aborted || config.signal?.aborted ||
        !Number.isFinite(expected.deadline) || performance.now() >= expected.deadline) return false;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(Math.max(0, Math.floor(expected.deadline - performance.now())));
    const scopedSignal = AbortSignal.any([controller.signal, timeout, ...(signal ? [signal] : []),
      ...(config.signal ? [config.signal] : []), ...(this.protectedOptions?.signal ? [this.protectedOptions.signal] : [])]);
    const work = (async () => {
      const { openIsolatedRedisOwnershipAuthority } = await import("../live/redis/redisOwnershipAuthority");
      scopedSignal.throwIfAborted();
      const authority = await openIsolatedRedisOwnershipAuthority({ ...config, signal: scopedSignal,
        authorize: async (identity, openingSignal) => {
          openingSignal?.throwIfAborted();
          const approval = await config.authorize(identity, openingSignal, copySourceBinding(source), "recoverOutcome");
          const binding = approval?.scopes.find(entry => sameSourceBinding(entry.source, source));
          const ordered = binding?.ordered;
          return !openingSignal?.aborted && approval?.session === "outcomeAck" && binding &&
            ordered?.kind === "inspect" && ordered.recovery && !ordered.recovery.reclaim &&
            ordered.recovery.control === expected.control && ordered.recovery.activationStateSha256 === expected.stateSha256
            ? { ...approval, scopes: [binding] } : null;
        },
      });
      try {
        scopedSignal.throwIfAborted();
        const result = await authority.recoverOutcome(source, { entryId: expected.entryId, deadline: expected.deadline });
        return !scopedSignal.aborted && result.kind === "applied" && result.value.kind === "committed" &&
          !!result.value.receipt && result.value.claim.delivery.entryId === expected.entryId;
      } finally { await authority.closeAndDrain(); }
    })().catch(() => false).finally(() => { this.protectedPasses.delete(root); });
    this.protectedPasses.set(root, { controller, work: work.then(() => undefined) });
    return work;
  }

  private runProtectedPass(preferred?: string): void {
    const options = this.protectedOptions;
    if (!options || options.signal?.aborted) return;
    if (this.protectedPasses.size >= MAX_SCOPES) {
      logger.warn({ count: this.protectedPasses.size }, "Protected scope backlog");
      return;
    }
    // Advance before any I/O. One stuck approval can occupy only its own slot.
    for (let i = 0; i < this.protectedRoots.length; i++) {
      const root = preferred ?? this.protectedRoots[this.protectedCursor % this.protectedRoots.length];
      if (!preferred) this.protectedCursor = (this.protectedCursor + 1) % this.protectedRoots.length;
      if (this.protectedPasses.has(root)) { if (preferred) return; continue; }
      const controller = new AbortController();
      const abort = () => controller.abort();
      options.signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(() => {
        logger.warn("Protected reporting scope timed out");
        abort();
      }, 30_000);
      // Alternate priority before I/O so a timed-out action cannot starve the
      // other path for this root. The existing slot still tracks actual work.
      const historyFirst = this.protectedHistoryNext.delete(root);
      if (this.protectedLifecycle && !historyFirst) this.protectedHistoryNext.add(root);
      const work = this.syncNextProtectedScope(root, options, controller.signal, this.retentionOptions,
        this.protectedLifecycle, historyFirst).catch(() => {
        logger.warn("Protected run sync deferred");
      }).finally(() => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        this.protectedPasses.delete(root);
      });
      this.protectedPasses.set(root, { controller, work });
      return;
    }
  }

  private async syncNextProtectedScope(root: string, options: IsolatedOwnershipOptions, signal: AbortSignal,
    retention: IsolatedOwnershipOptions | undefined, lifecycle: ProtectedLifecycleOptions | undefined,
    historyFirst: boolean): Promise<void> {
    const { openIsolatedRedisOwnershipAuthority, matchesOutcomeStop } = await import("../live/redis/redisOwnershipAuthority");
    signal.throwIfAborted();
    const journal = await IsolatedOwnershipJournal.open(options.journalDirectory, options.manifest, options.manifestSha256);
    signal.throwIfAborted();
    const scope = journal.scopeByRoot(root);
    if (scope?.admission?.kind !== "ordered_synthetic_v2") return;
    const source = scope.evidence.source;
    const continuous = scope.admission.profile === "continuous_v1";
    const registration = await journal.status(scope, "source");
    if (registration.kind === "fresh") return;

    // The journal supplies scheduling inventory. Each action still opens a fresh
    // scoped session using its own approved principal and current evidence.
    const withAuthority = async <T>(config: IsolatedOwnershipOptions, session: RunnerApproval["session"], purpose: ApprovalPurpose,
      matches: (ordered: OrderedApproval) => boolean,
      work: (authority: IsolatedRedisOwnershipAuthority, scopedSignal: AbortSignal) => Promise<T>,
      evidence?: ApprovalEvidence): Promise<T> => {
      const scopedSignal = config.signal ? AbortSignal.any([signal, config.signal]) : signal;
      scopedSignal.throwIfAborted();
      const authority = await openIsolatedRedisOwnershipAuthority({ ...config, signal: scopedSignal,
        authorize: async (identity, openingSignal) => {
          openingSignal?.throwIfAborted();
          const approval = await config.authorize(identity, openingSignal, copySourceBinding(source), purpose, evidence);
          if (openingSignal?.aborted || approval?.session !== session) return null;
          if (evidence && "financial" in evidence) {
            const expected = evidence.financial;
            const approved = approval.reconciliation;
            if (!approved || approval.financial?.rootDigest !== expected.rootDigest || approved.actionId !== expected.actionId ||
                approved.attemptId !== expected.attemptId || approved.generation !== expected.generation ||
                approved.observations.length !== expected.observations.length ||
                !expected.observations.every(digest => approved.observations.includes(digest))) return null;
          }
          const binding = approval.scopes.find(entry => sameSourceBinding(entry.source, source));
          return binding?.ordered && binding.ordered.reservationId === registration.attempt.id && matches(binding.ordered)
            ? { ...approval, scopes: [binding] } : null;
        },
      });
      try {
        scopedSignal.throwIfAborted();
        return await work(authority, scopedSignal);
      } finally {
        await authority.closeAndDrain();
      }
    };

    if (registration.kind === "attempted") {
      const reporting = await journal.status(scope, "reporting");
      if (reporting.kind === "fresh" || !lifecycle?.initialization) {
        logger.info({ reason: reporting.kind === "fresh" ? "claim_not_started" : "initialization_approval_required" },
          "Protected enrollment deferred");
        return;
      }
      const result = await withAuthority(lifecycle.initialization, "initialization", "resumeInitialization",
        ordered => ordered.kind === "resumeInitialization", authority => authority.resumeOutcomeInitialization(source));
      logger.info({ status: result.kind, ...(result.kind === "rejected" && { reason: result.reason }) },
        "Protected enrollment recovery pass");
      return;
    }

    // An interrupted trim blocks reporting as well as admission. Reuse its
    // exclusive recovery path; the live coordinator owns its own boundary.
    if (continuous) {
      const head = await journal.trimHead(scope);
      if (head.pending || !head.released) {
        const coordinator = this.continuousMaintenance.get(root);
        if (coordinator?.live() || !retention || retention.signal?.aborted) return;
        this.continuousMaintenance.delete(root);
        const result = await withAuthority(retention, "outcomeRetention", "recoverTrim", ordered => ordered.kind === "recoverTrim",
          authority => authority.reclaimActiveOutcome(source, performance.now() + 15_000));
        logger.info({ status: result.kind }, "Protected interrupted reclamation pass");
        return;
      }
    }

    const reportingApproval = (ordered: OrderedApproval) => ordered.kind === "inspect" && !ordered.recovery;
    const enrollment = journal.financial;
    const allocation = enrollment && financialAllocation(enrollment, scope);
    const financial = lifecycle?.financial;
    if (allocation && enrollment && financial && historyFirst && !this.financialPasses.has(allocation.accountKey)) {
      const key = allocation.accountKey;
      const { manifestSha256, target } = financial.inspection;
      const anchor = financialAuthorityAnchor(manifestSha256, enrollment.domainId, target);
      const portfolio = PortfolioManager.existingProtectedInstance(source, enrollment.reconciliationGeneration, anchor);
      const validity = portfolio?.protectedReadValidity();
      try {
        const inventory = await withAuthority(financial.inspection, "financialInspection", "inspectFinancial", reportingApproval,
          authority => authority.readFinancialInventory(source));
        // A fully witnessed prepared abort is terminal for this profile.
        // Retain staged releases until their independent witnesses are repaired.
        const orders = (inventory?.orders ?? []).filter(({ order, pendingAbortRelease }) =>
          !(order.settledBefore !== undefined && order.attempt === null && order.recovery?.released && !pendingAbortRelease));
        const previous = orders.findIndex(item => item.order.intent.action.actionId === this.lastFinancialOrder.get(root));
        const candidate = orders.length ? orders[(previous + 1) % orders.length] : undefined;
        if (inventory && candidate) {
          const { order, observed, pendingAbortRelease } = candidate;
          const preparedOnly = order.settledBefore !== undefined && order.attempt === null;
          this.lastFinancialOrder.set(root, order.intent.action.actionId);
          const scopedSignal = financial.recovery.signal ? AbortSignal.any([signal, financial.recovery.signal]) : signal;
          scopedSignal.throwIfAborted();
          // A staged release needs exact durable reaffirmation, not a fresh
          // broker observation or new strategy action. Independent approval
          // below still binds the retained terminal digest and current root.
          const raw = pendingAbortRelease && order.recovery?.terminal
            ? [order.recovery.terminal] : await financial.observe(order, scopedSignal);
          scopedSignal.throwIfAborted();
          if (Array.isArray(raw) && raw.length > 0 && raw.length <= MAX_RECOVERY_EVENTS) {
            const pending = new Map(raw.map((value: unknown) => {
              const observation = readRecoveryObservation(value);
              return [orderDigest(encodeRecord(observation)), observation] as const;
            }));
            // Never discard contradictory evidence and then release on the
            // remaining subset. Prepared abort accepts one exact terminal only.
            if (preparedOnly && ((order.recovery?.released && !pendingAbortRelease) || pending.size !== 1 ||
                [...pending.values()].some(observation => observation.kind !== "terminal" ||
                  observation.status !== "not_submitted" || observation.nativeOrderId !== null ||
                  observation.clientOrderId !== order.intent.clientOrderId || observation.quantity !== "0" ||
                  observation.notional !== "0" || observation.fee !== "0"))) pending.clear();
            // A grant that can complete the order must evaluate its terminal evidence again.
            for (const [digest, observation] of pending) {
              if (!pendingAbortRelease && (order.recovery?.released || observation.kind !== "terminal") && observed.includes(digest)) pending.delete(digest);
            }
            const observations = [...pending.values()].sort(compareRecoveryObservations);
            const evidence = { actionId: order.intent.action.actionId, attemptId: order.attempt?.attemptId ?? null,
              generation: inventory.generation, rootDigest: inventory.rootDigest, observations: [...pending.keys()] };
            if (observations.length && (!preparedOnly || observations.length === 1) && !this.financialPasses.has(key)) {
              this.financialPasses.add(key);
              await withAuthority(financial.recovery, "financialRecovery", "reconcileFinancial", reportingApproval,
                async (authority, recoverySignal) => {
                  const grant = await authority.beginFinancialRecovery();
                  if (grant.kind !== "granted") {
                    if (grant.kind === "ineligible") logger.info({ reason: grant.reason }, "Protected financial recovery ineligible");
                    return;
                  }
                  let recovered = grant.order.recovery;
                  for (const observation of observations) {
                    recoverySignal.throwIfAborted();
                    const result = await authority.reconcileOrderObservation(observation);
                    if (result.kind !== "reconciled" && result.kind !== "observed") return;
                    recovered = result.order.recovery;
                    if (recovered?.block) return;
                  }
                  if (!recovered?.terminal || recovered.released) return;
                  if (recovered.fills.length) {
                    const projected = await authority.projectRecoveredOrder();
                    if (projected.kind !== "reconciled" && projected.kind !== "observed") return;
                  }
                  recoverySignal.throwIfAborted();
                  const completed = await authority.completeFinancialRecovery();
                  if (completed.kind === "ineligible")
                    logger.info({ reason: completed.reason }, "Protected financial recovery completion ineligible");
                }, { financial: evidence }).finally(() => { this.financialPasses.delete(key); });
            }
          }
        }
      } catch {
        portfolio?.invalidateProtectedSettlement(validity);
        logger.warn("Protected financial recovery deferred");
      }
      signal.throwIfAborted();
    }

    if (lifecycle && !historyFirst) {
      // Keep inspection in its own session. A failed source read cannot close
      // the session used to publish an independently witnessed FULL.
      const observation = await withAuthority(options, "outcomeReporting", "report", reportingApproval,
        authority => authority.inspectOutcomeLifecycle(source));
      signal.throwIfAborted();
      if (observation.kind === "uncertain" || observation.kind === "repair_required") {
        logger.info({ status: observation.kind }, "Protected lifecycle deferred");
        return;
      }
      if (observation.kind === "renewal_pending") {
        logger.info({ status: observation.kind }, "Protected lifecycle deferred");
        if (lifecycle?.inspection) {
          const inspected = await withAuthority(lifecycle.inspection, "recovery", "inspectRenewal",
            ordered => ordered.kind === "inspectRenewal",
            authority => authority.inspectInterruptedRenewal(source));
          logger.info({ status: inspected.kind }, "Protected renewal inspection");
        }
        return;
      }
      if (observation.kind === "trim_pending") {
        if (!retention) {
          logger.info({ reason: "retention_approval_required" }, "Protected trim deferred");
          return;
        }
        const result = await withAuthority(retention, "outcomeRetention", "compact",
          ordered => ordered.kind === "inspect" && !!ordered.recovery && ordered.recovery.control === observation.control &&
            ordered.recovery.activationStateSha256 === observation.stateSha256,
          authority => authority.trimSealedOutcome(source));
        logger.info({ status: result }, "Protected sealed trim recovery pass");
        return;
      }
      if (observation.kind === "recover" || observation.kind === "recover_blocked") {
        if (lifecycle.recovery) {
          const result = await withAuthority(lifecycle.recovery, "outcomeAck", "recoverOutcome",
            ordered => ordered.kind === "inspect" && !!ordered.recovery && ordered.recovery.control === observation.control &&
              ordered.recovery.activationStateSha256 === observation.stateSha256,
            authority => authority.recoverOutcome(source)).catch(() => null);
          signal.throwIfAborted();
          logger.info({ status: result?.kind ?? "approval_unavailable" }, "Protected outcome recovery pass");
          // A successful reaffirmation changes the exact state; inspect again next pass.
          if (result && (result.kind === "applied" || result.kind === "retained" ||
              result.kind === "recovery_required" || result.kind === "uncertain" ||
              (result.kind === "rejected" && result.reason === "revision_conflict"))) return;
        } else {
          logger.info({ reason: "recovery_approval_required" }, "Protected lifecycle deferred");
        }
        // Only an independently approved terminal decision may resolve a blocked
        // source when recovery is unavailable. Its existing CAS and inventory
        // guards still apply; never seal an unresolved ordinary claim here.
        if (observation.kind === "recover") return;
      }
      if ((observation.kind === "blocked" || observation.kind === "recover_blocked" || observation.kind === "idle") && lifecycle?.control) {
        // The provider supplies an explicit stop decision even for idle sources.
        const stop = await journal.status(scope, "stop", true);
        if (stop.kind === "attempted") {
          logger.info({ reason: "stop_evidence_unconfirmed" }, "Protected lifecycle deferred");
          return;
        }
        const result = await withAuthority(lifecycle.control, "outcomeControl", "sealOutcome",
          ordered => ordered.kind === "retire" && ordered.control === observation.control &&
            ordered.activationRevision === observation.revision &&
            (stop.kind === "fresh" || matchesOutcomeStop(stop.attempt.stop, registration.attempt.id, ordered.control, ordered.clean)),
          authority => authority.changeOrderedSource(source), stop.kind === "known" && stop.attempt.stop ? { stop: stop.attempt.stop } : undefined);
        logger.info({ status: result.kind }, "Protected source seal pass");
        return;
      }
      if (observation.kind === "retired" && lifecycle?.control) {
        const result = await withAuthority(lifecycle.control, "outcomeControl", "confirmTerminal",
          ordered => ordered.kind === "terminal" && ordered.control === observation.control &&
            ordered.activationStateSha256 === observation.stateSha256,
          (authority, scopedSignal) => LiveStrategiesRepository.retireProtected(authority, source, scopedSignal));
        logger.info({ status: result }, "Protected retirement pass");
        return;
      }
    }

    const results = await withAuthority(options, "outcomeReporting", "report", reportingApproval,
      (authority, scopedSignal) => this.syncProtectedRuns(authority, scopedSignal));
    if (results.length) logger.info({ statuses: results.map(result => result.status) }, "Protected history pass");
    signal.throwIfAborted();
    if (!retention || retention.signal?.aborted || results.some(result => result.status !== "cleaned")) return;
    const compact = await withAuthority(retention, "outcomeRetention", "compact", ordered => ordered.kind === "inspect",
      async authority => {
        const result = await authority.compactOutcomeHistory(source);
        if (result === "deferred" && !continuous) await authority.trimSealedOutcome(source);
        return result;
      });
    if (continuous && compact !== "uncertain" && !signal.aborted && !retention.signal?.aborted) {
      const coordinator = this.continuousMaintenance.get(root);
      if (coordinator && sameSourceBinding(coordinator.source, source) && coordinator.live()) {
        const result = await coordinator.reclaim(retention, signal, coordinator.source);
        if (result === "uncertain") this.continuousMaintenance.delete(root);
        logger.info({ status: result }, "Protected active reclamation pass");
      } else if (coordinator) this.continuousMaintenance.delete(root);
    }
  }

  /** An independently opened reporting authority supplies its bounded durable inventory on each pass. */
  async syncProtectedRuns(authority: IsolatedRedisOwnershipAuthority, signal?: AbortSignal) {
    const results = [];
    signal?.throwIfAborted();
    for (const work of await authority.pendingOutcomeHistory()) {
      if (signal?.aborted) break;
      const status = await (work.kind === "publish" ? authority.syncOutcomeHistory(work.delivery, signal) :
        authority.cleanOutcomeHistory(work.delivery)).catch(() => "uncertain" as const);
      results.push({ entryId: work.delivery.entryId, status });
      if (authority.status !== "ready") break;
    }
    return results;
  }

  /**
   * Sync pending runs from Redis to Supabase
   */
  async syncPendingRuns(deadline = Infinity, source: "startup" | "timer" | "flush" | "stop" = "stop"): Promise<void> {
    const stage = `history_pass_${source}`;
    if (this.isRunning || Date.now() >= deadline) {
      countLive(stage, this.isRunning ? "busy" : "deadline");
      return;
    }
    const startedAt = timingNow();
    this.isRunning = true;
    try {
      await this.syncPendingQueue(true, deadline);
      await this.syncPendingQueue(false, deadline);
      if (this.syncInterval && Date.now() >= this.nextHistoryCleanupAt && Date.now() < deadline) {
        this.nextHistoryCleanupAt = Date.now() + 60_000;
        try {
          if (await this.runRepository.expireExecutionHistory()) this.nextHistoryCleanupAt = Date.now();
        } catch (error) {
          logger.error({ err: error }, "Failed to expire execution history");
        }
      }
    } finally {
      this.isRunning = false;
      observeStage(stage, startedAt, Date.now() >= deadline ? "deadline" : "settled");
    }
  }

  private async syncPendingQueue(streaming: boolean, deadline: number): Promise<void> {
    if (Date.now() >= deadline) return;
    const stage = streaming ? "history_managed" : "history_legacy";
    const scanStart = timingNow();
    const page = this.runPages[streaming ? 1 : 0];
    const redis = getRedisCache();
    const registry = RedisKeys.registryRunsPending(streaming);
    const emptyRegistry = "if redis.call('LLEN', KEYS[1]) == 0 then return redis.call('SREM', KEYS[2], ARGV[1]) end return 0";
    type Pending = { userId: string; runId: string; data: Record<string, string>;
      row: Record<string, any> & { workflow_id: string; status: string }; reference: boolean; bytes: number };
    try {
      if (!page.users.length) {
        const [cursor, users] = await redis.sscan(registry, page.cursor, "COUNT", 20);
        page.cursor = cursor;
        page.users = [...new Set(users)];
      }
      // Keep the page until discovery finishes. A stop deadline must not discard unvisited users.
      const users = page.users.slice(0, 20);
      if (!users.length) return;
      const quota = Math.max(1, Math.floor(this.BATCH_SIZE / users.length));
      const entries: Array<{ userId: string; runId: string }> = [];
      const fetchedByUser = new Map<string, number>();
      let discoveryErrors = 0;
      let requestBytes = 0;
      const fetchPipeline = redis.pipeline();
      for (const userId of users) {
        if (Date.now() >= deadline) return;
        const queue = RedisKeys.userRunsPending(userId, streaming);
        const offset = page.offsets.get(userId) ?? 0;
        const ids = await redis.lrange(queue, -(offset + quota), -(offset + 1)).catch(() => {
          discoveryErrors++;
          return null;
        });
        if (!ids) continue;
        if (!ids.length) {
          page.offsets.delete(userId);
          if (!offset && Date.now() < deadline) {
            await redis.eval(emptyRegistry, 2, queue, registry, userId).catch(() => { discoveryErrors++; });
          }
          continue;
        }
        const unique = [...new Set(ids)].reverse();
        fetchedByUser.set(userId, ids.length);
        for (const runId of unique) {
          entries.push({ userId, runId });
          const key = RedisKeys.userRun(userId, runId);
          fetchPipeline.hgetall(key);
          if (LIVE_TIMING_ENABLED) requestBytes += respBytes(["hgetall", key]);
        }
      }
      if (discoveryErrors) logger.warn({ count: discoveryErrors, streaming }, "Pending queue discovery incomplete");
      observeStage(`${stage}_scan`, scanStart, discoveryErrors ? "error" : "success");
      if (Date.now() >= deadline) return;
      page.users.splice(0, users.length);
      if (!entries.length) return;
      countHistory(streaming, "candidate", entries.length);
      observeHistoryBytes(streaming, "fetch_request", requestBytes);
      const fetchStart = timingNow();
      const results = await fetchPipeline.exec();
      observeStage(`${stage}_fetch`, fetchStart, results?.length === entries.length ? "settled" : "error");
      if (!results || results.length !== entries.length || Date.now() >= deadline) return;
      const fetchedAt = Date.now();
      const parseStart = timingNow();
      let replyBytes = 0;
      let completeReply = true;
      const pending: Pending[] = [];
      let unresolved = 0;
      const terminal = new Set(["success", "failed", "cancelled"]);
      const validDate = (value: string | undefined): value is string =>
        typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
      const uint = (value: string | undefined): value is string =>
        typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value));
      for (let i = 0; i < entries.length; i++) {
        if (Date.now() >= deadline) return;
        const [error, raw] = results[i];
        const { userId, runId } = entries[i];
        const data = raw as Record<string, string> | undefined;
        if (LIVE_TIMING_ENABLED) {
          if (error || !data) completeReply = false;
          else {
            const fields = Object.entries(data).flat();
            if (fields.every(value => typeof value === "string")) replyBytes += respBytes(fields);
            else completeReply = false;
          }
        }
        if (error || !data || data.id !== runId || data.initiated_by !== userId) { unresolved++; continue; }
        if (!terminal.has(data.status)) continue;
        observeHistoryCandidate(streaming, data, fetchedAt);
        try {
          // Either reference field requires the complete immutable binding; never fall back on a damaged hash.
          const reference = data.workflow_version_id !== undefined || data.source_workflow_revision !== undefined;
          if (data.live_pack_entry !== undefined && (!streaming || data.unlinked_history !== undefined ||
              !parseRedisEntryId(data.live_pack_entry))) { unresolved++; continue; }
          if (!streaming && (data.history_activation_id !== undefined || data.unlinked_history !== undefined)) {
            unresolved++; continue;
          }
          if (streaming && (!reference || !data.history_activation_id || data.history_activation_id !== data.execution_id ||
              (data.unlinked_history !== undefined && data.unlinked_history !== "1") ||
              (data.completed_clock_verified !== undefined && !/^[01]$/.test(data.completed_clock_verified)) ||
              data.result === "" || Object.keys(data).some(field => !managedFields.has(field)))) {
            countLive(stage, "descriptor_mismatch");
            unresolved++; continue;
          }
          if (!reference && data.source === "stream" && (data.nodes === undefined || data.edges === undefined)) {
            unresolved++; continue;
          }
          // Older managed stream writers omitted this field until the first variable commit.
          const variableRevision = data.variable_revision ?? (streaming ? "0" : "");
          if (reference && (!validLiveGraphReference({ workflow_version_id: data.workflow_version_id,
              source_workflow_revision: data.source_workflow_revision }) || data.source !== "stream" ||
              !data.execution_id || !data.workflow_id || data.nodes !== undefined || data.edges !== undefined ||
              !validDate(data.started_at) || !validDate(data.completed_at) || data.completed_at < data.started_at ||
              !uint(data.node_count) || !uint(data.edge_count) ||
              !/^(0|[1-9][0-9]*)$/.test(variableRevision))) { unresolved++; continue; }
          const result = data.result ? JSON.parse(data.result) : null;
          if (reference && ((result !== null && (typeof result !== "object" || Array.isArray(result))) ||
              (data.status === "success" && result === null))) { unresolved++; continue; }
          const row = {
            id: runId, workflow_id: data.workflow_id, initiated_by: userId, status: data.status,
            started_at: data.started_at, completed_at: data.completed_at || new Date().toISOString(),
            result, error_message: data.error_message || null,
            ...(reference ? {
              workflow_version_id: data.workflow_version_id,
              source_workflow_revision: data.source_workflow_revision,
              execution_id: streaming && data.unlinked_history === "1" ? null : data.execution_id,
              ...(streaming ? { history_activation_id: data.history_activation_id } : {}),
              node_count: Number(data.node_count), edge_count: Number(data.edge_count),
              variable_revision: variableRevision,
            } : {
              ...(data.nodes ? { nodes: JSON.parse(data.nodes) } : {}),
              ...(data.edges ? { edges: JSON.parse(data.edges) } : {}),
              ...(data.node_count ? { node_count: parseInt(data.node_count, 10) } : {}),
              ...(data.edge_count ? { edge_count: parseInt(data.edge_count, 10) } : {}),
              ...(data.execution_id ? { execution_id: data.execution_id } : {}),
              ...(data.variable_revision ? { variable_revision: data.variable_revision } : {}),
            }),
          };
          // Old queue entries still carry the full result alongside the pack tag.
          pending.push({ userId, runId, data, row, reference, bytes: Buffer.byteLength(JSON.stringify(row)) + 1 });
        } catch { unresolved++; }
      }
      observeStage(`${stage}_parse`, parseStart);
      if (completeReply) observeHistoryBytes(streaming, "fetch_reply", replyBytes);
      // One aggregate row budget; split SQL by format and payload size. A single
      // larger existing result is sent alone, never truncated to meet the batch target.
      const verified: Pending[] = [];
      const MAX_BATCH_BYTES = 4 * 1024 * 1024;
      for (const reference of [false, true]) {
        let batch: Pending[] = [];
        let bytes = 2;
        const publish = async () => {
          if (!batch.length) return;
          const current = batch;
          // Row estimates include a comma per row. Remove the trailing comma and include the RPC wrapper.
          const bodyBytes = bytes - 1 + (reference ? '{"p_rows":}'.length : 0);
          batch = []; bytes = 2;
          if (Date.now() >= deadline) { unresolved += current.length; return; }
          countHistory(streaming, "submitted", current.length);
          observeHistoryBytes(streaming, "sql_request", bodyBytes);
          const timeout = AbortSignal.timeout(Math.max(1, Math.min(5_000, deadline - Date.now())));
          const liveRuns = LIVE_TIMING_ENABLED ? current.filter(run => run.data.source === "stream") : [];
          const startedAt = liveRuns.length ? timingNow() : 0;
          const confirmed: Pending[] = [];
          try {
            if (reference) {
              const { data, error } = await supabase.rpc("publish_reference_live_runs", { p_rows: current.map(run => run.row) })
                .abortSignal(timeout);
              if (!error && Array.isArray(data) && data.length === current.length) {
                for (let i = 0; i < current.length; i++) {
                  if (data[i]?.id === current[i].runId && data[i]?.status === "verified") confirmed.push(current[i]);
                }
              }
            } else {
              const { error } = await supabase.from("workflow_runs").upsert(current.map(run => run.row), { onConflict: "id" })
                .abortSignal(timeout);
              if (!error) confirmed.push(...current);
            }
          } catch { /* Ambiguous publication leaves source for retry. */ }
          finally {
            if (liveRuns.length) {
              observeStage("history_sql_upsert", startedAt, confirmed.length === current.length ? "success" : "error");
              const publishedAt = Date.now();
              for (const run of confirmed) if (run.data.source === "stream") {
                observeHistoryPublish(run.data.completed_at, publishedAt, run.data.completed_clock_verified === "1");
              }
            }
          }
          countHistory(streaming, "confirmed", confirmed.length);
          verified.push(...confirmed);
          if (streaming && reference) for (const run of confirmed) {
            if (run.data.live_pack_entry === undefined) offerShadow(run.data);
          }
          unresolved += current.length - confirmed.length;
        };
        for (const run of pending) {
          if (run.reference !== reference) continue;
          if (batch.length && (batch.length >= 100 || bytes + run.bytes > MAX_BATCH_BYTES)) await publish();
          batch.push(run); bytes += run.bytes;
        }
        await publish();
      }
      // SQL exact receipt first, then scoped conditional cleanup. The comparison
      // deliberately uses the enumerated key and fetched fields, not hash-provided keys.
      if (Date.now() >= deadline) return; // SQL-verified hashes can be retried after restart.
      const heldRunByGate = new Map<string, string>();
      if (streaming && verified.length) {
        const gates = [...new Set(verified.map(run =>
          RedisKeys.streamHistoryGate(run.userId, run.data.workflow_id, run.data.history_activation_id)))];
        const inspect = redis.pipeline();
        for (const gate of gates) inspect.hget(gate, "checkpointUnconfirmed");
        const results = await inspect.exec();
        for (const [index, gate] of gates.entries()) {
          const [error, value] = results?.[index] ?? [];
          const marker = !error && typeof value === "string" && decodeReferenceCheckpointMarker(value);
          if (marker) heldRunByGate.set(gate, marker.runId);
        }
      }
      let cleanupBytes = 0;
      const cleanup = redis.pipeline();
      for (const run of verified) {
        if (Date.now() >= deadline) return;
        const fields = run.reference ? Object.entries(run.data) : [
          ["id", run.runId], ["initiated_by", run.userId], ["status", run.data.status],
          ...(run.data.completed_at !== undefined ? [["completed_at", run.data.completed_at]] : []),
        ];
        const script = `
          ${streaming ? referenceCheckpointMarkerLua : ""}
          local lt = redis.call('TYPE', KEYS[2]).ok
          local st = redis.call('TYPE', KEYS[3]).ok
          if (lt ~= 'list' and lt ~= 'none') or (st ~= 'set' and st ~= 'none') then return 0 end
          if ARGV[3] == '1' and redis.call('HLEN', KEYS[1]) ~= (#ARGV - 4) / 2 then return 0 end
          if ARGV[3] ~= '1' and (redis.call('HEXISTS', KEYS[1], 'workflow_version_id') == 1
            or redis.call('HEXISTS', KEYS[1], 'source_workflow_revision') == 1
            or redis.call('HEXISTS', KEYS[1], 'history_activation_id') == 1
            or redis.call('HEXISTS', KEYS[1], 'live_pack_entry') == 1
            or redis.call('HEXISTS', KEYS[1], 'unlinked_history') == 1) then return 0 end
          for i = 5, #ARGV, 2 do
            if redis.call('HGET', KEYS[1], ARGV[i]) ~= ARGV[i+1] then return 0 end
          end
          local removed
          if #KEYS == 5 then
            local pending = redis.call('HGET', KEYS[4], 'pending')
            local phase = redis.call('HGET', KEYS[4], 'phase')
            local graph = redis.call('HGET', KEYS[1], 'workflow_version_id') .. ':' .. redis.call('HGET', KEYS[1], 'source_workflow_revision')
            local mark = redis.call('HGET', KEYS[4], 'checkpointUnconfirmed')
            local delivery = redis.call('HGET', KEYS[4], 'referenceDelivery')
            if delivery then
              local run, entry = decodeReferenceMarker(delivery)
              if not run or (mark and mark ~= delivery)
                or redis.call('HGET', KEYS[4], 'run:' .. run) ~= 'pending:' .. entry then return -1 end
              if run == ARGV[1] and not mark then return -3 end
            end
            local held
            if mark then
              local entry
              held, entry = decodeReferenceMarker(mark)
              if not held or held ~= ARGV[4]
                or redis.call('HGET', KEYS[4], 'run:' .. held) ~= 'pending:' .. entry
                or not redis.call('LPOS', KEYS[2], held)
                or redis.call('TYPE', KEYS[5]).ok ~= 'hash' then return -1 end
              local candidate = redis.call('HMGET', KEYS[5], 'id', 'initiated_by', 'workflow_id',
                'execution_id', 'history_activation_id', 'workflow_version_id', 'source_workflow_revision')
              if candidate[1] ~= held or candidate[2] ~= ARGV[2]
                or candidate[3] ~= redis.call('HGET', KEYS[1], 'workflow_id')
                or candidate[4] ~= redis.call('HGET', KEYS[1], 'execution_id')
                or candidate[5] ~= candidate[4] or not candidate[6] or not candidate[7]
                or candidate[6] .. ':' .. candidate[7] ~= graph then return -1 end
            end
            if redis.call('HGET', KEYS[4], 'server') ~= ${streamHistoryRedisIdentity}
              or redis.call('HGET', KEYS[4], 'graph') ~= graph or (phase ~= 'open' and phase ~= 'closed')
              or not validPendingRun(redis.call('HGET', KEYS[4], 'run:' .. ARGV[1]))
              or redis.call('HEXISTS', KEYS[4], 'journalReservation') == 1
              or redis.call('HEXISTS', KEYS[4], 'journalReceipt') == 1
              or not pending or not string.match(pending, '^[1-9]%d*$') or tonumber(pending) > 10000
              or redis.call('HEXISTS', KEYS[4], 'startupOwner') ~= 1
              or redis.call('HLEN', KEYS[4]) ~= 5 + redis.call('HEXISTS', KEYS[4], 'stopOwner') + tonumber(pending) + (mark and 1 or 0)
                + redis.call('HEXISTS', KEYS[4], 'readerSource') + (delivery and 1 or 0)
                + (phase == 'closed' and redis.call('HEXISTS', KEYS[4], '${STOP_RETIREMENT_FIELD}') or 0)
              or redis.call('SISMEMBER', KEYS[3], ARGV[2]) ~= 1 then return 0 end
            if held == ARGV[1] then return -2 end
            removed = redis.call('LREM', KEYS[2], 0, ARGV[1])
            if removed == 0 then return 0 end
          end
          redis.call('DEL', KEYS[1])
          if not removed then removed = redis.call('LREM', KEYS[2], 0, ARGV[1]) end
          if redis.call('LLEN', KEYS[2]) == 0 then redis.call('SREM', KEYS[3], ARGV[2]) end
          if #KEYS == 5 then
            redis.call('HINCRBY', KEYS[4], 'pending', -1)
            redis.call('HDEL', KEYS[4], 'run:' .. ARGV[1])
          end
          return removed + 1`;
        const gate = streaming
          ? RedisKeys.streamHistoryGate(run.userId, run.data.workflow_id, run.data.history_activation_id) : undefined;
        const heldRun = gate ? heldRunByGate.get(gate) : undefined;
        // Declare the descriptor key up front and verify its marker again in Lua.
        const keys = gate ? 5 : 3;
        const args = [RedisKeys.userRun(run.userId, run.runId),
          RedisKeys.userRunsPending(run.userId, streaming), registry,
          ...(gate ? [gate, RedisKeys.userRun(run.userId, heldRun ?? run.runId)] : []),
          run.runId, run.userId, run.reference ? "1" : "0", heldRun ?? "",
          ...fields.flat()];
        if (LIVE_TIMING_ENABLED) cleanupBytes += respBytes(["eval", script, String(keys), ...args]);
        cleanup.eval(script, keys, ...args);
      }
      const removedByUser = new Map<string, number>();
      if (verified.length) {
        if (Date.now() >= deadline) return;
        observeHistoryBytes(streaming, "cleanup_request", cleanupBytes);
        const cleanupStart = timingNow();
        const replies = await cleanup.exec();
        let cleaned = 0;
        for (let i = 0; i < verified.length; i++) {
          const [error, value] = replies?.[i] ?? [];
          if (!error && typeof value === "number" && value >= 1) {
            cleaned++;
            const userId = verified[i].userId;
            removedByUser.set(userId, (removedByUser.get(userId) ?? 0) + value - 1);
          } else {
            unresolved++;
            if (!error && value === -1) countLive(stage, "invalid_checkpoint_marker");
            if (!error && value === -2) countLive(stage, "checkpoint_unconfirmed");
            if (!error && value === -3) countLive(stage, "delivery_unsettled");
          }
        }
        countHistory(streaming, "cleaned", cleaned);
        observeStage(`${stage}_cleanup`, cleanupStart, cleaned === verified.length ? "success" : "error");
      }
      countHistory(streaming, "unresolved", unresolved);
      for (const [userId, count] of fetchedByUser) {
        const next = (page.offsets.get(userId) ?? 0) + Math.max(0, count - (removedByUser.get(userId) ?? 0));
        page.offsets.delete(userId);
        if (next > 0 && next < 10000) page.offsets.set(userId, next);
      }
      while (page.offsets.size > 1024) page.offsets.delete(page.offsets.keys().next().value!);
      if (unresolved) logger.warn({ count: unresolved }, "Pending run history unresolved; retained for retry or reconciliation");
    } catch {
      countLive(stage, "error");
      // Redis errors can carry EVAL arguments, including the entire result.
      logger.error({ streaming }, "RunSyncService error during sync");
    }
  }

  /** Bounded shutdown drain; unresolved evidence is never discarded to finish. */
  async flushAll(): Promise<void> {
    const redis = getRedisCache();
    const deadline = Date.now() + 10_000;
    const pending = async () => (await redis.scard(RedisKeys.registryRunsPending())) +
      (await redis.scard(RedisKeys.registryRunsPending(true)));
    for (let pass = 0; pass < 50 && Date.now() < deadline; pass++) {
      if (await pending() === 0) return;
      if (this.isRunning) {
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }
      await this.syncPendingRuns(deadline, "flush");
    }
    if (await pending() !== 0) {
      throw new Error("Run history flush incomplete; pending records retained");
    }
  }

  /**
   * Get stats about pending runs
   */
  async getStats(): Promise<{ pendingCount: number }> {
    const redis = getRedisCache();
    let pendingCount = 0;
    for (const streaming of [false, true]) {
      const activeUsers = await redis.smembers(RedisKeys.registryRunsPending(streaming));
      for (const userId of activeUsers) {
        pendingCount += await redis.llen(RedisKeys.userRunsPending(userId, streaming));
      }
    }
    return { pendingCount };
  }
}

export default RunSyncService.getInstance();
