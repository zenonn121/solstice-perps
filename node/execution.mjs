import { RISK } from "./config.mjs";
import { toNumber } from "./decimal.mjs";
import { isProtectiveStop } from "./pending.mjs";
import {
  decorateEntryIntent,
  remainingNeededQty,
  splitOpenOrder,
  buildReduceOnlyChunks,
} from "./orders.mjs";

export function isWorkingLimit(order) {
  if (!order || isProtectiveStop(order)) return false;
  const type = String(order.type || "").toLowerCase();
  if (type !== "limit") return false;
  const status = String(order.status || "").toLowerCase();
  return status === "accepted" || status === "partially_filled";
}

export function remainingOrderQty(order) {
  return Math.max(0, toNumber(order?.qty) - toNumber(order?.filled_qty));
}

export function workingLimitAgeMs(work, now) {
  const placedAt = Date.parse(work?.placedAt);
  if (!Number.isFinite(placedAt)) return Infinity;
  return now.getTime() - placedAt;
}

export function shouldCancelInsteadOfRepost({ kind, feeGuard, haltNewEntries, riskAction }) {
  if (kind === "entry") {
    return Boolean(feeGuard || haltNewEntries || riskAction === "delever" || riskAction === "trim" || riskAction === "flatten");
  }
  return riskAction === "flatten" || riskAction === "delever" || riskAction === "trim";
}

export function nextRepostAction({ kind, reposts, ageMs }) {
  if (ageMs < RISK.limitFallbackMs) return "wait";
  if (kind === "entry") {
    if (reposts >= RISK.maxEntryReposts) return "cancel";
    return "repost";
  }
  if (reposts >= RISK.maxExitReposts) return "market";
  return "repost";
}

export function chunkRepostQty({
  symbol,
  side,
  remainingQty,
  currentQty,
  targetNotional,
  price,
  equity,
  instrument,
  reduceOnly,
}) {
  const needed = remainingNeededQty({ currentQty, targetNotional, price, reduceOnly });
  const qty = Math.min(Math.abs(toNumber(remainingQty)), needed);
  if (!(qty > 0)) return [];
  if (reduceOnly) {
    return buildReduceOnlyChunks({
      symbol,
      positionQty: currentQty,
      closeQty: qty,
      price,
      instrument,
      equity,
      allowDust: Math.abs(toNumber(currentQty)) <= qty + 1e-12,
    }).map((chunk) => ({ ...chunk, type: "limit" }));
  }
  return splitOpenOrder({
    symbol,
    side,
    targetNotional: qty * toNumber(price),
    equity,
    price,
    instrument,
  });
}

export function decoratePassive(intent, market, instrument) {
  return decorateEntryIntent(intent, market, instrument, { riskExit: false });
}

export function canReplaceAfterCancel(cancelResults) {
  return Array.isArray(cancelResults) && cancelResults.length > 0 && cancelResults.every(Boolean);
}
