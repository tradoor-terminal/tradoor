//! One exchange on one network: its markets, the best prices and marks, the
//! books a DOM draws, and what is followed for whom. Every account on it
//! shares these.

use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};

use tradoor_core::sort::insertion_sort_by;

use crate::account::Account;
use crate::figures::print;
use crate::json::{Json, Row};
use crate::kinds::{is_spot, rows, Candle, Market, Name};
use crate::map::{Map, Set};
use crate::price::Best;
use crate::run::{Act, Reply, Run, Soon};

/// What of an exchange is its own, however many accounts there are: how its markets and prices are read.
pub trait Exchange {
    /// `bybit`, and as it is written: `Bybit`.
    fn id(&self) -> &'static str;
    fn name(&self) -> &'static str;
    /// The public feeds, the perpetuals' first.
    fn feeds(&self) -> usize;
    /// The perpetuals, priced in USDT and in USDC; and the spot markets.
    fn perps<'a>(&'a self, hub: &'a Hub) -> Soon<'a, Result<Vec<Market>, String>>;
    fn spots<'a>(&'a self, hub: &'a Hub) -> Soon<'a, Result<Vec<Market>, String>>;
    /// The topics that give a market's prices, each with its feed; with `ladder`, its book too.
    fn topics(&self, m: &Market, ladder: bool) -> Vec<(usize, String)>;
    /// A feed's message.
    fn heard(&self, hub: &Hub, feed: usize, m: &Json);
    /// A feed is gone, with the prices it gave.
    fn gone(&self, hub: &Hub, feed: usize) {
        hub.forget(feed > 0);
    }
    fn best<'a>(&'a self, hub: &'a Hub, m: Rc<Market>) -> Soon<'a, Result<Best, String>>;
    fn candles<'a>(&'a self, hub: &'a Hub, m: Rc<Market>, tf: String, count: usize) -> Soon<'a, Result<Vec<Candle>, String>>;
    /// Why it refused an account's login on a line, by its number for it or its words.
    fn login_refusal(&self, code: f64, said: &str) -> String;
    /// Its own side of a new account.
    fn desk(&self) -> Box<dyn crate::account::Desk>;
    /// Its markets as its own listing has them, for the tests.
    #[cfg(feature = "checks")]
    fn listing(&self, text: &str, spot: bool) -> Vec<Market>;
}

/// A side of a book, the best price first.
type Side = Vec<(f64, f64)>;

#[derive(Default)]
struct Ladder {
    bids: Side,
    asks: Side,
    /// It is told to the page soon.
    said: bool,
}

/// What is known of the exchange's markets.
#[derive(Default)]
pub struct Markets {
    pub by_coin: Map<Rc<Market>>,
    pub by_symbol: Map<Rc<Market>>,
    /// The spot markets, by symbol: on some exchanges the perpetuals' share their names.
    pub spot_by_symbol: Map<Rc<Market>>,
    pub books: Map<Best>,
    /// Each perpetual's mark price: what a position's PnL is worked out at.
    pub marks: Map<f64>,
    followed: Set,
    ladders: Set,
    sides: Map<Ladder>,
}

impl Markets {
    pub fn best(&self, coin: &str) -> Option<Best> {
        self.books.get(coin).copied()
    }

    /// The mark, or the middle of the book where there is none.
    pub fn price(&self, coin: &str) -> f64 {
        match self.marks.get(coin) {
            Some(&m) if m > 0.0 => m,
            _ => crate::price::mid_of(self.best(coin)),
        }
    }

    pub fn symbol(&self, symbol: &str, spot: bool) -> Option<&Rc<Market>> {
        if spot { &self.spot_by_symbol } else { &self.by_symbol }.get(symbol)
    }
}

/// The panels' coins and the algos', followed as one.
#[derive(Default)]
struct Follows {
    /// The panels' coins and the tickets', and those with a DOM.
    coins: Vec<Name>,
    ladders: Vec<Name>,
    /// Each algo's own.
    wanted: Map<Vec<Name>>,
}

/// Whether the clock could be read again.
#[derive(Clone, PartialEq)]
pub enum Afresh {
    Read,
    Not(String),
    /// Being read just now.
    Unknown,
}

pub struct Hub {
    me: Weak<Hub>,
    pub run: Run,
    pub own: Box<dyn Exchange>,
    pub network: String,
    pub markets: RefCell<Markets>,
    pub(crate) accounts: RefCell<Map<Rc<Account>>>,
    follows: RefCell<Follows>,
    afresh: RefCell<(f64, Afresh)>,
    books_said: Cell<bool>,
    closed: Cell<bool>,
}

const AFRESH_MS: f64 = 10_000.0;
const SPOT_AGAIN_MS: f64 = 30_000.0;
const BOOKS_MS: f64 = 80.0;
const DEPTH_MS: f64 = 100.0;
/// The levels a DOM is given, a side.
const DEEP: usize = 30;

impl Hub {
    pub fn new(run: Run, own: Box<dyn Exchange>, network: String) -> Rc<Hub> {
        Rc::new_cyclic(|me| Hub {
            me: me.clone(),
            run,
            own,
            network,
            markets: RefCell::default(),
            accounts: RefCell::default(),
            follows: RefCell::default(),
            afresh: RefCell::new((f64::NEG_INFINITY, Afresh::Unknown)),
            books_said: Cell::new(false),
            closed: Cell::new(false),
        })
    }

    pub fn name(&self) -> &'static str {
        self.own.name()
    }

    /// `{t, venue, network}`: what the page is told of the exchange begins so.
    fn of(&self, t: &str) -> Row {
        Row::default().text("t", t).text("venue", self.own.id()).text("network", &self.network)
    }

    pub fn say(&self, row: Row) {
        self.run.act(Act::Say(row.end()));
    }

    /// The perpetuals read, and the spot markets after them, which nothing waits for. The refusal, or none.
    pub async fn start(self: &Rc<Self>) -> Option<String> {
        match self.own.perps(self).await {
            Err(why) => return Some(why),
            Ok(list) if list.is_empty() => return Some(format!("{} listed no markets", self.name())),
            Ok(list) => self.list(list, false),
        }
        self.spot_soon();
        None
    }

    /// The spot markets, read once; tried again every 30 s until they come.
    fn spot_soon(self: &Rc<Self>) {
        let hub = self.clone();
        self.run.spawn(async move {
            while !hub.closed.get() {
                let Ok(list) = hub.own.spots(&hub).await else {
                    hub.run.sleep(SPOT_AGAIN_MS).await;
                    continue;
                };
                hub.list(list, true);
                hub.refollow();
                hub.each(|a| a.spot_listed());
                return;
            }
        });
    }

    pub fn list(&self, list: Vec<Market>, spot: bool) {
        let mut ms = self.markets.borrow_mut();
        for m in list.into_iter().map(Rc::new) {
            ms.by_coin.set(&m.coin.clone(), m.clone());
            let by = if spot { &mut ms.spot_by_symbol } else { &mut ms.by_symbol };
            by.set(&m.symbol.clone(), m);
        }
        drop(ms);
        self.say_markets();
    }

    /// Each coin's highest leverage, where the exchange tells it to an account alone.
    pub fn levered(&self, most: &[(Name, f64)]) {
        let mut any = false;
        for (symbol, leverage) in most {
            if let Some(m) = self.markets.borrow().by_symbol.get(symbol)
                && *leverage > 0.0
                && m.max_leverage.replace(*leverage) != *leverage
            {
                any = true;
            }
        }
        if any {
            self.say_markets();
        }
    }

    /// The markets as the page has them; `tick` too, for the algos that still run beside the core.
    pub fn markets_json(&self) -> String {
        let ms = self.markets.borrow();
        rows(ms.by_coin.values().map(|m| {
            let (sz, px) = (f64::from(m.grid.sz_decimals), f64::from(m.grid.px_decimals));
            Row::default().text("coin", &m.coin).num("szDecimals", sz).num("pxDecimals", px).num("maxLeverage", m.max_leverage.get()).num("minUsd", m.grid.min_usd).num("tick", m.grid.tick)
        }))
    }

    fn say_markets(&self) {
        self.say(self.of("markets").raw("markets", &self.markets_json()));
    }

    /// Public REST: its text, or the refusal in words.
    pub async fn read(&self, path: String) -> Result<String, String> {
        let Reply { ok, text, .. } = self.run.ask(|id| Act::Read { id, path }).await;
        if ok { Ok(text) } else { Err(text) }
    }

    /// The exchange's clock read again, and with it whether this network still reaches the exchange. For ten seconds
    /// the last answer stands.
    pub async fn afresh(&self) -> Afresh {
        let now = self.run.now();
        let (at, last) = self.afresh.borrow().clone();
        if now - at < AFRESH_MS {
            return last;
        }
        self.afresh.replace((now, Afresh::Unknown));
        let said = self.run.ask(|id| Act::Afresh { id }).await;
        let is = if said.ok { Afresh::Read } else { Afresh::Not(said.text) };
        if self.afresh.borrow().0 == now {
            self.afresh.borrow_mut().1 = if said.ok { Afresh::Unknown } else { is.clone() };
        }
        is
    }

    // ---- accounts ----

    fn each(&self, mut to: impl FnMut(&Rc<Account>)) {
        let list: Vec<_> = self.accounts.borrow().values().cloned().collect();
        list.iter().for_each(&mut to);
    }

    pub fn account(&self, id: &str) -> Option<Rc<Account>> {
        self.accounts.borrow().get(id).cloned()
    }

    pub fn add(&self, a: Rc<Account>) {
        self.accounts.borrow_mut().set(&a.id.clone(), a.clone());
        a.subscribe();
    }

    pub fn remove(&self, id: &str) {
        let gone = self.accounts.borrow_mut().take(id);
        if let Some(a) = gone {
            a.unsubscribe();
        }
    }

    pub fn close(&self) {
        self.closed.set(true);
        self.each(|a| a.unsubscribe());
    }

    /// For the tests alone: its markets and prices as if they had been told.
    #[cfg(feature = "checks")]
    pub fn poke(&self, what: &str, v: &Json, spot: bool) {
        let at = |i: usize| v.list().get(i).map_or(0.0, Json::num);
        let of = || self.markets.borrow().by_coin.get(v.list().first()?.text()).cloned();
        let each = |put: &dyn Fn(&mut Markets, Name, &Json)| {
            if let Json::Map(m) = v {
                m.iter().for_each(|(k, v)| put(&mut self.markets.borrow_mut(), (&**k).into(), v));
            }
        };
        match what {
            // A fault of its own, to see what the host makes of it.
            "fault" => panic!("asked for by a test"),
            "markets" => self.list(self.own.listing(v.text(), spot), spot),
            "followed" => v.list().iter().for_each(|c| self.markets.borrow_mut().followed.set(&c.text().into(), ())),
            "books" => each(&|ms, c, v| {
                let side = |k: &str| v.get(k).map_or(0.0, Json::num);
                ms.books.set(&c, Best { bid: side("bid"), ask: side("ask") });
            }),
            "marks" => each(&|ms, c, v| ms.marks.set(&c, v.num())),
            "quote" => {
                if let Some(m) = of() {
                    self.quote(&m, at(1), at(2));
                }
            }
            "mark" => {
                if let Some(m) = of() {
                    self.mark(&m, at(1));
                }
            }
            _ => {}
        }
    }

    // ---- prices ----

    pub fn heard(&self, feed: usize, text: &str) {
        if let Some(m) = Json::read(text) {
            self.own.heard(self, feed, &m);
        }
    }

    /// A feed is gone: its prices are old, and an old price is none. An order asks the exchange for the price instead.
    pub fn forget(&self, spot: bool) {
        let ms = &mut *self.markets.borrow_mut();
        let old: Vec<Name> = ms.books.iter().map(|(c, _)| c).chain(ms.sides.iter().map(|(c, _)| c)).filter(|c| is_spot(c) == spot).cloned().collect();
        for c in old {
            ms.books.take(&c);
            ms.sides.take(&c);
        }
    }

    /// A market's best prices; a side not told of keeps its own.
    pub fn quote(&self, m: &Market, bid: f64, ask: f64) {
        {
            let ms = &mut *self.markets.borrow_mut();
            if !ms.followed.has(&m.coin) {
                return;
            }
            let was = ms.best(&m.coin).unwrap_or(Best { bid: 0.0, ask: 0.0 });
            let or = |v: f64, was: f64| if v != 0.0 && !v.is_nan() { v } else { was };
            ms.books.set(&m.coin, Best { bid: or(bid, was.bid), ask: or(ask, was.ask) });
        }
        self.priced();
    }

    pub fn mark(&self, m: &Market, price: f64) {
        if price > 0.0 {
            self.markets.borrow_mut().marks.set(&m.coin, price);
            self.priced();
        }
    }

    fn priced(&self) {
        self.each(|a| a.priced());
        if self.books_said.replace(true) {
            return;
        }
        self.later(BOOKS_MS, |hub| {
            hub.books_said.set(false);
            hub.say(hub.of("books").raw("books", &hub.books_json()));
        });
    }

    /// `then` in a while, if there is still such a hub.
    fn later(&self, ms: f64, then: impl FnOnce(&Hub) + 'static) {
        let me = self.me.clone();
        self.run.after(ms, move || {
            if let Some(hub) = me.upgrade() {
                then(&hub);
            }
        });
    }

    pub fn books_json(&self) -> String {
        let ms = self.markets.borrow();
        ms.books.iter().fold(Row::default(), |row, (c, b)| row.raw(c, &Row::default().num("bid", b.bid).num("ask", b.ask).end())).end()
    }

    /// A market's book: whole, or its changes, where a size of 0 takes a level away.
    pub fn book(&self, m: &Rc<Market>, bids: &[Json], asks: &[Json], whole: bool) {
        {
            let ms = &mut *self.markets.borrow_mut();
            if !ms.ladders.has(&m.coin) {
                return;
            }
            if !ms.sides.has(&m.coin) {
                ms.sides.set(&m.coin, Ladder::default());
            }
            let Some(l) = ms.sides.get_mut(&m.coin) else { return };
            for (list, side, up) in [(bids, &mut l.bids, false), (asks, &mut l.asks, true)] {
                if whole {
                    side.clear();
                }
                for level in list {
                    let [p, q, ..] = level.list() else { continue };
                    let (p, size) = (p.num(), q.num() * m.grid.lot);
                    let at = side.binary_search_by(|x| if up { x.0.total_cmp(&p) } else { p.total_cmp(&x.0) });
                    match at {
                        Ok(i) if size > 0.0 => side[i].1 = size,
                        Ok(i) => drop(side.remove(i)),
                        Err(i) if size > 0.0 => side.insert(i, (p, size)),
                        Err(_) => {}
                    }
                }
            }
            if std::mem::replace(&mut l.said, true) {
                return;
            }
        }
        let coin = m.coin.clone();
        self.later(DEPTH_MS, move |hub| {
            let row = {
                let ms = &mut *hub.markets.borrow_mut();
                let Some(l) = ms.sides.get_mut(&coin) else { return };
                l.said = false;
                hub.of("depth").text("coin", &coin).raw("bids", &levels(&l.bids)).raw("asks", &levels(&l.asks))
            };
            hub.say(row);
        });
    }

    /// The best of a book kept here, for a market whose only stream is its book.
    pub fn quote_book(&self, m: &Market) {
        let top = |s: &Side| s.first().map_or(0.0, |l| l.0);
        let best = self.markets.borrow().sides.get(&m.coin).map(|l| (top(&l.bids), top(&l.asks)));
        if let Some((bid, ask)) = best {
            self.quote(m, bid, ask);
        }
    }

    // ---- what is followed ----

    /// The panels' coins with the tickets', and those with a DOM.
    pub fn follow(&self, coins: Vec<Name>, ladders: Vec<Name>) {
        {
            let mut f = self.follows.borrow_mut();
            f.coins = coins;
            f.ladders = ladders;
        }
        self.refollow();
    }

    /// Coins an algo watches, beside the panels' own.
    pub fn want(&self, owner: &Name, coins: Vec<Name>) {
        {
            let wanted = &mut self.follows.borrow_mut().wanted;
            if coins.is_empty() {
                wanted.take(owner);
            } else {
                wanted.set(owner, coins);
            }
        }
        self.refollow();
    }

    fn refollow(&self) {
        let mut by: Vec<Vec<String>> = (0..self.own.feeds()).map(|_| Vec::new()).collect();
        {
            let f = self.follows.borrow();
            let ms = &mut *self.markets.borrow_mut();
            ms.ladders.clear();
            for c in f.ladders.iter().filter(|c| ms.by_coin.has(c)) {
                ms.ladders.set(c, ());
            }
            let mut next = Set::default();
            for c in f.coins.iter().chain(f.wanted.values().flatten()).chain(&f.ladders).filter(|c| ms.by_coin.has(c)) {
                next.set(c, ());
            }
            let old: Vec<Name> = ms.sides.iter().map(|(c, _)| c).filter(|c| !ms.ladders.has(c)).cloned().collect();
            old.iter().for_each(|c| drop(ms.sides.take(c)));
            for (c, ()) in ms.followed.iter().filter(|(c, ())| !next.has(c)) {
                ms.books.take(c);
                ms.marks.take(c);
            }
            for (c, ()) in next.iter() {
                let Some(m) = ms.by_coin.get(c) else { continue };
                for (feed, topic) in self.own.topics(m, ms.ladders.has(c)) {
                    if !by[feed].contains(&topic) {
                        by[feed].push(topic);
                    }
                }
            }
            ms.followed = next;
        }
        for (feed, topics) in by.into_iter().enumerate() {
            self.run.act(Act::Follow { feed, topics });
        }
    }

    pub async fn candles(&self, coin: &str, tf: String, count: usize) -> Result<Vec<Candle>, String> {
        let m = self.markets.borrow().by_coin.get(coin).cloned();
        let Some(m) = m else { return Ok(Vec::new()) };
        let mut list = self.own.candles(self, m, tf, count).await?;
        // The exchanges send the newest first, where they do not send the oldest.
        if list.len() > 1 && list[0].t > list[list.len() - 1].t {
            list.reverse();
        }
        insertion_sort_by(&mut list, |a, b| a.t < b.t);
        Ok(list)
    }

    /// The best bid and ask now: the stream's, or asked for when there are none.
    pub async fn best(&self, coin: &str) -> Result<Best, String> {
        let (b, m) = {
            let ms = self.markets.borrow();
            (ms.best(coin), ms.by_coin.get(coin).cloned())
        };
        if let Some(b) = b.filter(Best::whole) {
            return Ok(b);
        }
        let Some(m) = m else { return Err(format!("{coin} is not traded on {}", self.name())) };
        self.own.best(self, m).await.and_then(|b| if b.whole() { Ok(b) } else { Err(format!("No price for {coin}")) })
    }
}

fn levels(side: &Side) -> String {
    let mut out = String::from("[");
    for (i, (p, q)) in side.iter().take(DEEP).enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&format!("[{},{}]", print(*p), print(*q)));
    }
    out.push(']');
    out
}
