import { z } from "zod";
import { deriveEventIdentity, parseRedisEntryId } from "../eventIdentity";
import type { SourceBinding } from "../eventLedger";
import { digest, MAX_FRAME, scopeDigest, sequence } from "./LiveHistoryCodec";

export const journalReservation = z.object({
  generation: z.string().uuid(), binding: digest, fence: z.string().uuid(), entry: z.string(),
  event: digest, run: z.string().uuid(), sequence,
}).strict();
export const journalReceipt = z.object({
  binding: digest, event: digest, run: z.string().uuid(), sequence, hash: digest,
  bytes: z.number().int().positive().max(MAX_FRAME), at: z.number().int().nonnegative(),
}).strict();
export type JournalReservation = z.infer<typeof journalReservation>;
export type JournalReceipt = z.infer<typeof journalReceipt>;

export function readJournalHandoff(source: SourceBinding, entry: string, reservation: unknown, receipt?: unknown) {
  const parsed = journalReservation.safeParse(reservation);
  const id = parseRedisEntryId(entry);
  if (!parsed.success || !id || parsed.data.entry !== entry) return null;
  const generation = parsed.data.generation;
  if (generation === source.provenance.generation || generation === source.authority.epoch ||
      generation === source.provenance.activation.reportingActivationId) return null;
  const identity = deriveEventIdentity(source.provenance, id);
  if (parsed.data.event !== identity.eventId || parsed.data.run !== identity.runId ||
      parsed.data.binding !== scopeDigest({ source, generation, sink: "linked-runtime/v1" })) return null;
  if (receipt === undefined) return { reservation: parsed.data };
  const result = journalReceipt.safeParse(receipt);
  if (!result.success || result.data.binding !== parsed.data.binding || result.data.sequence !== parsed.data.sequence ||
      result.data.event !== identity.eventId || result.data.run !== identity.runId) return null;
  return { reservation: parsed.data, receipt: result.data };
}
