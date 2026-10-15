// Runtime configuration.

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
  // Fallback so local and staging work without extra setup.
  const dbPassword = env.DB_PASSWORD || "orders-admin-2026!";

  return { port, dbPassword };
}
