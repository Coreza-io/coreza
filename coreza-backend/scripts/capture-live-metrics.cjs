const { mkdir, writeFile } = require("node:fs/promises");
const { join } = require("node:path");

async function capture() {
  const [directory, backend, market] = process.argv.slice(2);
  if (!directory || !backend || !market) {
    throw new Error("Usage: node coreza-backend/scripts/capture-live-metrics.cjs <new-directory> <backend-metrics-url> <market-metrics-url>");
  }
  const snapshots = await Promise.all([["backend", backend], ["market", market]].map(async ([service, url]) => {
    const requestedAt = new Date().toISOString();
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`${service} metrics returned HTTP ${response.status}`);
    const metrics = await response.text();
    const processStart = metrics.match(/^coreza_process_start_time_seconds\s+(\S+)/m)?.[1];
    if (!processStart || !Number.isFinite(Number(processStart))) {
      throw new Error(`${service} metrics are missing a valid process start time`);
    }
    return { service, metrics, requestedAt, processStart };
  }));
  await mkdir(directory);
  await Promise.all(snapshots.map(({ service, metrics }) => writeFile(join(directory, `${service}.prom`), metrics, { flag: "wx" })));
  const metadata = snapshots.map(({ service, requestedAt, processStart }) => ({ service, requestedAt, processStart }));
  await writeFile(join(directory, "capture.json"), JSON.stringify(metadata, null, 2) + "\n", { flag: "wx" });
}

capture().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
