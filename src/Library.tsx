import {
  Check,
  Eye,
  EyeOff,
  Film,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  Play,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { Card, CardSkeleton, type LibraryActions } from './Card';
import type { DownloadsStore } from './Downloads';
import { downloadedPosterItems } from './downloadsText';
import {
  applyFilter,
  availableDecades,
  availableGenres,
  defaultFilter,
  isDefaultFilter,
  nextWatched,
  sortLabel,
  type SortMode,
  type TitleFilter,
  watchedLabel,
} from './filter';
import { ConfirmDialog, DropdownButton, Menu, type MenuAnchor } from './Menu';
import {
  emptySelection,
  formatEpisodeCode,
  friendlyError,
  type SelectionState,
  titleKey,
  updateSelection,
} from './pages';
import { fileSize } from './shell';
import { toast } from './Toast';

type LibraryTab = 'all' | 'movie' | 'series' | 'downloaded' | 'local';

const RATING_OPTIONS = [
  { value: '0', label: 'Any rating' },
  { value: '6', label: 'IMDb 6+' },
  { value: '7', label: 'IMDb 7+' },
  { value: '8', label: 'IMDb 8+' },
] as const;

const SORT_OPTIONS: readonly { value: SortMode; label: string }[] = [
  { value: 'recent', label: 'Recently Added' },
  { value: 'rating', label: 'IMDb Rating' },
  { value: 'year', label: 'Release Year' },
  { value: 'title', label: 'A-Z' },
];

export function Library(props: {
  lib: LibraryActions;
  onLibraryChanged: () => void;
  onOpenTitle: (t: api.Title) => void;
  onPlayLocal: (entry: api.LocalEntry) => void;
  downloads: DownloadsStore;
}) {
  const { lib, onLibraryChanged, onOpenTitle, onPlayLocal, downloads } = props;
  const [tab, setTab] = useState<LibraryTab>(lib.signedIn ? 'all' : 'local');
  const [entries, setEntries] = useState<api.LibraryEntry[]>([]);
  const [libLoading, setLibLoading] = useState(lib.signedIn);
  const [libError, setLibError] = useState('');

  const [folders, setFolders] = useState<string[]>([]);
  const [locals, setLocals] = useState<api.LocalEntry[]>([]);
  const [localLoading, setLocalLoading] = useState(true);
  const [localError, setLocalError] = useState('');

  const [filter, setFilter] = useState<TitleFilter>(defaultFilter);
  const [selection, setSelection] = useState<SelectionState>(emptySelection);
  const [confirmState, setConfirmState] = useState<
    | null
    | { kind: 'remove'; titles: api.Title[] }
    | { kind: 'recycle'; paths: string[] }
  >(null);
  const [busy, setBusy] = useState(false);

  const refreshedFacts = useRef(false);
  const matchedLocals = useRef(false);
  const libSeq = useRef(0);
  const localSeq = useRef(0);

  const loadLibrary = useCallback(() => {
    if (!lib.signedIn) {
      setEntries([]);
      setLibLoading(false);
      setLibError('');
      return;
    }
    const seq = ++libSeq.current;
    setLibLoading(true);
    setLibError('');
    api.libraryItems().then(
      (list) => {
        if (libSeq.current !== seq) return;
        setEntries(list);
        setLibLoading(false);
      },
      (err) => {
        if (libSeq.current !== seq) return;
        setLibError(friendlyError(err, 'Check your internet connection and try again.'));
        setLibLoading(false);
      },
    );
  }, [lib.signedIn]);

  const loadLocal = useCallback(() => {
    const seq = ++localSeq.current;
    setLocalLoading(true);
    setLocalError('');
    Promise.all([api.localFolders(), api.localFiles()]).then(
      ([f, files]) => {
        if (localSeq.current !== seq) return;
        setFolders(f);
        setLocals(files);
        setLocalLoading(false);
      },
      (err) => {
        if (localSeq.current !== seq) return;
        setLocalError(friendlyError(err, 'Check that your folders are accessible and try again.'));
        setLocalLoading(false);
      },
    );
  }, []);

  // Load initial data and run refreshLibraryFacts / matchLocalFiles once per visit.
  useEffect(() => {
    let alive = true;
    loadLibrary();
    loadLocal();

    if (lib.signedIn && !refreshedFacts.current) {
      refreshedFacts.current = true;
      api.refreshLibraryFacts().then(
        (changed) => {
          if (alive && changed) {
            loadLibrary();
            onLibraryChanged();
          }
        },
        () => {},
      );
    }

    if (!matchedLocals.current) {
      matchedLocals.current = true;
      api.matchLocalFiles().then(
        (changed) => {
          if (alive && changed) loadLocal();
        },
        () => {},
      );
    }

    return () => {
      alive = false;
    };
  }, [lib.signedIn, loadLibrary, loadLocal]);

  // Clear selection when switching tabs or pressing Escape while items are selected.
  useEffect(() => {
    setSelection(emptySelection());
  }, [tab]);

  useEffect(() => {
    if (selection.selected.size === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !confirmState) {
        e.preventDefault();
        e.stopPropagation();
        setSelection(emptySelection());
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selection.selected.size, confirmState]);

  const movieCount = useMemo(() => entries.filter((e) => e.type === 'movie').length, [entries]);
  const seriesCount = useMemo(() => entries.filter((e) => e.type === 'series').length, [entries]);
  const downloaded = useMemo(() => downloadedPosterItems(downloads.items), [downloads.items]);

  const tabEntries = useMemo(() => {
    if (tab === 'movie') return entries.filter((e) => e.type === 'movie');
    if (tab === 'series') return entries.filter((e) => e.type === 'series');
    return entries;
  }, [entries, tab]);

  const watchedSet = useMemo(() => {
    const set = new Set<string>(lib.watchedIds);
    for (const e of entries) {
      if (e.watched) set.add(e.id);
    }
    return set;
  }, [entries, lib.watchedIds]);

  const genres = useMemo(() => availableGenres(tabEntries), [tabEntries]);
  const decades = useMemo(() => availableDecades(tabEntries), [tabEntries]);

  const filteredEntries = useMemo(
    () => applyFilter(tabEntries, filter, watchedSet),
    [tabEntries, filter, watchedSet],
  );

  const orderedKeys = useMemo(
    () => (tab === 'local' ? locals.map((l) => l.path) : filteredEntries.map(titleKey)),
    [tab, locals, filteredEntries],
  );

  function handleCardClick(title: api.Title, e: MouseEvent) {
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl || e.shiftKey) {
      e.preventDefault();
      setSelection((prev) => updateSelection(prev, orderedKeys, titleKey(title), { ctrl, shift: e.shiftKey }));
      return;
    }
    if (selection.selected.size > 0) {
      setSelection(emptySelection());
      return;
    }
    onOpenTitle(title);
  }

  function handleLocalRowClick(entry: api.LocalEntry, e: MouseEvent) {
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl || e.shiftKey) {
      e.preventDefault();
      setSelection((prev) => updateSelection(prev, orderedKeys, entry.path, { ctrl, shift: e.shiftKey }));
      return;
    }
    if (selection.selected.size > 0) {
      setSelection(emptySelection());
      return;
    }
    onPlayLocal(entry);
  }

  async function bulkMarkWatched() {
    const selectedTitles = filteredEntries.filter((e) => selection.selected.has(titleKey(e)));
    if (!selectedTitles.length) return;
    setBusy(true);
    try {
      await api.editLibrary(selectedTitles, { kind: 'watched', value: true });
      setSelection(emptySelection());
      loadLibrary();
      onLibraryChanged();
      toast(
        selectedTitles.length === 1
          ? `Marked "${selectedTitles[0].name}" watched`
          : `Marked ${selectedTitles.length} titles watched`,
      );
    } catch (err) {
      toast(friendlyError(err, 'Try again in a moment.'));
    } finally {
      setBusy(false);
    }
  }

  async function confirmRemove(titles: api.Title[]) {
    setConfirmState(null);
    setBusy(true);
    try {
      await api.editLibrary(titles, { kind: 'added', value: false });
      setSelection(emptySelection());
      loadLibrary();
      onLibraryChanged();
      toast(
        titles.length === 1
          ? `Removed "${titles[0].name}" from your library`
          : `Removed ${titles.length} titles from your library`,
      );
    } catch (err) {
      toast(friendlyError(err, 'Try again in a moment.'));
    } finally {
      setBusy(false);
    }
  }

  async function confirmRecycle(paths: string[]) {
    setConfirmState(null);
    setBusy(true);
    try {
      await api.recycleLocal(paths);
      setSelection(emptySelection());
      loadLocal();
      toast(
        paths.length === 1
          ? 'Moved 1 file to the Recycle Bin'
          : `Moved ${paths.length} files to the Recycle Bin`,
      );
    } catch (err) {
      toast(friendlyError(err, 'Check that the file is not open in another app and try again.'));
    } finally {
      setBusy(false);
    }
  }

  async function handleAddFolder() {
    try {
      const added = await api.addLocalFolder();
      if (!added) return;
      loadLocal();
      const matched = await api.matchLocalFiles().catch(() => false);
      if (matched) loadLocal();
    } catch (err) {
      toast(friendlyError(err, 'Try selecting another folder.'));
    }
  }

  async function handleRemoveFolder(path: string) {
    try {
      await api.removeLocalFolder(path);
      loadLocal();
      toast('Folder removed from Velocine');
    } catch (err) {
      toast(friendlyError(err, 'Try again.'));
    }
  }

  const genreOptions = useMemo(
    () => [{ value: '__all__', label: 'All genres' }, ...genres.map((g) => ({ value: g, label: g }))],
    [genres],
  );
  const decadeOptions = useMemo(
    () => [{ value: '0', label: 'All decades' }, ...decades.map((d) => ({ value: String(d), label: `${d}s` }))],
    [decades],
  );

  const selectedCount = selection.selected.size;
  const selectedTitles = useMemo(
    () => (tab === 'local' ? [] : filteredEntries.filter((e) => selection.selected.has(titleKey(e)))),
    [tab, filteredEntries, selection.selected],
  );
  const selectedPaths = useMemo(
    () => (tab === 'local' ? locals.filter((l) => selection.selected.has(l.path)).map((l) => l.path) : []),
    [tab, locals, selection.selected],
  );

  return (
    <div class={`library-page ${selectedCount > 0 ? 'has-selection-bar' : ''}`}>
      <div class="library-head">
        <div class="nav-tabs" role="tablist" aria-label="Library sections">
          {([
            ['all', 'All', entries.length],
            ['movie', 'Movies', movieCount],
            ['series', 'Series', seriesCount],
            ['downloaded', 'Downloaded', downloaded.length],
            ['local', 'Local files', locals.length],
          ] as const).map(([id, label, count]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              class={`nav-tab ${tab === id ? 'active' : ''}`}
              onClick={() => setTab(id)}
            >
              <span>{label}</span>
              <span class="tab-count">{count}</span>
            </button>
          ))}
        </div>

        {tab === 'local' && (folders.length > 0 || localError) && (
          <button type="button" class="button primary small" onClick={() => void handleAddFolder()}>
            <FolderPlus size={15} /> Add folder
          </button>
        )}
      </div>

      {tab === 'downloaded' ? (
        downloaded.length > 0 ? (
          <div class="poster-grid">
            {downloaded.map(({ title, item }) => (
              <Card
                key={`downloaded:${title.id}`}
                title={title}
                lib={lib}
                onOpen={onOpenTitle}
                onClick={() => title.type === 'series' ? onOpenTitle(title) : downloads.play(item)}
              />
            ))}
          </div>
        ) : (
          <p class="note">Finished downloads will appear here.</p>
        )
      ) : tab !== 'local' ? (
        !lib.signedIn ? (
          <div class="empty compact-empty">
            <h2>Sign in to see your library</h2>
            <p class="note">
              Your saved movies and series sync with your account. Local files work without signing in.
            </p>
            <div class="empty-actions">
              <button type="button" class="button primary" onClick={lib.onSignIn}>
                Sign in
              </button>
              <button type="button" class="button" onClick={() => setTab('local')}>
                Open Local files
              </button>
            </div>
          </div>
        ) : (
          <>
            <div class="filter-bar" role="toolbar" aria-label="Library filters">
              <DropdownButton
                label="Genre"
                value={filter.genre ?? '__all__'}
                valueLabel={filter.genre ?? 'All genres'}
                options={genreOptions}
                active={filter.genre !== null}
                onChange={(val) => setFilter((f) => ({ ...f, genre: val === '__all__' ? null : val }))}
              />
              <DropdownButton
                label="Decade"
                value={String(filter.decade)}
                valueLabel={filter.decade ? `${filter.decade}s` : 'All decades'}
                options={decadeOptions}
                active={filter.decade !== 0}
                onChange={(val) => setFilter((f) => ({ ...f, decade: Number(val) }))}
              />
              <DropdownButton
                label="Minimum rating"
                value={String(filter.minRating)}
                valueLabel={filter.minRating ? `IMDb ${filter.minRating}+` : 'Any rating'}
                options={RATING_OPTIONS}
                active={filter.minRating > 0}
                onChange={(val) => setFilter((f) => ({ ...f, minRating: Number(val) }))}
              />
              <button
                type="button"
                class={`chip-button ${filter.watched !== 'all' ? 'active' : ''}`}
                aria-label={`Watched filter: ${watchedLabel(filter.watched)}`}
                onClick={() => setFilter((f) => ({ ...f, watched: nextWatched(f.watched) }))}
              >
                {filter.watched === 'hide' ? <EyeOff size={14} /> : <Eye size={14} />}
                <span>{watchedLabel(filter.watched)}</span>
              </button>
              <DropdownButton
                label="Sort"
                value={filter.sort}
                valueLabel={sortLabel(filter)}
                options={SORT_OPTIONS}
                active={filter.sort !== 'recent'}
                onChange={(sort) => setFilter((f) => ({ ...f, sort, byRating: false }))}
              />
              {!isDefaultFilter(filter) && (
                <button type="button" class="chip-button subtle" onClick={() => setFilter(defaultFilter())}>
                  <RotateCcw size={13} />
                  <span>Reset</span>
                </button>
              )}
              <span class="filter-hint">Ctrl+click or Shift+click to select</span>
            </div>

            {libError && (
              <div class="inline-error" role="alert">
                <p>{libError}</p>
                <button type="button" class="button small" onClick={loadLibrary}>
                  Try again
                </button>
              </div>
            )}

            <div class="poster-grid">
              {libLoading
                ? Array.from({ length: 12 }).map((_, i) => <CardSkeleton key={i} />)
                : filteredEntries.map((entry) => (
                    <Card
                      key={titleKey(entry)}
                      title={entry}
                      lib={lib}
                      progress={entry.progress}
                      selected={selection.selected.has(titleKey(entry))}
                      onOpen={onOpenTitle}
                      onClick={handleCardClick}
                    />
                  ))}
            </div>

            {!libLoading && !libError && filteredEntries.length === 0 && (
              <div class="empty compact-empty">
                <h2>{entries.length === 0 ? 'Your library is empty' : 'No matching titles'}</h2>
                <p class="note">
                  {entries.length === 0
                    ? 'Add movies or series from Home, Discover, or Search.'
                    : 'Reset your filters to view the rest of your library.'}
                </p>
                {!isDefaultFilter(filter) && (
                  <button type="button" class="button" onClick={() => setFilter(defaultFilter())}>
                    Reset filters
                  </button>
                )}
              </div>
            )}
          </>
        )
      ) : (
        <div class="local-section">
          {!lib.signedIn && (
            <div class="signin-banner">
              <span>Local files work offline. Sign in to also view your synced library.</span>
              <button type="button" class="button primary small" onClick={lib.onSignIn}>
                Sign in
              </button>
            </div>
          )}

          {folders.length > 0 && (
            <div class="folder-strip">
              <span class="folder-label">Watched folders</span>
              <div class="folder-list">
                {folders.map((folder) => (
                  <span key={folder} class="folder-pill" title={folder}>
                    <FolderOpen size={13} />
                    <span class="folder-path">{folder}</span>
                    <button
                      type="button"
                      class="folder-remove"
                      aria-label={`Remove folder ${folder}`}
                      onClick={() => void handleRemoveFolder(folder)}
                    >
                      <X size={13} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          {localError && (
            <div class="inline-error" role="alert">
              <p>{localError}</p>
              <button type="button" class="button small" onClick={loadLocal}>
                Try again
              </button>
            </div>
          )}

          {localLoading ? (
            <div class="local-list">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} class="local-row skeleton pulse" style={{ height: 56 }} />
              ))}
            </div>
          ) : locals.length > 0 ? (
            <div class="local-list" role="list" aria-label="Local video files">
              {locals.map((entry) => (
                <LocalFileRow
                  key={entry.path}
                  entry={entry}
                  selected={selection.selected.has(entry.path)}
                  onClick={(e) => handleLocalRowClick(entry, e)}
                  onPlay={() => onPlayLocal(entry)}
                  onOpenTitle={onOpenTitle}
                  onReveal={() => {
                    void api.revealLocal(entry.path).catch((err) => {
                      toast(friendlyError(err, 'Check that the file still exists.'));
                    });
                  }}
                  onRecycle={() => setConfirmState({ kind: 'recycle', paths: [entry.path] })}
                />
              ))}
            </div>
          ) : !localError ? (
            <div class="empty compact-empty">
              <h2>No video files found</h2>
              <p class="note">
                {folders.length === 0
                  ? 'Add a folder on this computer to browse and play local video files.'
                  : 'None of your selected folders currently contain supported video files.'}
              </p>
              {folders.length === 0 && (
                <button type="button" class="button primary" onClick={() => void handleAddFolder()}>
                  <FolderPlus size={16} /> Add folder
                </button>
              )}
            </div>
          ) : null}
        </div>
      )}

      {selectedCount > 0 && (
        <div class="selection-bar" role="region" aria-label="Selected items actions">
          <strong class="selection-count">{selectedCount} selected</strong>
          <div class="selection-actions">
            {tab !== 'local' ? (
              <>
                <button type="button" class="button small" disabled={busy} onClick={() => void bulkMarkWatched()}>
                  <Check size={15} /> Mark watched
                </button>
                <button
                  type="button"
                  class="button small danger-btn"
                  disabled={busy}
                  onClick={() => setConfirmState({ kind: 'remove', titles: selectedTitles })}
                >
                  <Trash2 size={15} /> Remove
                </button>
              </>
            ) : (
              <button
                type="button"
                class="button small danger-btn"
                disabled={busy}
                onClick={() => setConfirmState({ kind: 'recycle', paths: selectedPaths })}
              >
                <Trash2 size={15} /> Move to Recycle Bin
              </button>
            )}
            <button
              type="button"
              class="icon-button small-icon"
              aria-label="Clear selection"
              onClick={() => setSelection(emptySelection())}
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmState?.kind === 'remove'}
        title={
          confirmState?.kind === 'remove' && confirmState.titles.length === 1
            ? `Remove "${confirmState.titles[0].name}"?`
            : `Remove ${confirmState?.kind === 'remove' ? confirmState.titles.length : 0} titles from your library?`
        }
        message="You can add them back anytime from Home, Discover, or Search."
        confirmLabel="Remove"
        danger
        onCancel={() => setConfirmState(null)}
        onConfirm={() => {
          if (confirmState?.kind === 'remove') void confirmRemove(confirmState.titles);
        }}
      />

      <ConfirmDialog
        open={confirmState?.kind === 'recycle'}
        title={
          confirmState?.kind === 'recycle'
            ? `Move ${confirmState.paths.length} ${confirmState.paths.length === 1 ? 'file' : 'files'} to the Recycle Bin?`
            : ''
        }
        message="These files will be moved from disk to the Windows Recycle Bin. You can restore them there if you change your mind."
        confirmLabel="Move to Recycle Bin"
        danger
        onCancel={() => setConfirmState(null)}
        onConfirm={() => {
          if (confirmState?.kind === 'recycle') void confirmRecycle(confirmState.paths);
        }}
      />
    </div>
  );
}

function LocalFileRow(props: {
  entry: api.LocalEntry;
  selected: boolean;
  onClick: (e: MouseEvent) => void;
  onPlay: () => void;
  onOpenTitle: (t: api.Title) => void;
  onReveal: () => void;
  onRecycle: () => void;
}) {
  const { entry } = props;
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const ep =
    entry.guess.season !== null && entry.guess.episode !== null
      ? formatEpisodeCode(entry.guess.season, entry.guess.episode)
      : null;

  return (
    <div
      role="listitem"
      tabIndex={0}
      class={`local-row ${props.selected ? 'selected' : ''}`}
      aria-selected={props.selected}
      onClick={props.onClick}
      onDblClick={props.onPlay}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          props.onPlay();
        } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          e.preventDefault();
          setMenuAnchor({ kind: 'element', el: e.currentTarget });
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setMenuAnchor({ kind: 'point', x: e.clientX, y: e.clientY });
      }}
    >
      <div class="local-icon" aria-hidden="true">
        {props.selected ? <Check size={16} /> : <Film size={16} />}
      </div>

      <div class="local-main">
        <strong class="local-name" title={entry.name}>
          {entry.name}
        </strong>
        <div class="local-match">
          {entry.title ? (
            <button
              type="button"
              class="text-button match-link"
              onClick={(e) => {
                e.stopPropagation();
                if (entry.title) props.onOpenTitle(entry.title);
              }}
            >
              {entry.title.name}
              {ep ? ` · ${ep}` : ''}
              {entry.title.releaseInfo ? ` (${entry.title.releaseInfo})` : ''}
            </button>
          ) : (
            <span class="note">
              {entry.guess.title}
              {ep ? ` · ${ep}` : ''}
              {entry.guess.year ? ` (${entry.guess.year})` : ''}
            </span>
          )}
        </div>
      </div>

      <span class="local-size">{fileSize(entry.size)}</span>

      <div class="local-actions">
        <button
          type="button"
          class="icon-button small-icon"
          aria-label={`Play ${entry.name}`}
          onClick={(e) => {
            e.stopPropagation();
            props.onPlay();
          }}
        >
          <Play size={15} fill="currentColor" />
        </button>
        <button
          type="button"
          class="icon-button small-icon"
          aria-label={`More actions for ${entry.name}`}
          onClick={(e) => {
            e.stopPropagation();
            setMenuAnchor({ kind: 'element', el: e.currentTarget, align: 'right' });
          }}
        >
          <MoreHorizontal size={16} />
        </button>
      </div>

      <Menu
        anchor={menuAnchor}
        label={`Actions for ${entry.name}`}
        onClose={() => setMenuAnchor(null)}
        items={[
          { id: 'play', label: 'Play', onSelect: props.onPlay },
          { id: 'reveal', label: 'Show in File Explorer', onSelect: props.onReveal },
          { id: 'recycle', label: 'Move to Recycle Bin', danger: true, separator: true, onSelect: props.onRecycle },
        ]}
      />
    </div>
  );
}
