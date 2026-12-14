import { getCurrentWindow } from '@tauri-apps/api/window';
import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { toast } from './Toast';

export interface UpdatesStore {
  update: api.UpdateInfo | null;
  checking: boolean;
  installing: boolean;
  /** The version the user was told about and hasn't put off. */
  asking: boolean;
  check: () => Promise<void>;
  install: () => Promise<void>;
  later: () => void;
}

/** Looks for a new version at start and when the app comes to the front (the app answers from memory for six hours). */
export function useUpdates(automatic: boolean): UpdatesStore {
  const [update, setUpdate] = useState<api.UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [putOff, setPutOff] = useState('');

  useEffect(() => {
    const look = () => void api.checkUpdate(false).then(setUpdate, () => {});
    look();
    const stop = getCurrentWindow().onFocusChanged(({ payload }) => payload && look());
    return () => void stop.then((s) => s());
  }, []);

  const version = update?.version;
  const ready = update?.ready;
  useEffect(() => {
    if (!automatic || !version || ready) return;
    api.downloadUpdate().then(
      () => {
        setUpdate((u) => (u?.version === version ? { ...u, ready: true } : u));
        toast(`Velocine ${version} is ready. It installs when you close the app.`);
      },
      () => {},
    );
  }, [automatic, version, ready]);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      const found = await api.checkUpdate(true);
      setUpdate(found);
      setPutOff('');
      if (!found) toast('You have the latest version');
    } catch (e) {
      toast(String(e));
    } finally {
      setChecking(false);
    }
  }, []);

  const install = useCallback(async () => {
    setInstalling(true);
    try {
      await api.installUpdate();
    } catch (e) {
      toast(String(e));
      setInstalling(false);
    }
  }, []);

  return {
    update,
    checking,
    installing,
    asking: !automatic && !!version && putOff !== version,
    check,
    install,
    later: () => setPutOff(version ?? ''),
  };
}

export function UpdateDialog({ updates }: { updates: UpdatesStore }) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (updates.asking) button.current?.focus();
  }, [updates.asking]);
  if (!updates.asking || !updates.update) return null;

  return createPortal(
    <div
      class="veil confirm-veil"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || updates.installing) return;
        e.stopPropagation();
        updates.later();
      }}
    >
      <div class="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="update-title" aria-describedby="update-body">
        <h2 id="update-title">Velocine {updates.update.version} is available</h2>
        <p id="update-body">Velocine closes, updates and opens again. Downloads go on from where they stopped.</p>
        {updates.update.notes && <p class="update-notes">{updates.update.notes}</p>}
        <div class="confirm-actions">
          <button type="button" class="button" disabled={updates.installing} onClick={updates.later}>Later</button>
          <button ref={button} type="button" class="button primary" disabled={updates.installing} onClick={() => void updates.install()}>
            {updates.installing ? 'Updating…' : 'Update'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** The About rows in Settings. */
export function UpdateRow({ version, updates }: { version: string; updates: UpdatesStore }) {
  const { update } = updates;
  return (
    <div class="row">
      <div>
        <strong>Velocine {version}</strong>
        {update && (
          <p class="note">
            {update.ready
              ? `Velocine ${update.version} is ready. It installs when you close the app.`
              : `Velocine ${update.version} is available.`}
          </p>
        )}
        <p class="note">An independent app. Not made or endorsed by Stremio. Video is played by libmpv.</p>
      </div>
      {update ? (
        <button class="button primary" disabled={updates.installing} onClick={() => void updates.install()}>
          {updates.installing ? 'Updating…' : 'Update now'}
        </button>
      ) : (
        <button class="button" disabled={updates.checking} onClick={() => void updates.check()}>
          {updates.checking ? 'Checking…' : 'Check for updates'}
        </button>
      )}
    </div>
  );
}
