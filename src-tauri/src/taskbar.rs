//! Windows taskbar thumbnail media buttons (Previous, Play/Pause, Next).

use tauri::AppHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ButtonState {
    playing: bool,
    paused: bool,
    has_previous: bool,
    has_next: bool,
}

#[cfg(any(windows, test))]
const ICON_SIZE: usize = 32;
#[cfg(any(windows, test))]
const ICON_BYTES: usize = ICON_SIZE * ICON_SIZE * 4;

#[cfg(any(windows, test))]
#[derive(Clone, Copy)]
enum Glyph {
    Previous,
    Play,
    Pause,
    Next,
}

#[cfg(any(windows, test))]
fn in_rect(x: f32, y: f32, x0: f32, y0: f32, x1: f32, y1: f32) -> bool {
    x >= x0 && x <= x1 && y >= y0 && y <= y1
}

#[cfg(any(windows, test))]
fn in_triangle(x: f32, y: f32, a: (f32, f32), b: (f32, f32), c: (f32, f32)) -> bool {
    let s1 = (b.0 - a.0) * (y - a.1) - (b.1 - a.1) * (x - a.0);
    let s2 = (c.0 - b.0) * (y - b.1) - (c.1 - b.1) * (x - b.0);
    let s3 = (a.0 - c.0) * (y - c.1) - (a.1 - c.1) * (x - c.0);
    (s1 >= 0.0 && s2 >= 0.0 && s3 >= 0.0) || (s1 <= 0.0 && s2 <= 0.0 && s3 <= 0.0)
}

#[cfg(any(windows, test))]
fn hit_glyph(glyph: Glyph, x: f32, y: f32) -> bool {
    match glyph {
        Glyph::Play => in_triangle(x, y, (10.0, 6.5), (25.5, 16.0), (10.0, 25.5)),
        Glyph::Pause => {
            in_rect(x, y, 8.0, 6.5, 13.0, 25.5) || in_rect(x, y, 19.0, 6.5, 24.0, 25.5)
        }
        Glyph::Next => {
            in_triangle(x, y, (7.0, 7.0), (20.0, 16.0), (7.0, 25.0))
                || in_rect(x, y, 21.0, 7.0, 25.0, 25.0)
        }
        Glyph::Previous => {
            in_rect(x, y, 7.0, 7.0, 11.0, 25.0)
                || in_triangle(x, y, (25.0, 7.0), (12.0, 16.0), (25.0, 25.0))
        }
    }
}

/// Renders a 32x32 white BGRA glyph with 8x8 supersampling so sloped edges stay smooth.
#[cfg(any(windows, test))]
fn glyph_bgra(glyph: Glyph) -> [u8; ICON_BYTES] {
    const SAMPLES: usize = 8;
    let mut out = [0u8; ICON_BYTES];
    for py in 0..ICON_SIZE {
        for px in 0..ICON_SIZE {
            let mut hits = 0u32;
            for sy in 0..SAMPLES {
                let y = py as f32 + (sy as f32 + 0.5) / SAMPLES as f32;
                for sx in 0..SAMPLES {
                    let x = px as f32 + (sx as f32 + 0.5) / SAMPLES as f32;
                    if hit_glyph(glyph, x, y) {
                        hits += 1;
                    }
                }
            }
            if hits > 0 {
                let total = (SAMPLES * SAMPLES) as u32;
                let alpha = ((hits * 255 + total / 2) / total) as u8;
                let idx = (py * ICON_SIZE + px) * 4;
                out[idx] = 255;
                out[idx + 1] = 255;
                out[idx + 2] = 255;
                out[idx + 3] = alpha;
            }
        }
    }
    out
}

#[cfg(windows)]
mod native {
    use std::cell::RefCell;

    use tauri::{AppHandle, Emitter, Manager};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
    use windows::Win32::UI::Shell::{
        DefSubclassProc, ITaskbarList3, RemoveWindowSubclass, SetWindowSubclass, THB_FLAGS,
        THB_ICON, THB_TOOLTIP, THBF_DISABLED, THBF_ENABLED, THBF_HIDDEN, THBN_CLICKED, THUMBBUTTON,
        TaskbarList,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        ChangeWindowMessageFilterEx, CreateIcon, DestroyIcon, HICON, MSGFLT_ALLOW,
        RegisterWindowMessageW, WM_COMMAND, WM_NCDESTROY,
    };
    use windows::core::w;

    use super::{ButtonState, Glyph, ICON_BYTES, ICON_SIZE, glyph_bgra};

    const SUBCLASS_ID: usize = 0x5645_4C4F;
    const ID_PREVIOUS: u32 = 0;
    const ID_TOGGLE: u32 = 1;
    const ID_NEXT: u32 = 2;

    #[derive(Clone, Copy)]
    struct IconSet {
        previous: HICON,
        play: HICON,
        pause: HICON,
        next: HICON,
    }

    struct OwnedIcons(IconSet);

    impl OwnedIcons {
        fn create() -> Option<Self> {
            let previous = create_hicon(&glyph_bgra(Glyph::Previous))?;
            let Some(play) = create_hicon(&glyph_bgra(Glyph::Play)) else {
                destroy_hicon(previous);
                return None;
            };
            let Some(pause) = create_hicon(&glyph_bgra(Glyph::Pause)) else {
                destroy_hicon(previous);
                destroy_hicon(play);
                return None;
            };
            let Some(next) = create_hicon(&glyph_bgra(Glyph::Next)) else {
                destroy_hicon(previous);
                destroy_hicon(play);
                destroy_hicon(pause);
                return None;
            };
            Some(Self(IconSet {
                previous,
                play,
                pause,
                next,
            }))
        }
    }

    impl Drop for OwnedIcons {
        fn drop(&mut self) {
            destroy_hicon(self.0.previous);
            destroy_hicon(self.0.play);
            destroy_hicon(self.0.pause);
            destroy_hicon(self.0.next);
        }
    }

    struct Taskbar {
        hwnd: HWND,
        app: AppHandle,
        created_msg: u32,
        list: ITaskbarList3,
        icons: OwnedIcons,
        added: bool,
        state: ButtonState,
    }

    thread_local! {
        // All COM and window calls stay on the main thread, so no cross-thread sync is needed.
        static TASKBAR: RefCell<Option<Taskbar>> = const { RefCell::new(None) };
    }

    pub fn update(app: AppHandle, state: ButtonState) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || update_on_main(handle, state));
    }

    fn update_on_main(app: AppHandle, state: ButtonState) {
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        let Ok(hwnd) = window.hwnd() else {
            return;
        };

        let initialized = TASKBAR.with(|cell| {
            let Ok(mut guard) = cell.try_borrow_mut() else {
                return false;
            };
            if let Some(tb) = guard.as_mut()
                && tb.hwnd == hwnd
            {
                tb.state = state;
                return true;
            }
            false
        });

        if !initialized {
            // Skip COM and icon setup until playback actually needs buttons.
            if !state.playing {
                return;
            }
            let Some(list) = create_taskbar_list() else {
                return;
            };
            let Some(icons) = OwnedIcons::create() else {
                return;
            };
            // SAFETY: constant UTF-16 string; returns 0 on failure.
            let created_msg = unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) };
            // Allow Explorer messages through UIPI if the app ever runs elevated.
            if created_msg != 0 {
                // SAFETY: `hwnd` is the live main window on the main thread.
                let _ = unsafe { ChangeWindowMessageFilterEx(hwnd, created_msg, MSGFLT_ALLOW, None) };
            }
            // SAFETY: `hwnd` is the live main window on the main thread.
            let _ = unsafe { ChangeWindowMessageFilterEx(hwnd, WM_COMMAND, MSGFLT_ALLOW, None) };
            // SAFETY: subclass is installed on the main thread and removed on WM_NCDESTROY.
            if !unsafe { SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0) }.as_bool() {
                return;
            }
            TASKBAR.with(|cell| {
                if let Ok(mut guard) = cell.try_borrow_mut() {
                    *guard = Some(Taskbar {
                        hwnd,
                        app,
                        created_msg,
                        list,
                        icons,
                        added: false,
                        state,
                    });
                }
            });
        }

        apply_state();
    }

    fn apply_state() {
        // Copy handles out before calling COM, because Explorer RPC can pump messages back in.
        let snapshot = TASKBAR.with(|cell| {
            let guard = cell.try_borrow().ok()?;
            let tb = guard.as_ref()?;
            if !tb.added && !tb.state.playing {
                return None;
            }
            Some((tb.hwnd, tb.list.clone(), tb.icons.0, tb.added, tb.state))
        });
        let Some((hwnd, list, icons, added, state)) = snapshot else {
            return;
        };

        let buttons = build_buttons(icons, state);
        if !added {
            // SAFETY: called on the main thread with a live HWND, ITaskbarList3, and live HICONs.
            if unsafe { list.ThumbBarAddButtons(hwnd, &buttons) }.is_ok() {
                TASKBAR.with(|cell| {
                    if let Ok(mut guard) = cell.try_borrow_mut()
                        && let Some(tb) = guard.as_mut()
                        && tb.hwnd == hwnd
                    {
                        tb.added = true;
                    }
                });
            }
        } else {
            // SAFETY: buttons were already added for this HWND; icons stay live until WM_NCDESTROY.
            let _ = unsafe { list.ThumbBarUpdateButtons(hwnd, &buttons) };
        }
    }

    unsafe extern "system" fn subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _uid: usize,
        _ref_data: usize,
    ) -> LRESULT {
        if msg == WM_COMMAND {
            let notify = ((wparam.0 >> 16) & 0xFFFF) as u32;
            if notify == THBN_CLICKED {
                let id = (wparam.0 & 0xFFFF) as u32;
                let action = match id {
                    ID_PREVIOUS => Some("previous"),
                    ID_TOGGLE => Some("toggle"),
                    ID_NEXT => Some("next"),
                    _ => None,
                };
                if let Some(action) = action {
                    let app = TASKBAR.with(|cell| {
                        cell.try_borrow()
                            .ok()
                            .and_then(|g| g.as_ref().map(|tb| tb.app.clone()))
                    });
                    if let Some(app) = app {
                        let _ = app.emit("media-button", action);
                    }
                    return LRESULT(0);
                }
            }
        } else if msg == WM_NCDESTROY {
            // SAFETY: removing our own subclass during window destruction.
            let _ = unsafe { RemoveWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID) };
            TASKBAR.with(|cell| {
                if let Ok(mut guard) = cell.try_borrow_mut() {
                    *guard = None;
                }
            });
        } else {
            let is_created = TASKBAR.with(|cell| {
                cell.try_borrow()
                    .ok()
                    .and_then(|g| g.as_ref().map(|tb| tb.created_msg != 0 && msg == tb.created_msg))
                    .unwrap_or(false)
            });
            if is_created {
                // Explorer recreated the taskbar button, so buttons must be added again.
                let fresh = create_taskbar_list();
                TASKBAR.with(|cell| {
                    if let Ok(mut guard) = cell.try_borrow_mut()
                        && let Some(tb) = guard.as_mut()
                    {
                        tb.added = false;
                        if let Some(list) = fresh {
                            tb.list = list;
                        }
                    }
                });
                apply_state();
            }
        }

        // SAFETY: forwarding unhandled or shared messages to the next subclass handler.
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    fn create_taskbar_list() -> Option<ITaskbarList3> {
        // SAFETY: called on the main thread where Tauri/OLE has initialized COM.
        let list: ITaskbarList3 =
            unsafe { CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER) }.ok()?;
        // SAFETY: fresh COM object returned by CoCreateInstance.
        unsafe { list.HrInit() }.ok()?;
        Some(list)
    }

    fn create_hicon(bgra: &[u8; ICON_BYTES]) -> Option<HICON> {
        let mut mask = [0u8; ICON_SIZE * ICON_SIZE / 8];
        for y in 0..ICON_SIZE {
            for x in 0..ICON_SIZE {
                if bgra[(y * ICON_SIZE + x) * 4 + 3] == 0 {
                    mask[y * (ICON_SIZE / 8) + (x >> 3)] |= 1 << (7 - (x & 7));
                }
            }
        }
        // SAFETY: `mask` is 32x32 1bpp (128 bytes) and `bgra` is 32x32 32bpp (4096 bytes).
        unsafe {
            CreateIcon(
                None,
                ICON_SIZE as i32,
                ICON_SIZE as i32,
                1,
                32,
                mask.as_ptr(),
                bgra.as_ptr(),
            )
        }
        .ok()
    }

    fn destroy_hicon(icon: HICON) {
        // SAFETY: each icon is destroyed once when `OwnedIcons` drops.
        let _ = unsafe { DestroyIcon(icon) };
    }

    fn build_buttons(icons: IconSet, state: ButtonState) -> [THUMBBUTTON; 3] {
        let mask = THB_ICON | THB_TOOLTIP | THB_FLAGS;
        let prev_flags = if !state.playing {
            THBF_HIDDEN
        } else if state.has_previous {
            THBF_ENABLED
        } else {
            THBF_DISABLED
        };
        let toggle_flags = if state.playing {
            THBF_ENABLED
        } else {
            THBF_HIDDEN
        };
        let next_flags = if !state.playing {
            THBF_HIDDEN
        } else if state.has_next {
            THBF_ENABLED
        } else {
            THBF_DISABLED
        };
        let (toggle_icon, toggle_tip) = if state.paused {
            (icons.play, "Play")
        } else {
            (icons.pause, "Pause")
        };

        [
            THUMBBUTTON {
                dwMask: mask,
                iId: ID_PREVIOUS,
                iBitmap: 0,
                hIcon: icons.previous,
                szTip: copy_tip("Previous episode"),
                dwFlags: prev_flags,
            },
            THUMBBUTTON {
                dwMask: mask,
                iId: ID_TOGGLE,
                iBitmap: 0,
                hIcon: toggle_icon,
                szTip: copy_tip(toggle_tip),
                dwFlags: toggle_flags,
            },
            THUMBBUTTON {
                dwMask: mask,
                iId: ID_NEXT,
                iBitmap: 0,
                hIcon: icons.next,
                szTip: copy_tip("Next episode"),
                dwFlags: next_flags,
            },
        ]
    }

    fn copy_tip(text: &str) -> [u16; 260] {
        let mut buf = [0u16; 260];
        for (slot, unit) in buf.iter_mut().take(259).zip(text.encode_utf16()) {
            *slot = unit;
        }
        buf
    }
}

#[cfg(not(windows))]
mod native {
    use tauri::AppHandle;

    use super::ButtonState;

    pub fn update(_app: AppHandle, _state: ButtonState) {}
}

#[tauri::command]
pub fn taskbar_buttons(
    app: AppHandle,
    playing: bool,
    paused: bool,
    has_previous: bool,
    has_next: bool,
) {
    native::update(
        app,
        ButtonState {
            playing,
            paused,
            has_previous,
            has_next,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glyphs_are_white_antialiased_and_symmetric() {
        for glyph in [Glyph::Previous, Glyph::Play, Glyph::Pause, Glyph::Next] {
            let pixels = glyph_bgra(glyph);
            assert_eq!(pixels.len(), ICON_BYTES);
            // Corner pixel is transparent; some interior pixels are solid white.
            assert_eq!(&pixels[0..4], &[0, 0, 0, 0]);
            let mut solid = 0usize;
            for px in pixels.as_chunks::<4>().0 {
                if px[3] > 0 {
                    assert_eq!(&px[0..3], &[255, 255, 255]);
                }
                if px[3] == 255 {
                    solid += 1;
                }
            }
            assert!(solid > 80);
        }

        // Sloped triangle edges produce intermediate alpha values.
        let play = glyph_bgra(Glyph::Play);
        assert!(play.as_chunks::<4>().0.iter().any(|px| px[3] > 0 && px[3] < 255));

        // Previous is the horizontal mirror of Next.
        let prev = glyph_bgra(Glyph::Previous);
        let next = glyph_bgra(Glyph::Next);
        for y in 0..ICON_SIZE {
            for x in 0..ICON_SIZE {
                let a = (y * ICON_SIZE + x) * 4;
                let b = (y * ICON_SIZE + (ICON_SIZE - 1 - x)) * 4;
                assert_eq!(&prev[a..a + 4], &next[b..b + 4]);
            }
        }
    }
}
