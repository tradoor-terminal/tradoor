// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

//! Alert rules on a chart's indicators: `rsi:14/rsi crossing_down 30`.
//!
//! A rule is one to four rows joined by `&` (all of them) or `|` (any of them).
//! A row weighs one line — a study's, by its id and line key, or a bar field —
//! against a number, another line, a channel or a multiple of its own average,
//! or looks for a divergence between the line and price. It is weighed on the
//! very lines the chart draws (`compute_study_with`), so an alert cannot
//! disagree with the line it was set on, and the page and the server weigh it
//! with this one implementation.
//!
//! A line a Frost Script draws is read as a study's: `fx-k3j9a2:14:2/p0` is the
//! first line of that script with its settings at 14 and 2, as the chart ids it.
//! The script is not run here: whoever weighs the rule runs it on the same bars
//! and hands its lines over (`scripts`, `script_study`).
//!
//! The text is the wire format AND the key: `to_text` writes it normalised —
//! studies by their full id, numbers plainly, rows in order — so two readers'
//! equal rules are one string, and the server weighs them once.
//!
//! ```text
//! ema:21/ema crossing_up ema:50/ema
//! rsi:14/rsi exiting 30..70
//! volume greater 2x20                      twice the average of the 20 bars before
//! close moving_up:12 5                     up 5% within 12 bars
//! macd:12:26:9/histogram rising 3          higher on each of the last 3 bars
//! rsi:14/rsi bull_div 5:5:60               pivots 5 left, 5 right, at most 60 bars apart
//! rsi:14/rsi less 30 & volume greater 2x20
//! fx-k3j9a2:14:2/p0 crossing_up fx-k3j9a2:14:2/p1
//! ```
//!
//! A row is weighed on every bar: `greater` holds on each bar the line is above,
//! and how often that is told is the alert's trigger, not the rule's.

use crate::format::{parse_number, plain};
use crate::indicators::{cross_over, cross_under, pivot_highs, pivot_lows, sma, Pivot, Series};
use crate::sort::insertion_sort_by;
use crate::studies::{compute_study_with, parse_studies, ComputedStudy, Group, StudyInputs, StudyKind, StudyLine, StudySpec, FORMULA_LINES};
use crate::Candle;

pub const MAX_ROWS: usize = 4;
/// Scripts one rule reads lines of, one with other settings counted again: each is run at every close.
pub const MAX_SCRIPTS: usize = 4;
/// Settings a script's id carries at most, as Frost Script allows.
const MAX_SETTINGS: usize = 40;
/// Bars a window may reach back: an average, a move, a rise, the span between two pivots.
pub const MAX_BARS: usize = 500;
/// Bars either side of a pivot.
pub const MAX_PIVOT: usize = 50;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Field {
    Open,
    High,
    Low,
    Close,
    Volume,
    /// Turnover in the quote asset: a fixed amount means the same on every coin,
    /// which one in the coin's own units does not.
    Quote,
}

const FIELDS: [(Field, &str); 6] = [(Field::Open, "open"), (Field::High, "high"), (Field::Low, "low"), (Field::Close, "close"), (Field::Volume, "volume"), (Field::Quote, "quote")];

#[derive(Clone, Debug, PartialEq)]
pub enum Source {
    Field(Field),
    /// A study's line: `ema:50/ema`, `macd:12:26:9/signal`.
    Line(StudySpec, String),
    /// A line a Frost Script draws: the script with its settings, as the chart ids it, and the line's key there (`p0`).
    Script(String, &'static str),
}

/// What a script's line is called, by the script's id and the line's key: a rule does not carry it.
pub type Names<'a> = &'a dyn Fn(&str, &str) -> Option<String>;

#[derive(Clone, Debug, PartialEq)]
pub enum Level {
    Value(f64),
    Source(Source),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Target {
    Level(Level),
    /// Between two bounds, either way round: `30..70`, `bb:20:2/lower..bb:20:2/upper`.
    Channel(Level, Level),
    /// `2x20`: this many times the row's own line averaged over the bars before this
    /// one, so a spike does not raise the average it is measured against.
    Average(f64, usize),
    /// A percent for `moving_up` and `moving_down`.
    Percent(f64),
    /// Bars for `rising` and `falling`.
    Bars(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Divergence {
    /// Bullish reads the lows, bearish the highs.
    pub bullish: bool,
    /// Regular: price makes the new extreme and the line does not. Hidden: the line
    /// makes it and price does not.
    pub hidden: bool,
    pub left: usize,
    pub right: usize,
    /// The most bars between the two pivots compared.
    pub span: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Crossing,
    CrossingUp,
    CrossingDown,
    Greater,
    Less,
    Entering,
    Exiting,
    /// Up (down) by at least the target's percent within this many bars.
    MovingUp(usize),
    MovingDown(usize),
    /// Higher (lower) than the bar before on each of the target's bars.
    Rising,
    Falling,
    /// Pivots of the line against price at the same bars, told on the bar the
    /// second pivot is known: its `right` bars after it.
    Divergence(Divergence),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub source: Source,
    pub op: Op,
    pub target: Option<Target>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Rule {
    /// Any row firing fires the rule; otherwise every row must.
    pub any: bool,
    pub rows: Vec<Row>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RuleError {
    pub what: &'static str,
    /// The part of the text it is about.
    pub token: String,
}

fn fail<T>(what: &'static str, token: &str) -> Result<T, RuleError> {
    Err(RuleError { what, token: token.to_string() })
}

/// A whole number of bars, from 1 to `max`.
fn count(s: &str, max: usize) -> Option<usize> {
    let v = parse_number(s)?;
    (v >= 1.0 && v <= max as f64 && v == (v as usize) as f64).then_some(v as usize)
}

fn number(s: &str) -> Option<f64> {
    parse_number(s).filter(|v| v.is_finite())
}

/// Whether `id` is a script with its settings as a chart ids it: `fx-k3j9a2`, then a number each.
fn is_script(id: &str) -> bool {
    let mut parts = id.split(':');
    let kind = parts.next().and_then(|k| k.strip_prefix("fx-")).unwrap_or("");
    let mut settings = 0;
    !kind.is_empty() && kind.len() <= 48 && kind.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')) && parts.all(|v| {
        settings += 1;
        settings <= MAX_SETTINGS && number(v).is_some()
    })
}

/// A script's settings, off its id: `fx-k3j9a2:14:2` has 14 and 2.
pub fn script_settings(id: &str) -> Vec<f64> {
    id.split(':').skip(1).filter_map(number).collect()
}

/// A script's lines as a study's, for `evaluate`: `id` as the rule names it, and what each line
/// holds a bar, NaN for nothing, in the order the script draws them. Each comes with the bars the
/// chart moves it by, to the right above 0, so a rule reads at a bar what is drawn there.
pub fn script_study(id: &str, lines: &[(&[f64], i32)]) -> ComputedStudy {
    let lines = FORMULA_LINES.iter().zip(lines).map(|(key, (values, offset))| {
        let at = |i: usize| i.checked_add_signed(-(*offset as isize)).and_then(|i| values.get(i)).copied().filter(|v| v.is_finite());
        StudyLine::line(key, "", (0..values.len()).map(at).collect())
    });
    ComputedStudy {
        id: id.to_string(),
        kind: StudyKind::Formula,
        label: String::new(),
        group: Group::Price,
        params: Vec::new(),
        lines: lines.collect(),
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

impl Source {
    fn parse(s: &str) -> Result<Self, RuleError> {
        if let Some((f, _)) = FIELDS.iter().find(|(_, name)| *name == s) {
            return Ok(Self::Field(*f));
        }
        let Some((id, key)) = s.split_once('/') else { return fail("not a field or a study's line", s) };
        if id.contains(',') || key.is_empty() {
            return fail("not a study's line", s);
        }
        if id.starts_with("fx-") {
            return match FORMULA_LINES.iter().find(|k| **k == key) {
                Some(key) if is_script(id) => Ok(Self::Script(id.to_string(), key)),
                _ => fail("not a script's line", s),
            };
        }
        let Some(spec) = parse_studies(id, 1).pop() else { return fail("not a study, or its inputs are out of range", s) };
        // Their lines are worked out elsewhere (the page's formulas, the bars on
        // screen) or they draw no line at all.
        // Open interest is read from the server, not the candles: not until a rule is handed it.
        if matches!(spec.kind, StudyKind::Sessions | StudyKind::Moon | StudyKind::VisibleProfile | StudyKind::LiqLevels | StudyKind::Flow | StudyKind::Formula | StudyKind::OpenInterest) {
            return fail("this study has no line a rule can read", s);
        }
        Ok(Self::Line(spec, key.to_string()))
    }

    fn text(&self) -> String {
        match self {
            Self::Field(f) => FIELDS.iter().find(|(g, _)| g == f).map_or("", |(_, name)| name).to_string(),
            Self::Line(spec, key) => format!("{}/{key}", spec.id()),
            Self::Script(id, key) => format!("{id}/{key}"),
        }
    }

    /// `RSI 14`, `MACD 12 26 9 Signal`, `Close`; a script's line as `names` has it.
    fn name(&self, names: Names) -> String {
        match self {
            Self::Script(id, key) => names(id, key).unwrap_or_else(|| self.text()),
            Self::Field(Field::Quote) => "Quote Volume".into(),
            Self::Field(f) => title_case(FIELDS.iter().find(|(g, _)| g == f).map_or("", |(_, name)| name)),
            // A study of one line is named by the study alone.
            Self::Line(spec, key) if key == spec.kind.as_str() => spec.label(),
            Self::Line(spec, key) => format!("{} {}", spec.label(), match key.as_str() {
                "k" => "%K".into(),
                "d" => "%D".into(),
                other => title_case(other),
            }),
        }
    }

    fn spec(&self) -> Option<&StudySpec> {
        match self {
            Self::Line(spec, _) => Some(spec),
            Self::Field(_) | Self::Script(..) => None,
        }
    }
}

fn title_case(s: &str) -> String {
    let mut c = s.chars();
    c.next().map_or(String::new(), |f| f.to_ascii_uppercase().to_string() + c.as_str())
}

impl Level {
    fn name(&self, names: Names) -> String {
        match self {
            Self::Value(v) => plain(*v),
            Self::Source(s) => s.name(names),
        }
    }

    fn parse(s: &str) -> Result<Self, RuleError> {
        match number(s) {
            Some(v) => Ok(Self::Value(v)),
            None => Source::parse(s).map(Self::Source),
        }
    }

    fn text(&self) -> String {
        match self {
            Self::Value(v) => plain(*v),
            Self::Source(s) => s.text(),
        }
    }
}

impl Op {
    fn parse(s: &str) -> Result<Self, RuleError> {
        let (name, arg) = s.split_once(':').map_or((s, None), |(n, a)| (n, Some(a)));
        let plain_op = |op| if arg.is_none() { Ok(op) } else { fail("takes no number after it", s) };
        let window = |up| match arg.and_then(|a| count(a, MAX_BARS)) {
            Some(n) => Ok(if up { Self::MovingUp(n) } else { Self::MovingDown(n) }),
            None => fail("needs its bars: moving_up:12", s),
        };
        let divergence = |bullish, hidden| Ok(Self::Divergence(Divergence { bullish, hidden, left: 0, right: 0, span: 0 }));
        match name {
            "crossing" => plain_op(Self::Crossing),
            "crossing_up" => plain_op(Self::CrossingUp),
            "crossing_down" => plain_op(Self::CrossingDown),
            "greater" => plain_op(Self::Greater),
            "less" => plain_op(Self::Less),
            "entering" => plain_op(Self::Entering),
            "exiting" => plain_op(Self::Exiting),
            "rising" => plain_op(Self::Rising),
            "falling" => plain_op(Self::Falling),
            "moving_up" => window(true),
            "moving_down" => window(false),
            "bull_div" if arg.is_none() => divergence(true, false),
            "bear_div" if arg.is_none() => divergence(false, false),
            "hidden_bull_div" if arg.is_none() => divergence(true, true),
            "hidden_bear_div" if arg.is_none() => divergence(false, true),
            _ => fail("not a condition", s),
        }
    }

    fn text(&self) -> String {
        match self {
            Self::Crossing => "crossing".into(),
            Self::CrossingUp => "crossing_up".into(),
            Self::CrossingDown => "crossing_down".into(),
            Self::Greater => "greater".into(),
            Self::Less => "less".into(),
            Self::Entering => "entering".into(),
            Self::Exiting => "exiting".into(),
            Self::Rising => "rising".into(),
            Self::Falling => "falling".into(),
            Self::MovingUp(n) => format!("moving_up:{n}"),
            Self::MovingDown(n) => format!("moving_down:{n}"),
            Self::Divergence(d) => format!("{}{}_div", if d.hidden { "hidden_" } else { "" }, if d.bullish { "bull" } else { "bear" }),
        }
    }
}

impl Row {
    fn parse(s: &str) -> Result<Self, RuleError> {
        let mut parts = s.split_whitespace();
        let (Some(source), Some(op), Some(target), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            return fail("a row is a line, a condition and what it is weighed against", s.trim());
        };
        let source = Source::parse(source)?;
        let mut op = Op::parse(op)?;
        let target = match &mut op {
            Op::Crossing | Op::CrossingUp | Op::CrossingDown | Op::Greater | Op::Less => {
                if let Some((k, len)) = target.split_once('x').and_then(|(k, len)| Some((number(k)?, count(len, MAX_BARS)?))) {
                    if k <= 0.0 {
                        return fail("a multiple of the average is above 0", target);
                    }
                    Some(Target::Average(k, len))
                } else {
                    Some(Target::Level(Level::parse(target)?))
                }
            }
            Op::Entering | Op::Exiting => {
                let Some((lo, hi)) = target.split_once("..") else { return fail("a channel is two bounds: 30..70", target) };
                Some(Target::Channel(Level::parse(lo)?, Level::parse(hi)?))
            }
            Op::MovingUp(_) | Op::MovingDown(_) => match number(target) {
                Some(p) if p > 0.0 => Some(Target::Percent(p)),
                _ => return fail("a move is a percent above 0", target),
            },
            Op::Rising | Op::Falling => match count(target, MAX_BARS) {
                Some(n) => Some(Target::Bars(n)),
                None => return fail("a rise is a number of bars", target),
            },
            Op::Divergence(d) => {
                let mut nums = target.split(':');
                let (Some(left), Some(right), Some(span), None) = (nums.next().and_then(|v| count(v, MAX_PIVOT)), nums.next().and_then(|v| count(v, MAX_PIVOT)), nums.next().and_then(|v| count(v, MAX_BARS)), nums.next()) else {
                    return fail("a divergence is its pivots' left and right bars and the most bars between two: 5:5:60", target);
                };
                (d.left, d.right, d.span) = (left, right, span);
                None
            }
        };
        if matches!(op, Op::Divergence(_)) && matches!(source, Source::Field(_)) {
            return fail("a divergence is a study's line against price", s.trim());
        }
        Ok(Self { source, op, target })
    }

    fn text(&self) -> String {
        let target = match (&self.op, &self.target) {
            (Op::Divergence(d), _) => format!("{}:{}:{}", d.left, d.right, d.span),
            (_, Some(Target::Level(l))) => l.text(),
            (_, Some(Target::Channel(a, b))) => format!("{}..{}", a.text(), b.text()),
            (_, Some(Target::Average(k, len))) => format!("{}x{len}", plain(*k)),
            (_, Some(Target::Percent(p))) => plain(*p),
            (_, Some(Target::Bars(n))) => n.to_string(),
            (_, None) => String::new(),
        };
        format!("{} {} {target}", self.source.text(), self.op.text())
    }

    /// `RSI 14 Crossing Down 30`, `Volume Greater Than 2× average of 20`.
    fn describe(&self, names: Names) -> String {
        let s = self.source.name(names);
        let target = |t: &Option<Target>| match t {
            Some(Target::Level(l)) => l.name(names),
            Some(Target::Average(k, len)) => format!("{}× average of {len}", plain(*k)),
            Some(Target::Channel(a, b)) => format!("{} – {}", a.name(names), b.name(names)),
            Some(Target::Percent(p)) => format!("{}%", plain(*p)),
            Some(Target::Bars(n)) => format!("{n} bar{}", if *n == 1 { "" } else { "s" }),
            None => String::new(),
        };
        let t = target(&self.target);
        match self.op {
            Op::Crossing => format!("{s} Crossing {t}"),
            Op::CrossingUp => format!("{s} Crossing Up {t}"),
            Op::CrossingDown => format!("{s} Crossing Down {t}"),
            Op::Greater => format!("{s} Greater Than {t}"),
            Op::Less => format!("{s} Less Than {t}"),
            Op::Entering => format!("{s} Entering {t}"),
            Op::Exiting => format!("{s} Exiting {t}"),
            Op::MovingUp(n) => format!("{s} Moving Up {t} in {n} bars"),
            Op::MovingDown(n) => format!("{s} Moving Down {t} in {n} bars"),
            Op::Rising => format!("{s} Rising for {t}"),
            Op::Falling => format!("{s} Falling for {t}"),
            Op::Divergence(d) => format!("{s} {}{} Divergence", if d.hidden { "Hidden " } else { "" }, if d.bullish { "Bullish" } else { "Bearish" }),
        }
    }

    fn sources(&self) -> impl Iterator<Item = &Source> {
        fn level(l: &Level) -> Option<&Source> {
            match l {
                Level::Source(s) => Some(s),
                Level::Value(_) => None,
            }
        }
        let (a, b) = match &self.target {
            Some(Target::Level(l)) => (level(l), None),
            Some(Target::Channel(lo, hi)) => (level(lo), level(hi)),
            _ => (None, None),
        };
        std::iter::once(&self.source).chain(a).chain(b)
    }
}

impl Rule {
    pub fn parse(text: &str) -> Result<Self, RuleError> {
        let (all, any) = (text.contains('&'), text.contains('|'));
        if all && any {
            return fail("a rule is all of its rows (&) or any of them (|), not both", text.trim());
        }
        let rows = text.split(if any { '|' } else { '&' }).map(Row::parse).collect::<Result<Vec<_>, _>>()?;
        if rows.len() > MAX_ROWS {
            return fail("at most 4 rows", text.trim());
        }
        let rule = Self { any: any && rows.len() > 1, rows };
        if rule.scripts().len() > MAX_SCRIPTS {
            return fail("at most 4 scripts in one rule", text.trim());
        }
        Ok(rule)
    }

    /// The rule written the one way equal rules are: the key it is shared under.
    pub fn to_text(&self) -> String {
        let mut rows: Vec<String> = self.rows.iter().map(Row::text).collect();
        insertion_sort_by(&mut rows, |a, b| a < b);
        rows.dedup();
        let any = self.any && rows.len() > 1;
        rows.join(if any { " | " } else { " & " })
    }

    /// What a reader is told it is: the alert's title on the page and in Telegram.
    pub fn describe(&self) -> String {
        self.describe_with(&|_, _| None)
    }

    /// As `describe`, its scripts' lines called what `names` calls them.
    pub fn describe_with(&self, names: Names) -> String {
        let rows: Vec<String> = self.rows.iter().map(|r| r.describe(names)).collect();
        rows.join(if self.any { " or " } else { " and " })
    }

    /// The studies it reads, each once.
    pub fn studies(&self) -> Vec<StudySpec> {
        let mut out: Vec<StudySpec> = Vec::new();
        for spec in self.rows.iter().flat_map(Row::sources).filter_map(Source::spec) {
            if !out.contains(spec) {
                out.push(spec.clone());
            }
        }
        out
    }

    /// The scripts' lines it reads, each once: the script with its settings, and the line's key.
    pub fn script_lines(&self) -> Vec<(&str, &'static str)> {
        let mut out: Vec<(&str, &'static str)> = Vec::new();
        for source in self.rows.iter().flat_map(Row::sources) {
            if let Source::Script(id, key) = source {
                if !out.contains(&(id, key)) {
                    out.push((id, key));
                }
            }
        }
        out
    }

    /// The scripts it reads, each once with its settings, in the order its text names them: to be
    /// run on the bars, and given to `evaluate` as `script_study`s.
    pub fn scripts(&self) -> Vec<&str> {
        let mut out: Vec<&str> = Vec::new();
        for source in self.rows.iter().flat_map(Row::sources) {
            if let Source::Script(id, _) = source {
                if !out.contains(&id.as_str()) {
                    out.push(id);
                }
            }
        }
        out
    }

    /// Its studies worked out over `candles`: what `evaluate` reads, for a caller
    /// that does not hold them already.
    pub fn compute(&self, candles: &[Candle], inputs: &StudyInputs<'_>) -> Vec<ComputedStudy> {
        self.studies().iter().map(|spec| compute_study_with(spec, candles, inputs)).collect()
    }

    /// Whether it fires, bar by bar, over `candles` and the studies worked out on
    /// them (any studies: those it does not read are passed over). A bar a row
    /// cannot judge yet — its lines still warming up — does not fire.
    pub fn evaluate(&self, candles: &[Candle], studies: &[ComputedStudy]) -> Result<Vec<bool>, RuleError> {
        let mut out: Option<Vec<bool>> = None;
        for row in &self.rows {
            let fired = row.evaluate(candles, studies)?;
            out = Some(match out {
                None => fired,
                Some(acc) => acc.iter().zip(&fired).map(|(a, b)| if self.any { *a || *b } else { *a && *b }).collect(),
            });
        }
        Ok(out.unwrap_or_else(|| vec![false; candles.len()]))
    }
}

/// A source's values, one a bar.
fn series(source: &Source, candles: &[Candle], studies: &[ComputedStudy]) -> Result<Series, RuleError> {
    let field = |f: fn(&Candle) -> f64| -> Series { candles.iter().map(|c| Some(f(c))).collect() };
    Ok(match source {
        Source::Field(Field::Open) => field(|c| c.open),
        Source::Field(Field::High) => field(|c| c.high),
        Source::Field(Field::Low) => field(|c| c.low),
        Source::Field(Field::Close) => field(|c| c.close),
        Source::Field(Field::Volume) => field(|c| c.volume),
        Source::Field(Field::Quote) => field(|c| c.quote_volume.unwrap_or(c.volume * c.close)),
        Source::Line(spec, key) => line(&spec.id(), key, source, candles, studies)?,
        Source::Script(id, key) => line(id, key, source, candles, studies)?,
    })
}

fn line(id: &str, key: &str, source: &Source, candles: &[Candle], studies: &[ComputedStudy]) -> Result<Series, RuleError> {
    let Some(study) = studies.iter().find(|s| s.id == id) else { return fail("its study is not worked out", id) };
    let Some(line) = study.lines.iter().find(|l| l.key == key) else { return fail("the study has no such line", &source.text()) };
    // Lines drawn ahead of the bars (the cloud's leading spans) run past the last one.
    let mut values = line.values.to_vec();
    values.resize(candles.len(), None);
    Ok(values)
}

fn level(l: &Level, candles: &[Candle], studies: &[ComputedStudy]) -> Result<Series, RuleError> {
    match l {
        Level::Value(v) => Ok(vec![Some(*v); candles.len()]),
        Level::Source(s) => series(s, candles, studies),
    }
}

/// `a` against `b` bar by bar, where both hold a value.
fn each(a: &Series, b: &Series, f: impl Fn(f64, f64) -> bool) -> Vec<bool> {
    a.iter().zip(b).map(|(x, y)| matches!((x, y), (Some(x), Some(y)) if f(*x, *y))).collect()
}

fn yes(v: Vec<Option<bool>>) -> Vec<bool> {
    v.into_iter().map(|b| b == Some(true)).collect()
}

impl Row {
    fn evaluate(&self, candles: &[Candle], studies: &[ComputedStudy]) -> Result<Vec<bool>, RuleError> {
        let n = candles.len();
        let a = series(&self.source, candles, studies)?;
        let against = |t: &Option<Target>| -> Result<Series, RuleError> {
            match t {
                Some(Target::Level(l)) => level(l, candles, studies),
                Some(Target::Average(k, len)) => {
                    // The average up to the bar before, so this bar's own value is not in it.
                    let avg = sma(&a, *len);
                    Ok((0..n).map(|i| if i == 0 { None } else { avg[i - 1].map(|v| v * k) }).collect())
                }
                _ => Ok(vec![None; n]),
            }
        };
        Ok(match (&self.op, &self.target) {
            (Op::CrossingUp, t) => yes(cross_over(&a, &against(t)?)),
            (Op::CrossingDown, t) => yes(cross_under(&a, &against(t)?)),
            (Op::Crossing, t) => {
                let b = against(t)?;
                yes(cross_over(&a, &b)).iter().zip(yes(cross_under(&a, &b))).map(|(u, d)| *u || d).collect()
            }
            (Op::Greater, t) => each(&a, &against(t)?, |x, y| x > y),
            (Op::Less, t) => each(&a, &against(t)?, |x, y| x < y),
            (Op::Entering | Op::Exiting, Some(Target::Channel(lo, hi))) => {
                let (lo, hi) = (level(lo, candles, studies)?, level(hi, candles, studies)?);
                let inside = |i: usize| -> Option<bool> {
                    let (x, p, q) = (a[i]?, lo[i]?, hi[i]?);
                    let (lo, hi) = if p < q { (p, q) } else { (q, p) };
                    Some(x >= lo && x <= hi)
                };
                let entering = self.op == Op::Entering;
                (0..n).map(|i| i > 0 && matches!((inside(i - 1), inside(i)), (Some(was), Some(is)) if was != is && is == entering)).collect()
            }
            (Op::MovingUp(len) | Op::MovingDown(len), Some(Target::Percent(pct))) => {
                let up = matches!(self.op, Op::MovingUp(_));
                (0..n)
                    .map(|i| {
                        let (Some(now), Some(Some(then))) = (a[i], i.checked_sub(*len).map(|j| a[j])) else { return false };
                        let base = if then < 0.0 { -then } else { then };
                        base > 0.0 && (if up { now - then } else { then - now }) / base * 100.0 >= *pct
                    })
                    .collect()
            }
            (Op::Rising | Op::Falling, Some(Target::Bars(bars))) => {
                let up = self.op == Op::Rising;
                (0..n).map(|i| i >= *bars && (i - bars..i).all(|j| matches!((a[j], a[j + 1]), (Some(x), Some(y)) if (up && y > x) || (!up && y < x)))).collect()
            }
            (Op::Divergence(d), _) => divergence(&a, candles, *d),
            _ => vec![false; n],
        })
    }
}

/// Each pivot of the line against the one before it, if near enough, and price at
/// the same two bars: told on the bar the later pivot is known.
fn divergence(line: &Series, candles: &[Candle], d: Divergence) -> Vec<bool> {
    let mut out = vec![false; candles.len()];
    let pivots: Vec<Pivot> = if d.bullish { pivot_lows(line, d.left, d.right) } else { pivot_highs(line, d.left, d.right) };
    let price = |i: usize| if d.bullish { candles[i].low } else { candles[i].high };
    for pair in pivots.windows(2) {
        let (before, now) = (pair[0], pair[1]);
        if now.index - before.index > d.span {
            continue;
        }
        // The line's extreme further on, price's not; or, hidden, the other way round.
        let line_further = if d.bullish { now.value < before.value } else { now.value > before.value };
        let price_further = if d.bullish { price(now.index) < price(before.index) } else { price(now.index) > price(before.index) };
        let price_back = if d.bullish { price(now.index) > price(before.index) } else { price(now.index) < price(before.index) };
        let line_back = if d.bullish { now.value > before.value } else { now.value < before.value };
        let found = if d.hidden { line_further && price_back } else { price_further && line_back };
        if found {
            out[now.confirmed_at] = true;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fixtures::{candles_from_closes, synthetic_closes};
    use crate::studies::compute_study;

    fn fires(text: &str, candles: &[Candle]) -> Vec<bool> {
        let rule = Rule::parse(text).unwrap();
        rule.evaluate(candles, &rule.compute(candles, &StudyInputs::default())).unwrap()
    }

    fn bars_from(closes: &[f64]) -> Vec<Candle> {
        candles_from_closes(closes, 10.0)
    }

    #[test]
    fn writes_equal_rules_the_same() {
        let a = Rule::parse("volume greater 2x20 & rsi:14/rsi  crossing_down 30.0").unwrap();
        let b = Rule::parse("rsi:14/rsi crossing_down 30 & volume greater 2x20").unwrap();
        assert_eq!(a.to_text(), b.to_text());
        assert_eq!(a.to_text(), "rsi:14/rsi crossing_down 30 & volume greater 2x20");
        // Inputs left out are the study's defaults, written in full.
        assert_eq!(Rule::parse("macd/signal crossing 0").unwrap().to_text(), "macd:12:26:9/signal crossing 0");
        assert_eq!(Rule::parse("rsi:14/rsi less 30 | rsi:14/rsi less 30").unwrap().to_text(), "rsi:14/rsi less 30");
        // What it writes reads back as itself.
        for text in ["rsi:14/rsi exiting 30..70", "close moving_up:12 5", "macd:12:26:9/histogram rising 3", "rsi:14/rsi hidden_bear_div 5:3:60", "close entering bb:20:2/lower..bb:20:2/upper", "close greater ema:200/ema | quote greater 1000000"] {
            assert_eq!(Rule::parse(text).unwrap().to_text(), text);
        }
    }

    #[test]
    fn names_itself_as_a_reader_would() {
        let name = |text: &str| Rule::parse(text).unwrap().describe();
        assert_eq!(name("rsi:14/rsi crossing_down 30"), "RSI 14 Crossing Down 30");
        assert_eq!(name("ema:21/ema crossing_up ema:50/ema"), "EMA 21 Crossing Up EMA 50");
        assert_eq!(name("macd/signal crossing 0"), "MACD 12 26 9 Signal Crossing 0");
        assert_eq!(name("stochrsi/k greater 80"), "Stoch RSI 14 14 3 3 %K Greater Than 80");
        assert_eq!(name("volume greater 2x20 & close rising 1"), "Volume Greater Than 2× average of 20 and Close Rising for 1 bar");
        assert_eq!(name("close entering bb:20:2/lower..bb:20:2/upper"), "Close Entering BB 20 2 Lower – BB 20 2 Upper");
        assert_eq!(name("close moving_up:12 5 | quote greater 1000000"), "Close Moving Up 5% in 12 bars or Quote Volume Greater Than 1000000");
        assert_eq!(name("rsi:14/rsi hidden_bull_div 5:5:60"), "RSI 14 Hidden Bullish Divergence");
    }

    #[test]
    fn refuses_what_it_cannot_weigh() {
        for text in [
            "",
            "rsi:14/rsi crossing",
            "rsi:14/rsi crossing 30 extra",
            "price greater 3",
            "rsi:0/rsi less 30",
            "rsi:14/rsi above 30",
            "rsi:14/rsi exiting 30",
            "close moving_up 5",
            "close moving_up:12 -5",
            "close rising 0",
            "close bull_div 5:5:60",
            "rsi:14/rsi bull_div 5:5",
            "rsi:14/rsi bull_div 0:5:60",
            "volume greater 0x20",
            "moon/x greater 1",
            "oi/close greater 1",
            "close greater 1 & close less 2 | close less 3",
            "close greater 1 & close greater 2 & close greater 3 & close greater 4 & close greater 5",
        ] {
            assert!(Rule::parse(text).is_err(), "{text:?} was taken");
        }
    }

    #[test]
    fn reads_the_lines_the_chart_draws() {
        let candles = bars_from(&synthetic_closes(300, 100.0));
        let rule = Rule::parse("ema:9/ema crossing_up ema:21/ema").unwrap();
        let got = rule.evaluate(&candles, &rule.compute(&candles, &StudyInputs::default())).unwrap();
        let (fast, slow) = (compute_study(&rule.studies()[0], &candles), compute_study(&rule.studies()[1], &candles));
        let want = yes(cross_over(&fast.lines[0].values, &slow.lines[0].values));
        assert_eq!(got, want);
        assert!(got.iter().any(|b| *b), "the series should cross");
        assert_eq!(rule.studies().len(), 2);
    }

    #[test]
    fn a_missing_line_is_an_error_not_silence() {
        let candles = bars_from(&synthetic_closes(50, 100.0));
        let rule = Rule::parse("rsi:14/nope less 30").unwrap();
        assert!(rule.evaluate(&candles, &rule.compute(&candles, &StudyInputs::default())).is_err());
        assert!(rule.evaluate(&candles, &[]).is_err());
    }

    /// The alert a reader could not make: "not a study, or its inputs are out of range: fx-443kxpwq6puv:14:14:20:35:1:1/p0".
    #[test]
    fn a_scripts_line_is_read_as_a_studys() {
        let text = "fx-443kxpwq6puv:14:14:20:35:1:1/p0 crossing_up 25 & fx-443kxpwq6puv:14:14:20:35:1:1/p1 crossing_up 70 & fx-9zq2m1k4x7ab:10:20:1:5:31:1:7/p8 greater 75";
        let rule = Rule::parse(text).unwrap();
        assert_eq!(rule.scripts(), ["fx-443kxpwq6puv:14:14:20:35:1:1", "fx-9zq2m1k4x7ab:10:20:1:5:31:1:7"]);
        assert_eq!(rule.script_lines().len(), 3);
        assert_eq!(Rule::parse(&rule.to_text()).unwrap().to_text(), rule.to_text(), "what it writes reads back as itself");
        assert_eq!(script_settings("fx-a:14:0.5:-3:4294967295:1767225600000"), [14.0, 0.5, -3.0, 4_294_967_295.0, 1_767_225_600_000.0]);
        let names = |id: &str, key: &str| Some(format!("{} · {key}", if id.starts_with("fx-443") { "ADX + DI" } else { "Super TDI" }));
        assert_eq!(Rule::parse("fx-443kxpwq6puv:14/p0 crossing_up 25 & fx-9:1/p8 greater fx-9:1/p7").unwrap().describe_with(&names), "ADX + DI · p0 Crossing Up 25 and Super TDI · p8 Greater Than Super TDI · p7");
        // tradoor's own scripts have a dot in their id, and a channel's bounds two between them.
        assert_eq!(Rule::parse("close entering fx-tradoor.obv:0/p0..fx-tradoor.obv:0/p1").unwrap().scripts(), ["fx-tradoor.obv:0"]);
        for bad in ["fx-/p0 less 1", "fx-a/rsi less 1", "fx-a/p33 less 1", "fx-a:x/p0 less 1", "fx-a:/p0 less 1", "fx-a b/p0 less 1", "close entering fx-a..b/p0..fx-c/p0", "fx-é/p0 less 1"] {
            assert!(Rule::parse(bad).is_err(), "{bad:?} was taken");
        }
        let many = |n: usize| (0..n).map(|i| format!("close greater fx-a:{i}/p0")).collect::<Vec<_>>().join(" & ");
        assert!(Rule::parse(&many(4)).is_ok());
        assert!(Rule::parse("close entering fx-a:1/p0..fx-a:2/p0 & close entering fx-a:3/p0..fx-a:4/p0 & close less fx-a:5/p0").is_err(), "five scripts to run at every close");
    }

    #[test]
    fn a_scripts_line_is_weighed_where_the_chart_draws_it() {
        let candles = bars_from(&[1.0, 2.0, 3.0, 4.0, 5.0]);
        let nan = f64::NAN;
        let weigh = |text: &str, values: &[f64], offset: i32| {
            let rule = Rule::parse(text).unwrap();
            rule.evaluate(&candles, &[script_study("fx-a:7", &[(&[0.0; 5], 0), (values, offset)])]).unwrap()
        };
        assert_eq!(weigh("fx-a:7/p1 crossing_up 25", &[nan, 20.0, 30.0, 24.0, 26.0], 0), [false, false, true, false, true]);
        // Moved a bar to the right, it is met a bar later; to the left, the newest bar has none of it yet.
        assert_eq!(weigh("fx-a:7/p1 greater 25", &[nan, 20.0, 30.0, 24.0, 26.0], 1), [false, false, false, true, false]);
        assert_eq!(weigh("fx-a:7/p1 greater 25", &[nan, 20.0, 30.0, 24.0, 26.0], -1), [false, true, false, true, false]);
        assert_eq!(weigh("close greater 3 & fx-a:7/p1 less 25", &[nan, 20.0, 30.0, 24.0, 26.0], 0), [false, false, false, true, false], "beside a bar field");
        let rule = Rule::parse("fx-a:7/p2 less 1").unwrap();
        assert!(rule.evaluate(&candles, &[]).is_err(), "not run");
        assert!(rule.evaluate(&candles, &[script_study("fx-a:7", &[(&[0.0; 5], 0)])]).is_err(), "it draws no third line");
    }

    #[test]
    fn crossing_a_number_and_holding_past_it() {
        let candles = bars_from(&[11.0, 12.0, 9.0, 8.0, 11.0]);
        assert_eq!(fires("close crossing_down 10", &candles), [false, false, true, false, false]);
        assert_eq!(fires("close crossing_up 10", &candles), [false, false, false, false, true]);
        assert_eq!(fires("close crossing 10", &candles), [false, false, true, false, true]);
        assert_eq!(fires("close less 10", &candles), [false, false, true, true, false]);
        // As the chart's own crosses: from the level itself, leaving it is a cross.
        assert_eq!(fires("close crossing_up 10", &bars_from(&[12.0, 10.0, 12.0])), [false, false, true]);
    }

    #[test]
    fn rows_join_all_or_any() {
        let candles = bars_from(&[10.0, 12.0, 9.0, 8.0, 11.0]);
        assert_eq!(fires("close less 10 & close less 8.5", &candles), [false, false, false, true, false]);
        assert_eq!(fires("close less 9 | close greater 11", &candles), [false, true, false, true, false]);
    }

    #[test]
    fn channels_either_way_round() {
        let candles = bars_from(&[50.0, 75.0, 60.0, 65.0, 20.0, 40.0]);
        assert_eq!(fires("close exiting 30..70", &candles), [false, true, false, false, true, false]);
        assert_eq!(fires("close entering 70..30", &candles), [false, false, true, false, false, true]);
    }

    #[test]
    fn volume_against_the_average_before_it() {
        let mut candles = bars_from(&[10.0; 8]);
        candles[6].volume = 25.0;
        candles[7].volume = 30.0;
        // Bar 6: 25 against twice 10. Bar 7: the average of bars 2..=6 is 13, twice that 26.
        assert_eq!(fires("volume greater 2x5", &candles), [false, false, false, false, false, false, true, true]);
        // Before five bars there is no average to weigh against.
        assert!(!fires("volume greater 0.5x5", &candles)[4]);
        assert!(fires("volume greater 0.5x5", &candles)[5]);
    }

    #[test]
    fn quote_volume_falls_back_to_price_times_volume() {
        let mut candles = bars_from(&[100.0, 100.0]);
        candles[0].quote_volume = None;
        assert_eq!(fires("quote greater 999", &candles), [true, true]);
        assert_eq!(fires("quote greater 1000", &candles), [false, false]);
    }

    #[test]
    fn moves_and_rises() {
        let candles = bars_from(&[100.0, 101.0, 102.0, 106.0, 105.0, 99.0]);
        assert_eq!(fires("close moving_up:3 5", &candles), [false, false, false, true, false, false]);
        assert_eq!(fires("close moving_down:2 5", &candles), [false, false, false, false, false, true]);
        assert_eq!(fires("close rising 3", &candles), [false, false, false, true, false, false]);
        assert_eq!(fires("close falling 2", &candles), [false, false, false, false, false, true]);
    }

    /// Price makes a lower low while the line makes a higher one: bars 2 and 6 are
    /// the line's lows, 6 known at bar 7 with one bar on the right.
    #[test]
    fn divergence_at_the_bar_the_second_pivot_is_known() {
        let lows = [10.0, 9.0, 8.0, 9.0, 9.5, 8.5, 7.0, 8.0, 9.0];
        let line = [50.0, 40.0, 30.0, 40.0, 45.0, 38.0, 35.0, 42.0, 48.0];
        let candles: Vec<Candle> = lows.iter().enumerate().map(|(i, &l)| Candle { open_time: i as i64, open: l + 1.0, high: l + 2.0, low: l, close: l + 1.0, volume: 1.0, quote_volume: None, taker_buy: None }).collect();
        let study = |values: &[f64]| {
            let spec = parse_studies("rsi:14", 1).pop().unwrap();
            let mut s = compute_study(&spec, &candles);
            s.lines[0].values = values.iter().map(|v| Some(*v)).collect::<Series>().into();
            s
        };
        let rule = |text: &str| Rule::parse(text).unwrap().evaluate(&candles, &[study(&line)]).unwrap();
        let at = |v: Vec<bool>| v.iter().enumerate().filter(|(_, b)| **b).map(|(i, _)| i).collect::<Vec<_>>();
        assert_eq!(at(rule("rsi:14/rsi bull_div 1:1:10")), [7]);
        assert_eq!(at(rule("rsi:14/rsi hidden_bull_div 1:1:10")), Vec::<usize>::new());
        // Too far apart to be compared.
        assert_eq!(at(rule("rsi:14/rsi bull_div 1:1:3")), Vec::<usize>::new());
        // The line falling to a lower low while price holds a higher one is the hidden kind.
        let hidden = [50.0, 40.0, 35.0, 40.0, 45.0, 38.0, 30.0, 42.0, 48.0];
        let lows_up: Vec<Candle> = candles.iter().enumerate().map(|(i, c)| Candle { low: if i == 6 { 8.5 } else { c.low }, ..*c }).collect();
        let got = Rule::parse("rsi:14/rsi hidden_bull_div 1:1:10").unwrap().evaluate(&lows_up, &[study(&hidden)]).unwrap();
        assert_eq!(at(got), [7]);
    }
}
