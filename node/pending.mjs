/**
 * Pending-order guard: never double-send for a symbol that already has an
 * accepted or partially filled strategy order. Flatten paths cancel first.
 * Bind orders, non-perp symbols, and protective stops are ignored.
 */

import { ALLOWED_PERPS } from "./config.mjs";
import { isAllowedPerpSymbol, isSpotSymbol } from "./instruments.mjs";
import { sleep } from "./http.mjs";

export const OPEN_STATUSES = new Set(["accepted", "partially_filled", "open", "pending"]);

export function isBindOrder(order) {
  const cid = String(order?.client_order_id || "");
  return cid.startsWith("mf1:");
}

export function isProtectiveStop(order) {
  const type = String(order?.type || "").toLowerCase();
  return type === "stop" || type === "stop_limit";
}

export function isNonPerpOrder(order) {
  const symbol = order?.symbol;
  if (!symbol) return true;
  if (isSpotSymbol(symbol)) return true;
  return !isAllowedPerpSymbol(symbol) && !ALLOWED_PERPS.includes(symbol);
}

export function isStrategyOrder(order) {
  if (!order) return false;
  if (isBindOrder(order)) return false;
  if (isNonPerpOrder(order)) return false;
  if (isProtectiveStop(order)) return false;
  return true;
}

export function isOpenOrder(order) {
  if (!order) return false;
  return OPEN_STATUSES.has(String(order.status || "").toLowerCase());
}

export function isOpenStrategyOrder(order) {
  if (!isStrategyOrder(order)) return false;
  if (order.cancel_requested) return false;
  return isOpenOrder(order);
}

export function pendingBySymbol(orders) {
  const map = new Map();
  for (const order of orders || []) {
    if (!isOpenStrategyOrder(order)) continue;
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

export function openStrategyOrders(orders) {
  return (orders || []).filter(isOpenStrategyOrder);
}

export function flattenCancelCandidates(orders) {
  return (orders || []).filter((order) => {
    if (!isOpenOrder(order)) return false;
    if (order.cancel_requested) return false;
    if (isBindOrder(order) || isNonPerpOrder(order)) return false;
    return true;
  });
}

async function refreshUntilClear({ refreshOrders, sleepImpl, attempts = 3, delayMs = 500 }) {
  let remaining = [];
  for (let i = 0; i < attempts; i += 1) {
    remaining = flattenCancelCandidates(await refreshOrders());
    if (!remaining.length) return [];
    if (i < attempts - 1) await sleepImpl(delayMs);
  }
  return remaining;
}

/**
 * Cancel strategy/protective perp orders, then flatten. Never cancels the bind order.
 * Retries refreshOrders up to 3 times with 500ms delay; ignores cancel_requested.
 */
export async function cancelThenFlatten({
  orders,
  cancelOrder,
  refreshOrders,
  flatten,
  log = () => {},
  sleepImpl = sleep,
  retryDelayMs = 500,
  retryAttempts = 3,
} = {}) {
  const pending = flattenCancelCandidates(orders);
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
    remaining = await refreshUntilClear({
      refreshOrders,
      sleepImpl,
      attempts: retryAttempts,
      delayMs: retryDelayMs,
    });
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
  const cancelIds = flattenCancelCandidates(orders).map((o) => o.id);
  return {
    cancelIds,
    mustCancelFirst: cancelIds.length > 0,
  };
}
