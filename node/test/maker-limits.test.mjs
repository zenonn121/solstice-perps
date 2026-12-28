import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseL2Book, parseMetaAndAssetCtxs, mergeMarketSnapshot } from "../market.mjs";
import { decorateEntryIntent, hasFreshBook, touchLimitPrice } from "../orders.mjs";
import { roundPassivePrice } from "../decimal.mjs";
import { canReplaceAfterCancel } from "../execution.mjs";

describe("fresh book parsing", () => {
  it("reads best bid and ask from Hyperliquid l2Book", () => {
    const book = parseL2Book({
      coin: "BTC",
      time: 1,
      levels: [
        [{ px: "49106", sz: "1", n: 1 }],
        [{ px: "49107", sz: "1", n: 1 }],
      ],
    });
    assert.equal(book.bid, 49106);
    assert.equal(book.ask, 49107);
  });

  it("does not treat Hyperliquid mid as both bid and ask", () => {
    const quotes = parseMetaAndAssetCtxs([
      { universe: [{ name: "BTC" }] },
      [{ markPx: "49100", midPx: "49103", impactPxs: ["49106", "49107"], prevDayPx: "49000", funding: "0" }],
    ]);
    assert.equal(quotes["BTC-PERP.HYPERLIQUID"].bid, 49106);
    assert.equal(quotes["BTC-PERP.HYPERLIQUID"].ask, 49107);
    const markets = mergeMarketSnapshot({
      hyperliquid: { quotes, candles1h: {}, candles15m: {} },
      state: { quoteHistory: {} },
    });
    assert.equal(markets["BTC-PERP.HYPERLIQUID"].bid, 49106);
    assert.equal(markets["BTC-PERP.HYPERLIQUID"].ask, 49107);
    assert.notEqual(markets["BTC-PERP.HYPERLIQUID"].bid, markets["BTC-PERP.HYPERLIQUID"].ask);
  });
});

describe("passive maker pricing", () => {
  it("would have crossed in the live incident if priced at stale mid", () => {
    // 2026-12-28: sell limit 49103 vs venue bid 49106 / ask 49107 → taker
    assert.ok(49103 <= 49106);
    const px = touchLimitPrice({
      side: "sell",
      bid: 49106,
      ask: 49107,
      instrument: { price_increment: "1" },
    });
    assert.ok(px > 49106);
    assert.equal(px, 49108);
  });

  it("rounds buys down and sells up so nearest-tick cannot cross", () => {
    assert.equal(roundPassivePrice(49106.4, "1", "buy"), 49106);
    assert.equal(roundPassivePrice(49106.4, "1", "sell"), 49107);
  });

  it("defers a limit when no fresh book is available", () => {
    assert.equal(hasFreshBook({ bid: 0, ask: 0, mark: 49103 }), false);
    const decorated = decorateEntryIntent(
      { symbol: "BTC-PERP.HYPERLIQUID", side: "sell", qty: 0.1, reduceOnly: false },
      { mark: 49103, bid: 49103, ask: 49103, bookFresh: false },
      { price_increment: "1" },
    );
    assert.equal(decorated.skip, true);
    assert.equal(decorated.skipReason, "no_fresh_book");
  });

  it("prices a routine exit on the passive side of the book", () => {
    const exit = decorateEntryIntent(
      { symbol: "BTC-PERP.HYPERLIQUID", side: "sell", qty: 0.1, reduceOnly: true },
      { bid: 49106, ask: 49107, bookFresh: true },
      { price_increment: "1" },
    );
    assert.equal(exit.type, "limit");
    assert.ok(exit.limitPrice > 49106);
  });
});

describe("repost cancel safety", () => {
  it("does not allow a replacement when cancel failed", () => {
    assert.equal(canReplaceAfterCancel([true, false]), false);
    assert.equal(canReplaceAfterCancel([true, true]), true);
  });
});
