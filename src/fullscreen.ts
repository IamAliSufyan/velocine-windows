import { availableMonitors, currentMonitor, getCurrentWindow, type PhysicalPosition } from '@tauri-apps/api/window';

/** Where the window was before it went to another screen. */
let before: { position: PhysicalPosition; maximized: boolean } | null = null;

/** Full screen on the screen chosen in Settings, or on the one the window is on. */
export async function enterFullscreen(screen: string | undefined): Promise<void> {
  const win = getCurrentWindow();
  if (screen) {
    const [screens, here] = await Promise.all([availableMonitors(), currentMonitor()]);
    const target = screens.find((m) => m.name === screen);
    if (target && target.name !== here?.name) {
      before = { position: await win.outerPosition(), maximized: await win.isMaximized() };
      if (before.maximized) await win.unmaximize();
      await win.setPosition(target.position);
    }
  }
  await win.setFullscreen(true);
}

export async function leaveFullscreen(): Promise<void> {
  const win = getCurrentWindow();
  const back = before;
  before = null;
  await win.setFullscreen(false);
  if (!back) return;
  await win.setPosition(back.position);
  if (back.maximized) await win.maximize();
}
