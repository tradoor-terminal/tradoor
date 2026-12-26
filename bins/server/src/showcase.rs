//! The Community showcase's cards, drawn here once for everyone: each public
//! script, and each of tradoor's own, run over the bars of the chart it was shared
//! from and held as a finished chart (`tradoor_render::Chart`, the one the browser
//! draws with). A card asks for it at its own size and is sent the drawing itself —
//! its shapes and its words, in the screen's own pixels — which the page fills in:
//! no image is made or kept, and the page runs nothing.
//!
//! Every chart is drawn again each `EVERY`, and a script shared or changed as it is
//! saved. What cannot be drawn here — a market on an exchange whose history the
//! server does not read, or one that does not answer — is left to the page, which
//! draws it with its own engine as it does a script that is opened.
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail};
use axum::extract::{Path, Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use tradoor_core::live::LiveBar;
use tradoor_core::timeframe::fold;
use tradoor_core::{Candle, ChartTimeframe, Interval};
use tradoor_limits::Limited;
use tradoor_render::{Align, Baseline, Chart, Color, Frame, Rect};
use tradoor_store::now_ms;
use tradoor_venues::{coinbase, Exchange, MarketRef, Venue};

use crate::api::{aside, ApiError, ApiResult, AppState};
use crate::rule_watch;

/// How often every chart is drawn again.
const EVERY: Duration = Duration::from_secs(30 * 60);
/// After a round that left some undrawn, how soon those that have no chart yet are tried again: an exchange busy
/// then may answer now. One that has an older chart keeps it until the next `EVERY`.
const RETRY: Duration = Duration::from_secs(3 * 60);
/// After a start, and between a script saved and its chart drawn.
const SETTLE: Duration = Duration::from_secs(3);
/// Bars a script is run over: as many as the page opens a chart with.
const BARS: usize = 1500;
/// Base bars read for them at most, where the timeframe is folded from shorter ones.
const MAX_BASE: usize = 6000;
/// Times a script is run again, given the markets it asked for the time before.
const ROUNDS: usize = 4;
/// How long a read waits for room in this server's share of an exchange.
const PATIENCE: Duration = Duration::from_secs(20);
/// Tradoor's own layers, left off: a card shows candles and the script.
const LAYERS_OFF: &str = "ribbon,ema200,volume,liquidations";
/// Where a script shared before previews were kept is drawn, and tradoor's own are.
const MARKET: &str = "binance-perp:BTCUSDT";
const TIMEFRAME: &str = "1h";
/// The most a card, or the chart of a script being opened, may measure, in the screen's pixels.
const MAX_SIDE: u32 = 4096;

macro_rules! sources {
    ($($kind:literal)*) => { &[$(($kind, include_str!(concat!("../../../crates/frost-script/sources/", $kind, ".frost")))),*] };
}
/// tradoor's own indicators, by kind.
const OWN: &[(&str, &str)] = sources!(
    "aggregatedfunding" "aggregatedliquidations" "aggregatedvolume" "atr" "avwap" "bb" "coinbasepremium" "cvd" "cvdaggregated" "ema" "ema200" "emacross" "flowmarks" "fvg" "ichimoku" "keltner"
    "keylevels" "longshortratio" "macd" "moon" "obdepth" "obv" "ribbon" "rsi" "sessions" "sma" "smacross" "stochrsi" "supertrend" "swingmap" "volume" "volumedelta" "vwap"
);
/// Which of them the page leaves out, and the timeframe each is best seen on: the page reads the same file.
const OWN_SHOWN: &str = include_str!("../../../crates/frost-script/sources/showcase.json");

#[derive(Clone, Debug, PartialEq)]
struct Script {
    id: String,
    source: String,
    inputs: Vec<f64>,
    market: String,
    timeframe: String,
    updated: i64,
}

struct Held {
    updated: i64,
    chart: Mutex<Chart>,
}

#[derive(Default)]
pub struct Showcase {
    held: RwLock<HashMap<String, Arc<Held>>>,
    changed: tokio::sync::Notify,
}

impl Showcase {
    /// A script was shared, changed or taken down.
    pub fn changed(&self) {
        self.changed.notify_one();
    }

    fn get(&self, id: &str) -> Option<Arc<Held>> {
        self.held.read().ok()?.get(id).cloned()
    }

    /// Every chart drawn again, or without `all` only those whose script is not the one drawn: how many could not be.
    async fn refresh(&self, state: &AppState, http: &reqwest::Client, all: bool) -> anyhow::Result<usize> {
        let start = Instant::now();
        let mut scripts = own_scripts();
        scripts.extend(shared(state).await?);
        if let Ok(mut held) = self.held.write() {
            held.retain(|id, _| scripts.iter().any(|s| s.id == *id));
        }
        let mut read = Reader { state, http, bars: HashMap::new() };
        let (mut drawn, mut left) = (0, Vec::new());
        scripts.retain(|s| all || self.get(&s.id).is_none_or(|h| h.updated != s.updated));
        // Those that need no catalogue first: a server just started has yet to read it.
        let mut due: std::collections::VecDeque<(Script, bool)> = scripts.into_iter().map(|s| (s, true)).collect();
        while let Some((s, alone)) = due.pop_front() {
            let chart = draw(&mut read, &s, alone).await;
            let Ok(mut held) = self.held.write() else { bail!("the held charts are locked") };
            match chart {
                Ok(Some(chart)) => {
                    drawn += 1;
                    held.insert(s.id, Arc::new(Held { updated: s.updated, chart: Mutex::new(chart) }));
                }
                Ok(None) => due.push_back((s, false)),
                Err(e) => {
                    left.push(format!("{}: {e:#}", s.id));
                    // The one drawn before stands, unless it is another script's by now.
                    if held.get(&s.id).is_some_and(|h| h.updated != s.updated) {
                        held.remove(&s.id);
                    }
                }
            }
        }
        if drawn + left.len() > 0 {
            tracing::info!(drawn, left_to_the_page = left.join("; "), ms = start.elapsed().as_millis() as u64, "community charts drawn");
        }
        Ok(left.len())
    }
}

pub fn start(state: AppState, doh: &Arc<crate::dns::Doh>) -> anyhow::Result<()> {
    let http = reqwest::Client::builder().dns_resolver(doh.resolver()).user_agent(concat!("tradoor/", env!("CARGO_PKG_VERSION"))).timeout(Duration::from_secs(20)).build()?;
    tokio::spawn(async move {
        let mut next = Instant::now();
        loop {
            tokio::time::sleep(SETTLE).await;
            let all = Instant::now() >= next;
            if all {
                next = Instant::now() + EVERY;
            }
            let left = state.showcase.refresh(&state, &http, all).await.unwrap_or_else(|e| {
                tracing::warn!(error = %e, "drawing the community's charts");
                1
            });
            let wake = if left > 0 { next.min(Instant::now() + RETRY) } else { next };
            tokio::select! {
                _ = tokio::time::sleep_until(wake.into()) => {}
                _ = state.showcase.changed.notified() => {}
            }
        }
    });
    Ok(())
}

// ---------------------------------------------------------------- the scripts

#[derive(Deserialize)]
struct Shown {
    skip: Vec<String>,
    timeframes: HashMap<String, String>,
}

/// tradoor's own, by the ids the page gives them.
fn own_scripts() -> Vec<Script> {
    let shown: Shown = serde_json::from_str(OWN_SHOWN).expect("showcase.json is read by a test");
    OWN.iter()
        .filter(|(kind, _)| !shown.skip.iter().any(|s| s == kind))
        .map(|(kind, source)| Script {
            id: format!("tradoor{kind}"),
            source: source.to_string(),
            inputs: Vec::new(),
            market: MARKET.into(),
            timeframe: shown.timeframes.get(*kind).map_or(TIMEFRAME, String::as_str).into(),
            updated: 0,
        })
        .collect()
}

/// The public ones, as the Community lists them.
async fn shared(state: &AppState) -> anyhow::Result<Vec<Script>> {
    let rows = state
        .work
        .get()
        .await?
        .query(
            &format!(
                "SELECT id, source, updated_at, preview_market, preview_timeframe, preview_inputs FROM frost_script
                 WHERE public AND removed_at IS NULL AND checks ORDER BY updated_at DESC LIMIT {}",
                crate::scripts::MAX_COMMUNITY
            ),
            &[],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| {
            let preview = crate::scripts::preview_json(r.get(3), r.get(4), r.get(5));
            let text = |k: &str, or: &str| preview.get(k).and_then(Value::as_str).unwrap_or(or).to_string();
            Script {
                id: r.get(0),
                source: r.get(1),
                inputs: preview.get("inputs").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_f64).collect()).unwrap_or_default(),
                market: text("market", MARKET),
                timeframe: text("timeframe", TIMEFRAME),
                updated: r.get(2),
            }
        })
        .collect())
}

// ---------------------------------------------------------------- drawing one

/// A market's bars at the chart's times as a script reads them: open, high, low, close, volume, buyers.
type Columns = [Vec<f64>; 6];

enum Ran {
    Drawn(Box<Chart>),
    /// Markets it read and was not given.
    Wants(Vec<String>),
}

/// The script's chart, or nothing where it is to be drawn `alone`, without the catalogue, and needs it.
async fn draw(read: &mut Reader<'_>, s: &Script, alone: bool) -> anyhow::Result<Option<Chart>> {
    let tf = ChartTimeframe::parse(&s.timeframe).ok_or_else(|| anyhow!("{} is not a timeframe", s.timeframe))?;
    let market = MarketRef::parse(&s.market).ok_or_else(|| anyhow!("{} is not a market", s.market))?;
    if alone && !named_as_here(market.venue) {
        return Ok(None);
    }
    let bars = read.bars(&market, tf).await?;
    let time: Vec<i64> = bars.iter().map(|c| c.open_time).collect();
    let mut others: Arc<Vec<(String, Columns)>> = Arc::default();
    for _ in 0..ROUNDS {
        let (script, given, theirs) = (s.clone(), bars.clone(), others.clone());
        // On a thread of its own with room to spare, as a script is checked (`scripts::checks`): one that brings
        // the chart down takes the thread with it, and nothing else.
        let ran = tokio::task::spawn_blocking(move || std::thread::Builder::new().name("showcase".into()).stack_size(64 << 20).spawn(move || run(&script, tf, &given, &theirs, now_ms()))?.join().map_err(|_| anyhow!("it brought its thread down"))?).await??;
        let wants = match ran {
            Ran::Drawn(chart) => return Ok(Some(*chart)),
            Ran::Wants(_) if alone => return Ok(None),
            Ran::Wants(wants) => wants,
        };
        let mut more = others.as_ref().clone();
        for name in wants {
            let cols = read.other(&name, &market, tf, &time).await?;
            more.push((name, cols));
        }
        others = Arc::new(more);
    }
    bail!("it goes on asking for other markets")
}

/// The script run over `bars` (the last one forming, where it has not closed by `now`), and the chart it draws.
fn run(s: &Script, tf: ChartTimeframe, bars: &[Candle], others: &[(String, Columns)], now: i64) -> anyhow::Result<Ran> {
    let last = bars.last().copied().ok_or_else(|| anyhow!("the market has no bars"))?;
    let live = tf.end(last.open_time) > now;
    let mut chart = Chart::new(tf);
    // Drawn on a 2D canvas, which smooths its own edges; and a drawing minutes old counts nothing down.
    chart.set_smooth_lines(false);
    chart.set_countdown(false);
    chart.set_hidden(LAYERS_OFF);
    chart.set_candles(bars[..bars.len() - usize::from(live)].to_vec());
    if live {
        chart.set_live(Some(LiveBar { open_time: last.open_time, open: last.open, high: last.high, low: last.low, close: last.close, volume: last.volume, closed: false }));
    }
    let col = |f: fn(&Candle) -> f64| bars.iter().map(f).collect::<Vec<f64>>();
    let (time, open, high, low, close, volume) = (col(|c| c.open_time as f64), col(|c| c.open), col(|c| c.high), col(|c| c.low), col(|c| c.close), col(|c| c.volume));
    let buy = col(|c| c.taker_buy.unwrap_or(-1.0));
    let theirs: Vec<tradoor_frost_script::Other> = others.iter().map(|(market, [open, high, low, close, volume, buy])| tradoor_frost_script::Other { market, open, high, low, close, volume, buy }).collect();
    let given = tradoor_frost_script::Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &buy, others: &theirs };
    let out = tradoor_frost_script::run(&s.source, &s.inputs, &given, chart.precision().min(12) as u8).map_err(|e| anyhow!("{e}"))?;
    if !out.wanted.is_empty() {
        return Ok(Ran::Wants(out.wanted.iter().map(|w| w.to_string()).collect::<BTreeSet<_>>().into_iter().collect()));
    }
    let (meta, values) = tradoor_frost_script_wasm::drawing(&out, bars.len());
    let id = format!("fx-{}", s.id);
    chart.set_studies(&id);
    chart.set_formula(&id, "", &meta, &values, live);
    Ok(Ran::Drawn(Box::new(chart)))
}

// ---------------------------------------------------------------- what it is drawn from

/// The bars one round of drawing reads, each market once.
struct Reader<'a> {
    state: &'a AppState,
    http: &'a reqwest::Client,
    /// None where it could not be read: not asked again this round.
    bars: HashMap<(String, String), Option<Arc<Vec<Candle>>>>,
}

impl Reader<'_> {
    /// The market's newest bars of `tf`, oldest first, the forming one last with its buyers not said.
    async fn bars(&mut self, market: &MarketRef, tf: ChartTimeframe) -> anyhow::Result<Arc<Vec<Candle>>> {
        let key = (market.to_string(), format!("{tf:?}"));
        if let Some(got) = self.bars.get(&key) {
            return got.clone().ok_or_else(|| anyhow!("{market} was not read"));
        }
        let got = self.read(market, tf).await.map(Arc::new);
        self.bars.insert(key, got.as_ref().ok().cloned());
        got
    }

    async fn read(&self, market: &MarketRef, tf: ChartTimeframe) -> anyhow::Result<Vec<Candle>> {
        let base = base_for(market.venue, tf).ok_or_else(|| anyhow!("{market}'s history is not read here"))?;
        let native = if named_as_here(market.venue) { market.symbol.clone() } else { self.state.catalog.native_names(market.venue, std::slice::from_ref(&market.symbol)).await.remove(&market.symbol).unwrap_or_else(|| market.symbol.clone()) };
        let per = (tf.approx_ms() / base.ms().unwrap_or(tf.approx_ms()).max(1)).max(1) as usize;
        let need = (BARS * per + per).min(MAX_BASE);
        let read = if market.venue.exchange() == Exchange::Coinbase { self.coinbase(&native, base, need).await? } else { rule_watch::read_whole(self.http, market, &native, base, need, PATIENCE).await? };
        // Folded whole: the forming bar too.
        let mut bars = fold(&read, tf, i64::MAX);
        if bars.len() > BARS {
            bars.drain(..bars.len() - BARS);
        }
        let now = now_ms();
        if let Some(last) = bars.last_mut().filter(|c| tf.end(c.open_time) > now) {
            last.taker_buy = None;
        }
        if bars.len() < 2 {
            bail!("{market} has no bars");
        }
        Ok(bars)
    }

    /// Coinbase's bars, a few hundred at a time back from now.
    async fn coinbase(&self, native: &str, base: Interval, need: usize) -> anyhow::Result<Vec<Candle>> {
        let ms = base.ms().ok_or_else(|| anyhow!("Coinbase has no such bars"))?;
        let mut out: Vec<Candle> = Vec::new();
        let mut to = now_ms();
        while out.len() < need {
            let from = to - ms * i64::from(coinbase::MAX_CANDLES - 1);
            let url = coinbase::klines_url(native, base, from, to).ok_or_else(|| anyhow!("Coinbase has no such bars"))?;
            let resp = self.http.get(&url).send_limited_within(PATIENCE).await?;
            let status = resp.status();
            let body = resp.text().await?;
            if !status.is_success() {
                bail!("{status} from {url}");
            }
            let (page, _) = crate::signals::candles_of(&coinbase::parse_klines(&body)?)?;
            let Some(first) = page.first().map(|c| c.open_time) else { break };
            out.retain(|c| page.last().is_none_or(|l| c.open_time > l.open_time));
            out.splice(0..0, page);
            to = first - 1;
        }
        Ok(out)
    }

    /// What a script calls `name`, at the chart's times: another market's bars or what this server records; not a
    /// number where it had none, or is not listed. An error where the page would find what the server cannot read.
    async fn other(&mut self, name: &str, chart: &MarketRef, tf: ChartTimeframe, time: &[i64]) -> anyhow::Result<Columns> {
        if let Some((kind, coin)) = recorded_name(name) {
            return self.recorded(kind, coin, chart, time).await;
        }
        let nothing = || std::array::from_fn(|_| vec![f64::NAN; time.len()]);
        let Some(market) = self.state.catalog.other(name, chart).await else { return Ok(nothing()) };
        let bars = self.bars(&market, tf).await?;
        let mut cols: Columns = nothing();
        let mut j = 0;
        for (i, t) in time.iter().enumerate() {
            while bars.get(j).is_some_and(|b| b.open_time < *t) {
                j += 1;
            }
            let Some(b) = bars.get(j).filter(|b| b.open_time == *t) else { continue };
            for (c, v) in cols.iter_mut().zip([b.open, b.high, b.low, b.close, b.volume, b.taker_buy.unwrap_or(-1.0)]) {
                c[i] = v;
            }
        }
        Ok(cols)
    }

    /// What this server records, from the answers the page reads it off (web/src/engine/served.ts).
    async fn recorded(&self, kind: &str, coin: Option<&str>, chart: &MarketRef, time: &[i64]) -> anyhow::Result<Columns> {
        let coin = match coin {
            Some(c) => c.to_string(),
            None => self.state.catalog.base_of(chart).await.unwrap_or_default().to_uppercase().chars().filter(char::is_ascii_alphanumeric).collect(),
        };
        let step = step_for(time[time.len() - 1] - time[time.len() - 2], kind);
        let query = format!("/?coin={coin}&step={step}&from={}&of={kind}", time[0]);
        let uri: axum::http::Uri = query.parse()?;
        macro_rules! ask {
            ($handler:path) => { $handler(State(self.state.clone()), Query::try_from_uri(&uri)?).await };
        }
        let got = match kind.split('-').next().unwrap_or(kind) {
            "oi" => ask!(crate::open_interest::candles),
            "funding" => ask!(crate::funding::candles),
            "liquidations" => ask!(crate::liquidations::history),
            "longshort" => ask!(crate::long_short::history),
            _ => ask!(crate::depth::history),
        };
        match got {
            Ok(axum::Json(v)) => Ok(fold_steps(kind, &Steps::of(kind, &v), time)),
            // A coin it does not record is nothing on the page too.
            Err(ApiError(axum::http::StatusCode::NOT_FOUND, _)) => Ok(std::array::from_fn(|_| vec![f64::NAN; time.len()])),
            Err(ApiError(_, why)) => bail!("{kind}: {why}"),
        }
    }
}

/// Whether an exchange names its markets as this app does: no need of the catalogue then.
fn named_as_here(venue: Venue) -> bool {
    matches!(venue.exchange(), Exchange::Binance | Exchange::Bybit)
}

/// The bars a timeframe is folded from: as alerts read them, and Coinbase's own few.
fn base_for(venue: Venue, tf: ChartTimeframe) -> Option<Interval> {
    if venue.exchange() != Exchange::Coinbase {
        return rule_watch::base_for(venue, tf);
    }
    let length = tf.approx_ms();
    [Interval::D1, Interval::H6, Interval::H1, Interval::M15, Interval::M5, Interval::M1].into_iter().find(|i| i.ms().is_some_and(|ms| length % ms == 0))
}

const MINUTE: i64 = 60_000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;
/// Open interest and funding carry their last reading this long over a bar with none.
const CARRY_MS: i64 = 2 * HOUR;

/// A script's name for something this server records, and the coin after it, if any.
fn recorded_name(name: &str) -> Option<(&str, Option<&str>)> {
    let (kind, coin) = name.split_once(':').map_or((name, None), |(k, c)| (k, Some(c)));
    let known = matches!(kind, "oi" | "funding" | "liquidations" | "liquidations-usd" | "longshort" | "longshort-binance" | "longshort-bybit" | "longshort-okx") || kind.strip_prefix("depth-").is_some_and(|r| !r.is_empty());
    (known && coin.is_none_or(|c| !c.is_empty() && c.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()))).then_some((kind, coin))
}

/// Steps as long as a bar up to an hour, days for bars of a day or more; the long/short ratio is kept in fives.
fn step_for(bar: i64, kind: &str) -> i64 {
    let shortest = if kind.starts_with("longshort") { 5 * MINUTE } else { MINUTE };
    if bar >= DAY {
        return DAY;
    }
    [MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE].into_iter().find(|s| bar <= *s).map_or(HOUR, |s| s.max(shortest))
}

/// An answer as six columns a step.
struct Steps {
    time: Vec<i64>,
    cols: Columns,
    /// From when a step that is missing had none, rather than was not kept.
    since: f64,
}

impl Steps {
    fn of(kind: &str, v: &Value) -> Self {
        let time: Vec<i64> = v.get("time").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_i64).collect()).unwrap_or_default();
        let none = || vec![f64::NAN; time.len()];
        let col = |k: &str| v.get(k).and_then(Value::as_array).map_or_else(none, |a| a.iter().map(|x| x.as_f64().unwrap_or(f64::NAN)).collect());
        if kind.starts_with("liq") {
            let (long, short) = if kind == "liquidations" { (col("long"), col("short")) } else { (col("longUsd"), col("shortUsd")) };
            let both = long.iter().zip(&short).map(|(l, s)| l + s).collect();
            return Self { cols: [none(), none(), none(), none(), both, short], since: v.get("since").and_then(Value::as_f64).unwrap_or(f64::INFINITY), time };
        }
        if let Some(one) = kind.strip_prefix("longshort") {
            let exchanges: Vec<Vec<f64>> = if one.is_empty() { ["binance", "bybit", "okx"].map(col).to_vec() } else { vec![col(&one[1..])] };
            let long: Vec<f64> = (0..time.len())
                .map(|i| {
                    let read: Vec<f64> = exchanges.iter().map(|e| e[i]).filter(|x| x.is_finite()).collect();
                    read.iter().sum::<f64>() / read.len() as f64
                })
                .collect();
            let ratio: Vec<f64> = long.iter().map(|l| if *l < 100.0 { l / (100.0 - l) } else { f64::NAN }).collect();
            return Self { cols: [ratio.clone(), ratio.clone(), ratio.clone(), ratio, long, none()], since: f64::NEG_INFINITY, time };
        }
        Self { cols: [col("open"), col("high"), col("low"), col("close"), col(if kind == "funding" { "mean" } else { "volume" }), col("buy")], since: f64::NEG_INFINITY, time }
    }
}

/// The steps folded into bars opening at `time`, each running to the next: the page's `foldSteps`, figure for figure.
fn fold_steps(kind: &str, steps: &Steps, time: &[i64]) -> Columns {
    let n = time.len();
    let mut out: Columns = std::array::from_fn(|_| vec![f64::NAN; n]);
    let averaged = kind == "funding" || kind.starts_with("longshort");
    let (mut j, mut last, mut last_at) = (0, f64::NAN, i64::MIN);
    // Not a number once any is, as the page's Math.max has it.
    let of = |a: f64, b: f64, pick: fn(f64, f64) -> f64| if a.is_nan() || b.is_nan() { f64::NAN } else { pick(a, b) };
    for i in 0..n {
        let start = time[i];
        let end = time.get(i + 1).copied().unwrap_or(i64::MAX);
        while steps.time.get(j).is_some_and(|t| *t < start) {
            j += 1;
        }
        let (mut o, mut h, mut l, mut c, mut v, mut b) = (f64::NAN, f64::NEG_INFINITY, f64::INFINITY, f64::NAN, 0.0, 0.0);
        let mut k = j;
        while steps.time.get(k).is_some_and(|t| *t < end) {
            let at = |f: usize| steps.cols[f][k];
            if k == j {
                o = at(0);
            }
            (h, l, c) = (of(h, at(1), f64::max), of(l, at(2), f64::min), at(3));
            v += at(4);
            b += at(5);
            k += 1;
        }
        let count = k - j;
        j = k;
        if kind.starts_with("depth") {
            // The last reading by the bar's end, whole; into a bar with none, for a bar and five minutes.
            if k > 0 && start - steps.time[k - 1] <= time[1] - time[0] + 5 * MINUTE {
                for (to, from) in out.iter_mut().zip(&steps.cols) {
                    to[i] = from[k - 1];
                }
            }
        } else if kind.starts_with("liq") {
            if count > 0 || end as f64 > steps.since {
                for to in &mut out[..5] {
                    to[i] = v;
                }
                out[5][i] = b;
            }
        } else if c.is_finite() {
            for (to, x) in out.iter_mut().zip([o, h, l, c]) {
                to[i] = x;
            }
            if averaged {
                out[4][i] = v / count as f64;
            }
            (last, last_at) = (c, start);
        } else if last.is_finite() && start - last_at <= CARRY_MS {
            for to in &mut out[..4 + usize::from(averaged)] {
                to[i] = last;
            }
        }
    }
    out
}

// ---------------------------------------------------------------- the drawing, as it is sent

/// A length in the screen's pixels to a tenth, without the tenth where it is none.
fn px(out: &mut String, v: f32, dpr: f32, space: bool) {
    let tenths = (f64::from(v) * f64::from(dpr) * 10.0).round() as i64;
    if space && tenths >= 0 {
        out.push(' ');
    }
    if tenths < 0 {
        out.push('-');
    }
    out.push_str(&(tenths.abs() / 10).to_string());
    if tenths % 10 != 0 {
        out.push('.');
        out.push_str(&(tenths.abs() % 10).to_string());
    }
}

type Point = (f32, f32);

/// Twice the area, signed: which way round the three go.
fn turn(a: Point, b: Point, c: Point) -> f32 {
    (b.0 - a.0) * (c.1 - a.1) - (b.1 - a.1) * (c.0 - a.0)
}

/// A shape's outline added to a path. Every one goes the same way round: a run
/// is filled as one path by the nonzero rule, where two that overlap going
/// opposite ways cancel out (see crates/wasm gl.rs).
fn outline(path: &mut String, points: &[Point], dpr: f32) {
    let forward = turn(points[0], points[1], points[2]) >= 0.0;
    let at = |i: usize| if forward { points[i] } else { points[points.len() - 1 - i] };
    path.push('M');
    px(path, at(0).0, dpr, false);
    px(path, at(0).1, dpr, true);
    for i in 1..points.len() {
        let ((x0, y0), (x, y)) = (at(i - 1), at(i));
        if y == y0 {
            path.push('H');
            px(path, x, dpr, false);
        } else if x == x0 {
            path.push('V');
            px(path, y, dpr, false);
        } else {
            path.push('L');
            px(path, x, dpr, false);
            px(path, y, dpr, true);
        }
    }
    path.push('Z');
}

fn hex(c: Color) -> String {
    if c.a == 255 { format!("#{:02x}{:02x}{:02x}", c.r, c.g, c.b) } else { format!("#{:02x}{:02x}{:02x}{:02x}", c.r, c.g, c.b, c.a) }
}

/// The frame as the page fills it in (web/src/community/still.ts), in the screen's pixels: `clips` the
/// rectangles drawn within, `shapes` runs of one colour as `[clip or -1, colour, path]`, and `texts` as
/// `[clip or -1, x, y, text, colour, align, baseline, size, bold, box colour or 0, soft box]`.
pub fn still(frame: &Frame) -> Value {
    let dpr = frame.dpr;
    let round = |v: f32| (f64::from(v * dpr) * 10.0).round() / 10.0;
    let mut clips: Vec<Rect> = Vec::new();
    let mut clip_of = |clip: Option<Rect>| -> i64 {
        let Some(c) = clip else { return -1 };
        clips.iter().rposition(|x| *x == c).unwrap_or_else(|| {
            clips.push(c);
            clips.len() - 1
        }) as i64
    };
    let mut shapes: Vec<(i64, [u8; 4], String)> = Vec::new();
    for b in frame.batches.iter().filter(|b| b.count > 0) {
        let clip = clip_of(b.clip);
        let point = |v: usize| (frame.positions[v * 2], frame.positions[v * 2 + 1]);
        let (mut v, end) = (b.first as usize, (b.first + b.count) as usize);
        while v + 3 <= end {
            // A triangle is one colour, its first vertex's.
            let c = frame.colors[v];
            let [p0, p1, p2] = [point(v), point(v + 1), point(v + 2)];
            // Two that share an edge and lie either side of it are one four-sided shape: a bar, or a piece of a line.
            let quad = (v + 6 <= end && frame.colors[v + 3] == c && point(v + 3) == p1 && point(v + 5) == p2).then(|| point(v + 4)).filter(|p3| turn(p0, p1, p2) * turn(p1, *p3, p2) > 0.0);
            if shapes.last().is_none_or(|(at, had, _)| *at != clip || *had != c) {
                shapes.push((clip, c, String::new()));
            }
            let path = &mut shapes.last_mut().expect("just pushed").2;
            match quad {
                Some(p3) => outline(path, &[p0, p1, p3, p2], dpr),
                None => outline(path, &[p0, p1, p2], dpr),
            }
            v += if quad.is_some() { 6 } else { 3 };
        }
    }
    let texts: Vec<Value> = frame
        .texts
        .iter()
        .map(|t| {
            let align = match t.align {
                Align::Left => "left",
                Align::Center => "center",
                Align::Right => "right",
            };
            let baseline = match t.baseline {
                Baseline::Top => "top",
                Baseline::Middle => "middle",
                Baseline::Bottom => "bottom",
            };
            json!([clip_of(t.clip), (t.x * dpr).round() as i64, (t.y * dpr).round() as i64, t.text, hex(t.color), align, baseline, round(t.size), u8::from(t.bold), t.background.map_or(json!(0), |b| json!(hex(b))), u8::from(t.soft)])
        })
        .collect();
    json!({
        "w": (frame.width * dpr).round() as i64,
        "h": (frame.height * dpr).round() as i64,
        "dpr": frame.dpr,
        "ground": hex(frame.background),
        "clips": clips.iter().map(|c| [round(c.x), round(c.y), round(c.w), round(c.h)]).collect::<Vec<_>>(),
        "shapes": shapes.iter().map(|(clip, [r, g, b, a], path)| json!([clip, hex(Color { r: *r, g: *g, b: *b, a: *a }), path])).collect::<Vec<_>>(),
        "texts": texts,
    })
}

#[derive(Deserialize)]
pub struct Asked {
    /// The card's size in the screen's pixels, and how many of them make one of the page's.
    w: u32,
    h: u32,
    dpr: f32,
    /// The reader's time zone, minutes east of UTC.
    #[serde(default)]
    tz: i32,
    /// How wide a letter of the page's font is, of its size: the scale is as wide as its prices.
    cw: f32,
    /// When the script the reader was listed last changed: an older one's drawing is not its.
    v: i64,
}

/// `GET /api/community/{id}/drawing?w=…&h=…&dpr=…&tz=…&cw=…&v=…`: the script's chart at that size, as shapes and
/// words. Not found where it is not held: the page then draws it itself.
pub async fn drawing(State(state): State<AppState>, Path(id): Path<String>, Query(p): Query<Asked>) -> ApiResult<Response> {
    if !(1.0..=4.0).contains(&p.dpr) || !(64..=MAX_SIDE).contains(&p.w) || !(64..=MAX_SIDE).contains(&p.h) || !(-14 * 60..=14 * 60).contains(&p.tz) || !(0.3..=1.0).contains(&p.cw) {
        return Err(ApiError::bad_request(format!("w and h are 64 to {MAX_SIDE} pixels, dpr 1 to 4, tz minutes east of UTC, cw 0.3 to 1")));
    }
    let held = state.showcase.get(&id).filter(|h| h.updated == p.v).ok_or_else(|| ApiError::not_found("not drawn here"))?;
    let body = aside(move || {
        let mut chart = held.chart.lock().ok()?;
        chart.set_utc_offset(p.tz);
        let letter = chart.theme().font_px * p.cw;
        chart.set_char_width(letter);
        chart.resize(p.w as f32 / p.dpr, p.h as f32 / p.dpr, p.dpr);
        // As a chart opens, whatever size it was last asked at.
        chart.reset_view();
        serde_json::to_vec(&still(chart.render(now_ms()))).ok()
    })
    .await?
    .ok_or_else(|| ApiError::not_found("not drawn here"))?;
    Ok(([(header::CACHE_CONTROL, "public, max-age=600"), (header::CONTENT_TYPE, "application/json")], body).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bars(n: usize) -> Vec<Candle> {
        (0..n)
            .map(|i| {
                let p = 100.0 + (i as f64 / 9.0).sin() * 10.0;
                Candle { open_time: i as i64 * HOUR, open: p, high: p + 2.0, low: p - 2.0, close: p + 1.0, volume: 5.0 + (i % 7) as f64, quote_volume: None, taker_buy: Some(3.0) }
            })
            .collect()
    }

    fn script(source: &str) -> Script {
        Script { id: "x".into(), source: source.into(), inputs: Vec::new(), market: MARKET.into(), timeframe: "1h".into(), updated: 1 }
    }

    fn tf() -> ChartTimeframe {
        ChartTimeframe::parse("1h").unwrap()
    }

    #[test]
    fn every_one_of_tradoors_own_is_listed_with_its_timeframe() {
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../crates/frost-script/sources");
        let mut kinds: Vec<String> = std::fs::read_dir(dir).unwrap().filter_map(|f| f.unwrap().file_name().to_str()?.strip_suffix(".frost").map(str::to_string)).collect();
        kinds.sort_unstable();
        let mut listed: Vec<&str> = OWN.iter().map(|(k, _)| *k).collect();
        listed.sort_unstable();
        assert_eq!(kinds, listed, "a source added is added to OWN");
        let shown: Shown = serde_json::from_str(OWN_SHOWN).unwrap();
        assert!(shown.skip.iter().chain(shown.timeframes.keys()).all(|k| listed.contains(&k.as_str())));
        assert!(shown.timeframes.values().all(|t| ChartTimeframe::parse(t).is_some()));
        let own = own_scripts();
        assert_eq!(own.len(), listed.len() - shown.skip.len());
        assert_eq!(own.iter().find(|s| s.id == "tradoormoon").unwrap().timeframe, "1d");
    }

    #[test]
    fn a_script_is_drawn_or_says_what_it_needs() {
        let b = bars(300);
        let now = b[299].open_time + 10;
        let Ran::Drawn(mut chart) = run(&script("plot(sma(close, 20), \"Average\")"), tf(), &b, &[], now).unwrap() else { panic!("drawn") };
        chart.resize(400.0, 225.0, 1.0);
        let with = still(chart.render(now));
        let Ran::Drawn(mut bare) = run(&script("pane own\nplot(na, \"None\")"), tf(), &b, &[], now).unwrap() else { panic!("drawn") };
        bare.resize(400.0, 225.0, 1.0);
        assert_eq!((with["w"].as_i64(), with["h"].as_i64()), (Some(400), Some(225)));
        assert!(with["shapes"].as_array().unwrap().len() > 4 && !with["texts"].as_array().unwrap().is_empty());
        assert_ne!(with["shapes"], still(bare.render(now))["shapes"]);

        let Ran::Wants(wants) = run(&script("plot(close(\"okx-spot\") / close, \"Ratio\")"), tf(), &b, &[], now).unwrap() else { panic!("asks") };
        assert_eq!(wants, ["okx-spot"]);
        let theirs = vec![("okx-spot".to_string(), std::array::from_fn(|_| vec![100.0; 300]))];
        assert!(matches!(run(&script("plot(close(\"okx-spot\") / close, \"Ratio\")"), tf(), &b, &theirs, now).unwrap(), Ran::Drawn(_)));

        assert!(run(&script("plot(close"), tf(), &b, &[], now).is_err());
        assert!(run(&script("plot(close, \"C\")"), tf(), &[], &[], now).is_err());
    }

    #[test]
    fn a_drawing_is_its_shapes_in_the_screens_pixels() {
        let red = Color { r: 255, g: 0, b: 0, a: 255 };
        let mut f = Frame::default();
        f.begin(100.0, 50.0, 2.0, Color { r: 15, g: 15, b: 15, a: 255 });
        f.rect(10.0, 5.0, 3.0, 20.0, red);
        f.rect(20.0, 5.5, 3.0, 20.0, red);
        let v = still(&f);
        assert_eq!((&v["w"], &v["h"], &v["ground"]), (&json!(200), &json!(100), &json!("#0f0f0f")));
        assert_eq!(v["shapes"], json!([[-1, "#ff0000", "M20 10H26V50H20ZM40 11H46V51H40Z"]]), "one path a colour, four corners a bar");

        // A slanted line is one shape, and one drawn the other way round is turned.
        f.begin(100.0, 50.0, 1.0, red);
        f.line(0.0, 0.0, 30.0, 40.0, 5.0, Color { a: 128, ..red });
        f.triangle((0.0, 0.0), (0.0, 10.0), (10.0, 0.0), red);
        f.clip(Some(Rect { x: 1.0, y: 2.0, w: 3.0, h: 4.0 }));
        f.triangle((0.0, 0.0), (10.0, 0.0), (0.0, 10.25), red);
        let v = still(&f);
        let paths: Vec<&str> = v["shapes"].as_array().unwrap().iter().map(|s| s[2].as_str().unwrap()).collect();
        assert_eq!(paths[0].matches('M').count(), 1);
        assert_eq!(v["shapes"][0][1], "#ff000080");
        assert_eq!(paths[1..], ["M10 0L0 10V0Z", "M0 0H10L0 10.3Z"]);
        assert_eq!((&v["clips"], &v["shapes"][2][0]), (&json!([[1.0, 2.0, 3.0, 4.0]]), &json!(0)));
    }

    #[test]
    fn two_triangles_that_lie_over_each_other_stay_two() {
        let red = Color { r: 255, g: 0, b: 0, a: 255 };
        let mut f = Frame::default();
        f.begin(50.0, 50.0, 1.0, red);
        f.triangle((0.0, 0.0), (10.0, 0.0), (0.0, 10.0), red);
        f.triangle((10.0, 0.0), (2.0, 2.0), (0.0, 10.0), red);
        assert_eq!(still(&f)["shapes"][0][2].as_str().unwrap().matches('M').count(), 2);
    }

    #[test]
    fn numbers_below_nothing_and_between_pixels_are_written_short() {
        let write = |v: f32, dpr: f32, space: bool| {
            let mut s = String::new();
            px(&mut s, v, dpr, space);
            s
        };
        assert_eq!((write(-0.5, 1.0, true), write(-12.0, 1.0, false), write(7.26, 1.0, true), write(10.4, 1.25, false)), ("-0.5".into(), "-12".into(), " 7.3".into(), "13".into()));
        assert_eq!(write(-0.01, 1.0, true), " 0");
    }

    #[test]
    fn what_the_server_records_is_named_as_scripts_name_it() {
        assert_eq!(recorded_name("oi"), Some(("oi", None)));
        assert_eq!(recorded_name("funding:ETH"), Some(("funding", Some("ETH"))));
        assert_eq!(recorded_name("depth-1-coinbase-spot+okx-spot"), Some(("depth-1-coinbase-spot+okx-spot", None)));
        assert_eq!(recorded_name("longshort-okx"), Some(("longshort-okx", None)));
        for other in ["bybit-perp", "okx-spot:ETH", "funding:eth", "funding:", "longshort-kraken", "depth-"] {
            assert_eq!(recorded_name(other), None, "{other}");
        }
        assert_eq!([step_for(MINUTE, "oi"), step_for(MINUTE, "longshort"), step_for(4 * HOUR, "oi"), step_for(7 * DAY, "oi")], [MINUTE, 5 * MINUTE, HOUR, DAY]);
    }

    #[test]
    fn recorded_steps_fold_into_bars_as_on_the_page() {
        let time = [0, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR];
        let half = HOUR / 2;
        // Funding: candles, with the bar's average; carried two hours over bars with none.
        let v = json!({ "time": [0, half, HOUR], "open": [1.0, 2.0, 4.0], "high": [3.0, 5.0, 4.0], "low": [0.5, 1.0, 4.0], "close": [2.0, 3.0, 4.0], "mean": [1.0, 2.0, 4.0] });
        let out = fold_steps("funding", &Steps::of("funding", &v), &time);
        assert_eq!([out[0][0], out[1][0], out[2][0], out[3][0], out[4][0]], [1.0, 5.0, 0.5, 3.0, 1.5]);
        assert_eq!((out[3][2], out[3][3], out[4][3]), (4.0, 4.0, 4.0));
        assert!(out[3][4].is_nan(), "five hours on it is no reading any more");
        // Liquidations: summed, none since the recording began is 0, before it unknown.
        let v = json!({ "time": [HOUR, HOUR + half], "long": [1.0, 2.0], "short": [10.0, 20.0], "since": HOUR + 1 });
        let out = fold_steps("liquidations", &Steps::of("liquidations", &v), &time);
        assert!(out[4][0].is_nan());
        assert_eq!((out[4][1], out[5][1], out[4][2], out[5][2]), (33.0, 30.0, 0.0, 0.0));
        // The long/short ratio: a missing exchange left out of the average.
        let v = json!({ "time": [0], "binance": [60.0], "bybit": [null], "okx": [40.0] });
        let out = fold_steps("longshort", &Steps::of("longshort", &v), &time);
        assert_eq!((out[3][0], out[4][0]), (1.0, 50.0));
        // Depth: the last reading, whole.
        let v = json!({ "time": [0, half], "open": [3, 4], "close": [0.1, 0.2], "volume": [10, 20], "buy": [5, 6] });
        let out = fold_steps("depth-1", &Steps::of("depth-1", &v), &time);
        assert_eq!((out[0][0], out[3][0], out[4][0], out[5][0]), (4.0, 0.2, 20.0, 6.0));
        assert_eq!(out[3][1], 0.2, "carried a bar and five minutes");
        assert!(out[3][2].is_nan());
    }
}
