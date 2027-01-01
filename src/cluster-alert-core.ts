import { formatBaseFee, formatFeeRatioPct, formatPct, formatSol, formatUsd, escapeHtml } from "./format.js";
import type { DlmmPoolRef } from "./meteora-filter.js";
import { extractTokenSolBaseMint } from "./smartlp.js";
import type { CrossSignal } from "./cross-signal.js";

export const CLUSTER_ALERT_TOP10_WARN_PCT = 35;
export const CLUSTER_ALERT_LOW_MC_USD = 750_000;

export interface ClusterWalletPool {
  mint: string;
  poolAddress?: string;
  symbol?: string;
  balancesSol: number;
  inRange: boolean;
  depositSol: number;
  pnlSol: number;
  unclaimedFeesSol: number;
}

export interface ClusterWalletSnapshot {
  wallet: string;
  ok: boolean;
  pools: readonly unknown[];
}

export interface ClusterAlertTrigger {
  mint: string;
  wallets: string[];
  episodeStartedAt: number;
  triggeredAt: number;
}

export interface ClusterDetectorOptions {
  minWallets: number;
  windowMs: number;
  cooldownMs: number;
  getLastAlertAt: (mint: string) => number | undefined;
}

interface ClusterEpisode {
  startedAt: number;
  wallets: Set<string>;
  alerted: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asFinite(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function tokenSymbol(value: unknown): string | undefined {
  if (typeof value === "string") return asNonEmptyString(value);
  if (isRecord(value)) return asNonEmptyString(value.symbol);
  return undefined;
}

/** Parses only open Token/SOL positions from Meteora portfolio/open rows. */
export function parseClusterOpenPools(pools: readonly unknown[]): ClusterWalletPool[] {
  const out: ClusterWalletPool[] = [];

  for (const raw of pools) {
    if (!isRecord(raw)) continue;
    const mint = extractTokenSolBaseMint(raw);
    if (!mint) continue;

    const countRaw = asFinite(raw.openPositionCount);
    if (countRaw === 0) continue;
    const totalPos = countRaw !== undefined && countRaw > 0 ? countRaw : 1;
    const oorCount = Array.isArray(raw.positionsOutOfRange)
      ? raw.positionsOutOfRange.length
      : raw.outOfRange === true
        ? totalPos
        : 0;
    const inRange = totalPos > oorCount || raw.outOfRange === false;

    const mx = asNonEmptyString(raw.tokenXMint);
    const symbol = mx === mint ? tokenSymbol(raw.tokenX) : tokenSymbol(raw.tokenY);

    out.push({
      mint,
      poolAddress: asNonEmptyString(raw.poolAddress),
      symbol,
      balancesSol: asFinite(raw.balancesSol) ?? 0,
      inRange,
      depositSol: asFinite(raw.totalDepositSol) ?? 0,
      pnlSol: asFinite(raw.pnlSol) ?? 0,
      unclaimedFeesSol: asFinite(raw.unclaimedFeesSol) ?? 0,
    });
  }

  return out;
}

export function extractTokenSolMints(pools: readonly unknown[]): Set<string> {
  const mints = new Set<string>();
  for (const raw of pools) {
    if (!isRecord(raw)) continue;
    const mint = extractTokenSolBaseMint(raw);
    if (mint) mints.add(mint);
  }
  return mints;
}

/**
 * Pure in-memory state machine for Cluster #5 new LP opens.
 * - Cold start seeds active mints silently once every tracked wallet succeeded.
 * - A new episode starts only on 0 -> >=1 active C5 wallets for a mint.
 * - Failed wallet fetches keep that wallet's previous state.
 */
export class ClusterAlertDetector {
  private readonly wallets: string[];
  private readonly walletMints = new Map<string, Set<string>>();
  private readonly active = new Map<string, Set<string>>();
  private readonly episodes = new Map<string, ClusterEpisode>();
  private readonly seededOk = new Set<string>();
  private seeded = false;

  constructor(wallets: readonly string[]) {
    this.wallets = [...new Set(wallets)];
  }

  get isSeeded(): boolean {
    return this.seeded;
  }

  update(
    snapshots: readonly ClusterWalletSnapshot[],
    nowMs: number,
    opts: ClusterDetectorOptions,
  ): ClusterAlertTrigger[] {
    const tracked = new Set(this.wallets);
    const applied = snapshots.filter((snap) => tracked.has(snap.wallet) && snap.ok);
    const triggers: ClusterAlertTrigger[] = [];
    if (applied.length === 0) return triggers;

    if (!this.seeded) {
      for (const snap of applied) {
        this.applyBaselineWallet(snap.wallet, extractTokenSolMints(snap.pools));
        this.seededOk.add(snap.wallet);
      }
      if (this.wallets.every((wallet) => this.seededOk.has(wallet))) this.seeded = true;
      return triggers;
    }

    const next = new Map<string, Set<string>>();
    for (const snap of applied) next.set(snap.wallet, extractTokenSolMints(snap.pools));

    // Additions first: if one wallet closes and another opens in the same poll,
    // the mint never observed zero active wallets and must not start a new episode.
    for (const snap of applied) {
      const mintSet = next.get(snap.wallet)!;
      const old = this.walletMints.get(snap.wallet) ?? new Set<string>();
      for (const mint of mintSet) {
        if (old.has(mint)) continue;
        this.addWallet(snap.wallet, mint, nowMs, opts, triggers);
      }
    }

    for (const snap of applied) {
      const mintSet = next.get(snap.wallet)!;
      const old = this.walletMints.get(snap.wallet) ?? new Set<string>();
      for (const mint of old) {
        if (mintSet.has(mint)) continue;
        this.removeWallet(snap.wallet, mint);
      }
    }

    for (const [wallet, mintSet] of next) this.walletMints.set(wallet, mintSet);
    return triggers;
  }

  private applyBaselineWallet(wallet: string, mintSet: Set<string>): void {
    const old = this.walletMints.get(wallet) ?? new Set<string>();
    for (const mint of old) {
      if (!mintSet.has(mint)) this.removeWallet(wallet, mint);
    }
    for (const mint of mintSet) {
      if (old.has(mint)) continue;
      let active = this.active.get(mint);
      if (!active) {
        active = new Set<string>();
        this.active.set(mint, active);
      }
      active.add(wallet);
    }
    this.walletMints.set(wallet, mintSet);
  }

  private addWallet(
    wallet: string,
    mint: string,
    nowMs: number,
    opts: ClusterDetectorOptions,
    triggers: ClusterAlertTrigger[],
  ): void {
    let active = this.active.get(mint);
    const priorCount = active ? active.size : 0;
    if (!active) {
      active = new Set<string>();
      this.active.set(mint, active);
    }
    active.add(wallet);

    if (priorCount === 0) {
      const episode: ClusterEpisode = {
        startedAt: nowMs,
        wallets: new Set([wallet]),
        alerted: false,
      };
      this.episodes.set(mint, episode);
      this.maybeTrigger(mint, episode, nowMs, opts, triggers);
      return;
    }

    const episode = this.episodes.get(mint);
    if (
      !episode ||
      episode.alerted ||
      nowMs < episode.startedAt ||
      nowMs > episode.startedAt + opts.windowMs
    ) {
      return;
    }
    episode.wallets.add(wallet);
    this.maybeTrigger(mint, episode, nowMs, opts, triggers);
  }

  private removeWallet(wallet: string, mint: string): void {
    const active = this.active.get(mint);
    if (!active) return;
    active.delete(wallet);
    if (active.size === 0) {
      this.active.delete(mint);
      this.episodes.delete(mint);
    }
  }

  private maybeTrigger(
    mint: string,
    episode: ClusterEpisode,
    nowMs: number,
    opts: ClusterDetectorOptions,
    triggers: ClusterAlertTrigger[],
  ): void {
    if (episode.alerted || episode.wallets.size < opts.minWallets) return;
    const last = opts.getLastAlertAt(mint);
    if (last !== undefined && Number.isFinite(last) && nowMs - last < opts.cooldownMs) {
      return;
    }
    episode.alerted = true;
    triggers.push({
      mint,
      wallets: [...episode.wallets],
      episodeStartedAt: episode.startedAt,
      triggeredAt: nowMs,
    });
  }
}

export function selectClusterPool(
  pools: readonly DlmmPoolRef[],
  heldPoolAddresses: readonly string[],
  inRangePoolAddresses: readonly string[] = [],
): DlmmPoolRef | undefined {
  const held = new Set(heldPoolAddresses);
  if (held.size === 0) return undefined;
  const inRange = new Set(inRangePoolAddresses);
  const candidates = pools.filter((pool) => held.has(pool.address));
  if (candidates.length === 0) return undefined;

  candidates.sort(
    (a, b) =>
      Number(inRange.has(b.address)) - Number(inRange.has(a.address)) ||
      b.feeTvl30mPct - a.feeTvl30mPct ||
      b.fee30mUsd - a.fee30mUsd ||
      b.tvlUsd - a.tvlUsd,
  );
  return candidates[0];
}

export type ClusterGateRejectReason =
  | "no_dlmm_sol_pool"
  | "top10_unavailable"
  | "top10_above_limit";

export interface ClusterGateResult {
  ok: boolean;
  reason?: ClusterGateRejectReason;
}

/**
 * Option A fail-closed gate: Token/SOL non-blacklisted DLMM pool plus Top10
 * holder cap. Market cap is display-only (no minimum gate).
 */
export function evaluateClusterGate(input: {
  pool?: DlmmPoolRef;
  topHoldersPct?: number;
  maxTop10Pct: number;
  marketCap?: number;
}): ClusterGateResult {
  if (!input.pool) return { ok: false, reason: "no_dlmm_sol_pool" };
  if (input.topHoldersPct === undefined || !Number.isFinite(input.topHoldersPct)) {
    return { ok: false, reason: "top10_unavailable" };
  }
  if (input.topHoldersPct > input.maxTop10Pct) {
    return { ok: false, reason: "top10_above_limit" };
  }
  return { ok: true };
}

export interface ClusterAlertPayload {
  mint: string;
  symbol?: string;
  walletCount: number;
  totalWallets: number;
  durationMin: number;
  pool: DlmmPoolRef;
  effectiveFeeTvl30mPct?: number;
  marketCap?: number;
  balancesSol: number;
  inRangeWallets: number;
  activeWallets: number;
  topHoldersPct?: number;
  /** Gabungan cross-signal: "runner" = token tercatat Runner dalam 4 jam. */
  crossSignal?: CrossSignal;
}

export interface ClusterInlineButton {
  text: string;
  url?: string;
  copy_text?: { text: string };
}

function formatClusterMarketCap(value: number | undefined): { text: string; low: boolean } {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return { text: "n/a", low: true };
  }
  if (value >= 1_000_000) {
    return { text: `$${(value / 1_000_000).toFixed(2)}M`, low: false };
  }
  if (value >= 1_000) {
    return { text: `$${Math.round(value / 1_000)}K`, low: value < CLUSTER_ALERT_LOW_MC_USD };
  }
  return { text: `$${Math.round(value)}`, low: value < CLUSTER_ALERT_LOW_MC_USD };
}

export function buildClusterAlertMessage(payload: ClusterAlertPayload): string {
  const symbol = escapeHtml(payload.symbol || "?");
  const feeRatio = payload.effectiveFeeTvl30mPct ?? payload.pool.feeTvl30mPct;
  const mcap = formatClusterMarketCap(payload.marketCap);
  const lines = [
    `🟣 <b>CLUSTER #5</b> · <b>$${symbol}</b> · ${payload.walletCount}/${payload.totalWallets}w (${payload.durationMin}m)${payload.crossSignal === "runner" ? " · ⚡<b>+RUNNER</b>" : ""}`,
    `Bal <b>${formatSol(payload.balancesSol)}</b> · In <b>${payload.inRangeWallets}/${payload.activeWallets}</b> · MC <b>${mcap.text}</b>`,
    `Pool <b>${payload.pool.binStep}/${formatBaseFee(payload.pool.baseFeePct)}%</b> · TVL <b>${formatUsd(payload.pool.tvlUsd)}</b> · F30m <b>${formatFeeRatioPct(feeRatio)}</b>`,
  ];

  const warnings: string[] = [];
  if (mcap.low) warnings.push("⚠️ Low MC");
  if (
    payload.topHoldersPct !== undefined &&
    Number.isFinite(payload.topHoldersPct) &&
    payload.topHoldersPct > CLUSTER_ALERT_TOP10_WARN_PCT
  ) {
    warnings.push(`⚠️ Top10 ${formatPct(payload.topHoldersPct, 1)}`);
  }
  if (warnings.length > 0) lines.push(warnings.join(" · "));

  return lines.join("\n");
}

export function buildClusterAlertKeyboard(
  mint: string,
  poolAddress: string,
  entrybotUsername?: string,
): { inline_keyboard: ClusterInlineButton[][] } {
  const rows: ClusterInlineButton[][] = [
    [
      { text: "📋 Copy CA", copy_text: { text: mint } },
      { text: "GMGN", url: `https://gmgn.ai/sol/token/${mint}` },
      { text: "Meteora", url: `https://app.meteora.ag/dlmm/${poolAddress}` },
    ],
  ];
  const username = entrybotUsername?.trim().replace(/^@/, "");
  if (username) {
    rows.push([
      {
        text: "🎯 Entry spot:double",
        url: `https://t.me/${username}?start=sd_${mint}`,
      },
    ]);
  }
  return { inline_keyboard: rows };
}
