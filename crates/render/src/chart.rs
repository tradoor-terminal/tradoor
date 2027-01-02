// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto and contributors, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

//! The chart: data, view, interaction, and the frame that draws them.


use tradoor_core::num::Within;
use tradoor_core::chart::{cut_front, engine_series_with, EngineSeries};
use tradoor_core::indicators::Series;
use tradoor_core::line::Line;
use tradoor_core::format::{format_billions, format_compact, format_countdown, format_price, format_turnover, format_volume, letters, price_precision, three_figures, whole};
use tradoor_core::live::LiveBar;
use tradoor_core::indicators::profile::value_area;
use tradoor_core::indicators::bar_delta;
use tradoor_core::studies::{anchor_period, compute_study_with, idle_study, open_interest_live, parse_studies, ComputedStudy, Group, LineStyle, LineType, Pattern, StudyFill, StudyInputs, StudyKind, StudySpec, Tone, source_price, FROM_EDGE, RIGHT_EDGE};
use tradoor_core::time::{DAY, HOUR};
use tradoor_core::{Candle, ChartTimeframe, Interval};
use tradoor_core::timeframe::Source;

use crate::color::Color;
use crate::drawings::{self, Anchor, Dash, DrawingKind, DrawingShape, DrawingStyle, Placed, Profile, MAX_POINTS};
use crate::footprint;
use crate::geometry::{distance_to_segment, logical_to_time, time_to_logical};
use crate::paint::{Align, Baseline, Frame, GAP, Marks, Rect};
use crate::scale::{PriceScale, ScaleMode, TimeScale, MIN_BAR_SPACING};
use crate::tpo;
use crate::theme::Theme;
use crate::ticks;

const TIME_AXIS_HEIGHT: f32 = 22.0;
/// What the reader turned off or on around the chart, a bit each in `chart/labels` (LABEL_KEYS in
/// the page's theme.ts): up to the crosshair's lines, what is written unless its bit says not to.
const NO_LAST: u32 = 1;
const NO_COUNTDOWN: u32 = 1 << 1;
const NO_EDGE: u32 = 1 << 2;
const NO_ALERTS: u32 = 1 << 3;
const NO_CROSS_PRICE: u32 = 1 << 4;
const NO_CROSS_TIME: u32 = 1 << 5;
const NO_TIMES: u32 = 1 << 6;
const NO_CROSS_LINES: u32 = 1 << 7;
/// Labels at their own price, one over another, rather than stacked clear of each other.
const OVERLAPPING: u32 = 1 << 8;
/// Every indicator's newest value on the axis, and its last one on screen.
const VALUES: u32 = 1 << 9;
const EDGES: u32 = 1 << 10;
/// The highest and the lowest price on screen and the last day's close: each named on the axis, and a line across.
const HIGH_LOW: u32 = 1 << 11;
const HIGH_LOW_LINES: u32 = 1 << 12;
const DAY_CLOSE: u32 = 1 << 13;
const DAY_CLOSE_LINE: u32 = 1 << 14;
/// Every indicator's name, beside its value.
const NAMES: u32 = 1 << 15;
/// The best bid and the best ask: each named on the axis, and a line across.
const QUOTES: u32 = 1 << 16;
const QUOTE_LINES: u32 = 1 << 17;
/// The day of the week beside a date on the time axis.
const WEEKDAYS: u32 = 1 << 18;
/// The most of a name written there, in letters.
const NAME_CHARS: usize = 24;
const MIN_AXIS_WIDTH: f32 = 56.0;
const MIN_PANE_HEIGHT: f32 = 40.0;
const SEPARATOR_GRAB: f32 = 4.0;
/// A finger takes the footprint table's top edge from further off.
const TABLE_EDGE_TOUCH: f32 = 12.0;
/// A chart opens on this many bars: all of them at once makes every candle a
/// hairline, which shows the trend and nothing about any setup.
const DEFAULT_VISIBLE_BARS: f64 = 150.0;
/// Fewer bars than this open spaced as if there were this many: a few candles, not slivers.
const FEW_BARS: f64 = 30.0;
/// The most bars a chart of 15 minutes or shorter shows at once, zoomed all
/// the way out — its draw distance. A frame costs what the bars on screen
/// cost, and a minute chart zoomed out to half a pixel a bar drew 4,800 of
/// them, three times as many as at this. Longer charts zoom out to `MIN_BAR_SPACING`.
const MAX_SHOWN_SHORT_BARS: f64 = 1_500.0;
const SHORT_BAR_MS: i64 = 15 * 60_000;
/// The least of the least spacing a reader may set (Settings and the minimap's menu, "Minimum bar
/// spacing"), in place of both of those: any number the reader wants, held only off zero.
const LEAST_BAR_SPACING: f64 = 0.0001;
const RIGHT_MARGIN_BARS: f64 = 2.0;
/// The tradoor mark's size, in CSS pixels.
const MARK: f32 = 34.0;

/// Whether a study's figures move with the forming bar. VWAP levels read their
/// own hourly and daily bars; volume delta waits for a bar's buyers, which only
/// a closed one reports.
fn reads_bars(kind: StudyKind) -> bool {
    !matches!(kind, StudyKind::VwapLevels | StudyKind::VolumeDelta | StudyKind::VisibleProfile | StudyKind::LiqLevels | StudyKind::Flow | StudyKind::Formula)
}

/// The bars a study is worked out over: the closed ones and the forming one,
/// but closed alone for volume delta, and for open interest, which folds the
/// forming bar in itself.
fn study_bars<'a>(kind: StudyKind, closed: &'a [Candle], bars: &'a [Candle]) -> &'a [Candle] {
    if matches!(kind, StudyKind::OpenInterest | StudyKind::VolumeDelta) { closed } else { bars }
}

/// How often, at most, a tick within the forming bar moves the indicators:
/// with months of minutes held, they take milliseconds.
const SETTLE_MS: i64 = 100;

/// The bars a study is first worked out over on a tick, doubled until they
/// agree with the whole; from half of all the bars on, it is the whole.
const TAIL: usize = 512;

/// `part`, a series worked out over the bars from `from` on, over `whole` from
/// its middle on — where it agrees with `whole` there, so that the bars before
/// were enough to settle it. Averages that carry all of history converge on the
/// whole's figures; one anchored further back than the part reaches does not.
///
/// `whole` is first laid to where `part` ends, so bars just come in, closed or forming, are written too:
/// past the newest bar for a line moved on, as a cloud's are.
fn splice(whole: &mut Line, part: &Series, from: usize) -> bool {
    let mid = part.len() / 2;
    let whole = whole.change(from + mid);
    whole.resize(from + part.len(), None);
    let near = |(a, b): (&Option<f64>, &Option<f64>)| match (a, b) {
        (Some(a), Some(b)) => (a - b).abs() <= 1e-9 * a.abs().max(b.abs()),
        (a, b) => a == b,
    };
    if !whole[from + mid..].iter().zip(&part[mid..]).take(8).all(near) {
        return false;
    }
    whole[from + mid..].copy_from_slice(&part[mid..]);
    true
}

/// `study` worked out again over the last `tail` bars alone and spliced over its figures (see
/// `splice`), the tail doubled until the two agree; from half of all the bars on, it is the whole.
/// The tail it took.
fn respliced(spec: &StudySpec, study: &mut ComputedStudy, bars: &[Candle], inputs: &StudyInputs, mut tail: usize) -> usize {
    let n = bars.len();
    loop {
        let at = if tail * 2 < n { n - tail } else { 0 };
        let part = compute_study_with(spec, &bars[at..], inputs);
        if at == 0 {
            *study = part;
        } else if !(part.lines.len() == study.lines.len() && study.lines.iter_mut().zip(&part.lines).all(|(w, p)| splice(&mut w.values, &p.values, at))) {
            tail *= 2;
            continue;
        }
        return tail;
    }
}

/// Whether a study's figures can be spliced from its last bars (`respliced`): lines alone. CVD is a
/// sum from its anchor, which the last bars alone never agree on, and its candles are no line to
/// splice; open interest folds the forming bar in itself; sessions, levels and swings are drawn
/// whole, and figures told in words or a script's art are worked out over all the bars.
fn splices(spec: &StudySpec, study: &ComputedStudy) -> bool {
    !matches!(spec.kind, StudyKind::OpenInterest | StudyKind::Cvd)
        && !study.lines.is_empty()
        && study.candles.is_empty()
        && study.boxes.is_empty()
        && study.segments.is_empty()
        && study.markers.is_empty()
        && study.stats.is_empty()
        && study.art.is_none()
}

/// Whether a study's figures stand however far back the bars begin, once warmed up: those
/// a window slid on splices. The rest count from the first bar held (CVD, Multi-VWAP, Key
/// Levels) and are worked out whole over the bars held.
fn anchorless(kind: StudyKind) -> bool {
    matches!(kind, StudyKind::Ema | StudyKind::Sma | StudyKind::Bb | StudyKind::Rsi | StudyKind::StochRsi | StudyKind::Macd | StudyKind::Atr | StudyKind::Keltner | StudyKind::Supertrend | StudyKind::Ichimoku | StudyKind::Vwap)
}

/// Where the mark stands: bottom left of the price pane, where it has room —
/// above `bottom`, the footprint's stats table where it is shown, whose names it covered.
fn mark_at(plot: Rect, bottom: f32) -> Option<(f32, f32)> {
    (plot.w >= 160.0 && bottom - plot.y >= 110.0).then(|| (plot.x + 12.0, bottom - 12.0 - MARK))
}

/// How many bars past the last one a key level still in force runs, unless its settings say otherwise.
const LEVEL_AHEAD_BARS: f64 = 8.0;
/// How far past the right edge names are placed too: which of them have room is settled there, not as they come into view.
const NAMES_PAST: f32 = 600.0;
const CLICK_SLOP: f32 = 5.0;
/// A fingertip rolls further than a mouse moves in a click: past five pixels a
/// tap read as a slide, and a tool's point was not placed.
const TAP_SLOP: f32 = 12.0;
/// How far a press on a picked drawing may move and still be a click on it.
const SHAPE_SLOP: f32 = 3.0;
/// How near an anchor handle counts as grabbing it.
const HANDLE_HIT: f32 = 9.0;
const HIT_TOLERANCE: f32 = 8.0;
/// How near an indicator's line the pointer picks it.
const PICK_PX: f32 = 5.0;
/// A weak magnet takes a bar's open, high, low or close within this many pixels.
const MAGNET_PX: f32 = 14.0;
/// How near an alert's line the pointer must be to take it. A hairline is hard
/// to hit, so the grab reaches further than the line is drawn.
const ALERT_HIT_PX: f32 = 7.0;
/// And a finger held on one, broader than a pointer and covering what it aims at.
const ALERT_HOLD_PX: f32 = 16.0;

/// The magnet: anchors placed or dragged land on a bar's open, high,
/// low or close — when near one (weak, elsewhere on a whole tick) or always
/// (strong) — and on the bar's own time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Magnet {
    Off,
    Weak,
    Strong,
}
const BRUSH_SAMPLE: f32 = 3.0;
/// How long a liquidation stays in the feed before it is gone.
const LIQUIDATION_TTL: i64 = 5_000;
/// A new hit slides the stack up over this long, and fades in as it arrives.
const LIQUIDATION_ENTER: i64 = 260;
/// The fade at the end of a hit's five seconds.
const LIQUIDATION_FADE: i64 = 900;
/// Rows of the feed that fit before the chart starts disappearing behind it.
const LIQUIDATION_ROWS: usize = 10;
/// Pings held at once; older ones drop off even before their time is up.
const MAX_LIQUIDATIONS: usize = 400;
/// Ask for older history once fewer than this many bars remain off the left edge.
const HISTORY_MARGIN_BARS: f64 = 80.0;

/// Volume candles: the bars before one whose mean volume its own is held against, and the widest it gets by it, in
/// columns.
const WIDE_OVER: usize = 50;
const WIDEST: f64 = 2.0;

#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// The last anchor landed; the page saves it. A `text` drawing still needs its label.
    /// `pane`: the lower pane it was drawn in, `None` for the price pane.
    DrawingCreated { kind: DrawingKind, points: Vec<Anchor>, pane: Option<Group> },
    SelectionChanged(Option<i64>),
    DeleteRequested(i64),
    /// Moved or reshaped by hand; the page saves its new anchors.
    DrawingChanged { id: i64, points: Vec<Anchor> },
    /// A table, an emoji or a picture pulled to another width on screen.
    DrawingSized { id: i64, size: f32 },
    /// Double-clicked; the page opens its label for editing.
    EditRequested(i64),
    /// A click within a shape that was picked already, clear of its edge: its words are typed there.
    Inside(i64),
    /// A tool finished or was cancelled; the palette falls back to select.
    ToolFinished,
    /// The view is near the oldest bar held.
    NeedHistory { before: i64 },
    /// The newest bars are asked for by a chart holding a stretch of the past (`set_apart`).
    Newest,
    PaneWeightsChanged(String),
    /// The footprint's table was dragged: how tall a row of it now stands.
    FootprintTableChanged(f32),
    /// Every pane follows the bars on screen again, or one stopped doing so.
    AutoScaleChanged(bool),
    /// A price alert's line was dragged to a new price.
    AlertMoved { id: i64, price: f64 },
}

/// The page's file of figures (web/src/engine/figures.ts): a kind, by its place among them all, then its plot's corner, width and height, a bar's width,
/// how tall a bar is or how wide the drawing, its marks (`Chart::make`), its id, where the plot starts on the page, and its points. Back come three numbers a point.
pub type Made = fn(u32, &[f64]) -> Vec<f64>;

/// A minute whose taker flow ran hard one way, marked where it traded.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FlowMark {
    pub at: i64,
    pub price: f64,
    /// Net dollars, or coins as the reader counts: buyers took more above zero, sellers below.
    pub net: f64,
    /// How large it is drawn, before the room its number takes (web/src/lib/flow.ts).
    pub r: f32,
}

/// A flow mark on screen: its place in the list, where it is, how large, and whether its number is in it.
struct FlowSpot {
    at: usize,
    x: f32,
    y: f32,
    r: f32,
    numbered: bool,
}

/// An active price alert, drawn as a level across the price pane.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AlertLine {
    pub id: i64,
    pub price: f64,
    /// Its own colour, opacity and all; the theme's alert colour when none.
    pub color: Option<Color>,
    pub dash: Dash,
    pub width: f32,
}

impl AlertLine {
    /// A level as alerts are drawn unless styled: the theme's colour, dashed, a pixel wide.
    pub fn at(id: i64, price: f64) -> Self {
        Self { id, price, color: None, dash: Dash::Dashed, width: 1.0 }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cursor {
    Default,
    Crosshair,
    Pointer,
    Grabbing,
    Move,
    ColResize,
    RowResize,
    NsResize,
}

impl Cursor {
    pub fn css(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Crosshair => "crosshair",
            Self::Pointer => "pointer",
            Self::Grabbing => "grabbing",
            Self::Move => "move",
            Self::ColResize => "ew-resize",
            Self::RowResize => "row-resize",
            Self::NsResize => "ns-resize",
        }
    }
}

/// The OHLC readout for the bar under the pointer, or the newest bar.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Legend {
    pub index: Option<usize>,
    pub time: i64,
    pub ohlc: String,
    pub change: String,
    pub up: bool,
    pub volume: String,
    /// `(studyId:lineKey, formatted value)`.
    pub values: Vec<(String, String)>,
    /// The pointer over the price pane: its y and the price there, for the
    /// page's add-alert button on the price axis.
    pub cursor: Option<(f32, f64)>,
    /// The crosshair's level line with it, and its price: the pointer's own, or where the magnet holds it.
    pub cross: (f32, f64),
    /// Where the price axis starts.
    pub axis_x: f32,
    /// Where the bar under the pointer stands, for a line the page holds on it.
    pub bar_x: Option<f32>,
    /// The alert line under the pointer, and its y.
    pub alert: Option<(i64, f32)>,
    /// A line the page drew that a drag acts on (an order system's), under the pointer, and its y.
    pub live: Option<(i64, f32)>,
    /// The flow mark under the pointer: which one, and where it sits.
    pub flow: Option<(usize, f32, f32)>,
    /// The footprint cell under the pointer, as the screen groups it, for the
    /// page to hang its reading on.
    pub footprint: Option<FootprintCell>,
    /// The TPO profile under the pointer, for the page's menu on it.
    pub tpo: Option<tpo::Hover>,
    /// Where the page stands the owl over the chart, its top left, and the theme's inks.
    pub mark: Option<(f32, f32, Color, Color)>,
    /// Each pane below the price pane, by its group, and where its top stands:
    /// for the page to list a pane's studies at its own top. True for a strip
    /// under the candles, inside the price pane: no pane to move, fold or maximize.
    pub panes: Vec<(&'static str, f32, bool)>,
}

/// One footprint row under the pointer: its bar, the prices it covers, what
/// was bought and sold there, and where it sits.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FootprintCell {
    pub time: i64,
    pub price: f64,
    pub step: f64,
    pub buy: f64,
    pub sell: f64,
    pub x: f32,
    pub y: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct StudyMeta {
    pub id: String,
    pub label: String,
    pub group: &'static str,
    pub hidden: bool,
    /// `(studyId:lineKey, label, colour, width)` as they draw now, the reader's
    /// style applied. A width of 0 is not stroked: it only carries values for
    /// the legend and the axis.
    pub lines: Vec<(String, String, Color, f32)>,
    pub stats: Vec<(String, String)>,
}

/// The exchanges' marks as the page numbers them (web/src/lib/mark-order.ts MARK_ORDER): a script's
/// line named after one wears its mark on the axis.
const MARK_NAMES: [&str; 26] = ["binance", "bybit", "okx", "bitget", "gate", "htx", "bitfinex", "aster", "lighter", "kraken", "deribit", "hyperliquid", "coinbase", "bitstamp", "bingx", "blofin", "bitunix", "upbit", "bithumb", "kucoin", "cryptocom", "hashkey", "mexc", "woofi", "nado", "poloniex"];

/// Whether a name `w` wide has room at `x`, `y` among those written, and then it is one of them.
/// They come from the newest back: only the nearest few can be in its way.
#[inline(never)]
fn roomy(names: &mut Vec<[f32; 3]>, x: f32, w: f32, y: f32, h: f32) -> bool {
    let free = names.iter().rev().take(48).all(|n| (n[2] - y).abs() >= h || n[0] > x + w + 2.0 || n[0] + n[1] + 2.0 < x);
    if free {
        names.push([x, w, y]);
    }
    free
}

/// A line through `points` in its pattern.
fn stroke(f: &mut Frame, scale: &PriceScale, points: &[(f32, f32)], width: f32, color: Color, pattern: Pattern) {
    match pattern {
        Pattern::Dashed => return f.dashed_polyline(points, width, color, 6.0, 4.0),
        Pattern::Dotted => return f.dashed_polyline(points, width, color, width.max(1.5), 3.0),
        Pattern::Area => shade(f, scale, points, color),
        _ => {}
    }
    f.polyline(points, width, color);
}

/// The ground under a line, down to zero or to the foot of the pane where zero is below it.
fn shade(f: &mut Frame, scale: &PriceScale, points: &[(f32, f32)], color: Color) {
    let zero = scale.y(0.0).within(scale.top, scale.top + scale.height);
    f.area(points, zero as f32, scale.height as f32, color);
}

/// Volume by price over the bars on screen.
struct VisibleProfile {
    low: f64,
    step: f64,
    up: Vec<f64>,
    down: Vec<f64>,
    total: Vec<f64>,
    poc: usize,
    /// The rows holding the value area, lowest and highest.
    area: (usize, usize),
}

impl VisibleProfile {
    /// The middle of the point of control's row, or an edge of the value area.
    fn level(&self, key: &str) -> Option<f64> {
        match key {
            "poc" => Some(self.low + self.step * (self.poc as f64 + 0.5)),
            "vah" => Some(self.low + self.step * (self.area.1 + 1) as f64),
            "val" => Some(self.low + self.step * self.area.0 as f64),
            _ => None,
        }
    }
}

/// The server's estimated liquidations by price: dollars a row, rows `step`
/// apart from `low`, all exchanges summed.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LiqLadder {
    pub low: f64,
    pub step: f64,
    pub long: Vec<f64>,
    pub short: Vec<f64>,
}

/// What the reader changed of how a study or layer draws, per chart: a plot's
/// colour, width and whether it shows, and the numbers a layer takes.
#[derive(Clone, Debug, Default, PartialEq)]
struct Styles(Vec<(String, String, PlotStyle)>);

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct PlotStyle {
    color: Option<Color>,
    width: Option<f32>,
    off: bool,
    pattern: Option<Pattern>,
    number: Option<f64>,
}

impl Styles {
    /// `owner/plot=colour,width,off,pattern` or `owner/plot=number`, by `;`. What does
    /// not read is left at its default: a setting from a newer page must not
    /// break an older engine.
    fn parse(raw: &str) -> Self {
        let mut out = Vec::new();
        for record in raw.split(';') {
            let Some((owner, value)) = record.split_once('=') else { continue };
            let Some((owner, plot)) = owner.split_once('/') else { continue };
            let mut parts = value.split(',');
            let first = parts.next().unwrap_or_default();
            let style = match parts.next() {
                Some(width) => PlotStyle { color: Color::parse(first), width: tradoor_core::format::parse_number(width).map(|w| w as f32).filter(|w| (0.5..=8.0).contains(w)), off: parts.next() == Some("1"),
                    // As a script's `style` counts them: 4 is its dots, which a line cannot be told to be.
                    pattern: match parts.next().map(str::as_bytes) {
                        Some(b"0") => Some(Pattern::Solid),
                        Some(b"1") => Some(Pattern::Dashed),
                        Some(b"2") => Some(Pattern::Dotted),
                        Some(b"3") => Some(Pattern::Step),
                        Some(b"5") => Some(Pattern::Area),
                        _ => None,
                    },
                    number: None,
                },
                None => PlotStyle { number: tradoor_core::format::parse_number(first).filter(|n| n.is_finite()), ..PlotStyle::default() },
            };
            out.push((owner.to_string(), plot.to_string(), style));
        }
        Self(out)
    }

    fn of(&self, owner: &str, plot: &str) -> PlotStyle {
        self.0.iter().find(|(o, p, _)| o == owner && p == plot).map_or_else(PlotStyle::default, |e| e.2)
    }

    fn color(&self, owner: &str, plot: &str, default: Color) -> Color {
        self.of(owner, plot).color.unwrap_or(default)
    }

    fn number(&self, owner: &str, key: &str, default: f64) -> f64 {
        self.of(owner, key).number.unwrap_or(default)
    }

    /// The ribbon's fast and slow lengths.
    fn lengths(&self) -> (usize, usize) {
        let length = |owner, key, default| self.number(owner, key, default).within(2.0, 1000.0) as usize;
        (length("ribbon", "fast", 12.0), length("ribbon", "slow", 25.0))
    }
}

/// What the pointer is on that the chart itself draws another way for it: while it stays the same,
/// a pointer moving is the crosshair's layer alone (`render_over`), and nothing under it.
#[derive(Clone, Copy, Default, PartialEq)]
struct Pointed {
    profile: Option<usize>,
    flow: Option<usize>,
    drawing: Option<i64>,
    alert: Option<i64>,
    table: bool,
}

/// What the chart as last drawn leaves for the layer over it.
#[derive(Default)]
struct Kept {
    pointed: Pointed,
    /// The time axis's labels, and where they stand.
    times: Vec<(f32, String)>,
    guides: Vec<Guide>,
    /// Prices named on the scale: drawings', profiles', alerts'.
    tags: Vec<(f64, Color)>,
    /// What the trading lines' own tags cover, over the plot: an indicator's name gives way there.
    held: Vec<Rect>,
    /// Prices named beside the scale too: the high and the low on screen, the last day's close.
    levels: [f64; 3],
    /// Where the volume stands, its height, the most it reaches there, and its colours.
    volume: Option<(f32, f32, f64, Color, Color)>,
    /// The ribbon's two colours, while it is drawn.
    ribbon: Option<[Color; 2]>,
    /// The level lines the indicators drew, for a click on one: whose, from where to where, and how high.
    lines: Vec<(usize, f32, f32, f32)>,
}

/// The second `now` is in, one that a countdown writes alike throughout: on the dot it is still the one before.
fn second_of(now: i64) -> i64 {
    (now - 1).div_euclid(1000)
}

/// No level set, lower or upper.
const NO_GUIDES: [f64; 2] = [f64::NAN; 2];

/// A level line across a lower pane, `boxed` where its value stands on the scale.
struct Guide {
    pane: usize,
    level: f64,
    color: Color,
    width: f32,
    boxed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct PaneState {
    weight: f64,
    auto: bool,
    margins: (f64, f64),
    manual: Option<(f64, f64)>,
}

impl PaneState {
    fn default_for(group: Group) -> Self {
        match group {
            Group::Price => Self { weight: 3.0, auto: true, margins: (0.2, 0.1), manual: None },
            _ => Self { weight: 1.0, auto: true, margins: (0.08, 0.08), manual: None },
        }
    }
}

/// Each pane's state. A short list rather than a tree map, as a tree weighs
/// several kB of wasm for each type it holds.
#[derive(Clone, Debug, Default)]
struct PaneStates(Vec<(Group, PaneState)>);

impl PaneStates {
    fn get(&self, group: &Group) -> Option<&PaneState> {
        self.0.iter().find(|e| e.0 == *group).map(|e| &e.1)
    }

    fn get_mut(&mut self, group: &Group) -> Option<&mut PaneState> {
        self.0.iter_mut().find(|e| e.0 == *group).map(|e| &mut e.1)
    }

    /// The group's, made with its defaults if it has none.
    fn entry(&mut self, group: Group) -> &mut PaneState {
        let at = self.0.iter().position(|e| e.0 == group).unwrap_or_else(|| {
            self.0.push((group, PaneState::default_for(group)));
            self.0.len() - 1
        });
        &mut self.0[at].1
    }

    fn insert(&mut self, group: Group, state: PaneState) {
        *self.entry(group) = state;
    }

    fn iter_mut(&mut self) -> impl Iterator<Item = (&Group, &mut PaneState)> {
        self.0.iter_mut().map(|e| (&e.0, &mut e.1))
    }

    fn values_mut(&mut self) -> impl Iterator<Item = &mut PaneState> {
        self.0.iter_mut().map(|e| &mut e.1)
    }

    fn values(&self) -> impl Iterator<Item = &PaneState> {
        self.0.iter().map(|e| &e.1)
    }
}

impl std::ops::Index<&Group> for PaneStates {
    type Output = PaneState;
    fn index(&self, group: &Group) -> &PaneState {
        // Every pane has a state.
        self.get(group).unwrap()
    }
}

/// Hidden layer and study ids: a handful.
#[derive(Clone, Debug, Default)]
struct Hidden(Vec<String>);

impl Hidden {
    fn contains(&self, id: &str) -> bool {
        self.0.iter().any(|h| h == id)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct PaneView {
    group: Group,
    plot: Rect,
    scale: PriceScale,
    /// A script's overlay: laid over the foot of the candle pane rather than stacked under it.
    over: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Drag {
    None,
    /// Pressed on a plot. It is a click until it moves past the slop, then a pan.
    Press { start: (f32, f32), last_x: f32, last_y: f32, pane: usize, panning: bool },
    PriceAxis { pane: usize, last_y: f32 },
    TimeAxis { last_x: f32 },
    Separator { lower: usize, last_y: f32 },
    /// The footprint table's top edge, held `grab` below or above where it stands.
    Table { grab: f32 },
    Brush { last: (f32, f32) },
    /// Moving a whole drawing, or one of its anchors.
    Shape { id: i64, last: (f32, f32), moved: bool },
    Anchor { id: i64, index: usize, moved: bool },
    /// Moving a price alert's level.
    Alert { id: i64, moved: bool },
    /// A finger held still: the crosshair follows it and nothing pans, and with
    /// a tool armed, lifting it places the next anchor where it was aimed.
    Held,
    /// Pressed with a tool armed: a drag places its next anchors in one gesture.
    Draw { kind: DrawingKind, start: Anchor, start_px: (f32, f32), moved: bool },
    /// A finger on a chart whose crosshair is pinned: the crosshair moves by the
    /// finger's motion, not to the finger, and a tap is the crosshair's.
    Nudge { start: (f32, f32), last: (f32, f32), moved: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Zone {
    Plot(usize),
    PriceAxis(usize),
    TimeAxis,
    Separator(usize),
    Outside,
}

/// A position closed out by the exchange, drawn as a ping beside the candles.
#[derive(Clone, Copy, Debug)]
struct Liquidation {
    usd: f64,
    /// A long was liquidated — someone was sold out of the market.
    long: bool,
    /// Which exchange's mark the row carries, as the text layer numbers them.
    mark: u8,
    /// When it reached us, for the fade.
    at: i64,
}

/// The most profiles a TPO chart opens on — the current one and the ones before
/// it, to be read against one another; fewer when square blocks would not fit.
const TPO_OPENING_SESSIONS: usize = 14;
/// The price pane's room above TPO profiles — clear of the legend, as a footprint
/// keeps — and below them, as a share of its height.
const TPO_MARGINS: (f64, f64) = (0.1, 0.05);
/// Profiles shown before the price pane is laid out to fit them square.
const TPO_FALLBACK_SESSIONS: usize = 8;
/// The fewest profiles a TPO chart opens on: a week of a daily chart.
const TPO_FEWEST_SESSIONS: usize = 6;
/// The fewest columns of room right of the last profile.
const TPO_RIGHT_COLUMNS: f64 = 6.0;
/// A TPO chart zooms out much further than candles: a week of 15-minute
/// brackets is 672 bars, and a profile is read by its shape, not its bars.
const TPO_MIN_SPACING: f64 = 0.05;

/// The closed bars' highs, lows and volumes joined in blocks of 8, 16, 32 and on: built as a chart is
/// first zoomed out so far that bars share a pixel, so that a column reads a few blocks, not every bar
/// under it. A million bars read each frame were most of its time.
struct Blocks(Vec<Vec<[f64; 3]>>);

const BLOCK: usize = 8;

fn join3(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0].max(b[0]), a[1].min(b[1]), a[2].max(b[2])]
}

/// The highest high, lowest low and largest volume of closed bars `a..=b`: the widest block that
/// starts at each step and ends by `b`, single bars where none does (all of them without blocks).
fn span(blocks: Option<&Blocks>, candles: &[Candle], a: usize, b: usize) -> [f64; 3] {
    let levels = blocks.map_or(&[][..], |b| &b.0);
    let (mut out, mut i) = ([f64::NEG_INFINITY, f64::INFINITY, 0.0], a);
    while i <= b {
        // A block starts where its size divides the bar: so many of its last bits are 0.
        let level = ((b + 1 - i).ilog2().min(i.trailing_zeros()) as usize).checked_sub(3).map_or(usize::MAX, |n| n.min(levels.len().saturating_sub(1)));
        match levels.get(level).and_then(|l| l.get(i >> (level + 3))) {
            Some(block) => (out, i) = (join3(out, *block), i + (BLOCK << level)),
            None => {
                let c = &candles[i];
                (out, i) = (join3(out, [c.high, c.low, c.volume]), i + 1);
            }
        }
    }
    out
}

impl Blocks {
    fn build(candles: &[Candle]) -> Self {
        let mut level: Vec<[f64; 3]> = candles.chunks_exact(BLOCK).map(|c| c.iter().fold([f64::NEG_INFINITY, f64::INFINITY, 0.0], |m, c| join3(m, [c.high, c.low, c.volume]))).collect();
        let mut levels = Vec::new();
        while level.len() >= 2 {
            let next = level.chunks_exact(2).map(|p| join3(p[0], p[1])).collect();
            levels.push(std::mem::replace(&mut level, next));
        }
        levels.push(level);
        Self(levels)
    }
}

/// A pixel column: the first and last bar it holds, and the x it is drawn at.
type Column = (usize, usize, f32);

/// A profile's busiest row, the lowest of equals, and the rows its value area runs between.
fn levels_of(rows: &[f64], share: f64) -> (usize, (usize, usize)) {
    let poc = (0..rows.len()).fold(0, |m, r| if rows[r] > rows[m] { r } else { m });
    (poc, value_area(rows, poc, share))
}

/// What a drawing adds up over closed bars, kept from frame to frame: months of
/// minutes added up again in each were most of what a frame took.
#[derive(Clone)]
struct Sums {
    /// Of which bars, and how: the times of the first and the last, then the drawing's own.
    of: [f64; 5],
    /// The low and high of those bars, and the low and high the rows were laid over.
    span: [f64; 4],
    /// A profile's buying, a row each, then its selling, then both; other drawings' few sums.
    sums: Vec<f64>,
    /// A profile's POC and the rows its value area runs between, as they stood at each bar.
    path: Vec<f64>,
}

#[derive(Clone, Copy, Debug)]
struct Bar {
    time: i64,
    open: f64,
    high: f64,
    low: f64,
    close: f64,
    volume: f64,
    live: bool,
}

pub struct Chart {
    theme: Theme,
    char_width: f32,
    width: f32,
    height: f32,
    dpr: f32,
    timeframe: ChartTimeframe,
    candles: Vec<Candle>,
    /// The daily bars behind them, when the chart's own bars are longer.
    days: Vec<Candle>,
    /// Hourly and daily bars for VWAP levels, which reach further back than the chart's own.
    level_bars: [Vec<Candle>; 2],
    times: Vec<f64>,
    live: Option<LiveBar>,
    /// The closed bars and the forming one after them: what the indicators read,
    /// so their lines run to the last candle drawn and move with it.
    bars: Vec<Candle>,
    /// The forming bar moved since the indicators last read it. They are worked
    /// out again as it is drawn, not once a trade, and within one bar at most
    /// every `SETTLE_MS`.
    live_stale: bool,
    settled_at: i64,
    /// The forming bar the studies were last worked out with, by open time.
    studied_live: Option<i64>,
    /// How many of the last bars each study is worked out over on a tick
    /// within the forming bar; see `TAIL`.
    tails: Vec<usize>,
    liquidations: Vec<Liquidation>,
    /// Added to a time before it is written on the axis: the reader's time zone.
    utc_offset: i64,
    /// `Some(period)` draws TPO profiles, one a period, in place of candles.
    tpo: Option<tpo::Period>,
    tpo_settings: tpo::Settings,
    /// Profiles expanded, merged and split by hand.
    tpo_edits: tpo::Edits,
    tpo_profiles: Option<tpo::Profiles>,
    /// Volume by price inside each bar, as the page fetched it, oldest first.
    footprint: Vec<footprint::Bar>,
    /// The finest price a footprint row covers, the same for every bar on screen.
    footprint_grid: f64,
    /// Whether the rows are fitted to the zoom, grouping the grid as it needs;
    /// otherwise each covers the grid as the reader set it.
    footprint_fitted: bool,
    /// A bar replay is under way.
    replay: bool,
    /// The bars held are a stretch of the past, its last one not the market's: see `set_apart`.
    apart: bool,
    /// A bar's time, and where on the plot the next layout puts it back.
    view_pin: Option<(i64, f64)>,
    /// Pixels a column and columns right of the newest bar the next opening
    /// takes in place of a screenful of bars: a saved or default view.
    view_wanted: Option<(f64, f64)>,
    /// The reader's own default view, which a double-click on the time axis goes to.
    view_default: Option<(f64, f64)>,
    /// Whether those columns stand in for the candles.
    footprint_shown: bool,
    /// How a level reads, and what else a column carries.
    footprint_options: footprint::Options,
    /// How tall a row of the footprint's table stands.
    footprint_table_row: f32,
    /// The footprint's levels price has not been back to, where the options ask for them.
    footprint_naked: footprint::Naked,
    /// The highest and lowest price of every bar held, worked out once the bars change.
    extent: Option<(f64, f64)>,
    /// The bars joined in blocks, for a chart zoomed out past a bar a pixel (`Blocks`).
    blocks: Option<Blocks>,
    /// How many of the first bars have their widths, as volume candles, in the time scale's warp (`widen`).
    widened: usize,
    precision: usize,
    precision_override: Option<usize>,
    /// Prices counted in billions, written `1.75T` and `761.80B`: the market-cap indices.
    billions: bool,
    engine: EngineSeries,
    study_specs: Vec<StudySpec>,
    styles: Styles,
    /// The visible profile's point of control and value area edges as last drawn,
    /// for the legend: working the rows out twice a frame is a waste.
    profile_levels: std::cell::Cell<Option<[Option<f64>; 3]>>,
    /// Closed bars from before those held, for the drawings that add bars up from further back:
    /// they are in no study and nothing is drawn of them. Those the chart holds too are passed over.
    before: Vec<Candle>,
    sums: std::cell::RefCell<Vec<Sums>>,
    /// Summed open interest from the server, as `(time, [o, h, l, c])` steps.
    open_interest: Vec<(i64, [f64; 4])>,
    /// The liquidation levels study's ladder, from the server.
    liq_levels: LiqLadder,
    studies: Vec<ComputedStudy>,
    /// The reader's formulas, worked out by the page's formula module and drawn as studies are.
    formulas: Vec<ComputedStudy>,
    hidden: Hidden,
    log_scale: bool,
    /// The price pane upside down.
    invert_scale: bool,
    /// The price scale at the left edge: drawn as usual, then the sides swapped.
    axis_left: bool,
    /// The scale counts from the first bar on screen, whose close is a hundred: that less this is written, -100 for per cent.
    counts: Option<f64>,
    /// The price pane fits its bars alone, whatever its indicators reach.
    bars_only: bool,
    /// Price to bar ratio locked: the prices a pixel holds for the bars one holds, 0 until taken from the chart,
    /// and the height a zoom about the pointer holds still.
    ratio: Option<f64>,
    ratio_at: Option<f64>,
    /// The best bid and ask as last sent, NaN for none.
    quote: [f64; 2],
    /// The lower panes' order, top first, as the last weights named them; one not named goes after.
    pane_order: Vec<Group>,
    /// Stoch RSI in a pane of its own rather than in RSI's.
    pct_apart: bool,
    time: TimeScale,
    view_ready: bool,
    /// A span of time asked to fill the plot, framed again as bars arrive — a
    /// market opens on a few bars and fills in behind them — until the reader
    /// moves the view or another is asked for.
    span: Option<(i64, i64)>,
    /// Off for bars the tape cuts (ticks, ranges): no clock closes them.
    countdown: bool,
    pane_state: PaneStates,
    /// The views boxes were zoomed in from, the last one last: bars' width, room at the right, the price axes.
    zoomed: Vec<(f64, f64, PaneStates)>,
    /// Makes a drawing's lines of its points, or draws it itself (`DrawingKind::is_made`, `is_sticker`).
    made: Made,
    panes: Vec<PaneView>,
    axis_width: f32,
    crosshair: Option<(f32, f32)>,
    /// Another chart's crosshair time, in a layout that keeps them in step:
    /// its vertical line and time label, where this chart has no crosshair of its own.
    linked_cross: Option<i64>,
    alerts: Vec<AlertLine>,
    /// The alert a click picked: only it is moved by a drag with a mouse, so a
    /// press that only grazes a line on its way to pan leaves the line be.
    selected_alert: Option<i64>,
    /// Minutes whose flow ran hard, the hardest first, as the page sent them.
    flow: Vec<FlowMark>,
    /// Another market's candles are on the way; these are the last one's.
    loading: bool,
    drag: Drag,
    drawings: Vec<DrawingShape>,
    selected: Option<i64>,
    /// The indicator picked, by its id or its layer's: drawn thicker or brighter. The page's to say; empty with none.
    picked: String,
    tool: Option<DrawingKind>,
    /// The style a new drawing of the armed tool gets, so its draft looks the part.
    tool_style: DrawingStyle,
    /// Shift held: lines being drawn or reshaped stay level.
    shift: bool,
    /// Which way Shift last held a trendline: upright, or level.
    upright: std::cell::Cell<bool>,
    /// What `drawing_at` last found, and where: asked for again and again as the pointer moves, until the chart is drawn anew.
    under: std::cell::Cell<Option<(f32, f32, Option<i64>)>>,
    /// Where drawing anchors are pulled: nowhere, a bar's price when near it, or always.
    magnet: Magnet,
    /// Ctrl held: a strong magnet for as long as it is while drawing, whichever is chosen.
    ctrl: bool,
    /// The press under way is a finger's, not a mouse's.
    touch_input: bool,
    /// A tap showed the crosshair on a touch screen: it stays until the next tap.
    pinned: bool,
    placed: Vec<Anchor>,
    draft: Option<DrawingShape>,
    /// The pane the drawing being placed is in: its first anchor's.
    draw_pane: usize,
    events: Vec<Event>,
    history_asked: Option<i64>,
    message: Option<String>,
    dirty: bool,
    /// The crosshair is elsewhere: its layer is drawn again, and the chart only where it points at something else.
    moved: bool,
    last_second: i64,
    /// When the liquidation feed was last drawn, for a hit that has settled or gone since.
    feed_at: i64,
    feed_dirty: bool,
    cursor: Cursor,
    frame: Frame,
    kept: Kept,
    /// The crosshair, the scales and the countdown, over the chart: a pointer moving or a second
    /// gone by redraws them, not every candle and study under them.
    over: Frame,
    /// The liquidation feed, on a layer of its own over the chart: a hit sliding
    /// in or fading redraws a few rows, not every candle and study under them.
    feed: Frame,
}

impl Chart {
    pub fn new(timeframe: ChartTimeframe) -> Self {
        Self {
            theme: Theme::default(),
            char_width: 6.6,
            width: 0.0,
            height: 0.0,
            dpr: 1.0,
            timeframe,
            candles: Vec::new(),
            times: Vec::new(),
            live: None,
            bars: Vec::new(),
            live_stale: false,
            settled_at: 0,
            studied_live: None,
            tails: Vec::new(),
            liquidations: Vec::new(),
            utc_offset: 0,
            tpo: None,
            tpo_settings: tpo::Settings::default(),
            tpo_edits: tpo::Edits::default(),
            tpo_profiles: None,
            footprint: Vec::new(),
            footprint_grid: 0.0,
            footprint_fitted: true,
            replay: false,
            apart: false,
            view_pin: None,
            view_wanted: None,
            view_default: None,
            footprint_shown: false,
            footprint_options: footprint::Options::default(),
            footprint_table_row: footprint::TABLE_ROW,
            footprint_naked: footprint::Naked::default(),
            extent: None,
            blocks: None,
            widened: 0,
            precision: 2,
            precision_override: None,
            billions: false,
            engine: engine_series_with(&[], Styles::default().lengths()),
            study_specs: Vec::new(),
            styles: Styles::default(),
            profile_levels: std::cell::Cell::new(None),
            before: Vec::new(),
            sums: std::cell::RefCell::default(),
            days: Vec::new(),
            level_bars: [Vec::new(), Vec::new()],
            open_interest: Vec::new(),
            liq_levels: LiqLadder::default(),
            studies: Vec::new(),
            formulas: Vec::new(),
            hidden: Hidden::default(),
            log_scale: false,
            invert_scale: false,
            axis_left: false,
            counts: None,
            bars_only: false,
            ratio: None,
            ratio_at: None,
            quote: [f64::NAN; 2],
            pane_order: Vec::new(),
            pct_apart: false,
            time: TimeScale::new(),
            view_ready: false,
            span: None,
            countdown: true,
            pane_state: PaneStates::default(),
            zoomed: Vec::new(),
            made: |_, _| Vec::new(),
            panes: Vec::new(),
            axis_width: MIN_AXIS_WIDTH,
            crosshair: None,
            linked_cross: None,
            alerts: Vec::new(),
            flow: Vec::new(),
            loading: false,
            drag: Drag::None,
            drawings: Vec::new(),
            tool_style: DrawingStyle::default(),
            shift: false,
            upright: std::cell::Cell::default(),
            under: std::cell::Cell::default(),
            magnet: Magnet::Off,
            ctrl: false,
            touch_input: false,
            pinned: false,
            selected: None,
            picked: String::new(),
            selected_alert: None,
            tool: None,
            placed: Vec::new(),
            draw_pane: 0,
            draft: None,
            events: Vec::new(),
            history_asked: None,
            message: None,
            dirty: true,
            moved: false,
            last_second: 0,
            feed_at: 0,
            feed_dirty: false,
            cursor: Cursor::Crosshair,
            frame: Frame::default(),
            kept: Kept::default(),
            over: Frame { stroked: true, ..Frame::default() },
            feed: Frame::default(),
        }
    }

    /// Mark the chart for one more paint, when something it does not own changed.
    pub fn touch(&mut self) {
        self.dirty = true;
    }

    // ------------------------------------------------------------------ inputs

    pub fn theme(&self) -> &Theme {
        &self.theme
    }

    pub fn set_theme_value(&mut self, key: &str, value: &str) -> bool {
        let ok = self.theme.set(key, value);
        self.dirty |= ok;
        ok
    }

    /// The width of one glyph of the axis font, measured by the backend. Axis
    /// labels are monospace, so this sizes every label box exactly.
    /// Whether the price axis counts down to the bar's close.
    pub fn set_countdown(&mut self, on: bool) {
        if on != self.countdown {
            self.countdown = on;
            self.touch();
        }
    }

    pub fn set_char_width(&mut self, width: f32) {
        if width > 1.0 {
            self.char_width = width;
            self.touch();
        }
    }

    pub fn resize(&mut self, width: f32, height: f32, dpr: f32) {
        self.width = width.max(0.0);
        self.height = height.max(0.0);
        self.dpr = dpr.max(0.5);
        // The feed's layer is sized as it is drawn: a new size draws it again too.
        self.feed_dirty = true;
        self.touch();
    }

    /// Waiting on another market's candles: what is drawn is the market just
    /// left, dimmed, rather than an empty chart — the wait is the same, but the
    /// eye keeps its place.
    pub fn set_loading(&mut self, loading: bool) {
        if self.loading != loading {
            self.loading = loading;
            self.touch();
        }
    }

    /// Shown in place of the chart while there are no bars.
    pub fn set_message(&mut self, message: Option<String>) {
        self.message = message;
        self.touch();
    }

    pub fn timeframe(&self) -> ChartTimeframe {
        self.timeframe
    }

    pub fn set_timeframe(&mut self, timeframe: ChartTimeframe) {
        if timeframe != self.timeframe {
            self.timeframe = timeframe;
            self.view_ready = false;
            self.live = None;
            self.sync_bars();
            self.live_stale = true;
            self.placed.clear();
            self.draft = None;
            // The old bars' footprint would stand between the new candles until
            // the page's fetch for these lands.
            self.footprint.clear();
            self.touch();
        }
    }

    /// Replace the closed bars. Older bars prepended keep the view where it is:
    /// the right offset is measured from the newest bar, which has not moved.
    pub fn set_candles(&mut self, candles: Vec<Candle>) {
        let old_first = self.candles.first().map(|c| c.open_time);
        // The bars held, less those the window slid past (`cut`), and some closed after
        // them: those alone are new, and the studies are spliced from their last bars as
        // a tick splices them.
        let held = self.candles.len();
        let cut = candles.first().map_or(held, |c| self.candles.iter().take_while(|h| h.open_time < c.open_time).count());
        let kept = held - cut;
        let appended = kept > 0 && candles.len() > kept && candles[..kept] == self.candles[cut..];
        self.candles = candles;
        self.footprint_naked.stale();
        self.extent = None;
        self.blocks = None;
        self.times = self.candles.iter().map(|c| c.open_time as f64).collect();
        if let (Some(live), Some(last)) = (self.live, self.candles.last()) {
            if live.open_time <= last.open_time {
                self.live = None;
            }
        }
        if self.candles.first().map(|c| c.open_time) != old_first {
            self.history_asked = None;
        }
        self.precision = price_precision(self.candles.iter().rev().take(2000).flat_map(|c| [c.open, c.high, c.low, c.close]));
        self.bars.clone_from(&self.candles);
        self.sync_bars();
        if !appended || cut > 0 {
            self.widened = 0;
        }
        if appended {
            self.extend_engine(cut, kept);
            self.restudy(false, Some(cut));
        } else {
            self.sums.get_mut().clear();
            self.refresh_engine();
            self.studies = self.compute_studies(&self.study_specs);
        }
        self.studied_live = self.live.map(|l| l.open_time);
        self.live_stale = false;
        if self.candles.is_empty() {
            self.view_ready = false;
            // Another market on its way: the last one's footprint is not its.
            self.footprint.clear();
        }
        if let Some((from, to)) = self.span {
            self.frame_span(from, to);
        }
        self.touch();
    }

    fn refresh_engine(&mut self) {
        self.engine = engine_series_with(&self.bars, self.styles.lengths());
    }

    /// The same from bar `from` on, `cut` bars taken off the front first and those
    /// between standing as they were worked out; all of them where those have an
    /// average to come yet.
    fn extend_engine(&mut self, cut: usize, from: usize) {
        if !self.engine.extend_from(&self.bars, self.styles.lengths(), cut, from) {
            self.refresh_engine();
        }
    }

    /// The same after a tick within the forming bar: its own figures alone.
    fn move_engine(&mut self) {
        self.extend_engine(0, self.bars.len().saturating_sub(1));
    }

    /// How the reader has the studies and layers drawn; see `Styles::parse`.
    pub fn set_styles(&mut self, raw: &str) {
        let styles = Styles::parse(raw);
        if styles == self.styles {
            return;
        }
        let lengths = styles.lengths() != self.styles.lengths();
        self.styles = styles;
        if lengths {
            self.refresh_engine();
        }
        self.feed_dirty = true;
        self.touch();
    }

    /// The daily bars the chart's own were folded from, for the levels that open
    /// inside a longer bar. Empty where the chart's bars are a day or shorter.
    pub fn set_days(&mut self, days: Vec<Candle>) {
        if self.days == days {
            return;
        }
        self.days = days;
        self.refresh_studies(StudyKind::KeyLevels);
        self.touch();
    }

    /// See `before`.
    pub fn set_before(&mut self, bars: Vec<Candle>) {
        self.before = bars;
        self.sums.get_mut().clear();
        self.touch();
    }

    /// How many of `before` the chart does not hold.
    fn older(&self) -> usize {
        self.candles.first().map_or(0, |first| self.before.partition_point(|c| c.open_time < first.open_time))
    }

    /// Closed bar `i`, counted from the oldest of `before`, `older` of which the chart does not hold.
    fn closed(&self, older: usize, i: usize) -> &Candle {
        if i < older { &self.before[i] } else { &self.candles[i - older] }
    }

    /// Where a drawing's `time` is among those: its first bar from there on, at `logical` where the chart holds it.
    fn first_from(&self, shape: &DrawingShape, older: usize, time: f64, logical: f64) -> usize {
        if logical >= 0.0 || older == 0 {
            return older + logical.ceil().max(0.0) as usize;
        }
        let i = self.before[..older].partition_point(|c| (c.open_time as f64) < time);
        // Drawn on a shorter timeframe, it stands on the bar that holds it.
        let held = shape.timeframe.is_some_and(|tf| bar_span(tf) < bar_span(self.timeframe)) && i > 0 && self.timeframe.end(self.before[i - 1].open_time) as f64 > time;
        i - usize::from(held)
    }

    /// The bars a drawing adds up: how many are `older`, the first, the one after the last closed, and the forming bar where it is among them.
    fn added(&self, shape: &DrawingShape, a: (f64, f64), b: (f64, f64)) -> Option<(usize, usize, usize, Option<Bar>)> {
        let (a, b) = if a.1 <= b.1 { (a, b) } else { (b, a) };
        let (older, n) = (self.older(), self.candles.len());
        let from = self.first_from(shape, older, a.0, a.1);
        let to = if b.1 >= 0.0 { older + b.1.floor() as usize + 1 } else { self.before[..older].partition_point(|c| c.open_time as f64 <= b.0) };
        let live = self.bar(n).filter(|_| to > older + n && from <= older + n);
        let to = to.min(older + n);
        (from < to || live.is_some()).then_some((older, from.min(to), to, live))
    }

    /// The sums kept `of` some bars.
    fn kept(&self, of: [f64; 5]) -> Option<Sums> {
        self.sums.borrow().iter().find(|s| s.of == of).cloned()
    }

    fn keep(&self, sums: &Sums) {
        let mut all = self.sums.borrow_mut();
        // A drawing pulled wider leaves its sums behind at every step.
        if all.len() > 30 {
            all.clear();
        }
        all.retain(|s| s.of != sums.of);
        all.push(sums.clone());
    }

    /// `n` sums of closed bars `from` to `to`, each bar's share put in by `add`: kept, or added up now.
    fn sum(&self, of: [f64; 5], n: usize, older: usize, bars: std::ops::Range<usize>, add: &dyn Fn(&mut [f64], usize, &Candle)) -> Vec<f64> {
        self.kept(of).unwrap_or_else(|| {
            let mut sums = Sums { of, span: [0.0; 4], sums: vec![0.0; n], path: Vec::new() };
            bars.for_each(|i| add(&mut sums.sums, i, self.closed(older, i)));
            self.keep(&sums);
            sums
        }).sums
    }

    /// VWAP levels' hourly bars, or with `daily` their daily ones.
    pub fn set_level_bars(&mut self, daily: bool, bars: Vec<Candle>) {
        let held = &mut self.level_bars[usize::from(daily)];
        if *held != bars {
            *held = bars;
            self.refresh_studies(StudyKind::VwapLevels);
            self.touch();
        }
    }

    pub fn candles(&self) -> &[Candle] {
        &self.candles
    }

    /// The forming bar, drawn after the closed ones. The indicators read it too,
    /// as the bar it is so far: their last values move with it until it closes.
    pub fn set_live(&mut self, live: Option<LiveBar>) {
        let live = live.filter(|l| self.candles.last().is_none_or(|c| l.open_time > c.open_time));
        if live != self.live {
            // A trade at a price the bar has already seen moves its volume alone:
            // with no volume drawn and no study to read it, nothing on screen
            // changes and nothing is redrawn.
            let unseen = live.zip(self.live).is_some_and(|(a, b)| a.open_time == b.open_time && (a.open, a.high, a.low, a.close) == (b.open, b.high, b.low, b.close))
                && self.hidden.contains("volume")
                && self.tpo().is_none()
                && !self.footprint_shown
                && self.time.warp.is_empty()
                && self.studies.iter().all(|s| self.hidden.contains(&s.id));
            self.live = live;
            self.sync_bars();
            if unseen {
                return;
            }
            self.live_stale = true;
            self.touch();
        }
    }

    /// The forming bar as a candle after the closed ones, or none.
    fn sync_bars(&mut self) {
        self.bars.truncate(self.candles.len());
        if let Some(l) = self.live {
            self.bars.push(Candle { open_time: l.open_time, open: l.open, high: l.high, low: l.low, close: l.close, volume: l.volume, quote_volume: None, taker_buy: None });
        }
    }

    /// The indicators worked out again with the forming bar as it now stands.
    /// A bar just opened has them all worked out whole. A tick within it moves
    /// the last figures alone: the closed bars stand, and working months of
    /// minutes out again on every trade was more than a frame has. So each is
    /// worked out over the last bars only, as few as agree with the whole.
    fn settle_live(&mut self, now: i64) {
        let same_bar = self.live.is_some() && self.live.map(|l| l.open_time) == self.studied_live;
        if !self.live_stale || same_bar && now - self.settled_at < SETTLE_MS {
            return;
        }
        self.live_stale = false;
        self.settled_at = now;
        self.studied_live = self.live.map(|l| l.open_time);
        // The ribbon and the long average: a bar just opened adds its own figures to
        // those of the closed bars; a tick moves the last alone, from the bar before's,
        // and nothing while neither is drawn.
        if !same_bar {
            self.extend_engine(0, self.candles.len());
        } else if !self.hidden.contains("ribbon") {
            self.move_engine();
        }
        self.restudy(same_bar, None);
    }

    /// The studies worked out again: spliced from their last bars where they can be
    /// (`respliced`), whole where they cannot. A tick (`same_bar`) moves none that
    /// read bars of their own, or stand as the bar opened. Bars just closed (`cut`,
    /// those the window slid past) move every study, those that read the closed bars
    /// alone too; a window slid on splices the anchorless alone.
    fn restudy(&mut self, same_bar: bool, cut: Option<usize>) {
        self.tails.resize(self.studies.len(), TAIL);
        let inputs = StudyInputs { open_interest: &self.open_interest, live: self.live.map(|l| (l.open_time, l.close)), days: &self.days, hourly: &self.level_bars[0], daily: &self.level_bars[1] };
        for ((spec, study), kept) in self.study_specs.iter().zip(self.studies.iter_mut()).zip(self.tails.iter_mut()) {
            let oi = spec.kind == StudyKind::OpenInterest;
            // Sessions, levels and swings stand as the bar opened.
            let drawn = !(study.boxes.is_empty() && study.segments.is_empty() && study.markers.is_empty());
            if self.hidden.contains(&study.id) || cut.is_none() && (!reads_bars(spec.kind) || same_bar && (drawn || oi && open_interest_live(spec, study, &self.candles, &inputs))) {
                continue;
            }
            let cut = cut.unwrap_or(0);
            if reads_bars(spec.kind) && splices(spec, study) && (cut == 0 || anchorless(spec.kind)) {
                for line in &mut study.lines {
                    cut_front(line.values.change(if cut > 0 { 0 } else { usize::MAX }), cut);
                }
                *kept = respliced(spec, study, &self.bars, &inputs, *kept);
            } else {
                *study = compute_study_with(spec, study_bars(spec.kind, &self.candles, &self.bars), &inputs);
            }
        }
    }

    /// The liquidation levels study's ladder.
    pub fn set_liq_levels(&mut self, ladder: LiqLadder) {
        self.liq_levels = ladder;
        self.touch();
    }

    /// Summed open interest, `(time, [open, high, low, close])` steps oldest first.
    pub fn set_open_interest(&mut self, steps: Vec<(i64, [f64; 4])>) {
        self.open_interest = steps;
        self.refresh_studies(StudyKind::OpenInterest);
        self.touch();
    }

    /// Recompute the shown studies of one kind, after what they read changed.
    fn refresh_studies(&mut self, kind: StudyKind) {
        if !self.study_specs.iter().any(|s| s.kind == kind) {
            return;
        }
        let inputs = StudyInputs { open_interest: &self.open_interest, live: self.live.map(|l| (l.open_time, l.close)), days: &self.days, hourly: &self.level_bars[0], daily: &self.level_bars[1] };
        for (spec, study) in self.study_specs.iter().zip(self.studies.iter_mut()) {
            if spec.kind == kind && !self.hidden.contains(&study.id) {
                *study = compute_study_with(spec, study_bars(kind, &self.candles, &self.bars), &inputs);
            }
        }
    }

    fn study_inputs(&self) -> StudyInputs<'_> {
        StudyInputs { open_interest: &self.open_interest, live: self.live.map(|l| (l.open_time, l.close)), days: &self.days, hourly: &self.level_bars[0], daily: &self.level_bars[1] }
    }

    /// Every study worked out but the hidden ones, which wait until shown.
    fn compute_studies(&self, specs: &[StudySpec]) -> Vec<ComputedStudy> {
        let inputs = self.study_inputs();
        specs.iter().map(|s| if self.hidden.contains(&s.id()) { idle_study(s) } else { compute_study_with(s, study_bars(s.kind, &self.candles, &self.bars), &inputs) }).collect()
    }

    /// One liquidation, to ping beside the candles until it fades.
    /// A hit for the feed: what it cost, which side was closed out, and which
    /// exchange it happened on. Where and when it traded do not place it — the
    /// feed stacks hits in the order they arrive.
    pub fn push_liquidation(&mut self, usd: f64, long: bool, mark: u8, at: i64) {
        if !(usd.is_finite() && usd > 0.0) {
            return;
        }
        self.liquidations.retain(|l| at - l.at < LIQUIDATION_TTL);
        if self.liquidations.len() >= MAX_LIQUIDATIONS {
            self.liquidations.remove(0);
        }
        self.liquidations.push(Liquidation { usd, long, mark, at });
        self.feed_dirty = true;
    }

    pub fn clear_liquidations(&mut self) {
        self.liquidations.clear();
        self.feed_dirty = true;
    }

    /// A script's lines, fills, marks, shapes and table, as the formula module gave them
    /// (crates/frost-script-wasm): a part a line, tab-separated, whole numbers only, and the
    /// values each part has after it, in the same order. With `live`, worked out
    /// over the forming bar too, one value more a series. Values for other bars
    /// than these — the window moved since — are let go.
    pub fn set_formula(&mut self, id: &str, label: &str, meta: &str, values: &[f64], live: bool) {
        use tradoor_core::studies::{ArtBox, ArtCell, ArtDrawing, ArtLabel, ArtLine, FormulaArt, MAX_DRAWING_POINTS, StudyLine, StudyMarker, FORMULA_FILLS, FORMULA_LINES, FORMULA_MARKS};
        let n = self.candles.len() + usize::from(live);
        let place = self.formulas.iter().position(|s| s.id == id).unwrap_or(self.formulas.len());
        let mut study = ComputedStudy {
            id: id.to_string(),
            kind: StudyKind::Formula,
            label: label.to_string(),
            group: Group::Price,
            params: Vec::new(),
            lines: Vec::new(),
            fills: Vec::new(),
            boxes: Vec::new(),
            segments: Vec::new(),
            markers: Vec::new(),
            stats: Vec::new(),
            candles: Vec::new(),
            art: None,
        };
        let mut art = FormulaArt::default();
        let mut at = 0usize;
        let mut take = |count: usize| -> Option<&[f64]> {
            let part = values.get(at..at + count);
            at += count;
            part
        };
        let int = |s: &str| whole::<u32>(s).unwrap_or(0);
        let small = |s: &str| whole::<u8>(s).unwrap_or(0);
        // Tenths: a whole number, as no float is read in the engine.
        let tenths = |s: &str| int(s) as f32 / 10.0;
        let colours = |xs: &[f64]| -> Vec<u32> { xs.iter().map(|v| if *v >= 0.0 && *v <= 4_294_967_295.0 { *v as u32 } else { 0 }).collect() };
        let text = |s: &str| s.chars().map(|c| if c == '\u{1f}' { '\n' } else { c }).collect::<String>();
        let mut marks = 0;
        for row in meta.lines() {
            let f: Vec<&str> = row.split('\t').collect();
            match f.as_slice() {
                ["pane", at] => {
                    study.group = if *at == "1" { Group::Formula((place % 8) as u8) } else { Group::Price };
                    art.behind = *at == "2";
                }
                ["plot", kind, color, width, style, offset, per_bar, title] => {
                    let Some(series) = take(n) else { return };
                    let colors = if *per_bar == "1" {
                        let Some(c) = take(n) else { return };
                        Some(c)
                    } else {
                        None
                    };
                    // Moved by its offset: to the right runs on into the space ahead of the newest bar.
                    // A place left empty is NaN: no value there, and no colour.
                    let shift = whole::<usize>(offset.trim_start_matches('-')).unwrap_or(0).min(500);
                    let ahead = !offset.starts_with('-');
                    let moved = |xs: &[f64]| -> Vec<f64> {
                        // By a copy: turning a list in place (`rotate_right`) weighs a kilobyte of wasm.
                        let mut out = vec![f64::NAN; if ahead { shift } else { 0 }];
                        out.extend_from_slice(xs.get(if ahead { 0 } else { shift }..).unwrap_or_default());
                        out.resize(xs.len() + if ahead { shift } else { 0 }, f64::NAN);
                        out
                    };
                    let key = FORMULA_LINES[study.lines.len() % FORMULA_LINES.len()];
                    let style = small(style);
                    let line = StudyLine {
                        key,
                        label: (*title).to_string(),
                        kind: if *kind == "histogram" { LineType::Histogram } else { LineType::Line },
                        values: moved(series).into_iter().map(|v| (!v.is_nan()).then_some(v)).collect::<Series>().into(),
                        style: if style == 3 { LineStyle::Step } else { LineStyle::Solid },
                        pattern: match style {
                            1 => Pattern::Dashed,
                            2 => Pattern::Dotted,
                            _ => Pattern::Solid,
                        },
                        color: None,
                        width: tenths(width),
                        badge: style != 4,
                        rgba: whole(color),
                        bar_rgba: colors.map(|c| colours(&moved(c))),
                        dots: style == 4,
                    };
                    study.lines.push(line);
                }
                ["candles", ohlc, colored, wicks, borders, title] => {
                    let mut columns = [&[][..]; 4];
                    for c in &mut columns {
                        let Some(xs) = take(n) else { return };
                        *c = xs;
                    }
                    study.candles = (0..n).map(|i| Some([columns[0][i], columns[1][i], columns[2][i], columns[3][i]]).filter(|b| b.iter().all(|v| v.is_finite()))).collect();
                    for (given, into) in [(colored, &mut art.candle_colors), (wicks, &mut art.wick_colors), (borders, &mut art.border_colors)] {
                        if *given == "1" {
                            let Some(c) = take(n) else { return };
                            *into = colours(c);
                        }
                    }
                    art.ohlc = *ohlc == "1";
                    // Its close as a line not drawn: the legend's value and the badge on the scale.
                    study.lines.push(StudyLine {
                        key: FORMULA_LINES[study.lines.len() % FORMULA_LINES.len()],
                        label: (*title).to_string(),
                        kind: LineType::Line,
                        values: columns[3].iter().map(|v| v.is_finite().then_some(*v)).collect::<Series>().into(),
                        style: LineStyle::None,
                        pattern: Pattern::Solid,
                        color: None,
                        width: 1.0,
                        badge: true,
                        rgba: None,
                        bar_rgba: None,
                        dots: false,
                    });
                }
                ["fill", upper, lower, color] => {
                    let (Some(a), Some(b)) = (whole::<usize>(upper), whole::<usize>(lower)) else { continue };
                    let (Some(a), Some(b)) = (FORMULA_LINES.get(a), FORMULA_LINES.get(b)) else { continue };
                    let key = FORMULA_FILLS[study.fills.len() % FORMULA_FILLS.len()];
                    study.fills.push(StudyFill { upper: a, lower: b, key, color: "#2962ff1f", crossed_key: key, crossed_color: "#2962ff1f", rgba: int(color) });
                }
                ["mark", above, color, text] => {
                    let Some(hits) = take(n) else { return };
                    // A bar's 1 is a dot there; more, as a backtest's trades have, an arrow.
                    // Its style by its place among the script's marks, not by how often those before it hit.
                    let plot = FORMULA_MARKS[marks.min(FORMULA_MARKS.len() - 1)];
                    marks += 1;
                    let tone = Tone::Rgba(int(color));
                    for (i, hit) in hits.iter().enumerate() {
                        // The forming bar's too, past the closed ones, now that formulas run over it.
                        let Some(time) = self.bar(i).map(|b| b.time) else { continue };
                        if *hit != 0.0 {
                            study.markers.push(StudyMarker { time, above: *above == "1", text: (*text).to_string(), tone, plot, hollow: false, arrow: *hit > 1.0, price: None });
                        }
                    }
                }
                ["bg"] => {
                    let Some(c) = take(n) else { return };
                    art.backgrounds.push(colours(c));
                }
                ["bars"] => {
                    let Some(c) = take(n) else { return };
                    art.bar_colors = colours(c);
                }
                ["line", color, width, style, extend] => {
                    let Some(&[x1, y1, x2, y2]) = take(4) else { return };
                    art.lines.push(ArtLine { x1, y1, x2, y2, color: int(color), width: tenths(width), style: small(style), extend: small(extend) });
                }
                ["label", color, text_color, place, size, plain, words] => {
                    let Some(&[x, y]) = take(2) else { return };
                    art.labels.push(ArtLabel { x, y, text: text(words), color: int(color), text_color: int(text_color), place: small(place), size: small(size), plain: *plain == "1" });
                }
                ["box", fill, border, width] => {
                    let Some(&[x1, y1, x2, y2]) = take(4) else { return };
                    art.boxes.push(ArtBox { x1, y1, x2, y2, fill: int(fill), border: int(border), width: tenths(width) });
                }
                ["drawing", kind, count, color, width, style, words, options] => {
                    let count = (int(count) as usize).min(MAX_DRAWING_POINTS);
                    let Some(xy) = take(count * 2) else { return };
                    let points = xy.chunks(2).map(|p| (p[0], p[1])).collect();
                    art.drawings.push(ArtDrawing { kind: (*kind).to_string(), points, text: text(words), options: (*options).to_string(), color: int(color), width: tenths(width), style: small(style) });
                }
                ["other"] => art.other = [art.boxes.len(), art.lines.len(), art.drawings.len(), art.labels.len()],
                ["table", down, across] => art.table = Some((small(down), small(across))),
                ["overlay", height, gap] => art.overlay = Some((int(height).min(80) as f32 / 100.0, int(gap).min(50) as f32 / 100.0)),
                ["cell", col, row, color, background, words] => art.cells.push(ArtCell { col: small(col), row: small(row), text: text(words), color: int(color), background: int(background) }),
                ["error", line, _, message] => study.stats.push(("Error", if *line == "0" { (*message).to_string() } else { format!("line {line}: {message}") })),
                _ => {}
            }
        }
        if art != FormulaArt::default() {
            study.art = Some(Box::new(art));
        }
        if place < self.formulas.len() {
            self.formulas[place] = study;
        } else if self.formulas.len() < 8 {
            self.formulas.push(study);
        }
        self.touch();
    }

    /// The formulas still on the chart, by id: the rest are let go.
    pub fn keep_formulas(&mut self, ids: &str) {
        let before = self.formulas.len();
        self.formulas.retain(|s| ids.split(',').any(|id| id == s.id));
        if self.formulas.len() != before {
            self.touch();
        }
    }

    /// `ema:50,rsi:14`.
    pub fn set_studies(&mut self, raw: &str) {
        let specs = parse_studies(raw, 12);
        if specs != self.study_specs {
            self.studies = self.compute_studies(&specs);
            self.study_specs = specs;
            self.tails.clear();
            self.studied_live = self.live.map(|l| l.open_time);
            self.touch();
        }
    }

    /// Hidden layer ids: `ribbon`, `volume`, or a study id.
    pub fn set_hidden(&mut self, raw: &str) {
        let was = std::mem::replace(&mut self.hidden, Hidden(raw.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect()));
        // A study shown again is worked out now; one hidden lets its figures go.
        let inputs = StudyInputs { open_interest: &self.open_interest, live: self.live.map(|l| (l.open_time, l.close)), days: &self.days, hourly: &self.level_bars[0], daily: &self.level_bars[1] };
        for (spec, study) in self.study_specs.iter().zip(self.studies.iter_mut()) {
            match (was.contains(&study.id), self.hidden.contains(&study.id)) {
                (true, false) => *study = compute_study_with(spec, study_bars(spec.kind, &self.candles, &self.bars), &inputs),
                (false, true) => *study = idle_study(spec),
                _ => {}
            }
        }
        self.touch();
    }

    /// The reader's time zone, as minutes east of UTC. Only intraday times move:
    /// a daily bar is the exchange's UTC day, and naming it by a local date would
    /// put it on the wrong day for half the world.
    pub fn set_utc_offset(&mut self, minutes: i32) {
        let offset = i64::from(minutes.clamp(-14 * 60, 14 * 60)) * 60_000;
        if offset != self.utc_offset {
            self.utc_offset = offset;
            self.touch();
        }
    }

    /// `t` as the axis writes it.
    fn shown_time(&self, t: i64) -> i64 {
        if self.timeframe.source().interval.ms().is_some_and(|ms| ms < DAY) { t + self.utc_offset } else { t }
    }

    /// Draws each `raw` session — `1d`, `1w`, `1M` — as a TPO profile of the
    /// chart's own bars in place of candles; empty draws candles again. The
    /// choice is kept across timeframes, but only takes effect while the session
    /// is longer than the bars: a 1D chart has no brackets to stack into a day.
    pub fn set_tpo(&mut self, raw: &str) {
        let period = tpo::Period::parse(raw);
        if period != self.tpo {
            self.tpo = period;
            self.tpo_profiles = None;
            // Profiles and candles are read at different distances: open each afresh.
            self.view_ready = false;
            self.touch();
        }
    }

    /// The period profiles are drawn by now, if any.
    pub fn tpo(&self) -> Option<tpo::Period> {
        self.tpo.filter(|p| p.fits(self.timeframe))
    }

    /// TPO options as `key=value;key=value`, over the defaults.
    pub fn set_tpo_settings(&mut self, raw: &str) {
        let settings = tpo::Settings::parse(raw);
        if settings != self.tpo_settings {
            self.tpo_settings = settings;
            self.touch();
        }
    }

    /// Profiles expanded, merged and split by hand, as `e=t,t;m=t;s=t`.
    pub fn set_tpo_edits(&mut self, raw: &str) {
        let edits = tpo::Edits::parse(raw);
        if edits != self.tpo_edits {
            self.tpo_edits = edits;
            self.touch();
        }
    }

    /// The active price alerts of this market.
    pub fn set_alerts(&mut self, alerts: Vec<AlertLine>) {
        // A line being dragged keeps the price under the pointer until it is let go.
        if let Drag::Alert { id, .. } = self.drag {
            if let Some(held) = self.alerts.iter().find(|a| a.id == id).copied() {
                self.alerts = alerts.into_iter().map(|a| if a.id == id { held } else { a }).collect();
                self.touch();
                return;
            }
        }
        if self.selected_alert.is_some_and(|id| !alerts.iter().any(|a| a.id == id)) {
            self.selected_alert = None;
        }
        if self.alerts != alerts {
            self.alerts = alerts;
            self.touch();
        }
    }

    /// Pick an alert, or none: a drawing picked is let go, as only one thing is picked at a time.
    fn pick_alert(&mut self, id: Option<i64>) {
        if id.is_some() {
            self.select(None);
        }
        if self.selected_alert != id {
            self.selected_alert = id;
            self.touch();
        }
    }

    /// Shows an indicator picked, by its id or its layer's; none with an empty one.
    pub fn set_picked(&mut self, id: String) {
        // One thing at a time: Delete is not to take an alert next.
        if !id.is_empty() {
            self.selected_alert = None;
        }
        self.picked = id;
        self.touch();
    }

    /// The indicator a click at (x, y) picks, by its id or its layer's: empty where a drawing or an alert is the
    /// one, and while the click is the tool's or puts the crosshair away.
    pub fn pick_at(&self, x: f32, y: f32) -> &str {
        let free = self.tool.is_none() && !self.pinned && matches!(self.zone(x, y), Zone::Plot(_)) && self.alert_at(x, y).is_none() && self.drawing_at(x, y).is_none();
        if free { self.study_at(x, y) } else { "" }
    }

    /// Volume by price inside each bar: what the page fetched of what the
    /// server recorded, its minutes folded into the bars on screen.
    pub fn set_footprint(&mut self, bars: Vec<footprint::Bar>, grid: f64, fitted: bool) {
        let same = self.footprint.iter().zip(&bars).take_while(|(a, b)| a == b).count();
        if same < bars.len().max(self.footprint.len()) || self.footprint_grid != grid || self.footprint_fitted != fitted {
            self.footprint_naked.keep(same, &bars);
            self.footprint = bars;
            self.footprint_grid = grid;
            self.footprint_fitted = fitted;
            self.touch();
        }
    }

    /// Whether footprint columns stand in for the candles now.
    fn footprint_drawn(&self) -> bool {
        self.tpo().is_none() && self.footprint_shown && !self.footprint.is_empty()
    }

    /// How tall the footprint's table stands on a plot `plot_h` tall: nothing with it off.
    fn footprint_table(&self, plot_h: f32) -> f32 {
        footprint::table_height(self.footprint_table_row, plot_h, self.footprint_options.stats)
    }

    /// Where the footprint's table starts, when one is drawn.
    fn table_top(&self) -> Option<f32> {
        let pane = self.panes.first()?;
        (self.footprint_drawn() && self.footprint_options.stats != 0).then(|| pane.plot.bottom() - self.footprint_table(pane.plot.h))
    }

    /// Whether `y` is on the top edge of the footprint's table, which drags.
    fn on_table_edge(&self, y: f32) -> bool {
        let grab = if self.touch_input { TABLE_EDGE_TOUCH } else { SEPARATOR_GRAB };
        self.table_top().is_some_and(|top| (y - top).abs() <= grab)
    }

    /// The price one footprint row covers on this pane as it is zoomed: read at
    /// the middle of the plot, so every bar and the pointer agree on it.
    fn footprint_step(&self, pane: &PaneView) -> f64 {
        let y = |p: f64| pane.scale.y(p) as f32;
        let middle = pane.scale.price(f64::from(pane.plot.y + pane.plot.h / 2.0));
        footprint::row_step(&y, middle, self.footprint_grid, self.footprint_fitted, footprint::row_target(self.time.bar_spacing as f32))
    }

    /// The footprint's untested levels as the bars and the rows now stand; none where they are not asked for.
    fn refresh_naked(&mut self) {
        let options = self.footprint_options;
        let Some(pane) = self.panes.first().filter(|_| (options.naked_poc || options.naked_stacks) && self.footprint_drawn()) else {
            self.footprint_naked = footprint::Naked::default();
            return;
        };
        let step = self.footprint_step(pane);
        self.footprint_naked.update(&self.footprint, &self.candles, options, step);
    }

    /// Whether those columns are drawn at all: a chart style, as TPO is. Turned
    /// on, the bars widen to where a cell can carry its number, the newest held
    /// where it is: a footprint zoomed out is stripes nobody can read.
    pub fn set_footprint_shown(&mut self, shown: bool) {
        if self.footprint_shown != shown {
            self.footprint_shown = shown;
            if shown && self.view_ready && self.time.width > 0.0 && self.time.bar_spacing < footprint::READABLE_SPACING {
                self.time.zoom_at(self.time.width, footprint::READABLE_SPACING / self.time.bar_spacing);
            }
            self.touch();
        }
    }

    /// How a level reads — `split`, `delta`, `total`, `cluster`, `ladder`,
    /// `sides`, `deltavolume` — and what else a column carries, as `mode;va;stats;profile;tableRow;changed;centre;ratio;minimum;stack;naked;under`:
    /// `changed` a bit for each row of the table not as it starts (`DEFAULT_ROWS`), `naked` one for
    /// points of control and one for runs of imbalances, `under` one for each figure under the candles.
    pub fn set_footprint_options(&mut self, raw: &str) {
        let mut parts = raw.split(';');
        let mode = footprint::Mode::parse(parts.next().unwrap_or_default());
        // The rest are numbers, each its default where it is left empty or not sent.
        let mut n = [1.0, 1.0, 1.0, f64::from(footprint::TABLE_ROW), 0.0, 0.0, footprint::IMBALANCE, 0.0, footprint::STACKED as f64, 0.0, 0.0];
        for (n, sent) in n.iter_mut().zip(parts) {
            *n = tradoor_core::format::parse_number(sent).unwrap_or(*n);
        }
        let [value_area, stats, profile, row, changed, centre, ratio, minimum, stack, naked, under] = n;
        let options = footprint::Options {
            mode,
            value_area: value_area != 0.0,
            stats: if stats != 0.0 { footprint::DEFAULT_ROWS ^ (changed as u8 & footprint::ALL_ROWS) } else { 0 },
            profile: profile != 0.0,
            centre: centre != 0.0,
            ratio,
            minimum,
            stack: (stack as usize).max(1),
            naked_poc: naked as u8 & 1 != 0,
            naked_stacks: naked as u8 & 2 != 0,
            poc: naked as u8 & 4 == 0,
            under: under as u8 & footprint::ALL_ROWS,
        };
        let row = footprint::table_row(row as f32);
        if self.footprint_options != options || self.footprint_table_row != row {
            self.footprint_options = options;
            self.footprint_table_row = row;
            self.touch();
        }
    }

    /// The minutes whose flow ran hard, to mark on the candles. The hardest first.
    pub fn set_flow(&mut self, marks: Vec<FlowMark>) {
        if self.flow != marks {
            self.flow = marks;
            self.touch();
        }
    }

    /// The footprint cell under (x, y): its bar, its level, and where the row
    /// sits — so a reader can put the pointer on a cell and be told what made
    /// it, which is the whole use of the numbers being too small to print.
    pub fn footprint_at(&self, x: f32, y: f32) -> Option<FootprintCell> {
        if !self.footprint_drawn() {
            return None;
        }
        let pane = self.panes.first()?;
        if x < 0.0 || x >= pane.plot.w || y < pane.plot.y || y > pane.plot.bottom() {
            return None;
        }
        if self.table_top().is_some_and(|top| y >= top) {
            return None;
        }
        let step = self.footprint_step(pane);
        let price = pane.scale.price(f64::from(y));
        let newest = self.newest_time();
        for bar in self.footprint.iter().filter(|bar| bar.time <= newest) {
            let Some(logical) = time_to_logical(&self.times, bar.time as f64) else { continue };
            let s = footprint::slot(self.time.x(logical) as f32, self.time.bar_spacing as f32, self.footprint_options.centred());
            if x < s.left || x > s.left + s.width {
                continue;
            }
            let rows = footprint::grouped(bar, step);
            let &(at, buy, sell) = rows.levels.iter().find(|(p, _, _)| price >= *p && price < *p + step)?;
            return Some(FootprintCell { time: bar.time, price: at, step, buy, sell, x: s.cells + s.cells_width, y: pane.scale.y(at + step / 2.0) as f32 });
        }
        None
    }

    /// Whether the reader asked for the marks: they are a study like any
    /// other, added from the indicator list and hidden with its eye.
    fn flow_shown(&self) -> bool {
        self.studies.iter().any(|s| s.kind == StudyKind::Flow && !self.hidden.contains(&s.id))
    }

    fn flow_style(&self, mark: &FlowMark) -> PlotStyle {
        self.styles.of("flow", if mark.net > 0.0 { "bought" } else { "sold" })
    }

    /// The flow mark under (x, y), and where it sits — for the page's label.
    pub fn flow_at(&self, x: f32, y: f32) -> Option<(usize, f32, f32)> {
        let pane = self.panes.first()?;
        if x < 0.0 || x >= pane.plot.w || y < pane.plot.y || y > pane.plot.bottom() {
            return None;
        }
        let (mut nearest, mut found) = (f32::MAX, None);
        for s in self.flow_spots(pane) {
            let far = (s.x - x).hypot(s.y - y);
            if far <= s.r + 5.0 && far < nearest {
                (nearest, found) = (far, Some((s.at, s.x, s.y)));
            }
        }
        found
    }

    /// The marks on screen, the hardest first. Each has its number in it, and is larger by the room that
    /// takes, unless a harder one's is in the way: so a crowd stays small dots, and is told apart zoomed in.
    fn flow_spots(&self, pane: &PaneView) -> Vec<FlowSpot> {
        let mut spots: Vec<FlowSpot> = Vec::new();
        if !self.flow_shown() {
            return spots;
        }
        let numbers = self.styles.number("flow", "numbers", 1.0) != 0.0;
        let room = self.char_width * 1.5;
        for (at, mark) in self.flow.iter().enumerate() {
            let Some((x, y)) = self.flow_xy(mark, pane) else { continue };
            let r = mark.r;
            if x < -r - room || x > pane.plot.w + r + room || self.flow_style(mark).off {
                continue;
            }
            let numbered = numbers && spots.iter().all(|s| !s.numbered || (s.x - x).hypot(s.y - y) >= s.r + r + room);
            spots.push(FlowSpot { at, x, y, r: if numbered { r + room } else { r }, numbered });
        }
        spots
    }

    /// Where a mark sits, or nothing when its minute is off the chart.
    fn flow_xy(&self, mark: &FlowMark, pane: &PaneView) -> Option<(f32, f32)> {
        let logical = time_to_logical(&self.times, mark.at as f64)?;
        let x = self.time.x(logical) as f32;
        let y = pane.scale.y(mark.price) as f32;
        (x.is_finite() && y.is_finite()).then_some((x, y))
    }

    /// The alert line within a few pixels of (x, y) on the price pane.
    pub fn alert_at(&self, x: f32, y: f32) -> Option<(i64, f32)> {
        self.alert_within(x, y, ALERT_HIT_PX)
    }

    fn alert_within(&self, x: f32, y: f32, reach: f32) -> Option<(i64, f32)> {
        let pane = self.panes.first()?;
        if x < 0.0 || x >= pane.plot.w || y < pane.plot.y || y > pane.plot.bottom() {
            return None;
        }
        self.alerts
            .iter()
            .map(|a| (a.id, pane.scale.y(a.price) as f32))
            .filter(|(_, ay)| (ay - y).abs() <= reach)
            .min_by(|a, b| (a.1 - y).abs().total_cmp(&(b.1 - y).abs()))
    }

    /// The alert whose price badge on the axis is at (x, y): the label is a
    /// handle too.
    fn alert_badge_at(&self, x: f32, y: f32) -> Option<i64> {
        let pane = self.panes.first()?;
        if x < pane.plot.w || y < pane.plot.y || y > pane.plot.bottom() {
            return None;
        }
        let reach = (self.theme.font_px + 6.0) / 2.0;
        self.alerts
            .iter()
            .map(|a| (a.id, pane.scale.y(a.price) as f32))
            .filter(|(_, ay)| (ay - y).abs() <= reach)
            .min_by(|a, b| (a.1 - y).abs().total_cmp(&(b.1 - y).abs()))
            .map(|(id, _)| id)
    }

    /// The alert the pointer is on, by its line or by its badge, and its y.
    /// The price at a height in the main pane, NaN when there is no pane.
    pub fn price_at_y(&self, y: f32) -> f64 {
        self.panes.first().map_or(f64::NAN, |p| p.scale.price(f64::from(y)))
    }

    /// The page's own line under the pointer (a negative id, not locked), and where it is drawn.
    fn live_at(&self, x: f32, y: f32) -> Option<(i64, f32)> {
        let id = self.drawing_at(x, y).filter(|id| *id < 0)?;
        let shape = self.drawn(id)?;
        Some((id, self.place(shape, false)?.points.first()?.1))
    }

    pub fn alert_handle_at(&self, x: f32, y: f32) -> Option<(i64, f32)> {
        self.alert_at(x, y).or_else(|| {
            let id = self.alert_badge_at(x, y)?;
            let pane = self.panes.first()?;
            let a = self.alerts.iter().find(|a| a.id == id)?;
            Some((id, pane.scale.y(a.price) as f32))
        })
    }

    /// Soft edges on slanted drawing lines — for a GPU surface; see `Frame::smooth`.
    pub fn set_smooth_lines(&mut self, on: bool) {
        if self.frame.smooth != on {
            self.frame.smooth = on;
            self.touch();
        }
    }

    pub fn set_invert_scale(&mut self, invert: bool) {
        if invert != self.invert_scale {
            self.invert_scale = invert;
            self.touch();
        }
    }

    pub fn set_axis_left(&mut self, left: bool) {
        if left != self.axis_left {
            self.axis_left = left;
            self.touch();
            self.feed_dirty = true;
        }
    }

    /// A pointer's x on the page as the chart lays itself out, the scale on the right.
    pub fn chart_x(&self, x: f32) -> f32 {
        let split = self.plot_width();
        if !self.axis_left {
            x
        } else if x < self.width - split {
            x + split
        } else {
            x - (self.width - split)
        }
    }

    /// The other way: where an x the chart laid out stands on the page.
    fn page_x(&self, x: f32) -> f32 {
        let split = self.plot_width();
        if !self.axis_left {
            x
        } else if x < split {
            x + self.width - split
        } else {
            x - split
        }
    }

    pub fn set_log_scale(&mut self, log: bool) {
        if log != self.log_scale {
            self.log_scale = log;
            // A manual range is kept in the old mode's space and means nothing in the new one.
            let was = self.auto_scale();
            self.pane_state.insert(Group::Price, PaneState { weight: self.weight(Group::Price), ..PaneState::default_for(Group::Price) });
            self.note_auto(was);
            self.touch();
        }
    }

    /// What the price scale writes: prices, or (`indexed`, `percent`) how the bars stand to the first on screen.
    /// `bars_only`: it fits the bars alone. `lock`: zooming time zooms prices with it, and the other way round.
    pub fn set_scale_ways(&mut self, percent: bool, indexed: bool, bars_only: bool, lock: bool) {
        let counts = if percent { Some(-100.0) } else { indexed.then_some(0.0) };
        if (counts, bars_only) != (self.counts, self.bars_only) {
            (self.counts, self.bars_only) = (counts, bars_only);
            self.touch();
        }
        if lock != self.ratio.is_some() {
            self.ratio = lock.then_some(0.0);
            self.touch();
            // The lock is what held the scale: without it, it fits the bars again.
            if !lock {
                self.set_auto_scale(true);
            }
        }
    }

    /// The best bid and ask now, NaN for none: drawn over the chart, which stays as it is.
    pub fn set_quote(&mut self, bid: f64, ask: f64) {
        self.quote = [bid, ask];
        self.moved = true;
    }

    pub fn log_scale(&self) -> bool {
        self.log_scale
    }

    /// The exchange's tick decimals, when known; otherwise read off the prices.
    pub fn set_price_decimals(&mut self, decimals: Option<usize>) {
        self.precision_override = decimals.map(|d| d.min(16));
        self.touch();
    }

    /// The leftmost bar in view, as an index into the bars held: how far back
    /// the reader is, for the page to know when older bars can be let go.
    pub fn visible_from(&self) -> f64 {
        self.time.visible().0
    }

    pub fn precision(&self) -> usize {
        self.precision_override.unwrap_or(self.precision)
    }

    /// The step a pane's labels are written to: the price's own, or 0 where they take the decimals they need.
    fn least_step(&self, group: Group) -> f64 {
        if group == Group::Price && !self.billions { 10f64.powi(-(self.precision() as i32)) } else { 0.0 }
    }

    pub fn set_price_billions(&mut self, billions: bool) {
        self.billions = billions;
        self.extent = None;
        self.touch();
    }

    /// A price of the instrument's as its axis writes it, `step` apart from the next label or 0.
    fn price_text(&self, v: f64, step: f64) -> String {
        if self.billions { format_billions(v, step) } else { format_price(v, Some(self.precision())) }
    }

    /// What a scale that counts makes of the prices: the first bar's close it counts from, what it adds, and the
    /// decimals that tell its labels apart.
    fn counted(&self) -> Option<(f64, f64, usize)> {
        let add = self.counts?;
        let base = self.bar((self.time.visible().0.round().max(0.0) as usize).min(self.last_shown()))?.close;
        let scale = self.panes.first()?.scale;
        let step = (scale.range.1 - scale.range.0) / base * 3000.0 / scale.height;
        (base > 0.0).then(|| (base, add, (ticks::step_decimals(&[0.0, step]) + 1).max(2)))
    }

    /// What is written and drawn beside the bars, a bit each.
    #[inline(never)]
    fn labels(&self) -> u32 {
        self.styles.number("chart", "labels", 0.0) as u32
    }

    fn count_text(&self, v: f64, decimals: usize) -> String {
        let mut text = format_price(v, Some(decimals));
        if self.counts != Some(0.0) {
            text.push('%');
        }
        text
    }

    /// A value as its pane's axis writes it.
    #[inline(never)]
    fn axis_text(&self, group: Group, v: f64) -> String {
        match self.counted().filter(|_| group == Group::Price) {
            Some((base, add, decimals)) => self.count_text(v / base * 100.0 + add, decimals),
            None => self.format_value(group, v),
        }
    }

    /// A pane's ticks and the scale they are read off: its own, or in the count's figures, which lie on it as
    /// evenly as the prices do, and their decimals then.
    #[inline(never)]
    fn ticks(&self, pane: &PaneView) -> (Vec<f64>, PriceScale, Option<usize>) {
        let (mut scale, mut least, mut decimals) = (pane.scale, self.least_step(pane.group), None);
        if let Some((base, add, digits)) = self.counted().filter(|_| pane.group == Group::Price) {
            let (lo, hi) = scale.range;
            scale.range = (lo / base * 100.0 + add, hi / base * 100.0 + add);
            (least, decimals) = (0.0, Some(digits));
        }
        (ticks::price_ticks(&scale, 30.0, least), scale, decimals)
    }

    fn weight(&self, group: Group) -> f64 {
        self.pane_state.get(&group).map_or(PaneState::default_for(group).weight, |s| s.weight)
    }

    /// `price:3,pct:1` — pane heights as relative weights.
    pub fn set_pane_weights(&mut self, raw: &str) {
        let mut order = Vec::new();
        for (key, weight) in raw.split(',').filter_map(|p| p.split_once(':')) {
            let group = match key.trim() {
                "price" => Group::Price,
                "pct" => Group::Pct,
                "stoch" => Group::Stoch,
                "macd" => Group::Macd,
                "atr" => Group::Atr,
                "delta" => Group::Delta,
                "cvd" => Group::Cvd,
                "vol" => Group::Volume,
                "oi" => Group::Oi,
                fx => match tradoor_core::studies::FORMULA_PANES.iter().position(|p| *p == fx) {
                    Some(n) => Group::Formula(n as u8),
                    None => continue,
                },
            };
            order.push(group);
            if let Some(w) = tradoor_core::format::parse_number(weight.trim()) {
                self.pane_state.entry(group).weight = if w <= 0.0 { 0.0 } else { w.within(0.1, 50.0) };
            }
        }
        if !order.is_empty() {
            self.pane_order = order;
        }
        self.touch();
    }

    pub fn pane_weights(&self) -> String {
        let mut out = String::new();
        for (g, ..) in self.stacked() {
            if !out.is_empty() {
                out.push(',');
            }
            out += g.as_str();
            out.push(':');
            out += &tradoor_core::format::fixed(self.weight(g), 3);
        }
        out
    }

    pub fn set_drawings(&mut self, mut shapes: Vec<DrawingShape>) {
        // A drawing the page has just saved comes back under the server's id in place of its
        // temporary one (a small negative): picked or held under the pointer, it stays so under
        // the new id, where the pointer has it rather than where it was first sent from.
        let held = match self.drag {
            Drag::Shape { id, .. } | Drag::Anchor { id, .. } => Some(id),
            _ => None,
        };
        if let Some(old) = held.or(self.selected).filter(|id| (-1_000_000..0).contains(id) && !shapes.iter().any(|s| s.id == Some(*id))) {
            let mut fresh = shapes.iter_mut().filter(|s| s.id.is_some_and(|id| id >= 0 && self.drawn(id).is_none()));
            if let (Some(new), None) = (fresh.next(), fresh.next()) {
                let to = new.id.unwrap_or(old);
                if held == Some(old) {
                    if let Some(d) = self.drawn(old) {
                        new.points = d.points.clone();
                    }
                }
                if self.selected == Some(old) {
                    self.selected = Some(to);
                }
                if let Drag::Shape { id, .. } | Drag::Anchor { id, .. } = &mut self.drag {
                    if *id == old {
                        *id = to;
                    }
                }
            }
        }
        if self.selected.is_some_and(|id| !shapes.iter().any(|s| s.id == Some(id))) {
            self.selected = None;
        }
        self.drawings = shapes;
        self.touch();
    }

    /// One drawing's words as they are typed: it alone, the others as they are.
    pub fn set_words(&mut self, id: i64, words: String) {
        if let Some(i) = self.index_of(id) {
            self.drawings[i].label = Some(words);
            self.touch();
        }
    }

    pub fn set_selected(&mut self, id: Option<i64>) {
        self.selected = id;
        // A drawing picked from the page lets a picked alert go. The page also
        // echoes a drawing let go, which an alert just picked must outlive.
        if id.is_some() {
            self.selected_alert = None;
        }
        self.touch();
    }

    pub fn selected(&self) -> Option<i64> {
        self.selected
    }

    pub fn set_tool(&mut self, tool: Option<DrawingKind>) {
        self.set_tool_styled(tool, DrawingStyle::default());
    }

    pub fn set_tool_styled(&mut self, tool: Option<DrawingKind>, style: DrawingStyle) {
        self.tool = tool;
        self.tool_style = style;
        self.placed.clear();
        self.draft = None;
        self.drag = Drag::None;
        self.touch();
    }

    pub fn set_shift(&mut self, shift: bool) {
        self.shift = shift;
    }

    pub fn set_ctrl(&mut self, ctrl: bool) {
        // The magnet it lends moves the crosshair where it stands.
        self.moved |= ctrl != self.ctrl;
        self.ctrl = ctrl;
    }

    pub fn set_touch(&mut self, touch: bool) {
        // A finger takes hold from further off: what it is on may be another thing.
        self.moved |= touch != self.touch_input;
        self.touch_input = touch;
        self.under.take();
        self.pinned &= touch;
    }

    /// The magnet in force: the chosen one, or a strong one while Ctrl is held with a tool in hand or a
    /// drawing's point under the pointer. With neither, Ctrl is the wheel's: the crosshair stays where it is.
    fn magnet_now(&self) -> Magnet {
        if self.ctrl && (self.tool.is_some() || matches!(self.drag, Drag::Anchor { .. })) { Magnet::Strong } else { self.magnet }
    }

    pub fn set_magnet(&mut self, magnet: Magnet) {
        self.magnet = magnet;
        self.moved = true;
    }

    pub fn tool(&self) -> Option<DrawingKind> {
        self.tool
    }

    /// Back to the opening view: the last bars, and every axis autoscaling.
    /// A bar replay is under way: the newest bar shown is no bar closing on the clock.
    pub fn set_replay(&mut self, on: bool) {
        if self.replay != on {
            self.replay = on;
            self.touch();
        }
    }

    /// The bars held are those about a place far back, more of the market's after them: the last of
    /// them is no price of now, so neither its line, its count to the close nor the studies' newest
    /// values are drawn, and going to the newest bars asks for them (`Event::Newest`).
    pub fn set_apart(&mut self, on: bool) {
        if self.apart != on {
            self.apart = on;
            self.touch();
        }
    }

    /// When the bar nearest `x` on the page opened: on a scale at the left, and past it, the first on screen.
    pub fn bar_time_at(&self, x: f32) -> Option<i64> {
        let x = if self.axis_left { (x - self.width + self.plot_width()).max(0.0) } else { x };
        self.bar(self.time.nearest_bar(f64::from(x))?).map(|b| b.time)
    }

    /// Holds the bar at `time` where it stands on screen through the changes to
    /// come. Put back at the next layout, by which a TPO chart's warp is settled too.
    pub fn pin_view(&mut self, time: i64) {
        if self.view_pin.is_none() {
            self.view_pin = time_to_logical(&self.times, time as f64).map(|logical| (time, self.time.x(logical)));
            self.touch();
        }
    }

    /// Scrolled by hand, `dx` pixels; a bar held in place for older ones coming in goes along, or this push would be lost.
    fn pan(&mut self, dx: f64) {
        self.time.pan(dx);
        if let Some((_, x)) = &mut self.view_pin {
            *x += dx;
        }
    }

    /// Columns free right of the newest bar; below zero, it is scrolled off the plot, by so many bars.
    pub fn right_room(&self) -> f64 {
        let right = self.time.right_offset;
        if right < 0.0 && !self.time.warp.is_empty() { self.time.visible().1 - self.time.bars as f64 + 0.5 } else { right }
    }

    /// The right offset that `right_room` tells as `right`.
    fn room(&self, right: f64) -> f64 {
        if right < 0.0 { self.time.offset_at(self.time.bars as f64 - 0.5 + right) } else { right }
    }

    /// When the newest bar shown opened: past it nothing has a candle to stand on.
    fn newest_time(&self) -> i64 {
        self.total_bars().checked_sub(1).and_then(|i| self.bar(i)).map_or(i64::MAX, |b| b.time)
    }

    /// Back at the newest bars, at the zoom they are being read at.
    pub fn show_newest(&mut self) {
        self.span = None;
        self.time.bars = self.total_bars();
        self.time.right_offset = self.right_bars();
        self.time.clamp();
        self.view_ready = true;
        self.touch();
    }

    /// Pixels a column: the zoom, the same however wide the plot.
    pub fn bar_spacing(&self) -> f64 {
        self.time.bar_spacing
    }

    /// Zoom and right offset as saved; held for the opening while there are no bars.
    /// None given (NaN), nothing held: the chart opens as it would.
    pub fn set_view(&mut self, spacing: f64, right: f64) {
        if !(spacing > 0.0 && right.is_finite()) {
            self.view_wanted = None;
            return;
        }
        self.span = None;
        if self.view_ready && self.time.bars > 0 {
            self.time.bar_spacing = spacing.within(self.time.min_spacing, self.time.max_spacing());
            self.time.right_offset = self.room(right);
            self.time.clamp();
        } else {
            self.view_wanted = Some((spacing, right));
        }
        self.touch();
    }

    /// The view a double-click on the time axis goes to; none for the opening one.
    pub fn set_view_default(&mut self, view: Option<(f64, f64)>) {
        self.view_default = view.filter(|(s, r)| *s > 0.0 && r.is_finite());
    }

    pub fn reset_view(&mut self) {
        self.span = None;
        self.view_ready = false;
        self.view_wanted = None;
        let was = self.auto_scale();
        for (group, state) in self.pane_state.iter_mut() {
            *state = PaneState { weight: state.weight, ..PaneState::default_for(*group) };
        }
        self.note_auto(was);
        self.touch();
    }

    /// Zoom to the last `days` of bars (all of them for `None`), counted from the
    /// candles so a gap in the tape cannot stretch the view past the data.
    pub fn show_range(&mut self, days: Option<f64>) {
        self.span = None;
        let n = self.candles.len();
        if n == 0 {
            return;
        }
        let bars = match days {
            None => n,
            Some(d) => {
                let from = self.candles[n - 1].open_time as f64 - d * DAY as f64;
                self.candles.iter().rev().take_while(|c| c.open_time as f64 >= from).count().max(8.min(n))
            }
        };
        self.time.bars = self.total_bars();
        self.time.show_last(bars as f64 + if self.live.is_some() { 1.0 } else { 0.0 }, self.right_bars());
        self.view_ready = true;
        let was = self.auto_scale();
        if let Some(state) = self.pane_state.get_mut(&Group::Price) {
            state.auto = true;
            state.manual = None;
        }
        self.note_auto(was);
        self.touch();
    }

    /// The bars from `from` to `to` (ms) fill the plot, a few bars of room either
    /// side: journal trades drawn where they went (web journal/picture.ts).
    pub fn show_span(&mut self, from: i64, to: i64) {
        self.span = Some((from, to));
        self.frame_span(from, to);
    }

    fn frame_span(&mut self, from: i64, to: i64) {
        let (Some(a), Some(b)) = (time_to_logical(&self.times, from as f64), time_to_logical(&self.times, to as f64)) else { return };
        // Asked for as the bars arrive, before a frame has counted them.
        self.time.bars = self.total_bars();
        self.time.show_between(a, b, 3.0);
        self.view_ready = true;
        let was = self.auto_scale();
        if let Some(state) = self.pane_state.get_mut(&Group::Price) {
            state.auto = true;
            state.manual = None;
        }
        self.note_auto(was);
        self.touch();
    }

    pub fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.events)
    }

    pub fn cursor(&self) -> Cursor {
        self.cursor
    }

    /// Something of the chart itself changed, what the pointer is on among it.
    pub fn needs_render(&self, now: i64) -> bool {
        self.dirty || self.live_stale && now - self.settled_at >= SETTLE_MS || self.moved && self.pointed() != self.kept.pointed
    }

    /// The crosshair moved, or the countdown needs its next second.
    pub fn needs_over(&self, now: i64) -> bool {
        self.moved || second_of(now) != self.last_second && self.counting()
    }

    /// Whether the time to the bar's close is written, second by second.
    fn counting(&self) -> bool {
        !self.replay && !self.apart && self.countdown && self.labels() & NO_COUNTDOWN == 0
    }

    fn panning(&self) -> bool {
        matches!(self.drag, Drag::Press { panning: true, .. })
    }

    /// What the pointer is on, with no tool in hand.
    fn pointed(&self) -> Pointed {
        let Some((x, y)) = self.crosshair.filter(|_| self.tool.is_none()) else { return Pointed::default() };
        Pointed {
            profile: self.tpo_hovered().filter(|_| matches!(self.drag, Drag::None)).map(|(k, _)| k),
            flow: self.flow_at(x, y).map(|(i, _, _)| i),
            // Most show their dots alone, which are the layer's over it. The chart pulled along keeps the one it was pulled by.
            drawing: if self.panning() { self.kept.pointed.drawing } else { self.drawing_at(x, y).filter(|id| self.drawn(*id).is_some_and(|d| d.kind.is_lit())) },
            alert: self.alert_handle_at(x, y).map(|(id, _)| id),
            table: self.panes.first().is_some_and(|p| x < p.plot.w) && self.on_table_edge(y),
        }
    }

    /// A liquidation ping is sliding in or fading, or has just gone: the feed's
    /// layer is drawn again, and the chart under it is not.
    pub fn needs_feed(&self, now: i64) -> bool {
        // A hit moves only as it arrives and as it fades: between, it stands, and the feed rests.
        let moving = |l: &Liquidation| {
            let (was, age) = (self.feed_at - l.at, now - l.at);
            let passed = |at: i64| was < at && age >= at;
            age < LIQUIDATION_ENTER || (LIQUIDATION_TTL - LIQUIDATION_FADE..LIQUIDATION_TTL).contains(&age) || passed(LIQUIDATION_ENTER) || passed(LIQUIDATION_TTL)
        };
        self.feed_dirty || self.liquidations.iter().any(moving)
    }

    // ------------------------------------------------------------------ layout

    /// The pane a study draws in: its own group's, but Stoch RSI's apart from RSI's when the reader parts them.
    fn pane_group(&self, s: &ComputedStudy) -> Group {
        if self.pct_apart && s.kind == StudyKind::StochRsi { Group::Stoch } else { s.group }
    }

    /// The scripts drawn over the candle pane's foot, by pane: each one's height and the gap above it, as shares of the pane.
    /// Taller together than most of the pane, each is shortened alike, so the candles keep room.
    fn overlays(&self) -> Vec<(Group, f32, f32)> {
        let mut list: Vec<(Group, f32, f32)> = self.visible_studies().filter_map(|(_, s)| s.art.as_ref()?.overlay.map(|(h, g)| (s.group, h, g))).collect();
        let tall: f32 = list.iter().map(|o| o.1).sum();
        if tall > 0.85 {
            list.iter_mut().for_each(|o| o.1 *= 0.85 / tall);
        }
        list
    }

    /// The share of the candle pane the overlays take, stacked, and the widest gap above them; nine tenths at most.
    fn overlay_room(overlays: &[(Group, f32, f32)]) -> f32 {
        (overlays.iter().map(|o| o.1).sum::<f32>() + overlays.iter().map(|o| o.2).fold(0.0, f32::max)).min(0.9)
    }

    /// RSI and Stoch RSI in one pane, or each in its own.
    pub fn set_pct_apart(&mut self, apart: bool) {
        if self.pct_apart != apart {
            self.pct_apart = apart;
            self.touch();
        }
    }

    fn visible_studies(&self) -> impl Iterator<Item = (usize, &ComputedStudy)> {
        self.studies.iter().chain(&self.formulas).filter(|s| !self.hidden.contains(&s.id)).enumerate()
    }

    fn total_bars(&self) -> usize {
        self.candles.len() + usize::from(self.live.is_some())
    }

    fn bar(&self, i: usize) -> Option<Bar> {
        if let Some(c) = self.candles.get(i) {
            return Some(Bar { time: c.open_time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, live: false });
        }
        self.live.filter(|_| i == self.candles.len()).map(|l| Bar { time: l.open_time, open: l.open, high: l.high, low: l.low, close: l.close, volume: l.volume, live: true })
    }

    /// Empty bars right of the last: the reader's (Settings), else two.
    fn right_bars(&self) -> f64 {
        self.styles.number("chart", "rightBars", RIGHT_MARGIN_BARS).within(0.0, 500.0)
    }

    /// The stacked panes, top first, as the screen shows them.
    /// Each pane's group and top, top first, the overlays after: `panes` holds all but the price pane in screen order.
    fn stacked(&self) -> Vec<(Group, f32, bool)> {
        let mut out = Vec::with_capacity(self.panes.len());
        let at = self.panes.first().map_or(0.0, |p| p.plot.y);
        for pass in 0..3 {
            for (i, p) in self.panes.iter().enumerate() {
                let here = match pass {
                    0 => i > 0 && !p.over && p.plot.y < at,
                    1 => i == 0 || (!p.over && p.plot.y >= at),
                    _ => p.over,
                };
                if here {
                    out.push((p.group, p.plot.y, p.over));
                }
            }
        }
        out
    }

    fn plot_width(&self) -> f32 {
        self.panes.first().map_or((self.width - self.axis_width).max(10.0), |p| p.plot.w)
    }

    fn time_axis_top(&self) -> f32 {
        (self.height - TIME_AXIS_HEIGHT).max(20.0)
    }

    fn layout(&mut self) {
        let overlays = self.overlays();
        let mut groups = vec![Group::Price];
        for (_, s) in self.visible_studies() {
            let g = self.pane_group(s);
            if !groups.contains(&g) && !overlays.iter().any(|o| o.0 == g) {
                groups.push(g);
            }
        }
        // The panes in the reader's order, top first, the price pane among them (first unless named):
        // an insertion sort, as std's weighs in wasm. Laid out so, then the price pane taken to the
        // front of `panes`, where the rest of the chart looks for it.
        let rank = |g: &Group| self.pane_order.iter().position(|o| o == g).unwrap_or(if *g == Group::Price { 0 } else { usize::MAX });
        for i in 1..groups.len() {
            let mut j = i;
            while j > 0 && rank(&groups[j]) < rank(&groups[j - 1]) {
                groups.swap(j, j - 1);
                j -= 1;
            }
        }
        for (g, ..) in &overlays {
            self.pane_state.entry(*g);
        }
        for g in &groups {
            self.pane_state.entry(*g);
        }

        if self.per_column(self.dpr.min(1.0)) > 1 {
            if self.blocks.is_none() {
                self.blocks = Some(Blocks::build(&self.candles));
            }
            self.engine.ema12.gather();
            self.engine.ema25.gather();
            for study in self.studies.iter_mut().chain(&mut self.formulas).filter(|s| !self.hidden.contains(&s.id)) {
                study.lines.iter_mut().for_each(|l| l.values.gather());
            }
        }
        // The highest and lowest of every bar held, for the axis's width: found when the bars change, not each frame.
        let (hi, lo) = *self.extent.get_or_insert_with(|| self.candles.iter().fold((f64::NEG_INFINITY, f64::INFINITY), |(h, l), c| (h.max(c.high), l.min(c.low))));
        let widest = [self.price_text(hi, 0.0), self.price_text(lo, 0.0), "100.00".to_string()].iter().map(String::len).max().unwrap_or(6);
        // As far as the scale could count between them: as wide wherever it counts from.
        let widest = self.counts.filter(|_| lo > 0.0).map_or(0, |add| self.count_text(hi / lo * 100.0 + add, 2).len()).max(widest);
        self.axis_width = (widest as f32 * self.char_width + 18.0).max(MIN_AXIS_WIDTH).min(self.width * 0.45);
        let plot_w = (self.width - self.axis_width).max(10.0);
        let avail = self.time_axis_top();

        let total: f64 = groups.iter().map(|g| self.weight(*g)).sum();
        let mut panes = Vec::with_capacity(groups.len());
        // The last pane with any weight takes what is left; one weighed at nothing (another maximized) has no height.
        let last = groups.iter().rposition(|g| self.weight(*g) > 0.0).unwrap_or(0);
        let mut y = 0.0f32;
        for (i, g) in groups.iter().enumerate() {
            let w = self.weight(*g);
            let h = if w <= 0.0 { 0.0 } else if i == last { avail - y } else { ((f64::from(avail) * w / total) as f32).max(MIN_PANE_HEIGHT) };
            let state = self.pane_state[g];
            let mode = if *g == Group::Price && self.log_scale { ScaleMode::Log } else { ScaleMode::Normal };
            let mut margins = state.margins;
            if *g == Group::Price {
                // The reader's room above and below the bars, in percent of the pane.
                let pct = |key, now: f64| self.styles.number("chart", key, now * 100.0).within(0.0, 45.0) / 100.0;
                margins = (pct("marginTop", margins.0), pct("marginBottom", margins.1));
            }
            if *g == Group::Price && self.tpo().is_some() {
                // Profiles are read by their shape: every pixel of height is another row.
                margins = (margins.0.min(TPO_MARGINS.0), margins.1.min(TPO_MARGINS.1));
            }
            // The candles keep above the overlays and the gap over them.
            if *g == Group::Price && !overlays.is_empty() {
                margins.1 = margins.1.max(f64::from(Self::overlay_room(&overlays)));
            }
            if *g == Group::Price && self.footprint_drawn() {
                // Every pixel of height is another row a bar can be read in.
                margins.0 = margins.0.min(0.1);
                // The footprint's table stands along the price pane's foot: the bars keep above it,
                // with a row's room besides, since a bar's lowest row reaches down past its low.
                if self.footprint_options.stats != 0 {
                    margins.1 = margins.1.max(f64::from(self.footprint_table(h.max(1.0)) + 24.0) / f64::from(h.max(1.0)));
                }
                // And what is written under each candle, under the lowest of them too.
                if self.footprint_options.under != 0 {
                    margins.1 = (margins.1 + f64::from(footprint::under_height(self.footprint_options.under, self.theme.font_px) / h.max(1.0))).min(0.7);
                }
            }
            let scale = PriceScale { invert: *g == Group::Price && self.invert_scale, ..PriceScale::new(mode, f64::from(y), f64::from(h.max(1.0)), margins) };
            panes.push(PaneView { group: *g, plot: Rect { x: 0.0, y, w: plot_w, h }, scale, over: false });
            y += h;
        }
        if let Some(k) = panes.iter().position(|p| p.group == Group::Price) {
            panes[..=k].rotate_right(1);
        }
        // Each overlay along the candle pane's foot, after the stacked panes so their order holds.
        // Several stack up from the foot, the first lowest: perpetuals under spot, as two are read.
        let price = panes[0].plot;
        let mut floor = price.bottom();
        for (g, height, _) in &overlays {
            let h = (price.h * height).max(1.0);
            floor -= h;
            panes.push(PaneView { group: *g, plot: Rect { x: 0.0, y: floor, w: plot_w, h }, scale: PriceScale::new(ScaleMode::Normal, f64::from(floor), f64::from(h), self.pane_state[g].margins), over: true });
        }

        self.time.width = f64::from(plot_w);
        self.time.bars = self.total_bars();
        if self.styles.number("price", "volume", 0.0) == 1.0 && self.tpo().is_none() && !self.footprint_drawn() {
            self.widen();
        } else {
            self.widened = 0;
            let warp = self.tpo_profiles.as_ref().filter(|_| self.tpo().is_some()).map(|p| p.warp.clone()).unwrap_or_default();
            self.time.set_warp(warp);
        }
        let asked = self.styles.number("chart", "minSpacing", 0.0);
        let short = self.timeframe.source().interval.ms().is_some_and(|ms| ms * i64::from(self.timeframe.source().group) <= SHORT_BAR_MS);
        self.time.min_spacing = if self.tpo().is_some() {
            TPO_MIN_SPACING
        } else if asked > 0.0 {
            asked.within(LEAST_BAR_SPACING, 50.0)
        } else if short {
            MIN_BAR_SPACING.max(f64::from(plot_w) / MAX_SHOWN_SHORT_BARS)
        } else {
            MIN_BAR_SPACING
        };
        // Zoomed out past a floor raised since — a wider plot, a shorter timeframe — it holds.
        self.time.bar_spacing = self.time.bar_spacing.max(self.time.min_spacing);
        let opening = !self.view_ready && self.time.bars > 0;
        // A view saved or set as default: a TPO chart takes it as candles do, and skips its own fit.
        let wanted = if opening { self.view_wanted.take() } else { None };
        if opening {
            match wanted {
                Some((spacing, right)) => {
                    self.time.bar_spacing = spacing.within(self.time.min_spacing, self.time.max_spacing());
                    self.time.right_offset = self.room(right);
                    self.time.clamp();
                }
                None => {
                    let (bars, margin) = self.opening_bars();
                    self.time.show_last(bars, margin);
                }
            }
            self.view_ready = true;
            // New bars or a reset view: a price range set by hand for the old
            // view would leave the new candles off screen.
            let was = self.auto_scale();
            for state in self.pane_state.values_mut() {
                state.auto = true;
                state.manual = None;
            }
            self.note_auto(was);
        } else {
            self.time.clamp();
            // Bars and warp settled: the bar held goes back where it stood.
            if let Some((time, x)) = self.view_pin.take() {
                if let Some(logical) = time_to_logical(&self.times, time as f64) {
                    self.time.right_offset += (self.time.x(logical) - x) / self.time.bar_spacing;
                    self.time.clamp();
                }
            }
        }

        // A TPO chart opens on square blocks: the fewest of the newest
        // profiles — a week's worth or more — whose prices fit at a row as tall as
        // a column is wide.
        if let (true, Some(profiles)) = (opening && wanted.is_none() && self.tpo().is_some(), self.tpo_profiles.as_ref()) {
            let tall = panes[0].scale.height * (1.0 - panes[0].scale.margins.0 - panes[0].scale.margins.1);
            let margin = self.opening_bars().1;
            let (mut hi, mut lo, mut columns) = (f64::NEG_INFINITY, f64::INFINITY, margin);
            let mut best: Option<(f64, usize)> = None;
            for (n, p) in profiles.list.iter().rev().enumerate().take(TPO_OPENING_SESSIONS) {
                hi = hi.max(p.session.high);
                lo = lo.min(p.session.low);
                columns += p.columns;
                if n + 1 < TPO_FEWEST_SESSIONS.min(profiles.list.len()) {
                    continue;
                }
                // How much taller than the pane the prices are, at square rows.
                let spacing = self.time.width / columns;
                let over = (hi - lo) / (tall * profiles.row_size / spacing);
                if best.is_none_or(|(b, _)| over < b) {
                    best = Some((over, p.first));
                }
                if over <= 1.0 {
                    break;
                }
            }
            if let Some((_, first)) = best {
                self.time.show_last((self.time.bars - first) as f64, margin);
            }
        }
        self.fit_panes(&mut panes);
        self.hold_ratio(&mut panes[0]);
        self.panes = panes;
    }

    /// Price to bar ratio locked: the price pane's range as tall for the bars' width as when it was locked, or as
    /// first fitted to new bars, whatever moved the zoom or the pane's height. Held still: the price under the
    /// pointer that zoomed, else the last one while it is on screen.
    fn hold_ratio(&mut self, pane: &mut PaneView) {
        let (Some(ratio), Some(newest)) = (self.ratio, self.total_bars().checked_sub(1)) else { return };
        let scale = &mut pane.scale;
        let (from, to) = scale.range;
        let now = (to - from) * self.time.bar_spacing / (scale.height * (1.0 - scale.margins.0 - scale.margins.1));
        let was = self.auto_scale();
        if ratio <= 0.0 || self.pane_auto(0) {
            self.ratio = Some(now);
        } else if (ratio / now - 1.0).abs() > 1e-9 {
            let last = self.bar(newest).filter(|_| self.last_shown() == newest).map(|b| scale.y(b.close));
            let at = self.ratio_at.or(last).filter(|y| *y > scale.top && *y < scale.top + scale.height);
            scale.zoom(ratio / now, 0.0, f64::INFINITY, at);
        }
        self.ratio_at = None;
        let range = scale.range;
        let state = self.pane_state.entry(Group::Price);
        (state.auto, state.manual) = (false, Some(range));
        self.note_auto(was);
    }

    /// Each pane's price range: its own if set by hand, else what is on screen.
    fn fit_panes(&self, panes: &mut [PaneView]) {
        let (i0, i1) = self.visible_indices(0.0);
        for pane in panes {
            let state = self.pane_state[&pane.group];
            match (state.auto, state.manual) {
                (false, Some(range)) => pane.scale.range = range,
                _ => {
                    let (mut lo, mut hi) = self.pane_extent(pane.group, i0, i1);
                    // TPO blocks stay square: the range is never so tight that a row
                    // would stand taller than a column is wide.
                    if let Some(span) = self.tpo_square_span(pane).filter(|span| hi - lo < *span) {
                        let mid = (lo + hi) / 2.0;
                        (lo, hi) = (mid - span / 2.0, mid + span / 2.0);
                    }
                    pane.scale.fit(lo, hi);
                }
            }
        }
    }

    /// The price span that makes a TPO row as tall as a column is wide, on the price pane.
    fn tpo_square_span(&self, pane: &PaneView) -> Option<f64> {
        let profiles = self.tpo_profiles.as_ref().filter(|_| self.tpo().is_some())?;
        let scale = &pane.scale;
        let tall = scale.height * (1.0 - scale.margins.0 - scale.margins.1);
        (pane.group == Group::Price && scale.mode == ScaleMode::Normal && self.time.bar_spacing > 0.0).then(|| tall * profiles.row_size / self.time.bar_spacing)
    }

    /// A study line's badge colour as of the bar before `end`: candles take the colour
    /// of the last one, as the price badge does.
    fn badge_color(&self, study: &ComputedStudy, line: &tradoor_core::studies::StudyLine, index: usize, li: usize, end: usize) -> Color {
        let t = &self.theme;
        let given = study.art.as_ref().and_then(|a| a.candle_colors[..a.candle_colors.len().min(end)].iter().rev().find(|c| **c != 0)).map(|c| self.ink(*c));
        match study.candles[..study.candles.len().min(end)].iter().rev().flatten().next() {
            Some(b) => given.unwrap_or_else(|| {
                let (key, theirs) = if b[3] >= b[0] { ("up", t.study_up) } else { ("down", t.study_down) };
                self.styles.color(&study.id, key, theirs)
            }),
            None => self.shown_color(&study.id, line, index, li, end),
        }
    }

    /// Whether an indicator's newest value, its last on screen and its name are written at the axis: each as
    /// its own switch says, else as all of them are. One told to keep off the axis before there was more than
    /// one switch stays off.
    fn study_labels(&self, id: &str, labels: u32) -> [bool; 3] {
        [("values", VALUES), ("edge", EDGES), ("name", NAMES)].map(|(key, bit)| self.styles.of(id, key).number.map_or(labels & bit != 0 && !self.styles.of(id, "scale").off, |on| on > 0.5))
    }

    /// Where those stand: `both_labels` of the values, and whether the name is alone, no value being
    /// written: it then stands where the last one on screen would.
    fn label_places(&self, [newest, edge, name]: [bool; 3], scrolled: bool) -> ([bool; 2], bool) {
        let on = self.both_labels(newest, edge, scrolled);
        let alone = name && on == [false; 2];
        (if alone { self.both_labels(false, true, scrolled) } else { on }, alone)
    }

    /// The high and the low on screen and the last day's close, each NaN unless its label is on (`ends`,
    /// `day`: the bits that say so) or, asked with the lines' bits, its line.
    #[inline(never)]
    fn levels(&self, ends: u32, day: u32) -> [f64; 3] {
        let labels = self.labels();
        let last = self.last_shown();
        let b = self.joined_bar((self.time.visible().0.round().max(0.0) as usize).min(last), last).filter(|_| labels & ends != 0);
        let (high, low) = b.map_or((f64::NAN, f64::NAN), |b| (b.high, b.low));
        [high, low, self.day_close().filter(|_| labels & day != 0).unwrap_or(f64::NAN)]
    }

    /// The close of the day before the newest bar's, in UTC as daily candles have it: none on bars longer
    /// than a day, nor where the bars held do not reach back to it.
    fn day_close(&self) -> Option<f64> {
        const DAY: i64 = 86_400_000;
        let newest = self.bar(self.total_bars().checked_sub(1)?).filter(|_| !self.apart && self.timeframe.approx_ms() <= DAY)?.time;
        let day = newest - newest.rem_euclid(DAY);
        Some(self.candles.get(self.candles.partition_point(|c| c.open_time < day).checked_sub(1)?)?.close)
    }

    /// Which of a value's two labels stand on the axis, by whether the reader wants its newest and its
    /// last on screen: the newest filled, the other outlined. While the newest is on screen it is the
    /// last on screen too, so either switch shows it, filled.
    fn both_labels(&self, newest: bool, edge: bool, scrolled: bool) -> [bool; 2] {
        [!self.apart && (newest || edge && !scrolled), edge && (scrolled || self.apart)]
    }

    /// The guides across the lower panes. RSI and Stochastic RSI share a pane, and it one pair, at 20
    /// and 80 until moved; every other study in a pane of its own has its own, none until the reader sets a level.
    fn guides(&self) -> Vec<Guide> {
        let mut out: Vec<Guide> = Vec::new();
        for (_, study) in self.visible_studies() {
            let group = self.pane_group(study);
            let pair = matches!(group, Group::Pct | Group::Stoch);
            let Some(pane) = self.panes.iter().position(|p| p.group == group).filter(|i| *i > 0 && !(pair && out.iter().any(|g| g.pane == *i))) else { continue };
            let owner = if pair { "pct" } else { study.id.as_str() };
            let (line, boxed) = (self.styles.of(owner, "guides"), !self.styles.of(owner, "guideTags").off);
            for level in self.guide_levels(owner, if pair { [20.0, 80.0] } else { NO_GUIDES }) {
                if !level.is_nan() {
                    out.push(Guide { pane, level, color: line.color.unwrap_or(self.theme.border), width: line.width.unwrap_or(1.0), boxed });
                }
            }
        }
        out
    }

    /// The lower and the upper level `owner`'s guides are drawn at: none while they are off.
    #[inline(never)]
    fn guide_levels(&self, owner: &str, usual: [f64; 2]) -> [f64; 2] {
        if self.styles.of(owner, "guides").off { NO_GUIDES } else { [self.styles.number(owner, "lower", usual[0]), self.styles.number(owner, "upper", usual[1])] }
    }

    /// The last bar any of which is on the plot: the live one at the right edge,
    /// else the one the reader scrolled back to. Axis badges and the legend read it.
    fn last_shown(&self) -> usize {
        let n = self.total_bars();
        self.time.visible().1.round().within(0.0, n.saturating_sub(1) as f64) as usize
    }

    /// Bar indices overlapping the plot, widened by `extra` bars each side.
    /// Zoomed out past the usual half a pixel a bar, so that several stand on one pixel column.
    fn crowded(&self, dpr: f32) -> bool {
        self.time.bar_spacing * f64::from(dpr) < 0.49
    }

    fn marks(&self, dpr: f32) -> Marks {
        Marks::new(self.crowded(dpr))
    }

    /// Bars a pixel column holds where several share one (`crowded`), else 1: 2, 4, 8 and on, as they are joined
    /// (`Line`, `Blocks`), so that a pixel may hold two. Drawn bar by bar, a frame
    /// costs the bars on the plot, millions zoomed far out; drawn a column at a time, it costs the screen.
    fn per_column(&self, dpr: f32) -> usize {
        if self.tpo().is_some() || !self.crowded(dpr) { 1 } else { 1 << ((1.0 / (self.time.bar_spacing * f64::from(dpr))) as usize).max(1).ilog2() }
    }

    /// How much wider than the others the bodies of volume candles' bar `i` are drawn: by whole pairs of device
    /// pixels, so that its wick stays in the middle. A call of its own: worked into the loops, it slows every chart's.
    #[inline(never)]
    fn wider_by(&self, i: usize, dpr: f32) -> f32 {
        // The most there can be: none where the candles are too thin for a body (`candle_widths`), and a frame has thousands.
        let pairs = self.time.bar_spacing * f64::from(dpr) / 2.0;
        match self.time.warp.get(i..).and_then(|k| k.first_chunk()) {
            Some([a, b]) if pairs >= 1.25 => ((b.1 - a.1 - 1.0) * pairs) as i32 as f32 * 2.0 / dpr,
            _ => 0.0,
        }
    }

    /// Volume candles: every bar as many columns wide as its volume is times the mean of those before it, one to
    /// `WIDEST`. The plot's right edge stays where it is among the bars; those that stand as they were are not worked
    /// out again, so a tick costs the last alone.
    fn widen(&mut self) {
        let right = self.time.logical(self.time.width);
        let warp = &mut self.time.warp;
        let from = std::mem::replace(&mut self.widened, self.candles.len()).min(self.candles.len());
        warp.truncate(from + 1);
        if from == 0 {
            warp.clear();
            warp.push((0.0, 0.0));
        }
        let start = from.saturating_sub(WIDE_OVER);
        let mut sum = 0.0;
        for i in start..self.bars.len() {
            let volume = self.bars[i].volume.max(0.0);
            if i >= from {
                let times = volume * i.min(WIDE_OVER) as f64 / sum;
                // Not a number where there is none before it, or nothing traded.
                warp.push((i as f64 + 1.0, warp[i].1 + if times > 1.0 { times.min(WIDEST) } else { 1.0 }));
            }
            sum += volume;
            if i >= start + WIDE_OVER {
                sum -= self.bars[i - WIDE_OVER].volume.max(0.0);
            }
        }
        self.time.right_offset = self.time.offset_at(right);
    }

    /// `i0..=i1` a pixel column at a time, where the first bar stands: whole runs of `per_column` bars, counted from the
    /// first bar so that a scroll moves them along whole and nothing shimmers, and two of them where a pixel holds two.
    fn columns(&self, i0: usize, i1: usize, dpr: f32) -> impl Iterator<Item = Column> + '_ {
        let k = self.per_column(dpr);
        let x = self.time.xs();
        let uneven = k > 1 && !self.time.warp.is_empty();
        let pixel = move |x: f64| (x * f64::from(dpr) + 0.5) as i32;
        let mut next = (i0, x(i0 as f64));
        std::iter::from_fn(move || {
            let (a, here) = next;
            if a > i1 {
                return None;
            }
            // `k` is 1, 2, 4 and on: the run after the bar's own.
            let mut to = (a & !(k - 1)) + k;
            let mut there = x(to as f64);
            if k > 1 && pixel(there) == pixel(here) {
                to += k;
                there = x(to as f64);
            }
            // Volume candles, wide ones: half a run fewer, or the pixel between would stand empty.
            if uneven && pixel(there) > pixel(here) + 1 && to > a + k / 2 {
                to -= k / 2;
                there = x(to as f64);
            }
            next = (to, there);
            Some((a, i1.min(to - 1), here as f32))
        })
    }

    /// The columns of bars `i0..=i1` a line is drawn by, found once a frame for them all, and where each stands. A
    /// line is a whole pixel wide or more: that is a column, however many device pixels it has, and it stands in
    /// the middle of its own, for strokes side by side to meet without a seam.
    fn pixels(&self, i0: usize, i1: usize) -> Vec<Column> {
        let shared = self.per_column(1.0) > 1;
        self.columns(i0, i1, 1.0).map(|(a, b, x)| (a, b, if shared { (x + 0.5).floor() + 0.5 } else { x })).collect()
    }

    /// Bars `a..=b` as one: the first's time and open, the last's close, the highest high, the lowest low
    /// and the largest volume, as tall as the tallest of the volume bars it stands for.
    fn joined_bar(&self, a: usize, b: usize) -> Option<Bar> {
        let mut out = self.bar(a)?;
        let n = self.candles.len();
        if a < n {
            let end = b.min(n - 1);
            [out.high, out.low, out.volume] = span(self.blocks.as_ref(), &self.candles, a, end);
            out.close = self.candles[end].close;
            if let Some(l) = self.bar(n).filter(|_| b >= n) {
                (out.high, out.low, out.volume, out.close, out.live) = (out.high.max(l.high), out.low.min(l.low), out.volume.max(l.volume), l.close, true);
            }
        }
        Some(out)
    }

    fn visible_indices(&self, extra: f64) -> (usize, usize) {
        let n = self.total_bars();
        if n == 0 {
            return (0, 0);
        }
        let (from, to) = self.time.visible();
        let i0 = (from.floor() - extra).within(0.0, (n - 1) as f64) as usize;
        let i1 = (to.ceil() + extra).within(0.0, (n - 1) as f64) as usize;
        (i0, i1)
    }

    fn pane_extent(&self, group: Group, i0: usize, i1: usize) -> (f64, f64) {
        if matches!(group, Group::Pct | Group::Stoch) {
            return (0.0, 100.0);
        }
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        let mut take = |v: f64| {
            if v.is_finite() {
                lo = lo.min(v);
                hi = hi.max(v);
            }
        };
        // Indicators stop at the last closed bar; a series that runs into the forming one reaches it.
        let series = |line: &Line, take: &mut dyn FnMut(f64)| line.reach(None, i0, i1).into_iter().flatten().for_each(|v| take(v.0));
        if group == Group::Price {
            if let Some(b) = self.joined_bar(i0, i1) {
                take(b.high);
                take(b.low);
            }
            // As TPO profiles and footprint columns do not draw the averages, the range
            // does not hold them either: an EMA 200 far off squeezed every row there was.
            let averages = self.tpo().is_none() && !self.footprint_drawn() && !self.bars_only;
            if averages && !self.hidden.contains("ribbon") {
                series(&self.engine.ema12, &mut take);
                series(&self.engine.ema25, &mut take);
            }
        }
        let mut guides = Vec::new();
        // VWAP levels are labels at the edge: a year's, far off, would squeeze the bars.
        let studies = !(self.bars_only && group == Group::Price);
        for (_, study) in self.visible_studies().filter(|(_, s)| studies && self.pane_group(s) == group && s.kind != StudyKind::VwapLevels) {
            for line in study.lines.iter().filter(|l| !self.styles.of(&study.id, l.key).off) {
                series(&line.values, &mut take);
                if line.kind == LineType::Histogram {
                    take(0.0);
                }
            }
            for bar in study.candles.get(i0..=i1.min(study.candles.len().saturating_sub(1))).into_iter().flatten().flatten() {
                take(bar[1]);
                take(bar[2]);
            }
            if group != Group::Price {
                guides.extend_from_slice(&self.guide_levels(&study.id, NO_GUIDES));
            }
        }
        // A study's guides are held too, unless so far off that its line would lie flat: a level set for one market, on another.
        let reach = ((hi - lo) * 1.5).max(hi.abs().max(lo.abs()) * 0.5);
        let (from, to) = (lo - reach, hi + reach);
        for level in guides.into_iter().filter(|v| *v >= from && *v <= to) {
            lo = lo.min(level);
            hi = hi.max(level);
        }
        if lo > hi { (0.0, 1.0) } else { (lo, hi) }
    }

    // ------------------------------------------------------------------ render

    /// The whole chart in one frame, for a picture of it.
    pub fn render(&mut self, now: i64) -> &Frame {
        self.draw(now, true)
    }

    /// The chart without what follows the pointer and the clock: `render_over` draws that on a layer over it.
    pub fn render_base(&mut self, now: i64) -> &Frame {
        self.draw(now, false)
    }

    fn draw(&mut self, now: i64, whole: bool) -> &Frame {
        self.dirty = false;
        self.under.take();
        self.settle_live(now);
        let mut frame = std::mem::take(&mut self.frame);
        frame.begin(self.width, self.height, self.dpr, self.theme.background);
        // A background in two colours: the theme's at the top, fading to this one at the foot.
        let fade = self.styles.of("chart", "gradient");
        if let Some(bottom) = fade.color.filter(|_| !fade.off) {
            frame.gradient_rect(0.0, 0.0, self.width, self.height, self.theme.background, bottom);
        }
        if self.fits() {
            // Profiles first: the time scale is warped to their widths.
            self.refresh_tpo();
            self.layout();
            self.refresh_naked();
            if self.total_bars() == 0 {
                let message = self.message.clone().unwrap_or_else(|| "Loading…".to_string());
                frame.text(self.width / 2.0, self.height / 2.0, message, self.theme.text, Align::Center, Baseline::Middle, self.theme.font_px, None, None);
            } else {
                self.kept = self.paint(&mut frame);
                if whole {
                    self.paint_over(&mut frame, now);
                }
                self.request_history_if_near_start();
            }
        }
        if self.axis_left {
            frame.swap_sides(self.plot_width());
        }
        frame.settle(self.char_width / self.theme.font_px.max(1.0));
        self.frame = frame;
        &self.frame
    }

    /// Room enough for a chart.
    fn fits(&self) -> bool {
        self.width >= 40.0 && self.height >= 60.0
    }

    /// Whether anything on the chart is drawn by the page, on a layer of its own over this one's words.
    pub fn has_stickers(&self) -> bool {
        self.drawings.iter().any(|d| d.kind.is_sticker())
    }

    /// The crosshair, the scales and the countdown, over the chart as last drawn.
    pub fn render_over(&mut self, now: i64) -> &Frame {
        self.moved = false;
        self.last_second = second_of(now);
        let mut f = std::mem::take(&mut self.over);
        f.begin(self.width, self.height, self.dpr, self.theme.background);
        if self.fits() && self.total_bars() > 0 && !self.panes.is_empty() {
            self.paint_over(&mut f, now);
        }
        if self.axis_left {
            f.swap_sides(self.plot_width());
        }
        self.over = f;
        &self.over
    }

    /// The chart itself as it was last drawn, for its words.
    pub fn frame(&self) -> &Frame {
        &self.frame
    }

    /// `render_over`'s frame as it was last drawn, for a hit of the feed moving over it.
    pub fn over(&self) -> &Frame {
        &self.over
    }

    /// `render_feed`'s, as it was last drawn.
    pub fn feed(&self) -> &Frame {
        &self.feed
    }

    /// The liquidation feed's layer, over the chart as last drawn: hits land
    /// above the volume and ride up and out. Empty while there is no chart to
    /// stand on, or the chart is between markets.
    pub fn render_feed(&mut self, now: i64) -> &Frame {
        self.feed_at = now;
        self.feed_dirty = false;
        let mut f = std::mem::take(&mut self.feed);
        f.begin(self.width, self.height, self.dpr, self.theme.background);
        if self.fits() && self.total_bars() > 0 && !self.loading && !self.panes.is_empty() && !self.hidden.contains("liquidations") {
            self.paint_feed(&mut f, now);
        }
        if self.axis_left {
            f.swap_sides(self.plot_width());
        }
        self.feed = f;
        &self.feed
    }

    fn paint_feed(&self, f: &mut Frame, now: i64) {
        let t = &self.theme;
        let price = self.panes[0];
        let plot_w = price.plot.w;
        f.clip(Some(price.plot));
        let size = t.font_px + 1.0;
        let mark = (size + 4.0).round();
        let row = mark + 4.0;
        // Monospace glyphs scale with the size, from the axis font's width.
        let glyph = self.char_width * size / t.font_px;
        // At the foot of the pane, where the volume is shortest and the
        // candles are not: the feed rises from there rather than sitting
        // among the bodies.
        let foot = price.plot.bottom() - 4.0;
        // The newest hit pushes the whole stack up as it arrives, rather
        // than snapping a row taller between one frame and the next.
        let smallest = self.styles.number("liquidations", "min", 0.0);
        let shift = match self.liquidations.iter().rfind(|l| l.usd >= smallest) {
            Some(l) if now - l.at < LIQUIDATION_ENTER => row * (1.0 - (now - l.at).max(0) as f32 / LIQUIDATION_ENTER as f32),
            _ => 0.0,
        };
        // White or black candles on a chart of the same: the text takes the
        // background's contrast colour rather than vanish into it.
        let (long, short) = (self.styles.color("liquidations", "long", t.bear).readable_on(t.background), self.styles.color("liquidations", "short", t.bull).readable_on(t.background));
        for (slot, l) in self.liquidations.iter().rev().filter(|l| l.usd >= smallest).take(LIQUIDATION_ROWS).enumerate() {
            let age = (now - l.at).max(0);
            if age >= LIQUIDATION_TTL {
                break;
            }
            let y = foot - slot as f32 * row + shift;
            if y - row < price.plot.y {
                break;
            }
            // Full strength in the middle of its life: it arrives with the
            // stack and leaves by fading where it stands.
            let fade = (age as f32 / LIQUIDATION_ENTER as f32).min((LIQUIDATION_TTL - age) as f32 / LIQUIDATION_FADE as f32).within(0.0, 1.0);
            // A long liquidated is forced selling, so it takes the bear colour.
            let base = if l.long { long } else { short };
            let alpha = (40.0 + 200.0 * fade) as u8;
            let text = format!("{} ${}", if l.long { "LONG" } else { "SHORT" }, format_turnover(l.usd));
            let width = mark + 4.0 + text.len() as f32 * glyph;
            let left = (plot_w - width - 8.0).max(0.0);
            f.rect(left - 4.0, y - row + 1.0, width + 8.0, row - 1.0, t.background.with_alpha((190.0 * fade) as u8));
            f.icon(left + mark / 2.0, y - row / 2.0, mark, alpha, l.mark, Some(price.plot));
            f.text(left + mark + 4.0, y - row / 2.0, text, base.faded(alpha), Align::Left, Baseline::Middle, size, None, Some(price.plot));
        }
    }

    /// Bars the chart opens on, and the room right of the last: a screenful of
    /// candles, or the last few TPO sessions with space for the current one to grow.
    fn opening_bars(&self) -> (f64, f64) {
        if self.footprint_shown && self.tpo().is_none() && self.time.width > 0.0 {
            return ((self.time.width / footprint::READABLE_SPACING).max(3.0), self.right_bars());
        }
        let n = self.total_bars();
        // A few bars (a young market, a 36M chart) open as candles, not slivers.
        let (Some(_), Some(profiles)) = (self.tpo(), self.tpo_profiles.as_ref()) else { return (DEFAULT_VISIBLE_BARS.min((n as f64).max(FEW_BARS)), self.right_bars()) };
        let from = profiles.list.len().saturating_sub(TPO_FALLBACK_SESSIONS);
        let first = profiles.list.get(from).map_or(0, |p| p.first);
        // Room for the current profile to widen, and for its lines to be read.
        let room = profiles.list.last().map_or(0.0, |p| p.widest as f64 * 0.5).max(TPO_RIGHT_COLUMNS);
        ((n - first).max(1) as f64, room)
    }

    /// Profiles for every split in the loaded bars, rebuilt only when a bar or
    /// an option they are built from changes.
    fn refresh_tpo(&mut self) {
        let Some(period) = self.tpo() else {
            self.tpo_profiles = None;
            return;
        };
        let bars = &self.bars;
        if self.tpo_profiles.as_ref().is_some_and(|p| p.fresh(period, bars, &self.footprint, &self.tpo_settings, &self.tpo_edits)) {
            return;
        }
        let tick = tpo::infer_tick(bars, self.precision());
        self.tpo_profiles = tpo::build(bars, period, tick, &self.footprint, &self.tpo_settings, &self.tpo_edits);
    }

    /// The profile under the pointer, by position, while the pointer is over the price pane.
    fn tpo_hovered(&self) -> Option<(usize, usize)> {
        let (x, y) = self.crosshair?;
        let pane = self.panes.first()?;
        let profiles = self.tpo_profiles.as_ref().filter(|_| self.tpo().is_some())?;
        if !(x >= 0.0 && x < pane.plot.w && y >= pane.plot.y && y <= pane.plot.bottom()) {
            return None;
        }
        let bar = self.time.logical(f64::from(x)).round();
        let bar = (bar >= 0.0).then_some(bar as usize)?;
        profiles.at_bar(bar).map(|k| (k, bar))
    }

    fn request_history_if_near_start(&mut self) {
        let Some(first) = self.candles.first().map(|c| c.open_time) else { return };
        if self.history_asked != Some(first) && self.time.visible().0 < HISTORY_MARGIN_BARS {
            self.history_asked = Some(first);
            self.events.push(Event::NeedHistory { before: first });
        }
    }

    /// The last price line's rising and falling colours, as the reader set them, else the theme's:
    /// what a study coloured `bull` or `bear` draws in.
    fn rising_falling(&self) -> (Color, Color) {
        let t = &self.theme;
        let pick = |key, theme: Color| self.styles.of("price", key).color.unwrap_or(theme).with_alpha(255).readable_on(t.background);
        (pick("lastUp", t.bull), pick("lastDown", t.bear))
    }

    /// A study's colour by name: `bull` and `bear` the last price line's, and `bull1f`, `bear1f` a shade of them.
    fn named_color(&self, name: &str) -> Option<Color> {
        let (rising, falling) = self.rising_falling();
        let base = match name.get(..4) {
            Some("bull") => rising,
            Some("bear") => falling,
            _ => return Color::parse(name),
        };
        Some(if name.len() > 4 { base.with_alpha(0x1f) } else { base })
    }

    fn line_color(&self, owner: &str, line: &tradoor_core::studies::StudyLine, study_index: usize, line_index: usize) -> Color {
        self.styles
            .of(owner, line.key)
            .color
            .or_else(|| line.rgba.filter(|c| *c > 2).map(Color::rgba))
            .or_else(|| line.color.and_then(|c| self.named_color(c)))
            .unwrap_or(self.theme.study_palette[(study_index + line_index) % self.theme.study_palette.len()])
    }

    /// The colour a line's legend value and axis tag are shown in: what it is
    /// drawn in at its last value. A script's line coloured bar by bar takes
    /// that bar's, `upcolor` and `downcolor` the theme's; a histogram with no
    /// colour named is the theme's up or down by the value's sign. As of the bar before `end`.
    fn shown_color(&self, owner: &str, line: &tradoor_core::studies::StudyLine, study_index: usize, line_index: usize, end: usize) -> Color {
        let own = self.styles.of(owner, line.key).color;
        let named = line.rgba.filter(|c| *c > 2).is_some() || line.color.is_some();
        if own.is_some() || named {
            return self.line_color(owner, line, study_index, line_index);
        }
        let last = line.values[..line.values.len().min(end)].iter().enumerate().rev().find_map(|(i, v)| v.map(|v| (i, v)));
        if let (Some(bars), Some((i, _))) = (line.bar_rgba.as_deref(), last)
            && let Some(c) = bars.get(i).copied().filter(|c| *c != 0)
        {
            return self.ink(c).with_alpha(255);
        }
        match (line.kind, last) {
            (LineType::Histogram, Some((_, v))) if v >= 0.0 => self.styles.color(owner, "histogram", self.theme.study_up).with_alpha(255),
            (LineType::Histogram, Some(_)) => self.styles.color(owner, "histogramDown", self.theme.study_down).with_alpha(255),
            _ => self.line_color(owner, line, study_index, line_index),
        }
    }

    /// A script's colour for candle `i`, where one colours them.
    fn bar_rgba(&self, i: usize) -> Option<Color> {
        self.formulas.iter().filter(|s| !self.hidden.contains(&s.id)).filter_map(|s| s.art.as_ref()?.bar_colors.get(i).copied()).filter(|c| *c != 0).last().map(Color::rgba)
    }

    /// What a script shades behind its bars, in its own pane: runs of a colour as one box each.
    fn paint_backgrounds(&self, f: &mut Frame, i0: usize, i1: usize) {
        for study in self.formulas.iter().filter(|s| !self.hidden.contains(&s.id)) {
            let Some(art) = study.art.as_ref() else { continue };
            let Some(pane) = self.panes.iter().find(|p| p.group == study.group) else { continue };
            for colours in &art.backgrounds {
                let mut i = i0;
                while i <= i1.min(colours.len().saturating_sub(1)) && !colours.is_empty() {
                    let c = colours[i];
                    let mut j = i;
                    while j < i1.min(colours.len() - 1) && colours[j + 1] == c {
                        j += 1;
                    }
                    if c != 0 {
                        let [x0, x1] = [i, j + 1].map(|edge| self.time.edge_x(edge as f64) as f32);
                        f.rect(x0, pane.plot.y, x1 - x0, pane.plot.h, Color::rgba(c).shade());
                    }
                    i = j + 1;
                }
            }
        }
    }

    /// A script's drawing as the chart's own drawings are: its points' bar places (or places from
    /// the right edge, worked out now) at their times, its settings read as a drawing's are.
    fn script_drawing(&self, d: &tradoor_core::studies::ArtDrawing, pane: &PaneView) -> Option<DrawingShape> {
        let kind = DrawingKind::parse(&d.kind)?;
        let mut points = Vec::with_capacity(d.points.len());
        for &(x, price) in &d.points {
            let logical = if x > FROM_EDGE { self.time.logical(self.time.width - (RIGHT_EDGE - x) * self.time.bar_spacing) } else { x };
            points.push(Anchor { time: crate::geometry::logical_to_time(&self.times, logical)?, price });
        }
        let mut style = DrawingStyle::from_pairs(d.options.split(';').filter_map(|p| p.split_once('=')).map(|(k, v)| (k.trim(), v.trim())));
        if d.color != 0 {
            style.color = Some(Color::rgba(d.color));
        }
        if d.width > 0.0 {
            style.width = Some(d.width);
        }
        if d.style != 0 {
            style.dash = [Dash::Solid, Dash::Dashed, Dash::Dotted][usize::from(d.style.min(2))];
        }
        style.pane = self.panes.first().is_some_and(|p| p.group != pane.group).then_some(pane.group);
        let label = (!d.text.is_empty()).then(|| d.text.clone());
        Some(DrawingShape { label, style, ..DrawingShape::new(None, kind, points) })
    }

    /// A script's shapes, in its pane: boxes, lines, then labels over them, `under` the candles or over them.
    fn paint_art(&self, f: &mut Frame, pane: &PaneView, art: &tradoor_core::studies::FormulaArt, under: bool) {
        let side = |kind: usize, i: usize| if i < art.other[kind] { !art.behind } else { under };
        let t = &self.theme;
        // A place counted from the right edge (`rightedge`) is worked out here, so it holds as the chart is zoomed.
        let x = |l: f64| if l > FROM_EDGE { (self.time.width - (RIGHT_EDGE - l) * self.time.bar_spacing) as f32 } else { self.time.x(l) as f32 };
        let y = |p: f64| pane.scale.y(p) as f32;
        let newest = self.candles.len() as f64 - 1.0;
        for (i, b) in art.boxes.iter().enumerate() {
            f.behind(side(0, i));
            let (x1, x2, y1, y2) = (x(b.x1), x(b.x2), y(b.y1), y(b.y2));
            let (left, top, w, h) = (x1.min(x2), y1.min(y2), (x2 - x1).abs(), (y2 - y1).abs());
            if b.fill != 0 {
                f.rect(left, top, w, h, Color::rgba(b.fill));
            }
            if b.border != 0 {
                f.stroke_rect(left, top, w, h, b.width, Color::rgba(b.border));
            }
        }
        for (i, l) in art.lines.iter().enumerate() {
            f.behind(side(1, i));
            if l.color == 0 {
                continue;
            }
            let (mut a, mut b) = ((x(l.x1), y(l.y1)), (x(l.x2), y(l.y2)));
            // Extended to past the pane's edge, along its own direction.
            let (dx, dy) = (b.0 - a.0, b.1 - a.1);
            let len = (dx * dx + dy * dy).sqrt();
            if l.extend != 0 && len > 0.0 {
                let far = (pane.plot.w + pane.plot.h) * 2.0 / len;
                if l.extend & 1 != 0 {
                    a = (a.0 - dx * far, a.1 - dy * far);
                }
                if l.extend & 2 != 0 {
                    b = (b.0 + dx * far, b.1 + dy * far);
                }
            }
            let color = Color::rgba(l.color);
            match l.style {
                1 | 2 => {
                    let (on, off) = if l.style == 1 { (6.0, 4.0) } else { (l.width.max(1.5), 3.0) };
                    f.dashed_line(a.0, a.1, b.0, b.1, l.width, color, on, off);
                }
                _ => f.line(a.0, a.1, b.0, b.1, l.width, color),
            }
        }
        for (i, d) in art.drawings.iter().enumerate() {
            f.behind(side(2, i));
            if let Some(shape) = self.script_drawing(d, pane) {
                if let Some(placed) = self.place(&shape, false) {
                    drawings::paint(f, &placed, placed.plot, t);
                }
            }
        }
        for (i, l) in art.labels.iter().enumerate() {
            f.behind(side(3, i));
            let note = l.size > 3;
            let size = t.font_px * [0.8, 0.9, 1.0, 1.25][usize::from(l.size & 3)];
            let (px, py, plot) = (x(l.x), y(l.y), pane.plot);
            // Out of sight, words and all: most of a long chart's are, and need not be measured. No letter is wider than it is tall.
            let reach = l.text.len() as f32 * size + 40.0;
            if l.x < newest && (px + reach < plot.x || px - reach > plot.x + plot.w) {
                continue;
            }
            let lines: Vec<&str> = l.text.split('\n').collect();
            let widest = lines.iter().map(|s| letters(s)).max().unwrap_or(0) as f32;
            let (pad_x, pad_y, gap, leading) = (5.0, 3.0, if note { 22.0 } else { 7.0 }, size * 1.3);
            let (w, h) = (widest * self.char_width * size / t.font_px + pad_x * 2.0, lines.len() as f32 * leading + pad_y * 2.0);
            let seen = px >= plot.x && px <= plot.x + plot.w;
            if note && (!seen || f64::from(w) > f64::from(l.size / 4) * self.time.bar_spacing) {
                continue;
            }
            let (mut left, top) = match l.place {
                0 => (px - w / 2.0, py - gap - h),
                1 => (px - w / 2.0, py + gap),
                2 => (px - gap - w, py - h / 2.0),
                3 => (px + gap, py - h / 2.0),
                _ => (px - w / 2.0, py - h / 2.0),
            };
            // Kept whole in the pane, moved along: one at a bar in view, and one at the newest bar or
            // past it, which would run off the right edge (the chart keeps little room after its bars).
            let ahead = l.x >= newest;
            let was = left;
            if (ahead || seen) && w + 4.0 < plot.w {
                left = left.min(plot.x + plot.w - w - 2.0).max(plot.x + 2.0);
            }
            let moved = left != was;
            let boxed = !note && !l.plain && l.color != 0;
            if boxed {
                let fill = Color::rgba(l.color);
                f.rect(left, top, w, h, fill);
                // A point from the box to its price.
                match l.place {
                    0 | 1 => {
                        let (edge, tip) = if l.place == 0 { (top + h, py - 2.0) } else { (top, py + 2.0) };
                        f.triangle((px - 4.0, edge), (px + 4.0, edge), (px, tip), fill);
                    }
                    2 | 3 if !moved => {
                        let (edge, tip) = if l.place == 2 { (left + w, px - 2.0) } else { (left, px + 2.0) };
                        f.triangle((edge, py - 4.0), (edge, py + 4.0), (tip, py), fill);
                    }
                    _ => {}
                }
            }
            let ink = match (l.text_color, l.color) {
                (0, 0) => t.text,
                (0, own) if boxed => Color::rgba(own).ink(),
                (0, own) | (own, _) => Color::rgba(own),
            };
            // A trade's note stands off its candles: the chart's background behind it, its words in bold.
            if note && l.plain {
                f.rect(left, top, w, h, t.background.with_alpha(215));
            }
            for (k, line) in lines.iter().enumerate() {
                let ink = match line.as_bytes()[..] {
                    [b'@', ..] if note => t.background.contrast_text(),
                    [b'+' | b'-', ..] if note => Color::rgba(l.color),
                    _ => ink,
                };
                f.text(left + w / 2.0, top + pad_y + leading * (k as f32 + 0.5), (*line).to_string(), ink, Align::Center, Baseline::Middle, size, None, Some(pane.plot));
                if let Some(t) = f.texts.last_mut() {
                    t.face = u8::from(note);
                }
            }
        }
    }

    /// A script's table, over all in its pane.
    fn paint_table(&self, f: &mut Frame, pane: &PaneView, art: &tradoor_core::studies::FormulaArt) {
        let t = &self.theme;
        if let (Some((down, across)), false) = (art.table, art.cells.is_empty()) {
            let size = t.font_px - 1.0;
            let row_h = size * 1.6;
            // As many columns as a cell can name, those not there of no width.
            let (mut widths, mut th) = ([0f32; 256], 0f32);
            for c in &art.cells {
                let w = &mut widths[usize::from(c.col)];
                *w = w.max(letters(&c.text) as f32 * self.char_width * size / t.font_px + 14.0);
                th = th.max((f32::from(c.row) + 1.0) * row_h);
            }
            let tw = widths.iter().sum::<f32>();
            let plot = pane.plot;
            // At the start, in the middle or at the end of the room there is.
            let place = |at: u8, from: f32, room: f32| from + [8.0, room / 2.0, room - 8.0][usize::from(at.min(2))];
            let (left, top) = (place(across, plot.x, plot.w - tw), place(down, plot.y, plot.h - th));
            f.rect(left, top, tw, th, t.label_background.with_alpha(230));
            for c in &art.cells {
                let cx = left + widths[..usize::from(c.col)].iter().sum::<f32>();
                let cy = top + f32::from(c.row) * row_h;
                let w = widths[usize::from(c.col)];
                if c.background != 0 {
                    f.rect(cx, cy, w, row_h, Color::rgba(c.background));
                }
                let ink = if c.color != 0 { Color::rgba(c.color) } else { t.text };
                f.text(cx + 7.0, cy + row_h / 2.0, c.text.clone(), ink, Align::Left, Baseline::Middle, size, None, Some(plot));
            }
        }
    }

    /// A line coloured bar by bar: each stretch in the colour of the bar it ends at.
    #[allow(clippy::too_many_arguments)]
    fn paint_coloured(&self, f: &mut Frame, scale: &PriceScale, values: &[Option<f64>], colours: &[u32], i0: usize, i1: usize, width: f32, pattern: Pattern) {
        let end = i1.min(values.len().saturating_sub(1));
        // The last point drawn to, and those of the bar at hand.
        let mut pts = Vec::new();
        // Bars sharing a pixel: a point a column.
        for (i, _, x) in self.columns(i0, end, f.dpr) {
            let Some(v) = values[i] else {
                pts.clear();
                continue;
            };
            let y = scale.y(v) as f32;
            if pattern == Pattern::Step {
                self.tread(f, &mut pts, i, i, y, width);
            } else {
                pts.push((x, y));
            }
            let c = colours.get(i).copied().unwrap_or(0);
            if c != 0 {
                stroke(f, scale, &pts, width, self.ink(c), pattern);
            }
            pts[0] = pts[pts.len() - 1];
            pts.truncate(1);
        }
    }

    /// A step line's level over bars `a..=b`: from where the first starts to where the last ends, on whole pixels.
    fn tread(&self, f: &Frame, into: &mut Vec<(f32, f32)>, a: usize, b: usize, y: f32, width: f32) {
        for edge in [a, b + 1] {
            into.push((f.level(self.time.edge_x(edge as f64) as f32, width), f.level(y, width)));
        }
    }

    /// A script's colour bar by bar: `upcolor` and `downcolor` (1 and 2) are the theme's own.
    fn ink(&self, c: u32) -> Color {
        match c {
            1 => self.theme.study_up,
            2 => self.theme.study_down,
            c => Color::rgba(c),
        }
    }

    /// The last price line's colour under a candle: the candle's, or the theme's own for the last price; readable
    /// on the chart either way, for white candles on a white chart left both line and badge unseen.
    fn last_color(&self, b: &Bar) -> Color {
        let (key, usual) = if b.close >= b.open { ("lastUp", self.theme.bull) } else { ("lastDown", self.theme.bear) };
        self.styles.of("price", key).color.unwrap_or(usual).with_alpha(255).readable_on(self.theme.background)
    }

    fn paint(&self, f: &mut Frame) -> Kept {
        let t = &self.theme;
        let pointed = self.pointed();
        let n = self.total_bars();
        let (i0, i1) = self.visible_indices(1.0);
        let to = self.time.visible().1;
        let price = self.panes[0];
        let plot_w = price.plot.w;
        let avail = self.time_axis_top();

        // The time axis's labels, where they fall: a grid's upright lines stand on them too.
        let tpo = self.tpo().is_some() && self.tpo_profiles.is_some();
        let mut candidates = Vec::new();
        // One label's room, in time: longer than hours or days, only the bars that begin one are weighed.
        let gap = self.char_width * 6.0 + 22.0;
        let room = (f64::from(gap) / self.time.bar_spacing) as i64 * bar_span(self.timeframe);
        let least = if room > 2 * DAY { DAY } else if room > 2 * HOUR { HOUR } else { 1_000 };
        // Bars sharing a pixel are weighed a column at a time, each against the column before.
        let k = self.per_column(f.dpr);
        let first = i0 - i0 % k;
        let shown = |i: usize| self.bar(i).map(|b| self.shown_time(b.time));
        let mut before = first.checked_sub(k).and_then(shown);
        for i in (first..=i1).step_by(k).filter(|_| !tpo) {
            let Some(here) = shown(i) else { continue };
            let prev = before.replace(here);
            // Ticks and ranges: a bar opening in the same second as the one before has no time of its own to show.
            if prev.is_none_or(|p| p.div_euclid(least) != here.div_euclid(least)) {
                let x = self.time.x(i as f64) as f32;
                if (0.0..plot_w).contains(&x) {
                    candidates.push((ticks::boundary_weight(prev, here), x, here));
                }
            }
        }
        // On past the last bar to the scale, in the timeframe's steps: the axis and the grid run on into the room there.
        if let Some(last) = self.bar(n.saturating_sub(1)).filter(|_| !tpo) {
            let (mut t, mut i) = (last.time, n);
            loop {
                // Those that begin nothing are stepped over: zoomed out, there is room for hundreds of thousands.
                let idle = idle_bars(self.timeframe, t, self.shown_time(t) - t, least);
                (t, i) = (t + idle * bar_span(self.timeframe), i + idle as usize);
                let x = self.time.x(i as f64) as f32;
                let next = self.timeframe.end(t);
                if x >= plot_w || next <= t {
                    break;
                }
                if x >= 0.0 {
                    let (prev, shown) = (self.shown_time(t), self.shown_time(next));
                    if prev.div_euclid(least) != shown.div_euclid(least) {
                        candidates.push((ticks::boundary_weight(Some(prev), shown), x, shown));
                    }
                }
                (t, i) = (next, i + 1);
            }
        }
        let days = self.labels() & WEEKDAYS != 0 && self.timeframe.approx_ms() <= DAY;
        let time_marks = ticks::pick_time_labels(&candidates, gap, days);

        // ---- the grid, under everything, where the chart asks for one: a line at each price and time label
        let grid = self.styles.of("chart", "grid");
        if grid.width.is_some() && !grid.off {
            let color = grid.color.unwrap_or(t.border);
            // Which lines: 0 both, 1 the level ones alone, 2 the upright ones alone.
            let axes = self.styles.number("chart", "gridAxes", 0.0);
            for pane in self.panes.iter().filter(|p| !p.over && axes != 2.0) {
                f.clip(Some(pane.plot));
                let (ticks, scale, _) = self.ticks(pane);
                for v in ticks {
                    f.hline(0.0, plot_w, scale.y(v) as f32, 1.0, color);
                }
            }
            f.clip(None);
            for (x, _) in time_marks.iter().filter(|_| axes != 1.0) {
                f.vline(*x, 0.0, avail, 1.0, color);
            }
        }

        // ---- guides under everything in the lower panes
        let guides = self.guides();
        for guide in &guides {
            let pane = &self.panes[guide.pane];
            let y = pane.scale.y(guide.level) as f32;
            f.clip(Some(pane.plot));
            f.dashed_line(0.0, y, plot_w, y, guide.width, guide.color, 4.0, 4.0);
        }

        // ---- price pane: the ribbon under the candles, volume at the foot, and
        // the mark over the volume — the bars sit where it does and would bury it
        f.clip(Some(price.plot));
        let foot = !tpo && self.footprint_drawn();
        let mut tpo_tags = Vec::new();
        // What the reader sends to the back goes here, under the candles or the profiles.
        f.ground(price.plot);
        if let (true, Some(profiles)) = (tpo, self.tpo_profiles.as_ref()) {
            let edge_x = |e: f64| self.time.edge_x(e) as f32;
            let y = |p: f64| price.scale.y(p) as f32;
            let view = tpo::View { plot: price.plot, column: self.time.bar_spacing as f32, char_width: self.char_width, theme: t, edge_x: &edge_x, y: &y, bars: &self.bars, hovered: pointed.profile, decimals: self.precision() };
            tpo_tags = tpo::paint(f, &view, profiles, &self.tpo_settings);
        }
        let dpr = f.dpr;
        // A line through the closes in place of the candles, where the chart asks for one.
        let line = self.styles.of("price", "line");
        let as_line = !tpo && !foot && line.width.is_some() && !line.off;
        // The candles, bars sharing a pixel as one, for all that stands on them: the ribbon, the volume and themselves.
        // A bar past each edge too, so the line runs off the plot rather than stopping short of it.
        let past = usize::from(as_line);
        let bars: Vec<(Column, Bar)> = if tpo || foot { Vec::new() } else { self.columns(i0.saturating_sub(past), i1 + past, dpr).filter_map(|(a, b, x)| Some(((a, b, f.snap(x)), self.joined_bar(a, b)?))).collect() };
        // A line can run past the last bar: to what is on screen, not to the bars.
        let far = (to.ceil() + 1.0).max(0.0) as usize;
        let pixels = self.pixels(i0, far);
        let ribbon_styles = [("bull", t.ribbon_fast), ("bear", t.ribbon_slow)].map(|(key, theirs)| (self.styles.of("ribbon", key), theirs));
        let mut ribbon = None;
        self.paint_backgrounds(f, i0, i1);
        if !tpo && !foot && !self.hidden.contains("ribbon") {
            let ink = |bullish: bool| {
                let (style, theirs) = &ribbon_styles[usize::from(!bullish)];
                (!style.off).then(|| self.brighter("ribbon", style.color.unwrap_or(theirs.with_alpha(t.ribbon_fill_alpha))))
            };
            self.paint_between(f, &price.scale, [&self.engine.ema12, &self.engine.ema25], [ink(true), ink(false)], &pixels, &[]);
            ribbon = Some(ribbon_styles.map(|(style, theirs)| style.color.unwrap_or(theirs).with_alpha(255)));
        }
        let (body_dev, wick) = candle_widths(self.time.bar_spacing, dpr);
        let body = body_dev / dpr;
        // Every one as wide, but for volume candles: asked once, not of each bar.
        let even = self.time.warp.is_empty();
        // The volume's figures on the axis, as a price's are: the live bar's filled and, scrolled
        // back, the last one on screen's outlined.
        let mut volume_scale: Option<(f32, f32, f64, Color, Color)> = None;
        if !tpo && !foot && !self.hidden.contains("volume") {
            let max_vol = self.joined_bar(i0, i1).map_or(0.0, |b| b.volume);
            if max_vol > 0.0 {
                let share = self.styles.number("volume", "height", 18.0).within(5.0, 60.0) as f32 / 100.0;
                // Standing on the overlays, where a script lies along the foot.
                let floor = price.plot.bottom() - price.plot.h * self.overlays().iter().map(|o| o.1).sum::<f32>();
                let (top, h) = (floor - price.plot.h * share, price.plot.h * share);
                let (up_style, down_style) = (self.styles.of("volume", "up"), self.styles.of("volume", "down"));
                let (up, down) = (up_style.color.unwrap_or(t.study_up.with_alpha(t.volume_alpha)), down_style.color.unwrap_or(t.study_down.with_alpha(t.volume_alpha)));
                // A closed bar's ink and the live one's, the same for all of them.
                let inks = [down, up].map(|c| [c, c.with_alpha(0x25)].map(|c| self.brighter("volume", c)));
                let mut marks = self.marks(dpr);
                for &((i, _, x), b) in &bars {
                    let y = top + h * (1.0 - (b.volume / max_vol) as f32);
                    let rose = b.close >= b.open;
                    if if rose { up_style.off } else { down_style.off } {
                        continue;
                    }
                    let body = if even { body } else { body + self.wider_by(i, dpr) };
                    marks.add(f, x, y, floor, body, inks[usize::from(rose)][usize::from(b.live)]);
                }
                marks.done(f);
                volume_scale = Some((floor, h, max_vol, up, down));
            }
        }
        let mut closes = Vec::new();
        // The candles' parts as the chart's settings have them: a body, borders and wicks each with
        // their up and down colours, any of them off; up against the bar before, where asked.
        let part = |key: &str| self.styles.of("price", key);
        let (body_style, wick_up, wick_down, border_up, border_down) = (part("body"), part("wickUp"), part("wickDown"), part("borderUp"), part("borderDown"));
        let by_previous = self.styles.number("price", "prev", 0.0) == 1.0;
        let bordered = border_up.width.is_some() && !border_up.off;
        let mut marks = self.marks(dpr);
        let y = price.scale.ys();
        let (line_width, line_pattern) = (line.width.unwrap_or(2.0), line.pattern.unwrap_or(Pattern::Solid));
        for &((i, last, x), b) in &bars {
            if as_line {
                let y = y(b.close) as f32;
                if line_pattern == Pattern::Step {
                    self.tread(f, &mut closes, i, last, y, line_width);
                } else {
                    closes.push((x, y));
                }
                continue;
            }
            // The bar before a forming one is the newest closed: either way, a candle held.
            let before = if by_previous { i.checked_sub(1).and_then(|j| self.candles.get(j)) } else { None };
            let up = b.close >= before.map_or(b.open, |p| p.close);
            let base = self.bar_rgba(last).unwrap_or(if up { t.bull } else { t.bear });
            let alpha = if b.live { 0x80 } else { t.candle_alpha };
            let fill = base.with_alpha(alpha);
            let tone = |up_style: PlotStyle, down_style: PlotStyle| if up { up_style } else { down_style }.color.map_or(fill, |c| c.with_alpha(alpha));
            let wick_color = tone(wick_up, wick_down);
            let [yh, yl, yo, yc] = [b.high, b.low, b.open, b.close].map(|v| y(v) as f32);
            // On an inverted scale the high lies below the low: the wicks run from the body's ends either way.
            let (yh, yl) = (yh.min(yl), yh.max(yl));
            let (top, bottom) = (yo.min(yc), yo.max(yc));
            if body_dev < 2.0 {
                // Too thin for a body: one line, in the outline's colour or the wick's where the
                // candles have them, and readable on the chart: white candles on white vanished.
                let thin = if bordered { tone(border_up, border_down) } else if !wick_up.off { wick_color } else { fill };
                marks.add(f, x, yh, yl, wick.max(1.0 / dpr), thin.readable_on(t.background));
                continue;
            }
            if !wick_up.off {
                if top - yh > 0.0 {
                    f.vline(x, yh, top, wick, wick_color);
                }
                if yl - bottom > 0.0 {
                    f.vline(x, bottom, yl, wick, wick_color);
                }
            }
            let h = (bottom - top).max(1.0 / dpr);
            let body = if even { body } else { body + self.wider_by(i, dpr) };
            if !body_style.off {
                f.crisp_rect(x - body / 2.0, top, body, h, fill);
            }
            if bordered || b.live {
                f.stroke_rect(x - body / 2.0, top, body, h, 1.0 / dpr, if bordered { tone(border_up, border_down) } else { base });
            }
        }
        marks.done(f);
        stroke(f, &price.scale, &closes, line_width, line.color.unwrap_or(Color::hex(0x2962ff)), line_pattern);
        if foot {
            // A thin candle at the left of every slot, or in its middle, the cells beside
            // it: a bar the server never recorded still says where it went. One the chart's
            // own colour would hide, white on white, is outlined in what can be seen.
            let seen = [t.bear, t.bull].map(|c| (c, c.readable_on(t.background)));
            for i in i0..=i1 {
                let Some(b) = self.bar(i) else { continue };
                let s = footprint::slot(self.time.x(i as f64) as f32, self.time.bar_spacing as f32, self.footprint_options.centred());
                if s.candle_width <= 0.0 {
                    continue;
                }
                let sc = &price.scale;
                let (color, line) = seen[usize::from(b.close >= b.open)];
                let (yh, yl, yo, yc) = (sc.y(b.high) as f32, sc.y(b.low) as f32, sc.y(b.open) as f32, sc.y(b.close) as f32);
                let x = f.snap(s.candle);
                f.vline(x, yh, yl, 1.0, line);
                let (left, top, h) = (x - s.candle_width / 2.0, yo.min(yc), (yo - yc).abs().max(1.0));
                f.crisp_rect(left, top, s.candle_width, h, color);
                if line != color {
                    f.stroke_rect(left, top, s.candle_width, h, 1.0 / f.dpr, line);
                }
            }
            let x = |l: f64| self.time.x(l) as f32;
            let y = |p: f64| price.scale.y(p) as f32;
            let view = footprint::View { dpr: f.dpr, plot: price.plot, bar_spacing: self.time.bar_spacing as f32, table: self.footprint_table(price.plot.h), char_width: self.char_width, theme: t, x: &x, y: &y };
            // Each column at the place its own time sits, so a minute the
            // server never recorded leaves a gap rather than shifting the rest.
            let newest = self.newest_time();
            let placed: Vec<(f64, &footprint::Bar)> =
                self.footprint.iter().filter(|bar| bar.time <= newest).filter_map(|bar| time_to_logical(&self.times, bar.time as f64).map(|l| (l, bar))).collect();
            let live = self.live.map(|l| (self.candles.len(), l.low, l.high));
            footprint::paint_naked(f, &view, &self.footprint_naked.levels, live, self.footprint_options.profile);
            let step = self.footprint_step(&price);
            footprint::paint(f, &view, &placed, self.footprint_options, step);
            if self.footprint_options.under != 0 {
                // Under the candle and its lowest row, whichever reaches further down.
                let mut feet = Vec::new();
                for (l, bar) in placed.iter().filter(|(l, _)| (i0..=i1).contains(&(*l as usize))) {
                    if let (Some(b), Some(first), Some(last)) = (self.bar(*l as usize), bar.levels.first(), bar.levels.last()) {
                        let mut foot = 0.0f32;
                        for p in [b.low, b.high, (first.0 / step + 1e-9).floor() * step, last.0 + step] {
                            foot = foot.max(y(p));
                        }
                        feet.push(footprint::total(x(*l), foot, bar));
                    }
                }
                footprint::under(f, &view, &feet, self.footprint_options);
            }
            // Its top edge lights up when it is about to be taken, or is held.
            if let Some(top) = self.table_top().filter(|_| matches!(self.drag, Drag::Table { .. }) || pointed.table) {
                f.hline(price.plot.x, price.plot.right(), top, 1.0, t.text.with_alpha(170));
            }
        }
        // The long EMA is worked out still, for what reads it, but no longer drawn: an EMA study of 200 is.

        // ---- studies, each in its pane
        let mut lines = Vec::new();
        for (index, study) in self.visible_studies() {
            let Some(pane) = self.panes.iter().find(|p| p.group == self.pane_group(study)) else { continue };
            let under = self.styles.number(&study.id, "behind", f64::from(u8::from(study.art.as_ref().is_some_and(|a| a.behind)))) == 1.0;
            f.behind(under);
            f.clip(Some(pane.plot));
            if study.kind == StudyKind::Cvd {
                let zero = self.styles.of(&study.id, "zero");
                if !zero.off {
                    let y = pane.scale.y(0.0) as f32;
                    let ink = zero.color.unwrap_or(self.theme.text.with_alpha(0x66));
                    let width = zero.width.unwrap_or(1.0);
                    match zero.pattern.unwrap_or(Pattern::Dashed) {
                        Pattern::Dashed => f.dashed_line(0.0, y, pane.plot.w, y, width, ink, 4.0, 4.0),
                        Pattern::Dotted => f.dashed_line(0.0, y, pane.plot.w, y, width, ink, 1.0, 3.0),
                        _ => f.hline(0.0, pane.plot.w, y, width, ink),
                    }
                }
            }
            self.paint_study_candles(f, &pane.scale, &study.candles, i0, i1, body, &study.id, study.art.as_deref());
            // Where its lines start again, the same for all of them: looked for once.
            let anchored = study.lines.iter().map(|l| l.style).find(|s| matches!(s, LineStyle::Anchored(..))).unwrap_or(LineStyle::Solid);
            let turns = self.turns(anchored, i0, far);
            for fill in &study.fills {
                let values = |key: &str| study.lines.iter().find(|l| l.key == key).map(|l| &l.values);
                let paint = |key: &str, color: &str| {
                    let own = self.styles.of(&study.id, key);
                    if own.off { None } else { own.color.or_else(|| (fill.rgba != 0).then(|| Color::rgba(fill.rgba).shade())).or_else(|| self.named_color(color)) }
                };
                if let (Some(a), Some(b)) = (values(fill.upper), values(fill.lower)) {
                    self.paint_between(f, &pane.scale, [a, b], [paint(fill.key, fill.color), paint(fill.crossed_key, fill.crossed_color)], &pixels, &turns);
                }
            }
            self.paint_boxes(f, &pane, study);
            if study.kind == StudyKind::VisibleProfile {
                self.paint_visible_profile(f, &pane, study);
            }
            if study.kind == StudyKind::LiqLevels {
                self.paint_liq_levels(f, &pane, study);
            }
            let mut tags = Vec::new();
            let more = self.wider(&study.id);
            for (li, line) in study.lines.iter().enumerate() {
                let own = self.styles.of(&study.id, line.key);
                let width = own.width.unwrap_or(line.width) + more;
                match (line.kind, line.style) {
                    _ if own.off => {}
                    (LineType::Histogram, _) => {
                        // A formula's histogram in the colour it names, or bar by bar; else above zero and below in the theme's.
                        // `upcolor` and `downcolor` (1 and 2) are the theme's own: as no colour at all.
                        let own_colour = (study.kind == StudyKind::Formula).then(|| own.color.or_else(|| line.rgba.filter(|c| *c > 2).map(Color::rgba)).or_else(|| line.color.and_then(Color::parse))).flatten();
                        let bars = line.bar_rgba.as_deref().filter(|_| own.color.is_none());
                        self.paint_histogram(f, &pane.scale, &line.values, i0, i1, body, &study.id, own_colour, bars);
                    }
                    (LineType::Line, LineStyle::None) => {}
                    (LineType::Line, _) if line.dots => {
                        let color = self.line_color(&study.id, line, index, li);
                        let bars = line.bar_rgba.as_deref().filter(|_| own.color.is_none());
                        for (a, b, _) in self.columns(i0, far.min(line.values.len().saturating_sub(1)), f.dpr) {
                            let Some([first, second]) = line.values.reach(bars, a, b) else { continue };
                            for (v, i) in [first, second].into_iter().take(if first.1 == second.1 { 1 } else { 2 }) {
                                let c = bars.and_then(|b| b.get(i).copied()).map_or(color, |c| self.ink(c));
                                f.circle(self.time.x(i as f64) as f32, pane.scale.y(v) as f32, width.max(1.0) + 0.5, c);
                            }
                        }
                    }
                    (LineType::Line, _) if line.bar_rgba.is_some() && own.color.is_none() => {
                        let colours = line.bar_rgba.as_deref().unwrap_or(&[]);
                        self.paint_coloured(f, &pane.scale, &line.values, colours, i0, far, width, own.pattern.unwrap_or(line.pattern));
                    }
                    (LineType::Line, LineStyle::Tag) => tags.extend(line.values.iter().rev().flatten().next().map(|v| (pane.scale.y(*v) as f32, line.label.clone(), self.line_color(&study.id, line, index, li)))),
                    (LineType::Line, style) => self.paint_series(f, &pane.scale, &line.values, &pixels, if matches!(style, LineStyle::Anchored(..)) { &turns } else { &[] }, self.line_color(&study.id, line, index, li), width, style, own.pattern.unwrap_or(line.pattern)),
                }
            }
            self.paint_tags(f, &pane, tags, index, &mut lines);
            if !study.segments.is_empty() {
                self.paint_levels(f, &pane, study, index, &mut lines);
            }
            if !study.markers.is_empty() {
                self.paint_marks(f, &pane, study, i0, i1);
            }
            if let Some(art) = study.art.as_ref() {
                self.paint_art(f, &pane, art, under);
                // Its table is read over the candles, wherever the rest of it is.
                f.behind(false);
                self.paint_table(f, &pane, art);
            }
            f.behind(false);
        }

        // ---- flow marks: a minute that ran hard one way, where it traded
        f.clip(Some(price.plot));
        let spots = self.flow_spots(&price);
        // Those with a number over the rest, and the hardest over all.
        for numbered in [false, true] {
            for s in spots.iter().rev() {
                if s.numbered != numbered {
                    continue;
                }
                let mark = &self.flow[s.at];
                let base = self.flow_style(mark).color.unwrap_or(if mark.net > 0.0 { t.study_up } else { t.study_down });
                let on = pointed.flow == Some(s.at);
                // A clear body and a crisp edge: a faint disc alone sank into the candles under it. A number needs one more solid.
                let body = base.faded(if on || numbered { 200 } else { 115 });
                f.circle(s.x, s.y, s.r, body);
                f.ring(s.x, s.y, s.r - 0.5, 1.0, base.faded(235));
                if on {
                    f.ring(s.x, s.y, s.r + 2.5, 1.0, base);
                }
                if numbered {
                    f.text(s.x, s.y, footprint::figures(mark.net.abs(), 2), body.over(t.background).ink(), Align::Center, Baseline::Middle, t.font_px - 2.0, None, Some(price.plot));
                }
            }
        }

        // ---- ribbon crosses, last price, drawings
        f.clip(Some(price.plot));
        // Not over bars closer than a pixel: some hundreds of them there are one smear.
        if !tpo && !self.hidden.contains("ribbon") && !self.styles.of("ribbon", "marks").off && !self.crowded(dpr) {
            let (rising, falling) = (self.styles.color("ribbon", "bull", t.ribbon_fast).with_alpha(255), self.styles.color("ribbon", "bear", t.ribbon_slow).with_alpha(255));
            for (k, cross) in self.engine.crosses.iter().enumerate().filter(|(_, c)| c.index >= i0 && c.index <= i1) {
                // The word where there is room for it since the last cross of its kind, two back; else the mark alone.
                let named = self.engine.crosses.get(k.wrapping_sub(2)).is_none_or(|c| (cross.index - c.index) as f64 * self.time.bar_spacing >= f64::from(self.char_width) * 5.0);
                // A cross on the forming bar is past the closed candles: its bar is the live one.
                let Some(c) = self.bar(cross.index) else { continue };
                let x = self.time.x(cross.index as f64) as f32;
                // Under the low, pointing up at it, or over the high, pointing down.
                let (at, down, color, word, baseline) = if cross.bull { (c.low, 1.0, rising, "Bull", Baseline::Top) } else { (c.high, -1.0, falling, "Bear", Baseline::Bottom) };
                let tip = price.scale.y(at) as f32 + 6.0 * down;
                f.triangle((x, tip), (x - 5.0, tip + 8.0 * down), (x + 5.0, tip + 8.0 * down), color);
                if named {
                    f.text(x, tip + 10.0 * down, word, color, Align::Center, baseline, t.font_px - 1.0, None, Some(price.plot));
                }
            }
        }
        let last = self.bar(n - 1).unwrap(); // n > 0
        let last_y = price.scale.y(last.close) as f32;
        if !self.styles.of("price", "lastLine").off && !self.apart {
            f.dashed_line(0.0, last_y, plot_w, last_y, 1.0, self.last_color(&last), 2.0, 2.0);
        }
        for level in self.levels(HIGH_LOW_LINES, DAY_CLOSE_LINE) {
            if !level.is_nan() {
                let y = f.snap(price.scale.y(level) as f32);
                f.dashed_line(0.0, y, plot_w, y, 1.0, t.text, 2.0, 4.0);
            }
        }

        let (mut drawing_tags, mut held) = (Vec::new(), Vec::new());
        // What the chart itself has written so far: the numbers a trading line's tag takes the place of.
        let written = f.texts.len();
        // Trading lines' tags that would cover each other: stacked, each joined to its line by a bend.
        // Only those lines are placed for it, a first time (`stack_tags` says what each tag holds). Tags of
        // one name too crowded to stand apart (a dense ladder's orders) are first made one (`merge_tags`).
        let shapes = || self.drawings.iter().map(|d| (d, false)).chain(self.draft.iter().map(|d| (d, true)));
        let mut tags: Vec<[f32; 6]> = Vec::new();
        let mut names: Vec<&str> = Vec::new();
        let mut keys: Vec<u32> = Vec::new();
        // The shapes that may merge, by drawing: their names and sizes.
        let mut named: Vec<Option<&DrawingShape>> = Vec::new();
        for (k, (d, draft)) in shapes().enumerate() {
            let mut key = 0;
            named.push(None);
            if d.kind == DrawingKind::Horizontal && d.style.compact {
                if let Some(p) = self.place(d, draft) {
                    if let (Some((h, x, w)), Some(&(_, y))) = (drawings::tag_box(&p, t), p.points.first()) {
                        // A group is the tags standing from one place: a mirrored tag's right end.
                        tags.push([k as f32, p.plot.y, if d.style.flip { x + w } else { x }.round(), y, h, p.plot.bottom()]);
                        if let Some(m) = d.style.merge.as_deref() {
                            let at = match names.iter().position(|n| *n == m) {
                                Some(at) => at,
                                None => {
                                    names.push(m);
                                    names.len() - 1
                                }
                            };
                            key = at as u32 + 1;
                        }
                    }
                    if key != 0 {
                        named[k] = Some(d);
                    }
                }
            }
            keys.push(key);
        }
        let runs = if names.is_empty() { Vec::new() } else { drawings::merge_tags(&mut tags, &keys, 2.0) };
        drawings::stack_tags(&mut tags, 2.0);
        // A merged run: its first drawing's tag says them all, with a bracket over their lines; the others
        // draw their lines from the bracket, the farthest keeping its price on the axis.
        enum Merge {
            Lead(String, (f32, f32, f32)),
            Member(f32, bool),
        }
        let mut merges: Vec<Option<Merge>> = Vec::new();
        for (members, top, foot) in runs {
            let Some(&lead) = members.first() else { continue };
            let (Some(Some(d)), Some(at)) = (named.get(lead), tags.iter().find(|x| x[0] == lead as f32)) else { continue };
            let qty: f64 = members.iter().filter_map(|&k| named.get(k).copied().flatten().and_then(|x| x.style.qty)).sum();
            // Their sizes summed where they were given (not while figures are hidden).
            // Pushed, not format!: its machinery costs the wasm kilobytes.
            let mut text = String::from(d.style.merge.as_deref().unwrap_or(""));
            text.push_str(" \u{d7}");
            text.push_str(&tradoor_core::format::fixed(members.len() as f64, 0));
            if qty > 0.0 {
                text.push_str(" \u{b7} ");
                text.push_str(&tradoor_core::format::fixed(qty, d.style.qty_decimals.unwrap_or(4)));
                text.push(' ');
                text.push_str(d.style.unit.as_deref().unwrap_or(""));
            }
            let text = text.trim_end().to_string();
            // Its box stands where the group does (`tags`): a mirrored tag's right end, else its left.
            let (h, w) = drawings::tag_size(&d.style, t, letters(&text));
            let bx = if d.style.flip { at[2] - w - h / 2.0 - 10.0 } else { at[2] + w + h / 2.0 + 10.0 };
            if merges.len() < keys.len() {
                merges.resize_with(keys.len(), || None);
            }
            let last = *members.last().unwrap_or(&lead);
            for &k in &members {
                merges[k] = Some(if k == lead { Merge::Lead(text.clone(), (top, foot, bx)) } else { Merge::Member(bx, k == last) });
            }
        }
        // The trading lines with a tag last, over every other drawing.
        for tagged in [false, true] {
            for (k, (d, draft)) in shapes().enumerate() {
                if d.style.compact != tagged {
                    continue;
                }
                let Some(mut placed) = self.place(d, draft) else { continue };
                // Only a trading line has a tag to look for: every other drawing skips the search.
                placed.tag_y = (d.style.compact && !tags.is_empty()).then(|| tags.iter().find(|x| x[0] == k as f32)).flatten().map(|x| x[3]).filter(|&y| placed.points.first().is_some_and(|p| (p.1 - y).abs() >= 0.5));
                let mut on_axis = true;
                match merges.get(k) {
                    Some(Some(Merge::Lead(text, bracket))) => {
                        placed.tag_text = Some(text.clone());
                        placed.bracket = Some(*bracket);
                    }
                    Some(Some(Merge::Member(from, last))) => {
                        placed.tag_hidden = true;
                        placed.line_from = Some(*from);
                        on_axis = *last;
                    }
                    _ => {}
                }
                placed.hovered = placed.shape.id.is_some() && placed.shape.id == pointed.drawing;
                f.behind(d.style.behind && !tagged);
                f.clip(Some(placed.plot));
                // A frame's words go over all its fills, so a number under a tag would be written across it: it is left out.
                if let Some(tag) = drawings::tag_rect(&placed, t) {
                    f.clear_texts(written, tag, self.char_width / t.font_px.max(1.0));
                    held.push(tag);
                }
                if d.kind.is_sticker() {
                    self.make(&placed);
                }
                drawings::paint(f, &placed, placed.plot, t);
                // Its dots over the candles, where they can be seen and held, whichever side of them it is on.
                f.behind(false);
                drawings::paint_handles(f, &placed, t);
                drawing_tags.extend(drawings::profile_tags(&placed, t));
                // A trading line's price, on the axis.
                let s = &placed.shape.style;
                if on_axis && placed.shape.kind == DrawingKind::Horizontal && s.price_labels && (s.label_right || s.compact) {
                    drawing_tags.extend(placed.shape.points.first().map(|p| (p.price, s.color.unwrap_or(t.drawing))));
                }
            }
        }
        f.clip(Some(price.plot));

        // Price alerts: a level in its own style (dashed unless set otherwise),
        // solid while the pointer holds it, with a ring by the axis. The ring and the badge keep the colour whole,
        // however faint the line, so the level can always be found and read.
        let held_alert = match self.drag {
            Drag::Alert { id, .. } => Some(id),
            _ => pointed.alert,
        };
        for a in &self.alerts {
            let y = f.snap(price.scale.y(a.price) as f32);
            let color = a.color.unwrap_or(t.alert);
            let picked = self.selected_alert == Some(a.id);
            match a.dash {
                _ if held_alert == Some(a.id) || picked => f.hline(0.0, plot_w, y, a.width, color),
                Dash::Solid => f.hline(0.0, plot_w, y, a.width, color),
                Dash::Dashed => f.dashed_line(0.0, y, plot_w, y, a.width, color, 4.0, 3.0),
                Dash::Dotted => f.dashed_line(0.0, y, plot_w, y, a.width, color, a.width.max(1.5), 3.0),
            }
            // Picked, the ring fills: it can be dragged now.
            f.circle(plot_w - 10.0, y, if picked { 5.5 } else { 4.5 }, color.with_alpha(255));
            if !picked {
                f.circle(plot_w - 10.0, y, 3.0, t.background);
            }
        }

        drawing_tags.extend(tpo_tags.iter().map(|l| (l.price, l.color)));
        drawing_tags.extend(self.alerts.iter().map(|a| (a.price, a.color.unwrap_or(t.alert))).filter(|_| self.labels() & NO_ALERTS == 0));
        Kept { pointed, times: time_marks, guides, tags: drawing_tags, held, levels: self.levels(HIGH_LOW, DAY_CLOSE), volume: volume_scale, ribbon, lines }
    }

    /// What follows the pointer and the clock, and the scales, whose labels make room for both: over the chart as
    /// `paint` left it (`kept`).
    fn paint_over(&self, f: &mut Frame, now: i64) {
        let t = &self.theme;
        let Kept { times, guides, tags, held, levels, volume, ribbon, .. } = &self.kept;
        let n = self.total_bars();
        let price = self.panes[0];
        let plot_w = price.plot.w;
        let avail = self.time_axis_top();
        let tpo = self.tpo().is_some() && self.tpo_profiles.is_some();
        let last = self.bar(n - 1).unwrap(); // n > 0
        let last_y = price.scale.y(last.close) as f32;

        // ---- the dots of the reader's own drawing under a mouse, to be taken hold of at once
        if let Some((x, y)) = self.crosshair.filter(|_| self.tool.is_none() && !self.panning())
            && let Some(mut d) = self.offered(x, y).filter(|id| self.selected != Some(*id)).and_then(|id| self.place(self.drawn(id)?, false))
        {
            d.selected = true;
            f.clip(Some(d.plot));
            drawings::paint_handles(f, &d, t);
        }

        // ---- crosshair
        let hover = self.crosshair.filter(|(x, y)| *x >= 0.0 && *x < plot_w && *y >= 0.0 && *y < avail && !matches!(self.drag, Drag::Separator { .. } | Drag::Table { .. }));
        let snapped = hover.and_then(|(x, y)| self.held_at(x, y));
        let hover = hover.map(|(x, y)| (x, snapped.map_or(y, |p| price.scale.y(p) as f32)));
        // Another chart's crosshair, in a layout keeping them in step, stands where this one's is not.
        let hover_slot = match hover {
            Some((x, _)) => self.slot_at(x),
            None => self.linked_slot(),
        };
        f.clip(None);
        let labels = self.labels();
        if let Some(slot) = hover_slot.filter(|_| labels & NO_CROSS_LINES == 0) {
            let x = f.snap(self.time.x(slot as f64) as f32);
            f.dashed_line(x, 0.0, x, avail, 1.0, t.crosshair, 4.0, 4.0);
            // An order preview on the chart (`chart/hcross`) stands in for the level line.
            if let Some((_, cy)) = hover.filter(|(_, cy)| self.pane_at(*cy).is_some() && self.styles.of("chart", "hcross").number.is_none()) {
                f.dashed_line(0.0, cy, plot_w, cy, 1.0, t.crosshair, 4.0, 4.0);
            }
        }

        // The best bid and ask: of now, so not on bars of the past.
        let quote = self.quote.map(|v| if self.replay || self.apart { f64::NAN } else { v });
        let inks = [t.bull, t.bear];
        for (v, ink) in quote.iter().zip(inks).filter(|(v, _)| labels & QUOTE_LINES != 0 && !v.is_nan()) {
            let y = f.snap(price.scale.y(*v) as f32);
            if y > price.plot.y && y < price.plot.bottom() {
                // Up to a trading line's tag and on from its other end.
                let tag = held.iter().find(|h| y >= h.y && y < h.bottom()).map_or((plot_w, plot_w), |h| (h.x, h.right()));
                f.dashed_line(0.0, y, tag.0, y, 1.0, ink, 2.0, 4.0);
                f.dashed_line(tag.1, y, plot_w, y, 1.0, ink, 2.0, 4.0);
            }
        }

        // ---- chrome
        f.vline(plot_w, 0.0, avail, 1.0, t.border);
        f.hline(0.0, self.width, avail, 1.0, t.border);
        // Between panes: the borders' colour unless the reader set one, or none.
        let sep = self.styles.of("chart", "separator");
        for pane in self.panes.iter().filter(|p| !p.over && p.plot.y > 0.5 && !sep.off) {
            f.hline(0.0, self.width, pane.plot.y, sep.width.unwrap_or(1.0), sep.color.unwrap_or(t.border));
        }

        // ---- badges: last values, countdown, crosshair price — placed first so
        // tick labels can step out of their way
        let font = t.font_px;
        let badge_h = font + 6.0;
        struct Badge<'a> {
            pane: usize,
            y: f32,
            text: String,
            bg: Color,
            fg: Color,
            /// An exchange's mark before the text: a script's line named after the exchange.
            mark: Option<u8>,
            /// Scrolled back, the last bar on screen's value: drawn outlined, the live one filled.
            outline: bool,
            /// Whose value it is and, of several lines, which: over the plot beside it. With no text of its own, that alone is written.
            name: [&'a str; 2],
            /// The price now: the others make room for it.
            now: bool,
        }
        impl Badge<'_> {
            /// Whether it writes on the axis, and over the plot beside it.
            fn has(&self) -> [bool; 2] {
                [!self.text.is_empty(), !self.name[0].is_empty()]
            }
        }
        let lengths: [String; 2];
        let mut badges: Vec<Badge> = Vec::new();
        /// A tag on a pane's axis, its words the ones that read on its colour unless given.
        #[inline(never)]
        fn tag(badges: &mut Vec<Badge<'_>>, pane: usize, y: f32, text: String, (bg, fg): (Color, Option<Color>), mark: Option<u8>, outline: bool) {
            badges.push(Badge { pane, y, text, bg, fg: fg.unwrap_or(if outline { bg } else { bg.contrast_text() }), mark, outline, name: [""; 2], now: false });
        }
        /// Names the last tag made.
        fn name<'a>(badges: &mut [Badge<'a>], name: [&'a str; 2]) {
            if let Some(b) = badges.last_mut() {
                b.name = name;
            }
        }
        let p = self.precision();
        let shown = self.last_shown();
        let price_tag = |badges: &mut Vec<Badge>, v: f64, aside: f32, inks: (Color, Option<Color>), outline: bool| {
            tag(badges, 0, price.scale.y(v) as f32 + aside, self.axis_text(Group::Price, v), inks, None, outline);
        };
        for &(level, color) in tags {
            price_tag(&mut badges, level, 0.0, (color.with_alpha(255), None), false);
        }
        // At the price now, which is mostly the bid or the ask: the high and the ask go over it, the others
        // under, the bid after the countdown. Inverted, the other way about.
        let [high, low, close] = *levels;
        let [bid, ask] = if labels & QUOTES != 0 { quote } else { [f64::NAN; 2] };
        let (mut ends, mut sides) = ([0.0, 0.01], [-0.002, 0.006]);
        if self.invert_scale {
            ends.reverse();
            sides.reverse();
        }
        for (v, whose, aside, ink) in [(high, "High", ends[0], t.text), (low, "Low", ends[1], t.text), (close, "Prev close", 0.02, t.text), (bid, "Bid", sides[1], inks[0]), (ask, "Ask", sides[0], inks[1])] {
            if !v.is_nan() {
                price_tag(&mut badges, v, aside, (t.border, Some(ink.readable_on(t.border))), false);
                name(&mut badges, [whose, ""]);
            }
        }
        if let Some((floor, h, most, up, down)) = *volume {
            // A low bar's tag stays whole above the time axis, and the old one clear of the live one.
            let mut live = f32::MAX;
            let want = self.study_labels("volume", labels);
            let (on, alone) = self.label_places(want, shown + 1 < n);
            for (i, outline) in [(n - 1, false), (shown, true)] {
                if let Some(b) = self.bar(i).filter(|_| on[usize::from(outline)]) {
                    let color = if b.close >= b.open { up } else { down }.with_alpha(255);
                    let mut y = (floor - h * (b.volume / most).min(1.0) as f32).min(price.plot.bottom() - badge_h / 2.0);
                    if (y - live).abs() < badge_h {
                        y = live - badge_h;
                    }
                    live = y;
                    tag(&mut badges, 0, y, if alone { String::new() } else { format_volume(b.volume) }, (if outline { color.readable_on(t.background) } else { color }, None), None, outline);
                    if want[2] {
                        name(&mut badges, ["Volume", ""]);
                    }
                }
            }
        }
        // The ribbon's two averages, in the band's colour there.
        if let Some(inks) = *ribbon {
            let want = self.study_labels("ribbon", labels);
            let (on, alone) = self.label_places(want, shown + 1 < n);
            let (fast, slow) = self.styles.lengths();
            lengths = [fast, slow].map(|n| if want[2] { tradoor_core::format::fixed(n as f64, 0) } else { String::new() });
            for (i, outline) in [(n - 1, false), (shown, true)] {
                if let (true, Some(&Some(fast)), Some(&Some(slow))) = (on[usize::from(outline)], self.engine.ema12.get(i), self.engine.ema25.get(i)) {
                    let color = inks[usize::from(fast < slow)];
                    let color = if outline { color.readable_on(t.background) } else { color };
                    for (v, which) in [(fast, &lengths[0]), (slow, &lengths[1])] {
                        tag(&mut badges, 0, price.scale.y(v) as f32, if alone { String::new() } else { self.axis_text(Group::Price, v) }, (color, None), None, outline);
                        if want[2] {
                            name(&mut badges, ["EMA", which]);
                        }
                    }
                }
            }
        }
        // Scrolled back, a study's value at the plot's right edge is written too, outlined;
        // a series shifted on into the future is read as far as the plot shows it.
        let edge = self.time.visible().1.round().max(0.0) as usize + 1;
        for (index, study) in self.visible_studies() {
            let Some(pane_index) = self.panes.iter().position(|pn| pn.group == self.pane_group(study)) else { continue };
            let pane = self.panes[pane_index];
            let want = self.study_labels(&study.id, labels);
            if want == [false; 3] {
                continue;
            }
            for (li, line) in study.lines.iter().enumerate().filter(|(_, l)| l.badge && !self.styles.of(&study.id, l.key).off) {
                let mark = study.art.as_ref().and(MARK_NAMES.iter().position(|m| line.label.eq_ignore_ascii_case(m))).map(|m| m as u8);
                let (on, alone) = self.label_places(want, edge < line.values.len());
                for outline in [false, true] {
                    let end = if outline { edge.min(line.values.len()) } else { line.values.len() };
                    if let Some(v) = line.values[..end].iter().rev().flatten().next().copied().filter(|_| on[usize::from(outline)]) {
                        let color = self.badge_color(study, line, index, li, end);
                        let color = if outline { color.with_alpha(255).readable_on(t.background) } else { color };
                        tag(&mut badges, pane_index, pane.scale.y(v) as f32, if alone { String::new() } else { self.axis_text(study.group, v) }, (color, None), mark, outline);
                        if want[2] {
                            // Of several lines each is named, after the study without its numbers: BB Upper.
                            let many = study.lines.iter().filter(|l| l.badge).count() > 1;
                            let end = study.label.as_bytes().windows(2).position(|w| w[0] == b' ' && w[1].is_ascii_digit()).filter(|_| many);
                            let whose = end.and_then(|i| study.label.get(..i)).unwrap_or(&study.label);
                            name(&mut badges, [whose, if many && line.label != whose { &line.label } else { "" }]);
                        }
                    }
                }
            }
        }
        // The price's own after the rest: where one may lie over another, on top. Scrolled back,
        // the last bar on screen's close too, outlined in its candle's colour.
        let [last_label, edge_label] = self.both_labels(labels & NO_LAST == 0, labels & NO_EDGE == 0, shown + 1 < n);
        if let Some(b) = self.bar(shown).filter(|_| edge_label) {
            price_tag(&mut badges, b.close, 0.0, (self.last_color(&b), None), true);
        }
        if last_label {
            price_tag(&mut badges, last.close, 0.0, (self.last_color(&last), None), false);
            if let Some(b) = badges.last_mut() {
                b.now = true;
            }
        }
        if self.counting() {
            let close_at = self.timeframe.end(self.timeframe.align(now));
            // Right under the price: next to it among the labels, which then make room for both.
            let under = if labels & OVERLAPPING == 0 { 0.005 } else { badge_h };
            tag(&mut badges, 0, if last_label { last_y + under } else { last_y }, format_countdown(close_at - now), (t.countdown_background, Some(t.countdown_text)), None, false);
        }
        // One whose price is out of its pane's sight is not written; one the others push stays in it.
        badges.retain(|b| {
            let plot = self.panes[b.pane].plot;
            b.y >= plot.y && b.y <= plot.bottom()
        });
        if labels & OVERLAPPING == 0 {
            tradoor_core::sort::insertion_sort_by(&mut badges, |a, b| (a.pane, a.y) < (b.pane, b.y));
            /// Each clear of the one before it, on the axis and over the plot apart: down the scale or, from
            /// the last to the first (`up`), up it, off neither end of its pane.
            #[inline(never)]
            fn part(list: &mut [Badge], panes: &[PaneView], badge_h: f32, up: bool) {
                let (n, way) = (list.len(), if up { -1.0 } else { 1.0 });
                let (mut pane, mut ends) = (usize::MAX, [0.0; 2]);
                for k in 0..n {
                    let b = &mut list[if up { n - 1 - k } else { k }];
                    let plot = panes[b.pane].plot;
                    if b.pane != pane {
                        (pane, ends) = (b.pane, [if up { -plot.bottom() - badge_h / 2.0 } else { f32::NEG_INFINITY }; 2]);
                    }
                    let mut y = b.y * way;
                    for (end, has) in ends.iter().zip(b.has()) {
                        if has {
                            y = y.max(end + badge_h);
                        }
                    }
                    b.y = (y * way).max(plot.y);
                    for (end, has) in ends.iter_mut().zip(b.has()) {
                        if has {
                            *end = b.y * way;
                        }
                    }
                }
            }
            // The price now stays at its price: those over it make way upward, the rest down, and back up
            // where that is past the foot.
            if let Some(at) = badges.iter().position(|b| b.now) {
                part(&mut badges[..=at], &self.panes, badge_h, true);
            }
            part(&mut badges, &self.panes, badge_h, false);
            part(&mut badges, &self.panes, badge_h, true);
        }
        // The crosshair's price over every one of them.
        if let Some((cy, pi)) = hover.filter(|_| labels & NO_CROSS_PRICE == 0).and_then(|(_, cy)| Some((cy, self.pane_at(cy)?))) {
            let pane = &self.panes[pi];
            let value = snapped.filter(|_| pi == 0).unwrap_or_else(|| pane.scale.price(f64::from(cy)));
            // A name goes with the value it covers: beside the crosshair's price it would name that.
            for b in badges.iter_mut().filter(|b| b.pane == pi && (b.y - cy).abs() < badge_h / 2.0) {
                b.name[0] = "";
            }
            tag(&mut badges, pi, cy, self.axis_text(pane.group, value), (t.label_background, Some(t.countdown_text.readable_on(t.label_background))), None, false);
        }
        // The guides' own levels, boxed where no value stands.
        for guide in guides.iter().filter(|g| g.boxed) {
            let pane = &self.panes[guide.pane];
            let y = pane.scale.y(guide.level) as f32;
            if !pane.over && !badges.iter().any(|b| b.pane == guide.pane && !b.text.is_empty() && (b.y - y).abs() < badge_h) {
                tag(&mut badges, guide.pane, y, self.format_value(pane.group, guide.level), (t.border, Some(t.text)), None, false);
            }
        }

        // ---- price tick labels, skipping any a badge sits on
        // An overlay's scale is read off its badges: ticks would sit among the candle pane's,
        // and the candle pane's are not written where an overlay lies, which holds no candles.
        let overlaid = self.panes.iter().filter(|p| p.over).map(|p| p.plot.y).fold(f32::INFINITY, f32::min);
        // The footprint's table holds no prices: its rows' names stand there.
        let table = self.table_top().map(|top| (top, self.footprint_table(self.panes[0].plot.h)));
        for (pi, pane) in self.panes.iter().enumerate().filter(|(_, p)| !p.over) {
            let axis = Rect { x: plot_w, y: pane.plot.y, w: self.axis_width, h: pane.plot.h };
            if let Some((top, height)) = table.filter(|_| pi == 0) {
                footprint::table_names(f, t, axis, (top, height), font, self.char_width / t.font_px.max(1.0), self.footprint_options.stats);
            }
            // A label every 30 to 60 pixels, as dense as the badges between them allow.
            let (ticks, scale, counted) = self.ticks(pane);
            let decimals = match pane.group {
                Group::Price => p,
                Group::Pct | Group::Stoch => 2,
                _ => ticks::step_decimals(&ticks).max(2),
            };
            let step = if ticks.len() > 1 { (ticks[1] - ticks[0]).abs() } else { 0.0 };
            let label = |v: f64| if let Some(decimals) = counted { self.count_text(v, decimals) } else if pane.group == Group::Price && self.billions { format_billions(v, step) } else if matches!(pane.group, Group::Oi | Group::Delta | Group::Cvd | Group::Volume) || matches!(pane.group, Group::Formula(_)) && v.abs() >= 1e4 { if v.abs() < 1.0 && v != 0.0 { format_volume(v) } else { format_compact(v) } } else { format_price(v, Some(decimals)) };
            for v in ticks {
                let y = scale.y(v) as f32;
                let under_table = pi == 0 && table.is_some_and(|(top, _)| y > top - 6.0);
                let near_badge = badges.iter().any(|b| b.pane == pi && !b.text.is_empty() && (b.y - y).abs() < badge_h);
                if y < pane.plot.y + 6.0 || y > pane.plot.bottom() - 6.0 || (pi == 0 && y > overlaid - 6.0) || under_table || near_badge {
                    continue;
                }
                f.text(plot_w + 6.0, y, label(v), t.text, Align::Left, Baseline::Middle, font, None, Some(axis));
            }
        }
        for (k, badge) in badges.iter().enumerate() {
            // Its value on the axis, and its name over the plot beside it: no wider than leaves the bars to be read.
            for side in 0..2 {
                if !badge.has()[side] {
                    continue;
                }
                let (mut words, mut left, mut w) = (badge.text.clone(), plot_w + 1.0, self.axis_width - 1.0);
                if side == 1 {
                    words = badge.name[0].to_string();
                    if !badge.name[1].is_empty() {
                        words.push(' ');
                        words.push_str(badge.name[1]);
                    }
                    if let Some((cut, _)) = words.char_indices().nth(NAME_CHARS.min((plot_w * 0.4 / self.char_width) as usize)) {
                        words.truncate(cut);
                        words.push('…');
                    }
                    w = letters(&words) as f32 * self.char_width + 10.0;
                    left = if self.axis_left { 0.0 } else { plot_w - w };
                    if held.iter().any(|h| h.x < left + w && h.right() > left && (h.y + h.h / 2.0 - badge.y).abs() < (h.h + badge_h) / 2.0) {
                        continue;
                    }
                }
                let mut room = Rect { x: left, y: 0.0, w, h: avail };
                // Text lies above every box: a badge's stops at each drawn over it (the crosshair's, or
                // any where they may overlap), so none shows through, and one covered to its middle shows none.
                for over in badges.iter().skip(k + 1).filter(|b| b.pane == badge.pane && b.has()[side]) {
                    let (gap, bottom) = (badge.y - over.y, room.bottom());
                    if gap.abs() < badge_h / 2.0 {
                        room.h = 0.0;
                    } else if gap < 0.0 {
                        room.h = room.h.min(over.y - badge_h / 2.0 - room.y);
                    } else {
                        room.y = room.y.max(over.y + badge_h / 2.0);
                        room.h = bottom - room.y;
                    }
                }
                room.h = room.h.max(0.0);
                f.crisp_rect(left, badge.y - badge_h / 2.0, w, badge_h, badge.bg);
                // Outlined: the chart's colour inside a one-pixel ring of the badge's.
                if badge.outline {
                    f.crisp_rect(left + 1.0, badge.y - badge_h / 2.0 + 1.0, w - 2.0, badge_h - 2.0, t.background);
                }
                let mut x = left + 5.0;
                if let Some(mark) = badge.mark.filter(|_| side == 0) {
                    f.icon(left + 2.0 + font / 2.0, badge.y, font, 255, mark, Some(room));
                    x += font;
                }
                // In the middle of its box as that lands on the pixels.
                f.text(x, f.snap(badge.y - badge_h / 2.0) + badge_h / 2.0, words, badge.fg, Align::Left, Baseline::Middle, font, None, Some(room));
            }
        }

        // ---- time labels
        let time_axis = Rect { x: 0.0, y: avail, w: plot_w, h: TIME_AXIS_HEIGHT };
        let cross_label = hover_slot.filter(|_| labels & NO_CROSS_TIME == 0).and_then(|slot| Some((slot, self.slot_time(slot)?))).map(|(slot, time)| {
            let monthly = self.timeframe.source().interval == Interval::Mo1;
            let text = ticks::crosshair_label(self.shown_time(time), self.timeframe.source().interval.ms(), monthly);
            let w = text.len() as f32 * self.char_width + 12.0;
            // Held on the axis near its ends: the times it covers there make way, not those it would have covered.
            ((self.time.x(slot as f64) as f32 - w / 2.0).within(0.0, (plot_w - w).max(0.0)), text, w)
        });
        // Under profiles, each one's day where it starts.
        if let (true, Some(profiles), Some(period)) = (tpo && labels & NO_TIMES == 0, self.tpo_profiles.as_ref(), self.tpo()) {
            let gap = self.char_width * 11.0;
            let mut last_right = f32::NEG_INFINITY;
            for profile in &profiles.list {
                let x = self.time.edge_x(profile.first as f64) as f32;
                // Not written out only to be found off the axis: a day or a month is under ten letters.
                if x > plot_w || x < -10.0 * self.char_width {
                    continue;
                }
                let text = tpo::axis_label(period, self.shown_time(profile.start));
                let w = text.len() as f32 * self.char_width;
                if x < -w || x > plot_w || x < last_right + self.char_width * 2.0 {
                    continue;
                }
                if cross_label.as_ref().is_some_and(|(left, _, cw)| x < left + cw && *left < x + w) {
                    continue;
                }
                last_right = x + w.max(gap);
                f.text(x, avail + TIME_AXIS_HEIGHT / 2.0, text, t.text, Align::Left, Baseline::Middle, font, None, Some(time_axis));
            }
        }
        for &(x, ref label) in times.iter().filter(|_| labels & NO_TIMES == 0) {
            if cross_label.as_ref().is_some_and(|(left, _, w)| (left + w / 2.0 - x).abs() < w / 2.0 + self.char_width * 3.0) {
                continue;
            }
            f.text(x, avail + TIME_AXIS_HEIGHT / 2.0, label.clone(), t.text, Align::Center, Baseline::Middle, font, None, Some(time_axis));
        }
        if let Some((left, text, w)) = cross_label {
            f.crisp_rect(left, avail + 1.0, w, TIME_AXIS_HEIGHT - 2.0, t.label_background);
            f.text(left + w / 2.0, avail + TIME_AXIS_HEIGHT / 2.0, text, t.countdown_text.readable_on(t.label_background), Align::Center, Baseline::Middle, font, None, None);
        }
        // The market just left, held until the next one's candles land.
        if self.loading {
            f.clip(None);
            f.rect(0.0, 0.0, self.width, self.height, t.background.with_alpha(170));
            f.text(self.width / 2.0, self.height / 2.0, "Loading…".to_string(), t.text, Align::Center, Baseline::Middle, font, None, None);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn paint_series(&self, f: &mut Frame, scale: &PriceScale, values: &Line, pixels: &[Column], turns: &[usize], color: Color, width: f32, style: LineStyle, pattern: Pattern) {
        let Some(last) = pixels.last() else { return };
        let end = last.1.min(values.len().saturating_sub(1));
        // One for the graphics chip goes to it whole, its breaks among its points; another is drawn a piece at a time.
        let strip = !matches!(pattern, Pattern::Dashed | Pattern::Dotted) && f.strips(pixels.len(), color);
        let mut pts: Vec<(f32, f32)> = Vec::with_capacity(4096);
        let y = scale.ys();
        let size = self.per_column(1.0);
        let runs = values.runs(size);
        // Bars sharing a pixel: each column's lowest and highest, in the order they come, draw the same line.
        // Where an anchored line starts again next, which breaks it.
        let mut next = 0;
        let steps = pattern == Pattern::Step && size == 1;
        for &(from, last, middle) in pixels.iter().take_while(|c| c.0 < values.len()) {
            let (mut a, b) = (from, last.min(end));
            while a <= b {
                let here = turns.get(next) == Some(&a);
                next += usize::from(here);
                let to = turns.get(next).map_or(b, |t| b.min(t - 1)).max(a);
                let found = values.column(runs, size, a, to);
                if found.is_none() || here {
                    if strip {
                        pts.push((-9.0, GAP));
                    } else {
                        stroke(f, scale, &pts, width, color, pattern);
                        pts.clear();
                    }
                }
                if let Some([first, second]) = found {
                    let x = if a == from && to == last { middle } else { self.time.x((a + to) as f64 / 2.0) as f32 };
                    let (one, other) = (y(first) as f32, y(second) as f32);
                    if steps {
                        self.tread(f, &mut pts, a, to, one, width);
                        a = to + 1;
                        continue;
                    }
                    if let (LineStyle::Step, Some(&(_, py))) = (style, pts.last())
                        && py < GAP
                    {
                        pts.push((x, py));
                    }
                    pts.push((x, one));
                    if (other - one).abs() * f.dpr > 0.25 {
                        pts.push((x, other));
                    }
                }
                a = to + 1;
            }
        }
        if strip {
            if pattern == Pattern::Area {
                shade(f, scale, &pts, color);
            }
            f.strip(&pts, width, color);
        } else {
            stroke(f, scale, &pts, width, color, pattern);
        }
    }

    /// The indicator under the pointer, none being empty: of its lines in reach the nearest, of two as near the
    /// one on top, and where none is a bar the pointer is in. A finger's tap in among the candles is the crosshair's.
    fn study_at(&self, x: f32, y: f32) -> &str {
        let bar = |x: f32| self.time.logical(f64::from(x)).max(0.0) as usize;
        let (at, from, to) = ((x, y), bar(x - PICK_PX), bar(x + PICK_PX) + 1);
        let price = &self.panes[0];
        // Whose, where, on what scale, its values (the volume's are the bars' own), and whether they stand as bars.
        let mut all: Vec<(&str, Rect, PriceScale, Option<&Line>, bool)> = Vec::new();
        if let Some((floor, h, most, ..)) = self.kept.volume.filter(|_| !self.touch_input) {
            let mut scale = PriceScale::new(ScaleMode::Normal, f64::from(floor - h), f64::from(h), (0.0, 0.0));
            scale.fit(0.0, most);
            all.push(("volume", price.plot, scale, None, true));
        }
        if self.kept.ribbon.is_some() && !self.touch_input {
            all.extend([&self.engine.ema12, &self.engine.ema25].map(|v| ("ribbon", price.plot, price.scale, Some(v), false)));
        }
        for (_, study) in self.visible_studies() {
            let Some(pane) = self.panes.iter().find(|p| p.group == self.pane_group(study)) else { continue };
            for line in &study.lines {
                let bars = line.kind == LineType::Histogram;
                // One of candles is picked by its closes.
                if (bars || !matches!(line.style, LineStyle::Tag | LineStyle::None) || line.key == "close") && !self.styles.of(&study.id, line.key).off {
                    all.push((&study.id, pane.plot, pane.scale, Some(&line.values), bars));
                }
            }
        }
        let (mut near, mut best) = (PICK_PX, "");
        for (id, plot, scale, values, bars) in all {
            let mut last = None;
            for i in (from..=to).rev().filter(|_| plot.contains(x, y)) {
                let value = values.map_or_else(|| self.bar(i).map(|b| b.volume), |v| v.get(i).copied().flatten());
                let point = value.map(|v| (self.time.x(i as f64) as f32, scale.y(v) as f32));
                if let Some(p) = point {
                    let far = if !bars {
                        distance_to_segment(at, last.unwrap_or(p), p)
                    } else if (x - p.0).abs() * 2.0 <= self.time.bar_spacing.max(2.0) as f32 && (y - p.1) * (y - scale.y(0.0) as f32) <= 0.0 {
                        PICK_PX
                    } else {
                        f32::MAX
                    };
                    if far <= near {
                        (near, best) = (far, id);
                    }
                }
                last = point;
            }
        }
        for &(index, x0, x1, y) in &self.kept.lines {
            let far = distance_to_segment(at, (x0, y), (x1, y));
            if let Some(study) = self.studies.get(index).filter(|_| far <= near) {
                (near, best) = (far, &study.id);
            }
        }
        best
    }

    /// How much wider an indicator's lines are drawn: a pixel, of the one picked.
    fn wider(&self, id: &str) -> f32 {
        if id == self.picked { 1.0 } else { 0.0 }
    }

    /// The colour of what an indicator draws other than lines: of the one picked, half as see-through.
    fn brighter(&self, id: &str, c: Color) -> Color {
        if id == self.picked { c.with_alpha(c.a.saturating_mul(2)) } else { c }
    }

    /// Every one of bars `a..=b` an anchored line starts again at.
    fn turns(&self, style: LineStyle, a: usize, b: usize) -> Vec<usize> {
        let (mut out, mut from) = (Vec::new(), a);
        while let Some(t) = self.turn_in(style, from, b) {
            out.push(t);
            from = t + 1;
        }
        out
    }

    /// The first of bars `a..=b` an anchored line starts again at, looked for by halves: the date of every
    /// bar on a chart zoomed far out was more than a frame has.
    fn turn_in(&self, style: LineStyle, a: usize, b: usize) -> Option<usize> {
        let LineStyle::Anchored(anchor, shift) = style else { return None };
        // Where its values came from, before they were moved.
        let (from, to) = ((a as isize - shift).max(1) as usize, (b as isize - shift).min(self.candles.len() as isize - 1));
        if to < from as isize {
            return None;
        }
        let period = |i: usize| anchor_period(self.candles[i].open_time, anchor);
        let before = period(from - 1);
        let (mut from, mut past) = (from, to as usize + 1);
        let end = past;
        while from < past {
            let middle = (from + past) / 2;
            if period(middle) == before { from = middle + 1 } else { past = middle }
        }
        (from < end).then(|| from.saturating_add_signed(shift))
    }

    /// A level the line only names: a short stub and its label beside the newest
    /// bar, kept on the pane when there is no room to its right.
    /// A study's tags, right of the newest bar: a short stub at each price and the
    /// labels in a column beside them, top to bottom. A label is let down a little
    /// past one above it; where it would stand further from its own price than
    /// that, the two are named together, as `qVAL | pwVWAP`.
    fn paint_tags(&self, f: &mut Frame, pane: &PaneView, mut tags: Vec<(f32, String, Color)>, index: usize, lines: &mut Vec<(usize, f32, f32, f32)>) {
        tradoor_core::sort::insertion_sort_by(&mut tags, |a, b| a.0 < b.0);
        let font = self.theme.font_px - 1.0;
        let (stub, line) = (14.0, font + 1.0);
        let wide = |label: &str| label.len() as f32 * self.char_width * font / self.theme.font_px;
        let mut labels: Vec<(f32, String, Color, u32)> = Vec::new();
        for (y, label, color) in &tags {
            match labels.last_mut() {
                // Names on one row, as many as leave the chart in sight, and how many more there are.
                Some(above) if *y < above.0 + line / 2.0 => {
                    if wide(&above.1) + wide(label) < pane.plot.w * 0.4 {
                        above.1 += " | ";
                        above.1 += label;
                    } else {
                        above.3 += 1;
                    }
                }
                _ => labels.push((labels.last().map_or(*y, |above| y.max(above.0 + line)), label.clone(), *color, 0)),
            }
        }
        for row in labels.iter_mut().filter(|l| l.3 > 0) {
            row.1 += " +";
            row.1 += &tradoor_core::format::fixed(f64::from(row.3), 0);
        }
        let widest = labels.iter().map(|l| wide(&l.1)).fold(0.0, f32::max);
        // One column past the newest bar, drawn back over the bars where the edge is near.
        let newest = self.time.x(self.total_bars().saturating_sub(1) as f64) as f32;
        let x = (newest + 10.0).min(pane.plot.w - stub - widest - 7.0);
        for (y, _, color) in tags {
            f.dashed_line(x, y, x + stub, y, 1.0 + self.wider(&self.studies[index].id), color, 2.0, 2.0);
            lines.push((index, x, x + stub, y));
        }
        let backing = self.theme.background.with_alpha(210);
        for (y, label, color, _) in labels {
            f.rect(x + stub + 1.0, y - font / 2.0 - 1.0, wide(&label) + 4.0, font + 2.0, backing);
            f.text(x + stub + 3.0, y, label, color, Align::Left, Baseline::Middle, font, None, Some(pane.plot));
        }
    }

    /// The shade between two lines, in the first colour where `a` is the higher and in the second where `b` is, none
    /// being no shade there: cut where they cross, and broken where either has no value or starts again.
    fn paint_between(&self, f: &mut Frame, scale: &PriceScale, [a, b]: [&Line; 2], inks: [Option<Color>; 2], pixels: &[Column], turns: &[usize]) {
        let size = self.per_column(1.0);
        let runs = [a.runs(size), b.runs(size)];
        let height = scale.ys();
        // None on a forming bar alone, as on a coin listed this month: no lines yet.
        let held = a.len().min(b.len());
        let Some(last) = pixels.last() else { return };
        let (mut top, mut bottom) = (Vec::new(), Vec::new());
        let mut above = true;
        let flush = |f: &mut Frame, top: &mut Vec<(f32, f32)>, bottom: &mut Vec<(f32, f32)>, above: bool| {
            if let Some(color) = inks[usize::from(!above)] {
                f.band(top, bottom, color);
            }
            top.clear();
            bottom.clear();
        };
        let end = last.1.min(held.saturating_sub(1));
        let mut next = 0;
        for &(from, to, middle) in pixels.iter().take_while(|c| c.0 < held) {
            let last = to.min(end);
            while turns.get(next).is_some_and(|t| *t < from) {
                next += 1;
            }
            let turn = turns.get(next).copied().filter(|t| *t <= last);
            let i = turn.unwrap_or(from);
            // Of bars sharing a pixel the middle of what each line covers, the higher line's always the higher.
            let value = |line: &Line, runs| line.column(runs, size, i, last).map(|[p, q]| (p + q) / 2.0);
            let (Some(x), Some(y)) = (value(a, runs[0]), value(b, runs[1])) else {
                flush(f, &mut top, &mut bottom, above);
                continue;
            };
            let px = if i == from && last == to { middle } else { self.time.x((i + last) as f64 / 2.0) as f32 };
            let (up, down) = (height(x) as f32, height(y) as f32);
            if turn.is_some() {
                flush(f, &mut top, &mut bottom, above);
            }
            if let (true, Some(&(x0, up0)), Some(&(_, down0))) = ((x >= y) != above, top.last(), bottom.last()) {
                let (was, is) = (up0 - down0, up - down);
                let share = if was == is { 0.0 } else { was / (was - is) };
                let cut = (x0 + (px - x0) * share, up0 + (up - up0) * share);
                top.push(cut);
                bottom.push(cut);
                flush(f, &mut top, &mut bottom, above);
                top.push(cut);
                bottom.push(cut);
            }
            above = x >= y;
            top.push((px, up));
            bottom.push((px, down));
        }
        flush(f, &mut top, &mut bottom, above);
    }

    /// Levels that hold for a stretch of time, each a line with its name at the end.
    fn paint_levels(&self, f: &mut Frame, pane: &PaneView, study: &ComputedStudy, index: usize, lines: &mut Vec<(usize, f32, f32, f32)>) {
        let t = &self.theme;
        let more = self.wider(&study.id);
        let mut names = Vec::new();
        let last = self.times.len().saturating_sub(1) as f64;
        let ahead = self.styles.number(&study.id, "ahead", LEVEL_AHEAD_BARS).within(0.0, 500.0).round();
        for (k, seg) in study.segments.iter().enumerate() {
            let own = self.styles.of(&study.id, seg.key);
            if own.off {
                continue;
            }
            let (Some(l0), Some(l1)) = (time_to_logical(&self.times, seg.from as f64), time_to_logical(&self.times, seg.to as f64)) else { continue };
            let (x0, mut x1) = (self.time.x(l0) as f32, self.time.x(l1) as f32);
            let label = seg.label.len() as f32 * self.char_width * (t.font_px - 1.0) / t.font_px;
            // The last of its kind is still in force: it runs on into the space ahead, as far as its label still fits.
            let now = study.segments.get(k + 1).is_none_or(|next| next.key != seg.key);
            if now && ahead > 0.0 {
                x1 = x1.max((self.time.x(last + ahead) as f32).min(pane.plot.w - label - 9.0));
            }
            // One before it is drawn where it held for longer than a bar and has room for its name:
            // the weeks inside a year's candle are a smear, and a bar's own open is on the bar.
            if x1 < 0.0 || x0 > pane.plot.w || !now && (l1 - l0 < 1.0 || x1 - x0 < label + 8.0) {
                continue;
            }
            let y = pane.scale.y(seg.price) as f32;
            let color = own.color.or_else(|| Color::parse(seg.color)).unwrap_or(t.text);
            f.hline(x0, x1, y, own.width.unwrap_or(1.0) + more, color);
            lines.push((index, x0, x1, y));
            // The name past its end; of one in force whole, and beside those at much the same price,
            // as the month's and the year's in January.
            let mut x = if now { (x1 + 5.0).min(pane.plot.w - label - 3.0) } else { x1 + 5.0 };
            while now && !roomy(&mut names, x, label, y, t.font_px) {
                x -= self.char_width;
            }
            f.text(x, y - 3.0, seg.label, color, Align::Left, Baseline::Bottom, t.font_px - 1.0, None, Some(pane.plot));
        }
    }

    /// Marks on bars, and on prices of their own, with their words where there is room.
    fn paint_marks(&self, f: &mut Frame, pane: &PaneView, study: &ComputedStudy, i0: usize, i1: usize) {
        let t = &self.theme;
        let mut names = Vec::new();
        let past = i1 + (f64::from(NAMES_PAST) / self.time.bar_spacing) as usize;
        let at = |i: usize| self.times.get(i).copied().unwrap_or(f64::MAX);
        let (from, to) = (at(i0), at(past));
        for m in study.markers.iter().rev() {
            // By time first: most of a long history's marks are far out of sight.
            if (m.time as f64) < from || m.time as f64 > to {
                continue;
            }
            let own = self.styles.of(&study.id, m.plot);
            let Ok(i) = self.candles.binary_search_by_key(&m.time, |c| c.open_time) else { continue };
            if own.off {
                continue;
            }
            let c = &self.candles[i];
            let x = self.time.x(i as f64) as f32;
            let color = own.color.unwrap_or(match m.tone {
                Tone::Bull => t.study_up,
                Tone::Bear => t.study_down,
                Tone::Neutral => t.text,
                Tone::Ink(ink) => self.named_color(ink).unwrap_or(t.text),
                Tone::Rgba(v) => Color::rgba(v),
            });
            let size = t.font_px - 1.0;
            let s = if m.above { -1.0 } else { 1.0 };
            let mut y = pane.scale.y(m.price.unwrap_or(if m.above { c.high } else { c.low })) as f32;
            if m.arrow {
                drawings::fill_arrow(f, x, y + 4.0 * s, s, color);
                continue;
            }
            // On a price of its own: a dot there, and its text in a box of its colour beyond it.
            let boxed = m.price.is_some();
            let radius = if boxed { 3.5 } else if m.text.is_empty() { 5.0 } else { 2.5 };
            if !boxed {
                y += s * (3.0 + 2.0 * radius);
            }
            // Past the edge only the room its words take counts.
            let shown = i <= i1;
            if shown {
                if m.hollow {
                    f.ring(x, y, radius, 1.5, color);
                } else {
                    f.circle(x, y, radius, color);
                }
            }
            // Its words whole where the newer ones leave room, else the first of them, else the mark alone.
            let mut text = &m.text[..];
            while !text.is_empty() {
                let w = letters(text) as f32 * self.char_width * size / t.font_px;
                let (w, h, off) = if boxed { (w + 10.0, size + 6.0, 6.0) } else { (w, size, 5.0) };
                let middle = y + s * (off + h / 2.0);
                if roomy(&mut names, x - w / 2.0, w, middle, h) {
                    if !shown {
                        break;
                    }
                    let (at, ink, base) = if boxed {
                        f.rect(x - w / 2.0, middle - h / 2.0, w, h, color);
                        (middle, color.ink(), Baseline::Middle)
                    } else {
                        (y + off * s, color, if m.above { Baseline::Bottom } else { Baseline::Top })
                    };
                    f.text(x, at, text, ink, Align::Center, base, size, None, Some(pane.plot));
                    break;
                }
                text = text.bytes().position(|b| b == b' ').and_then(|at| text.get(..at)).unwrap_or("");
            }
        }
    }

    /// A study's stretches of time: a tinted box over the bars, with its name.
    fn paint_boxes(&self, f: &mut Frame, pane: &PaneView, study: &ComputedStudy) {
        let mut names = Vec::new();
        for b in study.boxes.iter().rev() {
            let own = self.styles.of(&study.id, b.key);
            let (Some(l0), Some(l1)) = (time_to_logical(&self.times, b.from as f64), time_to_logical(&self.times, b.to as f64)) else { continue };
            let [x0, x1] = [l0, l1 + 1.0].map(|edge| self.time.edge_x(edge) as f32);
            if own.off || x1 < 0.0 || x0 > pane.plot.w + NAMES_PAST {
                continue;
            }
            let (top, bottom) = (pane.scale.y(b.top) as f32, pane.scale.y(b.bottom) as f32);
            let color = own.color.or_else(|| Color::parse(b.color)).unwrap_or(self.theme.text);
            f.rect(x0, top, x1 - x0, bottom - top, color.faded(0x1c));
            f.stroke_rect(x0, top, x1 - x0, bottom - top, 1.0, color.faded(0x90));
            // Its name where the newer ones leave room for it.
            let size = self.theme.font_px - 1.0;
            if roomy(&mut names, x0 + 3.0, b.label.len() as f32 * self.char_width * size / self.theme.font_px, top, size) && x0 < pane.plot.w {
                f.text(x0 + 3.0, top - 2.0, b.label, color, Align::Left, Baseline::Bottom, size, None, Some(pane.plot));
            }
        }
    }

    /// Volume by price over the bars on screen, each bar's spread evenly across
    /// the rows its range covers, and split by whether it closed up or down.
    fn visible_profile(&self, study: &ComputedStudy) -> Option<VisibleProfile> {
        let rows = study.params.first().map_or(24, |r| *r as usize).max(1);
        let (from, to) = self.time.visible();
        let (i0, i1) = (from.ceil().max(0.0) as usize, (to.floor().max(0.0) as usize).min(self.total_bars().checked_sub(1)?));
        let bars = || (i0..=i1).filter_map(|i| self.bar(i));
        let (low, high) = bars().fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), b| (l.min(b.low), h.max(b.high)));
        if !(high > low) {
            return None;
        }
        let step = (high - low) / rows as f64;
        let (mut up, mut down) = (vec![0.0; rows], vec![0.0; rows]);
        let row = |price: f64| (((price - low) / step) as usize).min(rows - 1);
        for b in bars() {
            // A bar with its low over its high still lands somewhere.
            let first = row(b.low);
            let last = row(b.high).max(first);
            let share = b.volume / (last - first + 1) as f64;
            let side = if b.close >= b.open { &mut up } else { &mut down };
            for v in &mut side[first..=last] {
                *v += share;
            }
        }
        let total: Vec<f64> = up.iter().zip(&down).map(|(a, b)| a + b).collect();
        let poc = (0..rows).max_by(|a, b| total[*a].total_cmp(&total[*b]))?;
        if total[poc] <= 0.0 {
            return None;
        }
        let area = value_area(&total, poc, study.params.get(1).map_or(0.7, |p| p / 100.0));
        Some(VisibleProfile { low, step, up, down, total, poc, area })
    }

    /// The profile against an edge of the pane, its value area stronger, its
    /// point of control and value area edges across the whole of it.
    fn paint_visible_profile(&self, f: &mut Frame, pane: &PaneView, study: &ComputedStudy) {
        let Some(p) = self.visible_profile(study) else {
            self.profile_levels.set(None);
            return;
        };
        self.profile_levels.set(Some([p.level("poc"), p.level("vah"), p.level("val")]));
        let t = &self.theme;
        let id = study.id.as_str();
        let longest = p.total[p.poc];
        let room = pane.plot.w * study.params.get(2).map_or(30.0, |w| *w as f32) / 100.0;
        let left_side = study.params.get(3).is_some_and(|s| *s == 1.0);
        let (up, down) = (self.styles.of(id, "up"), self.styles.of(id, "down"));
        let (up_ink, down_ink) = (up.color.unwrap_or(t.bull), down.color.unwrap_or(t.bear));
        for r in 0..p.total.len() {
            let (top, bottom) = (pane.scale.y(p.low + p.step * (r + 1) as f64) as f32, pane.scale.y(p.low + p.step * r as f64) as f32);
            let alpha = if r >= p.area.0 && r <= p.area.1 { 0x90 } else { 0x38 };
            let (a, b) = (room * (p.up[r] / longest) as f32, room * (p.down[r] / longest) as f32);
            let height = (bottom - top - 1.0).max(1.0);
            let at = |along: f32, len: f32| if left_side { along } else { pane.plot.w - along - len };
            if !up.off {
                f.rect(at(0.0, a), top, a, height, up_ink.faded(alpha));
            }
            if !down.off {
                f.rect(at(a, b), top, b, height, down_ink.faded(alpha));
            }
        }
        let poc = self.styles.of(id, "poc");
        if !poc.off {
            let y = pane.scale.y(p.level("poc").unwrap_or(0.0)) as f32;
            f.hline(0.0, pane.plot.w, y, poc.width.unwrap_or(1.0), poc.color.unwrap_or(t.tpo_poc));
        }
        let edges = self.styles.of(id, "va");
        if !edges.off {
            for key in ["vah", "val"] {
                let y = pane.scale.y(p.level(key).unwrap_or(0.0)) as f32;
                f.dashed_line(0.0, y, pane.plot.w, y, edges.width.unwrap_or(1.0), edges.color.unwrap_or(t.text), 4.0, 4.0);
            }
        }
    }

    /// The server's liquidation ladder against an edge of the pane, folded into
    /// rows three pixels tall: longs in the bear colour, shorts in the bull, the
    /// larger clusters stronger and longer.
    fn paint_liq_levels(&self, f: &mut Frame, pane: &PaneView, study: &ComputedStudy) {
        const ROW_PX: f32 = 3.0;
        let l = &self.liq_levels;
        let n = l.long.len().min(l.short.len());
        if n == 0 || !(l.step > 0.0) || pane.plot.h < ROW_PX {
            return;
        }
        let rows = (pane.plot.h / ROW_PX) as usize + 1;
        let (mut long, mut short) = (vec![0.0; rows], vec![0.0; rows]);
        // Only the server's rows on screen: from the pane's top price down to its bottom.
        let (top, bottom) = (pane.scale.price(0.0), pane.scale.price(pane.plot.h as f64));
        let row_of = |price: f64| (price - l.low) / l.step;
        let (r0, r1) = (row_of(bottom.min(top)).floor().max(0.0) as usize, (row_of(bottom.max(top)).ceil().max(0.0) as usize).min(n));
        for r in r0..r1 {
            let y = pane.scale.y(l.low + l.step * (r as f64 + 0.5)) as f32;
            if !(0.0..pane.plot.h).contains(&y) {
                continue;
            }
            let bin = (y / ROW_PX) as usize;
            long[bin] += l.long[r];
            short[bin] += l.short[r];
        }
        let largest = long.iter().chain(&short).fold(0.0f64, |m, v| m.max(*v));
        if largest <= 0.0 {
            return;
        }
        let t = &self.theme;
        let id = study.id.as_str();
        let room = pane.plot.w * study.params.get(1).map_or(25.0, |w| *w as f32) / 100.0;
        let left_side = study.params.get(2).is_some_and(|s| *s == 1.0);
        let (lo, sh) = (self.styles.of(id, "long"), self.styles.of(id, "short"));
        // The page's up and down, not the candles': those can be white on a white chart.
        let (long_ink, short_ink) = (lo.color.unwrap_or(t.study_down), sh.color.unwrap_or(t.study_up));
        for bin in 0..rows {
            let mut along = 0.0;
            for (v, ink, off) in [(long[bin], long_ink, lo.off), (short[bin], short_ink, sh.off)] {
                if off || v <= 0.0 {
                    continue;
                }
                let share = v / largest;
                let len = (room * share as f32).max(1.0);
                let alpha = (0x30 as f64 + 0xb0 as f64 * share.sqrt()) as u8;
                let x = if left_side { along } else { pane.plot.w - along - len };
                f.rect(x, bin as f32 * ROW_PX, len, ROW_PX - 0.5, ink.faded(alpha));
                along += len;
            }
        }
    }

    /// A study's own candles — open interest, a script's — in its pane, coloured by whether
    /// they rose, or bar by bar as a script says; as bars, a tick left for the open and right for the close.
    #[allow(clippy::too_many_arguments)]
    fn paint_study_candles(&self, f: &mut Frame, scale: &PriceScale, bars: &[Option<[f64; 4]>], i0: usize, i1: usize, body: f32, owner: &str, art: Option<&tradoor_core::studies::FormulaArt>) {
        let t = &self.theme;
        let wick = (1.0 / f.dpr).max(1.0);
        // The candles' colours, but one lost on the chart (white candles on white) a soft grey instead.
        let seen = |c: Color| if c.readable_on(t.background) == c { c } else if t.background.r as u16 + t.background.g as u16 + t.background.b as u16 > 384 { Color::hex(0xb2b5be) } else { Color::hex(0x5d606b) };
        let (up, down) = (self.styles.color(owner, "up", seen(t.bull)), self.styles.color(owner, "down", seen(t.bear)));
        let given = |list: fn(&tradoor_core::studies::FormulaArt) -> &Vec<u32>, i: usize| art.map(list).filter(|l| !l.is_empty()).map(|l| l.get(i).copied().unwrap_or(0));
        let ohlc = art.is_some_and(|a| a.ohlc);
        let mut marks = self.marks(f.dpr);
        // Most studies have no candles: an empty list must not be indexed at all.
        for (i, bar) in bars.iter().enumerate().take(i1.saturating_add(1)).skip(i0) {
            let Some([o, h, l, c]) = *bar else { continue };
            // A colour of na from the script: no candle on that bar.
            let color = match given(|a| &a.candle_colors, i) {
                Some(0) => continue,
                Some(rgba) => self.ink(rgba),
                None if c >= o => up,
                None => down,
            };
            let wick_color = given(|a| &a.wick_colors, i).map_or(color, |c| self.ink(c));
            let x = f.snap(self.time.x(i as f64) as f32);
            let (yh, yl, yo, yc) = (scale.y(h) as f32, scale.y(l) as f32, scale.y(o) as f32, scale.y(c) as f32);
            if ohlc {
                let (arm, w) = ((body / 2.0).max(1.0), (body / 6.0).within(wick, 3.0).round());
                f.vline(x, yh, yl, w, color);
                f.hline(x - arm, x, f.snap(yo), w, color);
                f.hline(x, x + arm, f.snap(yc), w, color);
                continue;
            }
            let (top, bottom) = (yo.min(yc), yo.max(yc));
            if wick_color.a > 0 {
                if body < 2.0 {
                    marks.add(f, x, yh, yl, wick, wick_color);
                    continue;
                }
                f.vline(x, yh, yl, wick, wick_color);
            }
            if body >= 2.0 {
                f.crisp_rect(x - body / 2.0, top, body, (bottom - top).max(1.0 / f.dpr), color);
                if let Some(rgba) = given(|a| &a.border_colors, i).filter(|c| *c != 0) {
                    f.stroke_rect(x - body / 2.0, top, body, (bottom - top).max(1.0 / f.dpr), wick, self.ink(rgba));
                }
            }
        }
        marks.done(f);
    }

    #[allow(clippy::too_many_arguments)]
    fn paint_histogram(&self, f: &mut Frame, scale: &PriceScale, values: &Line, i0: usize, i1: usize, body: f32, owner: &str, color: Option<Color>, bars: Option<&[u32]>) {
        let w = (body * 0.7).max(1.0 / f.dpr);
        let (above, below) = match color {
            Some(c) => (c.with_alpha(0x99), c.with_alpha(0x99)),
            None => (self.styles.color(owner, "histogram", self.theme.study_up.with_alpha(0x80)), self.styles.color(owner, "histogramDown", self.theme.study_down.with_alpha(0x80))),
        };
        let mut marks = self.marks(f.dpr);
        // Bars sharing a pixel: from the lowest of a column to the highest, in the colour of the later of those past zero.
        let (y, size) = (scale.ys(), self.per_column(f.dpr));
        let runs = values.runs(size);
        for (a, b, x) in self.columns(i0, i1.min(values.len().saturating_sub(1)), f.dpr) {
            let Some([first, second]) = (if bars.is_some() { values.reach(bars, a, b) } else { values.column(runs, size, a, b).map(|c| c.map(|v| (v, a))) }) else { continue };
            let (lo, hi) = (first.0.min(second.0).min(0.0), first.0.max(second.0).max(0.0));
            let (v, i) = if second.0 == lo || second.0 == hi { second } else { first };
            let ink = match bars.and_then(|b| b.get(i).copied()) {
                Some(1) => above,
                Some(2) => below,
                Some(c) => Color::rgba(c),
                None if v >= 0.0 => above,
                None => below,
            };
            marks.add(f, f.snap(x), y(hi) as f32, y(lo) as f32, w, self.brighter(owner, ink));
        }
        marks.done(f);
    }

    /// Where a drawing's point stands on the bars. On a timeframe longer than
    /// the one it was drawn at, on the middle of the bar holding its time: an entry at 08:00 on the 4H stands on that day's
    /// bar on the 1D, not a third of a bar past it. At its own timeframe and
    /// shorter ones, where it was put; and before the first bar and past the
    /// newest, between bar positions, so a box drawn out into the future keeps
    /// its length.
    fn drawing_logical(&self, shape: &DrawingShape, time: f64) -> Option<f64> {
        let logical = time_to_logical(&self.times, time)?;
        let longer = shape.timeframe.is_some_and(|tf| bar_span(tf) < bar_span(self.timeframe));
        let newest = self.bar(self.total_bars().checked_sub(1)?)?.time;
        let held = self.times.first().is_some_and(|first| time >= *first) && time < self.timeframe.end(newest) as f64;
        Some(if longer && held { logical.floor() } else { logical })
    }

    /// The pane a drawing stands in, when it is on the chart: its study's, gone with it.
    fn pane_of(&self, shape: &DrawingShape) -> Option<usize> {
        match shape.style.pane {
            None => Some(0),
            Some(group) => self.panes.iter().position(|p| p.group == group),
        }
    }

    /// The group a drawing placed in pane `index` is kept by: none for the price pane.
    fn group_of(&self, index: usize) -> Option<Group> {
        self.panes.get(index).map(|p| p.group).filter(|_| index > 0)
    }

    fn created(&mut self, kind: DrawingKind, points: Vec<Anchor>) {
        let pane = self.group_of(self.draw_pane);
        self.events.push(Event::DrawingCreated { kind, points, pane });
    }

    /// The drawing being placed, in its pane, as the tool's style has it.
    fn draft_of(&self, kind: DrawingKind, points: Vec<Anchor>) -> DrawingShape {
        DrawingShape { style: DrawingStyle { pane: self.group_of(self.draw_pane), ..self.tool_style.clone() }, ..DrawingShape::new(None, kind, points) }
    }

    fn place<'a>(&self, shape: &'a DrawingShape, draft: bool) -> Option<Placed<'a>> {
        let index = self.pane_of(shape)?;
        let pane = self.panes.get(index)?;
        let mut points = Vec::with_capacity(shape.points.len());
        for a in &shape.points {
            let logical = self.drawing_logical(shape, a.time)?;
            // A ghost feed's turns are bars.
            let x = self.time.x(if shape.kind == DrawingKind::GhostFeed { logical.round() } else { logical }) as f32;
            let y = pane.scale.y(a.price) as f32;
            if !(x.is_finite() && y.is_finite()) {
                return None;
            }
            points.push((x, y));
        }
        if let (true, [a, b]) = (shape.style.alt, &mut points[..]) {
            b.1 = a.1 + (b.0 - a.0).abs() * if b.1 < a.1 { -1.0 } else { 1.0 };
        }
        let bars = match (shape.points.first(), shape.points.get(1)) {
            (Some(a), Some(b)) => (self.drawing_logical(shape, b.time)? - self.drawing_logical(shape, a.time)?).round() as i64,
            _ => 0,
        };
        let last = self.candles.last().map(|c| c.close);
        // A lower pane's values read to two places, as its axis has them.
        let precision = if index == 0 { self.precision() } else { 2 };
        // A fill's arrow at its bar: a little under the low, or over the high, whatever its price.
        if shape.style.at_bar && matches!(shape.kind, DrawingKind::MarkUp | DrawingKind::MarkDown) {
            let at = |d: &DrawingShape| d.points.first().and_then(|a| self.drawing_logical(d, a.time)).map(f64::round);
            let logical = at(shape);
            let bar = logical.and_then(|l| self.bar(l.max(0.0) as usize));
            if let (Some(b), Some(p)) = (bar, points.first_mut()) {
                // Several on one bar stand in a column, each a mark's height further out than those before it.
                let stack = self.drawings.iter().take_while(|d| !std::ptr::eq(*d, shape)).filter(|d| d.kind == shape.kind && d.style.at_bar && at(d) == logical).count();
                let out = 4.0 + stack as f32 * if shape.style.badge { 22.0 } else { 17.0 };
                p.1 = if shape.kind == DrawingKind::MarkUp { pane.scale.y(b.low) as f32 + out } else { pane.scale.y(b.high) as f32 - out };
            }
        }
        let (series, bands) = match shape.kind {
            DrawingKind::AnchoredVwap => self.anchored_vwap(shape, &pane.scale),
            DrawingKind::BarsPattern if shape.points.len() >= 3 => (self.bars_pattern(shape, &pane.scale), Vec::new()),
            // Its band between the upper line and the lower, then the middle one and the two (`drawings::runs`).
            DrawingKind::Regression if shape.points.len() >= 2 => {
                let fit = self.regression(shape, &pane.scale);
                let run = |f: [(f32, f32); 6]| [(3, 2), (1, 3), (1, 5), (1, 4), (2, 0), (1, 1), (0, 2), (1, 3), (0, 4), (1, 5)].iter().map(|&(what, i): &(u8, usize)| (f32::from(what), f[i].0, f[i].1)).collect();
                (fit.map_or_else(Vec::new, run), Vec::new())
            }
            _ => (Vec::new(), Vec::new()),
        };
        let profile = match shape.kind {
            DrawingKind::VolumeProfile if shape.points.len() >= 2 => self.volume_profile(shape, &pane.scale),
            DrawingKind::AnchoredProfile => self.volume_profile(shape, &pane.scale),
            _ => None,
        };
        let bar_px = self.time.bar_spacing as f32;
        let mut placed = Placed { shape, points, selected: !draft && shape.id.is_some() && shape.id == self.selected, draft, hovered: false, bars, scale: pane.scale, precision, last, plot: pane.plot, series, bar_px, bands, profile, billions: index == 0 && self.billions, tag_y: None, tag_text: None, tag_hidden: false, line_from: None, bracket: None };
        if shape.kind == DrawingKind::GhostFeed || shape.kind.is_made() && shape.kind != DrawingKind::Regression {
            placed.series = self.make(&placed);
        }
        Some(placed)
    }

    /// A bars pattern's copy: each bar between its first two times, moved on as
    /// many bars as the third point is from the first and shifted so the first
    /// bar opens at the third point's price; a ratio under a log scale.
    fn bars_pattern(&self, shape: &DrawingShape, scale: &PriceScale) -> Vec<(f32, f32, f32)> {
        const MOST: usize = 500;
        let (Some(la), Some(lb), Some(lc)) = (self.drawing_logical(shape, shape.points[0].time), self.drawing_logical(shape, shape.points[1].time), self.drawing_logical(shape, shape.points[2].time)) else { return Vec::new() };
        let last = self.total_bars().saturating_sub(1) as f64;
        let (i0, i1) = (la.min(lb).round().max(0.0) as usize, la.max(lb).round().min(last) as usize);
        let Some(first) = self.bar(i0) else { return Vec::new() };
        let shift = scale.transform(shape.points[2].price) - scale.transform(first.open);
        let at = |p: f64| scale.y(scale.untransform(scale.transform(p) + shift)) as f32;
        let mut out = Vec::new();
        for (k, i) in (i0..=i1).take(MOST).enumerate() {
            let Some(b) = self.bar(i) else { break };
            let x = self.time.x(lc.round() + k as f64) as f32;
            out.push((x, at(b.high), at(b.low)));
            out.push((x, at(b.open), at(b.close)));
        }
        out
    }

    /// What the page's file makes of a drawing. Its marks: 1 reversed, 2 its other form, 4 a draft, 8 picked, 16 under the pointer.
    fn make(&self, d: &Placed<'_>) -> Vec<(f32, f32, f32)> {
        let (style, r) = (&d.shape.style, d.plot);
        let marks = [style.fib.reverse, style.alt, d.draft, d.selected, d.hovered].iter().rev().fold(0, |n, &on| n * 2 + i32::from(on));
        let size = if d.shape.kind.is_sticker() {
            drawings::sticker(d).w
        } else if d.shape.kind != DrawingKind::GhostFeed {
            0.0
        } else {
            // How tall the fifty bars before it are: its own are as tall.
            let end = d.shape.points.first().and_then(|a| self.drawing_logical(d.shape, a.time)).map_or(0, |l| (l.max(0.0) as usize).min(self.total_bars()));
            let bars = end.saturating_sub(50)..end;
            let n = bars.len().max(1) as f32;
            bars.filter_map(|i| self.bar(i)).map(|b| (d.scale.y(b.low) - d.scale.y(b.high)) as f32).sum::<f32>().abs() / n
        };
        let mut v: Vec<f64> = Vec::with_capacity(9 + 2 * d.points.len());
        v.extend([r.x, r.y, r.w, r.h, d.bar_px, size, marks as f32].map(f64::from));
        v.extend([d.shape.id.unwrap_or(0) as f64, f64::from(self.page_x(0.0))]);
        v.extend(d.points.iter().flat_map(|p| [f64::from(p.0), f64::from(p.1)]));
        (self.made)(d.shape.kind as u32, &v).chunks_exact(3).map(|p| (p[0] as f32, p[1] as f32, p[2] as f32)).collect()
    }

    pub fn set_made(&mut self, made: Made) {
        self.made = made;
    }

    /// The VWAP from the anchor's bar to the newest, a point a bar, and its
    /// bands beside it, drawn only where the chart shows them: the sums still
    /// start at the anchor. Bands at multiples of the volume-weighted deviation
    /// of price around it, or at percents of it, as the VWAP study draws them.
    fn anchored_vwap(&self, shape: &DrawingShape, scale: &PriceScale) -> (Vec<(f32, f32, f32)>, Vec<[f32; 6]>) {
        let Some(n) = self.total_bars().checked_sub(1) else { return (Vec::new(), Vec::new()) };
        let Some(at) = self.drawing_logical(shape, shape.points[0].time) else { return (Vec::new(), Vec::new()) };
        let style = &shape.style;
        let multiples: Vec<Option<f64>> = style.vwap_bands().iter().map(|l| Some(l.value.abs()).filter(|_| l.on)).collect();
        let first = at.round().max(0.0) as usize;
        let (from, to) = (self.time.logical(0.0).floor().max(0.0) as usize, (self.time.logical(f64::from(self.width)).ceil().max(0.0) as usize).min(n));
        let (mut pv, mut squares, mut v) = (0.0, 0.0, 0.0);
        let older = self.older();
        let start = self.first_from(shape, older, shape.points[0].time, at.round());
        // Those before the screen are added up once for every few hundred bars it is scrolled.
        let edge = older + (from.saturating_sub(1) / 512 * 512).min(self.candles.len());
        if start < edge {
            let of = [self.closed(older, start).open_time as f64, edge as f64 - older as f64, self.times[0], f64::from(style.source), 1.0];
            let sums = self.sum(of, 3, older, start..edge, &|s, _, b| {
                let x = source_price(usize::from(style.source), [b.open, b.high, b.low, b.close, b.volume]);
                s[0] += x * b.volume;
                s[1] += x * x * b.volume;
                s[2] += b.volume;
            });
            (pv, squares, v) = (sums[0], sums[1], sums[2]);
        }
        let first = first.max(edge - older);
        let (mut out, mut bands) = (Vec::new(), Vec::new());
        // One or two points a pixel where bars share it: stretches far shorter draw a patchy line.
        let each = (self.per_column(1.0) / 2).max(1);
        for i in first..=to {
            let Some(b) = self.bar(i) else { break };
            let x = source_price(usize::from(style.source), [b.open, b.high, b.low, b.close, b.volume]);
            pv += x * b.volume;
            squares += x * x * b.volume;
            v += b.volume;
            if i + 1 >= from && v > 0.0 && (i % each == 0 || i == to || out.is_empty()) {
                let mid = pv / v;
                let dev = (squares / v - mid * mid).max(0.0).sqrt();
                let y = |k: f64| scale.y(if style.band_percent { mid * (1.0 + k / 100.0) } else { mid + k * dev }) as f32;
                let mut row = [f32::NAN; 6];
                for (j, k) in multiples.iter().enumerate().take(3) {
                    if let Some(k) = k {
                        (row[2 * j], row[2 * j + 1]) = (y(*k), y(-*k));
                    }
                }
                out.push((self.time.x(i as f64) as f32, scale.y(mid) as f32, 0.0));
                bands.push(row);
            }
        }
        (out, bands)
    }

    /// The volume traded between a profile's two times, or from its anchor to
    /// the newest bar, in rows of price: each bar's spread evenly over its range
    /// and split into buying and selling by its taker flow, or by where it
    /// closed in its range where the exchange gives none. With the POC and value
    /// area of the whole, and as they stood at each bar when those are drawn.
    fn volume_profile(&self, shape: &DrawingShape, scale: &PriceScale) -> Option<Profile> {
        const MOST_ROWS: usize = 1000;
        let style = &shape.style.profile;
        let last = self.total_bars().checked_sub(1)?;
        let la = self.drawing_logical(shape, shape.points[0].time)?;
        let lb = match shape.points.get(1) {
            Some(p) if shape.kind == DrawingKind::VolumeProfile => self.drawing_logical(shape, p.time)?,
            _ => last as f64,
        };
        let end = shape.points.get(1).filter(|_| shape.kind == DrawingKind::VolumeProfile).map_or(f64::MAX, |p| p.time);
        let (older, from, to, live) = self.added(shape, (shape.points[0].time, la), (end, lb))?;
        let developing = style.dev_poc.on || style.dev_va.on;
        let time = |i: usize| if i < to { self.closed(older, i).open_time as f64 } else { 0.0 };
        let tick = if style.by_ticks { 10f64.powi(-(self.precision() as i32)) } else { 0.0 };
        let of = [time(from), time(to.max(1) - 1), f64::from(style.rows), tick, if developing { style.value_area } else { -1.0 }];
        let range = |s: [f64; 2], low: f64, high: f64| [s[0].min(low), s[1].max(high)];
        let with_live = |s: [f64; 2]| live.as_ref().map_or(s, |b| range(s, b.low, b.high));
        let rows_of = |[lo, hi]: [f64; 2]| {
            let (lo, step) = if style.by_ticks {
                let step = (tick * f64::from(style.rows)).max((hi - lo) / MOST_ROWS as f64);
                ((lo / step).floor() * step, step)
            } else {
                (lo, (hi - lo) / f64::from(style.rows))
            };
            (lo, step, (((hi - lo) / step).ceil() as usize).clamp(1, MOST_ROWS))
        };
        // One bar more in the rows, and where the POC and the value area then stand when those are drawn.
        let add = |s: &mut Sums, b: &Candle| {
            let (lo, step, n) = rows_of([s.span[2], s.span[3]]);
            let row_of = |p: f64| (((p - lo) / step).floor().max(0.0) as usize).min(n - 1);
            let bought = if b.volume > 0.0 { ((b.volume + bar_delta(b.volume, b.taker_buy, b.high, b.low, b.close).0) / 2.0).within(0.0, b.volume) / b.volume } else { 0.0 };
            let span = b.high - b.low;
            for r in row_of(b.low)..=row_of(b.high) {
                let share = if span > 0.0 { ((b.high.min(lo + step * (r + 1) as f64) - b.low.max(lo + step * r as f64)).max(0.0)) / span } else { 1.0 };
                let v = b.volume * share;
                s.sums[r] += v * bought;
                s.sums[n + r] += v * (1.0 - bought);
                s.sums[2 * n + r] += v;
            }
            if developing {
                let (poc, va) = levels_of(&s.sums[2 * n..], style.value_area);
                s.path.extend([poc, va.0, va.1].map(|r| r as f64));
            }
        };
        let add: &dyn Fn(&mut Sums, &Candle) = &add;
        let mut s = match self.kept(of) {
            Some(s) if with_live([s.span[0], s.span[1]]) == [s.span[2], s.span[3]] => s,
            _ => {
                let closed = (from..to).map(|i| self.closed(older, i)).fold([f64::INFINITY, f64::NEG_INFINITY], |s, c| range(s, c.low, c.high));
                let whole = with_live(closed);
                if !(whole[1] > whole[0]) {
                    return None;
                }
                let mut s = Sums { of, span: [closed[0], closed[1], whole[0], whole[1]], sums: vec![0.0; 3 * rows_of(whole).2], path: Vec::new() };
                (from..to).for_each(|i| add(&mut s, self.closed(older, i)));
                self.keep(&s);
                s
            }
        };
        if live.is_some() {
            self.bars.last().into_iter().for_each(|b| add(&mut s, b));
        }
        let (lo, step, rows) = rows_of([s.span[2], s.span[3]]);
        let total = &s.sums[2 * rows..];
        if total.iter().all(|v| *v <= 0.0) {
            return None;
        }
        let (poc, va) = levels_of(total, style.value_area);
        let (buy, sell) = (&s.sums, &s.sums[rows..]);
        let y = |r: f64| scale.y(lo + step * r) as f32;
        let path = s.path.chunks_exact(3).enumerate().map(|(k, p)| (self.time.x((from + k) as f64 - older as f64) as f32, y(p[0] + 0.5), y(p[2] + 1.0), y(p[1]))).collect();
        let (x0, x1) = (self.time.x(la) as f32, self.time.x(lb) as f32);
        Some(Profile {
            rows: (0..rows).map(|r| (scale.y(lo + step * (r + 1) as f64) as f32, scale.y(lo + step * r as f64) as f32, buy[r], sell[r])).collect(),
            poc,
            va,
            x0: x0.min(x1),
            x1: x0.max(x1),
            developing: path,
            levels: [lo + step * (poc as f64 + 0.5), lo + step * (va.1 + 1) as f64, lo + step * va.0 as f64],
        })
    }

    /// The closes between a regression's two times fitted to a line, and the
    /// bands two standard deviations of what is left either side, on screen.
    fn regression(&self, shape: &DrawingShape, scale: &PriceScale) -> Option<[(f32, f32); 6]> {
        let la = self.drawing_logical(shape, shape.points[0].time)?;
        let lb = self.drawing_logical(shape, shape.points[1].time)?;
        let (older, from, to, live) = self.added(shape, (shape.points[0].time, la), (shape.points[1].time, lb))?;
        if to - from + usize::from(live.is_some()) < 2 {
            return None;
        }
        // Closes are counted from the chart's first, so their squares keep their last digits.
        let base = self.candles.first().map_or(0.0, |c| c.close);
        let add = |s: &mut [f64], i: usize, b: &Candle| {
            let (x, y) = (i as f64 - older as f64, b.close - base);
            for (s, more) in s.iter_mut().zip([1.0, x, y, x * x, x * y, y * y]) {
                *s += more;
            }
        };
        let mut s = self.sum([from as f64 - older as f64, to as f64 - older as f64, self.times[0], 0.0, 2.0], 6, older, from..to, &add);
        if live.is_some() {
            self.bars.last().into_iter().for_each(|b| add(&mut s, to, b));
        }
        let (n, sx, sy, sxx, sxy, syy) = (s[0], s[1], s[2], s[3], s[4], s[5]);
        let den = n * sxx - sx * sx;
        let slope = if den.abs() > f64::EPSILON { (n * sxy - sx * sy) / den } else { 0.0 };
        let level = (sy - slope * sx) / n;
        let at = |x: f64| base + level + slope * x;
        let var = ((syy - level * sy - slope * sxy) / n).max(0.0);
        let dev = 2.0 * var.sqrt();
        let (xa, xb) = (self.time.x(la) as f32, self.time.x(lb) as f32);
        let pt = |x: f32, logical: f64, off: f64| (x, scale.y(at(logical) + off) as f32);
        Some([pt(xa, la, 0.0), pt(xb, lb, 0.0), pt(xa, la, dev), pt(xb, lb, dev), pt(xa, la, -dev), pt(xb, lb, -dev)])
    }

    // ------------------------------------------------------------------ legend

    pub fn legend(&self) -> Legend {
        let n = self.total_bars();
        let Some(pane) = self.panes.first() else { return Legend::default() };
        if n == 0 {
            return Legend::default();
        }
        let hovered = self.crosshair.filter(|(x, y)| *x >= 0.0 && *x < pane.plot.w && *y >= 0.0 && *y < self.time_axis_top()).and_then(|(x, _)| self.time.nearest_bar(f64::from(x)));
        let index = hovered.unwrap_or_else(|| self.last_shown());
        let Some(b) = self.bar(index) else { return Legend::default() };
        let fp = |v: f64| self.price_text(v, 0.0);
        let diff = b.close - b.open;
        let pct = if b.open == 0.0 { 0.0 } else { diff / b.open * 100.0 };
        let sign = if diff > 0.0 { "+" } else { "" };
        // Indicators stop at the last closed bar; hovering the forming one reads that.
        let at = index.min(self.candles.len().saturating_sub(1));
        let values = self
            .visible_studies()
            .flat_map(|(_, s)| {
                let levels = if s.kind == StudyKind::VisibleProfile { self.profile_levels.get() } else { None };
                s.lines.iter().map(move |l| {
                    // A series that runs into the forming bar is read there.
                    let i = if l.values.len() > self.candles.len() { index } else { at };
                    let value = levels.map_or_else(|| l.values.get(i).copied().flatten(), |p| ["poc", "vah", "val"].iter().position(|k| *k == l.key).and_then(|at| p[at]));
                    (format!("{}:{}", s.id, l.key), value.map_or("—".to_string(), |v| self.format_value(s.group, v)))
                })
            })
            .collect();
        let free = self.crosshair.filter(|_| self.tool.is_none() && matches!(self.drag, Drag::None));
        let cursor = self.crosshair.filter(|(x, y)| matches!(self.drag, Drag::None) && *x >= 0.0 && *x < pane.plot.w && *y >= pane.plot.y && *y <= pane.plot.bottom());
        Legend {
            index: Some(index),
            time: b.time,
            ohlc: format!("O{}  H{}  L{}  C{}", fp(b.open), fp(b.high), fp(b.low), fp(b.close)),
            change: format!("{sign}{} ({sign}{}%)", fp(diff), tradoor_core::format::fixed(pct, 2)),
            up: diff >= 0.0,
            volume: format!("Vol {}", format_volume(b.volume)),
            values,
            cursor: cursor.map(|(_, y)| (y, pane.scale.price(f64::from(y)))),
            cross: cursor.map_or((0.0, 0.0), |(x, y)| self.held_at(x, y).map_or_else(|| (y, pane.scale.price(f64::from(y))), |p| (pane.scale.y(p) as f32, p))),
            axis_x: pane.plot.w,
            bar_x: hovered.map(|i| self.page_x(self.time.x(i as f64) as f32)),
            alert: free.and_then(|(x, y)| self.alert_handle_at(x, y)),
            live: free.and_then(|(x, y)| self.live_at(x, y)),
            flow: free.and_then(|(x, y)| self.flow_at(x, y)).map(|(i, x, y)| (i, self.page_x(x), y)),
            footprint: free.and_then(|(x, y)| self.footprint_at(x, y)).map(|c| FootprintCell { x: self.page_x(c.x), ..c }),
            tpo: self
                .tpo_hovered()
                .filter(|_| self.tool.is_none())
                .and_then(|(k, bar)| tpo::hover(self.tpo_profiles.as_ref()?, &self.tpo_settings, k, self.bar(bar).map(|b| (bar, b.time)))),
            mark: mark_at(pane.plot, self.table_top().unwrap_or(pane.plot.bottom())).map(|(x, y)| (self.page_x(x), y, self.theme.ribbon_fast, self.theme.bear)),
            panes: self.stacked().into_iter().map(|(g, y, over)| (g.as_str(), y, over)).collect(),
        }
    }

    /// A study's figure as its pane labels it: the instrument's decimals for
    /// price, two for the rest, and `5.327M` for open interest.
    fn format_value(&self, group: Group, v: f64) -> String {
        match group {
            Group::Price => self.price_text(v, 0.0),
            // Under one coin as figures, not 0.00: a tick bar trades a few thousandths.
            Group::Volume => format_volume(v),
            Group::Oi | Group::Delta | Group::Cvd if v.abs() < 1.0 => format_volume(v),
            Group::Oi | Group::Delta | Group::Cvd => format_compact(v),
            // A formula's own pane holds whatever it works out: decimals by its size, read with no logarithm.
            // Ten thousand and up as 85.34K, 420.8M, 1.49B: a CVD in dollars runs to ten digits.
            Group::Formula(_) if v.abs() >= 1e4 => format_compact(v),
            Group::Formula(_) => {
                let a = v.abs();
                format_price(v, Some(if a >= 100.0 { 2 } else if a >= 1.0 { 3 } else if a >= 0.01 { 4 } else { three_figures(a, 6) }))
            }
            // Two decimals, or three figures under one: a MACD on a two-cent coin is 0.0000312, not 0.00.
            _ => format_price(v, Some(three_figures(v, 2))),
        }
    }

    pub fn studies_meta(&self) -> Vec<StudyMeta> {
        let mut visible = 0usize;
        let mut metas: Vec<StudyMeta> = self
            .studies
            .iter()
            .zip(&self.study_specs)
            .map(|(s, spec)| {
                let hidden = self.hidden.contains(&s.id);
                let index = visible;
                if !hidden {
                    visible += 1;
                }
                // A hidden study holds no lines; its settings still list them, from no bars at all.
                let unread = hidden.then(|| compute_study_with(spec, &[], &StudyInputs::default()));
                let lines = unread.as_ref().map_or(&s.lines, |u| &u.lines);
                StudyMeta {
                    id: s.id.clone(),
                    label: s.label.clone(),
                    group: self.pane_group(s).as_str(),
                    hidden,
                    lines: lines
                        .iter()
                        .enumerate()
                        .map(|(li, l)| (format!("{}:{}", s.id, l.key), l.label.clone(), self.line_color(&s.id, l, index, li), if l.style == LineStyle::None { 0.0 } else { self.styles.of(&s.id, l.key).width.unwrap_or(l.width) }))
                        .collect(),
                    stats: s.stats.iter().map(|(k, v)| (k.to_string(), v.clone())).collect(),
                }
            })
            .collect();
        // The formulas after the studies, as the chart draws them.
        for s in &self.formulas {
            let hidden = self.hidden.contains(&s.id);
            let index = visible;
            if !hidden {
                visible += 1;
            }
            metas.push(StudyMeta {
                id: s.id.clone(),
                label: s.label.clone(),
                group: s.group.as_str(),
                hidden,
                lines: s.lines.iter().enumerate().map(|(li, l)| (format!("{}:{}", s.id, l.key), l.label.clone(), if l.style == LineStyle::None { self.badge_color(s, l, index, li, usize::MAX) } else { self.shown_color(&s.id, l, index, li, usize::MAX) }, self.styles.of(&s.id, l.key).width.unwrap_or(l.width))).collect(),
                stats: s.stats.iter().map(|(k, v)| (k.to_string(), v.clone())).collect(),
            });
        }
        metas
    }

    // ------------------------------------------------------------------ interaction

    fn pane_at(&self, y: f32) -> Option<usize> {
        self.panes.iter().position(|p| !p.over && y >= p.plot.y && y < p.plot.bottom())
    }

    fn zone(&self, x: f32, y: f32) -> Zone {
        if self.panes.is_empty() || x < 0.0 || y < 0.0 || x > self.width || y > self.height {
            return Zone::Outside;
        }
        if let Some(i) = (0..self.panes.len()).find(|&i| !self.panes[i].over && self.panes[i].plot.y > 0.5 && (y - self.panes[i].plot.y).abs() <= SEPARATOR_GRAB) {
            return Zone::Separator(i);
        }
        let plot_w = self.plot_width();
        if y >= self.time_axis_top() {
            return if x < plot_w { Zone::TimeAxis } else { Zone::Outside };
        }
        match self.pane_at(y) {
            Some(p) if x < plot_w => Zone::Plot(p),
            Some(p) => Zone::PriceAxis(p),
            None => Zone::Outside,
        }
    }

    fn anchor_at(&self, x: f32, y: f32) -> Option<Anchor> {
        self.anchor_in(self.draw_pane, x, y)
    }

    fn anchor_in(&self, pane: usize, x: f32, y: f32) -> Option<Anchor> {
        let pane = self.panes.get(pane)?;
        let time = logical_to_time(&self.times, self.time.logical(f64::from(x)))?;
        let price = pane.scale.price(f64::from(y));
        (time.is_finite() && price.is_finite()).then_some(Anchor { time, price })
    }

    /// An anchor where the pointer is, pulled by the magnet when it is on.
    fn point_at(&self, x: f32, y: f32) -> Option<Anchor> {
        self.point_in(self.draw_pane, x, y)
    }

    /// With the magnet on, the crosshair stands where an anchor would land:
    /// on the bar's open, high, low or close — always when
    /// strong (or Ctrl held), when near one when weak, else on a whole tick.
    pub fn held_at(&self, x: f32, y: f32) -> Option<f64> {
        if self.magnet_now() == Magnet::Off || self.pane_at(y) != Some(0) {
            return None;
        }
        self.point_in(0, x, y).map(|a| a.price)
    }

    fn point_in(&self, pane: usize, x: f32, y: f32) -> Option<Anchor> {
        let raw = self.anchor_in(pane, x, y)?;
        let magnet = self.magnet_now();
        // A lower pane has no candles to hold on to.
        if magnet == Magnet::Off || pane > 0 {
            return Some(raw);
        }
        let pane = self.panes.first()?;
        let scale = 10f64.powi(self.precision() as i32);
        let on_tick = Anchor { price: (raw.price * scale).round() / scale, ..raw };
        let n = self.total_bars();
        let slot = self.time.logical(f64::from(x)).round();
        // Past the last bar there is no candle to hold on to: a whole tick is all.
        if n == 0 || slot < 0.0 || slot > (n - 1) as f64 {
            return Some(on_tick);
        }
        let Some(bar) = self.bar(slot as usize) else { return Some(on_tick) };
        let distance = |p: f64| (pane.scale.y(p) as f32 - y).abs();
        let nearest = [bar.open, bar.high, bar.low, bar.close].into_iter().min_by(|a, b| distance(*a).total_cmp(&distance(*b))).unwrap_or(raw.price);
        let price = if magnet == Magnet::Strong || distance(nearest) <= MAGNET_PX { nearest } else { on_tick.price };
        Some(Anchor { time: bar.time as f64, price })
    }

    /// An anchor handle under the pointer: of the selected drawing, else of the reader's own under a mouse, which shows its.
    fn handle_at(&self, x: f32, y: f32) -> Option<(i64, usize)> {
        for mine in [self.selected, self.offered(x, y)] {
            if let Some(id) = mine
                && let Some(shape) = self.drawn(id).filter(|d| d.kind != DrawingKind::Brush && !d.style.locked)
                && let Some(placed) = self.place(shape, false)
                && let Some(hit) = drawings::handles(&placed).iter().position(|p| (p.0 - x).hypot(p.1 - y) <= HANDLE_HIT)
            {
                return Some((id, hit));
            }
        }
        None
    }

    /// The reader's own drawing under a mouse, which shows its dots: a finger has no hover to show them by.
    fn offered(&self, x: f32, y: f32) -> Option<i64> {
        self.drawing_at(x, y).filter(|id| *id >= 0 && !self.touch_input)
    }

    fn select(&mut self, id: Option<i64>) {
        if id.is_some() {
            self.selected_alert = None;
        }
        if self.selected != id {
            self.selected = id;
            self.events.push(Event::SelectionChanged(id));
            self.touch();
        }
    }

    fn move_anchor(&mut self, id: i64, index: usize, x: f32, y: f32) {
        self.draw_pane = self.drawn(id).and_then(|d| self.pane_of(d)).unwrap_or(0);
        let Some(mut anchor) = self.point_at(x, y) else { return };
        // A table's, an emoji's or a picture's corners make it larger or smaller round its point.
        if let Some(i) = self.index_of(id).filter(|i| self.drawings[*i].kind.is_sticker()) {
            let Some((cx, cy)) = self.place(&self.drawings[i], false).map(|p| p.points[0]) else { return };
            let style = &mut self.drawings[i].style;
            let wide = 2.0 * (x - cx).abs().max((y - cy).abs() / style.ratio.unwrap_or(1.0));
            style.size = Some(wide.within(drawings::STICKER_PX.0, drawings::STICKER_PX.1));
            self.touch();
            return;
        }
        let shift = self.shift;
        // Shift keeps a trendline level with its other end, or upright over it.
        let line = self.drawn(id).filter(|d| d.kind == DrawingKind::Trendline && d.points.len() == 2 && index < 2);
        if let Some(other) = line.map(|d| d.points[1 - index]) {
            anchor = self.constrain(DrawingKind::Trendline, &[other], anchor, (x, y));
        }
        // A channel's handles past its first line's ends work on screen, where its lines are parallel.
        let channel = self.drawn(id).filter(|d| d.kind == DrawingKind::Channel && d.points.len() == 3 && (2..=4).contains(&index));
        if let Some(placed) = channel.and_then(|d| self.place(d, false)) {
            let (a, b) = (placed.points[0], placed.points[1]);
            if index == 4 {
                // The first line's middle: that line moves, parallel; the second stays.
                self.move_points(id, &[0, 1], mid_point(a, b), (x, y));
                return;
            }
            // An end of the second line: the channel's end moves along the first line to it, and the second line to its height.
            let end = if index == 2 { a } else { b };
            let along = if (b.0 - a.0).abs() > f32::EPSILON { a.1 + (b.1 - a.1) * (x - a.0) / (b.0 - a.0) } else { end.1 };
            let Some(on_line) = self.anchor_in(self.draw_pane, x, along) else { return };
            if let Some(shape) = self.drawings.iter_mut().find(|d| d.id == Some(id)) {
                shape.points[index - 2] = on_line;
                shape.points[2] = anchor;
            }
            self.touch();
            return;
        }
        if let Some(shape) = self.drawings.iter_mut().find(|d| d.id == Some(id)) {
            if shape.kind == DrawingKind::Rect && shape.points.len() >= 2 {
                // Corners take both a time and a price; the sides' middles one of them.
                let p = &mut shape.points;
                match index {
                    0 => p[0] = anchor,
                    1 => p[1] = anchor,
                    2 => (p[0].time, p[1].price) = (anchor.time, anchor.price),
                    3 => (p[1].time, p[0].price) = (anchor.time, anchor.price),
                    4 => p[0].time = anchor.time,
                    5 => p[1].time = anchor.time,
                    6 => p[0].price = anchor.price,
                    _ => p[1].price = anchor.price,
                }
            } else if shape.kind == DrawingKind::Channel && index == 5 && shape.points.len() == 3 {
                // The second line's middle sets how far it runs from the first.
                shape.points[2] = anchor;
            } else if shape.kind.is_position() && shape.points.len() == 3 {
                // Left-edge handles set the three prices, the right one the width.
                let p = &mut shape.points;
                let mut left = p.iter().map(|a| a.time).fold(f64::INFINITY, f64::min);
                let mut right = p.iter().map(|a| a.time).fold(f64::NEG_INFINITY, f64::max);
                match index {
                    0 => {
                        p[0].price = anchor.price;
                        if anchor.time < right {
                            left = anchor.time;
                        }
                    }
                    1 => p[1].price = anchor.price,
                    2 => p[2].price = anchor.price,
                    _ if anchor.time > left => right = anchor.time,
                    _ => {}
                }
                p[0].time = left;
                p[1].time = right;
                p[2].time = right;
            } else {
                // Shift keeps a line level with its other end.
                if shift && index < 2 && matches!(shape.kind, DrawingKind::Channel | DrawingKind::Measure | DrawingKind::Fib) {
                    if let Some(other) = shape.points.get(1 - index) {
                        anchor.price = other.price;
                    }
                }
                if let Some(point) = shape.points.get_mut(index) {
                    *point = anchor;
                }
            }
        }
        self.touch();
    }

    /// With Shift held, the next anchor of a line sits level with the one before. A trendline's goes the way the
    /// pointer, `at`, is from it: level, or upright.
    fn constrain(&self, kind: DrawingKind, before: &[Anchor], mut a: Anchor, at: (f32, f32)) -> Anchor {
        let lines = matches!(kind, DrawingKind::Trendline | DrawingKind::Path | DrawingKind::Fib | DrawingKind::Measure) || (kind == DrawingKind::Channel && before.len() == 1);
        if self.shift && lines {
            if let Some(prev) = before.last() {
                if let Some(x) = self.upright_over(prev, at, a.price).filter(|_| kind == DrawingKind::Trendline) {
                    // The magnet's pull is from the bar the line stands on, not the one the pointer is over.
                    return Anchor { time: prev.time, price: self.point_at(x, at.1).map_or(a.price, |p| p.price) };
                }
                a.price = prev.price;
            }
        }
        a
    }

    /// Where a line held straight from `prev` stands, when the pointer, `at`, is more above or below it than beside it,
    /// and so is the `price` the magnet took from there: a steep market beside it does not stand the line up.
    /// Near the diagonal it stays the way it was, so a hand's shake does not flip it.
    fn upright_over(&self, prev: &Anchor, at: (f32, f32), price: f64) -> Option<f32> {
        let from = self.time.x(time_to_logical(&self.times, prev.time)?) as f32;
        let scale = self.panes.get(self.draw_pane)?.scale;
        let y = scale.y(prev.price) as f32;
        let (across, up) = ((at.0 - from).abs(), (at.1 - y).abs().min((scale.y(price) as f32 - y).abs()));
        self.upright.set(up > 2.0 && if self.upright.get() { up * 1.25 >= across } else { up > across * 1.25 });
        self.upright.get().then_some(from)
    }

    /// Shift a whole drawing by a pointer move: along the bars, and by the same
    /// distance on the price axis — a ratio under a log scale.
    fn move_shape(&mut self, id: i64, from: (f32, f32), to: (f32, f32)) {
        self.move_points(id, &[], from, to);
    }

    /// `move_shape` for some of a drawing's anchors only; none named moves them all.
    fn move_points(&mut self, id: i64, only: &[usize], from: (f32, f32), to: (f32, f32)) {
        let Some(index) = self.index_of(id) else { return };
        let Some(pane) = self.pane_of(&self.drawings[index]).and_then(|p| self.panes.get(p)).copied() else { return };
        let bars = self.time.logical(f64::from(to.0)) - self.time.logical(f64::from(from.0));
        let scale = pane.scale;
        let rise = scale.transform(scale.price(f64::from(to.1))) - scale.transform(scale.price(f64::from(from.1)));
        let moved: Vec<Anchor> = self.drawings[index]
            .points
            .iter()
            .enumerate()
            .map(|(i, p)| {
                if !only.is_empty() && !only.contains(&i) {
                    return *p;
                }
                Anchor {
                    time: time_to_logical(&self.times, p.time).and_then(|l| logical_to_time(&self.times, l + bars)).unwrap_or(p.time),
                    price: scale.untransform(scale.transform(p.price) + rise),
                }
            })
            .collect();
        self.drawings[index].points = moved;
        self.touch();
    }

    /// Where one is among the drawings: one copy of the search for all who ask.
    #[inline(never)]
    fn index_of(&self, id: i64) -> Option<usize> {
        self.drawings.iter().position(|d| d.id == Some(id))
    }

    fn drawn(&self, id: i64) -> Option<&DrawingShape> {
        self.index_of(id).map(|i| &self.drawings[i])
    }

    /// The drawing under the pointer. An indicator's line seen through a filled shape is the indicator's.
    fn drawing_at(&self, x: f32, y: f32) -> Option<i64> {
        if let Some((_, _, id)) = self.under.get().filter(|at| !self.dirty && (at.0, at.1) == (x, y)) {
            return id;
        }
        let id = self.drawing_near(x, y, false).filter(|(id, off)| *off < drawings::INSIDE || self.selected == Some(*id) || self.study_at(x, y).is_empty()).map(|(id, _)| id);
        self.under.set((!self.dirty).then_some((x, y, id)));
        id
    }

    /// The reader's own drawing under a right-click, a locked one too: its menu unlocks it. Inside a shape that is not
    /// picked the chart's own menu opens.
    pub fn drawing_menu_at(&self, x: f32, y: f32) -> Option<i64> {
        if self.tool.is_some() || !matches!(self.zone(x, y), Zone::Plot(_)) {
            return None;
        }
        self.drawing_near(x, y, true).filter(|(id, off)| *id >= 0 && (*off < drawings::INSIDE || self.selected == Some(*id))).map(|(id, _)| id)
    }

    /// The nearest drawing in reach, and how far off it is: `INSIDE` within a filled one.
    fn drawing_near(&self, x: f32, y: f32, locked: bool) -> Option<(i64, f32)> {
        let (mut best, mut best_distance) = (None, f32::INFINITY);
        for d in &self.drawings {
            let Some(placed) = self.place(d, false) else { continue };
            // Only where it is drawn: a line in a lower pane is not caught over the candles.
            if (placed.shape.style.locked && !(locked && d.id.is_some_and(|id| id >= 0))) || !placed.plot.contains(x, y) {
                continue;
            }
            let mut distance = drawings::distance(&placed, (x, y), placed.plot);
            // The reader's own by its points too, which some kinds have off their lines: an ellipse's corners, what a curve leans to.
            if d.id >= Some(0) && d.kind != DrawingKind::Brush {
                distance = distance.min(drawings::nearest(&placed.points, (x, y)));
            }
            // A finger's tap within a zone is the crosshair's, and its drag the chart's.
            if self.touch_input && distance >= drawings::INSIDE && matches!(d.kind, DrawingKind::Rect | DrawingKind::Measure) {
                continue;
            }
            // Within reach, then nearest; one that gives way (`under`) ranks behind any other in reach.
            let rank = distance + if placed.shape.style.under { HIT_TOLERANCE } else { 0.0 };
            // `<=`: later drawings are painted on top, so the visible one wins a tie.
            if distance <= HIT_TOLERANCE && rank <= best_distance {
                best_distance = rank;
                best = d.id.map(|id| (id, distance));
            }
        }
        best
    }

    fn cursor_for(&self, x: f32, y: f32) -> Cursor {
        if self.tool.is_some() {
            return Cursor::Crosshair;
        }
        match self.drag {
            Drag::Press { panning: true, .. } => Cursor::Grabbing,
            Drag::Shape { .. } | Drag::Anchor { .. } => Cursor::Move,
            Drag::Alert { .. } => Cursor::NsResize,
            Drag::Held => Cursor::Crosshair,
            Drag::PriceAxis { .. } => Cursor::NsResize,
            Drag::TimeAxis { .. } => Cursor::ColResize,
            Drag::Separator { .. } | Drag::Table { .. } => Cursor::RowResize,
            _ => match self.zone(x, y) {
                Zone::Separator(_) => Cursor::RowResize,
                Zone::Plot(0) if self.on_table_edge(y) => Cursor::RowResize,
                Zone::PriceAxis(0) if self.alert_badge_at(x, y).is_some_and(|id| self.selected_alert != Some(id)) && !self.touch_input => Cursor::Pointer,
                Zone::PriceAxis(_) => Cursor::NsResize,
                Zone::TimeAxis => Cursor::ColResize,
                Zone::Plot(_) if self.handle_at(x, y).is_some() => Cursor::Pointer,
                Zone::Plot(0) if let Some((id, _)) = self.alert_at(x, y) => {
                    if self.selected_alert == Some(id) {
                        Cursor::NsResize
                    } else {
                        Cursor::Pointer
                    }
                }
                Zone::Plot(_) => match self.drawing_at(x, y) {
                    Some(id) if self.selected == Some(id) => Cursor::Move,
                    None if self.study_at(x, y).is_empty() => Cursor::Crosshair,
                    _ => Cursor::Pointer,
                },
                Zone::Outside => Cursor::Default,
            },
        }
    }

    fn draft_with(&mut self, kind: DrawingKind, extra: Option<(Anchor, (f32, f32))>) {
        let mut points = self.placed.clone();
        points.extend(extra.map(|(a, at)| self.constrain(kind, &self.placed, a, at)));
        self.draft = Some(self.draft_of(kind, points));
    }

    /// How far a press may move and still be a tap: further for a finger.
    fn slop(&self) -> f32 {
        if self.touch_input { TAP_SLOP } else { CLICK_SLOP }
    }

    pub fn pointer_move(&mut self, x: f32, y: f32) {
        // With nothing in hand, it moves the crosshair alone.
        let alone = self.tool.is_none() && matches!(self.drag, Drag::None | Drag::Held);
        // A pinned crosshair goes by the finger's motion, once it is more than a tap's.
        if let Drag::Nudge { start, last, moved } = self.drag {
            if !moved && (x - start.0).hypot(y - start.1) <= self.slop() {
                return;
            }
            let (cx, cy) = self.crosshair.unwrap_or(start);
            let to = ((cx + x - last.0).max(0.0).min(self.plot_width() - 1.0), (cy + y - last.1).max(0.0).min(self.time_axis_top() - 1.0));
            self.drag = Drag::None;
            self.pointer_move(to.0, to.1);
            self.drag = Drag::Nudge { start, last: (x, y), moved: true };
            return;
        }
        // A finger sliding the chart moves the chart: its crosshair comes with a tap, or under a finger held still.
        if !(self.touch_input && !self.pinned && matches!(self.drag, Drag::Press { .. })) {
            self.crosshair = Some((x, y));
        }
        match self.drag {
            Drag::Press { start, last_x, last_y, pane, panning } => {
                if self.tool.is_none() && (panning || (x - start.0).hypot(y - start.1) > self.slop()) {
                    self.pan(f64::from(x - last_x));
                    // Price follows on a pane scaled by hand. An autoscaled one keeps
                    // fitting the bars: only its axis and the Auto button end that.
                    if !self.pane_auto(pane) {
                        self.pan_price(pane, y - last_y);
                    }
                    self.drag = Drag::Press { start, last_x: x, last_y: y, pane, panning: true };
                }
            }
            Drag::PriceAxis { pane, last_y } => {
                self.zoom_axis(pane, (f64::from(y - last_y) * 0.004).exp());
                self.drag = Drag::PriceAxis { pane, last_y: y };
            }
            Drag::TimeAxis { last_x } => {
                // Pulling the dates left stretches the bars, pushing them right
                // squeezes them.
                let at = self.zoom_anchor(self.plot_width(), false);
                self.time.zoom_at(at, (f64::from(last_x - x) * 0.01).exp());
                self.drag = Drag::TimeAxis { last_x: x };
            }
            Drag::Separator { lower, last_y } => {
                self.resize_panes(lower, y - last_y);
                self.drag = Drag::Separator { lower, last_y: y };
            }
            // The crosshair, set above, is all a held finger moves.
            Drag::Table { grab } => {
                if let Some(pane) = self.panes.first() {
                    self.footprint_table_row = footprint::table_row_for(pane.plot.bottom() - (y - grab), pane.plot.h, self.footprint_options.stats);
                    self.touch();
                }
            }
            Drag::Held | Drag::Nudge { .. } => {}
            Drag::Alert { id, .. } => {
                if let Some(pane) = self.panes.first() {
                    let step = 10f64.powi(-(self.precision() as i32));
                    let price = (pane.scale.price(f64::from(y)) / step).round() * step;
                    if let Some(a) = self.alerts.iter_mut().find(|a| a.id == id) {
                        a.price = price;
                    }
                }
                self.drag = Drag::Alert { id, moved: true };
            }
            Drag::Anchor { id, index, .. } => {
                self.move_anchor(id, index, x, y);
                self.drag = Drag::Anchor { id, index, moved: true };
            }
            // A click's tremble is not a move of the reader's own drawing; an order's line goes with the first pixel.
            Drag::Shape { id, last, moved } => {
                if moved || id < 0 || (x - last.0).hypot(y - last.1) > SHAPE_SLOP {
                    self.move_shape(id, last, (x, y));
                    self.drag = Drag::Shape { id, last: (x, y), moved: true };
                }
            }
            Drag::Draw { kind, start, start_px, moved } => {
                let moved = moved || (x - start_px.0).hypot(y - start_px.1) > self.slop();
                if moved {
                    if let Some(end) = self.point_at(x, y) {
                        let mut points = self.placed.clone();
                        points.push(start);
                        let end = self.constrain(kind, &points, end, (x, y));
                        points.push(end);
                        self.draft = Some(self.draft_of(kind, points));
                    }
                }
                self.drag = Drag::Draw { kind, start, start_px, moved };
            }
            Drag::Brush { last } => {
                if (x - last.0).hypot(y - last.1) >= BRUSH_SAMPLE && self.placed.len() < MAX_POINTS {
                    if let Some(a) = self.anchor_at(x, y) {
                        self.placed.push(a);
                        self.draft_with(DrawingKind::Brush, None);
                        self.drag = Drag::Brush { last: (x, y) };
                    }
                }
            }
            Drag::None => {}
        }
        if let Some(tool) = self.tool.filter(|t| *t != DrawingKind::Brush && !self.placed.is_empty() && !matches!(self.drag, Drag::Draw { .. })) {
            if let Some(a) = self.point_at(x, y) {
                self.draft_with(tool, Some((a, (x, y))));
            }
        }
        self.cursor = self.cursor_for(x, y);
        self.moved = true;
        self.dirty |= !alone;
    }

    pub fn pointer_down(&mut self, x: f32, y: f32, button: u16) {
        if button != 0 {
            return;
        }
        self.span = None;
        if self.pinned && self.tool != Some(DrawingKind::Brush) && matches!(self.zone(x, y), Zone::Plot(_)) {
            self.drag = Drag::Nudge { start: (x, y), last: (x, y), moved: false };
            self.moved = true;
            return;
        }
        let free = self.tool.is_none();
        // A finger passing over an alert on its way to scale or pan is not
        // taking hold of it: on a touch screen the alert waits for a hold.
        let grab_alerts = !self.touch_input;
        self.drag = match self.zone(x, y) {
            Zone::Separator(i) if free => Drag::Separator { lower: i, last_y: y },
            Zone::Plot(0) if free && self.on_table_edge(y) => Drag::Table { grab: y - self.table_top().unwrap_or(y) },
            // An alert's badge on the axis picks the alert, and moves it once
            // picked; the bare axis scales.
            Zone::PriceAxis(0) if free => match self.alert_badge_at(x, y).filter(|_| grab_alerts) {
                Some(id) if self.selected_alert == Some(id) => Drag::Alert { id, moved: false },
                Some(id) => {
                    self.pick_alert(Some(id));
                    Drag::None
                }
                None => Drag::PriceAxis { pane: 0, last_y: y },
            },
            Zone::PriceAxis(p) if free => Drag::PriceAxis { pane: p, last_y: y },
            Zone::TimeAxis if free => Drag::TimeAxis { last_x: x },
            // Drawn in whichever pane it starts in: the candles', or a study's on its values.
            Zone::Plot(p) if self.tool == Some(DrawingKind::Brush) => {
                self.draw_pane = p;
                match self.anchor_at(x, y) {
                    Some(a) => {
                        self.placed = vec![a];
                        self.draft_with(DrawingKind::Brush, None);
                        Drag::Brush { last: (x, y) }
                    }
                    None => Drag::None,
                }
            }
            // A handle of the selected drawing reshapes it and anywhere else on
            // it moves it. Any other drawing is only picked by a click: a drag
            // that starts on it pans, as on bare chart, since a position's box
            // or a fib's levels cover so much of the screen that the chart
            // could hardly be moved past them without moving them. An alert's
            // line likewise: picked by a click, and only then dragged — a line
            // across the chart is easily caught by a press meant for the chart.
            Zone::Plot(p) if free => {
                if let Some((id, index)) = self.handle_at(x, y) {
                    self.select(Some(id));
                    Drag::Anchor { id, index, moved: false }
                } else if let Some((id, _)) = self.alert_at(x, y).filter(|(id, _)| p == 0 && grab_alerts && self.selected_alert == Some(*id)) {
                    Drag::Alert { id, moved: false }
                } else if let Some(id) = self.drawing_at(x, y).filter(|id| self.selected == Some(*id)) {
                    Drag::Shape { id, last: (x, y), moved: false }
                } else {
                    Drag::Press { start: (x, y), last_x: x, last_y: y, pane: p, panning: false }
                }
            }
            // With a tool armed, a drag places its anchors in one gesture, in the pane it starts in.
            Zone::Plot(p) if !matches!(self.tool, Some(DrawingKind::Text | DrawingKind::Path | DrawingKind::GhostFeed | DrawingKind::Polyline | DrawingKind::Long | DrawingKind::Short)) => {
                if self.placed.is_empty() {
                    self.draw_pane = p;
                }
                match (self.tool, self.point_at(x, y)) {
                    (Some(kind), Some(start)) => Drag::Draw { kind, start, start_px: (x, y), moved: false },
                    _ => Drag::None,
                }
            }
            Zone::Plot(p) => Drag::Press { start: (x, y), last_x: x, last_y: y, pane: p, panning: false },
            _ => Drag::None,
        };
        self.cursor = self.cursor_for(x, y);
        self.touch();
    }

    /// A finger held still where it went down — the page times it, as only the
    /// page knows how long a press has lasted. On a phone a press is how the
    /// chart is panned, so the crosshair waits for a hold; held on an alert's line or badge, the finger takes
    /// the alert instead, which a passing one no longer does. With a tool
    /// armed, the finger then aims and lifting it places the anchor.
    pub fn pointer_hold(&mut self, x: f32, y: f32) {
        match self.drag {
            Drag::Press { panning: false, pane, .. } if self.tool.is_none() => {
                self.drag = match self.alert_within(x, y, ALERT_HOLD_PX).filter(|_| pane == 0) {
                    Some((id, _)) => Drag::Alert { id, moved: false },
                    None => Drag::Held,
                };
            }
            Drag::PriceAxis { pane: 0, .. } if self.tool.is_none() => match self.alert_badge_at(x, y) {
                Some(id) => self.drag = Drag::Alert { id, moved: false },
                None => return,
            },
            Drag::Draw { moved: false, .. } => self.drag = Drag::Held,
            _ => return,
        }
        self.crosshair = Some((x, y));
        self.cursor = self.cursor_for(x, y);
        self.touch();
    }

    pub fn pointer_up(&mut self, x: f32, y: f32) {
        let resized = matches!(self.drag, Drag::Anchor { .. });
        match std::mem::replace(&mut self.drag, Drag::None) {
            Drag::Press { start, panning: false, .. } if (x - start.0).hypot(y - start.1) <= self.slop() => {
                if !self.pin(x, y) {
                    self.click(x, y);
                }
            }
            Drag::Held if self.tool.is_some() => self.click(x, y),
            // A tap with the crosshair up: a tool's next anchor where it stands, or the crosshair put away.
            Drag::Nudge { moved: false, .. } => match (self.tool, self.crosshair) {
                (Some(_), Some((cx, cy))) => self.click(cx, cy),
                _ => {
                    self.pinned = false;
                    self.crosshair = None;
                }
            },
            Drag::Brush { .. } => {
                let points = std::mem::take(&mut self.placed);
                self.draft = None;
                // A press with no movement is a dot, not a stroke.
                if points.len() >= DrawingKind::Brush.arity() {
                    self.created(DrawingKind::Brush, points);
                    self.finish_tool();
                }
            }
            Drag::Alert { id, moved: true } => {
                if let Some(a) = self.alerts.iter().find(|a| a.id == id) {
                    self.events.push(Event::AlertMoved { id, price: a.price });
                }
            }
            Drag::Anchor { id, moved: true, .. } | Drag::Shape { id, moved: true, .. } => {
                if let Some(shape) = self.drawn(id) {
                    self.events.push(match shape.style.size.filter(|_| resized && shape.kind.is_sticker()) {
                        Some(size) => Event::DrawingSized { id, size },
                        None => Event::DrawingChanged { id, points: shape.points.clone() },
                    });
                }
            }
            Drag::Shape { id, .. } if !self.touch_input && self.drawing_near(x, y, false).is_some_and(|(at, off)| at == id && off >= drawings::INSIDE) => self.events.push(Event::Inside(id)),
            Drag::Draw { kind, start, start_px, moved } => {
                if !moved || (x - start_px.0).hypot(y - start_px.1) <= self.slop() {
                    if !self.pin(x, y) {
                        self.click(x, y);
                    }
                } else if let Some(end) = self.point_at(x, y) {
                    let mut points = std::mem::take(&mut self.placed);
                    if kind.arity() == 1 {
                        points.push(end);
                    } else {
                        points.push(start);
                        let end = self.constrain(kind, &points, end, (x, y));
                        points.push(end);
                    }
                    if points.len() >= kind.arity() {
                        self.created(kind, points);
                        self.finish_tool();
                    } else {
                        self.placed = points;
                        self.draft_with(kind, Some((end, (x, y))));
                    }
                }
            }
            Drag::Separator { .. } => self.events.push(Event::PaneWeightsChanged(self.pane_weights())),
            Drag::Table { .. } => self.events.push(Event::FootprintTableChanged(self.footprint_table_row)),
            _ => {}
        }
        self.cursor = self.cursor_for(x, y);
        self.touch();
    }

    pub fn pointer_leave(&mut self) {
        // A finger lifting leaves too: a pinned crosshair stays for it.
        if !self.pinned {
            self.crosshair = None;
        }
        self.moved = true;
        self.dirty |= !matches!(self.drag, Drag::None) || self.tool.is_some();
        if !matches!(self.drag, Drag::Brush { .. }) {
            self.drag = Drag::None;
        }
    }

    // ------------------------------------------------------------ in step with others

    /// The open time of the slot under this chart's own crosshair, for the
    /// other charts of a layout that keeps crosshairs in step.
    pub fn crosshair_time(&self) -> Option<i64> {
        let (x, _) = self.crosshair?;
        self.slot_time(self.slot_at(x)?)
    }

    /// Another chart's crosshair time, or none once it has left that chart.
    pub fn set_linked_crosshair(&mut self, time: Option<i64>) {
        if self.linked_cross != time {
            self.linked_cross = time;
            self.moved = true;
        }
    }

    /// The slot holding the linked crosshair's time — the bar it falls in at
    /// this chart's timeframe — when it is on screen.
    fn linked_slot(&self) -> Option<i64> {
        let slot = time_to_logical(&self.times, self.linked_cross? as f64)?.floor() as i64;
        let x = self.time.x(slot as f64);
        (x >= 0.0 && x < f64::from(self.plot_width())).then_some(slot)
    }

    /// The time at the plot's right edge, for a layout that keeps the charts'
    /// time in step.
    pub fn edge_time(&self) -> Option<i64> {
        Some(logical_to_time(&self.times, self.time.visible().1)?.round() as i64)
    }

    /// Scrolls so the plot's right edge is at `time`, as another chart of the
    /// layout is, each chart keeping its own zoom.
    pub fn set_edge_time(&mut self, time: i64) {
        let Some(right) = time_to_logical(&self.times, time as f64) else { return };
        // Asked for as the bars arrive, before a frame has counted them.
        self.time.bars = self.total_bars();
        self.time.right_offset = self.time.offset_at(right);
        self.time.clamp();
        self.view_ready = true;
        self.touch();
    }

    /// A finger's tap where nothing takes it: the crosshair shown there and kept.
    /// A finger then moves it by its motion, so it never
    /// covers the point, a tap with a tool places the next anchor where the
    /// crosshair stands, and a tap without one puts it away. A tap on a drawing
    /// or an alert picks it instead, and one with either picked puts it down —
    /// pinning the crosshair then, a picked position could never be let go of
    /// on a phone. The brush draws under the finger.
    fn pin(&mut self, x: f32, y: f32) -> bool {
        let takes = match self.tool {
            Some(tool) => tool != DrawingKind::Brush,
            None => self.selected.is_none() && self.selected_alert.is_none() && self.picked.is_empty() && self.drawing_at(x, y).is_none() && self.alert_at(x, y).is_none() && self.study_at(x, y).is_empty(),
        };
        if !self.touch_input || self.pinned || !takes || !matches!(self.zone(x, y), Zone::Plot(_)) {
            return false;
        }
        self.pinned = true;
        self.crosshair = Some((x, y));
        true
    }

    fn finish_tool(&mut self) {
        self.tool = None;
        self.placed.clear();
        self.draft = None;
        self.events.push(Event::ToolFinished);
    }

    fn click(&mut self, x: f32, y: f32) {
        let zone = self.zone(x, y);
        let on_price = zone == Zone::Plot(0);
        match self.tool {
            None => match self.alert_at(x, y).filter(|_| on_price) {
                Some((id, _)) => self.pick_alert(Some(id)),
                None => {
                    self.pick_alert(None);
                    self.select(if matches!(zone, Zone::Plot(_)) { self.drawing_at(x, y) } else { None });
                }
            },
            Some(DrawingKind::Brush) => {}
            Some(tool) => {
                let Zone::Plot(p) = zone else { return };
                // A position is priced: on the candles only.
                if tool.is_position() && p > 0 {
                    return;
                }
                if self.placed.is_empty() {
                    self.draw_pane = p;
                }
                let Some(anchor) = self.point_at(x, y) else { return };
                if tool.is_position() {
                    self.place_position(tool, x, y);
                    return;
                }
                // A click on a polyline's first point closes it there: it comes twice, first and last.
                let first = self.draft.as_ref().filter(|d| d.kind == DrawingKind::Polyline && self.placed.len() > 2).and_then(|d| self.place(d, true)).map(|p| p.points[0]);
                if first.is_some_and(|p| (p.0 - x).hypot(p.1 - y) <= HANDLE_HIT) {
                    self.placed.push(self.placed[0]);
                    self.finish_path();
                    return;
                }
                let anchor = self.constrain(tool, &self.placed, anchor, (x, y));
                self.placed.push(anchor);
                if tool.open_ended() || self.placed.len() < tool.arity() {
                    // The draft repeats the newest anchor so it has something to
                    // rubber-band from before the pointer moves.
                    self.draft_with(tool, Some((anchor, (x, y))));
                    return;
                }
                let points = std::mem::take(&mut self.placed);
                self.created(tool, points);
                self.finish_tool();
            }
        }
    }

    /// A position lands whole on one click: the entry where
    /// clicked, stop and target an equal distance either side, some bars wide.
    fn place_position(&mut self, tool: DrawingKind, x: f32, y: f32) {
        let reach = 60.0;
        let (up, down) = (y - reach, y + reach);
        let (stop_y, target_y) = if tool == DrawingKind::Long { (down, up) } else { (up, down) };
        let right = x + ((self.time.bar_spacing * 20.0) as f32).max(120.0);
        let (Some(entry), Some(stop), Some(target), Some(edge)) = (self.point_at(x, y), self.anchor_at(x, stop_y), self.anchor_at(x, target_y), self.anchor_at(right, y)) else { return };
        // On the instrument's ticks, as a trader would type them.
        let scale = 10f64.powi(self.precision() as i32);
        let tick = |p: f64| (p * scale).round() / scale;
        let points = vec![Anchor { price: tick(entry.price), ..entry }, Anchor { time: edge.time, price: tick(stop.price) }, Anchor { time: edge.time, price: tick(target.price) }];
        self.placed.clear();
        self.created(tool, points);
        self.finish_tool();
    }

    fn finish_path(&mut self) -> bool {
        // A double-click reports both clicks first, so the last anchor arrives twice.
        let Some(kind) = self.tool.filter(|t| t.clicked_on()) else { return false };
        let mut points = std::mem::take(&mut self.placed);
        points.dedup_by(|a, b| a.time == b.time && a.price == b.price);
        if points.len() < kind.arity() {
            self.placed = points;
            return false;
        }
        self.created(kind, points);
        self.finish_tool();
        true
    }

    pub fn double_click(&mut self, x: f32, y: f32) {
        if self.tool.is_some_and(DrawingKind::clicked_on) {
            self.finish_path();
        } else {
            match self.zone(x, y) {
                Zone::PriceAxis(p) => {
                    if let Some(pane) = self.panes.get(p) {
                        let group = pane.group;
                        let was = self.auto_scale();
                        self.pane_state.insert(group, PaneState { weight: self.weight(group), ..PaneState::default_for(group) });
                        self.note_auto(was);
                    }
                }
                Zone::TimeAxis => {
                    self.view_ready = false;
                    self.view_wanted = self.view_default;
                    if self.apart {
                        self.events.push(Event::Newest);
                    }
                }
                // Reopens a note's text; other kinds have nothing to type.
                Zone::Plot(0) => {
                    if let Some(id) = self.drawing_at(x, y) {
                        self.select(Some(id));
                        self.events.push(Event::EditRequested(id));
                    }
                }
                _ => {}
            }
        }
        self.touch();
    }

    /// Returns whether the wheel was used, so the page knows not to scroll.
    /// `pin`: zoom about the pointer even while the newest bar is on screen.
    pub fn wheel(&mut self, x: f32, y: f32, dx: f32, dy: f32, pin: bool) -> bool {
        // A stroke or a drag under way keeps the chart still under it.
        if self.tool.is_some() && !matches!(self.drag, Drag::None) {
            return false;
        }
        self.span = None;
        let used = match self.zone(x, y) {
            // A sideways wheel has nothing to scale, and must not turn autoscale off.
            Zone::PriceAxis(p) if dy != 0.0 => {
                // The same scaling as dragging the axis, without a limit: scrolling
                // up narrows the range, down widens it. Autoscale turns off.
                self.zoom_axis(p, (f64::from(dy) * 0.002).exp());
                true
            }
            zone @ (Zone::Plot(_) | Zone::TimeAxis) => {
                if dx.abs() > dy.abs() {
                    self.pan(f64::from(-dx));
                } else {
                    let (at, before) = (self.zoom_anchor(x, pin), self.time.bar_spacing);
                    self.time.zoom_at(at, (-f64::from(dy) * 0.002).exp());
                    self.ratio_at = (at == f64::from(x) && zone == Zone::Plot(0)).then(|| f64::from(y));
                    // Pinned, the pane's prices zoom with time, about the pointer: the picture keeps its shape.
                    if let (true, Zone::Plot(p)) = (pin, zone) {
                        let by = before / self.time.bar_spacing;
                        if (by - 1.0).abs() > 1e-9 {
                            self.zoom_price(p, by, Some(f64::from(y)));
                        }
                    }
                }
                true
            }
            _ => false,
        };
        if used {
            self.touch();
            // The line being drawn ends at the pointer still, on the bar now under it.
            if self.tool.is_some() {
                self.pointer_move(x, y);
            }
        }
        used
    }

    /// Escape, Enter and Delete, when they mean something to the chart. Returns
    /// whether the key was used, so an unused Escape can still navigate.
    pub fn key(&mut self, key: &str) -> bool {
        let used = match key {
            "Escape" if !self.placed.is_empty() => {
                self.placed.clear();
                self.draft = None;
                true
            }
            "Escape" if self.tool.is_some() => {
                self.finish_tool();
                true
            }
            "Escape" if self.selected.is_some() => {
                self.selected = None;
                self.events.push(Event::SelectionChanged(None));
                true
            }
            "Escape" if self.selected_alert.is_some() => {
                self.selected_alert = None;
                self.touch();
                true
            }
            "Enter" => self.finish_path(),
            "Delete" | "Backspace" => match self.selected {
                Some(id) => {
                    self.events.push(Event::DeleteRequested(id));
                    true
                }
                None => false,
            },
            _ => false,
        };
        if used {
            self.touch();
        }
        used
    }

    /// Whether every pane's price axis follows the bars on screen.
    pub fn auto_scale(&self) -> bool {
        self.pane_state.values().all(|s| s.auto)
    }

    /// On: every pane back to following the bars on screen, keeping heights and margins.
    /// Off: the price pane stays at the prices it shows.
    pub fn set_auto_scale(&mut self, on: bool) {
        if !on {
            return self.set_manual(0, |_| {});
        }
        let was = self.auto_scale();
        for state in self.pane_state.values_mut() {
            state.auto = true;
            state.manual = None;
        }
        self.note_auto(was);
        self.touch();
    }

    /// A box on one pane's plot, its top left corner and the one across, fills it: its times and its prices.
    pub fn zoom_box(&mut self, a: (f32, f32), b: (f32, f32)) {
        let Some(pane) = self.pane_at(a.1) else { return };
        self.zoomed.push((self.time.bar_spacing, self.time.right_offset, self.pane_state.clone()));
        self.span = None;
        self.time.show_between(self.time.logical(f64::from(a.0)) + 0.5, self.time.logical(f64::from(b.0)) - 0.5, 0.0);
        // Prices locked to the bars' width go by that.
        if self.ratio.is_none() {
            self.set_manual(pane, |scale| scale.fill(f64::from(a.1), f64::from(b.1)));
            // Within what the axis can show.
            self.zoom_price(pane, 1.0, None);
        }
        self.touch();
    }

    /// Back to the view before the last box.
    pub fn zoom_back(&mut self) {
        let was = self.auto_scale();
        let Some((spacing, right, panes)) = self.zoomed.pop() else { return };
        (self.time.bar_spacing, self.time.right_offset, self.pane_state) = (spacing, right, panes);
        self.span = None;
        self.time.clamp();
        self.note_auto(was);
        self.touch();
    }

    fn note_auto(&mut self, was: bool) {
        let now = self.auto_scale();
        if now != was {
            self.events.push(Event::AutoScaleChanged(now));
        }
    }

    fn pane_auto(&self, pane: usize) -> bool {
        self.panes.get(pane).is_none_or(|v| self.pane_state.get(&v.group).is_none_or(|s| s.auto))
    }

    /// A range set by hand: the pane stops following the bars on screen.
    fn set_manual(&mut self, pane: usize, change: impl FnOnce(&mut PriceScale)) {
        let Some(view) = self.panes.get_mut(pane) else { return };
        change(&mut view.scale);
        let (range, group) = (view.scale.range, view.group);
        let was = self.auto_scale();
        let state = self.pane_state.entry(group);
        state.auto = false;
        state.manual = Some(range);
        self.note_auto(was);
        self.touch();
    }

    /// Where a zoom holds still: the newest bar while it is on screen, so zooming
    /// out brings in history and zooming in keeps the space after it the same
    /// width; scrolled back or pinned, the pointer.
    fn zoom_anchor(&self, pointer_x: f32, pin: bool) -> f64 {
        let plot_w = f64::from(self.plot_width());
        let newest = self.time.x(self.time.bars.saturating_sub(1) as f64);
        if !pin && self.time.bars > 0 && (0.0..=plot_w).contains(&newest) { newest } else { f64::from(pointer_x).within(0.0, plot_w) }
    }

    /// The bar slot under `x` — past either end of the data too, so the crosshair
    /// follows the pointer into the space after the newest bar. Always one whose
    /// centre is on the plot.
    fn slot_at(&self, x: f32) -> Option<i64> {
        if self.time.bars == 0 {
            return None;
        }
        let mut slot = self.time.logical(f64::from(x)).round() as i64;
        if self.time.x(slot as f64) >= f64::from(self.plot_width()) {
            slot -= 1;
        }
        if self.time.x(slot as f64) < 0.0 {
            slot += 1;
        }
        Some(slot)
    }

    /// A slot's open time: the bar's own, or projected along the calendar past the data.
    fn slot_time(&self, slot: i64) -> Option<i64> {
        let n = self.total_bars() as i64;
        if n == 0 {
            return None;
        }
        if (0..n).contains(&slot) {
            return self.bar(slot as usize).map(|b| b.time);
        }
        if slot >= n {
            let mut t = self.bar((n - 1) as usize)?.time;
            for _ in 0..(slot - n + 1).min(100_000) {
                t = self.timeframe.end(t);
            }
            return Some(t);
        }
        let first = self.bar(0)?.time;
        let step = self.bar(1).map_or(self.timeframe.end(first) - first, |b| b.time - first);
        Some(self.timeframe.align(first + slot * step))
    }

    /// Zoomed on a price axis: that pane alone or, locked to the bars' width, time, which takes the prices with it.
    fn zoom_axis(&mut self, pane: usize, factor: f64) {
        if self.ratio.is_some() && pane == 0 {
            let at = self.zoom_anchor(self.plot_width(), false);
            self.time.zoom_at(at, 1.0 / factor);
        } else {
            self.zoom_price(pane, factor, None);
        }
    }

    fn zoom_price(&mut self, pane: usize, factor: f64, at: Option<f64>) {
        let Some(group) = self.panes.get(pane).map(|v| v.group) else { return };
        // Never narrower than a few price steps — past that the axis runs out of
        // float precision and every candle becomes a full-height stripe — and
        // never wider than a thousand times the prices on it.
        // An indicator's step is its own size: a MACD on a two-cent coin moves in millionths.
        let unit = if group == Group::Price {
            10f64.powi(-(self.precision() as i32))
        } else {
            let (i0, i1) = self.visible_indices(0.0);
            let (lo, hi) = self.pane_extent(group, i0, i1);
            (hi.abs().max(lo.abs()).max(hi - lo) * 1e-4).max(1e-15)
        };
        self.set_manual(pane, |scale| {
            let (lo, hi) = scale.range;
            let mid = scale.untransform((lo + hi) / 2.0).abs();
            let (min_span, max_span) = match scale.mode {
                ScaleMode::Normal => (unit * 4.0, (mid + (hi - lo)).max(unit) * 1000.0),
                ScaleMode::Log => (unit * 4.0 / mid.max(unit), 20.0),
            };
            scale.zoom(factor, min_span, max_span, at);
        });
    }

    fn pan_price(&mut self, pane: usize, dy: f32) {
        self.set_manual(pane, |scale| scale.pan(f64::from(dy)));
    }

    /// The line over pane `lower` moved: it and the pane above it, on screen, trade height.
    fn resize_panes(&mut self, lower: usize, dy: f32) {
        let Some(b) = self.panes.get(lower).copied() else { return };
        let Some(upper) = self.panes.iter().position(|p| !p.over && (p.plot.bottom() - b.plot.y).abs() < 0.5) else { return };
        let a = self.panes[upper];
        let (ha, hb) = (a.plot.h + dy, b.plot.h - dy);
        if ha < MIN_PANE_HEIGHT || hb < MIN_PANE_HEIGHT {
            return;
        }
        let total: f64 = self.panes.iter().map(|p| self.weight(p.group)).sum();
        let avail = f64::from(self.time_axis_top());
        for (group, h) in [(a.group, ha), (b.group, hb)] {
            self.pane_state.entry(group).weight = f64::from(h) / avail * total;
        }
        self.panes[upper].plot.h = ha;
        self.panes[lower].plot.y += dy;
        self.panes[lower].plot.h = hb;
        self.touch();
    }
}

/// A candle body in device pixels, odd once it is wide enough so the wick sits on
/// its centre, and the wick in CSS pixels: one pixel at any zoom — a wick that thickens with the body reads as a second body.
/// About how long a bar of `tf` lasts — a month as thirty days — to tell a longer timeframe from a shorter.
fn mid_point(a: (f32, f32), b: (f32, f32)) -> (f32, f32) {
    ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0)
}

fn bar_span(tf: ChartTimeframe) -> i64 {
    let Source { interval, group } = tf.source();
    interval.ms().unwrap_or(30 * DAY) * i64::from(group)
}

/// How many bars after the one that opens at `t` surely begin no new stretch of `least`, read `offset` away from UTC:
/// within the day, in which bars are all as long.
fn idle_bars(tf: ChartTimeframe, t: i64, offset: i64, least: i64) -> i64 {
    let left = |t: i64, of: i64| of - t.rem_euclid(of);
    (left(t + offset, least).min(left(t, DAY)) / bar_span(tf) - 1).max(0)
}

fn candle_widths(bar_spacing: f64, dpr: f32) -> (f32, f32) {
    let mut body = (bar_spacing as f32 * dpr * 0.8).floor().max(1.0);
    if body >= 3.0 && (body as i32) % 2 == 0 {
        body -= 1.0;
    }
    (body, dpr.floor().max(1.0) / dpr)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paint::{Batch, TextCmd};

    fn candles(n: usize) -> Vec<Candle> {
        (0..n)
            .map(|i| {
                let p = 100.0 + (i as f64 / 7.0).sin() * 10.0 + i as f64 * 0.05;
                Candle { open_time: 1_700_000_000_000 - 1_700_000_000_000 % HOUR + i as i64 * HOUR, open: p - 0.5, high: p + 1.5, low: p - 2.0, close: p + 0.5, volume: 10.0 + i as f64, quote_volume: None, taker_buy: None }
            })
            .collect()
    }

    #[test]
    fn a_trade_that_moves_only_hidden_volume_draws_nothing_and_the_view_says_where_it_starts() {
        let mut c = chart();
        let forming = candles(500)[499].open_time + HOUR;
        let tick = |close: f64, volume: f64| Some(LiveBar { open_time: forming, open: 130.0, high: 131.0, low: 129.0, close, volume, closed: false });
        c.set_live(tick(130.0, 1.0));
        c.render(1_800_000_000_000);
        c.set_live(tick(130.0, 2.0));
        assert!(c.needs_render(1_800_000_000_000), "volume is drawn");
        c.set_hidden("volume");
        c.render(1_800_000_000_000);
        c.set_live(tick(130.0, 3.0));
        assert!(!c.needs_render(1_800_000_000_000), "hidden, a volume-only trade changes nothing on screen");
        assert_eq!(c.live.map(|l| l.volume), Some(3.0), "though it is kept");
        c.set_live(tick(130.5, 4.0));
        assert!(c.needs_render(1_800_000_000_000), "a new price is drawn");
        let from = c.visible_from();
        assert!(from > 0.0 && from < 500.0, "the view starts inside the bars held: {from}");
    }

    #[test]
    fn a_hidden_study_waits_until_shown_and_a_tick_moves_open_interest_as_the_whole_would() {
        let mut c = chart();
        let bars = candles(500);
        let first = bars[0].open_time;
        let steps: Vec<(i64, [f64; 4])> = (0..520).map(|i| (first + i * HOUR, [1000.0 + i as f64, 1010.0 + i as f64, 990.0, 1005.0 + i as f64])).collect();
        c.set_open_interest(steps);
        c.set_hidden("oi:255:1:0,stochrsi:14:14:3:3");
        c.set_studies("oi:255:1:0,stochrsi:14:14:3:3");
        assert!(c.studies.iter().all(|s| s.lines.is_empty()), "hidden studies are not worked out");
        let forming = bars[499].open_time + HOUR;
        let tick = |close: f64| LiveBar { open_time: forming, open: 130.0, high: 131.0, low: 129.0, close, volume: 1.0, closed: false };
        c.set_live(Some(tick(130.0)));
        c.set_hidden("stochrsi:14:14:3:3");
        assert!(!c.studies[0].lines.is_empty() && c.studies[1].lines.is_empty(), "shown again, worked out at once");
        c.set_live(Some(tick(132.5)));
        c.settle_live(i64::MAX);
        let ticked = c.studies[0].clone();
        c.refresh_studies(StudyKind::OpenInterest);
        assert_eq!(ticked.candles, c.studies[0].candles, "the forming bar alone, as the whole would have it");
        assert_eq!(ticked.lines.last().map(|l| l.values.clone()), c.studies[0].lines.last().map(|l| l.values.clone()));
        // The steps from the forming bar's open on, 500 to 519, in dollars at its last price.
        assert_eq!(c.studies[0].candles.last().copied().flatten(), Some([1500.0 * 132.5, 1529.0 * 132.5, 990.0 * 132.5, 1524.0 * 132.5]));
    }

    #[test]
    fn study_candles_lost_on_the_chart_turn_grey() {
        let mut c = chart();
        for (key, value) in [("background", "#FFFFFF"), ("bull", "#FFFFFF"), ("bear", "#000000")] {
            assert!(c.theme.set(key, value));
        }
        c.set_hidden("ribbon,ema200,volume,liquidations");
        let bars = candles(500);
        let first = bars[0].open_time;
        // Rising and falling by turns.
        let steps: Vec<(i64, [f64; 4])> = (0..500).map(|i| (first + i * HOUR, if i % 2 == 0 { [1000.0, 1012.0, 995.0, 1010.0] } else { [1010.0, 1015.0, 990.0, 1000.0] })).collect();
        c.set_open_interest(steps);
        c.set_studies("oi:255:1:0");
        let frame = c.render(1_800_000_000_000).clone();
        let rgb = |color: Color| frame.colors.iter().copied().filter(|p| p[..3] == [color.r, color.g, color.b]).count();
        assert!(rgb(Color::hex(0xb2b5be)) > 0, "white rising candles drawn grey");
        assert!(rgb(Color::hex(0x000000)) > 0, "black falling candles stay black");
    }

    #[test]
    fn a_plot_takes_the_colour_and_width_the_reader_set_and_can_be_turned_off() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("ema:20,rsi:14");
        let red = Color::hex(0xff0000);
        let painted_now = |c: &mut Chart, color: Color| {
            let frame = c.render(1_800_000_000_000).clone();
            frame.colors.iter().copied().filter(|p| *p == [color.r, color.g, color.b, color.a]).count()
        };
        assert_eq!(painted_now(&mut c, red), 0);
        let default = c.studies_meta()[0].lines[0].2;
        assert!(painted_now(&mut c, default) > 0, "the palette's colour, until it is changed");

        c.set_styles("ema:20/ema=#ff0000,,");
        let thin = painted_now(&mut c, red);
        assert!(thin > 0, "the reader's colour");
        assert_eq!(painted_now(&mut c, default), 0, "and not the palette's");
        let meta = c.studies_meta();
        assert_eq!(meta[0].lines[0].2, red, "the legend reads the colour it draws in");

        c.set_styles("ema:20/ema=#ff0000,3,");
        assert!(painted_now(&mut c, red) > thin, "a wider line covers more");
        assert_eq!(c.studies_meta()[0].lines[0].3, 3.0);

        // Off: not drawn, no badge and out of the range.
        c.set_styles("ema:20/ema=#ff0000,3,1");
        assert_eq!(painted_now(&mut c, red), 0);
        assert_eq!(c.studies_meta()[0].lines[0].0, "ema:20:ema", "its settings still list it");

        // A hidden study lists its plots for its settings, its figures unread.
        c.set_hidden("ribbon,ema200,volume,liquidations,rsi:14");
        let meta = c.studies_meta();
        assert!(c.studies[1].lines.is_empty(), "nothing worked out");
        assert_eq!(meta[1].lines.iter().map(|l| l.0.as_str()).collect::<Vec<_>>(), ["rsi:14:rsi"]);
    }

    #[test]
    fn a_vwap_starts_each_session_with_no_line_across_the_turn() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("vwap:0:0:0:0");
        c.set_styles("vwap:0:0:0:0/vwap=#ff0000,1,,0");
        let frame = c.render(1_800_000_000_000).clone();
        let red = [255u8, 0, 0, 255];
        let xs: Vec<f32> = frame.positions.chunks(2).zip(frame.colors.iter().copied()).filter(|(_, p)| *p == red).map(|(xy, _)| xy[0]).collect();
        assert!(!xs.is_empty());
        let spacing = c.time.bar_spacing as f32;
        let mut sorted = xs.clone();
        sorted.sort_by(f32::total_cmp);
        assert!(sorted.windows(2).any(|w| w[1] - w[0] > spacing * 0.9), "a bar's width with nothing in it, where the day turned");
    }

    /// How many vertices of a colour a frame holds.
    fn inked(c: &mut Chart, color: Color) -> usize {
        let frame = c.render(1_800_000_000_000).clone();
        frame.colors.iter().copied().filter(|p| *p == [color.r, color.g, color.b, color.a]).count()
    }

    #[test]
    fn a_few_bars_open_as_candles_and_a_bar_years_long_counts_down_in_years() {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1000.0, 600.0, 1.0);
        c.set_candles(candles(3));
        c.render(1_800_000_000_000);
        let wide = c.time.bar_spacing;
        let mut d = chart();
        d.render(1_800_000_000_000);
        assert!(wide > 4.0 * d.time.bar_spacing, "{wide} against {}", d.time.bar_spacing);
        let countdowns = |c: &mut Chart| c.render(1_800_000_000_000).texts.iter().filter(|t| t.text.contains(':') || t.text.ends_with('h')).count();
        assert!(countdowns(&mut d) > 0);
        let mut e = Chart::new(ChartTimeframe::parse("120M").unwrap());
        e.resize(1000.0, 600.0, 1.0);
        e.set_candles(candles(3));
        let texts: Vec<String> = e.render(1_800_000_000_000).texts.iter().map(|t| t.text.clone()).collect();
        assert!(texts.iter().any(|t| t.ends_with('y')), "{texts:?}");
    }

    #[test]
    fn only_a_forming_bar_draws_without_a_panic() {
        let mut c = Chart::new(ChartTimeframe::Mo1);
        c.resize(1000.0, 600.0, 1.0);
        c.set_studies("bb,keltner,ichimoku,macd,volumedelta,vpvr,sessions,moon,vwap");
        c.set_live(Some(LiveBar { open_time: 1_800_000_000_000, open: 10.0, high: 12.0, low: 9.0, close: 11.0, volume: 5.0, closed: false }));
        c.render(1_800_000_000_000);
        // And a bar whose low stands over its high.
        c.set_live(Some(LiveBar { open_time: 1_800_000_000_000, open: 10.0, high: 9.0, low: 12.0, close: 11.0, volume: 5.0, closed: false }));
        c.render(1_800_000_000_000);
    }

    #[test]
    fn a_colours_opacity_carries_through_where_a_study_sets_its_own() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("sessions");
        c.set_styles("sessions/london=#00aaff80,,");
        assert!(inked(&mut c, Color::hex(0x00aaff).with_alpha(0x0e)) > 0, "half of the box's own tint");
    }

    #[test]
    fn a_channel_is_shaded_between_its_lines_until_it_is_turned_off() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("bb");
        c.set_styles("bb:20:2/fill=#123456ff,,");
        let ink = Color::hex(0x123456);
        assert!(inked(&mut c, ink) > 0, "the reader's shade");
        c.set_styles("bb:20:2/fill=#123456ff,,1");
        assert_eq!(inked(&mut c, ink), 0, "off");
    }

    #[test]
    fn the_cloud_is_drawn_past_the_last_bar_in_two_colours() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("ichimoku");
        let (up, down) = (Color::hex(0x00ff01), Color::hex(0xff0002));
        c.set_styles("ichimoku:9:26:52:26/cloudUp=#00ff01ff,,;ichimoku:9:26:52:26/cloudDown=#ff0002ff,,;ichimoku:9:26:52:26/leadA=#00ff03ff,,");
        // The prices swing, so span A runs above span B and below it.
        assert!(inked(&mut c, up) > 0 && inked(&mut c, down) > 0);
        // Scrolled so what lies ahead of the bars is on screen.
        let last = c.total_bars() as f64 - 1.0;
        let lead = Color::hex(0x00ff03);
        let frame = c.render(1_800_000_000_000).clone();
        let last_x = c.time.x(last) as f32;
        let beyond = frame.positions.chunks(2).zip(frame.colors.iter().copied()).filter(|(_, p)| *p == [lead.r, lead.g, lead.b, lead.a]).filter(|(xy, _)| xy[0] > last_x).count();
        assert!(beyond > 0, "the leading span runs past the last bar");
    }

    #[test]
    fn sessions_are_boxed_and_moons_marked_in_the_readers_colours() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("sessions");
        let ink = Color::hex(0x00aaff);
        c.set_styles("sessions/london=#00aaff,,");
        assert!(inked(&mut c, ink.with_alpha(0x1c)) > 0, "London tinted");
        c.set_styles("sessions/london=#00aaff,,1");
        assert_eq!(inked(&mut c, ink.with_alpha(0x1c)), 0, "and gone when turned off");

        // A hundred days: phases on screen whatever the view.
        let t0 = c.candles()[0].open_time;
        let days: Vec<Candle> = candles(100).into_iter().enumerate().map(|(i, bar)| Candle { open_time: t0 + i as i64 * 24 * HOUR, ..bar }).collect();
        c.set_candles(days);
        c.set_studies("moon");
        c.set_styles("moon/full=#00aaff,,;moon/new=#00aaff,,");
        assert!(inked(&mut c, ink) > 0);
        c.set_styles("moon/full=#00aaff,,1;moon/new=#00aaff,,1");
        assert_eq!(inked(&mut c, ink), 0);
    }

    #[test]
    fn the_visible_range_profile_sums_the_bars_on_screen() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("vpvr:10:70:30:0");
        let study = c.studies[0].clone();
        assert_eq!(study.label, "VPVR 10");
        let profile = c.visible_profile(&study).expect("bars on screen");
        assert_eq!(profile.total.len(), 10);
        let (from, to) = c.time.visible();
        let shown: f64 = (from.ceil() as usize..=(to.floor() as usize).min(c.total_bars() - 1)).filter_map(|i| c.bar(i)).map(|b| b.volume).sum();
        assert!((profile.total.iter().sum::<f64>() - shown).abs() < 1e-6, "every bar on screen and none other");
        assert!(profile.total[profile.poc] >= *profile.total.iter().max_by(|a, b| a.total_cmp(b)).unwrap());
        assert!(profile.area.0 <= profile.poc && profile.poc <= profile.area.1);
        let (val, poc, vah) = (profile.level("val").unwrap(), profile.level("poc").unwrap(), profile.level("vah").unwrap());
        assert!(val <= poc && poc <= vah);

        // Against the edge, in the reader's colours; the legend reads its levels.
        c.set_styles("vpvr:10:70:30:0/up=#00aaff,,;vpvr:10:70:30:0/down=#00aaff,,");
        let ink = Color::hex(0x00aaff);
        let frame = c.render(1_800_000_000_000).clone();
        let w = c.panes[0].plot.w;
        let xs: Vec<f32> = frame.positions.chunks(2).zip(frame.colors.iter().copied()).filter(|(_, p)| *p == [ink.r, ink.g, ink.b, 0x90] || *p == [ink.r, ink.g, ink.b, 0x38]).map(|(xy, _)| xy[0]).collect();
        assert!(!xs.is_empty() && xs.iter().all(|x| *x >= w * 0.69 && *x <= w + 0.01), "no wider than its share of the pane");
        c.pointer_move(500.0, 200.0);
        let legend = c.legend();
        assert!(legend.values.iter().any(|(id, v)| id == "vpvr:10:70:30:0:poc" && v != "—"));
    }

    #[test]
    fn liquidation_levels_sit_against_the_edge_longs_below_shorts_above() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("liqmap:1:25:0:0");
        assert_eq!(c.studies[0].label, "Liq Levels 1d");
        c.set_styles("liqmap:1:25:0:0/long=#00aaff,,;liqmap:1:25:0:0/short=#ff00aa,,");
        c.render(1_800_000_000_000);
        // A ladder over the pane's prices: a long cluster a quarter up, a short one three quarters up.
        let scale = &c.panes[0].scale;
        let (bottom, top) = (scale.price(c.panes[0].plot.h as f64), scale.price(0.0));
        let step = (top - bottom) / 100.0;
        let (mut long, mut short) = (vec![0.0; 100], vec![0.0; 100]);
        long[25] = 2e6;
        long[24] = 1e6;
        short[75] = 4e6;
        c.set_liq_levels(LiqLadder { low: bottom, step, long, short });
        let frame = c.render(1_800_000_000_001).clone();
        let w = c.panes[0].plot.w;
        let at = |rgb: [u8; 3]| -> Vec<(f32, f32)> {
            frame.positions.chunks(2).zip(frame.colors.iter().copied()).filter(|(_, p)| p[..3] == rgb).map(|(xy, _)| (xy[0], xy[1])).collect()
        };
        let (longs, shorts) = (at([0x00, 0xaa, 0xff]), at([0xff, 0x00, 0xaa]));
        assert!(!longs.is_empty() && !shorts.is_empty());
        assert!(longs.iter().chain(&shorts).all(|(x, _)| *x >= w * 0.74 && *x <= w + 0.01), "no wider than its share of the pane");
        assert!(longs.iter().map(|p| p.1).fold(f32::INFINITY, f32::min) > shorts.iter().map(|p| p.1).fold(0.0, f32::max), "longs below the shorts");
        // The largest cluster reaches the full width.
        assert!(shorts.iter().any(|(x, _)| (*x - w * 0.75).abs() < 1.0));
    }

    #[test]
    fn volume_delta_has_a_pane_of_its_own_and_reads_the_exchanges_buyers() {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1000.0, 600.0, 1.0);
        let mut bars = candles(300);
        for (i, bar) in bars.iter_mut().enumerate() {
            bar.taker_buy = Some(if i % 2 == 0 { bar.volume } else { 0.0 });
        }
        c.set_candles(bars);
        c.set_studies("volumedelta");
        c.render(1_800_000_000_000);
        assert_eq!(c.panes.iter().map(|p| p.group).collect::<Vec<_>>(), [Group::Price, Group::Delta]);
        let (above, below) = (c.theme.bull.with_alpha(0x80), c.theme.bear.with_alpha(0x80));
        assert!(inked(&mut c, above) > 0 && inked(&mut c, below) > 0);
        assert!(c.studies[0].stats.is_empty(), "nothing estimated");
    }

    #[test]
    fn a_span_of_time_fills_the_plot_and_a_position_carries_its_label_over_it() {
        let mut c = chart();
        // Asked for the moment new bars arrive, before any frame has counted them.
        c.set_candles(candles(800));
        let (from, to) = (c.times[100] as i64, c.times[140] as i64);
        c.show_span(from, to);
        c.render(1_800_000_000_000);
        let plot_w = c.panes[0].plot.w as f64;
        let (x0, x1) = (c.time.x(100.0), c.time.x(140.0));
        assert!(x0 > 0.0 && x1 < plot_w, "both ends on screen: {x0}, {x1} of {plot_w}");
        assert!((x0 + x1 - plot_w).abs() < c.time.bar_spacing * 2.0, "centred");
        assert!(x1 - x0 > plot_w * 0.8, "filling the plot");
        // More bars come in behind the first few a market opens on: still framed.
        c.set_candles(candles(1200));
        c.render(1_800_000_000_000);
        assert!((c.time.x(100.0) - x0).abs() < 1.0 && (c.time.x(140.0) - x1).abs() < 1.0, "framed again as the bars came");
        // Until the reader takes the view: then it is theirs.
        c.wheel(400.0, 200.0, 0.0, -120.0, false);
        c.set_candles(candles(1300));
        c.render(1_800_000_000_000);
        assert!((c.time.x(100.0) - x0).abs() > 5.0, "not framed again once the reader zoomed: {} against {x0}", c.time.x(100.0));
        c.set_candles(candles(800));
        c.render(1_800_000_000_000);
        c.show_span(from, to);
        c.render(1_800_000_000_000);

        let price = c.candles[120].close;
        let mut long = DrawingShape::new(
            Some(4),
            DrawingKind::Long,
            vec![Anchor { time: c.times[110], price }, Anchor { time: c.times[110], price: price * 0.99 }, Anchor { time: c.times[125], price: price * 1.02 }],
        );
        long.label = Some("#1 Long · Won +2.00R".into());
        c.set_drawings(vec![long]);
        let frame = c.render(1_800_000_000_000).clone();
        let tag = frame.texts.iter().find(|t| t.text == "#1 Long · Won +2.00R").expect("the label is drawn");
        let top = c.panes[0].scale.y(price * 1.02) as f32;
        assert!(tag.y < top && tag.y > top - 12.0, "just over the box, at {} for a top at {top}", tag.y);
        assert!((tag.x - c.time.x(110.0) as f32).abs() < c.time.bar_spacing as f32, "from its left edge");
    }

    #[test]
    fn a_key_level_in_force_runs_on_past_the_last_bar_while_its_label_fits() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("keylevels");
        let id = c.studies[0].id.clone();
        c.set_styles(&format!("{id}/wo=#ff0000,1,,0"));
        // The plot's own red: the price axis carries the level's tag in it too.
        let reach = |c: &mut Chart| {
            let frame = c.render(1_800_000_000_000).clone();
            let plot_w = c.panes[0].plot.w;
            frame.positions.chunks(2).zip(frame.colors.iter().copied()).filter(|(xy, p)| *p == [255u8, 0, 0, 255] && xy[0] < plot_w).map(|(xy, _)| xy[0]).fold(f32::MIN, f32::max)
        };
        let last = (c.times.len() - 1) as f64;

        // With room ahead, eight bars on.
        c.time.right_offset = 20.0;
        let far = reach(&mut c);
        let ahead = c.time.x(last + LEVEL_AHEAD_BARS) as f32;
        assert!((far - ahead).abs() < 2.0, "ends at {far}, eight bars on is {ahead}");

        // A length of its own, and none at all: then it stops at the last bar.
        c.time.right_offset = 40.0;
        c.set_styles(&format!("{id}/wo=#ff0000,1,,0;{id}/ahead=20"));
        let twenty = c.time.x(last + 20.0) as f32;
        assert!((reach(&mut c) - twenty).abs() < 2.0, "twenty bars on is {twenty}");
        c.set_styles(&format!("{id}/wo=#ff0000,1,,0;{id}/ahead=0"));
        let at_last = c.time.x(last) as f32;
        assert!((reach(&mut c) - at_last).abs() < 2.0, "stops at the last bar, {at_last}");
        c.set_styles(&format!("{id}/wo=#ff0000,1,,0"));

        // With the last bar near the edge, only as far as leaves its label on screen.
        c.time.right_offset = 2.0;
        let near = reach(&mut c);
        let plot_w = c.panes[0].plot.w;
        assert!(near > c.time.x(last) as f32 && near < plot_w - 2.0 * c.char_width, "ends at {near} of {plot_w}");
    }

    /// A chart of bars opening at these times and prices.
    fn long_chart(studies: &str, spacing: f64, bars: &[(i64, f64)]) -> Chart {
        let bar = |t: i64, p: f64, q: f64| Candle { open_time: t, open: p, high: p.max(q) * 1.01 + p * 0.01, low: p.min(q) * 0.99 - p * 0.01, close: q, volume: 5.0, quote_volume: None, taker_buy: None };
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies(studies);
        c.set_candles(bars.windows(2).map(|w| bar(w[0].0, w[0].1, w[1].1)).collect());
        c.time.bar_spacing = spacing;
        c.time.right_offset = 12.0;
        c
    }

    /// The names written on the price pane, with the box each takes.
    fn written(c: &mut Chart, of: &[&str]) -> Vec<(String, [f32; 4])> {
        let frame = c.render(1_800_000_000_000).clone();
        let share = c.char_width / c.theme.font_px;
        frame.texts.iter().filter(|t| t.x < c.panes[0].plot.w && of.iter().any(|o| t.text.starts_with(o))).map(|t| {
            let w = letters(&t.text) as f32 * share * t.size;
            let x = if t.align == Align::Center { t.x - w / 2.0 } else { t.x };
            let y = match t.baseline { Baseline::Bottom => t.y - t.size, Baseline::Top => t.y, _ => t.y - t.size / 2.0 };
            (t.text.clone(), [x, y, w, t.size])
        }).collect()
    }

    fn apart(names: &[(String, [f32; 4])]) {
        for (i, a) in names.iter().enumerate() {
            for b in &names[..i] {
                let [ax, ay, aw, ah] = a.1;
                let [bx, by, bw, bh] = b.1;
                assert!(ax + aw <= bx || bx + bw <= ax || ay + ah <= by + 0.5 || by + bh <= ay + 0.5, "{a:?} is written over {b:?}");
            }
        }
    }

    const DAY_MS: i64 = 86_400_000;

    #[test]
    fn a_long_bar_shows_only_the_key_levels_in_force() {
        // Days of three years and a half, up to Friday 1 January 2027: the month's open is the year's.
        let end = 1_798_761_600_000;
        let days: Vec<(i64, f64)> = (0..=1280).map(|i| (end - (1280 - i) * DAY_MS, 50_000.0 + 20_000.0 * (i as f64 / 90.0).sin())).collect();
        let daily: Vec<Candle> = days.iter().map(|&(t, p)| Candle { open_time: t, open: p, high: p + 400.0, low: p - 400.0, close: p + 50.0, volume: 5.0, quote_volume: None, taker_buy: None }).collect();
        let year = |y: i64| tradoor_core::time::parse_iso(&format!("{y}-01-01")).unwrap();
        for (spacing, starts) in [(40.0, (2023..=2028).map(year).collect::<Vec<_>>()), (9.0, (0..=43).map(|m| tradoor_core::time::parse_iso(&format!("{}-{:02}-01", 2023 + (6 + m) / 12, (6 + m) % 12 + 1)).unwrap()).collect())] {
            let bars: Vec<(i64, f64)> = starts.iter().map(|&t| (t, days.iter().rev().find(|d| d.0 <= t).map_or(50_000.0, |d| d.1))).collect();
            let mut c = long_chart("keylevels", spacing, &bars);
            c.set_days(daily.clone());
            let seen = written(&mut c, &["WO", "MO", "Mon"]);
            let count = |n: &str| seen.iter().filter(|s| s.0 == n).count();
            assert_eq!((count("WO"), count("MO"), count("Mon H"), count("Mon L")), (1, 1, 1, 1), "at {spacing} px a bar: {seen:?}");
            let all = written(&mut c, &["WO", "MO", "YO", "Mon"]);
            assert!(all.iter().any(|n| n.0 == "YO"));
            apart(&all);
        }
    }

    #[test]
    fn names_of_levels_swings_and_sessions_are_never_written_over_each_other() {
        let end = 1_798_761_600_000;
        let bars = |n: i64, ms: i64| -> Vec<(i64, f64)> { (0..=n).map(|i| (end - (n - i) * ms, 50_000.0 + 9_000.0 * (i as f64 / 37.0).sin() + 1_500.0 * (i as f64 / 5.0).sin())).collect() };
        for spacing in [12.0, 5.0, 2.0, 0.8, 0.3] {
            let mut c = long_chart("keylevels", spacing, &bars(3000, DAY_MS));
            let weeks: Vec<_> = written(&mut c, &["WO"]);
            // Two letters and their gap are some 21 pixels: past weeks narrower than that go, this one stays.
            assert!(if spacing * 6.0 > 25.0 { weeks.len() > 3 } else { weeks.len() == 1 }, "{} weekly opens at {spacing} px a day", weeks.len());
            apart(&weeks);
            let mut c = long_chart("swingmap:3:3", spacing, &bars(3000, DAY_MS));
            let swings = written(&mut c, &["HH", "HL", "LH", "LL"]);
            assert!(swings.len() > 3, "{} swings named at {spacing}", swings.len());
            apart(&swings);
            let mut c = long_chart("sessions", spacing, &bars(3000, DAY_MS / 24));
            let sessions = written(&mut c, &["Asia", "London", "New York"]);
            assert!(sessions.len() > 3, "{} sessions named at {spacing}", sessions.len());
            apart(&sessions);
        }
    }

    #[test]
    fn a_vwap_is_dotted_shaded_by_session_and_names_the_last_ones_levels() {
        let mut c = chart();
        c.set_hidden("ribbon,ema200,volume,liquidations");
        c.set_studies("vwap");
        let id = "vwap:0:1:0:0";
        let red = [255u8, 0, 0, 255];
        let segments = |c: &mut Chart, style: String| {
            c.set_styles(&style);
            let frame = c.render(1_800_000_000_000).clone();
            frame.colors.iter().copied().filter(|p| *p == red).count()
        };
        let dotted = segments(&mut c, format!("{id}/vwap=#ff0000,1,"));
        let solid = segments(&mut c, format!("{id}/vwap=#ff0000,1,,0"));
        assert!(dotted > solid * 2, "dots by default, {dotted} vertices against {solid}, and a solid line when asked");
        assert!(segments(&mut c, format!("{id}/vwap=#ff0000,1,,1")) < dotted, "dashes are longer than dots");

        // The shade stops at the turn of each session, with no slant across it.
        let blue = [0u8, 0, 255, 255];
        c.set_styles(&format!("{id}/fill1=#0000ff,,"));
        let frame = c.render(1_800_000_000_000).clone();
        let xs: Vec<f32> = frame.positions.chunks(2).zip(frame.colors.iter().copied()).filter(|(_, p)| *p == blue).map(|(xy, _)| xy[0]).collect();
        let spacing = c.time.bar_spacing as f32;
        let mut sorted = xs.clone();
        sorted.sort_by(f32::total_cmp);
        assert!(!sorted.is_empty() && sorted.windows(2).any(|w| w[1] - w[0] > spacing * 0.9), "a gap where the day turned");

        // Each previous level labelled beside the newest bar.
        let frame = c.render(1_800_000_000_000).clone();
        let labels: Vec<&str> = frame.texts.iter().map(|t| t.text.as_str()).filter(|t| t.starts_with("pD")).collect();
        assert_eq!(labels, ["pDVAH", "pDVWAP", "pDVAL"]);
        let w = c.panes[0].plot.w;
        assert!(frame.texts.iter().filter(|t| t.text.starts_with("pD")).all(|t| t.x > 0.0 && t.x < w), "on the pane");
        c.set_styles(&format!("{id}/prevVwap=,,1"));
        let frame = c.render(1_800_000_000_000).clone();
        assert_eq!(frame.texts.iter().filter(|t| t.text.starts_with("pD")).count(), 2, "and each can be turned off");
    }

    #[test]
    fn a_layer_takes_its_lengths_and_colours_from_the_reader() {
        let mut c = chart();
        let standard = c.engine.ema25.clone();
        c.set_styles("ribbon/fast=5;ribbon/slow=9");
        assert_ne!(c.engine.ema25, standard, "worked out again at once");
        let shorter = c.engine.ema25.clone();
        assert_ne!(c.engine.ema12, engine_series_with(c.candles(), Styles::default().lengths()).ema12, "and the fast one");
        c.set_candles(candles(500));
        assert_eq!(c.engine.ema25, shorter, "and kept when the bars change");

        // Volume in its own colour and height.
        let blue = Color::hex(0x0000ff).with_alpha(0x80);
        let top_of_blue = |c: &mut Chart| {
            let frame = c.render(1_800_000_000_000).clone();
            frame.positions.chunks(2).zip(frame.colors.iter().copied()).filter(|(_, p)| *p == [blue.r, blue.g, blue.b, blue.a]).map(|(xy, _)| xy[1]).fold(f32::MAX, f32::min)
        };
        c.set_styles("volume/up=#0000ff80,,;volume/down=#0000ff80,,;volume/height=40");
        let tall = top_of_blue(&mut c);
        c.set_styles("volume/up=#0000ff80,,;volume/down=#0000ff80,,;volume/height=10");
        assert!(tall < f32::MAX && top_of_blue(&mut c) > tall, "shorter at a tenth of the pane than at two fifths");

        // A number that does not read, or is out of bounds, falls back or is held in.
        assert_eq!(Styles::parse("ribbon/slow=x").lengths().1, 25);
        assert_eq!(Styles::parse("ribbon/slow=1").lengths().1, 2);
        assert_eq!(Styles::parse("nonsense;=;a=b").0.len(), 0);
    }

    #[test]
    fn the_liquidation_feed_keeps_to_the_size_and_colours_the_reader_set() {
        let mut c = chart();
        let now = 1_800_000_000_000;
        c.push_liquidation(2_000_000.0, true, 0, now);
        c.push_liquidation(500.0, false, 0, now);
        let ink = Color::hex(0x3388dd);
        c.set_styles("liquidations/long=#3388dd,,;liquidations/short=#3388dd,,");
        c.pointer_leave();
        let seen = |c: &mut Chart, at: i64| {
            let frame = c.render_feed(at);
            frame.texts.iter().filter(|t| t.color.r == ink.r && t.color.g == ink.g && t.color.b == ink.b).count()
        };
        assert_eq!(seen(&mut c, now + 2_000), 2);
        c.set_styles("liquidations/long=#3388dd,,;liquidations/short=#3388dd,,;liquidations/min=1000");
        assert_eq!(seen(&mut c, now + 2_000), 1, "the small one is left out");
        // A colour the chart's background would swallow takes its contrast text.
        c.set_styles("liquidations/long=#0d100e,,");
        let frame = c.render_feed(now + 2_000);
        assert!(frame.texts.iter().filter(|t| t.text.starts_with("LONG")).all(|t| t.color.r > 200), "light text on the dark chart");
    }

    fn chart() -> Chart {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1000.0, 600.0, 1.0);
        c.set_candles(candles(500));
        c.render(1_800_000_000_000);
        c
    }

    fn click(c: &mut Chart, x: f32, y: f32) {
        c.pointer_down(x, y, 0);
        c.pointer_up(x, y);
    }

    /// Vertices painted in exactly `color`.
    fn painted(frame: &Frame, color: Color) -> usize {
        let lines: f32 = frame.strokes.iter().filter(|s| s.color == color).map(|s| s.to.0 - s.from.0 + s.to.1 - s.from.1).sum();
        frame.colors.iter().copied().filter(|c| *c == [color.r, color.g, color.b, color.a]).count() + lines as usize
    }

    #[test]
    fn tpo_style_draws_each_session_as_a_profile_in_place_of_candles() {
        let mut c = chart();
        let t = Theme::default();
        // Wicks in a colour nothing else uses: solid candles share the bull colour with the profiles' own marks.
        c.set_styles("price/wickUp=#123456,,;price/wickDown=#123456,,");
        let candle = Color::hex(0x123456).with_alpha(t.candle_alpha);
        assert!(painted(c.render(1_800_000_000_000), candle) > 0, "candles first");

        c.set_tpo("1d");
        assert_eq!(c.tpo(), Some(tpo::Period::Day));
        let frame = c.render(1_800_000_000_000);
        assert_eq!(painted(frame, candle), 0, "no candle bodies under the profiles");
        assert!(painted(frame, t.tpo_poc) > 0, "the point of control's line carries on to the next profile, in the theme's colour");
        let labels: Vec<&str> = frame.texts.iter().map(|t| t.text.as_str()).collect();
        assert!(["POC", "VAH", "VAL"].iter().all(|name| labels.contains(name)), "levels are named as traders name them: {labels:?}");
        assert!(labels.iter().any(|l| l.len() == 9 && l.contains('/')), "each profile's day under it, like Fri 13/02");

        let cache = c.tpo_profiles.as_ref().expect("profiles were built");
        // 500 hourly bars are 21 days: the first and last partial, all of them drawn.
        assert!(cache.list.len() >= 20, "a profile per day, {} of them", cache.list.len());
        for profile in &cache.list {
            let brackets: usize = profile.session.rows.iter().map(|r| r.periods.len()).max().unwrap_or(0);
            assert!(brackets <= 24, "a day holds at most 24 hourly brackets in a row, not {brackets}");
        }
        // Side by side: each profile starts where the one before it ends its columns.
        for pair in cache.list.windows(2) {
            let (a, b) = (c.time.edge_x(pair[0].first as f64), c.time.edge_x(pair[1].first as f64));
            assert!((b - a - pair[0].columns * c.time.bar_spacing).abs() < 1e-6, "{a} then {b}");
        }

        c.set_tpo("");
        assert!(painted(c.render(1_800_000_000_000), candle) > 0, "and candles again");
    }

    #[test]
    fn tpo_blocks_carry_their_letters_once_zoomed_in() {
        let mut c = chart();
        c.set_tpo("1d");
        let letters = |c: &mut Chart| c.render(1_800_000_000_000).texts.iter().filter(|t| t.text.len() == 1 && t.text.bytes().all(|b| b.is_ascii_alphabetic())).count();
        assert_eq!(letters(&mut c), 0, "too small to read zoomed out");
        c.time.bar_spacing = 40.0;
        c.set_tpo_settings("rowTicks=3000;letters=1");
        let zoomed = letters(&mut c);
        assert!(zoomed > 0, "a letter in each block zoomed in");
        c.set_tpo_settings("rowTicks=3000;letters=0");
        assert_eq!(letters(&mut c), 0, "and none once turned off");
    }

    #[test]
    fn a_tpo_session_must_be_longer_than_the_bars_it_stacks() {
        let mut c = chart();
        c.set_tpo("1h");
        assert_eq!(c.tpo(), None, "an hourly session of hourly bars has nothing to stack");
        c.set_tpo("nonsense");
        assert_eq!(c.tpo(), None);
        c.set_tpo("1w");
        assert_eq!(c.tpo(), Some(tpo::Period::Week));

        // Kept across a timeframe it cannot be drawn on, and back when it can.
        c.set_timeframe(ChartTimeframe::W1);
        assert_eq!(c.tpo(), None, "a weekly chart has no brackets to stack into a week");
        c.set_timeframe(ChartTimeframe::H1);
        assert_eq!(c.tpo(), Some(tpo::Period::Week));

        // A session is hours long: hourly brackets at the longest.
        c.set_tpo("london");
        assert_eq!(c.tpo(), Some(tpo::Period::London));
        c.set_timeframe(ChartTimeframe::H4);
        assert_eq!(c.tpo(), None);
    }

    #[test]
    fn a_tpo_chart_opens_on_square_blocks_and_keeps_them_while_auto_scaled() {
        let mut c = chart();
        c.set_tpo("1d");
        c.render(1_800_000_000_000);
        let row = c.tpo_profiles.as_ref().unwrap().row_size;
        let scale = c.panes[0].scale;
        let tall = (scale.y(1_000.0) - scale.y(1_000.0 + row)).abs();
        let wide = c.time.bar_spacing;
        assert!(tall <= wide * 1.001, "a row no taller than a column is wide: {tall} × {wide}");
        // Zoomed in, the range opens up with it, so rows grow as columns do.
        c.wheel(c.time.width as f32 / 2.0, 100.0, 0.0, -120.0, false);
        c.render(1_800_000_000_000);
        let scale = c.panes[0].scale;
        assert!((scale.y(1_000.0) - scale.y(1_000.0 + row)).abs() <= c.time.bar_spacing * 1.001);
    }

    #[test]
    fn hovering_a_profile_names_it_for_the_page_and_boxes_it() {
        let mut c = chart();
        c.set_tpo("1d");
        c.render(1_800_000_000_000);
        let profiles = c.tpo_profiles.as_ref().unwrap();
        let k = profiles.list.len() - 2;
        let (first, start) = (profiles.list[k].first, profiles.list[k].start);
        let x = c.time.edge_x(first as f64) as f32 + 2.0;
        let y = c.panes[0].scale.y(profiles.list[k].session.poc) as f32;
        c.pointer_move(x, y);
        let hover = c.legend().tpo.expect("a profile under the pointer");
        assert_eq!((hover.start, hover.expanded, hover.merged), (start, false, false));
        assert!(hover.prev.is_some() && hover.next.is_some());
        assert_eq!(hover.prices[0].0, "POC");

        c.set_tpo_edits(&format!("e={start}"));
        c.render(1_800_000_000_000);
        let profile = &c.tpo_profiles.as_ref().unwrap().list[k];
        assert!(profile.expanded && profile.columns >= profile.session.periods.len() as f64, "expanded, a column a bracket");
    }

    #[test]
    fn the_current_tpo_session_grows_with_the_live_bar() {
        let mut c = chart();
        c.set_tpo("1d");
        c.render(1_800_000_000_000);
        let before = c.tpo_profiles.as_ref().unwrap().list.last().unwrap().session.periods.len();
        let last = *c.candles().last().unwrap();
        c.set_live(Some(LiveBar { open_time: last.open_time + HOUR, open: last.close, high: last.close + 5.0, low: last.close - 5.0, close: last.close, volume: 1.0, closed: false }));
        c.render(1_800_000_000_000);
        let session = &c.tpo_profiles.as_ref().unwrap().list.last().unwrap().session;
        // The live hour opens a bracket in the current day, or starts the next day.
        assert!(session.periods.len() == before + 1 || session.periods.len() == 1, "the forming bracket is part of the profile");
        assert_eq!(*session.periods.last().unwrap(), last.open_time + HOUR);
    }

    #[test]
    fn a_new_timeframe_drops_the_old_bars_footprint() {
        let mut c = chart();
        let bar = footprint::Bar { time: c.candles()[10].open_time, levels: vec![(100.0, 1.0, 2.0)], ..footprint::Bar::default() };
        c.set_footprint(vec![bar], 1.0, true);
        c.set_timeframe(ChartTimeframe::H4);
        assert!(c.footprint.is_empty(), "an hour's columns would stand between four-hour candles");
    }

    #[test]
    fn wicks_stay_one_pixel_at_any_zoom() {
        for dpr in [1.0, 1.5, 2.0, 3.0] {
            let (_, thin) = candle_widths(2.0, dpr);
            let (body, wide) = candle_widths(2000.0, dpr);
            assert_eq!(thin, wide, "dpr {dpr}");
            assert!((wide * dpr - dpr.floor().max(1.0)).abs() < 1e-6, "one CSS pixel on dpr {dpr}");
            assert!(body > 40.0 && body as i32 % 2 == 1);
        }
    }

    #[test]
    fn an_inverted_chart_keeps_its_wicks() {
        let mut c = chart();
        let upright = c.render(1_800_000_000_000).vertex_count();
        c.set_invert_scale(true);
        assert_eq!(c.render(1_800_000_000_000).vertex_count(), upright, "every wick drawn upside down too");
    }

    #[test]
    fn a_grid_is_drawn_under_the_bars_only_when_asked_for() {
        let mut c = chart();
        let cyan = Color::hex(0x00ffff);
        let lines = |c: &mut Chart| c.render(1_800_000_000_000).colors.iter().copied().filter(|v| v[..3] == [cyan.r, cyan.g, cyan.b]).count();
        assert_eq!(lines(&mut c), 0, "none by default");
        c.set_styles("chart/grid=#00ffff,1");
        let on = lines(&mut c);
        assert!(on >= 4 * 12, "a line at each price and time label: {on} vertices");
        c.set_styles("chart/grid=#00ffff,1,1");
        assert_eq!(lines(&mut c), 0, "switched off");
        c.set_styles("chart/grid=#00ffff,1;chart/gridAxes=1");
        let level = lines(&mut c);
        c.set_styles("chart/grid=#00ffff,1;chart/gridAxes=2");
        let upright = lines(&mut c);
        assert!(level > 0 && upright > 0 && level + upright == on, "levels {level} and uprights {upright} make the whole grid {on}");
    }

    #[test]
    fn a_background_can_fade_to_a_second_colour() {
        let mut c = chart();
        let foot = Color::hex(0x102030);
        let has = |c: &mut Chart| c.render(1_800_000_000_000).colors.iter().any(|v| v[..3] == [foot.r, foot.g, foot.b]);
        assert!(!has(&mut c));
        c.set_styles("chart/gradient=#102030,1");
        assert!(has(&mut c));
        c.set_styles("chart/gradient=#102030,1,1");
        assert!(!has(&mut c), "switched off");
    }

    #[test]
    fn candles_take_a_body_borders_and_wicks_each_with_colours_of_their_own() {
        let mut c = chart();
        c.set_studies("");
        let has = |c: &mut Chart, color: Color| c.render(1_800_000_000_000).colors.iter().any(|v| v[..3] == [color.r, color.g, color.b]);
        let count = |c: &mut Chart| c.render(1_800_000_000_000).vertex_count();
        let plain = count(&mut c);
        let (wick, border) = (Color::hex(0x00ff00), Color::hex(0x0000ff));
        assert!(!has(&mut c, wick) && !has(&mut c, border));
        c.set_styles("price/wickUp=#00ff00,1;price/wickDown=#00ff00,1");
        assert!(has(&mut c, wick), "wicks in their own colour");
        c.set_styles("price/borderUp=#0000ff,1;price/borderDown=#0000ff,1");
        assert!(has(&mut c, border) && count(&mut c) > plain, "borders round every body");
        c.set_styles("price/body=,1,1");
        assert!(count(&mut c) < plain, "no bodies");
        // Against the bar before: one that opens above the last close and falls, but not below it, is up.
        let mut d = Chart::new(ChartTimeframe::H1);
        d.resize(400.0, 300.0, 1.0);
        let bar = |i: i64, open: f64, close: f64| Candle { open_time: 1_700_000_000_000 + i * 3_600_000, open, high: open.max(close) + 1.0, low: open.min(close) - 1.0, close, volume: 1.0, quote_volume: None, taker_buy: None };
        d.set_candles(vec![bar(0, 99.0, 100.0), bar(1, 110.0, 105.0)]);
        d.set_studies("");
        d.set_styles("price/body=,1,1");
        let theme = Theme::default();
        let bodies = |d: &mut Chart, color: Color| d.render(1_800_000_000_000).colors.iter().copied().filter(|v| v[..3] == [color.r, color.g, color.b]).count();
        d.set_styles("");
        let (up_own, down_own) = (bodies(&mut d, theme.bull), bodies(&mut d, theme.bear));
        d.set_styles("price/prev=1");
        let (up_prev, down_prev) = (bodies(&mut d, theme.bull), bodies(&mut d, theme.bear));
        assert!(up_prev > up_own && down_prev < down_own, "the falling bar is up against the close before it");
    }

    #[test]
    fn a_line_chart_draws_the_closes_in_place_of_the_candles() {
        let mut c = chart();
        c.set_studies("");
        let blue = Color::hex(0x2962ff);
        let has = |frame: &Frame, color: Color| frame.colors.iter().any(|v| v[..3] == [color.r, color.g, color.b]);
        let (candles, blue_before) = {
            let f = c.render(1_800_000_000_000);
            (f.vertex_count(), has(f, blue))
        };
        assert!(!blue_before);
        c.set_styles("price/line=,2");
        let f = c.render(1_800_000_000_000);
        assert!(has(f, blue), "the line, in its own colour");
        assert!(f.vertex_count() < candles, "no bodies and wicks");
        c.set_styles("price/line=#ff0000,3");
        assert!(has(c.render(1_800_000_000_000), Color::hex(0xff0000)));
        c.set_styles("");
        assert_eq!(c.render(1_800_000_000_000).vertex_count(), candles, "candles again");
    }

    #[test]
    fn the_bars_to_come_that_are_stepped_over_begin_nothing() {
        for raw in ["1s", "1m", "7m", "15m", "3h", "4h", "1d", "3d", "1w", "1M"] {
            let tf = ChartTimeframe::parse(raw).unwrap();
            for (offset, least) in [0, 7 * HOUR, 11 * HOUR / 2, -10 * HOUR].into_iter().flat_map(|o| [1_000, HOUR, DAY].map(|l| (o, l))) {
                let (mut t, mut i, mut jumps) = (tf.end(1_790_000_000_000 / DAY * DAY), 0, 0);
                while i < 400 {
                    let idle = idle_bars(tf, t, offset, least);
                    for step in 0..idle {
                        let next = tf.end(t);
                        assert_eq!((t + offset).div_euclid(least), (next + offset).div_euclid(least), "{raw} {offset} {least}, bar {step} of {idle}");
                        assert_eq!(next, t + bar_span(tf));
                        t = next;
                    }
                    (t, i, jumps) = (tf.end(t), i + idle + 1, jumps + 1);
                }
                assert!(raw != "1m" || least != DAY || jumps < 6, "{jumps} steps for 400 minutes");
            }
        }
    }

    #[test]
    fn a_step_line_holds_each_close_across_its_own_bar() {
        let mut c = chart();
        c.set_studies("");
        c.set_hidden("ribbon,volume");
        c.set_smooth_lines(true);
        c.set_styles("price/line=#ff0000,2,,3");
        let points = c.render(1_800_000_000_000).points.clone();
        let level = |i: usize| c.panes[0].scale.y(c.bar(i).unwrap().close) as f32;
        let newest = c.total_bars() - 1;
        // The last bar's level: from its slot's left edge to its right, on whole pixels.
        let held: Vec<_> = points.iter().filter(|p| p[1] < GAP).collect();
        let [.., p, q] = held[..] else { panic!("no line") };
        assert_eq!(p[1], q[1], "level");
        assert!((p[1] - level(newest)).abs() <= 1.0 && p[1].fract() == 0.0, "at its close, on a whole pixel: {p:?}");
        assert!((q[0] - p[0] - c.time.bar_spacing as f32).abs() <= 1.0, "as wide as the bar");
        assert!((p[0] + q[0]) / 2.0 - c.time.x(newest as f64) as f32 <= 1.0, "and about its middle");
        // Every riser is upright, every tread level.
        assert!(held.windows(2).all(|w| w[0][0] == w[1][0] || w[0][1] == w[1][1]));
    }

    #[test]
    fn an_area_chart_shades_the_ground_under_its_line() {
        let mut c = chart();
        c.set_studies("");
        c.set_hidden("ribbon,volume");
        let red = |c: &mut Chart| {
            let f = c.render(1_800_000_000_000);
            f.colors.iter().zip(f.positions.chunks_exact(2)).filter(|(v, _)| v[..3] == [255, 0, 0]).map(|(v, p)| (v[3], p[1])).collect::<Vec<_>>()
        };
        for smooth in [true, false] {
            c.set_smooth_lines(smooth);
            c.set_styles("price/line=#ff0000,2");
            assert!(red(&mut c).iter().all(|(a, _)| *a == 255), "a line alone");
            c.set_styles("price/line=#ff0000,2,,5");
            let foot = c.panes[0].plot.bottom();
            let shade: Vec<_> = red(&mut c).into_iter().filter(|(a, _)| *a < 255).collect();
            assert!(shade.iter().any(|(_, y)| (*y - foot).abs() < 0.01), "down to the foot of the pane");
            assert!(shade.iter().all(|(_, y)| y.is_finite() && *y <= foot + 0.01));
            let kinds: std::collections::BTreeSet<u8> = shade.iter().map(|(a, _)| *a).collect();
            assert_eq!(kinds.len() > 1, smooth, "fading on the graphics chip, one shade on a 2D canvas");
        }
        // On a scale upside down zero is overhead.
        c.invert_scale = true;
        c.touch();
        assert!(red(&mut c).iter().any(|(a, y)| *a < 255 && y.abs() < 0.01), "up to the top of an inverted one");
    }

    #[test]
    fn an_indicators_line_can_be_a_step_line_or_an_area() {
        let mut c = chart();
        c.set_hidden("ribbon,volume");
        c.set_studies("ema:20,macd:12:26:9");
        c.set_smooth_lines(true);
        let shaded = |c: &mut Chart| c.render(1_800_000_000_000).colors.iter().filter(|v| v[..3] == [1, 2, 3] && v[3] < 255).count();
        c.set_styles("ema:20/ema=#010203,1");
        assert_eq!(shaded(&mut c), 0);
        c.set_styles("ema:20/ema=#010203,1,,5");
        assert!(shaded(&mut c) > 100, "an average shaded to the foot");
        c.set_styles("macd:12:26:9/macd=#010203,1,,5");
        let zero = c.panes.iter().find(|p| p.group != Group::Price).map(|p| p.scale.y(0.0) as f32).unwrap();
        let f = c.render(1_800_000_000_000);
        let ys: Vec<f32> = f.colors.iter().zip(f.positions.chunks_exact(2)).filter(|(v, _)| v[..3] == [1, 2, 3] && v[3] < 255).map(|(_, p)| p[1]).collect();
        assert!(ys.iter().any(|y| *y < zero - 1.0) && ys.iter().any(|y| *y > zero + 1.0), "shaded to zero from both its sides");
        // Each piece on one side of zero alone: none twisted across it.
        assert!(ys.chunks_exact(6).all(|q| q.iter().all(|y| *y <= zero + 0.01) || q.iter().all(|y| *y >= zero - 0.01)));
        c.set_styles("ema:20/ema=#010203,1,,3");
        let f = c.render(1_800_000_000_000);
        let batch = f.batches.iter().find(|b| b.line.is_some_and(|(_, c)| c == Color::hex(0x010203))).unwrap();
        let points = &f.points[batch.first as usize..][..batch.count as usize];
        assert!(points.windows(2).all(|w| w[0][1] >= GAP || w[1][1] >= GAP || w[0][0] == w[1][0] || w[0][1] == w[1][1]), "steps");
    }

    /// Bars that trade 10 each but for some at 15, 40 and 0.
    fn uneven(n: usize) -> Vec<Candle> {
        let mut bars = candles(n);
        for (i, b) in bars.iter_mut().enumerate() {
            b.volume = [10.0, 10.0, 15.0, 10.0, 10.0, 40.0, 10.0, 0.0][i % 8];
        }
        bars
    }

    fn widths(c: &Chart) -> Vec<f64> {
        c.time.warp.windows(2).map(|w| w[1].1 - w[0].1).collect()
    }

    #[test]
    fn a_volume_candle_is_as_wide_as_it_traded_against_those_before() {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(800.0, 400.0, 1.0);
        c.set_candles(uneven(400));
        c.set_studies("");
        c.set_hidden("ribbon,volume");
        c.render(1_800_000_000_000);
        assert!(c.time.warp.is_empty(), "candles all as wide, as ever");
        c.time.bar_spacing = 20.0;
        c.set_styles("price/volume=1");
        c.render(1_800_000_000_000);
        let wide = widths(&c);
        assert_eq!(wide.len(), 400);
        let near = |a: f64, b: f64| (a - b).abs() < 1e-9;
        assert!(wide.iter().all(|w| *w > 1.0 - 1e-9 && *w < WIDEST + 1e-9));
        assert!(near(wide[397], WIDEST) && near(wide[399], 1.0), "four times the usual, and nothing at all");
        assert!(wide[394] > 1.05 && wide[394] < 1.3, "a little over it: {}", wide[394]);
        // Bars touch nowhere: what is between two is the same whatever their widths.
        let (body, _) = candle_widths(20.0, 1.0);
        let edge = |i: usize, side: f64| c.time.x(i as f64) + side * f64::from(body + c.wider_by(i, 1.0)) / 2.0;
        for i in 380..398 {
            let gap = edge(i + 1, -1.0) - edge(i, 1.0);
            assert!((2.0..=8.0).contains(&gap), "{gap} after bar {i}");
        }
        c.set_styles("");
        c.render(1_800_000_000_000);
        assert!(c.time.warp.is_empty(), "candles again");
    }

    #[test]
    fn volume_candles_widths_kept_up_are_those_worked_out_whole() {
        let all = uneven(500);
        let whole = |bars: &[Candle], live: Option<LiveBar>| {
            let mut c = Chart::new(ChartTimeframe::H1);
            c.resize(800.0, 400.0, 1.0);
            c.set_styles("price/volume=1");
            c.set_candles(bars.to_vec());
            c.set_live(live);
            c.render(1_800_000_000_000);
            widths(&c)
        };
        let close = |a: &[f64], b: &[f64]| a.len() == b.len() && a.iter().zip(b).all(|(x, y)| (x - y).abs() < 1e-6);
        let live = |i: usize, volume: f64| Some(LiveBar { open_time: all[i].open_time, open: all[i].open, high: all[i].high, low: all[i].low, close: all[i].close, volume, closed: false });
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(800.0, 400.0, 1.0);
        c.set_styles("price/volume=1");
        c.set_candles(all[100..400].to_vec());
        for i in 400..420 {
            for volume in [1.0, 12.0, 33.0] {
                c.set_live(live(i, volume));
                c.render(1_800_000_000_000);
                assert!(close(&widths(&c), &whole(&all[100..i], live(i, volume))), "bar {i} forming at {volume}");
            }
            c.set_candles(all[100..=i].to_vec());
            c.render(1_800_000_000_000);
            assert!(close(&widths(&c), &whole(&all[100..=i], None)), "bar {i} closed");
        }
        // Older bars in front, and the window slid on past the first.
        for from in [0, 37] {
            c.set_candles(all[from..=419].to_vec());
            c.render(1_800_000_000_000);
            assert!(close(&widths(&c), &whole(&all[from..=419], None)), "from bar {from}");
        }
        // As profiles for a while, whose own widths are left behind.
        c.set_tpo("1d");
        c.render(1_800_000_000_000);
        assert!(c.tpo_profiles.is_some());
        c.set_tpo("");
        c.render(1_800_000_000_000);
        assert!(close(&widths(&c), &whole(&all[37..=419], None)), "after profiles");
    }

    #[test]
    fn volume_candles_stand_still_as_the_last_grows_and_keep_their_place() {
        let bars = uneven(400);
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(800.0, 400.0, 1.0);
        c.set_styles("price/volume=1");
        c.set_candles(bars[..399].to_vec());
        let live = |volume: f64| Some(LiveBar { open_time: bars[399].open_time, open: 1.0, high: 2.0, low: 1.0, close: 2.0, volume, closed: false });
        c.set_live(live(1.0));
        c.render(1_800_000_000_000);
        let end = c.time.edge_x(400.0);
        c.set_live(live(100.0));
        c.render(1_800_000_000_000);
        assert!((c.time.edge_x(400.0) - end).abs() < 1e-6, "the room after the last bar stays");
        // Scrolled back, nothing on screen moves for it.
        c.time.pan(1500.0);
        c.render(1_800_000_000_000);
        let (at, room) = (c.time.x(250.0), c.right_room());
        c.set_live(live(3.0));
        c.render(1_800_000_000_000);
        assert!((c.time.x(250.0) - at).abs() < 1e-6);
        // How far back is told in bars, and taken so.
        assert!((c.time.visible().1 - (399.5 + room)).abs() < 1e-6, "{room}");
        let spacing = c.time.bar_spacing;
        c.set_view(spacing, room);
        assert!((c.time.x(250.0) - at).abs() < 1e-6, "back at the same place");
        let edge = c.edge_time().unwrap();
        c.time.pan(-300.0);
        c.set_edge_time(edge);
        assert!((c.time.x(250.0) - at).abs() < 0.01, "and by the time at its edge");
    }

    #[test]
    fn volume_candles_far_out_leave_no_gap_between_columns() {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(800.0, 400.0, 1.0);
        c.set_candles(uneven(40_000));
        c.set_studies("");
        c.set_styles("price/volume=1;chart/minSpacing=0.01");
        c.render(1_800_000_000_000);
        // None round: a bar on the very edge of a pixel is on either side of it, as plain candles are.
        for spacing in [0.47, 0.41, 0.33, 0.27, 0.23, 0.171, 0.117, 0.053, 0.031, 0.0217] {
            c.time.bar_spacing = spacing;
            c.render(1_800_000_000_000);
            let (i0, i1) = c.visible_indices(1.0);
            let at: Vec<i32> = c.columns(i0, i1, 1.0).map(|(.., x)| (x + 0.5).floor() as i32).filter(|x| *x >= 0).collect();
            assert!(at.len() > 600 && at.windows(2).all(|w| w[1] - w[0] <= 1), "at {spacing} a bar");
        }
    }

    #[test]
    fn empty_chart_says_so() {
        let mut c = Chart::new(ChartTimeframe::D1);
        c.resize(800.0, 400.0, 2.0);
        c.set_message(Some("no data".into()));
        let frame = c.render(0);
        assert_eq!(frame.texts.len(), 1);
        assert_eq!(frame.texts[0].text, "no data");
    }

    #[test]
    fn a_chart_draws_candles_axes_and_badges() {
        let mut c = chart();
        let frame = c.render(1_800_000_000_000);
        assert!(frame.vertex_count() > 150 * 6, "candles, wicks and volume");
        assert!(frame.texts.iter().any(|t| t.text.contains(':')), "time labels");
        assert!(frame.positions.iter().all(|v| v.is_finite()));
        assert_eq!(frame.colors.len() * 2, frame.positions.len());
        let legend = c.legend();
        assert_eq!(legend.index, Some(499));
        assert!(legend.ohlc.starts_with('O'));
    }

    #[test]
    fn wheel_zoom_holds_the_newest_bar_or_else_the_bar_under_the_pointer() {
        let mut c = chart();
        let newest = (c.time.bars - 1) as f64;
        let x = c.time.x(newest);
        assert!(c.wheel(400.0, 200.0, 0.0, 240.0, false));
        assert!((c.time.x(newest) - x).abs() < 1e-6, "zooming out keeps the newest bar where it was");

        let (before, spacing) = (c.time.logical(400.0), c.time.bar_spacing);
        let (scale, auto) = (c.panes[0].scale, c.auto_scale());
        assert!(c.wheel(400.0, 200.0, 0.0, -120.0, true));
        assert!((c.time.logical(400.0) - before).abs() < 1e-6, "pinned, the bar under the pointer stays");
        assert!((c.time.x(newest) - x).abs() > 1.0);
        // And the prices zoom with it, about the pointer, as a picture would.
        let now = c.panes[0].scale;
        assert!((now.price(200.0) - scale.price(200.0)).abs() < 1e-6, "the price under the pointer stays");
        let (stretch, squeeze) = (c.time.bar_spacing / spacing, (scale.range.1 - scale.range.0) / (now.range.1 - now.range.0));
        assert!(auto && !c.auto_scale() && (stretch - squeeze).abs() < 1e-9, "{stretch} against {squeeze}");
        c.render(1_800_000_000_000);
        assert_eq!(c.panes[0].scale.range, now.range, "kept once drawn");

        c.time.pan(100.0 * c.time.bar_spacing);
        assert!(c.time.right_offset < 0.0);
        let before = c.time.logical(400.0);
        assert!(c.wheel(400.0, 200.0, 0.0, -120.0, false));
        assert!((c.time.logical(400.0) - before).abs() < 1e-6);
    }

    #[test]
    fn zooming_in_goes_on_until_two_bars_fill_the_plot() {
        let mut c = chart();
        let newest = (c.time.bars - 1) as f64;
        let x = c.time.x(newest);
        for _ in 0..40 {
            c.wheel(300.0, 200.0, 0.0, -240.0, false);
            c.render(1_800_000_000_000);
        }
        assert!((c.time.bar_spacing - c.time.max_spacing()).abs() < 1e-6);
        assert!(c.time.bar_spacing > 400.0, "well past the old 80px stop");
        assert!((c.time.x(newest) - x).abs() < 1e-3, "the newest bar holds still");
    }

    #[test]
    fn dragging_the_dates_left_stretches_the_bars_and_right_squeezes_them() {
        let mut c = chart();
        let y = c.time_axis_top() + TIME_AXIS_HEIGHT / 2.0;
        let x = c.plot_width() / 2.0;
        let before = c.time.bar_spacing;

        c.pointer_down(x, y, 0);
        c.pointer_move(x - 60.0, y);
        c.pointer_up(x - 60.0, y);
        let stretched = c.time.bar_spacing;
        assert!(stretched > before, "left: bars wider, {before} to {stretched}");

        c.pointer_down(x, y, 0);
        c.pointer_move(x + 120.0, y);
        c.pointer_up(x + 120.0, y);
        assert!(c.time.bar_spacing < stretched, "right: bars narrower");
    }

    #[test]
    fn wheel_on_the_price_axis_zooms_price_without_a_limit() {
        let mut c = chart();
        let (lo, hi) = c.panes[0].scale.range;
        let axis_x = c.plot_width() + 10.0;
        for _ in 0..40 {
            assert!(c.wheel(axis_x, 200.0, 0.0, -240.0, false));
            c.render(1_800_000_000_000);
        }
        let (a, b) = c.panes[0].scale.range;
        assert!((b - a) < (hi - lo) * 0.01, "scrolled in to under a hundredth of the range");
        assert!(!c.auto_scale());
        for _ in 0..80 {
            c.wheel(axis_x, 200.0, 0.0, 240.0, false);
            c.render(1_800_000_000_000);
        }
        let (a, b) = c.panes[0].scale.range;
        assert!((b - a) > (hi - lo) * 10.0, "and out past ten times it");
    }

    #[test]
    fn a_two_cent_coins_macd_zooms_and_reads_in_its_own_size() {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1000.0, 600.0, 1.0);
        let tiny = candles(500).into_iter().map(|k| Candle { open: k.open / 4000.0, high: k.high / 4000.0, low: k.low / 4000.0, close: k.close / 4000.0, ..k }).collect();
        c.set_candles(tiny);
        c.set_studies("macd");
        c.render(1_800_000_000_000);
        let pane = c.panes.iter().position(|p| p.group == Group::Macd).expect("a MACD pane");
        let (lo, hi) = c.panes[pane].scale.range;
        assert!(hi - lo < 0.01, "fitted to the MACD, span {}", hi - lo);
        let x = c.plot_width() + 10.0;
        let y = c.panes[pane].plot.y + c.panes[pane].plot.h / 2.0;
        assert!(c.wheel(x, y, 0.0, 240.0, false));
        c.render(1_800_000_000_000);
        let (a, b) = c.panes[pane].scale.range;
        assert!(b - a < (hi - lo) * 2.0, "one notch out, not a jump to a 0.04 floor: {} to {}", hi - lo, b - a);
        let values = c.legend().values;
        let (_, v) = values.iter().find(|(id, _)| id == "macd:12:26:9:macd").expect("a MACD value");
        assert!(v != "0.00" && v != "-0.00" && v != "—", "a value with figures, got {v}");
    }

    #[test]
    fn price_zoom_stops_before_the_axis_loses_precision() {
        let mut c = chart();
        let axis_x = c.plot_width() + 10.0;
        for _ in 0..2000 {
            c.wheel(axis_x, 200.0, 0.0, -2400.0, false);
        }
        let texts = c.render(1_800_000_000_000).texts.clone();
        let (price, plot_w) = (c.panes[0], c.plot_width());
        let (lo, hi) = price.scale.range;
        let unit = 10f64.powi(-(c.precision() as i32));
        assert!(hi - lo >= unit * 4.0 * (1.0 - 1e-9), "span {} below four price steps", hi - lo);
        let labels = texts.iter().filter(|t| t.x > plot_w && t.y > price.plot.y && t.y < price.plot.bottom()).count();
        assert!(labels >= 3, "price labels still drawn, found {labels}");
        assert!(c.frame.positions.iter().all(|v| v.is_finite()));

        for _ in 0..2000 {
            c.wheel(axis_x, 200.0, 0.0, 2400.0, false);
        }
        c.render(1_800_000_000_000);
        let (lo, hi) = c.panes[0].scale.range;
        assert!(lo.is_finite() && hi.is_finite() && hi > lo);
        assert!(c.frame.positions.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn intraday_times_are_written_in_the_readers_time_zone() {
        let mut c = chart();
        let newest = c.time.bars - 1;
        let bar = c.candles()[newest].open_time;
        let x = c.time.x(newest as f64) as f32;

        c.set_utc_offset(7 * 60);
        c.pointer_move(x, 200.0);
        let shifted = ticks::crosshair_label(bar + 7 * HOUR, Some(HOUR), false);
        assert!(c.render(1_800_000_000_000).texts.iter().any(|t| t.text == shifted), "the crosshair reads {shifted} in UTC+7");

        // A day is the exchange's UTC day wherever it is read.
        c.set_timeframe(ChartTimeframe::D1);
        assert_eq!(c.shown_time(bar), bar);
    }

    #[test]
    fn the_crosshair_follows_the_pointer_past_the_newest_bar() {
        let mut c = chart();
        let newest = c.time.bars - 1;
        let px = (c.time.x(newest as f64) + 2.0 * c.time.bar_spacing) as f32;
        c.pointer_move(px, 200.0);
        assert_eq!(c.slot_at(px), Some(newest as i64 + 2));
        let projected = c.candles().last().unwrap().open_time + 2 * HOUR;
        assert_eq!(c.slot_time(newest as i64 + 2), Some(projected));
        let label = ticks::crosshair_label(projected, Some(HOUR), false);
        assert!(c.render(1_800_000_000_000).texts.iter().any(|t| t.text == label), "the time label shows the projected slot");
        assert_eq!(c.legend().index, Some(newest), "the legend keeps the newest bar");
    }

    #[test]
    fn the_marks_are_numbered_as_the_page_sends_them() {
        let page = include_str!("../../../web/src/lib/mark-order.ts");
        let line = page.lines().find(|l| l.starts_with("export const MARK_ORDER")).expect("MARK_ORDER");
        let list = &line[line.find("= [").map(|i| i + 3).unwrap_or(0)..line.rfind(']').unwrap_or(0)];
        let names: Vec<&str> = list.split(',').map(|s| s.trim().trim_matches('\'')).collect();
        assert_eq!(names, MARK_NAMES);
    }

    #[test]
    fn the_price_axis_has_a_label_every_thirty_to_sixty_pixels_and_none_on_an_overlay() {
        let mut c = chart();
        let labels = |c: &mut Chart| {
            let plot_w = c.plot_width();
            let price = c.panes[0].plot;
            let frame = c.render(1_800_000_000_000);
            // Tick labels are in the theme's text colour; a badge's, in one that reads on its box.
            let text = Theme::default().text;
            let mut ys: Vec<f32> = frame.texts.iter().filter(|t| (t.x - (plot_w + 6.0)).abs() < 0.5 && t.color == text && t.y < price.bottom()).map(|t| t.y).collect();
            ys.sort_by(f32::total_cmp);
            ys
        };
        let ys = labels(&mut c);
        assert!(ys.len() >= 8, "{ys:?}");
        let gaps: Vec<f32> = ys.windows(2).map(|w| w[1] - w[0]).collect();
        assert!(gaps.iter().all(|g| *g >= 29.0), "{gaps:?}");
        assert!(gaps.iter().filter(|g| **g > 61.0).count() <= 2, "only where a badge took one out: {gaps:?}");
        let n = c.candles().len();
        let values: Vec<f64> = (0..n).map(|i| i as f64).collect();
        c.set_formula("fx-a", "Perp", "pane\t1\noverlay\t30\t5\nplot\tline\t-\t15\t0\t0\t0\tBybit\n", &values, false);
        c.render(1_800_000_000_000);
        let band = c.panes.iter().find(|p| p.over).copied().expect("the overlay");
        assert!(labels(&mut c).iter().all(|y| *y < band.plot.y), "no price written beside the overlay");
    }

    #[test]
    fn two_overlays_stack_up_from_the_foot() {
        let mut c = chart();
        let n = c.candles().len();
        let stacked = { c.render(1_800_000_000_000); c.panes.len() };
        let values: Vec<f64> = (0..n).map(|i| i as f64).collect();
        c.set_formula("fx-a", "Perp", "pane\t1\noverlay\t30\t5\nplot\tline\t-\t15\t0\t0\t0\tBybit\n", &values, false);
        c.set_formula("fx-b", "Spot", "pane\t1\noverlay\t20\t10\nplot\tline\t-\t15\t0\t0\t0\tBybit\n", &values, false);
        c.render(1_800_000_000_000);
        let (price, first, second) = (c.panes[0], c.panes[stacked], c.panes[stacked + 1]);
        assert!(first.over && second.over && first.group != second.group);
        assert!((first.plot.bottom() - price.plot.bottom()).abs() < 0.5 && (second.plot.bottom() - first.plot.y).abs() < 0.5, "the second on top of the first");
        assert!((price.scale.margins.1 - 0.6).abs() < 1e-6, "both, and the wider gap: {}", price.scale.margins.1);
        // Taller together than the pane holds: shortened alike.
        c.set_formula("fx-b", "Spot", "pane\t1\noverlay\t80\t10\nplot\tline\t-\t15\t0\t0\t0\tBybit\n", &values, false);
        c.render(1_800_000_000_000);
        assert!(c.panes[stacked + 1].plot.y > c.panes[0].plot.y + c.panes[0].plot.h * 0.1, "never past the top");
    }

    #[test]
    fn an_overlay_lies_along_the_candles_foot_the_candles_kept_above_it() {
        let mut c = chart();
        let n = c.candles().len();
        let stacked = { c.render(1_800_000_000_000); c.panes.len() };
        // Two lines named after exchanges, a big dollar figure each.
        let mut values: Vec<f64> = (0..n).map(|i| -4.2e8 + i as f64).collect();
        values.extend((0..n).map(|i| 1.3e8 - i as f64));
        let meta = "pane\t1\noverlay\t30\t5\nplot\tline\t-\t15\t0\t0\t0\tBinance\nplot\tline\t-\t15\t0\t0\t0\tTotal\n";
        c.set_formula("fx-tradoor.cvdaggregated", "CVD Aggregated", meta, &values, false);
        c.set_styles("fx-tradoor.cvdaggregated/values=1");
        let frame = c.render(1_800_000_000_000);
        let (texts, icons) = (frame.texts.iter().map(|t| t.text.clone()).collect::<Vec<_>>(), frame.icons.iter().map(|i| i.mark).collect::<Vec<_>>());
        assert_eq!(c.panes.len(), stacked + 1);
        let (price, band) = (c.panes[0], c.panes[stacked]);
        assert!(band.over && band.group == Group::Formula(0));
        assert!((band.plot.bottom() - price.plot.bottom()).abs() < 0.5 && (band.plot.h - price.plot.h * 0.3).abs() < 0.5, "the foot of the candle pane, 30% of it");
        assert!(price.scale.margins.1 >= 0.35 - 1e-9, "the candles keep above it and the 5% gap");
        let (i0, i1) = c.visible_indices(0.0);
        let lowest = c.candles()[i0..=i1.min(n - 1)].iter().map(|k| k.low).fold(f64::INFINITY, f64::min);
        assert!((price.scale.y(lowest) as f32) < band.plot.y, "no candle reaches into it");
        assert_eq!(c.pane_at(band.plot.y + 2.0), Some(0), "the pointer over it is on the candles");
        assert!(texts.iter().any(|t| t == "-420.0M") && texts.iter().any(|t| t.ends_with('M') && t.starts_with("130")), "K, M and B: {texts:?}");
        assert_eq!(icons, [0], "Binance's mark on its badge, none on the total's");
        // Sent to a pane of its own, it stacks again.
        c.set_formula("fx-tradoor.cvdaggregated", "CVD Aggregated", "pane\t1\nplot\tline\t-\t15\t0\t0\t0\tBinance\nplot\tline\t-\t15\t0\t0\t0\tTotal\n", &values, false);
        c.render(1_800_000_000_000);
        assert!(c.panes.iter().all(|p| !p.over) && c.panes.len() == stacked + 1);
    }

    #[test]
    fn a_formulas_line_moved_either_way_takes_its_colours_along() {
        let mut c = chart();
        let n = c.candles().len();
        let values: Vec<f64> = (0..n).map(|i| i as f64).chain((0..n).map(|i| 10.0 + i as f64)).collect();
        c.set_formula("fx-k", "Mine", "pane\t1\nplot\tline\t-\t15\t0\t2\t1\tOn\n", &values, false);
        let line = &c.formulas[0].lines[0];
        assert_eq!((line.values.len(), &line.values[..3]), (n + 2, &[None, None, Some(0.0)][..]));
        assert_eq!(line.bar_rgba.as_deref().map(|b| (b.len(), &b[..3])), Some((n + 2, &[0, 0, 10][..])));
        c.set_formula("fx-k", "Mine", "pane\t1\nplot\tline\t-\t15\t0\t-2\t1\tBack\n", &values, false);
        let line = &c.formulas[0].lines[0];
        assert_eq!((line.values.len(), line.values[0], &line.values[n - 2..]), (n, Some(2.0), &[None, None][..]));
        assert_eq!(line.bar_rgba.as_deref().map(|b| (b.len(), b[0], &b[n - 2..])), Some((n, 12, &[0, 0][..])));
    }

    #[test]
    fn a_formulas_candles_and_bars_draw_in_its_pane_in_the_colours_it_gives() {
        let mut c = chart();
        let n = c.candles().len();
        let (green, gray) = (0x26a6_9aff_u32, 0x7878_78ff_u32);
        let mut values = Vec::new();
        for shift in [0.0, 10.0, -10.0, 5.0] {
            values.extend((0..n).map(|i| if i == 2 { f64::NAN } else { 100.0 + i as f64 + shift }));
        }
        // Bodies: none on bar 4, green on the rest; wicks gray.
        values.extend((0..n).map(|i| if i == 4 { 0.0 } else { f64::from(green) }));
        values.extend(vec![f64::from(gray); n]);
        c.set_formula("fx-k", "Mine", "pane\t1\ncandles\t0\t1\t1\t0\tShifted\n", &values, false);
        let study = c.formulas.iter().find(|s| s.id == "fx-k").expect("kept");
        assert_eq!(study.candles.len(), n);
        assert_eq!(study.candles[1], Some([101.0, 111.0, 91.0, 106.0]));
        assert_eq!(study.candles[2], None, "a value missing: no candle");
        assert_eq!((study.lines.len(), study.lines[0].label.as_str(), study.lines[0].style, study.lines[0].values[1]), (1, "Shifted", LineStyle::None, Some(106.0)));
        let art = study.art.as_ref().expect("its colours");
        assert!(!art.ohlc && art.candle_colors[4] == 0 && art.wick_colors[0] == gray && art.border_colors.is_empty());
        let candles = c.render(1_800_000_000_000).positions.len();
        c.set_formula("fx-k", "Mine", "pane\t1\ncandles\t1\t0\t0\t0\tBars\n", &values[..4 * n], false);
        assert!(c.formulas[0].art.as_ref().is_some_and(|a| a.ohlc));
        let bars = c.render(1_800_000_000_000).positions.len();
        // upcolor and downcolor are the theme's, on the bar and on its value alike.
        for (ink, theirs) in [(1.0, c.theme.study_up), (2.0, c.theme.study_down)] {
            let mut own = values[..4 * n].to_vec();
            own.extend(vec![ink; n]);
            c.set_formula("fx-k", "Mine", "pane\t1\ncandles\t0\t1\t0\t0\tLean\n", &own, false);
            let (drawn, (i0, i1)) = (inked(&mut c, theirs), c.visible_indices(0.0));
            assert!(drawn >= 4 * (i1.min(n - 1) - i0), "each body in view in it: {drawn}, {i0} to {i1} of {n}");
            let meta = c.studies_meta();
            assert_eq!(meta.iter().find(|m| m.id == "fx-k").expect("listed").lines[0].2, theirs);
        }
        c.set_formula("fx-k", "Mine", "pane\t1\nplot\tline\t0\t15\t0\t0\t0\tNone\n", &values[..n], false);
        let none = c.render(1_800_000_000_000).positions.len();
        assert!(candles > none && bars > none, "{candles} and {bars} against {none}");
    }

    #[test]
    fn a_formula_keeps_a_style_for_each_line_fill_and_mark_it_may_draw() {
        let mut c = chart();
        let n = c.candles().len();
        // As many as a script may draw: 32 lines and its candles, 16 fills, the last between lines 31 and 32, and 16 marks.
        let (mut meta, mut values) = (String::from("pane\t1\n"), Vec::new());
        for k in 0..32 {
            meta += &format!("plot\tline\t-\t15\t0\t0\t0\tLine {k}\n");
            values.extend((0..n).map(|i| (i + k) as f64));
        }
        meta += "candles\t0\t0\t0\t0\tCandles\n";
        values.extend((0..4 * n).map(|i| 100.0 + (i % n) as f64));
        for k in 0..16 {
            meta += &format!("fill\t{}\t{}\t0\n", 2 * k, 2 * k + 1);
        }
        // The first mark hits on every bar; the others keep their own styles all the same.
        for k in 0..16 {
            meta += &format!("mark\t1\t0\tMark {k}\n");
            values.extend((0..n).map(|i| if k == 0 || i == k { 1.0 } else { 0.0 }));
        }
        c.set_formula("fx-many", "Many", &meta, &values, false);
        let study = c.formulas.iter().find(|s| s.id == "fx-many").expect("kept");
        let distinct = |keys: Vec<&str>| keys.into_iter().collect::<std::collections::HashSet<_>>().len();
        assert_eq!((study.lines.len(), distinct(study.lines.iter().map(|l| l.key).collect())), (33, 33), "a style each, the candles' close too");
        assert_eq!(study.fills.len(), 16, "a fill between lines past the 16th is drawn");
        assert_eq!((study.fills[15].upper, study.fills[15].lower), ("p30", "p31"));
        assert_eq!(distinct(study.fills.iter().map(|f| f.key).collect()), 16);
        let mark = |text: &str| study.markers.iter().find(|m| m.text == text).map(|m| m.plot);
        assert_eq!((mark("Mark 0"), mark("Mark 1"), mark("Mark 15")), (Some("m0"), Some("m1"), Some("m15")));
    }

    #[test]
    fn a_formula_draws_the_charts_own_drawing_tools() {
        let mut c = chart();
        let n = c.candles().len() as f64;
        let (fib, text, vprofile) = ("fib", "text", "vprofile");
        // A fib between two bars, a text from the right edge, a volume profile over the last bars.
        let meta = format!(
            "pane\t0\ndrawing\t{fib}\t2\t0\t0\t1\t\tlevels=0,1|0.5,1|1,1;showLevels=1\ndrawing\t{text}\t1\t0\t0\t0\tHello edge\t\ndrawing\t{vprofile}\t2\t0\t0\t0\t\trows=12\n"
        );
        let values = [n - 40.0, 90.0, n - 10.0, 110.0, RIGHT_EDGE - 5.0, 100.0, n - 30.0, 120.0, n - 1.0, 80.0];
        c.set_formula("fx-draw:1", "Drawn", &meta, &values, false);
        let art = c.formulas.iter().find(|s| s.id == "fx-draw:1").and_then(|s| s.art.as_ref()).expect("its drawings");
        assert_eq!(art.drawings.len(), 3);
        assert_eq!((art.drawings[0].points.len(), art.drawings[0].style, art.drawings[0].options.as_str()), (2, 1, "levels=0,1|0.5,1|1,1;showLevels=1"));
        let shape = c.script_drawing(&art.drawings[0], &c.panes[0]).expect("a fib");
        assert_eq!((shape.kind, shape.style.dash, shape.style.levels.as_ref().map(Vec::len)), (DrawingKind::Fib, Dash::Dashed, Some(3)));
        c.render(1_800_000_000_000);
        let width = c.time.width as f32;
        let frame = c.render(1_800_000_000_000);
        let hello = frame.texts.iter().find(|t| t.text == "Hello edge").expect("the text drawn");
        assert!(hello.x > width - 200.0, "from the right edge: {} of {width}", hello.x);
    }

    /// A frame's triangles in the order they are drawn: their corners and colour.
    fn drawn(f: &Frame, batches: &[Batch]) -> Vec<([f32; 6], [u8; 4])> {
        let of = |b: &Batch| (b.first as usize..(b.first + b.count) as usize).step_by(3).map(|v| (f.positions[v * 2..v * 2 + 6].try_into().unwrap(), f.colors[v]));
        batches.iter().filter(|b| b.line.is_none()).flat_map(of).collect()
    }

    /// Those of the candles and all over them.
    fn above(f: &Frame) -> Vec<([f32; 6], [u8; 4])> {
        drawn(f, &f.batches[f.ground..].iter().copied().filter(|b| !b.back).collect::<Vec<_>>())
    }

    /// A text drawing on the middle of the newest bar but `back`, and where that is.
    fn text_on_a_bar(c: &Chart, back: usize, behind: bool) -> (DrawingShape, (f32, f32)) {
        let bar = &c.candles()[c.candles().len() - back];
        let price = (bar.high + bar.low) / 2.0;
        let mut d = DrawingShape::new(Some(7), DrawingKind::Text, vec![Anchor { time: bar.open_time as f64, price }]);
        d.label = Some("Support here".into());
        d.style.set("behind", if behind { "true" } else { "false" });
        (d, (c.time.x((c.candles().len() - back) as f64) as f32, c.panes[0].scale.y(price) as f32))
    }

    #[test]
    fn a_text_sent_to_the_back_is_wiped_where_the_candles_cross_it() {
        let mut c = chart();
        let (front, at) = text_on_a_bar(&c, 20, false);
        c.set_drawings(vec![front]);
        let f = c.render_base(1_800_000_000_000);
        assert!(f.cut.is_empty() && !f.texts.iter().any(|t| t.back), "nothing at the back, nothing to do");
        let (over, mut shapes) = (f.texts.len(), drawn(f, &f.batches));

        c.set_drawings(vec![text_on_a_bar(&c, 20, true).0]);
        let f = c.render_base(1_800_000_000_000).clone();
        let back: Vec<&TextCmd> = f.texts.iter().filter(|t| t.back).collect();
        assert_eq!((back.len(), back[0].text.as_str(), f.texts.len()), (1, "Support here", over));
        let mut now = drawn(&f, &f.batches);
        for list in [&mut shapes, &mut now] {
            list.sort_by(|a, b| a.partial_cmp(b).unwrap());
        }
        assert_eq!(now, shapes, "the same shapes, in another order");
        let cut = drawn(&f, &f.cut);
        assert!(cut.len() < shapes.len() / 4, "only what is near: {} of {}", cut.len(), shapes.len());
        // Of all drawn after it, all that touches the words is there: checked the slow way.
        let t = back[0];
        let w = t.text.len() as f32 * c.char_width * t.size / c.theme.font_px;
        let left = t.x - 0.5 * f32::from(t.align as u8) * w;
        let mid = t.y + (0.5 - 0.5 * f32::from(t.baseline as u8)) * t.size;
        let touching = |list: Vec<([f32; 6], [u8; 4])>| -> Vec<_> {
            list.into_iter().filter(|(p, _)| {
                let (x0, x1) = (p[0].min(p[2]).min(p[4]), p[0].max(p[2]).max(p[4]));
                let (y0, y1) = (p[1].min(p[3]).min(p[5]), p[1].max(p[3]).max(p[5]));
                x1 > left && x0 < left + w && y1 > mid - t.size / 2.0 && y0 < mid + t.size / 2.0
            }).collect()
        };
        let over = touching(above(&f));
        assert!(over.iter().any(|(p, _)| (p[0] - at.0).abs() < 8.0), "the bar it stands on: {at:?} in {over:?}");
        assert_eq!(touching(cut), over);
    }

    #[test]
    fn a_line_the_graphics_chip_widens_wipes_the_words_at_the_back_too() {
        let mut f = Frame { smooth: true, ..Frame::default() };
        f.begin(800.0, 400.0, 1.0, Color::hex(0));
        let plot = Rect { x: 0.0, y: 0.0, w: 800.0, h: 400.0 };
        f.ground(plot);
        f.behind(true);
        f.text(400.0, 200.0, "behind", Color::hex(0xffffff), Align::Center, Baseline::Middle, 12.0, None, None);
        f.behind(false);
        let line: Vec<(f32, f32)> = (0..100).map(|i| (i as f32 * 8.0, 200.0)).collect();
        f.polyline(&line, 2.0, Color::hex(0xff0000));
        assert!(f.batches.iter().any(|b| b.line.is_some()), "a long line goes to the chip as points");
        f.settle(0.6);
        assert_eq!(f.cut.len(), 1, "the stretch over the word, as one");
        let xs: Vec<f32> = drawn(&f, &f.cut).iter().flat_map(|(p, _)| [p[0], p[2], p[4]]).collect();
        let (lo, hi) = xs.iter().fold((f32::MAX, f32::MIN), |(lo, hi), x| (lo.min(*x), hi.max(*x)));
        assert!(lo <= 378.0 && hi >= 422.0 && lo > 340.0 && hi < 460.0, "{lo}..{hi}");
    }

    #[test]
    fn what_is_sent_to_the_back_keeps_its_order_there_right_before_the_candles() {
        let mut f = Frame::default();
        f.begin(800.0, 400.0, 1.0, Color::hex(0));
        let plot = Rect { x: 0.0, y: 0.0, w: 800.0, h: 400.0 };
        let mut n = 0;
        let mut rect = |f: &mut Frame, times: u32| for _ in 0..times {
            n += 1;
            f.rect(n as f32, 0.0, 1.0, 1.0, Color::hex(n));
        };
        rect(&mut f, 2); // 1 2: the grid
        f.ground(plot);
        rect(&mut f, 2); // 3 4: the candles
        for _ in 0..2 {
            f.behind(true);
            rect(&mut f, 2); // 5 6, then 8 9: sent to the back
            f.behind(false);
            rect(&mut f, 1); // 7, then 10: over all
        }
        let stored = f.positions.clone();
        f.settle(0.6);
        let order: Vec<u8> = drawn(&f, &f.batches).iter().step_by(2).map(|(_, c)| c[2]).collect();
        assert_eq!(order, [1, 2, 5, 6, 8, 9, 3, 4, 7, 10]);
        assert_eq!((f.positions == stored, f.cut.len()), (true, 0), "no corner moves, and with no words at the back none is wiped");
    }

    #[test]
    fn what_is_at_the_back_is_clicked_through_the_candles() {
        for behind in [false, true] {
            let mut c = chart();
            let (d, at) = text_on_a_bar(&c, 20, behind);
            c.set_drawings(vec![d]);
            c.render(1_800_000_000_000);
            assert_eq!(c.drawing_at(at.0 + 3.0, at.1), Some(7), "behind {behind}: on the candle it stands under");
            assert_eq!(c.drawing_menu_at(at.0 + 3.0, at.1), Some(7));
            click(&mut c, at.0 + 3.0, at.1);
            assert_eq!(c.selected, Some(7), "behind {behind}: picked");
            // Any of its letters, the last too, and not what is past them.
            let (size, wide) = (c.theme.font_px + 1.0, "Support here".len() as f32);
            for (letter, picked) in [(0.5, true), (6.0, true), (wide - 0.5, true), (wide + 3.0, false)] {
                let x = at.0 + 6.0 + letter * size * 0.6;
                assert_eq!(c.drawing_at(x, at.1 - 2.0 - size / 2.0), picked.then_some(7), "behind {behind}: letter {letter}");
            }
            assert_eq!(c.drawing_at(at.0 + 20.0, at.1 - size * 3.0), None, "above the words");
            // Its dots are held over the candles: among the last shapes drawn, not the first.
            let (dot, f) = (c.theme.drawing_selected, c.render_base(1_800_000_000_000));
            let dots = above(f).iter().rposition(|(_, c)| *c == [dot.r, dot.g, dot.b, dot.a]);
            assert!(dots.is_some(), "behind {behind}: over the candles");
            // And dragged from there.
            let was = c.drawings[0].points[0].price;
            c.pointer_down(at.0 + 3.0, at.1, 0);
            c.pointer_move(at.0 + 3.0, at.1 - 60.0);
            c.pointer_up(at.0 + 3.0, at.1 - 60.0);
            assert!(c.drawings[0].points[0].price > was, "behind {behind}: moved");
        }
    }

    #[test]
    fn a_box_at_the_back_is_under_the_candles_and_a_tagged_trading_line_never_is() {
        let mut c = chart();
        let n = c.candles().len();
        let (a, b) = (c.candles()[n - 60].clone(), c.candles()[n - 10].clone());
        let ink = Color::parse("#123456").unwrap();
        let boxed = |behind: &str| {
            let mut d = DrawingShape::new(Some(3), DrawingKind::Rect, vec![Anchor { time: a.open_time as f64, price: a.high * 1.01 }, Anchor { time: b.open_time as f64, price: b.low * 0.99 }]);
            d.style = DrawingStyle::from_pairs([("fill", "#123456"), ("behind", behind)]);
            d
        };
        let place = |c: &mut Chart| {
            let bull = c.theme.bull.with_alpha(c.theme.candle_alpha);
            let f = c.render_base(1_800_000_000_000);
            let first = |k: Color| drawn(f, &f.batches).iter().position(|(_, c)| *c == [k.r, k.g, k.b, k.a]).expect("drawn");
            (first(ink), first(bull))
        };
        c.set_drawings(vec![boxed("false")]);
        let (fill, candle) = place(&mut c);
        assert!(fill > candle);
        c.set_drawings(vec![boxed("true")]);
        let (fill, candle) = place(&mut c);
        assert!(fill < candle);
        let mut line = DrawingShape::new(Some(4), DrawingKind::Horizontal, vec![Anchor { time: a.open_time as f64, price: a.close }]);
        line.style = DrawingStyle::from_pairs([("behind", "true"), ("compact", "true")]);
        c.set_drawings(vec![line]);
        c.render_base(1_800_000_000_000);
        assert!(!c.frame().texts.iter().any(|t| t.back));
    }

    #[test]
    fn an_indicator_set_behind_the_candles_takes_its_labels_there_but_not_its_table() {
        let mut c = chart();
        let n = c.candles().len();
        let meta = "pane\t0\ndrawing\ttext\t1\t0\t0\t0\tSWEEP\t\ntable\t2\t0\ncell\t0\t0\t0\t0\tWins 60%\n";
        let values = [(n - 20) as f64, c.candles()[n - 20].close];
        c.set_formula("fx-sweep:1", "Sweeps", meta, &values, false);
        let behind = |c: &mut Chart| {
            let f = c.render_base(1_800_000_000_000);
            assert!(f.texts.iter().any(|t| t.text == "Wins 60%" && !t.back), "its table is read over the candles");
            f.texts.iter().any(|t| t.text == "SWEEP" && t.back)
        };
        assert!(!behind(&mut c));
        c.set_styles("fx-sweep:1/behind=1");
        assert!(behind(&mut c));
        assert!(!c.frame().cut.is_empty());
        c.set_styles("");
        assert!(!behind(&mut c), "and back");

        // `behind()` in the script itself, and its reader's word over it.
        c.set_formula("fx-sweep:1", "Sweeps", &meta.replace("pane\t0", "pane\t2"), &values, false);
        assert!(behind(&mut c));
        c.set_styles("fx-sweep:1/behind=0");
        assert!(!behind(&mut c), "over the candles, as the reader has it");
    }

    #[test]
    fn a_script_s_labels_out_of_sight_are_left_out_and_one_partly_in_sight_is_not() {
        let mut c = chart();
        let n = c.candles().len();
        // One a bar, on each side of its point in turn.
        let meta = (0..n).fold(String::from("pane\t0\n"), |m, i| m + &format!("label\t0\t0\t{}\t1\t1\tmark {i}\n", i % 5));
        let values: Vec<f64> = (0..n).flat_map(|i| [i as f64, c.candles()[i].close]).collect();
        c.set_formula("fx-marks:1", "Marks", &meta, &values, false);
        for back in [0.0, 150.0] {
            c.time.right_offset = -back;
            let drawn: Vec<usize> = c.render_base(1_800_000_000_000).texts.iter().filter_map(|t| t.text.strip_prefix("mark ")?.parse().ok()).collect();
            let plot = c.panes[0].plot;
            // Six pixels a letter and its room, whichever side it is on.
            let in_sight: Vec<usize> = (0..n).filter(|i| { let x = c.time.x(*i as f64) as f32; x > plot.x - 80.0 && x < plot.x + plot.w + 80.0 }).collect();
            assert!(in_sight.iter().all(|i| drawn.contains(i)), "every one that could show");
            assert!(drawn.len() < n && drawn.len() < in_sight.len() + n / 3, "{} drawn of {n}, {} in sight", drawn.len(), in_sight.len());
        }
    }

    #[test]
    fn a_script_s_shape_can_be_on_the_other_side_of_the_candles_than_the_rest() {
        let mut c = chart();
        let n = c.candles().len();
        let (x, y) = ((n - 20) as f64, c.candles()[n - 20].close);
        let rows = "label\t0\t0\t4\t1\t1\tONE\nbox\t4278190335\t0\t10\nother\nlabel\t0\t0\t4\t1\t1\tREST\nbox\t65535\t0\t10\n";
        let values = [x, y, x, y + 10.0, x + 5.0, y - 10.0, x, y, x, y + 10.0, x + 5.0, y - 10.0];
        let mut sides = |pane: &str, styles: &str| {
            c.set_formula("fx-one:1", "One", &format!("pane\t{pane}\n{rows}"), &values, false);
            c.set_styles(styles);
            let f = c.render_base(1_800_000_000_000);
            let back = |word: &str| f.texts.iter().find(|t| t.text == word).expect("written").back;
            (back("ONE"), back("REST"))
        };
        assert_eq!(sides("0", ""), (true, false), "one behind, the rest over");
        assert_eq!(sides("2", ""), (false, true), "one over, the rest behind");
        // The reader moves the rest: the one stays where its script has it.
        assert_eq!(sides("0", "fx-one:1/behind=1"), (true, true));
        assert_eq!(sides("2", "fx-one:1/behind=0"), (false, false));
        assert_eq!(c.formulas[0].art.as_ref().unwrap().other, [1, 0, 0, 1]);
    }

    #[test]
    fn a_trades_note_has_its_colours_and_leaves_when_the_next_is_too_near() {
        let mut c = chart();
        let n = c.candles().len();
        let mut values = vec![0.0; n];
        values[n - 5] = 2.0;
        values.extend([(n - 5) as f64, c.candles()[n - 5].low]);
        let (green, red) = (0x26a6_9aff_u32, 0xff4d_5fff_u32);
        let shown = |c: &mut Chart, bars: u8, backed: u8| {
            let meta = format!("pane\t0\nmark\t0\t{green}\t\nlabel\t{red}\t{green}\t1\t{}\t{backed}\tLong\x1f@45000.10\x1f-15.25\n", 2 + 4 * bars);
            c.set_formula("bt-trades", "Trades", &meta, &values, false);
            let f = c.render(1_800_000_000_000);
            (f.texts.clone(), f.positions.len())
        };
        let (texts, backed) = shown(&mut c, 63, 1);
        let of = |word: &str| texts.iter().find(|t| t.text == word).expect("written");
        assert_eq!((of("Long").color, of("-15.25").color), (Color::rgba(green), Color::rgba(red)));
        assert_eq!(of("@45000.10").color, c.theme.background.contrast_text());
        assert_eq!(of("Long").face, 1);
        assert!(of("Long").y < of("@45000.10").y && of("@45000.10").y < of("-15.25").y);
        assert!(c.formulas[0].markers[0].arrow);
        let (bare, unbacked) = shown(&mut c, 63, 0);
        assert!(unbacked < backed, "no backing");
        assert!(bare.iter().any(|t| t.text == "Long" && t.color == Color::rgba(green)));
        assert!(shown(&mut c, 1, 1).0.iter().all(|t| t.text != "Long"), "no room before the next one: the arrow alone");
    }

    #[test]
    fn a_formula_draws_as_a_study_in_a_pane_of_its_own() {
        let mut c = chart();
        let n = c.candles().len();
        let (blue, red) = (0x2962_ffff_u32, 0xff4d_5fff_u32);
        let mut values: Vec<f64> = (0..n).map(|i| i as f64).collect();
        values.extend(vec![f64::NAN; n]);
        let mut hits = vec![0.0; n];
        hits[n - 5] = 1.0;
        values.extend(hits);
        // A line, a label and a box, each its points; a background a colour a bar.
        values.extend([1.0, 100.0, 5.0, 110.0, 3.0, 105.0, 2.0, 90.0, 6.0, 95.0]);
        values.extend((0..n).map(|i| if i % 2 == 0 { f64::from(red) } else { 0.0 }));
        let meta = format!(
            "pane\t1\nplot\tline\t{blue}\t15\t0\t0\t0\tA\nplot\thistogram\t-\t15\t0\t0\t0\tB\nfill\t0\t1\t{blue}\nmark\t1\t{red}\tSell\nline\t{blue}\t20\t1\t2\nlabel\t{red}\t0\t0\t1\t0\tHH\x1f+2%\nbox\t{blue}\t{red}\t10\nbg\ntable\t2\t0\ncell\t1\t0\t{red}\t0\tAvg rise\n"
        );
        c.set_formula("fx-abc:14", "Mine 14", &meta, &values, false);
        let study = c.formulas.iter().find(|s| s.id == "fx-abc:14").expect("kept");
        assert_eq!((study.group, study.lines.len(), study.fills.len(), study.markers.len()), (Group::Formula(0), 2, 1, 1));
        assert_eq!(study.lines[0].rgba, Some(blue));
        assert_eq!(study.lines[1].rgba, None, "a histogram with no colour named takes the theme's, by sign");
        assert_eq!(study.lines[0].values[3], Some(3.0));
        assert!(study.markers[0].above && study.markers[0].text == "Sell" && study.markers[0].tone == Tone::Rgba(red));
        let art = study.art.as_ref().expect("its shapes");
        assert_eq!((art.lines.len(), art.labels.len(), art.boxes.len(), art.backgrounds.len(), art.cells.len()), (1, 1, 1, 1, 1));
        assert_eq!((art.lines[0].width, art.lines[0].style, art.lines[0].extend), (2.0, 1, 2));
        assert_eq!(art.labels[0].text, "HH\n+2%", "a label keeps its line breaks");
        assert_eq!((art.table, art.cells[0].text.as_str()), (Some((2, 0)), "Avg rise"));
        assert!(c.studies_meta().iter().any(|m| m.id == "fx-abc:14" && m.group == "fx0" && m.lines.len() == 2));
        let unseen = !c.render(1_800_000_000_000).texts.iter().any(|t| t.text == "HH");
        assert!(unseen && c.time.x(3.0) < -100.0, "its label is on a bar out of sight, at {}", c.time.x(3.0));
        c.time.right_offset = 20.0 - n as f64;
        let frame = c.render(1_800_000_000_000);
        assert!(frame.texts.iter().any(|t| t.text == "HH") && frame.texts.iter().any(|t| t.text == "+2%"), "the label's two lines");
        assert!(frame.texts.iter().any(|t| t.text == "Avg rise"), "the table");
        assert!(c.panes.iter().any(|p| p.group == Group::Formula(0)), "drawn below the chart");
        // Values for other bars than the chart's are let go; an error is said in the legend.
        c.set_formula("fx-abc:14", "Mine 14", &meta, &values[..10], false);
        assert_eq!(c.formulas[0].lines.len(), 2, "the last good lines stand");
        c.set_formula("fx-bad", "Bad", "error\t3\t5\tema(value, length)\n", &[], false);
        assert_eq!(c.formulas[1].stats, vec![("Error", "line 3: ema(value, length)".to_string())]);
        c.keep_formulas("fx-bad");
        assert!(c.formulas.iter().all(|s| s.id != "fx-abc:14"));
    }

    #[test]
    fn a_line_in_upcolor_and_downcolor_is_drawn_in_the_theme_s() {
        let mut c = chart();
        let n = c.candles().len();
        let mut values: Vec<f64> = (0..n).map(|i| 1.0 + (i % 3) as f64).collect();
        values.extend((0..n).map(|i| if i % 2 == 0 { 1.0 } else { 2.0 }));
        c.set_formula("fx-ls", "Long/Short", "pane\t1\nplot\tline\t-\t15\t0\t0\t1\tLong/Short\n", &values, false);
        let (bull, bear) = (c.theme.bull, c.theme.bear);
        let frame = c.render(1_800_000_000_000);
        let has = |k: Color| frame.colors.iter().any(|p| *p == [k.r, k.g, k.b, k.a]);
        assert!(has(bull) && has(bear), "both of the theme's colours, not nothing");
        // Its legend and axis tag in the colour of its last bar, not a palette colour.
        let last = if (n - 1) % 2 == 0 { bull } else { bear };
        let meta = c.studies_meta().into_iter().find(|m| m.id == "fx-ls").expect("listed");
        assert_eq!(meta.lines[0].2, last.with_alpha(255));
        // A histogram with no colour named, by the sign of its last value.
        let mut values: Vec<f64> = vec![1.0; n];
        values[n - 1] = -1.0;
        c.set_formula("fx-h", "H", "pane\t1\nplot\thistogram\t-\t15\t0\t0\t0\tH\n", &values, false);
        let meta = c.studies_meta().into_iter().find(|m| m.id == "fx-h").expect("listed");
        assert_eq!(meta.lines[0].2, bear.with_alpha(255));
    }

    #[test]
    fn a_script_colours_its_candles_and_moves_a_line_by_its_offset() {
        let mut c = chart();
        let n = c.candles().len();
        let mut values: Vec<f64> = (0..n).map(|i| i as f64).collect();
        values.extend((0..n).map(|_| f64::from(0xffeb_3bff_u32)));
        let meta = "plot\tline\t4278190335\t15\t0\t26\t0\tLead\nbars\n";
        c.set_formula("fx-lead", "Lead", meta, &values, false);
        let study = &c.formulas[0];
        assert_eq!(study.lines[0].values.len(), n + 26, "on into the space ahead of the newest bar");
        assert_eq!((study.lines[0].values[25], study.lines[0].values[26]), (None, Some(0.0)));
        assert_eq!(c.bar_rgba(3), Some(Color::rgba(0xffeb_3bff)));
    }

    #[test]
    fn the_crosshair_price_stands_over_the_badges_it_covers() {
        let mut c = chart();
        let now = 1_800_000_000_000;
        let frame = c.render(now);
        let countdown = frame.texts.iter().find(|t| t.text.contains(':') && t.x > 900.0).expect("a countdown badge on the axis").clone();
        let badge_h = c.theme.font_px + 6.0;
        let clip = |c: &mut Chart, y: f32| {
            c.pointer_move(500.0, y);
            c.render(now).texts.iter().find(|t| t.text == countdown.text).and_then(|t| t.clip).expect("drawn, clipped to the axis")
        };
        assert_eq!(clip(&mut c, countdown.y - 4.0).h, 0.0, "its middle covered, the badge shows no text");
        let cut = clip(&mut c, countdown.y - 12.0);
        assert!((cut.y - (countdown.y - 12.0 + badge_h / 2.0)).abs() < 0.01, "an edge covered, its text stops where the crosshair's label ends");
        // Off the badges, they are whole.
        c.pointer_move(500.0, 100.0);
        let frame = c.render(now);
        let text = frame.texts.iter().find(|t| t.text == countdown.text).unwrap();
        assert!(text.clip.unwrap().contains(text.x, text.y + 6.0) && text.clip.unwrap().contains(text.x, text.y - 6.0));
    }

    #[test]
    fn another_charts_crosshair_stands_on_the_bar_holding_its_time() {
        let mut c = chart();
        let bar = c.candles()[480].open_time;
        let label = ticks::crosshair_label(bar, Some(HOUR), false);
        let shows = |c: &mut Chart, text: &str| c.render(1_800_000_000_000).texts.iter().any(|t| t.text == text);
        // Half an hour in: a minute chart's crosshair lands in this hour.
        c.set_linked_crosshair(Some(bar + HOUR / 2));
        assert!(shows(&mut c, &label), "its time label, at the bar holding it");
        c.pointer_move(100.0, 200.0);
        let own = ticks::crosshair_label(c.crosshair_time().unwrap(), Some(HOUR), false);
        assert!(shows(&mut c, &own) && !shows(&mut c, &label), "the chart's own crosshair takes its place");
        c.pointer_leave();
        assert!(shows(&mut c, &label), "and gives it back on leaving");
        c.set_linked_crosshair(None);
        assert!(!shows(&mut c, &label), "gone once the other chart's is");
    }

    #[test]
    fn another_charts_edge_time_scrolls_this_one_to_it_at_its_own_zoom() {
        let mut c = chart();
        let spacing = c.time.bar_spacing;
        let to = c.candles()[400].open_time;
        c.set_edge_time(to);
        c.render(1_800_000_000_000);
        let edge = c.edge_time().unwrap();
        assert!((edge - to).abs() <= HOUR, "the right edge at {edge}, asked {to}");
        assert_eq!(c.time.bar_spacing, spacing, "the zoom is its own");
        // Further back than the bars go, it stops a few bars in, as a drag does.
        c.set_edge_time(c.candles()[0].open_time - 1_000 * HOUR);
        assert!(c.time.visible().1 > 0.0, "some bars still on screen");
    }

    #[test]
    fn a_drag_keeps_autoscale_and_moves_price_only_once_it_is_off() {
        let mut c = chart();
        for touch in [false, true] {
            c.set_touch(touch);
            let left = c.time.visible().0;
            c.pointer_down(500.0, 200.0, 0);
            c.pointer_move(560.0, 300.0);
            c.pointer_move(620.0, 80.0);
            c.pointer_up(620.0, 80.0);
            assert!(c.auto_scale(), "a drag, however steep, keeps autoscale");
            assert!(c.time.visible().0 < left, "and pans time");
        }
        assert!(!c.take_events().iter().any(|e| matches!(e, Event::AutoScaleChanged(_))));
        c.set_touch(false);

        // The button turns it off where the prices stand, and the bars no longer move them.
        c.render(1_800_000_000_000);
        let range = c.panes[0].scale.range;
        c.set_auto_scale(false);
        assert!(!c.auto_scale());
        assert_eq!(c.take_events(), vec![Event::AutoScaleChanged(false)]);
        c.time.pan(200.0);
        c.render(1_800_000_000_000);
        assert_eq!(c.panes[0].scale.range, range, "a range set by hand survives a frame");

        // Now a drag moves price too, the grabbed one under the pointer.
        let grabbed = c.panes[0].scale.price(200.0);
        c.pointer_down(500.0, 200.0, 0);
        c.pointer_move(505.0, 204.0);
        c.pointer_move(510.0, 260.0);
        c.pointer_up(510.0, 260.0);
        assert!((c.panes[0].scale.price(260.0) - grabbed).abs() < 1e-6, "the grabbed price stays under the pointer");

        c.set_auto_scale(true);
        assert!(c.auto_scale());
        assert_eq!(c.take_events(), vec![Event::AutoScaleChanged(true)]);

        // The axis turns it off, and new bars start with it on.
        let axis_x = c.plot_width() + 10.0;
        c.pointer_down(axis_x, 200.0, 0);
        c.pointer_move(axis_x, 260.0);
        c.pointer_up(axis_x, 260.0);
        assert!(!c.auto_scale());
        c.set_candles(Vec::new());
        c.render(1_800_000_000_000);
        c.set_candles(candles(300));
        c.render(1_800_000_000_000);
        assert!(c.auto_scale(), "new bars start autoscaled");
    }

    #[test]
    fn dragging_the_plot_pans() {
        let mut c = chart();
        let offset = c.time.right_offset;
        c.pointer_down(500.0, 200.0, 0);
        c.pointer_move(520.0, 200.0);
        c.pointer_move(600.0, 200.0);
        c.pointer_up(600.0, 200.0);
        assert!(c.time.right_offset < offset, "dragging right reveals older bars");
        assert!(c.take_events().iter().all(|e| !matches!(e, Event::SelectionChanged(_))), "a pan is not a click");
    }

    /// A place `study` draws one of its lines at, away from the plot's ends.
    fn on_line(c: &Chart, id: &str, key: &str, i: usize) -> (f32, f32) {
        let study = c.studies.iter().find(|s| s.id == id).unwrap();
        let pane = c.panes.iter().find(|p| p.group == c.pane_group(study)).unwrap();
        let v = study.lines.iter().find(|l| l.key == key).unwrap().values[i].unwrap();
        (c.time.x(i as f64) as f32, pane.scale.y(v) as f32)
    }

    /// A click as the page makes it: what is there is asked for before the engine has the click, then shown picked.
    fn pick(c: &mut Chart, x: f32, y: f32) -> String {
        let id = c.pick_at(x, y).to_string();
        click(c, x, y);
        c.set_picked(id.clone());
        id
    }

    /// Whether the indicator picked is drawn another way than with none picked.
    fn stands_out(c: &mut Chart) -> bool {
        let drawn = |c: &mut Chart| {
            c.touch();
            let f = c.render(1_800_000_000_000);
            (f.positions.clone(), f.colors.clone())
        };
        let (with, id) = (drawn(c), std::mem::take(&mut c.picked));
        let without = drawn(c);
        c.set_picked(id);
        with != without
    }

    #[test]
    fn a_picked_line_is_a_pixel_thicker_and_nothing_else_changes() {
        let mut c = chart();
        c.set_hidden("ribbon,volume");
        c.set_studies("ema:20,ema:50");
        let height = |c: &mut Chart, id: &str| {
            let (index, study) = c.studies.iter().enumerate().find(|(_, s)| s.id == id).unwrap();
            let ink = c.line_color(id, &study.lines[0], index, 0);
            c.touch();
            let f = c.render(1_800_000_000_000);
            let ends: Vec<(f32, f32)> = f.positions.chunks(2).zip(&f.colors).filter(|(_, k)| **k == [ink.r, ink.g, ink.b, ink.a]).map(|(p, _)| (p[0], p[1])).collect();
            // Across the line where it begins: its first two corners.
            (ends[0].1 - ends[2].1).hypot(ends[0].0 - ends[2].0)
        };
        let before = (height(&mut c, "ema:20"), height(&mut c, "ema:50"));
        c.set_picked("ema:20".into());
        let after = (height(&mut c, "ema:20"), height(&mut c, "ema:50"));
        assert!((after.0 - before.0 - 1.0).abs() < 0.01, "{before:?} {after:?}");
        assert_eq!(after.1, before.1);
    }

    #[test]
    fn a_click_on_an_indicators_line_picks_it_and_one_beside_it_lets_it_go() {
        let mut c = chart();
        c.set_hidden("ribbon,volume");
        c.set_studies("ema:50,rsi:14");
        assert!(!stands_out(&mut c));
        let (x, y) = on_line(&c, "ema:50", "ema", 470);
        c.pointer_move(x, y + 3.0);
        assert_eq!(c.cursor(), Cursor::Pointer, "a hand over its line");
        assert!(!stands_out(&mut c), "nothing till it is clicked");
        assert_eq!(pick(&mut c, x, y + 3.0), "ema:50");
        assert!(stands_out(&mut c));
        // Another in a pane of its own, in place of the first.
        let (rx, ry) = on_line(&c, "rsi:14", "rsi", 470);
        assert_eq!(pick(&mut c, rx, ry), "rsi:14");
        assert!(stands_out(&mut c));
        assert_eq!(pick(&mut c, 600.0, 3.0), "", "let go beside it");
        assert!(!stands_out(&mut c));
        c.pointer_move(600.0, 3.0);
        assert_eq!(c.cursor(), Cursor::Crosshair);
        // One hidden is not there to be clicked, and one picked and then hidden shows nothing.
        c.set_picked("ema:50".into());
        c.set_hidden("ribbon,volume,ema:50");
        assert!(!stands_out(&mut c));
        assert_eq!(pick(&mut c, x, y), "");
    }

    #[test]
    fn an_indicator_gives_way_to_a_drawing_an_alert_and_a_tool() {
        let mut c = chart();
        c.set_hidden("ribbon,volume");
        c.set_studies("ema:50");
        c.render(1_800_000_000_000);
        let (x, y) = on_line(&c, "ema:50", "ema", 470);
        let (price, time) = (c.panes[0].scale.price(f64::from(y)), c.candles[470].open_time as f64);
        assert_eq!(c.pick_at(x, y), "ema:50");
        c.set_tool(Some(DrawingKind::Horizontal));
        assert_eq!(c.pick_at(x, y), "", "the click is the tool's");
        c.set_tool(None);
        c.set_drawings(vec![DrawingShape { id: Some(9), kind: DrawingKind::Horizontal, points: vec![Anchor { time, price }], label: None, style: DrawingStyle::default(), timeframe: None }]);
        c.render(1_800_000_000_000);
        assert_eq!(c.pick_at(x, y), "", "the drawing over it");
        c.set_drawings(Vec::new());
        c.set_alerts(vec![AlertLine::at(4, price)]);
        c.render(1_800_000_000_000);
        assert_eq!(c.pick_at(x, y), "", "the alert over it");
        c.selected_alert = Some(4);
        c.set_picked("ema:50".into());
        assert_eq!(c.selected_alert, None, "picked by its name, it lets the alert go");
        c.set_alerts(Vec::new());
        c.render(1_800_000_000_000);
        assert_eq!(c.pick_at(x, y), "ema:50");
    }

    #[test]
    fn the_ribbon_and_the_volume_are_picked_by_a_pointer_and_left_to_the_crosshair_by_a_finger() {
        let mut c = chart();
        c.set_hidden("");
        c.render(1_800_000_000_000);
        let x = c.time.x(480.0) as f32;
        let ribbon = c.panes[0].scale.y(c.engine.ema12[480].unwrap()) as f32;
        let foot = c.panes[0].plot.bottom() - 2.0;
        for (y, id) in [(ribbon, "ribbon"), (foot, "volume")] {
            assert_eq!(pick(&mut c, x, y), id);
            assert!(stands_out(&mut c), "{id}");
        }
        c.set_picked(String::new());
        c.set_touch(true);
        for y in [ribbon, foot] {
            assert!(pick(&mut c, x, y).is_empty() && c.pinned, "the crosshair");
            assert!(pick(&mut c, x, y).is_empty() && !c.pinned, "and the tap that puts it away");
        }
        // Picked by its name, a finger's chart shows it all the same.
        c.set_picked("ribbon".into());
        assert!(stands_out(&mut c));
        c.set_studies("ema:50");
        c.render(1_800_000_000_000);
        let (x, y) = on_line(&c, "ema:50", "ema", 440);
        assert_eq!(pick(&mut c, x, y), "ema:50", "a line is tapped");
        assert!(pick(&mut c, x, 5.0).is_empty() && !c.pinned, "a tap beside it puts it down");
    }

    #[test]
    fn a_level_line_and_a_level_label_pick_their_indicator() {
        for (study, hidden) in [("keylevels", "ribbon,volume"), ("vwaplevels", "ribbon,volume")] {
            let mut c = chart();
            c.set_hidden(hidden);
            c.set_level_bars(false, candles(500));
            c.set_studies(study);
            c.render(1_800_000_000_000);
            let id = c.studies[0].id.clone();
            let lines: Vec<_> = c.kept.lines.iter().copied().filter(|l| l.3 > 5.0 && l.3 < c.panes[0].plot.bottom() - 5.0).collect();
            assert!(!lines.is_empty(), "{study}");
            for (_, x0, x1, y) in lines {
                let x = (x0.max(1.0) + x1.min(c.panes[0].plot.w - 1.0)) / 2.0;
                assert_eq!(c.pick_at(x, y + 2.0), id);
            }
            c.set_picked(id);
            assert!(stands_out(&mut c), "{study}");
        }
    }

    #[test]
    fn every_indicator_is_picked_where_it_draws_at_any_zoom() {
        for def in &tradoor_core::studies::STUDIES {
            for spacing in [0.05, 1.0, 9.0, 40.0] {
                let mut c = Chart::new(ChartTimeframe::H1);
                c.resize(1000.0, 600.0, 2.0);
                c.set_candles(candles(4000));
                c.set_hidden("ribbon,volume");
                c.set_studies(def.kind.as_str());
                c.set_styles(&format!("chart/minSpacing={spacing}"));
                c.render(1_800_000_000_000);
                c.time.bar_spacing = spacing;
                c.render(1_800_000_000_000);
                let Some(study) = c.studies.first() else { continue };
                let (id, pane) = (study.id.clone(), *c.panes.iter().find(|p| p.group == c.pane_group(study)).unwrap());
                let mut tried = 0;
                for line in study.lines.iter().filter(|l| l.kind == LineType::Histogram || !matches!(l.style, LineStyle::None | LineStyle::Tag)) {
                    let bars = line.kind == LineType::Histogram;
                    for i in (0..4000).rev().step_by(7) {
                        let (x, Some(&Some(v))) = (c.time.x(i as f64) as f32, line.values.get(i)) else { continue };
                        let y = pane.scale.y(v) as f32;
                        if x > 2.0 && pane.plot.contains(x, y) {
                            tried += 1;
                            assert_eq!(c.study_at(x, y), id, "{id} {} bar {i} at {spacing}", line.key);
                            // A bar anywhere down it and across it, clear of its lines.
                            let half = (y + pane.scale.y(0.0) as f32) / 2.0;
                            if bars && pane.plot.contains(x, half) {
                                assert_eq!(c.study_at(x + spacing as f32 * 0.4, half), id, "in the bar {i} at {spacing}");
                            }
                        }
                    }
                }
                assert!(tried > 0 || study.lines.iter().all(|l| l.kind == LineType::Line && matches!(l.style, LineStyle::None | LineStyle::Tag) || l.values.iter().all(|v| v.is_none())), "{id} at {spacing}");
                // Picked, it stands out, whatever it draws.
                c.set_picked(id.clone());
                assert!(tried == 0 || stands_out(&mut c), "{id} at {spacing}");
            }
        }
    }

    #[test]
    fn two_clicks_place_a_trendline_at_the_prices_clicked() {
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Trendline));
        click(&mut c, 300.0, 200.0);
        c.pointer_move(500.0, 150.0);
        click(&mut c, 500.0, 150.0);
        let events = c.take_events();
        let Event::DrawingCreated { kind, points, .. } = &events[0] else { panic!("{events:?}") };
        assert_eq!((*kind, points.len()), (DrawingKind::Trendline, 2));
        assert!((c.panes[0].scale.y(points[1].price) - 150.0).abs() < 1e-6);
        assert_eq!(events[1], Event::ToolFinished);
        assert_eq!(c.tool(), None);
    }

    #[test]
    fn a_ribbon_cross_on_the_forming_bar_is_drawn_not_a_crash() {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1000.0, 600.0, 1.0);
        // Falling for a long while: the fast line under the slow one.
        let bars: Vec<Candle> = (0..300).map(|i| {
            let p = 1000.0 - i as f64;
            Candle { open_time: 1_700_000_000_000 - 1_700_000_000_000 % HOUR + i as i64 * HOUR, open: p + 0.5, high: p + 1.0, low: p - 1.0, close: p, volume: 1.0, quote_volume: None, taker_buy: None }
        }).collect();
        let forming = bars[299].open_time + HOUR;
        c.set_candles(bars);
        c.render(1_800_000_000_000);
        // Then the forming bar leaps: the fast line crosses up on it, past the closed candles.
        c.set_live(Some(LiveBar { open_time: forming, open: 701.0, high: 2000.0, low: 700.0, close: 2000.0, volume: 1.0, closed: false }));
        c.settle_live(i64::MAX);
        assert!(c.engine.crosses.iter().any(|x| x.index == 300), "the cross is on the forming bar: {:?}", c.engine.crosses.iter().map(|x| x.index).collect::<Vec<_>>());
        c.render(1_800_000_000_000);
    }

    #[test]
    fn the_newest_volume_is_tagged_on_the_axis_as_an_indicator_is_and_goes_with_it() {
        let mut c = chart();
        let newest = c.candles.last().map(|b| b.volume).unwrap();
        let text = format_volume(newest);
        let right = c.panes[0].plot.right();
        let tagged = |c: &mut Chart| c.render(1_800_000_000_000).texts.iter().any(|t| t.text == text && t.x > right);
        assert!(!tagged(&mut c), "off until asked for, as every indicator's");
        c.set_styles("volume/values=1");
        assert!(tagged(&mut c), "the newest bar's volume on the price axis");
        c.set_hidden("volume");
        assert!(!tagged(&mut c), "Volume off, its tag goes too");
    }

    /// What is written on the price axis, and where.
    fn on_axis(c: &mut Chart) -> Vec<(String, f32)> {
        let right = c.panes[0].plot.right();
        c.render(1_800_000_000_000).texts.iter().filter(|t| t.x > right).map(|t| (t.text.clone(), t.y)).collect()
    }

    #[test]
    fn an_indicators_values_go_by_its_own_switch_else_by_the_one_for_all() {
        let mut c = chart();
        c.set_studies("rsi:14");
        c.render(1_800_000_000_000);
        let study = c.studies.iter().find(|s| s.id == "rsi:14").unwrap();
        let rsi = c.format_value(study.group, study.lines[0].values.iter().rev().flatten().next().copied().unwrap());
        let volume = format_volume(c.candles.last().unwrap().volume);
        let mut shown = |styles: &str| {
            c.set_styles(styles);
            let texts = on_axis(&mut c);
            [&rsi, &volume].map(|v| texts.iter().any(|t| t.0 == *v))
        };
        assert_eq!(shown(""), [false, false], "the price alone");
        assert_eq!(shown(&format!("chart/labels={VALUES}")), [true, true], "every one, Volume as the rest");
        assert_eq!(shown("rsi:14/values=1"), [true, false], "one alone");
        assert_eq!(shown(&format!("chart/labels={VALUES};volume/values=0")), [true, false], "every one but this");
        assert_eq!(shown(&format!("chart/labels={VALUES};rsi:14/scale=,,1")), [false, true], "kept off the axis before there was a switch for all: still off");
        assert_eq!(shown(&format!("chart/labels={EDGES}")), [true, true], "the newest is on screen, so it is the last on screen too");
        assert_eq!(shown("volume/edge=1"), [false, true], "one alone");
    }

    /// The labels on the price axis that say `text`: whether each is outlined.
    fn outlined(c: &mut Chart, text: &str) -> Vec<bool> {
        let (right, bg, font) = (c.panes[0].plot.right(), c.theme.background, c.theme.font_px);
        let f = c.render(1_800_000_000_000);
        let ringed = |y: f32| (0..f.vertex_count()).any(|v| f.positions[v * 2] > right + 1.0 && (f.positions[v * 2 + 1] - y).abs() < font && f.colors[v] == [bg.r, bg.g, bg.b, bg.a]);
        f.texts.iter().filter(|t| t.x > right && t.text == text).map(|t| ringed(t.y)).collect()
    }

    #[test]
    fn the_last_visible_label_is_the_newest_filled_and_scrolled_back_the_one_on_screen_outlined() {
        let mut c = chart();
        let said = |c: &Chart, i: usize| (c.price_text(c.bar(i).unwrap().close, 0.0), format_volume(c.bar(i).unwrap().volume));
        let n = c.total_bars();
        let newest = said(&c, n - 1);
        // The last visible labels alone, the price's and every indicator's.
        c.set_styles(&format!("chart/labels={}", NO_LAST | EDGES));
        assert_eq!((outlined(&mut c, &newest.0), outlined(&mut c, &newest.1)), (vec![false], vec![false]), "the newest on screen: its value, filled");
        c.set_edge_time(c.bar(n - 60).unwrap().time);
        c.render(1_800_000_000_000);
        let edge = said(&c, c.last_shown());
        assert!(c.last_shown() + 1 < n && edge.0 != newest.0);
        assert_eq!((outlined(&mut c, &edge.0), outlined(&mut c, &edge.1)), (vec![true], vec![true]), "scrolled back: the last on screen, outlined");
        assert!(outlined(&mut c, &newest.0).is_empty() && outlined(&mut c, &newest.1).is_empty(), "and the newest is not said");
        c.set_styles(&format!("chart/labels={}", VALUES | EDGES));
        assert_eq!((outlined(&mut c, &newest.0), outlined(&mut c, &edge.0)), (vec![false], vec![true]), "both asked for: both");
        c.set_styles(&format!("chart/labels={NO_EDGE}"));
        assert_eq!((outlined(&mut c, &newest.0), outlined(&mut c, &edge.0)), (vec![false], vec![]), "the newest alone, wherever the chart is scrolled");
        c.set_styles(&format!("chart/labels={}", NO_LAST | NO_EDGE));
        assert!(outlined(&mut c, &newest.0).is_empty() && outlined(&mut c, &edge.0).is_empty());
    }

    /// Every word on the panes' axes.
    fn on_the_axis(c: &mut Chart) -> Vec<String> {
        let right = c.panes[0].plot.right();
        c.render(1_800_000_000_000).texts.iter().filter(|t| t.x > right).map(|t| t.text.clone()).collect()
    }

    #[test]
    fn every_indicator_with_a_label_switch_writes_its_value() {
        // Those drawn as tags, segments, boxes or marks have none, and no switch either (`NO_SCALE_LABELS`, study-schema.ts).
        const NONE: [&str; 6] = ["vwaplevels", "vpvr", "liqmap", "sessions", "moon", "flow"];
        for def in &tradoor_core::studies::STUDIES {
            let kind = def.kind.as_str();
            let mut c = chart();
            c.set_hidden("ribbon,volume");
            c.set_studies(kind);
            if kind == "oi" {
                c.set_open_interest((0..c.total_bars()).map(|i| (c.bar(i).unwrap().time, [5.0, 9.0, 4.0, 7.0])).collect());
            }
            let plain = on_the_axis(&mut c);
            c.set_styles(&format!("chart/labels={VALUES}"));
            let labels: Vec<_> = on_the_axis(&mut c).into_iter().filter(|w| !plain.contains(w)).collect();
            assert_eq!(!labels.is_empty(), !NONE.contains(&kind), "{kind}: {labels:?}");
        }
    }

    #[test]
    fn the_ribbon_writes_both_its_averages_and_scrolled_back_those_on_screen() {
        let mut c = chart();
        let n = c.total_bars();
        let said = |c: &Chart, i: usize| [&c.engine.ema12, &c.engine.ema25].map(|s| c.price_text(s[i].unwrap(), 0.0));
        let [fast, slow] = said(&c, c.engine.ema12.len() - 1);
        c.set_styles("ribbon/values=1");
        assert_eq!((outlined(&mut c, &fast), outlined(&mut c, &slow)), (vec![false], vec![false]), "both, filled");
        let last = c.bar(n - 1).unwrap();
        c.set_live(Some(LiveBar { open_time: last.time + HOUR, open: last.close, high: last.close + 9.0, low: last.close, close: last.close + 9.0, volume: 1.0, closed: false }));
        c.render(1_800_000_000_000);
        let live = said(&c, n);
        assert!(live[0] != fast && outlined(&mut c, &live[0]) == [false] && outlined(&mut c, &live[1]) == [false], "with the bar still forming in it");
        c.set_live(None);
        c.set_styles("ribbon/edge=1;ribbon/name=1");
        c.set_edge_time(c.bar(n - 60).unwrap().time);
        c.render(1_800_000_000_000);
        let [then_fast, then_slow] = said(&c, c.last_shown());
        assert_eq!((outlined(&mut c, &then_fast), outlined(&mut c, &then_slow)), (vec![true], vec![true]), "scrolled back: of the last bar on screen, outlined");
        assert!(outlined(&mut c, &fast).is_empty());
        let words: Vec<String> = c.render(1_800_000_000_000).texts.iter().map(|t| t.text.clone()).collect();
        assert!(words.iter().any(|w| w.contains("EMA") && w.contains("12")) && words.iter().any(|w| w.contains("EMA") && w.contains("25")), "named by their lengths: {words:?}");
        c.set_hidden("ribbon");
        assert!(outlined(&mut c, &then_fast).is_empty(), "hidden with it");
    }

    #[test]
    fn a_scripts_histogram_writes_its_value() {
        let mut c = chart();
        let values: Vec<f64> = (0..c.candles.len()).map(|i| i as f64 - 1e6).collect();
        c.set_formula("fx-a", "Premium", "pane\t1\nplot\thistogram\t-\t10\t0\t0\t0\tPremium\n", &values, false);
        let plain = on_the_axis(&mut c);
        c.set_styles("fx-a/values=1");
        assert_eq!(on_the_axis(&mut c).iter().filter(|w| !plain.contains(w)).count(), 1, "its newest value");
    }

    #[test]
    fn each_label_of_the_price_and_the_crosshair_can_be_turned_off() {
        let mut c = chart();
        let close = c.candles.last().unwrap().close;
        let price = c.price_text(close, 0.0);
        c.pointer_move(300.0, 200.0);
        let mut seen = |bits: u32| {
            c.set_styles(&format!("chart/labels={bits}"));
            let (right, foot) = (c.panes[0].plot.right(), c.time_axis_top());
            let f = c.render(1_700_000_000_000 + 500 * HOUR);
            let time = |boxed: bool| f.texts.iter().filter(|t| t.x < right && t.y > foot && t.text.contains('\'') == boxed).count();
            (f.texts.iter().any(|t| t.x > right && t.text == price), f.texts.iter().filter(|t| t.x > right && t.text.matches(':').count() > 0).count(), time(true), time(false) > 0, f.texts.iter().any(|t| t.x > right && (t.y - 200.0).abs() < 0.51))
        };
        assert_eq!(seen(0), (true, 1, 1, true, true), "the last price, the countdown, the crosshair's time, the times, the crosshair's price");
        assert_eq!(seen(NO_LAST), (true, 1, 1, true, true), "still the last visible price");
        assert_eq!(seen(NO_LAST | NO_EDGE), (false, 1, 1, true, true));
        assert_eq!(seen(NO_COUNTDOWN), (true, 0, 1, true, true));
        assert_eq!(seen(NO_CROSS_TIME), (true, 1, 0, true, true));
        assert_eq!(seen(NO_TIMES), (true, 1, 1, false, true));
        assert!(!seen(NO_CROSS_PRICE).4);
    }

    #[test]
    fn the_first_bar_on_screen_is_the_first_wherever_the_scale_stands() {
        for back in [0, 60] {
            let mut c = chart();
            c.set_edge_time(c.bar(c.total_bars() - 1 - back).unwrap().time);
            c.render(1_800_000_000_000);
            let (first, newest) = (c.bar_time_at(0.0).unwrap(), c.candles().last().unwrap().open_time);
            assert!(first < newest);
            let along = |c: &Chart, by: f32| (0..=c.plot_width() as i32).step_by(7).map(|x| c.bar_time_at(x as f32 + by)).collect::<Vec<_>>();
            let bars = along(&c, 0.0);
            c.set_axis_left(true);
            c.render(1_800_000_000_000);
            let scale = c.width - c.plot_width();
            assert!(scale > 20.0);
            assert_eq!([0.0, scale / 2.0, scale].map(|x| c.bar_time_at(x)), [Some(first); 3], "at the page's edge, on the scale and past it");
            assert_eq!(c.bar_time_at(1e9), Some(newest));
            assert!(along(&c, scale) == bars, "each bar as far over as the scale is wide");
        }
    }

    #[test]
    fn no_time_shows_under_the_crosshairs_own_to_the_very_ends_of_the_axis() {
        for tpo in [false, true] {
            let mut c = chart();
            c.set_tpo(if tpo { "1d" } else { "" });
            let (mut held, mut hidden) = ([false; 2], false);
            // Scrolled a little at a time, so that a time comes to stand at either end.
            for step in 0..24 {
                c.wheel(300.0, 200.0, 7.0, 0.0, false);
                c.pointer_leave();
                let now = 1_800_000_000_000;
                c.render(now);
                let (right, foot, char) = (c.panes[0].plot.right(), c.time_axis_top(), c.char_width);
                let on_axis = |f: &Frame| f.texts.iter().filter(|t| t.y > foot && t.x < right).cloned().collect::<Vec<_>>();
                let all = on_axis(c.render(now)).len();
                for x in (0..60).chain(right as i32 - 60..right as i32).step_by(2) {
                    c.pointer_move(x as f32, 200.0);
                    let texts = on_axis(c.render_over(now));
                    // The crosshair's is drawn last, in a box six pixels wider at either side.
                    let (cross, times) = texts.split_last().unwrap();
                    let half = cross.text.len() as f32 * char / 2.0 + 6.0;
                    assert!(cross.x - half >= -0.01 && cross.x + half <= right + 0.01, "on the axis whole");
                    held[usize::from(x > 60)] |= (cross.x - x as f32).abs() > half / 2.0;
                    hidden |= times.len() < all;
                    for t in times {
                        let w = t.text.len() as f32 * char;
                        let left = if t.align == Align::Left { t.x } else { t.x - w / 2.0 };
                        assert!(left >= cross.x + half || left + w <= cross.x - half, "{} under {} at {x}, step {step}", t.text, cross.text);
                    }
                }
            }
            assert!(held == [true; 2] && hidden, "held at both ends, and over a time");
        }
    }

    /// The high, the low and the last day's close, as labelled or (`lines`) as lined.
    fn marked(c: &Chart, lines: bool) -> [Option<f64>; 3] {
        (if lines { c.levels(HIGH_LOW_LINES, DAY_CLOSE_LINE) } else { c.levels(HIGH_LOW, DAY_CLOSE) }).map(|v| Some(v).filter(|v| !v.is_nan()))
    }

    /// The names written over the plot at the axis, top first: each with its height and the value beside it, if any.
    fn names(c: &mut Chart) -> Vec<(String, f32, Option<String>)> {
        let (edge, left, char) = (c.panes[0].plot.right(), c.axis_left, c.char_width);
        let f = c.render(1_800_000_000_000);
        let ends = |t: &crate::TextCmd| t.clip.is_some_and(|r| if left { (r.x - (f.width - edge)).abs() < 0.1 } else { (r.right() - edge).abs() < 0.1 } && (r.w - 10.0 - t.text.chars().count() as f32 * char).abs() < 0.1);
        let value = |t: &crate::TextCmd| f.texts.iter().find(|v| (v.y - t.y).abs() < 0.01 && if left { v.x < f.width - edge } else { v.x > edge }).map(|v| v.text.clone());
        let mut out: Vec<_> = f.texts.iter().filter(|t| t.align == Align::Left && ends(t)).map(|t| (t.text.clone(), t.y, value(t))).collect();
        out.sort_by(|a, b| a.1.total_cmp(&b.1));
        out
    }

    #[test]
    fn the_high_and_the_low_on_screen_are_named_and_lined_at_their_prices() {
        let mut c = chart();
        assert!(names(&mut c).is_empty(), "nothing until asked for");
        for back in [0, 120, 300] {
            c.set_styles("");
            c.set_edge_time(c.bar(c.total_bars() - 1 - back).unwrap().time);
            c.render(1_800_000_000_000);
            let (from, to) = c.time.visible();
            let on_screen = |i: &usize| *i as f64 + 0.5 > from && (*i as f64) - 0.5 < to;
            let bars: Vec<Bar> = (0..c.total_bars()).filter(on_screen).map(|i| c.bar(i).unwrap()).collect();
            let (high, low) = (bars.iter().map(|b| b.high).fold(f64::MIN, f64::max), bars.iter().map(|b| b.low).fold(f64::MAX, f64::min));
            assert!(bars.len() < c.total_bars() && marked(&c, false) == [None; 3] && marked(&c, true) == [None; 3]);
            let ink = c.theme.text;
            let plain = painted(c.render(1_800_000_000_000), ink);
            c.set_styles(&format!("chart/labels={HIGH_LOW}"));
            let said: Vec<_> = names(&mut c).into_iter().map(|(name, _, value)| (name, value.unwrap())).collect();
            assert_eq!(said, [("High".to_string(), c.price_text(high, 0.0)), ("Low".to_string(), c.price_text(low, 0.0))], "{back} back");
            assert_eq!(painted(c.render(1_800_000_000_000), ink), plain, "no line with the labels alone");
            c.set_styles(&format!("chart/labels={HIGH_LOW_LINES}"));
            assert!(names(&mut c).is_empty(), "no label with the lines alone");
            let ys = [high, low].map(|v| c.panes[0].scale.y(v) as f32);
            let f = c.render(1_800_000_000_000);
            for y in ys {
                assert!((0..f.vertex_count()).any(|v| (f.positions[v * 2 + 1] - y).abs() <= 1.0 && f.colors[v] == [ink.r, ink.g, ink.b, ink.a]), "a line at {y}");
            }
        }
        // The bar still forming counts, as soon as it goes past them.
        let last = *c.candles.last().unwrap();
        c.set_styles(&format!("chart/labels={HIGH_LOW}"));
        c.show_newest();
        c.set_live(Some(LiveBar { open_time: last.open_time + HOUR, open: last.close, high: 900.0, low: last.low, close: last.close, volume: 1.0, closed: false }));
        c.render(1_800_000_000_000);
        assert_eq!(marked(&c, false)[0], Some(900.0));
    }

    #[test]
    fn the_last_days_close_is_the_bar_before_midnight_in_utc() {
        let day = 24 * HOUR;
        let mut c = chart();
        c.set_styles(&format!("chart/labels={}", DAY_CLOSE | DAY_CLOSE_LINE));
        c.render(1_800_000_000_000);
        let newest = c.candles.last().unwrap().open_time;
        let want = c.candles.iter().rev().find(|b| b.open_time < newest - newest % day).unwrap();
        assert_eq!((want.open_time + HOUR) % day, 0, "the hour that ends at midnight");
        let want = want.close;
        assert_eq!(marked(&c, false), [None, None, Some(want)]);
        assert_eq!(marked(&c, true), marked(&c, false));
        let text = c.price_text(want, 0.0);
        assert_eq!(names(&mut c).iter().map(|n| (n.0.as_str(), n.2.clone())).collect::<Vec<_>>(), [("Prev close", Some(text))]);
        // Scrolled back it is still the newest bar's; on bars far back, apart from the newest, there is none.
        c.set_edge_time(newest - 5 * day);
        c.render(1_800_000_000_000);
        assert_eq!(marked(&c, false), [None, None, Some(want)]);
        c.set_apart(true);
        assert_eq!(marked(&c, false), [None; 3]);
        c.set_apart(false);
        // Bars that start today, or a market's first: nothing to say.
        let today: Vec<Candle> = c.candles.iter().copied().filter(|b| b.open_time >= newest - newest % day).collect();
        c.set_candles(today);
        assert_eq!(marked(&c, false), [None; 3]);
        c.set_candles(Vec::new());
        assert_eq!(marked(&c, false), [None; 3]);
        // Days have the one before; weeks and months are longer than what it says.
        for (tf, step, some) in [(ChartTimeframe::D1, day, true), (ChartTimeframe::W1, 7 * day, false)] {
            let mut c = Chart::new(tf);
            c.resize(1000.0, 600.0, 1.0);
            c.set_candles(candles(60).into_iter().enumerate().map(|(i, b)| Candle { open_time: 1_699_833_600_000 + i as i64 * step, ..b }).collect());
            c.set_styles(&format!("chart/labels={DAY_CLOSE}"));
            c.render(1_800_000_000_000);
            assert_eq!(marked(&c, false)[2], some.then(|| c.candles[58].close));
        }
    }

    #[test]
    fn an_indicators_name_stands_beside_its_value_or_alone() {
        let mut c = chart();
        c.set_studies("ema:20,bb:20:2,rsi:14,macd:12:26:9");
        let mut said = |styles: &str| {
            c.set_styles(styles);
            let mut out: Vec<_> = names(&mut c).into_iter().map(|n| (n.0, n.2.is_some())).collect();
            out.sort();
            out
        };
        let all = |on: bool| ["BB Basis", "BB Lower", "BB Upper", "EMA 12", "EMA 20", "EMA 25", "MACD", "MACD Histogram", "MACD Signal", "RSI 14", "Volume"].map(|n| (n.to_string(), on)).to_vec();
        assert!(said("").is_empty() && said(&format!("chart/labels={}", VALUES | EDGES)).is_empty(), "off as it comes");
        assert_eq!(said(&format!("chart/labels={NAMES}")), all(false), "the names alone");
        assert_eq!(said(&format!("chart/labels={}", NAMES | VALUES)), all(true), "each beside its value");
        assert_eq!(said(&format!("chart/labels={}", NAMES | EDGES)), all(true));
        assert_eq!(said("rsi:14/name=1"), [("RSI 14".to_string(), false)], "one alone");
        assert_eq!(said("rsi:14/name=1;rsi:14/values=1;volume/name=1"), [("RSI 14".to_string(), true), ("Volume".to_string(), false)]);
        assert_eq!(said(&format!("chart/labels={NAMES};volume/name=0;ribbon/name=0;bb:20:2/name=0;macd:12:26:9/name=0")), [("EMA 20".to_string(), false), ("RSI 14".to_string(), false)], "every one but these");
        assert_eq!(said(&format!("chart/labels={NAMES};bb:20:2/upper=,,1")).len(), 10, "none for a line that is hidden");
        // A name alone takes nothing from the axis: its times and prices are as they were.
        let mut axis = |styles: &str| {
            c.set_styles(styles);
            on_axis(&mut c)
        };
        assert!(axis("") == axis(&format!("chart/labels={NAMES}")));
        // Scrolled back: a name with each value, and alone where the last one on screen stands.
        c.set_edge_time(c.bar(300).unwrap().time);
        c.render(1_800_000_000_000);
        for (bits, each) in [(NAMES, 1), (NAMES | VALUES, 1), (NAMES | EDGES, 1), (NAMES | VALUES | EDGES, 2)] {
            c.set_styles(&format!("chart/labels={bits}"));
            let edge = c.time.visible().1.round() as usize;
            let rsi = c.studies.iter().find(|s| s.id == "rsi:14").unwrap().lines[0].values.clone();
            let pane = *c.panes.iter().find(|p| p.group == Group::Pct).unwrap();
            let at: Vec<f32> = names(&mut c).into_iter().filter(|n| n.0 == "RSI 14").map(|n| n.1).collect();
            assert_eq!(at.len(), each);
            if bits == NAMES {
                assert!((at[0] - pane.scale.y(rsi[edge].unwrap()) as f32).abs() < 0.6);
            }
        }
    }

    #[test]
    fn labels_stay_in_their_pane_whatever_pushes_them_and_none_is_lost() {
        let mut c = chart();
        c.set_studies("ema:3,ema:20,bb:20:2,rsi:14,macd:12:26:9");
        // Just room for all of them, and a last bar that fell to the foot with little volume.
        c.resize(1000.0, 390.0, 1.0);
        let mut fell = candles(500);
        let b = &mut fell[499];
        (b.low, b.close, b.volume) = (b.low - 45.0, b.low - 44.0, 1.0);
        c.set_candles(fell);
        c.set_styles(&format!("chart/labels={}", NAMES | VALUES | HIGH_LOW | DAY_CLOSE));
        let mut tight = 0;
        for back in 0..160 {
            c.set_edge_time(c.bar(c.total_bars() - 1 - back).unwrap().time);
            c.render(1_800_000_000_000);
            let (price, macd, h) = (c.panes[0], *c.panes.iter().find(|p| p.group == Group::Macd).unwrap(), c.theme.font_px + 6.0);
            let said = names(&mut c);
            for (pane, own) in [(price, ["High", "Low", "Volume"].as_slice()), (macd, ["MACD", "MACD Signal"].as_slice())] {
                let ys: Vec<f32> = said.iter().filter(|n| n.1 > pane.plot.y - 1.0 && n.1 < pane.plot.bottom() + h).map(|n| n.1).collect();
                assert!(own.iter().all(|w| said.iter().any(|n| n.0 == *w)), "{back} back: {said:?}");
                assert!(ys.iter().all(|y| y + h / 2.0 < pane.plot.bottom() + 0.51), "{back} back: {ys:?} in {:?}", pane.plot);
                assert!(ys.windows(2).all(|w| w[1] - w[0] > h - 1.01), "{back} back: {ys:?}");
                tight += usize::from(ys.last().unwrap() + h / 2.0 > pane.plot.bottom() - 0.6);
            }
        }
        assert!(tight > 20, "{tight} at the very edge");
        // The price scrolled out of its pane has no label, as before.
        c.show_newest();
        c.render(1_800_000_000_000);
        let price = c.price_text(c.candles.last().unwrap().close, 0.0);
        assert!(on_axis(&mut c).iter().any(|t| t.0 == price));
        c.panes[0].scale.range = (1000.0, 2000.0);
        assert!(!c.render_over(1_800_000_000_000).texts.iter().any(|t| t.text == price || t.text.contains(':') && t.x > 900.0));
    }

    #[test]
    fn a_name_goes_with_the_value_the_crosshair_covers() {
        let mut c = chart();
        c.set_studies("rsi:14");
        for bits in [NAMES, NAMES | VALUES] {
            c.set_styles(&format!("chart/labels={bits}"));
            c.pointer_leave();
            let all = names(&mut c);
            let y = all.iter().find(|n| n.0 == "RSI 14").unwrap().1;
            c.pointer_move(300.0, y + 5.0);
            assert_eq!(names(&mut c).iter().map(|n| n.0.as_str()).collect::<Vec<_>>(), ["EMA 12", "EMA 25", "Volume"], "gone under the crosshair's price");
            c.pointer_move(300.0, y + 14.0);
            assert_eq!(names(&mut c), all, "back beside it");
            c.set_styles(&format!("chart/labels={}", bits | NO_CROSS_PRICE));
            c.pointer_move(300.0, y);
            assert_eq!(names(&mut c), all, "nothing covers it with the crosshair's price off");
        }
    }

    #[test]
    fn the_best_bid_and_ask_stand_either_side_of_the_price_now() {
        let mut c = chart();
        let close = c.bar(c.total_bars() - 1).unwrap().close;
        c.set_countdown(true);
        for (bid, ask, inverted) in [(close - 0.01, close, false), (close, close + 0.01, false), (close - 0.01, close, true), (close, close + 0.01, true)] {
            c.set_styles(&format!("chart/labels={QUOTES}"));
            c.set_invert_scale(inverted);
            c.set_quote(bid, ask);
            let all = on_axis(&mut c);
            let at = |c: &mut Chart, name: &str| names(c).into_iter().find(|n| n.0 == name).unwrap();
            let (mut over, mut under) = (at(&mut c, "Ask"), at(&mut c, "Bid"));
            assert_eq!((over.2.clone().unwrap(), under.2.clone().unwrap()), (c.price_text(ask, 0.0), c.price_text(bid, 0.0)));
            if inverted {
                std::mem::swap(&mut over, &mut under);
            }
            let inside: Vec<_> = all.iter().filter(|t| t.1 > over.1 + 1.0 && t.1 < under.1 - 1.0).map(|t| t.0.clone()).collect();
            assert!(inside.len() == 2 && inside[0] == c.price_text(close, 0.0) && inside[1].contains(':'), "the price and its countdown between them: {inside:?}");
        }
        // Not of a bar replay's moment, nor of bars far back, nor once the book is gone.
        let said = |c: &mut Chart| names(c).iter().any(|n| n.0 == "Bid" || n.0 == "Ask");
        c.set_replay(true);
        assert!(!said(&mut c));
        c.set_replay(false);
        c.set_apart(true);
        assert!(!said(&mut c));
        c.set_apart(false);
        assert!(said(&mut c));
        c.set_quote(f64::NAN, f64::NAN);
        assert!(!said(&mut c));
        c.set_quote(close - 0.01, close);
        c.set_styles("");
        assert!(!said(&mut c), "off as it comes");
    }

    #[test]
    fn a_quote_draws_its_lines_over_the_chart_and_leaves_the_chart_as_it_is() {
        let mut c = chart();
        let ink = Color::parse("#0102fa").unwrap();
        assert!(c.set_theme_value("bull", "#0102fa"));
        c.set_styles(&format!("chart/labels={QUOTE_LINES};price/lastUp=#00ff00,1;price/lastDown=#00ff00,1"));
        c.render_base(1);
        c.render_over(1);
        let none = painted(c.over(), ink);
        let bid = c.panes[0].scale.price(200.0);
        c.set_quote(bid, f64::NAN);
        assert!(!c.needs_render(2) && c.needs_over(2), "only the layer over the chart");
        c.render_over(2);
        let whole = painted(c.over(), ink) - none;
        assert!(whole > 0);
        // A position's tag on its row: the line stops at it and goes on from its other end.
        let mut line = DrawingShape::new(Some(-2_000_000), DrawingKind::Horizontal, vec![Anchor { time: c.times[c.times.len() - 1], price: bid }]);
        line.label = Some("SHORT 0.0022 +$0.41".into());
        line.style = DrawingStyle::from_pairs([("compact", "1"), ("color", "#ff4d5e"), ("textBg", "#ff4d5e")]);
        c.set_drawings(vec![line]);
        c.render_base(3);
        c.render_over(3);
        let cut = painted(c.over(), ink) - none;
        assert!(cut > 0 && cut < whole, "{cut} of {whole}");
        c.set_quote(c.panes[0].scale.price(-50.0), f64::NAN);
        c.render_over(4);
        assert_eq!(painted(c.over(), ink), none, "none for a price out of sight");
    }

    #[test]
    fn a_scale_in_per_cent_counts_from_the_first_bar_on_screen_and_moves_nothing() {
        let mut c = chart();
        c.set_studies("ema:20");
        c.set_styles(&format!("chart/labels={};chart/grid=#112233,1", VALUES | HIGH_LOW));
        let grid = Color::parse("#112233").unwrap();
        c.render_base(1);
        let (width, legend, range) = (c.axis_width, c.legend(), c.panes[0].scale.range);
        for (percent, add, unit) in [(true, -100.0, "%"), (false, 0.0, "")] {
            c.set_scale_ways(percent, !percent, false, false);
            for back in [0.0, 300.0] {
                c.time.pan(back);
                c.touch();
                let volume = format_volume(c.bar(c.total_bars() - 1).unwrap().volume);
                let all: Vec<_> = on_axis(&mut c).into_iter().filter(|t| t.0 != volume).collect();
                let from = c.time.visible().0.round().max(0.0) as usize;
                let base = c.bar(from).unwrap().close;
                assert!(back == 0.0 || from < 400, "scrolled back");
                let share = |v: f64| v / base * 100.0 + add;
                let last = c.bar(c.total_bars() - 1).unwrap().close;
                assert!(all.iter().any(|t| t.0 == format!("{}{unit}", format_price(share(last), Some(2)))), "the price now: {all:?}");
                assert!(all.iter().all(|t| t.0.contains(':') || t.0.ends_with('%') == percent), "{all:?}");
                // Each tick a round figure, where the price it stands for is.
                let read = |t: &str| t.trim_end_matches('%').replace(',', "").parse::<f64>().unwrap();
                let ticks: Vec<_> = c.frame.texts.iter().filter(|t| t.background.is_none() && t.color == c.theme.text && t.x > c.panes[0].plot.right() && t.y < c.panes[0].plot.bottom() && !t.text.contains(':')).map(|t| (read(&t.text), t.y)).collect();
                assert!(ticks.len() > 3, "{all:?}");
                for (v, y) in ticks {
                    let price = (v - add) / 100.0 * base;
                    assert!((c.panes[0].scale.y(price) as f32 - y).abs() < 1.5 || (v * 4.0).fract().abs() > 1e-6, "{v} at {y}");
                }
                assert!(painted(&c.frame, grid) > 0);
                assert_eq!(c.axis_width, width, "as wide wherever it counts from");
            }
            c.show_newest();
            c.render_base(2);
            assert_eq!(c.panes[0].scale.range, range, "the prices stand where they stood");
            assert_eq!(c.legend(), legend, "and the legend tells prices");
            let y = c.panes[0].scale.y(c.bar(c.total_bars() - 1).unwrap().close) as f32 - 60.0;
            c.pointer_move(300.0, y);
            c.render_over(3);
            let under = c.axis_text(Group::Price, c.panes[0].scale.price(f64::from(y)));
            assert!(c.over().texts.iter().any(|t| t.text == under) && under.ends_with('%') == percent, "the crosshair's too");
            c.pointer_leave();
        }
        c.set_scale_ways(false, false, false, false);
        assert!(on_axis(&mut c).iter().all(|t| !t.0.ends_with('%')), "prices again");
    }

    #[test]
    fn a_scale_in_per_cent_reads_its_own_first_bar_as_nothing() {
        let mut c = chart();
        c.set_scale_ways(true, false, false, false);
        c.render_base(1);
        let first = c.bar(c.time.visible().0.round().max(0.0) as usize).unwrap().close;
        assert_eq!(c.axis_text(Group::Price, first), "0.00%");
        assert_eq!(c.axis_text(Group::Price, first * 1.5), "50.00%");
        assert_eq!(c.axis_text(Group::Price, first * 20.0), "1,900.00%");
        assert_eq!(c.axis_text(Group::Pct, 48.0), c.format_value(Group::Pct, 48.0), "the panes below keep their own");
        c.set_scale_ways(false, true, false, false);
        assert_eq!(c.axis_text(Group::Price, first), "100.00");
        // Zoomed in until a label's hundredth is taller than the space between two: decimals enough to tell them apart.
        for _ in 0..60 {
            c.zoom_price(0, 0.8, None);
        }
        c.render_base(2);
        let (ticks, _, decimals) = c.ticks(&c.panes[0]);
        let said: Vec<_> = ticks.iter().map(|v| c.count_text(*v, decimals.unwrap())).collect();
        assert!(said.len() > 3 && said.windows(2).all(|w| w[0] != w[1]), "{said:?}");
    }

    #[test]
    fn a_scale_for_the_bars_alone_leaves_the_indicators_out() {
        let mut c = chart();
        c.set_formula("fx:1", "Far", "pane\t0\nplot\tline\t-\t15\t0\t0\t0\tLine\n", &vec![9_000.0; 500], false);
        c.set_studies("fx:1,rsi:14");
        c.render_base(1);
        let (all, pct) = (c.panes[0].scale.range, c.panes[1].scale.range);
        assert_eq!(all.1, 9_000.0, "its line is on the price, far over the bars");
        c.set_scale_ways(false, false, true, false);
        c.render_base(2);
        let (i0, i1) = c.visible_indices(0.0);
        let bars = c.joined_bar(i0, i1).unwrap();
        assert_eq!(c.panes[0].scale.range, (bars.low, bars.high));
        assert_eq!(c.panes[1].scale.range, pct, "the panes below as they were");
        c.set_scale_ways(false, false, false, false);
        c.render_base(3);
        assert_eq!(c.panes[0].scale.range, all);
        assert!(c.auto_scale());
    }

    #[test]
    fn locked_to_the_bars_width_the_prices_zoom_with_them() {
        for log in [false, true] {
            let mut c = chart();
            c.set_log_scale(log);
            c.set_studies("rsi:14");
            c.render_base(1);
            let fitted = c.panes[0].scale.range;
            let shape = |c: &Chart| {
                let s = c.panes[0].scale;
                (s.range.1 - s.range.0) / (s.height * (1.0 - s.margins.0 - s.margins.1)) * c.time.bar_spacing
            };
            c.set_scale_ways(false, false, false, true);
            c.render_base(2);
            assert_eq!(c.panes[0].scale.range, fitted, "locking moves nothing");
            assert!(!c.auto_scale(), "but it follows the bars no more");
            let want = shape(&c);
            let same = |c: &Chart, what: &str| assert!((shape(c) / want - 1.0).abs() < 1e-6, "{what}: {} for {want}", shape(c));
            let last = c.bar(c.total_bars() - 1).unwrap().close;
            let y = |c: &Chart| c.panes[0].scale.y(last);
            // The newest bar stands still, and so does its price.
            let (x0, y0, spacing) = (c.time.x((c.total_bars() - 1) as f64), y(&c), c.time.bar_spacing);
            c.wheel(300.0, 150.0, 0.0, -300.0, false);
            c.render_base(3);
            same(&c, "zoomed in");
            assert!(c.time.bar_spacing > spacing * 1.5 && (c.time.x((c.total_bars() - 1) as f64) - x0).abs() < 1e-6 && (y(&c) - y0).abs() < 1e-6);
            // On the price axis the bars go along.
            let spacing = c.time.bar_spacing;
            c.wheel(c.plot_width() + 10.0, 100.0, 0.0, 200.0, false);
            c.render_base(4);
            same(&c, "zoomed on the price axis");
            assert!(c.time.bar_spacing < spacing * 0.8);
            // The pane's height, the time axis, and a pan: the shape stays.
            c.resize(1200.0, 420.0, 1.0);
            c.render_base(5);
            same(&c, "resized");
            c.set_view(3.0, 5.0);
            c.render_base(6);
            same(&c, "set from elsewhere");
            c.wheel(300.0, 150.0, -300.0, 0.0, false);
            c.render_base(7);
            same(&c, "scrolled");
            assert!(c.last_shown() + 1 < c.total_bars(), "back");
            // Scrolled back, a zoom is about the pointer, its price with it.
            let under = (c.time.logical(300.0), c.panes[0].scale.price(150.0));
            c.wheel(300.0, 150.0, 0.0, -200.0, false);
            c.render_base(8);
            same(&c, "zoomed at the pointer");
            assert!((c.time.logical(300.0) - under.0).abs() < 1e-6, "{} for {}", c.time.logical(300.0), under.0);
            assert!((c.panes[0].scale.price(150.0) / under.1 - 1.0).abs() < 1e-9, "{} for {}", c.panes[0].scale.price(150.0), under.1);
            // Another market's bars are fitted, and held as fitted.
            let bars: Vec<_> = c.candles().iter().map(|b| Candle { open: b.open * 40.0, high: b.high * 40.0, low: b.low * 40.0, close: b.close * 40.0, ..*b }).collect();
            c.set_candles(bars);
            c.reset_view();
            c.render_base(9);
            let s = c.panes[0].scale;
            let last = c.bar(c.total_bars() - 1).unwrap().close;
            assert!(s.y(last) > s.top && s.y(last) < s.top + s.height && !c.auto_scale());
            // Unlocked, it fits the bars again.
            c.set_scale_ways(false, false, false, false);
            c.render_base(10);
            assert!(c.auto_scale());
        }
    }

    #[test]
    fn a_locked_chart_without_bars_waits_for_them() {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1000.0, 600.0, 1.0);
        c.set_scale_ways(false, false, false, true);
        c.render_base(1);
        c.set_candles(chart().candles().to_vec());
        c.render_base(2);
        let (s, last) = (c.panes[0].scale, c.bar(c.total_bars() - 1).unwrap().close);
        assert!(s.y(last) > s.top && s.y(last) < s.top + s.height, "{:?}", s.range);
    }

    #[test]
    fn a_date_on_the_time_axis_says_its_day_of_the_week() {
        let mut c = chart();
        let dates = |c: &mut Chart| {
            let foot = c.time_axis_top();
            c.render(1_800_000_000_000).texts.iter().filter(|t| t.y > foot).map(|t| t.text.clone()).collect::<Vec<_>>()
        };
        let plain = dates(&mut c);
        assert!(plain.iter().any(|d| d.parse::<u32>().is_ok()), "{plain:?}");
        c.set_styles(&format!("chart/labels={WEEKDAYS}"));
        let named = dates(&mut c);
        assert_eq!(plain.len(), named.len(), "as many labels");
        for (a, b) in plain.iter().zip(&named) {
            let day = b.split_once(' ');
            assert!(if a.parse::<u32>().is_ok_and(|d| d < 32) { day.is_some_and(|(w, d)| ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].contains(&w) && d == a) } else { a == b }, "{a} as {b}");
        }
    }

    #[test]
    fn a_name_gives_way_to_a_position_s_tag() {
        for (left_scale, flip) in [(false, true), (true, false), (false, false), (true, true)] {
            let mut c = chart();
            c.set_studies("ema:20");
            c.set_axis_left(left_scale);
            c.set_styles(&format!("chart/labels={NAMES}"));
            c.render(1_800_000_000_000);
            let y = names(&mut c).iter().find(|n| n.0 == "EMA 20").unwrap().1;
            let mut hold = |dy: f32| {
                let price = c.panes[0].scale.price(f64::from(y + dy));
                let mut line = DrawingShape::new(Some(-2_000_000), DrawingKind::Horizontal, vec![Anchor { time: c.times[c.times.len() - 1], price }]);
                line.label = Some("SHORT 0.0022 +$0.41".into());
                line.style = DrawingStyle::from_pairs([("compact", "1"), ("color", "#ff4d5e"), ("textBg", "#ff4d5e"), ("flip", if flip { "1" } else { "0" })]);
                c.set_drawings(vec![line]);
                c.render(1_800_000_000_000);
                names(&mut c).iter().any(|n| n.0 == "EMA 20")
            };
            // The tag stands beside the scale, or at the plot's other end, where it is in no name's way.
            assert_eq!(hold(6.0), left_scale == flip, "scale left {left_scale}, tag right {flip}");
            assert!(hold(40.0), "none in its way");
        }
    }

    #[test]
    fn a_long_name_is_cut_and_the_names_stand_at_the_scale_on_either_side() {
        for (width, most) in [(1000.0, NAME_CHARS + 1), (320.0, 16)] {
            let mut c = chart();
            c.set_formula("fx:1", "A script with a very long name of its own", "pane\t0\nplot\tline\t-\t15\t0\t0\t0\tLine\n", &vec![110.0; 500], false);
            c.resize(width, 600.0, 1.0);
            c.set_styles(&format!("chart/labels={NAMES}"));
            for left in [false, true] {
                c.set_axis_left(left);
                c.render(1_800_000_000_000);
                let said = names(&mut c);
                let long = said.iter().find(|n| n.0.starts_with("A script")).unwrap();
                let letters = long.0.chars().count();
                assert!(long.0.ends_with('…') && letters <= most && letters > 8, "{} at {width}", long.0);
                assert!(said.iter().any(|n| n.0 == "Volume"));
            }
        }
    }

    #[test]
    fn labels_make_room_for_the_price_now_which_stays_at_its_own() {
        let mut c = chart();
        c.resize(1000.0, 1400.0, 1.0);
        c.set_studies("ema:3,ema:5,ema:8,ema:13,rsi:14");
        c.set_styles(&format!("chart/labels={}", VALUES | EDGES | HIGH_LOW | DAY_CLOSE | NAMES));
        let n = c.total_bars();
        let mut kept = 0;
        for back in 0..160 {
            c.set_edge_time(c.bar(n - 1 - back).unwrap().time);
            c.render(1_800_000_000_000);
            let (pane, h, right) = (c.panes[0], c.theme.font_px + 6.0, c.panes[0].plot.right());
            let y = pane.scale.y(c.bar(n - 1).unwrap().close) as f32;
            let now = c.price_text(c.bar(n - 1).unwrap().close, 0.0);
            let f = c.render(1_800_000_000_000);
            let clipped: Vec<_> = f.texts.iter().filter(|t| t.y < pane.plot.bottom() && t.align == Align::Left).filter_map(|t| t.clip.map(|r| (t, r))).collect();
            for axis in [true, false] {
                let mut ys: Vec<f32> = clipped.iter().filter(|(t, r)| if axis { t.x > right } else { t.x < right && (r.right() - right).abs() < 0.1 }).map(|(t, _)| t.y).collect();
                ys.sort_by(f32::total_cmp);
                assert!(axis || !ys.is_empty());
                assert!(ys.windows(2).all(|w| w[1] - w[0] > h - 0.1 || axis && w[1] - w[0] > 10.0), "clear of one another, {back} back: {ys:?}");
            }
            let price = clipped.iter().find(|(t, _)| t.x > right && t.text == now).unwrap().0.y;
            assert!(clipped.iter().any(|(t, _)| t.x > right && t.text.contains(':') && (t.y - price - h).abs() < 0.02), "{back} back: the countdown right under it");
            // With room over it for those above, the price is where its line is, to half a pixel.
            if y > pane.plot.y + h * 9.0 && y < pane.plot.bottom() {
                kept += 1;
                assert!(clipped.iter().any(|(t, _)| t.x > right && t.text == now && (t.y - y).abs() < 0.51), "{back} back: the price at {y}");
            }
        }
        assert!(kept > 20, "{kept}");
    }

    #[test]
    fn no_label_is_clipped_to_less_than_nothing_wherever_the_crosshair_is() {
        let mut c = chart();
        c.set_studies("ema:3,ema:5,ema:8,rsi:14");
        c.set_styles(&format!("chart/labels={}", VALUES | EDGES | OVERLAPPING));
        for y in 0..590 {
            c.pointer_move(300.0, y as f32);
            let f = c.render(1_800_000_000_000);
            assert!(f.texts.iter().filter_map(|t| t.clip).all(|r| r.h >= 0.0 && r.w >= 0.0), "at {y}");
        }
    }

    #[test]
    fn the_guides_are_boxed_at_their_own_levels_and_go_with_them() {
        let mut c = chart();
        c.set_studies("rsi:14");
        let mut boxed = |styles: &str| {
            c.set_styles(styles);
            c.render(1_800_000_000_000);
            let (right, border) = (c.panes[0].plot.right(), c.theme.border);
            let pane = *c.panes.iter().find(|p| p.group == Group::Pct).unwrap();
            let f = c.render(1_800_000_000_000);
            let at = |level: f64| {
                let y = pane.scale.y(level) as f32;
                (0..f.vertex_count()).any(|v| f.positions[v * 2] > right + 2.0 && (f.positions[v * 2 + 1] - (y - 8.5)).abs() < 1.0 && f.colors[v] == [border.r, border.g, border.b, border.a])
            };
            [20.0, 30.0, 70.0, 80.0].map(at)
        };
        assert_eq!(boxed(""), [true, false, false, true]);
        assert_eq!(boxed("pct/lower=30;pct/upper=70"), [false, true, true, false], "where the reader put them");
        assert_eq!(boxed("pct/guides=,,1"), [false; 4], "none without the lines");
        assert_eq!(boxed("pct/guideTags=,,1"), [false; 4], "the lines alone");
    }

    #[test]
    fn a_pointer_moving_and_a_second_gone_by_redraw_their_own_layer_alone() {
        let now = 1_800_000_000_500;
        let mut c = chart();
        c.set_studies("rsi:14");
        let flat = |f: &Frame| (f.positions.clone(), f.colors.clone(), f.texts.clone());
        // The chart and the layer over it, one after the other, are the whole of it in one frame.
        let whole = |c: &mut Chart, now: i64| {
            let (mut p, mut k, mut t) = flat(c.render_base(now));
            let over = flat(c.render_over(now));
            // Its dashed lines are kept as lines: dashed as the whole has them, they come first in it.
            let mut dashed = Frame::default();
            dashed.begin(c.width, c.height, c.dpr, c.theme.background);
            for s in &c.over().strokes {
                dashed.dashed_line(s.from.0, s.from.1, s.to.0, s.to.1, s.width, s.color, s.dash, s.gap);
            }
            p.extend(dashed.positions);
            k.extend(dashed.colors);
            p.extend(over.0);
            k.extend(over.1);
            t.extend(over.2);
            assert!((p, k, t) == flat(c.render(now)));
        };
        whole(&mut c, now);
        assert!(!c.needs_render(now) && !c.needs_over(now), "nothing to draw");
        c.pointer_move(200.0, 120.0);
        assert!(!c.needs_render(now) && c.needs_over(now), "the crosshair alone");
        whole(&mut c, now);
        // Onto an alert, which is drawn whole while the pointer is on it, along it, and off again.
        let price = c.price_at_y(200.0);
        c.set_alerts(vec![AlertLine::at(1, price)]);
        whole(&mut c, now);
        for (x, y, chart) in [(300.0, 200.0, true), (320.0, 200.0, false), (320.0, 100.0, true), (330.0, 100.0, false)] {
            c.pointer_move(x, y);
            assert_eq!(c.needs_render(now), chart, "at {x}, {y}");
            whole(&mut c, now);
        }
        // Another chart's crosshair, and the pointer gone.
        c.pointer_leave();
        assert!(!c.needs_render(now) && c.needs_over(now));
        whole(&mut c, now);
        c.set_linked_crosshair(Some(c.candles()[400].open_time));
        assert!(!c.needs_render(now) && c.needs_over(now));
        whole(&mut c, now);
        // The countdown, a second on; and nothing at all where none is written.
        assert!(!c.needs_over(now + 400));
        assert!(!c.needs_render(now + 1000) && c.needs_over(now + 1000));
        whole(&mut c, now + 1000);
        c.set_styles("chart/labels=2");
        whole(&mut c, now + 1000);
        assert!(!c.needs_render(now + 9000) && !c.needs_over(now + 9000));
        // A tool in hand draws what it is placing.
        c.set_tool(Some(DrawingKind::Trendline));
        whole(&mut c, now);
        c.pointer_move(210.0, 130.0);
        assert!(c.needs_render(now));
    }

    #[test]
    fn a_study_in_a_pane_of_its_own_has_its_own_guides_once_a_level_is_set() {
        let now = 1_800_000_000_000;
        for (id, group) in [("atr:14", Group::Atr), ("macd:12:26:9", Group::Macd), ("volumedelta:0", Group::Delta), ("cvd:0:0:0", Group::Cvd)] {
            let mut c = chart();
            c.set_studies(id);
            let mut look = |styles: &str| {
                c.set_styles(styles);
                c.render(now);
                (c.guides().iter().map(|g| (c.panes[g.pane].group, g.level, g.boxed)).collect::<Vec<_>>(), c.panes.iter().find(|p| p.group == group).unwrap().scale.range)
            };
            let (none, (lo, hi)) = look("");
            assert!(none.is_empty(), "{id}: none until asked for");
            let (up, down) = (hi + (hi - lo) * 0.4, lo - (hi - lo) * 0.4);
            let (both, (low, high)) = look(&format!("{id}/upper={up};{id}/lower={down}"));
            assert_eq!(both, [(group, down, true), (group, up, true)], "{id}");
            assert!(low <= down && high >= up, "{id}: the pane makes room for them");
            assert_eq!(look(&format!("{id}/upper={up};{id}/guideTags=,,1")).0, [(group, up, false)], "{id}: the line alone");
            assert_eq!(look(&format!("{id}/upper={up};{id}/guides=,,1")), (vec![], (lo, hi)), "{id}: none, and no room held");
            let far = look(&format!("{id}/upper={}", hi + (hi - lo) * 1e6)).1;
            assert_eq!(far, (lo, hi), "{id}: one set for another market does not flatten this one");
        }
        // Two in one pane, each with its own; and one drawn over the bars has none.
        let mut c = chart();
        c.set_studies("atr:14,atr:20,ema:20,rsi:14,stochrsi:14:14:3:3");
        c.render(now);
        let hi = c.panes.iter().find(|p| p.group == Group::Atr).unwrap().scale.range.1;
        let (one, two) = (hi * 1.3, hi * 1.1);
        c.set_styles(&format!("atr:14/upper={one};atr:20/upper={two};ema:20/upper=1"));
        c.render(now);
        let mut seen: Vec<_> = c.guides().iter().map(|g| (c.panes[g.pane].group, g.level)).collect();
        seen.sort_by(|a, b| a.1.total_cmp(&b.1));
        assert_eq!(seen, [(Group::Atr, two), (Group::Atr, one), (Group::Pct, 20.0), (Group::Pct, 80.0)], "the pair RSI and Stochastic RSI share, once");
        assert!(c.panes.iter().find(|p| p.group == Group::Atr).unwrap().scale.range.1 >= one);
        c.set_pct_apart(true);
        c.render(now);
        assert_eq!(c.guides().iter().filter(|g| g.level == 80.0).map(|g| c.panes[g.pane].group).collect::<Vec<_>>(), [Group::Pct, Group::Stoch], "parted, each pane has it");
    }

    #[test]
    fn labels_stand_clear_of_each_other_or_at_their_own_price() {
        let mut c = chart();
        let close = c.candles.last().unwrap().close;
        c.set_alerts(vec![AlertLine::at(1, close + 0.05)]);
        let (last, alert) = (c.price_text(close, 0.0), c.price_text(close + 0.05, 0.0));
        let find = |list: &[(String, f32)], text: &str| list.iter().find(|t| t.0 == text).map(|t| t.1);
        let stacked = on_axis(&mut c);
        assert!((find(&stacked, &last).unwrap() - find(&stacked, &alert).unwrap()).abs() >= c.theme.font_px + 5.9);
        c.set_styles(&format!("chart/labels={OVERLAPPING}"));
        let y = c.panes[0].scale.y(close) as f32;
        let f = c.render(1_800_000_000_000);
        let own = f.texts.iter().find(|t| t.text == last && t.x > 900.0).unwrap();
        assert!((own.y - y).abs() < 0.51, "the price's own at its price, whole");
        // Words are set from their box as it lands on the screen's pixels: each apart, they would stand off its middle.
        for dpr in [1.0, 1.25, 1.5, 2.0] {
            c.resize(1000.0, 600.0, dpr);
            let (right, foot, half) = (c.panes[0].plot.right(), c.time_axis_top(), (c.theme.font_px + 6.0) / 2.0);
            let f = c.render(1_800_000_000_000);
            let tops: Vec<f32> = f.texts.iter().filter(|t| t.x > right && t.y < foot && (t.text == last || t.text.contains(':'))).map(|t| (t.y - half) * dpr).collect();
            assert!(tops.len() >= 2 && tops.iter().all(|v| (v - v.round()).abs() < 0.01), "{tops:?} at {dpr}");
        }
        c.resize(1000.0, 600.0, 1.0);
        let f = c.render(1_800_000_000_000);
        assert!(f.texts.iter().filter(|t| t.text == alert && t.x > 900.0).all(|t| t.clip.is_some_and(|c| c.h == 0.0)), "the one under it writes nothing through it");
        c.set_styles(&format!("chart/labels={NO_ALERTS}"));
        assert_eq!(find(&on_axis(&mut c), &alert), None);
    }

    #[test]
    fn scrolled_back_the_live_volume_stays_and_the_old_one_is_outlined() {
        let mut c = chart();
        let b = candles(501)[500];
        c.set_styles("volume/values=1;volume/edge=1");
        c.set_live(Some(LiveBar { open_time: b.open_time, open: b.open, high: b.high, low: b.low, close: b.close, volume: 101_680.0, closed: false }));
        let texts = |c: &mut Chart, text: &str| {
            let right = c.panes[0].plot.right();
            c.render(1_800_000_000_000).texts.iter().filter(|t| t.x > right && t.text == text).map(|t| (t.y, t.color)).collect::<Vec<_>>()
        };
        assert_eq!(texts(&mut c, "101.68K").len(), 1, "at the end: the live one alone");
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_move(700.0, 200.0);
        c.pointer_up(700.0, 200.0);
        let shown = c.last_shown();
        assert!(shown < 499);
        let old = format_volume(c.bar(shown).unwrap().volume);
        let (live, old) = (texts(&mut c, "101.68K"), texts(&mut c, &old));
        assert_eq!((live.len(), old.len()), (1, 1));
        // Filled, words stand out of the colour; outlined, they are the colour. Never one over the other.
        assert!(live[0].1 != old[0].1 && (live[0].0 - old[0].0).abs() >= c.theme.font_px + 5.9, "{live:?} {old:?}");
        // The old one alone turned off, then the live one alone.
        c.set_styles("volume/values=1");
        assert_eq!(texts(&mut c, "101.68K").len(), 1);
        c.set_styles("volume/edge=1");
        assert_eq!(texts(&mut c, "101.68K").len(), 0);
    }

    #[test]
    fn a_trading_line_is_named_at_its_right_end_and_priced_on_the_axis() {
        let mut c = chart();
        let price = c.panes[0].scale.price(180.0);
        let mut line = DrawingShape::new(Some(-2_000_000), DrawingKind::Horizontal, vec![Anchor { time: c.times[10], price }]);
        line.label = Some("Long 0.01 · +$2.10 (+0.30%) ≈ −".into());
        line.style = DrawingStyle::from_pairs([("labelRight", "1"), ("priceLabels", "1"), ("dash", "dashed"), ("live", "entry"), ("textBg", "#000000")]);
        c.set_drawings(vec![line]);
        let frame = c.render(1_800_000_000_000).clone();
        let t = frame.texts.iter().find(|t| t.text.starts_with("Long 0.01")).expect("the line's label");
        let priced = format_price(price, Some(c.precision()));
        assert!(t.align == Align::Right && !t.text.contains(&priced), "named at the right, without its price: {:?}", t.text);
        assert!(frame.texts.iter().any(|x| x.text == priced && x.x > c.panes[0].plot.right()), "its price a tag on the axis");
    }

    #[test]
    fn nothing_is_written_across_a_position_s_tag() {
        let mut c = chart();
        let bars = c.candles()[c.candles().len() - 40..].to_vec();
        let levels = |low: f64| (0..40).map(|k| (low - 10.0 + f64::from(k) * 0.5, 100.0 + f64::from(k), 50.0)).collect::<Vec<_>>();
        c.set_footprint(bars.iter().map(|b| footprint::Bar { time: b.open_time, levels: levels(b.low), ..Default::default() }).collect(), 0.5, false);
        c.set_footprint_options("bidask;1;1;1");
        c.set_footprint_shown(true);
        let before = c.render(1_800_000_000_000).texts.clone();
        // On a row of numbers near the tag's place at the left, with a note of the reader's drawn after it there.
        let row = before.iter().filter(|t| t.x > 20.0 && t.x < 150.0 && t.y > 60.0 && t.clip.is_some()).map(|t| t.y).next().expect("a number at the left");
        let at = |c: &Chart, y: f32| vec![Anchor { time: c.times[c.times.len() - 1], price: c.panes[0].scale.price(f64::from(y)) }];
        let mut line = DrawingShape::new(Some(-2_000_000), DrawingKind::Horizontal, at(&c, row));
        line.label = Some("SHORT 0.0022 +$0.41".into());
        line.style = DrawingStyle::from_pairs([("compact", "1"), ("priceLabels", "1"), ("color", "#ff4d5e"), ("textBg", "#ff4d5e")]);
        let mut note = DrawingShape::new(Some(7), DrawingKind::Horizontal, at(&c, row));
        note.label = Some("a note".into());
        c.set_drawings(vec![line, note]);
        let after = c.render(1_800_000_000_000).texts.clone();
        let tag = after.iter().position(|t| t.text.starts_with("SHORT")).expect("the tag's words");
        assert!(after[tag].background.is_some(), "they bring their box with them");
        assert!(after.iter().position(|t| t.text == "a note").is_some_and(|k| k < tag), "over the reader's own drawings, whichever came first");
        let (w, h) = (19.0 * 12.0 * 0.6 + 14.0, 12.0);
        let under = |texts: &[crate::paint::TextCmd]| texts.iter().filter(|t| t.text != "a note" && !t.text.is_empty() && !t.text.starts_with("SHORT") && t.x > 14.0 && t.x < w && (t.y - row).abs() < h / 2.0).count();
        assert!(under(&before) > 0, "numbers were there");
        assert_eq!(under(&after), 0, "and give way to it");
        let far = |texts: &[crate::paint::TextCmd]| texts.iter().filter(|t| !t.text.is_empty() && t.x < 900.0 && (t.y - row).abs() > 40.0).count();
        assert!(far(&before) > 0 && far(&before) == far(&after), "the rows it does not touch keep theirs");
    }

    #[test]
    fn a_preview_gives_way_to_an_order_line_beside_it() {
        let mut c = chart();
        // A preview following the pointer sits right under it, an order 4 px away: the order is the one taken.
        let mut ghost = DrawingShape::new(Some(-2_000_003), DrawingKind::Horizontal, vec![Anchor { time: c.times[10], price: c.panes[0].scale.price(300.0) }]);
        ghost.style = DrawingStyle::from_pairs([("live", "draft"), ("under", "1")]);
        let order = DrawingShape::new(Some(-2_000_004), DrawingKind::Horizontal, vec![Anchor { time: c.times[10], price: c.panes[0].scale.price(304.0) }]);
        c.set_drawings(vec![order, ghost]);
        c.render(1_800_000_000_000);
        assert_eq!(c.drawing_at(500.0, 300.0), Some(-2_000_004), "the order beside it");
        assert_eq!(c.drawing_at(500.0, 292.0), Some(-2_000_003), "with nothing else in reach (8 px), the preview");
    }

    #[test]
    fn clicking_a_level_selects_it_and_delete_asks_to_remove_it() {
        let mut c = chart();
        let price = c.panes[0].scale.price(180.0);
        c.set_drawings(vec![DrawingShape::new(Some(7), DrawingKind::Horizontal, vec![Anchor { time: c.times[10], price }])]);
        c.render(1_800_000_000_000);
        click(&mut c, 50.0, 183.0);
        assert_eq!(c.take_events(), vec![Event::SelectionChanged(Some(7))]);
        assert!(c.key("Delete"));
        assert_eq!(c.take_events(), vec![Event::DeleteRequested(7)]);
        assert!(c.key("Escape"));
        assert!(!c.key("Escape"), "nothing left to cancel");
    }

    #[test]
    fn a_right_click_finds_the_readers_drawing_locked_or_not() {
        let mut c = chart();
        let price = c.panes[0].scale.price(180.0);
        let mut level = DrawingShape::new(Some(7), DrawingKind::Horizontal, vec![Anchor { time: c.times[10], price }]);
        level.style.set("locked", "true");
        let mut page = DrawingShape::new(Some(-5), DrawingKind::Horizontal, vec![Anchor { time: c.times[10], price: c.panes[0].scale.price(300.0) }]);
        page.style.set("locked", "true");
        c.set_drawings(vec![level, page]);
        c.render(1_800_000_000_000);
        assert_eq!(c.drawing_at(50.0, 183.0), None, "a locked one is not picked");
        assert_eq!(c.drawing_menu_at(50.0, 183.0), Some(7), "but its menu opens");
        assert_eq!(c.drawing_menu_at(50.0, 300.0), None, "the page's own lines have none");
        assert_eq!(c.drawing_menu_at(50.0, 240.0), None);
    }

    #[test]
    fn a_circle_is_picked_by_its_ring_and_a_locked_drawing_not_at_all() {
        let mut c = chart();
        let price = c.panes[0].scale.price(180.0);
        let mut circle = DrawingShape::new(Some(3), DrawingKind::Circle, vec![Anchor { time: c.times[400], price }]);
        circle.label = Some("1".into());
        c.set_drawings(vec![circle.clone()]);
        c.render(1_800_000_000_000);
        let (x, y) = c.place(&c.drawings[0], false).unwrap().points[0];
        click(&mut c, x + 11.0, y);
        assert_eq!(c.take_events(), vec![Event::SelectionChanged(Some(3))], "on its ring");
        assert!(c.key("Escape"));
        c.take_events();
        circle.style.locked = true;
        c.set_drawings(vec![circle]);
        c.render(1_800_000_000_000);
        click(&mut c, x + 11.0, y);
        assert!(!c.take_events().iter().any(|e| matches!(e, Event::SelectionChanged(Some(_)))), "a locked one is only shown");
    }

    #[test]
    fn the_liquidation_feed_stacks_the_newest_hit_at_the_foot() {
        let mut c = chart();
        let now = 1_800_000_000_000;
        let quiet = c.render(now).vertex_count();
        assert_eq!(c.render_feed(now).vertex_count(), 0, "no hit, nothing on the feed's layer");

        c.push_liquidation(2_000_000.0, true, 0, now);
        assert!(!c.needs_render(now + 100), "a hit leaves the chart under it as it was drawn");
        assert!(c.needs_feed(now + 100), "and slides in on a layer of its own");
        let frame = c.render_feed(now + 100);
        let (texts, icons) = (frame.texts.clone(), frame.icons.len());
        assert!(frame.vertex_count() > 0, "the hit is drawn");
        assert!(texts.iter().any(|t| t.text == "LONG $2.0M"), "says which side was closed out, and how big it was");
        assert_eq!(icons, 1, "with the venue's mark beside the figure");
        assert_eq!(c.render(now + 100).vertex_count(), quiet, "and none of it is drawn with the chart");
        assert!(c.needs_feed(now + 400), "it moves to where it settles");
        c.render_feed(now + 400);
        assert!(!c.needs_feed(now + 900), "where it stands, and the feed rests");
        c.render_feed(now + 4_050);
        assert!(c.needs_feed(now + 4_150), "until it fades");

        // Out of the candles' way: at the foot of the pane, inside it.
        let pane = c.panes[0].plot;
        let row = texts.iter().find(|t| t.text == "LONG $2.0M").unwrap();
        assert!(row.y < pane.bottom(), "the feed stays inside the pane");
        assert!(row.y > pane.y + pane.h * 0.9, "and sits at its foot");

        // A second hit, on another exchange, takes the foot and pushes the first up a row.
        c.push_liquidation(4_000.0, false, 1, now + 1_000);
        let frame = c.render_feed(now + 1_400);
        let marks: Vec<u8> = frame.icons.iter().map(|i| i.mark).collect();
        assert_eq!(marks, [1, 0], "each row carries its own exchange's mark, newest first");
        let ys: Vec<(String, f32)> = frame.texts.iter().filter(|t| t.text.contains('$')).map(|t| (t.text.clone(), t.y)).collect();
        assert_eq!(ys.len(), 2, "both hits are in the feed");
        let newest = ys.iter().find(|(text, _)| text == "SHORT $4K").unwrap().1;
        let older = ys.iter().find(|(text, _)| text == "LONG $2.0M").unwrap().1;
        assert!(newest > older, "the newest hit is at the foot and the older one has risen");

        assert!(c.needs_feed(now + 1_000 + LIQUIDATION_TTL), "gone, they are cleared once more");
        assert_eq!(c.render_feed(now + 1_000 + LIQUIDATION_TTL).vertex_count(), 0, "five seconds and they are gone");
        assert!(!c.needs_feed(now + 1_000 + LIQUIDATION_TTL), "and the feed rests again");

        c.push_liquidation(900.0, false, 0, now);
        c.set_hidden("liquidations");
        assert_eq!(c.render_feed(now + 100).vertex_count(), 0, "the layer can be switched off");
    }

    #[test]
    fn the_feed_stops_before_it_covers_the_chart() {
        let mut c = chart();
        let now = 1_800_000_000_000;

        for i in 0..20 {
            c.push_liquidation(1_000.0 * f64::from(i + 1), true, 0, now);
        }
        c.render(now);
        let frame = c.render_feed(now + 300);
        let rows = frame.texts.iter().filter(|t| t.text.contains('$')).count();
        assert!(rows <= LIQUIDATION_ROWS, "at most {LIQUIDATION_ROWS} rows, not {rows}");
        assert_eq!(rows, frame.icons.len(), "every row carries its mark");
        // The newest hits are the ones kept.
        assert!(frame.texts.iter().any(|t| t.text == "LONG $20K"), "the newest hit is in the feed");
        assert!(!frame.texts.iter().any(|t| t.text == "LONG $1K"), "the oldest has been pushed out");
    }

    #[test]
    fn a_point_drawn_at_a_shorter_timeframe_stands_on_the_bar_holding_it() {
        // A day chart and an hour chart over the same days.
        let base = 1_700_006_400_000 - 1_700_006_400_000 % DAY;
        let days: Vec<Candle> = candles(60).into_iter().enumerate().map(|(i, c)| Candle { open_time: base + i as i64 * DAY, ..c }).collect();
        let mut d = Chart::new(ChartTimeframe::D1);
        d.resize(1_000.0, 600.0, 1.0);
        d.set_candles(days);
        d.render(1_800_000_000_000);
        // A long entered at 08:00 on day 50, out at 20:00 on day 51, drawn on the 4H.
        let (from, to) = ((base + 50 * DAY + 8 * HOUR) as f64, (base + 51 * DAY + 20 * HOUR) as f64);
        let mut long = DrawingShape::new(Some(1), DrawingKind::Long, vec![Anchor { time: from, price: 100.0 }, Anchor { time: from, price: 95.0 }, Anchor { time: to, price: 110.0 }]);
        long.timeframe = Some(ChartTimeframe::H4);
        let xs = |c: &Chart, s: &DrawingShape| c.place(s, false).unwrap().points.iter().map(|p| p.0).collect::<Vec<f32>>();
        let on_day = xs(&d, &long);
        assert!((on_day[0] - d.time.x(50.0) as f32).abs() < 0.01, "on day 50's bar, not a third of a bar past it");
        assert!((on_day[2] - d.time.x(51.0) as f32).abs() < 0.01, "and out on day 51's");

        // At its own timeframe, and at shorter ones, where it was put.
        long.timeframe = Some(ChartTimeframe::D1);
        assert!((xs(&d, &long)[0] - d.time.x(50.0 + 8.0 / 24.0) as f32).abs() < 0.01, "drawn on the day chart, between bars as it was put");
        long.timeframe = None;
        assert!((xs(&d, &long)[0] - d.time.x(50.0 + 8.0 / 24.0) as f32).abs() < 0.01, "a shape with no timeframe is the chart's own");

        // Past the newest bar it runs on, so a box into the future keeps its length.
        long.timeframe = Some(ChartTimeframe::H4);
        long.points[2].time = (base + 63 * DAY + 12 * HOUR) as f64;
        assert!((xs(&d, &long)[2] - d.time.x(63.5) as f32).abs() < 0.01);
    }

    #[test]
    fn a_channel_reaching_far_off_screen_costs_what_shows_of_it() {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1_000.0, 600.0, 1.0);
        let bars = candles(6_000);
        let (first, last) = (bars[0].open_time as f64, bars[5_999].open_time as f64);
        c.set_candles(bars);
        let now = 1_800_000_000_000;
        let bare = c.render(now).vertex_count();
        // Six thousand bars long at the opening zoom: some 40,000 pixels, its middle line dashed.
        let price = c.panes[0].scale.price(300.0);
        c.set_drawings(vec![DrawingShape::new(Some(1), DrawingKind::Channel, vec![Anchor { time: first, price }, Anchor { time: last, price }, Anchor { time: first, price: price * 0.98 }])]);
        let drawn = c.render(now).vertex_count() - bare;
        assert!(drawn > 0, "the channel is drawn");
        assert!(drawn < 3_000, "and only what shows of it: {drawn} vertices");
    }

    #[test]
    fn a_minute_chart_zooms_out_no_further_than_its_draw_distance() {
        let shown = |tf: ChartTimeframe| {
            let mut c = Chart::new(tf);
            c.resize(2_400.0, 600.0, 1.0);
            c.set_candles(candles(6_000));
            c.render(1_800_000_000_000);
            for _ in 0..60 {
                c.wheel(1_000.0, 200.0, 0.0, 400.0, false);
            }
            c.render(1_800_000_000_000);
            c.time.width / c.time.bar_spacing
        };
        assert!((shown(ChartTimeframe::M1) - MAX_SHOWN_SHORT_BARS).abs() < 1.0, "a minute chart stops at {MAX_SHOWN_SHORT_BARS} bars");
        assert!((shown(ChartTimeframe::M15) - MAX_SHOWN_SHORT_BARS).abs() < 1.0, "and a 15-minute one");
        assert!(shown(ChartTimeframe::H1) > 4_000.0, "an hour chart goes on to half a pixel a bar");

        // The reader's own least spacing goes further, on any timeframe, and no further than twenty of
        // them a pixel; what is drawn grows with the screen then, not with the bars.
        let far = |spacing: &str| {
            let mut c = Chart::new(ChartTimeframe::M1);
            c.resize(600.0, 600.0, 1.0);
            c.set_styles(&format!("chart/minSpacing={spacing}"));
            c.set_studies("rsi:14");
            c.set_candles(candles(20_000));
            c.render(1_800_000_000_000);
            for _ in 0..80 {
                c.wheel(300.0, 200.0, 0.0, 400.0, false);
            }
            let mark = c.theme.ribbon_fast.with_alpha(255);
            let f = c.render(1_800_000_000_000);
            assert!(!f.texts.iter().any(|t| t.text == "Bull"), "no words where the crosses stand closer than a word is wide");
            (f.vertex_count(), painted(f, mark) > 0, c.time.bar_spacing)
        };
        let (near, signs, spacing) = far("0.5");
        assert!(signs && spacing == 0.5);
        let (all, signs, spacing) = far("0.05");
        assert_eq!(spacing, 0.05);
        assert!(!signs, "no wall of signals over bars that share a pixel");
        assert!(all < near * 3, "ten times the bars, {all} vertices to {near}");
        assert_eq!(far("0.005").2, 0.005);
        assert_eq!(far("0.00001").2, LEAST_BAR_SPACING);

        // Zoomed out before the floor came up, it is brought in to it.
        let mut c = Chart::new(ChartTimeframe::M1);
        c.resize(2_400.0, 600.0, 1.0);
        c.set_candles(candles(6_000));
        c.render(1_800_000_000_000);
        c.time.bar_spacing = MIN_BAR_SPACING;
        c.render(1_800_000_000_000);
        assert!((c.time.width / c.time.bar_spacing - MAX_SHOWN_SHORT_BARS).abs() < 1.0);
    }

    #[test]
    fn bars_sharing_a_pixel_are_drawn_a_column_at_a_time() {
        // Blocks read any span as the bars themselves do: highs, lows and volumes up and down at random.
        let mut seed = 7_u64;
        let mut next = || {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            (seed >> 33) as f64 / f64::from(u32::MAX)
        };
        let bars: Vec<Candle> = candles(5_000).into_iter().map(|c| Candle { high: c.high + next() * 50.0, low: c.low - next() * 50.0, volume: next() * 1_000.0, ..c }).collect();
        let blocks = Blocks::build(&bars);
        for (a, b) in [(0, 0), (0, 7), (8, 15), (3, 4_999), (17, 1_234), (4_096, 4_999), (1, 4_998), (4_992, 4_999)] {
            let each = bars[a..=b].iter().fold([f64::NEG_INFINITY, f64::INFINITY, 0.0], |m, c| join3(m, [c.high, c.low, c.volume]));
            assert_eq!(span(Some(&blocks), &bars, a, b), each, "bars {a}..={b}");
        }

        // A screen of 200,000 bars draws about what a screen of 3,200 does, and its range holds every bar.
        let drawn = |spacing: &str| {
            let mut c = Chart::new(ChartTimeframe::M1);
            c.resize(1_600.0, 600.0, 1.0);
            c.set_styles(&format!("chart/minSpacing={spacing}"));
            c.set_studies("rsi:14,ema:20,bb:20:2,vwap,macd:12:26:9");
            c.set_candles(bars.iter().cycle().take(200_000).enumerate().map(|(i, b)| Candle { open_time: 1_700_000_000_000 + i as i64 * 60_000, ..*b }).collect());
            c.render(1_800_000_000_000);
            for _ in 0..200 {
                c.wheel(300.0, 200.0, 0.0, 400.0, false);
            }
            let vertices = c.render(1_800_000_000_000).vertex_count();
            let (i0, i1) = c.visible_indices(0.0);
            let (lo, hi) = c.pane_extent(Group::Price, i0, i1);
            let low = c.candles[i0..=i1].iter().map(|b| b.low).fold(f64::INFINITY, f64::min);
            assert!(lo <= low, "the lowest bar under the view at {spacing}");
            assert!(hi >= c.candles[i0..=i1].iter().map(|b| b.high).fold(0.0, f64::max));
            (vertices, i1 - i0)
        };
        let (near, few) = drawn("0.5");
        let (far, many) = drawn("0.005");
        assert!(many > 150_000 && few < 4_000, "{many} bars on screen, then {few}");
        assert!(far < near, "{far} vertices for {many} bars, {near} for {few}");
    }

    #[test]
    fn a_session_line_starts_again_each_day_however_many_bars_share_a_pixel() {
        let mut c = Chart::new(ChartTimeframe::M1);
        c.resize(1_600.0, 600.0, 1.0);
        c.set_styles("chart/minSpacing=0.02");
        c.set_candles(candles(40_000).into_iter().enumerate().map(|(i, b)| Candle { open_time: 1_700_000_000_000 + i as i64 * 60_000, ..b }).collect());
        c.render(1_800_000_000_000);
        for _ in 0..200 {
            c.wheel(300.0, 200.0, 0.0, 400.0, false);
        }
        c.render(1_800_000_000_000);
        assert!(c.per_column(1.0) > 10);

        // The first bar of a day among any few, as each bar's own date tells it, its line moved along or not.
        let day = |i: isize| usize::try_from(i).ok().and_then(|i| c.candles.get(i)).map(|b| b.open_time.div_euclid(DAY));
        for shift in [0_isize, 7, -7] {
            let new = |i: usize| i as isize - shift > 0 && day(i as isize - shift).is_some_and(|d| day(i as isize - shift - 1) != Some(d));
            for (a, b) in [37, 4_000].into_iter().flat_map(|k| (0..=40_010).step_by(k).map(move |a| (a, 40_010.min(a + k - 1)))) {
                assert_eq!(c.turn_in(LineStyle::Anchored(0, shift), a, b), (a..=b).find(|i| new(*i)), "bars {a}..={b}, {shift} on");
            }
        }
        assert_eq!(c.turn_in(LineStyle::Solid, 0, 39_999), None);
        // Every bar in one column, and each column a pixel on from the one before.
        let was = c.time.bar_spacing;
        for spacing in [0.021, 0.03, 0.047, 0.11, 0.2, 0.26, 0.4] {
            c.time.bar_spacing = spacing;
            let pixels = c.pixels(5, 39_999);
            assert!(pixels[0].0 == 5 && pixels.last().unwrap().1 == 39_999 && pixels.windows(2).all(|w| w[1].0 == w[0].1 + 1), "{spacing}");
            assert!(pixels.windows(2).filter(|w| w[0].2 > 1.0).all(|w| w[1].2 - w[0].2 == 1.0), "{spacing}");
        }
        c.time.bar_spacing = was;

        // Low one day and high the next: a line through both would cross the middle of the pane.
        let (low, high) = (c.candles[0].low, c.candles[0].high + 1_000.0);
        let values: Line = c.candles.iter().map(|b| Some(if b.open_time.div_euclid(DAY) % 2 == 0 { low } else { high })).collect::<Series>().into();
        let scale = PriceScale { range: (low, high), ..c.panes[0].scale.clone() };
        let pixels = c.pixels(0, 39_999);
        let across = |style: LineStyle| {
            let mut f = Frame::default();
            f.begin(1_600.0, 600.0, 1.0, Color::hex(0));
            c.paint_series(&mut f, &scale, &values, &pixels, &c.turns(style, 0, 39_999), Color::hex(0xffffff), 1.0, style, Pattern::Solid);
            assert!(f.vertex_count() > 1_000);
            let (top, foot) = (scale.y(high) as f32, scale.y(low) as f32);
            f.positions.chunks_exact(6).filter(|t| t.iter().skip(1).step_by(2).any(|y| (y - top).abs() < 5.0) && t.iter().skip(1).step_by(2).any(|y| (y - foot).abs() < 5.0)).count()
        };
        assert!(across(LineStyle::Solid) >= 20, "a plain line joins them");
        assert_eq!(across(LineStyle::Anchored(0, 0)), 0, "a session's does not");
    }

    #[test]
    fn the_shade_between_two_lines_is_cut_where_they_cross() {
        let mut c = chart();
        c.time.bar_spacing = 40.0;
        c.show_newest();
        let n = c.candles.len();
        let line = |v: &[Option<f64>]| -> Line { std::iter::repeat_n(None, n - v.len()).chain(v.iter().copied()).collect::<Series>().into() };
        let scale = PriceScale { range: (0.0, 4.0), ..c.panes[0].scale };
        let (over, under) = (Color::hex(0x00ff00), Color::hex(0xff0000));
        let drawn = |a: &[f64], b: &[f64], turns: &[usize]| {
            let some = |v: &[f64]| v.iter().map(|v| v.is_finite().then_some(*v)).collect::<Vec<_>>();
            let mut f = Frame::default();
            f.begin(c.width, c.height, 1.0, Color::hex(0));
            c.paint_between(&mut f, &scale, [&line(&some(a)), &line(&some(b))], [Some(over), Some(under)], &c.pixels(n - a.len(), n + 3), turns);
            // Each colour's reach, in bars from the first.
            [over, under].map(|ink| f.positions.chunks(2).zip(&f.colors).filter(|(_, k)| **k == [ink.r, ink.g, ink.b, ink.a]).map(|(p, _)| ((c.time.logical(f64::from(p[0])) - (n - a.len()) as f64) * 100.0).round() / 100.0).fold((f64::MAX, f64::MIN), |m, x| (m.0.min(x), m.1.max(x))))
        };
        let none = (f64::MAX, f64::MIN);
        assert_eq!(drawn(&[0.0, 2.0], &[1.0, 1.0], &[]), [(0.5, 1.0), (0.0, 0.5)], "half way between the two bars");
        assert_eq!(drawn(&[4.0, 0.0], &[1.0, 1.0], &[]), [(0.0, 0.75), (0.75, 1.0)]);
        assert_eq!(drawn(&[2.0, 1.0, 0.0], &[1.0, 1.0, 1.0], &[]), [(0.0, 1.0), (1.0, 2.0)], "on the bar where they meet");
        assert_eq!(drawn(&[2.0, 3.0, f64::NAN, 4.0], &[1.0; 4], &[]), [(0.0, 1.0), none], "broken where one has no value, and a bar alone has no shade");
        assert_eq!(drawn(&[2.0, 3.0, 3.0, 4.0], &[1.0; 4], &[n - 2]), [(0.0, 3.0), none]);
        assert_eq!(drawn(&[1.0, 1.0], &[1.0, 1.0], &[])[1], none, "nothing to choose between them");
    }

    #[test]
    fn a_long_line_as_points_has_the_corners_its_triangles_had() {
        for (bars, spacing, left) in [(40_000, 0.03, false), (40_000, 0.4, true), (3_000, 1.7, false), (3_000, 9.0, true)] {
            let mut c = Chart::new(ChartTimeframe::M1);
            c.resize(1_600.0, 900.0, 1.0);
            c.set_styles("chart/minSpacing=0.02");
            c.set_studies("ema:20,vwap,rsi:14,macd:12:26:9,ichimoku,bb:20:2");
            c.set_axis_left(left);
            c.set_candles(candles(bars).into_iter().enumerate().map(|(i, b)| Candle { open_time: 1_700_000_000_000 + i as i64 * 60_000, ..b }).collect());
            c.render(1_800_000_000_000);
            c.time.bar_spacing = spacing;
            c.time.pan(30.5);
            c.touch();
            c.set_smooth_lines(false);
            let plain = c.render(1_800_000_000_000).clone();
            c.set_smooth_lines(true);
            let chip = c.render(1_800_000_000_000).clone();
            assert!(plain.points.len() == 1 && chip.points.len() > 1_000, "{spacing}: {} points", chip.points.len());
            assert!(chip.batches.iter().filter(|b| b.line.is_some()).count() >= 8);
            // A frame's corners, the chip's made of the points as its program makes them, less what lies off the plot.
            type Corner = (f32, f32, [u8; 4]);
            let corners = |f: &Frame| {
                let mut out: Vec<Corner> = Vec::new();
                for b in &f.batches {
                    let from = out.len();
                    if let Some((width, ink)) = b.line {
                        let ink = [ink.r, ink.g, ink.b, ink.a];
                        let points = &f.points[b.first as usize..(b.first + b.count) as usize];
                        for w in f.points[b.first as usize - 1..=(b.first + b.count) as usize].windows(4).filter(|w| w[1][1] < GAP && w[2][1] < GAP && w[1] != w[2]) {
                            let ([zx, _], [ax, ay], [bx, by], [cx, cy]) = (w[0], w[1], w[2], w[3]);
                            if zx == ax && ax < bx && bx == cx && bx - ax <= width.min(1.0) && ay >= by.min(cy) - 0.25 && ay <= by.max(cy) + 0.25 {
                                continue;
                            }
                            let len = ((bx - ax) * (bx - ax) + (by - ay) * (by - ay)).sqrt();
                            let (nx, ny) = (-(by - ay) / len * width / 2.0, (bx - ax) / len * width / 2.0);
                            let (p, q, r, s) = ((ax + nx, ay + ny), (bx + nx, by + ny), (ax - nx, ay - ny), (bx - nx, by - ny));
                            out.extend([p, q, r, q, s, r].map(|(x, y)| (x, y, ink)));
                        }
                        for w in points.windows(3).filter(|w| width > 1.5 && w.iter().all(|p| p[1] < GAP)) {
                            let ([x, y], h) = (w[1], width / 2.0);
                            out.extend([(x - h, y - h), (x + h, y - h), (x - h, y + h), (x + h, y - h), (x + h, y + h), (x - h, y + h)].map(|(x, y)| (x, y, ink)));
                        }
                    } else {
                        out.extend((b.first..b.first + b.count).map(|v| v as usize).map(|v| (f.positions[v * 2], f.positions[v * 2 + 1], f.colors[v])));
                    }
                    let clip = b.clip.unwrap_or(Rect { x: 0.0, y: 0.0, w: f.width, h: f.height });
                    let seen: Vec<Corner> = out[from..].chunks(6).filter(|r| r.iter().any(|p| p.0 > clip.x) && r.iter().any(|p| p.0 < clip.right())).flatten().copied().collect();
                    out.truncate(from);
                    out.extend(seen);
                }
                out
            };
            let (was, corners) = (corners(&plain), corners(&chip));
            let (mut at, mut slivers) = (0, 0);
            for (n, r) in was.chunks_exact(6).enumerate() {
                let same = corners.get(at..at + 6).is_some_and(|c| r.iter().zip(c).all(|(a, b)| (a.0 - b.0).abs() < 0.01 && (a.1 - b.1).abs() < 0.01 && a.2 == b.2));
                if same {
                    at += 6;
                    continue;
                }
                // A session's end inside a column, a fifth of a pixel long, is let go.
                assert!((r[0].0 - r[1].0).hypot(r[0].1 - r[1].1) < 0.36, "{spacing}: rectangle {n}, {r:?} against {:?}", corners.get(at));
                slivers += 1;
            }
            assert!(at == corners.len() && slivers < 20, "{spacing}: {at} of {}, {slivers} let go", corners.len());
        }
    }

    #[test]
    fn a_stretch_of_the_past_has_no_price_of_now_and_asks_for_the_newest_bars() {
        let now = 1_800_000_000_000;
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1_200.0, 600.0, 1.0);
        c.set_candles(candles(2_000));
        c.render(now);
        let last = c.price_text(c.candles().last().unwrap().close, 0.0);
        let badge = |c: &mut Chart| c.render(now).texts.iter().any(|t| t.text == last);
        assert!(badge(&mut c), "the last price is on the axis");
        let y = (1..600).rev().map(|y| y as f32).find(|y| c.zone(100.0, *y) == Zone::TimeAxis).expect("a time axis");
        c.double_click(100.0, y);
        assert!(c.take_events().is_empty());

        c.set_apart(true);
        assert_eq!(outlined(&mut c, &last), [true], "its last bar is not the market's: the last on screen, never filled as the price now");
        c.set_styles(&format!("chart/labels={NO_EDGE}"));
        assert!(!badge(&mut c));
        c.set_styles("");
        c.double_click(100.0, y);
        assert_eq!(c.take_events(), vec![Event::Newest]);
        c.set_apart(false);
        assert!(badge(&mut c));
    }

    #[test]
    fn a_saved_view_opens_at_its_zoom_whatever_the_width_and_a_default_on_the_time_axis() {
        let now = 1_800_000_000_000;
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1_200.0, 600.0, 1.0);
        c.set_view(12.0, 5.0);
        c.set_candles(candles(2_000));
        c.render(now);
        assert_eq!((c.time.bar_spacing, c.time.right_offset), (12.0, 5.0), "a saved view is what the chart opens on");
        c.resize(600.0, 600.0, 1.0);
        c.render(now);
        assert_eq!(c.time.bar_spacing, 12.0, "candles keep their width when the plot narrows");

        c.set_view_default(Some((20.0, 8.0)));
        c.wheel(300.0, 200.0, 0.0, 300.0, false);
        c.render(now);
        let y = (1..600).rev().map(|y| y as f32).find(|y| c.zone(100.0, *y) == Zone::TimeAxis).expect("a time axis");
        c.double_click(100.0, y);
        c.render(now);
        assert_eq!((c.time.bar_spacing, c.time.right_offset), (20.0, 8.0), "a double-click on the time axis goes to the default");

        c.reset_view();
        c.render(now);
        assert_ne!(c.time.bar_spacing, 20.0, "Reset view is the app's own opening");
    }

    #[test]
    fn a_tpo_chart_opens_at_a_view_given_for_it_and_at_its_own_fit_without_one() {
        let now = 1_800_000_000_000;
        let mut c = Chart::new(ChartTimeframe::M30);
        c.resize(1_200.0, 600.0, 1.0);
        c.set_candles(candles(2_000));
        c.render(now);
        c.set_tpo("1d");
        c.set_view(30.0, 4.0);
        c.render(now);
        assert_eq!((c.time.bar_spacing, c.time.right_offset), (30.0, 4.0), "profiles open at the view kept for them");
        c.set_tpo("");
        c.set_view(f64::NAN, f64::NAN);
        c.render(now);
        c.set_tpo("1d");
        c.set_view(f64::NAN, f64::NAN);
        c.render(now);
        assert_ne!(c.time.bar_spacing, 30.0, "none kept: the square fit");
    }

    #[test]
    fn a_drawing_moves_by_dragging_it_and_reshapes_by_its_handles() {
        let mut c = chart();
        let (a, b) = (Anchor { time: c.times[400], price: c.panes[0].scale.price(200.0) }, Anchor { time: c.times[450], price: c.panes[0].scale.price(150.0) });
        c.set_drawings(vec![DrawingShape::new(Some(3), DrawingKind::Trendline, vec![a, b])]);
        c.render(1_800_000_000_000);

        let (mx, my) = ((c.time.x(400.0) + c.time.x(450.0)) as f32 / 2.0, 175.0);
        // Not chosen yet, it is passed over: the drag pans the chart.
        let offset = c.time.right_offset;
        c.pointer_down(mx, my, 0);
        c.pointer_move(mx + 60.0, my + 40.0);
        c.pointer_up(mx + 60.0, my + 40.0);
        assert!(!c.take_events().iter().any(|e| matches!(e, Event::DrawingChanged { .. })), "an unchosen drawing stays where it was");
        assert_ne!(c.time.right_offset, offset, "and the chart moved instead");
        c.render(1_800_000_000_000);

        // A click chooses it; then a drag moves it. The pan moved the line on
        // screen, so its middle is found again.
        let ends = c.place(&c.drawings[0], false).unwrap().points;
        let (mx, my) = ((ends[0].0 + ends[1].0) / 2.0, (ends[0].1 + ends[1].1) / 2.0);
        click(&mut c, mx, my);
        assert!(c.take_events().contains(&Event::SelectionChanged(Some(3))));
        c.pointer_down(mx, my, 0);
        c.pointer_move(mx, my + 40.0);
        c.pointer_up(mx, my + 40.0);
        let events = c.take_events();
        let Some(Event::DrawingChanged { id, points }) = events.into_iter().find(|e| matches!(e, Event::DrawingChanged { .. })) else { panic!("no change event") };
        assert_eq!(id, 3);
        assert!(points[0].price < a.price && points[1].price < b.price, "dragging down lowers both ends");
        assert!((points[0].time - a.time).abs() < 1.0, "a straight-down drag keeps the times");

        c.render(1_800_000_000_000);
        let handle = c.place(&c.drawings[0], false).unwrap().points[1];
        c.pointer_down(handle.0, handle.1, 0);
        c.pointer_move(handle.0, handle.1 - 30.0);
        c.pointer_up(handle.0, handle.1 - 30.0);
        let Some(Event::DrawingChanged { points: reshaped, .. }) = c.take_events().into_iter().find(|e| matches!(e, Event::DrawingChanged { .. })) else { panic!("no change event") };
        assert_eq!(reshaped[0], points[0], "the other end stays put");
        assert!(reshaped[1].price > points[1].price, "the grabbed end rose");
    }

    #[test]
    fn a_tool_can_be_dragged_to_place_a_drawing_in_one_gesture() {
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Rect));
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_move(360.0, 230.0);
        assert!(c.draft.is_some(), "the rectangle follows the pointer while dragging");
        c.pointer_move(420.0, 260.0);
        c.pointer_up(420.0, 260.0);
        let events = c.take_events();
        let Some(Event::DrawingCreated { kind, points, .. }) = events.first().cloned() else { panic!("{events:?}") };
        assert_eq!((kind, points.len()), (DrawingKind::Rect, 2));
        assert_eq!(c.tool(), None, "and the tool is done");
    }

    #[test]
    fn studies_without_candles_draw_when_the_first_bar_is_in_view() {
        // A study pane with the whole history on screen: its first bar is index 0.
        let mut c = chart();
        c.set_studies("rsi:14,oi");
        c.set_open_interest(vec![(c.candles[0].open_time, [1.0, 2.0, 0.5, 1.5])]);
        c.show_range(None);
        let _ = c.render(0);
        c.set_candles(c.candles[..3].to_vec());
        let _ = c.render(0);
    }

    #[test]
    fn the_magnet_pulls_anchors_onto_a_bars_prices() {
        let mut c = chart();
        let _ = c.render(0);
        let i = c.candles.len() - 10;
        let bar = c.candles[i];
        let x = c.time.x(i as f64) as f32 + 1.0;
        let y_close = c.panes[0].scale.y(bar.close) as f32;
        c.set_magnet(Magnet::Weak);
        let near = c.point_at(x, y_close + 3.0).unwrap();
        assert_eq!((near.time, near.price), (bar.open_time as f64, bar.close), "a weak magnet takes the close three pixels off");
        let far_y = c.panes[0].scale.y(bar.high) as f32 - 80.0;
        let far = c.point_at(x, far_y).unwrap();
        assert!(far.price > bar.high, "far from the bar a weak magnet leaves the price");
        let ticks = 10f64.powi(c.precision() as i32);
        assert_eq!(far.price, (far.price * ticks).round() / ticks, "on a whole tick");
        c.set_magnet(Magnet::Strong);
        assert_eq!(c.point_at(x, far_y).unwrap().price, bar.high, "a strong magnet always takes the nearest");
        c.set_magnet(Magnet::Off);
        assert_eq!(c.point_at(x, far_y), c.anchor_at(x, far_y));
        // Ctrl held: a strong one while it is, over none and over a weak one.
        for chosen in [Magnet::Weak, Magnet::Off] {
            c.set_magnet(chosen);
            c.set_ctrl(true);
            assert_ne!(c.point_at(x, far_y).unwrap().price, bar.high, "nothing in hand: Ctrl is the wheel's");
            c.set_tool(Some(DrawingKind::Trendline));
            assert_eq!(c.point_at(x, far_y).unwrap().price, bar.high, "strong under Ctrl");
            c.set_ctrl(false);
            assert_ne!(c.point_at(x, far_y).unwrap().price, bar.high, "and let go with it");
            c.set_tool(None);
        }
        assert_ne!(c.point_at(x, y_close + 3.0).unwrap().price, bar.close);

        // The crosshair stands where the anchor would: its price tag reads the high, not the pointer's price.
        let tag = |c: &mut Chart, y: f32| {
            c.pointer_move(x, y);
            let frame = c.render(0).clone();
            frame.texts.iter().any(|t| t.text == c.format_value(Group::Price, bar.high))
        };
        let near_high = c.panes[0].scale.y(bar.high) as f32 + 3.0;
        c.set_magnet(Magnet::Strong);
        assert!(tag(&mut c, far_y), "strong: on the high from far off");
        c.set_magnet(Magnet::Weak);
        assert!(!tag(&mut c, far_y), "weak: free far from the bar");
        assert!(tag(&mut c, near_high), "weak: on the high three pixels off");
        c.set_magnet(Magnet::Off);
        assert!(!tag(&mut c, near_high), "off: where the pointer is");
    }

    #[test]
    fn the_wheel_moves_the_chart_under_a_line_being_drawn() {
        let mut c = chart();
        let _ = c.render(0);
        c.set_tool(Some(DrawingKind::Trendline));
        c.pointer_move(200.0, 200.0);
        c.pointer_down(200.0, 200.0, 0);
        assert!(!c.wheel(200.0, 200.0, 60.0, 0.0, false), "not while it is pressed");
        c.pointer_up(200.0, 200.0);
        c.pointer_move(400.0, 250.0);
        let (first, was) = (c.placed[0], c.draft.as_ref().unwrap().points[1]);
        assert!(c.wheel(400.0, 250.0, -120.0, 0.0, false));
        let now = c.draft.as_ref().unwrap().points.clone();
        assert_eq!((c.placed[0], now[0]), (first, first), "its first point stays on its bar");
        assert!(now[1].time < was.time, "its end is on the bar the chart brought under the pointer");
        assert_eq!(Some(now[1].time), c.anchor_at(400.0, 250.0).map(|a| a.time));
    }

    #[test]
    fn shift_keeps_a_line_level_with_its_first_point() {
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Trendline));
        c.set_shift(true);
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_up(300.0, 200.0);
        c.pointer_down(420.0, 280.0, 0);
        c.pointer_up(420.0, 280.0);
        let events = c.take_events();
        let Some(Event::DrawingCreated { points, .. }) = events.first() else { panic!("{events:?}") };
        assert_eq!(points[0].price, points[1].price, "the second end sits at the first one's price");
        assert!(points[1].time > points[0].time);
    }

    #[test]
    fn shift_stands_a_trendline_upright_when_pulled_up_or_down() {
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Trendline));
        c.set_shift(true);
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_up(300.0, 200.0);
        let (x, y) = { let a = c.placed[0]; (c.time.x(time_to_logical(&c.times, a.time).unwrap()) as f32, c.panes[0].scale.y(a.price) as f32) };
        let upright = |c: &Chart| { let p = &c.draft.as_ref().unwrap().points; (p[0].time == p[1].time, p[0].price == p[1].price) };
        c.pointer_move(x + 100.0, y + 110.0);
        assert_eq!(upright(&c), (false, true), "level until it is clearly pulled down");
        c.pointer_move(x + 60.0, y + 110.0);
        assert_eq!(upright(&c), (true, false), "then upright");
        c.pointer_move(x + 115.0, y + 110.0);
        assert!(upright(&c).0, "and still, a little past the diagonal");
        c.pointer_move(x + 200.0, y + 110.0);
        assert_eq!(upright(&c), (false, true), "pulled aside, level again");
        c.pointer_move(x + 20.0, y + 110.0);
        let shown = c.draft.as_ref().unwrap().points.clone();
        c.pointer_down(x + 20.0, y + 110.0, 0);
        c.pointer_up(x + 20.0, y + 110.0);
        let events = c.take_events();
        let Some(Event::DrawingCreated { points, .. }) = events.iter().find(|e| matches!(e, Event::DrawingCreated { .. })) else { panic!("{events:?}") };
        assert_eq!(*points, shown, "placed as it was shown");
        // An end of a line there already, the same.
        let other = points[0];
        c.set_drawings(vec![DrawingShape::new(Some(4), DrawingKind::Trendline, points.clone())]);
        c.move_anchor(4, 1, x + 150.0, y + 20.0);
        assert_eq!(c.drawings[0].points[1].price, other.price);
        c.move_anchor(4, 1, x + 20.0, y - 90.0);
        assert_eq!(c.drawings[0].points[1].time, other.time);
        c.set_shift(false);
        c.move_anchor(4, 1, x + 150.0, y - 90.0);
        assert!(c.drawings[0].points[1].time != other.time && c.drawings[0].points[1].price != other.price, "free without Shift");
        // Under a strong magnet it runs between the prices of the bar it stands on.
        let mut c = chart();
        let bar = (0..c.candles.len()).filter(|i| (100.0..600.0).contains(&c.time.x(*i as f64))).max_by(|i, j| { let r = |i: &usize| c.candles[*i].high - c.candles[*i].low; r(i).total_cmp(&r(j)) }).unwrap();
        let (x, high, low) = (c.time.x(bar as f64) as f32, c.candles[bar].high, c.candles[bar].low);
        let y = |c: &Chart, p: f64| c.panes[0].scale.y(p) as f32;
        let (top, foot) = (y(&c, high) - 40.0, y(&c, low) + 40.0);
        c.set_tool(Some(DrawingKind::Trendline));
        c.set_shift(true);
        c.set_ctrl(true);
        c.pointer_down(x, top, 0);
        c.pointer_up(x, top);
        c.pointer_move(x + 1.0, foot);
        let p = c.draft.as_ref().unwrap().points.clone();
        assert_eq!((p[0].price, p[1].price, p[0].time), (high, low, p[1].time));
        c.pointer_move(x + 150.0, top);
        let p = &c.draft.as_ref().unwrap().points;
        assert!(p[0].price == p[1].price && p[0].time < p[1].time, "level beside it, however far the pointer is from the bars");
        // The others with Shift stay level.
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Measure));
        c.set_shift(true);
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_up(300.0, 200.0);
        c.pointer_move(310.0, 320.0);
        let p = &c.draft.as_ref().unwrap().points;
        assert!(p[0].price == p[1].price && p[0].time != p[1].time);
    }

    #[test]
    fn a_position_lands_whole_on_one_click_and_its_handles_set_prices() {
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Long));
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_up(300.0, 200.0);
        let events = c.take_events();
        let Some(Event::DrawingCreated { kind, points, .. }) = events.first().cloned() else { panic!("{events:?}") };
        assert_eq!(kind, DrawingKind::Long);
        let (entry, stop, target) = (points[0], points[1], points[2]);
        assert!(stop.price < entry.price && target.price > entry.price, "a long's stop is below and its target above");
        assert_eq!(stop.time, target.time, "the right edge is one time");
        assert!(stop.time > entry.time);

        c.set_drawings(vec![DrawingShape::new(Some(9), DrawingKind::Long, points)]);
        c.set_selected(Some(9));
        let placed = c.place(&c.drawings[0], false).unwrap();
        let handles = drawings::handles(&placed);
        assert_eq!(handles.len(), 4);
        // The stop handle sits on the left edge and moves only the stop.
        let (hx, hy) = handles[1];
        c.pointer_down(hx, hy, 0);
        c.pointer_move(hx + 50.0, hy + 20.0);
        c.pointer_up(hx + 50.0, hy + 20.0);
        let shape = &c.drawings[0];
        assert!(shape.points[1].price < stop.price);
        assert_eq!((shape.points[0], shape.points[2].price), (entry, target.price));
        assert_eq!(shape.points[1].time, stop.time, "a price handle leaves the width alone");
    }

    #[test]
    fn a_positions_figures_show_on_hover_and_selection_only() {
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Long));
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_up(300.0, 200.0);
        let Some(Event::DrawingCreated { points, .. }) = c.take_events().into_iter().next() else { panic!() };
        c.set_drawings(vec![DrawingShape::new(Some(5), DrawingKind::Long, points)]);
        let figures = |c: &mut Chart| c.render(0).texts.iter().any(|t| t.text.starts_with("Target"));
        c.pointer_move(50.0, 400.0);
        assert!(!figures(&mut c), "hidden away from it");
        c.pointer_move(310.0, 190.0);
        assert!(figures(&mut c), "shown under the pointer");
        c.pointer_move(50.0, 400.0);
        c.set_selected(Some(5));
        assert!(figures(&mut c), "shown while selected");
        c.set_selected(None);
        c.drawings[0].style = DrawingStyle::from_pairs([("alwaysStats", "1")]);
        assert!(figures(&mut c), "or always, when asked");
    }

    #[test]
    fn a_position_held_before_the_server_answers_stays_held_under_its_saved_id() {
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Long));
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_up(300.0, 200.0);
        let Some(Event::DrawingCreated { points, .. }) = c.take_events().into_iter().next() else { panic!() };
        // The page shows it under a temporary id at once; it is picked and dragged.
        c.set_drawings(vec![DrawingShape::new(Some(-1), DrawingKind::Long, points.clone())]);
        c.set_selected(Some(-1));
        c.render(0);
        c.pointer_move(310.0, 190.0);
        c.pointer_down(310.0, 190.0, 0);
        c.pointer_move(360.0, 170.0);
        // The server answers mid-drag: the same drawing, saved where it was placed.
        c.set_drawings(vec![DrawingShape::new(Some(42), DrawingKind::Long, points.clone())]);
        assert_eq!(c.selected(), Some(42), "still picked");
        assert_ne!(c.drawings[0].points, points, "where the pointer has it, not back where it was placed");
        c.pointer_move(400.0, 160.0);
        c.pointer_up(400.0, 160.0);
        let moved = c.take_events().into_iter().find_map(|e| match e {
            Event::DrawingChanged { id, points } => Some((id, points)),
            _ => None,
        });
        let (id, moved) = moved.expect("the move is told");
        assert_eq!(id, 42);
        assert!(moved[0].time > points[0].time && moved[0].price > points[0].price, "{moved:?}");
    }

    #[test]
    fn a_channel_is_picked_between_its_lines_and_offsets_by_its_third_point() {
        let mut c = chart();
        let a = c.anchor_at(200.0, 200.0).unwrap();
        let b = c.anchor_at(400.0, 150.0).unwrap();
        let third = c.anchor_at(300.0, 275.0).unwrap();
        c.set_drawings(vec![DrawingShape::new(Some(4), DrawingKind::Channel, vec![a, b, third])]);
        let placed = c.place(&c.drawings[0], false).unwrap();
        let handles = drawings::handles(&placed);
        // Six handles; the last rides the middle of the parallel line: 100px below the first.
        assert_eq!(handles.len(), 6);
        assert!((handles[5].0 - 300.0).abs() < 1.0 && (handles[5].1 - 275.0).abs() < 1.0, "{handles:?}");
        assert!((handles[2].0 - 200.0).abs() < 1.0 && (handles[2].1 - 300.0).abs() < 1.0, "the second line's left end: {handles:?}");
        assert_eq!(c.drawing_at(300.0, 230.0), Some(4), "inside the band");
        assert_eq!(c.drawing_at(300.0, 330.0), None, "outside it");
    }

    #[test]
    fn a_channel_stays_parallel_on_a_log_scale() {
        let mut c = chart();
        c.set_log_scale(true);
        c.render(1_800_000_000_000);
        // Across most of the pane's prices, where log and linear part ways most.
        let a = c.anchor_at(200.0, 520.0).unwrap();
        let b = c.anchor_at(400.0, 60.0).unwrap();
        let third = c.anchor_at(300.0, 390.0).unwrap();
        c.set_drawings(vec![DrawingShape::new(Some(4), DrawingKind::Channel, vec![a, b, third])]);
        let placed = c.place(&c.drawings[0], false).unwrap();
        let handles = drawings::handles(&placed);
        // 100px below the main line at both ends, so its middle is at the third point.
        assert!((handles[5].0 - 300.0).abs() < 0.5 && (handles[5].1 - 390.0).abs() < 0.5, "{handles:?}");
    }

    #[test]
    fn a_trend_angle_reads_its_angle_on_screen() {
        let mut c = chart();
        let a = c.anchor_at(200.0, 300.0).unwrap();
        let b = c.anchor_at(300.0, 200.0).unwrap();
        let mut d = DrawingShape::new(Some(8), DrawingKind::Trendline, vec![a, b]);
        d.style = DrawingStyle::from_pairs([("angle", "1")]);
        c.set_drawings(vec![d]);
        let texts: Vec<String> = c.render(0).texts.iter().map(|t| t.text.clone()).filter(|t| t.ends_with('°')).collect();
        assert_eq!(texts, vec!["45.0°".to_string()]);
    }

    #[test]
    fn a_vertical_line_and_a_crossline_are_caught_along_their_lines() {
        let mut c = chart();
        let p = c.anchor_at(300.0, 200.0).unwrap();
        c.set_drawings(vec![DrawingShape::new(Some(1), DrawingKind::Vertical, vec![p]), DrawingShape::new(Some(2), DrawingKind::Cross, vec![c.anchor_at(500.0, 120.0).unwrap()])]);
        assert_eq!(c.drawing_at(301.0, 420.0), Some(1), "anywhere down the vertical");
        assert_eq!(c.drawing_at(100.0, 121.0), Some(2), "along the crossline's level");
        assert_eq!(c.drawing_at(499.0, 400.0), Some(2), "and its time");
        assert_eq!(c.drawing_at(400.0, 300.0), None);
    }

    #[test]
    fn a_regression_fits_the_closes_between_its_times() {
        let mut c = chart();
        let (a, b) = (c.anchor_at(150.0, 200.0).unwrap(), c.anchor_at(450.0, 200.0).unwrap());
        c.set_drawings(vec![DrawingShape::new(Some(9), DrawingKind::Regression, vec![a, b])]);
        let placed = c.place(&c.drawings[0], false).unwrap();
        // Its band's four corners, then the middle line, as the painter reads them.
        let at = |i: usize| (placed.series[i].1, placed.series[i].2);
        let f = [at(4), at(5), at(0), at(1), at(3), at(2)];
        assert_eq!(placed.series.iter().map(|p| p.0).collect::<Vec<_>>(), [3.0, 1.0, 1.0, 1.0, 2.0, 1.0, 0.0, 1.0, 0.0, 1.0]);
        assert!((f[0].0 - 150.0).abs() < 1.0 && (f[1].0 - 450.0).abs() < 1.0, "from its first time to its second: {f:?}");
        // The bands either side of the line by the same distance on a linear scale.
        assert!(((f[2].1 - f[0].1) + (f[4].1 - f[0].1)).abs() < 0.5 && f[2].1 < f[0].1, "{f:?}");
        assert_eq!(c.drawing_at((f[0].0 + f[1].0) / 2.0, (f[0].1 + f[1].1) / 2.0), Some(9));
    }

    /// Stands in for the page's file: a main line between the first two points, a fill under it, and a ratio on it.
    fn stand_in(kind: u32, v: &[f64]) -> Vec<f64> {
        let kind = DrawingKind::ALL[kind as usize];
        assert!(v.len() >= 11 && v.len() % 2 == 1, "{kind:?}: {v:?}");
        assert_eq!((v[0], v[1], v[2] > 100.0, v[3] > 100.0), (0.0, 0.0, true, true), "its plot");
        let Some(&[ax, ay, bx, by]) = v[9..].first_chunk() else { return Vec::new() };
        if kind == DrawingKind::GhostFeed {
            return vec![bx, by - 10.0, by + 10.0, bx, by - 5.0, by + 5.0];
        }
        vec![3.0, ax, ay, 1.0, bx, ay, 1.0, bx, by, 2.0, ax, ay, 1.0, bx, by, 10.618, ax, by]
    }

    #[test]
    fn what_the_pages_file_makes_is_drawn_and_picked_as_the_engines_own() {
        let mut c = chart();
        let pts = vec![c.anchor_at(100.0, 300.0).unwrap(), c.anchor_at(200.0, 150.0).unwrap(), c.anchor_at(250.0, 250.0).unwrap()];
        c.set_drawings(vec![DrawingShape::new(Some(3), DrawingKind::Pitchfork, pts)]);
        c.drawings[0].style = DrawingStyle::from_pairs([("color", "#123456"), ("fill", "#654321"), ("width", "2")]);
        assert_eq!(painted(c.render(0), Color::hex(0x123456)), 0, "nothing before the file is here");
        assert_eq!(c.drawing_at(150.0, 225.0), None);
        c.set_made(stand_in);
        c.touch();
        let f = c.render(0);
        assert!(painted(f, Color::hex(0x123456)) > 0 && painted(f, Color::hex(0x654321)) == 3, "its line, and its one triangle");
        assert!(f.texts.iter().any(|t| t.text == "0.618"), "its ratio");
        assert_eq!(c.drawing_at(150.0, 225.0), Some(3), "on its line");
        assert_eq!(c.drawing_at(190.0, 285.0), Some(3), "in its fill");
        assert_eq!(c.drawing_at(110.0, 200.0), None, "beside both");
    }

    #[test]
    fn every_kind_stands_any_points_and_any_figure() {
        fn odd(_: u32, v: &[f64]) -> Vec<f64> {
            // Every code there is and some there are not, cut short, off the chart and not a number.
            let codes = [3.0, 1.0, 2.0, 0.0, 1.0, 1.0, -1.0, 10.5, 9.0, 8.0, 7.0, 99.0, -7.0, f64::NAN, 1.0];
            let mut out: Vec<f64> = codes.iter().enumerate().flat_map(|(i, &what)| [what, v[9 + i % 2] * 1e9, if i % 5 == 0 { f64::NAN } else { -1e12 }]).collect();
            out.push(1.0);
            out
        }
        let mut c = chart();
        let at = |c: &Chart, x: f32, y: f32| c.anchor_at(x, y).unwrap();
        let (near, far) = (at(&c, 300.0, 200.0), Anchor { time: 4e15, price: 1e300 });
        let sets: [Vec<Anchor>; 4] = [vec![near; 12], vec![far; 12], (0..12).map(|i| Anchor { time: near.time * f64::from(i % 3), price: -near.price * f64::from(i) }).collect(), (0..12).map(|i| at(&c, 80.0 * i as f32, 500.0 - 30.0 * i as f32)).collect()];
        for made in [stand_in as Made, odd as Made] {
            c.set_made(made);
            for kind in DrawingKind::ALL {
                for points in &sets {
                    for n in 1..=12 {
                        let mut shape = DrawingShape::new(Some(1), kind, points[..n].to_vec());
                        shape.label = Some("a\tb\n\nc".into());
                        shape.style = DrawingStyle::from_pairs([("size", "90"), ("ratio", "0.5"), ("alt", "1"), ("reverse", "1")]);
                        c.set_drawings(vec![shape]);
                        c.set_selected(Some(1));
                        c.render(0);
                        c.drawing_at(300.0, 200.0);
                    }
                }
            }
        }
    }

    #[test]
    fn a_box_fills_the_plot_and_zooming_out_goes_back_a_box_at_a_time() {
        for (log, left) in [(false, false), (true, false), (false, true)] {
            let mut c = chart();
            c.set_log_scale(log);
            c.set_axis_left(left);
            c.set_studies("");
            c.render(0);
            let view = |c: &Chart| (c.time.bar_spacing, c.time.right_offset, c.panes[0].scale.range, c.auto_scale());
            let first = view(&c);
            let (from, to) = (c.anchor_at(300.0, 100.0).unwrap(), c.anchor_at(600.0, 260.0).unwrap());
            c.zoom_box((300.0, 100.0), (600.0, 260.0));
            c.render(0);
            let (a, b) = (c.anchor_at(0.0, 0.0).unwrap(), c.anchor_at(c.plot_width(), c.panes[0].plot.bottom()).unwrap());
            let bar = 3_600_000.0;
            assert!((a.time - from.time).abs() < bar * 0.1 && (b.time - to.time).abs() < bar * 0.1, "its times across: {a:?} {from:?} {b:?} {to:?}");
            let part = (from.price - to.price) * 0.01;
            assert!((a.price - from.price).abs() < part && (b.price - to.price).abs() < part, "its prices from top to bottom: {a:?} {from:?} {b:?} {to:?}");
            assert!(!c.auto_scale());
            let second = view(&c);
            c.zoom_box((400.0, 200.0), (500.0, 300.0));
            c.render(0);
            assert!(c.time.bar_spacing > second.0);
            c.zoom_back();
            c.render(0);
            assert_eq!(view(&c), second, "one box back");
            c.zoom_back();
            c.render(0);
            assert_eq!(view(&c), first, "as it was, its axis following the bars again");
            c.zoom_back();
            c.render(0);
            assert_eq!(view(&c), first, "no further");
        }
    }

    #[test]
    fn a_box_of_hardly_anything_stays_within_what_the_chart_can_show() {
        let mut c = chart();
        for _ in 0..40 {
            c.zoom_box((500.0, 300.0), (504.0, 304.0));
            c.render(0);
            let (lo, hi) = c.panes[0].scale.range;
            assert!(hi > lo && c.time.bar_spacing <= c.time.max_spacing() && c.time.bar_spacing.is_finite());
            assert!(hi - lo >= 4.0 * 10f64.powi(-(c.precision() as i32)) * 0.999, "{lo} {hi}");
        }
        for _ in 0..40 {
            c.zoom_back();
        }
        c.render(0);
        assert!(c.auto_scale());
    }

    #[test]
    fn a_picture_is_moved_by_its_middle_and_sized_by_a_corner() {
        let mut c = chart();
        let at = c.anchor_at(400.0, 250.0).unwrap();
        let mut shape = DrawingShape::new(Some(6), DrawingKind::Image, vec![at]);
        shape.style = DrawingStyle::from_pairs([("size", "200"), ("ratio", "0.5")]);
        c.set_drawings(vec![shape]);
        assert_eq!(c.drawing_at(490.0, 290.0), Some(6), "anywhere on it");
        assert_eq!(c.drawing_at(400.0, 320.0), None, "under it");
        c.set_selected(Some(6));
        c.pointer_down(500.0, 300.0, 0);
        c.pointer_move(550.0, 310.0);
        c.pointer_up(550.0, 310.0);
        assert_eq!(c.take_events().into_iter().filter(|e| !matches!(e, Event::SelectionChanged(_))).collect::<Vec<_>>(), [Event::DrawingSized { id: 6, size: 300.0 }], "150 px either side of its middle");
        c.render(0);
        c.pointer_down(400.0, 250.0, 0);
        c.pointer_move(440.0, 270.0);
        c.pointer_up(440.0, 270.0);
        let moved = c.take_events().into_iter().find_map(|e| if let Event::DrawingChanged { points, .. } = e { Some(points) } else { None }).expect("moved");
        assert!(moved[0].time > at.time && moved[0].price < at.price);
        // As large at any zoom.
        c.zoom_box((300.0, 100.0), (600.0, 400.0));
        c.render(0);
        assert_eq!(drawings::sticker(&c.place(&c.drawings[0], false).unwrap()).w, 300.0);
    }

    #[test]
    fn a_polyline_closes_on_its_first_point_and_a_ghost_feed_ends_on_enter() {
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Polyline));
        for (x, y) in [(200.0, 200.0), (300.0, 150.0), (350.0, 300.0), (203.0, 202.0)] {
            click(&mut c, x, y);
            c.render(0);
        }
        let Some(Event::DrawingCreated { kind, points, .. }) = c.take_events().into_iter().next() else { panic!("closed") };
        assert_eq!((kind, points.len()), (DrawingKind::Polyline, 4));
        assert_eq!(points[0], points[3], "its first point again tells it is closed");

        c.set_tool(Some(DrawingKind::GhostFeed));
        for (x, y) in [(200.0, 200.0), (300.0, 150.0), (203.0, 202.0)] {
            click(&mut c, x, y);
            c.render(0);
        }
        assert!(c.take_events().is_empty(), "a ghost feed has nothing to close");
        assert!(c.key("Enter"));
        let Some(Event::DrawingCreated { kind, points, .. }) = c.take_events().into_iter().next() else { panic!("ended") };
        assert_eq!((kind, points.len()), (DrawingKind::GhostFeed, 3));
        assert!(!c.key("Enter"), "Enter is the page's again");
    }

    #[test]
    fn a_price_in_billions_reads_as_trillions_on_the_axis_and_the_last_price() {
        let mut c = chart();
        // TOTAL's own size: 1,500 to 1,950 billion.
        c.set_candles(candles(500).into_iter().map(|k| Candle { open: k.open * 15.0, high: k.high * 15.0, low: k.low * 15.0, close: k.close * 15.0, ..k }).collect());
        assert!(!c.render(1_800_000_000_000).texts.iter().any(|t| t.text.ends_with('T')), "no unit until it is asked for");
        c.set_price_billions(true);
        let last = c.candles().last().unwrap().close;
        let texts = &c.render(1_800_000_000_000).texts;
        assert!(texts.iter().any(|t| t.text == format_billions(last, 0.0)), "the last price as {}", format_billions(last, 0.0));
        assert!(texts.iter().filter(|t| t.text.ends_with('T')).count() > 3, "the axis in trillions");
    }

    #[test]
    fn marks_are_caught_where_they_are_drawn_and_a_tag_reads_its_price() {
        let mut c = chart();
        let up = c.anchor_at(200.0, 300.0).unwrap();
        let tag = c.anchor_at(400.0, 200.0).unwrap();
        c.set_drawings(vec![DrawingShape::new(Some(1), DrawingKind::MarkUp, vec![up]), DrawingShape::new(Some(2), DrawingKind::PriceLabel, vec![tag])]);
        assert_eq!(c.drawing_at(200.0, 315.0), Some(1), "the arrow sits under its bar");
        assert_eq!(c.drawing_at(400.0, 188.0), Some(2), "the tag sits over its price");
        assert_eq!(c.drawing_at(300.0, 250.0), None);
        let price = format_price(tag.price, Some(c.precision()));
        assert!(c.render(0).texts.iter().any(|t| t.text == price), "{price} on the tag");
    }

    #[test]
    fn a_fib_extension_lays_its_move_off_from_its_third_point() {
        let mut c = chart();
        let pts = vec![c.anchor_at(100.0, 300.0).unwrap(), c.anchor_at(200.0, 200.0).unwrap(), c.anchor_at(250.0, 260.0).unwrap()];
        let mut ext = DrawingShape::new(Some(4), DrawingKind::FibExt, pts);
        ext.style = DrawingStyle::from_pairs([("levels", "1,1")]);
        c.set_drawings(vec![ext]);
        // The 100% level: the first move's 100px rise, from the third point at 260.
        assert_eq!(c.drawing_at(300.0, 160.0), Some(4));
        assert_eq!(c.drawing_at(300.0, 200.0), None, "not at the move's own end");
    }

    #[test]
    fn an_anchored_vwap_runs_from_its_bar_with_its_first_band_on() {
        let mut c = chart();
        let anchor = c.anchor_at(200.0, 300.0).unwrap();
        let mut wide = DrawingShape::new(Some(2), DrawingKind::AnchoredVwap, vec![anchor]);
        wide.style = DrawingStyle::from_pairs([("bands", "1,1|2,1|3,0"), ("bandMode", "pct"), ("source", "4")]);
        c.set_drawings(vec![DrawingShape::new(Some(1), DrawingKind::AnchoredVwap, vec![anchor]), wide]);
        let vwap = c.place(&c.drawings[0], false).unwrap();
        assert!(vwap.series.len() > 2 && (vwap.series[0].0 - 200.0).abs() < c.time.bar_spacing as f32, "from its bar: {:?}", vwap.series.first());
        assert_eq!(vwap.bands.len(), vwap.series.len());
        let last = vwap.bands.last().unwrap();
        assert!(last[0] <= vwap.series.last().unwrap().1 && last[1] >= vwap.series.last().unwrap().1, "the first band either side: {last:?}");
        assert!(last[2].is_nan() && last[4].is_nan(), "the others off");
        let wide = c.place(&c.drawings[1], false).unwrap();
        let (mid, row) = (wide.series.last().unwrap().1, wide.bands.last().unwrap());
        let one = c.panes[0].scale.price(f64::from(mid)) * 0.01;
        assert!((c.panes[0].scale.price(f64::from(row[0])) - c.panes[0].scale.price(f64::from(mid)) - one).abs() < one * 0.05, "a percent out");
        assert!(row[2] < row[0] && row[5].is_nan(), "the second wider, the third off: {row:?}");
    }

    #[test]
    fn an_anchored_vwap_over_months_has_a_point_or_two_a_pixel() {
        let mut c = Chart::new(ChartTimeframe::M1);
        c.resize(1_600.0, 600.0, 1.0);
        c.set_styles("chart/minSpacing=0.02");
        c.set_candles(candles(60_000).into_iter().enumerate().map(|(i, b)| Candle { open_time: 1_700_000_000_000 + i as i64 * 60_000, ..b }).collect());
        c.render(1_800_000_000_000);
        let anchor = Anchor { time: c.candles[5_001].open_time as f64, price: c.candles[5_001].close };
        c.set_drawings(vec![DrawingShape::new(Some(1), DrawingKind::AnchoredVwap, vec![anchor])]);
        let near = c.place(&c.drawings[0], false).unwrap().series;
        assert!(near.windows(2).all(|w| (w[1].0 - w[0].0 - c.time.bar_spacing as f32).abs() < 0.01), "each bar its own, close in");
        c.time.bar_spacing = 0.026;
        c.show_newest();
        let line = c.place(&c.drawings[0], false).unwrap();
        let series = line.series;
        assert!(series.len() < 3_600 && line.bands.len() == series.len(), "{} for 55,000 bars", series.len());
        assert!((series[0].0 - c.time.x(5_001.0) as f32).abs() < 0.01, "from its own bar");
        assert_eq!(series.last().unwrap().0, c.time.x((c.total_bars() - 1) as f64) as f32, "to the newest");
        assert!(series[1..].windows(2).all(|w| (0.25..=1.01).contains(&(w[1].0 - w[0].0)) || w[1] == *series.last().unwrap()));
    }

    #[test]
    fn a_profile_counts_its_rows_its_value_area_and_its_delta() {
        let mut c = chart();
        let (a, b) = (c.anchor_at(150.0, 300.0).unwrap(), c.anchor_at(450.0, 300.0).unwrap());
        let mut fine = DrawingShape::new(Some(3), DrawingKind::VolumeProfile, vec![a, b]);
        fine.style = DrawingStyle::from_pairs([("rows", "200"), ("volume", "delta"), ("valueArea", "50"), ("devPoc", "1")]);
        c.set_drawings(vec![DrawingShape::new(Some(2), DrawingKind::VolumeProfile, vec![a, b]), fine, DrawingShape::new(Some(4), DrawingKind::AnchoredProfile, vec![a])]);
        let profile = c.place(&c.drawings[0], false).unwrap().profile.unwrap();
        assert_eq!(profile.rows.len(), 24);
        let total = |r: &(f32, f32, f64, f64)| r.2 + r.3;
        assert!(profile.rows.iter().all(|r| total(r) <= total(&profile.rows[profile.poc]) + 1e-9), "the point of control is the busiest row");
        assert!(profile.va.0 <= profile.poc && profile.poc <= profile.va.1);
        assert!((profile.x0 - 150.0).abs() < 1.0 && (profile.x1 - 450.0).abs() < 1.0);
        assert!(profile.rows[0].0 < profile.rows[0].1 && profile.rows[1].1 <= profile.rows[0].1, "low rows first, each top above its bottom");
        assert!(profile.developing.is_empty(), "worked out only when drawn");
        let fine = c.place(&c.drawings[1], false).unwrap().profile.unwrap();
        assert_eq!(fine.rows.len(), 200, "thinner rows when asked for more");
        assert!(!fine.developing.is_empty());
        let (whole, va) = (fine.rows.iter().map(total).sum::<f64>(), fine.rows[fine.va.0..=fine.va.1].iter().map(total).sum::<f64>());
        assert!(va >= whole * 0.5 && va < whole * 0.9, "half the volume in the value area: {va} of {whole}");
        let anchored = c.place(&c.drawings[2], false).unwrap().profile.unwrap();
        assert!((anchored.x0 - 150.0).abs() < 1.0 && anchored.x1 > 450.0, "from its anchor to the newest bar");
        let theme = Theme::default();
        assert!(drawings::profile_tags(&c.place(&c.drawings[0], false).unwrap(), &theme).is_empty(), "a fixed range one keeps off it unless asked");
        let right = c.panes[0].plot.right();
        c.set_drawings(vec![c.drawings[2].clone()]);
        let tags = drawings::profile_tags(&c.place(&c.drawings[0], false).unwrap(), &theme);
        assert_eq!(tags.len(), 1, "its POC on the price scale");
        assert_eq!(c.drawing_at(right - 3.0, anchored.mid(anchored.poc)), Some(4), "its rows stand against the price scale");
    }

    #[test]
    fn drawings_that_add_bars_up_stand_still_as_the_chart_lets_older_bars_go() {
        let all: Vec<Candle> = candles(3_000).into_iter().enumerate().map(|(i, b)| Candle { open_time: 1_700_000_000_000 + i as i64 * 60_000, ..b }).collect();
        let at = |i: usize| Anchor { time: all[i].open_time as f64, price: all[i].close };
        let made = |id: i64, kind: DrawingKind, points: Vec<Anchor>, style: &[(&str, &str)]| DrawingShape { style: DrawingStyle::from_pairs(style.iter().copied()), ..DrawingShape::new(Some(id), kind, points) };
        let drawn = vec![
            made(1, DrawingKind::VolumeProfile, vec![at(200), at(2_900)], &[("rows", "60")]),
            made(2, DrawingKind::VolumeProfile, vec![at(200), at(2_900)], &[("rows", "40"), ("rowsBy", "ticks"), ("devPoc", "1")]),
            made(3, DrawingKind::AnchoredProfile, vec![at(300)], &[]),
            made(4, DrawingKind::AnchoredVwap, vec![at(250)], &[]),
            made(5, DrawingKind::Regression, vec![at(400), at(2_950)], &[]),
            made(6, DrawingKind::VolumeProfile, vec![at(100), at(900)], &[]),
        ];
        let chart = |held: usize, before: bool| {
            let mut c = Chart::new(ChartTimeframe::M1);
            c.resize(900.0, 600.0, 1.0);
            if before {
                c.set_before(all.clone());
            }
            c.set_candles(all[3_000 - held..].to_vec());
            let (t, last) = (all[2_999].open_time + 60_000, all[2_999]);
            c.set_live(Some(LiveBar { open_time: t, open: last.close, high: last.high + 1.0, low: last.low - 1.0, close: last.close, volume: 7.0, closed: false }));
            c.set_drawings(drawn.clone());
            c.render(1_800_000_000_000);
            c
        };
        // In prices, as each chart has a scale of its own: a profile's levels, and the last of a line.
        let told = |c: &Chart, i: usize| {
            let placed = c.place(&c.drawings[i], false)?;
            let price = |y: f32| c.panes[0].scale.price(f64::from(y));
            Some(match placed.profile {
                Some(p) => p.levels.iter().copied().chain([p.rows.iter().map(|r| r.2 + r.3).sum::<f64>(), p.developing.len() as f64]).collect::<Vec<_>>(),
                // A regression's points say what they are first.
                None => placed.series.last().map(|q| vec![price(if i == 4 { q.2 } else { q.1 })])?,
            })
        };
        let (whole, near, blind) = (chart(3_000, false), chart(600, true), chart(600, false));
        for i in 0..drawn.len() {
            let (a, b) = (told(&whole, i).unwrap(), told(&near, i).unwrap());
            assert!(a.iter().zip(&b).all(|(x, y)| (x - y).abs() < 1e-3 * x.abs().max(1.0)), "drawing {}: {a:?} then {b:?}", i + 1);
            assert_ne!(told(&blind, i), Some(b), "drawing {} without the older bars", i + 1);
        }
        assert_eq!(told(&near, 0), told(&near, 0), "and the same when it is kept");
        // The window slid on by a bar: a range closed long ago is not added up again, an anchored one is, and both are as on a chart that never kept any.
        let mut slid = chart(600, true);
        let (was, next) = (told(&slid, 0), Candle { open_time: all[2_999].open_time + 60_000, high: all[2_999].high + 40.0, ..all[2_999] });
        let moved: Vec<Candle> = all[2_401..].iter().copied().chain([next]).collect();
        slid.set_candles(moved.clone());
        let mut fresh = Chart::new(ChartTimeframe::M1);
        fresh.resize(900.0, 600.0, 1.0);
        fresh.set_before(all.clone());
        fresh.set_candles(moved);
        fresh.set_drawings(drawn.clone());
        for c in [&mut slid, &mut fresh] {
            c.render(1_800_000_000_000);
        }
        assert_eq!(told(&slid, 0), was);
        for i in 0..3 {
            assert_eq!(told(&slid, i), told(&fresh, i), "drawing {}", i + 1);
        }
    }

    #[test]
    fn a_bars_pattern_copies_its_range_to_its_third_point() {
        let mut c = chart();
        let pts = vec![c.anchor_at(150.0, 300.0).unwrap(), c.anchor_at(250.0, 300.0).unwrap(), c.anchor_at(400.0, 220.0).unwrap()];
        c.set_drawings(vec![DrawingShape::new(Some(7), DrawingKind::BarsPattern, pts.clone())]);
        let placed = c.place(&c.drawings[0], false).unwrap();
        let (la, lb) = (c.drawing_logical(&c.drawings[0], pts[0].time).unwrap(), c.drawing_logical(&c.drawings[0], pts[1].time).unwrap());
        assert_eq!(placed.series.len(), 2 * ((lb.round() - la.round()) as usize + 1), "a wick and a body for each bar in the range");
        assert!((placed.series[0].0 - placed.points[2].0).abs() < c.time.bar_spacing as f32, "the copy starts at the third point's bar");
        assert!((placed.series[1].1 - 220.0).abs() < 1.0, "its first bar opens at the third point's price: {:?}", placed.series[1]);
    }

    #[test]
    fn a_fills_arrow_sits_under_its_bar_whatever_its_price() {
        let mut c = chart();
        let at = c.anchor_at(300.0, 100.0).unwrap();
        let mut up = DrawingShape::new(Some(-5), DrawingKind::MarkUp, vec![at]);
        up.style = DrawingStyle::from_pairs([("atBar", "1")]);
        c.set_drawings(vec![up]);
        let placed = c.place(&c.drawings[0], false).unwrap();
        let bar = c.bar(c.drawing_logical(&c.drawings[0], at.time).unwrap().round() as usize).unwrap();
        assert!((placed.points[0].1 - (c.panes[0].scale.y(bar.low) as f32 + 4.0)).abs() < 0.5, "under the low: {:?}", placed.points[0]);
    }

    #[test]
    fn fills_on_one_bar_stand_in_a_column() {
        let mut c = chart();
        let at = c.anchor_at(300.0, 100.0).unwrap();
        let mark = |badge: &str| {
            let mut s = DrawingShape::new(Some(-5), DrawingKind::MarkDown, vec![at]);
            s.style = DrawingStyle::from_pairs([("atBar", "1"), ("badge", badge)]);
            s
        };
        c.set_drawings(vec![mark("1"), mark("1"), mark("1")]);
        let y = |c: &Chart, i: usize| c.place(&c.drawings[i], false).unwrap().points[0].1;
        assert!(((y(&c, 0) - y(&c, 1)) - 22.0).abs() < 0.5 && ((y(&c, 1) - y(&c, 2)) - 22.0).abs() < 0.5, "each badge a badge's height further over the high");
        c.set_drawings(vec![mark("0"), mark("0")]);
        assert!(((y(&c, 0) - y(&c, 1)) - 17.0).abs() < 0.5, "each arrow an arrow's height further");
    }

    /// A zone of the reader's own on screen: the chart, and where its corners are.
    fn zoned(style: &[(&str, &str)], label: Option<&str>) -> (Chart, (f32, f32), (f32, f32)) {
        let mut c = chart();
        let _ = c.render(0);
        let (a, b) = (c.anchor_at(300.0, 100.0).unwrap(), c.anchor_at(500.0, 220.0).unwrap());
        let mut d = DrawingShape::new(Some(6), DrawingKind::Rect, vec![a, b]);
        d.style = drawings::DrawingStyle::from_pairs(style.iter().copied());
        d.label = label.map(str::to_string);
        c.set_drawings(vec![d]);
        let p = c.place(&c.drawings[0], false).unwrap().points;
        (c, p[0], p[1])
    }

    #[test]
    fn a_zone_is_picked_anywhere_in_it_and_only_its_dots_are_held_before_that() {
        let (mut c, a, b) = zoned(&[], None);
        let m = ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
        let dots = |c: &mut Chart, x: f32, y: f32| {
            c.pointer_move(x, y);
            let h = c.theme.handle;
            c.render(0).colors.iter().filter(|v| **v == [h.r, h.g, h.b, h.a]).count()
        };
        let bare = dots(&mut c, a.0 - 60.0, m.1);
        assert!(dots(&mut c, m.0, m.1) > bare, "under the mouse it shows its dots");
        c.pointer_move(a.0 - 60.0, m.1);
        assert!(!c.needs_render(0) && c.needs_over(0), "its dots are the light layer's: the chart is not drawn again for them");
        c.pointer_move(m.0, m.1);
        assert!(!c.needs_render(0));
        assert_eq!(c.cursor, Cursor::Pointer);
        // A drag from inside it still moves the chart.
        let before = (c.time.right_offset, c.drawings[0].points.clone());
        c.pointer_down(m.0, m.1, 0);
        c.pointer_move(m.0 - 40.0, m.1);
        c.pointer_up(m.0 - 40.0, m.1);
        assert!(c.time.right_offset != before.0 && c.drawings[0].points == before.1 && c.selected.is_none(), "the chart went, not the zone");
        let (mut c, a, b) = zoned(&[], None);
        let m = ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
        // One from a dot reshapes it, and picks it.
        c.pointer_down(a.0, a.1, 0);
        c.pointer_move(a.0 - 20.0, a.1 - 10.0);
        c.pointer_up(a.0 - 20.0, a.1 - 10.0);
        assert_eq!(c.selected, Some(6));
        assert!(c.take_events().iter().any(|e| matches!(e, Event::DrawingChanged { id: 6, .. })));
        // Picked, a click in it asks for its words; a tremble is still a click, and its edge asks for nothing.
        c.pointer_down(m.0, m.1, 0);
        c.pointer_move(m.0 + 2.0, m.1);
        c.pointer_up(m.0 + 2.0, m.1);
        assert_eq!(c.take_events(), [Event::Inside(6)]);
        c.pointer_down(b.0, m.1 + 20.0, 0);
        c.pointer_up(b.0, m.1 + 20.0);
        assert_eq!(c.take_events(), []);
        // And a drag from inside it moves it now.
        c.pointer_down(m.0, m.1, 0);
        c.pointer_move(m.0 + 30.0, m.1);
        c.pointer_up(m.0 + 30.0, m.1);
        assert!(matches!(c.take_events()[..], [Event::DrawingChanged { id: 6, .. }]));
    }

    #[test]
    fn every_kind_shows_its_dots_under_the_mouse_and_is_held_by_them_at_once() {
        let spots = [(300.0, 120.0), (520.0, 220.0), (420.0, 260.0), (600.0, 140.0), (650.0, 240.0), (700.0, 160.0), (740.0, 220.0)];
        let mut without = Vec::new();
        for kind in DrawingKind::ALL {
            let mut c = chart();
            c.set_made(stand_in);
            let _ = c.render(0);
            // A position's entry is between its stop and its target.
            let spots = if kind.is_position() { vec![(300.0, 180.0), (520.0, 240.0), (420.0, 120.0)] } else { spots.to_vec() };
            let points: Vec<Anchor> = spots.iter().take(kind.arity().clamp(1, 7)).map(|(x, y)| c.anchor_at(*x, *y).unwrap()).collect();
            let mut shape = DrawingShape::new(Some(3), kind, points);
            shape.label = Some("words".into());
            c.set_drawings(vec![shape]);
            let _ = c.render(0);
            let dots = |c: &mut Chart| {
                let h = c.theme.handle;
                c.render(0).colors.iter().filter(|v| **v == [h.r, h.g, h.b, h.a]).count()
            };
            let bare = dots(&mut c);
            let all: Vec<(f32, f32)> = drawings::handles(&c.place(&c.drawings[0], false).unwrap());
            let held: Vec<usize> = (0..all.len()).filter(|i| {
                c.pointer_move(all[*i].0, all[*i].1);
                c.drawing_at(all[*i].0, all[*i].1) == Some(3) && dots(&mut c) > bare && c.handle_at(all[*i].0, all[*i].1).is_some()
            }).collect();
            if held.len() < all.len() {
                without.push((kind, all.len(), held));
            }
            c.pointer_move(5.0, 5.0);
            assert_eq!(dots(&mut c), bare, "{kind:?}: away from it they are gone");
        }
        assert!(without.is_empty(), "{without:?}");
    }

    #[test]
    fn a_zone_without_a_fill_or_under_a_finger_is_caught_by_its_edge_alone() {
        let (mut c, a, b) = zoned(&[("fillOn", "0")], None);
        let m = ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
        assert_eq!((c.drawing_at(m.0, m.1), c.drawing_at(a.0, m.1)), (None, Some(6)));
        c.set_selected(Some(6));
        assert_eq!(c.drawing_at(m.0, m.1), Some(6), "picked, all of it is in the hand");
        let (mut c, a, b) = zoned(&[], None);
        let m = ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
        assert_eq!((c.drawing_menu_at(m.0, m.1), c.drawing_menu_at(a.0, m.1)), (None, Some(6)), "the chart's own menu opens inside it");
        c.set_touch(true);
        assert_eq!((c.drawing_at(m.0, m.1), c.drawing_at(a.0, m.1)), (None, Some(6)), "a tap inside is the crosshair's");
    }

    #[test]
    fn a_line_drawn_in_a_zone_is_nearer_than_the_zone_around_it() {
        let (mut c, a, b) = zoned(&[], None);
        let m = ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
        let line = DrawingShape::new(Some(2), DrawingKind::Horizontal, vec![c.anchor_at(m.0, m.1).unwrap()]);
        // Made before the zone, and so under it.
        c.set_drawings(vec![line, c.drawings[0].clone()]);
        let y = c.place(&c.drawings[0], false).unwrap().points[0].1;
        assert_eq!((c.drawing_at(m.0, y + 3.0), c.drawing_at(m.0, y + 20.0)), (Some(2), Some(6)));
    }

    #[test]
    fn words_that_do_not_fit_their_shape_are_not_shown_but_while_typed() {
        let says = |style: &[(&str, &str)], words: &str| {
            let (mut c, ..) = zoned(style, Some(words));
            c.render(0).texts.iter().any(|t| words.starts_with(t.text.as_str()) && !t.text.is_empty())
        };
        let (long, mid) = ("a great many words that are wider than it", ("textV", "middle"));
        assert!(says(&[mid], "Supply") && says(&[], "Supply"));
        assert!(!says(&[mid], long) && !says(&[("textV", "inner")], long) && !says(&[], long), "two hundred pixels are too few");
        assert!(says(&[("textV", "top")], long) && says(&[("textV", "bottom")], long), "over and under it there is room");
        assert!(says(&[mid, ("typing", "1")], long), "typed, they are seen");
        assert!(!says(&[mid], "a\nb\nc\nd\ne\nf\ng\nh\ni\nj"), "nor taller than it");
    }

    #[test]
    fn a_zone_has_eight_handles_and_a_side_moves_alone() {
        let mut c = chart();
        let a = c.anchor_at(200.0, 200.0).unwrap();
        let b = c.anchor_at(400.0, 300.0).unwrap();
        c.set_drawings(vec![DrawingShape::new(Some(6), DrawingKind::Rect, vec![a, b])]);
        c.set_selected(Some(6));
        let handles = drawings::handles(&c.place(&c.drawings[0], false).unwrap());
        assert_eq!(handles.len(), 8);
        assert!((handles[6].0 - 300.0).abs() < 1.0 && (handles[6].1 - 200.0).abs() < 1.0, "the top's middle: {handles:?}");
        // The top's middle, dragged up: the top moves, the sides stay.
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_move(330.0, 150.0);
        c.pointer_up(330.0, 150.0);
        let placed = c.place(&c.drawings[0], false).unwrap();
        let (p, q) = (placed.points[0], placed.points[1]);
        assert!((p.1 - 150.0).abs() < 1.0 && (q.1 - 300.0).abs() < 1.0, "{p:?} {q:?}");
        assert!((p.0 - 200.0).abs() < 1.0 && (q.0 - 400.0).abs() < 1.0, "{p:?} {q:?}");
        // The bottom-left corner, dragged: the left side and the bottom.
        c.pointer_down(200.0, 300.0, 0);
        c.pointer_move(180.0, 340.0);
        c.pointer_up(180.0, 340.0);
        let placed = c.place(&c.drawings[0], false).unwrap();
        let (p, q) = (placed.points[0], placed.points[1]);
        assert!((p.0 - 180.0).abs() < 6.0 && (q.1 - 340.0).abs() < 1.0 && (p.1 - 150.0).abs() < 1.0, "{p:?} {q:?}");
    }

    #[test]
    fn a_channel_line_moves_by_its_middle_and_its_second_line_by_its_ends() {
        let mut c = chart();
        let a = c.anchor_at(200.0, 200.0).unwrap();
        let b = c.anchor_at(400.0, 150.0).unwrap();
        let third = c.anchor_at(300.0, 275.0).unwrap();
        c.set_drawings(vec![DrawingShape::new(Some(4), DrawingKind::Channel, vec![a, b, third])]);
        c.set_selected(Some(4));
        // The first line's middle, dragged down 20px: that line moves, the second stays.
        c.pointer_down(300.0, 175.0, 0);
        c.pointer_move(300.0, 195.0);
        c.pointer_up(300.0, 195.0);
        let placed = c.place(&c.drawings[0], false).unwrap();
        let handles = drawings::handles(&placed);
        assert!((handles[0].1 - 220.0).abs() < 1.0 && (handles[1].1 - 170.0).abs() < 1.0, "{handles:?}");
        assert!((handles[5].1 - 275.0).abs() < 1.0, "the second line stays: {handles:?}");
        // The second line's right end, dragged out to the right: the channel is longer, its slope the same.
        c.pointer_down(handles[3].0, handles[3].1, 0);
        c.pointer_move(450.0, handles[3].1);
        c.pointer_up(450.0, handles[3].1);
        let placed = c.place(&c.drawings[0], false).unwrap();
        let after = drawings::handles(&placed);
        let slope = |p: (f32, f32), q: (f32, f32)| (q.1 - p.1) / (q.0 - p.0);
        assert!((after[1].0 - handles[1].0 - 50.0).abs() < 6.0, "{after:?}");
        assert!((slope(after[0], after[1]) - slope(handles[0], handles[1])).abs() < 0.02, "{after:?}");
    }

    #[test]
    fn an_alert_line_is_found_under_the_pointer_and_dragged_to_a_new_price() {
        let mut c = chart();
        let level = c.anchor_at(300.0, 200.0).unwrap().price;
        c.set_alerts(vec![AlertLine::at(9, level)]);
        c.render(1_800_000_000_000);
        assert_eq!(c.alert_at(300.0, 202.0).map(|(id, _)| id), Some(9));
        assert_eq!(c.alert_at(300.0, 220.0), None);
        c.pointer_move(300.0, 200.0);
        assert_eq!(c.legend().alert.map(|(id, _)| id), Some(9), "the page is told which one is hovered");

        // Not picked yet, a drag that starts on it pans instead of moving it.
        c.pointer_down(300.0, 200.0, 0);
        c.pointer_move(300.0, 260.0);
        c.pointer_up(300.0, 260.0);
        assert!(!c.take_events().iter().any(|e| matches!(e, Event::AlertMoved { .. })), "a press that grazes the line leaves it be");
        let level_y = c.panes[0].scale.y(level) as f32;
        click(&mut c, 300.0, level_y);
        assert_eq!(c.selected_alert, Some(9), "a click picks it");

        c.pointer_down(300.0, level_y, 0);
        c.pointer_move(300.0, level_y + 60.0);
        // A refresh from the page mid-drag does not snap it back.
        c.set_alerts(vec![AlertLine::at(9, level)]);
        c.pointer_up(300.0, level_y + 60.0);
        let moved = c.take_events().into_iter().find_map(|e| match e {
            Event::AlertMoved { id: 9, price } => Some(price),
            _ => None,
        });
        let expected = c.anchor_at(300.0, level_y + 60.0).unwrap().price;
        assert!(moved.is_some_and(|p| (p - expected).abs() < 0.01 * expected.abs()), "{moved:?} vs {expected}");
        assert!(moved.unwrap() < level, "dragged down is lower");
        click(&mut c, 300.0, 40.0);
        assert_eq!(c.selected_alert, None, "a click elsewhere lets it go");
        let level_y = c.panes[0].scale.y(c.alerts[0].price) as f32;
        click(&mut c, 300.0, level_y);
        c.set_selected(None);
        assert_eq!(c.selected_alert, Some(9), "the page echoing no drawing picked does not let it go");
        assert!(c.key("Escape"));
        assert_eq!(c.selected_alert, None, "Escape does");
    }

    #[test]
    fn an_alert_is_dragged_by_its_badge_on_the_price_axis_too() {
        let mut c = chart();
        let level = c.anchor_at(300.0, 200.0).unwrap().price;
        c.set_alerts(vec![AlertLine::at(9, level)]);
        c.render(1_800_000_000_000);
        let axis_x = c.plot_width() + 10.0;
        assert_eq!(c.alert_handle_at(axis_x, 203.0).map(|(id, _)| id), Some(9), "the badge is a handle");
        assert_eq!(c.alert_handle_at(axis_x, 260.0), None, "the bare axis is not");

        // The first press on the badge picks the alert, the next moves it.
        c.pointer_down(axis_x, 200.0, 0);
        c.pointer_move(axis_x, 150.0);
        c.pointer_up(axis_x, 150.0);
        assert!(!c.take_events().iter().any(|e| matches!(e, Event::AlertMoved { .. })));
        assert_eq!(c.selected_alert, Some(9));
        c.pointer_down(axis_x, 200.0, 0);
        c.pointer_move(axis_x, 150.0);
        c.pointer_up(axis_x, 150.0);
        let moved = c.take_events().into_iter().find_map(|e| match e {
            Event::AlertMoved { id: 9, price } => Some(price),
            _ => None,
        });
        assert!(moved.is_some_and(|p| p > level), "dragged up is higher, not a price scale zoom: {moved:?}");
        assert!(c.auto_scale(), "the scale was not touched");
    }

    #[test]
    fn an_alert_line_is_drawn_in_its_own_style() {
        let mut c = chart();
        let level = c.anchor_at(300.0, 200.0).unwrap().price;
        let t = c.theme.clone();
        let count = |c: &mut Chart, color: Color| c.render(1_800_000_000_000).colors.iter().copied().filter(|p| *p == [color.r, color.g, color.b, color.a]).count();

        c.set_alerts(vec![AlertLine::at(9, level)]);
        assert!(count(&mut c, t.alert) > 0, "unstyled, in the theme's colour as before");

        let faint = Color::hex(0xf23645).with_alpha(0x60);
        c.set_alerts(vec![AlertLine { color: Some(faint), dash: Dash::Solid, width: 2.0, ..AlertLine::at(9, level) }]);
        assert!(count(&mut c, faint) > 0, "the line in its colour, at its opacity");
        assert!(count(&mut c, faint.with_alpha(255)) > 0, "its ring and badge in the colour whole, to be found and read");
        assert_eq!(count(&mut c, t.alert), 0, "and nothing left in the theme's");
    }

    #[test]
    fn a_finger_scaling_or_panning_past_an_alert_leaves_it_where_it_is() {
        let mut c = chart();
        let level = c.anchor_at(300.0, 200.0).unwrap().price;
        c.set_alerts(vec![AlertLine::at(9, level)]);
        c.render(1_800_000_000_000);
        c.set_touch(true);
        let axis_x = c.plot_width() + 10.0;

        // On its badge, the drag a phone scales prices with.
        c.pointer_down(axis_x, 200.0, 0);
        c.pointer_move(axis_x, 150.0);
        c.pointer_up(axis_x, 150.0);
        // And across its line, the drag that pans.
        c.pointer_down(300.0, 201.0, 0);
        c.pointer_move(300.0, 260.0);
        c.pointer_up(300.0, 260.0);
        assert!(!c.take_events().iter().any(|e| matches!(e, Event::AlertMoved { .. })), "neither moved the alert");
        assert!(!c.auto_scale(), "the axis drag scaled prices instead");

        // Held, the line is taken — from a little further than a pointer reaches.
        c.pointer_down(300.0, c.panes[0].scale.y(level) as f32 + 12.0, 0);
        c.pointer_hold(300.0, c.panes[0].scale.y(level) as f32 + 12.0);
        c.pointer_move(300.0, 100.0);
        c.pointer_up(300.0, 100.0);
        let moved = c.take_events().into_iter().find_map(|e| match e {
            Event::AlertMoved { id: 9, price } => Some(price),
            _ => None,
        });
        assert!(moved.is_some_and(|p| p > level), "{moved:?}");
    }

    #[test]
    fn a_fingertip_that_rolls_a_little_still_taps_a_point_down() {
        let mut c = chart();
        c.render(1_800_000_000_000);
        c.set_touch(true);
        c.set_tool(Some(DrawingKind::Trendline));
        // Each tap wobbles some nine pixels between touch and lift, as a thumb does.
        let tap = |c: &mut Chart, x: f32, y: f32| {
            c.pointer_down(x, y, 0);
            c.pointer_move(x + 6.0, y + 7.0);
            c.pointer_up(x + 6.0, y + 7.0);
        };
        tap(&mut c, 200.0, 200.0); // the crosshair
        tap(&mut c, 200.0, 200.0); // the first point
        c.pointer_down(100.0, 300.0, 0); // slid to aim the second
        c.pointer_move(160.0, 260.0);
        c.pointer_up(160.0, 260.0);
        tap(&mut c, 160.0, 260.0); // the second point
        // Read as a drag, the first tap alone drew a stub a few pixels long and put the tool down.
        let lines: Vec<_> = c.take_events().into_iter().filter_map(|e| match e {
            Event::DrawingCreated { kind: DrawingKind::Trendline, points, .. } => Some(points),
            _ => None,
        }).collect();
        assert_eq!(lines.len(), 1, "one line");
        let y = |p: &Anchor| c.panes[0].scale.y(p.price) as f32;
        assert!((y(&lines[0][1]) - y(&lines[0][0])).abs() > 30.0, "from the first point to the aimed second, not a stub");
    }

    #[test]
    fn drawings_go_in_a_study_pane_on_its_values() {
        let mut c = chart();
        c.set_studies("rsi:14");
        c.render(1_800_000_000_000);
        let (price, rsi) = (c.panes[0], c.panes[1]);
        assert_eq!(rsi.group, Group::Pct);
        let (top, bottom) = (rsi.plot.y + rsi.plot.h * 0.2, rsi.plot.y + rsi.plot.h * 0.8);

        // A line dragged across the RSI pane is the RSI pane's, on its own values.
        c.set_tool(Some(DrawingKind::Trendline));
        c.pointer_down(300.0, bottom, 0);
        c.pointer_move(360.0, (top + bottom) / 2.0);
        c.pointer_move(420.0, top);
        c.pointer_up(420.0, top);
        let Some(Event::DrawingCreated { kind: DrawingKind::Trendline, points, pane }) = c.take_events().into_iter().find(|e| matches!(e, Event::DrawingCreated { .. })) else { panic!("drawn") };
        assert_eq!(pane, Some(Group::Pct));
        let value = |y: f32| rsi.scale.price(f64::from(y));
        assert!((points[0].price - value(bottom)).abs() < 1e-6 && (points[1].price - value(top)).abs() < 1e-6, "its values, not prices");

        // Kept, it stands in that pane, is caught there and nowhere over the candles.
        let mut shape = DrawingShape::new(Some(7), DrawingKind::Trendline, points.clone());
        shape.style.set("pane", "pct");
        c.set_drawings(vec![shape]);
        c.render(1_800_000_000_000);
        let placed = c.place(&c.drawings[0], false).expect("placed");
        assert_eq!(placed.plot, rsi.plot);
        assert!((placed.points[0].1 - bottom).abs() < 0.5 && (placed.points[1].1 - top).abs() < 0.5);
        let middle = ((placed.points[0].0 + placed.points[1].0) / 2.0, (placed.points[0].1 + placed.points[1].1) / 2.0);
        assert_eq!(c.drawing_at(middle.0, middle.1), Some(7), "caught on its line");
        let over_candles = price.plot.y + price.plot.h / 2.0;
        assert_eq!(c.drawing_at(middle.0, over_candles), None);
        // A click there picks it, and its handle drags it within the pane.
        c.set_tool(None);
        c.pointer_down(middle.0, middle.1, 0);
        c.pointer_up(middle.0, middle.1);
        assert_eq!(c.selected, Some(7));

        // A brush likewise; a position, which is priced, is not placed there.
        c.set_tool(Some(DrawingKind::Brush));
        c.pointer_down(200.0, bottom, 0);
        for i in 1..20 {
            c.pointer_move(200.0 + i as f32 * 5.0, bottom - i as f32);
        }
        c.pointer_up(300.0, bottom - 20.0);
        assert!(c.take_events().iter().any(|e| matches!(e, Event::DrawingCreated { kind: DrawingKind::Brush, pane: Some(Group::Pct), .. })));
        c.set_tool(Some(DrawingKind::Long));
        c.pointer_down(300.0, bottom, 0);
        c.pointer_up(300.0, bottom);
        assert!(!c.take_events().iter().any(|e| matches!(e, Event::DrawingCreated { .. })));

        // The study gone, so is its drawing: it comes back with it.
        c.set_studies("");
        c.render(1_800_000_000_000);
        assert!(c.place(&c.drawings[0], false).is_none());
    }

    #[test]
    fn a_finger_sliding_the_chart_shows_no_crosshair_and_a_mouse_dragging_does() {
        for touch in [true, false] {
            let mut c = chart();
            c.render(1_800_000_000_000);
            c.set_touch(touch);
            let before = c.time.right_offset;
            c.pointer_down(400.0, 300.0, 0);
            for i in 1..=10 {
                c.pointer_move(400.0 + i as f32 * 12.0, 300.0);
            }
            assert_ne!(c.time.right_offset, before, "it pans");
            assert_eq!(c.crosshair.is_some(), !touch, "touch {touch}");
            c.pointer_up(520.0, 300.0);
        }
    }

    #[test]
    fn a_tap_pins_the_crosshair_a_finger_moves_it_and_a_tool_places_there() {
        let mut c = chart();
        c.render(1_800_000_000_000);
        c.set_touch(true);
        let tap = |c: &mut Chart, x: f32, y: f32| {
            c.pointer_down(x, y, 0);
            c.pointer_up(x, y);
            c.pointer_leave();
        };
        tap(&mut c, 300.0, 200.0);
        assert_eq!(c.crosshair, Some((300.0, 200.0)), "shown where tapped, and kept when the finger lifts");

        // A finger anywhere moves it by its motion; the chart does not pan.
        let before = c.time.right_offset;
        c.pointer_down(500.0, 300.0, 0);
        c.pointer_move(520.0, 290.0);
        c.pointer_move(540.0, 280.0);
        c.pointer_up(540.0, 280.0);
        c.pointer_leave();
        assert_eq!(c.crosshair, Some((340.0, 180.0)));
        assert_eq!(c.time.right_offset, before);

        tap(&mut c, 600.0, 300.0);
        assert_eq!(c.crosshair, None, "the next tap puts it away");

        // With a tool: the first tap shows it, a tap places an anchor where it stands, not under the finger.
        c.set_tool(Some(DrawingKind::Trendline));
        tap(&mut c, 300.0, 200.0);
        assert!(c.placed.is_empty() && c.crosshair == Some((300.0, 200.0)));
        tap(&mut c, 700.0, 350.0);
        let first = c.anchor_at(300.0, 200.0).unwrap();
        assert_eq!(c.placed, vec![first], "placed at the crosshair");
        c.pointer_down(700.0, 350.0, 0);
        c.pointer_move(760.0, 330.0);
        c.pointer_up(760.0, 330.0);
        tap(&mut c, 100.0, 100.0);
        let events = c.take_events();
        let Some(Event::DrawingCreated { points, .. }) = events.iter().find(|e| matches!(e, Event::DrawingCreated { .. })) else { panic!("{events:?}") };
        assert_eq!(points[1], c.anchor_at(360.0, 180.0).unwrap());

        // A drawing picked by a tap is put down by the next tap beside it, not pinned under the crosshair.
        let (a, b) = (c.anchor_at(300.0, 150.0).unwrap(), c.anchor_at(500.0, 250.0).unwrap());
        c.set_drawings(vec![DrawingShape::new(Some(9), DrawingKind::Trendline, vec![a, b])]);
        c.render(1_800_000_000_000);
        if c.crosshair.is_some() {
            tap(&mut c, 650.0, 380.0);
        }
        assert_eq!(c.crosshair, None, "the line drawn last left the crosshair up: a tap put it away");
        tap(&mut c, 400.0, 200.0);
        assert_eq!((c.selected, c.crosshair), (Some(9), None), "picked, no crosshair");
        tap(&mut c, 650.0, 380.0);
        assert_eq!((c.selected, c.crosshair), (None, None), "put down by a tap beside it");
        tap(&mut c, 650.0, 380.0);
        assert_eq!(c.crosshair, Some((650.0, 380.0)), "and the next tap shows the crosshair again");
        tap(&mut c, 650.0, 380.0);

        // A mouse again: no pinned crosshair.
        c.set_touch(false);
        c.pointer_leave();
        assert_eq!(c.crosshair, None);
    }

    #[test]
    fn a_held_finger_is_a_crosshair_and_with_a_tool_it_aims() {
        let mut c = chart();
        c.set_touch(true);
        let before = c.time.right_offset;
        c.pointer_down(400.0, 300.0, 0);
        c.pointer_hold(400.0, 300.0);
        c.pointer_move(250.0, 180.0);
        assert_eq!(c.time.right_offset, before, "a held finger does not pan");
        assert_eq!(c.crosshair, Some((250.0, 180.0)), "the crosshair goes with it");
        c.pointer_up(250.0, 180.0);
        assert_eq!(c.crosshair, Some((250.0, 180.0)), "and stays where it was let go, to be read");
        assert!(c.drawings.is_empty() && c.take_events().is_empty(), "with no tool, nothing is placed");

        c.set_tool(Some(DrawingKind::Trendline));
        let aim = |c: &mut Chart, from: (f32, f32), to: (f32, f32)| {
            c.pointer_down(from.0, from.1, 0);
            c.pointer_hold(from.0, from.1);
            c.pointer_move(to.0, to.1);
            c.pointer_up(to.0, to.1);
        };
        aim(&mut c, (300.0, 300.0), (320.0, 250.0));
        aim(&mut c, (500.0, 300.0), (540.0, 200.0));
        let points = c.take_events().into_iter().find_map(|e| match e {
            Event::DrawingCreated { kind: DrawingKind::Trendline, points, .. } => Some(points),
            _ => None,
        });
        let points = points.expect("two holds placed a trend line");
        let first = c.anchor_at(320.0, 250.0).unwrap();
        assert!((points[0].price - first.price).abs() < 1e-6 * first.price.abs(), "anchored where the finger was lifted, not where it went down");
    }

    #[test]
    fn the_legend_reads_the_price_under_the_pointer() {
        let mut c = chart();
        c.pointer_move(300.0, 150.0);
        let l = c.legend();
        let (y, price) = l.cursor.unwrap();
        assert_eq!(y, 150.0);
        assert!((price - c.anchor_at(300.0, 150.0).unwrap().price).abs() < 1e-6);
        assert!(l.axis_x > 900.0);
        assert_eq!(l.cross, (y, price), "the line is at the pointer");
    }

    #[test]
    fn the_legend_reads_the_line_the_magnet_holds() {
        let mut c = chart();
        c.set_magnet(Magnet::Strong);
        c.pointer_move(300.0, 150.0);
        let l = c.legend();
        let (y, price) = l.cross;
        let bar = c.bar(l.index.unwrap()).unwrap();
        assert!([bar.open, bar.high, bar.low, bar.close].contains(&price), "on one of the bar's own prices");
        assert!((c.price_at_y(y) - price).abs() < 0.01, "and at that price's height");
        assert_eq!(l.cursor.unwrap().0, 150.0, "the pointer is still where it is");
        assert_eq!(c.held_at(300.0, 150.0), Some(price), "asked for by place, the same price");
        assert_eq!(c.held_at(f32::NAN, 150.0), None, "and by a height alone, none held");
    }

    #[test]
    fn a_path_finishes_on_enter_and_the_brush_on_release() {
        let mut c = chart();
        c.set_tool(Some(DrawingKind::Path));
        for x in [200.0, 300.0, 400.0] {
            click(&mut c, x, 200.0);
        }
        assert!(c.key("Enter"));
        assert!(matches!(&c.take_events()[0], Event::DrawingCreated { kind: DrawingKind::Path, points, .. } if points.len() == 3));

        c.set_tool(Some(DrawingKind::Brush));
        c.pointer_down(100.0, 100.0, 0);
        for i in 1..20 {
            c.pointer_move(100.0 + i as f32 * 5.0, 100.0 + i as f32);
        }
        c.pointer_up(200.0, 120.0);
        assert!(matches!(&c.take_events()[0], Event::DrawingCreated { kind: DrawingKind::Brush, points, .. } if points.len() > 10));
    }

    #[test]
    fn the_footprint_cell_under_the_pointer_is_the_one_the_price_falls_in() {
        let mut c = chart();
        // A recent bar: turned on, the footprint widens the bars and keeps the newest in view.
        let i = c.candles().len() - 3;
        let bar = c.candles()[i];
        // Levels on the grid, as the server records them: whole multiples of a row.
        let base = (bar.low / 0.5).floor() * 0.5;
        let levels = vec![(base, 1.0, 2.0), (base + 0.5, 3.0, 0.5), (base + 1.0, 0.25, 4.0)];
        // Rows as the reader set them, half a dollar each, so the test knows where they are.
        c.set_footprint(vec![footprint::Bar { time: bar.open_time, levels, ..Default::default() }], 0.5, false);
        c.set_footprint_options("delta;1;0;1");
        c.render(1_800_000_000_000);
        assert_eq!(c.footprint_at(10.0, 10.0), None, "nothing is drawn until the style is chosen");

        c.set_footprint_shown(true);
        c.render(1_800_000_000_000);
        assert!(c.time.bar_spacing >= footprint::READABLE_SPACING - 0.01, "the bars widened to where a cell can be read: {}", c.time.bar_spacing);
        let pane = c.panes[0];
        let x = c.time.x(i as f64) as f32;
        // The middle of the lowest row, and the middle of the one above it.
        let low = pane.scale.y(base + 0.25) as f32;
        let up = pane.scale.y(base + 0.75) as f32;
        assert_eq!(c.footprint_at(x, low).map(|cell| (cell.buy, cell.sell)), Some((1.0, 2.0)));
        assert_eq!(c.footprint_at(x, up).map(|cell| (cell.buy, cell.sell)), Some((3.0, 0.5)));
        assert_eq!(c.footprint_at(x - 400.0, low), None, "and a bar away from it is not it");
    }

    #[test]
    fn a_footprint_s_options_are_read_as_the_page_writes_them() {
        let mut c = chart();
        c.set_footprint_options("split;1;1;1;14;0");
        let plain = footprint::Options { mode: footprint::Mode::Split, ..footprint::Options::default() };
        assert_eq!(c.footprint_options, plain, "a chart from before says nothing of the rest: as it was drawn");
        c.set_footprint_options("split;1;1;1;14;0;;;;;");
        assert_eq!(c.footprint_options, plain, "nor does one that left them alone");
        c.set_footprint_options("split;1;1;1;14;0;1;10;250.5;4;3");
        assert_eq!(c.footprint_options, footprint::Options { centre: true, ratio: 10.0, minimum: 250.5, stack: 4, naked_poc: true, naked_stacks: true, ..plain });
        c.set_footprint_options("split;1;1;1;14;0;;0;;;2");
        assert_eq!(c.footprint_options, footprint::Options { ratio: 0.0, naked_stacks: true, ..plain }, "0 marks no imbalance");
        c.set_footprint_options("split;1;1;1;14;0;;;;;4");
        assert_eq!(c.footprint_options, footprint::Options { poc: false, ..plain }, "the box round the busiest row left out");
        c.set_footprint_options("split;1;1;1;14;96;;;;;;3");
        assert_eq!(c.footprint_options, footprint::Options { stats: footprint::ALL_ROWS, under: 0b11, ..plain }, "bought and sold in the table, volume and delta under the candles");
    }

    #[test]
    fn a_footprint_s_untested_levels_follow_the_bars_and_go_with_the_option() {
        let mut c = chart();
        let (at, bars) = (440usize, c.candles().to_vec());
        // A row over every bar held but its own: nothing after it trades there.
        let top = bars.iter().map(|b| b.high).fold(0.0, f64::max).ceil() + 2.0;
        let own = |price: f64| vec![footprint::Bar { time: bars[at].open_time, levels: vec![(price, 5.0, 1.0)], ..Default::default() }];
        c.set_footprint(own(top), 1.0, false);
        c.set_footprint_shown(true);
        c.render(1_800_000_000_000);
        assert!(c.footprint_naked.levels.is_empty(), "off until it is asked for");
        c.set_footprint_options("delta;0;0;0;;;;;;;1");
        c.render(1_800_000_000_000);
        assert_eq!(c.footprint_naked.levels, [footprint::Untested { from: at, to: None, low: top, high: top + 1.0, bought: None }]);
        // Bars put before it move it along; one that trades up there ends it.
        let hour = bars[1].open_time - bars[0].open_time;
        let mut more: Vec<Candle> = (1..=5).rev().map(|k| Candle { open_time: bars[0].open_time - k * hour, ..bars[0] }).collect();
        more.extend(&bars);
        c.set_candles(more.clone());
        c.render(1_800_000_000_000);
        assert_eq!(c.footprint_naked.levels.first().map(|l| (l.from, l.to)), Some((at + 5, None)));
        more[at + 9].high = top + 0.5;
        c.set_candles(more);
        c.render(1_800_000_000_000);
        assert_eq!(c.footprint_naked.levels.first().map(|l| l.to), Some(Some(at + 9)), "as many bars as before, one of them mended");
        c.set_footprint(own(top + 5.0), 1.0, false);
        c.render(1_800_000_000_000);
        assert_eq!(c.footprint_naked.levels.first().map(|l| (l.low, l.to)), Some((top + 5.0, None)), "the bar read again leaves another");
        c.set_footprint_options("delta;0;0;0");
        c.render(1_800_000_000_000);
        assert!(c.footprint_naked.levels.is_empty(), "turned off, nothing is kept");
    }

    #[test]
    fn a_footprint_s_white_candle_on_a_white_chart_is_outlined() {
        // How much a chart whose candles are one colour writes, on a background of another or the same.
        let written = |candles: u32| {
            let mut c = chart();
            (c.theme.background, c.theme.bull, c.theme.bear) = (Color::hex(0xffffff), Color::hex(candles), Color::hex(candles));
            let bar = c.candles()[440];
            c.set_footprint(vec![footprint::Bar { time: bar.open_time, levels: vec![(bar.low.floor(), 5.0, 1.0)], ..Default::default() }], 1.0, false);
            c.set_footprint_shown(true);
            let f = c.render(1_800_000_000_000);
            (f.positions.len(), f.colors.iter().filter(|c| c[..3] == [0x0f; 3]).count())
        };
        let ((plain, none), (outlined, black)) = (written(0x2962ff), written(0xffffff));
        assert!(outlined > plain && black > none, "white on white, a line round each: {plain} {outlined}, {none} {black}");
    }

    #[test]
    fn fitted_footprint_rows_join_as_the_chart_zooms_out() {
        let mut c = chart();
        let bar = c.candles()[400];
        let levels: Vec<(f64, f64, f64)> = (0..40).map(|i| (bar.low + f64::from(i) * 0.01, 1.0, 1.0)).collect();
        c.set_footprint(vec![footprint::Bar { time: bar.open_time, levels, ..Default::default() }], 0.01, true);
        c.set_footprint_shown(true);
        c.render(1_800_000_000_000);
        let pane = c.panes[0];
        let step = c.footprint_step(&pane);
        let middle = pane.scale.price(f64::from(pane.plot.y + pane.plot.h / 2.0));
        let tall = (pane.scale.y(middle) - pane.scale.y(middle + step)).abs();
        assert!(tall >= 16.0, "a row stands tall enough for its number: {tall}px for {step}");
        let finer = step / 2.0;
        assert!(step <= 0.01 || (pane.scale.y(middle) - pane.scale.y(middle + finer)).abs() < 16.0 * 1.01, "and is the finest round grouping that does");
    }

    #[test]
    fn a_minute_that_ran_hard_is_marked_where_it_traded_and_found_under_the_pointer() {
        let mut c = chart();
        let bar = c.candles()[400];
        let (green, red) = (FlowMark { at: bar.open_time, price: bar.close, net: 5_000_000.0, r: 8.5 }, FlowMark { at: c.candles()[402].open_time, price: c.candles()[402].close, net: -1_000_000.0, r: 4.0 });
        c.set_flow(vec![green, red]);
        c.set_styles("flow/numbers=0");
        let t = c.theme.clone();
        let painted_now = |c: &mut Chart| {
            let frame = c.render(1_800_000_000_000).clone();
            move |color: Color| frame.colors.iter().copied().filter(|p| *p == [color.r, color.g, color.b, color.a]).count()
        };
        assert_eq!(painted_now(&mut c)(t.bull.with_alpha(115)), 0, "nothing is marked until the study is added");
        assert_eq!(c.flow_at(0.0, 0.0), None, "and nothing is found under the pointer either");

        c.set_studies("flow");
        let painted = painted_now(&mut c);
        assert!(painted(t.bull.with_alpha(115)) > 0, "the buyers' minute is green");
        assert!(painted(t.bear.with_alpha(115)) > 0, "the sellers' minute is red");
        assert!(painted(t.bull.with_alpha(235)) > 0, "with an edge that reads against the candles");

        // The pointer finds it.
        let pane = c.panes[0];
        let (x, y) = c.flow_xy(&green, &pane).unwrap();
        assert_eq!(c.flow_at(x + 1.0, y + 1.0).map(|(i, _, _)| i), Some(0));
        assert_eq!(c.flow_at(x, y + 40.0), None, "nowhere near it");
        c.pointer_move(x, y);
        assert_eq!(c.legend().flow.map(|(i, _, _)| i), Some(0), "the page is told which one is hovered");
        assert!(painted(t.bull.with_alpha(200)) == 0, "and it brightens only once drawn again");
        assert!(c.render(1_800_000_000_000).colors.iter().any(|p| *p == [t.bull.r, t.bull.g, t.bull.b, 200]));
    }

    #[test]
    fn a_flow_mark_has_its_size_in_it_unless_a_harder_one_is_in_the_way() {
        let mut c = chart();
        let at = |c: &Chart, i: usize, net: f64, r: f32| FlowMark { at: c.candles()[i].open_time, price: c.candles()[i].close, net, r };
        // Two on one bar, and one well away from them.
        let marks = vec![at(&c, 440, 12_400_000.0, 10.0), at(&c, 440, -2_410_000.0, 6.5), at(&c, 470, -516_300.0, 4.0)];
        c.set_flow(marks);
        // A study under the candles after it, whose pane the marks are not to be cut to.
        c.set_studies("flow,rsi:14");
        let numbers = |c: &mut Chart| {
            let price = c.panes[0].plot;
            let f = c.render(1_800_000_000_000);
            f.texts.iter().filter(|t| t.clip == Some(price) && ["12M", "2.4M", "516K"].contains(&t.text.as_str())).map(|t| t.text.clone()).collect::<Vec<_>>()
        };
        c.render(1_800_000_000_000);
        assert_eq!(numbers(&mut c), ["516K", "12M"], "the harder of the two that meet, and the one alone");
        let pane = c.panes[0];
        let spots = c.flow_spots(&pane);
        let room = c.char_width * 1.5;
        assert_eq!(spots.iter().map(|s| s.r).collect::<Vec<_>>(), [10.0 + room, 6.5, 4.0 + room]);
        // Room for four figures inside the smallest there is.
        assert!(4.0 + room > 2.0 * c.char_width * (c.theme.font_px - 2.0) / c.theme.font_px);
        // The pointer finds it to its edge, as large as it is drawn.
        let s = &spots[2];
        assert_eq!(c.flow_at(s.x + s.r, s.y).map(|(i, ..)| i), Some(2));
        let marked = c.render(1_800_000_000_000).batches.iter().any(|b| b.clip == Some(pane.plot) && b.count > 0);
        assert!(marked);
        c.set_styles("flow/numbers=0");
        assert!(numbers(&mut c).is_empty());
        c.set_styles("flow/numbers=1;flow/sold/v=0");
        c.set_flow(Vec::new());
        assert!(numbers(&mut c).is_empty() && c.flow_at(s.x, s.y).is_none(), "and none at all is no trouble");
    }

    #[test]
    fn the_market_just_left_is_held_dimmed_while_the_next_one_loads() {
        let mut c = chart();
        let bright = c.render(1_800_000_000_000).clone();
        c.set_loading(true);
        let dim = c.render(1_800_000_000_000).clone();
        assert!(dim.positions.len() > bright.positions.len(), "the candles are still drawn, with a veil over them");
        let scrim = c.theme.background.with_alpha(170);
        assert!(dim.colors.iter().any(|p| *p == [scrim.r, scrim.g, scrim.b, scrim.a]), "the veil is the background, half there");
        assert!(dim.texts.iter().any(|t| t.text == "Loading…"));

        c.set_loading(false);
        assert_eq!(c.render(1_800_000_000_000).positions.len(), bright.positions.len(), "and lifts when the candles land");
    }

    #[test]
    fn the_owl_stands_bottom_left_of_the_price_pane() {
        let mut c = chart();
        c.set_studies("rsi:14");
        c.render(1_800_000_000_000);
        let price = c.panes[0].plot;
        let (x, y, ink, _) = c.legend().mark.expect("the page is told where");
        assert_eq!((x, y, ink), (price.x + 12.0, price.bottom() - 46.0, c.theme.ribbon_fast));

        // Over a footprint's stats table it stood on the rows' names: it stands above the table.
        c.set_footprint_shown(true);
        c.set_footprint_options("delta;1;1;1");
        let last = *c.candles().last().unwrap();
        c.set_footprint(vec![footprint::Bar { time: last.open_time, levels: vec![(last.close.floor(), 1.0, 2.0)], ..Default::default() }], 1.0, false);
        c.render(1_800_000_000_000);
        let top = c.table_top().expect("the table is shown");
        let (_, y, _, _) = c.legend().mark.expect("still there");
        assert_eq!(y, top - 46.0);
        c.set_footprint_options("delta;1;0;1");
        c.render(1_800_000_000_000);
        assert_eq!(c.legend().mark.map(|m| m.1), Some(c.panes[0].plot.bottom() - 46.0), "back down with the table off");
    }

    #[test]
    fn stoch_rsi_parts_from_rsi_into_a_pane_of_its_own_and_back() {
        let mut c = chart();
        c.set_studies("rsi:14,stochrsi:14:14:3:3");
        c.render(1_800_000_000_000);
        assert_eq!(c.panes.iter().map(|p| p.group).collect::<Vec<_>>(), [Group::Price, Group::Pct]);
        c.set_pct_apart(true);
        c.render(1_800_000_000_000);
        assert_eq!(c.panes.iter().map(|p| p.group).collect::<Vec<_>>(), [Group::Price, Group::Pct, Group::Stoch]);
        let meta = c.studies_meta();
        assert_eq!(meta.iter().map(|m| m.group).collect::<Vec<_>>(), ["pct", "stoch"], "the page lists each in its own pane");
        let panes = c.legend().panes;
        assert_eq!(panes.iter().map(|p| p.0).collect::<Vec<_>>(), ["price", "pct", "stoch"]);
        assert!(panes[1].1 < panes[2].1, "each pane's top, in order down the chart");
        assert_eq!(c.pane_extent(Group::Stoch, 0, 10), (0.0, 100.0), "on the same scale as RSI's");
        c.set_pct_apart(false);
        c.render(1_800_000_000_000);
        assert_eq!(c.panes.len(), 2);
    }

    #[test]
    fn a_pane_can_stand_above_the_price_pane_and_its_line_still_drags() {
        let mut c = chart();
        c.set_studies("rsi:14");
        c.set_pane_weights("pct:1,price:3");
        c.render(1_800_000_000_000);
        assert_eq!(c.panes[0].group, Group::Price, "the price pane stays first in the list");
        assert_eq!(c.panes[1].plot.y, 0.0, "RSI on top");
        assert_eq!(c.panes[0].plot.y, c.panes[1].plot.bottom());
        assert_eq!(c.legend().panes.iter().map(|p| p.0).collect::<Vec<_>>(), ["pct", "price"]);
        assert!(c.pane_weights().starts_with("pct:"), "saved in the screen's order");
        let (y, before) = (c.panes[0].plot.y, c.panes[1].plot.h);
        c.pointer_down(300.0, y, 0);
        c.pointer_move(300.0, y + 30.0);
        c.pointer_up(300.0, y + 30.0);
        c.render(1_800_000_000_000);
        assert!((c.panes[1].plot.h - (before + 30.0)).abs() < 2.0, "RSI grew down into the price pane");
    }

    #[test]
    fn a_pane_weighed_at_nothing_has_no_height_and_another_fills_the_chart() {
        let mut c = chart();
        c.set_studies("rsi:14");
        c.set_pane_weights("price:0,pct:50");
        c.render(1_800_000_000_000);
        assert_eq!(c.panes[0].plot.h, 0.0, "the price pane folded away");
        assert_eq!(c.panes[1].plot.h, c.time_axis_top(), "RSI the whole chart");
        c.set_pane_weights("price:3,pct:1");
        c.render(1_800_000_000_000);
        assert!(c.panes[0].plot.h > c.panes[1].plot.h, "back as it was");
    }

    #[test]
    fn studies_open_their_own_panes() {
        let mut c = chart();
        c.set_studies("rsi:14,stochrsi,macd,ema:50");
        c.render(1_800_000_000_000);
        assert_eq!(c.panes.iter().map(|p| p.group).collect::<Vec<_>>(), [Group::Price, Group::Pct, Group::Macd]);
        let meta = c.studies_meta();
        assert_eq!(meta.len(), 4);
        assert_eq!(meta[2].lines.len(), 3);
        c.set_hidden("macd:12:26:9");
        c.render(1_800_000_000_000);
        assert_eq!(c.panes.len(), 2);
        assert!(c.legend().values.iter().any(|(id, _)| id == "rsi:14:rsi"));
    }

    #[test]
    fn scrolling_back_asks_for_history_once() {
        let mut c = chart();
        assert!(c.take_events().is_empty());
        c.time.pan(1e9);
        c.render(1_800_000_000_000);
        c.render(1_800_000_000_000);
        let asks = c.take_events().into_iter().filter(|e| matches!(e, Event::NeedHistory { .. })).count();
        assert_eq!(asks, 1);
    }

    #[test]
    fn log_scale_and_live_bar() {
        let mut c = chart();
        c.set_log_scale(true);
        let last = *c.candles().last().unwrap();
        c.set_live(Some(LiveBar { open_time: last.open_time + HOUR, open: 120.0, high: 125.0, low: 119.0, close: 124.0, volume: 3.0, closed: false }));
        let frame = c.render(1_800_000_000_000);
        assert!(frame.vertex_count() > 0);
        assert!(c.panes[0].scale.y(125.0) < c.panes[0].scale.y(119.0));
        assert_eq!(c.legend().index, Some(500));
        c.set_live(Some(LiveBar { open_time: last.open_time, open: 1.0, high: 1.0, low: 1.0, close: 1.0, volume: 1.0, closed: false }));
        assert!(c.live.is_none(), "a bar that is already stored is not forming");
    }

    #[test]
    fn cvd_runs_to_the_forming_bar_in_its_own_pane_and_each_tick_moves_its_candle() {
        const T: i64 = 1_800_000_000_000;
        let mut c = chart();
        c.set_studies("volumedelta,cvd:0:1:5");
        c.render(T - 1);
        assert_eq!(c.panes.iter().map(|p| p.group).collect::<Vec<_>>(), [Group::Price, Group::Delta, Group::Cvd]);
        let n = c.candles().len();
        let last = *c.candles().last().unwrap();
        let tick = |close: f64| LiveBar { open_time: last.open_time + HOUR, open: 120.0, high: 130.0, low: 110.0, close, volume: 10.0, closed: false };
        let whole = |c: &Chart| compute_study_with(&c.study_specs[1], &c.bars, &c.study_inputs());
        for (at, close) in [(T, 130.0), (T + 1, 110.0), (T + SETTLE_MS, 110.0)] {
            c.set_live(Some(tick(close)));
            c.render(at);
        }
        let cvd = &c.studies[1];
        assert_eq!(cvd.candles.len(), n + 1, "the forming bar has its candle");
        let [open, _, _, close] = cvd.candles[n].unwrap();
        assert!((close - open + 10.0).abs() < 1e-9, "closed at the low, all sold: {open} to {close}");
        let fresh = whole(&c);
        assert_eq!(cvd.candles, fresh.candles, "as the whole would have it");
        assert_eq!(cvd.lines.iter().map(|l| &l.values).collect::<Vec<_>>(), fresh.lines.iter().map(|l| &l.values).collect::<Vec<_>>());
        assert!(c.legend().values.iter().any(|(k, v)| k == "cvd:0:1:5:cvd" && v != "—"));
    }

    #[test]
    fn the_indicators_run_to_the_forming_bar_and_move_with_it() {
        const T: i64 = 1_800_000_000_000;
        let mut c = chart();
        c.set_studies("sma:3,bb:20:2");
        let n = c.candles().len();
        let last = *c.candles().last().unwrap();
        let closes: Vec<f64> = c.candles()[n - 2..].iter().map(|b| b.close).collect();
        let tick = |close: f64| LiveBar { open_time: last.open_time + HOUR, open: close, high: close, low: close, close, volume: 1.0, closed: false };
        c.set_live(Some(tick(200.0)));
        c.render(T);
        let sma = |c: &Chart| c.studies[0].lines[0].values.clone();
        assert_eq!(sma(&c).len(), n + 1);
        let near = |v: Option<f64>, want: f64| v.is_some_and(|v| (v - want).abs() < 1e-9);
        assert!(near(sma(&c)[n], (closes[0] + closes[1] + 200.0) / 3.0));
        assert_eq!(c.engine.ema12.len(), n + 1, "the ribbon too");
        c.set_live(Some(tick(230.0)));
        assert_eq!(c.studies[0].lines[0].values.len(), n + 1);
        c.render(T + 50);
        assert!(near(sma(&c)[n], (closes[0] + closes[1] + 200.0) / 3.0), "not yet: a tick within the bar waits its turn");
        assert!(!c.needs_render(T + 60) && c.needs_render(T + 100));
        c.render(T + 100);
        assert!(near(sma(&c)[n], (closes[0] + closes[1] + 230.0) / 3.0), "a tick within the bar moves it");
        assert!(c.studies[1].lines.iter().all(|l| l.values.len() == n + 1));
        c.set_live(None);
        c.render(T + 200);
        assert_eq!(sma(&c).len(), n, "gone with the forming bar");
    }

    #[test]
    fn a_tick_within_the_bar_works_the_last_bars_out_as_the_whole_would() {
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1000.0, 600.0, 1.0);
        c.set_candles(candles(6000));
        c.set_studies("ema:200,sma:50,bb:20:2,rsi:14,stochrsi:14:14:3:3,macd:12:26:9,atr:14,keltner:20:2:10,ichimoku:9:26:52:26,vwap:0:1:2:3,vwap:0:1:0:0:0:5");
        let last = *c.candles().last().unwrap();
        let tick = |close: f64| LiveBar { open_time: last.open_time + HOUR, open: 400.0, high: 420.0, low: 380.0, close, volume: 50.0, closed: false };
        c.set_live(Some(tick(400.0)));
        c.render(0);
        for (k, close) in [410.0, 385.5, 419.0].into_iter().enumerate() {
            c.set_live(Some(tick(close)));
            c.render(1_000 * (k as i64 + 1));
            assert!(c.tails[1..].iter().all(|t| *t < 6000 / 2), "each but the longest average over the last bars, those whose lines run on ahead too: {:?}", c.tails);
            let inputs = c.study_inputs();
            for (spec, study) in c.study_specs.iter().zip(&c.studies) {
                let whole = compute_study_with(spec, &c.bars, &inputs);
                for (a, b) in study.lines.iter().zip(&whole.lines) {
                    assert_eq!(a.values.len(), b.values.len());
                    for (x, y) in a.values.iter().zip(b.values.iter()) {
                        assert!(x.zip(*y).map_or(x == y, |(x, y)| (x - y).abs() <= 1e-6 * x.abs().max(1.0)), "{} {}: {x:?} against {y:?}", study.id, a.key);
                    }
                }
            }
            let whole = engine_series_with(&c.bars, c.styles.lengths());
            assert_eq!((&c.engine.ema12, &c.engine.ema25), (&whole.ema12, &whole.ema25), "the averages to the last digit");
            assert_eq!(c.engine.crosses, whole.crosses);
        }
    }

    #[test]
    fn a_pinned_bar_stands_where_it_stood_as_the_bars_after_it_go() {
        let mut c = chart();
        c.render(1_800_000_000_000);
        let i = c.candles().len() - 25;
        let x = c.time.x(i as f64);
        assert!((0.0..c.time.width).contains(&x), "on the plot to begin with");
        c.pin_view(c.candles()[i].open_time);
        c.set_candles(c.candles()[..=i].to_vec());
        c.render(1_800_000_000_000);
        assert!((c.time.x(i as f64) - x).abs() < 0.01, "held at {x}");
        assert!(c.right_room() > 20.0, "the bars gone leave their room");
    }

    #[test]
    fn a_push_as_bars_come_in_is_not_lost() {
        let mut c = chart();
        c.render(1_800_000_000_000);
        let i = c.candles().len() - 25;
        let (time, x) = (c.candles()[i].open_time, c.time.x(i as f64));
        c.pin_view(time);
        c.set_candles(c.candles()[10..].to_vec());
        assert!(c.wheel(200.0, 100.0, -60.0, 0.0, false));
        c.render(1_800_000_000_000);
        assert!((c.time.x((i - 10) as f64) - x - 60.0).abs() < 0.01, "sixty pixels on from {x}: {}", c.time.x((i - 10) as f64));
    }

    #[test]
    fn back_at_the_newest_bars_the_zoom_stays() {
        let mut c = chart();
        c.render(1_800_000_000_000);
        c.time.pan(600.0);
        let spacing = c.time.bar_spacing;
        c.show_newest();
        c.render(1_800_000_000_000);
        assert_eq!(c.right_room(), RIGHT_MARGIN_BARS);
        assert_eq!(c.time.bar_spacing, spacing);
    }

    #[test]
    fn a_bar_is_found_by_where_it_stands() {
        let mut c = chart();
        c.render(1_800_000_000_000);
        let i = c.candles().len() - 10;
        assert_eq!(c.bar_time_at(c.time.x(i as f64) as f32), Some(c.candles()[i].open_time));
        c.pointer_move(c.time.x(i as f64) as f32, 100.0);
        assert_eq!(c.legend().bar_x.map(f64::from).map(f64::round), Some(c.time.x(i as f64).round()));
        c.pointer_leave();
        assert_eq!(c.legend().bar_x, None, "no line with no pointer");
    }

    #[test]
    fn a_footprint_bar_past_the_newest_candle_is_not_read() {
        let mut c = chart();
        c.set_footprint_shown(true);
        let n = c.candles().len();
        let last = c.candles()[n - 1];
        let level = last.close.floor();
        let levels = vec![(level, 1.0, 2.0)];
        let bar = |time: i64| footprint::Bar { time, levels: levels.clone(), ..Default::default() };
        c.set_footprint(vec![bar(last.open_time), bar(last.open_time + HOUR)], 1.0, false);
        c.render(1_800_000_000_000);
        let y = c.panes[0].scale.y(level + 0.5) as f32;
        assert!(c.footprint_at(c.time.x((n - 1) as f64) as f32, y).is_some(), "the newest bar's own");
        assert_eq!(c.footprint_at(c.time.x(n as f64) as f32, y), None, "no candle under this one yet");
    }

    #[test]
    fn separators_resize_panes() {
        let mut c = chart();
        c.set_studies("rsi:14");
        c.render(1_800_000_000_000);
        let y = c.panes[1].plot.y;
        let before = c.panes[1].plot.h;
        c.pointer_down(300.0, y, 0);
        c.pointer_move(300.0, y - 40.0);
        c.pointer_up(300.0, y - 40.0);
        c.render(1_800_000_000_000);
        assert!((c.panes[1].plot.h - (before + 40.0)).abs() < 2.0);
        assert!(c.take_events().iter().any(|e| matches!(e, Event::PaneWeightsChanged(_))));
    }

    #[test]
    fn the_footprint_table_is_as_tall_as_its_top_edge_is_dragged() {
        let mut c = chart();
        let i = c.candles().len() - 2;
        let bar = c.candles()[i];
        c.set_footprint(vec![footprint::Bar { time: bar.open_time, levels: vec![(bar.low, 1.0, 2.0)], ..Default::default() }], 0.5, false);
        c.set_footprint_options("delta;1;1;1");
        c.set_footprint_shown(true);
        c.render(1_800_000_000_000);
        let pane = c.panes[0];
        let top = c.table_top().expect("a table");
        assert_eq!(pane.plot.bottom() - top, footprint::table_height(footprint::TABLE_ROW, pane.plot.h, footprint::DEFAULT_ROWS));

        c.pointer_down(300.0, top, 0);
        c.pointer_move(300.0, top - 30.0);
        c.pointer_up(300.0, top - 30.0);
        c.render(1_800_000_000_000);
        let taller = c.table_top().expect("a table");
        assert!((top - taller - 30.0).abs() < 0.01, "the edge follows the pointer: {top} to {taller}");
        let row = c.take_events().iter().find_map(|e| if let Event::FootprintTableChanged(row) = e { Some(*row) } else { None }).expect("the page is told");
        assert_eq!(row, c.footprint_table_row);

        // What the page saved comes back as it left, and a chart saved before this has the default.
        c.set_footprint_options(&format!("delta;1;1;1;{row}"));
        assert_eq!(c.footprint_table_row, row);
        c.set_footprint_options("delta;1;1;1");
        assert_eq!(c.footprint_table_row, footprint::TABLE_ROW);
        assert_eq!(c.footprint_options.stats, footprint::DEFAULT_ROWS);

        // Rows left out, and every one of them left out: no table to drag.
        c.set_footprint_options("delta;1;1;1;;26");
        assert_eq!(c.footprint_options.stats, 0b00101);
        c.set_footprint_options("delta;1;1;1;;31");
        assert_eq!(c.table_top(), None);
        c.set_footprint_options("delta;1;1;1");

        // It stops at half the plot, however far it is pulled.
        c.render(1_800_000_000_000);
        let top = c.table_top().expect("a table");
        c.pointer_down(300.0, top, 0);
        c.pointer_move(300.0, pane.plot.y);
        c.pointer_up(300.0, pane.plot.y);
        c.render(1_800_000_000_000);
        assert!(pane.plot.bottom() - c.table_top().expect("a table") <= pane.plot.h * 0.5 + 0.01);

        // A press well clear of the edge is a press on the chart.
        let top = c.table_top().expect("a table");
        c.pointer_down(300.0, top - 60.0, 0);
        assert!(!matches!(c.drag, Drag::Table { .. }));
        c.pointer_up(300.0, top - 60.0);

        // With a drawing tool armed the edge is chart too: the tool's next point goes there.
        c.set_tool(Some(DrawingKind::Horizontal));
        c.pointer_down(300.0, top, 0);
        assert!(!matches!(c.drag, Drag::Table { .. }));
    }

    /// Bars closing on top of those held, a forming bar between each: the studies spliced from
    /// their last bars must stand as the same bars worked out whole would, the drawn ones and
    /// those that read their own bars or the closed ones alone worked out whole on each close.
    #[test]
    fn bars_closed_on_top_splice_the_studies_to_what_the_whole_makes() {
        const STUDIES: &str = "ema:20,rsi:14,stochrsi:14:14:3:3,macd,bb,keltner,ichimoku,vwap:0:0:0:0,volumedelta,cvd,sessions,swings";
        let all: Vec<Candle> = candles(3_000).into_iter().enumerate().map(|(i, c)| Candle { taker_buy: Some(c.volume * (0.3 + 0.4 * ((i as f64) / 11.0).sin().abs())), ..c }).collect();
        let mut c = Chart::new(ChartTimeframe::H1);
        c.resize(1000.0, 600.0, 1.0);
        c.set_studies(STUDIES);
        c.set_candles(all[..2_000].to_vec());
        c.render(1_800_000_000_000);
        for n in [2_001, 2_002, 2_005, 2_006, 2_400, 2_401] {
            // The bar about to close, forming first and ticked.
            let b = all[n - 1];
            for close in [b.open, b.low, b.high, b.close] {
                c.set_live(Some(LiveBar { open_time: b.open_time, open: b.open, high: b.high, low: b.low, close, volume: b.volume, closed: false }));
                c.render(1_800_000_000_000 + n as i64 * 1_000);
            }
            c.set_candles(all[..n].to_vec());
            let next = all[n];
            c.set_live(Some(LiveBar { open_time: next.open_time, open: next.open, high: next.open, low: next.open, close: next.open, volume: 1.0, closed: false }));
            c.render(1_800_000_000_000 + n as i64 * 1_000 + 500);
            let mut whole = Chart::new(ChartTimeframe::H1);
            whole.resize(1000.0, 600.0, 1.0);
            whole.set_studies(STUDIES);
            whole.set_live(Some(LiveBar { open_time: next.open_time, open: next.open, high: next.open, low: next.open, close: next.open, volume: 1.0, closed: false }));
            whole.set_candles(all[..n].to_vec());
            whole.render(1_800_000_000_000 + n as i64 * 1_000 + 500);
            let engine = engine_series_with(&c.bars, c.styles.lengths());
            assert_eq!((&c.engine.ema12, &c.engine.ema25), (&engine.ema12, &engine.ema25), "the averages to the bit at {n}");
            assert_eq!(c.engine.crosses.iter().map(|x| (x.index, x.bull)).collect::<Vec<_>>(), engine.crosses.iter().map(|x| (x.index, x.bull)).collect::<Vec<_>>());
            assert_eq!(c.studies.len(), whole.studies.len());
            for (a, w) in c.studies.iter().zip(&whole.studies) {
                assert_eq!((a.lines.len(), a.boxes.len(), a.segments.len(), a.markers.len(), &a.stats), (w.lines.len(), w.boxes.len(), w.segments.len(), w.markers.len(), &w.stats), "{} at {n}", a.id);
                for (la, lw) in a.lines.iter().zip(&w.lines) {
                    assert_eq!(la.values.len(), lw.values.len(), "{} {} at {n}", a.id, la.key);
                    for (i, (x, y)) in la.values.iter().zip(lw.values.iter()).enumerate() {
                        let near = match (x, y) {
                            (Some(x), Some(y)) => (x - y).abs() <= 1e-9 * x.abs().max(y.abs()).max(1.0),
                            (x, y) => x == y,
                        };
                        assert!(near, "{} {} bar {i} of {n}: {x:?} spliced, {y:?} whole", a.id, la.key);
                    }
                }
                assert_eq!(a.candles, w.candles, "{} at {n}", a.id);
            }
        }
    }

    #[test]
    fn a_window_slid_on_as_bars_close_shows_what_its_own_bars_make() {
        // The worker's window: its last bars, as many taken off the front as close. Studies that count from the
        // first bar held are worked out whole over the same bars; the rest, and the averages, as the whole has
        // them once past the warm-up the front moved.
        const STUDIES: &str = "ema:20,rsi:14,stochrsi:14:14:3:3,macd,bb,ichimoku,supertrend,vwap:0:0:0:0,cvd,cvd:1:0:20,avwap,keylevels";
        const WINDOW: usize = 2_500;
        const NEWEST: usize = 300;
        let all: Vec<Candle> = candles(3_000).into_iter().enumerate().map(|(i, c)| Candle { taker_buy: Some(c.volume * (0.3 + 0.4 * ((i as f64) / 11.0).sin().abs())), ..c }).collect();
        let opened = |b: &Candle| LiveBar { open_time: b.open_time, open: b.open, high: b.open, low: b.open, close: b.open, volume: 1.0, closed: false };
        let chart = |n: usize| {
            let mut c = Chart::new(ChartTimeframe::H1);
            c.resize(1000.0, 600.0, 1.0);
            c.set_studies(STUDIES);
            c.set_live(Some(opened(&all[n])));
            c.set_candles(all[n.saturating_sub(WINDOW)..n].to_vec());
            c.render(1_800_000_000_000);
            c
        };
        // A millionth: the splice joins where its last bars agree to a billionth, and a stochastic of a
        // near-flat RSI stretches what is left (on real bars all agree to 1e-10).
        let near = |x: &Option<f64>, y: &Option<f64>| match (x, y) {
            (Some(x), Some(y)) => (x - y).abs() <= 1e-6 * x.abs().max(y.abs()).max(1.0),
            (x, y) => x == y,
        };
        let mut c = chart(WINDOW);
        for n in [WINDOW + 1, WINDOW + 2, WINDOW + 5, WINDOW + 6, WINDOW + 7, WINDOW + 60, WINDOW + 61] {
            let b = all[n - 1];
            for close in [b.open, b.low, b.high, b.close] {
                c.set_live(Some(LiveBar { open_time: b.open_time, open: b.open, high: b.high, low: b.low, close, volume: b.volume, closed: false }));
                c.render(1_800_000_000_000 + n as i64 * 1_000);
            }
            c.set_candles(all[n - WINDOW..n].to_vec());
            c.set_live(Some(opened(&all[n])));
            c.render(1_800_000_000_000 + n as i64 * 1_000 + 500);
            let mut whole = chart(n);
            whole.render(1_800_000_000_000 + n as i64 * 1_000 + 500);
            assert_eq!(c.bars, whole.bars, "the bars at {n}");
            let newest = c.bars.len() - NEWEST;
            for (a, w) in [(&c.engine.ema12, &whole.engine.ema12), (&c.engine.ema25, &whole.engine.ema25)] {
                assert_eq!(a.len(), w.len());
                assert!(a[newest..].iter().zip(&w[newest..]).all(|(x, y)| near(x, y)), "the averages at {n}");
            }
            let crosses = |e: &EngineSeries| e.crosses.iter().filter(|x| x.index >= newest).map(|x| (x.index, x.bull)).collect::<Vec<_>>();
            assert_eq!(crosses(&c.engine), crosses(&whole.engine), "the crosses at {n}");
            assert_eq!(c.studies.len(), whole.studies.len());
            for ((spec, a), w) in c.study_specs.iter().zip(&c.studies).zip(&whole.studies) {
                assert_eq!((a.lines.len(), a.boxes.len(), a.segments.len(), a.markers.len(), &a.stats, &a.candles), (w.lines.len(), w.boxes.len(), w.segments.len(), w.markers.len(), &w.stats, &w.candles), "{} at {n}", a.id);
                for (la, lw) in a.lines.iter().zip(&w.lines) {
                    assert_eq!(la.values.len(), lw.values.len(), "{} {} at {n}", a.id, la.key);
                    if anchorless(spec.kind) {
                        assert!(la.values[newest..].iter().zip(&lw.values[newest..]).all(|(x, y)| near(x, y)), "{} {} at {n}", a.id, la.key);
                    } else {
                        assert_eq!(la.values, lw.values, "{} {} counts from the first bar held, at {n}", a.id, la.key);
                    }
                }
            }
        }
    }
}
