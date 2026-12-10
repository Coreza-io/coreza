import { HistoryJournalSpool } from "./DurableHistoryJournal";
import type { resolveHistorySpool } from "./HistoryArchiveConfig";
import { SqliteHistorySpool } from "./SqliteHistorySpool";

export function openHistorySpool(config: ReturnType<typeof resolveHistorySpool> & { initialize?: boolean }, onCorrupt?: (runId: string) => void) {
  return config.backend === "sqlite_wal"
    ? SqliteHistorySpool.open(config)
    : HistoryJournalSpool.open(config, onCorrupt);
}
