import { randomUUID } from "crypto";
import { resultSuccess, resultFailure } from "../contracts/nodeResult";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { Router, Request, Response } from "express";
import { requireAuth } from "../middleware/jwtAuth";
import {
  BacktestExecutor,
  BacktestSessionManager,
} from "../backtest";
import { supabase } from "../config/supabase";
import { usesLocalAlpacaHistory } from "../marketData/AlpacaHistoricalFetch";

const router = Router();
const backtestExecutor = new BacktestExecutor();

function getOwnedEditorSession(backtestId: unknown, userId: string) {
  if (typeof backtestId !== "string" || !backtestId.startsWith("editor-")) return;
  const session = BacktestSessionManager.getInstance().getSession(backtestId);
  if (session && !session.persistResults && session.userId === userId) return session;
}

// Apply auth to all routes
router.use(requireAuth);

// POST /backtest/init - Initialize a new backtest session
router.post("/init", async (req: Request, res: Response) => {
  const brokerParam = req.body?.broker;
  const disconnect = typeof brokerParam === "string" && usesLocalAlpacaHistory(brokerParam.toLowerCase())
    ? new AbortController()
    : undefined;
  const onClose = () => { if (!res.writableEnded) disconnect?.abort(); };
  if (disconnect) {
    res.once("close", onClose);
    if (req.aborted || res.destroyed) disconnect.abort();
  }
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json(resultFailure("Unauthorized", { data: null }));
    }

    const {
      workflowId,
      workflowSessionId,
      node_id,
      nodeName,
      node_type,
      name,
      description,
      initial_capital,
      start_date,
      end_date,
      fill_model,
      slippage_model,
      slippage_value,
      commission_model,
      commission_value,
      broker,
      credential_id,
      symbol,
      symbols,
      interval,
      asset_type,
      feed,
      include_extended_hours,
      warmup_period,
      limit,
      adjustment,
      nodes,
      edges,
    } = req.body;

    const result = await backtestExecutor.execute(
      {
        id: node_id,
        name: nodeName,
        node_type: node_type,
        values: {
          name,
          description,
          initial_capital,
          start_date,
          end_date,
          fill_model,
          slippage_model,
          slippage_value,
          commission_model,
          commission_value,
          broker,
          credential_id,
          symbol,
          symbols,
          interval,
          asset_type,
          feed,
          include_extended_hours,
          warmup_period,
          limit,
          adjustment,
        },
      } as any,
      {},
      { userId, workflowSessionId: workflowSessionId || randomUUID(), workflowId, nodes, edges, persistence: "memory",
        ...(disconnect && { abortSignal: disconnect.signal }) },
    );

    if (disconnect?.signal.aborted) return;
    if (result.status === "error") {
      return res.status(400).json(result);
    }

    return res.json(result);
  } catch (error) {
    if (disconnect?.signal.aborted) return;
    console.error("[BacktestRoutes] /init error:", error);
    return res.status(500).json(resultFailure("Failed to initialize backtest", { data: null }));
  } finally {
    if (disconnect) res.removeListener("close", onClose);
  }
});

// POST /backtest/onbar - Process one bar from an active backtest session
router.post("/onbar", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json(resultFailure("Unauthorized", { data: null }));
    }

    const { backtest_id } = req.body;
    if (!backtest_id) {
      return res.status(400).json(resultFailure("backtest_id is required", { data: null }));
    }

    const session = getOwnedEditorSession(backtest_id, userId);
    if (!session) {
      return res
        .status(404)
        .json(resultFailure("No active session. Run BacktestInit first.", { data: null }));
    }

    if (session.status === "finished") {
      return res.json(resultSuccess({ isLast: true }));
    }

    const result = await session.nextBar(true);
    return res.json(resultSuccess(result));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Step already in progress"
    ) {
      return res.status(409).json(resultFailure("Step already in progress", { data: null }));
    }

    console.error("[BacktestRoutes] /onbar error:", error);
    return res.status(500).json(resultFailure("Failed to process backtest bar", { data: null }));
  }
});

// POST /backtest/run - Run remaining bars asynchronously
router.post("/run", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { backtest_id } = req.body;
    if (!backtest_id) {
      return res.status(400).json({ error: "backtest_id is required" });
    }

    const session = getOwnedEditorSession(backtest_id, userId);
    if (!session) {
      return res.status(404).json({ error: "No active session" });
    }

    if (session.isExecuting) return res.status(409).json({ error: "Step already in progress" });
    void session.runAll().catch((err) => console.error("[Backtest] runAll failed:", err));

    return res.json({ success: true, status: "running" });
  } catch (error) {
    console.error("[BacktestRoutes] /run error:", error);
    return res.status(500).json({ error: "Failed to run backtest" });
  }
});

// POST /backtest/reset - Reset session to first bar
router.post("/reset", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { backtest_id } = req.body;
    if (!backtest_id) {
      return res.status(400).json({ error: "backtest_id is required" });
    }

    const session = getOwnedEditorSession(backtest_id, userId);
    if (!session) {
      return res.status(404).json({ error: "No active session" });
    }

    await session.reset();
    return res.json({ success: true, status: "ready" });
  } catch (error) {
    console.error("[BacktestRoutes] /reset error:", error);
    return res.status(500).json({ error: "Failed to reset backtest" });
  }
});

// POST /backtest/trade - Execute a simulated trade
router.post("/trade", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json(resultFailure("Unauthorized", { data: null }));
    }

    const {
      node_id,
      nodeName,
      node_type,
      backtest_id,
      operation,
      symbol,
      side,
      quantity,
      order_type,
      limit_price,
      stop_price,
    } = req.body;

    const tradeOperation = operation || "place_order";

    if (!backtest_id || !symbol) {
      return res
        .status(400)
        .json(resultFailure("backtest_id and symbol are required", { data: null }));
    }

    if (tradeOperation === "place_order" && (!side || !quantity)) {
      return res.status(400).json(resultFailure("side and quantity are required for place_order", { data: null }));
    }

    const session = getOwnedEditorSession(backtest_id, userId);
    if (!session) {
      return res.status(404).json(resultFailure("Editor backtest session not found", { data: null }));
    }
    if (session.isTradingBlocked) {
      const code = session.isWarmingUp ? "ORDER_DURING_WARMUP" : "BACKTEST_NOT_READY";
      return res.status(session.isWarmingUp ? 400 : 409).json(resultFailure(code, { details: { code } }));
    }

    const result = await backtestExecutor.execute(
      {
        id: node_id,
        name: nodeName,
        node_type,
        values: {
          backtest_id,
          operation: tradeOperation,
          symbol,
          side,
          quantity,
          order_type,
          limit_price,
          stop_price,
        },
      } as any,
      {},
      { userId },
    );

    if (result.status === "error") {
      return res.status(400).json(result);
    }

    return res.json(result);
  } catch (error) {
    console.error("[BacktestRoutes] /trade error:", error);
    return res.status(500).json(resultFailure("Failed to execute trade", { data: null }));
  }
});

// POST /backtest/results - Finalize backtest and persist results
router.post("/results", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json(resultFailure("Unauthorized", { data: null }));
    }

    const { backtest_id } = req.body;

    if (!backtest_id) {
      return res.status(400).json(resultFailure("backtest_id is required", { data: null }));
    }

    if (!getOwnedEditorSession(backtest_id, userId)) {
      return res.status(404).json(resultFailure("Editor backtest session not found", { data: null }));
    }

    const result = await backtestExecutor.execute(
      {
        id: "api-results",
        name: "BacktestResults",
        node_type: "BacktestResults",
        values: { backtest_id },
      } as any,
      {},
      { userId },
    );

    if (result.status === "error") {
      return res.status(400).json(result);
    }

    return res.json(result);
  } catch (error) {
    console.error("[BacktestRoutes] /results error:", error);
    return res.status(500).json(resultFailure("Failed to finalize backtest", { data: null }));
  }
});

// POST /backtest/portfolio - Get current portfolio state
router.post("/portfolio", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json(resultFailure("Unauthorized", { data: null }));
    }

    const { backtest_id, operation, symbol, current_bar, prices } = req.body;

    if (!backtest_id) {
      return res.status(400).json(resultFailure("backtest_id is required", { data: null }));
    }

    if (!getOwnedEditorSession(backtest_id, userId)) {
      return res.status(404).json(resultFailure("Editor backtest session not found", { data: null }));
    }

    const result = await backtestExecutor.execute(
      {
        id: "api-portfolio",
        name: "BacktestPortfolio",
        node_type: "BacktestPortfolio",
        values: { backtest_id, operation, symbol, current_bar, prices },
      } as any,
      {},
      { userId },
    );

    if (result.status === "error") {
      return res.status(400).json(result);
    }

    return res.json(result);
  } catch (error) {
    console.error("[BacktestRoutes] /portfolio error:", error);
    return res.status(500).json(resultFailure("Failed to get portfolio state", { data: null }));
  }
});

// GET /backtest/:id - Get backtest details
router.get("/:id", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { id } = req.params;

    const { data: backtest, error } = await supabase
      .from("backtests")
      .select("*")
      .eq("id", id)
      .eq("user_id", userId)
      .single();

    if (error || !backtest) {
      return res.status(404).json({ error: "Backtest not found" });
    }

    return res.json(backtest);
  } catch (error) {
    console.error("[BacktestRoutes] GET /:id error:", error);
    return res.status(500).json({ error: "Failed to get backtest" });
  }
});

// DELETE /backtest/:id - Cleanup backtest data
router.delete("/:id", async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { id } = req.params;
    if (id.startsWith("editor-")) {
      if (!getOwnedEditorSession(id, userId)) return res.status(404).json({ error: "Editor backtest session not found" });
      BacktestSessionManager.getInstance().deleteSession(id);
      return res.json({ success: true, message: "Editor backtest cleared" });
    }

    // Verify ownership
    const { data: backtest, error: fetchError } = await supabase.schema("public")
      .from("backtests")
      .select("id,status")
      .eq("id", id)
      .eq("user_id", userId)
      .single();

    if (fetchError || !backtest) {
      return res.status(404).json({ error: "Backtest not found" });
    }

    if (["pending", "running"].includes(backtest.status)) {
      return res.status(409).json({ error: "Backtest is still running" });
    }

    // Delete from Supabase (cascades to related tables via foreign keys)
    const { error: deleteError } = await supabase
      .from("backtests")
      .delete()
      .eq("id", id)
      .eq("user_id", userId);

    if (deleteError) {
      return res.status(500).json({ error: "Failed to delete backtest" });
    }

    BacktestExecutor.cleanupBacktestResources(id);
    return res.json({ success: true, message: "Backtest deleted" });
  } catch (error) {
    console.error("[BacktestRoutes] DELETE /:id error:", error);
    return res.status(500).json({ error: "Failed to delete backtest" });
  }
});

export default router;
