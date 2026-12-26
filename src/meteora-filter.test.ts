import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computePullback24hPct,
  parseDiscovery30m,
  parseDlmmSolPools,
  selectBestDlmmSolPool,
  WSOL_MINT,
} from "./meteora-filter.js";
import type { Candle } from "./supertrend.js";

const MINT = "TokenMint1111111111111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

describe("parseDlmmSolPools", () => {
  it("keeps non-blacklisted Token/SOL pools, sets side, and computes feeTvl30mPct", () => {
    const raw = [
      {
        address: "PoolX",
        name: "TKN-SOL",
        tvl: 50_000,
        is_blacklisted: false,
        token_x: { address: MINT },
        token_y: { address: WSOL_MINT },
        pool_config: { bin_step: 100, base_fee_pct: 1.0 },
        fees: { "30m": 50 },
        volume: { "30m": 5_000 },
      },
      {
        address: "PoolY",
        name: "SOL-TKN",
        tvl: 25_000,
        token_x: { address: WSOL_MINT },
        token_y: { address: MINT },
        pool_config: { bin_step: 80, base_fee_pct: 0.8 },
        fees: { "30m": 100 },
        volume: { "30m": 12_000 },
      },
      {
        address: "PoolUsdc",
        name: "TKN-USDC",
        tvl: 200_000,
        token_x: { address: MINT },
        token_y: { address: USDC },
        pool_config: { bin_step: 100, base_fee_pct: 1.0 },
        fees: { "30m": 500 },
      },
      {
        address: "PoolBlack",
        name: "TKN-SOL",
        tvl: 200_000,
        is_blacklisted: true,
        token_x: { address: MINT },
        token_y: { address: WSOL_MINT },
        pool_config: { bin_step: 100, base_fee_pct: 1.0 },
        fees: { "30m": 500 },
      },
    ];

    const pools = parseDlmmSolPools(raw, MINT);
    assert.equal(pools.length, 2);
    assert.equal(pools[0]?.address, "PoolX");
    assert.equal(pools[0]?.side, "x");
    assert.equal(pools[0]?.feeTvl30mPct, 0.1);
    assert.equal(pools[1]?.address, "PoolY");
    assert.equal(pools[1]?.side, "y");
    assert.equal(pools[1]?.feeTvl30mPct, 0.4);
  });
});

describe("selectBestDlmmSolPool", () => {
  const basePool = {
    pair: "TKN-SOL",
    baseFeePct: 1,
    vol30mUsd: 1_000,
    side: "x" as const,
  };

  it("returns no_dlmm_sol_pool when empty", () => {
    const res = selectBestDlmmSolPool([], { minTvlUsd: 20_000, minBinStep: 80 });
    assert.equal(res.pool, undefined);
    assert.equal(res.rejectReason, "no_dlmm_sol_pool");
  });

  it("rejects when no pool meets minBinStep", () => {
    const res = selectBestDlmmSolPool(
      [{ ...basePool, address: "LowStep", tvlUsd: 100_000, binStep: 20, fee30mUsd: 200, feeTvl30mPct: 0.2 }],
      { minTvlUsd: 20_000, minBinStep: 80 },
    );
    assert.equal(res.pool, undefined);
    assert.equal(res.rejectReason, "bin_step");
  });

  it("rejects when eligible binStep pools are below minTvlUsd", () => {
    const res = selectBestDlmmSolPool(
      [
        { ...basePool, address: "LowStepBig", tvlUsd: 200_000, binStep: 20, fee30mUsd: 200, feeTvl30mPct: 0.1 },
        { ...basePool, address: "GoodStepThin", tvlUsd: 15_000, binStep: 100, fee30mUsd: 150, feeTvl30mPct: 1.0 },
      ],
      { minTvlUsd: 20_000, minBinStep: 80 },
    );
    assert.equal(res.pool, undefined);
    assert.equal(res.rejectReason, "tvl");
  });

  it("picks highest 30m Fee/TVL% over a stale higher-TVL pool", () => {
    const res = selectBestDlmmSolPool(
      [
        { ...basePool, address: "BigStale", tvlUsd: 250_000, binStep: 100, fee30mUsd: 25, feeTvl30mPct: 0.01 },
        { ...basePool, address: "ActivePool", tvlUsd: 40_000, binStep: 80, fee30mUsd: 120, feeTvl30mPct: 0.3 },
      ],
      { minTvlUsd: 20_000, minBinStep: 80 },
    );
    assert.equal(res.pool?.address, "ActivePool");
    assert.equal(res.rejectReason, undefined);
  });
});

describe("parseDiscovery30m", () => {
  it("ignores dlmm_pro/damm_v2 and preserves fee_active_tvl_ratio as percent without 100x scaling", () => {
    const payload = {
      data: [
        {
          pool_address: "PoolTarget",
          pool_type: "dlmm_pro",
          fee_active_tvl_ratio: 99,
          unique_traders: 999,
          token_x: { address: MINT, top_holders_pct: 5 },
          token_y: { address: WSOL_MINT },
        },
        {
          pool_address: "PoolDamm",
          pool_type: "damm_v2",
          fee_active_tvl_ratio: 50,
          unique_traders: 500,
          token_x: { address: MINT, top_holders_pct: 5 },
          token_y: { address: WSOL_MINT },
        },
        {
          pool_address: "PoolTarget",
          pool_type: "dlmm",
          fee_active_tvl_ratio: 0.0794,
          unique_traders: 27.2,
          swap_count: 88,
          token_x: {
            address: MINT,
            symbol: "TAPP",
            market_cap: 788_000,
            top_holders_pct: 23.1,
            dev_balance_pct: 0.5,
            organic_score: 78.4,
            organic_score_label: "medium",
          },
          token_y: { address: WSOL_MINT },
        },
      ],
    };

    const parsed = parseDiscovery30m(payload, MINT, "PoolTarget");
    assert.ok(parsed);
    assert.equal(parsed.feeActiveTvl30mPct, 0.0794);
    assert.equal(parsed.traders30m, 27);
    assert.equal(parsed.swaps30m, 88);
    assert.equal(parsed.topHoldersPct, 23.1);
    assert.equal(parsed.devBalancePct, 0.5);
    assert.equal(parsed.organicScore, 78.4);
    assert.equal(parsed.organicLabel, "medium");
    assert.equal(parsed.symbol, "TAPP");
    assert.equal(parsed.marketCap, 788_000);
  });

  it("returns undefined when no matching dlmm Token/SOL row exists", () => {
    const payload = {
      data: [
        {
          pool_address: "PoolUsdc",
          pool_type: "dlmm",
          token_x: { address: MINT },
          token_y: { address: USDC },
        },
      ],
    };
    assert.equal(parseDiscovery30m(payload, MINT, "PoolUsdc"), undefined);
  });
});

describe("computePullback24hPct", () => {
  const candles: Candle[] = [
    { time: 1, open: 80, high: 100, low: 75, close: 90, volume: 10 },
    { time: 2, open: 90, high: 95, low: 78, close: 80, volume: 12 },
  ];

  it("computes negative pullback percentage from 24h high", () => {
    assert.equal(computePullback24hPct(candles), -20);
  });

  it("returns 0 when latestClose sets a new high", () => {
    assert.equal(computePullback24hPct(candles, 120), 0);
  });

  it("returns undefined for empty candles", () => {
    assert.equal(computePullback24hPct([]), undefined);
  });
});