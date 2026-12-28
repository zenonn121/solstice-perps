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
      bid: toNumber(Array.isArray(ctx.impactPxs) ? ctx.impactPxs[0] : 0),
      ask: toNumber(Array.isArray(ctx.impactPxs) ? ctx.impactPxs[1] : 0),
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
      T: toNumber(row.T ?? row.t),
      o: toNumber(row.o),
      h: toNumber(row.h),
      l: toNumber(row.l),
      c: toNumber(row.c),
      v: toNumber(row.v),
    }))
    .filter((row) => row.c > 0)
    .sort((a, b) => a.t - b.t);
}

export function intervalMs(interval) {
  if (interval === "15m") return 15 * 60 * 1000;
  if (interval === "1h") return 60 * 60 * 1000;
  return 60 * 60 * 1000;
}

/** Drop the still-forming candle so momentum uses closed bars only. */
export function closedCandles(candles, now = Date.now(), interval = "1h") {
  const step = intervalMs(interval);
  return (candles || []).filter((row) => {
    const closeAt = row.T > row.t ? row.T : row.t + step - 1;
    return closeAt < now;
  });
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
  const lastClosed = Math.floor(now / stepMs) * stepMs;
  const start = lastClosed - stepMs * maxPoints;
  for (let t = start; t < lastClosed; t += stepMs) {
    while (idx + 1 < rows.length && rows[idx + 1].t <= t) idx += 1;
    if (rows[idx] && rows[idx].t <= t) closes.push(rows[idx].px);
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
      candles1h[symbol] = closedCandles(parseCandles(c1h), now, "1h");
      candles15m[symbol] = closedCandles(parseCandles(c15), now, "15m");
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

    let closes1h = hyperliquid?.candles1h?.[symbol]
      ? closesFromCandles(closedCandles(hyperliquid.candles1h[symbol], now, "1h"))
      : [];
    let closes15m = hyperliquid?.candles15m?.[symbol]
      ? closesFromCandles(closedCandles(hyperliquid.candles15m[symbol], now, "15m"))
      : [];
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
    const bookBid = pq?.bid || hl?.bid || 0;
    const bookAsk = pq?.ask || hl?.ask || 0;
    markets[symbol] = {
      symbol,
      base: SYMBOL_TO_BASE[symbol],
      mark: liveMark,
      bid: bookBid,
      ask: bookAsk,
      bookFresh: bookBid > 0 && bookAsk > 0 && bookAsk >= bookBid,
      funding: hl?.funding ?? 0,
      change24h: inferChange24h(closes1h, closes1h.at(-1) || liveMark) || hl?.change24h || 0,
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

export function parseL2Book(payload) {
  const levels = payload?.levels;
  if (!Array.isArray(levels) || levels.length < 2) return null;
  const bid = toNumber(levels[0]?.[0]?.px);
  const ask = toNumber(levels[1]?.[0]?.px);
  if (!(bid > 0) || !(ask > 0) || ask < bid) return null;
  return { bid, ask, time: toNumber(payload.time), source: "l2Book" };
}

export async function fetchHyperliquidBook(coin, { fetchImpl, sleepImpl } = {}) {
  const payload = await hlPost({ type: "l2Book", coin }, { fetchImpl, sleepImpl });
  return parseL2Book(payload);
}

export async function refreshBooks(markets, { fetchImpl, sleepImpl } = {}) {
  const next = { ...markets };
  await Promise.all(
    Object.values(BASE_TO_SYMBOL).map(async (symbol) => {
      const base = SYMBOL_TO_BASE[symbol];
      try {
        const book = await fetchHyperliquidBook(base, { fetchImpl, sleepImpl });
        if (!book) {
          next[symbol] = { ...(next[symbol] || { symbol }), bookFresh: false };
          return;
        }
        next[symbol] = {
          ...(next[symbol] || { symbol }),
          bid: book.bid,
          ask: book.ask,
          bookFresh: true,
          bookTime: book.time,
        };
      } catch {
        next[symbol] = { ...(next[symbol] || { symbol }), bookFresh: false };
      }
    }),
  );
  return next;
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
