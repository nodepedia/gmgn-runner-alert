import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLUSTER_ALERT_LOW_MC_USD,
  ClusterAlertDetector,
  buildClusterAlertKeyboard,
  buildClusterAlertMessage,
  evaluateClusterGate,
  parseClusterOpenPools,
  selectClusterPool,
  type ClusterAlertPayload,
  type ClusterWalletSnapshot,
} from "./cluster-alert-core.js";
import { parseDlmmSolPools, WSOL_MINT, type DlmmPoolRef } from "./meteora-filter.js";

const WALLETS = ["W1", "W2", "W3", "W4", "W5", "W6"] as const;
const MINT_A = "MintAlpha1111111111111111111111111111111111";
const MINT_B = "MintBravo1111111111111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MIN = 60_000;
const HOUR = 60 * MIN;

function tokenSolPool(
  mint: string,
  opts: {
    poolAddress?: string;
    symbol?: string;
    balancesSol?: string;
    inRange?: boolean;
    openPositionCount?: number;
  } = {},
) {
  const inRange = opts.inRange ?? true;
  return {
    poolAddress: opts.poolAddress ?? "PoolDefault",
    tokenXMint: mint,
    tokenYMint: WSOL_MINT,
    tokenX: opts.symbol ?? "TAPP",
    tokenY: "SOL",
    balancesSol: opts.balancesSol ?? "2.1",
    openPositionCount: opts.openPositionCount ?? 1,
    positionsOutOfRange: inRange ? [] : ["pos1"],
    outOfRange: !inRange,
  };
}

function snapshots(
  mintsByWallet: Partial<Record<(typeof WALLETS)[number], string[]>>,
  failed: readonly string[] = [],
): ClusterWalletSnapshot[] {
  return WALLETS.map((wallet) => {
    if (failed.includes(wallet)) return { wallet, ok: false, pools: [] };
    const mints = mintsByWallet[wallet] ?? [];
    return { wallet, ok: true, pools: mints.map((mint) => tokenSolPool(mint)) };
  });
}

function setup(cooldowns = new Map<string, number>(), cooldownMs = 240 * MIN) {
  const detector = new ClusterAlertDetector(WALLETS);
  const update = (
    mintsByWallet: Partial<Record<(typeof WALLETS)[number], string[]>>,
    nowMs: number,
    failed: readonly string[] = [],
  ) =>
    detector.update(snapshots(mintsByWallet, failed), nowMs, {
      minWallets: 2,
      windowMs: HOUR,
      cooldownMs,
      getLastAlertAt: (mint) => cooldowns.get(mint),
    });
  return { detector, cooldowns, update };
}

describe("ClusterAlertDetector state machine", () => {
  it("cold-start seeds silently, including 2 wallets already holding the same mint", () => {
    const { detector, update } = setup();
    const t0 = 1_000_000_000;
    assert.deepEqual(update({ W1: [MINT_A], W2: [MINT_A] }, t0), []);
    assert.equal(detector.isSeeded, true);
    assert.deepEqual(update({ W1: [MINT_A], W2: [MINT_A] }, t0 + 90_000), []);
  });

  it("cold-start waits until every tracked wallet succeeds, then stays silent", () => {
    const { detector, update } = setup();
    const t0 = 1_000_000_000;
    assert.deepEqual(update({ W1: [MINT_A], W2: [MINT_A] }, t0, ["W6"]), []);
    assert.equal(detector.isSeeded, false);
    assert.deepEqual(update({ W1: [MINT_A], W2: [MINT_A] }, t0 + 90_000), []);
    assert.equal(detector.isSeeded, true);
    assert.deepEqual(update({ W1: [MINT_A], W2: [MINT_A] }, t0 + 180_000), []);
  });

  it("1 wallet opening a new mint does not alert", () => {
    const { detector, update } = setup();
    const t0 = 1_000_000_000;
    update({}, t0);
    assert.equal(detector.isSeeded, true);
    assert.deepEqual(update({ W1: [MINT_A] }, t0 + HOUR), []);
    assert.deepEqual(update({ W1: [MINT_A] }, t0 + HOUR + 90_000), []);
  });

  it("2 wallet C5 opens within 60 minutes trigger once (inclusive boundary)", () => {
    const { detector, update } = setup();
    const t0 = 1_000_000_000;
    update({}, t0);
    const startedAt = t0 + 10 * MIN;
    assert.deepEqual(update({ W1: [MINT_A] }, startedAt), []);

    const triggeredAt = startedAt + HOUR;
    const triggers = update({ W1: [MINT_A], W2: [MINT_A] }, triggeredAt);
    assert.equal(detector.isSeeded, true);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0]?.mint, MINT_A);
    assert.deepEqual(triggers[0]?.wallets, ["W1", "W2"]);
    assert.equal(triggers[0]?.episodeStartedAt, startedAt);
    assert.equal(triggers[0]?.triggeredAt, triggeredAt);

    // Same active state on the next poll must not alert again.
    assert.deepEqual(update({ W1: [MINT_A], W2: [MINT_A] }, triggeredAt + 90_000), []);
  });

  it("2 wallets opening the same mint in the same poll trigger with 0m elapsed", () => {
    const { update } = setup();
    const t0 = 1_000_000_000;
    update({}, t0);
    const now = t0 + HOUR;
    const triggers = update({ W1: [MINT_A], W2: [MINT_A] }, now);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0]?.episodeStartedAt, now);
    assert.equal(triggers[0]?.triggeredAt, now);
    assert.deepEqual(triggers[0]?.wallets, ["W1", "W2"]);
  });

  it("2 wallet C5 opens after 60 minutes do not alert", () => {
    const { update } = setup();
    const t0 = 1_000_000_000;
    update({}, t0);
    const startedAt = t0 + 10 * MIN;
    assert.deepEqual(update({ W1: [MINT_A] }, startedAt), []);
    assert.deepEqual(update({ W1: [MINT_A], W2: [MINT_A] }, startedAt + HOUR + 1), []);
    // A later wallet also stays outside the expired episode window.
    assert.deepEqual(update({ W1: [MINT_A], W2: [MINT_A], W3: [MINT_A] }, startedAt + HOUR + MIN), []);
  });

  it("cooldown suppresses a new episode until CLUSTER_ALERT_COOLDOWN_MIN passes", () => {
    const { cooldowns, update } = setup();
    const t0 = 1_000_000_000;
    update({}, t0);

    const firstOpen = t0 + 10 * MIN;
    update({ W1: [MINT_A] }, firstOpen);
    const firstAlert = firstOpen + 5 * MIN;
    assert.equal(update({ W1: [MINT_A], W2: [MINT_A] }, firstAlert).length, 1);
    cooldowns.set(MINT_A, firstAlert);

    // All wallets close, then reopen while cooldown is still active.
    const closedAt = firstAlert + MIN;
    assert.deepEqual(update({}, closedAt), []);
    const reopenAt = firstAlert + 240 * MIN - 10 * MIN;
    assert.deepEqual(update({ W1: [MINT_A] }, reopenAt), []);
    assert.deepEqual(update({ W1: [MINT_A], W2: [MINT_A] }, reopenAt + 5 * MIN), []);
  });

  it("re-opens after all close + cooldown elapsed trigger a fresh episode", () => {
    const { cooldowns, update } = setup();
    const t0 = 1_000_000_000;
    update({}, t0);

    const firstOpen = t0 + 10 * MIN;
    update({ W1: [MINT_A] }, firstOpen);
    const firstAlert = firstOpen + HOUR;
    assert.equal(update({ W1: [MINT_A], W2: [MINT_A] }, firstAlert).length, 1);
    cooldowns.set(MINT_A, firstAlert);

    assert.deepEqual(update({}, firstAlert + MIN), []);

    const reopenAt = firstAlert + 240 * MIN;
    assert.deepEqual(update({ W1: [MINT_A] }, reopenAt), []);
    const triggers = update({ W1: [MINT_A], W2: [MINT_A] }, reopenAt + 10 * MIN);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0]?.episodeStartedAt, reopenAt);
    assert.equal(triggers[0]?.triggeredAt, reopenAt + 10 * MIN);
  });

  it("partial portfolio/open failure keeps the last wallet state (no false 0 -> 2 episode)", () => {
    const { update } = setup();
    const t0 = 1_000_000_000;
    update({}, t0);

    const startedAt = t0 + 10 * MIN;
    update({ W1: [MINT_A] }, startedAt);
    const firstAlert = startedAt + 5 * MIN;
    assert.equal(update({ W1: [MINT_A], W2: [MINT_A] }, firstAlert).length, 1);

    // W1 closes while W2 fetch fails: W2 must stay active, so active never hits 0.
    assert.deepEqual(update({ W1: [] }, firstAlert + MIN, ["W2"]), []);

    // W2 recovers still holding MINT_A and W3 joins: same episode, no fresh trigger.
    assert.deepEqual(
      update({ W2: [MINT_A], W3: [MINT_A] }, firstAlert + 2 * MIN),
      [],
    );

    // Once W2 really closes, all are empty and a later new episode can trigger again.
    assert.deepEqual(update({}, firstAlert + 3 * MIN), []);
    const reopenAt = firstAlert + 10 * MIN;
    update({ W1: [MINT_A] }, reopenAt);
    const triggers = update({ W1: [MINT_A], W2: [MINT_A] }, reopenAt + 2 * MIN);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0]?.episodeStartedAt, reopenAt);
  });

  it("ignores non-SOL pairs (Token/USDC or SOL/USDC) completely", () => {
    const { detector, update } = setup();
    const t0 = 1_000_000_000;
    update({}, t0);

    const usdcPool = {
      poolAddress: "PoolUsdc",
      tokenXMint: MINT_A,
      tokenYMint: USDC,
      tokenX: "TAPP",
      tokenY: "USDC",
      balancesSol: "2.0",
      openPositionCount: 1,
      positionsOutOfRange: [],
      outOfRange: false,
    };
    const wsolUsdcPool = { ...usdcPool, poolAddress: "PoolSolUsdc", tokenXMint: WSOL_MINT, tokenYMint: USDC };
    const snap: ClusterWalletSnapshot[] = WALLETS.map((wallet) => ({
      wallet,
      ok: true,
      pools: wallet === "W1" || wallet === "W2" ? [usdcPool, wsolUsdcPool] : [],
    }));
    assert.deepEqual(
      detector.update(snap, t0 + HOUR, {
        minWallets: 2,
        windowMs: HOUR,
        cooldownMs: 240 * MIN,
        getLastAlertAt: () => undefined,
      }),
      [],
    );
    assert.deepEqual(parseClusterOpenPools([usdcPool, wsolUsdcPool]), []);

    // A real Token/SOL open later still triggers normally.
    const triggers = update({ W1: [MINT_A], W2: [MINT_A] }, t0 + HOUR + MIN);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0]?.mint, MINT_A);
  });
});

describe("parseClusterOpenPools", () => {
  it("keeps Token/SOL rows only, reads symbol/balances/in-range, and skips zero positions", () => {
    const parsed = parseClusterOpenPools([
      tokenSolPool(MINT_A, { poolAddress: "PoolA", symbol: "TAPP", balancesSol: "1.25", inRange: true }),
      tokenSolPool(MINT_B, { poolAddress: "PoolB", symbol: "BRAVO", balancesSol: "0.8", inRange: false }),
      tokenSolPool(MINT_A, { openPositionCount: 0 }),
      { tokenXMint: MINT_A, tokenYMint: USDC, balancesSol: "9" },
    ]);
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
      mint: MINT_A,
      poolAddress: "PoolA",
      symbol: "TAPP",
      balancesSol: 1.25,
      inRange: true,
      depositSol: 0,
      pnlSol: 0,
      unclaimedFeesSol: 0,
    });
    assert.equal(parsed[1]?.mint, MINT_B);
    assert.equal(parsed[1]?.inRange, false);
    assert.equal(parsed[1]?.depositSol, 0);
    assert.equal(parsed[1]?.pnlSol, 0);
    assert.equal(parsed[1]?.unclaimedFeesSol, 0);
  });
});

describe("Opsi A fail-closed gate", () => {
  const POOL: DlmmPoolRef = {
    address: "PoolHeld",
    pair: "TAPP-SOL",
    tvlUsd: 84_300,
    binStep: 100,
    baseFeePct: 1,
    fee30mUsd: 438,
    vol30mUsd: 50_000,
    feeTvl30mPct: 0.52,
    side: "x",
  };

  it("passes Top10 <= 45% and still passes low market cap (no MIN_MARKET_CAP gate)", () => {
    assert.deepEqual(
      evaluateClusterGate({
        pool: POOL,
        topHoldersPct: 45,
        maxTop10Pct: 45,
        marketCap: 100_000,
      }),
      { ok: true },
    );
    assert.deepEqual(
      evaluateClusterGate({
        pool: POOL,
        topHoldersPct: 20,
        maxTop10Pct: 45,
        marketCap: CLUSTER_ALERT_LOW_MC_USD - 1,
      }),
      { ok: true },
    );
    assert.deepEqual(
      evaluateClusterGate({ pool: POOL, topHoldersPct: 20, maxTop10Pct: 45 }),
      { ok: true },
    );
  });

  it("rejects Top10 above the cap", () => {
    assert.deepEqual(
      evaluateClusterGate({ pool: POOL, topHoldersPct: 45.1, maxTop10Pct: 45, marketCap: 900_000 }),
      { ok: false, reason: "top10_above_limit" },
    );
  });

  it("fails closed when Top10 is missing/invalid or no eligible DLMM Token/SOL pool exists", () => {
    assert.deepEqual(
      evaluateClusterGate({ pool: POOL, topHoldersPct: undefined, maxTop10Pct: 45 }),
      { ok: false, reason: "top10_unavailable" },
    );
    assert.deepEqual(
      evaluateClusterGate({ pool: POOL, topHoldersPct: Number.NaN, maxTop10Pct: 45 }),
      { ok: false, reason: "top10_unavailable" },
    );
    assert.deepEqual(
      evaluateClusterGate({ topHoldersPct: 20, maxTop10Pct: 45 }),
      { ok: false, reason: "no_dlmm_sol_pool" },
    );
  });

  it("selects the best C5-held non-blacklisted Token/SOL pool, preferring in-range", () => {
    const parsed = parseDlmmSolPools(
      [
        {
          address: "PoolHeldOut",
          name: "TAPP-SOL",
          tvl: 120_000,
          is_blacklisted: false,
          token_x: { address: MINT_A },
          token_y: { address: WSOL_MINT },
          pool_config: { bin_step: 100, base_fee_pct: 1 },
          fees: { "30m": 900 },
        },
        {
          address: "PoolHeldIn",
          name: "TAPP-SOL",
          tvl: 84_300,
          is_blacklisted: false,
          token_x: { address: MINT_A },
          token_y: { address: WSOL_MINT },
          pool_config: { bin_step: 100, base_fee_pct: 1 },
          fees: { "30m": 438 },
        },
        {
          address: "PoolBlacklisted",
          name: "TAPP-SOL",
          tvl: 500_000,
          is_blacklisted: true,
          token_x: { address: MINT_A },
          token_y: { address: WSOL_MINT },
          pool_config: { bin_step: 100, base_fee_pct: 1 },
          fees: { "30m": 5_000 },
        },
        {
          address: "PoolUsdc",
          name: "TAPP-USDC",
          tvl: 500_000,
          is_blacklisted: false,
          token_x: { address: MINT_A },
          token_y: { address: USDC },
          pool_config: { bin_step: 100, base_fee_pct: 1 },
          fees: { "30m": 5_000 },
        },
      ],
      MINT_A,
    );
    assert.equal(parsed.length, 2);
    const picked = selectClusterPool(parsed, ["PoolHeldOut", "PoolHeldIn"], ["PoolHeldIn"]);
    assert.equal(picked?.address, "PoolHeldIn");
    assert.equal(selectClusterPool(parsed, ["PoolBlacklisted", "PoolUsdc"]), undefined);
    assert.equal(selectClusterPool(parsed, []), undefined);
  });
});

describe("Cluster #5 Telegram formatter", () => {
  const POOL: DlmmPoolRef = {
    address: "PoolHeld",
    pair: "TAPP-SOL",
    tvlUsd: 84_300,
    binStep: 100,
    baseFeePct: 1,
    fee30mUsd: 438,
    vol30mUsd: 50_000,
    feeTvl30mPct: 0.52,
    side: "x",
  };

  const base: ClusterAlertPayload = {
    mint: MINT_A,
    symbol: "TAPP",
    walletCount: 2,
    totalWallets: 6,
    durationMin: 11,
    pool: POOL,
    effectiveFeeTvl30mPct: 0.52,
    marketCap: 788_000,
    balancesSol: 2.1,
    inRangeWallets: 2,
    activeWallets: 2,
    topHoldersPct: 22,
  };

  it("renders the compact layout and hides safe Top10/MC metrics", () => {
    const text = buildClusterAlertMessage(base);
    assert.equal(
      text,
      [
        "🟣 <b>CLUSTER #5</b> · <b>$TAPP</b> · 2/6w (11m)",
        "Bal <b>2.1 SOL</b> · In <b>2/2</b> · MC <b>$788K</b>",
        "Pool <b>100/1%</b> · TVL <b>$84.3K</b> · F30m <b>0.52%</b>",
      ].join("\n"),
    );
    assert.doesNotMatch(text, /Low MC|Top10/);
  });

  it("adds the +RUNNER badge only for crossSignal === 'runner'", () => {
    const withRunner = buildClusterAlertMessage({ ...base, crossSignal: "runner" });
    assert.match(withRunner, /^🟣 <b>CLUSTER #5<\/b> · <b>\$TAPP<\/b> · 2\/6w \(11m\) · ⚡<b>\+RUNNER<\/b>\n/);
    const withoutRunner = buildClusterAlertMessage({ ...base, crossSignal: "c5" });
    assert.doesNotMatch(withoutRunner, /\+RUNNER/);
    assert.equal(withoutRunner.split("\n")[0], "🟣 <b>CLUSTER #5</b> · <b>$TAPP</b> · 2/6w (11m)");
  });

  it("shows Top10 warning only above 35%", () => {
    assert.doesNotMatch(
      buildClusterAlertMessage({ ...base, topHoldersPct: 35 }),
      /Top10/,
    );
    const warning = buildClusterAlertMessage({ ...base, topHoldersPct: 35.1 });
    assert.match(warning, /⚠️ Top10 35\.1%/);
    assert.doesNotMatch(warning, /Low MC/);
  });

  it("shows Low MC warning below $750K or when MC is n/a, without blocking the alert", () => {
    const low = buildClusterAlertMessage({ ...base, marketCap: 500_000 });
    assert.match(low, /MC <b>\$500K<\/b>/);
    assert.match(low, /⚠️ Low MC/);
    assert.doesNotMatch(low, /Top10/);

    const na = buildClusterAlertMessage({ ...base, marketCap: undefined });
    assert.match(na, /MC <b>n\/a<\/b>/);
    assert.match(na, /⚠️ Low MC/);

    assert.doesNotMatch(
      buildClusterAlertMessage({ ...base, marketCap: 750_000 }),
      /Low MC/,
    );
  });

  it("renders both warnings on one compact line when both thresholds are crossed", () => {
    const text = buildClusterAlertMessage({
      ...base,
      marketCap: 500_000,
      topHoldersPct: 42.34,
      symbol: "<TAPP>",
    });
    assert.match(text, /\$&lt;TAPP&gt;/);
    assert.match(text, /\n⚠️ Low MC · ⚠️ Top10 42\.3%$/);
  });

  it("builds read-only Copy CA, GMGN, and Meteora buttons only", () => {
    const keyboard = buildClusterAlertKeyboard(MINT_A, POOL.address);
    assert.deepEqual(keyboard, {
      inline_keyboard: [
        [
          { text: "📋 Copy CA", copy_text: { text: MINT_A } },
          { text: "GMGN", url: `https://gmgn.ai/sol/token/${MINT_A}` },
          { text: "Meteora", url: `https://app.meteora.ag/dlmm/${POOL.address}` },
        ],
      ],
    });
    for (const button of keyboard.inline_keyboard[0] ?? []) {
      assert.equal("callback_data" in button, false);
      assert.equal("text" in button, true);
    }
  });

  it("adds a full-width Entry spot:double deep-link row when entrybotUsername is set", () => {
    for (const username of ["meteoraentrybot", "@meteoraentrybot", " @meteoraentrybot "]) {
      const keyboard = buildClusterAlertKeyboard(MINT_A, POOL.address, username);
      assert.equal(keyboard.inline_keyboard.length, 2);
      assert.deepEqual(keyboard.inline_keyboard[1], [
        {
          text: "🎯 Entry spot:double",
          url: `https://t.me/meteoraentrybot?start=sd_${MINT_A}`,
        },
      ]);
    }
    assert.equal(buildClusterAlertKeyboard(MINT_A, POOL.address, "").inline_keyboard.length, 1);
    assert.equal(buildClusterAlertKeyboard(MINT_A, POOL.address).inline_keyboard.length, 1);
  });
});
