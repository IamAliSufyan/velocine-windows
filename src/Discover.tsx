import { Check, Eye, EyeOff, LayoutGrid, PanelRightClose, PanelRightOpen, Play, Plus, RotateCcw, X } from 'lucide-preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { Card, CardSkeleton, type LibraryActions } from './Card';
import {
  applyFilter,
  defaultFilter,
  nextWatched,
  sortLabel,
  type SortMode,
  type TitleFilter,
  watchedLabel,
} from './filter';
import { DropdownButton } from './Menu';
import { friendlyError, titleKey } from './pages';

const TYPE_OPTIONS = [
  { value: 'movie', label: 'Movies' },
  { value: 'series', label: 'Series' },
] as const;

const SORT_OPTIONS: readonly { value: SortMode; label: string }[] = [
  { value: 'recent', label: 'Catalog order' },
  { value: 'rating', label: 'IMDb Rating' },
  { value: 'year', label: 'Release Year' },
  { value: 'title', label: 'A-Z' },
];

export function Discover(props: {
  lib: LibraryActions;
  prefs: Record<string, string>;
  onPref: (key: string, value: string) => void;
  onOpenTitle: (t: api.Title, opts?: { autoPlay?: boolean }) => void;
}) {
  const { lib, prefs, onPref, onOpenTitle } = props;
  const [cats, setCats] = useState<api.CatalogInfo[]>([]);
  const [catsLoading, setCatsLoading] = useState(true);
  const [catsError, setCatsError] = useState('');

  const [kind, setKind] = useState<'movie' | 'series'>('movie');
  const [catKey, setCatKey] = useState('');
  const [genre, setGenre] = useState<string | null>(null);
  const [filter, setFilter] = useState<TitleFilter>(defaultFilter);

  const [items, setItems] = useState<api.Title[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [selected, setSelected] = useState<api.Title | null>(null);
  const compact = prefs.discoverDensity === 'compact';
  const showPreview = prefs.discoverPreview !== 'off';
  const gridLib = useMemo<LibraryActions>(
    () => ({
      ...lib,
      preview: (title) => {
        setSelected(title);
        if (!showPreview) onPref('discoverPreview', 'on');
      },
    }),
    [lib, showPreview, onPref],
  );

  const reqSeq = useRef(0);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const placeRef = useRef<{ key: string; top: number } | null>(null);

  // The preview makes the grid narrower, so the rows change: the chosen poster stays where it was on the screen.
  const cardAt = (key: string) => gridRef.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
  function rememberPlace(title: api.Title | null) {
    const top = title && cardAt(titleKey(title))?.getBoundingClientRect().top;
    placeRef.current = title && top != null ? { key: titleKey(title), top } : null;
  }
  useLayoutEffect(() => {
    const place = placeRef.current;
    placeRef.current = null;
    const card = place && cardAt(place.key);
    if (card) card.closest('.page')?.scrollBy({ top: card.getBoundingClientRect().top - place.top, behavior: 'instant' });
  }, [selected, showPreview]);

  function togglePreview(on: boolean) {
    rememberPlace(selected);
    onPref('discoverPreview', on ? 'on' : 'off');
  }

  const loadCatalogs = useCallback(() => {
    let stale = false;
    setCatsLoading(true);
    setCatsError('');
    api.catalogs().then(
      (list) => {
        if (stale) return;
        setCats(list);
        setCatsLoading(false);
      },
      (err) => {
        if (stale) return;
        setCatsError(friendlyError(err, 'Check your internet connection and try again.'));
        setCatsLoading(false);
      },
    );
    return () => {
      stale = true;
    };
  }, []);

  useEffect(() => loadCatalogs(), [loadCatalogs]);

  const kindCatalogs = useMemo(() => cats.filter((c) => c.type === kind), [cats, kind]);
  const activeCatalog = useMemo(() => {
    if (!kindCatalogs.length) return null;
    return kindCatalogs.find((c) => `${c.addon}:${c.type}:${c.id}` === catKey) ?? kindCatalogs[0];
  }, [kindCatalogs, catKey]);

  const activeGenre = useMemo(() => {
    if (!activeCatalog) return null;
    if (genre && activeCatalog.genres.includes(genre)) return genre;
    if (activeCatalog.genreRequired) return activeCatalog.genres[0] ?? null;
    return null;
  }, [activeCatalog, genre]);

  const defaultGenre = activeCatalog?.genreRequired ? (activeCatalog.genres[0] ?? null) : null;

  // Fetch initial page whenever catalog or genre changes; ignore stale responses.
  const fetchPage = useCallback(
    (cat: api.CatalogInfo, g: string | null, skip: number, append: boolean) => {
      const seq = ++reqSeq.current;
      if (append) setLoadingMore(true);
      else {
        setLoading(true);
        setLoadError('');
      }
      api.discover(cat.addon, cat.type, cat.id, g, skip).then(
        (batch) => {
          if (reqSeq.current !== seq) return;
          if (append) {
            setItems((prev) => {
              const seen = new Set(prev.map(titleKey));
              const fresh = batch.filter((b) => !seen.has(titleKey(b)));
              return fresh.length ? [...prev, ...fresh] : prev;
            });
          } else {
            setItems(batch);
          }
          setHasMore(batch.length >= 16);
          setLoading(false);
          setLoadingMore(false);
        },
        (err) => {
          if (reqSeq.current !== seq) return;
          setLoadError(friendlyError(err, 'Try another catalog or try again.'));
          setLoading(false);
          setLoadingMore(false);
        },
      );
    },
    [],
  );

  useEffect(() => {
    if (!activeCatalog) {
      setItems([]);
      return;
    }
    setHasMore(true);
    fetchPage(activeCatalog, activeGenre, 0, false);
  }, [activeCatalog, activeGenre, fetchPage]);

  // Infinite scroll via IntersectionObserver on sentinel.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !activeCatalog || !hasMore || loading || loadingMore || loadError) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          fetchPage(activeCatalog, activeGenre, items.length, true);
        }
      },
      { rootMargin: '320px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [activeCatalog, activeGenre, hasMore, loading, loadingMore, loadError, items.length, fetchPage]);

  const visibleItems = useMemo(
    () => applyFilter(items, { ...filter, genre: null }, lib.watchedIds),
    [items, filter, lib.watchedIds],
  );

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of kindCatalogs) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
    return counts;
  }, [kindCatalogs]);

  const catalogOptions = useMemo(
    () =>
      kindCatalogs.map((c) => ({
        value: `${c.addon}:${c.type}:${c.id}`,
        label: (duplicateNames.get(c.name) ?? 0) > 1 ? `${c.addonName} · ${c.name}` : c.name,
      })),
    [kindCatalogs, duplicateNames],
  );

  const genreOptions = useMemo(() => {
    if (!activeCatalog) return [];
    const list = activeCatalog.genres.map((g) => ({ value: g, label: g }));
    return activeCatalog.genreRequired ? list : [{ value: '__all__', label: 'All genres' }, ...list];
  }, [activeCatalog]);

  const hasFiltersSet =
    activeGenre !== defaultGenre || filter.sort !== 'recent' || filter.watched !== 'all';

  function resetFilters() {
    setGenre(defaultGenre);
    setFilter(defaultFilter());
  }

  const activeCatalogLabel =
    catalogOptions.find((o) => activeCatalog && o.value === `${activeCatalog.addon}:${activeCatalog.type}:${activeCatalog.id}`)
      ?.label ?? 'Catalog';

  const sortText = filter.sort === 'recent' ? 'Catalog order' : sortLabel(filter);

  return (
    <div class="discover-page">
      {!lib.signedIn && (
        <div class="signin-banner">
          <span>Browsing public catalogs. Sign in to include your personal addons and library state.</span>
          <button type="button" class="button primary small" onClick={lib.onSignIn}>
            Sign in
          </button>
        </div>
      )}

      <div class="sticky-toolbar" role="toolbar" aria-label="Discover filters">
        <div class="toolbar-group">
          <DropdownButton
            label="Type"
            value={kind}
            valueLabel={kind === 'movie' ? 'Movies' : 'Series'}
            options={TYPE_OPTIONS}
            onChange={(next) => {
              setKind(next);
              setCatKey('');
              setGenre(null);
            }}
          />

          {catalogOptions.length > 0 && activeCatalog && (
            <DropdownButton
              label="Catalog"
              value={`${activeCatalog.addon}:${activeCatalog.type}:${activeCatalog.id}`}
              valueLabel={activeCatalogLabel}
              options={catalogOptions}
              onChange={(val) => {
                setCatKey(val);
                setGenre(null);
              }}
            />
          )}

          {genreOptions.length > 0 && (
            <DropdownButton
              label="Genre"
              value={activeGenre ?? '__all__'}
              valueLabel={activeGenre ?? 'All genres'}
              options={genreOptions}
              active={activeGenre !== defaultGenre}
              onChange={(val) => setGenre(val === '__all__' ? null : val)}
            />
          )}

          <DropdownButton
            label="Sort"
            value={filter.sort}
            valueLabel={sortText}
            options={SORT_OPTIONS}
            active={filter.sort !== 'recent'}
            onChange={(sort) => setFilter((f) => ({ ...f, sort, byRating: false }))}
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

          {hasFiltersSet && (
            <button type="button" class="chip-button subtle" onClick={resetFilters}>
              <RotateCcw size={13} />
              <span>Reset</span>
            </button>
          )}
        </div>

        <div class="toolbar-group">
          <button
            type="button"
            class={`chip-button ${compact ? 'active' : ''}`}
            aria-label={`Grid density: ${compact ? 'Compact' : 'Standard'}`}
            onClick={() => onPref('discoverDensity', compact ? 'standard' : 'compact')}
          >
            <LayoutGrid size={14} />
            <span>{compact ? 'Compact' : 'Standard'}</span>
          </button>

          <button
            type="button"
            class={`icon-button small-icon ${showPreview ? 'active-icon' : ''}`}
            title={showPreview ? 'Hide preview panel' : 'Show preview panel'}
            aria-label={showPreview ? 'Hide preview panel' : 'Show preview panel'}
            aria-pressed={showPreview}
            onClick={() => togglePreview(!showPreview)}
          >
            {showPreview ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
          </button>
        </div>
      </div>

      {catsError && (
        <div class="inline-error" role="alert">
          <p>{catsError}</p>
          <button type="button" class="button small" onClick={loadCatalogs}>
            Try again
          </button>
        </div>
      )}

      <div class={`discover-body ${showPreview && selected ? 'with-preview' : ''}`}>
        <div class="discover-grid-area">
          {loadError && (
            <div class="inline-error" role="alert">
              <p>{loadError}</p>
              {activeCatalog && (
                <button
                  type="button"
                  class="button small"
                  onClick={() => fetchPage(activeCatalog, activeGenre, 0, false)}
                >
                  Try again
                </button>
              )}
            </div>
          )}

          <div ref={gridRef} class={`poster-grid ${compact ? 'compact' : ''}`}>
            {catsLoading || loading
              ? Array.from({ length: 18 }).map((_, i) => <CardSkeleton key={i} compact={compact} />)
              : visibleItems.map((item) => (
                  <Card
                    key={titleKey(item)}
                    title={item}
                    lib={gridLib}
                    compact={compact}
                    active={selected ? titleKey(selected) === titleKey(item) : false}
                    onOpen={(t) => onOpenTitle(t)}
                    onClick={(t) => {
                      rememberPlace(t);
                      setSelected(t);
                    }}
                    onDblClick={(t) => onOpenTitle(t)}
                  />
                ))}
            {loadingMore &&
              Array.from({ length: 6 }).map((_, i) => <CardSkeleton key={`more-${i}`} compact={compact} />)}
          </div>

          {!catsLoading && !loading && !loadError && visibleItems.length === 0 && (
            <div class="empty compact-empty">
              <h2>No titles found</h2>
              <p class="note">
                {hasFiltersSet
                  ? 'Try resetting your filters or picking another catalog.'
                  : 'This catalog returned no titles.'}
              </p>
              {hasFiltersSet && (
                <button type="button" class="button" onClick={resetFilters}>
                  Reset filters
                </button>
              )}
            </div>
          )}

          {hasMore && !loading && !loadingMore && items.length > 0 && activeCatalog && (
            <div class="load-more-wrap" ref={sentinelRef}>
              <button
                type="button"
                class="button"
                onClick={() => fetchPage(activeCatalog, activeGenre, items.length, true)}
              >
                Load more
              </button>
            </div>
          )}
        </div>

        {showPreview && selected && (
          <PreviewDrawer
            title={selected}
            lib={lib}
            onOpen={() => onOpenTitle(selected)}
            onPlay={() => onOpenTitle(selected, { autoPlay: true })}
            onHide={() => togglePreview(false)}
          />
        )}
      </div>
    </div>
  );
}

export function PreviewDrawer(props: {
  title: api.Title;
  lib: LibraryActions;
  onOpen: () => void;
  onPlay: () => void;
  onHide: () => void;
}) {
  const { title, lib } = props;
  const [detail, setDetail] = useState<api.TitleDetail | null>(null);
  const [logoBroken, setLogoBroken] = useState(false);

  useEffect(() => {
    let stale = false;
    setDetail(null);
    setLogoBroken(false);
    api.getTitle(title.type, title.id).then(
      (d) => { if (!stale) setDetail(d); },
      () => {},
    );
    return () => {
      stale = true;
    };
  }, [title.type, title.id]);

  const shown = detail ?? title;
  const bg = shown.background || shown.poster || null;
  const inLib = lib.inLibrary.has(title.id);

  return (
    <aside class="preview-drawer" aria-label={`Preview of ${shown.name}`}>
      <div class="preview-top">
        <div
          class="preview-backdrop"
          style={bg ? { backgroundImage: `url(${JSON.stringify(bg)})` } : undefined}
        />
        <button
          type="button"
          class="icon-button preview-close"
          aria-label="Hide preview panel"
          title="Hide preview panel"
          onClick={props.onHide}
        >
          <X size={16} />
        </button>
      </div>

      <div class="preview-body">
        {shown.logo && !logoBroken ? (
          <img
            class="preview-logo"
            src={shown.logo}
            alt={shown.name}
            decoding="async"
            onError={() => setLogoBroken(true)}
          />
        ) : (
          <h2 class="preview-title">{shown.name}</h2>
        )}

        <div class="facts">
          {shown.imdbRating && <span class="rating">★ {shown.imdbRating}</span>}
          {shown.releaseInfo && <span>{shown.releaseInfo}</span>}
          {shown.runtime && <span>{shown.runtime}</span>}
        </div>
        {!!shown.genres?.length && (
          <p class="note">{shown.genres.slice(0, 4).join(', ')}</p>
        )}

        <p class="preview-desc">{shown.description || 'No overview available for this title.'}</p>

        <div class="preview-actions">
          <button type="button" class="button primary" onClick={props.onPlay}>
            <Play size={15} fill="currentColor" /> Play
          </button>
          <button type="button" class="button" onClick={props.onOpen}>
            Open title
          </button>
          <button
            type="button"
            class="icon-button preview-lib-btn"
            aria-label={inLib ? 'Remove from library' : 'Add to library'}
            title={inLib ? 'In library' : 'Add to library'}
            onClick={() => lib.toggleLibrary(shown)}
          >
            {inLib ? <Check size={16} /> : <Plus size={16} />}
          </button>
        </div>

        <p class="note">Double-click or press Enter on any poster to open the full page.</p>
      </div>
    </aside>
  );
}
