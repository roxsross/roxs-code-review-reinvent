import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateTotals, getOrder } from "../src/orders.js";

test("calculateTotals returns subtotal, tax and totalAmount", () => {
  const t = calculateTotals([{ sku: "a", price: 10, qty: 2 }]);
  assert.equal(t.subtotal, 20);
  assert.ok(t.totalAmount > t.subtotal);
});

test("calculateTotals rejects an empty list", () => {
  assert.throws(() => calculateTotals([]));
});

test("getOrder returns the order", () => {
  const order = getOrder("ord-1001");
  assert.equal(order.id, "ord-1001");
  assert.ok(order.totalAmount > 0);
});

test("getOrder returns null for unknown ids", () => {
  assert.equal(getOrder("nope"), null);
});
