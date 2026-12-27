import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { emptyState } from "../state.mjs";
import {
  evaluateProfitLock,
  rollUtcDay,
  utcDayKey,
} from "../profit-lock.mjs";
import { evaluateHardStops, evaluateRisk } from "../risk.mjs";

describe("UTC-day rollover and hard stops", () => {
  it("rolls utcDay fields at a new UTC date", () => {
    const state = emptyState();
    rollUtcDay(state, 100_000, new Date("2026-12-27T23:59:00Z"));
    state.utcDayPeakEquity = 101_500;
    state.dayLockState = "trim";
    const { rolled } = rollUtcDay(state, 101_200, new Date("2026-12-28T00:00:00Z"));
    assert.equal(rolled, true);
    assert.equal(state.utcDay, "2026-12-28");
    assert.equal(state.utcDayOpenEquity, 101_200);
    assert.equal(state.utcDayPeakEquity, 101_200);
    assert.equal(state.dayLockState, "none");
    assert.equal(utcDayKey(new Date("2026-12-28T00:00:00Z")), "2026-12-28");
  });

  it("flattens on a -1.5% UTC-day loss", () => {
    const state = emptyState();
    rollUtcDay(state, 100_000, new Date("2026-12-27T01:00:00Z"));
    const stops = evaluateHardStops(state, 98_500);
    assert.equal(stops.flatten, true);
    assert.equal(stops.reason, "daily_loss_stop");
    assert.equal(state.haltNewEntries, true);
  });

  it("flattens on a -4.5% peak drawdown and caps the next day at 2.0x", () => {
    const state = emptyState();
    rollUtcDay(state, 100_000, new Date("2026-12-27T01:00:00Z"));
    // Peak is above the UTC-day open so the daily -1.5% stop does not fire first.
    state.allTimePeakEquity = 110_000;
    state.utcDayPeakEquity = 110_000;
    const stops = evaluateHardStops(state, 104_500);
    assert.equal(stops.flatten, true);
    assert.equal(stops.reason, "peak_drawdown_stop");
    assert.equal(state.nextDayGrossCap, 2.0);

    rollUtcDay(state, 104_500, new Date("2026-12-28T00:00:01Z"));
    assert.equal(state.dayGrossCap, 2.0);
    assert.equal(state.haltNewEntries, false);
  });
});

describe("trailing profit lock", () => {
  function armedState() {
    const state = emptyState();
    rollUtcDay(state, 100_000, new Date("2026-12-27T02:00:00Z"));
    rollUtcDay(state, 101_200, new Date("2026-12-27T03:00:00Z"));
    return state;
  }

  it("arms at +1.2% and Tier A trims after 35% giveback", () => {
    const state = armedState();
    // peak gain 1.2%; 35% giveback → remaining gain 0.78% → equity 100_780
    const lock = evaluateProfitLock(state, 100_780);
    assert.equal(lock.armed, true);
    assert.equal(state.dayLockState, "trim");
    assert.equal(state.dayGrossCap, 1.2);
  });

  it("Tier B flattens after 55% giveback", () => {
    const state = armedState();
    evaluateProfitLock(state, 100_780); // trim first
    const lock = evaluateProfitLock(state, 100_540); // 55% of 1.2% = 0.66% giveback → 100_540
    assert.equal(state.dayLockState, "flatten");
    assert.equal(lock.haltNewEntries, true);
    assert.equal(state.dayGrossCap, 0);
  });

  it("Tier B also flattens if remaining gain falls to +0.35% after arming", () => {
    const state = armedState();
    evaluateProfitLock(state, 100_350);
    assert.equal(state.dayLockState, "flatten");
  });

  it("banks a +6% day at 1.0x and tightens flatten giveback to 20%", () => {
    const state = emptyState();
    rollUtcDay(state, 100_000, new Date("2026-12-27T02:00:00Z"));
    rollUtcDay(state, 106_000, new Date("2026-12-27T08:00:00Z"));
    evaluateProfitLock(state, 106_000);
    assert.equal(state.dayLockState, "bank");
    assert.equal(state.dayGrossCap, 1.0);

    // 20% giveback of 6% peak = 1.2% → equity 104_800
    evaluateProfitLock(state, 104_800);
    assert.equal(state.dayLockState, "flatten");
  });

  it("never loosens the lock within the same UTC day", () => {
    const state = armedState();
    evaluateProfitLock(state, 100_780);
    assert.equal(state.dayLockState, "trim");
    evaluateProfitLock(state, 101_200); // bounce back to the peak
    assert.equal(state.dayLockState, "trim");
    assert.equal(state.dayGrossCap, 1.2);
  });
});

describe("combined risk evaluation", () => {
  it("daily loss stop wins over an otherwise tradable book", () => {
    const state = emptyState();
    const risk = evaluateRisk({
      state,
      account: { equity: "100000", maintenance_requirement: "0" },
      positions: [],
      marks: {},
      now: new Date("2026-12-27T04:00:00Z"),
    });
    assert.equal(risk.action, "trade");
    const halted = evaluateRisk({
      state,
      account: { equity: "98400", maintenance_requirement: "0" },
      positions: [],
      marks: {},
      now: new Date("2026-12-27T05:00:00Z"),
    });
    assert.equal(halted.flatten, true);
    assert.equal(halted.reason, "daily_loss_stop");
  });
});
