import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  aggregateClusterEpisodePnl,
  buildClusterCloseKeyboard,
  buildClusterCloseMessage,
  closedPositionMatchesEpisode,
  collectMintActivity,
  evaluateClusterCloseState,
  fetchEpisodeClosedPnl,
  fetchWalletPoolClosedPositions,
  formatClusterDuration,
  nextClusterCloseAttempt,
  parseMeteoraClosedPnlPositions,
  type ClusterClosePayload,
  type NormalizedClosedPosition,
} from "./cluster-close-core.js";
import type { ClusterOpenEpisode } from "./db.js";

// Isolated DB/config for the CRUD test; never touch the real .env or data/bot.db.
process.env.DOTENV_CONFIG_PATH = join(tmpdir(), "gmgn-runner-alert-close-test-no-dotenv");
process.env.DOTENV_CONFIG_QUIET = "true";
process.env.GMGN_API_KEY = "test-gmgn-key";
process.env.DB_PATH = join(tmpdir(), `gmgn-runner-alert-close-test-${process.pid}.db`);
const db = await import("./db.js");

const MINT = "MintAlpha1111111111111111111111111111111111";
const W1 = "WalletOne11111111111111111111111111111111111";
const W2 = "WalletTwo11111111111111111111111111111111111";
const W3 = "WalletThree111111111111111111111111111111111";
const POOL = "PoolMain11111111111111111111111111111111111";
const POOL2 = "PoolSecond1111111111111111111111111111111111";
const MIN = 60_000;
const START_MS = 1_800_000_000_000;
const START_SEC = Math.floor(START_MS / 1000);

function makeEpisode(overrides: Partial<ClusterOpenEpisode> = {}): ClusterOpenEpisode {
  return {
    mint: MINT,
    symbol: "TAPP",
    poolAddress: POOL,
    poolBinStep: 100,
    poolBaseFee: 1,
    poolAddresses: [POOL],
    wallets: [W1, W2],
    startedAtMs: START_MS,
    openMessageId: 555,
    zeroSinceMs: null,
    closeAttempts: 0,
    ...overrides,
  };
}

function rawClosed(
  address: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    positionAddress: address,
    isClosed: true,
    createdAt: START_SEC - 300,
    closedAt: START_SEC + 600,
    pnlSol: "1.00",
    allTimeDeposits: { total: { sol: "10.00" } },
    allTimeFees: { total: { sol: "0.20" } },
    ...overrides,
  };
}

function normalized(
  address: string,
  wallet: string,
  pnlSol: number,
  depositSol = 10,
  feeSol = 0.2,
  closedAt = START_SEC + 600,
): NormalizedClosedPosition {
  return {
    positionAddress: address,
    wallet,
    poolAddress: POOL,
    createdAt: START_SEC,
    closedAt,
    pnlSol,
    depositSol,
    feeSol,
  };
}

describe("Cluster #5 close state machine", () => {
  it("collects all active C5 wallets and Token/SOL pools for a mint", () => {
    const map = new Map<string, Array<{ mint: string; poolAddress?: string }>>([
      [W2, [{ mint: MINT, poolAddress: POOL2 }]],
      [W1, [{ mint: "OtherMint", poolAddress: "OtherPool" }]],
      [
        W3,
        [
          { mint: MINT, poolAddress: POOL },
          { mint: MINT, poolAddress: POOL },
        ],
      ],
    ]);
    assert.deepEqual(collectMintActivity(map, MINT), {
      wallets: [W2, W3].sort(),
      poolAddresses: [POOL, POOL2].sort(),
    });
  });

  it("does not start zero timer when any C5 wallet fetch failed", () => {
    const result = evaluateClusterCloseState(makeEpisode(), {
      activeWallets: [],
      activePoolAddresses: [],
      allWalletsOk: false,
      nowMs: START_MS + 10 * MIN,
      confirmMs: 3 * MIN,
    });
    assert.equal(result.action, "skip_incomplete");
    assert.equal(result.changed, false);
    assert.equal(result.episode.zeroSinceMs, null);
  });

  it("starts zero_since, waits confirmMs, and emits close_due at the boundary", () => {
    const first = evaluateClusterCloseState(makeEpisode(), {
      activeWallets: [],
      activePoolAddresses: [],
      allWalletsOk: true,
      nowMs: START_MS + 10 * MIN,
      confirmMs: 3 * MIN,
    });
    assert.equal(first.action, "wait");
    assert.equal(first.changed, true);
    assert.equal(first.episode.zeroSinceMs, START_MS + 10 * MIN);

    const early = evaluateClusterCloseState(first.episode, {
      activeWallets: [],
      activePoolAddresses: [],
      allWalletsOk: true,
      nowMs: START_MS + 13 * MIN - 1,
      confirmMs: 3 * MIN,
    });
    assert.equal(early.action, "wait");
    assert.equal(early.changed, false);

    const due = evaluateClusterCloseState(early.episode, {
      activeWallets: [],
      activePoolAddresses: [],
      allWalletsOk: true,
      nowMs: START_MS + 13 * MIN,
      confirmMs: 3 * MIN,
    });
    assert.equal(due.action, "close_due");
  });

  it("re-open before confirm resets zero_since/close_attempts and merges late-joiners/pools", () => {
    const result = evaluateClusterCloseState(
      makeEpisode({
        wallets: [W1],
        poolAddresses: [POOL],
        zeroSinceMs: START_MS + 5 * MIN,
        closeAttempts: 2,
      }),
      {
        activeWallets: [W2, W3],
        activePoolAddresses: [POOL, POOL2],
        allWalletsOk: true,
        nowMs: START_MS + 6 * MIN,
        confirmMs: 3 * MIN,
      },
    );
    assert.equal(result.action, "active");
    assert.equal(result.changed, true);
    assert.equal(result.episode.zeroSinceMs, null);
    assert.equal(result.episode.closeAttempts, 0);
    assert.deepEqual(result.episode.wallets, [W1, W2, W3].sort());
    assert.deepEqual(result.episode.poolAddresses, [POOL, POOL2].sort());
  });

  it("merges late-joining wallets and new pools even while active with no zero timer", () => {
    const result = evaluateClusterCloseState(makeEpisode(), {
      activeWallets: [W3],
      activePoolAddresses: [POOL2],
      allWalletsOk: true,
      nowMs: START_MS + MIN,
      confirmMs: 3 * MIN,
    });
    assert.equal(result.action, "active");
    assert.equal(result.changed, true);
    assert.deepEqual(result.episode.wallets, [W1, W2, W3].sort());
    assert.deepEqual(result.episode.poolAddresses, [POOL, POOL2].sort());
  });

  it("retries failed PnL attempts up to 5 then marks fallback exhausted", () => {
    let attempts = 0;
    for (let expected = 1; expected <= 4; expected += 1) {
      const next = nextClusterCloseAttempt(attempts);
      assert.equal(next.attempts, expected);
      assert.equal(next.exhausted, false);
      attempts = next.attempts;
    }
    const final = nextClusterCloseAttempt(attempts);
    assert.deepEqual(final, { attempts: 5, exhausted: true });
  });
});

describe("Meteora closed PnL parser & SOL aggregation", () => {
  it("parses closed positions only and filters yesterday/open positions in aggregation", () => {
    const positions = [
      ...parseMeteoraClosedPnlPositions(
        {
          positions: [
            rawClosed("posA", {
              pnlSol: "2.0",
              allTimeDeposits: { total: { sol: "20" } },
              allTimeFees: { total: { sol: "0.5" } },
              createdAt: START_SEC - 300,
              closedAt: START_SEC + 600,
            }),
            rawClosed("posB", {
              pnlSol: "-0.5",
              allTimeDeposits: { total: { sol: "10" } },
              allTimeFees: { total: { sol: "0.2" } },
              createdAt: START_SEC + 60,
              closedAt: START_SEC + 1200,
            }),
            rawClosed("posOldCreated", { createdAt: START_SEC - 601 }),
            rawClosed("posOldClosed", { closedAt: START_SEC - 121 }),
            rawClosed("posOpen", { isClosed: false }),
            { positionAddress: "", isClosed: true, createdAt: START_SEC, closedAt: START_SEC },
          ],
        },
        W1,
        POOL,
      ),
      ...parseMeteoraClosedPnlPositions(
        {
          positions: [
            rawClosed("posC", {
              pnlSol: "0.75",
              allTimeDeposits: { total: { sol: "5" } },
              allTimeFees: { total: { sol: "0.1" } },
              createdAt: START_SEC - 500,
              closedAt: START_SEC + 900,
            }),
            rawClosed("posA", { pnlSol: "99" }),
          ],
        },
        W2,
        POOL2,
      ),
    ];

    const episode = makeEpisode();
    const summary = aggregateClusterEpisodePnl(positions, episode);
    assert.equal(summary.totalPositions, 3);
    assert.equal(summary.walletCounted, 2);
    assert.equal(summary.winWallets, 2);
    assert.ok(Math.abs(summary.totalPnlSol - 2.25) < 1e-9);
    assert.ok(Math.abs(summary.totalDepositSol - 35) < 1e-9);
    assert.ok(Math.abs(summary.totalFeeSol - 0.8) < 1e-9);
    assert.ok(Math.abs(summary.roiSolPct - (2.25 / 35) * 100) < 1e-9);
    assert.equal(summary.closedAtMaxSec, START_SEC + 1200);
    assert.equal(summary.durationMin, 20);
    assert.equal(summary.durationLabel, "20m");
    assert.equal(closedPositionMatchesEpisode(positions[2]!, episode), false);
    assert.equal(closedPositionMatchesEpisode(positions[3]!, episode), false);
  });

  it("counts a wallet as winner only when its sum PnL is positive", () => {
    const summary = aggregateClusterEpisodePnl(
      [
        normalized("p1", W1, -1.0),
        normalized("p2", W1, 0.25),
        normalized("p3", W2, 0.1),
      ],
      makeEpisode(),
    );
    assert.equal(summary.walletCounted, 2);
    assert.equal(summary.winWallets, 1);
    assert.equal(summary.totalPositions, 3);
    assert.ok(Math.abs(summary.totalPnlSol - -0.65) < 1e-9);
  });

  it("formats compact duration 42m and 1j 42m", () => {
    assert.equal(formatClusterDuration(42 * MIN), "42m");
    assert.equal(formatClusterDuration(102 * MIN), "1j 42m");
    assert.equal(formatClusterDuration(0), "0m");
  });
});

describe("Meteora fetch pagination", () => {
  it("follows hasNext up to page 2 until oldest closedAt crosses cutoff, and filters old rows", async () => {
    const urls: string[] = [];
    const fetchFn = async (url: string): Promise<Response> => {
      urls.push(url);
      const page = Number(new URL(url).searchParams.get("page"));
      const positions =
        page === 1
          ? [
              rawClosed("p1", { closedAt: START_SEC + 1000 }),
              rawClosed("p2", { closedAt: START_SEC + 100 }),
            ]
          : [
              rawClosed("p3", { closedAt: START_SEC + 50 }),
              rawClosed("p4", { closedAt: START_SEC - 130 }),
            ];
      return new Response(JSON.stringify({ positions, hasNext: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const positions = await fetchWalletPoolClosedPositions(W1, POOL, START_MS, fetchFn);
    assert.equal(urls.length, 2);
    assert.match(urls[0]!, /\/positions\/PoolMain11111111111111111111111111111111111\/pnl\?user=/);
    assert.match(urls[0]!, /status=closed/);
    assert.match(urls[0]!, /page=1/);
    assert.match(urls[0]!, /page_size=50/);
    assert.equal(positions.length, 4);
    const summary = aggregateClusterEpisodePnl(positions, makeEpisode({ wallets: [W1] }));
    assert.equal(summary.totalPositions, 3);
  });

  it("caps pagination at 3 pages even when hasNext stays true", async () => {
    let calls = 0;
    const fetchFn = async (): Promise<Response> => {
      calls += 1;
      return new Response(
        JSON.stringify({
          positions: [rawClosed(`p${calls}`, { closedAt: START_SEC + 1000 })],
          hasNext: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    await fetchWalletPoolClosedPositions(W1, POOL, START_MS, fetchFn);
    assert.equal(calls, 3);
  });

  it("throws on API error so the caller can count a failed attempt", async () => {
    const fetchFn = async (): Promise<Response> => new Response("upstream down", { status: 503 });
    await assert.rejects(
      () => fetchEpisodeClosedPnl(makeEpisode(), fetchFn),
      /Meteora closed PnL HTTP 503/,
    );
  });
});

describe("Cluster #5 close message & keyboard", () => {
  const profitSummary = {
    totalPnlSol: 2.25,
    totalDepositSol: 35,
    totalFeeSol: 0.8,
    roiSolPct: 6.428571,
    walletCounted: 2,
    winWallets: 2,
    totalPositions: 3,
    closedAtMaxSec: START_SEC + 1200,
    durationMs: 20 * MIN,
    durationMin: 20,
    durationLabel: "20m",
  };
  const basePayload: ClusterClosePayload = {
    mint: MINT,
    symbol: "TAPP",
    poolAddress: POOL,
    binStep: 100,
    baseFeePct: 1,
    summary: profitSummary,
  };

  it("formats profit with +SOL/ROI, modal/fee/duration, wallet and rebalance count", () => {
    assert.equal(
      buildClusterCloseMessage(basePayload),
      [
        "✅ <b>C5 CLOSE</b> · <b>$TAPP</b> · <b>+2.25 SOL</b> (<b>+6.4%</b>)",
        "Modal <b>35.00 SOL</b> · Fee <b>0.80 SOL</b> · Durasi <b>20m</b>",
        "Wallet <b>2/2 profit</b> · 3 pos · Pool <b>100/1%</b>",
      ].join("\n"),
    );
  });

  it("formats loss with ❌ and negative SOL/ROI, no rebalance suffix for one position", () => {
    const loss = buildClusterCloseMessage({
      ...basePayload,
      symbol: "BONK",
      summary: {
        ...profitSummary,
        totalPnlSol: -0.78,
        totalDepositSol: 12.5,
        totalFeeSol: 0.3,
        roiSolPct: -6.24,
        walletCounted: 1,
        winWallets: 0,
        totalPositions: 1,
        durationLabel: "42m",
      },
    });
    assert.equal(
      loss,
      [
        "❌ <b>C5 CLOSE</b> · <b>$BONK</b> · <b>-0.78 SOL</b> (<b>-6.2%</b>)",
        "Modal <b>12.50 SOL</b> · Fee <b>0.30 SOL</b> · Durasi <b>42m</b>",
        "Wallet <b>0/1 profit</b> · Pool <b>100/1%</b>",
      ].join("\n"),
    );
  });

  it("formats fallback when PnL is unavailable or zero positions", () => {
    assert.equal(
      buildClusterCloseMessage({ ...basePayload, summary: null }),
      "⚪ <b>C5 CLOSE</b> · <b>$TAPP</b> · Data PnL belum tersedia di Meteora",
    );
    assert.equal(
      buildClusterCloseMessage({
        ...basePayload,
        symbol: "<TAPP>",
        summary: { ...profitSummary, totalPositions: 0 },
      }),
      "⚪ <b>C5 CLOSE</b> · <b>$&lt;TAPP&gt;</b> · Data PnL belum tersedia di Meteora",
    );
  });

  it("builds a single read-only row without Entry spot:double", () => {
    const keyboard = buildClusterCloseKeyboard(MINT, POOL);
    assert.deepEqual(keyboard, {
      inline_keyboard: [
        [
          { text: "📋 Copy CA", copy_text: { text: MINT } },
          { text: "GMGN", url: `https://gmgn.ai/sol/token/${MINT}` },
          { text: "Meteora", url: `https://app.meteora.ag/dlmm/${POOL}` },
        ],
      ],
    });
    assert.ok(keyboard.inline_keyboard.flat().every((button) => !("text" in button && button.text.includes("Entry"))));
  });
});

describe("SQLite cluster_open_episodes CRUD", () => {
  it("upserts, lists, updates partial fields, and deletes an episode", () => {
    const episode = makeEpisode({
      mint: "MintCrud1111111111111111111111111111111111",
      symbol: "CRUD",
      poolAddresses: [POOL, POOL2],
      wallets: [W1, W2],
      openMessageId: 987,
      zeroSinceMs: null,
      closeAttempts: 0,
    });
    db.upsertClusterOpenEpisode(episode);
    const loaded = db.getClusterOpenEpisode(episode.mint);
    assert.deepEqual(loaded, episode);
    assert.ok(db.listClusterOpenEpisodes().some((row) => row.mint === episode.mint));

    const updated = db.updateClusterOpenEpisode(episode.mint, {
      wallets: [W1, W2, W3],
      poolAddresses: [POOL, POOL2],
      zeroSinceMs: START_MS + 5 * MIN,
      closeAttempts: 2,
    });
    assert.deepEqual(
      updated
        ? {
            wallets: updated.wallets,
            poolAddresses: updated.poolAddresses,
            zeroSinceMs: updated.zeroSinceMs,
            closeAttempts: updated.closeAttempts,
          }
        : null,
      {
        wallets: [W1, W2, W3],
        poolAddresses: [POOL, POOL2],
        zeroSinceMs: START_MS + 5 * MIN,
        closeAttempts: 2,
      },
    );

    db.deleteClusterOpenEpisode(episode.mint);
    assert.equal(db.getClusterOpenEpisode(episode.mint), undefined);
  });
});
