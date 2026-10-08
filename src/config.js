// Runtime configuration.
// Secrets are NEVER hardcoded. In AWS they come from Secrets Manager / SSM
// and are injected as environment variables at deploy time (see docs/adr/0002).

export function loadConfig(env = process.env) {
  const port = Number(env.PORT ?? 3000);
  const dbPassword = env.DB_PASSWORD;

  if (env.NODE_ENV === "production" && !dbPassword) {
    throw new Error("DB_PASSWORD is required in production (Secrets Manager).");
  }

  return { port, dbPassword };
}
