import { CornerDownLeft, History as Clock, Search } from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import * as api from './api';
import { matchCommands } from './shell';

export interface Command {
  name: string;
  run: () => void;
}

interface Choice {
  group: string;
  key: string;
  title?: api.Title;
  text?: string;
  run: () => void;
}

const TYPES: Record<string, string> = { movie: 'Movie', series: 'Series' };

/** Ctrl+K: titles in the library at once, then the addons' answers; ">" lists commands. */
export function Palette(props: {
  commands: Command[];
  initialQuery?: string;
  onTitle: (t: api.Title) => void;
  onSearch: (query: string) => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState(props.initialQuery ?? '');
  const [library, setLibrary] = useState<api.Title[]>([]);
  const [found, setFound] = useState<api.Title[]>([]);
  const [recent, setRecent] = useState<string[]>([]);
  const [searching, setSearching] = useState(false);
  const [failed, setFailed] = useState(false);
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  const query = typed.trim();
  const asksCommand = typed.startsWith('>');
  const asksTitle = !asksCommand && query.length >= 2;

  useEffect(() => {
    api.recentSearches().then(setRecent, () => {});
  }, []);

  useEffect(() => {
    setAt(0);
    setFailed(false);
    setSearching(asksTitle);
    if (!asksTitle) {
      setLibrary([]);
      setFound([]);
      return;
    }
    let old = false;
    api.searchLibrary(query).then((r) => old || setLibrary(r), () => {});
    // The addons are asked once the typing pauses.
    const wait = setTimeout(() => {
      api
        .searchAddons(query)
        .then((r) => old || setFound(r), () => old || setFailed(true))
        .finally(() => old || setSearching(false));
    }, 220);
    return () => {
      old = true;
      clearTimeout(wait);
    };
  }, [query, asksTitle]);

  const choices = useMemo<Choice[]>(() => {
    if (asksCommand) {
      return matchCommands(props.commands, typed.slice(1)).map((c) => ({
        group: 'Commands', key: c.name, text: c.name, run: () => { props.onClose(); c.run(); },
      }));
    }
    if (!asksTitle) {
      return recent.map((r) => ({ group: 'Recent searches', key: r, text: r, run: () => setTyped(r) }));
    }
    const mine = new Set(library.map((t) => t.type + t.id));
    const choose = (group: string, t: api.Title): Choice => ({
      group, key: group + t.type + t.id, title: t,
      run: () => { void api.addRecentSearch(query).catch(() => {}); props.onClose(); props.onTitle(t); },
    });
    return [
      ...library.slice(0, 4).map((t) => choose('In your library', t)),
      ...found.filter((t) => !mine.has(t.type + t.id)).slice(0, 8).map((t) => choose('From your addons', t)),
      {
        group: 'Full search',
        key: `search-all:${query}`,
        text: `See all results for "${query}"`,
        run: () => {
          void api.addRecentSearch(query).catch(() => {});
          props.onClose();
          props.onSearch(query);
        },
      },
    ];
  }, [typed, library, found, recent, props.commands, props.onSearch]);

  const chosen = Math.min(at, choices.length - 1);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [chosen]);

  function onKey(e: KeyboardEvent) {
    const steps: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };
    if (e.key in steps) setAt(Math.max(0, Math.min(choices.length - 1, chosen + steps[e.key])));
    else if (e.key === 'Enter') choices[chosen]?.run();
    else if (e.key === 'Escape') props.onClose();
    else if (e.key !== 'Tab') return;
    e.preventDefault();
    e.stopPropagation();
  }

  return (
    <div class="veil" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="palette" role="dialog" aria-label="Search and commands">
        <div class="ask">
          <Search size={18} />
          <input
            autoFocus
            ref={(el) => { if (el && document.activeElement !== el) el.focus(); }}
            value={typed}
            onInput={(e) => setTyped(e.currentTarget.value)}
            onKeyDown={onKey}
            placeholder="Search titles, or type > for commands"
            role="combobox"
            aria-expanded
            aria-controls="results"
            aria-activedescendant={choices.length ? `result-${chosen}` : undefined}
            spellcheck={false}
          />
          <kbd>Esc</kbd>
        </div>
        <div class="results" id="results" role="listbox" ref={list}>
          {choices.map((c, i) => (
            <div key={c.key}>
              {choices[i - 1]?.group !== c.group && <h3>{c.group}</h3>}
              <div
                class="result"
                id={`result-${i}`}
                role="option"
                aria-selected={i === chosen}
                onMouseMove={() => i !== chosen && setAt(i)}
                onClick={c.run}
              >
                {c.title ? <TitleChoice title={c.title} /> : (
                  <>
                    {c.group === 'Recent searches' && <Clock size={16} />}
                    <span class="name">{c.text}</span>
                  </>
                )}
                {i === chosen && <CornerDownLeft size={14} />}
              </div>
            </div>
          ))}
          {!choices.length && (
            <p class="nothing">
              {asksCommand ? 'No command with that name.'
                : !asksTitle ? 'Type at least two letters to search.'
                : searching ? 'Searching…'
                : failed ? 'The addons could not be reached. Check your internet connection.'
                : `Nothing found for "${query}".`}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function TitleChoice({ title }: { title: api.Title }) {
  return (
    <>
      {title.poster ? <img class="thumb" src={title.poster} alt="" loading="lazy" /> : <div class="thumb" />}
      <span class="name">{title.name}</span>
      {title.imdbRating && <span class="rating">★ {title.imdbRating}</span>}
      <span class="side">{[title.releaseInfo, TYPES[title.type] ?? title.type].filter(Boolean).join(' · ')}</span>
    </>
  );
}
