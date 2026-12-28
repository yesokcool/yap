import Foundation
import Testing
@testable import YapCore
@testable import YapVoice

/// PROTOCOL.md › Voice › Away for 5 minutes or more: a Mac that slept or had
/// no connection that long during a call doesn't go back in by itself.
/// (`CallEndsTests` does it against a server.)
@MainActor
@Suite("Away from a call for too long")
struct AwayTests {
    @Test func onlyTheMacHasTheLimit() {
        #if os(macOS)
        #expect(VoiceController.defaultAwayLimit == 300)
        #else
        #expect(VoiceController.defaultAwayLimit == nil, "BackgroundCall has the iPhone's rules")
        #endif
    }

    #if os(iOS)
    /// A call in Lounge with the mic open (synthetic) and the clock in hand.
    @MainActor
    final class Call {
        let device = SyntheticAudioDevice()
        let client = YapClient(credentials: MemoryCredentialStore(), client: "test")
        let voice: VoiceController
        var clock: TimeInterval = 1_000_000
        var events: [VoiceEvent] = []
        var away: [String] = []

        init(limit: TimeInterval? = 300) {
            client.loadDemo(ready: Self.ready("s1"), histories: [:])
            voice = VoiceController(client: client, engine: VoiceEngine(audioDevice: device),
                                    defaults: UserDefaults(suiteName: "yap.tests.away.\(UUID().uuidString)")!, requestsMicPermission: false)
            voice.awayLimit = limit
            voice.wallClock = { [unowned self] in clock }
            voice.onEvent = { [unowned self] in events.append($0) }
            voice.onAwayTooLong = { [unowned self] in away.append($0) }
            voice.clientHeardServer()
            voice.wantedChannelId = "lounge"
            client.receiveForTesting(.voice(sid: "s1", channelId: "lounge", muted: false, deafened: false, screen: false))
        }

        static func ready(_ sid: String) -> ReadyPayload {
            ReadyPayload(sid: sid, uid: "me", channels: [Channel(id: "lounge", name: "Lounge", kind: .voice, position: 0)],
                         users: [], sessions: [Session(sid: sid, uid: "me")])
        }
    }

    /// The first frame after waking is compared before it counts as being in touch.
    @Test func theFirstFrameAfterWakingEndsIt() {
        let call = Call()
        call.clock += 299
        call.voice.clientHeardServer()
        call.clock += 299
        call.voice.clientHeardServer()
        #expect(call.voice.isInVoice, "never 5 minutes in one go")
        call.clock += 300
        call.voice.clientHeardServer()
        #expect(!call.voice.isInVoice && call.voice.channelId == nil)
        #expect(call.away == ["lounge"])
        #expect(call.events == [.joined], "no blip for leaving")
        #expect(call.voice.callReportText()?.contains("asleep, or had no connection, for 5 minutes or more") == true)
        call.voice.clientHeardServer()
        #expect(call.away == ["lounge"], "once")
    }

    /// Nothing from the server at all: the mic's own readings notice.
    @Test func theMicsNextReadingEndsIt() async throws {
        let call = Call()
        call.voice.engine.prepare(iceServers: [])
        try await eventually("the mic open") { call.device.isRecording }
        // (Nobody watches the share, so nothing is encoded.)
        try await call.voice.startSharing(SyntheticScreenFeeder(width: 64, height: 36, fps: 5))
        call.clock += 3 * 3600
        try await eventually("the mic to close", timeout: .seconds(1)) { !call.device.isRecording && call.voice.engine.audioTrack == nil }
        #expect(!call.voice.isInVoice && call.voice.sharing == nil && call.away == ["lounge"], "the share stops too")
        // Back on the server: not in the call.
        call.client.loadDemo(ready: Call.ready("s2"), histories: [:])
        #expect(!call.voice.isInVoice)
    }

    /// Part asleep, part without a connection: it adds up until we're really back.
    @Test func reconnectingIsntBeingBack() {
        let call = Call()
        call.client.connectionClosed(.lost)
        call.clock += 200
        call.voice.clientHeardServer() // (a pong before `ready`)
        #expect(call.voice.isInVoice)
        call.clock += 100
        call.voice.clientHeardServer()
        #expect(!call.voice.isInVoice && call.away == ["lounge"])
    }

    /// Back on the server (`ready`): the next 5 minutes count from there.
    @Test func backOnTheServerStartsOver() async throws {
        let call = Call()
        call.client.connectionClosed(.lost)
        call.clock += 200
        call.client.loadDemo(ready: Call.ready("s2"), histories: [:])
        call.clock += 200
        call.voice.clientHeardServer()
        #expect(call.voice.isInVoice && call.away.isEmpty)
        try await Task.sleep(for: .milliseconds(50)) // (the rejoin it started needs `call`)
        call.voice.leave()
    }

    /// Muted just before the lid closed: the echo waiting on waking doesn't
    /// put you back in (which would take the Rejoin offer away).
    @Test func anEchoFromBeforeDoesntPutYouBack() {
        let call = Call()
        var changes = 0
        call.voice.onInVoiceChanged = { changes += 1 }
        call.clock += 300
        call.voice.clientHeardServer()
        call.client.receiveForTesting(.voice(sid: "s1", channelId: "lounge", muted: true, deafened: false, screen: false))
        call.client.receiveForTesting(.voice(sid: "s1", channelId: nil, muted: false, deafened: false, screen: false))
        #expect(!call.voice.isInVoice && call.voice.channelId == nil && changes == 1)
        #expect(call.events == [.joined], "no sounds")
    }

    @Test func aClockSetBackStartsOver() {
        let call = Call()
        call.clock -= 3600
        call.voice.clientHeardServer()
        call.clock += 299
        call.voice.clientHeardServer()
        #expect(call.voice.isInVoice)
        call.voice.leave()
    }

    @Test func withoutTheLimitNothingChanges() {
        let call = Call(limit: nil)
        call.clock += 12 * 3600
        call.voice.clientHeardServer()
        #expect(call.voice.isInVoice && call.away.isEmpty)
        call.voice.leave()
        #expect(call.events == [.joined, .left])
    }
    #endif
}
