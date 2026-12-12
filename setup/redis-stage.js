// Setup-only provider selection. A failed choice returns to the same wizard
// stage; neither a missing runtime nor a declined approval chooses a fallback.
const path = require("node:path");
const { prepareRedis, RELEASE } = require("./redis-install");
const managed = require("./managed-redis");
const { openRedis, inspectRedis, streamIdentity } = require("../coreza-backend/market-stream-service/redis-market.cjs");
const methods = [
  { value: "docker", label: "Docker (existing local Docker engine)" },
  { value: "wsl", label: "WSL2 (existing Linux distribution)" },
  { value: "native", label: "Redis Windows (native executable)" },
  { value: "manual", label: "Manual (I install and configure Redis myself)" },
];
const labels = { docker: "Docker", wsl: "WSL2", native: "Redis Windows / native Redis", manual: "Manual" };
const roles = ["queue", "cache", "market_stream"];
function approvalText(method, provider) {
  if (method === "docker") return "Approve downloading the pinned Redis image, creating a dedicated persistent volume/container and starting Redis in your existing local Docker engine? Docker itself will not be installed.";
  if (method === "wsl") return "Approve checking or downloading the Redis package and creating private Redis data/configuration in the selected existing WSL2 distribution (" + provider.distro + ")? WSL2 and Linux distributions will not be installed or enabled.";
  return "Approve installing and configuring native Redis? If a compatible binary is unavailable on Windows, Coreza downloads the checksum-pinned community Redis " + RELEASE.version + " ZIP into your private user directory. No system-wide package is replaced.";
}
function safeError(error) {
  const message = String(error?.message || "");
  // Never send a URI, raw subprocess command, credential or stack to the browser.
  if (/redis[s]?:\/\/|[\r\n]|--password|access.token|secret.key/i.test(message)) return "Redis setup could not complete. Check the selected runtime and configured Redis settings, then retry or choose another method.";
  return message.slice(0, 500) || "Redis setup could not complete. Choose another method.";
}
function configuredValues(root, snapshots, updates) {
  const locations = ["coreza-backend", "coreza-backend/market-stream-service"];
  const overrides = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^REDIS_/i.test(key)));
  return locations.map((location, i) => {
    const values = { ...snapshots[i].values, ...updates[i] };
    for (const [key, value] of Object.entries(overrides)) {
      if (values[key] !== undefined && values[key] !== value) throw new Error("A process Redis environment override differs from the selected configuration. Remove or reconcile it before retrying.");
      values[key] = value;
    }
    const Redis = require(require.resolve("ioredis", { paths: [path.join(root, location)] }));
    return { Redis, values };
  });
}
async function verifySelection(setup, snapshots, updates, method, progress) {
  const targets = configuredValues(setup.projectRoot, snapshots, updates);
  const endpoints = targets.flatMap(({ Redis, values }) => roles.map(usage => {
    const client = openRedis(Redis, values, usage);
    return { Redis, values, usage, options: client.options };
  }));
  if (method !== "manual") {
    if (setup.options.noStart) {
      progress("Redis configured. Startup and live readiness will be checked on the next normal launch.");
      return;
    }
    progress("Starting the selected Redis instance…");
    await managed.startRedisInstances.call(setup, endpoints, { signal: setup.ui?.signal, progress });
  }
  progress("Verifying Redis version, authentication, capabilities and shared market stream…");
  const reports = await Promise.all(endpoints.map(async endpoint => {
    const client = openRedis(endpoint.Redis, endpoint.values, endpoint.usage);
    try {
      await client.connect();
      if (await client.ping() !== "PONG") throw new Error();
      const report = await inspectRedis(client);
      if (!report.compatibleVersion) throw new Error();
      return { usage: endpoint.usage, report };
    } catch { throw new Error("Redis is unreachable or below version 7.4.12. Check its URL, credentials and installed version, then retry."); }
    finally { client.disconnect(); }
  }));
  const streams = reports.filter(x => x.usage === "market_stream").map(x => x.report);
  if (streams.some(r => Object.values(r.capabilities).some(value => !value))) throw new Error("The selected market Redis is missing required commands. Choose another method or configure a compatible server.");
  if (new Set(streams.map(streamIdentity)).size !== 1) throw new Error("Backend and market-stream must use the same Redis primary and database.");
  if (method !== "manual" && streams.some(r => !r.candidate)) throw new Error("Managed Redis failed durability or ACL verification. Check the installation before continuing.");
  if (streams.some(r => !r.candidate)) progress("Manual Redis is reachable; full durability is unverified. Protected trading remains disabled.");
  else progress("Redis ready. Version " + streams[0].version + " and required capabilities verified.");
}
async function configureRedisStage(setup, { prepare = prepareRedis, verify = verifySelection, readSnapshot } = {}) {
  const root = setup.projectRoot;
  const readRuntimeEnv = readSnapshot || require("./backendEnv").readRuntimeEnv;
  const paths = [path.join(root, "coreza-backend", ".env"), path.join(root, "coreza-backend", "market-stream-service", ".env")];
  const ui = setup.ui;
  const interactive = Boolean(ui || (process.stdin.isTTY && process.stdout.isTTY));
  const progress = message => { console.log(message); ui?.redisProgress(message); };
  const approve = async label => ui ? await ui.ask(label, { kind: "redis-confirm" }) === true :
    interactive && (await setup.ask(label + " Type YES to approve: ")).trim() === "YES";
  let error;
  for (;;) {
    ui?.signal.throwIfAborted();
    ui?.redisChoice(error);
    if (error && !ui) console.error(error);
    let method;
    if (ui) method = await ui.ask("Select Redis installation method", { kind: "select", options: methods, placeholder: "Choose an installation method" });
    else if (interactive) method = (await setup.ask("Redis method (docker / wsl / native / manual): ")).trim().toLowerCase();
    else method = "manual"; // noninteractive setup never installs without approval
    if (!methods.some(item => item.value === method)) {
      error = "Choose one of the available Redis installation methods.";
      continue;
    }
    try {
      ui?.redisProgress("Selected method: " + labels[method], true);
      if (method === "manual") {
        const ready = !interactive || await approve("Install and start Redis 7.4.12 or newer yourself. Configure the Redis URLs in both service .env files if you are not using localhost:6379. Coreza will not install Redis in Manual mode. Confirm Redis is ready for verification.");
        if (!ready) throw new Error("Manual installation was not confirmed. Choose another method or retry when ready.");
      }
      // Manual users may edit their env files while waiting for this prompt.
      const snapshots = paths.map(file => readRuntimeEnv(file));
      progress("Checking existing Redis configuration and selected runtime…");
      const updates = await prepare(root, snapshots[0].values, snapshots[1].values, {
        method, signal: ui?.signal, progress,
        chooseDistro: async names => ui ? ui.ask("Choose an existing WSL2 distribution", { kind: "select",
          options: names.map(name => ({ value: name, label: name })), placeholder: "Select a distribution" }) :
          (await setup.ask("Choose an existing WSL2 distribution: " + names.join(", ") + ": ")).trim(),
        approveInstall: (selected, provider) => approve(approvalText(selected, provider)),
        approveFresh: () => approve("An existing configured Redis is offline. Confirm the previous workflows and orders have been reconciled, required data preserved and fresh Redis storage approved."),
      });
      await verify(setup, snapshots, updates, method, progress);
      setup.redisSnapshots = snapshots;
      setup.redisUpdates = updates;
      progress("Redis configuration prepared for both Coreza services.");
      return;
    } catch (err) {
      ui?.signal.throwIfAborted();
      error = safeError(err);
      if (!interactive) throw new Error(error);
      // Keep the same step and prompt for a different choice or retry.
    }
  }
}
module.exports = { configureRedisStage, methods, approvalText, verifySelection, safeError };
