import { RISK } from "./config.mjs";
import { roundHyperliquidPrice, toNumber } from "./decimal.mjs";

export function protectiveStopDistance(equity, gross) {
  const eq = toNumber(equity);
  const lev = eq > 0 ? Math.max(toNumber(gross) / eq, 0.25) : 1;
  return RISK.protectiveStopLossFrac / lev;
}

export function stopPriceForPosition({ qty, mark, distance, instrument }) {
  const px = toNumber(mark);
  const dist = Math.max(toNumber(distance), 0.001);
  const raw = toNumber(qty) > 0 ? px * (1 - dist) : px * (1 + dist);
  return roundHyperliquidPrice(raw, instrument?.price_increment || "0.01");
}

export function stopNeedsUpdate({ existing, qty, stopPrice }) {
  if (!existing) return true;
  const prevQty = Math.abs(toNumber(existing.qty));
  const nextQty = Math.abs(toNumber(qty));
  if (!(prevQty > 0) || !(nextQty > 0)) return true;
  const sizeChange = Math.abs(nextQty - prevQty) / prevQty;
  if (sizeChange > RISK.stopSizeChangeFrac) return true;
  const prevStop = toNumber(existing.stopPrice ?? existing.stop_price);
  const nextStop = toNumber(stopPrice);
  if (!(prevStop > 0) || !(nextStop > 0)) return true;
  return Math.abs(nextStop - prevStop) / prevStop > RISK.stopUpdateFrac;
}

export function findProtectiveStop(orders, symbol) {
  return (orders || []).find((order) => {
    const type = String(order.type || "").toLowerCase();
    if (type !== "stop" && type !== "stop_limit") return false;
    if (order.symbol !== symbol) return false;
    const status = String(order.status || "").toLowerCase();
    return status === "accepted" || status === "partially_filled" || status === "open";
  });
}

export function buildProtectiveStopIntent({ symbol, qty, mark, equity, gross, instrument }) {
  const held = toNumber(qty);
  if (!held) return null;
  const distance = protectiveStopDistance(equity, gross);
  const stopPrice = stopPriceForPosition({ qty: held, mark, distance, instrument });
  return {
    symbol,
    side: held > 0 ? "sell" : "buy",
    qty: Math.abs(held),
    type: "stop",
    stopPrice,
    reduceOnly: true,
    protective: true,
    urgent: true,
  };
}
