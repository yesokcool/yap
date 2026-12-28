//! When a call is over here, and the microphone with it: the whole core in a
//! call (its mic is silence, never a device) against a small server in this
//! process.

use super::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as Frame;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};

const ME: &str = "u_me";
const BEN: &str = "s_ben";

struct App {
    shared: Arc<Shared>,
    cmd: mpsc::UnboundedSender<Cmd>,
    conns: mpsc::UnboundedReceiver<Conn>,
}

/// One connection of the app's, seen from the server.
struct Conn {
    ws: WebSocketStream<TcpStream>,
    sid: String,
}

/// Sockets go to the test; `/api/ice` says there are no ICE servers (nothing leaves this computer).
async fn serve(listener: TcpListener, conns: mpsc::UnboundedSender<Conn>) {
    while let Ok((mut tcp, _)) = listener.accept().await {
        let conns = conns.clone();
        tokio::spawn(async move {
            let mut head = [0u8; 16];
            let n = tcp.peek(&mut head).await.unwrap_or(0);
            if head[..n].starts_with(b"GET /ws") {
                #[allow(clippy::result_large_err)]
                let yap = |_: &Request, mut r: Response| {
                    r.headers_mut().insert("Sec-WebSocket-Protocol", "yap".parse().unwrap());
                    Ok(r)
                };
                if let Ok(ws) = tokio_tungstenite::accept_hdr_async(tcp, yap).await {
                    let _ = conns.send(Conn { ws, sid: format!("s{}", crate::config::random_u32()) });
                }
            } else {
                let body = r#"{"iceServers":[]}"#;
                let _ = tcp.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        });
    }
}

impl App {
    /// The app, signed in as Ada, in Lounge with Ben.
    async fn in_call() -> (Self, Conn) {
        let mut app = Self::start().await;
        let mut server = app.connected().await;
        app.does(Cmd::JoinVoice("lounge".into()));
        server.joined().await;
        app.until("in the call", |m| m.voice_channel.is_some()).await;
        assert!(app.mic_open());
        (app, server)
    }

    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dir = std::env::temp_dir().join(format!("yap-call-tests-{}-{}", std::process::id(), crate::config::random_u32()));
        // (Tests never make a sound or show a notification.)
        let quiet = Config { sounds: false, notifications: false, ..Default::default() };
        let config = Config { server: format!("http://{}", listener.local_addr().unwrap()), key: "k".into(), name: "Ada".into(), uid: ME.into(), channel: "general".into(), ..quiet };
        let shared = Shared::new(config, dir.join("config.json"), Arc::new(|| {}));
        *shared.audio_override.lock() = Some(("-".into(), None));
        shared.model.lock().token = Some("t".into());
        let (tx, conns) = mpsc::unbounded_channel();
        tokio::spawn(serve(listener, tx));
        let cmd = start(shared.clone(), None);
        Self { shared, cmd, conns }
    }

    /// The app connects (again) and says hello.
    async fn hello(&mut self) -> Conn {
        let mut conn = tokio::time::timeout(Duration::from_secs(15), self.conns.recv()).await.expect("the app connects").unwrap();
        conn.next("hello").await;
        conn
    }

    /// The same, and gets `ready`.
    async fn connected(&mut self) -> Conn {
        let mut conn = self.hello().await;
        self.ready(&mut conn, true, true).await;
        conn
    }

    /// `ben`: he's a member; `here`: and in Lounge.
    async fn ready(&self, conn: &mut Conn, ben: bool, here: bool) {
        self.ready_with(conn, ben, here, &["lounge", "den"]).await;
    }

    /// `rooms`: the voice channels there are.
    async fn ready_with(&self, conn: &mut Conn, ben: bool, here: bool, rooms: &[&str]) {
        let mut users = vec![json!({ "id": ME, "name": "Ada", "color": "#3e63dd" })];
        let mut sessions = vec![json!({ "sid": conn.sid, "uid": ME })];
        if ben {
            users.push(json!({ "id": "u_ben", "name": "Ben", "color": "#e5484d" }));
        }
        if here {
            sessions.push(json!({ "sid": BEN, "uid": "u_ben", "voice": { "channelId": "lounge", "resume": true } }));
        }
        let channel = |id: &str, kind: &str| json!({ "id": id, "name": id, "kind": kind, "position": 0 });
        let channels: Vec<Value> = std::iter::once(channel("general", "text")).chain(rooms.iter().map(|id| channel(id, "voice"))).collect();
        conn.send(json!({
            "t": "ready", "v": 1, "sid": conn.sid, "uid": ME, "resumeKey": format!("key of {}", conn.sid),
            "channels": channels,
            "users": users, "sessions": sessions, "emojis": [],
        }))
        .await;
        self.until("online", |m| m.status == Status::Online).await;
    }

    fn does(&self, cmd: Cmd) {
        self.cmd.send(cmd).unwrap();
    }

    async fn until(&self, what: &str, f: impl Fn(&Model) -> bool) {
        for _ in 0..80 {
            if f(&self.shared.model.lock()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("never: {what}");
    }

    fn mic_open(&self) -> bool {
        self.shared.audio.input_running()
    }

    fn connections(&self) -> usize {
        self.shared.voice_peers.lock().len()
    }

    /// Out of the call at once, the mic closed, and it stays that way.
    async fn out_of_the_call(&self) {
        for _ in 0..2 {
            self.until("out of the call", |m| m.voice_wanted.is_none() && m.voice_channel.is_none()).await;
            for _ in 0..12 {
                if !self.mic_open() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            assert!(!self.mic_open(), "the mic is still open");
            assert_eq!(self.connections(), 0);
            tokio::time::sleep(Duration::from_millis(700)).await;
        }
    }

    /// The call a restart (or the bar over the chat) would offer again.
    fn last_call(&self) -> Option<crate::config::LastCall> {
        self.shared.model.lock().config.last_call.clone()
    }
}

impl Conn {
    async fn send(&mut self, v: Value) {
        self.ws.send(Frame::Text(v.to_string().into())).await.unwrap();
    }

    /// The app's next frame of this kind (others are skipped).
    async fn next(&mut self, t: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let Some(Ok(Frame::Text(text))) = self.ws.next().await else { panic!("the connection ended, waiting for {t}") };
                match serde_json::from_str::<Value>(text.as_str()) {
                    Ok(v) if v["t"] == t => return v,
                    _ => {}
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("the app never sent {t}"))
    }

    /// The app asks to join, and it's in.
    async fn joined(&mut self) -> Value {
        let join = self.next("voice.join").await;
        let mut echo = json!({ "t": "voice", "sid": self.sid, "channelId": join["channelId"], "resume": true });
        if join["prev"].is_string() {
            echo["prev"] = join["prev"].clone();
        }
        self.send(echo).await;
        join
    }

    /// The server's word about the app's own place in voice.
    async fn place(&mut self, channel: Option<&str>) {
        self.send(json!({ "t": "voice", "sid": self.sid, "channelId": channel, "resume": true })).await;
    }

    async fn error(&mut self, code: &str, re: Option<&str>) {
        self.send(json!({ "t": "error", "code": code, "message": "No.", "re": re })).await;
    }

    /// This channel was archived just before the app's join of it got here.
    async fn gone(&mut self, channel: &str) {
        self.send(json!({ "t": "channel.archived", "channelId": channel })).await;
        self.error("no_channel", Some("voice.join")).await;
    }

    async fn close(mut self, code: u16, reason: &str) {
        let _ = self.ws.close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() })).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn banned_in_a_call_you_are_out_of_it_at_once() {
    let (app, mut server) = App::in_call().await;
    app.until("the call noted", |m| m.config.last_call.is_some()).await;
    server.error("banned", None).await;
    server.close(4003, "banned").await;
    app.out_of_the_call().await;
    assert_eq!(app.shared.model.lock().status, Status::Removed);
    assert_eq!(app.last_call(), None, "nothing to rejoin, after a restart either");
}

#[tokio::test(flavor = "multi_thread")]
async fn banned_while_reconnecting_the_call_ends_on_hearing_of_it() {
    let (mut app, server) = App::in_call().await;
    drop(server);
    let mut server = app.hello().await;
    assert!(app.mic_open() && app.shared.model.lock().resuming, "a dropped connection: the call is kept");
    server.error("banned", None).await;
    app.out_of_the_call().await;
    assert_eq!(app.last_call(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn signed_out_in_a_call_you_are_out_of_it_at_once() {
    for (code, reason) in [(4001, "signed out"), (4003, "wrong invite key")] {
        let (app, server) = App::in_call().await;
        server.close(code, reason).await;
        app.out_of_the_call().await;
        assert_eq!(app.last_call(), None, "{reason}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn signed_out_while_reconnecting_the_call_ends_on_hearing_of_it() {
    let (mut app, server) = App::in_call().await;
    drop(server);
    let mut server = app.hello().await;
    server.error("bad_token", Some("hello")).await;
    app.out_of_the_call().await;
    assert_eq!(app.shared.model.lock().status, Status::SignIn);
    assert_eq!(app.last_call(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn someone_banned_while_reconnecting_is_let_go() {
    let (app, mut server) = App::in_call().await;
    server.send(json!({ "t": "voice", "sid": BEN, "channelId": null, "lost": true })).await;
    app.until("Ben kept", |m| m.ghosts.contains_key(BEN)).await;
    // Anything else about him changes nothing.
    server.send(json!({ "t": "user", "user": { "id": "u_ben", "name": "Benny", "color": "#e5484d" } })).await;
    app.until("his new name", |m| m.user_name("u_ben") == "Benny").await;
    assert_eq!(app.connections(), 1);
    server.send(json!({ "t": "user", "user": { "id": "u_ben", "name": "Benny", "color": "#e5484d", "role": "banned" } })).await;
    app.until("the ban", |m| m.users.get("u_ben").is_some_and(|u| !u.is_member())).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(app.shared.model.lock().ghosts.is_empty());
    assert_eq!(app.connections(), 0);
    assert!(app.mic_open(), "we're still in the call");
}

#[tokio::test(flavor = "multi_thread")]
async fn someone_banned_while_you_were_reconnecting_is_let_go() {
    for member in [true, false] {
        let (mut app, server) = App::in_call().await;
        drop(server);
        let mut server = app.hello().await;
        assert_eq!(app.connections(), 1);
        // He isn't back either: he may be reconnecting too, unless he's no member any more.
        app.ready(&mut server, member, false).await;
        server.joined().await;
        app.until("back in it", |m| m.voice_channel.is_some()).await;
        assert_eq!(app.shared.model.lock().ghosts.contains_key(BEN), member);
        assert_eq!(app.connections(), member as usize);
    }
}

/// Hide my IP is on and this server has no voice relay: no joining, and no staying in the call either.
#[tokio::test(flavor = "multi_thread")]
async fn a_join_that_hide_my_ip_refuses_ends_the_call_you_were_in() {
    let hide_my_ip = |app: &App| app.shared.model.lock().config.relay_only = true;
    // Coming back after a dropped connection.
    let (mut app, server) = App::in_call().await;
    hide_my_ip(&app);
    drop(server);
    let mut server = app.connected().await;
    app.out_of_the_call().await;
    server.next("voice.leave").await;
    // Moving to another channel.
    let (app, mut server) = App::in_call().await;
    hide_my_ip(&app);
    app.does(Cmd::JoinVoice("den".into()));
    app.out_of_the_call().await;
    server.next("voice.leave").await;
}

/// The devices are looked at in the background: one that moved may come up after the call.
#[tokio::test(flavor = "multi_thread")]
async fn a_late_device_change_never_opens_the_mic_after_the_call() {
    let (app, mut server) = App::in_call().await;
    app.does(Cmd::AudioRestart { input: true, output: true });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(app.mic_open(), "in the call: reopened");
    server.error("banned", None).await;
    app.out_of_the_call().await;
    app.does(Cmd::AudioRestart { input: true, output: true });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!app.mic_open());
}

/// (Nobody watches, so nothing is captured or encoded.)
#[tokio::test(flavor = "multi_thread")]
async fn a_screen_share_stops_with_the_call() {
    for how in ["banned", "asleep", "signing out"] {
        let (app, mut server) = App::in_call().await;
        let source = crate::screen::capture::Source { id: "none".into(), name: "Nothing".into(), kind: crate::screen::capture::SourceKind::Screen };
        app.does(Cmd::ShareScreen { source, quality: crate::screen::Quality::Smooth, sound: false });
        app.until("sharing", |m| m.screen.sharing.is_some()).await;
        match how {
            "banned" => server.error("banned", None).await,
            "asleep" => app.sleeps(MIN * 5),
            _ => app.does(Cmd::SignOut),
        }
        app.out_of_the_call().await;
        assert!(!app.shared.screen.share.sharing() && app.shared.model.lock().screen.sharing.is_none(), "{how}");
    }
}

/// Leave clicked while the join was still on its way: the server's answer to
/// the join comes after it, and its answer to the leave may never come (the
/// connection drops right then).
#[tokio::test(flavor = "multi_thread")]
async fn leaving_right_after_join_never_leaves_the_mic_open() {
    let mut app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::JoinVoice("lounge".into()));
    app.does(Cmd::LeaveVoice);
    server.joined().await;
    server.next("voice.leave").await;
    drop(server);
    let mut server = app.connected().await;
    app.out_of_the_call().await;
    // Join, Leave, Join: in the call, with the mic open.
    app.does(Cmd::JoinVoice("lounge".into()));
    app.does(Cmd::LeaveVoice);
    app.does(Cmd::JoinVoice("lounge".into()));
    server.joined().await;
    server.next("voice.leave").await;
    server.send(json!({ "t": "voice", "sid": server.sid, "channelId": null })).await;
    server.joined().await;
    app.until("in the call", |m| m.voice_channel.is_some()).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(app.mic_open() && app.shared.model.lock().voice_channel.is_some());
}

/// Join Lounge, Leave, Join Den, all before the server's first answer: that one is about Lounge.
#[tokio::test(flavor = "multi_thread")]
async fn a_late_answer_never_puts_you_in_the_channel_you_left() {
    let mut app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::JoinVoice("lounge".into()));
    app.does(Cmd::LeaveVoice);
    app.does(Cmd::JoinVoice("den".into()));
    server.joined().await;
    server.next("voice.leave").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(app.shared.model.lock().voice_wanted.as_deref(), Some("den"));
    assert_eq!(app.connections(), 0, "nobody in Lounge hears you");
    server.send(json!({ "t": "voice", "sid": server.sid, "channelId": null })).await;
    server.joined().await;
    app.until("in Den", |m| m.voice_channel.as_deref() == Some("den")).await;
    assert!(app.mic_open());
}

/// In Lounge, sharing: Den clicked by mistake and straight back, before the server's first answer.
/// (Nobody watches, so nothing is captured or encoded.)
#[tokio::test(flavor = "multi_thread")]
async fn another_channel_and_straight_back_is_not_being_taken_out() {
    let (app, mut server) = App::in_call().await;
    let source = crate::screen::capture::Source { id: "none".into(), name: "Nothing".into(), kind: crate::screen::capture::SourceKind::Screen };
    app.does(Cmd::ShareScreen { source, quality: crate::screen::Quality::Smooth, sound: false });
    app.until("sharing", |m| m.screen.sharing.is_some()).await;
    app.does(Cmd::JoinVoice("den".into()));
    app.does(Cmd::JoinVoice("lounge".into()));
    for channel in ["den", "lounge"] {
        assert_eq!(server.next("voice.join").await["channelId"], channel);
    }
    for place in [None, Some("den"), None] {
        server.place(place).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let m = app.shared.model.lock();
        assert_eq!((m.voice_wanted.as_deref(), m.voice_channel.as_deref()), (Some("lounge"), None), "after {place:?}");
        drop(m);
        assert_eq!(app.connections(), 0);
    }
    server.place(Some("lounge")).await;
    app.until("back in Lounge", |m| m.voice_channel.as_deref() == Some("lounge")).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(app.mic_open() && app.shared.screen.share.sharing());
    assert_eq!(app.connections(), 1);
    // The channel archived (nothing we asked for): out of it.
    server.place(None).await;
    tokio::time::sleep(Duration::from_millis(500)).await; // (the leave chime's time)
    app.out_of_the_call().await;
    assert!(!app.shared.screen.share.sharing());
}

/// The channel archived while the connection was down: the call and the screen share are over.
#[tokio::test(flavor = "multi_thread")]
async fn the_channel_gone_while_reconnecting_ends_the_call_and_the_share() {
    let (mut app, server) = App::in_call().await;
    let source = crate::screen::capture::Source { id: "none".into(), name: "Nothing".into(), kind: crate::screen::capture::SourceKind::Screen };
    app.does(Cmd::ShareScreen { source, quality: crate::screen::Quality::Smooth, sound: false });
    app.until("sharing", |m| m.screen.sharing.is_some()).await;
    drop(server);
    let mut server = app.hello().await;
    app.ready_with(&mut server, true, false, &["den"]).await;
    app.out_of_the_call().await;
    assert!(!app.shared.screen.share.sharing() && app.shared.model.lock().screen.sharing.is_none());
    assert!(app.shared.model.lock().ghosts.is_empty(), "nobody is kept as reconnecting");
}

/// Join, Leave, Join, all before the server's first answer, and its last one much later.
#[tokio::test(flavor = "multi_thread")]
async fn join_leave_join_on_a_slow_connection_keeps_the_mic_open() {
    let mut app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::JoinVoice("lounge".into()));
    app.does(Cmd::LeaveVoice);
    app.does(Cmd::JoinVoice("lounge".into()));
    for t in ["voice.join", "voice.leave", "voice.join"] {
        server.next(t).await;
    }
    for place in [Some("lounge"), None] {
        server.place(place).await;
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(app.mic_open() && app.shared.model.lock().voice_channel.is_none(), "after {place:?}");
    }
    server.place(Some("lounge")).await;
    app.until("in the call", |m| m.voice_channel.is_some()).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(app.mic_open());
    assert_eq!(app.connections(), 1);
}

/// Refused joins get an error and no other answer: the next one still counts.
#[tokio::test(flavor = "multi_thread")]
async fn after_a_refused_join_the_next_one_works() {
    let mut app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::JoinVoice("lounge".into()));
    server.next("voice.join").await;
    server.error("internal", Some("voice.join")).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    app.does(Cmd::LeaveVoice);
    app.does(Cmd::JoinVoice("lounge".into()));
    server.joined().await;
    app.until("in the call", |m| m.voice_channel.is_some()).await;
}

/// On the way into Lounge, then a channel Hide my IP can't join: not in Lounge after all, for the server either.
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_second_click_takes_the_first_join_back() {
    let mut app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::JoinVoice("lounge".into()));
    server.next("voice.join").await;
    app.shared.model.lock().config.relay_only = true;
    app.does(Cmd::JoinVoice("den".into()));
    server.next("voice.leave").await;
    server.place(Some("lounge")).await;
    server.place(None).await;
    app.out_of_the_call().await;
}

/// A channel archived a moment ago: the server refuses the join, and leaves us where we were.
#[tokio::test(flavor = "multi_thread")]
async fn a_channel_that_is_gone_puts_you_back_where_the_server_has_you() {
    for clicks in [vec!["den"], vec!["den", "lounge"]] {
        let (app, mut server) = App::in_call().await;
        for channel in &clicks {
            app.does(Cmd::JoinVoice(channel.to_string()));
            server.next("voice.join").await;
        }
        server.gone("den").await;
        app.until("back in Lounge", |m| m.voice_wanted.as_deref() == Some("lounge")).await;
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert_eq!(app.shared.model.lock().voice_channel.as_deref(), Some("lounge"), "{clicks:?}");
        assert!(app.mic_open());
        assert_eq!(app.connections(), 1, "still with Ben");
    }
    // Out of voice, then Lounge: that answer is still to come.
    let mut app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::JoinVoice("den".into()));
    app.does(Cmd::JoinVoice("lounge".into()));
    server.next("voice.join").await;
    server.gone("den").await;
    server.joined().await;
    app.until("in Lounge", |m| m.voice_channel.as_deref() == Some("lounge")).await;
    assert!(app.mic_open());
}

/// The same with nowhere to go back to: out of voice, instead of "Connecting…" with the mic open.
#[tokio::test(flavor = "multi_thread")]
async fn a_channel_that_is_gone_ends_the_call_when_there_was_none_before() {
    let mut app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::JoinVoice("den".into()));
    server.next("voice.join").await;
    app.until("the mic", |m| m.mic_ok).await;
    server.gone("den").await;
    app.out_of_the_call().await;
    server.next("voice.leave").await;
    // And any other channel works.
    app.does(Cmd::JoinVoice("lounge".into()));
    server.joined().await;
    app.until("in Lounge", |m| m.voice_channel.as_deref() == Some("lounge")).await;
    assert!(app.mic_open());
}

/// A refused join, and the answers to the clicks after it: none of those is the server taking you out.
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_join_leaves_the_later_clicks_their_answers() {
    let (app, mut server) = App::in_call().await;
    for channel in ["attic", "den", "lounge"] {
        app.does(Cmd::JoinVoice(channel.into()));
        assert_eq!(server.next("voice.join").await["channelId"], channel);
    }
    server.error("no_channel", Some("voice.join")).await; // (the attic was archived before we ever saw it)
    for place in [None, Some("den"), None] {
        server.place(place).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(app.mic_open() && app.shared.model.lock().voice_wanted.as_deref() == Some("lounge"), "after {place:?}");
    }
    server.place(Some("lounge")).await;
    app.until("back in Lounge", |m| m.voice_channel.as_deref() == Some("lounge")).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(app.mic_open());
    assert_eq!(app.connections(), 1);
}

/// Muted between the click and the server's answer: the join had already said you weren't.
#[tokio::test(flavor = "multi_thread")]
async fn muted_while_connecting_the_others_hear_of_it() {
    let mut app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::JoinVoice("lounge".into()));
    assert_eq!(server.next("voice.join").await["muted"], false);
    app.does(Cmd::ToggleMute);
    app.until("muted", |m| m.config.muted).await;
    server.place(Some("lounge")).await;
    assert_eq!(server.next("voice.state").await["muted"], true);
}

const MIN: Duration = Duration::from_secs(60);

impl App {
    /// The clock on the wall moves on with nothing running meanwhile: what the app sees of a sleep.
    fn sleeps(&self, d: Duration) {
        self.shared.heard.sleep(d);
    }

    fn away_from_lounge(&self) -> bool {
        self.last_call().is_some_and(|c| c.away && c.channel == "lounge" && c.offer(&self.shared.model.lock().config.server, now_ms()))
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn asleep_for_five_minutes_in_a_call_you_are_asked_before_going_back_in() {
    let (mut app, mut server) = App::in_call().await;
    // Under 5 minutes, and then in touch again: nothing changes.
    app.sleeps(MIN * 9 / 2);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(app.mic_open() && app.shared.model.lock().voice_channel.is_some());
    server.ws.send(Frame::Text("pong".into())).await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    app.sleeps(MIN);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(app.mic_open(), "heard in between: a minute, not five and a half");

    // The connection outlived a longer one, and the first thing the server says doesn't hide it.
    app.sleeps(MIN * 5);
    server.ws.send(Frame::Text("pong".into())).await.unwrap();
    app.out_of_the_call().await;
    server.next("voice.leave").await;
    server.place(None).await;
    assert!(app.away_from_lounge());

    // The usual one: the connection died too. Not back in by itself, however much later.
    app.does(Cmd::JoinVoice("lounge".into()));
    assert_eq!(server.joined().await["prev"], Value::Null);
    app.until("the call noted", |m| m.config.last_call.as_ref().is_some_and(|c| !c.away)).await;
    app.sleeps(MIN * 180);
    drop(server);
    let mut server = app.connected().await;
    app.out_of_the_call().await;
    assert!(app.away_from_lounge());
    app.sleeps(MIN * 600);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(app.away_from_lounge(), "still offered in the morning");

    // Joining a voice channel answers it; leaving that one yourself leaves nothing to offer.
    app.does(Cmd::JoinVoice("lounge".into()));
    server.joined().await;
    app.until("the call noted", |m| m.config.last_call.as_ref().is_some_and(|c| !c.away)).await;
    app.does(Cmd::LeaveVoice);
    tokio::time::sleep(Duration::from_millis(500)).await; // (the leave chime's time)
    app.out_of_the_call().await;
    assert_eq!(app.last_call(), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_connection_the_mic_closes_when_the_five_minutes_are_up() {
    let (mut app, server) = App::in_call().await;
    let before = server.sid.clone();
    drop(server);
    app.until("offline", |m| m.status != Status::Online).await;
    app.sleeps(MIN * 9 / 2);
    let mut server = app.connected().await;
    assert_eq!(server.joined().await["prev"], before, "under 5 minutes: the same call goes on");
    app.until("back in it", |m| m.voice_channel.is_some()).await;
    assert!(app.mic_open());

    drop(server);
    app.until("offline", |m| m.status != Status::Online).await;
    app.sleeps(MIN * 5);
    // (It keeps asking for a connection, and gets no answer.)
    app.out_of_the_call().await;
    assert!(app.away_from_lounge());
    app.connected().await;
    app.out_of_the_call().await;
    assert!(app.away_from_lounge());
}

/// Awake after a long sleep with nothing from the server yet (the connection may be long dead).
#[tokio::test(flavor = "multi_thread")]
async fn after_a_long_sleep_the_app_notices_by_itself() {
    let (app, _silent) = App::in_call().await;
    app.sleeps(MIN * 5);
    app.out_of_the_call().await;
    assert!(app.away_from_lounge());
}

/// Banned or signed out during the sleep: nothing to go back to, for the next person who signs in here either.
#[tokio::test(flavor = "multi_thread")]
async fn signed_out_during_a_long_sleep_nothing_is_offered() {
    for (code, re) in [("bad_token", Some("hello")), ("banned", None)] {
        let (mut app, server) = App::in_call().await;
        app.sleeps(MIN * 300);
        drop(server);
        let mut server = app.hello().await;
        assert!(app.away_from_lounge());
        server.error(code, re).await;
        app.out_of_the_call().await;
        assert_eq!(app.last_call(), None, "{code}");
    }
}
