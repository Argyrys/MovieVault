import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import TitleCard from '../components/TitleCard.jsx';
import { SkeletonGrid } from '../components/Skeleton.jsx';
import useDocTitle from '../lib/useDocTitle.js';
import './Browse.css';

export default function ShortSeries() {
  useDocTitle('Short Series', 'browse', 'Short Series — bite-sized shows');

  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setData(null);
    api
      .shortSeries()
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [reload]);

  const results = data?.results || [];

  return (
    <div className="browse">
      <div className="browse-head">
        <h1>Short Series</h1>
        <p>
          {loading
            ? 'Loading short series…'
            : `${(data?.total_results ?? results.length).toLocaleString()} short series from Dailymotion`}
        </p>
      </div>

      <div className="browse-main">
        {error && (
          <div className="browse-error" role="alert">
            <p>Failed to load: {error}</p>
            <button className="btn btn-primary" onClick={() => setReload((r) => r + 1)}>
              Try again
            </button>
          </div>
        )}
        {loading && <SkeletonGrid count={15} />}
        {!loading && !error && results.length === 0 && (
          <div className="page-state">No short series available right now — try again shortly.</div>
        )}
        {!loading && results.length > 0 && (
          <div className="browse-grid">
            {results.map((item, i) => (
              <TitleCard key={`${item.video_id || item.tmdb_id || 'x'}-${i}`} item={item} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
