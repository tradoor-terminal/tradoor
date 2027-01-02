// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

//! Watching the exchanges for alerts, so one fires with no browser open.
//!
//! The page still watches the prices it holds anyway — that is what makes an
//! alert feel instant — but a closed browser watches nothing, and the alert
//! nobody is looking at is the one worth keeping. So every market with an
//! active alert is followed here on its exchange's public trade stream, and a
//! price that meets an alert's condition takes the same two statements the
//! API's own trigger takes: the alert stops, the log gains a line. Whichever
//! side notices first wins; the other finds it already stopped and writes
//! nothing.

use tradoor_limits::Limited;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::sync::watch;
use tokio::time::{sleep, sleep_until, Instant};
use tokio_tungstenite::tungstenite::Message;
use tradoor_store::now_ms;
use tradoor_venues::{woofi, MarketRef, Venue};

use crate::alert_shape;
use crate::alerts;
use crate::catalog::Catalog;
use crate::dns::Doh;
use crate::notify::Notifier;
use crate::telegram;
use crate::trades::{self, stream_urls};

/// How often the alerts to watch are read again.
const REFRESH: Duration = Duration::from_secs(10);
const RETRY_SECS: [u64; 5] = [1, 3, 5, 10, 30];
/// Nothing at all from an exchange for this long means the socket is gone.
const SILENCE: Duration = Duration::from_secs(90);
/// Answering but carrying no trade for this long means the address is a dead
/// end — one of Binance's two took our subscription and then sent nothing — so
/// the next one is tried. A market that truly is this quiet loses only a
/// reconnection by it.
const NO_TRADES: Duration = Duration::from_secs(150);
/// Bybit closes a socket that says nothing for 20 seconds.
const PING: Duration = Duration::from_secs(15);
/// Markets followed on one exchange. Past this the page is on its own: a server
/// holding thousands of alerts should not open a subscription for each.
const MAX_SYMBOLS: usize = 200;
/// A trade older than this is an exchange's look back on subscribing, not the
/// price now: Gate's perpetuals open with the last hundred seconds or so, and a
/// level met and left in that time has not been met.
const STALE_MS: i64 = 15_000;
/// How often WOOFi's latest trades are asked for, and how many.
const POLL: Duration = Duration::from_secs(3);
const POLL_PAGE: usize = 100;

/// An alert as the watcher needs it: who it belongs to, and when it fires.
#[derive(Clone, Debug, PartialEq)]
pub struct Watched {
    pub id: i64,
    pub owner: String,
    pub market: String,
    pub venue: Venue,
    pub symbol: String,
    pub condition: String,
    pub price: f64,
    /// On a drawing: a band's upper edge, and a slanted one's line (`alert_shape`).
    pub price2: Option<f64>,
    pub line: Option<Vec<f64>>,
    /// Fires every time, armed again once the price has gone back from the level.
    pub repeat: bool,
    pub armed: bool,
}

impl Watched {
    fn edges(&self, at: i64) -> (f64, f64) {
        alert_shape::edges(self.price, self.price2, self.line.as_deref(), at)
    }

    /// Whether the move between two trades, each a price and its time, meets it. A slanted line has moved between
    /// them too: the price before is held against it where it was then.
    fn met(&self, before: Option<(f64, i64)>, (price, now): (f64, i64)) -> bool {
        let (low, high) = self.edges(now);
        let prev = before.map(|(p, then)| if self.line.is_some() { p - self.edges(then).0 + low } else { p });
        fires(&self.condition, (low, high), prev, price)
    }
}

/// How far back from its level, as a share of it, the price must go before an
/// alert firing every time is armed again: a price wavering on the level does
/// not fire it over and over.
pub const REARM: f64 = 0.002;

/// Whether `cur` has gone far enough back from a level, or a band's edges, to
/// arm an alert of `condition` again: below it for one that fires going up,
/// above for one going down, either side for a cross or for coming in, and well
/// in for going out. The page follows the same rule.
pub fn rearms(condition: &str, (low, high): (f64, f64), cur: f64) -> bool {
    let band = low.abs() * REARM;
    match condition {
        "greater" | "crossing_up" => cur <= high - band,
        "less" | "crossing_down" => cur >= low + band,
        "crossing" => (cur - low).abs() >= band,
        "entering" | "inside" => cur <= low - band || cur >= high + band,
        // A thin band has no such middle: a quarter of its height is enough.
        "exiting" | "outside" => {
            let band = band.min((high - low) / 4.0);
            cur >= low + band && cur <= high - band
        }
        _ => false,
    }
}

/// Whether a move from `prev` to `cur` meets `condition` at a level, or a band's
/// edges: the rule the page follows. A cross needs a price on each
/// side, so the first price only arms it; reaching the level exactly counts.
/// A band jumped over whole was come into and left.
pub fn fires(condition: &str, (level, high): (f64, f64), prev: Option<f64>, cur: f64) -> bool {
    match condition {
        "greater" => cur > high,
        "less" => cur < level,
        "inside" => cur >= level && cur <= high,
        "outside" => cur < level || cur > high,
        "entering" => prev.is_some_and(|p| (p < level && cur >= level) || (p > high && cur <= high)),
        "exiting" => prev.is_some_and(|p| (p <= high && cur > high) || (p >= level && cur < level)),
        "crossing_up" => prev.is_some_and(|p| p < level) && cur >= level,
        "crossing_down" => prev.is_some_and(|p| p > level) && cur <= level,
        "crossing" => prev.is_some_and(|p| (p < level && cur >= level) || (p > level && cur <= level)),
        _ => false,
    }
}

/// Whether a trade's time, 0 if the frame's is not read, puts it in the past.
fn stale(at: i64, now: i64) -> bool {
    at > 0 && now - at > STALE_MS
}

/// The venues whose trades this server follows, and so the ones whose alerts
/// fire with no browser open: every one with a trade stream, which leaves out
/// only the indices, which nothing trades.
fn venues() -> impl Iterator<Item = Venue> {
    Venue::ALL.into_iter().filter(|v| !stream_urls(*v).is_empty())
}

/// Follow every market with an active alert, for as long as the server runs.
/// An exchange no alert names opens no socket: its task only waits.
pub fn start(pool: deadpool_postgres::Pool, doh: Arc<Doh>, catalog: Arc<Catalog>, notify: Option<Arc<Notifier>>) {
    let (tx, rx) = watch::channel(Arc::new(Vec::<Watched>::new()));
    tokio::spawn(refresh(pool.clone(), tx));
    for venue in venues() {
        tokio::spawn(follow(venue, pool.clone(), doh.clone(), catalog.clone(), notify.clone(), rx.clone()));
    }
    tracing::info!(venues = ?venues().map(Venue::id).collect::<Vec<_>>(), "watching alerts");
}

/// The active alerts, read again every few seconds: one added on a phone is
/// watched here within that, without the page telling the server anything.
async fn refresh(pool: deadpool_postgres::Pool, tx: watch::Sender<Arc<Vec<Watched>>>) {
    loop {
        match read(&pool).await {
            Ok(list) => {
                tx.send_if_modified(|current| {
                    let same = current.as_slice() == list.as_slice();
                    if !same {
                        *current = Arc::new(list);
                    }
                    !same
                });
            }
            Err(e) => tracing::warn!(error = %e, "reading alerts to watch"),
        }
        if tx.is_closed() {
            return;
        }
        sleep(REFRESH).await;
    }
}

async fn read(pool: &deadpool_postgres::Pool) -> anyhow::Result<Vec<Watched>> {
    let client = pool.get().await?;
    // Followed here only for a reader who is someone: signed in, or with a
    // Telegram chat or Discord account linked, each a real account elsewhere.
    // A browser id made by a script, with no one to tell, fires in its page.
    let rows = client
        .query(
            "SELECT a.id, a.owner, a.market, a.condition, a.price, a.repeat, a.armed, a.price2, a.line FROM alert a
             WHERE a.active AND a.condition NOT IN ('rule', 'script')
               AND (EXISTS (SELECT 1 FROM account c WHERE c.owner = a.owner)
                    OR EXISTS (SELECT 1 FROM telegram_chat t WHERE t.owner = a.owner)
                    OR EXISTS (SELECT 1 FROM discord_user d WHERE d.owner = a.owner))
             ORDER BY a.id",
            &[],
        )
        .await?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            let market: String = r.get(2);
            let m = MarketRef::parse(&market)?;
            (!stream_urls(m.venue).is_empty()).then_some(())?;
            Some(Watched { id: r.get(0), owner: r.get(1), market, venue: m.venue, symbol: m.symbol, condition: r.get(3), price: r.get(4), repeat: r.get(5), armed: r.get(6), price2: r.get(7), line: r.get(8) })
        })
        .collect())
}

/// The symbols one venue is asked for, in a settled order so an unchanged set
/// never looks like a change.
fn symbols_of(venue: Venue, alerts: &[Watched]) -> Vec<String> {
    let mut symbols: Vec<String> = alerts.iter().filter(|a| a.venue == venue).map(|a| a.symbol.clone()).collect();
    symbols.sort_unstable();
    symbols.dedup();
    symbols.truncate(MAX_SYMBOLS.min(trades::most_symbols(venue)));
    symbols
}

/// Keeps one exchange connected while any alert names it.
async fn follow(venue: Venue, pool: deadpool_postgres::Pool, doh: Arc<Doh>, catalog: Arc<Catalog>, notify: Option<Arc<Notifier>>, mut alerts: watch::Receiver<Arc<Vec<Watched>>>) {
    let urls = stream_urls(venue);
    if urls.is_empty() {
        return;
    }
    let http = reqwest::Client::builder().dns_resolver(doh.resolver()).timeout(Duration::from_secs(20)).build().unwrap_or_default();
    let (mut attempt, mut at) = (0, 0);
    loop {
        let url = urls[at % urls.len()];
        let symbols = symbols_of(venue, &alerts.borrow_and_update().clone());
        if symbols.is_empty() {
            // Nothing to watch here: wait until an alert names this exchange.
            if alerts.changed().await.is_err() {
                return;
            }
            continue;
        }
        let ended = if venue == Venue::WoofiPerp {
            poll_session(venue, &symbols, &pool, &http, &catalog, notify.as_ref(), &mut alerts).await
        } else {
            session(venue, url, &symbols, &pool, &doh, &catalog, notify.as_ref(), &mut alerts).await
        };
        match ended {
            Ok(()) => attempt = 0,
            Err(e) => {
                tracing::warn!(venue = venue.id(), url, error = %e, "alert stream lost");
                sleep(Duration::from_secs(RETRY_SECS[attempt.min(RETRY_SECS.len() - 1)])).await;
                (attempt, at) = (attempt + 1, at + 1);
            }
        }
    }
}

/// One connection, until the exchange ends it or the markets to watch change.
async fn session(
    venue: Venue,
    url: &str,
    symbols: &[String],
    pool: &deadpool_postgres::Pool,
    doh: &Doh,
    catalog: &Catalog,
    notify: Option<&Arc<Notifier>>,
    alerts: &mut watch::Receiver<Arc<Vec<Watched>>>,
) -> anyhow::Result<()> {
    // OKX and Hyperliquid answer in their own names, so ask in them and keep
    // the way back: a trade has to land on the market the alert names.
    let native = if trades::renames(venue) { catalog.native_names(venue, symbols).await } else { HashMap::new() };
    let ours: HashMap<String, String> = native.iter().map(|(ours, theirs)| (theirs.clone(), ours.clone())).collect();
    let asked: Vec<String> = symbols.iter().map(|s| native.get(s).cloned().unwrap_or_else(|| s.clone())).collect();

    let connect = doh.connect_ws(url);
    let mut ws = tokio::time::timeout(Duration::from_secs(15), connect).await.map_err(|_| anyhow::anyhow!("connecting timed out"))??;
    for frame in trades::subscribe(venue, &asked) {
        ws.send(Message::text(frame)).await?;
    }
    tracing::info!(venue = venue.id(), markets = symbols.len(), "watching alert prices");

    let (mut heard, mut traded) = (Instant::now(), Instant::now());
    let mut ping = tokio::time::interval(PING);
    ping.reset();
    // Each market's alerts under the exchange's own name for it, so a trade
    // costs one lookup, and a trade on a market whose alerts have all gone is
    // passed over without a look at any.
    let mut markets = Markets::of(venue, &ours, &alerts.borrow_and_update());
    // Alerts already fired here, so a level that stays met is reported once.
    let mut fired: HashSet<i64> = HashSet::new();
    let mut channels = trades::Channels::default();
    loop {
        tokio::select! {
            frame = ws.next() => {
                let Some(frame) = frame else { return Ok(()) };
                heard = Instant::now();
                let text = match frame? {
                    Message::Text(text) => text.to_string(),
                    Message::Binary(bytes) if trades::gzipped(venue) => match tradoor_codec::partition::gunzip(&bytes) {
                        Ok(raw) => String::from_utf8_lossy(&raw).into_owned(),
                        Err(_) => continue,
                    },
                    Message::Close(_) => return Ok(()),
                    _ => continue,
                };
                if let Some(answer) = trades::reply(venue, &text) {
                    ws.send(Message::text(answer)).await?;
                }
                let text = channels.named(venue, text);
                let now = now_ms();
                for (theirs, price, _, _, at) in trades::timed_prints(venue, &text) {
                    traded = Instant::now();
                    if stale(at, now) {
                        continue;
                    }
                    if let Some(market) = markets.get_mut(theirs.as_str()) {
                        traded_at(market, &mut fired, pool, notify, price).await;
                    }
                }
            }
            changed = alerts.changed() => {
                changed?;
                if !alerts_changed(venue, symbols, &ours, alerts, &mut markets, &mut fired) {
                    return Ok(());
                }
            }
            _ = ping.tick() => {
                if let Some(frame) = trades::ping(venue) {
                    ws.send(Message::text(frame)).await?;
                }
            }
            () = sleep_until(heard + SILENCE) => anyhow::bail!("nothing heard for {} seconds", SILENCE.as_secs()),
            () = sleep_until(traded + NO_TRADES) => anyhow::bail!("no trade in {} seconds", NO_TRADES.as_secs()),
        }
    }
}

/// One trade's price on a market with alerts: arms again what has gone back,
/// fires what it reaches.
async fn traded_at(market: &mut Market, fired: &mut HashSet<i64>, pool: &deadpool_postgres::Pool, notify: Option<&Arc<Notifier>>, price: f64) {
    let now = now_ms();
    let before = market.last.replace((price, now));
    let prev = before.map(|(p, _)| p);
    // An alert firing every time that fired is armed again once the price has gone back.
    if market.alerts.iter().any(|a| a.repeat && !a.armed) {
        let back: Vec<i64> = market
            .alerts
            .iter_mut()
            .filter(|a| a.repeat && !a.armed && rearms(&a.condition, a.edges(now), price))
            .map(|a| {
                a.armed = true;
                a.id
            })
            .collect();
        for id in back {
            if let Err(e) = rearm(pool, id).await {
                tracing::warn!(alert = id, error = %e, "arming an alert again");
            }
        }
    }
    // Between the nearest levels nothing can fire: most trades end here. Only a slanted line moves by itself.
    let may = market.may_fire(prev, price);
    if !may && !market.slanted {
        return;
    }
    market.fresh = false;
    let due: Vec<Watched> = market.alerts.iter().filter(|a| (may || a.line.is_some()) && a.armed && (a.repeat || !fired.contains(&a.id)) && a.met(before, (price, now))).cloned().collect();
    for alert in due {
        // Once: done for this session. Every time: unarmed until the price goes back.
        if alert.repeat {
            if let Some(a) = market.alerts.iter_mut().find(|a| a.id == alert.id) {
                a.armed = false;
            }
        } else {
            fired.insert(alert.id);
        }
        if let Err(e) = trigger(pool, notify, &alert, price, prev).await {
            tracing::warn!(alert = alert.id, error = %e, "recording an alert trigger");
        }
    }
}

/// The alerts changed. False when the session has to start over: a market
/// newly wanted needs asking for; one no longer wanted only goes quiet here,
/// until they are more than the markets still wanted.
fn alerts_changed(venue: Venue, symbols: &[String], ours: &HashMap<String, String>, alerts: &mut watch::Receiver<Arc<Vec<Watched>>>, markets: &mut Markets, fired: &mut HashSet<i64>) -> bool {
    let list = alerts.borrow_and_update().clone();
    let now_wanted = symbols_of(venue, &list);
    let added = now_wanted.iter().any(|s| !symbols.contains(s));
    let unused = symbols.iter().filter(|s| !now_wanted.contains(s)).count();
    if added || unused > now_wanted.len() {
        return false;
    }
    markets.refill(venue, ours, &list);
    // An alert that is gone from the list has stopped: forget it, so the same
    // id made active again is watched afresh.
    fired.retain(|id| list.iter().any(|a| a.id == *id));
    true
}

/// WOOFi's alerts, from its latest trades asked for every few seconds:
/// Orderly's socket turns away whoever has no account there. A trade is
/// looked at once; the first answer only sets where that starts.
async fn poll_session(
    venue: Venue,
    symbols: &[String],
    pool: &deadpool_postgres::Pool,
    http: &reqwest::Client,
    catalog: &Catalog,
    notify: Option<&Arc<Notifier>>,
    alerts: &mut watch::Receiver<Arc<Vec<Watched>>>,
) -> anyhow::Result<()> {
    let native = catalog.native_names(venue, symbols).await;
    let ours: HashMap<String, String> = native.iter().map(|(ours, theirs)| (theirs.clone(), ours.clone())).collect();
    let asked: Vec<String> = symbols.iter().map(|s| native.get(s).cloned().unwrap_or_else(|| s.clone())).collect();
    tracing::info!(venue = venue.id(), markets = symbols.len(), "watching alert prices from recent trades");
    let mut markets = Markets::of(venue, &ours, &alerts.borrow_and_update());
    let mut fired: HashSet<i64> = HashSet::new();
    let mut seen: HashMap<String, HashSet<(i64, u64, u64, bool)>> = HashMap::new();
    let mut every = tokio::time::interval(POLL);
    loop {
        tokio::select! {
            _ = every.tick() => {
                for theirs in &asked {
                    let body = http.get(woofi::recent_trades_url(theirs, POLL_PAGE)).send_limited().await?.error_for_status()?.text().await?;
                    let rows = woofi::parse_recent_trades(&body)?;
                    let key = |t: &woofi::RecentTrade| (t.at, t.price.to_bits(), t.qty.to_bits(), t.buy);
                    let now = now_ms();
                    if let (Some(before), Some(market)) = (seen.get(theirs), markets.get_mut(theirs)) {
                        // Oldest first, as a socket would have sent them.
                        for t in rows.iter().rev().filter(|t| !before.contains(&key(t)) && !stale(t.at, now)) {
                            traded_at(market, &mut fired, pool, notify, t.price).await;
                        }
                    }
                    seen.insert(theirs.clone(), rows.iter().map(key).collect());
                }
            }
            changed = alerts.changed() => {
                changed?;
                if !alerts_changed(venue, symbols, &ours, alerts, &mut markets, &mut fired) {
                    return Ok(());
                }
            }
        }
    }
}

/// One market's alerts on a socket, and the price before the last.
struct Market {
    alerts: Vec<Watched>,
    /// Their levels and the edges of their bands, lowest first; a slanted line has none that stays.
    levels: Vec<f64>,
    slanted: bool,
    /// The last price and when.
    last: Option<(f64, i64)>,
    /// Alerts came or changed since the last trade: the next one looks at all.
    fresh: bool,
}

impl Market {
    /// Whether a move from `prev` to `price` can meet any condition here. A
    /// level is met only where the move reaches it: a cross needs it between
    /// the two, and Greater or Less, met before, has fired before. So a move
    /// that touches no level is passed over, and that is nearly every trade.
    fn may_fire(&self, prev: Option<f64>, price: f64) -> bool {
        let Some(prev) = prev else { return true };
        if self.fresh {
            return true;
        }
        let (lo, hi) = if prev <= price { (prev, price) } else { (price, prev) };
        let first = self.levels.partition_point(|l| *l < lo);
        self.levels.get(first).is_some_and(|l| *l <= hi)
    }
}

/// A socket's markets, by the exchange's name for each.
struct Markets(HashMap<String, Market>);

impl Markets {
    fn of(venue: Venue, ours: &HashMap<String, String>, list: &[Watched]) -> Self {
        let mut m = Markets(HashMap::new());
        m.refill(venue, ours, list);
        m
    }

    /// The alerts again, each under its market, keeping the prices heard.
    fn refill(&mut self, venue: Venue, ours: &HashMap<String, String>, list: &[Watched]) {
        let theirs: HashMap<&str, &str> = ours.iter().map(|(t, o)| (o.as_str(), t.as_str())).collect();
        for market in self.0.values_mut() {
            market.alerts.clear();
        }
        for a in list.iter().filter(|a| a.venue == venue) {
            let name = theirs.get(a.symbol.as_str()).copied().unwrap_or(a.symbol.as_str());
            self.0.entry(name.to_string()).or_insert_with(|| Market { alerts: Vec::new(), levels: Vec::new(), slanted: false, last: None, fresh: true }).alerts.push(a.clone());
        }
        self.0.retain(|_, m| !m.alerts.is_empty());
        for market in self.0.values_mut() {
            market.levels = market.alerts.iter().filter(|a| a.line.is_none()).flat_map(|a| [Some(a.price), a.price2]).flatten().collect();
            market.slanted = market.alerts.iter().any(|a| a.line.is_some());
            market.levels.sort_unstable_by(f64::total_cmp);
            market.fresh = true;
        }
    }

    fn get_mut(&mut self, theirs: &str) -> Option<&mut Market> {
        self.0.get_mut(theirs)
    }
}

async fn rearm(pool: &deadpool_postgres::Pool, id: i64) -> anyhow::Result<()> {
    pool.get().await?.execute("UPDATE alert SET armed = TRUE WHERE id = $1 AND active AND repeat AND NOT armed", &[&id]).await?;
    Ok(())
}

async fn trigger(pool: &deadpool_postgres::Pool, notify: Option<&Arc<Notifier>>, alert: &Watched, value: f64, approach: Option<f64>) -> anyhow::Result<()> {
    let client = pool.get().await?;
    let now = now_ms();
    let Some((fired, _)) = alerts::record_trigger(&client, &alert.owner, alert.id, value, now, approach).await? else { return Ok(()) };
    tracing::info!(alert = alert.id, market = %alert.market, condition = %alert.condition, level = alert.price, value, "alert fired");
    telegram::notify_fired(notify, &alert.owner, &fired, &fired.get::<_, String>(1), value, now, approach, None).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_alert_firing_every_time_is_armed_again_once_the_price_has_gone_back() {
        // 0.2% of 50 000 is 100.
        assert!(!rearms("crossing_up", (50_000.0, 50_000.0), 49_950.0) && rearms("crossing_up", (50_000.0, 50_000.0), 49_900.0), "below, by the band");
        assert!(!rearms("greater", (50_000.0, 50_000.0), 50_500.0), "still above: not again");
        assert!(rearms("crossing_down", (50_000.0, 50_000.0), 50_100.0) && !rearms("less", (50_000.0, 50_000.0), 49_000.0));
        assert!(rearms("crossing", (50_000.0, 50_000.0), 49_900.0) && rearms("crossing", (50_000.0, 50_000.0), 50_100.0) && !rearms("crossing", (50_000.0, 50_000.0), 50_040.0));
    }

    #[test]
    fn a_level_fires_the_way_the_page_fires_it() {
        assert!(fires("greater", (100.0, 100.0), None, 101.0) && !fires("greater", (100.0, 100.0), None, 100.0));
        assert!(fires("less", (100.0, 100.0), Some(101.0), 99.0) && !fires("less", (100.0, 100.0), None, 100.0));
        assert!(!fires("crossing_up", (100.0, 100.0), None, 101.0), "the first price only arms a cross");
        assert!(fires("crossing_up", (100.0, 100.0), Some(99.0), 100.0), "reaching the level counts");
        assert!(!fires("crossing_up", (100.0, 100.0), Some(101.0), 102.0));
        assert!(fires("crossing_down", (100.0, 100.0), Some(101.0), 100.0) && !fires("crossing_down", (100.0, 100.0), Some(99.0), 98.0));
        assert!(fires("crossing", (100.0, 100.0), Some(99.0), 101.0) && fires("crossing", (100.0, 100.0), Some(101.0), 99.0));
        assert!(!fires("crossing", (100.0, 100.0), Some(101.0), 102.0) && !fires("nonsense", (100.0, 100.0), Some(1.0), 200.0));
    }

    #[test]
    fn a_band_is_come_into_and_left_from_either_side() {
        let band = (100.0, 110.0);
        let f = |c: &str, prev: f64, cur: f64| fires(c, band, Some(prev), cur);
        assert!(f("entering", 99.0, 100.0) && f("entering", 111.0, 110.0), "its edge is in it");
        assert!(!f("entering", 101.0, 105.0) && !f("entering", 99.0, 99.5) && !fires("entering", band, None, 105.0), "in already, or never yet seen out");
        assert!(f("exiting", 105.0, 110.5) && f("exiting", 100.0, 99.9) && !f("exiting", 105.0, 110.0) && !f("exiting", 99.0, 98.0));
        assert!(f("entering", 99.0, 111.0) && f("exiting", 111.0, 99.0), "jumped over whole: in and out");
        assert!(fires("inside", band, None, 105.0) && !fires("inside", band, None, 99.0));
        assert!(fires("outside", band, None, 99.0) && fires("outside", band, None, 111.0) && !fires("outside", band, None, 100.0));
        assert!(!f("greater", 105.0, 109.0) && f("greater", 105.0, 111.0) && !f("less", 105.0, 101.0) && f("less", 105.0, 99.0), "over it all, under it all");
        assert!(!rearms("entering", band, 99.9) && rearms("entering", band, 99.8) && !rearms("entering", band, 105.0));
        assert!(rearms("exiting", band, 105.0) && !rearms("exiting", band, 109.9) && !rearms("exiting", band, 120.0));
        assert!(rearms("exiting", (100.0, 100.1), 100.05), "a band thinner than the way back still has a middle");
    }

    #[test]
    fn a_slanted_line_is_met_where_it_is_by_then() {
        let mut a = watched(1, Venue::BinancePerp, "BTCUSDT", "crossing_down", 120.0);
        a.line = Some(vec![1000.0, 100.0, 2000.0, 120.0, 0.0]);
        assert!(!a.met(Some((111.0, 1500)), (111.0, 1540)), "the line is at 110.8 by then");
        assert!(a.met(Some((111.0, 1500)), (111.0, 1560)), "and has passed a price that stood still by then");
        assert!(a.met(Some((145.0, 3000)), (139.0, 3000)), "past its end it goes on, at 140");
        a.price2 = Some(130.0);
        a.condition = "entering".into();
        assert!(a.met(Some((151.0, 3000)), (149.0, 3000)) && !a.met(Some((149.0, 3000)), (145.0, 3000)), "a channel is its width all along");
        let mut markets = Markets::of(Venue::BinancePerp, &HashMap::new(), &[a]);
        let m = markets.get_mut("BTCUSDT").expect("the market");
        assert_eq!((m.levels.len(), m.slanted), (0, true), "looked at on every trade");
    }

    /// Needs a Postgres at DATABASE_URL with the schema applied; run with
    /// `cargo test -p tradoor-server -- --ignored`.
    #[tokio::test]
    #[ignore = "needs a Postgres at DATABASE_URL"]
    async fn an_alert_fires_once_however_many_watchers_report_it() {
        let url = std::env::var("DATABASE_URL").expect("DATABASE_URL");
        let pool = deadpool_postgres::Config { url: Some(url), ..Default::default() }.create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls).unwrap();
        const OWNER: &str = "zz-test-watcher";
        let client = pool.get().await.unwrap();
        client.execute("DELETE FROM alert_log WHERE owner = $1", &[&OWNER]).await.unwrap();
        client.execute("DELETE FROM alert WHERE owner = $1", &[&OWNER]).await.unwrap();

        let now = now_ms();
        let id: i64 = client
            .query_one("INSERT INTO alert (owner, market, condition, price, created_at) VALUES ($1, 'binance-perp:BTCUSDT', 'greater', 100, $2) RETURNING id", &[&OWNER, &now])
            .await
            .unwrap()
            .get(0);

        let first = alerts::record_trigger(&client, OWNER, id, 101.0, now, Some(99.0)).await.unwrap();
        assert!(first.is_some(), "the price met the level");
        let again = alerts::record_trigger(&client, OWNER, id, 102.0, now + 1, None).await.unwrap();
        assert!(again.is_none(), "the page reporting the same cross writes nothing");

        let row = client.query_one("SELECT active, trigger_price FROM alert WHERE id = $1", &[&id]).await.unwrap();
        assert_eq!((row.get::<_, bool>(0), row.get::<_, f64>(1)), (false, 101.0));
        let log = client.query_one("SELECT count(*), min(start_price) FROM alert_log WHERE owner = $1", &[&OWNER]).await.unwrap();
        assert_eq!(log.get::<_, i64>(0), 1, "one line, from the watcher that got there first");
        assert_eq!(log.get::<_, Option<f64>>(1), Some(99.0), "the price it came from, for an alert that kept none");

        client.execute("DELETE FROM alert_log WHERE owner = $1", &[&OWNER]).await.unwrap();
        client.execute("DELETE FROM alert WHERE owner = $1", &[&OWNER]).await.unwrap();
    }

    fn watched(id: i64, venue: Venue, symbol: &str, condition: &str, price: f64) -> Watched {
        Watched { id, owner: "o".into(), market: format!("{}:{symbol}", venue.id()), venue, symbol: symbol.into(), condition: condition.into(), price, price2: None, line: None, repeat: false, armed: true }
    }

    #[test]
    fn every_traded_venue_is_watched_bingx_and_blofin_too() {
        let all: Vec<Venue> = venues().collect();
        assert!(all.contains(&Venue::BingxPerp) && all.contains(&Venue::BingxSpot) && all.contains(&Venue::BlofinPerp));
        assert!(!all.contains(&Venue::Index), "nothing trades on an index");
    }

    #[test]
    fn a_trade_looks_at_its_markets_alerts_only_when_it_reaches_a_level() {
        let ours: HashMap<String, String> = [("BTC-USDT".to_string(), "BTCUSDT".to_string())].into();
        let list = [watched(1, Venue::BlofinPerp, "BTCUSDT", "crossing_up", 100.0), watched(2, Venue::BlofinPerp, "BTCUSDT", "less", 90.0), watched(3, Venue::BingxPerp, "BTCUSDT", "greater", 1.0)];
        let mut markets = Markets::of(Venue::BlofinPerp, &ours, &list);
        assert!(markets.get_mut("BTCUSDT").is_none(), "kept under BloFin's own name");
        let m = markets.get_mut("BTC-USDT").expect("the market");
        assert_eq!((m.alerts.len(), m.levels.as_slice()), (2, &[90.0, 100.0][..]), "another exchange's alert is not here");
        assert!(m.may_fire(None, 95.0), "a first price is looked at");
        assert!(m.may_fire(Some(95.0), 96.0), "fresh alerts are looked at once");
        m.fresh = false;
        assert!(!m.may_fire(Some(95.0), 96.0), "between the levels nothing can fire");
        assert!(m.may_fire(Some(99.0), 101.0) && m.may_fire(Some(91.0), 89.0) && m.may_fire(Some(99.0), 100.0), "reaching or passing a level is looked at");
        assert!(!m.may_fire(Some(101.0), 150.0), "above every level, moving away");
        markets.refill(Venue::BlofinPerp, &ours, &list[..1]);
        assert_eq!(markets.get_mut("BTC-USDT").map(|m| (m.levels.clone(), m.fresh)), Some((vec![100.0], true)));
        markets.refill(Venue::BlofinPerp, &ours, &[]);
        assert!(markets.get_mut("BTC-USDT").is_none(), "a market whose alerts are gone is dropped");
    }

    #[test]
    fn a_venue_is_asked_for_each_of_its_markets_once() {
        let alert = |id: i64, venue: Venue, symbol: &str| Watched {
            id,
            owner: "o".into(),
            market: format!("{}:{symbol}", venue.id()),
            venue,
            symbol: symbol.into(),
            condition: "crossing".into(),
            price: 1.0,
            price2: None,
            line: None,
            repeat: false,
            armed: true,
        };
        let list = [alert(1, Venue::BinancePerp, "BTCUSDT"), alert(2, Venue::BybitPerp, "SOLUSDT"), alert(3, Venue::BinancePerp, "BTCUSDT"), alert(4, Venue::BinancePerp, "ETHUSDT")];
        assert_eq!(symbols_of(Venue::BinancePerp, &list), ["BTCUSDT", "ETHUSDT"]);
        assert_eq!(symbols_of(Venue::BybitPerp, &list), ["SOLUSDT"]);
        assert!(symbols_of(Venue::BybitSpot, &list).is_empty());
    }
}
