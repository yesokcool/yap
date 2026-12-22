import Foundation
import Testing
@testable import YapVoice

/// iPhone, 2026-12-05: a look at Yap during a call, off screen again a
/// moment later, and the mic and speaker were gone for 21 s ("The audio unit
/// wouldn't start: 'what'") until Yap was opened again. WebRTC had restarted
/// the running audio unit because the app became active, and iOS doesn't let
/// an app that has left the screen start the mic. Now WebRTC only hears that
/// Yap became active when there's sound to get back.
@Suite("Back on screen: when the sound is started again")
struct BackOnScreenTests {
    @Test func runningSoundIsLeftAlone() {
        // In a call, the mic's counters moved 25 ms ago.
        #expect(!BackOnScreen.restartsSound(inCall: true, interrupted: false, recovering: false, micRanAt: 99.975, now: 100))
        // Muted makes no difference: the counters are the mic's, before the mute.
        #expect(!BackOnScreen.restartsSound(inCall: true, interrupted: false, recovering: false, micRanAt: 99.2, now: 100))
    }

    @Test func soundThatStoppedIsStartedAgain() {
        // Yap was told off screen that the audio unit wouldn't start, and is still trying.
        #expect(BackOnScreen.restartsSound(inCall: true, interrupted: false, recovering: true, micRanAt: 99.9, now: 100))
        // A phone call or Siri took the sound and iOS never said it was over.
        #expect(BackOnScreen.restartsSound(inCall: true, interrupted: true, recovering: false, micRanAt: 99.9, now: 100))
        // Nothing from the mic for a second (iOS paused Yap, or the unit stopped without a word).
        #expect(BackOnScreen.restartsSound(inCall: true, interrupted: false, recovering: false, micRanAt: 99, now: 100))
        #expect(BackOnScreen.restartsSound(inCall: true, interrupted: false, recovering: false, micRanAt: 40, now: 100))
        // The mic hasn't delivered anything yet (just joined, or no mic permission).
        #expect(BackOnScreen.restartsSound(inCall: true, interrupted: false, recovering: false, micRanAt: nil, now: 100))
    }

    @Test func outsideACallWebRTCHearsItAsBefore() {
        #expect(BackOnScreen.restartsSound(inCall: false, interrupted: false, recovering: false, micRanAt: nil, now: 100))
        // (The last call's counters mean nothing now.)
        #expect(BackOnScreen.restartsSound(inCall: false, interrupted: false, recovering: false, micRanAt: 99.99, now: 100))
    }
}

#if os(iOS)
import AVFoundation
import UIKit
@preconcurrency import WebRTC

/// The same on WebRTC's real session object (no call, no audio device): what
/// it does by itself when the app becomes active, and what reaches it once
/// `AudioSessionWatch` stands in between.
@MainActor
@Suite("Back on screen: what reaches WebRTC", .serialized)
struct BackOnScreenWebRTCTests {
    /// Stands where WebRTC's audio device does: told when an interruption ends.
    final class Listener: NSObject, RTCAudioSessionDelegate {
        nonisolated(unsafe) var ended = 0
        func audioSessionDidEndInterruption(_ session: RTCAudioSession, shouldResumeSession: Bool) { ended += 1 }
    }

    let session = RTCAudioSession.sharedInstance()
    let listener = Listener()

    init() {
        session.add(listener)
    }

    private func comeOnScreen() {
        NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    private func leaveTheFront() {
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: nil)
    }

    /// WebRTC by itself: every return is the end of an interruption, with
    /// nothing interrupted (with iOS-Holding its audio device then stops the
    /// audio unit and starts it again).
    @Test func byItselfWebRTCTakesEveryReturnForAnInterruptionEnding() {
        defer { session.remove(listener) }
        comeOnScreen()
        #expect(listener.ended == 1)
        comeOnScreen()
        #expect(listener.ended == 2)
    }

    @Test func runningSoundIsLeftAloneAndStoppedSoundStartedAgain() async throws {
        defer { session.remove(listener) }
        var restarts = false
        var watch: AudioSessionWatch? = AudioSessionWatch(lookAgainAfter: 0.1)
        watch?.isInCall = { true }
        watch?.restartsSoundOnScreen = { restarts }
        watch?.gateBecomingActive()

        // The call's sound runs: coming on screen, however often, never reaches WebRTC.
        comeOnScreen()
        comeOnScreen()
        try await Task.sleep(for: .milliseconds(300))
        #expect(listener.ended == 0)

        // It stopped off screen: opening Yap starts it again, at once.
        restarts = true
        comeOnScreen()
        #expect(listener.ended == 1)

        // It ran when Yap came on screen and stopped right after (iOS said so
        // late): the second look starts it again, once.
        restarts = false
        comeOnScreen()
        #expect(listener.ended == 1)
        restarts = true
        try await Task.sleep(for: .milliseconds(300))
        #expect(listener.ended == 2)
        try await Task.sleep(for: .milliseconds(300))
        #expect(listener.ended == 2)

        // No second look once Yap has left the front (nothing is started off screen).
        restarts = false
        comeOnScreen()
        leaveTheFront()
        restarts = true
        try await Task.sleep(for: .milliseconds(300))
        #expect(listener.ended == 2)

        // The watch goes away: WebRTC has its own notice back.
        watch = nil
        comeOnScreen()
        #expect(listener.ended == 3)
    }

    /// An interruption iOS began counts the moment it's posted, before the
    /// controller hears of it: coming on screen then ends it, as WebRTC would.
    @Test func anInterruptionIsKnownAtOnce() {
        defer { session.remove(listener) }
        let watch = AudioSessionWatch()
        #expect(!watch.isInterrupted)
        // (Handed to the watch alone: posted, it would interrupt every other test's sound.)
        watch.rawInterruption(Notification(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue,
        ]))
        #expect(watch.isInterrupted)
        watch.isInCall = { true }
        watch.restartsSoundOnScreen = { [weak watch] in watch?.isInterrupted == true }
        watch.gateBecomingActive()
        comeOnScreen()
        #expect(listener.ended == 1)
        #expect(!watch.isInterrupted)
    }
}
#endif
