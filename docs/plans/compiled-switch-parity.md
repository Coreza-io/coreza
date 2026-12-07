# Enable Switch in the compiled backtest VM

## Goal
Allow eligible Switch workflows to use the compiled VM without changing dynamic engine routing, trade decisions, dependency handling or execution history. Keep Loop, AIAgent, LLM and other existing exclusions unchanged.

## Findings on dev
- `coreza-backend/src/backtest/compiled/compiler.ts` excludes Switch in INELIGIBLE_NODE_NAMES, despite building a branchStringMap later.
- `compiled/vm.ts` looks up string results in that map but falls back to DEFAULT for unmatched strings. The compiler groups empty, default and fallback handles together there.
- `engine/graphRuntime.ts::selectEdges` instead routes a string to its exact handle (including empty string); an unmatched string activates nothing. Boolean results select true/false, objects containing true/false select all truthy keys, and other values select default and empty handles. The VM's generic handling is not equivalent for these cases.
- `nodes/executors/ControlFlowExecutor.ts::executeSwitchNode` delegates to ComparatorService.executeSwitch, which returns the first matching case value, or configured default (normally "fallback"). Do not change first-match semantics or introduce automatic fallback on an unconnected named output.
- Async executors are already supported; a new opcode or VM redesign is unnecessary for ordinary acyclic Switch graphs.

## Implementation
1. Establish a shared pure conditional-handle selection helper based on current GraphRuntime.selectEdges semantics. Keep dynamic routing behavior unchanged. If sharing is impractical, implement equivalent Switch-specific dispatch with parity tests; do not alter existing If semantics incidentally.
2. Compile exact sourceHandle (null/undefined normalized to empty string) to ActivationTarget[] for Switch, preserving every edge and its dependency group. Do not collapse default, fallback, empty or unknown named handles. In VM dispatch, use exact lookup for selected handles and activate no targets for unknown strings. For boolean and object results use the same handle selection rules as GraphRuntime. For other results select default and empty only. Preserve fanout and deterministic branch ordering, including joins and input-slot selection.
3. Verify actual Switch parameter resolution for literal and expression-backed cases, inputValue, case names and defaults through compileParamsToSlots. Keep unsupported templates on dynamic fallback; do not silently substitute values. Verify sync/async adapter, comparator failures and cancellation propagation.
4. Remove only "Switch" from INELIGIBLE_NODE_NAMES after parity tests pass. Keep all other eligibility checks intact, including cycles, checkDependency and continueOnError. No database migration, new settings or changes to live execution required.
5. Preserve existing capture.observe contract: exactly the nodes reached on the current symbol bar, correct result/timing/error, no stale output from previous cases. Do not change history IDs, writer batching or portfolio state.

## Tests
- Extend coreza-backend/tests/compiledVmPropagation.test.ts: named match, unconnected named result (no downstream activation), distinct default/fallback/empty handles, booleans, object truthy keys, null/number values, fanout, skipped branches, alternating results across bars.
- Add compiler-level integration tests using real ControlFlowExecutor and GraphRuntime, comparing compilePlan/runBar against WorkflowRun.executeFromEntries. Prove actual Switch eligibility rather than only handcrafted instructions. Cover first matching case among overlapping conditions, no-match configured default, ordinary expressions, unsupported template fallback, Switch followed by If and vice versa, independent forks and reconvergent branches.
- Verify failures stop the backtest consistently and partial history is captured. Compare observer node results and order where meaningful; ignore timing differences.
- Verify complete backtest parity for a deterministic multi-bar strategy with Switch routing buy/sell/hold: orders, fills, holdings, cash, equity, statistics and captured executions, with logging enabled and disabled. Test mixed Switch/Loop graphs still fall back.
- Run existing compiled adapter, VM propagation, consolidator/If parity and backend typecheck/test suite using repository scripts. Benchmark representative Switch workflow with logging on/off; record actual throughput and memory, no assumed speedup.

## Acceptance and rollout
- Eligible Switch-only acyclic workflow compiles; unsupported graphs fall back as before.
- No unmatched output silently executes a different branch.
- Compiled and dynamic results and trading side effects agree for supported cases.
- No regression to If, Loop, live execution, or execution history.
- Keep BACKTEST_EXECUTION_MODE=engine as operational fallback. Revert the eligibility change if parity cannot be established.
- Merge implementation only after test evidence; this document alone does not enable Switch.
