# GMGN Runner Alert

Bot Telegram **read-only watcher** untuk memantau token Solana yang sedang trending di GMGN (window 5 menit), memenuhi filter pool **Meteora DLMM `Token/SOL`**, dan diperkaya **confluence 18 Smart LP**. Bot ini hanya mengirim alert pemantauan tanpa transaksi atau eksekusi on-chain.

## Filter keras

Semua harus lolos. Kalau salah satu gagal, token tidak masuk pesan apa pun.

| Filter | Field / Sumber | Aturan Default |
|---|---|---|
| Age | `creation_timestamp` (GMGN) | >= 12 jam |
| Market cap | `market_cap` (GMGN) | >= $750.000 |
| Total fees | `total_fee` (GMGN) | >= 30 SOL |
| DLMM Pool `Token/SOL` | `dlmm.datapi.meteora.ag/pools` | 1 pool non-blacklist `Token/SOL` |
| DLMM `bin_step` | `pool_config.bin_step` | >= 80 (`MIN_DLMM_BIN_STEP`) |
| DLMM TVL pool tunggal | `tvl` (tanpa DAMM v2 / USDC) | >= $20.000 (`MIN_TVL_USD`) |
| Fee/TVL 30 menit | Discovery `fee_active_tvl_ratio` (fallback `fees["30m"]/tvl`) | >= 0.03% (`MIN_DLMM_FEE_TVL_30M_PCT`) |
| Trader unik 30m | Discovery `unique_traders` | >= 10 (`MIN_DLMM_TRADERS_30M`) |
| Top-10 holder | Discovery `top_holders_pct` | <= 45% (`MAX_TOP10_HOLDERS_PCT`; warn `> 35%`) |
| Blacklist / Honeypot | GMGN `/v1/token/security` | == 0 |
| Mint & Freeze authority | `renounced_mint` & `renounced_freeze_account` | true |
| Smart LP min grup | Cache 18 wallet A/B/C | Default `0` (hanya badge & urutan watchlist) |

Bila API Meteora DLMM gagal dibaca saat filter Meteora aktif, kandidat dilewati (*fail-closed*) agar bot tidak mengirim alert buta.

## Dua jalur alert

Volume 5m **bukan filter**, tapi pembeda:

| Jalur | Syarat | Pengiriman |
|---|---|---|
| 🔥 **Runner** | semua filter + `vol 5m >= $20.000` | **real-time**, satu pesan per token |
| 👀 **Watchlist** | semua filter, `$5.000 <= vol 5m < $20.000` | **satu pesan tiap 30 menit** (maks 15 token) |
| — | vol 5m `< $5.000` | tidak dilaporkan (hanya `belowWatchlist` di log) |

Runner punya cooldown `COOLDOWN_MINUTES` (default 60). Watchlist **tanpa cooldown**, diurutkan berdasarkan jumlah grup Smart LP (A/B/C), jumlah wallet *in-range*, Fee/TVL 30m, lalu volume 5m.

Runner yang lolos masih melewati **Supertrend** (default nyala, candle tertutup terakhir dari pool DLMM `Token/SOL` terpilih). Watchlist tidak memakai gerbang ini kecuali `SUPERTREND_WATCHLIST=true`.

## Alur

```
Background cache: 18 Smart LP Inti (A:8, B:5, C:4, D:1) tiap 4 menit (dlmm.datapi/portfolio/open)

GMGN /v1/market/rank (interval 5m, limit 100, order volume)   tiap 30 detik
  -> prefilter age >= 12h + market cap >= $750K
  -> /v1/token/info      (total_fee >= 30 SOL, volume_5m)
  -> vol 5m < $5K ? drop
  -> Meteora DLMM pools  (Token/SOL, bin_step >= 80, TVL >= $20K, fee30m > 0; fail-closed)
  -> /v1/token/security  (blacklist, honeypot, renounced)
  -> Meteora Discovery 30m (fee_active_tvl_ratio >= 0.03%, unique_traders >= 10, top_holders_pct <= 45%)
  -> Smart LP lookup 0ms dari cache (filter opsional SMART_LP_MIN_GROUPS)
  -> OHLCV 1h (24 bar) untuk hitung Pullback 24h (PB24h)
  -> vol 5m >= $20K ? runner (+ Supertrend 5m bullish) : watchlist digest 30m
```

## Format alert

**Runner (real-time):**

```
🚀 $THREE — Runner Alert

MC $1.05M · Vol 5m $42.3K · PB24h -18.7% · ST 🟢 bullish
Pool 80/1% · TVL $21.4K · F30m 0.44% ($93) · Trd30m 37 · Top10 13.0%
🧠 SmartLP: 2/3 grup (A+B · 2/3 In · 15.0 SOL)
[ 📋 Copy CA ] [ GMGN ] [ Meteora ]
```

**Watchlist (tiap 30 menit):**

```
👀 Watchlist · 2 token · 20:15 WIB
semua filter lolos · $5.0K ≤ vol 5m < $20.0K

1. $THREE · MC $1.05M · vol $12.4K · 80/1% F30m 0.44% · PB -18.7% · 🧠 2/3 (2/3 In)
2. $LAURA · MC $1.45M · vol $8.2K · 100/2% F30m 0.08% · PB -18.0% · 🧠 1/3 (3/3 In)
[ 📋 $THREE ] [ 📋 $LAURA ]
```

Bot ini **hanya memantau** (read-only watcher) dan tidak memiliki fitur/tombol transaksi on-chain.

## Setup

Butuh **Node >= 22.5** (memakai `node:sqlite` bawaan).

```bash
npm install
cp .env.example .env
cp strat.conf.example strat.conf
npm run build
npm test
node dist/index.js --show-config
npm run test:telegram
npm run warmup
npm run once
npm start
```

## `strat.conf` (hot reload)

Edit `strat.conf` kapan saja; perubahan aktif di siklus berikutnya tanpa restart (kecuali `DB_PATH`).

| Grup | Key | Default |
|---|---|---|
| gmgn | `GMGN_MIN_GAP_MS` / `GMGN_MAX_GAP_MS` / `GMGN_RANK_SETTLE_MS` | 1000 / 5000 / 800 |
| filter | `TRENDING_INTERVAL` / `TRENDING_LIMIT` / `TRENDING_ORDER_BY` | 5m / 100 / volume |
| filter | `MIN_AGE_HOURS` / `MIN_MARKET_CAP` / `MIN_TOTAL_FEE_SOL` | 12 / 750000 / 30 |
| filter | `MIN_VOL5M_USD` / `MIN_WATCHLIST_VOL5M_USD` / `MIN_TVL_USD` | 20000 / 5000 / 20000 |
| filter | `MIN_DLMM_BIN_STEP` / `MIN_DLMM_FEE_TVL_30M_PCT` | 80 / 0.03 |
| filter | `MIN_DLMM_TRADERS_30M` / `MAX_TOP10_HOLDERS_PCT` / `ATH_TOLERANCE` | 10 / 45 / 0.98 |
| smartlp | `SMART_LP_ENABLED` / `SMART_LP_REFRESH_MS` / `SMART_LP_MIN_GROUPS` | true / 240000 / 0 |
| runtime | `POLL_INTERVAL_MS` / `MAX_CANDIDATES_PER_CYCLE` / `COOLDOWN_MINUTES` | 30000 / 35 / 60 |
| runtime | `DRY_RUN` / `DB_PATH` | false / data/bot.db |
| cache | `INFO_CACHE_MS` / `SECURITY_CACHE_MS` / `METEORA_CACHE_MS` | 55000 / 3600000 / 180000 |
| supertrend | `SUPERTREND_ENABLED` / `SUPERTREND_SOURCE` / `SUPERTREND_FALLBACK_GMGN` | true / meteora / false |
| supertrend | `SUPERTREND_ON_ERROR` / `SUPERTREND_WATCHLIST` | skip / false |
| supertrend | `SUPERTREND_PERIOD` / `SUPERTREND_MULTIPLIER` / `SUPERTREND_TIMEFRAME` | 10 / 3 / 5m |
| supertrend | `SUPERTREND_CANDLES` / `SUPERTREND_CACHE_MS` | 60 / 240000 |
| report | `REPORT_MODE` / `REPORT_WINDOW_MINUTES` / `WATCHLIST_MAX` | digest / 30 / 15 |
| report | `REPORT_TIMEZONE` / `REPORT_TZ_LABEL` | Asia/Jakarta / WIB |

## Catatan & Rate Limit

- GMGN dibatasi berbasis IP (~5 unit, isi ulang ~1 unit/detik), sehingga `Pacer` menjaga jarak minimal `1000 ms` antar request GMGN.
- Semua pemanggilan Meteora (`pools`, `discovery`, `ohlcv`, `portfolio/open`) memakai API publik tanpa API key dan tidak memakan kuota GMGN.
- `fee_active_tvl_ratio` dari Meteora Discovery API sudah dalam satuan persen (contoh `0.0794` berarti `0.0794%` per 30 menit).
- `Top-10` dari Meteora Discovery (`top_holders_pct`) adalah data holder teratas token yang bisa mencakup alamat pool DEX tertentu.
- State dedupe/cooldown dan cache SQLite disimpan di `data/bot.db`.