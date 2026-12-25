//! What the chart draws besides the reader's own studies: the EMA 12/25 ribbon
//! and its crosses, EMA 200, the prior-session market profile, and TPO sessions.

use crate::indicators::profile::{profile_by_session, session_start_back, ProfileBasis, ProfileOptions};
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

pub struct ProfileOverlay {
    pub vah: Series,
    pub val: Series,
    pub poc: Series,
    /// Bars with a level. Usually partial: the source candles rarely reach as
    /// far back as the chart does, and a missing level is `None`, never a stale
    /// value carried back through history.
    pub covered: usize,
}

/// Prior-session levels, index-aligned with `candles`. The level on bar i comes
/// from the session BEFORE the one bar i sits in, so it can never move.
pub fn profile_overlay(candles: &[Candle], source: &[Candle], spec: ProfileSpec, basis: ProfileBasis) -> ProfileOverlay {
    let n = candles.len();
    let mut out = ProfileOverlay { vah: vec![None; n], val: vec![None; n], poc: vec![None; n], covered: 0 };
    if source.is_empty() {
        return out;
    }
    let profiles = profile_by_session(source, spec.session, &ProfileOptions { basis, ..Default::default() }, PROFILE_MIN_BARS);
    for (i, c) in candles.iter().enumerate() {
        if let Some((_, p)) = profiles.binary_search_by_key(&session_start_back(c.open_time, spec.session, 1), |e| e.0).ok().map(|at| &profiles[at]) {
            out.vah[i] = Some(p.vah);
            out.val[i] = Some(p.val);
            out.poc[i] = Some(p.poc);
            out.covered += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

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
