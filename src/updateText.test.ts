import { describe, expect, it } from 'vitest';
import { updateStage } from './updateText';

describe('updateStage', () => {
  it('returns installing whenever installing is true', () => {
    expect(updateStage({ version: '0.4.0', ready: false }, null, true)).toEqual({
      stage: 'installing',
      label: 'Installing…',
    });
    expect(updateStage({ version: '0.4.0', ready: true }, 100, true)).toEqual({
      stage: 'installing',
      label: 'Installing…',
    });
  });

  it('returns ready when the installer is ready and not yet installing', () => {
    expect(updateStage({ version: '0.4.0', ready: true }, null, false)).toEqual({
      stage: 'ready',
      label: 'Restart to update',
    });
    expect(updateStage({ version: '0.4.0', ready: true }, 42, false)).toEqual({
      stage: 'ready',
      label: 'Restart to update',
    });
  });

  it('returns downloading with capped percent when percent is present', () => {
    expect(updateStage({ version: '0.4.0', ready: false }, 0, false)).toEqual({
      stage: 'downloading',
      label: 'Downloading…',
    });
    expect(updateStage({ version: '0.4.0', ready: false }, 1, false)).toEqual({
      stage: 'downloading',
      label: 'Downloading 1%',
    });
    expect(updateStage({ version: '0.4.0', ready: false }, 42, false)).toEqual({
      stage: 'downloading',
      label: 'Downloading 42%',
    });
    expect(updateStage({ version: '0.4.0', ready: false }, 100, false)).toEqual({
      stage: 'downloading',
      label: 'Downloading 100%',
    });
    expect(updateStage({ version: '0.4.0', ready: false }, 125, false)).toEqual({
      stage: 'downloading',
      label: 'Downloading 100%',
    });
  });

  it('returns available with the target version otherwise', () => {
    expect(updateStage({ version: '0.4.0', ready: false }, null, false)).toEqual({
      stage: 'available',
      label: 'Update to 0.4.0',
    });
  });
});
