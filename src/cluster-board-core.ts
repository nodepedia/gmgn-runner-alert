import { escapeHtml } from "./format.js";
import type { ClusterWalletPool } from "./cluster-alert-core.js";
import { formatClusterDuration } from "./cluster-close-core.js";

export const CLUSTER_BOARD_MAX_ROWS = 25;
export const CLUSTER_BOARD_MAX_SYMBOL_LENGTH = 24;
export const CLUSTER_BOARD_MAX_MESSAGE_LENGTH = 4096;
export const CLUSTER_BOARD_WIB_OFFSET_MS = 7 * 60 * 60_000;

export interface ClusterBoardEpisodeInput {
  mint: string;
  symbol?: string | null;
  startedAtMs: number;
}

export interface ClusterBoardEntry {
  mint: string;
  symbol?: string;
  activeWallets: number;
  inRangeWallets: number;
  depositSol: number;
  pnlSol: number;
  unclaimedFeesSol: number;
  roiSolPct: number;
  startedAtMs: number;
  durationMs: number;
  durationLabel: string;
  /** true = episode sementara 0 wallet (menunggu timer konfirmasi CLOSE). */
  closing: boolean;
}

export interface ClusterBoardSummary {
  /** Jumlah episode aktif (activeWallets > 0); episode closing tidak dihitung. */
  activeCount: number;
  closingCount: number;
  /** Aktif dulu (urut ROI desc), lalu episode closing. */
  entries: ClusterBoardEntry[];
  totalPnlSol: number;
  totalDepositSol: number;
  totalRoiSolPct: number;
  totalUnclaimedFeesSol: number;
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function signedFixed(value: number, digits: number): string {
  const safe = finiteOrZero(value);
  const abs = Math.abs(safe).toFixed(digits);
  if (Number(abs) === 0) return `+${(0).toFixed(digits)}`;
  return `${safe > 0 ? "+" : "-"}${abs}`;
}

/**
 * Bersihkan simbol token sebelum masuk HTML: semua whitespace/CR/LF jadi satu
 * spasi, trim, lalu batasi panjang (maks 24 karakter) agar 1 episode = 1 baris.
 */
export function sanitizeClusterBoardSymbol(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  if (chars.length <= CLUSTER_BOARD_MAX_SYMBOL_LENGTH) return cleaned;
  return chars.slice(0, CLUSTER_BOARD_MAX_SYMBOL_LENGTH).join("").trim() || undefined;
}

/** Jam WIB (UTC+7) format HH:MM, independen dari timezone mesin. */
export function formatClusterBoardClock(nowMs: number): string {
  const wib = new Date(finiteOrZero(nowMs) + CLUSTER_BOARD_WIB_OFFSET_MS);
  const hours = String(wib.getUTCHours()).padStart(2, "0");
  const minutes = String(wib.getUTCMinutes()).padStart(2, "0");
  return `${hours}:${minutes} WIB`;
}

/**
 * Agregasi lintas-pool per `mint` untuk seluruh episode di cluster_open_episodes.
 * Satu wallet dengan 2 pool pada mint yang sama dihitung 1 wallet.
 */
export function buildClusterBoard(
  episodes: readonly ClusterBoardEpisodeInput[],
  walletPools: ReadonlyMap<string, readonly ClusterWalletPool[]>,
  nowMs: number,
): ClusterBoardSummary {
  const entries: ClusterBoardEntry[] = [];

  for (const episode of episodes) {
    const wallets = new Set<string>();
    const inRangeWallets = new Set<string>();
    let depositSol = 0;
    let pnlSol = 0;
    let unclaimedFeesSol = 0;
    let symbol: string | undefined = sanitizeClusterBoardSymbol(episode.symbol);

    for (const [wallet, pools] of walletPools) {
      let held = false;
      for (const pool of pools) {
        if (pool.mint !== episode.mint) continue;
        held = true;
        depositSol += finiteOrZero(pool.depositSol);
        pnlSol += finiteOrZero(pool.pnlSol);
        unclaimedFeesSol += finiteOrZero(pool.unclaimedFeesSol);
        if (pool.inRange) inRangeWallets.add(wallet);
        if (!symbol) symbol = sanitizeClusterBoardSymbol(pool.symbol);
      }
      if (held) wallets.add(wallet);
    }

    const activeWallets = wallets.size;
    const durationMs = Math.max(0, finiteOrZero(nowMs) - finiteOrZero(episode.startedAtMs));
    entries.push({
      mint: episode.mint,
      symbol,
      activeWallets,
      inRangeWallets: inRangeWallets.size,
      depositSol,
      pnlSol,
      unclaimedFeesSol,
      roiSolPct: depositSol > 0 ? (pnlSol / depositSol) * 100 : 0,
      startedAtMs: finiteOrZero(episode.startedAtMs),
      durationMs,
      durationLabel: formatClusterDuration(durationMs),
      closing: activeWallets === 0,
    });
  }

  const active = entries
    .filter((entry) => !entry.closing)
    .sort(
      (a, b) =>
        b.roiSolPct - a.roiSolPct ||
        b.pnlSol - a.pnlSol ||
        a.startedAtMs - b.startedAtMs ||
        a.mint.localeCompare(b.mint),
    );
  const closing = entries
    .filter((entry) => entry.closing)
    .sort((a, b) => a.startedAtMs - b.startedAtMs || a.mint.localeCompare(b.mint));

  let totalPnlSol = 0;
  let totalDepositSol = 0;
  let totalUnclaimedFeesSol = 0;
  for (const entry of active) {
    totalPnlSol += entry.pnlSol;
    totalDepositSol += entry.depositSol;
    totalUnclaimedFeesSol += entry.unclaimedFeesSol;
  }

  return {
    activeCount: active.length,
    closingCount: closing.length,
    entries: [...active, ...closing],
    totalPnlSol,
    totalDepositSol,
    totalRoiSolPct: totalDepositSol > 0 ? (totalPnlSol / totalDepositSol) * 100 : 0,
    totalUnclaimedFeesSol,
  };
}

function pnlIcon(pnlSol: number): string {
  if (pnlSol > 0) return "🟢";
  if (pnlSol < 0) return "🔴";
  return "⚪";
}

function formatBoardRow(entry: ClusterBoardEntry): string {
  const symbol = escapeHtml(sanitizeClusterBoardSymbol(entry.symbol) ?? "?");
  const common = `${entry.activeWallets}w (In ${entry.inRangeWallets}) · ${entry.durationLabel}`;
  if (entry.closing) {
    return `⚪ <b>$${symbol}</b> · <b>closing</b> · ${common}`;
  }
  return `${pnlIcon(entry.pnlSol)} <b>$${symbol}</b> · <b>${signedFixed(entry.roiSolPct, 1)}%</b> (${signedFixed(entry.pnlSol, 2)} SOL) · ${common}`;
}

export function buildClusterBoardMessage(
  summary: ClusterBoardSummary,
  nowMs: number,
  maxRows = CLUSTER_BOARD_MAX_ROWS,
): string {
  const header = `💓 <b>C5 OPEN BOARD</b> · <b>${summary.activeCount} aktif</b> (${formatClusterBoardClock(nowMs)})`;
  if (summary.activeCount === 0) {
    return `${header}\nBelum ada episode C5 terbuka saat ini.`;
  }

  const limit = Math.max(1, Math.floor(Number(maxRows) || CLUSTER_BOARD_MAX_ROWS));
  const rows = summary.entries.slice(0, limit).map(formatBoardRow);
  const totalLine = `Total Unrealized: <b>${signedFixed(summary.totalPnlSol, 2)} SOL</b> (<b>${signedFixed(summary.totalRoiSolPct, 1)}%</b>) · Modal <b>${finiteOrZero(summary.totalDepositSol).toFixed(2)} SOL</b>`;
  const footer = "<i>*Unrealized = belum dicairkan, bisa berubah sebelum tutup.</i>";
  let shownCount = rows.length;
  let hidden = summary.entries.length - shownCount;

  const render = (): string => {
    const lines = [header, totalLine, "", ...rows.slice(0, shownCount)];
    if (hidden > 0) lines.push(`... +${hidden} episode lain`);
    lines.push("", footer);
    return lines.join("\n");
  };

  let text = render();
  // Telegram limit 4096 karakter: pangkas baris episode dari belakang dan
  // sesuaikan hitungan "episode lain" sampai dijamin muat.
  while (text.length > CLUSTER_BOARD_MAX_MESSAGE_LENGTH && shownCount > 0) {
    shownCount -= 1;
    hidden += 1;
    text = render();
  }
  if (text.length > CLUSTER_BOARD_MAX_MESSAGE_LENGTH) {
    text = text.slice(0, CLUSTER_BOARD_MAX_MESSAGE_LENGTH);
  }
  return text;
}

export type ClusterBoardDueReason =
  | "wallets_incomplete"
  | "no_state"
  | "interval_elapsed"
  | "not_due";

export interface ClusterBoardDueInput {
  updatedAtMs?: number | null;
  nowMs: number;
  intervalMs: number;
  allWalletsOk: boolean;
}

export interface ClusterBoardDueResult {
  due: boolean;
  reason: ClusterBoardDueReason;
}

/** Guard 6/6 wallet: fetch parsial selalu menunda update board. */
export function evaluateClusterBoardDue(input: ClusterBoardDueInput): ClusterBoardDueResult {
  if (!input.allWalletsOk) return { due: false, reason: "wallets_incomplete" };
  if (input.updatedAtMs == null || !Number.isFinite(input.updatedAtMs)) {
    return { due: true, reason: "no_state" };
  }
  const intervalMs = Math.max(0, Number(input.intervalMs) || 0);
  if (finiteOrZero(input.nowMs) - input.updatedAtMs >= intervalMs) {
    return { due: true, reason: "interval_elapsed" };
  }
  return { due: false, reason: "not_due" };
}

/**
 * Throttle DRY_RUN di memori: menghormati interval yang sama tanpa menulis
 * cluster_board_state. Guard allWalletsOk tetap berlaku dan tidak memakan jatah.
 */
export class ClusterBoardDryRunThrottle {
  private lastAtMs: number | null = null;

  shouldLog(input: { nowMs: number; intervalMs: number; allWalletsOk: boolean }): boolean {
    const due = evaluateClusterBoardDue({
      updatedAtMs: this.lastAtMs,
      nowMs: input.nowMs,
      intervalMs: input.intervalMs,
      allWalletsOk: input.allWalletsOk,
    });
    if (!due.due) return false;
    this.lastAtMs = input.nowMs;
    return true;
  }
}

export interface ClusterBoardChatUpdateInput {
  chatIds: readonly string[];
  nowMs: number;
  intervalMs: number;
  allWalletsOk: boolean;
  getUpdatedAtMs: (chatId: string) => number | undefined;
  upsertForChat: (chatId: string, text: string) => Promise<unknown>;
}

export interface ClusterBoardChatUpdateResult {
  dueChatIds: string[];
  updatedChatIds: string[];
  failedChatIds: string[];
  errors: Array<{ chatId: string; error: string }>;
}

/**
 * Evaluasi due per chatId lalu update hanya chat yang due. Kegagalan satu chat
 * tidak menghalangi chat lain; chat yang sudah sukses tersimpan updated_at_ms
 * sehingga poll berikutnya hanya me-retry chat yang gagal.
 */
export async function updateDueClusterBoardChats(
  input: ClusterBoardChatUpdateInput,
  text: string,
): Promise<ClusterBoardChatUpdateResult> {
  const dueChatIds: string[] = [];
  for (const chatId of input.chatIds) {
    const due = evaluateClusterBoardDue({
      updatedAtMs: input.getUpdatedAtMs(chatId),
      nowMs: input.nowMs,
      intervalMs: input.intervalMs,
      allWalletsOk: input.allWalletsOk,
    });
    if (due.due) dueChatIds.push(chatId);
  }

  const updatedChatIds: string[] = [];
  const failedChatIds: string[] = [];
  const errors: Array<{ chatId: string; error: string }> = [];
  for (const chatId of dueChatIds) {
    try {
      await input.upsertForChat(chatId, text);
      updatedChatIds.push(chatId);
    } catch (error) {
      failedChatIds.push(chatId);
      errors.push({
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { dueChatIds, updatedChatIds, failedChatIds, errors };
}
