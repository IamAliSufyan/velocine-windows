import { openUrl } from '@tauri-apps/plugin-opener';
import {
  AlertTriangle,
  Check,
  Film,
  HardDrive,
  MoreHorizontal,
  Play,
  Plus,
  Search,
  SlidersHorizontal,
  Users,
  X,
} from 'lucide-preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { Card, CardSkeleton, type LibraryActions } from './Card';
import { ScrollRow } from './Home';
import { DropdownButton, Menu, type MenuAnchor } from './Menu';
import {
  episodesUpTo,
  formatEpisodeCode,
  formatReleaseDate,
  friendlyError,
  resumeLabel,
  titleKey,
  youtubeUrl,
} from './pages';
import {
  filterChips,
  filterSources,
  isDirect,
  quickFilter,
  type QuickMode,
  SORT_OPTIONS,
  type SortId,
  sortSources,
  type StreamItem,
} from './sources';
import { toast } from './Toast';

const QUICK_PILLS: readonly { id: QuickMode; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: '4k', label: '4K' },
  { id: '1080p', label: '1080p' },
  { id: 'direct', label: 'Direct' },
];

export function TitlePage(props: {
  type: string;
  id: string;
  name: string;
  initialVideoId?: string | null;
  autoPlay?: boolean;
  lib: LibraryActions;
  onLibraryChanged: () => void;
  onOpenTitle: (t: api.Title) => void;
  onSearch: (query: string) => void;
  onPlaySource: (title: api.Title, videoId: string, displayName: string, source: StreamItem, fromStart?: boolean) => void;
}) {
  const { type, id, name, lib, onLibraryChanged, onOpenTitle, onSearch, onPlaySource } = props;
  const [detail, setDetail] = useState<api.TitleDetail | null>(null);
  const [state, setState] = useState<api.TitleState | null>(null);
  const [error, setError] = useState('');
  const [logoBroken, setLogoBroken] = useState(false);
  const [descExpanded, setDescExpanded] = useState(false);

  const [season, setSeason] = useState<number>(1);
  const [selectedVideoId, setSelectedVideoId] = useState<string | null>(props.initialVideoId ?? null);

  const [similar, setSimilar] = useState<api.Title[]>([]);
  const [similarLoading, setSimilarLoading] = useState(false);

  // Sources panel state
  const [streams, setStreams] = useState<StreamItem[]>([]);
  const [streamsDone, setStreamsDone] = useState(false);
  const [streamsError, setStreamsError] = useState('');
  const [sortId, setSortId] = useState<SortId>('seeders');
  const [quick, setQuick] = useState<QuickMode>('all');
  const [activeChips, setActiveChips] = useState<Set<string>>(() => new Set());
  const [sourceSearch, setSourceSearch] = useState('');
  const [filterAnchor, setFilterAnchor] = useState<MenuAnchor | null>(null);
  const filterBtnRef = useRef<HTMLButtonElement>(null);

  const [pendingPlay, setPendingPlay] = useState(Boolean(props.autoPlay));
  const detailSeq = useRef(0);
  const streamSeq = useRef(0);
  const similarSeq = useRef(0);
  const stateSeq = useRef(0);

  const isSeries = (detail?.type ?? type) === 'series' && (detail?.videos.length ?? 0) > 0;

  const loadDetail = useCallback(() => {
    const seq = ++detailSeq.current;
    setError('');
    setLogoBroken(false);
    setDescExpanded(false);
    Promise.all([
      api.getTitle(type, id),
      api.titleState(type, id).catch(() => null),
    ]).then(
      ([d, st]) => {
        if (detailSeq.current !== seq) return;
        setDetail(d);
        setState(st);

        if (d.type === 'series' && d.videos.length > 0) {
          const requested = props.initialVideoId ? d.videos.find((v) => v.id === props.initialVideoId) : null;
          const nextEp =
            requested ??
            (st?.nextId ? d.videos.find((v) => v.id === st.nextId) : null) ??
            (st?.videoId ? d.videos.find((v) => v.id === st.videoId) : null) ??
            d.videos.find((v) => v.season === (st?.season ?? 1)) ??
            d.videos[0];
          if (nextEp) {
            setSeason(nextEp.season);
            setSelectedVideoId(nextEp.id);
          }
        } else {
          setSelectedVideoId(d.id);
        }
      },
      (err) => {
        if (detailSeq.current !== seq) return;
        setError(friendlyError(err, 'Check your internet connection and try again.'));
      },
    );
  }, [type, id, props.initialVideoId]);

  useEffect(() => {
    loadDetail();
  }, [loadDetail]);

  const reloadState = useCallback(() => {
    const seq = ++stateSeq.current;
    api.titleState(type, id).then(
      (st) => {
        if (stateSeq.current === seq) setState(st);
      },
      () => {},
    );
  }, [type, id]);

  // Load "More like this" once detail arrives.
  useEffect(() => {
    if (!detail || !detail.genres?.length) {
      setSimilar([]);
      setSimilarLoading(false);
      return;
    }
    const seq = ++similarSeq.current;
    setSimilarLoading(true);
    api.similarTitles(detail).then(
      (list) => {
        if (similarSeq.current !== seq) return;
        setSimilar(list.filter((item) => item.id !== detail.id));
        setSimilarLoading(false);
      },
      () => {
        if (similarSeq.current === seq) {
          setSimilar([]);
          setSimilarLoading(false);
        }
      },
    );
  }, [detail]);

  const activeVideo = useMemo(() => {
    if (!detail || !isSeries) return null;
    return detail.videos.find((v) => v.id === selectedVideoId) ?? detail.videos[0] ?? null;
  }, [detail, isSeries, selectedVideoId]);

  const activeVideoId = isSeries ? (activeVideo?.id ?? null) : (detail?.id ?? id);

  // Stream loading with stale-answer protection.
  const loadActiveStreams = useCallback(() => {
    if (!activeVideoId) return;
    const seq = ++streamSeq.current;
    setStreams([]);
    setStreamsDone(false);
    setStreamsError('');
    api
      .loadStreams(detail?.type ?? type, activeVideoId, (update) => {
        if (streamSeq.current !== seq) return;
        setStreams(update.items);
        if (update.done) setStreamsDone(true);
      })
      .catch((err) => {
        if (streamSeq.current !== seq) return;
        setStreamsError(friendlyError(err, 'Check your internet connection or addons and try again.'));
        setStreamsDone(true);
      });
  }, [detail?.type, type, activeVideoId]);

  useEffect(() => {
    loadActiveStreams();
  }, [loadActiveStreams]);

  // Seasons and episodes
  const seasons = useMemo(() => {
    if (!detail || !isSeries) return [];
    if (state?.seasons.length) return state.seasons;
    const set = new Set(detail.videos.map((v) => v.season));
    return [...set].sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
  }, [detail, isSeries, state?.seasons]);

  const seasonEpisodes = useMemo(() => {
    if (!detail || !isSeries) return [];
    return detail.videos
      .filter((v) => v.season === season)
      .sort((a, b) => a.episode - b.episode);
  }, [detail, isSeries, season]);

  const watchedEpSet = useMemo(() => new Set(state?.watchedIds ?? []), [state?.watchedIds]);
  const allSeasonWatched =
    seasonEpisodes.length > 0 && seasonEpisodes.every((ep) => watchedEpSet.has(ep.id));

  // Sorted and filtered sources
  const chips = useMemo(() => filterChips(streams, activeChips), [streams, activeChips]);
  const sortedAll = useMemo(() => sortSources(streams, sortId), [streams, sortId]);
  const visibleSources = useMemo(() => {
    const q = quickFilter(streams, quick);
    const f = filterSources(q, activeChips, sourceSearch);
    return sortSources(f, sortId);
  }, [streams, quick, activeChips, sourceSearch, sortId]);

  const playDisplayName = useMemo(() => {
    const titleName = detail?.name || name;
    if (isSeries && activeVideo) {
      const code = formatEpisodeCode(activeVideo.season, activeVideo.episode);
      return activeVideo.title ? `${titleName} · ${code} ${activeVideo.title}` : `${titleName} · ${code}`;
    }
    return titleName;
  }, [detail?.name, name, isSeries, activeVideo]);

  const playFirstSource = useCallback(
    (sourceOverride?: StreamItem) => {
      if (!detail || !activeVideoId) return;
      const chosen = sourceOverride ?? visibleSources[0] ?? sortedAll[0];
      if (chosen) {
        setPendingPlay(false);
        onPlaySource(detail, activeVideoId, playDisplayName, chosen, false);
        return;
      }
      if (!streamsDone) {
        setPendingPlay(true);
        toast('Waiting for the first source to arrive...');
        return;
      }
      toast('None of your addons has a source for this.');
    },
    [detail, activeVideoId, visibleSources, sortedAll, streamsDone, onPlaySource, playDisplayName],
  );

  // Fulfill pending Play (from autoPlay or clicking Play while sources are still arriving).
  useEffect(() => {
    if (!pendingPlay || !detail || !activeVideoId) return;
    const chosen = visibleSources[0] ?? sortedAll[0];
    if (chosen) {
      setPendingPlay(false);
      onPlaySource(detail, activeVideoId, playDisplayName, chosen, false);
    } else if (streamsDone) {
      setPendingPlay(false);
    }
  }, [pendingPlay, detail, activeVideoId, visibleSources, sortedAll, streamsDone, onPlaySource, playDisplayName]);

  async function toggleInLibrary() {
    if (!detail) return;
    if (!lib.signedIn) {
      toast('Sign in to save titles to your library.');
      return;
    }
    const next = !(state?.inLibrary ?? lib.inLibrary.has(detail.id));
    setState((s) => (s ? { ...s, inLibrary: next } : s));
    try {
      await api.editLibrary([detail], { kind: 'added', value: next });
      reloadState();
      onLibraryChanged();
      toast(next ? `Added "${detail.name}" to your library` : `Removed "${detail.name}" from your library`);
    } catch (err) {
      reloadState();
      toast(friendlyError(err, 'Try again in a moment.'));
    }
  }

  async function toggleTitleWatched() {
    if (!detail) return;
    if (!lib.signedIn) {
      toast('Sign in to mark titles watched.');
      return;
    }
    const next = !(state?.watched ?? lib.watchedIds.has(detail.id));
    setState((s) => (s ? { ...s, watched: next } : s));
    try {
      await api.editLibrary([detail], { kind: 'watched', value: next });
      reloadState();
      onLibraryChanged();
      toast(next ? `Marked "${detail.name}" watched` : `Marked "${detail.name}" unwatched`);
    } catch (err) {
      reloadState();
      toast(friendlyError(err, 'Try again in a moment.'));
    }
  }

  async function markEpisodes(ids: string[], value: boolean, label: string) {
    if (!detail || !ids.length) return;
    if (!lib.signedIn) {
      toast('Sign in to track watched episodes.');
      return;
    }
    setState((s) => {
      if (!s) return s;
      const set = new Set(s.watchedIds);
      for (const epId of ids) {
        if (value) set.add(epId);
        else set.delete(epId);
      }
      return { ...s, watchedIds: [...set] };
    });
    try {
      await api.editLibrary([detail], { kind: 'episodes', ids, value });
      reloadState();
      onLibraryChanged();
      toast(label);
    } catch (err) {
      reloadState();
      toast(friendlyError(err, 'Try again in a moment.'));
    }
  }

  function toggleChip(chipId: string) {
    setActiveChips((prev) => {
      const next = new Set(prev);
      if (next.has(chipId)) next.delete(chipId);
      else next.add(chipId);
      return next;
    });
  }

  function clearSourceFilters() {
    setQuick('all');
    setActiveChips(new Set());
    setSourceSearch('');
  }

  const trailerLink = youtubeUrl(detail?.trailer);
  const inLib = state?.inLibrary ?? lib.inLibrary.has(id);
  const isWatched = state?.watched ?? lib.watchedIds.has(id);
  const primaryLabel = resumeLabel(state, activeVideo, isSeries);
  const bg = detail?.background || detail?.poster || null;
  const activeSortOption = SORT_OPTIONS.find((o) => o.id === sortId) ?? SORT_OPTIONS[0];
  const hasSourceFilters = quick !== 'all' || activeChips.size > 0 || sourceSearch.trim().length > 0;

  const chipGroups = useMemo(() => {
    const groups: Record<'Quality' | 'Video' | 'Languages', typeof chips> = {
      Quality: [],
      Video: [],
      Languages: [],
    };
    for (const c of chips) groups[c.group].push(c);
    return groups;
  }, [chips]);

  return (
    <div class="title-page-v2">
      <div
        class="title-backdrop"
        style={bg ? { backgroundImage: `url(${JSON.stringify(bg)})` } : undefined}
      />

      <div class="title-split">
        <div class="title-left">
          <header class="title-hero-head">
            {detail?.logo && !logoBroken ? (
              <img
                class="title-logo"
                src={detail.logo}
                alt={detail.name}
                decoding="async"
                onError={() => setLogoBroken(true)}
              />
            ) : (
              <h1 class="title-heading">{detail?.name || name}</h1>
            )}

            {detail ? (
              <>
                <div class="facts">
                  {detail.imdbRating && <span class="rating">★ {detail.imdbRating}</span>}
                  {detail.releaseInfo && <span>{detail.releaseInfo}</span>}
                  {detail.runtime && <span>{detail.runtime}</span>}
                  {!!detail.genres?.length && <span>{detail.genres.slice(0, 4).join(', ')}</span>}
                </div>

                <div class="title-actions">
                  <button
                    type="button"
                    class="button primary"
                    disabled={pendingPlay && !streamsDone}
                    onClick={() => playFirstSource()}
                  >
                    <Play size={16} fill="currentColor" />
                    <span>{pendingPlay && !streamsDone ? 'Starting...' : primaryLabel}</span>
                  </button>

                  <button
                    type="button"
                    class="button"
                    aria-pressed={inLib}
                    onClick={() => void toggleInLibrary()}
                  >
                    {inLib ? <Check size={16} /> : <Plus size={16} />}
                    <span>{inLib ? 'In library' : 'Library'}</span>
                  </button>

                  {trailerLink && (
                    <button
                      type="button"
                      class="button"
                      onClick={() => {
                        void openUrl(trailerLink).catch((err) => {
                          toast(friendlyError(err, 'Check your default browser settings and try again.'));
                        });
                      }}
                    >
                      <Film size={16} />
                      <span>Trailer</span>
                    </button>
                  )}

                  <button
                    type="button"
                    class="button"
                    aria-pressed={isWatched}
                    onClick={() => void toggleTitleWatched()}
                  >
                    <Check size={16} />
                    <span>{isWatched ? 'Watched' : 'Mark watched'}</span>
                  </button>
                </div>

                <div class="title-overview">
                  <p class={descExpanded ? '' : 'clamped-3'}>
                    {detail.description || 'No overview available for this title.'}
                  </p>
                  {(detail.description?.length ?? 0) > 200 && (
                    <button
                      type="button"
                      class="text-button small-link"
                      onClick={() => setDescExpanded((e) => !e)}
                    >
                      {descExpanded ? 'Show less' : 'Show more'}
                    </button>
                  )}
                </div>
              </>
            ) : error ? (
              <div class="inline-error" role="alert">
                <p>{error}</p>
                <button type="button" class="button small" onClick={loadDetail}>
                  Try again
                </button>
              </div>
            ) : (
              <div class="title-skeletons" aria-hidden="true">
                <div class="skeleton pulse" style={{ width: 260, height: 18 }} />
                <div class="skeleton pulse" style={{ width: 320, height: 40 }} />
                <div class="skeleton pulse" style={{ width: '100%', maxWidth: 560, height: 68 }} />
              </div>
            )}
          </header>

          {isSeries && detail && (
            <section class="episodes-section" aria-label="Episodes">
              <div class="seasons-bar">
                <div class="season-tabs" role="tablist" aria-label="Seasons">
                  {seasons.map((s) => (
                    <button
                      key={s}
                      type="button"
                      role="tab"
                      aria-selected={s === season}
                      class={`nav-tab small-tab ${s === season ? 'active' : ''}`}
                      onClick={() => setSeason(s)}
                    >
                      {s === 0 ? 'Specials' : `Season ${s}`}
                    </button>
                  ))}
                </div>

                {seasonEpisodes.length > 0 && (
                  <button
                    type="button"
                    class="chip-button"
                    onClick={() =>
                      void markEpisodes(
                        seasonEpisodes.map((e) => e.id),
                        !allSeasonWatched,
                        allSeasonWatched
                          ? `Marked ${season === 0 ? 'Specials' : `Season ${season}`} unwatched`
                          : `Marked ${season === 0 ? 'Specials' : `Season ${season}`} watched`,
                      )
                    }
                  >
                    <Check size={14} />
                    <span>{allSeasonWatched ? 'Mark season unwatched' : 'Mark season watched'}</span>
                  </button>
                )}
              </div>

              <div class="episode-list" role="list">
                {seasonEpisodes.map((ep) => {
                  const isActive = activeVideo?.id === ep.id;
                  const epWatched = watchedEpSet.has(ep.id);
                  const epProgress =
                    state && state.videoId === ep.id && state.offsetMs > 0 && state.durationMs > 0
                      ? Math.min(1, state.offsetMs / state.durationMs)
                      : 0;
                  return (
                    <EpisodeRow
                      key={ep.id}
                      video={ep}
                      active={isActive}
                      watched={epWatched}
                      progress={epProgress}
                      onSelect={() => setSelectedVideoId(ep.id)}
                      onToggleWatched={() =>
                        void markEpisodes(
                          [ep.id],
                          !epWatched,
                          `${formatEpisodeCode(ep.season, ep.episode)} marked ${epWatched ? 'unwatched' : 'watched'}`,
                        )
                      }
                      onMarkUpToHere={() =>
                        void markEpisodes(
                          episodesUpTo(detail.videos, ep.id),
                          true,
                          `Marked watched up to ${formatEpisodeCode(ep.season, ep.episode)}`,
                        )
                      }
                    />
                  );
                })}
              </div>
            </section>
          )}

          {detail && detail.cast.length > 0 && (
            <section class="cast-section" aria-label="Cast">
              <h2>Cast</h2>
              <div class="cast-chips">
                {detail.cast.slice(0, 14).map((person) => (
                  <button
                    key={person}
                    type="button"
                    class="chip-button"
                    onClick={() => onSearch(person)}
                  >
                    {person}
                  </button>
                ))}
              </div>
            </section>
          )}

          {(similarLoading || similar.length > 0) && (
            <div class="similar-section">
              <ScrollRow title="More like this" count={similarLoading ? undefined : similar.length}>
                {similarLoading
                  ? Array.from({ length: 6 }).map((_, i) => <CardSkeleton key={i} inRow />)
                  : similar.map((item) => (
                      <Card key={titleKey(item)} title={item} lib={lib} inRow onOpen={onOpenTitle} />
                    ))}
              </ScrollRow>
            </div>
          )}
        </div>

        <aside class="sources-panel" aria-label="Sources">
          <div class="sources-head">
            <div class="sources-title-wrap">
              <h2>
                {isSeries && activeVideo
                  ? `${formatEpisodeCode(activeVideo.season, activeVideo.episode)}${activeVideo.title ? ` · ${activeVideo.title}` : ''}`
                  : 'Sources'}
              </h2>
              {!streamsDone && <span class="note">Loading addons...</span>}
            </div>
            <div class="sources-count" aria-label="Source count">
              <strong>{visibleSources.length}</strong>
              {hasSourceFilters && <span>/ {streams.length}</span>}
            </div>
          </div>

          <div class="sources-controls">
            <DropdownButton
              label="Sort sources"
              value={sortId}
              valueLabel={activeSortOption.short}
              options={SORT_OPTIONS.map((o) => ({ value: o.id, label: o.label }))}
              onChange={setSortId}
            />

            <button
              ref={filterBtnRef}
              type="button"
              class={`chip-button ${activeChips.size > 0 ? 'active' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={Boolean(filterAnchor)}
              onClick={() => {
                if (filterAnchor) setFilterAnchor(null);
                else if (filterBtnRef.current) setFilterAnchor({ kind: 'element', el: filterBtnRef.current, align: 'right' });
              }}
            >
              <SlidersHorizontal size={14} />
              <span>Filters{activeChips.size ? ` (${activeChips.size})` : ''}</span>
            </button>

            <Menu
              anchor={filterAnchor}
              label="Filter sources"
              width={300}
              onClose={() => setFilterAnchor(null)}
            >
              <div class="source-filter-pop">
                <div class="edit-rows-head">
                  <strong>Filter sources</strong>
                  {activeChips.size > 0 && (
                    <button type="button" class="text-button small-link" onClick={() => setActiveChips(new Set())}>
                      Clear
                    </button>
                  )}
                </div>
                {chips.length === 0 ? (
                  <p class="note">Filter options appear once sources load.</p>
                ) : (
                  (['Quality', 'Video', 'Languages'] as const).map((group) =>
                    chipGroups[group].length > 0 ? (
                      <div key={group} class="filter-group">
                        <span class="filter-group-label">{group}</span>
                        <div class="filter-chip-list">
                          {chipGroups[group].map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              class={`pill small ${activeChips.has(c.id) ? 'active' : ''}`}
                              aria-pressed={activeChips.has(c.id)}
                              onClick={() => toggleChip(c.id)}
                            >
                              {c.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null,
                  )
                )}
              </div>
            </Menu>

            <label class="source-search">
              <Search size={14} />
              <input
                type="search"
                aria-label="Filter sources by keyword"
                placeholder="Filter..."
                value={sourceSearch}
                onInput={(e) => setSourceSearch(e.currentTarget.value)}
                spellcheck={false}
              />
              {sourceSearch && (
                <button
                  type="button"
                  class="icon-button tiny"
                  aria-label="Clear source search"
                  onClick={() => setSourceSearch('')}
                >
                  <X size={13} />
                </button>
              )}
            </label>
          </div>

          <div class="pill-group sources-quick" role="tablist" aria-label="Quick source filter">
            {QUICK_PILLS.map((p) => (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={quick === p.id}
                class={`pill small ${quick === p.id ? 'active' : ''}`}
                onClick={() => setQuick(p.id)}
              >
                {p.label}
              </button>
            ))}
          </div>

          {streamsError && (
            <div class="inline-error" role="alert">
              <p>{streamsError}</p>
              <button type="button" class="button small" onClick={loadActiveStreams}>
                Try again
              </button>
            </div>
          )}

          <div class="sources-list" role="list">
            {visibleSources.map((src, i) => (
              <SourceCard
                key={`${src.addonName}-${src.infoHash ?? src.url ?? i}-${i}`}
                source={src}
                onPlay={() => playFirstSource(src)}
              />
            ))}

            {!streamsDone &&
              Array.from({ length: visibleSources.length ? 2 : 5 }).map((_, i) => (
                <div key={`skel-${i}`} class="source-card skeleton pulse" style={{ height: 84 }} aria-hidden="true" />
              ))}

            {streamsDone && !streamsError && streams.length === 0 && (
              <div class="sources-empty">
                <strong>None of your addons has a source for this</strong>
                <p class="note">
                  {lib.signedIn
                    ? 'Try another episode or check your installed addons in Stremio.'
                    : 'Sign in with your account to use your installed addons.'}
                </p>
                {!lib.signedIn && (
                  <button type="button" class="button primary small" onClick={lib.onSignIn}>
                    Sign in
                  </button>
                )}
              </div>
            )}

            {streamsDone && streams.length > 0 && visibleSources.length === 0 && (
              <div class="sources-empty">
                <strong>No sources match your filters</strong>
                <p class="note">Clear filters or switch back to All to see all {streams.length} sources.</p>
                <button type="button" class="button small" onClick={clearSourceFilters}>
                  Clear filters
                </button>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

function EpisodeRow(props: {
  video: api.Video;
  active: boolean;
  watched: boolean;
  progress: number;
  onSelect: () => void;
  onToggleWatched: () => void;
  onMarkUpToHere: () => void;
}) {
  const { video } = props;
  const [broken, setBroken] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const code = formatEpisodeCode(video.season, video.episode);
  const date = formatReleaseDate(video.released);
  const pct = props.progress > 0.01 && props.progress < 0.98 ? Math.round(props.progress * 100) : 0;

  return (
    <div
      role="listitem"
      class={`episode-row ${props.active ? 'active' : ''}`}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setMenuAnchor({ kind: 'point', x: e.clientX, y: e.clientY });
      }}
    >
      <button
        type="button"
        class="episode-hit"
        aria-current={props.active ? 'true' : undefined}
        onClick={props.onSelect}
      >
        <div class="episode-thumb">
          {video.thumbnail && !broken ? (
            <img
              src={video.thumbnail}
              alt=""
              width={196}
              height={110}
              loading="lazy"
              decoding="async"
              onError={() => setBroken(true)}
            />
          ) : (
            <div class="poster-missing">
              <span>{code}</span>
            </div>
          )}
          {props.watched && (
            <span class="badge-watched" title="Watched" aria-label="Watched">
              <Check size={12} strokeWidth={2.5} />
            </span>
          )}
          {pct > 0 && (
            <div class="card-progress" aria-hidden="true">
              <div class="card-progress-fill" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>

        <div class="episode-info">
          <div class="episode-top">
            <span class="episode-num">E{video.episode}</span>
            <strong class="episode-title" title={video.title || code}>
              {video.title || `Episode ${video.episode}`}
            </strong>
            {date && <span class="episode-date">{date}</span>}
          </div>
          {video.overview && <p class="episode-overview">{video.overview}</p>}
        </div>
      </button>

      <div class="episode-actions">
        <button
          type="button"
          class={`icon-button small-icon ${props.watched ? 'watched-on' : ''}`}
          aria-label={props.watched ? `Mark ${code} unwatched` : `Mark ${code} watched`}
          title={props.watched ? 'Watched' : 'Mark watched'}
          onClick={props.onToggleWatched}
        >
          <Check size={15} />
        </button>
        <button
          type="button"
          class="icon-button small-icon"
          aria-label={`More actions for ${code}`}
          onClick={(e) => setMenuAnchor({ kind: 'element', el: e.currentTarget, align: 'right' })}
        >
          <MoreHorizontal size={15} />
        </button>
      </div>

      <Menu
        anchor={menuAnchor}
        label={`Actions for ${code}`}
        onClose={() => setMenuAnchor(null)}
        items={[
          { id: 'select', label: 'Load sources', onSelect: props.onSelect },
          {
            id: 'watched',
            label: props.watched ? 'Mark unwatched' : 'Mark watched',
            onSelect: props.onToggleWatched,
          },
          { id: 'upto', label: 'Mark watched up to here', onSelect: props.onMarkUpToHere },
        ]}
      />
    </div>
  );
}

export function SourceCard({ source, onPlay }: { source: StreamItem; onPlay: () => void }) {
  const { facts } = source;
  const qualityText =
    facts.resolution ||
    (facts.quality === 4
      ? '4K'
      : facts.quality === 3
        ? '1080p'
        : facts.quality === 2
          ? '720p'
          : facts.quality === 1
            ? '480p'
            : 'Stream');

  const sizeText =
    facts.sizeGb !== null
      ? facts.sizeGb >= 1
        ? `${facts.sizeGb.toFixed(1)} GB`
        : `${Math.round(facts.sizeGb * 1024)} MB`
      : null;

  const fileLine =
    facts.lines.length > 0
      ? facts.lines.join(' · ')
      : (source.title || source.name || 'Playable stream').replace(/\s*\n\s*/g, ' · ');

  const tags: string[] = [];
  if (facts.dv) tags.push('DV');
  else if (facts.hdr) tags.push('HDR');
  if (facts.hevc) tags.push('HEVC');
  if (facts.atmos) tags.push('Atmos');
  else if (facts.channels) tags.push(facts.channels);
  if (isDirect(source)) tags.push('Direct');

  return (
    <button
      type="button"
      role="listitem"
      class="source-card"
      onClick={onPlay}
      title={fileLine}
    >
      <div class="source-top">
        <span class={`source-quality q-${facts.quality}`}>{qualityText}</span>

        <div class="source-stats">
          {sizeText && (
            <span class="source-stat">
              <HardDrive size={12} /> {sizeText}
            </span>
          )}
          {facts.seeders !== null && (
            <span class="source-stat">
              <Users size={12} /> {facts.seeders.toLocaleString()}
            </span>
          )}
          {facts.heavy && (
            <span class="source-warn" title="Large file size">
              <AlertTriangle size={12} />
            </span>
          )}
        </div>

        <span class="source-addon" title={source.addonName}>
          {source.addonName}
        </span>
      </div>

      {tags.length > 0 && (
        <div class="source-tags">
          {tags.map((tag) => (
            <span key={tag} class="source-tag">
              {tag}
            </span>
          ))}
        </div>
      )}

      <p class="source-file">{fileLine}</p>
    </button>
  );
}
