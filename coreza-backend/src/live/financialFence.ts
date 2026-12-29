import { resultFailure } from "../contracts/nodeResult";
import type { ExecutionError } from "../engine/types";
import type { NativeFinancialDelivery } from "./redis/nativeFinancialAuthority";

type FinancialFailure = Readonly<ExecutionError & {
  code: "ORDER_STATUS_UNKNOWN" | "LIVE_FINANCIAL_AUTHORITY_UNAVAILABLE";
}>;

/** The in-process fence can carry the authority attached to this delivery. */
export interface LiveFinancialFence {
  readonly native?: NativeFinancialDelivery;
  readonly failure: FinancialFailure | undefined;
  block(failure: FinancialFailure): void;
}

export function createLiveFinancialFence(native?: NativeFinancialDelivery): LiveFinancialFence {
  let failure: FinancialFailure | undefined;
  return {
    ...(native && { native }),
    get failure() { return failure; },
    block(next) {
      native?.block();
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
