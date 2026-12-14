//! Keeps Stremio's streaming server running while Velocine is open, so Stremio itself doesn't have to be.

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::commands::{State, lock};
use crate::stremio::server;

const LOOK_EVERY: Duration = Duration::from_secs(5);
const LONGEST_WAIT: Duration = Duration::from_secs(300);
/// Looks without an answer before looking less often.
const PATIENCE: u32 = 6;
/// The server answers a few seconds after it starts. After this long it won't any more.
const START_TIME: Duration = Duration::from_secs(30);
const PLAY_WAIT: Duration = Duration::from_secs(15);

/// The server that Velocine started itself, if any.
#[derive(Default)]
pub(crate) struct Keeper(Mutex<Option<(Child, Instant)>>);

impl Keeper {
    /// Starts the server unless the one started before is still getting ready. False when Stremio isn't installed.
    fn start(&self) -> bool {
        let mut running = lock(&self.0);
        if let Some((child, since)) = running.as_mut() {
            if matches!(child.try_wait(), Ok(None)) && since.elapsed() < START_TIME {
                return true;
            }
            let _ = child.kill();
            let _ = child.wait();
            *running = None;
        }
        let Some((runtime, script)) = install_folders().iter().find_map(|f| server_in(f)) else {
            return false;
        };
        let mut command = Command::new(runtime);
        command
            .arg(&script)
            .current_dir(script.parent().unwrap_or(Path::new(".")))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        match command.spawn() {
            Ok(child) => {
                *running = Some((child, Instant::now()));
                true
            }
            Err(_) => false,
        }
    }

    /// Stops the server if Velocine started it. One that Stremio started is left alone.
    pub(crate) fn stop(&self) {
        if let Some((mut child, _)) = lock(&self.0).take() {
            let _ = child.kill();
        }
    }
}

/// Stremio's runtime and its server script in an install folder, or one folder below it.
fn server_in(folder: &Path) -> Option<(PathBuf, PathBuf)> {
    let here = |folder: &Path| {
        let script = folder.join("server.js");
        let runtime = ["stremio-runtime.exe", "node.exe"]
            .iter()
            .map(|name| folder.join(name))
            .find(|f| f.is_file())?;
        script.is_file().then_some((runtime, script))
    };
    here(folder).or_else(|| {
        std::fs::read_dir(folder)
            .ok()?
            .flatten()
            .find_map(|entry| here(&entry.path()))
    })
}

/// Where Stremio, its older versions and Stremio Service put themselves, then wherever Windows says they are.
fn install_folders() -> Vec<PathBuf> {
    let mut folders = Vec::new();
    if let Some(data) = std::env::var_os("LOCALAPPDATA") {
        let programs = PathBuf::from(data).join("Programs");
        for name in ["Stremio", "StremioService", "LNV/Stremio-5", "LNV/Stremio-4"] {
            folders.push(programs.join(name));
        }
    }
    #[cfg(windows)]
    for root in [windows_registry::CURRENT_USER, windows_registry::LOCAL_MACHINE] {
        let Ok(list) = root.open(r"Software\Microsoft\Windows\CurrentVersion\Uninstall") else {
            continue;
        };
        for name in list.keys().into_iter().flatten() {
            let Ok(entry) = list.open(&name) else { continue };
            if entry.get_string("DisplayName").is_ok_and(|n| n.starts_with("Stremio"))
                && let Ok(folder) = entry.get_string("InstallLocation")
                && !folder.is_empty()
            {
                folders.push(folder.into());
            }
        }
    }
    folders
}

fn answers(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(500)).is_ok()
}

/// Looks every few seconds whether this computer's server runs, starts it when not, and tells the page.
pub(crate) fn keep_running(app: AppHandle) {
    std::thread::spawn(move || {
        let mut known = None;
        let mut wait = LOOK_EVERY;
        let mut misses = 0;
        loop {
            let state = app.state::<State>();
            if let Some(port) = server::local_port(&state.server()) {
                let online = answers(port);
                if online {
                    (wait, misses) = (LOOK_EVERY, 0);
                } else {
                    if port == server::DEFAULT_PORT {
                        state.keeper.start();
                    }
                    misses += 1;
                    if misses > PATIENCE {
                        wait = (wait * 2).min(LONGEST_WAIT);
                    }
                }
                if known != Some(online) {
                    known = Some(online);
                    let _ = app.emit("server-online", online);
                }
            } else {
                known = None;
            }
            std::thread::sleep(wait);
        }
    });
}

/// Before something needs the server: starts this computer's one if it is off, and waits until it answers.
pub(crate) fn ensure(state: &State) {
    let Some(port) = server::local_port(&state.server()) else { return };
    if answers(port) || port != server::DEFAULT_PORT || !state.keeper.start() {
        return;
    }
    let start = Instant::now();
    while start.elapsed() < PLAY_WAIT && !answers(port) {
        std::thread::sleep(Duration::from_millis(250));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_server_beside_its_runtime() {
        let folder = tempfile::tempdir().expect("folder");
        assert_eq!(server_in(folder.path()), None);
        let below = folder.path().join("app");
        std::fs::create_dir(&below).expect("folder");
        std::fs::write(below.join("server.js"), "").expect("script");
        assert_eq!(server_in(folder.path()), None);
        std::fs::write(below.join("node.exe"), "").expect("runtime");
        std::fs::write(below.join("stremio-runtime.exe"), "").expect("runtime");
        let found = Some((below.join("stremio-runtime.exe"), below.join("server.js")));
        assert_eq!(server_in(folder.path()), found);
        assert_eq!(server_in(&below), found);
    }
}
