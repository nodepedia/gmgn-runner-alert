import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CROSS_SIGNAL_WINDOW_MS,
  recentClusterCrossSignal,
  recentRunnerCrossSignal,
} from "./cross-signal.js";

describe("cross-signal badges (4 jam)", () => {
  const NOW = 1_800_000_000_000;

  it("Runner gets +C5 when cluster cooldown is within 4 hours (inclusive)", () => {
    assert.equal(CROSS_SIGNAL_WINDOW_MS, 4 * 60 * 60_000);
    assert.equal(recentClusterCrossSignal(NOW - 1_000, NOW), "c5");
    assert.equal(recentClusterCrossSignal(NOW - CROSS_SIGNAL_WINDOW_MS, NOW), "c5");
    assert.equal(recentClusterCrossSignal(NOW - CROSS_SIGNAL_WINDOW_MS - 1, NOW), undefined);
    assert.equal(recentClusterCrossSignal(undefined, NOW), undefined);
    assert.equal(recentClusterCrossSignal(0, NOW), undefined);
    assert.equal(recentClusterCrossSignal(Number.NaN, NOW), undefined);
  });

  it("Cluster #5 gets +RUNNER only when alert_count > 0 and last_alert <= 4 hours", () => {
    const withinSec = Math.floor((NOW - CROSS_SIGNAL_WINDOW_MS) / 1000);
    assert.equal(
      recentRunnerCrossSignal({ alert_count: 1, last_alert: withinSec }, NOW),
      "runner",
    );
    assert.equal(
      recentRunnerCrossSignal({ alert_count: 1, last_alert: withinSec - 1 }, NOW),
      undefined,
    );
    assert.equal(
      recentRunnerCrossSignal({ alert_count: 3, last_alert: Math.floor(NOW / 1000) }, NOW),
      "runner",
    );
  });

  it("warmup state with alert_count = 0 never produces a false +RUNNER badge", () => {
    assert.equal(
      recentRunnerCrossSignal({ alert_count: 0, last_alert: Math.floor(NOW / 1000) }, NOW),
      undefined,
    );
    assert.equal(recentRunnerCrossSignal(undefined, NOW), undefined);
    assert.equal(recentRunnerCrossSignal({ alert_count: 1, last_alert: 0 }, NOW), undefined);
  });
});
