import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import * as api from './api';
import { byDay, type DayEntry, daysFrom, localDay, monthDays } from './calendarDays';

const SHOWN = 3;

/** The first day of the week where the user lives; Monday where Windows doesn't say. */
function firstWeekday(): number {
  const locale = new Intl.Locale(navigator.language) as Intl.Locale & { getWeekInfo?: () => { firstDay: number } };
  return (locale.getWeekInfo?.().firstDay ?? 1) % 7;
}

export function Calendar(props: {
  onOpenTitle: (title: api.Title, opts?: { videoId?: string | null }) => void;
  onOpenDiscover: () => void;
}) {
  const [releases, setReleases] = useState<api.Release[] | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const now = new Date();
  const [month, setMonth] = useState(() => new Date(now.getFullYear(), now.getMonth(), 1));
  const [open, setOpen] = useState('');

  useEffect(() => {
    let stale = false;
    setError('');
    api.calendar().then(
      (list) => !stale && setReleases(list),
      (e) => !stale && setError(String(e)),
    );
    return () => {
      stale = true;
    };
  }, [attempt]);

  const days = useMemo(() => byDay(releases ?? []), [releases]);
  const firstDay = useMemo(firstWeekday, []);
  const grid = useMemo(() => monthDays(month.getFullYear(), month.getMonth(), firstDay), [month, firstDay]);
  const today = localDay(now);
  const soon = daysFrom(now, 7).flatMap((d) => (days.get(localDay(d)) ?? []).map((entry) => ({ d, entry })));

  const monthsAway = (month.getFullYear() - now.getFullYear()) * 12 + month.getMonth() - now.getMonth();
  const last = new Date(releases?.[releases.length - 1]?.at ?? 0);
  const canGoOn = new Date(month.getFullYear(), month.getMonth() + 1, 1) <= last;
  const turn = (step: number) => {
    setOpen('');
    setMonth(new Date(month.getFullYear(), month.getMonth() + step, 1));
  };
  const openEntry = ({ first }: DayEntry) =>
    props.onOpenTitle(first.title, first.season > 0 ? { videoId: first.videoId } : undefined);
  const dayName = (d: Date) => (localDay(d) === today ? 'Today' : d.toLocaleDateString(undefined, { weekday: 'long' }));

  if (error) {
    return (
      <div class="empty">
        <h1>The calendar can't be shown</h1>
        <p>{error}</p>
        <button type="button" class="button" onClick={() => setAttempt(attempt + 1)}>Try again</button>
      </div>
    );
  }
  if (releases && !releases.length) {
    return (
      <div class="empty">
        <CalendarDays size={34} />
        <h1>Nothing on the way</h1>
        <p>New episodes and films show up here for the titles in your library.</p>
        <button type="button" class="button" onClick={props.onOpenDiscover}>Find something to follow</button>
      </div>
    );
  }

  return (
    <div class="calendar-page">
      {monthsAway === 0 && (!releases || soon.length > 0) && (
        <section class="cal-soon" aria-label="This week">
          <h2>This week</h2>
          <div class="cal-cards">
            {!releases && [0, 1, 2].map((n) => <div key={n} class="cal-card skeleton" />)}
            {soon.map(({ d, entry }) => (
              <button type="button" key={`${localDay(d)}:${entry.first.videoId}`} class="cal-card" onClick={() => openEntry(entry)}>
                {entry.first.image && <img src={entry.first.image} alt="" loading="lazy" onError={(e) => e.currentTarget.remove()} />}
                <span class={`cal-when ${localDay(d) === today ? 'today' : ''}`}>{dayName(d)}</span>
                <span class="cal-card-text">
                  <strong>{entry.first.title.name}</strong>
                  <span>{[entry.label, entry.first.episodeName].filter(Boolean).join(' · ')}</span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      <header class="cal-head">
        <h1>{month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</h1>
        {monthsAway !== 0 && (
          <button type="button" class="button small" onClick={() => turn(-monthsAway)}>Today</button>
        )}
        <button type="button" class="icon-button" aria-label="Month before" disabled={monthsAway <= -2} onClick={() => turn(-1)}>
          <ChevronLeft size={18} />
        </button>
        <button type="button" class="icon-button" aria-label="Next month" disabled={!canGoOn} onClick={() => turn(1)}>
          <ChevronRight size={18} />
        </button>
      </header>
      <div class="cal-grid">
        {grid.slice(0, 7).map((d) => (
          <span key={d.getDay()} class="cal-weekday">{d.toLocaleDateString(undefined, { weekday: 'short' })}</span>
        ))}
        {grid.map((d) => {
          const key = localDay(d);
          const entries = days.get(key) ?? [];
          const shown = open === key || entries.length <= SHOWN ? entries : entries.slice(0, SHOWN - 1);
          const state = `${d.getMonth() === month.getMonth() ? '' : 'other'} ${key === today ? 'today' : ''} ${key < today ? 'past' : ''}`;
          return (
            <div key={key} class={`cal-day ${state}`}>
              <time dateTime={key}>{d.getDate()}</time>
              {shown.map((entry) => (
                <button
                  type="button"
                  key={entry.first.videoId}
                  class="cal-entry"
                  title={[entry.first.title.name, entry.label, entry.first.episodeName].filter(Boolean).join(' · ')}
                  onClick={() => openEntry(entry)}
                >
                  <strong>{entry.first.title.name}</strong>
                  <span>{entry.label}</span>
                </button>
              ))}
              {shown.length < entries.length && (
                <button type="button" class="cal-more" onClick={() => setOpen(key)}>{entries.length - shown.length} more</button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
