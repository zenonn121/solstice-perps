import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  allocateTargets,
  applyTurnoverDeadband,
  rankSignals,
  scoreSymbol,
} from "../strategy.mjs";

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

  it("can pick a mixed long/short book", () => {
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
    assert.ok(picked.length >= 2);
    assert.ok(dirs.has(1));
    assert.ok(dirs.has(-1));
  });

  it("fades an exhausted upside move when 1h reverses", () => {
    const closes = trendCloses({ start: 100, step: 0.012, n: 30 });
    // last hour reverses against a >9% 24h rally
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

  it("applies the 20% equity turnover deadband", () => {
    const kept = applyTurnoverDeadband({
      currentNotionals: { "BTC-PERP.HYPERLIQUID": 100_000 },
      targets: { "BTC-PERP.HYPERLIQUID": 115_000 },
      equity: 100_000,
      deadbandFrac: 0.2,
      topSet: new Set(["BTC-PERP.HYPERLIQUID"]),
    });
    assert.equal(kept["BTC-PERP.HYPERLIQUID"], 100_000);

    const moved = applyTurnoverDeadband({
      currentNotionals: { "BTC-PERP.HYPERLIQUID": 100_000 },
      targets: { "BTC-PERP.HYPERLIQUID": 130_000 },
      equity: 100_000,
      deadbandFrac: 0.2,
      topSet: new Set(["BTC-PERP.HYPERLIQUID"]),
    });
    assert.equal(moved["BTC-PERP.HYPERLIQUID"], 130_000);

    const flipped = applyTurnoverDeadband({
      currentNotionals: { "BTC-PERP.HYPERLIQUID": 100_000 },
      targets: { "BTC-PERP.HYPERLIQUID": -80_000 },
      equity: 100_000,
      topSet: new Set(["BTC-PERP.HYPERLIQUID"]),
    });
    assert.equal(flipped["BTC-PERP.HYPERLIQUID"], -80_000);

    const dropped = applyTurnoverDeadband({
      currentNotionals: { "BTC-PERP.HYPERLIQUID": 100_000 },
      targets: { "BTC-PERP.HYPERLIQUID": 100_000 },
      equity: 100_000,
      topSet: new Set(["ETH-PERP.HYPERLIQUID"]),
    });
    assert.equal(dropped["BTC-PERP.HYPERLIQUID"], 0);
  });

  it("caps each name at 1.60x and gross at 3.8x", () => {
    const picked = [
      { symbol: "BTC-PERP.HYPERLIQUID", direction: 1, vol: 0.01, conviction: 1.2 },
      { symbol: "ETH-PERP.HYPERLIQUID", direction: 1, vol: 0.012, conviction: 1.1 },
      { symbol: "SOL-PERP.HYPERLIQUID", direction: -1, vol: 0.015, conviction: 1.0 },
    ];
    const { targets, leverage } = allocateTargets({ picked, equity: 100_000 });
    for (const notional of Object.values(targets)) {
      assert.ok(Math.abs(notional) <= 160_000 + 1e-6);
    }
    assert.ok(leverage <= 3.8 + 1e-9);
  });
});
