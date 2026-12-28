#if os(iOS)
import Foundation
import Testing
@testable import YapCore
@testable import YapVoice

/// The microphone closes when the call is over, against a local dev server
/// (skipped without one): banned or signed out in a call, also when the app
/// only hears it as it reconnects, and leaving right after Join. Two people
/// in one process on synthetic audio devices: no mic, no speaker.
///   TEST_RUNNER_YAP_TEST_URL, TEST_RUNNER_YAP_TEST_KEY, TEST_RUNNER_YAP_TEST_ADMIN
@MainActor
@Suite("The mic closes when the call is over", .serialized, .enabled(if: VoiceTestEnv.serverConfigured))
struct CallEndsTests {
    @MainActor
    final class Person {
        let name = "Mic \(VoiceTestEnv.run) \(Int.random(in: 1000...9999))"
        let device = SyntheticAudioDevice()
        let store = MemoryCredentialStore(endpoint: VoiceTestEnv.endpoint)
        let client: YapClient
        let voice: VoiceController
        var events: [VoiceEvent] = []
        /// How far the clock on the wall jumped (a Mac that slept).
        var skipped: TimeInterval = 0
        /// Where Rejoin was offered after being away.
        var away: [String] = []

        init() async throws {
            client = YapClient(credentials: store, client: VoiceTestEnv.label)
            voice = VoiceController(client: client, engine: VoiceEngine(audioDevice: device),
                                    defaults: UserDefaults(suiteName: "yap.tests.callEnds.\(UUID().uuidString)")!, requestsMicPermission: false)
            voice.settings.mode = .openMic
            voice.onEvent = { [unowned self] in events.append($0) }
            voice.onAwayTooLong = { [unowned self] in away.append($0) }
            voice.wallClock = { [unowned self] in Date().timeIntervalSince1970 + skipped }
            client.signUp(name: name, pin: "correct-horse-582039", color: "#0090ff")
            try await eventually("signed up") { if case .waiting = client.phase { true } else { client.phase == .online } }
            if case .waiting = client.phase {
                try await VoiceTestEnv.letIn(name)
                try await eventually("let in") { client.phase == .online }
            }
        }

        var micOpen: Bool { voice.engine.audioTrack != nil || device.isRecording }

        func join() async throws {
            await voice.join("lounge")
            try await eventually("\(name) in Lounge, mic open") { voice.channelId == "lounge" && device.isRecording }
        }

        /// Leaves, and waits for the server to know: a test ending first would
        /// leave them in Lounge for the next one.
        func hangUp() async throws {
            voice.leave()
            try await eventually("\(name) gone from Lounge") { client.sessions[client.mySid ?? ""]?.voice == nil }
        }

        /// The network's gone, until `backOnline` (every try is refused).
        func offline() {
            client.connection?.retarget(url: URL(string: "ws://127.0.0.1:9")!, protocols: [])
            client.dropConnectionForTesting()
        }

        func backOnline(key: String? = nil) {
            var endpoint = VoiceTestEnv.endpoint
            if let key { endpoint.key = key }
            client.connection?.retarget(url: endpoint.webSocketURL, protocols: endpoint.webSocketProtocols)
            client.reconnectNow()
        }

        func ban() async throws {
            _ = try await VoiceTestEnv.admin("/api/admin/role", query: ["uid": store.uid ?? "", "role": "banned"])
        }

        /// Signed out from another device of theirs.
        func signedOutElsewhere() async throws {
            let other = YapClient(credentials: MemoryCredentialStore(endpoint: VoiceTestEnv.endpoint), client: VoiceTestEnv.label)
            other.logIn(name: name, pin: "correct-horse-582039")
            try await eventually("the other device online") { other.phase == .online }
            other.refreshDevices()
            try await eventually("the devices") { other.devices?.count == 2 }
            let first = try #require(other.devices?.first { !$0.current })
            other.revokeDevice(first.id)
            try await eventually("signed out") { other.devices?.count == 1 }
            other.signOut()
        }
    }

    /// Both in Lounge, hearing each other.
    func call() async throws -> (Person, friend: Person, sid: String) {
        let me = try await Person(), friend = try await Person()
        try await friend.join()
        try await me.join()
        let sid = try #require(me.client.mySid)
        try await eventually("connected") { friend.voice.engine.connectionState(of: sid) == .connected }
        return (me, friend, sid)
    }

    func expectOut(_ me: Person, _ how: String) async throws {
        try await eventually("\(how): the mic to close", timeout: .seconds(2)) { !me.micOpen }
        #expect(!me.voice.isInVoice && me.voice.channelId == nil && me.voice.engine.peerSids.isEmpty, "\(how): out of the call")
        try await Task.sleep(for: .seconds(1))
        #expect(!me.micOpen, "\(how): and it stays closed")
    }

    func expectGone(_ sid: String, from friend: Person, _ how: String) async throws {
        try await eventually("\(how): the friend to let go", timeout: .seconds(2)) {
            !friend.voice.engine.peerSids.contains(sid) && friend.client.sessions[sid] == nil
        }
        #expect(!friend.voice.keeper.isGhost(sid), "\(how): nobody keeps their place")
    }

    @Test func bannedInACall() async throws {
        let (me, friend, sid) = try await call()
        try await me.ban()
        try await expectGone(sid, from: friend, "banned")
        try await expectOut(me, "banned")
        if case .blocked = me.client.phase {} else { Issue.record("not told they're banned: \(me.client.phase)") }
        try await friend.hangUp()
    }

    @Test func signedOutInACall() async throws {
        let (me, friend, sid) = try await call()
        try await me.signedOutElsewhere()
        try await expectGone(sid, from: friend, "signed out")
        try await expectOut(me, "signed out")
        try await friend.hangUp()
    }

    @Test func bannedWhileReconnecting() async throws {
        let (me, friend, sid) = try await call()
        me.offline()
        try await eventually("the friend keeps them") { friend.voice.keeper.isGhost(sid) }
        #expect(me.voice.isResuming && me.micOpen, "a dropped connection keeps the call")
        try await me.ban()
        try await expectGone(sid, from: friend, "banned while reconnecting")
        me.backOnline()
        try await eventually("hears it") { if case .blocked = me.client.phase { true } else { false } }
        try await expectOut(me, "banned while reconnecting")
        try await friend.hangUp()
    }

    @Test func signedOutWhileReconnecting() async throws {
        let (me, friend, _) = try await call()
        me.offline()
        try await me.signedOutElsewhere()
        me.backOnline()
        try await eventually("hears it") { me.client.phase == .signedOut }
        try await expectOut(me, "signed out while reconnecting")
        try await friend.hangUp()
    }

    /// The main link was reset meanwhile too: the server only says "wrong invite key" (4003).
    @Test func signedOutWithAnOldLink() async throws {
        let (me, friend, _) = try await call()
        me.offline()
        try await me.signedOutElsewhere()
        me.backOnline(key: "an-old-key")
        try await eventually("hears it") { me.client.phase == .needsInvite }
        try await expectOut(me, "signed out, with an old link")
        try await friend.hangUp()
    }

    /// Refused for another reason (a server error, too old an app): the
    /// sign-in screen shows, with no call behind it.
    @Test func refusedWhileReconnecting() async throws {
        let (me, friend, _) = try await call()
        me.offline()
        #expect(me.voice.isResuming && me.micOpen)
        me.client.receiveForTesting(.error(code: "internal", message: "Server error.", re: "hello"))
        #expect(me.client.phase == .signedOut)
        try await expectOut(me, "refused while reconnecting")
        try await friend.hangUp()
    }

    /// Both offline, one banned meanwhile: the other comes back and doesn't keep them.
    @Test func bannedWhileBothReconnect() async throws {
        let (me, friend, sid) = try await call()
        me.offline()
        friend.offline()
        try await me.ban()
        #expect(friend.voice.engine.peerSids.contains(sid))
        friend.backOnline()
        try await eventually("the friend back in the call") { friend.voice.channelId == "lounge" }
        try await expectGone(sid, from: friend, "banned while both reconnect")
        me.client.signOut()
        try await friend.hangUp()
    }

    // MARK: Away for 5 minutes or more (with the Mac's limit)

    /// A long call in touch with the server goes on: every frame counts.
    @Test func aLongCallGoesOn() async throws {
        let (me, friend, _) = try await call()
        me.voice.awayLimit = 300
        for step in 1...4 {
            me.skipped += 200
            me.voice.toggleMute() // (its echo is a frame like any other)
            try await eventually("the echo") { me.client.sessions[me.client.mySid ?? ""]?.voice?.muted == me.voice.settings.muted }
            try await Task.sleep(for: .milliseconds(100))
            #expect(me.voice.isInVoice && me.away.isEmpty, "\(step * 200) s")
        }
        try await me.hangUp()
        try await friend.hangUp()
    }

    /// Slept, and the connection is still good: out of the call, and the friend hears so.
    @Test func sleptAndTheConnectionSurvived() async throws {
        let (me, friend, sid) = try await call()
        me.voice.awayLimit = 300
        me.skipped = 300
        try await expectOut(me, "slept")
        try await eventually("the friend to let go", timeout: .seconds(2)) { !friend.voice.engine.peerSids.contains(sid) }
        #expect(!friend.voice.keeper.isGhost(sid), "left, not lost")
        #expect(me.away == ["lounge"] && !me.events.contains(.left), "Rejoin, and no blip")
        #expect(me.client.mySid == sid, "the same connection")
        try await me.join() // (Rejoin is a join like any other)
        try await me.hangUp()
        try await friend.hangUp()
    }

    /// The mic closes when the time is up, not once we're connected again,
    /// and we aren't back in the call by ourselves then.
    @Test func noConnectionForTooLong() async throws {
        let (me, friend, _) = try await call()
        me.voice.awayLimit = 300
        me.offline()
        #expect(me.voice.isResuming && me.micOpen)
        me.skipped = 301
        try await expectOut(me, "no connection")
        me.backOnline()
        try await eventually("back online") { me.client.phase == .online }
        try await Task.sleep(for: .seconds(2))
        #expect(!me.voice.isInVoice && !me.micOpen && me.away == ["lounge"], "asked, not put back in")
        #expect(me.client.notice == nil)
        try await friend.hangUp()
    }

    /// Under 5 minutes nothing changes; without a limit (iPhone) nothing does.
    @Test(arguments: [300, nil] as [TimeInterval?])
    func aShortAbsenceKeepsTheCall(limit: TimeInterval?) async throws {
        let absence: TimeInterval = limit == nil ? 3600 : 290
        let (me, friend, _) = try await call()
        me.voice.awayLimit = limit
        me.offline()
        me.skipped = absence
        try await Task.sleep(for: .milliseconds(300))
        #expect(me.voice.isResuming && me.micOpen)
        me.backOnline()
        try await eventually("back in the call") { me.voice.channelId == "lounge" && me.voice.engine.allConnected }
        // The next one counts from here.
        me.skipped += absence
        try await Task.sleep(for: .milliseconds(300))
        #expect(me.voice.channelId == "lounge" && me.micOpen && me.away.isEmpty)
        try await me.hangUp()
        try await friend.hangUp()
    }

    /// Leaving while the join is still asking how to connect: the mic never
    /// opens behind you. Join, Leave, Join opens it once.
    @Test func leaveRightAfterJoin() async throws {
        let me = try await Person()
        for sent in [false, true] {
            let joining = Task { await me.voice.join("lounge") }
            try await eventually("joining", every: .zero) { sent ? me.voice.engine.audioTrack != nil : me.voice.wantedChannelId != nil }
            #expect((me.voice.engine.audioTrack != nil) == sent)
            me.voice.leave()
            await joining.value
            try await Task.sleep(for: .seconds(2))
            #expect(!me.micOpen && !me.voice.isInVoice, "join sent: \(sent)")
        }
        let first = Task { await me.voice.join("lounge") }
        try await eventually("joining", every: .zero) { me.voice.wantedChannelId != nil }
        me.voice.leave()
        let second = Task { await me.voice.join("lounge") }
        await first.value
        await second.value
        try await eventually("in Lounge, mic open") { me.voice.channelId == "lounge" && me.device.isRecording }
        me.voice.leave()
        try await expectOut(me, "left")
    }

    // MARK: The server's answers come late

    /// What the server says waits. `next` hands over what came, up to and with
    /// its next word about this person's own place in voice; `catchUp` hands
    /// over the rest, and it's quick again.
    @MainActor
    final class SlowAnswers {
        private let me: Person
        private let hear: (ServerMessage) -> Void
        private var waiting: [ServerMessage] = []

        init(_ me: Person) throws {
            self.me = me
            hear = try #require(me.client.connection?.onMessage)
            me.client.connection?.onMessage = { [unowned self] in waiting.append($0) }
        }

        private var answer: Int? {
            waiting.firstIndex { if case .voice(let sid, _, _, _, _, _, _, _) = $0 { sid == me.client.mySid } else { false } }
        }

        func arrives() async throws {
            try await eventually("the server's answer") { answer != nil }
        }

        func next() async throws {
            try await arrives()
            for _ in 0...(answer ?? 0) { hear(waiting.removeFirst()) }
        }

        func catchUp() {
            me.client.connection?.onMessage = hear
            while !waiting.isEmpty { hear(waiting.removeFirst()) }
        }
    }

    /// Another channel tapped by mistake and straight back: the answers to the
    /// first tap aren't the server taking you out, nor put you in the other one.
    @Test func anotherChannelAndStraightBack() async throws {
        let (me, friend, _) = try await call()
        var endedByServer = 0
        me.voice.onEndedByServer = { endedByServer += 1 }
        let slow = try SlowAnswers(me)
        await me.voice.join("gaming")
        await me.voice.join("lounge")
        for answer in ["out of Lounge", "in Gaming", "out of Gaming"] {
            try await slow.next()
            #expect(me.voice.wantedChannelId == "lounge" && me.voice.channelId == nil && me.micOpen, "\(answer)")
        }
        slow.catchUp()
        try await eventually("back in Lounge") { me.voice.channelId == "lounge" && me.voice.engine.allConnected }
        #expect(me.device.isRecording && endedByServer == 0)
        try await me.hangUp()
        try await friend.hangUp()
    }

    /// The answer to the first tap comes while the second is still asking how
    /// to connect: the second one counts, and so does going straight back
    /// (the server has us there already, and doesn't say so again).
    @Test(arguments: [false, true])
    func theLastTapCounts(back: Bool) async throws {
        let me = try await Person(), friend = try await Person()
        try await friend.join()
        let slow = try SlowAnswers(me)
        await me.voice.join("lounge")
        try await slow.arrives()
        let second = Task { await me.voice.join("gaming") }
        try await eventually("on the way to Gaming", every: .zero) { me.voice.wantedChannelId == "gaming" }
        try await slow.next()
        #expect(me.voice.wantedChannelId == "gaming" && me.voice.channelId == nil && me.voice.engine.peerSids.isEmpty)
        if back { await me.voice.join("lounge") }
        await second.value
        slow.catchUp()
        let last = back ? "lounge" : "gaming"
        try await eventually("in \(last), mic open") { me.voice.channelId == last && me.device.isRecording }
        if back { try await eventually("with the friend") { me.voice.engine.allConnected && !me.voice.engine.peerSids.isEmpty } }
        try await Task.sleep(for: .milliseconds(500))
        #expect(me.voice.channelId == last && me.voice.wantedChannelId == last)
        try await me.hangUp()
        try await friend.hangUp()
    }

    /// Join, Leave: never in the call. Join, Leave, Join: in it, mic open.
    @Test func leaveBeforeTheFirstAnswer() async throws {
        let me = try await Person()
        let slow = try SlowAnswers(me)
        await me.voice.join("lounge")
        me.voice.leave()
        try await slow.next()
        #expect(!me.voice.isInVoice && me.voice.channelId == nil && me.events.isEmpty, "not back in it")
        try await slow.next()
        await me.voice.join("lounge")
        me.voice.leave()
        await me.voice.join("lounge")
        for answer in ["in Lounge", "out of it"] {
            try await slow.next()
            #expect(me.voice.isInVoice && me.voice.channelId == nil && me.micOpen, "\(answer)")
        }
        slow.catchUp()
        try await eventually("in Lounge, mic open") { me.voice.channelId == "lounge" && me.device.isRecording }
        #expect(me.events == [.joined])
        try await me.hangUp()
    }

    /// A refused join gets an error and no other answer. With nowhere to go
    /// back to we're out of voice, mic closed; the next one works.
    @Test func afterARefusedJoin() async throws {
        let me = try await Person()
        await me.voice.join("no-such-channel")
        try await eventually("refused") { me.client.notice != nil }
        try await expectOut(me, "refused")
        #expect(me.events.isEmpty, "never in it: no chime for leaving")
        try await me.join()
        try await me.hangUp()
    }

    /// A channel archived a moment ago, tapped before the app heard: still in
    /// the call the server has us in, also when tapped straight back, or in
    /// the one tapped after it. Never on "Connecting…", nor taken out.
    @Test(arguments: [[], ["lounge"], ["gaming"]])
    func aChannelThatIsGone(then: [String]) async throws {
        let (me, friend, sid) = try await call()
        let attic = "attic-\(VoiceTestEnv.run)-\(then.first ?? "")"
        _ = try await VoiceTestEnv.admin("/api/admin/channels", query: ["names": attic, "kind": "voice"])
        try await eventually("the attic") { me.client.channelsById.values.contains { $0.name == attic } }
        let id = try #require(me.client.channelsById.values.first { $0.name == attic }?.id)
        var endedByServer = 0
        me.voice.onEndedByServer = { endedByServer += 1 }
        let slow = try SlowAnswers(me)
        _ = try await VoiceTestEnv.admin("/api/admin/channels", query: ["archive": attic, "kind": "voice"])
        await me.voice.join(id)
        for channel in then { await me.voice.join(channel) }
        let last = then.last ?? "lounge"
        try await eventually("the server to have us in \(last)") { friend.client.sessions[sid]?.voice?.channelId == last }
        try await Task.sleep(for: .milliseconds(300)) // (all answered)
        slow.catchUp()
        try await eventually("in \(last), mic open") { me.voice.channelId == last && me.voice.wantedChannelId == last && me.micOpen }
        try await Task.sleep(for: .milliseconds(500))
        #expect(me.voice.channelId == last && me.device.isRecording && endedByServer == 0)
        if last == "lounge" { #expect(me.voice.engine.connectionState(of: try #require(friend.client.mySid)) == .connected, "still with the friend") }
        try await me.hangUp()
        try await friend.hangUp()
    }

    /// Muted between the tap and the server's answer: the join had already
    /// said we weren't.
    @Test func mutedWhileConnecting() async throws {
        let me = try await Person(), friend = try await Person()
        let slow = try SlowAnswers(me)
        await me.voice.join("lounge")
        try await slow.arrives()
        #expect(me.voice.channelId == nil)
        me.voice.toggleMute()
        slow.catchUp()
        let sid = try #require(me.client.mySid)
        try await eventually("the friend to see them muted", timeout: .seconds(5)) { friend.client.sessions[sid]?.voice?.muted == true }
        try await me.hangUp()
    }
}

@MainActor
func eventually(_ what: String, timeout: Duration = .seconds(15), every: Duration = .milliseconds(20), _ condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + timeout
    while !condition() {
        if ContinuousClock.now > deadline {
            Issue.record("timed out waiting for: \(what)")
            throw CancellationError()
        }
        if every == .zero { await Task.yield() } else { try await Task.sleep(for: every) }
    }
}
#endif
