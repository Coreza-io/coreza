const { readFileSync } = require("node:fs");

const [manifestPath] = process.argv.slice(2);
if (!manifestPath) {
  console.error("Usage: node coreza-backend/scripts/reconcile-live-events.cjs <manifest.json>");
  process.exit(2);
}

const capture = JSON.parse(readFileSync(manifestPath, "utf8"));
if (!capture.activationId || !capture.streamGeneration) {
  throw new Error("The manifest must identify one activation and one stream generation");
}

const ids = (name) => {
  const values = capture[name];
  if (!Array.isArray(values) || values.some(id => typeof id !== "string" || !id)) {
    throw new Error(`Expected an array of IDs for ${name}`);
  }
  return new Set(values);
};
const offered = ids("offered");
const enqueued = ids("enqueued");
const retired = ids("retired");
const deliveryFailed = ids("deliveryFailed");
const pendingBefore = ids("pendingBefore");
const unreadBefore = ids("unreadBefore");
const pendingAfter = ids("pendingAfter");
const unreadAfter = ids("unreadAfter");
const read = ids("read");
const reclaimed = ids("reclaimed");
const outcomes = ids("outcomes");
const invalid = ids("invalid");
const duplicates = ids("duplicates");
const acked = ids("acked");
const published = ids("published");
const awaitingPublication = ids("awaitingPublication");

if (!Array.isArray(capture.appended)) throw new Error("Expected an array for appended");
const entries = new Set([...pendingBefore, ...unreadBefore]);
const appendedFixtures = new Set();
const inconsistentAppends = [];
for (const { fixtureId, entryId } of capture.appended) {
  if (!offered.has(fixtureId) || !enqueued.has(fixtureId) ||
      appendedFixtures.has(fixtureId) || entries.has(entryId) || !/^\d+-\d+$/.test(entryId)) {
    inconsistentAppends.push({ fixtureId, entryId });
  }
  appendedFixtures.add(fixtureId);
  entries.add(entryId);
}

const excluding = (set, predicate) => [...set].filter(id => !predicate(id));
const publicationCovered = id => published.has(id) || awaitingPublication.has(id);
const terminal = id => outcomes.has(id) || invalid.has(id) || duplicates.has(id);
const unaccountedOffered = excluding(offered, id => appendedFixtures.has(id) || retired.has(id) || deliveryFailed.has(id));
const unknownFixtureIds = excluding(new Set([...enqueued, ...retired, ...deliveryFailed]), id => offered.has(id));
const unknownEntries = excluding(new Set([...read, ...reclaimed, ...outcomes, ...invalid, ...duplicates,
  ...acked, ...published, ...awaitingPublication, ...pendingAfter, ...unreadAfter]), id => entries.has(id));
const unaccountedEntries = excluding(entries, id => acked.has(id) || pendingAfter.has(id) || unreadAfter.has(id));
const unreadAcks = excluding(acked, id => read.has(id) || reclaimed.has(id) || pendingBefore.has(id));
const ackedWithoutDisposition = excluding(acked, terminal);
const ackedWithoutHistoryStatus = [...acked].filter(id => outcomes.has(id) && !publicationCovered(id));
const inconsistentFinalBacklog = [...acked].filter(id => pendingAfter.has(id) || unreadAfter.has(id));

const discrepancies = { inconsistentAppends, unaccountedOffered, unknownFixtureIds, unknownEntries,
  unaccountedEntries, unreadAcks, ackedWithoutDisposition, ackedWithoutHistoryStatus, inconsistentFinalBacklog };
console.log(JSON.stringify({
  offered: offered.size,
  enqueued: enqueued.size,
  appended: capture.appended.length,
  read: read.size,
  reclaimed: reclaimed.size,
  acked: acked.size,
  pendingAfter: pendingAfter.size,
  unreadAfter: unreadAfter.size,
  awaitingPublication: awaitingPublication.size,
  discrepancies,
}, null, 2));
if (Object.values(discrepancies).some(ids => ids.length)) process.exitCode = 1;
