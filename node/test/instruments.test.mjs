import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertOrderInstrument,
  catalogBySymbol,
  fallbackCatalog,
  filterPerpUniverse,
  isAllowedPerpInstrument,
  isSpotSymbol,
} from "../instruments.mjs";

describe("perp-only instrument filtering", () => {
  it("accepts the seven Hyperliquid perps", () => {
    const inst = {
      symbol: "BTC-PERP.HYPERLIQUID",
      asset_class: "crypto",
      instrument_type: "perp",
      venue: "HYPERLIQUID",
      status: "active",
      qty_increment: "0.00001",
      min_qty: "0.00001",
    };
    assert.equal(isAllowedPerpInstrument(inst), true);
  });

  it("rejects spot BTC-USD even when asset_class is crypto", () => {
    assert.equal(isSpotSymbol("BTC-USD"), true);
    assert.equal(
      isAllowedPerpInstrument({
        symbol: "BTC-USD",
        asset_class: "crypto",
        instrument_type: "spot",
        venue: "KRAKEN",
      }),
      false,
    );
  });

  it("rejects a perp-looking symbol marked as spot", () => {
    assert.equal(
      isAllowedPerpInstrument({
        symbol: "ETH-PERP.HYPERLIQUID",
        asset_class: "crypto",
        instrument_type: "spot",
        venue: "HYPERLIQUID",
      }),
      false,
    );
  });

  it("rejects perps outside the seven-name allowlist", () => {
    assert.equal(
      isAllowedPerpInstrument({
        symbol: "DOGE-PERP.HYPERLIQUID",
        asset_class: "crypto",
        instrument_type: "perp",
        venue: "HYPERLIQUID",
      }),
      false,
    );
  });

  it("filters a mixed /v1/instruments page", () => {
    const { accepted, rejected } = filterPerpUniverse({
      items: [
        { symbol: "BTC-USD", asset_class: "crypto", instrument_type: "spot" },
        {
          symbol: "SOL-PERP.HYPERLIQUID",
          asset_class: "crypto",
          instrument_type: "perp",
          venue: "HYPERLIQUID",
          qty_increment: "0.01",
          min_qty: "0.01",
        },
        { symbol: "AAPL", asset_class: "stock", instrument_type: "spot" },
      ],
    });
    assert.deepEqual(
      accepted.map((x) => x.symbol),
      ["SOL-PERP.HYPERLIQUID"],
    );
    assert.equal(rejected.length, 2);
  });

  it("assertOrderInstrument throws on spot", () => {
    const catalog = catalogBySymbol(fallbackCatalog());
    assert.throws(() => assertOrderInstrument("BTC-USD", catalog), /non-perp|out-of-universe/i);
    assert.equal(assertOrderInstrument("ZEC-PERP.HYPERLIQUID", catalog).instrument_type, "perp");
  });
});
