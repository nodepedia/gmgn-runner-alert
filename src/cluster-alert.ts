import { config } from "./config.js";
import { log } from "./logger.js";
import {
  deleteClusterOpenEpisode,
  getClusterAlertLastAt,
  getClusterBoardState,
  getState,
  listClusterOpenEpisodes,
  setClusterAlertLastAt,
  updateClusterOpenEpisode,
  upsertClusterOpenEpisode,
  type ClusterOpenEpisode,
} from "./db.js";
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
import {
  CLUSTER_CLOSE_MAX_ATTEMPTS,
  aggregateClusterEpisodePnl,
  buildClusterCloseMessage,
  collectMintActivity,
  evaluateClusterCloseState,
  fetchEpisodeClosedPnl,
  nextClusterCloseAttempt,
  type ClusterClosePayload,
  type ClusterClosePnlSummary,
} from "./cluster-close-core.js";
import {
  ClusterBoardDryRunThrottle,
  buildClusterBoard,
  buildClusterBoardMessage,
  evaluateClusterBoardDue,
  updateDueClusterBoardChats,
} from "./cluster-board-core.js";
import {
  sendClusterAlert,
  sendClusterCloseAlert,
  upsertClusterOpenBoardForChat,
} from "./telegram.js";

const CLUSTER_FETCH_CONCURRENCY = 3;

export const CLUSTER_C5_WALLETS = SMART_LP_WATCHLIST.filter((wallet) =>
  wallet.label.startsWith("C5:"),
);

const detector = new ClusterAlertDetector(CLUSTER_C5_WALLETS.map((wallet) => wallet.addr));
const walletPools = new Map<string, ClusterWalletPool[]>();
const dryRunBoardThrottle = new ClusterBoardDryRunThrottle();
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

  let openMessageId: number | undefined;
  if (config.dryRun) {
    console.log(buildClusterAlertMessage(payload));
    console.log("");
    log.info(`cluster alert logged (dry run) $${symbol}`, {
      mint: trigger.mint,
      wallets: trigger.wallets.length,
      pool: pool.address,
    });
  } else {
    openMessageId = await sendClusterAlert(payload);
  }
  if (config.clusterAlert.closeEnabled) {
    const activity = collectMintActivity(walletPools, trigger.mint);
    const poolAddresses = [
      ...new Set([...activity.poolAddresses, ...summary.poolAddresses, pool.address].filter(Boolean)),
    ].sort();
    const wallets = [...new Set([...activity.wallets, ...trigger.wallets].filter(Boolean))].sort();
    upsertClusterOpenEpisode({
      mint: trigger.mint,
      symbol: symbol || null,
      poolAddress: pool.address,
      poolBinStep: Number.isFinite(pool.binStep) ? pool.binStep : null,
      poolBaseFee: Number.isFinite(pool.baseFeePct) ? pool.baseFeePct : null,
      poolAddresses,
      wallets,
      startedAtMs: trigger.episodeStartedAt,
      openMessageId:
        typeof openMessageId === "number" && Number.isInteger(openMessageId) && openMessageId > 0
          ? openMessageId
          : null,
      zeroSinceMs: null,
      closeAttempts: 0,
    });
  }
  setClusterAlertLastAt(trigger.mint, Date.now());
}

async function deliverClusterClose(
  payload: ClusterClosePayload,
  replyToMessageId?: number,
): Promise<void> {
  if (config.dryRun) {
    console.log(buildClusterCloseMessage(payload));
    console.log("");
    log.info(`cluster close alert logged (dry run) $${payload.symbol ?? "?"}`, {
      mint: payload.mint,
      fallback: !payload.summary || payload.summary.totalPositions <= 0,
    });
    return;
  }
  await sendClusterCloseAlert(payload, replyToMessageId);
}

async function attemptClusterClose(episode: ClusterOpenEpisode): Promise<void> {
  const label = episode.symbol || "?";
  let summary: ClusterClosePnlSummary | null = null;
  let failureReason: string | null = null;
  try {
    const positions = await fetchEpisodeClosedPnl(episode);
    summary = aggregateClusterEpisodePnl(positions, episode);
    if (summary.totalPositions <= 0) failureReason = "no_closed_positions";
  } catch (error) {
    failureReason = error instanceof Error ? error.message : String(error);
  }

  if (summary && summary.totalPositions > 0) {
    const payload: ClusterClosePayload = {
      mint: episode.mint,
      symbol: episode.symbol ?? undefined,
      poolAddress: episode.poolAddress,
      binStep: episode.poolBinStep,
      baseFeePct: episode.poolBaseFee,
      summary,
    };
    try {
      await deliverClusterClose(payload, episode.openMessageId ?? undefined);
      deleteClusterOpenEpisode(episode.mint);
      log.info("cluster close alert sent", {
        mint: episode.mint,
        positions: summary.totalPositions,
        pnlSol: summary.totalPnlSol,
      });
    } catch (error) {
      log.error("cluster close delivery failed", {
        mint: episode.mint,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  const { attempts, exhausted } = nextClusterCloseAttempt(episode.closeAttempts);
  if (exhausted) {
    const fallbackPayload: ClusterClosePayload = {
      mint: episode.mint,
      symbol: episode.symbol ?? undefined,
      poolAddress: episode.poolAddress,
      binStep: episode.poolBinStep,
      baseFeePct: episode.poolBaseFee,
      summary: null,
    };
    try {
      await deliverClusterClose(fallbackPayload, episode.openMessageId ?? undefined);
      deleteClusterOpenEpisode(episode.mint);
      log.warn("cluster close fallback sent", {
        mint: episode.mint,
        attempts,
        reason: failureReason,
      });
    } catch (error) {
      log.error("cluster close fallback delivery failed", {
        mint: episode.mint,
        attempts,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  updateClusterOpenEpisode(episode.mint, { closeAttempts: attempts });
  log.info("cluster close pnl pending", {
    mint: episode.mint,
    symbol: label,
    attempts,
    maxAttempts: CLUSTER_CLOSE_MAX_ATTEMPTS,
    reason: failureReason,
  });
}

async function evaluateOpenClusterEpisodes(nowMs: number, allWalletsOk: boolean): Promise<void> {
  if (!config.clusterAlert.closeEnabled) return;
  const episodes = listClusterOpenEpisodes();
  for (const episode of episodes) {
    const activity = collectMintActivity(walletPools, episode.mint);
    const evaluation = evaluateClusterCloseState(episode, {
      activeWallets: activity.wallets,
      activePoolAddresses: activity.poolAddresses,
      allWalletsOk,
      nowMs,
      confirmMs: config.clusterAlert.closeConfirmMin * 60_000,
    });
    if (evaluation.changed) {
      updateClusterOpenEpisode(episode.mint, {
        wallets: evaluation.episode.wallets,
        poolAddresses: evaluation.episode.poolAddresses,
        zeroSinceMs: evaluation.episode.zeroSinceMs,
        closeAttempts: evaluation.episode.closeAttempts,
      });
    }
    if (evaluation.action === "close_due") {
      await attemptClusterClose(evaluation.episode);
    }
  }
}

async function maybeUpdateClusterBoard(nowMs: number, walletsOk: number): Promise<void> {
  if (!config.clusterAlert.enabled || !config.clusterAlert.boardEnabled || !detector.isSeeded) {
    return;
  }
  if (config.telegram.chatIds.length === 0) return;
  const allWalletsOk = walletsOk === CLUSTER_C5_WALLETS.length;
  const intervalMs = config.clusterAlert.boardIntervalMin * 60_000;

  if (config.dryRun) {
    // Throttle di memori: tidak menulis cluster_board_state dan tidak spam log.
    if (!dryRunBoardThrottle.shouldLog({ nowMs, intervalMs, allWalletsOk })) return;
    const summary = buildClusterBoard(listClusterOpenEpisodes(), walletPools, nowMs);
    const text = buildClusterBoardMessage(summary, nowMs);
    console.log(text);
    console.log("");
    log.info("cluster board logged (dry run)", {
      active: summary.activeCount,
      closing: summary.closingCount,
      pnlSol: summary.totalPnlSol,
    });
    return;
  }

  // Due check per chatId: chat yang sudah sukses tidak diedit ulang saat chat lain retry.
  const dueChatIds = config.telegram.chatIds.filter((chatId) =>
    evaluateClusterBoardDue({
      updatedAtMs: getClusterBoardState(chatId)?.updatedAtMs,
      nowMs,
      intervalMs,
      allWalletsOk,
    }).due,
  );
  if (dueChatIds.length === 0) return;
  if (!config.telegram.token) {
    log.warn("cluster board skipped: TELEGRAM_BOT_TOKEN is not configured");
    return;
  }

  const summary = buildClusterBoard(listClusterOpenEpisodes(), walletPools, nowMs);
  const text = buildClusterBoardMessage(summary, nowMs);
  const result = await updateDueClusterBoardChats(
    {
      chatIds: dueChatIds,
      nowMs,
      intervalMs,
      allWalletsOk,
      getUpdatedAtMs: (chatId) => getClusterBoardState(chatId)?.updatedAtMs,
      upsertForChat: (chatId, boardText) => upsertClusterOpenBoardForChat(chatId, boardText),
    },
    text,
  );
  for (const failure of result.errors) {
    log.warn("cluster board chat update failed", failure);
  }
  if (result.updatedChatIds.length > 0) {
    log.info("cluster board refreshed", {
      chats: result.updatedChatIds,
      failedChats: result.failedChatIds,
      active: summary.activeCount,
      closing: summary.closingCount,
      pnlSol: summary.totalPnlSol,
      roiPct: summary.totalRoiSolPct,
    });
  }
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

  if (config.clusterAlert.closeEnabled) {
    try {
      await evaluateOpenClusterEpisodes(nowMs, walletsOk === CLUSTER_C5_WALLETS.length);
    } catch (error) {
      log.error("cluster close evaluation failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    await maybeUpdateClusterBoard(nowMs, walletsOk);
  } catch (error) {
    log.warn(
      "cluster board update failed",
      error instanceof Error ? error.message : String(error),
    );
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
