import { orderDigest } from "../orderIdentity";
import { MAX_SCOPES } from "./isolatedOwnershipJournal";
import type { FinancialState } from "./orderIntentState";
import { hasPreparedAbortDispute } from "./orderRecovery";
import { encodeRecord } from "./recordBytes";

type Receipt = Readonly<{ financialRevision: string; rootDigest: string }>;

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

  isCurrent(revision: string, digest: string): boolean {
    return !this.hasPendingDispute && this.domain.isCurrent(revision, digest) &&
      this.permitsReceipt({ financialRevision: revision, rootDigest: digest });
  }
}

/** Bounded process-local read fencing for one independently enrolled financial root.
 * Live sessions/views retain ordinary entries. Unresolved disputes and receipt conflicts
 * retain their enrollment across session closure and PM eviction.
 */
export class ProtectedPortfolioContinuity {
  private static readonly enrollments = new Map<string, WeakRef<ProtectedPortfolioContinuity>>();
  private static readonly disputes = new Map<string, ProtectedPortfolioContinuity>();
  private static registrationExhausted = false;
  private readonly accounts = new Map<string, ProtectedPortfolioAccount>();
  private receipt?: Receipt;
  private conflict = false;

  private constructor(private readonly key: string, accountKeys: readonly string[]) {
    for (const accountKey of accountKeys) this.accounts.set(accountKey, new ProtectedPortfolioAccount(this));
  }

  static forEnrollment(anchor: string, generation: string, accountKeys: readonly string[]): ProtectedPortfolioContinuity | undefined {
    const key = JSON.stringify([anchor, generation]);
    const existing = this.enrollments.get(key)?.deref();
    if (existing) return existing;
    if (this.registrationExhausted) return undefined;
    for (const [identity, entry] of this.enrollments) if (!entry.deref()) this.enrollments.delete(identity);
    if (this.enrollments.size >= MAX_SCOPES) {
      // Preserve existing registrations and refuse new read capabilities for
      // enrollments whose local disputes can no longer be tracked.
      this.registrationExhausted = true;
      return undefined;
    }
    const continuity = new ProtectedPortfolioContinuity(key, accountKeys);
    this.enrollments.set(key, new WeakRef(continuity));
    return continuity;
  }

  account(accountKey: string): ProtectedPortfolioAccount | undefined {
    return this.accounts.get(accountKey);
  }

  invalidate(): void {
    for (const account of this.accounts.values()) account.invalidate();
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
    if (this.conflict) return;
    if (this.receipt) {
      if (BigInt(receipt.financialRevision) < BigInt(this.receipt.financialRevision)) return;
      if (receipt.financialRevision === this.receipt.financialRevision && receipt.rootDigest !== this.receipt.rootDigest) {
        this.markConflict();
        return;
      }
    }
    this.receipt = receipt;
    this.inspectSafety(receipt, state, pendingReleases, true);
    if (![...this.accounts.values()].some(account => account.hasPendingDispute))
      ProtectedPortfolioContinuity.disputes.delete(this.key);
  }

  inspectSafety(receipt: Receipt, state: FinancialState, pendingReleases: readonly string[], verified = false): void {
    if (this.conflict || (this.receipt && BigInt(receipt.financialRevision) < BigInt(this.receipt.financialRevision))) return;
    const orders = Object.values(state.actions);
    const book = state.recovery;
    for (const [key, account] of this.accounts) {
      const retained = orders.filter(order => order.accountKey === key);
      const dispute = (id: string) => !!book && hasPreparedAbortDispute(book, key, id);
      const unsafe = !!state.blocks[key] || retained.some(order => {
        const id = order.intent.action.actionId;
        const view = book?.orders[id];
        return !!order.unknown || !!view?.block || dispute(id) || pendingReleases.includes(id) ||
          (!!order.settledBefore && !order.attempt && !!view?.terminal && !view.released);
      });
      if (verified) account.observe(receipt, unsafe, dispute);
      else if (unsafe) account.markUnsafe(receipt);
    }
  }
}
