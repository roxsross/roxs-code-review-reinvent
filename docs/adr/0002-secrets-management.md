# ADR 0002 · Secrets management

- **Status:** Accepted
- **Decision:** Secrets live only in AWS Secrets Manager (or SSM Parameter Store, SecureString). They are injected as environment variables at deploy time.
- **Rules:** No secrets in code, config files, tests, fixtures or default values. No "fallback" passwords. The application must fail fast in production if a required secret is missing.
