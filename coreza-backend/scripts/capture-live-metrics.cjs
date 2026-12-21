const { mkdir, writeFile } = require("node:fs/promises");
const { join } = require("node:path");

// Optional isolated, loopback-only Redis snapshots. Never persist raw INFO or connection settings.
async function captureRedis(port, roles) {
  const Redis = require("ioredis");
  const redis = new Redis({
    host: "127.0.0.1", port, lazyConnect: true, enableReadyCheck: false,
    connectTimeout: 5000, commandTimeout: 5000, retryStrategy: () => null, maxRetriesPerRequest: 0,
  });
  redis.on("error", () => {}); // Report a bounded failure below.
  try {
    await redis.connect();
    const requestedAt = new Date().toISOString();
    const lines = (await redis.info("all")).split(/\r?\n/);
    const fields = new Set([
      "redis_version", "run_id", "role", "aof_enabled", "rdb_last_save_time", "maxmemory", "maxmemory_policy",
      "used_memory", "used_memory_rss", "used_memory_peak", "evicted_keys", "total_commands_processed",
      "total_net_input_bytes", "total_net_output_bytes", "used_cpu_sys", "used_cpu_user",
    ]);
    const stats = {};
    for (const line of lines) {
      const [key, value] = line.split(":");
      if (fields.has(key) || /^cmdstat_(eval|evalsha|info|xreadgroup|xack|xadd|xautoclaim|sscan|lrange|hgetall|lrem)$/.test(key)) {
        stats[key] = value;
      }
    }
    if (!stats.run_id || !stats.total_net_input_bytes || !stats.total_net_output_bytes) throw new Error();
    return { roles, requestedAt, receivedAt: new Date().toISOString(), stats };
  } catch {
    throw new Error(`Redis capture unavailable for ${roles.join(",")}`);
  } finally {
    redis.disconnect();
  }
}

async function capture() {
  const [directory, backend, market, ...targets] = process.argv.slice(2);
  if (!directory || !backend || !market) {
    throw new Error("Usage: node coreza-backend/scripts/capture-live-metrics.cjs <new-directory> <backend-metrics-url> <market-metrics-url> [cache=port queue=port market=port]");
  }
  const ports = new Map();
  const seen = new Set();
  for (const target of targets) {
    const match = /^(cache|queue|market)=([1-9]\d{0,4})$/.exec(target);
    if (!match || Number(match[2]) > 65535 || seen.has(match[1])) throw new Error("Invalid or duplicate Redis role");
    const [, role, port] = match;
    seen.add(role);
    if (!ports.has(port)) ports.set(port, []);
    ports.get(port).push(role);
  }
  const snapshots = await Promise.all([["backend", backend], ["market", market]].map(async ([service, url]) => {
    const requestedAt = new Date().toISOString();
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`${service} metrics returned HTTP ${response.status}`);
    const metrics = await response.text();
    const receivedAt = new Date().toISOString();
    const processStart = metrics.match(/^coreza_process_start_time_seconds\s+(\S+)/m)?.[1];
    if (!processStart || !Number.isFinite(Number(processStart)) || Number(processStart) <= 0) {
      throw new Error(`${service} metrics are missing a valid process start time`);
    }
    return { service, metrics, requestedAt, receivedAt, processStart };
  }));
  const redis = await Promise.all([...ports].map(([port, roles]) => captureRedis(Number(port), roles)));
  await mkdir(directory);
  if (redis.length) await writeFile(join(directory, "redis.json"), JSON.stringify(redis, null, 2) + "\n", { flag: "wx" });
  await Promise.all(snapshots.map(({ service, metrics }) => writeFile(join(directory, `${service}.prom`), metrics, { flag: "wx" })));
  const metadata = snapshots.map(({ service, requestedAt, receivedAt, processStart }) => ({ service, requestedAt, receivedAt, processStart }));
  await writeFile(join(directory, "capture.json"), JSON.stringify(metadata, null, 2) + "\n", { flag: "wx" });
}

capture().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
