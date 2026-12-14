//! The native window the video is drawn in: a child of the app's window, under the web page.
//! Make, resize and destroy it on the main thread, which owns it.

#[cfg(windows)]
mod native {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, HWND_BOTTOM, SWP_NOACTIVATE, SetWindowPos, WINDOW_EX_STYLE, WINDOW_STYLE,
        WS_CHILD, WS_CLIPCHILDREN, WS_VISIBLE,
    };
    use windows::core::w;

    /// A plain black rectangle (SS_BLACKRECT), so there's no flash before the first picture.
    const BLACK: WINDOW_STYLE = WINDOW_STYLE(0x4);

    pub struct VideoWindow(HWND);

    // SAFETY: a window handle is only a number; the calls that need the main thread are made there.
    unsafe impl Send for VideoWindow {}

    impl VideoWindow {
        pub fn new(parent: &tauri::WebviewWindow) -> Result<Self, String> {
            let error = |e: &dyn std::fmt::Display| format!("The video area couldn't be made ({e})");
            let owner = parent.hwnd().map_err(|e| error(&e))?;
            let size = parent.inner_size().map_err(|e| error(&e))?;
            // Not WS_CLIPSIBLINGS: Windows would then leave out everything under the web page, which is all of it.
            let style = WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | BLACK;
            // SAFETY: a system window class and a live parent window.
            let window = unsafe {
                CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), None, style, 0, 0, 0, 0, Some(owner), None, None, None)
            }
            .map_err(|e| error(&e))?;
            let video = VideoWindow(window);
            video.resize(size.width, size.height);
            Ok(video)
        }

        pub fn id(&self) -> isize {
            self.0.0 as isize
        }

        /// Also puts it back under the web page.
        pub fn resize(&self, width: u32, height: u32) {
            // SAFETY: the window lives until destroy() takes it.
            let _ = unsafe {
                SetWindowPos(self.0, Some(HWND_BOTTOM), 0, 0, width as i32, height as i32, SWP_NOACTIVATE)
            };
        }

        pub fn destroy(self) {
            // SAFETY: called once, on the main thread.
            let _ = unsafe { DestroyWindow(self.0) };
        }
    }
}

/// Lets the rest of the app compile and be tested on a Mac; video needs Windows.
#[cfg(not(windows))]
mod native {
    pub struct VideoWindow;

    impl VideoWindow {
        pub fn new(_: &tauri::WebviewWindow) -> Result<Self, String> {
            Err("Video works on Windows only".into())
        }
        pub fn id(&self) -> isize {
            0
        }
        pub fn resize(&self, _: u32, _: u32) {}
        pub fn destroy(self) {}
    }
}

pub use native::VideoWindow;
