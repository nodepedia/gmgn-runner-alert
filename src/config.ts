import "dotenv/config";
import { isSupertrendTimeframe, SUPERTREND_TIMEFRAMES } from "./supertrend.js";

export type ReportMode = "digest" | "individual";
export type SupertrendOnError = "skip" | "allow";
export type SupertrendSource = "meteora" | "gmgn";

function num(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid number for ${key}: ${raw}`);
  }
  return parsed;
}

function bool(key: string, fallback = false): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

/** Optional Telegram Forum topic id: empty or 0 = undefined, positive integer only. */
function optionalPositiveInt(key: string): number | undefined {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${key}: ${raw} (positive whole number or 0)`);
  }
  return parsed > 0 ? parsed : undefined;
}

const TELEGRAM_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

/** ENTRYBOT_USERNAME: trim, strip leading @, empty = undefined; validate Telegram username. */
export function parseEntrybotUsername(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  const username = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (!username) return undefined;
  if (!TELEGRAM_USERNAME_PATTERN.test(username)) {
    throw new Error(
      `Invalid ENTRYBOT_USERNAME: ${raw} (4..32 chars, letters/digits/underscore, start with letter)`,
    );
  }
  return username;
}

function intInRange(key: string, fallback: number, min: number, max: number): number {
  const value = num(key, fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${key}: ${value} (whole number ${min}..${max})`);
  }
  return value;
}

function floatInRange(key: string, fallback: number, min: number, max: number): number {
  const value = num(key, fallback);
  if (value < min || value > max) {
    throw new Error(`Invalid ${key}: ${value} (${min}..${max})`);
  }
  return value;
}

function supertrendTimeframe(): string {
  const raw = process.env.SUPERTREND_TIMEFRAME?.trim();
  if (!raw) return "5m";
  if (!isSupertrendTimeframe(raw)) {
    throw new Error(
      `Invalid SUPERTREND_TIMEFRAME: ${raw} (use ${SUPERTREND_TIMEFRAMES.join(", ")})`,
    );
  }
  return raw;
}

function supertrendOnError(): SupertrendOnError {
  const raw = process.env.SUPERTREND_ON_ERROR?.trim().toLowerCase();
  if (!raw) return "skip";
  if (raw === "skip" || raw === "allow") return raw;
  throw new Error(`Invalid SUPERTREND_ON_ERROR: ${raw} (use skip or allow)`);
}

function supertrendSource(): SupertrendSource {
  const raw = process.env.SUPERTREND_SOURCE?.trim().toLowerCase();
  if (!raw) return "meteora";
  if (raw === "meteora" || raw === "gmgn") return raw;
  throw new Error(`Invalid SUPERTREND_SOURCE: ${raw} (use meteora or gmgn)`);
}

const apiKey = process.env.GMGN_API_KEY?.trim() ?? "";
if (!apiKey) {
  throw new Error("GMGN_API_KEY is required. Copy .env.example to .env and fill it in.");
}

const chatIds = (process.env.TELEGRAM_CHAT_ID ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const cooldownMinutes = num("COOLDOWN_MINUTES", 60);

/**
 * Every field is intentionally mutable: src/strat.ts re-applies strat.conf at
 * runtime, so editing that file changes behaviour without a redeploy.
 * Values loaded here are the defaults (.env or built-in).
 */
export const config = {
  gmgn: {
    apiKey,
    baseUrl: process.env.GMGN_BASE_URL ?? "https://openapi.gmgn.ai",
    /**
     * Measured on the production VPS: the IP bucket holds ~5 units and refills
     * at roughly 1 unit per second, so anything above 1 request/second drains
     * it and earns a 30s ban. One request in flight, 1000ms apart, ran 4 cold
     * cycles back to back (84 requests) with zero 429s.
     */
    minGapMs: num("GMGN_MIN_GAP_MS", 1_000),
    maxGapMs: num("GMGN_MAX_GAP_MS", 5_000),
    /** market/rank is heavy (weight ~3) and drains the bucket; let it refill. */
    rankSettleMs: num("GMGN_RANK_SETTLE_MS", 800),
  },
  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "",
    chatIds,
    /** Optional Forum topic ids; undefined = kirim ke chat utama tanpa message_thread_id. */
    threads: {
      runner: optionalPositiveInt("TELEGRAM_THREAD_RUNNER"),
      cluster: optionalPositiveInt("TELEGRAM_THREAD_CLUSTER"),
      watchlist: optionalPositiveInt("TELEGRAM_THREAD_WATCHLIST"),
    },
    watchlistSilent: bool("WATCHLIST_SILENT", true),
    /** Bot entry untuk tombol deep-link 🎯 Entry spot:double; undefined = tombol disembunyikan. */
    entrybotUsername: parseEntrybotUsername(process.env.ENTRYBOT_USERNAME),
  },
  scan: {
    interval: process.env.TRENDING_INTERVAL ?? "5m",
    limit: num("TRENDING_LIMIT", 100),
    orderBy: process.env.TRENDING_ORDER_BY ?? "volume",
    pollMs: num("POLL_INTERVAL_MS", 30_000),
    minAgeHours: num("MIN_AGE_HOURS", 12),
    minMarketCap: num("MIN_MARKET_CAP", 750_000),
    minTotalFeeSol: num("MIN_TOTAL_FEE_SOL", 30),
    /** price.volume_5m from token/info; runner threshold; 0 = every token runs. */
    minVol5mUsd: num("MIN_VOL5M_USD", 20_000),
    /** Floor for the watchlist; below this the token is dropped entirely. */
    minWatchlistVol5mUsd: num("MIN_WATCHLIST_VOL5M_USD", 5_000),
    /** Single eligible Meteora DLMM Token/SOL pool TVL (USD); 0 disables. */
    minTvlUsd: num("MIN_TVL_USD", 20_000),
    /** Minimum bin_step on the DLMM Token/SOL pool; 0 disables. */
    minDlmmBinStep: intInRange("MIN_DLMM_BIN_STEP", 80, 0, 1_000),
    /** Minimum 30m Fee/TVL (%) on the DLMM Token/SOL pool; 0 disables. */
    minDlmmFeeTvl30mPct: floatInRange("MIN_DLMM_FEE_TVL_30M_PCT", 0.03, 0, 1_000),
    /** Minimum unique traders (30m) on the DLMM pool; 0 disables. */
    minDlmmTraders30m: intInRange("MIN_DLMM_TRADERS_30M", 10, 0, 100_000),
    /** Maximum top-10 holders (%) from discovery; 0 disables (warn > 35%). */
    maxTop10HoldersPct: floatInRange("MAX_TOP10_HOLDERS_PCT", 45, 0, 100),
    /** Runner cooldown; the watchlist deliberately ignores it. */
    cooldownMinutes,
    cooldownMs: cooldownMinutes * 60_000,
    athTolerance: num("ATH_TOLERANCE", 0.98),
    /** token/info holds total_fee + volume_5m; one fetch per cycle is enough. */
    infoCacheMs: num("INFO_CACHE_MS", 55_000),
    /** token/security barely changes; keep it for an hour. */
    securityCacheMs: num("SECURITY_CACHE_MS", 3_600_000),
    /** Meteora pool, discovery 30m, and pullback 24h cache TTL. */
    meteoraCacheMs: num("METEORA_CACHE_MS", 180_000),
    maxCandidatesPerCycle: num("MAX_CANDIDATES_PER_CYCLE", 35),
  },
  smartLp: {
    enabled: bool("SMART_LP_ENABLED", true),
    refreshMs: intInRange("SMART_LP_REFRESH_MS", 240_000, 60_000, 3_600_000),
    /** 0 = badge & sort only; 1..3 = require minimum independent A/B/C groups. */
    minGroups: intInRange("SMART_LP_MIN_GROUPS", 0, 0, 3),
  },
  /** Cluster #5 (6 wallet C5:) read-only new LP open alert. */
  clusterAlert: {
    enabled: bool("CLUSTER_ALERT_ENABLED", true),
    minWallets: intInRange("CLUSTER_ALERT_MIN_WALLETS", 2, 2, 6),
    windowMin: intInRange("CLUSTER_ALERT_WINDOW_MIN", 60, 5, 1_440),
    cooldownMin: intInRange("CLUSTER_ALERT_COOLDOWN_MIN", 240, 5, 10_080),
    maxTop10Pct: floatInRange("CLUSTER_ALERT_MAX_TOP10_PCT", 45, 1, 100),
    refreshMs: intInRange("CLUSTER_ALERT_REFRESH_MS", 90_000, 30_000, 600_000),
    /** Cluster #5 close alert (ringkasan PnL SOL saat semua wallet C5 keluar). */
    closeEnabled: bool("CLUSTER_CLOSE_ALERT_ENABLED", true),
    closeConfirmMin: intInRange("CLUSTER_CLOSE_CONFIRM_MIN", 3, 1, 60),
    /** Cluster #5 Open Live Board (1 pesan diedit di tempat, unrealized SOL). */
    boardEnabled: bool("CLUSTER_BOARD_ENABLED", true),
    boardIntervalMin: intInRange("CLUSTER_BOARD_INTERVAL_MIN", 60, 5, 1_440),
  },
  report: {
    /** digest = one message per cycle, individual = one message per token. */
    mode: (process.env.REPORT_MODE ?? "digest").trim().toLowerCase() === "individual"
      ? ("individual" as const)
      : ("digest" as const),
    /** Watchlist digest cadence; 0 = flush it every cycle. */
    windowMinutes: num("REPORT_WINDOW_MINUTES", 30),
    /** Max tokens per watchlist message (runner alerts are never capped). */
    watchlistMax: num("WATCHLIST_MAX", 15),
    timezone: process.env.REPORT_TIMEZONE ?? "Asia/Jakarta",
    tzLabel: process.env.REPORT_TZ_LABEL ?? "WIB",
  },
  /**
   * Runner trend gate. Default candles are Meteora DLMM OHLCV for the
   * highest-efficiency eligible DLMM Token/SOL pool. GMGN
   * `/v1/market/token_kline` is used only when source is `gmgn` or
   * `SUPERTREND_FALLBACK_GMGN` is on.
   */
  supertrend: {
    enabled: bool("SUPERTREND_ENABLED", true),
    source: supertrendSource(),
    /** When Meteora has no DLMM pool or the OHLCV call fails, spend a GMGN kline. */
    fallbackGmgn: bool("SUPERTREND_FALLBACK_GMGN", false),
    period: intInRange("SUPERTREND_PERIOD", 10, 1, 200),
    multiplier: floatInRange("SUPERTREND_MULTIPLIER", 3, 0.1, 100),
    timeframe: supertrendTimeframe(),
    /** Closed candles requested. 60 stays inside two Meteora chunks of 50. */
    candles: intInRange("SUPERTREND_CANDLES", 60, 10, 500),
    /** skip = don't alert when candles fail; allow = send the runner anyway. */
    onError: supertrendOnError(),
    /** Off: the watchlist ignores Supertrend. On: same bullish gate as runners. */
    watchlist: bool("SUPERTREND_WATCHLIST", false),
    /**
     * Upper bound on how long a closed-candle snapshot is reused. The effective
     * TTL is also capped to the next bar close. 0 disables the cache.
     */
    cacheMs: intInRange("SUPERTREND_CACHE_MS", 240_000, 0, 3_600_000),
  },
  dbPath: process.env.DB_PATH ?? "data/bot.db",
  dryRun: bool("DRY_RUN", false),
};

export function summarizeConfig() {
  return {
    gmgnBaseUrl: config.gmgn.baseUrl,
    gmgnApiKey: `${config.gmgn.apiKey.slice(0, 6)}…`,
    gmgnGapMs: config.gmgn.minGapMs,
    gmgnRankSettleMs: config.gmgn.rankSettleMs,
    telegram: config.telegram.token ? "configured" : "MISSING",
    chatIds: config.telegram.chatIds.length > 0 ? config.telegram.chatIds : "MISSING",
    telegramThreadRunner: config.telegram.threads.runner ?? null,
    telegramThreadCluster: config.telegram.threads.cluster ?? null,
    telegramThreadWatchlist: config.telegram.threads.watchlist ?? null,
    watchlistSilent: config.telegram.watchlistSilent,
    entrybotUsername: config.telegram.entrybotUsername ?? null,
    interval: config.scan.interval,
    limit: config.scan.limit,
    minAgeHours: config.scan.minAgeHours,
    minMarketCap: config.scan.minMarketCap,
    minTotalFeeSol: config.scan.minTotalFeeSol,
    minVol5mUsd: config.scan.minVol5mUsd,
    minWatchlistVol5mUsd: config.scan.minWatchlistVol5mUsd,
    minTvlUsd: config.scan.minTvlUsd,
    minDlmmBinStep: config.scan.minDlmmBinStep,
    minDlmmFeeTvl30mPct: config.scan.minDlmmFeeTvl30mPct,
    minDlmmTraders30m: config.scan.minDlmmTraders30m,
    maxTop10HoldersPct: config.scan.maxTop10HoldersPct,
    smartLpEnabled: config.smartLp.enabled,
    smartLpRefreshMs: config.smartLp.refreshMs,
    smartLpMinGroups: config.smartLp.minGroups,
    clusterAlertEnabled: config.clusterAlert.enabled,
    clusterAlertMinWallets: config.clusterAlert.minWallets,
    clusterAlertWindowMin: config.clusterAlert.windowMin,
    clusterAlertCooldownMin: config.clusterAlert.cooldownMin,
    clusterAlertMaxTop10Pct: config.clusterAlert.maxTop10Pct,
    clusterAlertRefreshMs: config.clusterAlert.refreshMs,
    clusterCloseAlertEnabled: config.clusterAlert.closeEnabled,
    clusterCloseConfirmMin: config.clusterAlert.closeConfirmMin,
    clusterBoardEnabled: config.clusterAlert.boardEnabled,
    clusterBoardIntervalMin: config.clusterAlert.boardIntervalMin,
    cooldownMinutes: config.scan.cooldownMinutes,
    athTolerance: config.scan.athTolerance,
    infoCacheMs: config.scan.infoCacheMs,
    securityCacheMs: config.scan.securityCacheMs,
    meteoraCacheMs: config.scan.meteoraCacheMs,
    maxCandidatesPerCycle: config.scan.maxCandidatesPerCycle,
    pollMs: config.scan.pollMs,
    reportMode: config.report.mode,
    reportWindowMinutes: config.report.windowMinutes,
    watchlistMax: config.report.watchlistMax,
    reportTimezone: config.report.timezone,
    dryRun: config.dryRun,
    supertrend: config.supertrend.enabled,
    supertrendSource: config.supertrend.source,
    supertrendFallbackGmgn: config.supertrend.fallbackGmgn,
    supertrendPeriod: config.supertrend.period,
    supertrendMultiplier: config.supertrend.multiplier,
    supertrendTimeframe: config.supertrend.timeframe,
    supertrendCandles: config.supertrend.candles,
    supertrendOnError: config.supertrend.onError,
    supertrendWatchlist: config.supertrend.watchlist,
    supertrendCacheMs: config.supertrend.cacheMs,
  };
}