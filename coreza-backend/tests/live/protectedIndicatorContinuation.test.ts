import { createHash } from "node:crypto";
import type { Checkpoint, EventClaim, Fence, Sha256Digest } from "../../src/live/eventLedger";
import { parseRedisEntryId } from "../../src/live/eventIdentity";
import { outcomeWorkflowPredecessor, prepareOutcomeWorkflow, runOutcomeWorkflow, type OutcomeGraph } from "../../src/live/protectedOutcomeWorkflow";
import { completeOutcome, outcomeInput, readStatefulOutcomeCheckpoint } from "../../src/live/redis/outcomeLedger";
import { readProtectedStateSections, validProtectedSuccessor } from "../../src/live/protectedOutcomeState";
import { requiredWarmupBars } from "../../src/engine/indicatorStateManager";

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
  const time = 1700000100000 + (n - 1) * 60000;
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

test("writes and resumes a single EMA checkpoint in v4", async () => {
  const workflow = prepareOutcomeWorkflow(graph(["EMA"]));
  if (!workflow) throw new Error("Expected existing graph");
  const first = await step(workflow, bootstrap(), 1, 10);
  const second = await step(workflow, first, 2, 12);
  expect(readStatefulOutcomeCheckpoint(first, source, workflow.digest)?.version).toBe(4);
  const decoded = readStatefulOutcomeCheckpoint(second, source, workflow.digest);
  expect(decoded?.version).toBe(4);
  expect(decoded?.sections[0]).toMatchObject({ kind: "ema", state: { observedBars: 2, previousValue: 10 } });
});

test("reads exact legacy v3 bytes and gates continuation", () => {
  const workflow = prepareOutcomeWorkflow(graph(["EMA"]));
  if (!workflow) throw new Error("Expected existing graph");
  // Canonical v3 bytes from the pre-change format, independent of completeOutcome.
  const bytes = Buffer.from(
    '{"version":3,"count":1,"eventId":"7aea23e5d6f9d7733878f1a8f8500ff70245d103fcb1148cb9900f857ccfb141",' +
    '"entry":"1700000100000-0","graph":"4423f449d81dbe73522f8acb6dcb497a9bedb5b22633ba79e4a57faebf388fd5",' +
    '"source":"a6ede5606fcd2c5add90e7a675a2e4429ea22ceeb7e3c774e09eb0ad6314690d",' +
    '"predecessor":"24efec9b6e3238ab4ad0448dbb349b1dc258e1c660087bf2921f88d261c3b25b","stateRevision":"2","variableRevision":"0",' +
    '"sections":[{"nodeId":"i0","kind":"ema","state":{"version":4,"indicator":"ema","params":{"period":2},' +
    '"currentValue":10,"previousValue":0,"lastBarTime":"1700000100000","warmupCompleted":false,"isReady":false,' +
    '"observedBars":1,"requiredWarmupBars":2,"internalState":{"prevEma":10,"multiplier":0.6666666666666666,"period":2},' +
    '"lastWarmupTs":1700000100000}}]}',
  );
  const checkpoint: Checkpoint = { stateRevision: "2", variableRevision: "0", appliedThrough: parseRedisEntryId("1700000100000-0")!,
    state: { kind: "inline", version: "live-checkpoint/v1", byteLength: 754, base64: bytes.toString("base64"),
      digest: "023283a3818e245e4bbb56a790bf90a5437cbb50c298988805405f9d450d1af2" as Sha256Digest } };
  const decoded = readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest);
  expect(decoded?.version).toBe(3);
  expect(decoded?.sections[0]).toMatchObject({ kind: "ema", state: { observedBars: 1, currentValue: 10 } });
  expect(outcomeWorkflowPredecessor(workflow, checkpoint, source)).toBeNull();
});

test("rejects invalid state and excessive aggregate snapshot size", async () => {
  const fixture = graph(["SMA"]);
  fixture.nodes[1].values!.period = "2.0";
  const workflow = prepareOutcomeWorkflow(fixture);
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
    { period: "2.0", std_dev_multiplier: "2.0" }, {}, { session_type: "daily" },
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

test("retains a shared window above 32 candles and reads it without a second checkpoint owner", async () => {
  const fixture = graph(["RollingWindow", "RollingWindow", "EMA"]);
  fixture.nodes[1].values = { symbol: "TEST", timeframe: "1m", operation: "set", size: 64,
    candle_data: "{{ $json.data.BarSeries[0].bars[0] }}" };
  fixture.nodes[2].values = { symbol: "TEST", timeframe: "1m", operation: "get" };
  fixture.nodes[3].values!.candle_data = "{{ $json.data.latest }}";
  fixture.edges[1].source = "i0";
  fixture.edges[2].source = "i1";
  const workflow = prepareOutcomeWorkflow(fixture);
  if (!workflow) throw new Error("Expected shared window graph");
  let checkpoint = bootstrap();
  for (let i = 1; i <= 65; i++) checkpoint = await step(workflow, checkpoint, i, i);
  const decoded = readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest);
  expect(decoded?.version).toBe(4);
  expect(decoded?.sections).toHaveLength(2);
  const window = decoded?.sections[0];
  expect(window?.kind === "window" && window.bars.map(bar => bar.close)).toEqual(Array.from({ length: 64 }, (_, i) => i + 2));
});

test("retains an uninitialized derived EMA until a Consolidator emits a completed candle", async () => {
  const fixture = graph(["Consolidator", "If", "EMA"]);
  fixture.nodes[1].values = { symbol: "TEST", source_timeframe: "1m", target_timeframe: "5m", timezone: "UTC",
    candle_data: "{{ $json.data.BarSeries[0].bars[0] }}" };
  fixture.nodes[2].values = { conditions: [{ left: "{{ $json.data.emitted }}", operator: "===", right: true, dataType: "boolean" }] };
  fixture.nodes[3].values = { symbol: "TEST", timeframe: "5m", period: 2, candle_data: "{{ $('i0').json.data.bar }}" };
  fixture.edges[1].source = "i0";
  fixture.edges[2].source = "i1";
  fixture.edges[2].sourceHandle = "true";
  const workflow = prepareOutcomeWorkflow(fixture);
  if (!workflow) throw new Error("Expected derived timeframe graph");
  let checkpoint = bootstrap();
  for (let i = 1; i <= 4; i++) checkpoint = await step(workflow, checkpoint, i, i + 10);
  expect(readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest)?.sections[1]).toEqual({ nodeId: "i2", kind: "empty", ownerKind: "ema" });
  checkpoint = await step(workflow, checkpoint, 5, 15);
  const ema = readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest)?.sections[1];
  expect(ema?.kind === "ema" && ema.state.currentValue).toBe(15);
  checkpoint = await step(workflow, checkpoint, 6, 16);
  expect(readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest)?.sections[1]).toEqual(ema);
});

function loopGraph(): OutcomeGraph {
  const fixture = graph(["Loop", "Edit Fields", "Compute"]);
  fixture.nodes[1].values = { inputArray: "[1,2,3]", batchSize: 1, parallel: false, aggregate: false, continueOnError: false };
  fixture.nodes[2].values = { persistent: true, fields: [{ fieldName: "index", dataType: "number", valueMode: "expression", value: "{{ $json.data.CurrentIndex }}" }] };
  fixture.nodes[3].values = { value: 2, operator: "multiply", arg1: 3 };
  fixture.edges[1].source = "i0"; fixture.edges[1].sourceHandle = "loop";
  fixture.edges[2].source = "i0"; fixture.edges[2].sourceHandle = "done";
  fixture.edges.push({ id: "feedback", source: "i1", target: "i0", targetHandle: "in" });
  return fixture;
}

test("uses the ordinary event checkpoint for a sequential Loop with RAM-only variables", async () => {
  const fixture = loopGraph();
  fixture.nodes[1].values!.inputArray = JSON.stringify(Array.from({ length: 12 }, (_, i) => i));
  const workflow = prepareOutcomeWorkflow(fixture);
  if (!workflow) throw new Error("Expected sequential Loop graph");
  const first = await step(workflow, bootstrap(), 1, 10);
  expect(first.variableRevision).toBe("12");
  expect(readStatefulOutcomeCheckpoint(first, source, workflow.digest)).toBeFalsy();
  if (first.state.kind !== "inline") throw new Error("Expected inline checkpoint");
  const payload = JSON.parse(Buffer.from(first.state.base64, "base64").toString("utf8"));
  expect(payload.version).toBe(2);
  expect(payload).not.toHaveProperty("loop");
  expect(payload).not.toHaveProperty("sections");
});

test("admits dynamic sequential Loop input and conditional feedback without a fixed order", () => {
  const fixture = loopGraph();
  fixture.nodes[1].values!.inputArray = "{{ $json.data.BarSeries }}";
  fixture.nodes[2].name = "If";
  fixture.nodes[2].values = { conditions: [{ left: "{{ $json.data.CurrentIndex }}", operator: ">=", right: 0 }] };
  fixture.edges[3].sourceHandle = "true";
  expect(prepareOutcomeWorkflow(fixture)).not.toBeNull();
  fixture.nodes[1].values!.parallel = true;
  expect(prepareOutcomeWorkflow(fixture)).toBeNull();
  fixture.nodes[1].values!.parallel = "{{ $json.data.parallel }}";
  expect(prepareOutcomeWorkflow(fixture)).toBeNull();
  fixture.nodes[1].values!.parallel = false;
  fixture.edges[3].target = "i2";
  expect(prepareOutcomeWorkflow(fixture)).toBeNull();
});

test("rejects dropped owners and impossible indicator/window state transitions", async () => {
  const workflow = prepareOutcomeWorkflow(graph(["SMA", "SMA"]));
  if (!workflow) throw new Error("Expected multiple owners");
  const first = await step(workflow, bootstrap(), 1, 10);
  const second = await step(workflow, first, 2, 12);
  const prior = readStatefulOutcomeCheckpoint(first, source, workflow.digest)!.sections;
  const next = readStatefulOutcomeCheckpoint(second, source, workflow.digest)!.sections;
  expect(validProtectedSuccessor(prior, next)).toBe(true);
  expect(validProtectedSuccessor(next, prior)).toBe(false);
  expect(validProtectedSuccessor(prior, next.slice(1))).toBe(false);
  const section = next[0];
  if (section.kind !== "indicator") throw new Error("Expected indicator");
  expect(validProtectedSuccessor(prior, [{ ...section, state: { ...section.state, observedBars: 4 } }, next[1]])).toBe(false);
  expect(validProtectedSuccessor(prior, [{ nodeId: section.nodeId, kind: "empty", ownerKind: "indicator" }, next[1]])).toBe(false);
});

test("Ichimoku retains nullable displaced channels until the shared readiness frontier", async () => {
  const fixture = graph(["Ichimoku"]);
  delete fixture.nodes[1].values!.period;
  const params = { conversion_period: 2, base_period: 3, leading_span_b_period: 4, displacement: 2 };
  Object.assign(fixture.nodes[1].values!, params);
  expect(requiredWarmupBars("ichimoku", params)).toBe(6);
  const workflow = prepareOutcomeWorkflow(fixture);
  if (!workflow) throw new Error("Expected bounded Ichimoku graph");
  let checkpoint = bootstrap();
  for (let i = 1; i <= 7; i++) {
    checkpoint = await step(workflow, checkpoint, i, i + 10);
    const section = readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest)?.sections[0];
    if (section?.kind !== "indicator") throw new Error("Expected Ichimoku state");
    expect(section.state.isReady).toBe(i >= 6);
    expect(section.state.observedBars).toBe(i);
    const current = section.state.currentValue as Record<string, unknown>;
    expect(current.senkouB === null).toBe(i < 6);
  }
});

test("admits a multi-EMA comparison using the canonical named outputs", async () => {
  const fixture = graph(["EMA", "EMA", "If"]);
  fixture.nodes[3].values = { conditions: [{ left: "{{ $('i0').json.data.Current }}",
    right: "{{ $('i1').json.data.Current }}", operator: ">", dataType: "number" }] };
  fixture.edges[2].source = "i0";
  fixture.edges.push({ id: "ema-slow", source: "i1", target: "i2" });
  const workflow = prepareOutcomeWorkflow(fixture);
  if (!workflow) throw new Error("Expected crossover graph");
  let checkpoint = bootstrap();
  for (let i = 1; i <= 3; i++) checkpoint = await step(workflow, checkpoint, i, i * 2 + 10);
  expect(readStatefulOutcomeCheckpoint(checkpoint, source, workflow.digest)?.sections).toHaveLength(2);
  // Missing reference diagnostics remain the shared executor responsibility.
});

test("admits ordinary Switch routing and rejects unsafe synchronous regex work", () => {
  const fixture = graph(["Switch", "Compute"]);
  fixture.nodes[1].values = { cases: [{ left: 2, right: 2, operator: "===", outputName: "case1" }], enableFallback: true };
  fixture.nodes[2].values = { value: 2, operator: "multiply", arg1: 3 };
  fixture.edges[1].source = "i0"; fixture.edges[1].sourceHandle = "case1";
  expect(prepareOutcomeWorkflow(fixture)).not.toBeNull();
  fixture.nodes[1].values!.cases[0].operator = "matches_regex";
  expect(prepareOutcomeWorkflow(fixture)).toBeNull();
});

test("admits ordinary array and scalar computation, but not external effects", () => {
  const fixture = graph(["Compute", "If"]);
  fixture.nodes[1].values = { operator: "arrayLength", value: "{{ $json.data.BarSeries }}" };
  fixture.nodes[2].values = { conditions: [{ left: "{{ $json.data }}", operator: ">", right: 0 }], logicalOp: "AND" };
  fixture.edges[1].source = "i0";
  expect(prepareOutcomeWorkflow(fixture)).not.toBeNull();
  fixture.nodes[1].values!.operator = "regexMatchAll";
  expect(prepareOutcomeWorkflow(fixture)).toBeNull();
  fixture.nodes[1].name = "Store";
  expect(prepareOutcomeWorkflow(fixture)).toBeNull();
});
