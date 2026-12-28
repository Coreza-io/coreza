# Live history qualification evidence

The implementation starts from dev `b71c1214` with the #1119 SQL pack path. All fixtures below are synthetic and run in isolation. The release gate requires measured execution and recovery on the intended platform and deployment. The codec comparison addresses archive sizing and flush policy only.

## A — Route and ownership inventory

| Route or consumer | Writer and authority | Read, recovery and retention |
| --- | --- | --- |
| Manual, webhook, scheduled and queued runs | `WorkflowExecutionService` and `jobQueueManager` own workflow job admission. `workflowWorker` writes the regular run row. | Existing run status, history and job recovery use the regular row. These routes do not enroll a live history generation. |
| Backtest journal | Backtest session owns event capture and `HistoryArchiveWorker` owns archive publication. | Existing backtest parent, chunk/detail reader, timeline, chart, exports and batch cleanup retain the backtest namespace. |
| Ordinary streaming and unlinked live mode | `WorkflowLifecycleService`, `StreamingLifecycleAdapter` and `workflowRunnerManager` start and stop `WorkflowRunner`. `redisRunStorage` records the random run ID and terminal Redis hash. The runner then acknowledges the delivery. | Ordinary `RunSyncService` processes pending hashes under the graph-reference and gate contracts. The activation stop verifies the runner marker. Unlinked history keeps its 24-hour expiration. This route lacks the protected pre-execution permit. |
| Linked inline, shadow and #1119 | The same ordinary runner owns execution. Its sync pass publishes linked SQL runs. Shadow only measures bounded copies of results. #1119 uses SQL rows, member locators and compressed SQL blocks. | `hydrateLiveResults` resolves #1119 result markers. Inline and pack publication keep their scoped cleanup. Old pending hashes remain on the ordinary worker. |
| Enrolled protected live journal | The isolated protected authority owns source admission, deterministic event and run identities, execution, financial evidence and ACK. The volume owner commits staging and confirms the terminal receipt. The archive worker publishes only the confirmed prefix. | Authenticated reads follow the SQL catalog to verified private objects. The protected worker reconciles interrupted ownership before re-opening. SQL retirement and clear keep the financial ledger. This enrollment requires the existing protected source and supported graph and order profile. |
| Live execution history and detail | `WorkflowRunRepository` and `workflow.ts` scope listing, detail, and version pin to the authenticated owner. | `useExecutionHistory` uses existing SQL and realtime paths for ordinary history. Published watermarks trigger journal updates. Signed cursors freeze the ordering boundary. Output Data uses the selected run's detail. |
| Dashboard, export and automation | Dashboard counts and recent summaries come from server-side owner-scoped roots and published generations. Export reads retain legacy SQL output with opt-in journal pagination. | `agentSystem` resolves ordinary rows and journal detail. Financial portfolio and order reporting use their existing authority and do not derive positions from archived runs. |
| Clear and physical cleanup | `WorkflowRunRepository` routes clear by owner and activation. SQL lifecycle guards protect unsettled source and archive evidence. | The tombstone hides the generation before private object removal. Backtest and ordinary history keep their own retirement paths. Graph and financial evidence follow their owning lifecycles. |

Direct `workflow_runs` readers and writers were inventoried across backend and frontend source. Additional entries are generated Supabase types, the existing workflow recovery service, and the backtest database and archive helpers. These remain scoped to their current formats.

## H — Repeatable offline measurement

From `coreza-backend` run `./node_modules/.bin/tsx scripts/live-history/qualify-codecs.ts`. It emits aggregate NDJSON only. Two traces preserve event order, graph identity, timestamps and result bytes for all representations. The sparse trace has 16 terminal outcomes over 180 seconds of virtual source time. The burst trace has 600 terminal outcomes over 10 seconds of virtual source time with a deterministic 4 MiB high-entropy fixture encoded as JSON at the tail. Both cover success, failure, cancellation and Unicode. The benchmark verifies every journal frame digest after decompression.

The sample below was collected on Linux x64, Node 24.19.0 and zlib 1.3.2.1. Sparse trace SHA-256 `77b5b5954243833f6a3b4cec4a683956b1619e4700db74615425d7e27229da66`. Burst trace SHA-256 `2b1006431178a60ee4a3c059d57864736ba3bc12b34cd93af51288196903adb5`.

| Trace | Inline row JSON | #1119 modeled RPC bytes / blocks | Local frames |
| --- | ---: | ---: | ---: |
| Sparse | 113,802 B | 11,922 B / 1 | 113,700 B |
| Burst | 9,978,006 B | 6,055,329 B / 11 | 9,976,013 B |

| Trace | Flush age | Objects | Object bytes | Catalog JSON bytes | Virtual dwell p50 / p95 / p99 | Codec p50 |
| --- | ---: | ---: | ---: | ---: | --- | ---: |
| Sparse | 1 s | 16 | 12,383 | 15,266 | 1 / 1 / 1 s | 3.0 ms |
| Sparse | 5 s | 16 | 12,383 | 15,266 | 5 / 5 / 5 s | 2.4 ms |
| Sparse | 15 s | 8 | 8,364 | 7,967 | 3 / 15 / 15 s | 3.5 ms |
| Burst | 1 s | 7 | 4,352,971 | 29,945 | 1 / 1 / 1 s | 57.7 ms |
| Burst | 5 s | 3 | 4,350,713 | 26,215 | 2 / 5 / 5 s | 162.3 ms |
| Burst | 15 s | 3 | 4,350,859 | 26,208 | 4 / 10 / 10 s | 232.1 ms |

The #1119 model uses its batching limits, shared encoding, base64 wire envelope and member rows. It batches a trace once, so its block count depends on worker cadence in a real system. The journal model runs the actual encoder and full verification, with modeled complete upload and readback byte counts. It separates virtual queue dwell from measured codec work. Its few pack samples are insufficient to establish tail latency. CPU, RSS and event-loop delay in the NDJSON reflect only this single process. A durable disk commit, Redis, network I/O, SQL WAL, hosted storage pricing, concurrent backtest interference and execution-to-ACK latency require separate runs.

For sizing, collect peak raw frame bytes per second `b`, outage allowance `t` and measured disk amplification `a` for the provider. Allocate at least `b × t × a`, plus worst-case outstanding reservations, the open stage, WAL/checkpoint and emergency margin. If verified reclaim over the same raw-byte interval is `r`, catch-up is possible only when `r > b`, and takes approximately `backlog / (r - b)`. Include upload and verified readback in request and egress accounting. The 5-second model trades less sparse dwell than the 15-second model for more objects. Keep it experimental until traces and the approved cost and latency budgets establish a production default.

## Verification gates

- Focused regression cases cover exact financial journal receipt linkage, refusal of a mismatched sequence or generation, preserved FULL bytes, Unicode, a large single frame, rejection of oversize and corruption, and uncertain ACK reconciliation in the ordinary runner. The baseline comparison uses a separate dev checkout with the same Node, dependency set and loopback placeholder settings.
- The installer manifest and the upgrade from the #1119 manifest passed the [catalog fixture](../../coreza-backend/tests/live/fixtures/liveJournalCatalog.sql) on disposable Postgres 17. The fixture exercises owner isolation, stale fencing, idempotent publication and quota, read scope, retired protected clear and cleanup claims. It uses Storage metadata and ACLs without the Storage HTTP service.
- Both modified Redis Lua scripts loaded on an isolated Redis 7.4.11 instance. Script loading checks syntax only. It does not exercise the durable permit, financial CAS or ACK protocol.
- The module-boundary validator reports the same seven failures on dev and the candidate snapshot. Six existing entries in `src/services` are outside the validator's allowlist, and `activeRetention.ts` imports the durable writer directly.
- The default build and test transform exhausted the default Node heap. The raised-heap compiler reports existing Supabase type errors and missing native and broker dependency packages in the reused workspace install. The focused Jest run uses isolated transpilation.
- This Cloud workspace reports overlayfs and tmpfs. Neither qualifies as a journal volume. The available Redis image is 7.4.11, below the 7.4.12 authority fixture minimum. A supported persistent volume, an independently approved Redis artifact, the Windows native provider and the intended paper broker destinations need independent qualification. The Docker image probe ran without networking and did not start a service.
- Release requires clean and upgrade migrations with the intended Supabase and Storage HTTP configuration, protected replay under crash and lost reply, concurrent backtest and blocking upload, browser parity, measured recovery and cost against selected budgets, and explicit selection of a verified paper destination. The available evidence does not qualify a real-money or paper deployment.
