import { log } from "./logger.js";

export type SmartLpGroup = "A" | "B" | "C" | "D";

export interface SmartLpWallet {
  group: SmartLpGroup;
  label: string;
  addr: string;
}

export interface SmartLpConfluence {
  groups: SmartLpGroup[];
  abcGroupCount: number;
  totalWallets: number;
  inRangeWallets: number;
  oorOnlyWallets: number;
  totalBalSol: number;
  totalPnlSol: number;
}

export interface SmartLpWalletOpenResult {
  wallet: SmartLpWallet;
  pools: readonly unknown[];
}

const WSOL_MINT = "So11111111111111111111111111111111111111112";
const STABLE_MINTS = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA",
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo",
  "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB",
]);

const PORTFOLIO_OPEN_URL = "https://dlmm.datapi.meteora.ag/portfolio/open";
const MAX_PAGES = 5;
const CONCURRENCY = 5;
const FETCH_TIMEOUT_MS = 12_000;
const RETRY_BACKOFF_MS = 60_000;

/** 18 verified core Smart LP wallets across 4 independent groups (read-only). */
export const SMART_LP_WATCHLIST: readonly SmartLpWallet[] = [
  // Group A (8w - Fast / Small Capital)
  { group: "A", label: "C5:5oE1gX", addr: "5oE1gXtVdKx8LehCj4GgmtrUA5bzYDQmvTagGdyN6PLW" },
  { group: "A", label: "C5:9sgepA", addr: "9sgepAEMAVWo8LzzVT7CL4dhqxZnnhATbtkhnintTbv9" },
  { group: "A", label: "C5:2w1pE8", addr: "2w1pE8PDaD46CSkKS7LGLGutgbsCrwp9kx38NkmkVRVT" },
  { group: "A", label: "C5:5rLsEy", addr: "5rLsEyxQvyXq4tzpfoZJkecjWAjCgdLLsGPCZmaRR8h5" },
  { group: "A", label: "C5:3EX5oc", addr: "3EX5occ65hv2FX1xJqKCwjfJcQCJvXbofDi5XbSGwLcj" },
  { group: "A", label: "C5:cSVGR3", addr: "cSVGR3jSa5YxPfy6dZ8xvzQSdB79msrU2KbkvoKMtfe" },
  { group: "A", label: "C7:FzoWb7", addr: "FzoWb7g4Fr5R4YBt2w3HUTuk12FzAGiWAVfgGpzF8HH9" },
  { group: "A", label: "C7:3Pxmgk", addr: "3PxmgkRL2cQnYuz71bhp8XkkXpdrodnPf2v2rozcztUL" },
  // Group B (5w - High WR 80-89%)
  { group: "B", label: "GdA8VK", addr: "GdA8VKgh6NEtxA6zvZKttyfEB1mgt4bnuypGQ9mYmxYE" },
  { group: "B", label: "DRbnSE", addr: "DRbnSEoohToSWodnEaJX3Ps1RRg9K9uq1aPetSCb5z9X" },
  { group: "B", label: "C2:Ft9hzn", addr: "Ft9hzniovzAeo4RBjdD3dhbgfdbu4VUXztEBRtNpWCuB" },
  { group: "B", label: "C2:2EY79U", addr: "2EY79Uxxv5RMUzewhKrrFNkdHpXFPx1EdbTCR4wgiwPe" },
  { group: "B", label: "CE8q8P", addr: "CE8q8PXB6wHPWRdUKH8RgPVQJaP3F41zXk5jKSu1EiFB" },
  // Group C (4w - Whale / 0-Second)
  { group: "C", label: "C1:8Rxdhd", addr: "8RxdhdbsQ7yxLdL2QMVVAypCMUeHicRwU6VFhpEePVhT" },
  { group: "C", label: "4BRpb5", addr: "4BRpb5hsYWRcwv7asWj3FffgEX3HzLKt5xidTkRueNnv" },
  { group: "C", label: "C6:9RDyxH", addr: "9RDyxHSPy7ngw4xb4JjaMfMcVfZgTarB88MQjr3oL6mH" },
  { group: "C", label: "CAEswt", addr: "CAEswtDpvnmjMe8sbiytUmX73trgC7H7vBmKDS5BcM5X" },
  // Group D (1w - Pre-IPO / USDC)
  { group: "D", label: "PreIPO:3T8cbi", addr: "3T8cbiQcfVd4ZxyEGtA2rZ9m6GyCvk9fNwCXsUzo4moE" },
];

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

function extractBaseMint(pool: Record<string, unknown>): string | undefined {
  const mx = asNonEmptyString(pool.tokenXMint);
  const my = asNonEmptyString(pool.tokenYMint);
  if (!mx || !my) return undefined;

  const tokenSol = extractTokenSolBaseMint(pool);
  if (tokenSol) return tokenSol;
  if (STABLE_MINTS.has(my) && mx !== WSOL_MINT && !STABLE_MINTS.has(mx)) return mx;
  if (STABLE_MINTS.has(mx) && my !== WSOL_MINT && !STABLE_MINTS.has(my)) return my;
  return undefined;
}

/** Strict Token/SOL pair: one side WSOL, the other not WSOL or a stablecoin. */
export function extractTokenSolBaseMint(pool: Record<string, unknown>): string | undefined {
  const mx = asNonEmptyString(pool.tokenXMint);
  const my = asNonEmptyString(pool.tokenYMint);
  if (!mx || !my) return undefined;
  if (mx === WSOL_MINT && my !== WSOL_MINT && !STABLE_MINTS.has(my)) return my;
  if (my === WSOL_MINT && mx !== WSOL_MINT && !STABLE_MINTS.has(mx)) return mx;
  return undefined;
}

/**
 * Aggregates open positions across all pools strictly per Token CA (`mint`).
 * One wallet holding multiple pools of the same mint counts once, marked
 * `inRange` if any of those pools is currently in-range.
 */
export function aggregateSmartLpOpen(
  walletResults: readonly SmartLpWalletOpenResult[],
): Map<string, SmartLpConfluence> {
  const byMint = new Map<
    string,
    {
      groups: Set<SmartLpGroup>;
      abcGroups: Set<SmartLpGroup>;
      totalWallets: number;
      inRangeWallets: number;
      oorOnlyWallets: number;
      totalBalSol: number;
      totalPnlSol: number;
    }
  >();

  for (const { wallet, pools } of walletResults) {
    const perMint = new Map<string, { inRange: boolean; balSol: number; pnlSol: number }>();

    for (const raw of pools) {
      if (!isRecord(raw)) continue;
      const mint = extractBaseMint(raw);
      if (!mint) continue;

      const countRaw = asFinite(raw.openPositionCount);
      const totalPos = countRaw !== undefined && countRaw > 0 ? countRaw : 1;
      const oorCount = Array.isArray(raw.positionsOutOfRange)
        ? raw.positionsOutOfRange.length
        : raw.outOfRange === true
          ? totalPos
          : 0;
      const poolInRange = totalPos > oorCount || raw.outOfRange === false;

      const current = perMint.get(mint) ?? { inRange: false, balSol: 0, pnlSol: 0 };
      if (poolInRange) current.inRange = true;
      current.balSol += asFinite(raw.balancesSol) ?? 0;
      current.pnlSol += asFinite(raw.pnlSol) ?? 0;
      perMint.set(mint, current);
    }

    for (const [mint, info] of perMint.entries()) {
      const rec = byMint.get(mint) ?? {
        groups: new Set<SmartLpGroup>(),
        abcGroups: new Set<SmartLpGroup>(),
        totalWallets: 0,
        inRangeWallets: 0,
        oorOnlyWallets: 0,
        totalBalSol: 0,
        totalPnlSol: 0,
      };
      rec.groups.add(wallet.group);
      if (wallet.group !== "D") rec.abcGroups.add(wallet.group);
      rec.totalWallets += 1;
      if (info.inRange) rec.inRangeWallets += 1;
      else rec.oorOnlyWallets += 1;
      rec.totalBalSol += info.balSol;
      rec.totalPnlSol += info.pnlSol;
      byMint.set(mint, rec);
    }
  }

  const out = new Map<string, SmartLpConfluence>();
  for (const [mint, rec] of byMint.entries()) {
    out.set(mint, {
      groups: [...rec.groups].sort(),
      abcGroupCount: rec.abcGroups.size,
      totalWallets: rec.totalWallets,
      inRangeWallets: rec.inRangeWallets,
      oorOnlyWallets: rec.oorOnlyWallets,
      totalBalSol: rec.totalBalSol,
      totalPnlSol: rec.totalPnlSol,
    });
  }
  return out;
}

export function formatSmartLpLine(confluence: SmartLpConfluence | undefined): string {
  if (!confluence || confluence.totalWallets === 0) {
    return "🧠 SmartLP 0 (Market murni)";
  }
  const groupTag = confluence.abcGroupCount > 0 ? `${confluence.abcGroupCount}/3` : "D";
  return `🧠 SmartLP ${groupTag} (${confluence.inRangeWallets}/${confluence.totalWallets} In · ${confluence.totalBalSol.toFixed(1)} SOL)`;
}

export function formatSmartLpCompact(
  confluence: SmartLpConfluence | undefined,
): string | undefined {
  if (!confluence || confluence.totalWallets === 0) return undefined;
  const tag = confluence.abcGroupCount > 0 ? `${confluence.abcGroupCount}/3` : "D";
  return `🧠 ${tag}`;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(items[index]!);
    }
  }

  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return out;
}

export async function fetchSmartLpWalletOpen(
  wallet: SmartLpWallet,
): Promise<{ result: SmartLpWalletOpenResult; ok: boolean; complete: boolean }> {
  const pools: unknown[] = [];
  let page = 1;
  let ok = false;
  let complete = true;
  let hasNext = false;

  while (page <= MAX_PAGES) {
    try {
      const url = `${PORTFOLIO_OPEN_URL}?user=${encodeURIComponent(wallet.addr)}&page=${page}&page_size=100`;
      const response = await fetch(url, {
        headers: { accept: "application/json", "user-agent": "gmgn-runner-alert/1.0" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const json: unknown = await response.json();
      if (!isRecord(json)) throw new Error("non-object JSON");
      if (!Array.isArray(json.pools)) throw new Error("missing pools array");
      pools.push(...json.pools);
      ok = true;
      hasNext = json.hasNext === true;
      if (!hasNext) break;
      page += 1;
    } catch (error) {
      complete = false;
      hasNext = false;
      log.warn(`smartlp fetch failed ${wallet.label}`, {
        page,
        error: error instanceof Error ? error.message : String(error),
      });
      break;
    }
  }

  if (!ok || hasNext) complete = false;
  return { result: { wallet, pools }, ok, complete };
}

let snapshot = new Map<string, SmartLpConfluence>();
let loaded = false;
let lastFetchedAt = 0;
let inflight: Promise<void> | null = null;

async function refresh(refreshMs: number): Promise<void> {
  if (inflight) return inflight;

  inflight = (async () => {
    const startedAt = Date.now();
    try {
      const fetched = await mapLimit(SMART_LP_WATCHLIST, CONCURRENCY, fetchSmartLpWalletOpen);
      const okCount = fetched.filter((item) => item.ok).length;
      if (okCount > 0) {
        snapshot = aggregateSmartLpOpen(fetched.map((item) => item.result));
        loaded = true;
        lastFetchedAt = Date.now();
        log.info("smartlp cache refreshed", {
          walletsOk: okCount,
          walletsTotal: SMART_LP_WATCHLIST.length,
          mints: snapshot.size,
          ms: Date.now() - startedAt,
        });
      } else {
        // Keep previous snapshot (if any) and retry after short backoff.
        lastFetchedAt = Date.now() - Math.max(0, refreshMs - RETRY_BACKOFF_MS);
        log.warn("smartlp refresh failed for all wallets, keeping previous snapshot", {
          mints: snapshot.size,
        });
      }
    } catch (error) {
      lastFetchedAt = Date.now() - Math.max(0, refreshMs - RETRY_BACKOFF_MS);
      log.warn("smartlp refresh error", error instanceof Error ? error.message : String(error));
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}

/**
 * Cold start awaits the initial load (safe catch so startup never crashes).
 * Subsequent stale checks trigger a non-blocking background refresh.
 */
export async function ensureSmartLpReady(opts: {
  enabled: boolean;
  refreshMs: number;
}): Promise<void> {
  if (!opts.enabled) return;
  if (!loaded && lastFetchedAt === 0) {
    await refresh(opts.refreshMs);
    return;
  }
  if (Date.now() - lastFetchedAt >= opts.refreshMs) {
    void refresh(opts.refreshMs);
  }
}

export function getSmartLpConfluence(mint: string): SmartLpConfluence | undefined {
  return snapshot.get(mint);
}