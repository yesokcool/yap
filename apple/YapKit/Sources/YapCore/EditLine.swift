import Foundation

/// My edits on their way to the server, until it answers each (like the web's
/// `state.edits`): with `edited`, or an `error {re: "edit"}` with its `id`.
/// One without an answer when the connection went goes again after `ready`.
/// Each says which text it replaces (`was`), so the server never puts an old
/// one over a newer edit from another device. One at a time per message:
/// what's written meanwhile goes once the one before it is answered.
///
/// Servers from before `was` say nothing about a repeat they had already (the
/// message's history shows it) and don't say which edit an error is about.
struct EditLine: Sendable, Equatable {
    private struct Edit: Sendable, Equatable {
        /// What the message should say…
        var body: String
        /// …and the one on its way (an older one, if it was edited again since).
        var sent: String
        var was: Int
    }

    /// Message id → its edit.
    private var waiting: [String: Edit] = [:]

    func waits(_ id: String) -> Bool { waiting[id] != nil }

    /// A new edit of a message last edited at `was`. The frame to send now,
    /// unless one is waiting already (this one goes after it).
    mutating func wrote(_ id: String, body: String, was: Int?) -> ClientMessage? {
        guard waiting[id] == nil else {
            waiting[id]!.body = body
            return nil
        }
        waiting[id] = Edit(body: body, sent: body, was: was ?? 0)
        return frame(id)
    }

    /// The server says this is the message now (`edited`, or its history).
    /// My next edit of it, to send.
    mutating func said(_ id: String, body: String, editedAt: Int?) -> ClientMessage? {
        guard let edit = waiting[id], edit.sent == body else { return nil }
        if edit.body == body {
            waiting[id] = nil
            return nil
        }
        waiting[id] = Edit(body: edit.body, sent: edit.body, was: editedAt ?? 0)
        return frame(id)
    }

    /// It won't be saved, or the message is gone. Without an `id` there's no
    /// telling which, so none is waited for anymore.
    mutating func dropped(_ id: String?) {
        if let id { waiting[id] = nil } else { waiting = [:] }
    }

    /// Connected again: what had no answer.
    var again: [ClientMessage] { waiting.keys.sorted().compactMap(frame) }

    private func frame(_ id: String) -> ClientMessage? {
        waiting[id].map { .edit(id: id, body: $0.sent, was: $0.was) }
    }
}
