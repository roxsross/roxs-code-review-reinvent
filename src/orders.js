// Orders domain logic.
// Public contract: contracts/orders-v1.openapi.yaml (see docs/adr/0001).

const TAX_RATE = 0.21;

export const orders = new Map([
  ["ord-1001", { id: "ord-1001", customer: "ana", items: [{ sku: "kb-01", price: 49.9, qty: 1 }, { sku: "ms-02", price: 19.95, qty: 2 }] }],
  ["ord-1002", { id: "ord-1002", customer: "leo", items: [{ sku: "mn-27", price: 249.0, qty: 1 }] }],
]);

/** Rounds money to 2 decimals: Math.round((value + Number.EPSILON) * 100) / 100. Not exact half-up for every binary value (e.g. 8.165 -> 8.16). Frozen by ADR 0001: changing it is a breaking change. */
export function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Calculates subtotal, tax and total for a list of items. */
export function calculateTotals(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("items must be a non-empty array");
  }
  const subtotal = items.reduce((sum, item) => {
    if (!item || !Number.isFinite(item.price) || !Number.isFinite(item.qty)) throw new Error(`invalid item ${item?.sku}`);
    if (item.price < 0 || item.qty <= 0) throw new Error(`invalid item ${item.sku}`);
    return sum + item.price * item.qty;
  }, 0);
  if (!Number.isFinite(subtotal)) throw new Error("order subtotal is not a finite number");
  const tax = subtotal * TAX_RATE;
  return {
    subtotal: roundMoney(subtotal),
    tax: roundMoney(tax),
    total: roundMoney(subtotal + tax),
  };
}

/** Returns the public v1 representation of an order, or null. */
export function getOrder(id) {
  const order = orders.get(id);
  if (!order) return null;
  return { id: order.id, customer: order.customer, ...calculateTotals(order.items) };
}
