const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { projectRef } = require("./supabase-management");

const stateName = ".coreza-setup-state.json";
const lockName = ".coreza-setup.lock";
const maintenance = "Run node setup/setup.js (or setup.exe --setup-only) to verify and finish setup.";
const hash = value => createHash("sha256").update(value).digest("hex");

function readSetupState(root) {
  const file = path.join(root, stateName);
  if (!fs.existsSync(file)) return {};
  const { readFileSnapshot } = require("./backendEnv");
  const snapshot = readFileSnapshot(file);
  let state;
  try {
    state = JSON.parse(snapshot.contents);
  } catch {
    throw new Error("The local setup state could not be read. Review it before retrying setup.");
  }
  const bound = state?.phase === "complete" && [state.contract, state.binding].every(value =>
    typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
  if (state?.version !== 1 || typeof state.project !== "string" || !/^[a-z0-9]{20}$/.test(state.project) ||
      !(bound || state.phase === "publishing")) {
    throw new Error("The local setup state is invalid or unsupported. Review it before retrying setup.");
  }
  return { state, snapshot };
}

function writeSetupState(root, previous, state) {
  const { publishPrivateEnv } = require("./backendEnv");
  const file = path.join(root, stateName);
  const rendered = JSON.stringify({ version: 1, ...state }) + "\n";
  publishPrivateEnv(file, previous.snapshot ?? { contents: "" }, rendered);
  return readSetupState(root);
}

function acquireSetupLock(root) {
  const { openPrivateTemp } = require("./backendEnv");
  const file = path.join(root, lockName);
  if (fs.existsSync(file)) {
    throw new Error("Setup is already running or was interrupted. Remove .coreza-setup.lock only after confirming setup is no longer running.");
  }
  const fd = openPrivateTemp(file);
  fs.closeSync(fd);
  return () => fs.unlinkSync(file);
}

function requiresArchiveContract(values) {
  const setting = key => process.env[key] ?? values[key];
  return Boolean(setting("BACKTEST_HISTORY_SPOOL_DIR") || setting("BACKTEST_HISTORY_SPOOL_ID") ||
    setting("BACKTEST_HISTORY_ARCHIVE_CLEANUP") === "true");
}

function readFrontendOverrides(root) {
  const { readRuntimeEnv } = require("./backendEnv");
  return Object.assign({}, ...[".env.local", ".env.development", ".env.development.local"].map(file =>
    readRuntimeEnv(path.join(root, file), false).values));
}

function runtimeBinding(root) {
  const { readRuntimeEnv } = require("./backendEnv");
  const services = [
    [".env", false, "VITE_", ["SUPABASE_URL", "SUPABASE_PROJECT_ID", "SUPABASE_PUBLISHABLE_KEY"], false],
    ["coreza-backend/.env", undefined, "", ["SUPABASE_URL", "SUPABASE_PROJECT_ID", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "COREZA_ENCRYPTION_KEY"], true],
    ["coreza-backend/market-stream-service/.env", undefined, "", ["SUPABASE_URL", "SUPABASE_SECRET_KEY", "COREZA_ENCRYPTION_KEY"], true],
  ];
  const binding = [];
  const frontendOverrides = readFrontendOverrides(root);
  let project;
  for (const [file, caseInsensitive, prefix, fields, needsRedis] of services) {
    const { values } = readRuntimeEnv(path.join(root, file), caseInsensitive);
    for (const field of fields) {
      const key = prefix + field;
      if (!values[key]?.trim()) throw new Error(`Missing ${key} in ${file}. ${maintenance}`);
      if (prefix && Object.hasOwn(frontendOverrides, key) && frontendOverrides[key] !== values[key]) {
        throw new Error(`A Vite environment file overrides ${key} from .env. ${maintenance}`);
      }
      if (field !== "SUPABASE_URL" && field !== "SUPABASE_PROJECT_ID" &&
          process.env[key] !== undefined && process.env[key] !== values[key]) {
        throw new Error(`The process environment conflicts with ${key} in ${file}.`);
      }
      binding.push(values[key]);
    }
    if (file === "coreza-backend/.env") binding.push(requiresArchiveContract(values));
    if (needsRedis && (!values.REDIS_QUEUE_URL?.trim() || !values.REDIS_CACHE_URL?.trim()) && !values.REDIS_URL?.trim()) {
      throw new Error(`Redis connection settings are missing in ${file}. ${maintenance}`);
    }
    const urlRef = projectRef(values[prefix + "SUPABASE_URL"]);
    const savedRef = values[prefix + "SUPABASE_PROJECT_ID"];
    if ((savedRef && projectRef(savedRef) !== urlRef) || (project && project !== urlRef)) {
      throw new Error(`Runtime Supabase projects disagree. ${maintenance}`);
    }
    project = urlRef;
    for (const suffix of ["SUPABASE_URL", "SUPABASE_PROJECT_ID"]) {
      const override = process.env[prefix + suffix];
      if (override !== undefined && projectRef(override) !== project) {
        throw new Error("A process environment setting points to a different Supabase project.");
      }
    }
  }
  const configPath = path.join(root, "supabase", "config.toml");
  const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const configProject = /^project_id\s*=\s*"([a-z0-9]{20})"\s*(?:#.*)?$/m.exec(config.split(/^\[/m, 1)[0])?.[1];
  const link = path.join(root, "supabase", ".temp", "project-ref");
  if (configProject !== project || (fs.existsSync(link) && projectRef(fs.readFileSync(link, "utf8")) !== project)) {
    throw new Error(`The local Supabase CLI configuration disagrees with runtime settings. ${maintenance}`);
  }
  const contract = hash(fs.readFileSync(path.join(root, "setup", "database-contract.sql"), "utf8").replace(/\r\n/g, "\n"));
  return { project, contract, binding: hash(JSON.stringify(binding)) };
}

function validateStartup(root) {
  if (fs.existsSync(path.join(root, lockName))) {
    throw new Error(`Setup is in progress or was interrupted. ${maintenance}`);
  }
  const { state } = readSetupState(root);
  if (state?.phase !== "complete") {
    throw new Error(`Installation has not been verified or publication is incomplete. ${maintenance}`);
  }
  const actual = runtimeBinding(root);
  if (state.project !== actual.project || state.contract !== actual.contract || state.binding !== actual.binding) {
    throw new Error(`The installed database contract or runtime binding has changed. ${maintenance}`);
  }
}

module.exports = { acquireSetupLock, readSetupState, writeSetupState, runtimeBinding, validateStartup, requiresArchiveContract, readFrontendOverrides };
