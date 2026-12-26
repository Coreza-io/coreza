const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { openPrivateTemp, assertPrivateSetupFile } = require("./private-files");
const { projectRef } = require("./supabase-management");
const { versions: bootstrapVersions } = require("./bootstrap-manifest");

const stateName = ".coreza-setup-state.json";
const lockName = ".coreza-setup.lock";
const maintenance = "Run node setup/setup.js (or setup.exe --setup-only) to verify and finish setup.";
const hash = value => createHash("sha256").update(value).digest("hex");
const isDigest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function contractDigest(root) {
  return hash(fs.readFileSync(path.join(root, "setup", "database-contract.sql"), "utf8").replace(/\r\n/g, "\n"));
}

function validState(state) {
  if (!state || typeof state.project !== "string" || !/^[a-z0-9]{20}$/.test(state.project)) return false;
  if (state.version === 1) {
    return state.phase === "publishing" || (state.phase === "complete" && isDigest(state.contract) && isDigest(state.binding));
  }
  if (state.version !== 2 || !isDigest(state.contract) ||
      !["fresh-bootstrap", "existing-project"].includes(state.lineage)) return false;
  if (state.lineage === "fresh-bootstrap") {
    const manifest = state.manifest;
    if (!manifest || !isDigest(manifest.digest) || !Array.isArray(manifest.versions) ||
        ![2, 3, 4, 7, 8, bootstrapVersions.length].includes(manifest.versions.length) ||
        !manifest.versions.every((version, i) => version === bootstrapVersions[i])) return false;
  } else if (state.manifest !== undefined || ["migration-intent", "recovery-required"].includes(state.phase)) {
    return false;
  }
  if (state.phase === "complete") return isDigest(state.binding);
  return ["migration-intent", "schema-verified", "publishing", "recovery-required"].includes(state.phase);
}

// Installation metadata relies on the checkout's normal OS permissions.
// Keep link/identity checks, but reserve owner-only ACLs for private files.
function assertSetupStateFile(_file, stat) {
  if (!stat.isFile() || stat.nlink !== 1n) {
    throw new Error("The setup state must be a regular file with no other hard links.");
  }
}

function readSetupState(root) {
  const file = path.join(root, stateName);
  const { readFileSnapshot } = require("./private-files");
  const snapshot = readFileSnapshot(file, assertSetupStateFile);
  if (!snapshot.stat) return {};
  let state;
  try {
    state = JSON.parse(snapshot.contents);
  } catch {
    throw new Error("The local setup state could not be read. Review it before retrying setup.");
  }
  if (!validState(state)) {
    throw new Error("The local setup state is invalid or unsupported. Review it before retrying setup.");
  }
  return { state, snapshot };
}

function writeSetupState(root, previous, state) {
  const { publishPrivateEnv } = require("./backendEnv");
  const file = path.join(root, stateName);
  const next = { ...state, version: 2 };
  if (!validState(next)) throw new Error("Refusing to write invalid local setup state.");
  const rendered = JSON.stringify(next) + "\n";
  publishPrivateEnv(file, previous.snapshot ?? { contents: "" }, rendered, { beforeRead: assertSetupStateFile });
  return readSetupState(root);
}

// A dead PID is not enough: npm, CLI or other child work can survive
// the installer. Only recover a lock explicitly recorded as quiescent.
function acquireSetupLock(root) {
  const file = path.join(root, lockName);
  const recovery = file + ".recovery";
  const busy = "Setup is already running or was interrupted with unconfirmed work. Remove .coreza-setup.lock only after confirming setup and its child processes have stopped.";
  const { readFileSnapshot, syncParentDirectory } = require("./private-files");
  const snapshot = target => readFileSnapshot(target, (name, stat) => {
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error(busy);
    assertPrivateSetupFile(name, stat);
  }, 4096);
  const exists = target => {
    try { fs.lstatSync(target); return true; }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  };
  const dead = pid => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return error.code === "ESRCH"; }
  };
  if (exists(recovery)) throw new Error("Setup lock recovery is already running or interrupted. Confirm all setup processes have stopped before removing .coreza-setup.lock.recovery.");
  if (exists(file)) {
    // Serialize stale-lock recovery. Never unlink an active or ambiguous lock,
    // even if it is old. Legacy locks have no reliable child-work state.
    let guard;
    try { guard = openPrivateTemp(recovery); }
    catch { throw new Error(busy); }
    try {
      const old = snapshot(file);
      let owner;
      try { owner = JSON.parse(old.contents); } catch { throw new Error(busy); }
      if (owner?.version !== 2 || owner.phase !== "quiescent" ||
          !Number.isInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff ||
          !/^[a-f0-9-]{36}$/.test(owner.nonce ?? "") || !dead(owner.pid)) throw new Error(busy);
      const current = snapshot(file);
      if (!current.stat || current.contents !== old.contents || current.stat.ino !== old.stat.ino ||
          current.stat.dev !== old.stat.dev || !dead(owner.pid)) throw new Error(busy);
      fs.unlinkSync(file);
      syncParentDirectory(file);
      console.log("Recovered a stale, quiescent setup lock.");
    } finally {
      fs.closeSync(guard);
      fs.unlinkSync(recovery);
    }
  }
  const identity = { version: 2, pid: process.pid, nonce: randomUUID() };
  let owner = JSON.stringify({ ...identity, phase: "quiescent" });
  let fd;
  try { fd = openPrivateTemp(file); }
  catch (error) { if (exists(file)) throw new Error(busy); throw error; }
  try { fs.writeFileSync(fd, owner); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  const check = () => {
    const current = snapshot(file);
    if (!current.stat || current.contents !== owner) throw new Error(busy);
    return current;
  };
  const release = () => {
    check();
    fs.unlinkSync(file);
    syncParentDirectory(file);
  };
  release.markPhase = phase => {
    if (!["quiescent", "work"].includes(phase)) throw new Error("Invalid setup lock phase.");
    const previous = check();
    const next = JSON.stringify({ ...identity, phase });
    const { publishPrivateEnv } = require("./backendEnv");
    publishPrivateEnv(file, previous, next, { beforeRead: assertPrivateSetupFile });
    owner = next;
  };
  return release;
}

function requiresArchiveContract(values, env = process.env) {
  const setting = key => env[key] ?? values[key];
  return Boolean(setting("BACKTEST_HISTORY_SPOOL_DIR") || setting("BACKTEST_HISTORY_SPOOL_ID") ||
    setting("BACKTEST_HISTORY_ARCHIVE_CLEANUP") === "true");
}

function readFrontendOverrides(root) {
  const { readRuntimeEnv } = require("./backendEnv");
  return Object.assign({}, ...[".env.local", ".env.development", ".env.development.local"].map(file =>
    readRuntimeEnv(path.join(root, file), false).values));
}

function validateRuntimeEnvs(root, readValues, version = 2, env = process.env) {
  const services = [
    [".env", "VITE_", ["SUPABASE_URL", "SUPABASE_PROJECT_ID", "SUPABASE_PUBLISHABLE_KEY"], false],
    ["coreza-backend/.env", "", ["SUPABASE_URL", "SUPABASE_PROJECT_ID", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "COREZA_ENCRYPTION_KEY"], true],
    ["coreza-backend/market-stream-service/.env", "", ["SUPABASE_URL", "SUPABASE_SECRET_KEY", "COREZA_ENCRYPTION_KEY"], true],
  ];
  const binding = [];
  const frontendOverrides = readFrontendOverrides(root);
  let project;
  const shared = new Map();
  for (const [file, prefix, fields, needsRedis] of services) {
    const values = readValues(file);
    if (prefix && ["VITE_SUPABASE_SECRET_KEY", "VITE_COREZA_ENCRYPTION_KEY"].some(key =>
      Object.hasOwn(values, key) || Object.hasOwn(frontendOverrides, key) || Object.hasOwn(env, key))) {
      throw new Error("Remove backend-only credentials from Vite environment variables before continuing.");
    }
    for (const field of fields) {
      const key = prefix + field;
      if (!values[key]?.trim()) throw new Error(`Missing ${key} in ${file}. ${maintenance}`);
      if (prefix && Object.hasOwn(frontendOverrides, key) && frontendOverrides[key] !== values[key]) {
        throw new Error(`A Vite environment file overrides ${key} from .env. ${maintenance}`);
      }
      if (field !== "SUPABASE_URL" && field !== "SUPABASE_PROJECT_ID" &&
          env[key] !== undefined && env[key] !== values[key]) {
        throw new Error(`The process environment conflicts with ${key} in ${file}.`);
      }
      if (["SUPABASE_SECRET_KEY", "SUPABASE_PUBLISHABLE_KEY", "COREZA_ENCRYPTION_KEY"].includes(field)) {
        if (shared.has(field) && shared.get(field) !== values[key]) {
          throw new Error(`Runtime services disagree on ${field}. ${maintenance}`);
        }
        shared.set(field, values[key]);
      }
      binding.push(values[key]);
    }
    if (file === "coreza-backend/.env") {
      binding.push(requiresArchiveContract(values, env));
      if (version === 2) {
        for (const key of ["BACKTEST_HISTORY_SPOOL_DIR", "BACKTEST_HISTORY_SPOOL_ID"]) {
          binding.push(env[key] ?? values[key] ?? null);
        }
      }
    }
    if (needsRedis) {
      const effective = key => (env[key] ?? values[key])?.trim();
      if (!effective("REDIS_SENTINEL_HOSTS") && (!effective("REDIS_QUEUE_URL") || !effective("REDIS_CACHE_URL")) && !effective("REDIS_URL")) {
        throw new Error(`Redis queue or cache connection settings are missing in ${file}. ${maintenance}`);
      }
    }
    const url = values[prefix + "SUPABASE_URL"];
    const urlRef = hostedRuntimeRef(url);
    const savedRef = values[prefix + "SUPABASE_PROJECT_ID"];
    if ((savedRef && projectRef(savedRef) !== urlRef) || (project && project !== urlRef)) {
      throw new Error(`Runtime Supabase projects disagree. ${maintenance}`);
    }
    project = urlRef;
    for (const suffix of ["SUPABASE_URL", "SUPABASE_PROJECT_ID"]) {
      const override = env[prefix + suffix];
      const ref = suffix === "SUPABASE_URL" ? hostedRuntimeRef : projectRef;
      if (override !== undefined && ref(override) !== project) {
        throw new Error("A process environment setting points to a different Supabase project.");
      }
    }
  }
  return { project, binding: hash(JSON.stringify(binding)) };
}

function hostedRuntimeRef(url) {
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co\/?$/.test(url)) {
    throw new Error("Runtime Supabase URLs must use the hosted HTTPS project endpoint.");
  }
  return projectRef(url);
}

function runtimeBinding(root, version = 2, env = process.env) {
  const { readRuntimeEnv } = require("./backendEnv");
  const { project, binding } = validateRuntimeEnvs(root, file =>
    readRuntimeEnv(path.join(root, file), file === ".env" ? false : undefined).values, version, env);
  const configPath = path.join(root, "supabase", "config.toml");
  const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const configProject = /^project_id\s*=\s*"([a-z0-9]{20})"\s*(?:#.*)?$/m.exec(config.split(/^\[/m, 1)[0])?.[1];
  const link = path.join(root, "supabase", ".temp", "project-ref");
  if (configProject !== project || (fs.existsSync(link) && projectRef(fs.readFileSync(link, "utf8")) !== project)) {
    throw new Error(`The local Supabase CLI configuration disagrees with runtime settings. ${maintenance}`);
  }
  return { project, contract: contractDigest(root), binding };
}

function validateStartup(root, env = process.env) {
  if (fs.existsSync(path.join(root, lockName))) {
    throw new Error(`Setup is in progress or was interrupted. ${maintenance}`);
  }
  const { state } = readSetupState(root);
  if (state?.phase !== "complete") {
    throw new Error(`Installation has not been verified or publication is incomplete. ${maintenance}`);
  }
  const actual = runtimeBinding(root, state.version, env);
  if (state.project !== actual.project || state.contract !== actual.contract || state.binding !== actual.binding) {
    throw new Error(`The installed database contract or runtime binding has changed. ${maintenance}`);
  }
}

module.exports = { acquireSetupLock, readSetupState, writeSetupState, contractDigest, runtimeBinding, validateRuntimeEnvs, validateStartup, requiresArchiveContract, readFrontendOverrides };
