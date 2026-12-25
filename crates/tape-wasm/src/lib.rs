//! Ticks and ranges cut from the server's tape of trades (bins/server/src/tape.rs) in the
//! browser's seconds worker (web/src/engine/seconds-worker.ts), by the rules of
//! web/src/lib/tape-cut.ts: the same bars, to the last digit.
//!
//! A tick chart opens on the market's last day of trades, millions of them on a busy one. Read
//! one by one in the worker, each closed bar a small array of its own, that took a second or
//! more and as much again to hand the bars on; here they are read into seven columns.
//!
//! Like the footprint module, it imports nothing: bytes in, numbers out.
//!
//! ```text
//! tp_start(ranges, count, step, scale, max)   cut anew: a bar every `count` trades, or (ranges = 1)
//!                                             each `count` steps of `step`, a price in steps written
//!                                             back as steps / `scale`; the newest `max` bars kept
//! tp_alloc(len) -> ptr                        room for an hour's bytes, then
//! tp_add(ptr, len, start) -> ok               cut its trades; 0 where it is not the tape or is cut
//!                                             short, the trades before that cut all the same
//! tp_trades(ptr, count)                       or trades as numbers, four each: time, price, qty, buy
//! tp_free(ptr, len)
//! tp_closed() -> n                            the bars closed, the newest `max` of them, then
//! tp_column(k) -> ptr                         each column of n: time, open, high, low, close, volume, buy
//! tp_state() -> ptr                           ten numbers: the forming bar (its time NaN for none), the
//!                                             trades in it, the newest closed bar's time, the last trade's
//! tp_clear()                                  let the bars go
//! ```
use std::cell::RefCell;

/// The tape's file, before the gzip: `TDT1`, the price's and the size's decimals, then varints.
const MAGIC: &[u8; 4] = b"TDT1";
/// Powers of ten written exactly as doubles: as many decimals as a file may name.
const POW10: [f64; 23] = [1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22];

/// `[time, open, high, low, close, volume, buy]`, as the worker's `SecondBar`.
type Bar = [f64; 7];

/// One chart's cut: its rules, the bars closed and the one forming.
pub struct Cut {
    ranges: bool,
    count: f64,
    step: f64,
    scale: f64,
    max: usize,
    cols: [Vec<f64>; 7],
    bar: Option<Bar>,
    trades: f64,
    /// The newest closed bar's time: the next opens a millisecond on at least.
    last: f64,
    /// The last trade read off the tape.
    until: f64,
    /// A range bar's high and low in whole steps: what its prices round back to, kept so a
    /// trade rounds its own price alone.
    span: (f64, f64),
}

impl Cut {
    pub fn new(ranges: bool, count: f64, step: f64, scale: f64, max: usize) -> Self {
        Cut { ranges, count, step, scale, max, cols: Default::default(), bar: None, trades: 0.0, last: f64::NEG_INFINITY, until: f64::NEG_INFINITY, span: (0.0, 0.0) }
    }

    /// An hour's file of the tape, starting at `start`: false where it is not one or is cut short.
    /// Every whole trade before the cut is cut, as the worker's reader hands each on as it goes.
    pub fn add(&mut self, raw: &[u8], start: f64) -> bool {
        if raw.len() < 6 || &raw[..4] != MAGIC {
            return false;
        }
        let (Some(&ps), Some(&qs)) = (POW10.get(raw[4] as usize), POW10.get(raw[5] as usize)) else {
            return false;
        };
        let mut at = 6;
        let (mut time, mut price) = (start, 0.0);
        while at < raw.len() {
            let (Some(dt), Some(dp), Some(q)) = (varint(raw, &mut at), varint(raw, &mut at), varint(raw, &mut at)) else {
                return false;
            };
            time += zigzag(dt);
            price += zigzag(dp);
            self.trade(time, price / ps, (q / 2) as f64 / qs, q % 2 == 1);
            self.until = time;
        }
        true
    }

    /// One trade, as the worker's `Ticks` or `Ranges` cuts it (lib/tape-cut.ts).
    pub fn trade(&mut self, time: f64, price: f64, qty: f64, buy: bool) {
        if self.ranges {
            // Counted in whole steps, so a range is exact however the price is written.
            let at = (price / self.step).round();
            let p = at / self.scale;
            // The bar's high and low are prices made so, `steps / scale`, which divided by the
            // step round back to those steps: so this is the worker's test of them.
            let (hi, lo) = self.span;
            if self.bar.is_some() && hi.max(at) - lo.min(at) > self.count {
                self.close();
            }
            self.span = if self.bar.is_some() { (hi.max(at), lo.min(at)) } else { (at, at) };
            let b = self.open(time, p);
            add(b, p, qty, buy);
        } else {
            let b = self.open(time, price);
            add(b, price, qty, buy);
            self.trades += 1.0;
            if self.trades >= self.count {
                self.trades = 0.0;
                self.close();
            }
        }
    }

    /// The forming bar, opened at this trade where there is none: a millisecond past the last at least.
    fn open(&mut self, time: f64, price: f64) -> &mut Bar {
        let last = self.last;
        self.bar.get_or_insert_with(|| [time.max(last + 1.0), price, price, price, price, 0.0, 0.0])
    }

    fn close(&mut self) {
        let Some(b) = self.bar.take() else { return };
        self.last = b[0];
        for (col, v) in self.cols.iter_mut().zip(b) {
            col.push(v);
        }
        // A day of ones (1T) is millions of bars: only the newest are kept.
        if self.cols[0].len() > 2 * self.max {
            self.keep(self.max);
        }
    }

    fn keep(&mut self, n: usize) {
        for col in &mut self.cols {
            let drop = col.len().saturating_sub(n);
            col.drain(..drop);
        }
    }

    /// How many bars are closed, the newest `max` of them kept.
    pub fn closed(&mut self) -> usize {
        self.keep(self.max);
        self.cols[0].len()
    }

    /// The forming bar (time NaN for none), the trades in it, the newest closed bar's time, the last trade's.
    pub fn state(&self) -> [f64; 10] {
        let b = self.bar.unwrap_or([f64::NAN; 7]);
        [b[0], b[1], b[2], b[3], b[4], b[5], b[6], self.trades, self.last, self.until]
    }
}

fn add(b: &mut Bar, price: f64, qty: f64, buy: bool) {
    if price > b[2] {
        b[2] = price;
    }
    if price < b[3] {
        b[3] = price;
    }
    b[4] = price;
    b[5] += qty;
    if buy {
        b[6] += qty;
    }
}

fn varint(raw: &[u8], at: &mut usize) -> Option<u64> {
    let (mut out, mut shift) = (0u64, 0u32);
    loop {
        let b = *raw.get(*at)?;
        *at += 1;
        if shift < 64 {
            out |= u64::from(b & 0x7f) << shift;
        }
        if b < 0x80 {
            return Some(out);
        }
        shift += 7;
    }
}

fn zigzag(n: u64) -> f64 {
    if n % 2 == 1 { -((n / 2) as f64) - 1.0 } else { (n / 2) as f64 }
}

thread_local! {
    static CUT: RefCell<Option<Cut>> = const { RefCell::new(None) };
    static STATE: RefCell<[f64; 10]> = const { RefCell::new([0.0; 10]) };
}

#[unsafe(no_mangle)]
pub extern "C" fn tp_start(ranges: u32, count: f64, step: f64, scale: f64, max: f64) {
    CUT.with_borrow_mut(|c| *c = Some(Cut::new(ranges != 0, count, step, scale, max as usize)));
}

#[unsafe(no_mangle)]
pub extern "C" fn tp_clear() {
    CUT.with_borrow_mut(|c| *c = None);
}

/// Room for `len` bytes, aligned for numbers too.
#[unsafe(no_mangle)]
pub extern "C" fn tp_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<f64>::with_capacity(len.div_ceil(8).max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p.cast()
}

/// # Safety
/// `ptr` and `len` are as `tp_alloc` gave and was asked.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tp_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(unsafe { Vec::<f64>::from_raw_parts(ptr.cast(), 0, len.div_ceil(8).max(1)) });
    }
}

/// # Safety
/// `ptr` holds `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tp_add(ptr: *const u8, len: usize, start: f64) -> i32 {
    let raw = unsafe { std::slice::from_raw_parts(ptr, len) };
    CUT.with_borrow_mut(|c| c.as_mut().map_or(0, |c| i32::from(c.add(raw, start))))
}

/// # Safety
/// `ptr` holds `count` numbers, four a trade.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tp_trades(ptr: *const f64, count: usize) {
    let f = unsafe { std::slice::from_raw_parts(ptr, count) };
    CUT.with_borrow_mut(|c| {
        if let Some(c) = c.as_mut() {
            for t in f.chunks_exact(4) {
                c.trade(t[0], t[1], t[2], t[3] != 0.0);
            }
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn tp_closed() -> usize {
    CUT.with_borrow_mut(|c| c.as_mut().map_or(0, Cut::closed))
}

#[unsafe(no_mangle)]
pub extern "C" fn tp_column(k: usize) -> *const f64 {
    CUT.with_borrow(|c| c.as_ref().and_then(|c| c.cols.get(k)).map_or(std::ptr::null(), |col| col.as_ptr()))
}

#[unsafe(no_mangle)]
pub extern "C" fn tp_state() -> *const f64 {
    let s = CUT.with_borrow(|c| c.as_ref().map(Cut::state));
    STATE.with_borrow_mut(|out| {
        if let Some(s) = s {
            *out = s;
        }
        out.as_ptr()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An hour's file as tape.rs writes it, before the gzip.
    fn file(pd: u8, qd: u8, start: i64, trades: &[(i64, f64, f64, bool)]) -> Vec<u8> {
        let mut out = b"TDT1".to_vec();
        out.extend([pd, qd]);
        let u = |out: &mut Vec<u8>, mut n: u64| {
            while n >= 0x80 {
                out.push((n & 0x7f) as u8 | 0x80);
                n >>= 7;
            }
            out.push(n as u8);
        };
        let i = |out: &mut Vec<u8>, n: i64| u(out, if n < 0 { (-n * 2 - 1) as u64 } else { (n * 2) as u64 });
        let (mut at, mut price) = (start, 0i64);
        for &(t, p, q, buy) in trades {
            let steps = (p * POW10[pd as usize]).round() as i64;
            i(&mut out, t - at);
            i(&mut out, steps - price);
            u(&mut out, (q * POW10[qd as usize]).round() as u64 * 2 + u64::from(buy));
            (at, price) = (t, steps);
        }
        out
    }

    fn bars(c: &mut Cut) -> Vec<Bar> {
        let n = c.closed();
        (0..n).map(|i| std::array::from_fn(|k| c.cols[k][i])).collect()
    }

    #[test]
    fn ticks_close_with_their_last_trade_and_open_a_millisecond_on_at_least() {
        let mut c = Cut::new(false, 2.0, 0.0, 1.0, 100);
        let raw = file(1, 3, 1000, &[(1000, 100.5, 1.0, true), (1000, 101.0, 0.5, false), (1000, 99.5, 2.0, true), (1005, 100.0, 0.25, false), (1009, 100.2, 1.0, true)]);
        assert!(c.add(&raw, 1000.0));
        assert_eq!(bars(&mut c), vec![[1000.0, 100.5, 101.0, 100.5, 101.0, 1.5, 1.0], [1001.0, 99.5, 100.0, 99.5, 100.0, 2.25, 2.0]]);
        let s = c.state();
        assert_eq!(&s[..7], &[1009.0, 100.2, 100.2, 100.2, 100.2, 1.0, 1.0], "the third bar forming");
        assert_eq!(&s[7..], &[1.0, 1001.0, 1009.0]);
    }

    #[test]
    fn ranges_close_before_a_trade_that_would_stretch_them() {
        // Steps of 0.1, a bar each 3 of them.
        let mut c = Cut::new(true, 3.0, 0.1, 10.0, 100);
        let raw = file(2, 0, 0, &[(1, 10.0, 1.0, true), (2, 10.3, 1.0, false), (3, 10.04, 1.0, true), (4, 10.4, 2.0, true), (5, 9.0, 1.0, false)]);
        assert!(c.add(&raw, 0.0));
        // 10.04 counts as 10.0; 10.4 is four steps over 10.0: it opens the next, as 9.0 does after it.
        assert_eq!(bars(&mut c), vec![[1.0, 10.0, 10.3, 10.0, 10.0, 3.0, 2.0], [4.0, 10.4, 10.4, 10.4, 10.4, 2.0, 2.0]]);
        assert_eq!(c.state()[0], 5.0);
    }

    #[test]
    fn a_file_that_is_not_the_tape_adds_nothing_and_one_cut_short_keeps_what_came_before() {
        let mut c = Cut::new(false, 1.0, 0.0, 1.0, 100);
        assert!(!c.add(b"<html>nope</html>", 0.0));
        assert!(!c.add(b"TDT1", 0.0));
        let whole = file(0, 0, 0, &[(5, 100_000.0, 1.0, true), (6, 100_001.0, 1.0, true)]);
        assert!(!c.add(&whole[..whole.len() - 2], 0.0));
        assert_eq!(bars(&mut c).len(), 1, "the whole trade before the cut");
        assert_eq!(c.state()[9], 5.0);
    }

    #[test]
    fn only_the_newest_bars_are_kept() {
        let mut c = Cut::new(false, 1.0, 0.0, 1.0, 3);
        for t in 0..10 {
            c.trade(f64::from(t * 10), 1.0, 1.0, false);
        }
        assert_eq!(bars(&mut c).iter().map(|b| b[0]).collect::<Vec<_>>(), vec![70.0, 80.0, 90.0]);
    }

    #[test]
    fn trades_as_numbers_cut_on_from_the_file() {
        let mut c = Cut::new(false, 2.0, 0.0, 1.0, 100);
        assert!(c.add(&file(0, 0, 0, &[(1, 5.0, 1.0, true)]), 0.0));
        c.trade(2.0, 6.0, 1.0, false);
        c.trade(2.0, 7.0, 1.0, false);
        assert_eq!(bars(&mut c), vec![[1.0, 5.0, 6.0, 5.0, 6.0, 2.0, 1.0]]);
        assert_eq!(c.state()[0], 2.0, "a millisecond past 1 is 2: the trade's own time");
    }
}
