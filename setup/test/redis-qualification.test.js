const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { aclEvidence, inspectRedis, redisOptions, requireLocalFsync, verifyAuthenticationRequired, VERSION } =
  require("../../coreza-backend/market-stream-service/redis-market.cjs");
const { loadApproval, verifyArtifact, libraryTreeDigest } = require("../../coreza-backend/scripts/redis-smoke-artifact.cjs");

const hash = bytes => createHash("sha256").update(bytes).digest("hex");

test("distinguishes fsync confirmation, denied ACL evidence and unknown replies", () => {
  requireLocalFsync([1, 0]);
  for (const reply of [[0, 0], [1, 1], ["1", 0], [1], null]) {
    assert.throws(() => requireLocalFsync(reply), { code: "REDIS_LOCAL_FSYNC_UNCONFIRMED" });
  }
  assert.equal(aclEvidence([null, "OK"]), "verified");
  assert.equal(aclEvidence([null, "User has no permissions to access key"]), "denied");
  assert.equal(aclEvidence([new Error("NOPERM"), null]), "unknown");
  assert.equal(aclEvidence(undefined), "unknown");
});

test("read-only startup audit keeps settings and ACL failures distinct", async () => {
  const settings = { appendonly: "yes", appendfsync: "always", "no-appendfsync-on-rewrite": "no",
    "aof-load-truncated": "no", save: "", dir: "/private", "maxmemory-policy": "noeviction", maxmemory: "0" };
  const server = Object.entries({ redis_version: VERSION, redis_mode: "standalone", role: "master",
    run_id: "a".repeat(40), connected_slaves: "0", aof_enabled: "1", aof_last_write_status: "ok",
    aof_last_bgrewrite_status: "ok", aof_rewrite_in_progress: "0", used_memory: "1", loading: "0" })
    .map(([key, value]) => key + ":" + value).join("\r\n");
  const infoClient = (options, invalid) => ({
    options,
    pipeline() {
      const replies = [];
      const pipe = {
        get length() { return replies.length; },
        info() { replies.push([null, server]); return this; },
        call(_command, _info, ...names) { replies.push([null, names.map(name => [name])]); return this; },
        config(_get, key) {
          replies.push([null, key === invalid ? ["unexpected", "no"] : [key, settings[key]]]);
          return this;
        },
        client() { replies.push([null, "id=1 db=" + options.db]); return this; },
        acl(action) { replies.push([null, action === "WHOAMI" ? "disposable" : "OK"]); return this; },
        async exec() { return replies; },
      };
      return pipe;
    },
  });
  const [market] = redisOptions({ REDIS_MARKET_STREAM_URL: "redis://localhost:6381/2" }, "market_stream");
  const [, legacy] = redisOptions({ REDIS_URL: "redis://localhost:6381/0" }, "queue");
  for (const options of [market, { ...legacy, db: 0 }]) {
    const report = await inspectRedis(infoClient(options));
    assert.equal(report.candidate, true);
    assert.equal(report.protectedReady, false);
    assert.equal(report.selectedDb, options.db);
    const invalid = await inspectRedis(infoClient(options, "aof-load-truncated"));
    assert.equal(invalid.candidate, false);
    assert.equal(invalid.loadTruncatedAof, null);
  }
});

test("qualification requires a credential-free NOAUTH from the pinned socket peer", async () => {
  const peer = { address: "127.0.0.1", port: 6381 };
  for (const [response, actualAddress, expected] of [
    ["NOAUTH Authentication required.", peer.address, "verified"],
    ["NOPERM blocked", peer.address, "unknown"],
    [null, peer.address, "denied"],
    ["NOAUTH Authentication required.", "127.0.0.2", "unknown"],
  ]) {
    let disconnected = false;
    class Redis {
      constructor(options) {
        assert.equal(options.host, peer.address);
        assert.equal(options.port, peer.port);
        assert.equal(options.username, null);
        assert.equal(options.password, null);
        assert.equal(options.db, 0);
        assert.equal(options.enableReadyCheck, false);
        this.options = options;
      }
      on() {}
      async connect() {
        this.status = "ready";
        this.connector = { stream: { remoteAddress: actualAddress, remotePort: peer.port } };
      }
      async ping() { if (response) throw new Error(response); }
      disconnect() { disconnected = true; }
    }
    assert.equal(await verifyAuthenticationRequired(Redis, peer), expected);
    assert.equal(disconnected, true);
  }
});

test("exact artifact approval checks digest and preserves multicall invocation", {
  skip: !["linux", "darwin"].includes(process.platform),
}, () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.cwd()), ".redis-artifact-fixture-"));
  try {
    const binary = path.join(root, "redis-server");
    const resolvedBinary = path.join(root, "redis-check-rdb");
    fs.writeFileSync(resolvedBinary, "fixture", { mode: 0o700 });
    fs.symlinkSync("redis-check-rdb", binary);
    const executableSha256 = hash("fixture");
    const { approval: pinned } = loadApproval([binary, executableSha256]);
    assert.equal(pinned.version, VERSION);
    assert.deepEqual(verifyArtifact(pinned).env, {});

    const manifest = { schema: 1, provider: "standalone", version: "8.0.5", binary, resolvedBinary,
      executableSha256, packageRoot: null, libraryTrees: [] };
    const approvalFile = path.join(root, "approval.json");
    const bytes = JSON.stringify(manifest);
    fs.writeFileSync(approvalFile, bytes, { mode: 0o600 });
    const { approval } = loadApproval(["--manifest", approvalFile, hash(bytes)]);
    const artifact = verifyArtifact(approval);
    assert.equal(approval.version, "8.0.5");
    assert.equal(artifact.invocation, binary);
    assert.equal(artifact.resolved, resolvedBinary);
    assert.throws(() => verifyArtifact({ ...approval, executableSha256: "0".repeat(64) }));
    assert.throws(() => loadApproval(["--manifest", approvalFile, "0".repeat(64)]));
    fs.chmodSync(resolvedBinary, 0o722);
    assert.throws(() => verifyArtifact(approval));
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

test("checks intermediate directories traversed by executable and library symlinks", {
  skip: !["linux", "darwin"].includes(process.platform),
}, () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.cwd()), ".redis-link-fixture-"));
  try {
    const aliases = path.join(root, "aliases");
    const libraries = path.join(root, "lib");
    fs.mkdirSync(aliases, { mode: 0o700 });
    fs.mkdirSync(libraries, { mode: 0o700 });
    const executable = path.join(root, "redis-check-rdb");
    const invocation = path.join(root, "redis-server");
    fs.writeFileSync(executable, "fixture", { mode: 0o700 });
    fs.symlinkSync("../redis-check-rdb", path.join(aliases, "server"));
    fs.symlinkSync("aliases/server", invocation);
    fs.writeFileSync(path.join(root, "libfixture.so.1"), "library", { mode: 0o600 });
    fs.symlinkSync("../libfixture.so.1", path.join(aliases, "library"));
    fs.symlinkSync("../aliases/library", path.join(libraries, "libfixture.so"));

    const { approval } = loadApproval([invocation, hash("fixture")]);
    assert.equal(verifyArtifact(approval).invocation, invocation);
    assert.match(libraryTreeDigest(libraries, root), /^[a-f0-9]{64}$/);

    fs.chmodSync(aliases, 0o770);
    assert.throws(() => verifyArtifact(approval), /Unverified Redis smoke artifact/);
    assert.throws(() => libraryTreeDigest(libraries, root), /Unverified Redis smoke artifact/);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

test("private library tree digest covers bytes and rejects escape symlinks", {
  skip: !["linux", "darwin"].includes(process.platform),
}, () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.cwd()), ".redis-library-fixture-"));
  try {
    const directory = path.join(root, "lib");
    fs.mkdirSync(directory, { mode: 0o700 });
    const file = path.join(directory, "libfixture.so.1");
    fs.writeFileSync(file, "first", { mode: 0o600 });
    fs.symlinkSync("libfixture.so.1", path.join(directory, "libfixture.so"));
    const before = libraryTreeDigest(directory, root);
    fs.writeFileSync(file, "second");
    assert.notEqual(libraryTreeDigest(directory, root), before);
    fs.symlinkSync(process.execPath, path.join(directory, "liboutside.so"));
    assert.throws(() => libraryTreeDigest(directory, root));
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

const disposableEnv = process.env.COREZA_DISPOSABLE_REDIS_TEST_ENV;
const expected = process.env.COREZA_DISPOSABLE_REDIS_TEST_IDENTITY;
test("approved disposable package routes reject the wrong identity and consume one challenge", {
  skip: !disposableEnv || !expected,
}, () => {
  assert.ok(path.isAbsolute(disposableEnv));
  assert.match(expected, /^[0-9a-f]{40}:(?:0|[1-9][0-9]*)$/);
  const backend = path.resolve(__dirname, "../../coreza-backend");
  const market = path.join(backend, "market-stream-service");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^REDIS_|^NODE_OPTIONS$/i.test(key)));
  function run(cwd, script, args, rejection, selectedDb) {
    const launch = selectedDb === undefined ? [] : ["-e", `
      const endpoint = new URL(process.env.REDIS_MARKET_STREAM_URL);
      endpoint.pathname = "/" + process.argv[1];
      process.env.REDIS_MARKET_STREAM_URL = endpoint.href;
      process.argv.splice(1, 1);
      require("node:module").runMain();
    `, selectedDb];
    const result = spawnSync(process.execPath, ["--env-file=" + disposableEnv, ...launch, path.join(cwd, script), ...args],
      { cwd, env, encoding: "utf8", timeout: 22000, maxBuffer: 32 * 1024 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, rejection ? 1 : 0);
    if (rejection) {
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.split(/\r?\n/).includes(JSON.stringify({ rejection })), "Expected probe rejection " + rejection);
      return;
    }
    return JSON.parse(result.stdout);
  }
  const publisher = "redis-market.cjs";
  const reader = "market-stream-service/redis-market.cjs";
  for (const audit of [run(market, publisher, ["audit"]), run(backend, reader, ["audit"])]) {
    assert.equal(audit.candidate, true);
    assert.equal(audit.db, audit.selectedDb);
    assert.equal(audit.runId + ":" + audit.selectedDb, expected);
  }
  const wrongPrimary = (expected[0] === "0" ? "1" : "0") + expected.slice(1);
  const [runId, db] = expected.split(":");
  const wrongDb = runId + ":" + (db === "0" ? "1" : "0");
  run(market, publisher, ["produce", wrongPrimary], "route_unverified");
  run(market, publisher, ["produce", wrongDb], "route_unverified");
  const produced = run(market, publisher, ["produce", expected]);
  assert.equal(produced.authentication, "verified");
  run(backend, reader, ["consume", produced.challenge, wrongDb], "invalid_arguments");
  run(backend, reader, ["consume", produced.challenge, expected], "route_unverified", wrongDb.split(":")[1]);
  const consumed = run(backend, reader, ["consume", produced.challenge, expected]);
  assert.equal(consumed.probeTransport, "verified");
  assert.equal(consumed.recovery.authentication, "verified");
  run(backend, reader, ["consume", produced.challenge, expected], "probe_state_unverified");
});
