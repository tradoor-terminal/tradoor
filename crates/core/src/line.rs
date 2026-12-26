//! The lowest and the highest of every run of 8, 16, 32 bars and on, of a line's values: a chart zoomed out
//! until bars share a pixel reads a run or two a column, however many bars it holds. Read bar by bar, eight
//! indicators over 75,000 bars took 13 ms of every frame.

use crate::indicators::Series;
use std::ops::Deref;

/// The shortest run, in bars; each size after it twice the one before.
const RUN: usize = 8;

/// A line's values, changed through `change` alone, so that its runs say the same.
#[derive(Clone, Debug, Default)]
pub struct Line {
    values: Series,
    /// Of each size, the lowest and highest of every whole run, in the order they come; not a number where it has
    /// no value. The values and not their bars: a column looked up among a million bars waits on the memory for each.
    runs: Vec<Vec<[f64; 2]>>,
}

impl Deref for Line {
    type Target = Series;

    fn deref(&self) -> &Series {
        &self.values
    }
}

impl From<Series> for Line {
    fn from(values: Series) -> Self {
        Self { values, runs: Vec::new() }
    }
}

impl PartialEq for Line {
    fn eq(&self, other: &Self) -> bool {
        self.values == other.values
    }
}

impl Line {
    /// The values, to change from bar `from` on: the runs that reach it are forgotten.
    pub fn change(&mut self, from: usize) -> &mut Series {
        for (n, runs) in self.runs.iter_mut().enumerate() {
            runs.truncate(from / (RUN << n));
        }
        &mut self.values
    }

    /// The runs not yet known, found: each from two of half its size. Kept apart from `reach`, for all of a line's
    /// are to be found when older bars join it, a million values for a handful of indicators.
    pub fn gather(&mut self) {
        for n in 0.. {
            let size = RUN << n;
            if size > self.values.len() {
                break;
            }
            if n == self.runs.len() {
                self.runs.push(Vec::new());
            }
            let (halves, runs) = self.runs.split_at_mut(n);
            for at in runs[0].len()..self.values.len() / size {
                let (mut lo, mut hi, mut low, mut high) = (f64::INFINITY, f64::NEG_INFINITY, 0, 0);
                for i in 0..if n == 0 { RUN } else { 4 } {
                    let v = match halves.last() {
                        Some(half) => half[at * 2 + i / 2][i % 2],
                        // Nothing without end: that times 0 is not a number.
                        None => self.values[at * RUN + i].map_or(f64::NAN, |v| v + v * 0.0),
                    };
                    if v < lo {
                        (lo, low) = (v, i);
                    }
                    if v > hi {
                        (hi, high) = (v, i);
                    }
                }
                runs[0].push(if lo > hi { [f64::NAN; 2] } else if low <= high { [lo, hi] } else { [hi, lo] });
            }
        }
    }

    /// The lowest and highest of bars `a..=b`, the one that came first first: all that shows of bars sharing
    /// a pixel. None where none has a value. Each with its bar, or where a run told it one of the run's first
    /// two. With colours (`inks`) every bar is read, and one whose colour is 0 is not drawn.
    pub fn reach(&self, inks: Option<&[u32]>, a: usize, b: usize) -> Option<[(f64, usize); 2]> {
        let (mut lo, mut hi, mut low, mut high) = (f64::INFINITY, f64::NEG_INFINITY, 0, 0);
        let mut i = a;
        while i <= b && i < self.values.len() {
            if inks.is_none()
                && b - i >= RUN - 1
                && let Some((size, ends)) = self.run_at(i, b + 1 - i)
            {
                for (at, v) in ends.into_iter().enumerate() {
                    if v < lo {
                        (lo, low) = (v, i + at);
                    }
                    if v > hi {
                        (hi, high) = (v, i + at);
                    }
                }
                i += size;
                continue;
            }
            if let Some(v) = self.values[i]
                && v.is_finite()
                && inks.is_none_or(|c| c.get(i) != Some(&0))
            {
                if v < lo {
                    (lo, low) = (v, i);
                }
                if v > hi {
                    (hi, high) = (v, i);
                }
            }
            i += 1;
        }
        let (lo, hi) = ((lo, low), (hi, high));
        (lo.0 <= hi.0).then_some(if low <= high { [lo, hi] } else { [hi, lo] })
    }

    /// The lowest and highest of every run of `size` bars, for `column`; none where they are not known.
    pub fn runs(&self, size: usize) -> &[[f64; 2]] {
        size.ilog2().checked_sub(RUN.ilog2()).and_then(|n| self.runs.get(n as usize)).map_or(&[], Vec::as_slice)
    }

    /// `reach` without its bars: read off `runs`, of `size` bars each, where the column is one or two whole ones. There
    /// are thousands to every line of a frame.
    pub fn column(&self, runs: &[[f64; 2]], size: usize, a: usize, b: usize) -> Option<[f64; 2]> {
        if a == b {
            return self.values.get(a).copied().flatten().filter(|v| v.is_finite()).map(|v| [v, v]);
        }
        let (first, past) = (a / size, (b + 1) / size);
        if (a | (b + 1)) % size != 0 || past > runs.len() || past - first > 2 {
            return self.reach(None, a, b).map(|[one, two]| [one.0, two.0]);
        }
        let (one, two) = (runs[first], runs[past - 1]);
        // Neither run has a value where its first is not a number.
        if two[0].is_nan() || one[0].is_nan() {
            let known = if one[0].is_nan() { two } else { one };
            return (!known[0].is_nan()).then_some(known);
        }
        let ends = |r: [f64; 2]| if r[0] <= r[1] { (r[0], r[1]) } else { (r[1], r[0]) };
        let ((lo, hi), (low, high)) = (ends(one), ends(two));
        Some(match (low < lo, high > hi) {
            (false, false) => one,
            (true, true) => two,
            (true, false) => [hi, low],
            (false, true) => [lo, high],
        })
    }

    /// The longest run known that starts at bar `i` and is no longer than `room`, 8 bars or more, after its size.
    fn run_at(&self, i: usize, room: usize) -> Option<(usize, [f64; 2])> {
        // Runs start where their size divides the bar: so many of its last bits are 0. Worked out, not looked for:
        // several to every pixel of every line.
        let n = (room.ilog2().min(i.trailing_zeros()) as usize).checked_sub(3)?.min(self.runs.len().checked_sub(1)?);
        // As a price moves the last bars their runs are not known, on a chart zoomed in since.
        Some((RUN << n, *self.runs[n].get(i >> (n + 3))?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As `reach`, a bar at a time.
    fn plain(v: &[Option<f64>], inks: Option<&[u32]>, a: usize, b: usize) -> Option<[(f64, usize); 2]> {
        let seen: Vec<(f64, usize)> = (a..=b.min(v.len().max(1) - 1)).filter_map(|i| v.get(i).copied().flatten().filter(|x| x.is_finite() && inks.is_none_or(|c| c[i] != 0)).map(|x| (x, i))).collect();
        let lo = seen.iter().copied().reduce(|m, x| if x.0 < m.0 { x } else { m })?;
        let hi = seen.iter().copied().reduce(|m, x| if x.0 > m.0 { x } else { m })?;
        Some(if lo.1 <= hi.1 { [lo, hi] } else { [hi, lo] })
    }

    fn random(seed: &mut u64) -> usize {
        *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (*seed >> 33) as usize
    }

    #[test]
    fn runs_say_what_every_bar_says_however_the_line_changes() {
        let mut seed = 7;
        for n in [0, 1, 7, 8, 9, 40, 1000, 3001] {
            // Few different values, so that the lowest comes more than once; some bars without one, some not finite.
            let value = |seed: &mut u64| match random(seed) % 9 {
                0 => None,
                1 => Some(f64::NAN),
                _ => Some((random(seed) % 50) as f64),
            };
            let mut line = Line::from((0..n).map(|_| value(&mut seed)).collect::<Series>());
            for round in 0..40 {
                if round % 3 > 0 {
                    line.gather();
                }
                let inks: Vec<u32> = (0..line.len()).map(|_| (random(&mut seed) % 4) as u32).collect();
                for _ in 0..60 {
                    let a = random(&mut seed) % (line.len() + 2);
                    let b = a + random(&mut seed) % [3, 70, 4000][round % 3];
                    let values = |r: Option<[(f64, usize); 2]>| r.map(|r| r.map(|v| v.0));
                    let found = line.reach(None, a, b);
                    assert_eq!(values(found), values(plain(&line, None, a, b)), "{a}..={b} of {}", line.len());
                    assert!(found.is_none_or(|r| r.iter().all(|v| v.1 >= a && v.1 <= b)), "{found:?} in {a}..={b}");
                    // As a chart asks: whole runs of a size, one, two or more, or whatever bars there are.
                    let size = 1 << (random(&mut seed) % 9);
                    let (from, to) = (a - a % size, a - a % size + size * (1 + random(&mut seed) % 3) - 1);
                    for (a, b) in [(from, to), (a, b), (from, b), (a, a)] {
                        assert_eq!(line.column(line.runs(size), size, a, b), values(plain(&line, None, a, b)), "{a}..={b} of {} by {size}", line.len());
                    }
                    assert_eq!(line.reach(Some(&inks), a, b.min(line.len().max(1) - 1)), plain(&line, Some(&inks), a, b.min(line.len().max(1) - 1)), "in colours, {a}..={b}");
                }
                // A few of the last bars worked out again, some bars more or fewer.
                let from = line.len().saturating_sub(random(&mut seed) % 30);
                let more = random(&mut seed) % 40;
                let new: Series = (0..more).map(|_| value(&mut seed)).collect();
                let values = line.change(from);
                values.truncate(from);
                values.extend(new);
            }
        }
    }

    #[test]
    fn a_run_holds_the_ends_of_its_bars_whatever_they_are() {
        let mut seed = 11;
        let odd = [None, Some(f64::NAN), Some(f64::INFINITY), Some(f64::NEG_INFINITY)];
        let mut line: Line = (0..2_050).map(|_| if random(&mut seed) % 4 == 0 { odd[random(&mut seed) % 4] } else { Some(random(&mut seed) as f64 % 50.0 - 25.0) }).collect::<Series>().into();
        line.change(0)[64..200].fill(None);
        line.gather();
        for (n, runs) in line.runs.iter().enumerate() {
            let size = RUN << n;
            assert_eq!(runs.len(), 2_050 / size);
            for (at, ends) in runs.iter().enumerate() {
                match plain(&line, None, at * size, at * size + size - 1) {
                    Some(true_ends) => assert_eq!(*ends, true_ends.map(|v| v.0), "run {at} of {size}"),
                    None => assert!(ends.iter().all(|v| v.is_nan()), "run {at} of {size}"),
                }
            }
        }
    }

    #[test]
    fn a_column_of_one_run_reads_nothing_else() {
        let mut line = Line::from((0..4096).map(|i| Some(f64::from(i % 97))).collect::<Series>());
        line.gather();
        for k in [8, 16, 32, 256, 1024] {
            for a in (0..4096 - k).step_by(k) {
                assert_eq!(line.run_at(a, k).unwrap().0, k, "a run of {k} at {a}");
            }
        }
    }
}
