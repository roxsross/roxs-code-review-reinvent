import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { server } from "../src/server.js";
import { orders } from "../src/orders.js";

let base;
before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

const call = async (path, method = "GET") => {
  const res = await fetch(base + path, { method });
  return { status: res.status, type: res.headers.get("content-type"), text: await res.text() };
};

test("GET /health returns ok", async () => {
  const r = await call("/health");
  assert.equal(r.status, 200);
  assert.equal(r.type, "application/json");
  assert.deepEqual(JSON.parse(r.text), { status: "ok" });
});

test("GET /v1/orders/:id returns exactly the v1 contract shape", async () => {
  const r = await call("/v1/orders/ord-1001");
  assert.equal(r.status, 200);
  const body = JSON.parse(r.text);
  assert.deepEqual(body, { id: "ord-1001", customer: "ana", subtotal: 89.8, tax: 18.86, total: 108.66 });
  for (const k of ["subtotal", "tax", "total"]) assert.equal(typeof body[k], "number", k);
});

test("unknown order returns 404", async () => {
  const r = await call("/v1/orders/nope");
  assert.equal(r.status, 404);
  assert.deepEqual(JSON.parse(r.text), { error: "order not found" });
});

test("unknown route returns 404", async () => {
  const r = await call("/unknown");
  assert.equal(r.status, 404);
  assert.deepEqual(JSON.parse(r.text), { error: "not found" });
});

test("unsupported method returns 404 (current behavior)", async () => {
  const r = await call("/v1/orders/ord-1001", "POST");
  assert.equal(r.status, 404);
  assert.deepEqual(JSON.parse(r.text), { error: "not found" });
});

test("an unexpected error returns 500 without leaking details", async (t) => {
  t.mock.method(console, "error", () => {});
  orders.set("ord-bad", { id: "ord-bad", customer: "x", items: [] });
  try {
    const r = await call("/v1/orders/ord-bad");
    assert.equal(r.status, 500);
    assert.deepEqual(JSON.parse(r.text), { error: "internal error" });
    assert.ok(!r.text.includes("items"));
  } finally {
    orders.delete("ord-bad");
  }
});
