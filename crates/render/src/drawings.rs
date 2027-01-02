// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

//! Drawing tools: what each kind is, how it is styled, and how it is painted.

use tradoor_core::num::Within;
use tradoor_core::format::{fixed, letters};
use tradoor_core::format::{format_billions, format_compact, format_price};
use tradoor_core::studies::Group;
use tradoor_core::ChartTimeframe;

use crate::color::Color;
use crate::geometry::{distance_to_drawing, distance_to_segment, polyline_distance};
use crate::paint::{Align, Baseline, Frame, Rect};
use crate::scale::PriceScale;
use crate::theme::Theme;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum DrawingKind {
    Path,
    Brush,
    Trendline,
    Horizontal,
    /// A time, top to bottom of the pane.
    Vertical,
    /// A horizontal and a vertical through one point.
    Cross,
    Ray,
    Rect,
    Fib,
    Text,
    Measure,
    Long,
    Short,
    Channel,
    /// A ring around one point, its label inside: a swing marked, as the
    /// Signal panel marks a pattern's drives.
    Circle,
    /// A circle from its centre out to a point on it.
    Disk,
    /// An ellipse in the box of two opposite corners.
    Ellipse,
    Triangle,
    /// A rectangle along any slope: one side's two ends, then how far it reaches.
    RotRect,
    /// From one end to the other through a third point.
    Arc,
    /// From one end to the other, bent towards a third point.
    Curve,
    /// From one end to the other, bent towards a third point and then a fourth.
    DCurve,
    /// The closes between two times fitted to a line, with bands two standard deviations out.
    Regression,
    /// A trendline and a level, the band between them.
    Flat,
    /// A trendline and a second line from a third point, its slope mirrored.
    Disjoint,
    /// A median line from a pivot through the middle of two swings, and a parallel through each.
    Pitchfork,
    /// A pitchfork from halfway up the pivot's swing.
    Schiff,
    /// A pitchfork from halfway along the pivot's swing.
    ModSchiff,
    /// A thick arrow from one point to another.
    Marker,
    /// An arrow under a bar, pointing up at it.
    MarkUp,
    /// An arrow over a bar, pointing down at it.
    MarkDown,
    /// The price at a point, in a tag pointing at it.
    PriceLabel,
    /// A line from a price out to a tag that reads it.
    PriceNote,
    /// A note in a box, with a line to what it is about.
    Callout,
    Flag,
    Pin,
    /// Fib levels of one move projected from a third point: where a trend may run to.
    FibExt,
    /// Vertical lines a Fibonacci number of the first span's bars on.
    FibTime,
    /// Rings round a point at the fib ratios of the distance to a second.
    FibCircles,
    /// Lines out from a point at the fib ratios of a move's rise and of its run.
    FibFan,
    /// A box cut at the Gann ratios both ways.
    GannBox,
    /// Lines out from a point at the Gann angles of a move: 1×1, 1×2, 2×1 and on.
    GannFan,
    /// A post with a note on it.
    Signpost,
    /// A note in a bubble.
    Comment,
    /// The volume-weighted average price from one bar on.
    AnchoredVwap,
    /// The volume traded at each price between two times.
    VolumeProfile,
    /// The volume traded at each price from one bar to the newest.
    AnchoredProfile,
    /// The bars between two times, copied faintly to a third point: a past move laid where it might repeat.
    BarsPattern,
    /// A harmonic pattern's five turns, X to D, its two legs' triangles filled and their ratios on dotted guides.
    Xabcd,
    /// A harmonic pattern measured from X: C as an extension of XA, D as a retracement of XC.
    Cypher,
    /// Seven turns: the shoulders and head with the troughs between, and a neckline through the troughs.
    HeadShoulders,
    /// Four turns, A to D, the two retracements' ratios on dotted guides.
    Abcd,
    /// Four turns narrowing, with a line through each side's two run on to where they meet.
    TrianglePattern,
    /// Seven turns: three drives with two retracements between, each drive's ratio to the last.
    ThreeDrives,
    /// An Elliott impulse: the start, then waves (1) to (5).
    Elliott5,
    /// An Elliott correction: the start, then (A), (B), (C).
    Elliott3,
    /// An Elliott triangle: the start, then (A) to (E).
    ElliottTri,
    /// An Elliott double combination: the start, then (W), (X), (Y).
    ElliottWxy,
    /// An Elliott triple combination: the start, then (W), (X), (Y), (X), (Z).
    ElliottWxyxz,
    /// Vertical lines one span apart, from the first point on.
    CyclicLines,
    /// Arcs a span wide, end to end along the first point's price, across the chart.
    TimeCycles,
    /// A sine wave: a crest at the first point, a trough at the second, across the chart.
    SineLine,
    /// A pitchfork from halfway along the pivot's swing, its median through the third point and not the middle of the swing.
    InsidePitchfork,
    /// Lines out from a pivot through the middle of a swing, its ends, and halfway to each.
    Pitchfan,
    /// Vertical lines at the fib ratios of one move's time, counted from a third point.
    FibTimeExt,
    /// A golden spiral round the first point, through the second: wider by the golden ratio each quarter turn.
    FibSpiral,
    /// Half circles round the first point on the second's side, at the fib ratios of the distance.
    FibArcs,
    /// Two lines out from a point, and arcs between them at the fib ratios of the first's length.
    FibWedge,
    /// A square cut in fifths both ways, with the Gann angles and quarter rings from its first corner.
    GannSquare,
    /// A slice of a circle: its middle, its edge, then how far round it goes.
    Sector,
    /// Made-up bars along a clicked path: a move as it might go.
    GhostFeed,
    /// A clicked path that a click on its first point closes, and fills.
    Polyline,
    /// A small mark whose note shows under the pointer, or once it is picked.
    Note,
    /// Rows and columns of words, standing at a point.
    Table,
    /// An emoji at a point, as large on screen as it was made.
    Emoji,
    /// A picture at a point, as large on screen as it was made.
    Image,
}

impl DrawingKind {
    pub const ALL: [DrawingKind; 76] = [
        Self::Path,
        Self::Brush,
        Self::Trendline,
        Self::Horizontal,
        Self::Vertical,
        Self::Cross,
        Self::Ray,
        Self::Rect,
        Self::Fib,
        Self::Text,
        Self::Measure,
        Self::Long,
        Self::Short,
        Self::Channel,
        Self::Circle,
        Self::Disk,
        Self::Ellipse,
        Self::Triangle,
        Self::RotRect,
        Self::Arc,
        Self::Curve,
        Self::DCurve,
        Self::Regression,
        Self::Flat,
        Self::Disjoint,
        Self::Pitchfork,
        Self::Schiff,
        Self::ModSchiff,
        Self::Marker,
        Self::MarkUp,
        Self::MarkDown,
        Self::PriceLabel,
        Self::PriceNote,
        Self::Callout,
        Self::Flag,
        Self::Pin,
        Self::FibExt,
        Self::FibTime,
        Self::FibCircles,
        Self::FibFan,
        Self::GannBox,
        Self::GannFan,
        Self::Signpost,
        Self::Comment,
        Self::AnchoredVwap,
        Self::VolumeProfile,
        Self::AnchoredProfile,
        Self::BarsPattern,
        Self::Xabcd,
        Self::Cypher,
        Self::HeadShoulders,
        Self::Abcd,
        Self::TrianglePattern,
        Self::ThreeDrives,
        Self::Elliott5,
        Self::Elliott3,
        Self::ElliottTri,
        Self::ElliottWxy,
        Self::ElliottWxyxz,
        Self::CyclicLines,
        Self::TimeCycles,
        Self::SineLine,
        Self::InsidePitchfork,
        Self::Pitchfan,
        Self::FibTimeExt,
        Self::FibSpiral,
        Self::FibArcs,
        Self::FibWedge,
        Self::GannSquare,
        Self::Sector,
        Self::GhostFeed,
        Self::Polyline,
        Self::Note,
        Self::Table,
        Self::Emoji,
        Self::Image,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Path => "path",
            Self::Brush => "brush",
            Self::Trendline => "trendline",
            Self::Horizontal => "horizontal",
            Self::Vertical => "vertical",
            Self::Cross => "cross",
            Self::Ray => "ray",
            Self::Rect => "rect",
            Self::Fib => "fib",
            Self::Text => "text",
            Self::Measure => "measure",
            Self::Long => "long",
            Self::Short => "short",
            Self::Channel => "channel",
            Self::Circle => "circle",
            Self::Disk => "disk",
            Self::Ellipse => "ellipse",
            Self::Triangle => "triangle",
            Self::RotRect => "rotrect",
            Self::Arc => "arc",
            Self::Curve => "curve",
            Self::DCurve => "dcurve",
            Self::Regression => "regression",
            Self::Flat => "flat",
            Self::Disjoint => "disjoint",
            Self::Pitchfork => "pitchfork",
            Self::Schiff => "schiff",
            Self::ModSchiff => "mschiff",
            Self::Marker => "marker",
            Self::MarkUp => "markup",
            Self::MarkDown => "markdown",
            Self::PriceLabel => "pricelabel",
            Self::PriceNote => "pricenote",
            Self::Callout => "callout",
            Self::Flag => "flag",
            Self::Pin => "pin",
            Self::FibExt => "fibext",
            Self::FibTime => "fibtime",
            Self::FibCircles => "fibcircles",
            Self::FibFan => "fibfan",
            Self::GannBox => "gannbox",
            Self::GannFan => "gannfan",
            Self::Signpost => "signpost",
            Self::Comment => "comment",
            Self::AnchoredVwap => "avwap",
            Self::VolumeProfile => "vprofile",
            Self::AnchoredProfile => "avprofile",
            Self::BarsPattern => "barspattern",
            Self::Xabcd => "xabcd",
            Self::Cypher => "cypher",
            Self::HeadShoulders => "headshoulders",
            Self::Abcd => "abcd",
            Self::TrianglePattern => "tripattern",
            Self::ThreeDrives => "threedrives",
            Self::Elliott5 => "elliott5",
            Self::Elliott3 => "elliott3",
            Self::ElliottTri => "elliotttri",
            Self::ElliottWxy => "elliottwxy",
            Self::ElliottWxyxz => "elliottwxyxz",
            Self::CyclicLines => "cyclic",
            Self::TimeCycles => "timecycles",
            Self::SineLine => "sine",
            Self::InsidePitchfork => "insidepitchfork",
            Self::Pitchfan => "pitchfan",
            Self::FibTimeExt => "fibtimeext",
            Self::FibSpiral => "fibspiral",
            Self::FibArcs => "fibarcs",
            Self::FibWedge => "fibwedge",
            Self::GannSquare => "gannsquare",
            Self::Sector => "sector",
            Self::GhostFeed => "ghostfeed",
            Self::Polyline => "polyline",
            Self::Note => "note",
            Self::Table => "table",
            Self::Emoji => "emoji",
            Self::Image => "image",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| k.as_str() == s)
    }

    /// Anchors the kind takes — the minimum for a path or brush.
    pub fn arity(self) -> usize {
        match self {
            Self::Horizontal | Self::Vertical | Self::Cross | Self::Ray | Self::Text | Self::Circle | Self::MarkUp | Self::MarkDown | Self::PriceLabel | Self::Flag | Self::Pin | Self::Signpost | Self::Comment | Self::AnchoredVwap | Self::AnchoredProfile | Self::Note | Self::Table | Self::Emoji | Self::Image => 1,
            Self::Long | Self::Short | Self::Channel | Self::Triangle | Self::RotRect | Self::Arc | Self::Curve | Self::Flat | Self::Disjoint | Self::Pitchfork | Self::Schiff | Self::ModSchiff | Self::FibExt | Self::BarsPattern | Self::InsidePitchfork | Self::Pitchfan | Self::FibTimeExt | Self::FibWedge | Self::Sector => 3,
            Self::DCurve => 4,
            k if k.is_pattern() => k.turn_labels().len(),
            _ => 2,
        }
    }

    /// A chart pattern or an Elliott wave: turns joined in order, each named.
    pub fn is_pattern(self) -> bool {
        matches!(self, Self::Xabcd | Self::Cypher | Self::HeadShoulders | Self::Abcd | Self::TrianglePattern | Self::ThreeDrives) || self.is_wave()
    }

    pub fn is_wave(self) -> bool {
        matches!(self, Self::Elliott5 | Self::Elliott3 | Self::ElliottTri | Self::ElliottWxy | Self::ElliottWxyxz)
    }

    /// A pattern's name for each of its turns, one a click; blank for those not named.
    pub fn turn_labels(self) -> &'static [&'static str] {
        match self {
            Self::Xabcd | Self::Cypher => &["X", "A", "B", "C", "D"],
            Self::HeadShoulders => &["", "Left Shoulder", "", "Head", "", "Right Shoulder", ""],
            Self::Abcd | Self::TrianglePattern => &["A", "B", "C", "D"],
            Self::ThreeDrives => &["", "", "", "", "", "", ""],
            Self::Elliott5 => &["", "(1)", "(2)", "(3)", "(4)", "(5)"],
            Self::Elliott3 => &["", "(A)", "(B)", "(C)"],
            Self::ElliottTri => &["", "(A)", "(B)", "(C)", "(D)", "(E)"],
            Self::ElliottWxy => &["", "(W)", "(X)", "(Y)"],
            Self::ElliottWxyxz => &["", "(W)", "(X)", "(Y)", "(X)", "(Z)"],
            _ => &[],
        }
    }

    pub fn open_ended(self) -> bool {
        matches!(self, Self::Brush) || self.clicked_on()
    }

    /// Placed a click at a time until it is ended: a path, a polyline, a ghost feed.
    pub fn clicked_on(self) -> bool {
        matches!(self, Self::Path | Self::GhostFeed | Self::Polyline)
    }

    /// Lines, arcs and fills that the page's own file makes of its points (web/src/engine/figures.ts), fetched with
    /// the first chart that has one: they weigh nothing in the engine of a chart without.
    pub fn is_made(self) -> bool {
        matches!(
            self,
            Self::Regression
                | Self::Flat
                | Self::Disjoint
                | Self::Pitchfork
                | Self::Schiff
                | Self::ModSchiff
                | Self::InsidePitchfork
                | Self::Pitchfan
                | Self::FibFan
                | Self::FibTimeExt
                | Self::FibSpiral
                | Self::FibArcs
                | Self::FibWedge
                | Self::GannBox
                | Self::GannFan
                | Self::GannSquare
                | Self::Sector
                | Self::Polyline
                | Self::FibTime
                | Self::FibCircles
                | Self::CyclicLines
                | Self::TimeCycles
                | Self::SineLine
        )
    }

    /// One line drawn through its points, closed or not (`outline`).
    pub fn is_outline(self) -> bool {
        matches!(self, Self::Disk | Self::Ellipse | Self::Triangle | Self::RotRect | Self::Arc | Self::Curve | Self::DCurve)
    }

    /// As large on screen as it was made, whatever the zoom, and drawn by the page's file over the chart.
    pub fn is_sticker(self) -> bool {
        matches!(self, Self::Note | Self::Table | Self::Emoji | Self::Image)
    }

    /// Drawn another way under the pointer: a position's figures, a profile's box.
    pub fn is_lit(self) -> bool {
        matches!(self, Self::Note | Self::Table | Self::Emoji | Self::Image | Self::Long | Self::Short | Self::VolumeProfile | Self::AnchoredProfile)
    }

    pub fn is_position(self) -> bool {
        matches!(self, Self::Long | Self::Short)
    }
}

/// A fib's 24 levels before anyone changes them: the ratio in thousandths, then
/// the colour, its top byte 1 for the usual seven drawn. The page's table
/// (`drawing-options.ts`) is the same.
const FIB_DEFAULTS: [(u16, u32); 24] = [
    (0, 0x01_787b86),
    (236, 0x01_f23645),
    (382, 0x01_ff9800),
    (500, 0x01_4caf50),
    (618, 0x01_089981),
    (650, 0x00_ff9800),
    (786, 0x01_00bcd4),
    (1000, 0x01_787b86),
    (1272, 0x00_9c27b0),
    (1414, 0x00_f23645),
    (1618, 0x00_2962ff),
    (2000, 0x00_089981),
    (2272, 0x00_ff9800),
    (2414, 0x00_4caf50),
    (2618, 0x00_f23645),
    (3000, 0x00_00bcd4),
    (3272, 0x00_787b86),
    (3414, 0x00_2962ff),
    (3618, 0x00_9c27b0),
    (4000, 0x00_f23645),
    (4236, 0x00_e91e63),
    (4414, 0x00_9c27b0),
    (4618, 0x00_ff9800),
    (4764, 0x00_089981),
];

pub const FIB_LEVELS: [f64; 7] = [0.0, 0.236, 0.382, 0.5, 0.618, 0.786, 1.0];
pub const MAX_POINTS: usize = 2000;
/// A circle's radius on screen, whatever the zoom: it marks a bar, not a range.
const CIRCLE_PX: f32 = 11.0;
/// The narrowest a position box is drawn, so a fresh one is never a sliver.
const MIN_POSITION_WIDTH: f32 = 40.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Anchor {
    /// Epoch ms, on the candles' time axis.
    pub time: f64,
    pub price: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Dash {
    #[default]
    Solid,
    Dashed,
    Dotted,
}

impl Dash {
    pub fn parse(s: &str) -> Self {
        match s {
            "dashed" => Self::Dashed,
            "dotted" => Self::Dotted,
            _ => Self::Solid,
        }
    }
}

/// One line of a fib or a channel: where it sits between the two main lines.
#[derive(Clone, Debug, PartialEq)]
pub struct Level {
    pub value: f64,
    pub on: bool,
    pub color: Option<Color>,
    pub dash: Dash,
}

impl Level {
    /// `value,on,color,dash` lines joined by `|` — `0.5,1,#ff6d00,dashed|…`.
    pub fn parse_list(s: &str) -> Vec<Level> {
        s.split('|')
            .filter_map(|item| {
                let mut parts = item.split(',');
                let value = tradoor_core::format::parse_number(parts.next()?.trim()).filter(|v| v.is_finite())?;
                let on = parts.next().is_none_or(|p| p.trim() != "0");
                let color = parts.next().and_then(Color::parse);
                let dash = parts.next().map_or(Dash::Solid, |d| Dash::parse(d.trim()));
                Some(Level { value, on, color, dash })
            })
            .collect()
    }
}

/// A fib's own settings beyond its levels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FibStyle {
    /// The dashed line between its two ends, its width and dash.
    pub trend: bool,
    pub trend_width: f32,
    pub trend_dash: Dash,
    /// Measured from its second end: 0 there, 1 at the first.
    pub reverse: bool,
    /// What each level's label shows: its price, its ratio (as a percent or not).
    pub prices: bool,
    pub ratios: bool,
    pub percent: bool,
    /// Where the level labels sit: 0 left, 1 centre, 2 right; 0 above the line, 1 on it, 2 below.
    pub label_h: u8,
    pub label_v: u8,
    /// Whether the drawing's text shows.
    pub text: bool,
    /// Levels as ratios of the move's log prices, as a log scale shows them.
    pub log: bool,
}

impl Default for FibStyle {
    fn default() -> Self {
        Self { trend: true, trend_width: 1.0, trend_dash: Dash::Dashed, reverse: false, prices: true, ratios: true, percent: false, label_h: 0, label_v: 0, text: true, log: false }
    }
}

/// `left`/`top` 0, `center`/`middle` 1, `right`/`bottom` 2, `inner` 3.
fn place(value: &str) -> u8 {
    match value.as_bytes().first() {
        Some(b'c' | b'm') => 1,
        Some(b'r' | b'b') => 2,
        Some(b'i') => 3,
        _ => 0,
    }
}

/// One of a profile's lines: its POC, value area edges, or their developing
/// paths. `on,color,width,dash` — `1,#ffffff,1,solid`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LineSpec {
    pub on: bool,
    pub color: Option<Color>,
    pub width: f32,
    pub dash: Dash,
}

impl LineSpec {
    pub fn parse(s: &str) -> Self {
        let mut parts = s.split(',').map(str::trim);
        let on = parts.next().is_none_or(|p| p != "0");
        let color = parts.next().and_then(Color::parse);
        let width = parts.next().and_then(tradoor_core::format::parse_number).filter(|w| *w > 0.0).map_or(1.0, |w| w.min(8.0) as f32);
        Self { on, color, width, dash: parts.next().map_or(Dash::Solid, Dash::parse) }
    }

    const fn off() -> Self {
        Self { on: false, color: None, width: 1.0, dash: Dash::Solid }
    }
}

/// What a profile's rows show: buying and selling side by side, the two
/// together, or the one less the other.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum ProfileVolume {
    #[default]
    UpDown,
    Total,
    Delta,
}

/// A volume profile's inputs and look.
#[derive(Clone, Debug, PartialEq)]
pub struct ProfileStyle {
    /// Rows from the low to the high, or ticks a row when `by_ticks`.
    pub rows: u32,
    pub by_ticks: bool,
    pub volume: ProfileVolume,
    /// The share of the volume in the value area, 0 to 1.
    pub value_area: f64,
    /// The histogram drawn at all: off, the lines alone.
    pub bars: bool,
    /// Each row's figure by its bar.
    pub values: bool,
    pub values_color: Option<Color>,
    /// The longest row's length, a share of the box's width.
    pub width: f32,
    /// Rows grow from the box's right edge; `None`: as the kind has it.
    pub right: Option<bool>,
    pub up: Option<Color>,
    pub down: Option<Color>,
    pub va_up: Option<Color>,
    pub va_down: Option<Color>,
    pub poc: LineSpec,
    pub vah: LineSpec,
    pub val: LineSpec,
    pub dev_poc: LineSpec,
    pub dev_va: LineSpec,
    pub box_color: Option<Color>,
    /// The POC and value area's prices on the price scale; `None`: as the kind has it.
    pub scale_labels: Option<bool>,
}

impl Default for ProfileStyle {
    fn default() -> Self {
        Self {
            rows: 24,
            by_ticks: false,
            volume: ProfileVolume::UpDown,
            value_area: 0.7,
            bars: true,
            values: false,
            values_color: None,
            width: 0.3,
            right: None,
            up: None,
            down: None,
            va_up: None,
            va_down: None,
            poc: LineSpec { on: true, ..LineSpec::off() },
            vah: LineSpec::off(),
            val: LineSpec::off(),
            dev_poc: LineSpec::off(),
            dev_va: LineSpec::off(),
            box_color: None,
            scale_labels: None,
        }
    }
}

/// How a drawing looks — every field optional, falling back to the theme and to
/// what suits its kind. Keys and values come from the page as strings.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct DrawingStyle {
    pub color: Option<Color>,
    pub width: Option<f32>,
    pub dash: Dash,
    pub fill: Option<Color>,
    pub fill_on: Option<bool>,
    pub extend_left: Option<bool>,
    pub extend_right: Option<bool>,
    pub left_arrow: bool,
    pub right_arrow: bool,
    pub text_color: Option<Color>,
    pub text_size: Option<f32>,
    pub text_bg: Option<Color>,
    /// Where its words sit, across and then down (`place`): over it, on or in it, under it. `None`: where its kind has them.
    pub text_h: Option<u8>,
    pub text_v: Option<u8>,
    /// Bold 1, italic 2, underlined 4, added up.
    pub text_face: u8,
    pub middle: bool,
    pub price_labels: bool,
    /// A level's name at its right end, before its price, not at its left: the trading lines'.
    pub label_right: bool,
    /// With `label_right`: the name at the line's left end instead, by the order system's position tag.
    pub label_left: bool,
    pub stats: bool,
    /// A trendline's angle on screen, from a level line at its first end.
    pub angle: bool,
    pub levels: Option<Vec<Level>>,
    pub level_labels: Option<bool>,
    pub fib: FibStyle,
    /// A measure of the price only (`p`) or the time only (`t`); both when unset.
    pub axis: Option<u8>,
    /// An arrow mark drawn at its bar rather than its price: under the low pointing up, over the high pointing down.
    pub at_bar: bool,
    /// An arrow mark drawn as its label in a box of its colour (a fill's B or S, or its price) instead of an arrow.
    pub badge: bool,
    /// A fill's mark at its bar (`at_bar`) as a solid triangle pointing at it, no stem.
    pub tri: bool,
    // Positions.
    pub profit_fill: Option<Color>,
    pub stop_fill: Option<Color>,
    pub profit_line: Option<Color>,
    pub stop_line: Option<Color>,
    pub account: Option<f64>,
    pub risk: Option<f64>,
    pub risk_cash: bool,
    pub lot: Option<f64>,
    pub leverage: Option<f64>,
    /// Sized by its margin: moving the stop changes what it risks, not its size.
    pub by_margin: bool,
    pub margin: Option<f64>,
    pub qty_decimals: Option<usize>,
    /// A position's partial takes (`t`), partial cuts (`c`) and adds (`a`):
    /// each a price and a percent of the entry's size.
    pub legs: Vec<(u8, f64, f64)>,
    pub compact: bool,
    /// A level drawn over part of the plot only: its share of the width, from the left, or from the
    /// right where below zero (the order system's lines, as Settings › Trading › Chart has them). 0: all.
    pub part: f32,
    /// A position's tag (`compact`) at the line's right end, pointed left: mirrored.
    pub flip: bool,
    /// With `compact`: a lighter tag, a TP's or SL's: a faint box of the line's colour, its words in that colour.
    pub faint: bool,
    /// With `compact`: tags of one name (an account's buys) too crowded to stand apart become one tag,
    /// `{merge} ×n · {qty} {unit}`, with a bracket over their lines (`merge_tags`).
    pub merge: Option<String>,
    pub qty: Option<f64>,
    pub unit: Option<String>,
    /// A position's figures stay up; otherwise they show on hover or selection.
    pub always_stats: bool,
    /// Shown but not picked up: the pointer passes through it.
    pub locked: bool,
    /// Picked up only with nothing else in reach: an order form's preview, which follows the pointer and
    /// would otherwise always be the line under it, gives way to a resting order's line beside it.
    pub under: bool,
    /// Its words are being typed: shown whether or not they fit it.
    pub typing: bool,
    /// Sent to the back: drawn under the candles, and picked up through them all the same. Never a tagged
    /// trading line (`compact`), which stands over all.
    pub behind: bool,
    /// The lower pane it is drawn in, by its group (`pct` for RSI and Stoch
    /// RSI, `oi`…), on that pane's values; `None` in the price pane.
    pub pane: Option<Group>,
    // Anchored VWAP.
    /// What of each bar is averaged, as the VWAP study numbers it: 0 (H+L+C)/3,
    /// then open, high, low, close, (H+L)/2, (O+H+L+C)/4, (H+L+C+C)/4.
    pub source: u8,
    /// Bands at a percent of the VWAP rather than at standard deviations.
    pub band_percent: bool,
    /// Up to three bands: a multiple each, whether drawn, its colour and dash.
    pub bands: Option<Vec<Level>>,
    pub profile: ProfileStyle,
    /// A table's, an emoji's or a picture's width on screen, and its height to that width.
    pub size: Option<f32>,
    pub ratio: Option<f32>,
    /// The other form of its kind: a Gann square as tall as it is wide on screen, a polyline closed.
    pub alt: bool,
}

impl DrawingStyle {
    /// Read `(key, value)` pairs; unknown keys and unreadable values are skipped.
    pub fn from_pairs<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> Self {
        let mut s = Self::default();
        for (key, value) in pairs {
            s.set(key, value);
        }
        s
    }

    pub fn set(&mut self, key: &str, value: &str) {
        let flag = || matches!(value, "1" | "true");
        let color = || Color::parse(value);
        let num = || tradoor_core::format::parse_number(value.trim()).filter(|v| v.is_finite());
        let size = || num().map(|v| v as f32).filter(|v| *v > 0.0);
        match key {
            "color" => self.color = color(),
            "width" => self.width = size().map(|w| w.min(8.0)),
            "dash" => self.dash = Dash::parse(value),
            "fill" => self.fill = color(),
            "fillOn" => self.fill_on = Some(flag()),
            "extendLeft" => self.extend_left = Some(flag()),
            "extendRight" => self.extend_right = Some(flag()),
            "leftArrow" => self.left_arrow = flag(),
            "rightArrow" => self.right_arrow = flag(),
            "textColor" => self.text_color = color(),
            "textSize" => self.text_size = size().map(|s| s.within(6.0, 40.0)),
            "textBg" => self.text_bg = color(),
            "middle" => self.middle = flag(),
            "priceLabels" => self.price_labels = flag(),
            "labelRight" => self.label_right = flag(),
            "labelLeft" => self.label_left = flag(),
            "stats" => self.stats = flag(),
            "angle" => self.angle = flag(),
            "levels" => self.levels = Some(Level::parse_list(value)),
            "levelLabels" => self.level_labels = Some(flag()),
            "trendOn" => self.fib.trend = flag(),
            "trendWidth" => self.fib.trend_width = size().map_or(1.0, |w| w.min(8.0)),
            "trendDash" => self.fib.trend_dash = Dash::parse(value),
            "reverse" => self.fib.reverse = flag(),
            "showPrices" => self.fib.prices = flag(),
            "showLevels" => self.fib.ratios = flag(),
            "levelsAs" => self.fib.percent = value == "percent",
            "labelH" => self.fib.label_h = place(value),
            "labelV" => self.fib.label_v = place(value),
            "textOn" => self.fib.text = flag(),
            "textH" => self.text_h = Some(place(value)),
            "textV" => self.text_v = Some(place(value)),
            "textFace" => self.text_face = num().unwrap_or(0.0) as u8,
            "logLevels" => self.fib.log = flag(),
            "axis" => self.axis = value.bytes().next(),
            "atBar" => self.at_bar = flag(),
            "tri" => self.tri = flag(),
            "badge" => self.badge = flag(),
            "profitFill" => self.profit_fill = color(),
            "stopFill" => self.stop_fill = color(),
            "profitLine" => self.profit_line = color(),
            "stopLine" => self.stop_line = color(),
            "account" => self.account = num().filter(|v| *v > 0.0),
            "risk" => self.risk = num().filter(|v| *v > 0.0),
            "riskUnit" => self.risk_cash = value != "%",
            "lot" => self.lot = num().filter(|v| *v > 0.0),
            "leverage" => self.leverage = num().filter(|v| *v > 0.0),
            "sizeBy" => self.by_margin = value == "margin",
            "margin" => self.margin = num().filter(|v| *v > 0.0),
            "qtyDecimals" => self.qty_decimals = num().map(|v| v.within(0.0, 10.0) as usize),
            "legs" => {
                self.legs = value
                    .split('|')
                    .filter_map(|part| {
                        let mut f = part.split(',').map(str::trim);
                        let kind = *f.next()?.as_bytes().first()?;
                        let price = tradoor_core::format::parse_number(f.next()?)?;
                        let percent = tradoor_core::format::parse_number(f.next()?)?;
                        (matches!(kind, b't' | b'c' | b'a') && price.is_finite() && percent > 0.0 && percent <= 1000.0).then_some((kind, price, percent))
                    })
                    .take(12)
                    .collect()
            }
            "compact" => self.compact = flag(),
            "flip" => self.flip = flag(),
            "faint" => self.faint = flag(),
            "merge" => self.merge = Some(value.to_string()).filter(|v| !v.is_empty()),
            "qty" => self.qty = num().filter(|v| *v > 0.0),
            "unit" => self.unit = Some(value.to_string()).filter(|v| !v.is_empty()),
            "part" => self.part = num().map_or(0.0, |v| (v as f32).clamp(-1.0, 1.0)),
            "alwaysStats" => self.always_stats = flag(),
            "locked" => self.locked = flag(),
            "under" => self.under = flag(),
            "typing" => self.typing = flag(),
            "behind" => self.behind = flag(),
            "source" => self.source = num().map_or(0, |v| v.within(0.0, 7.0) as u8),
            "bandMode" => self.band_percent = value == "pct",
            "bands" => self.bands = Some(Level::parse_list(value).into_iter().take(3).collect()),
            "rowsBy" => self.profile.by_ticks = value == "ticks",
            "rows" => self.profile.rows = num().map_or(24, |v| v.within(1.0, 1000.0) as u32),
            "volume" => {
                self.profile.volume = match value {
                    "total" => ProfileVolume::Total,
                    "delta" => ProfileVolume::Delta,
                    _ => ProfileVolume::UpDown,
                }
            }
            "valueArea" => self.profile.value_area = num().map_or(70.0, |v| v.within(1.0, 100.0)) / 100.0,
            "profileOn" => self.profile.bars = flag(),
            "values" => self.profile.values = flag(),
            "valuesColor" => self.profile.values_color = color(),
            "profileWidth" => self.profile.width = num().map_or(30.0, |v| v.within(1.0, 100.0)) as f32 / 100.0,
            "placement" => self.profile.right = Some(value == "right"),
            "upColor" => self.profile.up = color(),
            "downColor" => self.profile.down = color(),
            "vaUpColor" => self.profile.va_up = color(),
            "vaDownColor" => self.profile.va_down = color(),
            "poc" => self.profile.poc = LineSpec::parse(value),
            "vah" => self.profile.vah = LineSpec::parse(value),
            "val" => self.profile.val = LineSpec::parse(value),
            "devPoc" => self.profile.dev_poc = LineSpec::parse(value),
            "devVa" => self.profile.dev_va = LineSpec::parse(value),
            "boxColor" => self.profile.box_color = color(),
            "size" => self.size = size(),
            "ratio" => self.ratio = size(),
            "alt" => self.alt = flag(),
            "scaleLabels" => self.profile.scale_labels = Some(flag()),
            "pane" => self.pane = [Group::Pct, Group::Stoch, Group::Macd, Group::Atr, Group::Oi, Group::Delta, Group::Cvd, Group::Volume].into_iter().find(|g| g.as_str() == value),
            _ => {}
        }
    }

    fn levels_for(&self, kind: DrawingKind) -> Vec<Level> {
        if let Some(levels) = &self.levels {
            return levels.clone();
        }
        // The usual defaults: a channel's quarter lines hidden and its middle
        // dashed; a fib's levels each in their own colour.
        let blue = Some(Color::hex(0x2962ff));
        let lvl = |value: f64, on: bool, color: Option<Color>, dash: Dash| Level { value, on, color, dash };
        match kind {
            DrawingKind::Channel => vec![
                lvl(-0.25, false, blue, Dash::Solid),
                lvl(0.0, true, None, Dash::Solid),
                lvl(0.25, false, blue, Dash::Solid),
                lvl(0.5, true, Some(Color::hex(0xff6d00)), Dash::Dashed),
                lvl(0.75, false, blue, Dash::Solid),
                lvl(1.0, true, None, Dash::Solid),
                lvl(1.25, false, blue, Dash::Solid),
            ],
            _ => FIB_DEFAULTS.iter().map(|&(v, c)| lvl(f64::from(v) / 1000.0, c >> 24 == 1, Some(Color::hex(c & 0xff_ffff)), Dash::Solid)).collect(),
        }
    }

    /// An anchored VWAP's three bands: the first drawn at one deviation, the
    /// others off until set.
    pub fn vwap_bands(&self) -> Vec<Level> {
        if let Some(bands) = &self.bands {
            return bands.clone();
        }
        [(1.0, true, 0x4caf50), (2.0, false, 0x808000), (3.0, false, 0x00897b)].into_iter().map(|(value, on, c)| Level { value, on, color: Some(Color::hex(c)), dash: Dash::Solid }).collect()
    }

    fn extends(&self, kind: DrawingKind) -> (bool, bool) {
        (self.extend_left.unwrap_or(false), self.extend_right.unwrap_or(matches!(kind, DrawingKind::Fib | DrawingKind::FibExt)))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DrawingShape {
    /// `None` while it is still being placed.
    pub id: Option<i64>,
    pub kind: DrawingKind,
    pub points: Vec<Anchor>,
    pub label: Option<String>,
    pub style: DrawingStyle,
    /// The timeframe it was drawn at: on a longer one its points stand on the
    /// bars holding their times. `None`: the chart's own.
    pub timeframe: Option<ChartTimeframe>,
}

impl DrawingShape {
    pub fn new(id: Option<i64>, kind: DrawingKind, points: Vec<Anchor>) -> Self {
        Self { id, kind, points, label: None, style: DrawingStyle::default(), timeframe: None }
    }
}

/// A drawing's own numbers use significant digits rather than the instrument's
/// precision: a measure's delta is derived, and seven decimals of it help nobody.
pub fn significant(value: f64) -> String {
    let abs = value.abs();
    if abs >= 1000.0 {
        fixed(value, 0)
    } else if abs >= 1.0 {
        fixed(value, 2)
    } else if abs == 0.0 {
        "0".into()
    } else {
        let decimals = (2 - tradoor_core::num::magnitude(abs)).max(0) as usize;
        fixed(value, decimals)
    }
}

pub struct Placed<'a> {
    pub shape: &'a DrawingShape,
    pub points: Vec<(f32, f32)>,
    pub selected: bool,
    pub draft: bool,
    /// The pointer is over it.
    pub hovered: bool,
    /// Bars between the first two anchors, for the measure readout.
    pub bars: i64,
    pub scale: PriceScale,
    /// The instrument's price decimals: one tick is `10^-precision`.
    pub precision: usize,
    /// Prices counted in billions: labelled `1.75T`, `761.80B`.
    pub billions: bool,
    /// The last close, for a position's open P&L.
    pub last: Option<f64>,
    /// The plot of the pane it stands in.
    pub plot: Rect,
    /// What a drawing reads off the bars: an anchored VWAP's line, or a volume
    /// profile's rows as (top, bottom, length) with the point of control first;
    /// or what the page's file made of it (`runs`).
    pub series: Vec<(f32, f32, f32)>,
    /// One bar's width on screen, for what draws bars.
    pub bar_px: f32,
    /// An anchored VWAP's bands, a bar each as its line has them: the upper
    /// and lower of each of three, NaN where a band is off.
    pub bands: Vec<[f32; 6]>,
    /// A volume profile, worked out.
    pub profile: Option<Profile>,
    /// A position's or order's tag moved off its line, stacked clear of its neighbours (`stack_tags`):
    /// where its middle is; the line stays at its price and a bend joins the two.
    pub tag_y: Option<f32>,
    /// Its tag's words in place of its label: a merged tag's (`merge_tags`).
    pub tag_text: Option<String>,
    /// Merged into another's tag: no tag of its own, its line from the bracket (`line_from`).
    pub tag_hidden: bool,
    pub line_from: Option<f32>,
    /// A merged tag's bracket: the top and foot of the lines it stands for, and the bracket's x.
    pub bracket: Option<(f32, f32, f32)>,
}

/// A volume profile's rows and levels, on screen.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Profile {
    /// Each row from the low up: its top and bottom on screen, then its buying and selling.
    pub rows: Vec<(f32, f32, f64, f64)>,
    pub poc: usize,
    /// The lowest and highest rows of the value area.
    pub va: (usize, usize),
    /// The box's left and right edges.
    pub x0: f32,
    pub x1: f32,
    /// The POC, the value area's high and its low as they stood at each bar: x, then the three on screen.
    pub developing: Vec<(f32, f32, f32, f32)>,
    /// The prices of the POC, the VAH and the VAL.
    pub levels: [f64; 3],
}

impl Profile {
    pub fn top(&self) -> f32 {
        self.rows.last().map_or(0.0, |r| r.0)
    }

    pub fn bottom(&self) -> f32 {
        self.rows.first().map_or(0.0, |r| r.1)
    }

    /// The middle of a row on screen.
    pub fn mid(&self, i: usize) -> f32 {
        self.rows.get(i).map_or(0.0, |r| (r.0 + r.1) / 2.0)
    }
}

impl Placed<'_> {
    fn y(&self, price: f64) -> f32 {
        self.scale.y(price) as f32
    }

    /// A fib's drawn levels, lowest ratio first: each with its height on screen
    /// and its price. An extension lays its first move off from its third point.
    fn fib_levels(&self) -> Vec<(Level, f32, f64)> {
        let style = &self.shape.style;
        let (Some(&a), Some(&b)) = (self.points.first(), self.points.get(1)) else { return Vec::new() };
        let ext = self.shape.kind == DrawingKind::FibExt;
        let o = if ext { self.points.get(2).copied().unwrap_or(a) } else { a };
        let (p0, p1) = (self.price(0), self.price(1));
        let op = if ext { self.price(2) } else { p0 };
        // Reversed: a retracement from its second end, an extension laid off the other way.
        let (from_y, from_p, rise_y, start, end) = match (style.fib.reverse, ext) {
            (false, _) => (o.1, op, b.1 - a.1, p0, p1),
            (true, false) => (b.1, p1, a.1 - b.1, p1, p0),
            (true, true) => (o.1, op, a.1 - b.1, p1, p0),
        };
        let priced = from_p.is_finite() && start.is_finite() && end.is_finite();
        let log = style.fib.log && priced && from_p > 0.0 && start > 0.0 && end > 0.0;
        let mut on: Vec<Level> = style.levels_for(self.shape.kind).into_iter().filter(|l| l.on).collect();
        tradoor_core::sort::insertion_sort_by(&mut on, |p, q| p.value < q.value);
        on.into_iter()
            .map(|l| {
                let price = if log { from_p * ((end / start).ln() * l.value).exp() } else { from_p + (end - start) * l.value };
                let y = if priced { self.y(price) } else { from_y + rise_y * l.value as f32 };
                (l, y, price)
            })
            .collect()
    }

    fn price(&self, i: usize) -> f64 {
        self.shape.points.get(i).map_or(f64::NAN, |p| p.price)
    }

    /// A channel's offset from its first line to its second, in price, and the
    /// price of level `f` at each end of the first line.
    /// The channel line `f` of the way from the main line to the third point's.
    /// Offset on screen, not in price, so the lines stay parallel as drawn on a
    /// log scale too.
    fn channel_line(&self, f: f64) -> Option<((f32, f32), (f32, f32))> {
        let (a, b, c) = (self.points.first()?, self.points.get(1)?, self.points.get(2)?);
        let t = if (b.0 - a.0).abs() > f32::EPSILON { (c.0 - a.0) / (b.0 - a.0) } else { 0.0 };
        let offset = (c.1 - (a.1 + (b.1 - a.1) * t)) * f as f32;
        Some(((a.0, a.1 + offset), (b.0, b.1 + offset)))
    }

    /// A position box: left and right edges, and the entry, stop and target rows.
    fn position_box(&self) -> Option<(f32, f32, f32, f32, f32)> {
        let (a, b, c) = (self.points.first()?, self.points.get(1)?, self.points.get(2)?);
        let left = a.0.min(b.0).min(c.0);
        let right = a.0.max(b.0).max(c.0).max(left + MIN_POSITION_WIDTH);
        Some((left, right, a.1, b.1, c.1))
    }
}

/// Where the grab handles sit. For most kinds these are the anchors; a position
/// has handles on its left edge for the three prices and one on the right for
/// its width. A zone has eight: its corners, then the middle of each side, left,
/// right, top and bottom as drawn from its two anchors. A channel has six: the
/// ends of its first line, the ends of its second, then the middle of each line.
pub fn handles(d: &Placed<'_>) -> Vec<(f32, f32)> {
    match d.shape.kind {
        DrawingKind::Brush => Vec::new(),
        DrawingKind::Long | DrawingKind::Short => match d.position_box() {
            Some((left, right, entry, stop, target)) => vec![(left, entry), (left, stop), (left, target), (right, entry)],
            None => d.points.clone(),
        },
        DrawingKind::Channel => match d.channel_line(1.0) {
            Some((p, q)) => {
                let (a, b) = (d.points[0], d.points[1]);
                vec![a, b, p, q, mid(a, b), mid(p, q)]
            }
            None => d.points.clone(),
        },
        DrawingKind::Rect if d.points.len() >= 2 => {
            let (a, b) = (d.points[0], d.points[1]);
            let (mx, my) = ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
            vec![a, b, (a.0, b.1), (b.0, a.1), (a.0, my), (b.0, my), (mx, a.1), (mx, b.1)]
        }
        DrawingKind::Table | DrawingKind::Emoji | DrawingKind::Image => {
            let r = sticker(d);
            vec![(r.x, r.y), (r.right(), r.y), (r.right(), r.bottom()), (r.x, r.bottom())]
        }
        _ => d.points.clone(),
    }
}

/// The narrowest and the widest a picture is drawn.
pub const STICKER_PX: (f32, f32) = (12.0, 1600.0);

/// Where a note, a table, an emoji or a picture stands on screen: its point in the middle.
pub fn sticker(d: &Placed<'_>) -> Rect {
    let (x, y) = d.points[0];
    let style = &d.shape.style;
    let w = style.size.unwrap_or(20.0).within(STICKER_PX.0, STICKER_PX.1);
    let h = w * style.ratio.unwrap_or(1.0);
    Rect { x: x - w / 2.0, y: y - h / 2.0, w, h }
}

/// Steps around a circle: the turn of one step, as its cosine and sine, so a
/// round shape is traced by rotating rather than by the library's sin and cos.
const ROUND_STEPS: usize = 48;
const STEP_COS: f32 = 0.991_444_86;
const STEP_SIN: f32 = 0.130_526_19;

/// The points a shape is drawn through on screen, and whether it closes back on
/// its first: a circle and an ellipse traced around, a triangle and a turned
/// rectangle by their corners, an arc and the curves sampled along.
pub fn outline(kind: DrawingKind, p: &[(f32, f32)]) -> Option<(Vec<(f32, f32)>, bool)> {
    let (a, b) = (*p.first()?, *p.get(1)?);
    let round = |c: (f32, f32), rx: f32, ry: f32| {
        let (mut x, mut y) = (1.0f32, 0.0f32);
        let mut pts = Vec::with_capacity(ROUND_STEPS);
        for _ in 0..ROUND_STEPS {
            pts.push((c.0 + x * rx, c.1 + y * ry));
            (x, y) = (x * STEP_COS - y * STEP_SIN, x * STEP_SIN + y * STEP_COS);
        }
        pts
    };
    let sample = |f: &dyn Fn(f32) -> (f32, f32)| (0..=32).map(|i| f(i as f32 / 32.0)).collect::<Vec<_>>();
    Some(match kind {
        DrawingKind::Disk => {
            let r = (b.0 - a.0).hypot(b.1 - a.1);
            (round(a, r, r), true)
        }
        DrawingKind::Ellipse => (round(mid(a, b), (b.0 - a.0).abs() / 2.0, (b.1 - a.1).abs() / 2.0), true),
        DrawingKind::Triangle => (vec![a, b, *p.get(2)?], true),
        DrawingKind::RotRect => {
            let c = *p.get(2)?;
            let len = (b.0 - a.0).hypot(b.1 - a.1);
            if len < f32::EPSILON {
                return None;
            }
            let n = (-(b.1 - a.1) / len, (b.0 - a.0) / len);
            let h = (c.0 - a.0) * n.0 + (c.1 - a.1) * n.1;
            (vec![a, b, (b.0 + n.0 * h, b.1 + n.1 * h), (a.0 + n.0 * h, a.1 + n.1 * h)], true)
        }
        DrawingKind::Arc | DrawingKind::Curve | DrawingKind::DCurve => {
            let c = *p.get(2)?;
            // An arc passes through its third point halfway; a curve only leans towards it.
            let k = if kind == DrawingKind::Arc { (2.0 * c.0 - (a.0 + b.0) / 2.0, 2.0 * c.1 - (a.1 + b.1) / 2.0) } else { c };
            let pts = match p.get(3) {
                Some(&k2) if kind == DrawingKind::DCurve => sample(&|t| {
                    let u = 1.0 - t;
                    let (w0, w1, w2, w3) = (u * u * u, 3.0 * u * u * t, 3.0 * u * t * t, t * t * t);
                    (w0 * a.0 + w1 * k.0 + w2 * k2.0 + w3 * b.0, w0 * a.1 + w1 * k.1 + w2 * k2.1 + w3 * b.1)
                }),
                _ => sample(&|t| {
                    let u = 1.0 - t;
                    (u * u * a.0 + 2.0 * u * t * k.0 + t * t * b.0, u * u * a.1 + 2.0 * u * t * k.1 + t * t * b.1)
                }),
            };
            (pts, false)
        }
        _ => return None,
    })
}

/// What the page's file made of a drawing, its lines and fills one by one: what each is, and the points it runs through.
/// A line, in the drawing's dash: 0 a guide, 2 the main one, which its words stand on, 5 as wide as that. Solid ones:
/// 4 a guide, 6 as wide as the main one, 7 a fainter guide. 8 a line not drawn, only picked; 9 a faint dashed one that is not
/// picked. 3 a fill, fanned out from its first point; -1 one that is not picked, and the line through the rest as a 5 is:
/// each arc of a chart full of them comes once. 10 and more: a ratio less ten, at its point.
fn runs(d: &Placed<'_>, mut each: impl FnMut(i32, f32, &[(f32, f32)])) {
    // One list for them all: a box has seventeen lines, and a chart full of them is drawn anew with every frame.
    let points: Vec<(f32, f32)> = d.series.iter().map(|p| (p.1, p.2)).collect();
    let mut rest = &points[..];
    for run in d.series.chunk_by(|_, next| next.0 == 1.0) {
        let line;
        (line, rest) = rest.split_at(run.len());
        each(run[0].0 as i32, run[0].0, line);
    }
}

/// A dotted guide across a pattern, and the ratio it reads: price moves `i`→`j` over `k`→`l`.
type Guide = ((f32, f32), (f32, f32), Option<[usize; 4]>);

/// A pattern's ratio guides, by its turns: from, to, then the ratio's `i`, `j`, `k`, `l`.
fn ratio_guides(kind: DrawingKind) -> &'static [[u8; 6]] {
    match kind {
        DrawingKind::Xabcd => &[[0, 2, 1, 2, 0, 1], [1, 3, 2, 3, 1, 2], [2, 4, 3, 4, 2, 3], [0, 4, 1, 4, 0, 1]],
        DrawingKind::Cypher => &[[0, 2, 1, 2, 0, 1], [1, 3, 3, 0, 1, 0], [0, 4, 3, 4, 3, 0]],
        DrawingKind::Abcd => &[[0, 2, 1, 2, 0, 1], [1, 3, 2, 3, 1, 2]],
        DrawingKind::ThreeDrives => &[[1, 3, 3, 2, 1, 2], [3, 5, 5, 4, 3, 4]],
        _ => &[],
    }
}

/// A pattern's guides on screen, those whose turns are placed: the harmonic
/// ratios, a head and shoulders' neckline, a triangle's two sides.
fn guides(kind: DrawingKind, p: &[(f32, f32)], plot: Rect) -> Vec<Guide> {
    let n = p.len();
    let mut out: Vec<Guide> = Vec::new();
    for g in ratio_guides(kind) {
        let [i, j, k, l, m, o] = g.map(usize::from);
        if i.max(j) < n {
            out.push((p[i], p[j], Some([k, l, m, o])));
        }
    }
    // The line through turns `i` and `j`, at `x`.
    let at = |i: usize, j: usize, x: f32| (x, p[i].1 + slope(p[i], p[j]) * (x - p[i].0));
    if kind == DrawingKind::HeadShoulders && n >= 5 {
        let (x0, x1) = (p[0].0.min(p[n - 1].0), p[0].0.max(p[n - 1].0));
        out.push((at(2, 4, x0), at(2, 4, x1), None));
    } else if kind == DrawingKind::TrianglePattern && n >= 4 {
        // On to where the sides meet if they close ahead, but no further than the plot.
        let far = p.iter().map(|q| q.0).fold(f32::MIN, f32::max);
        let (s0, s1) = (slope(p[0], p[2]), slope(p[1], p[3]));
        let meet = if (s0 - s1).abs() > 1e-6 { ((p[1].1 - s1 * p[1].0) - (p[0].1 - s0 * p[0].0)) / (s0 - s1) } else { far };
        let x = if meet > far { meet.min(plot.right()) } else { far };
        out.push((p[0], at(0, 2, x), None));
        out.push((p[1], at(1, 3, x), None));
    }
    out
}

fn slope(a: (f32, f32), b: (f32, f32)) -> f32 {
    if (b.0 - a.0).abs() < f32::EPSILON { 0.0 } else { (b.1 - a.1) / (b.0 - a.0) }
}

/// The triangles a pattern fills, by its turns: a harmonic's two legs, a head and shoulders' head.
fn pattern_fills(kind: DrawingKind) -> &'static [[usize; 3]] {
    match kind {
        DrawingKind::Xabcd | DrawingKind::Cypher => &[[0, 1, 2], [2, 3, 4]],
        DrawingKind::HeadShoulders => &[[2, 3, 4]],
        _ => &[],
    }
}

/// A turn stands above its neighbours: its name goes over it, else under.
fn is_peak(p: &[(f32, f32)], i: usize) -> bool {
    let before = i.checked_sub(1).and_then(|j| p.get(j));
    let after = p.get(i + 1);
    match (before, after) {
        (Some(b), Some(a)) => p[i].1 <= (a.1 + b.1) / 2.0,
        (Some(q), None) | (None, Some(q)) => p[i].1 <= q.1,
        _ => true,
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_pattern(frame: &mut Frame, d: &Placed<'_>, plot: Rect, color: Color, width: f32, dash: Dash, fill: Option<Color>, font: f32) {
    let kind = d.shape.kind;
    let p = &d.points;
    let style = &d.shape.style;
    if let Some(fill) = fill.filter(|_| !kind.is_wave()) {
        for t in pattern_fills(kind).iter().filter(|t| t[2] < p.len()) {
            frame.triangle(p[t[0]], p[t[1]], p[t[2]], fill);
        }
    }
    let ink = color.contrast_text();
    let price = |i: usize| d.shape.points.get(i).map_or(f64::NAN, |a| a.price);
    for (a, b, ratio) in guides(kind, p, plot) {
        // A ratio's guide in fine dots; a neckline or a triangle's side, which is read, dashed.
        match ratio {
            Some(_) => stroke(frame, a, b, 1.0, color.with_alpha(200), Dash::Dotted),
            None => stroke(frame, a, b, width.min(1.5), color, Dash::Dashed),
        }
        if let Some([i, j, k, l]) = ratio {
            let r = (price(i) - price(j)).abs() / (price(k) - price(l)).abs();
            if r.is_finite() {
                let m = mid(a, b);
                frame.text(m.0, m.1, fixed(r, 3), style.text_color.unwrap_or(ink), Align::Center, Baseline::Middle, font, Some(color), Some(plot));
            }
        }
    }
    if d.draft || dash != Dash::Solid {
        for w in p.windows(2) {
            stroke(frame, w[0], w[1], width, color, dash);
        }
    } else {
        frame.polyline(p, width, color);
    }
    let wave = kind.is_wave();
    for (i, name) in kind.turn_labels().iter().enumerate().filter(|(i, n)| *i < p.len() && !n.is_empty()) {
        let up = is_peak(p, i);
        let (x, y) = p[i];
        let y = y + if up { -6.0 } else { 6.0 };
        let baseline = if up { Baseline::Bottom } else { Baseline::Top };
        if wave {
            frame.text(x, y, *name, style.text_color.unwrap_or(color), Align::Center, baseline, font, None, Some(plot));
        } else {
            frame.text(x, y, *name, style.text_color.unwrap_or(ink), Align::Center, baseline, font, Some(color), Some(plot));
        }
    }
}

fn pattern_distance(d: &Placed<'_>, cursor: (f32, f32), plot: Rect) -> f32 {
    let p = &d.points;
    let kind = d.shape.kind;
    let lines = p.windows(2).map(|w| distance_to_segment(cursor, w[0], w[1]));
    let guide = guides(kind, p, plot).into_iter().map(|(a, b, _)| distance_to_segment(cursor, a, b));
    let near = lines.chain(guide).fold(f32::INFINITY, f32::min);
    let inside = d.shape.style.fill_on.unwrap_or(true) && !kind.is_wave() && pattern_fills(kind).iter().any(|t| t[2] < p.len() && inside_convex(&[p[t[0]], p[t[1]], p[t[2]]], cursor));
    if inside { 0.0 } else { near }
}

fn centre(pts: &[(f32, f32)]) -> (f32, f32) {
    let n = pts.len().max(1) as f32;
    (pts.iter().map(|p| p.0).sum::<f32>() / n, pts.iter().map(|p| p.1).sum::<f32>() / n)
}

/// Inside a convex outline: on the same side of every edge.
fn inside_convex(pts: &[(f32, f32)], q: (f32, f32)) -> bool {
    let n = pts.len();
    let (mut pos, mut neg) = (false, false);
    for i in 0..n {
        let (p, r) = (pts[i], pts[(i + 1) % n]);
        let cross = (r.0 - p.0) * (q.1 - p.1) - (r.1 - p.1) * (q.0 - p.0);
        pos |= cross > 0.0;
        neg |= cross < 0.0;
    }
    !(pos && neg)
}

/// The angle of a rise over a run, in degrees, -90 to 90: a few multiplies
/// rather than the library's arctangent, which costs the engine more than its
/// worth here; within 0.1° of it.
fn angle_degrees(rise: f32, run: f32) -> f32 {
    if run.abs() < f32::EPSILON {
        return if rise >= 0.0 { 90.0 } else { -90.0 };
    }
    let z = rise / run;
    let atan = |z: f32| core::f32::consts::FRAC_PI_4 * z - z * (z.abs() - 1.0) * (0.2447 + 0.0663 * z.abs());
    let r = if z.abs() <= 1.0 { atan(z) } else { z.signum() * core::f32::consts::FRAC_PI_2 - atan(1.0 / z) };
    r * (180.0 / core::f32::consts::PI)
}

/// The handles drawn as squares: those that move a side or a whole line rather than a corner or an end.
fn square_handle(kind: DrawingKind, i: usize) -> bool {
    match kind {
        DrawingKind::Rect => i >= 4,
        DrawingKind::Channel => i >= 4,
        _ => false,
    }
}

fn mid(a: (f32, f32), b: (f32, f32)) -> (f32, f32) {
    ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0)
}

/// A segment carried out to the plot's edges on the sides asked for.
fn extend(a: (f32, f32), b: (f32, f32), plot: Rect, left: bool, right: bool) -> ((f32, f32), (f32, f32)) {
    let dx = b.0 - a.0;
    if dx.abs() < f32::EPSILON {
        return (a, b);
    }
    let slope = (b.1 - a.1) / dx;
    let at = |x: f32| (x, a.1 + (x - a.0) * slope);
    let (l, r) = if a.0 <= b.0 { (a, b) } else { (b, a) };
    (if left { at(plot.x) } else { l }, if right { at(plot.right()) } else { r })
}

/// A fill's slim arrow, its tip at (x, y): up from below (`s` 1) or down from above (-1), 16 pixels long.
pub(crate) fn fill_arrow(frame: &mut Frame, x: f32, y: f32, s: f32, color: Color) {
    frame.triangle((x, y), (x - 4.5, y + 7.0 * s), (x + 4.5, y + 7.0 * s), color);
    frame.smooth_line(x, y + 6.0 * s, x, y + 16.0 * s, 1.5, color);
}

/// Where a drawing's words go: along a line, in a box or over and under it, or beside one.
#[derive(Clone, Copy)]
enum Spot {
    Line((f32, f32), (f32, f32)),
    In(f32, f32, f32, f32),
    Beside(f32, f32, f32, f32),
}

impl Spot {
    /// The box round some points, `more` out.
    fn around(p: &[(f32, f32)], more: f32) -> Self {
        let (l, t, r, b) = p.iter().fold((f32::MAX, f32::MAX, f32::MIN, f32::MIN), |m, p| (m.0.min(p.0), m.1.min(p.1), m.2.max(p.0), m.3.max(p.1)));
        Self::In(l - more, t - more, r + more, b + more)
    }

    /// The point words `wide` pixels across are set at, and by which side of theirs.
    fn place(self, h: u8, v: u8, wide: f32) -> (f32, f32, Align, Baseline) {
        let side = [Align::Left, Align::Center, Align::Right];
        let k = f32::from(h.min(2)) / 2.0;
        let align = side[usize::from(h.min(2))];
        match self {
            Self::Line(a, b) => {
                let (p, q) = if a.0 <= b.0 { (a, b) } else { (b, a) };
                let (dx, dy) = (q.0 - p.0, q.1 - p.1);
                // Off the ends a little, where the line is long enough.
                let pad = 6.0f32.min(dx / 2.0) * (1.0 - 2.0 * k);
                let at = (p.0 + dx * k + pad, p.1 + dy * k);
                if dy.abs() > dx {
                    // A steep one has them beside it: over it is its left where it rises, its right where it falls.
                    return match (v, (v == 0) == (dy < 0.0)) {
                        (1, _) => (at.0, at.1, Align::Center, Baseline::Middle),
                        (_, true) => (p.0 + dx * k - 6.0, at.1, Align::Right, Baseline::Middle),
                        _ => (p.0 + dx * k + 6.0, at.1, Align::Left, Baseline::Middle),
                    };
                }
                // Clear of the line from their one end to their other.
                let slope = if dx > 0.0 { dy / dx } else { 0.0 };
                let y = p.1 + slope * (at.0 + wide * (0.5 - k) - p.0);
                let off = 3.0 + slope.abs() * wide / 2.0;
                match v {
                    1 => (at.0, y, align, Baseline::Middle),
                    2 => (at.0, y + off, align, Baseline::Top),
                    _ => (at.0, y - off, align, Baseline::Bottom),
                }
            }
            Self::In(l, t, r, b) | Self::Beside(l, t, r, b) => {
                let (y, base) = match v {
                    0 => (t - 4.0, Baseline::Bottom),
                    1 => ((t + b) / 2.0, Baseline::Middle),
                    2 => (b + 4.0, Baseline::Top),
                    _ => (t + 3.0, Baseline::Top),
                };
                let (x, room) = (l + (r - l) * k, 4.0 - 8.0 * k);
                match self {
                    Self::Beside(..) => (x - room, y, side[2 - usize::from(h.min(2))], base),
                    _ => (x + room, y, align, base),
                }
            }
        }
    }
}

/// Whether words so wide and tall have room inside a shape on screen. A kind with no inside has room for any.
fn fits(kind: DrawingKind, p: &[(f32, f32)], at: Spot, wide: f32, tall: f32) -> bool {
    let Spot::In(l, t, r, b) = at else { return true };
    if matches!(kind, DrawingKind::Rect | DrawingKind::Polyline) {
        return wide + 8.0 <= r - l && tall <= b - t;
    }
    let Some((pts, true)) = outline(kind, p) else { return true };
    // About the middle of its box, where words in one of these sit: none of their corners out of it.
    (0..4u8).all(|i| inside_convex(&pts, ((l + r + if i & 1 > 0 { wide } else { -wide }) / 2.0, (t + b + if i > 1 { tall } else { -tall }) / 2.0)))
}

/// How wide words are at a size, by their longest line; and how many lines there are of them.
#[inline(never)]
fn extent(text: &str, size: f32) -> (f32, f32) {
    let (mut most, mut rows) = (0, 0.0);
    for line in text.lines() {
        most = letters(line).max(most);
        rows += 1.0;
    }
    (most as f32 * size * 0.6, rows)
}

/// Where a block of words with its left at `x` is set from for its lines to stand against its left, middle or right.
fn block(x: f32, text: &str, size: f32, h: u8) -> (f32, Align) {
    let (wide, _) = extent(text, size);
    match h {
        1 => (x + wide / 2.0, Align::Center),
        2 => (x + wide, Align::Right),
        _ => (x, Align::Left),
    }
}

/// A drawing's words, a line under another, in its bold, italic or underline.
#[allow(clippy::too_many_arguments)]
fn say(frame: &mut Frame, style: &DrawingStyle, at: (f32, f32), text: &str, color: Color, align: Align, base: Baseline, size: f32, bg: Option<Color>, plot: Rect) {
    // The first line is higher by all of the others over its foot, or half of them about its middle.
    let up = (extent(text, size).1.max(1.0) - 1.0) * 0.5 * f32::from(base as u8);
    for (i, line) in text.lines().enumerate() {
        frame.text(at.0, at.1 + (i as f32 - up) * (size + 4.0), line, color, align, base, size, bg, Some(plot));
        if let Some(t) = frame.texts.last_mut() {
            t.face = style.text_face;
        }
    }
}

/// How large an arrow marker's head is beside its length, before its width is counted, and the most it is in pixels.
const MARKER_HEAD: (f32, f32) = (0.22, 110.0);

/// An arrow marker from `a` to its tip `b`: thin at its start and widening to the head, which grows with its length,
/// its barbs swept back. Round from the start's one side: start, neck, barb, then the other side's back.
fn marker(a: (f32, f32), b: (f32, f32), width: Option<f32>) -> Option<[(f32, f32); 6]> {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len = dx.hypot(dy);
    if len <= 1.0 {
        return None;
    }
    let width = width.unwrap_or(1.5);
    let head = ((len * MARKER_HEAD.0).min(MARKER_HEAD.1) * (0.7 + width * 0.2)).max(10.0 + width * 2.0).min(len * 0.6);
    let (ux, uy) = (dx / len, dy / len);
    let at = |back: f32, side: f32| (b.0 - ux * back - uy * side, b.1 - uy * back + ux * side);
    let (neck, barb) = ((head * 0.91, head * 0.33), (head, head * 0.62));
    Some([at(len, 0.5), at(neck.0, neck.1), at(barb.0, barb.1), at(barb.0, -barb.1), at(neck.0, -neck.1), at(len, -0.5)])
}

fn stroke(frame: &mut Frame, a: (f32, f32), b: (f32, f32), width: f32, color: Color, dash: Dash) {
    match dash {
        Dash::Dashed => frame.smooth_dashed_line(a.0, a.1, b.0, b.1, width, color, 6.0, 4.0),
        Dash::Dotted => frame.smooth_dashed_line(a.0, a.1, b.0, b.1, width, color, width.max(1.5), 3.0),
        Dash::Solid if a.1 == b.1 => frame.hline(a.0, b.0, a.1, width, color),
        Dash::Solid => frame.smooth_line(a.0, a.1, b.0, b.1, width, color),
    }
}

/// A line through many points, in its dash.
fn trace(frame: &mut Frame, points: &[(f32, f32)], width: f32, color: Color, dash: Dash) {
    match dash {
        Dash::Solid => frame.polyline(points, width, color),
        Dash::Dashed => frame.dashed_polyline(points, width, color, 6.0, 4.0),
        Dash::Dotted => frame.dashed_polyline(points, width, color, width.max(1.5), 3.0),
    }
}

/// A profile's lines as it has them, with the colour each falls back to: the
/// POC, the value area's high, its low. `(spec, price, y, colour)`.
fn profile_lines(d: &Placed<'_>, pr: &Profile, color: Color) -> [(LineSpec, f64, f32, Color); 3] {
    let p = &d.shape.style.profile;
    let (vah, val) = (pr.rows.get(pr.va.1).map_or(0.0, |r| r.0), pr.rows.get(pr.va.0).map_or(0.0, |r| r.1));
    [(p.poc, pr.levels[0], pr.mid(pr.poc), color), (p.vah, pr.levels[1], vah, color.with_alpha(170)), (p.val, pr.levels[2], val, color.with_alpha(170))]
}

/// What a profile puts on the price scale: the price and colour of each of its lines drawn.
pub fn profile_tags(d: &Placed<'_>, theme: &Theme) -> Vec<(f64, Color)> {
    let Some(pr) = &d.profile else { return Vec::new() };
    let style = &d.shape.style;
    if !style.profile.scale_labels.unwrap_or(d.shape.kind == DrawingKind::AnchoredProfile) || style.pane.is_some() {
        return Vec::new();
    }
    let color = style.color.unwrap_or(theme.drawing);
    profile_lines(d, pr, color).into_iter().filter(|l| l.0.on).map(|(spec, price, _, c)| (price, spec.color.unwrap_or(c))).collect()
}

/// A volume profile: its box, its rows from the box's left or right edge
/// (buying and selling side by side, together, or one less the other), the
/// value area's rows the stronger, then its lines.
fn paint_profile(frame: &mut Frame, d: &Placed<'_>, plot: Rect, theme: &Theme, color: Color, font: f32) {
    let Some(pr) = &d.profile else { return };
    let p = &d.shape.style.profile;
    let (x0, x1, top, bottom) = (pr.x0, pr.x1, pr.top(), pr.bottom());
    let box_color = p.box_color.unwrap_or(color.with_alpha(14));
    if box_color.a > 0 {
        frame.rect(x0, top, x1 - x0, bottom - top, box_color);
    }
    if d.selected || d.hovered || d.draft {
        for (a, b) in [((x0, top), (x1, top)), ((x1, top), (x1, bottom)), ((x1, bottom), (x0, bottom)), ((x0, bottom), (x0, top))] {
            stroke(frame, a, b, 1.0, color.with_alpha(120), Dash::Dotted);
        }
    }
    let anchored = d.shape.kind == DrawingKind::AnchoredProfile;
    let right = p.right.unwrap_or(anchored);
    // An anchored profile runs to now: its rows stand against the price scale, in the room past the
    // newest bar, not over the bars it counts.
    let edge = if anchored && right { plot.right() } else { x1 };
    if p.bars {
        let reach = (x1 - x0) * p.width;
        let delta = p.volume == ProfileVolume::Delta;
        let most = pr.rows.iter().map(|r| if delta { (r.2 - r.3).abs() } else { r.2 + r.3 }).fold(0.0, f64::max);
        let (up, down) = (p.up.unwrap_or(theme.study_up.with_alpha(90)), p.down.unwrap_or(theme.study_down.with_alpha(90)));
        let (va_up, va_down) = (p.va_up.unwrap_or(theme.study_up.with_alpha(190)), p.va_down.unwrap_or(theme.study_down.with_alpha(190)));
        let size = font.min(11.0);
        for (i, &(t, b, buy, sell)) in pr.rows.iter().enumerate().filter(|_| most > 0.0) {
            let (cu, cd) = if i >= pr.va.0 && i <= pr.va.1 { (va_up, va_down) } else { (up, down) };
            // A pixel between rows while there is room for one, so each stands apart.
            let h = (b - t - if b - t > 3.0 { 1.0 } else { 0.0 }).max(1.0);
            let len = |v: f64| (v / most) as f32 * reach;
            let (parts, figure) = match p.volume {
                ProfileVolume::UpDown => ([(len(buy), cu), (len(sell), cd)], buy + sell),
                ProfileVolume::Total => ([(len(buy + sell), cu), (0.0, cd)], buy + sell),
                ProfileVolume::Delta => ([(len((buy - sell).abs()), if buy >= sell { cu } else { cd }), (0.0, cd)], buy - sell),
            };
            let mut at = 0.0;
            for (w, c) in parts.into_iter().filter(|(w, _)| *w > 0.0) {
                frame.rect(if right { edge - at - w } else { x0 + at }, t, w, h, c);
                at += w;
            }
            if p.values && b - t >= size {
                let text = format_compact(figure);
                let tone = p.values_color.unwrap_or(theme.text);
                if right {
                    frame.text(edge - at - 3.0, (t + b) / 2.0, text, tone, Align::Right, Baseline::Middle, size, None, Some(plot));
                } else {
                    frame.text(x0 + at + 3.0, (t + b) / 2.0, text, tone, Align::Left, Baseline::Middle, size, None, Some(plot));
                }
            }
        }
    }
    let end = if anchored || d.shape.style.extend_right.unwrap_or(false) { plot.right() } else { x1 };
    for (spec, _, y, c) in profile_lines(d, pr, color).into_iter().filter(|l| l.0.on) {
        stroke(frame, (x0, y), (end, y), spec.width, spec.color.unwrap_or(c), spec.dash);
    }
    // As they stood bar by bar: steps, each level held until the next bar moves it.
    let steps = |pick: &dyn Fn(&(f32, f32, f32, f32)) -> f32| {
        let mut out: Vec<(f32, f32)> = Vec::with_capacity(pr.developing.len() * 2);
        for q in &pr.developing {
            if let Some(&(_, y)) = out.last() {
                out.push((q.0, y));
            }
            out.push((q.0, pick(q)));
        }
        out
    };
    if p.dev_poc.on {
        trace(frame, &steps(&|q| q.1), p.dev_poc.width, p.dev_poc.color.unwrap_or(color.with_alpha(160)), p.dev_poc.dash);
    }
    if p.dev_va.on {
        let c = p.dev_va.color.unwrap_or(color.with_alpha(160));
        trace(frame, &steps(&|q| q.2), p.dev_va.width, c, p.dev_va.dash);
        trace(frame, &steps(&|q| q.3), p.dev_va.width, c, p.dev_va.dash);
    }
}

fn arrow(frame: &mut Frame, from: (f32, f32), tip: (f32, f32), width: f32, color: Color) {
    let (dx, dy) = (tip.0 - from.0, tip.1 - from.1);
    let len = dx.hypot(dy);
    if len < 1.0 {
        return;
    }
    let (ux, uy) = (dx / len, dy / len);
    let size = 7.0 + width * 1.5;
    let back = (tip.0 - ux * size, tip.1 - uy * size);
    frame.smooth_line(tip.0, tip.1, back.0 - uy * size * 0.5, back.1 + ux * size * 0.5, width, color);
    frame.smooth_line(tip.0, tip.1, back.0 + uy * size * 0.5, back.1 - ux * size * 0.5, width, color);
}

fn pct(from: f64, to: f64) -> f64 {
    if from == 0.0 {
        0.0
    } else {
        (to - from) / from * 100.0
    }
}

fn qty_text(qty: f64, decimals: Option<usize>) -> String {
    match decimals {
        Some(d) => fixed(qty, d),
        None => significant(qty),
    }
}

/// A trading line's tag (`compact`, on a level): its height, its box's left edge and its width, or None for no tag.
#[inline(never)]
pub fn tag_box(d: &Placed<'_>, theme: &Theme) -> Option<(f32, f32, f32)> {
    let style = &d.shape.style;
    if !(style.compact && d.shape.kind == DrawingKind::Horizontal) {
        return None;
    }
    if d.tag_hidden {
        return None;
    }
    let text = d.tag_text.as_ref().or(d.shape.label.as_ref()).filter(|t| !t.is_empty())?;
    let (h, w) = tag_size(style, theme, letters(&text));
    let (left, right) = span(style.part, d.plot);
    Some((h, if style.flip { right - 12.0 - w } else { left + 12.0 }, w))
}

/// What a trading line's tag covers, its point included.
pub fn tag_rect(d: &Placed<'_>, theme: &Theme) -> Option<Rect> {
    let (h, x, w) = tag_box(d, theme)?;
    let y = d.tag_y.unwrap_or(d.points.first()?.1);
    Some(Rect { x: if d.shape.style.flip { x - h / 2.0 } else { x }, y: y - h / 2.0, w: w + h / 2.0, h })
}

/// A tag's height and width for words of `chars` characters.
pub fn tag_size(style: &DrawingStyle, theme: &Theme, chars: usize) -> (f32, f32) {
    let font = style.text_size.unwrap_or(theme.font_px - 1.0) + 1.0;
    let pad = if style.faint { 5.0 } else { 7.0 };
    (font + if style.faint { 5.0 } else { 8.0 }, chars as f32 * font * 0.6 + pad * 2.0)
}

/// By group (pane, then where they stand), then by line.
#[inline(never)]
fn sort_tags(tags: &mut [[f32; 6]]) {
    tradoor_core::sort::insertion_sort_by(tags, |a, b| a[1] < b[1] || (a[1] == b[1] && (a[2] < b[2] || (a[2] == b[2] && a[3] < b[3]))));
}

/// Tags of one name too crowded to stand apart, made one: within a group (`stack_tags`'s), sorted by line,
/// a run of three or more neighbours of the same `key` (0: never merged) closer than a tag's height whose
/// stack would reach more than three tags past their lines. The run's first tag stays, at its lines' middle;
/// the others leave `tags`. Each run comes back as (its drawings, top line, foot line).
#[inline(never)]
pub fn merge_tags(tags: &mut Vec<[f32; 6]>, keys: &[u32], gap: f32) -> Vec<(Vec<usize>, f32, f32)> {
    sort_tags(tags);
    let key = |k: usize| keys.get(k).copied().unwrap_or(0);
    let slot = tags.iter().fold(0.0, |m, x| if x[4] > m { x[4] } else { m }) + gap;
    let mut runs = Vec::new();
    let (mut keep, mut i) = (Vec::with_capacity(tags.len()), 0);
    while i < tags.len() {
        let k = key(tags[i][0] as usize);
        let mut end = i + 1;
        while k != 0 && end < tags.len() && tags[end][1] == tags[i][1] && tags[end][2] == tags[i][2] && key(tags[end][0] as usize) == k && tags[end][3] - tags[end - 1][3] < slot {
            end += 1;
        }
        let (n, top, foot) = (end - i, tags[i][3], tags[end - 1][3]);
        if n >= 3 && (n - 1) as f32 * slot > foot - top + 3.0 * slot {
            let mut lead = tags[i];
            lead[3] = (top + foot) / 2.0;
            keep.push(lead);
            runs.push((tags[i..end].iter().map(|x| x[0] as usize).collect(), top, foot));
        } else {
            keep.extend_from_slice(&tags[i..end]);
        }
        i = end;
    }
    *tags = keep;
    runs
}

/// Tags one over another, as near their own lines as they can be. Each tag is `[drawing, group's top, group's
/// left, middle, height, group's foot]`: a group is the tags of one pane starting at one place. Its tags get a
/// middle with a `gap` between neighbours, a run that would overlap kept centred on the lines it stands for,
/// inside the pane where it is tall enough. They come back sorted, by group and then middle.
#[inline(never)]
pub fn stack_tags(tags: &mut [[f32; 6]], gap: f32) {
    sort_tags(tags);
    let mut i = 0;
    while i < tags.len() {
        let mut end = i + 1;
        while end < tags.len() && tags[end][1] == tags[i][1] && tags[end][2] == tags[i][2] {
            end += 1;
        }
        stack_group(&mut tags[i..end], gap);
        i = end;
    }
}

fn stack_group(t: &mut [[f32; 6]], gap: f32) {
    // One slot a tag, the tallest's: a run of n is centred on its lines' mean, (n − 1) slots from its first to its last.
    let slot = t.iter().fold(0.0, |m, x| if x[4] > m { x[4] } else { m }) + gap;
    let half = |n: usize| (n - 1) as f32 * slot / 2.0;
    // Runs of tags touching each other, (first, count, sum of their lines): each merged with the one above while they overlap.
    let mut runs: Vec<(usize, usize, f32)> = Vec::new();
    for k in 0..t.len() {
        runs.push((k, 1, t[k][3]));
        while runs.len() > 1 {
            let (_, b_n, b_sum) = runs[runs.len() - 1];
            let (first, a_n, a_sum) = runs[runs.len() - 2];
            if a_sum / a_n as f32 + half(a_n) + slot <= b_sum / b_n as f32 - half(b_n) {
                break;
            }
            runs.pop();
            let last = runs.len() - 1;
            runs[last] = (first, a_n + b_n, a_sum + b_sum);
        }
    }
    let (top, bottom) = (t[0][1] + slot / 2.0, t[0][5] - slot / 2.0);
    for (first, n, sum) in runs {
        let mut y = sum / n as f32 - half(n);
        // A stack kept in its pane where the pane is tall enough; a tag alone stays by its line.
        if n > 1 && half(n) * 2.0 <= bottom - top {
            y = y.within(top, bottom - half(n) * 2.0);
        }
        for x in &mut t[first..first + n] {
            x[3] = y;
            y += slot;
        }
    }
}

pub fn paint(frame: &mut Frame, d: &Placed<'_>, plot: Rect, theme: &Theme) {
    let Some(&a) = d.points.first() else { return };
    let style = &d.shape.style;
    let kind = d.shape.kind;
    let base = style.color.unwrap_or(theme.drawing);
    let color = if d.selected && style.color.is_none() { theme.drawing_selected } else { base };
    let width = style.width.unwrap_or(1.5) + if d.selected { 0.5 } else { 0.0 };
    let dash = if d.draft && style.dash == Dash::Solid { Dash::Dashed } else { style.dash };
    let font = style.text_size.unwrap_or(theme.font_px - 1.0);
    let text_color = style.text_color.unwrap_or(color);
    let fill = if style.fill_on.unwrap_or(true) { Some(style.fill.unwrap_or(base.with_alpha(26))) } else { None };
    let prices: Vec<f64> = d.shape.points.iter().map(|p| p.price).collect();
    let fp = |v: f64| if d.billions { format_billions(v, 0.0) } else { format_price(v, Some(d.precision)) };
    let label = |frame: &mut Frame, x: f32, y: f32, text: &str, align: Align, baseline: Baseline| {
        say(frame, style, (x, y), text, text_color, align, baseline, font, style.text_bg, plot);
    };
    // Its words where its settings have them, or `h` and `v`, where its kind does.
    let words = |frame: &mut Frame, at: Spot, h: u8, v: u8| {
        if let Some(text) = d.shape.label.as_ref().filter(|t| !t.is_empty()) {
            let (wide, rows) = extent(text, font);
            let v = style.text_v.unwrap_or(v);
            // In a shape smaller than they are they are not shown, but while they are typed.
            if !style.typing && matches!(v, 1 | 3) && !fits(kind, &d.points, at, wide, rows * (font + 4.0)) {
                return;
            }
            let (x, y, align, base) = at.place(style.text_h.unwrap_or(h), v, wide);
            // On a line, the line is not read through them.
            let bg = style.text_bg.or((v == 1 && matches!(at, Spot::Line(..))).then_some(theme.background));
            say(frame, style, (x, y), text, text_color, align, base, font, bg, plot);
        }
    };
    let (b, c) = (d.points.get(1).copied(), d.points.get(2).copied());
    let (ext_left, ext_right) = style.extends(kind);

    match (kind, b, c) {
        (DrawingKind::Path | DrawingKind::Brush, _, _) => {
            let w = if kind == DrawingKind::Brush { width + 0.5 } else { width };
            if kind == DrawingKind::Brush && dash == Dash::Solid {
                // Solid while it is drawn too: a dashed brush stroke reads as broken.
                frame.ribbon(&d.points, w, color);
            } else if d.draft || dash != Dash::Solid {
                for pair in d.points.windows(2) {
                    stroke(frame, pair[0], pair[1], w, color, dash);
                }
            } else {
                frame.polyline(&d.points, w, color);
            }
            if let (Some(pair), true) = (d.points.windows(2).last(), style.right_arrow) {
                arrow(frame, pair[0], pair[1], w, color);
            }
            words(frame, Spot::around(&d.points, 0.0), 1, 0);
        }
        // Marks at one point: an arrow at a bar, a flag, a pin, a price's tag.
        (DrawingKind::MarkUp | DrawingKind::MarkDown | DrawingKind::Flag | DrawingKind::Pin | DrawingKind::PriceLabel, _, _) => {
            let (x, y) = a;
            match kind {
                // A fill's arrow at its bar: slim, a fine stem under a small head, out of the candles' way.
                DrawingKind::MarkUp | DrawingKind::MarkDown if style.at_bar => {
                    let c = style.color.unwrap_or(if kind == DrawingKind::MarkUp { theme.study_up } else { theme.study_down });
                    let up = kind == DrawingKind::MarkUp;
                    match (&d.shape.label, style.badge) {
                        // A badge: its words in a box of its colour, a little softer, pointing at its bar: under the low for a buy, over the high for a sell.
                        (Some(text), true) => {
                            // A shield: a box, then a point the box's width toward the bar; its words in the box.
                            let (s, h) = (if up { 1.0 } else { -1.0 }, font + 4.0);
                            let w = letters(&text) as f32 * font * 0.62 + 8.0;
                            let (edge, top) = (y + 5.0 * s, if up { y + 5.0 } else { y - 5.0 - h });
                            frame.rect(x - w / 2.0, top, w, h, c);
                            frame.triangle((x - w / 2.0, edge), (x + w / 2.0, edge), (x, y), c);
                            frame.text(x, top + h / 2.0, text.clone(), style.text_color.unwrap_or(c.contrast_text()), Align::Center, Baseline::Middle, font, None, Some(plot));
                            if let Some(t) = frame.texts.last_mut() {
                                t.face = 1;
                            }
                        }
                        _ if style.tri => {
                            let s = if up { 1.0 } else { -1.0 };
                            frame.triangle((x, y + 2.0 * s), (x - 6.5, y + 12.0 * s), (x + 6.5, y + 12.0 * s), c);
                        }
                        _ => {
                            fill_arrow(frame, x, y, if up { 1.0 } else { -1.0 }, c);
                        }
                    }
                }
                DrawingKind::MarkUp | DrawingKind::MarkDown => {
                    let c = style.color.unwrap_or(if kind == DrawingKind::MarkUp { theme.study_up } else { theme.study_down });
                    let s = if kind == DrawingKind::MarkUp { 1.0 } else { -1.0 };
                    frame.triangle((x, y), (x - 8.0, y + 10.0 * s), (x + 8.0, y + 10.0 * s), c);
                    frame.rect(x - 3.0, if s > 0.0 { y + 10.0 } else { y - 22.0 }, 6.0, 12.0, c);
                }
                DrawingKind::Flag => {
                    stroke(frame, (x, y), (x, y - 26.0), 1.5, color, Dash::Solid);
                    frame.triangle((x, y - 26.0), (x + 16.0, y - 21.0), (x, y - 16.0), color);
                }
                DrawingKind::Pin => {
                    frame.triangle((x - 5.5, y - 13.0), (x + 5.5, y - 13.0), (x, y), color);
                    frame.circle(x, y - 16.0, 7.0, color);
                    frame.circle(x, y - 16.0, 2.5, theme.background);
                }
                _ => {
                    frame.triangle((x - 5.0, y - 9.0), (x + 5.0, y - 9.0), (x, y - 2.0), color);
                    frame.text(x, y - 9.0, fp(prices[0]), color.contrast_text(), Align::Center, Baseline::Bottom, font, Some(color), Some(plot));
                }
            }
            if !style.at_bar {
                let half = if kind == DrawingKind::PriceLabel { 4.0 + letters(&fp(prices[0])) as f32 * font * 0.3 } else { 8.0 };
                words(frame, Spot::Beside(x - half, y - 26.0, x + half, y - 6.0), 2, 1);
            }
        }
        // A level, a time, or both through one point.
        (DrawingKind::Horizontal | DrawingKind::Cross | DrawingKind::Vertical, _, _) => {
            // A level over part of the plot: its line and words there only.
            let (left, right) = if kind == DrawingKind::Horizontal { span(style.part, plot) } else { (plot.x, plot.right()) };
            // A position's line (compact) starts at its box: a tag centred on the line, pointed at its right end.
            let tip = if d.tag_hidden { d.line_from } else { None }.or_else(|| tag_box(d, theme).map(|(h, x0, w)| {
                let text = d.tag_text.clone().or_else(|| d.shape.label.clone()).unwrap_or_default();
                // A size up from the chart's other words: the tag is read at a glance.
                let font = font + 1.0;
                let (bg, ink) = if style.faint { (color.faded(56), style.text_color.unwrap_or(color)) } else { (style.text_bg.unwrap_or(color), text_color) };
                // Its middle: on the line, or stacked clear of the tags beside it (`tag_y`).
                let ty = d.tag_y.unwrap_or(a.1);
                let top = ty - h / 2.0;
                if style.faint {
                    // Over the chart's own colour first: what is under it (a ribbon, candles) does not show through.
                    frame.rect(x0, top, w, h, theme.background);
                    let under = if style.flip { (x0, top, x0 - h / 2.0) } else { (x0 + w, top, x0 + w + h / 2.0) };
                    frame.triangle((under.0, under.1), (under.2, ty), (under.0, under.1 + h), theme.background);
                }
                frame.rect(x0, top, w, h, bg);
                // Centred in its box: the font drawn may be narrower than the 0.6 a character the box allows.
                // A canvas's middle is its em box's, which sets capitals and figures about 0.09 of the size
                // high (measured at 10 to 13 px): set that much lower, they sit in the box's middle.
                // The words bring the box with them, over any words already there (a note's, a fill's letter).
                frame.text(x0 + w / 2.0, ty + font * 0.09, text, ink, Align::Center, Baseline::Middle, font, Some(bg.over(theme.background)), Some(plot));
                if let Some(t) = frame.texts.last_mut() {
                    t.face = 1;
                }
                let point = if style.flip {
                    frame.triangle((x0, top), (x0 - h / 2.0, ty), (x0, top + h), bg);
                    x0 - h / 2.0
                } else {
                    frame.triangle((x0 + w, top), (x0 + w + h / 2.0, ty), (x0 + w, top + h), bg);
                    x0 + w + h / 2.0
                };
                // A merged tag: a bend to its bracket's middle, the bracket over the lines it stands for.
                if let Some((y0, y1, bx)) = d.bracket {
                    let (run, dy) = (bx - point, (y0 + y1) / 2.0 - ty);
                    let bend: Vec<(f32, f32)> = (0..=10).map(|k| k as f32 / 10.0).map(|t| (point + run * t, ty + dy * t * t * (3.0 - 2.0 * t))).collect();
                    frame.polyline(&bend, 1.0, color);
                    frame.line(bx, y0, bx, y1, 1.0, color);
                    return bx;
                }
                // Moved off its line: a bend from its point back to the line, which goes on from there at its price.
                let dy = a.1 - ty;
                if dy.abs() < 0.5 {
                    return point;
                }
                let run = (dy.abs() * 1.2).within(14.0, 36.0) * if style.flip { -1.0 } else { 1.0 };
                // Smoothstep: flat where it leaves the tag and where it meets the line.
                let bend: Vec<(f32, f32)> = (0..=10).map(|k| k as f32 / 10.0).map(|t| (point + run * t, ty + dy * t * t * (3.0 - 2.0 * t))).collect();
                frame.polyline(&bend, 1.0, color);
                point + run
            }));
            if kind != DrawingKind::Vertical {
                let (from, to) = match tip {
                    Some(x) if style.flip => (left, x),
                    Some(x) => (x, right),
                    None => (left, right),
                };
                stroke(frame, (from, a.1), (to, a.1), width, color, dash);
            }
            if kind != DrawingKind::Horizontal {
                stroke(frame, (a.0, plot.y), (a.0, plot.bottom()), width, color, dash);
            }
            if style.label_right && kind == DrawingKind::Horizontal {
                // A trading line's name at its right end, by the price axis; its price is a tag on the axis.
                if let Some(text) = d.shape.label.as_ref().filter(|t| !t.is_empty()) {
                    if style.label_left {
                        label(frame, left + 6.0, a.1 - 3.0, text, Align::Left, Baseline::Bottom);
                    } else {
                        label(frame, right - 6.0, a.1 - 3.0, text, Align::Right, Baseline::Bottom);
                    }
                }
            } else {
                if kind == DrawingKind::Vertical {
                    // Beside it, within the pane's top and foot.
                    words(frame, Spot::Beside(a.0, plot.y + font + 8.0, a.0, plot.bottom() - font - 8.0), 2, 0);
                } else if !(style.compact && kind == DrawingKind::Horizontal) {
                    // A position's label (compact) sits in a box of its own. Short of the price at its right end.
                    let end = if style.price_labels { letters(&fp(prices[0])) as f32 * font * 0.6 + 6.0 } else { 0.0 };
                    words(frame, Spot::Line((left, a.1), (right - end, a.1)), 0, 0);
                }
                // A compact level (a position's) has its price as a tag on the axis instead.
                if style.price_labels && !style.compact {
                    frame.text(right - 4.0, a.1 - 2.0, fp(prices[0]), text_color, Align::Right, Baseline::Bottom, font, None, Some(plot));
                }
            }
        }
        (DrawingKind::Ray, _, _) => {
            stroke(frame, a, (plot.right(), a.1), width, color, dash);
            words(frame, Spot::Line(a, (plot.right(), a.1)), 0, 0);
            if style.price_labels {
                frame.text(a.0 + 6.0, a.1 + 2.0, fp(prices[0]), text_color, Align::Left, Baseline::Top, font, None, Some(plot));
            }
        }
        (DrawingKind::Circle, _, _) => {
            if let Some(fill) = fill {
                frame.circle(a.0, a.1, CIRCLE_PX, fill);
            }
            frame.ring(a.0, a.1, CIRCLE_PX, width, color);
            words(frame, Spot::around(&[a], CIRCLE_PX), 1, 1);
        }
        (DrawingKind::Text, _, _) => {
            if d.selected || d.draft {
                frame.vline(a.0, a.1 - 4.0, a.1 + 4.0, width, color);
            }
            let text = d.shape.label.clone().unwrap_or_default();
            let size = style.text_size.unwrap_or(theme.font_px + 1.0);
            // Its lines against its left side, its middle or its right: the whole stays where it was put.
            let (x, align) = block(a.0 + 6.0, &text, size, style.text_h.unwrap_or(0));
            say(frame, style, (x, a.1 - 2.0), &text, style.text_color.unwrap_or(color), align, Baseline::Bottom, size, style.text_bg, plot);
        }
        (DrawingKind::Rect, Some(b), _) => {
            if let Some(fill) = fill {
                frame.rect(a.0.min(b.0), a.1.min(b.1), (b.0 - a.0).abs(), (b.1 - a.1).abs(), fill);
            }
            let (l, r, t, btm) = (a.0.min(b.0), a.0.max(b.0), a.1.min(b.1), a.1.max(b.1));
            let (l2, r2) = (if ext_left { plot.x } else { l }, if ext_right { plot.right() } else { r });
            stroke(frame, (l2, t), (r2, t), width, color, dash);
            stroke(frame, (l2, btm), (r2, btm), width, color, dash);
            stroke(frame, (l, t), (l, btm), width, color, dash);
            stroke(frame, (r, t), (r, btm), width, color, dash);
            if style.middle {
                stroke(frame, (l2, (t + btm) / 2.0), (r2, (t + btm) / 2.0), width.min(1.0), color, Dash::Dashed);
            }
            words(frame, Spot::In(l, t, r, btm), 0, 3);
        }
        (DrawingKind::Fib | DrawingKind::FibExt, Some(b), _) => {
            let o = if kind == DrawingKind::FibExt { c.unwrap_or(a) } else { a };
            let fib = style.fib;
            let (left, right) = (a.0.min(b.0).min(o.0), a.0.max(b.0).max(o.0));
            let (x0, x1) = (if ext_left { plot.x } else { left }, if ext_right { plot.right() } else { right });
            let on = d.fib_levels();
            if let Some(fill) = fill.filter(|_| style.fill_on == Some(true)) {
                for pair in on.windows(2) {
                    let (y0, y1) = (pair[0].1, pair[1].1);
                    frame.rect(x0, y0.min(y1), x1 - x0, (y1 - y0).abs(), pair[0].0.color.unwrap_or(fill).with_alpha(fill.a));
                }
            }
            if fib.trend && !d.draft {
                let tc = if style.color.is_some() { color } else { color.with_alpha(110) };
                stroke(frame, a, b, fib.trend_width, tc, fib.trend_dash);
                if kind == DrawingKind::FibExt {
                    stroke(frame, b, o, fib.trend_width, tc, fib.trend_dash);
                }
            }
            let across = |h: u8| match h {
                1 => ((x0 + x1) / 2.0, Align::Center),
                2 => (x1 - 4.0, Align::Right),
                _ => (x0 + 4.0, Align::Left),
            };
            let (lx, lalign) = across(fib.label_h);
            let (dy, lbase) = match fib.label_v {
                1 => (0.0, Baseline::Middle),
                2 => (2.0, Baseline::Top),
                _ => (-2.0, Baseline::Bottom),
            };
            let labels = style.level_labels.unwrap_or(true);
            for (level, y, price) in &on {
                let c = level.color.unwrap_or(if level.value == 0.0 || level.value == 1.0 { color } else { color.with_alpha(180) });
                stroke(frame, (x0, *y), (x1, *y), width, c, if d.draft { Dash::Dashed } else { level.dash });
                if !labels || !(fib.ratios || fib.prices) {
                    continue;
                }
                let mut text = String::new();
                if fib.ratios {
                    text = trim_level(if fib.percent { level.value * 100.0 } else { level.value });
                    if fib.percent {
                        text.push('%');
                    }
                }
                if fib.prices {
                    let p = fp(*price);
                    if text.is_empty() {
                        text = p;
                    } else {
                        text.push_str("  (");
                        text.push_str(&p);
                        text.push(')');
                    }
                }
                frame.text(lx, y + dy, text, style.text_color.unwrap_or(c), lalign, lbase, font, None, Some(plot));
            }
            if let (true, Some(first), Some(last)) = (fib.text, on.first(), on.last()) {
                words(frame, Spot::In(x0, first.1.min(last.1), x1, first.1.max(last.1)), 1, 1);
            }
        }
        (k, Some(_), _) if k.is_pattern() => {
            paint_pattern(frame, d, plot, color, width, dash, fill, font);
            words(frame, Spot::around(&d.points, font + 8.0), 1, 0);
        }
        (DrawingKind::Measure, Some(b), _) => {
            let up = prices[1] >= prices[0];
            let tone = style.color.unwrap_or(if up { theme.reward } else { theme.risk });
            frame.rect(a.0.min(b.0), a.1.min(b.1), (b.0 - a.0).abs(), (b.1 - a.1).abs(), style.fill.unwrap_or(tone.with_alpha(40)));
            let mid_y = (a.1 + b.1) / 2.0;
            let mid_x = (a.0 + b.0) / 2.0;
            // A price range has only its rise, a date range only its run.
            let (time, price) = (style.axis != Some(b'p'), style.axis != Some(b't'));
            if time {
                stroke(frame, (a.0, mid_y), (b.0, mid_y), 1.0, tone, Dash::Solid);
                arrow(frame, (a.0, mid_y), (b.0, mid_y), 1.0, tone);
            }
            if price {
                stroke(frame, (mid_x, a.1), (mid_x, b.1), 1.0, tone, Dash::Solid);
                arrow(frame, (mid_x, a.1), (mid_x, b.1), 1.0, tone);
            }
            let (from, to) = (prices[0], prices[1]);
            let sign = if up { "+" } else { "" };
            let bars = d.bars.abs();
            let ticks = ((to - from) / 10f64.powi(-(d.precision as i32))).round();
            let bar_text = format!("{bars} bar{}", if bars == 1 { "" } else { "s" });
            let text = match (time, price) {
                (false, _) => format!("{sign}{} ({sign}{}%) {sign}{}", fp(to - from), fixed(pct(from, to), 2), fixed(ticks, 0)),
                (_, false) => bar_text,
                _ => format!("{sign}{} ({sign}{}%) {sign}{}, {bar_text}", fp(to - from), fixed(pct(from, to), 2), fixed(ticks, 0)),
            };
            let y = if up { a.1.min(b.1) - 6.0 } else { a.1.max(b.1) + 6.0 };
            frame.text(mid_x, y, text, tone.contrast_text(), Align::Center, if up { Baseline::Bottom } else { Baseline::Top }, font, Some(tone), Some(plot));
            // Past its readout, which is on one of the two sides.
            words(frame, Spot::around(&d.points, font + 10.0), 1, 0);
        }
        (DrawingKind::Long | DrawingKind::Short, Some(_), Some(_)) => paint_position(frame, d, plot, theme, font),
        (DrawingKind::Channel, Some(b), None) => stroke(frame, a, b, width, color, dash),
        (DrawingKind::Channel, Some(_), Some(_)) => {
            let levels = style.levels_for(kind);
            let line = |f: f64| d.channel_line(f).map(|(p, q)| extend(p, q, plot, ext_left, ext_right));
            if let (Some(fill), Some((p0, q0)), Some((p1, q1))) = (fill, line(0.0), line(1.0)) {
                // Two triangles: the band between the main lines.
                frame.triangle(p0, q0, q1, fill);
                frame.triangle(p0, q1, p1, fill);
            }
            for level in levels.iter().filter(|l| l.on || l.value == 0.0 || l.value == 1.0) {
                let Some((p, q)) = line(level.value) else { continue };
                let main = level.value == 0.0 || level.value == 1.0;
                let c = level.color.unwrap_or(if main { color } else { theme.drawing_selected.with_alpha(200) });
                stroke(frame, p, q, if main { width } else { width.min(1.5) }, c, if d.draft { Dash::Dashed } else { level.dash });
            }
            if let (Some(p), Some(q)) = (line(0.0), line(1.0)) {
                // Over the upper of its two lines, under the lower, or between them.
                let (up, low) = if p.0.1 + p.1.1 < q.0.1 + q.1.1 { (p, q) } else { (q, p) };
                let (p, q) = match style.text_v {
                    Some(0) => up,
                    Some(2) => low,
                    Some(_) => (mid(p.0, q.0), mid(p.1, q.1)),
                    None => q,
                };
                words(frame, Spot::Line(p, q), 1, 0);
            }
        }
        (DrawingKind::Marker, Some(b), _) => {
            if let Some([t1, n1, h1, h2, n2, t2]) = marker(a, b, style.width) {
                for [p, q, r] in [[t1, t2, n1], [n1, t2, n2], [b, h1, n1], [b, n1, n2], [b, n2, h2]] {
                    frame.triangle(p, q, r, color);
                }
            }
            words(frame, Spot::around(&d.points, 0.0), 1, 0);
        }
        (DrawingKind::PriceNote | DrawingKind::Callout, Some(b), _) => {
            stroke(frame, a, b, width.min(1.5), color, dash);
            frame.circle(a.0, a.1, 2.5, color);
            if kind == DrawingKind::PriceNote {
                let tag = fp(prices[0]);
                let half = letters(&tag) as f32 * font * 0.3 + 4.0;
                frame.text(b.0, b.1, tag, color.contrast_text(), Align::Center, Baseline::Middle, font, Some(color), Some(plot));
                words(frame, Spot::Beside(b.0 - half, b.1 - font, b.0 + half, b.1 + font), 2, 1);
            } else if let Some(text) = &d.shape.label {
                // A line of the note each, stacked down from where the box was put.
                let (x, align) = block(b.0, text, font, style.text_h.unwrap_or(0));
                let down = (extent(text, font).1.max(1.0) - 1.0) * (font + 4.0) / 2.0;
                say(frame, style, (x, b.1 + down), text, style.text_color.unwrap_or(color.contrast_text()), align, Baseline::Middle, font, Some(style.text_bg.unwrap_or(color)), plot);
            }
        }
        (DrawingKind::AnchoredVwap, _, _) => {
            let line: Vec<(f32, f32)> = d.series.iter().map(|p| (p.0, p.1)).collect();
            let bands = style.vwap_bands();
            let edge = |j: usize| -> Vec<(f32, f32)> { line.iter().zip(&d.bands).map(|(p, b)| (p.0, b[j])).filter(|p| p.1.is_finite()).collect() };
            // The bands' backgrounds first, each over the one outside it, so the middle is the deepest.
            if let Some(fill) = fill {
                for j in (0..3).rev().filter(|j| bands.get(*j).is_some_and(|b| b.on)) {
                    frame.band(&edge(2 * j), &edge(2 * j + 1), fill);
                }
            }
            for (j, band) in bands.iter().enumerate().take(3).filter(|(_, b)| b.on) {
                for k in [2 * j, 2 * j + 1] {
                    trace(frame, &edge(k), width.min(1.5), band.color.unwrap_or(color), band.dash);
                }
            }
            trace(frame, &line, width, color, dash);
            if let Some(end) = line.last() {
                frame.text(end.0 + 4.0, end.1, "VWAP", text_color, Align::Left, Baseline::Middle, font, None, Some(plot));
            }
            // The anchor on the line itself: the VWAP of its own bar.
            let at = line.first().copied().unwrap_or(a);
            frame.circle(at.0, at.1, 3.0, color);
        }
        (DrawingKind::BarsPattern | DrawingKind::GhostFeed, Some(b), _) => {
            // The copied range marked where it was taken from; the copy, a wick and a body a bar, where it was put.
            // A ghost feed's path is shown while it is made or held.
            let (x0, x1) = (a.0.min(b.0), a.0.max(b.0));
            if kind == DrawingKind::BarsPattern {
                stroke(frame, (x0, a.1), (x1, a.1), 1.0, color.with_alpha(110), Dash::Dotted);
            } else if d.draft || d.selected {
                trace(frame, &d.points, 1.0, color, Dash::Dashed);
            }
            let body = (d.bar_px * 0.6).max(1.0);
            for pair in d.series.chunks(2) {
                if let [(x, high, low), (_, open, close)] = pair {
                    let up = close <= open;
                    let tone = if up { theme.study_up } else { theme.study_down }.with_alpha(120);
                    frame.rect(x - 0.5, *high, 1.0, (low - high).max(1.0), tone);
                    frame.rect(x - body / 2.0, open.min(*close), body, (open - close).abs().max(1.0), tone);
                }
            }
            words(frame, Spot::around(&d.points, 0.0), 1, 0);
        }
        (DrawingKind::VolumeProfile | DrawingKind::AnchoredProfile, _, _) => paint_profile(frame, d, plot, theme, color, font),
        (DrawingKind::Signpost | DrawingKind::Comment, _, _) => {
            let (x, y) = a;
            let text = d.shape.label.clone().unwrap_or_default();
            let (bg, fg) = (style.text_bg.unwrap_or(color), style.text_color.unwrap_or(color.contrast_text()));
            if kind == DrawingKind::Signpost {
                stroke(frame, (x, y), (x, y - 30.0), 1.5, color, Dash::Solid);
                frame.circle(x, y, 3.0, color);
                say(frame, style, (x, y - 30.0), &text, fg, Align::Center, Baseline::Bottom, font, Some(bg), plot);
            } else {
                frame.triangle((x, y), (x + 4.0, y - 10.0), (x + 12.0, y - 10.0), bg);
                say(frame, style, (x, y - 10.0), &text, fg, Align::Left, Baseline::Bottom, font, Some(bg), plot);
            }
        }
        (k, _, _) if k.is_made() => {
            let thin = width.min(1.5);
            runs(d, |what, ratio, line| {
                let (w, c, dash) = match what {
                    0 => (thin, color, dash),
                    2 | 5 | -1 => (width, color, dash),
                    6 => (width, color, Dash::Solid),
                    7 => (thin, color.with_alpha(170), Dash::Solid),
                    9 => (1.0, color.with_alpha(110), Dash::Dashed),
                    _ => (thin, color, Dash::Solid),
                };
                match *line {
                    _ if what == 3 || what == -1 => {
                        for q in line[1..].windows(2).filter(|_| fill.is_some()) {
                            frame.triangle(line[0], q[0], q[1], fill.unwrap_or(color));
                        }
                        if what == -1 {
                            trace(frame, &line[1..], w, c, dash);
                        }
                    }
                    // At the plot's very top it hangs under its edge.
                    [(x, y)] => {
                        let (y, base) = if y == plot.y { (y + 3.0, Baseline::Top) } else { (y - 2.0, Baseline::Bottom) };
                        frame.text(x, y, trim_level(f64::from(ratio - 10.0)), text_color, Align::Left, base, font, None, Some(plot));
                    }
                    _ if what == 8 => {}
                    [p, q] => stroke(frame, p, q, w, c, dash),
                    _ => trace(frame, line, w, c, dash),
                }
                if what == 2 {
                    words(frame, Spot::Line(line[0], line[line.len() - 1]), 1, 0);
                }
            });
        }
        (k, Some(b), _) if k.is_outline() && outline(kind, &d.points).is_some() => {
            let Some((pts, closed)) = outline(kind, &d.points) else { return };
            if let (true, Some(fill)) = (closed, fill) {
                // Every closed shape here is convex: a fan from its middle fills it.
                let m = centre(&pts);
                for i in 0..pts.len() {
                    frame.triangle(m, pts[i], pts[(i + 1) % pts.len()], fill);
                }
            }
            let mut line = pts.clone();
            if closed {
                line.push(pts[0]);
            }
            if d.draft || dash != Dash::Solid {
                for w in line.windows(2) {
                    stroke(frame, w[0], w[1], width, color, dash);
                }
            } else {
                frame.polyline(&line, width, color);
            }
            words(frame, if closed { Spot::around(&pts, 0.0) } else { Spot::Line(a, b) }, 1, 1);
        }
        (k, Some(b), _) if !k.is_sticker() => {
            // Trendline.
            let (p, q) = extend(a, b, plot, ext_left, ext_right);
            stroke(frame, p, q, width, color, dash);
            if style.left_arrow {
                arrow(frame, b, a, width, color);
            }
            if style.right_arrow {
                arrow(frame, a, b, width, color);
            }
            if style.middle {
                let m = ((a.0 + b.0) / 2.0, (a.1 + b.1) / 2.0);
                frame.circle(m.0, m.1, 3.0 + width / 2.0, color);
            }
            if style.angle && (b.0 - a.0).hypot(b.1 - a.1) > 1.0 {
                // A level line out from the first end, the side the line runs, and the angle between them.
                let side = if b.0 >= a.0 { 1.0 } else { -1.0 };
                stroke(frame, a, (a.0 + 48.0 * side, a.1), width.min(1.0), color, Dash::Dashed);
                let deg = angle_degrees(a.1 - b.1, (b.0 - a.0) * side);
                let at = (a.0 + 54.0 * side, a.1 + if deg >= 0.0 { -2.0 } else { 2.0 });
                frame.text(at.0, at.1, format!("{}°", fixed(f64::from(deg), 1)), text_color, if side > 0.0 { Align::Left } else { Align::Right }, if deg >= 0.0 { Baseline::Bottom } else { Baseline::Top }, font, None, Some(plot));
            }
            if style.price_labels {
                for (i, pt) in [a, b].iter().enumerate() {
                    let above = pt.1 <= [a, b][1 - i].1;
                    frame.text(pt.0, pt.1 + if above { -6.0 } else { 6.0 }, fp(prices[i]), color.contrast_text(), Align::Center, if above { Baseline::Bottom } else { Baseline::Top }, font, Some(color), Some(plot));
                }
            }
            words(frame, Spot::Line(a, b), 1, 0);
            if style.stats && !d.draft {
                let (from, to) = (prices[0], prices[1]);
                let sign = if to >= from { "+" } else { "" };
                let bars = d.bars.abs();
                let text = format!("{sign}{} ({sign}{}%), {bars} bar{}", fp(to - from), fixed(pct(from, to), 2), if bars == 1 { "" } else { "s" });
                let right = if b.0 >= a.0 { b } else { a };
                frame.text(right.0 + 8.0, right.1, text, text_color, Align::Left, Baseline::Middle, font, Some(theme.background.with_alpha(210)), Some(plot));
            }
        }
        _ => {}
    }
}

/// The dots a selected drawing is held by.
pub fn paint_handles(frame: &mut Frame, d: &Placed<'_>, theme: &Theme) {
    // The order system's lines (named at the right, or a tag at the left) are picked only while held: no handle
    // dot; the page draws their grip in the middle (trade/LiveGrip).
    if d.selected && !d.shape.style.label_right && !(d.shape.style.compact && d.shape.kind == DrawingKind::Horizontal) {
        for (i, p) in handles(d).into_iter().enumerate() {
            if square_handle(d.shape.kind, i) {
                frame.rect(p.0 - 4.5, p.1 - 4.5, 9.0, 9.0, theme.drawing_selected);
                frame.rect(p.0 - 3.0, p.1 - 3.0, 6.0, 6.0, theme.handle);
            } else {
                frame.circle(p.0, p.1, 5.0, theme.drawing_selected);
                frame.circle(p.0, p.1, 3.5, theme.handle);
            }
        }
    }
}

/// `0.618` rather than `0.6180000`, `1` rather than `1.0`.
fn trim_level(v: f64) -> String {
    let s = fixed(v, 3);
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// The coins a position's entry buys (bins/server journal, `coins_of`): what its
/// margin buys at its leverage, or what its risk buys over its stop.
fn position_coins(style: &DrawingStyle, entry: f64, stop: f64) -> f64 {
    let risk_per = (entry - stop).abs();
    if style.by_margin {
        if entry > 0.0 { style.margin.unwrap_or(100.0) * style.leverage.unwrap_or(1.0) / entry } else { 0.0 }
    } else if risk_per > 0.0 {
        let risk = if style.risk_cash { style.risk.unwrap_or(10.0) } else { style.account.unwrap_or(1000.0) * style.risk.unwrap_or(1.0) / 100.0 };
        risk / risk_per
    } else {
        0.0
    }
}

/// The long and short position: a target box and a stop box either
/// side of the entry, with the quantity it holds and what that makes.
fn paint_position(frame: &mut Frame, d: &Placed<'_>, plot: Rect, theme: &Theme, font: f32) {
    let Some((left, right, entry_y, stop_y, target_y)) = d.position_box() else { return };
    let style = &d.shape.style;
    let long = d.shape.kind == DrawingKind::Long;
    let (entry, stop, target) = (d.price(0), d.price(1), d.price(2));
    let profit_line = style.profit_line.unwrap_or(theme.reward);
    let stop_line = style.stop_line.unwrap_or(theme.risk);
    let profit_fill = style.profit_fill.unwrap_or(profit_line.with_alpha(56));
    let stop_fill = style.stop_fill.unwrap_or(stop_line.with_alpha(56));
    let w = right - left;

    frame.rect(left, target_y.min(entry_y), w, (target_y - entry_y).abs(), profit_fill);
    frame.rect(left, stop_y.min(entry_y), w, (stop_y - entry_y).abs(), stop_fill);
    let entry_line = style.color.unwrap_or(Color::hex(0x9598a1));
    frame.hline(left, right, entry_y, 1.0, entry_line);
    if d.selected {
        frame.hline(left, right, target_y, 1.0, profit_line);
        frame.hline(left, right, stop_y, 1.0, stop_line);
    }
    // Its name over the box, or under it where the top is off the plot: a journal
    // trade drawn where it went says which and how it did (web journal/picture.ts).
    if let Some(text) = &d.shape.label {
        let (top, bottom) = (target_y.min(stop_y), target_y.max(stop_y));
        let (y, baseline) = if top - font - 6.0 < plot.y { (bottom + 4.0, Baseline::Top) } else { (top - 4.0, Baseline::Bottom) };
        frame.text(left, y, text.clone(), theme.text, Align::Left, baseline, font, None, Some(plot));
    }
    // Its legs, those its prices allow (bins/server journal, `legs_of`): a
    // dashed line each across the box, named once the figures are up.
    let between = |p: f64, a: f64, b: f64| p > a.min(b) && p < a.max(b);
    let legs: Vec<(u8, f64, f64)> = style
        .legs
        .iter()
        .copied()
        .filter(|&(k, p, _)| match k {
            b't' => between(p, entry, target),
            b'c' => between(p, entry, stop),
            _ => between(p, stop, target) && p != entry,
        })
        .collect();
    let figures = style.always_stats || d.selected || d.hovered || d.draft;
    for &(k, p, percent) in &legs {
        let (color, name) = match k {
            b't' => (profit_line, "TP"),
            b'c' => (stop_line, "SL"),
            _ => (entry_line, "Add"),
        };
        let y = d.y(p);
        frame.dashed_line(left, y, right, y, 1.0, color, 4.0, 3.0);
        if figures {
            frame.text(right - 4.0, y - 2.0, format!("{name} {}%", trim_level(percent)), color, Align::Right, Baseline::Bottom, font, None, Some(plot));
        }
    }
    // The figures come up under the pointer, or once selected.
    if !figures {
        return;
    }

    let tick = 10f64.powi(-(d.precision as i32));
    let risk_per = (entry - stop).abs();
    let reward_per = (target - entry).abs();
    let lot = style.lot.unwrap_or(1.0);
    let qty = position_coins(style, entry, stop) / lot;
    let rr = if risk_per > 0.0 { reward_per / risk_per } else { 0.0 };
    let fp = |v: f64| if d.billions { format_billions(v, 0.0) } else { format_price(v, Some(d.precision)) };
    let cx = left + w / 2.0;
    let text = style.text_color;
    let tag = |frame: &mut Frame, y: f32, s: String, bg: Color, baseline: Baseline| {
        frame.text(cx, y, s, text.unwrap_or(bg.contrast_text()), Align::Center, baseline, font, Some(bg), Some(plot));
    };
    let line = |name: &str, price: f64, amount: f64| {
        let move_pct = pct(entry, price).abs();
        let ticks = ((price - entry).abs() / tick).round();
        if style.compact {
            format!("{} ({}%) {}", fp(price), fixed(move_pct, 2), significant(amount))
        } else {
            format!("{name}: {} ({}%) {}, Amount: {}", fp(price), fixed(move_pct, 2), fixed(ticks, 0), significant(amount))
        }
    };
    let target_above = target_y <= entry_y;
    // What running to the target makes and to the stop loses, the legs on the way filled.
    let dir = if long { 1.0 } else { -1.0 };
    let made = |end: f64| run_to(entry, end, qty * lot, &legs, dir).abs();
    tag(frame, target_y + if target_above { -5.0 } else { 5.0 }, line("Target", target, made(target)), profit_line, if target_above { Baseline::Bottom } else { Baseline::Top });
    tag(frame, stop_y + if target_above { 5.0 } else { -5.0 }, line("Stop", stop, made(stop)), stop_line, if target_above { Baseline::Top } else { Baseline::Bottom });

    let qty = qty_text(qty, style.qty_decimals);
    let (first, second) = match d.last.filter(|_| !d.draft) {
        Some(last) if !style.compact => {
            let pnl = (last - entry) * if long { 1.0 } else { -1.0 } * lot;
            let q = tradoor_core::format::parse_number(&qty).unwrap_or(0.0);
            (format!("Open P&L: {}, Qty: {qty}", significant(pnl * q)), format!("Risk/Reward Ratio: {}", fixed(rr, 2)))
        }
        _ if style.compact => (qty.clone(), fixed(rr, 2)),
        _ => (format!("Qty: {qty}"), format!("Risk/Reward Ratio: {}", fixed(rr, 2))),
    };
    let grey = Color::hex(0x9598a1);
    let (up, down) = if target_above { (Baseline::Top, Baseline::Top) } else { (Baseline::Bottom, Baseline::Bottom) };
    let row = font + 5.0;
    if target_above {
        tag(frame, entry_y + 4.0, first, grey, up);
        tag(frame, entry_y + 4.0 + row, second, grey, up);
    } else {
        tag(frame, entry_y - 4.0 - row, first, grey, down);
        tag(frame, entry_y - 4.0, second, grey, down);
    }
}

/// What a position of `qty` coins makes running from its entry to `end`, the
/// legs on the way filled, against their average entry: all of it closed by
/// then, so the order they fill in does not count — but for takes and cuts
/// asking more than was bought, scaled down to it. (Unsorted: a sort here is
/// kilobytes of engine.)
fn run_to(entry: f64, end: f64, qty: f64, legs: &[(u8, f64, f64)], dir: f64) -> f64 {
    let (mut bought, mut cost, mut out, mut proceeds) = (qty, entry * qty, 0.0, 0.0);
    for &(kind, price, percent) in legs.iter().filter(|l| (l.1 - entry) * (end - entry) > 0.0) {
        let q = percent / 100.0 * qty;
        if kind == b'a' {
            bought += q;
            cost += price * q;
        } else {
            out += q;
            proceeds += price * q;
        }
    }
    if out > bought {
        proceeds *= bought / out;
        out = bought;
    }
    proceeds += end * (bought - out);
    (proceeds - cost) * dir
}

/// How far the pointer is from a drawing, in pixels — zero inside a filled
/// shape that is picked by its body.
/// A level's left and right ends on the plot: all of it, or its share from the left (`part` above zero) or the right.
fn span(part: f32, plot: Rect) -> (f32, f32) {
    let w = plot.w * part.abs();
    match part {
        p if p > 0.0 && p < 1.0 => (plot.x, plot.x + w),
        p if p < 0.0 && p > -1.0 => (plot.right() - w, plot.right()),
        _ => (plot.x, plot.right()),
    }
}

/// How far the nearest of these points is.
pub fn nearest(points: &[(f32, f32)], at: (f32, f32)) -> f32 {
    points.iter().map(|p| (at.0 - p.0).hypot(at.1 - p.1)).fold(f32::INFINITY, f32::min)
}

/// How far a place is from a box, none inside it.
fn outside(at: (f32, f32), (left, top): (f32, f32), (right, bottom): (f32, f32)) -> f32 {
    (left - at.0).max(at.0 - right).max(0.0).hypot((top - at.1).max(at.1 - bottom).max(0.0))
}

/// As far as a drawing is caught from: how far off the inside of a filled shape counts as, so that the edge of
/// anything drawn in it is nearer.
pub const INSIDE: f32 = 8.0;

pub fn distance(d: &Placed<'_>, cursor: (f32, f32), plot: Rect) -> f32 {
    let style = &d.shape.style;
    let kind = d.shape.kind;
    let (ext_left, ext_right) = style.extends(kind);
    match kind {
        DrawingKind::Long | DrawingKind::Short => match d.position_box() {
            Some((left, right, _, stop, target)) => {
                outside(cursor, (left, stop.min(target)), (right, stop.max(target)))
            }
            None => f32::INFINITY,
        },
        DrawingKind::Channel if d.points.len() >= 3 => {
            let levels = style.levels_for(kind);
            let line = |f: f64| d.channel_line(f).map(|(p, q)| extend(p, q, plot, ext_left, ext_right));
            let mut best = levels
                .iter()
                .filter(|l| l.on || l.value == 0.0 || l.value == 1.0)
                .filter_map(|l| line(l.value))
                .map(|(p, q)| distance_to_segment(cursor, p, q))
                .fold(f32::INFINITY, f32::min);
            if let (true, Some((p0, q0)), Some((p1, _))) = (style.fill_on.unwrap_or(true), line(0.0), line(1.0)) {
                let span = q0.0 - p0.0;
                if span.abs() > f32::EPSILON && (cursor.0 - p0.0) / span >= 0.0 && (cursor.0 - p0.0) / span <= 1.0 {
                    let t = (cursor.0 - p0.0) / span;
                    let y0 = p0.1 + (q0.1 - p0.1) * t;
                    let y1 = y0 + (p1.1 - p0.1);
                    if cursor.1 >= y0.min(y1) && cursor.1 <= y0.max(y1) {
                        best = best.min(INSIDE);
                    }
                }
            }
            best
        }
        // All of it, not the place before its first letter alone: a finger lands on the words.
        DrawingKind::Text => {
            let (x, y) = d.points[0];
            let size = style.text_size.unwrap_or(12.0);
            let (mut lines, mut wide, mut widest) = (1, 0, 0);
            for c in d.shape.label.as_deref().unwrap_or_default().chars() {
                wide = if c == '\n' { 0 } else { wide + 1 };
                lines += i32::from(c == '\n');
                widest = widest.max(wide);
            }
            outside(cursor, (x, y - 2.0 - lines as f32 * (size + 4.0)), (x + 6.0 + widest as f32 * size * 0.6, y))
        }
        k if k.is_pattern() => pattern_distance(d, cursor, plot),
        DrawingKind::Fib | DrawingKind::FibExt if d.points.len() >= 2 => {
            let (a, b) = (d.points[0], d.points[1]);
            let o = if kind == DrawingKind::FibExt { d.points.get(2).copied().unwrap_or(a) } else { a };
            let (left, right) = (a.0.min(b.0).min(o.0), a.0.max(b.0).max(o.0));
            let (x0, x1) = (if ext_left { plot.x } else { left }, if ext_right { plot.right() } else { right });
            if cursor.0 < x0 - 4.0 || cursor.0 > x1 + 4.0 {
                return f32::INFINITY;
            }
            d.fib_levels().iter().map(|(_, y, _)| (cursor.1 - y).abs()).fold(f32::INFINITY, f32::min)
        }
        DrawingKind::Trendline if d.points.len() >= 2 => {
            let (p, q) = extend(d.points[0], d.points[1], plot, ext_left, ext_right);
            distance_to_segment(cursor, p, q)
        }
        k if k.is_sticker() => {
            let r = sticker(d);
            outside(cursor, (r.x, r.y), (r.right(), r.bottom()))
        }
        k if k.is_outline() => match outline(kind, &d.points) {
            Some((pts, closed)) => {
                let near = polyline_distance(&pts, cursor).min(if closed { distance_to_segment(cursor, pts[pts.len() - 1], pts[0]) } else { f32::INFINITY });
                if closed && (d.selected || style.fill_on.unwrap_or(true)) && inside_convex(&pts, cursor) { near.min(INSIDE) } else { near }
            }
            None => f32::INFINITY,
        },
        DrawingKind::BarsPattern | DrawingKind::GhostFeed => d.series.chunks(2).filter_map(|p| p.first()).map(|&(x, h, l)| if cursor.1 >= h && cursor.1 <= l { (cursor.0 - x).abs() } else { f32::INFINITY }).fold(nearest(&d.points, cursor), f32::min),
        DrawingKind::AnchoredVwap => d.series.windows(2).map(|w| distance_to_segment(cursor, (w[0].0, w[0].1), (w[1].0, w[1].1))).fold((nearest(&d.points[..1], cursor) - 4.0).max(0.0), f32::min),
        DrawingKind::VolumeProfile | DrawingKind::AnchoredProfile => match &d.profile {
            Some(pr) => {
                // An anchored one's rows stand against the price scale: picked up there too.
                let x1 = if kind == DrawingKind::AnchoredProfile && style.profile.right.unwrap_or(true) { plot.right() } else { pr.x1 };
                let (x0, t, b) = (pr.x0, pr.top(), pr.bottom());
                let near = nearest(&d.points[..1], cursor);
                if cursor.0 >= x0 && cursor.0 <= x1 && cursor.1 >= t && cursor.1 <= b { 0.0 } else { near.min(distance_to_segment(cursor, (x0, t), (x0, b))).min(distance_to_segment(cursor, (x1, t), (x1, b))) }
            }
            None => nearest(&d.points, cursor),
        },
        k if k.is_made() => {
            let mut near = f32::INFINITY;
            runs(d, |what, _, line| {
                near = near.min(match what {
                    3 if style.fill_on.unwrap_or(true) && line[1..].windows(2).any(|q| inside_convex(&[line[0], q[0], q[1]], cursor)) => 0.0,
                    3 | 9 => f32::INFINITY,
                    -1 => polyline_distance(&line[1..], cursor),
                    _ => polyline_distance(line, cursor),
                });
            });
            near
        }
        // Round ones: where their middle is from their point, and how far they reach.
        DrawingKind::Circle | DrawingKind::Signpost | DrawingKind::Comment | DrawingKind::MarkUp | DrawingKind::MarkDown | DrawingKind::Flag | DrawingKind::Pin | DrawingKind::PriceLabel => {
            let (x, y, reach) = match kind {
                DrawingKind::Circle => (0.0, 0.0, CIRCLE_PX),
                DrawingKind::Signpost | DrawingKind::Comment => (0.0, -22.0, 18.0),
                DrawingKind::MarkUp => (0.0, 11.0, 12.0),
                DrawingKind::MarkDown => (0.0, -11.0, 12.0),
                DrawingKind::Flag => (6.0, -18.0, 12.0),
                _ => (0.0, -14.0, 12.0),
            };
            (nearest(&[(d.points[0].0 + x, d.points[0].1 + y)], cursor) - reach).max(0.0)
        }
        // Picked up anywhere on it: its body is wide.
        DrawingKind::Marker if d.points.len() >= 2 => {
            let (a, b) = (d.points[0], d.points[1]);
            let line = distance_to_segment(cursor, a, b);
            let Some([t1, n1, h1, h2, n2, t2]) = marker(a, b, style.width) else { return line };
            if [[t1, n1, n2, t2], [b, h1, h2, b]].iter().any(|p| inside_convex(p, cursor)) { 0.0 } else { line }
        }
        DrawingKind::PriceNote | DrawingKind::Callout if d.points.len() >= 2 => {
            let (a, b) = (d.points[0], d.points[1]);
            let tag = (nearest(&[b], cursor) - 16.0).max(0.0);
            distance_to_segment(cursor, a, b).min(tag)
        }
        // A level over part of the plot is not there to pick up beside it.
        DrawingKind::Horizontal if style.part != 0.0 => {
            let (left, right) = span(style.part, plot);
            if cursor.0 < left || cursor.0 > right { f32::INFINITY } else { (cursor.1 - d.points[0].1).abs() }
        }
        DrawingKind::Vertical => (cursor.0 - d.points[0].0).abs(),
        DrawingKind::Cross => (cursor.0 - d.points[0].0).abs().min((cursor.1 - d.points[0].1).abs()),
        DrawingKind::Rect | DrawingKind::Measure if d.points.len() >= 2 => {
            let Spot::In(l, t, r, b) = Spot::around(&d.points, 0.0) else { return f32::INFINITY };
            // Its edges over and under go on where they are drawn on.
            let off = outside(cursor, (if ext_left { plot.x } else { l }, t), (if ext_right { plot.right() } else { r }, b));
            let side = (cursor.0 - l).abs().min((cursor.0 - r).abs()).min((cursor.1 - t).abs()).min((cursor.1 - b).abs());
            let filled = (d.selected || style.fill_on.unwrap_or(true)) && cursor.0 >= l && cursor.0 <= r;
            if off > 0.0 { off } else if filled { side.min(INSIDE) } else { side }
        }
        _ => distance_to_drawing(kind, &d.points, cursor),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_drawings_words_go_where_they_are_put() {
        use Baseline::{Bottom, Middle, Top};
        // A zone's: over it, in it, under it, against either side.
        let zone = Spot::In(100.0, 50.0, 300.0, 150.0);
        assert_eq!(zone.place(0, 0, 40.0), (104.0, 46.0, Align::Left, Bottom));
        assert_eq!(zone.place(1, 1, 40.0), (200.0, 100.0, Align::Center, Middle));
        assert_eq!(zone.place(2, 2, 40.0), (296.0, 154.0, Align::Right, Top));
        assert_eq!(zone.place(0, 3, 40.0), (104.0, 53.0, Align::Left, Top));
        // Beside an upright line or a pin: clear of it on the side asked for.
        let pin = Spot::Beside(100.0, 50.0, 100.0, 90.0);
        assert_eq!(pin.place(0, 1, 40.0), (96.0, 70.0, Align::Right, Middle));
        assert_eq!(pin.place(2, 1, 40.0), (104.0, 70.0, Align::Left, Middle));
        // A slanted line's stay clear of it over their whole width, whichever end it was drawn from.
        for (a, b) in [((100.0, 200.0), (300.0, 100.0)), ((300.0, 100.0), (100.0, 200.0)), ((100.0, 100.0), (300.0, 200.0))] {
            for h in 0..3u8 {
                let ((x, over, align, _), (_, under, _, _)) = (Spot::Line(a, b).place(h, 0, 60.0), Spot::Line(a, b).place(h, 2, 60.0));
                let left = x - 0.5 * f32::from(align as u8) * 60.0;
                for x in [left, left + 60.0] {
                    let y = a.1 + (b.1 - a.1) * (x - a.0) / (b.0 - a.0);
                    assert!(over < y && under > y, "{h} {x}: {over} {y} {under}");
                }
            }
        }
        // A steep one's are beside it, and an upright one's too.
        assert_eq!(Spot::Line((100.0, 300.0), (120.0, 100.0)).place(1, 0, 60.0), (104.0, 200.0, Align::Right, Middle));
        assert_eq!(Spot::Line((100.0, 100.0), (100.0, 300.0)).place(0, 0, 60.0).2, Align::Left);
    }

    #[test]
    fn a_drawings_words_are_bold_italic_or_underlined_a_line_under_another() {
        let style = DrawingStyle::from_pairs([("textFace", "5"), ("textH", "right"), ("textV", "inner")]);
        assert_eq!((style.text_face, style.text_h, style.text_v), (5, Some(2), Some(3)));
        let mut frame = Frame::default();
        let plot = Rect { x: 0.0, y: 0.0, w: 500.0, h: 500.0 };
        for (base, ys) in [(Baseline::Top, [100.0, 114.0]), (Baseline::Middle, [93.0, 107.0]), (Baseline::Bottom, [86.0, 100.0])] {
            frame.texts.clear();
            say(&mut frame, &style, (50.0, 100.0), "one\ntwo", Color::hex(0xffffff), Align::Left, base, 10.0, None, plot);
            assert_eq!(frame.texts.iter().map(|t| (t.text.as_str(), t.y, t.face)).collect::<Vec<_>>(), [("one", ys[0], 5), ("two", ys[1], 5)]);
        }
        assert_eq!(block(10.0, "four\nab", 10.0, 2), (34.0, Align::Right));
    }

    #[test]
    fn an_arrow_marker_widens_to_a_head_that_grows_with_it() {
        let wide = |p: (f32, f32), q: (f32, f32)| (p.0 - q.0).hypot(p.1 - q.1);
        let of = |len: f32, width| marker((0.0, 0.0), (len, 0.0), width).unwrap();
        let [t1, n1, h1, h2, n2, t2] = of(400.0, None);
        assert!(wide(t1, t2) <= 1.0 && wide(n1, n2) > 40.0 && wide(h1, h2) > wide(n1, n2) * 1.5, "thin, wide, wider");
        assert!(h1.0 < n1.0 && h1.0 == h2.0, "the barbs are swept back past the neck");
        let head = |len, width| { let [_, _, h1, h2, ..] = of(len, width); wide(h1, h2) };
        assert!(head(100.0, None) < head(400.0, None) && head(400.0, None) < head(400.0, Some(4.0)), "larger when longer, or thicker");
        assert_eq!(head(2_000.0, None), head(3_000.0, None), "to a limit");
        assert!(of(8.0, Some(4.0))[2].0 > 0.0, "a short one's head is not longer than it");
        assert_eq!(marker((5.0, 5.0), (5.0, 5.0), None), None);
    }

    #[test]
    fn a_scripts_drawing_kinds_are_the_charts() {
        use tradoor_core::studies::DRAWING_KINDS;
        // All but those that are words or pictures of the page's.
        assert_eq!(DRAWING_KINDS.len(), DrawingKind::ALL.iter().filter(|k| !k.is_sticker()).count());
        // The page's file is told a kind by its place.
        let names: Vec<&str> = DrawingKind::ALL.iter().enumerate().inspect(|(i, k)| assert_eq!(*i, **k as usize)).map(|(_, k)| k.as_str()).collect();
        assert!(include_str!("../../../web/src/engine/figures.ts").contains(&format!("'{}'", names.join(" "))), "{}", names.join(" "));
        for (name, points) in DRAWING_KINDS {
            let kind = DrawingKind::parse(name).unwrap_or_else(|| panic!("{name}"));
            assert_eq!(usize::from(points), if kind.open_ended() { 0 } else { kind.arity() }, "{name}");
        }
    }

    #[test]
    fn a_level_over_part_of_the_plot() {
        let plot = Rect { x: 10.0, y: 0.0, w: 400.0, h: 300.0 };
        assert_eq!(span(0.0, plot), (10.0, 410.0));
        assert_eq!(span(0.5, plot), (10.0, 210.0));
        assert_eq!(span(-0.25, plot), (310.0, 410.0));
        assert_eq!(DrawingStyle::from_pairs([("part", "-0.5")]).part, -0.5);
        assert_eq!(DrawingStyle::from_pairs([("part", "3")]).part, 1.0);
    }

    #[test]
    fn a_positions_legs_change_what_its_target_and_stop_come_to() {
        let s = DrawingStyle::from_pairs([("legs", "t,110,50|a,95,100|x,1,1|c,96")]);
        assert_eq!(s.legs, vec![(b't', 110.0, 50.0), (b'a', 95.0, 100.0)]);
        assert_eq!(run_to(100.0, 120.0, 2.0, &[], 1.0), 40.0);
        assert_eq!(run_to(100.0, 120.0, 2.0, &s.legs, 1.0), 30.0, "half taken at 110, half run to 120; the add is not on the way");
        assert_eq!(run_to(100.0, 90.0, 2.0, &s.legs, 1.0), -30.0, "two more coins at 95, all four stopped at 90");
        assert_eq!(run_to(100.0, 90.0, 1.0, &[(b'c', 95.0, 50.0)], -1.0), 7.5, "a short gains as it falls");
    }

    #[test]
    fn an_angle_is_near_the_library_s() {
        for (rise, run) in [(1.0, 1.0), (1.0, 3.0), (-2.0, 1.0), (5.0, 0.2), (0.0, 1.0), (-0.3, 4.0)] {
            let exact = (rise as f32).atan2(run).to_degrees();
            assert!((angle_degrees(rise, run) - exact).abs() < 0.1, "{rise}/{run}: {} vs {exact}", angle_degrees(rise, run));
        }
        assert_eq!(angle_degrees(3.0, 0.0), 90.0);
    }

    #[test]
    fn shapes_are_traced_where_they_are_drawn() {
        let (pts, closed) = outline(DrawingKind::Disk, &[(100.0, 100.0), (150.0, 100.0)]).unwrap();
        assert!(closed && pts.len() == ROUND_STEPS);
        assert!(pts.iter().all(|p| ((p.0 - 100.0).hypot(p.1 - 100.0) - 50.0).abs() < 0.05), "every point 50px out, after 48 turns too");
        let (pts, _) = outline(DrawingKind::Ellipse, &[(0.0, 0.0), (200.0, 100.0)]).unwrap();
        assert!((pts[0].0 - 200.0).abs() < 0.01 && (pts[0].1 - 50.0).abs() < 0.01, "{:?}", pts[0]);
        assert!((pts[12].0 - 100.0).abs() < 0.05 && (pts[12].1 - 100.0).abs() < 0.05, "a quarter round: {:?}", pts[12]);
        let (pts, _) = outline(DrawingKind::RotRect, &[(0.0, 0.0), (100.0, 0.0), (50.0, 30.0)]).unwrap();
        assert_eq!(pts[2], (100.0, 30.0));
        let (pts, closed) = outline(DrawingKind::Arc, &[(0.0, 0.0), (100.0, 0.0), (50.0, 40.0)]).unwrap();
        assert!(!closed && (pts[16].0 - 50.0).abs() < 0.01 && (pts[16].1 - 40.0).abs() < 0.01, "through its third point: {:?}", pts[16]);
        assert!(inside_convex(&[(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)], (5.0, 5.0)));
        assert!(!inside_convex(&[(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)], (15.0, 5.0)));
    }

    #[test]
    fn patterns_and_cycles_are_laid_out() {
        assert_eq!(DrawingKind::Xabcd.arity(), 5);
        assert_eq!(DrawingKind::HeadShoulders.arity(), 7);
        assert_eq!(DrawingKind::Elliott5.arity(), 6);
        assert_eq!(DrawingKind::ElliottWxy.arity(), 4);
        assert_eq!(DrawingKind::SineLine.arity(), 2);
        let plot = Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 };
        let zig = [(10.0, 200.0), (60.0, 100.0), (110.0, 150.0), (160.0, 80.0), (210.0, 130.0)];
        assert!(is_peak(&zig, 1) && !is_peak(&zig, 2) && !is_peak(&zig, 0));
        assert_eq!(guides(DrawingKind::Xabcd, &zig, plot).len(), 4);
        assert_eq!(guides(DrawingKind::Xabcd, &zig[..3], plot).len(), 1, "only the guides whose turns are placed");
        let tri = [(0.0, 100.0), (50.0, 200.0), (100.0, 120.0), (150.0, 180.0)];
        let sides = guides(DrawingKind::TrianglePattern, &tri, plot);
        assert!((sides[0].1.0 - sides[1].1.0).abs() < 0.01 && (sides[0].1.1 - sides[1].1.1).abs() < 0.5, "the sides meet: {sides:?}");
    }

    #[test]
    fn kinds_and_significant_digits() {
        for k in DrawingKind::ALL {
            assert_eq!(DrawingKind::parse(k.as_str()), Some(k));
            assert!(k.arity() >= 1);
        }
        assert_eq!(significant(77_123.4), "77123");
        assert_eq!(significant(12.345), "12.35");
        assert_eq!(significant(0.000012345), "0.0000123");
        assert_eq!(significant(-0.5), "-0.500");
    }

    #[test]
    fn styles_read_from_strings() {
        let margin = DrawingStyle::from_pairs([("sizeBy", "margin"), ("margin", "200"), ("leverage", "5")]);
        assert_eq!(position_coins(&margin, 100.0, 90.0), position_coins(&margin, 100.0, 50.0), "the stop moves what it risks, not its size");
        assert_eq!(position_coins(&margin, 100.0, 90.0), 10.0);
        assert_eq!(position_coins(&DrawingStyle::from_pairs([("riskUnit", "cash"), ("risk", "20")]), 100.0, 90.0), 2.0, "its risk over its stop");
        let s = DrawingStyle::from_pairs([("color", "#ff0000"), ("width", "3"), ("dash", "dotted"), ("extendRight", "1"), ("levels", "0,1|0.5,0,#00ff00,dashed|bad"), ("riskUnit", "cash"), ("nope", "x")]);
        assert_eq!(s.color, Some(Color::hex(0xff0000)));
        assert_eq!((s.width, s.dash, s.extend_right, s.risk_cash), (Some(3.0), Dash::Dotted, Some(true), true));
        let levels = s.levels.unwrap();
        assert_eq!(levels.len(), 2);
        assert_eq!(levels[1], Level { value: 0.5, on: false, color: Some(Color::hex(0x00ff00)), dash: Dash::Dashed });
        let all = DrawingStyle::from_pairs([("trendOn", "0"), ("trendDash", "dotted"), ("reverse", "1"), ("levelsAs", "percent"), ("labelH", "right"), ("labelV", "middle"), ("textV", "bottom"), ("logLevels", "1")]);
        let f = all.fib;
        assert_eq!((f.trend, f.trend_dash, f.reverse, f.percent, f.label_h, f.label_v, all.text_h, all.text_v, f.log), (false, Dash::Dotted, true, true, 2, 1, None, Some(2), true));
        assert_eq!(DrawingStyle::default().levels_for(DrawingKind::Fib).len(), 24);
        assert_eq!(trim_level(0.618), "0.618");
        assert_eq!(trim_level(1.0), "1");
    }

    /// Tags of one group at these middles and heights, stacked: their new middles, in their lines' order.
    fn stacked(tags: &[(f32, f32)]) -> Vec<f32> {
        let mut t: Vec<[f32; 6]> = tags.iter().enumerate().map(|(k, &(y, h))| [k as f32, 0.0, 10.0, y, h, 300.0]).collect();
        stack_tags(&mut t, 2.0);
        t.iter().map(|x| x[3]).collect()
    }

    #[test]
    fn tags_apart_stay_on_their_lines() {
        assert_eq!(stacked(&[(100.0, 20.0), (200.0, 20.0)]), vec![100.0, 200.0]);
    }

    #[test]
    fn tags_that_would_cover_each_other_stack_centred_on_their_lines() {
        // Seven lines 13 px apart (a scale's orders), tags 20 px tall: a column 22 px a tag, centred where they are.
        let tags: Vec<(f32, f32)> = (0..7).map(|k| (100.0 + k as f32 * 13.0, 20.0)).collect();
        let at = stacked(&tags);
        for k in 1..7 {
            assert!((at[k] - at[k - 1] - 22.0).abs() < 1e-3, "{at:?}");
        }
        let mean = |v: &[f32]| v.iter().sum::<f32>() / v.len() as f32;
        assert!((mean(&at) - mean(&tags.iter().map(|t| t.0).collect::<Vec<_>>())).abs() < 1e-3);
    }

    #[test]
    fn stacked_tags_keep_their_lines_order_and_stay_in_the_pane() {
        // Given out of order, and crowded at the pane's top: sorted, and the first kept inside.
        let mut t = vec![[0.0, 0.0, 10.0, 12.0, 20.0, 300.0], [1.0, 0.0, 10.0, 2.0, 20.0, 300.0], [2.0, 0.0, 10.0, 8.0, 20.0, 300.0]];
        stack_tags(&mut t, 2.0);
        assert_eq!(t.iter().map(|x| x[0]).collect::<Vec<_>>(), vec![1.0, 2.0, 0.0]);
        assert!((t[0][3] - 11.0).abs() < 1e-3, "{t:?}");
        // A tag alone, crowding nothing, is left where its line is, even past the edge.
        assert_eq!(stacked(&[(-5.0, 20.0)]), vec![-5.0]);
    }

    #[test]
    fn a_run_that_reaches_another_merges_with_it() {
        // Two pairs: once each pair spreads, the pairs touch, and all four stack as one.
        let at = stacked(&[(100.0, 20.0), (105.0, 20.0), (140.0, 20.0), (145.0, 20.0)]);
        for k in 1..4 {
            assert!((at[k] - at[k - 1] - 22.0).abs() < 1e-3, "{at:?}");
        }
    }

    #[test]
    fn a_dense_run_of_one_name_merges_into_one_tag() {
        // Thirty buys 2 px apart, tags 20 px tall: one tag at their middle, the run handed back whole.
        let mut t: Vec<[f32; 6]> = (0..30).map(|k| [k as f32, 0.0, 10.0, 100.0 + k as f32 * 2.0, 20.0, 600.0]).collect();
        let runs = merge_tags(&mut t, &[1; 30], 2.0);
        assert_eq!(t.len(), 1);
        assert_eq!((t[0][0], t[0][3]), (0.0, 129.0));
        assert_eq!((runs[0].0.len(), runs[0].1, runs[0].2), (30, 100.0, 158.0));
    }

    #[test]
    fn a_run_with_room_or_of_no_name_is_left_to_stack() {
        // Seven buys 13 px apart stack (a column only a little taller than their lines); a TP has no name.
        let mut t: Vec<[f32; 6]> = (0..7).map(|k| [k as f32, 0.0, 10.0, 100.0 + k as f32 * 13.0, 20.0, 600.0]).collect();
        assert!(merge_tags(&mut t, &[1; 7], 2.0).is_empty());
        assert_eq!(t.len(), 7);
        let mut t: Vec<[f32; 6]> = (0..30).map(|k| [k as f32, 0.0, 10.0, 100.0 + k as f32, 20.0, 600.0]).collect();
        assert!(merge_tags(&mut t, &[0; 30], 2.0).is_empty());
        // Buys and sells crowded together merge each with its own.
        let mut t: Vec<[f32; 6]> = (0..20).map(|k| [k as f32, 0.0, 10.0, 100.0 + k as f32, 20.0, 600.0]).collect();
        let keys: Vec<u32> = (0..20).map(|k| if k < 10 { 1 } else { 2 }).collect();
        let runs = merge_tags(&mut t, &keys, 2.0);
        assert_eq!((runs.len(), t.len()), (2, 2));
    }

    #[test]
    fn groups_stack_apart() {
        // Same height, but one tag at the other side (another left): neither moves.
        let mut t = vec![[0.0, 0.0, 10.0, 100.0, 20.0, 300.0], [1.0, 0.0, 500.0, 104.0, 20.0, 300.0]];
        stack_tags(&mut t, 2.0);
        assert_eq!((t[0][3], t[1][3]), (100.0, 104.0));
    }
}
