import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.js";

mkdirSync(dirname(config.dbPath), { recursive: true });

const db = new DatabaseSync(config.dbPath);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA busy_timeout = 5000;");
db.exec(`
  CREATE TABLE IF NOT EXISTS token_state (
    mint TEXT PRIMARY KEY,
    symbol TEXT,
    first_seen INTEGER NOT NULL,
    last_alert INTEGER NOT NULL DEFAULT 0,
    alert_count INTEGER NOT NULL DEFAULT 0,
    last_mc REAL,
    last_ath_mc REAL,
    last_tvl REAL
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS api_cache (
    key TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS cluster_alert_cooldown (
    mint TEXT PRIMARY KEY,
    last_alert_at INTEGER NOT NULL
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS cluster_open_episodes (
    mint TEXT PRIMARY KEY,
    symbol TEXT,
    pool_address TEXT NOT NULL,
    pool_bin_step INTEGER,
    pool_base_fee REAL,
    pool_addresses_json TEXT NOT NULL,
    wallets_json TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    open_message_id INTEGER,
    zero_since_ms INTEGER,
    close_attempts INTEGER NOT NULL DEFAULT 0
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS cluster_board_state (
    chat_id TEXT PRIMARY KEY,
    thread_id INTEGER,
    message_id INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );
`);

export interface TokenState {
  mint: string;
  symbol: string | null;
  first_seen: number;
  last_alert: number;
  alert_count: number;
  last_mc: number | null;
  last_ath_mc: number | null;
  last_tvl: number | null;
}

const selectStmt = db.prepare("SELECT * FROM token_state WHERE mint = ?");

const upsertStmt = db.prepare(`
  INSERT INTO token_state (mint, symbol, first_seen, last_alert, alert_count, last_mc, last_ath_mc, last_tvl)
  VALUES (?, ?, ?, ?, 1, ?, ?, ?)
  ON CONFLICT(mint) DO UPDATE SET
    symbol = excluded.symbol,
    last_alert = excluded.last_alert,
    alert_count = token_state.alert_count + 1,
    last_mc = excluded.last_mc,
    last_ath_mc = excluded.last_ath_mc,
    last_tvl = excluded.last_tvl
`);

const warmupStmt = db.prepare(`
  INSERT INTO token_state (mint, symbol, first_seen, last_alert, alert_count, last_mc, last_ath_mc, last_tvl)
  VALUES (?, ?, ?, ?, 0, ?, ?, ?)
  ON CONFLICT(mint) DO UPDATE SET
    symbol = excluded.symbol,
    last_alert = excluded.last_alert,
    last_mc = excluded.last_mc,
    last_ath_mc = excluded.last_ath_mc,
    last_tvl = excluded.last_tvl
`);

export function getState(mint: string): TokenState | undefined {
  return selectStmt.get(mint) as TokenState | undefined;
}

export function canAlert(mint: string, nowMs = Date.now()): boolean {
  const state = getState(mint);
  if (!state) return true;
  return nowMs - state.last_alert * 1000 >= config.scan.cooldownMs;
}

export function recordAlert(input: {
  mint: string;
  symbol: string;
  marketCap: number;
  athMarketCap: number;
  tvlUsd: number;
}): void {
  const now = Math.floor(Date.now() / 1000);
  upsertStmt.run(
    input.mint,
    input.symbol,
    now,
    now,
    input.marketCap,
    input.athMarketCap,
    input.tvlUsd,
  );
}

/**
 * Seed state without notifying: the token gets a full cooldown so the first
 * live cycle does not dump every current trending token into Telegram.
 */
export function recordWarmup(input: {
  mint: string;
  symbol: string;
  marketCap: number;
  athMarketCap: number;
  tvlUsd: number;
}): void {
  const now = Math.floor(Date.now() / 1000);
  warmupStmt.run(
    input.mint,
    input.symbol,
    now,
    now,
    input.marketCap,
    input.athMarketCap,
    input.tvlUsd,
  );
}

const cacheSelectStmt = db.prepare(
  "SELECT payload, fetched_at FROM api_cache WHERE key = ?",
);
const cacheUpsertStmt = db.prepare(`
  INSERT INTO api_cache (key, payload, fetched_at)
  VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at
`);
const cachePruneStmt = db.prepare(
  "DELETE FROM api_cache WHERE fetched_at < ?",
);

export function getCache<T>(key: string, ttlMs: number): T | undefined {
  const row = cacheSelectStmt.get(key) as
    | { payload: string; fetched_at: number }
    | undefined;
  if (!row) return undefined;
  if (Date.now() - Number(row.fetched_at) > ttlMs) return undefined;
  try {
    return JSON.parse(row.payload) as T;
  } catch {
    return undefined;
  }
}

export function setCache(key: string, value: unknown): void {
  cacheUpsertStmt.run(key, JSON.stringify(value), Date.now());
}

/** Drop cache rows older than the longest TTL we ever ask for. */
export function pruneCache(maxAgeMs = 24 * 60 * 60_000): void {
  cachePruneStmt.run(Date.now() - maxAgeMs);
}

const clusterCooldownSelectStmt = db.prepare(
  "SELECT last_alert_at FROM cluster_alert_cooldown WHERE mint = ?",
);
const clusterCooldownUpsertStmt = db.prepare(`
  INSERT INTO cluster_alert_cooldown (mint, last_alert_at)
  VALUES (?, ?)
  ON CONFLICT(mint) DO UPDATE SET last_alert_at = excluded.last_alert_at
`);

export function getClusterAlertLastAt(mint: string): number | undefined {
  const row = clusterCooldownSelectStmt.get(mint) as
    | { last_alert_at: number }
    | undefined;
  return row ? Number(row.last_alert_at) : undefined;
}

export function setClusterAlertLastAt(mint: string, atMs: number): void {
  clusterCooldownUpsertStmt.run(mint, Math.floor(atMs));
}

export interface ClusterOpenEpisode {
  mint: string;
  symbol: string | null;
  poolAddress: string;
  poolBinStep: number | null;
  poolBaseFee: number | null;
  poolAddresses: string[];
  wallets: string[];
  startedAtMs: number;
  openMessageId: number | null;
  zeroSinceMs: number | null;
  closeAttempts: number;
}

interface ClusterOpenEpisodeRow {
  mint: string;
  symbol: string | null;
  pool_address: string;
  pool_bin_step: number | null;
  pool_base_fee: number | null;
  pool_addresses_json: string;
  wallets_json: string;
  started_at_ms: number;
  open_message_id: number | null;
  zero_since_ms: number | null;
  close_attempts: number;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function mapClusterOpenEpisode(row: ClusterOpenEpisodeRow): ClusterOpenEpisode {
  return {
    mint: row.mint,
    symbol: row.symbol,
    poolAddress: row.pool_address,
    poolBinStep: row.pool_bin_step === null ? null : Number(row.pool_bin_step),
    poolBaseFee: row.pool_base_fee === null ? null : Number(row.pool_base_fee),
    poolAddresses: parseJsonStringArray(row.pool_addresses_json),
    wallets: parseJsonStringArray(row.wallets_json),
    startedAtMs: Number(row.started_at_ms),
    openMessageId: row.open_message_id === null ? null : Number(row.open_message_id),
    zeroSinceMs: row.zero_since_ms === null ? null : Number(row.zero_since_ms),
    closeAttempts: Number(row.close_attempts) || 0,
  };
}

const clusterEpisodeSelectStmt = db.prepare(
  "SELECT * FROM cluster_open_episodes WHERE mint = ?",
);
const clusterEpisodeListStmt = db.prepare(
  "SELECT * FROM cluster_open_episodes ORDER BY started_at_ms ASC, mint ASC",
);
const clusterEpisodeUpsertStmt = db.prepare(`
  INSERT INTO cluster_open_episodes (
    mint, symbol, pool_address, pool_bin_step, pool_base_fee,
    pool_addresses_json, wallets_json, started_at_ms, open_message_id,
    zero_since_ms, close_attempts
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(mint) DO UPDATE SET
    symbol = excluded.symbol,
    pool_address = excluded.pool_address,
    pool_bin_step = excluded.pool_bin_step,
    pool_base_fee = excluded.pool_base_fee,
    pool_addresses_json = excluded.pool_addresses_json,
    wallets_json = excluded.wallets_json,
    started_at_ms = excluded.started_at_ms,
    open_message_id = excluded.open_message_id,
    zero_since_ms = excluded.zero_since_ms,
    close_attempts = excluded.close_attempts
`);
const clusterEpisodeDeleteStmt = db.prepare("DELETE FROM cluster_open_episodes WHERE mint = ?");

export function upsertClusterOpenEpisode(episode: ClusterOpenEpisode): void {
  clusterEpisodeUpsertStmt.run(
    episode.mint,
    episode.symbol ?? null,
    episode.poolAddress,
    episode.poolBinStep ?? null,
    episode.poolBaseFee ?? null,
    JSON.stringify(episode.poolAddresses ?? []),
    JSON.stringify(episode.wallets ?? []),
    Math.floor(Number(episode.startedAtMs)),
    episode.openMessageId == null ? null : Math.floor(Number(episode.openMessageId)),
    episode.zeroSinceMs == null ? null : Math.floor(Number(episode.zeroSinceMs)),
    Math.max(0, Math.floor(Number(episode.closeAttempts) || 0)),
  );
}

export function getClusterOpenEpisode(mint: string): ClusterOpenEpisode | undefined {
  const row = clusterEpisodeSelectStmt.get(mint) as ClusterOpenEpisodeRow | undefined;
  return row ? mapClusterOpenEpisode(row) : undefined;
}

export function listClusterOpenEpisodes(): ClusterOpenEpisode[] {
  const rows = clusterEpisodeListStmt.all() as unknown as ClusterOpenEpisodeRow[];
  return rows.map(mapClusterOpenEpisode);
}

export type ClusterOpenEpisodePatch = Partial<Omit<ClusterOpenEpisode, "mint">>;

export function updateClusterOpenEpisode(
  mint: string,
  patch: ClusterOpenEpisodePatch,
): ClusterOpenEpisode | undefined {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  const has = (key: keyof ClusterOpenEpisodePatch): boolean =>
    Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined;
  const add = (key: keyof ClusterOpenEpisodePatch, column: string, value: string | number | null): void => {
    sets.push(`${column} = ?`);
    values.push(value);
  };

  if (has("symbol")) add("symbol", "symbol", patch.symbol ?? null);
  if (has("poolAddress")) add("poolAddress", "pool_address", String(patch.poolAddress));
  if (has("poolBinStep")) add("poolBinStep", "pool_bin_step", patch.poolBinStep == null ? null : Number(patch.poolBinStep));
  if (has("poolBaseFee")) add("poolBaseFee", "pool_base_fee", patch.poolBaseFee == null ? null : Number(patch.poolBaseFee));
  if (has("poolAddresses")) {
    add("poolAddresses", "pool_addresses_json", JSON.stringify(patch.poolAddresses ?? []));
  }
  if (has("wallets")) add("wallets", "wallets_json", JSON.stringify(patch.wallets ?? []));
  if (has("startedAtMs")) add("startedAtMs", "started_at_ms", Math.floor(Number(patch.startedAtMs)));
  if (has("openMessageId")) {
    add("openMessageId", "open_message_id", patch.openMessageId == null ? null : Math.floor(Number(patch.openMessageId)));
  }
  if (has("zeroSinceMs")) {
    add("zeroSinceMs", "zero_since_ms", patch.zeroSinceMs == null ? null : Math.floor(Number(patch.zeroSinceMs)));
  }
  if (has("closeAttempts")) {
    add("closeAttempts", "close_attempts", Math.max(0, Math.floor(Number(patch.closeAttempts) || 0)));
  }

  if (sets.length > 0) {
    values.push(mint);
    db.prepare(`UPDATE cluster_open_episodes SET ${sets.join(", ")} WHERE mint = ?`).run(...values);
  }
  return getClusterOpenEpisode(mint);
}

export function deleteClusterOpenEpisode(mint: string): void {
  clusterEpisodeDeleteStmt.run(mint);
}

export interface ClusterBoardState {
  chatId: string;
  threadId: number | null;
  messageId: number;
  updatedAtMs: number;
}

interface ClusterBoardStateRow {
  chat_id: string;
  thread_id: number | null;
  message_id: number;
  updated_at_ms: number;
}

const clusterBoardSelectStmt = db.prepare("SELECT * FROM cluster_board_state WHERE chat_id = ?");
const clusterBoardUpsertStmt = db.prepare(`
  INSERT INTO cluster_board_state (chat_id, thread_id, message_id, updated_at_ms)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(chat_id) DO UPDATE SET
    thread_id = excluded.thread_id,
    message_id = excluded.message_id,
    updated_at_ms = excluded.updated_at_ms
`);
const clusterBoardDeleteStmt = db.prepare("DELETE FROM cluster_board_state WHERE chat_id = ?");

export function getClusterBoardState(chatId: string): ClusterBoardState | undefined {
  const row = clusterBoardSelectStmt.get(chatId) as ClusterBoardStateRow | undefined;
  if (!row) return undefined;
  return {
    chatId: row.chat_id,
    threadId: row.thread_id === null ? null : Number(row.thread_id),
    messageId: Number(row.message_id),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function upsertClusterBoardState(state: {
  chatId: string;
  threadId?: number | null;
  messageId: number;
  updatedAtMs: number;
}): void {
  const threadId =
    state.threadId == null || !Number.isFinite(Number(state.threadId))
      ? null
      : Math.floor(Number(state.threadId));
  clusterBoardUpsertStmt.run(
    state.chatId,
    threadId,
    Math.floor(Number(state.messageId)),
    Math.floor(Number(state.updatedAtMs)),
  );
}

export function deleteClusterBoardState(chatId: string): void {
  clusterBoardDeleteStmt.run(chatId);
}
