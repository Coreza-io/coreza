// Offline, operator-supplied simulated FULL outcomes. No market connections,
// source acknowledgement, workflow execution, broker access or trade replay.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { z } from "zod";
import { startLiveJournal } from "../../src/live/history/LiveJournal";
import { isSourceBinding } from "../../src/live/protectedDelivery";
import { MAX_FRAME, type LiveOutcome } from "../../src/live/history/LiveHistoryCodec";

async function main() {
  const [input, command] = process.argv.slice(2);
  const url = new URL(process.env.SUPABASE_URL!);
  if (process.env.L5_DISPOSABLE !== "synthetic-only" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      !input || !["claim", "resume", "finish"].includes(command)) throw new Error("Expected isolated replay");
  const journal = await startLiveJournal();
  if (!journal) throw new Error("Missing volume");
  try {
    const stream = createReadStream(input);
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let generation: string | undefined;
    try {
      for await (const line of lines) {
        if (Buffer.byteLength(line) > 2 * MAX_FRAME) throw new Error("Oversized record");
        if (!generation) {
          const registration = z.object({
            generation: z.string().uuid(), spool: z.string().uuid(), fence: z.string().uuid(),
            source: z.custom<import("../../src/live/eventLedger").SourceBinding>(isSourceBinding),
          }).strict().parse(JSON.parse(line));
          generation = registration.generation;
          if (command !== "claim") journal.verifyRegistration(registration);
          if (command === "finish") break;
          if (command === "claim") await journal.claim(registration);
          else await journal.resume(generation);
          continue;
        }
        const { result, ...row } = JSON.parse(line);
        if (result != null && (typeof result !== "string" || Buffer.from(result, "base64").toString("base64") !== result)) {
          throw new Error("Invalid FULL bytes");
        }
        const outcome: LiveOutcome = { ...row, result: result == null ? result : Buffer.from(result, "base64") };
        const admission = await journal.reserve(generation, outcome.entry);
        await journal.record(admission, outcome);
      }
    } finally { lines.close(); stream.destroy(); }
    if (!generation) throw new Error("Missing registration");
    if (command === "finish") await journal.finish(generation);
    console.log(JSON.stringify(journal.status()));
  } finally { await journal.stop(); }
}

main().catch(() => {
  console.error("Live history replay stopped. Retain the original input and volume for reconciliation.");
  process.exitCode = 1;
});
