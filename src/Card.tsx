import { Check, MoreHorizontal } from 'lucide-preact';
import { useState } from 'preact/hooks';
import type * as api from './api';
import { titleYear } from './filter';
import { Menu, type MenuAnchor, type MenuItem } from './Menu';
import { titleKey } from './pages';

export interface LibraryActions {
  signedIn: boolean;
  inLibrary: ReadonlySet<string>;
  watchedIds: ReadonlySet<string>;
  toggleLibrary: (title: api.Title) => void;
  toggleWatched: (title: api.Title) => void;
  /** Middle click: a look at the title without leaving the page. */
  preview: (title: api.Title) => void;
  onSignIn: () => void;
}

/** Builds the standard poster context menu items: Open, Add/Remove library, Mark watched/unwatched. */
export function posterMenuItems(
  title: api.Title,
  lib: LibraryActions,
  onOpen: (t: api.Title) => void,
  extra?: MenuItem[],
): MenuItem[] {
  const inLib = lib.inLibrary.has(title.id);
  const watched = lib.watchedIds.has(title.id);
  return [
    { id: 'open', label: 'Open', onSelect: () => onOpen(title) },
    {
      id: 'library',
      label: inLib ? 'Remove from library' : 'Add to library',
      onSelect: () => lib.toggleLibrary(title),
    },
    {
      id: 'watched',
      label: watched ? 'Mark unwatched' : 'Mark watched',
      onSelect: () => lib.toggleWatched(title),
    },
    ...(extra ?? []),
  ];
}

/** Shared 2:3 poster card used on Home, Discover, Library, Search, and More like this. */
export function Card(props: {
  title: api.Title;
  lib: LibraryActions;
  progress?: number;
  selected?: boolean;
  active?: boolean;
  compact?: boolean;
  inRow?: boolean;
  onOpen: (t: api.Title) => void;
  onClick?: (t: api.Title, e: MouseEvent) => void;
  onDblClick?: (t: api.Title) => void;
}) {
  const { title, lib } = props;
  const [broken, setBroken] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);

  const watched = lib.watchedIds.has(title.id);
  const year = titleYear(title) || null;
  const pct = props.progress && props.progress > 0.01 && props.progress < 0.98 ? Math.round(props.progress * 100) : 0;

  function openMenuAt(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    setMenuAnchor({ kind: 'point', x: e.clientX, y: e.clientY });
  }

  function handleClick(e: MouseEvent) {
    if (props.onClick) props.onClick(title, e);
    else props.onOpen(title);
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      props.onOpen(title);
    } else if (e.key === ' ') {
      e.preventDefault();
      if (props.onClick) props.onClick(title, e as unknown as MouseEvent);
      else props.onOpen(title);
    } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      setMenuAnchor({ kind: 'element', el: e.currentTarget as HTMLElement });
    }
  }

  return (
    <article
      class={`poster-card ${props.inRow ? 'in-row' : ''} ${props.compact ? 'compact' : ''} ${props.selected ? 'selected' : ''} ${props.active ? 'active' : ''}`}
      data-key={titleKey(title)}
    >
      <div
        class="poster-hit"
        role="button"
        tabIndex={0}
        aria-label={year ? `${title.name} (${year})` : title.name}
        aria-pressed={props.selected !== undefined ? props.selected : undefined}
        onClick={handleClick}
        onDblClick={() => props.onDblClick?.(title)}
        onKeyDown={handleKeyDown}
        onMouseDown={(e) => {
          // Otherwise the browser starts its scroll mode.
          if (e.button === 1) e.preventDefault();
        }}
        onAuxClick={(e) => {
          if (e.button === 1) lib.preview(title);
        }}
        onContextMenu={openMenuAt}
      >
        <div class="poster-box">
          {title.poster && !broken ? (
            <img
              class="poster-img"
              src={title.poster}
              alt=""
              width={168}
              height={252}
              loading="lazy"
              decoding="async"
              onError={() => setBroken(true)}
            />
          ) : (
            <div class="poster-missing">
              <span>{title.name}</span>
            </div>
          )}

          {watched && (
            <span class="badge-watched" title="Watched" aria-label="Watched">
              <Check size={13} strokeWidth={2.5} />
            </span>
          )}
          {title.imdbRating && (
            <span class="badge-rating" aria-label={`IMDb rating ${title.imdbRating}`}>
              ★ {title.imdbRating}
            </span>
          )}
          {props.selected && (
            <span class="badge-selected" aria-hidden="true">
              <Check size={13} strokeWidth={2.6} />
            </span>
          )}

          <button
            type="button"
            class="poster-more"
            aria-label={`More actions for ${title.name}`}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              setMenuAnchor({ kind: 'element', el: e.currentTarget, align: 'right' });
            }}
          >
            <MoreHorizontal size={16} />
          </button>

          {pct > 0 && (
            <div class="card-progress" aria-hidden="true">
              <div class="card-progress-fill" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>

        <div class="poster-meta">
          <strong class="poster-name" title={title.name}>
            {title.name}
          </strong>
          {year && <span class="poster-year">{year}</span>}
        </div>
      </div>

      <Menu
        anchor={menuAnchor}
        label={`Actions for ${title.name}`}
        onClose={() => setMenuAnchor(null)}
        items={posterMenuItems(title, lib, props.onOpen)}
      />
    </article>
  );
}

export function CardSkeleton({ inRow, compact }: { inRow?: boolean; compact?: boolean }) {
  return (
    <div class={`poster-card ${inRow ? 'in-row' : ''} ${compact ? 'compact' : ''}`} aria-hidden="true">
      <div class="poster-box skeleton pulse" />
      <div class="poster-meta">
        <div class="skeleton" style={{ height: 14, width: '78%' }} />
        <div class="skeleton" style={{ height: 12, width: '34%', marginTop: 4 }} />
      </div>
    </div>
  );
}
