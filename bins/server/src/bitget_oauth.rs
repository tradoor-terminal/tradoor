//! Connect with Bitget: its Fast API for brokers, an account added without
//! pasting a key. Bitget calls it OAuth, but no code is traded: the page
//! sends its owner to Bitget's own consent page with a link signed here
//! (`start`); once they agree, Bitget's server posts the API key it made to
//! `/api/bitget/callback`, encrypted to tradoor's public key (`callback`),
//! and sends the browser back to `/bitget-oauth.html`, which reports here
//! (`landed`). The trade worker that waits for the key is then given it, once
//! (`key`). Until then it is held in memory alone, ten minutes at most.
//! Bitget binds such a key to this server's address, so every request of it
//! goes through the trade relay (trade_relay.rs).
//!
//! What ties the three together is `serialNo`, made here for one account's one
//! try. Its link could be sent to someone else to agree to, and their key
//! would come for whoever made it: so a key is handed over only once the
//! browser that agreed has come back signed in to the account that asked, and
//! any other browser coming back throws the key away. Bitget signs neither
//! `serialNo` nor `redirectUrl`, so this holds only as far as Bitget sends
//! people to no other site: the admin's alone until that is known.
//!
//! `TRADOOR_BITGET_CLIENT_ID` is from Bitget's console and
//! `TRADOOR_BITGET_PRIVATE_KEY` the private half of the key registered there
//! (PKCS#8, with or without its BEGIN and END lines); without them the button
//! is not shown.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use aws_lc_rs::rsa::{Pkcs1PrivateDecryptingKey, PrivateDecryptingKey};
use aws_lc_rs::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Form, Json};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::Deserialize;
use serde_json::{json, Value};
use tradoor_store::{now_ms, sha256_hex};

use crate::api::{ApiError, ApiResult, AppState};
use crate::limits::Rate;

const AUTHORIZE: &str = "https://www.bitget.com/en/account/oauth";
/// Where Bitget sends its owner back.
const BACK: &str = "/bitget-oauth.html";
/// How long one try lasts: Bitget's own advice for its serial number.
const TRY: Duration = Duration::from_secs(600);
/// A callback's time may be this far off, by Bitget's guide.
const CLOCK_MS: i64 = 5 * 60_000;
/// A key waits this long before it is given, for another browser's coming back to be heard of.
const SETTLE: Duration = Duration::from_secs(2);
/// One request for the key waits this long for it, then is asked again.
const HOLD: Duration = Duration::from_secs(20);
/// A connection is a few presses at most.
const STARTS: Rate = Rate { name: "bitget-oauth", per_min: 2.0, burst: 6.0 };
/// Answers opened with the private key, from one address: nobody may feed it guesses.
const OPENED: Rate = Rate { name: "bitget-oauth-opened", per_min: 10.0, burst: 20.0 };
const NOT_SET_UP: &str = "Connect with Bitget is not set up on this server";
const NOT_OPEN: &str = "Connect with Bitget is not open to this account yet";

struct Keys {
    id: String,
    sign: RsaKeyPair,
    open: Pkcs1PrivateDecryptingKey,
}

impl Keys {
    fn read(id: &str, pem: &str) -> Option<Keys> {
        // An .env file holds it on one line, its line breaks written `\n` or gone.
        let body: String = pem.replace("\\n", "\n").replace("-----BEGIN PRIVATE KEY-----", "").replace("-----END PRIVATE KEY-----", "").split_whitespace().collect();
        let der = STANDARD.decode(body).ok()?;
        Some(Keys { id: id.to_string(), sign: RsaKeyPair::from_pkcs8(&der).ok()?, open: Pkcs1PrivateDecryptingKey::new(PrivateDecryptingKey::from_pkcs8(&der).ok()?).ok()? })
    }

    /// Bitget's signature: names and values joined in the names' order, SHA-256 with RSA, in base64.
    fn signed(&self, fields: &[(&str, &str)]) -> Option<String> {
        let mut fields = fields.to_vec();
        fields.sort();
        let text: String = fields.iter().flat_map(|(k, v)| [*k, *v]).collect();
        let mut sig = vec![0; self.sign.public_modulus_len()];
        self.sign.sign(&RSA_PKCS1_SHA256, &aws_lc_rs::rand::SystemRandom::new(), text.as_bytes(), &mut sig).ok()?;
        Some(STANDARD.encode(sig))
    }

    /// What Bitget encrypted to tradoor's public key, a block at a time.
    fn opened(&self, sealed: &str) -> Option<String> {
        // A `+` sent as it is in a form or an address reads as a space.
        let sealed = STANDARD.decode(sealed.trim().replace(' ', "+")).ok()?;
        let block = self.open.key_size_bytes();
        if sealed.is_empty() || sealed.len() % block != 0 || sealed.len() > 4 * block {
            return None;
        }
        let mut text = Vec::new();
        for part in sealed.chunks(block) {
            let mut out = vec![0; self.open.min_output_size()];
            text.extend_from_slice(self.open.decrypt(part, &mut out).ok()?);
        }
        String::from_utf8(text).ok()
    }
}

fn keys() -> Option<&'static Keys> {
    static KEYS: OnceLock<Option<Keys>> = OnceLock::new();
    KEYS.get_or_init(|| {
        let get = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        let (id, pem) = (get("TRADOOR_BITGET_CLIENT_ID")?, get("TRADOOR_BITGET_PRIVATE_KEY")?);
        let keys = Keys::read(&id, &pem);
        if keys.is_none() {
            tracing::error!("TRADOOR_BITGET_PRIVATE_KEY is not an RSA private key in PKCS#8: no Connect with Bitget");
        }
        keys
    })
    .as_ref()
}

/// The key Bitget made, as the page keeps it.
#[derive(Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct Made {
    api_key: String,
    secret: String,
    passphrase: String,
}

/// One try to connect, from the press to the key's handing over.
struct Try {
    owner: String,
    /// The name Bitget knows the account by (`user_of`).
    user: String,
    began: Instant,
    made: Option<(Made, Instant)>,
    landed: bool,
}

/// Why no key comes: the try is over.
type Over = &'static str;
const GONE: Over = "This try to connect with Bitget is over: press Connect with Bitget again";
const ELSEWHERE: Over = "Bitget sent its answer to another browser, so the key was thrown away: agree in the browser you started in, signed in to tradoor";
const REFUSED: Over = "Bitget did not connect the account";

/// The tries under way by their serial number, and why the ended ones ended.
#[derive(Default)]
struct Tries {
    live: HashMap<String, Try>,
    over: HashMap<String, (String, Over, Instant)>,
}

impl Tries {
    fn sweep(&mut self, now: Instant) {
        self.live.retain(|_, t| now.duration_since(t.began) < TRY);
        self.over.retain(|_, o| now.duration_since(o.2) < TRY);
    }

    /// A new try; an account's one before it ends.
    fn begin(&mut self, serial: &str, owner: &str, now: Instant) {
        self.sweep(now);
        self.live.retain(|_, t| t.owner != owner);
        self.live.insert(serial.to_string(), Try { owner: owner.to_string(), user: user_of(owner), began: now, made: None, landed: false });
    }

    fn end(&mut self, serial: &str, why: Over, now: Instant) {
        if let Some(t) = self.live.remove(serial) {
            self.over.insert(serial.to_string(), (t.owner, why, now));
        }
    }

    /// Bitget's key for a try, taken once.
    fn made(&mut self, serial: &str, user: &str, made: Made, now: Instant) -> bool {
        self.sweep(now);
        match self.live.get_mut(serial) {
            Some(t) if t.user == user && t.made.is_none() => {
                t.made = Some((made, now));
                true
            }
            _ => false,
        }
    }

    /// A browser came back with Bitget's word on a try: only the one that began it, once, and only with a yes.
    fn landed(&mut self, serial: &str, owner: Option<&str>, agreed: bool, now: Instant) -> Result<(), Over> {
        self.sweep(now);
        let Some(t) = self.live.get_mut(serial) else { return Err(self.over.get(serial).map_or(GONE, |o| o.1)) };
        let why = if owner != Some(t.owner.as_str()) || t.landed {
            ELSEWHERE
        } else if !agreed {
            REFUSED
        } else {
            t.landed = true;
            return Ok(());
        };
        self.end(serial, why, now);
        Err(why)
    }

    /// The key, once it is in, its browser is back and nothing spoke against it; None while it is waited for.
    fn take(&mut self, serial: &str, owner: &str, now: Instant) -> Result<Option<Made>, Over> {
        self.sweep(now);
        match self.live.get(serial) {
            Some(t) if t.owner == owner => {
                if !(t.landed && t.made.as_ref().is_some_and(|m| now.duration_since(m.1) >= SETTLE)) {
                    return Ok(None);
                }
                Ok(self.live.remove(serial).and_then(|t| t.made).map(|m| m.0))
            }
            _ => Err(self.over.get(serial).filter(|o| o.0 == owner).map_or(GONE, |o| o.1)),
        }
    }
}

fn tries() -> std::sync::MutexGuard<'static, Tries> {
    static TRIES: OnceLock<Mutex<Tries>> = OnceLock::new();
    TRIES.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// What Bitget is told an account is called: always the same, and nothing to find the account by.
fn user_of(owner: &str) -> String {
    sha256_hex(format!("tradoor connect with bitget {owner}").as_bytes())[..32].to_string()
}

/// The signed-in account a request is from; local mode's owner has one name on every browser.
fn who(state: &AppState, headers: &HeaderMap) -> Option<String> {
    if state.local.is_some() { Some("local".into()) } else { crate::presence::signed_in(state, headers) }
}

/// The account asking, where Connect with Bitget is open to it.
async fn asking(state: &AppState, headers: &HeaderMap) -> ApiResult<(&'static Keys, String)> {
    let Some(k) = keys() else { return Err(ApiError::not_found(NOT_SET_UP)) };
    if !crate::presence::admin_session(state, headers).await {
        return Err(ApiError::forbidden(NOT_OPEN));
    }
    let Some(owner) = who(state, headers) else { return Err(ApiError::forbidden(NOT_OPEN)) };
    Ok((k, owner))
}

/// An answer no cache keeps.
fn unkept(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

/// `GET /api/oauth/bitget`: whether this account may connect so; 404 where it is not set up.
pub async fn offered(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    asking(&state, &headers).await?;
    Ok(unkept(StatusCode::OK, json!({ "open": true })))
}

/// The consent page's address for a try.
fn consent(k: &Keys, user: &str, serial: &str, site: &str, now: i64) -> Option<String> {
    let time = now.to_string();
    let sign = k.signed(&[("clientUserId", user), ("timestamp", &time), ("clientId", &k.id)])?;
    let back = format!("{site}{BACK}");
    let query = crate::discord::form(&[("clientUserId", user), ("timestamp", &time), ("clientId", &k.id), ("redirectUrl", &back), ("sign", &sign), ("serialNo", serial)]);
    Some(format!("{AUTHORIZE}?{query}"))
}

/// `POST /api/oauth/bitget`: a try begun, and the address of Bitget's consent page for it. Asked at the press: Bitget
/// takes the link for five minutes.
pub async fn start(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    let (k, owner) = asking(&state, &headers).await?;
    if !state.limits.take(STARTS, &owner) {
        return Ok(crate::limits::too_many("tries to connect with Bitget: wait a minute"));
    }
    let Some(site) = crate::discord::origin(&headers) else { return Err(ApiError::bad_request("not asked from tradoor's own page")) };
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "no random numbers".into()))?;
    let serial: String = random.iter().map(|b| format!("{b:02x}")).collect();
    let Some(url) = consent(k, &user_of(&owner), &serial, &site, now_ms()) else {
        return Err(ApiError(StatusCode::INTERNAL_SERVER_ERROR, "the link to Bitget could not be signed".into()));
    };
    tries().begin(&serial, &owner, Instant::now());
    // A key nobody comes for is not kept past its time.
    tokio::spawn(async {
        tokio::time::sleep(TRY + Duration::from_secs(1)).await;
        tries().sweep(Instant::now());
    });
    Ok(unkept(StatusCode::OK, json!({ "url": url, "serial": serial })))
}

/// Bitget's post as its guide lists it; what else it sends is not needed.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Posted {
    client_user_id: String,
    timestamp: String,
    sign: String,
    data: String,
}

/// The try a post is for and its key, if it is Bitget's and of now.
fn read_post(k: &Keys, p: &Posted, now: i64) -> Option<(String, Made)> {
    let time: i64 = p.timestamp.trim().parse().ok()?;
    if now.abs_diff(time) > CLOCK_MS as u64 {
        return None;
    }
    let serial = k.opened(&p.sign)?;
    let made: Made = serde_json::from_str(&k.opened(&p.data)?).ok()?;
    let plain = |v: &str| !v.is_empty() && v.len() <= 256 && v.bytes().all(|b| b.is_ascii_graphic());
    (plain(&made.api_key) && plain(&made.secret) && plain(&made.passphrase)).then_some((serial, made))
}

/// `POST /api/bitget/callback`: the key Bitget made, from its own server. Every refusal is the same words, so
/// nobody learns from them what the private key made of what they sent.
pub async fn callback(State(state): State<AppState>, headers: HeaderMap, Form(p): Form<Posted>) -> Response {
    let answer = |status: StatusCode, code: &str, msg: &str| unkept(status, json!({ "code": code, "msg": msg, "requestTime": now_ms().to_string() }));
    let Some(k) = keys() else { return answer(StatusCode::NOT_FOUND, "40404", "not set up") };
    // Bitget's own servers are few addresses for everybody's keys: these wait on the try, which must be under way.
    if tries().live.is_empty() || !state.limits.take(OPENED, &crate::limits::client(&headers).unwrap_or_default()) {
        return answer(StatusCode::BAD_REQUEST, "40000", "refused");
    }
    let took = read_post(k, &p, now_ms()).is_some_and(|(serial, made)| tries().made(&serial, &p.client_user_id, made, Instant::now()));
    if !took {
        tracing::warn!("bitget oauth: a callback refused");
        return answer(StatusCode::BAD_REQUEST, "40000", "refused");
    }
    tracing::info!("bitget oauth: a key came");
    answer(StatusCode::OK, "00000", "success")
}

#[derive(Deserialize)]
pub struct Landed {
    sign: String,
    state: String,
}

/// `POST /api/oauth/bitget/landed`: `/bitget-oauth.html`, on what Bitget sent the browser back with. Any browser may
/// say so: one that is not the try's own ends it.
pub async fn landed(State(state): State<AppState>, headers: HeaderMap, Json(l): Json<Landed>) -> ApiResult<Response> {
    let Some(k) = keys() else { return Err(ApiError::not_found(NOT_SET_UP)) };
    if !state.limits.take(OPENED, &crate::limits::client(&headers).unwrap_or_default()) {
        return Ok(crate::limits::too_many("answers from Bitget"));
    }
    let owner = who(&state, &headers);
    let Some(serial) = k.opened(&l.sign) else { return Err(ApiError::bad_request("not an answer from Bitget")) };
    let agreed = k.opened(&l.state).as_deref() == Some("SUCCESS");
    match tries().landed(&serial, owner.as_deref(), agreed, Instant::now()) {
        Ok(()) => Ok(unkept(StatusCode::OK, json!({ "agreed": true }))),
        Err(why) => Err(ApiError(StatusCode::CONFLICT, why.into())),
    }
}

#[derive(Deserialize)]
pub struct Serial {
    serial: String,
}

/// `POST /api/oauth/bitget/key`: the key, given once to the account that asked; 202 while it is not in yet.
pub async fn key(State(state): State<AppState>, headers: HeaderMap, Json(s): Json<Serial>) -> ApiResult<Response> {
    let (_, owner) = asking(&state, &headers).await?;
    let until = Instant::now() + HOLD;
    loop {
        let now = Instant::now();
        match tries().take(&s.serial, &owner, now) {
            Err(why) => return Err(ApiError(StatusCode::CONFLICT, why.into())),
            Ok(Some(m)) => {
                tracing::info!("bitget oauth: a key handed over");
                return Ok(unkept(StatusCode::OK, json!({ "api_key": m.api_key, "api_secret": m.secret, "passphrase": m.passphrase })));
            }
            Ok(None) if now >= until => return Ok(unkept(StatusCode::ACCEPTED, json!({ "waiting": true }))),
            Ok(None) => {}
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::encoding::{AsDer, Pkcs8V1Der};
    use aws_lc_rs::rsa::{KeySize, Pkcs1PublicEncryptingKey};
    use aws_lc_rs::signature::{KeyPair as _, UnparsedPublicKey, RSA_PKCS1_2048_8192_SHA256};

    /// A key pair of this run's own, and Bitget's side of it.
    struct Pair {
        keys: Keys,
        pem: String,
        theirs: Pkcs1PublicEncryptingKey,
    }

    fn pair() -> Pair {
        let made = PrivateDecryptingKey::generate(KeySize::Rsa2048).unwrap();
        let der: Pkcs8V1Der = made.as_der().unwrap();
        let pem = STANDARD.encode(der.as_ref());
        Pair { keys: Keys::read("77", &pem).unwrap(), pem, theirs: Pkcs1PublicEncryptingKey::new(made.public_key()).unwrap() }
    }

    impl Pair {
        fn sealed(&self, text: &str) -> String {
            let mut out = vec![0; self.theirs.ciphertext_size()];
            let n = self.theirs.encrypt(text.as_bytes(), &mut out).unwrap().len();
            STANDARD.encode(&out[..n])
        }
    }

    fn made() -> Made {
        Made { api_key: "bg_1".into(), secret: "s".into(), passphrase: "p".into() }
    }

    #[test]
    fn the_private_key_reads_with_its_lines_or_without() {
        let p = pair();
        let lines = p.pem.as_bytes().chunks(64).map(|c| std::str::from_utf8(c).unwrap()).collect::<Vec<_>>();
        for sep in ["\n", "\\n"] {
            assert!(Keys::read("1", &format!("-----BEGIN PRIVATE KEY-----{sep}{}{sep}-----END PRIVATE KEY-----", lines.join(sep))).is_some());
        }
        assert!(Keys::read("1", "not a key").is_none());
    }

    #[test]
    fn the_link_is_signed_as_bitgets_example_signs() {
        let p = pair();
        let url = consent(&p.keys, "123", "abc", "https://tradoorterminal.com", 1_691_117_744_470).unwrap();
        assert!(url.starts_with("https://www.bitget.com/en/account/oauth?clientUserId=123&timestamp=1691117744470&clientId=77&redirectUrl=https%3A%2F%2Ftradoorterminal.com%2Fbitget-oauth.html&sign="));
        assert!(url.ends_with("&serialNo=abc"));
        let sign = p.keys.signed(&[("timestamp", "1691117744470"), ("clientId", "77"), ("clientUserId", "123")]).unwrap();
        let public = UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, p.keys.sign.public_key().as_ref());
        public.verify(b"clientId77clientUserId123timestamp1691117744470", &STANDARD.decode(sign).unwrap()).expect("names in their order, each with its value");
    }

    #[test]
    fn reads_bitgets_post_and_nothing_else() {
        let p = pair();
        let now = 1_700_000_000_000;
        let key = r#"{"apiKey":"bg_1","passphrase":"p","secret":"s"}"#;
        let post = |time: i64, sign: String, data: String| Posted { client_user_id: "u".into(), timestamp: time.to_string(), sign, data };
        assert_eq!(read_post(&p.keys, &post(now - 60_000, p.sealed("abc"), p.sealed(key)), now), Some(("abc".into(), made())));
        // A form that left its plus signs as they are.
        assert!(read_post(&p.keys, &post(now, p.sealed("abc").replace('+', " "), p.sealed(key).replace('+', " ")), now).is_some());
        assert!(read_post(&p.keys, &post(now - CLOCK_MS - 1, p.sealed("abc"), p.sealed(key)), now).is_none(), "an old one");
        assert!(read_post(&p.keys, &post(i64::MIN, p.sealed("abc"), p.sealed(key)), now).is_none());
        assert!(read_post(&p.keys, &post(now, pair().sealed("abc"), p.sealed(key)), now).is_none(), "to another key");
        assert!(read_post(&p.keys, &post(now, p.sealed("abc"), p.sealed("{}")), now).is_none());
        assert!(read_post(&p.keys, &post(now, "abc".into(), p.sealed(key)), now).is_none());
    }

    #[test]
    fn a_key_is_given_once_to_the_browser_that_began_and_came_back() {
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        for key_first in [true, false] {
            let mut t = Tries::default();
            t.begin("abc", "me", t0);
            assert_eq!(t.take("abc", "me", at(1)), Ok(None));
            if key_first {
                assert!(t.made("abc", &user_of("me"), made(), at(30)));
                assert_eq!(t.take("abc", "me", at(40)), Ok(None), "its browser is not back");
            }
            t.landed("abc", Some("me"), true, at(41)).unwrap();
            if !key_first {
                assert_eq!(t.take("abc", "me", at(41)), Ok(None), "its key is not in");
                assert!(t.made("abc", &user_of("me"), made(), at(41)));
                assert_eq!(t.take("abc", "me", at(42)), Ok(None), "not at once");
            }
            assert_eq!(t.take("abc", "someone", at(50)), Err(GONE));
            assert_eq!(t.take("abc", "me", at(50)), Ok(Some(made())));
            assert_eq!(t.take("abc", "me", at(51)), Err(GONE));
        }
    }

    #[test]
    fn a_key_someone_else_agreed_to_is_thrown_away() {
        let now = Instant::now();
        for other in [None, Some("victim")] {
            let mut t = Tries::default();
            t.begin("abc", "me", now);
            assert!(t.made("abc", &user_of("me"), made(), now));
            assert_eq!(t.landed("abc", other, true, now), Err(ELSEWHERE));
            assert_eq!(t.take("abc", "me", now + SETTLE), Err(ELSEWHERE));
        }
        // Even after a coming back made up by whoever began it.
        let mut t = Tries::default();
        t.begin("abc", "me", now);
        t.landed("abc", Some("me"), true, now).unwrap();
        assert!(t.made("abc", &user_of("me"), made(), now));
        assert_eq!(t.landed("abc", Some("victim"), true, now), Err(ELSEWHERE));
        assert_eq!(t.take("abc", "me", now + SETTLE), Err(ELSEWHERE));
    }

    #[test]
    fn a_try_ends_with_a_no_its_time_or_the_next_one() {
        let now = Instant::now();
        let mut t = Tries::default();
        t.begin("a", "me", now);
        assert_eq!(t.landed("a", Some("me"), false, now), Err(REFUSED));
        assert_eq!(t.take("a", "me", now), Err(REFUSED));
        t.begin("b", "me", now);
        assert!(!t.made("b", "another user", made(), now));
        assert!(t.made("b", &user_of("me"), made(), now));
        assert!(!t.made("b", &user_of("me"), made(), now), "one key a try");
        t.begin("c", "me", now);
        assert_eq!(t.take("b", "me", now), Err(GONE));
        assert!(!t.made("c", &user_of("me"), made(), now + TRY));
        assert!(t.live.is_empty());
    }
}
