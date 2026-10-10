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

test("calculateTotals rejects missing or non-numeric price and qty", () => {
  assert.throws(() => calculateTotals([{ sku: "x", qty: 1 }]), /invalid item x/);
  assert.throws(() => calculateTotals([{ sku: "x", price: "10", qty: 1 }]), /invalid item x/);
  assert.throws(() => calculateTotals([{ sku: "x", price: 10, qty: NaN }]), /invalid item x/);
  assert.throws(() => calculateTotals([{ sku: "x", price: 10, qty: Infinity }]), /invalid item x/);
  assert.throws(() => calculateTotals([null]), /invalid item/);
});

test("getOrder money fields are numbers (v1 contract)", () => {
  const order = getOrder("ord-1001");
  for (const k of ["subtotal", "tax", "total"]) assert.equal(typeof order[k], "number", k);
});

test("roundMoney keeps its current behavior for 8.165", () => {
  // Known edge case, frozen by ADR 0001. Open decision for a human.
  assert.equal(roundMoney(8.165), 8.16);
});
