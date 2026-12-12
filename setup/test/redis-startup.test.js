const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const dns = require("node:dns").promises;
const { EventEmitter } = require("node:events");
const { checkEndpoint, destination, compatibleVersion, streamIdentity, redisOptions, connectorOptions } =
  require("../../coreza-backend/market-stream-service/redis-market.cjs");
const { checkAndStartRedis, startRedisInstances, verifyDockerContainer, dockerArgs } = require("../managed-redis");

test("Compose requires one shared stream and retains a separate migration target", () => {
  const compose = fs.readFileSync(path.join(__dirname, "../../docker-compose.yml"), "utf8");
  const roles = compose.match(/REDIS_MARKET_STREAM_URL=.+/g);
  assert.equal(roles.length, 3);
  assert.equal(new Set(roles).size, 1);
  assert.match(roles[0], /\$\{REDIS_MARKET_STREAM_URL:\?/);
  assert.match(compose, /\$\{COREZA_REDIS_QUEUE_VOLUME:\?/);
  assert.match(compose, /container_name: coreza-redis-durable/);
  assert.doesNotMatch(compose, /container_name: coreza-redis-queue/);
  assert.throws(() => redisOptions({}, "market_stream"));
  const [role] = redisOptions({ REDIS_MARKET_STREAM_URL: "redis://redis-durable:6379/2" }, "market_stream");
  assert.equal(role.db, 2);
  const report = { runId: "a".repeat(40), role: "master", selectedDb: 2, db: 2 };
  assert.throws(() => streamIdentity({ ...report, selectedDb: 0 }));
  assert.notEqual(streamIdentity(report), streamIdentity({ ...report, runId: "b".repeat(40) }));
  assert.notEqual(streamIdentity(report), streamIdentity({ ...report, masterId: "other" }));
});

test("the external compatibility floor is independent of the managed pin", () => {
  for (const value of ["5.0.14", "7.1.99", "7.2", "7.4.12beta", "08.1.0", null]) assert.equal(compatibleVersion(value), false);
  for (const value of ["7.2.0", "7.4.13", "8.0.0"]) assert.equal(compatibleVersion(value), true);
});

test("port exclusion resolves aliases and discovered Sentinel targets without opening sockets", async t => {
  const options = { port: 6380, password: "fixture", tls: true };
  t.mock.method(dns, "lookup", async host => {
    if (host === "unknown") throw new Error("unresolved");
    if (host === "provider") return [{ address: "192.0.2.7", family: 4 }];
    if (host === "v6") return [{ address: "::1", family: 6 }];
    return [{ address: "127.0.0.2", family: 4 }];
  });
  for (const host of ["localhost", "alias", "v6", "unknown"]) await assert.rejects(destination({ ...options, host }));
  assert.throws(() => checkEndpoint("redis://example.test?port=6380"));
  assert.equal((await destination({ ...options, host: "provider" })).host, "192.0.2.7");
  class SentinelConnector {
    constructor() { this.options = options; }
    async resolve(host) { return { host, port: 6380 }; }
  }
  const { Connector } = connectorOptions({ AbstractConnector: class {}, SentinelConnector }, { sentinels: [] });
  await assert.rejects(new Connector().resolve("alias"));
  assert.equal((await new Connector().resolve("provider")).host, "192.0.2.7");
});

test("no-start, reachable and offline external endpoints never start a local process", async () => {
  const setup = { options: { noStart: true }, startRedis() { assert.fail("unexpected spawn"); } };
  assert.deepEqual(await checkAndStartRedis.call(setup), { skipped: true });
  class FakeRedis extends EventEmitter {
    constructor(options) { super(); this.options = options; }
    async connect() {}
    async ping() { return "PONG"; }
    disconnect() {}
  }
  const endpoint = { Redis: FakeRedis, options: { host: "remote" }, usage: "market_stream",
    values: { REDIS_MARKET_STREAM_URL: "redis://remote:6381" } };
  const result = await startRedisInstances.call(setup, [endpoint], { progress() {} });
  assert.equal(result.started, 0);
  FakeRedis.prototype.connect = async () => { throw new Error("offline"); };
  await assert.rejects(startRedisInstances.call(setup, [endpoint]), /unavailable/);
});

// Pure inspect fixture: no Docker process, Redis connection or actual service.
test("approved Windows Docker container must match exact identity, loopback port and persistent volume", () => {
  const profile = { containerId: "a".repeat(64), imageId: "sha256:" + "b".repeat(64), volume: "coreza-fixture", port: 6381 };
  const container = {
    Id: profile.containerId, Image: profile.imageId,
    Config: { Image: "redis:7.4.12-alpine", Cmd: dockerArgs, Entrypoint: ["docker-entrypoint.sh"], Labels: { "com.coreza.managed-redis": "true" } },
    HostConfig: { NetworkMode: "default", PortBindings: { "6379/tcp": [{ HostIp: "127.0.0.1", HostPort: "6381" }] } },
    Mounts: [{ Type: "volume", Name: profile.volume, Destination: "/data", RW: true }],
    State: { Running: false },
  };
  assert.equal(verifyDockerContainer(profile, container), false);
  assert.equal(verifyDockerContainer(profile, { ...container, State: { Running: true } }), true);
  assert.throws(() => verifyDockerContainer(profile, { ...container, State: { Running: true, Paused: true } }));
  assert.throws(() => verifyDockerContainer(profile, { ...container, State: { Running: true, Restarting: true } }));
  assert.throws(() => verifyDockerContainer(profile, { ...container, State: {} }));
  assert.throws(() => verifyDockerContainer(profile, { ...container, Id: "c".repeat(64) }));
  assert.throws(() => verifyDockerContainer(profile, { ...container, HostConfig: { ...container.HostConfig, Privileged: true } }));
  assert.throws(() => verifyDockerContainer(profile, { ...container, HostConfig: { ...container.HostConfig, PortBindings: { "6379/tcp": [{ HostIp: "0.0.0.0", HostPort: "6381" }] } } }));
  assert.throws(() => verifyDockerContainer(profile, { ...container, HostConfig: { ...container.HostConfig, PortBindings: { "6379/tcp": [{ HostIp: "127.0.0.1", HostPort: "6380" }] } } }));
  assert.throws(() => verifyDockerContainer(profile, { ...container, Mounts: [] }));
});
