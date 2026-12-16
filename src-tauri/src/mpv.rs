//! Video through libmpv, drawn in a native child window that sits under the transparent web page.
//!
//! The DLL is loaded when the first video opens, not at start, so an idle app doesn't pay for it.
//! Every video gets a new player; closing the video destroys it.

use std::collections::{BTreeMap, HashSet};
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use libloading::Library;
use serde::{Deserialize, Serialize};
use serde_json::Value;

type Handle = *mut c_void;

const FORMAT_STRING: c_int = 1;
const FORMAT_FLAG: c_int = 3;
const FORMAT_DOUBLE: c_int = 5;

const EVENT_NONE: c_int = 0;
const EVENT_SHUTDOWN: c_int = 1;
const EVENT_END_FILE: c_int = 7;
const EVENT_FILE_LOADED: c_int = 8;
const EVENT_CLIENT_MESSAGE: c_int = 16;
const EVENT_PLAYBACK_RESTART: c_int = 21;
const EVENT_PROPERTY_CHANGE: c_int = 22;

const END_EOF: c_int = 0;
const END_ERROR: c_int = 4;

const HOVER_OPEN_TIMEOUT: Duration = Duration::from_secs(4);
const HOVER_SEEK_TIMEOUT: Duration = Duration::from_secs(2);
const HOVER_STEP_S: f64 = 0.05;

#[repr(C)]
struct Event {
    id: c_int,
    error: c_int,
    userdata: u64,
    data: *mut c_void,
}

#[repr(C)]
struct PropertyEvent {
    name: *const c_char,
    format: c_int,
    data: *mut c_void,
}

#[repr(C)]
struct EndFileEvent {
    reason: c_int,
    error: c_int,
}

#[repr(C)]
struct ClientMessageEvent {
    num_args: c_int,
    args: *const *const c_char,
}

/// The few libmpv functions the app needs, looked up by name so building needs no import library.
struct Api {
    create: unsafe extern "C" fn() -> Handle,
    load_config_file: unsafe extern "C" fn(Handle, *const c_char) -> c_int,
    initialize: unsafe extern "C" fn(Handle) -> c_int,
    terminate_destroy: unsafe extern "C" fn(Handle),
    set_option_string: unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> c_int,
    command: unsafe extern "C" fn(Handle, *const *const c_char) -> c_int,
    observe_property: unsafe extern "C" fn(Handle, u64, *const c_char, c_int) -> c_int,
    get_property_string: unsafe extern "C" fn(Handle, *const c_char) -> *mut c_char,
    free: unsafe extern "C" fn(*mut c_void),
    wait_event: unsafe extern "C" fn(Handle, f64) -> *mut Event,
    error_string: unsafe extern "C" fn(c_int) -> *const c_char,
    _library: Library,
}

impl Api {
    fn load(dll: &Path) -> Result<Self, String> {
        // SAFETY: the DLL is the app's own copy, given by full path, and the signatures are from mpv/client.h.
        unsafe {
            let lib = Library::new(dll).map_err(|e| format!("The video player couldn't be loaded ({e})"))?;
            macro_rules! symbol {
                ($name:literal) => {
                    *lib.get($name).map_err(|e| format!("The video player is damaged ({e})"))?
                };
            }
            Ok(Api {
                create: symbol!(b"mpv_create\0"),
                load_config_file: symbol!(b"mpv_load_config_file\0"),
                initialize: symbol!(b"mpv_initialize\0"),
                terminate_destroy: symbol!(b"mpv_terminate_destroy\0"),
                set_option_string: symbol!(b"mpv_set_option_string\0"),
                command: symbol!(b"mpv_command\0"),
                observe_property: symbol!(b"mpv_observe_property\0"),
                get_property_string: symbol!(b"mpv_get_property_string\0"),
                free: symbol!(b"mpv_free\0"),
                wait_event: symbol!(b"mpv_wait_event\0"),
                error_string: symbol!(b"mpv_error_string\0"),
                _library: lib,
            })
        }
    }

    fn check(&self, code: c_int) -> Result<(), String> {
        if code >= 0 {
            return Ok(());
        }
        // SAFETY: libmpv returns a static string for every code.
        Err(unsafe { CStr::from_ptr((self.error_string)(code)) }.to_string_lossy().into_owned())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TrackKind {
    Audio,
    Sub,
    Video,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: u32,
    pub kind: TrackKind,
    pub lang: Option<String>,
    pub title: Option<String>,
    pub codec: Option<String>,
    pub channels: Option<String>,
    pub selected: bool,
    pub secondary: bool,
    pub external: bool,
    pub forced: bool,
    pub default: bool,
    pub filename: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    pub title: String,
    pub time: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum FitMode {
    #[serde(rename = "fit")]
    Fit,
    #[serde(rename = "fill")]
    Fill,
    #[serde(rename = "16:9")]
    Ratio16x9,
    #[serde(rename = "21:9")]
    Ratio21x9,
    #[serde(rename = "stretch")]
    Stretch,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum PlayerSetting {
    Audio(Option<u32>),
    Subtitle(Option<u32>),
    SecondSubtitle(Option<u32>),
    AudioDelay(f64),
    SubtitleDelay(f64),
    SubtitleSize(f64),
    SubtitlePosition(f64),
    SubtitleBox(bool),
    /// Share of the window's width kept free on the right, for a panel beside the video.
    SideRoom(f64),
    Speed(f64),
    Fit(FitMode),
    NightMode(bool),
    DialogueBoost(bool),
    AudioDevice(Option<String>),
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct AudioFilters {
    pub night_mode: bool,
    pub dialogue_boost: bool,
}

impl AudioFilters {
    pub fn af_value(self) -> String {
        let mut parts = Vec::new();
        if self.night_mode {
            parts.push("@night:lavfi=[dynaudnorm=f=150:g=15:p=0.9:m=10]");
        }
        if self.dialogue_boost {
            parts.push("@dialogue:lavfi=[equalizer=f=2500:t=q:w=1.0:g=6]");
        }
        parts.join(",")
    }
}

/// Startup options applied when creating a player.
#[derive(Debug, Clone)]
pub struct PlayerOptions {
    pub volume: f64,
    pub speed: f64,
    pub media_title: Option<String>,
    /// HDR on a screen that is in HDR mode. Other screens get normal colours either way.
    pub hdr: bool,
    /// The user's own mpv.conf, if there is one.
    pub conf: Option<PathBuf>,
}

impl Default for PlayerOptions {
    fn default() -> Self {
        Self { volume: 100.0, speed: 1.0, media_title: None, hdr: true, conf: None }
    }
}

/// Raw property snapshot read from libmpv for the stats overlay.
#[derive(Debug, Default, Clone)]
pub struct RawStats {
    pub video_codec: Option<String>,
    pub hwdec: Option<String>,
    pub width: Option<String>,
    pub height: Option<String>,
    pub fps: Option<String>,
    pub dropped_frames: Option<String>,
    pub audio_codec: Option<String>,
    pub audio_channels: Option<String>,
    pub audio_channel_count: Option<String>,
    pub video_bitrate: Option<String>,
    pub cache_seconds: Option<String>,
    pub gamma: Option<String>,
    /// The gamma of what goes to the screen.
    pub screen_gamma: Option<String>,
}

/// What the page is told, and only when it changes.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum PlayerEvent {
    Loaded,
    Paused(bool),
    Buffering(bool),
    /// Whole seconds, so the page is woken once a second at most.
    Time(u64),
    Duration(u64),
    Buffered(u64),
    Volume(u64),
    Speed(f64),
    Tracks(Vec<Track>),
    Chapters(Vec<Chapter>),
    Next,
    Previous,
    Ended,
    Failed(String),
}

pub struct Core {
    api: Api,
    handle: Handle,
}

// SAFETY: every libmpv client function may be called from any thread. Only the event thread waits for
// events, and it keeps a Core alive while it does.
unsafe impl Send for Core {}
unsafe impl Sync for Core {}

impl Core {
    fn create(dll: &Path) -> Result<Self, String> {
        let api = Api::load(dll)?;
        // SAFETY: plain constructor; null means it failed.
        let handle = unsafe { (api.create)() };
        if handle.is_null() {
            return Err("The video player couldn't start".into());
        }
        Ok(Core { api, handle })
    }

    fn option(&self, name: &str, value: &str) -> Result<(), String> {
        let (n, v) = (text(name)?, text(value)?);
        // SAFETY: both strings outlive the call.
        self.api
            .check(unsafe { (self.api.set_option_string)(self.handle, n.as_ptr(), v.as_ptr()) })
            .map_err(|e| format!("{name}: {e}"))
    }

    pub fn command(&self, args: &[&str]) -> Result<(), String> {
        let owned = args.iter().map(|a| text(a)).collect::<Result<Vec<_>, _>>()?;
        let mut pointers: Vec<*const c_char> = owned.iter().map(|a| a.as_ptr()).collect();
        pointers.push(std::ptr::null());
        // SAFETY: a null-ended list of strings that outlive the call.
        self.api.check(unsafe { (self.api.command)(self.handle, pointers.as_ptr()) })
    }

    pub fn get_string(&self, name: &str) -> Option<String> {
        let n = text(name).ok()?;
        // SAFETY: `n` outlives the call; any non-null return is owned by us and freed via `mpv_free`.
        let ptr = unsafe { (self.api.get_property_string)(self.handle, n.as_ptr()) };
        if ptr.is_null() {
            return None;
        }
        let out = unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned();
        unsafe { (self.api.free)(ptr.cast()) };
        Some(out)
    }

    /// Shows the subtitles of a file on this computer.
    pub fn add_subtitle_file(&self, path: &Path, name: &str) -> Result<(), String> {
        self.command(&["sub-add", &path.to_string_lossy(), "select", name])
    }

    /// Downloads an http(s) subtitle via libmpv and selects it as primary or secondary.
    pub fn add_subtitle(&self, url: &str, title: &str, lang: &str, second: bool) -> Result<(), String> {
        if !is_web_address(url) {
            return Err("That subtitle address isn't supported.".into());
        }
        if !second {
            return self.command(&["sub-add", url, "select", title, lang]);
        }
        let prev_sid = self.get_string("sid");
        let before_ids: HashSet<u32> = self
            .get_string("track-list")
            .map(|raw| parse_track_list(&raw))
            .unwrap_or_default()
            .into_iter()
            .filter(|t| t.kind == TrackKind::Sub)
            .map(|t| t.id)
            .collect();
        self.command(&["sub-add", url, "auto", title, lang])?;
        let after = self
            .get_string("track-list")
            .map(|raw| parse_track_list(&raw))
            .unwrap_or_default();
        let added_id = find_added_sub_id(&before_ids, &after);
        if self.get_string("sid") != prev_sid {
            let restore = prev_sid.as_deref().filter(|s| !s.is_empty()).unwrap_or("no");
            let _ = self.command(&["set", "sid", restore]);
        }
        let id = added_id.ok_or_else(|| "Could not select the secondary subtitle.".to_string())?;
        self.command(&["set", "secondary-sid", &id.to_string()])
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        // SAFETY: the last owner is going away, so this is the last use of the handle.
        unsafe { (self.api.terminate_destroy)(self.handle) }
    }
}

pub struct Player {
    core: Arc<Core>,
    events: Option<JoinHandle<()>>,
    audio_filters: AudioFilters,
    /// What mpv didn't like in the user's mpv.conf.
    pub conf_problem: Option<String>,
}

impl Player {
    /// For slow commands: holding this doesn't need the player's lock.
    pub fn core(&self) -> Arc<Core> {
        Arc::clone(&self.core)
    }

    /// `window` is the native window to draw in.
    pub fn new(
        dll: &Path,
        window: isize,
        options: &PlayerOptions,
        on_event: impl Fn(PlayerEvent) + Send + 'static,
    ) -> Result<Self, String> {
        let core = Arc::new(Core::create(dll)?);
        // From here on the player cleans up after itself when something fails.
        let mut player = Player { core: Arc::clone(&core), events: None, audio_filters: AudioFilters::default(), conf_problem: None };
        let wid = window.to_string();
        let vol = clamp_volume(options.volume).to_string();
        let speed = format_decimal(clamp_speed(options.speed), 2);
        // What the user's mpv.conf may change comes before it, what the app needs comes after it.
        for (name, value) in [
            ("vo", "gpu-next"),
            ("hwdec", "auto-safe"),
            ("target-colorspace-hint", if options.hdr { "auto" } else { "no" }),
        ] {
            core.option(name, value)?;
        }
        if let Some(conf) = &options.conf {
            let file = text(&conf.to_string_lossy())?;
            // SAFETY: the handle is live and `file` outlives the call.
            let loaded = core.api.check(unsafe { (core.api.load_config_file)(core.handle, file.as_ptr()) });
            player.conf_problem = loaded.err();
        }
        for (name, value) in [
            ("wid", wid.as_str()),
            ("config", "no"),
            ("terminal", "no"),
            ("osc", "no"),
            ("osd-level", "0"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("input-cursor", "no"),
            ("load-scripts", "no"),
            ("ytdl", "no"),
            ("idle", "yes"),
            // Without a working sound device the video plays on silently and the sound track stays chosen.
            ("audio-fallback-to-null", "yes"),
            ("volume-max", "100"),
            ("volume", vol.as_str()),
            ("speed", speed.as_str()),
        ] {
            core.option(name, value)?;
        }
        // Optional Windows SMTC support: ignore silently if this libmpv build doesn't have the option.
        let _ = core.option("media-controls", "yes");
        if let Some(title) = options.media_title.as_deref().filter(|t| !t.is_empty()) {
            let _ = core.option("force-media-title", title);
        }
        // SAFETY: the handle is live.
        core.api.check(unsafe { (core.api.initialize)(core.handle) })?;
        for (key, cmd) in MEDIA_KEYBINDS {
            let _ = core.command(&["keybind", key, cmd]);
        }
        for (name, format) in [
            (c"pause", FORMAT_FLAG),
            (c"paused-for-cache", FORMAT_FLAG),
            (c"time-pos", FORMAT_DOUBLE),
            (c"duration", FORMAT_DOUBLE),
            (c"demuxer-cache-time", FORMAT_DOUBLE),
            (c"volume", FORMAT_DOUBLE),
            (c"speed", FORMAT_DOUBLE),
            (c"track-list", FORMAT_STRING),
            (c"chapter-list", FORMAT_STRING),
        ] {
            // SAFETY: the name is a static string.
            core.api.check(unsafe { (core.api.observe_property)(core.handle, 0, name.as_ptr(), format) })?;
        }
        player.events = Some(std::thread::spawn(move || watch(&core, on_event)));
        Ok(player)
    }

    pub fn open(
        &self,
        source: &str,
        start_seconds: Option<f64>,
        headers: &BTreeMap<String, String>,
    ) -> Result<(), String> {
        if !is_web_address(source) && !Path::new(source).is_file() {
            return Err("This video can't be opened".into());
        }
        if let Some(seconds) = start_seconds.filter(|s| s.is_finite() && *s > 0.0) {
            self.core.command(&["set", "start", &seconds.to_string()])?;
        }
        for line in header_lines(headers) {
            self.core.command(&["change-list", "http-header-fields", "append", &line])?;
        }
        self.core.command(&["loadfile", source])
    }

    pub fn set_paused(&self, on: bool) -> Result<(), String> {
        self.core.command(&["set", "pause", if on { "yes" } else { "no" }])
    }

    pub fn toggle_pause(&self) -> Result<(), String> {
        self.core.command(&["cycle", "pause"])
    }

    pub fn seek_by(&self, seconds: f64) -> Result<(), String> {
        if !seconds.is_finite() {
            return Err("Invalid seek offset.".into());
        }
        self.core.command(&["seek", &seconds.to_string(), "relative"])
    }

    pub fn seek_to(&self, seconds: f64) -> Result<(), String> {
        if !seconds.is_finite() {
            return Err("Invalid seek position.".into());
        }
        self.core.command(&["seek", &seconds.max(0.0).to_string(), "absolute"])
    }

    pub fn set_volume(&self, percent: f64) -> Result<u64, String> {
        if !percent.is_finite() {
            return Err("Invalid volume.".into());
        }
        let clamped = clamp_volume(percent);
        self.core.command(&["set", "volume", &clamped.to_string()])?;
        Ok(clamped)
    }

    pub fn apply_setting(&mut self, setting: &PlayerSetting) -> Result<(), String> {
        let mut next_filters = self.audio_filters;
        let commands = setting_commands(setting, &mut next_filters)?;
        for cmd in &commands {
            let refs: Vec<&str> = cmd.iter().map(String::as_str).collect();
            self.core.command(&refs)?;
        }
        self.audio_filters = next_filters;
        Ok(())
    }

    pub fn audio_devices(&self) -> Vec<AudioDevice> {
        self.core
            .get_string("audio-device-list")
            .map(|raw| parse_audio_devices(&raw))
            .unwrap_or_default()
    }

    pub fn stats_snapshot(&self) -> RawStats {
        let get = |name: &str| self.core.get_string(name).filter(|s| !s.trim().is_empty());
        RawStats {
            video_codec: get("video-codec").or_else(|| get("video-format")),
            hwdec: get("hwdec-current"),
            width: get("video-params/w").or_else(|| get("width")),
            height: get("video-params/h").or_else(|| get("height")),
            fps: get("estimated-vf-fps").or_else(|| get("container-fps")),
            dropped_frames: get("frame-drop-count"),
            audio_codec: get("audio-codec-name").or_else(|| get("audio-codec")),
            audio_channels: get("audio-params/channels"),
            audio_channel_count: get("audio-params/channel-count"),
            video_bitrate: get("video-bitrate"),
            cache_seconds: get("demuxer-cache-duration"),
            gamma: get("video-out-params/gamma"),
            screen_gamma: get("video-target-params/gamma"),
        }
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        // "quit" makes the event thread see a shutdown and end, so nothing uses the handle afterwards.
        if let Some(thread) = self.events.take() {
            let _ = self.core.command(&["quit"]);
            let _ = thread.join();
        }
    }
}

/// Lightweight headless libmpv instance used only to capture hover preview frames.
pub struct ThumbPlayer {
    core: Core,
}

impl ThumbPlayer {
    pub fn open(
        dll: &Path,
        source: &str,
        headers: &BTreeMap<String, String>,
        still_current: impl Fn() -> bool,
    ) -> Result<Option<Self>, String> {
        if !is_web_address(source) && !Path::new(source).is_file() {
            return Ok(None);
        }
        let core = Core::create(dll)?;
        let thumb = ThumbPlayer { core };
        for (name, value) in [
            ("config", "no"),
            ("terminal", "no"),
            ("osc", "no"),
            ("osd-level", "0"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("input-cursor", "no"),
            ("load-scripts", "no"),
            ("ytdl", "no"),
            ("idle", "yes"),
            ("vo", "null"),
            ("ao", "null"),
            ("aid", "no"),
            ("sid", "no"),
            ("audio-display", "no"),
            ("pause", "yes"),
            ("hr-seek", "no"),
            ("hwdec", "no"),
            ("vf", "scale=240:-2"),
            ("demuxer-max-bytes", "4MiB"),
            ("demuxer-max-back-bytes", "1MiB"),
            ("demuxer-readahead-secs", "2"),
            ("screenshot-format", "jpg"),
            ("screenshot-jpeg-quality", "75"),
        ] {
            thumb.core.option(name, value)?;
        }
        // SAFETY: handle is live and uninitialized.
        thumb.core.api.check(unsafe { (thumb.core.api.initialize)(thumb.core.handle) })?;
        for line in header_lines(headers) {
            thumb.core.command(&["change-list", "http-header-fields", "append", &line])?;
        }
        thumb.core.command(&["loadfile", source])?;
        if thumb.wait_for_restart(HOVER_OPEN_TIMEOUT, &still_current) {
            Ok(Some(thumb))
        } else {
            Ok(None)
        }
    }

    /// Seeks to `seconds`, waits up to 2 s for `MPV_EVENT_PLAYBACK_RESTART`, and writes a JPEG to `out_file`.
    pub fn capture(
        &self,
        seconds: f64,
        out_file: &Path,
        still_current: impl Fn() -> bool,
    ) -> Result<bool, String> {
        if !seconds.is_finite() || seconds < 0.0 || !still_current() {
            return Ok(false);
        }
        self.drain_events();
        self.core.command(&["seek", &seconds.to_string(), "absolute"])?;
        if !self.wait_for_restart(HOVER_SEEK_TIMEOUT, &still_current) || !still_current() {
            return Ok(false);
        }
        let target = out_file.to_string_lossy();
        self.core.command(&["screenshot-to-file", &target, "video"])?;
        Ok(true)
    }

    fn drain_events(&self) {
        loop {
            // SAFETY: only the holder of ThumbPlayer polls its handle.
            let event = unsafe { &*(self.core.api.wait_event)(self.core.handle, 0.0) };
            if event.id == EVENT_NONE || event.id == EVENT_SHUTDOWN {
                break;
            }
        }
    }

    fn wait_for_restart(&self, limit: Duration, still_current: &impl Fn() -> bool) -> bool {
        let deadline = Instant::now() + limit;
        loop {
            if !still_current() {
                return false;
            }
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            let step = left.as_secs_f64().min(HOVER_STEP_S);
            // SAFETY: only the holder of ThumbPlayer polls its handle.
            let event = unsafe { &*(self.core.api.wait_event)(self.core.handle, step) };
            match event.id {
                EVENT_PLAYBACK_RESTART => return true,
                EVENT_SHUTDOWN | EVENT_END_FILE => return false,
                _ => {}
            }
        }
    }
}

const MEDIA_KEYBINDS: &[(&str, &str)] = &[
    ("PLAYPAUSE", "cycle pause"),
    ("PLAY", "set pause no"),
    ("PAUSE", "set pause yes"),
    ("PLAYONLY", "set pause no"),
    ("PAUSEONLY", "set pause yes"),
    ("STOP", "set pause yes"),
    ("NEXT", "script-message velocine-next"),
    ("PREV", "script-message velocine-previous"),
];

pub fn clamp_volume(percent: f64) -> u64 {
    if percent.is_finite() {
        percent.clamp(0.0, 100.0).round() as u64
    } else {
        100
    }
}

pub fn clamp_speed(rate: f64) -> f64 {
    if rate.is_finite() {
        (rate.clamp(0.25, 4.0) * 100.0).round() / 100.0
    } else {
        1.0
    }
}

pub fn format_decimal(value: f64, places: usize) -> String {
    let s = format!("{value:.places$}");
    if s.contains('.') {
        let trimmed = s.trim_end_matches('0').trim_end_matches('.');
        if trimmed == "-0" { "0".into() } else { trimmed.into() }
    } else {
        s
    }
}

/// Pure mapping from a `PlayerSetting` to the libmpv commands that apply it.
pub fn setting_commands(setting: &PlayerSetting, filters: &mut AudioFilters) -> Result<Vec<Vec<String>>, String> {
    let cmd = |args: &[&str]| args.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
    let track_val = |id: Option<u32>| id.filter(|&i| i > 0).map_or_else(|| "no".into(), |i| i.to_string());
    match setting {
        PlayerSetting::Audio(id) => Ok(vec![cmd(&["set", "aid", &track_val(*id)])]),
        PlayerSetting::Subtitle(id) => Ok(vec![cmd(&["set", "sid", &track_val(*id)])]),
        PlayerSetting::SecondSubtitle(id) => Ok(vec![cmd(&["set", "secondary-sid", &track_val(*id)])]),
        PlayerSetting::AudioDelay(ms) => {
            if !ms.is_finite() {
                return Err("Invalid audio delay.".into());
            }
            let secs = format_decimal(ms.clamp(-60_000.0, 60_000.0) / 1000.0, 3);
            Ok(vec![cmd(&["set", "audio-delay", &secs])])
        }
        PlayerSetting::SubtitleDelay(ms) => {
            if !ms.is_finite() {
                return Err("Invalid subtitle delay.".into());
            }
            let secs = format_decimal(ms.clamp(-60_000.0, 60_000.0) / 1000.0, 3);
            Ok(vec![cmd(&["set", "sub-delay", &secs])])
        }
        PlayerSetting::SubtitleSize(scale) => {
            if !scale.is_finite() {
                return Err("Invalid subtitle size.".into());
            }
            let val = format_decimal(scale.clamp(0.5, 2.0), 2);
            Ok(vec![cmd(&["set", "sub-scale", &val])])
        }
        PlayerSetting::SubtitlePosition(pos) => {
            if !pos.is_finite() {
                return Err("Invalid subtitle position.".into());
            }
            let val = (pos.clamp(0.0, 100.0).round() as u32).to_string();
            Ok(vec![cmd(&["set", "sub-pos", &val])])
        }
        PlayerSetting::SideRoom(share) => {
            if !share.is_finite() {
                return Err("Invalid side room.".into());
            }
            let share = share.clamp(0.0, 0.6);
            // Without this, subtitles stay centred on the whole window instead of the video.
            let use_margins = if share > 0.0 { "no" } else { "yes" };
            Ok(vec![
                cmd(&["set", "video-margin-ratio-right", &format_decimal(share, 4)]),
                cmd(&["set", "sub-use-margins", use_margins]),
            ])
        }
        PlayerSetting::SubtitleBox(on) => {
            let style = if *on { "background-box" } else { "outline-and-shadow" };
            Ok(vec![cmd(&["set", "sub-border-style", style])])
        }
        PlayerSetting::Speed(rate) => {
            if !rate.is_finite() {
                return Err("Invalid playback speed.".into());
            }
            let val = format_decimal(clamp_speed(*rate), 2);
            Ok(vec![cmd(&["set", "speed", &val])])
        }
        PlayerSetting::Fit(mode) => {
            let (panscan, aspect, keepaspect) = match mode {
                FitMode::Fit => ("0", "-1", "yes"),
                FitMode::Fill => ("1", "-1", "yes"),
                FitMode::Ratio16x9 => ("0", "16:9", "yes"),
                FitMode::Ratio21x9 => ("0", "21:9", "yes"),
                FitMode::Stretch => ("0", "-1", "no"),
            };
            Ok(vec![
                cmd(&["set", "panscan", panscan]),
                cmd(&["set", "video-aspect-override", aspect]),
                cmd(&["set", "keepaspect", keepaspect]),
            ])
        }
        PlayerSetting::NightMode(on) => {
            filters.night_mode = *on;
            let af = filters.af_value();
            Ok(vec![cmd(&["set", "af", &af])])
        }
        PlayerSetting::DialogueBoost(on) => {
            filters.dialogue_boost = *on;
            let af = filters.af_value();
            Ok(vec![cmd(&["set", "af", &af])])
        }
        PlayerSetting::AudioDevice(name) => {
            let value = match name.as_deref() {
                None => "auto",
                Some(s) if s.chars().any(char::is_control) => return Err("Invalid audio device.".into()),
                Some(s) if s.trim().is_empty() => "auto",
                Some(s) => s.trim(),
            };
            Ok(vec![cmd(&["set", "audio-device", value])])
        }
    }
}

/// Parses libmpv's `track-list` JSON string into structured tracks.
pub fn parse_track_list(raw: &str) -> Vec<Track> {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    items.iter().filter_map(parse_track).collect()
}

fn parse_track(obj: &Value) -> Option<Track> {
    let id = obj.get("id").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()).filter(|&n| n > 0)?;
    let kind = match obj.get("type").and_then(Value::as_str)? {
        "audio" => TrackKind::Audio,
        "sub" => TrackKind::Sub,
        "video" => TrackKind::Video,
        _ => return None,
    };
    let channels = opt_str(obj, "demux-channels").or_else(|| {
        obj.get("demux-channel-count")
            .and_then(Value::as_u64)
            .and_then(|n| format_channel_count(n as u32))
    });
    let filename = obj
        .get("external-filename")
        .or_else(|| obj.get("filename"))
        .and_then(Value::as_str)
        .and_then(filename_from_ref);
    Some(Track {
        id,
        kind,
        lang: opt_str(obj, "lang"),
        title: opt_str(obj, "title"),
        codec: opt_str(obj, "codec"),
        channels,
        selected: obj.get("selected").and_then(Value::as_bool).unwrap_or(false),
        secondary: obj.get("main-selection").and_then(Value::as_i64) == Some(1),
        external: obj.get("external").and_then(Value::as_bool).unwrap_or(false),
        forced: obj.get("forced").and_then(Value::as_bool).unwrap_or(false),
        default: obj.get("default").and_then(Value::as_bool).unwrap_or(false),
        filename,
    })
}

/// Parses libmpv's `chapter-list` JSON string into chapters.
pub fn parse_chapter_list(raw: &str) -> Vec<Chapter> {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|obj| {
            let time = obj.get("time").and_then(Value::as_f64).filter(|t| t.is_finite() && *t >= 0.0)?;
            let title = obj.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
            Some(Chapter { title, time })
        })
        .collect()
}

/// Parses libmpv's `audio-device-list` JSON string.
pub fn parse_audio_devices(raw: &str) -> Vec<AudioDevice> {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|obj| {
            let name = opt_str(obj, "name")?;
            let description = opt_str(obj, "description").unwrap_or_else(|| name.clone());
            Some(AudioDevice { name, description })
        })
        .collect()
}

pub(crate) fn format_channel_count(count: u32) -> Option<String> {
    match count {
        0 => None,
        1 => Some("mono".into()),
        2 => Some("stereo".into()),
        6 => Some("5.1".into()),
        8 => Some("7.1".into()),
        n => Some(format!("{n}ch")),
    }
}

/// Extracts just the file name from a URL or path so paths and tokens never leak to the page.
pub fn filename_from_ref(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_query = if is_web_address(trimmed) {
        trimmed.split(['?', '#']).next().unwrap_or(trimmed)
    } else {
        trimmed
    };
    let tail = without_query.rsplit(['/', '\\']).next().unwrap_or(without_query);
    let decoded = if is_web_address(trimmed) { percent_decode(tail) } else { tail.to_string() };
    let clean = decoded.trim();
    if clean.is_empty() { None } else { Some(clean.to_string()) }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn opt_str(obj: &Value, key: &str) -> Option<String> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn find_added_sub_id(before_ids: &HashSet<u32>, after: &[Track]) -> Option<u32> {
    after
        .iter()
        .filter(|t| t.kind == TrackKind::Sub && !before_ids.contains(&t.id))
        .map(|t| t.id)
        .max()
        .or_else(|| {
            after
                .iter()
                .filter(|t| t.kind == TrackKind::Sub && t.external)
                .map(|t| t.id)
                .max()
        })
}

pub fn client_message_event(name: &str) -> Option<PlayerEvent> {
    match name {
        "velocine-next" => Some(PlayerEvent::Next),
        "velocine-previous" => Some(PlayerEvent::Previous),
        _ => None,
    }
}

/// libmpv also opens devices, pipes and edit lists by special addresses. An addon must reach none of those.
pub fn is_web_address(source: &str) -> bool {
    let lower = source.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// Drops headers whose name or value holds control characters so addons cannot inject extra headers.
pub(crate) fn header_lines(headers: &BTreeMap<String, String>) -> Vec<String> {
    headers
        .iter()
        .filter(|(name, value)| {
            !name.is_empty()
                && !name.contains(':')
                && !name.chars().any(char::is_control)
                && !value.chars().any(char::is_control)
        })
        .map(|(name, value)| format!("{name}: {value}"))
        .collect()
}

fn watch(core: &Core, on_event: impl Fn(PlayerEvent)) {
    let mut last = Vec::new();
    loop {
        // SAFETY: only this thread waits for events; the event stays valid until the next call.
        let event = unsafe { &*(core.api.wait_event)(core.handle, -1.0) };
        let news = match event.id {
            EVENT_SHUTDOWN => return,
            EVENT_FILE_LOADED => Some(PlayerEvent::Loaded),
            EVENT_END_FILE => {
                // SAFETY: this event always carries its struct.
                let end = unsafe { &*(event.data as *const EndFileEvent) };
                match end.reason {
                    END_EOF => Some(PlayerEvent::Ended),
                    END_ERROR => Some(PlayerEvent::Failed(core.api.check(end.error).err().unwrap_or_default())),
                    _ => None,
                }
            }
            // SAFETY: this event carries ClientMessageEvent when data is non-null.
            EVENT_CLIENT_MESSAGE => unsafe { client_message(event.data as *const ClientMessageEvent) },
            // SAFETY: this event always carries its struct, with data of the format it names.
            EVENT_PROPERTY_CHANGE => unsafe { property(&*(event.data as *const PropertyEvent)) },
            _ => None,
        };
        if let Some(news) = news
            && is_new(&mut last, &news)
        {
            on_event(news);
        }
    }
}

/// True when this event should be forwarded (discrete actions always pass; properties only on change).
fn is_new(last: &mut Vec<PlayerEvent>, news: &PlayerEvent) -> bool {
    if matches!(
        news,
        PlayerEvent::Next | PlayerEvent::Previous | PlayerEvent::Loaded | PlayerEvent::Ended
    ) {
        return true;
    }
    let kind = std::mem::discriminant(news);
    match last.iter_mut().find(|e| std::mem::discriminant(*e) == kind) {
        Some(old) if old == news => false,
        Some(old) => {
            *old = news.clone();
            true
        }
        None => {
            last.push(news.clone());
            true
        }
    }
}

/// SAFETY: `ptr` must be null or point to a valid `ClientMessageEvent`.
unsafe fn client_message(ptr: *const ClientMessageEvent) -> Option<PlayerEvent> {
    if ptr.is_null() {
        return None;
    }
    unsafe {
        let msg = &*ptr;
        if msg.num_args <= 0 || msg.args.is_null() {
            return None;
        }
        let first = *msg.args;
        if first.is_null() {
            return None;
        }
        CStr::from_ptr(first).to_str().ok().and_then(client_message_event)
    }
}

/// SAFETY: `p.data` must be null or point to a value of the format `p.format` names.
unsafe fn property(p: &PropertyEvent) -> Option<PlayerEvent> {
    if p.data.is_null() {
        return None;
    }
    unsafe {
        let flag = || *(p.data as *const c_int) != 0;
        let double = || *(p.data as *const f64);
        let number = || {
            let v = double();
            if v.is_finite() { v.max(0.0) as u64 } else { 0 }
        };
        let string = || {
            let ptr = *(p.data as *const *const c_char);
            if ptr.is_null() {
                None
            } else {
                Some(CStr::from_ptr(ptr).to_string_lossy().into_owned())
            }
        };
        match (CStr::from_ptr(p.name).to_bytes(), p.format) {
            (b"pause", FORMAT_FLAG) => Some(PlayerEvent::Paused(flag())),
            (b"paused-for-cache", FORMAT_FLAG) => Some(PlayerEvent::Buffering(flag())),
            (b"time-pos", FORMAT_DOUBLE) => Some(PlayerEvent::Time(number())),
            (b"duration", FORMAT_DOUBLE) => Some(PlayerEvent::Duration(number())),
            (b"demuxer-cache-time", FORMAT_DOUBLE) => Some(PlayerEvent::Buffered(number())),
            (b"volume", FORMAT_DOUBLE) => Some(PlayerEvent::Volume(number().min(100))),
            (b"speed", FORMAT_DOUBLE) => {
                let v = double();
                v.is_finite().then(|| PlayerEvent::Speed((v * 100.0).round() / 100.0))
            }
            (b"track-list", FORMAT_STRING) => Some(PlayerEvent::Tracks(parse_track_list(&string()?))),
            (b"chapter-list", FORMAT_STRING) => Some(PlayerEvent::Chapters(parse_chapter_list(&string()?))),
            _ => None,
        }
    }
}

fn text(s: &str) -> Result<CString, String> {
    CString::new(s).map_err(|_| "Unexpected character in the text".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_http_counts_as_a_web_address() {
        assert!(is_web_address("https://example.com/a.mp4"));
        assert!(is_web_address("HTTP://example.com/a.mp4"));
        for bad in ["edl://a.mp4", "\\\\server\\share\\a.mp4", "av://lavfi:testsrc", "file:///a.mp4", "a.mp4", ""] {
            assert!(!is_web_address(bad), "{bad}");
        }
    }

    #[test]
    fn tells_the_page_only_what_changed_and_never_drops_media_keys() {
        let mut last = Vec::new();
        assert!(is_new(&mut last, &PlayerEvent::Time(1)));
        assert!(!is_new(&mut last, &PlayerEvent::Time(1)));
        assert!(is_new(&mut last, &PlayerEvent::Paused(true)));
        assert!(!is_new(&mut last, &PlayerEvent::Time(1)));
        assert!(is_new(&mut last, &PlayerEvent::Time(2)));
        assert!(is_new(&mut last, &PlayerEvent::Next));
        assert!(is_new(&mut last, &PlayerEvent::Next));
        assert!(is_new(&mut last, &PlayerEvent::Previous));
        assert!(is_new(&mut last, &PlayerEvent::Previous));
    }

    #[test]
    fn a_missing_dll_is_an_error_not_a_crash() {
        assert!(Player::new(Path::new("/nowhere/libmpv-2.dll"), 0, &PlayerOptions::default(), |_| {}).is_err());
    }

    #[test]
    fn header_lines_skips_control_characters_and_bad_names() {
        let headers = BTreeMap::from([
            ("Referer".into(), "https://example.com/nosferatu".into()),
            ("User-Agent".into(), "Velocine/1.0".into()),
            ("X-Crlf".into(), "ok\r\nCookie: secret".into()),
            ("Bad\nName".into(), "value".into()),
            ("X-Null".into(), "a\0b".into()),
            ("Bad:Name".into(), "value".into()),
            (String::new(), "empty".into()),
        ]);
        assert_eq!(
            header_lines(&headers),
            vec!["Referer: https://example.com/nosferatu", "User-Agent: Velocine/1.0"]
        );
    }

    #[test]
    fn parses_track_list_including_secondary_and_sanitized_filenames() {
        let json = r#"[
            {"id":1,"type":"video","codec":"hevc","selected":true,"default":true},
            {"id":1,"type":"audio","lang":"eng","title":"Surround","codec":"eac3","demux-channel-count":6,"selected":true,"default":true},
            {"id":2,"type":"audio","lang":"jpn","codec":"aac","demux-channels":"stereo","selected":false},
            {"id":1,"type":"sub","lang":"eng","title":"English SDH","codec":"subrip","selected":true,"main-selection":0,"forced":false,"default":true},
            {"id":2,"type":"sub","lang":"spa","selected":true,"main-selection":1,"external":true,"external-filename":"https://subs.example.com/path/Movie%20Name.es.srt?token=secret"},
            {"id":3,"type":"sub","lang":"fra","external":true,"external-filename":"C:\\Users\\demo\\Videos\\Movie.fr.srt"},
            {"id":0,"type":"sub"}
        ]"#;
        let tracks = parse_track_list(json);
        assert_eq!(tracks.len(), 6);
        assert_eq!(tracks[0].kind, TrackKind::Video);
        assert_eq!(tracks[1].channels.as_deref(), Some("5.1"));
        assert_eq!(tracks[2].channels.as_deref(), Some("stereo"));
        assert!(tracks[3].selected && !tracks[3].secondary);
        assert!(tracks[4].selected && tracks[4].secondary && tracks[4].external);
        assert_eq!(tracks[4].filename.as_deref(), Some("Movie Name.es.srt"));
        assert_eq!(tracks[5].filename.as_deref(), Some("Movie.fr.srt"));
    }

    #[test]
    fn parses_chapter_list_and_audio_devices() {
        let chapters = parse_chapter_list(r#"[{"title":"Intro","time":0.0},{"title":"","time":125.5},{"time":-1}]"#);
        assert_eq!(
            chapters,
            vec![
                Chapter { title: "Intro".into(), time: 0.0 },
                Chapter { title: String::new(), time: 125.5 },
            ]
        );

        let devices = parse_audio_devices(
            r#"[{"name":"auto","description":"Autoselect device"},{"name":"wasapi/{1}","description":"Speakers"},{"description":"Missing name"}]"#,
        );
        assert_eq!(
            devices,
            vec![
                AudioDevice { name: "auto".into(), description: "Autoselect device".into() },
                AudioDevice { name: "wasapi/{1}".into(), description: "Speakers".into() },
            ]
        );
    }

    #[test]
    fn maps_every_player_setting_and_clamps_numbers() {
        let mut af = AudioFilters::default();
        assert_eq!(setting_commands(&PlayerSetting::Audio(Some(2)), &mut af).unwrap(), vec![vec!["set", "aid", "2"]]);
        assert_eq!(setting_commands(&PlayerSetting::Audio(None), &mut af).unwrap(), vec![vec!["set", "aid", "no"]]);
        assert_eq!(setting_commands(&PlayerSetting::Subtitle(Some(3)), &mut af).unwrap(), vec![vec!["set", "sid", "3"]]);
        assert_eq!(setting_commands(&PlayerSetting::Subtitle(None), &mut af).unwrap(), vec![vec!["set", "sid", "no"]]);
        assert_eq!(
            setting_commands(&PlayerSetting::SecondSubtitle(Some(4)), &mut af).unwrap(),
            vec![vec!["set", "secondary-sid", "4"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::SecondSubtitle(None), &mut af).unwrap(),
            vec![vec!["set", "secondary-sid", "no"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::AudioDelay(250.0), &mut af).unwrap(),
            vec![vec!["set", "audio-delay", "0.25"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::SubtitleDelay(-999_999.0), &mut af).unwrap(),
            vec![vec!["set", "sub-delay", "-60"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::SubtitleSize(5.0), &mut af).unwrap(),
            vec![vec!["set", "sub-scale", "2"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::SubtitleSize(0.1), &mut af).unwrap(),
            vec![vec!["set", "sub-scale", "0.5"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::SubtitlePosition(140.0), &mut af).unwrap(),
            vec![vec!["set", "sub-pos", "100"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::SideRoom(0.25), &mut af).unwrap(),
            vec![vec!["set", "video-margin-ratio-right", "0.25"], vec!["set", "sub-use-margins", "no"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::SideRoom(0.0), &mut af).unwrap(),
            vec![vec!["set", "video-margin-ratio-right", "0"], vec!["set", "sub-use-margins", "yes"]]
        );
        assert!(setting_commands(&PlayerSetting::SideRoom(f64::NAN), &mut af).is_err());
        assert_eq!(
            setting_commands(&PlayerSetting::SubtitleBox(true), &mut af).unwrap(),
            vec![vec!["set", "sub-border-style", "background-box"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::SubtitleBox(false), &mut af).unwrap(),
            vec![vec!["set", "sub-border-style", "outline-and-shadow"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::Speed(1.25), &mut af).unwrap(),
            vec![vec!["set", "speed", "1.25"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::Speed(9.0), &mut af).unwrap(),
            vec![vec!["set", "speed", "4"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::Speed(0.01), &mut af).unwrap(),
            vec![vec!["set", "speed", "0.25"]]
        );
        assert!(setting_commands(&PlayerSetting::Speed(f64::NAN), &mut af).is_err());

        // Fit modes reset all three properties every time.
        assert_eq!(
            setting_commands(&PlayerSetting::Fit(FitMode::Fill), &mut af).unwrap(),
            vec![
                vec!["set", "panscan", "1"],
                vec!["set", "video-aspect-override", "-1"],
                vec!["set", "keepaspect", "yes"],
            ]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::Fit(FitMode::Ratio21x9), &mut af).unwrap(),
            vec![
                vec!["set", "panscan", "0"],
                vec!["set", "video-aspect-override", "21:9"],
                vec!["set", "keepaspect", "yes"],
            ]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::Fit(FitMode::Ratio16x9), &mut af).unwrap(),
            vec![
                vec!["set", "panscan", "0"],
                vec!["set", "video-aspect-override", "16:9"],
                vec!["set", "keepaspect", "yes"],
            ]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::Fit(FitMode::Stretch), &mut af).unwrap(),
            vec![
                vec!["set", "panscan", "0"],
                vec!["set", "video-aspect-override", "-1"],
                vec!["set", "keepaspect", "no"],
            ]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::Fit(FitMode::Fit), &mut af).unwrap(),
            vec![
                vec!["set", "panscan", "0"],
                vec!["set", "video-aspect-override", "-1"],
                vec!["set", "keepaspect", "yes"],
            ]
        );

        // Night mode and dialogue boost build af from both flags together.
        assert_eq!(
            setting_commands(&PlayerSetting::NightMode(true), &mut af).unwrap(),
            vec![vec!["set", "af", "@night:lavfi=[dynaudnorm=f=150:g=15:p=0.9:m=10]"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::DialogueBoost(true), &mut af).unwrap(),
            vec![vec![
                "set",
                "af",
                "@night:lavfi=[dynaudnorm=f=150:g=15:p=0.9:m=10],@dialogue:lavfi=[equalizer=f=2500:t=q:w=1.0:g=6]"
            ]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::NightMode(false), &mut af).unwrap(),
            vec![vec!["set", "af", "@dialogue:lavfi=[equalizer=f=2500:t=q:w=1.0:g=6]"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::DialogueBoost(false), &mut af).unwrap(),
            vec![vec!["set", "af", ""]]
        );

        // Audio device.
        assert_eq!(
            setting_commands(&PlayerSetting::AudioDevice(None), &mut af).unwrap(),
            vec![vec!["set", "audio-device", "auto"]]
        );
        assert_eq!(
            setting_commands(&PlayerSetting::AudioDevice(Some("wasapi/{abc}".into())), &mut af).unwrap(),
            vec![vec!["set", "audio-device", "wasapi/{abc}"]]
        );
        assert!(setting_commands(&PlayerSetting::AudioDevice(Some("bad\ndevice".into())), &mut af).is_err());
    }

    #[test]
    fn client_messages_map_to_next_and_previous() {
        assert_eq!(client_message_event("velocine-next"), Some(PlayerEvent::Next));
        assert_eq!(client_message_event("velocine-previous"), Some(PlayerEvent::Previous));
        assert_eq!(client_message_event("other"), None);
    }

    #[test]
    fn setting_deserializes_from_tagged_json() {
        let fit: PlayerSetting = serde_json::from_str(r#"{"kind":"fit","value":"16:9"}"#).unwrap();
        assert_eq!(fit, PlayerSetting::Fit(FitMode::Ratio16x9));
        let sub: PlayerSetting = serde_json::from_str(r#"{"kind":"secondSubtitle","value":null}"#).unwrap();
        assert_eq!(sub, PlayerSetting::SecondSubtitle(None));
        let boost: PlayerSetting = serde_json::from_str(r#"{"kind":"dialogueBoost","value":true}"#).unwrap();
        assert_eq!(boost, PlayerSetting::DialogueBoost(true));
    }
}
