import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  allocateTargets,
  applyHoldHysteresis,
  applyTurnoverDeadband,
  rankSignals,
  scoreSymbol,
  shouldRebalance,
} from "../strategy.mjs";
import { closedCandles } from "../market.mjs";
import { emptyState } from "../state.mjs";

function trendCloses({ start = 100, step = 0.004, n = 40 } = {}) {
  const closes = [start];
  for (let i = 1; i < n; i += 1) closes.push(closes[i - 1] * Math.exp(step));
  return closes;
}

function market(symbol, closes, extra = {}) {
  return {
    symbol,
    mark: closes.at(-1),
    closes1h: closes,
    closes15m: closes,
    change24h: closes.at(-1) / closes[Math.max(0, closes.length - 25)] - 1,
    funding: extra.funding ?? 0,
    ...extra,
  };
}

describe("signal ranking", () => {
  it("scores a persistent uptrend long", () => {
    const scored = scoreSymbol(market("BTC-PERP.HYPERLIQUID", trendCloses({ step: 0.006 })));
    assert.equal(scored.direction, 1);
    assert.ok(scored.score > 0);
    assert.equal(scored.mode, "trend");
  });

  it("scores a persistent downtrend short", () => {
    const scored = scoreSymbol(market("ETH-PERP.HYPERLIQUID", trendCloses({ step: -0.006 })));
    assert.equal(scored.direction, -1);
    assert.ok(scored.score < 0);
  });

  it("can pick a mixed long/short book of at most 2 names", () => {
    const markets = {
      "BTC-PERP.HYPERLIQUID": market("BTC-PERP.HYPERLIQUID", trendCloses({ step: 0.007 })),
      "ETH-PERP.HYPERLIQUID": market("ETH-PERP.HYPERLIQUID", trendCloses({ step: -0.007 })),
      "SOL-PERP.HYPERLIQUID": market("SOL-PERP.HYPERLIQUID", trendCloses({ step: 0.005 })),
      "XRP-PERP.HYPERLIQUID": market("XRP-PERP.HYPERLIQUID", trendCloses({ start: 1, step: 0.0001 })),
      "HYPE-PERP.HYPERLIQUID": market("HYPE-PERP.HYPERLIQUID", trendCloses({ start: 20, step: -0.0001 })),
      "NEAR-PERP.HYPERLIQUID": market("NEAR-PERP.HYPERLIQUID", trendCloses({ start: 2, step: 0.00005 })),
      "ZEC-PERP.HYPERLIQUID": market("ZEC-PERP.HYPERLIQUID", trendCloses({ start: 40, step: -0.00005 })),
    };
    const { picked } = rankSignals(markets, { minConviction: 0.2 });
    const dirs = new Set(picked.map((p) => p.direction));
    assert.ok(picked.length >= 1 && picked.length <= 2);
    assert.ok(dirs.has(1) || dirs.has(-1));
  });

  it("does not enter below conviction 0.55", () => {
    const choppy = [100];
    for (let i = 1; i < 40; i += 1) {
      const wobble = i % 2 === 0 ? 0.004 : -0.0038;
      choppy.push(choppy[i - 1] * Math.exp(wobble));
    }
    const markets = {
      "BTC-PERP.HYPERLIQUID": market("BTC-PERP.HYPERLIQUID", choppy),
      "ETH-PERP.HYPERLIQUID": market("ETH-PERP.HYPERLIQUID", choppy.map((px) => px * 1.01)),
    };
    const scored = scoreSymbol(markets["BTC-PERP.HYPERLIQUID"]);
    assert.ok(scored.conviction < 0.55);
    const { picked } = rankSignals(markets);
    assert.equal(picked.length, 0);
  });

  it("fades an exhausted upside move when 1h reverses", () => {
    const closes = trendCloses({ start: 100, step: 0.012, n: 30 });
    closes[closes.length - 1] = closes[closes.length - 2] * Math.exp(-0.01);
    const scored = scoreSymbol(
      market("SOL-PERP.HYPERLIQUID", closes, { change24h: 0.12, funding: 0.00001 }),
    );
    assert.equal(scored.mode, "fade");
    assert.equal(scored.direction, -1);
  });

  it("fades a crowded long even without a 1h reversal", () => {
    const closes = trendCloses({ start: 100, step: 0.01, n: 30 });
    const scored = scoreSymbol(
      market("HYPE-PERP.HYPERLIQUID", closes, { change24h: 0.11, funding: 0.0002 }),
    );
    assert.equal(scored.mode, "fade");
    assert.equal(scored.direction, -1);
  });

  it("applies the 35% equity turnover deadband", () => {
    const kept = applyTurnoverDeadband({
      currentNotionals: { "BTC-PERP.HYPERLIQUID": 100_000 },
      targets: { "BTC-PERP.HYPERLIQUID": 130_000 },
      equity: 100_000,
      deadbandFrac: 0.35,
      topSet: new Set(["BTC-PERP.HYPERLIQUID"]),
    });
    assert.equal(kept["BTC-PERP.HYPERLIQUID"], 100_000);

    const moved = applyTurnoverDeadband({
      currentNotionals: { "BTC-PERP.HYPERLIQUID": 100_000 },
      targets: { "BTC-PERP.HYPERLIQUID": 140_000 },
      equity: 100_000,
      deadbandFrac: 0.35,
      topSet: new Set(["BTC-PERP.HYPERLIQUID"]),
    });
    assert.equal(moved["BTC-PERP.HYPERLIQUID"], 140_000);
  });

  it("caps each name at 2.0x and gross at 3.0x", () => {
    const picked = [
      { symbol: "BTC-PERP.HYPERLIQUID", direction: 1, vol: 0.01, conviction: 1.2 },
      { symbol: "ETH-PERP.HYPERLIQUID", direction: -1, vol: 0.012, conviction: 1.1 },
    ];
    const { targets, leverage } = allocateTargets({ picked, equity: 100_000 });
    for (const notional of Object.values(targets)) {
      assert.ok(Math.abs(notional) <= 200_000 + 1e-6);
    }
    assert.ok(leverage <= 3.0 + 1e-9);
  });

  it("keeps a held name while same-direction conviction stays >= 0.20", () => {
    const held = applyHoldHysteresis({
      scored: [
        { symbol: "BTC-PERP.HYPERLIQUID", direction: 1, conviction: 0.25, vol: 0.01, mark: 100 },
      ],
      picked: [],
      positions: [{ symbol: "BTC-PERP.HYPERLIQUID", qty: "1", mark_price: "100" }],
      state: { symbolOpenedAt: { "BTC-PERP.HYPERLIQUID": "2026-12-27T00:00:00Z" } },
      now: Date.parse("2026-12-27T03:00:00Z"),
    });
    assert.equal(held.length, 1);
    assert.equal(held[0].symbol, "BTC-PERP.HYPERLIQUID");
  });

  it("honors the 2 hour minimum hold unless conviction strongly reverses", () => {
    const state = { symbolOpenedAt: { "ETH-PERP.HYPERLIQUID": "2026-12-27T02:00:00Z" } };
    const kept = applyHoldHysteresis({
      scored: [
        { symbol: "ETH-PERP.HYPERLIQUID", direction: -1, conviction: 0.10, vol: 0.01, mark: 100 },
      ],
      picked: [],
      positions: [{ symbol: "ETH-PERP.HYPERLIQUID", qty: "2", mark_price: "100" }],
      state,
      now: Date.parse("2026-12-27T03:00:00Z"),
    });
    assert.equal(kept[0].symbol, "ETH-PERP.HYPERLIQUID");
    assert.equal(kept[0].direction, 1);

    const reversed = applyHoldHysteresis({
      scored: [
        { symbol: "ETH-PERP.HYPERLIQUID", direction: -1, conviction: 0.80, vol: 0.01, mark: 100 },
      ],
      picked: [],
      positions: [{ symbol: "ETH-PERP.HYPERLIQUID", qty: "2", mark_price: "100" }],
      state,
      now: Date.parse("2026-12-27T03:00:00Z"),
    });
    assert.equal(reversed.length, 0);
  });

  it("evaluates entries at most every 60 minutes", () => {
    const state = emptyState();
    assert.equal(shouldRebalance(state, Date.parse("2026-12-27T04:00:00Z")), true);
    state.lastRebalanceAt = "2026-12-27T04:00:00Z";
    assert.equal(shouldRebalance(state, Date.parse("2026-12-27T04:30:00Z")), false);
    assert.equal(shouldRebalance(state, Date.parse("2026-12-27T05:00:00Z")), true);
  });

  it("drops the forming 1h candle", () => {
    const now = Date.parse("2026-12-27T04:30:00Z");
    const candles = [
      { t: Date.parse("2026-12-27T03:00:00Z"), T: Date.parse("2026-12-27T03:59:59Z"), c: 100 },
      { t: Date.parse("2026-12-27T04:00:00Z"), T: Date.parse("2026-12-27T04:59:59Z"), c: 110 },
    ];
    const closed = closedCandles(candles, now, "1h");
    assert.equal(closed.length, 1);
    assert.equal(closed[0].c, 100);
  });
});
