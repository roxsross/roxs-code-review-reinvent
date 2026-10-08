---
inclusion: fileMatch
fileMatchPattern: "infra/**"
---

# Infrastructure review

- Treat every change under `infra/` as high risk.
- For IAM: list each new action and resource. Compare with the previous policy. Flag any widening of access.
- Ask: what is the blast radius if this role is compromised?
