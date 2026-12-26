//! A position at the price now, and the middle of a book.

use crate::figures::some;

/// The best prices of a market.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Best {
    pub bid: f64,
    pub ask: f64,
}

impl Best {
    /// Both sides are there.
    pub fn whole(&self) -> bool {
        self.bid > 0.0 && self.ask > 0.0
    }
}

/// The middle of a book's best prices, or the one side there is.
pub fn mid_of(b: Option<Best>) -> f64 {
    match b {
        None => 0.0,
        Some(b) if b.whole() => (b.bid + b.ask) / 2.0,
        Some(b) => if some(b.bid) { b.bid } else { b.ask },
    }
}

/// What of a position moves with the price.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Worth {
    pub pnl: f64,
    pub roe: f64,
    pub value: f64,
}

/// A position worth what it is at `price`, or none where the price is the one it is at already. Any move counts: a
/// small position's PnL moves by less than a cent a tick, and its row's mark is worked back from it.
pub fn reprice(size: f64, entry: f64, margin: f64, now: Worth, price: f64) -> Option<Worth> {
    if !(price > 0.0) || !(entry > 0.0) || !some(size) || (price - (entry + now.pnl / size)).abs() < price * 1e-9 {
        return None;
    }
    let pnl = (price - entry) * size;
    Some(Worth { pnl, roe: if margin > 0.0 { pnl / margin } else { now.roe }, value: size.abs() * price })
}
