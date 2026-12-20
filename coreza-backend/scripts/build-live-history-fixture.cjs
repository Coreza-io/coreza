// Offline inputs for an isolated, mock-source L4 capture. No connections or job submission.
const [shape, traffic] = process.argv.slice(2);
if (!["small", "graph", "variable"].includes(shape) || !["sparse", "steady", "burst"].includes(traffic)) {
  throw new Error("Usage: node build-live-history-fixture.cjs <small|graph|variable> <sparse|steady|burst>");
}

const nodes = [{
  id: "OnBar", name: "AlpacaStreamListener", node_type: "trigger", category: "Stream",
  executionMode: "streaming", values: { environment: "paper", stream_type: ["bar"] },
}];
const edges = [];
for (let index = 0; index < (shape === "graph" ? 32 : 1); index++) {
  const id = `Window${index}`;
  nodes.push({
    id, name: "RollingWindow", node_type: "main", category: "Indicators",
    ...(shape === "graph" ? { description: "Synthetic graph metadata ".repeat(64) } : {}),
    values: {
      operation: "set", symbol: "MOCK", timeframe: "1m", size: shape === "variable" ? 500 : 1,
      candle_data: "{{ $('OnBar').json.data.BarSeries.[0].bars }}",
    },
  });
  edges.push({ id: `edge${index}`, source: "OnBar", target: id, sourceHandle: "output", targetHandle: "input" });
}

const length = traffic === "sparse" ? 12 : 600;
const events = Array.from({ length }, (_, i) => {
  const bar = {
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    open: 100, high: 102, low: 99, close: 100 + (i % 2), volume: 1000 + i,
    // Only the final event crosses the SQL batch target. Avoid carrying it through another 500 results.
    ...(shape === "variable" ? { detail: "é".repeat(i === length - 1 ? 2 ** 21 : 32 * (1 + i % 8)) } : {}),
  };
  return {
    fixtureId: `bar-${i}`,
    offsetMs: traffic === "sparse" ? i * 12000 : traffic === "steady" ? i * 20 : Math.floor(i / 100) * 2000,
    event: { data: { type: "bar", _orderingDomain: "mock", _seq: i,
      BarSeries: [{ symbol: "MOCK", interval: "1m", bars: [bar] }] } },
  };
});
process.stdout.write(JSON.stringify({
  shape, traffic, source: "mock", concurrency: 1, graph: { nodes, edges, node_clusters: [] }, events,
}) + "\n");
