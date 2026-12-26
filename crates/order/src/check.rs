//! The core asked one thing at a time, for the tests that hold it to the
//! TypeScript it replaces: a list of questions in, a list of answers out.
//! `[["px", 100.15, …grid], …]` → `["100.2", …]`. Nothing of the app asks here.

use crate::figures::{decimals_of, fixed, grouped, print, round, round_to};
use crate::grid::{decimals, Grid};
use crate::json::{number, quote, Json};
use crate::limits::{guard, is_partial, market_bound, partial_size, spot_refusal, tpsl_of, trigger_limit, Exit, Guards, Kind, Market};
use crate::price::{mid_of, reprice, Best, Worth};

enum Said {
    Text(String),
    Num(f64),
    Yes(bool),
    Nothing,
}

/// The answers to a list of questions; none where it is not one.
pub fn ask(text: &str) -> Option<String> {
    let questions = Json::read(text)?;
    let mut out = String::from("[");
    for (i, q) in questions.list().iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match one(q.list())? {
            Said::Text(s) => quote(&mut out, &s),
            Said::Num(v) => number(&mut out, v),
            Said::Yes(b) => out.push_str(if b { "true" } else { "false" }),
            Said::Nothing => out.push_str("null"),
        }
    }
    out.push(']');
    Some(out)
}

fn one(q: &[Json]) -> Option<Said> {
    let v = |i: usize| q.get(i).map_or(f64::NAN, Json::num);
    let n = |i: usize| v(i) as i32;
    let yes = |i: usize| q.get(i).is_some_and(Json::yes);
    let book = |i: usize| q.get(i).filter(|b| **b != Json::Null).map(|_| Best { bid: v(i), ask: v(i + 1) });
    let grid = |i: usize| Grid { tick: v(i), step: v(i + 1), px_decimals: n(i + 2), sz_decimals: n(i + 3), lot: v(i + 4), digits: n(i + 5), min_qty: v(i + 6), min_usd: v(i + 7) };
    let text = |s: Option<String>| s.map_or(Said::Nothing, Said::Text);
    Some(match q.first()?.text() {
        "json" => text(Json::read(q.get(1)?.text()).map(|j| {
            let mut out = String::new();
            j.write(&mut out);
            out
        })),
        "number" => Said::Num(q.get(1)?.num()),
        "fixed" => Said::Text(fixed(v(1), n(2))),
        "roundTo" => Said::Num(round_to(v(1), n(2))),
        "print" => Said::Text(print(v(1))),
        "decimalsOf" => Said::Num(f64::from(decimals_of(v(1)))),
        "decimals" => Said::Num(f64::from(decimals(v(1)))),
        "grouped" => Said::Text(grouped(v(1))),
        "round" => Said::Num(round(v(1))),
        "onStep" => Said::Num(grid(2).on_step(v(1))),
        "qty" => Said::Text(grid(2).qty(v(1))),
        "px" => Said::Text(grid(2).px(v(1))),
        "pxWithin" => Said::Num(grid(3).px_within(v(1), yes(2))),
        "restOf" => Said::Num(grid(5).rest_of(v(1), v(2), v(3), v(4))),
        "guard" => {
            let m = Market { coin: q.get(1)?.text(), sz_decimals: n(2), min_usd: v(3) };
            let g = Guards { max_usd: v(9), band: v(10), slippage: 0.0 };
            text(guard(&m, book(4), yes(6), v(7), v(8), &g, yes(11)))
        }
        "spotRefusal" => {
            let kind = match q.get(1)?.text() {
                "market" => Kind::Market,
                "limit" => Kind::Limit,
                "stop" => Kind::Stop,
                _ => Kind::StopLimit,
            };
            text(spot_refusal(kind, v(2), v(3), yes(4)).map(Into::into))
        }
        "marketBound" => Said::Num(market_bound(yes(1), v(2), v(3))),
        "tpslOf" => Said::Text(if tpsl_of(yes(1), v(2), book(3)) == Exit::Tp { "tp" } else { "sl" }.into()),
        "triggerLimit" => Said::Num(trigger_limit(yes(1), v(2))),
        "partialSize" => Said::Num(partial_size(v(1), v(2), v(3), |x| grid(4).on_step(x))),
        "isPartial" => Said::Yes(is_partial(v(1), yes(2), v(3))),
        "midOf" => Said::Num(mid_of(book(1))),
        "reprice" => match reprice(v(1), v(2), v(3), Worth { pnl: v(4), roe: v(5), value: 0.0 }, v(6)) {
            None => Said::Nothing,
            Some(w) => Said::Text([w.pnl, w.roe, w.value].map(print).join(" ")),
        },
        _ => return None,
    })
}
