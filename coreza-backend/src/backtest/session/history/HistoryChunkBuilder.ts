import { validate as isUuid, v5 as uuidv5 } from "uuid";

export const MAX_HISTORY_CHUNK_BYTES = 8 * 1024 * 1024;
export const MAX_HISTORY_CHUNK_EVENTS = 1024;

export type HistoryEvent = {
  id: string;
  scope_snapshot: {
    backtestParentRunId: string;
    backtestBarSequence: number;
  };
  result: { nodeResults: Record<string, unknown> };
};

export type HistoryChunkInput = {
  parentRunId: string;
  firstSequence: number;
  lastSequence: number;
  eventCount: number;
  raw: Buffer;
};

export function isHistoryObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readHistoryEvent(value: unknown): HistoryEvent {
  if (!isHistoryObject(value) || typeof value.id !== "string" || !value.id
    || !isHistoryObject(value.scope_snapshot)
    || typeof value.scope_snapshot.backtestParentRunId !== "string" || !isUuid(value.scope_snapshot.backtestParentRunId)
    || typeof value.scope_snapshot.backtestBarSequence !== "number"
    || !Number.isSafeInteger(value.scope_snapshot.backtestBarSequence)
    || value.scope_snapshot.backtestBarSequence < 0
    || !isHistoryObject(value.result) || !isHistoryObject(value.result.nodeResults)) {
    throw new Error("Invalid backtest history event");
  }
  const { backtestParentRunId, backtestBarSequence } = value.scope_snapshot;
  if (value.id !== uuidv5(`backtest-bar:${backtestBarSequence}`, backtestParentRunId)) {
    throw new Error("Backtest history event ID does not match its run and sequence");
  }
  return value as HistoryEvent;
}

// A single ordered producer owns each builder. Complete chunks have no references
// to earlier chunks or to mutable objects supplied by the caller.
export class HistoryChunkBuilder {
  private readonly rows: string[] = [];
  private bytes = 2;
  private parentRunId: string | undefined;
  private firstSequence = 0;
  private lastSequence = -1;

  constructor(
    private readonly eventLimit = 512,
    private readonly byteLimit = 2 * 1024 * 1024,
  ) {
    if (!Number.isSafeInteger(eventLimit) || eventLimit < 1 || eventLimit > MAX_HISTORY_CHUNK_EVENTS
      || !Number.isSafeInteger(byteLimit) || byteLimit < 3 || byteLimit > MAX_HISTORY_CHUNK_BYTES) {
      throw new Error("Invalid backtest history chunk limits");
    }
  }

  append(event: HistoryEvent): HistoryChunkInput | undefined {
    const { backtestParentRunId, backtestBarSequence } = event.scope_snapshot;
    if ((this.parentRunId !== undefined && this.parentRunId !== backtestParentRunId)
      || !Number.isSafeInteger(backtestBarSequence) || backtestBarSequence <= this.lastSequence) {
      throw new Error("Backtest history events must be ordered within one run");
    }
    const row = JSON.stringify(event);
    const rowBytes = Buffer.byteLength(row);
    if (rowBytes + 2 > MAX_HISTORY_CHUNK_BYTES) {
      throw new Error(`Backtest history event ${event.id} requires ${rowBytes + 2} bytes (8 MiB limit)`);
    }
    const completed = this.rows.length && (this.rows.length >= this.eventLimit || this.bytes + rowBytes + 1 > this.byteLimit)
      ? this.flush()
      : undefined;

    this.parentRunId = backtestParentRunId;
    if (!this.rows.length) this.firstSequence = backtestBarSequence;
    this.lastSequence = backtestBarSequence;
    this.bytes += rowBytes + Number(this.rows.length > 0);
    this.rows.push(row);
    return completed;
  }

  flush(): HistoryChunkInput | undefined {
    if (!this.rows.length || this.parentRunId === undefined) return;
    const chunk = {
      parentRunId: this.parentRunId,
      firstSequence: this.firstSequence,
      lastSequence: this.lastSequence,
      eventCount: this.rows.length,
      raw: Buffer.from(`[${this.rows.join(",")}]`),
    };
    this.rows.length = 0;
    this.bytes = 2;
    return chunk;
  }
}
