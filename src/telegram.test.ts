import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildClusterAlertKeyboard, type ClusterAlertPayload } from "./cluster-alert-core.js";
import type { ClusterClosePayload } from "./cluster-close-core.js";
import type { AlertPayload } from "./telegram.js";
import type { ClusterBoardState } from "./db.js";

// Isolate config tests from any real .env; set required env before importing config.
process.env.DOTENV_CONFIG_PATH = join(tmpdir(), "gmgn-runner-alert-test-no-dotenv");
process.env.DOTENV_CONFIG_QUIET = "true";
process.env.GMGN_API_KEY = "test-gmgn-key";
process.env.TELEGRAM_BOT_TOKEN = "123456:test-token";
process.env.TELEGRAM_CHAT_ID = "1001";
process.env.REPORT_TIMEZONE = "Asia/Jakarta";
process.env.REPORT_TZ_LABEL = "WIB";
process.env.DB_PATH = join(tmpdir(), `gmgn-runner-alert-telegram-test-${process.pid}.db`);
delete process.env.TELEGRAM_THREAD_RUNNER;
delete process.env.TELEGRAM_THREAD_CLUSTER;
delete process.env.TELEGRAM_THREAD_WATCHLIST;
delete process.env.WATCHLIST_SILENT;
delete process.env.ENTRYBOT_USERNAME;

const { config, summarizeConfig, parseEntrybotUsername } = await import("./config.js");
const db = await import("./db.js");
const {
  buildKeyboard,
  buildMessage,
  buildSendMessagePayload,
  sendAlert,
  sendClusterAlert,
  sendClusterCloseAlert,
  sendTestMessage,
  sendWatchlist,
  upsertClusterOpenBoard,
  upsertClusterOpenBoardForChat,
} = await import("./telegram.js");
const { buildWatchlist } = await import("./report.js");
const { FIELDS, applyStratText } = await import("./strat.js");

const MINT = "MintAlpha1111111111111111111111111111111111";
const POOL = {
  address: "PoolHeld",
  pair: "TAPP-SOL",
  tvlUsd: 84_300,
  binStep: 100,
  baseFeePct: 1,
  fee30mUsd: 438,
  vol30mUsd: 50_000,
  feeTvl30mPct: 0.52,
  side: "x" as const,
};

const BASE_PAYLOAD: AlertPayload = {
  mint: MINT,
  symbol: "TAPP",
  marketCap: 788_000,
  ageSeconds: 50_000,
  totalFeeSol: 100,
  vol5mUsd: 32_500,
  tvlUsd: 84_300,
  poolCount: 2,
  pool: POOL,
  effectiveFeeTvl30mPct: 0.52,
  discovery: { topHoldersPct: 42.3 } as unknown as NonNullable<AlertPayload["discovery"]>,
  smartLp: {
    groups: ["A", "B"],
    abcGroupCount: 2,
    totalWallets: 4,
    inRangeWallets: 3,
    oorOnlyWallets: 1,
    totalBalSol: 12.3,
    totalPnlSol: 0,
  },
  smartLpEnabled: true,
  pullback24hPct: -12.3,
  ath: { isNew: true, historyMarketCap: 900_000, previousMarketCap: 800_000 },
  trendTag: "bullish",
  crossSignal: "c5",
};

const CLUSTER_BASE: ClusterAlertPayload = {
  mint: MINT,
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

const TELEGRAM_BASELINE = {
  token: config.telegram.token,
  chatIds: [...config.telegram.chatIds],
  threads: { ...config.telegram.threads },
  watchlistSilent: config.telegram.watchlistSilent,
  entrybotUsername: config.telegram.entrybotUsername,
};
const STRAT_BASELINE = {
  threads: { ...config.telegram.threads },
  watchlistSilent: config.telegram.watchlistSilent,
  entrybotUsername: config.telegram.entrybotUsername,
  clusterCloseEnabled: config.clusterAlert.closeEnabled,
  clusterCloseConfirmMin: config.clusterAlert.closeConfirmMin,
  clusterBoardEnabled: config.clusterAlert.boardEnabled,
  clusterBoardIntervalMin: config.clusterAlert.boardIntervalMin,
};

const originalFetch = globalThis.fetch;
let calls: Array<{ url: string; body: Record<string, unknown> }> = [];
let queuedResponses: Array<Response | (() => Response)> = [];

function okResponse(messageId?: number): Response {
  return new Response(
    JSON.stringify({ ok: true, result: messageId === undefined ? {} : { message_id: messageId } }),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

function installFetchMock(): void {
  calls = [];
  queuedResponses = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(input), body });
    const next = queuedResponses.shift();
    if (!next) return okResponse();
    return typeof next === "function" ? next() : next;
  }) as typeof fetch;
}

function restoreTelegramConfig(): void {
  config.telegram.token = TELEGRAM_BASELINE.token;
  config.telegram.chatIds = [...TELEGRAM_BASELINE.chatIds];
  config.telegram.threads = { ...TELEGRAM_BASELINE.threads };
  config.telegram.watchlistSilent = TELEGRAM_BASELINE.watchlistSilent;
  config.telegram.entrybotUsername = TELEGRAM_BASELINE.entrybotUsername;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreTelegramConfig();
  config.telegram.threads = { ...STRAT_BASELINE.threads };
  config.telegram.watchlistSilent = STRAT_BASELINE.watchlistSilent;
  config.telegram.entrybotUsername = STRAT_BASELINE.entrybotUsername;
  config.clusterAlert.closeEnabled = STRAT_BASELINE.clusterCloseEnabled;
  config.clusterAlert.closeConfirmMin = STRAT_BASELINE.clusterCloseConfirmMin;
  config.clusterAlert.boardEnabled = STRAT_BASELINE.clusterBoardEnabled;
  config.clusterAlert.boardIntervalMin = STRAT_BASELINE.clusterBoardIntervalMin;
  for (const chatId of ["1001", "1002"]) db.deleteClusterBoardState(chatId);
});

describe("Runner / Watchlist formatters", () => {
  it("renders Runner header, pool, volume, warnings, +C5 badge, and SmartLP line", () => {
    assert.equal(
      buildMessage(BASE_PAYLOAD),
      [
        "🟢 <b>RUNNER</b> · <b>$TAPP</b> · MC <b>$788.0K</b> · 🟢 ST · 🔥<b>ATH</b>",
        "Pool <b>100/1%</b> · TVL <b>$84.3K</b> · F30m <b>0.52%</b>",
        "Vol 5m <b>$32.5K</b> · PB <b>-12.3%</b> · ⚠️ Top10 <b>42.3%</b> · ⚡<b>+C5</b>",
        "🧠 SmartLP 2/3 (3/4 In · 12.3 SOL)",
      ].join("\n"),
    );
  });

  it("keeps optional Runner fields hidden and Top10 warning strictly above 35%", () => {
    const minimal: AlertPayload = {
      mint: MINT,
      symbol: "<TAPP>",
      marketCap: 500_000,
      ageSeconds: 1,
      totalFeeSol: 0,
      vol5mUsd: 100,
      tvlUsd: 0,
      poolCount: 0,
      discovery: { topHoldersPct: 35 } as unknown as NonNullable<AlertPayload["discovery"]>,
      smartLpEnabled: false,
    };
    const text = buildMessage(minimal);
    assert.equal(
      text,
      [
        "🟢 <b>RUNNER</b> · <b>$&lt;TAPP&gt;</b> · MC <b>$500.0K</b>",
        "Vol 5m <b>$100</b>",
      ].join("\n"),
    );
    assert.doesNotMatch(text, /Pool |PB |Top10|\+C5|ATH|🟢 ST|SmartLP/);

    const above = buildMessage({
      ...minimal,
      discovery: { topHoldersPct: 35.1 } as unknown as NonNullable<AlertPayload["discovery"]>,
    });
    assert.match(above, /Vol 5m <b>\$100<\/b> · ⚠️ Top10 <b>35\.1%<\/b>/);

    const withoutC5 = buildMessage({ ...BASE_PAYLOAD, crossSignal: undefined });
    assert.doesNotMatch(withoutC5, /\+C5/);
  });

  it("renders Watchlist header with clock/tz/count and copy-CA keyboard", () => {
    const part = buildWatchlist([BASE_PAYLOAD], 0);
    const lines = part.text.split("\n");
    assert.match(lines[0] ?? "", /^📋 <b>WATCHLIST<\/b> · \d{2}:\d{2} WIB \(1 token\)$/);
    assert.equal(lines[1], "");
    assert.match(lines[2] ?? "", /^1\. <b>\$TAPP<\/b>/);
    assert.equal(part.keyboard.inline_keyboard[0]?.[0]?.copy_text?.text, MINT);
    assert.equal(part.keyboard.inline_keyboard.length, 1);
    assert.equal(part.tokens, 1);

    // Watchlist keyboard stays Copy-CA only even when the entrybot deep link is enabled.
    config.telegram.entrybotUsername = "meteoraentrybot";
    const withEntrybot = buildWatchlist([BASE_PAYLOAD], 0);
    assert.equal(withEntrybot.keyboard.inline_keyboard.length, 1);
    assert.ok(withEntrybot.keyboard.inline_keyboard.flat().every((button) => !button.url));

    const dropped = buildWatchlist([BASE_PAYLOAD], 2);
    assert.match(dropped.text, /\n<i>\+2 lainnya \(tercatat di log\)<\/i>$/);
  });

  it("keeps Runner/Cluster/Watchlist inline buttons read-only", () => {
    const runnerKb = buildKeyboard(MINT, POOL.address);
    const flat = runnerKb.inline_keyboard.flat();
    assert.deepEqual(
      flat.map((button) => button.text),
      ["📋 Copy CA", "GMGN", "Meteora"],
    );
    assert.ok(flat.every((button) => !("callback_data" in button)));
    assert.equal(buildKeyboard(MINT).inline_keyboard[0]?.length, 2);
    assert.equal(buildClusterAlertKeyboard(MINT, POOL.address).inline_keyboard[0]?.length, 3);
  });

  it("adds a full-width Entry spot:double deep-link row for Runner and Cluster #5 when configured", () => {
    const expectedUrl = `https://t.me/meteoraentrybot?start=sd_${MINT}`;
    for (const username of ["meteoraentrybot", "@meteoraentrybot", " @meteoraentrybot "]) {
      const runner = buildKeyboard(MINT, POOL.address, username);
      assert.equal(runner.inline_keyboard.length, 2);
      assert.deepEqual(runner.inline_keyboard[1], [
        { text: "🎯 Entry spot:double", url: expectedUrl },
      ]);
      assert.equal(runner.inline_keyboard[0]?.length, 3);

      const cluster = buildClusterAlertKeyboard(MINT, POOL.address, username);
      assert.equal(cluster.inline_keyboard.length, 2);
      assert.deepEqual(cluster.inline_keyboard[1], [
        { text: "🎯 Entry spot:double", url: expectedUrl },
      ]);
      assert.equal(cluster.inline_keyboard[0]?.length, 3);
    }

    assert.equal(buildKeyboard(MINT, POOL.address).inline_keyboard.length, 1);
    assert.equal(buildKeyboard(MINT, POOL.address, "").inline_keyboard.length, 1);
    assert.equal(buildClusterAlertKeyboard(MINT, POOL.address).inline_keyboard.length, 1);
    assert.equal(buildClusterAlertKeyboard(MINT, POOL.address, "").inline_keyboard.length, 1);
  });
});

describe("Telegram payload, routing, and fallback", () => {
  it("includes message_thread_id/silent/reply_parameters only with valid positive integers or silent === true", () => {
    const exact = buildSendMessagePayload("1001", "hi", undefined, {
      threadId: 7,
      silent: true,
      replyToMessageId: 55,
    });
    assert.equal(exact.message_thread_id, 7);
    assert.equal(exact.disable_notification, true);
    assert.deepEqual(exact.reply_parameters, {
      message_id: 55,
      allow_sending_without_reply: true,
    });
    assert.equal(exact.chat_id, "1001");
    assert.equal(exact.parse_mode, "HTML");

    for (const threadId of [undefined, 0, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const payload = buildSendMessagePayload("1001", "hi", undefined, { threadId });
      assert.equal("message_thread_id" in payload, false, `threadId=${String(threadId)}`);
    }
    for (const silent of [undefined, false, 1 as unknown as boolean]) {
      const payload = buildSendMessagePayload("1001", "hi", undefined, { silent });
      assert.equal("disable_notification" in payload, false, `silent=${String(silent)}`);
    }
    for (const replyToMessageId of [undefined, 0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const payload = buildSendMessagePayload("1001", "hi", undefined, { replyToMessageId });
      assert.equal("reply_parameters" in payload, false, `reply=${String(replyToMessageId)}`);
    }
  });

  it("routes Runner, Cluster #5, and Watchlist to configured threads; Watchlist honors silent", async () => {
    installFetchMock();
    config.telegram.token = "test-token";
    config.telegram.chatIds = ["1001"];
    config.telegram.threads = { runner: 11, cluster: 22, watchlist: 33 };
    config.telegram.watchlistSilent = true;
    config.telegram.entrybotUsername = "meteoraentrybot";

    await sendAlert(BASE_PAYLOAD);
    await sendClusterAlert(CLUSTER_BASE);
    await sendWatchlist([BASE_PAYLOAD]);

    assert.equal(calls.length, 3);
    assert.deepEqual(
      calls.map((call) => call.body.message_thread_id),
      [11, 22, 33],
    );
    assert.equal("disable_notification" in calls[0]!.body, false);
    assert.equal("disable_notification" in calls[1]!.body, false);
    assert.equal(calls[2]!.body.disable_notification, true);
    assert.ok(calls.every((call) => call.url.endsWith("/sendMessage")));
    assert.match(String(calls[0]!.body.text), /^🟢 <b>RUNNER<\/b>/);
    assert.match(String(calls[1]!.body.text), /^🟣 <b>CLUSTER #5<\/b>/);
    assert.match(String(calls[2]!.body.text), /^📋 <b>WATCHLIST<\/b>/);
    const runnerMarkup = calls[0]!.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; url?: string }>>;
    };
    const clusterMarkup = calls[1]!.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; url?: string }>>;
    };
    assert.deepEqual(runnerMarkup.inline_keyboard[1], [
      { text: "🎯 Entry spot:double", url: `https://t.me/meteoraentrybot?start=sd_${MINT}` },
    ]);
    assert.deepEqual(clusterMarkup.inline_keyboard[1], [
      { text: "🎯 Entry spot:double", url: `https://t.me/meteoraentrybot?start=sd_${MINT}` },
    ]);
    assert.equal((calls[2]!.body.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard.length, 1);

    calls = [];
    config.telegram.watchlistSilent = false;
    await sendWatchlist([BASE_PAYLOAD]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.body.message_thread_id, 33);
    assert.equal("disable_notification" in calls[0]!.body, false);
  });

  it("copy_text fallback retry preserves message_thread_id and disable_notification", async () => {
    installFetchMock();
    config.telegram.token = "test-token";
    config.telegram.chatIds = ["1001"];
    config.telegram.threads = { runner: undefined, cluster: undefined, watchlist: 44 };
    config.telegram.watchlistSilent = true;
    queuedResponses = [
      new Response("Bad Request: copy_text is not supported by this Bot API", { status: 400 }),
      okResponse(),
    ];

    await sendWatchlist([BASE_PAYLOAD]);

    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.body.message_thread_id, 44);
      assert.equal(call.body.disable_notification, true);
    }
    const firstKeyboard = (calls[0]!.body.reply_markup as {
      inline_keyboard: Array<Array<Record<string, unknown>>>;
    }).inline_keyboard.flat();
    const retryKeyboard = (calls[1]!.body.reply_markup as {
      inline_keyboard: Array<Array<Record<string, unknown>>>;
    }).inline_keyboard.flat();
    assert.ok(firstKeyboard.some((button) => "copy_text" in button));
    assert.ok(retryKeyboard.every((button) => !("copy_text" in button)));
  });

  it("Cluster fallback preserves the URL buttons, deep-link row, and its thread id", async () => {
    installFetchMock();
    config.telegram.token = "test-token";
    config.telegram.chatIds = ["1001"];
    config.telegram.threads = { runner: undefined, cluster: 22, watchlist: undefined };
    config.telegram.entrybotUsername = "meteoraentrybot";
    queuedResponses = [
      new Response("Bad Request: reply_markup copy_text invalid", { status: 400 }),
      okResponse(),
    ];

    await sendClusterAlert(CLUSTER_BASE);

    assert.equal(calls.length, 2);
    for (const call of calls) assert.equal(call.body.message_thread_id, 22);
    const firstRows = (calls[0]!.body.reply_markup as {
      inline_keyboard: Array<Array<Record<string, unknown>>>;
    }).inline_keyboard;
    const retryRows = (calls[1]!.body.reply_markup as {
      inline_keyboard: Array<Array<Record<string, unknown>>>;
    }).inline_keyboard;
    assert.equal(firstRows.length, 2);
    assert.equal(retryRows.length, 2);
    assert.deepEqual(
      retryRows[0]!.map((button) => button.text),
      ["GMGN", "Meteora"],
    );
    assert.deepEqual(retryRows[1], [
      { text: "🎯 Entry spot:double", url: `https://t.me/meteoraentrybot?start=sd_${MINT}` },
    ]);
    assert.ok(retryRows.flat().every((button) => "url" in button && !("copy_text" in button)));
  });

  it("Runner fallback preserves the deep-link second row, URL buttons, and thread id", async () => {
    installFetchMock();
    config.telegram.token = "test-token";
    config.telegram.chatIds = ["1001"];
    config.telegram.threads = { runner: 11, cluster: undefined, watchlist: undefined };
    config.telegram.entrybotUsername = "meteoraentrybot";
    queuedResponses = [
      new Response("Bad Request: copy_text button unsupported", { status: 400 }),
      okResponse(),
    ];

    await sendAlert(BASE_PAYLOAD);

    assert.equal(calls.length, 2);
    for (const call of calls) assert.equal(call.body.message_thread_id, 11);
    const retryRows = (calls[1]!.body.reply_markup as {
      inline_keyboard: Array<Array<Record<string, unknown>>>;
    }).inline_keyboard;
    assert.equal(retryRows.length, 2);
    assert.deepEqual(
      retryRows[0]!.map((button) => button.text),
      ["GMGN", "Meteora"],
    );
    assert.deepEqual(retryRows[1], [
      { text: "🎯 Entry spot:double", url: `https://t.me/meteoraentrybot?start=sd_${MINT}` },
    ]);
    assert.ok(retryRows.flat().every((button) => "url" in button && !("copy_text" in button)));
  });

  it("returns message_id from the first chat for Cluster OPEN and sends close reply without Entry button", async () => {
    installFetchMock();
    config.telegram.token = "test-token";
    config.telegram.chatIds = ["1001", "1002"];
    config.telegram.threads = { runner: undefined, cluster: 22, watchlist: undefined };
    config.telegram.entrybotUsername = "meteoraentrybot";
    queuedResponses = [okResponse(501), okResponse(502)];

    const openId = await sendClusterAlert(CLUSTER_BASE);
    assert.equal(openId, 501);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((call) => call.body.chat_id),
      ["1001", "1002"],
    );
    assert.ok(calls.every((call) => call.body.message_thread_id === 22));
    const openMarkup = calls[0]!.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string }>>;
    };
    assert.equal(openMarkup.inline_keyboard.length, 2);
    assert.equal(openMarkup.inline_keyboard[1]?.[0]?.text, "🎯 Entry spot:double");

    calls = [];
    config.telegram.chatIds = ["1001"];
    queuedResponses = [okResponse(601)];
    const closePayload: ClusterClosePayload = {
      mint: MINT,
      symbol: "TAPP",
      poolAddress: POOL.address,
      binStep: 100,
      baseFeePct: 1,
      summary: null,
    };
    const closeId = await sendClusterCloseAlert(closePayload, 501);
    assert.equal(closeId, 601);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.body.message_thread_id, 22);
    assert.equal(calls[0]!.body.chat_id, "1001");
    assert.equal("disable_notification" in calls[0]!.body, false);
    assert.deepEqual(calls[0]!.body.reply_parameters, {
      message_id: 501,
      allow_sending_without_reply: true,
    });
    assert.match(String(calls[0]!.body.text), /C5 CLOSE/);
    const closeMarkup = calls[0]!.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; url?: string; copy_text?: { text: string } }>>;
    };
    assert.equal(closeMarkup.inline_keyboard.length, 1);
    assert.deepEqual(
      closeMarkup.inline_keyboard[0]?.map((button) => button.text),
      ["📋 Copy CA", "GMGN", "Meteora"],
    );
    assert.ok(closeMarkup.inline_keyboard.flat().every((button) => !button.text.includes("Entry")));
  });

  it("close-alert copy_text fallback preserves reply_parameters, thread, and URL buttons", async () => {
    installFetchMock();
    config.telegram.token = "test-token";
    config.telegram.chatIds = ["1001"];
    config.telegram.threads = { runner: undefined, cluster: 22, watchlist: undefined };
    config.telegram.entrybotUsername = "meteoraentrybot";
    queuedResponses = [
      new Response("Bad Request: copy_text is not supported", { status: 400 }),
      okResponse(777),
    ];
    const payload: ClusterClosePayload = {
      mint: MINT,
      symbol: "TAPP",
      poolAddress: POOL.address,
      binStep: 100,
      baseFeePct: 1,
      summary: null,
    };

    const id = await sendClusterCloseAlert(payload, 501);
    assert.equal(id, 777);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.body.message_thread_id, 22);
      assert.deepEqual(call.body.reply_parameters, {
        message_id: 501,
        allow_sending_without_reply: true,
      });
    }
    const retryRows = (calls[1]!.body.reply_markup as {
      inline_keyboard: Array<Array<{ text: string; url?: string }>>;
    }).inline_keyboard;
    assert.equal(retryRows.length, 1);
    assert.deepEqual(
      retryRows[0]?.map((button) => button.text),
      ["GMGN", "Meteora"],
    );
    assert.ok(retryRows.flat().every((button) => "url" in button && !button.text.includes("Entry")));
  });

  it("sendTestMessage sends one concise message per configured topic, Watchlist silent", async () => {
    installFetchMock();
    config.telegram.token = "test-token";
    config.telegram.chatIds = ["1001"];
    config.telegram.threads = { runner: 11, cluster: 22, watchlist: 33 };

    await sendTestMessage();
    assert.equal(calls.length, 3);
    assert.deepEqual(
      calls.map((call) => call.body.message_thread_id),
      [11, 22, 33],
    );
    assert.deepEqual(
      calls.map((call) => call.body.disable_notification === true),
      [false, false, true],
    );
    assert.match(String(calls[0]!.body.text), /Topik: <b>Runner<\/b>/);
    assert.match(String(calls[1]!.body.text), /Topik: <b>Cluster #5<\/b>/);
    assert.match(String(calls[2]!.body.text), /Topik: <b>Watchlist<\/b>/);
    assert.ok(calls.every((call) => /gmgn-runner-alert aktif/.test(String(call.body.text))));
  });

  it("sendTestMessage only sends to configured topics, and uses main chat when none configured", async () => {
    installFetchMock();
    config.telegram.token = "test-token";
    config.telegram.chatIds = ["1001"];

    config.telegram.threads = { runner: undefined, cluster: 22, watchlist: undefined };
    await sendTestMessage();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.body.message_thread_id, 22);
    assert.equal("disable_notification" in calls[0]!.body, false);

    calls = [];
    config.telegram.threads = { runner: undefined, cluster: undefined, watchlist: undefined };
    await sendTestMessage();
    assert.equal(calls.length, 1);
    assert.equal("message_thread_id" in calls[0]!.body, false);
    assert.equal("disable_notification" in calls[0]!.body, false);
    assert.match(String(calls[0]!.body.text), /Filter: age ≥/);
  });
});

describe("Telegram config and strat.conf parsing", () => {
  it("has defaults undefined threads, entrybotUsername unset, watchlistSilent=true, and exposes them in summarizeConfig", () => {
    assert.equal(config.telegram.threads.runner, undefined);
    assert.equal(config.telegram.threads.cluster, undefined);
    assert.equal(config.telegram.threads.watchlist, undefined);
    assert.equal(config.telegram.watchlistSilent, true);
    assert.equal(config.telegram.entrybotUsername, undefined);
    assert.equal(config.clusterAlert.closeEnabled, true);
    assert.equal(config.clusterAlert.closeConfirmMin, 3);
    const summary = summarizeConfig();
    assert.equal(summary.telegramThreadRunner, null);
    assert.equal(summary.telegramThreadCluster, null);
    assert.equal(summary.telegramThreadWatchlist, null);
    assert.equal(summary.watchlistSilent, true);
    assert.equal(summary.entrybotUsername, null);
    assert.equal(summary.clusterCloseAlertEnabled, true);
    assert.equal(summary.clusterCloseConfirmMin, 3);
    assert.equal(summary.telegram, "configured");
    assert.equal("token" in summary, false);
  });

  it("parses ENTRYBOT_USERNAME with trim/@ normalization, empty clear, and validation", () => {
    assert.equal(parseEntrybotUsername(undefined), undefined);
    assert.equal(parseEntrybotUsername(""), undefined);
    assert.equal(parseEntrybotUsername("   "), undefined);
    assert.equal(parseEntrybotUsername("@"), undefined);
    assert.equal(parseEntrybotUsername("meteoraentrybot"), "meteoraentrybot");
    assert.equal(parseEntrybotUsername("  @meteoraentrybot  "), "meteoraentrybot");
    assert.equal(parseEntrybotUsername("@Meteora_Entry2"), "Meteora_Entry2");
    for (const bad of ["-bad", "a", "abc", "bot name", "@@meteora", "bot-with-dash", "1botname"]) {
      assert.throws(() => parseEntrybotUsername(bad), /Invalid ENTRYBOT_USERNAME/, bad);
    }
  });

  it("exposes the new telegram fields in FIELDS and parses values from strat.conf", () => {
    config.telegram.threads = { runner: undefined, cluster: undefined, watchlist: undefined };
    config.telegram.watchlistSilent = true;
    config.telegram.entrybotUsername = undefined;
    const telegramKeys = FIELDS.filter((field) => field.group === "telegram").map((field) => field.key);
    for (const key of [
      "TELEGRAM_THREAD_RUNNER",
      "TELEGRAM_THREAD_CLUSTER",
      "TELEGRAM_THREAD_WATCHLIST",
      "WATCHLIST_SILENT",
      "ENTRYBOT_USERNAME",
    ]) {
      assert.ok(telegramKeys.includes(key), `missing ${key}`);
    }

    const result = applyStratText(
      [
        "TELEGRAM_THREAD_RUNNER=123",
        "TELEGRAM_THREAD_CLUSTER=0",
        "TELEGRAM_THREAD_WATCHLIST=",
        "WATCHLIST_SILENT=false",
        "ENTRYBOT_USERNAME= @meteoraentrybot ",
      ].join("\n"),
    );
    assert.deepEqual(result.errors, []);
    assert.equal(config.telegram.threads.runner, 123);
    assert.equal(config.telegram.threads.cluster, undefined);
    assert.equal(config.telegram.threads.watchlist, undefined);
    assert.equal(config.telegram.watchlistSilent, false);
    assert.equal(config.telegram.entrybotUsername, "meteoraentrybot");
    assert.equal(summarizeConfig().entrybotUsername, "meteoraentrybot");
    assert.ok(result.changes.some((change) => change.key === "TELEGRAM_THREAD_RUNNER" && change.to === 123));
    assert.ok(result.changes.some((change) => change.key === "WATCHLIST_SILENT" && change.to === false));
    assert.ok(result.changes.some((change) => change.key === "ENTRYBOT_USERNAME" && change.to === "meteoraentrybot"));
  });

  it("strat.conf can reload/clear ENTRYBOT_USERNAME and rejects invalid usernames", () => {
    config.telegram.entrybotUsername = "meteoraentrybot";
    const cleared = applyStratText("ENTRYBOT_USERNAME=");
    assert.deepEqual(cleared.errors, []);
    assert.equal(config.telegram.entrybotUsername, undefined);
    assert.equal(summarizeConfig().entrybotUsername, null);

    const set = applyStratText("ENTRYBOT_USERNAME=@meteoraentrybot");
    assert.deepEqual(set.errors, []);
    assert.equal(config.telegram.entrybotUsername, "meteoraentrybot");

    const bad = applyStratText("ENTRYBOT_USERNAME=bad name");
    assert.equal(bad.errors.length, 1);
    assert.match(bad.errors[0] ?? "", /ENTRYBOT_USERNAME/);
    assert.equal(config.telegram.entrybotUsername, "meteoraentrybot");

    const field = FIELDS.find((item) => item.key === "ENTRYBOT_USERNAME");
    assert.equal(field?.parse(""), undefined);
    assert.equal(field?.parse(" @meteoraentrybot "), "meteoraentrybot");
    assert.throws(() => field?.parse("bad-name"), /Invalid ENTRYBOT_USERNAME/);
  });

  it("parses and validates CLUSTER_CLOSE_ALERT_ENABLED and CLUSTER_CLOSE_CONFIRM_MIN in strat.conf", () => {
    const clusterKeys = FIELDS.filter((field) => field.group === "cluster").map((field) => field.key);
    assert.ok(clusterKeys.includes("CLUSTER_CLOSE_ALERT_ENABLED"));
    assert.ok(clusterKeys.includes("CLUSTER_CLOSE_CONFIRM_MIN"));

    const applied = applyStratText(
      ["CLUSTER_CLOSE_ALERT_ENABLED=false", "CLUSTER_CLOSE_CONFIRM_MIN=7"].join("\n"),
    );
    assert.deepEqual(applied.errors, []);
    assert.equal(config.clusterAlert.closeEnabled, false);
    assert.equal(config.clusterAlert.closeConfirmMin, 7);
    const summary = summarizeConfig();
    assert.equal(summary.clusterCloseAlertEnabled, false);
    assert.equal(summary.clusterCloseConfirmMin, 7);
    assert.ok(applied.changes.some((change) => change.key === "CLUSTER_CLOSE_ALERT_ENABLED" && change.to === false));
    assert.ok(applied.changes.some((change) => change.key === "CLUSTER_CLOSE_CONFIRM_MIN" && change.to === 7));

    const bad = applyStratText(
      ["CLUSTER_CLOSE_ALERT_ENABLED=maybe", "CLUSTER_CLOSE_CONFIRM_MIN=61"].join("\n"),
    );
    assert.equal(bad.errors.length, 2);
    assert.equal(config.clusterAlert.closeEnabled, false);
    assert.equal(config.clusterAlert.closeConfirmMin, 7);
  });

  it("clears thread ids with 0/empty and rejects negative, fractional, or non-boolean values", () => {
    config.telegram.threads = { runner: 123, cluster: 22, watchlist: 33 };
    config.telegram.watchlistSilent = false;
    const cleared = applyStratText(
      [
        "TELEGRAM_THREAD_RUNNER=0",
        "TELEGRAM_THREAD_CLUSTER=",
        "TELEGRAM_THREAD_WATCHLIST=456",
        "WATCHLIST_SILENT=true",
      ].join("\n"),
    );
    assert.deepEqual(cleared.errors, []);
    assert.equal(config.telegram.threads.runner, undefined);
    assert.equal(config.telegram.threads.cluster, undefined);
    assert.equal(config.telegram.threads.watchlist, 456);
    assert.equal(config.telegram.watchlistSilent, true);

    const bad = applyStratText(
      [
        "TELEGRAM_THREAD_RUNNER=-5",
        "TELEGRAM_THREAD_CLUSTER=1.5",
        "TELEGRAM_THREAD_WATCHLIST=abc",
        "WATCHLIST_SILENT=maybe",
      ].join("\n"),
    );
    assert.equal(bad.errors.length, 4);
    assert.equal(config.telegram.threads.runner, undefined);
    assert.equal(config.telegram.threads.cluster, undefined);
    assert.equal(config.telegram.threads.watchlist, 456);
    assert.equal(config.telegram.watchlistSilent, true);

    const runnerField = FIELDS.find((field) => field.key === "TELEGRAM_THREAD_RUNNER");
    assert.equal(runnerField?.parse(""), undefined);
    assert.equal(runnerField?.parse("0"), undefined);
    assert.equal(runnerField?.parse("789"), 789);
    assert.throws(() => runnerField?.parse("-1"), /positive whole number/);
  });

  it("parses and validates CLUSTER_BOARD_ENABLED and CLUSTER_BOARD_INTERVAL_MIN in strat.conf", () => {
    assert.equal(config.clusterAlert.boardEnabled, true);
    assert.equal(config.clusterAlert.boardIntervalMin, 60);
    assert.equal(summarizeConfig().clusterBoardEnabled, true);
    assert.equal(summarizeConfig().clusterBoardIntervalMin, 60);
    const clusterKeys = FIELDS.filter((field) => field.group === "cluster").map((field) => field.key);
    assert.ok(clusterKeys.includes("CLUSTER_BOARD_ENABLED"));
    assert.ok(clusterKeys.includes("CLUSTER_BOARD_INTERVAL_MIN"));

    const applied = applyStratText(
      ["CLUSTER_BOARD_ENABLED=false", "CLUSTER_BOARD_INTERVAL_MIN=15"].join("\n"),
    );
    assert.deepEqual(applied.errors, []);
    assert.equal(config.clusterAlert.boardEnabled, false);
    assert.equal(config.clusterAlert.boardIntervalMin, 15);
    assert.equal(summarizeConfig().clusterBoardEnabled, false);
    assert.equal(summarizeConfig().clusterBoardIntervalMin, 15);
    assert.ok(applied.changes.some((change) => change.key === "CLUSTER_BOARD_ENABLED" && change.to === false));
    assert.ok(applied.changes.some((change) => change.key === "CLUSTER_BOARD_INTERVAL_MIN" && change.to === 15));

    const bad = applyStratText(
      [
        "CLUSTER_BOARD_ENABLED=maybe",
        "CLUSTER_BOARD_INTERVAL_MIN=4",
        "CLUSTER_BOARD_INTERVAL_MIN=1441",
        "CLUSTER_BOARD_INTERVAL_MIN=7.5",
      ].join("\n"),
    );
    assert.equal(bad.errors.length, 4);
    assert.equal(config.clusterAlert.boardEnabled, false);
    assert.equal(config.clusterAlert.boardIntervalMin, 15);
  });
});

describe("Cluster board edit-in-place (upsert)", () => {
  function errorResponse(status: number, description: string): Response {
    return new Response(JSON.stringify({ ok: false, error_code: status, description }), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function memoryBoardStore(initial?: ClusterBoardState) {
    let state = initial;
    return {
      get: () => state,
      upsert: (next: ClusterBoardState) => {
        state = next;
      },
      current: () => state,
    };
  }

  it("sends a silent sendMessage with message_thread_id when no message_id is stored yet", async () => {
    installFetchMock();
    const store = memoryBoardStore();
    const nowMs = 1_700_000_000_000;
    queuedResponses = [okResponse(901)];

    const state = await upsertClusterOpenBoardForChat("1001", "💓 <b>board</b>", {
      store,
      threadId: 7,
      nowMs,
    });

    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.url.endsWith("/sendMessage"));
    assert.equal(calls[0]!.body.chat_id, "1001");
    assert.equal(calls[0]!.body.message_thread_id, 7);
    assert.equal(calls[0]!.body.disable_notification, true);
    assert.equal(calls[0]!.body.parse_mode, "HTML");
    assert.equal(calls[0]!.body.disable_web_page_preview, true);
    assert.equal(calls[0]!.body.text, "💓 <b>board</b>");
    assert.deepEqual(state, { chatId: "1001", threadId: 7, messageId: 901, updatedAtMs: nowMs });
    assert.deepEqual(store.current(), state);
  });

  it("edits in place with editMessageText when message_id and thread_id match", async () => {
    installFetchMock();
    const store = memoryBoardStore({
      chatId: "1001",
      threadId: 7,
      messageId: 901,
      updatedAtMs: 1_000,
    });
    const nowMs = 1_700_000_060_000;
    queuedResponses = [okResponse()];

    const state = await upsertClusterOpenBoardForChat("1001", "new board text", {
      store,
      threadId: 7,
      nowMs,
    });

    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.url.endsWith("/editMessageText"));
    assert.deepEqual(calls[0]!.body, {
      chat_id: "1001",
      message_id: 901,
      text: "new board text",
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
    assert.deepEqual(state, { chatId: "1001", threadId: 7, messageId: 901, updatedAtMs: nowMs });
    assert.ok(calls.every((call) => !call.url.endsWith("/pinChatMessage")));
  });

  it("sends a new silent message and overwrites message_id when the configured thread changed", async () => {
    installFetchMock();
    const store = memoryBoardStore({
      chatId: "1001",
      threadId: 7,
      messageId: 901,
      updatedAtMs: 1_000,
    });
    const nowMs = 1_700_000_120_000;
    queuedResponses = [okResponse(902)];

    const state = await upsertClusterOpenBoardForChat("1001", "moved thread", {
      store,
      threadId: 8,
      nowMs,
    });

    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.url.endsWith("/sendMessage"));
    assert.equal(calls[0]!.body.message_thread_id, 8);
    assert.equal(calls[0]!.body.disable_notification, true);
    assert.deepEqual(state, { chatId: "1001", threadId: 8, messageId: 902, updatedAtMs: nowMs });
    assert.deepEqual(store.current(), state);
  });

  it("treats 'message is not modified' as success without resending and refreshes updated_at_ms", async () => {
    installFetchMock();
    const store = memoryBoardStore({
      chatId: "1001",
      threadId: 7,
      messageId: 901,
      updatedAtMs: 1_000,
    });
    const nowMs = 1_700_000_180_000;
    queuedResponses = [
      errorResponse(
        400,
        "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
      ),
    ];

    const state = await upsertClusterOpenBoardForChat("1001", "same text", {
      store,
      threadId: 7,
      nowMs,
    });

    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.url.endsWith("/editMessageText"));
    assert.deepEqual(state, { chatId: "1001", threadId: 7, messageId: 901, updatedAtMs: nowMs });
    assert.deepEqual(store.current(), state);
  });

  it("falls back to a new silent sendMessage when the old message is gone or cannot be edited", async () => {
    const descriptions = [
      "Bad Request: message to edit not found",
      "Bad Request: MESSAGE_ID_INVALID",
      "Bad Request: message can't be edited",
    ];
    for (const description of descriptions) {
      installFetchMock();
      const store = memoryBoardStore({
        chatId: "1001",
        threadId: 7,
        messageId: 901,
        updatedAtMs: 1_000,
      });
      const nowMs = 1_700_000_240_000;
      queuedResponses = [errorResponse(400, description), okResponse(903)];

      const state = await upsertClusterOpenBoardForChat("1001", "fallback board", {
        store,
        threadId: 7,
        nowMs,
      });

      assert.equal(calls.length, 2, description);
      assert.ok(calls[0]!.url.endsWith("/editMessageText"));
      assert.ok(calls[1]!.url.endsWith("/sendMessage"));
      assert.equal(calls[1]!.body.chat_id, "1001");
      assert.equal(calls[1]!.body.message_thread_id, 7);
      assert.equal(calls[1]!.body.disable_notification, true);
      assert.equal(calls[1]!.body.text, "fallback board");
      assert.deepEqual(state, { chatId: "1001", threadId: 7, messageId: 903, updatedAtMs: nowMs });
      assert.deepEqual(store.current(), state);
    }
  });

  it("throws on 5xx/429 without sending a duplicate or touching the stored message_id", async () => {
    for (const status of [500, 502, 429]) {
      installFetchMock();
      const original: ClusterBoardState = {
        chatId: "1001",
        threadId: 7,
        messageId: 901,
        updatedAtMs: 1_000,
      };
      const store = memoryBoardStore(original);
      queuedResponses = [errorResponse(status, `Error ${status}`)];

      await assert.rejects(
        upsertClusterOpenBoardForChat("1001", "retry later", {
          store,
          threadId: 7,
          nowMs: 1_700_000_300_000,
        }),
        new RegExp(`Telegram HTTP ${status}`),
      );

      assert.equal(calls.length, 1);
      assert.ok(calls[0]!.url.endsWith("/editMessageText"));
      assert.deepEqual(store.current(), original);
    }
  });

  it("throws on network error without sending a duplicate or touching the stored message_id", async () => {
    calls = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url: String(input), body });
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const original: ClusterBoardState = {
      chatId: "1001",
      threadId: 7,
      messageId: 901,
      updatedAtMs: 1_000,
    };
    const store = memoryBoardStore(original);

    await assert.rejects(
      upsertClusterOpenBoardForChat("1001", "network down", {
        store,
        threadId: 7,
        nowMs: 1_700_000_360_000,
      }),
      /fetch failed/,
    );

    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.url.endsWith("/editMessageText"));
    assert.deepEqual(store.current(), original);
  });

  it("persists via SQLite store: first call sends, second call edits the same message", async () => {
    installFetchMock();
    config.telegram.token = "test-token";
    config.telegram.chatIds = ["1001"];
    config.telegram.threads = { runner: undefined, cluster: 7, watchlist: undefined };
    db.deleteClusterBoardState("1001");

    queuedResponses = [okResponse(950)];
    await upsertClusterOpenBoard("first board");
    const first = db.getClusterBoardState("1001");
    assert.equal(first?.messageId, 950);
    assert.equal(first?.threadId, 7);
    assert.ok((first?.updatedAtMs ?? 0) > 0);
    assert.ok(calls[0]!.url.endsWith("/sendMessage"));
    assert.equal(calls[0]!.body.disable_notification, true);
    assert.equal(calls[0]!.body.message_thread_id, 7);

    queuedResponses = [okResponse()];
    await new Promise((resolve) => setTimeout(resolve, 2));
    await upsertClusterOpenBoard("second board");
    const second = db.getClusterBoardState("1001");
    assert.equal(second?.messageId, 950);
    assert.equal(calls.length, 2);
    assert.ok(calls[1]!.url.endsWith("/editMessageText"));
    assert.equal(calls[1]!.body.message_id, 950);
    assert.equal(calls[1]!.body.text, "second board");
    assert.ok((second?.updatedAtMs ?? 0) >= (first?.updatedAtMs ?? 0));
    assert.ok(calls.every((call) => !call.url.endsWith("/pinChatMessage")));
  });

  it("refuses to send when token/chat is not configured", async () => {
    installFetchMock();
    config.telegram.token = "";
    config.telegram.chatIds = ["1001"];
    await assert.rejects(upsertClusterOpenBoard("no token"), /is not configured/);
    assert.equal(calls.length, 0);

    config.telegram.token = "test-token";
    config.telegram.chatIds = [];
    await assert.rejects(upsertClusterOpenBoard("no chat"), /is not configured/);
    assert.equal(calls.length, 0);
  });
});
