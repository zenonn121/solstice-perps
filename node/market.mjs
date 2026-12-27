import { BASE_TO_SYMBOL, SYMBOL_TO_BASE } from "./config.mjs";
import { parsePredictedQuotes } from "./api.mjs";
import { appendQuoteHistory } from "./state.mjs";
import { requestJson } from "./http.mjs";
import { toNumber } from "./decimal.mjs";

export const HYPERLIQUID_INFO_URL = "https://api.hyperliquid.xyz/info";

export function parseMetaAndAssetCtxs(payload) {
  const out = {};
  if (!Array.isArray(payload) || payload.length < 2) return out;
  const [meta, ctxs] = payload;
  const universe = meta?.universe;
  if (!Array.isArray(universe) || !Array.isArray(ctxs)) return out;
  for (let i = 0; i < universe.length; i += 1) {
    const name = universe[i]?.name;
    const symbol = BASE_TO_SYMBOL[name];
    if (!symbol) continue;
    const ctx = ctxs[i] || {};
    const mark = toNumber(ctx.markPx ?? ctx.midPx ?? ctx.oraclePx);
    const prev = toNumber(ctx.prevDayPx);
    const change24h = prev > 0 && mark > 0 ? mark / prev - 1 : 0;
    out[symbol] = {
      symbol,
      base: name,
      mark,
      mid: toNumber(ctx.midPx, mark),
      oracle: toNumber(ctx.oraclePx, mark),
      prevDayPx: prev,
      change24h,
      funding: toNumber(ctx.funding),
      openInterest: toNumber(ctx.openInterest),
      dayNtlVlm: toNumber(ctx.dayNtlVlm),
      source: "hyperliquid",
    };
  }
  return out;
}

export function parseCandles(payload) {
  if (!Array.isArray(payload)) return [];
  return payload
    .map((row) => ({
      t: toNumber(row.t ?? row.T),
      o: toNumber(row.o),
      h: toNumber(row.h),
      l: toNumber(row.l),
      c: toNumber(row.c),
      v: toNumber(row.v),
    }))
    .filter((row) => row.c > 0)
    .sort((a, b) => a.t - b.t);
}

export function closesFromCandles(candles) {
  return candles.map((c) => c.c);
}

export function historyFromQuotes(series, now = Date.now()) {
  const rows = Array.isArray(series) ? series.filter((r) => r.px > 0).sort((a, b) => a.t - b.t) : [];
  if (rows.length < 2) {
    return { closes1h: [], closes15m: [], mark: rows.at(-1)?.px || 0 };
  }
  const mark = rows.at(-1).px;
  const closes15m = sampleCloses(rows, 15 * 60 * 1000, now, 64);
  const closes1h = sampleCloses(rows, 60 * 60 * 1000, now, 72);
  return { closes1h, closes15m, mark };
}

function sampleCloses(rows, stepMs, now, maxPoints) {
  const closes = [];
  let idx = 0;
  const start = now - stepMs * maxPoints;
  for (let t = start; t <= now; t += stepMs) {
    while (idx + 1 < rows.length && rows[idx + 1].t <= t) idx += 1;
    if (rows[idx] && rows[idx].t <= t) closes.push(rows[idx].px);
  }
  if (rows.length && (closes.length === 0 || closes.at(-1) !== rows.at(-1).px)) {
    closes.push(rows.at(-1).px);
  }
  return closes;
}

async function hlPost(body, { fetchImpl, sleepImpl } = {}) {
  const { body: parsed } = await requestJson(HYPERLIQUID_INFO_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    fetchImpl,
    sleepImpl,
    retries: 3,
  });
  return parsed;
}

export async function fetchHyperliquidMarket({ fetchImpl, sleepImpl, now = Date.now() } = {}) {
  const start1h = now - 80 * 3600 * 1000;
  const start15m = now - 20 * 3600 * 1000;
  const ctxPayload = await hlPost({ type: "metaAndAssetCtxs" }, { fetchImpl, sleepImpl });
  const quotes = parseMetaAndAssetCtxs(ctxPayload);
  const candles1h = {};
  const candles15m = {};
  const bases = Object.keys(BASE_TO_SYMBOL);
  await Promise.all(
    bases.map(async (base) => {
      const symbol = BASE_TO_SYMBOL[base];
      const [c1h, c15] = await Promise.all([
        hlPost(
          { type: "candleSnapshot", req: { coin: base, interval: "1h", startTime: start1h, endTime: now } },
          { fetchImpl, sleepImpl },
        ),
        hlPost(
          { type: "candleSnapshot", req: { coin: base, interval: "15m", startTime: start15m, endTime: now } },
          { fetchImpl, sleepImpl },
        ),
      ]);
      candles1h[symbol] = parseCandles(c1h);
      candles15m[symbol] = parseCandles(c15);
    }),
  );
  return { quotes, candles1h, candles15m, source: "hyperliquid" };
}

export function mergeMarketSnapshot({
  predictedQuotes = {},
  hyperliquid = null,
  state,
  now = Date.now(),
} = {}) {
  const symbols = Object.values(BASE_TO_SYMBOL);
  const markets = {};
  for (const symbol of symbols) {
    const hl = hyperliquid?.quotes?.[symbol];
    const pq = predictedQuotes[symbol];
    const mark = pq?.mark || hl?.mark || 0;
    if (mark > 0 && state) appendQuoteHistory(state, symbol, mark, now);

    let closes1h = hyperliquid?.candles1h?.[symbol] ? closesFromCandles(hyperliquid.candles1h[symbol]) : [];
    let closes15m = hyperliquid?.candles15m?.[symbol] ? closesFromCandles(hyperliquid.candles15m[symbol]) : [];
    let source = hl ? "hyperliquid" : pq ? "predicted" : "none";

    if (closes1h.length < 24) {
      const fallback = historyFromQuotes(state?.quoteHistory?.[symbol], now);
      if (fallback.closes1h.length > closes1h.length) {
        closes1h = fallback.closes1h;
        closes15m = fallback.closes15m.length ? fallback.closes15m : closes15m;
        source = source === "none" ? "state" : `${source}+state`;
      }
    }

    const liveMark = mark || closes1h.at(-1) || 0;
    markets[symbol] = {
      symbol,
      base: SYMBOL_TO_BASE[symbol],
      mark: liveMark,
      bid: pq?.bid || hl?.mid || liveMark,
      ask: pq?.ask || hl?.mid || liveMark,
      funding: hl?.funding ?? 0,
      change24h: hl?.change24h ?? inferChange24h(closes1h, liveMark),
      prevDayPx: hl?.prevDayPx || 0,
      closes1h,
      closes15m,
      source,
    };
  }
  return markets;
}

function inferChange24h(closes1h, mark) {
  if (!closes1h || closes1h.length < 25 || !(mark > 0)) return 0;
  const prev = closes1h[closes1h.length - 25];
  return prev > 0 ? mark / prev - 1 : 0;
}

export async function loadMarketData({ api, state, fetchImpl, sleepImpl, now = Date.now() } = {}) {
  let predictedQuotes = {};
  if (api?.tryGetQuotes) {
    try {
      const payload = await api.tryGetQuotes(Object.values(BASE_TO_SYMBOL));
      predictedQuotes = parsePredictedQuotes(payload);
    } catch {
      predictedQuotes = {};
    }
  }

  let hyperliquid = null;
  try {
    hyperliquid = await fetchHyperliquidMarket({ fetchImpl, sleepImpl, now });
  } catch {
    hyperliquid = null;
  }

  return mergeMarketSnapshot({ predictedQuotes, hyperliquid, state, now });
}
