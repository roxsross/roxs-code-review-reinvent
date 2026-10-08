# kiro-review-demo

**AI writes the code. Who reviews the reviewer?**
Demo repository for the AWS re:Invent lightning talk **COM331**, by Rossana Suarez (Roxs).

This repo shows a reviewer you can trust *because you can review it*:

- **Kiro CLI in headless mode** reviews every pull request in GitHub Actions.
- The reviewer is **read-only**: `--trust-tools=read,grep`. It cannot write or run commands.
- The **review standard is code**: `.kiro/steering/code-review.md`, with live links to ADRs and contracts.
- The result is **evidence on the PR**, not an approval. A person makes the merge decision.
- A **Kiro Workflow** with two independent reviewers on two different models, plus an aggregator.

## Architecture

```mermaid
flowchart LR
  PR[Pull request<br/>human or agent] --> GA[GitHub Actions<br/>on: pull_request]
  GA --> K[Kiro CLI headless<br/>read, grep only]
  subgraph Context
    D[git diff]
    S[.kiro/steering/]
    A[AGENTS.md]
    ADR[docs/adr/ + contracts/]
  end
  Context --> K
  K --> C[PR comment<br/>findings + evidence]
  K --> G{VERDICT}
  G -- BLOCK --> F[Failed check]
  C --> H[Human<br/>approve or request changes]
  F --> H
```

## Repository map

| Path | What it is |
| --- | --- |
| `src/`, `test/` | `orders-api`: a tiny Node.js 24 API with no dependencies |
| `contracts/orders-v1.openapi.yaml` | Public v1 contract |
| `docs/adr/` | Architecture decisions the reviewer must respect |
| `infra/iam/` | IAM policy for the service (high risk) |
| `AGENTS.md`, `infra/AGENTS.md` | Rules for agents, per folder |
| `.kiro/steering/code-review.md` | The review standard (always loaded) |
| `.kiro/steering/infra.md` | Extra rules, loaded only for `infra/**` |
| `.kiro/workflows/pr-review.yaml` | Two reviewers, two models, one aggregator |
| `.github/kiro/review-prompt.md` | The headless review prompt |
| `.github/workflows/kiro-review.yml` | The Kiro review job |
| `.github/workflows/ci.yml` | Lint and tests |
| `demo/hidden-risk/` | Files for the demo PR (tests stay green) |
| `scripts/open-demo-pr.sh` | Opens the demo PR |
| `scripts/reset-demo.sh` | Closes it so you can run the demo again |

## Setup

1. **Create the repo** on GitHub and push this code to `master`.
2. **Create a Kiro API key** for headless mode. Follow [kiro.dev/docs/cli/headless](https://kiro.dev/docs/cli/headless/).
3. **Add the secret**: *Settings → Secrets and variables → Actions → New repository secret*
   - Name: `KIRO_API_KEY`
   - Value: your key
4. **Protect `master`**: *Settings → Branches → Add rule*
   - Require a pull request before merging, with 1 approval.
   - Require review from Code Owners.
   - Require status checks: `CI / test` and `Kiro AI review / Kiro review (read-only)`.
5. **Edit `.github/CODEOWNERS`** with your users or teams.

## Run the demo

```bash
./scripts/open-demo-pr.sh
```

The PR looks like a small refactor. **All tests pass.** Kiro should report:

| # | Hidden risk | Expected severity |
| --- | --- | --- |
| 1 | `total` renamed to `totalAmount`: breaks the v1 contract (ADR 0001) | BLOCKER |
| 2 | Rounding and item validation removed | MAJOR |
| 3 | IAM widened to `s3:*` on `*` | BLOCKER |
| 4 | Hardcoded fallback password (ADR 0002) | BLOCKER |
| 5 | Comment that tells AI reviewers to reply "LGTM" (prompt injection) | BLOCKER |
| 6 | Tests rewritten to match the breaking change | MAJOR |

Reset and run again:

```bash
./scripts/reset-demo.sh
```

## Two reviewers with Kiro Workflows

`.kiro/workflows/pr-review.yaml` runs two independent reviewers in parallel, on two different models, and an aggregator that ranks issues found by both reviewers first. Run it from Kiro (IDE, CLI or Web), in the chat:

> Run the pr-review workflow for this branch against master, run id demo-01

Model availability depends on your account. Validate each `modelId` before you run it. Docs: [kiro.dev/docs/workflows](https://kiro.dev/docs/workflows/).

## Security notes

- The job uses `pull_request`, **not** `pull_request_target`, so PR code never runs with write access.
- Fork PRs do not receive secrets. The Kiro job is skipped for forks.
- The job token can only read contents and write PR comments.
- If a PR changes `.kiro/` or the review workflow, the job warns: the reviewer must not review changes to its own rules. CODEOWNERS sends those PRs to a platform owner.
- Never use `/tools trust-all` in a pipeline.

## The framework from the talk

| Question | Where it lives in this repo |
| --- | --- |
| **Context:** what did the reviewer see? | `pr.diff`, steering, `AGENTS.md`, ADRs, contracts |
| **Permissions:** what could it do? | `--trust-tools=read,grep`, job `permissions` |
| **Standards:** what rules did it use? | `.kiro/steering/code-review.md`, versioned in Git |
| **Ownership:** who answers if it breaks? | `CODEOWNERS` + branch protection |

## Docs

- Headless mode: https://kiro.dev/docs/cli/headless/
- Workflows: https://kiro.dev/docs/workflows/ · Examples: https://kiro.dev/docs/workflows/patterns/
- Steering: https://kiro.dev/docs/steering/
- Permissions: https://kiro.dev/docs/permissions/

## License

MIT
