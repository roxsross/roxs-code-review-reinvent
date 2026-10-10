import http from "node:http";
import { loadConfig } from "./config.js";
import { getOrder } from "./orders.js";

const config = loadConfig();

export const server = http.createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  try {
    const url = new URL(req.url, "http://localhost");

    if (req.method === "GET" && url.pathname === "/health") return send(200, { status: "ok" });

    const match = url.pathname.match(/^\/v1\/orders\/([\w-]+)$/);
    if (req.method === "GET" && match) {
      const order = getOrder(match[1]);
      return order ? send(200, order) : send(404, { error: "order not found" });
    }

    return send(404, { error: "not found" });
  } catch (err) {
    // Log the details server-side; never leak them to the client.
    console.error("[orders-api] request failed:", req.method, req.url, err);
    if (!res.headersSent) send(500, { error: "internal error" });
    else res.destroy();
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(config.port, () => console.log(`orders-api listening on :${config.port}`));
}
