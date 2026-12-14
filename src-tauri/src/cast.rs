//! Casting through Stremio's streaming server: it finds the TVs and converts the video for them.
//! While casting, the player's own controls work the TV, and the TV's position counts as the player's.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};

use crate::http;
use crate::mpv::PlayerEvent;
use crate::player_tools::PlayingSource;
use crate::stremio::server;

/// The server opens the video before it answers.
const LOAD_TIMEOUT: Duration = Duration::from_secs(40);
const TIMEOUT: Duration = Duration::from_secs(6);
const POLL: Duration = Duration::from_secs(1);
/// Dragging along the seek bar asks for many places: only the last one is sent.
const SEEK_REST: Duration = Duration::from_millis(400);
/// After a load or seek the TV reports old positions for a while.
const SETTLE: Duration = Duration::from_secs(7);
const LOST_AFTER: u32 = 10;
const NOT_STARTED_AFTER: Duration = Duration::from_secs(90);

const PLAYING: i64 = 3;
const PAUSED: i64 = 4;
const FAILED: i64 = 7;

/// Casts whose TV hasn't been told to stop yet.
static RUNNING: AtomicUsize = AtomicUsize::new(0);
static NEXT_ID: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CastDevice {
    pub(crate) id: String,
    pub(crate) name: String,
}

pub(crate) enum Action {
    Toggle,
    SeekBy(f64),
    SeekTo(f64),
    Volume(f64),
}

pub(crate) struct Video {
    pub(crate) source: String,
    pub(crate) start_s: f64,
}

pub(crate) enum End {
    /// The video played to its end.
    Finished,
    /// Someone stopped it on the TV.
    Stopped,
    Failed(String),
}

pub(crate) struct Cast {
    pub(crate) id: u64,
    pub(crate) device: CastDevice,
    actions: Sender<Action>,
    position: Arc<AtomicU64>,
    stopped: Receiver<()>,
}

impl Cast {
    /// False when the cast has already ended on the TV.
    pub(crate) fn send(&self, action: Action) -> bool {
        self.actions.send(action).is_ok()
    }

    pub(crate) fn position(&self) -> u64 {
        self.position.load(Ordering::Acquire)
    }

    /// Dropping a cast stops the TV soon; this also waits for it.
    fn stop_and_wait(self) {
        drop(self.actions);
        let _ = self.stopped.recv();
    }
}

/// Before the app ends: the TV must get its stop, also when it is still opening the video.
pub(crate) fn wait_until_stopped() {
    let start = Instant::now();
    while RUNNING.load(Ordering::Acquire) > 0 && start.elapsed() < LOAD_TIMEOUT + TIMEOUT {
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn devices_in(answer: &Value) -> Vec<CastDevice> {
    let text = |d: &Value, key: &str| d.get(key).and_then(Value::as_str).map(str::to_string);
    answer
        .as_array()
        .into_iter()
        .flatten()
        // The rest are video players on the server's own computer.
        .filter(|d| matches!(d.get("type").and_then(Value::as_str), Some("chromecast" | "tv")))
        .filter_map(|d| Some(CastDevice { id: text(d, "id")?, name: text(d, "name")? }))
        .filter(|d| !d.id.is_empty() && !d.id.contains(['/', '?', '#', '%']))
        .collect()
}

pub(crate) fn devices(server: &str) -> Result<Vec<CastDevice>, String> {
    let base = server.trim_end_matches('/');
    http::get_json(&format!("{base}/casting"), TIMEOUT)
        .map(|answer| devices_in(&answer))
        .map_err(|_| "The streaming server isn't running. Casting needs it.".into())
}

/// The address of the video that plays now, as the streaming server can open it.
pub(crate) fn source_url(source: &PlayingSource, server: &str) -> Result<String, String> {
    match source {
        PlayingSource::Torrent { stats_url } => Ok(stats_url.trim_end_matches("/stats.json").into()),
        PlayingSource::Http { headers, .. } if !headers.is_empty() => {
            Err("This source can't be cast. Try another one.".into())
        }
        PlayingSource::Http { url, .. } => Ok(url.clone()),
        PlayingSource::Local(_) if server::local_port(server).is_none() => {
            Err("Files on this computer can only be cast with this computer's streaming server.".into())
        }
        PlayingSource::Local(path) if path.contains('#') => {
            Err("A file with # in its name can't be cast.".into())
        }
        // The server turns every other character back by itself.
        PlayingSource::Local(path) => Ok(format!(
            "file:///{}",
            path.replace('%', "%25").replace('\\', "/").trim_start_matches('/')
        )),
    }
}

#[derive(Debug, Default, PartialEq)]
struct Status {
    state: Option<i64>,
    seconds: f64,
    length: f64,
    volume: Option<f64>,
}

impl Status {
    fn read(answer: &Value) -> Self {
        let number = |key: &str| answer.get(key).and_then(Value::as_f64);
        Status {
            state: answer.get("state").and_then(Value::as_i64),
            seconds: number("time").unwrap_or(0.0) / 1000.0,
            length: number("length").unwrap_or(0.0) / 1000.0,
            volume: number("volume").filter(|v| *v > 0.0 && *v <= 1.0),
        }
    }
}

/// Some TVs count from where the cast began, some from the start of the video, and some add the beginning twice.
/// What has to be added is found once, right after a load or seek, when the true position is known.
fn clock_offset(begun: f64, elapsed: f64, reported: f64) -> f64 {
    let possible = begun - 2.0..=begun + elapsed + 2.0;
    [0.0, begun, -begun]
        .into_iter()
        .find(|offset| possible.contains(&(reported + offset)))
        .unwrap_or(0.0)
}

/// Sends the video to the TV and follows it until the cast is dropped or ends there.
pub(crate) fn start(
    server: &str,
    device: CastDevice,
    video: Video,
    before: Option<Cast>,
    on_event: impl Fn(PlayerEvent) + Send + 'static,
    on_started: impl FnOnce(u64) + Send + 'static,
    on_end: impl FnOnce(u64, End) + Send + 'static,
) -> Cast {
    let player = format!("{}/casting/{}/player", server.trim_end_matches('/'), device.id);
    let Video { source, start_s } = video;
    let (actions, asked) = channel();
    let (done, stopped) = channel();
    let position = Arc::new(AtomicU64::new(start_s.max(0.0) as u64));
    let follower = Follower { player, source, position: Arc::clone(&position), on_event };
    let id = NEXT_ID.fetch_add(1, Ordering::AcqRel);
    RUNNING.fetch_add(1, Ordering::AcqRel);
    std::thread::spawn(move || {
        // Its "stop" must not reach the TV after this video.
        if let Some(before) = before {
            before.stop_and_wait();
        }
        let end = follower.follow(start_s.max(0.0), &asked, || on_started(id));
        if matches!(end, None | Some(End::Failed(_))) {
            // A TV that failed may still start the video later.
            let _ = follower.post(&json!({ "stop": true }), TIMEOUT);
        }
        RUNNING.fetch_sub(1, Ordering::AcqRel);
        drop(done);
        if let Some(end) = end {
            on_end(id, end);
        }
    });
    Cast { id, device, actions, position, stopped }
}

struct Follower<E> {
    player: String,
    source: String,
    position: Arc<AtomicU64>,
    on_event: E,
}

impl<E: Fn(PlayerEvent)> Follower<E> {
    fn post(&self, body: &Value, timeout: Duration) -> Result<Status, String> {
        http::post_json(&self.player, body, timeout).map(|a| Status::read(&a))
    }

    fn status(&self) -> Result<Status, String> {
        http::get_json(&self.player, TIMEOUT).map(|a| Status::read(&a))
    }

    fn load(&self, seconds: f64) -> Result<Status, String> {
        self.post(&json!({ "source": self.source, "time": (seconds * 1000.0) as u64 }), LOAD_TIMEOUT)
    }

    fn moved_to(&self, seconds: f64) {
        let whole = seconds.max(0.0) as u64;
        self.position.store(whole, Ordering::Release);
        (self.on_event)(PlayerEvent::Time(whole));
    }

    /// None when Velocine itself stopped the cast.
    fn follow(&self, start_s: f64, asked: &Receiver<Action>, on_started: impl FnOnce()) -> Option<End> {
        let mut sent_at = Instant::now();
        if self.load(start_s).is_err() {
            return Some(End::Failed("The TV couldn't open this video. Try another source.".into()));
        }
        on_started();
        (self.on_event)(PlayerEvent::Paused(false));
        let begun_at = Instant::now();
        let mut settled = begun_at + SETTLE;
        let mut begun = start_s;
        let mut offset = None;
        let mut paused = false;
        let mut started = false;
        let mut seek: Option<f64> = None;
        let mut volume = None;
        let (mut errors, mut idle) = (0, 0);
        loop {
            let here = seek.unwrap_or_else(|| self.position.load(Ordering::Acquire) as f64);
            match asked.recv_timeout(if seek.is_some() { SEEK_REST } else { POLL }) {
                Err(RecvTimeoutError::Disconnected) => return None,
                Ok(Action::SeekBy(step)) => {
                    seek = Some((here + step).max(0.0));
                    self.moved_to(here + step);
                }
                Ok(Action::SeekTo(to)) => {
                    seek = Some(to.max(0.0));
                    self.moved_to(to);
                }
                Ok(Action::Toggle) => {
                    paused = !paused;
                    (self.on_event)(PlayerEvent::Paused(paused));
                    let _ = self.post(&json!({ "paused": paused }), TIMEOUT);
                    settled = settled.max(Instant::now() + Duration::from_secs(2));
                }
                Ok(Action::Volume(percent)) => {
                    let level = percent.clamp(0.0, 100.0).round();
                    volume = Some(level as u64);
                    (self.on_event)(PlayerEvent::Volume(level as u64));
                    let _ = self.post(&json!({ "volume": level / 100.0 }), TIMEOUT);
                }
                Err(RecvTimeoutError::Timeout) if seek.is_some() => {
                    let to = seek.take().unwrap_or(here);
                    // The server only seeks in a video that plays; otherwise the video is sent again.
                    let plays = !paused && self.status().is_ok_and(|s| s.state == Some(PLAYING));
                    sent_at = Instant::now();
                    let sent = if plays {
                        self.post(&json!({ "time": (to * 1000.0) as u64 }), TIMEOUT)
                    } else {
                        self.load(to)
                    };
                    if sent.is_err() {
                        errors += 1;
                    }
                    if paused {
                        paused = false;
                        (self.on_event)(PlayerEvent::Paused(false));
                    }
                    (begun, offset, idle) = (to, None, 0);
                    settled = Instant::now() + SETTLE;
                }
                Err(RecvTimeoutError::Timeout) => {
                    if Instant::now() < settled {
                        continue;
                    }
                    let status = match self.status() {
                        Ok(status) => status,
                        Err(_) if errors < LOST_AFTER => {
                            errors += 1;
                            continue;
                        }
                        Err(_) => return Some(End::Failed("The connection to the TV was lost.".into())),
                    };
                    errors = 0;
                    match status.state {
                        Some(FAILED) => {
                            return Some(End::Failed("The TV couldn't play this video. Try another source.".into()));
                        }
                        Some(state @ (PLAYING | PAUSED)) => {
                            started = true;
                            idle = 0;
                            if paused != (state == PAUSED) {
                                paused = !paused;
                                (self.on_event)(PlayerEvent::Paused(paused));
                            }
                            let offset = *offset.get_or_insert_with(|| {
                                clock_offset(begun, sent_at.elapsed().as_secs_f64(), status.seconds)
                            });
                            self.moved_to(status.seconds + offset);
                        }
                        // Buffering, or opening.
                        Some(1 | 2) => idle = 0,
                        _ if started => {
                            idle += 1;
                            if idle >= 3 {
                                let seconds = self.position.load(Ordering::Acquire) as f64;
                                let done = status.length > 0.0 && seconds >= status.length * 0.95;
                                return Some(if done { End::Finished } else { End::Stopped });
                            }
                        }
                        _ => {}
                    }
                    if !started && begun_at.elapsed() > NOT_STARTED_AFTER {
                        return Some(End::Failed("The TV didn't start the video.".into()));
                    }
                    let level = status.volume.map(|v| (v * 100.0).round() as u64);
                    if level.is_some() && level != volume {
                        volume = level;
                        (self.on_event)(PlayerEvent::Volume(level.unwrap_or(100)));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn lists_only_tvs() {
        let list = devices_in(&json!([
            { "id": "abc", "name": "Living room", "type": "chromecast" },
            { "id": "def", "name": "Bedroom", "type": "tv" },
            { "id": "vlc", "name": "VLC", "type": "external" },
            { "id": "../x", "name": "Odd", "type": "tv" },
            { "name": "No id", "type": "tv" },
        ]));
        let names: Vec<_> = list.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["Living room", "Bedroom"]);
        assert!(devices_in(&json!({})).is_empty());
    }

    #[test]
    fn makes_addresses_the_server_can_open() {
        let local = "http://127.0.0.1:11470/";
        let torrent = PlayingSource::Torrent { stats_url: "http://127.0.0.1:11470/aa/2/stats.json".into() };
        assert_eq!(source_url(&torrent, local).as_deref(), Ok("http://127.0.0.1:11470/aa/2"));
        let web = |headers| PlayingSource::Http { url: "https://a.example/v.mp4".into(), headers };
        assert_eq!(source_url(&web(BTreeMap::new()), local).as_deref(), Ok("https://a.example/v.mp4"));
        assert!(source_url(&web(BTreeMap::from([("Referer".into(), "x".into())])), local).is_err());
        let file = |path: &str| PlayingSource::Local(path.into());
        assert_eq!(
            source_url(&file(r"C:\Films\100% real.mkv"), local).as_deref(),
            Ok("file:///C:/Films/100%25 real.mkv")
        );
        assert!(source_url(&file(r"C:\Films\a #1.mkv"), local).is_err());
        assert!(source_url(&file(r"C:\Films\a.mkv"), "http://192.0.2.5:11470/").is_err());
    }

    #[test]
    fn finds_how_the_tv_counts() {
        assert_eq!(clock_offset(600.0, 7.0, 607.0), 0.0);
        assert_eq!(clock_offset(600.0, 7.0, 7.0), 600.0);
        assert_eq!(clock_offset(600.0, 7.0, 1207.0), -600.0);
        assert_eq!(clock_offset(0.0, 7.0, 7.0), 0.0);
        assert_eq!(clock_offset(10.0, 8.0, 17.0), 0.0);
        assert_eq!(clock_offset(10.0, 8.0, 27.0), -10.0);
        assert_eq!(clock_offset(600.0, 7.0, 592.0), 0.0);
    }

    #[test]
    fn reads_a_status() {
        let status = Status::read(&json!({ "state": 3, "time": 61500, "length": 120000, "volume": 0.4 }));
        assert_eq!(status, Status { state: Some(3), seconds: 61.5, length: 120.0, volume: Some(0.4) });
        // The server says 100 before the TV has told it anything.
        assert_eq!(Status::read(&json!({ "volume": 100 })).volume, None);
    }
}
