import { createLogger } from "../../utils/logger";
import { orderDigest } from "../orderIdentity";
import { MAX_SCOPES } from "./isolatedOwnershipJournal";
import type { FinancialState } from "./orderIntentState";
import { hasPreparedAbortDispute } from "./orderRecovery";
import { encodeRecord } from "./recordBytes";

type Receipt = Readonly<{ financialRevision: string; rootDigest: string }>;
const logger = createLogger("live.protectedPortfolio");

export function financialAuthorityAnchor(manifestDigest: string, domainId: string,
  target: Readonly<{ database: number; dataDirectory: string }>): string {
  return orderDigest(encodeRecord([manifestDigest, domainId, target.database, target.dataDirectory]));
}

export class ProtectedPortfolioAccount {
  private readonly pending = new Set<string>();
  private unsafeAt?: Receipt;
  private epoch = {};

  constructor(private readonly domain: ProtectedPortfolioContinuity) {}

  get validity(): object { return this.epoch; }
  get hasPendingDispute(): boolean { return this.pending.size !== 0; }

  invalidate(expected = this.epoch): void {
    if (this.epoch === expected) this.epoch = {};
  }

  defer(actionId: string): void {
    this.pending.add(actionId);
    this.domain.retainDisputes();
    this.invalidate();
  }

  private permitsReceipt(receipt: Receipt): boolean {
    const unsafe = this.unsafeAt;
    return !unsafe || BigInt(receipt.financialRevision) > BigInt(unsafe.financialRevision) ||
      (receipt.financialRevision === unsafe.financialRevision && receipt.rootDigest === unsafe.rootDigest);
  }

  markUnsafe(receipt: Receipt): void {
    if (!this.permitsReceipt(receipt)) return;
    if (!this.unsafeAt) this.invalidate();
    this.unsafeAt = receipt;
  }

  observe(receipt: Receipt, unsafe: boolean, recorded: (actionId: string) => boolean): void {
    if (!this.permitsReceipt(receipt)) return;
    if (unsafe) this.markUnsafe(receipt);
    else this.unsafeAt = undefined;
    for (const actionId of this.pending) if (recorded(actionId)) this.pending.delete(actionId);
  }

  isCurrent(revision: string, digest: string, diagnostic = false): boolean {
    return !this.hasPendingDispute && this.domain.isCurrent(revision, digest) &&
      (!this.unsafeAt || (diagnostic && this.permitsReceipt({ financialRevision: revision, rootDigest: digest })));
  }
}

/** Bounded process-local read fencing for one independently enrolled financial root.
 * Live sessions/views retain ordinary entries. Unresolved disputes and receipt conflicts
 * retain their enrollment across session closure and PM eviction.
 */
export class ProtectedPortfolioContinuity {
  private static readonly enrollments = new Map<string, WeakRef<ProtectedPortfolioContinuity>>();
  private static readonly disputes = new Map<string, ProtectedPortfolioContinuity>();
  private static trackingLost = false;
  private readonly accounts = new Map<string, ProtectedPortfolioAccount>();
  // Decoding bounds the revision by the retained actions, blocks and recovery events.
  private readonly decodedDigests = new Map<string, string>();
  private verifiedReleases = new Map<string, string>();
  private receipt?: Receipt;
  private conflict = false;

  private constructor(private readonly key: string, accountKeys: readonly string[]) {
    for (const accountKey of accountKeys) this.accounts.set(accountKey, new ProtectedPortfolioAccount(this));
  }

  static forEnrollment(anchor: string, generation: string, accountKeys: readonly string[]): ProtectedPortfolioContinuity | undefined {
    const key = JSON.stringify([anchor, generation]);
    const accounts = new Set(accountKeys);
    const existing = this.disputes.get(key) ?? this.enrollments.get(key)?.deref();
    if (existing && accounts.size === existing.accounts.size && [...accounts].every(account => existing.accounts.has(account)))
      return existing;
    for (const [identity, entry] of this.enrollments) {
      if (!this.disputes.has(identity) && !entry.deref()) this.enrollments.delete(identity);
    }
    const reason = existing || !accounts.size || accounts.size > MAX_SCOPES ? "account_membership" :
      this.trackingLost ? "untracked_observation" : this.enrollments.size >= MAX_SCOPES ? "capacity" : undefined;
    if (reason) {
      logger.debug({ reason, registrations: this.enrollments.size, retained: this.disputes.size }, "Protected portfolio registration refused");
      return undefined;
    }
    const continuity = new ProtectedPortfolioContinuity(key, [...accounts]);
    this.enrollments.set(key, new WeakRef(continuity));
    return continuity;
  }

  static noteUntrackedObservation(): void {
    if (this.trackingLost) return;
    // Financial inspection and recovery can proceed without a portfolio capability.
    // Reclaiming RAM cannot prove that such an observation missed no dispute.
    this.trackingLost = true;
    logger.warn({ registrations: this.enrollments.size, retained: this.disputes.size }, "Protected portfolio tracking unavailable");
  }

  account(accountKey: string): ProtectedPortfolioAccount | undefined {
    return this.accounts.get(accountKey);
  }

  invalidate(): void {
    for (const account of this.accounts.values()) account.invalidate();
  }

  captureInvalidation(): (accountKey?: string) => void {
    const accounts = [...this.accounts].map(([key, account]) => ({ key, account, validity: account.validity }));
    return (accountKey) => {
      for (const { key, account, validity } of accounts) {
        if (accountKey === undefined || accountKey === key) account.invalidate(validity);
      }
    };
  }

  retainDisputes(): void {
    ProtectedPortfolioContinuity.disputes.set(this.key, this);
  }

  markConflict(): void {
    this.conflict = true;
    this.retainDisputes();
    this.invalidate();
  }

  isCurrent(revision: string, digest: string): boolean {
    return !this.conflict && this.receipt?.financialRevision === revision && this.receipt.rootDigest === digest;
  }

  observe(receipt: Receipt, state: FinancialState, pendingReleases: readonly string[] = []): void {
    if (!this.acceptDecoded(receipt)) return;
    this.receipt = receipt;
    this.checkAccounts(receipt, state, pendingReleases);
    if (![...this.accounts.values()].some(account => account.hasPendingDispute))
      ProtectedPortfolioContinuity.disputes.delete(this.key);
  }

  inspectSafety(receipt: Receipt, state: FinancialState): void {
    if (this.acceptDecoded(receipt)) this.checkAccounts(receipt, state);
  }

  markAccountUnsafe(receipt: Receipt, accountKey: string): void {
    if (this.acceptDecoded(receipt)) this.account(accountKey)?.markUnsafe(receipt);
  }

  private acceptDecoded(receipt: Receipt): boolean {
    if (this.conflict) return false;
    const previous = this.decodedDigests.get(receipt.financialRevision);
    if (previous !== undefined && previous !== receipt.rootDigest) {
      this.markConflict();
      return false;
    }
    this.decodedDigests.set(receipt.financialRevision, receipt.rootDigest);
    return !this.receipt || BigInt(receipt.financialRevision) >= BigInt(this.receipt.financialRevision);
  }

  private checkAccounts(receipt: Receipt, state: FinancialState, pendingReleases?: readonly string[]): void {
    const orders = Object.values(state.actions);
    const book = state.recovery;
    const confirmedReleases = pendingReleases && new Map<string, string>();
    for (const [key, account] of this.accounts) {
      const retained = orders.filter(order => order.accountKey === key);
      const dispute = (id: string) => !!book && hasPreparedAbortDispute(book, key, id);
      let unsafe = !!state.blocks[key];
      for (const order of retained) {
        const id = order.intent.action.actionId;
        const view = book?.orders[id];
        if (order.unknown || view?.block || dispute(id)) unsafe = true;
        if (order.settledBefore && !order.attempt && view?.terminal) {
          if (!view.released) unsafe = true;
          else {
            // Both independent witnesses bind these exact bytes, under this enrollment's generation.
            const evidence = orderDigest(encodeRecord([order, view.completion]));
            const confirmed = pendingReleases ? !pendingReleases.includes(id) : this.verifiedReleases.get(id) === evidence;
            if (confirmed) confirmedReleases?.set(id, evidence);
            else unsafe = true;
          }
        }
      }
      if (pendingReleases) account.observe(receipt, unsafe, dispute);
      else if (unsafe) account.markUnsafe(receipt);
    }
    if (confirmedReleases) this.verifiedReleases = confirmedReleases;
  }
}
