import Testing
@testable import YapVoice

/// Which answers to our own joins and leaves are still to come: the same
/// examples as the web's (test/voice.test.mjs) and the desktop's.
@Suite("The server's answers to our joins and leaves")
struct VoiceAsksTests {
    private func coming(_ list: [String?], after place: String?) -> [String?] {
        VoiceAsks(list: list).coming(after: place).map(\.place)
    }

    @Test func aSwitchIsAnsweredOutThenIn() {
        #expect(coming(["lounge"], after: nil) == ["lounge"])
        #expect(coming(["den"], after: "lounge") == [nil, "den"])
        #expect(coming(["den", "lounge"], after: "lounge") == [nil, "den", nil, "lounge"])
        #expect(coming(["lounge", nil, "lounge"], after: nil) == ["lounge", nil, "lounge"])
        // What changes nothing isn't answered at all.
        #expect(coming(["lounge"], after: "lounge").isEmpty)
        #expect(coming([nil], after: nil).isEmpty)
    }

    @Test func aRefusedJoinTakesOnlyItsOwnAnswersWithIt() {
        let exists: (String) -> Bool = { $0 != "attic" } // (archived a moment ago)
        func refused(_ list: [String?], at place: String?, code: String = "no_channel") -> (String?, [String?]) {
            var asks = VoiceAsks(list: list)
            return (asks.refused(at: place, code: code, exists: exists), asks.list)
        }
        // In Lounge: the attic, and straight back. It never left Lounge.
        #expect(refused(["attic", "lounge"], at: "lounge") == ("attic", ["lounge"]))
        // Out of voice: the attic, then the den. The den's answer is still to come.
        #expect(refused(["attic", "den"], at: nil) == ("attic", ["den"]))
        // A join that was going to be silent can be refused too: it isn't the den's.
        #expect(refused(["attic", "den"], at: "attic") == ("attic", ["den"]))
        // One that's settled already.
        #expect(refused(["den"], at: nil) == (nil, ["den"]))
        // Anything else that went wrong there: the first join with an answer to come.
        #expect(refused(["lounge", nil, "den", "lounge"], at: "lounge", code: "internal") == ("den", ["lounge", nil, "lounge"]))
        #expect(refused([], at: nil, code: "internal") == (nil, []))
    }

    /// Whatever is asked, archived and refused, and in whatever order it's
    /// heard: nothing is waited for once everything is answered. (The server's
    /// side is worker/hub.ts onVoiceJoin and hub-admin.ts onChannelArchive.)
    @Test func nothingIsWaitedForOnceAllIsAnswered() {
        enum Word { case place(String?), refused(String), archived(String) }
        var seed: UInt32 = 7
        func random(_ n: Int) -> Int {
            seed = seed &* 1_103_515_245 &+ 12345
            return Int(UInt64(seed) * UInt64(n) >> 32)
        }
        let names = ["lounge", "den", "attic"]
        for run in 0..<5000 {
            var asks = VoiceAsks(), channels = names, open = names
            var toServer: [String?] = [], toUs: [Word] = []
            var place: String?, told: String? // (where the server has us, and where it last told us)
            func move(_ to: String?) {
                guard to != place else { return }
                place = to
                toUs.append(.place(to))
            }
            func server() {
                guard let to = toServer.removeFirst() else { return move(nil) }
                guard open.contains(to) else { return toUs.append(.refused(to)) }
                if to == place { return }
                move(nil)
                move(to)
            }
            func hear() {
                switch toUs.removeFirst() {
                case let .archived(id): channels.removeAll { $0 == id }
                case let .refused(id):
                    let gone = asks.refused(at: told, code: "no_channel") { channels.contains($0) }
                    #expect(gone.map { !channels.contains($0) } ?? true, "run \(run): \(gone ?? "") taken for \(id)")
                case let .place(to):
                    _ = asks.heard(from: told, to: to)
                    told = to
                }
            }
            for _ in 0..<12 {
                switch random(9) {
                case 0..<3:
                    let i = random(channels.count + 1)
                    let to = i < channels.count ? channels[i] : nil
                    asks.list.append(to)
                    toServer.append(to)
                case 3 where open.count > 1:
                    let gone = open.remove(at: random(open.count))
                    if place == gone { move(nil) }
                    toUs.append(.archived(gone))
                case 4..<7: if !toServer.isEmpty { server() }
                default: if !toUs.isEmpty { hear() }
                }
            }
            while !toServer.isEmpty { server() }
            while !toUs.isEmpty { hear() }
            #expect(told == place && asks.coming(after: told).isEmpty, "run \(run)")
        }
    }
}
