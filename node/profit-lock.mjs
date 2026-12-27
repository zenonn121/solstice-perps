import { RISK } from "./config.mjs";
import { toNumber } from "./decimal.mjs";

const LOCK_RANK = Object.freeze({
  none: 0,
  trim: 1,
  bank: 2,
  flatten: 3,
  halt_loss: 4,
  halt_dd: 4,
});

const EPS = 1e-10;

function gte(value, threshold) {
  return value + EPS >= threshold;
}

function lte(value, threshold) {
  return value - EPS <= threshold;
}

export function utcDayKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return d.toISOString().slice(0, 10);
}

export function lockRank(stateName) {
  return LOCK_RANK[stateName] ?? 0;
}

export function rollUtcDay(state, equity, now = new Date()) {
  const day = utcDayKey(now);
  const eq = toNumber(equity);
  const rolled = state.utcDay && state.utcDay !== day;
  if (!state.utcDay || rolled) {
    const previousCap = state.nextDayGrossCap;
    const recoverPeak = state.recoverPeakEquity;
    state.utcDay = day;
    state.utcDayOpenEquity = eq;
    state.utcDayPeakEquity = eq;
    state.dayLockState = "none";
    state.dayGrossCap = previousCap ?? null;
    state.haltNewEntries = false;
    state.haltReason = null;
    if (recoverPeak && eq >= recoverPeak) {
      state.nextDayGrossCap = null;
      state.recoverPeakEquity = null;
      state.dayGrossCap = null;
    }
  }
  if (!(state.utcDayOpenEquity > 0)) state.utcDayOpenEquity = eq;
  state.utcDayPeakEquity = Math.max(toNumber(state.utcDayPeakEquity, eq), eq);
  state.allTimePeakEquity = Math.max(toNumber(state.allTimePeakEquity, eq), eq);
  return { rolled: Boolean(rolled), day };
}

export function dayGain(state, equity) {
  const open = toNumber(state.utcDayOpenEquity);
  if (!(open > 0)) return 0;
  return toNumber(equity) / open - 1;
}

export function peakGain(state) {
  const open = toNumber(state.utcDayOpenEquity);
  if (!(open > 0)) return 0;
  return toNumber(state.utcDayPeakEquity) / open - 1;
}

export function givebackFraction(state, equity) {
  const peak = peakGain(state);
  if (!(peak > 0)) return 0;
  const current = dayGain(state, equity);
  return Math.max(0, (peak - current) / peak);
}

function tightenLock(state, nextState, grossCap) {
  if (lockRank(nextState) > lockRank(state.dayLockState)) {
    state.dayLockState = nextState;
  }
  if (grossCap !== undefined && grossCap !== null) {
    if (state.dayGrossCap === null || state.dayGrossCap === undefined) state.dayGrossCap = grossCap;
    else state.dayGrossCap = Math.min(state.dayGrossCap, grossCap);
  }
}

/**
 * Intraday trailing profit-lock. Never loosens within the same UTC day.
 */
export function evaluateProfitLock(state, equity) {
  const gain = dayGain(state, equity);
  const peak = peakGain(state);
  const giveback = givebackFraction(state, equity);
  const armed = gte(peak, RISK.profitLockArm) || lockRank(state.dayLockState) >= lockRank("trim");

  if (gte(gain, RISK.bigDayGain) || state.dayLockState === "bank") {
    tightenLock(state, "bank", RISK.bigDayGross);
  }

  const flattenGiveback =
    state.dayLockState === "bank" || lockRank(state.dayLockState) >= lockRank("bank")
      ? RISK.bigDayFlattenGiveback
      : RISK.profitLockFlattenGiveback;

  if (armed && (gte(giveback, flattenGiveback) || lte(gain, RISK.profitLockFlattenFloor))) {
    tightenLock(state, "flatten", 0);
    state.haltNewEntries = true;
    state.haltReason = state.haltReason || "profit_lock_flatten";
  } else if (armed && gte(giveback, RISK.profitLockTrimGiveback)) {
    tightenLock(state, state.dayLockState === "bank" ? "bank" : "trim", RISK.profitLockTrimGross);
  }

  if (state.dayLockState === "flatten" || state.dayLockState === "halt_loss" || state.dayLockState === "halt_dd") {
    state.haltNewEntries = true;
    state.dayGrossCap = 0;
  }

  return {
    dayLockState: state.dayLockState,
    dayGrossCap: state.dayGrossCap,
    haltNewEntries: Boolean(state.haltNewEntries),
    gain,
    peakGain: peak,
    giveback,
    armed,
    flatten: state.dayLockState === "flatten" || state.dayGrossCap === 0 && state.haltNewEntries,
  };
}

export function applyGrossCap(targets, equity, grossCap) {
  if (grossCap === null || grossCap === undefined) return { ...targets };
  const eq = toNumber(equity);
  const capNotional = Math.max(0, grossCap) * eq;
  const gross = Object.values(targets).reduce((s, v) => s + Math.abs(toNumber(v)), 0);
  if (!(gross > capNotional) || !(gross > 0)) {
    if (grossCap === 0) {
      return Object.fromEntries(Object.keys(targets).map((k) => [k, 0]));
    }
    return { ...targets };
  }
  const scale = capNotional / gross;
  const next = {};
  for (const [symbol, notional] of Object.entries(targets)) {
    next[symbol] = toNumber(notional) * scale;
  }
  return next;
}
