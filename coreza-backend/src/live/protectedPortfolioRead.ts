import { isDeepStrictEqual } from "node:util";
import { PortfolioManager, type ProtectedPortfolioView } from "../simulation/PortfolioManager";
import { deriveEventIdentity, parseRedisEntryId } from "./eventIdentity";
import type { EventClaim } from "./eventLedger";
import { copySourceBinding, sameSourceBinding } from "./protectedDelivery";
import { activationRootKey } from "./redis/activationBootstrap";

declare const eventRead: unique symbol;
export type ProtectedPortfolioEventRead = Readonly<{ [eventRead]: true }>;
const readers = new WeakMap<ProtectedPortfolioEventRead, (claim: EventClaim) => ProtectedPortfolioView | null>();
const capturedClaims = new WeakSet<EventClaim>();

/** Internal seam for an admitted event or the isolated read-only fixture.
 * The authority supplies the claim and the execution boundary, including its original deadline.
 */
export function bindProtectedPortfolioRead(
  view: ProtectedPortfolioView | null,
  expected: Pick<ProtectedPortfolioView, "authorityAnchor" | "revision" | "digest">,
  claim: EventClaim,
  boundary: Readonly<{ deadline: number; signal: AbortSignal; live: () => boolean }>,
): ProtectedPortfolioEventRead | null {
  const { deadline, signal, live } = boundary;
  if (capturedClaims.has(claim) || !view || !PortfolioManager.isVerifiedProtectedView(view, true) ||
      view.authorityAnchor !== expected.authorityAnchor ||
      view.revision !== expected.revision || view.digest !== expected.digest ||
      !Number.isFinite(deadline) || performance.now() >= deadline || signal.aborted || !live()) return null;
  const source = copySourceBinding(claim.delivery.source);
  const { tenantId, workflowId, reportingActivationId } = source.provenance.activation;
  const entryId = parseRedisEntryId(claim.delivery.entryId);
  if (!entryId || view.tenantId !== tenantId || view.workflowId !== workflowId || view.activationId !== reportingActivationId ||
      view.activationRoot !== activationRootKey(source.provenance.activation) ||
      !sameSourceBinding(view.source, source) || !sameSourceBinding(source, claim.admittedBy.source)) return null;
  const identity = deriveEventIdentity(source.provenance, entryId);
  if (!isDeepStrictEqual(claim.identity, identity)) return null;
  const { digest } = claim.input;
  const { fence, ownerId } = claim.admittedBy;
  const reader = Object.freeze({}) as ProtectedPortfolioEventRead;
  capturedClaims.add(claim);
  readers.set(reader, candidate => candidate === claim && !signal.aborted && performance.now() < deadline && live() &&
    candidate.delivery.entryId === entryId && isDeepStrictEqual(candidate.identity, identity) && candidate.input.digest === digest &&
    candidate.admittedBy.ownerId === ownerId && candidate.admittedBy.fence === fence &&
    sameSourceBinding(candidate.delivery.source, source) && sameSourceBinding(candidate.admittedBy.source, source) &&
    PortfolioManager.isVerifiedProtectedView(view) ? view : null);
  return reader;
}

export function readProtectedPortfolioEvent(reader: ProtectedPortfolioEventRead, claim: EventClaim): ProtectedPortfolioView | null {
  return readers.get(reader)?.(claim) ?? null;
}
