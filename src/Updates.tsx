import { getCurrentWindow } from '@tauri-apps/api/window';
import { Download, RotateCw } from 'lucide-preact';
import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { toast } from './Toast';
import { updateStage } from './updateText';

const RAIL_RING_RADIUS = 7;
const RAIL_RING_CIRC = 2 * Math.PI * RAIL_RING_RADIUS;

export interface UpdatesStore {
  update: api.UpdateInfo | null;
  checking: boolean;
  installing: boolean;
  percent: number | null;
  automatic: boolean;
  /** The version the user was told about and hasn't put off. */
  asking: boolean;
  check: () => Promise<void>;
  next: () => Promise<void>;
  later: () => void;
}

/** Looks for a new version at start and when the app comes to the front (the app answers from memory for six hours). */
export function useUpdates(automatic: boolean): UpdatesStore {
  const [update, setUpdate] = useState<api.UpdateInfo | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [percent, setPercent] = useState<number | null>(null);
  const [putOff, setPutOff] = useState('');
  const versionRef = useRef<string | undefined>(undefined);
  const percentRef = useRef<number | null>(null);
  percentRef.current = percent;

  const applyFound = useCallback((found: api.UpdateInfo | null) => {
    if (found?.version !== versionRef.current) {
      versionRef.current = found?.version;
      setPercent(null);
    }
    setUpdate(found);
  }, []);

  useEffect(() => {
    const look = () => void api.checkUpdate(false).then(applyFound, () => {});
    look();
    const stop = getCurrentWindow().onFocusChanged(({ payload }) => payload && look());
    return () => void stop.then((s) => s());
  }, [applyFound]);

  useEffect(() => {
    const stop = api.onUpdateProgress(setPercent);
    return () => void stop.then((s) => s());
  }, []);

  const download = useCallback(
    async (ver: string, reportError: boolean) => {
      setPercent(0);
      try {
        await api.downloadUpdate();
        setUpdate((u) => (u?.version === ver ? { ...u, ready: true } : u));
        toast(
          automatic
            ? `Velocine ${ver} is ready. It installs when you close the app.`
            : `Velocine ${ver} is ready. Restart to update.`,
        );
      } catch (e) {
        if (reportError) toast(String(e));
        setPercent(null);
      }
    },
    [automatic],
  );

  const version = update?.version;
  const ready = update?.ready;
  useEffect(() => {
    if (!automatic || !version || ready || percentRef.current !== null) return;
    void download(version, false);
  }, [automatic, version, ready, download]);

  const check = useCallback(async () => {
    setChecking(true);
    try {
      const found = await api.checkUpdate(true);
      applyFound(found);
      setPutOff('');
      if (!found) toast('You have the latest version');
    } catch (e) {
      toast(String(e));
    } finally {
      setChecking(false);
    }
  }, [applyFound]);

  const next = useCallback(async () => {
    if (!update) return;
    const { stage } = updateStage(update, percent, installing);
    if (stage === 'available') {
      await download(update.version, true);
    } else if (stage === 'ready') {
      setInstalling(true);
      try {
        await api.installUpdate();
      } catch (e) {
        toast(String(e));
        setInstalling(false);
      }
    }
  }, [update, percent, installing, download]);

  return {
    update,
    checking,
    installing,
    percent,
    automatic,
    asking: !automatic && !!version && putOff !== version,
    check,
    next,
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
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        updates.later();
      }}
    >
      <div class="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="update-title" aria-describedby="update-body">
        <h2 id="update-title">Velocine {updates.update.version} is available</h2>
        <p id="update-body">It downloads in the background. Velocine asks you to restart when it's ready.</p>
        {updates.update.notes && <p class="update-notes">{updates.update.notes}</p>}
        <div class="confirm-actions">
          <button type="button" class="button" onClick={updates.later}>Later</button>
          <button
            ref={button}
            type="button"
            class="button primary"
            onClick={() => {
              updates.later();
              void updates.next();
            }}
          >
            Update
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Side-rail item shown whenever an update is available, downloading, or ready to install. */
export function UpdateRailItem({
  updates,
  narrow,
  onOpenSettings,
}: {
  updates: UpdatesStore;
  narrow: boolean;
  onOpenSettings: () => void;
}) {
  if (!updates.update) return null;
  const { stage, label } = updateStage(updates.update, updates.percent, updates.installing);
  const known = updates.percent !== null && updates.percent > 0;
  const ratio = known ? Math.min(100, updates.percent!) / 100 : 0.3;
  const dashOffset = RAIL_RING_CIRC * (1 - ratio);

  return (
    <button
      type="button"
      class="rail-update"
      title={narrow ? label : undefined}
      aria-label={label}
      onClick={() => {
        if (stage === 'downloading') onOpenSettings();
        else if (stage !== 'installing') void updates.next();
      }}
    >
      {stage === 'downloading' ? (
        <svg class="dl-ring" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
          <circle class="dl-ring-track" cx="9" cy="9" r={RAIL_RING_RADIUS} />
          <circle
            class={`dl-ring-fill ${known ? '' : 'unknown'}`}
            cx="9"
            cy="9"
            r={RAIL_RING_RADIUS}
            stroke-dasharray={RAIL_RING_CIRC}
            stroke-dashoffset={dashOffset}
            transform="rotate(-90 9 9)"
          />
        </svg>
      ) : stage === 'available' ? (
        <Download size={18} aria-hidden="true" />
      ) : (
        <RotateCw size={18} aria-hidden="true" />
      )}
      <span>{label}</span>
    </button>
  );
}

/** The About rows in Settings. */
export function UpdateRow({ version, updates }: { version: string; updates: UpdatesStore }) {
  const { update } = updates;
  const info = update ? updateStage(update, updates.percent, updates.installing) : null;
  const busy = info?.stage === 'downloading' || info?.stage === 'installing';
  return (
    <div class="row">
      <div>
        <strong>Velocine {version}</strong>
        {update && (
          <p class="note">
            {update.ready
              ? `Velocine ${update.version} is ready. ${updates.automatic ? 'It installs when you close the app.' : 'Restart to update.'}`
              : `Velocine ${update.version} is available.`}
          </p>
        )}
        <p class="note">An independent app. Not made or endorsed by Stremio. Video is played by libmpv.</p>
      </div>
      {update && info ? (
        <button class="button primary update-button" disabled={busy} onClick={() => void updates.next()}>
          {info.label}
        </button>
      ) : (
        <button class="button" disabled={updates.checking} onClick={() => void updates.check()}>
          {updates.checking ? 'Checking…' : 'Check for updates'}
        </button>
      )}
    </div>
  );
}
