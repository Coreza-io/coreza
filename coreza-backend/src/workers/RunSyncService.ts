/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { isDeepStrictEqual } from "node:util";
import { getRedisCache } from "../config/redis";
import { supabase } from "../config/supabase";
import logger from "../utils/logger";
import { RedisKeys } from "../infra/redisKeys";
import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
import { WorkflowRunRepository } from "../workflow/WorkflowRunRepository";
import { LIVE_TIMING_ENABLED, observeHistoryPublish, observeStage, timingNow } from "../utils/liveTiming";
import { IsolatedOwnershipJournal, MAX_SCOPES } from "../live/redis/isolatedOwnershipJournal";
import { activationRootKey } from "../live/redis/activationBootstrap";
import { financialAuthorityAnchor } from "../live/redis/protectedPortfolioContinuity";
import { copySourceBinding, sameSourceBinding } from "../live/protectedDelivery";
import type { SourceBinding } from "../live/eventLedger";
import type { IsolatedOwnershipOptions, IsolatedRedisOwnershipAuthority, RunnerApproval, OutcomeDrainAck } from "../live/redis/redisOwnershipAuthority";

import { financialAllocation, type OrderEvidence } from "../live/redis/orderIntentState";
import { contradictsPreparedAbort, isPreparedAbortObservation, MAX_RECOVERY_EVENTS, readRecoveryObservation } from "../live/redis/orderRecovery";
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
    this.syncPendingRuns();
    this.runProtectedPass();

    // Then run periodically
    this.syncInterval = setInterval(() => {
      this.syncPendingRuns();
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
    const { openIsolatedRedisOwnershipAuthority, matchesOutcomeStop, deferInspectedPortfolioDispute } = await import("../live/redis/redisOwnershipAuthority");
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
        const orders = inventory?.orders ?? [];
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
            if (preparedOnly && order.recovery?.released && !pendingAbortRelease) {
              // Approved recovery records a late contradiction without changing the
              // historical zero-effect release or applying an economic fill.
              const contradiction = [...pending].find(([, observation]) => contradictsPreparedAbort(order, observation));
              pending.clear();
              if (contradiction && !observed.includes(contradiction[0])) {
                deferInspectedPortfolioDispute(inventory, order.intent.action.actionId, contradiction[1]);
                pending.set(...contradiction);
                logger.warn("Protected prepared abort has contradictory recovery evidence");
              }
            } else if (preparedOnly && (pending.size !== 1 ||
                [...pending.values()].some(observation => !isPreparedAbortObservation(order, observation)))) {
              // Before release, a contradictory sample prevents zero-effect completion.
              pending.clear();
            }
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
                  const lateObservation = preparedOnly && order.recovery?.released && !pendingAbortRelease ? observations[0] : undefined;
                  const grant = await authority.beginFinancialRecovery(lateObservation);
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
  async syncPendingRuns(): Promise<void> {
    if (this.isRunning) {
      logger.debug("Sync already in progress, skipping");
      return;
    }

    this.isRunning = true;
    const redis = getRedisCache();

    try {
      const activeUsers = await redis.smembers(RedisKeys.registryRunsPending());
      if (activeUsers.length === 0) {
        return;
      }

      logger.debug({ count: activeUsers.length }, "Processing users with pending runs");

      // Fetch run data for each active user's pending queue
      const parsedEntries: Array<{ userId: string; runId: string }> = [];
      const fetchPipeline = redis.pipeline();

      for (const userId of activeUsers) {
        const pendingEntries = await redis.lrange(
          RedisKeys.userRunsPending(userId),
          0,
          this.BATCH_SIZE - 1,
        );

        if (pendingEntries.length === 0) {
          await redis.srem(RedisKeys.registryRunsPending(), userId);
          continue;
        }

        for (const runId of pendingEntries) {
          parsedEntries.push({ userId, runId });
          fetchPipeline.hgetall(RedisKeys.userRun(userId, runId));
        }
      }

      if (parsedEntries.length === 0) {
        return;
      }

      const results = await fetchPipeline.exec();
      if (!results) {
        return;
      }

      const runs: Array<{
        id: string;
        workflow_id: string;
        initiated_by: string;
        status: string;
        started_at: string;
        completed_at?: string;
        result?: string;
        error_message?: string;
        nodes?: string;
        edges?: string;
        node_count?: string;
        edge_count?: string;
        execution_id?: string;
        variable_revision?: string;
        source?: string;
        completedClockVerified: boolean;
      }> = [];

      for (let i = 0; i < parsedEntries.length; i++) {
        const [err, runData] = results[i];
        if (err || !runData || !(runData as Record<string, string>).id) {
          continue;
        }

        const data = runData as Record<string, string>;
        runs.push({
          id: data.id,
          workflow_id: data.workflow_id,
          initiated_by: data.initiated_by,
          status: data.status,
          started_at: data.started_at,
          completed_at: data.completed_at,
          result: data.result,
          error_message: data.error_message,
          nodes: data.nodes,
          edges: data.edges,
          node_count: data.node_count,
          edge_count: data.edge_count,
          execution_id: data.execution_id,
          variable_revision: data.variable_revision,
          source: data.source,
          completedClockVerified: data.completed_clock_verified === "1",
        });
      }

      // Filter to only completed runs (success, failed, or cancelled)
      const completedRuns = runs.filter(
        (r) =>
          r.status === "success" ||
          r.status === "failed" ||
          r.status === "cancelled",
      );

      if (completedRuns.length === 0) {
        return;
      }

      // Parse result JSON strings and prepare for insert
      const runsToInsert = completedRuns.map((run) => ({
        id: run.id,
        workflow_id: run.workflow_id,
        initiated_by: run.initiated_by,
        status: run.status,
        started_at: run.started_at,
        completed_at: run.completed_at || new Date().toISOString(),
        result: run.result ? JSON.parse(run.result) : null,
        error_message: run.error_message || null,
        ...(run.nodes ? { nodes: JSON.parse(run.nodes) } : {}),
        ...(run.edges ? { edges: JSON.parse(run.edges) } : {}),
        ...(run.node_count ? { node_count: parseInt(run.node_count, 10) } : {}),
        ...(run.edge_count ? { edge_count: parseInt(run.edge_count, 10) } : {}),
        ...(run.execution_id ? { execution_id: run.execution_id } : {}),
        ...(run.variable_revision ? { variable_revision: run.variable_revision } : {}),
      }));

      // Batch upsert to Supabase
      const liveRuns = LIVE_TIMING_ENABLED ? completedRuns.filter(run => run.source === "stream") : [];
      const publishStartedAt = liveRuns.length ? timingNow() : 0;
      let published = false;
      let error;
      try {
        ({ error } = await supabase.from("workflow_runs").upsert(runsToInsert, { onConflict: "id" }));
        published = !error;
      } finally {
        if (liveRuns.length) {
          const publishedAt = Date.now();
          observeStage("history_sql_upsert", publishStartedAt, published ? "success" : "error");
          if (published) {
            for (const run of liveRuns) observeHistoryPublish(run.completed_at, publishedAt, run.completedClockVerified);
          }
        }
      }

      if (error) {
        logger.error(
          { err: error, count: runsToInsert.length },
          "Failed to sync runs to Supabase",
        );
        return;
      }

      logger.info(
        { count: completedRuns.length },
        "Synced workflow runs to Supabase",
      );

      // Remove synced runs from Redis using initiated_by for user-scoped keys
      const cleanupPipeline = redis.pipeline();
      const touchedUsers = new Set<string>();
      for (const run of completedRuns) {
        cleanupPipeline.del(RedisKeys.userRun(run.initiated_by, run.id));
        cleanupPipeline.lrem(
          RedisKeys.userRunsPending(run.initiated_by),
          1,
          run.id,
        );
        touchedUsers.add(run.initiated_by);
      }

      for (const userId of touchedUsers) {
        cleanupPipeline.llen(RedisKeys.userRunsPending(userId));
      }
      const cleanupResults = await cleanupPipeline.exec();

      if (cleanupResults) {
        let index = completedRuns.length * 2;
        for (const userId of touchedUsers) {
          const [lenErr, lenRaw] = cleanupResults[index] ?? [];
          const pendingLen = lenErr ? null : Number(lenRaw ?? 0);
          if (pendingLen === 0) {
            await redis.srem(RedisKeys.registryRunsPending(), userId);
          }
          index += 1;
        }
      }

      logger.debug(
        { count: completedRuns.length },
        "Cleaned up synced runs from Redis",
      );
    } catch (error) {
      logger.error({ err: error }, "RunSyncService error during sync");
    } finally {
      if (this.syncInterval && Date.now() >= this.nextHistoryCleanupAt) {
        this.nextHistoryCleanupAt = Date.now() + 60_000;
        try {
          if (await this.runRepository.expireExecutionHistory()) {
            this.nextHistoryCleanupAt = Date.now();
          }
        } catch (error) {
          logger.error({ err: error }, "Failed to expire execution history");
        }
      }
      this.isRunning = false;
    }
  }

  /**
   * Force sync all pending runs (useful for shutdown)
   */
  async flushAll(): Promise<void> {
    logger.info("Flushing all pending runs to Supabase...");

    let hasMore = true;
    while (hasMore) {
      const redis = getRedisCache();
      const activeUsers = await redis.smembers(RedisKeys.registryRunsPending());
      let count = 0;
      for (const userId of activeUsers) {
        count += await redis.llen(RedisKeys.userRunsPending(userId));
      }
      if (count === 0) {
        hasMore = false;
      } else {
        await this.syncPendingRuns();
      }
    }

    logger.info("All pending runs flushed");
  }

  /**
   * Get stats about pending runs
   */
  async getStats(): Promise<{ pendingCount: number }> {
    const redis = getRedisCache();
    const activeUsers = await redis.smembers(RedisKeys.registryRunsPending());
    let pendingCount = 0;
    for (const userId of activeUsers) {
      pendingCount += await redis.llen(RedisKeys.userRunsPending(userId));
    }
    return { pendingCount };
  }
}

export default RunSyncService.getInstance();
