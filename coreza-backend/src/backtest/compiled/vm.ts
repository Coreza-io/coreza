import { isFailedResult, NodeResultError, resultFailure } from "../../contracts/nodeResult";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { OpCode, BranchEnum, CompiledPlan, type ActivationTarget } from "./types";
import type { NodeResultObserver } from "../../engine/types";
import type { NodeResult } from "../../nodes/types";
import { orderedReadyIndex } from "../../engine/branchOrder";
import { selectConditionalHandles } from "../../engine/graphRuntime";

/**
 * Compiled Plan VM
 * ================
 * The per-bar execution loop uses dense typed dependency counters.
 * Switch graphs also track the dynamic runtime's ready order.
 *
 * Per-bar cost:
 * - active.fill(0)             → single native memset
 * - Write pinned + input       → N+1 array writes
 * - Linear instruction scan    → N iterations, skip inactive
 * - Execute + propagate        → array writes for results + activation
 */

/**
 * Execute one bar through the compiled plan.
 *
 * @param plan The pre-compiled execution plan (mutated in place — slots[] and active[])
 * @param barInput The bar event data for this bar
 */
export async function runBar(
  plan: CompiledPlan, barInput: any, throwOnNodeFailure = false, observe?: NodeResultObserver,
  scheduled?: { nodeId: string; result: NodeResult; sourceResults: Record<string, NodeResult> },
): Promise<void> {
  const {
    instructions, slots, active, activationCounts, satisfiedDependencyGroups,
    requiredActivationCounts, activeInputSlots, entryIndices, inputSlot, ctx,
  } = plan;
  const len = instructions.length;
  const ready: number[] | undefined = plan.switchRouting ? [] : undefined;
  const priorities = plan.switchRouting?.priorities;
  const instructionNodeId = (index: number) => instructions[index].node.id;
  let deferredFailure: NodeResultError | undefined;

  // ── Reset ─────────────────────────────────────────────────────────
  active.fill(0);
  activationCounts.fill(0);
  satisfiedDependencyGroups.fill(0);
  // Indicator, variable and consolidator state live outside the per-bar result slots.
  slots.fill(null);
  for (const { slotIndex, value } of plan.pinnedSlotEntries) slots[slotIndex] = value;

  const activate = (
    index: number,
    dependencyGroupIndex: number,
    activatingInputSlot: number,
  ): void => {
    if (dependencyGroupIndex >= 0) {
      if (satisfiedDependencyGroups[dependencyGroupIndex]) return;
      satisfiedDependencyGroups[dependencyGroupIndex] = 1;
    }
    activeInputSlots[index] = activatingInputSlot;
    activationCounts[index] += 1;
    if (activationCounts[index] >= requiredActivationCounts[index]) {
      active[index] = 1;
      ready?.push(index);
    }
  };
  const activateTarget = (target: ActivationTarget): void =>
    activate(target.instructionIndex, target.dependencyGroupIndex, target.inputSlot);


  // ── Write bar input ───────────────────────────────────────────────
  slots[inputSlot] = barInput;
  plan.nodeResultsDirty = true;
  if (!ctx.isWarmingUp) plan.barCount += 1;

  const timingEnabled = !ctx.isWarmingUp && plan.timingSampleRate > 0 && (plan.barCount % plan.timingSampleRate === 0);
  let resolveParamsMs = 0;
  let execMs = 0;
  let activateMs = 0;

  // ── Activate entry nodes ──────────────────────────────────────────
  if (scheduled) {
    const index = plan.nodeIdToInstrIndex.get(scheduled.nodeId);
    if (index === undefined) throw new Error(`Unknown scheduled node: ${scheduled.nodeId}`);
    for (const [id, sourceResult] of Object.entries(scheduled.sourceResults)) {
      const sourceIndex = plan.nodeIdToInstrIndex.get(id);
      if (sourceIndex !== undefined) slots[instructions[sourceIndex].outSlot] = sourceResult;
    }
    // The consolidator already produced this result. Its input edges were
    // satisfied on the original candle, and are not part of this dispatch.
    active[index] = 1;
    ready?.push(index);
  } else {
    for (let e = 0; e < entryIndices.length; e++) {
      activate(entryIndices[e], -1, inputSlot);
    }
  }

  // Execute in ready order for Switch graphs and scan the other plans in topological order.
  let head = 0;
  for (let cursor = 0; ready ? head < ready.length : cursor < len; cursor++) {
    let i = cursor;
    if (ready) {
      const next = priorities ? orderedReadyIndex(ready, head, priorities, instructionNodeId) : head;
      i = next === head ? ready[head++] : ready.splice(next, 1)[0];
    }
    if (!active[i]) continue;

    const instr = instructions[i];

    if ((ready || observe || scheduled) && ctx.abortSignal?.aborted) throw new Error("Workflow cancelled by user");
    const resolveStart = timingEnabled || observe ? performance.now() : 0;
    let execStart = resolveStart;
    let result: NodeResult;
    try {
      if (scheduled && scheduled.nodeId === instr.node.id) {
        result = scheduled.result;
      } else {
        const params = instr.resolveParams(slots);
        if (timingEnabled) resolveParamsMs += performance.now() - resolveStart;
        if (timingEnabled || observe) execStart = performance.now();

        const execution = instr.exec(instr.node, slots[activeInputSlots[i]], params, ctx);
        // Sync adapters retain the thenable guard for contract regressions.
        result = instr.isAsyncNode ? await execution : (execution as NodeResult);
      }
    } catch (error) {
      result = error instanceof NodeResultError ? error.result
        : resultFailure(error instanceof Error ? error.message : String(error));
      if (!ready) {
        observe?.(instr.node.id, result, performance.now() - execStart);
        throw error;
      }
    }
    if (timingEnabled || observe) {
      const elapsed = performance.now() - execStart;
      if (timingEnabled) {
        plan.instructionTimingMs[i] += elapsed;
        plan.instructionTimingCount[i] += 1;
        execMs += elapsed;
      }
      observe?.(instr.node.id, result, elapsed);
    }

    // Store result in slot
    slots[instr.outSlot] = result;
    plan.nodeResultsDirty = true;

    // Propagate activation to downstream nodes
    const activateStart = timingEnabled ? performance.now() : 0;
    if (isFailedResult(result)) {
      // Owned sessions must propagate failures before reporting completion.
      if (throwOnNodeFailure) {
        if (!ready) throw new NodeResultError(result);
        deferredFailure ??= new NodeResultError(result);
      }
      if (timingEnabled) {
        activateMs += performance.now() - activateStart;
      }
      continue;
    }
    if (ready && result.control?.suppressRouting) continue;
    if (instr.op === OpCode.BRANCH) {
      // Conditional node: selectively activate based on result
      const resultData = result?.data;
      const branchTargets = instr.branchTargets!;

      if (instr.exactBranches) {
        const handles = selectConditionalHandles(resultData);
        if (handles.length === 1) {
          for (const target of instr.exactBranches.byHandle.get(handles[0]) ?? []) activateTarget(target);
        } else if (handles.length > 1) {
          const selected = new Set(handles);
          for (const { handle, target } of instr.exactBranches.inEdgeOrder) {
            if (selected.has(handle)) activateTarget(target);
          }
        }
      } else if (typeof resultData === "boolean") {
        const targets = branchTargets[resultData ? BranchEnum.TRUE : BranchEnum.FALSE];
        for (let t = 0; t < targets.length; t++) {
          activateTarget(targets[t]);
        }
      } else if (typeof resultData === "string") {
        const branchIndex = resultData === "true"
          ? BranchEnum.TRUE
          : resultData === "false"
            ? BranchEnum.FALSE
            : resultData === ""
              ? BranchEnum.EMPTY
              : BranchEnum.DEFAULT;
        const targets = branchTargets[branchIndex];
        for (let t = 0; t < targets.length; t++) {
          activateTarget(targets[t]);
        }
      } else if (
        resultData &&
        typeof resultData === "object" &&
        ("true" in resultData || "false" in resultData)
      ) {
        if (resultData.true) {
          const trueTargets = branchTargets[BranchEnum.TRUE];
          for (let t = 0; t < trueTargets.length; t++) {
            activateTarget(trueTargets[t]);
          }
        }
        if (resultData.false) {
          const falseTargets = branchTargets[BranchEnum.FALSE];
          for (let t = 0; t < falseTargets.length; t++) {
            activateTarget(falseTargets[t]);
          }
        }
        if (!resultData.true && !resultData.false) {
          const defaultTargets = branchTargets[BranchEnum.DEFAULT];
          for (let t = 0; t < defaultTargets.length; t++) {
            activateTarget(defaultTargets[t]);
          }
          const emptyTargets = branchTargets[BranchEnum.EMPTY];
          for (let t = 0; t < emptyTargets.length; t++) {
            activateTarget(emptyTargets[t]);
          }
        }
      } else {
        const targets = branchTargets[BranchEnum.DEFAULT];
        for (let t = 0; t < targets.length; t++) {
          activateTarget(targets[t]);
        }
        const emptyTargets = branchTargets[BranchEnum.EMPTY];
        for (let t = 0; t < emptyTargets.length; t++) {
          activateTarget(emptyTargets[t]);
        }
      }
    } else {
      // Regular node: activate all downstream
      const downstream = instr.downstreamSlots;
      for (let d = 0; d < downstream.length; d++) {
        activateTarget(downstream[d]);
      }
    }
    if (timingEnabled) {
      activateMs += performance.now() - activateStart;
    }
  }

  if (timingEnabled) {
    plan.vmTimingMs[0] += resolveParamsMs;
    plan.vmTimingMs[1] += execMs;
    plan.vmTimingMs[2] += activateMs;
    plan.vmTimingCount[0] += 1;
    plan.vmTimingCount[1] += 1;
    plan.vmTimingCount[2] += 1;
  }
  if (ready && ctx.abortSignal?.aborted) throw new Error("Workflow cancelled by user");
  if (deferredFailure) throw deferredFailure;
}
