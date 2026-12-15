import { createHash } from "node:crypto";
import type { Checkpoint, EventClaim, Fence, Sha256Digest } from "../../src/live/eventLedger";
import { parseRedisEntryId } from "../../src/live/eventIdentity";
import { prepareOutcomeWorkflow, runOutcomeWorkflow, type OutcomeGraph } from "../../src/live/protectedOutcomeWorkflow";
import { completeOutcome, outcomeInput, readStatefulOutcomeCheckpoint } from "../../src/live/redis/outcomeLedger";
import { readProtectedStateSections } from "../../src/live/protectedOutcomeState";

const source = {
  provenance: { activation: {
    tenantId: "11111111-1111-4111-8111-111111111111", workflowId: "22222222-2222-4222-8222-222222222222",
    reportingActivationId: "33333333-3333-4333-8333-333333333333", workflowVersionId: "44444444-4444-4444-8444-444444444444",
    graphRevision: "revision:1",
  }, streamKey: "strategy:fixture", generation: "55555555-5555-4555-8555-555555555555", consumerGroup: "fixture" },
  authority: { epoch: "storage:1", database: 2 },
};
function bootstrap(): Checkpoint {
  const bytes = Buffer.from(JSON.stringify({ version: 1, count: 0, eventId: null }));
  return { stateRevision: "1", variableRevision: "0", appliedThrough: null, state: {
    kind: "inline", version: "live-checkpoint/v1", byteLength: bytes.length, base64: bytes.toString("base64"),
    digest: createHash("sha256").update(bytes).digest("hex") as Sha256Digest,
  } };
}
function graph(names: readonly string[]): OutcomeGraph {
  const trigger = { id: "trigger", name: "Streaming", category: "Trigger", node_type: "trigger", executionMode: "streaming" };
  const nodes = names.map((name, i) => ({ id: "i" + i, name, category: "Indicators", node_type: "main",
    values: { symbol: "TEST", timeframe: "1m", period: i === 1 ? 3 : 2, candle_data: "{{ $json.data.BarSeries[0].bars[0] }}" } }));
  return { nodes: [trigger, ...nodes], edges: nodes.map(node => ({ id: "e" + node.id, source: trigger.id, target: node.id })), nodeClusters: [] };
}
async function step(workflow: NonNullable<ReturnType<typeof prepareOutcomeWorkflow>>, previous: Checkpoint, n: number, close: number) {
  const time = 1700000000000 + n * 60000;
  const entry = parseRedisEntryId(String(time) + "-0")!;
  const raw = Buffer.from(JSON.stringify({ version: 1, provenance: source.provenance, payload: { data: {
    type: "bar", BarSeries: [{ symbol: "TEST", interval: "1Min", bars: [{ time, open: close, high: close + 2, low: close - 1, close, volume: 10 }] }],
  } } }));
  const input = outcomeInput(source, entry, raw, true);
  if (!input) throw new Error("Invalid fixture input");
  const claim: EventClaim = { ...input, predecessor: previous, admittedAtMs: time + 1,
    admittedBy: { source, ownerId: "66666666-6666-4666-8666-666666666666", fence: String(n) as Fence } };
  const result = await runOutcomeWorkflow(workflow, claim, new AbortController().signal);
  if (!result) throw new Error("Expected protected workflow result");
  const complete = completeOutcome(claim, n, time + 2, result.result, result.graph, result.variableRevision, result.sections);
  if (!complete) throw new Error("Expected encodable checkpoint");
  return complete.checkpoint;
}

test("preserves independent EMA/SMA/RSI/ATR states across isolated event runs", async () => {
  const workflow = prepareOutcomeWorkflow(graph(["EMA", "EMA", "SMA", "RSI", "ATR"]));
  if (!workflow) throw new Error("Expected multiple indicator owners");
  let checkpoint = bootstrap();
  for (const [i, close] of [10, 12, 14].entries()) checkpoint = await step(workflow, checkpoint, i + 1, close);
  const decoded = readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest);
  expect(decoded?.version).toBe(4);
  const states = decoded?.sections.flatMap(section => section.kind === "ema" || section.kind === "indicator" ? [section.state] : []) ?? [];
  expect(states).toHaveLength(5);
  expect(states.map(state => state.observedBars)).toEqual([3, 3, 3, 3, 3]);
  expect(states[0].currentValue).toBeCloseTo(13.1111111111, 8);
  expect(states[1].currentValue).toBeCloseTo(12.5, 8);
  expect(states[2].currentValue).toBe(13);
  expect(states[3].currentValue).toBe(100);
  expect(states[4].currentValue).toBeCloseTo(3.75, 8);
  expect(readProtectedStateSections(decoded?.sections, 3)).toBeNull();
  expect(readProtectedStateSections(decoded?.sections, 4)).not.toBeNull();
});

test("keeps the existing single EMA checkpoint in v3", async () => {
  const workflow = prepareOutcomeWorkflow(graph(["EMA"]));
  if (!workflow) throw new Error("Expected existing graph");
  const checkpoint = await step(workflow, bootstrap(), 1, 10);
  expect(readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest)?.version).toBe(3);
});

test("rejects invalid state and excessive aggregate snapshot size", async () => {
  const workflow = prepareOutcomeWorkflow(graph(["SMA"]));
  if (!workflow) throw new Error("Expected SMA graph");
  const checkpoint = await step(workflow, bootstrap(), 1, 10);
  const decoded = readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest)!;
  const section = decoded.sections[0];
  if (section.kind !== "indicator") throw new Error("Expected indicator section");
  expect(readProtectedStateSections([{ ...section, state: { ...section.state, internalState: { ...section.state.internalState, window: [10, 11] } } }], 4)).toBeNull();
  const oversized = graph(Array.from({ length: 8 }, () => "SMA"));
  for (const node of oversized.nodes.slice(1)) node.values!.period = 500;
  expect(prepareOutcomeWorkflow(oversized)).toBeNull();
});

test("continues the additional bounded scalar and multi-channel updaters", async () => {
  const fixture = graph(["MACD", "Bollinger Bands", "OBV", "VWAP", "VolumeOscillator", "ADX", "Stoch", "Support & Resistance"]);
  const configs = [
    { fastPeriod: 2, slowPeriod: 3, signalPeriod: 2 },
    { period: 2, std_dev_multiplier: 2 }, {}, { session_type: "daily" },
    { short_period: 2, long_period: 3, type: "percentage" }, { period: 2 },
    { k_period: 2, d_period: 2 }, { method: "historical", lookback_period: 2, sensitivity: 1, num_levels: 3 },
  ];
  fixture.nodes.slice(1).forEach((node, i) => {
    delete node.values!.period;
    Object.assign(node.values!, configs[i]);
  });
  const workflow = prepareOutcomeWorkflow(fixture);
  if (!workflow) throw new Error("Expected additional indicator graph");
  let checkpoint = bootstrap();
  for (const [i, close] of [10, 12, 14, 13, 15, 16].entries()) checkpoint = await step(workflow, checkpoint, i + 1, close);
  const sections = readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest)?.sections;
  expect(sections).toHaveLength(8);
  expect(sections?.every(section => section.kind === "indicator" && section.state.observedBars === 6)).toBe(true);
  const obv = sections?.find(section => section.nodeId === "i2");
  expect(obv?.kind === "indicator" && obv.state.currentValue).toBe(40);
});
