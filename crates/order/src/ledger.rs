//! What an account holds, kept as the exchange tells of it: its money, its
//! positions, orders and fills. Nothing here waits or asks. What follows from
//! something told (the page to be told, a read to be made) is left in `wants`.
//!
//! An exchange tells of one thing twice over, by its stream and by its lists,
//! and either may be late. So what was pushed is numbered, and a list asked for
//! before a push is older than it.

use std::rc::Rc;

use tradoor_core::sort::insertion_sort_by;

use crate::figures::{fixed, least, most, print, round_to, some};
use crate::hub::Markets;
use crate::json::Row;
use crate::kinds::{base_of, is_spot, is_usdc, rows, spot_pair, ChildNow, Fill, Held, Holding, Market, Name, Order, Paid, Past, Room, Told, SPOT_QUOTE};
use crate::map::{Map, Set};
use crate::price::{mid_of, reprice, Worth};

/// What is to follow from something told.
pub enum Want {
    /// The page is told how the account looks, soon.
    Changed,
    /// The figures and the positions are read again soon.
    Refresh,
    /// Everything is, in a second: two lists did not agree.
    Third,
    /// A list says other than what was heard after it, or just before.
    Behind,
    /// A coin's leverage and margin mode, for an exchange that lists them one coin at a time.
    SetUp(Rc<Market>),
    /// An order the exchange undid after taking it: what it was, and why.
    Undone(String, String),
}

/// A list of every one there is: asked for as number `asked`.
#[derive(Clone, Copy)]
pub struct Whole<'a> {
    /// The orders it would have.
    pub of: &'a dyn Fn(&Order) -> bool,
    pub asked: u64,
}

/// The names an algo's order may be under now (more than one where a move was not answered), and the orders it was
/// before, whose end is not its end.
struct Aka {
    names: Vec<Name>,
    past: Vec<u32>,
}

#[derive(Default)]
pub struct Ledger {
    pub now: f64,
    /// The exchange, by name.
    pub at: &'static str,
    pub wants: Vec<Want>,

    // ---- as the page sees it ----
    value: f64,
    margin_used: f64,
    withdrawable: f64,
    /// The same for the perpetuals priced in USDC, where an exchange has them apart.
    pub usdc_free: Option<f64>,
    pub fills: Vec<Fill>,
    /// Goes up with every change of the fills: they cross to the page only then.
    pub fills_at: u32,
    pub rooms: Map<Room>,
    holdings: Option<Vec<(Holding, Option<Name>)>>,
    two_sided: Option<bool>,

    /// The exchange's ids are past what a number holds: each gets a small one of tradoor's, its place here and one.
    ids: Map<u32>,
    names: Vec<Name>,
    /// Each order's client id, for a fill that does not say it.
    pub cids: Map<Name>,
    /// By the market, and the side where both are held.
    pub positions: Map<Held>,
    /// Every open order, TP / SL and stop, by its id.
    pub open: Map<Order>,
    /// Orders seen leaving the open list this session, newest first.
    pub closed: Vec<Past>,
    /// A coin's long and short are held apart.
    pub hedge: bool,
    /// Each market's leverage and margin as set on the exchange, by symbol: a coin with no position keeps what was set.
    pub set_up: Map<(f64, bool)>,
    set_up_asked: Set,
    /// Those may be asked for now.
    pub asks_set_up: bool,
    /// The equity less the positions' PnL when last read: as each position is priced again, equity moves with it.
    base: Option<f64>,
    owned: Map<Holding>,
    /// Its open spot orders were read, or the key may not trade spot.
    pub spot_known: bool,
    /// Something is held in the perpetuals priced in USDC that could not be read.
    pub usdc_unread: bool,

    // ---- which word is the newer one ----
    /// What was pushed of each order and position, numbered, with every list asked for.
    pub pushes: u64,
    pushed: Map<(u64, f64)>,
    asks: Vec<(u64, f64)>,
    /// How long the exchange's lists may be behind its own stream, in ms: a push that fresh outweighs a list asked for after it.
    pub lag: f64,
    /// Orders that are over, the latest of them.
    ended: Set,
    /// The number the last whole list of positions was asked under, and the latest given out as it landed.
    held_at: u64,
    held_seen: u64,

    // ---- algos' own orders, by tradoor's id ----
    pub kids: Set,
    /// The exchange refused them.
    pub untaken: Set,
    /// What those asked about, and over, traded at.
    pub looked: Map<f64>,
    /// What each has filled, by the exchange's id of every order it has been: a move may make another of it.
    got: Map<Map<f64>>,
    aka: Map<Aka>,

    /// Funding is added up here from its payments, where the exchange does not say a position's.
    pub funding_apart: bool,
    paid: Vec<Paid>,
}

/// The oldest is forgotten past so many.
const PUSHED: usize = 2000;
const ENDED: usize = 500;
const KIDS: usize = 500;
const CLOSED: usize = 100;
pub const FILLS: usize = 2000;

impl Ledger {
    pub fn new(at: &'static str, funding_apart: bool) -> Ledger {
        Ledger { at, funding_apart, ..Ledger::default() }
    }

    // ---- numbers for things ----

    pub fn id_of(&mut self, id: &str) -> u32 {
        if let Some(n) = self.ids.get(id) {
            return *n;
        }
        let name: Name = id.into();
        self.names.push(name.clone());
        let n = self.names.len() as u32;
        self.ids.set(&name, n);
        n
    }

    /// The exchange's id for a number given out here.
    pub fn named(&self, n: u32) -> Option<&Name> {
        self.names.get((n as usize).checked_sub(1)?)
    }

    /// A list is asked for now: its place among what is pushed, and among the other lists.
    pub fn asking(&mut self) -> u64 {
        self.pushes += 1;
        if self.lag > 0.0 {
            self.asks.push((self.pushes, self.now));
            if self.asks.len() > 200 {
                self.asks.remove(0);
            }
        }
        self.pushes
    }

    fn asked_at(&self, asked: u64) -> Option<f64> {
        self.asks.iter().find(|a| a.0 == asked).map(|a| a.1)
    }

    /// Pushed since a list was asked for, or a moment before it, or told by a list asked for later: the newer word.
    pub fn newer(&self, id: &str, asked: u64) -> bool {
        self.pushed.get(id).is_some_and(|&(n, at)| n > asked || (self.lag > 0.0 && at > self.asked_at(asked).unwrap_or(self.now) - self.lag))
    }

    /// `news`: a list said it, and it was news. Where lists trail, another asked for just after may still be of before it.
    fn heard(&mut self, id: &Name, asked: Option<u64>, news: bool) {
        self.pushed.take(id);
        let what = match asked {
            Some(n) => (n, if news { self.asked_at(n).unwrap_or(0.0) } else { 0.0 }),
            None => {
                self.pushes += 1;
                (self.pushes, self.now)
            }
        };
        self.pushed.set(id, what);
        self.pushed.keep(PUSHED);
    }

    fn changed(&mut self) {
        self.wants.push(Want::Changed);
    }

    // ---- orders ----

    /// Orders told of. Pushed, or (`whole`) every open one of a kind as listed: any other of that kind is then gone,
    /// but for one pushed since the list was asked for, whose push is the newer word.
    pub fn tell(&mut self, list: Vec<Told>, whole: Option<Whole>) {
        // One order may be told twice over, as filled and as gone: what is newer is seen before any of it is taken in.
        let known: Vec<bool> = list.iter().map(|t| whole.is_some_and(|w| self.newer(&t.id, w.asked))).collect();
        if let Some(w) = whole {
            let mut there = Set::default();
            list.iter().for_each(|t| there.set(&t.id, ()));
            let gone: Vec<Name> = self.open.iter().filter(|(id, o)| (w.of)(o) && !there.has(id) && !self.newer(id, w.asked)).map(|(id, _)| id.clone()).collect();
            for id in gone {
                self.over(&id);
                self.heard(&id, Some(w.asked), true);
            }
        }
        for (Told { id, open, mut past, why, .. }, known) in list.into_iter().zip(known) {
            let news = self.open.get(&id).is_none_or(|was| was.size != past.order.size || was.price != past.order.price || was.trigger != past.order.trigger);
            if open && known {
                if news && self.open.has(&id) {
                    self.wants.push(Want::Behind);
                }
                continue;
            }
            past.order.oid = self.id_of(&id);
            // One over is over for good: a list still showing it open, asked for since, is behind.
            self.heard(&id, whole.filter(|_| open).map(|w| w.asked), news);
            let mut kid = false;
            if let Some(cid) = past.order.cloid.clone() {
                kid = self.kids.has(&cid);
                if kid {
                    self.gets(&cid, &id, past.order.whole - past.order.size);
                }
                self.cids.set(&id, cid);
            }
            if open {
                // Back from the dead: one of the two lists was late on its way, and a third says which.
                if self.ended.take(&id).is_some() && whole.is_some() {
                    self.wants.push(Want::Third);
                }
                self.open.set(&id, past.order);
                continue;
            }
            self.over(&id);
            // An order the exchange undid after taking it is said aloud, but not an algo's: a chase places its own again.
            if let Some(why) = why.filter(|_| whole.is_none() && !kid && (past.order.size > 0.0 || past.order.of_position)) {
                self.wants.push(Want::Undone(said(&past.order), undone(self.at, &past.order, &why)));
            }
            self.closed.retain(|c| c.order.oid != past.order.oid);
            self.closed.insert(0, past);
            self.closed.truncate(CLOSED);
        }
        self.changed();
    }

    fn over(&mut self, id: &Name) {
        if self.open.take(id).is_some() {
            self.ended.set(id, ());
            self.ended.keep(ENDED);
        }
    }

    /// Another is there in its place: a list on its way from before does not bring it back.
    pub fn forget(&mut self, id: &Name) {
        self.over(id);
        self.heard(id, None, false);
        self.changed();
    }

    /// An open order by the client id it has there.
    pub fn by_cid(&self, cid: &str) -> Option<(&Name, &Order)> {
        self.open.iter().find(|(_, o)| o.cloid.as_deref() == Some(cid))
    }

    /// The position a whole one's TP / SL closes.
    fn position_of(&self, o: &Order) -> Option<&Held> {
        self.positions.values().find(|p| p.coin == o.coin && (p.size < 0.0) == o.buy)
    }

    // ---- positions ----

    /// Positions told of: those that changed (gone at a size of 0), or (`whole`, asked for as that number) every one
    /// there is, as listed. One pushed since the list was asked for stays as it was pushed: one just closed would come
    /// back for a moment.
    pub fn hold(&mut self, ms: &Markets, list: Vec<(Name, Held)>, whole: Option<u64>) {
        // Two lists on their way at once may come in the other order.
        if whole.is_some_and(|asked| asked < self.held_at) {
            return;
        }
        // Both on their way at once, the one asked for later may have been made first: where they differ, one more says.
        let was = whole.filter(|asked| *asked <= self.held_seen).map(|_| self.sizes_now());
        if let Some(asked) = whole {
            (self.held_at, self.held_seen) = (asked, self.pushes);
            let gone: Vec<Name> = self.positions.iter().map(|(k, _)| k).filter(|k| !list.iter().any(|(there, _)| there == *k)).cloned().collect();
            for key in gone {
                if self.newer(&key, asked) {
                    self.wants.push(Want::Behind);
                } else {
                    self.positions.take(&key);
                    self.heard(&key, whole, true);
                }
            }
        }
        for (key, mut p) in list {
            if self.funding_apart {
                p.funding = self.funding_of(&p);
            }
            let same = self.positions.get(&key).is_some_and(|was| was.size == p.size);
            // Of the same size as pushed, the list says more of it: its margin, its liquidation price.
            if !same && whole.is_some_and(|asked| self.newer(&key, asked)) {
                self.wants.push(Want::Behind);
                continue;
            }
            if !same || whole.is_none() {
                self.heard(&key, whole, true);
            }
            if !some(p.size) {
                self.positions.take(&key);
                continue;
            }
            // A push does not say its maintenance: as last listed, until the next list.
            p.maint = p.maint.or(self.positions.get(&key).and_then(|was| was.maint));
            let prev = self.rooms.get(&p.coin).copied().unwrap_or_default();
            self.rooms.set(&p.coin, Room { leverage: if some(p.leverage) { p.leverage } else { prev.leverage }, cross: p.cross, ..prev });
            self.positions.set(&key, p);
        }
        if was.is_some_and(|was| was != self.sizes_now()) {
            self.wants.push(Want::Refresh);
        }
        self.room(ms, false);
        self.changed();
    }

    fn sizes_now(&self) -> Vec<String> {
        let mut out: Vec<String> = self.positions.iter().map(|(k, p)| format!("{k} {}", print(p.size))).collect();
        insertion_sort_by(&mut out, |a, b| a < b);
        out
    }

    /// The payments since each position opened, read again.
    pub fn paid(&mut self, paid: Vec<Paid>) {
        self.paid = paid;
        let of: Vec<f64> = self.positions.values().map(|p| self.funding_of(p)).collect();
        for (p, funding) in self.positions.values_mut().zip(of) {
            p.funding = funding;
        }
        self.changed();
    }

    fn funding_of(&self, p: &Held) -> f64 {
        if self.paid.is_empty() {
            return p.funding;
        }
        let since = self.opened(&p.coin, p.size);
        self.paid.iter().filter(|f| f.coin == p.coin && f.time >= since).map(|f| f.amount).sum::<f64>() + 0.0
    }

    /// When a position opened, by the fills that built it, walked back from the newest until they are all of it; or 0.
    fn opened(&self, coin: &str, size: f64) -> f64 {
        let (long, want) = (size > 0.0, size.abs());
        let (own, other) = if long { ("Long", "Short") } else { ("Short", "Long") };
        let (mut built, mut n, mut first) = (0.0, 0, f64::INFINITY);
        // In hedge mode a coin has a long and a short: a fill told as the other side's alone is not this one's.
        for f in self.fills.iter().filter(|f| *f.coin == *coin && !(f.dir.contains(other) && !f.dir.contains(own))) {
            first = least(first, f.time);
            built += if f.buy == long { f.size } else { -f.size };
            n += 1;
            if built >= want - want * 1e-9 || n >= 200 {
                break;
            }
        }
        if first.is_finite() { first } else { 0.0 }
    }

    pub fn set_hedge(&mut self, on: bool) {
        self.hedge = on;
        self.two_sided = Some(on);
    }

    fn pnl(&self) -> f64 {
        self.positions.values().fold(0.0, |s, p| s + p.pnl)
    }

    // ---- money ----

    /// The account's figures: its equity with the positions' PnL in it, the margin in use, what is free; and what is
    /// free for the perpetuals priced in USDC, where the exchange keeps its two dollars apart.
    pub fn balance(&mut self, ms: &Markets, value: f64, margin_used: f64, available: f64, usdc: Option<f64>) {
        self.value = value;
        self.margin_used = margin_used;
        self.withdrawable = most(0.0, available);
        self.usdc_free = usdc.map(|v| most(0.0, v));
        self.base = Some(value - self.pnl());
        self.room(ms, true);
        self.changed();
    }

    /// What is owned on spot: all of it (`whole`, as listed), or the coins that changed. A list asked for before the
    /// last change is of before it.
    pub fn own(&mut self, ms: &Markets, list: Vec<Holding>, whole: Option<u64>) {
        if whole.is_some_and(|asked| self.newer("wallet", asked)) {
            return;
        }
        self.heard(&"wallet".into(), whole, false);
        if whole.is_some() {
            self.owned.clear();
            self.holdings.get_or_insert_default();
        }
        for mut h in list {
            if h.amount > 0.0 {
                h.available = least(h.amount, most(0.0, h.available));
                self.owned.set(&h.asset.clone(), h);
            } else {
                self.owned.take(&h.asset);
            }
        }
        self.list_holdings(ms);
        self.room(ms, true);
        self.changed();
    }

    /// What is owned, the most worth first, each with its market where tradoor trades one.
    pub fn list_holdings(&mut self, ms: &Markets) {
        if self.owned.is_empty() && self.holdings.is_none() {
            return;
        }
        let mut list: Vec<_> = self.owned.values().map(|h| (h.clone(), Some(spot_pair(&h.asset)).filter(|c| ms.by_coin.has(c)))).collect();
        insertion_sort_by(&mut list, |a, b| a.0.value > b.0.value);
        self.holdings = Some(list);
    }

    /// What one of a coin is worth in USD, for a fee paid in it: the coin traded at its fill's price, another at its
    /// holding's, or its market's.
    pub fn usd_of(&self, ms: &Markets, asset: &str, coin: &str, at: f64) -> f64 {
        if matches!(asset, "" | "USDT" | "USDC" | "FDUSD" | "USD1") {
            return 1.0;
        }
        if asset == base_of(coin) {
            return at;
        }
        if let Some(h) = self.owned.get(asset).filter(|h| h.value > 0.0) {
            return h.value / h.amount;
        }
        let spot = mid_of(ms.best(&spot_pair(asset)));
        if some(spot) { spot } else { mid_of(ms.best(asset)) }
    }

    // ---- fills ----

    /// Fills told of, the oldest first, once each however often they are.
    pub fn filled(&mut self, list: Vec<Fill>) {
        let mut fresh: Vec<Fill> = Vec::new();
        for mut f in list {
            f.tid = self.id_of(&format!("x{}", f.xid));
            if self.fills.iter().chain(&fresh).any(|have| have.tid == f.tid) {
                continue;
            }
            f.cloid = f.cloid.or_else(|| self.cids.get(&f.order).cloned());
            f.oid = self.id_of(&f.order);
            fresh.push(f);
        }
        if fresh.is_empty() {
            return;
        }
        fresh.reverse();
        fresh.append(&mut self.fills);
        // Nearly in order already, the newest first.
        insertion_sort_by(&mut fresh, |a, b| a.time > b.time);
        fresh.truncate(FILLS);
        self.fills = fresh;
        self.fills_at += 1;
        self.changed();
    }

    // ---- prices ----

    /// A new price: each position at it, and the most a buy or a sell can be.
    pub fn priced(&mut self, ms: &Markets) {
        let sized = self.room(ms, false);
        if self.repriced(ms) || sized {
            self.changed();
        }
    }

    /// Each position at the mark now: the exchange sends one when it changes, not as the price moves.
    fn repriced(&mut self, ms: &Markets) -> bool {
        let mut any = false;
        for p in self.positions.values_mut() {
            if let Some(w) = reprice(p.size, p.entry, p.margin, Worth { pnl: p.pnl, roe: p.roe, value: p.value }, ms.price(&p.coin)) {
                (p.pnl, p.roe, p.value) = (w.pnl, w.roe, w.value);
                any = true;
            }
        }
        if let Some(base) = self.base.filter(|_| any) {
            self.value = base + self.pnl();
        }
        any
    }

    /// The most a buy or a sell can be, in coins, for each priced market: what is free times the leverage; on spot,
    /// what USDT buys and what is owned.
    pub fn room(&mut self, ms: &Markets, force: bool) -> bool {
        let mut any = false;
        let owns = |coin: &str| self.owned.get(coin).map_or(0.0, |h| h.available);
        for (coin, b) in ms.books.iter() {
            let mid = mid_of(Some(*b));
            let Some(m) = ms.by_coin.get(coin).filter(|_| mid > 0.0) else { continue };
            let spot = is_spot(coin);
            let prev = self.rooms.get(coin).copied();
            let set = self.set_up.get(&m.symbol).copied();
            if !spot && set.is_none() && self.asks_set_up && !self.set_up_asked.has(coin) {
                self.set_up_asked.set(coin, ());
                self.wants.push(Want::SetUp(m.clone()));
            }
            let leverage = if spot {
                1.0
            } else {
                let either = [prev.map_or(0.0, |r| r.leverage), set.map_or(0.0, |s| s.0)];
                either.into_iter().find(|l| some(*l)).unwrap_or(least(10.0, m.max_leverage.get()))
            };
            let free = if spot { owns(SPOT_QUOTE) } else { self.free_for(coin) };
            let buy = free * leverage / mid;
            let sell = if spot { owns(base_of(coin)) } else { buy };
            if !force && prev.is_some_and(|p| (p.buy - buy).abs() <= buy * 1e-4 && (!spot || p.sell == sell)) {
                continue;
            }
            let cross = !spot && prev.map(|p| p.cross).or(set.map(|s| s.1)).unwrap_or(true);
            self.rooms.set(coin, Room { leverage, cross, buy, sell });
            any = true;
        }
        any
    }

    /// What is free to open a position of a coin with.
    fn free_for(&self, coin: &str) -> f64 {
        self.usdc_free.filter(|_| is_usdc(coin)).unwrap_or(self.withdrawable)
    }

    /// A coin's leverage and margin mode, as the exchange has them: shown and used with no position open.
    pub fn set_to(&mut self, m: &Market, leverage: f64, cross: bool) {
        self.set_up.set(&m.symbol, (leverage, cross));
        // A position's own, where one is open, is the one it is at.
        if !self.positions.values().any(|p| p.coin == m.coin) {
            let prev = self.rooms.get(&m.coin).copied().unwrap_or_default();
            self.rooms.set(&m.coin, Room { leverage, cross, ..prev });
        }
    }

    // ---- algos' own orders ----

    fn gets(&mut self, cid: &Name, id: &Name, filled: f64) {
        if !self.got.has(cid) {
            self.got.set(cid, Map::default());
        }
        if let Some(all) = self.got.get_mut(cid) {
            let had = all.get(id).copied().unwrap_or(0.0);
            all.set(id, most(had, filled));
        }
        self.got.keep(KIDS);
    }

    /// Moved to another name, the order it was (`id`) forgotten with what that had filled; or none: asked to, and not answered.
    pub fn renamed(&mut self, cid: &Name, to: &Name, id: Option<&Name>, filled: Option<f64>) {
        if let (Some(id), Some(filled)) = (id, filled.filter(|f| some(*f))) {
            self.gets(cid, id, filled);
        }
        let next = if filled.is_some() {
            let old: Vec<Name> = self.cids.iter().filter(|(x, c)| *c == cid && !self.open.has(x)).map(|(x, _)| x.clone()).collect();
            Aka { names: vec![to.clone()], past: old.iter().map(|x| self.id_of(x)).collect() }
        } else {
            let mut was = self.aka.take(cid).unwrap_or_else(|| Aka { names: vec![cid.clone()], past: Vec::new() });
            was.names.push(to.clone());
            was
        };
        self.aka.set(cid, next);
        self.aka.keep(KIDS);
    }

    /// The names an algo's order may be under there.
    pub fn names_of(&self, cid: &Name) -> Vec<Name> {
        self.aka.get(cid).map_or_else(|| vec![cid.clone()], |a| a.names.clone())
    }

    /// Asked about, and over: what it traded at.
    pub fn looked(&mut self, cid: &Name, avg: f64) {
        self.looked.set(cid, avg);
        self.looked.keep(KIDS);
    }

    /// How an algo's order stands, as its fills and, once it is over, the order itself say: an exchange may tell of its
    /// end before its last fills, and read by those alone it had filled nothing, so a chase would buy the same again.
    pub fn child(&self, cid: &str) -> ChildNow {
        if self.untaken.has(cid) {
            return ChildNow { known: true, sure: true, ..ChildNow::default() };
        }
        let aka = self.aka.get(cid);
        let (mut told, mut cost) = (0.0, 0.0);
        for f in self.fills.iter().filter(|f| f.cloid.as_deref() == Some(cid)) {
            told += f.size;
            cost += f.size * f.price;
        }
        let looked = self.looked.get(cid).copied();
        let got = self.got.get(cid).map_or(0.0, |all| round_to(all.values().sum::<f64>() + 0.0, 10));
        let avg = if told > 0.0 { cost / told } else { looked.unwrap_or(0.0) };
        if let Some((_, o)) = self.by_cid(cid) {
            return ChildNow { open: true, remaining: o.size, filled: most(most(told, o.whole - o.size), got), avg, known: true, sure: true };
        }
        let over = self.closed.iter().map(|p| &p.order).find(|o| o.cloid.as_deref() == Some(cid) && !aka.is_some_and(|a| a.past.contains(&o.oid)));
        let filled = over.map_or(told, |o| most(told, o.whole - o.size));
        // Under more names than one, the end of the one heard of is not the end of it all.
        let one = aka.is_none_or(|a| a.names.len() == 1);
        ChildNow { open: false, remaining: 0.0, filled: most(filled, got), avg, known: told > 0.0 || over.is_some() || looked.is_some(), sure: looked.is_some() || (over.is_some() && one) }
    }

    // ---- as the page has it ----

    /// The account as it looks now; its fills only where they changed since `seen`.
    pub fn json(&self, seen: u32) -> String {
        let of = |o: &Order| if o.of_position { self.position_of(o).map(|p| p.size.abs()) } else { None };
        let notional = self.positions.values().fold(0.0, |s, p| s + p.value);
        let mut row = Row::default().num("value", self.value).num("marginUsed", self.margin_used).num("notional", notional).num("withdrawable", self.withdrawable);
        if let Some(v) = self.usdc_free {
            row = row.num("usdcFree", v);
        }
        row = row.raw("positions", &rows(self.positions.values().map(Held::row))).raw("orders", &rows(self.open.values().map(|o| o.row(of(o)))));
        if seen != self.fills_at {
            row = row.raw("fills", &rows(self.fills.iter().map(Fill::row)));
        }
        let room = |r: &Room| Row::default().num("leverage", r.leverage).yes("cross", r.cross).num("maxBuy", r.buy).num("maxSell", r.sell).end();
        row = row.num("fillsAt", self.fills_at.into()).raw("assetData", &self.rooms.iter().fold(Row::default(), |row, (c, r)| row.raw(c, &room(r))).end());
        if let Some(list) = &self.holdings {
            let one = |(h, coin): &(Holding, Option<Name>)| Row::default().text("asset", &h.asset).maybe("coin", coin.as_deref()).num("amount", h.amount).num("available", h.available).num("value", h.value);
            row = row.raw("holdings", &rows(list.iter().map(one)));
        }
        if let Some(on) = self.two_sided {
            row = row.yes("twoSided", on);
        }
        row.num("at", self.now).end()
    }
}

/// An order in the activity list's words.
fn said(o: &Order) -> String {
    match o.trigger {
        Some(at) => format!("{} {} at {}", o.coin, o.kind, print(at)),
        None => {
            let at = if some(o.price) && o.kind != "Market" { format!(" @ {}", print(o.price)) } else { String::new() };
            format!("{} {} {}{at}", if o.buy { "Buy" } else { "Sell" }, print(o.whole), o.coin)
        }
    }
}

fn undone(exchange: &str, o: &Order, why: &str) -> String {
    let what = if o.size < o.whole { format!("the {} left", print(round_to(o.size, 10))) } else { "it".into() };
    format!("{exchange} cancelled {what}: {why}")
}

/// A size less what filled of it, never below none, in a market's decimals.
pub fn left(size: f64, filled: f64, decimals: i32) -> f64 {
    most(0.0, fixed(size - filled, decimals).parse().unwrap_or(0.0))
}

/// What a fill did, in words; `closing` none: the exchange does not say, and it is the buy or the sell it was.
pub fn dir_of(coin: &str, buy: bool, closing: Option<bool>) -> &'static str {
    match (closing.filter(|_| !is_spot(coin)), buy) {
        (None, true) => "Buy",
        (None, false) => "Sell",
        (Some(true), true) => "Close Short",
        (Some(true), false) => "Close Long",
        (Some(false), true) => "Open Long",
        (Some(false), false) => "Open Short",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(id: &str, cid: &str, open: bool) -> Told {
        let order = Order { coin: "BTC".into(), oid: 0, cloid: Some(cid.into()), buy: true, price: 44_000.0, size: 0.01, whole: 0.01, kind: "Limit", trigger: None, condition: String::new(), reduce_only: false, of_position: false, tif: None, time: 0.0 };
        Told { id: id.into(), open, past: Past { order, status: "open".into(), at: 0.0 }, why: None, avg: 0.0 }
    }

    fn open(l: &Ledger) -> Vec<&str> {
        l.open.values().filter_map(|o| o.cloid.as_deref()).collect()
    }

    #[test]
    fn a_list_asked_for_before_a_push_does_not_undo_it() {
        let mut l = Ledger::new("Bybit", false);
        l.tell(vec![told("1", "td1", true)], None);
        let asked = l.asking();
        l.tell(vec![told("1", "td1", false)], None);
        l.tell(vec![told("2", "td2", true)], None);
        // The list has the first, which is gone since, and not the second, which came since.
        l.tell(vec![told("1", "td1", true)], Some(Whole { of: &|o| o.trigger.is_none(), asked }));
        assert_eq!(open(&l), ["td2"]);
        // One asked for later is the newer word.
        let asked = l.asking();
        l.tell(Vec::new(), Some(Whole { of: &|o| o.trigger.is_none(), asked }));
        assert!(open(&l).is_empty());
    }

    #[test]
    fn a_partly_filled_order_leaves_what_is_left() {
        assert_eq!(left(0.3, 0.1, 3), 0.2);
        assert_eq!(left(0.1, 0.3, 3), 0.0);
        assert_eq!([dir_of("BTC", true, Some(true)), dir_of("BTC", false, Some(false)), dir_of("BTC/USDT", true, Some(true)), dir_of("BTC", false, None)], ["Close Short", "Open Short", "Buy", "Sell"]);
    }
}
