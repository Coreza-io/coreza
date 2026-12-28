# Architecture rules

- Treat cluster projection nodes as render-only copies; all workflow mutations must start from canonical editor state to prevent hidden display flags leaking into saved/history state.
- Cluster Execute is an editor-local sequence of normal node actions; only explicit Run All uses batch workflow execution.
- Node identity changes are canonical document transactions that update nodes, edges, cluster membership, references, and runtime keys together; projected React Flow copies are never renamed directly.- Custom edges read only their own endpoints via React Flow `useStore` selectors, and cluster projections pass through `reconcileClusterProjection`; whole-node-array subscriptions make every edge and card re-render on each drag frame.

- Persisted clusters may contain disconnected members; only cluster creation requires connectivity. The editor and server validators must agree.
- Cluster Execute repeats a Loop's body per iteration through normal node actions and writes Loop feedback the same way Run All does.

- Cluster execution visual effects overlay reconciled displayed graph copies only; never persist execution flags or edge styles into canonical state or committed base projections.
- Required-field and runtime action failures share guarded publication to local output, execution store and canonical node data, followed by one explicit store notification; detailed errors belong in Output Data.

- Allocate instance names through `src/domain/nodeNaming.ts` against canonical IDs and explicit names, including hidden members. On collision, numbered names continue an existing unsuffixed family (lows, lows1, lows2); preserve literal custom digits when no family root exists. New nodes use the same ID and displayName; labels fall back to the committed ID, never array order. Preserve optional top-level displayName in saved node JSON. Manual file import alone creates fresh UUID identities with separately allocated public names.
- Resolve dragged sources by current canonical ID, then emit their explicit public name only when it resolves back to that same node in the complete inventory; otherwise use the canonical ID. Import remaps selectors to the newly allocated public names under the same rule while retaining fresh UUID identities. Named references resolve exact IDs before unique aliases; ambiguous aliases produce diagnostics. Simultaneously remap supported selectors only in editable values, using aliases proven by the original complete inventory.

- Cluster hierarchy is stored only as optional `parentClusterId` on cluster metadata. `memberNodeIds` is unique direct ownership; scope, movement, summaries, selection and bounds use the portable backend `clusterHierarchy` resolver via the frontend facade. Never persist effective member arrays or React Flow parent IDs. Maximum depth is two; traversal must reject cycles/missing parents before expanding scopes.
- A single transient focus ID derives the expanded ancestor path. Project each canonical leaf through its first collapsed ancestor, allocate only visible compact cards, and preserve one invisible runtime host per hidden leaf. Ancestor frames and legitimate descendants cannot occlude each other. Only explicit canonical-to-projected edge metadata may authorize execution effects or endpoint remapping.
- Document commands commit complete validated candidates once. Dissolution promotes direct ownership and children; ordinary deletion prunes effective-empty containers bottom-up. Clipboard roots attach to the destination while internal parent links remain intact. Never flatten pasted or malformed hierarchy to make an operation succeed.
- Cluster title/note typing stays in local drafts; blur/Enter commits a validated metadata command with one undo entry and Escape cancels. All structural commands check live execution/drag/loading/session guards, including callbacks created before state changes. Flat writes retain the legacy RPC argument shape until hierarchy protection is ready.
- Parse/recover complete relationship components independent of array order. Preserve raw invalid metadata and original source indexes; block lossy saves pending explicit repair. Parent-only changes belong to canonical serialization, dirty comparison, version/history and run snapshots.
- Hierarchy graph writes declare `cluster_format_version: 2`. The authenticated API advertises depth two only after the deployed database readiness RPC confirms its writer guard. Deploy the migration and backend readers/guards before enabling authoring. Old or alternate writers must refuse replacements of nested documents, including submitted flat/empty metadata; supported empty arrays intentionally dissolve all clusters. Rollback disables authoring while retaining readers and write protection.
- Parent Execute captures one effective leaf scope and runs normal actions under one controller/lock. It never recursively starts child runs. Aggregate counts are unique eligible leaves; Loop repetitions are invocations. Child/ancestor progress is derived from the owning snapshot without replacing independent run records. Navigation during execution changes only display.
- Computed slice bounds and nested bound expressions use the shared bounded parser in typed Edit Fields v2 and generic node references across preview/manual/server paths. Ordinary generic templates retain legacy behavior. Resolve expression identities from the complete canonical inventory and outputs from each action's execution-context snapshot, including existing pins. References never infer Run All edges.
- Native reference drops use live text refs, pointer geometry and tolerant lexical spans. Reject unsafe/no-target placement, preserve half-open active selections, and keep caret/field history transient across canonical document restores. Deploy the computed-slice evaluator before frontend authoring.
- `$vars` is a read-only scalar namespace, separate from Store and `$state`, authored only by successfully executed Persistent typed Edit Fields. Manual/upstream/cluster editor actions share the current workflow session; each accepted Execute All uses a fresh batch scope and restores the manual view on teardown. Scope editor requests by server-derived owner, saved workflow, editor session and mode/batch; keep bounded snapshots and invocation receipts in shared Redis with atomic revision checks, idempotent close markers and a 24-hour execution-only idle TTL. Preview never opens or renews a scope. Server runs, backtests and live activations start empty and commit immutable run-local overlays across bars/events/loops until existing teardown releases them; no SQL snapshot seeding, checkpointing or handoff for new activations. No legacy SQL variable snapshots, global export, ownership handoff or checkpoint worker remains. Lost variable-dependent live RAM interrupts that activation and requires a fresh activation. Keep limits, whole-batch validation, sequential Loop semantics and the distributed Parallel Loop restriction. Never persist registries in graph/history/results/pins or perform evaluator I/O. Store, `$state` and legacy Edit rows retain their own behavior.

- Each accepted editor Execute All owns one fresh runtime session UUID shared by variables and stateful node requests. Keep the document workflowSessionId for action registration, stale-response guards and UI subscriptions; use the lock-bound runtime session for request executionId/workflowSessionId, Consolidator series and Loop cursors. Retain that runtime session through internal bars/feedback, then release its client bookkeeping. Manual/cluster actions keep the editor-session runtime identity.

## Karpathy Guidelines

This section includes the [upstream Karpathy guidelines](https://github.com/multica-ai/andrej-karpathy-skills/blob/2c606141936f1eeef17fa3043a72095b4765b9c2/skills/karpathy-guidelines/SKILL.md). Apply the guidelines once if the standalone skill is also loaded. Follow Coreza's repository-specific instructions when they take precedence.

Behavioral guidelines to reduce common LLM coding mistakes, derived from [Andrej Karpathy's observations](https://x.com/karpathy/status/2015883857489522876) on LLM coding pitfalls.

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

### 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

### 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

### 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

### 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

## Coreza Development Rules

These rules apply across the repository. Apply the financial and trading checks when changes affect those behaviors.

- Preserve existing functionality.
- Keep `supabase/migrations/20261231000000_coreza_baseline.sql` as the only active migration. Append forward SQL in a new `-- coreza:upgrade YYYYMMDDHHMMSS` section before its final `COMMIT;` as described in `docs/SETUP.md`. Preserve released sections and `supabase/legacy/` unchanged.
- Avoid unnecessary refactoring.
- Never introduce speculative abstractions.
- Verify financial calculation accuracy.
- Maintain backtest, paper and live trading parity.
- Test order execution and partial fill scenarios.
- Never expose credentials or API keys.
- Run relevant regression tests.
- Target dev for development PRs unless instructed otherwise.
- Clearly report any unverified functionality.
