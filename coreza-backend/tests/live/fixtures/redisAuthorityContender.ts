import { once } from "node:events";
import { openIsolatedRedisOwnershipAuthority, type IsolatedOwnershipOptions } from "../../../src/live/redis/redisOwnershipAuthority";
import type { ActivationState, SourceBinding } from "../../../src/live/eventLedger";

// Only the parent fixture opens the IPC channel and approves each session.
export type ContenderStart = {
  kind: "start";
  options: Omit<IsolatedOwnershipOptions, "authorize">;
  source: SourceBinding;
  expected: Pick<ActivationState, "ownership" | "revision">;
};
export type ContenderApproval = { kind: "approval"; value: Awaited<ReturnType<IsolatedOwnershipOptions["authorize"]>> };

async function contend() {
  if (!process.send || !process.connected) throw new Error("Contender requires an isolated fixture parent");
  const [start] = await once(process, "message", { signal: AbortSignal.timeout(10_000) }) as [ContenderStart];
  if (start?.kind !== "start") throw new Error("Unexpected contender startup");
  const authority = await openIsolatedRedisOwnershipAuthority({
    ...start.options,
    authorize: async (identity) => {
      const approved = once(process, "message", { signal: AbortSignal.timeout(10_000) });
      process.send?.({ kind: "authorize", identity });
      const [message] = await approved as [ContenderApproval];
      return message?.kind === "approval" ? message.value : null;
    },
  });
  try {
    const acquire = once(process, "message", { signal: AbortSignal.timeout(10_000) });
    process.send({ kind: "ready", ownerId: authority.ownerId });
    const [request] = await acquire;
    if (request?.kind !== "acquire") throw new Error("Unexpected contender barrier");
    const result = await authority.acquire(start.source, authority.ownerId, start.expected);
    process.send?.({ kind: "result", result });
  } finally {
    authority.close();
  }
}

void contend().catch(() => {
  process.send?.({ kind: "failed" });
  process.exitCode = 1;
}).finally(() => {
  if (process.connected) process.disconnect?.();
});
