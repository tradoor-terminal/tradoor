//! A day and an hour as exchanges write them.

/// `2023-06-21T07:12:00Z` in ms since 1970, a fraction of a second or none; what is written otherwise is no time.
pub fn iso(text: &str) -> Option<f64> {
    let (day, hour) = text.strip_suffix('Z')?.split_once('T')?;
    let parts = |s: &str, by: char| -> Option<[f64; 3]> {
        let mut out = [0.0; 3];
        let mut n = 0;
        for p in s.split(by) {
            if n == 3 || p.is_empty() || !p.bytes().all(|c| c.is_ascii_digit() || c == b'.') {
                return None;
            }
            out[n] = p.parse().ok()?;
            n += 1;
        }
        (n == 3).then_some(out)
    };
    let ([y, m, d], [h, min, s]) = (parts(day, '-')?, parts(hour, ':')?);
    if !(1.0..=12.0).contains(&m) || !(1.0..=31.0).contains(&d) || h > 24.0 || min >= 60.0 || s >= 60.0 {
        return None;
    }
    // Days since 1970, the year taken to begin in March (Hinnant's `days_from_civil`).
    let y = if m <= 2.0 { y - 1.0 } else { y };
    let era = (y / 400.0).floor();
    let of_era = y - era * 400.0;
    let of_year = ((153.0 * (if m > 2.0 { m - 3.0 } else { m + 9.0 }) + 2.0) / 5.0).floor() + d - 1.0;
    let days = era * 146_097.0 + of_era * 365.0 + (of_era / 4.0).floor() - (of_era / 100.0).floor() + of_year - 719_468.0;
    Some(((days * 24.0 + h) * 60.0 + min) * 60_000.0 + (s * 1000.0).floor())
}

#[cfg(test)]
mod tests {
    use super::iso;

    #[test]
    fn a_time_is_read_as_javascript_reads_it() {
        for (text, ms) in [("1970-01-01T00:00:00Z", 0.0), ("2023-06-21T07:12:00Z", 1_687_331_520_000.0), ("2024-02-29T23:59:59.123Z", 1_709_251_199_123.0), ("2026-12-27T00:00:00Z", 1_798_329_600_000.0), ("2100-03-01T00:00:00Z", 4_107_542_400_000.0)] {
            assert_eq!(iso(text), Some(ms), "{text}");
        }
        for bad in ["", "2023-06-21", "2023-06-21T07:12:00", "2023-13-21T07:12:00Z", "x-06-21T07:12:00Z", "2023-06-21T07:12Z", "2023-06-21T07:-1:00Z"] {
            assert_eq!(iso(bad), None, "{bad}");
        }
    }
}
