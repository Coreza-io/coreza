import { constants } from "node:fs";
import { lstat, open, opendir, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeJournalJson, journalObject, journalUuid, JOURNAL_VERSION, matchesMetadata,
  MAX_METADATA_BYTES, readJournalFile, readSegment, SEGMENT_NAME, syncDirectory, type JournalBinding,
} from "./JournalFormat";
import { MAX_HISTORY_ROW_BYTES } from "./HistorySink";

export interface RecoveredJournal {
  runId: string;
  state: "complete" | "incomplete";
  sealedEvents: number;
  unsealedEvents: number;
  segments: number;
  diskBytes: number;
  allocatedBytes: number;
}

export function journalManifest(binding: JournalBinding, segments: number, events: number, complete: boolean) {
  return {
    ...binding,
    state: complete ? "complete" : "incomplete",
    segments,
    events,
    lastSequence: events - 1,
  };
}

export async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Backtest journal directory must be private and owned by this process user");
  }
  return stat;
}

export async function recoverJournalRun(directory: string, runId: string, spoolId: string): Promise<RecoveredJournal> {
  const recovered: RecoveredJournal = {
    runId, state: "incomplete", sealedEvents: 0, unsealedEvents: 0, segments: 0,
    diskBytes: 0, allocatedBytes: (await privateDirectory(directory)).blocks * 512,
  };
  let hasBinding = false;
  let hasManifest = false;
  let hasManifestTemp = false;
  let openSegment: number | undefined;
  const maxSegmentBytes = MAX_HISTORY_ROW_BYTES + MAX_METADATA_BYTES;
  for await (const entry of await opendir(directory)) {
    const segment = SEGMENT_NAME.exec(entry.name);
    if (!entry.isFile() || (!segment && !["run.json", "run.json.tmp", "manifest.json", "manifest.json.tmp"].includes(entry.name))) {
      throw new Error("Unexpected backtest journal entry");
    }
    const stat = await lstat(join(directory, entry.name));
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > (segment ? maxSegmentBytes : MAX_METADATA_BYTES)
      || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Invalid backtest journal file");
    }
    recovered.diskBytes += stat.size;
    recovered.allocatedBytes += stat.blocks * 512;
    if (segment?.[2] === "sealed") recovered.segments++;
    else if (segment?.[2] === "open") {
      if (openSegment !== undefined) throw new Error("Multiple unsealed backtest history segments");
      openSegment = Number(segment[1]);
    } else if (entry.name === "run.json") hasBinding = true;
    else if (entry.name === "manifest.json") hasManifest = true;
    else if (entry.name === "manifest.json.tmp") hasManifestTemp = true;
  }

  if (!hasBinding) {
    // A crash during run initialization can leave an empty directory or a temporary binding.
    if (hasManifest || hasManifestTemp || recovered.segments || openSegment !== undefined) {
      throw new Error("Missing backtest journal run binding");
    }
    return recovered;
  }
  const binding = await readJournalBinding(directory, runId, spoolId);

  for (let index = 0; index < recovered.segments; index++) {
    const raw = await readJournalFile(join(directory, `${index}.sealed`), maxSegmentBytes);
    recovered.sealedEvents += readSegment(raw, binding, index, recovered.sealedEvents, true);
  }
  if (openSegment !== undefined) {
    if (openSegment !== recovered.segments || hasManifest) throw new Error("Invalid unsealed backtest history segment position");
    const openPath = join(directory, `${openSegment}.open`);
    const raw = await readJournalFile(openPath, maxSegmentBytes);
    let verifiedFooter = false;
    const events = readSegment(raw, binding, openSegment, recovered.sealedEvents, false, undefined, () => {
      verifiedFooter = true;
    });
    if (verifiedFooter) {
      // The crash may have preceded the writer's fsync or rename. Complete both before publishing.
      const file = await open(openPath, constants.O_RDWR | constants.O_NOFOLLOW);
      try {
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(openPath, join(directory, `${openSegment}.sealed`));
      await syncDirectory(directory);
      recovered.sealedEvents += events;
      recovered.segments++;
    } else {
      recovered.unsealedEvents = events;
    }
  }
  if (hasManifest) {
    const manifest = decodeJournalJson(await readJournalFile(join(directory, "manifest.json"), MAX_METADATA_BYTES));
    const complete = journalObject(manifest) && manifest.state === "complete";
    if (!matchesMetadata(manifest, journalManifest(binding, recovered.segments, recovered.sealedEvents, complete))) {
      throw new Error("Backtest journal manifest does not match its sealed segments");
    }
    recovered.state = complete ? "complete" : "incomplete";
  }
  return recovered;
}

export async function readJournalBinding(directory: string, runId: string, spoolId: string): Promise<JournalBinding> {
  const stored = decodeJournalJson(await readJournalFile(join(directory, "run.json"), MAX_METADATA_BYTES));
  if (!journalObject(stored) || !matchesMetadata(stored, { version: JOURNAL_VERSION, spoolId, runId })
    || !journalUuid(stored.userId) || !journalUuid(stored.workflowId) || !journalUuid(stored.generation)) {
    throw new Error("Invalid backtest journal run binding");
  }
  return {
    version: JOURNAL_VERSION, spoolId, runId, userId: stored.userId, workflowId: stored.workflowId, generation: stored.generation,
  };
}
