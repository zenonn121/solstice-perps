import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function emptyState() {
  return {
    version: 1,
    orderSeq: 0,
    utcDay: null,
    utcDayOpenEquity: null,
    utcDayPeakEquity: null,
    allTimePeakEquity: null,
    dayLockState: "none",
    dayGrossCap: null,
    haltNewEntries: false,
    haltReason: null,
    nextDayGrossCap: null,
    recoverPeakEquity: null,
    quoteHistory: {},
    lastTargets: {},
    lastCycleAt: null,
    lastRebalanceAt: null,
    symbolOpenedAt: {},
    workingLimits: {},
    protectiveStops: {},
    stopsUnsupported: false,
    stopsRejectLogged: false,
    utcDayFeesBaseline: null,
    feeBaselineDay: null,
    utcDayFilledOpenNotional: 0,
    workingOpens: {},
    feeGuardTripped: false,
    feeGuardLogged: false,
    turnoverGuardLogged: false,
  };
}

export function loadState(path) {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    return { ...emptyState(), ...parsed };
  } catch (err) {
    if (err && err.code === "ENOENT") return emptyState();
    throw err;
  }
}

export function saveState(path, state) {
  const dir = dirname(path);
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
  renameSync(tmp, path);
}

export function nextOrderSeq(state) {
  const current = Number(state.orderSeq) || 0;
  state.orderSeq = current + 1;
  return state.orderSeq;
}

export function appendQuoteHistory(state, symbol, price, ts = Date.now(), maxAgeMs = 48 * 3600 * 1000) {
  if (!(price > 0)) return;
  if (!state.quoteHistory) state.quoteHistory = {};
  const series = Array.isArray(state.quoteHistory[symbol]) ? state.quoteHistory[symbol] : [];
  series.push({ t: ts, px: price });
  const cutoff = ts - maxAgeMs;
  state.quoteHistory[symbol] = series.filter((row) => row.t >= cutoff);
}
