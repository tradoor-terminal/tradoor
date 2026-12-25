//! Minutes missing from inside what is stored, asked for again.
//!
//! A sync asks only for files it does not have, so a bar left out of one it
//! wrote stays out: until 2026-12-25 every Bitget market lacked the last bar of
//! each page of 200, and every BingX perpetual the first of each day. Here each
//! stored minute file is looked through for holes and the exchange asked for
//! those alone, the newest file first. A file is written, with the hours and
//! days it is in, before the next is begun: stopped anywhere, it goes on from
//! there. No bar already held is changed.

use std::time::Duration;

use tradoor_codec::{Period, TickCandles, Tier};
use tradoor_core::Interval;
use tradoor_store::{now_ms, Db};
use tradoor_venues::source::{kline_source, native_name};
use tradoor_venues::{Exchange, MarketRef};

use crate::{merged, missing_ranges, Ingest, IngestError, SyncStats, MINUTE};

/// Files in a row that may fail before the market is left for another time.
const FAILURES: usize = 3;

/// What to wait before each request, where this process's share of the exchange
/// is too fast for a run of hours. BingX says "too many" to a few in a hundred at
/// 90 a minute, far under what it publishes, and to none at 40 (2026-12-25); the
/// server reads its charts for visitors from the same address.
fn breath(exchange: Exchange) -> Duration {
    match exchange {
        Exchange::Bingx => Duration::from_secs(2),
        _ => Duration::ZERO,
    }
}

/// What was missing from a market's stored minutes, and what became of it.
#[derive(Debug, Default, Clone, PartialEq, serde::Serialize)]
pub struct Mended {
    /// Minutes stored before, and those missing between them, in so many holes.
    pub held: u64,
    pub missing: u64,
    pub holes: u64,
    /// Requests it takes to ask for them.
    pub requests: u64,
    pub filled: u64,
    /// Asked for, and the exchange has none either.
    pub not_had: u64,
    /// Left out, the answer saying otherwise than what is stored beside the hole.
    pub refused: u64,
    pub files: u32,
}

/// A stored minute file and the holes in it.
struct Torn {
    period: Period,
    holes: Vec<(i64, i64)>,
}

/// The requests for `holes`: `page` bars at most, each a hole or several near
/// each other, with the bar before and the bar after to tell the answer by.
fn windows(holes: &[(i64, i64)], page: u32) -> Vec<(i64, i64)> {
    let widest = i64::from(page) * MINUTE;
    let mut out: Vec<(i64, i64)> = Vec::new();
    for &(a, b) in holes {
        if let Some(last) = out.last_mut().filter(|w| b + MINUTE <= w.0 + widest) {
            last.1 = b + MINUTE;
            continue;
        }
        let mut from = a - MINUTE;
        while from < b {
            let to = (b + MINUTE).min(from + widest);
            out.push((from, to));
            from = to;
        }
    }
    out
}

/// Whether `got` is of the market `held` is: where both have a bar, their closes
/// are within a twentieth. Another market under a name used again, or a price
/// in other units, is not written between bars it has nothing to do with.
fn agrees(held: &TickCandles, got: &TickCandles) -> bool {
    let price = |t: &TickCandles, i: usize| t.close[i] as f64 / 10f64.powi(i32::from(t.price_scale));
    got.open_time.iter().enumerate().all(|(i, time)| {
        held.open_time.binary_search(time).is_err() || {
            let (a, b) = (price(held, held.open_time.binary_search(time).unwrap_or(0)), price(got, i));
            (a - b).abs() <= a.abs().max(b.abs()) * 0.05
        }
    })
}

impl Ingest {
    /// The holes in a market's stored minutes since `from`, oldest file first.
    fn torn(&self, market: &MarketRef, from: i64, now: i64) -> Result<(Mended, Vec<Torn>), IngestError> {
        let mut found = Mended::default();
        let mut out = Vec::new();
        let source = kline_source(market.venue);
        let page = source.as_ref().map_or(1, |s| s.page);
        // What the exchange has let go of cannot be asked for.
        let since = source.and_then(|s| s.keeps).map_or(from, |k| from.max(now - k.span(MINUTE)));
        let mut listed = false;
        for period in self.data.periods(market, Interval::M1)? {
            // A day whose month has its file is folded into it by the next sync.
            if period.end() <= since || (period.tier() == Tier::Day && self.data.exists(market, Interval::M1, period.month())) {
                listed = true;
                continue;
            }
            let Some(have) = self.data.read(market, Interval::M1, period)? else { continue };
            let Some(&first) = have.open_time.first() else { continue };
            // Before a market's very first bar there is nothing to miss.
            let lo = if listed { period.start() } else { first }.max(since);
            listed = true;
            let holes = missing_ranges(&have, lo, period.end().min(Interval::M1.align(now)));
            found.held += have.len() as u64;
            found.missing += holes.iter().map(|(a, b)| ((b - a) / MINUTE) as u64).sum::<u64>();
            found.holes += holes.len() as u64;
            found.requests += windows(&holes, page).len() as u64;
            if !holes.is_empty() {
                out.push(Torn { period, holes });
            }
        }
        Ok((found, out))
    }

    /// What `mend_market` would do, from the files alone: no exchange is asked and nothing written.
    pub fn count_missing(&self, market: &MarketRef, from: i64) -> Result<Mended, IngestError> {
        Ok(self.torn(market, from, now_ms())?.0)
    }

    /// Requests a minute this process may make for a market's minutes, where its exchange counts them.
    pub fn requests_per_minute(&self, market: &MarketRef) -> Option<f64> {
        let source = kline_source(market.venue)?;
        let request = (source.request)(market, &native_name(market.venue, &market.symbol), Interval::M1, 0, i64::from(source.page) * MINUTE, source.page)?;
        let share = tradoor_limits::requests_per_minute(request.url())?;
        Some(share.min(60.0 / breath(market.venue.exchange()).max(Duration::from_millis(1)).as_secs_f64()))
    }

    /// Asks for what is missing between a market's stored minutes since `from`,
    /// and writes what comes with the hours and days over it, a file at a time.
    pub async fn mend_market(&self, market: &MarketRef, from: i64, mut db: Option<&mut Db>) -> Result<Mended, IngestError> {
        self.fold_loose_days(market, now_ms())?;
        let (mut done, torn) = self.torn(market, from, now_ms())?;
        let page = kline_source(market.venue).map_or(1, |s| s.page);
        let mut stats = SyncStats::default();
        let mut failures: Vec<String> = Vec::new();
        let mut in_a_row = 0;
        for Torn { period, holes } in torn.iter().rev() {
            let have = self.data.read(market, Interval::M1, *period)?.unwrap_or_else(|| TickCandles::empty(Interval::M1));
            let missing: i64 = holes.iter().map(|(a, b)| (b - a) / MINUTE).sum();
            let (mut parts, mut refused) = (Vec::new(), Vec::new());
            let mut failed = false;
            for (a, b) in windows(holes, page) {
                tokio::time::sleep(breath(market.venue.exchange())).await;
                let mut answer = self.rest(market, Interval::M1, a, b, &mut stats).await;
                // Bitunix answers nothing now and then for bars it has, and here it
                // had the ones either side: asked once more.
                if matches!(answer, Ok(None)) && have.open_time.iter().any(|t| (a..b).contains(t)) {
                    answer = self.rest(market, Interval::M1, a, b, &mut stats).await;
                }
                match answer {
                    Ok(Some(got)) if !agrees(&have, &got) => {
                        tracing::warn!(%market, from = %tradoor_core::time::iso_minute(a), "the answer is not what is stored beside it: left out");
                        refused.push((a, b));
                    }
                    Ok(Some(got)) => parts.push(got),
                    Ok(None) => {}
                    Err(e) => {
                        tracing::warn!(%market, period = %period.name(), error = %e, "failed, moving on");
                        failures.push(format!("{}: {e}", period.name()));
                        failed = true;
                        break;
                    }
                }
            }
            // One page of a hole refused leaves out all of it: the middle pages of
            // a long one have nothing stored beside them to be told by.
            let (out, taken): (Vec<(i64, i64)>, Vec<(i64, i64)>) = holes.iter().partition(|h| refused.iter().any(|w: &(i64, i64)| h.0 < w.1 && h.1 > w.0));
            let got = merged(&parts)?;
            let filled: Vec<TickCandles> = taken.iter().map(|h| got.slice(h.0, h.1)).filter(|t| !t.is_empty()).collect();
            let fresh = merged(&filled)?;
            if !failed {
                let left_out = out.iter().map(|(a, b)| ((b - a) / MINUTE) as u64).sum::<u64>();
                done.refused += left_out;
                done.not_had += missing as u64 - left_out - fresh.len() as u64;
            }
            if !fresh.is_empty() {
                done.filled += fresh.len() as u64;
                done.files += 1;
                // The recorder may have folded a day into its month while this one was asked for.
                let target = if self.data.exists(market, Interval::M1, *period) { *period } else { period.month() };
                self.write_merged(market, Interval::M1, target, fresh, &[])?;
                self.settle_file(market, target, db.as_deref_mut()).await?;
            }
            tracing::info!(%market, period = %period.name(), missing, filled = done.filled, of = done.missing, "mended");
            in_a_row = if failed { in_a_row + 1 } else { 0 };
            if in_a_row == FAILURES {
                failures.push("stopped: the exchange is not answering".into());
                break;
            }
        }
        if !failures.is_empty() {
            return Err(IngestError::Periods(format!("{} of {} minutes filled; {}", done.filled, done.missing, failures.join("; "))));
        }
        Ok(done)
    }

    /// The hours and days over a minute file just written, and the manifest, which names each file by what is in it.
    async fn settle_file(&self, market: &MarketRef, period: Period, db: Option<&mut Db>) -> Result<(), IngestError> {
        let now = now_ms();
        for &base in Self::rolled_up(market) {
            self.roll_up(market, base, period.start(), Interval::D1.align(now), now, &mut SyncStats::default())?;
        }
        let manifest = self.data.write_manifest(market)?;
        if let Some(db) = db {
            db.sync_partitions(market, &manifest).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::Config;
    use tradoor_store::DataDir;
    use tradoor_venues::binance;
    use tradoor_venues::kline::to_ticks;

    const HOUR: i64 = 60 * MINUTE;

    /// What the pretend exchange says of a minute; `times` its prices are in other units by.
    fn row(t: i64, times: i64) -> String {
        let m = t / MINUTE;
        let (open, close) = ((1000 + m % 7) * times, (1000 + (m + 1) % 7) * times);
        format!(r#"[{t},"{open}.5","{}.5","{}.5","{close}.5","{}.25",{},"1",1,"0.25","1","0"]"#, open.max(close) + times, open.min(close) - times, 1 + m % 5, t + MINUTE - 1)
    }

    fn ticks(times: impl Iterator<Item = i64>) -> TickCandles {
        let rows: Vec<String> = times.map(|t| row(t, 1)).collect();
        to_ticks(Interval::M1, &binance::parse_klines(&format!("[{}]", rows.join(","))).unwrap()).unwrap().lean()
    }

    #[derive(Default)]
    struct Says {
        /// Minutes it has no bar of.
        lacks: HashSet<i64>,
        times: i64,
        /// Asked for minutes before this it refuses.
        refuses_before: i64,
        /// Its first answers that have nothing in them, whatever is asked.
        blank: usize,
        asked: Vec<(i64, i64)>,
    }

    /// An exchange that answers Binance's way, a request a connection.
    fn exchange(says: Says) -> (String, Arc<Mutex<Says>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let says = Arc::new(Mutex::new(says));
        let of = says.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines().map_while(Result::ok);
                let Some(first) = lines.next() else { continue };
                while lines.next().is_some_and(|l| !l.is_empty()) {}
                let of_query = |name: &str| first.split(['?', '&', ' ']).find_map(|kv| kv.strip_prefix(name)?.strip_prefix('=')?.parse::<i64>().ok()).unwrap();
                let (from, to) = (of_query("startTime"), of_query("endTime"));
                let mut says = of.lock().unwrap();
                says.asked.push((from, to));
                let blank = says.asked.len() <= says.blank;
                let rows: Vec<String> = (from.div_euclid(MINUTE)..=to.div_euclid(MINUTE)).map(|m| m * MINUTE).filter(|t| *t >= from && !blank && !says.lacks.contains(t)).map(|t| row(t, says.times)).collect();
                let (status, body) = if from < says.refuses_before { ("400 Bad Request", "{}".to_string()) } else { ("200 OK", format!("[{}]", rows.join(","))) };
                let _ = write!(&stream, "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            }
        });
        (url, says)
    }

    fn ingest(name: &str, url: String) -> (Ingest, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("tradoor-mend-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        (Ingest::new(DataDir::new(&dir), Config { binance_spot_rest: url, pace: Duration::ZERO, ..Config::default() }).unwrap(), dir)
    }

    fn wait<T>(f: impl Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f)
    }

    fn all(from: i64, to: i64) -> impl Iterator<Item = i64> {
        (from / MINUTE..to / MINUTE).map(|m| m * MINUTE)
    }

    #[test]
    fn every_missing_minute_is_asked_for_in_pages_that_are_not_too_wide() {
        let m = |a: i64, b: i64| (a * MINUTE, b * MINUTE);
        // One in each page of two hundred, as Bitget's were: one request each, with the bars either side.
        assert_eq!(windows(&[m(199, 200), m(399, 400)], 200), [m(198, 201), m(398, 401)]);
        // Near each other they go together; one longer than a page takes several.
        assert_eq!(windows(&[m(10, 11), m(50, 60), m(208, 210)], 200), [m(9, 61), m(207, 211)]);
        assert_eq!(windows(&[m(100, 500)], 200), [m(99, 299), m(299, 499), m(499, 501)]);
        assert_eq!(windows(&[], 200), []);
        let mut seed = 7_u64;
        let mut roll = |n: u64| {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            (seed >> 33) % n
        };
        for _ in 0..500 {
            let page = 2 + roll(300) as u32;
            let (mut holes, mut at) = (Vec::new(), 1_i64);
            for _ in 0..roll(40) {
                at += 1 + roll(400) as i64;
                let to = at + 1 + if roll(5) == 0 { roll(900) as i64 } else { 0 };
                holes.push(m(at, to));
                at = to;
            }
            let w = windows(&holes, page);
            assert!(w.iter().all(|(a, b)| a < b && b - a <= i64::from(page) * MINUTE));
            assert!(w.windows(2).all(|p| p[0].1 <= p[1].0 + MINUTE), "no page asked for twice over");
            for t in holes.iter().flat_map(|(a, b)| all(*a, *b)) {
                assert!(w.iter().any(|(a, b)| (*a..*b).contains(&t)));
            }
        }
    }

    #[test]
    fn holes_are_filled_and_no_bar_held_is_changed() {
        let market = MarketRef::parse("binance-spot:BTCUSDT").unwrap();
        let (jan, feb, day) = (Period::Month(2024, 1), Period::Month(2024, 2), Period::Day(2026, 1, 3));
        // Listed on the 5th at 07:30; no bar of an hour the exchange was down for.
        let listed = jan.start() + 4 * 24 * HOUR + 7 * HOUR + 30 * MINUTE;
        let down = feb.start() + 9 * 24 * HOUR;
        let (url, says) = exchange(Says { times: 1, lacks: all(down, down + HOUR).collect(), ..Says::default() });
        let (ingest, dir) = ingest("fill", url);
        let gone = |t: i64| {
            let m = t / MINUTE;
            // One in two hundred, the first of each day but the listing's, and half a day whole.
            m % 200 == 199 || (t % (24 * HOUR) == 0) || (feb.start() + 40 * HOUR..feb.start() + 52 * HOUR).contains(&t) || (down..down + HOUR).contains(&t)
        };
        for (period, from) in [(jan, listed), (feb, feb.start()), (day, day.start())] {
            ingest.data.write(&market, Interval::M1, period, &ticks(all(from, period.end()).filter(|t| !gone(*t)))).unwrap();
        }
        let before: Vec<TickCandles> = [jan, feb, day].iter().map(|p| ingest.data.read(&market, Interval::M1, *p).unwrap().unwrap()).collect();

        let counted = ingest.count_missing(&market, 0).unwrap();
        assert!(says.lock().unwrap().asked.is_empty(), "counting asks nobody");
        assert!(!ingest.data.manifest_path(&market).exists(), "and writes nothing");
        let missing: u64 = [(listed, jan.end()), (feb.start(), feb.end()), (day.start(), day.end())].iter().map(|(a, b)| all(*a, *b).filter(|t| gone(*t)).count() as u64).sum();
        assert_eq!((counted.missing, counted.held), (missing, before.iter().map(|t| t.len() as u64).sum()));

        let done = wait(ingest.mend_market(&market, 0, None)).unwrap();
        assert_eq!((done.filled, done.not_had, done.refused, done.files), (missing - 60, 60, 0, 3));
        assert_eq!(says.lock().unwrap().asked.len() as u64, counted.requests, "no more is asked than was counted");
        assert!(says.lock().unwrap().asked[0].0 >= day.start() - MINUTE, "the newest file first");
        for (period, was, from) in [(jan, &before[0], listed), (feb, &before[1], feb.start()), (day, &before[2], day.start())] {
            let now = ingest.data.read(&market, Interval::M1, period).unwrap().unwrap();
            assert_eq!(now, ticks(all(from, period.end()).filter(|t| !(down..down + HOUR).contains(t))), "what the exchange has, whole");
            assert_eq!(merged(&[now.clone(), was.clone()]).unwrap(), now, "each bar held before is as it was");
        }
        // The hours and days over them: the first minute's open is the day's again, and all volume is in.
        for base in [Interval::H1, Interval::D1] {
            let year = ingest.data.read(&market, base, Period::Year(2024)).unwrap().unwrap();
            let whole = merged(&[ingest.data.read(&market, Interval::M1, jan).unwrap().unwrap(), ingest.data.read(&market, Interval::M1, feb).unwrap().unwrap()]).unwrap().aggregate(base);
            assert_eq!(year, whole);
        }
        let manifest: serde_json::Value = serde_json::from_slice(&std::fs::read(ingest.data.manifest_path(&market)).unwrap()).unwrap();
        assert_eq!(manifest["bases"]["1m"].as_array().unwrap().len(), 3);
        // Run again: only the hour nobody has is asked for, and no file written.
        says.lock().unwrap().asked.clear();
        let again = wait(ingest.mend_market(&market, 0, None)).unwrap();
        assert_eq!((again.filled, again.not_had, again.files, says.lock().unwrap().asked.len()), (0, 60, 0, 1));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_answer_of_another_market_is_left_out() {
        let market = MarketRef::parse("binance-spot:BTCUSDT").unwrap();
        let (url, _) = exchange(Says { times: 10, ..Says::default() });
        let (ingest, dir) = ingest("other", url);
        let day = Period::Day(2026, 1, 3);
        // Twenty hours are missing whole, more than a page: its middle has nothing stored beside it.
        let gap = day.start() + 2 * HOUR..day.start() + 22 * HOUR;
        let was = ticks(all(day.start(), day.end()).filter(|t| t / MINUTE % 200 != 199 && !gap.contains(t)));
        ingest.data.write(&market, Interval::M1, day, &was).unwrap();
        let done = wait(ingest.mend_market(&market, 0, None)).unwrap();
        assert_eq!((done.filled, done.files, done.refused), (0, 0, done.missing));
        assert_eq!(done.not_had, 0, "it was not that the exchange has none");
        assert_eq!(ingest.data.read(&market, Interval::M1, day).unwrap().unwrap(), was);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_empty_answer_is_asked_for_once_more() {
        let market = MarketRef::parse("binance-spot:BTCUSDT").unwrap();
        let (url, says) = exchange(Says { times: 1, blank: 1, ..Says::default() });
        let (ingest, dir) = ingest("blank", url);
        let day = Period::Day(2026, 1, 3);
        ingest.data.write(&market, Interval::M1, day, &ticks(all(day.start(), day.end()).filter(|t| *t != day.start() + 5 * HOUR))).unwrap();
        let done = wait(ingest.mend_market(&market, 0, None)).unwrap();
        assert_eq!((done.filled, done.not_had, says.lock().unwrap().asked.len()), (1, 0, 2));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stopped_by_a_refusal_it_keeps_what_came_and_goes_on_from_there() {
        let market = MarketRef::parse("binance-spot:BTCUSDT").unwrap();
        let days: Vec<Period> = (1..=9).map(|d| Period::Day(2026, 1, d)).collect();
        let (url, says) = exchange(Says { times: 1, refuses_before: days[6].start() + 12 * HOUR, ..Says::default() });
        let (ingest, dir) = ingest("stop", url);
        for day in &days {
            ingest.data.write(&market, Interval::M1, *day, &ticks(all(day.start(), day.end()).filter(|t| t / MINUTE % 200 != 199))).unwrap();
        }
        let from = days[1].start();
        let whole = |d: &Period| ingest.data.read(&market, Interval::M1, *d).unwrap().unwrap().len() == 1440;
        assert!(matches!(wait(ingest.mend_market(&market, from, None)), Err(IngestError::Periods(_))));
        assert_eq!(days.iter().map(whole).collect::<Vec<_>>(), [false, false, false, false, false, false, false, true, true]);
        assert!(says.lock().unwrap().asked.len() < 25, "an exchange that refuses is not asked on and on");
        says.lock().unwrap().refuses_before = 0;
        wait(ingest.mend_market(&market, from, None)).unwrap();
        assert_eq!(days.iter().map(whole).collect::<Vec<_>>(), [false, true, true, true, true, true, true, true, true], "all but the day before the first asked for");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
