/**
 * Pending-order guard: never double-send for a symbol that already has an
 * accepted or partially filled order. Flatten paths cancel first.
 */

export const OPEN_STATUSES = new Set(["accepted", "partially_filled", "open", "pending"]);

export function isOpenOrder(order) {
  if (!order) return false;
  if (order.cancel_requested) return true;
  return OPEN_STATUSES.has(String(order.status || "").toLowerCase());
}

export function pendingBySymbol(orders) {
  const map = new Map();
  for (const order of orders || []) {
    if (!isOpenOrder(order)) continue;
    const symbol = order.symbol;
    if (!symbol) continue;
    if (!map.has(symbol)) map.set(symbol, []);
    map.get(symbol).push(order);
  }
  return map;
}

export function symbolsWithPending(orders) {
  return new Set(pendingBySymbol(orders).keys());
}

export function hasPending(symbol, orders) {
  return symbolsWithPending(orders).has(symbol);
}

export function filterSendable(intents, orders) {
  const blocked = symbolsWithPending(orders);
  const send = [];
  const skipped = [];
  for (const intent of intents || []) {
    if (blocked.has(intent.symbol)) skipped.push({ ...intent, skipReason: "pending_order" });
    else send.push(intent);
  }
  return { send, skipped, blocked };
}

export function openOrders(orders) {
  return (orders || []).filter(isOpenOrder);
}

/**
 * Cancel every open order, then run flatten. Used on risk halt / profit-lock flatten.
 */
export async function cancelThenFlatten({
  orders,
  cancelOrder,
  refreshOrders,
  flatten,
  log = () => {},
} = {}) {
  const pending = openOrders(orders);
  const cancelled = [];
  for (const order of pending) {
    log(`cancel ${order.id} ${order.symbol} ${order.client_order_id || ""}`.trim());
    if (cancelOrder) {
      const result = await cancelOrder(order.id);
      cancelled.push(result ?? order);
    } else {
      cancelled.push(order);
    }
  }
  let remaining = pending;
  if (refreshOrders) {
    remaining = openOrders(await refreshOrders());
  } else {
    remaining = [];
  }
  if (remaining.length) {
    return {
      cancelled,
      remaining,
      flattened: false,
      reason: "pending_after_cancel",
    };
  }
  const flattenResult = flatten ? await flatten() : { orders: [] };
  return {
    cancelled,
    remaining: [],
    flattened: true,
    flattenResult,
  };
}

export function planCancelBeforeFlatten(orders) {
  return {
    cancelIds: openOrders(orders).map((o) => o.id),
    mustCancelFirst: openOrders(orders).length > 0,
  };
}
