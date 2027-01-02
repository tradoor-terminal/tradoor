// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

//! Drawing anchors and the EMA ribbon, in data space.
//!
//! Drawings are stored in TIME and placed through the logical (bar index) axis
//! by interpolating over the candle times, which is what keeps a line drawn
//! across a weekend touching the same two wicks — a fixed bar duration cannot.

use crate::drawings::DrawingKind;
use tradoor_core::num::Within;

pub type Pt = (f32, f32);

/// Where `time` sits on the logical axis. Past either end the nearest gap is
/// extended, which is what lets a projection run beyond the last bar.
pub fn time_to_logical(times: &[f64], time: f64) -> Option<f64> {
    let n = times.len();
    match n {
        0 => return None,
        1 => return Some(0.0),
        _ => {}
    }
    let (first, last) = (times[0], times[n - 1]);
    if time <= first {
        let gap = times[1] - first;
        return Some(if gap > 0.0 { (time - first) / gap } else { 0.0 });
    }
    if time >= last {
        let gap = last - times[n - 2];
        return Some(if gap > 0.0 { (n - 1) as f64 + (time - last) / gap } else { (n - 1) as f64 });
    }
    let (mut lo, mut hi) = (0usize, n - 1);
    while hi - lo > 1 {
        let mid = (lo + hi) / 2;
        if times[mid] <= time {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    let span = times[hi] - times[lo];
    Some(if span > 0.0 { lo as f64 + (time - times[lo]) / span } else { lo as f64 })
}

pub fn logical_to_time(times: &[f64], logical: f64) -> Option<f64> {
    let n = times.len();
    match n {
        0 => return None,
        1 => return Some(times[0]),
        _ => {}
    }
    let (first, last) = (times[0], times[n - 1]);
    if logical <= 0.0 {
        return Some(first + logical * (times[1] - first));
    }
    if logical >= (n - 1) as f64 {
        return Some(last + (logical - (n - 1) as f64) * (last - times[n - 2]));
    }
    let i = logical.floor() as usize;
    Some(times[i] + (logical - i as f64) * (times[i + 1] - times[i]))
}

/// Distance to a SEGMENT: a trendline is not selectable a thousand pixels past
/// where it stops being drawn.
pub fn distance_to_segment(p: Pt, a: Pt, b: Pt) -> f32 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len_sq = dx * dx + dy * dy;
    if len_sq == 0.0 {
        return (p.0 - a.0).hypot(p.1 - a.1);
    }
    let t = (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / len_sq).within(0.0, 1.0);
    (p.0 - (a.0 + t * dx)).hypot(p.1 - (a.1 + t * dy))
}

/// From the nearest stretch of a line through these points.
pub fn polyline_distance(points: &[Pt], cursor: Pt) -> f32 {
    points.windows(2).map(|w| distance_to_segment(cursor, w[0], w[1])).fold(f32::INFINITY, f32::min)
}

/// A few pixels of slack at a ray's starting edge.
const HANDLE_SLACK: f32 = 4.0;

/// Of the kinds that are a line through their points; `drawings::distance` has the others'.
pub fn distance_to_drawing(kind: DrawingKind, points: &[Pt], cursor: Pt) -> f32 {
    let Some(&a) = points.first() else { return f32::INFINITY };
    match kind {
        DrawingKind::Horizontal => return (cursor.1 - a.1).abs(),
        DrawingKind::Ray => return if cursor.0 >= a.0 - HANDLE_SLACK { (cursor.1 - a.1).abs() } else { f32::INFINITY },
        DrawingKind::Path | DrawingKind::Brush => return polyline_distance(points, cursor),
        _ => {}
    }
    points.get(1).map_or(f32::INFINITY, |&b| distance_to_segment(cursor, a, b))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: f64 = 86_400_000.0;
    const WEEK: [f64; 7] = [0.0, DAY, 2.0 * DAY, 3.0 * DAY, 4.0 * DAY, 7.0 * DAY, 8.0 * DAY];

    #[test]
    fn time_and_logical_round_trip_across_gaps() {
        for (i, t) in WEEK.iter().enumerate() {
            assert_eq!(time_to_logical(&WEEK, *t), Some(i as f64));
        }
        assert_eq!(time_to_logical(&WEEK, 5.0 * DAY), Some(4.0 + 1.0 / 3.0), "a weekend is one bar wide");
        assert_eq!(time_to_logical(&WEEK, 10.0 * DAY), Some(8.0));
        assert_eq!(time_to_logical(&WEEK, -DAY), Some(-1.0));
        assert_eq!((time_to_logical(&[], 1.0), time_to_logical(&[5.0], 9.0), time_to_logical(&[5.0, 5.0, 5.0], 5.0)), (None, Some(0.0), Some(0.0)));
        for time in [DAY / 3.0, 2.5 * DAY, 5.0 * DAY, 6.5 * DAY, 9.0 * DAY, -2.0 * DAY] {
            let back = logical_to_time(&WEEK, time_to_logical(&WEEK, time).unwrap()).unwrap();
            assert!((back - time).abs() < 1e-6, "{time} → {back}");
        }
    }

    #[test]
    fn distances() {
        assert_eq!(distance_to_segment((5.0, 3.0), (0.0, 0.0), (10.0, 0.0)), 3.0);
        assert_eq!(distance_to_segment((20.0, 0.0), (0.0, 0.0), (10.0, 0.0)), 10.0);
        assert_eq!(distance_to_drawing(DrawingKind::Horizontal, &[(10.0, 100.0)], (9999.0, 103.0)), 3.0);
        assert_eq!(distance_to_drawing(DrawingKind::Trendline, &[], (0.0, 0.0)), f32::INFINITY);
        assert_eq!(distance_to_drawing(DrawingKind::Trendline, &[(0.0, 0.0), (100.0, 0.0)], (50.0, 10.0)), 10.0);
    }
}
