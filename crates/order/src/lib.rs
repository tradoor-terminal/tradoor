//! tradoor's order core: an account on an exchange, what it holds, what is
//! asked of it, and the limits every order is held to before it goes.
//!
//! It reaches no network, reads no clock and never sees a key: it is told what
//! happened (`Door`), and says what is to be done (`Act`). The same calls
//! always end the same way. The page's trade worker runs it as WebAssembly
//! (crates/order-wasm); a program of its own can run it as it is.
//!
//! From the outside in:
//! - `door`: everything there is to ask of it, as text.
//! - `hub`: one exchange, its markets and prices; `account`, `orders`, `close`:
//!   an account on it, its orders and the way out; `ledger`: what it holds.
//! - `exchanges`: a folder for each, that says only how it words things.
//! - `limits`, `grid`, `price`, `figures`: the sums an order's money hangs on.
//! - `run`, `json`, `map`, `time`, `words`, `kinds`: what they are made with.
//!
//! It is being moved here from the TypeScript in `web/src/trade`, an exchange
//! at a time, and answers as that does until the last of it is gone.
// Comparisons are the way round they are so that what is no number is refused, not let through.
#![allow(clippy::neg_cmp_op_on_partial_ord)]

pub mod account;
#[cfg(feature = "checks")]
pub mod check;
mod close;
pub mod door;
mod exchanges;
pub mod figures;
pub mod grid;
pub mod hub;
pub mod json;
pub mod kinds;
pub mod ledger;
pub mod limits;
mod map;
mod orders;
pub mod price;
pub mod run;
mod time;
pub mod words;
