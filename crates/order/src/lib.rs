//! tradoor's order core: what an order is held to before it is signed, and how
//! its size and price are written for an exchange.
//!
//! It reaches no network, reads no clock, draws no chance and never sees a key:
//! it is told what happened and says what follows, so the same input always
//! gives the same output. The page's trade worker runs it as WebAssembly
//! (crates/order-wasm).
//!
//! It is being moved here from the TypeScript in `web/src/trade`, a part at a
//! time, and answers exactly as that does until the last of it is gone:
//! `web/src/trade/order-core.test.ts` asks both the same and compares.

pub mod check;
pub mod figures;
pub mod grid;
pub mod json;
pub mod limits;
pub mod price;
