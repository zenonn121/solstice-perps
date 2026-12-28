/** Decimal helpers. Venue amounts travel as strings; sizing math uses numbers carefully. */

export function toNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function decimalPlaces(increment) {
  const s = String(increment);
  if (!s.includes(".")) return 0;
  return s.split(".")[1].replace(/0+$/, "").length || s.split(".")[1].length;
}

export function formatDecimal(value, places) {
  if (!Number.isFinite(value)) return "0";
  const p = Math.max(0, places ?? 8);
  const rounded = Number(value.toFixed(p));
  if (Object.is(rounded, -0)) return "0";
  return rounded.toFixed(p).replace(/\.?0+$/, "") || "0";
}

export function quantizeDown(qty, increment) {
  const q = toNumber(qty);
  const inc = toNumber(increment);
  if (!(inc > 0) || !(q > 0)) return 0;
  const steps = Math.floor((q + inc * 1e-10) / inc);
  const places = decimalPlaces(increment);
  return Number((steps * inc).toFixed(places));
}

export function quantizeNearest(qty, increment) {
  const q = toNumber(qty);
  const inc = toNumber(increment);
  if (!(inc > 0)) return 0;
  const steps = Math.round(q / inc);
  const places = decimalPlaces(increment);
  return Number((steps * inc).toFixed(places));
}

export function qtyToString(qty, increment) {
  const places = decimalPlaces(increment ?? "0.00000001");
  return formatDecimal(qty, places);
}

export function abs(n) {
  return Math.abs(toNumber(n));
}

export function sign(n) {
  const x = toNumber(n);
  if (x > 0) return 1;
  if (x < 0) return -1;
  return 0;
}

export function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

export function nearlyEqual(a, b, eps = 1e-9) {
  return Math.abs(toNumber(a) - toNumber(b)) <= eps;
}

export function quantizeUp(qty, increment) {
  const q = toNumber(qty);
  const inc = toNumber(increment);
  if (!(inc > 0) || !(q > 0)) return 0;
  const steps = Math.ceil((q - inc * 1e-10) / inc);
  const places = decimalPlaces(increment);
  return Number((steps * inc).toFixed(places));
}

function fiveSigAway(price, side) {
  if (!(price > 0) || Number.isInteger(price)) return price;
  const sig = Number(price.toPrecision(5));
  if (side === "buy") return sig <= price ? sig : Number((sig - Math.abs(sig) * 1e-5).toPrecision(5));
  return sig >= price ? sig : Number((sig + Math.abs(sig) * 1e-5).toPrecision(5));
}

/** Hyperliquid perps: multiple of price_increment, and at most 5 significant figures unless whole. */
export function roundHyperliquidPrice(price, increment = "0.01") {
  const px = toNumber(price);
  if (!(px > 0)) return 0;
  const inc = toNumber(increment, 0.01) || 0.01;
  let rounded = quantizeNearest(px, increment);
  if (!(rounded > 0)) rounded = px;
  if (Number.isInteger(rounded)) return rounded;
  const sig = Number(rounded.toPrecision(5));
  const stepped = quantizeNearest(sig, increment);
  return stepped > 0 ? stepped : sig;
}

/** Round a passive limit away from crossing: buys down, sells up. */
export function roundPassivePrice(price, increment = "0.01", side = "buy") {
  const px = toNumber(price);
  if (!(px > 0)) return 0;
  const stepped = side === "sell" ? quantizeUp(px, increment) : quantizeDown(px, increment);
  if (!(stepped > 0)) return 0;
  if (Number.isInteger(stepped)) return stepped;
  const sig = fiveSigAway(stepped, side);
  const again = side === "sell" ? quantizeUp(sig, increment) : quantizeDown(sig, increment);
  return again > 0 ? again : stepped;
}
