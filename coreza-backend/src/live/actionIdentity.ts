import { createHash } from "node:crypto";
import { encodeIdentity, isBoundedIdentityString } from "./eventIdentity";
import type { ActionId, ActionIdentity } from "./eventLedger";

type ActionCoordinates = Pick<ActionIdentity, "eventId" | "nodeId" | "invocationPath" | "effectSlot">;
const MAX_INVOCATION_DEPTH = 64;

function isOrdinal(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

export function deriveActionIdentity({
  eventId, nodeId, invocationPath, effectSlot,
}: ActionCoordinates): ActionIdentity {
  if (typeof eventId !== "string" || eventId.length !== 64 || !/^[0-9a-f]{64}$/.test(eventId)
    || !isBoundedIdentityString(nodeId) || !isOrdinal(effectSlot)
    || !Array.isArray(invocationPath) || invocationPath.length > MAX_INVOCATION_DEPTH) {
    throw new TypeError("Invalid live action identity");
  }
  const path: ActionIdentity["invocationPath"][number][] = [];
  for (const step of invocationPath) {
    if (!step || !isBoundedIdentityString(step.nodeId) || !isOrdinal(step.ordinal)) {
      throw new TypeError("Invalid live action invocation");
    }
    path.push({ nodeId: step.nodeId, ordinal: step.ordinal });
  }
  const bytes = encodeIdentity("coreza.live.action", [eventId, nodeId, path.map((step) => [step.nodeId, step.ordinal]), effectSlot]);
  const actionId = createHash("sha256").update(bytes).digest("hex") as ActionId;
  return { version: 1, actionId, eventId, nodeId, invocationPath: path, effectSlot };
}
