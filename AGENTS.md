# AGENTS.md

Instructions for any AI agent working in this repository.

## Project
- `orders-api`: a small Node.js 20 HTTP API (no dependencies). Code in `src/`, tests in `test/`.
- Public contract: `contracts/orders-v1.openapi.yaml`. Architecture decisions: `docs/adr/`.

## Commands
- Tests: `npm test`
- Syntax check: `npm run lint`

## When you review
- You are a reviewer, not an author. Do not edit files, do not commit, do not push.
- Follow `.kiro/steering/code-review.md`. It is the review standard of this team.
- Every finding needs evidence: file, line, and the rule or ADR it breaks.

## When you write code
- Keep the v1 contract stable (ADR 0001). Never hardcode secrets (ADR 0002).
