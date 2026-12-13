# Crypto Secrets Audit Report Template

Use this structure for full audit deliverables. Keep findings concrete, redacted, and ordered by severity.

```markdown
# Crypto Secrets Audit: <target>

**Audit timestamp:** <UTC timestamp>  
**Review method:** Manual source review (no bundled scanner)  
**Deployment risk:** <High | Medium | Low>  
**Scope:** <pinned ref and paths reviewed>

## Executive Summary

- Confirmed findings: <P0 count> P0, <P1 count> P1, <P2 count> P2, <P3 count> P3, <Informational count> Informational
- Exposed secrets requiring rotation: <count>
- Top risks:
  1. <highest-risk finding>
  2. <second finding>
  3. <third finding>

## Findings Detail

### [<Severity>] <rule id>: <title>

**Category:** <Secrets | Hash | Symmetric | Random | KDF | TLS | JWT | KeyManagement | Serialization>  
**Location:** `<file>:<line>`  
**Confidence:** <High | Medium | Low>  
**Rotation required:** <Yes | No>

Current:

```text
<verbatim code with secrets redacted>
```

Fix:

```text
<concrete secure rewrite or remediation sequence>
```

Rationale: <why this is exploitable in this codebase>

Effort: <Quick Fix | Moderate | Complex>

References:
- <URL or internal reference>

## Secret Exposure Inventory

| Type | File | Secret marker | Rotation required | Rotation hint |
|---|---|---|---|---|
| <secret type> | `<file>:<line>` | `[REDACTED]` | Yes | <hint> |

## Remediation Roadmap

### Quick Fix

- <replace or remove local unsafe pattern>

### Moderate

- <refactor secret loading, crypto callsite, JWT validation, password hashing>

### Complex

- <rotate credentials, clean git history, re-encrypt data, coordinated key rollout>

## Standards and limitations

- Cite applicable controls and evidence; do not claim certification.

## Clean-Scan and Static Limits

If no findings were confirmed, state:

> No findings confirmed in the reviewed scope.

Also note what static analysis cannot verify:

- Whether runtime-injected credentials are scoped or rotated.
- Whether credentials were previously committed and removed.
- Whether deployed TLS and certificate settings match source.
- Whether external secret managers enforce least privilege.
- Whether a redacted candidate is live, expired, or fake.

## Appendix

- File inventory: <count by file type>
- Checks performed and limitations: <manual review and authorized synthetic checks>
- False positives suppressed: <count and reason>
- Files and runtime surfaces not reviewed: <scope and reason>
```
