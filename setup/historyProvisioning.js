const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { openPrivateTemp, retiredHistoryKeys } = require("./backendEnv");

const directoryKey = "BACKTEST_HISTORY_SPOOL_DIR";
const idKey = "BACKTEST_HISTORY_SPOOL_ID";
const windowsKey = "BACKTEST_HISTORY_WINDOWS_JOURNAL";
const limits = {
  BACKTEST_HISTORY_MAX_SPOOL_BYTES: "2147483648",
  BACKTEST_HISTORY_MAX_RUN_BYTES: "536870912",
  BACKTEST_HISTORY_MIN_FREE_BYTES: "268435456",
};
const runtimeKeys = [...Object.keys(limits), directoryKey, idKey, windowsKey,
  "BACKTEST_HISTORY_ARCHIVE_CLEANUP", "BACKTEST_HISTORY_RETENTION_DAYS"];

function historyValues(existing, keys = runtimeKeys) {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(existing, key)).map(key => [key, existing[key]]));
}

function assertHistoryOverrides(history, keys) {
  for (const key of keys) {
    if (process.env[key] !== undefined && process.env[key] !== history[key]) {
      throw new Error(`Process environment conflicts with the persisted history setting ${key}.`);
    }
  }
}

function validateConfiguredHistory(backendRoot, existing, offline) {
  if (!offline && !existing[directoryKey] && !existing[idKey]) return false;
  const keys = [...runtimeKeys, ...retiredHistoryKeys];
  const history = historyValues(existing, keys);
  assertHistoryOverrides(history, keys);
  preflight(backendRoot, history, offline ? "--existing" : "--configuration-only");
  return true;
}

function isWithin(directory, parent) {
  const relative = path.relative(parent, directory);
  return relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative));
}

function saveRecord(file, record, createOnly) {
  const temporary = file + "." + randomUUID() + ".tmp";
  const fd = openPrivateTemp(temporary);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(record) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (createOnly) fs.linkSync(temporary, file);
    else fs.renameSync(temporary, file);
    if (process.platform === "linux") {
      const parent = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readRecord(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096 ||
        (process.getuid && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()))) {
      throw new Error("The history provisioning record must be a private file owned by the installer account.");
    }
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      throw new SyntaxError("Invalid history provisioning record");
    }
    return record;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    if (error instanceof SyntaxError) throw new Error("The history provisioning record is invalid. Verify the original spool identity before retrying.");
    throw error;
  }
}

function preflight(backendRoot, history, option, script = "provision-backtest-history.ts") {
  let tsx;
  try { tsx = require.resolve("tsx/cjs", { paths: [backendRoot] }); } catch {
    throw new Error("Install the backend development dependencies to run local journal preflight.");
  }
  // The process with the timeout also owns the journal lock.
  const child = spawnSync(process.execPath, ["--require", tsx, path.join(backendRoot, "scripts", script),
    ...(option ? [option] : [])], {
    cwd: backendRoot,
    env: {
      ...history,
      PATH: process.env.PATH,
      TEMP: process.env.TEMP,
      TMPDIR: process.env.TMPDIR,
      SystemRoot: process.env.SystemRoot,
    },
    timeout: 45_000,
    maxBuffer: 16 * 1024,
    windowsHide: true,
    encoding: "utf8",
  });
  if (child.status === 0) return child.stdout.trim();
  let detail;
  try { detail = JSON.parse(child.stderr); } catch { /* Only surface typed errors from the preflight. */ }
  throw new Error(
    detail?.code && detail?.message
      ? `${detail.code}: ${detail.message} Stop any running backend before retrying setup.`
      : "Could not preflight the history journal. Verify the backend's Node runtime, directory and native dependencies.",
  );
}

// Provision or verify storage for ordinary live history.
async function provisionLiveHistory(backendRoot, existing, project, { fresh, runtime, confirm }) {
  const keys = ["LIVE_HISTORY_SPOOL_DIR", "LIVE_HISTORY_SPOOL_ID"];
  const file = path.join(backendRoot, ".live-history-provisioning.json");
  let record = readRecord(file);
  const original = record?.state === "complete";
  const hasSpoolSettings = keys.some(key => Object.hasOwn(existing, key) || process.env[key] !== undefined);
  if (!record) {
    if (hasSpoolSettings) throw new Error("Restore the original live history provisioning record.");
    const parent = process.platform === "win32" ? process.env.LOCALAPPDATA : os.homedir();
    const spoolId = randomUUID();
    const directory = process.env.COREZA_SETUP_LIVE_HISTORY_DIR || path.join(parent, `CorezaLiveHistory-${project}-${spoolId}`);
    if (!/^[a-z]{20}$/.test(project) || !path.isAbsolute(directory) || fs.existsSync(directory)
        || isWithin(directory, path.dirname(backendRoot)) || isWithin(directory, os.tmpdir())) {
      throw new Error("Choose a new private persistent live journal directory outside temporary files and the checkout.");
    }
    record = { version: 1, project, platform: process.platform, directory, spoolId, state: "reserved", fresh };
    saveRecord(file, record, true);
  }
  const values = { LIVE_HISTORY_SPOOL_DIR: record.directory, LIVE_HISTORY_SPOOL_ID: record.spoolId };
  if (record.project !== project || record.version !== 1 || record.platform !== process.platform ||
      !["reserved", "pending", "complete"].includes(record.state) || keys.some(k => Object.hasOwn(existing, k) && existing[k] !== values[k]) ||
      (process.env.COREZA_SETUP_LIVE_HISTORY_DIR && process.env.COREZA_SETUP_LIVE_HISTORY_DIR !== record.directory)) {
    throw new Error("Live journal volume identity changed.");
  }
  assertHistoryOverrides(values, keys);
  const redis = Object.fromEntries(Object.entries({ ...runtime, ...process.env }).filter(([key]) => key.startsWith("REDIS_")));
  const environment = { ...values, ...redis, SUPABASE_PROJECT_ID: project };
  const create = record.state === "reserved";
  const freshCreate = create && record.fresh === true && fresh;
  if (create) {
    if (fs.existsSync(record.directory)) throw new Error("The reserved live journal directory already exists. Verify the original volume.");
    if (freshCreate) preflight(backendRoot, environment, "--check-fresh", "provision-live-history.ts");
    // Once creation may have started, an absent directory is ambiguous.
    record = { ...record, state: "pending" };
    saveRecord(file, record, false);
  }
  const status = preflight(backendRoot, environment, create ? freshCreate ? "--create-fresh" : "--create" : "--existing", "provision-live-history.ts");
  if (record.state === "pending") saveRecord(file, { ...record, state: "complete" }, false);
  if (status === "unclassified" && original && !create) {
    let target = "the configured Redis target";
    try {
      const url = new URL((redis.REDIS_CACHE_URL || redis.REDIS_URL).trim().split(/\s/)[0]);
      const database = /^\/([0-9]+)$/.exec(url.pathname)?.[1];
      target = `${url.hostname}:${url.port || 6379}${database === undefined ? "" : `, database ${database}`}`;
    } catch { /* Keep endpoints with unknown formatting redacted. */ }
    if (await confirm(`First-time R15 enrollment for journal ${record.spoolId} at ${target}. Confirm all workflows are stopped and independent records show this is the original journal, R15 was never initialized, and no order or financial evidence was lost.`)) {
      preflight(backendRoot, environment, "--adopt-pre-r15", "provision-live-history.ts");
      return values;
    }
  }
  if (status) console.warn("R15 enrollment requires verified first-time Setup enrollment or recovery of the original financial state.");
  return values;
}

async function provisionHistory(backendRoot, existing, project, question, startingFromTty, { useDefaults = false } = {}) {
  const platform = process.platform;
  const windows = platform === "win32";
  const requested = process.env.COREZA_SETUP_HISTORY;
  if (requested && !["auto", "experimental", "off"].includes(requested)) {
    throw new Error("Set COREZA_SETUP_HISTORY to auto, experimental or off.");
  }
  const skip = () => {
    console.log("Backtest journal preflight skipped. Keep detailed backtest history off until a journal is ready.");
    return undefined;
  };
  if (requested === "off") return skip();
  const recordFile = path.join(backendRoot, ".backtest-history-provisioning.json");
  let record = readRecord(recordFile);
  const hasBinding = Boolean(record || Object.hasOwn(existing, directoryKey) || Object.hasOwn(existing, idKey));
  if (platform !== "linux" && !windows) {
    if (requested || hasBinding) throw new Error("Native history requires Linux or Windows. Use a supported Linux container or rerun with COREZA_SETUP_HISTORY=off.");
    return skip();
  }

  const history = historyValues(existing);

  if (!hasBinding && !requested && !startingFromTty) return skip();
  for (const key of retiredHistoryKeys) {
    if (process.env[key] !== undefined) {
      throw new Error(`Remove retired ${key} from the installer process environment before provisioning.`);
    }
  }

  if (record?.windowsExperimental && !Object.hasOwn(history, windowsKey)) history[windowsKey] = "experimental";
  if (windows && history[windowsKey] !== "experimental") {
    const confirmed = requested === "experimental" || (useDefaults && !hasBinding) || (startingFromTty &&
      /^y(es)?$/i.test((await question("Enable experimental Windows backtest history? [y/N] ")).trim()));
    if (!confirmed) {
      if (requested && !startingFromTty) {
        throw new Error("Set COREZA_SETUP_HISTORY=experimental to provision a Windows journal noninteractively.");
      }
      return skip();
    }
    history[windowsKey] = "experimental";
  }

  if (hasBinding && !record) {
    if (!history[directoryKey] || !history[idKey] || !(existing.SUPABASE_URL || existing.SUPABASE_PROJECT_ID)) {
      throw new Error("Verify the original backend project, spool path and UUID before rerunning setup.");
    }
    const confirmed = process.env.COREZA_SETUP_ADOPT_HISTORY === project || (startingFromTty &&
      /^y(es)?$/i.test((await question(`Verify and adopt the configured history spool for project ${project}? [y/N] `)).trim()));
    if (!confirmed) throw new Error("Confirm the original spool's project before adopting it, or rerun with COREZA_SETUP_HISTORY=off.");
  }

  const projectUrl = `https://${project}.supabase.co`;
  if (hasBinding && ((existing.SUPABASE_URL && existing.SUPABASE_URL.replace(/\/$/, "") !== projectUrl) ||
      (existing.SUPABASE_PROJECT_ID && existing.SUPABASE_PROJECT_ID !== project))) {
    throw new Error("The retained history spool belongs to a different backend project.");
  }
  if ((process.env.SUPABASE_URL !== undefined && process.env.SUPABASE_URL.replace(/\/$/, "") !== projectUrl) ||
      (process.env.SUPABASE_PROJECT_ID !== undefined && process.env.SUPABASE_PROJECT_ID !== project)) {
    throw new Error("Backend project overrides conflict with the project selected for history provisioning.");
  }

  if (!record && !hasBinding) {
    const approved = useDefaults || requested || /^y(es)?$/i.test((await question(
      "Provision a private journal with a 2 GiB spool, 512 MiB per run, 256 MiB free-space reserve, remote cleanup enabled and 7-day history retention? [y/N] ",
    )).trim());
    if (!approved) return skip();
    if (useDefaults) console.log("Applying default backtest history policy: 2 GiB local spool, 512 MiB per run, 256 MiB free-space reserve, remote cleanup and 7-day retention." + (windows ? " Windows native journal is experimental." : ""));
    const parent = windows ? process.env.LOCALAPPDATA : os.homedir();
    const spoolId = randomUUID();
    // Allocate a separate directory per new spool, including when two checkouts
    // use the same project. Never adopt a directory just because its name matches.
    const override = process.env.COREZA_SETUP_HISTORY_DIR;
    if (!override && !/^[a-z]{20}$/.test(project)) {
      throw new Error("A valid Supabase project reference is required to allocate a history directory.");
    }
    const candidate = override || (parent && path.join(parent, `CorezaBacktestHistory-${project}-${spoolId}`));
    if (!candidate || !path.isAbsolute(candidate)) throw new Error("Set COREZA_SETUP_HISTORY_DIR to a dedicated absolute local directory.");
    const directory = path.resolve(candidate);
    const prohibited = [path.dirname(backendRoot), os.tmpdir()];
    if (windows) prohibited.push(...[process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial].filter(Boolean));
    if (prohibited.some(root => isWithin(directory, root)) || fs.existsSync(directory)) {
      throw new Error("Choose a new dedicated history directory outside the checkout, temporary files and cloud-sync folders.");
    }
    history.BACKTEST_HISTORY_ARCHIVE_CLEANUP ??= "true";
    history.BACKTEST_HISTORY_RETENTION_DAYS ??= "7";
    const proposed = { ...limits, ...history, [directoryKey]: directory, [idKey]: spoolId };
    assertHistoryOverrides(proposed, runtimeKeys);
    preflight(backendRoot, proposed, "--check-new");
    record = { version: 1, state: "pending", created: true, project, platform, directory, spoolId,
      windowsExperimental: windows, limits: { ...limits, ...historyValues(history, Object.keys(limits)) },
      policy: historyValues(history, ["BACKTEST_HISTORY_ARCHIVE_CLEANUP", "BACKTEST_HISTORY_RETENTION_DAYS"]) };
    try { saveRecord(recordFile, record, true); } catch (error) {
      if (error.code !== "EEXIST") throw error;
      record = readRecord(recordFile);
    }
  }

  if (record) {
    if (record.version !== 1 || !["pending", "complete"].includes(record.state) ||
        record.project !== project || record.platform !== platform ||
        typeof record.directory !== "string" || typeof record.spoolId !== "string" ||
        (Object.hasOwn(history, directoryKey) && history[directoryKey] !== record.directory) ||
        (Object.hasOwn(history, idKey) && history[idKey] !== record.spoolId) ||
        (process.env.COREZA_SETUP_HISTORY_DIR && path.resolve(process.env.COREZA_SETUP_HISTORY_DIR) !== record.directory)) {
      throw new Error("The history provisioning record does not match this project, platform or spool identity.");
    }
    history[directoryKey] = record.directory;
    history[idKey] = record.spoolId;
    if (record.created) {
      for (const key of Object.keys(limits)) history[key] ??= record.limits?.[key];
    }
  }

  // Preserve explicit values and the policy approved for an interrupted new installation.
  // Do not impose a retention period on an existing or adopted spool.
  history.BACKTEST_HISTORY_ARCHIVE_CLEANUP ??= record?.policy?.BACKTEST_HISTORY_ARCHIVE_CLEANUP ?? "true";
  if (record?.policy && !Object.hasOwn(history, "BACKTEST_HISTORY_RETENTION_DAYS")) {
    const retention = record.policy.BACKTEST_HISTORY_RETENTION_DAYS;
    if (record.state === "pending" && retention !== undefined) history.BACKTEST_HISTORY_RETENTION_DAYS = retention;
  }
  assertHistoryOverrides(history, runtimeKeys);
  const pendingCreation = record?.created === true && record.state === "pending";
  preflight(backendRoot, history, pendingCreation ? "--create" : record?.state === "complete" ? "--existing" : undefined);
  if (!record) {
    record = { version: 1, state: "pending", created: false, project, platform,
      directory: history[directoryKey], spoolId: history[idKey] };
    saveRecord(recordFile, record, true);
  }

  return {
    history,
    complete() {
      if (record.state !== "complete") saveRecord(recordFile, { ...record, state: "complete" }, false);
      console.log(`✅ Local ${windows ? "SQLite" : "Linux"} backtest journal verified at ${history[directoryKey]}. Check /health after starting the backend.`);
      console.log(`   Spool ${history.BACKTEST_HISTORY_MAX_SPOOL_BYTES} bytes, run ${history.BACKTEST_HISTORY_MAX_RUN_BYTES} bytes, free-space reserve ${history.BACKTEST_HISTORY_MIN_FREE_BYTES} bytes.`);
    },
  };
}

module.exports = { provisionLiveHistory, provisionHistory, validateConfiguredHistory };
