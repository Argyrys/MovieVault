const BASE = 'https://api.dailymotion.com';
const EMBED_BASE = 'https://www.dailymotion.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
import { encodeProxy } from '../proxyutil.js';

async function searchVideos(query, limit = 5) {
  const url = `${BASE}/search?query=${encodeURIComponent(query)}&limit=${limit}`;
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`dailymotion search failed: ${res.status}`);
  const data = await res.json();
  const set = Array.isArray(data?.set) ? data.set : [];
  return set
    .filter((v) => v && v.item_type === 'video' && v.id)
    .map((v) => ({ id: v.id, title: v.title, duration: v.duration }));
}

export { searchVideos };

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
      const embedUrl = `https://www.dailymotion.com/embed/video/${v.id}`;
      out.push({
        type: 'embed',
        url: `/api/stream/proxy?s=${encodeProxy(embedUrl, { referer: 'https://www.dailymotion.com/' })}`,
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
