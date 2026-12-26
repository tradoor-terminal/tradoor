//! The built-in indicators' sources, run over the same bars as the indicators
//! themselves and held to the same numbers; and the limits, each tried.
use super::*;
use tradoor_core::indicators::{self, Series};
use tradoor_core::studies::{compute_study, parse_studies};
use tradoor_core::Candle;

const HOUR: i64 = 3_600_000;

/// Three thousand hourly bars of a walk that trends, chops and gaps, with volume that varies.
fn candles() -> Vec<Candle> {
    let mut seed = 0x2545_f491_4f6c_dd1du64;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % 10_000) as f64 / 10_000.0
    };
    let mut price = 60_000.0;
    // A Monday, so the weeks turn inside the bars.
    let start = 1_798_934_400_000 - 3 * 24 * HOUR;
    (0..3_000)
        .map(|i| {
            let drift = if (i / 400) % 2 == 0 { 8.0 } else { -6.0 };
            let open = price + (next() - 0.5) * 40.0;
            let close = open + drift + (next() - 0.5) * 300.0;
            let high = open.max(close) + next() * 120.0;
            let low = open.min(close) - next() * 120.0;
            price = close;
            Candle { open_time: start + i as i64 * HOUR, open, high, low, close, volume: 50.0 + next() * 400.0, quote_volume: None, taker_buy: None }
        })
        .collect()
}

struct Columns {
    time: Vec<f64>,
    open: Vec<f64>,
    high: Vec<f64>,
    low: Vec<f64>,
    close: Vec<f64>,
    volume: Vec<f64>,
}

fn columns(c: &[Candle]) -> Columns {
    Columns {
        time: c.iter().map(|c| c.open_time as f64).collect(),
        open: c.iter().map(|c| c.open).collect(),
        high: c.iter().map(|c| c.high).collect(),
        low: c.iter().map(|c| c.low).collect(),
        close: c.iter().map(|c| c.close).collect(),
        volume: c.iter().map(|c| c.volume).collect(),
    }
}

fn source(name: &str) -> &'static str {
    match name {
        "sma" => include_str!("../sources/sma.frost"),
        "ema" => include_str!("../sources/ema.frost"),
        "bb" => include_str!("../sources/bb.frost"),
        "keltner" => include_str!("../sources/keltner.frost"),
        "rsi" => include_str!("../sources/rsi.frost"),
        "stochrsi" => include_str!("../sources/stochrsi.frost"),
        "macd" => include_str!("../sources/macd.frost"),
        "atr" => include_str!("../sources/atr.frost"),
        "vwap" => include_str!("../sources/vwap.frost"),
        "supertrend" => include_str!("../sources/supertrend.frost"),
        "swingmap" => include_str!("../sources/swingmap.frost"),
        "keylevels" => include_str!("../sources/keylevels.frost"),
        "ribbon" => include_str!("../sources/ribbon.frost"),
        "ema200" => include_str!("../sources/ema200.frost"),
        "volume" => include_str!("../sources/volume.frost"),
        "ichimoku" => include_str!("../sources/ichimoku.frost"),
        "avwap" => include_str!("../sources/avwap.frost"),
        "moon" => include_str!("../sources/moon.frost"),
        "sessions" => include_str!("../sources/sessions.frost"),
        "cvd" => include_str!("../sources/cvd.frost"),
        "volumedelta" => include_str!("../sources/volumedelta.frost"),
        "cvdaggregated" => include_str!("../sources/cvdaggregated.frost"),
        "obv" => include_str!("../sources/obv.frost"),
        "emacross" => include_str!("../sources/emacross.frost"),
        "smacross" => include_str!("../sources/smacross.frost"),
        "flowmarks" => include_str!("../sources/flowmarks.frost"),
        "fvg" => include_str!("../sources/fvg.frost"),
        "aggregatedvolume" => include_str!("../sources/aggregatedvolume.frost"),
        "aggregatedliquidations" => include_str!("../sources/aggregatedliquidations.frost"),
        "aggregatedfunding" => include_str!("../sources/aggregatedfunding.frost"),
        "obdepth" => include_str!("../sources/obdepth.frost"),
        "longshortratio" => include_str!("../sources/longshortratio.frost"),
        "coinbasepremium" => include_str!("../sources/coinbasepremium.frost"),
        _ => panic!("no source {name}"),
    }
}

fn run_source(name: &str, inputs: &[f64], c: &[Candle]) -> Output {
    let k = columns(c);
    let bars = Bars { time: &k.time, open: &k.open, high: &k.high, low: &k.low, close: &k.close, volume: &k.volume, buy: &[], others: &[] };
    run(source(name), inputs, &bars, 2).unwrap_or_else(|e| panic!("{name}: {e}"))
}

fn line<'a>(out: &'a Output, title: &str) -> &'a [f64] {
    &out.plots.iter().find(|p| p.title == title).unwrap_or_else(|| panic!("no line {title}")).values
}

/// The formula's line against the indicator's: no value in the same bars, and the
/// same number in the rest — to the last bit where `exact`, else to a billionth.
fn same(name: &str, got: &[f64], want: &Series, exact: bool) {
    assert_eq!(got.len(), want.len(), "{name}: bars");
    let mut compared = 0;
    for (i, (g, w)) in got.iter().zip(want).enumerate() {
        match w {
            None => assert!(g.is_nan(), "{name}: bar {i} has {g}, the indicator none"),
            Some(w) => {
                let ok = if exact { g == w } else { (g - w).abs() <= 1e-9 * w.abs().max(1.0) };
                assert!(ok, "{name}: bar {i} is {g}, the indicator {w}");
                compared += 1;
            }
        }
    }
    assert!(compared > 1_000, "{name}: only {compared} bars to compare");
}

fn closes(c: &[Candle]) -> Series {
    c.iter().map(|c| Some(c.close)).collect()
}

#[test]
fn the_averages_are_the_charts_own() {
    let c = candles();
    same("sma", line(&run_source("sma", &[20.0], &c), "SMA"), &indicators::sma(&closes(&c), 20), false);
    same("ema", line(&run_source("ema", &[50.0], &c), "EMA"), &indicators::ema(&closes(&c), 50), true);
    same("ema 200", line(&run_source("ema", &[200.0], &c), "EMA"), &indicators::ema(&closes(&c), 200), true);
}

#[test]
fn bollinger_and_keltner_bands_are_the_charts_own() {
    let c = candles();
    let out = run_source("bb", &[20.0, 2.0], &c);
    let b = indicators::bollinger(&closes(&c), 20, 2.0);
    same("bb upper", line(&out, "Upper"), &b.upper, true);
    same("bb basis", line(&out, "Basis"), &b.basis, true);
    same("bb lower", line(&out, "Lower"), &b.lower, true);
    assert_eq!(out.fills, vec![Fill { upper: 0, lower: 2, color: 0x2962_ffff }]);

    let out = run_source("keltner", &[20.0, 2.0, 10.0], &c);
    let kc = compute_study(&parse_studies("keltner:20:2:10", 12)[0], &c);
    let kline = |key: &str| kc.lines.iter().find(|l| l.key == key).unwrap().values.clone();
    same("kc upper", line(&out, "Upper"), &kline("upper"), true);
    same("kc basis", line(&out, "Basis"), &kline("basis"), true);
    same("kc lower", line(&out, "Lower"), &kline("lower"), true);
}

#[test]
fn rsi_stoch_rsi_macd_and_atr_are_the_charts_own() {
    let c = candles();
    let out = run_source("rsi", &[14.0], &c);
    assert!(out.own_pane);
    same("rsi", line(&out, "RSI"), &indicators::rsi(&closes(&c), 14), true);

    let out = run_source("stochrsi", &[14.0, 14.0, 3.0, 3.0], &c);
    let s = indicators::stoch_rsi(&closes(&c), 14, 14, 3, 3);
    same("%k", line(&out, "%K"), &s.k, true);
    same("%d", line(&out, "%D"), &s.d, true);

    let out = run_source("macd", &[12.0, 26.0, 9.0], &c);
    let m = indicators::macd(&closes(&c), 12, 26, 9);
    same("macd", line(&out, "MACD"), &m.macd, true);
    same("signal", line(&out, "Signal"), &m.signal, true);
    same("histogram", line(&out, "Histogram"), &m.histogram, true);
    assert_eq!(out.plots[0].kind, PlotKind::Histogram);

    same("atr", line(&run_source("atr", &[14.0], &c), "ATR"), &indicators::atr(&c, 14), true);
}

#[test]
fn the_weeks_vwap_is_the_charts_own_from_its_first_whole_week() {
    let c = candles();
    let out = run_source("vwap", &[1.0], &c);
    let v = compute_study(&parse_studies("vwap:1:1:0:0", 12)[0], &c);
    let vline = |key: &str| v.lines.iter().find(|l| l.key == key).unwrap().values.clone();
    // The chart leaves out a week the bars begin inside of; the formula draws it, from its first bar.
    let from = vline("vwap").iter().position(Option::is_some).unwrap();
    for (title, key) in [("VWAP", "vwap"), ("Value Area High", "upper1"), ("Value Area Low", "lower1")] {
        let want: Series = vline(key)[from..].to_vec();
        same(title, &line(&out, title)[from..], &want, true);
    }
}

#[test]
fn supertrend_is_the_charts_own() {
    let c = candles();
    for (inputs, id) in [(&[10.0, 3.0][..], "supertrend:10:3:5:0"), (&[7.0, 2.5, 0.0, 1.0][..], "supertrend:7:2.5:4:1")] {
        let out = run_source("supertrend", inputs, &c);
        let study = compute_study(&parse_studies(id, 12)[0], &c);
        let want = |key: &str| study.lines.iter().find(|l| l.key == key).unwrap().values.clone();
        same("Up trend", line(&out, "Up trend"), &want("up"), true);
        same("Down trend", line(&out, "Down trend"), &want("down"), true);
        let index = |t: i64| c.iter().position(|k| k.open_time == t).unwrap();
        let turns: Vec<(usize, bool)> = study.markers.iter().map(|m| (index(m.time), m.text == "Buy")).collect();
        let turns: Vec<(usize, bool, Option<f64>)> = study.markers.iter().zip(turns).map(|(m, (i, buy))| (i, buy, m.price)).collect();
        let marked: Vec<(usize, bool, Option<f64>)> = out.labels.iter().map(|l| (l.x as usize, l.text == "Buy", Some(l.y))).collect();
        assert!(turns.len() > 6, "{} turns to compare", turns.len());
        assert_eq!(marked, turns, "{id}");
    }
    let out = run_source("supertrend", &[10.0, 3.0, 4.0, 0.0, 0.0], &c);
    assert!(out.labels.is_empty(), "no labels with the signals off");
}

#[test]
fn fvg_blocks_stand_where_no_close_has_gone_through_them() {
    let c = candles();
    let out = run_source("fvg", &[0.0, 1.0, 6.0, 0.0, 0.0], &c);
    let n = c.len() as f64;
    // Gaps end five bars on; blocks run past the newest bar.
    let blocks: Vec<_> = out.boxes.iter().filter(|b| b.x2 > n).collect();
    let gaps = out.boxes.len() - blocks.len();
    assert!(gaps > 10 && gaps <= 60, "{gaps} gaps");
    assert!(!blocks.is_empty() && blocks.len() <= 12, "{} blocks, six each way at most", blocks.len());
    for b in &blocks {
        let (top, bottom) = (b.y1.max(b.y2), b.y1.min(b.y2));
        let from = b.x1 as usize + 2;
        let rising = b.border == 0x14be_94ff;
        for k in &c[from..] {
            assert!(if rising { k.close >= bottom } else { k.close <= top }, "a close through a block breaks it");
        }
    }
    // One text a block, by its right edge, and one a gap.
    assert_eq!(out.labels.len(), out.boxes.len());
    let off = run_source("fvg", &[0.0, 0.0, 6.0, 0.0, 0.0], &c);
    assert!(off.boxes.iter().all(|b| b.x2 > n), "gaps hidden: blocks alone");
}

#[test]
fn the_swing_map_finds_the_charts_own_swings_and_tags_them_alike() {
    let c = candles();
    let out = run_source("swingmap", &[], &c);
    let study = compute_study(&parse_studies("swingmap:5:5", 12)[0], &c);
    let index = |t: i64| c.iter().position(|k| k.open_time == t).unwrap();
    let want: Vec<(usize, f64, String)> = study
        .markers
        .iter()
        .map(|m| {
            let i = index(m.time);
            (i, if m.above { c[i].high } else { c[i].low }, m.text.split(' ').next().unwrap().to_string())
        })
        .collect();
    let got: Vec<(usize, f64, String)> = out.labels.iter().filter(|l| !l.text.contains("(live)")).map(|l| (l.x as usize, l.y, l.text.lines().next().unwrap().to_string())).collect();
    assert!(want.len() > 50, "{} swings to compare", want.len());
    assert_eq!(got, want);
    // Every leg a line, the two ends of the range, and the swing still forming.
    let legs = out.lines.iter().filter(|l| l.x1 != l.x2).count();
    assert!(legs >= want.len() - 1, "{legs} legs for {} points", want.len());
    let table = out.table.as_ref().unwrap();
    assert_eq!((table.down, table.across), (0, 2));
    let stat = |row: u8| table.cells.iter().find(|cell| cell.col == 1 && cell.row == row).unwrap().text.clone();
    let rise = study.stats.iter().find(|s| s.0 == "Avg rise").unwrap().1.clone();
    assert_eq!(stat(1).trim_end_matches('0').trim_end_matches('.'), rise.trim_end_matches('%').trim_end_matches('0').trim_end_matches('.').to_string() + "%");
    assert_eq!(stat(2), study.stats.iter().find(|s| s.0 == "Avg rise time").unwrap().1);
}

#[test]
fn key_levels_draw_each_open_where_the_chart_does() {
    let c = candles();
    let out = run_source("keylevels", &[], &c);
    let study = compute_study(&parse_studies("keylevels", 12)[0], &c);
    let index = |t: i64| c.iter().position(|k| k.open_time == t).unwrap() as f64;
    let mut want: Vec<(f64, f64, f64)> = study.segments.iter().filter(|s| ["wo", "mo", "yo"].contains(&s.key)).map(|s| (index(s.from), index(s.to), s.price)).collect();
    let monday: Vec<f64> = study.segments.iter().filter(|s| s.key.starts_with("mon")).map(|s| s.price).collect();
    let mut got: Vec<(f64, f64, f64)> = out.lines.iter().filter(|l| l.y1 == l.y2 && !monday.contains(&l.y1)).map(|l| (l.x1, l.x2, l.y1)).collect();
    let order = |a: &(f64, f64, f64), b: &(f64, f64, f64)| a.partial_cmp(b).unwrap();
    want.sort_by(order);
    got.sort_by(order);
    assert!(want.len() > 10, "{} opens to compare", want.len());
    assert_eq!(got, want);
    // This week's Monday, high and low, run a week of bars ahead.
    let mut drawn: Vec<f64> = out.lines.iter().filter(|l| monday.contains(&l.y1)).map(|l| l.y1).collect();
    drawn.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mut monday = monday.clone();
    monday.sort_by(|a, b| a.partial_cmp(b).unwrap());
    assert_eq!(drawn, monday);
    assert!(out.labels.iter().any(|l| l.text.starts_with("WO ") && l.plain));
}

#[test]
fn the_ribbon_ema_200_and_volume_are_the_charts_own() {
    let c = candles();
    let engine = tradoor_core::chart::engine_series(&c);
    let out = run_source("ribbon", &[], &c);
    let joined = |a: &str, b: &str| -> Vec<f64> { line(&out, a).iter().zip(line(&out, b)).map(|(x, y)| if x.is_nan() { *y } else { *x }).collect() };
    same("ema 12", &joined("Fast, rising", "Fast, falling"), &engine.ema12, true);
    same("ema 25", &joined("Slow, rising", "Slow, falling"), &engine.ema25, true);
    let marked = |m: usize| out.marks[m].hits.iter().enumerate().filter(|(_, h)| **h).map(|(i, _)| i).collect::<Vec<_>>();
    assert_eq!(marked(0), engine.crosses.iter().filter(|x| x.bull).map(|x| x.index).collect::<Vec<_>>());
    assert_eq!(marked(1), engine.crosses.iter().filter(|x| !x.bull).map(|x| x.index).collect::<Vec<_>>());
    same("ema 200", line(&run_source("ema200", &[], &c), "EMA 200"), &tradoor_core::indicators::ema(&c.iter().map(|k| Some(k.close)).collect::<Vec<_>>(), 200), true);
    let volume: Series = c.iter().map(|k| Some(k.volume)).collect();
    let out = run_source("volume", &[], &c);
    same("volume", line(&out, "Volume"), &volume, true);
    assert!(out.plots[0].colors.as_ref().unwrap().iter().zip(&c).all(|(col, k)| (*col == 0x26a6_9a99) == (k.close >= k.open)), "green where it closed up");
}

#[test]
fn ema_and_sma_cross_draw_the_averages_mark_their_crosses_and_tell_them() {
    use tradoor_core::indicators::{cross_over, cross_under, ema, sma};
    let c = candles();
    let close: Series = c.iter().map(|k| Some(k.close)).collect();
    for (name, (fast, slow), average, titles) in [("emacross", (9, 21), ema as fn(&[Option<f64>], usize) -> Series, ("Fast EMA", "Slow EMA")), ("smacross", (50, 200), sma, ("Fast SMA", "Slow SMA"))] {
        let out = run_source(name, &[], &c);
        let (f, s) = (average(&close, fast), average(&close, slow));
        same(titles.0, line(&out, titles.0), &f, true);
        same(titles.1, line(&out, titles.1), &s, true);
        let at = |hits: &[Option<bool>]| hits.iter().enumerate().filter(|(_, h)| **h == Some(true)).map(|(i, _)| i).collect::<Vec<_>>();
        let marked = |m: usize| out.marks[m].hits.iter().enumerate().filter(|(_, h)| **h).map(|(i, _)| i).collect::<Vec<_>>();
        assert_eq!(marked(0), at(&cross_over(&f, &s)), "{name}: up where the fast one goes above");
        assert_eq!(marked(1), at(&cross_under(&f, &s)), "{name}: down where it goes below");
        assert!(!marked(0).is_empty() && !marked(1).is_empty(), "{name}: the test bars cross both ways");
        // Both crosses are alerts, each with its own mark where it held.
        assert_eq!(out.alerts.len(), 2, "{name}");
        assert_eq!(out.marks[out.alerts[0].mark].hits, out.marks[0].hits, "{name}: the up alert holds where Up is marked");
        let lengths = run_source(name, &[5.0, 30.0], &c);
        same("set lengths", line(&lengths, titles.0), &average(&close, 5), true);
    }
}

#[test]
fn ichimoku_and_anchored_vwap_are_the_charts_own() {
    let c = candles();
    let out = run_source("ichimoku", &[], &c);
    let study = compute_study(&parse_studies("ichimoku", 12)[0], &c);
    let built = |key: &str| study.lines.iter().find(|l| l.key == key).unwrap().values.clone();
    // Moved as the chart moves them: the leading spans ahead by 25 bars, the lagging line back by 25.
    let moved = |title: &str| -> Vec<f64> {
        let p = out.plots.iter().find(|p| p.title == title).unwrap();
        let k = p.offset.unsigned_abs() as usize;
        if p.offset >= 0 { std::iter::repeat_n(f64::NAN, k).chain(p.values.iter().copied()).collect() } else { p.values.iter().copied().skip(k).chain(std::iter::repeat_n(f64::NAN, k)).collect() }
    };
    for (title, key) in [("Conversion", "conversion"), ("Base", "base"), ("Lagging", "lagging"), ("Lead A", "leadA"), ("Lead B", "leadB")] {
        same(title, &moved(title), &built(key), true);
    }
    let out = run_source("avwap", &[], &c);
    let study = compute_study(&parse_studies("avwap", 12)[0], &c);
    for (title, key) in [("Session", "session"), ("Weekly", "weekly"), ("Monthly", "monthly"), ("Yearly", "yearly")] {
        same(title, line(&out, title), &study.lines.iter().find(|l| l.key == key).unwrap().values, true);
    }
}

#[test]
fn moon_phases_and_sessions_fall_where_the_charts_do() {
    let c = candles();
    let out = run_source("moon", &[], &c);
    let study = compute_study(&parse_studies("moon", 12)[0], &c);
    let index = |t: i64| c.iter().position(|k| k.open_time == t).unwrap();
    for (m, full) in [(0, true), (1, false)] {
        let got: Vec<usize> = out.marks[m].hits.iter().enumerate().filter(|(_, h)| **h).map(|(i, _)| i).collect();
        let want: Vec<usize> = study.markers.iter().filter(|x| x.above == full).map(|x| index(x.time)).collect();
        assert!(want.len() >= 3, "{} {} moons", want.len(), if full { "full" } else { "new" });
        assert_eq!(got, want, "{} moons", if full { "full" } else { "new" });
    }
    let out = run_source("sessions", &[], &c);
    let study = compute_study(&parse_studies("sessions", 12)[0], &c);
    let mut want: Vec<(usize, usize, f64, f64)> = study.boxes.iter().map(|b| (index(b.from), index(b.to), b.top, b.bottom)).collect();
    let mut got: Vec<(usize, usize, f64, f64)> = out.boxes.iter().map(|b| (b.x1 as usize, b.x2 as usize, b.y1, b.y2)).collect();
    let order = |a: &(usize, usize, f64, f64), b: &(usize, usize, f64, f64)| a.partial_cmp(b).unwrap();
    want.sort_by(order);
    got.sort_by(order);
    assert!(want.len() > 100, "{} sessions", want.len());
    assert_eq!(got.len(), want.len().min(crate::MAX_BOXES));
    assert_eq!(got, want[want.len() - got.len()..].to_vec(), "the newest of them, the oldest let go past the limit");
}

#[test]
fn a_description_lists_the_settings_and_lines() {
    let d = describe(source("stochrsi")).unwrap();
    assert!(d.own_pane);
    assert_eq!(d.inputs.iter().map(|i| (i.name.as_str(), i.default)).collect::<Vec<_>>(), [("rsiLength", 14.0), ("stochLength", 14.0), ("kSmoothing", 3.0), ("dSmoothing", 3.0)]);
    assert_eq!(d.inputs[0].label, "RSI length");
    assert_eq!(d.plots.iter().map(|p| p.0.as_str()).collect::<Vec<_>>(), ["%K", "%D", "Upper", "Lower"]);
    let bb = describe(source("bb")).unwrap();
    assert_eq!((bb.inputs[1].step, bb.inputs[1].min, bb.inputs[1].max), (0.1, Some(0.1), Some(10.0)));
}

fn check(src: &str) -> Result<Output, Error> {
    let c = candles();
    let k = columns(&c[..300]);
    run(src, &[], &Bars { time: &k.time, open: &k.open, high: &k.high, low: &k.low, close: &k.close, volume: &k.volume, buy: &[], others: &[] }, 2)
}

fn fails(src: &str, line: u32, says: &str) {
    match check(src) {
        Ok(_) => panic!("ran: {src}"),
        Err(e) => {
            assert_eq!(e.line, line, "{src}: {e}");
            assert!(e.message.contains(says), "{src}: {e}");
        }
    }
}

#[test]
fn mistakes_say_where_and_what() {
    fails("plot(foo, \"x\")", 1, "foo is not known");
    fails("x = 1\nplot(x, \"A\")\nplot(x, \"A\")", 3, "two lines are called");
    fails("x = ema(close)", 1, "ema(value, length)");
    fails("x = ema(close, close)", 1, "a length is a number or a setting");
    fails("x = ema(close, 0)", 1, "a length is from 1");
    fails("if close > open {\n  x = ema(close, 5)\n}", 2, "outside if, for and while");
    fails("if close > open {\n  plot(close, \"C\")\n}", 2, "outside if, for, while and functions");
    fails("close = 1", 1, "is built in");
    fails("input length = 5\nlength = 3", 2, "is a setting");
    fails("plot(close, \"C\", magenta)", 1, "magenta is not known");
    fails("plot(close, \"C\", #12345)", 1, "a colour is written");
    fails("x = (1 + 2", 1, ") was expected");
    fails("x = 1 y = 2", 1, "one statement a line");
    fails("input n = 50 min 60", 1, "between min and max");
    fails("state s = sma(close, 3)", 1, "plain value");
    fails("x = close[-1]\nplot(x, \"X\")", 1, "0 or more");
    fails("ema(close, 5)", 1, "name it");
    fails("x = \"text\" * 2", 1, "texts join with +");
    fails("x = 1\nx = \"text\"", 2, "holds a number");
    fails("fn f(a) {\n  return f(a)\n}\nx = f(1)", 2, "calls itself");
    fails("fn f() {\n  input n = 3\n}", 2, "go at the top level");
    fails("break", 1, "inside for or while");
    fails("xs = list()\ny = xs.get(0)\nplot(y, \"Y\")", 2, "not a place in this list");
}

#[test]
fn every_limit_holds() {
    // Brackets nested past the limit: an error, never a parser out of stack.
    let deep = format!("x = {}1{}", "(".repeat(1_000), ")".repeat(1_000));
    assert!(check(&deep).unwrap_err().message.contains("nested more than"));
    let deep_minus = format!("x = {}1", "-".repeat(1_000));
    assert!(check(&deep_minus).is_err());
    let deep_blocks = format!("{}x = 1{}", "if close > 0 {\n".repeat(200), "\n}".repeat(200));
    assert!(check(&deep_blocks).unwrap_err().message.contains("nested more than"));
    // Too long, too many words.
    assert!(check(&"x = 1\n".repeat(7_000)).unwrap_err().message.contains("characters at most"));
    // A loop past its rounds, and loops that together ask too much.
    fails("for i = 1 to 50000 {\n  x = i\n}", 1, "10000 times at most");
    fails("i = 0\nwhile true {\n  i = i + 1\n}", 2, "10000 times at most");
    let slow = "total = 0\nfor i = 1 to 1000 {\n  for j = 1 to 1000 {\n    total = total + j\n  }\n}\nplot(total, \"T\")";
    let e = check(slow).unwrap_err();
    assert!(e.message.contains("takes too long") && e.message.contains("this loop") && e.message.contains("on bar 10 of 300"), "{}", e.message);
    assert_eq!(e.line, 3, "the inner loop named");
    fails("x = close[6000]\nplot(x, \"X\")", 1, "5000 bars at most");
    let many = (0..33).map(|i| format!("plot(close, \"P{i}\")")).collect::<Vec<_>>().join("\n");
    assert!(check(&many).unwrap_err().message.contains("32 lines at most"));
    // A list past its size lets its oldest go; shapes past theirs too.
    let out = check("state xs = list()\nxs.push(bar)\nplot(xs.size(), \"N\")\nplot(xs.first(), \"F\")").unwrap();
    assert_eq!(line(&out, "N")[299], 300.0);
    let out = check("l = label(bar, close, \"x\")").unwrap();
    assert_eq!(out.labels.len(), 300);
    let lines = check("l = line(bar, close, bar + 1, close)").unwrap();
    assert_eq!(lines.lines.len(), 300);
    // Functions written out at every call: a script that grows too large is refused, not run.
    let grow = format!("fn a(x) {{\n  return x + 1\n}}\n{}", (0..12).map(|i| format!("fn f{i}(x) {{\n  return {}\n}}", if i == 0 { "a(x) + a(x) + a(x) + a(x)".to_string() } else { format!("f{}(x) + f{}(x) + f{}(x) + f{}(x)", i - 1, i - 1, i - 1, i - 1) })).collect::<Vec<_>>().join("\n"));
    let refused = check(&format!("{grow}\nplot(f11(close), \"G\")")).unwrap_err().message;
    assert!(refused.contains("grows too large") || refused.contains("variables at most"), "{refused}");
}

#[test]
fn no_value_stays_no_value_and_division_by_zero_gives_none() {
    let out = check("a = close[1]\nb = max(a, 0)\nc = close / 0\nd = nz(a, -1)\nplot(b, \"B\")\nplot(c, \"C\")\nplot(d, \"D\")").unwrap();
    assert!(line(&out, "B")[0].is_nan(), "max(na, 0) is not 0");
    assert!(line(&out, "C").iter().all(|v| v.is_nan()));
    assert_eq!(line(&out, "D")[0], -1.0);
    assert!(line(&out, "B")[1] > 0.0);
}

#[test]
fn no_script_runs_the_checker_out_of_stack_memory_or_time() {
    // On a thread with room for a debug build's frames, many times a release build's.
    std::thread::Builder::new().stack_size(256 << 20).spawn(hostile_scripts_are_stopped).unwrap().join().unwrap();
}

fn hostile_scripts_are_stopped() {
    // A chain as long as the text allows is refused as it is read, before its tree is deep.
    let chain = format!("t = {}\nplot(close, \"C\")", vec!["\"ab\""; 5000].join(" + "));
    fails(&chain, 1, "more than 100 deep");
    // Functions that nest each other's results: refused at the limit.
    let nest = |n: usize| {
        let mut src = String::from("fn g0(x) {\n  return x + 1\n}\n");
        for i in 1..n {
            src += &format!("fn g{i}(x) {{\n  return {}g{}(x){}\n}}\n", "(".repeat(30), i - 1, " + 1)".repeat(30));
        }
        src + &format!("plot(g{}(close), \"G\")", n - 1)
    };
    assert!(check(&nest(64)).unwrap_err().message.contains("nests more than 200 deep"));
    assert_eq!(check(&nest(6)).map(|o| o.plots.len()), Ok(1));
    // As many long windows as a script can write: refused for what they would keep.
    let body = (0..40).map(|i| format!("median(x + {i}, 5000)")).collect::<Vec<_>>().join(" + ");
    let calls = (0..40).map(|j| format!("w(close + {j})")).collect::<Vec<_>>().join(" + ");
    fails(&format!("fn w(x) {{\n  return {body}\n}}\na = {calls}\nplot(a, \"A\")"), 2, "keeps more past values");
    // A list pushed while full lets its oldest go at no cost; a text grown costs what it copies,
    // so a loop of them stops at the step limit.
    assert_eq!(check("state xs = list()\nfor i = 0 to 9999 {\n  xs.push(i)\n}\nplot(xs.size(), \"N\")").map(|o| o.plots[0].values[5]), Ok(5000.0));
    assert!(check("state t = \"\"\nfor i = 0 to 9999 {\n  t = t + \"abcdefghij\"\n}\nplot(close, \"C\")").unwrap_err().message.contains("too long"));
    // x[1] keeps one bar, not five thousand: many of them fit.
    let ones = (0..400).map(|i| format!("v{i} = close + {i}\nw{i} = v{i}[1]")).collect::<Vec<_>>().join("\n") + "\nplot(w1, \"W\")";
    assert!(check(&ones).is_ok());
}

#[test]
fn a_variable_may_share_a_functions_name_but_not_a_bar_values() {
    // As scripts written before rising(…), label(…) and the rest were added do.
    let out = check("rising = close > close[1] and close[1] > close[2]\nsum = 0\nlabel = 2\nfor i = 0 to 2 {\n  sum = sum + close[i]\n}\nplot(rising, \"R\")\nplot(sum, \"S\")\nplot(rising(close, 2), \"F\")\nplot(label, \"L\")").unwrap();
    let c = candles();
    assert_eq!(line(&out, "R")[2], f64::from(u8::from(c[2].close > c[1].close && c[1].close > c[0].close)));
    assert!((line(&out, "S")[5] - (c[5].close + c[4].close + c[3].close)).abs() < 1e-9);
    assert_eq!(line(&out, "F")[2], line(&out, "R")[2]);
    assert_eq!(line(&out, "L")[0], 2.0);
    assert!(check("input change = 3\nfn f(label) {\n  return label * change\n}\ntable = f(2)\nplot(table, \"T\")").is_ok());
    fails("fn rising(x) {\n  return x\n}", 1, "is taken");
    fails("hour = 1", 1, "is built in");
    fails("input blue = 1", 1, "is taken");
}

#[test]
fn state_carries_from_bar_to_bar_and_a_loop_reads_back() {
    let out = check("state count = 0\ncount = count + 1\ntotal = 0\nfor i = 0 to 2 {\n  total = total + close[i]\n}\nplot(count, \"N\")\nplot(total, \"T\")").unwrap();
    assert_eq!(&line(&out, "N")[..3], &[1.0, 2.0, 3.0]);
    let c = candles();
    assert!(line(&out, "T")[1].is_nan(), "two bars back is before the first");
    assert!((line(&out, "T")[5] - (c[5].close + c[4].close + c[3].close)).abs() < 1e-9);
}

#[test]
fn a_function_that_remembers_hears_every_bar_even_on_the_side_not_taken() {
    // ema() sits in the branch not taken on odd bars, and still counts them.
    let out = check("e = bar % 2 == 0 ? ema(close, 10) : 0\nplot(e, \"E\")").unwrap();
    let want = indicators::ema(&closes(&candles()[..300]), 10);
    assert_eq!(line(&out, "E")[20], want[20].unwrap());
}

fn run_with_buyers(src: &str, inputs: &[f64], c: &[Candle]) -> Output {
    let k = columns(c);
    let buy: Vec<f64> = c.iter().map(|c| c.taker_buy.unwrap_or(-1.0)).collect();
    run(src, inputs, &Bars { time: &k.time, open: &k.open, high: &k.high, low: &k.low, close: &k.close, volume: &k.volume, buy: &buy, others: &[] }, 2).unwrap_or_else(|e| panic!("{e}"))
}

#[test]
fn delta_and_cvd_read_the_buyers_and_match_the_cvd_study() {
    // Every third bar with no buyers reported, as a market that leaves some out: those are estimated.
    let c: Vec<Candle> = candles().into_iter().enumerate().map(|(i, c)| Candle { taker_buy: (i % 3 != 0).then_some(c.volume * (0.3 + (i % 5) as f64 * 0.1)), ..c }).collect();
    for (reset, choice) in [(0, 0.0), (1, 1.0), (2, 2.0), (3, 3.0), (4, 4.0), (5, 5.0)] {
        let out = run_with_buyers(source("cvd"), &[choice], &c);
        let study = compute_study(&parse_studies(&format!("cvd:{reset}"), 12)[0], &c);
        let want = &study.lines.iter().find(|l| l.key == "cvd").unwrap().values;
        same(&format!("cvd reset {reset}"), line(&out, "CVD"), want, false);
    }
    let smoothed = run_with_buyers(source("cvd"), &[0.0, 1.0, 9.0], &c);
    let study = compute_study(&parse_studies("cvd:0:0:9", 12)[0], &c);
    same("cvd ema", line(&smoothed, "EMA"), &study.lines.iter().find(|l| l.key == "ema").unwrap().values, false);
    assert!(line(&run_with_buyers(source("cvd"), &[], &c), "EMA").iter().all(|v| v.is_nan()), "no average unless asked");

    let out = run_with_buyers(source("volumedelta"), &[], &c);
    let study = compute_study(&parse_studies("volumedelta", 12)[0], &c);
    same("volume delta", line(&out, "Delta"), &study.lines[0].values, false);

    // With no buyers column at all, every bar is estimated, as the study does without them.
    let bare: Vec<Candle> = c.iter().map(|c| Candle { taker_buy: None, ..*c }).collect();
    let out = run_source("cvd", &[], &bare);
    let study = compute_study(&parse_studies("cvd", 12)[0], &bare);
    same("cvd estimated", line(&out, "CVD"), &study.lines.iter().find(|l| l.key == "cvd").unwrap().values, false);
}

#[test]
fn cvd_starts_again_where_its_condition_holds_and_delta_is_still_a_name() {
    let t0 = 1_700_000_000_000.0;
    let time: Vec<f64> = (0..4).map(|i| t0 + f64::from(i) * 3_600_000.0).collect();
    let (open, high, low, close, volume) = (vec![100.0; 4], vec![110.0; 4], vec![90.0; 4], vec![100.0; 4], vec![10.0; 4]);
    let buy = [7.0, 2.0, 8.0, -1.0];
    let bars = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &buy, others: &[] };
    let src = "pane own\ndelta = 1\nplot(delta(), \"D\")\nplot(cvd(), \"All\")\nplot(cvd(bar == 2), \"Again\")\nplot(delta, \"Name\")";
    let out = run(src, &[], &bars, 2).unwrap();
    assert_eq!(line(&out, "D"), [4.0, -6.0, 6.0, 0.0], "the last bar's close is mid-range: no buyers reported, none estimated");
    assert_eq!(line(&out, "All"), [4.0, -2.0, 4.0, 4.0]);
    assert_eq!(line(&out, "Again"), [4.0, -2.0, 6.0, 6.0]);
    assert_eq!(line(&out, "Name"), [1.0; 4], "a variable may still be called delta");
    fails("if close > 0 {\n  x = cvd()\n}", 2, "outside if");
}

/// Four hourly bars, and a second market's at the same times.
fn two_markets() -> (Vec<f64>, [Vec<f64>; 5], [Vec<f64>; 6]) {
    let t0 = 1_700_000_000_000.0;
    let time: Vec<f64> = (0..4).map(|i| t0 + f64::from(i) * 3_600_000.0).collect();
    let own = [vec![100.0; 4], vec![110.0; 4], vec![90.0; 4], vec![100.0; 4], vec![10.0; 4]];
    // Its buyers reported on three bars; the last bar it has none at all.
    let theirs = [vec![50.0, 50.0, 50.0, f64::NAN], vec![60.0, 60.0, 60.0, f64::NAN], vec![40.0, 40.0, 40.0, f64::NAN], vec![50.0, 55.0, 45.0, f64::NAN], vec![2.0, 4.0, 6.0, f64::NAN], vec![2.0, -1.0, 1.0, f64::NAN]];
    (time, own, theirs)
}

#[test]
fn another_market_is_asked_for_then_read_at_the_charts_bars() {
    let (time, [open, high, low, close, volume], t) = two_markets();
    let src = "pane own\nplot(cvd(\"bybit-perp\"), \"C\")\nplot(cvd(\"bybit-perp\", bar == 2), \"Again\")\nplot(delta(\"bybit-perp\"), \"D\")\nplot(close(\"okx-spot:\" + \"ETH\"), \"P\")\nplot(volume(\"\"), \"None\")\nplot(close, \"Own\")";
    let bare = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[], others: &[] };
    let first = run(src, &[], &bare, 2).unwrap();
    assert_eq!(first.wanted, ["bybit-perp", "okx-spot:ETH"], "asked for once each, in order; an empty name is no market");
    assert!(line(&first, "C").iter().all(|v| *v == 0.0) && line(&first, "D").iter().all(|v| v.is_nan()));
    assert_eq!(line(&first, "Own"), [100.0; 4], "the chart's own bars as ever");

    let bybit = Other { market: "bybit-perp", open: &t[0], high: &t[1], low: &t[2], close: &t[3], volume: &t[4], buy: &t[5] };
    let unlisted = Other { market: "okx-spot:ETH", open: &[], high: &[], low: &[], close: &[], volume: &[], buy: &[] };
    let given = [bybit, unlisted];
    let bars = Bars { others: &given, ..bare };
    let out = run(src, &[], &bars, 2).unwrap();
    assert!(out.wanted.is_empty());
    assert_eq!(out.read, ["bybit-perp", "okx-spot:ETH"]);
    // 2*2-2; unreported, so estimated: closed three quarters up its range, half its 4 net bought; 2*1-6; no bar.
    let d = line(&out, "D");
    assert_eq!(&d[..3], [2.0, 2.0, -4.0]);
    assert!(d[3].is_nan());
    assert_eq!(line(&out, "C"), [2.0, 4.0, 0.0, 0.0], "a bar it lacks adds nothing");
    assert_eq!(line(&out, "Again"), [2.0, 4.0, -4.0, -4.0]);
    assert!(line(&out, "P").iter().all(|v| v.is_nan()), "a market not listed reads as na");

    let many: String = (0..=crate::MAX_MARKETS).map(|k| format!("x{k} = close(\"binance-perp:C{k}USDT\")\n")).collect();
    let err = run(&many, &[], &bare, 2).unwrap_err();
    assert!(err.message.contains("other markets at most"), "{}", err.message);
}

#[test]
fn cvd_aggregated_asks_for_each_ticked_exchange_and_adds_them_up() {
    let (time, [open, high, low, close, volume], t) = two_markets();
    let bare = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[], others: &[] };
    let src = source("cvdaggregated");
    let out = run(src, &[], &bare, 2).unwrap();
    assert_eq!(out.wanted, ["binance-perp", "bybit-perp", "okx-perp", "bitget-perp", "hyperliquid-perp"], "Coinbase lists no perpetual, so none is asked for");
    // Both kinds, ETH, Kraken on, Binance off.
    let out = run(src, &[2.0, 2.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0], &bare, 2).unwrap();
    assert_eq!(&out.wanted[..3], ["bybit-perp:ETH", "bybit-spot:ETH", "okx-perp:ETH"]);
    assert!(out.wanted.contains(&"kraken-spot:ETH".to_string()) && !out.wanted.iter().any(|w| w.starts_with("binance")));

    let named: Vec<String> = run(src, &[], &bare, 2).unwrap().wanted;
    let given: Vec<Other> = named.iter().map(|m| if m == "bybit-perp" { Other { market: m, open: &t[0], high: &t[1], low: &t[2], close: &t[3], volume: &t[4], buy: &t[5] } } else { Other { market: m, open: &[], high: &[], low: &[], close: &[], volume: &[], buy: &[] } }).collect();
    let bars = Bars { others: &given, ..bare };
    let out = run(src, &[], &bars, 2).unwrap();
    assert!(out.wanted.is_empty());
    assert_eq!(line(&out, "Bybit"), [2.0, 4.0, 0.0, 0.0]);
    assert!(line(&out, "Binance").iter().all(|v| v.is_nan()), "an exchange with no bars draws nothing");
    assert!(line(&out, "Total").iter().all(|v| v.is_nan()), "each exchange alone by default");
    // Counted in dollars, the total shown too, starting again each UTC day: the third bar opens one.
    let out = run(src, &[0.0, 0.0, 1.0, 2.0, 1.0], &bars, 2).unwrap();
    assert_eq!(line(&out, "Bybit"), [100.0, 210.0, -180.0, -180.0], "each bar's delta at its own close: 2*50, 2*55, then -4*45 afresh");
    assert_eq!(line(&out, "Total"), line(&out, "Bybit"));
}

#[test]
fn cvd_aggregated_reads_thirty_nine_markets_over_a_long_chart_within_its_steps() {
    // Every exchange ticked, perpetuals and spot, in dollars, a total and a daily reset: the most it does.
    let n = 30_000;
    let time: Vec<f64> = (0..n).map(|i| 1_700_000_000_000.0 + i as f64 * 60_000.0).collect();
    let wave: Vec<f64> = (0..n).map(|i| 100.0 + (i as f64 / 50.0).sin()).collect();
    let (high, low): (Vec<f64>, Vec<f64>) = (wave.iter().map(|v| v + 1.0).collect(), wave.iter().map(|v| v - 1.0).collect());
    let volume = vec![10.0; n];
    let buy: Vec<f64> = (0..n).map(|i| if i % 2 == 0 { 6.0 } else { -1.0 }).collect();
    let bare = Bars { time: &time, open: &wave, high: &high, low: &low, close: &wave, volume: &volume, buy: &[], others: &[] };
    let mut inputs = vec![2.0, 0.0, 1.0, 2.0, 1.0];
    inputs.extend([1.0; 25]);
    let src = source("cvdaggregated");
    let named = run(src, &inputs, &bare, 2).unwrap().wanted;
    assert_eq!(named.len(), 39, "each exchange's own kinds, Binance's spot pricing the won");
    let given: Vec<Other> = named.iter().map(|m| Other { market: m, open: &wave, high: &high, low: &low, close: &wave, volume: &volume, buy: &buy }).collect();
    let out = run(src, &inputs, &Bars { others: &given, ..bare }, 2).unwrap_or_else(|e| panic!("{e}"));
    assert!(out.wanted.is_empty() && out.read.len() == 39);
    let total = line(&out, "Total");
    assert!(total.iter().all(|v| v.is_finite()), "every exchange has every bar");
    let each = line(&out, "Binance")[n - 1];
    assert!((total[n - 1] - each * 39.0 / 2.0).abs() < 1e-6 * each.abs(), "thirty-nine markets alike, Binance two of them");
}

#[test]
fn fixed_texts_are_joined_and_compared_once() {
    let out = check("input c = \"ETH\" from \"Chart\", \"ETH\" \"Coin\"\nm = \"okx-spot\" + (c == \"Chart\" ? \"\" : \":\" + c)\nplot(m == \"okx-spot:ETH\" ? 1 : 0, \"Same\")\nplot(\"a\" + \"b\" != \"ab\" ? 1 : 0, \"Differs\")\nplot(str(close) + \"x\" == \"x\" ? 1 : 0, \"Moving\")").unwrap();
    assert!(line(&out, "Same").iter().all(|v| *v == 1.0));
    assert!(line(&out, "Differs").iter().all(|v| *v == 0.0));
    assert!(line(&out, "Moving").iter().all(|v| *v == 0.0), "a text over the bars still worked out on each");
}

#[test]
fn cum_starts_again_where_its_condition_holds_and_waits_for_a_value() {
    let out = check("x = bar < 2 ? na : 1\nplot(cum(x), \"All\")\nplot(cum(x, bar == 5), \"Since\")").unwrap();
    assert_eq!(&line(&out, "All")[..7], [0.0, 0.0, 1.0, 2.0, 3.0, 4.0, 5.0], "cum(x) as ever: na counts as nothing");
    let since = line(&out, "Since");
    assert!(since[0].is_nan() && since[1].is_nan(), "na until x has a value");
    assert_eq!(&since[2..7], [1.0, 2.0, 3.0, 1.0, 2.0]);
}

#[test]
fn an_overlay_lies_along_the_candles_foot_or_a_setting_sends_it_to_its_own_pane() {
    let src = "input place = \"Under\" from \"Under\", \"Own pane\" \"Place\"\noverlay(place == \"Own pane\" ? na : 30, 5)\nplot(close, \"C\")";
    let under = check(src).unwrap();
    assert_eq!((under.overlay, under.own_pane), (Some((30.0, 5.0)), true));
    let own = run_with_buyers(src, &[1.0], &candles()[..50]);
    assert_eq!((own.overlay, own.own_pane), (None, false), "na: as the script's pane says");
    assert_eq!(check("overlay(25)\nplot(close, \"C\")").unwrap().overlay, Some((25.0, 5.0)), "a gap of 5 unless given");
    fails("overlay(90, 5)\nplot(close, \"C\")", 1, "10 to 80");
    fails("overlay(30, 5)\noverlay(30, 5)\nplot(close, \"C\")", 2, "once a script");
    assert_eq!(run_with_buyers(source("cvdaggregated"), &[], &candles()[..50]).overlay, Some((30.0, 5.0)), "CVD Aggregated starts under the candles");
}

#[test]
fn a_title_names_the_script_in_the_legend_from_its_settings() {
    let c = &candles()[..50];
    assert_eq!(run_with_buyers(source("cvdaggregated"), &[], c).title.as_deref(), Some("CVD Aggregated · Perp · Coin"));
    assert_eq!(run_with_buyers(source("cvdaggregated"), &[1.0, 2.0, 1.0], c).title.as_deref(), Some("CVD Aggregated · Spot · ETH · USD"));
    assert_eq!(run_with_buyers(source("cvdaggregated"), &[2.0], c).title.as_deref(), Some("CVD Aggregated · Both · Coin"));
    assert_eq!(check("plot(close, \"C\")").unwrap().title, None, "a script without one keeps its name");
    fails("title(\"A\")\ntitle(\"B\")\nplot(close, \"C\")", 2, "once a script");
}

#[test]
fn obv_adds_the_volume_of_a_bar_that_closes_up_and_takes_away_one_that_closes_down() {
    let c = &candles()[..400];
    // By hand: the first bar has none before it, a close the same as the last adds nothing.
    let mut total = 0.0;
    let want: Vec<f64> = c
        .iter()
        .enumerate()
        .map(|(i, k)| {
            if i > 0 {
                let prev = c[i - 1].close;
                total += if k.close > prev { k.volume } else if k.close < prev { -k.volume } else { 0.0 };
            }
            total
        })
        .collect();
    let out = run_with_buyers(source("obv"), &[], c);
    let got = line(&out, "OBV");
    assert!(got.iter().zip(&want).all(|(g, w)| (g - w).abs() < 1e-6 * w.abs().max(1.0)), "the running total, bar by bar");
    assert!(line(&out, "Average").iter().all(|v| v.is_nan()), "no average unless asked");
    assert_eq!(out.title.as_deref(), Some("OBV"));

    let ema = run_with_buyers(source("obv"), &[2.0, 10.0], c);
    let study = indicators::ema(&got.iter().map(|v| Some(*v)).collect::<Vec<_>>(), 10);
    assert!((line(&ema, "Average")[399] - study[399].unwrap()).abs() < 1e-6 * study[399].unwrap().abs().max(1.0), "an EMA of it");
    assert_eq!(ema.title.as_deref(), Some("OBV · EMA 10"));

    let usd = run_with_buyers(source("obv"), &[1.0, 20.0, 1.0], c);
    let up = (1..400).find(|i| c[*i].close > c[i - 1].close).unwrap();
    let step = line(&usd, "OBV")[up] - line(&usd, "OBV")[up - 1];
    assert!((step - c[up].volume * c[up].close).abs() < 1e-6 * step.abs(), "in dollars, each bar's volume at its close");
    assert_eq!(usd.title.as_deref(), Some("OBV · SMA 20 · USD"));
}

#[test]
fn candles_and_ohlc_bars_draw_four_values_a_bar_in_the_colours_given() {
    let c = candles();
    let out = check("pane own\nup = close >= open\ncandles(open - 100, high - 100, low - 100, bar % 2 == 0 ? na : close - 100, \"Shifted\", up ? green : red, wickcolor = gray, bordercolor = up ? na : black)").unwrap();
    let k = out.candles.unwrap();
    assert!(!k.ohlc);
    assert_eq!(k.title, "Shifted");
    assert_eq!(k.bars[1], [c[1].open - 100.0, c[1].high - 100.0, c[1].low - 100.0, c[1].close - 100.0]);
    assert!(k.bars[0][3].is_nan());
    let [colors, wicks, borders] = k.paint.map(Option::unwrap);
    let up = c[1].close >= c[1].open;
    assert_ne!(colors[1], 0);
    assert_eq!(wicks[1], wicks[2]);
    assert_eq!(borders[1] == 0, up);
    // Not coloured: the chart's up and down, and no wick or border of their own.
    let bare = check("ohlc(open, high, low, close)").unwrap().candles.unwrap();
    assert!(bare.ohlc && bare.paint.iter().all(Option::is_none));
    assert_eq!(bare.title, "Bars");
    assert!(check("ohlc(open, high, low, close, \"B\", blue, wickcolor = red)").is_err());
    fails("candles(open, high, low, close)\nohlc(open, high, low, close)", 2, "once a script");
    fails("candles(open, high, low)", 1, "candles(open, high, low, close");
    fails("if close > open {\n  candles(open, high, low, close)\n}", 2, "outside if");
}

#[test]
fn flow_marks_mark_the_bars_whose_dollars_ran_past_the_size_larger_as_they_double() {
    // Each bar's buyers a share of its volume: delta = volume × (2 × share − 1).
    let c: Vec<Candle> = candles().into_iter().enumerate().map(|(i, c)| Candle { taker_buy: Some(c.volume * [0.5, 0.9, 0.1, 0.99][i % 4]), ..c }).collect();
    let usd: Vec<f64> = c.iter().map(|c| (2.0 * c.taker_buy.unwrap() - c.volume) * c.close).collect();
    let size = usd.iter().map(|u| u.abs()).filter(|u| *u > 0.0).fold(f64::INFINITY, f64::min) * 1.5;
    // Size, grow off: as the minute it would be, whatever the bar.
    let out = run_with_buyers(source("flowmarks"), &[size, 0.0], &c);
    let shown = |title: &str| line(&out, title).iter().filter(|v| v.is_finite()).count();
    let count = |lo: f64, hi: f64, up: bool| usd.iter().filter(|u| (**u > 0.0) == up && u.abs() / size >= lo && u.abs() / size < hi).count();
    assert_eq!(shown("Bought"), count(1.0, 2.0, true));
    assert_eq!(shown("Sold 2x") + shown("Sold 4x") + shown("Sold 8x"), count(2.0, f64::INFINITY, false));
    assert!(shown("Bought") + shown("Bought 2x") + shown("Bought 4x") + shown("Bought 8x") > 0 && shown("Sold") + shown("Sold 2x") + shown("Sold 4x") + shown("Sold 8x") > 0);
    assert!(line(&out, "Bought").iter().zip(&usd).all(|(v, u)| v.is_nan() || *u > 0.0), "a bought mark only where buyers took more");
    // A bar that ran neither way is never marked.
    assert!((0..c.len()).filter(|i| i % 4 == 0).all(|i| out.plots.iter().all(|p| p.values[i].is_nan())));
    // Sold off: no red at all.
    let quiet = run_with_buyers(source("flowmarks"), &[size, 0.0, 1.0, 0.0], &c);
    assert!(["Sold", "Sold 2x", "Sold 4x", "Sold 8x"].iter().all(|t| line(&quiet, t).iter().all(|v| v.is_nan())));
}

#[test]
fn an_alert_draws_a_mark_where_it_holds_and_its_text_on_the_newest_bar() {
    let src = "up = close > open\nalert(up and not up[1], \"Up at \" + str(close))\nalert(close < 0, \"Never\")";
    let out = check(src).unwrap();
    assert_eq!((out.marks.len(), out.marks[0].text.as_str(), out.marks[0].above), (2, "", true));
    assert_eq!(out.alerts.iter().map(|a| a.mark).collect::<Vec<_>>(), [0, 1]);
    let hits = &out.marks[0].hits;
    assert!(hits.iter().any(|h| *h) && !out.marks[1].hits.iter().any(|h| *h));
    assert_eq!(out.alerts[0].text.is_some(), hits[299], "told on the newest bar alone");
    assert_eq!(out.alerts[1].text, None);
    let d = describe(src).unwrap();
    assert_eq!((d.alerts, d.marks.len()), (2, 2));

    let every = check("alert(close > 0, str(bar))").unwrap();
    assert_eq!(every.alerts[0].text.as_deref(), Some("299"));
    fails("if close > open {\n  alert(true, \"x\")\n}", 2, "outside if");
    fails("alert()", 1, "alert(condition");
    let many = (0..=MAX_ALERTS).map(|i| format!("alert(close > {i}, \"A\")")).collect::<Vec<_>>().join("\n");
    fails(&many, MAX_ALERTS as u32 + 1, "alerts at most");
}

#[test]
fn an_alert_run_ends_at_its_own_step_limit_and_reads_its_market_alone() {
    let c = candles();
    let k = columns(&c[..300]);
    let bars = Bars { time: &k.time, open: &k.open, high: &k.high, low: &k.low, close: &k.close, volume: &k.volume, buy: &[], others: &[] };
    let heavy = "s = 0\nfor i = 0 to 999 {\n  s = s + i\n}\nalert(s > 0, \"x\")";
    assert!(run(heavy, &[], &bars, 2).is_ok(), "the chart's limit is far above");
    assert!(run_alerts(heavy, &[], &bars, 2, 100_000).unwrap_err().message.contains("too long"));
    assert!(run_alerts("alert(close > 0)", &[], &bars, 2, ALERT_STEPS).is_ok());
    assert!(run_alerts("plot(close, \"C\")", &[], &bars, 2, ALERT_STEPS).unwrap_err().message.contains("no alert"));
    assert!(run_alerts("o = close(\"okx-spot\")\nalert(o > 0)", &[], &bars, 2, ALERT_STEPS).unwrap_err().message.contains("its own market"));
}

/// Each of tradoor's scripts that reads other markets, given `given` for every one it asks for.
fn run_given(name: &str, inputs: &[f64], bare: &Bars, given: impl Fn(&str) -> [Vec<f64>; 6]) -> Output {
    let named = run(source(name), inputs, bare, 2).unwrap_or_else(|e| panic!("{name}: {e}")).wanted;
    let cols: Vec<[Vec<f64>; 6]> = named.iter().map(|m| given(m)).collect();
    let others: Vec<Other> = named.iter().zip(&cols).map(|(m, c)| Other { market: m, open: &c[0], high: &c[1], low: &c[2], close: &c[3], volume: &c[4], buy: &c[5] }).collect();
    run(source(name), inputs, &Bars { others: &others, ..*bare }, 2).unwrap_or_else(|e| panic!("{name}: {e}"))
}

#[test]
fn aggregated_volume_adds_up_each_ticked_exchange_coloured_by_their_delta() {
    let (time, [open, high, low, close, volume], _) = two_markets();
    let bare = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[], others: &[] };
    let first = run(source("aggregatedvolume"), &[], &bare, 2).unwrap();
    assert_eq!(first.wanted, ["binance-perp", "bybit-perp", "okx-perp", "bitget-perp", "coinbase-perp", "hyperliquid-perp"]);
    assert_eq!(first.title.as_deref(), Some("Aggregated Volume · Perp · Coin"));
    let spot = run(source("aggregatedvolume"), &[1.0, 1.0], &bare, 2).unwrap();
    assert!(spot.wanted.contains(&"coinbase-spot:BTC@USD".to_string()) && spot.wanted.contains(&"binance-spot:BTC".to_string()), "{:?}", spot.wanted);
    let n = time.len();
    // Every market 10 a bar, 3 of it bought: sellers ahead.
    let out = run_given("aggregatedvolume", &[], &bare, |_| [vec![1.0; n], vec![2.0; n], vec![0.5; n], vec![1.5; n], vec![10.0; n], vec![3.0; n]]);
    assert_eq!(line(&out, "Volume"), vec![60.0; n]);
    let usd = run_given("aggregatedvolume", &[0.0, 0.0, 1.0], &bare, |m| if m == "bybit-perp" { [vec![1.0; n], vec![2.0; n], vec![0.5; n], vec![2.0; n], vec![10.0; n], vec![3.0; n]] } else { [vec![], vec![], vec![], vec![], vec![], vec![]] });
    assert_eq!(line(&usd, "Volume"), vec![20.0; n], "Bybit alone listed, in dollars");
}

#[test]
fn aggregated_liquidations_put_shorts_above_and_longs_below() {
    let (time, [open, high, low, close, volume], _) = two_markets();
    let bare = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[], others: &[] };
    let n = time.len();
    // 10 closed out a bar, 7 of them shorts (the forced buys).
    let given = |m: &str| {
        assert_eq!(m, "liquidations-usd");
        [vec![10.0; n], vec![10.0; n], vec![10.0; n], vec![10.0; n], vec![10.0; n], vec![7.0; n]]
    };
    let out = run_given("aggregatedliquidations", &[], &bare, given);
    assert_eq!(line(&out, "Shorts"), vec![7.0; n]);
    assert_eq!(line(&out, "Longs"), vec![-3.0; n]);
    assert!(line(&out, "Net").iter().all(|v| v.is_nan()));
    assert_eq!(out.title.as_deref(), Some("Aggregated Liquidations · USD"));
    let net = run_given("aggregatedliquidations", &[3.0, 1.0, 3.0], &bare, |m| {
        assert_eq!(m, "liquidations:SOL");
        [vec![10.0; n], vec![10.0; n], vec![10.0; n], vec![10.0; n], vec![10.0; n], vec![7.0; n]]
    });
    assert_eq!(line(&net, "Net"), vec![4.0; n]);
}

#[test]
fn aggregated_funding_reads_the_average_or_the_close_in_any_hours() {
    let (time, [open, high, low, close, volume], _) = two_markets();
    let bare = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[], others: &[] };
    let n = time.len();
    let nan = vec![f64::NAN; n];
    let given = |_: &str| [nan.clone(), nan.clone(), nan.clone(), vec![0.02; n], vec![0.01; n], nan.clone()];
    let out = run_given("aggregatedfunding", &[], &bare, given);
    assert_eq!(out.title.as_deref(), Some("Aggregated Funding · 8h · Avg"));
    assert_eq!(line(&out, "Funding"), vec![0.01; n]);
    let close_24 = run_given("aggregatedfunding", &[0.0, 24.0, 1.0], &bare, given);
    assert!(line(&close_24, "Funding").iter().all(|v| (v - 0.06).abs() < 1e-12));
    assert_eq!(close_24.title.as_deref(), Some("Aggregated Funding · 24h · Close"));
}

#[test]
fn the_long_short_ratio_reads_all_three_or_one_exchange() {
    let (time, [open, high, low, close, volume], _) = two_markets();
    let bare = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[], others: &[] };
    let n = time.len();
    let nan = vec![f64::NAN; n];
    let given = |_: &str| [nan.clone(), nan.clone(), nan.clone(), vec![2.0; n], vec![66.0; n], nan.clone()];
    let out = run_given("longshortratio", &[], &bare, given);
    assert_eq!(out.title.as_deref(), Some("Long/Short Ratio · All"));
    assert_eq!(line(&out, "Long/Short"), vec![2.0; n]);
    let okx = run(source("longshortratio"), &[9.0, 3.0, 1.0], &bare, 2).unwrap();
    assert_eq!(okx.wanted, ["longshort-okx:XAU"]);
    let pct = run_given("longshortratio", &[9.0, 3.0, 1.0], &bare, given);
    assert_eq!(line(&pct, "Long/Short"), vec![66.0; n]);
    assert_eq!(pct.title.as_deref(), Some("Long/Short Ratio · OKX · Long % · XAU"));
}

#[test]
fn a_title_that_changes_is_the_last_bars() {
    let (time, [open, high, low, close, volume], _) = two_markets();
    let bare = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[], others: &[] };
    let out = run("title(\"Bar \" + str(bar_index) + \" of them\")\nplot(close, \"C\")".replace("bar_index", "cum(1)").as_str(), &[], &bare, 2).unwrap();
    assert_eq!(out.title, Some(format!("Bar {} of them", time.len())));
}

#[test]
fn ob_depth_reads_the_ticked_books_together_and_counts_them() {
    let (time, [open, high, low, close, volume], _) = two_markets();
    let bare = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[], others: &[] };
    let n = time.len();
    let given = |_: &str| [vec![12.0; n], vec![0.115; n], vec![0.115; n], vec![0.115; n], vec![200.0; n], vec![111.5; n]];
    let first = run(source("obdepth"), &[], &bare, 2).unwrap();
    assert_eq!(first.wanted, ["depth-1+binance-perp+binance-spot+okx-perp+okx-spot+coinbase-spot+kraken-perp+kraken-spot+bitstamp-spot+bitfinex-spot+deribit-perp+kucoin-perp+aster-perp+hyperliquid-perp"]);
    assert_eq!(first.title.as_deref(), Some("OB Depth 1%"), "no count until it is read");
    let out = run_given("obdepth", &[], &bare, given);
    assert_eq!(out.title.as_deref(), Some("OB Depth 1% (12 venues)"));
    let bars = out.candles.as_ref().unwrap();
    assert_eq!((bars.title.as_str(), &bars.bars[n - 1][..]), ("OB Depth", &[0.0, 0.115, 0.0, 0.115][..]), "from nothing to the value");
    // Spot, ether, within 2.5%, Coinbase alone.
    let one = run_given("obdepth", &[1.0, 2.0, 2.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0], &bare, |m| {
        assert_eq!(m, "depth-2.5+coinbase-spot:ETH");
        [vec![1.0; n], vec![-0.2; n], vec![-0.2; n], vec![-0.2; n], vec![10.0; n], vec![4.0; n]]
    });
    assert_eq!(one.title.as_deref(), Some("OB Depth 2.5% · ETH (1 venue)"));
    let none = run(source("obdepth"), &[0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], &bare, 2).unwrap();
    assert!(none.wanted.is_empty() && none.candles.unwrap().bars.iter().all(|b| b[3].is_nan()));
}

#[test]
fn coinbase_premium_is_coinbase_in_dollars_over_binance_in_tether() {
    let (time, [open, high, low, close, volume], _) = two_markets();
    let bare = Bars { time: &time, open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[], others: &[] };
    let n = time.len();
    let at = |c: f64| [vec![c; n], vec![c; n], vec![c; n], vec![c; n], vec![1.0; n], vec![-1.0; n]];
    let out = run_given("coinbasepremium", &[], &bare, |m| if m == "coinbase-spot@USD" { at(101.0) } else { assert_eq!(m, "binance-spot@USDT"); at(100.0) });
    assert!(line(&out, "Premium").iter().all(|v| (v - 1.0).abs() < 1e-9));
    let eth = run(source("coinbasepremium"), &[2.0, 1.0], &bare, 2).unwrap();
    assert_eq!(eth.wanted, ["coinbase-spot:ETH@USD", "binance-perp:ETH@USDT"]);
}

#[test]
fn upcolor_and_downcolor_are_the_themes_own() {
    let out = check("histogram(close - open, \"H\", close >= open ? upcolor : downcolor)\nhistogram(close, \"Up\", upcolor)").unwrap();
    let h = out.plots.iter().find(|p| p.title == "H").unwrap();
    let colours = h.colors.as_ref().expect("bar by bar");
    assert!(colours.iter().all(|c| *c == crate::compile::UPCOLOR || *c == crate::compile::DOWNCOLOR));
    assert!(colours.contains(&crate::compile::UPCOLOR) && colours.contains(&crate::compile::DOWNCOLOR));
    assert_eq!(out.plots.iter().find(|p| p.title == "Up").unwrap().color, Some(crate::compile::UPCOLOR));
    fails("upcolor = 1\nplot(close, \"C\")", 1, "");
}

/// Each bar's candle of a higher timeframe by hand: the one it is in so far, and the ones closed before it.
fn by_hand(k: &Columns, key: impl Fn(i64) -> i64) -> (Vec<[f64; 5]>, Vec<usize>, Vec<[f64; 5]>) {
    let (mut so_far, mut of, mut ends) = (Vec::new(), Vec::new(), Vec::<[f64; 5]>::new());
    for i in 0..k.time.len() {
        let first = i == 0 || key(k.time[i] as i64) != key(k.time[i - 1] as i64);
        if first && i > 0 {
            ends.push(so_far[i - 1]);
        }
        let c: [f64; 5] = if first {
            [k.open[i], k.high[i], k.low[i], k.close[i], k.volume[i]]
        } else {
            let p: [f64; 5] = so_far[i - 1];
            [p[0], p[1].max(k.high[i]), p[2].min(k.low[i]), k.close[i], p[4] + k.volume[i]]
        };
        so_far.push(c);
        of.push(ends.len());
    }
    (so_far, of, ends)
}

#[test]
fn a_higher_timeframe_is_the_charts_own_bars_grouped_with_nothing_read_ahead() {
    use tradoor_core::time::{month_index, week_index, DAY};
    let c = candles();
    let k = columns(&c);
    let src = "plot(open(\"1D\"), \"O\")\nplot(high(\"1D\"), \"H\")\nplot(low(\"D\", 1), \"L1\")\nplot(close(\"1W\", 2), \"C2\")\nplot(volume(\"4h\"), \"V\")\nplot(high(\"240\", 1), \"H240\")\nplot(close(\"1M\", 1), \"M1\")\nplot(high(\"4h\", 1), \"H4\")";
    let bars = Bars { time: &k.time, open: &k.open, high: &k.high, low: &k.low, close: &k.close, volume: &k.volume, buy: &[], others: &[] };
    let out = run(src, &[], &bars, 2).unwrap_or_else(|e| panic!("{e}"));
    assert!(out.wanted.is_empty(), "a timeframe is no market");
    let back = |(so_far, of, ends): &(Vec<[f64; 5]>, Vec<usize>, Vec<[f64; 5]>), n: usize, col: usize| -> Vec<f64> {
        (0..so_far.len()).map(|i| if n == 0 { so_far[i][col] } else { of[i].checked_sub(n).map_or(f64::NAN, |j| ends[j][col]) }).collect()
    };
    let day = by_hand(&k, |t| t.div_euclid(DAY));
    let h4 = by_hand(&k, |t| t.div_euclid(4 * HOUR));
    let week = by_hand(&k, week_index);
    let month = by_hand(&k, month_index);
    let alike = |name: &str, want: Vec<f64>| {
        let got = line(&out, name);
        assert!(got.iter().zip(&want).all(|(a, b)| a == b || (a.is_nan() && b.is_nan())), "{name}");
    };
    alike("O", back(&day, 0, 0));
    alike("H", back(&day, 0, 1));
    alike("L1", back(&day, 1, 2));
    alike("C2", back(&week, 2, 3));
    alike("V", back(&h4, 0, 4));
    alike("H240", back(&h4, 1, 1));
    alike("M1", back(&month, 1, 3));
    alike("H4", line(&out, "H240").to_vec());
    assert!(line(&out, "M1").iter().any(|v| !v.is_nan()), "the bars span months");

    // Run again with fewer bars: what was drawn on a bar never changes, as on a forming bar.
    let n = 1_234;
    let cut = Bars { time: &k.time[..n], open: &k.open[..n], high: &k.high[..n], low: &k.low[..n], close: &k.close[..n], volume: &k.volume[..n], buy: &[], others: &[] };
    let part = run(src, &[], &cut, 2).unwrap();
    for p in &part.plots {
        let full = line(&out, &p.title);
        assert!(p.values.iter().zip(full).all(|(a, b)| a == b || (a.is_nan() && b.is_nan())), "{} read ahead", p.title);
    }
}

#[test]
fn a_timeframe_takes_a_count_back_and_a_market_does_not() {
    let err = |src: &str| check(src).err().map(|e| e.message).unwrap_or_default();
    assert!(err("plot(close(\"bybit-perp\", 1))").contains("another market is read on this bar alone"));
    assert!(err("plot(delta(\"1D\"))").contains("not a timeframe"));
    assert!(err("plot(cvd(\"4h\"))").contains("not a timeframe"));
    let many = (1..=9).map(|h| format!("plot(high(\"{h}h\"))")).collect::<Vec<_>>().join("\n");
    assert!(err(&many).contains(&format!("{MAX_TIMEFRAMES} timeframes at most")));
    // The help page's example.
    let strat = "up = high(\"1D\") > high(\"1D\", 1)\ndown = low(\"1D\") < low(\"1D\", 1)\nkind = isna(high(\"1D\", 1)) ? na : (up and down ? 3 : (up ? 2 : (down ? -2 : 1)))\nplot(high(\"1D\", 1), \"Yesterday's high\", green, 1, steps)\nplot(low(\"1D\", 1), \"Yesterday's low\", red, 1, steps)\nmark(changed(kind) and kind == 3, \"3\", above, orange)";
    let out = check(strat).unwrap_or_else(|e| panic!("{e}"));
    let out = check("plot(high(\"1D\", -1), \"Neg\")\nplot(high(\"1D\", na), \"Na\")\nplot(high(\"1D\", 400), \"Far\")").unwrap();
    for name in ["Neg", "Na", "Far"] {
        assert!(line(&out, name).iter().all(|v| v.is_nan()), "{name}");
    }
}

#[test]
fn another_markets_timeframe_is_its_bars_grouped_as_the_charts_are() {
    let c = candles();
    let k = columns(&c);
    let n = k.time.len();
    let src = "plot(close(\"bybit-perp@1D\"), \"C\")\nplot(high(\"bybit-perp@4h\", 1), \"H\")\nplot(close(\"1D\"), \"Own\")\nplot(close(\"@1D\"), \"Bare\")\nplot(low(\"bybit-perp@1s\"), \"Short\")";
    let bare = Bars { time: &k.time, open: &k.open, high: &k.high, low: &k.low, close: &k.close, volume: &k.volume, buy: &[], others: &[] };
    let first = run(src, &[], &bare, 2).unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(first.wanted, ["bybit-perp"], "the market loaded once, on the chart's timeframe, however many of its timeframes are read");
    assert!(line(&first, "C").iter().all(|v| v.is_nan()), "na until it is given");
    assert_eq!(line(&first, "Bare"), line(&first, "Own"), "no market before @ is the chart's own");

    // The same bars as the chart's, but for one it lacks.
    let gap = 40;
    let hole = |xs: &[f64]| xs.iter().enumerate().map(|(i, v)| if i == gap { f64::NAN } else { *v }).collect::<Vec<f64>>();
    let (open, high, low, close, volume) = (hole(&k.open), hole(&k.high), hole(&k.low), hole(&k.close), hole(&k.volume));
    let given = [Other { market: "bybit-perp", open: &open, high: &high, low: &low, close: &close, volume: &volume, buy: &[] }];
    let out = run(src, &[], &Bars { others: &given, ..bare }, 2).unwrap_or_else(|e| panic!("{e}"));
    assert!(out.wanted.is_empty() && out.read == ["bybit-perp"]);
    let (theirs, own) = (line(&out, "C"), line(&out, "Own"));
    assert!((0..n).filter(|i| *i != gap).all(|i| theirs[i] == own[i]), "its daily close is the chart's where it has the same bars");
    assert_eq!(theirs[gap], theirs[gap - 1], "a bar it lacks leaves its candle as it was");
    assert_eq!(&line(&out, "Short")[..gap], &k.low[..gap], "a timeframe no longer than the chart's is its own bars");
    assert!(line(&out, "H").iter().any(|v| !v.is_nan()));

    let quote = run("plot(close(\"coinbase-spot@USD\"), \"Q\")\nplot(close(\"binance-spot:ETH@USDT@1h\"), \"E\")", &[], &bare, 2).unwrap();
    assert_eq!(quote.wanted, ["coinbase-spot@USD", "binance-spot:ETH@USDT"], "a quote after @ is a market's, a count a timeframe");
    let err = |src: &str| check(src).err().map(|e| e.message).unwrap_or_default();
    assert!(err("plot(delta(\"bybit-perp@1h\"))").contains("not a timeframe"));
    assert!(err("plot(close(\"bybit-perp@USD\", 1))").contains("another market is read on this bar alone"));
}

#[test]
fn shapes_placed_from_the_right_edge() {
    use tradoor_core::studies::RIGHT_EDGE;
    let src = "if islast {\n  box(rightedge - 40, high, rightedge, low, color = #ff000080, border = na)\n  line(bar, close, rightedge, close)\n  label(rightedge, high, \"edge\")\n  box(bar + 4000, high, bar + 4040, low)\n}";
    let out = check(src).unwrap();
    let n = 299.0;
    assert_eq!((out.boxes[0].x1, out.boxes[0].x2), (RIGHT_EDGE - 40.0, RIGHT_EDGE));
    assert_eq!((out.lines[0].x1, out.lines[0].x2), (n, RIGHT_EDGE), "one end on a bar, one on the edge");
    assert_eq!(out.labels[0].x, RIGHT_EDGE);
    // Far past the bars: moved back whole, as wide as it was, not squeezed to nothing.
    assert_eq!((out.boxes[1].x1, out.boxes[1].x2), (n + MAX_AHEAD - 40.0, n + MAX_AHEAD));
}

#[test]
fn drawings_of_the_charts_own_tools() {
    use tradoor_core::studies::{DRAWING_KINDS, RIGHT_EDGE};
    let kind = |k: &str| DRAWING_KINDS.iter().position(|(name, _)| *name == k).unwrap() as u8;
    let src = "lo = lowest(low, 50)\nhi = highest(high, 50)\nif islast {\n  f = drawing(\"fib\", bar - 50, lo, bar, hi, color = red, width = 2, style = dashed, options = \"showLevels=1\")\n  set_width(f, 3)\n  drawing(\"text\", rightedge - 3, close, text = \"Now \" + str(close, 0))\n  hs = drawing(\"headshoulders\", bar - 60, 1, bar - 50, 2, bar - 40, 1.5, bar - 30, 3, bar - 20, 1.5, bar - 10, 2, bar, 1)\n  delete(hs)\n  drawing(\"path\", bar - 3, 1, bar - 2, 2, bar - 1, 3)\n}";
    let out = check(src).unwrap_or_else(|e| panic!("{e}"));
    assert_eq!(out.drawings.len(), 3, "the pattern let go");
    let fib = &out.drawings[0];
    assert_eq!((fib.kind, fib.points.len(), fib.points[1].0, fib.style, fib.width, fib.options.as_str()), (kind("fib"), 2, 299.0, 1, 3.0, "showLevels=1"));
    assert_eq!(fib.color, 0xff4d_5fff, "red");
    assert_eq!(out.drawings[1].points[0].0, RIGHT_EDGE - 3.0);
    assert!(out.drawings[1].text.starts_with("Now "), "a text worked out: {}", out.drawings[1].text);
    assert_eq!((out.drawings[2].kind, out.drawings[2].points.len()), (kind("path"), 3));
    // Its kind and points checked as it is written.
    fails("drawing(\"fibb\", 1, 2, 3, 4)", 1, "no drawing is called fibb");
    fails("drawing(\"fib\", 1, 2, 3)", 1, "a fib drawing takes 2 points");
    fails("drawing(\"text\", 1, 2, 3, 4)", 1, "takes 1 point");
    fails("drawing(\"path\", 1, 2)", 1, "2 to 10 points");
    fails("drawing(\"fib\", 1, 2, 3, 4, size = 2)", 1, "drawing(…) has no size");
    fails("k = \"fib\"\ndrawing(k, 1, 2, 3, 4)", 2, "its kind first, written out");
    // Past 50, the oldest goes.
    let many = check("drawing(\"horizontal\", bar, close)").unwrap();
    assert_eq!(many.drawings.len(), MAX_DRAWINGS);
}

#[test]
fn profile_is_the_charts_own_volume_profile() {
    use tradoor_core::indicators::profile::{session_profile, ProfileOptions};
    let src = "poc, vah, val = profile(100, 24)\nplot(poc, \"POC\")\nplot(vah, \"VAH\")\nplot(val, \"VAL\")\nplot(profile(100, 24), \"Alone\")\nplot(poc[5], \"Back\")";
    let out = check(src).unwrap_or_else(|e| panic!("{e}"));
    let c = &candles()[..300];
    let (poc, vah, val) = (line(&out, "POC"), line(&out, "VAH"), line(&out, "VAL"));
    assert!(poc[98].is_nan() && !poc[99].is_nan(), "na until the window is full");
    for i in [99, 200, 299] {
        let p = session_profile(&c[i - 99..=i], 0, &ProfileOptions { bins: 24, ..ProfileOptions::default() }).unwrap();
        assert_eq!((poc[i], vah[i], val[i]), (p.poc, p.vah, p.val), "bar {i}");
        assert!(val[i] <= poc[i] && poc[i] <= vah[i]);
    }
    let bits = |v: &[f64]| v.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
    assert_eq!(bits(line(&out, "Alone")), bits(poc));
    assert_eq!(line(&out, "Back")[200], poc[195]);
    fails("x = profile(100)", 1, "profile(length, rows)");
    fails("x = profile(100, 0)", 1, "rows is from 1 to 500");
    fails("if close > open {\n  x = profile(100, 24)\n}", 2, "runs on every bar");
    fails("a, b = profile(100, 24)", 1, "three names");
}
