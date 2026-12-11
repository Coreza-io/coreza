const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { openPrivateTemp, assertPrivateSetupFile } = require("./private-files");
const { projectRef } = require("./supabase-management");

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
        manifest.versions.length !== 2 || new Set(manifest.versions).size !== 2 ||
        !manifest.versions.every(version => typeof version === "string" && /^\d{14}$/.test(version))) return false;
  } else if (state.manifest !== undefined || ["migration-intent", "recovery-required"].includes(state.phase)) {
    return false;
  }
  if (state.phase !== "publishing" && Object.hasOwn(state, "publication")) return false;
  if (state.phase === "publishing") {
    return Array.isArray(state.publication) && state.publication.length === 3 &&
      state.publication.every(entry => isDigest(entry?.before) && isDigest(entry?.after));
  }
  if (state.phase === "complete") return isDigest(state.binding);
  return ["migration-intent", "schema-verified", "recovery-required"].includes(state.phase);
}

function readSetupState(root) {
  const file = path.join(root, stateName);
  if (!fs.existsSync(file)) return {};
  const { readFileSnapshot } = require("./backendEnv");
  const snapshot = readFileSnapshot(file, assertPrivateSetupFile);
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
  publishPrivateEnv(file, previous.snapshot ?? { contents: "" }, rendered, { beforeRead: assertPrivateSetupFile });
  return readSetupState(root);
}

function acquireSetupLock(root) {
  const file = path.join(root, lockName);
  const busy = "Setup or launcher startup is active or was interrupted. Remove .coreza-setup.lock only after confirming both have stopped.";
  if (fs.existsSync(file)) throw new Error(busy);
  const owner = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
  let fd;
  try {
    fd = openPrivateTemp(file);
  } catch (error) {
    if (fs.existsSync(file)) throw new Error(busy);
    throw error;
  }
  try {
    fs.writeFileSync(fd, owner);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return () => {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error(busy);
    assertPrivateSetupFile(file, stat);
    if (fs.readFileSync(file, "utf8") !== owner) throw new Error(busy);
    fs.unlinkSync(file);
  };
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

function validateRuntimeEnvs(root, readValues, version = 2) {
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
      Object.hasOwn(values, key) || Object.hasOwn(frontendOverrides, key) || Object.hasOwn(process.env, key))) {
      throw new Error("Remove backend-only credentials from Vite environment variables before continuing.");
    }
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
      if (["SUPABASE_SECRET_KEY", "SUPABASE_PUBLISHABLE_KEY", "COREZA_ENCRYPTION_KEY"].includes(field)) {
        if (shared.has(field) && shared.get(field) !== values[key]) {
          throw new Error(`Runtime services disagree on ${field}. ${maintenance}`);
        }
        shared.set(field, values[key]);
      }
      binding.push(values[key]);
    }
    if (file === "coreza-backend/.env") {
      binding.push(requiresArchiveContract(values));
      if (version === 2) {
        for (const key of ["BACKTEST_HISTORY_SPOOL_DIR", "BACKTEST_HISTORY_SPOOL_ID"]) {
          binding.push(process.env[key] ?? values[key] ?? null);
        }
      }
    }
    if (needsRedis) {
      const effective = key => (process.env[key] ?? values[key])?.trim();
      if ((!effective("REDIS_QUEUE_URL") || !effective("REDIS_CACHE_URL")) && !effective("REDIS_URL")) {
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
      const override = process.env[prefix + suffix];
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

function runtimeBinding(root, version = 2) {
  const { readRuntimeEnv } = require("./backendEnv");
  const { project, binding } = validateRuntimeEnvs(root, file =>
    readRuntimeEnv(path.join(root, file), file === ".env" ? false : undefined).values, version);
  const configPath = path.join(root, "supabase", "config.toml");
  const config = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const configProject = /^project_id\s*=\s*"([a-z0-9]{20})"\s*(?:#.*)?$/m.exec(config.split(/^\[/m, 1)[0])?.[1];
  const link = path.join(root, "supabase", ".temp", "project-ref");
  if (configProject !== project || (fs.existsSync(link) && projectRef(fs.readFileSync(link, "utf8")) !== project)) {
    throw new Error(`The local Supabase CLI configuration disagrees with runtime settings. ${maintenance}`);
  }
  return { project, contract: contractDigest(root), binding };
}

function validateStartup(root, ownsLock = false) {
  if (!ownsLock && fs.existsSync(path.join(root, lockName))) {
    throw new Error(`Setup is in progress or was interrupted. ${maintenance}`);
  }
  const { state } = readSetupState(root);
  if (state?.phase !== "complete") {
    throw new Error(`Installation has not been verified or publication is incomplete. ${maintenance}`);
  }
  const actual = runtimeBinding(root, state.version);
  if (state.project !== actual.project || state.contract !== actual.contract || state.binding !== actual.binding) {
    throw new Error(`The installed database contract or runtime binding has changed. ${maintenance}`);
  }
}

module.exports = { acquireSetupLock, readSetupState, writeSetupState, contractDigest, runtimeBinding, validateRuntimeEnvs, validateStartup, requiresArchiveContract, readFrontendOverrides };
