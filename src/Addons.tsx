import { openUrl } from '@tauri-apps/plugin-opener';
import { ArrowDown, ArrowUp, Plus, Puzzle, Share2, SlidersHorizontal, Trash2 } from 'lucide-preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  type AddonFocusTarget,
  type MoveDir,
  type ShareCodeState,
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
import * as api from './api';
import { friendlyError } from './pages';
import { dismissToast, toast } from './Toast';

function AddonLogo({ logo }: { logo: string | null }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [logo]);
  if (logo && !failed) {
    return (
      <img
        class="addon-logo"
        src={logo}
        alt=""
        width={40}
        height={40}
        loading="lazy"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span class="addon-logo addon-logo-fallback" aria-hidden="true">
      <Puzzle size={20} />
    </span>
  );
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // Fallback when async clipboard permission is unavailable.
  }
  const active = document.activeElement as HTMLElement | null;
  const el = document.createElement('textarea');
  el.value = text;
  el.setAttribute('readonly', '');
  el.style.position = 'fixed';
  el.style.opacity = '0';
  document.body.appendChild(el);
  el.select();
  const ok = document.execCommand('copy');
  el.remove();
  active?.focus();
  if (!ok) throw new Error('Could not copy to the clipboard.');
}

export function Addons(props: { signedIn: boolean; onSignIn: () => void }) {
  const [addons, setAddons] = useState<api.AddonInfo[] | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);

  const addBtnRef = useRef<HTMLButtonElement>(null);
  const shareBtnRef = useRef<HTMLButtonElement>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const pendingFocus = useRef<AddonFocusTarget | null>(null);
  const addonsRef = useRef<api.AddonInfo[] | null>(null);
  const busyRef = useRef(false);
  const loadSeq = useRef(0);

  const applyAddons = useCallback((list: api.AddonInfo[]) => {
    loadSeq.current++;
    addonsRef.current = list;
    setAddons(list);
    setError('');
  }, []);

  const beginChange = useCallback(() => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    dismissToast();
    return true;
  }, []);

  const endChange = useCallback(() => {
    busyRef.current = false;
    setBusy(false);
  }, []);

  const reload = useCallback(() => {
    if (!props.signedIn) {
      loadSeq.current++;
      addonsRef.current = null;
      setAddons(null);
      setError('');
      return;
    }
    const seq = ++loadSeq.current;
    setError('');
    api.addonList().then(
      (list) => {
        if (loadSeq.current !== seq) return;
        addonsRef.current = list;
        setAddons(list);
      },
      (err) => {
        if (loadSeq.current !== seq) return;
        const msg = friendlyError(err, 'Check your internet connection and try again.');
        if (addonsRef.current) toast(msg);
        else setError(msg);
      },
    );
  }, [props.signedIn]);

  useEffect(() => {
    addonsRef.current = null;
    setAddons(null);
    reload();
    return () => {
      loadSeq.current++;
    };
  }, [reload, attempt]);

  useEffect(() => {
    if (busy || !pendingFocus.current) return;
    const target = pendingFocus.current;
    pendingFocus.current = null;
    if (target.kind === 'move') {
      const row = rowRefs.current.get(target.url);
      row?.querySelector<HTMLButtonElement>(`button[data-move="${target.dir}"]:not(:disabled)`)?.focus();
    } else if (target.kind === 'row') {
      const row = rowRefs.current.get(target.url);
      const btn = row?.querySelector<HTMLButtonElement>('button:not(:disabled)');
      (btn ?? addBtnRef.current)?.focus();
    } else {
      addBtnRef.current?.focus();
    }
  }, [addons, busy]);

  const shareable = useMemo(() => shareableAddons(addons ?? []), [addons]);

  const handleUndo = useCallback(async () => {
    if (!beginChange()) return;
    try {
      const restored = await api.addonsUndo();
      applyAddons(restored);
      toast('Restored your addons.');
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err ?? '')).replace(/^Error:\s*/i, '').trim();
      toast(msg || 'Could not undo.');
      reload();
    } finally {
      endChange();
    }
  }, [applyAddons, beginChange, endChange, reload]);

  const handleRemove = useCallback(
    async (addon: api.AddonInfo) => {
      if (!beginChange()) return;
      const before = addonsRef.current ?? [];
      try {
        const next = await api.addonRemove(addon.url);
        pendingFocus.current = focusAfterRemove(before, next, addon.url);
        applyAddons(next);
        toast(`Removed ${addon.name}.`, () => void handleUndo());
      } catch (err) {
        toast(friendlyError(err, 'Try again in a moment.'));
      } finally {
        endChange();
      }
    },
    [applyAddons, beginChange, endChange, handleUndo],
  );

  const handleMove = useCallback(
    async (url: string, to: number, dir: MoveDir) => {
      if (!beginChange()) return;
      try {
        const next = await api.addonMove(url, to);
        pendingFocus.current = focusAfterMove(next, url, dir);
        applyAddons(next);
      } catch (err) {
        toast(friendlyError(err, 'Try again in a moment.'));
      } finally {
        endChange();
      }
    },
    [applyAddons, beginChange, endChange],
  );

  const closeAdd = useCallback(() => {
    setAddOpen(false);
    queueMicrotask(() => addBtnRef.current?.focus());
  }, []);

  const closeShare = useCallback(() => {
    setShareOpen(false);
    queueMicrotask(() => shareBtnRef.current?.focus());
  }, []);

  if (!props.signedIn) {
    return (
      <div class="empty">
        <Puzzle size={34} />
        <h1>Sign in to manage your addons</h1>
        <p class="note">Your addons stay synced with your Stremio account.</p>
        <button type="button" class="button primary" onClick={props.onSignIn}>
          Sign in
        </button>
      </div>
    );
  }

  if (error && !addons) {
    return (
      <div class="empty">
        <Puzzle size={34} />
        <h1>Your addons can't be shown</h1>
        <p class="note">{error}</p>
        <button type="button" class="button" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <div class="addons-page">
      <header class="addons-head">
        <div class="addons-head-info">
          <h1>Addons</h1>
          <p class="note">Home rows and sources follow the order of this list.</p>
        </div>
        <div class="addons-head-actions">
          <button
            ref={shareBtnRef}
            type="button"
            class="button"
            disabled={!addons || shareable.length === 0 || busy}
            onClick={() => setShareOpen(true)}
          >
            <Share2 size={16} />
            Share
          </button>
          <button
            ref={addBtnRef}
            type="button"
            class="button primary"
            disabled={!addons || busy}
            onClick={() => setAddOpen(true)}
          >
            <Plus size={16} />
            Add addon
          </button>
        </div>
      </header>

      {!addons && (
        <div class="addons-list" aria-busy="true">
          {[0, 1, 2, 3].map((n) => (
            <div key={n} class="addon-row addon-skel" aria-hidden="true">
              <div class="addon-logo skeleton pulse" />
              <div class="addon-info">
                <div class="skeleton pulse addon-skel-title" />
                <div class="skeleton pulse addon-skel-line" />
              </div>
            </div>
          ))}
        </div>
      )}

      {addons && addons.length === 0 && (
        <div class="empty compact-empty">
          <Puzzle size={34} />
          <h1>No addons installed</h1>
          <p class="note">Paste an addon link or a share code to add one.</p>
          <button type="button" class="button primary" disabled={busy} onClick={() => setAddOpen(true)}>
            Add addon
          </button>
        </div>
      )}

      {addons && addons.length > 0 && (
        <div class="addons-list" role="list">
          {addons.map((addon, idx) => {
            const kindsText = formatKinds(addon.kinds);
            return (
              <div
                key={addon.url}
                ref={(el) => {
                  if (el) rowRefs.current.set(addon.url, el);
                  else rowRefs.current.delete(addon.url);
                }}
                class="addon-row"
                role="listitem"
              >
                <AddonLogo logo={addon.logo} />
                <div class="addon-info">
                  <div class="addon-title-line">
                    <strong class="addon-name" title={addon.name}>
                      {addon.name}
                    </strong>
                    {addon.version && <span class="addon-version">{addon.version}</span>}
                  </div>
                  {addon.description && (
                    <p class="addon-desc" title={addon.description}>
                      {addon.description}
                    </p>
                  )}
                  {kindsText && <p class="addon-kinds">{kindsText}</p>}
                </div>
                <div class="addon-actions">
                  <button
                    type="button"
                    class="icon-button"
                    data-move="up"
                    title="Move up"
                    aria-label={`Move ${addon.name} up`}
                    disabled={busy || idx === 0}
                    onClick={() => void handleMove(addon.url, idx - 1, 'up')}
                  >
                    <ArrowUp size={16} />
                  </button>
                  <button
                    type="button"
                    class="icon-button"
                    data-move="down"
                    title="Move down"
                    aria-label={`Move ${addon.name} down`}
                    disabled={busy || idx === addons.length - 1}
                    onClick={() => void handleMove(addon.url, idx + 1, 'down')}
                  >
                    <ArrowDown size={16} />
                  </button>
                  {addon.configureUrl && (
                    <button
                      type="button"
                      class="icon-button addon-configure"
                      title="Configure"
                      aria-label={`Configure ${addon.name}`}
                      onClick={() =>
                        void openUrl(addon.configureUrl!).catch((err) =>
                          toast(friendlyError(err, 'Try again in a moment.')),
                        )
                      }
                    >
                      <SlidersHorizontal size={16} />
                    </button>
                  )}
                  {!addon.isProtected && (
                    <button
                      type="button"
                      class="icon-button danger-btn addon-remove"
                      title="Remove"
                      aria-label={`Remove ${addon.name}`}
                      disabled={busy}
                      onClick={() => void handleRemove(addon)}
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {addOpen && (
        <AddAddonDialog
          onChangeStart={beginChange}
          onChangeEnd={endChange}
          onInstalled={(next) => {
            if (next) applyAddons(next);
            else reload();
          }}
          onClose={closeAdd}
        />
      )}

      {shareOpen && addons && (
        <ShareAddonsDialog
          addons={shareable}
          onClose={closeShare}
        />
      )}
    </div>
  );
}

function AddAddonDialog(props: {
  onChangeStart: () => boolean;
  onChangeEnd: () => void;
  onInstalled: (next?: api.AddonInfo[]) => void;
  onClose: () => void;
}) {
  const [input, setInput] = useState('');
  const [looking, setLooking] = useState(false);
  const [found, setFound] = useState<api.AddonInfo | null>(null);
  const [shared, setShared] = useState<api.SharedAddon[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState('');
  const [installing, setInstalling] = useState(false);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const lookSeq = useRef(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!installing) props.onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [installing, props.onClose]);

  useEffect(() => {
    const kind = classifyAddonInput(input);
    const seq = ++lookSeq.current;
    setError('');
    setFound(null);
    setShared(null);
    if (kind === 'empty') {
      setLooking(false);
      return;
    }
    if (kind === 'unknown') {
      setLooking(false);
      const t = window.setTimeout(() => {
        if (lookSeq.current === seq) {
          setError('Paste an https:// or stremio:// addon link, or a velocine-addons: share code.');
        }
      }, 350);
      return () => clearTimeout(t);
    }
    setLooking(true);
    const delay = kind === 'share' ? 120 : 220;
    const t = window.setTimeout(() => {
      if (kind === 'share') {
        api.addonsShareRead(input).then(
          (items) => {
            if (lookSeq.current !== seq) return;
            setLooking(false);
            setShared(items);
            setSelected(defaultImportSelection(items));
          },
          (err) => {
            if (lookSeq.current !== seq) return;
            setLooking(false);
            setError(String(err));
          },
        );
      } else {
        api.addonLook(input.trim()).then(
          (info) => {
            if (lookSeq.current !== seq) return;
            setLooking(false);
            setFound(info);
          },
          (err) => {
            if (lookSeq.current !== seq) return;
            setLooking(false);
            setError(String(err));
          },
        );
      }
    }, delay);
    return () => clearTimeout(t);
  }, [input]);

  const toggleShared = (url: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(url)) next.delete(url);
      else next.add(url);
      return next;
    });
  };

  const installLink = async () => {
    if (!found || installing || !props.onChangeStart()) return;
    setInstalling(true);
    setError('');
    try {
      const next = await api.addonAdd(found.url);
      props.onInstalled(next);
      props.onClose();
      toast(`Installed ${found.name}.`);
    } catch (err) {
      setError(String(err));
      setInstalling(false);
    } finally {
      props.onChangeEnd();
    }
  };

  const selectedShared = useMemo(
    () => (shared ?? []).filter((item) => !item.installed && selected.has(item.url)),
    [shared, selected],
  );

  const installShare = async () => {
    if (!selectedShared.length || installing || !props.onChangeStart()) return;
    setInstalling(true);
    setError('');
    try {
      const res = await api.addonsInstall(
        selectedShared.map((i) => i.url),
        selectedShared.map((i) => i.name),
      );
      props.onInstalled();
      props.onClose();
      toast(installSummaryToast(res));
    } catch (err) {
      setError(String(err));
      setInstalling(false);
    } finally {
      props.onChangeEnd();
    }
  };

  return (
    <div
      class="veil confirm-veil"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !installing) props.onClose();
      }}
    >
      <div class="confirm-dialog addon-dialog" role="dialog" aria-modal="true" aria-labelledby="add-addon-title">
        <h2 id="add-addon-title">Add addon</h2>
        <label class="field">
          <span>Paste an addon link or a share code</span>
          <textarea
            ref={inputRef}
            class="addon-input"
            rows={2}
            spellcheck={false}
            placeholder="Paste an addon link or a share code"
            value={input}
            disabled={installing}
            onInput={(e) => setInput(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                if (found) {
                  e.preventDefault();
                  void installLink();
                } else if (selectedShared.length > 0) {
                  e.preventDefault();
                  void installShare();
                }
              }
            }}
          />
        </label>

        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}

        {looking && (
          <div class="addon-found addon-skel" aria-busy="true" aria-hidden="true">
            <div class="addon-logo skeleton pulse" />
            <div class="addon-info">
              <div class="skeleton pulse addon-skel-title" />
              <div class="skeleton pulse addon-skel-line" />
            </div>
          </div>
        )}

        {found && (
          <div class="addon-found">
            <AddonLogo logo={found.logo} />
            <div class="addon-info">
              <div class="addon-title-line">
                <strong class="addon-name" title={found.name}>
                  {found.name}
                </strong>
                {found.version && <span class="addon-version">{found.version}</span>}
              </div>
              {found.description && <p class="addon-desc">{found.description}</p>}
              {found.kinds.length > 0 && <p class="addon-kinds">{formatKinds(found.kinds)}</p>}
            </div>
          </div>
        )}

        {shared && (
          <div class="addon-dialog-list" role="group" aria-label="Addons in share code">
            {shared.map((item) => (
              <label key={item.url} class={`addon-check-row ${item.installed ? 'is-installed' : ''}`}>
                <input
                  type="checkbox"
                  checked={!item.installed && selected.has(item.url)}
                  disabled={item.installed || installing}
                  onChange={() => toggleShared(item.url)}
                />
                <div class="addon-check-info">
                  <strong class="addon-name" title={item.name}>
                    {item.name}
                  </strong>
                </div>
                {item.installed && <span class="addon-installed-tag">Installed</span>}
              </label>
            ))}
          </div>
        )}

        <div class="confirm-actions">
          <button type="button" class="button" disabled={installing} onClick={props.onClose}>
            Cancel
          </button>
          {found && (
            <button
              type="button"
              class="button primary"
              disabled={installing}
              onClick={() => void installLink()}
            >
              Install
            </button>
          )}
          {shared && (
            <button
              type="button"
              class="button primary"
              disabled={installing || selectedShared.length === 0}
              onClick={() => void installShare()}
            >
              {installButtonLabel(selectedShared.length)}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function ShareAddonsDialog(props: { addons: api.AddonInfo[]; onClose: () => void }) {
  const [selected, setSelected] = useState<Set<string>>(() => defaultShareSelection(props.addons));
  const [codeState, setCodeState] = useState<ShareCodeState | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  const copyBtnRef = useRef<HTMLButtonElement>(null);
  const firstCheckRef = useRef<HTMLInputElement>(null);
  const genSeq = useRef(0);

  const selectedUrls = useMemo(
    () => props.addons.filter((a) => selected.has(a.url)).map((a) => a.url),
    [props.addons, selected],
  );
  const selectionKey = useMemo(() => shareSelectionKey(selectedUrls), [selectedUrls]);
  const code = matchingShareCode(codeState, selectedUrls);

  useEffect(() => {
    const btn = copyBtnRef.current;
    if (btn && !btn.disabled) btn.focus();
    else firstCheckRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        props.onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [props.onClose]);

  // Pre-generate the code whenever selection changes so clicking Copy stays within the user gesture.
  useEffect(() => {
    const seq = ++genSeq.current;
    setCodeState(null);
    setCopied(false);
    setError('');
    if (selectedUrls.length === 0) return;
    api.addonsShare(selectedUrls).then(
      (c) => {
        if (genSeq.current === seq) setCodeState({ key: selectionKey, code: c });
      },
      (err) => {
        if (genSeq.current === seq) setError(String(err));
      },
    );
    return () => {
      genSeq.current++;
    };
  }, [selectedUrls, selectionKey]);

  const toggle = (url: string) => {
    setCodeState(null);
    setCopied(false);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(url)) next.delete(url);
      else next.add(url);
      return next;
    });
  };

  const handleCopy = async () => {
    if (!code) return;
    setError('');
    try {
      await copyText(code);
      setCopied(true);
    } catch (err) {
      setError(String(err));
    }
  };

  return (
    <div
      class="veil confirm-veil"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div class="confirm-dialog addon-dialog" role="dialog" aria-modal="true" aria-labelledby="share-addons-title">
        <h2 id="share-addons-title">Share addons</h2>
        <p class="note">Send the code to someone. They paste it in Velocine under Add addon.</p>

        <div class="addon-dialog-list" role="group" aria-label="Addons to share">
          {props.addons.map((addon, idx) => (
            <label key={addon.url} class="addon-check-row">
              <input
                ref={idx === 0 ? firstCheckRef : undefined}
                type="checkbox"
                checked={selected.has(addon.url)}
                onChange={() => toggle(addon.url)}
              />
              <div class="addon-check-info">
                <strong class="addon-name" title={addon.name}>
                  {addon.name}
                </strong>
                {addon.personal && (
                  <span class="addon-personal-note">
                    Has your own settings. It may include your private key.
                  </span>
                )}
              </div>
            </label>
          ))}
        </div>

        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}

        <div class="confirm-actions">
          <button type="button" class="button" onClick={props.onClose}>
            Close
          </button>
          <button
            ref={copyBtnRef}
            type="button"
            class="button primary"
            disabled={!code}
            onClick={() => void handleCopy()}
          >
            {copied ? 'Copied' : 'Copy code'}
          </button>
        </div>
      </div>
    </div>
  );
}
