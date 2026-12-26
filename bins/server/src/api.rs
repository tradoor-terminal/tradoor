use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Json, Router};
use serde_json::json;
use tower_http::compression::CompressionLayer;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;
use tradoor_store::DataDir;

use crate::{account, alerts, catalog::Catalog, discord, drawings, econ, favourites, flow, footprint, footprint_history, heatmap, seconds, indices, journal, limits, liquidations, open_interest, relay, notify, push, session, signals, telegram, training, workspaces};

#[derive(Clone)]
pub struct AppState {
    /// Connections for readers' requests.
    pub pool: deadpool_postgres::Pool,
    /// Connections for the work in the background, read here only for the status page.
    pub work: deadpool_postgres::Pool,
    /// Who has the site on screen, for the owner's status page.
    pub presence: Arc<crate::presence::Presence>,
    /// What the owner tells every reader, from the status page.
    pub announcements: Arc<crate::announce::Board>,
    pub promos: Arc<crate::promos::Promos>,
    /// tradoor messenger's room.
    pub messenger: Arc<crate::messenger::Messenger>,
    pub data: DataDir,
    pub catalog: Arc<Catalog>,
    /// The Community's scripts, drawn.
    pub showcase: Arc<crate::showcase::Showcase>,
    /// Absent when no ticker's liquidations are being kept.
    pub liquidations: Option<Arc<liquidations::Collector>>,
    /// Absent when no coin's open interest is being recorded.
    pub open_interest: Option<Arc<open_interest::Recorder>>,
    /// Where open positions would be liquidated; with open interest only.
    pub liq_map: Option<Arc<crate::liq_map::LiqMap>>,
    /// The busiest perpetuals of five exchanges, for the screener panel.
    pub screener: Arc<crate::screener::Screener>,
    /// Absent when open interest is not recorded: funding is weighed by it.
    pub funding: Option<Arc<crate::funding::Recorder>>,
    /// Recorded metrics kept for good in files.
    pub archive: Arc<crate::archive::Archive>,
    pub long_short: Option<Arc<crate::long_short::Recorder>>,
    /// The net taker flow of the markets followed.
    pub flow: Option<Arc<flow::Flow>>,
    /// Absent when no Telegram bot token was given.
    pub telegram: Option<Arc<telegram::Telegram>>,
    /// Absent unless all four Discord keys were given.
    pub discord: Option<Arc<discord::Discord>>,
    /// Absent only when its key could not be read or made.
    pub push: Option<Arc<push::Push>>,
    /// Every place an alert goes; absent when neither bot is set up.
    pub notify: Option<Arc<notify::Notifier>>,
    /// The exchanges' market data, for browsers on networks that block them.
    pub relay: Arc<relay::Relay>,
    /// What one visitor may ask of the server; see `limits`.
    pub limits: Arc<limits::Limits>,
    /// The series this server works out itself.
    pub indices: Arc<indices::Indices>,
    /// Training's live prices, and its engine's nudge.
    pub training: Arc<training::Live>,
    /// Signed-in browsers' sessions, and which ids are accounts'.
    pub sessions: Arc<session::Sessions>,
    /// The US economic calendar, read in the background.
    pub econ: Arc<econ::Calendar>,
    /// Local mode's account and password; absent on a public server.
    pub local: Option<Arc<crate::local::Local>>,
}

/// An error with the status it answers with. The message goes to the client,
/// so it names the field or the rule — never a connection string.
#[derive(Debug)]
pub struct ApiError(pub StatusCode, pub String);

impl ApiError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, msg.into())
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self(StatusCode::NOT_FOUND, msg.into())
    }

    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self(StatusCode::FORBIDDEN, msg.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

/// Reading files, or unpacking and adding up a lot: off the threads that answer everyone else.
pub async fn aside<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> ApiResult<T> {
    tokio::task::spawn_blocking(work).await.map_err(|e| {
        tracing::error!(error = %e, "work set aside");
        ApiError(StatusCode::INTERNAL_SERVER_ERROR, "could not be worked out".into())
    })
}

impl From<tokio_postgres::Error> for ApiError {
    fn from(e: tokio_postgres::Error) -> Self {
        tracing::error!(error = %e, "database");
        Self(StatusCode::INTERNAL_SERVER_ERROR, "database error".into())
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        tracing::error!(error = %e, "request");
        Self(StatusCode::SERVICE_UNAVAILABLE, "the server could not do that just now".into())
    }
}

impl From<deadpool_postgres::PoolError> for ApiError {
    fn from(e: deadpool_postgres::PoolError) -> Self {
        tracing::error!(error = %e, "pool");
        Self(StatusCode::SERVICE_UNAVAILABLE, "database unavailable".into())
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

/// The header a browser names itself in: a random id it made and keeps.
pub const OWNER_HEADER: &str = "x-tradoor-owner";

/// Whose drawings and workspace a request is about. Long and random enough to
/// be unguessable: knowing it is what makes them yours.
pub fn owner(headers: &axum::http::HeaderMap) -> ApiResult<String> {
    let id = headers.get(OWNER_HEADER).and_then(|v| v.to_str().ok()).unwrap_or_default();
    if valid_owner(id) {
        Ok(id.to_string())
    } else {
        Err(ApiError::bad_request(format!("{OWNER_HEADER} must be this browser's id: 16 to 64 letters, digits and dashes")))
    }
}

pub fn valid_owner(id: &str) -> bool {
    (16..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// Enough of a browser id to tell two apart in a log, and not enough to be one:
/// the whole of it is the only key to that browser's drawings, alerts and
/// Telegram chats, and a log is read by more eyes than a database is.
pub fn short_owner(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

pub fn router(state: AppState, data_dir: PathBuf, web_dir: Option<PathBuf>) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .route("/presence", axum::routing::post(crate::presence::ping))
        // A message is far less than 4 KB: a body past that is refused before it is read.
        .route("/messenger", get(crate::messenger::read).post(crate::messenger::send).layer(axum::extract::DefaultBodyLimit::max(crate::messenger::MAX_BODY)))
        .route("/messenger/{id}/report", axum::routing::post(crate::messenger::report))
        .route("/admin/messenger", get(crate::messenger::moderate_list))
        .route("/admin/messenger/{id}", axum::routing::post(crate::messenger::moderate).layer(axum::extract::DefaultBodyLimit::max(crate::messenger::MAX_BODY)))
        .route("/admin/messenger-mode", axum::routing::post(crate::messenger::moderate_mode))
        .route("/admin/status", get(crate::presence::status))
        .route("/admin/trade-counts", get(crate::trade_counts::admin))
        .route("/admin/gate", get(crate::presence::gate))
        .route("/announcement", get(crate::announce::current))
        .route("/admin/announcement", get(crate::announce::read).put(crate::announce::publish).delete(crate::announce::take_down))
        .route("/promos", get(crate::promos::list))
        .route("/promos/{id}/image", get(crate::promos::image))
        .route("/promos/{id}/seen", axum::routing::post(crate::promos::seen))
        .route("/promos/{id}/click", axum::routing::post(crate::promos::click))
        .route("/admin/promos", get(crate::promos::admin_list).post(crate::promos::create))
        .route("/admin/promos/order", axum::routing::put(crate::promos::reorder))
        .route("/admin/promos/{id}", axum::routing::put(crate::promos::update).delete(crate::promos::delete))
        .route("/admin/promos/{id}/image", axum::routing::put(crate::promos::upload).layer(axum::extract::DefaultBodyLimit::max(crate::promos::MAX_IMAGE + 1024)))
        .route("/snapshots", get(crate::snapshots::list).post(crate::snapshots::create).layer(axum::extract::DefaultBodyLimit::max(crate::snapshots::MAX_IMAGE + 1024)))
        .route("/snapshots/{id}", delete(crate::snapshots::delete))
        .route("/s/{file}", get(crate::snapshots::moved))
        .route("/admin/snapshots", get(crate::snapshots::admin_list))
        .route("/admin/snapshots/{id}", delete(crate::snapshots::admin_delete))
        .route("/admin/scripts", get(crate::scripts::moderate_list))
        .route("/admin/script-alerts", get(crate::alerts::admin_scripts))
        .route("/admin/rule-alerts", get(crate::alerts::admin_rules))
        .route("/admin/scripts/{id}", get(crate::scripts::moderate_read).post(crate::scripts::moderate))
        .route("/scripts", get(crate::scripts::list).post(crate::scripts::create))
        .route("/scripts/{id}", axum::routing::put(crate::scripts::update).delete(crate::scripts::delete))
        .route("/community", get(crate::scripts::community))
        .route("/community/{id}", get(crate::scripts::community_script))
        .route("/community/{id}/drawing", get(crate::showcase::drawing))
        .route("/markets", get(markets))
        .route("/catalog", get(catalog_wire))
        .route("/history", get(history))
        .route("/drawings", get(drawings::list).post(drawings::create).delete(drawings::clear))
        .route("/drawings/{id}", delete(drawings::delete_one).patch(drawings::update))
        .route("/workspaces", get(workspaces::list))
        .route("/workspaces/{id}", get(workspaces::get).put(workspaces::put).delete(workspaces::delete))
        .route("/alerts", get(alerts::list).post(alerts::create).delete(alerts::clear))
        .route("/alerts/restart", axum::routing::post(alerts::restart_all))
        .route("/alerts/log", delete(alerts::clear_log))
        .route("/alerts/{id}", delete(alerts::delete_one).patch(alerts::update))
        .route("/econ", get(econ::calendar))
        .route("/flow", get(flow::state))
        .route("/flow/minutes", get(flow::minutes))
        .route("/signals", get(signals::list))
        .route("/signals/notify", axum::routing::put(signals::set_notify))
        .route("/signals/stats", get(signals::stats))
        .route("/flow/coins/{coin}", axum::routing::put(flow::follow_coin).delete(flow::unfollow_coin))
        .route("/flow/{market}", axum::routing::put(flow::watch))
        .route("/footprint", get(footprint::bars))
        .route("/footprint/day", get(footprint::day))
        .route("/footprint/markets", get(footprint::recorded))
        .route("/footprint/history", get(footprint_history::history))
        .route("/seconds", get(seconds::bars))
        .route("/tape", get(crate::tape::hour))
        .route("/heatmap", get(heatmap::columns))
        .route("/heatmap/markets", get(heatmap::recorded))
        .route("/account", get(account::status))
        .route("/account/signin", axum::routing::post(account::sign_in))
        .route("/account/local", axum::routing::post(crate::local::sign_in))
        .route("/account/signin/{code}", get(account::collected))
        .route("/account/session", delete(account::sign_out).post(account::adopt))
        .route("/account/sessions", delete(account::sign_out_everywhere))
        .route("/account/trade-key", get(account::trade_key))
        .route("/account/username", axum::routing::put(crate::username::claim))
        .route("/account/favourites", get(favourites::list))
        .route("/account/favourites/{kind}", axum::routing::put(favourites::add).delete(favourites::remove))
        .route("/telegram", get(telegram::status).patch(telegram::set_clock))
        .route("/telegram/link", axum::routing::post(telegram::link))
        .route("/telegram/test", axum::routing::post(telegram::test))
        .route("/notify/me", axum::routing::post(notify::me))
        .route("/trade/counts", axum::routing::post(crate::trade_counts::report))
        .route("/oauth/bybit", get(crate::bybit_oauth::start).post(crate::bybit_oauth::connect))
        .route("/oauth/bitget", get(crate::bitget_oauth::offered).post(crate::bitget_oauth::start))
        .route("/oauth/bitget/landed", axum::routing::post(crate::bitget_oauth::landed))
        .route("/oauth/bitget/key", axum::routing::post(crate::bitget_oauth::key))
        .route("/bitget/callback", axum::routing::post(crate::bitget_oauth::callback))
        .route("/trade/{exchange}", axum::routing::post(crate::trade_relay::carry))
        .route("/trade/{exchange}/ticket", axum::routing::post(crate::trade_relay::ticket))
        .route("/telegram/{chat_id}", delete(telegram::unlink).patch(telegram::set_muted))
        .route("/discord", get(discord::status).patch(discord::set_clock))
        .route("/discord/link", axum::routing::post(discord::link))
        .route("/discord/collect/{state}", get(discord::collect))
        .route("/account/merge/{offer}", get(account::merge_offer).post(account::merge))
        .route("/account/key/{provider}", delete(account::unlink))
        .route("/discord/test", axum::routing::post(discord::test))
        .route("/discord/callback", get(discord::callback))
        .route("/discord/{user_id}", delete(discord::unlink).patch(discord::set_muted))
        .route("/push", get(push::status).post(push::subscribe).patch(push::set_clock))
        .route("/push/test", axum::routing::post(push::test))
        .route("/push/{id}", delete(push::unlink).patch(push::set_muted))
        .route("/liquidations/{ticker}", get(liquidations::stats))
        .route("/liquidations/{ticker}/live", get(liquidations::live))
        .route("/open-interest", get(open_interest::candles))
        .route("/liq-map", get(crate::liq_map::ladder))
        .route("/liq-map/heat", get(crate::liq_map::heat))
        .route("/screener", get(crate::screener::rows))
        .route("/funding", get(crate::funding::candles))
        .route("/liquidation-history", get(liquidations::history))
        .route("/long-short", get(crate::long_short::history))
        .route("/depth", get(crate::depth::history))
        .route("/index/candles", get(indices::candles))
        .route("/index/latest", get(indices::latest))
        .route("/journal", get(journal::list).post(journal::create))
        .route("/journal/sync", axum::routing::post(journal::sync))
        .route("/journal/synced", axum::routing::delete(journal::delete_synced))
        .route("/journal/reviews", get(journal::reviews))
        .route("/journal/reviews/{week}", axum::routing::put(journal::save_review))
        .route("/journal/{id}", axum::routing::patch(journal::update).delete(journal::delete_one))
        .route("/training", get(training::state))
        .route("/training/orders", axum::routing::post(training::order))
        .route("/training/version", get(training::version))
        .route("/training/orders/past", get(training::past_orders))
        .route("/training/orders/{id}", axum::routing::delete(training::cancel).patch(training::amend))
        .route("/training/fills", get(training::fills))
        .route("/training/funding", get(training::funding))
        .route("/training/positions/{symbol}/margin", axum::routing::post(training::margin))
        .route("/training/positions/{symbol}", axum::routing::patch(training::exits))
        .route("/training/positions/{symbol}/close", axum::routing::post(training::close))
        .route("/training/positions/{symbol}/reverse", axum::routing::post(training::reverse))
        .route("/training/leverage/{symbol}", axum::routing::put(training::leverage))
        .route("/training/markets", get(training::markets))
        .route("/training/watch/{symbol}", axum::routing::post(training::watch))
        .route("/training/reset", axum::routing::post(training::reset))
        .route("/training/trades", get(training::history))
        .route("/relay/rest", get(relay::rest).post(relay::rest_post))
        .route("/relay/ws", get(relay::ws))
        // Under /api/relay/ws, where nginx passes a WebSocket's upgrade on (deploy/nginx/tradoor.conf).
        .route("/relay/ws/trade/{exchange}", get(crate::trade_relay::ws))
        .layer(middleware::from_fn_with_state(state.clone(), session::middleware))
        .layer(middleware::from_fn_with_state(state.clone(), limits::middleware))
        .layer(CompressionLayer::new())
        .layer(middleware::from_fn(server_timing))
        .with_state(state.clone());

    // Beside the candles' files, worked out as they are asked for: held to the API's rates.
    let bars = Router::new()
        .route("/{venue}/{symbol}/{bar}/{file}", get(footprint::day_file))
        .layer(middleware::from_fn_with_state(state.clone(), limits::middleware))
        .layer(middleware::from_fn(server_timing))
        .with_state(state.clone());

    // Pictures shared by link: outside /api, for a tidy address and for robots.txt.
    let share = Router::new()
        .route("/{file}", get(crate::snapshots::show))
        .layer(middleware::from_fn_with_state(state.clone(), limits::middleware))
        .layer(middleware::from_fn(server_timing))
        .with_state(state);

    let data = Router::new().fallback_service(ServeDir::new(data_dir)).layer(middleware::from_fn(cache_partitions));

    let mut app = Router::new().nest("/api", api).nest("/data/footprint-bars", bars).nest("/data", data).nest("/share", share);
    if let Some(web) = web_dir {
        // The build's own `.br` and `.gz` beside each file, sent as they are.
        let index = ServeFile::new(web.join("index.html")).precompressed_br().precompressed_gzip();
        app = app.fallback_service(ServeDir::new(&web).precompressed_br().precompressed_gzip().fallback(index));
    }
    app.layer(middleware::from_fn(security_headers)).layer(TraceLayer::new_for_http())
}

/// The server's own time on each API answer, as `Server-Timing: app;dur=…`, so
/// a browser can tell it from the network's; one slower than SLOW_MS is logged.
async fn server_timing(req: Request, next: Next) -> Response {
    const SLOW_MS: f64 = 300.0;
    let path = route_name(req.uri().path());
    let started = std::time::Instant::now();
    let mut res = next.run(req).await;
    let ms = started.elapsed().as_secs_f64() * 1000.0;
    if let Ok(value) = HeaderValue::from_str(&format!("app;dur={ms:.1}")) {
        res.headers_mut().insert("server-timing", value);
    }
    if ms > SLOW_MS {
        tracing::warn!(path, ms = ms as u64, status = res.status().as_u16(), "slow answer");
    }
    res
}

/// A path as safe to log: its first two lowercase words, never what follows.
/// Paths carry sign-in codes, Discord states, merge offers and chat ids.
fn route_name(path: &str) -> String {
    let words: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).take_while(|s| s.bytes().all(|b| b.is_ascii_lowercase() || b == b'-')).take(2).collect();
    format!("/{}", words.join("/"))
}

/// Headers every answer carries, whoever serves the page: nginx sets the same
/// (deploy/nginx/tradoor.conf), this covers the server serving it alone.
async fn security_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("strict-origin-when-cross-origin"));
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    res
}

/// Partition files never change once written, so they are cached for a year;
/// a manifest changes whenever the recorder runs and is always revalidated.
async fn cache_partitions(req: Request, next: Next) -> Response {
    let immutable = req.uri().path().ends_with(".tdc.gz");
    let mut res = next.run(req).await;
    let value = if immutable { "public, max-age=31536000, immutable" } else { "no-cache" };
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(value));
    res
}

async fn health(State(state): State<AppState>) -> impl IntoResponse {
    let db = match state.pool.get().await {
        Ok(client) => client.query_one("SELECT 1", &[]).await.is_ok(),
        Err(_) => false,
    };
    let status = if db { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    (status, Json(json!({ "ok": db, "db": db, "local": state.local.is_some() })))
}

async fn markets(State(state): State<AppState>) -> Response {
    let body = state.catalog.get().await;
    ([(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "public, max-age=300")], body.as_ref().clone()).into_response()
}

/// The compact catalogue (see `catalog`): compressed once per refresh, sent so
/// to a browser that takes brotli — every current one — and plain otherwise,
/// for the compression layer to gzip.
async fn catalog_wire(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let wire = state.catalog.wire().await;
    let takes_brotli = headers.get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).is_some_and(|v| v.split(',').any(|e| e.trim().starts_with("br")));
    let kept = [(header::CONTENT_TYPE, "application/json"), (header::VARY, "accept-encoding"), (header::CACHE_CONTROL, "public, max-age=120")];
    if takes_brotli && !wire.brotli.is_empty() {
        (kept, [(header::CONTENT_ENCODING, "br")], wire.brotli).into_response()
    } else {
        (kept, wire.json).into_response()
    }
}

/// What history is on disk, per market and base — read from the manifests the
/// browser also reads, so the two can never disagree.
async fn history(State(state): State<AppState>) -> ApiResult<Json<serde_json::Value>> {
    let data = state.data.clone();
    let markets = tokio::task::spawn_blocking(move || -> Result<Vec<serde_json::Value>, String> {
        let mut out = Vec::new();
        for market in data.markets().map_err(|e| e.to_string())? {
            let Ok(bytes) = std::fs::read(data.manifest_path(&market)) else { continue };
            let Ok(manifest) = serde_json::from_slice::<tradoor_codec::manifest::Manifest>(&bytes) else { continue };
            let bases: serde_json::Map<String, serde_json::Value> = manifest
                .bases
                .iter()
                .map(|(base, list)| {
                    let rows: u64 = list.iter().map(|p| u64::from(p.rows)).sum();
                    let bytes: u64 = list.iter().map(|p| p.bytes).sum();
                    (base.clone(), json!({ "from": list.first().map(|p| p.first_open), "to": list.last().map(|p| p.last_open), "rows": rows, "bytes": bytes, "files": list.len() }))
                })
                .collect();
            out.push(json!({ "market": manifest.market, "updatedAt": manifest.updated_at, "bases": bases }));
        }
        Ok(out)
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(json!({ "markets": markets })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn logged_paths_keep_no_codes_or_ids() {
        assert_eq!(route_name("/account/signin/abcdefgh"), "/account/signin");
        assert_eq!(route_name("/discord/collect/secretstate"), "/discord/collect");
        assert_eq!(route_name("/account/merge/offer-xyz"), "/account/merge");
        assert_eq!(route_name("/telegram/123456789"), "/telegram");
        assert_eq!(route_name("/liquidations/BTCUSDT/live"), "/liquidations");
        assert_eq!(route_name("/footprint/history"), "/footprint/history");
        assert_eq!(route_name("/"), "/");
    }

    #[test]
    fn a_log_carries_the_head_of_a_browser_id_and_no_more() {
        assert!(valid_owner("e6a9ab8350808f3e8e1d6ae47f423b31") && !valid_owner("short") && !valid_owner("has spaces in it"));
        assert_eq!(short_owner("e6a9ab8350808f3e8e1d6ae47f423b31"), "e6a9ab83", "eight characters name it without handing it over");
        assert_eq!(short_owner("abc"), "abc", "and a malformed one is not cut mid-character");
    }
}
