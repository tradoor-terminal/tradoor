//! The sponsors' cards: a few at once, set on the status page with the admin
//! key, and shown to readers one at a time in a corner of the app, in turn.
//! Held in memory, pictures and all, and answered from there, so a page asking
//! costs no database work; kept in `promo` for the next start.
//!
//! A card is text, an https link and an optional picture uploaded here (webp,
//! png, jpeg or avif, a megabyte at most). One may start and end by itself, and
//! be hidden from readers in some countries, by Cloudflare's word on where they
//! are. Views and clicks are counted in memory and written once a minute.
use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;
use tradoor_store::now_ms;

use crate::api::{ApiError, AppState};
use crate::presence::refused;

const MAX_SPONSOR: usize = 30;
const MAX_TITLE: usize = 120;
const MAX_BODY: usize = 1200;
const MAX_LINK: usize = 400;
const MAX_CTA: usize = 30;
const MAX_CARDS: usize = 30;
/// Seconds a card's close button waits, by default and at most.
const CLOSE_AFTER: i32 = 5;
const MAX_CLOSE_AFTER: i32 = 60;
/// A picture's most bytes; the upload's body limit is a little above it.
pub const MAX_IMAGE: usize = 1 << 20;

#[derive(Clone, Debug)]
struct Promo {
    id: i64,
    sponsor: String,
    title: String,
    body: String,
    link: String,
    cta: String,
    image: Option<(Arc<[u8]>, String, i64)>,
    starts: Option<i64>,
    ends: Option<i64>,
    /// Two-letter country codes it is not shown in.
    hide_in: Vec<String>,
    on_air: bool,
    /// Its turn: the lowest is shown first.
    place: i32,
    /// Seconds before it can be closed.
    close_after: i32,
    views: i64,
    clicks: i64,
}

impl Promo {
    /// On, started, not ended, and allowed where the reader is.
    fn shown(&self, now: i64, country: Option<&str>) -> bool {
        self.on_air && self.starts.is_none_or(|s| s <= now) && self.ends.is_none_or(|e| now < e) && country.is_none_or(|c| !self.hide_in.iter().any(|h| h == c))
    }

    fn picture(&self) -> Option<String> {
        self.image.as_ref().map(|(_, _, at)| format!("/api/promos/{}/image?v={at}", self.id))
    }

    fn public(&self) -> serde_json::Value {
        json!({ "id": self.id, "sponsor": self.sponsor, "title": self.title, "body": self.body, "link": self.link, "cta": self.cta, "image": self.picture(), "closeAfter": self.close_after })
    }

    fn admin(&self, now: i64) -> serde_json::Value {
        json!({
            "id": self.id, "sponsor": self.sponsor, "title": self.title, "body": self.body, "link": self.link, "cta": self.cta,
            "image": self.picture(), "starts": self.starts, "ends": self.ends, "hideIn": self.hide_in.join(", "), "onAir": self.on_air,
            "closeAfter": self.close_after, "running": self.shown(now, None), "views": self.views, "clicks": self.clicks,
        })
    }
}

pub struct Promos {
    pool: deadpool_postgres::Pool,
    cards: RwLock<Vec<Promo>>,
    /// Views and clicks not yet written, by card.
    counts: Mutex<HashMap<i64, (i64, i64)>>,
}

impl Promos {
    pub async fn load(pool: deadpool_postgres::Pool) -> anyhow::Result<Arc<Self>> {
        let rows = pool.get().await?.query("SELECT id, sponsor, title, body, link, cta, image, image_type, image_at, starts_at, ends_at, hide_in, on_air, views, clicks, place, close_after FROM promo ORDER BY place, id", &[]).await?;
        let cards = rows
            .iter()
            .map(|r| {
                let image = match (r.get::<_, Option<Vec<u8>>>(6), r.get::<_, Option<String>>(7), r.get::<_, Option<i64>>(8)) {
                    (Some(b), Some(t), Some(at)) => Some((Arc::from(b), t, at)),
                    _ => None,
                };
                Promo { id: r.get(0), sponsor: r.get(1), title: r.get(2), body: r.get(3), link: r.get(4), cta: r.get(5), image, starts: r.get(9), ends: r.get(10), hide_in: countries(&r.get::<_, String>(11)), on_air: r.get(12), views: r.get(13), clicks: r.get(14), place: r.get(15), close_after: r.get(16) }
            })
            .collect();
        let promos = Arc::new(Self { pool, cards: RwLock::new(cards), counts: Mutex::new(HashMap::new()) });
        let keep = promos.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(60));
            loop {
                tick.tick().await;
                keep.write_counts().await;
            }
        });
        Ok(promos)
    }

    fn cards(&self) -> Vec<Promo> {
        self.cards.read().map(|c| c.clone()).unwrap_or_default()
    }

    fn count(&self, id: i64, click: bool) -> bool {
        let Ok(mut cards) = self.cards.write() else { return false };
        let Some(p) = cards.iter_mut().find(|p| p.id == id) else { return false };
        if click { p.clicks += 1 } else { p.views += 1 }
        if let Ok(mut counts) = self.counts.lock() {
            let c = counts.entry(id).or_default();
            if click { c.1 += 1 } else { c.0 += 1 }
        }
        true
    }

    async fn write_counts(&self) {
        let counts = match self.counts.lock() {
            Ok(mut c) if !c.is_empty() => std::mem::take(&mut *c),
            _ => return,
        };
        let write = async {
            let client = self.pool.get().await?;
            for (id, (views, clicks)) in &counts {
                client.execute("UPDATE promo SET views = views + $2, clicks = clicks + $3 WHERE id = $1", &[id, views, clicks]).await?;
            }
            anyhow::Ok(())
        };
        if let Err(e) = write.await {
            tracing::warn!(error = %e, "promo counts not written");
        }
    }
}

/// Two-letter codes, upper case, from a list like "us, GB".
fn countries(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = raw.split([',', ' ', ';']).map(str::trim).filter(|c| c.len() == 2 && c.bytes().all(|b| b.is_ascii_alphabetic())).map(str::to_ascii_uppercase).collect();
    out.dedup();
    out.truncate(60);
    out
}

/// Where Cloudflare says the reader is, if it does.
fn country(headers: &HeaderMap) -> Option<String> {
    let c = headers.get("cf-ipcountry")?.to_str().ok()?.trim().to_ascii_uppercase();
    (c.len() == 2 && c.bytes().all(|b| b.is_ascii_alphabetic())).then_some(c)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    sponsor: String,
    title: String,
    #[serde(default)]
    body: String,
    link: String,
    #[serde(default)]
    cta: String,
    starts: Option<i64>,
    ends: Option<i64>,
    #[serde(default)]
    hide_in: String,
    #[serde(default = "yes")]
    on_air: bool,
    #[serde(default = "close_after")]
    close_after: i32,
}

fn close_after() -> i32 {
    CLOSE_AFTER
}

fn yes() -> bool {
    true
}

#[derive(Debug, PartialEq)]
struct Checked {
    sponsor: String,
    title: String,
    body: String,
    link: String,
    cta: String,
    starts: Option<i64>,
    ends: Option<i64>,
    hide_in: Vec<String>,
    on_air: bool,
    close_after: i32,
}

/// One line: no control characters.
fn line(s: &str) -> String {
    s.trim().chars().map(|c| if c.is_control() { ' ' } else { c }).collect()
}

/// Lines kept, other control characters gone, three blank lines at most in a row.
fn text(s: &str) -> String {
    let s: String = s.trim().replace("\r\n", "\n").chars().filter(|&c| c == '\n' || !c.is_control()).collect();
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if !(c == '\n' && out.ends_with("\n\n\n")) {
            out.push(c);
        }
    }
    out
}

fn checked(d: &Draft) -> Result<Checked, String> {
    let (sponsor, title, body, cta) = (line(&d.sponsor), line(&d.title), text(&d.body), line(&d.cta));
    if sponsor.is_empty() || sponsor.chars().count() > MAX_SPONSOR {
        return Err(format!("the sponsor is 1 to {MAX_SPONSOR} characters"));
    }
    if title.is_empty() || title.chars().count() > MAX_TITLE {
        return Err(format!("a title is 1 to {MAX_TITLE} characters"));
    }
    if body.chars().count() > MAX_BODY {
        return Err(format!("the text is {MAX_BODY} characters at most"));
    }
    if cta.chars().count() > MAX_CTA {
        return Err(format!("the button says {MAX_CTA} characters at most"));
    }
    let link = d.link.trim();
    if !link.starts_with("https://") || link.len() > MAX_LINK || link.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"' || c == '<' || c == '>' || c == '\\') {
        return Err(format!("the link is an https:// address of {MAX_LINK} characters at most"));
    }
    if let (Some(s), Some(e)) = (d.starts, d.ends)
        && e <= s
    {
        return Err("it ends after it starts".into());
    }
    if !(0..=MAX_CLOSE_AFTER).contains(&d.close_after) {
        return Err(format!("it can be closed after 0 to {MAX_CLOSE_AFTER} seconds"));
    }
    Ok(Checked { sponsor, title, body, link: link.to_string(), cta, starts: d.starts, ends: d.ends, hide_in: countries(&d.hide_in), on_air: d.on_air, close_after: d.close_after })
}

/// What kind of picture the bytes are, by their first few: none of anything else.
fn picture_type(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if b.len() > 12 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else if b.len() > 12 && &b[4..8] == b"ftyp" && (&b[8..12] == b"avif" || &b[8..12] == b"avis") {
        Some("image/avif")
    } else {
        None
    }
}

/// `GET /api/promos`: the cards running where the reader is; five minutes in their browser.
pub async fn list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let (now, at) = (now_ms(), country(&headers));
    let cards: Vec<_> = state.promos.cards().iter().filter(|p| p.shown(now, at.as_deref())).map(Promo::public).collect();
    ([(header::CACHE_CONTROL, "private, max-age=300")], Json(json!({ "promos": cards }))).into_response()
}

/// `GET /api/promos/{id}/image`: the picture; its address changes with it, so it keeps.
pub async fn image(State(state): State<AppState>, Path(id): Path<i64>) -> Response {
    let found = state.promos.cards().into_iter().find(|p| p.id == id).and_then(|p| p.image);
    match found {
        Some((bytes, kind, _)) => ([(header::CONTENT_TYPE, kind), (header::CACHE_CONTROL, "public, max-age=31536000, immutable".into())], Bytes::from_owner(bytes)).into_response(),
        None => ApiError::not_found("no picture").into_response(),
    }
}

fn counted(state: &AppState, headers: &HeaderMap, id: i64, click: bool) -> Response {
    let ip = crate::limits::client(headers).unwrap_or_default();
    if !state.limits.take(crate::limits::WRITES, &format!("promo:{ip}")) {
        return crate::limits::too_many("counts");
    }
    if state.promos.count(id, click) { StatusCode::NO_CONTENT.into_response() } else { ApiError::not_found("no such card").into_response() }
}

/// `POST /api/promos/{id}/seen`: a card shown.
pub async fn seen(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<i64>) -> Response {
    counted(&state, &headers, id, false)
}

/// `POST /api/promos/{id}/click`: a card's link opened.
pub async fn click(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<i64>) -> Response {
    counted(&state, &headers, id, true)
}

fn every(state: &AppState) -> Response {
    let now = now_ms();
    let cards: Vec<_> = state.promos.cards().iter().map(|p| p.admin(now)).collect();
    ([(header::CACHE_CONTROL, "no-store")], Json(json!({ "promos": cards }))).into_response()
}

/// `GET /api/admin/promos`: every card in its turn, with its counts.
pub async fn admin_list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(answer) = refused(&state, &headers).await {
        return answer;
    }
    every(&state)
}

/// `POST /api/admin/promos`: a new card, without a picture yet.
pub async fn create(State(state): State<AppState>, headers: HeaderMap, Json(draft): Json<Draft>) -> Response {
    if let Some(answer) = refused(&state, &headers).await {
        return answer;
    }
    let c = match checked(&draft) {
        Ok(c) => c,
        Err(why) => return ApiError::bad_request(why).into_response(),
    };
    if state.promos.cards().len() >= MAX_CARDS {
        return ApiError::bad_request(format!("{MAX_CARDS} cards at most: delete an old one")).into_response();
    }
    let id = now_ms();
    let hide = c.hide_in.join(",");
    // Last in the turn.
    let place = state.promos.cards().iter().map(|p| p.place).max().unwrap_or(0) + 1;
    let put = async { anyhow::Ok(state.pool.get().await?.execute("INSERT INTO promo (id, sponsor, title, body, link, cta, starts_at, ends_at, hide_in, on_air, place, close_after) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)", &[&id, &c.sponsor, &c.title, &c.body, &c.link, &c.cta, &c.starts, &c.ends, &hide, &c.on_air, &place, &c.close_after]).await?) };
    if let Err(e) = put.await {
        return ApiError::from(e).into_response();
    }
    let p = Promo { id, sponsor: c.sponsor, title: c.title, body: c.body, link: c.link, cta: c.cta, image: None, starts: c.starts, ends: c.ends, hide_in: c.hide_in, on_air: c.on_air, place, close_after: c.close_after, views: 0, clicks: 0 };
    if let Ok(mut cards) = state.promos.cards.write() {
        cards.push(p);
    }
    tracing::info!(id, "promo added");
    ([(header::CACHE_CONTROL, "no-store")], Json(json!({ "id": id }))).into_response()
}

/// `PUT /api/admin/promos/{id}`: a card's words, link, dates or switch changed.
pub async fn update(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<i64>, Json(draft): Json<Draft>) -> Response {
    if let Some(answer) = refused(&state, &headers).await {
        return answer;
    }
    let c = match checked(&draft) {
        Ok(c) => c,
        Err(why) => return ApiError::bad_request(why).into_response(),
    };
    let hide = c.hide_in.join(",");
    let put = async { anyhow::Ok(state.pool.get().await?.execute("UPDATE promo SET sponsor = $2, title = $3, body = $4, link = $5, cta = $6, starts_at = $7, ends_at = $8, hide_in = $9, on_air = $10, close_after = $11 WHERE id = $1", &[&id, &c.sponsor, &c.title, &c.body, &c.link, &c.cta, &c.starts, &c.ends, &hide, &c.on_air, &c.close_after]).await?) };
    match put.await {
        Ok(0) => return ApiError::not_found("no such card").into_response(),
        Ok(_) => {}
        Err(e) => return ApiError::from(e).into_response(),
    }
    if let Ok(mut cards) = state.promos.cards.write()
        && let Some(p) = cards.iter_mut().find(|p| p.id == id)
    {
        (p.sponsor, p.title, p.body, p.link, p.cta, p.starts, p.ends, p.hide_in, p.on_air, p.close_after) = (c.sponsor, c.title, c.body, c.link, c.cta, c.starts, c.ends, c.hide_in, c.on_air, c.close_after);
    }
    every(&state)
}

/// `PUT /api/admin/promos/{id}/image`: the card's picture, the bytes as the body.
pub async fn upload(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<i64>, body: Bytes) -> Response {
    if let Some(answer) = refused(&state, &headers).await {
        return answer;
    }
    if body.len() > MAX_IMAGE {
        return ApiError::bad_request("a picture is a megabyte at most").into_response();
    }
    let Some(kind) = picture_type(&body) else {
        return ApiError::bad_request("a picture is webp, png, jpeg or avif").into_response();
    };
    let at = now_ms();
    let bytes = body.to_vec();
    let put = async { anyhow::Ok(state.pool.get().await?.execute("UPDATE promo SET image = $2, image_type = $3, image_at = $4 WHERE id = $1", &[&id, &bytes, &kind, &at]).await?) };
    match put.await {
        Ok(0) => return ApiError::not_found("no such card").into_response(),
        Ok(_) => {}
        Err(e) => return ApiError::from(e).into_response(),
    }
    if let Ok(mut cards) = state.promos.cards.write()
        && let Some(p) = cards.iter_mut().find(|p| p.id == id)
    {
        p.image = Some((Arc::from(bytes), kind.to_string(), at));
    }
    every(&state)
}

#[derive(Deserialize)]
pub struct Order {
    ids: Vec<i64>,
}

/// `PUT /api/admin/promos/order`: the cards' turn, first shown first. Cards
/// left out keep their order after the ones named.
pub async fn reorder(State(state): State<AppState>, headers: HeaderMap, Json(order): Json<Order>) -> Response {
    if let Some(answer) = refused(&state, &headers).await {
        return answer;
    }
    let cards = state.promos.cards();
    let ids = in_turn(&cards.iter().map(|p| p.id).collect::<Vec<_>>(), &order.ids);
    let put = async {
        let mut client = state.pool.get().await?;
        let tx = client.transaction().await?;
        for (n, id) in ids.iter().enumerate() {
            tx.execute("UPDATE promo SET place = $2 WHERE id = $1", &[id, &(n as i32 + 1)]).await?;
        }
        tx.commit().await?;
        anyhow::Ok(())
    };
    if let Err(e) = put.await {
        return ApiError::from(e).into_response();
    }
    if let Ok(mut cards) = state.promos.cards.write() {
        for p in cards.iter_mut() {
            p.place = ids.iter().position(|id| *id == p.id).map_or(i32::MAX, |n| n as i32 + 1);
        }
        cards.sort_by_key(|p| (p.place, p.id));
    }
    every(&state)
}

/// `now` reordered: the ids `wanted` names first, as it names them, then the rest as they were.
fn in_turn(now: &[i64], wanted: &[i64]) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::with_capacity(now.len());
    for id in wanted.iter().chain(now) {
        if now.contains(id) && !out.contains(id) {
            out.push(*id);
        }
    }
    out
}

/// `DELETE /api/admin/promos/{id}`: the card gone, counts and all.
pub async fn delete(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<i64>) -> Response {
    if let Some(answer) = refused(&state, &headers).await {
        return answer;
    }
    let gone = async { anyhow::Ok(state.pool.get().await?.execute("DELETE FROM promo WHERE id = $1", &[&id]).await?) };
    if let Err(e) = gone.await {
        return ApiError::from(e).into_response();
    }
    if let Ok(mut cards) = state.promos.cards.write() {
        cards.retain(|p| p.id != id);
    }
    if let Ok(mut counts) = state.promos.counts.lock() {
        counts.remove(&id);
    }
    every(&state)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(link: &str) -> Draft {
        Draft { sponsor: " BingX ".into(), title: "Christmas Wish Festival".into(), body: "Line one\r\n\n\n\n\nLine two\u{7}".into(), link: link.into(), cta: String::new(), starts: None, ends: None, hide_in: "us, gb,x,USA".into(), on_air: true, close_after: 5 }
    }

    #[test]
    fn a_draft_keeps_its_lines_and_an_https_link_alone() {
        let ok = checked(&draft("https://bingx.com/activity/Christmas2026?ref=WVGO7C")).unwrap();
        assert_eq!(ok.sponsor, "BingX");
        assert_eq!(ok.body, "Line one\n\n\nLine two", "lines kept, three in a row at most, no bell");
        assert_eq!(ok.hide_in, ["US", "GB"]);
        for bad in ["http://bingx.com", "javascript:alert(1)", "https://a.example/\"><x", "https://a b"] {
            assert!(checked(&draft(bad)).is_err(), "{bad}");
        }
        assert!(checked(&Draft { title: String::new(), ..draft("https://a.example") }).is_err());
        assert!(checked(&Draft { body: "b".repeat(MAX_BODY + 1), ..draft("https://a.example") }).is_err());
        assert!(checked(&Draft { starts: Some(10), ends: Some(10), ..draft("https://a.example") }).is_err(), "ends after it starts");
        assert!(checked(&Draft { close_after: 61, ..draft("https://a.example") }).is_err());
        assert_eq!(checked(&Draft { close_after: 0, ..draft("https://a.example") }).map(|c| c.close_after), Ok(0), "closed at once");
    }

    #[test]
    fn a_new_turn_puts_the_named_cards_first_and_keeps_the_rest() {
        assert_eq!(in_turn(&[1, 2, 3, 4], &[3, 1]), [3, 1, 2, 4]);
        assert_eq!(in_turn(&[1, 2], &[9, 2, 2]), [2, 1], "unknown and twice-named ids are skipped");
    }

    #[test]
    fn a_picture_is_known_by_its_first_bytes() {
        assert_eq!(picture_type(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
        assert_eq!(picture_type(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(picture_type(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(picture_type(b"\0\0\0\x1cftypavif\0\0"), Some("image/avif"));
        assert_eq!(picture_type(b"<svg onload=alert(1)>"), None, "no svg: it runs script");
        assert_eq!(picture_type(b"GIF89a"), None);
    }

    #[test]
    fn a_card_runs_between_its_dates_and_outside_its_countries() {
        let p = Promo { id: 1, sponsor: "s".into(), title: "t".into(), body: String::new(), link: "https://a".into(), cta: String::new(), image: None, starts: Some(100), ends: Some(200), hide_in: vec!["US".into()], on_air: true, place: 1, close_after: 5, views: 0, clicks: 0 };
        assert!(!p.shown(99, None) && p.shown(100, None) && !p.shown(200, None));
        assert!(!p.shown(150, Some("US")) && p.shown(150, Some("ID")));
        assert!(!Promo { on_air: false, ..p }.shown(150, None));
    }
}
