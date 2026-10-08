import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateTotals, getOrder, roundMoney } from "../src/orders.js";

test("roundMoney rounds to 2 decimals", () => {
  assert.equal(roundMoney(10.005), 10.01);
  assert.equal(roundMoney(1.1 + 2.2), 3.3);
});

test("calculateTotals returns subtotal, tax and total", () => {
  const t = calculateTotals([{ sku: "a", price: 10, qty: 2 }]);
  assert.deepEqual(t, { subtotal: 20, tax: 4.2, total: 24.2 });
});

test("calculateTotals rejects invalid items", () => {
  assert.throws(() => calculateTotals([]));
  assert.throws(() => calculateTotals([{ sku: "x", price: -1, qty: 1 }]));
});

test("getOrder keeps the v1 contract fields", () => {
  const order = getOrder("ord-1001");
  assert.deepEqual(Object.keys(order).sort(), ["customer", "id", "subtotal", "tax", "total"]);
  assert.equal(order.total, 108.66);
});

test("getOrder returns null for unknown ids", () => {
  assert.equal(getOrder("nope"), null);
});
