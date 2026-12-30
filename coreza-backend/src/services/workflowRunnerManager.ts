import { withActivationRedis } from "../variables/ActivationRegistry";
import { RedisKeys } from "../infra/redisKeys";
import { isPersistentVariableEdit, referencesVariables } from "../variables/contract";
import { LiveStrategiesRepository } from "../repositories/LiveStrategiesRepository";
import { RunSyncService, type ProtectedLifecycleOptions } from "../workers/RunSyncService";
import { WorkflowEdge, WorkflowNode } from "../nodes/types";
import { WorkflowRunner } from "./WorkflowRunner";
import { ISOLATED_FINANCIAL_TIMING, ORDERED_ADOPTION_MS, type ProducerRenewal, type ProducerMaintenance, type PublisherIdentity } from "../../market-stream-service/ordered-source.cjs";
import { parseRedisEntryId } from "../live/eventIdentity";
import { detectSingleTriggerOrThrow } from "../workflow/triggerClassifier";
import { assertManagedFinancialCapabilities } from "../live/managedFinancialCapabilities";
import type { Checkpoint, RedisEntryId, SourceBinding } from "../live/eventLedger";
import type { IsolatedPortfolioFixtureBarrier, IsolatedOwnershipOptions, IsolatedRedisOwnershipAuthority, OutcomeDrainBoundary } from "../live/redis/redisOwnershipAuthority";

type IsolatedPublisherStop = Readonly<{ publisher: PublisherIdentity; control: string; lastEntryId: RedisEntryId | null }>;

export class WorkflowRunnerManager {
  private static instance: WorkflowRunnerManager;
  private readonly runners = new Map<string, WorkflowRunner>();
  private readonly transitions = new Map<string, Promise<void>>();

  private async transition(workflowId: string, action: () => Promise<void>): Promise<void> {
    const previous = this.transitions.get(workflowId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(action);
    this.transitions.set(workflowId, current);
    try { await current; }
    finally { if (this.transitions.get(workflowId) === current) this.transitions.delete(workflowId); }
  }

  static getInstance(): WorkflowRunnerManager {
    if (!WorkflowRunnerManager.instance) {
      WorkflowRunnerManager.instance = new WorkflowRunnerManager();
    }
    return WorkflowRunnerManager.instance;
  }

  async startStrategy(
    workflowId: string,
    userId: string,
    nodes: WorkflowNode[],
    edges: WorkflowEdge[],
    executionId?: string,
    startupToken?: string,
  ): Promise<void> {
    return this.transition(workflowId, () => this.startRunner(workflowId, userId, nodes, edges, executionId, startupToken));
  }

  /** Explicit isolated entry point. Ordinary streaming starts still use their established lifecycle. */
  async initializeIsolatedStrategy(authority: IsolatedRedisOwnershipAuthority, source: SourceBinding, checkpoint: Checkpoint) {
    const { initializeIsolatedOutcome } = await import("../live/redis/redisOwnershipAuthority");
    return initializeIsolatedOutcome(authority, source, checkpoint);
  }

  async stepIsolatedStrategy(authority: IsolatedRedisOwnershipAuthority, source: SourceBinding, fixture?: IsolatedPortfolioFixtureBarrier) {
    const { executeIsolatedOutcomeEvent } = await import("../live/redis/redisOwnershipAuthority");
    return executeIsolatedOutcomeEvent(authority, source, fixture);
  }

  /** Start only after the opening grant and single reader have both been witnessed. */
  startIsolatedProducerRenewal(options: IsolatedOwnershipOptions, source: SourceBinding,
    reader: IsolatedRedisOwnershipAuthority, publisher: {
      continuity(): PublisherIdentity | null; startRenewal(request: ProducerRenewal): void;
      requestFinancialRenewal?(deadline: number): Promise<string | null> | null;
      requestMaintenance?(request: ProducerMaintenance, signal?: AbortSignal): Promise<"reclaimed" | "deferred" | "uncertain">;
    }) {
    const requestMaintenance = publisher.requestMaintenance?.bind(publisher);
    const original = publisher.continuity();
    if (original && JSON.parse(original.control).version === 3 && !requestMaintenance)
      throw new Error("Continuous publisher maintenance required");
    if (original && JSON.parse(original.control).timingProfile === ISOLATED_FINANCIAL_TIMING &&
        (!publisher.requestFinancialRenewal || !reader.bindFinancialRenewal(source, publisher.requestFinancialRenewal.bind(publisher))))
      throw new Error("Isolated financial renewal requires a bound reader and publisher");
    publisher.startRenewal((opening, current, publisherSignal, deadline, adopt, financialDemand) => reader.withOutcomeMaintenance(source, async () => {
      // Leave the existing command timeout and clock tolerance for publisher adoption.
      const cutoff = deadline - ORDERED_ADOPTION_MS;
      if (performance.now() >= cutoff) return null;
      const timerController = new AbortController();
      const signal = AbortSignal.any([publisherSignal, timerController.signal, ...(options.signal ? [options.signal] : [])]);
      const timer = setTimeout(() => timerController.abort(), Math.max(0, cutoff - performance.now()));
      const { openIsolatedRedisOwnershipAuthority } = await import("../live/redis/redisOwnershipAuthority");
      const { isDeepStrictEqual } = await import("node:util");
      const { copySourceBinding, sameSourceBinding } = await import("../live/protectedDelivery");
      const binding = copySourceBinding(source);
      const live = () => !signal.aborted && performance.now() < cutoff && reader.status === "ready" &&
        isDeepStrictEqual(publisher.continuity(), current);
      const run = async () => {
        if (!live()) throw new Error("Producer renewal cutoff or continuity lost");
        const authority = await openIsolatedRedisOwnershipAuthority({ ...options, signal, authorize: async identity => {
          signal.throwIfAborted();
          const approval = await options.authorize(identity, signal, binding, "renew");
          const entry = approval?.scopes[0];
          const grant = entry?.ordered;
          if (approval?.session !== "outcomeControl" ||
              approval.scopes.length !== 1 || !entry || !sameSourceBinding(entry.source, binding) || grant?.kind !== "renew" ||
              grant.readerOwner !== reader.ownerId || !isDeepStrictEqual(grant.publisher, opening) ||
              grant.control !== current.control || !live()) return null;
          return { ...approval, scopes: [{ ...entry, ordered: { ...grant,
            continuity: () => !signal.aborted && live() && isDeepStrictEqual(grant.continuity(), current)
              ? publisher.continuity() : null } }] };
        } });
        const close = () => authority.close();
        signal.addEventListener("abort", close, { once: true });
        try {
          signal.throwIfAborted();
          return await authority.renewProducerGrant(binding, cutoff, financialDemand);
        } finally {
          signal.removeEventListener("abort", close);
          close();
        }
      };
      try {
        const result = await run();
        if (result.kind === "deferred" && live()) return null;
        if (result.kind === "confirmed" && live()) return await adopt(result.control, options.signal);
        // Do not recover or reaffirm a grant to continue the old strategy.
        // Preserve journal/control evidence for separately approved disposition.
        throw new Error("Producer renewal remains unconfirmed");
      } catch (error) {
        // Close the actual reader before releasing maintenance on any unresolved attempt.
        reader.close();
        RunSyncService.getInstance().requestProtectedPass(source);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }));
    if (requestMaintenance && original && JSON.parse(original.control).version === 3) {
      RunSyncService.getInstance().registerContinuousMaintenance(source, {
        live: () => reader.status === "ready" && !!publisher.continuity() && !options.signal?.aborted,
        reclaim: (retention, signal, registeredSource) => this.reclaimContinuousAtBoundary(options, retention, registeredSource, reader,
          { continuity: () => publisher.continuity(), requestMaintenance }, signal),
      });
    }
  }

  private async reclaimContinuousAtBoundary(controlOptions: IsolatedOwnershipOptions, retention: IsolatedOwnershipOptions,
    source: SourceBinding, reader: IsolatedRedisOwnershipAuthority, publisher: {
      continuity(): PublisherIdentity | null;
      requestMaintenance(request: ProducerMaintenance, signal?: AbortSignal): Promise<"reclaimed" | "deferred" | "uncertain">;
    }, passSignal: AbortSignal) {
    const { isDeepStrictEqual } = await import("node:util");
    const { openIsolatedRedisOwnershipAuthority } = await import("../live/redis/redisOwnershipAuthority");
    const { copySourceBinding, sameSourceBinding } = await import("../live/protectedDelivery");
    const { principal: controller, ...target } = controlOptions.target;
    const { principal: retainer, ...retentionTarget } = retention.target;
    if (controller === retainer || !isDeepStrictEqual(target, retentionTarget) ||
        retention.manifestSha256 !== controlOptions.manifestSha256 || retention.journalDirectory !== controlOptions.journalDirectory)
      return "deferred" as const;
    const binding = copySourceBinding(source);
    return publisher.requestMaintenance((opening, current, publisherSignal, deadline, adopt) =>
      reader.withOutcomeMaintenance(binding, async () => {
        const cutoff = deadline - ORDERED_ADOPTION_MS;
        if (performance.now() >= cutoff) return null;
        const timerController = new AbortController();
        const signals = [passSignal, publisherSignal, timerController.signal, controlOptions.signal, retention.signal]
          .filter((item): item is AbortSignal => !!item);
        const signal = AbortSignal.any(signals);
        const timer = setTimeout(() => timerController.abort(), Math.max(0, cutoff - performance.now()));
        const live = () => !signal.aborted && performance.now() < cutoff && reader.status === "ready" &&
          isDeepStrictEqual(publisher.continuity(), current);
        const run = async () => {
          if (!live()) throw new Error("Retention participants unavailable");
          const authority = await openIsolatedRedisOwnershipAuthority({ ...retention, signal, authorize: async identity => {
            signal.throwIfAborted();
            const approval = await retention.authorize(identity, signal, binding, "activeTrim");
            const entry = approval?.scopes[0], grant = entry?.ordered;
            if (!live() || approval?.session !== "outcomeRetention" || approval.scopes.length !== 1 ||
                !entry || !sameSourceBinding(entry.source, binding) || grant?.kind !== "activeTrim" ||
                grant.readerOwner !== reader.ownerId || grant.control !== current.control ||
                !isDeepStrictEqual(grant.publisher, opening)) return null;
            return { ...approval, scopes: [{ ...entry, ordered: { ...grant,
              continuity: () => live() && isDeepStrictEqual(grant.continuity(), current) ? publisher.continuity() : null } }] };
          } });
          const close = () => authority.close();
          signal.addEventListener("abort", close, { once: true });
          try {
            signal.throwIfAborted();
            return await authority.reclaimActiveOutcome(binding, cutoff);
          } finally {
            signal.removeEventListener("abort", close);
            await authority.closeAndDrain();
          }
        };
        try {
          const first = await run();
          if (first.kind === "deferred" && live()) return null;
          const result = first.kind === "reclaimed" ? first : await run();
          if (result.kind !== "reclaimed" || !live()) throw new Error("Active reclamation remains uncertain");
          // The original socket observes the exact released projection while
          // the actual reader still holds its exclusion gate.
          const cancellation = [passSignal, controlOptions.signal, retention.signal].filter((item): item is AbortSignal => !!item);
          return await adopt(result.projection, AbortSignal.any(cancellation));
        } catch (error) { reader.close(); throw error; }
        finally { clearTimeout(timer); }
      }), passSignal);
  }

  /** Diagnose a pending trim with a read-only, independently approved role. */
  async inspectInterruptedIsolatedRetention(options: IsolatedOwnershipOptions, source: SourceBinding) {
    const { openIsolatedRedisOwnershipAuthority } = await import("../live/redis/redisOwnershipAuthority");
    const { copySourceBinding, sameSourceBinding } = await import("../live/protectedDelivery");
    const binding = copySourceBinding(source);
    const authority = await openIsolatedRedisOwnershipAuthority({ ...options, authorize: async (identity, signal) => {
      const approval = await options.authorize(identity, signal, binding, "inspectTrim");
      const entry = approval?.scopes[0];
      return approval?.session === "recovery" && approval.scopes.length === 1 && entry &&
        entry.ordered?.kind === "inspectTrim" && sameSourceBinding(entry.source, binding) ? approval : null;
    } });
    const close = () => authority.close();
    options.signal?.addEventListener("abort", close, { once: true });
    try {
      options.signal?.throwIfAborted();
      return await authority.inspectInterruptedRetention(binding);
    } finally { options.signal?.removeEventListener("abort", close); close(); }
  }

  /** Independently approved exact recovery after original authority expiry. */
  async recoverInterruptedIsolatedRetention(options: IsolatedOwnershipOptions, source: SourceBinding) {
    const { openIsolatedRedisOwnershipAuthority } = await import("../live/redis/redisOwnershipAuthority");
    const { copySourceBinding, sameSourceBinding } = await import("../live/protectedDelivery");
    const binding = copySourceBinding(source);
    const authority = await openIsolatedRedisOwnershipAuthority({ ...options, authorize: async (identity, signal) => {
      const approval = await options.authorize(identity, signal, binding, "recoverTrim");
      const entry = approval?.scopes[0];
      return approval?.session === "outcomeRetention" && approval.scopes.length === 1 && entry &&
        entry.ordered?.kind === "recoverTrim" && sameSourceBinding(entry.source, binding) ? approval : null;
    } });
    const close = () => authority.close();
    options.signal?.addEventListener("abort", close, { once: true });
    try {
      options.signal?.throwIfAborted();
      return await authority.reclaimActiveOutcome(binding, performance.now() + 15_000);
    } finally { options.signal?.removeEventListener("abort", close); close(); }
  }

  /** Inspect an interrupted lease without reopening its publisher or reader. */
  async inspectInterruptedIsolatedRenewal(options: IsolatedOwnershipOptions, source: SourceBinding) {
    const { openIsolatedRedisOwnershipAuthority } = await import("../live/redis/redisOwnershipAuthority");
    const { copySourceBinding, sameSourceBinding } = await import("../live/protectedDelivery");
    const binding = copySourceBinding(source);
    const authority = await openIsolatedRedisOwnershipAuthority({ ...options, authorize: async (identity, signal) => {
      const approval = await options.authorize(identity, signal, binding);
      const entry = approval?.scopes[0];
      return approval?.session === "recovery" && approval.scopes.length === 1 && entry &&
        entry.ordered?.kind === "inspectRenewal" && sameSourceBinding(entry.source, binding) ? approval : null;
    } });
    const close = () => authority.close();
    options.signal?.addEventListener("abort", close, { once: true });
    try {
      options.signal?.throwIfAborted();
      return await authority.inspectInterruptedRenewal(binding);
    } finally {
      options.signal?.removeEventListener("abort", close);
      close();
    }
  }

  async recoverIsolatedStrategy(authority: IsolatedRedisOwnershipAuthority, source: SourceBinding) {
    const result = await authority.recoverOutcome(source);
    if (result.kind === "applied" || result.kind === "retained" || result.kind === "recovery_required")
      RunSyncService.getInstance().requestProtectedPass(source);
    return result;
  }

  /** The caller fences upstream before handing the isolated participants back. */
  async stopIsolatedStrategy(options: IsolatedOwnershipOptions, source: SourceBinding,
    reader: IsolatedRedisOwnershipAuthority, publisher: {
      beginDrain(): Promise<OutcomeDrainBoundary | null> | OutcomeDrainBoundary | null;
      stopAtBoundary(): Readonly<{ publisher: PublisherIdentity; control: string; lastEntryId: string | null }> | null;
      close(): void;
    }, fenceUpstream: () => void) {
    options.signal?.throwIfAborted();
    let stopped: IsolatedPublisherStop | undefined;
    const close = () => { publisher.close(); reader.close(); };
    options.signal?.addEventListener("abort", close, { once: true });
    try {
      fenceUpstream();
      const boundary = await reader.drainOutcome(source, () => publisher.beginDrain(),
        () => publisher.stopAtBoundary(), expected =>
          RunSyncService.getInstance().acknowledgeProtectedDrain(source, expected, options.signal));
      if (boundary) {
        const lastEntryId = parseRedisEntryId(boundary.lastEntryId);
        if (boundary.lastEntryId === null || lastEntryId) stopped = { ...boundary, lastEntryId };
      }
    } finally {
      options.signal?.removeEventListener("abort", close);
      if (!stopped) publisher.close();
      await reader.closeAndDrain();
      RunSyncService.getInstance().requestProtectedPass(source);
    }
    if (!stopped) return { kind: "deferred" as const };
    // The confirmed journal record also supplies the exact retry after grant expiry/restart.
    const result = await this.sealDrainedIsolatedSource(options, source, stopped).catch(() => null);
    return { kind: result?.kind === "confirmed" ? "sealed" as const : "deferred" as const, stop: stopped };
  }

  /** Fence the exact drained publisher before asking Redis to seal its source. */
  async sealDrainedIsolatedSource(options: IsolatedOwnershipOptions, source: SourceBinding, stop: IsolatedPublisherStop) {
    const { openIsolatedRedisOwnershipAuthority } = await import("../live/redis/redisOwnershipAuthority");
    const { copySourceBinding, sameSourceBinding } = await import("../live/protectedDelivery");
    const { isDeepStrictEqual } = await import("node:util");
    const binding = copySourceBinding(source);
    const { control, lastEntryId, publisher } = stop;
    const authority = await openIsolatedRedisOwnershipAuthority({ ...options, authorize: async (identity, signal) => {
      const approval = await options.authorize(identity, signal, binding, "sealOutcome");
      const entry = approval?.scopes[0];
      const seal = entry?.ordered;
      return approval?.session === "outcomeControl" && approval.scopes.length === 1 && entry &&
        sameSourceBinding(entry.source, binding) && seal?.kind === "retire" && seal.control === control &&
        isDeepStrictEqual(seal.clean, { publisher, lastEntryId }) ? approval : null;
    } });
    const close = () => authority.close();
    options.signal?.addEventListener("abort", close, { once: true });
    try {
      options.signal?.throwIfAborted();
      const result = await authority.changeOrderedSource(binding);
      if (result.kind === "confirmed") RunSyncService.getInstance().requestProtectedPass(binding);
      return result;
    } finally {
      options.signal?.removeEventListener("abort", close);
      await authority.closeAndDrain();
    }
  }

  /** Only independently approved, already sealed sources can release the active SQL link. */
  async retireIsolatedStrategy(authority: IsolatedRedisOwnershipAuthority, source: SourceBinding, signal?: AbortSignal) {
    return LiveStrategiesRepository.retireProtected(authority, source, signal);
  }

  async startIsolatedReporting(options: IsolatedOwnershipOptions, retention?: IsolatedOwnershipOptions,
    lifecycle?: ProtectedLifecycleOptions): Promise<void> {
    const { default: runSync } = await import("../workers/RunSyncService");
    runSync.start(options, retention, lifecycle);
  }

  private async startRunner(
    workflowId: string,
    userId: string,
    nodes: WorkflowNode[],
    edges: WorkflowEdge[],
    requestedId?: string,
    startupToken?: string,
  ): Promise<void> {
    const { executionId, nodes: pinnedNodes, edges: pinnedEdges, reference, reporting } =
      await LiveStrategiesRepository.resolveStreamingActivation(userId, workflowId, requestedId);
    const existing = this.runners.get(workflowId);
    if (existing) {
      if (existing.requiresRecovery) throw new Error("Strategy stop incomplete; finish stopping before restarting");
      // If the existing runner has the same session, no-op.
      // Otherwise stop the stale runner first so the new session takes over.
      if (executionId && existing.runnerInstanceId !== executionId) {
        console.log(
          `[WorkflowRunnerManager] Replacing runner for ${workflowId}: old session → new session ${executionId}`,
        );
        await existing.stop();
        if (existing.requiresRecovery || this.runners.get(workflowId) !== existing) throw new Error("Previous activation requires reconciliation");
        this.runners.delete(workflowId);
      } else {
        return;
      }
    }

    nodes = pinnedNodes;
    edges = pinnedEdges;

    if (!startupToken) throw new Error("Streaming restart requires the prepared activation owner");
    const usesVariables = referencesVariables(nodes.map(node => node.values)) || nodes.some(isPersistentVariableEdit);
    if (usesVariables) {
      if (!executionId) throw new Error("Variable-dependent live strategies require a new activation ID");
      // A worker may not reconstruct lost RAM for an already admitted activation.
      const status = await LiveStrategiesRepository.status(executionId);
      if (status && status !== "pending") throw new Error("Variable-dependent activation interrupted; stop it and activate again");
      const admitted = await withActivationRedis(client => client.set(RedisKeys.liveEphemeralActivation(userId, workflowId, executionId!), "started", "NX"));
      if (admitted !== "OK") throw new Error("Variable-dependent activation interrupted; stop it and activate again");
    }

    const trigger = detectSingleTriggerOrThrow(nodes);
    const nativeCapability = assertManagedFinancialCapabilities(nodes, edges, trigger.node.id);
    const runner = new WorkflowRunner(
      workflowId,
      userId,
      nodes,
      edges,
      executionId,
      reference,
      reporting,
      reporting ? await LiveStrategiesRepository.ordinaryJournalGeneration(userId, workflowId, executionId) : undefined,
      startupToken,
      nativeCapability,
    );
    this.runners.set(workflowId, runner);
    try { await runner.initialize(); }
    catch (error) {
      try {
        await runner.stop();
        if (this.runners.get(workflowId) === runner && !runner.requiresRecovery) this.runners.delete(workflowId);
      } catch { console.warn("[WorkflowRunnerManager] Startup stop incomplete; runner retained for recovery"); }
      throw error;
    }
    if (this.runners.get(workflowId) !== runner) throw new Error("Strategy startup cancelled");

    runner.start().catch((error) => {
      console.error(
        `[WorkflowRunnerManager] Strategy ${workflowId} crashed:`,
        error,
      );
      void LiveStrategiesRepository.setStatus(runner.runnerInstanceId, userId, workflowId, "failed", error instanceof Error ? error.message : "Strategy runner failed")
        .catch(reportingError => console.error("Failed to record activation failure", reportingError));
      void this.transition(workflowId, async () => {
        if (this.runners.get(workflowId) !== runner) return;
        await runner.stop();
        if (this.runners.get(workflowId) === runner && !runner.requiresRecovery) this.runners.delete(workflowId);
      }).catch(() => console.warn("[WorkflowRunnerManager] Runner stop incomplete; recovery metadata retained"));
    });
  }

  async stopStrategy(workflowId: string, activationId?: string, stopToken?: string): Promise<void> {
    return this.transition(workflowId, async () => {
      const runner = this.runners.get(workflowId);
      if (!runner) return; // The adapter still requires surviving proof on the original route.
      if (activationId && runner.runnerInstanceId !== activationId) {
        throw new Error("Streaming runner ownership changed");
      }
      await runner.stop(stopToken);
      // An explicit joined-reader handoff releases local resources, not the
      // activation. The adapter still owns durable stream/journal settlement.
      if (this.runners.get(workflowId) === runner &&
          (!runner.requiresRecovery || (stopToken && runner.stopRecoveryHandedOff))) this.runners.delete(workflowId);
    });
  }

  isRunning(workflowId: string): boolean {
    const runner = this.runners.get(workflowId);
    return !!runner && !runner.requiresRecovery;
  }

  streamingStatus(userId: string, workflowId: string, activationId: string, awaitingEntry?: string) {
    return this.runners.get(workflowId)?.streamingStatus(userId, activationId, awaitingEntry) ?? "unavailable";
  }

  async stopAll(): Promise<void> {
    const failures: unknown[] = [];
    const workflowIds = new Set([...this.runners.keys(), ...this.transitions.keys()]);
    for (const workflowId of workflowIds) {
      try { await this.stopStrategy(workflowId); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Strategy stops incomplete; recovery required");
  }
}
