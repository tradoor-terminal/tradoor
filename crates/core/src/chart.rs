//! What the chart draws besides the reader's own studies: the EMA 12/25 ribbon
//! and its crosses, EMA 200, the prior-session market profile, and TPO sessions.

use crate::indicators::profile::{session_profile, session_start_back, ProfileBasis, ProfileOptions, SessionProfile};
use crate::indicators::{cross_at, ema, Series};
use crate::{Candle, ChartTimeframe, Interval};
use crate::time::{DAY, WEEK};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cross {
    /// Index into the candles — the bar the cross completed on.
    pub index: usize,
    pub bull: bool,
}

pub struct EngineSeries {
    pub ema12: Series,
    pub ema25: Series,
    pub ema200: Series,
    /// Raw EMA 12/25 crossings, by the same strict definition `ta.crossover` uses.
    pub crosses: Vec<Cross>,
}

pub fn engine_series(candles: &[Candle]) -> EngineSeries {
    engine_series_with(candles, (12, 25, 200))
}

/// The same with the reader's lengths: the ribbon's fast and slow, and the long average.
pub fn engine_series_with(candles: &[Candle], (fast, slow, long): (usize, usize, usize)) -> EngineSeries {
    let close: Series = candles.iter().map(|c| Some(c.close)).collect();
    let (ema12, ema25) = (ema(&close, fast), ema(&close, slow));
    let mut out = EngineSeries { ema200: ema(&close, long), ema12, ema25, crosses: Vec::new() };
    out.cross_from(0);
    out
}

/// `v` less its first `cut`, those after moved to the front.
pub fn cut_front<T: Copy>(v: &mut Vec<T>, cut: usize) {
    let cut = cut.min(v.len());
    v.copy_within(cut.., 0);
    v.truncate(v.len() - cut);
}

impl EngineSeries {
    /// The last bar's figures worked out again, its close having moved and every
    /// bar before it standing: the same as the whole gives, for three sums. False
    /// where the bar before has an average to come yet: work out the whole.
    pub fn move_last(&mut self, candles: &[Candle], (fast, slow, long): (usize, usize, usize)) -> bool {
        let n = candles.len();
        let Some(last) = candles.last().filter(|_| n >= 2 && self.ema12.len() == n) else { return false };
        for (series, len) in [(&mut self.ema12, fast), (&mut self.ema25, slow), (&mut self.ema200, long)] {
            let Some(before) = series[n - 2] else { return false };
            let alpha = 2.0 / (len as f64 + 1.0);
            series[n - 1] = Some(alpha * last.close + (1.0 - alpha) * before);
        }
        if self.crosses.last().is_some_and(|c| c.index == n - 1) {
            self.crosses.pop();
        }
        self.cross_from(n - 1);
        true
    }

    /// The bars from `from` on worked out again, every bar before it standing, each as a tick
    /// moves the last (`move_last`): the same figures as the whole gives. `cut` bars are taken off
    /// the front first, a window slid on, those after them standing as they were worked out. False
    /// where a bar before has an average to come yet: work out the whole.
    pub fn extend_from(&mut self, candles: &[Candle], lengths: (usize, usize, usize), cut: usize, from: usize) -> bool {
        for line in [&mut self.ema12, &mut self.ema25, &mut self.ema200] {
            cut_front(line, cut);
            line.truncate(from);
        }
        if cut > 0 {
            // Every cross moved: those of the bars standing found again, a few thousand comparisons.
            self.crosses.clear();
            self.cross_from(0);
        }
        while self.crosses.last().is_some_and(|c| c.index >= from) {
            self.crosses.pop();
        }
        for n in from + 1..=candles.len() {
            self.ema12.push(None);
            self.ema25.push(None);
            self.ema200.push(None);
            if !self.move_last(&candles[..n], lengths) {
                return false;
            }
        }
        from > 0 && self.ema12.len() == candles.len()
    }

    /// The crosses at `from` and after it, put at the end of those held.
    #[inline(never)]
    fn cross_from(&mut self, from: usize) {
        for index in from..self.ema12.len() {
            if let Some(bull) = cross_at(&self.ema12, &self.ema25, index) {
                self.crosses.push(Cross { index, bull });
            }
        }
    }
}

/// Which session a timeframe's profile describes (a 1d, 1w or 1M one), and which candles build it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProfileSpec {
    pub session: ChartTimeframe,
    pub from: Interval,
}

/// Intraday charts profile the prior DAY from hourly bars, daily ones the prior
/// WEEK from dailies, weekly ones the prior MONTH from dailies — the same ladder
/// the rules engine used. Monthly and up have no session above them.
pub fn profile_spec_for(tf: ChartTimeframe) -> Option<ProfileSpec> {
    let len = tf.approx_ms();
    let (session, from) = match len {
        _ if len < DAY => (ChartTimeframe::D1, Interval::H1),
        _ if len < WEEK => (ChartTimeframe::W1, Interval::D1),
        // A 2W bar fits in a month; a 4W one is near enough a month itself.
        _ if len < 28 * DAY => (ChartTimeframe::Mo1, Interval::D1),
        _ => return None,
    };
    Some(ProfileSpec { session, from })
}

/// A week holds 5–7 daily bars and a holiday week 4; the rules asked for 4.
pub const PROFILE_MIN_BARS: usize = 4;

/// The profile of the session before the one `at` sits in, which can never move again: none where `source`
/// does not reach back to it, or holds too few of its bars.
pub fn prior_profile(at: i64, source: &[Candle], spec: ProfileSpec, basis: ProfileBasis) -> Option<SessionProfile> {
    let start = session_start_back(at, spec.session, 1);
    let bars: Vec<Candle> = source.iter().filter(|c| spec.session.align(c.open_time) == start).copied().collect();
    session_profile(&bars, start, &ProfileOptions { basis, ..Default::default() }).filter(|_| bars.len() >= PROFILE_MIN_BARS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_prior_sessions_profile_is_the_one_of_all_its_sessions() {
        use crate::indicators::profile::profile_by_session;
        let closes: Vec<f64> = (0..2400).map(|i| 100.0 + ((i as f64) / 9.0).sin() * 10.0 + (i % 7) as f64).collect();
        let every = |step: i64| -> Vec<Candle> { crate::fixtures::candles_from_closes(&closes, 1.0).into_iter().enumerate().map(|(i, c)| Candle { open_time: i as i64 * step, ..c }).collect() };
        let hours = every(DAY / 24);
        for (spec, bars) in [(ProfileSpec { session: ChartTimeframe::D1, from: Interval::H1 }, &hours), (ProfileSpec { session: ChartTimeframe::W1, from: Interval::D1 }, &every(DAY))] {
            for basis in [ProfileBasis::Volume, ProfileBasis::Tpo] {
                let all = profile_by_session(bars, spec.session, &ProfileOptions { basis, ..Default::default() }, PROFILE_MIN_BARS);
                let mut found = 0;
                for c in bars {
                    let start = session_start_back(c.open_time, spec.session, 1);
                    let whole = all.iter().find(|(at, _)| *at == start).map(|(_, p)| (p.vah, p.val, p.poc));
                    assert_eq!(prior_profile(c.open_time, bars, spec, basis).map(|p| (p.vah, p.val, p.poc)), whole);
                    found += usize::from(whole.is_some());
                }
                assert!(found > 2000, "{found}");
            }
        }
        assert!(prior_profile(hours[2399].open_time, &hours[2399..], ProfileSpec { session: ChartTimeframe::D1, from: Interval::H1 }, ProfileBasis::Volume).is_none(), "not reached back to");
    }

    #[test]
    fn crosses_are_found_by_index() {
        let closes: Vec<f64> = (0..120).map(|i| 100.0 + ((i as f64) / 9.0).sin() * 10.0).collect();
        let candles = crate::fixtures::candles_from_closes(&closes, 1.0);
        let s = engine_series(&candles);
        assert!(!s.crosses.is_empty());
        for c in &s.crosses {
            let (f, sl) = (s.ema12[c.index].unwrap(), s.ema25[c.index].unwrap());
            assert_eq!(c.bull, f > sl);
        }
        assert_eq!(crate::fixtures::warmup_length(&s.ema200), 120);
    }
}
