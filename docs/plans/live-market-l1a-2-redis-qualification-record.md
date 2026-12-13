# L1A-2 Redis qualification record

## 2026-12-13 follow-up

The follow-up reviewed PR #1075 at `a1a3d8230a4935125ac95cf397a9e758470a5441` against current `dev` at `bd0d7cac8b9e8417982770a16acb746a5e55d896`. JavaScript syntax checks and `git diff --check` passed for the tooling committed at `b819f9e733a83e377ab9ed29f27705d06ba3c2b4`. That tooling commit had a clean worktree after commit. No runtime-tested tooling SHA, approved qualification target, executable digest or recovery digest was established. The earlier no-testing instruction remains in effect.

## Historical verification

The earlier review examined `ea9d35de8d8204cd22366d8794bc745197fc7396`, with syntax and diff checks reported at `a1a3d8230a4935125ac95cf397a9e758470a5441`. The reported 53 backend codec tests, 29 producer tests, focused TypeScript check and producer build apply to codec head `987d83c744d5c312f30cce0dec50ed1d0dcd28ee`. The backend build diagnostics and producer UUID lockfile mismatch reported at that head were not rerun. Historical managed WSL2 Redis 8.0.5 audits used a different target and revision.

| V1.3 check | Result | Evidence still due on the approved disposable target |
|---|---|---|
| Modern server and ACL | Unknown | Run both package audits and `audit-authority`. Record the approved artifact, exact version, matching primary and selected DB, authentication, and command and key permissions. |
| Persistence and capacity | Unknown | Record the persistent volume identity, writeability, free disk and memory headroom, and the AOF and eviction settings. |
| Crash recovery | Unknown | Run the approved executable or manifest command. Record matching before/after digests, the changed run ID and restored pending entries. |
| Uncertain durability | Unknown | Run both `--simulate-insufficient-fsync` and `--disconnect-before-fsync`. Record their distinct rejection results. |
| Cross-service transport | Unknown | Run `produce` and `consume` against the same audited identity. Record authentication on both consume connections, exact reclaim and ACK, and wrong-route, wrong-DB and timeout results. |
| Provider compatibility | Unknown | Run the focused fixture and existing setup regression files. Record setup, start, reinstall, occupied-port and version rejection, config preservation and unrelated-listener results on the intended provider. |
| Cutover | Outside this approval | Separate operator approval and reconciliation are required for any cutover. |

Use the exact transport, ACL, and crash commands in the [Redis runbook](../redis.md#qualify-a-disposable-redis-target). The unrun Node fixtures are `node --test setup/test/redis-qualification.test.js setup/test/redis-startup.test.js setup/test/redis-stage.test.js`. A crash result on a private temporary filesystem applies only to the build and storage exercised. The next gate is Q1 verification on the approved target. Atomic ownership, the durable writer and event admission require both Q1 acceptance and the prerequisite merge of PR #1075. `protectedReady` remains false.
