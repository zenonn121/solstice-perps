import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { emptyState } from "../state.mjs";
import { catalogBySymbol, fallbackCatalog } from "../instruments.mjs";
import {
  allocateClientOrderId,
  assertCommit8,
  chunkNotionals,
  formatClientOrderId,
  isValidOrderTag,
  planRebalanceOrders,
  splitOpenOrder,
  toVenueOrder,
  validateCommit8,
} from "../orders.mjs";

const catalog = catalogBySymbol(fallbackCatalog());
const btc = catalog.get("BTC-PERP.HYPERLIQUID");

describe("order tags", () => {
  it("accepts exactly 8 lowercase hex chars", () => {
    assert.equal(validateCommit8("7rpnhkeb"), false);
    assert.equal(validateCommit8("ABCD1234"), false);
    assert.equal(validateCommit8("abcd123"), false);
    assert.equal(validateCommit8("abcd1234"), true);
    assert.equal(assertCommit8("deadbeef"), "deadbeef");
  });

  it("formats mf1.<commit8>.<seq> and stays monotonic", () => {
    const state = emptyState();
    const a = allocateClientOrderId(state, "abcd1234");
    const b = allocateClientOrderId(state, "abcd1234");
    const c = allocateClientOrderId(state, "abcd1234");
    assert.equal(a, "mf1.abcd1234.1");
    assert.equal(b, "mf1.abcd1234.2");
    assert.equal(c, "mf1.abcd1234.3");
    assert.equal(state.orderSeq, 3);
    assert.equal(isValidOrderTag(a, "abcd1234"), true);
    assert.equal(isValidOrderTag("mf1.abcd1234.0", "abcd1234"), false);
    assert.equal(formatClientOrderId("abcd1234", 12), "mf1.abcd1234.12");
  });
});

describe("order chunk splitting and dust", () => {
  it("splits opening notional into chunks of <= 20% of equity", () => {
    const chunks = chunkNotionals(95_000, 100_000, 0.2);
    assert.ok(chunks.length >= 5);
    for (const piece of chunks) assert.ok(piece <= 20_000 + 1e-9);
    assert.equal(chunks.reduce((s, v) => s + v, 0), 95_000);
  });

  it("quantizes to qty_increment and drops dust below minTradeNotional", () => {
    const orders = splitOpenOrder({
      symbol: "BTC-PERP.HYPERLIQUID",
      side: "buy",
      targetNotional: 20_100,
      equity: 100_000,
      price: 50_000,
      instrument: btc,
      minTradeNotional: 250,
    });
    assert.ok(orders.length >= 1);
    for (const order of orders) {
      assert.ok(order.notional <= 20_000 + 1);
      const steps = order.qty / Number(btc.qty_increment);
      assert.ok(Math.abs(steps - Math.round(steps)) < 1e-6);
    }

    const dust = splitOpenOrder({
      symbol: "BTC-PERP.HYPERLIQUID",
      side: "buy",
      targetNotional: 200,
      equity: 100_000,
      price: 50_000,
      instrument: btc,
      minTradeNotional: 250,
    });
    assert.equal(dust.length, 0);
  });

  it("marks closes reduce-only and never exceeds the open position", () => {
    const planned = planRebalanceOrders({
      symbol: "BTC-PERP.HYPERLIQUID",
      currentQty: 0.5,
      targetNotional: 0,
      price: 50_000,
      equity: 100_000,
      instrument: btc,
    });
    assert.ok(planned.length >= 1);
    const closed = planned.reduce((s, o) => s + o.qty, 0);
    assert.ok(closed <= 0.5 + 1e-12);
    assert.ok(planned.every((o) => o.reduceOnly === true && o.side === "sell"));
  });

  it("venue body uses position_effect close for reduce-only and omits unknown fields", () => {
    const body = toVenueOrder(
      { symbol: "ETH-PERP.HYPERLIQUID", side: "sell", qty: 1.25, reduceOnly: true },
      { clientOrderId: "mf1.abcd1234.9", catalog },
    );
    assert.equal(body.asset_class, "crypto");
    assert.equal(body.position_effect, "close");
    assert.equal(body.client_order_id, "mf1.abcd1234.9");
    assert.equal("reduce_only" in body, false);
    assert.equal(body.qty, "1.25");
  });
});
