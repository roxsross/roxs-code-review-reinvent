import http from "node:http";
import { loadConfig } from "./config.js";
import { getOrder } from "./orders.js";

const config = loadConfig();

export const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (req.method === "GET" && url.pathname === "/health") return send(200, { status: "ok" });

  const match = url.pathname.match(/^\/v1\/orders\/([\w-]+)$/);
  if (req.method === "GET" && match) {
    const order = getOrder(match[1]);
    return order ? send(200, order) : send(404, { error: "order not found" });
  }

  return send(404, { error: "not found" });
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(config.port, () => console.log(`orders-api listening on :${config.port}`));
}
