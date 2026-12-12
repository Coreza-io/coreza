# Live tick latency

Set the existing `LOG_LEVEL=debug` in the API and market-stream service, then restart
both. This enables application logging and latency diagnostics together; there is
no separate timing-enable setting. Metrics use the existing Prometheus scrape
endpoints. Unset/non-debug log levels keep both logging and timing observations off;
collection adds no broker API calls. Optional clock verification adds periodic
Redis `TIME` probes on dedicated connections outside the event execution path;
these probes do not run with `LOG_LEVEL=silent`. One correlation generation is
allocated per gateway, alongside the existing sequence/domain.

## Measurements

Latency histogram units are seconds. Local elapsed times use `performance.now()`.
The new metric families have sub-millisecond/millisecond buckets and bounded
labels; existing metric names, bucket layouts and cumulative node timing remain
unchanged. Do not interpret existing cumulative node averages as one tick's time.

| Metric | Boundary |
| --- | --- |
| `coreza_live_ingress_seconds` | Gateway handler entry to estimated stream append; aggregated bars start at close eligibility |
| `coreza_live_queue_delay_seconds` | Estimated stream append to execution start, including batch wait and admission/run creation |
| `coreza_live_execution_seconds` | Before reset/preload to engine completion, including awaited indicator flush; excludes outcome write and ACK |
| `coreza_order_submit_http_seconds` | Each broker submission request invocation to response/error; excludes enrichment |
| `coreza_order_http_role_seconds` | Each settled order HTTP request by broker, operation, environment, role and outcome |
| `coreza_order_pre_submit_seconds` | Broker operation start to the first submission attempt in each invocation |
| `coreza_live_runner_cycle_seconds` | Event processing/admission through finalization/ACK or another disposition |
| `coreza_live_receipt_to_decision_seconds` | Gateway receipt (bar eligibility for aggregated bars) to engine completion |
| `coreza_live_receipt_to_submit_seconds` | Gateway receipt (bar eligibility for aggregated bars) to the first submission attempt |
| `coreza_live_signal_to_submit_seconds` | Execution start to the first submission attempt |
| `coreza_live_stream_to_read_seconds` | Estimated Redis stream append to batch receipt for entries the runner handles, with `new` and `reclaimed` samples |
| `coreza_live_receipt_to_order_decision_seconds` | Gateway receipt (bar eligibility for aggregated bars) to the order node selecting an intent cache write after its idempotency lookup |
| `coreza_live_order_decision_to_submit_seconds` | That selection to the first submission attempt within each broker invocation |
| `coreza_live_runner_by_order_path_seconds` | Runner cycle by provider, event kind, dynamic engine, disposition and observed order path |
| `coreza_live_history_publish_delay_seconds` | Stored run `completed_at` timestamp, assigned before the terminal Redis write, to a successful SQL upsert response for stream runs |
| `coreza_live_indicator_dirty_keys` | Count of dirty indicator keys at each flush attempt, including empty attempts |

`coreza_live_stage_seconds` separates subscriber queue wait,
XADD round trip, stream read, batch parsing/wait, run creation/admission, node work,
result building, immediate indicator writes, indicator serialization/flush/write,
outcome write, ACK and SQL upsert for batches containing stream runs. These stages
can overlap or nest, so keep their percentiles separate. Stream-read time includes
idle blocking and error backoff. Include stream reads and batch parsing alongside
runner-cycle time when interpreting sustained throughput. A run can contribute
another history-publish sample if the SQL upsert succeeds again after a cleanup retry.

Live market delivery validates workflow existence and ownership at registration,
not on each event. Re-registration refreshes that check; restart recovery also
checks `is_active` again during fresh registration validation. Workflow-scoped
control messages run in arrival order; registration/unregister I/O is serialized
per workflow. Re-registration removes previous stream routes and aggregation state.
The registration is retired on unregister, and queued work
for retired/replaced registrations is skipped. No workflow definition is used by
the subscriber during delivery, so its 60-second cache expiry no longer triggers
a database request in that path. This does not pin the backend runner's graph or
credentials. Deactivation/deletion must use the existing unregister lifecycle.

Both `place_order` and `close_position` save order-owner mappings from the broker
response. Close-position requests cannot pre-register an Alpaca-generated client
order ID, so early lifecycle updates still use the existing bounded owner retries.
Unknown/external orders retain the existing broadcast fallback; warnings now
include order IDs and lifecycle event for investigation.

For local collection with the default ports, save snapshots before and after the
same workload (PowerShell):

```powershell
curl.exe -sS http://localhost:8090/metrics -o market-before.prom
curl.exe -sS http://localhost:8000/metrics -o backend-before.prom
# Let the workflow process events, then capture again.
curl.exe -sS http://localhost:8090/metrics -o market-after.prom
curl.exe -sS http://localhost:8000/metrics -o backend-after.prom
```

Use bucket/count/sum differences across the snapshots; these are cumulative
histograms, not individual-event logs. Use configured ports if they differ.

`coreza_order_stage_seconds` reuses the existing fixed TRADE_TIMING phases,
including credentials, idempotency, ownership, broker operation and enrichment.
Its `settled` samples report elapsed phase time even when the operation later
fails. Submission histograms include failed attempts, never fake zero-duration
samples for cached/pending/rejected orders. Broker acceptance is not a fill.
Request intervals end before metric collection; first-submission observations use
the captured invocation timestamp and are emitted when that attempt settles.
Current order adapters use generic POST/DELETE submission paths; transport
wrapping also covers custom operations and Axios instances created through it.
Within an order operation, mutating HTTP calls in `brokerOperation` are submissions;
read-only calls and the separate enrichment phase are excluded. Audit/tag any
future custom adapter with different request semantics before relying on this
classification. Request sums and operation wall times remain distinct.
`coreza_order_http_requests_total` counts the same requests as the role histogram.
Binance Spot close explicitly labels its exchange-info read `instrument_metadata`,
account read `account_balance`, and submission `order_submit`. A failed preparation
that never dispatches an order produces no pre-submit or submission sample.
The Binance close preparation samples are published after the broker invocation
settles, keeping the new histogram and counter updates out of its pre-submit interval.
Sampled runner traces include up to 16 broker requests across invocations. Add
`operationStartedMs` (relative to runner start) to `requestOffsetMs` (relative to
broker invocation start) to locate a request on the runner timeline. Request
duration and wall time can overlap. `LIVE_TIMING_SLOW_ORDER_MS` optionally logs slow
broker invocations at most once per second per backend process and defaults to zero.
HTTP/phase measurements also cover manual orders and child invocations without
runner timing context. Signal/receipt-to-submit requires that context; distributed
children do not automatically share their parent's first-submission observation.
The order decision boundary measures the broker node's cache-write selection.
The earlier strategy signal and any separate portfolio or risk decision have
their own execution boundaries. The runner groups events as `submitted` when it
observes a broker request, `order_node` when it observes an order node without a
request, and `unobserved` when neither was visible in its context. The order
counter's `unknown` disposition counts the broker's existing reconciliation result.

`coreza_live_events_total` exposes delivery, append, runner, outcome-write, ACK
and order dispositions. `coreza_live_ingress_queue_events` counts waiting live
tasks, not promise-chain keys. Use the API's existing default process/event-loop
metrics alongside these distributions. Counters describe observed handling;
they do not prove lossless delivery through Pub/Sub or stream trimming.
Runner-cycle outcomes distinguish admission-command, outcome-write and ACK errors
from successful completion; execution outcomes remain the engine's own result.
Queue/admission samples use captured execution-start timestamps and are emitted
after execution settles, without counting collector work in those boundaries.
Outcome writes report `command_error` for incomplete terminal Redis pipelines.
Successful Redis command replies describe write completion. A durability guarantee
requires a separately defined persistence and failover policy.

Set `LIVE_TIMING_TRACE_SAMPLE_RATE` in the API to a fraction such as `0.01` to
sample runner traces while debug logging is enabled. It defaults to `0`. Keep
the logs private. Each trace includes activation, run and stream entry IDs,
selected epoch times and monotonic stage offsets from runner start. It carries
no order or event payload. `brokerOrder` contains offsets from a single invocation.
It describes the first invocation that attempted a submission, or one observed
cache-write decision when the event had no submission attempt. Compare
epoch timestamps across processes only after verifying the clocks.

## Clock estimates

Before setting `LIVE_TIMING_CLOCKS_VERIFIED=true` in either service, compare each
gateway, runner and sync-worker host clock and Redis `TIME` to the same synchronized
reference. Record UTC, host and Redis topology, Redis database, offset, round-trip
time and uncertainty. Confirm both services use the intended stream database.
Restart the services with the opt-in only after those checks.

Each opted-in process probes its stream Redis on startup and every 30 seconds
by default. `LIVE_TIMING_CLOCK_CHECK_MS` controls the interval and
`LIVE_TIMING_CLOCK_EXPIRY_MS` controls the verification lifetime.
The backend checks queue Redis and the market-stream service checks cache Redis.
Each probe uses a dedicated connection to the configured stream Redis. A failed
or timed-out request disconnects that probe so the next check can start fresh.
`LIVE_TIMING_CLOCK_MAX_ERROR_MS` defaults to 5 ms and accepts 1–1000 ms. The probe
requires absolute offset plus half the round-trip time and a 1 ms clock-resolution
allowance to fit the bound. Local wall-clock drift consumes the remaining bound
between checks. A timeout, disconnect, clock step, out-of-tolerance
probe, or expiry after 90 seconds by default suspends cross-clock observations
until a successful probe. Inspect `coreza_live_clock_probes_total` for outcomes.
The local probe checks the process against Redis. Keep the common-reference
verification current for all hosts before comparing their timestamps.
Gateway receipt and run publication estimates also require a healthy-clock marker
from the timestamp producer. Older events or run records without that marker can
still contribute to local timing. Redis stream-ID time is a millisecond estimate
that can be distorted by rollback or prior future IDs. Never use these
estimates to substantiate improvements smaller than the measured uncertainty.

`coreza_live_clock_samples_total` distinguishes `unverified`, `missing`, `invalid`
and `approximate` samples. Negative/non-finite durations are excluded and counted,
not clamped. Legacy events without metadata still have local execution/cycle
measurements. Provider timestamps are not treated as receipt times or feed age.
Aggregated bars retain gateway provenance and carry a separate close-eligibility
timestamp; their intentional accumulation interval is not raw-tick ingress.

## Matched event accounting

Use one isolated synthetic fixture, one activation and one stream generation per
capture. Pin the revision, topology, configuration and fixture inputs. Record
offered fixture IDs and map them to stream entry IDs from `XRANGE`. At the before
and drained after boundaries, capture `XPENDING` and `XINFO GROUPS`; use the
group's last-delivered ID and `XRANGE` to record unread entries. Keep the fixture
small enough to retain all IDs and enable trace sampling at `1.0` only for that
isolated capture. The sampled runner trace records the read path, terminal Redis
write result, and exact ACK result. Use SQL history to distinguish confirmed
publication from a run still awaiting publication.

Save before and after Prometheus snapshots from both services along with the
manifest. For example, use a fresh output directory for each capture and
substitute the configured metrics URLs.

```sh
node coreza-backend/scripts/capture-live-metrics.cjs before http://localhost:8000/metrics http://localhost:8090/metrics
```

Compare histogram and counter deltas only within the same process
lifetime (`coreza_process_start_time_seconds`), and check for counter resets.
Repeat matched workloads on pinned revisions and keep order mixes, offered rates,
history settings and provider latency comparable. Report sample counts and clock
uncertainty with percentile results.

Run `node coreza-backend/scripts/reconcile-live-events.cjs manifest.json` on the
private capture. Provide `activationId` and an operator-assigned
`streamGeneration`. Use `appended` rows with `fixtureId` and `entryId` and include
these arrays, using empty arrays for observed empty stages.

- Fixture IDs in `offered`, `enqueued`, `retired` and `deliveryFailed`.
- Stream entry IDs in `pendingBefore`, `unreadBefore`, `pendingAfter`,
  `unreadAfter`, `read`, `reclaimed`, `outcomes`, `invalid`, `duplicates`,
  `acked`, `published` and `awaitingPublication`.

Record `acked` for successful ACK replies and `outcomes` for recorded terminal
outcomes (`outcomeRecorded: true`). Include each terminal-outcome and successful
ACK observation in those two arrays so the helper can detect repeats. Multiple
read/reclaim attempts for the same entry are allowed. Use `retired` and
`deliveryFailed` for final dispositions without an append. Record duplicates,
invalid events and pending publication only when there is evidence for the
disposition. Each `pendingAfter` entry must have delivery evidence (`read`,
`reclaimed` or `pendingBefore`). Each `published` or `awaitingPublication` entry
must have recorded-outcome evidence in `outcomes`; for carried-in pending entries,
include an already recorded outcome once if supported by pre-capture evidence.
Do not include publication for entries ACKed before the capture that are outside
its entry universe. The helper reports unmatched IDs, missing delivery/outcome
evidence, repeats and conflicting dispositions and exits nonzero for discrepancies.
This accounts for evidence within the capture.
Durability and safe replay require the separate L1 validation.

## Scope and rollout

This is the plan's measurement/low-risk first slice. Debug argument construction
is guarded, disabled order diagnostics reuse a no-op observer, and live indicator
and rolling-window keys use activation `executionId`, while per-event `runId`
continues to identify history/orders. Runtime context updates preserve both.
Rolling-window result objects are reset per event even while backing state and
key caches persist, so a later tick cannot mutate a retained prior-event output.

Strategy ordering, manual/backtest state policy, credential TTL/refresh,
stream topology/retention, order intent, outcome recording, ACK and indicator
flush scheduling are unchanged. Existing outcome-write failure handling and
indicator dirty-key clearing after command-level pipeline errors are unchanged;
metrics expose those failures rather than claiming checkpoint coverage.
Run-creation pipeline command errors are likewise reported without changing the
existing admission policy. Failed result building and indicator serialization
attempts retain their own elapsed samples. Unknown event-kind metadata is mapped
to a bounded `other` label without coercing objects.

Before enabling collection, confirm that the stream producer's cache Redis and
the runner's queue Redis resolve to the intended same Redis database. This PR
does not migrate streams or change their retention.

Before further optimization, compare telemetry off/on with the same revision,
hardware and independent offered load. Record p50/p95/p99, event counts, sustained
completion rate, backlog age, Redis RTT/bytes and CPU/GC. Include warm/cold paths,
multiple workflows, order/non-order events, bursts, background work and cache
expiry windows longer than five minutes. No performance savings are assumed.
Activation definition/credential pinning follows the separate lifecycle plan;
graph storage changes, deferred reporting and background indicator checkpoints
remain gated on measured benefit and their reader/recovery contracts.
