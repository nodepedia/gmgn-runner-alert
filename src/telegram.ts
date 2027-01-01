import { config } from "./config.js";
import { log } from "./logger.js";
import { escapeHtml, formatBaseFee, formatFeeRatioPct, formatPct, formatUsd } from "./format.js";
import type { DlmmPoolRef, PoolDiscovery30m } from "./meteora.js";
import { buildWatchlist, type InlineButton } from "./report.js";
import { formatSmartLpLine, type SmartLpConfluence } from "./smartlp.js";
import {
  buildClusterAlertKeyboard,
  buildClusterAlertMessage,
  type ClusterAlertPayload,
} from "./cluster-alert-core.js";
import {
  buildClusterCloseKeyboard,
  buildClusterCloseMessage,
  type ClusterClosePayload,
} from "./cluster-close-core.js";
import type { CrossSignal } from "./cross-signal.js";
import {
  getClusterBoardState,
  upsertClusterBoardState,
  type ClusterBoardState,
} from "./db.js";

export interface AlertPayload {
  mint: string;
  symbol: string;
  name?: string;
  marketCap: number;
  ageSeconds: number;
  totalFeeSol: number;
  vol5mUsd: number;
  tvlUsd: number;
  poolCount: number;
  pool?: DlmmPoolRef;
  effectiveFeeTvl30mPct?: number;
  discovery?: PoolDiscovery30m;
  smartLp?: SmartLpConfluence;
  smartLpEnabled?: boolean;
  pullback24hPct?: number;
  ath?: {
    isNew: boolean;
    historyMarketCap: number;
    previousMarketCap: number;
  };
  /** Set by the runner Supertrend gate when the last closed candle is bullish. */
  trendTag?: string;
  /** Gabungan cross-signal: "c5" = Runner juga pernah di Cluster #5 dalam 4 jam. */
  crossSignal?: CrossSignal;
}

export interface SendOptions {
  threadId?: number;
  silent?: boolean;
  replyToMessageId?: number;
}

export type TelegramKeyboard = { inline_keyboard: InlineButton[][] };

export function buildMessage(payload: AlertPayload): string {
  const symbol = escapeHtml(payload.symbol || "?");
  const header = [
    "🟢 <b>RUNNER</b>",
    `<b>$${symbol}</b>`,
    `MC <b>${formatUsd(payload.marketCap)}</b>`,
  ];
  if (payload.trendTag) header.push("🟢 ST");
  if (payload.ath) header.push("🔥<b>ATH</b>");

  const lines = [header.join(" · ")];

  if (payload.pool) {
    const feeRatio = payload.effectiveFeeTvl30mPct ?? payload.pool.feeTvl30mPct;
    lines.push(
      [
        `Pool <b>${payload.pool.binStep}/${formatBaseFee(payload.pool.baseFeePct)}%</b>`,
        `TVL <b>${formatUsd(payload.pool.tvlUsd)}</b>`,
        `F30m <b>${formatFeeRatioPct(feeRatio)}</b>`,
      ].join(" · "),
    );
  }

  const volParts = [`Vol 5m <b>${formatUsd(payload.vol5mUsd)}</b>`];
  if (payload.pullback24hPct !== undefined && Number.isFinite(payload.pullback24hPct)) {
    volParts.push(`PB <b>${formatPct(payload.pullback24hPct, 1)}</b>`);
  }
  if (payload.discovery?.topHoldersPct !== undefined && payload.discovery.topHoldersPct > 35) {
    volParts.push(`⚠️ Top10 <b>${formatPct(payload.discovery.topHoldersPct, 1)}</b>`);
  }
  if (payload.crossSignal === "c5") volParts.push("⚡<b>+C5</b>");
  lines.push(volParts.join(" · "));

  if (payload.smartLpEnabled) {
    lines.push(escapeHtml(formatSmartLpLine(payload.smartLp)));
  }

  return lines.join("\n");
}

export function buildKeyboard(
  mint: string,
  poolAddress?: string,
  entrybotUsername?: string,
): TelegramKeyboard {
  const row: InlineButton[] = [
    { text: "📋 Copy CA", copy_text: { text: mint } },
    { text: "GMGN", url: `https://gmgn.ai/sol/token/${mint}` },
  ];
  if (poolAddress) {
    row.push({ text: "Meteora", url: `https://app.meteora.ag/dlmm/${poolAddress}` });
  }
  const rows: InlineButton[][] = [row];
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

async function callTelegram(
  method: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(`https://api.telegram.org/bot${config.telegram.token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
}

export function buildSendMessagePayload(
  chatId: string,
  text: string,
  keyboard?: TelegramKeyboard,
  options: SendOptions = {},
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (Number.isInteger(options.threadId) && (options.threadId as number) > 0) {
    payload.message_thread_id = options.threadId;
  }
  if (options.silent === true) payload.disable_notification = true;
  if (
    Number.isInteger(options.replyToMessageId) &&
    (options.replyToMessageId as number) > 0
  ) {
    payload.reply_parameters = {
      message_id: options.replyToMessageId,
      allow_sending_without_reply: true,
    };
  }
  if (keyboard) payload.reply_markup = keyboard;
  return payload;
}

async function readMessageId(response: Response): Promise<number | undefined> {
  try {
    const body = (await response.json()) as { result?: { message_id?: unknown } } | undefined;
    const id = Number(body?.result?.message_id);
    return Number.isInteger(id) && id > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

async function send(
  chatId: string,
  text: string,
  keyboard?: TelegramKeyboard,
  options: SendOptions = {},
): Promise<number | undefined> {
  const payload = buildSendMessagePayload(chatId, text, keyboard, options);

  let response = await callTelegram("sendMessage", payload);

  // Older Bot API versions reject copy_text buttons. Retry without them,
  // keeping message_thread_id, disable_notification and reply_parameters.
  if (!response.ok && keyboard) {
    const errorText = await response.text();
    if (errorText.includes("copy_text") || errorText.includes("reply_markup")) {
      log.warn("copy_text button rejected, retrying without it", errorText.slice(0, 200));
      const fallback: TelegramKeyboard = {
        inline_keyboard: keyboard.inline_keyboard.map((row) =>
          row.filter((button) => !button.copy_text),
        ),
      };
      response = await callTelegram("sendMessage", { ...payload, reply_markup: fallback });
    } else {
      throw new Error(`Telegram HTTP ${response.status}: ${errorText.slice(0, 300)}`);
    }
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Telegram HTTP ${response.status}: ${errorText.slice(0, 300)}`);
  }
  return readMessageId(response);
}

async function broadcast(
  text: string,
  keyboard?: TelegramKeyboard,
  options: SendOptions = {},
): Promise<number | undefined> {
  if (!config.telegram.token || config.telegram.chatIds.length === 0) {
    throw new Error("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID is not configured");
  }
  let firstMessageId: number | undefined;
  let isFirstChat = true;
  for (const chatId of config.telegram.chatIds) {
    const messageId = await send(chatId, text, keyboard, options);
    if (isFirstChat) {
      firstMessageId = messageId;
      isFirstChat = false;
    }
  }
  return firstMessageId;
}

export async function sendAlert(payload: AlertPayload): Promise<void> {
  await broadcast(
    buildMessage(payload),
    buildKeyboard(payload.mint, payload.pool?.address, config.telegram.entrybotUsername),
    { threadId: config.telegram.threads.runner },
  );
  log.info(`alert sent $${payload.symbol}`, { mint: payload.mint });
}

export async function sendClusterAlert(
  payload: ClusterAlertPayload,
): Promise<number | undefined> {
  const messageId = await broadcast(
    buildClusterAlertMessage(payload),
    buildClusterAlertKeyboard(payload.mint, payload.pool.address, config.telegram.entrybotUsername),
    { threadId: config.telegram.threads.cluster },
  );
  log.info(`cluster alert sent $${payload.symbol ?? "?"}`, { mint: payload.mint });
  return messageId;
}

export async function sendClusterCloseAlert(
  payload: ClusterClosePayload,
  replyToMessageId?: number,
): Promise<number | undefined> {
  const messageId = await broadcast(
    buildClusterCloseMessage(payload),
    buildClusterCloseKeyboard(payload.mint, payload.poolAddress),
    { threadId: config.telegram.threads.cluster, replyToMessageId },
  );
  log.info(`cluster close alert sent $${payload.symbol ?? "?"}`, {
    mint: payload.mint,
    fallback: !payload.summary || payload.summary.totalPositions <= 0,
  });
  return messageId;
}

export interface ClusterBoardStore {
  get(chatId: string): ClusterBoardState | undefined;
  upsert(state: ClusterBoardState): void;
}

export interface ClusterBoardUpsertDeps {
  store?: ClusterBoardStore;
  call?: (method: string, body: Record<string, unknown>) => Promise<Response>;
  nowMs?: number;
  threadId?: number;
}

const telegramClusterBoardStore: ClusterBoardStore = {
  get: getClusterBoardState,
  upsert: upsertClusterBoardState,
};

function normalizeThreadId(threadId: number | undefined): number | null {
  return Number.isInteger(threadId) && (threadId as number) > 0 ? (threadId as number) : null;
}

function isUneditableErrorMessage(errorText: string): boolean {
  const lower = errorText.toLowerCase();
  return (
    lower.includes("message to edit not found") ||
    lower.includes("message_id_invalid") ||
    lower.includes("message can't be edited") ||
    lower.includes("message can’t be edited")
  );
}

async function sendClusterBoardMessage(
  chatId: string,
  text: string,
  threadId: number | null,
  call: (method: string, body: Record<string, unknown>) => Promise<Response>,
): Promise<number> {
  const payload = buildSendMessagePayload(chatId, text, undefined, {
    threadId: threadId ?? undefined,
    silent: true,
  });
  const response = await call("sendMessage", payload);
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Telegram HTTP ${response.status}: ${errorText.slice(0, 300)}`);
  }
  const messageId = await readMessageId(response);
  if (messageId === undefined) {
    throw new Error("Telegram sendMessage returned no message_id for cluster board");
  }
  return messageId;
}

/**
 * Update Live Board C5 untuk satu chat: kirim 1 pesan (silent) bila belum ada
 * message_id atau thread berubah, selain itu editMessageText di tempat.
 * Error 5xx/429/jaringan dilempar tanpa menghapus message_id lama (tanpa resend).
 */
export async function upsertClusterOpenBoardForChat(
  chatId: string,
  text: string,
  deps: ClusterBoardUpsertDeps = {},
): Promise<ClusterBoardState> {
  const store = deps.store ?? telegramClusterBoardStore;
  const call = deps.call ?? callTelegram;
  const nowMs = deps.nowMs ?? Date.now();
  const configuredThread = deps.threadId !== undefined ? deps.threadId : config.telegram.threads.cluster;
  const threadId = normalizeThreadId(configuredThread);
  const previous = store.get(chatId);

  if (previous && previous.messageId > 0 && (previous.threadId ?? null) === threadId) {
    const response = await call("editMessageText", {
      chat_id: chatId,
      message_id: previous.messageId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
    if (response.ok) {
      const next: ClusterBoardState = { ...previous, updatedAtMs: nowMs };
      store.upsert(next);
      return next;
    }
    const errorText = await response.text();
    if (response.status === 400 && errorText.includes("message is not modified")) {
      const next: ClusterBoardState = { ...previous, updatedAtMs: nowMs };
      store.upsert(next);
      return next;
    }
    if (response.status === 400 && isUneditableErrorMessage(errorText)) {
      log.warn("cluster board message cannot be edited, sending a new one", {
        chatId,
        messageId: previous.messageId,
        error: errorText.slice(0, 200),
      });
    } else {
      throw new Error(`Telegram HTTP ${response.status}: ${errorText.slice(0, 300)}`);
    }
  }

  const messageId = await sendClusterBoardMessage(chatId, text, threadId, call);
  const next: ClusterBoardState = { chatId, threadId, messageId, updatedAtMs: nowMs };
  store.upsert(next);
  return next;
}

/** Update Live Board C5 untuk semua TELEGRAM_CHAT_ID (1 pesan diedit di tempat). */
export async function upsertClusterOpenBoard(text: string): Promise<void> {
  if (!config.telegram.token || config.telegram.chatIds.length === 0) {
    throw new Error("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID is not configured");
  }
  for (const chatId of config.telegram.chatIds) {
    const state = await upsertClusterOpenBoardForChat(chatId, text);
    log.info("cluster board updated", {
      chatId,
      messageId: state.messageId,
      threadId: state.threadId,
    });
  }
}

/**
 * Sends the watchlist digest. If Telegram rejects it, the error propagates so
 * the caller can put the entries back and retry on the next cycle.
 */
export async function sendWatchlist(payloads: AlertPayload[], dropped = 0): Promise<void> {
  const part = buildWatchlist(payloads, dropped);
  await broadcast(part.text, part.keyboard, {
    threadId: config.telegram.threads.watchlist,
    silent: config.telegram.watchlistSilent,
  });
  log.info("watchlist sent", { tokens: part.tokens, dropped });
}

export async function sendTestMessage(): Promise<void> {
  const smartLpSummary = config.smartLp.enabled
    ? `nyala (refresh ${Math.round(config.smartLp.refreshMs / 60_000)}m, min grup ${config.smartLp.minGroups})`
    : "mati";
  const text = [
    "✅ <b>gmgn-runner-alert aktif</b> (read-only watcher)",
    "",
    `Runner: <b>real-time</b> (cooldown ${config.scan.cooldownMinutes} menit)`,
    `Watchlist: tiap <b>${config.report.windowMinutes} menit</b> · maks ${config.report.watchlistMax} token`,
    `Scan: trending <b>${config.scan.interval}</b> · limit ${config.scan.limit} · poll ${config.scan.pollMs / 1000}s`,
    `Filter: age ≥ ${config.scan.minAgeHours}h · MC ≥ ${formatUsd(config.scan.minMarketCap)} · fees ≥ ${config.scan.minTotalFeeSol} SOL · vol 5m ≥ ${formatUsd(config.scan.minVol5mUsd)}`,
    `DLMM SOL: TVL ≥ ${formatUsd(config.scan.minTvlUsd)} · binStep ≥ ${config.scan.minDlmmBinStep} · F30m ≥ ${config.scan.minDlmmFeeTvl30mPct}% · Trd30m ≥ ${config.scan.minDlmmTraders30m} · Top10 ≤ ${config.scan.maxTop10HoldersPct}%`,
    `SmartLP: ${smartLpSummary}`,
    `Watchlist: vol 5m ≥ ${formatUsd(config.scan.minWatchlistVol5mUsd)} (di bawah runner)`,
    `Supertrend: ${config.supertrend.enabled ? "nyala" : "mati"} · ${config.supertrend.source} · ${config.supertrend.timeframe} · ATR ${config.supertrend.period} × ${config.supertrend.multiplier} · gagal candle: ${config.supertrend.onError}`,
    "",
    "Bot siap memantau.",
  ].join("\n");

  const targets = [
    { label: "Runner", threadId: config.telegram.threads.runner, silent: false },
    { label: "Cluster #5", threadId: config.telegram.threads.cluster, silent: false },
    { label: "Watchlist", threadId: config.telegram.threads.watchlist, silent: true },
  ].filter(
    (target): target is { label: string; threadId: number; silent: boolean } =>
      Number.isInteger(target.threadId) && (target.threadId as number) > 0,
  );

  if (targets.length > 0) {
    for (const target of targets) {
      const topicText = [
        "✅ <b>gmgn-runner-alert aktif</b> (read-only watcher)",
        `Topik: <b>${target.label}</b>`,
        `Runner cooldown ${config.scan.cooldownMinutes}m · Watchlist tiap ${config.report.windowMinutes}m · poll ${config.scan.pollMs / 1000}s`,
        "Bot siap memantau.",
      ].join("\n");
      await broadcast(topicText, undefined, { threadId: target.threadId, silent: target.silent });
    }
    log.info("test messages sent", { topics: targets.map((target) => target.label) });
    return;
  }

  await broadcast(text);
  log.info("test message sent");
}