import { openUrl } from '@tauri-apps/plugin-opener';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Film,
  MoreHorizontal,
  Play,
  Plus,
  SlidersHorizontal,
  X,
} from 'lucide-preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { Card, CardSkeleton, type LibraryActions } from './Card';
import { Menu, type MenuAnchor } from './Menu';
import {
  applyRowPrefs,
  friendlyError,
  moveRowPref,
  parseRowPrefs,
  renameRowPref,
  rowName,
  pickHeroTitles,
  serializeRowPrefs,
  titleKey,
  toggleRowHiddenPref,
  youtubeUrl,
} from './pages';
import { toast } from './Toast';

type HomeFilter = 'all' | 'movie' | 'series';

const HERO_INTERVAL_MS = 7000;
const CLEAR_COMMIT_MS = 6200;

export function Home(props: {
  lib: LibraryActions;
  prefs: Record<string, string>;
  onPref: (key: string, value: string) => void;
  onOpenTitle: (t: api.Title, opts?: { videoId?: string | null; autoPlay?: boolean }) => void;
}) {
  const { lib, prefs, onPref, onOpenTitle } = props;
  const [rows, setRows] = useState<api.Row[]>([]);
  const [cw, setCw] = useState<api.ContinueCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [typeFilter, setTypeFilter] = useState<HomeFilter>('all');
  const [heroIdx, setHeroIdx] = useState(0);
  const [heroPaused, setHeroPaused] = useState(false);
  const [editAnchor, setEditAnchor] = useState<MenuAnchor | null>(null);
  const editBtnRef = useRef<HTMLButtonElement>(null);
  const pendingClears = useRef<Map<string, { timer: number; card: api.ContinueCard }>>(new Map());
  const trailerCache = useRef<Map<string, string | null>>(new Map());

  const load = useCallback(() => {
    let stale = false;
    setLoading(true);
    setError('');
    const rowsReq = api.homeRows();
    const cwReq = lib.signedIn ? api.continueWatching().catch(() => [] as api.ContinueCard[]) : Promise.resolve([] as api.ContinueCard[]);
    Promise.all([rowsReq, cwReq]).then(
      ([r, c]) => {
        if (stale) return;
        setRows(r);
        setCw(c);
        setLoading(false);
      },
      (err) => {
        if (stale) return;
        setError(friendlyError(err, 'Check your internet connection and try again.'));
        setLoading(false);
      },
    );
    return () => {
      stale = true;
    };
  }, [lib.signedIn]);

  useEffect(() => load(), [load]);

  // Flush any pending Continue Watching removals on unmount so progress clears are not lost.
  useEffect(() => {
    return () => {
      for (const { timer, card } of pendingClears.current.values()) {
        clearTimeout(timer);
        void api.editLibrary([card.title], { kind: 'clearProgress' }).catch(() => {});
      }
      pendingClears.current.clear();
    };
  }, []);

  const rowPrefs = useMemo(() => parseRowPrefs(prefs.rows), [prefs.rows]);
  const ordered = useMemo(() => applyRowPrefs(rows, rowPrefs), [rows, rowPrefs]);
  const filteredRows = useMemo(() => {
    if (typeFilter === 'all') return ordered.visible;
    return ordered.visible
      .map((r) => ({ ...r, items: r.items.filter((i) => i.type === typeFilter) }))
      .filter((r) => r.items.length > 0);
  }, [ordered.visible, typeFilter]);

  const showHero = prefs.hero !== 'off';
  const heroTitles = useMemo(() => pickHeroTitles(ordered.visible, 5), [ordered.visible]);
  const safeHeroIdx = heroTitles.length ? heroIdx % heroTitles.length : 0;
  const activeHero = heroTitles[safeHeroIdx] ?? null;

  // Cycle hero unless hovered, focused, window unfocused, tab hidden, or reduced motion is enabled.
  useEffect(() => {
    if (!showHero || heroTitles.length <= 1 || heroPaused) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let focused = document.hasFocus() && !document.hidden;
    const onFocus = () => { focused = true; };
    const onBlur = () => { focused = false; };
    const onVis = () => { focused = !document.hidden && document.hasFocus(); };
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVis);

    const timer = window.setInterval(() => {
      if (focused) setHeroIdx((i) => (i + 1) % heroTitles.length);
    }, HERO_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [showHero, heroTitles.length, heroPaused]);

  async function openHeroTrailer(hero: api.Title) {
    const key = titleKey(hero);
    let url = trailerCache.current.get(key);
    if (url === undefined) {
      try {
        const detail = await api.getTitle(hero.type, hero.id);
        url = youtubeUrl(detail.trailer);
        trailerCache.current.set(key, url);
      } catch (err) {
        toast(friendlyError(err, 'Try opening the title page instead.'));
        return;
      }
    }
    if (!url) {
      toast('No trailer is listed for this title.');
      return;
    }
    try {
      await openUrl(url);
    } catch (err) {
      toast(friendlyError(err, 'Check your default browser settings and try again.'));
    }
  }

  function removeContinueCard(card: api.ContinueCard) {
    const key = titleKey(card.title);
    const index = cw.findIndex((c) => titleKey(c.title) === key);
    if (index < 0) return;

    // Cancel any existing pending removal for this item.
    const existing = pendingClears.current.get(key);
    if (existing) clearTimeout(existing.timer);

    setCw((prev) => prev.filter((c) => titleKey(c.title) !== key));

    const timer = window.setTimeout(() => {
      pendingClears.current.delete(key);
      void api.editLibrary([card.title], { kind: 'clearProgress' }).catch((err) => {
        toast(friendlyError(err, 'Your progress could not be cleared. Try again later.'));
        setCw((prev) => {
          if (prev.some((c) => titleKey(c.title) === key)) return prev;
          const next = [...prev];
          next.splice(Math.min(index, next.length), 0, card);
          return next;
        });
      });
    }, CLEAR_COMMIT_MS);

    pendingClears.current.set(key, { timer, card });
    toast(`Removed "${card.title.name}" from Continue Watching`, () => {
      const pending = pendingClears.current.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        pendingClears.current.delete(key);
      }
      setCw((prev) => {
        if (prev.some((c) => titleKey(c.title) === key)) return prev;
        const next = [...prev];
        next.splice(Math.min(index, next.length), 0, card);
        return next;
      });
    });
  }

  function saveRowPrefs(next: ReturnType<typeof parseRowPrefs>) {
    onPref('rows', serializeRowPrefs(next));
  }

  const allRowNames = ordered.all.map((e) => e.row.title);
  const rowsCustomized = rowPrefs.order.length > 0 || rowPrefs.hidden.length > 0 || Object.keys(rowPrefs.names).length > 0;

  return (
    <div class={`home-page ${showHero && activeHero ? 'has-hero' : ''}`}>
      {!lib.signedIn && (
        <div class="signin-banner">
          <span>Sign in to sync your library, continue watching, and personal addons.</span>
          <button type="button" class="button primary small" onClick={lib.onSignIn}>
            Sign in
          </button>
        </div>
      )}

      {showHero && activeHero && (
        <HeroBanner
          title={activeHero}
          index={safeHeroIdx}
          total={heroTitles.length}
          inLibrary={lib.inLibrary.has(activeHero.id)}
          onPauseChange={setHeroPaused}
          onStep={(delta) => setHeroIdx((i) => (i + delta + heroTitles.length) % heroTitles.length)}
          onSelect={setHeroIdx}
          onPlay={() => onOpenTitle(activeHero, { autoPlay: true })}
          onTrailer={() => void openHeroTrailer(activeHero)}
          onToggleLibrary={() => lib.toggleLibrary(activeHero)}
        />
      )}

      <div class="home-strip">
        <div class="pill-group" role="tablist" aria-label="Filter home rows by type">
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

        <button
          ref={editBtnRef}
          type="button"
          class="chip-button"
          aria-haspopup="dialog"
          aria-expanded={Boolean(editAnchor)}
          onClick={() => {
            if (editAnchor) setEditAnchor(null);
            else if (editBtnRef.current) setEditAnchor({ kind: 'element', el: editBtnRef.current, align: 'right' });
          }}
        >
          <SlidersHorizontal size={14} />
          <span>Edit rows</span>
        </button>

        <Menu
          anchor={editAnchor}
          label="Edit home rows"
          width={310}
          onClose={() => setEditAnchor(null)}
        >
          <div class="edit-rows-panel">
            <div class="edit-rows-head">
              <strong>Home layout</strong>
              {rowsCustomized && (
                <button
                  type="button"
                  class="text-button small-link"
                  onClick={() => saveRowPrefs({ order: [], hidden: [], names: {} })}
                >
                  Reset
                </button>
              )}
            </div>

            <div class="edit-row-item hero-toggle">
              <span>Featured banner</span>
              <button
                type="button"
                class={`pill small ${showHero ? 'active' : ''}`}
                aria-pressed={showHero}
                onClick={() => onPref('hero', showHero ? 'off' : 'on')}
              >
                {showHero ? 'On' : 'Off'}
              </button>
            </div>

            <div class="edit-rows-list">
              {ordered.all.map((entry, idx) => (
                <div key={entry.row.title} class={`edit-row-item ${entry.hidden ? 'is-hidden' : ''}`}>
                  <input
                    class="edit-row-name"
                    aria-label={`Name of ${entry.row.title}`}
                    title="Click to rename"
                    placeholder={entry.row.title}
                    value={rowName(rowPrefs, entry.row.title)}
                    spellcheck={false}
                    maxLength={60}
                    onKeyDown={(e) => {
                      // The menu around it uses arrow keys, letters and Escape itself.
                      e.stopPropagation();
                      if (e.key === 'Enter') e.currentTarget.blur();
                      if (e.key === 'Escape') {
                        e.currentTarget.value = rowName(rowPrefs, entry.row.title);
                        e.currentTarget.blur();
                      }
                    }}
                    onChange={(e) => {
                      const next = renameRowPref(rowPrefs, entry.row.title, e.currentTarget.value);
                      e.currentTarget.value = rowName(next, entry.row.title);
                      saveRowPrefs(next);
                    }}
                  />
                  <div class="edit-row-actions">
                    <button
                      type="button"
                      class="icon-button tiny"
                      aria-label={`Move ${entry.row.title} up`}
                      disabled={idx === 0}
                      onClick={() => saveRowPrefs(moveRowPref(allRowNames, rowPrefs, entry.row.title, -1))}
                    >
                      <ArrowUp size={14} />
                    </button>
                    <button
                      type="button"
                      class="icon-button tiny"
                      aria-label={`Move ${entry.row.title} down`}
                      disabled={idx === ordered.all.length - 1}
                      onClick={() => saveRowPrefs(moveRowPref(allRowNames, rowPrefs, entry.row.title, 1))}
                    >
                      <ArrowDown size={14} />
                    </button>
                    <button
                      type="button"
                      class="icon-button tiny"
                      aria-label={entry.hidden ? `Show ${entry.row.title}` : `Hide ${entry.row.title}`}
                      onClick={() => saveRowPrefs(toggleRowHiddenPref(rowPrefs, entry.row.title))}
                    >
                      {entry.hidden ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>
              ))}
              {ordered.all.length === 0 && <p class="note">Rows appear here once catalogs load.</p>}
            </div>
          </div>
        </Menu>
      </div>

      {error && (
        <div class="inline-error" role="alert">
          <p>{error}</p>
          <button type="button" class="button small" onClick={load}>
            Try again
          </button>
        </div>
      )}

      {lib.signedIn && cw.length > 0 && typeFilter === 'all' && (
        <div class="home-rows">
          <ScrollRow title="Continue Watching" count={cw.length}>
            {cw.map((card) => (
              <ContinueWatchingCard
                key={titleKey(card.title)}
                card={card}
                lib={lib}
                onResume={() => onOpenTitle(card.title, { videoId: card.videoId, autoPlay: true })}
                onOpen={() => onOpenTitle(card.title, { videoId: card.videoId })}
                onRemove={() => removeContinueCard(card)}
              />
            ))}
          </ScrollRow>
        </div>
      )}

      {loading ? (
        <div class="home-rows">
          {[0, 1].map((n) => (
            <section key={n} class="catalog-row" aria-hidden="true">
              <div class="row-head">
                <div class="skeleton" style={{ width: 180, height: 22 }} />
              </div>
              <div class="row-track">
                {Array.from({ length: 7 }).map((_, i) => (
                  <CardSkeleton key={i} inRow />
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : filteredRows.length > 0 ? (
        <div class="home-rows">
          {filteredRows.map((row) => (
            <ScrollRow key={row.title} title={rowName(rowPrefs, row.title)} count={row.items.length}>
              {row.items.map((item) => (
                <Card
                  key={titleKey(item)}
                  title={item}
                  lib={lib}
                  inRow
                  onOpen={(t) => onOpenTitle(t)}
                />
              ))}
            </ScrollRow>
          ))}
        </div>
      ) : !error ? (
        <div class="empty compact-empty">
          <h2>No rows to show</h2>
          <p class="note">
            {typeFilter !== 'all'
              ? 'Switch back to All to see the rest of your rows.'
              : 'Show hidden rows in Edit rows or check your addons.'}
          </p>
          {typeFilter !== 'all' && (
            <button type="button" class="button" onClick={() => setTypeFilter('all')}>
              Show all
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

function HeroBanner(props: {
  title: api.Title;
  index: number;
  total: number;
  inLibrary: boolean;
  onPauseChange: (paused: boolean) => void;
  onStep: (delta: -1 | 1) => void;
  onSelect: (index: number) => void;
  onPlay: () => void;
  onTrailer: () => void;
  onToggleLibrary: () => void;
}) {
  const { title } = props;
  const [logoBroken, setLogoBroken] = useState(false);

  useEffect(() => {
    setLogoBroken(false);
  }, [title.id]);

  const bg = title.background || title.poster || null;

  return (
    <section
      class="hero"
      aria-label="Featured title"
      onMouseEnter={() => props.onPauseChange(true)}
      onMouseLeave={() => props.onPauseChange(false)}
      onFocusIn={() => props.onPauseChange(true)}
      onFocusOut={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) props.onPauseChange(false);
      }}
    >
      <div
        class="hero-bg"
        style={bg ? { backgroundImage: `url(${JSON.stringify(bg)})` } : undefined}
      />
      <div class="hero-content">
        {title.logo && !logoBroken ? (
          <img
            class="hero-logo"
            src={title.logo}
            alt={title.name}
            decoding="async"
            onError={() => setLogoBroken(true)}
          />
        ) : (
          <h1 class="hero-title">{title.name}</h1>
        )}
        <div class="facts">
          {title.imdbRating && <span class="rating">★ {title.imdbRating}</span>}
          {title.releaseInfo && <span>{title.releaseInfo}</span>}
          {title.runtime && <span>{title.runtime}</span>}
          {!!title.genres?.length && <span>{title.genres.slice(0, 3).join(', ')}</span>}
        </div>
        {title.description && <p class="hero-desc">{title.description}</p>}
        <div class="hero-actions">
          <button type="button" class="button primary" onClick={props.onPlay}>
            <Play size={16} fill="currentColor" /> Play
          </button>
          <button type="button" class="button" onClick={props.onTrailer}>
            <Film size={16} /> Trailer
          </button>
          <button
            type="button"
            class="button"
            aria-pressed={props.inLibrary}
            onClick={props.onToggleLibrary}
          >
            {props.inLibrary ? <Check size={16} /> : <Plus size={16} />}
            {props.inLibrary ? 'In library' : 'Library'}
          </button>
        </div>
      </div>

      {props.total > 1 && (
        <div class="hero-nav">
          <button
            type="button"
            class="icon-button"
            aria-label="Previous featured title"
            onClick={() => props.onStep(-1)}
          >
            <ChevronLeft size={18} />
          </button>
          <div class="hero-dots" role="tablist" aria-label="Featured titles">
            {Array.from({ length: props.total }).map((_, i) => (
              <button
                key={i}
                type="button"
                role="tab"
                aria-selected={i === props.index}
                aria-label={`Featured title ${i + 1}`}
                class={`hero-dot ${i === props.index ? 'active' : ''}`}
                onClick={() => props.onSelect(i)}
              />
            ))}
          </div>
          <button
            type="button"
            class="icon-button"
            aria-label="Next featured title"
            onClick={() => props.onStep(1)}
          >
            <ChevronRight size={18} />
          </button>
        </div>
      )}
    </section>
  );
}

function ContinueWatchingCard(props: {
  card: api.ContinueCard;
  lib: LibraryActions;
  onResume: () => void;
  onOpen: () => void;
  onRemove: () => void;
}) {
  const { card, lib } = props;
  const [broken, setBroken] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const pct = Math.max(2, Math.min(100, Math.round(card.progress * 100)));
  const watched = lib.watchedIds.has(card.title.id);

  return (
    <article class="cw-card">
      <div
        class="cw-hit"
        role="button"
        tabIndex={0}
        aria-label={`Resume ${card.title.name}${card.subtitle ? `, ${card.subtitle}` : ''}`}
        onClick={props.onResume}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            props.onResume();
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
        <div class="cw-thumb">
          {card.image && !broken ? (
            <img
              src={card.image}
              alt=""
              width={280}
              height={158}
              loading="lazy"
              decoding="async"
              onError={() => setBroken(true)}
            />
          ) : (
            <div class="poster-missing">
              <span>{card.title.name}</span>
            </div>
          )}

          <div class="cw-overlay">
            <span class="cw-resume-pill">
              <Play size={14} fill="currentColor" /> Resume
            </span>
          </div>

          <div class="cw-top-actions">
            <button
              type="button"
              class="cw-action-btn"
              aria-label={`More actions for ${card.title.name}`}
              onClick={(e) => {
                e.stopPropagation();
                setMenuAnchor({ kind: 'element', el: e.currentTarget, align: 'right' });
              }}
            >
              <MoreHorizontal size={15} />
            </button>
            <button
              type="button"
              class="cw-action-btn"
              aria-label={`Remove ${card.title.name} from Continue Watching`}
              onClick={(e) => {
                e.stopPropagation();
                props.onRemove();
              }}
            >
              <X size={15} />
            </button>
          </div>

          <div class="card-progress" aria-hidden="true">
            <div class="card-progress-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>

        <div class="poster-meta">
          <strong class="poster-name" title={card.title.name}>
            {card.title.name}
          </strong>
          {card.subtitle && <span class="poster-year">{card.subtitle}</span>}
        </div>
      </div>

      <Menu
        anchor={menuAnchor}
        label={`Actions for ${card.title.name}`}
        onClose={() => setMenuAnchor(null)}
        items={[
          { id: 'resume', label: 'Resume', onSelect: props.onResume },
          { id: 'open', label: 'Open title', onSelect: props.onOpen },
          { id: 'clear', label: 'Remove from Continue Watching', onSelect: props.onRemove },
          {
            id: 'watched',
            label: watched ? 'Mark unwatched' : 'Mark watched',
            onSelect: () => lib.toggleWatched(card.title),
          },
        ]}
      />
    </article>
  );
}

export function ScrollRow(props: { title: string; count?: number; children: preact.ComponentChildren }) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  const syncScroll = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    setCanLeft(el.scrollLeft > 4);
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    syncScroll();
    const el = trackRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(syncScroll);
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncScroll, props.count]);

  function scrollBy(dir: -1 | 1) {
    const el = trackRef.current;
    if (!el) return;
    const step = Math.max(360, Math.round(el.clientWidth * 0.78));
    el.scrollBy({ left: dir * step, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }

  return (
    <section class="catalog-row">
      <div class="row-head">
        <h2>{props.title}</h2>
        {props.count !== undefined && <span class="row-count">{props.count}</span>}
      </div>
      <div class="row-wrap">
        {canLeft && (
          <button
            type="button"
            class="row-chevron left"
            aria-label={`Scroll ${props.title} left`}
            onClick={() => scrollBy(-1)}
          >
            <ChevronLeft size={20} />
          </button>
        )}
        <div
          ref={trackRef}
          class="row-track"
          onScroll={syncScroll}
          onWheel={(e) => {
            if (e.shiftKey && e.deltaY !== 0) {
              e.preventDefault();
              e.currentTarget.scrollLeft += e.deltaY;
            }
          }}
        >
          {props.children}
        </div>
        {canRight && (
          <button
            type="button"
            class="row-chevron right"
            aria-label={`Scroll ${props.title} right`}
            onClick={() => scrollBy(1)}
          >
            <ChevronRight size={20} />
          </button>
        )}
      </div>
    </section>
  );
}
