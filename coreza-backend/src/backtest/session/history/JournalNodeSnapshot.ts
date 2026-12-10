import {
  isNodeResult, readNodeResult, stringifyNodeResult, toPublicNodeResult, type NodeResult,
} from "../../../contracts/nodeResult";
import type { BacktestHistoryMetrics } from "../BacktestBarHistory";

// Keep splicing well below native JSON.stringify nesting limits, including
// the additional row envelope. Deeper snapshots use the reference encoder.
const SNAPSHOT_DEPTH_LIMIT = 64;
const isRawJson = (JSON as typeof JSON & { isRawJSON?: (value: unknown) => boolean }).isRawJSON;

const snapshots = new WeakSet<JournalNodeSnapshot>();
export type JournalNodeSnapshot = Readonly<{
  json: string;
  bytes: number;
  referenceEncoding: boolean;
}>;

export function captureJournalNode(result: NodeResult, metrics?: BacktestHistoryMetrics) {
  const parents: object[] = [];
  const envelope: Record<string, unknown> = Object.create(null);
  let root: object | undefined;
  let rootSeen = false;
  let referenceEncoding = false;
  const timings = metrics?.serializationTimings;
  const stringifyStarted = timings ? performance.now() : 0;
  const observed = stringifyNodeResult(result, (holder, key, value) => {
    const object = typeof value === "object" && value !== null;
    if (!rootSeen) {
      rootSeen = true;
      if (object && !Array.isArray(value)) root = value;
    } else if (holder === root && value !== undefined && typeof value !== "function" && typeof value !== "symbol") {
      envelope[key] = value;
    }

    if (referenceEncoding) return;
    while (parents.length && parents[parents.length - 1] !== holder) parents.pop();
    if (object) {
      parents.push(value);
      // Raw JSON can bypass JSON.stringify's number normalization. For
      // example, a raw -0 must go through the previous parse-and-encode path.
      referenceEncoding = parents.length > SNAPSHOT_DEPTH_LIMIT || isRawJson?.(value) === true;
    }
  });
  if (timings) timings.nodeStringifyMs += performance.now() - stringifyStarted;

  const observedBytes = Buffer.byteLength(observed);
  // The previous capture path normalized the parsed envelope again. Preserve
  // that behavior for unusual envelopes and diagnostics with public details.
  const canonical = isNodeResult(envelope) && !Object.hasOwn(envelope, "details") && !Object.hasOwn(envelope, "control");
  let json = observed;
  if (!referenceEncoding && !canonical) {
    const normalizationStarted = timings ? performance.now() : 0;
    json = JSON.stringify(toPublicNodeResult(readNodeResult(JSON.parse(observed))));
    if (timings) timings.snapshotNormalizationMs += performance.now() - normalizationStarted;
  }
  const snapshot: JournalNodeSnapshot = Object.freeze({
    json, bytes: json === observed ? observedBytes : Buffer.byteLength(json), referenceEncoding,
  });
  snapshots.add(snapshot);
  if (metrics) {
    if (referenceEncoding) metrics.snapshotReferenceRequiredCount++;
    else if (canonical) metrics.snapshotFastPathCount++;
    else metrics.snapshotNormalizationCount++;
  }
  return { snapshot, observedBytes };
}

export function checkJournalNode(snapshot: JournalNodeSnapshot): void {
  if (!snapshots.has(snapshot)) throw new Error("Invalid backtest history node snapshot");
}

export function materializeJournalNode(snapshot: JournalNodeSnapshot): NodeResult {
  checkJournalNode(snapshot);
  return toPublicNodeResult(readNodeResult(JSON.parse(snapshot.json)));
}
