//! Connect with Bybit: Bybit's broker OAuth, for an account added without
//! pasting a key. The page sends its owner to Bybit's own consent page; Bybit
//! comes back to `/bybit-oauth.html` with a code, which the page hands here.
//! This server trades the code, with tradoor's client secret, for a token,
//! and the token for an API key Bybit makes for tradoor on that account; the
//! key and its secret go back to the page in the answer and are kept nowhere
//! here. Bybit binds such a key to this server's address, so the page sends
//! every request of it through the trade relay (trade_relay.rs).
//!
//! `TRADOOR_BYBIT_CLIENT_ID` and `TRADOOR_BYBIT_CLIENT_SECRET` come from
//! Bybit's OAuth admin page; without them the button is not shown.

use std::sync::OnceLock;
use std::time::Duration;

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::api::{ApiError, ApiResult, AppState};
use crate::limits::Rate;

const AUTHORIZE: &str = "https://www.bybit.com/en/oauth";
const TOKEN: &str = "https://api2.bybit.com/oauth/v1/public/access_token";
const KEY: &str = "https://api2.bybit.com/oauth/v1/resource/restrict/openapi";
/// Where Bybit sends its owner back: one of the addresses set on Bybit's OAuth admin page.
pub const BACK: &str = "/bybit-oauth.html";
/// Bybit's own example sends a browser's name: its gateway may turn others away.
const AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
/// A connection is a few presses at most: more is someone trying codes.
const CONNECTS: Rate = Rate { name: "bybit-oauth", per_min: 2.0, burst: 6.0 };
const NOT_OPEN: &str = "Bybit trading is not open to this account yet";

struct Keys {
    id: String,
    secret: String,
}

fn keys() -> Option<&'static Keys> {
    static KEYS: OnceLock<Option<Keys>> = OnceLock::new();
    KEYS.get_or_init(|| {
        let get = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        Some(Keys { id: get("TRADOOR_BYBIT_CLIENT_ID")?, secret: get("TRADOOR_BYBIT_CLIENT_SECRET")? })
    })
    .as_ref()
}

fn client(state: &AppState) -> &'static reqwest::Client {
    static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .dns_resolver(state.relay.doh.resolver())
            .user_agent(AGENT)
            .timeout(Duration::from_secs(10))
            .connect_timeout(Duration::from_secs(4))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("an HTTP client")
    })
}

/// `GET /api/oauth/bybit`: what the page needs to send its owner to Bybit; 404 where it is not set up.
pub async fn start(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let Some(k) = keys() else { return Err(ApiError::not_found("Connect with Bybit is not set up on this server")) };
    if !crate::presence::may_trade(&state, &headers, Some("bybit")).await {
        return Err(ApiError::forbidden(NOT_OPEN));
    }
    Ok(Json(json!({ "authorize": AUTHORIZE, "client_id": k.id, "back": BACK })))
}

#[derive(Deserialize)]
pub struct Code {
    code: String,
}

/// Bybit's code: letters and digits, as its example shows, and short.
fn plain_code(code: &str) -> bool {
    !code.is_empty() && code.len() <= 256 && code.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

/// Why Bybit said no, in its own words where it gave any.
fn said(v: &Value) -> String {
    let words = ["ret_msg", "error_description", "error", "msg", "message"].iter().find_map(|k| v.get(*k).and_then(Value::as_str).filter(|s| !s.is_empty()));
    match words {
        Some(w) => format!("Bybit refused it: {}", w.chars().take(160).collect::<String>()),
        None => "Bybit refused it".into(),
    }
}

/// The token from Bybit's answer to the code.
fn read_token(v: &Value) -> Result<String, String> {
    match v.get("access_token").and_then(Value::as_str) {
        Some(t) if !t.is_empty() && t.len() <= 4096 => Ok(t.to_string()),
        _ => Err(said(v)),
    }
}

/// The key and its secret from Bybit's answer to the token.
fn read_key(v: &Value) -> Result<(String, String), String> {
    if v.get("ret_code").and_then(Value::as_i64).unwrap_or(-1) != 0 {
        return Err(said(v));
    }
    let r = v.get("result");
    let get = |k: &str| r.and_then(|r| r.get(k)).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty() && s.len() <= 256 && s.bytes().all(|b| b.is_ascii_graphic()));
    match (get("api_key"), get("api_secret")) {
        (Some(k), Some(s)) => Ok((k.to_string(), s.to_string())),
        _ => Err("Bybit gave no API key".into()),
    }
}

/// A form value, percent-encoded but for what needs none.
fn encoded(v: &str) -> String {
    v.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

async fn json_of(resp: reqwest::Response) -> Result<Value, String> {
    let status = resp.status();
    let text = resp.text().await.map_err(|_| "Bybit's answer was cut off".to_string())?;
    serde_json::from_str(&text).map_err(|_| format!("Bybit answered {}", status.as_u16()))
}

/// `POST /api/oauth/bybit`: Bybit's code for the API key it makes on that account, given back once and kept nowhere.
pub async fn connect(State(state): State<AppState>, headers: HeaderMap, Json(c): Json<Code>) -> ApiResult<axum::response::Response> {
    let Some(k) = keys() else { return Err(ApiError::not_found("Connect with Bybit is not set up on this server")) };
    if !crate::presence::may_trade(&state, &headers, Some("bybit")).await {
        return Err(ApiError::forbidden(NOT_OPEN));
    }
    let who = crate::presence::signed_in(&state, &headers).unwrap_or_else(|| "local".into());
    if !state.limits.take(CONNECTS, &who) {
        return Ok(crate::limits::too_many("tries to connect with Bybit: wait a minute"));
    }
    let code = c.code.trim();
    if !plain_code(code) {
        return Err(ApiError::bad_request("not a code from Bybit"));
    }
    let http = client(&state);
    let unreached = |_| ApiError(StatusCode::BAD_GATEWAY, "Bybit could not be reached".into());
    let form = [("client_id", k.id.as_str()), ("client_secret", k.secret.as_str()), ("code", code)].map(|(k, v)| format!("{k}={}", encoded(v))).join("&");
    let req = http.post(TOKEN).header(header::CONTENT_TYPE, "application/x-www-form-urlencoded").body(form);
    let token = json_of(req.send().await.map_err(unreached)?).await.and_then(|v| read_token(&v)).map_err(|why| ApiError(StatusCode::BAD_GATEWAY, why))?;
    let (key, secret) = json_of(http.get(KEY).bearer_auth(&token).send().await.map_err(unreached)?).await.and_then(|v| read_key(&v)).map_err(|why| ApiError(StatusCode::BAD_GATEWAY, why))?;
    tracing::info!("bybit oauth: a key made");
    Ok(axum::response::Response::builder()
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store")
        .body(axum::body::Body::from(json!({ "api_key": key, "api_secret": secret }).to_string()))
        .expect("a response"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_plain() {
        assert!(plain_code("sSn87036PCFub1g0FGigexSjT"));
        assert!(!plain_code(""));
        assert!(!plain_code("a&client_secret=x"));
        assert!(!plain_code(&"a".repeat(300)));
    }

    #[test]
    fn forms_are_encoded() {
        assert_eq!(encoded("aB3-_.~"), "aB3-_.~");
        assert_eq!(encoded("a b&c=d/+"), "a%20b%26c%3Dd%2F%2B");
    }

    #[test]
    fn reads_bybit_answers() {
        let t = json!({ "access_token": "eyJ.x.y", "refresh_token": "eyJ.r", "token_type": "bearer", "expires_in": 86400, "refresh_token_expires_in": 2592000 });
        assert_eq!(read_token(&t).unwrap(), "eyJ.x.y");
        assert_eq!(read_token(&json!({ "error": "invalid_grant" })).unwrap_err(), "Bybit refused it: invalid_grant");
        let k = json!({ "ret_code": 0, "ret_msg": "success", "result": { "api_key": "abc", "api_secret": "def" } });
        assert_eq!(read_key(&k).unwrap(), ("abc".into(), "def".into()));
        assert_eq!(read_key(&json!({ "ret_code": 10003, "ret_msg": "token expired" })).unwrap_err(), "Bybit refused it: token expired");
        assert!(read_key(&json!({ "ret_code": 0, "result": { "api_key": "abc" } })).is_err());
    }
}
