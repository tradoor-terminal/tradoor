//! tradoor-ingest — keeping candle history on disk.
//!
//! Minutes are the source of truth. They come from Binance's published archives
//! where those exist (one checksummed zip per month instead of dozens of REST
//! calls) and from REST for everything else, and only CLOSED bars are ever
//! written. Hours and days are rolled up from the stored minutes, never fetched
//! separately, so the three bases cannot disagree with each other.
#![forbid(unsafe_code)]

mod mend;
mod stale;

use std::collections::HashMap;
use std::io::Read;
use std::sync::Mutex;
use std::time::Duration;

use tradoor_codec::{Period, TickCandles, Tier};
use tradoor_core::time::DAY;
use tradoor_core::Interval;
use tradoor_store::{DataDir, Db};
use tradoor_venues::kline::to_ticks;
use tradoor_venues::source::{kline_source, native_name, served_since, Keeps, Request};
use tradoor_venues::{binance, gate, Exchange, MarketRef, OwnedKline, Venue};

pub use mend::Mended;
pub use stale::{stale_markets, Stale};

const MINUTE: i64 = 60_000;

/// The lengths kept as an exchange that lets old bars go serves them, and
/// rolled up from the minutes recorded after: what a chart reads them at.
const KEPT_AS_SERVED: [Interval; 5] = [Interval::M5, Interval::M15, Interval::H1, Interval::H4, Interval::D1];

#[derive(Debug, thiserror::Error)]
pub enum IngestError {
    #[error("{0}")]
    Http(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Codec(#[from] tradoor_codec::CodecError),
    #[error(transparent)]
    Venue(#[from] tradoor_venues::VenueError),
    #[error(transparent)]
    Store(#[from] tradoor_store::StoreError),
    #[error("checksum mismatch for {0}")]
    Checksum(String),
    #[error("archive: {0}")]
    Archive(String),
    #[error("{0}")]
    Periods(String),
}

#[derive(Debug, Clone)]
pub struct Config {
    /// Binance spot's REST, or its mirror where Binance is blocked.
    pub binance_spot_rest: String,
    /// The exchange's own names for markets it names otherwise than
    /// `source::native_name` guesses, by tradoor's (`okx-perp:XAUTUSDT`).
    pub native: HashMap<String, String>,
    /// tradoor's market list (`/api/catalog`), where each exchange's own name
    /// for a market is read: Deribit's `BTC-PERPETUAL`, Lighter's market number.
    pub catalog: Option<String>,
    pub use_archives: bool,
    /// Pause between REST calls, to stay well inside public rate limits.
    pub pace: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            binance_spot_rest: binance::SPOT_REST.to_string(),
            native: HashMap::new(),
            catalog: None,
            use_archives: true,
            pace: Duration::from_millis(120),
        }
    }
}

#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct SyncStats {
    pub archives: u32,
    pub rest_requests: u32,
    pub bars_fetched: u64,
    pub files_written: u32,
    pub gaps: u32,
}

pub struct Ingest {
    http: reqwest::Client,
    data: DataDir,
    config: Config,
    /// Periods that failed, by "market period": failures so far and when to try
    /// again, so a broken file is not downloaded on every pass.
    retry: Mutex<HashMap<String, (u32, i64)>>,
    /// Each exchange's own names, by market, as the catalog had them: read once.
    natives: tokio::sync::OnceCell<HashMap<String, String>>,
}

/// How long a period that failed `n` times waits: 20 minutes, doubling, a day at most.
fn retry_delay(n: u32) -> i64 {
    ((10 * MINUTE) << n.min(8)).min(DAY)
}

/// `{columns: [.., "native", ..], markets: {venue: [[symbol, ..]]}}`: the
/// markets whose exchange name is not tradoor's, by `venue:SYMBOL`.
fn catalog_natives(body: &str) -> HashMap<String, String> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else { return HashMap::new() };
    let Some(at) = v["columns"].as_array().and_then(|c| c.iter().position(|c| c == "native")) else { return HashMap::new() };
    let Some(venues) = v["markets"].as_object() else { return HashMap::new() };
    venues
        .iter()
        .flat_map(|(venue, rows)| rows.as_array().into_iter().flatten().filter_map(move |r| Some((format!("{venue}:{}", r[0].as_str()?), r.get(at)?.as_str()?.to_string()))))
        .collect()
}

fn day_periods(from: i64, to: i64) -> impl Iterator<Item = Period> {
    let first = Interval::D1.align(from);
    (0..).map(move |i| first + i * DAY).take_while(move |&t| t < to).map(|t| Period::containing(t, Tier::Day))
}

fn next_month(p: Period) -> Period {
    Period::containing(p.end(), Tier::Month)
}

/// Ranges of whole minutes in `[lo, hi)` that `have` has no bar for.
fn missing_ranges(have: &TickCandles, lo: i64, hi: i64) -> Vec<(i64, i64)> {
    let mut out = Vec::new();
    let mut cursor = lo;
    for &t in have.open_time.iter().filter(|&&t| t >= lo && t < hi) {
        if t > cursor {
            out.push((cursor, t));
        }
        cursor = t + MINUTE;
    }
    if cursor < hi {
        out.push((cursor, hi));
    }
    out
}

/// Gaps BETWEEN bars held. Before the first bar a market may simply not have
/// been listed yet, which is not a hole in anything.
fn interior_gaps(have: &TickCandles) -> Vec<(i64, i64)> {
    have.open_time.windows(2).filter(|w| w[1] - w[0] > MINUTE).map(|w| (w[0] + MINUTE, w[1])).collect()
}

fn merged(parts: &[TickCandles]) -> Result<TickCandles, IngestError> {
    Ok(TickCandles::merge(parts)?.unwrap_or_else(|| TickCandles::empty(Interval::M1)))
}

fn dedupe(klines: &mut Vec<OwnedKline>) {
    klines.sort_by_key(|k| k.open_time);
    klines.dedup_by_key(|k| k.open_time);
}

/// Drops bars that do not open on the interval's grid, returning how many.
/// Binance's spot archive of ETHUSDT for 2017-12 holds two weeks of bars opened
/// 20.81 s past each minute, windows REST does not have and that are not
/// minutes; the minutes they leave are fetched from REST like any other hole.
fn drop_misaligned(interval: Interval, klines: &mut Vec<OwnedKline>) -> usize {
    let before = klines.len();
    klines.retain(|k| interval.align(k.open_time) == k.open_time);
    before - klines.len()
}

/// An archive's CSV as ticks, and how many bars were off the grid.
fn archive_ticks(csv: &str) -> Result<(TickCandles, usize), IngestError> {
    let mut klines = binance::parse_archive_csv(csv)?;
    dedupe(&mut klines);
    let dropped = drop_misaligned(Interval::M1, &mut klines);
    Ok((to_ticks(Interval::M1, &klines)?, dropped))
}

impl Ingest {
    pub fn new(data: DataDir, config: Config) -> Result<Self, IngestError> {
        let http = reqwest::Client::builder()
            .user_agent(concat!("tradoor/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(90))
            .build()
            .map_err(|e| IngestError::Http(e.to_string()))?;
        Ok(Self { http, data, config, retry: Mutex::new(HashMap::new()), natives: tokio::sync::OnceCell::new() })
    }

    /// Failures so far of a period still waiting for its next try.
    fn waiting(&self, key: &str, now: i64) -> Option<u32> {
        let retry = self.retry.lock().unwrap_or_else(|e| e.into_inner());
        retry.get(key).filter(|(_, at)| *at > now).map(|(n, _)| *n)
    }

    /// Note how a period's fetch went: forget it, or push its next try back.
    fn settle(&self, key: &str, failed: bool, now: i64) {
        let mut retry = self.retry.lock().unwrap_or_else(|e| e.into_inner());
        if !failed {
            retry.remove(key);
            return;
        }
        let n = retry.get(key).map_or(0, |(n, _)| *n) + 1;
        retry.insert(key.to_string(), (n, now + retry_delay(n)));
    }

    /// `minutes` for one period, unless it is waiting out earlier failures.
    /// Neither stops the pass: the period is noted in `failures` and the next
    /// one is tried.
    #[allow(clippy::too_many_arguments)]
    async fn period_minutes(&self, market: &MarketRef, period: Period, lo: i64, hi: i64, now: i64, stats: &mut SyncStats, db: &mut Option<&mut Db>, failures: &mut Vec<String>) -> Option<TickCandles> {
        let key = format!("{market} {}", period.name());
        if let Some(n) = self.waiting(&key, now) {
            failures.push(format!("{}: waiting after {n} failures", period.name()));
            return None;
        }
        let result = self.minutes(market, period, lo, hi, now, stats, db).await;
        self.settle(&key, result.is_err(), now);
        match result {
            Ok(ticks) => Some(ticks),
            Err(e) => {
                tracing::warn!(%market, period = %period.name(), error = %e, "period failed, moving on");
                failures.push(format!("{}: {e}", period.name()));
                None
            }
        }
    }

    pub fn data(&self) -> &DataDir {
        &self.data
    }

    /// Whether a backfilled market goes to the recorder after `result`: also
    /// when it failed, if anything of it is stored. Charts read what is stored
    /// whether or not the backfill finished, and only the recorder adds the days
    /// since and asks again for what was refused.
    pub fn hands_over(&self, market: &MarketRef, result: &Result<SyncStats, IngestError>) -> bool {
        match result {
            Ok(_) | Err(IngestError::Periods(_)) => true,
            Err(_) => tradoor_store::BASES.iter().any(|&base| self.data.periods(market, base).is_ok_and(|p| !p.is_empty())),
        }
    }

    /// GET within this process's share of the exchange (tradoor_limits), with
    /// retries on server errors and dropped connections only. A refusal (429,
    /// a ban) is never asked again here: the limiter has paused the exchange,
    /// and the period waits for a later pass. `None` means 404 — for an
    /// archive, "not published".
    async fn get(&self, url: &str) -> Result<Option<Vec<u8>>, IngestError> {
        self.ask(&Request::Get(url.to_string())).await
    }

    /// `get`, for a request of any method.
    async fn ask(&self, request: &Request) -> Result<Option<Vec<u8>>, IngestError> {
        let url = request.url();
        let mut delay = Duration::from_secs(1);
        for attempt in 0..6 {
            let builder = match request {
                Request::Get(url) => self.http.get(url),
                Request::Post { url, body } => self.http.post(url).header("content-type", "application/json").body(body.clone()),
            };
            match tradoor_limits::send(builder).await {
                Ok(resp) if resp.status() == reqwest::StatusCode::NOT_FOUND => return Ok(None),
                Ok(resp) if resp.status().is_success() => {
                    return resp.bytes().await.map(|b| Some(b.to_vec())).map_err(|e| IngestError::Http(format!("{url}: {e}")));
                }
                Ok(resp) => {
                    let status = resp.status();
                    if !status.is_server_error() || attempt == 5 {
                        let body: String = resp.text().await.unwrap_or_default().chars().take(300).collect();
                        return Err(IngestError::Http(format!("{status} from {url}: {body}")));
                    }
                }
                Err(e) if e.is_held() || attempt == 5 => return Err(IngestError::Http(format!("{url}: {e}"))),
                Err(e) => tracing::warn!(url, error = %e, "request failed"),
            }
            tracing::warn!(url, attempt, ?delay, "retrying");
            tokio::time::sleep(delay).await;
            delay = (delay * 2).min(Duration::from_secs(60));
        }
        unreachable!("the last attempt returns")
    }

    /// One month or day of 1m klines from data.binance.vision, checksum-verified.
    async fn archive(&self, market: &MarketRef, period: Period, stats: &mut SyncStats) -> Result<Option<TickCandles>, IngestError> {
        if !self.config.use_archives {
            return Ok(None);
        }
        let Some(url) = binance::archive_url(market, Interval::M1, period) else { return Ok(None) };
        let Some(zip) = self.get(&url).await? else { return Ok(None) };
        if let Some(sum) = self.get(&format!("{url}.CHECKSUM")).await? {
            let expected = binance::parse_checksum(&String::from_utf8_lossy(&sum));
            if expected.as_deref() != Some(tradoor_store::sha256_hex(&zip).as_str()) {
                return Err(IngestError::Checksum(url));
            }
        }
        let csv = tokio::task::spawn_blocking(move || -> Result<String, IngestError> {
            let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip)).map_err(|e| IngestError::Archive(e.to_string()))?;
            let mut file = archive.by_index(0).map_err(|e| IngestError::Archive(e.to_string()))?;
            let mut text = String::new();
            file.read_to_string(&mut text)?;
            Ok(text)
        })
        .await
        .map_err(|e| IngestError::Archive(e.to_string()))??;
        stats.archives += 1;
        let (ticks, dropped) = archive_ticks(&csv)?;
        stats.bars_fetched += ticks.len() as u64;
        if dropped > 0 {
            tracing::warn!(%market, period = %period.name(), dropped, "archive bars off the minute dropped");
        }
        tracing::info!(%market, period = %period.name(), bars = ticks.len(), "archive");
        Ok(Some(ticks))
    }

    /// The exchange's own name for `market`: given by hand, else the catalog's,
    /// else as `source::native_name` makes it.
    async fn native(&self, market: &MarketRef) -> String {
        let key = market.to_string();
        if let Some(name) = self.config.native.get(&key) {
            return name.clone();
        }
        let natives = self.natives.get_or_init(|| self.read_catalog()).await;
        natives.get(&key).cloned().unwrap_or_else(|| native_name(market.venue, &market.symbol))
    }

    /// The catalog's native names, by market; none where it cannot be read.
    async fn read_catalog(&self) -> HashMap<String, String> {
        let Some(url) = &self.config.catalog else { return HashMap::new() };
        let body = match self.http.get(url).send().await.and_then(reqwest::Response::error_for_status) {
            Ok(resp) => resp.text().await.unwrap_or_default(),
            Err(e) => {
                tracing::warn!(url, error = %e, "catalog unreadable: exchange names guessed");
                return HashMap::new();
            }
        };
        let natives = catalog_natives(&body);
        tracing::info!(url, names = natives.len(), "exchange names from the catalog");
        natives
    }

    /// Klines for `[from, to)`, a page-wide window a request, read the one way
    /// every exchange is (`tradoor_venues::source`).
    async fn rest(&self, market: &MarketRef, interval: Interval, from: i64, to: i64, stats: &mut SyncStats) -> Result<Option<TickCandles>, IngestError> {
        let step = interval.ms().expect("REST paging is only used for fixed intervals");
        let Some(source) = kline_source(market.venue) else {
            return Err(IngestError::Http(format!("{} has no candle source on the server", market.venue.id())));
        };
        let native = self.native(market).await;
        let mut parts = Vec::new();
        let mut cursor = from;
        let mut full = false;
        while cursor < to {
            let end = (cursor + i64::from(source.page) * step).min(to);
            let Some(mut request) = (source.request)(market, &native, interval, cursor, end - 1, source.page) else {
                return Err(IngestError::Http(format!("{} serves no {} bars", market.venue.id(), interval.as_str())));
            };
            if let Request::Get(url) = &mut request {
                if let Some(rest) = url.strip_prefix(binance::SPOT_REST) {
                    *url = format!("{}{rest}", self.config.binance_spot_rest);
                }
            }
            // An exchange that refuses in its answer rather than by status (BingX's
            // "try again later") is asked again after a pause, three times at most.
            let mut klines = Vec::new();
            for attempt in 0..4u32 {
                tokio::time::sleep(self.config.pace).await;
                stats.rest_requests += 1;
                let body = self.ask(&request).await?.ok_or_else(|| IngestError::Http(format!("404 from {}", request.url())))?;
                match (source.parse)(market.venue, &String::from_utf8_lossy(&body)) {
                    // None at all right after a full page is asked once more: Bitunix
                    // answers so now and then, and 200 minutes it had were left out.
                    Ok(read) if read.is_empty() && full => full = false,
                    Ok(read) => {
                        klines = read;
                        break;
                    }
                    Err(e @ tradoor_venues::VenueError::Api { .. }) if attempt < 3 => {
                        tracing::warn!(%market, error = %e, attempt, "refused, asking again");
                        tokio::time::sleep(Duration::from_secs(5 << attempt)).await;
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            klines.retain(|k| k.open_time >= cursor && k.open_time < end);
            dedupe(&mut klines);
            full = klines.len() as i64 * step == end - cursor;
            let dropped = drop_misaligned(interval, &mut klines);
            if dropped > 0 {
                tracing::warn!(%market, from = cursor, dropped, "REST bars off the interval dropped");
            }
            stats.bars_fetched += klines.len() as u64;
            if !klines.is_empty() {
                parts.push(to_ticks(interval, &klines)?);
            }
            cursor = end;
        }
        Ok(TickCandles::merge(&parts)?)
    }

    /// The first day the exchange has any bar for, at or after `from`. Asking
    /// for years before a listing would otherwise cost a request per empty day.
    async fn first_day(&self, market: &MarketRef, from: i64, to: i64, stats: &mut SyncStats) -> Result<Option<i64>, IngestError> {
        // Found by the longest bars the exchange serves: days, or where its days
        // are not UTC's (Deribit, HTX, Bithumb) four hours or hours. An exchange
        // with none of them (BingX spot) is read from `from` by minutes.
        let native = self.native(market).await;
        let serves = |interval: Interval| kline_source(market.venue).is_some_and(|s| (s.request)(market, &native, interval, from, from, s.page).is_some());
        let Some(probe) = [Interval::D1, Interval::H4, Interval::H1].into_iter().find(|&i| serves(i)) else {
            return Ok(Some(from));
        };
        let window = 900 * probe.ms().expect("fixed");
        // Not before what the exchange serves of that length at all: BingX spot
        // refuses a request reaching further back than its year of 4 hours.
        let mut cursor = match served_since(market.venue, probe, to) {
            Some(Some(t)) => from.max(probe.align(t) + window / 900),
            _ => from,
        };
        while cursor < to {
            let end = (cursor + window).min(to);
            if let Some(bars) = self.rest(market, probe, cursor, end, stats).await? {
                return Ok(bars.open_time.first().map(|&t| Interval::D1.align(t).max(from)));
            }
            cursor = end;
        }
        Ok(None)
    }

    /// Closed 1m bars for `[lo, hi)` inside `period`: day files already on disk,
    /// then the archive, then REST for whatever is still missing.
    async fn minutes(&self, market: &MarketRef, period: Period, lo: i64, hi: i64, now: i64, stats: &mut SyncStats, db: &mut Option<&mut Db>) -> Result<TickCandles, IngestError> {
        let closed_hi = hi.min(Interval::M1.align(now));
        let mut parts = Vec::new();
        if matches!(period, Period::Month(..)) {
            for day in day_periods(period.start(), period.end()) {
                if let Some(t) = self.data.read(market, Interval::M1, day)? {
                    parts.push(t);
                }
            }
        }
        if market.venue.exchange() == Exchange::Binance {
            match self.archive(market, period, stats).await? {
                Some(t) => parts.push(t),
                // A month that ended days ago may not be archived yet, while its
                // days already are.
                None if matches!(period, Period::Month(..)) && period.end() > now - 10 * DAY => {
                    for day in day_periods(lo, closed_hi) {
                        if let Some(t) = self.archive(market, day, stats).await? {
                            parts.push(t);
                        }
                    }
                }
                None => {}
            }
        }
        let have = merged(&parts)?.slice(lo, closed_hi);
        let mut parts = vec![have.clone()];
        // An exchange that keeps only its last bars is not asked for minutes
        // from before them: a stretch no source had (Hyperliquid's days before
        // the recorder, past Hydromancer's copy) would be asked again each pass.
        let served_from = kline_source(market.venue).and_then(|s| s.keeps).map_or(i64::MIN, |k| now - k.span(MINUTE));
        for (a, b) in missing_ranges(&have, lo, closed_hi) {
            if b <= served_from {
                continue;
            }
            if let Some(t) = self.rest(market, Interval::M1, a.max(served_from), b, stats).await? {
                parts.push(t);
            }
        }
        let have = merged(&parts)?.slice(lo, closed_hi);
        if let Some(db) = db.as_deref_mut() {
            for (a, b) in interior_gaps(&have) {
                db.record_gap(market, "1m", a, b, "the exchange returned no bars").await?;
                stats.gaps += 1;
            }
        }
        Ok(have)
    }

    /// Bring one market's files up to date: every closed minute since `from`,
    /// rolled up into hours and days, and the manifest rebuilt. Idempotent — a
    /// period already on disk costs a `stat`, not a request.
    /// Every stored file of `market` written again as files are written now:
    /// without the quote volume and trade counts the page never reads. Bars are
    /// unchanged. Returns the bytes before and after.
    pub async fn rewrite_lean(&self, market: &MarketRef, db: Option<&mut Db>) -> Result<(u64, u64), IngestError> {
        let size = |m: &tradoor_codec::manifest::Manifest| m.bases.values().flatten().map(|p| p.bytes).sum::<u64>();
        let before = size(&self.data.write_manifest(market)?);
        for base in tradoor_store::BASES {
            for period in self.data.periods(market, base)? {
                if let Some(ticks) = self.data.read(market, base, period)? {
                    self.data.write(market, base, period, &ticks)?;
                }
            }
        }
        let manifest = self.data.write_manifest(market)?;
        if let Some(db) = db {
            db.sync_partitions(market, &manifest).await?;
        }
        Ok((before, size(&manifest)))
    }

    /// Day files of a closed month that already has its file, folded into it:
    /// days written beside the month after it was made (an import still under
    /// way when a recorder pass ran). Returns the months written.
    fn fold_loose_days(&self, market: &MarketRef, now: i64) -> Result<u32, IngestError> {
        let mut by_month: HashMap<Period, Vec<Period>> = HashMap::new();
        for day in self.data.periods(market, Interval::M1)? {
            if day.tier() == Tier::Day && day.month().is_closed(now) && self.data.exists(market, Interval::M1, day.month()) {
                by_month.entry(day.month()).or_default().push(day);
            }
        }
        for (month, days) in &by_month {
            self.write_merged(market, Interval::M1, *month, TickCandles::empty(Interval::M1), days)?;
            for day in days {
                self.data.remove(market, Interval::M1, *day)?;
            }
        }
        Ok(by_month.len() as u32)
    }

    /// The day the market's stored bars begin, from its longest stored bars:
    /// the listing, once a sync has found and written it.
    fn stored_from(&self, market: &MarketRef) -> Result<Option<i64>, IngestError> {
        for base in [Interval::D1, Interval::H4, Interval::H1] {
            for period in self.data.periods(market, base)? {
                if let Some(first) = self.data.read(market, base, period)?.and_then(|t| t.open_time.first().copied()) {
                    return Ok(Some(Interval::D1.align(first)));
                }
            }
        }
        Ok(None)
    }

    pub async fn sync_market(&self, market: &MarketRef, from: i64, now: i64, mut db: Option<&mut Db>) -> Result<SyncStats, IngestError> {
        let mut stats = SyncStats::default();
        let today = Interval::D1.align(now);
        let requested = Interval::D1.align(from);
        if requested >= today {
            return Ok(stats);
        }
        // Probe for the listing only across a range nothing on disk covers: the
        // years before a market existed would otherwise cost a request per empty
        // day, on every pass.
        let kept = self.data.periods(market, Interval::M1)?.first().map(|p| p.start());
        let from = match (kept, self.stored_from(market)?) {
            (Some(start), _) if requested >= start => requested,
            // Asked for from before the listing (the tracked 2010): the stored
            // days already begin there, so no pass asks the exchange again.
            (_, Some(listed)) => listed.max(requested),
            _ => match self.first_day(market, requested, kept.unwrap_or(today), &mut stats).await? {
                Some(listed) => listed.max(requested),
                None => match kept {
                    Some(start) => start,
                    None => {
                        tracing::warn!(%market, "the exchange has no bars in the requested range");
                        return Ok(stats);
                    }
                },
            },
        };

        // An exchange that keeps only its last bars (Hyperliquid) has minutes
        // from a few days back: they are recorded from there, the whole days
        // in it, and its hours and days from before as it serves them.
        let keeps = kline_source(market.venue).and_then(|s| s.keeps);
        let minutes_from = match keeps {
            Some(keeps) => {
                let horizon = Interval::D1.align(now - keeps.span(MINUTE)) + DAY;
                let since = kept.unwrap_or(horizon).max(from);
                for base in KEPT_AS_SERVED {
                    self.served(market, base, from, since, keeps, now, &mut stats).await?;
                }
                since
            }
            None => from,
        };

        // A period that fails (a bad archive, an exchange error) is skipped and
        // reported at the end, so the periods after it still get written.
        let mut failures = Vec::new();
        let from = minutes_from;
        stats.files_written += self.fold_loose_days(market, now)?;
        let mut month = Period::containing(from, Tier::Month);
        while month.start() < today {
            if month.is_closed(now) {
                if !self.data.exists(market, Interval::M1, month) {
                    let fetched = self.period_minutes(market, month, from.max(month.start()), month.end(), now, &mut stats, &mut db, &mut failures).await;
                    if let Some(ticks) = fetched {
                        if !ticks.is_empty() {
                            self.data.write(market, Interval::M1, month, &ticks)?;
                            stats.files_written += 1;
                        }
                        for day in day_periods(month.start(), month.end()) {
                            self.data.remove(market, Interval::M1, day)?;
                        }
                    }
                }
            } else {
                for day in day_periods(from.max(month.start()), today) {
                    if !self.data.exists(market, Interval::M1, day) {
                        let fetched = self.period_minutes(market, day, day.start(), day.end(), now, &mut stats, &mut db, &mut failures).await;
                        if let Some(ticks) = fetched.filter(|t| !t.is_empty()) {
                            self.data.write(market, Interval::M1, day, &ticks)?;
                            stats.files_written += 1;
                        }
                    }
                }
            }
            month = next_month(month);
        }

        for &base in Self::rolled_up(market) {
            self.roll_up(market, base, from, today, now, &mut stats)?;
        }

        let manifest = self.data.write_manifest(market)?;
        if let Some(db) = db.as_deref_mut() {
            db.sync_partitions(market, &manifest).await?;
        }
        tracing::info!(%market, ?stats, "synced");
        if !failures.is_empty() {
            return Err(IngestError::Periods(failures.join("; ")));
        }
        Ok(stats)
    }

    /// `base` bars for `[from, until)` as the exchange serves them, where it
    /// keeps `keeps` of them: once, while nothing of `base` older than `until`
    /// is stored. Each is kept in the file a roll-up would put it in, so the
    /// roll-ups of later minutes merge with it.
    #[allow(clippy::too_many_arguments)]
    async fn served(&self, market: &MarketRef, base: Interval, from: i64, until: i64, keeps: Keeps, now: i64, stats: &mut SyncStats) -> Result<(), IngestError> {
        let step = base.ms().expect("hours and days are fixed");
        // A length the exchange does not serve (BingX spot's days) is only rolled up.
        let native = self.native(market).await;
        let serves = kline_source(market.venue).is_some_and(|s| (s.request)(market, &native, base, from, from, s.page).is_some());
        if !serves {
            // Its days from the 4 hours kept just before, on UTC's grid as they are.
            if base == Interval::D1 {
                self.days_from_4h(market, now, stats)?;
            }
            return Ok(());
        }
        // Two bars inside what it keeps: Gate counts the forming bar among its 10,000.
        let start = match served_since(market.venue, base, now) {
            Some(since) => since.map_or(from, |t| base.align(t) + step).max(from),
            None => base.align(now - keeps.span(step) + 2 * step).max(from),
        };
        // Gate's older bars are in its monthly files (hours, 4 hours).
        let archived = if matches!(market.venue, Venue::GateSpot | Venue::GatePerp) && matches!(base, Interval::H1 | Interval::H4) { from } else { start };
        // Up to the oldest bar stored, which a pass before kept: once, but for
        // what no source had then (a file missing), asked again after a while
        // that doubles to a day.
        let stored = match self.data.periods(market, base)?.first() {
            Some(p) => self.data.read(market, base, *p)?.and_then(|t| t.open_time.first().copied()),
            None => None,
        };
        let until = match stored {
            Some(t) if t < archived + DAY => return Ok(()),
            Some(t) => until.min(t),
            None => until,
        };
        let key = format!("{market}|{}|served", base.as_str());
        if archived >= until || self.waiting(&key, now).is_some() {
            return Ok(());
        }
        let mut parts = Vec::new();
        if archived < start {
            parts.extend(self.gate_archive(market, &native, base, archived, start.min(until), stats).await?);
        }
        if start < until {
            parts.extend(self.rest(market, base, start, until, stats).await?);
        }
        let reached = parts.iter().filter_map(|t| t.open_time.first().copied()).min();
        self.settle(&key, stored.is_some() && reached.is_none_or(|t| t >= archived + DAY), now);
        let Some(bars) = TickCandles::merge(&parts)? else { return Ok(()) };
        let mut files: Vec<(Period, Vec<i64>)> = Vec::new();
        for &t in &bars.open_time {
            let p = Period::for_bar(base, t, now);
            match files.last_mut() {
                Some((last, times)) if *last == p => times.push(t),
                _ => files.push((p, vec![t])),
            }
        }
        for (period, _) in files {
            let part = bars.slice(period.start(), period.end());
            self.write_merged(market, base, period, part, &[])?;
            stats.files_written += 1;
        }
        tracing::info!(%market, base = base.as_str(), bars = bars.len(), "kept as the exchange serves it");
        Ok(())
    }

    /// Days folded from the stored 4 hours, for an exchange that serves no
    /// days (BingX spot, whose own start at 16:00): the closed ones not stored.
    fn days_from_4h(&self, market: &MarketRef, now: i64, stats: &mut SyncStats) -> Result<(), IngestError> {
        let mut parts = Vec::new();
        for p in self.data.periods(market, Interval::H4)? {
            parts.extend(self.data.read(market, Interval::H4, p)?);
        }
        let Some(hours) = TickCandles::merge(&parts)? else { return Ok(()) };
        // Not a first day the 4 hours begin inside of: it would be part of one.
        let first = hours.open_time.first().copied().unwrap_or(0);
        let whole = Interval::D1.align(first) + if Interval::D1.align(first) == first { 0 } else { DAY };
        let days = hours.aggregate(Interval::D1).slice(whole, Interval::D1.align(now));
        let mut start = 0;
        while start < days.len() {
            let period = Period::for_bar(Interval::D1, days.open_time[start], now);
            let end = days.open_time.iter().position(|&t| t >= period.end()).unwrap_or(days.len());
            self.write_merged(market, Interval::D1, period, days.slice(period.start(), period.end()), &[])?;
            stats.files_written += 1;
            start = end;
        }
        Ok(())
    }

    /// Gate's `base` bars in `[from, to)` from its monthly files: what its REST
    /// no longer keeps. A month with no file is a month before the listing.
    async fn gate_archive(&self, market: &MarketRef, native: &str, base: Interval, from: i64, to: i64, stats: &mut SyncStats) -> Result<Option<TickCandles>, IngestError> {
        let contract = if market.venue == Venue::GatePerp {
            let body = self.ask(&Request::Get(gate::contract_url(native))).await?.ok_or_else(|| IngestError::Http(format!("Gate has no contract {native}")))?;
            Some(gate::contract_size(&String::from_utf8_lossy(&body)).ok_or_else(|| IngestError::Http(format!("Gate's contract {native} has no size")))?)
        } else {
            None
        };
        let mut parts = Vec::new();
        let mut month = Period::containing(from, Tier::Month);
        while month.start() < to {
            let Period::Month(y, m) = month else { unreachable!("a month") };
            let Some(url) = gate::archive_url(market.venue, native, base, &format!("{y}{m:02}")) else { break };
            tokio::time::sleep(self.config.pace).await;
            stats.rest_requests += 1;
            if let Some(gz) = self.ask(&Request::Get(url)).await? {
                let csv = tradoor_codec::partition::gunzip(&gz).map_err(|e| IngestError::Http(format!("Gate's {y}-{m:02} file: {e}")))?;
                let mut klines = gate::parse_archive(&String::from_utf8_lossy(&csv), contract)?;
                klines.retain(|k| k.open_time >= from && k.open_time < to);
                dedupe(&mut klines);
                stats.bars_fetched += klines.len() as u64;
                if !klines.is_empty() {
                    parts.push(to_ticks(base, &klines)?);
                }
            }
            month = next_month(month);
        }
        tracing::info!(%market, base = base.as_str(), months = parts.len(), "Gate's monthly files read");
        Ok(TickCandles::merge(&parts)?)
    }

    /// `fresh` written to `target`, over what `target` and the finer files it
    /// replaces (`replaced`) already hold: their bars stay where `fresh` has
    /// none. An exchange's own hours kept from before its minutes are not lost
    /// to a roll-up of the minutes that came after.
    fn write_merged(&self, market: &MarketRef, base: Interval, target: Period, fresh: TickCandles, replaced: &[Period]) -> Result<(), IngestError> {
        let mut parts = Vec::new();
        for p in std::iter::once(&target).chain(replaced) {
            if let Some(t) = self.data.read(market, base, *p)? {
                parts.push(t);
            }
        }
        parts.push(fresh);
        let ticks = merged(&parts)?.slice(target.start(), target.end());
        if !ticks.is_empty() {
            self.data.write(market, base, target, &ticks)?;
        }
        Ok(())
    }

    /// Is `target` missing, or older than any 1m file it is built from?
    fn stale(&self, market: &MarketRef, base: Interval, target: Period, sources: &[Period]) -> bool {
        match self.data.modified(market, base, target) {
            None => true,
            Some(built) => sources.iter().any(|s| self.data.modified(market, Interval::M1, *s).is_some_and(|m| m > built)),
        }
    }

    fn aggregate(&self, market: &MarketRef, base: Interval, sources: &[Period]) -> Result<Option<TickCandles>, IngestError> {
        let mut parts = Vec::new();
        for s in sources {
            if let Some(t) = self.data.read(market, Interval::M1, *s)? {
                parts.push(t.aggregate(base));
            }
        }
        Ok(TickCandles::merge(&parts)?)
    }

    /// The lengths rolled up from a market's minutes.
    fn rolled_up(market: &MarketRef) -> &'static [Interval] {
        if kline_source(market.venue).is_some_and(|s| s.keeps.is_some()) { &KEPT_AS_SERVED } else { &[Interval::H1, Interval::D1] }
    }

    /// Hours and days from the stored minutes: a year file per closed year, a
    /// month file per closed month of this year, a day file per closed day of
    /// this month — and the finer files a coarser one replaces are removed.
    fn roll_up(&self, market: &MarketRef, base: Interval, from: i64, today: i64, now: i64, stats: &mut SyncStats) -> Result<(), IngestError> {
        let (first_year, this_year) = (Period::containing(from, Tier::Year), Period::containing(now, Tier::Year));
        let Period::Year(y0) = first_year else { unreachable!() };
        let Period::Year(y1) = this_year else { unreachable!() };
        for y in y0..=y1 {
            let year = Period::Year(y);
            let months: Vec<Period> = (1..=12).map(|m| Period::Month(y, m)).filter(|m| m.start() < today).collect();
            if year.is_closed(now) {
                let sources: Vec<Period> = months.iter().copied().filter(|m| self.data.exists(market, Interval::M1, *m)).collect();
                if sources.is_empty() || !self.stale(market, base, year, &sources) {
                    continue;
                }
                if let Some(ticks) = self.aggregate(market, base, &sources)? {
                    self.write_merged(market, base, year, ticks, &months)?;
                    stats.files_written += 1;
                }
                for m in &months {
                    self.data.remove(market, base, *m)?;
                }
                continue;
            }
            for month in months {
                if month.is_closed(now) {
                    if self.data.exists(market, Interval::M1, month) && self.stale(market, base, month, &[month]) {
                        if let Some(ticks) = self.aggregate(market, base, &[month])? {
                            let days: Vec<Period> = day_periods(month.start(), month.end()).collect();
                            self.write_merged(market, base, month, ticks, &days)?;
                            stats.files_written += 1;
                        }
                        for day in day_periods(month.start(), month.end()) {
                            self.data.remove(market, base, day)?;
                        }
                    }
                } else {
                    for day in day_periods(month.start(), today) {
                        if self.data.exists(market, Interval::M1, day) && self.stale(market, base, day, &[day]) {
                            if let Some(ticks) = self.aggregate(market, base, &[day])? {
                                self.write_merged(market, base, day, ticks, &[])?;
                                stats.files_written += 1;
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minutes(times: &[i64]) -> TickCandles {
        let mut t = TickCandles::empty(Interval::M1);
        for &x in times {
            t.open_time.push(x * MINUTE);
            t.open.push(1);
            t.high.push(1);
            t.low.push(1);
            t.close.push(1);
            t.volume.push(1);
        }
        t
    }

    #[test]
    fn loose_days_of_a_closed_month_are_folded_into_its_file() {
        let dir = std::env::temp_dir().join(format!("tradoor-ingest-loose-{}", std::process::id()));
        let ingest = Ingest::new(DataDir::new(&dir), Config::default()).unwrap();
        let market = MarketRef::parse("hyperliquid-perp:HYPEUSD").unwrap();
        let jan = Period::Month(2026, 1);
        let first = jan.start() / MINUTE;
        // The month as a recorder pass folded it, the 1st only; the 17th written beside it after.
        ingest.data.write(&market, Interval::M1, jan, &minutes(&[first, first + 1])).unwrap();
        let day = Period::Day(2026, 1, 17);
        ingest.data.write(&market, Interval::M1, day, &minutes(&[day.start() / MINUTE])).unwrap();
        // The open month's days are the recorder's own, left as they are.
        let open = Period::Day(2026, 2, 3);
        ingest.data.write(&market, Interval::M1, open, &minutes(&[open.start() / MINUTE])).unwrap();
        let now = Period::Month(2026, 2).start() + 5 * DAY;
        assert_eq!(ingest.fold_loose_days(&market, now).unwrap(), 1);
        assert_eq!(ingest.data.read(&market, Interval::M1, jan).unwrap().unwrap().len(), 3, "the 17th is in the month");
        assert!(!ingest.data.exists(&market, Interval::M1, day), "and its day file gone");
        assert!(ingest.data.exists(&market, Interval::M1, open));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_and_interior_ranges() {
        let have = minutes(&[2, 3, 6]);
        assert_eq!(missing_ranges(&have, 0, 8 * MINUTE), vec![(0, 2 * MINUTE), (4 * MINUTE, 6 * MINUTE), (7 * MINUTE, 8 * MINUTE)]);
        assert_eq!(interior_gaps(&have), vec![(4 * MINUTE, 6 * MINUTE)]);
        assert_eq!(missing_ranges(&TickCandles::empty(Interval::M1), 0, MINUTE), vec![(0, MINUTE)]);
    }

    #[test]
    fn archive_bars_off_the_minute_are_dropped() {
        // ETHUSDT-1m-2017-12.csv from data.binance.vision, where bars move 20.81 s off the minute.
        let csv = "1512367140000,465.23000000,465.83000000,464.50000000,464.50000000,11.32535000,1512367199999,5266.29198670,19,4.15400000,1934.46018170,276233.21342833\n\
                   1512367200000,465.39000000,465.39000000,465.39000000,465.39000000,0.00300000,1512367220809,1.39617000,1,0.00300000,1.39617000,276233.21342833\n\
                   1512367220810,465.39000000,465.39000000,465.39000000,465.39000000,0.00000000,1512367280809,0.00000000,0,0.00000000,0.00000000,276233.21342833\n\
                   1512367280810,465.39000000,465.39000000,465.39000000,465.39000000,0.00000000,1512367340809,0.00000000,0,0.00000000,0.00000000,276233.21342833\n\
                   1512367380000,466.00000000,466.00000000,466.00000000,466.00000000,0.66000000,1512367439999,307.56000000,2,0.66000000,307.56000000,276233.21342833\n";
        let (ticks, dropped) = archive_ticks(csv).unwrap();
        assert_eq!(dropped, 2);
        assert_eq!(ticks.open_time, vec![1512367140000, 1512367200000, 1512367380000]);
        // The minutes the dropped bars covered are left for REST to fill.
        assert_eq!(missing_ranges(&ticks, 1512367140000, 1512367440000), vec![(1512367260000, 1512367380000)]);
    }

    #[test]
    fn a_failing_period_waits_longer_each_time() {
        assert_eq!((retry_delay(1), retry_delay(2), retry_delay(20)), (20 * MINUTE, 40 * MINUTE, DAY));
        let ingest = Ingest::new(DataDir::new("unused"), Config::default()).unwrap();
        let key = "binance-spot:ETHUSDT 2017-12";
        assert_eq!(ingest.waiting(key, 0), None);
        ingest.settle(key, true, 0);
        assert_eq!(ingest.waiting(key, 19 * MINUTE), Some(1));
        assert_eq!(ingest.waiting(key, 20 * MINUTE), None);
        ingest.settle(key, true, 20 * MINUTE);
        assert_eq!(ingest.waiting(key, 59 * MINUTE), Some(2));
        ingest.settle(key, false, 60 * MINUTE);
        assert_eq!(ingest.waiting(key, 60 * MINUTE), None);
    }

    #[test]
    fn a_failed_backfill_with_bars_stored_still_goes_to_the_recorder() {
        let dir = std::env::temp_dir().join(format!("tradoor-ingest-handover-{}", std::process::id()));
        let ingest = Ingest::new(DataDir::new(&dir), Config::default()).unwrap();
        let market = MarketRef::parse("okx-perp:ETHUSDT").unwrap();
        let broken = || Err(IngestError::Codec(tradoor_codec::CodecError::Truncated));
        assert!(ingest.hands_over(&market, &Ok(SyncStats::default())));
        assert!(ingest.hands_over(&market, &Err(IngestError::Periods("2026-01: refused".into()))));
        assert!(!ingest.hands_over(&market, &broken()), "nothing of it stored: nothing to keep current");
        let day = Period::Day(2026, 12, 9);
        ingest.data.write(&market, Interval::M1, day, &minutes(&[day.start() / MINUTE])).unwrap();
        assert!(ingest.hands_over(&market, &broken()), "its minutes are stored and charts read them");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn hours(from: i64, n: i64, price: i64) -> TickCandles {
        let mut t = TickCandles::empty(Interval::H1);
        for i in 0..n {
            t.open_time.push(from + i * 3_600_000);
            t.open.push(price);
            t.high.push(price);
            t.low.push(price);
            t.close.push(price);
            t.volume.push(1);
        }
        t
    }

    #[test]
    fn a_roll_up_keeps_the_exchanges_own_hours_from_before_the_minutes() {
        let dir = std::env::temp_dir().join(format!("tradoor-ingest-test-{}", std::process::id()));
        let ingest = Ingest::new(DataDir::new(&dir), Config::default()).unwrap();
        let market = MarketRef::parse("hyperliquid-perp:HYPEUSD").unwrap();
        let month = Period::Month(2026, 11);
        // Hyperliquid's own hours for the 1st and 2nd, kept as day files…
        for d in [1, 2] {
            let day = Period::Day(2026, 11, d);
            ingest.write_merged(&market, Interval::H1, day, hours(day.start(), 24, 7), &[]).unwrap();
        }
        // …and the month rolled up from minutes that begin on the 3rd.
        let days: Vec<Period> = day_periods(month.start(), month.end()).collect();
        let rolled = hours(Period::Day(2026, 11, 3).start(), 24 * 28, 9);
        ingest.write_merged(&market, Interval::H1, month, rolled, &days).unwrap();
        let kept = ingest.data.read(&market, Interval::H1, month).unwrap().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(kept.len(), 30 * 24, "every hour of the month");
        assert_eq!((kept.close[0], kept.close[47], kept.close[48]), (7, 7, 9));
    }

    #[test]
    fn day_periods_cover_the_range() {
        let days: Vec<Period> = day_periods(0, 3 * DAY).collect();
        assert_eq!(days, vec![Period::Day(1970, 1, 1), Period::Day(1970, 1, 2), Period::Day(1970, 1, 3)]);
    }
}

#[cfg(test)]
mod catalog_tests {
    use super::catalog_natives;

    #[test]
    fn native_names_come_from_the_catalog_column() {
        let body = r#"{"columns":["symbol","base","quote","priceDecimals","quoteVolume24h","lastPrice","changePct","native"],"markets":{"deribit-perp":[["BTCUSD","BTC","USD",1,1.0,1.0,0.0,"BTC-PERPETUAL"]],"binance-perp":[["BTCUSDT","BTC","USDT",1,1.0,1.0,0.0]]}}"#;
        let n = catalog_natives(body);
        assert_eq!(n.get("deribit-perp:BTCUSD").map(String::as_str), Some("BTC-PERPETUAL"));
        assert!(!n.contains_key("binance-perp:BTCUSDT"), "a row without a native is named as tradoor names it");
    }
}
