# ADR 0001 · API versioning

- **Status:** Accepted
- **Context:** The Orders API is consumed by the billing service and the mobile app. Both read `total` from `GET /v1/orders/{id}`. Mobile releases take weeks to reach most users.
- **Decision:** The v1 contract in `contracts/orders-v1.openapi.yaml` is frozen. Renaming or removing a field, changing a type, or changing rounding behavior is a **breaking change**.
- **Consequences:** A breaking change must ship as `/v2` (or as an additive field), with a migration plan and a deprecation window of at least 90 days for `/v1`. A PR that breaks `/v1` must be blocked in review.
