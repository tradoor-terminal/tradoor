//! Every exchange the core trades on: one folder each, that says only how it
//! words things. Adding one is a folder beside the others and a line here.

use crate::hub::Exchange;

mod bybit;

pub fn exchange(id: &str) -> Option<Box<dyn Exchange>> {
    Some(match id {
        "bybit" => Box::new(bybit::Bybit),
        _ => return None,
    })
}
