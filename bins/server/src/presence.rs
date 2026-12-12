//! Who has tradoor on screen, and how the server is doing, for its owner alone.
//!
//! A tab says it is here once a minute while it is shown (`POST /api/presence`):
//! only its browser id and when, held in memory, and forgotten after a day or
//! on a restart. So that the day's count survives a restart, each browser seen
//! today is also kept in `presence_day` as a one-way hash, never the id, for
//! two days. `GET /api/admin/status` answers with counts and nothing else —
//! never an id, a name or a Telegram user — and only to the key set as
//! `TRADOOR_ADMIN_KEY`. Without one it is not there at all. It only reads.
//!
//! The key goes in the `Authorization` header, never the address, so no log
//! holds it; it is compared in time that does not depend on how much of it was
//! right; and wrong ones are refused past a few a minute from one address, and
//! from everyone together.
//!
//! The key alone is not enough: every admin request must also come from a
//! live session of the admin account — signed in with Telegram, the account
//! whose username is `@rsalianto` (a username is one account's for good) — so
//! a leaked key opens nothing in another browser. The account is checked
//! first, the key second. A server in local mode has one account, its owner's,
//! and skips the account check.
//!
//! For the page's graph, the most here at once in each five minutes is kept in
//! `presence_sample` for a week: a count, never who.
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::api::{owner, ApiResult, AppState};
use crate::limits::{self, Rate};

/// On screen within this long counts as here now.
const ONLINE_MS: i64 = 2 * 60_000;
const RECENT_MS: i64 = 15 * 60_000;
const DAY_MS: i64 = 86_400_000;
/// Browsers held at most: past this, new ones are not counted rather than held.
const MAX_BROWSERS: usize = 50_000;
/// How often the peak is read and the day's oldest let go.
const TICK: Duration = Duration::from_secs(30);
/// One point of the graph: the most here at once in this long.
const SAMPLE_MS: i64 = 5 * 60_000;
/// Points kept: a week of them.
const KEEP_MS: i64 = 7 * DAY_MS;
/// A key shorter than this is refused, and the page stays off.
const MIN_KEY: usize = 32;
/// Wrong keys from one address, and from every address together.
const WRONG_KEY: Rate = Rate { name: "admin-wrong", per_min: 3.0, burst: 10.0 };
const WRONG_KEYS: Rate = Rate { name: "admin-wrong-all", per_min: 20.0, burst: 40.0 };

pub struct Presence {
    seen: Mutex<HashMap<String, i64>>,
    /// The UTC day, the most here at once in it, and when.
    peak: Mutex<(i64, usize, i64)>,
    key: Option<String>,
    started: i64,
    up: Instant,
    /// How many are here now, as last worked out: what every page is told.
    online: AtomicUsize,
    /// The five minutes being sampled, from when, and the most here in them so far.
    sample: Mutex<(i64, usize)>,
    /// The UTC day, and a hash of each browser seen in it.
    day: Mutex<(i64, HashSet<Hash>)>,
    /// Hashes seen today not yet written to `presence_day`.
    unwritten: Mutex<Vec<Hash>>,
}

type Hash = [u8; 16];

/// A browser id, one way: enough to tell browsers apart, no way back to the id.
fn hash(id: &str) -> Hash {
    let mut out = [0; 16];
    out.copy_from_slice(&Sha256::digest(id.as_bytes())[..16]);
    out
}

/// How many are here, worked out at `now`.
#[derive(Debug, PartialEq)]
struct Counts {
    online: usize,
    recent: usize,
    today: usize,
    online_ids: Vec<String>,
}

impl Presence {
    pub fn start(key: &str, pool: deadpool_postgres::Pool) -> Arc<Self> {
        let key = key.trim();
        let key = match key.len() {
            0 => None,
            n if n < MIN_KEY => {
                tracing::warn!("TRADOOR_ADMIN_KEY is shorter than {MIN_KEY} characters: the status page stays off");
                None
            }
            _ => Some(key.to_string()),
        };
        let presence = Arc::new(Self::new(key));
        let ticking = presence.clone();
        tokio::spawn(async move {
            ticking.load_today(&pool, now_ms()).await;
            let mut every = tokio::time::interval(TICK);
            loop {
                every.tick().await;
                if let Some((at, online)) = ticking.tick(now_ms()) {
                    keep_sample(&pool, at, online).await;
                }
                ticking.write_today(&pool, now_ms()).await;
            }
        });
        presence
    }

    fn new(key: Option<String>) -> Self {
        Self { seen: Mutex::new(HashMap::new()), peak: Mutex::new((0, 0, 0)), key, started: now_ms(), up: Instant::now(), online: AtomicUsize::new(0), sample: Mutex::new((0, 0)), day: Mutex::new((0, HashSet::new())), unwritten: Mutex::new(Vec::new()) }
    }

    fn here(&self, id: &str, now: i64) {
        let Ok(mut seen) = self.seen.lock() else { return };
        if seen.len() < MAX_BROWSERS || seen.contains_key(id) {
            seen.insert(id.to_string(), now);
        }
        drop(seen);
        if self.mark(now.div_euclid(DAY_MS), hash(id))
            && let Ok(mut unwritten) = self.unwritten.lock()
        {
            unwritten.push(hash(id));
        }
    }

    /// `h` counted in `day`: true when it is new there. A later day starts the
    /// count again; an earlier one is past.
    fn mark(&self, day: i64, h: Hash) -> bool {
        let Ok(mut today) = self.day.lock() else { return false };
        if day > today.0 {
            *today = (day, HashSet::new());
        }
        day == today.0 && today.1.len() < MAX_BROWSERS && today.1.insert(h)
    }

    /// How many browsers were seen today, UTC.
    fn today(&self, now: i64) -> usize {
        self.day.lock().ok().filter(|d| d.0 == now.div_euclid(DAY_MS)).map_or(0, |d| d.1.len())
    }

    /// Today's browsers and peak as the database has them, after a restart.
    async fn load_today(&self, pool: &deadpool_postgres::Pool, now: i64) {
        let day = now.div_euclid(DAY_MS);
        let read = async {
            let client = pool.get().await?;
            let ids = client.query("SELECT id FROM presence_day WHERE day = $1", &[&day]).await?;
            let peak = client.query_opt("SELECT online, at FROM presence_sample WHERE at >= $1 ORDER BY online DESC, at LIMIT 1", &[&(day * DAY_MS)]).await?;
            anyhow::Ok((ids, peak))
        };
        match read.await {
            Ok((ids, peak)) => {
                for row in ids {
                    if let Ok(h) = Hash::try_from(row.get::<_, &[u8]>(0)) {
                        self.mark(day, h);
                    }
                }
                if let (Some(row), Ok(mut p)) = (peak, self.peak.lock()) {
                    let (online, at) = (row.get::<_, i32>(0) as usize, row.get::<_, i64>(1));
                    if p.0 != day || online > p.1 {
                        *p = (day, online.max(if p.0 == day { p.1 } else { 0 }), at);
                    }
                }
            }
            Err(e) => tracing::warn!(error = %e, "reading today's visitors"),
        }
    }

    /// Browsers first seen today since the last write, written; days before yesterday let go.
    async fn write_today(&self, pool: &deadpool_postgres::Pool, now: i64) {
        let new = self.unwritten.lock().map(|mut u| std::mem::take(&mut *u)).unwrap_or_default();
        if new.is_empty() {
            return;
        }
        let day = now.div_euclid(DAY_MS);
        let ids: Vec<&[u8]> = new.iter().map(|h| h.as_slice()).collect();
        let write = async {
            let client = pool.get().await?;
            client.execute("INSERT INTO presence_day (day, id) SELECT $1, unnest($2::bytea[]) ON CONFLICT DO NOTHING", &[&day, &ids]).await?;
            client.execute("DELETE FROM presence_day WHERE day < $1", &[&(day - 1)]).await?;
            anyhow::Ok(())
        };
        if let Err(e) = write.await {
            tracing::warn!(error = %e, "writing today's visitors");
        }
    }

    fn counts(&self, now: i64) -> Counts {
        let Ok(seen) = self.seen.lock() else { return Counts { online: 0, recent: 0, today: 0, online_ids: Vec::new() } };
        let day = now - now.rem_euclid(DAY_MS);
        let online_ids: Vec<String> = seen.iter().filter(|(_, at)| now - **at < ONLINE_MS).map(|(id, _)| id.clone()).collect();
        let today = seen.values().filter(|at| **at >= day).count().max(self.today(now));
        Counts { online: online_ids.len(), recent: seen.values().filter(|at| now - **at < RECENT_MS).count(), today, online_ids }
    }

    /// How many have tradoor on screen now, worked out at the last tick: a number, never who.
    pub fn online(&self) -> usize {
        self.online.load(Ordering::Relaxed)
    }

    /// The peak so far today, and the browsers not seen for a day let go.
    /// Answers with the five minutes just ended, when one has: from when, and
    /// the most here in them.
    fn tick(&self, now: i64) -> Option<(i64, usize)> {
        let online = self.counts(now).online;
        self.online.store(online, Ordering::Relaxed);
        if let Ok(mut peak) = self.peak.lock() {
            let day = now.div_euclid(DAY_MS);
            if peak.0 != day {
                *peak = (day, 0, now);
            }
            if online > peak.1 {
                (peak.1, peak.2) = (online, now);
            }
        }
        if let Ok(mut seen) = self.seen.lock() {
            seen.retain(|_, at| now - *at < DAY_MS);
        }
        let at = now - now.rem_euclid(SAMPLE_MS);
        let Ok(mut sample) = self.sample.lock() else { return None };
        let ended = (sample.0 != at && sample.0 != 0).then_some(*sample);
        if sample.0 != at {
            *sample = (at, 0);
        }
        sample.1 = sample.1.max(online);
        ended
    }

    /// The five minutes being sampled now, so far.
    fn sampling(&self) -> Option<(i64, usize)> {
        self.sample.lock().ok().map(|s| *s).filter(|s| s.0 != 0)
    }

    /// Whether `headers` carry the key: false when there is none to carry.
    fn admits(&self, headers: &HeaderMap) -> bool {
        let Some(key) = &self.key else { return false };
        let given = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("");
        same(given.as_bytes(), key.as_bytes())
    }
}

/// Equal, in time that depends on the length alone.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

/// One point of the graph written, and those past a week let go. Not written
/// is only logged: the graph has a gap there.
async fn keep_sample(pool: &deadpool_postgres::Pool, at: i64, online: usize) {
    let write = async {
        let client = pool.get().await?;
        client.execute("INSERT INTO presence_sample (at, online) VALUES ($1, $2) ON CONFLICT (at) DO UPDATE SET online = GREATEST(presence_sample.online, EXCLUDED.online)", &[&at, &(online as i32)]).await?;
        client.execute("DELETE FROM presence_sample WHERE at < $1", &[&(at - KEEP_MS)]).await?;
        anyhow::Ok(())
    };
    if let Err(e) = write.await {
        tracing::warn!(error = %e, "keeping a presence sample");
    }
}

/// The last day's points, oldest first, the five minutes under way last: `[at, online]`.
async fn history(state: &AppState, now: i64) -> Vec<[i64; 2]> {
    let read = async {
        let rows = state.pool.get().await?.query("SELECT at, online FROM presence_sample WHERE at >= $1 ORDER BY at", &[&(now - DAY_MS)]).await?;
        anyhow::Ok(rows.iter().map(|r| [r.get::<_, i64>(0), r.get::<_, i32>(1) as i64]).collect::<Vec<_>>())
    };
    let mut points = read.await.unwrap_or_else(|e| {
        tracing::warn!(error = %e, "admin status: the presence history");
        Vec::new()
    });
    if let Some((at, online)) = state.presence.sampling() {
        points.retain(|p| p[0] != at);
        points.push([at, online as i64]);
    }
    points
}

/// Messages sent, refused and expired a day, the last week, per way of telling:
/// `[{ day, channel, sent, failed, expired }]`, the newest day first.
async fn notify_days(state: &AppState, now: i64) -> Value {
    let since = now - now.rem_euclid(DAY_MS) - 6 * DAY_MS;
    let read = async {
        let rows = state
            .pool
            .get()
            .await?
            .query(
                "SELECT day, channel, sent, failed, expired FROM notify_sent WHERE day >= $1
                 UNION ALL SELECT day, 'telegram', sent, 0, 0 FROM telegram_sent WHERE day >= $1
                 ORDER BY 1 DESC, 2",
                &[&since],
            )
            .await?;
        anyhow::Ok(rows.iter().map(|r| json!({ "day": r.get::<_, i64>(0), "channel": r.get::<_, String>(1), "sent": r.get::<_, i64>(2), "failed": r.get::<_, i64>(3), "expired": r.get::<_, i64>(4) })).collect::<Vec<_>>())
    };
    match read.await {
        Ok(rows) => Value::Array(rows),
        Err(e) => {
            tracing::warn!(error = %e, "admin status: notifications a day");
            Value::Null
        }
    }
}

fn now_ms() -> i64 {
    crate::liquidations::now_ms()
}

/// `POST /api/presence`: this browser has tradoor on screen. Answered with how
/// many have it on screen now, for the count beside the messenger, and when
/// tradoor's developer last wrote in it, for the dot on its button.
pub async fn ping(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    let id = owner(&headers)?;
    state.presence.here(&id, now_ms());
    Ok(Json(json!({ "online": state.presence.online().max(1), "dev": state.messenger.dev_at() })))
}

/// The admin account's username: the only account the status page answers.
const ADMIN_USERNAME: &str = "rsalianto";

/// Whether this request comes from a live Telegram session of the admin
/// account. No session, or one that has ended, is answered without the database.
async fn admin_session(state: &AppState, headers: &HeaderMap) -> bool {
    if state.local.is_some() {
        return true;
    }
    let Some(token) = headers.get(crate::session::SESSION_HEADER).and_then(|v| v.to_str().ok()) else { return false };
    let key = crate::session::hash(token);
    if state.sessions.live_hash(&key).is_none() {
        return false;
    }
    let read = async {
        let client = state.pool.get().await?;
        let row = client
            .query_opt(
                "SELECT 1 FROM account_session s JOIN account_username u ON u.owner = s.owner
                 WHERE s.token_hash = $1 AND s.provider = 'telegram' AND lower(u.name) = $2",
                &[&key, &ADMIN_USERNAME],
            )
            .await?;
        anyhow::Ok(row.is_some())
    };
    read.await.unwrap_or_else(|e| {
        tracing::warn!(error = %e, "admin: the session's account");
        false
    })
}

/// A refusal counted against the wrong-key limits: past a few a minute, not even read.
fn wrong(state: &AppState, headers: &HeaderMap, status: StatusCode, error: &str, what: &str) -> Response {
    let ip = limits::client(headers);
    let allowed = ip.as_deref().is_none_or(|ip| state.limits.take(WRONG_KEY, ip)) && state.limits.take(WRONG_KEYS, "all");
    if !allowed {
        return limits::too_many("wrong keys");
    }
    tracing::warn!(from = ip.as_deref().unwrap_or("?"), "{what}");
    (status, Json(json!({ "error": error, "admin": false }))).into_response()
}

/// The answer for a request that is not the admin's; none for one that is.
/// No key set is no page at all. Then the account (a Telegram session of the
/// admin's), then the key: either wrong is refused, and past a few a minute not even read.
pub async fn refused(state: &AppState, headers: &HeaderMap) -> Option<Response> {
    if state.presence.key.is_none() {
        return Some(StatusCode::NOT_FOUND.into_response());
    }
    if !admin_session(state, headers).await {
        return Some(wrong(state, headers, StatusCode::FORBIDDEN, "not the admin account", "an admin request from another account"));
    }
    if state.presence.admits(headers) {
        return None;
    }
    Some(wrong(state, headers, StatusCode::UNAUTHORIZED, "wrong key", "a wrong admin key"))
}

/// `GET /api/admin/gate`: whether this browser is signed in as the admin
/// account, before the key is asked for. Says nothing else.
pub async fn gate(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if state.presence.key.is_none() {
        return StatusCode::NOT_FOUND.into_response();
    }
    if admin_session(&state, &headers).await {
        return Json(json!({ "admin": true })).into_response();
    }
    wrong(&state, &headers, StatusCode::FORBIDDEN, "not the admin account", "an admin request from another account")
}

/// `GET /api/admin/status`: the counts and the server's state, for the key's holder.
pub async fn status(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(answer) = refused(&state, &headers).await {
        return answer;
    }
    let presence = &state.presence;
    let now = now_ms();
    let counts = presence.counts(now);
    let signed_in = counts.online_ids.iter().filter(|id| state.sessions.is_account(id)).count();
    let peak = presence.peak.lock().map(|p| if p.0 == now.div_euclid(DAY_MS) { (p.1.max(counts.online), p.2) } else { (counts.online, now) }).unwrap_or((counts.online, now));
    let (db_ok, db_ms, telegram) = telegram_counts(&state, now).await;
    let scripts = crate::scripts::counts(&state, now).await;
    let (discord, push) = notify_counts(&state, now).await;
    let history = history(&state, now).await;
    let days = notify_days(&state, now).await;
    let pool = |p: &deadpool_postgres::Pool| {
        let s = p.status();
        json!({ "max": s.max_size, "open": s.size, "inUse": s.size.saturating_sub(s.available), "waiting": s.waiting })
    };
    let body = json!({
        "now": now,
        "users": { "online": counts.online, "signedIn": signed_in, "last15m": counts.recent, "today": counts.today, "peakToday": peak.0, "peakAt": peak.1, "history": history, "sampleMs": SAMPLE_MS },
        "notifyDays": days,
        "telegram": telegram,
        "discord": discord,
        "push": push,
        "scripts": scripts,
        "server": {
            "version": env!("CARGO_PKG_VERSION"),
            "startedAt": presence.started,
            "upSecs": presence.up.elapsed().as_secs(),
            "db": { "ok": db_ok, "ms": db_ms },
            "requests": pool(&state.pool),
            "work": pool(&state.work),
            "memoryMb": memory_mb(),
            "load": load(),
        },
    });
    ([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

/// Accounts signed in with Telegram, chats linked for alerts, the alerts active and the
/// alert messages sent, with how long the database took.
async fn telegram_counts(state: &AppState, now: i64) -> (bool, Option<f64>, Value) {
    let started = Instant::now();
    let day = now - now.rem_euclid(DAY_MS);
    let read = async {
        let client = state.pool.get().await?;
        let row = client
            .query_one(
                "SELECT (SELECT count(DISTINCT owner) FROM account), (SELECT count(*) FROM (SELECT owner FROM account GROUP BY owner HAVING min(since) >= $1) n),
                        (SELECT count(DISTINCT owner) FROM account WHERE seen_at >= $2), (SELECT count(DISTINCT chat_id) FROM telegram_chat),
                        (SELECT count(*) FROM alert WHERE active),
                        (SELECT coalesce(sum(sent), 0)::bigint FROM telegram_sent), (SELECT coalesce(sum(sent), 0)::bigint FROM telegram_sent WHERE day = $1)",
                &[&day, &(now - DAY_MS)],
            )
            .await?;
        let n = |i: usize| row.get::<_, i64>(i);
        anyhow::Ok((n(0), n(1), n(2), n(3), n(4), n(5), n(6)))
    };
    match read.await {
        Ok((accounts, today, seen, chats, active, sent, sent_today)) => (
            true,
            Some((started.elapsed().as_secs_f64() * 10_000.0).round() / 10.0),
            json!({ "bot": state.telegram.is_some(), "accounts": accounts, "newToday": today, "seen24h": seen, "alertChats": chats, "activeAlerts": active, "alertsSent": sent, "alertsSentToday": sent_today }),
        ),
        Err(e) => {
            tracing::warn!(error = %e, "admin status: the database");
            (false, None, json!({ "bot": state.telegram.is_some() }))
        }
    }
}

/// Discord accounts and push devices: how many, how many left on, and the
/// messages sent and refused. Counts only: no name or address leaves here.
async fn notify_counts(state: &AppState, now: i64) -> (Value, Value) {
    let day = now - now.rem_euclid(DAY_MS);
    let read = async {
        let client = state.pool.get().await?;
        let d = client
            .query_one(
                "SELECT count(DISTINCT user_id), count(DISTINCT owner), count(*) FILTER (WHERE NOT muted), count(*) FILTER (WHERE linked_at >= $1), (SELECT count(*) FROM account WHERE provider = 'discord') FROM discord_user",
                &[&day],
            )
            .await?;
        let p = client
            .query_one(
                "SELECT count(*), count(DISTINCT owner), count(*) FILTER (WHERE NOT muted), count(*) FILTER (WHERE linked_at >= $1),
                        count(*) FILTER (WHERE label ILIKE 'iPhone%' OR label ILIKE 'iPad%'), count(*) FILTER (WHERE label ILIKE 'Android%')
                 FROM push_device",
                &[&day],
            )
            .await?;
        let sent = client
            .query("SELECT channel, coalesce(sum(sent), 0)::bigint, coalesce(sum(sent) FILTER (WHERE day = $1), 0)::bigint, coalesce(sum(failed) FILTER (WHERE day = $1), 0)::bigint, coalesce(sum(expired) FILTER (WHERE day = $1), 0)::bigint FROM notify_sent GROUP BY channel", &[&day])
            .await?;
        let of = |channel: &str| {
            let row = sent.iter().find(|r| r.get::<_, String>(0) == channel);
            let n = |i: usize| row.map_or(0, |r| r.get::<_, i64>(i));
            (n(1), n(2), n(3), n(4))
        };
        let n = |r: &tokio_postgres::Row, i: usize| r.get::<_, i64>(i);
        let (ds, dt, df, _) = of("discord");
        let (ps, pt, pf, pe) = of("push");
        anyhow::Ok((
            json!({ "bot": state.discord.is_some(), "signIns": n(&d, 4), "accounts": n(&d, 0), "browsers": n(&d, 1), "on": n(&d, 2), "newToday": n(&d, 3), "sent": ds, "sentToday": dt, "failedToday": df }),
            json!({
                "running": state.push.is_some(), "devices": n(&p, 0), "browsers": n(&p, 1), "on": n(&p, 2), "newToday": n(&p, 3),
                "apple": n(&p, 4), "android": n(&p, 5), "desktop": n(&p, 0) - n(&p, 4) - n(&p, 5),
                "sent": ps, "sentToday": pt, "failedToday": pf, "expiredToday": pe,
            }),
        ))
    };
    match read.await {
        Ok(counts) => counts,
        Err(e) => {
            tracing::warn!(error = %e, "admin status: notification counts");
            (json!({ "bot": state.discord.is_some() }), json!({ "running": state.push.is_some() }))
        }
    }
}

/// This process's resident memory, from Linux's own account of it.
fn memory_mb() -> Option<f64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let kb: f64 = status.lines().find_map(|l| l.strip_prefix("VmRSS:"))?.trim().trim_end_matches("kB").trim().parse().ok()?;
    Some((kb / 102.4).round() / 10.0)
}

/// The host's load over one, five and fifteen minutes.
fn load() -> Option<[f64; 3]> {
    let raw = std::fs::read_to_string("/proc/loadavg").ok()?;
    let mut parts = raw.split_whitespace().map(|p| p.parse::<f64>().ok());
    Some([parts.next()??, parts.next()??, parts.next()??])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn presence(key: Option<&str>) -> Presence {
        Presence::new(key.map(str::to_string))
    }

    #[test]
    fn a_browser_on_screen_counts_as_here_for_two_minutes_and_today_for_the_day() {
        let p = presence(None);
        let now = 20_000 * DAY_MS + 12 * 3_600_000;
        p.here("a", now - 60_000);
        p.here("b", now - 5 * 60_000);
        p.here("c", now - 11 * 3_600_000);
        p.here("d", now - 13 * 3_600_000);
        let c = p.counts(now);
        assert_eq!((c.online, c.recent, c.today), (1, 2, 3), "d was seen yesterday, UTC");
        p.here("a", now);
        assert_eq!(p.counts(now).online, 1, "one browser once, however often it says so");

        p.tick(now);
        assert_eq!(p.peak.lock().unwrap().1, 1);
        p.tick(now + DAY_MS + 1);
        assert!(p.seen.lock().unwrap().is_empty(), "a day without a word lets a browser go");
        assert_eq!(p.peak.lock().unwrap().1, 0, "a new day starts its own peak");
        assert_eq!(p.counts(now + 2 * 3_600_000).today, 3, "today's count outlives the browsers let go");
    }

    #[test]
    fn today_is_counted_by_hash_once_a_browser_and_starts_again_each_day() {
        let p = presence(None);
        let day = 20_000;
        let now = day * DAY_MS + 3_600_000;
        p.here("a", now);
        p.here("a", now + 60_000);
        p.here("b", now);
        assert_eq!(p.today(now), 2);
        assert_eq!(p.unwritten.lock().unwrap().len(), 2, "each written once");
        assert!(!p.mark(day, hash("a")), "known from before a restart: not again");
        assert!(p.mark(day, hash("c")));
        assert!(!p.mark(day - 1, hash("d")), "yesterday is past");
        p.here("a", now + DAY_MS);
        assert_eq!(p.today(now + DAY_MS), 1, "a new day counts afresh");
        assert_ne!(hash("a"), hash("b"));
    }

    #[test]
    fn each_five_minutes_keeps_the_most_here_at_once_in_them() {
        let p = presence(None);
        let at = 20_000 * DAY_MS;
        p.here("a", at);
        p.here("b", at);
        assert_eq!(p.tick(at), None, "the first five minutes have only begun");
        p.seen.lock().unwrap().remove("b");
        assert_eq!(p.tick(at + 60_000), None);
        assert_eq!(p.sampling(), Some((at, 2)), "the most so far, not the last");
        p.here("a", at + SAMPLE_MS);
        assert_eq!(p.tick(at + SAMPLE_MS), Some((at, 2)), "ended, it is handed on to be kept");
        assert_eq!(p.sampling(), Some((at + SAMPLE_MS, 1)));
        assert_eq!(p.tick(at + SAMPLE_MS + 30_000), None, "once");
    }

    #[test]
    fn past_its_size_new_browsers_are_not_held() {
        let p = presence(None);
        for i in 0..MAX_BROWSERS {
            p.here(&format!("id{i}"), 1);
        }
        p.here("one-more", 2);
        p.here("id0", 3);
        let seen = p.seen.lock().unwrap();
        assert_eq!(seen.len(), MAX_BROWSERS);
        assert_eq!(seen.get("id0"), Some(&3), "one already held still counts");
    }

    #[test]
    fn only_the_whole_key_in_the_authorization_header_admits() {
        let key = "k".repeat(40);
        let with = |value: &str| {
            let mut h = HeaderMap::new();
            h.insert(header::AUTHORIZATION, value.parse().unwrap());
            h
        };
        let p = presence(Some(&key));
        assert!(p.admits(&with(&format!("Bearer {key}"))));
        assert!(!p.admits(&with(&format!("Bearer {}", &key[..39]))));
        assert!(!p.admits(&with(&format!("Bearer {key}x"))));
        assert!(!p.admits(&with(&key)), "without the scheme");
        assert!(!p.admits(&HeaderMap::new()));
        assert!(!presence(None).admits(&with("Bearer ")), "no key set admits nobody, an empty one included");
    }

    #[tokio::test]
    async fn a_short_key_leaves_the_page_off() {
        let pool = || deadpool_postgres::Config { url: Some("postgres://nobody@127.0.0.1:1/none".into()), ..Default::default() }.create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls).unwrap();
        assert!(Presence::start("short", pool()).key.is_none());
        assert!(Presence::start("", pool()).key.is_none());
        assert!(Presence::start(&"x".repeat(MIN_KEY), pool()).key.is_some());
    }
}
