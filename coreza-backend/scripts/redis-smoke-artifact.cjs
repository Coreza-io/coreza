const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { compatibleVersion, VERSION } = require("../market-stream-service/redis-market.cjs");

const sha256 = /^[a-f0-9]{64}$/;
const faultFlags = ["--simulate-insufficient-fsync", "--disconnect-before-fsync"];
const maxArtifactBytes = 256 * 1024 * 1024;

function artifactFailure() {
  return new Error("Unverified Redis smoke artifact.", { cause: "artifact_identity" });
}

function absolute(file) {
  return typeof file === "string" && path.isAbsolute(file) && path.normalize(file) === file &&
    !/[:\u0000-\u001f]/.test(file);
}

function owned(stat) {
  return stat.uid === 0 || stat.uid === process.getuid();
}

function trustedStat(file, directory) {
  const stat = fs.lstatSync(file);
  if (!owned(stat) || (stat.mode & 0o022) !== 0 ||
      (directory ? !stat.isDirectory() : !stat.isFile())) throw artifactFailure();
  return stat;
}

function trustedDirectory(dir) {
  if (!absolute(dir)) throw artifactFailure();
  // lstat every component, so an intermediate symlink is never followed.
  for (let current = dir; ; current = path.dirname(current)) {
    trustedStat(current, true);
    if (path.dirname(current) === current) break;
  }
}

function readArtifact(file, remaining) {
  const expected = trustedStat(file, false);
  if (expected.size > remaining) throw artifactFailure();
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const actual = fs.fstatSync(descriptor);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino ||
        actual.size !== expected.size || actual.size > remaining) throw artifactFailure();
    const bytes = Buffer.alloc(actual.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (read === 0) throw artifactFailure();
      offset += read;
    }
    const current = fs.fstatSync(descriptor);
    if (current.size !== actual.size || current.ctimeMs !== actual.ctimeMs || current.mtimeMs !== actual.mtimeMs) {
      throw artifactFailure();
    }
    return { bytes, stat: actual };
  } finally {
    fs.closeSync(descriptor);
  }
}

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const within = (root, file) => file.startsWith(root + path.sep);

function libraryTreeDigest(directory, packageRoot) {
  trustedDirectory(packageRoot);
  trustedDirectory(directory);
  if (!within(packageRoot, directory)) throw artifactFailure();
  const entries = [];
  let remaining = maxArtifactBytes;
  function visit(dir, depth) {
    if (depth > 16) throw artifactFailure();
    const names = [];
    const handle = fs.opendirSync(dir);
    try {
      for (let entry; (entry = handle.readSync()) !== null;) {
        if (names.length + entries.length >= 2048) throw artifactFailure();
        names.push(entry.name);
      }
    } finally {
      handle.closeSync();
    }
    names.sort();
    for (const name of names) {
      if (entries.length >= 2048) throw artifactFailure();
      if (name === "libc.so.6" || /^ld-linux.*\.so/.test(name)) throw artifactFailure();
      const file = path.join(dir, name);
      const relative = path.relative(directory, file);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        trustedStat(file, true);
        entries.push([relative, "directory"]);
        visit(file, depth + 1);
        continue;
      }
      let target = file;
      let link = null;
      if (stat.isSymbolicLink()) {
        if (!owned(stat)) throw artifactFailure();
        link = fs.readlinkSync(file);
        target = fs.realpathSync(file);
        if (!within(packageRoot, target)) throw artifactFailure();
        trustedDirectory(path.dirname(target));
      }
      const { bytes } = readArtifact(target, remaining);
      remaining -= bytes.length;
      entries.push([relative, link, digest(bytes)]);
    }
  }
  visit(directory, 0);
  return digest(JSON.stringify(entries));
}

function loadApproval(args) {
  const [first, second, third, fourth, ...extra] = args;
  const manifest = first === "--manifest";
  const hash = manifest ? third : second;
  const fault = manifest ? fourth : third;
  if (!["linux", "darwin"].includes(process.platform) || extra.length || (!manifest && fourth !== undefined) ||
      !absolute(manifest ? second : first) || !sha256.test(hash ?? "") ||
      (fault !== undefined && !faultFlags.includes(fault))) throw artifactFailure();

  if (!manifest) return { approval: { provider: "standalone", version: VERSION, binary: first,
    resolvedBinary: null, executableSha256: hash, packageRoot: null, libraryTrees: [] }, fault, manifestSha256: null };

  trustedDirectory(path.dirname(second));
  const { bytes } = readArtifact(second, 64 * 1024);
  if (digest(bytes) !== hash) throw artifactFailure();
  const approval = JSON.parse(bytes.toString("utf8"));
  if (!approval || Object.keys(approval).sort().join(",") !==
      "binary,executableSha256,libraryTrees,packageRoot,provider,resolvedBinary,schema,version" ||
      approval.schema !== 1 || typeof approval.version !== "string" || !compatibleVersion(approval.version) ||
      !absolute(approval.binary) || !absolute(approval.resolvedBinary) ||
      typeof approval.executableSha256 !== "string" || !sha256.test(approval.executableSha256) ||
      !Array.isArray(approval.libraryTrees) || approval.libraryTrees.length > 8) throw artifactFailure();

  if (approval.provider === "standalone") {
    if (approval.packageRoot !== null || approval.libraryTrees.length !== 0) throw artifactFailure();
  } else if (approval.provider === "wsl2-extracted") {
    if (process.platform !== "linux" || !/microsoft.*wsl2/i.test(os.release()) || !absolute(approval.packageRoot) ||
        path.basename(approval.packageRoot) !== "pkg" ||
        !within(approval.packageRoot, approval.binary) || !within(approval.packageRoot, approval.resolvedBinary) ||
        approval.libraryTrees.some(tree => !tree || Object.keys(tree).sort().join(",") !== "directory,sha256" ||
          !absolute(tree.directory) || !within(approval.packageRoot, tree.directory) ||
          typeof tree.sha256 !== "string" || !sha256.test(tree.sha256)) ||
        new Set(approval.libraryTrees.map(tree => tree.directory)).size !== approval.libraryTrees.length) throw artifactFailure();
  } else throw artifactFailure();
  return { approval, fault, manifestSha256: hash };
}

function verifyArtifact(approval) {
  const { binary, resolvedBinary, executableSha256, packageRoot, libraryTrees } = approval;
  if (path.basename(binary) !== "redis-server") throw artifactFailure();
  trustedDirectory(path.dirname(binary));
  if (!owned(fs.lstatSync(binary))) throw artifactFailure();
  const resolved = fs.realpathSync(binary);
  if (resolvedBinary !== null && resolved !== resolvedBinary) throw artifactFailure();
  trustedDirectory(path.dirname(resolved));
  fs.accessSync(resolved, fs.constants.X_OK);
  const { bytes, stat } = readArtifact(resolved, maxArtifactBytes);
  if (digest(bytes) !== executableSha256) throw artifactFailure();

  for (const { directory, sha256: expected } of libraryTrees) {
    if (libraryTreeDigest(directory, packageRoot) !== expected) throw artifactFailure();
  }
  const env = libraryTrees.length ? { LD_LIBRARY_PATH: libraryTrees.map(tree => tree.directory).join(":") } : {};
  return { invocation: binary, resolved, device: stat.dev, inode: stat.ino, env };
}

module.exports = { loadApproval, verifyArtifact, libraryTreeDigest };
