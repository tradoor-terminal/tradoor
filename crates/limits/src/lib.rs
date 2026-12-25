//! tradoor-limits — one request budget per exchange, so this address is never banned.
//!
//! The server, the recorder and a backfill all ask the exchanges from the same
//! address, and each exchange counts that address alone: Binance's futures 2,400
//! weight a minute, Bitfinex's candles thirty requests. Asked on after a 429,
//! Binance bans the address (418), two minutes at first and up to three days,
//! and a ban stops every chart, alert and recorder on that exchange at once.
//!
//! So every exchange request of a process goes through [`send`]:
//!
//! - **A share per process.** Each exchange's allowance is split before anyone
//!   asks: the server's live work half, the recorder and a backfill 15% each, so
//!   the three together stay a fifth under it ([`Role`]).
//! - **Weight as the exchange counts it** ([`weight`]): a Binance futures page of
//!   1,500 bars is 10, an order book of 1,000 rows 20.
//! - **The exchange's own count wins.** Where an answer says what this address
//!   has used (Binance, Aster, Bybit, KuCoin), the exchange is left alone until
//!   its window resets once that passes 75%, whoever spent it.
//! - **Stop at the first refusal.** A 429 pauses the exchange for its
//!   `Retry-After` or a minute, doubling while it keeps refusing; a ban (418, or
//!   403 where an exchange bans with it) ten minutes at least, up to a day.
//!   Nothing is asked of a paused exchange: a request that would have to wait
//!   longer than its caller's patience is refused here instead ([`Error::Held`]).
//!
//! Archives on a CDN (data.binance.vision) and hosts that are not exchanges
//! count nothing and pass straight through.
#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Which process this is: its share of every exchange's allowance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    /// Charts' relay, alerts, screener, open interest, liquidation map.
    Server,
    /// Tops up each tracked market's closed days.
    Recorder,
    /// Years of history: never urgent.
    Backfill,
}

impl Role {
    pub fn share(self) -> f64 {
        match self {
            Role::Server => 0.5,
            Role::Recorder | Role::Backfill => 0.15,
        }
    }

    /// How long [`send`] waits for room before refusing.
    pub fn patience(self) -> Duration {
        match self {
            Role::Server => Duration::from_secs(5),
            Role::Recorder | Role::Backfill => Duration::from_secs(120),
        }
    }
}

/// An exchange's allowance for one address: the thing it counts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Bucket {
    BinanceSpot,
    BinanceFutures,
    BinanceCoin,
    Aster,
    Bybit,
    Okx,
    Bitget,
    Bingx,
    Hyperliquid,
    KrakenSpot,
    KrakenFutures,
    Gate,
    Htx,
    Bitfinex,
    Deribit,
    Coinbase,
    Bitstamp,
    Blofin,
    Bitunix,
    Upbit,
    Bithumb,
    KucoinSpot,
    KucoinFutures,
    Cryptocom,
    Hashkey,
    Mexc,
    Poloniex,
    Orderly,
    Nado,
    Lighter,
}

/// The bucket a host's requests count in; `None` for a host that counts
/// nothing of ours (a CDN archive, a host that is not an exchange).
pub fn bucket(host: &str) -> Option<Bucket> {
    use Bucket::*;
    Some(match host {
        "api.binance.com" | "data-api.binance.vision" => BinanceSpot,
        "fapi.binance.com" => BinanceFutures,
        "dapi.binance.com" => BinanceCoin,
        "fapi.asterdex.com" | "sapi.asterdex.com" => Aster,
        "api.bybit.com" => Bybit,
        "www.okx.com" | "openapi.okx.com" => Okx,
        "api.bitget.com" => Bitget,
        "open-api.bingx.com" | "open-api-vst.bingx.com" | "bingx.com" => Bingx,
        "api.hyperliquid.xyz" => Hyperliquid,
        "api.kraken.com" => KrakenSpot,
        "futures.kraken.com" => KrakenFutures,
        "api.gateio.ws" => Gate,
        "api.hbdm.com" | "api.huobi.pro" => Htx,
        "api-pub.bitfinex.com" => Bitfinex,
        "www.deribit.com" => Deribit,
        "api.exchange.coinbase.com" => Coinbase,
        "www.bitstamp.net" => Bitstamp,
        "openapi.blofin.com" => Blofin,
        "fapi.bitunix.com" => Bitunix,
        "api.upbit.com" => Upbit,
        "api.bithumb.com" => Bithumb,
        "api.kucoin.com" => KucoinSpot,
        "api-futures.kucoin.com" => KucoinFutures,
        "api.crypto.com" => Cryptocom,
        "api-glb.hashkey.com" => Hashkey,
        "contract.mexc.com" => Mexc,
        "api.poloniex.com" => Poloniex,
        "api.orderly.org" => Orderly,
        "api.prod.nado.xyz" | "gateway.prod.nado.xyz" => Nado,
        "mainnet.zklighter.elliot.ai" => Lighter,
        _ => return None,
    })
}

impl Bucket {
    /// What the exchange allows one address a minute, in its own unit (weight
    /// for Binance, Aster and Hyperliquid, requests for the rest): its published
    /// figure, or less where that is per endpoint or unclear.
    pub fn per_minute(self) -> f64 {
        use Bucket::*;
        match self {
            BinanceSpot => 6000.0,
            BinanceFutures | BinanceCoin | Aster => 2400.0,
            // 600 in five seconds; a ban is ten minutes, so far under it.
            Bybit => 3600.0,
            // Twenty in two seconds an endpoint.
            Okx | Mexc => 600.0,
            Gate | Htx | KucoinSpot | KucoinFutures => 1200.0,
            // Twenty a second on paper; candle pages are refused above about
            // seven a second (2026-12-10), so six.
            Bitget => 360.0,
            // A hundred in ten seconds.
            Bingx => 600.0,
            Hyperliquid => 1200.0,
            // About one a second.
            KrakenSpot => 60.0,
            KrakenFutures => 300.0,
            // Thirty a minute for candles, up to ninety elsewhere; a ban is a minute.
            Bitfinex => 45.0,
            Deribit | Coinbase | Cryptocom | Upbit | Bithumb | Poloniex => 600.0,
            Bitstamp => 1000.0,
            Blofin => 500.0,
            Bitunix | Hashkey | Orderly | Nado => 300.0,
            Lighter => 240.0,
        }
    }

    pub fn name(self) -> &'static str {
        use Bucket::*;
        match self {
            BinanceSpot => "binance-spot",
            BinanceFutures => "binance-futures",
            BinanceCoin => "binance-coin",
            Aster => "aster",
            Bybit => "bybit",
            Okx => "okx",
            Bitget => "bitget",
            Bingx => "bingx",
            Hyperliquid => "hyperliquid",
            KrakenSpot => "kraken-spot",
            KrakenFutures => "kraken-futures",
            Gate => "gate",
            Htx => "htx",
            Bitfinex => "bitfinex",
            Deribit => "deribit",
            Coinbase => "coinbase",
            Bitstamp => "bitstamp",
            Blofin => "blofin",
            Bitunix => "bitunix",
            Upbit => "upbit",
            Bithumb => "bithumb",
            KucoinSpot => "kucoin-spot",
            KucoinFutures => "kucoin-futures",
            Cryptocom => "cryptocom",
            Hashkey => "hashkey",
            Mexc => "mexc",
            Poloniex => "poloniex",
            Orderly => "orderly",
            Nado => "nado",
            Lighter => "lighter",
        }
    }

    /// Exchanges that ban an address with a 403 rather than a 418.
    fn bans_with_403(self) -> bool {
        matches!(self, Bucket::BinanceSpot | Bucket::BinanceFutures | Bucket::BinanceCoin | Bucket::Aster | Bucket::Bybit)
    }
}

/// A query parameter as a number.
fn param(query: &str, name: &str) -> Option<u32> {
    query.split('&').find_map(|kv| kv.strip_prefix(name)?.strip_prefix('=')?.parse().ok())
}

/// What one request costs in its bucket, as the exchange counts it.
pub fn weight(bucket: Bucket, path: &str, query: &str, body: &[u8]) -> f64 {
    let has = |name: &str| query.split('&').any(|kv| kv.split('=').next() == Some(name));
    match bucket {
        Bucket::BinanceFutures | Bucket::BinanceCoin | Bucket::Aster => match path.rsplit('/').next().unwrap_or("") {
            "klines" | "continuousKlines" | "markPriceKlines" | "indexPriceKlines" | "premiumIndexKlines" => match param(query, "limit").unwrap_or(500) {
                ..100 => 1.0,
                100..500 => 2.0,
                500..=1000 => 5.0,
                _ => 10.0,
            },
            "depth" => match param(query, "limit").unwrap_or(500) {
                ..=50 => 2.0,
                51..=100 => 5.0,
                101..=500 => 10.0,
                _ => 20.0,
            },
            "24hr" if !has("symbol") => 40.0,
            "price" | "bookTicker" if !has("symbol") => 5.0,
            "premiumIndex" if !has("symbol") => 10.0,
            "aggTrades" | "trades" => 20.0,
            // An account's own, carried for the order system.
            "openOrders" | "openAlgoOrders" if !has("symbol") => 40.0,
            "income" => 30.0,
            "account" | "positionRisk" | "symbolConfig" | "accountConfig" | "allOrders" | "userTrades" => 5.0,
            _ => 1.0,
        },
        Bucket::BinanceSpot => match path.rsplit('/').next().unwrap_or("") {
            "depth" => match param(query, "limit").unwrap_or(100) {
                ..=100 => 5.0,
                101..=500 => 25.0,
                501..=1000 => 50.0,
                _ => 250.0,
            },
            "24hr" if has("symbols") => 40.0,
            "24hr" if !has("symbol") => 80.0,
            "exchangeInfo" => 20.0,
            "trades" | "historicalTrades" => 25.0,
            "price" | "bookTicker" if !has("symbol") => 4.0,
            "aggTrades" => 4.0,
            _ => 2.0,
        },
        Bucket::Hyperliquid => {
            let body = std::str::from_utf8(body).unwrap_or("");
            let kind = |t: &str| body.contains(&format!("\"type\":\"{t}\""));
            if kind("candleSnapshot") {
                // 20 and one more for each 60 bars, up to 5,000 a page.
                20.0 + (hyperliquid_bars(body).unwrap_or(5_000) / 60) as f64
            } else if ["l2Book", "allMids", "clearinghouseState", "orderStatus", "spotClearinghouseState", "exchangeStatus"].iter().any(|t| kind(t)) {
                2.0
            } else {
                20.0
            }
        }
        _ => 1.0,
    }
}

/// The bars a Hyperliquid candleSnapshot asks for, from its span and interval.
fn hyperliquid_bars(body: &str) -> Option<u64> {
    let number = |key: &str| -> Option<i64> {
        let rest = &body[body.find(&format!("\"{key}\":"))? + key.len() + 3..];
        rest[..rest.find(|c: char| !c.is_ascii_digit())?].parse().ok()
    };
    let interval = {
        let rest = &body[body.find("\"interval\":\"")? + 12..];
        let name = &rest[..rest.find('"')?];
        let (n, unit) = name.split_at(name.len().checked_sub(1)?);
        let unit: i64 = match unit {
            "m" => 60_000,
            "h" => 3_600_000,
            "d" => 86_400_000,
            "w" => 604_800_000,
            "M" => 2_592_000_000,
            _ => return None,
        };
        n.parse::<i64>().ok()? * unit
    };
    let span = number("endTime")? - number("startTime")?;
    Some((span.max(0) / interval).clamp(0, 5_000) as u64)
}

/// What the exchange says this address has used of a window, by its headers.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Used {
    pub used: f64,
    pub limit: f64,
    /// When the window resets, in milliseconds.
    pub reset: i64,
}

/// The used-weight headers of an answer, where the exchange sends them.
pub fn used_of(bucket: Bucket, header: impl Fn(&str) -> Option<String>, now: i64) -> Option<Used> {
    let num = |name: &str| header(name).and_then(|v| v.trim().parse::<f64>().ok());
    let next_minute = (now.div_euclid(60_000) + 1) * 60_000;
    match bucket {
        Bucket::BinanceSpot | Bucket::BinanceFutures | Bucket::BinanceCoin | Bucket::Aster => {
            Some(Used { used: num("x-mbx-used-weight-1m")?, limit: bucket.per_minute(), reset: next_minute })
        }
        Bucket::Bybit => {
            let limit = num("x-bapi-limit")?;
            let left = num("x-bapi-limit-status")?;
            let reset = num("x-bapi-limit-reset-timestamp").map_or(now + 5_000, |t| t as i64);
            Some(Used { used: limit - left, limit, reset })
        }
        Bucket::KucoinSpot | Bucket::KucoinFutures => {
            let limit = num("gw-ratelimit-limit")?;
            let left = num("gw-ratelimit-remaining")?;
            let reset = now + num("gw-ratelimit-reset").map_or(30_000, |ms| ms as i64);
            Some(Used { used: limit - left, limit, reset })
        }
        _ => None,
    }
}

/// Past this much of a window by the exchange's own count, it is left alone until the window resets.
const USED_PAUSE: f64 = 0.75;
/// A first 429 pauses at least this long; a ban at least `BAN_MS`.
const REFUSED_MS: i64 = 60_000;
const BAN_MS: i64 = 600_000;
const MAX_REFUSED_MS: i64 = 3_600_000;
const MAX_BAN_MS: i64 = 86_400_000;

#[derive(Debug)]
struct Slot {
    /// Room left, refilled at the share's rate; below zero, reserved by requests waiting their turn.
    tokens: f64,
    at: i64,
    paused_until: i64,
    /// Refusals in a row, each doubling the next pause.
    strikes: u32,
}

/// Every bucket's room for one process.
#[derive(Debug)]
pub struct Book {
    share: f64,
    slots: Mutex<HashMap<Bucket, Slot>>,
}

impl Book {
    pub fn new(share: f64) -> Self {
        Self { share, slots: Mutex::new(HashMap::new()) }
    }

    /// This process's units a minute at `bucket`.
    pub fn budget(&self, bucket: Bucket) -> f64 {
        bucket.per_minute() * self.share
    }

    /// The most room that piles up unused: two seconds of it, as OKX counts
    /// twenty requests in two seconds, and never less than one heavy request.
    fn capacity(&self, bucket: Bucket) -> f64 {
        (self.budget(bucket) / 30.0).max(f64::min(105.0, self.budget(bucket)))
    }

    fn with<T>(&self, bucket: Bucket, now: i64, f: impl FnOnce(&mut Slot, f64, f64) -> T) -> T {
        let mut slots = self.slots.lock().unwrap_or_else(|e| e.into_inner());
        let capacity = self.capacity(bucket);
        let rate = self.budget(bucket) / 60_000.0;
        let slot = slots.entry(bucket).or_insert(Slot { tokens: capacity, at: now, paused_until: 0, strikes: 0 });
        if now > slot.at {
            slot.tokens = (slot.tokens + (now - slot.at) as f64 * rate).min(capacity);
            slot.at = now;
        }
        f(slot, capacity, rate)
    }

    /// Take room for a request of `weight`: `Ok(ms)` to wait before sending it,
    /// or `Err(until)` when it could not go within `patience_ms` (nothing taken).
    pub fn reserve(&self, bucket: Bucket, weight: f64, now: i64, patience_ms: i64) -> Result<i64, i64> {
        self.with(bucket, now, |slot, capacity, rate| {
            let weight = weight.min(capacity);
            let paused = (slot.paused_until - now).max(0);
            let short = (weight - slot.tokens).max(0.0);
            let wait = paused + (short / rate).ceil() as i64;
            if wait > patience_ms {
                return Err(now + wait);
            }
            slot.tokens -= weight;
            Ok(wait)
        })
    }

    /// What an answer said: a refusal pauses the bucket, the exchange's count
    /// past `USED_PAUSE` pauses it until its window resets.
    pub fn heard(&self, bucket: Bucket, status: u16, retry_after_s: Option<i64>, used: Option<Used>, now: i64) {
        let ban = status == 418 || (status == 403 && bucket.bans_with_403());
        if status == 429 || ban {
            let ms = self.with(bucket, now, |slot, _, _| {
                slot.strikes += 1;
                let said = retry_after_s.unwrap_or(0).max(0) * 1000;
                let (least, most) = if ban { (BAN_MS, MAX_BAN_MS) } else { (REFUSED_MS, MAX_REFUSED_MS) };
                let ms = (said.max(least) << (slot.strikes - 1).min(10)).min(most).max(said);
                slot.paused_until = slot.paused_until.max(now + ms);
                slot.tokens = slot.tokens.min(0.0);
                ms
            });
            if ban {
                tracing::error!(bucket = bucket.name(), status, pause_s = ms / 1000, "an exchange banned this address: nothing more is asked of it until the pause ends");
            } else {
                tracing::warn!(bucket = bucket.name(), status, pause_s = ms / 1000, "an exchange said too many: paused");
            }
            return;
        }
        self.with(bucket, now, |slot, _, _| {
            if (200..300).contains(&status) && now >= slot.paused_until {
                slot.strikes = 0;
            }
            if let Some(u) = used {
                if u.limit > 0.0 && u.used >= u.limit * USED_PAUSE && u.reset > now {
                    slot.paused_until = slot.paused_until.max(u.reset);
                    tracing::warn!(bucket = bucket.name(), used = u.used, limit = u.limit, "the exchange counts this address past 75%: paused until its window resets");
                }
            }
        });
    }

    /// An exchange's own "too many" inside an answer that is otherwise fine
    /// (OKX 50011, BingX 100410, Bybit 10006): treated as a 429.
    pub fn told_to_wait(&self, bucket: Bucket, now: i64) {
        self.heard(bucket, 429, None, None, now);
    }

    /// Until when the bucket is paused, if it is.
    pub fn paused_until(&self, bucket: Bucket, now: i64) -> Option<i64> {
        self.with(bucket, now, |slot, _, _| (slot.paused_until > now).then_some(slot.paused_until))
    }
}

static BOOK: OnceLock<(Role, Book)> = OnceLock::new();

/// Name this process's role, once, before its first request. A process that
/// never does gets a backfill's small share.
pub fn init(role: Role) {
    if BOOK.set((role, Book::new(role.share()))).is_err() {
        tracing::warn!(?role, "tradoor_limits::init called twice; the first role stands");
    }
}

fn book() -> &'static (Role, Book) {
    BOOK.get_or_init(|| (Role::Backfill, Book::new(Role::Backfill.share())))
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

#[derive(Debug)]
pub enum Error {
    /// Not sent: the exchange's room for this process is spent or it is paused, until then.
    Held { bucket: &'static str, until: i64 },
    Http(reqwest::Error),
}

impl Error {
    pub fn is_held(&self) -> bool {
        matches!(self, Error::Held { .. })
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Held { bucket, until } => write!(f, "{bucket} held back for {} s to stay inside its limits", ((until - now_ms()).max(0) + 999) / 1000),
            Error::Http(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Error::Http(e) => Some(e),
            Error::Held { .. } => None,
        }
    }
}

impl From<reqwest::Error> for Error {
    fn from(e: reqwest::Error) -> Self {
        Error::Http(e)
    }
}

/// How many requests like `url` this process may send its exchange a minute, where that counts them.
pub fn requests_per_minute(url: &str) -> Option<f64> {
    let url = reqwest::Url::parse(url).ok()?;
    let bucket = bucket(url.host_str()?)?;
    Some(book().1.budget(bucket) / weight(bucket, url.path(), url.query().unwrap_or(""), &[]).max(1.0))
}

/// Send a request within this process's share of its exchange's allowance,
/// waiting up to the role's patience for room.
pub async fn send(request: reqwest::RequestBuilder) -> Result<reqwest::Response, Error> {
    send_within(request, book().0.patience()).await
}

/// [`send`], waiting at most `patience` (zero: now or not at all).
pub async fn send_within(request: reqwest::RequestBuilder, patience: Duration) -> Result<reqwest::Response, Error> {
    let (client, request) = request.build_split();
    let request = request?;
    let Some(bucket) = request.url().host_str().and_then(bucket) else {
        return Ok(client.execute(request).await?);
    };
    let book = &book().1;
    let body = request.body().and_then(|b| b.as_bytes()).unwrap_or(&[]);
    let cost = weight(bucket, request.url().path(), request.url().query().unwrap_or(""), body);
    match book.reserve(bucket, cost, now_ms(), patience.as_millis() as i64) {
        Err(until) => return Err(Error::Held { bucket: bucket.name(), until }),
        Ok(wait) if wait > 0 => tokio::time::sleep(Duration::from_millis(wait as u64)).await,
        Ok(_) => {}
    }
    let response = client.execute(request).await?;
    let headers = response.headers();
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_string);
    let retry_after = header("retry-after").and_then(|v| v.trim().parse::<i64>().ok());
    let now = now_ms();
    book.heard(bucket, response.status().as_u16(), retry_after, used_of(bucket, header, now), now);
    Ok(response)
}

/// `request.send_limited()` for `request.send()`: [`send`] and [`send_within`] as methods.
pub trait Limited {
    fn send_limited(self) -> impl std::future::Future<Output = Result<reqwest::Response, Error>> + Send;
    fn send_limited_within(self, patience: Duration) -> impl std::future::Future<Output = Result<reqwest::Response, Error>> + Send;
}

impl Limited for reqwest::RequestBuilder {
    fn send_limited(self) -> impl std::future::Future<Output = Result<reqwest::Response, Error>> + Send {
        send(self)
    }

    fn send_limited_within(self, patience: Duration) -> impl std::future::Future<Output = Result<reqwest::Response, Error>> + Send {
        send_within(self, patience)
    }
}

/// An exchange's own "too many" inside a 200 answer, for the bucket of `url`.
pub fn told_to_wait(url: &str) {
    if let Some(bucket) = reqwest::Url::parse(url).ok().as_ref().and_then(|u| u.host_str()).and_then(bucket) {
        book().1.told_to_wait(bucket, now_ms());
    }
}

/// Whether the bucket of `url` is paused now, for callers that skip work rather than wait.
pub fn paused(url: &str) -> bool {
    reqwest::Url::parse(url).ok().as_ref().and_then(|u| u.host_str()).and_then(bucket).is_some_and(|b| book().1.paused_until(b, now_ms()).is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: i64 = 1_800_000_000_000;

    #[test]
    fn hosts() {
        assert_eq!(bucket("fapi.binance.com"), Some(Bucket::BinanceFutures));
        assert_eq!(bucket("data.binance.vision"), None, "the archive CDN counts nothing");
        assert_eq!(bucket("api.telegram.org"), None);
    }

    #[test]
    fn weights() {
        let w = |b, p, q| weight(b, p, q, &[]);
        assert_eq!(w(Bucket::BinanceFutures, "/fapi/v1/klines", "symbol=BTCUSDT&interval=1m&limit=1500"), 10.0);
        assert_eq!(w(Bucket::BinanceFutures, "/fapi/v1/klines", "symbol=BTCUSDT&interval=1m&limit=99"), 1.0);
        assert_eq!(w(Bucket::BinanceFutures, "/fapi/v1/depth", "symbol=BTCUSDT&limit=1000"), 20.0);
        assert_eq!(w(Bucket::BinanceFutures, "/fapi/v1/ticker/24hr", ""), 40.0);
        assert_eq!(w(Bucket::BinanceFutures, "/fapi/v1/ticker/24hr", "symbol=BTCUSDT"), 1.0);
        assert_eq!(w(Bucket::BinanceSpot, "/api/v3/ticker/24hr", ""), 80.0);
        assert_eq!(w(Bucket::BinanceSpot, "/api/v3/klines", "symbol=BTCUSDT&limit=1000"), 2.0);
        assert_eq!(weight(Bucket::Hyperliquid, "/info", "", br#"{"type":"candleSnapshot","req":{}}"#), 103.0, "unknown: the most a page can be");
        let three = br#"{"req":{"coin":"BTC","endTime":1800000180000,"interval":"1m","startTime":1800000000000},"type":"candleSnapshot"}"#;
        assert_eq!(weight(Bucket::Hyperliquid, "/info", "", three), 20.0, "three bars");
        let page = br#"{"req":{"coin":"BTC","endTime":1800018000000,"interval":"1h","startTime":1782018000000},"type":"candleSnapshot"}"#;
        assert_eq!(weight(Bucket::Hyperliquid, "/info", "", page), 103.0, "5,000 hours");
        assert_eq!(weight(Bucket::Hyperliquid, "/info", "", br#"{"type":"allMids"}"#), 2.0);
        assert_eq!(w(Bucket::Okx, "/api/v5/market/history-candles", "limit=100"), 1.0);
    }

    #[test]
    fn a_minute_never_passes_the_share() {
        // Binance futures, the server's half: 1,200 weight a minute, however asked.
        let book = Book::new(Role::Server.share());
        let mut spent = 0.0;
        let mut now = T;
        while now < T + 60_000 {
            if let Ok(0) = book.reserve(Bucket::BinanceFutures, 10.0, now, 0) {
                spent += 10.0;
            }
            now += 50;
        }
        // The first minute may also spend the ten seconds piled up at the start.
        assert!(spent <= 1200.0 + book.capacity(Bucket::BinanceFutures), "{spent}");
        assert!(spent >= 1100.0, "{spent}");
    }

    #[test]
    fn shares_stay_under_the_allowance() {
        let all = Role::Server.share() + Role::Recorder.share() + Role::Backfill.share();
        assert!(all <= 0.8, "{all}");
    }

    #[test]
    fn waits_are_reserved_in_turn() {
        let book = Book::new(0.5);
        let b = Bucket::Bitfinex; // 22.5 a minute, 22.5 piled up at most
        for _ in 0..22 {
            assert_eq!(book.reserve(b, 1.0, T, 0), Ok(0));
        }
        let first = book.reserve(b, 1.0, T, 10_000).unwrap();
        let second = book.reserve(b, 1.0, T, 10_000).unwrap();
        assert!(first > 0 && second > first, "{first} {second}");
        assert!(book.reserve(b, 1.0, T, 0).is_err(), "no patience, no room: refused, nothing taken");
    }

    #[test]
    fn a_429_pauses_and_doubles() {
        let book = Book::new(0.5);
        let b = Bucket::BinanceFutures;
        book.heard(b, 429, None, None, T);
        assert_eq!(book.paused_until(b, T), Some(T + 60_000));
        assert!(book.reserve(b, 1.0, T + 1, 5_000).is_err(), "nothing is asked while paused");
        book.heard(b, 429, Some(5), None, T + 60_000);
        assert_eq!(book.paused_until(b, T + 60_000), Some(T + 180_000), "a second refusal waits twice as long");
        book.heard(b, 200, None, None, T + 180_000);
        book.heard(b, 429, None, None, T + 200_000);
        assert_eq!(book.paused_until(b, T + 200_000), Some(T + 260_000), "an answer after the pause starts again from a minute");
    }

    #[test]
    fn a_ban_stops_the_exchange_for_as_long_as_it_says() {
        let book = Book::new(0.5);
        book.heard(Bucket::BinanceFutures, 418, Some(7_200), None, T);
        assert_eq!(book.paused_until(Bucket::BinanceFutures, T), Some(T + 7_200_000));
        assert!(book.paused_until(Bucket::BinanceSpot, T).is_none(), "spot is counted apart");
        book.heard(Bucket::Bybit, 403, None, None, T);
        assert_eq!(book.paused_until(Bucket::Bybit, T), Some(T + BAN_MS));
        book.heard(Bucket::Okx, 403, None, None, T);
        assert!(book.paused_until(Bucket::Okx, T).is_none(), "a 403 elsewhere is not a ban");
    }

    #[test]
    fn the_exchanges_count_wins() {
        let book = Book::new(0.5);
        let header = |used: &'static str| move |name: &str| (name == "x-mbx-used-weight-1m").then(|| used.to_string());
        let b = Bucket::BinanceFutures;
        book.heard(b, 200, None, used_of(b, header("1700"), T + 1_000), T + 1_000);
        assert!(book.paused_until(b, T + 1_000).is_none(), "1,700 of 2,400 is under 75%");
        book.heard(b, 200, None, used_of(b, header("1850"), T + 1_000), T + 1_000);
        assert_eq!(book.paused_until(b, T + 1_000), Some((T / 60_000 + 1) * 60_000), "past 75%: until the minute turns");
        let bybit = |name: &str| match name {
            "x-bapi-limit" => Some("600".into()),
            "x-bapi-limit-status" => Some("100".into()),
            "x-bapi-limit-reset-timestamp" => Some((T + 4_000).to_string()),
            _ => None,
        };
        book.heard(Bucket::Bybit, 200, None, used_of(Bucket::Bybit, bybit, T), T);
        assert_eq!(book.paused_until(Bucket::Bybit, T), Some(T + 4_000));
    }
}
