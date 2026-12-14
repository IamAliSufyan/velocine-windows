import {
  ChevronDown,
  ChevronRight,
  Download,
  Film,
  FolderOpen,
  Pause,
  Play,
  RotateCcw,
  Trash2,
} from 'lucide-preact';
import { createPortal } from 'preact/compat';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type * as api from './api';
import {
  bulkButtonAction,
  formatEpisodeSubtitle,
  formatHeaderSummary,
  formatPopoverItemName,
  formatPopoverItemStatus,
  formatProgressLine,
  formatSeriesGroupMeta,
  formatSeriesGroupSummary,
  formatTopbarDownloadLabel,
  groupDownloads,
  hasFinishedDownloads,
  overallDownloadProgress,
  plainDownloadError,
  popoverDownloadItems,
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
  add: (title: api.Title, video: api.Video | null, source: api.StreamItem) => Promise<'added' | 'existing' | 'error'>;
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

const POPOVER_EDGE = 8;
const RING_RADIUS = 10;
const RING_CIRC = 2 * Math.PI * RING_RADIUS;

/** Top bar download ring button and popover, shown only while downloads are unfinished. */
export function TopbarDownloadButton(props: {
  store: DownloadsStore;
  onOpenDownloads: () => void;
}) {
  const { store, onOpenDownloads } = props;
  const overall = useMemo(() => overallDownloadProgress(store.items), [store.items]);
  const popItems = useMemo(() => popoverDownloadItems(store.items, 5), [store.items]);

  const [open, setOpen] = useState(false);
  const [animate, setAnimate] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({
    left: -9999,
    top: -9999,
    origin: 'top right',
  });

  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!overall.hasUnfinished && open) {
      setOpen(false);
    }
  }, [overall.hasUnfinished, open]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current || !popRef.current) return;
    const box = btnRef.current.getBoundingClientRect();
    const rect = popRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = box.right - rect.width;
    let originX = 'right';
    if (left < POPOVER_EDGE) {
      left = POPOVER_EDGE;
      originX = 'left';
    } else if (left + rect.width > vw - POPOVER_EDGE) {
      left = Math.max(POPOVER_EDGE, vw - rect.width - POPOVER_EDGE);
    }

    let top = box.bottom + 6;
    let originY = 'top';
    if (top + rect.height > vh - POPOVER_EDGE) {
      top = Math.max(POPOVER_EDGE, vh - rect.height - POPOVER_EDGE);
    }

    setPos({ left, top, origin: `${originY} ${originX}` });
  }, [open, popItems.length]);

  useEffect(() => {
    if (!open) return;
    popRef.current?.focus();

    const onPointer = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (popRef.current?.contains(target)) return;
      if (btnRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    const onResize = () => setOpen(false);

    window.addEventListener('mousedown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('mousedown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  if (!overall.hasUnfinished) return null;

  const label = formatTopbarDownloadLabel(overall);
  const ringRatio = overall.ratio !== null ? overall.ratio : 0.3;
  const dashOffset = RING_CIRC * (1 - ringRatio);

  const toggleItem = async (item: api.DownloadItem) => {
    setBusyId(item.id);
    try {
      if (item.state === 'running' || item.state === 'queued') {
        await store.pause([item.id]);
      } else {
        await store.resume([item.id]);
      }
    } finally {
      setBusyId((curr) => (curr === item.id ? null : curr));
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        class={`icon-button dl-top-btn dl-tone-${overall.tone} ${open ? 'open' : ''}`}
        title={label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(e) => {
          if (open) {
            setOpen(false);
          } else {
            setAnimate(e.detail !== 0);
            setOpen(true);
          }
        }}
      >
        <svg class="dl-ring" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
          <circle class="dl-ring-track" cx="12" cy="12" r={RING_RADIUS} />
          <circle
            class={`dl-ring-fill ${overall.ratio === null ? 'unknown' : ''}`}
            cx="12"
            cy="12"
            r={RING_RADIUS}
            stroke-dasharray={RING_CIRC}
            stroke-dashoffset={dashOffset}
            transform="rotate(-90 12 12)"
          />
        </svg>
        <Download size={12} class="dl-ring-icon" aria-hidden="true" />
      </button>

      {open &&
        createPortal(
          <div
            ref={popRef}
            class={`dl-pop ${animate ? 'animate' : ''}`}
            role="dialog"
            aria-label="Active downloads"
            tabIndex={-1}
            style={{
              left: `${pos.left}px`,
              top: `${pos.top}px`,
              transformOrigin: pos.origin,
            }}
          >
            <div class="dl-pop-head">
              <strong>Downloads</strong>
              <span class="dl-pop-count">
                {overall.unfinishedCount > popItems.length
                  ? `${popItems.length} of ${overall.unfinishedCount}`
                  : `${overall.unfinishedCount}`}
              </span>
            </div>

            <div class="dl-pop-list" role="list">
              {popItems.map((item) => {
                const name = formatPopoverItemName(item);
                const status = formatPopoverItemStatus(item);
                const ratio = progressRatio(item);
                const canPause = item.state === 'running' || item.state === 'queued';
                const isFailed = item.state === 'failed';
                const actionLabel = canPause ? `Pause ${name}` : isFailed ? `Try again: ${name}` : `Resume ${name}`;

                return (
                  <div key={item.id} class="dl-pop-row" role="listitem">
                    <div class="dl-pop-info">
                      <span class="dl-pop-name" title={name}>
                        {name}
                      </span>
                      <span class={`dl-pop-status ${isFailed ? 'is-failed' : ''}`}>{status}</span>
                      <ProgressBar
                        ratio={ratio}
                        state={item.state}
                        label={ratio === null ? `${name}, size unknown` : `${name} progress`}
                      />
                    </div>
                    <button
                      type="button"
                      class="icon-button small-icon dl-pop-action"
                      title={canPause ? 'Pause' : isFailed ? 'Try again' : 'Resume'}
                      aria-label={actionLabel}
                      disabled={busyId === item.id}
                      onClick={() => void toggleItem(item)}
                    >
                      {canPause ? <Pause size={14} /> : isFailed ? <RotateCcw size={14} /> : <Play size={14} />}
                    </button>
                  </div>
                );
              })}
            </div>

            <div class="dl-pop-foot">
              <button
                type="button"
                class="button small dl-pop-open"
                onClick={() => {
                  setOpen(false);
                  onOpenDownloads();
                }}
              >
                Open Downloads
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

/** Dialog shown on api.onAskClose when closing the window while downloads are running. */
export function CloseDownloadsDialog(props: {
  open: boolean;
  onTray: (always: boolean) => Promise<void>;
  onQuit: (always: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const [always, setAlways] = useState(false);
  const [busy, setBusy] = useState(false);
  const trayBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!props.open) return;
    setAlways(false);
    setBusy(false);
    trayBtnRef.current?.focus();
  }, [props.open]);

  if (!props.open) return null;

  const run = async (fn: (saveAlways: boolean) => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn(always);
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      class="veil confirm-veil dl-close-veil"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) props.onCancel();
      }}
    >
      <div
        class="confirm-dialog dl-close-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="dl-close-title"
        aria-describedby="dl-close-body"
      >
        <h2 id="dl-close-title">Downloads are still running</h2>
        <p id="dl-close-body">
          Keep Velocine running in the system tray to finish your downloads, or quit now. If you quit, downloads go on at the next start.
        </p>
        <label class="dl-close-check">
          <input
            type="checkbox"
            checked={always}
            disabled={busy}
            onChange={(e) => setAlways(e.currentTarget.checked)}
          />
          <span>Always do this</span>
        </label>
        <div class="confirm-actions dl-close-actions">
          <button type="button" class="button" disabled={busy} onClick={props.onCancel}>
            Cancel
          </button>
          <button type="button" class="button" disabled={busy} onClick={() => void run(props.onQuit)}>
            Quit
          </button>
          <button
            ref={trayBtnRef}
            type="button"
            class="button primary"
            disabled={busy}
            onClick={() => void run(props.onTray)}
          >
            Keep downloading in the tray
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
