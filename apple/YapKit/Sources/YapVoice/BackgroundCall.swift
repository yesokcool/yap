import Foundation

/// iPhone: a call while Yap isn't on screen. iOS keeps an app with the
/// `audio` background mode running only while its sound runs; the call's
/// anchor (`LevelMonitor`) keeps it running through the call, but a few
/// things are still outside Yap's hands: a phone call, an alarm or another
/// app can take the sound, the sound may not start again afterwards, and iOS
/// can still stop Yap. When that ends the call, the person should hear it from Yap
/// (a notification "You left Lounge" with the reason; one tap brings them
/// back) instead of finding out from their friends.
///
/// A plain value: the app feeds it what happens (scene, call, audio session,
/// socket, a tick every few seconds) and does what it says. Times are
/// seconds of wall-clock time (a frozen app's monotonic clock may not move).
public struct BackgroundCall: Sendable, Equatable {
    /// Why the call ended, in plain words.
    public enum Reason: String, Sendable, Equatable, CaseIterable {
        /// A phone call, an alarm or another app took the sound and kept it.
        case soundTaken
        /// The sound stopped and wouldn't start again (`VoiceController` kept trying).
        /// Since 2026-11-21 that no longer ends the call by itself: Yap says so
        /// (`soundLostNote`) and stays; the words are kept for older notes and the demo.
        case soundFailed
        /// iOS stopped Yap in the background (we find out afterwards).
        case stopped
        /// No connection to the server for a minute.
        case offline
        /// The voice channel was archived.
        case channelGone

        /// The notification's body (and, after "You left Lounge:", the in-app note).
        public var text: String {
            switch self {
            case .soundTaken: "A phone call or another app took over the sound."
            case .soundFailed: "Yap lost the mic and speaker and couldn't get them back."
            case .stopped: "iOS stopped Yap in the background."
            case .offline: "Yap lost its connection for over a minute."
            case .channelGone: "The channel was archived."
            }
        }

        /// One tap rejoins (nothing to rejoin when the channel is gone).
        public var canRejoin: Bool { self != .channelGone }
    }

    /// What the app should do.
    public enum Effect: Sendable, Equatable {
        /// Keep a "You left <channel>" notification scheduled `frozenAfter`
        /// from now: if Yap is stopped it can't say so, so it says so ahead
        /// of time and keeps pushing it back while it's alive.
        case armNote
        case disarmNote
        /// Ask iOS for a little time (an interruption stopped the sound,
        /// which is what keeps Yap running), and give it back.
        case keepAwake
        case letSleep
        /// Leave the call and say why (`notify`: post the notification;
        /// false when the scheduled one already said it).
        case leave(Reason, notify: Bool)
        /// "Yap lost your mic and speaker. You're still in Lounge: tap to get
        /// them back." Opening Yap starts the sound again (iOS lets an app on
        /// screen do what it won't let one in the background do).
        case soundLostNote
        /// The sound is back (or Yap is on screen, or the call is over): that note is old news.
        case clearSoundNote
    }

    /// How long an interruption (a phone call, an alarm) may hold the sound
    /// before we leave (iOS gives a background task about 30 s).
    public static let soundGrace: TimeInterval = 20
    /// How long the sound may stay stopped before Yap tells you (the first
    /// tries often get it back: dictation or Siri letting go of the mic).
    public static let soundNoteAfter: TimeInterval = 4
    /// How long without the server before we leave (the call itself keeps
    /// going for 20 s; after that we'd only rejoin as a newcomer, much later).
    public static let offlineGrace: TimeInterval = 60
    /// Ticks come every `tickEvery`; this long without one means Yap was
    /// stopped (and the scheduled note has fired).
    public static let tickEvery: TimeInterval = 5
    public static let frozenAfter: TimeInterval = 40

    public private(set) var inCall = false
    public private(set) var active = true
    public private(set) var interruptedAt: TimeInterval?
    /// The sound couldn't be started again, since (nil once it runs again).
    public private(set) var soundLostAt: TimeInterval?
    public private(set) var offlineSince: TimeInterval?
    /// The last time we were alive in the background (nil: on screen, or not in a call).
    public private(set) var lastTick: TimeInterval?
    public private(set) var awake = false
    /// The "tap to get them back" note is out.
    public private(set) var soundNoted = false

    public init() {}

    /// Ticks are wanted (in a call, off screen).
    public var watching: Bool { inCall && !active }

    // MARK: Events

    public mutating func scene(active nowActive: Bool, at now: TimeInterval) -> [Effect] {
        guard nowActive != active else { return [] }
        active = nowActive
        guard inCall else { return [] }
        if nowActive {
            // Back on screen: were we stopped in the meantime?
            var effects: [Effect] = []
            if let lastTick, now - lastTick > Self.frozenAfter {
                effects.append(.leave(.stopped, notify: false))
            }
            effects += quiet()
            return effects
        }
        lastTick = now
        var effects: [Effect] = [.armNote]
        if soundStopped, !awake {
            awake = true
            effects.append(.keepAwake)
        }
        return effects
    }

    public mutating func call(_ nowInCall: Bool, at now: TimeInterval) -> [Effect] {
        guard nowInCall != inCall else { return [] }
        inCall = nowInCall
        if !nowInCall {
            interruptedAt = nil
            soundLostAt = nil
            offlineSince = nil
            return quiet()
        }
        guard !active else { return [] }
        lastTick = now
        return [.armNote]
    }

    /// The audio session was interrupted (a phone call, an alarm, Siri, another app).
    public mutating func interruptionBegan(at now: TimeInterval) -> [Effect] {
        interruptedAt = interruptedAt ?? now
        guard watching, !awake else { return [] }
        awake = true
        return [.keepAwake]
    }

    /// The interruption is over: WebRTC takes the sound back. Stay awake
    /// until the next tick, in case it can't.
    public mutating func interruptionEnded(at now: TimeInterval) -> [Effect] {
        interruptedAt = nil
        return []
    }

    /// The sound couldn't be started again (the session wouldn't activate,
    /// the audio unit wouldn't start). Often only for a moment (dictation or
    /// Siri still letting go of the mic): `VoiceController` tries again, and
    /// off screen we stay awake meanwhile; still stopped after
    /// `soundNoteAfter`, a note says so and asks for a tap, and we stay in
    /// the call (2026-11-21, maintainer: "we don't have me leave the call":
    /// iOS refused to start the sound of a locked phone, error 'what', and
    /// Yap used to leave after 20 s). On screen the "Your mic is sending
    /// silence" warning covers it.
    public mutating func soundFailed(at now: TimeInterval) -> [Effect] {
        soundLostAt = soundLostAt ?? now
        guard watching, !awake else { return [] }
        awake = true
        return [.keepAwake]
    }

    /// The sound runs again (the mic is measured again).
    public mutating func soundRecovered(at now: TimeInterval) -> [Effect] {
        soundLostAt = nil
        return clearSoundNote()
    }

    public mutating func connection(online: Bool, at now: TimeInterval) -> [Effect] {
        if online { offlineSince = nil } else { offlineSince = offlineSince ?? now }
        return []
    }

    /// The call ended without us asking (the channel was archived).
    public mutating func ended(_ reason: Reason, at now: TimeInterval) -> [Effect] {
        guard watching else { return [] }
        return [.leave(reason, notify: true)]
    }

    /// Every `tickEvery` while watching.
    public mutating func tick(at now: TimeInterval) -> [Effect] {
        guard watching else { return [] }
        defer { lastTick = now }
        if let lastTick, now - lastTick > Self.frozenAfter {
            // We were stopped: the scheduled note already said so.
            return [.leave(.stopped, notify: false)]
        }
        if let interruptedAt, now - interruptedAt >= Self.soundGrace {
            return [.leave(.soundTaken, notify: true)]
        }
        if let offlineSince, now - offlineSince >= Self.offlineGrace {
            return [.leave(.offline, notify: true)]
        }
        var effects: [Effect] = [.armNote]
        // The sound won't start again: say so (once) and stay in the call. If
        // iOS then stops Yap, the armed note says that, as for any stop.
        if let soundLostAt, !soundNoted, now - soundLostAt >= Self.soundNoteAfter {
            soundNoted = true
            effects.append(.soundLostNote)
        }
        if awake, !soundStopped {
            awake = false
            effects.append(.letSleep)
        }
        return effects
    }

    /// iOS is about to take back the time it gave (`keepAwake`).
    public mutating func timeRunningOut(at now: TimeInterval) -> [Effect] {
        guard awake else { return [] }
        if watching, interruptedAt != nil { return [.leave(.soundTaken, notify: true)] }
        var effects: [Effect] = []
        if watching, soundLostAt != nil, !soundNoted {
            // About to be stopped: say it now, while we still can.
            soundNoted = true
            effects.append(.soundLostNote)
        }
        awake = false
        return effects + [.letSleep]
    }

    /// An interruption holds the sound, or it couldn't be started again.
    private var soundStopped: Bool { interruptedAt != nil || soundLostAt != nil }

    /// Back on screen or out of the call: nothing scheduled, no extra time.
    private mutating func quiet() -> [Effect] {
        lastTick = nil
        var effects: [Effect] = [.disarmNote] + clearSoundNote()
        if awake {
            awake = false
            effects.append(.letSleep)
        }
        return effects
    }

    private mutating func clearSoundNote() -> [Effect] {
        guard soundNoted else { return [] }
        soundNoted = false
        return [.clearSoundNote]
    }
}

/// iPhone: Yap is in front again during a call. WebRTC takes every "the app
/// became active" for the end of an interruption, and with the iOS-Holding
/// field trial its audio device answers the end of an interruption by
/// stopping the audio unit and starting it again, running or not. iOS only
/// lets an app that's on screen start the mic: a look at Yap that ended in
/// that same moment left the unit stopped off screen, and every try to start
/// it failed with 'what' until Yap was opened again (2026-12-05: "Yap off
/// screen", "Interruption over", "The audio unit wouldn't start", 21 s
/// without mic and speaker; the same shape as 2026-11-21). So WebRTC only
/// hears that Yap is active when there's sound to get back
/// (`AudioSessionWatch.gateBecomingActive`).
public enum BackOnScreen {
    /// The mic's counters moved this recently (they're read every 25 ms): the sound runs.
    public static let fresh: TimeInterval = 1
    /// Sound left alone because it ran: one more look this much later, while
    /// Yap is still in front (an interruption iOS only reports once Yap is active).
    public static let lookAgainAfter: TimeInterval = 2

    /// Should WebRTC hear that Yap became active, and so start the sound again?
    /// Outside a call always, as it did before (nothing is running).
    public static func restartsSound(inCall: Bool, interrupted: Bool, recovering: Bool,
                                     micRanAt: TimeInterval?, now: TimeInterval) -> Bool {
        guard inCall, !interrupted, !recovering, let micRanAt else { return true }
        return now - micRanAt >= fresh
    }
}
