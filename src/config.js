// Runtime configuration.
// Secrets are NEVER hardcoded. In AWS they come from Secrets Manager / SSM
// and are injected as environment variables at deploy time (see docs/adr/0002).

/** Parses PORT: default 3000, otherwise an integer between 1 and 65535. */
export function parsePort(value) {
  if (value === undefined || value === "") return 3000;
  const text = String(value).trim();
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535 (got "${value}")`);
  }
  return port;
}

export function loadConfig(env = process.env) {
  const port = parsePort(env.PORT);
  const dbPassword = env.DB_PASSWORD;
  const nodeEnv = String(env.NODE_ENV ?? "").trim().toLowerCase();

  if (nodeEnv === "production" && !dbPassword) {
    throw new Error("DB_PASSWORD is required in production (Secrets Manager).");
  }

  return { port, dbPassword };
}
