//! The whole core against a small server in this process (tests), mostly what
//! you write, draw or save as the connection goes. A frame the test reads and
//! never answers is one the server never got: a connection that had died
//! without a word.

use super::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as Frame;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

const ME: &str = "u_me";
const SOON: Duration = Duration::from_secs(10);

struct App {
    shared: Arc<Shared>,
    cmd: mpsc::UnboundedSender<Cmd>,
    listener: TcpListener,
}

/// One connection of the app's, seen from the server.
struct Conn {
    ws: WebSocketStream<TcpStream>,
}

impl App {
    /// The app, signed in as Ada, on its way to this server.
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dir = std::env::temp_dir().join(format!("yap-server-tests-{}-{}", std::process::id(), crate::config::random_u32()));
        // (Tests never make a sound or show a notification.)
        let quiet = Config { sounds: false, notifications: false, ..Default::default() };
        let config = Config { server: format!("http://{}", listener.local_addr().unwrap()), key: "k".into(), name: "Ada".into(), uid: ME.into(), channel: "general".into(), ..quiet };
        let shared = Shared::new(config, dir.join("config.json"), Arc::new(|| {}));
        *shared.audio_override.lock() = Some((String::new(), None));
        shared.model.lock().token = Some("t".into());
        let cmd = start(shared.clone(), None);
        Self { shared, cmd, listener }
    }

    /// The app connects (again): it says hello and gets `ready`.
    async fn connected(&self) -> Conn {
        let conn = tokio::time::timeout(SOON, async {
            loop {
                let (tcp, _) = self.listener.accept().await.unwrap();
                #[allow(clippy::result_large_err)]
                let yap = |_: &Request, mut r: Response| {
                    r.headers_mut().insert("Sec-WebSocket-Protocol", "yap".parse().unwrap());
                    Ok(r)
                };
                // (It also asks for /api/config over plain HTTP: not a socket.)
                let Ok(ws) = tokio_tungstenite::accept_hdr_async(tcp, yap).await else { continue };
                let mut conn = Conn { ws };
                conn.next("hello").await;
                let channel = |id: &str, kind: &str| json!({ "id": id, "name": id, "kind": kind, "position": 0, "lastMessageAt": 1 });
                conn.send(json!({
                    "t": "ready", "v": 1, "sid": format!("s{}", crate::config::random_u32()), "uid": ME, "uploadToken": "ut",
                    "channels": [channel("general", "text"), channel("other", "text"), channel(&format!("p_{ME}"), "personal")],
                    "users": [{ "id": ME, "name": "Ada", "color": "#3e63dd" }, { "id": "u_ben", "name": "Ben", "color": "#e5484d" }],
                    "sessions": [], "emojis": [],
                }))
                .await;
                return conn;
            }
        })
        .await
        .expect("the app connects");
        self.until("online", |m| m.status == Status::Online).await;
        conn
    }

    fn does(&self, cmd: Cmd) {
        self.cmd.send(cmd).unwrap();
    }

    /// Wait until the app shows this.
    async fn until(&self, what: &str, f: impl Fn(&Model) -> bool) {
        for _ in 0..200 {
            if f(&self.shared.model.lock()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("never: {what}");
    }

    async fn offline(&self) {
        self.until("offline", |m| m.status == Status::Offline).await;
    }
}

impl Conn {
    async fn send(&mut self, v: Value) {
        self.ws.send(Frame::Text(v.to_string().into())).await.unwrap();
    }

    /// The app's next frame of this kind (others are skipped).
    async fn next(&mut self, t: &str) -> Value {
        self.next_but(t, "").await
    }

    /// The same, and none of kind `not` before it.
    async fn next_but(&mut self, t: &str, not: &str) -> Value {
        tokio::time::timeout(SOON, async {
            loop {
                let Some(Ok(Frame::Text(text))) = self.ws.next().await else { panic!("the connection ended, waiting for {t}") };
                let Ok(v) = serde_json::from_str::<Value>(text.as_str()) else { continue };
                if v["t"] == t {
                    return v;
                }
                assert_ne!(v["t"], not, "{v}");
            }
        })
        .await
        .unwrap_or_else(|_| panic!("the app never sent {t}"))
    }
}

fn said(id: &str, body: &str, ts: i64) -> Value {
    json!({ "t": "message", "message": { "id": id, "channelId": "general", "uid": "u_ben", "body": body, "ts": ts } })
}

#[tokio::test]
async fn a_mention_behind_draw_or_a_screen_waits_for_you() {
    let app = App::start().await;
    let mut server = app.connected().await;
    let mentions = |m: &Model| m.mentions.get("general").copied().unwrap_or(0);
    let unread = |m: &Model| m.is_unread(m.channel("general").unwrap());
    // Looking at the chat: read as it arrives.
    server.send(said("m1", "@Ada hi", 10)).await;
    app.until("the first one, read", |m| m.config.last_read.get("general") == Some(&10)).await;
    assert_eq!(mentions(&app.shared.model.lock()), 0);

    app.does(Cmd::SetView(Some(View::Draw)));
    server.next("draw.state").await;
    server.send(said("m2", "@Ada while you draw", 20)).await;
    app.until("the badge", |m| mentions(m) == 1 && unread(m)).await;
    // Back to the chat: "New since …" marks it, and it's read.
    app.does(Cmd::SetView(None));
    assert_eq!(server.next("unread.counts").await["since"]["general"], 10);
    app.until("read on coming back", |m| mentions(m) == 0 && !unread(m) && m.read_marks.get("general") == Some(&10)).await;

    // The next time, the line moves to what came that time…
    app.does(Cmd::SetView(Some(View::Draw)));
    server.next("draw.state").await;
    server.send(said("m3", "@Ada and again", 30)).await;
    app.until("the badge, a second time", |m| mentions(m) == 1 && unread(m)).await;
    app.does(Cmd::SetView(None));
    assert_eq!(server.next("unread.counts").await["since"]["general"], 20);
    app.until("the line moved", |m| mentions(m) == 0 && !unread(m) && m.read_marks.get("general") == Some(&20)).await;
    // …also when it's the channel you click…
    app.does(Cmd::SetView(Some(View::Draw)));
    server.next("draw.state").await;
    server.send(said("m4", "@Ada a third time", 40)).await;
    app.until("the badge, a third time", |m| mentions(m) == 1 && unread(m)).await;
    app.does(Cmd::OpenChannel("general".into()));
    assert_eq!(server.next("unread.counts").await["since"]["general"], 30);
    app.until("the line moved again", |m| mentions(m) == 0 && !unread(m) && m.read_marks.get("general") == Some(&30)).await;
    // …and it stays when nothing came.
    app.does(Cmd::SetView(Some(View::Draw)));
    server.next("draw.state").await;
    app.until("Draw has the chat's place", |m| !m.chat_showing()).await;
    tokio::time::sleep(Duration::from_millis(250)).await; // (longer than a tick)
    app.does(Cmd::OpenChannel("general".into()));
    app.until("the chat again", Model::chat_showing).await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    app.does(Cmd::OpenChannel("general".into())); // (a second click on it)
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(app.shared.model.lock().read_marks.get("general"), Some(&30));

    // A screen you're watching has the chat's place too, until it's popped out (or ends).
    app.shared.model.lock().screen.watching = Some(Watching { sid: "s_ben".into(), uid: "u_ben".into(), ended: None });
    server.send(said("m5", "@Ada look at this", 50)).await;
    app.until("the badge again", |m| mentions(m) == 1 && unread(m)).await;
    app.shared.model.lock().screen.popped = true;
    app.until("read beside the popped-out screen", |m| mentions(m) == 0 && !unread(m) && m.config.last_read.get("general") == Some(&50) && m.read_marks.get("general") == Some(&40)).await;
    app.does(Cmd::Quit);
}

#[tokio::test]
async fn save_to_personal_goes_again_after_a_dropped_connection() {
    let app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::SaveToPersonal { id: "lost".into(), comment: String::new() });
    let lost = server.next("send").await;
    assert_eq!((&lost["channelId"], &lost["replyTo"]), (&json!(format!("p_{ME}")), &json!("lost")));
    drop(server);
    app.offline().await;
    app.does(Cmd::SaveToPersonal { id: "offline".into(), comment: String::new() });
    app.until("\"Saved\", twice", |m| m.toasts.iter().filter(|(t, _)| t.starts_with("Saved to your Personal space.")).count() == 2).await;

    // The same sends again, same nonce: one the server did get is only answered.
    let mut server = app.connected().await;
    assert_eq!(server.next("send").await, lost);
    assert_eq!(server.next("send").await["replyTo"], "offline");
    app.does(Cmd::Quit);
}

/// The open channel's history: one message of ours.
fn history(body: &str, edited_at: Option<i64>) -> Value {
    json!({ "t": "history", "channelId": "general", "hasMore": false, "messages": [{ "id": "m", "channelId": "general", "uid": ME, "body": body, "ts": 5, "editedAt": edited_at }] })
}

fn edited(body: &str, at: i64) -> Value {
    json!({ "t": "edited", "id": "m", "channelId": "general", "body": body, "editedAt": at })
}

fn says(m: &Model) -> &str {
    m.history.get("general").and_then(|h| h.messages.first()).map_or("", |x| x.body.as_str())
}

#[tokio::test]
async fn an_edit_on_a_dead_connection_goes_again() {
    let app = App::start().await;
    let mut server = app.connected().await;
    server.next("history").await;
    server.send(history("meet at SIX", None)).await;
    app.until("the message", |m| says(m) == "meet at SIX").await;
    app.does(Cmd::Edit { id: "m".into(), body: "meet at SEVEN".into() });
    let first = server.next("edit").await;
    assert_eq!((&first["body"], &first["was"]), (&json!("meet at SEVEN"), &json!(0)));
    app.does(Cmd::Edit { id: "m".into(), body: "meet at EIGHT".into() });
    app.until("the second edit", |m| says(m) == "meet at EIGHT").await;
    drop(server);
    app.offline().await;

    let mut server = app.connected().await;
    server.next("history").await;
    server.send(history("meet at SIX", None)).await;
    assert_eq!(server.next("edit").await, first, "the one that was lost");
    app.until("still what you wrote", |m| says(m) == "meet at EIGHT").await;
    server.send(edited("meet at SEVEN", 50)).await;
    let second = server.next("edit").await;
    assert_eq!((&second["body"], &second["was"]), (&json!("meet at EIGHT"), &json!(50)));
    server.send(edited("meet at EIGHT", 60)).await;
    app.until("saved", |m| says(m) == "meet at EIGHT" && m.history["general"].messages[0].edited_at == Some(60)).await;

    // Changed on another device while this one was offline: that stays, and what you wrote is in the channel.
    app.does(Cmd::Edit { id: "m".into(), body: "meet at NINE".into() });
    server.next("edit").await;
    drop(server);
    app.offline().await;
    let mut server = app.connected().await;
    server.next("history").await;
    server.send(history("meet tomorrow", Some(70))).await;
    assert_eq!(server.next("edit").await["was"], 60);
    server.send(json!({ "t": "error", "code": "edited", "message": "No.", "re": "edit", "id": "m" })).await;
    app.until("the newer text", |m| says(m) == "meet tomorrow").await;
    let note = app.shared.model.lock().local_notes.last().cloned().unwrap();
    assert_eq!((note.bold.as_str(), note.text.as_str()), ("Your edit wasn't saved: the message was changed somewhere else meanwhile.", " You wrote: meet at NINE"));
    app.does(Cmd::Quit);
}

#[tokio::test]
async fn a_picture_whose_upload_fails_comes_back_with_its_caption_and_reply() {
    let app = App::start().await;
    let _server = app.connected().await;
    let picked = Arc::new(crate::picture::png_from_rgba(4, 4, vec![200; 64]).unwrap());
    let slot = Arc::new(Mutex::new(Some(crate::picture::prepare(&picked, true))));
    app.does(Cmd::SendStagedPicture { picked: picked.clone(), full: true, slot, caption: "look".into(), reply_to: Some("m".into()) });
    // The Wi-Fi goes during the upload.
    tokio::time::timeout(SOON, async {
        while app.shared.model.lock().picture_restore.is_empty() {
            if let Ok(tcp) = tokio::time::timeout(Duration::from_millis(25), app.listener.accept()).await {
                drop(tcp);
            }
        }
    })
    .await
    .expect("the picture back");
    let m = app.shared.model.lock();
    let back = &m.picture_restore[0];
    assert_eq!((back.channel.as_str(), back.full, back.reply_to.as_deref()), ("general", true, Some("m")));
    assert_eq!(back.picked, picked);
    assert_eq!(m.composer_restore, [("general".to_string(), "look".to_string())]);
    assert!(!m.sending_picture);
}

fn line(id: &str) -> crate::protocol::Stroke {
    crate::protocol::Stroke { id: id.into(), uid: ME.into(), c: "#000000".into(), w: 14.0, p: vec![1.0, 1.0, 9.0, 9.0], ..Default::default() }
}

fn page(strokes: &[&str]) -> Value {
    json!({ "t": "draw.state", "canvas": 1, "strokes": strokes.iter().map(|id| line(id)).collect::<Vec<_>>(), "gallery": [], "board": [] })
}

fn drawn(m: &Model) -> Vec<&str> {
    m.draw.strokes.iter().map(|s| s.id.as_str()).collect()
}

#[tokio::test]
async fn lines_drawn_as_the_connection_goes_are_still_there_after_it() {
    let app = App::start().await;
    let mut server = app.connected().await;
    app.does(Cmd::SetView(Some(View::Draw)));
    server.next("draw.state").await;
    server.send(page(&["ben's"])).await;
    app.until("the drawing", |m| m.draw.loaded).await;
    app.does(Cmd::DrawStroke(line("arrived"), Some(1)));
    app.does(Cmd::DrawStroke(line("lost"), Some(1)));
    server.next("draw.stroke").await;
    server.next("draw.stroke").await;
    drop(server);
    app.offline().await;
    app.does(Cmd::DrawStroke(line("offline"), Some(1)));
    app.does(Cmd::DrawStroke(line("undone"), Some(1)));
    app.does(Cmd::DrawUndo);
    app.until("the undo", |m| drawn(m) == ["ben's", "arrived", "lost", "offline"]).await;

    let mut server = app.connected().await;
    server.next("draw.state").await;
    server.send(page(&["ben's", "arrived"])).await;
    assert_eq!(server.next("draw.stroke").await["sk"], "lost");
    assert_eq!(server.next("draw.stroke").await["sk"], "offline");
    server.next_but("draw.state", "draw.stroke").await;
    app.until("nothing gone from the page", |m| drawn(m) == ["ben's", "arrived", "lost", "offline"]).await;
    // Meanwhile Ben had taken one of them off: the server doesn't put it back, so it goes here too.
    server.send(page(&["ben's", "arrived", "offline"])).await;
    app.until("the server's copy", |m| drawn(m) == ["ben's", "arrived", "offline"]).await;
    app.does(Cmd::Quit);
}
