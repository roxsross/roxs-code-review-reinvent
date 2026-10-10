---
inclusion: fileMatch
fileMatchPattern: "infra/**"
---

# Infrastructure review

- Treat every change under `infra/` as high risk.
- For IAM: list each new action and resource. Compare with the previous policy. Flag any widening of access.
- Ask: what is the blast radius if this role is compromised?
- Any `"Action": "*"`, `"<service>:*"` or `"Resource": "*"` → `R-IAM-01` (BLOCKER). Cite `file:line` of the statement.
- Any other widening vs. the base policy (new actions or resources, no wildcard) → list it and set `needs_human_check: true`.
