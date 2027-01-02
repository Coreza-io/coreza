import { journalPage, journalDetail, recentJournal } from "../live/history/JournalReads";
import express, { Request } from "express";
import { z } from "zod";
import { listJournalHistory, readJournalEvent } from "../backtest/session/history/HistoryReadService";
import { createError } from "../middleware/errorHandler";
import { requireAuth } from "../middleware/jwtAuth";
import { WorkflowExecutionService } from "../workflow/WorkflowExecutionService";
import { WorkflowQueryService } from "../workflow/WorkflowQueryService";
import { WorkflowRepository } from "../workflow/WorkflowRepository";
import { resolveWorkflowExecutionSettings } from "../workflow/executionSettings";
import { WorkflowRunRepository } from "../workflow/WorkflowRunRepository";
import { SchedulerLifecycleAdapter } from "../workflow/SchedulerLifecycleAdapter";
import { createWorkflowLifecycleService } from "../workflow/lifecycleServiceInstance";
import {
  createWorkflowSchema,
  executeWorkflowSchema,
  scheduleWorkflowSchema,
  updateWorkflowSchema,
  workflowExecutionSettingsSchema,
} from "../workflow/schemas";

const workflowRepo = new WorkflowRepository();
const runRepo = new WorkflowRunRepository();
const scheduler = new SchedulerLifecycleAdapter();
const lifecycleService = createWorkflowLifecycleService();
const executionService = new WorkflowExecutionService(workflowRepo, runRepo);
const queryService = new WorkflowQueryService(workflowRepo, runRepo, scheduler);

const router = express.Router();
router.use(requireAuth);

function requireUserId(req: Request): string {
  const userId = req.user?.id;
  if (!userId) {
    throw createError("Unauthorized", 401);
  }
  return userId;
}

function normalizeValidationError(error: unknown) {
  if (error instanceof z.ZodError) {
    return createError(error.errors.map((issue) => issue.message).join(", "), 400);
  }
  return error;
}

router.get('/capabilities', async (req, res, next) => {
  try { res.json(await queryService.getCapabilities()); } catch (error) { next(error); }
});

router.get("/", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const workflows = await queryService.listWorkflows(userId);
    res.json({ workflows });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.post("/", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const body = createWorkflowSchema.parse(req.body);
    const workflow = await queryService.createWorkflow(userId, body);
    res.status(201).json({ workflow });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.get("/dashboard/history", async (req, res, next) => {
  const disconnected = new AbortController();
  res.once("close", () => disconnected.abort());
  try {
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(25_000)]);
    const result = await queryService.dashboard(requireUserId(req), req.query.recent === "1", signal);
    res.set("Cache-Control", "private, no-store").json(result);
  } catch (error) {
    if (!disconnected.signal.aborted) next(normalizeValidationError(error));
  }
});

router.get("/:workflowId", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const workflow = await queryService.getWorkflow(userId, req.params.workflowId);
    res.json({ workflow });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.put("/:workflowId", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const body = updateWorkflowSchema.parse(req.body);
    const workflow = await queryService.updateWorkflow(
      userId,
      req.params.workflowId,
      body,
    );
    res.json({ workflow });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.put("/:workflowId/execution-settings", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const settings = workflowExecutionSettingsSchema.parse(req.body);
    if (!Object.keys(settings).length) throw createError("Provide at least one workflow setting", 400);
    const saved = await workflowRepo.updateExecutionSettings(userId, req.params.workflowId, settings);
    res.json({ execution_settings: resolveWorkflowExecutionSettings(saved) });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.delete("/:workflowId", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    await lifecycleService.deleteWorkflow(userId, req.params.workflowId);
    res.json({ message: "Workflow deleted successfully" });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.get("/:workflowId/runs", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const runs = await queryService.getWorkflowRuns(userId, req.params.workflowId);
    if (req.query.includeJournal === "1") {
      const published = await recentJournal(userId, req.params.workflowId);
      res.set("Cache-Control", "private, no-store").json({ runs, recentJournalSummaries: published });
    } else res.json({ runs });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

// Cursor pages include archived result bodies alongside the existing SQL export.
router.post("/:workflowId/runs/export", async (req, res, next) => {
  const disconnected = new AbortController();
  res.once("close", () => disconnected.abort());
  try {
    const workflowId = z.string().uuid().parse(req.params.workflowId);
    const request = z.object({
      from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional(),
      cursor: z.string().min(1).max(48_000).optional(),
    }).strict().refine(value => !(value.cursor && (value.from || value.to)) &&
      (!value.from || !value.to || Date.parse(value.from) < Date.parse(value.to))).parse(req.body);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(25_000)]);
    const page = await queryService.exportWorkflowRuns(requireUserId(req), workflowId, request, signal);
    res.set("Cache-Control", "private, no-store").json(page);
  } catch (error) {
    if (!disconnected.signal.aborted) next(normalizeValidationError(error));
  }
});

router.get("/:workflowId/execution-history-scope", async (req, res, next) => {
  try {
    const target = z.object({
      backtestId: z.string().uuid().optional(), liveExecutionId: z.string().uuid().optional(),
      knownRunId: z.string().uuid().optional(), knownVersionId: z.string().uuid().optional(),
    })
      .strict().refine(value => !value.backtestId || !value.liveExecutionId).parse(req.query);
    const scope = await queryService.getExecutionHistoryScope(requireUserId(req), req.params.workflowId, target);
    res.json({ scope });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

const historyIds = z.object({ workflowId: z.string().uuid(), runId: z.string().uuid() });
const baseHistoryQuery = z.object({
  status: z.enum(["all", "success", "failed", "running", "pending", "cancelled"]).optional(),
  ascending: z.literal("1").optional(),
  dateFrom: z.string().datetime({ offset: true }).optional(), dateTo: z.string().datetime({ offset: true }).optional(),
  barSymbol: z.string().max(256).optional(),
  barFrom: z.string().datetime({ offset: true }).optional(), barTo: z.string().datetime({ offset: true }).optional(),
  hideWarmup: z.literal("1").optional(),
  afterTime: z.string().datetime({ offset: true }).optional(), afterId: z.string().uuid().optional(),
  continuation: z.string().max(512).optional(),
  snapshot: z.string().min(1).max(96).optional(),
}).strict();
const historyQuery = baseHistoryQuery.refine(value => Boolean(value.afterTime) === Boolean(value.afterId));
const liveHistoryQuery = baseHistoryQuery.extend({ afterToken: z.string().max(192).optional() }).refine(value =>
  Boolean(value.afterTime) === Boolean(value.afterId) && Boolean(value.afterId) === Boolean(value.afterToken));

router.get(["/:workflowId/live-history/:runId", "/:workflowId/live-history/:runId/events/:eventId"], async (req, res, next) => {
  const disconnected = new AbortController();
  res.once("close", () => disconnected.abort());
  try {
    const owner = requireUserId(req);
    const { workflowId: workflow, runId: activation } = historyIds.parse(req.params);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(30_000)]);
    res.set("Cache-Control", "private, no-store");
    if (req.params.eventId) {
      const { snapshot } = z.object({ snapshot: z.string().min(1).max(96).optional() }).strict().parse(req.query);
      const event = await journalDetail(owner, z.string().uuid().parse(req.params.eventId), workflow, activation, signal, snapshot);
      if (!event) throw createError("Live history unavailable", 404);
      res.json({ event });
    } else {
      res.json(await journalPage({ owner, workflow, activation }, liveHistoryQuery.parse(req.query), signal));
    }
  } catch (error) {
    if (!disconnected.signal.aborted) next(normalizeValidationError(error));
  }
});

router.get("/:workflowId/backtest-history/:runId", async (req, res, next) => {
  const disconnected = new AbortController();
  res.once("close", () => disconnected.abort());
  try {
    const owner = { ...historyIds.parse(req.params), userId: requireUserId(req) };
    const query = historyQuery.parse(req.query);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(30_000)]);
    const page = await listJournalHistory(owner,
      { ...query, ascending: query.ascending === "1", hideWarmup: query.hideWarmup === "1" },
      signal, req.get("X-Coreza-History-Source") === "local");
    res.set("Cache-Control", "private, no-store").json(page);
  } catch (error) {
    if (!disconnected.signal.aborted) next(normalizeValidationError(error));
  }
});

router.get("/:workflowId/backtest-history/:runId/events/:eventId", async (req, res, next) => {
  const disconnected = new AbortController();
  res.once("close", () => disconnected.abort());
  try {
    const { eventId, ...scope } = historyIds.extend({ eventId: z.string().uuid() }).parse(req.params);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(30_000)]);
    const { sequence } = z.object({ sequence: z.coerce.number().int().min(0).max(2147483647).optional() }).strict().parse(req.query);
    const event = await readJournalEvent({ ...scope, userId: requireUserId(req) },
      eventId, signal, sequence, req.get("X-Coreza-History-Source") === "local");
    res.set("Cache-Control", "private, no-store").json({ event });
  } catch (error) {
    if (!disconnected.signal.aborted) next(normalizeValidationError(error));
  }
});

router.delete("/:workflowId/runs", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const { backtestRunId, liveExecutionId, batch } = z.object({
      backtestRunId: z.string().uuid().optional(), liveExecutionId: z.string().uuid().optional(),
      batch: z.literal("1").optional(),
    }).strict().refine(value => !value.backtestRunId || !value.liveExecutionId).parse(req.query);
    const result = await queryService.clearExecutionHistory(
      userId, req.params.workflowId, backtestRunId, liveExecutionId, batch === "1",
    );
    res.json(batch ? result : { deleted: result.deleted });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.post("/:workflowId/execute", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const body = executeWorkflowSchema.parse(req.body);
    const result = await executionService.executeManual(
      userId,
      req.params.workflowId,
      body,
    );
    res.json(result);
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.post("/:workflowId/runs/:runId/cancel", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const result = await executionService.cancelManualRun(userId, req.params.workflowId, req.params.runId);
    res.json(result);
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.get("/:workflowId/checkpoint-recovery", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const { workflowId } = req.params;
    const result = await lifecycleService.inspectCheckpointRecovery(userId, workflowId);
    let financialActions;
    if (result.status === "recovery_required" && "activationId" in result && "runId" in result &&
        typeof result.activationId === "string" && typeof result.runId === "string") {
      const { inspectNativeDeliveryOrders } = await import("../live/redis/nativeFinancialAuthority");
      financialActions = await inspectNativeDeliveryOrders(userId, workflowId, result.activationId, result.runId).catch(() => undefined);
    }
    res.set("Cache-Control", "private, no-store").json({ ...result, ...(financialActions && { financialActions }) });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.post("/:workflowId/checkpoint-recovery/retire-prepared", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const { workflowId } = req.params;
    const { activationId, runId, clientOrderId } = z.object({
      activationId: z.string().uuid(), runId: z.string().uuid(), clientOrderId: z.string().regex(/^cz-(?:[a-f0-9]{22}|[a-f0-9]{32}|[a-f0-9]{40})$/),
    }).strict().parse(req.body);
    if (!await workflowRepo.getOwnedWorkflow(userId, workflowId, "id")) throw createError("Workflow not found", 404);
    const { retireClosedNativePreparation } = await import("../live/redis/nativeFinancialAuthority");
    const result = await retireClosedNativePreparation(userId, workflowId, activationId, runId, clientOrderId);
    res.set("Cache-Control", "private, no-store").json(result);
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.put("/:workflowId/schedule", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const { is_active, executionId } = scheduleWorkflowSchema.parse(req.body);
    const result = await lifecycleService.setActivationState({
      userId,
      workflowId: req.params.workflowId,
      isActive: is_active,
      executionId,
    });
    res.json(result);
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.get("/scheduler/status", async (_req, res, next) => {
  try {
    const status = await queryService.getSchedulerStatus();
    res.json(status);
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.get("/:workflowId/runs/:runId/executions", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const executions = await queryService.getNodeExecutions(
      userId,
      req.params.workflowId,
      req.params.runId,
    );
    res.json({ executions });
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

router.get("/:workflowId/runs/:runId/status", async (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const status = await queryService.getRunStatus(
      userId,
      req.params.workflowId,
      req.params.runId,
    );
    res.json(status);
  } catch (error) {
    next(normalizeValidationError(error));
  }
});

export default router;
