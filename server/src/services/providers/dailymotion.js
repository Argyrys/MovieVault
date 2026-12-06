const BASE = 'https://api.dailymotion.com';
// Dailymotion now 403s every embed URL that has no Player ID (referer-agnostic
// since Oct 2026). The geo player page with a Player ID embeds from any site.
// x8lr5 is Dailymotion's public demo player from their iFrame docs.
const EMBED_BASE = 'https://geo.dailymotion.com';
const DEMO_PLAYER_ID = 'x8lr5';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

async function searchVideos(query, limit = 5, attempts = 3, timeoutMs = 6000) {
  const url = `${BASE}/search?query=${encodeURIComponent(query)}&limit=${limit}`;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`dailymotion search failed: ${res.status}`);
      const data = await res.json();
      const set = Array.isArray(data?.set) ? data.set : [];
      const videos = set
        .filter((v) => v && v.item_type === 'video' && v.id)
        .map((v) => ({ id: v.id, title: v.title, duration: v.duration }));
      if (videos.length) return videos;
      // A 200 with no results is usually a flaky edge response — retry once.
      lastErr = new Error('dailymotion search returned no videos');
    } catch (err) {
      lastErr = err;
    }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 400 * (i + 1)));
  }
  throw lastErr || new Error('dailymotion search failed');
}

// /search only returns 120px thumbnails, which look broken in a poster grid.
// Pull the real thumbnail (plus upload date for the year) per video, with a
// short in-memory cache so the home payload doesn't refetch every time.
const META_TTL_MS = 30 * 60_000;
const videoMeta = new Map();

async function fetchVideoMeta(id) {
  const hit = videoMeta.get(id);
  if (hit && Date.now() - hit.at < META_TTL_MS) return hit;
  let entry;
  try {
    const res = await fetch(`${BASE}/video/${encodeURIComponent(id)}?fields=thumbnail_720_url,thumbnail_480_url,created_time`, {
      headers: { 'user-agent': UA, accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const data = await res.json();
    entry = {
      thumbnail: data?.thumbnail_720_url || data?.thumbnail_480_url || null,
      createdTime: typeof data?.created_time === 'number' ? data.created_time : null,
      at: Date.now(),
    };
  } catch {
    // Remember the miss briefly so a flaky API can't stall every home load.
    entry = { thumbnail: null, createdTime: null, at: Date.now() - META_TTL_MS + 120_000 };
  }
  videoMeta.set(id, entry);
  return entry;
}

async function enrichVideos(ids, { limit = 16, concurrency = 5, budgetMs = 10_000 } = {}) {
  const out = new Map();
  const list = (ids || []).filter(Boolean).slice(0, limit);
  let next = 0;
  const deadline = Date.now() + budgetMs;
  const worker = async () => {
    // Stop pulling new work once the budget is spent: Dailymotion is flaky and
    // a slow page beats a complete one.
    while (next < list.length && Date.now() < deadline) {
      const id = list[next++];
      out.set(id, await fetchVideoMeta(id));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  return out;
}

// Direct Player-ID embed URL: works from any referer, no proxy hop needed.
const buildEmbedUrl = (id) => `${EMBED_BASE}/player/${DEMO_PLAYER_ID}.html?video=${id}`;

export { searchVideos, enrichVideos, buildEmbedUrl };

// Dailymotion is the new/additional scraper: it gives us coverage for titles
// the other embed aggregators missed (e.g. Korean dramas that were never mapped
// upstream). Streams are exposed as embeds; the client keeps its normal
// fallback order (direct -> Hindi dub -> first working server).
export default {
  id: 'dailymotion',
  name: 'Dailymotion',
  kind: 'embed',
  async getStreams({ type, tmdbId, season, episode, title, videoId }) {
    let videos;
    if (videoId) {
      // Direct watch by Dailymotion video id (e.g. short series from the catalog).
      videos = [{ id: String(videoId), title: String(title || videoId), duration: null }];
    } else {
      const query = String(title || '').trim();
      if (!query) return [];
      videos = await searchVideos(query, 5).catch(() => []);
    }
    const out = [];
    const seen = new Set();
    for (const v of videos) {
      if (seen.has(v.id)) continue;
      seen.add(v.id);
      // Direct Player-ID embed: no proxy needed, so no CSP/403 problems.
      const embedUrl = buildEmbedUrl(v.id);
      out.push({
        type: 'embed',
        url: embedUrl,
        quality: 'auto',
        language: null,
      });
      // One Dailymotion server is enough; multiple identical entries just
      // clutter the server picker.
      if (out.length >= 1) break;
    }
    return out;
  },
};
