# L1A-3 — Publisher ACL DRYRUN response handling

**Status:** proposed targeted correction, 2026-12-14. Reviewed dev `4d8fef0202c27749b60216a641c85fc9a1d0dacd` and open [PR #1092](https://github.com/Coreza-io/coreza/pull/1092) head `c496b0869346720df74b93200b6586930b192962` (base `4d8ba8827914a1b666add10ecda8d7169693678e`). Save this plan in dev; implement as a small follow-up in the existing PR #1092, after integrating current dev and this plan commit, unless maintainer explicitly chooses a separate PR. No merge authorization.

**Scope:** minimal changes, inactive isolated publisher only. No new tests/fixtures, test execution, compiler checks, builds, Redis commands, broker calls, benchmarks or deployment. Static source/diff review only. No production activation.

## 1. Problem and evidence

The ordered-source publisher currently interprets forbidden-operation ACL DRYRUN responses as errors:

- [Publisher at reviewed dev, lines 206–227](https://github.com/Coreza-io/coreza/blob/4d8fef0202c27749b60216a641c85fc9a1d0dacd/coreza-backend/market-stream-service/src/live/orderedSourcePublisher.ts#L206-L227).
- [Corrected durable writer in PR #1092, lines 429–442](https://github.com/Coreza-io/coreza/blob/c496b0869346720df74b93200b6586930b192962/coreza-backend/src/live/redis/durableOwnershipWriter.ts#L429-L442).
- [Redis 7.4.12 ACL DRYRUN implementation](https://github.com/redis/redis/blob/7.4.12/src/acl.c#L3108-L3136): denied permissions return a bulk string via addReplyBulkSds; unknown user/command and wrong arity return errors. [Verbose denial format](https://github.com/redis/redis/blob/7.4.12/src/acl.c#L2736-L2746).
- [B2 corrective implementation record](live-market-l1b-2-broker-reconciliation-and-fill-reliability.md), [A3 plan](live-market-l1a-3-ordered-recovery-and-source-retention.md) and [PR1092 correction plan](live-market-l1b-2-pr1092-review-fixes.md).

The publisher's current forbidden check expects a non-null error with an ERR prefix. A legitimate restriction instead produces a successful pipeline tuple containing a denial string, so the publisher refuses to open. Conversely a probe error must never be accepted as proof of denied permission. The old predicate is not a reliable qualification gate. This is a pre-existing A3 issue, not a new B2 regression; source-confirmed, not reproduced at runtime.

## 2. Minimal implementation

Only required runtime file: `coreza-backend/market-stream-service/src/live/orderedSourcePublisher.ts`, existing opening permission pipeline at lines 206–227. Match the corrected writer's verified Redis 7.4.12 response semantics, without importing backend writer code into the market service or creating a new shared abstraction for this small check.

1. Keep the current required and forbidden command arrays, trusted principal, scope keys, pipeline order and expected number of replies unchanged. Do not change ACL configuration, grant permissions or issue actual probed commands.
2. Keep required operations strict: each corresponding tuple must have no error and exactly the string OK.
3. For every forbidden operation, require no error, a string reply, the exact approved principal prefix and a recognized verbose command-denial or key-denial suffix. Reject OK, actual errors, unknown/malformed responses, missing or extra replies and incorrect principal. Do not accept a generic substring such as "permission", or treat arbitrary error text as successful denial.
4. Suggested surgical replacement of the existing condition (adapt to local TypeScript style; no new dependency):

```ts
const prefix = `User ${principal} has no permissions to `;
if (!replies || replies.length !== required.length + forbidden.length ||
    replies.slice(0, required.length).some(([error, result]) => error || result !== "OK") ||
    replies.slice(required.length).some(([error, result]) =>
      error || typeof result !== "string" || !result.startsWith(prefix) ||
      !/^(?:run the '[^\r\n]+' command|access the '[^\r\n]+' key)$/.test(result.slice(prefix.length)))) {
  throw new Error("Ordered publisher permissions unverified");
}
```

5. Preserve the current fail-closed catch/pause/disconnect, opening deadline, same physical socket, target/authentication checks, readClock/withinGrant checks, independent authorization callback and journal binding. Qualification must still occur before attempted=true, authorize(identity) and authorized=true. A rejected probe must not consume publisher session approval or enable append. Do not add a reconnect/retry or weaker fallback. Do not log raw ACL responses, principal details or credentials.
6. In existing A3/B2 implementation record, note this targeted change and its static-only verification; close the documented publisher reply-format gap in source, not runtime acceptance. Do not change unrelated B2 logic, storage formats, lease budgets, command lists or active publisher paths.

## 3. Static acceptance checklist

The following is a source-level expected behavior matrix, **not tests to write or execute**.

| Pipeline response | Required probe | Forbidden probe |
|---|---|---|
| No error, exact OK | Accept | Reject |
| No error, recognized command denial for approved principal | Reject | Accept |
| No error, recognized key denial for approved principal | Reject | Accept |
| Actual error (including missing user, unknown command, wrong arity, connection failure) | Reject | Reject |
| Wrong principal, unexpected string, non-string or null | Reject | Reject |
| Missing/extra replies or failed pipeline | Reject opening | Reject opening |

Inspect predicate grouping, exact principal and suffix validation, unchanged reply count and array slicing, failure path and ordering of authorization. Compare to corrected writer in #1092 and the pinned Redis source. Confirm no publisher permission broadening or new probe execution. Report actual source/diff checks; do not claim runtime verification or executed git checks without evidence.

## 4. Non-goals and deferred verification

No broader ACL inventory redesign, publisher grant renewal, storage/financial changes, module extraction, new dependencies or configuration changes. Leave full Redis ACL/key/role qualification, actual ioredis response behavior on the approved artifact, F3/F4/F6, D1/D2, integrated A2/A3/B1/B2 acceptance and Q1 deployment qualification open. The parser fix is necessary, not proof of least privilege or readiness. Preserve protectedReady=false and all existing order/recovery/ACK/retention gates.

Rollback unused inactive code only; never reset publisher grants, journal or source evidence. Do not restore a permissive fallback. After static review, proceed to L1C-1 under maintainer direction.

## 5. Planning record

Reviewed current dev and PR1092 metadata, actual publisher opening logic, corrected writer, B2 implementation record and previously source-verified Redis 7.4.12 reply contract. Consulted root AGENTS.md, planning-and-task-breakdown, redis-core, security-audit and karpathy-guidelines. Selected local predicate correction rather than shared helper or cross-package refactor; suggested existing PR1092 as implementation target. This is documentation only, no source modification, tests, build, Redis/broker operation, benchmark, deployment or PR merge. Runtime qualification remains outstanding.
