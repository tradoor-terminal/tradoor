# Architecture

## Threads

```text
page (SolidJS)                         engine worker (WASM)                    network
─────────────────────────────────────  ──────────────────────────────────────  ─────────────────────────
layout, toolbars, legend, dialogs  ──► ChartEngine per chart                   /data partitions (CDN)
pointer and wheel input            ──►   tradoor-render model → Frame        ◄─ exchange REST (klines)
                                   ◄──   WebGL2 triangles + 2D text           ◄─ exchange WS (kline, trades)
legend, cursor, events, status     ◄──  history series, folding, live bars
watchlist days     ◄─ exchange WS                                             /api (tradoor-server)
drawings, workspace ─────────────────────────────────────────────────────────►
```

One worker serves every chart, so charts share WASM memory, loaded history and
exchange sockets. The page sends settings and input; the worker sends back
only what the DOM shows. Canvases are transferred to the worker with
`transferControlToOffscreen`, so drawing never waits on the page, and a busy
page never drops a frame of the chart.

## A chart, from request to pixels

The page starts the chart engine — its worker and WebAssembly — and the other
exchanges' streams as soon as its script runs, alongside its first requests,
rather than once the layout has loaded and a chart asks (`warmEngine`,
`loadOtherStreams`). And the built page names what its first screen needs
beyond the entry's own imports — the worker, the WebAssembly, those streams
and the default layout's panels — so the browser fetches them all at once with
the entry (`web/preload.ts`): each deploy renames them, so a returning visitor
loads them afresh after it, and waits on the slowest rather than on them in a
row.

1. `openSeries(market, base, interval)` reads `/data/{venue}/{SYMBOL}/manifest.json`.
   When the market is archived at the chart's base (1m for minutes, 1h for hours,
   1d for everything longer) the series is `archive`; otherwise `exchange`.
2. An archive series loads the newest partitions until it holds enough base bars
   for 1,500 chart bars, then asks the exchange for bars newer than the last
   stored one. An exchange series pages back through the REST API instead,
   asking for no more than a screenful first (600 bars) and the rest behind it,
   a chunk at a time with a pause between, each queued behind whatever was
   asked meanwhile — another chart's first screen waits on one chunk, not on
   the whole history. Requests to Bitget are spaced 70 ms apart, under its
   twenty a second. A series asked for again takes in the bars that closed
   since it was loaded before it is drawn. A market is fetched before it is
   chosen: a watchlist row under the pointer, or the result highlighted in the
   symbol search.

   Bitget's stock tokens ("rMU", "rSPY" and the like, some with the stock's
   history back to 2011) refuse its UTC day, week and month, code 48001, and
   their days at UTC+8 start mid-session. The first time a Bitget market is
   opened, one bar of its UTC day is asked for (`probeUtc`); refused, its 6h,
   12h, D, W and M are read and streamed as 1h or 4h bars and folded on UTC
   boundaries (`marketInterval`), at most 12,000 of them behind a chart. Their
   candles stop between trading hours, so their stream is quiet: Bitget taking
   the subscription is enough for it to be live.
3. `fold_candles` builds the chart timeframe from the base bars — 4h from 1h, a
   Monday-aligned week from days — and drops a bucket that has not closed.
4. The kline stream (plus aggregate trades on Binance) feeds `LiveFeedEngine`,
   which never lets a stale kline rewind trades already folded. A bar of
   several — 2D, 3D, 2W, 3M — streams the days it is folded from, combined
   with the days of it already closed into one forming bar opening where the
   engine's calendar says (`bar_start`). When the bar
   rolls over, the finished bar is kept as closed until REST confirms it. The
   stream is asked for beside the history rather than after it, and the forming
   bar is first read from REST (`formingRows`) — a quiet market's stream can say
   nothing for seconds, and the chart showed the last closed bar and its close
   till then. That bar has no trade id, so the stream's first kline replaces it.
   Both wait for the closed bars to be drawn, the chart on screen till then
   being the last market's.
5. Liquidations follow the ticker, not the venue: the page matches the chart's
   coin and quote against the catalogue on every perpetual exchange — Binance's
   `1000SHIBUSDT` is Bybit's `SHIB1000USDT` — and the worker subscribes to each.
   Every hit joins a feed at the foot of the price pane: the newest lands at the
   bottom, pushes the stack up, and fades out five seconds later, marked with its
   exchange's logo, side and size. The Liquidations panel keeps a tape of the
   same streams for the page — switching tabs keeps it, a reload does not — with
   each exchange's connection beside it.
6. For a few tickers (`TRADOOR_LIQUIDATIONS`, BTC, ETH, SOL, HYPE and XAU by
   default) the server holds its own socket to every perpetual exchange, writes
   each hit to the `liquidation` table in one-second batches and deletes rows
   older than 24 hours every minute. `GET /api/liquidations/{ticker}` sums the
   last 1H, 4H, 12H and 24H across exchanges and returns the latest hits, which
   seed the panel's tape. A day of them is at most a few hundred
   thousand rows, on a crash day. Two exchanges need more than their stream
   (`Sieve` in `crates/venues/src/feed.rs`): HTX tells of each liquidation twice,
   once on each side, and the two are made one; OKX's stream has at most one a
   second of each contract, so its own list is read every ten seconds as well,
   and each liquidation counts once.
7. `ChartEngine` (tradoor-render) turns candles, studies, drawings and the view
   into a `Frame`: one vertex buffer of triangles in draw order with clip
   batches, and a list of text commands. The worker uploads it in two buffer
   writes and replays the text on the 2D canvas. Nothing is drawn unless
   something changed. What moves over the chart is a third canvas, a 2D one:
   the crosshair, the scales and the countdown (`render_over`), then the
   liquidation feed (`render_feed`). A pointer moving or a second gone by
   redraws that layer alone, whatever the candles and studies under it cost;
   the chart (`render_base`) is drawn again only where the pointer comes onto
   something drawn another way for it (`Pointed`: a position or another drawing
   that shows more under it, an alert, a TPO profile, a flow mark, the footprint
   table's edge). The dots a drawing is held by, shown under a mouse, are on the
   layer. Words typed in a drawing come one drawing at a time (`set_words`), not
   with the list of them all. A hit sliding in or
   fading redraws its pane of the layer — in a cascade, hits arrive faster than
   the price moves. `render` draws it all in one frame, for a picture. A chart
   not seen — its tab switched away, or the workspace under the journal or
   training — keeps its market live and draws nothing, and with no chart
   seen the worker's frame loop stops. Studies are worked out over every bar
   held when the bars change; a hidden study is not worked out at all until it
   is shown, and a tick in the forming bar moves open interest's last figure
   alone. The exchange vouching for a bar the stream already closed brings the
   same bars again, and the studies are then not worked out again. Trades
   move the forming bar once a frame, however many arrive in it.
   Two sorts of drawing are made by the page's side, in a file the worker
   fetches with the first of them (`web/src/engine/drawn.ts`): the lines of
   pitchforks, fib and Gann tools, cycles and the like (`figures.ts`), which
   the engine asks for through `tradoorFigure` and then draws, picks and drags
   as its own; and notes, tables, emoji and pictures (`stickers.ts`), on a
   canvas of their own between the chart's words and the crosshair, made with
   the first one on a chart and drawn again only where one of them changed.
   A chart with neither pays for neither.
   A drawing sent to the back (`behind` in its style), or an indicator set
   behind the candles (`{id}/behind`, or `behind()` in its script; one shape
   of a script by `behind = true`), is marked as it is painted and its batches
   are put right before the candles' once a frame (`Frame::settle`). The words
   are on a canvas over the shapes, so where a candle crosses one sent to the
   back it is wiped out of the word (`Frame::cut`). Clicks go by where a
   drawing is, not by what is over it; its handles and a script's table stay
   over the candles. A chart with nothing at the back does none of this.
8. Panning near the oldest bar held emits `needHistory`; the series loads the
   next older partition, or pages REST back, and every chart on it refolds.
   A chart of 15 minutes or shorter keeps an open world: it folds and holds
   only a window of the newest bars — 6,000, or back to the week's open if
   more — and `needHistory` widens it by 4,000 bars, or by a quarter where that
   is more, from bars the series already has before any are fetched: each time
   works every bar held over again. Bars stored at the chart's own length are
   taken as they stand, not folded (`unfolded`). Back at the newest, the window
   narrows again, so a bar closing on a minute chart panned months back costs
   what it does on one opened today. Such a chart also zooms out no further
   than 1,500 bars on screen: a frame costs what the bars shown cost, and at
   the half-pixel floor longer charts keep, a wide minute chart drew 4,800.

Series nobody reads are dropped after two minutes, so a deep 1-minute history
does not outlive its chart.

Every chart and watchlist row shares one socket per venue, each topic subscribed
once and reference counted. A socket that carries only liquidations is live as
soon as the exchange answers it: those topics are silent until someone is closed
out, and treating that silence as a stall would reconnect it forever. Bybit refuses a whole subscribe frame when one topic
in it is unknown — `error:handler not found` — so a refused frame drops the topic
it names and re-sends the rest one at a time, and the named topic is not tried
again on that socket.

## Stored history

`tradoor-backfill` and `tradoor-recorder` write partitions; nothing else does.
Minutes are the source of truth: Binance's monthly and daily archives
(checksum-verified) first, then REST for what the archives do not have yet.
Hours and days are rolled up from stored minutes. Only closed periods are
written, so a file does not change after it exists, and the page asks for each
by what is in it (`?v=` and its hash): browsers and CDNs cache them for a year.
Gaps the exchange cannot fill are recorded in `data_gap`.

`tradoor-backfill bitget-perp --mend` asks again for minutes missing from inside
the files (bars a reader once left out), and writes those files, and the hours
and days over them, anew. Bars already held are never changed. With `--count` it
only says how many there are and how long asking takes.

A backfill with `--track` hands a market to the recorder even when it failed, if
anything of it is stored: charts read what is stored, and only the recorder adds
the days since and asks again for the months an exchange refused. `tradoor-recorder
--check` lists every market that is not kept current and why (not tracked, no
manifest, months missing, a backfill that failed and stored nothing), asking no
exchange, and the recorder logs the same list once a day. Volumes and turnover
are kept to the last decimal an exchange sends where 63 bits hold it, and to as
many as fit where they do not; prices always whole. A chart whose stored bars end
further back than its refresh reaches keeps the two apart, and reads what is
between as it is scrolled back.

Every exchange request of the server, the recorder and a backfill goes through
`tradoor_limits` (`crates/limits`): one budget per exchange allowance (Binance
futures 2,400 weight a minute, Bitfinex 45 requests…), weighed as the exchange
counts it, split by process (server half, recorder and backfill 15% each). A
429 pauses that exchange for the process, doubling (several refused together
count as one); OKX, which counts by the two seconds, gets one second's worth at
once and no more, a restart included; a ban (418, Binance's or
Bybit's 403) ten minutes at least; an exchange whose own count of this address
(`X-MBX-USED-WEIGHT-1M`, Bybit's and KuCoin's limit headers) passes 75% is left
alone until its window resets. Nothing is asked of a paused exchange, so the
address is never asked on into a ban. CDN archives count nothing.

Every exchange's past bars are read one way (`tradoor_venues::source`): a
request for one page-wide window, and a parser; ingest has no exchange in it
but Binance's archives. Files keep no quote volume or trade count (taken as
volume × close where read), about half the bytes. An exchange that keeps only
its last bars (Hyperliquid, 5,000 of each length) is recorded forward from
the minutes it still has, and its 5m, 15m, 1h, 4h and 1d are kept once as it
serves them, so a chart at those lengths reads its own files and still reaches
the listing where the exchange did (HYPE's 4h, every day); later roll-ups
merge with them rather than replace them.

Every visitor's browser keeps the candles of the markets they chart
(`web/src/engine/fill-worker.ts`), so a jump years back need not wait for them:
the chart in hand's market, a closed month at a time back to its listing, while
the page is on screen. Of a market the server keeps files of, those files of
months and years over, newest first, one a second, each checked against the
SHA-256 in its manifest and read only while the manifest still names that hash;
not on a connection that says it is metered. Of any other, what its exchange has
(`fill-exchange.ts`, loaded then), straight from the browser to the exchange
(never through the relay), inside a quarter of what the exchange allows that
address and stopping at its first 429.

A month of an exchange's is kept only once it is whole (`fill-month.ts`): each
bar missing is either between two bars of one answer, the exchange's own word
that there is none, or asked about again with the bars either side of it until
two answers agree. Months are kept as one unbroken run, and a jump saves nothing
of its own. Reading (`kept.ts`, loaded on the first page back) takes a month only
if it is known whole; a stretch far back is put together of those months and, for
the rest, of the exchange's pages, each cut to the time it was read for. They are
in IndexedDB (`candle-store.ts`) as gzipped TDC1 partitions, an exchange's without
quote volume or trade count (`tdc-write.ts`), so the chart worker reads them all
with the same decoder. Capped at 500 MB by default, least recently read first
out; Settings, General lists and deletes them.

The file format is described in [format.md](format.md).

## Server

| Route | |
|---|---|
| `GET /api/health` | `{ok, db}` |
| `GET /api/catalog` | every market on 27 venues (Binance, Bybit, OKX, Bitget, Hyperliquid with trade.xyz's, Kraken, Lighter, Gate, Aster, HTX, Bitfinex, Deribit, Coinbase, Bitstamp, BingX, BloFin) with 24h stats and each exchange's own name for it, and the server's own indices: each venue's markets as rows of `columns`, a row stopping at its last value, brotli-compressed once per refresh (some 200 KB) and read again in the background every half hour |
| `GET /api/markets` | the same as one object a market (2.4 MB, 350 KB gzipped), for pages loaded before `catalog` |
| `GET /api/index/candles?symbol=&interval=&start=&end=&limit=` | an index's bars — TOTAL and its parts, the dominances, the VIX — as `[open, o, h, l, c, 0]`, oldest first, the forming one with them |
| `GET /api/index/latest?symbols=&interval=` | the last two bars of each index named, by symbol: a watchlist's indices in one request |
| `GET POST /api/journal` · `PATCH DELETE /api/journal/{id}` | this browser's journal trades — written only for an account, signed in with Telegram (403 otherwise) — tagged (`ETag`; asked with an unchanged tag, 304); add one by hand, in one go or step by step (`fills`: each entry and each exit with its price, size and time; `legs`: the partial stops, targets and adds still planned); set its strategy, `tags`, notes or fees, its prices, its size (`qty`, `leverage`), its `fills` (never a synced trade's: 400) or its `legs`, close it by hand (`closed` at `exit`, `breakeven`, `cancelled`) or give it back to price (`auto: true`); delete it |
| `POST /api/journal/delete` | trades chosen together (`ids`, up to 20,000) deleted for good, all in one statement or none; each kept out as one alone is, whether an exchange or a drawing tells of it again; answers the ids that were there |
| `GET /api/journal/reviews` · `PUT /api/journal/reviews/{week}` | this browser's weekly reviews; save a week's answers, for an account only |
| `GET /api/training` · `GET /api/training/trades?run=` | training, for an account only: cash, leverages, positions with their liquidation prices, resting orders and the coins' live prices; a run's closed trades and every run's sum |
| `POST /api/training/orders` · `DELETE /api/training/orders/{id}` | a market or limit order, long or short, with a take profit and stop loss; a resting order cancelled |
| `PATCH /api/training/positions/{symbol}` · `POST /api/training/positions/{symbol}/close` · `POST /api/training/positions/{symbol}/reverse` · `PUT /api/training/leverage/{symbol}` · `POST /api/training/reset` | a position's take profit and stop loss; closed at the market, all or part; turned the other way at the market, as much against it, with no take profit or stop loss; a coin's leverage while it has no position or order; a new run at 100,000 |
| `GET /api/history` | archived markets and what each base covers |
| `GET POST /api/snapshots` · `DELETE /api/snapshots/{id}` | a signed-in reader's chart pictures shared by link: listed; one kept (PNG or JPEG, a megabyte at most, kept six months, the newest 200 an account); taken down |
| `GET /share/{id}` · `GET /share/{id}.png` | a shared picture's page, with the tags a link preview reads, and the picture itself, from `data/snapshots`; for anyone with the link |
| `GET POST DELETE /api/drawings?market=&timeframe=` | list, create, clear — every timeframe of the market; `timeframe` records where it was drawn |
| `PATCH DELETE /api/drawings/{id}` | move, relabel or restyle one drawing, its alerts moving with it; remove it, and them |
| `POST /api/pictures` · `GET /api/pictures/{id}` | a signed-in reader's pictures on charts: one kept (WebP, PNG or JPEG, a megabyte at most, 50 MB an account) in `data/pictures`, and read back by its owner alone; one no drawing names for a week is removed |
| `GET /api/liquidations/{ticker}/live` | every exchange's liquidations of a followed ticker as they happen, as server-sent events |
| `GET /api/liquidation-exchanges?coin=&from=&to=` | how much of a followed coin's liquidations was on each exchange, longs and shorts in dollars; within the last 24 hours, before which only their sum is kept |
| `GET /api/flow?coin=` · `GET /api/flow/minutes?market=&min=&coins=` · `PUT /api/flow/{market}` | one coin's flow on every market it is followed on, the coins followed, and this reader's crossings; the minutes a chart marks, past `min` where the chart has a size of its own (in coins with `coins=1`), the hardest 1,000; the threshold and whether to be told |
| `PUT /api/flow/coins/{coin}` · `DELETE /api/flow/coins/{coin}` | a signed-in reader's: follow a coin's flow for the next day, week (`?for=week`) or until stopped (`?for=always`), seven at most; or take it off their list |
| `GET /api/signals` · `PUT /api/signals/notify` · `GET /api/signals/stats` | what the latest screener scan found, with when it ran and runs next; whether this reader is told on Telegram when a pattern turns; the record — the history replayed, the live patterns since, and the latest of them |
| `GET /api/open-interest?coin=&step=&from=&venues=` | aggregated open interest as candles of `step`, in coins; asking for a coin any exchange lists a perpetual on starts recording it. Without `venues` it is the total of the six big exchanges (Binance, Bybit, OKX, Hyperliquid with trade.xyz's gold, Gate, Bitget), each position counted once; Deribit, Kraken, Bitfinex, HTX and BloFin are recorded and answered where `venues` names them |
| `GET /api/trades?coin=&of=&step=&from=` | what market orders of some sizes bought and sold in each step (`of=trades-100k-max` in coins, `trades-usd-0-10k` in dollars), on every exchange kept or those named after it (`sizes.rs`) |
| `GET /api/orders?market=&days=&min=&coins=` | the largest single orders of the last 1, 2, 7 or 34 days and today, for the chart's bubbles: the 200 largest, or up to 1,000 past `min` |
| `GET /api/depth?coin=&of=&step=&from=` | how BTC's, ETH's or SOL's order book leans within 1, 2.5 or 5 percent of the price as each step closed, over every exchange (`of=depth-1`) or those named after it, and how many were counted: one is only where its book reaches that far (`depth.rs`) |
| `GET POST DELETE /api/alerts` | this browser's price alerts and their log; create, at a price or on a drawing (`drawing`); delete the stopped, active or all |
| `GET PATCH /api/telegram` · `POST /api/telegram/link` · `POST /api/telegram/test` · `DELETE /api/telegram/{chat}` | the bot's state and this browser's chats; the reader's zone and how long messages stay; a link code; a test message; unlink |
| `PATCH DELETE /api/alerts/{id}` | edit, restart or record a trigger (which stops it and logs it); delete |
| `POST /api/alerts/restart` · `DELETE /api/alerts/log` | restart every stopped alert; clear the log |
| `GET PUT /api/workspaces/{id}` | the layout document; a PUT carries the version it was based on and gets `409` with the current document when another tab saved first |
| `/data/…` | partitions (`immutable`) and manifests (`no-cache`) |

Drawings and workspaces are scoped by the `x-tradoor-owner` header, the browser's own random id: one browser cannot read or change another's. A browser signed in to an account sends `x-tradoor-session` instead, and the server writes the session's account into `x-tradoor-owner` before any handler reads it (`session`); an account's id sent as `x-tradoor-owner`, or a session that has ended, is answered `401` with `signedOut: true`, on which the page drops what it held and starts as a new browser.

## Database

| Table | |
|---|---|
| `drawing` | hand-drawn markup per browser id (`x-tradoor-owner`) and market, shown on every timeframe; points as `[{time, price}]`, `style` a flat object of settings |
| `open_interest` | each venue's open interest in coins, a row a minute (backfilled at five minutes where the exchange keeps history), kept 35 days. Hyperliquid's stands as the exchange gives it, both sides of every position, and is halved as it is read out |
| `alert`, `alert_log` | price alerts per browser id, and each trigger (the last 500); the server follows the active ones' markets and fires them |
| `telegram_sent` | alert messages sent to Telegram, a count per UTC day, for the status page |
| `signal_scan`, `signal`, `signal_setup`, `signal_watch`, `signal_backtest_run`, `signal_backtest`, `signal_touch_backtest` | each screener scan, every pattern found (kept with the last scan that saw it, for ninety days, with how it played out), who is told when one turns, and the latest replay of the rules over the history |
| `flow_minute`, `flow_watch`, `flow_event`, `flow_follow` | net taker flow by the minute for two days, what each reader asks of each market, the crossings they were told about, and the coins each reader follows besides BTC and ETH with when each lapses, none for one followed until stopped |
| `telegram_chat`, `telegram_link` | chats an alert is sent to, per browser id, and the one-use codes that link them |
| `account`, `account_signin`, `account_session` | a Telegram user and the browser id their things are kept under, the sign-ins waiting on their yes, and each signed-in browser's session (the token's SHA-256) |
| `telegram_message` | what the bot sent and when to take it back |
| `workspace` | the terminal layout per browser id — panels, watchlists, indicators, theme, favourite timeframes — whole, with an optimistic version |
| `tracked_market` | what the recorder keeps current, and from when |
| `training_account`, `training_position`, `training_order`, `training_trade` | training per account's browser id: the run and its cash, the open positions and resting orders, and every position from first fill to flat, by run |
| `journal_trade`, `journal_review` | the trading journal per account's browser id — each trade's legs and fills, its tags and the ids of the fills that opened it (`opens`) too — every long or short position drawn (tied to its drawing until that is deleted) and the trades added by hand, with how price or the hand closed them; and the weekly reviews' answers |
| `market_cap`, `index_hour`, `index_bar`, `index_tick` | CoinGecko's crypto market cap with Bitcoin's, Ether's, Tether's, the ten largest's and the stablecoins' parts, a row a minute (some 50 MB a year), and each cap series rolled up by the hour; the VIX's daily bars from Cboe, the day's own moved by its delayed quote until the history carries it, and each new quote through the day |
| `partition` | every file on disk: rows, bytes, sha256, first and last open |
| `data_gap` | ranges the exchange could not supply |
| `ingest_run` | recorder and backfill history |

## Workspace

Any chart in a split can be maximized (under the chart, or Alt+Enter): its tab
group fills the workspace, the layout stays as it is behind it with its charts
live and not drawing, and going back takes no redraw. That is this browser's view
for now, not part of the layout. A chart's toolbar folds to what its width holds,
measured rather than guessed from a breakpoint, because what is on it changes with
the favourite timeframes and the footprint's options; past the last fold it scrolls.

A tree of splits and tab groups, the panels in it, four link groups and theme
overrides, stored as one JSON document: in localStorage so the page opens
instantly and offline, and on the server so it follows the reader. Whichever
copy changed last wins. The local copy is stamped with the browser id that
saved it (or with the session's start, once signed in): taking another browser's id (Settings) asks for their layout, so a
copy stamped for someone else is not opened with — it would show the wrong
workspace and, being the newer of the two, save it over the one asked for. Panels in a link group share one market. A
chart keeps its own timeframe, the Interval switch alone putting every chart on
one; a side panel in the group follows the timeframe last set in it. A watchlist
that is not linked drives the last chart used. The
timeframes starred in a chart's timeframe menu are the buttons on every chart's
bar (`WorkspaceDoc.timeframes`, kept with the layout).

Panels: chart, watchlist, values, liquidations, flow, signal and alerts.

Flow is the net taker volume of a market — what the buyers took across the
spread less what the sellers did — kept minute by minute for two days
(`flow`, `flow_minute`). Spot and perpetual are counted apart, since the same
number means something different on each, and each carries its own threshold:
a minute that runs harder than it is a crossing, told to the reader here and on
Telegram, and marked on the candles where it traded. Eleven markets are read —
Binance, Bybit, OKX, Bitget, Hyperliquid and Kraken, spot and perpetual — each
in the exchange's own name for it, and each size in whatever that exchange
counts in: an OKX swap trades in contracts of a hundredth of a coin, so a print
of fifty is half a coin and not fifty of them. The chart's marks are the
Flow study, added from the indicator list like any other and hidden with its
eye: the minutes themselves, so they show at any timeframe, and hovering one
names the money, the minute and the price. After a crossing a market stays quiet until
its flow falls back to half the threshold, so one push does not ring over.

BTC and ETH are always followed, in that order (`PERMANENT` in `flow`), ETH on
each exchange that lists it as BTC's markets are quoted, its threshold found as
an added coin's is; neither can be stopped nor counts among anyone's seven.
Besides them each signed-in reader keeps a list of their own (`flow_follow`):
they add a coin from the panel's `+`, seven at most, for a day or a week from
when they last asked for it, or until they stop it (`ends_at` empty); Keep 24h,
7d or Always asks again, Stop or the chip's × takes it off their list. Nobody
else sees it there. The server records the coins of every list together, once
each however many follow one — a stream per market, one set of minutes — on
each exchange BTC is read from that lists it, quoted as BTC is there, at most
twenty coins at once (a coin already recorded takes no room). A coin none of
whose followers was here for two weeks (`account.seen_at`, written to the hour
by the session middleware) stops being recorded, and starts again when one is
back; a coin with no live follow left lapses, and its streams close. Its threshold until the reader sets one is
three times its usual minute over the last day. Anyone drags the chips into
the order they like (kept with the panel).

Beside the exchanges' markets the server works out a few series itself, under
the `index` venue (`indices`; `index:TOTAL`): the crypto market's capitalisation
under its usual names — TOTAL, TOTAL2 (less Bitcoin), TOTAL3 (less
Ether too), TOTALES (less stablecoins), OTHERS (less the ten largest) — in
billions of dollars, so a scale reads `2,756.79` rather than thirteen digits;
the shares BTC.D, ETH.D, USDT.D and OTHERS.D in percent; and the VIX. The caps
come from CoinGecko's free API, a row a minute (`market_cap`) from when the
recording began — CoinGecko keeps its own history for paying subscribers.
Its `/global` figures move only about every ten minutes; its `/coins/markets`,
the 250 largest coins' worth, every minute, so each minute's row is the latest
`/global` figures with each part moved as its own coins have since — the
whole as the 250 have, Bitcoin as Bitcoin has — re-anchored at each update.
The VIX comes from Cboe: its daily bars since 1990 from the CSV it publishes,
read hourly, and its delayed quote every minute — the day's own bar until the
history carries it (`index_bar`), and each new value as a point at the
quote's New York time (`index_tick`), which its bars shorter than a day are
drawn from, from when the recording began. A new browser's watchlist lists
them under Macro, after the coins. A chart asks for an index's bars like any
market's, of the server (`/api/index/candles`, never relayed), and its forming
bar every fifteen seconds; a page's indices are polled together, each length's
in one request (`Poller`, `/api/index/latest`).

It is made to answer in the same few milliseconds however long the recording
grows. Each minute the caps are rolled up into the hour they fall in
(`index_hour`), so a bar of an hour or longer reads twenty-four rows a day
rather than every minute — a year of daily bars is some 5 ms, not 150. And an
answer is kept in memory until the next read moves anything: the many charts
and watchlists asking for the same latest bars cost the database one query a
minute between them. An `end` at or past the forming bar asks for the latest,
so a chart's `end=now` shares that answer too. A symbol is `[A-Z0-9_]`, so BTC.D is `BTC_D`,
shown and searched with its dot; the common `CRYPTOCAP:` and `TVC:` prefixes
are read past. Alerts on an index are watched by the page alone.

IHSG, the IDX Composite (`ihsg`), is daily only, from Yahoo Finance's chart
answer for `^JKSE`, not the exchange's own feed. It is kept in partition files,
a year to a file, under `{data}/series/index/IHSG/1d/` instead of the database:
days since 1990, held in memory and folded into weeks and months when asked; a
chart of anything shorter is told so. Only closed days are kept. The server
reads the whole history when it starts, then the last month at 17:00 Jakarta on
weekdays and again at 20:00, for a day that came late or was corrected; a read
that fails is tried again in a quarter hour. Its bars are counted back in bars,
not time.

The S&P 500 and the Nasdaq-100 are trade.xyz's perpetuals on Hyperliquid
(HIP-3) — `SP500USD`, `XYZ100USD`, beside its stocks, commodities and
currencies — listed with Hyperliquid's coins and asked for by their own names
(`xyz:SP500`) on the same API and streams. They trade around the clock, so a
weekend's price is the market's guess at Monday's open. A search for SPX,
NASDAQ or NDX finds them, after any market spelled so.

The trading journal (`journal`, `web/src/journal`) is the Journal button in
the top bar (the phone's menu has it too): a view over the workspace, its
charts left running under it. Every long or short position drawn on a chart
is a trade in it — the drawing's entry, stop and target, and the coins its
size settings buy — written by the drawings API as the drawing is (`sync_drawing`) and moved with
it. Its settings have a switch, Sync with the journal, on until it is turned off
(`journal: false` in its style): off, the trade goes when nothing was written on
it, and stays on its own when something was; on again, the drawing takes it back
or makes one. A trade deleted in the journal sets its drawing's switch off, or
the next drag would put it back. Deleting the drawing leaves the trade, untied;
an undo that draws the same position again takes it back. Price decides how each went: a watcher reads
each market's closed minutes from where it left off — Binance, Bybit,
Hyperliquid, OKX and Bitget; another venue or an index is kept by hand — and
walks every planned or open trade through them: open once price reaches the
entry, then a win at the target or a loss at the stop, a minute reaching both
counting as the stop. A box that reaches the bar forming when it was drawn is
a trade taken then and weighed from that moment, however far back its left
edge sits; one wholly on bars already past is a setup looked back on, weighed
from its left edge. A status set by hand — closed at a price, break-even,
cancelled — takes the trade out of price's hands until it is given back, and
moving a drawing weighs its trade again from the start. A position is sized by
its margin (`sizeBy` in its style; a margin of 100 at 10× until set): its coins
are the margin times the leverage over the entry, so moving its stop changes
what it risks and not its size. Set to keep its risk instead (`sizeBy: risk`,
as positions drawn before margins were, which
went over at the size they held), the stop moves its size. The chart's settings
and the journal's forms show what the numbers come to as they are typed, the
journal's keeping the margin too and writing it to the drawing. A position may carry
legs, set in its settings (`PositionTicket`, laid out as rsalianto's trade
form: takes, cuts and added entries each a group of its own, with ready splits)
and drawn dashed across its box:
partial take profits between the entry and the target, partial cut losses
between the entry and the stop, and added entries — each a price and a percent
of the size the entry buys, kept in the drawing's style as `legs`
(`t,price,percent|c,…|a,…`). Price fills them as it reaches them, the stop's
side first and nearest the entry first, each fill kept on the trade (`fills`);
the trade closes once nothing is held, a win on the target's side and a loss
on the stop's, and what it made is its fills against their average entry. Its
risk, the unit of its R, is what it loses at the stop with every add and cut
on the way filled. More put in after some came out never changes what those
out had made: each exit is against what was held as it went (`book`).

The view has three pages. The Diary is the list, a day at a time, what is open
first (`Diary.tsx`), each trade a card (`Card.tsx`) or, picked as Details, a thin
line without a chart. A card has the price's way through the trade: its closes
from the exchange, straight from the browser as the charts ask (through the
relay where a network blocks it), kept in the browser's own `tradoor-journal`
database and asked for once the card is nearly in sight (`trace-store.ts`).
Trades of a market near each other share a request, at most three go to an
exchange at once, and what is kept of the newest is read before the list is
drawn, so a card opens with its line. No answer, or an empty one for a trade of
the last days, is asked again within seconds while the card is looked at; where
there were none the trade is asked for again later, never written off for good.
Where the exchange has none left, or where the trade's prices
are none the market had then (`tradedOn` in `trace.ts`), only its steps are
drawn, dotted between them. Only the cards near the screen exist. A closed
trade asks for what is still missing: its setup, then how it was traded (by the
plan, or which slip), then a note; the first two make it done, and the button at
the left counts those that are not and goes through them. That count is one number for all
of the journal (`left` in `Journal.tsx`), a filter or a period never changes it.
On a phone a day is a leaf of the calendar over its trades (`DayHead`), kept in
sight while they are read, and a card's figures have their names over them. Pressed, a trade opens
where it stands to the rest (`TradeMore.tsx`), each answer a tap or typed and
saved by itself (`FillIn.tsx`; what could not be sent is kept and sent again,
`words.ts`). An open trade kept by hand has a line for what came next: some of it
out, or more in, and the new average. Adding a trade and changing one are the
same form (`TradeForm.tsx`): its entries and exits a line each
(`StepLines.tsx`), its stop and target a field each until one more is asked for,
then rows whose shares are split evenly until typed (`StepBox.tsx`, the sums in
`steps.ts`), fees in dollars or per cent of each fill, and beside it the trade
drawn as it is typed (`Draw.tsx`) and what it made. An exchange's own trade keeps
the exchange's fills. A trade that made or lost no more than its own fees is
break-even, neither won nor lost. The Dashboard is what they add up to: net P&L
over the equity curve, a point a trade; win rate, average win and loss, the
profit factor and the deepest fall; the period's parts side by side
(`Columns.tsx`) and when the trades were made: by the session of their entry or
exit, weekday or hold time; then the P&L calendar in dollars, R or pips with each
week's total, where it was made by setup, pair or side, and what slips cost. A
row or a day pressed lists its trades. A period is a week, a month, a year or all
of it, the arrows going to the one before (`period.ts`, `PeriodPick.tsx`); a year
opens into its months, a month into its weeks and a week into its days. A session
(`sessions.ts`) is read from a trade's own times by the hours the chart's TPO
sessions have (`crates/core/src/time.rs`: London from 08:00 there, New York 09:30
to 16:00 there, Late until midnight UTC, Asia after it), so nothing is asked,
nothing is stored and old trades have theirs too. Saturday and Sunday, by UTC as
those hours are, are a session of their own, the weekend; the chart's profiles
have the four on those days too. Which session a trade is in is therefore the
same for everyone, while every hour, day, week and month the journal shows or
counts by, and every time typed into it, is by the time zone of Settings, the
device's own until one is chosen (`clock.ts`). The Review is
the week's nine questions beside the week's figures. Gold, silver and pairs of
currencies count in pips too (`pips.ts`: ten cents of gold, a cent of silver, the
fourth decimal of a pair, the second against the yen): on the trade and beside
each price as it is typed.

Select, over the list, puts a box on every trade (`PickTrades.tsx`): Select all
takes what the list shows and nothing a filter hides, and Delete asks once and
is for good. A closed trade is shared as a picture (`ShareCard.tsx`, drawn by
`share-draw.ts`): one figure large, any other under it, the chart, the prices and
the setup as picked, kept as last left (`share-face.ts`). A period is shared as
cards (`ShareRun.tsx`, what each says worked out in `cards.ts`): its numbers, its
curve, its parts, its setups, sessions and weekdays, one at a time or all saved
together. They open in R every time, or with the amounts hidden where no trade had
a stop; money is on a picture only where it was picked, and never in the place of
a figure there is none of. Where R comes from some of the trades alone, the card
says how many. All is drawn, saved and copied in the browser.

Trades synced from an exchange are told by every device signed in, each from
the fills it has. One position is one entry however many devices tell it: its
source is its first fill, the ids of the fills that opened it go with it
(`opens`), and the server joins two that share one, or that stand within each
other on one account, under a lock an owner; what was written on either is
kept. One written before that was so is joined, or taken out where it never was
and nothing is written on it, once a device tells of its trade again.
A device whose position runs ahead of its fills waits for them rather
than telling a trade it cannot yet place (`trips.ts`). A journal
is kept for an account: a browser not signed in with Telegram is shown how to
sign in, its positions are not written down, and the API turns its writes away
(403); the watcher walks only accounts' trades.

Training (`training`, `web/src/training`) is paper trading on Binance's BTC,
ETH and SOL perpetuals at their live prices, for an account: the Training
button beside the Journal opens it over the workspace. The server follows
Binance's trades and mark prices for the three on one socket and fills from
them — a market order at the last trade, a resting limit order when a trade
reaches it (as a maker; one priced through the market fills at once as a
taker), a position's take profit and stop loss — liquidates by the mark, and
settles funding when a funding time passes, so an account trades on with no
browser open. What one trade reaches fills price then time, as on an exchange:
the price it met first, then the oldest there. One position a coin, Binance's
one-way mode: an order the position's way adds at the average entry, the other
way takes off, closes, or turns it around. Margin is isolated: a position's
notional over its leverage (1 to 100, the coin's, set while it has no position
or order), liquidated where what is left of that is the maintenance margin, and
then lost whole.
Every fill and close pays Binance's fees. A position from first fill to flat
is a trade, the statistics' unit; a reset starts a new run at 100,000 and keeps
the runs before. The view's chart is a chart panel outside the layout — its
own drawings (`chart = training`, never the journal's), one-minute candles,
the three coins — with the run's trades drawn on it as the long and short
boxes they were, the open position running on and the resting orders as
lines; the ticket beside it, and the positions with what they make at the
chart's own price, the orders, the history and the statistics (the journal's,
read over the trades) under it.

Signal is the server's screener (`signals`, `drives`). A minute after each
four-hour close it reads the last five hundred closed bars of the two hundred
coins with the most turnover on Binance's and Bybit's USDT perpetuals and
looks for three drives either way: three swing highs (a pivot of five bars
before and two after), each clearing the last by half an ATR, the first a fresh
high over as long a stretch as the drives are apart; the third within 0.6 of
an ATR of the line through the first two, with RSI (14) at it no more than 75,
nothing between them poking more than half an ATR through it, and a real
pullback between each — two ATRs, and at least 38% of the push before. It turns
when Stochastic RSI (14 14 3 3, the chart's own) crosses down having been over
80 in the three bars before, and is entered only if RSI at the bar a scan first
sees the turn on has cooled to 65 or less — a turn with RSI still higher ends it
(`hot`); a pattern waits two days for the turn and stays news two days after,
and a close past the third drive ends it — a wick past it is a retest. So does price reaching the first
take-profit (38.2% back down the third drive's leg) by the bar a scan first
sees the turn on: the move is made, with nothing left to enter it on. Each scan
says why the patterns it no longer sees went (`signal.ended_why`), for the
list's Ended rows. A scan takes the oldest pattern still
standing among the recent drives, so a later high does not take its place. The bullish search is the same run on the bars mirrored. The
score adds how well the third drive sits on the line, RSI weaker at it than at
the second, even spacing, volume fading and the turn. A row opens its market at
four hours with the line and the drives' numbered circles drawn — locked, and
gone when closed or the market changes, unless Keep drawings saves them as the
chart's own (`circle` is a drawing kind for that). Telegram, for readers who
turn it on, hears once per scan of the patterns scoring 70 or more that
turned in it; the panel lists them all.

The same search runs on the day's and the week's bars (`signals::Frame`, kept
in `signal.timeframe`), the strong kind: the list puts them first, starred, and
a four-hour row says +1D or +1W where the same coin has one the same way. Their
rules are a little looser (`drives::Rules::LONGER`) — a pullback of 30% of the
push before is enough, and the bar either side of a drive may poke through the
line, a drive on long bars often being two of them — and untested by the
replay, which runs the four hours' alone. Their trades and limits are weighed on
their own bars and kept apart in the Record (`higher` in the stats); setups and
AT LINE are the four hours' only. Telegram hears of each that turns whatever its
score, while the turn is new — within two of its bars.

Every message of a pattern or a touch links to it (`TRADOOR_SITE_URL`):
`?signal=<id>&market=…&tf=…` opens the pattern on its chart, at its length and
drawn, `?market=…&tf=4h&touched=<ms>` a touch (`web/src/lib/deeplink.ts`). A
page left open reads the list every minute and tells of what is new there — a
four-hour pattern that turned, a day's or week's from when it appears, price at
a line — as a notice that opens it, and as the system's own notification while
the tab is in the background (`web/src/lib/signal-alerts.ts`). What a browser
was told is kept in it, so a later visit tells what came meanwhile, once; its
first visit only learns what is there.

Where the exchange says who took each trade — Binance's klines carry the
taker buy volume, Bybit's do not — the delta at the drives is read too: the
share of the volume buyers took on the push into the third drive (from the low
of the pullback before it) against the push into the second, a smaller share
being delta divergence (ΔDIV in the list), and whether the third drive's own
bar was sold more than bought. Neither changes the score; the record counts
them as cuts of its own, beside RSI divergence and the score bands. The list
shows, in place of the drives' prices, each push's delta in dollars — bought
less sold, each bar's coins at its average price (quote volume over volume) —
the first push from the low of as many bars before it as the first two drives
are apart (`signal.deltas`, `signal_setup.deltas`). A setup keeps the pushes
into its two drives, and on reaching the line one more read off the bars so
far, the forming one with them. ΔDIV compares shares, not dollars: a push with
more volume can carry more dollars and still a smaller share.

Between scans the third drive is caught as it happens. Each scan also keeps,
for every coin and side without a pattern, the newest two drives that wait for
a third — the pullback after the second made, the line not yet reached
(`drives::setup`, table `signal_setup`). Every fifteen seconds live prices —
Binance's perpetuals all in one ask, Bybit's one by one — are weighed against
those lines: price past the second drive by half an ATR and within an ATR of
the line marks the setup AT LINE, shown at the top of the list and told at
once to readers who turned that on (a second Telegram switch). It stays there
while its trade is open; once a scan has weighed the trade out, it moves under
Ended with what it reached. The bars still
have to close and Stochastic RSI to turn for it to be a pattern.

A touch has a record too: the same trade entered at the price that reached
the line, which is the third drive's extreme so far — the take-profits and the
stop both measured from it — and marked with what the scans of the next four
days made of its two drives: three drives that turned, three drives, or none. The
replay catches touches the way the live check does, the setup the scan before
had kept and the bar after reaching the line's near edge, and the scan and
the replay share the setup code (`Prepared::setup_at`).

The record says how they went, each signal as a trade under the live plan
(`drives::LIVE`, plan C below): take-profits 38.2, 61.8 and 100% back down the
third drive's leg, a stop an ATR and a half past the third drive's extreme, half the
position closed at the first and the stop then moved to the entry, a quarter
at each of the others, and what is still open after four days closed at that
close. A trade's prices are kept with it when it is entered. A bar reaching the stop and a
take-profit both counts as the stop. A pattern that turned is entered at the
close the scan read; each scan after weighs the bars since. The list and the
Telegram messages carry each trade's prices, and opening one draws them. A
take-profit counts only when price reaches it after the entry — one already
past at the entry is closed there for nothing — and Win is a trade closed in
profit.

Each pattern also has a limit entry (`drives::limit_entry`): set by the scan
that first sees it, half way back from the furthest price since the third
drive toward it, waiting two days, and off if price reaches the first
take-profit first. It fills at that scan's close if price is already past it;
filled within a bar, that bar takes no take-profit, not knowing the order.
Each scan works it out again from the bars until it is decided (`signal.limit_*`);
the list shows it under the row and opening a pattern draws it, and Telegram,
for readers who turn it on, hears of those set for bearish patterns scoring 55
or more before the turn with delta divergence. The live record of limits
counts the patterns first seen from the bar they began (`LIMIT_SINCE`).

The replay also runs every signal under four plans side by side
(`drives::Plan`) — A 3/6/9% with the stop 3.5% past the third drive; B take-profits at 38.2, 61.8 and 100% back
down the third drive's leg and the stop at its 1.272 extension; C the same
take-profits and the stop 1.5 ATR past the third drive, the live one; D 3/6/9% with the stop
3.5% from the entry — and keeps each plan's tallies with the run, by kind,
side and group and by half of the period, for the Record's comparison. The same rules are replayed weekly, and whenever `VERSION` in `signals`
changes, over the last thousand bars (some 166 days) of every coin: as of each
bar, seeing nothing after it: the replay runs the live scan at every bar. The panel's Record
shows both by side, score and divergence, with the latest live patterns, and
the limit entries replayed and live — their score bands fifteen lower, as they
are set before the turn adds its fifteen. A restart under a new `VERSION` scans
the bar again.

The fit within 0.6 ATR, the two RSI bounds and the stop at 1.5 ATR (`VERSION`
10) came from replaying the rules over some five hundred days of the coins'
bars with `signal-research` below: of the patterns that turned, those inside
all three won about seven in ten against six, in each quarter of the period and
on both sides, and those outside them lost more often than they won; the wider
stop added a few points more without giving up the average. The two weeks of
the live record before the change, held out of that search, bore it out —
twenty-two of the twenty-five that met them won, fourteen of the thirty-three
that did not.

For weighing the rules away from the server there are two tools. Run on the
server, `scripts/export-signals.sh` writes the record's tables — patterns,
setups, scans, the latest replay — as CSV in one tar.gz. And
`tradoor-server signal-research out.jsonl` (`research`, no database) replays
the four-hour rules over some five hundred days of the screened coins' bars,
writing each pattern as a JSON line: the scan that first saw it and the one
that saw it turn, what else was known then (RSI and Stochastic RSI at the
drives and the entry, how far the third drive sits off the line, the trend and
volatility it came out of, Bitcoin's), each plan's result, its limit, and the
bars after the third drive — so filters and plans can be tried offline.

Footprint is the same prints kept by price rather than summed: a trade lands
in the level its price falls in, and a minute is a column of levels
(`footprint_minute`, `/api/footprint?market&from&to`). BTC and ETH are recorded
on Binance, Bybit, Bitget, Gate and Lighter, SOL on the last three, BTC and HYPE on
Hyperliquid and gold on it and Binance (`MARKETS` in `footprint.rs`), at the
finest level a reader would want, a dollar on BTC, a tenth on ETH and a cent on SOL,
since coarser groupings are made by adding levels together and cannot be undone. A
month of minutes is kept, and hours for good.
The levels of a minute are packed into one blob: the lowest
level, then each level as the gap from the one before it and the two volumes,
as varints of thousandths of a coin. A busy minute of BTC packs into some 130
bytes where a row per level would be forty rows and ten times the bytes.

A restart of the server, or a socket that drops, must not leave a hole in them.
Stopping, the server writes the minute under way as far as it got, and the next
run adds its own part to it. On Binance, Bitget and Gate the minutes cut are then asked
for whole and put in the place of what was heard (`footprint_gaps.rs`); Lighter's
are read back in `footprint_lighter.rs`; Bybit and Hyperliquid give no more than
their last trades, so what passed while the server was away is missing there at
first. The files Binance, Bybit and Bitget publish of every trade then replace the
whole day, minutes and hours, whether or not a hole was seen (`mend` in
`footprint_history.rs`; each day read is marked in `footprint_archive`), for the
month that minutes are kept. Binance's and Bybit's are out the next morning; one of
Bitget's runs from 16:00 to 16:00 UTC and is out a day and a half after it ends. So
Hyperliquid alone keeps what a restart cost it.

Hours from before the server recorded come from the same files
(`TRADOOR_FOOTPRINT_HISTORY`, market@first-day), and on Gate and Lighter the minutes of
each day that ends as well. Gate writes a file a month of every trade
(`footprint_gate.rs`): days no file has, the month under way or one it never published,
are paged through its REST, where a future's size is cut to whole contracts unless a
header asks for its fraction, and each hour is kept only if it comes to the coins of
Gate's own candle. Its futures files also hold trades off the book, taken over in
liquidations by the look of them, which REST and the candles leave out: an hour of a
file that is a thousandth off its candle is read again by REST, which reaches back 180 days.
Lighter puts a day of all its markets in one Parquet file on AWS Open Data
(`footprint_lighter_files.rs`), and only the six columns needed are downloaded, a tenth
of it; its REST answers for the last half hour alone. Both are read the newest day
first.

A chart of minutes asks for its days one at a time, the minutes already added
up into the longest bars its own are made of — 1, 2, 3, 5, 10, 15 or 30
minutes — and packed (`crates/codec/src/footprint.rs`, read in the page by
`crates/footprint-wasm`): a sixth to a half of what the minutes take as JSON,
and the same figures to the thousandth of a coin they are stored in. A day is
kept by the browser and the edge only once it is settled, two days over with
every minute of it in its file (`/data/footprint-bars/{venue}/{symbol}/{bar}m/{day}.tfb.gz`);
until then (`/api/footprint/day?market&bar&day`) it is asked about each time and
sent again only where it changed. Where neither can be read the page falls back
to the minutes. Bars of hours come from `/api/footprint/history`, whose answer
carries a `mark`: a digest of every bar but the last two. An open chart sends it
back each minute (`held`) and gets only the bars after it while all before are
as they were, or the whole again where one has changed, as an archive's day does.

The chart folds those minutes into its own bars and groups them onto ONE price
grid for the screen, since a row that does not line up with its neighbour has
nothing to compare against. A level reads as Split (the two sides apart),
Delta, Total, Cluster (a bar as long as the level was busy, with its volume
where it fits), Ladder (the delta added up from the foot of the bar),
Two-sided (a bar a side, sold to the left and bought to the right) or
Delta × Volume (the delta in a cell coloured by it, and beside it a bar as long
as the level's volume, in no side's colour; both figures or, too tight, neither);
the candle stands at the left of the cells or, on Bid × Ask, Split and
Delta × Volume where asked and on Two-sided always, in a gap between the two. Every number is written in black or white, whichever
stands out more from the colour its cell actually shows. A side
that took so many times what the other side took one level away — the
diagonal, since a buyer lifts the offer where a seller hits the bid beneath it
— is ringed, and so many in a row are marked as one run: two and a half times
and three rows unless the reader sets their own, and never a side under the
least they set, else a twenty-fifth of the bar's loudest. A bar's busiest level,
and each such run, can be carried to the right until a later bar trades in it
(`Naked` in `crates/render/src/footprint.rs`): worked out bar by bar as they
close and kept, so a trade costs nothing. Each bar outlines the
rows holding seventy per cent of its volume and rings the one that traded most,
either left out where the reader says so;
its volume and delta are written under it, and every visible bar summed by
price is drawn against the right edge, each row with what traded there.

A footprint can count large orders alone. An exchange reports one market order as
many trades, one for each resting order it took, so the server puts trades of one
time and side together and judges the order by the whole of it
(`bins/server/src/sizes.rs`), as the tape does; two orders of the same millisecond
and side read as one. BTC and ETH on Binance, Bybit and Bitget, and SOL and XAU on
Binance's perpetuals, are kept in ten bands of dollars, edges at 1K, 10K, 25K, 50K,
100K, 250K, 500K, 1M and 5M, in files under `data/sizes`: by the minute and hour
for good (CVD by Trade Size, `delta("trades-100k-max")` in any script), and for 35
days by price from $10K up (the footprint, `min=` on its three requests) and one by
one from $25K up (the Flow indicator's single orders). A day of BTC is about 0.6 MB.
Binance's days are read whole from its archive of every trade
(`TRADOOR_TRADE_SIZE_DAYS`), which also mends a day the server missed a part of, the
footprint's minutes with it; the
others begin when the server does. The bar under way is counted in the browser from
the exchange's own trades, put together the same way (`LargeOrders` in
`web/src/lib/fp-minutes.ts`).

Every other market's footprint is recorded in the reader's own browser
(`lib/fp-recorder`): while a chart shows a market, its trades come off the
exchange socket the DOM and tape share and are bucketed by minute and level —
about a hundred-thousandth of the price, never finer than its decimals — then
written every ten seconds to IndexedDB (`lib/fp-store`), a minute a record of
int32 steps and float32 sides, with the spans recorded whole beside them.
Nothing reaches the server. One tab records a market, the one holding its Web
Lock; the others read the database and hear each write, and the minute under
way, on a BroadcastChannel. The hours no tab was open are filled from Binance's
`aggTrades` where it is the market's exchange — the last day's gaps, newest
first, paced under its weight limit and capped at a hundred and twenty calls a
recording — straight from the browser, not through the relay. Minutes are kept
seven days by default (Settings, General: one to thirty), the database's size
is shown there per market, and any market or all of them can be deleted. A
chart folds the minutes as it folds the server's, and a bar no recording reached
is its thin candle alone.

An alert can be on a drawing (`alert_shape`): a level, a line between two points
read at the time of each trade, straight on the scale it was made on, or the band
between two edges, which adds Entering, Exiting, Inside and Outside. Its row keeps
what it watches, so the watchers never look at the drawing.

A drawing changed is sent by `lib/drawing-saves.ts`: one request at a time for
each, what changes meanwhile put together in the next, and tried again until the
server is reached. One just drawn can be moved, restyled and written in before it
has its id.

Price alerts are rows per browser id, like drawings (`/api/alerts`); the
browser watches the prices, each alert market's daily candle stream, and fires
them — Crossing, Crossing Up or Down, Greater or Less Than — with a sound, a
notice in the page and, when the tab is out of sight, a system notification.
One tab watches, the one holding the `tradoor-alerts` Web Lock; the rest follow
over a BroadcastChannel and read the list again every half minute. The server
watches as well (`alert_watch`): every market with an active alert is followed
on its exchange's public trade stream, so an alert fires with no browser open
at all — on every exchange with a trade stream, which leaves only the indices
to the page. An exchange no alert names opens no socket; each trade is looked
up under its market and passed over unless its move from the last price
reaches one of that market's levels, so a busy market costs a lookup and a
search of a few sorted levels a trade. Exchanges that name their markets their
own way have the catalogue's `native` translate both the asking and the
answering (`trades`). Both sides record a trigger through the same two statements and the
alert must still be active for them to take, so it fires once however many
watchers see it. The chart draws each active one as a level to drag or delete:
with a mouse a click picks it — its ring fills — and only then does a drag
move it, so a press meant for the chart cannot shift it; a finger holds it
instead. Its label is written in the line's own colour.

Signing in with Telegram (`account`) is how a browser gets back to its
things — history cleared, another device — with every row still keyed by the
id they were made under.
Settings mints a one-use code and opens `t.me/<bot>?start=in_<code>`; the bot
asks the Telegram user who opened it, in their private chat, whether it was
them, with a Yes and a No button (so a link someone else sent cannot sign
their browser in as you), and on yes the code holds the account until the
browser that minted it collects it, once (`/api/account/signin/{code}`): what
it collects is a session of the account (`account_session`), a random token of
its own of which the server keeps only the SHA-256 — never the account's id,
which alone opens nothing, so a screenshot of Settings or a pasted id gives
nobody the account. A user's first sign-in makes the asking browser's id their
account's, their alerts then go to that chat, and the bot's answer names the
news channel, that once. Chats linked before accounts
existed became accounts, the linked id with the most drawings standing for each
person. Signing out of a browser ends its session (`DELETE
/api/account/session`) and gives it a fresh id; signing out everywhere (`DELETE
/api/account/sessions`, or `/signout` to the bot) ends every session of the
account; the account keeps everything.

The indicators an account stars in the picker are kept per row
(`indicator_favourite`, `/api/account/favourites`), not in the workspace, which
is saved whole and whichever copy changed last wins: a star on the phone must not
be lost to a desktop tab open all along. A browser that has not signed in keeps
its stars in localStorage, and signing in carries them into the account, once.

An alert that fires is also sent to Telegram, where the reader has linked a
chat (`telegram`, `TRADOOR_TELEGRAM_TOKEN`). A bot cannot open a conversation,
so Settings opens `t.me/<bot>?start=<code>` with a one-use code that says which
browser id the chat belongs to; `/stop` in the chat ends it. Updates are long
polled, so the server needs nothing reachable from the internet, and messages
go out one at a time to stay inside Telegram's per-chat rate. Each carries the
level, the price that met it and the time in the reader's own zone, with a
green or red circle for the way it came — a chat message carries no colour of
its own, where the page draws the same thing as a green or red arrow. Messages are taken back
after two days by default (Settings can change it, or keep them): Telegram
allows that for 48 hours after sending and not a minute longer. The watchlist streams each
market's daily candle, so its change and volume run from 00:00 UTC, not over the rolling 24 hours an exchange ticker reports. It
is one ordered list in which `#Name` entries head sections; a section folds
shut and drags with its markets, and markets carry colour flags. Values reads
one market at a glance: its day against the 14-day ATR, returns from 7 days to
a year, RSI, StochRSI and EMA trend on 15m to 1W, the prior day's, week's and
month's highs and lows with the prior session's value area, sorted around
price, and for a perpetual the server's open interest and liquidation totals. TPO is a way of
drawing a chart rather than a panel of its own: the chart's candles are the
brackets and the period says how long a profile runs — a UTC day, week or
month, Asia, London or New York (on their own summer time), Intraday (the three
of them each day) or sessions of one's own. Profiles stand
side by side, each as wide as its widest row and a few columns apart, not at
their time: the time scale is warped, a run of bars squeezed into the columns
its profile takes, so drawings, the crosshair and studies still sit on their
own times. A chart opens on square blocks — the fewest of the newest profiles,
a week or more, whose prices fit at a row as tall as a column is wide — and
while it is auto-scaled the price range never closes in past that square.
Rows are one grid across profiles, in ticks of the price step read off the
prices themselves; on auto, about forty to a median day.

TPO options come in tabs — General, Session, Point of Control, Value Area,
Single Prints, Poor High Low, Initial Balance, Volume Profile — under its names.
A chart stores only what differs from the defaults, and the engine is sent them
as `key=value;…`; colours left at their default follow the theme, which gives a
value area, an outside-value and a point-of-control colour, the rest worked out
from those and the candles'. Everything a profile is read by is built once per
bar change in `tradoor-render::tpo`: rows, volume per row (a bracket's volume
spread over the rows it spans), buying and selling per row where the footprint
recorded every bracket, the value area, initial balance, single prints inside
the profile, poor highs and lows (an extreme two brackets share), and for each
level the first later bar that traded back to it, which is where a naked level
ends. A profile can be expanded to a column a bracket at its time, merged with a
neighbour, or split — back into its sessions, or at a bracket — from its own
menu; the chart keeps those edits by profile start, as `e=…;m=…;s=…`.

A chart's bars are candles, volume candles, a line, a step line or an area; the
panel keeps `line` and `look`, and the engine is told with the styles. A line's
pattern is `0` solid, `1` dashed, `2` dotted, `3` steps or `5` an area, and an
indicator's lines take the same five: a step line holds each value across its own
bar, an area shades the ground down to zero, or to the foot of the pane where zero
is not in it. Volume candles (`price/volume=1`) use the warp TPO does, a knot a
bar: each is one to two columns wide, by its volume against the mean of the fifty
bars before it, and a tick works out the last one alone. The heatmap and the
Spaghetti Chart place their bars by even widths, so neither goes with them.

Times are written in the reader's zone — their device's by default, or UTC or any
named zone from Settings, kept with the workspace. The page resolves the zone to
an offset (again every minute, for daylight saving) and the engine shifts
intraday axis and crosshair labels by it; daily and longer bars keep their
exchange's UTC dates, as a daily candle is a UTC day.

The themes (`web/src/lib/themes.ts`) are also written at each build as a file of
their own, `/themes.json` (`web/theme-list.ts`), for pages of this site that are
not built here and colour themselves as the terminal does.

What a chart writes on its scales and draws around its bars can each be hidden:
the switches (`web/src/lib/chart-labels.ts`) are kept with the theme and reach
the engine as one number, `chart/labels`, a bit each. An indicator's values are
off until asked for, all at once there or one alone by its own `values` and
`edge` styles. What belongs to one indicator or chart type, a pane's guide labels
or TPO's naked POC on the scale, is in its own settings.

Every indicator in a pane of its own has two guides, `upper` and `lower` in its
styles, with their line (`guides`) and their boxes on the scale (`guideTags`).
RSI and Stochastic RSI share one pair, owner `pct`, at 80 and 20; the others have
none until a level is typed. The page offers them by the pane the engine names for
the study, so a new indicator has them without a line of its own. A pane makes room
for a level near its values, and leaves out one far off, as a MACD level from
another market would flatten it.

Some networks block the exchanges' names — Indonesian ISPs and carriers answer
Binance and Bybit with a block page — and a browser there reaches neither their
REST calls nor their streams. It falls back to the tradoor server: a REST call
that fails at the network level is retried through `/api/relay/rest` (klines and
pings on allow-listed hosts and paths only), and each stream's address list ends
with `/api/relay/ws?venue=…`, which the hub moves to when the exchange's own
sockets fail before a word. A carrier may swallow a call rather than refuse it,
so a socket to an exchange not open in five seconds, or a request not answering in
seven, counts as failed; the relay, with nothing after it, is given twenty. What failed is remembered for five minutes by `engine/reach.ts`,
shared between the page and the worker over a BroadcastChannel and kept by the
page past a reload, so on such a network only the first call waits. When the page
comes back into view or online, each socket is asked to prove itself and one that
stays silent six seconds is replaced. The server looks exchange names up over HTTPS at
1.1.1.1 and 8.8.8.8, by address, so its own resolver cannot be lied to either;
the liquidation collector and the market catalogue use the same lookups.

The order system keeps its own account of it, one an exchange
(`trade/venues/route.ts`). While an exchange is out of reach it is asked again
after 5 s, then ever later, five minutes at most, and at once when a phone wakes.
Once every host of it answers, each line the relay carried is opened anew beside
the old one, logged in and pinged, and takes over when no request waits for its
answer. A key bound to the server's address stays on the relay.

An exchange's orders are run by a core in Rust (`crates/order`): what an account
holds, the limits every order is held to, the algorithms and the protection from
liquidation. The core decides and touches nothing: it has no network, clock or
keys, and imports nothing. What came in and the time go in, and what to ask, send
and show comes out. `trade/core/` is its host in the trade worker: it opens the
sockets, reads an account's key, signs and forgets it, and signs only what is on
the exchange's list, which has no withdrawal and no transfer. Each exchange has a
core of its own, a WebAssembly module fetched the first time an account of it is
attached. One that stops on a fault answers whatever waited with "check the order
before sending it again", and another is opened in its place. Its tests are random
days on pretend exchanges that speak as each real one does
(`trade/venues/*.stress.test.ts`), and the core's unit tests. Training's paper
account and its algorithms stay in TypeScript (`trade/venues/paper.ts`,
`trade/algos.ts`); the same random runs hold the two sets of algorithms to each
other.

Shapes are drawn with WebGL2 in the worker where the browser allows it there
(iOS 17 and up, every current desktop browser) and with the worker's 2D canvas
where it does not: a frame is single-coloured triangles, so runs of one colour
fill as one path. `?renderer=2d` forces that path in development.

iOS takes a page's WebGL contexts back when it is put away or short of memory,
which leaves the chart's shapes blank, its labels still there. The worker asks
for the context back (`preventDefault` on `webglcontextlost`) and, once it is
restored, the engine makes its program and buffers again and draws
(`Gl::restore`); a context not back within three seconds says so in the status
line. `__tradoorSend({ t: 'loseGpu', id: 'chart-1', ms: 1500 })` in a
development console loses one and gives it back.

The worker is built as one file, its lazy imports inlined (`vite.config.ts`).
A chunk split off it imports back from the worker's own file, and Safari runs
that file a second time in the same worker on the first such import — the
loaders of the exchanges past Binance and Bybit, or a liquidation feed reading
one: the copy took the page's messages with no charts, while the first kept
drawing what it had, a chart that no longer answered a touch or a market.
The newest exchanges' sockets and loaders (Gate, Aster, HTX, Bitfinex, Deribit,
Coinbase, Bitstamp, BingX, BloFin: `engine/venue-pack.ts`) would so be in every visitor's worker, so they
are built apart with `?worker&url` into one file that imports nothing back, and
fetched with the first market on one of them. It hands itself over on
`globalThis`, as a build of that kind keeps no exports. Their trades and books
are in `engine/orderflow-venues.ts`, on the page, an ordinary lazy import: a chart
loads `orderflow-streams` for footprints, so they would otherwise be in the first
download too.
`?debug` shows, under every chart, what its engine holds, and which worker
answers a ping, since when, and with how many charts.

A chart is told its market by an effect, and an error anywhere in the same
update ends the rest of that update — on an iPhone a chart kept the last
market's bars under the new one's name. The engine's status names the market
it holds, so every two seconds a chart that does not follow is told again; and
an error nobody caught shows as a notice, a phone having no console to read it in.

The symbol search ranks what a query matches — exact symbol, then base, then
prefix, then anywhere — and among equals by how much the coin trades on every
exchange together, its dollar markets summed, then by the market's own
turnover: "SO" is SOL's markets before SONIC (`lib/symbol-rank.ts`). With
nothing typed it lists each coin once, at its busiest market, the most traded
first; Gainers and Losers list the day's biggest moves the same way, dollar
markets turning over a million or more. Stablecoins against each other are
left out of those lists, and found when typed. Bitget's stock tokens report the
stock's own turnover, billions a day; the catalogue keeps none for them.

A chart's market may be a ratio, `venue:A/venue:B` — XPL on Bybit priced in BTC
on Binance — offered by the symbol search when a query has a stroke between two
markets (`BYBIT:XPLUSDT.P/BINANCE:BTCUSDT` works too). The worker
loads `engine/ratio.ts` only then: each side is its own market's series, folded
to the chart's bars and divided bar by bar, and the forming bar is the two
streams divided once both stand on the same bar. No exchange ticks a ratio, so
its decimals come from its own moves, up to ten. Liquidations, flow marks and
alerts stay off it; its drawings are kept under its own name.

On a phone (under 760px wide) the workspace is one chart and nothing else,
the shape every phone charting app has: the chart in use fills the screen, its
own toolbar is the top of the app and carries the menu, and the panels a wide
window keeps beside it open over the chart from that menu, one at a time. A
panel the layout never had is added as a tab beside the chart the first time it
is asked for. Choosing a market in the watchlist closes the sheet, since that is
what it was opened for. Two fingers on the chart zoom time about the point
between them and carry the chart with it; the engine hears a pinch in the
wheel's own language, since it knows nothing of fingers. The saved layout is not changed, so a wider window shows
the splits again.

A phone can also show two halves, one over the other (`workspace/halves.ts`),
each a chart or any panel, chosen in the menu: the tape over the footprint, say.
One of them is always a chart, for the bottom bar to act on, and the panel beside
it follows its ticker, or gives it one. Which two, and where the bar between them
was dragged, are kept by that browser for each desktop.

A chart panel's canvases and engine slot live as long as the panel, not as long
as its tab is shown: a browser allows a page about sixteen WebGL contexts and
frees a dropped one lazily, so a context per mount blanks charts after a few tab
switches. A hidden chart is not drawn but keeps its bars and streams, and shows
again at once.

**The minimap** (`workspace/Minimap.tsx`, its sums in `lib/minimap.ts`) is a strip
along the foot with the history of the chart in use and the stretch it shows lit
on it, or under each chart whose own button asks for one, as tall as its top edge
is dragged. It goes back as far as the chart can be
taken at its timeframe and opens on 1,440 of its bars (a day of 1m), or on what
its reader last asked for at that timeframe, never less than the chart shows: on
seven years a minute chart's window is a hair at the right edge. Its line is the
market's daily bars, read whole and in finer ones for a short stretch, never the
chart's own: a minute chart holds days, not years. The worker's side is
`engine/mini.ts`, fetched with the first minimap shown. It tells the page the
chart's window after each drawn frame, on a port for each strip, and takes the
chart where its strip is moved to.

A chart taken far back holds a stretch of its history alone, not every bar up to
now, for the engine works over all it holds each time a bar closes: a minute chart
with three years up to now stood still for 1.7 seconds at each. Further back than
40,000 of its bars (8,000 where they come from the exchange itself, not stored
files) it stands in a `Stretch` (`mini.ts`), a series of its own that `Slot.far`
puts in place of the market's: about 13,000 bars round the place, with the week
before it for levels and a weekly VWAP. Scrolled on by hand it is read on that way
and let go of behind; back within half that distance of now, the chart takes its own
bars again. Nothing of now is drawn or streamed into it (`set_apart`: no last price,
countdown or live bar), and a double click on the time axis is the way back. A chart
whose strategy tester is open keeps every bar up to now, and so goes back only as
far as it can hold them (`held`). How far back there is, is the market's first
stored bar, or, at an exchange that keeps few, found by asking once (`gone`).

A chart scrolled on past what its strip shows takes the strip with it (`beyond`): as
long as before, the window in its middle again, half a strip of older history to its
left to be pressed on, and what was seen still there coming forward. Older bars are
read by one reader per chart, whose target a drag moves on; dragged through years, it
reads where the hand rests.

**The least bar spacing** (`chart/minSpacing`, beside the margins in Settings and in
the minimap's own menu) is how far a chart zooms out, down to 0.02 pixels a bar. Many
bars on one pixel column are drawn as one mark from their lowest to their highest
(`Marks` and `Frame::thinned` in `paint.rs`), so the cost goes by the pixels, not the
bars; and ten pixels of bars always stay in view.

### The Order Book panel

One panel (`web/src/panels/BookPanel.tsx`) with three views to start from —
Basic, Standard, Advanced — which are nothing but three sets of the same
settings (`web/src/lib/book-settings.ts`). A panel stores its view and, for each
view, only what was changed from it, so a view improved later improves for
everyone who kept it.

```text
page                                    order-book worker                    network
──────────────────────────────────────  ───────────────────────────────────  ──────────────
toolbar, header, guide            ──►   Flow per market (as the DOM's)     ◄─ books, trades
settings and places as numbers    ──►     → crates/book-wasm: books, merge,
wheel, pointer                    ──►       rows, bars, text → quads
which exchanges send, spread      ◄──   WebGL2 (or 2D) → ImageBitmap → canvas
```

- **Where things stand** is worked out once, in `book-layout.ts`: the page
  writes the header from it and the Rust draws the rows by it, so the two line
  up. The Rust reads settings and places as plain numbers in a fixed order; a
  test reads that order out of `view.rs` itself.
- **Arrangements**: `list` (asks over bids), `wings` (a ladder, what waits on
  the wider wing and what traded, its numbers over its bars, on the other), `facing` (bids beside asks). Too
  narrow for `facing`, a panel falls back to `list`.
- **Exchanges added together** are matched by coin and last price
  (`book-markets.ts`): some list a coin by the thousand and do not say so, and
  two coins can share a name. At most twelve at once.
- **Farther out** than the live book goes, OKX and Hyperliquid are asked for a
  coarser picture now and then (`engine/book-far.ts`), and it counts only past
  where the live one ends. A sum some exchange does not reach says `≥`.
- **Beside the price** (`spark`, `gauges`): bought and sold of late, and which
  side is heavier three ways — IMB, what waits; UPD, what was added less taken
  these last five seconds; WGT, what waits, the nearest counting most. All count
  as many rows of one side as of the other.
- **Cost**: books are read at most every 100 ms, a frame is drawn only while
  something changed or is still easing, and a panel out of sight lets go of its
  sockets.
  With 100 ms between books and bars that glide (`ease`), that is every frame:
  about 20 % of the graphics process, against 4 % with the glide off (the DOM: 6 %). The worker, its wasm, the settings and the guide load with the first
  such panel.

### The Spaghetti Chart

Up to 150 coins as lines of per cent, for the built-in indicator and any script
that says `compare(…)`. The chart's own worker does none of it: the script's
pane is empty to the engine, and a layer over it draws the lines.

```
/api/closes (one file, 200 coins) ─┐
!miniTicker@arr (one stream)  ─────┤→ spaghetti-worker → crates/spaghetti-wasm → WebGL2
engine worker → port: where the chart stands ┘   (compare(…) read by Frost Script's wasm)
```

- **What is held.** A close a bar a coin, single precision, 2,048 bars, in a
  ring: a new bar is written over the oldest. The graphics chip holds the same
  picture (an `R32F` texture, a bar a column, a coin a row), so a price that
  ticks sends one column, and a drag or a zoom sends eight numbers a line and no
  points at all. What a line counts its per cent from is one of the eight.
- **In step.** A browser takes a worker's picture as a frame begins, so lines
  drawn once the chart had drawn were a frame behind it at every step of a drag
  (98 % of frames). The engine therefore says where a drag or a zoom took it as
  it hears of it (`Slot.afterInput`: four numbers, only where the view moved and
  a layer listens), some milliseconds before the frame that shows it. The lines
  are drawn there and then beside the screen and put on it as that frame starts:
  put on it at once, a phone showed them a frame early. Said at the frame's
  start instead, both workers drew at once and the chart's own words fell
  behind its candles.
  After each frame it posts the whole view, prices too, as it does for the
  heatmap; these lines are drawn again only if something of theirs changed.
  With both on, the engine tells this layer and it tells the heatmap
  (`lib/view-chain.ts`): the engine knows of one port.
- **The scale by hand.** A drag or a wheel on the per cent scale stretches it, a
  double-click fits the lines again, by the same steps as the price scale's.
  The page catches those before the chart does and tells this worker alone: the
  engine's scale there is an empty pane's. It stretches about nought, and a pan
  of the chart then takes the lines up and down too. Not kept: another bar
  length, or other settings, fit the lines again.
- **Rust** works out the base of each line, the range, the scale's figures,
  which lines are named and where so that no name lies on another, and the line
  under the pointer. On a scale of their own 0 % is always written, where every
  line began: the names part round it, coins that are up above it and coins that
  are down under it, so a side with little room names fewer and the other more.
  Lines that fit their pane leave room for one name on each side.
- **A click on a line** picks the indicator, as on any other's: its row comes up
  with its buttons, the names folded away or not, and Delete takes it off. The
  engine is asked first (`studyAt`, `drawingAt`); where it has nothing there, the
  page asks this worker (`at`), which picks as the pointer does.
- **History** comes from the tradoor server (`bins/server/src/closes.rs`), which
  reads each bar length from Binance once for everyone, when someone first asks,
  and a bar at a time after. Each browser asking for itself would be 150 requests
  a chart, and through the relay all on the server's one address. Coins the
  server does not keep are asked of their exchange, four at a time.
- **The figure at the pointer** is the page's, laid over the engine's own, which
  counts in the empty pane's scale.
- **On the Community page** a card's lines are worked out by the server
  (`bins/server/src/spaghetti.rs`, the same `crates/spaghetti-wasm`) from the
  closes it already keeps, and sent with the rest of the card as heights in
  tenths of a pixel, never as a picture; `web/src/community/still.ts` draws
  them. The page's rules for what is drawn, named and coloured are written twice,
  in Rust and in `lib/spaghetti.ts`: both are held to
  `web/src/lib/spaghetti-cases.json` by their tests. Scripts that compare are
  drawn last in a round, so they keep no other card waiting; one whose coins are
  still being read (a month of 1h bars takes minutes after a start) comes with a
  later round. The chart a card opens runs this same worker
  (`web/src/community/lines.ts`), with the scale and the names from
  `lib/spaghetti-scale.ts`, which the app's own layer uses too.

## Why these choices

- **WebGL2 written by hand, not wgpu.** Measured on this renderer: 11 KB gzip
  for the WebGL2 path against 653 KB for wgpu. WebGPU can come later behind
  the same `Frame`.
- **Partitions, not candle tables.** Integer ticks, delta and varint columns,
  gzip: about 16 bytes a bar, served without a query.
- **The browser talks to exchanges directly.** Both venues allow it (CORS), so
  the server never proxies market data and never becomes the bottleneck.
- **One engine for server and browser.** Indicators, folding and profiles are
  the same Rust in both places, so a number on the chart is the number a
  backtest or alert would use.
