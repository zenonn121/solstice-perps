import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { emptyState } from "../state.mjs";
import { evaluateMarginGuard, evaluateRisk } from "../risk.mjs";
import {
  cancelThenFlatten,
  filterSendable,
  hasPending,
  planCancelBeforeFlatten,
} from "../pending.mjs";
import { parsePredictedQuotes } from "../api.mjs";
import { parseCandles, parseMetaAndAssetCtxs, mergeMarketSnapshot } from "../market.mjs";
import { backoffMs, parseRetryAfterMs } from "../http.mjs";
import { rollUtcDay } from "../profit-lock.mjs";

describe("margin delever and emergency flatten", () => {
  it("flattens when equity / maintenance < 1.50", () => {
    const guard = evaluateMarginGuard({
      account: { equity: "14000", maintenance_requirement: "10000" },
      positions: [{ symbol: "BTC-PERP.HYPERLIQUID", qty: "1", mark_price: "50000", market_value: "50000" }],
      marks: { "BTC-PERP.HYPERLIQUID": 50_000 },
    });
    assert.equal(guard.action, "flatten");
    assert.equal(guard.reason, "margin_flatten");
  });

  it("delevers to 2.2x when margin ratio < 2.00", () => {
    const guard = evaluateMarginGuard({
      account: { equity: "19000", maintenance_requirement: "10000" },
      positions: [{ symbol: "ETH-PERP.HYPERLIQUID", qty: "10", market_value: "40000" }],
      marks: {},
    });
    assert.equal(guard.action, "delever");
    assert.equal(guard.targetGross, 2.2);
  });

  it("delevers when gross exceeds the 4.0x hard cap", () => {
    const guard = evaluateMarginGuard({
      account: { equity: "100000", maintenance_requirement: "10000" },
      positions: [{ symbol: "BTC-PERP.HYPERLIQUID", qty: "10", market_value: "410000" }],
      marks: {},
    });
    assert.equal(guard.action, "delever");
    assert.equal(guard.reason, "gross_hard_cap");
  });

  it("evaluateRisk requests flatten on the emergency margin path", () => {
    const state = emptyState();
    rollUtcDay(state, 14_000, new Date("2026-12-27T06:00:00Z"));
    const risk = evaluateRisk({
      state,
      account: { equity: "14000", maintenance_requirement: "10000" },
      positions: [{ symbol: "SOL-PERP.HYPERLIQUID", qty: "100", market_value: "6000" }],
      marks: { "SOL-PERP.HYPERLIQUID": 60 },
      now: new Date("2026-12-27T06:01:00Z"),
    });
    assert.equal(risk.flatten, true);
    assert.equal(risk.reason, "margin_flatten");
  });
});

describe("pending-order guard and cancel-before-flatten", () => {
  const open = [
    { id: "ord_1", symbol: "BTC-PERP.HYPERLIQUID", status: "accepted", client_order_id: "mf1.abcd1234.1" },
    { id: "ord_2", symbol: "ETH-PERP.HYPERLIQUID", status: "filled" },
  ];

  it("blocks a second send while a symbol has an open order", () => {
    assert.equal(hasPending("BTC-PERP.HYPERLIQUID", open), true);
    assert.equal(hasPending("ETH-PERP.HYPERLIQUID", open), false);
    const { send, skipped } = filterSendable(
      [
        { symbol: "BTC-PERP.HYPERLIQUID", side: "buy", qty: 0.1 },
        { symbol: "SOL-PERP.HYPERLIQUID", side: "sell", qty: 2 },
      ],
      open,
    );
    assert.deepEqual(
      send.map((s) => s.symbol),
      ["SOL-PERP.HYPERLIQUID"],
    );
    assert.equal(skipped[0].skipReason, "pending_order");
  });

  it("plans cancels before flatten", () => {
    const plan = planCancelBeforeFlatten(open);
    assert.equal(plan.mustCancelFirst, true);
    assert.deepEqual(plan.cancelIds, ["ord_1"]);
  });

  it("cancelThenFlatten cancels open orders before flattening", async () => {
    const calls = [];
    const result = await cancelThenFlatten({
      orders: open,
      cancelOrder: async (id) => {
        calls.push(`cancel:${id}`);
        return { id, status: "cancelled" };
      },
      refreshOrders: async () => {
        calls.push("refresh");
        return [];
      },
      flatten: async () => {
        calls.push("flatten");
        return { orders: [{ symbol: "BTC-PERP.HYPERLIQUID", reduceOnly: true }] };
      },
      sleepImpl: async () => {},
    });
    assert.deepEqual(calls, ["cancel:ord_1", "refresh", "flatten"]);
    assert.equal(result.flattened, true);
  });

  it("does not flatten if cancels are still pending", async () => {
    let flattened = false;
    let refreshes = 0;
    const result = await cancelThenFlatten({
      orders: open,
      cancelOrder: async (id) => ({ id }),
      refreshOrders: async () => {
        refreshes += 1;
        return open;
      },
      flatten: async () => {
        flattened = true;
      },
      sleepImpl: async () => {},
    });
    assert.equal(flattened, false);
    assert.equal(result.flattened, false);
    assert.equal(result.reason, "pending_after_cancel");
    assert.equal(refreshes, 3);
  });

  it("never treats the BTC-USD bind order as a pending strategy order", () => {
    const orders = [
      {
        id: "bind",
        symbol: "BTC-USD",
        status: "accepted",
        client_order_id: "mf1:7rpnhkebgsxktk5tjihbc7zvprhfwi2fsiltlbva",
      },
      { id: "ord_1", symbol: "BTC-PERP.HYPERLIQUID", status: "accepted", client_order_id: "mf1.abcd1234.1" },
    ];
    assert.equal(hasPending("BTC-USD", orders), false);
    assert.equal(hasPending("BTC-PERP.HYPERLIQUID", orders), true);
    const plan = planCancelBeforeFlatten(orders);
    assert.deepEqual(plan.cancelIds, ["ord_1"]);
  });

  it("does not treat protective stops as pending strategy orders", () => {
    const orders = [
      {
        id: "stp",
        symbol: "ETH-PERP.HYPERLIQUID",
        status: "accepted",
        type: "stop",
        client_order_id: "mf1.abcd1234.8",
      },
    ];
    assert.equal(hasPending("ETH-PERP.HYPERLIQUID", orders), false);
  });

  it("ignores cancel_requested orders after flatten cancels", async () => {
    const result = await cancelThenFlatten({
      orders: open,
      cancelOrder: async (id) => ({ id }),
      refreshOrders: async () => [
        { id: "ord_1", symbol: "BTC-PERP.HYPERLIQUID", status: "accepted", cancel_requested: true },
      ],
      flatten: async () => ({ orders: [] }),
      sleepImpl: async () => {},
    });
    assert.equal(result.flattened, true);
  });
});

describe("market parsers and retry helpers", () => {
  it("parses predicted quote shapes", () => {
    const a = parsePredictedQuotes({
      items: [{ symbol: "BTC-PERP.HYPERLIQUID", mark_price: "50000", bid: "49999", ask: "50001" }],
    });
    assert.equal(a["BTC-PERP.HYPERLIQUID"].mark, 50000);
    const b = parsePredictedQuotes({
      quotes: { "ETH-PERP.HYPERLIQUID": { mid: "1600" } },
    });
    assert.equal(b["ETH-PERP.HYPERLIQUID"].mark, 1600);
  });

  it("parses Hyperliquid metaAndAssetCtxs and candles", () => {
    const quotes = parseMetaAndAssetCtxs([
      { universe: [{ name: "BTC" }, { name: "DOGE" }] },
      [
        { markPx: "50000", prevDayPx: "49000", funding: "0.00001", midPx: "50001" },
        { markPx: "0.1", prevDayPx: "0.1", funding: "0" },
      ],
    ]);
    assert.equal(quotes["BTC-PERP.HYPERLIQUID"].mark, 50000);
    assert.ok(quotes["BTC-PERP.HYPERLIQUID"].change24h > 0);
    assert.equal(quotes["DOGE-PERP.HYPERLIQUID"], undefined);

    const candles = parseCandles([
      { t: 2, o: "2", h: "3", l: "1", c: "2.5", v: "10" },
      { t: 1, o: "1", h: "2", l: "1", c: "1.5", v: "9" },
    ]);
    assert.equal(candles[0].c, 1.5);
    assert.equal(candles[1].c, 2.5);
  });

  it("falls back to rolling quote history when candles are missing", () => {
    const state = { quoteHistory: {} };
    const now = Date.now();
    for (let i = 40; i >= 0; i -= 1) {
      const t = now - i * 3600_000;
      if (!state.quoteHistory["NEAR-PERP.HYPERLIQUID"]) state.quoteHistory["NEAR-PERP.HYPERLIQUID"] = [];
      state.quoteHistory["NEAR-PERP.HYPERLIQUID"].push({ t, px: 2 + (40 - i) * 0.01 });
    }
    const markets = mergeMarketSnapshot({
      predictedQuotes: {},
      hyperliquid: null,
      state,
      now,
    });
    assert.ok(markets["NEAR-PERP.HYPERLIQUID"].closes1h.length >= 2);
    assert.ok(markets["NEAR-PERP.HYPERLIQUID"].mark > 0);
  });

  it("honors Retry-After seconds and grows backoff", () => {
    assert.equal(parseRetryAfterMs("2", 500), 2000);
    assert.ok(backoffMs(3, 500, 30_000) >= 4000);
  });
});
