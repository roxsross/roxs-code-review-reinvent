---
inclusion: fileMatch
fileMatchPattern: "src/**"
---

# Contract review (orders v1)

#[[file:contracts/orders-v1.openapi.yaml]]

- `OrderV1` requires `id`, `customer`, `subtotal`, `tax`, `total`. It is frozen by ADR 0001.
- Money fields (`subtotal`, `tax`, `total`) are `type: number`, rounded to 2 decimals.
- Renaming or removing any of them, changing a type, or changing rounding (including removing `roundMoney`) → `R-API-01` (BLOCKER).
- A new additive field is not breaking. A breaking change needs `/v2`, a migration plan and a 90-day deprecation window.
- Removed item validation in `calculateTotals` → `R-VAL-01` (MAJOR).
- Tests that drop exact `total`, shape or rounding assertions → `R-TEST-02` (MAJOR).
- Note: this file matches `src/**` only (single-string pattern). The contract is also linked from `code-review.md`.
