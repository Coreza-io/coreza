import { decimal } from "../../portfolio/decimal";
import type { ActionIdentity } from "../eventLedger";
import { deriveOrderAction, isOrderDigest, orderAmount } from "../orderIdentity";

export const BINANCE_SPLIT_CHILD_LIMIT = 8;
export const BINANCE_SPLIT_PREPARE_BYTES = 6144;
export const BINANCE_SPLIT_SLOT_BYTES = 12288;
export const BINANCE_SPLIT_ARCHIVE_BYTES = 40960;

export const binanceSplitAdmissionsEnabled = () => process.env.LIVE_R15_BINANCE_SPOT_CLOSE_SPLIT === "1";

export type BinanceSplitTarget = Readonly<{
  rawRequestedQuantity: string;
  executableQuantity: string;
  roundingDust: string;
}>;

export type BinanceSplitBinding = BinanceSplitTarget & Readonly<{
  firstActionId: string;
  childLimit: number;
  initialAvailableQuantity: string;
  initialIncrement: string;
  initialMinimum: string;
  initialMaximum: string;
}>;
export type BinanceSplitProof = Pick<BinanceSplitBinding, "initialAvailableQuantity" | "initialIncrement" | "initialMinimum" | "initialMaximum">;

export function validateBinanceSplitBinding(split: BinanceSplitBinding, action: ActionIdentity) {
  const executable = orderAmount(split.executableQuantity);
  if (!isOrderDigest(split.firstActionId) || !Number.isInteger(split.childLimit) ||
      split.childLimit < 2 || split.childLimit > BINANCE_SPLIT_CHILD_LIMIT ||
      action.effectSlot >= split.childLimit || action.invocationPath.length !== 1 ||
      action.invocationPath[0].nodeId !== action.nodeId ||
      deriveOrderAction(action.eventId, { nodeId: action.nodeId,
        invocationPath: action.invocationPath, effectSlot: action.effectSlot }).actionId !== action.actionId ||
      String(deriveOrderAction(action.eventId, { nodeId: action.nodeId,
        invocationPath: action.invocationPath, effectSlot: 0 }).actionId) !== split.firstActionId ||
      executable !== split.executableQuantity) throw new Error("Invalid Binance split close binding");

  // Percentages can produce more fractional digits than an exchange order.
  const fixed = (quantity: string) => {
    if (typeof quantity !== "string" || !/^(?:0|[1-9][0-9]{0,29})(?:\.[0-9]{0,145}[1-9])?$/.test(quantity)) {
      throw new Error("Invalid Binance split close target");
    }
    const [whole, fraction = ""] = quantity.split(".");
    return BigInt(whole + fraction.padEnd(146, "0"));
  };
  const raw = fixed(split.rawRequestedQuantity);
  const target = fixed(executable);
  const increment = fixed(orderAmount(split.initialIncrement));
  const minimum = fixed(orderAmount(split.initialMinimum));
  const maximum = fixed(orderAmount(split.initialMaximum));
  const initialCount = (target + maximum - 1n) / maximum;
  const dust = fixed(split.roundingDust);
  if (raw !== target + dust || raw > fixed(split.initialAvailableQuantity) || dust >= increment ||
      target % increment !== 0n || minimum % increment !== 0n || maximum % increment !== 0n ||
      initialCount < 2n || initialCount > BigInt(split.childLimit) || initialCount * minimum > target) {
    throw new Error("Inconsistent Binance split close target");
  }
}

export const unfilledSplitQuantity = (target: string, filled: string) => decimal(target).sub(filled).toString();
