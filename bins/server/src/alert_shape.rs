// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

//! What an alert on a drawing watches: a level, a slanted line, or the band
//! between two edges, slanted or not. The page follows the same arithmetic
//! (`web/src/lib/alert-rules.ts`).
//!
//! A drawing is watched past its own ends: a zone drawn over last week's bars
//! is for the day the price comes back to it, and a trendline for where it
//! points.

use tradoor_core::format::{format_price, price_precision};

use crate::drawings::Point;

/// The conditions a level or a line takes, and those a band does.
pub const LEVEL: [&str; 5] = ["crossing", "crossing_up", "crossing_down", "greater", "less"];
pub const BAND: [&str; 6] = ["entering", "exiting", "inside", "outside", "greater", "less"];

/// A drawing as an alert watches it: see the columns in V84.
#[derive(Clone, Debug, PartialEq)]
pub struct Shape {
    pub price: f64,
    pub price2: Option<f64>,
    pub line: Option<Vec<f64>>,
}

impl Shape {
    pub fn conditions(&self) -> &'static [&'static str] {
        if self.price2.is_some() { &BAND } else { &LEVEL }
    }
}

/// What a drawing of `kind` gives an alert to watch. `log`: it was set on a log scale, where a straight line is another.
pub fn of_drawing(kind: &str, points: &[Point], log: bool) -> Result<Shape, String> {
    let above = |p: f64| if p.is_finite() && p > 0.0 { Ok(p) } else { Err("the drawing is not at a price above zero".to_string()) };
    let (first, second) = (points.first().ok_or("the drawing has no points")?, points.get(1));
    match (kind, second) {
        ("horizontal" | "ray" | "cross", _) => Ok(Shape { price: above(first.price)?, price2: None, line: None }),
        ("rect", Some(b)) => {
            let (lo, hi) = (above(first.price.min(b.price))?, above(first.price.max(b.price))?);
            Ok(Shape { price: lo, price2: Some(hi), line: None })
        }
        ("trendline" | "channel", Some(b)) => {
            let (from, to) = if first.time <= b.time { (first, b) } else { (b, first) };
            (above(from.price)?, above(to.price)?);
            if to.time - from.time < 1.0 {
                return Err("a line straight up has no price to watch".into());
            }
            let line = vec![from.time, from.price, to.time, to.price, f64::from(u8::from(log))];
            if kind == "trendline" {
                return Ok(Shape { price: to.price, price2: None, line: Some(line) });
            }
            // The other side goes through the third point, as far off as it is there: so many dollars, or so many times on a log scale.
            let c = points.get(2).ok_or("the channel has no other side")?;
            let on = at(&line, c.time);
            let (c, on) = (above(c.price)?, above(on)?);
            let other = |p: f64| if log { p * c / on } else { p + c - on };
            let (to_other, from_other) = (other(to.price), other(from.price));
            if other(on) < on {
                let under = vec![from.time, from_other, to.time, to_other, line[4]];
                return Ok(Shape { price: above(to_other)?, price2: Some(to.price), line: Some(under) });
            }
            Ok(Shape { price: to.price, price2: Some(to_other), line: Some(line) })
        }
        _ => Err(format!("a {kind} drawing has no price to watch")),
    }
}

/// A slanted line's price at a time.
fn at(line: &[f64], time: f64) -> f64 {
    let &[t1, p1, t2, p2, log] = line else { return f64::NAN };
    let share = (time - t1) / (t2 - t1);
    if log > 0.0 { p1 * (p2 / p1).powf(share) } else { p1 + (p2 - p1) * share }
}

/// The edges an alert watches at a time, lower and upper: one and the same for a level or a line.
pub fn edges(price: f64, price2: Option<f64>, line: Option<&[f64]>, time: i64) -> (f64, f64) {
    let Some(line) = line else { return (price, price2.unwrap_or(price)) };
    let low = at(line, time as f64);
    let high = match price2 {
        None => low,
        Some(p) if line.get(4).is_some_and(|l| *l > 0.0) => low * p / price,
        Some(p) => low + p - price,
    };
    (low, high)
}

/// What the condition is on, as a message says it: `75000`, `63000 – 65000`, `Trendline`, `Channel`.
pub fn named(price: f64, price2: Option<f64>, slanted: bool, value: f64) -> String {
    let digits = Some(price_precision([price, price2.unwrap_or(price), value]));
    match (slanted, price2) {
        (true, None) => "Trendline".into(),
        (true, Some(_)) => "Channel".into(),
        (false, None) => format_price(price, digits),
        (false, Some(high)) => format!("{} – {}", format_price(price, digits), format_price(high, digits)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn points(list: &[(f64, f64)]) -> Vec<Point> {
        list.iter().map(|&(time, price)| Point { time, price }).collect()
    }

    #[test]
    fn a_level_and_a_zone_are_their_prices_whichever_corner_came_first() {
        assert_eq!(of_drawing("horizontal", &points(&[(5.0, 100.0)]), true).unwrap(), Shape { price: 100.0, price2: None, line: None });
        let zone = of_drawing("rect", &points(&[(9.0, 120.0), (5.0, 100.0)]), false).unwrap();
        assert_eq!(zone, Shape { price: 100.0, price2: Some(120.0), line: None });
        assert_eq!(edges(zone.price, zone.price2, None, 1), (100.0, 120.0));
        assert_eq!((zone.conditions(), of_drawing("ray", &points(&[(5.0, 1.0)]), false).unwrap().conditions()), (&BAND[..], &LEVEL[..]));
    }

    #[test]
    fn a_trendline_is_read_at_the_time_and_past_its_end() {
        let t = of_drawing("trendline", &points(&[(2000.0, 120.0), (1000.0, 100.0)]), false).unwrap();
        let at = |time| edges(t.price, t.price2, t.line.as_deref(), time);
        assert_eq!((at(1000), at(1500), at(3000)), ((100.0, 100.0), (110.0, 110.0), (140.0, 140.0)), "drawn from either end");
        let l = of_drawing("trendline", &points(&[(1000.0, 100.0), (2000.0, 200.0)]), true).unwrap();
        assert_eq!(edges(l.price, l.price2, l.line.as_deref(), 3000).0, 400.0, "doubling on, where it is straight on a log scale");
        assert!(of_drawing("trendline", &points(&[(1000.0, 100.0), (1000.0, 200.0)]), false).unwrap_err().contains("straight up"));
    }

    #[test]
    fn a_channel_keeps_its_width_with_its_other_side_over_or_under() {
        let over = of_drawing("channel", &points(&[(1000.0, 100.0), (2000.0, 120.0), (1500.0, 120.0)]), false).unwrap();
        assert_eq!(edges(over.price, over.price2, over.line.as_deref(), 3000), (140.0, 150.0));
        let under = of_drawing("channel", &points(&[(1000.0, 100.0), (2000.0, 120.0), (1500.0, 100.0)]), false).unwrap();
        assert_eq!(edges(under.price, under.price2, under.line.as_deref(), 3000), (130.0, 140.0));
        let log = of_drawing("channel", &points(&[(1000.0, 100.0), (2000.0, 200.0), (1000.0, 150.0)]), true).unwrap();
        assert_eq!(edges(log.price, log.price2, log.line.as_deref(), 3000), (400.0, 600.0), "as many times as wide on a log scale");
    }

    #[test]
    fn a_drawing_without_a_price_to_watch_is_refused() {
        for kind in ["vertical", "text", "emoji", "brush"] {
            assert!(of_drawing(kind, &points(&[(1.0, 1.0), (2.0, 2.0)]), false).is_err(), "{kind}");
        }
        assert!(of_drawing("rect", &points(&[(1.0, -5.0), (2.0, 2.0)]), false).is_err());
    }

    #[test]
    fn a_message_names_the_level_the_zone_or_the_line() {
        assert_eq!(named(75_000.0, None, false, 75_001.5), "75,000.00");
        assert_eq!(named(63_000.0, Some(65_000.5), false, 63_100.0), "63,000.00 – 65,000.50");
        assert_eq!((named(1.0, None, true, 1.0), named(1.0, Some(2.0), true, 1.0)), ("Trendline".into(), "Channel".into()));
    }
}
