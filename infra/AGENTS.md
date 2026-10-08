# AGENTS.md · infra/

Everything in this folder is **high risk**.

- IAM policies follow least privilege: explicit actions, explicit resources.
- `"Action": "*"`, `"<service>:*"` or `"Resource": "*"` is always a blocking finding.
- Any change here needs approval from the platform team (see `.github/CODEOWNERS`).
