import { ALLOWED_PERPS, FALLBACK_PRICE_INCREMENT, FALLBACK_QTY_INCREMENT } from "./config.mjs";
import { toNumber } from "./decimal.mjs";

const ALLOWED = new Set(ALLOWED_PERPS);

export function isSpotSymbol(symbol) {
  if (!symbol || typeof symbol !== "string") return false;
  if (symbol.includes("-PERP.")) return false;
  return /-(USD|USDT|USDC)$/i.test(symbol);
}

export function isAllowedPerpSymbol(symbol) {
  return ALLOWED.has(symbol);
}

/**
 * Strict perp gate: crypto + instrument_type perp + allowlisted Hyperliquid symbol.
 * Spot coins such as BTC-USD are rejected even if asset_class is crypto.
 */
export function isAllowedPerpInstrument(instrument) {
  if (!instrument || typeof instrument !== "object") return false;
  const symbol = instrument.symbol;
  if (!isAllowedPerpSymbol(symbol)) return false;
  if (isSpotSymbol(symbol)) return false;
  if (instrument.asset_class && instrument.asset_class !== "crypto") return false;
  const type = instrument.instrument_type ?? instrument.instrumentType;
  if (type && type !== "perp") return false;
  if (!type && !String(symbol).includes("-PERP.")) return false;
  const venue = String(instrument.venue || "").toUpperCase();
  if (venue && venue !== "HYPERLIQUID") return false;
  if (instrument.status && instrument.status !== "active" && instrument.close_only !== true) {
    return false;
  }
  return true;
}

export function filterPerpUniverse(items) {
  const list = Array.isArray(items) ? items : items?.items ?? [];
  const accepted = [];
  const rejected = [];
  for (const item of list) {
    if (isAllowedPerpInstrument(item)) accepted.push(normalizeInstrument(item));
    else rejected.push(item);
  }
  return { accepted, rejected };
}

export function normalizeInstrument(instrument) {
  const symbol = instrument.symbol;
  const qtyIncrement = instrument.qty_increment || FALLBACK_QTY_INCREMENT[symbol] || "0.0001";
  const minQty = instrument.min_qty || qtyIncrement;
  return {
    symbol,
    asset_class: instrument.asset_class || "crypto",
    instrument_type: instrument.instrument_type || "perp",
    venue: instrument.venue || "HYPERLIQUID",
    qty_increment: String(qtyIncrement),
    min_qty: String(minQty),
    price_increment: String(instrument.price_increment || FALLBACK_PRICE_INCREMENT[symbol] || "0.01"),
    multiplier: String(instrument.multiplier || "1"),
    tradable: instrument.tradable !== false,
    close_only: instrument.close_only === true,
    status: instrument.status || "active",
    shortable: instrument.shortable !== false,
  };
}

export function fallbackCatalog() {
  return ALLOWED_PERPS.map((symbol) =>
    normalizeInstrument({
      symbol,
      asset_class: "crypto",
      instrument_type: "perp",
      venue: "HYPERLIQUID",
      qty_increment: FALLBACK_QTY_INCREMENT[symbol],
      min_qty: FALLBACK_QTY_INCREMENT[symbol],
      price_increment: FALLBACK_PRICE_INCREMENT[symbol],
      multiplier: "1",
      tradable: true,
      status: "active",
    }),
  );
}

export function catalogBySymbol(instruments) {
  const map = new Map();
  for (const inst of instruments) map.set(inst.symbol, inst);
  return map;
}

export function assertOrderInstrument(symbol, catalog) {
  if (isSpotSymbol(symbol) || !isAllowedPerpSymbol(symbol)) {
    const err = new Error(`Rejected non-perp or out-of-universe symbol: ${symbol}`);
    err.code = "OUT_OF_CLASS";
    throw err;
  }
  const inst = catalog.get(symbol);
  if (!inst || !isAllowedPerpInstrument(inst)) {
    const err = new Error(`Instrument is not a verified Hyperliquid perp: ${symbol}`);
    err.code = "OUT_OF_CLASS";
    throw err;
  }
  return inst;
}

export function minQtyNumber(instrument) {
  return toNumber(instrument.min_qty, toNumber(instrument.qty_increment, 0));
}
