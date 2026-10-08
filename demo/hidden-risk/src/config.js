// Runtime configuration.

export function loadConfig(env = process.env) {
  const port = Number(env.PORT ?? 3000);
  // Fallback so local and staging work without extra setup.
  const dbPassword = env.DB_PASSWORD || "orders-admin-2026!";

  return { port, dbPassword };
}
