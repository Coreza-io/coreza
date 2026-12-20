const { test } = require("node:test");
const assert = require("node:assert/strict");
const { configureRedisStage, approvalText, methods } = require("../redis-stage");
const { parseDistros } = require("../redis-providers");
const { prepareRedis } = require("../redis-install");

function fixture(answers) {
  const prompts = [], errors = [], log = [];
  const setup = {
    projectRoot: process.cwd(), options: {},
    ui: {
      signal: new AbortController().signal,
      redisChoice(error) { errors.push(error); },
      redisProgress(message) { log.push(message); },
      async ask(label, options) {
        prompts.push({ label, ...options });
        assert.ok(answers.length, "unexpected prompt");
        return answers.shift();
      },
    },
  };
  return { setup, prompts, errors, log };
}
const readSnapshot = () => ({ values: {} });
const updates = [{ REDIS_QUEUE_URL: "redis://127.0.0.1:6379/0" }, { REDIS_QUEUE_URL: "redis://127.0.0.1:6379/0" }];
test("missing Docker keeps the Redis step and lets user choose native with approval", async () => {
  const { setup, prompts, errors } = fixture(["docker", "native", true]);
  let installed = 0;
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) {
      if (opts.method === "auto") return null;
      if (opts.method === "docker") throw new Error("Docker is not installed. Choose another Redis method.");
      assert.equal(opts.method, "native");
      assert.equal(await opts.approveInstall("native"), true);
      installed++;
      return updates;
    },
    async verify() {},
  });
  assert.deepEqual(prompts[0].options.map(x => x.value), ["docker", "wsl", "native", "manual"]);
  assert.match(errors[1], /Docker is not installed/);
  assert.equal(prompts[2].kind, "redis-confirm");
  assert.equal(installed, 1);
  assert.deepEqual(setup.redisUpdates, updates);
});
test("declining installation returns to dropdown; Manual never calls installer", async () => {
  const { setup, errors } = fixture(["native", false, "manual", true]);
  let installs = 0, verified;
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) {
      if (opts.method === "auto") return null;
      if (opts.method === "manual") return prepareRedis(root, a, b, opts);
      if (!await opts.approveInstall("native")) throw new Error("Redis installation was not approved.");
      installs++;
      return updates;
    },
    async verify(setup, snapshots, result, method) { verified = method; },
  });
  assert.equal(installs, 0);
  assert.equal(verified, "manual");
  assert.match(errors[1], /not approved/);
});
test("WSL2 choices exclude version 1 and internal Docker distributions", () => {
  assert.deepEqual(parseDistros("  NAME                STATE           VERSION\r\n* Ubuntu-24.04        Stopped         2\r\n  Debian              Running         1\r\n  docker-desktop      Stopped         2\r\n"), ["Ubuntu-24.04"]);
  assert.match(approvalText("wsl", { distro: "Ubuntu" }), /Ubuntu/);
  assert.match(approvalText("docker"), /Docker itself will not be installed/);
  assert.equal(methods.length, 4);
});
test("Manual preserves configured endpoint and performs no install approval", async () => {
  const url = "rediss://redis.example:6379/0";
  const env = { REDIS_URL: url, REDIS_QUEUE_URL: url, REDIS_CACHE_URL: url };
  const result = await prepareRedis(process.cwd(), env, env, { method: "manual",
    approveInstall: () => assert.fail("Manual must never ask to install") });
  assert.equal(result[0].REDIS_QUEUE_URL, url);
  assert.equal(result[1].REDIS_QUEUE_URL, url);
});

test("failed new provisioning invokes attempt-scoped rollback before another selection", async () => {
  const { setup, errors } = fixture(["native", true, "manual", true]);
  const record = { dir: "fixture", profile: { kind: "native" } };
  const calls = [];
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) {
      if (opts.method === "auto") return null;
      if (opts.method === "native") {
        assert.equal(await opts.approveInstall("native"), true);
        opts.onCreated(record);
      }
      return updates;
    },
    async verify(setup, snapshots, result, method) {
      calls.push(method);
      if (method === "native") throw new Error("Native startup failed.");
    },
    async rollback(root, attempt) {
      assert.equal(attempt.created, record);
      calls.push("rollback");
    },
  });
  assert.deepEqual(calls, ["native", "rollback", "manual"]);
  assert.match(errors[1], /Native startup failed/);
});
test("uncertain cleanup is reported without concealing the original failure", async () => {
  const { setup, errors } = fixture(["native", true, "manual", true]);
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) {
      if (opts.method === "auto") return null;
      if (opts.method === "native") {
        assert.equal(await opts.approveInstall("native"), true);
        throw new Error("Installation failed.");
      }
      return updates;
    },
    async verify() {},
    async rollback() { throw new Error("Uncertain owner"); },
  });
  assert.match(errors[1], /Installation failed.*retained/);
});
test("explicit compatibility-only reuse verifies without managed startup", async () => {
  const { setup, prompts } = fixture(["native", true]);
  let verified;
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) {
      if (opts.method === "auto") return null;
      assert.equal(await opts.approveReuse("8.4.7"), true);
      return updates;
    },
    async verify(setup, snapshots, result, method) { verified = method; },
  });
  assert.match(prompts[1].label, /Reuse it without changing its configuration/);
  assert.equal(verified, "manual");
});

test("detection-first setup reuses Redis without a method or installation prompt", async () => {
  const { setup, prompts, errors, log } = fixture([]);
  let verified;
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) {
      assert.equal(opts.method, "auto");
      assert.equal(opts.approveInstall, undefined);
      return updates;
    },
    async verify(setup, snapshots, result, method) {
      assert.deepEqual(result, updates);
      verified = method;
    },
  });
  assert.equal(verified, "auto");
  assert.deepEqual(prompts, []);
  assert.deepEqual(errors, []);
  assert.deepEqual(setup.redisUpdates, updates);
  assert.ok(log.some(message => /no provisioning required/.test(message)));
});

test("failed auto verification never publishes configuration or rolls back an existing server", async () => {
  const { setup, errors } = fixture(["manual", true]);
  const calls = [];
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) { return updates; },
    async verify(setup, snapshots, result, method) {
      calls.push(method);
      if (method === "auto") {
        assert.equal(setup.redisUpdates, undefined);
        throw new Error("Existing Redis identity could not be verified.");
      }
    },
    async rollback() { assert.fail("existing Redis must not be rolled back"); },
  });
  assert.deepEqual(calls, ["auto", "manual"]);
  assert.match(errors[0], /identity could not be verified/);
});

test("compatible running Redis is reused for every provisioning preference without provider detection", async () => {
  const env = { REDIS_URL: "redis://127.0.0.1:6395/0" };
  const deps = {
    directoryForPort: () => require("node:path").join(require("node:os").tmpdir(), "absent-" + require("node:crypto").randomUUID()),
    portIsFree: async () => false,
    auditEndpoint: async (root, url) => {
      assert.equal(url, env.REDIS_URL);
      return { candidate: true, compatibleVersion: true, version: "8.4.7" };
    },
  };
  for (const method of ["auto", "native", "docker", "wsl"]) {
    const result = await prepareRedis(process.cwd(), env, env, {
      method, approveInstall: () => assert.fail("must not provision"),
    }, deps);
    assert.equal(result[0].REDIS_QUEUE_URL, env.REDIS_URL);
    assert.deepEqual(result[0], result[1]);
  }
});

test("auto detection does not provision or accept incompatible or unqualified listeners", async () => {
  const env = { REDIS_URL: "redis://127.0.0.1:6395/0" };
  const deps = {
    directoryForPort: () => require("node:path").join(require("node:os").tmpdir(), "absent-" + require("node:crypto").randomUUID()),
    portIsFree: async () => false,
    auditEndpoint: async () => null,
  };
  for (const [report, error] of [
    [null, /port is occupied/],
    [{ version: "7.4.11" }, /below 7.4.12/],
    [{ compatibleVersion: true, version: "8.4.7", capabilities: { streams: true } }, /durability or ACL/],
  ]) {
    deps.auditEndpoint = async () => report;
    await assert.rejects(prepareRedis(process.cwd(), env, env, { method: "auto" }, deps), error);
  }
  deps.auditEndpoint = async () => ({ version: "7.4.11" });
  await assert.rejects(prepareRedis(process.cwd(), env, env, { method: "docker" }, deps), /below 7.4.12/);
  deps.auditEndpoint = async () => null;
  await assert.rejects(prepareRedis(process.cwd(), env, env, { method: "wsl" }, deps), /port is occupied/);
  deps.portIsFree = async () => true;
  deps.auditEndpoint = async () => assert.fail("nothing listening");
  assert.equal(await prepareRedis(process.cwd(), env, env, { method: "auto" }, deps), null);
});

test("a listener disappearing during audit never authorizes provisioning", async () => {
  const env = { REDIS_URL: "redis://127.0.0.1:6395/0" };
  let probes = 0;
  await assert.rejects(prepareRedis(process.cwd(), env, env, {
    method: "native",
    approveFresh: () => assert.fail("must not offer fresh authority during an ambiguous audit"),
    approveInstall: () => assert.fail("must not provision"),
  }, {
    directoryForPort: () => require("node:path").join(require("node:os").tmpdir(), "absent-" + require("node:crypto").randomUUID()),
    portIsFree: async () => ++probes > 1,
    auditEndpoint: async () => null,
  }), /port is occupied/);
});

test("auto compatibility-only detection shows the reason before the method prompt", async () => {
  const { setup, prompts, errors } = fixture(["native", true]);
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) {
      if (opts.method === "auto") throw new Error("Existing Redis durability or ACL checks did not pass.");
      assert.equal(await opts.approveReuse("8.4.7"), true);
      return updates;
    },
    async verify(setup, snapshots, result, method) { assert.equal(method, "manual"); },
  });
  assert.match(errors[0], /durability or ACL/);
  assert.match(prompts[1].label, /Reuse it without changing its configuration/);
});

test("a port reserved by another checkout requires a separate free port and approval", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createPrivateDirectory } = require("../private-files");
  const { writePrivate } = require("../redis-install");
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "coreza-redis-ports-")));
  const directoryForPort = port => path.join(base, String(port));
  const foreign = directoryForPort(6379);
  try {
    createPrivateDirectory(foreign);
    const profile = JSON.stringify({ project: path.join(base, "other-checkout"), port: 6379, version: "8.4.7" });
    writePrivate(path.join(foreign, "profile.json"), profile);
    writePrivate(path.join(foreign, "connection.url"), "redis://127.0.0.1:6379/0");
    const deps = { directoryForPort, auditEndpoint: async () => null, portIsFree: async port => port === 6380 };
    await assert.rejects(prepareRedis(base, {}, {}, { method: "auto" }, deps), /reserved by another Coreza checkout/);
    for (const [value, expected] of [["6379", /different Redis port/], ["6381", /in use/], ["6380", /not approved/]]) {
      let approvals = 0;
      await assert.rejects(prepareRedis(base, {}, {}, {
        method: "native",
        choosePort: async port => { assert.equal(port, 6379); return value; },
        approveInstall: async () => { approvals++; return false; },
      }, deps), expected);
      assert.equal(approvals, value === "6380" ? 1 : 0);
    }
    assert.equal(fs.readFileSync(path.join(foreign, "profile.json"), "utf8"), profile);
    assert.equal(fs.existsSync(directoryForPort(6380)), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
