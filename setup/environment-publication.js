const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { syncParentDirectory } = require("./private-files");
const { readRuntimeEnv, readFileSnapshot, assertPrivateSetupFile, publishPrivateEnv, assertEnvUnchanged, parseEnv } = require("./backendEnv");

const runtimeFiles = ["coreza-backend/.env", ".env", "coreza-backend/market-stream-service/.env"];
const stagePath = file => file + ".coreza-setup-stage";
const identity = ({ stat, contents }) => createHash("sha256").update(JSON.stringify([Boolean(stat), contents])).digest("hex");
const recoveryError = () => new Error("Runtime files or private staging no longer match the publication record. Stop the services and follow the interrupted publication instructions in docs/SETUP.md.");

function stageEnvironment(root, files) {
  return files.map(([file, snapshot, contents], index) => {
    if (file !== path.join(root, runtimeFiles[index])) throw recoveryError();
    assertEnvUnchanged(file, snapshot);
    const before = identity(snapshot);
    const after = identity({ stat: true, contents });
    const stage = stagePath(file);
    if (fs.lstatSync(stage, { throwIfNoEntry: false })) throw recoveryError();
    if (before !== after) publishPrivateEnv(stage, { contents: "" }, contents);
    return { before, after };
  });
}

function readPublication(root, entries) {
  const files = runtimeFiles.map((relative, index) => {
    const file = path.join(root, relative);
    const { before, after } = entries[index];
    const current = readRuntimeEnv(file, relative === ".env" ? false : undefined);
    const currentIdentity = identity(current);
    const stage = stagePath(file);
    const staged = readFileSnapshot(stage, assertPrivateSetupFile);
    if (currentIdentity === after) {
      if (staged.stat) throw recoveryError();
      return { file, current, desired: current };
    }
    if (currentIdentity !== before || !staged.stat || identity(staged) !== after) throw recoveryError();
    return { file, current, stage, staged, desired: { ...staged, values: parseEnv(staged.contents, relative !== ".env" && process.platform === "win32") } };
  });
  return {
    desired: Object.fromEntries(runtimeFiles.map((name, i) => [name, files[i].desired])),
    publish() {
      for (const { file, current, stage, staged } of files) {
        assertEnvUnchanged(file, current);
        if (stage) assertEnvUnchanged(stage, staged, assertPrivateSetupFile);
      }
      for (const { file, current, stage, staged } of files) {
        if (!stage) continue;
        assertEnvUnchanged(file, current);
        assertEnvUnchanged(stage, staged, assertPrivateSetupFile);
        fs.renameSync(stage, file);
        syncParentDirectory(file);
      }
    },
  };
}

module.exports = { stageEnvironment, readPublication };
