//! Footprint columns: what was bought and what was sold at every price inside
//! a bar, beside the bar.
//!
//! Read as every footprint chart is read. A bar's slot is a thin candle at its
//! left and a column of cells beside it, one a price level, each carrying its
//! number: the delta, or the two sides apart, or their sum. Every bar's rows
//! sit on ONE price grid, so a level reads straight across the screen; a grid
//! per bar would put neighbouring bars' rows at different prices and there
//! would be nothing to compare.
//!
//! The rows follow the zoom. Left to fit, a row covers the finest round number
//! of the grid's steps at which it stands tall enough to carry its number:
//! zooming in splits rows, zooming out joins them, and a cell is never a
//! hairline nobody can read. Set by the reader, a row covers what they set.
//!
//! A cell is filled against the loudest level of its own bar, so a quiet bar
//! reads as well as the busy one beside it. A cell whose side took far more
//! than the other side took one level away — the diagonal every platform
//! compares, at two and a half times here — is ringed as an imbalance, and the
//! level that traded most as the bar's point of control. Under the bars a
//! table says what each came to: its volume, its delta, that delta as a share
//! of the volume, and the most and least the delta reached on the way.

use tradoor_core::num::Within;
use crate::color::Color;
use crate::paint::{Align, Baseline, Frame, Rect};
use crate::theme::Theme;

/// How a level is shown: the two sides apart, their difference, or their sum.
/// Named as every footprint chart names them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Mode {
    /// One cell coloured by its delta, carrying both sides: sold on the left,
    /// bought on the right. The colour reads at a glance, the numbers up close.
    #[default]
    BidAsk,
    /// Sold on the left, bought on the right.
    Split,
    /// One cell, green where more was bought than sold and red where less.
    Delta,
    /// One cell: everything that traded at the level, whichever way.
    Total,
    /// A bar across the cell, as long as the level was busy, and its volume
    /// where it fits.
    Cluster,
    /// The delta added up from the foot of the bar, level by level.
    Ladder,
}

impl Mode {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "split" => Self::Split,
            "total" => Self::Total,
            "cluster" => Self::Cluster,
            "ladder" => Self::Ladder,
            "delta" => Self::Delta,
            _ => Self::BidAsk,
        }
    }
}

/// What else a column carries, beyond its cells.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Options {
    pub mode: Mode,
    /// The rows that hold most of the bar's volume, outlined.
    pub value_area: bool,
    /// What each bar came to, in a table under the bars: a bit for each of
    /// `TABLE_ROWS` shown, none for no table.
    pub stats: u8,
    /// Every visible bar summed by price, drawn against the right edge.
    pub profile: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self { mode: Mode::default(), value_area: true, stats: ALL_ROWS, profile: true }
    }
}

/// A bar's levels — price, coins bought, coins sold, lowest price first — and
/// the most and least its delta reached from the open, read at the close of
/// each of its minutes.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Bar {
    pub time: i64,
    pub levels: Vec<(f64, f64, f64)>,
    pub max_delta: f64,
    pub min_delta: f64,
}

/// What a cell must have to carry a number, in pixels: the height of its row,
/// and the smallest a number is written at, fitted across it.
const NUMBER_HEIGHT: f32 = 7.0;
const SMALLEST_NUMBER: f32 = 5.0;
/// The same on a screen of two device pixels to one or more, where a smaller
/// number still has the pixels to be read.
const SMALLEST_SHARP: f32 = 4.0;
/// The bar width a footprint is opened at: room for a candle and a cell of numbers.
pub const READABLE_SPACING: f64 = 90.0;
/// How tall a row is made to stand when the rows are fitted to the zoom: room
/// for a number and the gap between cells.
const READABLE_ROW: f32 = 16.0;
/// A cell is never drawn thinner than this, so a busy bar still reads.
const MIN_ROW: f32 = 1.0;
/// A slot narrower than this is all cells: no room for a candle beside them,
/// nor for a number in a cell. Zoomed out that far, a column is colour alone.
const CANDLE_FROM: f32 = 32.0;
/// The shortest a row is fitted to, zoomed far out.
const COMPACT_ROW: f32 = 3.0;
/// A slot narrower than this drops every outline: a few pixels of colour read alone.
const OUTLINE_FROM: f32 = 14.0;
/// The narrowest a cell's figure is written in.
const NARROWEST_NUMBER: f32 = 8.0;
/// How many times the other side a side must take, one level down, to be an
/// imbalance. Common settings run from one and a half to two and a half; this
/// takes the stricter, compared on the diagonal as usual.
const IMBALANCE: f64 = 2.5;
/// A level this quiet against the bar's loudest is noise, whatever its ratio.
const IMBALANCE_FLOOR: f64 = 0.04;
/// Imbalances in a row that make a run worth marking as one.
const STACKED: usize = 3;
/// The share of a bar's volume the value area holds, as every platform has it.
const VALUE_AREA: f64 = 0.7;
/// How wide the profile against the right edge is drawn, as a share of the plot.
const PROFILE_SHARE: f32 = 0.12;
/// The table under the bars, a row a figure. The extremes are read at each
/// minute's close, so they are near the true ones, not the true ones.
pub const TABLE_ROWS: [&str; 5] = ["Vol", "Delta", "Delta %", "Delta Max ≈", "Delta Min ≈"];
/// Every one of them shown.
pub const ALL_ROWS: u8 = (1 << TABLE_ROWS.len()) - 1;
/// How tall one row of that table stands, until the reader drags its top edge:
/// small, as the bars are what it stands under.
pub const TABLE_ROW: f32 = 14.0;
/// How short and how tall the reader can make a row.
const TABLE_ROW_RANGE: (f32, f32) = (10.0, 40.0);
/// The most of the plot the table takes: the bars are what it stands under.
const TABLE_SHARE: f32 = 0.5;
/// The biggest its figures are written, however tall the row.
const TABLE_TEXT: f32 = 15.0;

/// A row height as the reader may have it.
pub fn table_row(row: f32) -> f32 {
    row.within(TABLE_ROW_RANGE.0, TABLE_ROW_RANGE.1)
}

/// The rows shown, each its place in `TABLE_ROWS`, top to bottom.
fn shown(stats: u8) -> impl Iterator<Item = usize> {
    (0..TABLE_ROWS.len()).filter(move |r| stats >> r & 1 == 1)
}

/// The row height that makes the table `height` tall on a plot `plot_h` tall, as near as it goes.
pub fn table_row_for(height: f32, plot_h: f32, stats: u8) -> f32 {
    table_row(height.min(plot_h * TABLE_SHARE) / stats.count_ones().max(1) as f32)
}

/// How tall the table under the bars stands, which the price scale keeps clear.
pub fn table_height(row: f32, plot_h: f32, stats: u8) -> f32 {
    (row * stats.count_ones() as f32).min(plot_h * TABLE_SHARE)
}

/// What the chart lends the painter: where things go, and what they look like.
pub struct View<'a> {
    /// Device pixels to the CSS pixel: a sharper screen reads smaller numbers.
    pub dpr: f32,
    pub plot: Rect,
    pub bar_spacing: f32,
    /// How tall the table stands, when the options ask for one.
    pub table: f32,
    pub char_width: f32,
    pub theme: &'a Theme,
    /// Logical bar index to x, and price to y.
    pub x: &'a dyn Fn(f64) -> f32,
    pub y: &'a dyn Fn(f64) -> f32,
}

/// Where a bar's parts sit across its slot: the candle at the left, as narrow
/// as still reads, and the cells beside it. Too narrow for both, the cells
/// take it all.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Slot {
    pub left: f32,
    pub width: f32,
    /// The candle's middle, and its body's width: 0 where there is none.
    pub candle: f32,
    pub candle_width: f32,
    pub cells: f32,
    pub cells_width: f32,
}

/// Whether bars this far apart are too narrow for numbers: the columns are
/// colour alone, every outline dropped, as a footprint zoomed out is read.
pub fn compact(bar_spacing: f32) -> bool {
    slot(0.0, bar_spacing).candle_width <= 0.0
}

/// How tall a row is fitted to stand: finer as the bars narrow, so a narrow
/// bar still shows where inside it the buying and selling went, its numbers
/// written smaller with it; never taller than a number needs.
pub fn row_target(bar_spacing: f32) -> f32 {
    (slot(0.0, bar_spacing).width * 0.3).within(COMPACT_ROW, READABLE_ROW)
}

/// A cell's colour on the pale-to-strong scale footprints are read on: a quiet
/// level near the chart's text colour, a loud one its side's colour whole.
fn ramp(t: &Theme, side: Color, strength: f64) -> Color {
    side.with_alpha((35.0 + 220.0 * strength.within(0.0, 1.0)) as u8).over(t.text.with_alpha(240).over(t.background))
}

pub fn slot(center: f32, bar_spacing: f32) -> Slot {
    let width = (bar_spacing * 0.86).max(2.0);
    let left = center - width / 2.0;
    if width < CANDLE_FROM {
        return Slot { left, width, candle: center, candle_width: 0.0, cells: left, cells_width: width };
    }
    let candle_width = (width * 0.1).within(3.0, 9.0).round();
    let gap = 2.0;
    Slot { left, width, candle: left + candle_width / 2.0, candle_width, cells: left + candle_width + gap, cells_width: width - candle_width - gap }
}

/// The price one row covers. Fitted, it is the finest round number of `grid`'s
/// steps — 1, 2, 5, 10, 20, 25, 50… of them — at which a row stands `target`
/// tall where `at` sits ([`row_target`]); not fitted, it is `grid` as sent.
pub fn row_step(y: &dyn Fn(f64) -> f32, at: f64, grid: f64, fitted: bool, target: f32) -> f64 {
    if !fitted || grid <= 0.0 {
        return grid;
    }
    let tall = |step: f64| (y(at) - y(at + step)).abs();
    let mut power = 1.0;
    while power < 1e7 {
        // Twenty-five once there are tens of steps to a row: still whole steps, and
        // the gap between twenty and fifty is too wide to jump.
        for head in [1.0, 2.0, 2.5, 5.0].into_iter().filter(|h| *h != 2.5 || power >= 10.0) {
            let step = grid * head * power;
            if tall(step) >= target {
                return step;
            }
        }
        power *= 10.0;
    }
    grid * power
}

/// A bar's levels added up onto rows of `step`, lowest first.
pub fn grouped(bar: &Bar, step: f64) -> Bar {
    let mut levels: Vec<(f64, f64, f64)> = Vec::with_capacity(bar.levels.len());
    for (price, buy, sell) in &bar.levels {
        // A hair over, so a level that is a whole number of steps lands on its own row.
        let at = (price / step + 1e-9).floor() * step;
        match levels.last_mut() {
            Some(row) if (row.0 - at).abs() < step * 1e-6 => {
                row.1 += buy;
                row.2 += sell;
            }
            _ => levels.push((at, *buy, *sell)),
        }
    }
    // Not `..bar.clone()`: that copies every level only to throw them away.
    Bar { time: bar.time, levels, max_delta: bar.max_delta, min_delta: bar.min_delta }
}

/// How a figure is written inside a cell, in K, M or B: three figures at most, because the
/// room is short — and keeping its sign, since a delta that lost its minus
/// says the opposite.
fn short(v: f64) -> String {
    figures(v, 3)
}

/// Pushed, not `format!`: its machinery costs the wasm.
#[inline(never)]
fn joined(sign: &str, figures: &str, unit: &str) -> String {
    let mut text = String::from(sign);
    text.push_str(figures);
    text.push_str(unit);
    text
}

/// The same in `most` figures, three, two or one: fewer where a cell is too tight.
fn figures(v: f64, most: usize) -> String {
    let sign = if v < 0.0 { "-" } else { "" };
    let a = v.abs();
    if a < 0.001 {
        return "0".into();
    }
    let (n, unit) = match a {
        a if a >= 999_500_000.0 => (a / 1_000_000_000.0, "B"),
        a if a >= 999_500.0 => (a / 1_000_000.0, "M"),
        a if a >= 999.5 => (a / 1_000.0, "K"),
        a => (a, ""),
    };
    let decimals = match n {
        n if most < 2 && n >= 0.95 => 0,
        n if most < 3 && n >= 9.95 => 0,
        n if most < 3 && n >= 0.995 => 1,
        n if n >= 99.95 => 0,
        n if n >= 9.995 => 1,
        n if n >= 0.01 => 2,
        _ => 3,
    };
    joined(sign, &tradoor_core::format::fixed(n, decimals), unit)
}

/// A delta, with the sign either way.
/// Tight, a rise goes without its plus: the cell's colour already says which way.
fn signed_in(v: f64, most: usize) -> String {
    joined(if v > 0.0 && most >= 3 { "+" } else { "" }, &figures(v, most), "")
}

/// A share in whole per cent: tight, without its plus, then without its sign for per cent.
fn percent(v: f64, most: usize) -> String {
    let whole = tradoor_core::format::fixed(v, 0);
    let unit = if most >= 2 { "%" } else { "" };
    // A share that rounds to nothing has no side.
    if v.abs() < 0.5 {
        return joined("", "0", unit);
    }
    joined(if v > 0.0 && most >= 3 { "+" } else { "" }, &whole, unit)
}

/// The bars in view, each at its logical index, their levels put onto rows of
/// `step` — the same for every bar on screen.
pub fn paint(f: &mut Frame, view: &View<'_>, bars: &[(f64, &Bar)], options: Options, step: f64) {
    let t = view.theme;
    // The mode the reader chose holds at every zoom: zoomed out, a column
    // only drops its outlines and whatever figures no longer fit.
    let compact = compact(view.bar_spacing);
    let outlined = slot(0.0, view.bar_spacing).width >= OUTLINE_FROM;
    let mode = options.mode;
    let weight = |buy: f64, sell: f64| match mode {
        Mode::Split => buy.max(sell),
        Mode::Delta | Mode::Ladder | Mode::BidAsk => (buy - sell).abs(),
        Mode::Total | Mode::Cluster => buy + sell,
    };
    // Only the bars in view, each put onto the screen's rows.
    let rows: Vec<(f32, Bar)> = bars
        .iter()
        .filter_map(|(logical, bar)| {
            let x = (view.x)(*logical);
            let s = slot(x, view.bar_spacing);
            if bar.levels.is_empty() || s.left + s.width < view.plot.x || s.left > view.plot.right() {
                return None;
            }
            let step = if step > 0.0 { step } else { level_step(bar) };
            Some((x, grouped(bar, step)))
        })
        .collect();
    if !rows.iter().flat_map(|(_, bar)| bar.levels.iter()).any(|(_, buy, sell)| weight(*buy, *sell) > 0.0) {
        return;
    }
    // Numbers are written after every fill, so the table's background would not
    // hide what the bars write: they stop at its top themselves.
    let above = Rect { h: view.plot.h - if options.stats != 0 { view.table } else { 0.0 }, ..view.plot };

    for (x, bar) in &rows {
        // A cell is filled against the loudest level of ITS OWN bar. Against
        // the loudest on screen, a busy minute an hour ago left every level of
        // every quiet bar the same near-invisible wash.
        let loudest = bar.levels.iter().map(|(_, buy, sell)| weight(*buy, *sell)).fold(0.0_f64, f64::max);
        if loudest <= 0.0 {
            continue;
        }
        let s = slot(*x, view.bar_spacing);
        let step = if step > 0.0 { step } else { level_step(bar) };
        let row = row_height(view, bar.levels[bar.levels.len() / 2].0, step);
        let half = s.cells_width / 2.0;
        let pad = if compact { 1.0 } else { 3.0 };
        // A number as big as its row allows and small enough to fit across its cell, or none.
        let fit = |text: &str, room: f32| fitted(view, text, room, row);
        // A figure in three places where it fits, else in fewer down to `fewest`, else none.
        // Too short a row or too narrow a cell for any figure: none is written out to find so.
        let room_for_text = row >= NUMBER_HEIGHT;
        let pick = |v: f64, sign: bool, room: f32, fewest: usize| {
            if !room_for_text || room < NARROWEST_NUMBER {
                return None;
            }
            [3, 2, 1].into_iter().filter(|most| *most >= fewest).map(|most| if sign { signed_in(v, most) } else { figures(v, most) }).find_map(|text| fit(&text, room).map(|size| (text, size)))
        };
        let top_of = |price: f64| (view.y)(price + step);
        let full_at = |price: f64| row_height(view, price, step);
        // A pixel between rows once there is room for one, so each cell reads as its own.
        let drawn_at = |price: f64| {
            let full = full_at(price);
            (full - if full >= 4.0 { 1.0 } else { 0.5 }).max(MIN_ROW)
        };
        let on_screen = |price: f64| top_of(price) + full_at(price) >= above.y && top_of(price) <= above.bottom();
        // Bid × ask writes both sides in every cell of the bar, or the delta in
        // every one: a bar that mixed the two would read as two kinds of data.
        let sides = mode == Mode::BidAsk
            && bar.levels.iter().filter(|(price, _, _)| on_screen(*price)).all(|(_, buy, sell)| pick(*sell, false, half - pad, 2).is_some() && pick(*buy, false, half - pad, 2).is_some());

        // The delta added up from the foot of the bar, for the ladder.
        let mut running = 0.0;
        for (price, buy, sell) in &bar.levels {
            running += buy - sell;
            if !on_screen(*price) {
                continue;
            }
            let (top, drawn) = (top_of(*price), drawn_at(*price));
            let alpha = |v: f64| (55.0 + 200.0 * (v / loudest).within(0.0, 1.0).sqrt() as f32) as u8;
            // A number reads in black or white, whichever stands out more from
            // the colour its cell actually shows — the fill over the background.
            let ink = |color: Color, fill: u8| color.with_alpha(fill).over(t.background).ink();
            let side = if buy >= sell { t.study_up } else { t.study_down };
            let middle = top + drawn / 2.0;
            match mode {
                Mode::Split => {
                    f.rect(s.cells, top, half - 0.5, drawn, t.study_down.with_alpha(alpha(*sell)));
                    f.rect(s.cells + half + 0.5, top, half - 0.5, drawn, t.study_up.with_alpha(alpha(*buy)));
                    if let Some((sold, size)) = pick(*sell, false, half - pad, 1) {
                        f.text(s.cells + half - pad, middle, sold, ink(t.study_down, alpha(*sell)), Align::Right, Baseline::Middle, size, None, Some(above));
                    }
                    if let Some((bought, size)) = pick(*buy, false, half - pad, 1) {
                        f.text(s.cells + half + pad, middle, bought, ink(t.study_up, alpha(*buy)), Align::Left, Baseline::Middle, size, None, Some(above));
                    }
                }
                Mode::BidAsk => {
                    let delta = buy - sell;
                    let fill = ramp(t, if delta >= 0.0 { t.study_up } else { t.study_down }, (delta.abs() / loudest).sqrt());
                    f.rect(s.cells, top, s.cells_width, drawn, fill);
                    // Both numbers or neither: one side alone would read as the
                    // whole level. Too narrow for both, the delta its colour shows.
                    let ink = fill.ink();
                    if let (true, Some((sold, a)), Some((bought, b))) = (sides, pick(*sell, false, half - pad, 2), pick(*buy, false, half - pad, 2)) {
                        let size = a.min(b);
                        f.text(s.cells + half - pad, middle, sold, ink, Align::Right, Baseline::Middle, size, None, Some(above));
                        f.text(s.cells + half + pad, middle, bought, ink, Align::Left, Baseline::Middle, size, None, Some(above));
                    } else if let Some((text, size)) = pick(delta, true, s.cells_width, 1).filter(|_| !sides) {
                        f.text(s.cells + s.cells_width / 2.0, middle, text, ink, Align::Center, Baseline::Middle, size, None, Some(above));
                    }
                }
                Mode::Cluster => {
                    // The length of the bar is the reading, which is all a
                    // chart zoomed out has room to say; where the row has room,
                    // the volume is written too.
                    let total = buy + sell;
                    let (bar, fill) = (s.cells_width * (total / loudest).within(0.0, 1.0) as f32, alpha(total));
                    f.rect(s.cells, top, bar, drawn, side.with_alpha(fill));
                    let fits = room_for_text && s.cells_width >= NARROWEST_NUMBER;
                    let text = [3, 2, 1].into_iter().filter(|_| fits).map(|most| figures(total, most)).find_map(|text| on_or_past(view, &text, bar, s.cells_width, row).map(|at| (text, at)));
                    if let Some((text, (on, size))) = text {
                        let (from, color) = if on { (s.cells, ink(side, fill)) } else { (s.cells + bar, t.background.ink()) };
                        f.text(from + pad, middle, text, color, Align::Left, Baseline::Middle, size, None, Some(above));
                    }
                }
                Mode::Delta | Mode::Total | Mode::Ladder => {
                    let value = match mode {
                        Mode::Total => buy + sell,
                        Mode::Ladder => running,
                        _ => buy - sell,
                    };
                    let color = if mode == Mode::Total { side } else if value >= 0.0 { t.study_up } else { t.study_down };
                    f.rect(s.cells, top, s.cells_width, drawn, color.with_alpha(alpha(value.abs())));
                    if let Some((text, size)) = pick(value, mode != Mode::Total, s.cells_width, 1) {
                        f.text(s.cells + s.cells_width / 2.0, middle, text, ink(color, alpha(value.abs())), Align::Center, Baseline::Middle, size, None, Some(above));
                    }
                }
            }
        }

        // A side that took far more than the other side took one level away.
        // The diagonal, because a buyer lifts the offer where a seller hits the
        // bid a level beneath it.
        let mut bought_runs = vec![false; bar.levels.len()];
        let mut sold_runs = vec![false; bar.levels.len()];
        if row >= 2.0 && outlined {
            // The levels run lowest first, so a level's neighbours, where they
            // traded, are the entries beside it: no search through the bar.
            let level = |i: Option<usize>, price: f64| i.and_then(|i| bar.levels.get(i)).filter(|(p, _, _)| (p - price).abs() < step / 2.0);
            for (i, (price, buy, sell)) in bar.levels.iter().enumerate() {
                let (top, drawn) = (top_of(*price), drawn_at(*price));
                let below_sell = level(i.checked_sub(1), *price - step).map_or(0.0, |(_, _, s)| *s);
                let above_buy = level(Some(i + 1), *price + step).map_or(0.0, |(_, b, _)| *b);
                let (bought_into, sold_into) = imbalanced(*buy, *sell, below_sell, above_buy, loudest);
                bought_runs[i] = bought_into;
                sold_runs[i] = sold_into;
                if !on_screen(*price) {
                    continue;
                }
                let (bought_x, sold_x, w) = if mode == Mode::Split { (s.cells + half, s.cells, half) } else { (s.cells, s.cells, s.cells_width) };
                if bought_into {
                    f.stroke_rect(bought_x, top, w, drawn, 1.0, t.study_up);
                }
                if sold_into {
                    f.stroke_rect(sold_x, top, w, drawn, 1.0, t.study_down);
                }
            }
        }

        // Three imbalances in a row or more: a band of one-sided aggression,
        // which is what an order-flow reader is actually looking for. Marked
        // beside the cells so the run reads as one thing.
        if !outlined {
            continue;
        }
        for (side, runs) in [(t.study_up, stacked(&bought_runs)), (t.study_down, stacked(&sold_runs))] {
            for (from, to) in runs {
                let top = top_of(bar.levels[to].0);
                let bottom = top_of(bar.levels[from].0) + drawn_at(bar.levels[from].0);
                let at_x = if side == t.study_up { s.cells + s.cells_width + 1.0 } else { s.cells - 2.0 };
                f.rect(at_x, top, 2.0, bottom - top, side);
            }
        }

        // The rows holding most of the bar's volume, and the one that held most.
        if options.value_area {
            if let Some((low, high)) = value_area(&bar.levels) {
                let top = top_of(bar.levels[high].0);
                let bottom = top_of(bar.levels[low].0) + drawn_at(bar.levels[low].0);
                f.stroke_rect(s.cells, top, s.cells_width, bottom - top, 1.0, t.text.with_alpha(70));
            }
        }
        if let Some(index) = bar.levels.iter().enumerate().max_by(|a, b| (a.1 .1 + a.1 .2).total_cmp(&(b.1 .1 + b.1 .2))).map(|(i, _)| i) {
            let price = bar.levels[index].0;
            f.stroke_rect(s.cells, top_of(price), s.cells_width, drawn_at(price), 1.0, t.text.with_alpha(150));
        }
    }

    // Every visible bar summed by price, against the right edge: where the
    // screen as a whole traded, which no single column can say.
    if options.profile && step > 0.0 {
        // Every bar's rows sit on one grid, so a row's place is its price in
        // steps: summed straight into its slot, not searched for.
        let (mut low, mut high) = (f64::MAX, f64::MIN);
        for (_, bar) in &rows {
            if let (Some(first), Some(last)) = (bar.levels.first(), bar.levels.last()) {
                low = low.min(first.0);
                high = high.max(last.0);
            }
        }
        let slots = ((high - low) / step + 1.5).floor();
        let mut summed: Vec<(f64, f64, f64)> = Vec::new();
        // A span no screen could show is a grid that did not hold: no profile rather than a vast one.
        if slots >= 1.0 && slots < 100_000.0 {
            summed = (0..slots as usize).map(|k| (low + k as f64 * step, 0.0, 0.0)).collect();
            for (_, bar) in &rows {
                for (price, buy, sell) in &bar.levels {
                    let row = &mut summed[((price - low) / step + 0.5).floor() as usize];
                    row.1 += buy;
                    row.2 += sell;
                }
            }
        }
        let loudest = summed.iter().map(|(_, buy, sell)| buy + sell).fold(0.0_f64, f64::max);
        let room = view.plot.w * PROFILE_SHARE;
        for (price, buy, sell) in &summed {
            let (top, drawn) = ((view.y)(price + step), (row_height(view, *price, step) - 0.5).max(MIN_ROW));
            if top + drawn < above.y || top > above.bottom() || loudest <= 0.0 || buy + sell <= 0.0 {
                continue;
            }
            let w = (room * ((buy + sell) / loudest) as f32).max(1.0);
            let color = if buy >= sell { t.study_up } else { t.study_down };
            f.rect(view.plot.right() - w, top, w, drawn, color.with_alpha(90));
            // What traded there, written from the right as the bar grows.
            let text = short(buy + sell);
            if let Some((on, size)) = on_or_past(view, &text, w, room, row_height(view, *price, step)) {
                let (to, ink) = if on { (view.plot.right(), color.with_alpha(90).over(t.background).ink()) } else { (view.plot.right() - w, t.background.ink()) };
                f.text(to - 3.0, top + drawn / 2.0, text, ink, Align::Right, Baseline::Middle, size, None, Some(above));
            }
        }
    }

    if options.stats != 0 {
        table(f, view, &rows, options.stats);
    }
}

/// The size a number is written at in a cell `room` wide in a row `row` tall:
/// as big as the row allows, small enough to fit across — or none, where it
/// would be too small to read.
fn fitted(view: &View<'_>, text: &str, room: f32, row: f32) -> Option<f32> {
    fitted_up_to(view, text, room, row, (row * 0.62).min(11.0))
}

/// The same, with the biggest it may be written at given.
fn fitted_up_to(view: &View<'_>, text: &str, room: f32, row: f32, largest: f32) -> Option<f32> {
    let size = largest.min((room - 2.0) / (text.chars().count().max(1) as f32 * char_share(view)));
    let smallest = if view.dpr >= 2.0 { SMALLEST_SHARP } else { SMALLEST_NUMBER };
    (row >= NUMBER_HEIGHT && room >= NARROWEST_NUMBER && size >= smallest).then_some(size)
}

/// The font's character width for its size, as the chart measured it.
fn char_share(view: &View<'_>) -> f32 {
    if view.theme.font_px > 0.0 { view.char_width / view.theme.font_px } else { 0.6 }
}

/// Where a volume is written against its bar, `bar` wide in a space `room`
/// wide: on the bar or past its end, whichever holds it bigger, so it sits on
/// one colour whole. Whether on the bar, and the size — or none, without room.
fn on_or_past(view: &View<'_>, text: &str, bar: f32, room: f32, row: f32) -> Option<(bool, f32)> {
    match (fitted(view, text, bar, row), fitted(view, text, room - bar, row)) {
        (Some(on), Some(past)) if past > on => Some((false, past)),
        (Some(on), _) => Some((true, on)),
        (None, past) => past.map(|size| (false, size)),
    }
}

/// What each bar came to, in a table along the foot of the plot: a row a
/// figure, a cell a bar, under the bar it belongs to. Each row is shaded
/// against its own loudest on screen, so a big bar stands out of its row.
fn table(f: &mut Frame, view: &View<'_>, rows: &[(f32, Bar)], stats: u8) {
    let t = view.theme;
    let row = view.table / stats.count_ones() as f32;
    let top = view.plot.bottom() - view.table;
    f.rect(view.plot.x, top, view.plot.w, view.table, t.background);
    f.hline(view.plot.x, view.plot.right(), top, 1.0, t.border);
    // A grip in the middle of the top edge: it is there to be dragged.
    f.rect(view.plot.x + view.plot.w / 2.0 - 14.0, top - 1.0, 28.0, 3.0, t.text.with_alpha(110));
    let size = (row * 0.7).min(TABLE_TEXT);
    // A bar's figures: volume, delta, delta %, the most and the least the delta reached.
    // A cell the bar's width and its row's height, a pixel apart once there is
    // room, so each bar's figure reads as its own even zoomed far out.
    let gap = if view.bar_spacing >= 4.0 { 1.0 } else { 0.0 };
    let row_gap = if row >= 8.0 { 1.0 } else { 0.0 };
    let cell = |x: f32| (x - view.bar_spacing / 2.0 + gap / 2.0, view.bar_spacing - gap);
    let bars: Vec<(f32, [f64; 5])> = rows
        .iter()
        .map(|(x, bar)| {
            let (bought, sold) = bar.levels.iter().fold((0.0, 0.0), |(b, s), (_, buy, sell)| (b + buy, s + sell));
            let volume = bought + sold;
            let delta = bought - sold;
            let share = if volume > 0.0 { delta / volume * 100.0 } else { 0.0 };
            (*x, [volume, delta, share, bar.max_delta.max(0.0), bar.min_delta.min(0.0)])
        })
        .collect();
    let written = |v: f64, r: usize, most: usize| match r {
        0 => figures(v, most),
        2 => percent(v, most),
        _ => signed_in(v, most),
    };
    for (at, r) in shown(stats).enumerate() {
        let loudest = bars.iter().map(|(_, v)| v[r].abs()).fold(0.0_f64, f64::max);
        let y = top + at as f32 * row;
        // Every bar's figure in the row or none, at one size: a figure here and
        // there, wherever a short one happened to fit, reads as a gap in the data.
        let width = cell(0.0).1;
        let texts = [3, 2, 1].into_iter().filter(|_| row >= NUMBER_HEIGHT && width >= NARROWEST_NUMBER).find_map(|most| {
            let texts: Vec<String> = bars.iter().map(|(_, values)| written(values[r], r, most)).collect();
            let size = texts.iter().map(|text| fitted_up_to(view, text, width, row, size)).try_fold(size, |least, fits| fits.map(|s| least.min(s)))?;
            Some((texts, size))
        });
        for (i, (x, values)) in bars.iter().enumerate() {
            let (left, width) = cell(*x);
            let v = values[r];
            let strength = if loudest > 0.0 { (v.abs() / loudest).within(0.0, 1.0).sqrt() } else { 0.0 };
            let fill = ramp(t, if v >= 0.0 { t.study_up } else { t.study_down }, strength);
            f.crisp_rect(left, y, width, row - row_gap, fill);
            if let Some((texts, size)) = &texts {
                let ink = fill.ink();
                f.text(left + width / 2.0, y + row / 2.0, texts[i].clone(), ink, Align::Center, Baseline::Middle, *size, None, Some(view.plot));
            }
        }
    }
}

/// The table's row names, in the price scale beside it, `height` tall from `top`:
/// the plot is left whole to the bars' figures. All at one size, the longest
/// of every row fitting the scale, so hiding a row resizes none.
/// `share` is the font's character width for its size.
pub fn table_names(f: &mut Frame, theme: &Theme, axis: Rect, (top, height): (f32, f32), font: f32, share: f32, stats: u8) {
    let row = height / stats.count_ones() as f32;
    if row < NUMBER_HEIGHT {
        return;
    }
    let longest = TABLE_ROWS.iter().map(|name| name.chars().count()).max().unwrap_or(1) as f32;
    let size = (row * 0.7).min(font).min((axis.w - 8.0) / (longest * share));
    for (at, r) in shown(stats).enumerate() {
        f.text(axis.x + 6.0, top + at as f32 * row + row / 2.0, TABLE_ROWS[r].to_string(), theme.text.with_alpha(190), Align::Left, Baseline::Middle, size, None, Some(axis));
    }
}

/// The rows holding `VALUE_AREA` of a bar's volume, taken from the busiest
/// level outwards, a neighbour at a time — the way every platform builds it.
/// Returns the lowest and highest row of that band.
fn value_area(levels: &[(f64, f64, f64)]) -> Option<(usize, usize)> {
    let total: f64 = levels.iter().map(|(_, buy, sell)| buy + sell).sum();
    if total <= 0.0 {
        return None;
    }
    let at = |i: usize| levels[i].1 + levels[i].2;
    let poc = (0..levels.len()).max_by(|a, b| at(*a).total_cmp(&at(*b)))?;
    let (mut low, mut high, mut held) = (poc, poc, at(poc));
    while held < total * VALUE_AREA && (low > 0 || high + 1 < levels.len()) {
        let below = if low > 0 { at(low - 1) } else { f64::MIN };
        let above = if high + 1 < levels.len() { at(high + 1) } else { f64::MIN };
        if above >= below {
            high += 1;
            held += above;
        } else {
            low -= 1;
            held += below;
        }
    }
    Some((low, high))
}

/// Runs of `STACKED` or more imbalances on the same side, as index ranges.
fn stacked(flags: &[bool]) -> Vec<(usize, usize)> {
    let mut runs = Vec::new();
    let mut start = None;
    for (i, on) in flags.iter().chain(std::iter::once(&false)).enumerate() {
        match (*on, start) {
            (true, None) => start = Some(i),
            (false, Some(from)) => {
                if i - from >= STACKED {
                    runs.push((from, i - 1));
                }
                start = None;
            }
            _ => {}
        }
    }
    runs
}

/// Whether a side of a level took far more than the other side took one level
/// away — the diagonal, because a buyer lifts the offer where a seller hits the
/// bid beneath it. A level too quiet against the bar's loudest says nothing,
/// whatever its ratio: one coin against a tenth of one is not aggression.
fn imbalanced(buy: f64, sell: f64, below_sell: f64, above_buy: f64, loudest: f64) -> (bool, bool) {
    let loud = |v: f64| v >= loudest * IMBALANCE_FLOOR;
    let over = |side: f64, diagonal: f64| side >= diagonal * IMBALANCE && side > 0.0;
    (loud(buy) && over(buy, below_sell), loud(sell) && over(sell, above_buy))
}

/// How tall one level stands on screen, measured at the price it sits at.
fn row_height(view: &View<'_>, price: f64, step: f64) -> f32 {
    ((view.y)(price) - (view.y)(price + step)).abs().max(MIN_ROW)
}

/// The gap between levels, which is the market's own step wherever two levels
/// are neighbours — a bar that traded at four prices in a row says so itself.
pub(crate) fn level_step(bar: &Bar) -> f64 {
    let mut step = f64::MAX;
    for pair in bar.levels.windows(2) {
        let gap = pair[1].0 - pair[0].0;
        if gap > 0.0 && gap < step {
            step = gap;
        }
    }
    if step == f64::MAX {
        1.0
    } else {
        step
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar() -> Bar {
        Bar { time: 0, levels: vec![(100.0, 1.0, 4.0), (101.0, 2.0, 1.0), (102.0, 8.0, 0.5)], ..Default::default() }
    }

    #[test]
    fn a_number_is_short_enough_for_the_cell_it_sits_in() {
        // Three figures, whatever the size: 1,240 is 1.24K, not a bare 1K.
        assert_eq!(short(1_240.0), "1.24K");
        assert_eq!(short(12_400.0), "12.4K");
        assert_eq!(short(124_000.0), "124K");
        assert_eq!(short(1_240_000.0), "1.24M");
        assert_eq!(short(999.6), "1.00K", "rounding up into the next unit writes it in that unit");
        assert_eq!(short(142.0), "142");
        assert_eq!(short(14.2), "14.2");
        assert_eq!(short(4.25), "4.25");
        assert_eq!(short(0.37), "0.37");
        assert_eq!(short(0.004), "0.004", "a few thousandths of a coin still says something");
        assert_eq!(short(0.0004), "0");
        assert_eq!(short(-3.0), "-3.00", "a delta that lost its minus would say the opposite");
        assert_eq!(signed_in(3.0, 3), "+3.00");
        assert_eq!(figures(4_420_000.0, 2), "4.4M", "two figures where three do not fit");
        assert_eq!(figures(26_700_000.0, 2), "27M");
        assert_eq!(figures(763_000.0, 2), "763K", "a whole number keeps its figures");
        assert_eq!(signed_in(-2.5, 2), "-2.5", "tight, a fall keeps its minus");
        assert_eq!(signed_in(2.5, 2), "2.5", "and a rise drops its plus");
        assert_eq!(signed_in(-4_420_000.0, 1), "-4M", "one figure as the last resort");
    }

    #[test]
    fn the_step_between_levels_is_the_market_s_own() {
        assert!((level_step(&bar()) - 1.0).abs() < f64::EPSILON);
        assert!((level_step(&Bar { time: 0, levels: vec![(100.0, 1.0, 1.0), (100.5, 1.0, 1.0)], ..Default::default() }) - 0.5).abs() < f64::EPSILON);
        assert!((level_step(&Bar { time: 0, levels: vec![(100.0, 1.0, 1.0)], ..Default::default() }) - 1.0).abs() < f64::EPSILON, "one level alone has no gap to measure");
    }

    /// A cell is as tall as its own level is on screen — never as tall as the
    /// chart. Measuring the step from price zero said otherwise on a scale
    /// where zero is nowhere near, and painted a bar over the whole plot.
    #[test]
    fn a_cell_is_as_tall_as_its_level_even_where_zero_is_nowhere_near() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 200.0 + l as f32;
        // A logarithmic scale over prices around 84,000, as a chart of BTC has.
        let y = |p: f64| 300.0 - ((p.ln() - 84_000f64.ln()) * 100_000.0) as f32;
        let bar = Bar { time: 0, levels: vec![(84_000.0, 1.0, 2.0), (84_001.0, 3.0, 1.0), (84_002.0, 2.0, 2.0)], ..Default::default() };
        let view = View { dpr: 1.0, plot, bar_spacing: 30.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
        paint(&mut f, &view, &[(0.0, &bar)], Options { mode: Mode::Split, value_area: false, stats: 0, profile: false }, 1.0);
        // A dollar at 84,000 is about a pixel on this scale, so every vertex
        // sits within a few pixels of the levels — not spread over the plot.
        let ys: Vec<f32> = f.positions.chunks_exact(2).map(|p| p[1]).collect();
        let (top, bottom) = (ys.iter().copied().fold(f32::MAX, f32::min), ys.iter().copied().fold(f32::MIN, f32::max));
        assert!(bottom - top < 20.0, "the column stands where its levels are, not over the whole chart: {top} to {bottom}");
    }

    #[test]
    fn a_minute_that_traded_at_one_price_is_still_drawn() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 200.0 + l as f32;
        let y = |p: f64| 300.0 - (p as f32 - 99.0) * 100.0;
        let view = View { dpr: 1.0, plot, bar_spacing: 30.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
        // One row, because the grid the screen shares is coarser than the
        // minute's own range. It is still a minute that traded.
        let bar = Bar { time: 0, levels: vec![(100.0, 2.0, 1.0)], ..Default::default() };
        paint(&mut f, &view, &[(0.0, &bar)], Options { mode: Mode::Split, value_area: false, stats: 0, profile: false }, 1.0);
        assert!(f.vertex_count() > 0, "a hole where there was trade is worse than a coarse row");
    }

    #[test]
    fn a_number_takes_the_colour_that_reads_over_its_own_cell() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 200.0 + l as f32;
        let y = |p: f64| 300.0 - (p as f32 - 99.0) * 100.0;
        let view = View { dpr: 1.0, plot, bar_spacing: 80.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
        // One level traded a hundred coins, the next a fiftieth of that.
        let bar = Bar { time: 0, levels: vec![(100.0, 100.0, 0.02), (101.0, 0.02, 0.02)], ..Default::default() };
        paint(&mut f, &view, &[(0.0, &bar)], Options { mode: Mode::Split, value_area: false, stats: 0, profile: false }, 1.0);
        let colour_of = |text: &str| f.texts.iter().find(|t| t.text == text).map(|t| t.color);
        let black = Color::hex(0x0f0f0f);
        let white = Color::hex(0xf2f5f2);
        assert_eq!(colour_of("100"), Some(black), "over a filled cell, black reads");
        assert_eq!(colour_of("0.02"), Some(white), "over a faint one, white does — never a grey that reads over neither");
    }

    #[test]
    fn the_value_area_grows_from_the_busiest_level_outwards() {
        // A hundred coins: 3, 25, 50, 15, 7. The busiest row holds fifty, and
        // the seventy is reached by taking the busier neighbour, beneath it.
        let levels = vec![(100.0, 2.0, 1.0), (101.0, 13.0, 12.0), (102.0, 25.0, 25.0), (103.0, 8.0, 7.0), (104.0, 4.0, 3.0)];
        assert_eq!(value_area(&levels), Some((1, 2)), "the point of control and the busier side of it");
        assert_eq!(value_area(&[(100.0, 1.0, 1.0)]), Some((0, 0)), "one level is its own value area");
        assert_eq!(value_area(&[(100.0, 0.0, 0.0)]), None, "a bar that traded nothing has none");
    }

    #[test]
    fn three_imbalances_in_a_row_are_a_run_and_two_are_not() {
        assert_eq!(stacked(&[false, true, true, true, false]), vec![(1, 3)]);
        assert_eq!(stacked(&[true, true, false, true, true]), vec![], "two is not a stack");
        assert_eq!(stacked(&[true, true, true, true]), vec![(0, 3)], "and a run to the end is still a run");
        assert_eq!(stacked(&[]), vec![]);
    }

    #[test]
    fn a_side_that_took_far_more_than_the_diagonal_is_an_imbalance() {
        // Ten bought against one sold a level beneath: the buyers were paying up.
        assert_eq!(imbalanced(10.0, 1.0, 1.0, 1.0, 10.0), (true, false));
        // The same on the other side of the book.
        assert_eq!(imbalanced(1.0, 10.0, 1.0, 1.0, 10.0), (false, true));
        // Evenly matched, whichever way it is read.
        assert_eq!(imbalanced(1.0, 1.0, 1.0, 1.0, 10.0), (false, false));
        // A tenth of a coin against a hundredth is ten times as much and still
        // nothing at all, on a bar that traded ten.
        assert_eq!(imbalanced(0.1, 0.0, 0.01, 0.0, 10.0), (false, false));
        // Nothing on the diagonal at all, and a side worth noticing: an
        // imbalance, since the other side was not there to take it.
        assert_eq!(imbalanced(5.0, 0.0, 0.0, 0.0, 10.0), (true, false));
    }

    #[test]
    fn a_quiet_bar_is_as_legible_as_the_busy_one_beside_it() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 100.0 + l as f32 * 100.0;
        let y = |p: f64| 300.0 - (p as f32 - 99.0) * 100.0;
        let view = View { dpr: 1.0, plot, bar_spacing: 60.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
        // One bar trades in hundreds, the next in tenths.
        let busy = Bar { time: 0, levels: vec![(100.0, 400.0, 100.0), (101.0, 50.0, 200.0)], ..Default::default() };
        let quiet = Bar { time: 60_000, levels: vec![(100.0, 0.4, 0.1), (101.0, 0.05, 0.2)], ..Default::default() };
        paint(&mut f, &view, &[(0.0, &busy), (1.0, &quiet)], Options { mode: Mode::Split, value_area: false, stats: 0, profile: false }, 1.0);
        // The strongest cell of each bar carries the same weight on screen.
        let alphas: Vec<u8> = f.colors.chunks_exact(4).map(|c| c[3]).collect();
        let strongest = *alphas.iter().max().unwrap();
        let faintest = *alphas.iter().min().unwrap();
        assert!(strongest > 240, "the loudest level of a bar is filled: {strongest}");
        assert!(faintest >= 55, "and the quietest is still visible, not a wash: {faintest}");
        assert_eq!(alphas.iter().filter(|a| **a > 240).count() % 6, 0, "each bar has its own loudest, filled the same");
    }

    #[test]
    fn each_mode_writes_what_it_is_about() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let wrote = |mode: Mode| {
            let mut f = Frame::default();
            f.begin(400.0, 300.0, 1.0, theme.background);
            let x = |l: f64| 200.0 + l as f32;
            let y = |p: f64| 300.0 - (p as f32 - 99.0) * 100.0;
            let view = View { dpr: 1.0, plot, bar_spacing: 80.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
            paint(&mut f, &view, &[(0.0, &bar())], Options { mode, value_area: false, stats: 0, profile: false }, 1.0);
            f.texts.iter().map(|t| t.text.clone()).collect::<Vec<_>>()
        };
        // The lowest level was 1 bought against 4 sold.
        assert!(wrote(Mode::Split).contains(&"4.00".to_string()) && wrote(Mode::Split).contains(&"1.00".to_string()), "both sides of it");
        assert!(wrote(Mode::Delta).contains(&"-3.00".to_string()), "the difference, and which way it went");
        assert!(wrote(Mode::Total).contains(&"5.00".to_string()), "everything that traded there");
        assert!(wrote(Mode::Cluster).contains(&"5.00".to_string()), "and beside its bar, the same");
    }

    #[test]
    fn bid_ask_writes_both_sides_on_one_cell_coloured_by_its_delta() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 200.0 + l as f32;
        let y = |p: f64| 300.0 - (p as f32 - 99.0) * 100.0;
        let view = View { dpr: 1.0, plot, bar_spacing: 90.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
        paint(&mut f, &view, &[(0.0, &bar())], Options { mode: Mode::BidAsk, value_area: false, stats: 0, profile: false }, 1.0);
        let wrote: Vec<String> = f.texts.iter().map(|t| t.text.clone()).collect();
        // The lowest level: 4 sold, 1 bought; written in that order, left to right.
        let sold = f.texts.iter().find(|t| t.text == "4.00").expect("what was sold");
        let bought = f.texts.iter().find(|t| t.text == "1.00").expect("what was bought");
        assert!(sold.x < bought.x, "sold on the left, bought on the right: {wrote:?}");
        assert_eq!(Mode::parse("bidask"), Mode::BidAsk);
        assert_eq!(Mode::parse(""), Mode::BidAsk, "the default, as footprints are read");
    }

    #[test]
    fn narrow_columns_still_carry_numbers_where_they_fit() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 200.0 + l as f32 * 30.0;
        let y = |p: f64| 300.0 - (p as f32 - 99.0) * 12.0;
        // Thirty pixels apart: no candle and no outlines, but room for a figure.
        let view = View { dpr: 1.0, plot, bar_spacing: 30.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
        assert!(compact(30.0));
        let busy = Bar { time: 0, levels: vec![(100.0, 27_000_000.0, 4_000_000.0), (101.0, 1_000_000.0, 8_000_000.0)], ..Default::default() };
        paint(&mut f, &view, &[(0.0, &busy)], Options { mode: Mode::BidAsk, value_area: true, stats: 0, profile: false }, 1.0);
        assert!(!f.texts.is_empty(), "small numbers rather than none");
        assert!(f.texts.iter().all(|t| t.size >= SMALLEST_NUMBER), "never smaller than can be read");
    }

    #[test]
    fn a_table_row_shows_every_bar_s_figure_or_none() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 200.0 + l as f32 * 14.0;
        let y = |p: f64| 300.0 - (p as f32 - 99.0) * 6.0;
        let view = View { dpr: 1.0, plot, bar_spacing: 14.0, table: 130.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
        // One bar whose figures are short and one whose figures are long.
        let short_bar = Bar { time: 0, levels: vec![(100.0, 1.0, 1.0)], ..Default::default() };
        let long_bar = Bar { time: 1, levels: vec![(100.0, 4_420_000.0, 1_130_000.0)], max_delta: 3_290_000.0, min_delta: -1_170_000.0 };
        paint(&mut f, &view, &[(0.0, &short_bar), (1.0, &long_bar)], Options { mode: Mode::Delta, value_area: false, stats: ALL_ROWS, profile: false }, 1.0);
        for name in TABLE_ROWS {
            let row_y = f.texts.iter().find(|t| t.text == name).map(|t| t.y);
            let Some(row_y) = row_y else { continue };
            let count = f.texts.iter().filter(|t| (t.y - row_y).abs() < 0.5 && t.text != name).count();
            assert!(count == 0 || count == 2, "{name}: {count} of 2 figures written");
        }
    }

    #[test]
    fn zoomed_out_a_column_is_colour_alone_on_finer_rows() {
        assert!(!compact(READABLE_SPACING as f32) && compact(8.0));
        assert!((row_target(READABLE_SPACING as f32) - READABLE_ROW).abs() < f32::EPSILON);
        let narrow = row_target(8.0);
        assert!((COMPACT_ROW..READABLE_ROW).contains(&narrow), "about as tall as the column is wide: {narrow}");
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        for mode in [Mode::BidAsk, Mode::Split, Mode::Cluster, Mode::Delta] {
            let mut f = Frame::default();
            f.begin(400.0, 300.0, 1.0, theme.background);
            let x = |l: f64| 200.0 + l as f32 * 8.0;
            let y = |p: f64| 300.0 - (p as f32 - 99.0) * 6.0;
            let view = View { dpr: 1.0, plot, bar_spacing: 8.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
            let busy = Bar { time: 0, levels: (0..20).map(|i| (100.0 + f64::from(i), if i % 3 == 0 { 30.0 } else { 1.0 }, 2.0)).collect(), ..Default::default() };
            paint(&mut f, &view, &[(0.0, &busy)], Options { mode, value_area: true, stats: 0, profile: false }, 1.0);
            assert!(f.texts.is_empty(), "{mode:?}: no numbers on a few pixels");
            // A cell is two triangles, two for Split's halves; an outline would add four thin rectangles more.
            let cells = if mode == Mode::Split { 2 } else { 1 };
            assert_eq!(f.colors.len() / 4, busy.levels.len() * 6 * cells, "{mode:?}: its own cells, every outline dropped");
        }
    }

    #[test]
    fn the_profile_writes_what_traded_at_each_price_on_screen() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 100.0 + l as f32 * 80.0;
        // Seventy pixels to the price, so all three rows are on screen.
        let y = |p: f64| 300.0 - (p as f32 - 99.0) * 70.0;
        let view = View { dpr: 1.0, plot, bar_spacing: 80.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
        let (one, two) = (bar(), bar());
        paint(&mut f, &view, &[(0.0, &one), (1.0, &two)], Options { mode: Mode::Delta, value_area: false, stats: 0, profile: true }, 1.0);
        // Both bars summed: 10, 6 and 17 by price, against the right edge.
        for total in [10.0, 6.0, 17.0] {
            let text = short(total);
            assert!(f.texts.iter().any(|t| t.text == text && t.x > plot.right() - plot.w * PROFILE_SHARE), "{text} by the edge");
        }
    }

    #[test]
    fn a_cluster_number_sits_wholly_on_its_bar_or_wholly_past_it() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 200.0 + l as f32;
        let y = |p: f64| 300.0 - (p as f32 - 99.0) * 100.0;
        let view = View { dpr: 1.0, plot, bar_spacing: 80.0, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
        paint(&mut f, &view, &[(0.0, &bar())], Options { mode: Mode::Cluster, value_area: false, stats: 0, profile: false }, 1.0);
        let s = slot(200.0, 80.0);
        let loudest = bar().levels.iter().map(|(_, b, s)| b + s).fold(0.0_f64, f64::max);
        for (_, buy, sell) in &bar().levels {
            let text = short(buy + sell);
            let written = f.texts.iter().find(|t| t.text == text).expect("every level writes its volume");
            let end = s.cells + s.cells_width * ((buy + sell) / loudest) as f32;
            let width = text.chars().count() as f32 * 6.0 / theme.font_px * written.size;
            let on = written.x + width <= end + 0.5;
            let past = written.x >= end;
            assert!(on || past, "{text} straddles the end of its bar: x {} width {width} end {end}", written.x);
        }
    }

    #[test]
    fn a_wide_bar_carries_its_numbers_and_a_narrow_one_only_its_cells() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let paint_at = |spacing: f32| {
            let mut f = Frame::default();
            f.begin(400.0, 300.0, 1.0, theme.background);
            let x = |l: f64| 200.0 + l as f32;
            // A hundred pixels to the price, so the rows are tall.
            let y = |p: f64| 300.0 - (p as f32 - 99.0) * 100.0;
            let view = View { dpr: 1.0, plot, bar_spacing: spacing, table: 0.0, char_width: 6.0, theme: &theme, x: &x, y: &y };
            paint(&mut f, &view, &[(0.0, &bar())], Options { mode: Mode::Split, value_area: false, stats: 0, profile: false }, 1.0);
            f
        };
        let wide = paint_at(80.0);
        assert!(wide.texts.iter().any(|t| t.text == "8.00"), "the loudest level writes what it was");
        assert!(wide.texts.len() >= 6, "both sides of every level: {:?}", wide.texts.len());

        let narrow = paint_at(6.0);
        assert!(narrow.texts.is_empty(), "no room for numbers, so none are drawn");
        assert!(narrow.vertex_count() > 0, "the cells are still there");
    }

    #[test]
    fn rows_join_onto_round_steps_and_keep_every_coin() {
        let bar = Bar { time: 0, levels: vec![(100.0, 1.0, 2.0), (101.0, 3.0, 0.5), (102.0, 0.25, 4.0), (103.0, 1.0, 1.0)], max_delta: 2.0, min_delta: -3.0 };
        let joined = grouped(&bar, 2.0);
        assert_eq!(joined.levels, vec![(100.0, 4.0, 2.5), (102.0, 1.25, 5.0)]);
        assert_eq!((joined.max_delta, joined.min_delta), (2.0, -3.0), "the bar's own figures go with it");
    }

    #[test]
    fn fitted_rows_are_the_finest_round_grouping_that_reads() {
        let near = |a: f64, b: f64| (a - b).abs() < 1e-9;
        // Ten pixels to the dollar: one dollar is ten, two are twenty.
        let y = |p: f64| 1000.0 - p as f32 * 10.0;
        assert!(near(row_step(&y, 100.0, 1.0, true, READABLE_ROW), 2.0));
        assert!(near(row_step(&y, 100.0, 0.1, true, READABLE_ROW), 2.0), "from a finer grid, the same round step");
        // Half a pixel to the dollar: fifty a row.
        let y = |p: f64| 1000.0 - p as f32 * 0.5;
        assert!(near(row_step(&y, 100.0, 1.0, true, READABLE_ROW), 50.0));
        // Two thirds of a pixel: twenty is thirteen pixels, twenty-five is the row.
        let y = |p: f64| 1000.0 - p as f32 * 0.65;
        assert!(near(row_step(&y, 100.0, 1.0, true, READABLE_ROW), 25.0));
        // Never two and a half steps: a row is whole levels.
        let y = |p: f64| 1000.0 - p as f32 * 7.0;
        assert!(near(row_step(&y, 100.0, 1.0, true, READABLE_ROW), 5.0));
        assert!(near(row_step(&y, 100.0, 1.0, false, READABLE_ROW), 1.0), "set by the reader, the grid stands");
    }

    #[test]
    fn a_wide_slot_has_a_thin_candle_at_its_left_and_the_cells_beside_it() {
        let wide = slot(100.0, 80.0);
        assert!(wide.candle_width >= 3.0 && wide.candle < wide.cells, "the candle first: {wide:?}");
        assert!(wide.cells + wide.cells_width <= wide.left + wide.width + 0.01, "the cells within the slot: {wide:?}");
        let narrow = slot(100.0, 10.0);
        assert_eq!(narrow.candle_width, 0.0, "too narrow for both, the cells take it all");
        assert_eq!((narrow.cells, narrow.cells_width), (narrow.left, narrow.width));
    }

    #[test]
    fn the_table_under_the_bars_says_what_each_came_to() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let x = |l: f64| 200.0 + l as f32;
        let y = |p: f64| 200.0 - (p as f32 - 99.0) * 40.0;
        let view = View { dpr: 1.0, plot, bar_spacing: 80.0, table: table_height(TABLE_ROW, plot.h, ALL_ROWS), char_width: 6.0, theme: &theme, x: &x, y: &y };
        // Eleven bought and five and a half sold; on the way the delta reached six and fell to minus one.
        let bar = Bar { max_delta: 6.0, min_delta: -1.0, ..bar() };
        paint(&mut f, &view, &[(0.0, &bar)], Options { mode: Mode::Delta, value_area: false, stats: ALL_ROWS, profile: false }, 1.0);
        let texts: Vec<&str> = f.texts.iter().map(|t| t.text.as_str()).collect();
        for figure in ["16.5", "+5.50", "+33%", "+6.00", "-1.00"] {
            assert!(texts.contains(&figure), "{figure} is written: {texts:?}");
        }
        assert_eq!([short(1_366_000_000.0), short(-2_191_000_000.0), short(999_400_000.0)], ["1.37B", "-2.19B", "999M"], "past a thousand million, in B");
        // Each cell the bar's whole width, touching its row's next: no gap between them.
        let fills: Vec<f32> = f.positions.chunks(2).map(|p| p[0]).filter(|px| (*px - 160.0).abs() < 0.5 || (*px - 240.0).abs() < 0.5).collect();
        assert!(!fills.is_empty(), "a cell from one bar's edge to the next");
    }

    #[test]
    fn the_table_holds_only_the_rows_left_shown() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let x = |l: f64| 200.0 + l as f32;
        let y = |p: f64| 200.0 - (p as f32 - 99.0) * 40.0;
        let bar = Bar { max_delta: 6.0, min_delta: -1.0, ..bar() };
        // Volume and delta % alone: two rows, one under the other, nothing between them.
        let stats = 0b00101;
        let table = table_height(20.0, plot.h, stats);
        assert_eq!(table, 40.0);
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        let view = View { dpr: 1.0, plot, bar_spacing: 80.0, table, char_width: 6.0, theme: &theme, x: &x, y: &y };
        paint(&mut f, &view, &[(0.0, &bar)], Options { mode: Mode::Delta, value_area: false, stats, profile: false }, 1.0);
        let written: Vec<(&str, f32)> = f.texts.iter().filter(|t| t.clip == Some(plot)).map(|t| (t.text.as_str(), t.y)).collect();
        assert_eq!(written, [("16.5", 270.0), ("+33%", 290.0)]);
        let mut names = Frame::default();
        names.begin(500.0, 300.0, 1.0, theme.background);
        table_names(&mut names, &theme, Rect { x: 400.0, y: 0.0, w: 80.0, h: 300.0 }, (260.0, table), 12.0, 0.6, stats);
        let names: Vec<(&str, f32)> = names.texts.iter().map(|t| (t.text.as_str(), t.y)).collect();
        assert_eq!(names, [("Vol", 270.0), ("Delta %", 290.0)], "each beside its own figures");
        assert_eq!([percent(19.4, 3), percent(-41.0, 3), percent(19.4, 2), percent(-41.0, 1), percent(-0.3, 3)], ["+19%", "-41%", "19%", "-41", "0%"]);
    }

    #[test]
    fn nothing_the_bars_write_reaches_into_the_table() {
        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let table = table_height(TABLE_ROW, plot.h, ALL_ROWS);
        let top = plot.bottom() - table;
        let mut f = Frame::default();
        f.begin(400.0, 300.0, 1.0, theme.background);
        // Right of the names' column, which takes the table's left as its rows grow.
        let x = |l: f64| 160.0 + l as f32;
        // A row 24 tall, the bar's rows reaching from above the table's top to under it.
        let y = |p: f64| top - (p as f32 - 101.0) * 24.0;
        let view = View { dpr: 1.0, plot, bar_spacing: 80.0, table, char_width: 6.0, theme: &theme, x: &x, y: &y };
        let bar = Bar { levels: vec![(98.0, 7.0, 1.0), (99.0, 6.0, 1.0), (100.0, 5.0, 1.0), (101.0, 4.0, 1.0), (102.0, 3.0, 1.0)], ..Default::default() };
        paint(&mut f, &view, &[(0.0, &bar)], Options { mode: Mode::Total, value_area: false, stats: ALL_ROWS, profile: true }, 1.0);
        let table_text = |t: &&crate::paint::TextCmd| t.clip == Some(plot);
        assert_eq!(f.texts.iter().filter(table_text).count(), TABLE_ROWS.len(), "a figure a row, in the table; the names stand in the price scale");
        for text in f.texts.iter().filter(|t| !table_text(t)) {
            assert_eq!(text.clip.map(|c| c.bottom()), Some(top), "{} stops at the table", text.text);
            assert!(text.y < top + 24.0, "{} is of a row above the table", text.text);
        }
        // The rows wholly under its top are not written at all, in the bar or in the profile.
        let written: Vec<&str> = f.texts.iter().filter(|t| !table_text(t)).map(|t| t.text.as_str()).collect();
        assert!(!written.contains(&"8.00") && !written.contains(&"7.00"), "{written:?}");
        assert!(written.contains(&"5.00"), "the rows above it still are: {written:?}");
    }

    #[test]
    fn the_table_s_names_stand_in_the_price_scale() {
        let theme = Theme::default();
        let mut f = Frame::default();
        f.begin(500.0, 300.0, 1.0, theme.background);
        let axis = Rect { x: 400.0, y: 0.0, w: 80.0, h: 300.0 };
        table_names(&mut f, &theme, axis, (230.0, 70.0), 12.0, 0.6, ALL_ROWS);
        let names: Vec<&str> = f.texts.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(names, TABLE_ROWS);
        assert!(f.texts.iter().all(|t| t.x >= axis.x && t.clip == Some(axis)));
        assert!(f.texts.iter().all(|t| t.x + t.text.chars().count() as f32 * 0.6 * t.size <= axis.right()), "none is cut by the scale's edge");
        let mut short = Frame::default();
        short.begin(500.0, 300.0, 1.0, theme.background);
        table_names(&mut short, &theme, axis, (280.0, 20.0), 12.0, 0.6, ALL_ROWS);
        assert!(short.texts.is_empty(), "rows too short for a name carry none");
    }

    #[test]
    fn the_table_stays_within_half_the_plot_and_its_figures_grow_with_it() {
        assert_eq!(table_height(40.0, 1000.0, ALL_ROWS), 200.0);
        assert_eq!(table_height(40.0, 300.0, ALL_ROWS), 150.0, "half the plot at most");
        assert_eq!(table_row_for(10.0, 1000.0, ALL_ROWS), 10.0, "a row as short as still reads");
        assert_eq!(table_row_for(5000.0, 1000.0, ALL_ROWS), 40.0, "and no taller than this");
        assert_eq!(table_row_for(5000.0, 300.0, ALL_ROWS), 30.0, "what half the plot allows is what is kept");

        let theme = Theme::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 1000.0 };
        let sizes = |row: f32| {
            let mut f = Frame::default();
            f.begin(400.0, 1000.0, 1.0, theme.background);
            let x = |l: f64| 200.0 + l as f32;
            let y = |p: f64| 200.0 - (p as f32 - 99.0) * 40.0;
            let view = View { dpr: 1.0, plot, bar_spacing: 90.0, table: table_height(row, plot.h, ALL_ROWS), char_width: 6.0, theme: &theme, x: &x, y: &y };
            paint(&mut f, &view, &[(0.0, &bar())], Options { mode: Mode::Delta, value_area: false, stats: ALL_ROWS, profile: false }, 1.0);
            f.texts.iter().find(|t| t.text == "16.5").map(|t| t.size).expect("the volume is written")
        };
        assert!(sizes(30.0) > sizes(18.0) && sizes(18.0) > sizes(12.0));
        assert_eq!(sizes(40.0), TABLE_TEXT, "however tall the row");
    }
}
