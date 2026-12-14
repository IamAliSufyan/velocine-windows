/** Pure helpers for the Addons page and its dialogs. */

import type { AddonInfo, InstallResult, SharedAddon } from './api';

export type AddonInputKind = 'empty' | 'share' | 'link' | 'unknown';

export function classifyAddonInput(raw: string): AddonInputKind {
  const trimmed = raw.trim();
  if (!trimmed) return 'empty';
  if (raw.includes('velocine-addons:')) return 'share';
  if (/^(https?|stremio):\/\//i.test(trimmed)) return 'link';
  return 'unknown';
}

export function shareableAddons(addons: readonly AddonInfo[]): AddonInfo[] {
  return addons.filter((a) => !a.isProtected);
}

/** Non-protected addons without personal settings start checked. */
export function defaultShareSelection(addons: readonly AddonInfo[]): Set<string> {
  return new Set(addons.filter((a) => !a.isProtected && !a.personal).map((a) => a.url));
}

export function defaultImportSelection(items: readonly SharedAddon[]): Set<string> {
  return new Set(items.filter((a) => !a.installed).map((a) => a.url));
}

export function formatKinds(kinds: readonly string[]): string {
  return kinds.join(' · ');
}

export function installButtonLabel(count: number): string {
  return count === 1 ? 'Install 1 addon' : `Install ${count} addons`;
}

export function installSummaryToast(res: InstallResult): string {
  const parts: string[] = [];
  if (res.added > 0) {
    parts.push(`${res.added} ${res.added === 1 ? 'addon' : 'addons'} installed.`);
  }
  if (res.kept > 0) {
    const subj = res.added > 0 ? `${res.kept}` : `${res.kept} ${res.kept === 1 ? 'addon' : 'addons'}`;
    parts.push(`${subj} ${res.kept === 1 ? 'was' : 'were'} already there.`);
  }
  if (res.failed.length > 0) {
    parts.push(`${parts.length > 0 ? 'Failed' : 'Could not install'}: ${res.failed.join(', ')}.`);
  }
  return parts.join(' ') || 'Nothing new to install.';
}

export interface ShareCodeState {
  key: string;
  code: string;
}

export function shareSelectionKey(urls: readonly string[]): string {
  return JSON.stringify(urls);
}

/** Returns the share code only when it belongs to exactly the current non-empty selection. */
export function matchingShareCode(state: ShareCodeState | null, urls: readonly string[]): string {
  if (!state || urls.length === 0) return '';
  return state.key === shareSelectionKey(urls) ? state.code : '';
}

export type MoveDir = 'up' | 'down';

export type AddonFocusTarget =
  | { kind: 'move'; url: string; dir: MoveDir }
  | { kind: 'row'; url: string }
  | { kind: 'add' };

export function focusAfterMove(next: readonly AddonInfo[], url: string, dir: MoveDir): AddonFocusTarget | null {
  const idx = next.findIndex((a) => a.url === url);
  if (idx === -1 || next.length <= 1) return null;
  if (dir === 'up') return { kind: 'move', url, dir: idx === 0 ? 'down' : 'up' };
  return { kind: 'move', url, dir: idx === next.length - 1 ? 'up' : 'down' };
}

export function focusAfterRemove(
  before: readonly AddonInfo[],
  next: readonly AddonInfo[],
  removedUrl: string,
): AddonFocusTarget {
  const idx = before.findIndex((a) => a.url === removedUrl);
  const nextRow = idx >= 0 ? next[idx] : undefined;
  return nextRow ? { kind: 'row', url: nextRow.url } : { kind: 'add' };
}
