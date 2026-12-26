//! A market's grid: the sizes and prices an exchange takes, and an order's own
//! put on it. A size is always rounded down, never to more than was asked.

use crate::figures::{decimals_of, fixed, most, round, round_to, six, some};

/// What sizes and prices a market takes.
#[derive(Clone, Copy, Debug)]
pub struct Grid {
    /// The smallest change of a price, and of a size in coins.
    pub tick: f64,
    pub step: f64,
    pub px_decimals: i32,
    pub sz_decimals: i32,
    /// Coins in one of the exchange's units (a contract's on OKX, 1 elsewhere), and the decimals its sizes are written with.
    pub lot: f64,
    pub digits: i32,
    /// The smallest order, in coins and in USD.
    pub min_qty: f64,
    pub min_usd: f64,
}

/// The decimals a step is written with: 3 for 0.001, none for 10, 13 for one of 1e-13.
pub fn decimals(step: f64) -> i32 {
    if step > 0.0 && step < 1e-9 {
        return decimals_of(six(step));
    }
    fixed(step, 12).trim_end_matches('0').split_once('.').map_or(0, |(_, d)| d.len() as i32)
}

impl Grid {
    /// How many steps go into a size: the hair is for one that is on the grid and reads just under it (0.3 / 0.1).
    fn steps(&self, size: f64) -> f64 {
        (size / self.step + 1e-9).floor() * self.step
    }

    /// Coins on the grid: rounded down, never more than asked.
    pub fn on_step(&self, size: f64) -> f64 {
        round_to(self.steps(size), self.sz_decimals)
    }

    /// A size as the exchange takes it.
    pub fn qty(&self, size: f64) -> String {
        fixed(self.steps(size) / self.lot, self.digits)
    }

    /// A price as the exchange takes it: the nearest there is.
    pub fn px(&self, price: f64) -> String {
        fixed(round(price / self.tick) * self.tick, self.px_decimals)
    }

    /// A market order's worst price on the grid: rounded towards the book, never past the guard.
    pub fn px_within(&self, price: f64, buy: bool) -> f64 {
        let n = price / self.tick;
        round_to(if buy { (n + 1e-9).floor() } else { (n - 1e-9).ceil() } * self.tick, self.px_decimals)
    }

    /// What goes on again of an order taken off to move it, by what its cancel says had filled: 0, too little for one
    /// of its own. `size` is what was open of its `whole` when last seen.
    pub fn rest_of(&self, whole: f64, size: f64, filled: f64, price: f64) -> f64 {
        let rest = self.on_step(whole - most(if some(filled) { filled } else { 0.0 }, whole - size));
        if rest >= self.min_qty && rest * price >= self.min_usd { rest } else { 0.0 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BTC: Grid = Grid { tick: 0.1, step: 0.001, px_decimals: 1, sz_decimals: 3, lot: 1.0, digits: 3, min_qty: 0.001, min_usd: 5.0 };

    #[test]
    fn a_size_never_grows() {
        assert_eq!([BTC.qty(0.0029999), BTC.qty(0.003), BTC.qty(0.0009)], ["0.002", "0.003", "0.000"]);
        // 0.3 / 0.1 is 2.9999999999999996.
        let tenths = Grid { step: 0.1, sz_decimals: 1, digits: 1, ..BTC };
        assert_eq!((tenths.on_step(0.3), tenths.on_step(0.1 + 0.2)), (0.3, 0.3));
        // Contracts of 0.01 coins.
        assert_eq!(Grid { lot: 0.01, digits: 1, ..BTC }.qty(0.0259), "2.5");
    }

    #[test]
    fn a_market_orders_worst_price_stays_inside_the_guard() {
        assert_eq!((BTC.px_within(100.19, true), BTC.px_within(100.11, false)), (100.1, 100.2));
        assert_eq!(BTC.px(100.15), "100.2");
    }

    #[test]
    fn what_goes_on_again_leaves_out_what_filled() {
        assert_eq!(BTC.rest_of(0.01, 0.01, 0.004, 50_000.0), 0.006);
        // Seen to have filled more than the cancel says.
        assert_eq!(BTC.rest_of(0.01, 0.003, 0.004, 50_000.0), 0.003);
        assert_eq!((BTC.rest_of(0.01, 0.01, 0.01, 50_000.0), BTC.rest_of(0.01, 0.01, 0.009, 100.0)), (0.0, 0.0));
    }

    #[test]
    fn the_decimals_of_a_step() {
        assert_eq!([0.001, 10.0, 0.5, 1.0, 1e-13, 6.15e-10].map(decimals), [3, 0, 1, 0, 13, 12]);
    }
}
