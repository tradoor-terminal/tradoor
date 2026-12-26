//! An account on Bybit. Orders go over its trade socket, or over REST when the
//! socket is not there within a moment, never both. Either way Bybit only says
//! it took the request: what became of the order comes on the account's own
//! stream, a late refusal among it.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use super::words::{answer, ending, key_refused, quiet, refusal, BUSY, GONE, NOT_ALLOWED, NO_USDC, UNKNOWN_KEY};
use super::{at, category, num, NULL};
use crate::account::{Account, Desk};
use crate::figures::{fixed, print, some};
use crate::hub::Markets;
use crate::json::{decode, Json, Query, Row};
use crate::kinds::{is_market_id, is_usdc, kind_of, waits, Ask, Fill, Held, Holding, Leg, Legs, Market, MarketKind, Name, No, Order, Paid, Past, Ref, StopAsk, Tif, Told};
use crate::ledger::{dir_of, left, Ledger, Whole};
use crate::map::Map;
use crate::run::{all, pooled, Act, Reply, Soon};
use crate::time::iso;

/// Its lines: orders go on the first, the account is heard on the second.
const ORDERS: usize = 0;
const USER: usize = 1;

/// Bybit takes ten orders in one request, and ten a second.
const BATCH: usize = 10;
const TURN_MS: f64 = 1050.0;
const WEEK_MS: f64 = 7.0 * 86_400_000.0;

#[derive(Default)]
struct State {
    /// Bybit sets cross or isolated for the whole account.
    isolated: Cell<bool>,
    /// The key's last day was read.
    dated: Cell<bool>,
    /// A spot stop's kind there: it is cancelled by it.
    filters: RefCell<Map<Name>>,
    /// Bybit keeps a position mode for each of its dollars: the ledger's is USDT's, this one USDC's.
    usdc_hedge: Cell<bool>,
    /// The wallet holds margin for a position or an order priced in USDC.
    usdc_at_work: Cell<bool>,
    /// When the next batch may go.
    turn: Cell<f64>,
}

#[derive(Clone, Default)]
pub struct BybitDesk(Rc<State>);

/// An answer as it came; what it says is read from it.
struct Got {
    reply: Reply,
    /// Where its result is: `result` over REST, `data` on a socket.
    key: &'static str,
}

struct Said<'a> {
    no: No,
    m: Json<'a>,
    key: &'static str,
}

impl Got {
    fn read(&self) -> Said<'_> {
        let Reply { ok, status, text } = &self.reply;
        let none = |no: String| Said { no: Some(no), m: Json::Null, key: self.key };
        if !ok {
            // To a key it does not know, it may answer with no words at all.
            return none(if *status == 401 { UNKNOWN_KEY.into() } else { text.clone() });
        }
        let Some(m) = Json::read(text) else { return none(format!("Bybit answered {status}")) };
        Said { no: answer(&m), m, key: self.key }
    }

    fn no(&self) -> No {
        self.read().no
    }
}

impl<'a> Said<'a> {
    fn result(&self) -> &Json<'a> {
        at(&self.m, self.key)
    }

    fn list(&self) -> &[Json<'a>] {
        at(self.result(), "list").list()
    }
}

/// Requests to the order lists: the name of each on a socket, and its path.
#[derive(Clone, Copy)]
enum Op {
    Create,
    Amend,
    Cancel,
}

impl Op {
    fn at(self, batch: bool) -> (&'static str, &'static str) {
        match (self, batch) {
            (Op::Create, false) => ("order.create", "/v5/order/create"),
            (Op::Create, true) => ("order.create-batch", "/v5/order/create-batch"),
            (Op::Amend, _) => ("order.amend", "/v5/order/amend"),
            (Op::Cancel, false) => ("order.cancel", "/v5/order/cancel"),
            (Op::Cancel, true) => ("order.cancel-batch", "/v5/order/cancel-batch"),
        }
    }
}

fn row() -> Row {
    Row::default()
}

fn query() -> Query {
    Query::default()
}

fn side(buy: bool) -> &'static str {
    if buy { "Buy" } else { "Sell" }
}

fn tif_in(tif: Tif) -> &'static str {
    match tif {
        Tif::Gtc => "GTC",
        Tif::Alo => "PostOnly",
        Tif::Ioc => "IOC",
    }
}

fn tif_out(tif: &str) -> Option<Tif> {
    match tif {
        "GTC" => Some(Tif::Gtc),
        "PostOnly" => Some(Tif::Alo),
        "IOC" | "FOK" => Some(Tif::Ioc),
        _ => None,
    }
}

fn leg(m: &Market, tp: bool, price: f64) -> Row {
    let (what, by) = if tp { ("takeProfit", "tpTriggerBy") } else { ("stopLoss", "slTriggerBy") };
    row().text(what, &m.grid.px(price)).text(by, "MarkPrice")
}

/// An order there, by the best name there is for it.
fn named(r: &Ref) -> Row {
    let row = row().text("symbol", &r.m.symbol);
    match (&r.id, &r.cid) {
        (Some(id), _) => row.text("orderId", id),
        (None, cid) => row.text("orderLinkId", cid.as_deref().unwrap_or("")),
    }
}

/// Bybit asked with an account's key.
async fn rest(a: &Account, path: &'static str, query: Query, body: Option<Row>, quiet: bool) -> Got {
    let (post, body) = (body.is_some(), body.map_or(String::new(), Row::end));
    let reply = a.hub.run.ask(|id| Act::Rest { id, account: a.id.clone(), post, path, query: query.end(), body, quiet }).await;
    Got { reply, key: "result" }
}

async fn get(a: &Account, path: &'static str, query: Query) -> Got {
    rest(a, path, query, None, true).await
}

async fn post(a: &Account, path: &'static str, body: Row) -> Got {
    rest(a, path, Query::default(), Some(body), false).await
}

/// One order request: over the trade socket, or over REST when it is not there in time.
async fn order(a: &Account, op: Op, batch: bool, body: Row) -> Got {
    let (op, path) = op.at(batch);
    if !a.hub.run.ask(|id| Act::Ready { id, account: a.id.clone(), line: ORDERS }).await.ok {
        return post(a, path, body).await;
    }
    let reply = a.hub.run.ask(|id| Act::Ask { id, account: a.id.clone(), line: ORDERS, op, text: body.end() }).await;
    Got { reply, key: "data" }
}

/// Every page of a list, 50 at a time, each row handed to `one`: the refusal, or none.
async fn pages(a: &Account, path: &'static str, query: Query, most: usize, mut one: impl FnMut(&Json)) -> No {
    let mut cursor = String::new();
    for _ in 0..most {
        let got = get(a, path, query.clone().with("limit", "50").with("cursor", &decode(&cursor))).await;
        let r = got.read();
        if r.no.is_some() {
            return r.no;
        }
        r.list().iter().for_each(&mut one);
        cursor = at(r.result(), "nextPageCursor").text().into();
        if cursor.is_empty() || r.list().is_empty() {
            break;
        }
    }
    None
}

fn two_way(rows: &[Json]) -> bool {
    rows.iter().any(|x| num(x, "positionIdx") > 0.0)
}

impl BybitDesk {
    // ---- the account, read ----

    fn uses_usdc(&self, a: &Account) -> bool {
        let l = a.ledger.borrow();
        self.0.usdc_at_work.get() || l.positions.values().any(|p| is_usdc(&p.coin)) || l.open.values().any(|o| is_usdc(&o.coin))
    }

    /// Bybit lists the positions of one dollar at a time: USDC's in every whole read (`every`), and between where there
    /// are any.
    async fn read_figures(&self, a: &Account, every: bool) -> No {
        let asked = a.keep(|l, _| l.asking());
        let list = |settle: &str| -> Soon<'_, Got> {
            let q = query().with("category", "linear").with("settleCoin", settle).with("limit", "200");
            Box::pin(get(a, "/v5/position/list", q))
        };
        let mut works = vec![Box::pin(get(a, "/v5/account/wallet-balance", query().with("accountType", "UNIFIED"))) as Soon<Got>, list("USDT")];
        if every || self.uses_usdc(a) {
            works.push(list("USDC"));
        }
        let got = all(works).await;
        let read: Vec<Said> = got.iter().map(Got::read).collect();
        let (w, p, u) = (&read[0], &read[1], read.get(2));
        a.keep(|l, ms| {
            if p.no.is_none() {
                let usdc = u.filter(|u| u.no.is_none()).map(Said::list);
                if !p.list().is_empty() {
                    l.set_hedge(two_way(p.list()));
                }
                if let Some(rows) = usdc.filter(|r| !r.is_empty()) {
                    self.0.usdc_hedge.set(two_way(rows));
                }
                let mut held: Vec<(Name, Held)> = p.list().iter().chain(usdc.unwrap_or(&[])).filter_map(|x| self.held(l, ms, x)).collect();
                // Not read, those priced in USDC stay as they are.
                if usdc.is_none() {
                    held.extend(l.positions.iter().filter(|(_, p)| is_usdc(&p.coin)).map(|(k, p)| (k.clone(), p.clone())));
                }
                l.hold(ms, held, Some(asked));
            }
            if w.no.is_none() && !w.list().is_empty() {
                self.wallet(l, ms, &w.list()[0], Some(asked));
            }
            // A key may be let nothing there: that matters where the wallet says there is something.
            if let Some(u) = u {
                l.usdc_unread = u.no.is_some() && self.0.usdc_at_work.get();
            }
        });
        p.no.clone().or_else(|| w.no.clone())
    }

    fn wallet(&self, l: &mut Ledger, ms: &Markets, w: &Json, whole: Option<u64>) {
        if whole.is_some_and(|asked| l.newer("wallet", asked)) {
            return;
        }
        let coins = at(w, "coin").list();
        let sum = |k: &str| coins.iter().fold(0.0, |s, c| s + num(c, k));
        let of = |coin: &str| coins.iter().find(|c| at(c, "coin").text() == coin);
        // With isolated margin Bybit leaves the account's own figure empty: what is free is the wallet's, coin by coin.
        let (usdt, usdc) = (of("USDT"), of("USDC"));
        let work = |c: &Json| num(c, "totalPositionIM") + num(c, "totalOrderIM");
        let free = |c: Option<&Json>| c.map_or(0.0, |c| num(c, "walletBalance") - num(c, "totalPositionIM") - num(c, "totalOrderIM") - num(c, "locked") - num(c, "bonus"));
        if whole.is_some() || usdc.is_some() {
            self.0.usdc_at_work.set(usdc.map_or(0.0, work) > 0.0);
        }
        let one = !at(w, "totalAvailableBalance").text().is_empty();
        if whole.is_some() || one || usdt.is_some() {
            let margin = num(w, "totalInitialMargin");
            let margin = if some(margin) { margin } else { sum("totalPositionIM") + sum("totalOrderIM") };
            let available = if one { num(w, "totalAvailableBalance") } else { free(usdt) };
            let in_usdc = if one { None } else { Some(if usdc.is_some() { free(usdc) } else { l.usdc_free.unwrap_or(0.0) }) };
            l.balance(ms, num(w, "totalEquity"), margin, available, in_usdc);
        }
        let owned = coins.iter().map(|c| {
            let (asset, amount) = (at(c, "coin").text(), num(c, "walletBalance"));
            let held = if matches!(asset, "USDT" | "USDC") { work(c) } else { 0.0 };
            Holding { asset: asset.into(), amount, available: amount - num(c, "locked") - held, value: num(c, "usdValue") }
        });
        l.own(ms, owned.collect(), whole);
    }

    fn held(&self, l: &mut Ledger, ms: &Markets, x: &Json) -> Option<(Name, Held)> {
        let m = ms.symbol(at(x, "symbol").text(), false)?;
        if !matches!(at(x, "category").text(), "" | "linear") {
            return None;
        }
        let key: Name = format!("{}:{}", m.symbol, at(x, "positionIdx").text()).into();
        let size = num(x, "size") * if at(x, "side").text() == "Sell" { -1.0 } else { 1.0 };
        let (pnl, margin, leverage, cross) = (num(x, "unrealisedPnl"), num(x, "positionIM"), num(x, "leverage"), !self.0.isolated.get());
        if leverage > 0.0 {
            l.set_up.set(&m.symbol, (leverage, cross));
        }
        let entry = if *at(x, "avgPrice") == NULL { num(x, "entryPrice") } else { num(x, "avgPrice") };
        let worth = size.abs() * num(x, "markPrice");
        let p = Held {
            coin: m.coin.clone(),
            size,
            entry,
            value: if some(worth) { worth } else { num(x, "positionValue") },
            pnl,
            roe: if margin > 0.0 { pnl / margin } else { 0.0 },
            liquidation: Some(num(x, "liqPrice")).filter(|v| some(*v)),
            leverage,
            cross,
            margin,
            funding: l.positions.get(&key).map_or(0.0, |p| p.funding),
            maint: Some(num(x, "positionMM") / num(x, "positionValue")).filter(|v| some(*v) && v.is_finite()),
        };
        Some((key, p))
    }

    /// Renewed on Bybit, a key bound to no IP address stays the same and lasts 90 days more: its day, once a session.
    fn read_expiry(&self, a: &Account) {
        if !some(a.until.get()) || self.0.dated.replace(true) {
            return;
        }
        let me = self.clone();
        a.go(|a| async move {
            let got = get(&a, "/v5/user/query-api", query()).await;
            let r = got.read();
            if r.no.is_some() {
                return me.0.dated.set(false);
            }
            let until = iso(at(r.result(), "expiredAt").text()).filter(|t| *t > a.now()).unwrap_or(0.0);
            a.hub.run.act(Act::Expires { account: a.id.clone(), until });
        });
    }

    /// The open orders of one kind, every page of them, or why not.
    async fn read_open(&self, a: &Account, kind: MarketKind) -> (No, Vec<Told>) {
        let q = match kind {
            MarketKind::Spot => query().with("category", "spot"),
            MarketKind::Perp => query().with("category", "linear").with("settleCoin", "USDT"),
            MarketKind::Usdc => query().with("category", "linear").with("settleCoin", "USDC"),
        };
        let mut list = Vec::new();
        let no = pages(a, "/v5/order/realtime", q, 10, |o| list.extend(self.told(&a.hub.markets.borrow(), o, kind == MarketKind::Spot))).await;
        (no, list)
    }

    /// The latest fills. Only Bybit's log says what a close made, a trade at a time.
    async fn read_fills(&self, a: &Account) {
        let q = |category: &str| query().with("category", category).with("limit", "100");
        let log = query().with("accountType", "UNIFIED").with("category", "linear").with("type", "TRADE").with("limit", "50");
        let works: Vec<Soon<Got>> = vec![Box::pin(get(a, "/v5/execution/list", q("linear"))), Box::pin(get(a, "/v5/execution/list", q("spot"))), Box::pin(get(a, "/v5/account/transaction-log", log))];
        let got = all(works).await;
        let read: Vec<Said> = got.iter().map(Got::read).collect();
        if read.iter().any(|r| r.no.is_some()) {
            a.unread();
        }
        let made = |f: &Json| read[2].list().iter().rfind(|x| at(x, "tradeId").text() == at(f, "execId").text()).map(|x| num(x, "cashFlow"));
        a.keep(|l, ms| {
            let mut list: Vec<Fill> = read[0].list().iter().filter_map(|f| fill(l, ms, f, false, made(f))).collect();
            list.extend(read[1].list().iter().filter_map(|f| fill(l, ms, f, true, None)));
            tradoor_core::sort::insertion_sort_by(&mut list, |x, y| x.time < y.time);
            l.filled(list);
        });
    }

    /// An order as Bybit tells of it.
    fn told(&self, ms: &Markets, o: &Json, spot: bool) -> Option<Told> {
        let m = ms.symbol(at(o, "symbol").text(), spot)?;
        let text = |k: &str| at(o, k).text();
        let status = text("orderStatus");
        // Between its trigger and its place in the book: the next message says where it went.
        if status == "Triggered" {
            return None;
        }
        let id: Name = text("orderId").into();
        let buy = text("side") == "Buy";
        let open = matches!(status, "Created" | "New" | "PartiallyFilled" | "Untriggered");
        let (size, filled) = (num(o, "qty"), num(o, "cumExecQty"));
        let kind = text("stopOrderType");
        let part = kind.starts_with("Partial");
        let takes = kind.ends_with("TakeProfit");
        let exit = matches!(kind.strip_prefix("Partial").unwrap_or(kind), "TakeProfit" | "StopLoss");
        let trigger = num(o, "triggerPrice");
        let waiting = trigger > 0.0 && (!open || status == "Untriggered");
        let way = num(o, "triggerDirection");
        let rises = way == 1.0 || (!some(way) && takes != buy);
        let tp = if exit { takes } else { rises != buy };
        let cloid = Some(text("orderLinkId")).filter(|c| !c.is_empty());
        let market = text("orderType") == "Market" || cloid.is_some_and(is_market_id);
        let whole = exit && !part && text("tpslMode") != "Partial";
        if spot && waiting {
            let filter = if kind == "Stop" { "StopOrder" } else if kind.starts_with("Oco") || kind.starts_with("Bidirectional") { kind } else { "tpslOrder" };
            self.0.filters.borrow_mut().set(&id, filter.into());
        }
        let reject = text("rejectReason");
        let why = if open || status == "Filled" || quiet(text("cancelType")) {
            None
        } else if let Some(why) = ending(reject).or_else(|| ending(text("cancelType"))) {
            Some(why.into())
        } else if status == "Rejected" {
            Some(format!("no reason given ({reject})"))
        } else {
            (text("timeInForce") == "IOC" && filled < size).then(|| "what did not fill at once was cancelled".into())
        };
        let order = Order {
            coin: m.coin.clone(),
            oid: 0,
            cloid: cloid.map(Into::into),
            buy,
            price: if market { 0.0 } else { num(o, "price") },
            size: left(size, filled, m.grid.sz_decimals),
            whole: size,
            kind: match (kind == "TrailingStop", waiting, tp, market) {
                (true, ..) => "Trailing Stop",
                (_, true, true, true) => "Take Profit Market",
                (_, true, true, false) => "Take Profit Limit",
                (_, true, false, true) => "Stop Market",
                (_, true, false, false) => "Stop Limit",
                (_, false, _, true) => "Market",
                (_, false, _, false) => "Limit",
            },
            trigger: waiting.then_some(trigger),
            condition: if waiting { waits(rises, trigger) } else { String::new() },
            reduce_only: !spot && (at(o, "reduceOnly").yes() || at(o, "closeOnTrigger").yes() || exit),
            of_position: whole && waiting,
            tif: if market { None } else { tif_out(text("timeInForce")) },
            time: num(o, "createdTime"),
        };
        let status: Name = match status {
            "Filled" if waiting => "triggered".into(),
            "Filled" => "filled".into(),
            "Rejected" => "rejected".into(),
            "Deactivated" | "Cancelled" | "PartiallyFilledCanceled" => "canceled".into(),
            other => other.to_ascii_lowercase().into(),
        };
        Some(Told { id, open, past: Past { order, status, at: num(o, "updatedTime") }, why, avg: num(o, "avgPrice") })
    }

    // ---- orders ----

    fn idx(&self, a: &Account, m: &Market, buy: bool, closing: bool) -> f64 {
        let hedge = if m.usdc() { self.0.usdc_hedge.get() } else { a.ledger.borrow().hedge };
        match (hedge, buy != closing) {
            (false, _) => 0.0,
            (true, true) => 1.0,
            (true, false) => 2.0,
        }
    }

    /// What every perpetual order says besides its price.
    fn perp(&self, a: &Account, m: &Market, buy: bool, reduce: bool) -> Row {
        let row = row().num("positionIdx", self.idx(a, m, buy, reduce));
        if reduce { row.yes("reduceOnly", true) } else { row }
    }

    /// Many of one request, all of one kind of market: ten orders a second is what Bybit takes, each of them counted.
    /// Any it had no room for goes once more.
    async fn many(&self, a: &Account, op: Op, spot: bool, rows: Vec<Row>) -> Vec<No> {
        let of = || row().text("category", category(spot));
        if let [one] = &rows[..] {
            return vec![order(a, op, false, of().with(one.clone())).await.no()];
        }
        let mut out: Vec<No> = Vec::new();
        for part in rows.chunks(BATCH) {
            let mut left: Vec<usize> = (0..part.len()).collect();
            let mut no: Vec<No> = vec![None; part.len()];
            for _ in 0..2 {
                if left.is_empty() {
                    break;
                }
                let (now, turn) = (a.now(), self.0.turn.get());
                self.0.turn.set(now.max(turn) + TURN_MS);
                if turn > now {
                    a.hub.run.sleep(turn - now).await;
                }
                let list: Vec<String> = left.iter().map(|&i| part[i].clone().end()).collect();
                let got = order(a, op, true, of().raw("request", &format!("[{}]", list.join(",")))).await;
                let r = got.read();
                let each = at(at(&r.m, "retExtInfo"), "list").list();
                let mut busy = Vec::new();
                for (n, i) in left.into_iter().enumerate() {
                    let (code, msg) = each.get(n).map_or((0.0, ""), |e| (num(e, "code"), at(e, "msg").text()));
                    no[i] = r.no.clone().or_else(|| refusal(code, msg));
                    if code == BUSY {
                        busy.push(i);
                    }
                }
                left = busy;
            }
            out.append(&mut no);
        }
        out
    }

    /// Its answer says only that it was taken: with the stream down, the lists say what became of it.
    fn see(&self, a: &Account) {
        if !self.streaming(a) {
            a.snapshot();
        }
    }

    async fn stops(&self, a: &Account, m: &Market, set: Row) -> No {
        post(a, "/v5/position/trading-stop", row().text("category", "linear").text("symbol", &m.symbol).with(set)).await.no()
    }

    /// What of the position on that side is set: all of it, or a part.
    fn on(&self, a: &Account, m: &Market, buy: bool, part: bool) -> Row {
        row().num("positionIdx", self.idx(a, m, buy, true)).text("tpslMode", if part { "Partial" } else { "Full" })
    }

    async fn drop_each(&self, a: &Account, refs: &[Ref]) -> Vec<No> {
        // A whole position's TP / SL is taken off the position, and went with one closed by now; everything else is an order.
        let exit = |r: &Ref| r.order.clone().filter(|o| o.of_position);
        let whole: Vec<(usize, Order)> = refs.iter().enumerate().filter_map(|(i, r)| Some((i, exit(r)?))).collect();
        let rest: Vec<usize> = (0..refs.len()).filter(|&i| exit(&refs[i]).is_none()).collect();
        let off = pooled(whole.len(), 5, |n| {
            let (i, o) = &whole[n];
            let m = refs[*i].m.clone();
            let set = self.on(a, &m, o.buy, false).text(if o.takes_profit() { "takeProfit" } else { "stopLoss" }, "0");
            Box::pin(async move { self.stops(a, &m, set).await.map(|no| if crate::words::says(&no, &["zero position"]) { GONE.into() } else { no }) })
        })
        .await;
        let mut out: Vec<No> = vec![None; refs.len()];
        whole.iter().zip(off).for_each(|((i, _), no)| out[*i] = no);
        if !rest.is_empty() {
            let one = |&i: &usize| {
                let r = &refs[i];
                let filter = r.id.as_ref().and_then(|id| self.0.filters.borrow().get(id).cloned());
                let row = named(r);
                if let Some(f) = filter { row.text("orderFilter", &f) } else { row }
            };
            let no = self.many(a, Op::Cancel, refs[rest[0]].m.spot(), rest.iter().map(one).collect()).await;
            rest.iter().zip(no).for_each(|(i, no)| out[*i] = no);
        }
        self.see(a);
        out
    }
}

fn fill(l: &Ledger, ms: &Markets, f: &Json, spot: bool, made: Option<f64>) -> Option<Fill> {
    let m = ms.symbol(at(f, "symbol").text(), spot)?;
    let text = |k: &str| at(f, k).text();
    // Funding is listed with the trades: not a fill.
    if !text("execType").ends_with("Trade") {
        return None;
    }
    let (buy, price) = (text("side") == "Buy", num(f, "execPrice"));
    Some(Fill {
        coin: m.coin.clone(),
        price,
        size: num(f, "execQty"),
        buy,
        time: num(f, "execTime"),
        dir: dir_of(&m.coin, buy, Some(num(f, "closedSize") > 0.0)),
        pnl: made.unwrap_or_else(|| num(f, "execPnl")),
        fee: num(f, "execFee") * l.usd_of(ms, text("feeCurrency"), &m.coin, price),
        oid: 0,
        tid: 0,
        xid: text("execId").into(),
        crossed: !at(f, "isMaker").yes(),
        cloid: Some(text("orderLinkId")).filter(|c| !c.is_empty()).map(Into::into),
        order: text("orderId").into(),
    })
}

/// One funding payment of Bybit's log: taken above zero, paid below.
fn payment(ms: &Markets, f: &Json) -> Option<Paid> {
    let m = ms.symbol(at(f, "symbol").text(), false)?;
    let amount = num(f, "funding");
    if at(f, "type").text() != "SETTLEMENT" || !some(amount) {
        return None;
    }
    let rate = if at(f, "feeRate").text().is_empty() { f64::NAN } else { num(f, "feeRate") };
    // The position after a settlement is the one before it, signed.
    Some(Paid { coin: m.coin.clone(), time: num(f, "transactionTime"), amount, rate, size: num(f, "size") })
}

impl Desk for BybitDesk {
    /// Bybit says no position's funding with it.
    fn funding_apart(&self) -> bool {
        true
    }

    // ---- its lines ----

    fn streaming(&self, a: &Account) -> bool {
        a.line(USER)
    }

    fn up(&self, a: &Account, line: usize) {
        if line == USER {
            a.down_every.set(1);
            a.up_at.set(a.now());
            a.hub.run.act(Act::Tell { account: a.id.clone(), line, text: r#"{"op":"subscribe","args":["order","execution","position","wallet"]}"#.into() });
            a.snapshot();
        }
    }

    fn down(&self, a: &Account, line: usize, why: &str, first: bool) {
        if line == USER {
            a.down_every.set(if key_refused(why) { 12 } else { 1 });
            if first {
                a.complain(why, f64::INFINITY);
            }
            a.snapshot();
        }
    }

    fn heard(&self, a: &Account, _line: usize, m: &Json) {
        let list = at(m, "data").list();
        let ours = |x: &&Json| matches!(at(x, "category").text(), "linear" | "spot");
        let spot = |x: &Json| at(x, "category").text() == "spot";
        match at(m, "topic").text() {
            "order" => a.keep(|l, ms| l.tell(list.iter().filter(ours).filter_map(|o| self.told(ms, o, spot(o))).collect(), None)),
            "execution" => {
                a.keep(|l, ms| {
                    let fills = list.iter().filter(ours).filter_map(|f| fill(l, ms, f, spot(f), None)).collect();
                    l.filled(fills);
                });
                a.refresh();
            }
            "position" => {
                a.keep(|l, ms| {
                    let held = list.iter().filter_map(|x| self.held(l, ms, x)).collect();
                    l.hold(ms, held, None);
                });
                a.refresh();
            }
            "wallet" => {
                if let Some(w) = list.first() {
                    a.keep(|l, ms| self.wallet(l, ms, w, None));
                }
            }
            _ => {}
        }
    }

    // ---- read ----

    fn read_account<'a>(&'a self, a: &'a Account) -> Soon<'a, bool> {
        Box::pin(async {
            let no = self.read_figures(a, false).await;
            a.read_paid();
            no.is_none()
        })
    }

    fn read_all<'a>(&'a self, a: &'a Account) -> Soon<'a, bool> {
        Box::pin(async {
            self.read_expiry(a);
            let asked = a.keep(|l, _| l.asking());
            let got = get(a, "/v5/account/info", query()).await;
            let info = got.read();
            match &info.no {
                Some(no) => a.complain(no, f64::INFINITY),
                None => self.0.isolated.set(at(info.result(), "marginMode").text() == "ISOLATED_MARGIN"),
            }
            let kinds = [MarketKind::Perp, MarketKind::Usdc, MarketKind::Spot];
            let mut works: Vec<Soon<(No, Vec<Told>)>> = vec![Box::pin(async { (self.read_figures(a, true).await, Vec::new()) })];
            works.extend(kinds.map(|k| Box::pin(self.read_open(a, k)) as Soon<_>));
            let (no, lists): (Vec<No>, Vec<Vec<Told>>) = all(works).await.into_iter().unzip();
            let why = no[0].clone().or_else(|| no[1].clone());
            if let Some(why) = &why {
                a.complain(why, f64::INFINITY);
            }
            a.keep(|l, ms| {
                for ((kind, list), no) in kinds.into_iter().zip(lists.into_iter().skip(1)).zip(&no[1..]) {
                    let spot = kind == MarketKind::Spot;
                    if no.is_none() && !(spot && ms.spot_by_symbol.is_empty()) {
                        l.tell(list, Some(Whole { of: &|o| kind_of(&o.coin) == kind, asked }));
                        l.spot_known |= spot;
                    }
                }
            });
            if no[2].is_some() && self.uses_usdc(a) {
                a.ledger.borrow_mut().usdc_unread = true;
            }
            if a.ledger.borrow().usdc_unread || no[3].is_some() {
                a.unread();
            }
            let me = self.clone();
            a.go(|a| async move {
                me.read_fills(&a).await;
                a.read_paid();
            });
            why.is_none()
        })
    }

    /// Bybit answers for one coin even with no position open.
    fn read_set_up(&self, a: &Account, m: Rc<Market>) {
        let me = self.clone();
        a.go(|a| async move {
            let got = get(&a, "/v5/position/list", query().with("category", "linear").with("symbol", &m.symbol)).await;
            let r = got.read();
            let Some(x) = r.list().first().filter(|_| r.no.is_none()) else { return };
            // Hedge mode lists both sides, held or not.
            let both = two_way(r.list());
            a.keep(|l, ms| {
                if l.positions.values().all(|p| is_usdc(&p.coin) != m.usdc()) {
                    if m.usdc() { me.0.usdc_hedge.set(both) } else { l.set_hedge(both) }
                }
                l.set_to(&m, num(x, "leverage"), !me.0.isolated.get());
                l.room(ms, true);
            });
            a.changed();
        });
    }

    // ---- orders ----

    fn send<'a>(&'a self, a: &'a Account, asks: &'a [Ask]) -> Soon<'a, Vec<No>> {
        Box::pin(async move {
            let one = |k: &Ask| {
                let mut r = row()
                    .text("symbol", &k.m.symbol)
                    .text("side", side(k.buy))
                    .text("orderType", "Limit")
                    .text("qty", &k.m.grid.qty(k.size))
                    .text("price", &k.m.grid.px(k.price))
                    .text("timeInForce", tif_in(k.tif))
                    .text("orderLinkId", &k.id);
                r = if k.m.spot() { r.num("isLeverage", 0.0) } else { r.with(self.perp(a, &k.m, k.buy, k.reduce_only)) };
                for (tp, price) in [(true, k.tp), (false, k.sl)] {
                    if some(price) {
                        r = r.with(leg(&k.m, tp, price));
                    }
                }
                if some(k.tp) || some(k.sl) { r.text("tpslMode", "Full") } else { r }
            };
            let no = self.many(a, Op::Create, asks[0].m.spot(), asks.iter().map(one).collect()).await;
            self.see(a);
            no.into_iter().zip(asks).map(|(x, k)| if x.as_deref() == Some(NOT_ALLOWED) && k.m.usdc() { Some(NO_USDC.into()) } else { x }).collect()
        })
    }

    fn send_stop<'a>(&'a self, a: &'a Account, k: StopAsk) -> Soon<'a, No> {
        Box::pin(async move {
            let g = &k.m.grid;
            let mut r = row().text("category", "linear").text("symbol", &k.m.symbol).text("side", side(k.buy)).text("orderType", if k.limit { "Limit" } else { "Market" }).text("qty", &g.qty(k.size));
            if k.limit {
                r = r.text("price", &g.px(k.price)).text("timeInForce", "GTC");
            }
            r = r.text("triggerPrice", &g.px(k.trigger)).num("triggerDirection", if k.rise { 1.0 } else { 2.0 }).text("triggerBy", "LastPrice").text("orderLinkId", &k.id);
            let no = order(a, Op::Create, false, r.with(self.perp(a, &k.m, k.buy, k.reduce_only))).await.no();
            self.see(a);
            no
        })
    }

    fn amend<'a>(&'a self, a: &'a Account, r: Ref, price: f64, _size: f64, _buy: bool) -> Soon<'a, No> {
        Box::pin(async move {
            let set = row().text("category", category(r.m.spot())).with(named(&r)).text("price", &r.m.grid.px(price));
            order(a, Op::Amend, false, set).await.no()
        })
    }

    fn take_off<'a>(&'a self, a: &'a Account, refs: &'a [Ref]) -> Soon<'a, Vec<No>> {
        Box::pin(self.drop_each(a, refs))
    }

    /// Ten a second is Bybit's most by themselves, and the positions wait for them: forty took four seconds. All at once
    /// is one request.
    fn sweep<'a>(&'a self, a: &'a Account, refs: Vec<Ref>) -> Soon<'a, Vec<No>> {
        Box::pin(async move {
            let mut swept = vec![false; refs.len()];
            for kind in [MarketKind::Perp, MarketKind::Usdc, MarketKind::Spot] {
                let plain: Vec<usize> = refs.iter().enumerate().filter(|(_, r)| kind_of(&r.m.coin) == kind && r.order.as_ref().is_some_and(|o| o.trigger.is_none())).map(|(i, _)| i).collect();
                if plain.len() <= BATCH {
                    continue;
                }
                let of = match kind {
                    MarketKind::Spot => row().text("category", "spot"),
                    MarketKind::Usdc => row().text("category", "linear").text("settleCoin", "USDC"),
                    MarketKind::Perp => row().text("category", "linear").text("settleCoin", "USDT"),
                };
                let got = post(a, "/v5/order/cancel-all", of.text("orderFilter", "Order")).await;
                let r = got.read();
                if r.no.is_none() && at(r.result(), "success").text() != "0" {
                    plain.iter().for_each(|&i| swept[i] = true);
                }
            }
            let rest: Vec<Ref> = refs.into_iter().zip(&swept).filter(|(_, done)| !**done).map(|(r, _)| r).collect();
            if rest.is_empty() { Vec::new() } else { a.drop_all(rest).await }
        })
    }

    fn move_trigger<'a>(&'a self, a: &'a Account, r: Ref, trigger: f64) -> Soon<'a, No> {
        Box::pin(async move {
            let (o, m) = (r.order.as_ref()?, &r.m);
            if o.kind == "Trailing Stop" {
                return Some("A trailing stop follows the price by itself: tradoor does not move it".into());
            }
            if o.of_position {
                return self.stops(a, m, self.on(a, m, o.buy, false).with(leg(m, o.takes_profit(), trigger))).await;
            }
            let mut set = row().text("category", "linear").with(named(&r)).text("triggerPrice", &m.grid.px(trigger));
            if o.price > 0.0 {
                set = set.text("price", &m.grid.px(o.price + (trigger - o.trigger.unwrap_or(trigger))));
            }
            order(a, Op::Amend, false, set).await.no()
        })
    }

    fn set_exits<'a>(&'a self, a: &'a Account, m: Rc<Market>, p: Held, tp: Option<f64>, sl: Option<f64>, there: Legs) -> Soon<'a, No> {
        Box::pin(async move {
            let mut set = self.on(a, &m, p.size < 0.0, false);
            for (is_tp, price) in [(true, tp), (false, sl)] {
                if let Some(price) = price {
                    set = set.with(leg(&m, is_tp, price));
                }
            }
            let no = self.stops(a, &m, set).await;
            if no.is_some() {
                return no;
            }
            // The whole position's is changed where it is; a part that had come to be all of it goes.
            let old: Vec<Leg> = [there.tp.filter(|_| tp.is_some()), there.sl.filter(|_| sl.is_some())].into_iter().flatten().filter(|l| !l.order.of_position).collect();
            if old.is_empty() { None } else { a.stand_in(&m, old).await }
        })
    }

    fn add_exit<'a>(&'a self, a: &'a Account, m: Rc<Market>, p: Held, tp: bool, price: f64, size: f64) -> Soon<'a, No> {
        Box::pin(async move {
            let (qty, kind) = if tp { ("tpSize", "tpOrderType") } else { ("slSize", "slOrderType") };
            let set = self.on(a, &m, p.size < 0.0, true).with(leg(&m, tp, price)).text(qty, &m.grid.qty(size)).text(kind, "Market");
            self.stops(a, &m, set).await
        })
    }

    fn set_leverage<'a>(&'a self, a: &'a Account, m: Rc<Market>, leverage: f64, cross: bool) -> Soon<'a, No> {
        Box::pin(async move {
            if cross == self.0.isolated.get() {
                let is = if cross { "isolated" } else { "cross" };
                return Some(format!("Bybit sets cross or isolated for the whole account, not for one coin: this one is {is}. Change it on Bybit, under margin mode"));
            }
            let l = print(leverage);
            post(a, "/v5/position/set-leverage", row().text("category", "linear").text("symbol", &m.symbol).text("buyLeverage", &l).text("sellLeverage", &l)).await.no()
        })
    }

    fn add_margin<'a>(&'a self, a: &'a Account, m: Rc<Market>, p: Held, usd: f64) -> Soon<'a, No> {
        Box::pin(async move {
            let set = row().text("category", "linear").text("symbol", &m.symbol).text("margin", &fixed(usd, 2)).num("positionIdx", self.idx(a, &m, p.size < 0.0, true));
            post(a, "/v5/position/add-margin", set).await.no()
        })
    }

    fn wrong_mode(&self, no: &str) -> bool {
        crate::words::says(no, &["position idx not match"])
    }

    fn other_mode(&self, a: &Account, asks: &[Ask]) {
        if asks.iter().any(|k| k.m.usdc()) {
            self.0.usdc_hedge.set(!self.0.usdc_hedge.get());
        }
        if asks.iter().any(|k| !k.m.usdc()) {
            a.keep(|l, _| l.set_hedge(!l.hedge));
        }
    }

    // ---- what is over ----

    fn look_up<'a>(&'a self, a: &'a Account, m: Rc<Market>, cid: Name) -> Soon<'a, Result<Option<Told>, String>> {
        Box::pin(async move {
            // The first has those open and the latest of those over, the second the rest.
            for path in ["/v5/order/realtime", "/v5/order/history"] {
                let got = get(a, path, query().with("category", category(m.spot())).with("symbol", &m.symbol).with("orderLinkId", &cid)).await;
                let r = got.read();
                if let Some(no) = r.no {
                    return Err(no);
                }
                if let Some(t) = r.list().first().and_then(|o| self.told(&a.hub.markets.borrow(), o, m.spot())) {
                    return Ok(Some(t));
                }
            }
            Ok(None)
        })
    }

    fn past<'a>(&'a self, a: &'a Account) -> Soon<'a, Vec<Past>> {
        Box::pin(async {
            let of = |spot: bool| -> Soon<'_, Got> { Box::pin(get(a, "/v5/order/history", query().with("category", category(spot)).with("limit", "50"))) };
            let got = all(vec![of(false), of(true)]).await;
            a.keep(|l, ms| {
                let mut out = Vec::new();
                for (r, spot) in got.iter().map(Got::read).zip([false, true]) {
                    for mut t in r.list().iter().filter(|_| r.no.is_none()).filter_map(|o| self.told(ms, o, spot)).filter(|t| !t.open) {
                        t.past.order.oid = l.id_of(&t.id);
                        out.push(t.past);
                    }
                }
                out
            })
        })
    }

    fn funding<'a>(&'a self, a: &'a Account, since: f64) -> Soon<'a, Result<Vec<Paid>, String>> {
        Box::pin(async move {
            // Bybit lists a week at most at a time.
            let now = a.now();
            let weeks = ((now - since) / WEEK_MS).ceil().clamp(0.0, 60.0) as usize;
            let lists = pooled(weeks, 4, |i| {
                Box::pin(async move {
                    let end = now - i as f64 * WEEK_MS;
                    let start = (end - WEEK_MS + 1.0).max(since);
                    let q = query().with("accountType", "UNIFIED").with("category", "linear").with("type", "SETTLEMENT").with("startTime", &print(start)).with("endTime", &print(end));
                    let mut list = Vec::new();
                    match pages(a, "/v5/account/transaction-log", q, 20, |f| list.extend(payment(&a.hub.markets.borrow(), f))).await {
                        Some(no) => Err(no),
                        None => Ok(list),
                    }
                })
            })
            .await;
            let mut out: Vec<Paid> = Vec::new();
            for list in lists {
                out.extend(list?);
            }
            tradoor_core::sort::insertion_sort_by(&mut out, |x, y| x.time > y.time);
            Ok(out)
        })
    }

    #[cfg(feature = "checks")]
    fn poke(&self, what: &str, v: &Json) {
        if what == "isolated" {
            self.0.isolated.set(v.yes());
        }
    }
}
