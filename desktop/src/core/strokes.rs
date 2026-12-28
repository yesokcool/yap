//! My lines on Draw that the server may not have.
//!
//! It says nothing back to a `draw.stroke`, and a connection can be dead for a
//! while before anyone notices. So the ones it may not have are kept: when its
//! copy of the drawing comes after a reconnect (`draw.state`), those that
//! aren't in it stay on the page and go out again, a few at once and then
//! slowly, and we ask for the drawing once more. What it still lacks then was
//! taken off meanwhile (a clear, an undo by a mod) and stays off. It keeps a
//! stroke id once, so a repeat is harmless (PROTOCOL.md › Draw drawings and
//! the board). The web's is in `web/js/draw.js`.
//!
//! Pure bookkeeping (the core does the sending), so it's tested on its own.

use crate::protocol::Stroke;
use std::collections::{HashSet, VecDeque};
use std::time::{Duration, Instant};

/// A dead connection is noticed within half a minute (`net.rs`): a stroke sent
/// this long ago on one that stands arrived.
const ARRIVED: Duration = Duration::from_secs(60);
/// Sent again after a reconnect: this many at once…
const AT_ONCE: usize = 20;
/// …then one every so often (the server's limit is 40, then 8 a second).
const EVERY: Duration = Duration::from_millis(200);

struct Item {
    stroke: Stroke,
    /// The drawing it was started on.
    pg: Option<i64>,
    /// None: it never went out.
    sent: Option<Instant>,
    /// It went out a second time, after a reconnect.
    again: bool,
}

/// What to send next.
#[derive(Debug, PartialEq)]
pub enum Due {
    Stroke(Stroke, Option<i64>),
    /// They've all gone: `draw.state`, to see what stands.
    Ask,
}

#[derive(Default)]
pub struct Unsent {
    items: Vec<Item>,
    /// When Draw opened, or this connection came.
    since: Option<Instant>,
    /// When we last asked for the drawing.
    asked: Option<Instant>,
    /// Going out again: these ids, in the order drawn.
    queue: VecDeque<String>,
    /// How many more may go at once, and else when the next one may.
    at_once: usize,
    next: Option<Instant>,
    sending: bool,
}

impl Unsent {
    /// A finished stroke; `went`: the connection took it.
    pub fn add(&mut self, stroke: Stroke, pg: Option<i64>, went: bool, now: Instant) {
        if went {
            let since = self.since;
            self.items.retain(|i| i.sent.is_none_or(|t| since.is_some_and(|s| t < s) || now.duration_since(t) < ARRIVED));
        }
        self.items.push(Item { stroke, pg, sent: went.then_some(now), again: false });
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// Undone, by us or a mod: it never goes out again.
    pub fn forget(&mut self, id: &str) {
        self.items.retain(|i| i.stroke.id != id);
    }

    /// Layer `l` of drawing `page` was emptied.
    pub fn wiped(&mut self, l: u8, page: Option<i64>) {
        self.items.retain(|i| i.pg != page || crate::drawing::layer(&i.stroke) != l as usize);
    }

    /// Draw opened, or we're connected again: the drawing is being asked for.
    pub fn opened(&mut self, now: Instant) {
        self.since = Some(now);
        self.asked = Some(now);
        self.stop();
        for i in &mut self.items {
            i.again = false;
        }
    }

    /// The server's copy of the drawing on the easel (`page`) came: what it
    /// lacks and still belongs on the page. Those go out again (`due`).
    pub fn answered(&mut self, page: Option<i64>, strokes: &[Stroke]) -> Vec<Stroke> {
        let has: HashSet<&str> = strokes.iter().map(|s| s.id.as_str()).collect();
        self.items.retain(|i| !i.again && !has.contains(i.stroke.id.as_str()));
        self.stop();
        // (One that went out after we asked is on its way.)
        self.queue = self.items.iter().filter(|i| i.sent.is_none_or(|t| self.asked.is_none_or(|a| t < a))).map(|i| i.stroke.id.clone()).collect();
        self.sending = !self.queue.is_empty();
        self.at_once = AT_ONCE;
        self.items.iter().filter(|i| i.pg.is_none() || i.pg == page).map(|i| i.stroke.clone()).collect()
    }

    /// What goes out now, if it's time.
    pub fn due(&mut self, now: Instant) -> Option<Due> {
        if !self.sending || (self.at_once == 0 && self.next.is_some_and(|t| now < t)) {
            return None;
        }
        while let Some(id) = self.queue.pop_front() {
            // (Undone since: skipped.)
            if let Some(item) = self.items.iter_mut().find(|i| i.stroke.id == id) {
                item.sent = Some(now);
                item.again = true;
                self.at_once = self.at_once.saturating_sub(1);
                self.next = Some(now + EVERY);
                return Some(Due::Stroke(item.stroke.clone(), item.pg));
            }
        }
        self.stop();
        self.asked = Some(now);
        Some(Due::Ask)
    }

    /// The connection went again before `id` could: the next one starts over.
    pub fn failed(&mut self, id: &str) {
        self.stop();
        if let Some(item) = self.items.iter_mut().find(|i| i.stroke.id == id) {
            item.sent = None;
            item.again = false;
        }
    }

    /// Signed out, or another server: nothing's on its way anymore.
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    fn stop(&mut self) {
        self.queue.clear();
        self.sending = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stroke(id: &str, l: u8) -> Stroke {
        Stroke { id: id.into(), l, ..Default::default() }
    }
    fn ids(list: &[Stroke]) -> Vec<&str> {
        list.iter().map(|s| s.id.as_str()).collect()
    }
    /// Everything due at `now`: the strokes' ids, and whether we ask again.
    fn all_due(u: &mut Unsent, now: Instant) -> (Vec<String>, bool) {
        let mut out = vec![];
        while let Some(d) = u.due(now) {
            match d {
                Due::Stroke(s, _) => out.push(s.id),
                Due::Ask => return (out, true),
            }
        }
        (out, false)
    }

    #[test]
    fn lines_the_server_lacks_after_a_reconnect_stay_and_go_out_again() {
        let t = Instant::now();
        let s = |n: u64| t + Duration::from_secs(n);
        let mut u = Unsent::default();
        u.opened(t);
        assert!(u.answered(Some(1), &[]).is_empty());
        u.add(stroke("arrived", 0), Some(1), true, s(1));
        u.add(stroke("on a dead connection", 0), Some(1), true, s(2));
        u.add(stroke("offline", 0), Some(1), false, s(3));
        u.add(stroke("undone", 0), Some(1), false, s(4));
        u.forget("undone");
        assert_eq!(u.due(s(4)), None, "nothing goes before the server's copy is here");
        // Connected again; one more is drawn while the answer is on its way.
        u.opened(s(5));
        u.add(stroke("just now", 0), Some(1), true, s(6));
        assert_eq!(ids(&u.answered(Some(1), &[stroke("arrived", 0)])), ["on a dead connection", "offline", "just now"]);
        assert_eq!(all_due(&mut u, s(7)), (vec!["on a dead connection".into(), "offline".into()], true));
        // The second answer has them all.
        let now_there: Vec<Stroke> = ["arrived", "on a dead connection", "offline", "just now"].iter().map(|i| stroke(i, 0)).collect();
        assert!(u.answered(Some(1), &now_there).is_empty());
        assert!(u.is_empty());
        assert_eq!(u.due(s(8)), None);
    }

    #[test]
    fn one_cleared_meanwhile_stays_off_and_one_of_another_drawing_goes_there() {
        let t = Instant::now();
        let s = |n: u64| t + Duration::from_secs(n);
        let mut u = Unsent::default();
        u.opened(t);
        u.add(stroke("cleared", 0), Some(1), true, s(1));
        u.add(stroke("top", 2), Some(1), true, s(1));
        u.add(stroke("bottom", 0), Some(1), true, s(1));
        u.wiped(2, Some(1)); // heard while connected
        u.forget("bottom");
        // Offline, someone clears the drawing and puts another on the easel.
        u.add(stroke("late", 0), Some(1), false, s(2));
        u.opened(s(3));
        assert!(u.answered(Some(2), &[]).is_empty(), "nothing of drawing 1 shows on drawing 2");
        assert_eq!(u.due(s(3)), Some(Due::Stroke(stroke("cleared", 0), Some(1))));
        assert_eq!(all_due(&mut u, s(3)), (vec!["late".into()], true));
        assert!(u.answered(Some(2), &[]).is_empty());
        assert!(u.is_empty(), "sent twice: what the server lacks now was taken off");
    }

    #[test]
    fn many_go_a_few_at_once_then_slowly_and_a_drop_starts_over() {
        let t = Instant::now();
        let mut u = Unsent::default();
        for i in 0..23 {
            u.add(stroke(&format!("s{i}"), 0), Some(1), false, t);
        }
        u.opened(t);
        assert_eq!(u.answered(Some(1), &[]).len(), 23);
        assert_eq!(all_due(&mut u, t).0.len(), 20);
        assert_eq!(all_due(&mut u, t + EVERY).0, ["s20"]);
        // The connection goes as s21 is sent: it and the rest wait for the next one.
        assert_eq!(all_due(&mut u, t + EVERY * 2).0, ["s21"]);
        u.failed("s21");
        assert_eq!(u.due(t + EVERY * 9), None);
        u.opened(t + EVERY * 10);
        let there: Vec<Stroke> = (0..21).map(|i| stroke(&format!("s{i}"), 0)).collect();
        assert_eq!(ids(&u.answered(Some(1), &there)), ["s21", "s22"]);
        assert_eq!(all_due(&mut u, t + EVERY * 11), (vec!["s21".into(), "s22".into()], true));
    }

    #[test]
    fn a_line_sent_long_ago_on_a_connection_that_stands_is_forgotten() {
        let t = Instant::now();
        let mut u = Unsent::default();
        u.opened(t);
        u.add(stroke("old", 0), Some(1), true, t);
        u.add(stroke("never went", 0), Some(1), false, t);
        u.add(stroke("new", 0), Some(1), true, t + ARRIVED);
        assert_eq!(ids(&u.items.iter().map(|i| i.stroke.clone()).collect::<Vec<_>>()), ["never went", "new"]);
        // One from the connection before is only settled by the server's copy.
        u.opened(t + ARRIVED * 2);
        u.add(stroke("newer", 0), Some(1), true, t + ARRIVED * 3);
        assert_eq!(u.items.len(), 3);
    }
}
