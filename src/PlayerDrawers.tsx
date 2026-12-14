import { Check, Maximize2, Pause, Play, Search, SlidersHorizontal, X } from 'lucide-preact';
import type { ComponentChildren, RefObject } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { DropdownButton, Menu, type MenuAnchor } from './Menu';
import { formatEpisodeCode, formatReleaseDate, friendlyError } from './pages';
import {
  episodesInSeason,
  formatEpisodeShort,
  isSameSource,
  matchEpisodeSource,
  sortSeasons,
} from './playerHelpers';
import {
  filterChips,
  filterSources,
  quickFilter,
  type QuickMode,
  SORT_OPTIONS,
  type SortId,
  sortSources,
  type StreamItem,
} from './sources';
import { SourceCard } from './TitlePage';

const QUICK_PILLS: readonly { id: QuickMode; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: '4k', label: '4K' },
  { id: '1080p', label: '1080p' },
  { id: 'direct', label: 'Direct' },
];

export function PlayerDrawer(props: {
  title: string;
  subtitle?: string | null;
  animate: boolean;
  drawerRef: RefObject<HTMLDivElement>;
  onClose: () => void;
  headerExtra?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <aside
      ref={props.drawerRef}
      class={`player-drawer ${props.animate ? 'animate' : ''}`}
      role="dialog"
      aria-label={props.title}
    >
      <div class="drawer-head">
        <div class="drawer-head-text">
          <h3>{props.title}</h3>
          {props.subtitle && (
            <p class="drawer-subtitle" title={props.subtitle}>
              {props.subtitle}
            </p>
          )}
        </div>
        {props.headerExtra}
        <button
          type="button"
          class="panel-close"
          aria-label={`Close ${props.title}`}
          onClick={props.onClose}
        >
          <X size={16} />
        </button>
      </div>
      <div class="drawer-body">{props.children}</div>
    </aside>
  );
}

export function SourcesDrawer(props: {
  title: api.Title;
  videoId: string;
  targetVideo?: api.Video | null;
  initialStreams?: StreamItem[] | null;
  playingVideoId: string;
  playingSource: StreamItem;
  animate: boolean;
  drawerRef: RefObject<HTMLDivElement>;
  onClose: () => void;
  onPickSource: (videoId: string, targetVideo: api.Video | null, source: StreamItem) => void;
}) {
  const { title, videoId, targetVideo, initialStreams, playingVideoId, playingSource } = props;
  const [streams, setStreams] = useState<StreamItem[]>(() => (initialStreams ? [...initialStreams] : []));
  const [done, setDone] = useState(() => Boolean(initialStreams));
  const [error, setError] = useState('');
  const [sortId, setSortId] = useState<SortId>('seeders');
  const [quick, setQuick] = useState<QuickMode>('all');
  const [activeChips, setActiveChips] = useState<Set<string>>(() => new Set());
  const [search, setSearch] = useState('');
  const [filterAnchor, setFilterAnchor] = useState<MenuAnchor | null>(null);
  const filterBtnRef = useRef<HTMLButtonElement>(null);
  const seqRef = useRef(0);

  const load = useCallback(() => {
    const seq = ++seqRef.current;
    setStreams([]);
    setDone(false);
    setError('');
    api
      .loadStreams(title.type, videoId, (update) => {
        if (seqRef.current !== seq) return;
        setStreams(update.items);
        if (update.done) setDone(true);
      })
      .catch((err) => {
        if (seqRef.current !== seq) return;
        setError(friendlyError(err, 'Check your internet connection or addons and try again.'));
        setDone(true);
      });
  }, [title.type, videoId]);

  useEffect(() => {
    if (initialStreams) {
      setStreams([...initialStreams]);
      setDone(true);
      setError('');
      return;
    }
    load();
    return () => {
      seqRef.current += 1;
    };
  }, [initialStreams, load]);

  const chips = useMemo(() => filterChips(streams, activeChips), [streams, activeChips]);
  const visibleSources = useMemo(() => {
    const q = quickFilter(streams, quick);
    const f = filterSources(q, activeChips, search);
    return sortSources(f, sortId);
  }, [streams, quick, activeChips, search, sortId]);

  const chipGroups = useMemo(() => {
    const groups: Record<'Quality' | 'Video' | 'Languages', typeof chips> = {
      Quality: [],
      Video: [],
      Languages: [],
    };
    for (const c of chips) groups[c.group].push(c);
    return groups;
  }, [chips]);

  function toggleChip(chipId: string) {
    setActiveChips((prev) => {
      const next = new Set(prev);
      if (next.has(chipId)) next.delete(chipId);
      else next.add(chipId);
      return next;
    });
  }

  function clearFilters() {
    setQuick('all');
    setActiveChips(new Set());
    setSearch('');
  }

  const activeSortOption = SORT_OPTIONS.find((o) => o.id === sortId) ?? SORT_OPTIONS[0];
  const hasFilters = quick !== 'all' || activeChips.size > 0 || search.trim().length > 0;
  const isCurrentVideo = videoId === playingVideoId;
  const subtitle = targetVideo
    ? formatEpisodeShort(targetVideo)
    : !done
      ? 'Loading addons...'
      : null;

  return (
    <PlayerDrawer
      title="Sources"
      subtitle={subtitle}
      animate={props.animate}
      drawerRef={props.drawerRef}
      onClose={props.onClose}
      headerExtra={
        <div class="drawer-count" aria-label="Source count">
          <strong>{visibleSources.length}</strong>
          {hasFilters && <span> / {streams.length}</span>}
        </div>
      }
    >
      <div class="drawer-tools">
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
              else if (filterBtnRef.current) {
                setFilterAnchor({ kind: 'element', el: filterBtnRef.current, align: 'right' });
              }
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
                  <button
                    type="button"
                    class="text-button small-link"
                    onClick={() => setActiveChips(new Set())}
                  >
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
              value={search}
              onInput={(e) => setSearch(e.currentTarget.value)}
              spellcheck={false}
            />
            {search && (
              <button
                type="button"
                class="icon-button tiny"
                aria-label="Clear source search"
                onClick={() => setSearch('')}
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
      </div>

      {error && (
        <div class="inline-error" role="alert">
          <p>{error}</p>
          <button type="button" class="button small" onClick={load}>
            Try again
          </button>
        </div>
      )}

      <div class="drawer-list" role="list">
        {visibleSources.map((src, i) => {
          const isPlaying = isCurrentVideo && isSameSource(src, playingSource);
          return (
            <div
              key={`${src.addonName}-${src.infoHash ?? src.url ?? i}-${i}`}
              class={`drawer-source-item ${isPlaying ? 'playing' : ''}`}
            >
              {isPlaying && <span class="drawer-playing-tag">Playing</span>}
              <SourceCard
                source={src}
                onPlay={() => {
                  if (isPlaying) props.onClose();
                  else props.onPickSource(videoId, targetVideo ?? null, src);
                }}
              />
            </div>
          );
        })}

        {!done &&
          Array.from({ length: visibleSources.length ? 2 : 5 }).map((_, i) => (
            <div
              key={`skel-${i}`}
              class="source-card skeleton pulse"
              style={{ height: 84 }}
              aria-hidden="true"
            />
          ))}

        {done && !error && streams.length === 0 && (
          <div class="drawer-empty">
            <strong>No sources found</strong>
            <p class="note">None of your addons returned a source for this video.</p>
          </div>
        )}

        {done && streams.length > 0 && visibleSources.length === 0 && (
          <div class="drawer-empty">
            <strong>No sources match your filters</strong>
            <p class="note">Clear filters or switch back to All to see all {streams.length} sources.</p>
            <button type="button" class="button small" onClick={clearFilters}>
              Clear filters
            </button>
          </div>
        )}
      </div>
    </PlayerDrawer>
  );
}

export function EpisodesDrawer(props: {
  title: api.Title;
  playingVideoId: string;
  playingSource: StreamItem;
  detail: api.TitleDetail | null;
  detailLoading: boolean;
  detailError: string;
  watchedIds: ReadonlySet<string>;
  downloadedSource: (videoId: string) => StreamItem | null;
  animate: boolean;
  drawerRef: RefObject<HTMLDivElement>;
  onRetry: () => void;
  onClose: () => void;
  onStartEpisode: (video: api.Video, source: StreamItem) => void;
  onOpenSourcesForEpisode: (video: api.Video, streams: StreamItem[] | null) => void;
}) {
  const { title, playingVideoId, playingSource, detail, watchedIds } = props;
  const seasons = useMemo(() => (detail ? sortSeasons(detail.videos) : []), [detail]);
  const playingVideo = useMemo(
    () => detail?.videos.find((v) => v.id === playingVideoId) ?? null,
    [detail, playingVideoId],
  );

  const [season, setSeason] = useState<number>(() => playingVideo?.season ?? seasons[0] ?? 1);
  const [lookingId, setLookingId] = useState<string | null>(null);
  const seasonInitialized = useRef(false);
  const scrolledRef = useRef(false);
  const playingRowRef = useRef<HTMLButtonElement>(null);
  const lookupSeqRef = useRef(0);

  useEffect(() => {
    if (!detail || seasonInitialized.current) return;
    seasonInitialized.current = true;
    const target = playingVideo?.season ?? seasons[0];
    if (target !== undefined) setSeason(target);
  }, [detail, playingVideo, seasons]);

  const episodes = useMemo(
    () => (detail ? episodesInSeason(detail.videos, season) : []),
    [detail, season],
  );

  useEffect(() => {
    if (scrolledRef.current || !playingRowRef.current) return;
    scrolledRef.current = true;
    playingRowRef.current.focus({ preventScroll: true });
    playingRowRef.current.scrollIntoView({ block: 'center' });
  }, [episodes, playingVideoId]);

  useEffect(() => {
    return () => {
      lookupSeqRef.current += 1;
    };
  }, []);

  function pickEpisode(ep: api.Video) {
    if (ep.id === playingVideoId) {
      props.onClose();
      return;
    }
    const seq = ++lookupSeqRef.current;
    const downloaded = props.downloadedSource(ep.id);
    if (downloaded) {
      props.onStartEpisode(ep, downloaded);
      return;
    }
    setLookingId(ep.id);
    let latestItems: StreamItem[] = [];
    api
      .loadStreams(title.type, ep.id, (update) => {
        if (lookupSeqRef.current !== seq) return;
        latestItems = update.items;
        if (!update.done) return;
        setLookingId(null);
        const match = matchEpisodeSource(playingSource, latestItems);
        if (match) props.onStartEpisode(ep, match);
        else props.onOpenSourcesForEpisode(ep, latestItems);
      })
      .catch(() => {
        if (lookupSeqRef.current !== seq) return;
        setLookingId(null);
        props.onOpenSourcesForEpisode(ep, null);
      });
  }

  const seasonLabel = (s: number) => (s === 0 ? 'Specials' : `Season ${s}`);

  return (
    <PlayerDrawer
      title="Episodes"
      subtitle={title.name}
      animate={props.animate}
      drawerRef={props.drawerRef}
      onClose={props.onClose}
    >
      {seasons.length > 0 && (
        <div class="drawer-tools drawer-season-bar">
          <DropdownButton
            label="Season"
            value={String(season)}
            valueLabel={seasonLabel(season)}
            options={seasons.map((s) => ({ value: String(s), label: seasonLabel(s) }))}
            onChange={(val) => setSeason(Number(val))}
          />
          <span class="note">
            {episodes.length} {episodes.length === 1 ? 'episode' : 'episodes'}
          </span>
        </div>
      )}

      {props.detailError && (
        <div class="inline-error" role="alert">
          <p>{props.detailError}</p>
          <button type="button" class="button small" onClick={props.onRetry}>
            Try again
          </button>
        </div>
      )}

      {props.detailLoading && !detail && (
        <div class="drawer-list" aria-hidden="true">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} class="drawer-ep-row skeleton pulse" style={{ height: 78 }} />
          ))}
        </div>
      )}

      {detail && episodes.length === 0 && !props.detailError && (
        <div class="drawer-empty">
          <strong>No episodes</strong>
          <p class="note">No episodes were found for this season.</p>
        </div>
      )}

      {detail && episodes.length > 0 && (
        <div class="drawer-list" role="list">
          {episodes.map((ep) => (
            <DrawerEpisodeRow
              key={ep.id}
              video={ep}
              playing={ep.id === playingVideoId}
              watched={watchedIds.has(ep.id)}
              looking={lookingId === ep.id}
              rowRef={ep.id === playingVideoId ? playingRowRef : undefined}
              onSelect={() => pickEpisode(ep)}
            />
          ))}
        </div>
      )}
    </PlayerDrawer>
  );
}

function DrawerEpisodeRow(props: {
  video: api.Video;
  playing: boolean;
  watched: boolean;
  looking: boolean;
  rowRef?: RefObject<HTMLButtonElement>;
  onSelect: () => void;
}) {
  const { video } = props;
  const [broken, setBroken] = useState(false);
  const code = formatEpisodeCode(video.season, video.episode);
  const date = formatReleaseDate(video.released);

  return (
    <button
      ref={props.rowRef}
      type="button"
      role="listitem"
      class={`drawer-ep-row ${props.playing ? 'playing' : ''} ${props.looking ? 'looking' : ''}`}
      aria-current={props.playing ? 'true' : undefined}
      aria-busy={props.looking || undefined}
      onClick={props.onSelect}
    >
      <div class="drawer-ep-thumb">
        {video.thumbnail && !broken ? (
          <img
            src={video.thumbnail}
            alt=""
            width={112}
            height={63}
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
            <Check size={11} strokeWidth={2.5} />
          </span>
        )}
      </div>

      <div class="drawer-ep-info">
        <div class="drawer-ep-top">
          <span class="episode-num">E{video.episode}</span>
          <strong class="drawer-ep-title" title={video.title || code}>
            {video.title || `Episode ${video.episode}`}
          </strong>
          {props.playing && <span class="drawer-playing-pill">Playing</span>}
        </div>
        {props.looking ? (
          <p class="drawer-ep-status">Finding a source...</p>
        ) : video.overview ? (
          <p class="drawer-ep-overview">{video.overview}</p>
        ) : date ? (
          <p class="drawer-ep-date">{date}</p>
        ) : null}
      </div>
    </button>
  );
}

export function UpNextCard(props: {
  video: api.Video;
  secondsLeft: number;
  autoNext: boolean;
  hasSource: boolean;
  onPlayNow: () => void;
  onNotNow: () => void;
}) {
  const name = formatEpisodeShort(props.video);
  const timing =
    props.autoNext && props.hasSource
      ? `Starts in ${props.secondsLeft} s`
      : `${props.secondsLeft} s left`;

  return (
    <aside class="upnext-card" aria-label="Up next">
      <div class="upnext-head">
        <span class="upnext-eyebrow">Up next</span>
        <span class="upnext-timer">{timing}</span>
      </div>
      <strong class="upnext-title" title={name}>
        {name}
      </strong>
      <div class="upnext-actions">
        <button type="button" class="button primary small" onClick={props.onPlayNow}>
          <Play size={14} fill="currentColor" />
          <span>Play now</span>
        </button>
        <button type="button" class="button small" onClick={props.onNotNow}>
          Not now
        </button>
      </div>
    </aside>
  );
}

export function MiniPlayer(props: {
  paused: boolean;
  donePct: number;
  onExpand: () => void;
  onTogglePause: () => void;
  onClose: () => void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <div
      class={`player mini ${hovered ? 'mini-hover' : ''}`}
      data-tauri-drag-region
      onMouseEnter={() => setHovered(true)}
      onMouseMove={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div class="mini-top" data-tauri-drag-region>
        <button
          type="button"
          class="mini-btn"
          title="Back to big window (Esc)"
          aria-label="Back to big window"
          onClick={props.onExpand}
        >
          <Maximize2 size={16} />
        </button>
        <button
          type="button"
          class="mini-btn"
          title="Close"
          aria-label="Close"
          onClick={props.onClose}
        >
          <X size={16} />
        </button>
      </div>

      <div class="mini-center" data-tauri-drag-region>
        <button
          type="button"
          class="mini-btn mini-play"
          title={props.paused ? 'Play (Space)' : 'Pause (Space)'}
          aria-label={props.paused ? 'Play' : 'Pause'}
          onClick={props.onTogglePause}
        >
          {props.paused ? <Play size={22} fill="currentColor" /> : <Pause size={22} fill="currentColor" />}
        </button>
      </div>

      <div class="mini-progress" aria-hidden="true">
        <div class="mini-progress-fill" style={{ width: `${props.donePct}%` }} />
      </div>
    </div>
  );
}
