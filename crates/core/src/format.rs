//! Price precision and formatting for axis labels and readouts.
//!
//! Crypto prices span 0.00000285 to 63,749 in one list, so precision is read off
//! the instrument's own traded prices rather than pinned.

/// Eight keep a computed price's float noise out; one under 0.0001 has more (`most_decimals`).
pub const MAX_PRICE_DECIMALS: usize = 8;

/// The decimals that show three figures of a value under one, `0.0000312`; `least` of any other.
pub fn three_figures(v: f64, least: usize) -> usize {
    let a = v.abs();
    if a > 0.0 && a < 1.0 { (3 + crate::num::magnitude(1.0 / a) as usize).clamp(least, 16) } else { least }
}

/// The most decimals a price of this size is written with: seven figures of one under
/// 0.0001, where a coin at 0.00000000615 read as 0.00000001 on every label of its axis.
fn most_decimals(v: f64) -> usize {
    if v.abs() < 0.0001 { three_figures(v, 4) + 4 } else { MAX_PRICE_DECIMALS }
}

/// A decimal number, `-12.5` or `1e-7`, as a page writes one. The standard parser
/// brings a 10 kB table to the wasm for digits nobody sends here: to 15 significant
/// digits this reads the same to the last bit, and no number sent has more.
pub fn parse_number(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    let negative = *b.first()? == b'-';
    let mut i = usize::from(negative || b[0] == b'+');
    let (mut digits, mut scale, mut mantissa, mut dot) = (0, 0i32, 0.0f64, false);
    while let Some(c) = b.get(i) {
        match c {
            b'0'..=b'9' => {
                mantissa = mantissa * 10.0 + f64::from(c - b'0');
                digits += 1;
                scale -= i32::from(dot);
            }
            b'.' if !dot => dot = true,
            _ => break,
        }
        i += 1;
    }
    if digits == 0 {
        return None;
    }
    if i < b.len() {
        if b[i] != b'e' && b[i] != b'E' {
            return None;
        }
        scale += whole::<i32>(s.get(i + 1..)?)?;
    }
    let v = if scale < 0 { mantissa / 10f64.powi(-scale) } else { mantissa * 10f64.powi(scale) };
    Some(if negative { -v } else { v })
}

/// A whole number of any kind, as the standard parser reads it, by the one reader for all: each kind's own is as
/// much wasm again.
pub fn whole<T: TryFrom<i64>>(s: &str) -> Option<T> {
    signed(s.as_bytes())?.try_into().ok()
}

fn signed(b: &[u8]) -> Option<i64> {
    let negative = *b.first()? == b'-';
    let digits = &b[usize::from(negative || b[0] == b'+')..];
    let mut v = 0i64;
    for c in digits {
        let digit = i64::from(c.wrapping_sub(b'0'));
        if digit > 9 {
            return None;
        }
        // Downwards, where there is room for one more.
        v = v.checked_mul(10)?.checked_sub(digit)?;
    }
    if digits.is_empty() { None } else if negative { Some(v) } else { v.checked_neg() }
}

/// `v` to `decimals` places, as `{v:.decimals$}` writes it: a tie goes to the even
/// digit. The standard printer weighs some 20 kB of wasm with its tables, to get
/// digits past what a double holds right, and nothing here asks for those.
pub fn fixed(v: f64, decimals: usize) -> String {
    if !v.is_finite() {
        return (if v.is_nan() { "NaN" } else if v > 0.0 { "inf" } else { "-inf" }).to_string();
    }
    let a = v.abs();
    let sign = if v.is_sign_negative() { "-" } else { "" };
    let scale = 10f64.powi(decimals as i32);
    let whole = a.trunc();
    // The product and what rounding it dropped (Dekker), so a figure just under
    // a half is not taken for one: 1.115 is below 1.115 as far as a double goes.
    let f = a - whole;
    let split = |x: f64| {
        let c = 134_217_729.0 * x;
        let high = c - (c - x);
        (high, x - high)
    };
    let ((fh, fl), (sh, sl)) = (split(f), split(scale));
    let product = f * scale;
    let lost = ((fh * sh - product) + fh * sl + fl * sh) + fl * sl;
    let mut part = product.floor();
    let past_half = (product - (part + 0.5)) + lost;
    if past_half > 0.0 || (past_half == 0.0 && (if decimals == 0 { whole } else { part }) % 2.0 == 1.0) {
        part += 1.0;
    }
    let (mut int, mut part) = (whole as u64, part as u64);
    if part >= scale as u64 {
        int += 1;
        part = 0;
    }
    let mut out = String::from(sign);
    push_int(&mut out, int, 1);
    if decimals > 0 {
        out.push('.');
        push_int(&mut out, part, decimals);
    }
    out
}

/// `v` written on to `out`, in at least `least` digits. Every label of every frame comes through here:
/// the standard formatter is both slower and heavier.
#[inline(never)]
pub fn push_int(out: &mut String, mut v: u64, least: usize) {
    let (mut digits, mut at) = ([b'0'; 20], 20);
    while v > 0 {
        at -= 1;
        digits[at] = b'0' + (v % 10) as u8;
        v /= 10;
    }
    for d in &digits[at.min(20usize.saturating_sub(least))..] {
        out.push(char::from(*d));
    }
}

/// `09:05`, `09:05:30`: two digits each, after what `out` holds.
pub fn push_clock(out: &mut String, parts: &[u64]) {
    for (i, v) in parts.iter().enumerate() {
        if i > 0 {
            out.push(':');
        }
        push_int(out, *v, 2);
    }
}

/// `v` with the decimals it carries: `50`, `2.5`.
pub fn plain(v: f64) -> String {
    fixed(v, decimals_of(v))
}

/// Decimals a number carries in its shortest round-trip form: `1.2e-7` reads as
/// `0.00000012` → 8.
pub fn decimals_of(v: f64) -> usize {
    if !v.is_finite() {
        return 0;
    }
    let a = v.abs();
    (0..17).find(|d| {
        let scale = 10f64.powi(*d);
        (a * scale).round() / scale == a
    }).map_or(17, |d| d as usize)
}

/// The precision an instrument trades at, from PRICES ONLY — an indicator carries
/// seventeen decimals of float noise and would push everything to the cap. Two
/// decimals is the floor.
pub fn price_precision(values: impl IntoIterator<Item = f64>) -> usize {
    let (mut digits, mut most) = (2, 0);
    for v in values {
        if v.is_finite() {
            most = most.max(most_decimals(v));
            digits = digits.max(decimals_of(v));
            if digits >= most {
                return most;
            }
        }
    }
    digits
}

fn bucket(abs: f64) -> usize {
    match abs {
        a if a == 0.0 || a >= 1000.0 => 2,
        a if a >= 1.0 => 4,
        a if a >= 0.01 => 5,
        a if a >= 0.0001 => 6,
        _ => three_figures(abs, MAX_PRICE_DECIMALS),
    }
}

/// Decimals for one quoted price when the instrument's precision is unknown.
pub fn price_decimals(v: f64) -> usize {
    if !v.is_finite() {
        return 2;
    }
    most_decimals(v).min(bucket(v.abs()).max(decimals_of(v)))
}

/// `62,685.10`. `None` digits falls back to `price_decimals`, which is only safe
/// for a traded price.
pub fn format_price(v: f64, digits: Option<usize>) -> String {
    if !v.is_finite() {
        return "—".to_string();
    }
    let d = digits.unwrap_or_else(|| price_decimals(v));
    let text = fixed(v.abs(), d);
    let (int, frac) = text.split_once('.').map_or((text.as_str(), None), |(i, f)| (i, Some(f)));
    let mut grouped = String::with_capacity(text.len() + int.len() / 3 + 1);
    if v < 0.0 {
        grouped.push('-');
    }
    for (i, ch) in int.chars().enumerate() {
        if i > 0 && (int.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(ch);
    }
    if let Some(frac) = frac {
        grouped.push('.');
        grouped.push_str(frac);
    }
    grouped
}

/// A price counted in billions, as the market-cap indices are: `1.75T`,
/// `761.80B`. `step`, the gap between two axis labels or 0, gives trillions
/// the decimals that keep the labels apart.
pub fn format_billions(v: f64, step: f64) -> String {
    if !v.is_finite() {
        return "—".to_string();
    }
    let (mut out, unit) = if v.abs() >= 1000.0 {
        let close = step > 0.0 && step < 10.0;
        (fixed(v / 1000.0, if close && step < 1.0 { 4 } else if close { 3 } else { 2 }), 'T')
    } else {
        (fixed(v, 2), 'B')
    };
    out.push(unit);
    out
}

/// A band a short figure is written in: the least size it holds and the unit it
/// counts in, as powers of ten, its decimals, and the unit's letter or 0. Four
/// bytes, as the engine's wasm is weighed.
type Band = [u8; 4];

/// `v` in the first band, largest first, its size reaches as it reads once
/// rounded: 999,960 to the thousand is `1000K`, so it goes in the band above, `1.0M`.
fn banded(v: f64, bands: &[Band]) -> String {
    let ten = |e: u8| 10f64.powi(i32::from(e));
    let a = v.abs();
    let mut k = bands.iter().position(|b| a >= ten(b[0])).unwrap_or(bands.len() - 1);
    while k > 0 && parse_number(&fixed(a / ten(bands[k][1]), usize::from(bands[k][2]))).is_some_and(|r| r * ten(bands[k][1]) >= ten(bands[k - 1][0])) {
        k -= 1;
    }
    let [_, unit, decimals, letter] = bands[k];
    let mut out = fixed(v / ten(unit), usize::from(decimals));
    if letter != 0 {
        out.push(char::from(letter));
    }
    out
}

const TURNOVER: [Band; 5] = [[12, 12, 1, b'T'], [9, 9, 1, b'B'], [6, 6, 1, b'M'], [3, 3, 0, b'K'], [0, 0, 0, 0]];

/// `27.4M`, `1.2B`.
pub fn format_turnover(v: f64) -> String {
    if !v.is_finite() {
        return "—".to_string();
    }
    banded(v, &TURNOVER)
}

const VOLUME: [Band; 5] = [[12, 12, 2, b'T'], [9, 9, 2, b'B'], [6, 6, 2, b'M'], [3, 3, 2, b'K'], [0, 0, 2, 0]];

/// A bar's volume, `1.25K`, `100.68K`, `27.40M`: two decimals, so a live one is seen to move.
/// Under a thousand no zeros on the end, and under one three figures, so a tick bar's 0.0123
/// coins is not written `0.01`.
pub fn format_volume(v: f64) -> String {
    if !v.is_finite() {
        return "—".to_string();
    }
    if v.abs() >= 999.995 {
        return banded(v, &VOLUME);
    }
    let (mut decimals, mut scale) = (2, 100.0);
    while decimals < 8 && v.abs() * scale < 99.95 {
        decimals += 1;
        scale *= 10.0;
    }
    // Rounded first: a sum of trades carries float dust, 0.7000000000000001.
    fixed(v, decimals.min(decimals_of((v * scale).round() / scale)))
}

/// Each unit in three bands, so a figure keeps four digits whatever its size.
const COMPACT: [Band; 13] = [
    [14, 12, 1, b'T'], [13, 12, 2, b'T'], [12, 12, 3, b'T'],
    [11, 9, 1, b'B'], [10, 9, 2, b'B'], [9, 9, 3, b'B'],
    [8, 6, 1, b'M'], [7, 6, 2, b'M'], [6, 6, 3, b'M'],
    [5, 3, 1, b'K'], [4, 3, 2, b'K'], [3, 3, 3, b'K'],
    [0, 0, 2, 0],
];

/// A large figure to four significant-ish digits: `5.327M`, `106.2K`, `12.35`.
pub fn format_compact(v: f64) -> String {
    if !v.is_finite() {
        return "—".to_string();
    }
    banded(v, &COMPACT)
}

/// Time left until a bar closes: `04:12`, `2:05:33`, or `3d 04h`.
pub fn format_countdown(ms: i64) -> String {
    if ms <= 0 {
        return "00:00".to_string();
    }
    let total = ms as u64 / 1000;
    let (days, hours, minutes, seconds) = (total / 86_400, total % 86_400 / 3600, total % 3600 / 60, total % 60);
    let mut out = String::new();
    if days > 999 {
        // A bar years long (a reader's own 120M) keeps to the width of the price scale.
        push_int(&mut out, days / 365, 1);
        out.push('y');
    } else if days > 0 {
        push_int(&mut out, days, 1);
        out.push_str("d ");
        push_int(&mut out, hours, 2);
        out.push('h');
    } else {
        if hours > 0 {
            push_int(&mut out, hours, 1);
            out.push(':');
        }
        push_clock(&mut out, &[minutes, seconds]);
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_whole_number_reads_as_the_standard_parser_reads_it() {
        let max = i64::MAX.to_string();
        let min = i64::MIN.to_string();
        for s in ["", "-", "+", "0", "-0", "+7", "12", "-12", "007", "1.5", " 1", "1 ", "1e3", "--1", "+-1", "a", "１", "9223372036854775808", "-9223372036854775809", "99999999999999999999", max.as_str(), min.as_str()] {
            assert_eq!(super::whole::<i64>(s), s.parse().ok(), "{s:?}");
            assert_eq!(super::whole::<u8>(s), s.parse::<i64>().ok().and_then(|v| v.try_into().ok()), "{s:?}");
        }
    }

    #[test]
    fn fixed_writes_what_the_standard_printer_writes() {
        use super::{fixed, plain};
        let mut x = 12345u32;
        let mut values = vec![0.0, -0.0, 0.5, 1.5, 2.5, 0.25, 0.75, 0.125, 1.005, 1.115, 0.999, 9.995, 99.95, 999.5, 80515.1, 62685.1, 0.00000012, 1e-9, 1234567.891, 1e15, -0.001, -2.5, 0.05, 0.15, 0.35];
        for _ in 0..4000 {
            x = x.wrapping_mul(1_103_515_245).wrapping_add(12345);
            let digits = (x >> 8) % 1_000_000;
            // Prices as exchanges quote them, and figures worked out from them.
            values.push(f64::from(digits) / 10f64.powi((x % 7) as i32));
            values.push(f64::from(digits) * 1.000_123_7 / 10f64.powi((x % 9) as i32) - 300.0);
        }
        for v in values {
            for d in 0..=8 {
                assert_eq!(fixed(v, d), format!("{v:.d$}"), "{v} to {d}");
            }
        }
        for v in [50.0, 2.5, 0.3, 1000.0, 255.0, 0.25, 14.0, 0.0] {
            assert_eq!(plain(v), v.to_string());
        }
        assert_eq!((fixed(f64::NAN, 2), fixed(f64::INFINITY, 2)), ("NaN".to_string(), "inf".to_string()));
    }

    #[test]
    fn numbers_read_as_the_standard_parser_reads_them() {
        use super::parse_number;
        for s in ["0", "1", "-1", "+2.5", "0.1", "0.3", "1.15", "80515.10", ".5", "5.", "1e3", "1E3", "1e-7", "1.5e-8", "-2.5e2", "0.00000012", "123456789.123456", "1000000000", "999999999999999"] {
            assert_eq!(parse_number(s), s.parse::<f64>().ok(), "{s}");
        }
        for s in ["", "-", "+", ".", "abc", "1.2.3", "1e", "1e+", "12px", "--1", "nan", "inf", " 1"] {
            assert_eq!(parse_number(s), None, "{s}");
        }
    }

    #[test]
    fn compact_figures() {
        assert_eq!(super::format_compact(5_327_000.0), "5.327M");
        assert_eq!(super::format_compact(106_188.6), "106.2K");
        assert_eq!(super::format_compact(12_345_678_901.0), "12.35B");
        assert_eq!(super::format_compact(12.345), "12.35");
    }

    #[test]
    fn a_figure_rounding_up_to_a_thousand_of_its_unit_is_written_in_the_next() {
        use super::{format_compact, format_turnover};
        assert_eq!(format_compact(999_999.0), "1.000M");
        assert_eq!(format_compact(999_999_999.0), "1.000B");
        assert_eq!(format_compact(-999_999.0), "-1.000M");
        assert_eq!(format_compact(999.999), "1.000K");
        assert_eq!(format_turnover(999_960.0), "1.0M");
        assert_eq!(format_turnover(999_960_000.0), "1.0B");
        assert_eq!(format_turnover(-999_960.0), "-1.0M");
        assert_eq!(format_turnover(999.6), "1K");
        // Into a band of fewer decimals within its unit, likewise: four digits, not five.
        assert_eq!(format_compact(9_999.99), "10.00K");
        assert_eq!(format_compact(99_999.9), "100.0K");
        // One that rounds down stays; past the last unit there is none to move to.
        assert_eq!(format_turnover(999_400.0), "999K");
        assert_eq!(format_turnover(1e15), "1000.0T");
        assert_eq!(
            [1_250.0, 10_150.0, 100_680.0, 1_250_000.0, 64_700_000.0, 999_999.0, 999.996].map(format_volume),
            ["1.25K", "10.15K", "100.68K", "1.25M", "64.70M", "1.00M", "1.00K"]
        );
        assert_eq!(
            [999.6, 412.0, 46.268, 5.5, 0.123, 0.002, 0.000_15, 0.0, 0.1 + 0.6].map(format_volume),
            ["999.6", "412", "46.27", "5.5", "0.123", "0.002", "0.00015", "0", "0.7"]
        );
    }

    use super::*;

    #[test]
    fn decimals_see_through_exponents() {
        assert_eq!((decimals_of(62685.12), decimals_of(0.2479), decimals_of(0.0062015), decimals_of(100.0)), (2, 4, 7, 0));
        assert_eq!((decimals_of(0.00000012), decimals_of(1e-7), decimals_of(2.85e-6)), (8, 7, 8));
    }

    #[test]
    fn precision_floors_caps_and_skips_gaps() {
        assert_eq!(price_precision([0.24, 0.2479, 0.248]), 4);
        assert_eq!(price_precision([100.0, 200.0]), 2);
        assert_eq!(price_precision([0.2612345678901234]), MAX_PRICE_DECIMALS);
        assert_eq!(price_precision([f64::NAN, 0.0062015]), 7);
    }

    #[test]
    fn a_price_of_many_zeros_is_written_in_full() {
        // SATS on Gate, its step 0.00000000001; PEPE on Bitget, 0.0000000001; BABYDOGE on Gate spot, thirteen decimals.
        assert_eq!(price_precision([6.13e-9, 6.151e-9, 6.2e-9]), 12);
        assert_eq!(price_precision([4.0077e-6, 4.008e-6]), 10);
        assert_eq!(price_precision([2.263e-10, 2.281e-10]), 13);
        assert_eq!(format_price(6.15e-9, Some(price_precision([6.15e-9, 6.13e-9]))), "0.00000000615");
        assert_eq!(format_price(6.1e-9, None), "0.00000000610");
        // One worked out keeps seven figures, not its float noise; and 0.0001 and up read as they did.
        assert_eq!(price_precision([6.0123456789012e-9]), 15);
        assert_eq!(price_precision([0.00012345678901]), 8);
        assert_eq!([0.0000312, 0.5, 0.0123, 1.5, 0.0, f64::INFINITY].map(|v| three_figures(v, 2)), [7, 3, 4, 2, 2, 2]);
    }

    #[test]
    fn prices_format_like_the_original() {
        assert_eq!(format_price(0.0062015, Some(7)), "0.0062015");
        assert_eq!(format_price(0.006, Some(7)), "0.0060000");
        assert_eq!(format_price(62685.1, Some(2)), "62,685.10");
        assert_eq!(format_price(0.2612345678901234, Some(4)), "0.2612");
        assert_eq!(format_price(0.0062015, None), "0.0062015");
        assert_eq!(format_price(0.24, None), "0.24000");
        assert_eq!(format_price(62685.1, None), "62,685.10");
        assert_eq!(format_price(0.2612345678901234, None), "0.26123457");
        assert_eq!(format_price(f64::NAN, None), "—");
        assert_eq!(format_price(-1234567.5, Some(1)), "-1,234,567.5");
    }

    #[test]
    fn billions_read_as_trillions_and_billions() {
        assert_eq!(format_billions(1746.9, 0.0), "1.75T");
        assert_eq!(format_billions(761.8, 0.0), "761.80B");
        assert_eq!(format_billions(-37.2, 0.0), "-37.20B");
        assert_eq!(format_billions(1745.0, 5.0), "1.745T", "labels five billion apart stay apart");
        assert_eq!(format_billions(f64::NAN, 0.0), "—");
    }

    #[test]
    fn countdown() {
        assert_eq!(format_countdown(12_000), "00:12");
        assert_eq!(format_countdown(72_000), "01:12");
        assert_eq!(format_countdown(59 * 60_000 + 59_000), "59:59");
        assert_eq!(format_countdown(2 * 3_600_000 + 5 * 60_000 + 33_000), "2:05:33");
        assert_eq!(format_countdown(3 * 86_400_000 + 4 * 3_600_000), "3d 04h");
        assert_eq!(format_countdown(1_095 * 86_400_000), "3y", "a bar years long keeps to the price scale's width");
        assert_eq!((format_countdown(0), format_countdown(-5_000)), ("00:00".to_string(), "00:00".to_string()));
    }
}
