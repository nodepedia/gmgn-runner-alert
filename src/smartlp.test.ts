import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aggregateSmartLpOpen,
  formatSmartLpCompact,
  formatSmartLpLine,
  SMART_LP_WATCHLIST,
} from "./smartlp.js";

const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN_A = "MintAlpha1111111111111111111111111111111111";
const TOKEN_PRE = "MintPreIpo111111111111111111111111111111111";

describe("SMART_LP_WATCHLIST", () => {
  it("contains 18 unique valid addresses across groups A, B, C, and D", () => {
    assert.equal(SMART_LP_WATCHLIST.length, 18);
    const addrs = new Set(SMART_LP_WATCHLIST.map((w) => w.addr));
    assert.equal(addrs.size, 18);
    for (const wallet of SMART_LP_WATCHLIST) {
      assert.match(wallet.addr, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    }
    const counts = { A: 0, B: 0, C: 0, D: 0 };
    for (const wallet of SMART_LP_WATCHLIST) counts[wallet.group] += 1;
    assert.deepEqual(counts, { A: 8, B: 5, C: 4, D: 1 });
  });
});

describe("aggregateSmartLpOpen", () => {
  it("merges cross-pool positions per Token CA and ignores WSOL/USDC as base", () => {
    const wA = SMART_LP_WATCHLIST[0]!;
    const wB = SMART_LP_WATCHLIST[8]!;
    const wD = SMART_LP_WATCHLIST[17]!;

    const map = aggregateSmartLpOpen([
      {
        wallet: wA,
        pools: [
          {
            tokenXMint: TOKEN_A,
            tokenYMint: WSOL,
            openPositionCount: 1,
            positionsOutOfRange: ["p1"],
            outOfRange: true,
            balancesSol: "10.5",
            pnlSol: "0.5",
          },
          {
            tokenXMint: WSOL,
            tokenYMint: TOKEN_A,
            openPositionCount: 2,
            positionsOutOfRange: ["p2"],
            outOfRange: true,
            balancesSol: 5.0,
            pnlSol: "-0.2",
          },
          {
            tokenXMint: WSOL,
            tokenYMint: USDC,
            openPositionCount: 1,
            outOfRange: false,
            balancesSol: 99,
            pnlSol: 1,
          },
        ],
      },
      {
        wallet: wB,
        pools: [
          {
            tokenXMint: TOKEN_A,
            tokenYMint: WSOL,
            openPositionCount: 1,
            positionsOutOfRange: ["p3"],
            outOfRange: true,
            balancesSol: 20,
            pnlSol: 2.2,
          },
        ],
      },
      {
        wallet: wD,
        pools: [
          {
            tokenXMint: TOKEN_PRE,
            tokenYMint: USDC,
            openPositionCount: 1,
            outOfRange: false,
            balancesSol: 4.5,
            pnlSol: 1.5,
          },
        ],
      },
    ]);

    assert.equal(map.has(WSOL), false);
    assert.equal(map.has(USDC), false);

    const alpha = map.get(TOKEN_A);
    assert.ok(alpha);
    assert.deepEqual(alpha.groups, ["A", "B"]);
    assert.equal(alpha.abcGroupCount, 2);
    assert.equal(alpha.totalWallets, 2);
    assert.equal(alpha.inRangeWallets, 1);
    assert.equal(alpha.oorOnlyWallets, 1);
    assert.equal(alpha.totalBalSol, 35.5);
    assert.ok(Math.abs(alpha.totalPnlSol - 2.5) < 1e-9);

    const pre = map.get(TOKEN_PRE);
    assert.ok(pre);
    assert.deepEqual(pre.groups, ["D"]);
    assert.equal(pre.abcGroupCount, 0);
    assert.equal(pre.totalWallets, 1);
    assert.equal(pre.inRangeWallets, 1);

    assert.equal(formatSmartLpLine(alpha), "🧠 SmartLP: 2/3 grup (A+B · 1/2 In · 35.5 SOL)");
    assert.equal(formatSmartLpCompact(alpha), "🧠 2/3 (1/2 In)");
    assert.equal(formatSmartLpLine(pre), "🧠 SmartLP: Pre-IPO (D · 1/1 In · 4.5 SOL)");
    assert.equal(formatSmartLpCompact(pre), "🧠 D (1/1 In)");
    assert.equal(formatSmartLpLine(undefined), "🧠 SmartLP: 0 (Market murni)");
    assert.equal(formatSmartLpCompact(undefined), undefined);
  });
});