//! Our edits on their way to the server, until it answers each (like the web's
//! `state.edits`, `web/js/app/chat.js`).
//!
//! An edit shows at once and waits here for `edited`, or an `error` with
//! `re: "edit"` and its `id`. One without an answer when the connection went
//! goes again after `ready`. Each says which text it replaces (`was`), so the
//! server never puts an old one over a newer edit from another device. One at a
//! time per message: what you write meanwhile goes once the one before it is
//! answered.
//!
//! Servers from before `was` say nothing about a repeat they had already (the
//! message's history shows it) and don't say which edit an error is about.
//!
//! Pure bookkeeping (the core does the sending), so it's tested on its own.

use crate::protocol::out;
use serde_json::Value;

/// What a message says on the server: its text and when that was edited.
pub type Stands = (String, Option<i64>);

#[derive(Debug, PartialEq)]
pub struct Edit {
    pub id: String,
    pub channel_id: String,
    /// What the message should say (sealed, in an encrypted Personal space)…
    pub body: String,
    /// …and as you wrote it.
    pub text: String,
    /// The one on its way (an older one, if you've edited it again since).
    sent: String,
    was: i64,
    /// What it goes back to if the edit isn't saved.
    pub before: Stands,
}

impl Edit {
    fn frame(&self) -> Value {
        out::edit(&self.id, &self.sent, self.was)
    }
}

/// What to do now that the server said what a message says.
#[derive(Debug, Default, PartialEq)]
pub struct Said {
    /// Your next edit of it, to send.
    pub send: Option<Value>,
    /// An edit still waiting: the message shows this meanwhile.
    pub show: Option<String>,
}

#[derive(Default)]
pub struct Edits {
    /// In the order first written.
    items: Vec<Edit>,
}

impl Edits {
    /// A new edit of a message that says `stands`. The frame to send now, unless
    /// one is waiting already (this one goes after it).
    pub fn write(&mut self, id: &str, channel_id: &str, body: String, text: String, stands: Stands) -> Option<Value> {
        if let Some(e) = self.items.iter_mut().find(|e| e.id == id) {
            (e.body, e.text) = (body, text);
            return None;
        }
        let e = Edit { id: id.into(), channel_id: channel_id.into(), sent: body.clone(), body, text, was: stands.1.unwrap_or(0), before: stands };
        let frame = e.frame();
        self.items.push(e);
        Some(frame)
    }

    /// The server says this is the message now (`edited`, or its history).
    pub fn said(&mut self, id: &str, body: &str, edited_at: Option<i64>) -> Said {
        let Some(i) = self.items.iter().position(|e| e.id == id) else { return Said::default() };
        let e = &mut self.items[i];
        let mut send = None;
        if e.sent == body {
            if e.body == body {
                self.items.remove(i);
                return Said::default();
            }
            // You've edited it again since: that one now.
            e.sent = e.body.clone();
            e.was = edited_at.unwrap_or(0);
            send = Some(e.frame());
        }
        e.before = (body.to_string(), edited_at);
        Said { send, show: Some(e.body.clone()) }
    }

    /// `error {re: "edit"}`: it won't be saved. Without an `id` it's about the only
    /// one waiting; with several there's no telling, so none is waited for anymore.
    pub fn refused(&mut self, id: Option<&str>) -> Option<Edit> {
        let i = match id {
            Some(id) => self.items.iter().position(|e| e.id == id)?,
            None if self.items.len() == 1 => 0,
            None => {
                self.items.clear();
                return None;
            }
        };
        Some(self.items.remove(i))
    }

    /// Connected again: what had no answer.
    pub fn again(&self) -> Vec<Value> {
        self.items.iter().map(Edit::frame).collect()
    }

    /// Signed out, or another server.
    pub fn clear(&mut self) {
        self.items.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn edit(body: &str, was: i64) -> Value {
        json!({ "t": "edit", "id": "m", "body": body, "was": was })
    }

    fn write(e: &mut Edits, body: &str, stands: &str, at: Option<i64>) -> Option<Value> {
        e.write("m", "general", body.into(), body.into(), (stands.into(), at))
    }

    #[test]
    fn an_edit_waits_for_its_answer_and_the_next_one_waits_for_it() {
        let mut e = Edits::default();
        assert_eq!(write(&mut e, "two", "one", Some(5)), Some(edit("two", 5)));
        assert_eq!(write(&mut e, "three", "two", Some(99)), None, "one at a time");
        // Reconnected: the history still has the old text; ours shows over it and goes again.
        assert_eq!(e.said("m", "one", Some(5)), Said { send: None, show: Some("three".into()) });
        assert_eq!(e.again(), [edit("two", 5)]);
        // Taken: the next, over that one.
        assert_eq!(e.said("m", "two", Some(8)), Said { send: Some(edit("three", 8)), show: Some("three".into()) });
        assert_eq!(e.said("m", "three", Some(9)), Said::default());
        assert!(e.again().is_empty());
        assert_eq!(write(&mut e, "four", "three", Some(9)), Some(edit("four", 9)), "nothing waits anymore");
    }

    #[test]
    fn an_edit_that_arrived_after_all_is_done_when_the_history_shows_it() {
        let mut e = Edits::default();
        write(&mut e, "two", "one", None);
        assert_eq!(e.said("other", "two", None), Said::default());
        assert_eq!(e.again(), [edit("two", 0)]);
        assert_eq!(e.said("m", "two", Some(8)), Said::default());
        assert!(e.again().is_empty());
    }

    #[test]
    fn a_refused_edit_gives_back_what_the_server_has() {
        let mut e = Edits::default();
        write(&mut e, "mine", "one", None);
        // Changed from another device meanwhile: ours shows until the server says no.
        assert_eq!(e.said("m", "theirs", Some(7)).show.as_deref(), Some("mine"));
        let back = e.refused(Some("m")).unwrap();
        assert_eq!((back.before, back.text.as_str()), (("theirs".to_string(), Some(7)), "mine"));
        assert_eq!(e.refused(Some("m")), None);
        // An older server doesn't say which.
        write(&mut e, "mine", "one", None);
        assert!(e.refused(None).is_some());
        write(&mut e, "mine", "one", None);
        e.write("n", "general", "x".into(), "x".into(), ("y".into(), None));
        assert_eq!(e.refused(None), None);
        assert!(e.again().is_empty());
    }
}
