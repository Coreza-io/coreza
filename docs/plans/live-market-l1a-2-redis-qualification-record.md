# L1A-2 Redis qualification record

## 2026-12-13 review fixes

Reviewed the findings at `301765c1cd521a320031e0717d4b6310fc4a7d0b` using `dev` at `c7b2d6a485bf4d8c3305af26ad6427c86605e760`. The tests below exercised clean implementation commit `b0fe4923f833872b52040057ef8c62c50a8b4465`, before this evidence entry. The Linux sandbox used a disposable standalone Redis 7.4.12 built from the upstream release source. The source archive SHA-256 was `324ab63d55c607639b419f547b213c62ae39ff50e09870e450a11c272567b84f` and the executable SHA-256 was `ebfd00d0159f641d1f433849cda629882300da8f8bb4fa4c399231a7357c712c`.

| Check | Result |
|---|---|
| `node --test setup/test/redis-qualification.test.js setup/test/redis-startup.test.js setup/test/redis-stage.test.js` with the private test route | 25 passed, including both authenticated package routes and wrong-primary, wrong-selected-DB and duplicate-consume rejection. The Windows process-owner test skipped on Linux. The new symlink fixture failed on the reviewed head and passed with the fix. |
| `audit-authority` with the verified disposable DB and synthetic root, stream and group | Minimum capabilities and permissions verified for the disposable test user. The intended authority principal still needs its own check. |
| Redis command trace during one produce and consume cycle | The baseline issued `XREADGROUP` separately. The fixed CLI executed it inside the same Lua script that checked the stream and created the group. |
| Recovery commands from the runbook, using the private Unix socket | Abrupt restart recovered exact records, stream and pending state, with a changed run ID and `[1, 0]` confirmation. Before and after payload digests both matched `b918a57bc3e6c081a364b76f6f939e8d213391c7f0082c431cbc5cf33d6e08c9`. The simulated fsync and real client disconnect modes reported `simulated_insufficient_local_fsync` and `closed_connection` respectively. |
| Cleanup identity-loss fixture | A test shim withdrew executable identity at cleanup for the owned child. The baseline emitted `failed` and exited zero. The fixed CLI emitted `failed` and exited one. |
| Authenticated Compose runbook | The documented files started in a fresh project on official Redis 7.4.12 Alpine image digest `sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe`. Authenticated PING and anonymous NOAUTH passed, and the AOF and eviction settings matched the runbook. |
| TypeScript and codec checks | 53 backend and 29 producer Jest tests passed using the available backend Jest runner and producer ts-jest transformer. The backend focused strict type check and producer TypeScript build passed. The full backend `tsc --noEmit` check exited zero on both the reviewed and fixed commits with the same available dependencies. The preinstalled producer Jest runner could not load its nested `debug` package. |

These results cover the disposable Linux sandbox and the Compose startup example. The intended provider, least-privilege authority ACLs, intended persistent volume and capacity, provider reinstall, macOS and managed WSL2 execution, TLS, and Windows process ownership remain unverified. Q1/V1.3 still requires separately recorded evidence on the approved integration target.

## 2026-12-13 follow-up

The follow-up reviewed PR #1075 at `a1a3d8230a4935125ac95cf397a9e758470a5441` against `dev` at `bd0d7cac8b9e8417982770a16acb746a5e55d896`. JavaScript syntax checks and `git diff --check` passed for the tooling committed at `b819f9e733a83e377ab9ed29f27705d06ba3c2b4`. That tooling commit had a clean worktree after commit. That pass recorded no runtime validation or approved target evidence.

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

Use the exact transport, ACL, and crash commands in the [Redis runbook](../redis.md#qualify-a-disposable-redis-target). Run the provider-specific checks and the Node fixtures on the intended target. A crash result on a private temporary filesystem applies only to the build and storage exercised. The next gate is Q1 verification on the approved target. Atomic ownership, the durable writer and event admission require both Q1 acceptance and the prerequisite merge of PR #1075. `protectedReady` remains false.
