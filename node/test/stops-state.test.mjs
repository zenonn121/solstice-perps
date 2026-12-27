import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyState, loadState } from "../state.mjs";
import {
  buildProtectiveStopIntent,
  protectiveStopDistance,
  stopNeedsUpdate,
} from "../stops.mjs";
import { decorateEntryIntent, touchLimitPrice } from "../orders.mjs";
import { needsReconcile } from "../bot.mjs";
import { fallbackCatalog, catalogBySymbol } from "../instruments.mjs";

describe("protective stops", () => {
  it("sizes stop distance so a full stop-out is about 1.5% of equity", () => {
    const dist = protectiveStopDistance(100_000, 250_000);
    assert.ok(Math.abs(dist - 0.006) < 1e-12);
    const catalog = catalogBySymbol(fallbackCatalog());
    const intent = buildProtectiveStopIntent({
      symbol: "BTC-PERP.HYPERLIQUID",
      qty: 1,
      mark: 50_000,
      equity: 100_000,
      gross: 250_000,
      instrument: catalog.get("BTC-PERP.HYPERLIQUID"),
    });
    assert.equal(intent.side, "sell");
    assert.equal(intent.reduceOnly, true);
    assert.ok(intent.stopPrice < 50_000);
    const stopDist = (50_000 - intent.stopPrice) / 50_000;
    assert.ok(Math.abs(stopDist - 0.006) < 0.0005);
  });

  it("updates a stop only after a material size or 0.3% level change", () => {
    assert.equal(
      stopNeedsUpdate({
        existing: { qty: 1, stopPrice: 100 },
        qty: 1.02,
        stopPrice: 100.2,
      }),
      false,
    );
    assert.equal(
      stopNeedsUpdate({
        existing: { qty: 1, stopPrice: 100 },
        qty: 1.2,
        stopPrice: 100,
      }),
      true,
    );
    assert.equal(
      stopNeedsUpdate({
        existing: { qty: 1, stopPrice: 100 },
        qty: 1,
        stopPrice: 100.4,
      }),
      true,
    );
  });
});

describe("execution helpers and state compatibility", () => {
  it("rests buys at the bid and sells at the ask", () => {
    const inst = { price_increment: "0.1" };
    assert.equal(touchLimitPrice({ side: "buy", bid: 100.1, ask: 100.2, mark: 100.15, instrument: inst }), 100.1);
    const decorated = decorateEntryIntent(
      { symbol: "ETH-PERP.HYPERLIQUID", side: "sell", qty: 1, reduceOnly: false },
      { bid: 1600, ask: 1600.2, mark: 1600.1 },
      { price_increment: "0.1" },
    );
    assert.equal(decorated.type, "limit");
    assert.equal(decorated.limitPrice, 1600.2);
    const exit = decorateEntryIntent(
      { symbol: "ETH-PERP.HYPERLIQUID", side: "sell", qty: 1, reduceOnly: true },
      { bid: 1600, ask: 1600.2, mark: 1600.1 },
      { price_increment: "0.1" },
    );
    assert.equal(exit.type, "limit");
    const risk = decorateEntryIntent(
      { symbol: "ETH-PERP.HYPERLIQUID", side: "sell", qty: 1, reduceOnly: true },
      { bid: 1600, ask: 1600.2, mark: 1600.1 },
      { price_increment: "0.1" },
      { riskExit: true },
    );
    assert.equal(risk.type, "market");
  });

  it("loads an old state.json without the new cadence fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "solstice-"));
    const path = join(dir, "state.json");
    writeFileSync(path, JSON.stringify({ orderSeq: 7, utcDay: "2026-12-26" }));
    const state = loadState(path);
    assert.equal(state.orderSeq, 7);
    assert.deepEqual(state.symbolOpenedAt, {});
    assert.equal(state.lastRebalanceAt, null);
    assert.equal(emptyState().workingLimits && true, true);
  });

  it("reconciles after a gap longer than 10 minutes", () => {
    const now = new Date("2026-12-27T05:00:00Z");
    assert.equal(needsReconcile({ lastCycleAt: "2026-12-27T04:55:00Z" }, now), false);
    assert.equal(needsReconcile({ lastCycleAt: "2026-12-27T04:40:00Z" }, now), true);
  });
});
