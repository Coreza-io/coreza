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

  constructor(private readonly workers: Worker[]) {}

  initiateShutdown(): Promise<void> {
    this.shutdownPromise ??= this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    logger.info("Initiating graceful shutdown");
    // The process-wide deadline protects the drain and all later cleanup.
    // Worker.pause only waits for jobs owned by the local worker.
    const [backtests, ...workers] = await Promise.allSettled([
      BacktestSessionManager.getInstance().stopAll(),
      ...this.workers.map(worker => worker.pause()),
    ]);
    if (backtests.status === "rejected") {
      logger.error({ err: backtests.reason }, "Backtest shutdown drain failed");
    }
    await Promise.all(this.workers.map((worker, index) => worker.close(workers[index].status === "rejected")));
    await WorkflowRunnerManager.getInstance().stopAll();
    PortfolioManager.destroyAll();
    logger.info("Local workers and strategy runners closed");
  }
}
