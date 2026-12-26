import type { HistoryAdmissionError } from "./HistoryAdmissionError";
import type { HistorySinkFactory } from "./HistorySink";
import type { JournalBinding, RunBinding } from "./JournalFormat";
import type { journalManifest, RecoveredJournal } from "./JournalRecovery";

export type JournalSeal = ReturnType<typeof journalManifest>;

export interface JournalActivation {
  readonly binding: JournalBinding;
  readonly sourceEvents: number | null;
  readonly seal: JournalSeal | undefined;
  readonly createSink: HistorySinkFactory;
  close(): Promise<void>;
}

export type LocalRunInspection =
  | { state: "absent" }
  | { state: "reclaiming"; binding: JournalBinding }
  | { state: "incomplete"; binding?: JournalBinding }
  | { state: "sealed"; binding: JournalBinding; seal: JournalSeal };

export type ArchiveRunIdentity = RunBinding & Pick<JournalBinding, "spoolId" | "generation">;

export function matchesArchiveIdentity(binding: JournalBinding, identity: ArchiveRunIdentity): boolean {
  return binding.runId === identity.runId && binding.spoolId === identity.spoolId && binding.generation === identity.generation
    && binding.workflowId === identity.workflowId && binding.userId === identity.userId;
}

export type ReclaimAuthorization = ArchiveRunIdentity & (
  | { kind: "discarded" }
  | { kind: "archived"; events: number; segments: number }
);

export interface LocalHistorySpool {
  readonly spoolId: string;
  readonly backend: "linux_file" | "sqlite_wal";
  readonly corruption: HistoryAdmissionError | undefined;
  checkAdmissionSpace(): Promise<void>;
  reserveJournal(binding: RunBinding): JournalActivation;
  inactiveRuns(onCleanupFailure: (runId: string) => void): AsyncGenerator<string>;
  canServeLocalRead?(): boolean;
  inspectRun(runId: string): Promise<LocalRunInspection>;
  recoverInactiveRun(runId: string, signal?: AbortSignal): Promise<RecoveredJournal>;
  sealedBlockBytes(runId: string, index: number): Promise<number>;
  readSealedBlock(runId: string, index: number, signal: AbortSignal): Promise<Buffer>;
  acknowledge(proof: ReclaimAuthorization, signal?: AbortSignal): Promise<boolean>;
  isRemovalComplete(runId: string): Promise<boolean>;
  close(): Promise<void>;
}
