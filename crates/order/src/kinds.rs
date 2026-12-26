//! The shapes the core speaks in: markets, orders, positions, fills, what an
//! account looks like. Written as the page has them (`protocol.ts`).

use std::cell::Cell;
use std::rc::Rc;

use crate::figures::print;
use crate::grid::Grid;
use crate::json::{quote, Json, Row};
use crate::limits::Kind;

/// A coin, an id: made once, handed round.
pub type Name = Rc<str>;
/// Why something was not done, in words for the person; none, it was.
pub type No = Option<String>;

// ---- markets ----

/// The dollar every spot market here is priced in.
pub const SPOT_QUOTE: &str = "USDT";

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum MarketKind {
    Perp,
    Usdc,
    Spot,
}

/// A spot market is written with a slash, `BTC/USDT`; a perpetual priced in USDC `BTC-USDC`; one in USDT `BTC`.
pub fn kind_of(coin: &str) -> MarketKind {
    if is_spot(coin) {
        MarketKind::Spot
    } else if is_usdc(coin) {
        MarketKind::Usdc
    } else {
        MarketKind::Perp
    }
}

pub fn is_spot(coin: &str) -> bool {
    coin.contains('/')
}

pub fn is_usdc(coin: &str) -> bool {
    coin.ends_with("-USDC")
}

pub fn base_of(coin: &str) -> &str {
    coin.strip_suffix("-USDC").unwrap_or_else(|| coin.split('/').next().unwrap_or(coin))
}

pub fn spot_pair(base: &str) -> Name {
    format!("{base}/{SPOT_QUOTE}").into()
}

pub fn usdc_perp(base: &str) -> Name {
    format!("{base}-USDC").into()
}

#[derive(Debug)]
pub struct Market {
    pub coin: Name,
    /// The exchange's name for it.
    pub symbol: Name,
    pub grid: Grid,
    pub max_leverage: Cell<f64>,
    /// How far from the mark a limit may be, a fraction; 0 where the exchange brings it inside itself.
    pub band: f64,
}

impl Market {
    pub fn spot(&self) -> bool {
        is_spot(&self.coin)
    }

    pub fn usdc(&self) -> bool {
        is_usdc(&self.coin)
    }
}

pub struct Candle {
    pub t: f64,
    pub o: f64,
    pub h: f64,
    pub l: f64,
    pub c: f64,
    /// Its volume, in dollars.
    pub usd: f64,
}

// ---- what is asked for ----

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tif {
    /// Rests until it fills or is cancelled.
    Gtc,
    /// Post-only.
    Alo,
    /// Fills at once, or not at all.
    Ioc,
}

impl Tif {
    pub fn read(s: &str) -> Option<Tif> {
        match s {
            "Gtc" => Some(Tif::Gtc),
            "Alo" => Some(Tif::Alo),
            "Ioc" => Some(Tif::Ioc),
            _ => None,
        }
    }

    pub fn word(self) -> &'static str {
        match self {
            Tif::Gtc => "Gtc",
            Tif::Alo => "Alo",
            Tif::Ioc => "Ioc",
        }
    }
}

/// An order as a person, or a bot, asks for it.
#[derive(Clone, Debug)]
pub struct Request {
    pub coin: Name,
    pub buy: bool,
    /// In coins.
    pub size: f64,
    pub kind: Kind,
    pub price: f64,
    /// A stop's trigger.
    pub trigger: f64,
    pub tif: Option<Tif>,
    pub reduce_only: bool,
    /// The entry's own take profit and stop, or 0.
    pub tp: f64,
    pub sl: f64,
    pub guards: crate::limits::Guards,
}

/// An order an algo places and looks after.
#[derive(Clone, Debug)]
pub struct Child {
    pub id: Name,
    pub coin: Name,
    pub buy: bool,
    pub size: f64,
    pub price: f64,
    pub tif: Tif,
    pub reduce_only: bool,
}

/// One order as every exchange is asked for it, before its own words.
#[derive(Clone, Debug)]
pub struct Ask {
    pub m: Rc<Market>,
    pub buy: bool,
    /// In coins, on the market's grid.
    pub size: f64,
    pub price: f64,
    pub tif: Tif,
    pub reduce_only: bool,
    pub id: Name,
    /// At the market: a limit that fills at once or not at all.
    pub market: bool,
    pub tp: f64,
    pub sl: f64,
}

/// A stop to open, add or reduce: at the market once its trigger is reached, or (`limit`) at `price`.
#[derive(Clone, Debug)]
pub struct StopAsk {
    pub m: Rc<Market>,
    pub buy: bool,
    pub size: f64,
    pub trigger: f64,
    /// Waits for the price to rise to its trigger; else to fall.
    pub rise: bool,
    /// On the side a take profit is.
    pub tp: bool,
    pub limit: bool,
    pub price: f64,
    pub reduce_only: bool,
    pub id: Name,
}

/// An order there already: by the exchange's id, or by tradoor's own.
#[derive(Clone, Debug)]
pub struct Ref {
    pub m: Rc<Market>,
    pub id: Option<Name>,
    pub cid: Option<Name>,
    pub order: Option<Order>,
}

/// One leg of a position's TP / SL, as it stands.
#[derive(Clone, Debug)]
pub struct Leg {
    pub id: Name,
    pub order: Order,
}

/// The whole position's take profit and stop there now.
#[derive(Clone, Debug, Default)]
pub struct Legs {
    pub tp: Option<Leg>,
    pub sl: Option<Leg>,
}

// ---- what an account holds ----

#[derive(Clone, Debug)]
pub struct Order {
    pub coin: Name,
    pub oid: u32,
    pub cloid: Option<Name>,
    pub buy: bool,
    pub price: f64,
    /// What is left of it to fill, and all of it.
    pub size: f64,
    pub whole: f64,
    /// In words: Limit, Stop Market, Take Profit Limit…
    pub kind: &'static str,
    pub trigger: Option<f64>,
    pub condition: String,
    pub reduce_only: bool,
    /// The take profit or stop for the whole position.
    pub of_position: bool,
    pub tif: Option<Tif>,
    pub time: f64,
}

impl Order {
    /// A take profit, by its kind.
    pub fn takes_profit(&self) -> bool {
        self.kind.contains("Take Profit")
    }
}

/// An order no longer open.
#[derive(Clone, Debug)]
pub struct Past {
    pub order: Order,
    pub status: Name,
    pub at: f64,
}

/// An order as an exchange tells of it, by the exchange's id.
#[derive(Clone, Debug)]
pub struct Told {
    pub id: Name,
    pub open: bool,
    pub past: Past,
    /// Why the exchange ended it, where nobody asked it to.
    pub why: Option<String>,
    /// What it traded at, where it was asked for by its name.
    pub avg: f64,
}

/// `oid` and `tid` are this page's numbers for the exchange's own ids.
#[derive(Clone, Debug)]
pub struct Fill {
    pub coin: Name,
    pub price: f64,
    pub size: f64,
    pub buy: bool,
    pub time: f64,
    /// Open Long, Close Short…
    pub dir: &'static str,
    pub pnl: f64,
    pub fee: f64,
    pub oid: u32,
    pub tid: u32,
    pub xid: Name,
    /// Taken from the book, not rested on it.
    pub crossed: bool,
    pub cloid: Option<Name>,
    /// The exchange's id of its order.
    pub order: Name,
}

/// A position. A coin held both ways has two.
#[derive(Clone, Debug)]
pub struct Held {
    pub coin: Name,
    /// Signed: below zero is short.
    pub size: f64,
    pub entry: f64,
    pub value: f64,
    pub pnl: f64,
    pub roe: f64,
    pub liquidation: Option<f64>,
    pub leverage: f64,
    pub cross: bool,
    pub margin: f64,
    pub funding: f64,
    /// What the exchange must find behind it, its maintenance margin, as a share of its value; none until told.
    pub maint: Option<f64>,
}

#[derive(Clone, Debug)]
pub struct Holding {
    pub asset: Name,
    pub amount: f64,
    pub available: f64,
    /// In USD.
    pub value: f64,
}

/// One funding payment: taken above zero, paid below.
#[derive(Clone, Debug)]
pub struct Paid {
    pub coin: Name,
    pub time: f64,
    pub amount: f64,
    /// NaN where the exchange gives none.
    pub rate: f64,
    pub size: f64,
}

/// What the tickets ask of a market: its leverage, and the most a buy or a sell can be, in coins.
#[derive(Clone, Copy, Debug, Default)]
pub struct Room {
    pub leverage: f64,
    pub cross: bool,
    pub buy: f64,
    pub sell: f64,
}

/// What is known of an algo's order. `sure`: how it ended, or that it is open, and not only what was heard of it so far.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ChildNow {
    pub open: bool,
    pub remaining: f64,
    pub filled: f64,
    pub avg: f64,
    pub known: bool,
    pub sure: bool,
}

/// What an exchange says of an algo's order it was asked about.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Look {
    Open,
    Over,
    /// It has none by that name.
    Absent,
    /// It would not say.
    Refused,
    /// No word came.
    Unanswered,
}

impl Look {
    pub fn word(self) -> &'static str {
        match self {
            Look::Open => "open",
            Look::Over => "over",
            Look::Absent => "absent",
            Look::Refused => "refused",
            Look::Unanswered => "unanswered",
        }
    }
}

// ---- as the page reads and asks for them ----

fn name(j: &Json, key: &str) -> Name {
    j.get(key).map_or("", Json::text).into()
}

/// A number, or 0 for one that is not there.
fn num(j: &Json, key: &str) -> f64 {
    j.get(key).map_or(0.0, Json::num)
}

fn yes(j: &Json, key: &str) -> bool {
    j.get(key).is_some_and(Json::yes)
}

pub fn read_guards(j: Option<&Json>) -> crate::limits::Guards {
    let of = |k| j.map_or(0.0, |j| num(j, k));
    crate::limits::Guards { max_usd: of("maxUsd"), band: of("band"), slippage: of("slippage") }
}

impl Request {
    /// None for a kind of order nobody knows: nothing is guessed about an order.
    pub fn read(j: &Json) -> Option<Request> {
        let kind = match j.get("kind")?.text() {
            "market" => Kind::Market,
            "limit" => Kind::Limit,
            "stop" => Kind::Stop,
            "stopLimit" => Kind::StopLimit,
            _ => return None,
        };
        let tif = match j.get("tif") {
            None | Some(Json::Null) => None,
            Some(t) => Some(Tif::read(t.text())?),
        };
        // Its side and its limits are said, never taken for one or the other.
        let Json::Bool(buy) = *j.get("buy")? else { return None };
        let guards = read_guards(Some(j.get("guards")?));
        Some(Request { coin: name(j, "coin"), buy, size: num(j, "size"), kind, price: num(j, "price"), trigger: num(j, "trigger"), tif, reduce_only: yes(j, "reduceOnly"), tp: num(j, "tp"), sl: num(j, "sl"), guards })
    }
}

impl Child {
    pub fn read(j: &Json) -> Option<Child> {
        let Json::Bool(buy) = *j.get("buy")? else { return None };
        Some(Child { id: name(j, "id"), coin: name(j, "coin"), buy, size: num(j, "size"), price: num(j, "price"), tif: Tif::read(j.get("tif")?.text())?, reduce_only: yes(j, "reduceOnly") })
    }
}

impl Order {
    /// `size`: a whole position's TP / SL is as large as the position is.
    pub fn row(&self, size: Option<f64>) -> Row {
        Row::default()
            .text("coin", &self.coin)
            .num("oid", self.oid.into())
            .maybe("cloid", self.cloid.as_deref())
            .yes("buy", self.buy)
            .num("price", self.price)
            .num("size", size.unwrap_or(self.size))
            .num("origSize", size.unwrap_or(self.whole))
            .text("kind", self.kind)
            .num("trigger", self.trigger.unwrap_or(f64::NAN))
            .text("triggerCondition", &self.condition)
            .yes("reduceOnly", self.reduce_only)
            .yes("positionTpsl", self.of_position)
            .maybe("tif", self.tif.map(Tif::word))
            .num("time", self.time)
    }
}

impl Past {
    pub fn row(&self) -> Row {
        self.order.row(None).text("status", &self.status).num("statusTime", self.at)
    }
}

impl Held {
    pub fn row(&self) -> Row {
        let row = Row::default()
            .text("coin", &self.coin)
            .num("size", self.size)
            .num("entry", self.entry)
            .num("value", self.value)
            .num("pnl", self.pnl)
            .num("roe", self.roe)
            .num("liquidation", self.liquidation.unwrap_or(f64::NAN))
            .num("leverage", self.leverage)
            .yes("cross", self.cross)
            .num("margin", self.margin)
            .num("funding", self.funding);
        match self.maint {
            Some(v) => row.num("maint", v),
            None => row,
        }
    }
}

impl Fill {
    pub fn row(&self) -> Row {
        let row = Row::default()
            .text("coin", &self.coin)
            .num("price", self.price)
            .num("size", self.size)
            .yes("buy", self.buy)
            .num("time", self.time)
            .text("dir", self.dir)
            .num("pnl", self.pnl)
            .num("fee", self.fee)
            .num("oid", self.oid.into())
            .num("tid", self.tid.into())
            .text("xid", &self.xid)
            .yes("crossed", self.crossed);
        if let Some(id) = &self.cloid { row.text("cloid", id) } else { row }
    }
}

impl Paid {
    pub fn row(&self) -> Row {
        Row::default().text("coin", &self.coin).num("time", self.time).num("amount", self.amount).num("rate", self.rate).num("size", self.size)
    }
}

impl Candle {
    pub fn row(&self) -> Row {
        Row::default().num("t", self.t).num("o", self.o).num("h", self.h).num("l", self.l).num("c", self.c).num("usd", self.usd)
    }
}

/// Rows as a JSON list.
pub fn rows(list: impl Iterator<Item = Row>) -> String {
    let mut out = String::from("[");
    for (i, r) in list.enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&r.end());
    }
    out.push(']');
    out
}

/// A refusal as JSON: its words, or null.
pub fn no_json(no: &No) -> String {
    let mut out = String::new();
    match no {
        Some(why) => quote(&mut out, why),
        None => out.push_str("null"),
    }
    out
}

/// `≥ 45000`, `≤ 45000`: which way a trigger waits.
pub fn waits(rises: bool, at: f64) -> String {
    format!("{} {}", if rises { "≥" } else { "≤" }, print(at))
}

/// Whether an order's own name is that of a market order tradoor sent: `td` and an x, after an exchange's prefix or a
/// partner's (`t-`, `x-…`).
pub fn is_market_id(id: &str) -> bool {
    let after = |s: &str| s.strip_prefix("td").map(|rest| rest.starts_with('x'));
    if let Some(yes) = after(id).or_else(|| after(id.strip_prefix("t-")?)) {
        return yes;
    }
    let Some(rest) = id.strip_prefix("x-") else { return false };
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let most = rest.find(|c| !word(c)).unwrap_or(rest.len());
    (1..=most).find_map(|i| after(&rest[i..])).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_market_order_is_known_again_by_its_name() {
        for (id, yes) in [("tdxabc", true), ("tdabcx", false), ("t-tdx1", true), ("t-td1", false), ("x-Abc1tdx9", true), ("x-Abc1td9", false), ("x-tdx1", false), ("web_tdx", false), ("", false), ("x-", false)] {
            assert_eq!(is_market_id(id), yes, "{id}");
        }
    }

    /// An order whose side, kind or limits are not said is no order.
    #[test]
    fn nothing_is_guessed_about_an_order() {
        let read = |s: &str| Request::read(&Json::read(s).unwrap());
        let whole = r#"{"coin":"BTC","buy":true,"size":0.01,"kind":"limit","price":44000,"tif":"Alo","guards":{"maxUsd":100,"band":0.05,"slippage":0.01}}"#;
        let r = read(whole).unwrap();
        assert_eq!((r.buy, r.size, r.price, r.tif, r.reduce_only, r.guards.max_usd), (true, 0.01, 44000.0, Some(Tif::Alo), false, 100.0));
        for (was, is) in [(r#""buy":true,"#, ""), ("true", "1"), ("limit", "limits"), ("Alo", "alo"), (r#","guards":{"maxUsd":100,"band":0.05,"slippage":0.01}"#, "")] {
            assert!(read(&whole.replace(was, is)).is_none(), "{was} → {is}");
        }
    }
}
