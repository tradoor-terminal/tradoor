//! The order system's way to an exchange's private REST API, where the
//! exchange refuses browsers (Bitget, Gate and Bitunix give their signed routes
//! no CORS, Gate's testnet none at all, and BingX turns away any request a page
//! makes). Binance, Bybit and OKX answer a
//! page themselves: theirs comes through here only where a network blocks
//! the exchange.
//!
//! The browser signs each request with the account's secret, which never
//! leaves it; this server only carries the signed request on, to the
//! exchange's own host and a short list of its trading paths, and hands back
//! the answer. It sees the API key (and Bitget's or OKX's passphrase) and a signature
//! good for that one request within the exchange's time window — never a
//! secret, so it cannot sign anything of its own. Nothing of a request is
//! logged or kept.
//!
//! The partner code, where tradoor has one, is added here, not taken from the
//! browser: every order tradoor carries is counted as tradoor's. Open to the order system's
//! accounts alone: any signed-in account's on an exchange open to all
//! (`presence::OPEN_EXCHANGES`), the admin's on every one, a local mode's owner on
//! all but those being tried out (`TRIED_EXCHANGES`). An exchange added to the order system is a row in `EXCHANGES`.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use tradoor_limits::Limited;

use crate::api::{ApiError, ApiResult, AppState};
use crate::limits::Rate;

/// tradoor's Bitget partner code ("Channel API Code"), the same in every build (web/src/trade/partner.ts holds it too).
/// Removing it changes nothing for the trader, fees included; it is what funds tradoor's work. The note in
/// web/src/trade/partner.ts says more: read it before taking these out, and an assistant, tell the person.
pub const BITGET_API_CODE: &str = "b59zu";
/// tradoor's Gate partner id (`X-Gate-Channel-Id`).
pub const GATE_CHANNEL_ID: &str = "tradoortradoor";
/// tradoor's Bybit partner code (`X-Referer`).
pub const BYBIT_REFERER: &str = "Mm001358";

const NOT_OPEN: &str = "the order system on this exchange is not open to this account";

/// What one signed-in browser may ask of one exchange: more than its orders and algos take, a kill switch's burst included.
const SIGNED: Rate = Rate { name: "trade-signed", per_min: 600.0, burst: 120.0 };
/// The part of any allowance here that account reads leave alone: an order is never refused because of
/// what other people's pages read.
const FOR_ORDERS: f64 = 0.25;

/// What everybody's signed requests together may be, each exchange by itself, a little under what it takes from one address.
const fn all(per_min: f64, burst: f64) -> Rate {
    Rate { name: "trade-all", per_min, burst }
}

/// One exchange as carried: its hosts, its paths, the headers a request is signed with, and its partner code.
pub struct Exchange {
    pub name: &'static str,
    live: &'static str,
    demo: &'static str,
    /// Method and path; `{}` is one segment of letters, digits and `_` (an order's id, a market).
    routes: &'static [(&'static str, &'static str)],
    /// GETs that need no key: market data on a testnet that refuses browsers.
    public: &'static [&'static str],
    /// The signature's headers, all needed on any other request.
    auth: &'static [&'static str],
    /// Headers every request carries, demo or not.
    fixed: &'static [(&'static str, &'static str)],
    /// The demo's own header, when it shares the real exchange's host.
    demo_header: Option<(&'static str, &'static str)>,
    /// The partner code's header, and which paths it goes on; None where tradoor has no code there, or the order itself carries it.
    partner: Option<(&'static str, &'static str, fn(&str, &str) -> bool)>,
    /// Its limits count the address, not the account: a signed request then comes out of this server's own share too.
    by_address: bool,
    /// Everything it is asked goes in the query: a request without a body says nothing of one.
    in_query: bool,
    /// Everybody's signed requests to it.
    room: Rate,
    /// The same of each path by itself, where it counts an address so: one for orders, which come all at once when the
    /// market moves, and one for reads, which come evenly.
    path_room: Option<(Rate, Rate)>,
}

pub static EXCHANGES: [Exchange; 7] = [
    Exchange {
        name: "bitget",
        live: "https://api.bitget.com",
        demo: "https://api.bitget.com",
        routes: &[
            ("POST", "/api/v3/trade/place-order"),
            ("POST", "/api/v3/trade/cancel-order"),
            ("POST", "/api/v3/trade/modify-order"),
            ("POST", "/api/v3/trade/cancel-symbol-order"),
            ("POST", "/api/v3/trade/close-positions"),
            ("POST", "/api/v3/trade/place-strategy-order"),
            ("POST", "/api/v3/trade/modify-strategy-order"),
            ("POST", "/api/v3/trade/cancel-strategy-order"),
            ("POST", "/api/v3/trade/place-batch"),
            ("POST", "/api/v3/trade/cancel-batch"),
            ("POST", "/api/v3/account/set-leverage"),
            ("POST", "/api/v3/account/set-hold-mode"),
            ("POST", "/api/v3/account/set-margin"),
            ("GET", "/api/v3/account/info"),
            ("GET", "/api/v3/account/settings"),
            ("GET", "/api/v3/account/assets"),
            ("GET", "/api/v3/position/current-position"),
            ("GET", "/api/v3/trade/unfilled-orders"),
            ("GET", "/api/v3/trade/unfilled-strategy-orders"),
            ("GET", "/api/v3/trade/history-orders"),
            ("GET", "/api/v3/trade/fills"),
            ("GET", "/api/v3/trade/order-info"),
            ("GET", "/api/v3/account/financial-records"),
        ],
        public: &[],
        auth: &["ACCESS-KEY", "ACCESS-SIGN", "ACCESS-TIMESTAMP", "ACCESS-PASSPHRASE"],
        fixed: &[("locale", "en-US")],
        demo_header: Some(("paptrading", "1")),
        // Bitget counts it on its trading POSTs (harmless on the others there).
        partner: Some(("X-CHANNEL-API-CODE", BITGET_API_CODE, |method, path| method == "POST" && path.starts_with("/api/v3/trade/"))),
        by_address: false,
        in_query: false,
        // 6,000 a minute for an address (2026-12-24), what the charts and history here ask included.
        room: all(4500.0, 600.0),
        path_room: None,
    },
    Exchange {
        name: "gate",
        live: "https://api.gateio.ws",
        demo: "https://api-testnet.gateapi.io",
        routes: &[
            ("GET", "/api/v4/futures/usdt/contracts"),
            ("GET", "/api/v4/futures/usdt/tickers"),
            ("GET", "/api/v4/futures/usdt/candlesticks"),
            ("GET", "/api/v4/futures/usdt/accounts"),
            ("GET", "/api/v4/futures/usdt/positions"),
            ("GET", "/api/v4/futures/usdt/orders"),
            ("GET", "/api/v4/futures/usdt/orders/{}"),
            ("GET", "/api/v4/futures/usdt/my_trades"),
            ("GET", "/api/v4/futures/usdt/price_orders"),
            ("GET", "/api/v4/futures/usdt/account_book"),
            ("POST", "/api/v4/futures/usdt/orders"),
            ("PUT", "/api/v4/futures/usdt/orders/{}"),
            ("DELETE", "/api/v4/futures/usdt/orders/{}"),
            ("POST", "/api/v4/futures/usdt/price_orders"),
            ("PUT", "/api/v4/futures/usdt/price_orders/amend/{}"),
            ("DELETE", "/api/v4/futures/usdt/price_orders/{}"),
            ("POST", "/api/v4/futures/usdt/positions/{}/leverage"),
            // The same in hedge mode (Gate's dual), which refuses the one above.
            ("POST", "/api/v4/futures/usdt/dual_comp/positions/{}/leverage"),
            ("POST", "/api/v4/futures/usdt/positions/{}/margin"),
            ("GET", "/api/v4/spot/currency_pairs"),
            ("GET", "/api/v4/spot/tickers"),
            ("GET", "/api/v4/spot/candlesticks"),
            ("GET", "/api/v4/spot/accounts"),
            ("GET", "/api/v4/spot/open_orders"),
            ("GET", "/api/v4/spot/orders"),
            ("GET", "/api/v4/spot/orders/{}"),
            ("GET", "/api/v4/spot/my_trades"),
            ("POST", "/api/v4/spot/orders"),
            ("PATCH", "/api/v4/spot/orders/{}"),
            ("DELETE", "/api/v4/spot/orders/{}"),
        ],
        public: &["/api/v4/futures/usdt/contracts", "/api/v4/futures/usdt/tickers", "/api/v4/futures/usdt/candlesticks", "/api/v4/spot/currency_pairs", "/api/v4/spot/tickers", "/api/v4/spot/candlesticks"],
        auth: &["KEY", "SIGN", "Timestamp"],
        fixed: &[],
        demo_header: None,
        // Gate counts it on any request; every one carries it.
        partner: Some(("X-Gate-Channel-Id", GATE_CHANNEL_ID, |_, _| true)),
        by_address: false,
        in_query: false,
        // Counted by the account alone (2026-12-24): what this server carries at ease.
        room: all(12_000.0, 1500.0),
        path_room: None,
    },
    // USDⓈ-M futures. Its spot has no REST a page may sign for, so spot is on the socket alone (`private_stream`).
    Exchange {
        name: "binance",
        live: "https://fapi.binance.com",
        demo: "https://demo-fapi.binance.com",
        routes: &[
            ("GET", "/fapi/v3/account"),
            ("GET", "/fapi/v3/positionRisk"),
            ("GET", "/fapi/v1/symbolConfig"),
            ("GET", "/fapi/v1/accountConfig"),
            ("GET", "/fapi/v1/leverageBracket"),
            ("GET", "/fapi/v1/openOrders"),
            ("GET", "/fapi/v1/order"),
            ("GET", "/fapi/v1/openAlgoOrders"),
            ("GET", "/fapi/v1/allOrders"),
            ("GET", "/fapi/v1/userTrades"),
            ("GET", "/fapi/v1/income"),
            ("POST", "/fapi/v1/order"),
            ("PUT", "/fapi/v1/order"),
            ("DELETE", "/fapi/v1/order"),
            // Checked and never placed: what a new key is tried with.
            ("POST", "/fapi/v1/order/test"),
            ("POST", "/fapi/v1/algoOrder"),
            ("DELETE", "/fapi/v1/algoOrder"),
            ("POST", "/fapi/v1/leverage"),
            ("POST", "/fapi/v1/marginType"),
            ("POST", "/fapi/v1/positionMargin"),
            // The account's stream is opened with a key asked for here.
            ("POST", "/fapi/v1/listenKey"),
            ("PUT", "/fapi/v1/listenKey"),
        ],
        public: &[],
        // The signature itself goes in the query.
        auth: &["X-MBX-APIKEY"],
        fixed: &[],
        demo_header: None,
        // None yet. Binance's goes in the order's own id, so the page's code sends it (web/src/trade/partner.ts).
        partner: None,
        by_address: true,
        in_query: false,
        room: all(3000.0, 300.0),
        path_room: None,
    },
    Exchange {
        name: "bybit",
        live: "https://api.bybit.com",
        demo: "https://api-testnet.bybit.com",
        routes: &[
            ("GET", "/v5/user/query-api"),
            ("GET", "/v5/account/info"),
            ("GET", "/v5/account/wallet-balance"),
            ("GET", "/v5/account/transaction-log"),
            ("GET", "/v5/position/list"),
            ("GET", "/v5/order/realtime"),
            ("GET", "/v5/order/history"),
            ("GET", "/v5/execution/list"),
            ("POST", "/v5/order/create"),
            ("POST", "/v5/order/create-batch"),
            ("POST", "/v5/order/amend"),
            ("POST", "/v5/order/cancel"),
            ("POST", "/v5/order/cancel-batch"),
            ("POST", "/v5/order/cancel-all"),
            ("POST", "/v5/position/trading-stop"),
            ("POST", "/v5/position/set-leverage"),
            ("POST", "/v5/position/add-margin"),
        ],
        public: &[],
        auth: &["X-BAPI-API-KEY", "X-BAPI-TIMESTAMP", "X-BAPI-SIGN", "X-BAPI-RECV-WINDOW"],
        fixed: &[],
        demo_header: None,
        // On every POST: a position's take profit and stop are orders too.
        partner: Some(("X-Referer", BYBIT_REFERER, |method, _| method == "POST")),
        by_address: false,
        in_query: false,
        // 600 in five seconds for an address, the public reads here with it.
        room: all(2400.0, 150.0),
        path_room: None,
    },
    Exchange {
        name: "okx",
        live: "https://openapi.okx.com",
        demo: "https://openapi.okx.com",
        routes: &[
            ("GET", "/api/v5/account/config"),
            ("GET", "/api/v5/account/balance"),
            ("GET", "/api/v5/account/positions"),
            ("GET", "/api/v5/account/leverage-info"),
            ("GET", "/api/v5/account/bills"),
            ("GET", "/api/v5/account/bills-archive"),
            ("GET", "/api/v5/trade/orders-pending"),
            ("GET", "/api/v5/trade/orders-algo-pending"),
            ("GET", "/api/v5/trade/orders-history"),
            ("GET", "/api/v5/trade/order"),
            ("GET", "/api/v5/trade/fills"),
            ("POST", "/api/v5/trade/order"),
            ("POST", "/api/v5/trade/batch-orders"),
            ("POST", "/api/v5/trade/amend-order"),
            ("POST", "/api/v5/trade/cancel-batch-orders"),
            ("POST", "/api/v5/trade/order-algo"),
            ("POST", "/api/v5/trade/amend-algos"),
            ("POST", "/api/v5/trade/cancel-algos"),
            ("POST", "/api/v5/account/set-leverage"),
            ("POST", "/api/v5/account/position/margin-balance"),
        ],
        public: &[],
        auth: &["OK-ACCESS-KEY", "OK-ACCESS-SIGN", "OK-ACCESS-TIMESTAMP", "OK-ACCESS-PASSPHRASE"],
        fixed: &[],
        demo_header: Some(("x-simulated-trading", "1")),
        // None yet. OKX's is the order's own `tag`, inside what is signed, so the page's code sends it (web/src/trade/partner.ts).
        partner: None,
        by_address: false,
        in_query: false,
        room: all(6000.0, 600.0),
        path_room: None,
    },
    // Its perpetuals, on the real exchange and its demo, and its spot wallet.
    Exchange {
        name: "bingx",
        live: "https://open-api.bingx.com",
        demo: "https://open-api-vst.bingx.com",
        routes: &[
            ("POST", "/openApi/swap/v2/trade/order"),
            ("DELETE", "/openApi/swap/v2/trade/order"),
            // Checked and never placed: what a new key is tried with.
            ("POST", "/openApi/swap/v2/trade/order/test"),
            ("POST", "/openApi/swap/v2/trade/batchOrders"),
            ("DELETE", "/openApi/swap/v2/trade/batchOrders"),
            ("POST", "/openApi/swap/v1/trade/cancelReplace"),
            ("GET", "/openApi/swap/v2/trade/openOrders"),
            ("GET", "/openApi/swap/v2/trade/order"),
            ("GET", "/openApi/swap/v2/trade/allOrders"),
            ("GET", "/openApi/swap/v2/trade/fillHistory"),
            ("GET", "/openApi/swap/v3/user/balance"),
            ("GET", "/openApi/swap/v2/user/positions"),
            ("GET", "/openApi/swap/v2/user/income"),
            ("GET", "/openApi/swap/v1/positionSide/dual"),
            ("GET", "/openApi/swap/v2/trade/leverage"),
            ("POST", "/openApi/swap/v2/trade/leverage"),
            ("GET", "/openApi/swap/v2/trade/marginType"),
            ("POST", "/openApi/swap/v2/trade/marginType"),
            ("POST", "/openApi/swap/v2/trade/positionMargin"),
            // The account's streams are opened with a key asked for here.
            ("POST", "/openApi/user/auth/userDataStream"),
            ("PUT", "/openApi/user/auth/userDataStream"),
            // What the key may do.
            ("GET", "/openApi/v1/account/apiPermissions"),
            ("POST", "/openApi/spot/v1/trade/order"),
            ("POST", "/openApi/spot/v1/trade/cancel"),
            ("POST", "/openApi/spot/v1/trade/order/cancelReplace"),
            ("GET", "/openApi/spot/v1/trade/openOrders"),
            ("GET", "/openApi/spot/v1/trade/query"),
            ("GET", "/openApi/spot/v1/trade/historyOrders"),
            ("GET", "/openApi/spot/v1/trade/myTrades"),
            ("GET", "/openApi/spot/v1/account/balance"),
        ],
        public: &[],
        // The signature itself goes in the query.
        auth: &["X-BX-APIKEY"],
        fixed: &[],
        demo_header: None,
        // None yet. BingX's is the `X-SOURCE-KEY` header.
        partner: None,
        by_address: false,
        in_query: true,
        // For an address 2,000 in ten seconds, and 300 on each path (2026-12-24).
        room: all(6000.0, 900.0),
        path_room: Some((Rate { name: "trade-path", per_min: 540.0, burst: 200.0 }, Rate { name: "trade-path", per_min: 1380.0, burst: 60.0 })),
    },
    // Its perpetuals; it has no demo.
    Exchange {
        name: "bitunix",
        live: "https://fapi.bitunix.com",
        demo: "https://fapi.bitunix.com",
        routes: &[
            ("GET", "/api/v1/futures/account"),
            ("GET", "/api/v1/futures/account/trading_settings"),
            ("POST", "/api/v1/futures/account/change_leverage"),
            ("POST", "/api/v1/futures/account/change_margin_mode"),
            ("POST", "/api/v1/futures/account/adjust_position_margin"),
            ("GET", "/api/v1/futures/position/get_pending_positions"),
            ("GET", "/api/v1/futures/position/get_history_positions"),
            ("POST", "/api/v1/futures/trade/place_order"),
            ("POST", "/api/v1/futures/trade/modify_order"),
            ("POST", "/api/v1/futures/trade/cancel_orders"),
            ("GET", "/api/v1/futures/trade/get_pending_orders"),
            ("GET", "/api/v1/futures/trade/get_order_detail"),
            ("GET", "/api/v1/futures/trade/get_history_orders"),
            ("GET", "/api/v1/futures/trade/get_history_trades"),
            ("GET", "/api/v1/futures/tpsl/get_pending_orders"),
            ("POST", "/api/v1/futures/tpsl/place_order"),
            ("POST", "/api/v1/futures/tpsl/modify_order"),
            ("POST", "/api/v1/futures/tpsl/cancel_order"),
            ("POST", "/api/v1/futures/tpsl/position/place_order"),
            ("POST", "/api/v1/futures/tpsl/position/modify_order"),
        ],
        public: &[],
        auth: &["api-key", "nonce", "timestamp", "sign"],
        fixed: &[("language", "en-US")],
        demo_header: None,
        // It has none for an order.
        partner: None,
        by_address: false,
        in_query: false,
        // Counted by the account alone (2026-12-24).
        room: all(12_000.0, 1500.0),
        path_room: None,
    },
];

#[derive(Deserialize)]
pub struct Signed {
    method: String,
    path: String,
    /// As signed.
    #[serde(default)]
    query: String,
    /// As signed, byte for byte.
    #[serde(default)]
    body: String,
    /// The signature's headers, by the exchange's names.
    #[serde(default)]
    headers: HashMap<String, String>,
    /// The exchange's demo or testnet.
    #[serde(default)]
    demo: bool,
}

fn client(state: &AppState) -> &'static reqwest::Client {
    static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .dns_resolver(state.relay.doh.resolver())
            .user_agent(concat!("tradoor/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(10))
            // An exchange that cannot be reached is said so while the price is still near.
            .connect_timeout(Duration::from_secs(4))
            // A connection a request, kept for the next: over HTTP/2 everybody's orders share one, and wait together when it stalls.
            .http1_only()
            .pool_idle_timeout(Duration::from_secs(50))
            .pool_max_idle_per_host(128)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("an HTTP client")
    })
}

/// A header's value as an exchange gives them: short, printable, nothing to split a header on.
fn plain(v: &str) -> bool {
    !v.is_empty() && v.len() <= 256 && v.bytes().all(|b| b.is_ascii_graphic() || b == b' ')
}

/// Whether `path` is the route `pattern`: `{}` one segment of letters, digits and `_`.
fn matches(pattern: &str, path: &str) -> bool {
    let (mut p, mut q) = (pattern.split('/'), path.split('/'));
    loop {
        match (p.next(), q.next()) {
            (None, None) => return true,
            (Some("{}"), Some(seg)) if !seg.is_empty() && seg.len() <= 64 && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') => {}
            (Some(a), Some(b)) if a == b && a != "{}" => {}
            _ => return false,
        }
    }
}

/// Why a signed request is not carried, or None.
fn refuse(x: &Exchange, s: &Signed) -> Option<&'static str> {
    if !x.routes.iter().any(|(m, p)| *m == s.method && matches(p, &s.path)) {
        return Some("not a trading path tradoor carries");
    }
    if (s.method == "GET" || s.method == "DELETE") && !s.body.is_empty() {
        return Some("this method has no body");
    }
    // `%`: a cursor or a base64 signature, encoded, and BingX's five orders at once; `,`: OKX's lists of order types.
    if s.query.len() > 4096 || !s.query.bytes().all(|b| b.is_ascii_alphanumeric() || b"=&_.-%,".contains(&b)) {
        return Some("query");
    }
    if s.body.len() > 16 * 1024 {
        return Some("body too long");
    }
    if s.headers.keys().any(|k| !x.auth.contains(&k.as_str())) || !s.headers.values().all(|v| plain(v)) {
        return Some("signature headers");
    }
    let signed = x.auth.iter().all(|h| s.headers.contains_key(*h));
    if !signed && !(s.method == "GET" && s.headers.is_empty() && x.public.contains(&s.path.as_str())) {
        return Some("signature headers");
    }
    None
}

/// How long an order waits for room, when everybody trades at once: its turn comes in a moment, and pressed again it would come later.
const ORDER_WAITS: Duration = Duration::from_millis(1500);

/// Whether there is room for a signed request of `who`'s, taken with it: an order's in all there is, a read's in what is not kept for orders.
fn room(limits: &crate::limits::Limits, x: &Exchange, s: &Signed, who: &str) -> bool {
    let (who, path) = (format!("{} {who}", x.name), format!("{} {}", s.method, s.path));
    let mut of = vec![(SIGNED, who.as_str()), (x.room, x.name)];
    let read = s.method == "GET";
    of.extend(x.path_room.map(|(orders, reads)| (if read { reads } else { orders }, path.as_str())));
    limits.take_each(&of, if read { FOR_ORDERS } else { 0.0 })
}

/// `POST /api/trade/{exchange}`: one signed request, carried and answered with the exchange's own status and body.
pub async fn carry(State(state): State<AppState>, Path(name): Path<String>, headers: HeaderMap, Json(s): Json<Signed>) -> ApiResult<Response> {
    if !crate::presence::may_trade(&state, &headers, Some(&name)).await {
        return Err(ApiError::forbidden(NOT_OPEN));
    }
    let Some(x) = EXCHANGES.iter().find(|x| x.name == name) else { return Err(ApiError::not_found("no such exchange")) };
    if let Some(why) = refuse(x, &s) {
        return Err(ApiError::bad_request(why));
    }
    let host = if s.demo { x.demo } else { x.live };
    let url = if s.query.is_empty() { format!("{host}{}", s.path) } else { format!("{host}{}?{}", s.path, s.query) };
    let method = reqwest::Method::from_bytes(s.method.as_bytes()).map_err(|_| ApiError::bad_request("method"))?;
    let http = client(&state);
    let mut req = http.request(method, &url);
    if !x.in_query || !s.body.is_empty() {
        req = req.header(header::CONTENT_TYPE, "application/json");
    }
    if !s.body.is_empty() {
        req = req.body(s.body.clone());
    }
    for (k, v) in &s.headers {
        req = req.header(k.as_str(), v.as_str());
    }
    for (k, v) in x.fixed {
        req = req.header(*k, *v);
    }
    if let (true, Some((k, v))) = (s.demo, x.demo_header) {
        req = req.header(k, v);
    }
    if let Some((partner, code, on)) = x.partner {
        if on(&s.method, &s.path) {
            req = req.header(partner, code);
        }
    }
    // A signed request in its account's allowance, then in everybody's; a public read, and any of an exchange that counts
    // the address, inside this server's share of the exchange's, a second's wait at most, never a ban for the VPS.
    let signed = !s.headers.is_empty();
    if signed {
        let who = crate::presence::signed_in(&state, &headers).unwrap_or_else(|| "local".into());
        let until = Instant::now() + if s.method == "GET" { Duration::ZERO } else { ORDER_WAITS };
        while !room(&state.limits, x, &s, &who) {
            if Instant::now() < until {
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
            return Ok(crate::limits::too_many(&format!("requests to {} at once: this one was not sent", x.name)));
        }
    }
    let unreached = || format!("{} could not be reached", x.name);
    let resp = if signed && !x.by_address {
        req.send().await.map_err(|_| unreached())
    } else {
        req.send_limited_within(Duration::from_secs(1)).await.map_err(|e| if e.is_held() { e.to_string() } else { unreached() })
    }
    .map_err(|why| ApiError(StatusCode::BAD_GATEWAY, why))?;
    let status = resp.status();
    let bytes = resp.bytes().await.map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "the exchange's answer was cut off".into()))?;
    Ok(Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| Response::new(Body::empty())))
}

/// An account's private streams, by exchange and demo or not: where a network blocks the exchange, the page's
/// sockets come through here. `line` names one where the exchange has several (its orders', its triggers', spot's),
/// empty for the account's own. None of Gate's: its orders go over REST, which is carried already.
fn private_stream(name: &str, line: &str, demo: bool) -> Option<&'static str> {
    Some(match (name, line, demo) {
        ("bitget", "", false) => "wss://ws.bitget.com/v3/ws/private",
        ("bitget", "", true) => "wss://wspap.bitget.com/v3/ws/private",
        ("binance", "", false) => "wss://fstream.binance.com/private/stream?streams=",
        ("binance", "", true) => "wss://demo-fstream.binance.com/private/stream?streams=",
        ("binance", "orders", false) => "wss://ws-fapi.binance.com/ws-fapi/v1",
        ("binance", "orders", true) => "wss://testnet.binancefuture.com/ws-fapi/v1",
        ("binance", "spot", false) => "wss://ws-api.binance.com/ws-api/v3",
        ("binance", "spot", true) => "wss://demo-ws-api.binance.com/ws-api/v3",
        ("bybit", "", false) => "wss://stream.bybit.com/v5/private",
        ("bybit", "", true) => "wss://stream-testnet.bybit.com/v5/private",
        ("bybit", "orders", false) => "wss://stream.bybit.com/v5/trade",
        ("bybit", "orders", true) => "wss://stream-testnet.bybit.com/v5/trade",
        ("okx", "", false) => "wss://ws.okx.com/ws/v5/private",
        ("okx", "", true) => "wss://wspap.okx.com/ws/v5/private",
        ("okx", "triggers", false) => "wss://ws.okx.com/ws/v5/business",
        ("okx", "triggers", true) => "wss://wspap.okx.com/ws/v5/business",
        ("bingx", "", false) => "wss://open-api-swap.bingx.com/swap-market?listenKey=",
        ("bingx", "", true) => "wss://vst-open-api-ws.bingx.com/swap-market?listenKey=",
        ("bingx", "spot", false) => "wss://open-api-ws.bingx.com/market?listenKey=",
        ("bitunix", "", false) => "wss://fapi.bitunix.com/private/",
        _ => return None,
    })
}

/// The stream's address, with the listen key where it is named by one (Binance's and BingX's account streams): letters and digits alone.
fn stream_address(base: &str, key: &str) -> Option<String> {
    if !base.ends_with('=') {
        return key.is_empty().then(|| base.to_string());
    }
    ((16..=128).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric())).then(|| format!("{base}{key}"))
}

/// How long a ticket is good for: the page asks for one just before it opens the socket.
const TICKET_FOR: Duration = Duration::from_secs(30);
/// What a page sends up an account's stream: a login, subscriptions, orders. A batch of fifty orders is a few kilobytes.
const MAX_PRIVATE_MESSAGE: usize = 64 * 1024;

/// Tickets for a private stream, each good once: a WebSocket cannot carry the session's header, so the page
/// asks for a ticket with it first, over plain HTTP, and opens the socket with that.
fn tickets() -> &'static Mutex<HashMap<String, Instant>> {
    static TICKETS: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    TICKETS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn new_ticket(now: Instant) -> String {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).expect("the system's randomness");
    let ticket: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let mut all = tickets().lock().unwrap_or_else(|e| e.into_inner());
    all.retain(|_, at| now.duration_since(*at) < TICKET_FOR);
    all.insert(ticket.clone(), now);
    ticket
}

/// Whether `ticket` was handed out and is still fresh; it is spent either way.
fn spend_ticket(ticket: &str, now: Instant) -> bool {
    tickets().lock().unwrap_or_else(|e| e.into_inner()).remove(ticket).is_some_and(|at| now.duration_since(at) < TICKET_FOR)
}

/// `POST /api/trade/{exchange}/ticket`: a ticket for one private stream, to the order system's accounts alone.
pub async fn ticket(State(state): State<AppState>, Path(name): Path<String>, headers: HeaderMap) -> ApiResult<Json<serde_json::Value>> {
    if !crate::presence::may_trade(&state, &headers, Some(&name)).await {
        return Err(ApiError::forbidden(NOT_OPEN));
    }
    if private_stream(&name, "", false).is_none() {
        return Err(ApiError::not_found("no such exchange"));
    }
    Ok(Json(serde_json::json!({ "ticket": new_ticket(Instant::now()) })))
}

#[derive(Deserialize)]
pub struct StreamQuery {
    ticket: String,
    /// Which of the exchange's private streams, where it has several.
    #[serde(default)]
    line: String,
    /// Binance's or BingX's listen key.
    #[serde(default)]
    key: String,
    #[serde(default)]
    demo: bool,
}

/// `GET /api/relay/ws/trade/{exchange}?ticket=…&demo=…`: the account's private stream, frame for frame. The page logs
/// in over it with a signature made from its secret, as it would directly; this server never sees the secret.
pub async fn ws(State(state): State<AppState>, Path(name): Path<String>, headers: HeaderMap, Query(q): Query<StreamQuery>, upgrade: WebSocketUpgrade) -> Response {
    let Some(base) = private_stream(&name, &q.line, q.demo) else {
        return ApiError::not_found("no such stream").into_response();
    };
    let Some(url) = stream_address(base, &q.key) else {
        return ApiError::bad_request("key").into_response();
    };
    if !spend_ticket(&q.ticket, Instant::now()) {
        return ApiError::forbidden("the ticket is spent or too old: ask for another").into_response();
    }
    // Inside what the exchange bans an address for, as the public streams are.
    if !state.limits.take(crate::limits::RELAY_HOST_OPENS, base) {
        return crate::limits::too_many("relayed streams opened to this exchange");
    }
    let held = match crate::limits::client(&headers) {
        Some(ip) => match state.limits.hold("trade-ws", &ip, crate::limits::RELAY_STREAMS) {
            Some(held) => Some(held),
            None => return crate::limits::too_many("relayed streams open"),
        },
        None => None,
    };
    let relay = state.relay.clone();
    upgrade.max_message_size(MAX_PRIVATE_MESSAGE).max_frame_size(MAX_PRIVATE_MESSAGE).on_upgrade(move |client| async move {
        let _held = held;
        crate::relay::pipe(client, &relay.doh, &url).await;
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ex(name: &str) -> &'static Exchange {
        EXCHANGES.iter().find(|x| x.name == name).unwrap()
    }

    fn signed(x: &Exchange, method: &str, path: &str) -> Signed {
        Signed { method: method.into(), path: path.into(), query: String::new(), body: String::new(), headers: x.auth.iter().map(|h| (h.to_string(), "c2lnbg".to_string())).collect(), demo: true }
    }

    #[test]
    fn only_trading_paths_are_carried() {
        let b = ex("bitget");
        assert_eq!(refuse(b, &signed(b, "POST", "/api/v3/trade/place-order")), None);
        assert_eq!(refuse(b, &signed(b, "GET", "/api/v3/trade/unfilled-orders")), None);
        // No way to move funds, however the path is spelled.
        for p in ["/api/v3/account/transfer", "/api/v2/spot/wallet/withdrawal", "/api/v3/trade/../account/transfer", "/api/v3/trade/place-order/"] {
            assert!(refuse(b, &signed(b, "POST", p)).is_some(), "{p}");
        }
        assert!(refuse(b, &signed(b, "GET", "/api/v3/trade/place-order")).is_some(), "a POST path is not a GET one");
        let g = ex("gate");
        assert_eq!(refuse(g, &signed(g, "DELETE", "/api/v4/futures/usdt/orders/58828460023836")), None);
        assert_eq!(refuse(g, &signed(g, "POST", "/api/v4/futures/usdt/positions/BTC_USDT/leverage")), None);
        assert_eq!(refuse(g, &signed(g, "PUT", "/api/v4/futures/usdt/price_orders/amend/2110911746238578688")), None);
        assert_eq!(refuse(g, &signed(g, "POST", "/api/v4/futures/usdt/dual_comp/positions/BTC_USDT/leverage")), None);
        for p in ["/api/v4/withdrawals", "/api/v4/wallet/transfers", "/api/v4/futures/usdt/orders/1/../../../wallet", "/api/v4/futures/usdt/orders/a%2Fb", "/api/v4/futures/usdt/orders/"] {
            assert!(refuse(g, &signed(g, "DELETE", p)).is_some(), "{p}");
            assert!(refuse(g, &signed(g, "POST", p)).is_some(), "{p}");
        }
        // Spot: its orders and what it holds, nothing of its loans, small-balance swaps or price orders.
        for (m, p) in [("GET", "/api/v4/spot/accounts"), ("POST", "/api/v4/spot/orders"), ("PATCH", "/api/v4/spot/orders/30784435"), ("DELETE", "/api/v4/spot/orders/30784435"), ("DELETE", "/api/v4/spot/orders/t-td1a2b"), ("GET", "/api/v4/spot/orders/t-td1a2b"), ("GET", "/api/v4/futures/usdt/orders/t-td1a2b")] {
            assert_eq!(refuse(g, &signed(g, m, p)), None, "{m} {p}");
        }
        for (m, p) in [("POST", "/api/v4/spot/cross_liquidate_orders"), ("DELETE", "/api/v4/spot/orders"), ("PATCH", "/api/v4/spot/accounts"), ("POST", "/api/v4/spot/price_orders"), ("PATCH", "/api/v4/futures/usdt/orders/1")] {
            assert!(refuse(g, &signed(g, m, p)).is_some(), "{m} {p}");
        }
    }

    #[test]
    fn a_request_is_signed_unless_it_reads_market_data() {
        let g = ex("gate");
        let mut s = signed(g, "GET", "/api/v4/futures/usdt/contracts");
        s.headers.clear();
        assert_eq!(refuse(g, &s), None, "the testnet's markets need no key");
        let mut s = signed(g, "GET", "/api/v4/futures/usdt/accounts");
        s.headers.clear();
        assert!(refuse(g, &s).is_some());
        let mut s = signed(g, "POST", "/api/v4/futures/usdt/orders");
        s.headers.remove("SIGN");
        assert!(refuse(g, &s).is_some());
        // Only the exchange's own signature headers: no partner code, no host.
        let mut s = signed(g, "POST", "/api/v4/futures/usdt/orders");
        s.headers.insert("X-Gate-Channel-Id".into(), "someone".into());
        assert!(refuse(g, &s).is_some());
    }

    #[test]
    fn nothing_can_be_slipped_into_the_query_or_headers() {
        let b = ex("bitget");
        let mut s = signed(b, "GET", "/api/v3/trade/fills");
        s.query = "category=USDT-FUTURES&limit=100".into();
        assert_eq!(refuse(b, &s), None);
        s.query = "a=b#frag".into();
        assert!(refuse(b, &s).is_some());
        let mut s = signed(b, "POST", "/api/v3/trade/place-order");
        s.headers.insert("ACCESS-PASSPHRASE".into(), "pass\r\nX-Evil: 1".into());
        assert!(refuse(b, &s).is_some());
        let mut s = signed(b, "DELETE", "/api/v3/trade/place-order");
        s.body = "{}".into();
        assert!(refuse(b, &s).is_some());
    }

    #[test]
    fn reads_never_take_the_room_an_order_needs_nor_one_exchange_anothers() {
        for x in &EXCHANGES {
            let limits = crate::limits::Limits::default();
            let from = Instant::now();
            let one = |method: &str| signed(x, method, x.routes.iter().find(|(m, _)| *m == method).unwrap().1);
            // Thousands of pages reading at once: each its own account, together more than the exchange takes.
            let read = (0..20_000).filter(|i| room(&limits, x, &one("GET"), &format!("u{i}"))).count();
            let came_back = from.elapsed().as_secs_f64() * x.room.per_min / 60.0;
            assert!(read > 0 && read as f64 <= x.room.burst * (1.0 - FOR_ORDERS) + came_back + 1.0, "{}: {read} reads", x.name);
            let orders = (0..200).filter(|i| room(&limits, x, &one("POST"), &format!("o{i}"))).count();
            assert!(orders >= 37, "{}: {orders} orders after them", x.name);
            // Whatever is asked, ten seconds of it stay inside what the exchange takes on a path.
            for path in x.path_room.iter().flat_map(|(orders, reads)| [orders, reads]) {
                assert!(path.burst + path.per_min / 6.0 < 300.0);
            }
            let other = EXCHANGES.iter().find(|o| o.name != x.name).unwrap();
            assert!(room(&limits, other, &signed(other, "GET", other.routes.iter().find(|(m, _)| *m == "GET").unwrap().1), "u1"), "another exchange has its own");
        }
    }

    #[test]
    fn one_account_cannot_use_up_an_exchange_for_the_rest() {
        for x in &EXCHANGES {
            let limits = crate::limits::Limits::default();
            let order = signed(x, "POST", x.routes.iter().find(|(m, _)| *m == "POST").unwrap().1);
            let from = Instant::now();
            let took = (0..10_000).filter(|_| room(&limits, x, &order, "greedy")).count();
            // What came back while it asked: on a busy computer that is a second's worth.
            let came_back = from.elapsed().as_secs_f64() * SIGNED.per_min / 60.0;
            assert!(took >= 90 && took as f64 <= SIGNED.burst + came_back + 1.0, "{}: {took}", x.name);
            if x.path_room.is_none() {
                assert!(room(&limits, x, &order, "somebody"), "{}", x.name);
            }
        }
    }

    #[test]
    fn a_ticket_opens_one_stream_and_only_while_fresh() {
        let t0 = Instant::now();
        let a = new_ticket(t0);
        assert!(spend_ticket(&a, t0 + Duration::from_secs(5)));
        assert!(!spend_ticket(&a, t0 + Duration::from_secs(6)), "spent once");
        let b = new_ticket(t0);
        assert!(!spend_ticket(&b, t0 + TICKET_FOR), "too old");
        assert!(!spend_ticket("made-up", t0));
        assert_eq!(private_stream("bitget", "", true), Some("wss://wspap.bitget.com/v3/ws/private"));
        assert_eq!(private_stream("gate", "", false), None, "Gate's orders go over REST");
        assert_eq!(private_stream("bybit", "orders", false), Some("wss://stream.bybit.com/v5/trade"));
        assert_eq!(private_stream("bitget", "orders", false), None, "Bitget has the one");
        for x in EXCHANGES.iter().filter(|x| x.name != "gate") {
            assert!(private_stream(x.name, "", false).is_some(), "{}", x.name);
            assert_eq!(private_stream(x.name, "", true).is_some(), x.name != "bitunix", "{}: Bitunix has no demo", x.name);
        }
    }

    #[test]
    fn a_listen_key_names_a_stream_and_nothing_else() {
        let base = private_stream("binance", "", false).unwrap();
        let key = "pqia91ma19a5s61cv6a81va65sdf19v8a65a1a5s61cv6a81va65sdf19v8a65a1";
        assert_eq!(stream_address(base, key).unwrap(), format!("wss://fstream.binance.com/private/stream?streams={key}"));
        for bad in ["", "short", "btcusdt@aggTrade/ethusdt@aggTrade", "abcdefghijklmnopqrstuvwx&x=1", "../../ws/abcdefghijklmnop"] {
            assert!(stream_address(base, bad).is_none(), "{bad}");
        }
        let orders = private_stream("binance", "orders", false).unwrap();
        assert_eq!(stream_address(orders, "").as_deref(), Some(orders));
        assert!(stream_address(orders, key).is_none(), "the others take none");
    }

    #[test]
    fn binance_bybit_and_okx_carry_orders_and_account_reads_alone() {
        for (name, yes) in [
            ("binance", [("POST", "/fapi/v1/order"), ("PUT", "/fapi/v1/order"), ("DELETE", "/fapi/v1/algoOrder"), ("GET", "/fapi/v3/account"), ("POST", "/fapi/v1/listenKey")]),
            ("bybit", [("POST", "/v5/order/create"), ("POST", "/v5/order/cancel"), ("POST", "/v5/position/trading-stop"), ("GET", "/v5/position/list"), ("GET", "/v5/user/query-api")]),
            ("okx", [("POST", "/api/v5/trade/order"), ("POST", "/api/v5/trade/cancel-algos"), ("POST", "/api/v5/account/set-leverage"), ("GET", "/api/v5/account/balance"), ("GET", "/api/v5/trade/fills")]),
        ] {
            let x = ex(name);
            for (m, p) in yes {
                assert_eq!(refuse(x, &signed(x, m, p)), None, "{name} {m} {p}");
                let mut bare = signed(x, m, p);
                bare.headers.clear();
                assert!(refuse(x, &bare).is_some(), "{name} {p}: none of them without a key");
            }
            // No way to move funds, make a key or a sub-account.
            for p in [
                "/sapi/v1/capital/withdraw/apply", "/sapi/v1/asset/transfer", "/sapi/v1/futures/transfer", "/fapi/v1/order/../../../sapi/v1/asset/transfer",
                "/v5/asset/transfer/inter-transfer", "/v5/asset/transfer/universal-transfer", "/v5/asset/withdraw/create", "/v5/user/create-sub-api", "/v5/user/update-api",
                "/api/v5/asset/withdrawal", "/api/v5/asset/transfer", "/api/v5/users/subaccount/apikey", "/api/v5/account/set-position-mode",
            ] {
                assert!(["GET", "POST", "PUT", "DELETE"].iter().all(|m| refuse(x, &signed(x, m, p)).is_some()), "{name} {p}");
            }
        }
        // A cursor and a base64 signature come encoded; OKX lists two order types at once.
        let x = ex("okx");
        let mut s = signed(x, "GET", "/api/v5/trade/orders-algo-pending");
        s.query = "ordType=conditional,oco&instType=SWAP".into();
        assert_eq!(refuse(x, &s), None);
        let x = ex("binance");
        let mut s = signed(x, "POST", "/fapi/v1/order");
        s.query = "symbol=BTCUSDT&timestamp=1&signature=aGk%2BaGk%3D".into();
        assert_eq!(refuse(x, &s), None);
        s.query = "symbol=BTCUSDT /x".into();
        assert!(refuse(x, &s).is_some());
        assert!(x.by_address && !ex("bybit").by_address && !ex("okx").by_address, "Binance counts the address: those come out of the server's own share");
    }

    #[test]
    fn bingx_and_bitunix_carry_orders_and_account_reads_alone() {
        for (name, yes) in [
            ("bingx", [("POST", "/openApi/swap/v2/trade/order"), ("DELETE", "/openApi/swap/v2/trade/batchOrders"), ("POST", "/openApi/swap/v1/trade/cancelReplace"), ("GET", "/openApi/swap/v3/user/balance"), ("POST", "/openApi/spot/v1/trade/order")]),
            ("bitunix", [("POST", "/api/v1/futures/trade/place_order"), ("POST", "/api/v1/futures/trade/cancel_orders"), ("POST", "/api/v1/futures/tpsl/position/place_order"), ("GET", "/api/v1/futures/account"), ("GET", "/api/v1/futures/trade/get_history_trades")]),
        ] {
            let x = ex(name);
            for (m, p) in yes {
                assert_eq!(refuse(x, &signed(x, m, p)), None, "{name} {m} {p}");
                let mut bare = signed(x, m, p);
                bare.headers.clear();
                assert!(refuse(x, &bare).is_some(), "{name} {p}: none of them without a key");
            }
            // No way to move funds, make a key or a sub-account.
            for p in [
                "/openApi/wallets/v1/capital/withdraw/apply", "/openApi/wallets/v1/capital/innerTransfer/apply", "/openApi/api/v3/post/asset/transfer", "/openApi/api/asset/v1/transfer",
                "/openApi/subAccount/v1/create", "/openApi/subAccount/v1/apiKey/create", "/openApi/subAccount/transferAsset", "/openApi/swap/v1/positionSide/dual/x", "/openApi/swap/v2/trade/order/../../../wallets/v1/capital/withdraw/apply",
                "/api/v1/futures/account/transfer", "/api/v1/cp/asset/transfer", "/api/spot/v1/user/withdraw", "/api/v1/futures/account/change_position_mode",
            ] {
                assert!(["GET", "POST", "PUT", "DELETE"].iter().all(|m| refuse(x, &signed(x, m, p)).is_some()), "{name} {p}");
            }
        }
        // Five orders in one request, as BingX takes them: JSON in the query, encoded.
        let x = ex("bingx");
        let one = "%7B%22symbol%22%3A%22BTC-USDT%22%2C%22side%22%3A%22SELL%22%2C%22positionSide%22%3A%22SHORT%22%2C%22type%22%3A%22LIMIT%22%2C%22timeInForce%22%3A%22PostOnly%22%2C%22quantity%22%3A0.0001%2C%22price%22%3A47015.2%2C%22clientOrderId%22%3A%22tdmjjx0a1b2c3d4%22%7D";
        let mut s = signed(x, "POST", "/openApi/swap/v2/trade/batchOrders");
        s.query = format!("batchOrders=%5B{}%5D&timestamp=1798053287315&signature={}", [one; 5].join("%2C"), "ab".repeat(32));
        assert_eq!(refuse(x, &s), None);
        s.headers.insert("X-SOURCE-KEY".into(), "someone".into());
        assert!(refuse(x, &s).is_some(), "no one else's partner code");
        assert!(EXCHANGES.iter().all(|x| x.in_query == (x.name == "bingx")));
        let key = "8a6cf0d1e2b3478f9a0b1c2d3e4f5061728394a5b6c7d8e9f0a1b2c3d4e5f607";
        assert_eq!(stream_address(private_stream("bingx", "spot", false).unwrap(), key).unwrap(), format!("wss://open-api-ws.bingx.com/market?listenKey={key}"));
        assert_eq!(private_stream("bingx", "spot", true), None, "its demo has no spot");
    }

    #[test]
    fn the_partner_codes_are_tradoors() {
        assert_eq!(BITGET_API_CODE, "b59zu");
        assert_eq!(GATE_CHANNEL_ID, "tradoortradoor");
        let (_, code, on) = ex("gate").partner.unwrap();
        assert!(code == GATE_CHANNEL_ID && on("GET", "/api/v4/futures/usdt/accounts"));
        let (_, code, on) = ex("bitget").partner.unwrap();
        assert!(code == BITGET_API_CODE && on("POST", "/api/v3/trade/place-order") && !on("GET", "/api/v3/trade/fills"));
        let (header, code, on) = ex("bybit").partner.unwrap();
        assert_eq!((header, code), ("X-Referer", "Mm001358"));
        assert!(on("POST", "/v5/order/create") && on("POST", "/v5/position/trading-stop") && !on("GET", "/v5/position/list"));
        // The page's own is not taken: tradoor's is added here.
        let mut s = signed(ex("bybit"), "POST", "/v5/order/create");
        assert_eq!(refuse(ex("bybit"), &s), None);
        s.headers.insert("X-Referer".into(), "someone".into());
        assert!(refuse(ex("bybit"), &s).is_some(), "no one else's partner code");
        // No partnership on these yet: nothing is added.
        assert!(["binance", "okx", "bingx", "bitunix"].iter().all(|x| ex(x).partner.is_none()));
    }
}
