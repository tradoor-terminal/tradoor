//! One way to read every exchange's past bars (docs/history-plan.md): what a
//! request for a window of them looks like, and how its answer reads. Ingest
//! knows nothing about any exchange; it asks here.
//!
//! A window is one page wide, `[from, to]`, so an exchange that is asked only by
//! where a page ends (OKX, Bitget, BingX's futures) returns exactly that window,
//! as one asked by both ends does.

use tradoor_core::Interval;

use crate::kline::OwnedKline;
use crate::{aster, binance, bingx, bitfinex, bitget, bitstamp, bitunix, blofin, bybit, coinbase, cryptocom, deribit, gate, hashkey, htx, hyperliquid, kraken, kucoin, lighter, mexc, nado, okx, poloniex, upbit, MarketRef, Venue, VenueError};

/// An exchange request: most are a GET, Hyperliquid's a POST.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Request {
    Get(String),
    Post { url: String, body: String },
}

impl Request {
    pub fn url(&self) -> &str {
        match self {
            Self::Get(url) | Self::Post { url, .. } => url,
        }
    }
}

/// What an exchange that lets old bars go still serves of a length.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Keeps {
    /// Its last bars, so many of each length (Hyperliquid, 5,000).
    Bars(u32),
    /// Its last days, whatever the length (BingX spot, 7).
    Days(u32),
}

impl Keeps {
    /// How far back from now it serves bars `step` long.
    pub fn span(self, step: i64) -> i64 {
        match self {
            Self::Bars(n) => i64::from(n) * step,
            Self::Days(n) => i64::from(n) * 86_400_000,
        }
    }
}

/// How to read one exchange's past bars.
pub struct KlineSource {
    /// Bars one request returns at most: a window is this many bars wide.
    pub page: u32,
    /// How much of each length the exchange keeps, where it lets older bars
    /// go: what it no longer has is not asked for, and its minutes are
    /// recorded forward from what it still has.
    pub keeps: Option<Keeps>,
    /// The request for the bars opening in `[from, to]`, by the exchange's own
    /// name for the market (`native`); `None` for a length it does not serve.
    pub request: fn(market: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, page: u32) -> Option<Request>,
    /// The answer as bars, oldest first, volumes in coins.
    pub parse: fn(venue: Venue, body: &str) -> Result<Vec<OwnedKline>, VenueError>,
}

fn binance_request(market: &MarketRef, _: &str, interval: Interval, from: i64, to: i64, page: u32) -> Option<Request> {
    Some(Request::Get(binance::klines_url(binance::default_rest(market.venue), market, interval, Some(from), Some(to), page)))
}

fn bybit_request(market: &MarketRef, _: &str, interval: Interval, from: i64, to: i64, page: u32) -> Option<Request> {
    Some(Request::Get(bybit::klines_url(bybit::REST, market, interval, Some(from), Some(to), page)))
}

fn okx_request(_: &MarketRef, native: &str, interval: Interval, _: i64, to: i64, page: u32) -> Option<Request> {
    okx::klines_url(native, interval, Some(to), page).map(Request::Get)
}

fn bitget_request(market: &MarketRef, native: &str, interval: Interval, _: i64, to: i64, page: u32) -> Option<Request> {
    bitget::klines_url(market.venue, native, interval, Some(to), page).map(Request::Get)
}

fn bingx_request(market: &MarketRef, native: &str, interval: Interval, _: i64, to: i64, page: u32) -> Option<Request> {
    bingx::klines_url(market.venue, native, interval, to, page).map(Request::Get)
}

fn coinbase_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    coinbase::klines_url(native, interval, from, to).map(Request::Get)
}

fn kraken_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    kraken::futures_klines_url(native, interval, from, to).map(Request::Get)
}

fn bitstamp_request(_: &MarketRef, native: &str, interval: Interval, from: i64, _: i64, page: u32) -> Option<Request> {
    bitstamp::klines_url(native, interval, from, page).map(Request::Get)
}

fn hyperliquid_request(_: &MarketRef, native: &str, interval: Interval, _: i64, to: i64, page: u32) -> Option<Request> {
    hyperliquid::candles_body(native, interval, to, page).map(|body| Request::Post { url: hyperliquid::INFO.to_string(), body })
}

fn aster_request(market: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, page: u32) -> Option<Request> {
    aster::klines_url(market.venue, native, interval, from, to, page).map(Request::Get)
}

fn bitunix_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    bitunix::klines_url(native, interval, from, to).map(Request::Get)
}

fn blofin_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    blofin::klines_url(native, interval, from, to).map(Request::Get)
}

fn bitfinex_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    bitfinex::klines_url(native, interval, from, to).map(Request::Get)
}

fn deribit_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    deribit::klines_url(native, interval, from, to).map(Request::Get)
}

fn upbit_request(market: &MarketRef, native: &str, interval: Interval, _: i64, to: i64, _: u32) -> Option<Request> {
    let host = if market.venue == Venue::BithumbSpot { "api.bithumb.com" } else { "api.upbit.com" };
    upbit::klines_url(host, native, interval, to).map(Request::Get)
}

fn cryptocom_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    cryptocom::klines_url(native, interval, from, to).map(Request::Get)
}

fn hashkey_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    hashkey::klines_url(native, interval, from, to).map(Request::Get)
}

fn kucoin_request(market: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    kucoin::klines_url(market.venue, native, interval, from, to).map(Request::Get)
}

fn mexc_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    mexc::klines_url(native, interval, from, to).map(Request::Get)
}

fn poloniex_request(market: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    poloniex::klines_url(market.venue, native, interval, from, to).map(Request::Get)
}

fn htx_request(market: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    match market.venue {
        Venue::HtxSpot => htx::spot_klines_url(native, interval),
        _ => htx::klines_url(native, interval, from, to),
    }
    .map(Request::Get)
}

fn lighter_request(_: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    lighter::klines_url(native, interval, from, to).map(Request::Get)
}

fn nado_request(_: &MarketRef, native: &str, interval: Interval, _: i64, to: i64, _: u32) -> Option<Request> {
    nado::candles_body(native, interval, to).map(|body| Request::Post { url: nado::CANDLES.to_string(), body })
}

fn gate_request(market: &MarketRef, native: &str, interval: Interval, from: i64, to: i64, _: u32) -> Option<Request> {
    gate::klines_url(market.venue, native, interval, from, to).map(Request::Get)
}

/// How far back an exchange that keeps each length for a while of its own
/// serves bars of `base`: `Some(Some(t))` from `t`, `Some(None)` from the
/// listing, `None` as its `keeps` says for every length. BingX, measured
/// 2026-12-11: perpetuals' 5m 45 days, 15m a hundred, hours since 2024-04-27,
/// 4 hours and days since the listing; spot's 5m and 15m 45 days, hours and
/// 4 hours a year. A day short of each, as the edge moves on.
pub fn served_since(venue: Venue, base: Interval, now: i64) -> Option<Option<i64>> {
    const DAY: i64 = 86_400_000;
    let days = |n: i64| Some(Some(now - (n - 1) * DAY));
    match (venue, base) {
        (Venue::BingxPerp, Interval::M5) => days(45),
        (Venue::BingxPerp, Interval::M15) => days(100),
        (Venue::BingxPerp, Interval::H1) => Some(Some(1_714_348_800_000)),
        (Venue::BingxPerp, Interval::H4 | Interval::D1) => Some(None),
        (Venue::BingxSpot, Interval::M5 | Interval::M15) => days(45),
        (Venue::BingxSpot, Interval::H1 | Interval::H4) => days(365),
        _ => None,
    }
}

/// The source of an exchange's past bars, where tradoor reads them on the server.
pub fn kline_source(venue: Venue) -> Option<KlineSource> {
    Some(match venue {
        Venue::BinanceSpot | Venue::BinancePerp => KlineSource { page: binance::max_klines(venue), keeps: None, request: binance_request, parse: |_, b| binance::parse_klines(b) },
        Venue::BybitSpot | Venue::BybitPerp => KlineSource { page: bybit::MAX_KLINES, keeps: None, request: bybit_request, parse: |_, b| bybit::parse_klines(b) },
        Venue::OkxSpot | Venue::OkxPerp => KlineSource { page: okx::MAX_CANDLES, keeps: None, request: okx_request, parse: okx::parse_klines },
        Venue::BitgetSpot | Venue::BitgetPerp => KlineSource { page: bitget::MAX_CANDLES, keeps: None, request: bitget_request, parse: |_, b| bitget::parse_klines(b) },
        // Minutes a week (spot) or a year (perpetuals); the longer lengths each as `served_since` says.
        Venue::BingxSpot | Venue::BingxPerp => KlineSource { page: bingx::max_candles(venue), keeps: Some(Keeps::Days(if venue == Venue::BingxSpot { 7 } else { 365 })), request: bingx_request, parse: |_, b| bingx::parse_klines(b) },
        // Keeps its last 5,000 bars of each length: recorded forward, not filled back.
        Venue::HyperliquidPerp => KlineSource { page: hyperliquid::MAX_CANDLES, keeps: Some(Keeps::Bars(hyperliquid::MAX_CANDLES)), request: hyperliquid_request, parse: |_, b| hyperliquid::parse_klines(b) },
        Venue::CoinbaseSpot => KlineSource { page: coinbase::MAX_CANDLES, keeps: None, request: coinbase_request, parse: |_, b| coinbase::parse_klines(b) },
        // Not Kraken spot: it serves its latest 720 minutes, half a day, and a
        // day is written once it has closed, so half of each would be missing.
        Venue::KrakenPerp => KlineSource { page: kraken::FUTURES_CANDLES, keeps: None, request: kraken_request, parse: |_, b| kraken::parse_futures_klines(b) },
        Venue::BitstampSpot | Venue::BitstampPerp => KlineSource { page: bitstamp::MAX_CANDLES, keeps: None, request: bitstamp_request, parse: |_, b| bitstamp::parse_klines(b) },
        Venue::AsterSpot | Venue::AsterPerp => KlineSource { page: aster::max_candles(venue), keeps: None, request: aster_request, parse: |_, b| binance::parse_klines(b) },
        Venue::BitunixPerp => KlineSource { page: bitunix::MAX_CANDLES, keeps: None, request: bitunix_request, parse: |_, b| bitunix::parse_klines(b) },
        Venue::BlofinPerp => KlineSource { page: blofin::MAX_CANDLES, keeps: None, request: blofin_request, parse: |_, b| blofin::parse_klines(b) },
        Venue::BitfinexSpot | Venue::BitfinexPerp => KlineSource { page: bitfinex::MAX_CANDLES, keeps: None, request: bitfinex_request, parse: |_, b| bitfinex::parse_klines(b) },
        Venue::DeribitPerp => KlineSource { page: deribit::MAX_CANDLES, keeps: None, request: deribit_request, parse: |_, b| deribit::parse_klines(b) },
        Venue::UpbitSpot | Venue::BithumbSpot => KlineSource { page: upbit::MAX_CANDLES, keeps: None, request: upbit_request, parse: |_, b| upbit::parse_klines(b) },
        Venue::CryptocomSpot | Venue::CryptocomPerp => KlineSource { page: cryptocom::MAX_CANDLES, keeps: None, request: cryptocom_request, parse: |_, b| cryptocom::parse_klines(b) },
        Venue::HashkeySpot | Venue::HashkeyPerp => KlineSource { page: hashkey::MAX_CANDLES, keeps: None, request: hashkey_request, parse: hashkey::parse_klines },
        Venue::KucoinSpot => KlineSource { page: kucoin::SPOT_CANDLES, keeps: None, request: kucoin_request, parse: kucoin::parse_klines },
        Venue::KucoinPerp => KlineSource { page: kucoin::FUTURES_CANDLES, keeps: None, request: kucoin_request, parse: kucoin::parse_klines },
        // A month of minutes; hours and days go back further.
        Venue::MexcPerp => KlineSource { page: mexc::MAX_CANDLES, keeps: Some(Keeps::Bars(mexc::KEPT_MINUTES)), request: mexc_request, parse: |_, b| mexc::parse_klines(b) },
        Venue::PoloniexSpot | Venue::PoloniexPerp => KlineSource { page: poloniex::MAX_CANDLES, keeps: None, request: poloniex_request, parse: poloniex::parse_klines },
        Venue::HtxPerp => KlineSource { page: htx::MAX_CANDLES, keeps: None, request: htx_request, parse: |_, b| htx::parse_klines(b) },
        // Its latest 2,000 bars, a day and a half of minutes: enough for the
        // recorder to write each day as it closes, recorded forward.
        Venue::HtxSpot => KlineSource { page: htx::MAX_CANDLES, keeps: Some(Keeps::Bars(htx::MAX_CANDLES)), request: htx_request, parse: |_, b| htx::parse_klines(b) },
        Venue::LighterPerp => KlineSource { page: lighter::MAX_CANDLES, keeps: None, request: lighter_request, parse: |_, b| lighter::parse_klines(b) },
        Venue::NadoPerp => KlineSource { page: nado::MAX_CANDLES, keeps: None, request: nado_request, parse: |_, b| nado::parse_klines(b) },
        // Its last 10,000 bars of each length: a week of minutes, recorded forward.
        Venue::GateSpot | Venue::GatePerp => KlineSource { page: gate::max_candles(venue), keeps: Some(Keeps::Bars(gate::KEPT)), request: gate_request, parse: gate::parse_klines },
        _ => return None,
    })
}

/// Markets whose exchange name no rule gives.
const NAMED: [(Venue, &str, &str); 1] = [(Venue::HyperliquidPerp, "GOLDUSD", "xyz:GOLD")];

/// The exchange's own name for one of its markets from tradoor's (`BTCUSDT`),
/// for the coin markets whose quote is plain: `BTC-USDT-SWAP` at OKX, `BTC-USDT`
/// at BingX, `BTC` at Hyperliquid. Others keep tradoor's; a market named
/// otherwise is given its name by hand (`tradoor-backfill --native`).
pub fn native_name(venue: Venue, symbol: &str) -> String {
    // A deployer's market at Hyperliquid is named with its deployer.
    if let Some((_, _, name)) = NAMED.iter().find(|(v, s, _)| *v == venue && *s == symbol) {
        return name.to_string();
    }
    let split = ["USDT", "USDC", "USD"].iter().find_map(|q| symbol.strip_suffix(q).filter(|b| !b.is_empty()).map(|b| (b, *q)));
    match (venue, split) {
        (Venue::OkxPerp, Some((base, quote))) => format!("{base}-{quote}-SWAP"),
        (Venue::OkxSpot | Venue::BingxSpot | Venue::BingxPerp | Venue::CoinbaseSpot, Some((base, quote))) => format!("{base}-{quote}"),
        (Venue::HyperliquidPerp, Some((base, _))) => base.to_string(),
        (Venue::BitstampSpot, _) => symbol.to_lowercase(),
        (Venue::BitstampPerp, _) => format!("{}-perp", symbol.to_lowercase()),
        // Kraken spells bitcoin XBT.
        (Venue::KrakenPerp, Some((base, "USD"))) => format!("PF_{}USD", if base == "BTC" { "XBT" } else { base }),
        _ => symbol.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn market(id: &str) -> MarketRef {
        MarketRef::parse(id).unwrap()
    }

    #[test]
    fn every_server_source_asks_one_page_for_one_window() {
        let (from, to) = (1_700_000_000_000, 1_700_000_000_000 + 99 * 60_000);
        let ask = |id: &str| {
            let m = market(id);
            let source = kline_source(m.venue).unwrap();
            (source.request)(&m, &native_name(m.venue, &m.symbol), Interval::M1, from, to, 100).unwrap()
        };
        assert_eq!(ask("binance-perp:BTCUSDT").url(), "https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1m&limit=100&startTime=1700000000000&endTime=1700005940000");
        assert_eq!(ask("okx-perp:BTCUSDT").url(), "https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT-SWAP&bar=1m&limit=100&after=1700005940001");
        assert!(ask("bitget-spot:BTCUSDT").url().contains("symbol=BTCUSDT&granularity=1min&limit=100&endTime=1700005940001"));
        assert!(ask("bingx-perp:BTCUSDT").url().contains("symbol=BTC-USDT&interval=1m&limit=100&endTime=1700005920000"));
        let Request::Post { body, .. } = ask("hyperliquid-perp:BTCUSD") else { panic!("Hyperliquid is asked by POST") };
        assert!(body.contains("\"coin\":\"BTC\""));
        assert!(kline_source(Venue::Index).is_none());
    }

    #[test]
    fn native_names_of_plain_coin_markets() {
        assert_eq!(native_name(Venue::OkxPerp, "ETHUSDC"), "ETH-USDC-SWAP");
        assert_eq!(native_name(Venue::OkxSpot, "SOLUSDT"), "SOL-USDT");
        assert_eq!(native_name(Venue::BitgetPerp, "BTCUSDT"), "BTCUSDT");
        assert_eq!(native_name(Venue::HyperliquidPerp, "HYPEUSD"), "HYPE");
        assert_eq!(native_name(Venue::HyperliquidPerp, "GOLDUSD"), "xyz:GOLD");
        assert_eq!(native_name(Venue::KrakenPerp, "BTCUSD"), "PF_XBTUSD");
        assert_eq!(native_name(Venue::BitstampPerp, "BTCUSD"), "btcusd-perp");
    }

    /// The first bar of each exchange's answer, as the probe of 2026-12-10 saw it.
    #[test]
    fn every_exchange_reads_to_coins_oldest_first() {
        let read = |venue: Venue, body: &str| {
            let k = (kline_source(venue).unwrap().parse)(venue, body).unwrap();
            assert!(k.windows(2).all(|w| w[0].open_time < w[1].open_time), "{venue:?} oldest first");
            let f = &k[0];
            (f.open_time, f.open.clone(), f.high.clone(), f.low.clone(), f.close.clone(), f.volume.clone())
        };
        let t = |s: &[&str]| (s[0].parse::<i64>().unwrap(), s[1].to_string(), s[2].to_string(), s[3].to_string(), s[4].to_string(), s[5].to_string());
        assert_eq!(read(Venue::BitunixPerp, r#"{"code":0,"data":[{"open":"103600","high":"103650","low":"103590","close":"103610","quoteVol":"1","baseVol":"2.5","time":"1762360500000"},{"open":"103564.6","high":"103600.1","low":"103508.1","close":"103592.8","quoteVol":"1071453.12458","baseVol":"10.3452","time":"1762360440000"}]}"#), t(&["1762360440000", "103564.6", "103600.1", "103508.1", "103592.8", "10.3452"]));
        assert_eq!(read(Venue::BlofinPerp, r#"{"code":"0","data":[["1762434840000","102870.3","102880","102863.2","102863.5","2614","2.6146","268955.37179","1"]]}"#), t(&["1762434840000", "102870.3", "102880", "102863.2", "102863.5", "2.6146"]));
        assert_eq!(read(Venue::BitfinexSpot, "[[1762348500000,102660,102590,102660,102570,0.045070900000000004]]"), t(&["1762348500000", "102660", "102660", "102570", "102590", "0.0450709"]));
        assert_eq!(read(Venue::DeribitPerp, r#"{"result":{"ticks":[1762348500000],"open":[102400.5],"high":[102450],"low":[102380],"close":[102420],"volume":[7.26533902],"status":"ok"}}"#), t(&["1762348500000", "102400.5", "102450", "102380", "102420", "7.26533902"]));
        assert_eq!(read(Venue::UpbitSpot, r#"[{"market":"KRW-BTC","candle_date_time_utc":"2025-11-05T16:35:00","opening_price":155002000.0,"high_price":155100000.0,"low_price":154900000.0,"trade_price":155000000.0,"candle_acc_trade_volume":0.5},{"market":"KRW-BTC","candle_date_time_utc":"2025-11-05T16:34:00","opening_price":155002000.0,"high_price":155050000.0,"low_price":154950000.0,"trade_price":155010000.0,"candle_acc_trade_volume":1.23456789}]"#), t(&["1762360440000", "155002000", "155050000", "154950000", "155010000", "1.23456789"]));
        assert_eq!(read(Venue::CryptocomPerp, r#"{"code":0,"result":{"data":[{"o":"102492.1","h":"102499.0","l":"102405.1","c":"102421.5","v":"19.0743","t":1762348500000}]}}"#), t(&["1762348500000", "102492.1", "102499.0", "102405.1", "102421.5", "19.0743"]));
        assert_eq!(read(Venue::HashkeyPerp, r#"[[1762348500000,"102383.4","102383.4","102383.4","102383.4","1",0,"102.3834",1,"1","102.3834"]]"#).5, "0.001", "a perpetual's coins are its turnover over the close");
        assert_eq!(read(Venue::KucoinSpot, r#"{"code":"200000","data":[["1762438380","102966","103048.3","103048.3","102927.9","4.17645713","430121.341499508"]]}"#), t(&["1762438380000", "102966", "103048.3", "102927.9", "103048.3", "4.17645713"]));
        assert_eq!(read(Venue::KucoinPerp, r#"{"code":"200000","data":[[1762348500000,102480.3,102482.6,102393.9,102416.0,5990,613558.1057]]}"#).5, "5.99084231");
        assert_eq!(read(Venue::MexcPerp, r#"{"success":true,"code":0,"data":{"time":[1795180620],"open":[61553.4],"close":[61599.8],"high":[61600],"low":[61550],"vol":[1000],"amount":[615998.0]}}"#), t(&["1795180620000", "61553.4", "61600", "61550", "61599.8", "10"]));
        assert_eq!(read(Venue::PoloniexSpot, r#"[["102415.21","102496.47","102488.08","102415.21","1498277.14","14.624102","692860.25","6.762772",978,1762348560000,"102452.59","MINUTE_1",1762348500000,1762348559999]]"#), t(&["1762348500000", "102488.08", "102496.47", "102415.21", "102415.21", "14.624102"]));
        assert_eq!(read(Venue::PoloniexPerp, r#"{"code":200,"data":[["102382.92","102454.32","102454.32","102382.92","1023.8292","10","5","1762348500000","1762348559999"]]}"#).5, "0.01");
        assert_eq!(read(Venue::HtxPerp, r#"{"status":"ok","data":[{"id":1762348500,"open":102456.7,"close":102379.0,"high":102456.7,"low":102379.0,"amount":5.996,"vol":5996,"trade_turnover":614037.1258}]}"#), t(&["1762348500000", "102456.7", "102456.7", "102379", "102379", "5.996"]));
        assert_eq!(read(Venue::LighterPerp, r#"{"code":200,"c":[{"t":1762348440000,"o":102539.1,"h":102556.5,"l":102508.3,"c":102524.6,"v":19.18897,"V":1967492.799124,"i":394723452}]}"#), t(&["1762348440000", "102539.1", "102556.5", "102508.3", "102524.6", "19.18897"]));
        assert_eq!(read(Venue::NadoPerp, r#"{"candlesticks":[{"product_id":2,"granularity":60,"timestamp":"1762348560","open_x18":"102377800000000002910336","high_x18":"102423000000000000000000","low_x18":"102305500000000000000000","close_x18":"102400000000000000000000","volume":"460100000000000000"}]}"#), t(&["1762348560000", "102377.8", "102423", "102305.5", "102400", "0.4601"]));
        assert_eq!(read(Venue::GatePerp, r#"[{"o":"46382.8","v":1445136,"t":1796649360,"c":"46499.4","l":"46379.5","h":"46499.9","sum":"6711934.50152"}]"#).5, "144.34453996");
        assert_eq!(read(Venue::GateSpot, r#"[["1796649360","1686491.80501580","46518.5","46522.1","46393.6","46408.1","36.28415200","true"]]"#), t(&["1796649360000", "46408.1", "46522.1", "46393.6", "46518.5", "36.284152"]));
        assert_eq!(read(Venue::AsterPerp, r#"[[1762348500000,"102456.5","102456.6","102373.0","102385.8","34.673",1762348559999,"3550290.2623",1308,"17.035","1744268.9483","0"]]"#).5, "34.673");
        // Refusals are errors, never an empty page.
        assert!((kline_source(Venue::MexcPerp).unwrap().parse)(Venue::MexcPerp, r#"{"success":false,"code":600,"message":"bad"}"#).is_err());
        assert!((kline_source(Venue::DeribitPerp).unwrap().parse)(Venue::DeribitPerp, r#"{"error":{"message":"bad"}}"#).is_err());
        // Bithumb's days open in Seoul: rolled up from its minutes instead.
        assert!(upbit::klines_url("api.bithumb.com", "KRW-BTC", Interval::D1, 0).is_none());
        assert_eq!(upbit::klines_url("api.upbit.com", "KRW-BTC", Interval::M1, 1_762_360_440_000).unwrap(), "https://api.upbit.com/v1/candles/minutes/1?market=KRW-BTC&count=200&to=2025-11-05T16:34:01");
    }
}
