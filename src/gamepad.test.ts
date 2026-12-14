import { describe, expect, it } from 'vitest';
import {
  bigZoom,
  createPollState,
  type GamepadLike,
  nextFocus,
  readGamepadInput,
  type Rect,
  REPEAT_DELAY_MS,
  REPEAT_INTERVAL_MS,
  stepGamepad,
} from './gamepad';

const box = (left: number, top: number, width: number, height: number): Rect => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
});

function makePad(opts: {
  connected?: boolean;
  index?: number;
  pressed?: number[];
  axes?: number[];
}): GamepadLike {
  const buttons = Array.from({ length: 16 }, (_, i) => ({
    pressed: Boolean(opts.pressed?.includes(i)),
  }));
  return {
    connected: opts.connected ?? true,
    index: opts.index ?? 0,
    buttons,
    axes: opts.axes ?? [0, 0, 0, 0],
  };
}

describe('bigZoom', () => {
  it('scales to 1.5 at 1920 px and clamps between 1.25 and 2.5', () => {
    expect(bigZoom(1920)).toBe(1.5);
    expect(bigZoom(2560)).toBe(2);
    expect(bigZoom(1280)).toBe(1.25);
    expect(bigZoom(800)).toBe(1.25);
    expect(bigZoom(3840)).toBe(2.5);
    expect(bigZoom(0)).toBe(1.25);
  });
});

describe('nextFocus', () => {
  it('moves in all four directions across a grid', () => {
    const tl = box(0, 0, 100, 100);
    const tr = box(120, 0, 100, 100);
    const bl = box(0, 120, 100, 100);
    const br = box(120, 120, 100, 100);
    const all = [tl, tr, bl, br];

    expect(nextFocus(tl, all, 'right')).toBe(1);
    expect(nextFocus(tl, all, 'down')).toBe(2);
    expect(nextFocus(br, all, 'left')).toBe(2);
    expect(nextFocus(br, all, 'up')).toBe(1);
    expect(nextFocus(tl, all, 'left')).toBe(-1);
    expect(nextFocus(tl, all, 'up')).toBe(-1);
  });

  it('prefers overlap on the cross axis over a closer non-overlapping candidate', () => {
    const from = box(100, 0, 100, 40);
    const diagonalCloser = box(220, 50, 100, 40);
    const alignedFarther = box(100, 90, 100, 40);

    expect(nextFocus(from, [diagonalCloser, alignedFarther], 'down')).toBe(1);
  });

  it('picks the nearest aligned candidate and breaks ties by cross-axis center', () => {
    const wideHeader = box(0, 0, 340, 40);
    const leftCard = box(0, 60, 100, 150);
    const middleCard = box(120, 60, 100, 150);
    const rightCard = box(240, 60, 100, 150);
    const lowerRow = box(120, 240, 100, 150);

    expect(nextFocus(wideHeader, [leftCard, middleCard, rightCard, lowerRow], 'down')).toBe(1);
  });

  it('falls back to the nearest candidate when nothing overlaps on the cross axis', () => {
    const sidebarBottom = box(12, 600, 180, 40);
    const topRightCard = box(240, 100, 160, 200);
    const lowerCard = box(240, 420, 160, 150);

    expect(nextFocus(sidebarBottom, [topRightCard, lowerCard], 'right')).toBe(1);
  });

  it('ignores empty candidates, zero-size rects, and from itself', () => {
    const from = box(100, 100, 100, 40);
    expect(nextFocus(from, [], 'right')).toBe(-1);
    expect(nextFocus(from, [from, box(220, 100, 0, 40), box(220, 100, 50, 0)], 'right')).toBe(-1);
  });

  it('can step right from a wide row into a button nested on its right side', () => {
    const row = box(250, 100, 650, 80);
    const firstBtn = box(740, 120, 40, 40);
    const secondBtn = box(790, 120, 40, 40);

    expect(nextFocus(row, [firstBtn, secondBtn], 'right')).toBe(0);
    expect(nextFocus(firstBtn, [row, secondBtn], 'right')).toBe(1);
    expect(nextFocus(firstBtn, [row, secondBtn], 'left')).toBe(0);
  });
});

describe('readGamepadInput', () => {
  it('reads standard face, shoulder, center, D-pad and left stick inputs', () => {
    const dpadAndButtons = readGamepadInput([
      null,
      makePad({ connected: false, pressed: [0, 12] }),
      makePad({ index: 2, pressed: [0, 2, 4, 8, 9, 15] }),
    ]);
    expect(dpadAndButtons.direction).toBe('right');
    expect(dpadAndButtons.buttons).toEqual({
      a: true,
      b: false,
      x: true,
      y: false,
      lb: true,
      rb: false,
      start: true,
      view: true,
    });

    // Inside deadzone produces no direction.
    expect(readGamepadInput([makePad({ axes: [0.3, -0.4] })]).direction).toBeNull();
    // Dominant axis wins on diagonal tilt.
    expect(readGamepadInput([makePad({ axes: [0.6, -0.85] })]).direction).toBe('up');
    expect(readGamepadInput([makePad({ axes: [-0.8, 0.55] })]).direction).toBe('left');
  });
});

describe('stepGamepad', () => {
  it('fires one move on press, repeats after 400 ms, then every 120 ms', () => {
    const state = createPollState();
    const down = readGamepadInput([makePad({ pressed: [13] })]);
    const idle = readGamepadInput([makePad({})]);

    expect(stepGamepad(state, down, 1000)).toEqual(['down']);
    expect(stepGamepad(state, down, 1000 + REPEAT_DELAY_MS - 1)).toEqual([]);
    expect(stepGamepad(state, down, 1000 + REPEAT_DELAY_MS)).toEqual(['down']);
    expect(stepGamepad(state, down, 1000 + REPEAT_DELAY_MS + REPEAT_INTERVAL_MS - 1)).toEqual([]);
    expect(stepGamepad(state, down, 1000 + REPEAT_DELAY_MS + REPEAT_INTERVAL_MS)).toEqual(['down']);

    // Releasing and pressing again moves immediately and resets the initial delay.
    expect(stepGamepad(state, idle, 1600)).toEqual([]);
    expect(stepGamepad(state, down, 1650)).toEqual(['down']);
    expect(stepGamepad(state, down, 1650 + REPEAT_DELAY_MS - 1)).toEqual([]);
  });

  it('triggers non-directional buttons once per press without repeating', () => {
    const state = createPollState();
    const pressA = readGamepadInput([makePad({ pressed: [0] })]);
    const idle = readGamepadInput([makePad({})]);

    expect(stepGamepad(state, pressA, 0)).toEqual(['a']);
    expect(stepGamepad(state, pressA, 500)).toEqual([]);
    expect(stepGamepad(state, pressA, 1000)).toEqual([]);
    expect(stepGamepad(state, idle, 1100)).toEqual([]);
    expect(stepGamepad(state, pressA, 1200)).toEqual(['a']);
  });
});
