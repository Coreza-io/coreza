/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import type { Worker } from "bullmq";
import logger from "../utils/logger";
import { WorkflowRunnerManager } from "../services/workflowRunnerManager";
import { BacktestSessionManager } from "../backtest";
import { PortfolioManager } from "../simulation/PortfolioManager";

export class GracefulShutdownHandler {
  private shutdownPromise: Promise<void> | null = null;

  constructor(
    private readonly workers: Worker[],
    private readonly timeoutMs = parseInt(process.env.SHUTDOWN_TIMEOUT_MS || "30000", 10),
  ) {}

  initiateShutdown(): Promise<void> {
    this.shutdownPromise ??= this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    logger.info("Initiating graceful shutdown");
    let deadline: ReturnType<typeof setTimeout> | undefined;

    // BullMQ's active job list includes other replicas. Pause and drain only local workers.
    const localDrain = Promise.allSettled([
      BacktestSessionManager.getInstance().stopAll(),
      ...this.workers.map(worker => worker.pause()),
    ]);
    const drained = await Promise.race([
      localDrain,
      new Promise<undefined>(resolve => {
        deadline = setTimeout(() => resolve(undefined), this.timeoutMs);
      }),
    ]).finally(() => clearTimeout(deadline));

    if (!drained) {
      logger.warn("Shutdown drain timed out. Outstanding backtest history writes or run outcomes may be unconfirmed.");
    } else {
      const [backtests, ...workers] = drained;
      if (backtests.status === "rejected") {
        logger.error({ err: backtests.reason }, "Backtest shutdown drain failed");
      }
      for (const worker of workers) {
        if (worker.status === "rejected") {
          logger.error({ err: worker.reason }, "Queue worker shutdown drain failed");
        }
      }
    }

    const forceClose = !drained || drained.slice(1).some(worker => worker.status === "rejected");
    await Promise.all(this.workers.map(worker => worker.close(forceClose)));
    await WorkflowRunnerManager.getInstance().stopAll();
    PortfolioManager.destroyAll();
    logger.info("Local workers and strategy runners closed");
  }
}
