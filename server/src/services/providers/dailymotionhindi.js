import { searchVideos, buildEmbedUrl } from './dailymotion.js';

// Third Hindi server, sourced from Dailymotion's full-length Hindi uploads.
// VidZee (v4:Hindi) and VidNest's Hindi bridge are the other two; this one
// covers titles they miss. Dailymotion search is very noisy — most
// "full movie hindi" hits are clips, reviews or mislabeled uploads — so a
// candidate only ships when it passes strict confidence checks:
//
//   1. plausible full length (>= 40min movies, >= 20min episodes, <= 4h)
//   2. title says "hindi" and does not look like a clip/review/trailer
//   3. the requested title appears in the upload title as a phrase
//      (single-word titles must also start with it, which rejects
//      lookalikes such as "Kuriyan Jawan Baapu..." for "Jawan")
//   4. for TV: the episode number is mentioned and any stated season matches
//
// When unsure it returns [] — an extra wrong server is worse than none,
// since VidZee still provides Hindi and the client auto-preference picks
// the first `language: 'Hindi'` entry.
const MOVIE_MIN_S = 40 * 60;
const TV_MIN_S = 20 * 60;
const MAX_S = 4 * 60 * 60;

const JUNK =
  /\b(review|trailer|teaser|reaction|explained|ending|recap|scene|song|clip|short|preview|behind|making|interview|promo|lyrical|status|facts|summary)\b/i;

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// "Episode 2" must not match "Episode 12": the trailing \b does that.
function mentionsEpisode(raw, episode) {
  const n = Number(episode);
  const re = new RegExp(`\\b(?:ep|episode)\\s*0*${n}\\b|\\bs\\d{1,2}\\s*e\\s*0*${n}\\b`, 'i');
  return re.test(raw);
}

// Explicitly stated season that differs from the requested one -> reject.
// No stated season -> accept (uploads often omit it).
function seasonMismatch(raw, season) {
  const n = Number(season);
  const m = raw.match(/\bseason\s*0*(\d+)\b/i) || raw.match(/\bs0*(\d{1,2})\s*e\b/i);
  return m ? Number(m[1]) !== n : false;
}

function isConfidentMatch(title, video, { type, season, episode }) {
  const dur = video.duration;
  if (typeof dur !== 'number' || dur < (type === 'tv' ? TV_MIN_S : MOVIE_MIN_S) || dur > MAX_S) {
    return false;
  }
  const raw = String(video.title || '');
  if (!/\bhindi\b/i.test(raw)) return false;
  if (JUNK.test(raw)) return false;

  const want = norm(title);
  if (!want) return false;
  const have = norm(raw);
  const words = want.split(' ');
  if (words.length === 1) {
    // One-word titles are too easy to fake by inclusion ("kuriyan jawan ...").
    if (!have.startsWith(want)) return false;
  } else if (!have.includes(want)) {
    return false;
  }

  if (type === 'tv') {
    if (seasonMismatch(raw, season)) return false;
    if (!mentionsEpisode(raw, episode)) return false;
  }
  return true;
}

// Dailymotion resets connections intermittently (ECONNRESET), and those
// failures are fast — so retry on a wall-clock deadline instead of a fixed
// attempt count: fast resets get many tries, slow timeouts get few, and the
// whole search always finishes inside the registry's 8s provider budget.
async function searchWithBudget(query, deadlineMs) {
  let lastErr = null;
  for (let i = 0; i < 5; i++) {
    const remaining = deadlineMs - Date.now();
    if (remaining < 1000) break;
    try {
      return await searchVideos(query, 12, 1, Math.min(3000, remaining - 100));
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250 + i * 250));
  }
  throw lastErr || new Error('dailymotion search budget exhausted');
}

export default {
  id: 'dailymotion_hindi',
  name: 'Hindi (Dailymotion)',
  kind: 'embed',
  async getStreams({ type, season, episode, title }) {
    const q = String(title || '').trim();
    if (!q) return [];
    // Episode number in the TV query so uploads for that episode rank up.
    const query =
      type === 'tv' ? `${q} episode ${episode} hindi` : `${q} full movie hindi`;

    let videos;
    try {
      videos = await searchWithBudget(query, Date.now() + 6500);
    } catch {
      return [];
    }

    const matches = videos.filter((v) => isConfidentMatch(q, v, { type, season, episode }));
    if (!matches.length) return [];

    // Longest upload wins among confident matches (full movie > partial).
    matches.sort((a, b) => b.duration - a.duration);
    const best = matches[0];
    return [
      {
        type: 'embed',
        url: buildEmbedUrl(best.id),
        quality: 'auto',
        language: 'Hindi',
      },
    ];
  },
};
