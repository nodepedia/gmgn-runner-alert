import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClusterOpenPools, type ClusterWalletPool } from "./cluster-alert-core.js";
import {
  CLUSTER_BOARD_MAX_MESSAGE_LENGTH,
  CLUSTER_BOARD_MAX_ROWS,
  CLUSTER_BOARD_MAX_SYMBOL_LENGTH,
  ClusterBoardDryRunThrottle,
  buildClusterBoard,
  buildClusterBoardMessage,
  evaluateClusterBoardDue,
  formatClusterBoardClock,
  sanitizeClusterBoardSymbol,
  updateDueClusterBoardChats,
  type ClusterBoardEpisodeInput,
} from "./cluster-board-core.js";
import { WSOL_MINT } from "./meteora-filter.js";
import type { ClusterBoardState } from "./db.js";

// Isolated DB/config for the SQLite CRUD test; never touch the real .env or data/bot.db.
process.env.DOTENV_CONFIG_PATH = join(tmpdir(), "gmgn-runner-alert-board-test-no-dotenv");
process.env.DOTENV_CONFIG_QUIET = "true";
process.env.GMGN_API_KEY = "test-gmgn-key";
process.env.DB_PATH = join(tmpdir(), `gmgn-runner-alert-board-test-${process.pid}.db`);
const db = await import("./db.js");
const { upsertClusterOpenBoardForChat } = await import("./telegram.js");

const MINT_A = "MintAlpha1111111111111111111111111111111111";
const MINT_B = "MintBravo1111111111111111111111111111111111";
const MINT_C = "MintCharlie11111111111111111111111111111111";
const MIN = 60_000;
const HOUR = 60 * MIN;
const START_MS = 1_800_000_000_000;
// 2026-12-31 04:05 UTC = 11:05 WIB
const NOW_MS = Date.UTC(2026, 11, 31, 4, 5);

function pool(
  mint: string,
  overrides: Partial<Omit<ClusterWalletPool, "mint">> = {},
): ClusterWalletPool {
  return {
    mint,
    poolAddress: "PoolDefault",
    symbol: "TAPP",
    balancesSol: 0,
    inRange: true,
    depositSol: 0,
    pnlSol: 0,
    unclaimedFeesSol: 0,
    ...overrides,
  };
}

function episode(
  mint: string,
  symbol: string,
  startedAtMs: number,
): ClusterBoardEpisodeInput {
  return { mint, symbol, startedAtMs };
}

function boardFixture(): {
  episodes: ClusterBoardEpisodeInput[];
  walletPools: Map<string, ClusterWalletPool[]>;
} {
  const walletPools = new Map<string, ClusterWalletPool[]>([
    [
      "W1",
      [
        pool(MINT_A, {
          poolAddress: "PoolA1",
          symbol: "reBase",
          inRange: true,
          depositSol: 10,
          pnlSol: 2,
          unclaimedFeesSol: 0.1,
        }),
        pool(MINT_A, {
          poolAddress: "PoolA2",
          symbol: "reBase",
          inRange: false,
          depositSol: 5,
          pnlSol: -1,
          unclaimedFeesSol: 0.05,
        }),
      ],
    ],
    [
      "W2",
      [
        pool(MINT_A, {
          poolAddress: "PoolA3",
          symbol: "reBase",
          inRange: false,
          depositSol: 4,
          pnlSol: 0.4,
          unclaimedFeesSol: 0.02,
        }),
      ],
    ],
    [
      "W3",
      [
        pool(MINT_B, {
          poolAddress: "PoolB1",
          symbol: "OBLIT",
          inRange: true,
          depositSol: 8,
          pnlSol: -2,
          unclaimedFeesSol: 0.3,
        }),
      ],
    ],
    ["W4", [pool("MintOther1111111111111111111111111111111111", { inRange: true })]],
  ]);
  const episodes = [
    episode(MINT_A, "reBase", NOW_MS - 47 * HOUR - 5 * MIN),
    episode(MINT_B, "OBLIT", NOW_MS - 2 * HOUR),
  ];
  return { episodes, walletPools };
}

describe("parseClusterOpenPools unrealized fields", () => {
  it("reads totalDepositSol, pnlSol, and unclaimedFeesSol from portfolio/open rows", () => {
    const parsed = parseClusterOpenPools([
      {
        poolAddress: "PoolA",
        tokenXMint: MINT_A,
        tokenYMint: WSOL_MINT,
        tokenX: { symbol: "reBase" },
        tokenY: "SOL",
        balancesSol: "2.1",
        openPositionCount: 1,
        positionsOutOfRange: [],
        outOfRange: false,
        totalDepositSol: "12.50",
        pnlSol: "0.83",
        unclaimedFeesSol: 0.21,
      },
      {
        poolAddress: "PoolB",
        tokenXMint: MINT_B,
        tokenYMint: WSOL_MINT,
        tokenX: { symbol: "OBLIT" },
        balancesSol: 1,
        openPositionCount: 2,
        positionsOutOfRange: ["p1", "p2"],
        totalDepositSol: "7.25",
        pnlSol: -1.5,
        unclaimedFeesSol: "0.045",
      },
    ]);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.depositSol, 12.5);
    assert.equal(parsed[0]?.pnlSol, 0.83);
    assert.equal(parsed[0]?.unclaimedFeesSol, 0.21);
    assert.equal(parsed[0]?.inRange, true);
    assert.equal(parsed[1]?.depositSol, 7.25);
    assert.equal(parsed[1]?.pnlSol, -1.5);
    assert.equal(parsed[1]?.unclaimedFeesSol, 0.045);
    assert.equal(parsed[1]?.inRange, false);
  });

  it("falls back to 0 when the unrealized fields are missing, non-numeric, or non-finite", () => {
    const base = {
      poolAddress: "PoolBad",
      tokenXMint: MINT_A,
      tokenYMint: WSOL_MINT,
      tokenX: { symbol: "BAD" },
      balancesSol: "1",
      openPositionCount: 1,
      positionsOutOfRange: [],
    };
    const parsed = parseClusterOpenPools([
      base,
      { ...base, totalDepositSol: "abc", pnlSol: null, unclaimedFeesSol: "" },
      { ...base, totalDepositSol: Number.NaN, pnlSol: Number.POSITIVE_INFINITY, unclaimedFeesSol: {} },
    ]);
    assert.equal(parsed.length, 3);
    for (const row of parsed) {
      assert.equal(row.depositSol, 0);
      assert.equal(row.pnlSol, 0);
      assert.equal(row.unclaimedFeesSol, 0);
    }
  });
});

describe("buildClusterBoard aggregation", () => {
  it("aggregates across pools per mint: one wallet with 2 pools counts once, In is per wallet, totals correct", () => {
    const { episodes, walletPools } = boardFixture();
    const summary = buildClusterBoard(episodes, walletPools, NOW_MS);
    assert.equal(summary.activeCount, 2);
    assert.equal(summary.closingCount, 0);
    assert.equal(summary.entries.length, 2);

    // MINT_B: -2/8 = -25% => ranks below MINT_A (+1.4/19 = +7.368%).
    const [first, second] = summary.entries;
    assert.equal(first?.mint, MINT_A);
    assert.equal(first?.symbol, "reBase");
    assert.equal(first?.activeWallets, 2);
    assert.equal(first?.inRangeWallets, 1);
    assert.equal(first?.depositSol, 19);
    assert.ok(Math.abs((first?.pnlSol ?? 0) - 1.4) < 1e-9);
    assert.ok(Math.abs((first?.unclaimedFeesSol ?? 0) - 0.17) < 1e-9);
    assert.ok(Math.abs((first?.roiSolPct ?? 0) - (1.4 / 19) * 100) < 1e-9);
    assert.equal(first?.durationLabel, "47j 5m");
    assert.equal(first?.closing, false);

    assert.equal(second?.mint, MINT_B);
    assert.equal(second?.activeWallets, 1);
    assert.equal(second?.inRangeWallets, 1);
    assert.equal(second?.depositSol, 8);
    assert.equal(second?.pnlSol, -2);
    assert.equal(second?.unclaimedFeesSol, 0.3);
    assert.equal(second?.roiSolPct, -25);
    assert.equal(second?.durationLabel, "2j 0m");

    assert.ok(Math.abs(summary.totalPnlSol - -0.6) < 1e-9);
    assert.equal(summary.totalDepositSol, 27);
    assert.ok(Math.abs(summary.totalRoiSolPct - (-0.6 / 27) * 100) < 1e-9);
    assert.ok(Math.abs(summary.totalUnclaimedFeesSol - 0.47) < 1e-9);
  });

  it("falls back to pool symbol when episode has no symbol", () => {
    const { walletPools } = boardFixture();
    const summary = buildClusterBoard(
      [{ mint: MINT_A, symbol: null, startedAtMs: NOW_MS - HOUR }],
      walletPools,
      NOW_MS,
    );
    assert.equal(summary.entries[0]?.symbol, "reBase");
  });

  it("labels zero-wallet episodes as closing and excludes them from active count and totals", () => {
    const { episodes, walletPools } = boardFixture();
    const withClosing = [
      ...episodes,
      episode(MINT_C, "DEAD", NOW_MS - 3 * MIN),
    ];
    const summary = buildClusterBoard(withClosing, walletPools, NOW_MS);
    assert.equal(summary.activeCount, 2);
    assert.equal(summary.closingCount, 1);
    assert.equal(summary.entries.length, 3);
    const closing = summary.entries[2];
    assert.equal(closing?.mint, MINT_C);
    assert.equal(closing?.closing, true);
    assert.equal(closing?.activeWallets, 0);
    assert.equal(closing?.inRangeWallets, 0);
    assert.equal(closing?.depositSol, 0);
    assert.equal(closing?.pnlSol, 0);
    assert.equal(closing?.roiSolPct, 0);
    assert.equal(closing?.durationLabel, "3m");
    // Totals above stay identical to the fixture without the closing episode.
    assert.equal(summary.totalDepositSol, 27);
    assert.ok(Math.abs(summary.totalPnlSol - -0.6) < 1e-9);

    const text = buildClusterBoardMessage(summary, NOW_MS);
    assert.match(text, /<b>2 aktif<\/b>/);
    assert.match(text, /\n⚪ <b>\$DEAD<\/b> · <b>closing<\/b> · 0w \(In 0\) · 3m\n/);
  });

  it("sorts by ROI desc, then pnlSol desc, then startedAtMs asc, with pnl icons", () => {
    const t = NOW_MS - HOUR;
    const episodes = [
      episode("MintLoss", "LOSS", t),
      episode("MintZero", "ZERO", t),
      episode("MintWin", "WIN", t),
      episode("MintTieLowPnl", "TIELOW", t),
      episode("MintTieHighPnl", "TIEHIGH", t),
      episode("MintTieLate", "TIELATE", t + 10 * MIN),
      episode("MintTieEarly", "TIEEARLY", t),
    ];
    const walletPools = new Map<string, ClusterWalletPool[]>([
      ["W1", [pool("MintLoss", { depositSol: 10, pnlSol: -1.9, symbol: "LOSS" })]],
      ["W2", [pool("MintZero", { depositSol: 10, pnlSol: 0, symbol: "ZERO" })]],
      ["W3", [pool("MintWin", { depositSol: 10, pnlSol: 3.48, symbol: "WIN" })]],
      // Same +10% ROI, smaller pnl because smaller deposit.
      ["W4", [pool("MintTieLowPnl", { depositSol: 5, pnlSol: 0.5, symbol: "TIELOW" })]],
      // Same +10% ROI, bigger pnl; also tie with TIEHIGH on startedAt.
      ["W5", [pool("MintTieHighPnl", { depositSol: 20, pnlSol: 2, symbol: "TIEHIGH" })]],
      ["W6", [pool("MintTieLate", { depositSol: 20, pnlSol: 2, symbol: "TIELATE" })]],
      ["W7", [pool("MintTieEarly", { depositSol: 20, pnlSol: 2, symbol: "TIEEARLY" })]],
    ]);
    const summary = buildClusterBoard(episodes, walletPools, NOW_MS);
    assert.deepEqual(
      summary.entries.map((entry) => entry.symbol),
      ["WIN", "TIEEARLY", "TIEHIGH", "TIELATE", "TIELOW", "ZERO", "LOSS"],
    );
    const text = buildClusterBoardMessage(summary, NOW_MS);
    assert.match(text, /\n🟢 <b>\$WIN<\/b> · <b>\+34\.8%<\/b> \(\+3\.48 SOL\)/);
    assert.match(text, /\n⚪ <b>\$ZERO<\/b> · <b>\+0\.0%<\/b> \(\+0\.00 SOL\)/);
    assert.match(text, /\n🔴 <b>\$LOSS<\/b> · <b>-19\.0%<\/b> \(-1\.90 SOL\)/);
  });
});

describe("formatClusterBoardClock & buildClusterBoardMessage", () => {
  it("formats HH:MM WIB fixed at UTC+7 regardless of machine timezone", () => {
    assert.equal(formatClusterBoardClock(NOW_MS), "11:05 WIB");
    assert.equal(formatClusterBoardClock(Date.UTC(2026, 11, 31, 20, 30)), "03:30 WIB");
    assert.equal(formatClusterBoardClock(Date.UTC(2026, 0, 1, 0, 0)), "07:00 WIB");
  });

  it("renders empty state with 0 aktif and WIB clock", () => {
    const summary = buildClusterBoard([], new Map(), NOW_MS);
    assert.equal(summary.activeCount, 0);
    assert.deepEqual(summary.entries, []);
    assert.equal(
      buildClusterBoardMessage(summary, NOW_MS),
      [
        "💓 <b>C5 OPEN BOARD</b> · <b>0 aktif</b> (11:05 WIB)",
        "Belum ada episode C5 terbuka saat ini.",
      ].join("\n"),
    );
  });

  it("renders the compact HTML board with signed total, Modal, rows, and footer", () => {
    const episodes = [
      episode(MINT_A, "reBase", NOW_MS - 47 * HOUR),
      episode(MINT_B, "OBLIT", NOW_MS - 46 * HOUR),
      episode(MINT_C, "PLAY", NOW_MS - 27 * HOUR),
    ];
    const walletPools = new Map<string, ClusterWalletPool[]>([
      ["W1", [pool(MINT_A, { symbol: "reBase", depositSol: 10, pnlSol: 3.48 })]],
      ["W2", [pool(MINT_B, { symbol: "OBLIT", depositSol: 10, pnlSol: 2.89 })]],
      ["W3", [pool(MINT_C, { symbol: "PLAY", depositSol: 10, pnlSol: -1.9 })]],
    ]);
    const summary = buildClusterBoard(episodes, walletPools, NOW_MS);
    assert.equal(
      buildClusterBoardMessage(summary, NOW_MS),
      [
        "💓 <b>C5 OPEN BOARD</b> · <b>3 aktif</b> (11:05 WIB)",
        "Total Unrealized: <b>+4.47 SOL</b> (<b>+14.9%</b>) · Modal <b>30.00 SOL</b>",
        "",
        "🟢 <b>$reBase</b> · <b>+34.8%</b> (+3.48 SOL) · 1w (In 1) · 47j 0m",
        "🟢 <b>$OBLIT</b> · <b>+28.9%</b> (+2.89 SOL) · 1w (In 1) · 46j 0m",
        "🔴 <b>$PLAY</b> · <b>-19.0%</b> (-1.90 SOL) · 1w (In 1) · 27j 0m",
        "",
        "<i>*Unrealized = belum dicairkan, bisa berubah sebelum tutup.</i>",
      ].join("\n"),
    );
  });

  it("escapes HTML in symbols and handles zero deposit without NaN", () => {
    const episodes = [episode(MINT_A, "<BAD>", NOW_MS - HOUR)];
    const walletPools = new Map<string, ClusterWalletPool[]>([
      ["W1", [pool(MINT_A, { symbol: "<BAD>", depositSol: 0, pnlSol: 0 })]],
    ]);
    const summary = buildClusterBoard(episodes, walletPools, NOW_MS);
    assert.equal(summary.entries[0]?.roiSolPct, 0);
    const text = buildClusterBoardMessage(summary, NOW_MS);
    assert.match(text, /\$&lt;BAD&gt;/);
    assert.doesNotMatch(text, /NaN|undefined/);
  });

  it("truncates rows beyond 25 episodes and adds one hidden-count line", () => {
    const total = CLUSTER_BOARD_MAX_ROWS + 3;
    const episodes: ClusterBoardEpisodeInput[] = [];
    const walletPools = new Map<string, ClusterWalletPool[]>();
    for (let index = 0; index < total; index += 1) {
      const mint = `Mint${String(index).padStart(43, "0")}`;
      episodes.push(episode(mint, `T${index}`, NOW_MS - HOUR));
      walletPools.set(`W${index}`, [pool(mint, { symbol: `T${index}`, depositSol: 1, pnlSol: 0.1 })]);
    }
    const summary = buildClusterBoard(episodes, walletPools, NOW_MS);
    assert.equal(summary.activeCount, total);
    const text = buildClusterBoardMessage(summary, NOW_MS);
    const lines = text.split("\n");
    assert.equal(lines[0], "💓 <b>C5 OPEN BOARD</b> · <b>28 aktif</b> (11:05 WIB)");
    assert.equal(lines.at(-3), "... +3 episode lain");
    assert.equal(lines.at(-2), "");
    assert.equal(lines.at(-1), "<i>*Unrealized = belum dicairkan, bisa berubah sebelum tutup.</i>");
    // 2 header lines + blank + 25 rows + truncation + blank + footer.
    assert.equal(lines.length, 2 + 1 + CLUSTER_BOARD_MAX_ROWS + 1 + 1 + 1);
    // Exactly 25 token rows.
    assert.equal(lines.slice(3, 3 + CLUSTER_BOARD_MAX_ROWS).filter((line) => line.includes("<b>$")).length, 25);
    assert.ok(text.length < 4096, `board too long: ${text.length}`);
  });

  it("caps truncation rows at maxRows and handles exactly 25 episodes without truncation line", () => {
    const episodes: ClusterBoardEpisodeInput[] = [];
    const walletPools = new Map<string, ClusterWalletPool[]>();
    for (let index = 0; index < CLUSTER_BOARD_MAX_ROWS; index += 1) {
      const mint = `Mint${String(index).padStart(43, "0")}`;
      episodes.push(episode(mint, `T${index}`, NOW_MS - HOUR));
      walletPools.set(`W${index}`, [pool(mint, { symbol: `T${index}`, depositSol: 1, pnlSol: 0.1 })]);
    }
    const text = buildClusterBoardMessage(buildClusterBoard(episodes, walletPools, NOW_MS), NOW_MS);
    assert.doesNotMatch(text, /episode lain/);
    assert.equal(text.split("\n").length, 2 + 1 + CLUSTER_BOARD_MAX_ROWS + 1 + 1);
  });
});

describe("symbol sanitization & 4096 hard cap", () => {
  it("collapses whitespace/CR/LF and caps symbol length before HTML escaping", () => {
    assert.equal(sanitizeClusterBoardSymbol("  AAA\nBBB\r\nCCC\t "), "AAA BBB CCC");
    assert.equal(sanitizeClusterBoardSymbol("&".repeat(30) + "\r\nEVIL"), "&".repeat(24));
    assert.equal(sanitizeClusterBoardSymbol(" \r\n "), undefined);
    assert.equal(sanitizeClusterBoardSymbol(null), undefined);
    assert.equal(Array.from(sanitizeClusterBoardSymbol("x".repeat(100)) ?? "").length, CLUSTER_BOARD_MAX_SYMBOL_LENGTH);

    const episodes = [episode(MINT_A, "AAAA\r\nBBBB\nCCCC", NOW_MS - HOUR)];
    const walletPools = new Map<string, ClusterWalletPool[]>([
      ["W1", [pool(MINT_A, { symbol: "AAAA\r\nBBBB\nCCCC", depositSol: 10, pnlSol: 1 })]],
    ]);
    const summary = buildClusterBoard(episodes, walletPools, NOW_MS);
    assert.equal(summary.entries[0]?.symbol, "AAAA BBBB CCCC");
    const text = buildClusterBoardMessage(summary, NOW_MS);
    assert.doesNotMatch(text, /\r/);
    assert.match(text, /\n🟢 <b>\$AAAA BBBB CCCC<\/b> · <b>\+10\.0%<\/b>/);
    assert.equal(text.split("\n").filter((line) => /<b>\$/.test(line)).length, 1);
  });

  it("keeps 25+ long '&' symbols with CR/LF to one line per episode and hard-caps HTML at 4096 chars", () => {
    const total = CLUSTER_BOARD_MAX_ROWS + 3;
    const evilSymbol = `${"&".repeat(30)}\r\nEVIL`;
    const episodes: ClusterBoardEpisodeInput[] = [];
    const walletPools = new Map<string, ClusterWalletPool[]>();
    for (let index = 0; index < total; index += 1) {
      const mint = `Mint${String(index).padStart(43, "0")}`;
      episodes.push(episode(mint, evilSymbol, NOW_MS - HOUR));
      walletPools.set(`W${index}`, [
        pool(mint, { symbol: evilSymbol, depositSol: 10, pnlSol: 1 + index / 100 }),
      ]);
    }
    const summary = buildClusterBoard(episodes, walletPools, NOW_MS);
    assert.equal(summary.entries[0]?.symbol, "&".repeat(CLUSTER_BOARD_MAX_SYMBOL_LENGTH));

    const text = buildClusterBoardMessage(summary, NOW_MS);
    assert.ok(text.length <= CLUSTER_BOARD_MAX_MESSAGE_LENGTH, `length ${text.length}`);
    assert.ok(text.length > 1000, "board should stay substantial");
    assert.doesNotMatch(text, /\r/);
    assert.doesNotMatch(text, /EVIL/);
    assert.doesNotMatch(text, /&(?!amp;)/, "all '&' in symbols must be HTML-escaped");

    const lines = text.split("\n");
    assert.equal(lines[0], `💓 <b>C5 OPEN BOARD</b> · <b>${total} aktif</b> (11:05 WIB)`);
    assert.match(lines[1] ?? "", /^Total Unrealized: /);
    assert.equal(lines[2], "");
    assert.equal(lines.at(-1), "<i>*Unrealized = belum dicairkan, bisa berubah sebelum tutup.</i>");
    assert.equal(lines.at(-2), "");

    const rowLines = lines.filter((line) => /^(🟢|⚪|🔴) <b>\$/.test(line));
    assert.ok(rowLines.length >= 1 && rowLines.length < CLUSTER_BOARD_MAX_ROWS, `rows ${rowLines.length}`);
    for (const row of rowLines) {
      assert.match(
        row,
        /^(🟢|⚪|🔴) <b>\$(&amp;){24}<\/b> · <b>\+[\d.]+%<\/b> \(\+[\d.]+ SOL\) · 1w \(In 1\) · 1j 0m$/,
      );
    }
    const hiddenLine = lines.find((line) => line.startsWith("... +"));
    assert.ok(hiddenLine, "truncation line expected");
    const hidden = Number(/^\.\.\. \+(\d+) episode lain$/.exec(hiddenLine ?? "")?.[1]);
    assert.equal(hidden, total - rowLines.length);
    assert.equal(lines.length, 2 + 1 + rowLines.length + 1 + 1 + 1);
  });
});

describe("ClusterBoardDryRunThrottle", () => {
  it("throttles DRY_RUN logging to the board interval and never consumes on partial wallet fetch", () => {
    const throttle = new ClusterBoardDryRunThrottle();
    const intervalMs = 60 * MIN;
    assert.equal(throttle.shouldLog({ nowMs: NOW_MS, intervalMs, allWalletsOk: false }), false);
    assert.equal(throttle.shouldLog({ nowMs: NOW_MS, intervalMs, allWalletsOk: true }), true);
    assert.equal(throttle.shouldLog({ nowMs: NOW_MS + 90_000, intervalMs, allWalletsOk: true }), false);
    assert.equal(throttle.shouldLog({ nowMs: NOW_MS + intervalMs - 1, intervalMs, allWalletsOk: true }), false);
    assert.equal(throttle.shouldLog({ nowMs: NOW_MS + intervalMs, intervalMs, allWalletsOk: true }), true);
    assert.equal(
      throttle.shouldLog({ nowMs: NOW_MS + intervalMs + 90_000, intervalMs, allWalletsOk: false }),
      false,
    );
    assert.equal(throttle.shouldLog({ nowMs: NOW_MS + 2 * intervalMs, intervalMs, allWalletsOk: true }), true);
  });
});

describe("updateDueClusterBoardChats per-chat retry", () => {
  it("retries only the failed chat on the next poll after the other chat already succeeded", async () => {
    const intervalMs = 60 * MIN;
    const t0 = NOW_MS;
    const states = new Map<string, ClusterBoardState>([
      ["1001", { chatId: "1001", threadId: 7, messageId: 901, updatedAtMs: t0 - intervalMs }],
      ["1002", { chatId: "1002", threadId: 7, messageId: 902, updatedAtMs: t0 - intervalMs }],
    ]);
    const store = {
      get: (chatId: string) => states.get(chatId),
      upsert: (state: ClusterBoardState) => {
        states.set(state.chatId, state);
      },
    };
    const calls: Array<{ method: string; chatId: unknown; messageId: unknown }> = [];
    let failChat2 = true;
    const call = async (method: string, body: Record<string, unknown>) => {
      calls.push({ method, chatId: body.chat_id, messageId: body.message_id });
      if (body.chat_id === "1002" && failChat2) {
        return new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 30",
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const runRound = (nowMs: number) =>
      updateDueClusterBoardChats(
        {
          chatIds: ["1001", "1002"],
          nowMs,
          intervalMs,
          allWalletsOk: true,
          getUpdatedAtMs: (chatId) => store.get(chatId)?.updatedAtMs,
          upsertForChat: (chatId, text) =>
            upsertClusterOpenBoardForChat(chatId, text, { store, call, threadId: 7, nowMs }),
        },
        "board text",
      );

    const round1 = await runRound(t0);
    assert.deepEqual(round1.dueChatIds, ["1001", "1002"]);
    assert.deepEqual(round1.updatedChatIds, ["1001"]);
    assert.deepEqual(round1.failedChatIds, ["1002"]);
    assert.equal(round1.errors.length, 1);
    assert.equal(round1.errors[0]?.chatId, "1002");
    assert.match(round1.errors[0]?.error ?? "", /Telegram HTTP 429/);
    assert.equal(states.get("1001")?.updatedAtMs, t0);
    assert.equal(states.get("1002")?.updatedAtMs, t0 - intervalMs);
    assert.deepEqual(calls, [
      { method: "editMessageText", chatId: "1001", messageId: 901 },
      { method: "editMessageText", chatId: "1002", messageId: 902 },
    ]);

    calls.length = 0;
    failChat2 = false;
    const round2 = await runRound(t0 + 90_000);
    assert.deepEqual(round2.dueChatIds, ["1002"]);
    assert.deepEqual(round2.updatedChatIds, ["1002"]);
    assert.deepEqual(round2.failedChatIds, []);
    assert.deepEqual(round2.errors, []);
    // Chat 1 is not edited again on the 90s retry poll; only chat 2 is touched.
    assert.deepEqual(calls, [{ method: "editMessageText", chatId: "1002", messageId: 902 }]);
    assert.equal(states.get("1001")?.updatedAtMs, t0);
    assert.equal(states.get("1002")?.updatedAtMs, t0 + 90_000);
  });
});

describe("evaluateClusterBoardDue", () => {
  const intervalMs = 60 * MIN;

  it("is due when there is no saved board state yet", () => {
    assert.deepEqual(
      evaluateClusterBoardDue({ updatedAtMs: undefined, nowMs: NOW_MS, intervalMs, allWalletsOk: true }),
      { due: true, reason: "no_state" },
    );
    assert.deepEqual(
      evaluateClusterBoardDue({ updatedAtMs: null, nowMs: NOW_MS, intervalMs, allWalletsOk: true }),
      { due: true, reason: "no_state" },
    );
  });

  it("is due only once nowMs - updatedAtMs reaches the interval", () => {
    const updatedAtMs = NOW_MS - intervalMs;
    assert.deepEqual(
      evaluateClusterBoardDue({ updatedAtMs, nowMs: NOW_MS, intervalMs, allWalletsOk: true }),
      { due: true, reason: "interval_elapsed" },
    );
    assert.deepEqual(
      evaluateClusterBoardDue({ updatedAtMs: updatedAtMs + 1, nowMs: NOW_MS, intervalMs, allWalletsOk: true }),
      { due: false, reason: "not_due" },
    );
    assert.deepEqual(
      evaluateClusterBoardDue({ updatedAtMs: NOW_MS - intervalMs - 1, nowMs: NOW_MS, intervalMs, allWalletsOk: true }),
      { due: true, reason: "interval_elapsed" },
    );
    // Clock skew backwards must not trigger a refresh.
    assert.deepEqual(
      evaluateClusterBoardDue({ updatedAtMs: NOW_MS + MIN, nowMs: NOW_MS, intervalMs, allWalletsOk: true }),
      { due: false, reason: "not_due" },
    );
  });

  it("never fires when any wallet fetch failed, even if the interval elapsed or no state exists", () => {
    assert.deepEqual(
      evaluateClusterBoardDue({ updatedAtMs: undefined, nowMs: NOW_MS, intervalMs, allWalletsOk: false }),
      { due: false, reason: "wallets_incomplete" },
    );
    assert.deepEqual(
      evaluateClusterBoardDue({
        updatedAtMs: NOW_MS - intervalMs * 5,
        nowMs: NOW_MS,
        intervalMs,
        allWalletsOk: false,
      }),
      { due: false, reason: "wallets_incomplete" },
    );
  });
});

describe("SQLite cluster_board_state CRUD", () => {
  it("inserts, reads, overwrites message_id/thread_id, and deletes board state", () => {
    const chatId = "-1001234567890";
    db.deleteClusterBoardState(chatId);
    assert.equal(db.getClusterBoardState(chatId), undefined);

    db.upsertClusterBoardState({
      chatId,
      threadId: 7,
      messageId: 555,
      updatedAtMs: NOW_MS,
    });
    assert.deepEqual(db.getClusterBoardState(chatId), {
      chatId,
      threadId: 7,
      messageId: 555,
      updatedAtMs: NOW_MS,
    });

    db.upsertClusterBoardState({
      chatId,
      threadId: null,
      messageId: 777,
      updatedAtMs: NOW_MS + 60 * MIN,
    });
    assert.deepEqual(db.getClusterBoardState(chatId), {
      chatId,
      threadId: null,
      messageId: 777,
      updatedAtMs: NOW_MS + 60 * MIN,
    });

    db.deleteClusterBoardState(chatId);
    assert.equal(db.getClusterBoardState(chatId), undefined);
  });
});
