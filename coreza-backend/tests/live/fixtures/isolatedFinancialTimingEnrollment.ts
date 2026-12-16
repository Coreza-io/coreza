import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ISOLATED_FINANCIAL_TIMING, ISOLATED_FINANCIAL_MAX_AGE_MS, orderedSourceKeys } from "../../../market-stream-service/ordered-source.cjs";
import { orderAccountKey, orderDigest } from "../../../src/live/orderIdentity";
import type { SourceBinding } from "../../../src/live/eventLedger";
import { activationRootKey, prepareActivationBootstrap } from "../../../src/live/redis/activationBootstrap";
import { readInitialCheckpointBinding } from "../../../src/live/redis/inlineRecords";
import type { IsolatedOwnershipManifest } from "../../../src/live/redis/isolatedOwnershipJournal";
import { outcomeBootstrapCheckpoint } from "../../../src/live/redis/outcomeLedger";

// Real manifest/checkpoint codecs; no SQL, broker credentials, or mocked journal.
export function financialTimingEnrollment(marked = true, sharedSource?: SourceBinding) {
  const activation = { tenantId: sharedSource?.provenance.activation.tenantId ?? randomUUID(),
    workflowId: randomUUID(), reportingActivationId: randomUUID(),
    workflowVersionId: randomUUID(), graphRevision: "1" };
  const root = activationRootKey(activation);
  assert.ok(root);
  const generation = randomUUID();
  const keys = orderedSourceKeys(root, generation);
  const consumer = randomUUID();
  const source: SourceBinding = {
    provenance: { activation, generation, streamKey: keys.stream, consumerGroup: "timing-fixture" },
    authority: sharedSource?.authority ?? { epoch: randomUUID(), database: 0 },
  };
  const checkpoint = outcomeBootstrapCheckpoint();
  const { version, byteLength, digest } = checkpoint.state;
  const initialCheckpoint = readInitialCheckpointBinding({ stateRevision: checkpoint.stateRevision,
    variableRevision: checkpoint.variableRevision, appliedThrough: null, state: { version, byteLength, digest } });
  assert.ok(initialCheckpoint);
  const evidence = { source, evidenceRef: randomUUID(), initialCheckpoint };
  const bootstrap = prepareActivationBootstrap({ kind: "new_scope", ...evidence }, checkpoint);
  assert.ok(bootstrap);
  const account = { broker: "synthetic", environment: "isolated", accountId: "timing-fixture" };
  const quota = 2 * 1024 * 1024;
  const manifest: IsolatedOwnershipManifest = {
    journalId: randomUUID(), authorityEpoch: source.authority.epoch, database: source.authority.database,
    authorityBudgetBytes: 3 * 1024 * 1024, tenantBudgetBytes: 3 * 1024 * 1024,
    scopes: [{ quotaBytes: quota, evidence, admission: {
      kind: "ordered_synthetic_v2", registrationRef: randomUUID(), groupStart: "0-0",
      producerSession: randomUUID(), consumers: [consumer], maxEntries: 4, sourceBudgetBytes: 256 * 1024,
      maxAgeMs: ISOLATED_FINANCIAL_MAX_AGE_MS, ...(marked ? { timingProfile: ISOLATED_FINANCIAL_TIMING } : {}),
    } }],
    financial: { version: 2, domainId: randomUUID(), quotaBytes: 256 * 1024,
      initialEvidence: orderDigest("synthetic-financial-timing-fixture"), reconciliationGeneration: randomUUID(),
      isolation: "exclusive_synthetic", accounts: [{ account, readiness: "reconciled", coexistence: "single_tenant",
        routes: [{ route: "fixture", version: "v1" }],
        balances: [{ asset: "USD", total: "10000", external: "0", spendable: "10000" },
          { asset: "TEST", total: "0", external: "0", spendable: "0" }],
        instruments: [{ instrument: "TESTUSD", venue: "fixture", base: "TEST", quote: "USD",
          quantityScale: 4, priceScale: 2, quoteFeeCap: "0" }],
      }], allocations: [{ activationRoot: root, accountKey: orderAccountKey(account),
        owned: [{ asset: "USD", quantity: "10000" }], slots: [{ nodeId: "broker", invocationPath: [], effectSlot: 0 }] }],
    },
  };
  return { manifest, source, root, keys, consumer, quota, bootstrap: bootstrap.record, evidence };
}
