// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto and contributors, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

//! Indicators a reader adds to the chart.
//!
//! Studies sharing a `group` share a pane: a pane has one price scale, and mixing
//! scales is how RSI ends up a flat line beside a MACD measured in dollars.

use crate::format::{fixed, plain};
use crate::indicators::{self, Series};
use crate::line::Line;
use crate::time::{london, new_york, weekday, week_index, month_index, year_of, DAY, HOUR, MINUTE};
use crate::Candle;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StudyKind {
    Ema,
    Sma,
    Bb,
    Rsi,
    StochRsi,
    Macd,
    Atr,
    Keltner,
    /// A stop trailing price by a multiple of ATR, turning to the other side when a close crosses it.
    Supertrend,
    Ichimoku,
    Sessions,
    Moon,
    VolumeDelta,
    /// Cumulative volume delta: a running sum of each bar's, started again as its anchor turns over.
    Cvd,
    VisibleProfile,
    /// The server's estimated liquidations by price, against an edge of the price pane.
    LiqLevels,
    KeyLevels,
    Avwap,
    Vwap,
    VwapLevels,
    SwingMap,
    OpenInterest,
    Flow,
    /// One of the reader's own formulas (crates/frost-script): its lines come worked out, from the page.
    Formula,
}

impl StudyKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ema => "ema",
            Self::Sma => "sma",
            Self::Bb => "bb",
            Self::Rsi => "rsi",
            Self::StochRsi => "stochrsi",
            Self::Macd => "macd",
            Self::Atr => "atr",
            Self::Keltner => "keltner",
            Self::Supertrend => "supertrend",
            Self::Ichimoku => "ichimoku",
            Self::Sessions => "sessions",
            Self::Moon => "moon",
            Self::VolumeDelta => "volumedelta",
            Self::Cvd => "cvd",
            Self::VisibleProfile => "vpvr",
            Self::LiqLevels => "liqmap",
            Self::KeyLevels => "keylevels",
            Self::Avwap => "avwap",
            Self::Vwap => "vwap",
            Self::VwapLevels => "vwaplevels",
            Self::SwingMap => "swingmap",
            Self::OpenInterest => "oi",
            Self::Flow => "flow",
            Self::Formula => "formula",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Group {
    Price,
    Pct,
    /// Stoch RSI in a pane of its own, apart from RSI's, when the chart says so.
    Stoch,
    Macd,
    Atr,
    /// Open interest: its own pane, in coins or dollars.
    Oi,
    /// Bought less sold, in coins.
    Delta,
    /// Bought less sold, added up: far larger than one bar's, so a pane apart from `Delta`.
    Cvd,
    /// A VWAP of volume, in coins: no price, so a pane of its own.
    Volume,
    /// A formula's own pane: one each, by its place among the chart's formulas.
    Formula(u8),
}

/// The panes formulas draw in, by name, and their lines', fills' and marks' keys: one each for
/// as many as a script may draw (32 lines, 16 fills, 16 marks), and a line more for its candles' close.
pub const FORMULA_PANES: [&str; 8] = ["fx0", "fx1", "fx2", "fx3", "fx4", "fx5", "fx6", "fx7"];
pub const FORMULA_LINES: [&str; 33] = ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10", "p11", "p12", "p13", "p14", "p15", "p16", "p17", "p18", "p19", "p20", "p21", "p22", "p23", "p24", "p25", "p26", "p27", "p28", "p29", "p30", "p31", "p32"];
pub const FORMULA_FILLS: [&str; 16] = ["f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12", "f13", "f14", "f15"];
pub const FORMULA_MARKS: [&str; 16] = ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11", "m12", "m13", "m14", "m15"];

impl Group {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Price => "price",
            Self::Pct => "pct",
            Self::Stoch => "stoch",
            Self::Macd => "macd",
            Self::Atr => "atr",
            Self::Oi => "oi",
            Self::Delta => "delta",
            Self::Cvd => "cvd",
            Self::Volume => "vol",
            Self::Formula(n) => FORMULA_PANES[usize::from(n) % FORMULA_PANES.len()],
        }
    }
}

pub struct StudyParam {
    pub name: &'static str,
    pub default: f64,
    pub min: f64,
    pub max: f64,
    /// What a value moves by: whole for a length, finer for a multiplier.
    pub step: f64,
}

/// What the engine needs of a study: the page's own catalogue
/// (web/src/lib/study-schema) names and describes it, in the picker's chunk
/// rather than in the wasm every chart waits for.
pub struct StudyDefinition {
    pub kind: StudyKind,
    pub short: &'static str,
    pub group: Group,
    pub params: &'static [StudyParam],
}

const fn p(name: &'static str, default: u32, min: u32, max: u32) -> StudyParam {
    StudyParam { name, default: default as f64, min: min as f64, max: max as f64, step: 1.0 }
}

/// A multiplier, in tenths.
const fn x(name: &'static str, default: f64, min: f64) -> StudyParam {
    StudyParam { name, default, min, max: 10.0, step: 0.1 }
}

/// What `vwap`'s first parameter starts it from.
const VWAP_ANCHORS: [&str; 5] = ["Session", "Week", "Month", "Year", "Quarter"];
/// The bars `vwap`'s `timeframe` works it out on, folded from the chart's: the first is the chart's own.
const VWAP_TIMEFRAMES: [(i64, &str); 13] = [(0, ""), (MINUTE, "1m"), (3 * MINUTE, "3m"), (5 * MINUTE, "5m"), (15 * MINUTE, "15m"), (30 * MINUTE, "30m"), (HOUR, "1h"), (2 * HOUR, "2h"), (4 * HOUR, "4h"), (6 * HOUR, "6h"), (12 * HOUR, "12h"), (DAY, "1D"), (7 * DAY, "1W")];
/// The last period's levels, as the chart labels them: `pMVAH` is last month's.
const VWAP_PREVIOUS: [[&str; 3]; 5] = [["pDVAH", "pDVWAP", "pDVAL"], ["pWVAH", "pWVWAP", "pWVAL"], ["pMVAH", "pMVWAP", "pMVAL"], ["pYVAH", "pYVWAP", "pYVAL"], ["pQVAH", "pQVWAP", "pQVAL"]];

/// The colours a formula names (crates/frost-script): its line, and the shade of a fill in it.
pub const FORMULA_COLORS: [(&str, &str, &str); 12] = [
    ("green", "#26a69a", "#26a69a26"),
    ("lime", "#aafd35", "#aafd3526"),
    ("red", "#ff4d5f", "#ff4d5f26"),
    ("orange", "#ff9800", "#ff980026"),
    ("yellow", "#ffeb3b", "#ffeb3b26"),
    ("blue", "#2962ff", "#2962ff1f"),
    ("aqua", "#00bcd4", "#00bcd426"),
    ("teal", "#009688", "#00968826"),
    ("purple", "#b388ff", "#b388ff26"),
    ("pink", "#f06292", "#f0629226"),
    ("white", "#e8e8e8", "#e8e8e81f"),
    ("gray", "#787b86", "#787b8626"),
];

pub static STUDIES: [StudyDefinition; 23] = [
    StudyDefinition { kind: StudyKind::Ema, short: "EMA", group: Group::Price, params: &[p("length", 50, 2, 1000)] },
    StudyDefinition { kind: StudyKind::Sma, short: "SMA", group: Group::Price, params: &[p("length", 50, 2, 1000)] },
    StudyDefinition { kind: StudyKind::Bb, short: "BB", group: Group::Price, params: &[p("length", 20, 2, 1000), x("mult", 2.0, 0.1)] },
    StudyDefinition { kind: StudyKind::Keltner, short: "KC", group: Group::Price, params: &[p("length", 20, 2, 1000), x("mult", 2.0, 0.1), p("atr", 10, 1, 1000)] },
    // `source` a place in `source_price`, 5 (H+L)/2, no volume; `method` 0 Wilder's ATR, 1 an SMA of true range.
    StudyDefinition { kind: StudyKind::Supertrend, short: "SuperTrend", group: Group::Price, params: &[p("length", 10, 1, 1000), x("mult", 3.0, 0.1), p("source", 5, 0, 7), p("method", 0, 0, 1)] },
    StudyDefinition { kind: StudyKind::Ichimoku, short: "Ichimoku", group: Group::Price, params: &[p("conversion", 9, 1, 1000), p("base", 26, 1, 1000), p("span", 52, 1, 1000), p("shift", 26, 1, 500)] },
    StudyDefinition { kind: StudyKind::Rsi, short: "RSI", group: Group::Pct, params: &[p("length", 14, 2, 1000)] },
    StudyDefinition { kind: StudyKind::StochRsi, short: "Stoch RSI", group: Group::Pct, params: &[p("rsi", 14, 2, 1000), p("stoch", 14, 2, 1000), p("k", 3, 1, 100), p("d", 3, 1, 100)] },
    StudyDefinition { kind: StudyKind::Macd, short: "MACD", group: Group::Macd, params: &[p("fast", 12, 1, 1000), p("slow", 26, 2, 1000), p("signal", 9, 1, 1000)] },
    StudyDefinition { kind: StudyKind::KeyLevels, short: "Key Levels", group: Group::Price, params: &[] },
    // A band of 0 is not drawn. `source` 0 is (H+L+C)/3 (`source_price`), 8 volume; `offset` moves the lines by bars;
    // `mode` 1 makes the bands percent of the VWAP; `hide` 1 draws nothing on daily bars and longer;
    // `timeframe` is a place in VWAP_TIMEFRAMES; `wait` 1 moves only as a bar of it closes.
    StudyDefinition {
        kind: StudyKind::Vwap,
        short: "VWAP",
        group: Group::Price,
        params: &[p("anchor", 0, 0, 4), x("band1", 1.0, 0.0), x("band2", 0.0, 0.0), x("band3", 0.0, 0.0), p("source", 0, 0, 8), StudyParam { name: "offset", default: 0.0, min: -500.0, max: 500.0, step: 1.0 }, p("mode", 0, 0, 1), p("hide", 0, 0, 1), p("timeframe", 0, 0, 12), p("wait", 1, 0, 1)],
    },
    // `periods` a bit each for the day, week, month, quarter and year; `previous` 1 labels the last of each too.
    StudyDefinition { kind: StudyKind::VwapLevels, short: "VWAP Levels", group: Group::Price, params: &[p("periods", 30, 1, 31), p("previous", 1, 0, 1), x("band", 1.0, 0.1)] },
    StudyDefinition { kind: StudyKind::Avwap, short: "Multi-VWAP", group: Group::Price, params: &[] },
    StudyDefinition { kind: StudyKind::SwingMap, short: "Swings", group: Group::Price, params: &[p("left", 5, 1, 100), p("right", 5, 1, 100)] },
    StudyDefinition { kind: StudyKind::Flow, short: "Flow", group: Group::Price, params: &[] },
    StudyDefinition { kind: StudyKind::Sessions, short: "Sessions", group: Group::Price, params: &[] },
    StudyDefinition { kind: StudyKind::Moon, short: "Moon", group: Group::Price, params: &[] },
    // `view` 0 each bar's, 1 cumulative.
    StudyDefinition { kind: StudyKind::VolumeDelta, short: "Vol Delta", group: Group::Delta, params: &[p("view", 0, 0, 1)] },
    // `reset` 0 never, else one more than a place in VWAP_ANCHORS; `view` 0 a line, 1 candles, 2 delta bars;
    // `smooth` an EMA's length, 0 none; `divergence` 0 off, 1 regular, 2 regular + hidden;
    // `pivot` bars each side for a confirmed swing (2..=8); `table` 0 off, 1 on.
    StudyDefinition {
        kind: StudyKind::Cvd,
        short: "CVD",
        group: Group::Cvd,
        params: &[p("reset", 0, 0, 5), p("view", 0, 0, 2), p("smooth", 0, 0, 1000), p("divergence", 1, 0, 2), p("pivot", 3, 2, 8), p("table", 1, 0, 1)],
    },
    // `side` 0 against the right edge, 1 the left.
    StudyDefinition { kind: StudyKind::VisibleProfile, short: "VPVR", group: Group::Price, params: &[p("rows", 24, 5, 200), p("va", 70, 1, 100), p("width", 30, 5, 90), p("side", 0, 0, 1)] },
    // `window` a place in 12h, 1d, 3d, 7d, 14d, 30d; `lev` 0 every assumed leverage, 1 5–10×, 2 20–25×, 3 50–100×; `side` 0 the right edge, 1 the left.
    StudyDefinition { kind: StudyKind::LiqLevels, short: "Liq Levels", group: Group::Price, params: &[p("window", 1, 0, 5), p("width", 25, 5, 90), p("side", 0, 0, 1), p("lev", 0, 0, 3)] },
    StudyDefinition { kind: StudyKind::Atr, short: "ATR", group: Group::Atr, params: &[p("length", 14, 2, 1000)] },
    // `venues` is a bit per venue in the server's order; `measure` 0 coins, 1 dollars; `view` 0 candles, 1 line.
    StudyDefinition { kind: StudyKind::OpenInterest, short: "Aggregated OI", group: Group::Oi, params: &[p("venues", OI_ALL_VENUES, 1, (1 << OI_VENUES.len()) - 1), p("measure", 0, 0, 1), p("view", 0, 0, 1)] },
];

/// The liquidation map's windows, as the server names them.
pub const LIQ_WINDOWS: [&str; 6] = ["12h", "1d", "3d", "7d", "14d", "30d"];

/// One bit per open interest venue, as web/src/engine/open-interest lists them: new ones only ever added at the end.
pub const OI_VENUES: [&str; 18] = ["binance-usdt", "bybit-usdt", "okx-usdt", "deribit-usd", "hyperliquid-usd", "binance-usd", "bybit-usd", "okx-usd", "blofin-usdt", "binance-usdc", "bybit-usdc", "bitfinex-usdt", "kraken-usd", "htx-usdt", "htx-usd", "gate-usdt", "bitget-usdt", "bitget-usdc"];
/// All that a total is made of, the server's `OiVenue::TOTAL`: Binance, Bybit, OKX,
/// Hyperliquid, Gate and Bitget. The rest can be ticked.
pub const OI_ALL_VENUES: u32 = 0x386f7;

/// Every venue there was when a study was saved with them all (the first 8, then 9, 12 and 15) is the total now.
pub fn oi_venues(bits: u32) -> u32 {
    if matches!(bits, 0xff | 0x1ff | 0xfff | 0x7fff) { OI_ALL_VENUES } else { bits }
}

pub fn definition(kind: &str) -> Option<&'static StudyDefinition> {
    STUDIES.iter().find(|d| d.kind.as_str() == kind)
}

#[derive(Clone, Debug, PartialEq)]
pub struct StudySpec {
    pub kind: StudyKind,
    pub params: Vec<f64>,
}

/// A name and its numbers, each after a `mark`: `ema:50`, `EMA 50`.
fn listed(name: &str, numbers: &[f64], mark: char) -> String {
    let mut out = name.to_string();
    for v in numbers {
        out.push(mark);
        out += &plain(*v);
    }
    out
}

impl StudySpec {
    fn def(&self) -> &'static StudyDefinition {
        STUDIES.iter().find(|d| d.kind == self.kind).unwrap()
    }

    /// Its `i`th parameter, or the definition's default.
    fn number(&self, i: usize) -> f64 {
        self.params.get(i).copied().unwrap_or(self.def().params.get(i).map_or(0.0, |p| p.default))
    }

    fn param(&self, i: usize) -> usize {
        self.number(i) as usize
    }

    /// `ema:50` — the id AND the wire format: what localStorage holds and what a
    /// legend row is keyed by, so a study cannot be added twice under two names.
    /// The inputs VWAP gained after its first four are written only where set, so
    /// the ids charts already hold still name it (`studyId` in web/src/lib/study-schema).
    pub fn id(&self) -> String {
        let defaults = self.def().params;
        let mut n = self.params.len();
        let kept = match self.kind {
            StudyKind::Vwap => 4,
            StudyKind::Cvd => 3,
            _ => n,
        };
        while n > kept && defaults.get(n - 1).is_some_and(|d| d.default == self.params[n - 1]) {
            n -= 1;
        }
        listed(self.kind.as_str(), &self.params[..n], ':')
    }

    /// `EMA 50`, `Stoch RSI 14 14 3 3`.
    pub fn label(&self) -> String {
        let short = self.def().short;
        if self.kind == StudyKind::OpenInterest {
            let venues = oi_venues(self.params.first().map_or(OI_ALL_VENUES, |v| *v as u32));
            let measure = if self.param(1) == 1 { "USD" } else { "Coins" };
            let view = if self.param(2) == 1 { "Line" } else { "Candles" };
            let count = if venues == OI_ALL_VENUES { String::new() } else { format!(" · {} venues", venues.count_ones()) };
            return format!("{short} {measure} {view}{count}");
        }
        if self.kind == StudyKind::VolumeDelta {
            return if self.param(0) == 1 { "CVD".to_string() } else { short.to_string() };
        }
        if self.kind == StudyKind::Cvd {
            let mut label = short.to_string();
            if let Some(anchor) = self.param(0).min(5).checked_sub(1) {
                label += " ";
                label += VWAP_ANCHORS[anchor];
            }
            if self.param(2) > 0 {
                label += &format!(" · EMA {}", self.param(2));
            }
            return label;
        }
        if self.kind == StudyKind::VisibleProfile {
            return listed(short, &[self.param(0) as f64], ' ');
        }
        if self.kind == StudyKind::LiqLevels {
            return format!("{short} {}", LIQ_WINDOWS[self.param(0).min(5)]);
        }
        // Its length and multiplier: the source and the ATR's working are in its settings.
        if self.kind == StudyKind::Supertrend {
            return listed(short, &[self.param(0) as f64, self.number(1)], ' ');
        }
        if self.kind == StudyKind::Vwap {
            let mut label = format!("{short} ");
            let timeframe = VWAP_TIMEFRAMES[self.param(8).min(12)].1;
            if !timeframe.is_empty() {
                label += timeframe;
                label += " ";
            }
            label += VWAP_ANCHORS[self.param(0).min(4)];
            for band in (1..4).map(|i| self.number(i)).filter(|b| *b > 0.0) {
                label += " ±";
                label += &plain(band);
                if self.param(6) == 1 {
                    label += "%";
                }
            }
            if self.param(4) == 8 {
                label += " · Volume";
            }
            return label;
        }
        if self.params.is_empty() || self.kind == StudyKind::VwapLevels {
            short.to_string()
        } else {
            listed(short, &self.params, ' ')
        }
    }

    pub fn group(&self) -> Group {
        if self.kind == StudyKind::Vwap && self.param(4) == 8 { Group::Volume } else { self.def().group }
    }
}

/// Parse `ema:50,rsi:14`. Unknown kinds and out-of-range parameters are DROPPED
/// rather than failing the list: it comes from storage an older version may have
/// written, and a chart that refuses to load is worse than one missing a study.
pub fn parse_studies(raw: &str, max: usize) -> Vec<StudySpec> {
    let mut out: Vec<StudySpec> = Vec::new();
    for token in raw.split(',').map(str::trim).filter(|t| !t.is_empty()) {
        let mut parts = token.split(':');
        let Some(def) = parts.next().and_then(definition) else { continue };
        let rest: Vec<&str> = parts.collect();
        let params: Option<Vec<f64>> = def
            .params
            .iter()
            .enumerate()
            .map(|(i, param)| {
                let value = match rest.get(i) {
                    None => param.default,
                    Some(s) if s.trim().is_empty() => 0.0,
                    Some(s) => crate::format::parse_number(s.trim())?,
                };
                // Hundredths at the finest, so a typed 0.3 does not come back 0.30000000000000004.
                (value.is_finite() && value >= param.min && value <= param.max).then(|| if param.step >= 1.0 { value.round() } else { (value * 100.0).round() / 100.0 })
            })
            .collect();
        let Some(params) = params else { continue };
        let spec = StudySpec { kind: def.kind, params };
        if out.iter().any(|s| s == &spec) {
            continue;
        }
        out.push(spec);
        if out.len() >= max {
            break;
        }
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineType {
    Line,
    Histogram,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineStyle {
    Solid,
    /// Holds each value flat until the next — what an opening price does.
    Step,
    /// Starts again each time this anchor turns over, with no line across the turn;
    /// its values moved this many bars to the right (left where below 0).
    Anchored(usize, isize),
    /// Its last value alone: a short stub and its label, right of the newest bar.
    Tag,
    /// Not stroked: the series only carries values for the legend and the axis.
    None,
}

/// How a line is stroked.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pattern {
    Solid,
    Dashed,
    Dotted,
    /// Each value level across the whole of its own bar.
    Step,
    /// Solid, with the ground from it to zero shaded, or to the plot's edge where zero is past it.
    Area,
}

#[derive(Clone, Debug)]
pub struct StudyLine {
    pub key: &'static str,
    pub label: String,
    pub kind: LineType,
    pub values: Line,
    pub style: LineStyle,
    pub pattern: Pattern,
    /// Fixed colour for lines told apart BY colour; otherwise the chart's palette.
    pub color: Option<&'static str>,
    pub width: f32,
    /// Whether its last value gets a badge on the axis.
    pub badge: bool,
    /// A colour of a script's own, `0xRRGGBBAA`, over `color`.
    pub rgba: Option<u32>,
    /// A colour a bar, where a script colours the line bar by bar; 0 leaves that bar out.
    pub bar_rgba: Option<Vec<u32>>,
    /// A dot a bar, with nothing between.
    pub dots: bool,
}

impl StudyLine {
    pub(crate) fn line(key: &'static str, label: impl Into<String>, values: Series) -> Self {
        Self { key, label: label.into(), kind: LineType::Line, values: values.into(), style: LineStyle::Solid, pattern: Pattern::Solid, color: None, width: 1.0, badge: true, rgba: None, bar_rgba: None, dots: false }
    }

    fn inked(key: &'static str, label: &'static str, values: Series, color: &'static str) -> Self {
        Self { color: Some(color), ..Self::line(key, label, values) }
    }
}

/// What a study reads besides the closed candles.
#[derive(Clone, Copy, Debug, Default)]
pub struct StudyInputs<'a> {
    /// Summed open interest as `(time, [open, high, low, close])` candles of
    /// some step no longer than a bar, oldest first.
    pub open_interest: &'a [(i64, [f64; 4])],
    /// The forming bar's open time and last price: open interest runs to it.
    pub live: Option<(i64, f64)>,
    /// The daily bars the chart's own were folded from, oldest first. A bar
    /// longer than a day straddles the turn of a week, month or year, so its
    /// open is not the period's open; these say where the period really opened.
    /// Empty when the chart's bars are a day or shorter, where they already do.
    pub days: &'a [Candle],
    /// Hourly and daily bars back to the start of last month and last year, for VWAP levels.
    pub hourly: &'a [Candle],
    pub daily: &'a [Candle],
}

/// A level that holds for a bounded stretch of time — last week's open is a fact
/// about last week, not a line carried to the right edge.
#[derive(Clone, Debug, PartialEq)]
pub struct StudySegment {
    pub from: i64,
    pub to: i64,
    pub price: f64,
    /// The line whose style it takes.
    pub key: &'static str,
    pub label: &'static str,
    pub color: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Bull,
    Bear,
    Neutral,
    /// A colour of its own.
    Ink(&'static str),
    /// A script's colour, `0xRRGGBBAA`.
    Rgba(u32),
}

#[derive(Clone, Debug, PartialEq)]
pub struct StudyMarker {
    pub time: i64,
    pub above: bool,
    /// None draws a larger mark with nothing beside it.
    pub text: String,
    pub tone: Tone,
    /// The plot whose style it takes.
    pub plot: &'static str,
    /// A ring, not a disc.
    pub hollow: bool,
    /// A fill's slim arrow at the bar, not a dot.
    pub arrow: bool,
    /// Where it sits, where not off the bar's high or low: a dot there and its text boxed beyond it.
    pub price: Option<f64>,
}

/// The shade between two lines, in another colour where they have crossed.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StudyFill {
    pub upper: &'static str,
    pub lower: &'static str,
    pub key: &'static str,
    pub color: &'static str,
    pub crossed_key: &'static str,
    pub crossed_color: &'static str,
    /// A script's colour, `0xRRGGBBAA`, over both; 0 for none of its own.
    pub rgba: u32,
}

impl StudyFill {
    /// One colour, whichever line is on top: a channel's background.
    const fn between(upper: &'static str, lower: &'static str, key: &'static str, color: &'static str) -> Self {
        Self { upper, lower, key, color, crossed_key: key, crossed_color: color, rgba: 0 }
    }
}

/// A shape's place counted from the plot's right edge, not from the bars: a
/// script's `rightedge`, this far past any bar, is that edge, `rightedge - 40`
/// forty bar widths in from it. The chart works it out as it paints, so it
/// holds as the chart is zoomed or moved.
pub const RIGHT_EDGE: f64 = 1_000_000_000.0;
/// Places above this are counted from the right edge.
pub const FROM_EDGE: f64 = RIGHT_EDGE / 2.0;

/// The chart's drawing tools a Frost Script can draw with `drawing(kind, …)`:
/// each kind's name, as the chart's own drawings are kept, and the points it
/// takes (0: a path's, two to `MAX_DRAWING_POINTS`). The chart's
/// `DrawingKind` is held to it by a test.
pub const DRAWING_KINDS: [(&str, u8); 72] = [
    ("path", 0), ("brush", 0), ("trendline", 2), ("horizontal", 1), ("vertical", 1), ("cross", 1), ("ray", 1), ("rect", 2), ("fib", 2), ("text", 1),
    ("measure", 2), ("long", 3), ("short", 3), ("channel", 3), ("circle", 1), ("disk", 2), ("ellipse", 2), ("triangle", 3), ("rotrect", 3), ("arc", 3),
    ("curve", 3), ("dcurve", 4), ("regression", 2), ("flat", 3), ("disjoint", 3), ("pitchfork", 3), ("schiff", 3), ("mschiff", 3), ("marker", 2), ("markup", 1),
    ("markdown", 1), ("pricelabel", 1), ("pricenote", 2), ("callout", 2), ("flag", 1), ("pin", 1), ("fibext", 3), ("fibtime", 2), ("fibcircles", 2), ("fibfan", 2),
    ("gannbox", 2), ("gannfan", 2), ("signpost", 1), ("comment", 1), ("avwap", 1), ("vprofile", 2), ("avprofile", 1), ("barspattern", 3), ("xabcd", 5), ("cypher", 5),
    ("headshoulders", 7), ("abcd", 4), ("tripattern", 4), ("threedrives", 7), ("elliott5", 6), ("elliott3", 4), ("elliotttri", 6), ("elliottwxy", 4), ("elliottwxyxz", 6), ("cyclic", 2),
    ("timecycles", 2), ("sine", 2), ("insidepitchfork", 3), ("pitchfan", 3), ("fibtimeext", 3), ("fibspiral", 2), ("fibarcs", 2), ("fibwedge", 3), ("gannsquare", 2), ("sector", 3),
    ("ghostfeed", 0), ("polyline", 0),
];
/// The most points a script's path or brush takes.
pub const MAX_DRAWING_POINTS: usize = 10;

/// What a Frost Script draws besides its lines: shapes it places and moves, the
/// background behind its bars, its candles' colours, and a table. Places are
/// bar indices of the chart's closed bars (past the newest is ahead of it),
/// colours `0xRRGGBBAA`, 0 none.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FormulaArt {
    /// Each a colour a bar.
    pub backgrounds: Vec<Vec<u32>>,
    /// A colour a bar; 0 leaves a candle as it is.
    pub bar_colors: Vec<u32>,
    pub lines: Vec<ArtLine>,
    pub labels: Vec<ArtLabel>,
    pub boxes: Vec<ArtBox>,
    /// The chart's own drawing tools, drawn by the script: `drawing(kind, …)`.
    pub drawings: Vec<ArtDrawing>,
    /// Down (top, middle, bottom) and across (left, centre, right).
    pub table: Option<(u8, u8)>,
    pub cells: Vec<ArtCell>,
    /// `overlay(height, gap)`: drawn in the candle pane along its foot, this share of it tall, the candles kept the gap above.
    pub overlay: Option<(f32, f32)>,
    /// `behind()`: the candles are drawn over it, unless its reader has it otherwise.
    pub behind: bool,
    /// How many of its boxes, lines, drawings and labels, the first ones, are on the other side of the candles.
    pub other: [usize; 4],
    /// The study's own candles drawn as bars: `ohlc(…)`.
    pub ohlc: bool,
    /// Its own candles' colours a bar each, where the script gives them (0 none): body, wick, border.
    pub candle_colors: Vec<u32>,
    pub wick_colors: Vec<u32>,
    pub border_colors: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ArtLine {
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub color: u32,
    pub width: f32,
    /// 0 solid, 1 dashed, 2 dotted.
    pub style: u8,
    /// 1 on past its first point, 2 past its second, 3 both.
    pub extend: u8,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ArtLabel {
    pub x: f64,
    pub y: f64,
    pub text: String,
    pub color: u32,
    /// 0: whichever of dark and light reads on its box.
    pub text_color: u32,
    /// 0 above, 1 below, 2 left of, 3 right of, 4 on its point.
    pub place: u8,
    /// 0 tiny to 3 large. Past 3 a trade's note, beyond its arrow: and four times the bars to
    /// the next one on its side, left out while it is wider than those; a line from `+` or `-` in `color`, from `@` in plain ink.
    pub size: u8,
    /// Its text alone, no box.
    pub plain: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ArtBox {
    pub x1: f64,
    pub y1: f64,
    pub x2: f64,
    pub y2: f64,
    pub fill: u32,
    pub border: u32,
    pub width: f32,
}

/// One of the chart's drawing tools, drawn by a script.
#[derive(Clone, Debug, PartialEq)]
pub struct ArtDrawing {
    /// Its kind, as the chart names it: `fib`.
    pub kind: String,
    /// Its points: a bar's place (or from the right edge) and a price each.
    pub points: Vec<(f64, f64)>,
    pub text: String,
    /// More of its settings, as the chart keeps a drawing's: `key=value` pairs joined by `;`.
    pub options: String,
    /// 0: the tool's own.
    pub color: u32,
    /// 0: the tool's own.
    pub width: f32,
    /// 0 solid, 1 dashed, 2 dotted.
    pub style: u8,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ArtCell {
    pub col: u8,
    pub row: u8,
    pub text: String,
    pub color: u32,
    pub background: u32,
}

/// A stretch of time and the range price traded in it.
#[derive(Clone, Debug, PartialEq)]
pub struct StudyBox {
    pub from: i64,
    pub to: i64,
    pub top: f64,
    pub bottom: f64,
    pub key: &'static str,
    pub label: &'static str,
    pub color: &'static str,
}

/// A price/CVD divergence between two confirmed closed-candle swings in the same CVD run.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StudyDivergence {
    /// Bearish (true: swing highs) or bullish (false: swing lows).
    pub bear: bool,
    /// Regular (false) or hidden (true).
    pub hidden: bool,
    /// Bar indices (closed candles), older first.
    pub from: usize,
    pub to: usize,
    pub price_from: f64,
    pub price_to: f64,
    pub cvd_from: f64,
    pub cvd_to: f64,
}

#[derive(Clone, Debug)]
pub struct ComputedStudy {
    pub id: String,
    pub kind: StudyKind,
    pub label: String,
    pub group: Group,
    pub params: Vec<f64>,
    pub lines: Vec<StudyLine>,
    pub fills: Vec<StudyFill>,
    pub boxes: Vec<StudyBox>,
    pub segments: Vec<StudySegment>,
    pub markers: Vec<StudyMarker>,
    pub stats: Vec<(&'static str, String)>,
    /// Candles drawn in the study's pane, one per bar — the forming one included.
    pub candles: Vec<Option<[f64; 4]>>,
    /// Price/CVD divergences drawn on both the study's pane and the price pane.
    pub divergences: Vec<StudyDivergence>,
    /// Bar indices where a running sum (such as CVD) reset to 0.
    pub resets: Vec<usize>,
    /// Whether to draw the hover-reactive Delta table in this study's pane.
    pub delta_table: bool,
    /// A Frost Script's shapes, background, candle colours and table.
    pub art: Option<Box<FormulaArt>>,
}

pub fn compute_study(spec: &StudySpec, candles: &[Candle]) -> ComputedStudy {
    compute_study_with(spec, candles, &StudyInputs::default())
}

/// A study named and listed, with nothing worked out: what a hidden one holds
/// until it is shown, its bars unread.
pub fn idle_study(spec: &StudySpec) -> ComputedStudy {
    let def = spec.def();
    ComputedStudy {
        id: spec.id(),
        kind: def.kind,
        label: spec.label(),
        group: spec.group(),
        params: spec.params.clone(),
        lines: Vec::new(),
        fills: Vec::new(),
        boxes: Vec::new(),
        segments: Vec::new(),
        markers: Vec::new(),
        stats: Vec::new(),
        candles: Vec::new(),
        divergences: Vec::new(),
        resets: Vec::new(),
        delta_table: false,
        art: None,
    }
}

pub fn compute_study_with(spec: &StudySpec, candles: &[Candle], inputs: &StudyInputs<'_>) -> ComputedStudy {
    let def = spec.def();
    let close: Series = candles.iter().map(|c| Some(c.close)).collect();
    let label = spec.label();
    let param = |i: usize| spec.param(i);
    let mut study = idle_study(spec);

    match def.kind {
        StudyKind::Ema => study.lines.push(StudyLine::line("ema", label, indicators::ema(&close, param(0)))),
        StudyKind::Sma => study.lines.push(StudyLine::line("sma", label, indicators::sma(&close, param(0)))),
        StudyKind::Bb => {
            let b = indicators::bollinger(&close, param(0), param(1) as f64);
            study.lines = vec![StudyLine::line("upper", "Upper", b.upper), StudyLine::line("basis", "Basis", b.basis), StudyLine::line("lower", "Lower", b.lower)];
            study.fills = vec![StudyFill::between("upper", "lower", "fill", BAND_FILL)];
        }
        StudyKind::Keltner => {
            let (basis, atr, k) = (indicators::ema(&close, param(0)), indicators::atr(candles, param(2)), spec.number(1));
            study.lines = vec![StudyLine::inked("upper", "Upper", mixed(&basis, &atr, 1.0, k), "#2962ff"), StudyLine::inked("basis", "Basis", basis.clone(), "#2962ff"), StudyLine::inked("lower", "Lower", mixed(&basis, &atr, 1.0, -k), "#2962ff")];
            study.fills = vec![StudyFill::between("upper", "lower", "fill", BAND_FILL)];
        }
        StudyKind::Supertrend => (study.lines, study.fills, study.markers) = supertrend(candles, spec),
        StudyKind::Ichimoku => (study.lines, study.fills) = ichimoku(candles, &close, [param(0), param(1), param(2)], param(3)),
        StudyKind::Sessions => (study.boxes, study.stats) = sessions(candles),
        // Half a moon is some two weeks: every longer bar has both, and says nothing.
        StudyKind::Moon if bar_length(candles) > Some(14 * DAY) => study.stats = vec![("Needs", "bars of two weeks or less".to_string())],
        StudyKind::Moon => study.markers = moon_marks(candles),
        StudyKind::VolumeDelta => (study.lines, study.stats) = volume_delta(candles, param(0) == 1),
        StudyKind::Cvd => {
            let out = cvd(candles, spec, inputs);
            study.lines = out.lines;
            study.candles = out.candles;
            study.stats = out.stats;
            study.divergences = out.divergences;
            study.resets = out.resets;
            study.delta_table = out.delta_table;
        }
        // The bars on screen are the chart's to know: it works the rows out as it
        // draws them, and these only carry the levels for the legend.
        // The levels come from the server and are the chart's to draw.
        StudyKind::LiqLevels => {}
        StudyKind::VisibleProfile => {
            let level = |key, label, color| StudyLine { style: LineStyle::None, color: Some(color), badge: false, ..StudyLine::line(key, label, Vec::new()) };
            study.lines = vec![level("poc", "POC", "#e6f5d3"), level("vah", "VAH", "#7c847d"), level("val", "VAL", "#7c847d")];
        }
        StudyKind::Rsi => study.lines.push(StudyLine::line("rsi", label, indicators::rsi(&close, param(0)))),
        StudyKind::StochRsi => {
            let s = indicators::stoch_rsi(&close, param(0), param(1), param(2), param(3));
            study.lines = vec![StudyLine::line("k", "%K", s.k), StudyLine::line("d", "%D", s.d)];
        }
        StudyKind::Macd => {
            let m = indicators::macd(&close, param(0), param(1), param(2));
            // Histogram first so the lines are drawn over the bars.
            study.lines = vec![
                StudyLine { kind: LineType::Histogram, ..StudyLine::line("histogram", "Histogram", m.histogram) },
                StudyLine::line("macd", "MACD", m.macd),
                StudyLine::line("signal", "Signal", m.signal),
            ];
        }
        // Its marks are minutes the server measured, not anything the candles
        // hold: the chart draws them from what the page sent, and the study
        // being here is what says to draw them at all.
        StudyKind::Flow | StudyKind::Formula => {}
        StudyKind::Atr => study.lines.push(StudyLine::line("atr", label, indicators::atr(candles, param(0)))),
        StudyKind::KeyLevels => (study.lines, study.segments) = key_levels(candles, inputs.days),
        StudyKind::Avwap => study.lines = anchored_vwap(candles),
        StudyKind::VwapLevels => (study.lines, study.stats) = vwap_levels(inputs, param(0), param(1) == 1, spec.number(2)),
        StudyKind::Vwap => (study.lines, study.fills, study.stats) = vwap(candles, spec),
        StudyKind::SwingMap => (study.lines, study.markers, study.stats) = swing_map(candles, param(0), param(1)),
        StudyKind::OpenInterest => {
            let usd = param(1) == 1;
            let (mut bars, closes) = open_interest_bars(candles, inputs);
            if usd {
                open_interest_usd(&mut bars, &closes);
            }
            let line = param(2) == 1;
            let (mut corners, close) = corners(&bars, !line);
            let close = StudyLine { style: if line { LineStyle::Solid } else { LineStyle::None }, color: Some(OI_COLOR), width: 1.5, ..StudyLine::line("close", if usd { "OI $" } else { "OI" }, close) };
            corners.push(close);
            study.lines = corners;
            if !line {
                study.candles = bars;
            }
        }
    }
    study
}

/// A study's own candles read out bar by bar: their open, high and low as lines the legend alone shows, where it has them `shown`, and their close.
fn corners(bars: &[Option<[f64; 4]>], shown: bool) -> (Vec<StudyLine>, Series) {
    let pick = |k: usize| -> Series { bars.iter().map(|b| b.map(|b| b[k])).collect() };
    let hidden = |key, label, k| StudyLine { style: LineStyle::None, badge: false, ..StudyLine::line(key, label, pick(k)) };
    (if shown { vec![hidden("open", "O", 0), hidden("high", "H", 1), hidden("low", "L", 2)] } else { Vec::new() }, pick(3))
}

const OI_COLOR: &str = "#f0b90b";
const BAND_FILL: &str = "#2196f31a";

/// How long a bar is: the shortest gap among the first few, so a weekend or a
/// listing gap at the start of the window is not taken for one.
fn bar_length(candles: &[Candle]) -> Option<i64> {
    candles.windows(2).take(32).map(|w| w[1].open_time - w[0].open_time).min()
}

/// `a` and `b` in these proportions, bar by bar.
fn mixed(a: &Series, b: &Series, of_a: f64, of_b: f64) -> Series {
    a.iter().zip(b).map(|(x, y)| Some(of_a * (*x)? + of_b * (*y)?)).collect()
}

/// SuperTrend: a stop `mult` ATRs from the source that only moves with price,
/// below it while the trend is up and above it while down, turning when a close
/// crosses the stop of the bar before. Each side a line of its own, broken at the
/// turn, shaded to the bar's (O+H+L+C)/4, and a Buy or Sell mark on the turn.
fn supertrend(candles: &[Candle], spec: &StudySpec) -> (Vec<StudyLine>, Vec<StudyFill>, Vec<StudyMarker>) {
    let (length, mult, source) = (spec.param(0).max(1), spec.number(1), spec.param(2).min(7));
    let atr = if spec.param(3) == 1 { indicators::sma(&indicators::true_range(candles), length) } else { indicators::atr(candles, length) };
    let n = candles.len();
    let (mut up_line, mut down_line, mut mid) = (vec![None; n], vec![None; n], vec![None; n]);
    let mut markers = Vec::new();
    let (mut up_prev, mut down_prev): (Option<f64>, Option<f64>) = (None, None);
    let mut trend = 1i8;
    for (i, c) in candles.iter().enumerate() {
        mid[i] = Some((c.open + c.high + c.low + c.close) / 4.0);
        let Some(range) = atr[i] else { continue };
        let src = source_price(source, [c.open, c.high, c.low, c.close, c.volume]);
        let prev_close = if i > 0 { Some(candles[i - 1].close) } else { None };
        let (mut up, mut down) = (src - mult * range, src + mult * range);
        let up1 = up_prev.unwrap_or(up);
        let down1 = down_prev.unwrap_or(down);
        if prev_close.is_some_and(|p| p > up1) && up1 > up {
            up = up1;
        }
        if prev_close.is_some_and(|p| p < down1) && down1 < down {
            down = down1;
        }
        let was = trend;
        if trend == -1 && c.close > down1 {
            trend = 1;
        } else if trend == 1 && c.close < up1 {
            trend = -1;
        }
        if trend == 1 {
            up_line[i] = Some(up);
        } else {
            down_line[i] = Some(down);
        }
        // The first bar with a stop has no trend before it to turn from.
        if trend != was && up_prev.is_some() {
            let buy = trend == 1;
            markers.push(StudyMarker { time: c.open_time, above: !buy, text: (if buy { "Buy" } else { "Sell" }).to_string(), tone: Tone::Ink(if buy { ST_UP } else { ST_DOWN }), plot: if buy { "buy" } else { "sell" }, hollow: false, arrow: false, price: Some(if buy { up } else { down }) });
        }
        (up_prev, down_prev) = (Some(up), Some(down));
    }
    // Only the side in force on the newest bar has a badge: the other's last value is a stop long gone.
    let stop = |key, label, values: Series, color| StudyLine { width: 2.0, badge: values.last().is_some_and(Option::is_some), ..StudyLine::inked(key, label, values, color) };
    let mid = StudyLine { style: LineStyle::None, badge: false, ..StudyLine::inked("mid", "Middle", mid, "#787b86") };
    (
        vec![stop("up", "Up trend", up_line, ST_UP), stop("down", "Down trend", down_line, ST_DOWN), mid],
        vec![StudyFill::between("up", "mid", "upFill", "bull1f"), StudyFill::between("mid", "down", "downFill", "bear1f")],
        markers,
    )
}

/// The last price line's rising and falling colours, by the names the chart reads them by.
const ST_UP: &str = "bull";
const ST_DOWN: &str = "bear";

/// The cloud as it is usually drawn: conversion and base lines at the bar, the
/// two leading spans ahead of it and price behind it by `shift` less one, so the
/// lines run past the last bar.
fn ichimoku(candles: &[Candle], close: &Series, lengths: [usize; 3], shift: usize) -> (Vec<StudyLine>, Vec<StudyFill>) {
    let n = candles.len();
    let highs: Series = candles.iter().map(|c| Some(c.high)).collect();
    let lows: Series = candles.iter().map(|c| Some(c.low)).collect();
    let mid = |len| mixed(&indicators::highest(&highs, len), &indicators::lowest(&lows, len), 0.5, 0.5);
    let (conversion, base, span_b) = (mid(lengths[0]), mid(lengths[1]), mid(lengths[2]));
    let span_a = mixed(&conversion, &base, 0.5, 0.5);
    let moved = shift - 1;
    let ahead = |v: &Series| -> Series {
        let mut out = vec![None; if n == 0 { 0 } else { moved }];
        out.extend_from_slice(v);
        out
    };
    let mut behind = vec![None; n];
    for i in moved..n {
        behind[i - moved] = close[i];
    }
    let unbadged = |line: StudyLine| StudyLine { badge: false, ..line };
    (
        vec![
            StudyLine::inked("conversion", "Conversion", conversion.clone(), "#2962ff"),
            StudyLine::inked("base", "Base", base.clone(), "#b71c1c"),
            unbadged(StudyLine::inked("lagging", "Lagging", behind, "#43a047")),
            unbadged(StudyLine::inked("leadA", "Lead A", ahead(&span_a), "#a5d6a7")),
            unbadged(StudyLine::inked("leadB", "Lead B", ahead(&span_b), "#ef9a9a")),
        ],
        vec![StudyFill { upper: "leadA", lower: "leadB", key: "cloudUp", color: "#43a04733", crossed_key: "cloudDown", crossed_color: "#f4433633", rgba: 0 }],
    )
}

/// Asia, London and New York, each day's box from its first bar to its last,
/// from the high to the low traded in it. Hours as the TPO's sessions keep them,
/// London's and New York's following their summer time. A bar longer than an
/// hour cannot say which session it traded in.
fn sessions(candles: &[Candle]) -> (Vec<StudyBox>, Vec<(&'static str, String)>) {
    if bar_length(candles).unwrap_or(0) > HOUR {
        return (Vec::new(), vec![("Needs", "bars of an hour or less".to_string())]);
    }
    const NAMES: [(&str, &str, &str); 3] = [("asia", "Asia", "#e3cd2a"), ("london", "London", "#c8202e"), ("ny", "New York", "#2f5bd8")];
    let mut boxes: Vec<StudyBox> = Vec::new();
    let mut open: [Option<usize>; 3] = [None; 3];
    let mut hours: [(i64, i64); 3] = [(0, 0); 3];
    let mut today = None;
    for c in candles {
        let day = c.open_time.div_euclid(DAY) * DAY;
        if today != Some(day) {
            today = Some(day);
            hours = [(0, 8 * 60), london(day), new_york(day)];
            open = [None; 3];
        }
        let minute = (c.open_time - day) / MINUTE;
        for (s, &(start, end)) in hours.iter().enumerate() {
            if minute < start || minute >= end {
                continue;
            }
            match open[s] {
                Some(at) => {
                    let b = &mut boxes[at];
                    b.to = c.open_time;
                    b.top = b.top.max(c.high);
                    b.bottom = b.bottom.min(c.low);
                }
                None => {
                    let (key, label, color) = NAMES[s];
                    open[s] = Some(boxes.len());
                    boxes.push(StudyBox { from: c.open_time, to: c.open_time, top: c.high, bottom: c.low, key, label, color });
                }
            }
        }
    }
    (boxes, Vec::new())
}

/// A disc over the bar a full moon falls in, a ring under the bar a new one does.
fn moon_marks(candles: &[Candle]) -> Vec<StudyMarker> {
    let (Some(first), Some(last)) = (candles.first(), candles.last()) else { return Vec::new() };
    let bar = bar_length(candles).unwrap_or(DAY);
    indicators::moon::moon_phases(first.open_time, last.open_time + bar - 1)
        .into_iter()
        .map(|(at, full)| {
            let i = candles.partition_point(|c| c.open_time <= at) - 1;
            let (plot, ink) = if full { ("full", "#f5efc8") } else { ("new", "#9aa0a6") };
            StudyMarker { time: candles[i].open_time, above: full, text: String::new(), tone: Tone::Ink(ink), plot, hollow: !full, arrow: false, price: None }
        })
        .collect()
}

/// What market buyers took less what market sellers did, bar by bar or added up.
/// Exact where the exchange reports its buyers, as Binance does. Elsewhere it is
/// estimated from where the bar closed inside its range, and says so.
fn volume_delta(candles: &[Candle], cumulative: bool) -> (Vec<StudyLine>, Vec<(&'static str, String)>) {
    let mut estimated = 0;
    let mut sum = 0.0;
    let values: Series = candles
        .iter()
        .map(|c| {
            let (delta, guessed) = indicators::bar_delta(c.volume, c.taker_buy, c.high, c.low, c.close);
            estimated += usize::from(guessed);
            sum += delta;
            (c.volume > 0.0).then_some(if cumulative { sum } else { delta })
        })
        .collect();
    let silent = !candles.is_empty() && values.iter().all(Option::is_none);
    let stats = if silent {
        vec![("Volume", "none in this market".to_string())]
    } else if estimated > 0 {
        vec![("Estimated", format!("{estimated} of {} bars", candles.len()))]
    } else {
        Vec::new()
    };
    let line = if cumulative { StudyLine::line("cvd", "CVD", values) } else { StudyLine { kind: LineType::Histogram, ..StudyLine::line("histogram", "Delta", values) } };
    (vec![line], stats)
}

/// Confirmed swing highs (or lows) of `values` within `0..closed_len`: strictly
/// beyond the `k` bars before and at least level with the `k` bars after.
fn swing_pivots(values: &[f64], k: usize, high: bool, closed_len: usize) -> Vec<usize> {
    let mut out = Vec::new();
    if k == 0 || closed_len < 2 * k + 1 {
        return out;
    }
    for i in k..=closed_len - 1 - k {
        let v = values[i];
        if !v.is_finite() {
            continue;
        }
        let left_ok = (i - k..i).all(|j| values[j].is_finite() && if high { v > values[j] } else { v < values[j] });
        if !left_ok {
            continue;
        }
        let right_ok = (i + 1..=i + k).all(|j| values[j].is_finite() && if high { v >= values[j] } else { v <= values[j] });
        if right_ok {
            out.push(i);
        }
    }
    out
}

/// Price/CVD divergences on closed candles (`0..closed_len`), comparing
/// consecutive swing highs (bearish) and swing lows (bullish) within the same
/// CVD run (`runs[a] == runs[b]`) so resets and data gaps are never bridged.
pub fn cvd_divergences(candles: &[Candle], cvd: &[[f64; 4]], runs: &[u32], pivot: usize, include_hidden: bool, closed_len: usize) -> Vec<StudyDivergence> {
    let n = closed_len.min(candles.len()).min(cvd.len()).min(runs.len());
    if n < 2 * pivot + 1 {
        return Vec::new();
    }
    let highs: Vec<f64> = candles[..n].iter().map(|c| c.high).collect();
    let lows: Vec<f64> = candles[..n].iter().map(|c| c.low).collect();
    let side = |bear: bool, series: &[f64]| -> Vec<StudyDivergence> {
        let mut res = Vec::new();
        for pair in swing_pivots(series, pivot, bear, n).windows(2) {
            let (a, b) = (pair[0], pair[1]);
            if runs[a] != runs[b] {
                continue;
            }
            let (pa, pb) = (series[a], series[b]);
            let (va, vb) = if bear { (cvd[a][1], cvd[b][1]) } else { (cvd[a][2], cvd[b][2]) };
            if !va.is_finite() || !vb.is_finite() {
                continue;
            }
            let regular = if bear { pb > pa && vb < va } else { pb < pa && vb > va };
            let hidden = include_hidden && if bear { pb < pa && vb > va } else { pb > pa && vb < va };
            if regular || hidden {
                res.push(StudyDivergence { bear, hidden: !regular, from: a, to: b, price_from: pa, price_to: pb, cvd_from: va, cvd_to: vb });
            }
        }
        res
    };
    // Merge the two already-sorted lists by `(to, from)` without pulling `slice::sort` into WASM.
    let (bears, bulls) = (side(true, &highs), side(false, &lows));
    let mut out = Vec::with_capacity(bears.len() + bulls.len());
    let (mut i, mut j) = (0, 0);
    while i < bears.len() && j < bulls.len() {
        if (bears[i].to, bears[i].from) <= (bulls[j].to, bulls[j].from) {
            out.push(bears[i]);
            i += 1;
        } else {
            out.push(bulls[j]);
            j += 1;
        }
    }
    out.extend_from_slice(&bears[i..]);
    out.extend_from_slice(&bulls[j..]);
    out
}

/// Cumulative volume delta as a candle a bar, `[open, high, low, close]`: from
/// the sum before the bar to the sum after it, started again from 0 as `anchor`
/// turns over (a place in VWAP_ANCHORS; never at None). Also tracks the run id
/// per bar (incremented on resets and prolonged unrecorded gaps) and reset bar
/// indices.
pub fn cvd_bars_with_runs(candles: &[Candle], anchor: Option<usize>) -> (Vec<[f64; 4]>, Vec<u32>, Vec<usize>, usize, bool) {
    const GAP_MS: i64 = 10 * MINUTE;
    let step = candles.windows(2).map(|w| w[1].open_time - w[0].open_time).find(|&dt| dt > 0).unwrap_or(MINUTE);
    let (mut sum, mut turn, mut estimated, mut last) = (0.0f64, None, 0, false);
    let (mut run, mut silent_ms, mut had_gap) = (0u32, 0i64, false);
    let mut bars = Vec::with_capacity(candles.len());
    let mut runs = Vec::with_capacity(candles.len());
    let mut resets = Vec::new();
    for (i, c) in candles.iter().enumerate() {
        if let Some(a) = anchor {
            let now = anchor_period(c.open_time, a);
            if turn.is_some_and(|t| t != now) {
                sum = 0.0;
                run += 1;
                had_gap = false;
                silent_ms = 0;
                resets.push(i);
            }
            turn = Some(now);
        }
        if !(c.volume > 0.0) {
            silent_ms = silent_ms.saturating_add(step);
            if silent_ms >= GAP_MS {
                had_gap = true;
            }
        } else {
            if had_gap {
                run += 1;
                had_gap = false;
            }
            silent_ms = 0;
        }
        let (delta, guessed) = indicators::bar_delta(c.volume, c.taker_buy, c.high, c.low, c.close);
        (estimated, last) = (estimated + usize::from(guessed), guessed);
        let open = sum;
        if delta.is_finite() {
            sum += delta;
        }
        bars.push([open, open.max(sum), open.min(sum), sum]);
        runs.push(run);
    }
    (bars, runs, resets, estimated, last)
}

/// Cumulative volume delta as a candle a bar, `[open, high, low, close]`: from
/// the sum before the bar to the sum after it, started again from 0 as `anchor`
/// turns over (a place in VWAP_ANCHORS; never at None). Also how many bars were
/// estimated, and whether the newest was: the forming bar has no buyers
/// reported until it closes.
pub fn cvd_bars(candles: &[Candle], anchor: Option<usize>) -> (Vec<[f64; 4]>, usize, bool) {
    let (bars, _, _, estimated, last) = cvd_bars_with_runs(candles, anchor);
    (bars, estimated, last)
}

const CVD_COLOR: &str = "#2962ff";
const CVD_EMA_COLOR: &str = "#ff9800";

struct CvdOutput {
    lines: Vec<StudyLine>,
    candles: Vec<Option<[f64; 4]>>,
    stats: Vec<(&'static str, String)>,
    divergences: Vec<StudyDivergence>,
    resets: Vec<usize>,
    delta_table: bool,
}

/// Cumulative volume delta, as a line, as candles of each bar's move, or as
/// per-bar delta bars, with an EMA, price/CVD divergences, reset dividers and a
/// hover-reactive Delta table.
fn cvd(candles: &[Candle], spec: &StudySpec, _inputs: &StudyInputs<'_>) -> CvdOutput {
    let anchor = spec.param(0).min(5).checked_sub(1);
    let view = spec.param(1).min(2);
    let (as_candles, as_bars) = (view == 1, view == 2);
    let smooth = spec.param(2);
    let delta_table = spec.param(5) == 1;
    let silent = !candles.is_empty() && candles.iter().all(|c| !(c.volume > 0.0));
    let (raw_bars, _, resets, estimated, _) = cvd_bars_with_runs(candles, anchor);
    let bars: Vec<Option<[f64; 4]>> = raw_bars.iter().map(|&b| (!silent).then_some(b)).collect();
    let (mut lines, close) = corners(&bars, as_candles);
    let deltas: Series = bars.iter().map(|b| b.map(|b| b[3] - b[0])).collect();
    let n = candles.len();
    let stats = if silent {
        vec![("Volume", "none in this market".to_string())]
    } else if estimated == n && n > 0 {
        vec![("Delta", "estimated".to_string())]
    } else {
        Vec::new()
    };
    if as_bars {
        lines = vec![StudyLine { kind: LineType::Histogram, ..StudyLine::line("histogram", "Delta", deltas) }];
    } else {
        let line = StudyLine::inked("cvd", "CVD", close.clone(), CVD_COLOR);
        lines.push(if as_candles { StudyLine { style: LineStyle::None, ..line } } else { StudyLine { width: 1.5, ..line } });
    }
    if smooth > 0 && !as_bars {
        lines.push(StudyLine { color: Some(CVD_EMA_COLOR), ..StudyLine::line("ema", format!("EMA {smooth}"), indicators::ema(&close, smooth)) });
    }
    CvdOutput {
        lines,
        candles: if as_candles { bars } else { Vec::new() },
        stats,
        divergences: Vec::new(),
        resets: if as_bars { Vec::new() } else { resets },
        delta_table,
    }
}

/// Fold open interest steps into the chart's bars, the forming one last: each
/// bar is the candle of the steps that start inside it. A bar no step starts in
/// holds the last close flat; bars before the first step have none. In dollars
/// each figure is multiplied by the bar's close.
fn open_interest_bars(candles: &[Candle], inputs: &StudyInputs<'_>) -> (Vec<Option<[f64; 4]>>, Vec<f64>) {
    let steps = inputs.open_interest;
    let mut bars: Vec<(i64, f64)> = candles.iter().map(|c| (c.open_time, c.close)).collect();
    if let Some(live) = inputs.live.filter(|l| bars.last().is_none_or(|b| l.0 > b.0)) {
        bars.push(live);
    }
    let mut out = Vec::with_capacity(bars.len());
    let mut j = 0usize;
    let mut last: Option<f64> = None;
    for (i, &(open, _)) in bars.iter().enumerate() {
        let end = bars.get(i + 1).map_or(i64::MAX, |b| b.0);
        // Steps before this bar carry their close in, without drawing.
        while j < steps.len() && steps[j].0 < open {
            last = Some(steps[j].1[3]);
            j += 1;
        }
        let mut bar: Option<[f64; 4]> = None;
        while j < steps.len() && steps[j].0 < end {
            let s = steps[j].1;
            bar = Some(match bar {
                None => s,
                Some(b) => [b[0], b[1].max(s[1]), b[2].min(s[2]), s[3]],
            });
            j += 1;
        }
        let bar = bar.or_else(|| last.map(|c| [c, c, c, c]));
        if let Some(b) = bar {
            last = Some(b[3]);
        }
        out.push(bar);
    }
    (out, bars.iter().map(|b| b.1).collect())
}

/// The forming bar's open interest worked out again on its own, the bars before
/// it as they were: within one bar a tick moves only that bar's figure — in
/// dollars, by its price. False where the study is not of these bars and this
/// forming one, and is to be worked out whole.
pub fn open_interest_live(spec: &StudySpec, study: &mut ComputedStudy, candles: &[Candle], inputs: &StudyInputs<'_>) -> bool {
    let Some((open, close)) = inputs.live.filter(|l| candles.last().is_none_or(|c| l.0 > c.open_time)) else { return false };
    let n = candles.len() + 1;
    if spec.kind != StudyKind::OpenInterest || study.lines.is_empty() || study.lines.iter().any(|l| l.values.len() != n) || !(study.candles.is_empty() || study.candles.len() == n) {
        return false;
    }
    // The steps that start inside it, else the last close before it, held flat.
    let steps = inputs.open_interest;
    let first = steps.partition_point(|s| s.0 < open);
    let bar = steps[first..].iter().map(|s| s.1).reduce(|b, s| [b[0], b[1].max(s[1]), b[2].min(s[2]), s[3]]).or_else(|| first.checked_sub(1).map(|i| [steps[i].1[3]; 4]));
    let bar = bar.map(|b| if spec.param(1) == 1 { b.map(|v| v * close) } else { b });
    for line in &mut study.lines {
        let k = ["open", "high", "low", "close"].iter().position(|key| *key == line.key).unwrap_or(3);
        line.values.change(n - 1)[n - 1] = bar.map(|b| b[k]);
    }
    if let Some(last) = study.candles.last_mut() {
        *last = bar;
    }
    true
}

/// The dollar value of the open interest, bar by bar.
fn open_interest_usd(bars: &mut [Option<[f64; 4]>], closes: &[f64]) {
    for (bar, close) in bars.iter_mut().zip(closes) {
        if let Some(b) = bar {
            for v in b.iter_mut() {
                *v *= close;
            }
        }
    }
}

const WEEKLY: &str = "#fffcbc";
const MONTHLY: &str = "#08d48c";
const YEARLY: &str = "#ff9800";
const MONDAY: &str = "#cfcfcf";

/// `2d 4h`, `6h`, `3d` — to the hour.
pub fn format_duration(ms: f64) -> String {
    let total_hours = (ms / HOUR as f64).floor() as i64;
    let (days, hours) = (total_hours.div_euclid(24), total_hours.rem_euclid(24));
    match (days > 0, hours > 0) {
        (true, true) => format!("{days}d {hours}h"),
        (true, false) => format!("{days}d"),
        _ => format!("{hours}h"),
    }
}

/// Weekly / monthly / yearly opens and Monday's range ("Boyen_Clean Historical
/// Key Levels"). The FIRST period in view is partial — its real open is before
/// the data — so a run only starts once a boundary turns over inside the data.
///
/// Levels are read from `days` when the page has them, because a bar longer
/// than a day opens before the week, month or year it belongs to: the week of
/// 29 December opens in the old year, and its open is not the year's open.
#[inline(never)]
fn key_levels(candles: &[Candle], days: &[Candle]) -> (Vec<StudyLine>, Vec<StudySegment>) {
    const KINDS: [(&str, &str, &str); 5] = [("wo", "WO", WEEKLY), ("mo", "MO", MONTHLY), ("yo", "YO", YEARLY), ("monH", "Mon H", MONDAY), ("monL", "Mon L", MONDAY)];
    let source = if days.is_empty() { candles } else { days };
    let mut runs: [Vec<StudySegment>; 5] = Default::default();
    let (mut today, mut period, mut monday, mut before) = (None, [0; 3], false, 0);
    for c in source {
        let t = c.open_time;
        let day = t.div_euclid(DAY);
        // A week, a month and a year only turn as a day does.
        if today != Some(day) {
            let now = [week_index(t), month_index(t), year_of(t)];
            monday = weekday(t) == 1;
            let turned = |k: usize| today.is_some() && now[k] != period[k];
            let starts = [(turned(0), c.open), (turned(1), c.open), (turned(2), c.open), (monday, c.high), (monday, c.low)];
            for (((key, label, color), runs), (starts, price)) in KINDS.into_iter().zip(&mut runs).zip(starts) {
                if starts {
                    if let Some(run) = runs.last_mut() {
                        run.to = before;
                    }
                    runs.push(StudySegment { from: t, to: t, price, key, label, color });
                }
            }
            (today, period) = (Some(day), now);
        }
        if monday {
            let [.., highs, lows] = &mut runs;
            if let (Some(high), Some(low)) = (highs.last_mut(), lows.last_mut()) {
                (high.price, low.price) = (high.price.max(c.high), low.price.min(c.low));
            }
        }
        before = t;
    }

    let upto = |t: i64| candles.partition_point(|c| c.open_time <= t);
    let (mut lines, mut segments) = (Vec::new(), Vec::new());
    for ((k, (key, label, color)), mut runs) in KINDS.into_iter().enumerate().zip(runs) {
        // What each of the chart's own bars reads: the level in force as it closed,
        // so a bar that straddles the turn already carries the new one.
        let mut values = vec![None; candles.len()];
        for (j, run) in runs.iter().enumerate() {
            let first = |r: &StudySegment| upto(r.from).saturating_sub(1);
            let (mut a, mut b) = (first(run), runs.get(j + 1).map_or(values.len(), first));
            // A bar reads Monday's range only while it is in Monday's own week.
            if k > 2 {
                let start = run.from.div_euclid(DAY) * DAY - 1;
                (a, b) = (a.max(upto(start)), b.min(upto(start + 7 * DAY)));
            }
            if let Some(bars) = values.get_mut(a..b) {
                bars.fill(Some(run.price));
            }
        }
        lines.push(StudyLine { style: LineStyle::None, color: Some(color), ..StudyLine::line(key, label, values) });
        if let Some(run) = runs.last_mut() {
            run.to = before;
        }
        // Only the current week's Monday is still a reference.
        segments.extend(runs.into_iter().filter(|r| k < 3 || week_index(r.from) == period[0]));
    }
    (lines, segments)
}

/// Which session, week, month, year or quarter a time falls in.
pub fn anchor_period(t: i64, anchor: usize) -> i64 {
    match anchor {
        0 => t.div_euclid(DAY),
        1 => week_index(t),
        2 => month_index(t),
        3 => year_of(t),
        _ => month_index(t).div_euclid(3),
    }
}

/// What a VWAP's `source` averages of a bar, from `[open, high, low, close, volume]`:
/// (H+L+C)/3 first, as the usual VWAP, then the open, high, low and close,
/// (H+L)/2, (O+H+L+C)/4, (H+L+C+C)/4, and the volume itself.
pub fn source_price(source: usize, [o, h, l, c, v]: [f64; 5]) -> f64 {
    match source {
        8 => v,
        1 => o,
        2 => h,
        3 => l,
        4 => c,
        5 => (h + l) / 2.0,
        6 => (o + h + l + c) / 4.0,
        7 => (h + l + c + c) / 4.0,
        _ => (h + l + c) / 3.0,
    }
}

/// VWAP of hlc3 since `anchor` last turned over, and the volume-weighted
/// deviation of price around it. A period with no volume has neither: never the
/// last price.
fn anchored(candles: &[Candle], anchor: usize) -> (Series, Series) {
    anchored_on(candles, anchor, 0, 0, false)
}

/// The same of `source`, worked out on bars `unit` long folded from these (each
/// bar its own at 0). One of those still forming counts as it stands at each
/// bar in it; `wait` keeps to the figures of the last one closed instead, and
/// to none in a period until its first has.
fn anchored_on(candles: &[Candle], anchor: usize, source: usize, unit: i64, wait: bool) -> (Series, Series) {
    let bucket = |t: i64| match unit {
        0 => t,
        u if u == 7 * DAY => week_index(t),
        u => t.div_euclid(u),
    };
    let bar = bar_length(candles).unwrap_or(0);
    let (mut turn, mut at) = (None, None);
    let (mut volume, mut sum, mut squares) = (0.0f64, 0.0f64, 0.0f64);
    // The longer bar forming: open, high, low, close and volume.
    let mut part = [0.0f64; 5];
    let mut closed = (None, None);
    let mut out = (Vec::with_capacity(candles.len()), Vec::with_capacity(candles.len()));
    for (i, c) in candles.iter().enumerate() {
        let now = anchor_period(c.open_time, anchor);
        if turn != Some(now) {
            turn = Some(now);
            (volume, sum, squares, at, closed) = (0.0, 0.0, 0.0, None, (None, None));
        }
        let b = bucket(c.open_time);
        if at == Some(b) {
            part = [part[0], part[1].max(c.high), part[2].min(c.low), c.close, part[4] + c.volume];
        } else {
            if at.is_some() {
                let x = source_price(source, part);
                volume += part[4];
                sum += x * part[4];
                squares += x * x * part[4];
            }
            at = Some(b);
            part = [c.open, c.high, c.low, c.close, c.volume];
        }
        let x = source_price(source, part);
        let v = volume + part[4];
        let figures = if v > 0.0 {
            let vwap = (sum + x * part[4]) / v;
            (Some(vwap), Some(((squares + x * x * part[4]) / v - vwap * vwap).max(0.0).sqrt()))
        } else {
            (None, None)
        };
        if bucket(candles.get(i + 1).map_or(c.open_time + bar, |n| n.open_time)) != b {
            closed = figures;
        }
        let (m, d) = if wait { closed } else { figures };
        out.0.push(m);
        out.1.push(d);
    }
    out
}

/// Moved `by` bars: to the right, past the newest bar, where above 0; to the left where below.
fn moved(values: Series, by: isize) -> Series {
    let (n, len) = (by.unsigned_abs(), values.len());
    if by >= 0 {
        let mut out = vec![None; if len == 0 { 0 } else { n }];
        out.extend(values);
        out
    } else {
        let mut out: Series = values.into_iter().skip(n).collect();
        out.resize(len, None);
        out
    }
}

/// VWAP since the session, week, month and year opened ("Boyen_Multiple Anchor
/// VWAP"). The session line is empty unless bars are intraday — measured from
/// the data, so it stays right for folded timeframes no label covers.
fn anchored_vwap(candles: &[Candle]) -> Vec<StudyLine> {
    let bar = bar_length(candles).unwrap_or(DAY);
    // One of a period no longer than a bar is only each bar's own middle: none is drawn.
    let colored = |key, label, anchor, period, color, width| {
        let values = if bar < period * DAY { anchored(candles, anchor).0 } else { vec![None; candles.len()] };
        StudyLine { color: Some(color), width, ..StudyLine::line(key, label, values) }
    };
    vec![colored("session", "Session", 0, 1, "#2962ff", 1.0), colored("weekly", "Weekly", 1, 7, "#ffa726", 2.0), colored("monthly", "Monthly", 2, 28, "#e040fb", 2.0), colored("yearly", "Yearly", 3, 365, "#e8e8e8", 2.0)]
}

/// The standard VWAP: dotted, with bands at standard deviations of price around
/// it (or at percents of it), shaded, the first of them read as the value area
/// (about two thirds of the volume). Each period's last VWAP, VAH and VAL are
/// carried into the next and labelled at the right. Sessions are UTC days, as
/// the exchanges' daily bars are.
///
/// It draws nothing where it could not be right, and says why: an anchor no longer
/// than a bar starts again on every bar, a market with no volume has no VWAP, and
/// a period whose start the chart does not hold is an average of its later bars.
/// Nor where asked not to, on daily bars and longer.
fn vwap(candles: &[Candle], spec: &StudySpec) -> (Vec<StudyLine>, Vec<StudyFill>, Vec<(&'static str, String)>) {
    let anchor = spec.param(0).min(4);
    let bands = [spec.number(1), spec.number(2), spec.number(3)];
    let (shift, percent) = (spec.number(5) as isize, spec.param(6) == 1);
    let bar = bar_length(candles).unwrap_or(0);
    // A timeframe no longer than the chart's bar is the chart's own.
    let unit = Some(VWAP_TIMEFRAMES[spec.param(8).min(12)].0).filter(|u| *u > bar).unwrap_or(0);
    let fits = bar.max(unit) < [DAY, 7 * DAY, 28 * DAY, 365 * DAY, 89 * DAY][anchor];
    let hidden = spec.param(7) == 1 && bar >= DAY;
    let (mut mid, deviation) = anchored_on(candles, anchor, spec.param(4), unit, spec.param(9) == 1);
    if !fits || hidden {
        mid.fill(None);
    } else if let Some(first) = candles.first().filter(|c| anchor_period(c.open_time - bar, anchor) == anchor_period(c.open_time, anchor)) {
        let partial = anchor_period(first.open_time, anchor);
        let held = candles.iter().take_while(|c| anchor_period(c.open_time, anchor) == partial).count();
        mid[..held].fill(None);
    }
    let stats = if hidden {
        Vec::new()
    } else if !fits {
        vec![("Anchor", "needs shorter bars".to_string())]
    } else if !candles.is_empty() && mid.iter().all(Option::is_none) {
        if candles.iter().any(|c| c.volume > 0.0) {
            vec![("Needs", "bars back to its start: scroll left".to_string())]
        } else {
            vec![("Volume", "none in this market".to_string())]
        }
    } else {
        Vec::new()
    };

    // A band `k` out: deviations, or percents of the VWAP.
    let band = |m: f64, d: f64, k: f64| if percent { m * (1.0 + k / 100.0) } else { m + k * d };
    let style = LineStyle::Anchored(anchor, shift);
    let mut lines = vec![StudyLine { style, pattern: Pattern::Dotted, color: Some("#2962ff"), width: 1.5, ..StudyLine::line("vwap", "VWAP", moved(mid.clone(), shift)) }];
    let mut fills = Vec::new();
    let edges = [("upper1", "lower1", "fill1", "#6b7fb8", "#2962ff12"), ("upper2", "lower2", "fill2", "#5a6da3", "#2962ff0c"), ("upper3", "lower3", "fill3", "#4a5c8f", "#2962ff08")];
    for (multiple, (upper, lower, fill, color, shade)) in bands.into_iter().zip(edges) {
        if multiple > 0.0 {
            for (key, k) in [(upper, multiple), (lower, -multiple)] {
                let values = mid.iter().zip(&deviation).map(|(m, d)| Some(band((*m)?, (*d)?, k))).collect();
                lines.push(StudyLine { style, color: Some(color), badge: false, ..StudyLine::line(key, key, moved(values, shift)) });
            }
            fills.push(StudyFill::between(upper, lower, fill, shade));
        }
    }

    // What each bar's period opened under: the last figures of the one before it.
    let mut before: Option<(f64, f64)> = None;
    let mut held = Vec::with_capacity(candles.len());
    for i in 0..candles.len() {
        if i > 0 && anchor_period(candles[i - 1].open_time, anchor) != anchor_period(candles[i].open_time, anchor) {
            before = mid[i - 1].zip(deviation[i - 1]);
        }
        held.push(before);
    }
    let [high, middle, low] = VWAP_PREVIOUS[anchor];
    let tag = |key, label, k: f64, color| StudyLine { style: LineStyle::Tag, color: Some(color), badge: false, ..StudyLine::line(key, label, held.iter().map(|h| h.map(|(m, d)| band(m, d, k))).collect()) };
    if bands[0] > 0.0 {
        lines.push(tag("prevVah", high, bands[0], "#6b7fb8"));
    }
    lines.push(tag("prevVwap", middle, 0.0, "#5b8cff"));
    if bands[0] > 0.0 {
        lines.push(tag("prevVal", low, -bands[0], "#6b7fb8"));
    }
    (lines, fills, stats)
}

/// Each period's labels, high to low, then the previous period's: `pmVAH` is last month's.
const LEVELS: [(usize, &str, [[&str; 3]; 2]); 5] = [
    (0, "#9aa0a6", [["dVAH", "dVWAP", "dVAL"], ["pdVAH", "pdVWAP", "pdVAL"]]),
    (1, "#d8d29a", [["wVAH", "wVWAP", "wVAL"], ["pwVAH", "pwVWAP", "pwVAL"]]),
    (2, "#5fc79d", [["mVAH", "mVWAP", "mVAL"], ["pmVAH", "pmVWAP", "pmVAL"]]),
    (4, "#b98be0", [["qVAH", "qVWAP", "qVAL"], ["pqVAH", "pqVWAP", "pqVAL"]]),
    (3, "#e0a050", [["yVAH", "yVWAP", "yVAL"], ["pyVAH", "pyVWAP", "pyVAL"]]),
];

/// The VWAP and value area of the day, week, month, quarter and year, and of
/// the one before each, as labels at the right edge and nothing else. Worked
/// out from hourly bars for the day, week and month and from daily bars for the
/// quarter and year, not from the chart's own, so a minute chart has its year's
/// too. A period whose start the bars do not reach has no level.
fn vwap_levels(inputs: &StudyInputs<'_>, periods: usize, previous: bool, band: f64) -> (Vec<StudyLine>, Vec<(&'static str, String)>) {
    let mut lines = Vec::new();
    for (bit, (anchor, color, names)) in LEVELS.into_iter().enumerate() {
        let bars = if anchor >= 3 { inputs.daily } else { inputs.hourly };
        let (Some(first), Some(last)) = (bars.first(), bars.last()) else { continue };
        if periods & (1 << bit) == 0 {
            continue;
        }
        let (mid, deviation) = anchored(bars, anchor);
        let period = |i: usize| anchor_period(bars[i].open_time, anchor);
        // The bars' first period began before them unless a bar ahead of the first would fall in another.
        let partial = anchor_period(first.open_time - bar_length(bars).unwrap_or(0), anchor) == period(0);
        let now = anchor_period(last.open_time, anchor);
        let before = (0..bars.len()).rev().find(|&i| period(i) != now);
        for (at, names) in [(Some(bars.len() - 1), names[0]), (before.filter(|_| previous), names[1])] {
            let Some(i) = at.filter(|&i| !(partial && period(i) == period(0))) else { continue };
            let (Some(m), Some(d)) = (mid[i], deviation[i]) else { continue };
            for (name, k) in names.into_iter().zip([band, 0.0, -band]) {
                lines.push(StudyLine { style: LineStyle::Tag, color: Some(color), badge: false, ..StudyLine::line(name, name, vec![Some(m + k * d)]) });
            }
        }
    }
    let silent = !inputs.hourly.is_empty() && inputs.hourly.iter().chain(inputs.daily).all(|c| c.volume <= 0.0);
    (lines, if silent { vec![("Volume", "none in this market".to_string())] } else { Vec::new() })
}

/// Zigzag of CONFIRMED pivots tagged HH/HL/LH/LL ("Boyen_Range Swing Structure
/// Map"). The original's live, unconfirmed preview is not ported: a tentative
/// swing is a repaint, so the last leg ends `right` bars back.
fn swing_map(candles: &[Candle], left: usize, right: usize) -> (Vec<StudyLine>, Vec<StudyMarker>, Vec<(&'static str, String)>) {
    #[derive(Clone, Copy)]
    struct Point {
        index: usize,
        price: f64,
        high: bool,
        time: i64,
    }
    let n = candles.len();
    let highs: Series = candles.iter().map(|c| Some(c.high)).collect();
    let lows: Series = candles.iter().map(|c| Some(c.low)).collect();
    let mut pivots: Vec<Point> = indicators::pivot_highs(&highs, left, right)
        .into_iter()
        .map(|p| Point { index: p.index, price: p.value, high: true, time: candles[p.index].open_time })
        .chain(indicators::pivot_lows(&lows, left, right).into_iter().map(|p| Point { index: p.index, price: p.value, high: false, time: candles[p.index].open_time }))
        .collect();
    // A bar can be both: its high first.
    crate::sort::heap_sort_by(&mut pivots, |a, b| (a.index, !a.high) < (b.index, !b.high));

    // Two of the same type in a row are one swing seen twice: keep the extreme.
    let mut points: Vec<Point> = Vec::new();
    for p in pivots {
        match points.last_mut() {
            Some(last) if last.high == p.high => {
                if if p.high { p.price > last.price } else { p.price < last.price } {
                    *last = p;
                }
            }
            _ => points.push(p),
        }
    }

    let mut zigzag = vec![None; n];
    let mut markers = Vec::new();
    let (mut up_pct, mut up_dur, mut dn_pct, mut dn_dur) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for (i, p) in points.iter().enumerate() {
        zigzag[p.index] = Some(p.price);
        let mut text = points[..i]
            .iter()
            .rev()
            .find(|prev| prev.high == p.high)
            .map_or(if p.high { "H" } else { "L" }, |prev| match (p.high, p.price > prev.price) {
                (true, true) => "HH",
                (true, false) => "LH",
                (false, true) => "HL",
                (false, false) => "LL",
            })
            .to_string();
        if i > 0 {
            let prev = points[i - 1];
            let pct = (p.price - prev.price) / prev.price * 100.0;
            let dur = (p.time - prev.time) as f64;
            text += &format!(" {}{}% {}", if pct >= 0.0 { "+" } else { "" }, fixed(pct, 2), format_duration(dur));
            if p.high {
                up_pct.push(pct);
                up_dur.push(dur);
            } else {
                dn_pct.push(pct);
                dn_dur.push(dur);
            }
            let span = p.index - prev.index;
            for k in 1..span {
                zigzag[prev.index + k] = Some(prev.price + (p.price - prev.price) * k as f64 / span as f64);
            }
        }
        markers.push(StudyMarker { time: p.time, above: p.high, text, tone: if p.high { Tone::Bear } else { Tone::Bull }, plot: "labels", hollow: false, arrow: false, price: None });
    }

    let avg = |xs: &[f64]| (!xs.is_empty()).then(|| xs.iter().sum::<f64>() / xs.len() as f64);
    let na = || "n/a".to_string();
    let stats = vec![
        ("Swings", points.len().to_string()),
        ("Avg rise", avg(&up_pct).map_or_else(na, |v| format!("+{}%", fixed(v, 2)))),
        ("Avg rise time", avg(&up_dur).map_or_else(na, format_duration)),
        ("Avg drop", avg(&dn_pct).map_or_else(na, |v| fixed(v, 2) + "%")),
        ("Avg drop time", avg(&dn_dur).map_or_else(na, format_duration)),
    ];
    let line = StudyLine { color: Some("#8ab4f8"), width: 2.0, ..StudyLine::line("zigzag", "Swings", zigzag) };
    (vec![line], markers, stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::parse_iso;

    fn ids(raw: &str) -> Vec<String> {
        parse_studies(raw, 12).iter().map(StudySpec::id).collect()
    }

    fn series(start: &str, count: usize, step: i64, shape: impl Fn(usize) -> (Option<f64>, Option<f64>, Option<f64>, Option<f64>, Option<f64>)) -> Vec<Candle> {
        let t0 = parse_iso(start).unwrap();
        (0..count)
            .map(|i| {
                let base = 100.0 + i as f64;
                let (o, h, l, c, v) = shape(i);
                Candle { open_time: t0 + i as i64 * step, open: o.unwrap_or(base), high: h.unwrap_or(base + 1.0), low: l.unwrap_or(base - 1.0), close: c.unwrap_or(base), volume: v.unwrap_or(1.0), quote_volume: None, taker_buy: None }
            })
            .collect()
    }

    #[test]
    fn open_interest_folds_steps_into_bars_and_the_forming_one() {
        let hour = 3_600_000;
        let candles = series("2026-09-01", 3, hour, |i| (None, None, None, Some(100.0 * (i + 1) as f64), None));
        let t0 = candles[0].open_time;
        let m = 15 * 60_000;
        // Four 15-minute steps in the first hour, none in the second, one in the third, one in the forming fourth.
        let steps = vec![
            (t0 - m, [9.0, 9.0, 9.0, 9.0]),
            (t0, [10.0, 12.0, 10.0, 11.0]),
            (t0 + m, [11.0, 15.0, 11.0, 14.0]),
            (t0 + 2 * m, [14.0, 14.0, 8.0, 9.0]),
            (t0 + 3 * m, [9.0, 10.0, 9.0, 10.0]),
            (t0 + 2 * hour, [20.0, 21.0, 19.0, 20.0]),
            (t0 + 3 * hour, [30.0, 30.0, 30.0, 30.0]),
        ];
        let inputs = StudyInputs { open_interest: &steps, live: Some((t0 + 3 * hour, 400.0)), ..StudyInputs::default() };
        let study = compute_study_with(&parse_studies("oi", 12)[0], &candles, &inputs);
        assert_eq!(study.candles, vec![Some([10.0, 15.0, 8.0, 10.0]), Some([10.0; 4]), Some([20.0, 21.0, 19.0, 20.0]), Some([30.0; 4])]);
        assert_eq!(line(&study, "close"), &vec![Some(10.0), Some(10.0), Some(20.0), Some(30.0)]);
        assert!(study.label.starts_with("Aggregated OI Coins Candles"));
        let label = |raw: &str| parse_studies(raw, 12)[0].label();
        // A total is the six big exchanges; the rest are ticked by hand.
        let six: Vec<&str> = OI_VENUES.iter().enumerate().filter(|(i, _)| OI_ALL_VENUES & (1 << i) != 0).map(|(_, v)| *v).collect();
        assert_eq!(six, ["binance-usdt", "bybit-usdt", "okx-usdt", "hyperliquid-usd", "binance-usd", "bybit-usd", "okx-usd", "binance-usdc", "bybit-usdc", "gate-usdt", "bitget-usdt", "bitget-usdc"]);
        assert_eq!([label("oi"), label("oi:32767"), label("oi:65535"), label("oi:262143")], ["Aggregated OI Coins Candles", "Aggregated OI Coins Candles", "Aggregated OI Coins Candles · 16 venues", "Aggregated OI Coins Candles · 18 venues"]);
        assert_eq!([label("oi:255:1"), label("oi:511"), label("oi:4095"), label("oi:3")], ["Aggregated OI USD Candles", "Aggregated OI Coins Candles", "Aggregated OI Coins Candles", "Aggregated OI Coins Candles · 2 venues"], "all of them when saved is all of them now");

        // In dollars each bar is multiplied by its close; as a line there are no candles.
        let usd = compute_study_with(&parse_studies("oi:3:1:1", 12)[0], &candles, &inputs);
        assert!(usd.candles.is_empty());
        assert_eq!(line(&usd, "close"), &vec![Some(1000.0), Some(2000.0), Some(6000.0), Some(12_000.0)]);
        assert!(usd.label.contains("USD Line · 2 venues"));
    }

    #[test]
    fn a_tick_in_the_forming_bar_moves_its_open_interest_as_the_whole_would() {
        let hour = 3_600_000;
        let candles = series("2026-09-01", 3, hour, |i| (None, None, None, Some(100.0 * (i + 1) as f64), None));
        let t0 = candles[0].open_time;
        let forming = t0 + 3 * hour;
        let steps = vec![(t0, [10.0, 12.0, 10.0, 11.0]), (t0 + 2 * hour, [20.0, 21.0, 19.0, 20.0]), (forming, [30.0, 33.0, 29.0, 31.0]), (forming + 900_000, [31.0, 35.0, 31.0, 34.0])];
        let quiet = vec![(t0, [10.0, 12.0, 10.0, 11.0]), (t0 + 2 * hour, [20.0, 21.0, 19.0, 20.0])];
        for raw in ["oi", "oi:255:1:0", "oi:255:1:1", "oi:255:0:1"] {
            let spec = &parse_studies(raw, 12)[0];
            for steps in [&steps, &quiet] {
                let before = StudyInputs { open_interest: steps, live: Some((forming, 400.0)), ..StudyInputs::default() };
                let after = StudyInputs { open_interest: steps, live: Some((forming, 415.5)), ..StudyInputs::default() };
                let mut study = compute_study_with(spec, &candles, &before);
                assert!(open_interest_live(spec, &mut study, &candles, &after), "{raw}: the forming bar alone");
                let whole = compute_study_with(spec, &candles, &after);
                assert_eq!(study.candles, whole.candles, "{raw}");
                for (a, b) in study.lines.iter().zip(&whole.lines) {
                    assert_eq!(a.values, b.values, "{raw} {}", a.key);
                }
            }
        }
        // A forming bar not yet in the study: worked out whole.
        let spec = &parse_studies("oi", 12)[0];
        let mut closed = compute_study_with(spec, &candles, &StudyInputs { open_interest: &steps, ..StudyInputs::default() });
        assert!(!open_interest_live(spec, &mut closed, &candles, &StudyInputs { open_interest: &steps, live: Some((forming, 400.0)), ..StudyInputs::default() }));
        assert!(idle_study(spec).lines.is_empty(), "a hidden study holds nothing");
    }

    fn line<'a>(study: &'a ComputedStudy, key: &str) -> &'a Series {
        &study.lines.iter().find(|l| l.key == key).unwrap_or_else(|| panic!("missing line {key}")).values
    }

    #[test]
    fn parsing_is_forgiving_and_exact() {
        assert_eq!(ids("ema:50,notathing:3,rsi:14"), ["ema:50", "rsi:14"]);
        assert_eq!(ids("macd"), ["macd:12:26:9"]);
        assert_eq!(ids("ema:1,ema:50"), ["ema:50"]);
        assert_eq!(ids("rsi:14,rsi:14").len(), 1);
        assert_eq!(parse_studies("stochrsi", 12)[0].label(), "Stoch RSI 14 14 3 3");
        assert_eq!(parse_studies("keylevels", 12)[0].label(), "Key Levels");
    }

    #[test]
    fn a_study_is_index_aligned_and_macd_draws_histogram_first() {
        let candles = series("2026-08-01", 40, DAY, |_| (None, None, None, None, None));
        let out = compute_study(&parse_studies("ema:10", 12)[0], &candles);
        assert_eq!((out.id.as_str(), out.group), ("ema:10", Group::Price));
        assert_eq!(out.lines[0].values.len(), 40);
        assert_eq!(out.lines[0].values[0], None);
        assert!(out.lines[0].values[39].is_some());

        let candles = series("2026-08-01", 61, DAY, |i| (None, None, None, Some(100.0 + (i as f64).sin() * 5.0), None));
        let out = compute_study(&parse_studies("macd", 12)[0], &candles);
        assert_eq!(out.lines.iter().map(|l| l.key).collect::<Vec<_>>(), ["histogram", "macd", "signal"]);
        assert_eq!(out.lines[0].kind, LineType::Histogram);
    }

    #[test]
    fn key_levels_skip_the_partial_first_period() {
        let candles = series("2026-08-03", 21, DAY, |_| (None, None, None, None, None));
        let study = compute_study(&parse_studies("keylevels", 12)[0], &candles);
        let wo = line(&study, "wo");
        assert!(wo[..7].iter().all(Option::is_none));
        assert_eq!(wo[7], Some(candles[7].open));
        assert!(wo[7..14].iter().all(|v| *v == Some(candles[7].open)));
        assert_ne!(wo[14], wo[13]);

        let weekly: Vec<_> = study.segments.iter().filter(|s| s.label == "WO").collect();
        assert!(weekly.len() >= 2);
        for w in weekly.windows(2) {
            assert!(w[1].from > w[0].to - 1);
        }
        assert!(weekly.iter().all(|s| s.to > s.from && s.to - s.from <= 7 * DAY));
        assert!(study.lines.iter().all(|l| l.style == LineStyle::None));
        let mondays: Vec<_> = study.segments.iter().filter(|s| s.label.starts_with("Mon")).collect();
        assert_eq!(mondays.len(), 2);
        assert_eq!(mondays[0].to, candles[20].open_time);

        let spiky = series("2026-08-03", 14, DAY, |i| if i == 1 { (None, Some(9999.0), Some(1.0), None, None) } else { (None, None, None, None, None) });
        let s = compute_study(&parse_studies("keylevels", 12)[0], &spiky);
        let mon_h = line(&s, "monH");
        assert_eq!((mon_h[0], mon_h[1], mon_h[7]), (Some(spiky[0].high), Some(spiky[0].high), Some(spiky[7].high)));
    }


    #[test]
    fn weekly_bars_take_their_levels_from_the_daily_bars_under_them() {
        // Weeks open on Monday, so the week holding 1 January opens in the old
        // year: on a weekly chart the year's open is inside the first bar.
        let days = series("2025-12-29", 14, DAY, |i| (Some(1000.0 + i as f64), None, None, None, None));
        let weeks = series("2025-12-29", 2, 7 * DAY, |i| (Some(days[i * 7].open), None, None, None, None));
        let spec = &parse_studies("keylevels", 12)[0];

        let plain = compute_study_with(spec, &weeks, &StudyInputs::default());
        assert_eq!(line(&plain, "yo")[1], Some(weeks[1].open), "without dailies the year opens a week late, at 5 January");

        let study = compute_study_with(spec, &weeks, &StudyInputs { days: &days, ..StudyInputs::default() });
        let new_year = days[3].open; // 1 January
        assert_eq!(line(&study, "yo")[..], [Some(new_year), Some(new_year)], "both bars trade under the new year's open");
        let yo: Vec<_> = study.segments.iter().filter(|s| s.label == "YO").collect();
        assert_eq!(yo.len(), 1);
        assert_eq!((yo[0].from, yo[0].price), (days[3].open_time, new_year), "the level starts where the year did");

        // Monday's range is one day of the week, not the whole of it.
        let mon: Vec<_> = study.segments.iter().filter(|s| s.label == "Mon H").collect();
        assert_eq!(mon.len(), 1);
        assert_eq!(mon[0].price, days[7].high, "the current week's Monday");
        assert_eq!(line(&study, "monH")[0], Some(days[0].high), "the bar before reads its own week's Monday");
    }

    #[test]
    fn anchored_vwap_weights_and_resets() {
        let flat = series("2026-08-03", 10, DAY, |_| (None, Some(100.0), Some(100.0), Some(100.0), None));
        assert_eq!(line(&compute_study(&parse_studies("avwap", 12)[0], &flat), "weekly")[5], Some(100.0));

        let t0 = parse_iso("2026-08-03").unwrap();
        let heavy = vec![
            Candle { open_time: t0, open: 100.0, high: 100.0, low: 100.0, close: 100.0, volume: 1.0, quote_volume: None, taker_buy: None },
            Candle { open_time: t0 + DAY, open: 200.0, high: 200.0, low: 200.0, close: 200.0, volume: 99.0, quote_volume: None, taker_buy: None },
        ];
        assert!(line(&compute_study(&parse_studies("avwap", 12)[0], &heavy), "weekly")[1].unwrap() > 198.0);

        let daily = compute_study(&parse_studies("avwap", 12)[0], &series("2026-08-03", 10, DAY, |_| (None, None, None, None, None)));
        assert!(line(&daily, "session").iter().all(Option::is_none));
        let hourly = compute_study(&parse_studies("avwap", 12)[0], &series("2026-08-03", 10, HOUR, |_| (None, None, None, None, None)));
        assert!(line(&hourly, "session").iter().any(Option::is_some));

        let two_weeks = series("2026-08-03", 14, DAY, |i| {
            let p = if i < 7 { 100.0 } else { 200.0 };
            (None, Some(p), Some(p), Some(p), None)
        });
        let study = compute_study(&parse_studies("avwap", 12)[0], &two_weeks);
        assert_eq!(line(&study, "weekly")[7], Some(200.0));
        assert!(line(&study, "monthly")[7].unwrap() < 200.0);
    }

    /// `(high, low, close, volume)` bars, an hour apart from a UTC midnight.
    fn hourly(start: &str, bars: &[(f64, f64, f64, f64)]) -> Vec<Candle> {
        let t0 = parse_iso(start).unwrap();
        bars.iter().enumerate().map(|(i, &(high, low, close, volume))| Candle { open_time: t0 + i as i64 * HOUR, open: close, high, low, close, volume, quote_volume: None, taker_buy: None }).collect()
    }

    #[test]
    fn vwap_weights_by_volume_with_bands_at_its_weighted_deviation() {
        let candles = hourly("2026-08-03", &[(100.0, 100.0, 100.0, 1.0), (200.0, 200.0, 200.0, 3.0)]);
        let study = compute_study(&parse_studies("vwap:0:1:2:0", 12)[0], &candles);
        assert_eq!(study.id, "vwap:0:1:2:0");
        assert_eq!(study.label, "VWAP Session ±1 ±2");
        assert_eq!(study.lines.iter().map(|l| l.key).collect::<Vec<_>>(), ["vwap", "upper1", "lower1", "upper2", "lower2", "prevVah", "prevVwap", "prevVal"], "a band of 0 is left out");
        assert!(study.lines.iter().filter(|l| l.key != "vwap").all(|l| !l.badge), "only the VWAP itself gets a badge");
        assert_eq!(study.lines[0].pattern, Pattern::Dotted);
        assert_eq!(line(&study, "vwap"), &vec![Some(100.0), Some(175.0)]);
        // One lot 75 under the mean and three lots 25 over it: (75² + 3 × 25²) / 4.
        let deviation = 1875.0f64.sqrt();
        assert_eq!(line(&study, "upper1"), &vec![Some(100.0), Some(175.0 + deviation)]);
        assert_eq!(line(&study, "lower2"), &vec![Some(100.0), Some(175.0 - 2.0 * deviation)]);
        // A shade for each band in use.
        assert_eq!(study.fills.iter().map(|f| (f.upper, f.lower, f.key)).collect::<Vec<_>>(), [("upper1", "lower1", "fill1"), ("upper2", "lower2", "fill2")]);
    }

    fn at_midnight(day: &str, prices: &[f64]) -> Vec<Candle> {
        let t0 = parse_iso(day).unwrap();
        prices.iter().enumerate().map(|(i, &p)| Candle { open_time: t0 + i as i64 * 12 * HOUR, open: p, high: p, low: p, close: p, volume: 1.0, quote_volume: None, taker_buy: None }).collect()
    }

    #[test]
    fn vwap_starts_again_when_its_anchor_turns_over() {
        // Two 12-hour bars a day, a Monday first.
        let candles = at_midnight("2026-08-03", &[100.0, 200.0, 300.0, 500.0]);
        let session = compute_study(&parse_studies("vwap", 12)[0], &candles);
        assert_eq!(session.id, "vwap:0:1:0:0", "the one band on by default");
        assert_eq!(line(&session, "vwap"), &vec![Some(100.0), Some(150.0), Some(300.0), Some(400.0)]);
        assert!(matches!(session.lines[0].style, LineStyle::Anchored(0, 0)));
        let week = compute_study(&parse_studies("vwap:1:1:0:0", 12)[0], &candles);
        assert_eq!(week.label, "VWAP Week ±1");
        assert_eq!(line(&week, "vwap"), &vec![Some(100.0), Some(150.0), Some(200.0), Some(275.0)], "the same week throughout");
    }

    #[test]
    fn vwap_inputs_past_its_bands_are_written_only_where_set() {
        assert_eq!(parse_studies("vwap:0:1:0:0", 12)[0].id(), "vwap:0:1:0:0", "a chart's id from before stays as it was");
        assert_eq!(parse_studies("vwap:0:1:0:0:0:0:0:0:0:1", 12)[0].id(), "vwap:0:1:0:0");
        let spec = &parse_studies("vwap:1:1:2:0:4:-3:1:0:6", 12)[0];
        assert_eq!(spec.id(), "vwap:1:1:2:0:4:-3:1:0:6");
        assert_eq!(spec.label(), "VWAP 1h Week ±1% ±2%");
    }

    #[test]
    fn vwap_reads_its_source_and_bands_in_percent() {
        // Hourly bars with a high 10 over the close and a low 10 under it.
        let mut candles = hourly("2026-08-03", &[(110.0, 90.0, 100.0, 1.0), (210.0, 190.0, 200.0, 1.0)]);
        candles[1].open = 150.0;
        let high = compute_study(&parse_studies("vwap:0:1:0:0:2", 12)[0], &candles);
        assert_eq!(line(&high, "vwap"), &vec![Some(110.0), Some(160.0)]);
        let ohlc = compute_study(&parse_studies("vwap:0:1:0:0:6", 12)[0], &candles);
        assert_eq!(line(&ohlc, "vwap"), &vec![Some(100.0), Some(143.75)], "(150 + 210 + 190 + 200) / 4 is 187.5");
        let percent = compute_study(&parse_studies("vwap:0:2:0:0:4:0:1", 12)[0], &candles);
        let near = |got: &Series, want: [f64; 2]| got.iter().zip(want).all(|(g, w)| (g.unwrap() - w).abs() < 1e-9);
        assert!(near(line(&percent, "upper1"), [102.0, 153.0]), "2% over the VWAP of the closes");
        assert!(near(line(&percent, "lower1"), [98.0, 147.0]));
        // Volume averaged by itself: (1 × 1 + 1 × 1) / 2, in a pane of its own, as it is no price.
        let volume = compute_study(&parse_studies("vwap:0:1:0:0:8", 12)[0], &candles);
        assert_eq!(line(&volume, "vwap"), &vec![Some(1.0), Some(1.0)]);
        assert_eq!((volume.group, volume.label.as_str()), (Group::Volume, "VWAP Session ±1 · Volume"));
        let heavy = hourly("2026-08-03", &[(110.0, 90.0, 100.0, 1.0), (210.0, 190.0, 200.0, 3.0)]);
        assert_eq!(line(&compute_study(&parse_studies("vwap:0:1:0:0:8", 12)[0], &heavy), "vwap"), &vec![Some(1.0), Some(2.5)], "(1 × 1 + 3 × 3) / 4");
        assert_eq!(high.group, Group::Price);
    }

    #[test]
    fn vwap_moves_by_its_offset_and_hides_on_daily_bars_when_asked() {
        let candles = at_midnight("2026-08-03", &[100.0, 200.0, 300.0, 500.0]);
        let right = compute_study(&parse_studies("vwap:0:1:0:0:0:2", 12)[0], &candles);
        assert_eq!(line(&right, "vwap"), &vec![None, None, Some(100.0), Some(150.0), Some(300.0), Some(400.0)], "two bars on, past the newest");
        assert!(matches!(right.lines[0].style, LineStyle::Anchored(0, 2)));
        let left = compute_study(&parse_studies("vwap:1:1:0:0:0:-1", 12)[0], &candles);
        assert_eq!(line(&left, "vwap"), &vec![Some(150.0), Some(200.0), Some(275.0), None]);
        let daily: Vec<Candle> = (0..4).map(|i| Candle { open_time: parse_iso("2026-08-03").unwrap() + i * DAY, ..candles[0].clone() }).collect();
        let shown = compute_study(&parse_studies("vwap:1", 12)[0], &daily);
        assert!(line(&shown, "vwap").iter().all(Option::is_some));
        let hidden = compute_study(&parse_studies("vwap:1:1:0:0:0:0:0:1", 12)[0], &daily);
        assert!(hidden.lines.iter().all(|l| l.values.iter().all(Option::is_none)) && hidden.stats.is_empty());
        assert_eq!(line(&compute_study(&parse_studies("vwap:0:1:0:0:0:0:0:1", 12)[0], &candles), "vwap")[0], Some(100.0), "shorter bars are drawn");
    }

    #[test]
    fn vwap_on_a_longer_timeframe_counts_its_bars_as_they_close_or_as_they_stand() {
        // Four hourly bars from midnight, closing at 100, 200, 300 and 400, worked out on 2-hour bars.
        let candles = hourly("2026-08-03", &[(100.0, 100.0, 100.0, 1.0), (200.0, 200.0, 200.0, 1.0), (300.0, 300.0, 300.0, 1.0), (400.0, 400.0, 400.0, 1.0)]);
        // Each 2-hour bar is a high of the later, a low of the earlier and the later's close: (200 + 100 + 200) / 3 = 166.67 on two lots.
        let standing = compute_study(&parse_studies("vwap:0:1:0:0:0:0:0:0:7:0", 12)[0], &candles);
        let v = line(&standing, "vwap");
        assert_eq!(v[0], Some(100.0), "the first 2-hour bar as it stands after one hour");
        assert!((v[1].unwrap() - 500.0 / 3.0).abs() < 1e-9);
        // Then 166.67 on two lots and (400 + 300 + 400) / 3 = 366.67 on two.
        assert!((v[3].unwrap() - 800.0 / 3.0).abs() < 1e-9);
        let waiting = compute_study(&parse_studies("vwap:0:1:0:0:0:0:0:0:7", 12)[0], &candles);
        let w = line(&waiting, "vwap");
        assert_eq!(w[0], None, "nothing until the first 2-hour bar closes");
        assert_eq!((w[1], w[2]), (v[1], v[1]), "held through the next one forming");
        assert_eq!(w[3], v[3]);
        // A timeframe no longer than the chart's bar is the chart's own.
        let own = compute_study(&parse_studies("vwap:0:1:0:0:0:0:0:0:1", 12)[0], &candles);
        assert_eq!(line(&own, "vwap"), line(&compute_study(&parse_studies("vwap", 12)[0], &candles), "vwap"));
    }

    #[test]
    fn vwap_levels_label_each_period_and_the_one_before_from_their_own_bars() {
        // Hourly bars from the first of September to the middle of October: September at 100, October at 200.
        let flat = |i: usize, september: usize| {
            let price = if i < september { 100.0 } else { 200.0 };
            (Some(price), Some(price), Some(price), Some(price), None)
        };
        let hourly = series("2026-09-01", 44 * 24, HOUR, |i| flat(i, 30 * 24));
        // Daily bars from the start of 2025 to the same day: 2025 at 100, 2026 at 200.
        let daily = series("2025-01-01", 365 + 286, DAY, |i| flat(i, 365));
        let inputs = StudyInputs { hourly: &hourly, daily: &daily, ..StudyInputs::default() };
        let spec = &parse_studies("vwaplevels", 12)[0];
        assert_eq!((spec.id(), spec.label()), ("vwaplevels:30:1:1".to_string(), "VWAP Levels".to_string()));
        let study = compute_study_with(spec, &[], &inputs);
        let level = |key: &str| study.lines.iter().find(|l| l.key == key).map(|l| l.values[0].unwrap());
        assert_eq!((level("mVWAP"), level("pmVWAP"), level("wVWAP"), level("pwVWAP")), (Some(200.0), Some(100.0), Some(200.0), Some(200.0)));
        assert_eq!((level("yVWAP"), level("pyVWAP"), level("qVWAP"), level("pqVWAP")), (Some(200.0), Some(100.0), Some(200.0), Some(200.0)));
        assert_eq!(level("dVWAP"), None, "the day is off unless asked for");
        assert!(study.lines.iter().all(|l| l.style == LineStyle::Tag && l.label == l.key));

        // Bars from the middle of September hold no whole September: no last month, this one still.
        let late = &hourly[14 * 24..];
        let study = compute_study_with(&parse_studies("vwaplevels:4:1:1", 12)[0], &[], &StudyInputs { hourly: late, ..StudyInputs::default() });
        assert_eq!(study.lines.iter().map(|l| l.key).collect::<Vec<_>>(), ["mVAH", "mVWAP", "mVAL"]);

        // The value area is a band of standard deviations: bars of equal volume taking turns at 100 and 200.
        let swing = series("2026-10-12", 48, HOUR, |i| {
            let price = if i % 2 == 0 { 100.0 } else { 200.0 };
            (Some(price), Some(price), Some(price), Some(price), None)
        });
        let study = compute_study_with(&parse_studies("vwaplevels:1:0:2", 12)[0], &[], &StudyInputs { hourly: &swing, ..StudyInputs::default() });
        let level = |key: &str| study.lines.iter().find(|l| l.key == key).and_then(|l| l.values[0]);
        assert_eq!((level("dVAH"), level("dVWAP"), level("dVAL"), level("pdVWAP")), (Some(250.0), Some(150.0), Some(50.0), None));

        let silent = series("2026-10-12", 48, HOUR, |_| (None, None, None, None, Some(0.0)));
        let study = compute_study_with(spec, &[], &StudyInputs { hourly: &silent, ..StudyInputs::default() });
        assert!(study.lines.is_empty() && study.stats == [("Volume", "none in this market".to_string())]);
    }

    #[test]
    fn each_period_opens_under_the_last_figures_of_the_one_before() {
        let candles = at_midnight("2026-08-03", &[100.0, 200.0, 300.0, 500.0, 700.0]);
        let study = compute_study(&parse_studies("vwap", 12)[0], &candles);
        let prev = line(&study, "prevVwap");
        assert_eq!(prev[..2], [None, None], "the first period has none before it");
        assert_eq!(prev[2..4], [Some(150.0), Some(150.0)], "Monday's last VWAP, through Tuesday");
        assert_eq!(prev[4], Some(400.0), "Tuesday's, on Wednesday");
        // Monday's two bars of 100 and 200: 50 either side.
        assert_eq!(line(&study, "prevVah")[2], Some(200.0));
        assert_eq!(line(&study, "prevVal")[2], Some(100.0));
        let tags: Vec<_> = study.lines.iter().filter(|l| l.style == LineStyle::Tag).map(|l| l.label.as_str()).collect();
        assert_eq!(tags, ["pDVAH", "pDVWAP", "pDVAL"]);
        let month = compute_study(&parse_studies("vwap:2:1:0:0", 12)[0], &[]);
        assert_eq!(month.lines.iter().filter(|l| l.style == LineStyle::Tag).map(|l| l.label.as_str()).collect::<Vec<_>>(), ["pMVAH", "pMVWAP", "pMVAL"]);
        // No value area, no value area levels.
        let bare = compute_study(&parse_studies("vwap:0:0:0:0", 12)[0], &candles);
        assert_eq!(bare.lines.iter().map(|l| l.key).collect::<Vec<_>>(), ["vwap", "prevVwap"]);
        assert!(bare.fills.is_empty());
    }

    #[test]
    fn a_quarter_turns_with_the_calendar() {
        let t0 = parse_iso("2026-09-30").unwrap();
        let candles: Vec<Candle> = (0..4).map(|i| Candle { open_time: t0 + i * DAY, open: 100.0, high: 100.0, low: 100.0, close: 100.0 + i as f64, volume: 1.0, quote_volume: None, taker_buy: None }).collect();
        let study = compute_study(&parse_studies("vwap:4:1:0:0", 12)[0], &candles);
        assert_eq!(study.label, "VWAP Quarter ±1");
        assert_eq!(line(&study, "vwap")[0], None, "September's quarter began before these bars");
        assert!(line(&study, "vwap")[1].is_some(), "October begins one");
        assert_eq!(anchor_period(parse_iso("2026-10-01").unwrap(), 4), anchor_period(parse_iso("2026-12-31").unwrap(), 4));
        assert_ne!(anchor_period(parse_iso("2026-09-30").unwrap(), 4), anchor_period(parse_iso("2026-10-01").unwrap(), 4));
    }

    #[test]
    fn a_period_whose_start_the_chart_does_not_hold_is_left_out() {
        // From Tuesday: this week's average would be of its later bars alone.
        let candles = at_midnight("2026-08-04", &[100.0, 200.0, 300.0, 500.0]);
        let week = compute_study(&parse_studies("vwap:1:1:0:0", 12)[0], &candles);
        assert!(line(&week, "vwap").iter().all(Option::is_none));
        assert_eq!(week.stats[0].0, "Needs", "and says to scroll back");
        // From noon: that day is left out, the next is whole.
        let t0 = parse_iso("2026-08-03").unwrap() + 12 * HOUR;
        let noon: Vec<Candle> = (0..3).map(|i| Candle { open_time: t0 + i * 12 * HOUR, open: 100.0, high: 100.0, low: 100.0, close: 100.0, volume: 1.0, quote_volume: None, taker_buy: None }).collect();
        let day = compute_study(&parse_studies("vwap", 12)[0], &noon);
        assert_eq!(line(&day, "vwap"), &vec![None, Some(100.0), Some(100.0)]);
        assert_eq!(line(&day, "prevVwap"), &vec![None, None, None], "nothing to carry from a day left out");
    }

    #[test]
    fn cvd_divergences_detect_regular_hidden_and_respect_resets() {
        let t0 = parse_iso("2026-08-03").unwrap();
        // Build 15 hourly bars with two clear swing highs (bars 3 and 9):
        // bar 3: price high 110, CVD rises sharply; bar 9: price higher high 120, CVD lower high -> regular bearish div.
        let highs = [100.0, 102.0, 105.0, 110.0, 106.0, 103.0, 102.0, 106.0, 112.0, 120.0, 114.0, 108.0, 105.0, 104.0, 103.0];
        let buys =  [  8.0,   8.0,   8.0,   9.0,   2.0,   2.0,   2.0,   5.0,   5.0,   5.0,   3.0,   3.0,   3.0,   3.0,   3.0];
        let bars: Vec<Candle> = (0..highs.len())
            .map(|i| Candle { open_time: t0 + i as i64 * HOUR, open: 100.0, high: highs[i], low: 95.0, close: 100.0, volume: 10.0, quote_volume: None, taker_buy: Some(buys[i]) })
            .collect();
        let (raw, runs, _, _, _) = cvd_bars_with_runs(&bars, None);
        let divs = cvd_divergences(&bars, &raw, &runs, 2, false, bars.len());
        assert!(divs.iter().any(|d| d.bear && !d.hidden && d.from == 3 && d.to == 9), "regular bearish divergence detected: {divs:?}");

        // With a daily reset placed between the two swings (bar 6 starts next UTC day), no divergence may bridge the reset.
        let mut reset_bars = bars.clone();
        for (i, b) in reset_bars.iter_mut().enumerate() {
            b.open_time = if i < 6 { t0 + i as i64 * HOUR } else { t0 + DAY + (i - 6) as i64 * HOUR };
        }
        let (raw_r, runs_r, resets_r, _, _) = cvd_bars_with_runs(&reset_bars, Some(0));
        assert_eq!(resets_r, vec![6]);
        let across_reset = cvd_divergences(&reset_bars, &raw_r, &runs_r, 2, false, reset_bars.len());
        assert!(!across_reset.iter().any(|d| d.from == 3 && d.to == 9), "never bridge a CVD reset");

        // Forming bar is excluded from confirming pivots (non-repainting).
        let forming = cvd_divergences(&bars[..12], &raw[..12], &runs[..12], 2, false, 11);
        assert!(!forming.iter().any(|d| d.to == 9), "pivot at 9 needs 2 closed bars after it (10 and 11)");
    }

    #[test]
    fn a_gap_at_the_start_is_not_taken_for_the_bars_length() {
        let mut bars = series("2026-08-03", 30, HOUR, |_| (None, None, None, None, None));
        bars[0].open_time -= 3 * DAY;
        let vwap = compute_study(&parse_studies("vwap", 12)[0], &bars);
        assert!(line(&vwap, "vwap").iter().any(Option::is_some) && vwap.stats.is_empty());
        assert!(!compute_study(&parse_studies("sessions", 12)[0], &bars).boxes.is_empty());
    }

    #[test]
    fn vwap_says_why_it_draws_nothing() {
        let days = series("2026-08-03", 5, DAY, |_| (None, None, None, None, None));
        let study = compute_study(&parse_studies("vwap", 12)[0], &days);
        assert!(line(&study, "vwap").iter().all(Option::is_none), "a session is no longer than a daily bar");
        assert_eq!(study.stats[0].0, "Anchor");
        let weekly = compute_study(&parse_studies("vwap:1:1:0:0", 12)[0], &days);
        assert!(line(&weekly, "vwap").iter().all(Option::is_some) && weekly.stats.is_empty(), "a week folds daily bars");

        let silent = series("2026-08-03", 5, HOUR, |_| (None, None, None, None, Some(0.0)));
        let study = compute_study(&parse_studies("vwap", 12)[0], &silent);
        assert!(line(&study, "vwap").iter().all(Option::is_none), "never the last price");
        assert_eq!(study.stats[0].0, "Volume");
        assert!(compute_study(&parse_studies("vwap", 12)[0], &[]).stats.is_empty(), "no bars yet is not a complaint");
    }

    #[test]
    fn keltner_is_an_ema_with_bands_at_multiples_of_atr() {
        let candles = series("2026-08-01", 60, DAY, |i| (None, Some(101.0 + i as f64), Some(99.0 + i as f64), Some(100.0 + i as f64), None));
        let study = compute_study(&parse_studies("keltner:20:2.5:10", 12)[0], &candles);
        assert_eq!(study.id, "keltner:20:2.5:10");
        assert_eq!(study.label, "KC 20 2.5 10");
        let close: Series = candles.iter().map(|c| Some(c.close)).collect();
        let (basis, atr) = (indicators::ema(&close, 20), indicators::atr(&candles, 10));
        assert_eq!(line(&study, "basis")[59], basis[59]);
        assert_eq!(line(&study, "upper")[59], Some(basis[59].unwrap() + 2.5 * atr[59].unwrap()));
        assert_eq!(line(&study, "lower")[59], Some(basis[59].unwrap() - 2.5 * atr[59].unwrap()));
        assert_eq!((study.fills[0].upper, study.fills[0].lower, study.fills[0].key), ("upper", "lower", "fill"));
        assert_eq!(parse_studies("keltner", 12)[0].id(), "keltner:20:2:10");
    }

    #[test]
    fn supertrend_trails_one_side_and_turns_on_a_close_through_it() {
        // Forty days up, forty down: one turn, to a sell, and its stop held above.
        let price = |i: usize| if i < 40 { 100.0 + 2.0 * i as f64 } else { 178.0 - 2.0 * (i - 40) as f64 };
        let candles = series("2026-08-01", 80, DAY, |i| (Some(price(i)), Some(price(i) + 1.0), Some(price(i) - 1.0), Some(price(i)), None));
        let study = compute_study(&parse_studies("supertrend", 12)[0], &candles);
        assert_eq!((study.id.as_str(), study.label.as_str()), ("supertrend:10:3:5:0", "SuperTrend 10 3"));
        let (up, down) = (line(&study, "up"), line(&study, "down"));
        assert!(up[..9].iter().chain(&down[..9]).all(Option::is_none), "no stop before ATR has its bars");
        for i in 9..80 {
            assert!(up[i].is_some() != down[i].is_some(), "one side a bar, bar {i}");
        }
        for i in 10..40 {
            assert!(up[i] >= up[i - 1], "an up stop never loosens, bar {i}");
            assert!(up[i].unwrap() < candles[i].close);
        }
        assert!(!study.lines[0].badge && study.lines[1].badge, "the badge is the side in force");
        assert_eq!(study.markers.len(), 1);
        let turn = candles.iter().position(|c| c.open_time == study.markers[0].time).unwrap();
        assert!(turn > 40 && down[turn].is_some() && up[turn - 1].is_some());
        assert!(candles[turn].close < up[turn - 1].unwrap(), "turns on the close through the stop before");
        assert_eq!((study.markers[0].text.as_str(), study.markers[0].above, study.markers[0].plot, study.markers[0].price), ("Sell", true, "sell", down[turn]));
        for i in turn + 1..80 {
            assert!(down[i] <= down[i - 1], "a down stop never loosens, bar {i}");
        }

        let atr = indicators::atr(&candles, 10);
        assert_eq!(up[9], Some(price(9) - 3.0 * atr[9].unwrap()), "(H+L)/2 less three ATRs");
        let sma = compute_study(&parse_studies("supertrend:7:2:4:1", 12)[0], &candles);
        assert_eq!(sma.label, "SuperTrend 7 2");
        let tr_sma = indicators::sma(&indicators::true_range(&candles), 7);
        assert_eq!(line(&sma, "up")[6], Some(price(6) - 2.0 * tr_sma[6].unwrap()));
    }

    #[test]
    fn the_ichimoku_cloud_runs_ahead_of_the_bars_and_price_behind_them() {
        let candles = series("2026-08-01", 120, DAY, |i| (None, Some(110.0 + i as f64), Some(90.0 + i as f64), Some(100.0 + i as f64), None));
        let study = compute_study(&parse_studies("ichimoku", 12)[0], &candles);
        assert_eq!(study.id, "ichimoku:9:26:52:26");
        let (conversion, base, a, b, lag) = (line(&study, "conversion"), line(&study, "base"), line(&study, "leadA"), line(&study, "leadB"), line(&study, "lagging"));
        assert_eq!(conversion.len(), 120);
        // The mid of the last nine highs and lows.
        assert_eq!(conversion[119], Some(((110.0 + 119.0) + (90.0 + 111.0)) / 2.0));
        assert_eq!(base[119], Some(((110.0 + 119.0) + (90.0 + 94.0)) / 2.0));
        // Displacement 26 moves it 25 bars, as the usual displacement does.
        assert_eq!(a.len(), 145, "past the last bar");
        assert_eq!(a[144], Some((conversion[119].unwrap() + base[119].unwrap()) / 2.0));
        assert_eq!(b[144], Some(((110.0 + 119.0) + (90.0 + 68.0)) / 2.0));
        assert_eq!(lag[94], Some(candles[119].close), "today's close, 25 bars back");
        assert_eq!(lag.len(), 120);
        assert_eq!(lag[95], None);
        assert!(study.lines.iter().filter(|l| l.badge).all(|l| l.key == "conversion" || l.key == "base"), "no axis badge for a value in the future");
        assert_eq!(study.fills[0].crossed_key, "cloudDown");
        let few = compute_study(&parse_studies("ichimoku", 12)[0], &[]);
        assert!(few.lines.iter().all(|l| l.values.is_empty()), "no bars, no lines");
    }

    #[test]
    fn sessions_box_each_day_from_first_bar_to_last_and_high_to_low() {
        let spiky = |i: usize| if i == 9 { (None, Some(999.0), Some(1.0), None, None) } else { (None, None, None, None, None) };
        // Midnight UTC on a summer weekday, 48 hours.
        let candles = series("2026-07-15", 48, HOUR, spiky);
        let study = compute_study(&parse_studies("sessions", 12)[0], &candles);
        assert_eq!(study.boxes.len(), 6, "three a day");
        let t0 = candles[0].open_time;
        let asia = &study.boxes[0];
        assert_eq!((asia.key, asia.from, asia.to), ("asia", t0, t0 + 7 * HOUR), "midnight to 08:00");
        let london = study.boxes.iter().find(|b| b.key == "london").unwrap();
        assert_eq!((london.from, london.to), (t0 + 7 * HOUR, t0 + 15 * HOUR), "07:00 to 15:30 in summer, in hourly bars");
        assert_eq!((london.top, london.bottom), (999.0, 1.0), "holds the spike at 09:00");
        let ny = study.boxes.iter().find(|b| b.key == "ny").unwrap();
        assert_eq!(ny.from, t0 + 14 * HOUR, "13:30 falls in the 14:00 bar's hour");
        let daily = compute_study(&parse_studies("sessions", 12)[0], &series("2026-07-15", 10, DAY, |_| (None, None, None, None, None)));
        assert!(daily.boxes.is_empty());
        assert_eq!(daily.stats[0].0, "Needs", "says why it draws nothing");
    }

    #[test]
    fn moon_phases_mark_the_bar_they_fall_in() {
        let candles = series("2024-04-01", 30, DAY, |_| (None, None, None, None, None));
        let study = compute_study(&parse_studies("moon", 12)[0], &candles);
        let new = study.markers.iter().find(|m| m.plot == "new").unwrap();
        assert_eq!(new.time, parse_iso("2024-04-08").unwrap());
        assert!(!new.above && new.hollow);
        let full = study.markers.iter().find(|m| m.plot == "full").unwrap();
        assert_eq!(full.time, parse_iso("2024-04-23").unwrap());
        assert!(full.above && !full.hollow);
        assert!(compute_study(&parse_studies("moon", 12)[0], &[]).markers.is_empty());
    }

    #[test]
    fn bars_longer_than_what_a_study_marks_draw_none_of_it() {
        let months: Vec<Candle> = (0..14).map(|m| Candle { open_time: parse_iso(&format!("{}-{:02}-01", 2025 + m / 12, m % 12 + 1)).unwrap(), open: 100.0, high: 110.0, low: 90.0, close: 105.0, volume: 1.0, quote_volume: None, taker_buy: None }).collect();
        let moon = compute_study(&parse_studies("moon", 12)[0], &months);
        assert!(moon.markers.is_empty(), "every month has a full moon and a new one");
        assert_eq!(moon.stats[0].0, "Needs", "says why it draws nothing");
        let vwap = compute_study(&parse_studies("avwap", 12)[0], &months);
        for key in ["session", "weekly", "monthly"] {
            assert!(line(&vwap, key).iter().all(Option::is_none), "{key} is no longer than a bar");
        }
        assert!(line(&vwap, "yearly").iter().all(Option::is_some));
    }

    #[test]
    fn volume_delta_reads_the_exchanges_buyers_and_says_when_it_cannot() {
        let t0 = parse_iso("2026-08-03").unwrap();
        let bar = |i: i64, close: f64, volume: f64, taker_buy: Option<f64>| Candle { open_time: t0 + i * HOUR, open: 100.0, high: 110.0, low: 90.0, close, volume, quote_volume: None, taker_buy };
        let exact = [bar(0, 100.0, 10.0, Some(7.0)), bar(1, 100.0, 10.0, Some(2.0))];
        let study = compute_study(&parse_studies("volumedelta", 12)[0], &exact);
        assert_eq!(study.label, "Vol Delta");
        assert_eq!(study.group, Group::Delta);
        assert_eq!(line(&study, "histogram"), &vec![Some(4.0), Some(-6.0)]);
        assert_eq!(study.lines[0].kind, LineType::Histogram);
        assert!(study.stats.is_empty(), "the real thing");
        let cumulative = compute_study(&parse_studies("volumedelta:1", 12)[0], &exact);
        assert_eq!(cumulative.label, "CVD");
        assert_eq!(line(&cumulative, "cvd"), &vec![Some(4.0), Some(-2.0)]);

        // No buyers reported: from where it closed, top of the range all bought.
        let guess = [bar(0, 110.0, 10.0, None), bar(1, 100.0, 10.0, None), bar(2, 90.0, 10.0, None)];
        let study = compute_study(&parse_studies("volumedelta", 12)[0], &guess);
        assert_eq!(line(&study, "histogram"), &vec![Some(10.0), Some(0.0), Some(-10.0)]);
        assert_eq!(study.stats, vec![("Estimated", "3 of 3 bars".to_string())]);

        let silent = [bar(0, 100.0, 0.0, None)];
        let study = compute_study(&parse_studies("volumedelta", 12)[0], &silent);
        assert_eq!(line(&study, "histogram"), &vec![None]);
        assert_eq!(study.stats[0].0, "Volume");
    }

    #[test]
    fn cvd_adds_up_the_buyers_and_starts_again_at_its_anchor() {
        // Hourly bars from 22:00 to 01:00: a UTC day turns over between the second and third.
        let t0 = parse_iso("2026-08-03T22:00:00Z").unwrap();
        let bar = |i: i64, close: f64, taker_buy: Option<f64>| Candle { open_time: t0 + i * HOUR, open: 100.0, high: 110.0, low: 90.0, close, volume: 10.0, quote_volume: None, taker_buy };
        let exact = [bar(0, 100.0, Some(7.0)), bar(1, 100.0, Some(2.0)), bar(2, 100.0, Some(8.0)), bar(3, 100.0, Some(5.0))];
        let study = compute_study(&parse_studies("cvd", 12)[0], &exact);
        assert_eq!((study.id.as_str(), study.label.as_str(), study.group), ("cvd:0:0:0", "CVD", Group::Cvd));
        assert_eq!(line(&study, "cvd"), &vec![Some(4.0), Some(-2.0), Some(4.0), Some(4.0)], "a running sum of 4, -6, 6, 0");
        assert!(study.candles.is_empty(), "a line has no candles");
        assert!(study.stats.is_empty(), "exact taker buys need no legend clutter");

        let session = compute_study(&parse_studies("cvd:1", 12)[0], &exact);
        assert_eq!(session.label, "CVD Session");
        assert_eq!(line(&session, "cvd"), &vec![Some(4.0), Some(-2.0), Some(6.0), Some(6.0)], "from 0 again at midnight");
        let weekly = compute_study(&parse_studies("cvd:2", 12)[0], &exact);
        assert_eq!(line(&weekly, "cvd"), line(&study, "cvd"), "a Monday to Tuesday night is one week");

        // Each bar a candle from the sum before it to the sum after.
        let candles = compute_study(&parse_studies("cvd:1:1", 12)[0], &exact);
        assert_eq!(candles.candles, vec![Some([0.0, 4.0, 0.0, 4.0]), Some([4.0, 4.0, -2.0, -2.0]), Some([0.0, 6.0, 0.0, 6.0]), Some([6.0, 6.0, 6.0, 6.0])]);
        assert_eq!(candles.lines.iter().map(|l| l.key).collect::<Vec<_>>(), ["open", "high", "low", "cvd"]);
        assert!(candles.lines.iter().all(|l| l.style == LineStyle::None), "the candles are drawn, not the lines");

        let smoothed = compute_study(&parse_studies("cvd:0:0:2", 12)[0], &exact);
        assert_eq!(smoothed.label, "CVD · EMA 2");
        assert_eq!(line(&smoothed, "ema"), &indicators::ema(line(&smoothed, "cvd"), 2));

        // Delta bars mode (`view = 2`): per-bar histogram, no candles or reset lines.
        let bars_mode = compute_study(&parse_studies("cvd:0:2:0", 12)[0], &exact);
        assert_eq!(bars_mode.id, "cvd:0:2:0");
        assert_eq!(bars_mode.lines[0].kind, LineType::Histogram);
        assert_eq!(line(&bars_mode, "histogram"), &vec![Some(4.0), Some(-6.0), Some(6.0), Some(0.0)]);
        assert!(bars_mode.candles.is_empty() && bars_mode.resets.is_empty());
    }

    #[test]
    fn cvd_estimates_where_buyers_are_not_reported_and_says_so() {
        let t0 = parse_iso("2026-08-03").unwrap();
        let bar = |i: i64, close: f64, volume: f64, taker_buy: Option<f64>| Candle { open_time: t0 + i * HOUR, open: 100.0, high: 110.0, low: 90.0, close, volume, quote_volume: None, taker_buy };
        let guess = [bar(0, 110.0, 10.0, None), bar(1, 95.0, 10.0, None), bar(2, 90.0, 10.0, None)];
        let study = compute_study(&parse_studies("cvd", 12)[0], &guess);
        assert_eq!(line(&study, "cvd"), &vec![Some(10.0), Some(5.0), Some(-5.0)]);
        assert_eq!(study.stats[0].0, "Delta");
        assert!(study.stats[0].1.starts_with("estimated"));

        // The forming bar: its buyers come only as it closes, so it alone is estimated, and it moves the sum.
        let mut forming = [bar(0, 100.0, 10.0, Some(7.0)), bar(1, 100.0, 10.0, Some(2.0)), bar(2, 110.0, 4.0, None)];
        let study = compute_study(&parse_studies("cvd:0:1", 12)[0], &forming);
        assert_eq!(line(&study, "cvd"), &vec![Some(4.0), Some(-2.0), Some(2.0)]);
        assert_eq!(study.candles.last(), Some(&Some([-2.0, 2.0, -2.0, 2.0])));
        assert!(study.stats.is_empty(), "forming bar estimate does not clutter legend");
        forming[2].close = 90.0;
        let ticked = compute_study(&parse_studies("cvd:0:1", 12)[0], &forming);
        assert_eq!(ticked.candles.last(), Some(&Some([-2.0, -2.0, -6.0, -6.0])), "a tick moves the forming bar's candle");

        let mixed = [bar(0, 110.0, 10.0, None), bar(1, 100.0, 10.0, Some(5.0)), bar(2, 100.0, 10.0, Some(5.0))];
        assert!(compute_study(&parse_studies("cvd", 12)[0], &mixed).stats.is_empty());

        // A bar with no trades holds the sum; a market with none has no CVD.
        let quiet = [bar(0, 110.0, 10.0, None), bar(1, 100.0, 0.0, None)];
        assert_eq!(line(&compute_study(&parse_studies("cvd", 12)[0], &quiet), "cvd"), &vec![Some(10.0), Some(10.0)]);
        let silent = [bar(0, 100.0, 0.0, None)];
        let study = compute_study(&parse_studies("cvd:0:1", 12)[0], &silent);
        assert_eq!((line(&study, "cvd"), study.candles.clone()), (&vec![None], vec![None]));
        assert_eq!(study.stats[0].0, "Volume");
        assert!(compute_study(&parse_studies("cvd", 12)[0], &[]).lines[0].values.is_empty());
    }

    #[test]
    fn a_multiplier_keeps_its_tenths_and_a_length_stays_whole() {
        assert_eq!(ids("bb:20:2.5"), ["bb:20:2.5"]);
        assert_eq!(ids("bb:20:0.3"), ["bb:20:0.3"], "not 0.30000000000000004");
        assert_eq!(ids("ema:50.4"), ["ema:50"]);
        assert_eq!(ids("bb"), ["bb:20:2"], "older ids read as they did");
        assert_eq!(parse_studies("bb:20:2.5", 12)[0].label(), "BB 20 2.5");
        assert_eq!(ids("bb:20:11,vwap:9"), Vec::<String>::new(), "out of range is dropped");
        assert_eq!(ids("oi:255:1:0"), ["oi:255:1:0"]);
    }

    #[test]
    fn swing_map_tags_confirmed_turns() {
        let mut prices = Vec::new();
        for leg in 0..4 {
            for _ in 0..10 {
                let last = prices.last().copied().unwrap_or(100.0);
                prices.push(if leg % 2 == 0 { last + 2.0 } else { last - 2.0 });
            }
        }
        let t0 = parse_iso("2026-08-03").unwrap();
        let candles: Vec<Candle> = prices
            .iter()
            .enumerate()
            .map(|(i, &p)| Candle { open_time: t0 + i as i64 * DAY, open: p, high: p + 0.5, low: p - 0.5, close: p, volume: 1.0, quote_volume: None, taker_buy: None })
            .collect();
        let study = compute_study(&parse_studies("swingmap:3:3", 12)[0], &candles);
        assert!(study.markers.len() >= 2);
        assert!(study.markers.iter().all(|m| ["HH", "HL", "LH", "LL", "H", "L"].contains(&m.text.split(' ').next().unwrap())));
        assert!(study.markers.iter().any(|m| m.above) && study.markers.iter().any(|m| !m.above));

        let zig = line(&study, "zigzag");
        let first = zig.iter().position(Option::is_some).unwrap();
        let last = zig.iter().rposition(Option::is_some).unwrap();
        assert!(zig[first..=last].iter().all(Option::is_some));
        assert_eq!(study.stats.iter().map(|s| s.0).collect::<Vec<_>>(), ["Swings", "Avg rise", "Avg rise time", "Avg drop", "Avg drop time"]);
        let last_marker = study.markers.last().unwrap();
        let idx = candles.iter().position(|c| c.open_time == last_marker.time).unwrap();
        assert!(idx <= candles.len() - 1 - 3);
    }

    #[test]
    fn durations_read_to_the_hour() {
        assert_eq!(format_duration((2 * DAY + 4 * HOUR) as f64), "2d 4h");
        assert_eq!(format_duration((3 * DAY) as f64), "3d");
        assert_eq!(format_duration((6 * HOUR + 59 * 60_000) as f64), "6h");
    }
}
