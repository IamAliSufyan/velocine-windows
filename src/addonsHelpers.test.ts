import { describe, expect, it } from 'vitest';
import type { AddonInfo, SharedAddon } from './api';
import {
  classifyAddonInput,
  defaultImportSelection,
  defaultShareSelection,
  focusAfterMove,
  focusAfterRemove,
  formatKinds,
  installButtonLabel,
  installSummaryToast,
  matchingShareCode,
  shareSelectionKey,
  shareableAddons,
} from './addonsHelpers';

const makeAddon = (over: Partial<AddonInfo> = {}): AddonInfo => ({
  url: 'https://a.example/manifest.json',
  name: 'Alpha',
  version: '1.0.0',
  description: null,
  logo: null,
  kinds: ['Catalogs'],
  isProtected: false,
  configureUrl: null,
  personal: false,
  ...over,
});

describe('addonsHelpers', () => {
  it('classifies pasted addon links and share codes', () => {
    expect(classifyAddonInput('')).toBe('empty');
    expect(classifyAddonInput('   \n  ')).toBe('empty');
    expect(classifyAddonInput('https://v3-cinemeta.strem.io/manifest.json')).toBe('link');
    expect(classifyAddonInput('stremio://v3-cinemeta.strem.io/manifest.json')).toBe('link');
    expect(classifyAddonInput('http://127.0.0.1:7000')).toBe('link');
    expect(classifyAddonInput('Here you go:\nvelocine-addons:eyJ2IjoxfQ')).toBe('share');
    expect(classifyAddonInput('just some text')).toBe('unknown');
  });

  it('excludes protected addons from share and leaves personal ones unchecked', () => {
    const list = [
      makeAddon({ url: 'https://prot.example/manifest.json', isProtected: true }),
      makeAddon({ url: 'https://plain.example/manifest.json', personal: false }),
      makeAddon({ url: 'https://priv.example/key=123/manifest.json', personal: true }),
    ];
    expect(shareableAddons(list).map((a) => a.url)).toEqual([
      'https://plain.example/manifest.json',
      'https://priv.example/key=123/manifest.json',
    ]);
    expect([...defaultShareSelection(list)]).toEqual(['https://plain.example/manifest.json']);
  });

  it('selects only non-installed addons from a share code', () => {
    const shared: SharedAddon[] = [
      { url: 'https://a.example/manifest.json', name: 'A', personal: false, installed: true },
      { url: 'https://b.example/manifest.json', name: 'B', personal: false, installed: false },
      { url: 'https://c.example/key=1/manifest.json', name: 'C', personal: true, installed: false },
    ];
    expect([...defaultImportSelection(shared)]).toEqual([
      'https://b.example/manifest.json',
      'https://c.example/key=1/manifest.json',
    ]);
  });

  it('formats kinds, install button labels, and result toasts', () => {
    expect(formatKinds(['Catalogs', 'Subtitles'])).toBe('Catalogs · Subtitles');
    expect(installButtonLabel(1)).toBe('Install 1 addon');
    expect(installButtonLabel(4)).toBe('Install 4 addons');
    expect(installSummaryToast({ added: 1, kept: 0, failed: [] })).toBe('1 addon installed.');
    expect(installSummaryToast({ added: 3, kept: 1, failed: [] })).toBe('3 addons installed. 1 was already there.');
    expect(installSummaryToast({ added: 1, kept: 2, failed: [] })).toBe('1 addon installed. 2 were already there.');
    expect(installSummaryToast({ added: 0, kept: 1, failed: [] })).toBe('1 addon was already there.');
    expect(installSummaryToast({ added: 0, kept: 2, failed: [] })).toBe('2 addons were already there.');
    expect(installSummaryToast({ added: 2, kept: 0, failed: ['Broken'] })).toBe('2 addons installed. Failed: Broken.');
    expect(installSummaryToast({ added: 2, kept: 1, failed: ['Broken'] })).toBe(
      '2 addons installed. 1 was already there. Failed: Broken.',
    );
    expect(installSummaryToast({ added: 0, kept: 1, failed: ['Broken'] })).toBe(
      '1 addon was already there. Failed: Broken.',
    );
    expect(installSummaryToast({ added: 0, kept: 0, failed: ['A', 'B'] })).toBe('Could not install: A, B.');
    expect(installSummaryToast({ added: 0, kept: 0, failed: [] })).toBe('Nothing new to install.');
  });

  it('returns a share code only when it matches the exact current selection', () => {
    const withPersonal = ['https://plain.example/manifest.json', 'https://priv.example/key=1/manifest.json'];
    const withoutPersonal = ['https://plain.example/manifest.json'];
    const state = { key: shareSelectionKey(withPersonal), code: 'velocine-addons:with-secret' };

    expect(matchingShareCode(state, withPersonal)).toBe('velocine-addons:with-secret');
    expect(matchingShareCode(state, withoutPersonal)).toBe('');
    expect(matchingShareCode(state, [])).toBe('');
    expect(matchingShareCode(null, withoutPersonal)).toBe('');
  });

  it('picks focus targets after move and remove', () => {
    const a = makeAddon({ url: 'https://a.example/manifest.json' });
    const b = makeAddon({ url: 'https://b.example/manifest.json' });
    const c = makeAddon({ url: 'https://c.example/manifest.json' });

    expect(focusAfterMove([a, b, c], b.url, 'up')).toEqual({ kind: 'move', url: b.url, dir: 'up' });
    expect(focusAfterMove([b, a, c], b.url, 'up')).toEqual({ kind: 'move', url: b.url, dir: 'down' });
    expect(focusAfterMove([a, b, c], b.url, 'down')).toEqual({ kind: 'move', url: b.url, dir: 'down' });
    expect(focusAfterMove([a, c, b], b.url, 'down')).toEqual({ kind: 'move', url: b.url, dir: 'up' });
    expect(focusAfterMove([a], a.url, 'up')).toBeNull();

    expect(focusAfterRemove([a, b, c], [a, c], b.url)).toEqual({ kind: 'row', url: c.url });
    expect(focusAfterRemove([a, b, c], [a, b], c.url)).toEqual({ kind: 'add' });
  });
});
