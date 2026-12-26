//! Numbers rounded and written as JavaScript does it. An order's size and price
//! go to an exchange as text, and a digit off is another order: Rust's own
//! formatting takes an exact half to the even digit where JavaScript's
//! `toFixed` takes it up, so it is worked out here in whole numbers, exactly.

/// The most decimals a number is written with.
pub const MOST: i32 = 20;

const fn ten(d: u32) -> u128 {
    10u128.pow(d)
}

/// `|v|` as `m · 2^e`, exactly.
fn parts(v: f64) -> (u128, i32) {
    let bits = v.to_bits();
    let (e, m) = (((bits >> 52) & 0x7ff) as i32, u128::from(bits & ((1 << 52) - 1)));
    if e == 0 { (m, -1074) } else { (m | 1 << 52, e - 1075) }
}

/// The whole number nearest `|v| · 10^d`, an exact half upwards; for a `v` with a fraction, or none, below 1e21.
fn scaled(v: f64, d: u32) -> u128 {
    let (m, e) = parts(v);
    // Under 2^120: a mantissa of 53 bits by 10^20 at most.
    let n = m * ten(d);
    match -e {
        s @ 1..=126 => (n + (1 << (s - 1))) >> s,
        // Less than a hundredth of one.
        127.. => 0,
        // A whole number: `fixed` and `round_to` do not come here.
        _ => n << e,
    }
}

/// A whole number's digits.
fn written(mut n: u128) -> String {
    // 2^128 has 39.
    let (mut b, mut i) = ([b'0'; 39], 39);
    while n > 0 && i > 0 {
        i -= 1;
        b[i] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    b[i.min(38)..].iter().map(|c| *c as char).collect()
}

/// The whole number some digits write.
fn whole_of(digits: &str) -> u128 {
    digits.bytes().fold(0, |n, c| n * 10 + u128::from(c - b'0'))
}

/// `v` has no fraction for certain: past 2^52 none has.
fn whole(v: f64) -> bool {
    parts(v).1 >= 0
}

/// `v.toFixed(d)`, the decimals held to what a number can have.
pub fn fixed(v: f64, d: i32) -> String {
    let d = d.clamp(0, MOST) as u32;
    if !(v.abs() < 1e21) {
        return print(v);
    }
    let mut out = String::new();
    if v < 0.0 {
        out.push('-');
    }
    if whole(v) {
        let (m, e) = parts(v);
        out.push_str(&written(m << e));
        if d > 0 {
            out.push('.');
            (0..d).for_each(|_| out.push('0'));
        }
        return out;
    }
    let digits = written(scaled(v, d));
    let d = d as usize;
    let left = digits.len().saturating_sub(d);
    let (int, frac) = digits.split_at_checked(left).unwrap_or(("", &digits));
    out.push_str(if int.is_empty() { "0" } else { int });
    if d > 0 {
        out.push('.');
        (digits.len()..d).for_each(|_| out.push('0'));
        out.push_str(frac);
    }
    out
}

/// `Number(v.toFixed(d))`: the number nearest to `v` written with `d` decimals.
pub fn round_to(v: f64, d: i32) -> f64 {
    if !(v.abs() < 1e21) || whole(v) {
        return v;
    }
    let d = d.clamp(0, MOST) as u32;
    let near = over_ten(scaled(v, d), d);
    if v < 0.0 { -near } else { near }
}

/// The number nearest to `n / 10^d`, as reading its digits gives it; `d` at most 20.
fn over_ten(n: u128, d: u32) -> f64 {
    if n == 0 {
        return 0.0;
    }
    // As far left as it goes: at least 60 bits are left of it after the division, 53 of them the number's.
    let shift = n.leading_zeros() as i32;
    let (n, by) = (n << shift, ten(d));
    let (q, rest) = (n / by, n % by);
    let drop = 128 - q.leading_zeros() as i32 - 53;
    let (kept, low, half) = (q >> drop, q & ((1 << drop) - 1), 1 << (drop - 1));
    let up = low > half || (low == half && (rest != 0 || kept & 1 == 1));
    (kept + u128::from(up)) as f64 * f64::from_bits(((1023 + drop - shift) as u64) << 52)
}

/// `Math.round`: a half goes up, -2.5 to -2, and what is just under zero stays under it, as -0.
pub fn round(v: f64) -> f64 {
    let f = v.floor();
    (if v - f >= 0.5 { f + 1.0 } else { f }).copysign(v)
}

/// `Math.min` and `Math.max`: no number in, no number out. Rust's own pass over it, and a limit that is no number
/// would become one nobody set.
pub fn least(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else { a.min(b) }
}
pub fn most(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else { a.max(b) }
}

/// Something JavaScript takes for true: a number, and not zero.
pub fn some(v: f64) -> bool {
    v != 0.0 && !v.is_nan()
}

/// The fewest digits that read back as `v`, `d.ddde±x`. Of two just as near, JavaScript writes the even one and Rust
/// the upper: 76967680697321.125 ends in `.12` there and `.13` here.
fn shortest(v: f64) -> String {
    let mut text = format!("{v:e}");
    let Some((digits, x)) = text.split_once('e') else { return text };
    let end = digits.len().wrapping_sub(1);
    // Decimals the text has; below zero, the noughts a whole number ends in.
    let after = digits.trim_start_matches('-').len().saturating_sub(2) as i32 - x.parse::<i32>().unwrap_or(0);
    let Some(&last) = digits.as_bytes().get(end) else { return text };
    let (m, e) = parts(v);
    let m = m as u64;
    // Halfway: written out in full, `v` has one digit more, and that a 5.
    let halfway = last % 2 == 1 && e + m.trailing_zeros() as i32 == -(after + 1) && 5u64.checked_pow((-after).max(0) as u32).is_some_and(|by| m % by == 0);
    if halfway {
        let even: String = text.char_indices().map(|(i, c)| if i == end { (last - 1) as char } else { c }).collect();
        // The numbers under a power of two lie closer: there the even one may be another number's.
        if even.parse() == Ok(v) {
            text = even;
        }
    }
    text
}

/// `String(v)`: the fewest digits that read back as it, an exponent under 0.000001 and from 1e21.
pub fn print(v: f64) -> String {
    let a = v.abs();
    if v.is_nan() {
        "NaN".into()
    } else if a.is_infinite() {
        if v > 0.0 { "Infinity".into() } else { "-Infinity".into() }
    } else if a == 0.0 {
        "0".into()
    } else if a >= 1e21 {
        shortest(v).replace('e', "e+")
    } else if a < 1e-6 {
        shortest(v)
    } else {
        spread(&shortest(v))
    }
}

/// `d.ddde±x` written out: noughts in place of the exponent.
fn spread(text: &str) -> String {
    let (digits, x) = text.split_once('e').unwrap_or((text, "0"));
    let x = x.parse::<i32>().unwrap_or(0);
    let mut out = String::new();
    let digits = digits.strip_prefix('-').map_or(digits, |d| {
        out.push('-');
        d
    });
    if x < 0 {
        out.push_str("0.");
        (1..-x).for_each(|_| out.push('0'));
    }
    let digits = digits.bytes().filter(|c| *c != b'.');
    let mut n = 0;
    for c in digits {
        if x >= 0 && n == x + 1 {
            out.push('.');
        }
        out.push(c as char);
        n += 1;
    }
    (n..=x).for_each(|_| out.push('0'));
    out
}

/// `Number(v.toPrecision(6))`: six figures of it.
pub fn six(v: f64) -> f64 {
    format!("{v:.5e}").parse().unwrap_or(v)
}

/// The decimals a number carries, those under 0.000001 included.
pub fn decimals_of(v: f64) -> i32 {
    let text = print(v);
    let (digits, e) = text.split_once('e').unwrap_or((&text, "0"));
    let after = digits.split_once('.').map_or(0, |(_, d)| d.len() as i32);
    (after - e.parse::<i32>().unwrap_or(0)).max(0)
}

/// `v.toLocaleString('en-US')`: thousands apart, three decimals at most.
pub fn grouped(v: f64) -> String {
    if !v.is_finite() {
        return if v.is_nan() { "NaN".into() } else if v > 0.0 { "∞".into() } else { "-∞".into() };
    }
    let text = spread(&shortest(v.abs()));
    let (int, frac) = text.split_once('.').unwrap_or((&text, ""));
    let (mut int, mut frac) = (int.to_string(), frac.to_string());
    if frac.len() > 3 {
        let up = frac.as_bytes()[3] >= b'5';
        frac.truncate(3);
        // Under 2^53 with a fraction, so well inside.
        let n = whole_of(&int) * 1000 + whole_of(&frac) + u128::from(up);
        // A one before the three decimals keeps their noughts.
        (int, frac) = (written(n / 1000), written(1000 + n % 1000).split_off(1));
    }
    let frac = frac.trim_end_matches('0');
    let mut out = String::new();
    if v.is_sign_negative() {
        out.push('-');
    }
    for (i, c) in int.chars().enumerate() {
        if i > 0 && (int.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    if !frac.is_empty() {
        out.push('.');
        out.push_str(frac);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_half_goes_up_as_in_javascript() {
        // Rust's own: 0.5 → "0", 2.5 → "2", 0.125 → "0.12".
        assert_eq!([fixed(0.5, 0), fixed(2.5, 0), fixed(0.125, 2), fixed(-2.5, 0)], ["1", "3", "0.13", "-3"]);
        // No half at all: 1.005 is a hair under it.
        assert_eq!([fixed(1.005, 2), fixed(8.345, 2), fixed(1.45, 1)], ["1.00", "8.35", "1.4"]);
    }

    #[test]
    fn numbers_are_written_whole() {
        assert_eq!(fixed(0.000001, 7), "0.0000010");
        assert_eq!(fixed(123.456, 0), "123");
        assert_eq!(fixed(1e20, 2), "100000000000000000000.00");
        assert_eq!(fixed(1e21, 2), "1e+21");
        assert_eq!(fixed(6.15e-9, 20), "0.00000000615000000000");
        assert_eq!([fixed(-0.001, 2), fixed(-0.0, 2), fixed(0.0, 0)], ["-0.00", "0.00", "0"]);
        assert_eq!([fixed(5e-324, 20), fixed(f64::NAN, 2)], ["0.00000000000000000000", "NaN"]);
    }

    #[test]
    fn rounding_reads_back_as_its_text_does() {
        let mut s = 7u64;
        for _ in 0..200_000 {
            s = s.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let v = f64::from_bits((s & !(0x7ff << 52)) | ((1023 - 60 + (s >> 40) % 120) << 52));
            let d = ((s >> 20) % 21) as i32;
            assert_eq!(round_to(v, d).to_bits(), fixed(v, d).parse::<f64>().unwrap().to_bits(), "{v:e} to {d}");
        }
    }

    #[test]
    fn numbers_print_as_javascript_prints_them() {
        let said = [0.1 + 0.2, 1e21, 1.5e-7, 1e-6, 100.0, -0.0, 123456789012345680000.0].map(print);
        assert_eq!(said, ["0.30000000000000004", "1e+21", "1.5e-7", "0.000001", "100", "0", "123456789012345680000"]);
        // Two just as near: the even one, but where that is another number's, as under a power of two.
        assert_eq!([76967680697321.125, -215071406790335.125, 2f64.powi(-24)].map(print), ["76967680697321.12", "-215071406790335.12", "5.960464477539063e-8"]);
        assert_eq!([0.001, 10.0, 6.15e-9, 1e-13].map(decimals_of), [3, 0, 11, 13]);
        assert_eq!([25_000.0, 999.0, 1_234_567.891, 1234.5678, 0.9999].map(grouped), ["25,000", "999", "1,234,567.891", "1,234.568", "1"]);
        assert_eq!([2.5, -2.5, 0.49999999999999994, 7.0].map(round), [3.0, -2.0, 0.0, 7.0]);
        assert!(round(-0.2).is_sign_negative());
    }
}
