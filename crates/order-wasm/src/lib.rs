//! The order core (crates/order) in the browser: the trade worker writes a
//! request (JSON) into this module's memory, calls, and reads the reply from
//! `or_out`. It imports nothing, so it cannot reach the page, the network or
//! storage, and no key is ever written into it.
//!
//! - `or_alloc(len)` / `or_free(ptr, len)`: memory for the request.
//! - `or_check(req, len)`: the core's answers to a list of questions
//!   (`tradoor_order::check`), for the tests; their length out, 0 for a request
//!   it cannot read.
//! - `or_out()`: where the reply is.

use std::cell::UnsafeCell;

struct Out(UnsafeCell<Vec<u8>>);
// One thread in a browser module: nothing else reads or writes it.
unsafe impl Sync for Out {}
static OUT: Out = Out(UnsafeCell::new(Vec::new()));

#[unsafe(no_mangle)]
pub extern "C" fn or_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// `ptr` and `len` from one `or_alloc`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn or_free(ptr: *mut u8, len: usize) {
    // SAFETY: as allocated by `or_alloc`, with nothing in it to drop.
    unsafe { drop(Vec::from_raw_parts(ptr, 0, len.max(1))) }
}

#[unsafe(no_mangle)]
pub extern "C" fn or_out() -> *const u8 {
    // SAFETY: one thread, and no reference to OUT is held across calls.
    unsafe { (*OUT.0.get()).as_ptr() }
}

/// # Safety
/// `len` written bytes at `req`, from `or_alloc`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn or_check(req: *const u8, len: usize) -> usize {
    // SAFETY: as the caller says.
    let text = std::str::from_utf8(unsafe { std::slice::from_raw_parts(req, len) }).unwrap_or("");
    // SAFETY: one thread, and no reference to OUT is held across calls.
    let out = unsafe { &mut *OUT.0.get() };
    *out = tradoor_order::check::ask(text).unwrap_or_default().into_bytes();
    out.len()
}
