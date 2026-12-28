import { openVolume } from "../src/live/history/JournalVolume";

async function provision() {
  const volume = await openVolume(process.env.LIVE_HISTORY_SPOOL_DIR!, process.env.LIVE_HISTORY_SPOOL_ID!,
    process.argv.includes("--create"));
  try {
    if (await volume.free() < 384n * 1024n * 1024n) throw new Error("Insufficient live history space");
  } finally { await volume.close(); }
}
provision().catch(() => { process.exitCode = 1; });
