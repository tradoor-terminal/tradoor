<p align="center">
  <a href="https://tradoorterminal.com/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="web/public/logo-full-dark.svg">
      <img src="web/public/logo-full.svg" width="220" alt="Tradoor Terminal">
    </picture>
  </a>
</p>

<p align="center">
  <b>A high-performance, open-source trading terminal in the browser.</b><br>
  Charts, market profile, footprints, an order book heatmap, a DOM, a screener, alerts, your own indicators, backtests and an order ticket, drawn by a Rust engine in WebAssembly, live from twenty-six exchanges.
</p>

<p align="center">
  <img alt="Rust and WebAssembly" src="https://img.shields.io/badge/Rust-WebAssembly-b7410e?style=flat-square&logo=rust">
  <img alt="WebGL2" src="https://img.shields.io/badge/WebGL2-OffscreenCanvas-990000?style=flat-square&logo=webgl&logoColor=white">
  <img alt="SolidJS" src="https://img.shields.io/badge/UI-SolidJS-2c4f7c?style=flat-square&logo=solid&logoColor=white">
  <img alt="PostgreSQL 18" src="https://img.shields.io/badge/PostgreSQL-18-336791?style=flat-square&logo=postgresql&logoColor=white">
  <img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-3a3a3a?style=flat-square">
  <a href="https://github.com/tradoor-terminal/tradoor/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/tradoor-terminal/tradoor?style=flat-square&color=aafd35&labelColor=3a3a3a"></a>
</p>

<p align="center">
  <a href="https://tradoorterminal.com/"><img alt="Open Tradoor Terminal" src="https://img.shields.io/badge/Open%20tradoor-tradoorterminal.com-aafd35?style=for-the-badge&labelColor=070907" height="36"></a>
</p>

<p align="center">
  <a href="https://discord.gg/zCaWsFpXq4"><img alt="Join the tradoor Discord" src="https://img.shields.io/badge/Discord-Join-5865F2?style=for-the-badge&logo=discord&logoColor=white&labelColor=070907" height="36"></a>
  <a href="https://t.me/tradoorterminal"><img alt="tradoor announcements on Telegram" src="https://img.shields.io/badge/Telegram-News-26A5E4?style=for-the-badge&logo=telegram&logoColor=white&labelColor=070907" height="36"></a>
  <a href="https://t.me/+atMVUetB5DE5Y2E1"><img alt="tradoor chat on Telegram" src="https://img.shields.io/badge/Telegram-Chat-26A5E4?style=for-the-badge&logo=telegram&logoColor=white&labelColor=070907" height="36"></a>
</p>

<p align="center">
  <a href="https://ko-fi.com/rsalianto"><img alt="Support tradoor on Ko-fi" src="https://img.shields.io/badge/Ko--fi-Support%20tradoor-72A4F2?style=for-the-badge&logo=kofi&logoColor=white&labelColor=070907" height="36"></a>
  <a href="https://github.com/sponsors/rsalianto"><img alt="Support tradoor on GitHub" src="https://img.shields.io/badge/GitHub-Support%20tradoor-DB61A2?style=for-the-badge&logo=githubsponsors&logoColor=white&labelColor=070907" height="36"></a>
</p>

<p align="center">
  <a href="https://trendshift.io/repositories/324109?utm_source=trendshift-badge&amp;utm_medium=badge&amp;utm_campaign=badge-trendshift-324109" target="_blank" rel="noopener noreferrer"><img src="https://trendshift.io/api/badge/trendshift/repositories/324109/daily?language=Rust" alt="tradoor-terminal%2Ftradoor | Trendshift" width="250" height="55"/></a>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#frost-script">Frost Script</a> ·
  <a href="#run-it">Run it</a> ·
  <a href="#self-hosting">Self-hosting</a> ·
  <a href="#keeping-your-keys-safe">Key safety</a> ·
  <a href="#security">Security</a> ·
  <a href="#disclaimer">Disclaimer</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="https://github.com/tradoor-terminal/tradoor/discussions">Discussions</a> ·
  <a href="https://discord.gg/zCaWsFpXq4">Discord</a> ·
  <a href="https://t.me/tradoorterminal">Telegram</a>
</p>

https://github.com/user-attachments/assets/b2c01779-4422-43ef-a779-b952d131a8eb

**⚡ Light and fast.** The chart engine is Rust in a Web Worker, drawing with WebGL2 on an OffscreenCanvas, so the page thread never touches a candle. A minute chart with months behind it costs what one opened today does.

**📊 Order flow and market profile.** A DOM and a tape on every exchange, an order book heatmap under the candles, TPO profiles by session, footprints with bid and ask at every price, liquidations and net taker flow.

**🔥 Live from the source.** Twenty-six exchanges streamed straight to the browser: trades fold into the forming bar and order books fill the DOM, from one-second bars to a year.

**❄️ Your own indicators.** Frost Script, a small language that can only draw on its chart, with a Community to share scripts in.

**🔔 Alerts that keep watching.** RSI, Stoch RSI, crosses, MACD, Bollinger, VWAP, volume or your own Frost Script, on one market or a whole watchlist, weighed on the server and sent to Telegram, Discord or your phone with tradoor closed.

**🧪 Backtests in your browser.** Rules picked from lists or a Frost Script strategy, filled with each exchange's fees, slippage and funding, beside the chart or under it.

**✏️ 62 drawing tools.** Fibonacci, channels, pitchforks, Gann, anchored VWAP, volume profiles, long and short positions, kept with the market on every chart of it.

**🎯 Orders from the chart.** A ticket, the chart, the DOM and hotkeys send your orders to your own exchange account. They are signed in your browser, and the secret key never leaves it.

**📓 Journal and training.** Every position you draw becomes a trade that price settles, and a paper account trades Binance's perpetuals at live prices.

**🔓 Free and open.** AGPL-3.0, and one Docker image to host it yourself.

> **Tradoor Terminal is software.** It is not a financial service. It gives no advice, holds no money, manages no account and makes no decision for you: what to trade, when, and whether to trade at all is yours alone. Read the [disclaimer](#disclaimer).

## Features

### Charts and workspace

<p align="center">
  <img src="docs/screenshots/charts.webp" alt="Six charts on one screen: BTCUSDT 4h with RSI and Stoch RSI, BTCUSDT 1h as TPO profiles, ETHUSDT, SOLUSDT, BTCUSDT spot and BTCUSDT on Bybit, with the watchlist, liquidations and values beside them" width="100%">
</p>

- Up to 20 charts at once; symbol, interval, crosshair and time kept in step
- Panels split, tab and dock by drag; layouts saved by name
- One second to a year, tick and range bars, and timeframes of your own (7m, 3h, 5D, 18M…); linear, log or inverted, bar replay on any chart
- Panes that move, fold and maximize, the price scale on either side with every label and line to show or hide, a watermark, grid and candle colours of your own
- Drawings belong to the market and show on every chart and timeframe of it
- Ctrl+Z brings back a drawing, or an indicator taken off a chart with its settings
- Watchlists with columns of your choice, 25 themes, a US economic calendar, and shortcuts you can change
- Signed in with Telegram or Discord, the same workspace on every device
- tradoor messenger: one public room for everyone on the site, with how many are online
- Thirteen languages, chosen in Settings: English, Spanish, French, Portuguese, Russian, Turkish, Chinese, Japanese, Korean, Thai, Vietnamese, Indonesian and Malay

### Dock

<p align="center">
  <img src="docs/screenshots/dock.webp" alt="Two BTCUSDT charts, candles with RSI and a footprint, with the dock at the right edge: an icon each for the watchlist, DOM, tape, liquidations and screener, and the liquidations panel slid out over the charts" width="100%">
</p>

- Put any panel in the dock and it becomes an icon at the edge, the charts taking its room
- A click slides it out over the charts, another puts it away; it goes back to its place in the layout whenever you like
- Left, right or bottom, with an icon you pick

### Desktops

<p align="center">
  <img src="docs/screenshots/desktops.webp" alt="Three desktops named Swing, MTF and Scalp in the top bar, MTF on screen: four BTCUSDT charts on 4h, 1h, 15m and 5m beside the watchlist and liquidations" width="100%">
</p>

- Up to ten desktops, each a whole layout of its own with its own colours, like the virtual desktops of Linux
- Alt+1…9 (Alt+0 for the tenth) or a click on the strip in the top bar; double-click to rename one, right-click to close it
- Only the desktop on screen draws: the last two left stay paused and come back at once, the rest cost a few kB of saved layout each
- Each browser tab shows its own desktop, so two monitors can show two desktops, and the tabs' changes merge desktop by desktop
- Streams are shared: one exchange socket per venue and one trade feed per market, however many charts and desktops use them

### Themes

<p align="center">
  <img src="docs/screenshots/themes.webp" alt="The same BTCUSDT 4h chart in six themes: Ink on Paper, a white chart with white and black candles on a dark page; Cobalt Night, black with white and blue candles; Hyperliquid; Daylight, all white with green and red candles; Sketchbook, white with green and rose candles outlined in charcoal; and Binance" width="100%">
</p>

25 themes, each picked whole in Settings: dark, light, light charts on a dark page, black and white candles, and the looks of the Binance, Bybit, Hyperliquid and trade.xyz apps. Every colour can be changed after, and the theme is kept with the workspace, so it follows your account.

### Twenty-six exchanges

<p align="center">
  <img src="docs/screenshots/exchanges.webp" alt="The symbol search for BTC: its spot and perpetual markets on Binance, OKX, Bybit, Gate, MEXC, Deribit, Hyperliquid, Bitget and on, each with its price, change and volume, the busiest first, with tabs for crypto, stocks, ETFs, indices, forex and commodities" width="100%">
</p>

Binance, Bybit, OKX, Bitget, Kraken, Hyperliquid, Lighter, Gate, Aster, HTX, Bitfinex, Deribit, Coinbase, Bitstamp, BingX, BloFin, Bitunix, Upbit, Bithumb, KuCoin, Crypto.com, HashKey, MEXC, WOOFi Pro, Nado and Poloniex: some 25,500 spot and perpetual markets in one search, grouped as crypto, stocks, ETFs, indices, forex and commodities. Also TOTAL, TOTAL2, TOTAL3, BTC.D and the other market measures, the VIX, Indonesia's IHSG, and the S&amp;P 500 and Nasdaq-100 as trade.xyz perpetuals.

### Screener

<p align="center">
  <img src="docs/screenshots/screener.webp" alt="The screener: 1,800 markets with a day's sparkline, price, 5-minute, 1-hour and 24-hour change, volume, open interest and its change, and funding, beside a BTCUSDT and an ETHUSDT chart" width="100%">
</p>

- 1,800 perpetuals on Binance, Bybit, OKX, Bitget and Hyperliquid, crypto and stocks, indices and commodities, at live prices
- Sort by any column: change over 5 minutes, an hour or a day, volume, open interest and its change, funding
- Click a row and the linked charts follow it

### Indicators

<p align="center">
  <img src="docs/screenshots/indicators.webp" alt="The indicator picker: a search box, the Built-in, Community and My scripts tabs, favourites, the built-ins by what they are for, and New Frost Script" width="440">
</p>

Built-in, Community and My scripts in one searchable picker, and New Frost Script to write your own. EMA ribbon, EMA 200, RSI, Stoch RSI, MACD, Bollinger Bands, Keltner, Ichimoku, VWAP and VWAP levels, anchored VWAP, volume delta, cumulative volume delta (CVD) and CVD aggregated across exchanges, on-balance volume (OBV), volume profile, key levels, swing structure map, sessions, moon phases and open interest, each with its own settings, and those saved as the default it starts with. VWAP takes its anchor, price source, offset, bands in deviations or percent, and a timeframe of its own.

### Aggregated indicators

<p align="center">
  <img src="docs/screenshots/aggregated.webp" alt="BTCUSDT on 1h over four panes: volume, liquidations and funding added up across exchanges, and the Coinbase premium" width="100%">
</p>

One pane for the whole market instead of one exchange:

- **Aggregated Volume, CVD, Liquidations and Funding**, added up over the exchanges you tick, with their settings in coins or dollars
- **OB Depth**: whether bids or asks weigh more within 1%, 2.5% or 5% of the price, over up to fifteen order books, for BTC, ETH and SOL
- **Coinbase Premium** and **Long/Short Ratio**
- Written in Frost Script, so you can open the source and change a copy

### Drawing tools

<p align="center">
  <img src="docs/screenshots/drawings.webp" alt="A Fibonacci retracement drawn over BTCUSDT's fall on the hourly chart, each level shaded and priced, with the drawing tools down the left side" width="100%">
</p>

- 62 kinds: lines, rays, channels, pitchforks, Fibonacci retracement, extension, fan and time zones, Gann box and fan, shapes, brushes, arrows, notes, price and date ranges, forecasts and bar patterns
- Anchored VWAP with bands, a fixed range volume profile with delta and up to 1,000 rows, and an anchored volume profile
- Long and short positions with targets and stops, each one a journal trade
- An object tree to hide, clone, group and delete them; styles saved by name, and a favourites bar
- Drawn in indicator panes too, on their own values; a drawing belongs to its market and shows on every chart and timeframe of it

### DOM and tape

<p align="center">
  <img src="docs/screenshots/dom-tape.webp" alt="The DOM for BTCUSDT on Binance with its columns filled: volume, bids, sold, price, bought, asks and Pull/Stack at each price with totals under them, between a 5-minute footprint and the tape with its big trades lit" width="100%">
</p>

The order book by price on every exchange: bids, asks, what traded at each price, a volume profile and Pull/Stack. Columns go in any order, and the whole session's profile can be added with its POC, value area, VWAP and open. The tape prints every trade and lights the big ones, and can fold in the same coin's trades from other exchanges, spot, perpetual or both, each row with its exchange's mark.

### Order book heatmap

<p align="center">
  <img src="docs/screenshots/heatmap.webp" alt="A 1-minute BTCUSDT chart over the order book heatmap: bright bands where large resting orders sat, minute by minute, and the book's depth on the right edge" width="100%">
</p>

- The order book's resting size under the candles, minute by minute, so you see where the liquidity sat and when it was pulled
- Aggregated across exchanges; the book's sides together, apart, bids only or asks only
- History kept by the server for the BTC, ETH and SOL perpetuals, read back from Binance's archive; any other coin is kept in your own browser
- A lens that shows the size at a price, under the cursor or a finger

### Market profile and footprint

<p align="center">
  <img src="docs/screenshots/tpo.webp" alt="Three days of BTCUSDT TPO profiles on 30-minute letters, in the Ink on Paper theme: each half hour its own letter, the point of control, value area high and low, initial balance, single prints and the poor low marked" width="100%">
</p>

<p align="center">
  <img src="docs/screenshots/footprint.webp" alt="A 15-minute BTCUSDT footprint chart: sold and bought at every price side by side, a volume profile at the right, and a table of each bar's volume, delta and delta percent" width="100%">
</p>

- TPO profiles by day, week, month or session, with value area, POC, single prints and poor highs and lows
- Footprints as delta, bid and ask, volume, cluster or ladder, with a per-bar table
- Footprint history kept on the server for BTC and ETH; any other coin is recorded in your own browser, and a right-click fills an empty bar from Binance's trade history

### Bar replay

<p align="center">
  <img src="docs/screenshots/replay-footprint.webp" alt="A 15-minute BTCUSDT footprint in bar replay: the replay controls with play, one step forward, speed, step size and the date the chart stands at, the REPLAY badge, and every bar after it hidden, the per-bar table of volume and delta under the cells" width="100%">
</p>

- Pick a bar on any chart and everything after it is hidden; play the market forward from there, or a step at a time
- Half a step to ten steps a second, each step a whole bar or, where the chart's base bars are shorter, part of one: a 4-hour bar can fill in an hour at a time
- On candles and footprints alike, the indicators and the footprint's table moving with the bars; Jump to real-time brings the chart back to now

### Alerts

<p align="center">
  <img src="docs/screenshots/alerts.webp" alt="A new indicator alert for BTCUSDT: Stoch RSI %K crossing up through %D on 1h, and how often it would have fired in the last 1000 bars, with the latest times" width="100%">
</p>

- Indicator alerts on the chart's studies with your settings, or EMA, SMA, RSI and Bollinger at any length without adding them: oversold and overbought, divergences, crosses, MACD signal and histogram, bands, VWAP and last period's levels, volume spikes and price moves
- Up to four conditions, all or any of them; ready-made presets, yours from the chart and tradoor's
- How often it would have fired over the last 1,000 bars, before you save it
- One rule on a whole watchlist, each market firing on its own, and your own Frost Script with `alert()`
- Price alerts once or every time, re-armed when the price goes back
- From 15 minutes up on Binance, Bybit, OKX, Bitget, BingX and Hyperliquid they run on the server, 24/7, to Telegram, Discord or a browser notification; shorter ones and other exchanges run in your open tab, which says so
- Ten alert sounds made in the browser, for alerts, liquidations and big trades

### Liquidations, flow and signals

<p align="center">
  <img src="docs/screenshots/liquidations.webp" alt="BTCUSDT on 1h with liquidations added up across exchanges under it, beside the liquidation map, an estimate of where leveraged positions would be closed by price and exchange, and the liquidations panel with its totals and tape" width="100%">
</p>

- Liquidations from every perpetual exchange that publishes them, as a tape, totals and a feed on the chart
- A liquidation map: an estimate, from open interest and assumed leverage, of where positions would be liquidated. It is a model, not a reading of anyone's positions
- Net taker flow per exchange, spot and perpetual: BTC and ETH on 24 markets from the server, any other coin counted in your browser
- A screener for three-drive patterns across 200 coins, with Telegram alerts

### Journal

<p align="center">
  <img src="docs/screenshots/journal.webp" alt="The journal's dashboard: net P&L, win rate, equity curve, P&L calendar and the latest trades" width="100%">
</p>

- Every long or short position you draw is a journal trade, settled by price
- A dashboard: P&amp;L, win rate, equity curve, calendar in money or R, by pair, side or strategy

### Order system

<p align="center">
  <img src="docs/screenshots/order.webp" alt="The order ticket on the Training paper account: a Scale ladder of seven buys and seven sells with its average entry and what it loses if stopped, beside the DOM, and a BTCUSDT chart with the position, its take profit, its stop and a resting order drawn on it" width="100%">
</p>

<p align="center"><sub>Shown on the paper account of Training, not on real money.</sub></p>

- Market, limit and stop orders, and Chase, TWAP, Scale, Swarm and Basket, each explained in the ticket before you use it
- Sent from the ticket, the chart, the DOM or hotkeys; positions, orders, TP and SL are lines you drag
- Limits you set for yourself: the most one order may be worth, how far from the price, how much slippage; a kill switch and a circuit breaker that cancel your orders and close your positions at the market
- Accounts are yours, on the exchange. On tradoorterminal.com, signed-in readers can connect Bitget; Hyperliquid, Lighter and Gate are open on a server you [run yourself](#local-mode)
- Every order starts with you: a click, a key, an algo you started or a protection you turned on. Algos run in your open tab and stop when it closes

tradoor passes your order to the exchange and shows what the exchange answers. It does not choose or recommend trades. Orders are real money: try them in Training first, and read [Keeping your keys safe](#keeping-your-keys-safe) before you connect an account.

### Training

<p align="center">
  <img src="docs/screenshots/training.webp" alt="Training: a 5-minute BTCUSDT chart with a long position, its take profit, stop and a limit order as lines, the order ticket beside it, and the open positions under it, all on a 100,000 USDT paper account" width="100%">
</p>

- 100,000 USDT of paper money on any of Binance's USDT perpetuals, at live prices, with fees, funding and liquidation
- The same ticket, DOM and order lines the real accounts use, so you learn them with nothing at stake
- Paper results say nothing about real ones: a real order can fill worse, or not at all

### Strategy tester

<p align="center">
  <img src="docs/screenshots/strategy.webp" alt="The strategy tester under a 1-hour BTCUSDT chart: an EMA crossover, its entries and exits as arrows with price and result, and the summary: net profit -20.28% against buy and hold -45.43%, drawdown, profit factor, win rate, expectancy, Sharpe, CAGR and costs" width="100%">
</p>

<p align="center">
  <img src="docs/screenshots/strategy-beside.webp" alt="The strategy tester's Strategy tab: templates, which way it trades, the MACD buy rule picked from lists, the money and leverage, and how far back it tests" width="100%">
</p>

- Backtest any chart in your browser: start from a template, pick rules from lists, or write a Frost Script strategy
- Each rule set reads back as a sentence, and the tester sits beside the chart or under it
- Filled at the next open, with each exchange's fees, slippage, funding and liquidation; a bar that hit both stop and target is decided by its 1m bars
- What the chart holds, a few months, years, a market's whole history or from a date, up to 100,000 bars
- Report: figures against buy and hold, trades on the chart, equity, drawdown, months, Monte Carlo
- Optimizer with a held-out part of the bars, the same strategy on other markets, forward testing, order notices and shareable links

### On a phone

<p align="center">
  <img src="docs/screenshots/mobile.webp" alt="tradoor on a phone: a 15-minute BTCUSDT chart with RSI and Stoch RSI, and the market, timeframe and drawing tools in the bottom bar" width="260">
</p>

The same terminal with touch gestures, on any browser with WebGL2, and a 2D canvas where there is none.

<p align="center">
  <img src="docs/screenshots/mobile-two.webp" alt="tradoor on a phone with two charts, one over the other: BTCUSDT 1h on top, its name lit as the chart in use, ETHUSDT 15m under it, and one bottom bar with the market, the timeframe and the desktop on a small monitor" width="260">
</p>

Two charts one over the other, each with its own market and timeframe, and one bottom bar for the chart last tapped. The desktops are there too: the monitor in the bottom bar shows which one, and a tap lists them all.

## Frost Script

```
input length = 20 min 2 max 500 "Length"
average = ema(close, length)
plot(average, "Average", blue)
mark(crossover(close, average), "Up", below, green)
```

tradoor's own language for indicators.

<p align="center">
  <img src="docs/screenshots/frost.webp" alt="EMA Cross's settings on the Source tab: what it does in a sentence, its whole Frost Script source with an alert on each cross, and Open a copy in Frost Script" width="440">
</p>

- **Draws:** lines, histograms, levels, fills, marks, labels, boxes, a table, background shading and candle colours.
- **Language:** texts, lists, your own functions, loops, and colours as `#hex` or `rgb()`.
- **Settings:** numbers, tick boxes, colours, choices and dates, like any built-in.
- **Alerts:** `alert(condition, "Text")` marks the bars where it held and makes the script an alert of its own, on one market or a watchlist, weighed at each close on the server or in your tab.
- **Other markets:** `cvd("bybit-perp")`, `close("okx-spot:ETH")` and the like read another exchange's market on the chart's bars, loaded and streamed when first read.
- **Built-ins as source:** most built-ins are written in Frost Script, EMA Cross and SMA Cross with their alerts among them. Open one's settings and the Source tab shows it, giving the same numbers. The five that need more than candles and their buyers say why.
- **Strategies:** `long`, `short`, `exit`, `stop` and `target` make a script a strategy for the strategy tester.
- **From Pine Script v6:** the editor copies instructions for an AI chat (Claude, ChatGPT, Gemini…) that converts a Pine v6 indicator or strategy. A conversion pasted with its line breaks lost, or with Pine left in it, is mended on the spot.
- **Community:** share a script under your username, with a description. Every public one has its chart on the [showcase](https://tradoorterminal.com/community.html).
- **Docs:** the [reference](https://tradoorterminal.com/doc.html) has the whole language.

A script can only draw on its chart. It runs in a WebAssembly module that imports nothing, has no way to reach the network, the page or an account, and is held to limits on depth, memory and work. The worst a script can do is draw a wrong line. How it is built: [crates/frost-script](crates/frost-script/README.md).

## Run it

Needs Rust 1.95 with `wasm32-unknown-unknown`, `wasm-bindgen-cli` 0.2.128, Deno 2 and Docker (`wasm-opt` optional).

```sh
cp .env.example .env          # choose a database password
docker compose up -d          # PostgreSQL 18 on 127.0.0.1:5438
./scripts/build-wasm.sh       # chart engine and Frost Script module
cargo build --release

set -a; . ./.env; set +a
./target/release/tradoor-backfill binance-perp:BTCUSDT --from 2021-09-01 --track
./target/release/tradoor-recorder &
./target/release/tradoor-server

cd web && deno install && deno task dev   # http://127.0.0.1:5173
```

Markets are written `venue:SYMBOL`, for example `binance-perp:BTCUSDT`. One not backfilled still charts, from the exchange's REST API.

Tests: `cargo test`, then in `web/`: `deno task check`, `deno task test`, and `deno task size` after `deno task build`.

Keys: `a–z` symbol · `← →` timeframe · `/` or `Ctrl K` commands · `?` help · `Esc` cancel · `Delete` remove a drawing.

## Local mode

Your own tradoor, on a desktop, a home server or a VPS, with no Telegram or Discord bot. The server keeps one account, yours, and every browser you open it in signs in to that account. The journal, training, saved layouts, favourites, Frost Scripts, alerts and flow then work as they do on tradoorterminal.com, and every device shows the same data.

**With Docker:** nothing else to install.

```sh
cp .env.example .env     # set POSTGRES_PASSWORD and TRADOOR_LOCAL_PASSWORD (12+ characters)
docker compose -f compose.local.yml up -d --build
```

Open http://127.0.0.1:8080 and enter the password once in each browser. The first build takes a while.

**Without Docker:** the tools from [Run it](#run-it), then:

```sh
cp .env.example .env && docker compose up -d   # PostgreSQL only
./scripts/build-wasm.sh && cargo build --release
(cd web && deno install && deno task build)

set -a; . ./.env; set +a
./target/release/tradoor-recorder &
TRADOOR_LOCAL_MODE=true TRADOOR_WEB_DIR=./web/dist ./target/release/tradoor-server
```

Open http://127.0.0.1:8080. A browser on the same machine signs in automatically, with no password.

**Updating.** Your data lives in PostgreSQL and the data folder, which an update leaves alone. Database changes apply themselves when the server starts, and browsers stay signed in. A backup first costs a minute (without Docker for the app, drop `-f compose.local.yml`):

```sh
docker compose -f compose.local.yml exec postgres pg_dump -U tradoor tradoor > tradoor-backup.sql
```

With Docker, pull and rebuild; the containers restart on the new version:

```sh
git pull
docker compose -f compose.local.yml up -d --build
```

Without Docker, pull, rebuild all three parts, then stop and start the server and the recorder:

```sh
git pull
./scripts/build-wasm.sh && cargo build --release
(cd web && deno install && deno task build)
```

Reload the page afterwards. If a tab still shows the old version, a hard reload (Ctrl+Shift+R) fetches the new one. To go back, `git checkout` an earlier release tag and run the same steps. A newer version's database changes are not undone, so if the older server will not start, restore the backup into a fresh database.

**Who gets in.** Local mode has no guests. A request that names a browser without a session is refused, and that covers everything that belongs to someone: drawings, layouts, alerts, the journal, training. What belongs to no one stays open, as on any tradoor server: the page, the `/data` history files, and the shared market data (catalogue, relay, heatmap).

| From | Without `TRADOOR_LOCAL_PASSWORD` | With it |
|---|---|---|
| A browser on the server's machine | signs in automatically | enters the password once |
| Another device, through a proxy, or in Docker | refused | enters the password once |

"The server's machine" is checked strictly. The connection must come from loopback, carry no proxy header, and the page must be on `localhost` or `127.0.0.1`. A reverse proxy or a hostile page that points a domain at 127.0.0.1 therefore cannot get in. Wrong passwords are limited to 8 per address and 64 in total per 15 minutes. Settings → Account → **Sign out everywhere** ends every browser's session, for example after losing a phone.

**On a VPS or your network:** set the password, and put HTTPS in front so it never travels in clear text (`deploy/nginx` works as it is, or Caddy). On a machine other people can log in to, set the password even for local use. Anyone who can open a connection from that machine counts as being on it.

**Bots are optional.** With `TRADOOR_TELEGRAM_TOKEN` or the Discord keys set, Telegram or Discord can be linked to your account in Settings to receive alerts. They are never used to sign in. Browser push alerts need no keys.

**Secret keys and wallet keys** for the order system never reach the server, in local mode or not. Bitget and Gate requests pass through it with the API key and, for Bitget, its passphrase; it keeps neither. The keys are encrypted in the browser that added them, and the browser only allows that on HTTPS or on `localhost`/`127.0.0.1`. A phone opening the server as `http://192.168.x.x` can chart but cannot add a trading account; HTTPS in front fixes that.

## How it's built

- **Engine:** Rust to WebAssembly (about 165 kB gzip) in a Web Worker, WebGL2 on an OffscreenCanvas.
- **History:** columnar partition files, about 16 bytes a minute: five years of BTCUSDT minutes in 42 MB, cached by the browser for a year.
- **Live:** exchange WebSockets straight to the browser; the server relays only when a browser can't reach an exchange.
- **Frost Script:** `crates/frost-script`, its own WebAssembly module; the server checks every saved script with the same crate.
- **Server:** Rust (Axum, Tokio) and PostgreSQL 18 for metadata only. Candles never enter the database.
- **UI:** SolidJS, about 70 kB brotli at start; the rest loads when it is first used.

```text
crates/core          candles, timeframes, indicators and studies
crates/codec         the partition format (docs/format.md)
crates/venues        the exchanges
crates/store         the data directory and PostgreSQL metadata
crates/ingest        archive and REST sync
crates/render        the chart as a pure model
crates/wasm          the browser engine
crates/frost-script  Frost Script
bins/server          API, /data and the web app
bins/backfill        download history
bins/recorder        keep tracked markets current
web/                 the SolidJS app (Vite, Deno)
migrations/          PostgreSQL schema
deploy/              compose, systemd and nginx
```

More in [docs/architecture.md](docs/architecture.md).

## Self-hosting

<details>
<summary><b>On a server</b></summary>

<br>

One image holds the binaries and the web app; `deploy/compose.yml` runs it beside PostgreSQL, and the host's nginx serves the app and proxies `/api` and `/data`.

```sh
# On your machine
docker build -t tradoor:latest .
ssh user@server 'sudo mkdir -p /var/www/tradoor && sudo chown $USER /var/www/tradoor'
docker save tradoor:latest | gzip | ssh user@server 'gunzip | docker load'
scp deploy/compose.yml deploy/nginx/tradoor.conf deploy/nginx/security-headers.conf deploy/nginx/http.conf user@server:/var/www/tradoor/
scp deploy/env.example user@server:/var/www/tradoor/.env

# On the server
cd /var/www/tradoor
nano .env        # POSTGRES_PASSWORD: openssl rand -hex 24
docker compose up -d
docker compose run --rm server tradoor-backfill binance-perp:BTCUSDT --from 2021-09-01 --track

sudo cp tradoor.conf /etc/nginx/sites-available/tradoor   # set server_name first
sudo cp security-headers.conf /etc/nginx/snippets/tradoor-security-headers.conf
sudo cp http.conf /etc/nginx/conf.d/tradoor.conf
sudo ln -s /etc/nginx/sites-available/tradoor /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d tradoor.example.com
```

`docker compose exec recorder tradoor-recorder --check` lists the markets that are not kept current, and those whose backfill stored nothing.

`docker compose run --rm server tradoor-backfill bitget-perp --mend --count` says how many minutes are missing from inside an exchange's stored files; without `--count` they are asked for again and filled in. It can be stopped at any time and run again to go on.

Migrations run when the server starts. To update, load a new image and run `docker compose up -d`. Without Docker, `deploy/systemd` runs the binaries directly.

</details>

<details>
<summary><b>CI and deploy</b></summary>

<br>

Every push runs the Rust tests, the WASM build, and the web app's type check, build and size budget. A push to `main` then builds the image, pushes it to `ghcr.io/<owner>/tradoor:<commit>`, points the server at it and waits for `/api/health`.

```sh
ssh-keygen -t ed25519 -N '' -C tradoor-github-actions -f ~/.ssh/tradoor_deploy
ssh -p <port> root@<server> 'cat >> ~/.ssh/authorized_keys' < ~/.ssh/tradoor_deploy.pub
gh secret set VPS_HOST --body <server>
gh secret set VPS_PORT --body <port>
gh secret set VPS_USER --body root
gh secret set VPS_SSH_KEY < ~/.ssh/tradoor_deploy
ssh-keyscan -p <port> <server> | gh secret set VPS_KNOWN_HOSTS
```

To roll back, set `TRADOOR_IMAGE` in `.env` to an earlier commit's tag and run `docker compose up -d`.

</details>

<details>
<summary><b>Options</b></summary>

<br>

- **`SITE_URL`** (repository variable): canonical URL, Open Graph image, `robots.txt` and sitemap, and links in Telegram messages.
- **Analytics:** none of tradoor's own. On Cloudflare, turn on Web Analytics for the site (Automatic setup) and Cloudflare adds its tag to each page; the page's policy allows it. Page views only, no cookie.
- **`TRADOOR_ADMIN_KEY`** (server `.env`, `openssl rand -hex 32`): opens `/online.html`, the status page, with readers, accounts, server load, Frost Script moderation and announcements.
- **Partner exchanges:** Rewards in the top bar lists referral links (`web/src/components/Referrals.tsx`), offered once per browser; `?noreferral` turns the offer off on a device.
- **Flow of other coins:** signed-in readers add up to seven coins of their own; the server records at most twenty at a time.
- **Indices:** TOTAL, BTC.D and the rest are worked out by the server from CoinGecko's figures; the VIX is Cboe's, delayed.
- **Hyperliquid minutes before December 2026** come from [Hydromancer's Reservoir](https://huggingface.co/datasets/Hydromancer/hyperliquid-reservoir) (CC BY 4.0): `tradoor-backfill hyperliquid-perp:HYPEUSD --from 2025-11-18 --hydromancer --track`.

</details>

<details>
<summary><b>Browser ids and moving data</b></summary>

<br>

Each browser makes a random id (Settings → Advanced) that its drawings, layout, watchlists, indicators and alerts are kept under. Sign in with Telegram or Discord to carry them to other devices.

```sh
docker compose exec server tradoor-server adopt <your-browser-id>   # claim drawings saved before ids existed
RSALIANTO_DATABASE_URL=postgres://… scripts/export-rsalianto-drawings.sh > drawings.jsonl
./target/release/tradoor-server import-drawings drawings.jsonl --owner <your-browser-id>
ssh user@server 'bash -s' < scripts/export-signals.sh > signals.tar.gz   # the screener's record
./target/release/tradoor-server signal-research signals.jsonl
```

</details>

## Keeping your keys safe

<p align="center">
  <img src="docs/screenshots/keys.webp" alt="Settings, Trading accounts: choosing an exchange to connect, Hyperliquid, Lighter, Bitget or Gate, each saying what its key can and cannot do" width="70%">
</p>

You only need a key to trade from tradoor. Charts, alerts, the journal and Training work without one.

**What tradoor does with a key**

- It is kept in your browser, encrypted, and only the part of the page that signs orders can open it. It is opened for one signature and wiped again.
- Unlocking it takes this browser and your signed-in tradoor account together. A lock password of your own can be added on top; nobody can recover that password, us included.
- **The secret never leaves your browser.** tradoor's server never receives it and cannot place an order without you.
- Bitget and Gate do not accept orders straight from a web page, so the signed request passes through tradoor's server. It carries the API key's id, Bitget's passphrase and a signature good for that one request, never the secret. The server passes it on and keeps none of it.
- Hyperliquid's agent key cannot withdraw, and tradoor's Lighter signer cannot sign a withdrawal or a transfer.

**What you should do**

1. **Make a new key for tradoor only**, never one another app uses.
2. **Turn withdrawals and transfers off.** Allow only what you trade: futures, and spot if you use it.
3. **Use a sub-account** with only the money you are ready to trade.
4. **Set a lock password** in Settings → Trading accounts → Keys, and a short auto-lock.
5. **Use your own device and browser**, up to date, with few extensions: an extension that can read pages can read what you type into one.
6. **Check the address** is `tradoorterminal.com` before you paste a key, or run tradoor [yourself](#local-mode).
7. **Never send a secret, a passphrase or a seed phrase to anyone.** Nobody from tradoor will ask for one, and tradoor never needs a seed phrase.
8. **Delete the key on the exchange** when you stop using it, or at once if you think someone saw it. Removing it from tradoor alone does not cancel it.

No storage is perfectly safe: malware on your device can get past all of this. Keeping a key safe, and what is done with it, is your responsibility.

## Security

- **Sessions:** a Telegram sign-in gives the browser a random token, and the server keeps only its hash. `/signout` to the bot ends every session.
- **Local mode:** no guests; a browser without a session reaches nothing of anyone's. A session comes without a password only to a browser on the server's own machine (loopback, no proxy headers, loopback `Host` and `Origin`), and otherwise for the password, compared in constant time and limited to 8 wrong tries per address and 64 in total per 15 minutes (`bins/server/src/local.rs`).
- **Rate limits** per address and per kind of request, and per exchange host for the relay (`bins/server/src/limits.rs`).
- **Relay:** only the exchanges' market data calls, over HTTPS, without following redirects.
- **Database:** every value goes in as a bound parameter.
- **Page:** a strict Content Security Policy with no inline scripts, and user text is always shown as text, never as HTML.
- **Frost Script:** limits on size, depth, memory and steps; the server checks scripts on a thread of their own, four at a time.

The server reads the visitor's address from nginx's `X-Real-IP`, so it must only be reachable through nginx; `deploy/compose.yml` publishes it on loopback. `http.conf` keys nginx's limits on Cloudflare's `CF-Connecting-IP`, which is trustworthy only where nginx admits nothing but Cloudflare (`allow` its ranges, `deny all`). After certbot adds its HTTPS block, merge `tradoor.conf`'s locations into the site by hand.

## Supporting tradoor

tradoor is free and open source, with nothing behind a paywall, and it stays
that way. Keeping it running and growing still costs something: servers,
history storage and bandwidth, the AI tools it's built with, and a lot of
development time.

Four ways to help, if you want to:

- **[Support on Ko-fi](https://ko-fi.com/rsalianto)**, a one-off tip.
- **[Sponsor on GitHub](https://github.com/sponsors/rsalianto)**, monthly or once.
- **Sign up on an exchange through tradoor's links** (Rewards, in the top bar).
  You pay the same fees or less; the exchange shares a part with tradoor.
- **Star the repo and tell a trader friend.**

<!--
Shown once the first one joins.

### Sponsors

Monthly sponsors from $50, by name or logo.

### Featured exchanges

Exchanges that support tradoor. Their links are referral links.

Being featured changes nothing in the app: every exchange tradoor supports is
charted and traded the same way.
-->

## Disclaimer

**Tradoor Terminal is software.** It charts market data, works out figures from it, and passes on the orders you send to your own exchange account.

**It is not a financial service.** Tradoor Terminal and its authors are not a broker, dealer, exchange, custodian, bank, payment service, fund, portfolio manager or financial, investment, tax or legal adviser. They are not licensed, registered or supervised as any of them, and do not act as one.

**It is neutral.** It has no view on any market, coin, exchange or trade, and does not know your situation, your goals or what you can afford to lose. **Every financial decision is yours**, from what to look at to whether to trade at all.

- **Not advice.** Nothing it shows is advice, an offer, or a recommendation to buy, sell or hold anything: not its charts, indicators, colours, arrows, signals, alerts, screener, liquidation map or backtests, not Training, not the scripts, layouts and messages people share, and not any screenshot or example here.
- **It manages nothing.** It never holds, moves or manages your funds. Your money and your positions are at your exchange, under your agreement with that exchange. Tradoor Terminal is not a party to your trades.
- **Orders are yours.** Each one is sent on your instruction, including those an algo, a hotkey, a stop or a protection setting sends after you turned it on. Any of them can fail, arrive late, fill in part or fill at another price. Stops and liquidation protection do not guarantee a price or prevent a loss. Check your orders and positions at the exchange itself.
- **Your keys are yours.** You decide which keys to make, what they may do and where to keep them, and you answer for their use. See [Keeping your keys safe](#keeping-your-keys-safe).
- **The past promises nothing.** Signals, backtests and paper trades describe what a set of rules did with past or pretend orders. They are not a forecast.
- **Data as it comes.** Prices, order books, trades and liquidations come from the exchanges and others, and can be late, incomplete or wrong. Some figures are estimates. The software can have bugs, and the site can be slow or unavailable, also while you have a position open.
- **Your risk.** Trading crypto and derivatives can lose everything you put in, and with leverage it can happen in seconds. Do not trade what you cannot afford to lose. If you need advice, ask a licensed professional.
- **Links are not endorsements.** An exchange being listed, connected or linked, by a referral link too, does not mean it is recommended, checked or safe. Referral links, and orders sent through tradoor on some exchanges, may earn tradoor a share of the fees.
- **Where you live.** Not every exchange or product is allowed in every country. Knowing and following the laws, exchange terms and taxes that apply to you is up to you.
- **No warranty, no liability.** The software comes as is, with no warranty of any kind. To the extent the law allows, its authors are not liable for any loss or damage from using it or being unable to use it, as sections 15 and 16 of the [license](LICENSE) set out.

If you do not agree with this, do not use Tradoor Terminal to trade.

## License

[GNU Affero General Public License, version 3](LICENSE). If you run a modified version for others over a network, you must offer them its source.

Copyright © 2026 rsalianto.
