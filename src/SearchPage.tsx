import { EyeOff, Search } from 'lucide-preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { Card, CardSkeleton, type LibraryActions } from './Card';
import { applyFilter, defaultFilter, sortLabel, type SortMode } from './filter';
import { DropdownButton } from './Menu';
import { friendlyError, titleKey } from './pages';

type SearchType = 'all' | 'movie' | 'series';

const SORT_OPTIONS: readonly { value: SortMode; label: string }[] = [
  { value: 'recent', label: 'Relevance' },
  { value: 'rating', label: 'IMDb Rating' },
  { value: 'year', label: 'Release Year' },
  { value: 'title', label: 'A-Z' },
];

export function SearchPage(props: {
  query: string;
  lib: LibraryActions;
  onQueryChange: (query: string) => void;
  onOpenTitle: (t: api.Title) => void;
}) {
  const { query, lib, onQueryChange, onOpenTitle } = props;
  const [draft, setDraft] = useState(query);
  const [items, setItems] = useState<api.Title[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [typeFilter, setTypeFilter] = useState<SearchType>('all');
  const [sort, setSort] = useState<SortMode>('recent');
  const [hideWatched, setHideWatched] = useState(false);
  const reqSeq = useRef(0);

  useEffect(() => {
    setDraft(query);
  }, [query]);

  const runSearch = useCallback((q: string) => {
    const clean = q.trim();
    const seq = ++reqSeq.current;
    if (!clean) {
      setItems([]);
      setLoading(false);
      setError('');
      return;
    }
    setLoading(true);
    setError('');
    void api.addRecentSearch(clean).catch(() => {});

    const libReq = api.searchLibrary(clean).catch(() => [] as api.Title[]);
    const addonsReq = api.searchAddons(clean);

    Promise.all([libReq, addonsReq]).then(
      ([inLib, fromAddons]) => {
        if (reqSeq.current !== seq) return;
        const seen = new Set<string>();
        const merged: api.Title[] = [];
        for (const t of [...inLib, ...fromAddons]) {
          const k = titleKey(t);
          if (!seen.has(k)) {
            seen.add(k);
            merged.push(t);
          }
        }
        setItems(merged);
        setLoading(false);
      },
      (err) => {
        if (reqSeq.current !== seq) return;
        setError(friendlyError(err, 'Check your internet connection and try again.'));
        setLoading(false);
      },
    );
  }, []);

  useEffect(() => {
    runSearch(query);
  }, [query, runSearch]);

  const visible = useMemo(() => {
    const byType = typeFilter === 'all' ? items : items.filter((t) => t.type === typeFilter);
    return applyFilter(
      byType,
      { ...defaultFilter(), sort, watched: hideWatched ? 'hide' : 'all' },
      lib.watchedIds,
    );
  }, [items, typeFilter, sort, hideWatched, lib.watchedIds]);

  const sortText = sort === 'recent' ? 'Relevance' : sortLabel({ byRating: false, sort });

  function onSubmit(e: Event) {
    e.preventDefault();
    const next = draft.trim();
    if (next && next !== query) onQueryChange(next);
    else if (next) runSearch(next);
  }

  return (
    <div class="search-page">
      <div class="sticky-toolbar search-toolbar">
        <form class="search-inline-form" onSubmit={onSubmit}>
          <Search size={15} />
          <input
            type="search"
            aria-label="Search query"
            placeholder="Search movies and series"
            value={draft}
            onInput={(e) => setDraft(e.currentTarget.value)}
            spellcheck={false}
          />
        </form>

        <div class="toolbar-group">
          <div class="pill-group" role="tablist" aria-label="Filter search results by type">
            {([
              ['all', 'All'],
              ['movie', 'Movies'],
              ['series', 'Series'],
            ] as const).map(([val, label]) => (
              <button
                key={val}
                type="button"
                role="tab"
                aria-selected={typeFilter === val}
                class={`pill ${typeFilter === val ? 'active' : ''}`}
                onClick={() => setTypeFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>

          <DropdownButton
            label="Sort results"
            value={sort}
            valueLabel={sortText}
            options={SORT_OPTIONS}
            active={sort !== 'recent'}
            onChange={setSort}
          />

          <button
            type="button"
            class={`chip-button ${hideWatched ? 'active' : ''}`}
            aria-pressed={hideWatched}
            onClick={() => setHideWatched((h) => !h)}
          >
            <EyeOff size={14} />
            <span>Hide watched</span>
          </button>

          {!loading && query.trim() && (
            <span class="result-count">
              <strong>{visible.length}</strong> {visible.length === 1 ? 'result' : 'results'}
            </span>
          )}
        </div>
      </div>

      {error && (
        <div class="inline-error" role="alert">
          <p>{error}</p>
          <button type="button" class="button small" onClick={() => runSearch(query)}>
            Try again
          </button>
        </div>
      )}

      {!query.trim() ? (
        <div class="empty compact-empty">
          <h2>Search your addons and library</h2>
          <p class="note">Type a movie, series, or actor name above.</p>
        </div>
      ) : (
        <>
          <div class="poster-grid">
            {loading
              ? Array.from({ length: 12 }).map((_, i) => <CardSkeleton key={i} />)
              : visible.map((t) => <Card key={titleKey(t)} title={t} lib={lib} onOpen={onOpenTitle} />)}
          </div>

          {!loading && !error && visible.length === 0 && (
            <div class="empty compact-empty">
              <h2>Nothing found for "{query.trim()}"</h2>
              <p class="note">
                {typeFilter !== 'all' || hideWatched
                  ? 'Try clearing your type or watched filters.'
                  : 'Check the spelling or try a different search term.'}
              </p>
              {(typeFilter !== 'all' || hideWatched) && (
                <button
                  type="button"
                  class="button"
                  onClick={() => {
                    setTypeFilter('all');
                    setHideWatched(false);
                  }}
                >
                  Show all results
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
