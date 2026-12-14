import {
  ChevronDown,
  ChevronRight,
  Film,
  FolderOpen,
  Pause,
  Play,
  RotateCcw,
  Trash2,
} from 'lucide-preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type * as api from './api';
import {
  bulkButtonAction,
  formatEpisodeSubtitle,
  formatHeaderSummary,
  formatProgressLine,
  formatSeriesGroupMeta,
  formatSeriesGroupSummary,
  groupDownloads,
  hasFinishedDownloads,
  plainDownloadError,
  progressRatio,
  type SeriesDownloadGroup,
  seriesGroupProgressRatio,
} from './downloadsText';
import { Menu, type MenuAnchor, type MenuItem } from './Menu';

export interface DownloadsStore {
  items: api.DownloadItem[];
  summary: api.DownloadsSummary;
  loading: boolean;
  error: string;
  refresh: () => void;
  pause: (ids: string[]) => Promise<void>;
  resume: (ids: string[]) => Promise<void>;
  remove: (ids: string[], deleteFile: boolean) => Promise<void>;
  clearDone: () => Promise<void>;
  reveal: (id: string) => Promise<void>;
  openFolder: () => Promise<void>;
  play: (item: api.DownloadItem) => void;
}

type VisibleRow =
  | { kind: 'item'; key: string; item: api.DownloadItem; parentGroupKey: string | null }
  | { kind: 'group'; key: string; group: SeriesDownloadGroup };

interface RemoveRequest {
  items: api.DownloadItem[];
  label: string;
  returnFocusKey: string;
}

export function Downloads(props: { store: DownloadsStore; onOpenDiscover: () => void }) {
  const { store, onOpenDiscover } = props;
  const { items, summary, loading, error } = store;

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [pendingRemove, setPendingRemove] = useState<RemoveRequest | null>(null);
  const [busy, setBusy] = useState(false);

  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const entries = useMemo(() => groupDownloads(items), [items]);
  const bulk = useMemo(() => bulkButtonAction(items), [items]);
  const hasDone = useMemo(() => hasFinishedDownloads(items), [items]);

  const visibleRows = useMemo<VisibleRow[]>(() => {
    const rows: VisibleRow[] = [];
    for (const entry of entries) {
      if (entry.kind === 'series') {
        rows.push({ kind: 'group', key: entry.key, group: entry });
        if (expanded.has(entry.seriesId)) {
          for (const ep of entry.items) {
            rows.push({ kind: 'item', key: `item:${ep.id}`, item: ep, parentGroupKey: entry.key });
          }
        }
      } else {
        rows.push({ kind: 'item', key: entry.key, item: entry.item, parentGroupKey: null });
      }
    }
    return rows;
  }, [entries, expanded]);

  const activeFocusKey = useMemo(() => {
    if (visibleRows.length === 0) return null;
    if (focusedKey && visibleRows.some((r) => r.key === focusedKey)) return focusedKey;
    return visibleRows[0].key;
  }, [visibleRows, focusedKey]);

  const registerRowRef = useCallback((key: string, el: HTMLDivElement | null) => {
    if (el) rowRefs.current.set(key, el);
    else rowRefs.current.delete(key);
  }, []);

  const focusRowByKey = useCallback((key: string) => {
    setFocusedKey(key);
    const el = rowRefs.current.get(key);
    el?.focus();
  }, []);

  const toggleGroup = useCallback((seriesId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(seriesId)) next.delete(seriesId);
      else next.add(seriesId);
      return next;
    });
  }, []);

  const runAction = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  }, []);

  const requestRemoveItem = useCallback((item: api.DownloadItem, rowKey: string) => {
    const ep = formatEpisodeSubtitle(item);
    const label = ep ? `${item.title.name} (${ep})` : item.title.name;
    setPendingRemove({ items: [item], label, returnFocusKey: rowKey });
  }, []);

  const requestRemoveGroup = useCallback((group: SeriesDownloadGroup) => {
    setPendingRemove({ items: group.items, label: group.title.name, returnFocusKey: group.key });
  }, []);

  const confirmRemove = useCallback(
    async (deleteFile: boolean) => {
      const req = pendingRemove;
      if (!req) return;
      setPendingRemove(null);
      await runAction(() => store.remove(req.items.map((i) => i.id), deleteFile));
    },
    [pendingRemove, runAction, store],
  );

  const cancelRemove = useCallback(() => {
    const returnKey = pendingRemove?.returnFocusKey ?? null;
    setPendingRemove(null);
    if (returnKey) {
      queueMicrotask(() => rowRefs.current.get(returnKey)?.focus());
    }
  }, [pendingRemove]);

  const handleRowKeyDown = useCallback(
    (row: VisibleRow, e: KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;

      const idx = visibleRows.findIndex((r) => r.key === row.key);

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (idx >= 0 && idx + 1 < visibleRows.length) {
          focusRowByKey(visibleRows[idx + 1].key);
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (idx > 0) {
          focusRowByKey(visibleRows[idx - 1].key);
        }
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        if (visibleRows.length > 0) focusRowByKey(visibleRows[0].key);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        if (visibleRows.length > 0) focusRowByKey(visibleRows[visibleRows.length - 1].key);
        return;
      }

      if (row.kind === 'group') {
        const isOpen = expanded.has(row.group.seriesId);
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          if (!isOpen) toggleGroup(row.group.seriesId);
          else if (row.group.items.length > 0) focusRowByKey(`item:${row.group.items[0].id}`);
          return;
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          if (isOpen) toggleGroup(row.group.seriesId);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          toggleGroup(row.group.seriesId);
          return;
        }
        if (e.key === ' ') {
          e.preventDefault();
          const groupBulk = bulkButtonAction(row.group.items);
          if (groupBulk?.kind === 'pause') void runAction(() => store.pause(groupBulk.ids));
          else if (groupBulk?.kind === 'resume') void runAction(() => store.resume(groupBulk.ids));
          else toggleGroup(row.group.seriesId);
          return;
        }
        if (e.key === 'Delete') {
          e.preventDefault();
          requestRemoveGroup(row.group);
        }
        return;
      }

      // Single item row or child episode row
      if (e.key === 'ArrowLeft' && row.parentGroupKey) {
        e.preventDefault();
        focusRowByKey(row.parentGroupKey);
        return;
      }
      if (e.key === ' ') {
        e.preventDefault();
        if (row.item.state === 'running' || row.item.state === 'queued') {
          void runAction(() => store.pause([row.item.id]));
        } else if (row.item.state === 'paused' || row.item.state === 'failed') {
          void runAction(() => store.resume([row.item.id]));
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (row.item.state === 'done') {
          store.play(row.item);
        }
        return;
      }
      if (e.key === 'Delete') {
        e.preventDefault();
        requestRemoveItem(row.item, row.key);
      }
    },
    [expanded, focusRowByKey, requestRemoveGroup, requestRemoveItem, runAction, store, toggleGroup, visibleRows],
  );

  if (!loading && !error && items.length === 0) {
    return (
      <div class="downloads-page">
        <div class="empty">
          <h1>Downloads</h1>
          <p>Videos you save for offline playback appear here.</p>
          <button type="button" class="button primary" onClick={onOpenDiscover}>
            Open Discover
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="downloads-page">
      <header class="dl-head">
        <div class="dl-head-info">
          <h1>Downloads</h1>
          <p class="dl-summary">{formatHeaderSummary(items.length, summary)}</p>
          {summary.folder && (
            <p class="dl-folder note" title={summary.folder}>
              {summary.folder}
            </p>
          )}
        </div>
        <div class="dl-head-actions">
          {bulk && (
            <button
              type="button"
              class="button small"
              disabled={busy}
              onClick={() =>
                void runAction(() => (bulk.kind === 'pause' ? store.pause(bulk.ids) : store.resume(bulk.ids)))
              }
            >
              {bulk.kind === 'pause' ? <Pause size={14} /> : <Play size={14} />}
              {bulk.label}
            </button>
          )}
          <button
            type="button"
            class="button small"
            disabled={busy || !hasDone}
            onClick={() => void runAction(() => store.clearDone())}
          >
            Clear finished
          </button>
          <button
            type="button"
            class="button small"
            onClick={() => void store.openFolder()}
          >
            <FolderOpen size={14} />
            Open folder
          </button>
        </div>
      </header>

      {error && (
        <div class="inline-error" role="alert">
          <span>{error}</span>
          <button type="button" class="button small" onClick={store.refresh}>
            Try again
          </button>
        </div>
      )}

      {loading && items.length === 0 ? (
        <div class="dl-list" aria-busy="true" aria-label="Loading downloads">
          {[0, 1, 2].map((n) => (
            <div key={n} class="dl-row dl-skeleton-row">
              <div class="dl-poster skeleton" />
              <div class="dl-meta">
                <div class="skeleton dl-skel-title" />
                <div class="skeleton dl-skel-line" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div class="dl-list" role="list" aria-label="Downloads">
          {entries.map((entry) => {
            if (entry.kind === 'series') {
              const isOpen = expanded.has(entry.seriesId);
              const groupRow: VisibleRow = { kind: 'group', key: entry.key, group: entry };
              return (
                <div key={entry.key} class="dl-series-block" role="listitem">
                  <SeriesGroupRow
                    group={entry}
                    expanded={isOpen}
                    busy={busy}
                    tabIndex={activeFocusKey === entry.key ? 0 : -1}
                    rowRef={(el) => registerRowRef(entry.key, el)}
                    onFocus={() => setFocusedKey(entry.key)}
                    onToggle={() => toggleGroup(entry.seriesId)}
                    onPause={(ids) => void runAction(() => store.pause(ids))}
                    onResume={(ids) => void runAction(() => store.resume(ids))}
                    onRemove={() => requestRemoveGroup(entry)}
                    onKeyDown={(e) => handleRowKeyDown(groupRow, e)}
                  />
                  {isOpen && (
                    <div class="dl-children" role="list" aria-label={`${entry.title.name} episodes`}>
                      {entry.items.map((ep) => {
                        const childKey = `item:${ep.id}`;
                        const childRow: VisibleRow = {
                          kind: 'item',
                          key: childKey,
                          item: ep,
                          parentGroupKey: entry.key,
                        };
                        return (
                          <DownloadItemRow
                            key={ep.id}
                            item={ep}
                            inGroup
                            busy={busy}
                            tabIndex={activeFocusKey === childKey ? 0 : -1}
                            rowRef={(el) => registerRowRef(childKey, el)}
                            onFocus={() => setFocusedKey(childKey)}
                            onPlay={() => store.play(ep)}
                            onPause={() => void runAction(() => store.pause([ep.id]))}
                            onResume={() => void runAction(() => store.resume([ep.id]))}
                            onReveal={() => void store.reveal(ep.id)}
                            onRemove={() => requestRemoveItem(ep, childKey)}
                            onKeyDown={(e) => handleRowKeyDown(childRow, e)}
                          />
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            }

            const itemRow: VisibleRow = {
              kind: 'item',
              key: entry.key,
              item: entry.item,
              parentGroupKey: null,
            };
            return (
              <DownloadItemRow
                key={entry.item.id}
                item={entry.item}
                inGroup={false}
                busy={busy}
                tabIndex={activeFocusKey === entry.key ? 0 : -1}
                rowRef={(el) => registerRowRef(entry.key, el)}
                onFocus={() => setFocusedKey(entry.key)}
                onPlay={() => store.play(entry.item)}
                onPause={() => void runAction(() => store.pause([entry.item.id]))}
                onResume={() => void runAction(() => store.resume([entry.item.id]))}
                onReveal={() => void store.reveal(entry.item.id)}
                onRemove={() => requestRemoveItem(entry.item, entry.key)}
                onKeyDown={(e) => handleRowKeyDown(itemRow, e)}
              />
            );
          })}
        </div>
      )}

      <RemoveDownloadDialog
        request={pendingRemove}
        onKeepFile={() => void confirmRemove(false)}
        onDeleteFile={() => void confirmRemove(true)}
        onCancel={cancelRemove}
      />
    </div>
  );
}

function PosterThumb(props: { src?: string | null; alt: string }) {
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [props.src]);

  if (!props.src || broken) {
    return (
      <div class="dl-poster dl-poster-missing" aria-hidden="true">
        <Film size={18} />
      </div>
    );
  }

  return (
    <img
      class="dl-poster"
      src={props.src}
      alt=""
      width={46}
      height={69}
      loading="lazy"
      decoding="async"
      onError={() => setBroken(true)}
    />
  );
}

function ProgressBar(props: { ratio: number | null; state: api.DownloadState; label: string }) {
  if (props.ratio === null) {
    return (
      <div class={`dl-bar unknown ${props.state}`} role="progressbar" aria-label={props.label}>
        <div class="dl-bar-unknown-fill" />
      </div>
    );
  }
  const pct = Math.round(props.ratio * 100);
  return (
    <div
      class={`dl-bar ${props.state}`}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-label={props.label}
    >
      <div class="dl-bar-fill" style={{ width: `${props.ratio * 100}%` }} />
    </div>
  );
}

function SeriesGroupRow(props: {
  group: SeriesDownloadGroup;
  expanded: boolean;
  busy: boolean;
  tabIndex: number;
  rowRef: (el: HTMLDivElement | null) => void;
  onFocus: () => void;
  onToggle: () => void;
  onPause: (ids: string[]) => void;
  onResume: (ids: string[]) => void;
  onRemove: () => void;
  onKeyDown: (e: KeyboardEvent) => void;
}) {
  const { group, expanded, busy } = props;
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);

  const groupBulk = useMemo(() => bulkButtonAction(group.items), [group.items]);
  const ratio = seriesGroupProgressRatio(group);
  const showBar = group.doneCount < group.items.length;
  const barState: api.DownloadState =
    group.runningCount > 0
      ? 'running'
      : group.pausedCount > 0
        ? 'paused'
        : group.queuedCount > 0
          ? 'queued'
          : 'failed';

  const menuItems = useMemo<MenuItem[]>(() => {
    const list: MenuItem[] = [
      {
        id: 'toggle',
        label: expanded ? 'Collapse episodes' : 'Show episodes',
        onSelect: props.onToggle,
      },
    ];
    if (groupBulk?.kind === 'pause') {
      list.push({
        id: 'pause',
        label: 'Pause all',
        onSelect: () => props.onPause(groupBulk.ids),
      });
    } else if (groupBulk?.kind === 'resume') {
      list.push({
        id: 'resume',
        label: 'Resume all',
        onSelect: () => props.onResume(groupBulk.ids),
      });
    }
    list.push({
      id: 'remove',
      label: 'Remove',
      danger: true,
      separator: true,
      onSelect: props.onRemove,
    });
    return list;
  }, [expanded, groupBulk, props.onPause, props.onRemove, props.onResume, props.onToggle]);

  return (
    <div
      ref={props.rowRef}
      tabIndex={props.tabIndex}
      class={`dl-row dl-group-row ${expanded ? 'expanded' : ''}`}
      aria-expanded={expanded}
      aria-label={formatSeriesGroupSummary(group)}
      onFocus={props.onFocus}
      onClick={props.onToggle}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
          e.preventDefault();
          setMenuAnchor({ kind: 'element', el: e.currentTarget });
          return;
        }
        props.onKeyDown(e);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setMenuAnchor({ kind: 'point', x: e.clientX, y: e.clientY });
      }}
    >
      <PosterThumb src={group.title.poster} alt={group.title.name} />

      <div class="dl-meta">
        <div class="dl-title-line">
          <span class="dl-chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          </span>
          <strong class="dl-title" title={group.title.name}>
            {group.title.name}
          </strong>
        </div>
        <div class="dl-stats">{formatSeriesGroupMeta(group)}</div>
        {showBar && (
          <ProgressBar
            ratio={ratio}
            state={barState}
            label={`${group.title.name} download progress`}
          />
        )}
      </div>

      <div class="dl-actions" onClick={(e) => e.stopPropagation()}>
        {groupBulk?.kind === 'pause' && (
          <button
            type="button"
            class="button small"
            disabled={busy}
            onClick={() => props.onPause(groupBulk.ids)}
          >
            <Pause size={14} />
            Pause
          </button>
        )}
        {groupBulk?.kind === 'resume' && (
          <button
            type="button"
            class="button small"
            disabled={busy}
            onClick={() => props.onResume(groupBulk.ids)}
          >
            <Play size={14} />
            Resume
          </button>
        )}
        <button
          type="button"
          class="icon-button small-icon"
          title="Remove"
          aria-label={`Remove ${group.title.name}`}
          disabled={busy}
          onClick={props.onRemove}
        >
          <Trash2 size={15} />
        </button>
      </div>

      <Menu
        anchor={menuAnchor}
        label={`Actions for ${group.title.name}`}
        items={menuItems}
        onClose={() => setMenuAnchor(null)}
      />
    </div>
  );
}

function DownloadItemRow(props: {
  item: api.DownloadItem;
  inGroup: boolean;
  busy: boolean;
  tabIndex: number;
  rowRef: (el: HTMLDivElement | null) => void;
  onFocus: () => void;
  onPlay: () => void;
  onPause: () => void;
  onResume: () => void;
  onReveal: () => void;
  onRemove: () => void;
  onKeyDown: (e: KeyboardEvent) => void;
}) {
  const { item, inGroup, busy } = props;
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);

  const epSub = formatEpisodeSubtitle(item);
  const progressText = formatProgressLine(item);
  const ratio = progressRatio(item);
  const canReveal = item.state === 'done' || item.done > 0;
  const primaryTitle = inGroup && epSub ? epSub : item.title.name;
  const secondarySubtitle = inGroup ? null : epSub;

  const menuItems = useMemo<MenuItem[]>(() => {
    const list: MenuItem[] = [];
    if (item.state === 'done') {
      list.push({ id: 'play', label: 'Play', onSelect: props.onPlay });
    } else if (item.state === 'running' || item.state === 'queued') {
      list.push({ id: 'pause', label: 'Pause', onSelect: props.onPause });
    } else if (item.state === 'paused') {
      list.push({ id: 'resume', label: 'Resume', onSelect: props.onResume });
    } else if (item.state === 'failed') {
      list.push({ id: 'retry', label: 'Try again', onSelect: props.onResume });
    }
    list.push({
      id: 'reveal',
      label: 'Show in folder',
      disabled: !canReveal,
      onSelect: props.onReveal,
    });
    list.push({
      id: 'remove',
      label: 'Remove',
      danger: true,
      separator: true,
      onSelect: props.onRemove,
    });
    return list;
  }, [canReveal, item.state, props.onPause, props.onPlay, props.onRemove, props.onResume, props.onReveal]);

  return (
    <div
      ref={props.rowRef}
      role="listitem"
      tabIndex={props.tabIndex}
      class={`dl-row ${inGroup ? 'dl-child-row' : ''} dl-state-${item.state}`}
      onFocus={props.onFocus}
      onClick={(e) => {
        if (e.target === e.currentTarget || !(e.target as HTMLElement).closest('button')) {
          e.currentTarget.focus();
        }
      }}
      onDblClick={() => {
        if (item.state === 'done') props.onPlay();
      }}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
          e.preventDefault();
          setMenuAnchor({ kind: 'element', el: e.currentTarget });
          return;
        }
        props.onKeyDown(e);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setMenuAnchor({ kind: 'point', x: e.clientX, y: e.clientY });
      }}
    >
      {!inGroup && <PosterThumb src={item.title.poster} alt={item.title.name} />}

      <div class="dl-meta">
        <strong class="dl-title" title={primaryTitle}>
          {primaryTitle}
        </strong>
        {secondarySubtitle && (
          <div class="dl-sub" title={secondarySubtitle}>
            {secondarySubtitle}
          </div>
        )}
        <div class={`dl-stats ${item.state === 'failed' ? 'is-failed' : ''}`}>{progressText}</div>
        {item.state === 'failed' && <div class="dl-error">{plainDownloadError(item.error)}</div>}
        {item.state !== 'done' && (
          <ProgressBar
            ratio={ratio}
            state={item.state}
            label={ratio === null ? `${primaryTitle}, size unknown` : `${primaryTitle} progress`}
          />
        )}
      </div>

      <div class="dl-actions" onClick={(e) => e.stopPropagation()}>
        {item.state === 'done' && (
          <button type="button" class="button primary small" disabled={busy} onClick={props.onPlay}>
            <Play size={14} fill="currentColor" />
            Play
          </button>
        )}
        {(item.state === 'running' || item.state === 'queued') && (
          <button type="button" class="button small" disabled={busy} onClick={props.onPause}>
            <Pause size={14} />
            Pause
          </button>
        )}
        {item.state === 'paused' && (
          <button type="button" class="button small" disabled={busy} onClick={props.onResume}>
            <Play size={14} />
            Resume
          </button>
        )}
        {item.state === 'failed' && (
          <button type="button" class="button small" disabled={busy} onClick={props.onResume}>
            <RotateCcw size={14} />
            Try again
          </button>
        )}
        <button
          type="button"
          class="icon-button small-icon"
          title="Show in folder"
          aria-label={`Show ${primaryTitle} in folder`}
          disabled={!canReveal}
          onClick={props.onReveal}
        >
          <FolderOpen size={15} />
        </button>
        <button
          type="button"
          class="icon-button small-icon"
          title="Remove"
          aria-label={`Remove ${primaryTitle}`}
          disabled={busy}
          onClick={props.onRemove}
        >
          <Trash2 size={15} />
        </button>
      </div>

      <Menu
        anchor={menuAnchor}
        label={`Actions for ${primaryTitle}`}
        items={menuItems}
        onClose={() => setMenuAnchor(null)}
      />
    </div>
  );
}

/** Two-choice removal modal using the app's ConfirmDialog structure and styles. */
function RemoveDownloadDialog(props: {
  request: RemoveRequest | null;
  onKeepFile: () => void;
  onDeleteFile: () => void;
  onCancel: () => void;
}) {
  const { request } = props;
  const keepBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!request) return;
    keepBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        props.onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [request, props.onCancel]);

  if (!request) return null;

  const many = request.items.length > 1;
  const title = many ? `Remove ${request.items.length} downloads from "${request.label}"?` : `Remove "${request.label}"?`;
  const message = many
    ? 'You can keep finished files in your download folder, or remove them and move them to the Recycle Bin.'
    : 'You can keep the file in your download folder, or remove it and move it to the Recycle Bin.';

  return (
    <div
      class="veil confirm-veil"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onCancel();
      }}
    >
      <div
        class="confirm-dialog dl-remove-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="dl-remove-title"
        aria-describedby="dl-remove-body"
      >
        <h2 id="dl-remove-title">{title}</h2>
        <p id="dl-remove-body">{message}</p>
        <div class="confirm-actions dl-remove-actions">
          <button type="button" class="button" onClick={props.onCancel}>
            Cancel
          </button>
          <button ref={keepBtnRef} type="button" class="button" onClick={props.onKeepFile}>
            Remove from list
          </button>
          <button type="button" class="button danger-btn" onClick={props.onDeleteFile}>
            Remove and delete file
          </button>
        </div>
      </div>
    </div>
  );
}
