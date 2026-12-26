import { config } from "./config.js";
import { log } from "./logger.js";
import { getCache, setCache } from "./db.js";
import {
  computePullback24hPct,
  parseDiscovery30m,
  parseDlmmSolPools,
  selectBestDlmmSolPool,
  type DlmmPoolRef,
  type PoolDiscovery30m,
  type PoolRejectReason,
} from "./meteora-filter.js";
import {
  fillCandleGaps,
  lastClosedOpenSec,
  mergeCandles,
  meteoraTimeframe,
  orientCandles,
  parseMeteoraOhlcv,
  planCandleRanges,
} from "./ohlcv.js";
import { klineCacheTtlMs, resolutionToMs, selectClosedCandles, type Candle } from "./supertrend.js";

export type { DlmmPoolRef, PoolDiscovery30m, PoolRejectReason };

export interface MeteoraPoolResult {
  /** false when the DLMM pools endpoint failed. */
  available: boolean;
  /** Number of non-blacklisted DLMM Token/SOL pools found for this mint. */
  poolCount: number;
  /** Highest-efficiency eligible DLMM Token/SOL pool. */
  bestPool?: DlmmPoolRef;
  rejectReason?: PoolRejectReason;
}

interface MeteoraSolPoolCache {
  solPools: DlmmPoolRef[];
  totalDlmmPools: number;
}

const DLMM_POOLS = "https://dlmm.datapi.meteora.ag/pools";
const DISCOVERY_POOLS = "https://pool-discovery-api.datapi.meteora.ag/pools";
const OHLCV_BASE = "https://dlmm.datapi.meteora.ag/pools";

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
/** One OHLCV request in flight, a short gap so two chunks don't burst. */
const OHLCV_GAP_MS = 250;
const HTTP_TIMEOUT_MS = 15_000;
const DISCOVERY_TIMEOUT_MS = 12_000;

const poolsCacheKey = (mint: string) => `meteora:v3:${mint}`;
const discoveryCacheKey = (mint: string, poolAddress: string) =>
  `meteora:disc30m:${mint}:${poolAddress}`;
const pullbackCacheKey = (pool: DlmmPoolRef) => `meteora:pb24h:${pool.address}:${pool.side}`;

let ohlcvChain: Promise<unknown> = Promise.resolve();
let ohlcvLastStart = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function paceOhlcv<T>(task: () => Promise<T>): Promise<T> {
  const result = ohlcvChain.then(async () => {
    const wait = ohlcvLastStart + OHLCV_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    ohlcvLastStart = Date.now();
    return task();
  });
  ohlcvChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function fetchDlmmRawPools(mint: string): Promise<unknown[]> {
  const rows: unknown[] = [];

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${DLMM_POOLS}?query=${encodeURIComponent(mint)}&page_size=${PAGE_SIZE}&page=${page}`;
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "gmgn-runner-alert/1.0" },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`${DLMM_POOLS} HTTP ${response.status}`);
    }

    const json = (await response.json()) as {
      data?: unknown[];
      pages?: number;
    };
    const pageRows = Array.isArray(json.data) ? json.data : [];
    rows.push(...pageRows);

    const pages = Number(json.pages ?? 1);
    if (page >= pages || pageRows.length === 0) break;
  }

  return rows;
}

async function loadMeteoraSolPools(mint: string): Promise<MeteoraSolPoolCache | null> {
  const cached = getCache<MeteoraSolPoolCache>(poolsCacheKey(mint), config.scan.meteoraCacheMs);
  if (cached) return cached;

  try {
    const raw = await fetchDlmmRawPools(mint);
    const solPools = parseDlmmSolPools(raw, mint);
    const entry = { solPools, totalDlmmPools: raw.length };
    setCache(poolsCacheKey(mint), entry);
    return entry;
  } catch (error) {
    log.warn("meteora dlmm pools fetch failed", {
      mint,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * All parsed non-blacklisted DLMM Token/SOL pools for `mint`, without applying
 * the runner/watchlist MIN_TVL_USD / MIN_DLMM_BIN_STEP filters.
 */
export async function getMeteoraSolPools(
  mint: string,
): Promise<{ available: boolean; pools: DlmmPoolRef[] }> {
  const cached = await loadMeteoraSolPools(mint);
  if (!cached) return { available: false, pools: [] };
  return { available: true, pools: cached.solPools };
}

/**
 * Fetches eligible DLMM Token/SOL pools for `mint` and caches the raw parsed
 * list. Selection against `MIN_TVL_USD` / `MIN_DLMM_BIN_STEP` runs on every
 * call so `strat.conf` hot-reloads take effect immediately.
 */
export async function getMeteoraPool(mint: string): Promise<MeteoraPoolResult> {
  const cached = await loadMeteoraSolPools(mint);
  if (!cached) return { available: false, poolCount: 0 };

  const picked = selectBestDlmmSolPool(cached.solPools, {
    minTvlUsd: config.scan.minTvlUsd,
    minBinStep: config.scan.minDlmmBinStep,
  });

  return {
    available: true,
    poolCount: cached.solPools.length,
    bestPool: picked.pool,
    rejectReason: picked.rejectReason,
  };
}

/**
 * Enriches an eligible DLMM pool with 30m anti-wash & holder stats from
 * Meteora Pool Discovery API. Graceful degradation: returns undefined on error.
 */
export async function getMeteoraDiscovery30m(
  mint: string,
  poolAddress: string,
): Promise<PoolDiscovery30m | undefined> {
  const key = discoveryCacheKey(mint, poolAddress);
  const cached = getCache<PoolDiscovery30m>(key, config.scan.meteoraCacheMs);
  if (cached) return cached;

  try {
    const url = `${DISCOVERY_POOLS}?page_size=20&timeframe=30m&pool_type=dlmm&query=${encodeURIComponent(mint)}`;
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "gmgn-runner-alert/1.0" },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`discovery HTTP ${response.status}`);
    }
    const json: unknown = await response.json();
    const parsed = parseDiscovery30m(json, mint, poolAddress);
    if (parsed) setCache(key, parsed);
    return parsed;
  } catch (error) {
    log.warn("meteora discovery 30m fetch failed", {
      mint,
      pool: poolAddress,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

interface OhlcvCacheEntry {
  expiresAt: number;
  candles: Candle[];
}

const ohlcvKey = (pool: DlmmPoolRef, resolution: string, limit: number) =>
  `ohlcv:meteora:${pool.address}:${pool.side}:${resolution}:${limit}`;

async function fetchOhlcvPage(
  address: string,
  timeframe: string,
  start: number,
  end: number,
): Promise<unknown> {
  const url = new URL(`${OHLCV_BASE}/${address}/ohlcv`);
  url.searchParams.set("timeframe", timeframe);
  url.searchParams.set("start_time", String(start));
  url.searchParams.set("end_time", String(end));

  const response = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "gmgn-runner-alert/1.0" },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`meteora ohlcv HTTP ${response.status}: ${raw.slice(0, 180)}`);
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`meteora ohlcv returned non-JSON: ${raw.slice(0, 180)}`);
  }
}

/**
 * Fetches 24 closed 1h DLMM candles (1 call), orients to the watched mint,
 * and returns the pullback % from the 24h high. Returns undefined on error.
 */
export async function getMeteoraPullback24h(pool: DlmmPoolRef): Promise<number | undefined> {
  const key = pullbackCacheKey(pool);
  const cached = getCache<{ pullback24hPct: number }>(key, config.scan.meteoraCacheMs);
  if (cached && Number.isFinite(cached.pullback24hPct)) return cached.pullback24hPct;

  try {
    const endOpen = lastClosedOpenSec(Math.floor(Date.now() / 1000), 3_600);
    const ranges = planCandleRanges(endOpen, 3_600, 24);
    const pages: Candle[][] = [];
    for (const range of ranges) {
      const payload = await paceOhlcv(() =>
        fetchOhlcvPage(pool.address, "1h", range.start, range.end),
      );
      pages.push(parseMeteoraOhlcv(payload));
    }
    const oriented = orientCandles(mergeCandles(pages), pool.side);
    const pullback24hPct = computePullback24hPct(oriented);
    if (pullback24hPct !== undefined) {
      setCache(key, { pullback24hPct });
    }
    return pullback24hPct;
  } catch (error) {
    log.warn("meteora pullback 24h fetch failed", {
      pool: pool.address,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * Closed DLMM candles for `pool`, oriented to the watched mint.
 * Chunks stay at or under 50 candles. The snapshot is cached until the next
 * bar closes, capped by SUPERTREND_CACHE_MS.
 */
export async function getMeteoraOhlcv(
  pool: DlmmPoolRef,
  resolution: string,
  limit: number,
): Promise<Candle[]> {
  const timeframe = meteoraTimeframe(resolution);
  if (!timeframe) {
    throw new Error(`supertrend timeframe ${resolution} unsupported on Meteora DLMM`);
  }

  const resolutionMs = resolutionToMs(resolution);
  const barSec = Math.round(resolutionMs / 1000);
  const nowMs = Date.now();
  const key = ohlcvKey(pool, resolution, limit);
  const maxAgeMs = Math.max(config.supertrend.cacheMs, resolutionMs);

  if (config.supertrend.cacheMs > 0) {
    const cached = getCache<OhlcvCacheEntry>(key, maxAgeMs);
    if (cached && cached.expiresAt > nowMs && Array.isArray(cached.candles)) {
      return cached.candles;
    }
  }

  const endOpen = lastClosedOpenSec(Math.floor(nowMs / 1000), barSec);
  const ranges = planCandleRanges(endOpen, barSec, limit);
  const pages: Candle[][] = [];
  for (const range of ranges) {
    const payload = await paceOhlcv(() =>
      fetchOhlcvPage(pool.address, timeframe, range.start, range.end),
    );
    pages.push(parseMeteoraOhlcv(payload));
  }

  const merged = orientCandles(mergeCandles(pages), pool.side);
  const filled = fillCandleGaps(merged, barSec, endOpen, limit);
  const closed = selectClosedCandles(filled, resolutionMs, nowMs, limit);
  if (closed.length === 0) {
    throw new Error(`supertrend meteora empty (${pool.address})`);
  }

  if (config.supertrend.cacheMs > 0) {
    const entry: OhlcvCacheEntry = {
      expiresAt: nowMs + klineCacheTtlMs(nowMs, resolutionMs, config.supertrend.cacheMs),
      candles: closed,
    };
    setCache(key, entry);
  }
  return closed;
}