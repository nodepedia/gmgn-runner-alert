import { escapeHtml, formatBaseFee } from "./format.js";
import type { ClusterOpenEpisode } from "./db.js";

export const CLUSTER_CLOSE_MAX_ATTEMPTS = 5;
export const CLUSTER_CLOSE_PNL_API = "https://dlmm.datapi.meteora.ag/positions";
const CLUSTER_CLOSE_MAX_PAGES = 3;
const CREATED_GRACE_SEC = 600;
const CLOSED_GRACE_SEC = 120;

export interface NormalizedClosedPosition {
  positionAddress: string;
  wallet: string;
  poolAddress: string;
  createdAt: number;
  closedAt: number;
  pnlSol: number;
  depositSol: number;
  feeSol: number;
}

export interface ClusterClosePnlSummary {
  totalPnlSol: number;
  totalDepositSol: number;
  totalFeeSol: number;
  roiSolPct: number;
  walletCounted: number;
  winWallets: number;
  totalPositions: number;
  closedAtMaxSec: number | null;
  durationMs: number;
  durationMin: number;
  durationLabel: string;
}

export interface ClusterClosePayload {
  mint: string;
  symbol?: string;
  poolAddress: string;
  binStep?: number | null;
  baseFeePct?: number | null;
  /** null/undefined atau 0 posisi = pesan fallback "Data PnL belum tersedia". */
  summary?: ClusterClosePnlSummary | null;
}

export interface ClusterCloseInlineButton {
  text: string;
  url?: string;
  copy_text?: { text: string };
}

export type ClusterFetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function totalSol(value: unknown): number {
  const record = asRecord(value);
  const total = asRecord(record?.total);
  return finiteNumber(total?.sol) ?? 0;
}

/** Ambil semua pool Token/SOL aktif + wallet C5 yang sedang memegang mint. */
export function collectMintActivity(
  walletPools: ReadonlyMap<string, readonly { mint: string; poolAddress?: string }[]>,
  mint: string,
): { wallets: string[]; poolAddresses: string[] } {
  const wallets: string[] = [];
  const poolAddresses = new Set<string>();
  for (const [wallet, pools] of walletPools) {
    let active = false;
    for (const pool of pools) {
      if (pool.mint !== mint) continue;
      active = true;
      if (pool.poolAddress) poolAddresses.add(pool.poolAddress);
    }
    if (active) wallets.push(wallet);
  }
  wallets.sort();
  return { wallets, poolAddresses: [...poolAddresses].sort() };
}

export interface ClusterCloseStateInput {
  activeWallets: readonly string[];
  activePoolAddresses: readonly string[];
  allWalletsOk: boolean;
  nowMs: number;
  confirmMs: number;
}

export interface ClusterCloseStateResult {
  action: "active" | "skip_incomplete" | "wait" | "close_due";
  episode: ClusterOpenEpisode;
  changed: boolean;
}

function mergeUnique(existing: readonly string[], incoming: readonly string[]): string[] {
  const merged = [...new Set([...existing, ...incoming].filter(Boolean))];
  return merged.sort();
}

function sameArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * State machine close C5:
 * - aktif >= 1 wallet: merge late-joiner/pool, reset zeroSince & closeAttempts.
 * - 0 wallet + fetch parsial: skip total (anti false-close).
 * - 0 wallet + semua 6 wallet OK: pasang zeroSince lalu close_due setelah confirmMs.
 */
export function evaluateClusterCloseState(
  episode: ClusterOpenEpisode,
  input: ClusterCloseStateInput,
): ClusterCloseStateResult {
  const activeWallets = [...input.activeWallets].filter(Boolean);
  if (activeWallets.length > 0) {
    const wallets = mergeUnique(episode.wallets, activeWallets);
    const poolAddresses = mergeUnique(episode.poolAddresses, input.activePoolAddresses);
    const changed =
      !sameArray(wallets, episode.wallets) ||
      !sameArray(poolAddresses, episode.poolAddresses) ||
      episode.zeroSinceMs !== null ||
      episode.closeAttempts !== 0;
    return {
      action: "active",
      episode: { ...episode, wallets, poolAddresses, zeroSinceMs: null, closeAttempts: 0 },
      changed,
    };
  }

  if (!input.allWalletsOk) {
    return { action: "skip_incomplete", episode, changed: false };
  }

  let zeroSinceMs = episode.zeroSinceMs;
  let changed = false;
  if (zeroSinceMs === null) {
    zeroSinceMs = input.nowMs;
    changed = true;
  }
  const confirmMs = Math.max(0, Number(input.confirmMs) || 0);
  const next: ClusterOpenEpisode = { ...episode, zeroSinceMs };
  const elapsed = input.nowMs - zeroSinceMs;
  if (elapsed >= confirmMs) {
    return { action: "close_due", episode: next, changed };
  }
  return { action: "wait", episode: next, changed };
}

export function nextClusterCloseAttempt(closeAttempts: number): {
  attempts: number;
  exhausted: boolean;
} {
  const attempts = Math.max(0, Math.floor(Number(closeAttempts) || 0)) + 1;
  return { attempts, exhausted: attempts >= CLUSTER_CLOSE_MAX_ATTEMPTS };
}

export function parseMeteoraClosedPnlPositions(
  payload: unknown,
  wallet: string,
  poolAddress: string,
): NormalizedClosedPosition[] {
  const record = asRecord(payload);
  const rawPositions = Array.isArray(record?.positions)
    ? record.positions
    : Array.isArray(payload)
      ? payload
      : [];
  const out: NormalizedClosedPosition[] = [];
  for (const raw of rawPositions) {
    const item = asRecord(raw);
    if (!item || item.isClosed !== true) continue;
    const positionAddress =
      typeof item.positionAddress === "string" ? item.positionAddress.trim() : "";
    if (!positionAddress) continue;
    const createdAt = finiteNumber(item.createdAt);
    const closedAt = finiteNumber(item.closedAt);
    if (createdAt === undefined || closedAt === undefined) continue;
    out.push({
      positionAddress,
      wallet,
      poolAddress,
      createdAt,
      closedAt,
      pnlSol: finiteNumber(item.pnlSol) ?? 0,
      depositSol: totalSol(item.allTimeDeposits),
      feeSol: totalSol(item.allTimeFees),
    });
  }
  return out;
}

export function closedPositionMatchesEpisode(
  position: NormalizedClosedPosition,
  episode: Pick<ClusterOpenEpisode, "startedAtMs">,
): boolean {
  const startedAtSec = Math.floor(episode.startedAtMs / 1000);
  return (
    position.createdAt >= startedAtSec - CREATED_GRACE_SEC &&
    position.closedAt >= startedAtSec - CLOSED_GRACE_SEC
  );
}

export function formatClusterDuration(durationMs: number): string {
  const totalMin = Math.max(0, Math.floor(Math.max(0, Number(durationMs) || 0) / 60_000));
  const hours = Math.floor(totalMin / 60);
  const minutes = totalMin % 60;
  return hours > 0 ? `${hours}j ${minutes}m` : `${minutes}m`;
}

export function aggregateClusterEpisodePnl(
  positions: readonly NormalizedClosedPosition[],
  episode: ClusterOpenEpisode,
): ClusterClosePnlSummary {
  const deduped = new Map<string, NormalizedClosedPosition>();
  for (const position of positions) {
    if (!deduped.has(position.positionAddress)) deduped.set(position.positionAddress, position);
  }
  const matched = [...deduped.values()].filter((position) =>
    closedPositionMatchesEpisode(position, episode),
  );

  let totalPnlSol = 0;
  let totalDepositSol = 0;
  let totalFeeSol = 0;
  let closedAtMaxSec: number | null = null;
  const pnlByWallet = new Map<string, number>();
  for (const position of matched) {
    totalPnlSol += position.pnlSol;
    totalDepositSol += position.depositSol;
    totalFeeSol += position.feeSol;
    closedAtMaxSec =
      closedAtMaxSec === null ? position.closedAt : Math.max(closedAtMaxSec, position.closedAt);
    pnlByWallet.set(position.wallet, (pnlByWallet.get(position.wallet) ?? 0) + position.pnlSol);
  }

  const durationEndMs =
    closedAtMaxSec !== null ? closedAtMaxSec * 1000 : (episode.zeroSinceMs ?? episode.startedAtMs);
  const durationMs = Math.max(0, durationEndMs - episode.startedAtMs);
  return {
    totalPnlSol,
    totalDepositSol,
    totalFeeSol,
    roiSolPct: totalDepositSol > 0 ? (totalPnlSol / totalDepositSol) * 100 : 0,
    walletCounted: pnlByWallet.size,
    winWallets: [...pnlByWallet.values()].filter((pnl) => pnl > 0).length,
    totalPositions: matched.length,
    closedAtMaxSec,
    durationMs,
    durationMin: Math.floor(durationMs / 60_000),
    durationLabel: formatClusterDuration(durationMs),
  };
}

function closedPnlUrl(poolAddress: string, wallet: string, page: number): string {
  const params = new URLSearchParams({
    user: wallet,
    status: "closed",
    page: String(page),
    page_size: "50",
  });
  return `${CLUSTER_CLOSE_PNL_API}/${encodeURIComponent(poolAddress)}/pnl?${params.toString()}`;
}

export async function fetchWalletPoolClosedPositions(
  wallet: string,
  poolAddress: string,
  startedAtMs: number,
  fetchFn: ClusterFetchLike = fetch,
  maxPages = CLUSTER_CLOSE_MAX_PAGES,
): Promise<NormalizedClosedPosition[]> {
  const positions: NormalizedClosedPosition[] = [];
  const startedAtSec = Math.floor(startedAtMs / 1000);
  const pageLimit = Math.min(CLUSTER_CLOSE_MAX_PAGES, Math.max(1, maxPages));
  for (let page = 1; page <= pageLimit; page += 1) {
    const response = await fetchFn(closedPnlUrl(poolAddress, wallet, page), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`Meteora closed PnL HTTP ${response.status} (page ${page})`);
    }
    const payload = (await response.json()) as unknown;
    positions.push(...parseMeteoraClosedPnlPositions(payload, wallet, poolAddress));
    const record = asRecord(payload);
    const rawPositions = Array.isArray(record?.positions)
      ? record.positions
      : Array.isArray(payload)
        ? payload
        : [];
    if (record?.hasNext !== true || rawPositions.length === 0) break;
    const closedTimes = rawPositions
      .map((item) => finiteNumber(asRecord(item)?.closedAt))
      .filter((value): value is number => value !== undefined);
    if (closedTimes.length === 0) break;
    const oldestClosedAt = Math.min(...closedTimes);
    if (oldestClosedAt < startedAtSec - CLOSED_GRACE_SEC) break;
  }
  return positions;
}

export async function fetchEpisodeClosedPnl(
  episode: ClusterOpenEpisode,
  fetchFn: ClusterFetchLike = fetch,
): Promise<NormalizedClosedPosition[]> {
  const wallets = [...new Set(episode.wallets.filter(Boolean))];
  const poolAddresses = [...new Set([...episode.poolAddresses, episode.poolAddress].filter(Boolean))];
  const all: NormalizedClosedPosition[] = [];
  for (const wallet of wallets) {
    for (const poolAddress of poolAddresses) {
      const positions = await fetchWalletPoolClosedPositions(
        wallet,
        poolAddress,
        episode.startedAtMs,
        fetchFn,
      );
      all.push(...positions);
    }
  }
  return all;
}

function signedFixed(value: number, digits: number): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `${safe >= 0 ? "+" : ""}${safe.toFixed(digits)}`;
}

export function buildClusterCloseMessage(payload: ClusterClosePayload): string {
  const symbol = escapeHtml(payload.symbol || "?");
  const summary = payload.summary;
  if (!summary || !(summary.totalPositions > 0)) {
    return `⚪ <b>C5 CLOSE</b> · <b>$${symbol}</b> · Data PnL belum tersedia di Meteora`;
  }
  const profitable = summary.totalPnlSol >= 0;
  const icon = profitable ? "✅" : "❌";
  const pnlText = signedFixed(summary.totalPnlSol, 2);
  const roiText = signedFixed(summary.roiSolPct, 1);
  const positionPart =
    summary.totalPositions > summary.walletCounted ? ` · ${summary.totalPositions} pos` : "";
  return [
    `${icon} <b>C5 CLOSE</b> · <b>$${symbol}</b> · <b>${pnlText} SOL</b> (<b>${roiText}%</b>)`,
    `Modal <b>${summary.totalDepositSol.toFixed(2)} SOL</b> · Fee <b>${summary.totalFeeSol.toFixed(2)} SOL</b> · Durasi <b>${summary.durationLabel}</b>`,
    `Wallet <b>${summary.winWallets}/${summary.walletCounted} profit</b>${positionPart} · Pool <b>${payload.binStep ?? "?"}/${formatBaseFee(payload.baseFeePct ?? 0)}%</b>`,
  ].join("\n");
}

export function buildClusterCloseKeyboard(
  mint: string,
  poolAddress: string,
): { inline_keyboard: ClusterCloseInlineButton[][] } {
  return {
    inline_keyboard: [
      [
        { text: "📋 Copy CA", copy_text: { text: mint } },
        { text: "GMGN", url: `https://gmgn.ai/sol/token/${mint}` },
        { text: "Meteora", url: `https://app.meteora.ag/dlmm/${poolAddress}` },
      ],
    ],
  };
}
