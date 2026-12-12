const { readFileSync } = require("node:fs");

const [manifestPath] = process.argv.slice(2);
if (!manifestPath) {
  console.error("Usage: node coreza-backend/scripts/reconcile-live-events.cjs <manifest.json>");
  process.exit(2);
}

const capture = JSON.parse(readFileSync(manifestPath, "utf8"));
if (typeof capture.activationId !== "string" || !capture.activationId.trim() ||
    typeof capture.streamGeneration !== "string" || !capture.streamGeneration.trim()) {
  throw new Error("The manifest must identify one activation and one stream generation");
}

const isStreamId = id => typeof id === "string" && /^\d+-\d+$/.test(id);
const ids = (name, isValid = isStreamId) => {
  const values = capture[name];
  if (!Array.isArray(values) || values.some(id => !isValid(id))) {
    throw new Error(`Expected an array of IDs for ${name}`);
  }
  return new Set(values);
};
const isFixtureId = id => typeof id === "string" && !!id.trim();
const offered = ids("offered", isFixtureId);
const enqueued = ids("enqueued", isFixtureId);
const retired = ids("retired", isFixtureId);
const deliveryFailed = ids("deliveryFailed", isFixtureId);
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

if (!Array.isArray(capture.appended) || capture.appended.some(row => !row || !isFixtureId(row.fixtureId) || !isStreamId(row.entryId))) {
  throw new Error("Expected appended rows with fixtureId and Redis entryId");
}
const entries = new Set([...pendingBefore, ...unreadBefore]);
const appendedFixtures = new Set();
const inconsistentAppends = [];
for (const { fixtureId, entryId } of capture.appended) {
  if (!offered.has(fixtureId) || !enqueued.has(fixtureId) ||
      appendedFixtures.has(fixtureId) || entries.has(entryId)) {
    inconsistentAppends.push({ fixtureId, entryId });
  }
  appendedFixtures.add(fixtureId);
  entries.add(entryId);
}

const excluding = (set, predicate) => [...set].filter(id => !predicate(id));
const repeated = values => {
  const seen = new Set();
  const repetitions = new Set();
  for (const id of values) {
    if (seen.has(id)) repetitions.add(id);
    seen.add(id);
  }
  return [...repetitions];
};
const delivered = id => read.has(id) || reclaimed.has(id) || pendingBefore.has(id);
const publicationCovered = id => published.has(id) || awaitingPublication.has(id);
const terminal = id => outcomes.has(id) || invalid.has(id) || duplicates.has(id);
const unaccountedOffered = excluding(offered, id => appendedFixtures.has(id) || retired.has(id) || deliveryFailed.has(id));
const unknownFixtureIds = excluding(new Set([...enqueued, ...retired, ...deliveryFailed]), id => offered.has(id));
const unknownEntries = excluding(new Set([...read, ...reclaimed, ...outcomes, ...invalid, ...duplicates,
  ...acked, ...published, ...awaitingPublication, ...pendingAfter, ...unreadAfter]), id => entries.has(id));
const unaccountedEntries = excluding(entries, id => acked.has(id) || pendingAfter.has(id) || unreadAfter.has(id));
const conflictingFixtureDispositions = [...offered].filter(id =>
  [appendedFixtures, retired, deliveryFailed].filter(stage => stage.has(id)).length > 1);
const unreadAcks = excluding(acked, delivered);
const undeliveredDispositions = excluding(new Set([...outcomes, ...invalid, ...duplicates]), delivered);
const pendingWithoutDelivery = excluding(pendingAfter, delivered);
// Publication requires evidence of a recorded outcome, including carried-in pending entries.
const historyWithoutOutcome = excluding(new Set([...published, ...awaitingPublication]), id => outcomes.has(id));
const ackedWithoutDisposition = excluding(acked, terminal);
const ackedWithoutHistoryStatus = [...acked].filter(id => outcomes.has(id) && !publicationCovered(id));
const inconsistentStartBacklog = [...unreadBefore].filter(id => pendingBefore.has(id));
const inconsistentFinalBacklog = [...entries].filter(id =>
  (acked.has(id) && pendingAfter.has(id)) || (unreadAfter.has(id) && (delivered(id) || pendingAfter.has(id))));
const conflictingHistoryStatus = [...published].filter(id => awaitingPublication.has(id));

const discrepancies = { inconsistentAppends, unaccountedOffered, unknownFixtureIds, conflictingFixtureDispositions,
  unknownEntries, unaccountedEntries, unreadAcks, undeliveredDispositions, pendingWithoutDelivery,
  historyWithoutOutcome, ackedWithoutDisposition,
  ackedWithoutHistoryStatus, inconsistentStartBacklog, inconsistentFinalBacklog, conflictingHistoryStatus,
  repeatedOutcomes: repeated(capture.outcomes), repeatedAcks: repeated(capture.acked) };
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
