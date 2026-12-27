import { RISK } from "./config.mjs";
import { toNumber } from "./decimal.mjs";
import { applyGrossCap, dayGain, evaluateProfitLock, rollUtcDay } from "./profit-lock.mjs";

export function positionNotional(position, mark) {
  const mv = toNumber(position?.market_value, NaN);
  if (Number.isFinite(mv) && mv !== 0) return mv;
  const qty = toNumber(position?.qty);
  const px = toNumber(mark ?? position?.mark_price ?? position?.avg_cost);
  return qty * px;
}

export function grossExposure(positions, marks = {}) {
  let gross = 0;
  for (const pos of positions || []) {
    gross += Math.abs(positionNotional(pos, marks[pos.symbol]));
  }
  return gross;
}

export function maintenanceRatio(account) {
  const equity = toNumber(account?.equity);
  const maint = toNumber(account?.maintenance_requirement);
  if (!(maint > 0)) return Infinity;
  return equity / maint;
}

export function evaluateHardStops(state, equity) {
  const eq = toNumber(equity);
  const open = toNumber(state.utcDayOpenEquity, eq);
  const peak = toNumber(state.allTimePeakEquity, eq);
  const daily = open > 0 ? eq / open - 1 : 0;
  const drawdown = peak > 0 ? 1 - eq / peak : 0;

  if (daily <= RISK.dailyLossStop + 1e-12) {
    state.dayLockState = "halt_loss";
    state.haltNewEntries = true;
    state.haltReason = "daily_loss_stop";
    state.dayGrossCap = 0;
    return { flatten: true, halt: true, reason: "daily_loss_stop", daily, drawdown };
  }

  if (drawdown + 1e-12 >= RISK.peakDrawdownStop) {
    state.dayLockState = "halt_dd";
    state.haltNewEntries = true;
    state.haltReason = "peak_drawdown_stop";
    state.dayGrossCap = 0;
    state.nextDayGrossCap = RISK.nextDayGrossAfterDd;
    state.recoverPeakEquity = peak;
    return { flatten: true, halt: true, reason: "peak_drawdown_stop", daily, drawdown };
  }

  return { flatten: false, halt: false, reason: null, daily, drawdown };
}

export function evaluateMarginGuard({ account, positions, marks }) {
  const equity = toNumber(account?.equity);
  const ratio = maintenanceRatio(account);
  const gross = grossExposure(positions, marks);
  const hardGross = equity * RISK.hardGrossCap;

  if (ratio < RISK.marginFlattenRatio) {
    return {
      action: "flatten",
      reason: "margin_flatten",
      ratio,
      gross,
      targetGross: 0,
    };
  }
  if (ratio < RISK.marginDeleverRatio || gross > hardGross + 1e-6) {
    return {
      action: "delever",
      reason: ratio < RISK.marginDeleverRatio ? "margin_delever" : "gross_hard_cap",
      ratio,
      gross,
      targetGross: RISK.marginDeleverGross,
    };
  }
  return { action: "none", reason: null, ratio, gross, targetGross: null };
}

export function scaleTargetsToGross(targets, equity, targetGross) {
  return applyGrossCap(targets, equity, targetGross);
}

/**
 * Combined UTC-day, profit-lock, leverage, and margin evaluation.
 */
export function evaluateRisk({ state, account, positions, marks, now = new Date() }) {
  const equity = toNumber(account?.equity);
  rollUtcDay(state, equity, now);

  if (state.recoverPeakEquity && equity >= state.recoverPeakEquity) {
    state.nextDayGrossCap = null;
    state.recoverPeakEquity = null;
    if (state.dayGrossCap === RISK.nextDayGrossAfterDd) state.dayGrossCap = null;
  }

  const stops = evaluateHardStops(state, equity);
  const profit = evaluateProfitLock(state, equity);
  const margin = evaluateMarginGuard({ account, positions, marks });

  let action = "trade";
  let flatten = false;
  let grossCap = RISK.maxTargetGross;
  let reason = null;

  if (state.nextDayGrossCap) grossCap = Math.min(grossCap, state.nextDayGrossCap);
  if (state.dayGrossCap !== null && state.dayGrossCap !== undefined) {
    grossCap = Math.min(grossCap, state.dayGrossCap);
  }

  if (stops.flatten || margin.action === "flatten" || profit.dayLockState === "flatten") {
    action = "flatten";
    flatten = true;
    grossCap = 0;
    reason = stops.reason || margin.reason || "profit_lock_flatten";
  } else if (margin.action === "delever") {
    action = "delever";
    grossCap = Math.min(grossCap, margin.targetGross);
    reason = margin.reason;
  } else if (profit.dayLockState === "trim" || profit.dayLockState === "bank") {
    action = "trim";
    reason = profit.dayLockState === "bank" ? "big_day_bank" : "profit_lock_trim";
  } else if (state.haltNewEntries) {
    action = "halt";
    flatten = true;
    grossCap = 0;
    reason = state.haltReason;
  }

  return {
    equity,
    action,
    flatten,
    haltNewEntries: Boolean(state.haltNewEntries) || flatten,
    grossCap,
    reason,
    stops,
    profit,
    margin,
    dayGain: dayGain(state, equity),
    dayLockState: state.dayLockState,
  };
}

export function enforceTargetGuards(targets, { equity, grossCap, haltNewEntries }) {
  let next = applyGrossCap(targets, equity, Math.min(grossCap ?? RISK.maxTargetGross, RISK.hardGrossCap));
  if (haltNewEntries) {
    // Halt blocks new risk; existing targets may only shrink toward zero via caller flatten/trim.
    const reduced = {};
    for (const [symbol, notional] of Object.entries(next)) {
      reduced[symbol] = 0;
    }
    next = reduced;
  }
  // Per-name cap
  const eq = toNumber(equity);
  for (const symbol of Object.keys(next)) {
    const cap = RISK.maxNameFrac * eq;
    if (Math.abs(next[symbol]) > cap) next[symbol] = Math.sign(next[symbol]) * cap;
  }
  return next;
}
