/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { ExecutionMode } from "../../engine/types";
import type { EntryActivation, ExecutionScope } from "../../workflow/clusterExecution";

export interface WorkflowJobData {
  runId: string;
  rootRunId?: string;
  workflowId: string;
  userId: string;
  nodes: any[];
  edges: any[];
  trigger?:
    | "manual"
    | "backtest"
    | "scheduled"
    | "webhook"
    | "redis_pubsub"
    | "market_data"
    | "loop_parallel"
    | "loop_continuation";
  initialInput?: any;
  executionMode?: ExecutionMode;
  reportingExecutionId?: string;
  liveGraph?: { activationId: string; versionId: string; revision: number };
  workflowVersionId?: string;
  scope?: ExecutionScope;
  sourceRevision?: number;
  planHash?: string;
  failurePolicy?: "best-effort" | "fail-fast";
  entryActivations?: EntryActivation[];
  referenceContext?: Readonly<Record<string, unknown>>;
  pinnedResults?: Readonly<Record<string, unknown>>;
  boundaryOutputEdges?: Array<{ id: string; source: string; target: string; sourceHandle?: string; targetHandle?: string }>;
  allowedExecutableNodeIds?: string[];
  /** If true, skip all database logging for this run (high-frequency optimization) */
  useRedisStorage?: boolean;

  /** Parent workflow run that spawned this parallel loop item */
  parentRunId?: string;
  /** Loop node id that created this job */
  loopId?: string;
  /** Index of the current loop item (for ordered aggregation) */
  itemIndex?: number;
  /** Total number of loop items */
  totalItems?: number;
  /** Marker for aggregator jobs that collate child results */
  isLoopAggregator?: boolean;
  /** Continue processing even if some items fail */
  continueOnError?: boolean;
}

/** Options for parallel loop execution */
export interface ParallelLoopOptions {
  /** Maximum concurrent workers for this loop (default: 10) */
  maxConcurrency?: number;
  /** Continue processing remaining items even if some fail */
  continueOnError?: boolean;
  /** Use Redis storage for high-frequency runs (default: true) */
  useRedisStorage?: boolean;
  /** Done edges to route to after parallel loop completion */
  doneEdges?: Array<{
    id: string;
    source: string;
    target: string;
    sourceHandle?: string;
    targetHandle?: string;
  }>;
  /** Full workflow nodes for continuation context */
  parentNodes?: any[];
  /** Full workflow edges for continuation context */
  parentEdges?: any[];
  /** Parent workflow store data (all node outputs) for child context */
  parentStoreData?: Record<string, any>;
  /** Execution mode to propagate into loop child/continuation jobs */
  executionMode?: ExecutionMode;
  reportingExecutionId?: string;
  scope?: ExecutionScope;
  rootRunId?: string;
  sourceRevision?: number;
  planHash?: string;
  allowedExecutableNodeIds?: string[];
}

export interface IWorkflowJobQueue {
  hasQueuedManualJob(data: WorkflowJobData): Promise<boolean>;
  verifyManualSubmission(data: WorkflowJobData): Promise<"match" | "conflict" | "unverified">;
  addWorkflowExecution(data: WorkflowJobData): Promise<import("bullmq").Job | { runStatus: string }>;
  addParallelLoopExecution(
    parentRunId: string,
    loopId: string,
    workflowId: string,
    userId: string,
    subgraphNodes: any[],
    subgraphEdges: any[],
    items: any[],
    options?: ParallelLoopOptions
  ): Promise<void>;
  startWorkflowRunner(
    workflowId: string,
    userId: string,
    nodes: any[],
    edges: any[],
    executionId?: string,
    startupToken?: string,
  ): Promise<void>;
  stopWorkflowRunner(workflowId: string, activationId?: string, stopToken?: string): Promise<void>;
  /** Cancel all queued/running jobs for a workflow and return count of cancelled jobs */
  cancelWorkflowJobs(userId: string, workflowId: string): Promise<number>;
  cancelWorkflowRun(userId: string, workflowId: string, runId: string, signalOnly?: boolean): Promise<WorkflowRunCancellation>;
  getQueueStats(): Promise<any>;
  cleanup(): Promise<void>;
}

export interface WorkflowRunCancellation {
  found: boolean;
  removedQueued: boolean;
  signalledActive: boolean;
}
