//! The order core (crates/order) in the browser: one exchange on one network
//! to a copy of this module, so a fault in one leaves the others trading. It
//! imports nothing, so it cannot reach the page, the network or storage, and
//! no key is ever written into it: what is to be signed it hands to the trade
//! worker, which signs it.
//!
//! Text goes in by `or_room` and comes out by `or_out`, as UTF-8. Every call
//! that brings something says what time it is, in ms since 1970.
//!
//! - `or_room(len)`: where to write so many bytes, for the next call alone.
//! - `or_start(len, a, b)`: opens it, `{"exchange","network"}`, `a` and `b` 64
//!   bits of chance; 0 for an exchange the core does not know.
//! - `or_ask(now, len)`: something asked, answered with a `done`.
//! - `or_look(now, len)`: something looked at as it is; its length out.
//! - `or_feed(now, feed, len)`, `or_line(now, account, line, len)`: a message
//!   of a public feed, or on an account's line.
//! - `or_reply(now, id, ok, status, len)`: the answer to something it asked for.
//! - `or_turn(now)`: what is to be done, as JSON; its length out, 0 for nothing.
//! - `or_next()`: when to call `or_turn` again if nothing happens before; or -1.
//! - `or_check(len)`: for the tests alone (`tradoor_order::check`).
#![allow(clippy::missing_safety_doc)]

use std::cell::UnsafeCell;

use tradoor_order::door::Door;
use tradoor_order::json::Json;

#[derive(Default)]
struct All {
    door: Option<Door>,
    read: Vec<u8>,
    said: Vec<u8>,
}

struct Kept(UnsafeCell<All>);
// One thread in a browser module, and no call here is made from inside another: nothing else reads or writes it.
unsafe impl Sync for Kept {}
static KEPT: Kept = Kept(UnsafeCell::new(All { door: None, read: Vec::new(), said: Vec::new() }));

/// Past so much, room made for one long list is given back with the next message.
const KEEP: usize = 1 << 20;

fn all() -> &'static mut All {
    // SAFETY: each call below takes this once, and none calls another.
    unsafe { &mut *KEPT.0.get() }
}

impl All {
    /// What was written for this call.
    fn text(read: &[u8], len: usize) -> &str {
        read.get(..len).and_then(|b| std::str::from_utf8(b).ok()).unwrap_or("")
    }

    fn say(&mut self, text: String) -> usize {
        self.said = text.into_bytes();
        self.said.len()
    }

    /// The door at this time, with what was written.
    fn at(&mut self, now: f64, len: usize) -> Option<(&Door, &str)> {
        let door = self.door.as_ref()?;
        door.at(now);
        Some((door, All::text(&self.read, len)))
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn or_room(len: usize) -> *mut u8 {
    let read = &mut all().read;
    if read.len() < len || (read.len() > KEEP && len < KEEP) {
        *read = vec![0; len.next_power_of_two()];
    }
    read.as_mut_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn or_out() -> *const u8 {
    all().said.as_ptr()
}

#[unsafe(no_mangle)]
pub extern "C" fn or_start(len: usize, a: u32, b: u32) -> u32 {
    #[cfg(feature = "checks")]
    std::panic::set_hook(Box::new(|p| all().said = p.to_string().into_bytes()));
    let all = all();
    let of = Json::read(All::text(&all.read, len));
    let word = |key: &str| of.as_ref().and_then(|j| j.get(key)).map_or("", Json::text);
    let door = Door::open(word("exchange"), word("network"), u64::from(a) << 32 | u64::from(b));
    all.door = door;
    u32::from(all.door.is_some())
}

#[unsafe(no_mangle)]
pub extern "C" fn or_ask(now: f64, len: usize) {
    if let Some((door, text)) = all().at(now, len) {
        door.ask(text);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn or_look(now: f64, len: usize) -> usize {
    let all = all();
    let said = all.at(now, len).map(|(door, text)| door.look(text));
    all.say(said.unwrap_or_default())
}

#[unsafe(no_mangle)]
pub extern "C" fn or_feed(now: f64, feed: usize, len: usize) {
    if let Some((door, text)) = all().at(now, len) {
        door.feed(feed, text);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn or_line(now: f64, account: u32, line: usize, len: usize) {
    if let Some((door, text)) = all().at(now, len) {
        door.line(account, line, text);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn or_reply(now: f64, id: u32, ok: u32, status: u32, len: usize) {
    if let Some((door, text)) = all().at(now, len) {
        door.reply(id, ok != 0, status, text);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn or_turn(now: f64) -> usize {
    let all = all();
    let said = all.at(now, 0).map(|(door, _)| door.turn());
    all.say(said.unwrap_or_default())
}

#[unsafe(no_mangle)]
pub extern "C" fn or_next() -> f64 {
    all().door.as_ref().and_then(Door::next).unwrap_or(-1.0)
}

#[cfg(feature = "checks")]
#[unsafe(no_mangle)]
pub extern "C" fn or_check(len: usize) -> usize {
    let all = all();
    let said = tradoor_order::check::ask(All::text(&all.read, len));
    all.say(said.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(text: &str) -> usize {
        let to = or_room(text.len());
        // SAFETY: so much room was made there.
        unsafe { std::ptr::copy_nonoverlapping(text.as_ptr(), to, text.len()) };
        text.len()
    }

    fn said() -> String {
        String::from_utf8(all().said.clone()).unwrap()
    }

    #[test]
    fn it_starts_asks_and_answers() {
        assert_eq!(or_start(write(r#"{"exchange":"nowhere","network":"mainnet"}"#), 1, 2), 0);
        assert_eq!(or_turn(5.0), 0);
        assert_eq!(or_start(write(r#"{"exchange":"bybit","network":"mainnet"}"#), 1, 2), 1);
        or_ask(10.0, write(r#"{"do":"start","id":7}"#));
        assert!(or_turn(10.0) > 0);
        assert_eq!(said(), r#"[{"do":"read","id":1,"path":"/v5/market/instruments-info?category=linear&limit=1000"}]"#);
        or_reply(20.0, 1, 0, 0, write("no way there"));
        assert!(or_turn(20.0) > 0);
        assert_eq!(said(), r#"[{"do":"done","id":7,"answer":"no way there"}]"#);
        assert_eq!(or_next(), -1.0);
    }
}
