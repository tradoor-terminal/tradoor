//! Market / volume profile: VAH, VAL, POC for one session.
//!
//! Reconstructed from OHLCV candles by spreading each candle across the price
//! buckets its range covers — an approximation. A candle's volume is spread
//! evenly, when in reality it clustered somewhere inside the range, so the levels
//! are ZONES rather than tick-exact prices.

use crate::num::Within;
use crate::time::MINUTE;
use crate::{Candle, ChartTimeframe};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProfileBasis {
    /// Each candle contributes its volume, spread across its range.
    Volume,
    /// Each candle contributes one unit per bucket it touches — time at price.
    Tpo,
}

impl ProfileBasis {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Volume => "volume",
            Self::Tpo => "tpo",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ProfileOptions {
    pub bins: usize,
    pub basis: ProfileBasis,
    pub value_area_pct: f64,
}

impl Default for ProfileOptions {
    fn default() -> Self {
        Self { bins: 50, basis: ProfileBasis::Volume, value_area_pct: 0.7 }
    }
}

#[derive(Clone, Debug)]
pub struct SessionProfile {
    pub session_start: i64,
    pub poc: f64,
    pub vah: f64,
    pub val: f64,
    pub high: f64,
    pub low: f64,
    /// Index 0 is the lowest price bucket.
    pub buckets: Vec<f64>,
    pub bucket_size: f64,
    pub bar_count: usize,
    pub basis: ProfileBasis,
}

pub fn session_profile(candles: &[Candle], session_start: i64, opts: &ProfileOptions) -> Option<SessionProfile> {
    if candles.is_empty() {
        return None;
    }
    let bins = opts.bins.max(1);
    let high = candles.iter().map(|c| c.high).fold(f64::NEG_INFINITY, f64::max);
    let low = candles.iter().map(|c| c.low).fold(f64::INFINITY, f64::min);
    if !high.is_finite() || !low.is_finite() {
        return None;
    }
    // A session that never moved has one price; bucket_size would be 0.
    if high <= low {
        let total = match opts.basis {
            ProfileBasis::Tpo => candles.len() as f64,
            ProfileBasis::Volume => candles.iter().map(|c| c.volume).sum(),
        };
        return Some(SessionProfile {
            session_start,
            poc: high,
            vah: high,
            val: high,
            high,
            low,
            buckets: vec![total],
            bucket_size: 0.0,
            bar_count: candles.len(),
            basis: opts.basis,
        });
    }

    let bucket_size = (high - low) / bins as f64;
    let mut buckets = vec![0.0; bins];
    for c in candles {
        add_candle(&mut buckets, c, low, bucket_size, opts.basis);
    }
    let poc_index = arg_max(&buckets);
    let (low_index, high_index) = value_area(&buckets, poc_index, opts.value_area_pct);
    Some(SessionProfile {
        session_start,
        poc: low + (poc_index as f64 + 0.5) * bucket_size,
        // Outer edges of the bounding buckets: "price above VAH" means price left
        // the value area entirely, not that it entered its topmost bucket.
        vah: low + (high_index as f64 + 1.0) * bucket_size,
        val: low + low_index as f64 * bucket_size,
        high,
        low,
        buckets,
        bucket_size,
        bar_count: candles.len(),
        basis: opts.basis,
    })
}

fn add_candle(buckets: &mut [f64], candle: &Candle, low: f64, bucket_size: f64, basis: ProfileBasis) {
    let bins = buckets.len();
    let lo = candle.low.max(low);
    let hi = candle.high.min(low + bins as f64 * bucket_size);
    if basis == ProfileBasis::Tpo {
        let index = |price: f64| ((price - low) / bucket_size).floor().within(0.0, (bins - 1) as f64) as usize;
        let (first, last) = (index(lo), index(hi));
        for b in &mut buckets[first..=last] {
            *b += 1.0;
        }
        return;
    }
    spread(buckets, lo, hi, candle.volume, low, bucket_size);
}

/// `weight` over the buckets `lo..hi` covers, in proportion to how much of it falls in
/// each: the price range clipped to the profile already. The buckets start at `low`.
pub fn spread(buckets: &mut [f64], lo: f64, hi: f64, weight: f64, low: f64, bucket_size: f64) {
    if !(weight > 0.0) {
        return;
    }
    let bins = buckets.len();
    let index = |price: f64| ((price - low) / bucket_size).floor().within(0.0, (bins - 1) as f64) as usize;
    let (first, last) = (index(lo), index(hi));
    let span = hi - lo;
    if span <= 0.0 || first == last {
        buckets[first] += weight;
        return;
    }
    // Proportional to how much of the range falls in each bucket, so the POC does
    // not jump around as the bin count changes.
    for (k, b) in buckets.iter_mut().enumerate().take(last + 1).skip(first) {
        let bucket_low = low + k as f64 * bucket_size;
        let overlap = hi.min(bucket_low + bucket_size) - lo.max(bucket_low);
        if overlap > 0.0 {
            *b += weight * (overlap / span);
        }
    }
}

/// Steidlmayer expansion: from the POC, compare the TWO buckets above against the
/// TWO below and take the heavier pair until `pct` of activity is enclosed. Ties
/// go upward. Returns `(low_index, high_index)`.
pub fn value_area(buckets: &[f64], poc_index: usize, pct: f64) -> (usize, usize) {
    let total: f64 = buckets.iter().sum();
    if total <= 0.0 {
        return (poc_index, poc_index);
    }
    let at = |i: i64| -> Option<f64> { usize::try_from(i).ok().and_then(|i| buckets.get(i).copied()) };
    let n = buckets.len() as i64;
    let (mut lo, mut hi) = (poc_index as i64, poc_index as i64);
    let target = total * pct;
    let mut acc = at(lo).unwrap_or(0.0);

    while acc < target && (lo > 0 || hi < n - 1) {
        let (up_a, up_b, down_a, down_b) = (at(hi + 1), at(hi + 2), at(lo - 1), at(lo - 2));
        let pair = |a: Option<f64>, b: Option<f64>| match a {
            Some(a) if a >= 0.0 => a + b.unwrap_or(0.0),
            _ => -1.0,
        };
        let (up_sum, down_sum) = (pair(up_a, up_b), pair(down_a, down_b));
        if up_sum < 0.0 && down_sum < 0.0 {
            break;
        }
        if up_sum >= down_sum {
            acc += up_a.unwrap_or(0.0);
            hi += 1;
            if let (true, Some(b)) = (acc < target, up_b) {
                acc += b;
                hi += 1;
            }
        } else {
            acc += down_a.unwrap_or(0.0);
            lo -= 1;
            if let (true, Some(b)) = (acc < target, down_b) {
                acc += b;
                lo -= 1;
            }
        }
    }
    (lo as usize, hi as usize)
}

/// Profile every session in `candles`. Sessions with fewer than `min_bars` are
/// dropped: three hourly candles of a 24h session are noise wearing a value
/// area's name.
/// Oldest-first candles into their sessions, oldest first.
pub(crate) fn by_session(candles: &[Candle], session: ChartTimeframe) -> Vec<(i64, Vec<Candle>)> {
    let mut groups: Vec<(i64, Vec<Candle>)> = Vec::new();
    for c in candles {
        let start = session.align(c.open_time);
        match groups.last_mut() {
            Some(group) if group.0 == start => group.1.push(*c),
            _ => groups.push((start, vec![*c])),
        }
    }
    groups
}

pub fn profile_by_session(
    candles: &[Candle],
    session: ChartTimeframe,
    opts: &ProfileOptions,
    min_bars: usize,
) -> Vec<(i64, SessionProfile)> {
    by_session(candles, session)
        .into_iter()
        .filter(|(_, g)| g.len() >= min_bars)
        .filter_map(|(start, g)| session_profile(&g, start, opts).map(|p| (start, p)))
        .collect()
}

/// The start of the session `back` sessions before the one containing `ts`.
/// `back >= 1` means the session has FULLY CLOSED as of `ts`.
pub fn session_start_back(ts: i64, session: ChartTimeframe, back: usize) -> i64 {
    let mut start = session.align(ts);
    for _ in 0..back {
        start = session.align(start - 1);
    }
    start
}

pub fn arg_max(values: &[f64]) -> usize {
    let mut best = 0;
    for (i, v) in values.iter().enumerate().skip(1) {
        if *v > values[best] {
            best = i;
        }
    }
    best
}

/// One minute of recorded footprint data in the market's native units:
/// `at` is minute-aligned UTC ms, and `levels` are `(price, buy, sell)`.
#[derive(Clone, Debug, PartialEq)]
pub struct MinuteFootprint {
    pub at: i64,
    pub levels: Vec<(f64, f64, f64)>,
}

impl MinuteFootprint {
    pub fn total_volume(&self) -> f64 {
        self.levels.iter().map(|l| l.1 + l.2).sum()
    }
}

/// How complete the underlying trade data is for a profile window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProfileCoverage {
    Loading,
    RecordedTrades,
    PartialHistory,
    EstimatedVolume,
    NoData,
}

#[derive(Clone, Debug, PartialEq)]
pub struct VolumeDeltaRow {
    pub low: f64,
    pub high: f64,
    pub buy: f64,
    pub sell: f64,
}

impl VolumeDeltaRow {
    pub fn total(&self) -> f64 {
        self.buy + self.sell
    }

    pub fn delta(&self) -> f64 {
        self.buy - self.sell
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct VolumeDeltaProfile {
    pub low: f64,
    pub step: f64,
    pub rows: Vec<VolumeDeltaRow>,
    pub poc: usize,
    pub va: (usize, usize),
    pub poc_price: f64,
    pub vah: f64,
    pub val: f64,
    pub coverage: ProfileCoverage,
    pub show_delta: bool,
    pub total_volume: f64,
    pub total_delta: f64,
}

impl VolumeDeltaProfile {
    fn empty(coverage: ProfileCoverage) -> Self {
        Self {
            low: 0.0,
            step: 0.0,
            rows: Vec::new(),
            poc: 0,
            va: (0, 0),
            poc_price: 0.0,
            vah: 0.0,
            val: 0.0,
            coverage,
            show_delta: false,
            total_volume: 0.0,
            total_delta: 0.0,
        }
    }
}

/// Inputs for building a Volume + Delta profile over `[start, end)`.
pub struct ProfileWindowInput<'a> {
    pub start: i64,
    pub end: i64,
    /// Exclusive upper cutoff (`now + 1` in live mode, `replay_at` in replay).
    pub settled_at: i64,
    pub loading: bool,
    /// Finest recorded footprint price step (e.g. `0.1` for XAUUSDT), or `0.0` if none.
    pub source_grid: f64,
    /// Instrument tick (`10^-precision`).
    pub tick: f64,
    pub by_ticks: bool,
    /// Row count when `!by_ticks` (`0` = auto ~40 rows), or ticks per row when `by_ticks`.
    pub rows: u32,
    pub value_area_pct: f64,
    /// Sorted by `at` ascending.
    pub minutes: &'a [MinuteFootprint],
    /// Sorted 1m candles (`open_time` ascending), used for gap/partial checks and fallback.
    pub minute_candles: &'a [Candle],
    /// Chart display candles (`open_time` ascending), fallback when 1m candles are absent.
    pub chart_candles: &'a [Candle],
    pub chart_bar_ms: i64,
}

const MAX_PROFILE_ROWS: usize = 1000;
const AUTO_PROFILE_ROWS: f64 = 40.0;

fn slice_minutes(minutes: &[MinuteFootprint], start: i64, cutoff: i64) -> &[MinuteFootprint] {
    let i0 = minutes.partition_point(|m| m.at < start);
    let i1 = minutes.partition_point(|m| m.at < cutoff);
    if i0 <= i1 { &minutes[i0..i1] } else { &[] }
}

fn slice_candles(candles: &[Candle], start: i64, cutoff: i64) -> &[Candle] {
    let i0 = candles.partition_point(|c| c.open_time < start);
    let i1 = candles.partition_point(|c| c.open_time < cutoff);
    if i0 <= i1 { &candles[i0..i1] } else { &[] }
}

fn nice_tick_step(raw: f64, base_step: f64) -> f64 {
    if !(base_step > 0.0) {
        return raw.max(1e-9);
    }
    let ratio = (raw / base_step).max(1.0);
    let pow = 10f64.powi(ratio.log10().floor() as i32);
    let off = |a: f64| (a / ratio).max(ratio / a);
    let best = [1.0, 2.0, 2.5, 5.0, 10.0]
        .into_iter()
        .map(|m| m * pow)
        .min_by(|a, b| off(*a).total_cmp(&off(*b)))
        .unwrap_or(1.0);
    base_step * best.round().max(1.0)
}

fn is_partial_minute(fp_vol: f64, candle_vol: f64) -> bool {
    if !(candle_vol > 0.0) {
        return false;
    }
    fp_vol <= 0.0 || (fp_vol < candle_vol * 0.85 && (candle_vol - fp_vol) > 0.01)
}

fn candles_cover_span(candles: &[Candle], bar_ms: i64, start: i64, cutoff: i64) -> bool {
    if candles.is_empty() || bar_ms <= 0 || cutoff <= start {
        return false;
    }
    // Find candles overlapping [start, cutoff): open_time + bar_ms > start && open_time < cutoff.
    let first_idx = candles.partition_point(|c| c.open_time + bar_ms <= start);
    let end_idx = candles.partition_point(|c| c.open_time < cutoff);
    if first_idx >= end_idx {
        return false;
    }
    let slice = &candles[first_idx..end_idx];
    let first = slice.first().unwrap();
    let last = slice.last().unwrap();
    if first.open_time > start + bar_ms {
        return false;
    }
    if last.open_time + bar_ms < cutoff - bar_ms {
        return false;
    }
    for w in slice.windows(2) {
        if w[1].open_time > w[0].open_time + bar_ms * 2 {
            return false;
        }
    }
    slice.iter().any(|c| c.volume > 0.0)
}

/// Build a Volume + Delta profile over `[start, end)` from 1-minute footprint data,
/// checking completeness against 1-minute candles and falling back gracefully.
pub fn build_volume_delta_profile(input: &ProfileWindowInput<'_>) -> VolumeDeltaProfile {
    let cutoff = input.end.min(input.settled_at);
    if cutoff <= input.start {
        return VolumeDeltaProfile::empty(if input.loading { ProfileCoverage::Loading } else { ProfileCoverage::NoData });
    }

    let fp_slice = slice_minutes(input.minutes, input.start, cutoff);
    let mc_slice = slice_candles(input.minute_candles, input.start, cutoff);
    let cc_bar_ms = input.chart_bar_ms.max(MINUTE);
    let cc_first = input.chart_candles.partition_point(|c| c.open_time + cc_bar_ms <= input.start);
    let cc_end = input.chart_candles.partition_point(|c| c.open_time < cutoff);
    let cc_slice = if cc_first <= cc_end { &input.chart_candles[cc_first..cc_end] } else { &[] };

    // Expected minute slots in [input.start, cutoff).
    let expected_start = if input.start.rem_euclid(MINUTE) == 0 {
        input.start
    } else {
        input.start.div_euclid(MINUTE) * MINUTE + MINUTE
    };
    let expected_end = if cutoff.rem_euclid(MINUTE) == 0 {
        cutoff
    } else {
        cutoff.div_euclid(MINUTE) * MINUTE + MINUTE
    };
    let closed_end = expected_end.min(input.settled_at.div_euclid(MINUTE) * MINUTE);

    let mut missing_active = 0usize;
    let mut partial_active = 0usize;
    let mut unknown_missing = 0usize;
    let mut fp_active_count = 0usize;
    let mut mc_active_count = 0usize;
    let mut mc_covered_closed = 0usize;
    let mut closed_expected = 0usize;

    let mut m = expected_start;
    while m < expected_end {
        let is_closed = m < closed_end;
        if is_closed {
            closed_expected += 1;
        }
        let fp = fp_slice.binary_search_by_key(&m, |x| x.at).ok().map(|i| &fp_slice[i]);
        let mc = mc_slice.binary_search_by_key(&m, |c| c.open_time).ok().map(|i| &mc_slice[i]);
        let fp_vol = fp.map_or(0.0, MinuteFootprint::total_volume);
        if fp.is_some() && fp_vol > 0.0 {
            fp_active_count += 1;
        }

        if let Some(c) = mc {
            if is_closed {
                mc_covered_closed += 1;
            }
            if c.volume > 0.0 {
                mc_active_count += 1;
                match fp {
                    None if is_closed => {
                        missing_active += 1;
                    }
                    // The recorder flushes only completed minutes. A missing forming
                    // minute is not a hole in recorded history; it simply has not
                    // become a persisted footprint yet.
                    None => {}
                    Some(_) if is_closed && is_partial_minute(fp_vol, c.volume) => {
                        partial_active += 1;
                    }
                    _ => {}
                }
            }
        } else if fp.is_none() && is_closed {
            unknown_missing += 1;
        }
        m += MINUTE;
    }

    // Even without 1m candles, detect gross shortfalls against closed chart candles.
    if mc_slice.is_empty() && fp_active_count > 0 {
        for c in cc_slice {
            if c.open_time + cc_bar_ms <= input.settled_at && c.volume > 0.0 {
                let bar_start = c.open_time.max(input.start);
                let bar_end = (c.open_time + cc_bar_ms).min(cutoff);
                let sum_fp: f64 = slice_minutes(fp_slice, bar_start, bar_end)
                    .iter()
                    .map(MinuteFootprint::total_volume)
                    .sum();
                if is_partial_minute(sum_fp, c.volume) {
                    partial_active += 1;
                }
            }
        }
    }

    let mc_covers_all = closed_expected > 0 && mc_covered_closed == closed_expected && mc_active_count > 0;
    let cc_covers_all = candles_cover_span(input.chart_candles, cc_bar_ms, input.start, cutoff);
    let candles_cover_all = mc_covers_all || cc_covers_all;

    let coverage = if input.loading && (fp_active_count == 0 || missing_active > 0 || unknown_missing > 0) {
        ProfileCoverage::Loading
    } else if fp_active_count > 0 && missing_active == 0 && partial_active == 0 && unknown_missing == 0 {
        ProfileCoverage::RecordedTrades
    } else if fp_active_count > 0 {
        ProfileCoverage::PartialHistory
    } else if candles_cover_all {
        ProfileCoverage::EstimatedVolume
    } else {
        ProfileCoverage::NoData
    };

    if matches!(coverage, ProfileCoverage::Loading | ProfileCoverage::NoData) {
        return VolumeDeltaProfile::empty(coverage);
    }

    let show_delta = fp_active_count > 0
        && matches!(coverage, ProfileCoverage::RecordedTrades | ProfileCoverage::PartialHistory);

    // Determine price range [lo, hi] from candles in the window and footprint levels.
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    if !mc_slice.is_empty() {
        for c in mc_slice {
            lo = lo.min(c.low);
            hi = hi.max(c.high);
        }
    } else {
        for c in cc_slice {
            lo = lo.min(c.low);
            hi = hi.max(c.high);
        }
    }
    if show_delta || coverage == ProfileCoverage::PartialHistory {
        for m in fp_slice {
            for &(price, buy, sell) in &m.levels {
                if buy + sell > 0.0 {
                    lo = lo.min(price);
                    hi = hi.max(price);
                }
            }
        }
    }
    if !lo.is_finite() || !hi.is_finite() {
        return VolumeDeltaProfile::empty(ProfileCoverage::NoData);
    }
    let min_step = if input.source_grid > 0.0 {
        input.source_grid
    } else {
        input.tick.max(1e-9)
    };
    if !(hi > lo) {
        hi = lo + min_step;
    }

    let (lo_aligned, step) = if input.by_ticks {
        let raw = (input.tick.max(1e-9) * f64::from(input.rows.max(1))).max(min_step);
        let step = raw.max((hi - lo) / MAX_PROFILE_ROWS as f64);
        ((lo / step).floor() * step, step)
    } else if input.rows == 0 {
        let raw = ((hi - lo) / AUTO_PROFILE_ROWS).max(min_step);
        let step = nice_tick_step(raw, min_step).max((hi - lo) / MAX_PROFILE_ROWS as f64);
        ((lo / step).floor() * step, step)
    } else {
        let target = f64::from(input.rows.clamp(1, MAX_PROFILE_ROWS as u32));
        let raw = ((hi - lo) / target).max(min_step);
        let step = raw.max((hi - lo) / MAX_PROFILE_ROWS as f64);
        let base = if (step - min_step).abs() <= 1e-12 { (lo / step).floor() * step } else { lo };
        (base, step)
    };

    let num_rows = (((hi - lo_aligned) / step).ceil() as usize).clamp(1, MAX_PROFILE_ROWS);
    let mut buy = vec![0.0f64; num_rows];
    let mut sell = vec![0.0f64; num_rows];

    let bucket_of = |price: f64| -> usize {
        (((price - lo_aligned) / step + 1e-9).floor().max(0.0) as usize).min(num_rows - 1)
    };

    match coverage {
        ProfileCoverage::RecordedTrades => {
            for fp in fp_slice {
                for &(price, b, s) in &fp.levels {
                    let r = bucket_of(price);
                    if b > 0.0 {
                        buy[r] += b;
                    }
                    if s > 0.0 {
                        sell[r] += s;
                    }
                }
            }
        }
        ProfileCoverage::PartialHistory => {
            if mc_covers_all {
                let mut m = expected_start;
                while m < expected_end {
                    let fp = fp_slice.binary_search_by_key(&m, |x| x.at).ok().map(|i| &fp_slice[i]);
                    let mc = mc_slice.binary_search_by_key(&m, |c| c.open_time).ok().map(|i| &mc_slice[i]);
                    match (fp, mc) {
                        (Some(f), Some(c)) => {
                            for &(price, b, s) in &f.levels {
                                let r = bucket_of(price);
                                buy[r] += b;
                                sell[r] += s;
                            }
                            // Candle volume not explained by recorded trades is only
                            // added as balanced volume, so it cannot invent delta.
                            let residual = (c.volume - f.total_volume()).max(0.0);
                            if residual > 0.0 {
                                let low = c.low.max(lo_aligned);
                                let high = c.high.min(lo_aligned + num_rows as f64 * step);
                                spread(&mut buy, low, high, residual / 2.0, lo_aligned, step);
                                spread(&mut sell, low, high, residual / 2.0, lo_aligned, step);
                            }
                        }
                        (None, Some(c)) if c.volume > 0.0 => {
                            let low = c.low.max(lo_aligned);
                            let high = c.high.min(lo_aligned + num_rows as f64 * step);
                            spread(&mut buy, low, high, c.volume / 2.0, lo_aligned, step);
                            spread(&mut sell, low, high, c.volume / 2.0, lo_aligned, step);
                        }
                        (Some(f), None) => {
                            for &(price, b, s) in &f.levels {
                                let r = bucket_of(price);
                                buy[r] += b;
                                sell[r] += s;
                            }
                        }
                        _ => {}
                    }
                    m += MINUTE;
                }
            } else if cc_covers_all {
                // Keep recorded buy/sell flow even when only chart candles are
                // available to fill volume gaps. Estimated remainder is balanced.
                for fp in fp_slice {
                    for &(price, b, s) in &fp.levels {
                        let r = bucket_of(price);
                        buy[r] += b;
                        sell[r] += s;
                    }
                }
                for c in cc_slice {
                    let overlap_start = c.open_time.max(input.start);
                    let overlap_end = (c.open_time + cc_bar_ms).min(cutoff);
                    let share = (overlap_end - overlap_start).max(0) as f64 / cc_bar_ms as f64;
                    let volume = c.volume * share;
                    let recorded = slice_minutes(fp_slice, overlap_start, overlap_end)
                        .iter()
                        .map(MinuteFootprint::total_volume)
                        .sum::<f64>();
                    let residual = (volume - recorded).max(0.0);
                    if residual > 0.0 {
                        let low = c.low.max(lo_aligned);
                        let high = c.high.min(lo_aligned + num_rows as f64 * step);
                        spread(&mut buy, low, high, residual / 2.0, lo_aligned, step);
                        spread(&mut sell, low, high, residual / 2.0, lo_aligned, step);
                    }
                }
            } else {
                for fp in fp_slice {
                    for &(price, b, s) in &fp.levels {
                        let r = bucket_of(price);
                        buy[r] += b;
                        sell[r] += s;
                    }
                }
            }
        }
        ProfileCoverage::EstimatedVolume => {
            let source = if mc_covers_all { mc_slice } else { cc_slice };
            for c in source {
                let bar_ms = if mc_covers_all { MINUTE } else { cc_bar_ms };
                let overlap_start = c.open_time.max(input.start);
                let overlap_end = (c.open_time + bar_ms).min(cutoff);
                let share = (overlap_end - overlap_start).max(0) as f64 / bar_ms as f64;
                let volume = c.volume * share;
                if volume > 0.0 {
                    spread(&mut buy, c.low.max(lo_aligned), c.high.min(lo_aligned + num_rows as f64 * step), volume, lo_aligned, step);
                }
            }
        }
        ProfileCoverage::Loading | ProfileCoverage::NoData => {}
    }

    let totals: Vec<f64> = buy.iter().zip(&sell).map(|(b, s)| b + s).collect();
    let total_volume: f64 = totals.iter().sum();
    if !(total_volume > 0.0) {
        return VolumeDeltaProfile::empty(ProfileCoverage::NoData);
    }

    let poc = arg_max(&totals);
    let va = value_area(&totals, poc, input.value_area_pct);
    let total_delta = if show_delta {
        buy.iter().zip(&sell).map(|(b, s)| b - s).sum()
    } else {
        0.0
    };
    let rows = (0..num_rows)
        .map(|r| VolumeDeltaRow {
            low: lo_aligned + r as f64 * step,
            high: lo_aligned + (r + 1) as f64 * step,
            buy: buy[r],
            sell: sell[r],
        })
        .collect();

    VolumeDeltaProfile {
        low: lo_aligned,
        step,
        rows,
        poc,
        va,
        poc_price: lo_aligned + (poc as f64 + 0.5) * step,
        vah: lo_aligned + (va.1 + 1) as f64 * step,
        val: lo_aligned + va.0 as f64 * step,
        coverage,
        show_delta,
        total_volume,
        total_delta,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::{DAY, HOUR};

    fn session(bars: &[(f64, f64, f64)], start: i64) -> Vec<Candle> {
        bars.iter()
            .enumerate()
            .map(|(i, &(low, high, volume))| Candle {
                open_time: start + i as i64 * HOUR,
                open: low,
                high,
                low,
                close: high,
                volume,
                quote_volume: None,
                taker_buy: None,
            })
            .collect()
    }

    fn humped(center: f64, bars: usize, start: i64) -> Vec<Candle> {
        let rows: Vec<_> = (0..bars)
            .map(|i| {
                let offset = i as f64 - bars as f64 / 2.0;
                let low = center + offset * 0.5;
                (low, low + 0.5, 1000.0 * (-(offset * offset) / 8.0).exp())
            })
            .collect();
        session(&rows, start)
    }

    #[test]
    fn empty_and_flat_sessions() {
        assert!(session_profile(&[], 0, &ProfileOptions::default()).is_none());
        let p = session_profile(&session(&[(100.0, 100.0, 500.0), (100.0, 100.0, 500.0)], 0), 0, &ProfileOptions::default()).unwrap();
        assert_eq!((p.poc, p.vah, p.val, p.bucket_size), (100.0, 100.0, 100.0, 0.0));
    }

    #[test]
    fn poc_sits_on_the_hump_inside_the_value_area() {
        let p = session_profile(&humped(100.0, 24, 0), 0, &ProfileOptions::default()).unwrap();
        assert!((p.poc - 100.0).abs() <= p.bucket_size * 2.0);
        assert!(p.val <= p.poc && p.poc <= p.vah);
        assert!(p.val >= p.low && p.vah <= p.high);
        let total: f64 = p.buckets.iter().sum();
        let inside: f64 = p
            .buckets
            .iter()
            .enumerate()
            .filter(|(k, _)| {
                let mid = p.low + (*k as f64 + 0.5) * p.bucket_size;
                mid >= p.val && mid <= p.vah
            })
            .map(|(_, b)| b)
            .sum();
        let share = inside / total;
        assert!((0.7..0.92).contains(&share), "share {share}");
    }

    #[test]
    fn wider_pct_is_wider_and_bases_differ() {
        let candles = humped(100.0, 24, 0);
        let narrow = session_profile(&candles, 0, &ProfileOptions { value_area_pct: 0.5, ..Default::default() }).unwrap();
        let wide = session_profile(&candles, 0, &ProfileOptions { value_area_pct: 0.9, ..Default::default() }).unwrap();
        assert!(wide.vah - wide.val > narrow.vah - narrow.val);

        let candles = session(&[(100.0, 101.0, 10.0), (100.0, 101.0, 10.0), (100.0, 101.0, 10.0), (110.0, 111.0, 5000.0), (110.0, 111.0, 5000.0), (110.0, 111.0, 5000.0)], 0);
        let by_volume = session_profile(&candles, 0, &ProfileOptions::default()).unwrap();
        let by_tpo = session_profile(&candles, 0, &ProfileOptions { basis: ProfileBasis::Tpo, ..Default::default() }).unwrap();
        assert!(by_volume.poc > 105.0 && by_tpo.poc < 105.0);

        let p = session_profile(&session(&[(100.0, 200.0, 1000.0)], 0), 0, &ProfileOptions { bins: 10, ..Default::default() }).unwrap();
        assert!(p.buckets.iter().filter(|b| **b > 0.0).count() >= 9);
    }

    #[test]
    fn sessions_group_and_thin_ones_drop() {
        let mut candles = humped(100.0, 24, 0);
        candles.extend(humped(110.0, 24, DAY));
        let profiles = profile_by_session(&candles, ChartTimeframe::D1, &ProfileOptions::default(), 5);
        assert_eq!(profiles.len(), 2);
        assert!(profiles[1].0 == DAY && profiles[1].1.poc > profiles[0].1.poc);

        let mut candles = humped(100.0, 24, 0);
        candles.extend(humped(110.0, 2, DAY));
        let profiles = profile_by_session(&candles, ChartTimeframe::D1, &ProfileOptions::default(), 5);
        assert_eq!(profiles.iter().map(|p| p.0).collect::<Vec<_>>(), [0]);
    }

    #[test]
    fn back_one_is_the_prior_closed_session() {
        let mid_day2 = 2 * DAY + 13 * HOUR;
        assert_eq!(session_start_back(mid_day2, ChartTimeframe::D1, 1), DAY);
        assert_eq!(session_start_back(mid_day2, ChartTimeframe::D1, 2), 0);
        let first_monday = 4 * DAY;
        assert_eq!(session_start_back(first_monday + 3 * DAY, ChartTimeframe::W1, 1), first_monday - 7 * DAY);
    }

    fn mc(at: i64, low: f64, high: f64, volume: f64) -> Candle {
        Candle {
            open_time: at,
            open: low,
            high,
            low,
            close: high,
            volume,
            quote_volume: None,
            taker_buy: None,
        }
    }

    #[test]
    fn volume_delta_profile_accumulates_exact_sums_negative_zero_delta_and_half_open_bounds() {
        let t0 = 1_700_000_000_000i64;
        let t0 = t0 - t0.rem_euclid(MINUTE);
        let minutes = vec![
            MinuteFootprint { at: t0 - MINUTE, levels: vec![(100.0, 99.0, 0.0)] },
            MinuteFootprint { at: t0, levels: vec![(100.0, 7.0, 3.0), (100.1, 2.0, 5.0)] },
            MinuteFootprint { at: t0 + MINUTE, levels: vec![(100.0, 4.0, 4.0), (100.2, 1.0, 6.0)] },
            MinuteFootprint { at: t0 + 2 * MINUTE, levels: vec![(100.0, 50.0, 0.0)] },
        ];
        let mcs = vec![
            mc(t0, 100.0, 100.2, 17.0),
            mc(t0 + MINUTE, 100.0, 100.2, 15.0),
        ];
        let p = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + 2 * MINUTE, // exclusive: excludes t0 + 2 * MINUTE
            settled_at: t0 + 5 * MINUTE,
            loading: false,
            source_grid: 0.1,
            tick: 0.1,
            by_ticks: true,
            rows: 1,
            value_area_pct: 0.7,
            minutes: &minutes,
            minute_candles: &mcs,
            chart_candles: &[],
            chart_bar_ms: MINUTE,
        });
        assert_eq!(p.coverage, ProfileCoverage::RecordedTrades);
        assert!(p.show_delta);
        assert_eq!(p.rows.len(), 3);
        // Row 100.0: buy 7+4=11, sell 3+4=7 -> total 18, delta +4
        assert!((p.rows[0].total() - 18.0).abs() < 1e-9);
        assert!((p.rows[0].delta() - 4.0).abs() < 1e-9);
        // Row 100.1: buy 2, sell 5 -> total 7, delta -3
        assert!((p.rows[1].total() - 7.0).abs() < 1e-9);
        assert!((p.rows[1].delta() - (-3.0)).abs() < 1e-9);
        // Row 100.2: buy 1, sell 6 -> total 7, delta -5
        assert!((p.rows[2].total() - 7.0).abs() < 1e-9);
        assert!((p.rows[2].delta() - (-5.0)).abs() < 1e-9);
        assert_eq!(p.poc, 0);
        assert!((p.total_volume - 32.0).abs() < 1e-9);
        assert!((p.total_delta - (-4.0)).abs() < 1e-9);

        let replay = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + 2 * MINUTE,
            settled_at: t0 + MINUTE,
            loading: false,
            source_grid: 0.1,
            tick: 0.1,
            by_ticks: true,
            rows: 1,
            value_area_pct: 0.7,
            minutes: &minutes,
            minute_candles: &mcs,
            chart_candles: &[],
            chart_bar_ms: MINUTE,
        });
        assert!((replay.total_volume - 17.0).abs() < 1e-9, "a replay includes only the minute before its cursor");
    }

    #[test]
    fn volume_delta_profile_distinguishes_zero_volume_missing_partial_and_estimated() {
        let t0 = 1_700_000_000_000i64;
        let t0 = t0 - t0.rem_euclid(MINUTE);
        let fp = vec![MinuteFootprint { at: t0, levels: vec![(100.0, 5.0, 2.0)] }];

        // Missing minute with demonstrated zero volume -> still RecordedTrades!
        let mcs_zero = vec![mc(t0, 100.0, 100.1, 7.0), mc(t0 + MINUTE, 100.0, 100.0, 0.0)];
        let complete = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + 2 * MINUTE,
            settled_at: t0 + 3 * MINUTE,
            loading: false,
            source_grid: 0.1,
            tick: 0.1,
            by_ticks: true,
            rows: 1,
            value_area_pct: 0.7,
            minutes: &fp,
            minute_candles: &mcs_zero,
            chart_candles: &[],
            chart_bar_ms: MINUTE,
        });
        assert_eq!(complete.coverage, ProfileCoverage::RecordedTrades);
        assert!(complete.show_delta);

        // A forming minute has not been flushed to the footprint endpoint yet.
        // Its absence must not hide recorded delta from completed minutes.
        let forming = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + 2 * MINUTE,
            settled_at: t0 + MINUTE + 30_000,
            loading: false,
            source_grid: 0.1,
            tick: 0.1,
            by_ticks: true,
            rows: 1,
            value_area_pct: 0.7,
            minutes: &fp,
            minute_candles: &[mc(t0, 100.0, 100.1, 7.0), mc(t0 + MINUTE, 100.0, 100.2, 10.0)],
            chart_candles: &[],
            chart_bar_ms: MINUTE,
        });
        assert_eq!(forming.coverage, ProfileCoverage::RecordedTrades);
        assert!(forming.show_delta);
        assert!((forming.total_volume - 7.0).abs() < 1e-9, "the forming minute is not implied as recorded");

        // Missing minute with non-zero candle volume -> partial history, but recorded delta remains visible.
        let mcs_active = vec![mc(t0, 100.0, 100.1, 7.0), mc(t0 + MINUTE, 100.0, 100.2, 10.0)];
        let partial = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + 2 * MINUTE,
            settled_at: t0 + 3 * MINUTE,
            loading: false,
            source_grid: 0.1,
            tick: 0.1,
            by_ticks: true,
            rows: 1,
            value_area_pct: 0.7,
            minutes: &fp,
            minute_candles: &mcs_active,
            chart_candles: &[],
            chart_bar_ms: MINUTE,
        });
        assert_eq!(partial.coverage, ProfileCoverage::PartialHistory);
        assert!(partial.show_delta);
        assert!((partial.total_volume - 17.0).abs() < 1e-9);
        assert!((partial.total_delta - 3.0).abs() < 1e-9, "estimated volume must add no delta");

        // Partial bucket -> estimate the missing volume without changing recorded delta.
        let mcs_partial_bucket = vec![mc(t0, 100.0, 100.1, 20.0)];
        let partial_bucket = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + MINUTE,
            settled_at: t0 + 2 * MINUTE,
            loading: false,
            source_grid: 0.1,
            tick: 0.1,
            by_ticks: true,
            rows: 1,
            value_area_pct: 0.7,
            minutes: &fp,
            minute_candles: &mcs_partial_bucket,
            chart_candles: &[],
            chart_bar_ms: MINUTE,
        });
        assert_eq!(partial_bucket.coverage, ProfileCoverage::PartialHistory);
        assert!(partial_bucket.show_delta);
        assert!((partial_bucket.total_volume - 20.0).abs() < 1e-9);
        assert!((partial_bucket.total_delta - 3.0).abs() < 1e-9);

        // Chart-candle fallback must also keep recorded delta and balance its estimate.
        let chart_fallback = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + 5 * MINUTE,
            settled_at: t0 + 4 * MINUTE,
            loading: false,
            source_grid: 0.1,
            tick: 0.1,
            by_ticks: true,
            rows: 1,
            value_area_pct: 0.7,
            minutes: &fp,
            minute_candles: &[],
            chart_candles: &[mc(t0, 100.0, 100.1, 30.0)],
            chart_bar_ms: 5 * MINUTE,
        });
        assert_eq!(chart_fallback.coverage, ProfileCoverage::PartialHistory);
        assert!(chart_fallback.show_delta);
        assert!((chart_fallback.total_volume - 24.0).abs() < 1e-9);
        assert!((chart_fallback.total_delta - 3.0).abs() < 1e-9);

        // No footprint, candles cover whole range -> EstimatedVolume, delta hidden.
        let estimated = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + 2 * MINUTE,
            settled_at: t0 + 3 * MINUTE,
            loading: false,
            source_grid: 0.1,
            tick: 0.1,
            by_ticks: true,
            rows: 1,
            value_area_pct: 0.7,
            minutes: &[],
            minute_candles: &mcs_active,
            chart_candles: &[],
            chart_bar_ms: MINUTE,
        });
        assert_eq!(estimated.coverage, ProfileCoverage::EstimatedVolume);
        assert!(!estimated.show_delta);

        // Neither input covers the range -> NoData.
        let none = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + 2 * MINUTE,
            settled_at: t0 + 3 * MINUTE,
            loading: false,
            source_grid: 0.1,
            tick: 0.1,
            by_ticks: true,
            rows: 1,
            value_area_pct: 0.7,
            minutes: &[],
            minute_candles: &[],
            chart_candles: &[],
            chart_bar_ms: MINUTE,
        });
        assert_eq!(none.coverage, ProfileCoverage::NoData);
    }

    #[test]
    fn estimated_volume_prorates_chart_bars_at_session_boundaries() {
        let candles = [
            Candle { open_time: 0, open: 10.0, high: 20.0, low: 10.0, close: 15.0, volume: 100.0, quote_volume: None, taker_buy: None },
            Candle { open_time: 300_000, open: 20.0, high: 30.0, low: 20.0, close: 25.0, volume: 200.0, quote_volume: None, taker_buy: None },
        ];
        let p = build_volume_delta_profile(&ProfileWindowInput {
            start: 150_000,
            end: 450_000,
            settled_at: 450_000,
            loading: false,
            source_grid: 0.0,
            tick: 1.0,
            by_ticks: false,
            rows: 2,
            value_area_pct: 0.7,
            minutes: &[],
            minute_candles: &[],
            chart_candles: &candles,
            chart_bar_ms: 300_000,
        });
        assert_eq!(p.coverage, ProfileCoverage::EstimatedVolume);
        assert!((p.total_volume - 150.0).abs() < 1e-9, "half of each overlapping bar belongs to the selected window: {}", p.total_volume);
    }

    #[test]
    fn volume_delta_profile_guards_against_steps_finer_than_source_grid() {
        let t0 = 1_700_000_000_000i64;
        let t0 = t0 - t0.rem_euclid(MINUTE);
        let fp = vec![MinuteFootprint { at: t0, levels: vec![(100.0, 4.0, 1.0), (100.1, 3.0, 2.0)] }];
        let mcs = vec![mc(t0, 100.0, 100.1, 10.0)];
        let p = build_volume_delta_profile(&ProfileWindowInput {
            start: t0,
            end: t0 + MINUTE,
            settled_at: t0 + 2 * MINUTE,
            loading: false,
            source_grid: 0.1,
            tick: 0.01,
            by_ticks: true,
            rows: 1, // asks for 0.01, finer than 0.1 source grid
            value_area_pct: 0.7,
            minutes: &fp,
            minute_candles: &mcs,
            chart_candles: &[],
            chart_bar_ms: MINUTE,
        });
        assert!((p.step - 0.1).abs() < 1e-9);
    }
}
