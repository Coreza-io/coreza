const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { checkEndpoint, compatibleVersion, streamIdentity, redisOptions } =
  require("../../coreza-backend/market-stream-service/redis-market.cjs");
const { checkAndStartRedis, startRedisInstances } = require("../managed-redis");
const { RELEASE, endpointPlan, updatesFor, configLines } = require("../redis-install");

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
  for (const value of ["5.0.14", "7.2.0", "7.4.11", "7.4.12beta", "08.1.0", null]) assert.equal(compatibleVersion(value), false);
  for (const value of ["7.4.12", "7.4.13", "8.0.0"]) assert.equal(compatibleVersion(value), true);
});

test("all valid configured ports are treated normally", () => {
  assert.equal(checkEndpoint("redis://127.0.0.1:6395").port, "6395");
  assert.equal(checkEndpoint("redis://provider.example:6395").port, "6395");
  assert.throws(() => checkEndpoint("redis://provider.example?port=6395"));
  assert.equal(endpointPlan({ REDIS_URL: "redis://localhost:6395" }, { REDIS_URL: "redis://127.0.0.1:6395/0" }).port, 6395);
});

test("fresh setup selects the standard local port and populates every role", () => {
  const plan = endpointPlan({}, {});
  assert.equal(plan.port, 6379);
  assert.equal(plan.existing, false);
  const url = "redis://default:fixture@127.0.0.1:6379/0";
  const [backend, stream] = updatesFor(url);
  assert.deepEqual(backend, stream);
  assert.equal(Object.keys(backend).length, 4);
  assert.ok(Object.values(backend).every(value => value === url));
});

test("preserve explicitly configured custom topology; never silently select a second authority", () => {
  const queue = "rediss://queue.example/0", cache = "rediss://cache.example/0";
  const env = { REDIS_QUEUE_URL: queue, REDIS_CACHE_URL: cache, REDIS_MARKET_STREAM_URL: queue };
  assert.deepEqual(endpointPlan(env, env).updates, [env, env]);
  assert.throws(() => endpointPlan({ ...env, REDIS_MARKET_STREAM_URL: "" }, { ...env, REDIS_MARKET_STREAM_URL: "" }), /common/);
  assert.throws(() => endpointPlan(env, { ...env, REDIS_MARKET_STREAM_URL: cache }), /common/);
});

test("native release is checksum pinned and profile configuration is durable", () => {
  assert.ok(compatibleVersion(RELEASE.version));
  assert.match(RELEASE.sha256, /^[a-f0-9]{64}$/);
  assert.match(RELEASE.url, /github\.com\/redis-windows\/redis-windows\/releases\/download\//);
  const lines = configLines(path.resolve("fixture"), 6379);
  for (const setting of ["bind 127.0.0.1", "protected-mode yes", "port 6379", "appendonly yes", "appendfsync always", "no-appendfsync-on-rewrite no", "aof-load-truncated no", "maxmemory-policy noeviction"]) assert.ok(lines.includes(setting));
});

test("no-start, reachable and offline external endpoints never start a local process", async () => {
  const setup = { options: { noStart: true }, startRedis() { assert.fail("unexpected spawn"); } };
  assert.deepEqual(await checkAndStartRedis.call(setup), { skipped: true });
  class FakeRedis extends EventEmitter {
    constructor(options) { super(); this.options = options; }
    async connect() {}
    async ping() { return "PONG"; }
    async info() { return "redis_version:8.4.7\r\n"; }
    disconnect() {}
  }
  const endpoint = { Redis: FakeRedis, options: { host: "remote" }, usage: "market_stream",
    values: { REDIS_MARKET_STREAM_URL: "redis://remote:6395" } };
  const result = await startRedisInstances.call(setup, [endpoint], { progress() {} });
  assert.equal(result.started, 0);
  assert.deepEqual(await startRedisInstances.call(setup, [endpoint], { allowStart: false, progress() {} }), result);
  FakeRedis.prototype.info = async () => "redis_version:5.0.14\r\n";
  await assert.rejects(startRedisInstances.call(setup, [endpoint]), /7\.4\.12/);
  FakeRedis.prototype.connect = async () => { throw new Error("offline"); };
  await assert.rejects(startRedisInstances.call(setup, [endpoint]), /unavailable/);
  await assert.rejects(startRedisInstances.call(setup, [endpoint], { allowStart: false }), /unavailable/);
});


const { windowsReportedPath, verifyWindowsOwner } = require("../windows-redis-identity");
test("MSYS2 data/config paths normalize but virtual executable aliases do not", () => {
  const base = "C:\\Users\\Example\\AppData\\Local\\Coreza\\redis\\6379";
  assert.equal(windowsReportedPath("/cygdrive/c/Users/Example/AppData/Local/Coreza/redis/6379/./redis.conf"), windowsReportedPath(base + "\\redis.conf"));
  assert.equal(windowsReportedPath("/c/Users/Example/AppData/Local/Coreza/redis/6379/data"), windowsReportedPath(base + "\\data"));
  assert.equal(windowsReportedPath("/bin/Redis-8.4.7-Windows-x64-msys2/redis-server"), null);
  assert.equal(windowsReportedPath("./redis.conf"), null);
  assert.equal(windowsReportedPath("C:redis.conf"), null);
  assert.notEqual(windowsReportedPath("D:/data"), windowsReportedPath("C:/data"));
});
test("Windows owner must match approved absolute executable, hash and spawned Win32 PID", () => {
  const binary = "C:\\Coreza\\redis\\bin\\Redis-8.4.7-Windows-x64-msys2\\redis-server.exe";
  const profile = { binary, sha256: "a".repeat(64) };
  const owner = { pid: 204392, executable: binary };
  const deps = { canonical: file => file, digest: () => profile.sha256 };
  assert.doesNotThrow(() => verifyWindowsOwner(owner, profile, 204392, deps));
  assert.doesNotThrow(() => verifyWindowsOwner(owner, profile, undefined, deps));
  assert.throws(() => verifyWindowsOwner(owner, profile, 641, deps), /process ID mismatch/);
  assert.throws(() => verifyWindowsOwner({ ...owner, executable: "/bin/Redis-8.4.7-Windows-x64-msys2/redis-server" }, profile, undefined, deps), /path unavailable/);
  assert.throws(() => verifyWindowsOwner({ ...owner, executable: "C:\\Other\\redis-server.exe" }, profile, undefined, deps), /executable mismatch/);
  assert.throws(() => verifyWindowsOwner(owner, profile, undefined, { ...deps, digest: () => "b".repeat(64) }), /executable mismatch/);
  assert.throws(() => verifyWindowsOwner(null, profile, undefined, deps), /process ID mismatch/);
});

test("managed Redis requires the loaded ACL to have exactly its approved password", () => {
  const { verifyManagedAcl } = require("../managed-redis");
  const { createHash } = require("node:crypto");
  const password = "fixture-only";
  const hash = createHash("sha256").update(password).digest("hex");
  assert.doesNotThrow(() => verifyManagedAcl(["flags", ["on"], "passwords", [hash]], password));
  assert.throws(() => verifyManagedAcl(["flags", ["on", "nopass"], "passwords", []], password), /authentication mismatch/);
  assert.throws(() => verifyManagedAcl(["flags", ["off"], "passwords", [hash]], password), /authentication mismatch/);
  assert.throws(() => verifyManagedAcl(["flags", ["on"], "passwords", [hash, "b".repeat(64)]], password), /authentication mismatch/);
  assert.throws(() => verifyManagedAcl(["flags", ["on"], "passwords", ["b".repeat(64)]], password), /authentication mismatch/);
  assert.throws(() => verifyManagedAcl(null, password), /ACL unavailable/);
});

test("Windows OS verifies a real disposable TCP connection owner", { skip: process.platform !== "win32", timeout: 45000 }, async () => {
  const net = require("node:net");
  const { once } = require("node:events");
  const { createHash } = require("node:crypto");
  const { windowsConnectionOwner, verifyWindowsOwner } = require("../windows-redis-identity");
  const accepted = [];
  const server = net.createServer(socket => accepted.push(socket));
  let socket;
  try {
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
    await once(server, "listening");
    const port = server.address().port;
    socket = net.connect({ host: "127.0.0.1", port });
    await once(socket, "connect");
    const owner = await windowsConnectionOwner(port, socket);
    assert.equal(owner.pid, process.pid);
    const binary = fs.realpathSync(process.execPath);
    const profile = { binary, sha256: createHash("sha256").update(fs.readFileSync(binary)).digest("hex") };
    assert.doesNotThrow(() => verifyWindowsOwner(owner, profile, process.pid));
    await assert.rejects(windowsConnectionOwner(port === 65535 ? port - 1 : port + 1, socket), /tuple unavailable/);
  } finally {
    socket?.destroy();
    for (const peer of accepted) peer.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
});

test("Windows TCP snapshots require one exact loopback listener and connected owner", () => {
  const { tcpOwnerFromTable } = require("../windows-redis-identity");
  const table = [
    "  TCP  127.0.0.1:16379  0.0.0.0:0  LISTENING  204392",
    "  TCP  127.0.0.1:16379  127.0.0.1:50913  ESTABLISHED  204392",
    "  TCP  127.0.0.1:50913  127.0.0.1:16379  ESTABLISHED  111",
    "  TCP  0.0.0.0:163790  0.0.0.0:0  LISTENING  112",
  ].join("\r\n");
  assert.equal(tcpOwnerFromTable(table, 16379, 50913), 204392);
  assert.equal(tcpOwnerFromTable(table.replace("LISTENING", "ÉCOUTE"), 16379, 50913), 204392);
  assert.throws(() => tcpOwnerFromTable(table, 16379, 50914), /ownership mismatch/);
  assert.throws(() => tcpOwnerFromTable(table.replace("ESTABLISHED  204392", "ESTABLISHED  99"), 16379, 50913), /ownership mismatch/);
  assert.throws(() => tcpOwnerFromTable(table + "\n TCP [::]:16379 [::]:0 LISTENING 99", 16379, 50913), /ownership mismatch/);
  assert.throws(() => tcpOwnerFromTable(table.replace("127.0.0.1:16379  0.0.0.0:0", "0.0.0.0:16379  0.0.0.0:0"), 16379, 50913), /ownership mismatch/);
});
