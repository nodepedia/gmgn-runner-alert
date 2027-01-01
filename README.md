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

## Cluster #5 Open Alert (read-only)

Jalur alert ketiga khusus 6 wallet berlabel `C5:` di `SMART_LP_WATCHLIST`:

- **Pemicu:** minimal `CLUSTER_ALERT_MIN_WALLETS` (default 2) wallet C5 berbeda membuka posisi LP baru pada mint `Token/SOL` yang sama dalam `CLUSTER_ALERT_WINDOW_MIN` (default 60) menit. Episode baru hanya dimulai saat mint berpindah dari 0 -> >=1 wallet C5 aktif; semua wallet menutup = episode ditutup.
- **Anti-spam:** cold-start seeding diam-diam (termasuk `--warmup` dan boot pertama), cooldown per mint `CLUSTER_ALERT_COOLDOWN_MIN` (default 240 menit) disimpan di SQLite `data/bot.db`. Fetch `portfolio/open` yang gagal untuk sebagian wallet mempertahankan state terakhir wallet itu agar tidak memicu episode palsu.
- **Polling:** 6 wallet C5 dicek tiap `CLUSTER_ALERT_REFRESH_MS` (default 90 detik), terpisah dari cache 18 Smart LP inti (tetap 4 menit).
- **Pagar Opsi A (fail-closed):** pool wajib DLMM `Token/SOL` non-blacklist milik C5; `top_holders_pct <= CLUSTER_ALERT_MAX_TOP10_PCT` (default 45%), dan data Top10 yang gagal diambil = ditolak (alasan tercatat di log). Sengaja **tanpa** batas `MIN_MARKET_CAP`, `MIN_AGE_HOURS`, `MIN_TOTAL_FEE_SOL`, `MIN_VOL5M_USD`, maupun Supertrend. `DRY_RUN=true` hanya mencetak pesan ke log.

Format pesan (peringatan hanya muncul bila perlu):

```
🧠 C5 OPEN · $TAPP · 2/6w (11m)
Pool 100/1% · TVL $84.3K · F30m 0.52%
MC $788K · Bal 2.1 SOL · In 2/2
[ 📋 Copy CA ] [ GMGN ] [ Meteora ]
```

`⚠️ Top10 XX%` hanya tampil bila Top10 `> 35%`; `⚠️ Low MC` hanya tampil bila MCap `< $750K` atau `MC n/a`.

### C5 Open Board (Live Board, edit 1 pesan)

- **Isi:** ringkasan unrealized (belum dicairkan) semua episode aktif di `cluster_open_episodes`, agregasi lintas-pool per `mint` dari respons `portfolio/open` yang sama (0 request tambahan ke Meteora). Diurutkan dari ROI SOL tertinggi, maksimal 25 baris, jam `HH:MM WIB`.
- **Syarat update:** `CLUSTER_ALERT_ENABLED=true`, `CLUSTER_BOARD_ENABLED=true`, detector sudah seeded, dan **6/6 wallet C5 sukses fetch** (fetch parsial menunda update ke siklus berikutnya). Jatuh tempo dicek per `chatId`; chat yang sudah sukses tidak diedit ulang saat chat lain masih retry. Simbol token dibersihkan dari newline/whitespace (maks 24 karakter) dan panjang pesan dijamin `<= 4096` karakter.
- **Interval:** `CLUSTER_BOARD_INTERVAL_MIN` (default 60 menit). `message_id` + `updated_at_ms` disimpan di tabel SQLite `cluster_board_state`.
- **Edit di tempat:** kirim pertama `sendMessage` senyap (`disable_notification`) ke `TELEGRAM_THREAD_CLUSTER`, berikutnya `editMessageText` di pesan yang sama. `message is not modified` dianggap sukses; pesan hilang/tak bisa diedit diganti 1 pesan baru; error 5xx/429/jaringan ditunda tanpa duplikat. Bot tidak memanggil `pinChatMessage`.
- **Episode 0 wallet** (menunggu konfirmasi close) diberi label `closing` dan tidak dihitung ke total aktif. `DRY_RUN=true` hanya mencetak board ke log.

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
🚀 $TWO · MC $2.30M · 🟢 ST
Pool 100/1% · TVL $62.5K · F30m 0.25%
Vol 5m $24.5K · PB -28.7%
🧠 SmartLP 3/3 (6/10 In · 102.6 SOL)
[ 📋 Copy CA ] [ GMGN ] [ Meteora ]
```

*(Angka `⚠️ Top10` hanya muncul bila konsentrasi holder teratas `> 35%`.)*

**Watchlist (tiap 30 menit):**

```
👀 Watchlist · 3 token · 15:30 WIB

1. $TWO · PB -29% · F30m 0.25% · 🧠 3/3
2. $THREE · PB -19% · F30m 0.44% · 🧠 2/3
3. $LAURA · PB -18% · F30m 0.08% · 🧠 1/3
[ 📋 $TWO ] [ 📋 $THREE ] [ 📋 $LAURA ]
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
| cluster | `CLUSTER_ALERT_ENABLED` / `CLUSTER_ALERT_MIN_WALLETS` / `CLUSTER_ALERT_WINDOW_MIN` | true / 2 / 60 |
| cluster | `CLUSTER_ALERT_COOLDOWN_MIN` / `CLUSTER_ALERT_MAX_TOP10_PCT` / `CLUSTER_ALERT_REFRESH_MS` | 240 / 45 / 90000 |
| cluster | `CLUSTER_CLOSE_ALERT_ENABLED` / `CLUSTER_CLOSE_CONFIRM_MIN` | true / 3 |
| cluster | `CLUSTER_BOARD_ENABLED` / `CLUSTER_BOARD_INTERVAL_MIN` | true / 60 |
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