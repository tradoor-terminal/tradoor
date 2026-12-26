//! What the core runs on: its tasks, its time and what it asks of the world.
//!
//! The core does nothing itself. It leaves an `Act` for the host (the trade
//! worker in a browser, a program anywhere else) and waits for its reply. Time
//! is what the host says it is, and chance comes from the host's own seed, so
//! the same calls always end the same way.

use std::cell::{Cell, RefCell};
use std::future::{poll_fn, Future};
use std::pin::Pin;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Wake, Waker};

use crate::kinds::Name;

/// Something on its way.
pub type Soon<'a, T> = Pin<Box<dyn Future<Output = T> + 'a>>;

/// What the host is asked to do. One with an `id` waits for `Run::reply`.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    /// For the page, as JSON (`FromWorker` in protocol.ts).
    Say(String),
    /// An account changed: what it looks like now is there to be read.
    Fresh { account: Name },
    /// Read an account's key and wipe it, to know that it is there and unlocked.
    Unlock { id: u32, account: Name },
    /// A request signed with an account's key. The host signs none but those it knows.
    Rest { id: u32, account: Name, post: bool, path: &'static str, query: String, body: String, quiet: bool },
    /// A public read, by its path.
    Read { id: u32, path: String },
    /// The exchange's clock and the way to it, read again.
    Afresh { id: u32 },
    /// An account's sockets opened, or closed for good.
    Lines { account: Name, on: bool },
    /// Whether a line is open, or is within a moment.
    Ready { id: u32, account: Name, line: usize },
    /// Something asked on a line, `text` its parameters: the host says it as the exchange wants it said, with the time and
    /// a name its answer comes back under.
    Ask { id: u32, account: Name, line: usize, op: &'static str, text: String },
    /// A message with no answer of its own.
    Tell { account: Name, line: usize, text: String },
    /// All a public feed is to follow from here on.
    Follow { feed: usize, topics: Vec<String> },
    /// The activity list: `what` the first time a number is used, then how it went.
    Note { n: u32, account: Name, what: Option<String>, state: &'static str, detail: String, late: bool },
    /// What the exchange said of an order, for the tests alone.
    #[cfg(feature = "checks")]
    Sent { id: Name, no: Option<String> },
    /// The day an account's key stops.
    Expires { account: Name, until: f64 },
    /// What was asked at the door is done: its answer, as JSON.
    Done { id: u32, answer: String },
}

/// What the host says to an `Act` that waits.
#[derive(Clone, Debug, Default)]
pub struct Reply {
    pub ok: bool,
    /// HTTP's, where there was one.
    pub status: u32,
    /// The answer as it came, or in words why there is none.
    pub text: String,
}

#[derive(Default)]
struct Slot {
    reply: Option<Reply>,
    waker: Option<Waker>,
}

/// An answer on its way.
pub struct Waiting(Rc<RefCell<Slot>>);

impl Future for Waiting {
    type Output = Reply;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Reply> {
        let mut s = self.0.borrow_mut();
        match s.reply.take() {
            Some(r) => Poll::Ready(r),
            None => {
                s.waker = Some(cx.waker().clone());
                Poll::Pending
            }
        }
    }
}

/// The tasks to look at next.
type Queue = Arc<Mutex<Vec<usize>>>;

struct Knock {
    task: usize,
    queue: Queue,
}

impl Wake for Knock {
    fn wake(self: Arc<Self>) {
        if let Ok(mut q) = self.queue.lock() {
            q.push(self.task);
        }
    }
}

/// Someone asleep until a time.
struct Sleeper {
    at: f64,
    n: u32,
    up: Rc<Cell<bool>>,
    waker: Waker,
}

#[derive(Default)]
struct Inner {
    now: Cell<f64>,
    seed: Cell<u64>,
    count: Cell<u32>,
    tasks: RefCell<Vec<Option<Soon<'static, ()>>>>,
    free: RefCell<Vec<usize>>,
    queue: Queue,
    sleepers: RefCell<Vec<Sleeper>>,
    slots: RefCell<Vec<(u32, Rc<RefCell<Slot>>)>>,
    acts: RefCell<Vec<Act>>,
}

#[derive(Clone, Default)]
pub struct Run(Rc<Inner>);

impl Run {
    pub fn new(seed: u64) -> Run {
        let run = Run::default();
        run.0.seed.set(seed);
        run
    }

    /// Milliseconds since 1970.
    pub fn now(&self) -> f64 {
        self.0.now.get()
    }

    /// Chance enough for a name nobody else has (splitmix64); nothing secret is made of it.
    pub fn chance(&self) -> u32 {
        let s = self.0.seed.get().wrapping_add(0x9e37_79b9_7f4a_7c15);
        self.0.seed.set(s);
        let z = (s ^ (s >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        let z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) >> 32) as u32
    }

    fn count(&self) -> u32 {
        let n = self.0.count.get().wrapping_add(1).max(1);
        self.0.count.set(n);
        n
    }

    pub fn act(&self, act: Act) {
        self.0.acts.borrow_mut().push(act);
    }

    /// Asks the host, and waits for what it says.
    pub fn ask(&self, act: impl FnOnce(u32) -> Act) -> Waiting {
        let id = self.count();
        let slot = Rc::new(RefCell::new(Slot::default()));
        self.0.slots.borrow_mut().push((id, slot.clone()));
        self.act(act(id));
        Waiting(slot)
    }

    /// A number for something noted in the activity list.
    pub fn number(&self) -> u32 {
        self.count()
    }

    /// Something that goes on by itself.
    pub fn spawn(&self, work: impl Future<Output = ()> + 'static) {
        let work: Soon<'static, ()> = Box::pin(work);
        let free = self.0.free.borrow_mut().pop();
        let mut tasks = self.0.tasks.borrow_mut();
        let task = free.unwrap_or(tasks.len());
        match tasks.get_mut(task) {
            Some(place) => *place = Some(work),
            None => tasks.push(Some(work)),
        }
        drop(tasks);
        if let Ok(mut q) = self.0.queue.lock() {
            q.push(task);
        }
    }

    pub fn sleep(&self, ms: f64) -> impl Future<Output = ()> + use<> {
        let (run, at) = (self.clone(), self.now() + ms.max(0.0));
        let mut asleep: Option<Rc<Cell<bool>>> = None;
        poll_fn(move |cx| match &asleep {
            Some(up) if up.get() => Poll::Ready(()),
            Some(_) => Poll::Pending,
            None => {
                let up = asleep.insert(Rc::default()).clone();
                run.0.sleepers.borrow_mut().push(Sleeper { at, n: run.count(), up, waker: cx.waker().clone() });
                Poll::Pending
            }
        })
    }

    pub fn after(&self, ms: f64, then: impl FnOnce() + 'static) {
        let nap = self.sleep(ms);
        self.spawn(async move {
            nap.await;
            then();
        });
    }

    // ---- the host's side ----

    /// The next time it wants to be woken, or none.
    pub fn next(&self) -> Option<f64> {
        self.0.sleepers.borrow().iter().map(|s| s.at).reduce(f64::min)
    }

    pub fn acts(&self) -> Vec<Act> {
        std::mem::take(&mut *self.0.acts.borrow_mut())
    }

    pub fn reply(&self, id: u32, reply: Reply) {
        let mut slots = self.0.slots.borrow_mut();
        let Some(i) = slots.iter().position(|s| s.0 == id) else { return };
        let (_, slot) = slots.swap_remove(i);
        drop(slots);
        let mut s = slot.borrow_mut();
        s.reply = Some(reply);
        if let Some(w) = s.waker.take() {
            w.wake();
        }
    }

    /// The time as it is now, so what the host does next is done at it. A clock set back takes the sleepers with it:
    /// they wait as long as they would have.
    pub fn at(&self, now: f64) {
        let back = now - self.now();
        if back < 0.0 {
            self.0.sleepers.borrow_mut().iter_mut().for_each(|s| s.at += back);
        }
        self.0.now.set(now);
    }

    /// Everything that can go on does, each sleeper that is due in its turn.
    pub fn turn(&self) {
        self.settle();
        loop {
            let mut asleep = self.0.sleepers.borrow_mut();
            let due = asleep.iter().enumerate().filter(|(_, s)| s.at <= self.now());
            let first = due.reduce(|a, b| if (b.1.at, b.1.n) < (a.1.at, a.1.n) { b } else { a }).map(|(i, _)| i);
            let Some(i) = first else { return };
            let s = asleep.swap_remove(i);
            drop(asleep);
            s.up.set(true);
            s.waker.wake();
            self.settle();
        }
    }

    fn settle(&self) {
        loop {
            let ready = match self.0.queue.lock() {
                Ok(mut q) => std::mem::take(&mut *q),
                Err(_) => return,
            };
            if ready.is_empty() {
                return;
            }
            for task in ready {
                // Out of its place while it runs: it may start others.
                let Some(mut work) = self.0.tasks.borrow_mut().get_mut(task).and_then(Option::take) else { continue };
                let waker = Waker::from(Arc::new(Knock { task, queue: self.0.queue.clone() }));
                if work.as_mut().poll(&mut Context::from_waker(&waker)).is_pending() {
                    self.0.tasks.borrow_mut()[task] = Some(work);
                } else {
                    self.0.free.borrow_mut().push(task);
                }
            }
        }
    }
}

/// Something many may wait for, over once and for good.
#[derive(Clone, Default)]
pub struct Over(Rc<(Cell<bool>, RefCell<Vec<Waker>>)>);

impl Over {
    pub fn set(&self) {
        self.0.0.set(true);
        for w in self.0.1.take() {
            w.wake();
        }
    }

    pub fn same(&self, other: &Over) -> bool {
        Rc::ptr_eq(&self.0, &other.0)
    }

    pub fn came(&self) -> impl Future<Output = ()> + use<> {
        let over = self.clone();
        poll_fn(move |cx| {
            if over.0.0.get() {
                return Poll::Ready(());
            }
            over.0.1.borrow_mut().push(cx.waker().clone());
            Poll::Pending
        })
    }
}

/// All of them at once, what each came to in their order.
pub async fn all<T>(mut list: Vec<Soon<'_, T>>) -> Vec<T> {
    let mut out: Vec<Option<T>> = list.iter().map(|_| None).collect();
    poll_fn(|cx| {
        let mut waits = false;
        for (work, out) in list.iter_mut().zip(&mut out) {
            if out.is_none() {
                match work.as_mut().poll(cx) {
                    Poll::Ready(v) => *out = Some(v),
                    Poll::Pending => waits = true,
                }
            }
        }
        if waits { Poll::Pending } else { Poll::Ready(()) }
    })
    .await;
    out.into_iter().flatten().collect()
}

/// `run` for each of `n`, at most `most` at once, what each came to in their order.
pub async fn pooled<'a, T: 'a>(n: usize, most: usize, run: impl Fn(usize) -> Soon<'a, T>) -> Vec<T> {
    let next = Cell::new(0);
    let out = RefCell::new((0..n).map(|_| None).collect::<Vec<Option<T>>>());
    let lanes = (0..n.min(most)).map(|_| -> Soon<'_, ()> {
        Box::pin(async {
            while next.get() < n {
                let i = next.replace(next.get() + 1);
                let v = run(i).await;
                out.borrow_mut()[i] = Some(v);
            }
        })
    });
    all(lanes.collect()).await;
    out.into_inner().into_iter().flatten().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(run: &Run) -> Vec<String> {
        run.acts().into_iter().map(|a| if let Act::Say(s) = a { s } else { format!("{a:?}") }).collect()
    }
    fn say(run: &Run, s: &str) {
        run.act(Act::Say(s.into()));
    }

    #[test]
    fn sleepers_wake_in_the_order_they_are_due() {
        let run = Run::new(1);
        run.at(1000.0);
        for (name, ms) in [("late", 50.0), ("early", 20.0), ("same", 50.0)] {
            let r = run.clone();
            run.after(ms, move || say(&r, name));
        }
        run.turn();
        assert_eq!((said(&run).len(), run.next()), (0, Some(1020.0)));
        run.at(1100.0);
        run.turn();
        assert_eq!(said(&run), ["early", "late", "same"]);
        assert_eq!(run.next(), None);
    }

    #[test]
    fn a_question_waits_for_its_own_reply() {
        let run = Run::new(1);
        let r = run.clone();
        run.spawn(async move {
            let ask = |path: &str| r.ask(|id| Act::Read { id, path: path.into() });
            let both = all(vec![Box::pin(ask("a")) as Soon<Reply>, Box::pin(ask("b"))]).await;
            say(&r, &format!("{} {}", both[0].text, both[1].text));
        });
        run.turn();
        let ids: Vec<u32> = run.acts().iter().map(|a| if let Act::Read { id, .. } = a { *id } else { 0 }).collect();
        run.reply(ids[1], Reply { ok: true, status: 200, text: "two".into() });
        run.turn();
        assert_eq!(said(&run).len(), 0);
        run.reply(ids[0], Reply { ok: true, status: 200, text: "one".into() });
        // A second answer to the same question is nobody's.
        run.reply(ids[0], Reply { ok: true, status: 200, text: "other".into() });
        run.turn();
        assert_eq!(said(&run), ["one two"]);
    }

    #[test]
    fn a_pool_runs_so_many_at_once() {
        let run = Run::new(1);
        let r = run.clone();
        run.spawn(async move {
            let (now, most) = (Cell::new(0), Cell::new(0));
            let out = pooled(7, 3, |i| {
                let (r, now, most) = (r.clone(), &now, &most);
                Box::pin(async move {
                    now.set(now.get() + 1);
                    most.set(most.get().max(now.get()));
                    r.sleep(10.0 * (7 - i) as f64).await;
                    now.set(now.get() - 1);
                    i
                })
            })
            .await;
            say(&r, &format!("{out:?} {}", most.get()));
        });
        run.turn();
        while let Some(at) = run.next() {
            run.at(at);
            run.turn();
        }
        assert_eq!(said(&run), ["[0, 1, 2, 3, 4, 5, 6] 3"]);
    }

    #[test]
    fn what_is_over_stays_over_and_a_clock_set_back_keeps_nobody_asleep() {
        let run = Run::new(1);
        let over = Over::default();
        for n in 0..2 {
            let (r, o) = (run.clone(), over.clone());
            run.spawn(async move {
                o.came().await;
                say(&r, &n.to_string());
            });
        }
        run.turn();
        assert!(said(&run).is_empty());
        over.set();
        run.turn();
        assert_eq!(said(&run), ["0", "1"]);
        run.at(9_000_000.0);
        let r = run.clone();
        run.after(100.0, move || say(&r, "up"));
        run.turn();
        run.at(5_000.0);
        assert_eq!((run.now(), run.next()), (5_000.0, Some(5_100.0)));
        run.at(5_100.0);
        run.turn();
        assert_eq!(said(&run), ["up"]);
        assert_ne!(run.chance(), run.chance());
    }
}
