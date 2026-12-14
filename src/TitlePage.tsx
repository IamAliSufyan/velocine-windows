import { useEffect, useState } from 'preact/hooks';
import * as api from './api';

/** What the addons say about one title. */
export function TitlePage({ type, id, name }: { type: string; id: string; name: string }) {
  const [title, setTitle] = useState<api.Title | null>(null);
  const [failed, setFailed] = useState(false);
  const [logoBroken, setLogoBroken] = useState(false);

  function load() {
    setFailed(false);
    api.getTitle(type, id).then(setTitle, () => setFailed(true));
  }
  useEffect(load, []);

  return (
    <div class="title-page">
      <div class="backdrop" style={title?.background ? { backgroundImage: `url(${JSON.stringify(title.background)})` } : undefined} />
      <div class="title-text">
        {title?.logo && !logoBroken
          ? <img src={title.logo} alt={title.name} onError={() => setLogoBroken(true)} />
          : <h1>{title?.name || name}</h1>}
        {title ? (
          <>
            <div class="facts">
              {title.imdbRating && <span class="rating">★ {title.imdbRating}</span>}
              {title.releaseInfo && <span>{title.releaseInfo}</span>}
              {title.runtime && <span>{title.runtime}</span>}
              {!!title.genres?.length && <span>{title.genres.slice(0, 3).join(', ')}</span>}
            </div>
            <p>{title.description || 'No description.'}</p>
          </>
        ) : failed ? (
          <>
            <p>The details of this title could not be loaded.</p>
            <button class="button" onClick={load}>Try again</button>
          </>
        ) : (
          <>
            <div class="skeleton" style={{ width: 260, height: 18 }} />
            <div class="skeleton" style={{ width: 'min(620px, 60vw)', height: 84 }} />
          </>
        )}
      </div>
    </div>
  );
}
