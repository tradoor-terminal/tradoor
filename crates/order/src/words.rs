//! What a refusal means, read from its words: each exchange has its own, and so
//! have the browser's failed requests.

pub const WATCHING: &str = "Watching only: this account has no API key";
pub const LOCKED: &str = "The keys are locked: unlock them to trade";
/// The kill switch pressed before spot orders were read: what it could not cancel is said, never taken for done.
pub const SPOT_UNREAD: &str = "Its spot orders are not read yet, none of them was cancelled. Try again in a moment";
pub const USDC_UNREAD: &str = "Its positions priced in USDC are not read yet, none of them was closed. Try again in a moment";
/// Said with a close that did not go through: an exit taken off all the same would leave the position without a stop.
pub const KEPT: &str = " (its TP / SL are kept)";
/// How a close that went through begins when something of the position's TP / SL stays.
pub const LEFT: &str = "Closed, but its TP / SL could not be taken off";

/// Whether any of these is said, however it is written.
pub fn says(text: &str, any: &[&str]) -> bool {
    let text = text.as_bytes();
    any.iter().any(|w| text.windows(w.len()).any(|t| t.eq_ignore_ascii_case(w.as_bytes())))
}

/// `an`d after it, later in the same sentence, any of `then`.
pub fn then(text: &str, first: &str, then: &[&str]) -> bool {
    text.split('.').any(|part| {
        let at = part.as_bytes().windows(first.len()).position(|t| t.eq_ignore_ascii_case(first.as_bytes()));
        // On bytes, as the words looked for are plain ones.
        at.is_some_and(|i| part.get(i + first.len()..).is_some_and(|rest| says(rest, then)))
    })
}

/// A gateway's own fault, `answered 502`.
fn gateway(text: &str) -> bool {
    let (text, word) = (text.as_bytes(), b"answered 5");
    text.windows(word.len() + 2).any(|t| t[..word.len()].eq_ignore_ascii_case(word) && t[word.len()..].iter().all(u8::is_ascii_digit))
}

/// An error that leaves it open whether the exchange took the order: no answer came, or it does not know itself.
/// Such an order is kept and looked for, as one placed: sent again unseen it could fill twice.
pub fn unanswered(no: &str) -> bool {
    const SAID: &[&str] = &[
        "check the order before", "could not be reached", "did not answer", "no answer", "connection closed", "timeout", "time out", "timedout", "timed out",
        "failed to fetch", "load failed", "networkerror", "network connection",
    ];
    says(no, SAID) || gateway(no)
}

/// Not an answer either way: worth asking again a little later.
pub fn not_now(no: &str) -> bool {
    const SAID: &[&str] = &[
        "locked", "fewer requests", "was not sent", "nothing was sent", "wait a moment", "wait a minute", "wait a few seconds", "try again",
        "too many requests", "too_many requests", "too many_requests", "too_many_requests", "too frequent", "rate limit",
    ];
    unanswered(no) || says(no, SAID)
}

/// An exchange has no order by the name it was asked for.
pub fn no_such(no: &str) -> bool {
    gone(no) || then(no, "order", &["not exist", "not found", "cannot be found"])
}

/// An order that is not there: done already, as far as a cancel goes.
pub fn gone(no: &str) -> bool {
    says(no, &["no such order"])
}

/// Refused for its time, or not reached: what reading the clock and the way again may put right.
pub fn astray(no: &str) -> bool {
    no.contains("clock is off") || no.contains("could not be reached")
}

pub fn locked(no: &str) -> bool {
    no.contains("locked")
}

/// An exchange's fault of its own, after which it does not say whether the order was taken.
pub fn own_fault(exchange: &str) -> String {
    format!("{exchange} had a fault of its own and may have taken it all the same: check the order before sending it again")
}
