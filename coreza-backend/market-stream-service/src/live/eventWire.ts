// Producer subset of the backend's L1A-0 contracts. See the v1 codec decision record.
import { isStreamProvenance, sameStreamProvenance } from "./eventIdentity";
import { readProtectedEnvelope, type ProtectedJsonLimits } from "./protectedJson";

declare const wireIdentity: unique symbol;
type IdentityToken<Name extends string> = string & { readonly [wireIdentity]: Name };

export type EventId = IdentityToken<"event-id">;
export type RunId = IdentityToken<"run-uuid-v5">;
export type RedisEntryId = IdentityToken<"redis-entry-id">;

export type ActivationBinding = Readonly<{
  tenantId: string;
  workflowId: string;
  reportingActivationId: string;
  workflowVersionId: string;
  graphRevision: string;
}>;

export type StreamProvenance = Readonly<{
  activation: ActivationBinding;
  streamKey: string;
  generation: string;
  consumerGroup: string;
}>;

export type LiveSourceEnvelope<Payload = unknown> = Readonly<{
  version: 1;
  provenance: StreamProvenance;
  payload: Payload;
}>;

export type EventIdentity = Readonly<{ version: 1; eventId: EventId; runId: RunId }>;

/** Validate the exact encoded event field against the producer's own registration. */
export function validateProtectedEnvelope(
  expected: StreamProvenance,
  raw: Uint8Array,
  overrides?: ProtectedJsonLimits,
): boolean {
  if (!isStreamProvenance(expected)) return false;
  const result = readProtectedEnvelope(raw, overrides);
  return result.kind === "valid" && sameStreamProvenance(expected, result.envelope.provenance);
}
