import { serviceNodeResult } from "../serviceNodeResult";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { INodeExecutor, NodeInput, NodeResult, WorkflowNode } from "../types";
import { getCommunicationService } from "../../services/communication";
import { finalizeNodeResult, createErrorOutput } from "../../utils/nodeResultHelpers";

export class CommunicationExecutor implements INodeExecutor {
  readonly category = "Communication";

  async execute(
    node: WorkflowNode,
    input: NodeInput,
    context?: any,
  ): Promise<NodeResult> {
    const startTime = Date.now();
    const nodeName = node.name;

    try {
      const operation = node.values?.operation || "send";
      const credential_id = node.values?.credential_id;
      const userId = context?.user_id ?? context?.userId;
      if (!userId) return createErrorOutput("Authenticated workflow owner is required");

      // Get service from registry (node.name is Gmail, WhatsApp, Telegram)
      const serviceKey = node.name!.toLowerCase();
      const service = getCommunicationService(serviceKey);

      if (!service) {
        const errOutput = createErrorOutput(
          `Unknown communication service: ${nodeName}`,
        );
        return errOutput;
      }

      // Resolve and merge node parameters with input data
      const resolvedParams = context?.resolveNodeParameters
        ? context.resolveNodeParameters(node, input)
        : { ...node.values, ...input };

      // Execute via registry service
      const result = await service.execute({
        operation,
        credential_id,
        ...input,
        ...resolvedParams,
        user_id: userId,
      });

      const normalized = finalizeNodeResult(serviceNodeResult(result), {}, "observed");
      return normalized;
    } catch {
      const errOutput = createErrorOutput("Communication execution failed");

      return errOutput;
    }
  }
}
