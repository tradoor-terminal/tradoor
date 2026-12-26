//! The limits every order is held to before it is signed: the exchange's
//! smallest order, and the person's own — the most one may be worth, how far
//! from the market a price may be, how far past it a market order may fill.
//!
//! Each comparison is the way round it is so that something that is no number
//! is refused, not let through.
#![allow(clippy::neg_cmp_op_on_partial_ord)]

use crate::figures::{fixed, grouped, least, most, print, round, some};
use crate::price::Best;

/// What of a market the limits ask.
#[derive(Clone, Copy, Debug)]
pub struct Market<'a> {
    pub coin: &'a str,
    pub sz_decimals: i32,
    /// The smallest order, in USD.
    pub min_usd: f64,
}

/// The person's limits.
#[derive(Clone, Copy, Debug)]
pub struct Guards {
    /// The most one order may be worth, USD; 0 for no limit.
    pub max_usd: f64,
    /// How far past the best price a limit may be, as a fraction.
    pub band: f64,
    /// A market order's worst price, as a fraction past the best.
    pub slippage: f64,
}

/// Why an order may not go, or none: its size, the exchange's smallest order, the person's limits.
pub fn guard(m: &Market, book: Option<Best>, buy: bool, size: f64, price: f64, g: &Guards, reduce_only: bool) -> Option<String> {
    if !(size > 0.0) {
        return Some(format!("Below {}'s smallest size, {}", m.coin, print(10f64.powi(-m.sz_decimals))));
    }
    if !(price > 0.0) {
        return Some("No price to order at".into());
    }
    let worth = size * price;
    if !reduce_only && worth < m.min_usd {
        return Some(format!("Worth ${}: the smallest order here is ${}", fixed(worth, 2), print(m.min_usd)));
    }
    if g.max_usd > 0.0 && worth > g.max_usd {
        return Some(format!("Worth ${}, over your limit of ${} an order", grouped(round(worth)), grouped(g.max_usd)));
    }
    let book = book.filter(Best::whole)?;
    if g.band > 0.0 {
        let far = fixed(g.band * 100.0, 1);
        if buy && price > book.ask * (1.0 + g.band) {
            return Some(format!("A buy {far}% or more over the best ask: refused by your price guard"));
        }
        if !buy && price < book.bid * (1.0 - g.band) {
            return Some(format!("A sell {far}% or more under the best bid: refused by your price guard"));
        }
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Market,
    Limit,
    Stop,
    StopLimit,
}

pub const SPOT_REDUCE: &str = "Reduce only is for perpetuals: a spot sell only ever sells what you own";

/// Why a spot market takes no such order, or none: it trades at the market and at a limit, with nothing to reduce.
pub fn spot_refusal(kind: Kind, tp: f64, sl: f64, reduce_only: bool) -> Option<&'static str> {
    if !matches!(kind, Kind::Market | Kind::Limit) {
        return Some("A spot market takes market and limit orders in tradoor for now, no stops");
    }
    if some(tp) || some(sl) {
        return Some("A spot order takes no TP / SL in tradoor yet");
    }
    reduce_only.then_some(SPOT_REDUCE)
}

/// The worst price a market order may fill at: the slippage guard past the best, 5% at most.
pub fn market_bound(buy: bool, slippage: f64, best: f64) -> f64 {
    best * (1.0 + if buy { 1.0 } else { -1.0 } * least(0.05, most(0.001, slippage)))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Exit {
    Tp,
    Sl,
}

/// A trigger's kind: a stop moves against the side it buys or sells, a take profit with it.
pub fn tpsl_of(buy: bool, trigger: f64, book: Option<Best>) -> Exit {
    let mid = book.filter(Best::whole).map_or(trigger, |b| (b.bid + b.ask) / 2.0);
    if buy == (trigger >= mid) { Exit::Sl } else { Exit::Tp }
}

/// A market trigger's worst price once it fires: 10% past its trigger.
pub fn trigger_limit(buy: bool, trigger: f64) -> f64 {
    trigger * if buy { 1.1 } else { 0.9 }
}

/// A partial exit's size: `share` of the position, no more than what the other partial exits of its kind leave,
/// rounded down by `round`. Zero where they already cover it.
pub fn partial_size(position: f64, share: f64, taken: f64, round: impl Fn(f64) -> f64) -> f64 {
    let left = most(0.0, position.abs() - taken);
    most(0.0, round(least(position.abs() * share, left)))
}

/// A closing order for less than the position: a partial take profit or stop, one of several.
pub fn is_partial(size: f64, of_the_position: bool, position: f64) -> bool {
    !of_the_position && size < position.abs() * 0.999
}

#[cfg(test)]
mod tests {
    use super::*;

    const M: Market = Market { coin: "BTC", sz_decimals: 5, min_usd: 10.0 };
    const G: Guards = Guards { max_usd: 25_000.0, band: 0.05, slippage: 0.01 };
    const BOOK: Option<Best> = Some(Best { bid: 99_990.0, ask: 100_000.0 });

    fn no(buy: bool, size: f64, price: f64, reduce: bool) -> String {
        guard(&M, BOOK, buy, size, price, &G, reduce).unwrap_or_default()
    }

    #[test]
    fn an_order_is_held_to_each_limit() {
        assert_eq!(no(true, 0.01, 100_000.0, false), "");
        assert_eq!(no(true, 0.0, 100_000.0, false), "Below BTC's smallest size, 0.00001");
        assert_eq!(no(true, 0.01, 0.0, false), "No price to order at");
        assert_eq!(no(true, 0.00005, 100_000.0, false), "Worth $5.00: the smallest order here is $10");
        assert_eq!(no(true, 0.5, 100_000.0, false), "Worth $50,000, over your limit of $25,000 an order");
        assert_eq!(no(true, 0.01, 105_001.0, false), "A buy 5.0% or more over the best ask: refused by your price guard");
        assert_eq!(no(false, 0.01, 94_990.0, false), "A sell 5.0% or more under the best bid: refused by your price guard");
        // Taking a position off may be as small as it is; the other limits hold.
        assert_eq!(no(false, 0.00005, 100_000.0, true), "");
        assert_ne!(no(false, 0.5, 100_000.0, true), "");
    }

    #[test]
    fn what_is_no_number_is_refused() {
        assert_ne!(no(true, f64::NAN, 100_000.0, false), "");
        assert_ne!(no(true, 0.01, f64::NAN, false), "");
        assert!(market_bound(true, f64::NAN, 100.0).is_nan());
    }

    #[test]
    fn a_market_order_is_bounded_whatever_the_setting() {
        assert_eq!((market_bound(true, 0.5, 100.0), market_bound(false, 0.5, 100.0)), (105.0, 95.0));
        assert!((market_bound(true, 0.0, 100.0) - 100.1).abs() < 1e-9);
    }

    #[test]
    fn a_partial_exit_takes_no_more_than_is_left() {
        assert_eq!(partial_size(-2.0, 0.5, 0.0, |x| x), 1.0);
        assert_eq!((partial_size(2.0, 0.5, 1.5, |x| x), partial_size(2.0, 0.5, 3.0, |x| x)), (0.5, 0.0));
    }
}
