import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  CREATE_FILE, decodeJournalJson, journalObject, journalUuid, JOURNAL_VERSION, matchesMetadata,
  MAX_METADATA_BYTES, readJournalFile, readSegment, segmentFooter, SEGMENT_NAME, syncDirectory, writeFrames, type JournalBinding,
} from "./JournalFormat";
import { MAX_HISTORY_ROW_BYTES } from "./HistorySink";
import { HistoryAdmissionError } from "./HistoryAdmissionError";

export interface RecoveredJournal {
  runId: string;
  state: "complete" | "incomplete";
  sealedEvents: number;
  unsealedEvents: number;
  sourceEvents: number | null;
  recoveryReason?: "unsealed" | "invalid_frame_or_footer";
  segments: number;
  diskBytes: number;
  allocatedBytes: number | null;
  spoolAllocatedBytes?: number;
  spoolReusableBytes?: number;
}

export function journalManifest(binding: JournalBinding, segments: number, events: number, complete: boolean,
  sourceEvents: number | null = null,
) {
  return {
    ...binding,
    state: complete ? "complete" : "incomplete",
    segments,
    events,
    lastSequence: events - 1,
    ...(sourceEvents === null ? {} : { sourceEvents }),
  };
}

export async function privateDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
    throw new HistoryAdmissionError("HISTORY_SPOOL_UNSAFE_PATH", "The backtest journal directory must be private and owned by the backend user.");
  }
  return stat;
}

export async function recoverJournalRun(directory: string, runId: string, spoolId: string,
  storeRecovery: (bytes: number, write: () => Promise<void>) => Promise<void> = (_bytes, write) => write(),
  signal?: AbortSignal,
): Promise<RecoveredJournal> {
  signal?.throwIfAborted();
  const recovered: RecoveredJournal & { allocatedBytes: number } = {
    runId, state: "incomplete", sealedEvents: 0, unsealedEvents: 0, segments: 0, sourceEvents: null,
    diskBytes: 0, allocatedBytes: (await privateDirectory(directory)).blocks * 512,
  };
  let hasBinding = false;
  let hasManifest = false;
  let hasManifestTemp = false;
  let staging: Stats | undefined;
  let hasQuarantine = false;
  let openSegment: number | undefined;
  const maxSegmentBytes = MAX_HISTORY_ROW_BYTES + MAX_METADATA_BYTES;
  for await (const entry of await opendir(directory)) {
    signal?.throwIfAborted();
    const segment = SEGMENT_NAME.exec(entry.name);
    const recoveryFile = entry.name === "recovery.tmp" || entry.name === "recovery.quarantine";
    if (!entry.isFile() || (!segment && !recoveryFile
      && !["run.json", "run.json.tmp", "manifest.json", "manifest.json.tmp"].includes(entry.name))) {
      throw new Error("Unexpected backtest journal entry");
    }
    const stat = await lstat(join(directory, entry.name));
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > (segment || recoveryFile ? maxSegmentBytes : MAX_METADATA_BYTES)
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
    else if (entry.name === "recovery.tmp") staging = stat;
    else if (entry.name === "recovery.quarantine") hasQuarantine = true;
  }

  if (!hasBinding) {
    // A crash during run initialization can leave an empty directory or a temporary binding.
    if (hasManifest || hasManifestTemp || recovered.segments || openSegment !== undefined || staging || hasQuarantine) {
      throw new Error("Missing backtest journal run binding");
    }
    return recovered;
  }
  const { binding, sourceEvents } = await readJournalMetadata(directory, runId, spoolId);
  recovered.sourceEvents = sourceEvents;

  let salvagedSegment: number | undefined;
  for (let index = 0; index < recovered.segments; index++) {
    signal?.throwIfAborted();
    const raw = await readJournalFile(join(directory, `${index}.sealed`), maxSegmentBytes);
    const events = readSegment(raw, binding, index, recovered.sealedEvents, true, undefined, (_hash, salvaged) => {
      if (!salvaged) return;
      if (index !== recovered.segments - 1) throw new Error("Invalid recovered segment position");
      salvagedSegment = index;
    });
    if (salvagedSegment === index) recovered.unsealedEvents = events;
    recovered.sealedEvents += events;
  }
  if (sourceEvents !== null && recovered.sealedEvents > sourceEvents) {
    throw new Error("Backtest journal exceeds its expected source coverage");
  }
  if ((staging && openSegment === undefined) || (hasQuarantine && openSegment !== undefined)
    || (hasManifest && (hasQuarantine || salvagedSegment !== undefined))) {
    throw new Error("Invalid backtest history recovery state");
  }
  // After this point, finish the bounded recovery writes if shutdown starts.
  signal?.throwIfAborted();
  const stagingPath = join(directory, "recovery.tmp");
  if (staging) {
    // A staged copy is disposable while its original is still present.
    await unlink(stagingPath);
    recovered.diskBytes -= staging.size;
    recovered.allocatedBytes -= staging.blocks * 512;
  }
  if (openSegment !== undefined) {
    if ((openSegment !== recovered.segments && openSegment !== salvagedSegment) || hasManifest) {
      throw new Error("Invalid unsealed backtest history segment position");
    }
    const openPath = join(directory, `${openSegment}.open`);
    const sealedPath = join(directory, `${openSegment}.sealed`);
    if (openSegment !== salvagedSegment) {
      const raw = await readJournalFile(openPath, maxSegmentBytes);
      let verifiedFooter = false;
      let events = 0;
      let validBytes = 0;
      let reason: NonNullable<RecoveredJournal["recoveryReason"]> = "unsealed";
      try {
        readSegment(raw, binding, openSegment, recovered.sealedEvents, false, (row, _sequence, endOffset) => {
          const barTime = (row.scope_snapshot as Record<string, unknown>).backtestBarTime;
          if (events === 512 || (sourceEvents !== null && recovered.sealedEvents + events >= sourceEvents)
            || [row.started_at, row.completed_at, barTime].some(time => !Number.isFinite(Date.parse(time as string)))) {
            throw new Error("Invalid backtest history recovery row");
          }
          events++;
          validBytes = endOffset;
        }, () => { verifiedFooter = true; });
      } catch {
        reason = "invalid_frame_or_footer";
      }
      if (verifiedFooter) {
        // The crash may have preceded the writer's fsync or rename.
        const file = await open(openPath, constants.O_RDWR | constants.O_NOFOLLOW);
        try { await file.sync(); } finally { await file.close(); }
        await rename(openPath, sealedPath);
        await syncDirectory(directory);
        recovered.sealedEvents += events;
        recovered.segments++;
        return recovered;
      }
      recovered.unsealedEvents = events;
      recovered.recoveryReason = reason;
      if (events) {
        const prefix = raw.subarray(0, validBytes);
        const hash = createHash("sha256").update(prefix).digest("hex");
        const footer = Buffer.from(JSON.stringify({
          ...segmentFooter(binding, openSegment, recovered.sealedEvents, events, validBytes, hash),
          recovered: true, recoveryReason: reason,
        }) + "\n");
        await storeRecovery(prefix.length + footer.length, async () => {
          const file = await open(stagingPath, CREATE_FILE, 0o600);
          try {
            await writeFrames(file, [prefix, footer]);
            await file.sync();
          } finally {
            await file.close();
          }
        });
        await rename(stagingPath, sealedPath);
        const stat = await lstat(sealedPath);
        recovered.diskBytes += stat.size;
        recovered.allocatedBytes += stat.blocks * 512;
        recovered.sealedEvents += events;
        recovered.segments++;
      }
    }
    // Before retaining evidence under its final name, make any recovered copy durable.
    await syncDirectory(directory);
    await rename(openPath, join(directory, "recovery.quarantine"));
    await syncDirectory(directory);
  }
  if (hasManifest) {
    const manifest = await readJournalSeal(directory, binding, sourceEvents);
    if (!manifest || manifest.events !== recovered.sealedEvents || manifest.segments !== recovered.segments) {
      throw new Error("Backtest journal manifest does not match its sealed segments");
    }
    recovered.state = manifest.state === "complete" ? "complete" : "incomplete";
  }
  return recovered;
}

export async function readJournalBinding(directory: string, runId: string, spoolId: string): Promise<JournalBinding> {
  return (await readStoredBinding(directory, runId, spoolId)).binding;
}

export class UnreadableJournalBinding extends Error {}

async function readStoredBinding(directory: string, runId: string, spoolId: string) {
  const bytes = await readJournalFile(join(directory, "run.json"), MAX_METADATA_BYTES);
  let stored: unknown;
  try {
    stored = decodeJournalJson(bytes);
  } catch {
    throw new UnreadableJournalBinding("Invalid UTF-8 or JSON in the backtest journal binding");
  }
  if (!journalObject(stored) || !matchesMetadata(stored, { version: JOURNAL_VERSION, spoolId, runId })
    || !journalUuid(stored.userId) || !journalUuid(stored.workflowId) || !journalUuid(stored.generation)) {
    throw new Error("Invalid backtest journal run binding");
  }
  return {
    stored,
    binding: { version: JOURNAL_VERSION, spoolId, runId, userId: stored.userId, workflowId: stored.workflowId,
      generation: stored.generation } satisfies JournalBinding,
  };
}

export async function readJournalMetadata(directory: string, runId: string, spoolId: string) {
  const { binding, stored } = await readStoredBinding(directory, runId, spoolId);
  const sourceEvents = stored.sourceEvents ?? null;
  if (sourceEvents !== null && (typeof sourceEvents !== "number" || !Number.isInteger(sourceEvents)
    || sourceEvents < 0 || sourceEvents > 2_147_483_647)) throw new Error("Invalid backtest journal source event count");
  return { binding, sourceEvents };
}

export async function readJournalSeal(directory: string, binding: JournalBinding, sourceEvents: number | null) {
  const file = await readJournalFile(join(directory, "manifest.json"), MAX_METADATA_BYTES).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!file) return;
  const value = decodeJournalJson(file);
  if (!journalObject(value) || typeof value.events !== "number" || typeof value.segments !== "number"
    || !Number.isSafeInteger(value.events) || !Number.isSafeInteger(value.segments)
    || value.events < 0 || value.segments < 0 || (value.events === 0) !== (value.segments === 0)) {
    throw new Error("Invalid backtest journal seal counts");
  }
  const complete = value.state === "complete";
  const seal = journalManifest(binding, value.segments, value.events, complete, sourceEvents);
  if (!matchesMetadata(value, seal) || (sourceEvents !== null
    && (value.events > sourceEvents || (complete && value.events !== sourceEvents)))) {
    throw new Error("Backtest journal seal does not match its binding");
  }
  return seal;
}
