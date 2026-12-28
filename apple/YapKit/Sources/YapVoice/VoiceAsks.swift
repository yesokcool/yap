/// What we've asked of the server about our own place in voice, and what it
/// still has to say about it (PROTOCOL.md › Voice › Your own `voice` echo can
/// be late). It answers in order: a join of another channel with two places
/// (out, then in), a leave with one, a join it refuses with an `error`, and
/// what changes nothing not at all. So the answers still to come follow from
/// the last place it told us, and until they're all here, what it says about
/// us is from before our last tap. (The web's voice-asks.js.)
struct VoiceAsks {
    /// Sent on this connection and not answered yet: a join is its channel's
    /// id, a leave nil.
    var list: [String?] = []

    /// The places still to come after `place` (the last one we were told),
    /// each with how many of `list` it settles.
    func coming(after place: String?) -> [(place: String?, settles: Int)] {
        var place = place
        var places: [(place: String?, settles: Int)] = []
        for (i, to) in list.enumerated() where to != place {
            if to != nil, place != nil { places.append((nil, i)) } // (on the way out; the join itself is still to be answered)
            places.append((to, i + 1))
            place = to
        }
        return places
    }

    /// The server moved us: did we ask for it? (What it never answered, before
    /// that, is passed over.)
    mutating func heard(from previous: String?, to place: String?) -> Bool {
        if place == previous { return false }
        let answer = coming(after: previous).first { $0.place == place }
        list.removeFirst(answer?.settles ?? list.count)
        return answer != nil
    }

    /// An error answered one of our joins: its channel (nil: one that's settled
    /// already). A channel that's gone doesn't exist for us either: its
    /// `channel.archived` came first. With any other `code` it's about the
    /// first join that had an answer coming.
    mutating func refused(at place: String?, code: String, exists: (String) -> Bool) -> String? {
        let i = code == "no_channel"
            ? list.firstIndex { $0.map { !exists($0) } ?? false }
            : coming(after: place).first { $0.place != nil }.map { $0.settles - 1 }
        return i.flatMap { list.remove(at: $0) }
    }
}
