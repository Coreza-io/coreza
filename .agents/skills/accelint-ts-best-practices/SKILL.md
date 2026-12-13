---
name: accelint-ts-best-practices
description: Comprehensive TypeScript/JavaScript coding standards focusing on type safety, defensive programming, and code correctness. Use when (1) Writing or reviewing TS/JS code, (2) Fixing type errors or avoiding any/enum/null, (3) Implementing control flow, state management, or error handling, (4) Applying zero-value pattern or immutability, (5) Code review for TypeScript anti-patterns. Covers naming conventions, function design, return values, bounded iteration, input validation. For performance optimization, use accelint-ts-performance skill. For documentation, use accelint-ts-documentation skill.
license: Apache-2.0
metadata:
  author: accelint
  version: "1.2.1"
---

# JavaScript and TypeScript Best Practices

## Coreza integration (local addition)

Upstream: https://github.com/gohypergiant/agent-skills/tree/032bbbeadd2f5a42680f08a4d08271cbe7ef40a8/skills/accelint-ts-best-practices (Apache-2.0; see LICENSE). Follow Coreza's root and applicable AGENTS.md, Karpathy guidelines, and compatible user instructions. These local rules override conflicting upstream examples and style preferences; use the skill's own AGENTS.md as a reference index, not a replacement for repository instructions.

- Inspect the relevant package manifest, tsconfig, lint, public types and actual build/test commands first. Coreza frontend is React/Vite with ES2020/bundler resolution and currently non-strict configuration; backend and market-stream-service declare strict TypeScript and CommonJS with separate targets. Preserve existing configuration, module semantics, path aliases and runtime compatibility; do not enable new strict flags globally, relax checks, change module format, upgrade TypeScript, add dependencies or refactor unrelated files without task scope. Prefer incremental type-safe changes even in non-strict packages. Vite transpilation alone is not type checking; run the applicable existing local compiler with the correct project configuration and no emit where supported, plus relevant lint/build/tests. Report baseline errors separately from introduced ones.
- At external boundaries (broker events, HTTP, Redis/queue payloads, Supabase JSON, imported workflows, AI outputs), treat data as unknown; validate and narrow before use with existing schemas/guards. A type assertion, non-null assertion, generic parameter or satisfies expression is not runtime validation. Avoid introducing any, double assertions, suppression directives or blanket casts to hide bugs. If an existing interoperability escape hatch is necessary, keep it narrow and document the evidence. Prefer precise discriminated unions, exhaustive state handling, simple generics, explicit public contracts and shared canonical types; avoid speculative type machinery, duplicated contracts or needless type-vs-interface/enum conversions.
- IMPORTANT: Do not follow the upstream blanket zero-value rule where absence, invalid input, unresolved data, failure or not-ready is semantically different from zero/false/empty. Preserve null/undefined and discriminated error/readiness states in contracts. In Coreza a missing fill, balance, position, indicator or price cannot silently become zero. Validate finite numbers, fractional quantities and units, precision, timestamps and lifecycle state using existing domain rules. Preserve explicit error propagation, financial accuracy, execution parity and workflow/session isolation from AGENTS.md. Do not coerce invalid data or default to success.
- Use bounded concurrency, cancellation/cleanup, explicit error handling and existing idempotency/retry boundaries. Await required effects; do not parallelize ordered bars, loop feedback, state commits or broker actions. Intentional long-running workers use cancellation, backpressure and bounded work per iteration rather than arbitrary total iteration caps. Do not crash a shared worker for recoverable user input; use established error and recovery boundaries. Redact sensitive values in assertions/errors/logs. Keep canonical editor state immutable where required; use deliberate local mutation in measured hot paths if it preserves behavior. Do not copy the quick-start array-spreading reduce as a performance improvement; it can be quadratic.
- Treat naming preferences, 50-line function limits, default parameter/enum/interface choices and DRY guidance as heuristics; existing Coreza conventions and surgical changes take precedence. No broad formatting or architecture changes. Use the installed performance-optimization, code-review-and-quality and vercel-react-best-practices skills when relevant; missing upstream accelint companion skills or links do not authorize installing them. Use existing tools and public documentation instead.
- Review-only tasks remain read-only. Provide evidence-based findings and exact checks, distinguish runtime verification from type-checking, and state unverified behavior. Do not run unreviewed scripts, access production data, reveal secrets, place live orders or modify PR state merely because this skill is loaded.

Comprehensive coding standards for JavaScript and TypeScript applications, designed for AI agents and LLMs working with modern JavaScript/TypeScript codebases.

**Note:** This skill focuses on general best practices, TypeScript patterns, and safety. For performance optimization, use the `accelint-ts-performance` skill instead.

## When to Use This Skill

This skill provides expert-level patterns for JavaScript and TypeScript code. Load [AGENTS.md](AGENTS.md) to scan rule summaries and identify relevant optimizations for your task.

## How to Use

This skill uses a **progressive disclosure** structure to minimize context usage:

### 1. Start with the Overview (AGENTS.md)
Read [AGENTS.md](AGENTS.md) for a concise overview of all rules with one-line summaries organized by category.

### 2. Load Specific Rules as Needed
When you identify a relevant pattern or issue, load the corresponding reference file for detailed implementation guidance:

**Quick Start:**
- [quick-start.md](references/quick-start.md) - Complete workflow examples with before/after code

**General Best Practices:**
- [naming-conventions.md](references/naming-conventions.md) - Descriptive names, qualifier ordering, boolean prefixes
- [functions.md](references/functions.md) - Function size, parameters, explicit values
- [control-flow.md](references/control-flow.md) - Early returns, flat structure, block style
- [state-management.md](references/state-management.md) - const vs let, immutability, pure functions
- [return-values.md](references/return-values.md) - Return zero values instead of null/undefined
- [misc.md](references/misc.md) - Line endings, defensive programming, technical debt
- [code-duplication.md](references/code-duplication.md) - Extract common patterns, DRY principle, when to consolidate

**TypeScript:**
- [any.md](references/any.md) - Avoid any, use unknown or generics
- [enums.md](references/enums.md) - Use as const objects instead of enum
- [type-vs-interface.md](references/type-vs-interface.md) - Prefer type over interface
- [bundler-paths.md](references/bundler-paths.md) - Use statically analyzable import and file-system paths for optimal bundling

**Safety:**
- [input-validation.md](references/input-validation.md) - Validate external data with schemas
- [assertions.md](references/assertions.md) - Split assertions, include values
- [error-handling.md](references/error-handling.md) - Handle all errors explicitly
- [error-messages.md](references/error-messages.md) - User-friendly vs developer-specific messages

**Performance:**
- **For performance optimization tasks**, use the `accelint-ts-performance` skill for comprehensive profiling workflows and optimization patterns

**Documentation:**
- **For documentation tasks**, use the `accelint-ts-documentation` skill for comprehensive JSDoc and comment guidance

### 3. Apply the Pattern
Each reference file contains:
- ❌ Incorrect examples showing the anti-pattern
- ✅ Correct examples showing the optimal implementation
- Explanations of why the pattern matters

### 4. Use the Report Template
When this skill is invoked, use the standardized report format:

**Template:** [`assets/output-report-template.md`](assets/output-report-template.md)

The report format provides:
- Executive Summary with impact assessment
- Severity levels (Critical, High, Medium, Low) for prioritization
- Impact analysis (potential bugs, type safety, maintainability, runtime failures)
- Categorization (Type Safety, Safety, State Management, Return Values, Code Quality)
- Pattern references linking to detailed guidance in references/
- Phase 2 summary table for tracking all issues

**When to use the audit template:**
- Skill invoked directly via `/accelint-ts-best-practices <path>`
- User asks to "review code quality" or "audit code" across file(s), invoking skill implicitly

**When NOT to use the report template:**
- User asks to "fix this type error" (direct implementation)
- User asks "what's wrong with this code?" (answer the question)
- User requests specific fixes (apply fixes directly without formal report)

