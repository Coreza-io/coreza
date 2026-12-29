import { resultFailure } from "../contracts/nodeResult";
import type { ExecutionError } from "../engine/types";

type FinancialFailure = Readonly<ExecutionError & {
  code: "ORDER_STATUS_UNKNOWN" | "LIVE_FINANCIAL_AUTHORITY_UNAVAILABLE";
}>;

/** In-process only. A fence never grants permission to dispatch. */
export interface LiveFinancialFence {
  readonly failure: FinancialFailure | undefined;
  block(failure: FinancialFailure): void;
}

export function createLiveFinancialFence(): LiveFinancialFence {
  let failure: FinancialFailure | undefined;
  return {
    get failure() { return failure; },
    block(next) {
      if (!failure || (failure.code !== "ORDER_STATUS_UNKNOWN" && next.code === "ORDER_STATUS_UNKNOWN")) {
        failure = next;
      }
    },
  };
}

export function rejectUnverifiedFinancialEffect(fence: LiveFinancialFence, nodeId: string, message: string) {
  const unavailable = { code: "LIVE_FINANCIAL_AUTHORITY_UNAVAILABLE", message, nodeId, phase: "execute", retryable: false } as const;
  fence.block(unavailable);
  const failure = fence.failure ?? unavailable;
  return resultFailure(failure.message, { details: { code: failure.code, recoverable: false } });
}
