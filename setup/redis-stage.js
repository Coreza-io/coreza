// Setup-only provider selection. A failed choice returns to the same wizard
// stage; neither a missing runtime nor a declined approval chooses a fallback.
const path = require("node:path");
const fs = require("node:fs");
const { randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { assertPrivateDirectory } = require("./private-files");
const { freePort, privateText, profileDirectory } = require("./redis-install");
const { cleanupProvider } = require("./redis-providers");
const { prepareRedis, RELEASE } = require("./redis-install");
const managed = require("./managed-redis");
const { openRedis } = require("./redis-connection");
const methods = [
  { value: "docker", label: "Docker (existing local Docker engine)" },
  { value: "wsl", label: "WSL2 (existing Linux distribution)" },
  { value: "native", label: "Redis Windows (native executable)" },
  { value: "manual", label: "Manual (I install and configure Redis myself)" },
];
const labels = { docker: "Docker", wsl: "WSL2", native: "Redis Windows / native Redis", manual: "Manual" };
const roles = ["queue", "cache"];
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
  return locations.map((location, i) => {
    const values = { ...snapshots[i].values, ...updates[i] };
    const Redis = require(require.resolve("ioredis", { paths: [path.join(root, location)] }));
    return { Redis, values };
  });
}
async function verifySelection(setup, snapshots, updates, method, progress, attempt) {
  const targets = configuredValues(setup.projectRoot, snapshots, updates);
  const endpoints = targets.flatMap(({ Redis, values }) => roles.map(usage => {
    const client = openRedis(Redis, values, usage);
    return { Redis, values, usage, options: client.options };
  }));
  if (method !== "manual") {
    progress(setup.options.noStart ? "Checking Redis without starting services…" : "Checking or starting the selected Redis instance…");
    const context = { ...setup, async startRedis(endpoint, signal) {
      const child = await managed.startRedis.call(setup, endpoint, signal);
      if (attempt?.created && child?.pid) attempt.child = child;
      return child;
    } };
    const result = await managed.startRedisInstances.call(context, endpoints, {
      signal: setup.ui?.signal, progress, allowStart: !setup.options.noStart,
    });
    if (result.deferred) {
      progress("Saved Redis configuration validated. Startup and live readiness will be checked on the next normal launch.", 3);
      return;
    }
  }
  progress("Checking queue and cache connections for both services…");
  const reports = await Promise.all(endpoints.map(async ({ Redis, values, usage }) => {
    const client = openRedis(Redis, values, usage);
    try {
      await client.connect();
      return await client.ping() === "PONG";
    } catch { return false; }
    finally { client.disconnect(); }
  }));
  if (reports.some(ok => !ok)) throw new Error("Redis is unreachable. Check its URL, credentials and running service.");
  progress("Redis ready for both services.");
}

// Only records returned by this attempt's provisioning callback can be
// rolled back. Existing profiles and existing services are never stopped.
async function rollbackAttempt(root, attempt, progress = () => {}) {
  const created = attempt.created;
  if (!created) return;
  const { dir, profile } = created;
  if (dir !== profileDirectory(profile.port) || profile.project !== fs.realpathSync(root)) throw new Error("Redis cleanup identity mismatch.");
  assertPrivateDirectory(dir);
  const recorded = JSON.parse(privateText(path.join(dir, "profile.json")));
  if (JSON.stringify(recorded) !== JSON.stringify(profile)) {
    throw new Error("Redis profile changed during installation; cleanup is unsafe.");
  }
  const lock = path.join(dir, "startup.lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  let archived;
  try {
  progress("Recovering only resources created by this failed attempt…");
  if (profile.kind === "docker-desktop" || profile.kind === "wsl") {
    await cleanupProvider(profile);
  } else if (attempt.child && attempt.child.exitCode == null && attempt.child.signalCode == null) {
    const child = attempt.child;
    child.ref();
    child.kill("SIGTERM");
    const deadline = Date.now() + 5000;
    while (child.exitCode == null && child.signalCode == null && Date.now() < deadline) await delay(100);
    child.unref();
    if (child.exitCode == null && child.signalCode == null) throw new Error("New Redis process did not stop.");
  }
  if (!await freePort(profile.port)) throw new Error("Redis port is still occupied. Existing or uncertain processes were left unchanged.");
  // Retain the full failed profile and data for review instead of deleting
  // persistent state. The normal profile location is now available for retry.
  archived = dir + ".failed-" + randomBytes(8).toString("hex");
  fs.renameSync(dir, archived);
  progress("Failed installation isolated. Its data was retained; you can choose another method.");
  } finally { fs.rmdirSync(path.join(archived && fs.existsSync(archived) ? archived : dir, "startup.lock")); }
}

async function configureRedisStage(setup, { prepare = prepareRedis, verify = verifySelection, rollback = rollbackAttempt, readSnapshot } = {}) {
  const root = setup.projectRoot;
  const readRuntimeEnv = readSnapshot || require("./backendEnv").readRuntimeEnv;
  const paths = [path.join(root, "coreza-backend", ".env"), path.join(root, "coreza-backend", "market-stream-service", ".env")];
  const ui = setup.ui;
  const interactive = Boolean(ui || (process.stdin.isTTY && process.stdout.isTTY));
  const progress = message => { console.log(message); ui?.redisProgress(message); };
  const approve = async label => ui ? await ui.ask(label, { kind: "redis-confirm" }) === true :
    interactive && (await setup.ask(label + " Type YES to approve: ")).trim() === "YES";
  let error;
  // Detect first. A verified existing local server or an owned saved profile
  // needs no provisioning preference. Keep custom topology on the Manual path.
  try {
    ui?.signal.throwIfAborted();
    ui?.redisProgress("Checking for an existing Redis installation…");
    const snapshots = paths.map(file => readRuntimeEnv(file));
    const updates = await prepare(root, snapshots[0].values, snapshots[1].values, {
      method: "auto", signal: ui?.signal, progress,
    });
    if (updates) {
      progress("Existing Redis selected; no provisioning required.");
      await verify(setup, snapshots, updates, "auto", progress, {});
      setup.redisSnapshots = snapshots;
      setup.redisUpdates = updates;
      progress("Redis configuration prepared for both Coreza services.");
      return;
    }
  } catch (err) {
    ui?.signal.throwIfAborted();
    error = safeError(err);
    if (!interactive) throw new Error(error);
  }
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
    const attempt = {};
    try {
      ui?.redisProgress("Selected method: " + labels[method]);
      if (method === "manual") {
        const ready = !interactive || await approve("Install and start Redis yourself. Configure the Redis URLs in both service .env files if you are not using localhost:6379. Coreza will not install Redis in Manual mode. Confirm Redis is ready for verification.");
        if (!ready) throw new Error("Manual installation was not confirmed. Choose another method or retry when ready.");
      }
      // Manual users may edit their env files while waiting for this prompt.
      const snapshots = paths.map(file => readRuntimeEnv(file));
      progress("Checking existing Redis configuration and selected runtime…");
      const updates = await prepare(root, snapshots[0].values, snapshots[1].values, {
        method, signal: ui?.signal, progress,
        onCreated: record => { attempt.created = record; },
        choosePort: async port => {
          const label = "Port " + port + " belongs to another checkout. Enter an unused port for a separate, empty Redis instance (for example, 6380). The existing Redis data will be kept.";
          return ui ? ui.ask(label, { kind: "text" }) : setup.ask(label);
        },
        chooseDistro: async names => ui ? ui.ask("Choose an existing WSL2 distribution", { kind: "select",
          options: names.map(name => ({ value: name, label: name })), placeholder: "Select a distribution" }) :
          (await setup.ask("Choose an existing WSL2 distribution: " + names.join(", ") + ": ")).trim(),
        approveInstall: async (selected, provider) => {
          const approved = await approve(approvalText(selected, provider));
          if (approved) progress("Installation approved.");
          return approved;
        },
        approveFresh: () => approve("An existing configured Redis is offline. Confirm the previous workflows and orders have been reconciled, required data preserved and fresh Redis storage approved."),
        approveReuse: async version => {
          const accepted = await approve("Redis " + version + " is compatible but its durability settings or ACLs are not fully verified. Reuse it without changing its configuration? You can configure its persistence separately.");
          if (accepted) attempt.reusedExternal = true;
          return accepted;
        },
      });
      progress(method === "manual" ? "Manual configuration selected; no provisioning performed." : "Selected Redis configuration prepared.");
      await verify(setup, snapshots, updates, attempt.reusedExternal ? "manual" : method, progress, attempt);
      setup.redisSnapshots = snapshots;
      setup.redisUpdates = updates;
      progress("Redis configuration prepared for both Coreza services.");
      return;
    } catch (err) {
      let cleanupError;
      try { await rollback(root, attempt, progress); } catch { cleanupError = " Failed installation resources were retained because safe cleanup could not be confirmed. Reconcile them before retrying."; }
      ui?.signal.throwIfAborted();
      error = safeError(err) + (cleanupError || "");
      if (!interactive) throw new Error(error);
      // Keep the same step and prompt for a different choice or retry.
    }
  }
}
module.exports = { configureRedisStage, methods, approvalText, verifySelection, safeError, rollbackAttempt };
