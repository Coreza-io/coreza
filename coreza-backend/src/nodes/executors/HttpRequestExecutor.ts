import { resultFailure, resultState, resultSuccess } from "../../contracts/nodeResult";
import { rejectUnverifiedFinancialEffect, type LiveFinancialFence } from "../../live/financialFence";
import { isGenericHttpRead } from "../../live/managedFinancialCapabilities";
import { HTTP_CREDENTIAL_REQUIRED, hasInlineHttpAuth } from "../../workflow/httpCredentialPolicy";
import { HttpService, type HttpInput } from "../logic/http";
import type { INodeExecutor, NodeInput, WorkflowNode } from "../types";

export async function executeHttpRequest(input: HttpInput, owner?: string, signal?: AbortSignal) {
  const result = await HttpService.makeRequest(input, owner, signal);
  if (signal?.aborted) return resultState("cancelled", null);
  const meta = { http: { status: result.status, statusText: result.statusText, headers: result.headers } };
  return result.success ? resultSuccess(result.data, { meta })
    : resultFailure(result.error ?? "HTTP request failed", { meta, details: { status: result.status } });
}

export class HttpRequestExecutor implements INodeExecutor {
  readonly category = "HttpRequest";

  async execute(node: WorkflowNode, input: NodeInput, context?: {
    userId?: string;
    user_id?: string;
    abortSignal?: AbortSignal;
    liveFinancialFence?: LiveFinancialFence;
    resolveNodeParameters?: (node: WorkflowNode, input: NodeInput) => NodeInput;
  }) {
    const values = context?.resolveNodeParameters?.(node, input) ?? { ...node.values, ...input };
    if (hasInlineHttpAuth({ name: "HttpRequest", values })) return resultFailure(HTTP_CREDENTIAL_REQUIRED);
    if (context?.liveFinancialFence?.native) {
      return rejectUnverifiedFinancialEffect(context.liveFinancialFence, node.id,
        "Native financial workflows require registered adapters for external requests");
    }
    if (context?.liveFinancialFence && !isGenericHttpRead(values.method)) {
      return rejectUnverifiedFinancialEffect(context.liveFinancialFence, node.id,
        "Managed streaming cannot authorize a write through a generic HTTP endpoint");
    }
    return executeHttpRequest(values as HttpInput, context?.userId ?? context?.user_id, context?.abortSignal);
  }
}
