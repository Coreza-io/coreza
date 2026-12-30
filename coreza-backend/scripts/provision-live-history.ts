import Redis from "ioredis";
import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { openVolume } from "../src/live/history/JournalVolume";
import { RedisKeys } from "../src/infra/redisKeys";
import { FINANCIAL_ROOT } from "../src/live/redis/orderIntentState";
import { inspectNativeTarget, NATIVE_ENROLLMENT, NATIVE_PENDING, NATIVE_WATERMARK, nativeProject,
  nativeTargetIdentity, type NativeEnrollment } from "../src/live/redis/nativeFinancialProvisioning";

const { openRedis, streamConfigured } = require("../market-stream-service/redis-market.cjs");

async function verifyProvisioningRecord(directory: string, spool: string, stage: "reserved" | "pending" | "complete") {
  const path = resolve(__dirname, "../.live-history-provisioning.json");
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.size > 4096 || (process.getuid &&
      ((metadata.mode & 0o077) !== 0 || metadata.uid !== process.getuid()))) throw new Error("Unsafe Setup provisioning record");
  const record = JSON.parse(await readFile(path, "utf8"));
  if (record?.version !== 1 || record.state !== stage || record.project !== nativeProject() ||
      record.platform !== process.platform || record.directory !== directory || record.spoolId !== spool ||
      (stage !== "complete" && record.fresh !== true)) throw new Error("Setup provisioning record does not match the original journal");
}

async function enrollment(spool: string, origin: "fresh" | "legacy-confirmed"): Promise<NativeEnrollment | undefined> {
  let cache: Redis | undefined;
  let market: Redis | undefined;
  try {
    let left, right;
    try {
      cache = openRedis(Redis, process.env, "cache") as Redis;
      market = openRedis(Redis, process.env, streamConfigured(process.env) ? "market_stream" : "queue") as Redis;
      await Promise.all([cache.connect(), market.connect()]);
      [left, right] = await Promise.all([inspectNativeTarget(cache), inspectNativeTarget(market)]);
    } catch { return undefined; }
    if (left.server !== right.server || left.database !== right.database) return undefined;
    if (await cache.exists(FINANCIAL_ROOT, RedisKeys.nativeFinancialArchive("records"),
      RedisKeys.nativeFinancialArchive("indexes"), RedisKeys.nativeFinancialArchive("fences")) !== 0) {
      throw new Error("Financial Redis evidence already exists on the configured target. Preserve it for recovery.");
    }
    if (origin === "legacy-confirmed") {
      let cursor = "0";
      for (let scans = 0; scans < 128; scans++) {
        const [next, keys] = await cache.scan(cursor, "MATCH", "coreza:stream-history:v1:*", "COUNT", 256);
        for (const key of keys) {
          const [phase, pending, checkpoint, reference, reservation, receipt] = await cache.hmget(key,
            "phase", "pending", "checkpointUnconfirmed", "referenceDelivery", "journalReservation", "journalReceipt");
          if (phase !== "drained" || pending !== "0" || checkpoint || reference || reservation || receipt) {
            throw new Error("The configured Redis target retains an activation or unresolved delivery.");
          }
        }
        cursor = next;
        if (cursor === "0") break;
        if (scans === 127) throw new Error("Could not verify all retained streaming activation gates.");
      }
    }
    return { version: 1, spool, project: nativeProject(), origin, target: nativeTargetIdentity(cache, left.database), phase: "eligible" };
  } finally {
    cache?.disconnect();
    market?.disconnect();
  }
}

async function provision() {
  const { LIVE_HISTORY_SPOOL_DIR: directory, LIVE_HISTORY_SPOOL_ID: spool } = process.env;
  if (!directory || !spool) throw new Error("The original live journal directory and UUID are required.");
  if (process.argv.includes("--check-fresh")) {
    await verifyProvisioningRecord(directory, spool, "reserved");
    await enrollment(spool, "fresh");
    return;
  }
  const fresh = process.argv.includes("--create-fresh");
  const adopt = process.argv.includes("--adopt-pre-r15");
  if (fresh || adopt) await verifyProvisioningRecord(directory, spool, fresh ? "pending" : "complete");
  const eligible = fresh ? await enrollment(spool, "fresh") : undefined;
  const volume = await openVolume(directory, spool, fresh || process.argv.includes("--create"), eligible);
  try {
    if (await volume.free() < 384n * 1024n * 1024n) throw new Error("Insufficient live history space");
    if (eligible || await volume.get(NATIVE_ENROLLMENT) || await volume.get(NATIVE_WATERMARK) || await volume.get(NATIVE_PENDING)) {
      if (adopt) throw new Error("The original journal already has financial evidence. Preserve it for recovery.");
      return;
    }
    const saved = await volume.get("state");
    const state = saved && JSON.parse(saved.toString());
    if (state && (state.spool !== spool || state.settled !== true || state.blocked || state.reservation ||
        state.checkpointUnconfirmed || state.retiredCheckpoint || state.unresolvedReservation || state.recordedDelivery ||
        !Array.isArray(state.pending) || state.pending.length !== 0 || state.captured !== state.reclaimed)) {
      if (adopt) throw new Error("The original live journal has unresolved delivery or activation evidence.");
      process.stdout.write("held");
      return;
    }
    if (!adopt) {
      process.stdout.write("unclassified");
      return;
    }
    const authorized = await enrollment(spool, "legacy-confirmed");
    if (!authorized) throw new Error("The cache and market Redis targets must match for R15 enrollment.");
    await volume.commit({ [NATIVE_ENROLLMENT]: Buffer.from(JSON.stringify(authorized)) });
  } finally { await volume.close(); }
}
provision().catch(() => {
  process.stderr.write(JSON.stringify({ code: "R15_JOURNAL_PREFLIGHT",
    message: "Verify the original journal, unresolved history and the configured Redis target before enrolling." }));
  process.exitCode = 1;
});
