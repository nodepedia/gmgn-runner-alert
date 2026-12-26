import type { Candle } from "./supertrend.js";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** Eligible Meteora DLMM Token/SOL pool. Reused for OHLCV and Telegram display. */
export interface DlmmPoolRef {
  address: string;
  pair: string;
  tvlUsd: number;
  binStep: number;
  baseFeePct: number;
  fee30mUsd: number;
  vol30mUsd: number;
  feeTvl30mPct: number;
  /** `x` = OHLCV is already this token's price. `y` = invert OHLC. */
  side: "x" | "y";
}

export interface PoolDiscovery30m {
  /** Already in percent (e.g. 0.0794 means 0.0794% per 30m). */
  feeActiveTvl30mPct?: number;
  traders30m?: number;
  swaps30m?: number;
  topHoldersPct?: number;
  devBalancePct?: number;
  organicScore?: number;
  organicLabel?: string;
  /** Base token symbol and market cap from the same discovery row. */
  symbol?: string;
  marketCap?: number;
}

export type PoolRejectReason = "no_dlmm_sol_pool" | "bin_step" | "tvl";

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

function tokenAddress(value: unknown): string | undefined {
  return isRecord(value) ? asNonEmptyString(value.address) : undefined;
}

function solSide(
  row: Record<string, unknown>,
  mint: string,
): "x" | "y" | undefined {
  const tx = tokenAddress(row.token_x);
  const ty = tokenAddress(row.token_y);
  if (tx === mint && ty === WSOL_MINT) return "x";
  if (ty === mint && tx === WSOL_MINT) return "y";
  return undefined;
}

/**
 * Parses `dlmm.datapi.meteora.ag/pools` rows into eligible non-blacklisted
 * Token/SOL DLMM pools.
 */
export function parseDlmmSolPools(
  rawPools: readonly unknown[],
  mint: string,
): DlmmPoolRef[] {
  const out: DlmmPoolRef[] = [];

  for (const raw of rawPools) {
    if (!isRecord(raw)) continue;
    if (raw.is_blacklisted === true) continue;

    const address = asNonEmptyString(raw.address);
    if (!address) continue;

    const side = solSide(raw, mint);
    if (!side) continue;

    const tvlUsd = asFinite(raw.tvl);
    if (tvlUsd === undefined || tvlUsd < 0) continue;

    const cfg = isRecord(raw.pool_config) ? raw.pool_config : undefined;
    const binStep = asFinite(cfg?.bin_step) ?? 0;
    const baseFeePct = asFinite(cfg?.base_fee_pct) ?? 0;

    const fees = isRecord(raw.fees) ? raw.fees : undefined;
    const volume = isRecord(raw.volume) ? raw.volume : undefined;
    const fee30mUsd = asFinite(fees?.["30m"]) ?? 0;
    const vol30mUsd = asFinite(volume?.["30m"]) ?? 0;
    const feeTvl30mPct = tvlUsd > 0 ? (fee30mUsd / tvlUsd) * 100 : 0;
    const pair = asNonEmptyString(raw.name) ?? `${address.slice(0, 6)}-SOL`;

    out.push({
      address,
      pair,
      tvlUsd,
      binStep,
      baseFeePct,
      fee30mUsd,
      vol30mUsd,
      feeTvl30mPct,
      side,
    });
  }

  return out;
}

/**
 * Selects the best single DLMM Token/SOL pool matching `minBinStep` and
 * `minTvlUsd`, ranked by 30m Fee/TVL% (tie-break fee30mUsd, then tvlUsd).
 */
export function selectBestDlmmSolPool(
  pools: readonly DlmmPoolRef[],
  opts: { minTvlUsd: number; minBinStep: number },
): { pool?: DlmmPoolRef; rejectReason?: PoolRejectReason } {
  if (pools.length === 0) return { rejectReason: "no_dlmm_sol_pool" };

  const afterStep =
    opts.minBinStep > 0
      ? pools.filter((pool) => pool.binStep >= opts.minBinStep)
      : [...pools];
  if (afterStep.length === 0) return { rejectReason: "bin_step" };

  const afterTvl =
    opts.minTvlUsd > 0
      ? afterStep.filter((pool) => pool.tvlUsd >= opts.minTvlUsd)
      : afterStep;
  if (afterTvl.length === 0) return { rejectReason: "tvl" };

  afterTvl.sort(
    (a, b) =>
      b.feeTvl30mPct - a.feeTvl30mPct ||
      b.fee30mUsd - a.fee30mUsd ||
      b.tvlUsd - a.tvlUsd,
  );

  return { pool: afterTvl[0] };
}

/**
 * Parses `pool-discovery-api.datapi.meteora.ag/pools?timeframe=30m&pool_type=dlmm`
 * payload strictly for `pool_type === "dlmm"` Token/SOL rows.
 * Note: `fee_active_tvl_ratio` is already in percent (do NOT multiply by 100).
 */
export function parseDiscovery30m(
  payload: unknown,
  mint: string,
  poolAddress: string,
): PoolDiscovery30m | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return undefined;

  const candidates: Array<{ row: Record<string, unknown>; side: "x" | "y" }> = [];
  for (const item of payload.data) {
    if (!isRecord(item)) continue;
    if (item.pool_type !== "dlmm") continue;
    if (item.is_blacklisted === true) continue;
    const side = solSide(item, mint);
    if (!side) continue;
    candidates.push({ row: item, side });
  }

  if (candidates.length === 0) return undefined;

  let chosen = candidates.find(
    (entry) => asNonEmptyString(entry.row.pool_address) === poolAddress,
  );
  if (!chosen) {
    candidates.sort(
      (a, b) =>
        (asFinite(b.row.fee_active_tvl_ratio) ?? -1) -
        (asFinite(a.row.fee_active_tvl_ratio) ?? -1),
    );
    chosen = candidates[0];
  }
  if (!chosen) return undefined;

  const row = chosen.row;
  const baseRaw = chosen.side === "x" ? row.token_x : row.token_y;
  const baseToken = isRecord(baseRaw) ? baseRaw : undefined;

  const feeActiveTvl30mPct = asFinite(row.fee_active_tvl_ratio);
  const tradersRaw = asFinite(row.unique_traders);
  const swapsRaw = asFinite(row.swap_count);
  const topHoldersPct = asFinite(baseToken?.top_holders_pct);
  const devBalancePct = asFinite(baseToken?.dev_balance_pct);
  const organicScore = asFinite(baseToken?.organic_score);
  const organicLabel = asNonEmptyString(baseToken?.organic_score_label);
  const symbol = asNonEmptyString(baseToken?.symbol);
  const marketCap = asFinite(baseToken?.market_cap);

  return {
    feeActiveTvl30mPct,
    traders30m: tradersRaw !== undefined ? Math.round(tradersRaw) : undefined,
    swaps30m: swapsRaw !== undefined ? Math.round(swapsRaw) : undefined,
    topHoldersPct,
    devBalancePct,
    organicScore,
    organicLabel,
    symbol,
    marketCap,
  };
}

/**
 * Computes pullback % from the 24h high across oriented candles (always <= 0).
 */
export function computePullback24hPct(
  orientedCandles: readonly Candle[],
  latestClose?: number,
): number | undefined {
  if (orientedCandles.length === 0) return undefined;

  let ath24h = 0;
  for (const candle of orientedCandles) {
    if (Number.isFinite(candle.high) && candle.high > ath24h) {
      ath24h = candle.high;
    }
  }
  if (latestClose !== undefined && Number.isFinite(latestClose) && latestClose > ath24h) {
    ath24h = latestClose;
  }

  const last = orientedCandles[orientedCandles.length - 1];
  const close =
    latestClose !== undefined && Number.isFinite(latestClose) && latestClose > 0
      ? latestClose
      : last?.close;

  if (!(ath24h > 0) || close === undefined || !(close > 0)) return undefined;
  return ((close - ath24h) / ath24h) * 100;
}