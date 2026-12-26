//! Bybit's refusals and endings, in words for the person.

use crate::figures::{print, some};
use crate::json::Json;
use crate::words::then;

pub const UNKNOWN_KEY: &str = "Bybit does not know this API key";
pub const NOT_ALLOWED: &str = "This API key may not do this: give it Orders and Positions, read and write, on Bybit";
/// The same of an order priced in USDC: a key is given those apart.
pub const NO_USDC: &str = "This API key may not trade what is priced in USDC: give it USDC contracts too, on Bybit";
pub const GONE: &str = "Bybit has no such order open: it filled, or was cancelled";
const FAULT: &str = "Bybit had a fault of its own and may have taken it all the same: check the order before sending it again";
const SHORT: &str = "Not enough free in your Bybit account";
const FAR: &str = "The price is past what Bybit takes from the market's own now";
const TERMS: &str = "Bybit wants its terms for this market accepted first: do that on Bybit";
const PAST: &str = "The price is already past this trigger: it would fire at once";

/// More at once than it takes: it goes once more.
pub const BUSY: f64 = 10006.0;

/// Its refusals by number.
fn word(code: i64) -> Option<&'static str> {
    Some(match code {
        10000 | 10016 => FAULT,
        10002 => "This device's clock is off: set it to update by itself, then try again",
        10003 => UNKNOWN_KEY,
        10004 => "Wrong secret for this API key",
        10005 => NOT_ALLOWED,
        10006 => "Too many requests at once for Bybit: wait a moment",
        10009 => "Bybit does not serve this network",
        10010 => "This API key is bound to another IP address: on Bybit, take its IP addresses off",
        10018 => "Too many requests from this network for Bybit: wait a moment",
        10024 | 110132 => "Bybit does not offer this where the account is",
        10028 => "Bybit takes this from a unified trading account alone",
        33004 => "This API key has expired: make a new one on Bybit",
        110001 | 110008 | 170143 | 170213 => GONE,
        110003 => "The price is outside what Bybit takes now",
        110004 | 110007 | 110012 | 110045 | 110052 | 170131 => SHORT,
        110009 => "Too many stops open on this account",
        110010 | 170142 | 170190 => "Bybit has no such order open: it was cancelled",
        110013 => "Bybit does not allow this leverage here",
        110017 => "Reduce only, and there is nothing for it to reduce",
        110020 => "Too many open orders on this account",
        110023 => "Bybit takes only orders that reduce on this market now",
        110044 => "Not enough margin free in your Bybit account",
        110079 => "Bybit is still working on this order: try again in a moment",
        110090 => "Larger than Bybit allows at this leverage: lower the leverage or the size",
        110092 | 110093 => PAST,
        110094 | 170140 => "Below Bybit's smallest order",
        110120 | 110121 => FAR,
        110123 | 110125 => TERMS,
        170139 => "Bybit has no such order open: it filled",
        170193 => "The price is above what Bybit takes for a buy now",
        170194 => "The price is below what Bybit takes for a sell now",
        170218 => "Post only, and it would have crossed the book",
        _ => return None,
    })
}

/// What an answer says: none where it was taken. One with no number on it says nothing of what became of the request.
pub fn answer(m: &Json) -> Option<String> {
    match m.get("retCode") {
        Some(code) => refusal(code.num(), m.get("retMsg").map_or("", Json::text)),
        None => refusal(10016.0, ""),
    }
}

/// What an answer's number says, or none where it was taken. What asks for what is so already is no fault.
pub fn refusal(code: f64, msg: &str) -> Option<String> {
    if [0.0, 34040.0, 110025.0, 110026.0, 110043.0].contains(&code) {
        return None;
    }
    let known = if code.fract() == 0.0 { word(code as i64) } else { None };
    Some(match known {
        Some(w) => w.into(),
        None if msg.is_empty() => format!("Bybit refused it ({})", print(code)),
        None => format!("{msg} ({})", print(code)),
    })
}

/// Its trade socket refuses a login by number, its account's in words alone.
pub fn login(code: f64, said: &str) -> String {
    if some(code) {
        return refusal(code, said).unwrap_or_default();
    }
    if then(said, "key", &["invalid", "expired"]) || then(said, "invalid", &["key"]) {
        UNKNOWN_KEY.into()
    } else if said.is_empty() {
        "Bybit refused the login".into()
    } else {
        said.into()
    }
}

/// The key itself refused: asking again changes nothing.
pub fn key_refused(why: &str) -> bool {
    ["does not know this API key", "Wrong secret", "has expired", "bound to another IP"].iter().any(|w| why.contains(w))
}

/// Why Bybit ended an order, where nobody asked it to.
pub fn ending(why: &str) -> Option<&'static str> {
    Some(match why {
        "EC_PostOnlyWillTakeLiquidity" => "post only, and it would have crossed the book",
        "EC_NoImmediateQtyToFill" | "EC_NoEnoughQtyToFill" | "EC_CancelForNoFullFill" => "the book had too little to fill it",
        "EC_BySelfMatch" | "CancelBySmp" => "it would have traded with your own order",
        "EC_ReachRiskPriceLimit" | "EC_ReachMarketPriceLimit" => "its price was past what Bybit takes now",
        "EC_InvalidSymbolStatus" => "Bybit does not trade this market now",
        "CancelByReduceOnly" => "there was nothing left for it to reduce",
        "CancelByPrepareLiq" | "CancelAllBeforeLiq" => "to free margin, the account near liquidation",
        "CancelByPrepareAdl" | "CancelAllBeforeAdl" => "the position was reduced by the exchange (ADL)",
        "CancelBySettle" | "CancelByDelivery" => "the market is being delisted",
        "CancelByCannotAffordOrderCost" => "not enough free for it any more",
        "CancelByAdmin" => "Bybit took it off itself",
        _ => return None,
    })
}

/// Ends a person asked for, or that go with something else they see.
pub fn quiet(cancel: &str) -> bool {
    ["CancelByUser", "CancelByTpSlTsClear", "CancelByOCO", "CancelByDCP"].iter().any(|w| cancel.starts_with(w))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_says_it_was_taken_was_taken() {
        let of = |text: &str| answer(&Json::read(text).unwrap());
        assert_eq!(of(r#"{"retCode":0,"retMsg":"OK"}"#), None);
        assert_eq!(of(r#"{"retCode":110043,"retMsg":"Set leverage not modified"}"#), None);
        for odd in ["{}", "[]", r#"{"ok":true}"#, r#"{"retCode":10016}"#] {
            assert!(crate::words::unanswered(&of(odd).unwrap()), "{odd}");
        }
        for no in [r#"{"retCode":0.5}"#, r#"{"retCode":"x","retMsg":"what"}"#, r#"{"retCode":-1}"#, r#"{"retCode":[0]}"#] {
            assert!(of(no).is_some(), "{no}");
        }
    }
}
