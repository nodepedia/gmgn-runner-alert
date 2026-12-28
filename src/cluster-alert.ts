import { config } from "./config.js";
import { log } from "./logger.js";
import { getClusterAlertLastAt, getState, setClusterAlertLastAt } from "./db.js";
import { recentRunnerCrossSignal } from "./cross-signal.js";
import { getMeteoraDiscovery30m, getMeteoraSolPools } from "./meteora.js";
import {
  SMART_LP_WATCHLIST,
  fetchSmartLpWalletOpen,
} from "./smartlp.js";
import {
  ClusterAlertDetector,
  buildClusterAlertMessage,
  evaluateClusterGate,
  parseClusterOpenPools,
  selectClusterPool,
  type ClusterAlertPayload,
  type ClusterAlertTrigger,
  type ClusterWalletPool,
  type ClusterWalletSnapshot,
} from "./cluster-alert-core.js";
import { sendClusterAlert } from "./telegram.js";

const CLUSTER_FETCH_CONCURRENCY = 3;

export const CLUSTER_C5_WALLETS = SMART_LP_WATCHLIST.filter((wallet) =>
  wallet.label.startsWith("C5:"),
);

const detector = new ClusterAlertDetector(CLUSTER_C5_WALLETS.map((wallet) => wallet.addr));
const walletPools = new Map<string, ClusterWalletPool[]>();
let lastPollAt = 0;
let inflight: Promise<void> | null = null;

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(items[index]!);
    }
  }

  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return out;
}

function summarizeMint(mint: string): {
  poolAddresses: string[];
  inRangePoolAddresses: string[];
  balancesSol: number;
  activeWallets: number;
  inRangeWallets: number;
  symbol?: string;
} {
  const poolAddresses = new Set<string>();
  const inRangePoolAddresses = new Set<string>();
  let balancesSol = 0;
  let activeWallets = 0;
  let inRangeWallets = 0;
  let symbol: string | undefined;

  for (const pools of walletPools.values()) {
    const entries = pools.filter((pool) => pool.mint === mint);
    if (entries.length === 0) continue;
    activeWallets += 1;
    let walletInRange = false;
    for (const entry of entries) {
      balancesSol += entry.balancesSol;
      if (entry.poolAddress) {
        poolAddresses.add(entry.poolAddress);
        if (entry.inRange) inRangePoolAddresses.add(entry.poolAddress);
      }
      if (entry.inRange) walletInRange = true;
      if (!symbol && entry.symbol) symbol = entry.symbol;
    }
    if (walletInRange) inRangeWallets += 1;
  }

  return {
    poolAddresses: [...poolAddresses],
    inRangePoolAddresses: [...inRangePoolAddresses],
    balancesSol,
    activeWallets,
    inRangeWallets,
    symbol,
  };
}

async function publishTrigger(trigger: ClusterAlertTrigger): Promise<void> {
  const summary = summarizeMint(trigger.mint);
  const label = summary.symbol || "?";
  const meteora = await getMeteoraSolPools(trigger.mint);
  if (!meteora.available) {
    log.warn(`cluster alert rejected $${label}`, {
      mint: trigger.mint,
      reason: "meteora_unavailable",
    });
    return;
  }

  const pool = selectClusterPool(
    meteora.pools,
    summary.poolAddresses,
    summary.inRangePoolAddresses,
  );
  if (!pool) {
    log.warn(`cluster alert rejected $${label}`, {
      mint: trigger.mint,
      reason: "no_dlmm_sol_pool",
      c5Pools: summary.poolAddresses.length,
    });
    return;
  }

  const discovery = await getMeteoraDiscovery30m(trigger.mint, pool.address);
  const gate = evaluateClusterGate({
    pool,
    topHoldersPct: discovery?.topHoldersPct,
    maxTop10Pct: config.clusterAlert.maxTop10Pct,
    marketCap: discovery?.marketCap,
  });
  if (!gate.ok) {
    log.warn(`cluster alert rejected $${label}`, {
      mint: trigger.mint,
      reason: gate.reason,
      topHoldersPct: discovery?.topHoldersPct,
      maxTop10Pct: config.clusterAlert.maxTop10Pct,
    });
    return;
  }

  const symbol = discovery?.symbol || summary.symbol || "?";
  const crossSignal = recentRunnerCrossSignal(getState(trigger.mint), Date.now());
  const payload: ClusterAlertPayload = {
    mint: trigger.mint,
    symbol,
    walletCount: trigger.wallets.length,
    totalWallets: CLUSTER_C5_WALLETS.length,
    durationMin: Math.max(
      0,
      Math.floor((trigger.triggeredAt - trigger.episodeStartedAt) / 60_000),
    ),
    pool,
    effectiveFeeTvl30mPct: discovery?.feeActiveTvl30mPct ?? pool.feeTvl30mPct,
    marketCap: discovery?.marketCap,
    balancesSol: summary.balancesSol,
    inRangeWallets: summary.inRangeWallets,
    activeWallets: summary.activeWallets,
    topHoldersPct: discovery?.topHoldersPct,
    crossSignal,
  };

  if (config.dryRun) {
    console.log(buildClusterAlertMessage(payload));
    console.log("");
    log.info(`cluster alert logged (dry run) $${symbol}`, {
      mint: trigger.mint,
      wallets: trigger.wallets.length,
      pool: pool.address,
    });
  } else {
    await sendClusterAlert(payload);
  }
  setClusterAlertLastAt(trigger.mint, Date.now());
}

async function pollClusterAlert(nowMs: number): Promise<void> {
  const fetched = await mapLimit(CLUSTER_C5_WALLETS, CLUSTER_FETCH_CONCURRENCY, (wallet) =>
    fetchSmartLpWalletOpen(wallet),
  );

  const snapshots: ClusterWalletSnapshot[] = [];
  let walletsOk = 0;
  for (const item of fetched) {
    const addr = item.result.wallet.addr;
    if (item.complete) {
      walletsOk += 1;
      walletPools.set(addr, parseClusterOpenPools(item.result.pools));
    }
    snapshots.push({ wallet: addr, ok: item.complete, pools: item.result.pools });
  }

  const wasSeeded = detector.isSeeded;
  const triggers = detector.update(snapshots, nowMs, {
    minWallets: config.clusterAlert.minWallets,
    windowMs: config.clusterAlert.windowMin * 60_000,
    cooldownMs: config.clusterAlert.cooldownMin * 60_000,
    getLastAlertAt: getClusterAlertLastAt,
  });

  if (!wasSeeded && detector.isSeeded) {
    log.info("cluster alert cold-start seeded", {
      walletsOk,
      walletsTotal: CLUSTER_C5_WALLETS.length,
    });
  }
  if (triggers.length > 0 || !detector.isSeeded || walletsOk < CLUSTER_C5_WALLETS.length) {
    log.info("cluster alert poll", {
      walletsOk,
      walletsTotal: CLUSTER_C5_WALLETS.length,
      seeded: detector.isSeeded,
      triggers: triggers.length,
      ms: Date.now() - nowMs,
    });
  }

  for (const trigger of triggers) {
    try {
      await publishTrigger(trigger);
    } catch (error) {
      log.error("cluster alert delivery failed", {
        mint: trigger.mint,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** Light poll for the 6 C5 wallets, independent of the 18-wallet Smart LP cache. */
export async function maybeRunClusterAlert(opts: { force?: boolean } = {}): Promise<void> {
  if (!config.clusterAlert.enabled) return;
  if (inflight) return inflight;

  const startedAt = Date.now();
  if (!opts.force && lastPollAt > 0 && startedAt - lastPollAt < config.clusterAlert.refreshMs) {
    return;
  }
  lastPollAt = startedAt;

  inflight = (async () => {
    try {
      await pollClusterAlert(startedAt);
    } catch (error) {
      log.warn(
        "cluster alert poll failed",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}
