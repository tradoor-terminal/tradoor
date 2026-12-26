//! TPO profiles drawn in place of candles, laid out and named the usual way.
//!
//! The chart's own candles are the brackets, and a session — a UTC day, week or
//! month, Asia, London or New York, or sessions of one's own — is how long a
//! profile runs. Profiles stand side by side, each as wide as its widest row
//! (as its brackets, expanded), and the chart's time scale is warped to match.
//! Everything a profile is read by is worked out once, when a bar changes: rows,
//! value area, volume and who took it at each row, initial balance, single
//! prints, poor highs and lows, and how long each level has stayed untouched
//! ("naked"). Painting only places it.

use tradoor_core::num::{magnitude, Within};
use tradoor_core::format::{format_price, format_turnover, whole};
use tradoor_core::indicators::profile::value_area;
use tradoor_core::indicators::tpo::{tpo_session, TpoOptions, TpoSession};
use tradoor_core::time::{civil, london, new_york, weekday, DAY, HOUR, MINUTE};
use tradoor_core::{Candle, ChartTimeframe};

use crate::color::Color;
use crate::footprint;
use crate::paint::{Align, Baseline, Frame, Rect};
use crate::theme::Theme;
use crate::ticks::nice_step;

/// Rows a median day is cut into on auto row size: about 500 ticks on BTC.
const AUTO_DAY_ROWS: f64 = 40.0;
/// Air between neighbouring blocks, as a share of a block's slot: a sliver, so
/// a row reads as a run of brackets rather than a dotted line.
const BLOCK_GAP: f32 = 0.12;
/// The most air between blocks or rows, in CSS pixels, however far in the zoom.
const MAX_GAP: f32 = 2.0;
/// Columns a bar outside every session takes: next to none.
const OUTSIDE_COLUMNS: f64 = 0.001;
/// How dark a block's first bracket is next to its last, by what the block is.
const DIM_OUTSIDE: f32 = 0.3;
const DIM_VALUE: f32 = 0.6;
const DIM_POC: f32 = 0.72;
/// A bracket's letter: A to Z, then a to z, then over again.
const LETTERS: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/// The smallest letter worth drawing, in pixels.
const MIN_LETTER: f32 = 7.0;
/// The largest, however far in the zoom.
const MAX_LETTER: f32 = 40.0;
const LETTER_ALPHA: u8 = 0xc8;
/// The narrowest profile, in pixels, its IB lines are drawn on.
const MIN_IB_LINES: f32 = 60.0;
const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// How long a profile runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Period {
    Day,
    Week,
    Month,
    /// Tokyo's day, 00:00–08:00 UTC.
    Asia,
    /// 08:00–16:30 London time.
    London,
    /// 09:30–16:00 New York time.
    NewYork,
    /// Each day as Asia, London and New York, one after the other.
    Intraday,
    /// The sessions in the settings, each day.
    Custom,
}

impl Period {
    pub fn parse(raw: &str) -> Option<Self> {
        Some(match raw {
            "1d" => Self::Day,
            "1w" => Self::Week,
            "1M" => Self::Month,
            "asia" => Self::Asia,
            "london" => Self::London,
            "ny" => Self::NewYork,
            "intraday" => Self::Intraday,
            "custom" => Self::Custom,
            _ => return None,
        })
    }

    /// Whether a chart of these bars can stack them: a profile needs brackets
    /// shorter than itself, and a session is hours long.
    pub fn fits(self, timeframe: ChartTimeframe) -> bool {
        match self {
            Self::Day => timeframe < ChartTimeframe::D1,
            Self::Week => timeframe < ChartTimeframe::W1,
            Self::Month => timeframe < ChartTimeframe::Mo1,
            _ => timeframe.source().interval.ms().is_some_and(|ms| ms * i64::from(timeframe.source().group) <= HOUR),
        }
    }

    fn fixed(self) -> Option<ChartTimeframe> {
        match self {
            Self::Day => Some(ChartTimeframe::D1),
            Self::Week => Some(ChartTimeframe::W1),
            Self::Month => Some(ChartTimeframe::Mo1),
            _ => None,
        }
    }
}

/// A session of one's own, in minutes past midnight UTC; an end at or before
/// its start runs into the next day.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Session {
    pub start: i64,
    pub end: i64,
    pub color: Color,
}

impl Session {
    /// `0000-0600#e3cd2a,0600-1200#c8202e`; a part that does not read is skipped.
    pub fn parse_list(raw: &str) -> Vec<Self> {
        raw.split(',')
            .filter_map(|part| {
                let (times, color) = part.trim().split_once('#')?;
                let (a, b) = times.split_once('-')?;
                let minutes = |s: &str| -> Option<i64> {
                    let s: String = s.chars().filter(|c| *c != ':').collect();
                    let (h, m) = (whole::<i64>(s.get(..2)?)?, whole::<i64>(s.get(2..4)?)?);
                    (s.len() == 4 && h <= 24 && m < 60 && h * 60 + m <= 1440).then_some(h * 60 + m)
                };
                Some(Self { start: minutes(a)?, end: minutes(b)?, color: Color::parse(&format!("#{color}"))? })
            })
            .collect()
    }
}

const ASIA: Color = Color { r: 0xe3, g: 0xcd, b: 0x2a, a: 255 };
const LONDON: Color = Color { r: 0xc8, g: 0x20, b: 0x2e, a: 255 };
const NEW_YORK: Color = Color { r: 0x2f, g: 0x5b, b: 0xd8, a: 255 };

/// A stretch of time one profile is built from.
#[derive(Clone, Debug, PartialEq)]
struct Window {
    start: i64,
    end: i64,
    name: &'static str,
    color: Option<Color>,
}

/// Every session window from the one holding `from` to the one holding `to`.
fn windows(period: Period, sessions: &[Session], from: i64, to: i64) -> Vec<Window> {
    let mut out = Vec::new();
    if let Some(tf) = period.fixed() {
        let mut start = tf.align(from);
        while start <= to {
            let end = tf.end(start);
            out.push(Window { start, end, name: "", color: None });
            start = end;
        }
        return out;
    }
    // A session can run past midnight, so the day before counts too.
    let mut day = from.div_euclid(DAY) * DAY - DAY;
    while day <= to {
        let mut push = |a: i64, b: i64, name: &'static str, color: Option<Color>| {
            if b > a {
                out.push(Window { start: day + a * MINUTE, end: day + b * MINUTE, name, color });
            }
        };
        let (lo, lc) = london(day);
        let (no, nc) = new_york(day);
        match period {
            Period::Asia => push(0, 8 * 60, "Asia", Some(ASIA)),
            Period::London => push(lo, lc, "London", Some(LONDON)),
            Period::NewYork => push(no, nc, "New York", Some(NEW_YORK)),
            Period::Intraday => {
                push(0, lo, "Asia", Some(ASIA));
                push(lo, no, "London", Some(LONDON));
                push(no, 24 * 60, "New York", Some(NEW_YORK));
            }
            _ => {
                for s in sessions {
                    let end = if s.end <= s.start { s.end + 24 * 60 } else { s.end };
                    push(s.start, end, "", Some(s.color));
                }
            }
        }
        day += DAY;
    }
    tradoor_core::sort::insertion_sort_by(&mut out, |a, b| a.start < b.start);
    // Overlapping sessions: a bar goes to the one that opened first.
    for i in 1..out.len() {
        out[i].start = out[i].start.max(out[i - 1].end.min(out[i].end));
    }
    out.retain(|w| w.end > w.start);
    out
}

/// What was done to profiles by hand: which are drawn expanded, which were
/// joined to the one before, and where any was cut in two. Profiles are known
/// by their start; `key=t,t;key=t` as the page keeps it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Edits {
    pub expanded: Vec<i64>,
    pub merged: Vec<i64>,
    pub splits: Vec<i64>,
}

impl Edits {
    pub fn parse(raw: &str) -> Self {
        let mut e = Self::default();
        for pair in raw.split(';') {
            let Some((key, list)) = pair.split_once('=') else { continue };
            let times = list.split(',').filter_map(|t| whole::<i64>(t.trim()));
            match key.trim() {
                "e" => e.expanded.extend(times),
                "m" => e.merged.extend(times),
                "s" => e.splits.extend(times),
                _ => {}
            }
        }
        e
    }
}

/// One profile's windows, after merges and splits.
#[derive(Clone, Debug)]
struct Piece {
    ranges: Vec<(i64, i64)>,
    name: &'static str,
    color: Option<Color>,
    merged: bool,
}

fn pieces(windows: Vec<Window>, edits: &Edits) -> Vec<Piece> {
    let mut out: Vec<Piece> = Vec::new();
    for w in windows {
        let mut cuts: Vec<i64> = edits.splits.iter().copied().filter(|t| *t > w.start && *t < w.end).collect();
        tradoor_core::sort::insertion_sort_by(&mut cuts, |a, b| a < b);
        cuts.dedup();
        let mut start = w.start;
        for end in cuts.into_iter().chain([w.end]) {
            match out.last_mut() {
                Some(prev) if edits.merged.contains(&start) => {
                    prev.ranges.push((start, end));
                    prev.merged = true;
                }
                _ => out.push(Piece { ranges: vec![(start, end)], name: w.name, color: w.color, merged: false }),
            }
            start = end;
        }
    }
    out
}

/// The options, as the TPO settings name them. The page sends only what it
/// changed, as `key=value;key=value`.
#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    // General
    /// Row size as ticks × this; 0 picks one from the loaded days.
    pub row_ticks: u32,
    /// Blocks outside the value area.
    pub profile_color: Option<Color>,
    pub block_mode: BlockMode,
    pub heat_low: Color,
    pub heat_high: Color,
    /// The first bracket's block at the open, the last one's at the close.
    pub highlight: bool,
    pub start_color: Option<Color>,
    pub end_color: Option<Color>,
    pub hide_text: bool,
    /// Each block's bracket letter in it, once zoomed in far enough to read.
    pub letters: bool,
    /// Columns between neighbouring profiles.
    pub spacing: u32,
    // Session
    pub sessions: Vec<Session>,
    pub session_header: bool,
    // Point of control
    pub poc: bool,
    pub poc_width: f32,
    pub poc_color: Option<Color>,
    pub poc_ray_color: Option<Color>,
    pub naked_poc: bool,
    /// Each naked POC's price on the axis, the volume's too.
    pub poc_scale: bool,
    // Value area
    pub va_pct: f64,
    pub va_color: Option<Color>,
    pub va_rays: bool,
    pub va_ray_color: Option<Color>,
    pub naked_va: bool,
    pub fill_va: bool,
    pub fill_va_color: Option<Color>,
    // Single prints
    pub singles: bool,
    pub single_color: Option<Color>,
    pub single_ray_color: Option<Color>,
    pub naked_singles: bool,
    // Poor high, poor low
    pub poor: bool,
    pub poor_color: Option<Color>,
    pub naked_poor: bool,
    // Initial balance
    pub ib: bool,
    pub ib_color: Option<Color>,
    pub ib_candles: usize,
    /// Its high and low named with their prices, and 1.5× and 2× its range out each way.
    pub ib_targets: bool,
    // Labels
    /// Single prints at the very high or low named with their range and rows.
    pub tails: bool,
    /// Each single-print run named with its range and rows.
    pub sp_labels: bool,
    /// The POC named in a tag of its own, apart from the volume POC.
    pub poc_tag: bool,
    // Header stats, over each profile
    pub stats: bool,
    /// Its shape: D, P, b or DD.
    pub stat_shape: bool,
    /// Its range and rotation factor.
    pub stat_range: bool,
    /// Where it opened against the last profile's value area, and the 80% rule.
    pub stat_open: bool,
    // Day type, over each day
    pub day_type: bool,
    /// Past the initial balance by less than this many of it counts as not at all.
    pub day_ext: f64,
    /// A day this many initial balances high or more, closing at its far end, is a trend.
    pub day_trend: f64,
    /// An initial balance under this share of the usual one is narrow: a non-trend day when not left.
    pub day_narrow: f64,
    // Volume profile
    pub vp: bool,
    pub vp_buy: Option<Color>,
    pub vp_sell: Option<Color>,
    pub vp_color: Option<Color>,
    pub vp_mode: VpMode,
    pub vp_right: bool,
    /// The longest row, as a share of the profile's widest.
    pub vp_width: f64,
    pub vp_va_rays: bool,
    pub vp_va_color: Option<Color>,
    pub vp_naked_va: bool,
    pub vp_va_pct: f64,
    pub vp_labels: bool,
    pub vp_label_color: Option<Color>,
    pub vp_poc: bool,
    pub vp_poc_color: Option<Color>,
    pub vp_naked_poc: bool,
    pub vp_hide_text: bool,
    /// Rows under this share of the busiest row, in percent, are not drawn.
    pub vp_bin_filter: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BlockMode {
    /// A block brighter the later its bracket printed.
    Brightness,
    Solid,
    /// Rows shaded by how many brackets traded there.
    HeatMap,
    /// Each bracket green or red by its candle.
    Candle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VpMode {
    /// Bought and sold, side by side.
    Standard,
    Total,
    /// Bought less sold.
    Delta,
}

pub const DEFAULT_SESSIONS: &str = "0000-0600#e3cd2a,0600-1200#c8202e,1200-2000#2f5bd8,2000-0000#2aa12a";

impl Default for Settings {
    fn default() -> Self {
        Self {
            row_ticks: 0,
            profile_color: None,
            block_mode: BlockMode::Brightness,
            heat_low: Color::hex(0xd32f2f),
            heat_high: Color::hex(0xffd54f),
            highlight: true,
            start_color: None,
            end_color: None,
            hide_text: false,
            letters: false,
            spacing: 5,
            sessions: Session::parse_list(DEFAULT_SESSIONS),
            session_header: false,
            poc: true,
            poc_width: 2.0,
            poc_color: None,
            poc_ray_color: None,
            naked_poc: false,
            poc_scale: true,
            va_pct: 70.0,
            va_color: None,
            va_rays: true,
            va_ray_color: None,
            naked_va: false,
            fill_va: false,
            fill_va_color: None,
            singles: false,
            single_color: None,
            single_ray_color: None,
            naked_singles: true,
            poor: false,
            poor_color: None,
            naked_poor: false,
            ib: false,
            ib_color: None,
            ib_candles: 2,
            ib_targets: true,
            tails: false,
            sp_labels: true,
            poc_tag: false,
            stats: false,
            stat_shape: true,
            stat_range: true,
            stat_open: true,
            day_type: false,
            day_ext: 0.1,
            day_trend: 2.5,
            day_narrow: 0.6,
            vp: false,
            vp_buy: None,
            vp_sell: None,
            vp_color: None,
            vp_mode: VpMode::Standard,
            vp_right: true,
            vp_width: 1.0,
            vp_va_rays: false,
            vp_va_color: None,
            vp_naked_va: false,
            vp_va_pct: 70.0,
            vp_labels: true,
            vp_label_color: None,
            vp_poc: false,
            vp_poc_color: None,
            vp_naked_poc: false,
            vp_hide_text: false,
            vp_bin_filter: 0.0,
        }
    }
}

impl Settings {
    /// `key=value;key=value`, over the defaults. An unknown key or a value that
    /// does not parse is skipped, never an error: a setting from a newer page
    /// must not break an older engine.
    pub fn parse(raw: &str) -> Self {
        let mut s = Self::default();
        for pair in raw.split(';') {
            let Some((key, value)) = pair.split_once('=') else { continue };
            s.set(key.trim(), value.trim());
        }
        s
    }

    fn set(&mut self, key: &str, v: &str) {
        let flag = || match v {
            "1" | "true" => Some(true),
            "0" | "false" => Some(false),
            _ => None,
        };
        let color = || Color::parse(v);
        let count = |lo: usize, hi: usize| whole::<usize>(v).filter(|n| (lo..=hi).contains(n));
        let number = |lo: f64, hi: f64| tradoor_core::format::parse_number(v).filter(|n| (lo..=hi).contains(n));
        macro_rules! apply {
            ($slot:expr, $value:expr) => {
                if let Some(x) = $value {
                    $slot = x;
                }
            };
        }
        match key {
            "rowTicks" => apply!(self.row_ticks, whole::<u32>(v).filter(|n| *n <= 1_000_000)),
            "profileColor" => apply!(self.profile_color, color().map(Some)),
            "blockMode" => apply!(
                self.block_mode,
                match v {
                    "brightness" => Some(BlockMode::Brightness),
                    "solid" => Some(BlockMode::Solid),
                    "heatmap" => Some(BlockMode::HeatMap),
                    "candle" => Some(BlockMode::Candle),
                    _ => None,
                }
            ),
            "heatLow" => apply!(self.heat_low, color()),
            "heatHigh" => apply!(self.heat_high, color()),
            "highlight" => apply!(self.highlight, flag()),
            "startColor" => apply!(self.start_color, color().map(Some)),
            "endColor" => apply!(self.end_color, color().map(Some)),
            "hideText" => apply!(self.hide_text, flag()),
            "letters" => apply!(self.letters, flag()),
            "spacing" => apply!(self.spacing, whole::<u32>(v).filter(|n| *n <= 50)),
            "sessions" => self.sessions = Session::parse_list(v),
            "sessionHeader" => apply!(self.session_header, flag()),
            "poc" => apply!(self.poc, flag()),
            "pocWidth" => apply!(self.poc_width, tradoor_core::format::parse_number(v).map(|n| n as f32).filter(|n| (1.0..=6.0).contains(n))),
            "pocColor" => apply!(self.poc_color, color().map(Some)),
            "pocRayColor" => apply!(self.poc_ray_color, color().map(Some)),
            "nakedPoc" => apply!(self.naked_poc, flag()),
            "pocScale" => apply!(self.poc_scale, flag()),
            "vaPct" => apply!(self.va_pct, number(1.0, 100.0)),
            "vaColor" => apply!(self.va_color, color().map(Some)),
            "vaRays" => apply!(self.va_rays, flag()),
            "vaRayColor" => apply!(self.va_ray_color, color().map(Some)),
            "nakedVa" => apply!(self.naked_va, flag()),
            "fillVa" => apply!(self.fill_va, flag()),
            "fillVaColor" => apply!(self.fill_va_color, color().map(Some)),
            "singlePrints" => apply!(self.singles, flag()),
            "singlePrintColor" => apply!(self.single_color, color().map(Some)),
            "singlePrintRayColor" => apply!(self.single_ray_color, color().map(Some)),
            "nakedSinglePrints" => apply!(self.naked_singles, flag()),
            "poor" => apply!(self.poor, flag()),
            "poorColor" => apply!(self.poor_color, color().map(Some)),
            "nakedPoor" => apply!(self.naked_poor, flag()),
            "ib" => apply!(self.ib, flag()),
            "ibColor" => apply!(self.ib_color, color().map(Some)),
            "ibCandles" => apply!(self.ib_candles, count(1, 100)),
            "ibTargets" => apply!(self.ib_targets, flag()),
            "tailLabels" => apply!(self.tails, flag()),
            "spLabels" => apply!(self.sp_labels, flag()),
            "pocTag" => apply!(self.poc_tag, flag()),
            "stats" => apply!(self.stats, flag()),
            "statShape" => apply!(self.stat_shape, flag()),
            "statRange" => apply!(self.stat_range, flag()),
            "statOpen" => apply!(self.stat_open, flag()),
            "dayType" => apply!(self.day_type, flag()),
            "dayExt" => apply!(self.day_ext, number(0.0, 1.0)),
            "dayTrend" => apply!(self.day_trend, number(1.0, 10.0)),
            "dayNarrow" => apply!(self.day_narrow, number(0.0, 1.0)),
            "vp" => apply!(self.vp, flag()),
            "vpBuy" => apply!(self.vp_buy, color().map(Some)),
            "vpSell" => apply!(self.vp_sell, color().map(Some)),
            "vpColor" => apply!(self.vp_color, color().map(Some)),
            "vpMode" => apply!(
                self.vp_mode,
                match v {
                    "standard" => Some(VpMode::Standard),
                    "total" => Some(VpMode::Total),
                    "delta" => Some(VpMode::Delta),
                    _ => None,
                }
            ),
            "vpOrigin" => apply!(
                self.vp_right,
                match v {
                    "right" => Some(true),
                    "left" => Some(false),
                    _ => None,
                }
            ),
            "vpWidth" => apply!(self.vp_width, number(0.1, 1.0)),
            "vpVaRays" => apply!(self.vp_va_rays, flag()),
            "vpVaColor" => apply!(self.vp_va_color, color().map(Some)),
            "vpNakedVa" => apply!(self.vp_naked_va, flag()),
            "vpVaPct" => apply!(self.vp_va_pct, number(1.0, 100.0)),
            "vpLabels" => apply!(self.vp_labels, flag()),
            "vpLabelColor" => apply!(self.vp_label_color, color().map(Some)),
            "vpPoc" => apply!(self.vp_poc, flag()),
            "vpPocColor" => apply!(self.vp_poc_color, color().map(Some)),
            "vpNakedPoc" => apply!(self.vp_naked_poc, flag()),
            "vpHideText" => apply!(self.vp_hide_text, flag()),
            "vpBinFilter" => apply!(self.vp_bin_filter, number(0.0, 100.0)),
            _ => {}
        }
    }

    /// What the profiles themselves depend on; colours and lines do not rebuild them.
    fn shape(&self) -> Shape {
        Shape {
            row_ticks: self.row_ticks,
            va_pct: self.va_pct.to_bits(),
            ib_candles: self.ib_candles,
            spacing: self.spacing,
            vp: (self.vp, self.vp_right, self.vp_width.to_bits(), self.vp_va_pct.to_bits()),
            sessions: self.sessions.iter().map(|s| (s.start, s.end, s.color.r, s.color.g, s.color.b)).collect(),
        }
    }
}

/// The colours a profile is drawn in: each one set by hand, or worked out from
/// the theme's three TPO colours and its candles'.
struct Colors {
    outside: Color,
    start: Color,
    end: Color,
    poc: Color,
    poc_ray: Color,
    va: Color,
    va_ray: Color,
    fill_va: Color,
    single: Color,
    single_ray: Color,
    poor: Color,
    ib: Color,
    vp_buy: Color,
    vp_sell: Color,
    vp: Color,
    vp_va: Color,
    vp_label: Color,
    vp_poc: Color,
}

impl Settings {
    fn colors(&self, t: &Theme) -> Colors {
        let or = |set: Option<Color>, theme: Color| set.unwrap_or(theme);
        Colors {
            outside: or(self.profile_color, t.tpo_outside),
            start: or(self.start_color, t.study_up),
            end: or(self.end_color, t.study_down),
            poc: or(self.poc_color, t.tpo_poc),
            poc_ray: or(self.poc_ray_color, t.tpo_poc),
            va: or(self.va_color, t.tpo),
            va_ray: or(self.va_ray_color, t.tpo),
            fill_va: or(self.fill_va_color, t.tpo.with_alpha(0x22)),
            // Single prints' own blocks sunk most of the way into the background.
            single: or(self.single_color, mix(t.background, t.tpo, 0.22)),
            single_ray: or(self.single_ray_color, t.tpo.with_alpha(0x5c)),
            poor: or(self.poor_color, t.tpo_poc),
            ib: or(self.ib_color, t.tpo_poc),
            vp_buy: or(self.vp_buy, t.study_up),
            vp_sell: or(self.vp_sell, t.study_down),
            // The value area's colour, see-through, so the volume reads apart from the blocks.
            vp: or(self.vp_color, t.tpo.with_alpha(0x8c)),
            vp_va: or(self.vp_va_color, t.tpo_outside),
            vp_label: or(self.vp_label_color, t.tpo_poc),
            vp_poc: or(self.vp_poc_color, t.tpo_outside),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Shape {
    row_ticks: u32,
    va_pct: u64,
    ib_candles: usize,
    spacing: u32,
    vp: (bool, bool, u64, u64),
    sessions: Vec<(i64, i64, u8, u8, u8)>,
}

/// A band of rows, bottom and top row index inclusive.
pub type Band = (i64, i64);

/// One profile and everything read off it.
pub struct Profile {
    pub session: TpoSession,
    /// The span of time it covers, first window's start to last one's end.
    pub start: i64,
    pub end: i64,
    /// What its session is called and coloured, when it is one of a day's.
    pub name: &'static str,
    pub color: Option<Color>,
    /// Joined from more than one window by hand.
    pub merged: bool,
    pub expanded: bool,
    /// Bar index of its first and last bracket.
    pub first: usize,
    pub last: usize,
    /// Each bracket's bar, counted from the first.
    pub offsets: Vec<usize>,
    /// Columns it stands in, the space after it included.
    pub columns: f64,
    /// Columns its blocks take.
    pub block_columns: usize,
    /// Its widest row's brackets.
    pub widest: usize,
    /// Volume at each of `session.rows`, spread over the rows each candle spans.
    pub volume: Vec<f64>,
    /// Bought and sold at each row, when every bracket's trades are known.
    pub flow: Option<Vec<(f64, f64)>>,
    /// The volume profile's own point of control and value area.
    pub vp_poc: f64,
    pub vp_vah: f64,
    pub vp_val: f64,
    pub ib: Option<(f64, f64)>,
    pub singles: Vec<Band>,
    /// Two or more single prints at the very low, and at the very high.
    pub tails: [Option<Band>; 2],
    /// More than one bracket at the very high, or low: an unfinished auction.
    pub poor_high: bool,
    pub poor_low: bool,
    pub open: f64,
    pub close: f64,
    /// D, P, b or DD: where its brackets sit in its range.
    pub shape: &'static str,
    /// Rotation factor: each bracket's high and low against the one before, +1 up and -1 down.
    pub rotation: i64,
    /// Where it opened against the last profile's value area: 1 above, -1 below, 0 inside.
    pub open_vs: Option<i8>,
    /// The 80% rule: opened outside the last value area and back in it for an
    /// hour (armed, 1), then on to its far side (reached, 2).
    pub eighty: u8,
    /// What kind of day it was, and which way: a daily profile's alone.
    pub day: Option<(&'static str, i8)>,
    /// Still under way: the chart's last bar is in it and it has not ended.
    pub developing: bool,
    /// The bar that first traded back to a level, or None while it is still naked.
    pub naked: Naked,
}

impl Profile {
    /// Its lowest and highest row.
    fn bounds(&self) -> (i64, i64) {
        (self.session.rows.first().map_or(0, |r| r.index), self.session.rows.last().map_or(0, |r| r.index))
    }

    /// The last bar any level this chart runs on until traded back into ends at,
    /// its own last where it runs none; none while one is still untouched.
    fn reach(&self, s: &Settings) -> Option<usize> {
        let n = &self.naked;
        // One switched off ends where the profile does, and an untouched one past every bar.
        let of = |on: bool, touch: Option<usize>| if on { touch.unwrap_or(usize::MAX) } else { self.last };
        let poor = s.poor && s.naked_poor;
        let (vp_poc, vp_va) = (s.vp && s.vp_poc && s.vp_naked_poc, s.vp && s.vp_naked_va);
        let mut last = of(s.poc && s.naked_poc, n.poc).max(of(s.naked_va, n.vah)).max(of(s.naked_va, n.val));
        last = last.max(of(poor && self.poor_high, n.high)).max(of(poor && self.poor_low, n.low));
        last = last.max(of(vp_poc, n.vp_poc)).max(of(vp_va, n.vp_vah)).max(of(vp_va, n.vp_val));
        for touch in &n.singles {
            last = last.max(of(s.singles && s.naked_singles, *touch));
        }
        (last < usize::MAX).then_some(last)
    }
}

#[derive(Default, Debug, PartialEq)]
pub struct Naked {
    pub poc: Option<usize>,
    pub vah: Option<usize>,
    pub val: Option<usize>,
    /// Each single-print row, run by run from the low: a row stays naked until traded through.
    pub singles: Vec<Option<usize>>,
    pub high: Option<usize>,
    pub low: Option<usize>,
    pub vp_poc: Option<usize>,
    pub vp_vah: Option<usize>,
    pub vp_val: Option<usize>,
}

pub struct Profiles {
    pub row_size: f64,
    pub grid_low: f64,
    pub list: Vec<Profile>,
    /// The time scale's warp: `(bar edge, column)` knots.
    pub warp: Vec<(f64, f64)>,
    key: Key,
}

#[derive(Clone, Debug, PartialEq)]
struct Key {
    period: Period,
    bars: usize,
    first: i64,
    last: Option<(i64, u64, u64)>,
    shape: Shape,
    edits: Edits,
    flow: (usize, i64, i64, u64),
}

fn key(period: Period, bars: &[Candle], flow: &[footprint::Bar], settings: &Settings, edits: &Edits) -> Key {
    Key {
        period,
        bars: bars.len(),
        first: bars.first().map_or(0, |b| b.open_time),
        last: bars.last().map(|b| (b.open_time, b.high.to_bits(), b.low.to_bits())),
        shape: settings.shape(),
        edits: edits.clone(),
        flow: (flow.len(), flow.first().map_or(0, |b| b.time), flow.last().map_or(0, |b| b.time), flow.last().map_or(0, |b| b.levels.iter().map(|l| l.1 + l.2).sum::<f64>().to_bits())),
    }
}

impl Profiles {
    /// Whether these were built from exactly these bars and options.
    pub fn fresh(&self, period: Period, bars: &[Candle], flow: &[footprint::Bar], settings: &Settings, edits: &Edits) -> bool {
        self.key == key(period, bars, flow, settings, edits)
    }

    /// The profile holding bar `index`, by position in the list.
    pub fn at_bar(&self, index: usize) -> Option<usize> {
        let k = self.list.partition_point(|p| p.last < index);
        self.list.get(k).filter(|p| p.first <= index).map(|_| k)
    }
}

/// The smallest step the prices move by: the coarsest of 1, 2, 5 and their
/// tens that every recent price sits on, down to the displayed decimals.
pub fn infer_tick(bars: &[Candle], decimals: usize) -> f64 {
    let base = 10f64.powi(-(decimals.min(12) as i32));
    let recent = &bars[bars.len().saturating_sub(400)..];
    let on = |step: f64| recent.iter().all(|b| [b.open, b.high, b.low, b.close].iter().all(|p| ((p / step).round() * step - p).abs() < base * 0.01));
    [100.0, 50.0, 25.0, 20.0, 10.0, 5.0, 2.0].into_iter().map(|m| base * m).find(|s| !recent.is_empty() && on(*s)).unwrap_or(base)
}

/// Runs of rows where exactly one bracket traded, away from either end; and
/// the tails, two or more of them at the low and at the high.
fn single_runs(session: &TpoSession) -> (Vec<Band>, [Option<Band>; 2]) {
    let mut out = Vec::new();
    let mut run: Option<Band> = None;
    for row in &session.rows {
        let single = row.periods.len() == 1;
        run = match (run, single) {
            (Some((lo, hi)), true) if row.index == hi + 1 => Some((lo, row.index)),
            (Some(done), _) => {
                out.push(done);
                single.then_some((row.index, row.index))
            }
            (None, true) => Some((row.index, row.index)),
            (None, false) => None,
        };
    }
    out.extend(run);
    let (bottom, top) = (session.rows.first().map_or(0, |r| r.index), session.rows.last().map_or(0, |r| r.index));
    // At an end a run of single prints is a tail: excess, a good high or low.
    let tail = |at_end: &dyn Fn(&Band) -> bool| out.iter().copied().find(|b| at_end(b) && b.1 > b.0);
    let tails = [tail(&|b| b.0 == bottom), tail(&|b| b.1 == top)];
    out.retain(|(lo, hi)| *lo != bottom && *hi != top);
    (out, tails)
}

/// Every row of these runs, low to high.
fn single_rows(runs: &[Band]) -> impl Iterator<Item = i64> + '_ {
    runs.iter().flat_map(|(lo, hi)| *lo..=*hi)
}

/// The first bar after `after` whose range reaches `low..=high`.
fn touched(bars: &[Candle], after: usize, low: f64, high: f64) -> Option<usize> {
    bars.iter().enumerate().skip(after + 1).find(|(_, b)| b.low <= high && b.high >= low).map(|(i, _)| i)
}

fn sign(x: f64) -> i64 {
    if x > 0.0 {
        1
    } else if x < 0.0 {
        -1
    } else {
        0
    }
}

/// Its shape from where its brackets sit: DD when a run of single prints
/// parts two distributions of a fifth of them or more each; P with the POC in
/// the top 40% and over 55% of brackets in the upper half; b the same at the
/// bottom; D otherwise.
fn shape_of(session: &TpoSession, singles: &[Band]) -> &'static str {
    // Brackets below each row, counted up from the low.
    let mut below = 0;
    let mut under: Vec<(i64, usize)> = Vec::with_capacity(session.rows.len());
    for r in &session.rows {
        under.push((r.index, below));
        below += r.periods.len();
    }
    let total = below as f64;
    let range = session.high - session.low;
    if !(total > 0.0) || !(range > 0.0) {
        return "D";
    }
    let under_row = |index: i64| under.iter().find(|u| u.0 >= index).map_or(below, |u| u.1);
    if singles.iter().any(|&(lo, hi)| under_row(lo) as f64 >= total * 0.2 && (below - under_row(hi + 1)) as f64 >= total * 0.2) {
        return "DD";
    }
    let at = (session.poc - session.low) / range;
    let middle = session.low + range / 2.0;
    let upper = 1.0 - under_row(((middle - session.row_size / 2.0 - session.rows[0].price) / session.row_size).ceil() as i64 + session.rows[0].index) as f64 / total;
    if at >= 0.6 && upper > 0.55 {
        "P"
    } else if at <= 0.4 && upper < 0.45 {
        "b"
    } else {
        "D"
    }
}

/// What kind of day a daily profile was, by its initial balance and how far it
/// went past it: past neither side, Normal, or Non-trend when the initial
/// balance was narrow against the usual one; past one, Trend when the day stood
/// `trend` initial balances high and closed in the quarter of its range that
/// way, else Double Distribution when two distributions, else Normal Variation; past
/// both, Neutral, Extreme when it closed beyond one and in its quarter.
fn day_type(s: &TpoSession, close: f64, shape: &str, usual_ib: Option<f64>, rules: &Settings) -> Option<(&'static str, i8)> {
    let (ibh, ibl) = s.initial_balance?;
    let ib = ibh - ibl;
    let range = s.high - s.low;
    if !(ib > 0.0) || !(range > 0.0) {
        return None;
    }
    let at = (close - s.low) / range;
    let little = ib * rules.day_ext;
    Some(match (s.high - ibh > little, ibl - s.low > little) {
        (true, true) if close > ibh && at >= 0.75 => ("Neutral Extreme", 1),
        (true, true) if close < ibl && at <= 0.25 => ("Neutral Extreme", -1),
        (true, true) => ("Neutral Center", 0),
        (false, false) if usual_ib.is_some_and(|u| ib < u * rules.day_narrow) => ("Non-trend", 0),
        (false, false) => ("Normal", 0),
        (up, _) => {
            let dir = if up { 1 } else { -1 };
            if range >= ib * rules.day_trend && (if up { at >= 0.75 } else { at <= 0.25 }) {
                ("Trend", dir)
            } else if shape == "DD" {
                ("Double Distribution", dir)
            } else {
                ("Normal Variation", dir)
            }
        }
    })
}

/// Where the brackets opened against the last value area, and how far the 80%
/// rule got: armed once they close back inside it for an hour (two brackets at
/// least), reached once a later one trades to its far side.
fn eighty_rule(brackets: &[Candle], vah: f64, val: f64) -> (Option<i8>, u8) {
    let Some(first) = brackets.first() else { return (None, 0) };
    let side: i8 = if first.open > vah {
        1
    } else if first.open < val {
        -1
    } else {
        0
    };
    if side == 0 {
        return (Some(0), 0);
    }
    let step = brackets.get(1).map_or(HOUR, |b| (b.open_time - first.open_time).max(1));
    let need = (HOUR / step).max(2) as usize;
    let (mut state, mut inside) = (0, 0);
    for b in brackets {
        if state == 1 && (if side > 0 { b.low <= val } else { b.high >= vah }) {
            return (Some(side), 2);
        }
        inside = if b.close >= val && b.close <= vah { inside + 1 } else { 0 };
        if inside >= need {
            state = 1;
        }
    }
    (Some(side), state)
}

/// The row size for `row_ticks`, or, on auto, about forty rows to a median day.
fn row_size(bars: &[Candle], tick: f64, row_ticks: u32) -> f64 {
    if row_ticks > 0 && tick > 0.0 {
        return tick * f64::from(row_ticks);
    }
    let mut ranges: Vec<f64> = Vec::new();
    let mut day = (i64::MIN, f64::NEG_INFINITY, f64::INFINITY);
    for b in bars {
        let d = b.open_time.div_euclid(DAY);
        if d != day.0 {
            if day.1 > day.2 {
                ranges.push(day.1 - day.2);
            }
            day = (d, b.high, b.low);
        } else {
            day = (d, day.1.max(b.high), day.2.min(b.low));
        }
    }
    if day.1 > day.2 {
        ranges.push(day.1 - day.2);
    }
    if ranges.is_empty() {
        return tick.max(1e-15);
    }
    tradoor_core::sort::heap_sort_by(&mut ranges, |a, b| a < b);
    let raw = ranges[ranges.len() / 2] / AUTO_DAY_ROWS;
    if !(tick > 0.0) {
        return nice_step(raw);
    }
    // The nearest round number of ticks, not the next one up.
    let ticks = (raw / tick).max(1.0);
    let pow = 10f64.powi(magnitude(ticks));
    let off = |a: f64| (a / ticks).max(ticks / a);
    let best = [1.0, 2.0, 2.5, 5.0, 10.0].into_iter().map(|m| m * pow).min_by(|a, b| off(*a).total_cmp(&off(*b))).unwrap_or(1.0);
    tick * best.round().max(1.0)
}

/// Every profile of `bars` — the chart's own candles, sorted — cut by `period`.
/// `tick` is the smallest price step, for row sizes in ticks; `flow` is what
/// the footprint knows was bought and sold, by bar.
pub fn build(bars: &[Candle], period: Period, tick: f64, flow: &[footprint::Bar], settings: &Settings, edits: &Edits) -> Option<Profiles> {
    let (first_bar, last_bar) = (bars.first()?, bars.last()?);
    let high = bars.iter().map(|b| b.high).fold(f64::NEG_INFINITY, f64::max);
    let low = bars.iter().map(|b| b.low).fold(f64::INFINITY, f64::min);
    if !(high > low) {
        return None;
    }
    let row_size = row_size(bars, tick, settings.row_ticks);
    // Too fine a row for the range would be millions of rows: fall back to auto.
    let row_size = if (high - low) / row_size > 20_000.0 { self::row_size(bars, tick, 0) } else { row_size };
    let grid_low = (low / row_size).floor() * row_size;
    let opts = TpoOptions { min_periods: 1, value_area_pct: settings.va_pct / 100.0, initial_balance_periods: settings.ib_candles, ..TpoOptions::new(row_size, grid_low) };
    let row_of = |price: f64| ((price - grid_low) / row_size).floor() as i64;

    // Bars to the piece that holds them; a bar outside every session belongs to none.
    let pieces = pieces(windows(period, &settings.sessions, first_bar.open_time, last_bar.open_time), edits);
    let mut ranges: Vec<(i64, i64, usize)> = pieces.iter().enumerate().flat_map(|(k, p)| p.ranges.iter().map(move |r| (r.0, r.1, k))).collect();
    tradoor_core::sort::insertion_sort_by(&mut ranges, |a, b| a.0 < b.0);
    let mut members: Vec<Vec<usize>> = vec![Vec::new(); pieces.len()];
    let mut at = 0;
    for (i, b) in bars.iter().enumerate() {
        while at < ranges.len() && ranges[at].1 <= b.open_time {
            at += 1;
        }
        if let Some(r) = ranges.get(at).filter(|r| r.0 <= b.open_time) {
            members[r.2].push(i);
        }
    }
    let flow_at = |time: i64| flow.binary_search_by_key(&time, |f| f.time).ok().map(|i| &flow[i]);

    let mut list = Vec::new();
    for (piece, indices) in pieces.into_iter().zip(members) {
        let (Some(&first), Some(&last)) = (indices.first(), indices.last()) else { continue };
        let brackets: Vec<Candle> = indices.iter().map(|i| bars[*i]).collect();
        let (start, end) = (piece.ranges.first().map_or(0, |r| r.0), piece.ranges.last().map_or(0, |r| r.1));
        let Some(session) = tpo_session(&brackets, start, end, &opts) else { continue };

        let dense = |index: i64| session.rows.binary_search_by_key(&index, |r| r.index).ok();
        let mut volume = vec![0.0; session.rows.len()];
        for b in &brackets {
            let (lo, hi) = (row_of(b.low), row_of(b.high));
            let share = b.volume / (hi - lo + 1) as f64;
            for r in lo..=hi {
                if let Some(i) = dense(r) {
                    volume[i] += share;
                }
            }
        }
        // Who took the volume, only when the footprint has every bracket: half a
        // profile's flow would read as the whole of it.
        let flow = brackets.iter().all(|b| flow_at(b.open_time).is_some()).then(|| {
            let mut rows = vec![(0.0, 0.0); session.rows.len()];
            for b in &brackets {
                for &(price, buy, sell) in flow_at(b.open_time).map(|f| f.levels.as_slice()).unwrap_or_default() {
                    if let Some(i) = dense(row_of(price)) {
                        rows[i].0 += buy;
                        rows[i].1 += sell;
                    }
                }
            }
            rows
        });

        // The volume profile's own levels, over every row from bottom to top.
        let (bottom, top) = (session.rows.first().map_or(0, |r| r.index), session.rows.last().map_or(0, |r| r.index));
        let mut contiguous = vec![0.0; (top - bottom + 1) as usize];
        for (i, row) in session.rows.iter().enumerate() {
            contiguous[(row.index - bottom) as usize] = flow.as_ref().map_or(volume[i], |f| f[i].0 + f[i].1);
        }
        let busiest = contiguous.iter().enumerate().fold(0, |best, (i, v)| if *v > contiguous[best] { i } else { best });
        let (va_lo, va_hi) = value_area(&contiguous, busiest, settings.vp_va_pct / 100.0);
        let price_of = |offset: f64| grid_low + (bottom as f64 + offset) * row_size;
        let (vp_poc, vp_vah, vp_val) = (price_of(busiest as f64 + 0.5), price_of(va_hi as f64 + 1.0), price_of(va_lo as f64));

        let (singles, tails) = single_runs(&session);
        let count = |index: i64| dense(index).map_or(0, |i| session.rows[i].periods.len());
        let (poor_high, poor_low) = (count(top) >= 2, count(bottom) >= 2);
        let band = |(lo, hi): Band| (grid_low + lo as f64 * row_size, grid_low + (hi + 1) as f64 * row_size);
        let ib = session.initial_balance;
        let rotation = brackets.windows(2).map(|w| sign(w[1].high - w[0].high) + sign(w[1].low - w[0].low)).sum();
        let shape = shape_of(&session, &singles);
        let (open_vs, eighty) = list.last().map_or((None, 0), |prev: &Profile| eighty_rule(&brackets, prev.session.vah, prev.session.val));
        // The usual initial balance: the last ten days' mean, once there are three.
        let (sum, n) = list.iter().rev().filter_map(|q: &Profile| q.session.initial_balance).take(10).fold((0.0, 0), |(sum, n), (h, l)| (sum + h - l, n + 1));
        let usual_ib = (n >= 3).then(|| sum / f64::from(n));
        let close = brackets.last().map_or(session.poc, |b| b.close);
        let day = if period == Period::Day { day_type(&session, close, shape, usual_ib, settings) } else { None };
        let step = bars.len().checked_sub(2).map_or(0, |i| bars[i + 1].open_time - bars[i].open_time);
        let developing = last + 1 == bars.len() && end > last_bar.open_time + step;
        let naked = Naked {
            poc: touched(bars, last, session.poc, session.poc),
            vah: touched(bars, last, session.vah, session.vah),
            val: touched(bars, last, session.val, session.val),
            singles: single_rows(&singles).map(|r| band((r, r))).map(|(lo, hi)| touched(bars, last, lo, hi)).collect(),
            high: touched(bars, last, session.high, session.high),
            low: touched(bars, last, session.low, session.low),
            vp_poc: touched(bars, last, vp_poc, vp_poc),
            vp_vah: touched(bars, last, vp_vah, vp_vah),
            vp_val: touched(bars, last, vp_val, vp_val),
        };
        let widest = session.rows.iter().map(|r| r.periods.len()).max().unwrap_or(1);
        let expanded = edits.expanded.contains(&start);
        let block_columns = if expanded { last - first + 1 } else { widest };
        let vp_columns = if settings.vp && settings.vp_right { (widest as f64 * settings.vp_width).ceil() + 1.0 } else { 0.0 };
        list.push(Profile {
            open: brackets.first().map_or(session.poc, |b| b.open),
            close: brackets.last().map_or(session.poc, |b| b.close),
            start,
            end,
            name: piece.name,
            color: piece.color,
            merged: piece.merged,
            expanded,
            first,
            last,
            offsets: indices.iter().map(|i| i - first).collect(),
            columns: block_columns as f64 + vp_columns + f64::from(settings.spacing),
            block_columns,
            widest,
            volume,
            flow,
            vp_poc,
            vp_vah,
            vp_val,
            ib,
            singles,
            tails,
            poor_high,
            poor_low,
            shape,
            rotation,
            open_vs,
            eighty,
            day,
            developing,
            naked,
            session,
        });
    }

    // Profiles side by side: each its columns, a bar between them next to none.
    let mut warp: Vec<(f64, f64)> = Vec::new();
    let mut column = list.first().map_or(0.0, |p| p.first as f64);
    let mut edge = column;
    for p in &list {
        let (from, to) = (p.first as f64, (p.last + 1) as f64);
        if warp.is_empty() || from > edge {
            if !warp.is_empty() {
                column += (from - edge) * OUTSIDE_COLUMNS;
            }
            warp.push((from, column));
        }
        column += p.columns;
        warp.push((to, column));
        edge = to;
    }
    Some(Profiles { row_size, grid_low, list, warp, key: key(period, bars, flow, settings, edits) })
}

/// Where profiles are drawn and with what.
pub struct View<'a> {
    pub plot: Rect,
    /// Pixels per column.
    pub column: f32,
    pub char_width: f32,
    pub theme: &'a Theme,
    /// x where a bar edge stands: where bar `edge` starts.
    pub edge_x: &'a dyn Fn(f64) -> f32,
    /// y of a price.
    pub y: &'a dyn Fn(f64) -> f32,
    pub bars: &'a [Candle],
    /// The profile under the pointer, by position.
    pub hovered: Option<usize>,
    /// Decimals a price is written with.
    pub decimals: usize,
}

/// A level to mark on the price axis.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Tag {
    pub price: f64,
    pub color: Color,
}

fn mix(a: Color, b: Color, t: f32) -> Color {
    let t = t.within(0.0, 1.0);
    let ch = |x: u8, y: u8| (f32::from(x) + (f32::from(y) - f32::from(x)) * t).round() as u8;
    Color { r: ch(a.r, b.r), g: ch(a.g, b.g), b: ch(a.b, b.b), a: ch(a.a, b.a) }
}

/// What a block stands for, which sets its colour.
#[derive(Clone, Copy, PartialEq)]
enum Role {
    Outside,
    Value,
    Poc,
    Poor,
    Single,
}

/// How far past the chart's left edge a profile has to end to be off it: a pixel, as an
/// end just short of the edge is snapped onto it.
const EDGE: f32 = 1.0;

/// Draws every profile with any part on screen; returns the levels the price
/// axis should carry.
pub fn paint(f: &mut Frame, v: &View, p: &Profiles, s: &Settings) -> Vec<Tag> {
    let t = v.theme;
    let c = s.colors(t);
    let mut tags = Vec::new();
    let plot_w = v.plot.w;
    let dpr = f.dpr;
    let hair = 1.0 / dpr;
    let col = v.column;
    // One gap across and down, off the smaller side of a block's slot, so the
    // blocks keep their shape; none either way once rows are too thin for it,
    // and the profile reads as rows rather than a comb of columns.
    let pitch = ((v.y)(p.grid_low) - (v.y)(p.grid_low + p.row_size)).abs();
    let slot = col.min(pitch);
    let gap = if slot * dpr >= 3.0 { f.snap((slot * BLOCK_GAP).within(hair, MAX_GAP)).max(hair) } else { 0.0 };
    let block = (((col - gap) * dpr).floor() / dpr).max(hair);
    let merged = col * dpr < 1.5;
    let label_size = t.font_px - 2.0;
    let glyph = v.char_width * label_size / t.font_px;
    let text = !s.hide_text;
    // x where a level stops: the bar that traded back into it, or the chart's edge.
    let naked_end = |touch: Option<usize>| touch.map_or(plot_w, |i| touch_x(v, p, i));

    for (k, profile) in p.list.iter().enumerate() {
        let session = &profile.session;
        let x0 = (v.edge_x)(profile.first as f64);
        let slot_end = x0 + profile.columns as f32 * col;
        let blocks_right = x0 + profile.block_columns as f32 * col;
        // Off the left edge: nothing of it shows but a level still naked there, and
        // a chart of a year holds hundreds of them, most traded back into in days.
        if x0 > plot_w || slot_end < 0.0 && profile.reach(s).is_some_and(|i| touch_x(v, p, i) < -EDGE) {
            continue;
        }
        let y_top = |index: i64| (v.y)(p.grid_low + (index + 1) as f64 * p.row_size);
        let y_bottom = |index: i64| (v.y)(p.grid_low + index as f64 * p.row_size);
        let row_of = |price: f64| ((price - p.grid_low) / p.row_size).floor() as i64;
        let last_period = session.periods.len().saturating_sub(1).max(1) as f32;
        let max_count = profile.widest.max(1) as f32;
        let (bottom, top) = profile.bounds();
        let poc_row = row_of(session.poc);
        let (vah, val) = (session.vah, session.val);
        let x_of = |j: usize, period: usize| x0 + (if profile.expanded { profile.offsets[period] } else { j }) as f32 * col;
        // Where a row's blocks end, for a line that carries on from them.
        let row_end = |index: i64| -> f32 {
            session.rows.binary_search_by_key(&index, |r| r.index).ok().map_or(x0, |i| {
                let row = &session.rows[i];
                row.periods.last().map_or(x0, |last| x_of(row.periods.len() - 1, *last) + col)
            })
        };
        let line_end = |naked: bool, touch: Option<usize>| if naked { naked_end(touch) } else { slot_end };
        let outside = profile.color.unwrap_or(c.outside);

        // ---- under the blocks: the value area filled, single prints carried on
        if s.fill_va {
            let right = line_end(s.naked_va, profile.naked.vah.max(profile.naked.val));
            f.rect(x0, (v.y)(vah), (right - x0).max(0.0), (v.y)(val) - (v.y)(vah), c.fill_va);
        }
        let single_rows: Vec<i64> = if s.singles { single_rows(&profile.singles).collect() } else { Vec::new() };
        if s.singles {
            // Each row runs on until a bar trades into it, so a part left untouched carries on.
            for (r, touch) in single_rows.iter().zip(&profile.naked.singles) {
                let (from, right) = (row_end(*r), line_end(s.naked_singles, *touch));
                f.rect(from, y_top(*r), (right - from).max(0.0), y_bottom(*r) - y_top(*r), c.single_ray);
            }
        }
        if s.vp && !s.vp_right {
            paint_volume(f, v, p, s, profile, x0, slot_end, true);
        }

        // ---- the blocks
        let open_row = row_of(profile.open);
        let close_row = row_of(profile.close);
        let last_index = session.periods.len().saturating_sub(1);
        for row in session.rows.iter().filter(|_| slot_end >= -EDGE) {
            let top_y = y_top(row.index);
            let bottom_y = y_bottom(row.index);
            if bottom_y < v.plot.y || top_y > v.plot.bottom() {
                continue;
            }
            let (top_y, h) = row_block(f, top_y, bottom_y, gap);
            let mid = p.grid_low + (row.index as f64 + 0.5) * p.row_size;
            let role = if s.poc && row.index == poc_row {
                Role::Poc
            } else if s.poor && ((profile.poor_high && row.index == top) || (profile.poor_low && row.index == bottom)) {
                Role::Poor
            } else if single_rows.contains(&row.index) {
                Role::Single
            } else if mid >= val && mid <= vah {
                Role::Value
            } else {
                Role::Outside
            };
            let count = row.periods.len() as f32;
            let color_of = |period: usize| -> Color {
                if s.highlight && period == 0 && row.index == open_row {
                    return c.start;
                }
                if s.highlight && period == last_index && row.index == close_row && last_index > 0 {
                    return c.end;
                }
                let (base, dim) = match role {
                    Role::Poc => (c.poc, DIM_POC),
                    Role::Poor => return c.poor,
                    Role::Single => return c.single,
                    Role::Value => (c.va, DIM_VALUE),
                    Role::Outside => (outside, if profile.color.is_some() { DIM_VALUE } else { DIM_OUTSIDE }),
                };
                match s.block_mode {
                    BlockMode::Brightness => mix(t.background, base, dim + (1.0 - dim) * period as f32 / last_period),
                    BlockMode::Solid => base,
                    BlockMode::HeatMap if role != Role::Poc => mix(s.heat_low, s.heat_high, count / max_count),
                    BlockMode::HeatMap => base,
                    BlockMode::Candle if role != Role::Poc => match v.bars.get(profile.first + profile.offsets[period]) {
                        Some(b) if b.close < b.open => t.study_down,
                        _ => t.study_up,
                    },
                    BlockMode::Candle => base,
                }
            };
            if merged && !profile.expanded {
                // Columns narrower than a device pixel: a few pixels at a time,
                // each shaded by the brackets it stands for.
                let per = ((3.0 / dpr / col).ceil() as usize).max(1);
                for (c, chunk) in row.periods.chunks(per).enumerate() {
                    let x = x0 + (c * per) as f32 * col;
                    if x > plot_w {
                        break;
                    }
                    let mean = (chunk.iter().sum::<usize>() as f32 / chunk.len() as f32).round() as usize;
                    f.rect(x, top_y, (chunk.len() as f32 * col).max(hair), h, color_of(mean));
                }
            } else {
                // Letters once a block holds one, growing with it: as big as its height and width allow.
                let size = (h * 0.7).min(block * 0.7 * t.font_px / v.char_width.max(1.0)).min(MAX_LETTER);
                let letters = s.letters && size >= MIN_LETTER;
                for (j, period) in row.periods.iter().enumerate() {
                    // Both edges on whole pixels and the gap taken off the right one,
                    // so every gap is the same width and a block takes the odd pixel.
                    let left = x_of(j, *period);
                    let x = f.snap(left);
                    if x > plot_w {
                        break;
                    }
                    let block = (f.snap(left + col) - x - gap).max(hair);
                    if x + block >= 0.0 {
                        let color = color_of(*period);
                        f.rect(x, top_y, block, h, color);
                        if letters {
                            let k = period % LETTERS.len();
                            f.text(x + block / 2.0, top_y + h / 2.0, &LETTERS[k..k + 1], color.contrast_text().with_alpha(LETTER_ALPHA), Align::Center, Baseline::Middle, size, None, Some(v.plot));
                        }
                    }
                }
            }
        }

        // The volume beside the profile, under the lines that cross it.
        if s.vp && s.vp_right {
            paint_volume(f, v, p, s, profile, x0, slot_end, false);
        }

        // ---- lines from the profile on to the next one, or until traded back to
        // Named just under the line, at its far end.
        // Whole or not at all: never cut at the chart's left edge, over its legend.
        let label = |f: &mut Frame, right: f32, y: f32, name: &str, color: Color| {
            let width = name.len() as f32 * glyph + 6.0;
            if text && right - x0 >= width && right >= width {
                f.text(right - 2.0, y + 2.0, name, color, Align::Right, Baseline::Top, label_size, None, Some(v.plot));
            }
        };
        if s.va_rays || s.naked_va {
            for (name, level, touch) in [("VAH", vah, profile.naked.vah), ("VAL", val, profile.naked.val)] {
                let y = (v.y)(level);
                if !(v.plot.y..=v.plot.bottom()).contains(&y) {
                    continue;
                }
                let right = line_end(s.naked_va, touch).min(plot_w);
                f.dashed_line(x0.max(0.0), y, right, y, hair, c.va_ray.with_alpha(0x90), 4.0, 3.0);
                label(f, right, y, name, c.va_ray.with_alpha(0xd0));
            }
        }
        if s.poc {
            let y = (v.y)(session.poc);
            let right = line_end(s.naked_poc, profile.naked.poc).min(plot_w);
            let from = row_end(poc_row);
            if right > from {
                f.hline(from, right, y, s.poc_width / 2.0, c.poc_ray);
                if !s.poc_tag {
                    label(f, right, y, "POC", c.poc_ray);
                } else if text && right - from >= 4.0 * glyph + 12.0 {
                    // A tag, so it is not taken for the volume POC.
                    f.text(right - 2.0, y, "TPOC", c.poc_ray.contrast_text(), Align::Right, Baseline::Middle, label_size, Some(c.poc_ray), Some(v.plot));
                }
            }
            if s.poc_scale && s.naked_poc && profile.naked.poc.is_none() {
                tags.push(Tag { price: session.poc, color: c.poc_ray });
            }
        }
        if s.poor {
            for (poor, index, name, touch) in [(profile.poor_high, top, "poor high", profile.naked.high), (profile.poor_low, bottom, "poor low", profile.naked.low)] {
                if !poor {
                    continue;
                }
                let y = if index == top { y_top(index) } else { y_bottom(index) };
                let from = row_end(index);
                let right = line_end(s.naked_poor, touch).min(plot_w);
                if right > from {
                    f.hline(from, right, y, 1.0, c.poor);
                    label(f, right, y, name, c.poor);
                }
            }
        }

        // ---- the first brackets' range, by the profile, and the targets out from it
        let price = |x: f64| format_price(x, Some(v.decimals));
        if let (true, Some((h, l))) = (s.ib, profile.ib) {
            f.rect(f.snap(x0 - 4.0), (v.y)(h), 2.0, ((v.y)(l) - (v.y)(h)).max(2.0), c.ib);
            let range = h - l;
            let mut levels = vec![("IBH", h, 0xc0), ("IBL", l, 0xc0)];
            if s.ib_targets && range > 0.0 {
                levels.extend([("IB 1.5x", h + range * 0.5, 0x80), ("IB 2x", h + range, 0x80), ("IB 1.5x", l - range * 0.5, 0x80), ("IB 2x", l - range, 0x80)]);
            }
            for (name, level, alpha) in levels {
                let y = (v.y)(level);
                // Not on a profile too narrow to tell its lines apart.
                if slot_end - x0 >= MIN_IB_LINES && (v.plot.y..=v.plot.bottom()).contains(&y) {
                    f.dashed_line(x0.max(0.0), y, slot_end.min(plot_w), y, hair, c.ib.with_alpha(alpha), 2.0, 3.0);
                    label(f, slot_end.min(plot_w), y, &format!("{name} {}", price(level)), c.ib);
                }
            }
        }

        // ---- runs of single prints named beside their blocks
        let mut named: Vec<(&str, Band, Color)> = Vec::new();
        if s.tails {
            named.extend(profile.tails[0].map(|b| ("BT", b, t.study_up)));
            named.extend(profile.tails[1].map(|b| ("ST", b, t.study_down)));
        }
        if s.singles && s.sp_labels {
            named.extend(profile.singles.iter().map(|b| ("SP", *b, c.va)));
        }
        for (kind, (lo, hi), color) in named {
            let y = (y_top(hi) + y_bottom(lo)) / 2.0;
            if text && (v.plot.y..=v.plot.bottom()).contains(&y) {
                let from = (lo..=hi).map(row_end).fold(x0, f32::max) + 4.0;
                let name = format!("{kind} {}–{} ({})", price(p.grid_low + lo as f64 * p.row_size), price(p.grid_low + (hi + 1) as f64 * p.row_size), hi - lo + 1);
                if slot_end - from >= name.len() as f32 * glyph * 0.9 && from >= 0.0 {
                    f.text(from, y, name, color, Align::Left, Baseline::Middle, label_size, None, Some(v.plot));
                }
            }
        }
        if v.hovered == Some(k) {
            let (y0, y1) = ((v.y)(session.high), (v.y)(session.low));
            f.stroke_rect(f.snap(x0) - 1.0, y0 - 1.0, blocks_right - x0 + 2.0, y1 - y0 + 2.0, 1.0, t.text.with_alpha(0xc0));
        }
        // ---- over the profile: its name and the header stats, read top down
        if text && x0 >= 0.0 {
            let mut lines: Vec<(String, Color)> = Vec::new();
            if s.day_type {
                let forming = profile.developing && session.periods.len() <= s.ib_candles;
                let kind = if forming { Some(("IB forming", 0)) } else { profile.day };
                if let Some((name, dir)) = kind {
                    let mut line = String::from(name);
                    line.push_str(["  ↓", "", "  ↑"][(dir + 1) as usize]);
                    if profile.developing && !forming {
                        line.push_str(" (developing)");
                    }
                    lines.push((line, c.ib));
                }
            }
            let shape = s.stats && s.stat_shape;
            if s.session_header {
                let c = civil(profile.start);
                let name = if profile.name.is_empty() { format!("{} {:02}/{:02}", WEEKDAYS[weekday(profile.start) as usize], c.day, c.month0 + 1) } else { profile.name.to_string() };
                lines.push((name, profile.color.unwrap_or(t.text)));
            }
            if shape {
                lines.push((format!("{} shape", profile.shape), t.text));
            }
            if s.stats && s.stat_range {
                lines.push((format!("R/F {:+} · Range {}", profile.rotation, price(session.high - session.low)), if profile.rotation < 0 { t.study_down } else { t.text.with_alpha(0xb0) }));
            }
            if let (true, true, Some(side)) = (s.stats, s.stat_open, profile.open_vs) {
                lines.push((format!("Open {} pVA", ["below", "inside", "above"][(side + 1) as usize]), t.text.with_alpha(0xb0)));
                let prev = p.list.get(k.wrapping_sub(1)).map(|q| &q.session);
                if let (1 | 2, Some(prev)) = (profile.eighty, prev) {
                    let (arrow, name, level) = if side > 0 { ("↓", "pVAL", prev.val) } else { ("↑", "pVAH", prev.vah) };
                    let done = if profile.eighty == 2 { " ✓" } else { "" };
                    lines.push((format!("80% {arrow} {name} {}{done}", price(level)), c.poc));
                }
            }
            // All of it or none, on a profile too narrow to hold its longest line.
            let widest = lines.iter().map(|(l, _)| l.len()).max().unwrap_or(0) as f32;
            // Room up to the next profile, or the chart's edge after the last.
            let room = p.list.get(k + 1).map_or(plot_w, |q| (v.edge_x)(q.first as f64)) - x0;
            if widest * glyph <= room || !(s.stats || s.day_type) {
                let step = label_size + 2.0;
                let mut y = y_top(top) - 3.0;
                for (line, color) in lines.into_iter().rev() {
                    f.text(x0, y, line, color, Align::Left, Baseline::Bottom, label_size, None, Some(v.plot));
                    y -= step;
                }
            }
        }
        if s.poc_scale && s.vp && s.vp_naked_poc && s.vp_poc && profile.naked.vp_poc.is_none() {
            tags.push(Tag { price: profile.vp_poc, color: c.vp_poc });
        }
    }
    tags
}

/// A row's block on whole device pixels: both edges snapped and the gap taken
/// off the bottom, so every gap between rows is the same width, the odd pixel
/// of a row that falls between pixels going to the block.
fn row_block(f: &Frame, top: f32, bottom: f32, gap: f32) -> (f32, f32) {
    let top = f.snap(top);
    (top, (f.snap(bottom) - top - gap).max(1.0 / f.dpr))
}

/// x where a level traded back into by bar `i` stops: that bar's own column in
/// an expanded profile, else the left edge of the profile it is in, where its
/// blocks start whichever bar printed them.
fn touch_x(v: &View, p: &Profiles, i: usize) -> f32 {
    let at = p.at_bar(i).map(|k| &p.list[k]).filter(|q| !q.expanded).map_or(i, |q| q.first);
    (v.edge_x)(at as f64)
}

/// One profile's volume by row, against the far side of its slot (or under
/// its blocks, from the left), with its own levels.
#[allow(clippy::too_many_arguments)]
fn paint_volume(f: &mut Frame, v: &View, p: &Profiles, s: &Settings, profile: &Profile, x0: f32, slot_end: f32, under: bool) {
    let t = v.theme;
    let c = s.colors(t);
    let hair = 1.0 / f.dpr;
    let col = v.column;
    let length = (profile.widest as f64 * s.vp_width) as f32 * col;
    let anchor = if under { x0 } else { slot_end - hair };
    let mode = if profile.flow.is_none() { VpMode::Total } else { s.vp_mode };
    let rows: Vec<(i64, f64, f64)> = profile
        .session
        .rows
        .iter()
        .enumerate()
        .map(|(i, r)| match &profile.flow {
            Some(flow) => (r.index, flow[i].0, flow[i].1),
            None => (r.index, profile.volume[i], 0.0),
        })
        .collect();
    let busiest = rows.iter().map(|r| r.1 + r.2).fold(0.0, f64::max);
    let widest_delta = rows.iter().map(|r| (r.1 - r.2).abs()).fold(0.0, f64::max);
    if busiest <= 0.0 {
        return;
    }
    let alpha = if under { 0x99 } else { 0xff };
    let label_size = (t.font_px - 3.0).max(7.0);
    for (index, buy, sell) in rows.into_iter().filter(|_| slot_end >= -EDGE) {
        let total = buy + sell;
        if total < busiest * s.vp_bin_filter / 100.0 {
            continue;
        }
        let top = (v.y)(p.grid_low + (index + 1) as f64 * p.row_size);
        let bottom = (v.y)(p.grid_low + index as f64 * p.row_size);
        if bottom < v.plot.y || top > v.plot.bottom() {
            continue;
        }
        let height = bottom - top;
        let gap = if height * f.dpr >= 3.0 { f.snap((height * BLOCK_GAP).within(hair, MAX_GAP)).max(hair) } else { 0.0 };
        let (top, h) = row_block(f, top, bottom, gap);
        // From the anchor outwards: right to left against the slot's end, or left to right.
        let mut bar = |from: f32, w: f32, color: Color| {
            let x = if under { anchor + from } else { anchor - from - w };
            f.rect(x, top, w.max(hair), h, color.with_alpha(alpha));
        };
        let w = length * (total / busiest) as f32;
        match mode {
            VpMode::Standard => {
                // Bought nearest the profile, sold beyond it.
                let wb = w * (buy / total) as f32;
                if under {
                    bar(0.0, wb, c.vp_buy);
                    bar(wb, w - wb, c.vp_sell);
                } else {
                    bar(w - wb, wb, c.vp_buy);
                    bar(0.0, w - wb, c.vp_sell);
                }
            }
            VpMode::Total => bar(0.0, w, c.vp),
            VpMode::Delta => {
                let d = buy - sell;
                let wd = if widest_delta > 0.0 { length * (d.abs() / widest_delta) as f32 } else { 0.0 };
                bar(0.0, wd, if d >= 0.0 { c.vp_buy } else { c.vp_sell });
            }
        }
        if s.vp_labels && !s.vp_hide_text && height >= label_size + 1.0 {
            let value = if mode == VpMode::Delta { buy - sell } else { total };
            let (x, align) = if under { (anchor + 2.0, Align::Left) } else { (anchor - 2.0, Align::Right) };
            f.text(x, (top + bottom) / 2.0, format_turnover(value), c.vp_label, align, Baseline::Middle, label_size, None, Some(v.plot));
        }
    }
    let start = if under { x0 } else { anchor - length };
    let line_end = |naked: bool, touch: Option<usize>| if naked { touch.map_or(v.plot.w, |i| touch_x(v, p, i)) } else { slot_end };
    let text = !s.vp_hide_text;
    if s.vp_poc {
        let y = (v.y)(profile.vp_poc);
        let right = line_end(s.vp_naked_poc, profile.naked.vp_poc).min(v.plot.w);
        f.hline(start, right, y, 1.0, c.vp_poc);
        if text {
            f.text(right - 2.0, y - 2.0, "VPOC", c.vp_poc, Align::Right, Baseline::Bottom, t.font_px - 2.0, None, Some(v.plot));
        }
    }
    if s.vp_va_rays || s.vp_naked_va {
        for (name, level, touch) in [("VAH", profile.vp_vah, profile.naked.vp_vah), ("VAL", profile.vp_val, profile.naked.vp_val)] {
            let y = (v.y)(level);
            let right = line_end(s.vp_naked_va, touch).min(v.plot.w);
            f.dashed_line(start.max(0.0), y, right, y, hair, c.vp_va.with_alpha(0xa0), 2.0, 2.0);
            if text {
                f.text(right - 2.0, y - 2.0, name, c.vp_va, Align::Right, Baseline::Bottom, t.font_px - 2.0, None, Some(v.plot));
            }
        }
    }
}

/// A label for the time axis under each profile: its day, or its month.
pub fn axis_label(period: Period, shown: i64) -> String {
    let c = civil(shown);
    match period {
        Period::Month => format!("{} {}", MONTHS[c.month0 as usize], c.year),
        _ => format!("{} {:02}/{:02}", WEEKDAYS[weekday(shown) as usize], c.day, c.month0 + 1),
    }
}

/// What the page shows about the profile under the pointer, for its menu.
#[derive(Clone, Debug, PartialEq)]
pub struct Hover {
    pub start: i64,
    pub end: i64,
    /// The start of the profile before it and after it, for merging.
    pub prev: Option<i64>,
    pub next: Option<i64>,
    pub expanded: bool,
    pub merged: bool,
    /// The bracket under the pointer, when it is expanded and not the first: where a split falls.
    pub split_at: Option<i64>,
    /// Its levels, named.
    pub prices: Vec<(&'static str, f64)>,
}

/// `bar`: the bar under the pointer, and its time.
pub fn hover(p: &Profiles, s: &Settings, k: usize, bar: Option<(usize, i64)>) -> Option<Hover> {
    let profile = p.list.get(k)?;
    let session = &profile.session;
    let mut prices = vec![("POC", session.poc), ("VAH", session.vah), ("VAL", session.val), ("High", session.high), ("Low", session.low)];
    if let (true, Some((h, l))) = (s.ib, profile.ib) {
        prices.extend([("IB high", h), ("IB low", l)]);
    }
    if s.vp {
        prices.extend([("Volume POC", profile.vp_poc), ("Volume VAH", profile.vp_vah), ("Volume VAL", profile.vp_val)]);
    }
    let split_at = bar.filter(|(b, _)| profile.expanded && *b > profile.first && *b <= profile.last).map(|(_, time)| time);
    Some(Hover {
        start: profile.start,
        end: profile.end,
        prev: k.checked_sub(1).and_then(|j| p.list.get(j)).map(|q| q.start),
        next: p.list.get(k + 1).map(|q| q.start),
        expanded: profile.expanded,
        merged: profile.merged,
        split_at,
        prices,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tradoor_core::time::utc;

    fn bar(i: i64, low: f64, high: f64, volume: f64) -> Candle {
        Candle { open_time: i * HOUR, open: low, high, low, close: high, volume, quote_volume: None, taker_buy: None }
    }

    #[test]
    fn settings_are_read_over_the_defaults_and_nonsense_is_skipped() {
        let s = Settings::parse("blockMode=heatmap;vaPct=68;ibCandles=3;vpOrigin=left;poorColor=#112233;bogus=9;vaPct=999;sessions=0800-1630#ff0000");
        assert_eq!(s.block_mode, BlockMode::HeatMap);
        assert_eq!(s.va_pct, 68.0, "an out-of-range value leaves the last good one");
        assert_eq!(s.ib_candles, 3);
        assert!(!s.vp_right);
        assert_eq!(s.poor_color, Some(Color::hex(0x112233)));
        assert_eq!(Settings::default().va_color, None, "the theme's, until set by hand");
        assert_eq!(s.sessions, vec![Session { start: 480, end: 990, color: Color::hex(0xff0000) }]);
        assert_eq!(Settings::parse(""), Settings::default());
        assert_eq!(Settings::default().sessions.len(), 4, "four sessions to start from");
    }

    #[test]
    fn blocks_between_pixels_keep_every_gap_the_same_width() {
        // A column and a row that fall between pixels, at one and two device pixels a CSS one.
        for dpr in [1.0, 2.0] {
            let bars = day();
            let s = Settings { row_ticks: 10, ..Settings::default() };
            let p = build_day(&bars, &s, &Edits::default());
            let theme = Theme::default();
            let (col, pitch) = (7.3_f32, 5.37_f32);
            let edge = |b: f64| 3.7 + b as f32 * col;
            let y = |price: f64| (130.0 - price) as f32 * pitch;
            let v = View { plot: Rect { x: 0.0, y: 0.0, w: 3000.0, h: 1000.0 }, column: col, char_width: 6.0, theme: &theme, edge_x: &edge, y: &y, bars: &bars, hovered: None, decimals: 1 };
            let mut f = Frame::default();
            f.begin(3000.0, 1000.0, dpr, theme.background);
            paint(&mut f, &v, &p, &s);
            // Each block is two triangles, twelve numbers: its corners read off the first.
            let blocks: Vec<(f32, f32, f32, f32)> = f.positions.chunks(12).filter(|q| q.len() == 12).map(|q| (q[0], q[1], q[2] - q[0], q[5] - q[1])).filter(|&(_, _, w, h)| w > 3.0 && w <= col && h > 2.0 && h <= pitch).collect();
            assert!(blocks.len() > 30, "the day's blocks are drawn: {}", blocks.len());
            let mut gaps_x = Vec::new();
            let mut gaps_y = Vec::new();
            for &(x, y, w, h) in &blocks {
                for &(x2, y2, _, _) in &blocks {
                    if y2 == y && x2 > x && x2 - x < col * 1.5 {
                        gaps_x.push(x2 - x - w);
                    }
                    if x2 == x && y2 > y && y2 - y < pitch * 1.5 {
                        gaps_y.push(y2 - y - h);
                    }
                }
            }
            assert!(!gaps_x.is_empty() && !gaps_y.is_empty());
            assert!(gaps_x.iter().chain(&gaps_y).all(|g| (g - gaps_x[0]).abs() < 1e-3), "one gap at dpr {dpr}: {gaps_x:?} {gaps_y:?}");
        }
    }

    /// Days at prices of their own, the second's traded again on the fourth and the others' never.
    #[test]
    fn a_profile_off_the_left_edge_leaves_only_what_still_reaches_the_chart() {
        let mut bars: Vec<Candle> = Vec::new();
        for (d, base) in [100.0, 200.0, 300.0, 201.0, 320.0].into_iter().enumerate() {
            bars.extend(day().iter().enumerate().map(|(i, b)| Candle { open_time: (d * 24 + i) as i64 * HOUR, open: b.open - 100.0 + base, high: b.high - 100.0 + base, low: b.low - 100.0 + base, close: b.close - 100.0 + base, ..*b }));
        }
        let s = Settings { row_ticks: 10, naked_poc: true, naked_va: true, naked_poor: true, hide_text: true, ..Settings::default() };
        let p = build_day(&bars, &s, &Edits::default());
        assert_eq!(p.list.len(), 5);
        let theme = Theme::default();
        let y = |price: f64| (500.0 - price) as f32 * 2.0;
        let w = 600.0;
        let drawn_with = |first: usize, s: &Settings| {
            let edge = |b: f64| (b - p.list[first].first as f64) as f32 * 2.0 + 1.0;
            let v = View { plot: Rect { x: 0.0, y: 0.0, w, h: 1000.0 }, column: 1.0, char_width: 6.0, theme: &theme, edge_x: &edge, y: &y, bars: &bars, hovered: None, decimals: 1 };
            let mut f = Frame::default();
            f.begin(w, 1000.0, 1.0, theme.background);
            let tags = paint(&mut f, &v, &p, s);
            (f.positions, tags.iter().map(|t| t.price).collect::<Vec<_>>())
        };
        let drawn = |first: usize| drawn_with(first, &s);
        let untouched: Vec<f64> = p.list.iter().filter(|q| q.naked.poc.is_none()).map(|q| q.session.poc).collect();
        assert!(untouched.contains(&p.list[0].session.poc) && !untouched.contains(&p.list[1].session.poc), "the first day's stands, the second's was traded through: {untouched:?}");
        // Scrolled to the last day: every price still naked is tagged as with all on screen.
        let (positions, tags) = drawn(4);
        assert_eq!(tags, untouched);
        assert!(drawn_with(4, &Settings { poc_scale: false, ..s.clone() }).1.is_empty(), "none on the scale, where the reader wants none");
        // A row's blocks are two pixels high here and three wide at most: none of them left of the chart, where the days before are.
        let blocks: Vec<f32> = positions.chunks(12).filter(|q| q.len() == 12 && q[2] - q[0] <= 3.0 && q[5] - q[1] == 2.0).map(|q| q[2]).collect();
        assert!(blocks.len() > 5 && blocks.iter().all(|right| *right > 0.0), "blocks drawn off the chart: {blocks:?}");
    }

    /// A day of hourly brackets: a thin run up, a fat middle, a thin run down.
    fn day() -> Vec<Candle> {
        let mut bars = vec![bar(0, 100.0, 100.5, 10.0)];
        for i in 1..20 {
            bars.push(bar(i, 104.0, 106.0, 50.0));
        }
        bars.push(bar(20, 108.0, 112.0, 10.0));
        bars
    }

    fn build_day(bars: &[Candle], s: &Settings, edits: &Edits) -> Profiles {
        build(bars, Period::Day, 0.1, &[], s, edits).expect("a profile")
    }

    #[test]
    fn profiles_find_the_value_area_single_prints_and_poor_extremes() {
        let mut bars = day();
        // Two brackets at the very top: a poor high.
        bars.push(bar(21, 111.0, 112.0, 10.0));
        let s = Settings { row_ticks: 10, ..Settings::default() };
        let p = build_day(&bars, &s, &Edits::default());
        assert_eq!(p.row_size, 1.0, "ten ticks of 0.1");
        let profile = &p.list[0];
        let session = &profile.session;
        assert!(session.val >= 104.0 && session.vah <= 107.0, "value area around the fat middle: {}–{}", session.val, session.vah);
        assert!(profile.poor_high, "two brackets share the high");
        assert!(!profile.poor_low, "the low is one bracket's");
        let prices = |(lo, hi): Band| (p.grid_low + lo as f64 * p.row_size, p.grid_low + hi as f64 * p.row_size);
        assert_eq!(profile.singles.iter().copied().map(prices).collect::<Vec<_>>(), vec![(108.0, 110.0)], "the run up the middle, not the tail at the bottom");
        assert_eq!(profile.ib, Some((106.0, 100.0)), "the first two brackets' range");
    }

    #[test]
    fn tails_are_two_or_more_single_prints_at_an_end() {
        let s = Settings { row_ticks: 10, ..Settings::default() };
        let p = build_day(&day(), &s, &Edits::default());
        let profile = &p.list[0];
        let prices = |(lo, hi): Band| (p.grid_low + lo as f64 * p.row_size, p.grid_low + hi as f64 * p.row_size);
        assert_eq!(profile.tails[1].map(prices), Some((108.0, 112.0)), "the thin run to the high");
        assert_eq!(profile.tails[0], None, "one row at the low is no tail");
        assert!(profile.singles.is_empty(), "a tail is not a single print up the middle");
    }

    #[test]
    fn labels_are_read_and_drawn() {
        let s = Settings::parse("ibTargets=0;tailLabels=0;spLabels=0;pocTag=0");
        assert!(!s.ib_targets && !s.tails && !s.sp_labels && !s.poc_tag);
        let d = Settings::default();
        assert!(!d.ib && !d.tails && !d.poc_tag && !d.singles && !d.poor, "a clean profile to start with");
        assert!(d.ib_targets && d.sp_labels, "named once their levels are turned on");
        let on = Settings { row_ticks: 10, ..Settings::parse("ib=1;tailLabels=1;pocTag=1;singlePrints=1;poor=1") };

        let mut bars = day();
        bars.push(bar(21, 111.0, 112.0, 10.0));
        let p = build_day(&bars, &on, &Edits::default());
        let theme = Theme::default();
        let edge = |b: f64| b as f32 * 40.0;
        let y = |price: f64| (130.0 - price) as f32 * 20.0;
        let v = View { plot: Rect { x: 0.0, y: 0.0, w: 3000.0, h: 1000.0 }, column: 40.0, char_width: 6.0, theme: &theme, edge_x: &edge, y: &y, bars: &bars, hovered: None, decimals: 1 };
        let mut f = Frame::default();
        f.begin(3000.0, 1000.0, 1.0, theme.background);
        paint(&mut f, &v, &p, &on);
        let texts: Vec<&str> = f.texts.iter().map(|t| t.text.as_str()).collect();
        for want in ["IBH 106.0", "IBL 100.0", "IB 1.5x 109.0", "IB 2x 112.0", "IB 2x 94.0", "SP 108.0–111.0 (3)", "TPOC", "poor high"] {
            assert!(texts.contains(&want), "{want} in {texts:?}");
        }
    }

    #[test]
    fn header_stats_read_shape_rotation_open_and_the_eighty_percent_rule() {
        let mut bars = day();
        // Opens above yesterday's value area, closes back in it for two hours, then trades to its low.
        bars.extend([bar(24, 109.0, 110.0, 10.0), bar(25, 105.0, 106.0, 10.0), bar(26, 105.0, 106.0, 10.0), bar(27, 103.0, 106.0, 10.0)]);
        let s = Settings { row_ticks: 10, ..Settings::default() };
        let p = build_day(&bars, &s, &Edits::default());
        let (first, next) = (&p.list[0], &p.list[1]);
        assert!(first.session.val > 103.0 && first.session.vah < 109.0, "{} {}", first.session.val, first.session.vah);
        assert_eq!((first.open_vs, first.eighty), (None, 0), "nothing before the first");
        assert_eq!(next.open_vs, Some(1), "opened above");
        assert_eq!(next.eighty, 2, "armed, then on to the far side");
        assert_eq!(next.rotation, -3, "highs -1 0 0, lows -1 0 -1");

        let mut armed = day();
        armed.extend([bar(24, 109.0, 110.0, 10.0), bar(25, 105.0, 106.0, 10.0), bar(26, 105.0, 106.0, 10.0)]);
        assert_eq!(build_day(&armed, &s, &Edits::default()).list[1].eighty, 1, "armed, not reached");
        let mut once = day();
        once.extend([bar(24, 109.0, 110.0, 10.0), bar(25, 105.0, 106.0, 10.0), bar(26, 103.0, 110.0, 10.0)]);
        assert_eq!(build_day(&once, &s, &Edits::default()).list[1].eighty, 0, "an hour back inside comes first");
    }

    #[test]
    fn shapes_from_where_the_brackets_sit() {
        let s = Settings { row_ticks: 10, ..Settings::default() };
        let shape = |bars: Vec<Candle>| build_day(&bars, &s, &Edits::default()).list[0].shape;
        // Most of the brackets high in the range.
        let mut p = vec![bar(0, 100.0, 110.0, 1.0)];
        p.extend((1..12).map(|i| bar(i, 107.0, 110.0, 1.0)));
        assert_eq!(shape(p), "P");
        let mut b = vec![bar(0, 100.0, 110.0, 1.0)];
        b.extend((1..12).map(|i| bar(i, 100.0, 103.0, 1.0)));
        assert_eq!(shape(b), "b");
        let mut d = vec![bar(0, 100.0, 110.0, 1.0)];
        d.extend((1..12).map(|i| bar(i, 104.0, 106.0, 1.0)));
        assert_eq!(shape(d), "D");
        // Two distributions with one bracket between them.
        let mut dd: Vec<Candle> = (0..6).map(|i| bar(i, 100.0, 102.0, 1.0)).collect();
        dd.push(bar(6, 102.5, 107.5, 1.0));
        dd.extend((7..13).map(|i| bar(i, 108.0, 110.0, 1.0)));
        assert_eq!(shape(dd), "DD");
    }

    #[test]
    fn header_stats_are_drawn_over_the_profile_when_on() {
        let mut bars = day();
        bars.extend([bar(24, 109.0, 110.0, 10.0), bar(25, 105.0, 106.0, 10.0), bar(26, 105.0, 106.0, 10.0), bar(27, 103.0, 106.0, 10.0)]);
        let texts = |raw: &str| {
            let s = Settings { row_ticks: 10, ..Settings::parse(raw) };
            let p = build_day(&bars, &s, &Edits::default());
            let theme = Theme::default();
            let edge = |b: f64| b as f32 * 40.0;
            let y = |price: f64| (130.0 - price) as f32 * 20.0;
            let v = View { plot: Rect { x: 0.0, y: 0.0, w: 3000.0, h: 1000.0 }, column: 40.0, char_width: 6.0, theme: &theme, edge_x: &edge, y: &y, bars: &bars, hovered: None, decimals: 1 };
            let mut f = Frame::default();
            f.begin(3000.0, 1000.0, 1.0, theme.background);
            paint(&mut f, &v, &p, &s);
            f.texts.iter().map(|t| t.text.clone()).collect::<Vec<String>>()
        };
        let on = texts("stats=1");
        for want in ["R/F -3 · Range 7.0", "Open above pVA"] {
            assert!(on.iter().any(|t| t == want), "{want} in {on:?}");
        }
        assert!(on.iter().any(|t| t.starts_with("80% ↓ pVAL ") && t.ends_with('✓')), "{on:?}");
        assert!(on.iter().any(|t| t.ends_with(" shape")), "{on:?}");
        assert!(!texts("").iter().any(|t| t.contains("pVA") || t.contains("R/F")), "off by default");
        assert!(!texts("stats=1;statOpen=0").iter().any(|t| t.contains("pVA")), "each line on its own");
    }

    #[test]
    fn day_types_from_the_initial_balance_and_how_far_past_it() {
        let s = Settings { row_ticks: 10, ..Settings::default() };
        // Bars of one day, `(low, high)` an hour each, closing at their high.
        let day = |d: i64, spans: &[(f64, f64)]| -> Vec<Candle> { spans.iter().enumerate().map(|(i, &(lo, hi))| bar(d * 24 + i as i64, lo, hi, 1.0)).collect() };
        let kind = |bars: Vec<Candle>| build_day(&bars, &s, &Edits::default()).list.last().unwrap().day;
        assert_eq!(kind(day(0, &[(100.0, 110.0), (100.0, 110.0), (102.0, 108.0), (102.0, 108.0)])), Some(("Normal", 0)), "never left its initial balance");
        assert_eq!(kind(day(0, &[(100.0, 102.0), (100.0, 102.0), (101.0, 104.0), (103.0, 106.0), (105.0, 108.0), (107.0, 110.0)])), Some(("Trend", 1)), "five IBs high, closed at the top");
        assert_eq!(kind(day(0, &[(100.0, 106.0), (100.0, 106.0), (104.0, 108.0)])), Some(("Normal Variation", 1)));
        assert_eq!(kind(day(0, &[(100.0, 104.0), (100.0, 104.0), (103.0, 106.0), (98.0, 102.0)])), Some(("Neutral Center", 0)), "both ways, closed mid-range");
        assert_eq!(kind(day(0, &[(100.0, 104.0), (100.0, 104.0), (98.0, 101.0), (101.0, 108.0)])), Some(("Neutral Extreme", 1)), "both ways, closed at the high");
        let dd = day(0, &[(100.0, 105.0), (100.0, 105.0), (101.0, 104.0), (105.5, 107.5), (108.0, 110.0), (108.0, 110.0), (108.0, 110.0)]);
        assert_eq!(kind(dd), Some(("Double Distribution", 1)), "two distributions, single prints between");
        // Three days of ten-wide initial balances, then one of two that stays inside it.
        let mut quiet: Vec<Candle> = (0..3).flat_map(|d| day(d, &[(100.0, 110.0), (100.0, 110.0), (102.0, 108.0)])).collect();
        quiet.extend(day(3, &[(104.0, 106.0), (104.0, 106.0), (104.5, 105.5)]));
        assert_eq!(kind(quiet), Some(("Non-trend", 0)), "narrow against the usual");
        let weekly = build(&day(0, &[(100.0, 102.0), (100.0, 102.0), (102.0, 110.0)]), Period::Week, 0.1, &[], &s, &Edits::default()).unwrap();
        assert_eq!(weekly.list[0].day, None, "a day's type is a daily profile's alone");
    }

    #[test]
    fn the_day_type_is_drawn_over_the_day_and_says_while_it_develops() {
        let texts = |bars: &[Candle]| {
            let s = Settings { row_ticks: 10, day_type: true, ..Settings::default() };
            let p = build_day(bars, &s, &Edits::default());
            let theme = Theme::default();
            let edge = |b: f64| b as f32 * 40.0;
            let y = |price: f64| (130.0 - price) as f32 * 20.0;
            let v = View { plot: Rect { x: 0.0, y: 0.0, w: 3000.0, h: 1000.0 }, column: 40.0, char_width: 6.0, theme: &theme, edge_x: &edge, y: &y, bars, hovered: None, decimals: 1 };
            let mut f = Frame::default();
            f.begin(3000.0, 1000.0, 1.0, theme.background);
            paint(&mut f, &v, &p, &s);
            f.texts.iter().map(|t| t.text.clone()).collect::<Vec<String>>()
        };
        let trend: Vec<Candle> = [(100.0, 102.0), (100.0, 102.0), (101.0, 106.0), (105.0, 110.0)].iter().enumerate().map(|(i, &(lo, hi))| bar(i as i64, lo, hi, 1.0)).collect();
        assert!(texts(&trend).iter().any(|t| t == "Trend  ↑ (developing)"), "{:?}", texts(&trend));
        assert!(texts(&trend[..2]).iter().any(|t| t == "IB forming"));
        let mut done = trend.clone();
        done.push(bar(23, 109.0, 110.0, 1.0));
        done.push(bar(24, 109.0, 110.0, 1.0));
        assert!(texts(&done).iter().any(|t| t == "Trend  ↑"), "a day over is no longer developing: {:?}", texts(&done));
    }

    #[test]
    fn no_label_is_cut_at_the_left_edge() {
        let mut bars = day();
        bars.push(bar(21, 111.0, 112.0, 10.0));
        let s = Settings { row_ticks: 10, stats: true, day_type: true, session_header: true, ib: true, poor: true, ..Settings::default() };
        let p = build_day(&bars, &s, &Edits::default());
        let theme = Theme::default();
        let y = |price: f64| (130.0 - price) as f32 * 20.0;
        let drawn = |shift: f32| {
            let edge = move |b: f64| b as f32 * 40.0 - shift;
            let v = View { plot: Rect { x: 0.0, y: 0.0, w: 3000.0, h: 1000.0 }, column: 40.0, char_width: 6.0, theme: &theme, edge_x: &edge, y: &y, bars: &bars, hovered: None, decimals: 1 };
            let mut f = Frame::default();
            f.begin(3000.0, 1000.0, 1.0, theme.background);
            paint(&mut f, &v, &p, &s);
            f.texts.iter().map(|t| (t.text.clone(), t.x)).collect::<Vec<(String, f32)>>()
        };
        assert!(drawn(0.0).iter().any(|(t, _)| t.starts_with("IBH")), "{:?}", drawn(0.0));
        // The profile slid off the left bit by bit: no label ever starts left of the plot.
        let glyph = 6.0 * (theme.font_px - 2.0) / theme.font_px;
        for shift in (0..1200).step_by(10) {
            for (t, x) in drawn(shift as f32) {
                let right_aligned = t.starts_with("IB") || t == "poor high" || t == "VAH" || t == "VAL" || t == "POC";
                let left = if right_aligned { x - t.len() as f32 * glyph } else { x };
                assert!(left >= -1.0, "{t} starts at {left}, slid {shift}");
            }
        }
    }

    #[test]
    fn single_prints_stay_naked_row_by_row() {
        let mut bars = day();
        bars.push(bar(21, 111.0, 112.0, 10.0));
        // The next day trades into the run's top row only.
        bars.push(bar(24, 110.5, 115.0, 10.0));
        let s = Settings { row_ticks: 10, ..Settings::default() };
        let p = build_day(&bars, &s, &Edits::default());
        assert_eq!(p.list[0].naked.singles, vec![None, None, Some(22)], "the rows below it carry on");
    }

    #[test]
    fn a_level_traded_into_by_a_later_profile_stops_at_its_left_edge() {
        let mut bars = day();
        for i in 24..30 {
            bars.push(bar(i, 109.0, 115.0, 5.0));
        }
        let s = Settings { row_ticks: 10, ..Settings::default() };
        let p = build_day(&bars, &s, &Edits::default());
        let next = &p.list[1];
        let theme = Theme::default();
        let edge = |b: f64| b as f32 * 10.0;
        let y = |_: f64| 0.0;
        let v = View { plot: Rect { x: 0.0, y: 0.0, w: 1000.0, h: 500.0 }, column: 10.0, char_width: 6.0, theme: &theme, edge_x: &edge, y: &y, bars: &bars, hovered: None, decimals: 1 };
        assert_eq!(touch_x(&v, &p, next.first + 3), edge(next.first as f64), "where its blocks start, not partway into them");
    }

    #[test]
    fn profiles_stand_side_by_side_at_their_own_widths() {
        let mut bars = day();
        for i in 24..30 {
            bars.push(bar(i, 110.0, 115.0, 5.0));
        }
        let s = Settings { row_ticks: 10, spacing: 3, ..Settings::default() };
        let p = build_day(&bars, &s, &Edits::default());
        assert_eq!(p.list.len(), 2);
        let (a, b) = (&p.list[0], &p.list[1]);
        assert_eq!(a.columns, (a.widest + 3) as f64, "its widest row and the space after it");
        assert_eq!(p.warp, vec![(0.0, 0.0), (21.0, a.columns), (27.0, a.columns + b.columns)]);
        let expanded = build_day(&bars, &s, &Edits { expanded: vec![0], ..Edits::default() });
        assert_eq!(expanded.list[0].columns, 21.0 + 3.0, "expanded, a column a bracket");
    }

    #[test]
    fn a_level_stays_naked_until_a_later_bar_trades_back_to_it() {
        let mut bars = day();
        // The next day stays above the value area, then comes back down to it.
        for i in 24..30 {
            bars.push(bar(i, 110.0, 115.0, 5.0));
        }
        bars.push(bar(30, 104.5, 111.0, 5.0));
        let p = build_day(&bars, &Settings { row_ticks: 10, ..Settings::default() }, &Edits::default());
        assert_eq!(p.list[0].naked.poc, Some(bars.len() - 1), "the POC is naked until the last bar reaches it");
        assert_eq!(p.list[1].naked.poc, None, "today's POC has nothing after it yet");
    }

    #[test]
    fn profiles_merge_and_split_by_hand() {
        let mut bars = day();
        for i in 24..30 {
            bars.push(bar(i, 110.0, 115.0, 5.0));
        }
        let s = Settings { row_ticks: 10, ..Settings::default() };
        let merged = build_day(&bars, &s, &Edits { merged: vec![DAY], ..Edits::default() });
        assert_eq!(merged.list.len(), 1, "the second day joined to the first");
        assert!(merged.list[0].merged && merged.list[0].session.periods.len() == bars.len());
        let split = build_day(&bars, &s, &Edits { splits: vec![10 * HOUR], ..Edits::default() });
        assert_eq!(split.list.len(), 3);
        assert_eq!((split.list[0].start, split.list[1].start, split.list[1].session.periods.len()), (0, 10 * HOUR, 11));
    }

    #[test]
    fn sessions_follow_london_and_new_york_summer_time() {
        // 2026-01-15, winter in both; 2026-07-15, summer in both; 2026-03-16,
        // between New York's change (8 March) and London's (29 March).
        let winter = utc(2026, 0, 15);
        let summer = utc(2026, 6, 15);
        let gap = utc(2026, 2, 16);
        assert_eq!(london(winter), (480, 990));
        assert_eq!(london(summer), (420, 930));
        assert_eq!(new_york(winter), (870, 1260));
        assert_eq!(new_york(summer), (810, 1200));
        assert_eq!((london(gap), new_york(gap).0), ((480, 990), 810));
        let day = windows(Period::Intraday, &[], winter, winter);
        let names: Vec<_> = day.iter().filter(|w| w.start >= winter).map(|w| (w.name, (w.start - winter) / MINUTE, (w.end - winter) / MINUTE)).collect();
        assert_eq!(names, vec![("Asia", 0, 480), ("London", 480, 870), ("New York", 870, 1440)]);
    }

    #[test]
    fn custom_sessions_run_past_midnight_and_bars_outside_any_belong_to_none() {
        let s = Settings { row_ticks: 10, sessions: Session::parse_list("2200-0200#ffffff"), ..Settings::default() };
        let bars: Vec<Candle> = (0..48).map(|i| bar(i, 100.0 + (i % 5) as f64, 102.0 + (i % 5) as f64, 1.0)).collect();
        let p = build(&bars, Period::Custom, 0.1, &[], &s, &Edits::default()).unwrap();
        let spans: Vec<_> = p.list.iter().map(|q| (q.first, q.last)).collect();
        assert_eq!(spans, vec![(0, 1), (22, 25), (46, 47)], "22:00 to 02:00, the day before's into this one");
    }

    #[test]
    fn the_tick_is_read_off_the_prices() {
        let bars: Vec<Candle> = (0..50).map(|i| Candle { open_time: i, open: 100.0 + i as f64 * 0.1, high: 101.5, low: 99.3, close: 100.2, volume: 1.0, quote_volume: None, taker_buy: None }).collect();
        assert!((infer_tick(&bars, 2) - 0.1).abs() < 1e-12, "two decimals shown, a tenth traded");
        let halves: Vec<Candle> = bars.iter().map(|b| Candle { open: 100.5, high: 101.5, low: 99.0, close: 100.0, ..*b }).collect();
        assert!((infer_tick(&halves, 2) - 0.5).abs() < 1e-12);
    }

    #[test]
    fn auto_rows_cut_a_median_day_into_about_forty() {
        // Days of 2,500 on a 0.1 tick: 50 a row, 500 ticks — a common BTC setting.
        let bars: Vec<Candle> = (0..72).map(|i| bar(i, 60_000.0, 62_500.0, 1.0)).collect();
        assert!((row_size(&bars, 0.1, 0) - 50.0).abs() < 1e-9);
        assert!((row_size(&bars, 0.1, 250) - 25.0).abs() < 1e-9);
    }

    #[test]
    fn volume_profiles_split_buying_from_selling_when_the_footprint_has_every_bracket() {
        let bars: Vec<Candle> = (0..4).map(|i| bar(i, 100.0, 101.9, 10.0)).collect();
        let flow: Vec<footprint::Bar> = bars.iter().map(|b| footprint::Bar { time: b.open_time, levels: vec![(100.0, 3.0, 1.0), (101.0, 1.0, 5.0)], ..footprint::Bar::default() }).collect();
        let s = Settings { row_ticks: 10, vp: true, ..Settings::default() };
        let p = build(&bars, Period::Day, 0.1, &flow, &s, &Edits::default()).unwrap();
        assert_eq!(p.list[0].flow, Some(vec![(12.0, 4.0), (4.0, 20.0)]));
        assert!((p.list[0].vp_poc - 101.5).abs() < 1e-9, "most traded at 101");
        let partial = build(&bars, Period::Day, 0.1, &flow[1..], &s, &Edits::default()).unwrap();
        assert_eq!(partial.list[0].flow, None, "one bracket missing: no flow");
    }
}
