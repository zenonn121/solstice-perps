import { RISK } from "./config.mjs";
import { assertOrderInstrument } from "./instruments.mjs";
import { nextOrderSeq } from "./state.mjs";
import {
  formatDecimal,
  quantizeDown,
  qtyToString,
  roundHyperliquidPrice,
  roundPassivePrice,
  toNumber,
} from "./decimal.mjs";

const COMMIT8_RE = /^[0-9a-f]{8}$/;
const TAG_RE = /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/;

export function validateCommit8(commit8) {
  return typeof commit8 === "string" && COMMIT8_RE.test(commit8);
}

export function assertCommit8(commit8) {
  if (!validateCommit8(commit8)) {
    const err = new Error("RACE_COMMIT8 must be exactly 8 lowercase hex characters");
    err.code = "INVALID_COMMIT8";
    throw err;
  }
  return commit8;
}

export function formatClientOrderId(commit8, seq) {
  assertCommit8(commit8);
  const n = Number(seq);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error("Order sequence must be a positive integer");
  }
  return `mf1.${commit8}.${n}`;
}

export function isValidOrderTag(clientOrderId, commit8) {
  if (typeof clientOrderId !== "string" || !TAG_RE.test(clientOrderId)) return false;
  if (commit8 && !clientOrderId.startsWith(`mf1.${commit8}.`)) return false;
  return true;
}

export function allocateClientOrderId(state, commit8) {
  const seq = nextOrderSeq(state);
  return formatClientOrderId(commit8, seq);
}

export function chunkNotionals(totalNotional, equity, maxOrderFrac = RISK.maxOrderFrac) {
  const total = Math.abs(toNumber(totalNotional));
  const cap = Math.max(0, toNumber(equity) * maxOrderFrac);
  if (!(total > 0) || !(cap > 0)) return [];
  const chunks = [];
  let remaining = total;
  while (remaining > 1e-9) {
    const piece = Math.min(cap, remaining);
    chunks.push(piece);
    remaining -= piece;
  }
  return chunks;
}

export function qtyFromNotional(notional, price, instrument) {
  const px = toNumber(price);
  if (!(px > 0)) return 0;
  const raw = Math.abs(toNumber(notional)) / px;
  return quantizeDown(raw, instrument.qty_increment);
}

export function isDust(notional, minTradeNotional = RISK.minTradeNotional) {
  return Math.abs(toNumber(notional)) < minTradeNotional;
}

/**
 * Split an opening/adding order into chunks of <= maxOrderFrac of equity,
 * quantized to qty_increment / min_qty, dropping dust below minTradeNotional.
 */
export function splitOpenOrder({
  symbol,
  side,
  targetNotional,
  equity,
  price,
  instrument,
  maxOrderFrac = RISK.maxOrderFrac,
  minTradeNotional = RISK.minTradeNotional,
}) {
  const chunks = [];
  for (const notion of chunkNotionals(targetNotional, equity, maxOrderFrac)) {
    if (isDust(notion, minTradeNotional)) continue;
    const qty = qtyFromNotional(notion, price, instrument);
    const minQty = toNumber(instrument.min_qty, toNumber(instrument.qty_increment));
    if (!(qty >= minQty) || qty <= 0) continue;
    const actualNotional = qty * toNumber(price);
    if (isDust(actualNotional, minTradeNotional)) continue;
    if (actualNotional > toNumber(equity) * RISK.venueOpenOrderFrac + 1e-6) {
      // Safety: never emit a chunk that could breach the venue 25% opening cap.
      const cappedQty = qtyFromNotional(toNumber(equity) * maxOrderFrac, price, instrument);
      if (!(cappedQty >= minQty)) continue;
      chunks.push({
        symbol,
        side,
        qty: cappedQty,
        notional: cappedQty * toNumber(price),
        reduceOnly: false,
      });
      continue;
    }
    chunks.push({
      symbol,
      side,
      qty,
      notional: actualNotional,
      reduceOnly: false,
    });
  }
  return chunks;
}

export function buildReduceOnlyChunks({
  symbol,
  positionQty,
  closeQty,
  price,
  instrument,
  equity,
  maxOrderFrac = RISK.maxOrderFrac,
  allowDust = false,
}) {
  const held = toNumber(positionQty);
  if (held === 0) return [];
  const want = Math.min(Math.abs(toNumber(closeQty ?? held)), Math.abs(held));
  const side = held > 0 ? "sell" : "buy";
  const px = toNumber(price);
  const chunks = [];
  let remaining = quantizeDown(want, instrument.qty_increment);
  const minQty = toNumber(instrument.min_qty, toNumber(instrument.qty_increment));
  // Closing a remainder smaller than min_qty is allowed by the venue when it flats the book.
  if (remaining > 0 && remaining < minQty && nearlyFlat(remaining, Math.abs(held), minQty)) {
    remaining = Math.abs(held);
  }
  const maxQty = px > 0 && equity > 0
    ? Math.max(minQty, quantizeDown((equity * maxOrderFrac) / px, instrument.qty_increment) || minQty)
    : remaining;

  while (remaining > 0) {
    let qty = remaining;
    if (maxQty > 0 && remaining - maxQty > minQty) qty = maxQty;
    qty = Math.min(qty, remaining, Math.abs(held));
    if (qty <= 0) break;
    if (!allowDust && qty * px < RISK.minTradeNotional && remaining - qty > 0) {
      break;
    }
    chunks.push({
      symbol,
      side,
      qty,
      notional: qty * px,
      reduceOnly: true,
    });
    remaining = Number((remaining - qty).toFixed(12));
    if (remaining < minQty && remaining > 0 && remaining < Math.abs(held)) {
      // leftover dust on a partial trim: stop rather than leave an untradeable crumb via a new open
      break;
    }
  }
  return chunks;
}

function nearlyFlat(remaining, held, minQty) {
  return remaining <= held && (held - remaining < minQty || remaining < minQty);
}

/**
 * Convert an internal intent into the predicted.gg order body.
 * The venue schema has additionalProperties: false and no reduce_only field;
 * reduce-only is enforced by capping qty to the open position and sending
 * position_effect: "close".
 */
export function toVenueOrder(intent, { clientOrderId, catalog }) {
  const inst = assertOrderInstrument(intent.symbol, catalog);
  const qty = qtyToString(intent.qty, inst.qty_increment);
  if (!(toNumber(qty) > 0) && !intent.allowZeroClose) {
    throw new Error(`Refusing zero qty order for ${intent.symbol}`);
  }
  const body = {
    client_order_id: clientOrderId,
    symbol: intent.symbol,
    asset_class: "crypto",
    side: intent.side,
    type: intent.type || "market",
    time_in_force: "gtc",
    qty,
  };
  if (intent.reduceOnly) {
    body.position_effect = "close";
  } else {
    body.position_effect = "open";
  }
  if (intent.stopPrice) {
    body.type = "stop";
    body.stop_price = formatDecimal(
      roundHyperliquidPrice(intent.stopPrice, inst.price_increment),
      8,
    );
  } else if (intent.limitPrice) {
    body.limit_price = formatDecimal(
      roundHyperliquidPrice(intent.limitPrice, inst.price_increment),
      8,
    );
    body.type = "limit";
  }
  return body;
}

export function planRebalanceOrders({
  symbol,
  currentQty,
  targetNotional,
  price,
  equity,
  instrument,
  minTradeNotional = RISK.minTradeNotional,
  maxOrderFrac = RISK.maxOrderFrac,
}) {
  const px = toNumber(price);
  const held = toNumber(currentQty);
  const currentNotional = held * px;
  const target = toNumber(targetNotional);
  const orders = [];

  if (!(px > 0)) return orders;

  const currentSign = Math.sign(held);
  const targetSign = Math.sign(target);
  const flipping = currentSign !== 0 && targetSign !== 0 && currentSign !== targetSign;
  const flattening = currentSign !== 0 && targetSign === 0;

  if (flattening || flipping) {
    orders.push(
      ...buildReduceOnlyChunks({
        symbol,
        positionQty: held,
        closeQty: Math.abs(held),
        price: px,
        instrument,
        equity,
        maxOrderFrac,
        allowDust: true,
      }),
    );
    if (flattening) return orders.map((o) => ({ ...o, urgent: true, fullClose: true }));
    // Open the new side only after the close; caller should send close first and wait if needed.
    orders.push(
      ...splitOpenOrder({
        symbol,
        side: target > 0 ? "buy" : "sell",
        targetNotional: Math.abs(target),
        equity,
        price: px,
        instrument,
        maxOrderFrac,
        minTradeNotional,
      }),
    );
    return orders;
  }

  const deltaNotional = target - currentNotional;
  const fullClose = targetSign === 0 && currentSign !== 0;
  if (!fullClose && Math.abs(deltaNotional) < minTradeNotional && currentSign === targetSign) return orders;

  const reducing =
    currentSign !== 0 &&
    ((currentSign > 0 && deltaNotional < 0) || (currentSign < 0 && deltaNotional > 0));

  if (reducing) {
    const closeNotional = Math.min(Math.abs(deltaNotional), Math.abs(currentNotional));
    const closingAll = closeNotional + 1e-9 >= Math.abs(currentNotional);
    if (!closingAll && closeNotional < minTradeNotional) return orders;
    const closeQty = closeNotional / px;
    orders.push(
      ...buildReduceOnlyChunks({
        symbol,
        positionQty: held,
        closeQty: closingAll ? Math.abs(held) : closeQty,
        price: px,
        instrument,
        equity,
        maxOrderFrac,
        allowDust: closingAll,
      }),
    );
    return orders.map((o) => ({ ...o, urgent: true, fullClose: closingAll }));
  }

  orders.push(
    ...splitOpenOrder({
      symbol,
      side: deltaNotional > 0 ? "buy" : "sell",
      targetNotional: Math.abs(deltaNotional),
      equity,
      price: px,
      instrument,
      maxOrderFrac,
      minTradeNotional,
    }),
  );
  return orders;
}

export function firstSafeOrder(planned) {
  if (!planned.length) return null;
  // Never mix a close and a subsequent open in the same send for one symbol.
  return planned[0];
}

export function sameTickOrders(planned) {
  if (!planned.length) return [];
  // A flip still closes first; opens wait until the next tick after the book is flat.
  if (planned[0].reduceOnly && planned.some((o) => !o.reduceOnly)) {
    return planned.filter((o) => o.reduceOnly);
  }
  return planned;
}

export function hasFreshBook(market) {
  const bid = toNumber(market?.bid);
  const ask = toNumber(market?.ask);
  return Boolean(market?.bookFresh !== false && bid > 0 && ask > 0 && ask >= bid);
}

export function touchLimitPrice({ side, bid, ask, instrument, offsetTicks = 1 }) {
  const bestBid = toNumber(bid);
  const bestAsk = toNumber(ask);
  if (!(bestBid > 0) || !(bestAsk > 0) || bestAsk < bestBid) return 0;
  const increment = instrument?.price_increment || "0.01";
  const tick = toNumber(increment, 0.01) || 0.01;
  const raw = side === "buy" ? bestBid - offsetTicks * tick : bestAsk + offsetTicks * tick;
  const rounded = roundPassivePrice(raw, increment, side);
  if (!(rounded > 0)) return 0;
  if (side === "buy" && rounded >= bestAsk) return 0;
  if (side === "sell" && rounded <= bestBid) return 0;
  return rounded;
}

export function decorateEntryIntent(intent, market, instrument, { riskExit = false } = {}) {
  if (intent.protective || intent.stopPrice) {
    return { ...intent, type: "stop" };
  }
  if (riskExit || intent.riskExit) {
    return { ...intent, type: "market", urgent: true, riskExit: true };
  }
  if (!hasFreshBook(market)) {
    return { ...intent, type: "limit", skip: true, skipReason: "no_fresh_book" };
  }
  const limitPrice = touchLimitPrice({
    side: intent.side,
    bid: market.bid,
    ask: market.ask,
    instrument,
  });
  if (!(limitPrice > 0)) {
    return { ...intent, type: "limit", skip: true, skipReason: "limit_would_cross" };
  }
  return {
    ...intent,
    type: "limit",
    urgent: false,
    limitPrice,
  };
}

export function remainingNeededQty({ currentQty, targetNotional, price, reduceOnly }) {
  const px = toNumber(price);
  if (!(px > 0)) return 0;
  const held = toNumber(currentQty);
  const targetQty = toNumber(targetNotional) / px;
  if (reduceOnly) {
    if (held === 0) return 0;
    if (Math.sign(held) === Math.sign(targetQty) && Math.abs(targetQty) < Math.abs(held)) {
      return Math.abs(held) - Math.abs(targetQty);
    }
    if (targetQty === 0 || Math.sign(held) !== Math.sign(targetQty)) return Math.abs(held);
    return 0;
  }
  if (held === 0) return Math.abs(targetQty);
  if (Math.sign(held) !== Math.sign(targetQty) && targetQty !== 0) return Math.abs(targetQty);
  return Math.max(0, Math.abs(targetQty) - Math.abs(held));
}
