//! Video through libmpv, drawn in a native child window that sits under the transparent web page.
//!
//! The DLL is loaded when the first video opens, not at start, so an idle app doesn't pay for it.
//! Every video gets a new player; closing the video destroys it.

use std::collections::BTreeMap;
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::path::Path;
use std::sync::Arc;
use std::thread::JoinHandle;

use libloading::Library;
use serde::Serialize;

type Handle = *mut c_void;

const FORMAT_FLAG: c_int = 3;
const FORMAT_DOUBLE: c_int = 5;

const EVENT_SHUTDOWN: c_int = 1;
const EVENT_END_FILE: c_int = 7;
const EVENT_FILE_LOADED: c_int = 8;
const EVENT_PROPERTY_CHANGE: c_int = 22;

const END_EOF: c_int = 0;
const END_ERROR: c_int = 4;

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

/// The few libmpv functions the app needs, looked up by name so building needs no import library.
struct Api {
    create: unsafe extern "C" fn() -> Handle,
    initialize: unsafe extern "C" fn(Handle) -> c_int,
    terminate_destroy: unsafe extern "C" fn(Handle),
    set_option_string: unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> c_int,
    command: unsafe extern "C" fn(Handle, *const *const c_char) -> c_int,
    observe_property: unsafe extern "C" fn(Handle, u64, *const c_char, c_int) -> c_int,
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
                initialize: symbol!(b"mpv_initialize\0"),
                terminate_destroy: symbol!(b"mpv_terminate_destroy\0"),
                set_option_string: symbol!(b"mpv_set_option_string\0"),
                command: symbol!(b"mpv_command\0"),
                observe_property: symbol!(b"mpv_observe_property\0"),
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
    Volume(u64),
    Ended,
    Failed(String),
}

struct Core {
    api: Api,
    handle: Handle,
}

// SAFETY: every libmpv client function may be called from any thread. Only the event thread waits for
// events, and it has ended before the handle is destroyed (see Drop for Player).
unsafe impl Send for Core {}
unsafe impl Sync for Core {}

impl Core {
    fn option(&self, name: &str, value: &str) -> Result<(), String> {
        let (n, v) = (text(name)?, text(value)?);
        // SAFETY: both strings outlive the call.
        self.api
            .check(unsafe { (self.api.set_option_string)(self.handle, n.as_ptr(), v.as_ptr()) })
            .map_err(|e| format!("{name}: {e}"))
    }

    fn command(&self, args: &[&str]) -> Result<(), String> {
        let owned = args.iter().map(|a| text(a)).collect::<Result<Vec<_>, _>>()?;
        let mut pointers: Vec<*const c_char> = owned.iter().map(|a| a.as_ptr()).collect();
        pointers.push(std::ptr::null());
        // SAFETY: a null-ended list of strings that outlive the call.
        self.api.check(unsafe { (self.api.command)(self.handle, pointers.as_ptr()) })
    }
}

pub struct Player {
    core: Arc<Core>,
    events: Option<JoinHandle<()>>,
}

impl Player {
    /// `window` is the native window to draw in.
    pub fn new(dll: &Path, window: isize, on_event: impl Fn(PlayerEvent) + Send + 'static) -> Result<Self, String> {
        let api = Api::load(dll)?;
        // SAFETY: plain constructor; null means it failed.
        let handle = unsafe { (api.create)() };
        if handle.is_null() {
            return Err("The video player couldn't start".into());
        }
        // From here on the player cleans up after itself when something fails.
        let mut player = Player { core: Arc::new(Core { api, handle }), events: None };
        let core = Arc::clone(&player.core);
        for (name, value) in [
            ("wid", window.to_string().as_str()),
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
            ("vo", "gpu-next"),
            ("hwdec", "auto-safe"),
        ] {
            core.option(name, value)?;
        }
        // SAFETY: the handle is live.
        core.api.check(unsafe { (core.api.initialize)(handle) })?;
        for (name, format) in [
            (c"pause", FORMAT_FLAG),
            (c"paused-for-cache", FORMAT_FLAG),
            (c"time-pos", FORMAT_DOUBLE),
            (c"duration", FORMAT_DOUBLE),
            (c"volume", FORMAT_DOUBLE),
        ] {
            // SAFETY: the name is a static string.
            core.api.check(unsafe { (core.api.observe_property)(handle, 0, name.as_ptr(), format) })?;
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

    pub fn toggle_pause(&self) -> Result<(), String> {
        self.core.command(&["cycle", "pause"])
    }

    pub fn seek_by(&self, seconds: f64) -> Result<(), String> {
        self.core.command(&["seek", &seconds.to_string(), "relative"])
    }

    pub fn seek_to(&self, seconds: f64) -> Result<(), String> {
        self.core.command(&["seek", &seconds.to_string(), "absolute"])
    }

    pub fn set_volume(&self, percent: f64) -> Result<(), String> {
        self.core.command(&["set", "volume", &percent.clamp(0.0, 100.0).to_string()])
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        // "quit" makes the event thread see a shutdown and end, so nothing uses the handle afterwards.
        if let Some(thread) = self.events.take() {
            let _ = self.core.command(&["quit"]);
            let _ = thread.join();
        }
        // SAFETY: the event thread has ended, and this is the last use of the handle.
        unsafe { (self.core.api.terminate_destroy)(self.core.handle) }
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

/// True when this differs from the last event of the same kind.
fn is_new(last: &mut Vec<PlayerEvent>, news: &PlayerEvent) -> bool {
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

/// SAFETY: `p.data` must be null or point to a value of the format `p.format` names.
unsafe fn property(p: &PropertyEvent) -> Option<PlayerEvent> {
    if p.data.is_null() {
        return None;
    }
    unsafe {
        let flag = || *(p.data as *const c_int) != 0;
        let number = || (*(p.data as *const f64)).max(0.0) as u64;
        match (CStr::from_ptr(p.name).to_bytes(), p.format) {
            (b"pause", FORMAT_FLAG) => Some(PlayerEvent::Paused(flag())),
            (b"paused-for-cache", FORMAT_FLAG) => Some(PlayerEvent::Buffering(flag())),
            (b"time-pos", FORMAT_DOUBLE) => Some(PlayerEvent::Time(number())),
            (b"duration", FORMAT_DOUBLE) => Some(PlayerEvent::Duration(number())),
            (b"volume", FORMAT_DOUBLE) => Some(PlayerEvent::Volume(number())),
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
    fn tells_the_page_only_what_changed() {
        let mut last = Vec::new();
        assert!(is_new(&mut last, &PlayerEvent::Time(1)));
        assert!(!is_new(&mut last, &PlayerEvent::Time(1)));
        assert!(is_new(&mut last, &PlayerEvent::Paused(true)));
        assert!(!is_new(&mut last, &PlayerEvent::Time(1)));
        assert!(is_new(&mut last, &PlayerEvent::Time(2)));
    }

    #[test]
    fn a_missing_dll_is_an_error_not_a_crash() {
        assert!(Player::new(Path::new("/nowhere/libmpv-2.dll"), 0, |_| {}).is_err());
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
}
