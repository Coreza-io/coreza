import { createHash } from "node:crypto";
import type Redis from "ioredis";
import { z } from "zod";

export const NATIVE_ENROLLMENT = "native-financial-enrollment";
export const NATIVE_WATERMARK = "native-financial-root";
export const NATIVE_PENDING = "native-financial-pending";

export const nativeEnrollmentSchema = z.object({
  version: z.literal(1), spool: z.string().uuid(), project: z.string().min(1).max(256),
  origin: z.enum(["fresh", "legacy-confirmed", "retained-root"]),
  target: z.string().regex(/^[a-f0-9]{64}$/), phase: z.enum(["eligible", "initialized"]),
}).strict();
export type NativeEnrollment = z.infer<typeof nativeEnrollmentSchema>;
export type NativeFinancialTarget = { server: string; database: number };

export function nativeProject() {
  return process.env.SUPABASE_PROJECT_ID || new URL(process.env.SUPABASE_URL ?? "").hostname;
}

export function nativeTargetIdentity(redis: Redis, database: number) {
  return createHash("sha256").update(JSON.stringify([redis.options.host, redis.options.port, database,
    redis.options.name ?? null, Boolean(redis.options.tls)])).digest("hex");
}

export async function inspectNativeTarget(redis: Redis): Promise<NativeFinancialTarget> {
  const [info, identity] = await Promise.all([redis.info(), redis.call("CLIENT", "INFO")]);
  const server = info.match(/^run_id:([a-f0-9]{40})\r?$/m)?.[1];
  const version = info.match(/^redis_version:(\d+)\.(\d+)\./m);
  const db = typeof identity === "string" ? /(?:^| )db=(\d+)(?: |$)/.exec(identity)?.[1] : undefined;
  if (!version || Number(version[1]) < 7 || (Number(version[1]) === 7 && Number(version[2]) < 4) ||
      !server || db === undefined || !/^role:master\r?$/m.test(info) || !/^cluster_enabled:0\r?$/m.test(info) ||
      !/^aof_enabled:1\r?$/m.test(info) || !/^aof_last_write_status:ok\r?$/m.test(info) ||
      !/^maxmemory_policy:noeviction\r?$/m.test(info)) throw new Error("Redis does not meet native financial durability requirements");
  return { server, database: Number(db) };
}
