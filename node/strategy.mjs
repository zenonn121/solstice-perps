import { ALLOWED_PERPS, RISK } from "./config.mjs";
import { clamp, sign, toNumber } from "./decimal.mjs";

export function logReturn(from, to) {
  const a = toNumber(from);
  const b = toNumber(to);
  if (!(a > 0) || !(b > 0)) return 0;
  return Math.log(b / a);
}

export function ema(values, period) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i += 1) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function stdev(values) {
  if (!values.length) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const varSum = values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(varSum);
}

export function hourlyLogReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i += 1) {
    out.push(logReturn(closes[i - 1], closes[i]));
  }
  return out;
}

export function realizedHourlyVol(closes, lookback = 24) {
  const rets = hourlyLogReturns(closes).slice(-lookback);
  const vol = stdev(rets);
  // Floor hourly vol so a perfectly smooth drift cannot explode conviction.
  return Math.max(vol, 0.002);
}

export function horizonReturn(closes, hours) {
  if (!closes || closes.length < hours + 1) return 0;
  return logReturn(closes[closes.length - 1 - hours], closes[closes.length - 1]);
}

export function computeFeatures(market) {
  const closes1h = market?.closes1h ?? [];
  const closes15m = market?.closes15m ?? [];
  const lastClosed = closes1h.at(-1) || closes15m.at(-1) || 0;
  const mark = toNumber(market?.mark) || lastClosed || 0;
  const r1h = closes1h.length >= 2 ? horizonReturn(closes1h, 1) : horizonReturn(closes15m, 4);
  const r4h = closes1h.length >= 5 ? horizonReturn(closes1h, 4) : 0;
  const r12h = closes1h.length >= 13 ? horizonReturn(closes1h, 12) : 0;
  const r24h = closes1h.length >= 25
    ? horizonReturn(closes1h, 24)
    : Number.isFinite(market?.change24h) && market.change24h !== 0
      ? Math.log(1 + toNumber(market.change24h))
      : 0;
  const ema8 = ema(closes1h, 8);
  const ema21 = ema(closes1h, 21);
  const emaFast = ema8.at(-1) ?? lastClosed;
  const emaSlow = ema21.at(-1) ?? lastClosed;
  const emaPrev = ema8.length >= 2 ? ema8.at(-2) : emaFast;
  const emaSlope = emaPrev ? (emaFast - emaPrev) / Math.abs(emaPrev) : 0;
  const emaTrend = emaSlow ? (emaFast - emaSlow) / Math.abs(emaSlow) : 0;
  const vol = realizedHourlyVol(closes1h.length >= 8 ? closes1h : closes15m, 24);
  const change24h = closes1h.length >= 25
    ? Math.expm1(r24h)
    : toNumber(market?.change24h);
  return {
    symbol: market?.symbol,
    mark,
    r1h,
    r4h,
    r12h,
    r24h,
    change24h,
    funding: toNumber(market?.funding),
    emaSlope,
    emaTrend,
    vol,
    ready: closes1h.length >= 25 || closes15m.length >= 16,
  };
}

export function trendScore(features) {
  const { r4h, r12h, r24h, emaTrend, emaSlope, vol } = features;
  const alignedLong = r4h > 0 && r12h > 0 && r24h > 0;
  const alignedShort = r4h < 0 && r12h < 0 && r24h < 0;
  const raw = 0.40 * r4h + 0.35 * r12h + 0.25 * r24h + 0.12 * emaTrend + 0.08 * emaSlope;
  const denom = Math.max(vol * Math.sqrt(24), 1e-6);
  let score = raw / denom;
  if (alignedLong) score += 0.35;
  if (alignedShort) score -= 0.35;
  if (!alignedLong && !alignedShort) score *= 0.40;
  return score;
}

export function exhaustionFade(features, threshold = RISK.exhaustionMove) {
  const move = features.change24h || Math.expm1(features.r24h);
  const crowdedLong = features.funding >= RISK.crowdedFunding;
  const crowdedShort = features.funding <= -RISK.crowdedFunding;
  if (move > threshold && (features.r1h < 0 || crowdedLong)) {
    return { fade: true, direction: -1, reason: "upside_exhaustion" };
  }
  if (move < -threshold && (features.r1h > 0 || crowdedShort)) {
    return { fade: true, direction: 1, reason: "downside_exhaustion" };
  }
  return { fade: false, direction: 0, reason: null };
}

export function scoreSymbol(market) {
  const features = computeFeatures(market);
  const fade = exhaustionFade(features);
  let score = trendScore(features);
  let mode = "trend";
  if (fade.fade) {
    const fadeMag = Math.max(0.55, Math.min(1.8, Math.abs(features.change24h) / RISK.exhaustionMove));
    score = fade.direction * fadeMag;
    mode = "fade";
  }
  const direction = sign(score);
  const conviction = Math.abs(score);
  return {
    ...features,
    score,
    direction,
    conviction,
    mode,
    fadeReason: fade.reason,
  };
}

export function rankSignals(
  markets,
  {
    minConviction = RISK.entryConviction,
    topMax = RISK.topNamesMax,
  } = {},
) {
  const scored = ALLOWED_PERPS.map((symbol) => scoreSymbol({ symbol, ...(markets[symbol] || {}) }))
    .filter((row) => row.ready && row.mark > 0)
    .sort((a, b) => b.conviction - a.conviction);

  const picked = scored
    .filter((row) => row.conviction >= minConviction && row.direction !== 0)
    .slice(0, topMax);
  return { scored, picked };
}

export function heldDirection(qty) {
  return sign(qty);
}

export function shouldRebalance(state, now = Date.now()) {
  if (!state?.lastRebalanceAt) return true;
  const last = Date.parse(state.lastRebalanceAt);
  if (!Number.isFinite(last)) return true;
  return now - last >= RISK.rebalanceIntervalMs;
}

export function holdAgeMs(state, symbol, now = Date.now()) {
  const opened = state?.symbolOpenedAt?.[symbol];
  if (!opened) return Infinity;
  const ts = Date.parse(opened);
  if (!Number.isFinite(ts)) return Infinity;
  return now - ts;
}

export function applyHoldHysteresis({
  scored,
  picked,
  positions,
  state,
  now = Date.now(),
  riskStop = false,
} = {}) {
  const bySymbol = new Map((scored || []).map((row) => [row.symbol, row]));
  const held = [];
  for (const pos of positions || []) {
    const qty = toNumber(pos.qty);
    if (!qty || !ALLOWED_PERPS.includes(pos.symbol)) continue;
    held.push({ symbol: pos.symbol, qty, direction: heldDirection(qty) });
  }

  const selected = [];
  const selectedSet = new Set();

  for (const pos of held) {
    const row = bySymbol.get(pos.symbol);
    const sameDir = row && row.direction === pos.direction;
    const conviction = sameDir ? row.conviction : 0;
    const reversed =
      row &&
      row.direction !== 0 &&
      row.direction !== pos.direction &&
      row.conviction >= RISK.reverseConviction;
    const age = holdAgeMs(state, pos.symbol, now);
    const minHoldActive = age < RISK.minHoldMs && !riskStop && !reversed;

    if (riskStop) continue;
    if (minHoldActive || (sameDir && conviction >= RISK.holdConviction)) {
      const kept = row
        ? { ...row, direction: pos.direction, score: pos.direction * Math.max(row.conviction, RISK.holdConviction) }
        : {
            symbol: pos.symbol,
            direction: pos.direction,
            conviction: RISK.holdConviction,
            score: pos.direction * RISK.holdConviction,
            vol: 0.01,
            mark: toNumber(pos.mark_price),
            mode: "hold",
          };
      selected.push(kept);
      selectedSet.add(pos.symbol);
    }
  }

  for (const row of picked || []) {
    if (selected.length >= RISK.topNamesMax) break;
    if (selectedSet.has(row.symbol)) continue;
    if (row.conviction < RISK.entryConviction) continue;
    selected.push(row);
    selectedSet.add(row.symbol);
  }

  return selected.slice(0, RISK.topNamesMax);
}

export function portfolioDailyVol(picked) {
  if (!picked.length) return RISK.targetDailyVol;
  const avgHourly = picked.reduce((s, row) => s + row.vol, 0) / picked.length;
  return avgHourly * Math.sqrt(24);
}

export function targetGrossLeverage({
  picked,
  convictionHigh,
  volCalm,
  grossCap = RISK.maxTargetGross,
} = {}) {
  let gross = RISK.targetGross;
  if (convictionHigh && volCalm) gross = RISK.highConvictionGross;
  const dailyVol = portfolioDailyVol(picked);
  const scale = clamp(RISK.targetDailyVol / Math.max(dailyVol, 1e-6), 0.35, 1);
  gross *= scale;
  gross = Math.min(gross, RISK.maxTargetGross, grossCap ?? RISK.maxTargetGross);
  return { gross, dailyVol, scale };
}

export function allocateTargets({
  picked,
  equity,
  grossCap = RISK.maxTargetGross,
  maxNameFrac = RISK.maxNameFrac,
} = {}) {
  const eq = toNumber(equity);
  const targets = Object.fromEntries(ALLOWED_PERPS.map((s) => [s, 0]));
  if (!(eq > 0) || !picked.length) {
    return { targets, gross: 0, leverage: 0, dailyVol: 0 };
  }

  const convictionHigh = picked.every((p) => p.conviction >= 0.8);
  const volCalm = portfolioDailyVol(picked) <= RISK.targetDailyVol * 1.05;
  const { gross, dailyVol } = targetGrossLeverage({ picked, convictionHigh, volCalm, grossCap });

  const invVol = picked.map((row) => ({
    ...row,
    weight: 1 / Math.max(row.vol, 1e-6),
  }));
  const weightSum = invVol.reduce((s, row) => s + row.weight, 0) || 1;

  let allocated = 0;
  for (const row of invVol) {
    const rawFrac = (row.weight / weightSum) * gross;
    const frac = Math.min(rawFrac, maxNameFrac);
    const notional = frac * eq * row.direction;
    targets[row.symbol] = notional;
    allocated += Math.abs(notional);
  }

  return {
    targets,
    gross: allocated,
    leverage: allocated / eq,
    dailyVol,
    requestedGross: gross,
  };
}

export function applyTurnoverDeadband({
  currentNotionals,
  targets,
  equity,
  deadbandFrac = RISK.turnoverDeadbandFrac,
  topSet,
} = {}) {
  const eq = toNumber(equity);
  const band = deadbandFrac * eq;
  const next = {};
  const selected = topSet instanceof Set ? topSet : new Set(topSet || Object.keys(targets).filter((s) => targets[s]));
  for (const symbol of ALLOWED_PERPS) {
    const current = toNumber(currentNotionals?.[symbol]);
    const target = toNumber(targets?.[symbol]);
    const inTop = selected.has(symbol) && target !== 0;
    if (!inTop) {
      next[symbol] = current !== 0 && !selected.has(symbol) ? 0 : 0;
      continue;
    }
    if (current === 0) {
      next[symbol] = target;
      continue;
    }
    const flipped = sign(current) !== sign(target);
    if (flipped) {
      next[symbol] = target;
      continue;
    }
    if (Math.abs(target - current) > band) {
      next[symbol] = target;
      continue;
    }
    next[symbol] = current;
  }
  return next;
}

export function currentNotionalsFrom(positions, markets) {
  const currentNotionals = {};
  for (const symbol of ALLOWED_PERPS) {
    const pos = (positions || []).find((p) => p.symbol === symbol);
    const mark = markets[symbol]?.mark || toNumber(pos?.mark_price);
    const qty = toNumber(pos?.qty);
    currentNotionals[symbol] = qty * mark;
  }
  return currentNotionals;
}

export function buildStrategyTargets({
  markets,
  positions,
  equity,
  grossCap,
  state,
  now = Date.now(),
  riskStop = false,
  allowRebalance = true,
} = {}) {
  const { scored, picked: ranked } = rankSignals(markets);
  const currentNotionals = currentNotionalsFrom(positions, markets);

  if (!allowRebalance && !riskStop) {
    return {
      scored,
      picked: ranked,
      allocation: { targets: { ...currentNotionals }, gross: 0, leverage: 0, dailyVol: 0 },
      currentNotionals,
      targets: { ...currentNotionals },
      topSet: new Set(Object.keys(currentNotionals).filter((s) => currentNotionals[s])),
      rebalanced: false,
    };
  }

  const picked = applyHoldHysteresis({
    scored,
    picked: ranked,
    positions,
    state,
    now,
    riskStop,
  });
  const allocation = allocateTargets({ picked, equity, grossCap });
  const topSet = new Set(picked.map((p) => p.symbol));
  const targets = applyTurnoverDeadband({
    currentNotionals,
    targets: allocation.targets,
    equity,
    topSet,
  });
  return { scored, picked, allocation, currentNotionals, targets, topSet, rebalanced: true };
}
