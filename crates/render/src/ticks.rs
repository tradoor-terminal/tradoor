//! Where axis labels go.

use tradoor_core::format::{push_clock, push_int};
use tradoor_core::num::magnitude;
use tradoor_core::time::{civil, DAY};

use crate::scale::{PriceScale, ScaleMode};

pub fn nice_step(raw: f64) -> f64 {
    if !(raw.is_finite() && raw > 0.0) {
        return 1.0;
    }
    let pow = 10f64.powi(magnitude(raw));
    [1.0, 2.0, 2.5, 5.0, 10.0].into_iter().map(|m| m * pow).find(|s| *s >= raw * (1.0 - 1e-9)).unwrap_or(10.0 * pow)
}

/// Round numbers spaced about `gap` pixels apart. On a log axis each is a gap on from the
/// one before, by the step that suits the prices there. Never nearer than `least`, the
/// step the labels are written to: closer, one was written again and again.
pub fn price_ticks(scale: &PriceScale, gap: f64, least: f64) -> Vec<f64> {
    let (p_top, p_bottom) = (scale.price(scale.top), scale.price(scale.top + scale.height));
    let (lo, hi) = (p_bottom.min(p_top), p_bottom.max(p_top));
    let count = (scale.height / gap).floor().max(1.0);
    let mut out = Vec::new();
    match scale.mode {
        ScaleMode::Normal => {
            let step = nice_step((hi - lo) / count).max(least);
            let mut v = (lo / step).ceil() * step;
            while v <= hi && out.len() < 64 {
                out.push(if v.abs() < step * 1e-9 { 0.0 } else { v });
                v += step;
            }
        }
        ScaleMode::Log => {
            let mut v = lo.max(1e-12);
            let per = (scale.transform(hi.max(1e-12)) - scale.transform(v)) / count;
            while per > 0.0 && out.len() < 64 {
                let raw = scale.untransform(scale.transform(v) + per) - v;
                let step = nice_step(raw).max(least);
                // Three quarters of a gap will do, for a rounder number.
                v = ((if out.is_empty() { v } else { v + raw * 0.75 }) / step).ceil() * step;
                if v > hi {
                    break;
                }
                out.push(v);
            }
        }
    }
    out
}

/// Decimals a tick step needs to be told apart from its neighbours.
pub fn step_decimals(ticks: &[f64]) -> usize {
    let step = ticks.windows(2).map(|w| (w[1] - w[0]).abs()).fold(f64::INFINITY, f64::min);
    if !step.is_finite() || step <= 0.0 {
        return 2;
    }
    (-magnitude(step)).clamp(0, 8) as usize
}

/// How significant a bar boundary is: a new year outranks a new month, and so on
/// down to seconds. Labels are placed most significant first.
pub fn boundary_weight(prev: Option<i64>, t: i64) -> u8 {
    let Some(prev) = prev else { return 9 };
    let (a, b) = (civil(prev), civil(t));
    if a.year != b.year {
        9
    } else if a.month0 != b.month0 {
        8
    } else if a.day != b.day {
        7
    } else if a.hour != b.hour {
        if b.hour % 6 == 0 { 6 } else { 5 }
    } else if a.minute != b.minute {
        if b.minute % 30 == 0 {
            4
        } else if b.minute % 15 == 0 {
            3
        } else {
            2
        }
    } else if b.second % 15 == 0 {
        1
    } else {
        0
    }
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// `days`: a date with its day of the week.
pub fn tick_label(t: i64, weight: u8, days: bool) -> String {
    let c = civil(t);
    let mut out = String::new();
    match weight {
        9 => push_int(&mut out, c.year as u64, 1),
        8 => out.push_str(MONTHS[c.month0 as usize]),
        7 => {
            if days {
                out.push_str(DAYS[tradoor_core::time::weekday(t) as usize]);
                out.push(' ');
            }
            push_int(&mut out, u64::from(c.day), 1);
        }
        _ => push_clock(&mut out, &[c.hour, c.minute, c.second].map(u64::from)[..if weight > 1 { 2 } else { 3 }]),
    }
    out
}

/// The crosshair's time: minutes on intraday bars, seconds on shorter ones, the date otherwise.
pub fn crosshair_label(t: i64, bar_ms: Option<i64>, monthly: bool) -> String {
    let c = civil(t);
    let mut out = String::new();
    if !monthly {
        out.push_str(DAYS[tradoor_core::time::weekday(t) as usize]);
        out.push(' ');
        push_int(&mut out, u64::from(c.day), 2);
        out.push(' ');
    }
    out.push_str(MONTHS[c.month0 as usize]);
    out.push_str(" '");
    push_int(&mut out, c.year.rem_euclid(100) as u64, 2);
    if let Some(ms) = bar_ms.filter(|ms| *ms < DAY && !monthly) {
        out.push(' ');
        push_clock(&mut out, &[c.hour, c.minute, c.second].map(u64::from)[..if ms < 60_000 { 3 } else { 2 }]);
    }
    out
}

/// Pick labels most significant first, never closer than `gap` pixels.
pub fn pick_time_labels(candidates: &[(u8, f32, i64)], gap: f32, days: bool) -> Vec<(f32, String)> {
    let mut taken: Vec<f32> = Vec::new();
    let mut out = Vec::new();
    // Candidates stand in order along the axis, so taking each weight in turn
    // needs no sort, and there are only a few weights.
    let heaviest = candidates.iter().map(|c| c.0).max().unwrap_or(0);
    for &(weight, x, t) in (0..=heaviest).rev().flat_map(|w| candidates.iter().filter(move |c| c.0 == w)) {
        let pos = taken.partition_point(|v| *v < x);
        let clear = taken.get(pos).is_none_or(|n| n - x >= gap) && (pos == 0 || x - taken[pos - 1] >= gap);
        if clear {
            taken.insert(pos, x);
            out.push((x, tick_label(t, weight, days)));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tradoor_core::time::parse_iso;

    #[test]
    fn steps_are_round() {
        assert_eq!(nice_step(3.2), 5.0);
        assert_eq!(nice_step(0.00018), 0.0002);
        assert_eq!(nice_step(21.0), 25.0);
    }

    #[test]
    fn ticks_cover_the_visible_range() {
        let mut s = PriceScale::new(ScaleMode::Normal, 0.0, 400.0, (0.0, 0.0));
        s.fit(64_010.0, 64_950.0);
        let ticks = price_ticks(&s, 48.0, 0.0);
        assert!(ticks.len() >= 4 && ticks.len() <= 9, "{ticks:?}");
        assert!(ticks.windows(2).all(|w| w[1] > w[0]));
        // A coin of eleven decimals over two of its steps: a label a step, not one written three times.
        let mut s = PriceScale::new(ScaleMode::Normal, 0.0, 400.0, (0.0, 0.0));
        s.fit(6.13e-9, 6.15e-9);
        assert_eq!((price_ticks(&s, 48.0, 0.0).len() > 4, price_ticks(&s, 48.0, 1e-11).len() <= 3), (true, true));
        let mut l = PriceScale::new(ScaleMode::Log, 0.0, 400.0, (0.0, 0.0));
        l.fit(1.0, 100_000.0);
        assert_eq!(price_ticks(&l, 48.0, 0.0).iter().map(|v| v.round()).collect::<Vec<_>>(), [5.0, 20.0, 100.0, 500.0, 2000.0, 10_000.0, 50_000.0]);
        // A day's prices on it, all alike to two figures: as many labels as on a regular one, and as round.
        l.fit(48_600.0, 50_600.0);
        s.fit(48_600.0, 50_600.0);
        assert_eq!(price_ticks(&l, 30.0, 0.1), price_ticks(&s, 30.0, 0.1));
        // Whatever the range, never so near that they touch, nor a hole of more than three gaps.
        for (lo, hi) in [(3_000.0, 126_000.0), (0.000_012, 0.000_95), (48_900.0, 49_100.0), (0.9, 1.4), (7.0, 80.0), (1.0, 1e9)] {
            l.fit(lo, hi);
            let ys: Vec<f64> = price_ticks(&l, 30.0, 0.0).iter().map(|v| l.y(*v)).collect();
            assert!(ys.len() >= 5 && ys.windows(2).all(|w| w[0] - w[1] > 22.0 && w[0] - w[1] < 90.0), "{lo} to {hi}: {ys:?}");
            assert!(ys[0] > 310.0 && ys[ys.len() - 1] < 90.0, "to both ends: {ys:?}");
        }
        assert_eq!(step_decimals(&[0.001, 0.002]), 3);
    }

    #[test]
    fn boundaries_rank_and_labels_space_out() {
        let t = |s| parse_iso(s).unwrap();
        assert_eq!(boundary_weight(Some(t("2025-12-31T23:00Z")), t("2026-01-01")), 9);
        assert_eq!(boundary_weight(Some(t("2026-08-31T23:00Z")), t("2026-09-01")), 8);
        assert_eq!(boundary_weight(Some(t("2026-09-01T11:00Z")), t("2026-09-01T12:00Z")), 6);
        assert_eq!(boundary_weight(Some(t("2026-09-01T12:00Z")), t("2026-09-01T12:00Z") + 15_000), 1);
        assert_eq!(boundary_weight(Some(t("2026-09-01T12:00Z")), t("2026-09-01T12:00Z") + 5_000), 0);
        assert_eq!(tick_label(t("2026-09-01"), 8, true), "Sep");
        assert_eq!(tick_label(t("2026-09-01T12:00Z") + 15_000, 1, true), "12:00:15");
        let picked = pick_time_labels(&[(7, 100.0, t("2026-09-02")), (8, 120.0, t("2026-09-01")), (5, 200.0, t("2026-09-01T13:00Z"))], 60.0, false);
        assert_eq!(picked.iter().map(|p| p.1.as_str()).collect::<Vec<_>>(), ["Sep", "13:00"]);
        assert_eq!(crosshair_label(t("2026-09-14T13:05Z"), Some(60_000), false), "Mon 14 Sep '26 13:05");
        assert_eq!(crosshair_label(t("2026-09-14T13:05Z") + 7_000, Some(1_000), false), "Mon 14 Sep '26 13:05:07");
    }
}
