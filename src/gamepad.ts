import { useEffect, useRef } from 'preact/hooks';
import { isTextInput } from './playerHelpers';

export type Direction = 'up' | 'down' | 'left' | 'right';
export type ButtonName = 'a' | 'b' | 'x' | 'y' | 'lb' | 'rb' | 'start' | 'view';
export type GamepadAction = Direction | ButtonName;

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface GamepadLike {
  connected: boolean;
  index: number;
  buttons: readonly { pressed: boolean }[];
  axes: readonly number[];
}

export interface GamepadInput {
  direction: Direction | null;
  buttons: Record<ButtonName, boolean>;
}

export interface PollState {
  heldDir: Direction | null;
  nextRepeatAt: number;
  prevButtons: Record<ButtonName, boolean>;
}

export interface GamepadHandlers {
  playing: boolean;
  big: boolean;
  onBack: () => void;
  onSearch: () => void;
  onSwitchPage: (delta: -1 | 1) => void;
  onToggleBig: () => void;
}

export const REPEAT_DELAY_MS = 400;
export const REPEAT_INTERVAL_MS = 120;
export const STICK_DEADZONE = 0.5;

const BUTTON_NAMES: readonly ButtonName[] = ['a', 'b', 'x', 'y', 'lb', 'rb', 'start', 'view'];

// Standard W3C gamepad indices: 8 is View/Back (left centre), 9 is Start/Menu (right centre).
const BUTTON_INDEX: Record<ButtonName, number> = {
  a: 0,
  b: 1,
  x: 2,
  y: 3,
  lb: 4,
  rb: 5,
  view: 8,
  start: 9,
};

const ARROW_TO_DIR: Record<string, Direction> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
};

const DIR_TO_ARROW: Record<Direction, string> = {
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
};

const CANDIDATE_SELECTOR = 'button:not(:disabled), a[href], input:not(:disabled), [tabindex="0"]';
const OVERLAY_SELECTOR = '[role="dialog"], [role="alertdialog"], [role="menu"], .floating-preview';

/** How much larger big-screen mode draws everything: 1.5 times on a screen 1920 px wide. */
export function bigZoom(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 1.25;
  const clamped = Math.max(1.25, Math.min(2.5, width / 1280));
  return Math.round(clamped * 100) / 100;
}

function project(r: Rect, direction: Direction) {
  if (direction === 'right') {
    return {
      pStart: r.left,
      pEnd: r.right,
      pCenter: (r.left + r.right) / 2,
      xStart: r.top,
      xEnd: r.bottom,
      xCenter: (r.top + r.bottom) / 2,
    };
  }
  if (direction === 'left') {
    return {
      pStart: -r.right,
      pEnd: -r.left,
      pCenter: -(r.left + r.right) / 2,
      xStart: r.top,
      xEnd: r.bottom,
      xCenter: (r.top + r.bottom) / 2,
    };
  }
  if (direction === 'down') {
    return {
      pStart: r.top,
      pEnd: r.bottom,
      pCenter: (r.top + r.bottom) / 2,
      xStart: r.left,
      xEnd: r.right,
      xCenter: (r.left + r.right) / 2,
    };
  }
  return {
    pStart: -r.bottom,
    pEnd: -r.top,
    pCenter: -(r.top + r.bottom) / 2,
    xStart: r.left,
    xEnd: r.right,
    xCenter: (r.left + r.right) / 2,
  };
}

/** Index of the nearest candidate in `direction` (preferring cross-axis overlap), or -1 if none. */
export function nextFocus(from: Rect, candidates: readonly Rect[], direction: Direction): number {
  const fp = project(from, direction);
  let bestIdx = -1;
  let bestOverlaps = false;
  let bestScore = Infinity;

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (c.right <= c.left || c.bottom <= c.top) continue;
    const cp = project(c, direction);

    // Must lie strictly ahead along the travel direction.
    if (cp.pCenter <= fp.pCenter + 0.5) continue;
    if (cp.pEnd <= fp.pStart + 0.5) continue;

    const overlap = Math.min(fp.xEnd, cp.xEnd) - Math.max(fp.xStart, cp.xStart);
    const overlaps = overlap > 0;
    if (bestOverlaps && !overlaps) continue;

    const pDist = cp.pStart >= fp.pEnd ? cp.pStart - fp.pEnd : cp.pCenter - fp.pCenter;
    const xCenterDist = Math.abs(cp.xCenter - fp.xCenter);
    const xGap = overlaps ? 0 : Math.max(0, fp.xStart - cp.xEnd, cp.xStart - fp.xEnd);

    // Prefer primary proximity when overlapping; otherwise penalise sideways drift.
    const score = overlaps ? pDist + xCenterDist * 0.25 : Math.hypot(pDist, xGap * 2) + xCenterDist * 0.05;

    if ((overlaps && !bestOverlaps) || score < bestScore) {
      bestIdx = i;
      bestOverlaps = overlaps;
      bestScore = score;
    }
  }

  return bestIdx;
}

function emptyButtons(): Record<ButtonName, boolean> {
  return { a: false, b: false, x: false, y: false, lb: false, rb: false, start: false, view: false };
}

export function createPollState(): PollState {
  return { heldDir: null, nextRepeatAt: 0, prevButtons: emptyButtons() };
}

export function readGamepadInput(pads: readonly (GamepadLike | null | undefined)[]): GamepadInput {
  const buttons = emptyButtons();
  let direction: Direction | null = null;

  for (const pad of pads) {
    if (!pad || !pad.connected) continue;

    for (const name of BUTTON_NAMES) {
      if (pad.buttons[BUTTON_INDEX[name]]?.pressed) buttons[name] = true;
    }

    if (!direction) {
      if (pad.buttons[12]?.pressed) direction = 'up';
      else if (pad.buttons[13]?.pressed) direction = 'down';
      else if (pad.buttons[14]?.pressed) direction = 'left';
      else if (pad.buttons[15]?.pressed) direction = 'right';
      else {
        const ax = pad.axes[0] ?? 0;
        const ay = pad.axes[1] ?? 0;
        const absX = Math.abs(ax);
        const absY = Math.abs(ay);
        if (absX >= STICK_DEADZONE || absY >= STICK_DEADZONE) {
          direction = absX >= absY ? (ax < 0 ? 'left' : 'right') : ay < 0 ? 'up' : 'down';
        }
      }
    }
  }

  return { direction, buttons };
}

/** Advances edge-detection and directional repeat state, returning actions triggered this frame. */
export function stepGamepad(state: PollState, input: GamepadInput, now: number): GamepadAction[] {
  const actions: GamepadAction[] = [];

  if (input.direction !== state.heldDir) {
    state.heldDir = input.direction;
    if (input.direction !== null) {
      actions.push(input.direction);
      state.nextRepeatAt = now + REPEAT_DELAY_MS;
    } else {
      state.nextRepeatAt = 0;
    }
  } else if (input.direction !== null && now >= state.nextRepeatAt) {
    actions.push(input.direction);
    state.nextRepeatAt = now + REPEAT_INTERVAL_MS;
  }

  for (const name of BUTTON_NAMES) {
    const down = input.buttons[name];
    if (down && !state.prevButtons[name]) actions.push(name);
    state.prevButtons[name] = down;
  }

  return actions;
}

function isVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute('aria-disabled') === 'true') return false;
  if (el.tabIndex < 0) return false;
  if (el instanceof HTMLInputElement && el.type === 'hidden') return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = getComputedStyle(el);
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.opacity === '0' ||
    style.pointerEvents === 'none'
  ) {
    return false;
  }
  return true;
}

function overlayZIndex(el: Element): number {
  let cur: Element | null = el;
  while (cur && cur !== document.body) {
    const z = Number.parseInt(getComputedStyle(cur).zIndex, 10);
    if (!Number.isNaN(z)) return z;
    cur = cur.parentElement;
  }
  return 0;
}

/** Returns the top-most visible open dialog, menu or floating drawer, or null. */
export function activeOverlay(): HTMLElement | null {
  const all = document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR);
  let top: HTMLElement | null = null;
  let topZ = -Infinity;
  for (const el of all) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
    const z = overlayZIndex(el);
    if (z >= topZ) {
      top = el;
      topZ = z;
    }
  }
  return top;
}

function candidatesIn(root: ParentNode): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const el of root.querySelectorAll<HTMLElement>(CANDIDATE_SELECTOR)) {
    if (isVisible(el)) out.push(el);
  }
  return out;
}

function focusElement(el: HTMLElement): void {
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function firstMainControl(overlay: HTMLElement | null, fallback: HTMLElement[]): HTMLElement | null {
  if (!overlay) {
    const main = document.querySelector<HTMLElement>('main.page');
    if (main) {
      const mainFirst = candidatesIn(main)[0];
      if (mainFirst) return mainFirst;
    }
  }
  return fallback[0] ?? null;
}

export function moveFocus(direction: Direction): boolean {
  const overlay = activeOverlay();
  const scope = overlay ?? document.querySelector<HTMLElement>('.app') ?? document.body;
  const candidates = candidatesIn(scope);
  if (!candidates.length) return false;

  const active = document.activeElement as HTMLElement | null;
  if (!active || !scope.contains(active) || !candidates.includes(active)) {
    const first = firstMainControl(overlay, candidates);
    if (first) focusElement(first);
    return Boolean(first);
  }

  // Up and down stay in the side bar or out of it: only left and right cross over.
  const upDown = direction === 'up' || direction === 'down';
  const side = active.closest('nav');
  const others = candidates.filter((el) => el !== active && (!upDown || el.closest('nav') === side));
  const idx = nextFocus(
    active.getBoundingClientRect(),
    others.map((el) => el.getBoundingClientRect()),
    direction,
  );
  if (idx < 0) return false;
  focusElement(others[idx]);
  return true;
}

export function sendKey(key: string, target: EventTarget = window): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(ev);
  return ev;
}

function pressElement(el: HTMLElement): void {
  if (el.getAttribute('role') === 'combobox') {
    sendKey('Enter', el);
    return;
  }
  const tag = el.tagName;
  if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT') {
    el.click();
    return;
  }
  // Custom [tabindex="0"] rows (cards, local files, downloads) often handle Enter on keydown.
  const ev = sendKey('Enter', el);
  if (!ev.defaultPrevented) el.click();
}

function pressFocused(): void {
  const overlay = activeOverlay();
  const scope = overlay ?? document.querySelector<HTMLElement>('.app') ?? document.body;
  const active = document.activeElement as HTMLElement | null;
  if (active && scope.contains(active) && isVisible(active)) {
    pressElement(active);
    return;
  }
  const first = firstMainControl(overlay, candidatesIn(scope));
  if (first) focusElement(first);
}

function handleAction(action: GamepadAction, h: GamepadHandlers): void {
  if (action === 'view') {
    if (!h.playing) h.onToggleBig();
    return;
  }

  const closeModal = document.querySelector<HTMLElement>('.dl-close-dialog');
  if (h.playing && !closeModal) {
    if (action === 'up' || action === 'down' || action === 'left' || action === 'right') {
      sendKey(DIR_TO_ARROW[action]);
    } else if (action === 'lb') {
      sendKey('ArrowLeft');
    } else if (action === 'rb') {
      sendKey('ArrowRight');
    } else if (action === 'x') {
      sendKey(' ');
    } else if (action === 'b') {
      sendKey('Escape');
    } else if (action === 'start') {
      sendKey('s');
    } else if (action === 'a') {
      const active = document.activeElement as HTMLElement | null;
      const inOverlay = active?.closest('.player-panel, .player-drawer, .menu-popover, [role="dialog"], [role="alertdialog"]');
      if (active && inOverlay && isVisible(active)) {
        pressElement(active);
        return;
      }
      const ev = sendKey('Enter');
      if (!ev.defaultPrevented && active && active.closest('.player') && isVisible(active)) {
        pressElement(active);
      }
    }
    return;
  }

  if (action === 'up' || action === 'down' || action === 'left' || action === 'right') {
    const active = document.activeElement as HTMLElement | null;
    if (active?.closest('.palette') && active.getAttribute('role') === 'combobox') {
      if (action === 'up' || action === 'down') sendKey(DIR_TO_ARROW[action], active);
      return;
    }
    moveFocus(action);
  } else if (action === 'a') {
    pressFocused();
  } else if (action === 'b') {
    h.onBack();
  } else if (action === 'y') {
    if (!closeModal) h.onSearch();
  } else if (action === 'lb' || action === 'rb') {
    if (!activeOverlay()) h.onSwitchPage(action === 'lb' ? -1 : 1);
  }
}

function hasConnectedPad(ignoreIndex?: number): boolean {
  const pads = navigator.getGamepads?.();
  if (!pads) return false;
  for (const pad of pads) {
    if (pad && pad.connected && pad.index !== ignoreIndex) return true;
  }
  return false;
}

/** Polls connected gamepads only while visible and focused, and enables big-screen arrow navigation. */
export function useGamepad(handlers: GamepadHandlers): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    let rafId = 0;
    let running = false;
    const poll = createPollState();

    const stop = () => {
      running = false;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      poll.heldDir = null;
      poll.nextRepeatAt = 0;
    };

    const tick = (now: number) => {
      rafId = 0;
      if (!running || document.visibilityState !== 'visible' || !document.hasFocus()) {
        stop();
        return;
      }
      const pads = navigator.getGamepads?.() ?? [];
      let anyConnected = false;
      for (const pad of pads) {
        if (pad && pad.connected) {
          anyConnected = true;
          break;
        }
      }
      if (!anyConnected) {
        stop();
        return;
      }
      const actions = stepGamepad(poll, readGamepadInput(pads), now);
      for (const action of actions) handleAction(action, ref.current);
      if (running) rafId = requestAnimationFrame(tick);
    };

    const start = () => {
      if (running) return;
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      running = true;
      rafId = requestAnimationFrame(tick);
    };

    const onConnected = () => start();
    const onDisconnected = (e: GamepadEvent) => {
      if (!hasConnectedPad(e.gamepad.index)) stop();
    };
    const onFocus = () => {
      if (hasConnectedPad()) start();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && document.hasFocus() && hasConnectedPad()) start();
      else stop();
    };

    window.addEventListener('gamepadconnected', onConnected);
    window.addEventListener('gamepaddisconnected', onDisconnected);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', onVisibility);

    if (hasConnectedPad()) start();

    return () => {
      stop();
      window.removeEventListener('gamepadconnected', onConnected);
      window.removeEventListener('gamepaddisconnected', onDisconnected);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', stop);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!handlers.big || handlers.playing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const dir = ARROW_TO_DIR[e.key];
      if (!dir) return;
      if (isTextInput(document.activeElement as HTMLElement | null) || isTextInput(e.target as HTMLElement | null)) {
        return;
      }
      e.preventDefault();
      moveFocus(dir);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handlers.big, handlers.playing]);
}
