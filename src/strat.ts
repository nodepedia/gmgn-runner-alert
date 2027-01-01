import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  config,
  parseEntrybotUsername,
  type SupertrendOnError,
  type SupertrendSource,
} from "./config.js";
import { pacer } from "./gmgn.js";
import { log } from "./logger.js";
import { meteoraTimeframe } from "./ohlcv.js";
import { SUPERTREND_TIMEFRAMES } from "./supertrend.js";

type Value = string | number | boolean | string[] | undefined;

export interface FieldSpec {
  key: string;
  group:
    | "gmgn"
    | "telegram"
    | "filter"
    | "smartlp"
    | "cluster"
    | "runtime"
    | "cache"
    | "supertrend"
    | "report";
  label: string;
  secret?: boolean;
  /** Applied in memory but only takes effect after a restart. */
  restartOnly?: boolean;
  read: () => Value;
  parse: (raw: string) => Value;
  write: (value: Value) => void;
}

interface NumberOptions {
  min?: number;
  max?: number;
  integer?: boolean;
  restartOnly?: boolean;
}

function numberField(
  key: string,
  group: FieldSpec["group"],
  label: string,
  read: () => number,
  write: (value: number) => void,
  options: NumberOptions = {},
): FieldSpec {
  return {
    key,
    group,
    label,
    restartOnly: options.restartOnly,
    read,
    write: (value) => write(value as number),
    parse: (raw) => {
      const trimmed = raw.trim();
      if (trimmed === "") throw new Error("value is empty");
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) throw new Error(`"${raw}" is not a number`);
      if (options.integer && !Number.isInteger(parsed)) {
        throw new Error(`"${raw}" must be a whole number`);
      }
      if (options.min !== undefined && parsed < options.min) {
        throw new Error(`${parsed} is below the minimum ${options.min}`);
      }
      if (options.max !== undefined && parsed > options.max) {
        throw new Error(`${parsed} is above the maximum ${options.max}`);
      }
      return parsed;
    },
  };
}

function boolField(
  key: string,
  group: FieldSpec["group"],
  label: string,
  read: () => boolean,
  write: (value: boolean) => void,
): FieldSpec {
  return {
    key,
    group,
    label,
    read,
    write: (value) => write(value as boolean),
    parse: (raw) => {
      const value = raw.trim().toLowerCase();
      if (["1", "true", "yes", "on"].includes(value)) return true;
      if (["0", "false", "no", "off"].includes(value)) return false;
      throw new Error(`"${raw}" is not a boolean (use true/false)`);
    },
  };
}

function optionalThreadField(
  key: string,
  group: FieldSpec["group"],
  label: string,
  read: () => number | undefined,
  write: (value: number | undefined) => void,
): FieldSpec {
  return {
    key,
    group,
    label,
    read,
    write: (value) => write(value as number | undefined),
    parse: (raw) => {
      const value = raw.trim();
      if (value === "") return undefined;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`"${raw}" must be a positive whole number or 0`);
      }
      return parsed > 0 ? parsed : undefined;
    },
  };
}

function optionalUsernameField(
  key: string,
  group: FieldSpec["group"],
  label: string,
  read: () => string | undefined,
  write: (value: string | undefined) => void,
): FieldSpec {
  return {
    key,
    group,
    label,
    read,
    write: (value) => write(value as string | undefined),
    parse: (raw) => parseEntrybotUsername(raw),
  };
}

function textField(
  key: string,
  group: FieldSpec["group"],
  label: string,
  read: () => string,
  write: (value: string) => void,
  options: { secret?: boolean; restartOnly?: boolean; maxLength?: number; pattern?: RegExp } = {},
): FieldSpec {
  return {
    key,
    group,
    label,
    secret: options.secret,
    restartOnly: options.restartOnly,
    read,
    write: (value) => write(value as string),
    parse: (raw) => {
      const value = raw.trim();
      if (value === "") throw new Error("value is empty");
      if (options.maxLength !== undefined && value.length > options.maxLength) {
        throw new Error(`longer than ${options.maxLength} characters`);
      }
      if (options.pattern && !options.pattern.test(value)) {
        throw new Error(`"${value}" has an invalid format`);
      }
      return value;
    },
  };
}

function listField(
  key: string,
  group: FieldSpec["group"],
  label: string,
  read: () => string[],
  write: (value: string[]) => void,
  options: { secret?: boolean; pattern?: RegExp } = {},
): FieldSpec {
  return {
    key,
    group,
    label,
    secret: options.secret,
    read: () => [...read()],
    write: (value) => write(value as string[]),
    parse: (raw) => {
      const values = raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (values.length === 0) throw new Error("no chat id given");
      if (options.pattern) {
        const bad = values.find((item) => !options.pattern!.test(item));
        if (bad) throw new Error(`"${bad}" has an invalid format`);
      }
      return values;
    },
  };
}

const TRENDING_INTERVALS = ["1m", "5m", "1h", "6h", "24h"];
const TRENDING_INTERVAL_PATTERN = new RegExp(`^(${TRENDING_INTERVALS.join("|")})$`);
const SUPERTREND_TIMEFRAME_PATTERN = new RegExp(`^(${SUPERTREND_TIMEFRAMES.join("|")})$`);

export const FIELDS: FieldSpec[] = [
  // --- GMGN / pacing -------------------------------------------------------
  textField(
    "GMGN_BASE_URL",
    "gmgn",
    "API base URL",
    () => config.gmgn.baseUrl,
    (value) => {
      config.gmgn.baseUrl = value;
    },
    { pattern: /^https?:\/\// },
  ),
  textField(
    "GMGN_API_KEY",
    "gmgn",
    "API key (secret)",
    () => config.gmgn.apiKey,
    (value) => {
      config.gmgn.apiKey = value;
    },
    { secret: true },
  ),
  numberField(
    "GMGN_MIN_GAP_MS",
    "gmgn",
    "gap between requests",
    () => config.gmgn.minGapMs,
    (value) => {
      config.gmgn.minGapMs = value;
    },
    { integer: true, min: 250, max: 60_000 },
  ),
  numberField(
    "GMGN_MAX_GAP_MS",
    "gmgn",
    "max gap after a 429",
    () => config.gmgn.maxGapMs,
    (value) => {
      config.gmgn.maxGapMs = value;
    },
    { integer: true, min: 500, max: 120_000 },
  ),
  numberField(
    "GMGN_RANK_SETTLE_MS",
    "gmgn",
    "pause after market/rank",
    () => config.gmgn.rankSettleMs,
    (value) => {
      config.gmgn.rankSettleMs = value;
    },
    { integer: true, min: 0, max: 30_000 },
  ),

  // --- Telegram ------------------------------------------------------------
  textField(
    "TELEGRAM_BOT_TOKEN",
    "telegram",
    "bot token (secret)",
    () => config.telegram.token,
    (value) => {
      config.telegram.token = value;
    },
    { secret: true },
  ),
  listField(
    "TELEGRAM_CHAT_ID",
    "telegram",
    "chat ids, comma separated",
    () => config.telegram.chatIds,
    (value) => {
      config.telegram.chatIds = value;
    },
    { secret: true, pattern: /^-?\d+$/ },
  ),
  optionalThreadField(
    "TELEGRAM_THREAD_RUNNER",
    "telegram",
    "Forum topic id Runner (0/kosong=chat utama)",
    () => config.telegram.threads.runner,
    (value) => {
      config.telegram.threads.runner = value;
    },
  ),
  optionalThreadField(
    "TELEGRAM_THREAD_CLUSTER",
    "telegram",
    "Forum topic id Cluster #5 (0/kosong=chat utama)",
    () => config.telegram.threads.cluster,
    (value) => {
      config.telegram.threads.cluster = value;
    },
  ),
  optionalThreadField(
    "TELEGRAM_THREAD_WATCHLIST",
    "telegram",
    "Forum topic id Watchlist (0/kosong=chat utama)",
    () => config.telegram.threads.watchlist,
    (value) => {
      config.telegram.threads.watchlist = value;
    },
  ),
  boolField(
    "WATCHLIST_SILENT",
    "telegram",
    "send watchlist without notification sound",
    () => config.telegram.watchlistSilent,
    (value) => {
      config.telegram.watchlistSilent = value;
    },
  ),
  optionalUsernameField(
    "ENTRYBOT_USERNAME",
    "telegram",
    "username bot entry deep-link (kosong=nonaktif)",
    () => config.telegram.entrybotUsername,
    (value) => {
      config.telegram.entrybotUsername = value;
    },
  ),

  // --- Trending source -----------------------------------------------------
  textField(
    "TRENDING_INTERVAL",
    "filter",
    "GMGN interval (1m/5m/1h/6h/24h)",
    () => config.scan.interval,
    (value) => {
      config.scan.interval = value;
    },
    { pattern: TRENDING_INTERVAL_PATTERN, maxLength: 4 },
  ),
  numberField(
    "TRENDING_LIMIT",
    "filter",
    "trending rows fetched",
    () => config.scan.limit,
    (value) => {
      config.scan.limit = value;
    },
    { integer: true, min: 1, max: 100 },
  ),
  textField(
    "TRENDING_ORDER_BY",
    "filter",
    "sort field",
    () => config.scan.orderBy,
    (value) => {
      config.scan.orderBy = value;
    },
    { pattern: /^[a-z_]+$/, maxLength: 32 },
  ),

  // --- Filters -------------------------------------------------------------
  numberField(
    "MIN_AGE_HOURS",
    "filter",
    "minimum token age",
    () => config.scan.minAgeHours,
    (value) => {
      config.scan.minAgeHours = value;
    },
    { min: 0, max: 8_760 },
  ),
  numberField(
    "MIN_MARKET_CAP",
    "filter",
    "minimum market cap (USD)",
    () => config.scan.minMarketCap,
    (value) => {
      config.scan.minMarketCap = value;
    },
    { min: 0, max: 1e12 },
  ),
  numberField(
    "MIN_TOTAL_FEE_SOL",
    "filter",
    "minimum total fees (SOL)",
    () => config.scan.minTotalFeeSol,
    (value) => {
      config.scan.minTotalFeeSol = value;
    },
    { min: 0, max: 1e7 },
  ),
  numberField(
    "MIN_VOL5M_USD",
    "filter",
    "minimum 5m volume (USD, 0=off)",
    () => config.scan.minVol5mUsd,
    (value) => {
      config.scan.minVol5mUsd = value;
    },
    { min: 0, max: 1e12 },
  ),
  numberField(
    "MIN_WATCHLIST_VOL5M_USD",
    "filter",
    "watchlist floor 5m volume (USD, 0=off)",
    () => config.scan.minWatchlistVol5mUsd,
    (value) => {
      config.scan.minWatchlistVol5mUsd = value;
    },
    { min: 0, max: 1e12 },
  ),
  numberField(
    "MIN_TVL_USD",
    "filter",
    "minimum DLMM Token/SOL pool TVL (USD, 0=off)",
    () => config.scan.minTvlUsd,
    (value) => {
      config.scan.minTvlUsd = value;
    },
    { min: 0, max: 1e12 },
  ),
  numberField(
    "MIN_DLMM_BIN_STEP",
    "filter",
    "minimum DLMM bin step (0=off)",
    () => config.scan.minDlmmBinStep,
    (value) => {
      config.scan.minDlmmBinStep = value;
    },
    { integer: true, min: 0, max: 1_000 },
  ),
  numberField(
    "MIN_DLMM_FEE_TVL_30M_PCT",
    "filter",
    "minimum DLMM 30m fee/TVL % (0=off)",
    () => config.scan.minDlmmFeeTvl30mPct,
    (value) => {
      config.scan.minDlmmFeeTvl30mPct = value;
    },
    { min: 0, max: 1_000 },
  ),
  numberField(
    "MIN_DLMM_TRADERS_30M",
    "filter",
    "minimum unique traders 30m (0=off)",
    () => config.scan.minDlmmTraders30m,
    (value) => {
      config.scan.minDlmmTraders30m = value;
    },
    { integer: true, min: 0, max: 100_000 },
  ),
  numberField(
    "MAX_TOP10_HOLDERS_PCT",
    "filter",
    "maximum top-10 holders % (0=off)",
    () => config.scan.maxTop10HoldersPct,
    (value) => {
      config.scan.maxTop10HoldersPct = value;
    },
    { min: 0, max: 100 },
  ),
  numberField(
    "ATH_TOLERANCE",
    "filter",
    "ATH ratio (0.98 = within 2%)",
    () => config.scan.athTolerance,
    (value) => {
      config.scan.athTolerance = value;
    },
    { min: 0.5, max: 1 },
  ),

  // --- Smart LP confluence (read-only) -------------------------------------
  boolField(
    "SMART_LP_ENABLED",
    "smartlp",
    "enable 18 core Smart LP confluence",
    () => config.smartLp.enabled,
    (value) => {
      config.smartLp.enabled = value;
    },
  ),
  numberField(
    "SMART_LP_REFRESH_MS",
    "smartlp",
    "background refresh interval (ms)",
    () => config.smartLp.refreshMs,
    (value) => {
      config.smartLp.refreshMs = value;
    },
    { integer: true, min: 60_000, max: 3_600_000 },
  ),
  numberField(
    "SMART_LP_MIN_GROUPS",
    "smartlp",
    "min independent A/B/C groups (0=badge only)",
    () => config.smartLp.minGroups,
    (value) => {
      config.smartLp.minGroups = value;
    },
    { integer: true, min: 0, max: 3 },
  ),
  // --- Cluster #5 open alert (6 wallet C5:, read-only) ---------------------
  boolField(
    "CLUSTER_ALERT_ENABLED",
    "cluster",
    "enable Cluster #5 open alert",
    () => config.clusterAlert.enabled,
    (value) => {
      config.clusterAlert.enabled = value;
    },
  ),
  numberField(
    "CLUSTER_ALERT_MIN_WALLETS",
    "cluster",
    "min distinct C5 wallets (2..6)",
    () => config.clusterAlert.minWallets,
    (value) => {
      config.clusterAlert.minWallets = value;
    },
    { integer: true, min: 2, max: 6 },
  ),
  numberField(
    "CLUSTER_ALERT_WINDOW_MIN",
    "cluster",
    "episode window (minutes)",
    () => config.clusterAlert.windowMin,
    (value) => {
      config.clusterAlert.windowMin = value;
    },
    { integer: true, min: 5, max: 1_440 },
  ),
  numberField(
    "CLUSTER_ALERT_COOLDOWN_MIN",
    "cluster",
    "per-mint cooldown (minutes)",
    () => config.clusterAlert.cooldownMin,
    (value) => {
      config.clusterAlert.cooldownMin = value;
    },
    { integer: true, min: 5, max: 10_080 },
  ),
  numberField(
    "CLUSTER_ALERT_MAX_TOP10_PCT",
    "cluster",
    "max top-10 holders % (fail-closed)",
    () => config.clusterAlert.maxTop10Pct,
    (value) => {
      config.clusterAlert.maxTop10Pct = value;
    },
    { min: 1, max: 100 },
  ),
  numberField(
    "CLUSTER_ALERT_REFRESH_MS",
    "cluster",
    "C5 poll interval (ms)",
    () => config.clusterAlert.refreshMs,
    (value) => {
      config.clusterAlert.refreshMs = value;
    },
    { integer: true, min: 30_000, max: 600_000 },
  ),
  boolField(
    "CLUSTER_CLOSE_ALERT_ENABLED",
    "cluster",
    "enable Cluster #5 close alert (PnL SOL)",
    () => config.clusterAlert.closeEnabled,
    (value) => {
      config.clusterAlert.closeEnabled = value;
    },
  ),
  numberField(
    "CLUSTER_CLOSE_CONFIRM_MIN",
    "cluster",
    "zero-wallet close confirmation (minutes, 1..60)",
    () => config.clusterAlert.closeConfirmMin,
    (value) => {
      config.clusterAlert.closeConfirmMin = value;
    },
    { integer: true, min: 1, max: 60 },
  ),
  boolField(
    "CLUSTER_BOARD_ENABLED",
    "cluster",
    "enable Cluster #5 Open Live Board (edit 1 pesan)",
    () => config.clusterAlert.boardEnabled,
    (value) => {
      config.clusterAlert.boardEnabled = value;
    },
  ),
  numberField(
    "CLUSTER_BOARD_INTERVAL_MIN",
    "cluster",
    "board edit interval (minutes, 5..1440)",
    () => config.clusterAlert.boardIntervalMin,
    (value) => {
      config.clusterAlert.boardIntervalMin = value;
    },
    { integer: true, min: 5, max: 1_440 },
  ),

  // --- Cycle ---------------------------------------------------------------
  numberField(
    "POLL_INTERVAL_MS",
    "runtime",
    "delay between cycles",
    () => config.scan.pollMs,
    (value) => {
      config.scan.pollMs = value;
    },
    { integer: true, min: 10_000, max: 3_600_000 },
  ),
  numberField(
    "MAX_CANDIDATES_PER_CYCLE",
    "runtime",
    "max tokens checked per cycle",
    () => config.scan.maxCandidatesPerCycle,
    (value) => {
      config.scan.maxCandidatesPerCycle = value;
    },
    { integer: true, min: 1, max: 100 },
  ),
  numberField(
    "COOLDOWN_MINUTES",
    "runtime",
    "per-token alert cooldown",
    () => config.scan.cooldownMinutes,
    (value) => {
      config.scan.cooldownMinutes = value;
      config.scan.cooldownMs = value * 60_000;
    },
    { min: 0, max: 10_080 },
  ),
  boolField(
    "DRY_RUN",
    "runtime",
    "log alerts instead of sending",
    () => config.dryRun,
    (value) => {
      config.dryRun = value;
    },
  ),
  textField(
    "DB_PATH",
    "runtime",
    "SQLite file (restart only)",
    () => config.dbPath,
    (value) => {
      config.dbPath = value;
    },
    { restartOnly: true, maxLength: 512 },
  ),

  // --- Cache ---------------------------------------------------------------
  numberField(
    "INFO_CACHE_MS",
    "cache",
    "token/info cache TTL",
    () => config.scan.infoCacheMs,
    (value) => {
      config.scan.infoCacheMs = value;
    },
    { integer: true, min: 5_000, max: 3_600_000 },
  ),
  numberField(
    "SECURITY_CACHE_MS",
    "cache",
    "token/security cache TTL",
    () => config.scan.securityCacheMs,
    (value) => {
      config.scan.securityCacheMs = value;
    },
    { integer: true, min: 60_000, max: 86_400_000 },
  ),
  numberField(
    "METEORA_CACHE_MS",
    "cache",
    "Meteora pool/discovery/PB24h cache TTL",
    () => config.scan.meteoraCacheMs,
    (value) => {
      config.scan.meteoraCacheMs = value;
    },
    { integer: true, min: 30_000, max: 3_600_000 },
  ),

  // --- Supertrend (runner gate) --------------------------------------------
  boolField(
    "SUPERTREND_ENABLED",
    "supertrend",
    "gate runner alerts on Supertrend",
    () => config.supertrend.enabled,
    (value) => {
      config.supertrend.enabled = value;
    },
  ),
  textField(
    "SUPERTREND_SOURCE",
    "supertrend",
    "meteora or gmgn candles",
    () => config.supertrend.source,
    (value) => {
      config.supertrend.source = value as SupertrendSource;
    },
    { pattern: /^(meteora|gmgn)$/ },
  ),
  boolField(
    "SUPERTREND_FALLBACK_GMGN",
    "supertrend",
    "use GMGN kline when Meteora fails",
    () => config.supertrend.fallbackGmgn,
    (value) => {
      config.supertrend.fallbackGmgn = value;
    },
  ),
  numberField(
    "SUPERTREND_PERIOD",
    "supertrend",
    "ATR period",
    () => config.supertrend.period,
    (value) => {
      config.supertrend.period = value;
    },
    { integer: true, min: 1, max: 200 },
  ),
  numberField(
    "SUPERTREND_MULTIPLIER",
    "supertrend",
    "ATR multiplier",
    () => config.supertrend.multiplier,
    (value) => {
      config.supertrend.multiplier = value;
    },
    { min: 0.1, max: 100 },
  ),
  textField(
    "SUPERTREND_TIMEFRAME",
    "supertrend",
    "candle timeframe",
    () => config.supertrend.timeframe,
    (value) => {
      config.supertrend.timeframe = value;
    },
    { pattern: SUPERTREND_TIMEFRAME_PATTERN, maxLength: 3 },
  ),
  numberField(
    "SUPERTREND_CANDLES",
    "supertrend",
    "closed candles fetched",
    () => config.supertrend.candles,
    (value) => {
      config.supertrend.candles = value;
    },
    { integer: true, min: 10, max: 500 },
  ),
  textField(
    "SUPERTREND_ON_ERROR",
    "supertrend",
    "skip or allow when candles fail",
    () => config.supertrend.onError,
    (value) => {
      config.supertrend.onError = value as SupertrendOnError;
    },
    { pattern: /^(skip|allow)$/ },
  ),
  boolField(
    "SUPERTREND_WATCHLIST",
    "supertrend",
    "also gate the watchlist",
    () => config.supertrend.watchlist,
    (value) => {
      config.supertrend.watchlist = value;
    },
  ),
  numberField(
    "SUPERTREND_CACHE_MS",
    "supertrend",
    "kline cache TTL, capped to one bar",
    () => config.supertrend.cacheMs,
    (value) => {
      config.supertrend.cacheMs = value;
    },
    { integer: true, min: 0, max: 3_600_000 },
  ),

  // --- Report --------------------------------------------------------------
  textField(
    "REPORT_MODE",
    "report",
    "digest or individual",
    () => config.report.mode,
    (value) => {
      config.report.mode = value as typeof config.report.mode;
    },
    { pattern: /^(digest|individual)$/ },
  ),
  numberField(
    "REPORT_WINDOW_MINUTES",
    "report",
    "watchlist digest cadence",
    () => config.report.windowMinutes,
    (value) => {
      config.report.windowMinutes = value;
    },
    { min: 0, max: 60 },
  ),
  numberField(
    "WATCHLIST_MAX",
    "report",
    "max tokens per watchlist",
    () => config.report.watchlistMax,
    (value) => {
      config.report.watchlistMax = value;
    },
    { integer: true, min: 1, max: 100 },
  ),
  textField(
    "REPORT_TIMEZONE",
    "report",
    "IANA timezone",
    () => config.report.timezone,
    (value) => {
      config.report.timezone = value;
    },
    { maxLength: 64 },
  ),
  textField(
    "REPORT_TZ_LABEL",
    "report",
    "label after the clock",
    () => config.report.tzLabel,
    (value) => {
      config.report.tzLabel = value;
    },
    { maxLength: 8 },
  ),
];

const fieldByKey = new Map(FIELDS.map((field) => [field.key, field]));

/** Keys that currently come from strat.conf rather than .env/defaults. */
const fromStratFile = new Set<string>();

export interface StratChange {
  key: string;
  from: Value;
  to: Value;
}

export interface StratResult {
  file: string;
  parsed: number;
  changes: StratChange[];
  unknown: string[];
  errors: string[];
}

function equal(a: Value, b: Value): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function formatValue(field: FieldSpec, value: Value): string {
  if (field.secret) return "***";
  if (value === undefined) return "";
  if (Array.isArray(value)) return value.join(",");
  return String(value);
}

export function parseStrat(text: string): {
  entries: Array<[string, string]>;
  errors: string[];
} {
  const entries: Array<[string, string]> = [];
  const errors: string[] = [];

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) return;

    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) {
      errors.push(`line ${index + 1}: expected KEY=value, got "${line.slice(0, 60)}"`);
      return;
    }

    let value = match[2].trim();
    // Allow a trailing comment only when separated by whitespace, so values
    // like a token that contains "#" are not cut in half.
    const hash = value.search(/\s[#;]/);
    if (hash >= 0) value = value.slice(0, hash).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    entries.push([match[1], value]);
  });

  return { entries, errors };
}

export function applyStratText(text: string, file = "strat.conf"): StratResult {
  const { entries, errors } = parseStrat(text);
  const staged = new Map<FieldSpec, Value>();
  const unknown: string[] = [];

  for (const [key, raw] of entries) {
    const field = fieldByKey.get(key);
    if (!field) {
      if (!unknown.includes(key)) unknown.push(key);
      continue;
    }
    try {
      staged.set(field, field.parse(raw));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      errors.push(`${key}: ${reason}`);
    }
  }

  // Cross-field sanity: the adaptive gap must be able to grow to maxGapMs.
  const gapField = fieldByKey.get("GMGN_MIN_GAP_MS");
  const maxGapField = fieldByKey.get("GMGN_MAX_GAP_MS");
  if (gapField && maxGapField) {
    const minGap = staged.get(gapField) ?? config.gmgn.minGapMs;
    const maxGap = staged.get(maxGapField) ?? config.gmgn.maxGapMs;
    if (typeof minGap === "number" && typeof maxGap === "number" && minGap > maxGap) {
      errors.push(`GMGN_MIN_GAP_MS (${minGap}) must be <= GMGN_MAX_GAP_MS (${maxGap})`);
      staged.delete(gapField);
      staged.delete(maxGapField);
    }
  }

  const changes: StratChange[] = [];

  for (const [field, value] of staged) {
    const before = field.read();
    fromStratFile.add(field.key);
    if (equal(before, value)) continue;
    field.write(value);
    changes.push({ key: field.key, from: before, to: value });
    if (field.restartOnly) {
      log.warn(`${field.key} changed but only applies after a restart`);
    }
  }

  if (
    changes.some((change) => change.key === "GMGN_MIN_GAP_MS" || change.key === "GMGN_MAX_GAP_MS")
  ) {
    pacer.reconfigure({
      minGapMs: config.gmgn.minGapMs,
      maxGapMs: config.gmgn.maxGapMs,
    });
  }

  // Not fatal, but almost certainly a mistake: the runner threshold would
  // swallow every token the watchlist could ever show.
  if (
    config.scan.minWatchlistVol5mUsd > 0 &&
    config.scan.minVol5mUsd > 0 &&
    config.scan.minWatchlistVol5mUsd >= config.scan.minVol5mUsd
  ) {
    log.warn(
      `MIN_WATCHLIST_VOL5M_USD (${config.scan.minWatchlistVol5mUsd}) >= MIN_VOL5M_USD (${config.scan.minVol5mUsd}): watchlist stays empty`,
    );
  }

  if (config.supertrend.enabled && config.supertrend.candles < config.supertrend.period) {
    log.warn(
      `SUPERTREND_CANDLES (${config.supertrend.candles}) < SUPERTREND_PERIOD (${config.supertrend.period}): runner gate will treat every token as insufficient data`,
    );
  }

  if (
    config.supertrend.enabled &&
    config.supertrend.source === "meteora" &&
    !meteoraTimeframe(config.supertrend.timeframe)
  ) {
    log.warn(
      `SUPERTREND_TIMEFRAME ${config.supertrend.timeframe} is not on Meteora DLMM OHLCV (use 5m, 1h, 4h, or 1d)`,
    );
  }

  return {
    file,
    parsed: entries.length,
    changes,
    unknown,
    errors,
  };
}

export function applyStratFile(file: string): StratResult {
  const text = readFileSync(file, "utf8");
  return applyStratText(text, file);
}

function reportResult(result: StratResult, appliedMessage: string): void {
  for (const error of result.errors) {
    log.error(`strat.conf ignored a value -> ${error}`);
  }

  if (result.unknown.length > 0) {
    log.warn(
      `strat.conf has ${result.unknown.length} unknown key(s), ignored: ${result.unknown.join(", ")}`,
    );
    log.warn(`valid keys: ${FIELDS.map((field) => field.key).join(", ")}`);
  }

  if (result.changes.length === 0) {
    log.info(appliedMessage, {
      file: result.file,
      keys: result.parsed,
      changed: 0,
      errors: result.errors.length,
    });
    return;
  }

  log.info(appliedMessage, {
    file: result.file,
    keys: result.parsed,
    changed: result.changes.length,
    errors: result.errors.length,
  });

  for (const change of result.changes) {
    const field = fieldByKey.get(change.key)!;
    log.info(`strat ${change.key}: ${formatValue(field, change.from)} -> ${formatValue(field, change.to)}`);
  }
}

let stratFile: string | null = null;
let stratMtime = 0;

export function stratPath(): string {
  return resolve(process.env.STRAT_FILE?.trim() || "strat.conf");
}

/** Loads strat.conf at startup. Missing file is not an error. */
export function initStrat(): StratResult | null {
  const file = stratPath();
  stratFile = file;

  try {
    stratMtime = statSync(file).mtimeMs;
  } catch {
    log.info(`strat.conf not found at ${file}, using .env / built-in defaults`);
    return null;
  }

  const result = applyStratFile(file);
  reportResult(result, "strat.conf loaded");
  return result;
}

/**
 * Cheap mtime check, called once per cycle. Editing strat.conf is enough to
 * change filters, cooldown, pacing, poll interval and report layout.
 */
export function reloadStratIfChanged(): StratResult | null {
  if (!stratFile) return null;

  let mtime: number;
  try {
    mtime = statSync(stratFile).mtimeMs;
  } catch {
    return null;
  }
  if (mtime === stratMtime) return null;

  stratMtime = mtime;
  const result = applyStratFile(stratFile);
  reportResult(result, "strat.conf reloaded");
  return result;
}

export function printEffectiveConfig(): void {
  const rows = FIELDS.map((field) => {
    const source = fromStratFile.has(field.key)
      ? "strat.conf"
      : process.env[field.key] !== undefined && process.env[field.key] !== ""
        ? ".env"
        : "default";
    return {
      group: field.group,
      key: field.key,
      value: formatValue(field, field.read()),
      hint: field.restartOnly ? "restart" : "",
      source,
    };
  });

  const keyWidth = Math.max(...rows.map((row) => row.key.length));
  const valueWidth = Math.min(44, Math.max(...rows.map((row) => row.value.length)));
  let group = "";

  for (const row of rows) {
    if (row.group !== group) {
      group = row.group;
      console.log(`\n[${group}]`);
    }
    console.log(
      `  ${row.key.padEnd(keyWidth)}  ${row.value.padEnd(valueWidth)}  ${row.source}${row.hint ? " *" + row.hint : ""}`,
    );
  }

  console.log(`\nfile: ${stratPath()}`);
  console.log("edit the file, then wait for the next cycle (no restart needed)");
}
