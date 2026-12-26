//! Bybit, over its v5 API: a unified account's perpetuals and its spot, one
//! wallet under both. This is its public side; an account's is in `desk.rs`.

mod desk;
mod words;

use std::cell::Cell;
use std::rc::Rc;

use crate::account::Desk;
use crate::grid::{decimals, Grid};
use crate::hub::{Exchange, Hub};
use crate::json::{Json, Query};
use crate::kinds::{spot_pair, usdc_perp, Candle, Market};
use crate::price::Best;
use crate::run::Soon;
use words::answer;

pub struct Bybit;

const NULL: Json = Json::Null;

/// A field, or null: what an exchange leaves out reads as nothing.
fn at<'a, 'j>(j: &'j Json<'a>, key: &str) -> &'j Json<'a> {
    j.get(key).unwrap_or(&NULL)
}

fn num(j: &Json, key: &str) -> f64 {
    at(j, key).num()
}

fn category(spot: bool) -> &'static str {
    if spot { "spot" } else { "linear" }
}

/// What an answer lists, or its refusal in words.
fn listed<'a>(text: &'a str) -> Result<Vec<Json<'a>>, String> {
    let Some(m) = Json::read(text) else { return Err("Bybit answered what is no answer".into()) };
    if let Some(no) = answer(&m) {
        return Err(no);
    }
    Ok(at(at(&m, "result"), "list").list().to_vec())
}

fn market(s: &Json, spot: bool) -> Option<Market> {
    let (quote, base) = (at(s, "quoteCoin").text(), at(s, "baseCoin").text());
    let usdc = !spot && quote == "USDC";
    if (quote != "USDT" && !usdc) || at(s, "status").text() != "Trading" || (!spot && at(s, "contractType").text() != "LinearPerpetual") {
        return None;
    }
    let lot = at(s, "lotSizeFilter");
    let tick = num(at(s, "priceFilter"), "tickSize");
    let step = num(lot, if spot { "basePrecision" } else { "qtyStep" });
    if !(tick > 0.0 && step > 0.0) {
        return None;
    }
    let or = |v: f64, other: f64| if v > 0.0 { v } else { other };
    let sz_decimals = decimals(step);
    Some(Market {
        coin: if spot { spot_pair(base) } else if usdc { usdc_perp(base) } else { base.into() },
        symbol: at(s, "symbol").text().into(),
        grid: Grid {
            tick,
            step,
            px_decimals: decimals(tick),
            sz_decimals,
            lot: 1.0,
            digits: sz_decimals,
            min_qty: num(lot, "minOrderQty"),
            min_usd: or(num(lot, if spot { "minOrderAmt" } else { "minNotionalValue" }), 5.0),
        },
        max_leverage: Cell::new(if spot { 1.0 } else { or(num(at(s, "leverageFilter"), "maxLeverage"), 1.0) }),
        band: num(at(s, "riskParameters"), "priceLimitRatioX"),
    })
}

fn markets(text: &str, spot: bool) -> Result<Vec<Market>, String> {
    Ok(listed(text)?.iter().filter_map(|s| market(s, spot)).collect())
}

fn of(m: &Market) -> Query {
    Query::default().with("category", category(m.spot())).with("symbol", &m.symbol)
}

impl Exchange for Bybit {
    fn id(&self) -> &'static str {
        "bybit"
    }

    fn name(&self) -> &'static str {
        "Bybit"
    }

    fn feeds(&self) -> usize {
        2
    }

    fn perps<'a>(&'a self, hub: &'a Hub) -> Soon<'a, Result<Vec<Market>, String>> {
        Box::pin(async { markets(&hub.read("/v5/market/instruments-info?category=linear&limit=1000".into()).await?, false) })
    }

    fn spots<'a>(&'a self, hub: &'a Hub) -> Soon<'a, Result<Vec<Market>, String>> {
        Box::pin(async { markets(&hub.read("/v5/market/instruments-info?category=spot".into()).await?, true) })
    }

    /// A perpetual's ticker has its best prices and its mark; spot's has neither, so its best prices are its book's top.
    fn topics(&self, m: &Market, ladder: bool) -> Vec<(usize, String)> {
        if m.spot() {
            return vec![(1, format!("orderbook.{}.{}", if ladder { 50 } else { 1 }, m.symbol))];
        }
        let mut out = vec![(0, format!("tickers.{}", m.symbol))];
        if ladder {
            out.push((0, format!("orderbook.50.{}", m.symbol)));
        }
        out
    }

    fn heard(&self, hub: &Hub, feed: usize, m: &Json) {
        let mut topic = at(m, "topic").text().split('.');
        let (what, first) = (topic.next().unwrap_or(""), topic.next().unwrap_or(""));
        let symbol = topic.next_back().unwrap_or(first);
        let spot = feed == 1;
        let Some(on) = hub.markets.borrow().symbol(symbol, spot).cloned() else { return };
        let d = at(m, "data");
        match what {
            "tickers" => {
                // After the first, only what changed.
                let (bid, ask) = (at(d, "bid1Price"), at(d, "ask1Price"));
                if !bid.text().is_empty() || !ask.text().is_empty() {
                    hub.quote(&on, bid.num(), ask.num());
                }
                hub.mark(&on, num(d, "markPrice"));
            }
            "orderbook" => {
                let (bids, asks) = (at(d, "b").list(), at(d, "a").list());
                if first == "1" {
                    let top = |side: &[Json]| side.first().and_then(|l| l.list().first()).map_or(0.0, Json::num);
                    return hub.quote(&on, top(bids), top(asks));
                }
                hub.book(&on, bids, asks, at(m, "type").text() == "snapshot");
                if spot {
                    hub.quote_book(&on);
                }
            }
            _ => {}
        }
    }

    fn best<'a>(&'a self, hub: &'a Hub, m: Rc<Market>) -> Soon<'a, Result<Best, String>> {
        Box::pin(async move {
            let text = hub.read(format!("/v5/market/tickers?{}", of(&m).end())).await?;
            let list = listed(&text)?;
            let t = list.first().unwrap_or(&NULL);
            Ok(Best { bid: num(t, "bid1Price"), ask: num(t, "ask1Price") })
        })
    }

    fn candles<'a>(&'a self, hub: &'a Hub, m: Rc<Market>, tf: String, count: usize) -> Soon<'a, Result<Vec<Candle>, String>> {
        Box::pin(async move {
            let every = match tf.as_str() {
                "1m" => "1",
                "5m" => "5",
                "15m" => "15",
                "30m" => "30",
                "1h" => "60",
                "4h" => "240",
                "1d" => "D",
                _ => return Ok(Vec::new()),
            };
            let q = of(&m).with("interval", every).with("limit", &count.min(1000).to_string()).end();
            let text = hub.read(format!("/v5/market/kline?{q}")).await?;
            Ok(listed(&text)?
                .iter()
                .map(|r| {
                    let v = |i: usize| r.list().get(i).map_or(0.0, Json::num);
                    Candle { t: v(0), o: v(1), h: v(2), l: v(3), c: v(4), usd: v(6) }
                })
                .collect())
        })
    }

    fn login_refusal(&self, code: f64, said: &str) -> String {
        words::login(code, said)
    }

    fn desk(&self) -> Box<dyn Desk> {
        Box::new(desk::BybitDesk::default())
    }

    #[cfg(feature = "checks")]
    fn listing(&self, text: &str, spot: bool) -> Vec<Market> {
        markets(text, spot).unwrap_or_default()
    }
}
