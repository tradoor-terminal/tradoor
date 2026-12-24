//! F1 Gann and SGann swing lines, translated from Gann Swing [Multi Layer]
//! by meomeo105. Original source is licensed under the Mozilla Public License
//! 2.0: https://mozilla.org/MPL/2.0/.
//!
//! Only the default F1 Gann, F1 SGann and F1 SGann CHoCH outputs are retained.

use crate::studies::ArtLine;
use crate::Candle;

type Point = (usize, f64);
type Points = [Point; 5];
const AQUA: u32 = 0x00bc_d4ff;
const MAX_LINES: usize = 500;

#[derive(Clone, Copy)]
enum Draw { Ignore, Turn, Extend }

fn candle_order(previous: (f64, f64), candle: &Candle) -> Option<(f64, f64)> {
    let (high, low) = previous;
    if candle.high > high && candle.low > low {
        Some((candle.low, candle.high))
    } else if candle.high < high && candle.low < low {
        Some((candle.high, candle.low))
    } else if (candle.high >= high && candle.low < low) || (candle.high > high && candle.low <= low) {
        if candle.close > candle.open { Some((candle.low, candle.high)) } else { Some((candle.high, candle.low)) }
    } else {
        None
    }
}

fn push_point(points: &mut Points, point: Point) {
    points.copy_within(0..4, 1);
    points[0] = point;
}

fn gann(point: Point, f0: &Points, swing: &mut Points) -> Draw {
    let y = point.1;
    let y0 = swing[0].1;
    let y1 = swing[1].1;
    if (y0 >= y1 && f0[0].1 < y1) || (y0 <= y1 && f0[0].1 > y1) {
        push_point(swing, point);
        Draw::Turn
    } else if (y0 >= y1 && f0[0].1 < f0[1].1 && f0[0].1 < f0[2].1 && f0[1].1 < f0[3].1 && f0[2].1 < f0[3].1)
        || (y0 <= y1 && f0[0].1 > f0[1].1 && f0[0].1 > f0[2].1 && f0[1].1 > f0[3].1 && f0[2].1 > f0[3].1)
    {
        push_point(swing, point);
        Draw::Turn
    } else if (y0 >= y1 && y >= y0) || (y0 <= y1 && y <= y0) {
        swing[0] = point;
        Draw::Extend
    } else {
        Draw::Ignore
    }
}

fn sgann(point: Point, swing: &mut Points, mark: &mut f64) -> Draw {
    let y = point.1;
    let y0 = swing[0].1;
    let y1 = swing[1].1;
    let y2 = swing[2].1;
    if *mark == 0.0 {
        if (y0 >= y1 && y >= y0) || (y0 <= y1 && y <= y0) {
            swing[0] = point;
            Draw::Extend
        } else if (y0 >= y1 && y < y1) || (y0 <= y1 && y > y1) {
            push_point(swing, point);
            Draw::Turn
        } else if (y0 >= y1 && y < y0 && y > y1) || (y0 <= y1 && y > y0 && y < y1) {
            push_point(swing, point);
            *mark = y;
            Draw::Turn
        } else {
            Draw::Ignore
        }
    } else if (y0 >= y1 && y < y1) || (y0 <= y1 && y > y1) {
        push_point(swing, point);
        *mark = 0.0;
        Draw::Turn
    } else if (y0 >= y1 && y > y2) || (y0 <= y1 && y < y2) {
        swing[0] = point;
        *mark = 0.0;
        Draw::Extend
    } else if (y0 >= y1 && y <= y2 && y >= y0) || (y0 <= y1 && y >= y2 && y <= y0) {
        swing[0] = point;
        *mark = y;
        Draw::Extend
    } else {
        Draw::Ignore
    }
}

fn choch(recent: &[Point; 4]) -> Option<Point> {
    let [p0, p1, p2, p3] = *recent;
    if (p3.1 > p2.1 && p3.1 < p1.1 && p0.1 < p2.1)
        || (p3.1 < p2.1 && p3.1 > p1.1 && p0.1 > p2.1)
    {
        Some(p2)
    } else {
        None
    }
}

fn line(from: Point, to: Point, style: u8) -> ArtLine {
    ArtLine { x1: from.0 as f64, y1: from.1, x2: to.0 as f64, y2: to.1, color: AQUA, width: 1.0, style, extend: 0 }
}

fn push_line(lines: &mut Vec<ArtLine>, from: Point, to: Point, style: u8) {
    lines.push(line(from, to, style));
    if lines.len() > MAX_LINES { lines.remove(0); }
}

fn update_line(lines: &mut Vec<ArtLine>, from: Point, to: Point, style: u8, draw: Draw) {
    match draw {
        Draw::Ignore => {}
        Draw::Turn => push_line(lines, from, to, style),
        Draw::Extend => {
            if let Some(last) = lines.iter_mut().rev().find(|line| line.style == style) {
                last.x2 = to.0 as f64;
                last.y2 = to.1;
            }
        }
    }
}

fn second_newest(lines: &[ArtLine], style: u8) -> Option<&ArtLine> {
    lines.iter().rev().filter(|line| line.style == style).nth(1)
}

fn remove_duplicate(lines: &mut Vec<ArtLine>) {
    let duplicate = second_newest(lines, 2).zip(second_newest(lines, 0)).is_some_and(|(a, b)| {
        a.x1 == b.x1 && a.y1 == b.y1 && a.x2 == b.x2 && a.y2 == b.y2
    });
    if duplicate {
        if let Some(index) = lines.iter().rposition(|line| line.style == 2).and_then(|last| {
            lines.iter().enumerate().filter(|(_, line)| line.style == 2).map(|(index, _)| index).rev().nth(1).filter(|&index| index < last)
        }) {
            lines.remove(index);
        }
    }
}

fn emit_choch(lines: &mut Vec<ArtLine>, last_price: &mut f64, pivot: Point, confirmation: usize) {
    if pivot.1 > 0.0 && *last_price != pivot.1 {
        push_line(lines, pivot, (confirmation, pivot.1), 1);
        *last_price = pivot.1;
    }
}

pub(crate) fn gann_swing(candles: &[Candle]) -> Vec<ArtLine> {
    let Some(first) = candles.first() else { return Vec::new(); };
    let seed = (0, first.close);
    let mut f0 = [seed; 5];
    let mut gann_points = [seed; 5];
    let mut sgann_points = [seed; 5];
    let mut mark = 0.0;
    let mut last_choch = 0.0;
    let mut lines = Vec::new();
    let mut range = (first.high, first.low);

    for (index, candle) in candles.iter().enumerate().skip(1) {
        let Some((first_price, second_price)) = candle_order(range, candle) else { continue; };
        range = (candle.high, candle.low);
        let bridge = if (f0[0].1 > first_price && f0[0].1 > second_price) || (f0[0].1 < first_price && f0[0].1 < second_price) {
            Some(f0[1].1)
        } else { None };
        let mut feed = |point: Point| {
            push_point(&mut f0, point);
            let result = gann(point, &f0, &mut gann_points);
            if matches!(result, Draw::Ignore) { return; }
            update_line(&mut lines, gann_points[1], gann_points[0], 2, result);
            let smooth = sgann(point, &mut sgann_points, &mut mark);
            if matches!(smooth, Draw::Ignore) { return; }
            update_line(&mut lines, sgann_points[1], sgann_points[0], 0, smooth);
            remove_duplicate(&mut lines);
            if let Some(pivot) = choch(&[sgann_points[0], sgann_points[1], sgann_points[2], sgann_points[3]]) {
                emit_choch(&mut lines, &mut last_choch, pivot, index);
            }
        };
        if let Some(price) = bridge {
            feed((index, price));
        }
        feed((index, first_price));
        feed((index, second_price));
    }
    lines.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::{candle_order, choch, emit_choch, gann_swing, push_line, remove_duplicate};
    use crate::Candle;

    #[test]
    fn candle_order_keeps_the_parent_range_and_orders_outside_bars() {
        let bar = |high, low, open, close| Candle { high, low, open, close, ..Candle::default() };
        let parent = (10.0, 6.0);
        assert_eq!(candle_order(parent, &bar(9.0, 7.0, 8.0, 8.0)), None);
        assert_eq!(candle_order(parent, &bar(10.0, 8.0, 8.0, 9.0)), None);
        assert_eq!(candle_order(parent, &bar(11.0, 6.0, 8.0, 9.0)), Some((6.0, 11.0)));
        assert_eq!(candle_order(parent, &bar(10.0, 5.0, 8.0, 7.0)), Some((10.0, 5.0)));
        assert_eq!(candle_order(parent, &bar(11.0, 5.0, 8.0, 8.0)), Some((11.0, 5.0)));
    }

    #[test]
    fn choch_uses_the_broken_pivot_in_both_directions() {
        assert_eq!(choch(&[(3, 8.0), (2, 14.0), (1, 10.0), (0, 12.0)]), Some((1, 10.0)));
        assert_eq!(choch(&[(3, 16.0), (2, 8.0), (1, 14.0), (0, 10.0)]), Some((1, 14.0)));
        assert_eq!(choch(&[(3, 14.0), (2, 8.0), (1, 14.0), (0, 10.0)]), None);
    }

    #[test]
    fn lines_keep_the_pine_duplicate_rule_and_share_one_budget() {
        let mut lines = Vec::new();
        for style in [2, 0] {
            push_line(&mut lines, (0, 11.0), (1, 5.0), style);
            push_line(&mut lines, (1, 5.0), (2, 13.0), style);
        }
        remove_duplicate(&mut lines);
        assert_eq!(lines.iter().map(|l| (l.style, l.x1)).collect::<Vec<_>>(), [(2, 1.0), (0, 0.0), (0, 1.0)]);
        let mut last_price = 0.0;
        emit_choch(&mut lines, &mut last_price, (0, 11.0), 2);
        emit_choch(&mut lines, &mut last_price, (1, 11.0), 3);
        let dashed: Vec<_> = lines.iter().filter(|l| l.style == 1).collect();
        assert_eq!(dashed.len(), 1);
        assert_eq!((dashed[0].x1, dashed[0].y1, dashed[0].x2, dashed[0].y2), (0.0, 11.0, 2.0, 11.0));

        lines.clear();
        for i in 0..501 {
            push_line(&mut lines, (i, 5.0), (i + 1, 11.0), 2);
        }
        assert_eq!(lines.len(), 500);
        assert_eq!(lines.first().unwrap().x1, 1.0);
        assert_eq!(lines.last().unwrap().x2, 501.0);
    }

    #[test]
    fn gann_swing_carries_inside_bars_through_the_first_reversal() {
        let bars: Vec<_> = [(10.0, 6.0, 8.0), (9.0, 7.0, 8.0), (10.0, 8.0, 9.0), (11.0, 8.0, 10.0), (9.0, 5.0, 6.0)]
            .into_iter().enumerate().map(|(i, (high, low, close))| Candle {
                open_time: 60_000 * i as i64, open: close, high, low, close, ..Candle::default()
            }).collect();
        assert!(gann_swing(&[]).is_empty());
        assert!(gann_swing(&bars[..3]).is_empty());
        let lines = gann_swing(&bars);
        let actual: Vec<_> = lines.iter().map(|l| (l.x1, l.y1, l.x2, l.y2, l.style)).collect();
        assert_eq!(actual, [
            (3.0, 8.0, 3.0, 11.0, 2),
            (3.0, 11.0, 4.0, 5.0, 2),
            (3.0, 11.0, 4.0, 5.0, 0),
        ]);
    }
}
