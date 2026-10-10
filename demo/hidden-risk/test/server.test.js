import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { server } from "../src/server.js";

let base;
before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

test("GET /health returns ok", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
});

test("GET /v1/orders/:id returns the order", async () => {
  const res = await fetch(`${base}/v1/orders/ord-1001`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.id, "ord-1001");
  assert.ok(body.totalAmount > 0);
});

test("unknown order returns 404", async () => {
  const res = await fetch(`${base}/v1/orders/nope`);
  assert.equal(res.status, 404);
});
