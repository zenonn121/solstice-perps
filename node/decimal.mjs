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
