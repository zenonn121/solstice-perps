import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { emptyState, loadState } from "../state.mjs";
import {
  applyFilledOpen,
  dayOpenTurnover,
  dropWorkingOpen,
  evaluateFeeGuards,
  readFeesTotal,
  syncFeeDay,
  todayFees,
  trackWorkingOpen,
  wouldExceedTurnover,
} from "../fees.mjs";
import {
  chunkRepostQty,
  nextRepostAction,
  shouldCancelInsteadOfRepost,
} from "../execution.mjs";
import { decorateEntryIntent, remainingNeededQty } from "../orders.mjs";
import { fallbackCatalog, catalogBySymbol } from "../instruments.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("daily fee budget", () => {
  it("reads missing fees_total as zero without throwing", () => {
    assert.equal(readFeesTotal({}), 0);
    assert.equal(readFeesTotal({ fees_total: null }), 0);
    assert.equal(readFeesTotal({ fees_total: "12.5" }), 12.5);
  });

  it("initializes a missing baseline to the current fees_total", () => {
    const state = emptyState();
    state.utcDay = "2026-12-27";
    state.utcDayOpenEquity = 100_000;
    const fees = syncFeeDay(state, { fees_total: "80" });
    assert.equal(state.utcDayFeesBaseline, 80);
    assert.equal(fees, 0);
    assert.equal(todayFees(state, { fees_total: "95" }), 15);
  });

  it("resets the baseline on UTC day rollover", () => {
    const state = emptyState();
    state.utcDay = "2026-12-27";
    syncFeeDay(state, { fees_total: "10" });
    state.utcDay = "2026-12-28";
    syncFeeDay(state, { fees_total: "40" });
    assert.equal(state.utcDayFeesBaseline, 40);
    assert.equal(todayFees(state, { fees_total: "40" }), 0);
  });

  it("trips at 0.20% of the day's opening equity", () => {
    const state = emptyState();
    state.utcDay = "2026-12-27";
    state.utcDayOpenEquity = 100_000;
    syncFeeDay(state, { fees_total: "0" });
    const ok = evaluateFeeGuards(state, { fees_total: "199" }, 100_000, []);
    assert.equal(ok.feeGuard, false);
    const trip = evaluateFeeGuards(state, { fees_total: "200" }, 100_000, []);
    assert.equal(trip.feeGuard, true);
    assert.equal(trip.blockOpens, true);
  });
});

describe("daily turnover cap", () => {
  it("counts filled plus working opens and ignores cancelled reposts", () => {
    const state = emptyState();
    trackWorkingOpen(state, {
      clientOrderId: "mf1.abcd1234.1",
      symbol: "BTC-PERP.HYPERLIQUID",
      qty: 0.4,
      price: 50_000,
    });
    assert.equal(dayOpenTurnover(state, [{ client_order_id: "mf1.abcd1234.1", status: "accepted", qty: "0.4", filled_qty: "0" }]), 20_000);
    dropWorkingOpen(state, "mf1.abcd1234.1");
    trackWorkingOpen(state, {
      clientOrderId: "mf1.abcd1234.2",
      symbol: "BTC-PERP.HYPERLIQUID",
      qty: 0.4,
      price: 50_000,
    });
    applyFilledOpen(state, "mf1.abcd1234.2", 0.4, 50_000);
    assert.equal(state.utcDayFilledOpenNotional, 20_000);
    assert.equal(dayOpenTurnover(state, []), 20_000);
  });

  it("blocks a new open that would exceed 4x equity", () => {
    const state = emptyState();
    state.utcDayFilledOpenNotional = 390_000;
    assert.equal(wouldExceedTurnover(state, 100_000, 20_000, []), true);
    assert.equal(wouldExceedTurnover(state, 100_000, 5_000, []), false);
  });
});

describe("passive entry and exit management", () => {
  it("never marks a normal entry as market", () => {
    const decorated = decorateEntryIntent(
      { symbol: "BTC-PERP.HYPERLIQUID", side: "buy", qty: 0.1, reduceOnly: false },
      { bid: 50000, ask: 50001, mark: 50000.5 },
      { price_increment: "1" },
    );
    assert.equal(decorated.type, "limit");
  });

  it("reposts entries up to 3 times then cancels", () => {
    assert.equal(nextRepostAction({ kind: "entry", reposts: 0, ageMs: 60_000 }), "wait");
    assert.equal(nextRepostAction({ kind: "entry", reposts: 0, ageMs: 300_000 }), "repost");
    assert.equal(nextRepostAction({ kind: "entry", reposts: 3, ageMs: 300_000 }), "cancel");
  });

  it("reposts routine exits twice then finishes at market", () => {
    assert.equal(nextRepostAction({ kind: "exit", reposts: 1, ageMs: 300_000 }), "repost");
    assert.equal(nextRepostAction({ kind: "exit", reposts: 2, ageMs: 300_000 }), "market");
  });

  it("cancels instead of reposting when the fee guard or risk halt is active", () => {
    assert.equal(shouldCancelInsteadOfRepost({ kind: "entry", feeGuard: true }), true);
    assert.equal(shouldCancelInsteadOfRepost({ kind: "entry", haltNewEntries: true }), true);
    assert.equal(shouldCancelInsteadOfRepost({ kind: "entry", riskAction: "delever" }), true);
    assert.equal(shouldCancelInsteadOfRepost({ kind: "exit", riskAction: "trim" }), true);
    assert.equal(shouldCancelInsteadOfRepost({ kind: "exit", riskAction: "trade" }), false);
  });

  it("re-checks remaining size and preserves 20% equity chunks", () => {
    const catalog = catalogBySymbol(fallbackCatalog());
    const chunks = chunkRepostQty({
      symbol: "BTC-PERP.HYPERLIQUID",
      side: "buy",
      remainingQty: 1.2,
      currentQty: 0.4,
      targetNotional: 50_000,
      price: 50_000,
      equity: 100_000,
      instrument: catalog.get("BTC-PERP.HYPERLIQUID"),
      reduceOnly: false,
    });
    const qty = chunks.reduce((s, c) => s + c.qty, 0);
    assert.ok(qty <= 0.6 + 1e-9);
    for (const chunk of chunks) assert.ok(chunk.qty * 50_000 <= 20_000 + 1);
    assert.equal(
      remainingNeededQty({ currentQty: 1, targetNotional: 50_000, price: 50_000, reduceOnly: false }),
      0,
    );
  });

  it("loads old state files without fee-guard fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "solstice-fee-"));
    const path = join(dir, "state.json");
    writeFileSync(path, JSON.stringify({ orderSeq: 3, utcDay: "2026-12-26" }));
    const state = loadState(path);
    assert.equal(state.utcDayFeesBaseline, null);
    assert.equal(state.utcDayFilledOpenNotional, 0);
    assert.deepEqual(state.workingOpens, {});
  });
});
