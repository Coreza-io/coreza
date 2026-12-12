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
const updates = [{ REDIS_MARKET_STREAM_URL: "redis://127.0.0.1:6379/0" }, { REDIS_MARKET_STREAM_URL: "redis://127.0.0.1:6379/0" }];
test("missing Docker keeps the Redis step and lets user choose native with approval", async () => {
  const { setup, prompts, errors } = fixture(["docker", "native", true]);
  let installed = 0;
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) {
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
  assert.equal(result[0].REDIS_MARKET_STREAM_URL, url);
  assert.equal(result[1].REDIS_MARKET_STREAM_URL, url);
});

test("failed new provisioning invokes attempt-scoped rollback before another selection", async () => {
  const { setup, errors } = fixture(["native", true, "manual", true]);
  const record = { dir: "fixture", profile: { kind: "native" } };
  const calls = [];
  await configureRedisStage(setup, {
    readSnapshot,
    async prepare(root, a, b, opts) {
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
      assert.equal(await opts.approveReuse("8.4.7"), true);
      return updates;
    },
    async verify(setup, snapshots, result, method) { verified = method; },
  });
  assert.match(prompts[1].label, /Protected trading remains disabled/);
  assert.equal(verified, "manual");
});
