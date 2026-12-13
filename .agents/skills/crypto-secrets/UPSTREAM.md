# Upstream provenance

Source: https://github.com/superagent-ai/skills/tree/0da315b873ed141025fa601ed6e0ebe0c878d5af/skills/crypto-secrets
Commit: 0da315b873ed141025fa601ed6e0ebe0c878d5af
License: MIT (Copyright (c) 2026 Superagent); upstream root LICENSE copied.
Original skill: https://github.com/superagent-ai/skills/blob/0da315b873ed141025fa601ed6e0ebe0c878d5af/skills/crypto-secrets/SKILL.md

SKILL.md is adapted for manual review and authorized implementation.
references/coreza-encryption.md is new. Both YAML catalogs and severity rubric
are unchanged; report-template.md is adapted for manual review and full masking.

The upstream scan.py, detect_crypto.py and detect_secrets.py are intentionally
not imported or executed. Static inspection of scan.py and detect_secrets.py
identified conditional and line-based masking that can leave additional or
unmatched literals visible, and rsplit("=") candidate extraction can mishandle
padded values. Traversal and environment-file scope also need separate review.
Any future scanner import requires independent review and synthetic redaction
and containment tests.

No application code, runtime settings, dependencies, CI or AGENTS.md changes.
