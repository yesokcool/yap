//! Voice: joining and leaving, peers' state, audio devices, and the sounds
//! (chimes, join chimes, the soundboard). Keeping a call across a reconnect
//! is in `resume.rs`; connection hints, device recovery and Hear yourself in
//! `health.rs`.

use super::*;

/// A notification chime.
#[derive(Clone, Copy)]
pub(super) enum Chime {
    Mention,
    Ping,
}

/// Why a call with Hide my IP on can't start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum NoRelay {
    /// The server has no voice relay.
    None,
    /// `/api/ice` couldn't be asked.
    Unreachable,
}

impl NoRelay {
    pub(super) fn words(self) -> &'static str {
        match self {
            NoRelay::None => "Hide my IP is on, but this server has no voice relay, so you can't connect to anyone. Turn it off in Settings › Voice.",
            NoRelay::Unreachable => "Hide my IP is on, but Yap couldn't reach this server's voice relay, so it didn't join. Try again in a moment, or turn it off in Settings › Voice.",
        }
    }
}

/// The ICE servers a call starts with: what `/api/ice` said (a public STUN
/// server when it couldn't be asked). With Hide my IP on (`relay_only`) it
/// fails closed: no relay, or no answer, and there's no call at all.
pub(super) fn relay_ice(fetched: Result<Vec<crate::http::IceServer>, String>, relay_only: bool) -> (Vec<crate::http::IceServer>, Option<NoRelay>) {
    match fetched {
        Ok(list) if relay_only && !crate::http::has_relay(&list) => (Vec::new(), Some(NoRelay::None)),
        Ok(list) => (list, None),
        Err(_) if relay_only => (Vec::new(), Some(NoRelay::Unreachable)),
        Err(_) => (crate::http::ice_fallback(), None),
    }
}

impl Core {
    pub(super) fn chime(&self, kind: Chime) {
        let (sounds, device) = {
            let m = self.shared.model.lock();
            (m.config.sounds, m.config.output_device.clone())
        };
        if !sounds || self.shared.audio_override.lock().is_some() {
            return; // headless tests stay quiet
        }
        let tone = match kind {
            Chime::Mention => crate::audio::Tone { notes: &[987.77, 1318.5], step: 0.08, length: 0.16, volume: 0.09, wave: crate::audio::Wave::Triangle },
            Chime::Ping => crate::audio::Tone { notes: &[783.99, 1046.5, 1318.5, 1567.98], step: 0.09, length: 0.22, volume: 0.11, wave: crate::audio::Wave::Square },
        };
        self.shared.audio.chime(&tone, &device);
    }

    /// Someone in our call left (or was let go): the leave blip. Logged for
    /// the headless tests either way, played only with Sounds on.
    pub(super) fn leave_chime(&self) {
        self.emit(CoreEvent::Extra("CHIME", "leave".into()));
        if self.shared.model.lock().config.sounds {
            self.shared.audio.mixer.play_notes(&[880.0, 659.25], 0.075, 0.11, 0.05, false);
        }
    }

    /// A clip's samples (mono 48 kHz): cached, or fetched in the background
    /// and then handed to `then`. Only what the server takes, and at most as
    /// long as its kind may be: one that isn't just doesn't play.
    pub(super) fn with_pcm(&self, sound: &Sound, then: impl FnOnce(Arc<Vec<f32>>) + Send + 'static) {
        if let Some(pcm) = self.pcm.lock().get(&sound.id).cloned() {
            return then(pcm);
        }
        let (server, cache, id, media, max_ms) = (self.shared.model.lock().config.server.clone(), self.pcm.clone(), sound.id.clone(), sound.media.clone(), sound.max_ms());
        tokio::task::spawn_blocking(move || {
            let fetched = crate::http::get_bytes(&format!("{server}/media/{media}")).and_then(|(bytes, _)| crate::audio::wav::decode_clip(&bytes, max_ms));
            match fetched {
                Ok(w) => {
                    let pcm = Arc::new(crate::audio::wav::resample_mono(&w.samples, w.rate, crate::audio::RATE));
                    cache.lock().insert(id, pcm.clone());
                    then(pcm);
                }
                Err(e) => log::warn!("sound {id}: {e}"),
            }
        });
    }

    /// Someone in our call played a soundboard clip: through the volume cap and
    /// limiter, unless deafened, the soundboard is muted, or we muted them.
    /// Returns whether it plays (headless: whether it would).
    pub(super) fn play_board_sound(&self, id: &str, uid: &str) -> bool {
        let (sound, vol, device, ok) = {
            let m = self.shared.model.lock();
            let ok = !m.config.deafened && !m.config.sound_mute && m.config.volume_for(uid) > 0.0 && m.voice_channel.is_some();
            (m.sound(id).cloned(), m.config.sound_volume.clamp(0.0, 1.0), m.config.output_device.clone(), ok)
        };
        let Some(sound) = sound.filter(|_| ok) else { return false };
        if self.shared.audio_override.lock().is_some() {
            return true; // headless: say it would play, stay quiet
        }
        let (audio, gain) = (self.shared.audio.clone(), sound.gain.min(1.0) * vol);
        self.with_pcm(&sound, move |pcm| audio.play_clip(pcm, gain, crate::audio::clips::Bus::Board, &device));
        true
    }

    /// Someone joined our voice channel: their chime (built-in or uploaded),
    /// through the same volume cap and limiter; nothing when deafened or with
    /// Sounds off.
    pub(super) fn play_join_chime(&self, uid: &str) {
        self.emit(CoreEvent::Extra("CHIME", format!("join {uid}")));
        let (chime, vol, device, ok) = {
            let m = self.shared.model.lock();
            let chime = m.users.get(uid).and_then(|u| u.chime.clone()).unwrap_or_else(|| "default".into());
            (chime, m.config.sound_volume.clamp(0.0, 1.0), m.config.output_device.clone(), m.config.sounds && !m.config.deafened)
        };
        if !ok || self.shared.audio_override.lock().is_some() {
            return;
        }
        let audio = self.shared.audio.clone();
        match chime.strip_prefix("s:") {
            Some(id) => {
                let sound = self.shared.model.lock().sound(id).cloned();
                match sound {
                    Some(sound) => {
                        let gain = sound.gain.min(1.0) * vol;
                        self.with_pcm(&sound, move |pcm| audio.play_clip(pcm, gain, crate::audio::clips::Bus::Fx, &device));
                    }
                    None => self.play_builtin_chime("default", &device),
                }
            }
            None => self.play_builtin_chime(&chime, &device),
        }
    }

    /// Built-ins play at their own (quiet) volume, like the web; the soundboard
    /// volume is for uploaded clips.
    pub(super) fn play_builtin_chime(&self, id: &str, device: &str) {
        if let Some(samples) = chime_samples(id).or_else(|| (id != "none").then(|| chime_samples("default")).flatten()) {
            self.shared.audio.play_clip(Arc::new(samples), 1.0, crate::audio::clips::Bus::Fx, device);
        }
    }

    /// Who keeps calls across reconnects, as the connections should know it.
    fn sync_resumable(&self) {
        let m = self.shared.model.lock();
        for sid in self.voice.sids() {
            let on = m.sessions.get(&sid).and_then(|s| s.voice.as_ref()).is_some_and(|v| v.resume);
            self.voice.set_resumable(&sid, on);
        }
    }

    /// A `voice` message: someone (or we) joined, left or changed state.
    pub(super) fn on_voice(&mut self, v: VoiceMsg) {
        let VoiceMsg { sid, channel_id, muted, deafened, screen, resume, prev: prev_sid, lost } = v;
        // Our own earlier session going (the server drops it after we resumed): not someone leaving.
        if self.old_sids.contains(&sid) {
            let mut m = self.shared.model.lock();
            if channel_id.is_none() {
                m.sessions.remove(&sid);
            }
            return;
        }
        let mut m = self.shared.model.lock();
        let prev = m.sessions.get(&sid).and_then(|s| s.voice.as_ref().map(|v| v.channel_id.clone()));
        let was_resumable = m.sessions.get(&sid).and_then(|s| s.voice.as_ref()).is_some_and(|v| v.resume);
        let was_sharing = m.sessions.get(&sid).and_then(|s| s.voice.as_ref()).is_some_and(|v| v.screen);
        if let Some(s) = m.sessions.get_mut(&sid) {
            s.voice = channel_id.clone().map(|c| crate::protocol::VoiceState { channel_id: c, muted, deafened, screen, resume, prev: prev_sid.clone() });
        }
        let me = m.sid.as_deref() == Some(sid.as_str());
        drop(m);
        // Someone continues an earlier session's call (maybe one we're keeping): move it over.
        let resumed = channel_id.is_some() && !me && self.adopt_resumed(&sid);
        let sharing = screen && channel_id.is_some();
        // (A sharer whose socket dropped may be back in a moment, screen and all.)
        if sharing != was_sharing && !(lost && was_resumable) {
            self.emit(CoreEvent::Screen { sid: sid.clone(), on: sharing });
            if !sharing {
                self.sharer_stopped(&sid);
            }
        }
        let mut m = self.shared.model.lock();
        let sounds = m.config.sounds;
        if me {
            let asked = self.asks.heard(prev.as_deref(), channel_id.as_deref());
            // (Not the late answer to a join you've left meanwhile, or left for another channel: you'd be back in that call.)
            let late = !self.asks.coming(channel_id.as_deref()).is_empty() || m.voice_wanted != channel_id;
            if let Some(ch) = channel_id.clone().filter(|c| Some(c) != m.voice_channel.as_ref() && !late) {
                m.voice_channel = Some(ch.clone());
                let others: Vec<String> = m
                    .sessions
                    .values()
                    .filter(|s| s.sid != sid && !m.ghosts.contains_key(&s.sid) && s.voice.as_ref().is_some_and(|v| v.channel_id == ch))
                    .map(|s| s.sid.clone())
                    .collect();
                let vols: HashMap<String, f32> = m.sessions.values().map(|s| (s.sid.clone(), m.session_volume(&s.sid))).collect();
                self.voice.settings.bitrate.store(m.voice_bitrate(), Ordering::Relaxed);
                drop(m);
                let handed_over = self.resume.as_ref().is_some_and(|r| prev_sid.as_deref() == Some(r.sid.as_str()));
                self.sync_resumable();
                if handed_over {
                    // The same call, under our new session.
                    log::info!("voice: our call was handed over to this session");
                    let signals = self.voice.handover(&others, |s| vols.get(s).copied().unwrap_or(1.0));
                    self.send_signals(signals);
                    self.handover_check = Some((Instant::now(), others.clone()));
                    self.emit(CoreEvent::Extra("RESUME", format!("handed over ({} kept)", self.voice.sids().len())));
                } else {
                    // A fresh join (or the server didn't take our resume): start over.
                    let ghosts: Vec<String> = self.shared.model.lock().ghosts.keys().cloned().collect();
                    for g in ghosts {
                        self.drop_ghost(&g, true);
                    }
                    self.voice.hangup_all();
                    self.voice.enter(&others, |s| vols.get(s).copied().unwrap_or(1.0));
                }
                self.sync_resumable();
                *self.shared.voice_peers.lock() = self.voice.peers();
                self.call_joined(&ch, &others, handed_over);
                if !self.rejoining {
                    self.emit(CoreEvent::Extra("CHIME", "self-join".into()));
                    if sounds {
                        self.shared.audio.mixer.play_notes(&[523.25, 659.25, 783.99], 0.075, 0.11, 0.07, false);
                    }
                }
                self.rejoining = false;
                self.end_resume();
                self.emit(CoreEvent::VoiceJoined { channel: ch });
                self.shared.apply_gate();
                // Muted, deafened or sharing changed since that join was sent: the others would go on seeing you as you were then.
                self.send_voice_state();
            } else if channel_id.is_none() && m.voice_channel.is_some() {
                m.voice_channel = None;
                // Not a switch we asked for (e.g. the channel was archived): we're out.
                // (Clicked another one and straight back to this one: that's the answer to the first click.)
                let out_entirely = m.voice_wanted == prev && !asked;
                if out_entirely {
                    m.voice_wanted = None;
                    m.voice_stats = None;
                }
                m.speaking.clear();
                m.peer_states.clear();
                m.hints.clear();
                m.own_weak = None;
                drop(m);
                self.voice.hangup_all();
                if out_entirely {
                    self.call_ended("Yap took you out of the channel (it may have been archived)");
                    self.share_stop();
                    self.stop_watching();
                    self.stop_audio_soon(sounds);
                    self.emit(CoreEvent::VoiceLeft);
                }
                self.shared.apply_gate();
            }
        } else if let Some(mine) = m.voice_channel.clone() {
            if channel_id.as_ref() == Some(&mine) && prev.as_ref() != Some(&mine) {
                let (uid, obs) = m.sessions.get(&sid).map(|s| (s.uid.clone(), s.is_obs())).unwrap_or_default();
                drop(m);
                self.voice.set_resumable(&sid, resume);
                // The same call back under a new session: no chimes (V7: nor when anyone's straight back),
                // and none for an OBS link, which listens without showing up (nor is it its owner back).
                let mut quiet = resumed || obs;
                if !resumed && !obs {
                    // A plain join by someone whose old connection we were keeping:
                    // they couldn't resume it (or their app can't), so it's dead weight now.
                    let theirs: Vec<String> = {
                        let m = self.shared.model.lock();
                        m.ghosts.keys().filter(|g| m.sessions.get(*g).is_some_and(|s| s.uid == uid)).cloned().collect()
                    };
                    for g in theirs {
                        self.drop_ghost(&g, true);
                        quiet = true;
                    }
                }
                if !obs && self.leave_chimes.remove(&uid).is_some() {
                    // Back within 5 s of losing their connection: neither chime.
                    quiet = true;
                }
                self.call_person(&sid, if resumed { "back" } else { "joined" }, "");
                if !quiet {
                    // Their own join chime (they offer to us once their join lands).
                    self.play_join_chime(&uid);
                }
            } else if prev.as_ref() == Some(&mine) && channel_id.as_ref() != Some(&mine) {
                let keep = lost && was_resumable && self.voice.has_peer(&sid);
                if keep {
                    // Their socket dropped but the call may well continue: keep it, quietly.
                    if let Some(s) = m.sessions.get_mut(&sid) {
                        s.voice = Some(crate::protocol::VoiceState { channel_id: mine.clone(), muted, deafened, screen: was_sharing, resume: true, prev: None });
                    }
                    drop(m);
                    self.call_person(&sid, "away", "");
                    self.hold_ghost(&sid);
                } else {
                    drop(m);
                    self.call_person(&sid, "left", if lost { "lost their connection" } else { "" });
                    let mut m = self.shared.model.lock();
                    let (uid, obs) = m.sessions.get(&sid).map(|s| (s.uid.clone(), s.is_obs())).unwrap_or_default();
                    m.peer_states.remove(&sid);
                    m.speaking.remove(&sid);
                    m.hints.remove(&sid);
                    drop(m);
                    self.voice.drop_peer(&sid);
                    self.sharer_stopped(&sid);
                    match (obs, lost) {
                        (true, _) => {} // an OBS link listens without showing up: no chime
                        (false, true) => self.defer_leave_chime(&uid),
                        (false, false) => self.leave_chime(),
                    }
                }
            }
        }
        *self.shared.voice_peers.lock() = self.voice.peers();
        self.repaint();
    }

    pub(super) fn on_voice_event(&mut self, ev: VoiceEvent) {
        match ev {
            VoiceEvent::PeerState { sid, state } => {
                {
                    let mut m = self.shared.model.lock();
                    if state == "closed" {
                        m.peer_states.remove(&sid);
                    } else if self.voice.has_peer(&sid) {
                        m.peer_states.insert(sid.clone(), state.clone());
                    }
                }
                self.ghost_health(&sid, (state != "closed").then_some(state.as_str()));
                self.call_peer(&sid, Some(&state), None);
                if state == "connected" {
                    self.screen_peer_connected(&sid);
                }
                *self.shared.voice_peers.lock() = self.voice.peers();
                self.emit(CoreEvent::PeerState { sid, state });
                self.repaint();
            }
            VoiceEvent::Rebuild { sid } => {
                self.call_peer(&sid, None, Some((report::Count::Rebuilds, "connection rebuilt (we started over after 3 ICE restarts)".into())));
                let v = self.shared.model.lock().session_volume(&sid);
                self.voice.restart(&sid, v);
                *self.shared.voice_peers.lock() = self.voice.peers();
                self.emit(CoreEvent::Extra("ICE", format!("{sid} rebuilt after 3 restarts")));
            }
            VoiceEvent::IceRestart { sid, attempt } => self.call_peer(&sid, None, Some((report::Count::Restarts, format!("ICE restart (try {attempt})")))),
            VoiceEvent::FreshStart { sid } => self.call_peer(&sid, None, Some((report::Count::Rebuilds, "connection rebuilt (they started over)".into()))),
        }
    }

    pub(super) fn stop_audio_soon(&self, sounds: bool) {
        if sounds && self.shared.audio.output_running() {
            self.shared.audio.mixer.play_notes(&[783.99, 659.25, 523.25], 0.075, 0.11, 0.07, false);
        }
        let tx = self.cmd_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(450)).await;
            let _ = tx.send(Cmd::StopAudioIfIdle);
        });
    }

    /// Where the mic and speakers come from: the devices, or (headless runs and
    /// `YAP_DEBUG_AUDIO=silence`) a WAV / silence and nowhere — never a real device then.
    fn sources(&self) -> (InputSource, OutputSink) {
        let (input_dev, output_dev) = {
            let m = self.shared.model.lock();
            (m.config.input_device.clone(), m.config.output_device.clone())
        };
        let overrides = self.shared.audio_override.lock().clone();
        let speakers = *self.shared.speakers_override.lock();
        let source = match &overrides {
            Some((input, _)) if input == "-" => InputSource::Silence,
            Some((input, _)) => InputSource::Wav(input.clone()),
            None => InputSource::Device(input_dev),
        };
        let sink = match overrides {
            Some(_) if speakers => OutputSink::Device(output_dev),
            Some((_, record)) => OutputSink::Null(record),
            None => OutputSink::Device(output_dev),
        };
        (source, sink)
    }

    /// Start whichever of mic/speakers isn't running.
    pub(super) async fn prepare_audio(&self) {
        let audio = self.shared.audio.clone();
        let need_in = !audio.input_running();
        let need_out = !audio.output_running();
        if !need_in && !need_out {
            return;
        }
        let (source, sink) = self.sources();
        let result = tokio::task::spawn_blocking(move || {
            let mic_err = need_in.then(|| audio.start_input(source).err()).flatten();
            let out_err = need_out.then(|| audio.start_output(sink).err()).flatten();
            (need_in, mic_err, out_err)
        })
        .await;
        let mut m = self.shared.model.lock();
        if let Ok((need_in, mic_err, out_err)) = result {
            if need_in {
                m.mic_ok = mic_err.is_none();
                if let Some(e) = &mic_err {
                    m.toast(format!("{e} You can listen but not talk."));
                }
                m.mic_error = mic_err;
            }
            if let Some(e) = out_err {
                m.toast(e);
            }
        }
    }

    pub(super) async fn join_voice(&mut self, channel_id: String) {
        {
            let mut m = self.shared.model.lock();
            if m.voice_wanted.as_deref() == Some(channel_id.as_str()) {
                return;
            }
            if m.status != Status::Online {
                m.toast("Not connected yet.");
                drop(m);
                return self.repaint();
            }
            m.voice_wanted = Some(channel_id.clone());
        }
        self.shared.heard.now();
        self.repaint();
        let (server, key) = {
            let m = self.shared.model.lock();
            (m.config.server.clone(), m.config.key.clone())
        };
        let (s2, k2) = (server.clone(), key.clone());
        let fetched = tokio::task::spawn_blocking(move || crate::http::fetch_ice(&s2, &k2)).await.unwrap_or_else(|e| Err(e.to_string()));
        let relay_only = self.shared.model.lock().config.relay_only;
        let (ice, refused) = relay_ice(fetched, relay_only);
        {
            let mut m = self.shared.model.lock();
            match refused {
                None => m.relay = Some(crate::http::has_relay(&ice)),
                Some(NoRelay::None) => m.relay = Some(false),
                Some(NoRelay::Unreachable) => {}
            }
            if let Some(why) = refused {
                // Hide my IP never falls back to connecting directly: that's the very address it hides.
                m.toast(why.words());
                // (Or on our way into one: a join is out, its answer still to come.)
                let in_call = self.rejoining || m.voice_channel.is_some() || self.asks.last(server_place(&m).as_deref()).is_some();
                let sounds = m.config.sounds;
                if !in_call {
                    m.voice_wanted = None;
                }
                drop(m);
                log::warn!("voice: not joining: {}", why.words());
                if in_call {
                    // Moving, or back after a reconnect: not left half in the old call, microphone open.
                    self.call_over("Hide my IP is on, and there was no voice relay", sounds);
                }
                return self.repaint();
            }
        }
        self.voice.set_ice(ice, relay_only);
        // ICE restarts fetch it again (relay credentials can expire).
        self.voice.set_ice_fetch(Arc::new(move || crate::http::ice(&server, &key)));
        self.prepare_audio().await;
        self.shared.apply_gate();
        let (muted, deafened, still) = {
            let m = self.shared.model.lock();
            (m.config.muted || !m.mic_ok, m.config.deafened, m.voice_wanted.as_deref() == Some(channel_id.as_str()))
        };
        if !still {
            return; // changed their mind meanwhile
        }
        self.nudge_blip = true; // (a new call: its first "You're muted" blips)
        // `resume`: we keep calls across reconnects. `prev`/`proof`: this join continues our call from before the reconnect.
        let prev = self.resume.as_ref().filter(|r| r.channel == channel_id).map(|r| (r.sid.clone(), r.key.clone()));
        let screen = self.shared.screen.share.sharing();
        self.send(out::voice_join(&channel_id, muted, deafened, prev.as_ref().map(|(s, k)| (s.as_str(), k.as_str())), screen));
        self.asks.0.push(Some(channel_id));
        self.enter_if_here();
        self.repaint();
    }

    pub(super) fn leave_voice(&mut self) {
        let sounds = self.shared.model.lock().config.sounds;
        self.out_of_voice("you left", sounds);
    }

    /// Banned, turned away or signed out (`why`: for the call report): out of
    /// the call at once, with nothing to rejoin. (Audio goes straight between
    /// people: it would go on without the server.)
    pub(super) fn end_call(&mut self, why: &str) {
        self.shared.model.lock().forget_call(); // (a call that ended before we heard: asleep for hours, then signed out)
        if self.shared.model.lock().voice_wanted.is_none() {
            return;
        }
        let sounds = self.shared.model.lock().config.sounds;
        self.call_over(why, sounds);
    }

    /// Out of touch with Yap for 5 minutes or more in a call? Then it's over
    /// here: this computer slept, or had no connection, and nobody may be at it
    /// any more. "You were in …" offers to go back in, without a chime hours
    /// later. Asked every tick and before anything the server says counts;
    /// meanwhile nothing from the mic goes out (`run_encoder`).
    pub(super) fn end_if_away(&mut self) -> bool {
        if !self.shared.heard.too_long_ago() {
            return false;
        }
        let Some(channel) = self.shared.model.lock().voice_wanted.clone() else { return false };
        log::info!("asleep or without a connection for 5 minutes or more: out of the call");
        self.call_over("this computer was asleep, or had no connection, for 5 minutes or more", false);
        let mut m = self.shared.model.lock();
        m.config.last_call = Some(crate::config::LastCall { server: m.config.server.clone(), channel: channel.clone(), at: now_ms(), away: true });
        m.config_dirty = true;
        drop(m);
        self.emit(CoreEvent::Extra("REJOIN", format!("offered: {channel}")));
        true
    }

    /// The server has us where we want to be, and said so while we were on our
    /// way elsewhere: it won't say it again, so in we go.
    fn enter_if_here(&mut self) {
        let (sid, here) = {
            let m = self.shared.model.lock();
            let Some(sid) = m.sid.clone() else { return };
            let Some(here) = m.sessions.get(&sid).and_then(|s| s.voice.clone()) else { return };
            let place = Some(&here.channel_id);
            if m.voice_wanted.as_ref() != place || m.voice_channel.as_ref() == place || !self.asks.coming(Some(&here.channel_id)).is_empty() {
                return;
            }
            (sid, here)
        };
        let crate::protocol::VoiceState { channel_id, muted, deafened, screen, resume, prev } = here;
        self.on_voice(VoiceMsg { sid, channel_id: Some(channel_id), muted, deafened, screen, resume, prev, lost: false });
    }

    /// The server refused a join (its error): no other answer to that one
    /// comes. Once the rest is answered and the channel we want is the refused
    /// one (or gone), we're back in the one the server still has us in, or out
    /// of voice when there's none.
    pub(super) fn join_refused(&mut self, code: &str) {
        let (stuck, here, sounds) = {
            let m = self.shared.model.lock();
            let here = server_place(&m);
            let refused = self.asks.refused(here.as_deref(), code, |c| m.channel(c).is_some());
            let settled = self.asks.coming(here.as_deref()).is_empty();
            let stuck = m.voice_wanted.as_deref().is_some_and(|w| settled && here.as_deref() != Some(w) && (refused.as_deref() == Some(w) || m.channel(w).is_none()));
            (stuck, here, m.config.sounds)
        };
        if stuck {
            if here.is_none() {
                return self.call_over("Yap couldn't put you in the channel (it may have been archived)", sounds);
            }
            let mut m = self.shared.model.lock();
            m.voice_wanted = here;
            self.voice.settings.bitrate.store(m.voice_bitrate(), Ordering::Relaxed);
            drop(m);
            self.repaint();
        }
        self.enter_if_here();
    }

    /// Out of the call without Leave being pressed: any screen share stops too,
    /// and the mic closes now, not after the chime.
    fn call_over(&mut self, why: &str, sounds: bool) {
        self.share_stop();
        self.stop_watching();
        self.out_of_voice(why, sounds);
        if !self.shared.model.lock().mic_test {
            self.shared.audio.stop_input();
        }
    }

    fn out_of_voice(&mut self, why: &str, sounds: bool) {
        {
            let mut m = self.shared.model.lock();
            if m.voice_wanted.is_none() {
                return;
            }
            m.voice_wanted = None;
            m.voice_channel = None;
            m.speaking.clear();
            m.peer_states.clear();
            m.hints.clear();
            m.own_weak = None;
            m.voice_stats = None;
        }
        self.rejoining = false;
        self.end_resume();
        self.call_ended(why);
        let ghosts: Vec<String> = self.shared.model.lock().ghosts.keys().cloned().collect();
        for g in ghosts {
            self.drop_ghost(&g, true);
        }
        self.leave_chimes.clear();
        self.asks.0.push(None);
        self.send(out::voice_leave());
        self.voice.hangup_all();
        *self.shared.voice_peers.lock() = Vec::new();
        self.stop_audio_soon(sounds);
        self.shared.apply_gate();
        self.emit(CoreEvent::VoiceLeft);
        self.repaint();
    }

    pub(super) fn send_voice_state(&self) {
        let (in_voice, muted, deafened) = {
            let m = self.shared.model.lock();
            (m.voice_channel.is_some(), m.config.muted || !m.mic_ok, m.config.deafened)
        };
        if in_voice {
            self.send(out::voice_state(muted, deafened, self.shared.screen.share.sharing()));
        }
    }

    pub(super) async fn prepare_input_only(&self) {
        // Headless runs and YAP_DEBUG_AUDIO=silence never open a real mic, not even for a test.
        let (source, _) = self.sources();
        let audio = self.shared.audio.clone();
        let r = tokio::task::spawn_blocking(move || audio.start_input(source)).await;
        let mut m = self.shared.model.lock();
        match r {
            Ok(Ok(())) => {
                m.mic_ok = true;
                m.mic_error = None;
            }
            Ok(Err(e)) => {
                m.mic_ok = false;
                m.toast(format!("Could not open the microphone: {e}"));
                m.mic_error = Some(e);
            }
            Err(_) => {}
        }
    }
}

/// A `voice` broadcast, unpacked.
pub(super) struct VoiceMsg {
    pub sid: String,
    pub channel_id: Option<String>,
    pub muted: bool,
    pub deafened: bool,
    pub screen: bool,
    pub resume: bool,
    pub prev: Option<String>,
    pub lost: bool,
}

/// What we've asked of the server about our own place in voice on this
/// connection, and it may still have to answer: a join (its channel) or a
/// leave (None). It answers in order: a join of another channel with two
/// places (out, then in), a leave with one, a join it refuses with an error,
/// and what changes nothing not at all. So the answers still to come follow
/// from the last place it told us, and until they're all here, what it says
/// about us is from before our last click. (The web's voice-asks.js.)
#[derive(Default)]
pub(super) struct VoiceAsks(Vec<Option<String>>);

impl VoiceAsks {
    /// The places still to come after `place` (the last one we were told), each with how many asks it settles.
    fn coming<'a>(&'a self, mut place: Option<&'a str>) -> Vec<(Option<&'a str>, usize)> {
        let mut places = Vec::new();
        for (i, to) in self.0.iter().enumerate() {
            let to = to.as_deref();
            if to == place {
                continue;
            }
            if to.is_some() && place.is_some() {
                places.push((None, i)); // (on the way out; the join itself is still to be answered)
            }
            places.push((to, i + 1));
            place = to;
        }
        places
    }

    /// Where the server will have us once it's through.
    fn last(&self, place: Option<&str>) -> Option<String> {
        self.coming(place).last().map_or(place, |(to, _)| *to).map(str::to_owned)
    }

    /// The server moved us: did we ask for it? (What it never answered, before that, is passed over.)
    fn heard(&mut self, from: Option<&str>, to: Option<&str>) -> bool {
        if from == to {
            return false;
        }
        let settles = self.coming(from).iter().find(|(p, _)| *p == to).map(|(_, n)| *n);
        self.0.drain(..settles.unwrap_or(self.0.len()));
        settles.is_some()
    }

    /// An error answered one of our joins: its channel (None: one that's settled already).
    /// A channel that's gone doesn't `exist` for us either: its `channel.archived` came first.
    /// With any other `code` it's about the first join that had an answer coming.
    fn refused(&mut self, place: Option<&str>, code: &str, exists: impl Fn(&str) -> bool) -> Option<String> {
        let i = if code == "no_channel" {
            self.0.iter().position(|to| to.as_deref().is_some_and(|c| !exists(c)))?
        } else {
            self.coming(place).iter().find(|(p, _)| p.is_some())?.1 - 1
        };
        self.0.remove(i)
    }

    pub(super) fn clear(&mut self) {
        self.0.clear();
    }
}

/// The voice channel the server last said we're in.
fn server_place(m: &Model) -> Option<String> {
    let me = m.sessions.get(m.sid.as_ref()?)?;
    me.voice.as_ref().map(|v| v.channel_id.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(url: &str) -> crate::http::IceServer {
        crate::http::IceServer { urls: crate::http::Urls::One(url.into()), username: Some("u".into()), credential: Some("c".into()) }
    }

    /// Hide my IP fails closed: relay only, and no call at all without a relay
    /// (or when the server can't say), never a direct connection.
    #[test]
    fn hide_my_ip_never_connects_directly() {
        let with_relay = || Ok(vec![server("stun:stun.example:3478"), server("turn:turn.example:3478")]);
        let stun_only = || Ok(vec![server("stun:stun.example:3478")]);
        let failed = || Err("HTTP 503".to_string());
        assert_eq!(relay_ice(with_relay(), true).1, None);
        assert_eq!(relay_ice(with_relay(), true).0.len(), 2);
        let (none, refused) = relay_ice(stun_only(), true);
        assert!(none.is_empty() && refused == Some(NoRelay::None));
        assert_eq!(relay_ice(Ok(vec![]), true).1, Some(NoRelay::None));
        let (none, refused) = relay_ice(failed(), true);
        assert!(none.is_empty() && refused == Some(NoRelay::Unreachable));
        // Off: whatever there is, or the public STUN server.
        assert_eq!(relay_ice(stun_only(), false).1, None);
        let (fallback, refused) = relay_ice(failed(), false);
        assert!(refused.is_none() && !fallback.is_empty() && !crate::http::has_relay(&fallback));
        assert!(NoRelay::None.words().contains("Settings › Voice") && NoRelay::Unreachable.words().contains("Settings › Voice"));
    }

    fn asking(list: &[Option<&str>]) -> VoiceAsks {
        VoiceAsks(list.iter().map(|to| to.map(str::to_owned)).collect())
    }

    fn coming<'a>(asks: &'a VoiceAsks, place: Option<&'a str>) -> Vec<Option<&'a str>> {
        asks.coming(place).into_iter().map(|(to, _)| to).collect()
    }

    /// The same examples as the web's (test/voice.test.mjs).
    #[test]
    fn a_switch_is_answered_out_then_in_and_what_changes_nothing_not_at_all() {
        let (lounge, den) = (Some("lounge"), Some("den"));
        assert_eq!(coming(&asking(&[lounge]), None), [lounge]);
        assert_eq!(coming(&asking(&[den]), lounge), [None, den]);
        assert_eq!(coming(&asking(&[den, lounge]), lounge), [None, den, None, lounge]);
        assert_eq!(coming(&asking(&[lounge, None, lounge]), None), [lounge, None, lounge]);
        assert!(coming(&asking(&[lounge]), lounge).is_empty());
        assert!(coming(&asking(&[None]), None).is_empty());
        assert_eq!(asking(&[den, None]).last(lounge), None);
        assert_eq!(asking(&[lounge]).last(lounge).as_deref(), lounge);
    }

    #[test]
    fn a_refused_join_takes_only_its_own_answers_with_it() {
        let (lounge, den, attic) = (Some("lounge"), Some("den"), Some("attic"));
        let exists = |c: &str| c != "attic"; // (archived a moment ago)
        // In Lounge: the attic, and straight back. It never left Lounge, so there's nothing more to come.
        let mut back = asking(&[attic, lounge]);
        assert_eq!(back.refused(lounge, "no_channel", exists).as_deref(), attic);
        assert!(coming(&back, lounge).is_empty());
        // Out of voice: the attic, then the den. The den's answer is still to come.
        let mut later = asking(&[attic, den]);
        assert_eq!(later.refused(None, "no_channel", exists).as_deref(), attic);
        assert_eq!(coming(&later, None), [den]);
        // A join that was going to be silent can be refused too: it isn't the den's.
        let mut silent = asking(&[attic, den]);
        assert_eq!(silent.refused(attic, "no_channel", exists).as_deref(), attic);
        assert_eq!(coming(&silent, None), [den]);
        // One that's settled already.
        assert_eq!(asking(&[den]).refused(None, "no_channel", exists), None);
        // Anything else that went wrong there: the first join with an answer to come.
        let mut half = asking(&[lounge, None, den, lounge]);
        assert_eq!(half.refused(lounge, "internal", exists).as_deref(), den);
        assert_eq!(coming(&half, lounge), [None, lounge]);
        assert_eq!(VoiceAsks::default().refused(None, "internal", exists), None);
    }
}
