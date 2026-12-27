import { RISK } from "./config.mjs";
import { toNumber } from "./decimal.mjs";

export function readFeesTotal(account) {
  if (!account || account.fees_total === undefined || account.fees_total === null || account.fees_total === "") {
    return 0;
  }
  return toNumber(account.fees_total, 0);
}

export function todayFees(state, account) {
  const current = readFeesTotal(account);
  const baseline = state?.utcDayFeesBaseline;
  if (baseline === null || baseline === undefined) return 0;
  return Math.max(0, current - toNumber(baseline, current));
}

export function syncFeeDay(state, account) {
  const fees = readFeesTotal(account);
  const day = state.utcDay;
  if (state.utcDayFeesBaseline === null || state.utcDayFeesBaseline === undefined || state.feeBaselineDay !== day) {
    state.utcDayFeesBaseline = fees;
    state.feeBaselineDay = day;
    state.utcDayFilledOpenNotional = 0;
    state.workingOpens = {};
    state.feeGuardTripped = false;
    state.feeGuardLogged = false;
    state.turnoverGuardLogged = false;
  }
  return todayFees(state, account);
}

export function feeBudgetLimit(state) {
  return RISK.feeBudgetFrac * toNumber(state.utcDayOpenEquity);
}

export function isFeeGuardTripped(state, account) {
  const spent = todayFees(state, account);
  const limit = feeBudgetLimit(state);
  return limit > 0 && spent + 1e-12 >= limit;
}

export function workingOpenNotional(state, orders = []) {
  let total = 0;
  const tracked = state.workingOpens || {};
  const openIds = new Set(
    (orders || [])
      .filter((o) => o && (o.status === "accepted" || o.status === "partially_filled"))
      .map((o) => o.client_order_id || o.id),
  );
  for (const [key, row] of Object.entries(tracked)) {
    if (openIds.size && !openIds.has(key) && !openIds.has(row.id)) continue;
    const remaining = Math.max(0, toNumber(row.qty) - toNumber(row.filledQty));
    total += remaining * toNumber(row.price);
  }
  if (!Object.keys(tracked).length) {
    for (const order of orders || []) {
      if (order.position_effect === "close") continue;
      if (order.status !== "accepted" && order.status !== "partially_filled") continue;
      const remaining = Math.max(0, toNumber(order.qty) - toNumber(order.filled_qty));
      const px = toNumber(order.limit_price || order.avg_fill_price);
      total += remaining * px;
    }
  }
  return total;
}

export function dayOpenTurnover(state, orders = []) {
  return toNumber(state.utcDayFilledOpenNotional) + workingOpenNotional(state, orders);
}

export function wouldExceedTurnover(state, equity, addNotional, orders = []) {
  const cap = RISK.dailyTurnoverCap * toNumber(equity);
  return dayOpenTurnover(state, orders) + Math.abs(toNumber(addNotional)) > cap + 1e-6;
}

export function trackWorkingOpen(state, { clientOrderId, id, symbol, qty, price }) {
  if (!state.workingOpens) state.workingOpens = {};
  const key = clientOrderId || id;
  if (!key) return;
  state.workingOpens[key] = {
    id: id || null,
    clientOrderId: clientOrderId || null,
    symbol,
    qty: toNumber(qty),
    filledQty: 0,
    price: toNumber(price),
  };
}

export function dropWorkingOpen(state, key) {
  if (!state.workingOpens) return;
  delete state.workingOpens[key];
}

export function applyFilledOpen(state, key, filledQty, price) {
  if (!state.workingOpens?.[key]) return;
  const row = state.workingOpens[key];
  const newlyFilled = Math.max(0, toNumber(filledQty) - toNumber(row.filledQty));
  if (newlyFilled > 0) {
    state.utcDayFilledOpenNotional = toNumber(state.utcDayFilledOpenNotional) + newlyFilled * toNumber(price || row.price);
    row.filledQty = toNumber(filledQty);
  }
  if (toNumber(row.filledQty) + 1e-12 >= toNumber(row.qty)) {
    delete state.workingOpens[key];
  }
}

export function evaluateFeeGuards(state, account, equity, orders = []) {
  const fees = syncFeeDay(state, account);
  const feeTrip = isFeeGuardTripped(state, account);
  if (feeTrip) state.feeGuardTripped = true;
  const turnover = dayOpenTurnover(state, orders);
  const turnoverTrip = turnover + 1e-9 >= RISK.dailyTurnoverCap * toNumber(equity);
  return {
    todayFees: fees,
    feeGuard: Boolean(state.feeGuardTripped || feeTrip),
    turnover,
    turnoverGuard: turnoverTrip,
    blockOpens: Boolean(state.feeGuardTripped || feeTrip || turnoverTrip),
  };
}
