//! The exchanges, for browsers that cannot reach them.
//!
//! The browser talks to the exchanges itself; this server is not on that
//! path. But on networks that block the exchanges' names — a phone on an
//! Indonesian carrier — the browser gets nowhere, while this server, looking
//! names up over HTTPS, still does. So the page falls back to these two routes:
//! the handful of REST calls charts make, and the public market streams. Both
//! are allow-listed: this is a way to the exchanges' market data, not a proxy.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::ws::{Message as ClientMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::Semaphore;
use tokio_tungstenite::tungstenite::Message as UpstreamMessage;
use tradoor_limits::Limited;

use crate::api::{ApiError, AppState};
use crate::limits;
use crate::dns::Doh;

/// REST calls a chart makes, by host and exact path — or by a prefix ending
/// in `/`, where the market is part of the path (Kraken Futures' charts).
/// Hyperliquid's are POSTs and are not relayed.
const REST: [(&str, &[&str]); 32] = [
    // `depth`: the order book a DOM lays the stream's changes over. `fundingRate` and the
    // others' funding histories: what a backtest pays on a perpetual.
    // `exchangeInfo`, `ticker/bookTicker`, `time`, and the like below: the order system's markets, best prices and clock.
    ("api.binance.com", &["/api/v3/klines", "/api/v3/ping", "/api/v3/depth", "/api/v3/exchangeInfo", "/api/v3/ticker/bookTicker"]),
    ("data-api.binance.vision", &["/api/v3/klines", "/api/v3/ping", "/api/v3/depth"]),
    ("fapi.binance.com", &["/fapi/v1/klines", "/fapi/v1/ping", "/fapi/v1/depth", "/fapi/v1/fundingRate", "/fapi/v1/exchangeInfo", "/fapi/v1/ticker/bookTicker", "/fapi/v1/time"]),
    ("api.bybit.com", &["/v5/market/kline", "/v5/market/time", "/v5/market/funding/history", "/v5/market/instruments-info", "/v5/market/tickers"]),
    // `instruments`: the coins in a swap contract, which its sizes count.
    ("www.okx.com", &["/api/v5/market/candles", "/api/v5/market/history-candles", "/api/v5/public/instruments", "/api/v5/public/funding-rate-history"]),
    // OKX's address for its API: the order system's.
    ("openapi.okx.com", &["/api/v5/market/candles", "/api/v5/market/ticker", "/api/v5/public/instruments", "/api/v5/public/time"]),
    // The v3 three: the order system's markets, bars and ticker on Bitget's unified account.
    ("api.bitget.com", &["/api/v2/spot/market/candles", "/api/v2/spot/market/history-candles", "/api/v2/mix/market/candles", "/api/v2/mix/market/history-candles", "/api/v2/mix/market/history-fund-rate", "/api/v3/market/instruments", "/api/v3/market/candles", "/api/v3/market/tickers"]),
    ("api.kraken.com", &["/0/public/OHLC"]),
    ("futures.kraken.com", &["/api/charts/v1/trade/"]),
    ("mainnet.zklighter.elliot.ai", &["/api/v1/candles"]),
    // `contracts/`: the coins in one, which its sizes count.
    ("api.gateio.ws", &["/api/v4/spot/candlesticks", "/api/v4/futures/usdt/candlesticks", "/api/v4/futures/usdt/contracts/"]),
    // `depth`: the order book a DOM lays the stream's changes over, as on Binance.
    ("fapi.asterdex.com", &["/fapi/v1/klines", "/fapi/v1/depth"]),
    ("sapi.asterdex.com", &["/api/v1/klines", "/api/v1/depth"]),
    ("api.huobi.pro", &["/market/history/kline"]),
    ("api.hbdm.com", &["/linear-swap-ex/market/history/kline"]),
    // These two answer no browser, so their charts always come through here.
    ("api-pub.bitfinex.com", &["/v2/candles/"]),
    ("www.deribit.com", &["/api/v2/public/get_tradingview_chart_data"]),
    ("api.exchange.coinbase.com", &["/products/"]),
    ("www.bitstamp.net", &["/api/v2/ohlc/"]),
    // Refuses any request a page makes: a BingX chart's bars, and a backtest's funding, come through here. The rest is
    // the order system's: its markets, best prices, funding and clock, on the real exchange and its demo.
    (
        "open-api.bingx.com",
        &[
            "/openApi/swap/v3/quote/klines", "/openApi/spot/v2/market/kline", "/openApi/swap/v2/quote/fundingRate", "/openApi/swap/v2/quote/contracts", "/openApi/swap/v2/quote/bookTicker",
            "/openApi/swap/v2/quote/premiumIndex", "/openApi/swap/v2/server/time", "/openApi/spot/v1/common/symbols", "/openApi/spot/v1/ticker/bookTicker", "/openApi/spot/v2/ticker/price",
        ],
    ),
    ("open-api-vst.bingx.com", &["/openApi/swap/v3/quote/klines", "/openApi/swap/v2/quote/contracts", "/openApi/swap/v2/quote/bookTicker", "/openApi/swap/v2/server/time"]),
    // `instruments`: the coins in a contract, which a tape and a DOM scale sizes by.
    ("openapi.blofin.com", &["/api/v1/market/candles", "/api/v1/market/instruments", "/api/v1/market/funding-rate-history"]),
    // Answers no page: a Bitunix chart's bars, and a backtest's funding, come through here, and what the order system
    // needs of its markets.
    ("fapi.bitunix.com", &["/api/v1/futures/market/kline", "/api/v1/futures/market/get_funding_rate_history", "/api/v1/futures/market/trading_pairs", "/api/v1/futures/market/tickers", "/api/v1/futures/market/depth", "/api/v1/futures/market/funding_rate", "/api/v1/futures/position/get_position_tiers"]),
    ("api.upbit.com", &["/v1/candles/"]),
    ("api.bithumb.com", &["/v1/candles/"]),
    // Neither answers a page. `contracts/`: the coins in one, which its sizes count.
    ("api.kucoin.com", &["/api/v1/market/candles"]),
    ("api-futures.kucoin.com", &["/api/v1/kline/query", "/api/v1/contracts/"]),
    ("api.crypto.com", &["/exchange/v1/public/get-candlestick"]),
    // `exchangeInfo`: the coins in a contract.
    ("api-glb.hashkey.com", &["/quote/v1/klines", "/api/v1/exchangeInfo"]),
    // Answers no page. `detail`: the coins in a contract.
    ("contract.mexc.com", &["/api/v1/contract/kline/", "/api/v1/contract/detail"]),
    ("api.orderly.org", &["/v1/tv/history"]),
    // Answers no page. `allInstruments`: the coins in a contract.
    ("api.poloniex.com", &["/markets/", "/v3/market/candles", "/v3/market/allInstruments"]),
];
/// The relayed calls that are POSTs, by host and path, and what their body
/// must start with: Nado's candles, which refuse a page's own POST.
const REST_POST: [(&str, &str, &str); 1] = [("api.prod.nado.xyz", "/archive/v1", "{\"candlesticks\":")];
/// A relayed POST's body is a short query.
const MAX_POST: usize = 1024;
/// How long a relayed call waits for room in the server's share of its exchange.
const RELAY_PATIENCE: Duration = Duration::from_secs(2);
/// Upstream responses larger than this are refused: a kline page is a few hundred kilobytes.
const MAX_BODY: usize = 8 * 1024 * 1024;
/// What a browser may send up a relayed stream: Binance takes five messages a
/// second on a connection, and an address that keeps sending more is banned —
/// this server's, and with it every chart and recorder. Past this they wait.
const UP_PER_SECOND: usize = 5;
/// A subscribe frame is a few kilobytes at most.
const MAX_UP_MESSAGE: usize = 64 * 1024;

/// The public market streams, by venue or — where an exchange splits them over
/// several sockets — by socket.
fn stream_url(venue: &str) -> Option<&'static str> {
    Some(match venue {
        "binance-spot" => "wss://stream.binance.com:9443/ws",
        "binance-perp" => "wss://fstream.binance.com/market/ws",
        // The futures order book is on `public`, not `market`.
        "binance-perp-book" => "wss://fstream.binance.com/public/ws",
        "bybit-spot" => "wss://stream.bybit.com/v5/public/spot",
        "bybit-perp" => "wss://stream.bybit.com/v5/public/linear",
        "okx-business" => "wss://ws.okx.com/ws/v5/business",
        "okx-public" => "wss://ws.okx.com/ws/v5/public",
        "bitget" => "wss://ws.bitget.com/v2/ws/public",
        // The order system's: Bitget's unified account (API v3), real and demo.
        "bitget-uta" => "wss://ws.bitget.com/v3/ws/public",
        "bitget-uta-demo" => "wss://wspap.bitget.com/v3/ws/public",
        "hyperliquid" => "wss://api.hyperliquid.xyz/ws",
        "kraken-spot" => "wss://ws.kraken.com/v2",
        "kraken-perp" => "wss://futures.kraken.com/ws/v1",
        "lighter" => "wss://mainnet.zklighter.elliot.ai/stream",
        "gate-spot" => "wss://api.gateio.ws/ws/v4/",
        "gate-perp" => "wss://fx-ws.gateio.ws/v4/ws/usdt",
        "aster-spot" => "wss://sstream.asterdex.com/ws",
        "aster-perp" => "wss://fstream.asterdex.com/ws",
        "htx-spot" => "wss://api.huobi.pro/ws",
        "htx-perp" => "wss://api.hbdm.com/linear-swap-ws",
        "bitfinex-spot" | "bitfinex-perp" => "wss://api-pub.bitfinex.com/ws/2",
        "deribit-perp" => "wss://www.deribit.com/ws/api/v2",
        "coinbase-spot" => "wss://ws-feed.exchange.coinbase.com",
        "bitstamp-spot" | "bitstamp-perp" => "wss://ws.bitstamp.net",
        "bingx-spot" => "wss://open-api-ws.bingx.com/market",
        "bingx-perp" => "wss://open-api-swap.bingx.com/swap-market",
        "blofin-perp" => "wss://openapi.blofin.com/ws/public",
        "bitunix-perp" => "wss://fapi.bitunix.com/public/",
        "upbit-spot" => "wss://api.upbit.com/websocket/v1",
        "bithumb-spot" => "wss://ws-api.bithumb.com/websocket/v1",
        // A token first (see dns): KuCoin's sockets reach a page only this way.
        "kucoin-spot" => "bullet:https://api.kucoin.com/api/v1/bullet-public",
        "kucoin-perp" => "bullet:https://api-futures.kucoin.com/api/v1/bullet-public",
        "cryptocom-spot" | "cryptocom-perp" => "wss://stream.crypto.com/exchange/v1/market",
        "hashkey-spot" | "hashkey-perp" => "wss://stream-glb.hashkey.com/quote/ws/v1",
        "mexc-perp" => "wss://contract.mexc.com/edge",
        "woofi-perp" => "wss://ws-evm.orderly.org/ws/stream/tradoor",
        "poloniex-spot" => "wss://ws.poloniex.com/ws/public",
        "poloniex-perp" => "wss://ws.poloniex.com/ws/v3/public",
        _ => return None,
    })
}

pub struct Relay {
    pub doh: Arc<Doh>,
    http: reqwest::Client,
    /// Streams relayed at once; past this, a browser keeps retrying its own route.
    streams: Semaphore,
    /// Recent answers by call, handed to everyone who asks the same within ANSWER_FOR.
    answers: Mutex<Answers>,
    /// One lock per call in flight: the same call asked at once goes to the exchange once.
    flights: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

/// How long an exchange's answer is handed out again. A chart opening asks
/// the same candles as everyone opening it with it; two seconds is less than
/// any chart waits between its own refreshes.
const ANSWER_FOR: Duration = Duration::from_secs(2);
/// Calls kept at most.
const ANSWERS_KEPT: usize = 2_000;
/// And their bodies' size together: a kline page is a few hundred kilobytes, so this
/// is hundreds of them, and the one bound on what a flood of large ones can hold.
const ANSWERS_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone)]
struct Kept {
    at: Instant,
    status: StatusCode,
    content_type: Option<String>,
    body: axum::body::Bytes,
}

#[derive(Default)]
struct Answers {
    by: HashMap<String, Kept>,
    bytes: usize,
}

impl Answers {
    fn recent(&self, key: &str, now: Instant) -> Option<Kept> {
        self.by.get(key).filter(|k| now.duration_since(k.at) < ANSWER_FOR).cloned()
    }

    /// Those past their time let go as each new one comes — the answers of two
    /// seconds are few — and one there is no room for is not kept.
    fn keep(&mut self, key: String, kept: Kept) {
        let now = kept.at;
        self.by.retain(|_, k| now.duration_since(k.at) < ANSWER_FOR);
        self.by.remove(&key);
        self.bytes = self.by.values().map(|k| k.body.len()).sum();
        if self.by.len() < ANSWERS_KEPT && self.bytes + kept.body.len() <= ANSWERS_BYTES {
            self.bytes += kept.body.len();
            self.by.insert(key, kept);
        }
    }
}

impl Relay {
    pub fn new(doh: Arc<Doh>) -> anyhow::Result<Arc<Self>> {
        // A market data call answers; it never sends the server on elsewhere.
        let http = reqwest::Client::builder()
            .dns_resolver(doh.resolver())
            .user_agent(concat!("tradoor/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Arc::new(Self { doh, http, streams: Semaphore::new(500), answers: Mutex::new(Answers::default()), flights: Mutex::new(HashMap::new()) }))
    }
}

/// Whether `url` is one of the REST calls relayed.
pub fn allowed_rest(url: &reqwest::Url) -> bool {
    // The URL is parsed, so `..` is already resolved out of the path a prefix is matched against.
    url.scheme() == "https" && url.port().is_none() && REST.iter().any(|(host, paths)| url.host_str() == Some(*host) && paths.iter().any(|p| if p.ends_with('/') { url.path().starts_with(p) && url.path().len() > p.len() } else { url.path() == *p }))
}

#[derive(Deserialize)]
pub struct RestQuery {
    url: String,
}

/// `GET /api/relay/rest?url=…`: the exchange's answer, status and body as they came.
pub async fn rest(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<RestQuery>) -> Result<Response, ApiError> {
    let url = reqwest::Url::parse(&q.url).map_err(|_| ApiError::bad_request("not a URL"))?;
    if !allowed_rest(&url) {
        return Err(ApiError(StatusCode::FORBIDDEN, "only the exchanges' market data calls are relayed".into()));
    }
    forward(&state, limits::client(&headers), url, None).await
}

/// Whether `url` and `body` are one of the POSTs relayed.
pub fn allowed_post(url: &reqwest::Url, body: &[u8]) -> bool {
    url.scheme() == "https" && url.port().is_none() && url.query().is_none() && body.len() <= MAX_POST && REST_POST.iter().any(|(host, path, start)| url.host_str() == Some(*host) && url.path() == *path && body.starts_with(start.as_bytes()))
}

/// `POST /api/relay/rest?url=…`: the same, for the few market data calls that are POSTs.
pub async fn rest_post(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<RestQuery>, body: axum::body::Bytes) -> Result<Response, ApiError> {
    let url = reqwest::Url::parse(&q.url).map_err(|_| ApiError::bad_request("not a URL"))?;
    if !allowed_post(&url, &body) {
        return Err(ApiError(StatusCode::FORBIDDEN, "only the exchanges' market data calls are relayed".into()));
    }
    forward(&state, limits::client(&headers), url, Some(body)).await
}

async fn forward(state: &AppState, address: Option<String>, url: reqwest::Url, post: Option<axum::body::Bytes>) -> Result<Response, ApiError> {
    let relay = &state.relay;
    let key = match &post {
        Some(body) => format!("POST {url} {}", String::from_utf8_lossy(body)),
        None => url.to_string(),
    };
    if let Some(kept) = relay.recent(&key) {
        return Ok(answer(kept));
    }
    // Whoever asks the same while this call is out waits for its answer.
    let flight = relay.flight(&key).ok_or_else(|| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "relay".into()))?;
    let _turn = flight.lock().await;
    if let Some(kept) = relay.recent(&key) {
        return Ok(answer(kept));
    }
    // Everyone's relayed calls to one exchange together stay well under what it would ban this server for.
    let rate = match url.host_str() {
        Some("api-pub.bitfinex.com") => limits::RELAY_BITFINEX,
        Some("open-api.bingx.com" | "open-api-vst.bingx.com") => limits::RELAY_BINGX,
        _ => limits::RELAY_HOST,
    };
    if !state.limits.take_shared(rate, url.host_str().unwrap_or_default(), address.as_deref()) {
        return Ok(limits::too_many("relayed calls to this exchange"));
    }
    let request = match post {
        // Nado's archive refuses a call whose Accept-Encoding names no compression; this names one and takes none.
        Some(body) => relay.http.post(url).header(header::CONTENT_TYPE, "application/json").header(header::ACCEPT_ENCODING, "gzip;q=0, identity").body(body),
        None => relay.http.get(url),
    };
    // And within the server's share of the exchange, with everything else it asks there (tradoor_limits).
    let mut upstream = match request.send_limited_within(RELAY_PATIENCE).await {
        Ok(upstream) => upstream,
        Err(e) if e.is_held() => return Ok(limits::too_many("calls to this exchange, which is held back to keep this server inside its limits")),
        Err(e) => return Err(ApiError(StatusCode::BAD_GATEWAY, format!("the exchange could not be reached: {e}"))),
    };
    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let content_type = upstream.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_string);
    // Counted as it comes: one too large is dropped at the limit, not held whole first.
    let mut body = Vec::with_capacity(upstream.content_length().map_or(0, |n| (n as usize).min(MAX_BODY)));
    while let Some(part) = upstream.chunk().await.map_err(|e| ApiError(StatusCode::BAD_GATEWAY, format!("the exchange's answer broke off: {e}")))? {
        if body.len() + part.len() > MAX_BODY {
            return Err(ApiError(StatusCode::BAD_GATEWAY, "the exchange's answer was too large to relay".into()));
        }
        body.extend_from_slice(&part);
    }
    let kept = Kept { at: Instant::now(), status, content_type, body: body.into() };
    if status == StatusCode::OK {
        relay.keep(key, kept.clone());
    }
    Ok(answer(kept))
}

impl Relay {
    fn recent(&self, key: &str) -> Option<Kept> {
        self.answers.lock().ok()?.recent(key, Instant::now())
    }

    fn keep(&self, key: String, kept: Kept) {
        if let Ok(mut answers) = self.answers.lock() {
            answers.keep(key, kept);
        }
    }

    /// The lock of one call, made if none is out. Those no call holds or waits on any
    /// more go first: a call refused or failed leaves its own behind.
    fn flight(&self, key: &str) -> Option<Arc<tokio::sync::Mutex<()>>> {
        let mut flights = self.flights.lock().ok()?;
        if flights.len() > 64 {
            flights.retain(|_, f| Arc::strong_count(f) > 1);
        }
        Some(flights.entry(key.to_string()).or_default().clone())
    }
}

fn answer(kept: Kept) -> Response {
    let mut res = Response::new(Body::from(kept.body));
    *res.status_mut() = kept.status;
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Some(ct) = kept.content_type.and_then(|ct| HeaderValue::from_str(&ct).ok()) {
        headers.insert(header::CONTENT_TYPE, ct);
    }
    res
}

#[derive(Deserialize)]
pub struct StreamQuery {
    venue: String,
}

/// `GET /api/relay/ws?venue=binance-perp`: the venue's public stream, frame for frame.
pub async fn ws(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<StreamQuery>, upgrade: WebSocketUpgrade) -> Response {
    let Some(url) = stream_url(&q.venue) else {
        return ApiError::bad_request("an unknown venue").into_response();
    };
    // One address may hold a page's worth of streams, not the server's all.
    let address = limits::client(&headers);
    let held = match &address {
        Some(ip) => match state.limits.hold("relay-ws", ip, limits::RELAY_STREAMS) {
            Some(held) => Some(held),
            None => return limits::too_many("relayed streams open"),
        },
        None => None,
    };
    // Everyone's relayed connections to one exchange together, well inside what it bans an address for.
    if !state.limits.take_shared(limits::RELAY_HOST_OPENS, url, address.as_deref()) {
        return limits::too_many("relayed streams opened to this exchange");
    }
    let relay = state.relay.clone();
    upgrade.max_message_size(MAX_UP_MESSAGE).max_frame_size(MAX_UP_MESSAGE).on_upgrade(move |client| async move {
        let _held = held;
        let Ok(_permit) = relay.streams.try_acquire() else { return };
        pipe(client, &relay.doh, url).await;
    })
}

/// Frames both ways until either side closes. The browser's hub subscribes and
/// pings as it would directly; this only carries.
pub(crate) async fn pipe(client: WebSocket, doh: &Doh, url: &str) {
    let upstream = match doh.connect_ws(url).await {
        Ok(ws) => ws,
        Err(e) => {
            tracing::warn!(url, error = %e, "relayed stream could not connect");
            return;
        }
    };
    let (mut up_tx, mut up_rx) = upstream.split();
    let (mut client_tx, mut client_rx) = client.split();
    let mut pace = Pace::default();
    loop {
        tokio::select! {
            frame = client_rx.next() => match frame {
                Some(Ok(ClientMessage::Text(text))) => {
                    tokio::time::sleep(pace.wait(Instant::now())).await;
                    if up_tx.send(UpstreamMessage::text(text.as_str())).await.is_err() {
                        break;
                    }
                }
                Some(Ok(ClientMessage::Binary(bytes))) => {
                    tokio::time::sleep(pace.wait(Instant::now())).await;
                    if up_tx.send(UpstreamMessage::binary(bytes)).await.is_err() {
                        break;
                    }
                }
                Some(Ok(ClientMessage::Ping(_) | ClientMessage::Pong(_))) => {}
                _ => break,
            },
            frame = up_rx.next() => match frame {
                Some(Ok(UpstreamMessage::Text(text))) => {
                    if client_tx.send(ClientMessage::text(text.as_str())).await.is_err() {
                        break;
                    }
                }
                Some(Ok(UpstreamMessage::Binary(bytes))) => {
                    if client_tx.send(ClientMessage::binary(bytes)).await.is_err() {
                        break;
                    }
                }
                Some(Ok(UpstreamMessage::Ping(_) | UpstreamMessage::Pong(_) | UpstreamMessage::Frame(_))) => {}
                _ => break,
            },
        }
    }
    let _ = up_tx.close().await;
    let _ = client_tx.close().await;
}

/// When the next message up may go: at most `UP_PER_SECOND` in any second.
#[derive(Default)]
struct Pace {
    sent: VecDeque<Instant>,
}

impl Pace {
    /// How long to wait before sending one more, noting it as sent then.
    fn wait(&mut self, now: Instant) -> Duration {
        while self.sent.front().is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(1)) {
            self.sent.pop_front();
        }
        let at = if self.sent.len() < UP_PER_SECOND { now } else { self.sent.pop_front().map_or(now, |t| t + Duration::from_secs(1)) };
        self.sent.push_back(at);
        at.saturating_duration_since(now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_relayed_stream_sends_up_at_most_five_messages_a_second() {
        let mut pace = Pace::default();
        let t0 = Instant::now();
        assert!((0..5).all(|_| pace.wait(t0).is_zero()), "a page's first frames go at once");
        assert_eq!(pace.wait(t0), Duration::from_secs(1), "the sixth waits for the first to be a second old");
        assert_eq!(pace.wait(t0), Duration::from_secs(1));
        let later = t0 + Duration::from_secs(3);
        assert!(pace.wait(later).is_zero(), "a quiet stream sends again at once");
        let mut flood = Pace::default();
        let waits: Vec<Duration> = (0..20).map(|_| flood.wait(t0)).collect();
        assert_eq!(waits[19], Duration::from_secs(3), "twenty at once go five a second: the last three seconds on");
    }

    #[test]
    fn answers_past_their_time_go_and_large_ones_have_a_bound() {
        let kept = |at: Instant, bytes: usize| Kept { at, status: StatusCode::OK, content_type: None, body: vec![0u8; bytes].into() };
        let t0 = Instant::now();
        let mut answers = Answers::default();
        for i in 0..20 {
            answers.keep(format!("a{i}"), kept(t0, MAX_BODY));
        }
        assert_eq!((answers.by.len(), answers.bytes), (8, ANSWERS_BYTES), "as many as fit, and no more");
        assert!(answers.recent("a0", t0).is_some() && answers.recent("a19", t0).is_none());
        answers.keep("a0".into(), kept(t0, 10));
        assert_eq!(answers.bytes, 7 * MAX_BODY + 10, "one asked again takes its old one's place");
        let later = t0 + ANSWER_FOR;
        assert!(answers.recent("a0", later).is_none());
        answers.keep("b".into(), kept(later, 1_000));
        assert_eq!((answers.by.len(), answers.bytes), (1, 1_000), "the old ones are let go by the next to come");
    }

    #[test]
    fn only_market_data_calls_are_relayed() {
        let ok = |u: &str| allowed_rest(&reqwest::Url::parse(u).unwrap());
        assert!(ok("https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1m&limit=1000"));
        assert!(ok("https://api.bybit.com/v5/market/kline?category=linear&symbol=BTCUSDT&interval=1"));
        assert!(ok("https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&startTime=0&limit=1000"), "funding history, for a backtest");
        assert!(!ok("https://fapi.binance.com/fapi/v1/order"), "no trading endpoints");
        assert!(!ok("https://evil.example/fapi/v1/klines"), "no other hosts");
        assert!(!ok("http://fapi.binance.com/fapi/v1/klines"), "https only");
        assert!(!ok("https://fapi.binance.com:8443/fapi/v1/klines"), "no other ports");
        assert!(!ok("https://fapi.binance.com/fapi/v1/klines/../order"), "the path must match exactly");
        assert!(ok("https://futures.kraken.com/api/charts/v1/trade/PF_XBTUSD/1h?from=1"));
        assert!(!ok("https://futures.kraken.com/api/charts/v1/trade/../../derivatives/api/v3/sendorder"), "a prefix after `..` is resolved");
        assert!(ok("https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT&bar=1H"));
        assert!(!ok("https://www.okx.com/api/v5/trade/order"));
        // The order system's markets, prices and clock where a network blocks the exchange; its orders go another way.
        for u in ["https://fapi.binance.com/fapi/v1/exchangeInfo", "https://api.binance.com/api/v3/exchangeInfo?symbolStatus=TRADING", "https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000", "https://openapi.okx.com/api/v5/public/instruments?instType=SWAP"] {
            assert!(ok(u), "{u}");
        }
        assert!(!ok("https://openapi.okx.com/api/v5/trade/order") && !ok("https://api.bybit.com/v5/order/create"));
        assert!(ok("https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=1000"));
        assert!(ok("https://open-api.bingx.com/openApi/swap/v3/quote/klines?symbol=BTC-USDT&interval=1h&limit=1000"));
        assert!(ok("https://openapi.blofin.com/api/v1/market/candles?instId=BTC-USDT&bar=1H&limit=1440"));
        assert!(!ok("https://openapi.blofin.com/api/v1/account/balance"), "nothing of an account's");
        assert!(ok("https://fapi.bitunix.com/api/v1/futures/market/kline?symbol=BTCUSDT&interval=1h&limit=200&endTime=1796220000000"));
        assert!(!ok("https://fapi.bitunix.com/api/v1/futures/account?marginCoin=USDT"), "nothing of an account's");
        assert!(ok("https://fapi.bitunix.com/api/v1/futures/position/get_position_tiers?symbol=BTCUSDT"), "a market's maintenance margins");
        assert!(!ok("https://fapi.bitunix.com/api/v1/futures/position/get_pending_positions"), "nor its positions");
        assert!(ok("https://fapi.bitunix.com/api/v1/futures/market/depth?symbol=BTCUSDT&limit=1&t=1798053287315"));
        assert!(ok("https://open-api-vst.bingx.com/openApi/swap/v2/quote/contracts") && !ok("https://open-api-vst.bingx.com/openApi/swap/v2/trade/openOrders"));
        assert!(ok("https://open-api.bingx.com/openApi/swap/v2/server/time?timestamp=1798053287315"));
        assert!(ok("https://contract.mexc.com/api/v1/contract/kline/BTC_USDT?interval=Min60&start=1796720000&end=1796727000"));
        assert!(!ok("https://contract.mexc.com/api/v1/private/account/assets"), "nothing of an account's");
        assert!(!ok("https://api.prod.nado.xyz/archive/v1"), "Nado's candles are a POST");
        let nado = reqwest::Url::parse("https://api.prod.nado.xyz/archive/v1").unwrap();
        assert!(allowed_post(&nado, br#"{"candlesticks":{"product_id":2,"granularity":60,"limit":500}}"#));
        assert!(!allowed_post(&nado, br#"{"orders":{"sender":"0x"}}"#), "only candles");
        assert!(!allowed_post(&reqwest::Url::parse("https://api.prod.nado.xyz/gateway/v1/execute").unwrap(), br#"{"candlesticks":{}}"#));
        assert_eq!(stream_url("kucoin-perp"), Some("bullet:https://api-futures.kucoin.com/api/v1/bullet-public"));
        assert!(ok("https://api.poloniex.com/markets/BTC_USDT/candles?interval=MINUTE_1&limit=500"));
        assert!(ok("https://api.poloniex.com/v3/market/candles?symbol=BTC_USDT_PERP&interval=HOUR_1"));
        assert!(!ok("https://api.poloniex.com/accounts/balances"), "nothing of an account's");
        assert_eq!(stream_url("poloniex-perp"), Some("wss://ws.poloniex.com/ws/v3/public"));
        assert!(ok("https://open-api.bingx.com/openApi/spot/v2/market/kline?symbol=BTC-USDT&interval=1h&limit=1000"));
        assert!(!ok("https://open-api.bingx.com/openApi/swap/v2/user/balance"), "nothing of an account's");
        assert!(ok("https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=BTC-USDT-SWAP"));
        assert!(ok("https://api-pub.bitfinex.com/v2/candles/trade:1m:tBTCF0:USTF0/hist?limit=100"));
        assert!(!ok("https://api-pub.bitfinex.com/v2/auth/r/wallets"), "no account calls");
        assert!(ok("https://www.deribit.com/api/v2/public/get_tradingview_chart_data?instrument_name=BTC-PERPETUAL&resolution=1"));
        assert!(!ok("https://www.deribit.com/api/v2/private/buy"));
        assert!(ok("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60"));
        assert!(!ok("https://api.exchange.coinbase.com/orders"));
        assert!(ok("https://www.bitstamp.net/api/v2/ohlc/btcusd-perp/?step=60&limit=2"));
        assert!(ok("https://fapi.asterdex.com/fapi/v1/depth?symbol=BTCUSDT&limit=1000"));
        assert!(ok("https://sapi.asterdex.com/api/v1/depth?symbol=BTCUSDT&limit=1000"));
        assert!(ok("https://api.gateio.ws/api/v4/futures/usdt/contracts/BTC_USDT"));
        assert!(!ok("https://www.bitstamp.net/api/v2/balance/"), "no account calls");
        assert!(ok("https://api.hbdm.com/linear-swap-ex/market/history/kline?contract_code=BTC-USDT&period=1min&size=1"));
        assert_eq!(stream_url("bitfinex-perp"), Some("wss://api-pub.bitfinex.com/ws/2"));
        assert_eq!(stream_url("bitstamp-perp"), Some("wss://ws.bitstamp.net"));
        assert_eq!(stream_url("htx-perp"), Some("wss://api.hbdm.com/linear-swap-ws"));
        assert_eq!(stream_url("okx-business"), Some("wss://ws.okx.com/ws/v5/business"));
        assert_eq!(stream_url("bybit-perp"), Some("wss://stream.bybit.com/v5/public/linear"));
        assert_eq!(stream_url("binance-perp-book"), Some("wss://fstream.binance.com/public/ws"));
        assert_eq!(stream_url("wss://anything"), None);
    }
}
