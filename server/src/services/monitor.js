import NodeCache from 'node-cache';
import { env } from '../config/env.js';
import { one, many, query } from '../db/pool.js';
import { tmdb } from './metadata.js';

/**
 * Title health monitor.
 *
 * Every title the sitemap publishes is walked on a rotating cursor and
 * checked at three layers:
 *
 *   1. page     - GET /api/title/:type/:id resolves to real metadata.
 *                 A confirmed 404 means the ID is stale (soft-404 for Google).
 *   2. streams  - GET /api/stream/:type/:id returns at least one server,
 *                 which is exactly what the Watch page needs to not show
 *                 "No servers available for this title right now."
 *   3. playback - the returned streams actually answer: HLS manifests parse
 *                 as #EXTM3U, media URLs honour a byte-range request, and
 *                 embed pages respond. Runs on a slower rotation
 *                 (MONITOR_DEEP_HOURS) because it costs upstream calls.
 *
 * Failures are debounced with consecutive-failure streaks so a single bad
 * minute never hides a title from the sitemap.
 */

const UA = 'MovieVault-Monitor/1.0 (+https://movievault.sbs)';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Local dev runs the API on :5000; production always self-checks the live site.
export const SITE = env.isProd
  ? process.env.SITE_URL || 'https://movievault.sbs'
  : process.env.SITE_URL || `http://localhost:${env.port}`;

const PAGE_STREAK_LIMIT = 3; // confirmed 404s before the sitemap drops a title
const STREAM_STREAK_LIMIT = 3; // NO_SERVERS/dead streams before "broken"
const MAX_PROBES = 4; // streams probed per deep check
const MAX_ENTRIES = 5000;

const entriesCache = new NodeCache({ stdTTL: 600, useClones: false });
const excludedCache = new NodeCache({ stdTTL: 300, useClones: false });

function clamp(n, min, max) {
  return Math.min(Math.max(n, min), max);
}

function timeout(ms) {
  // AbortSignal.timeout() rejects non-integer delays, and the proportional
  // allowance below produces floats — round before handing it over.
  return AbortSignal.timeout(Math.max(1, Math.round(ms)));
}

function keyOf(entry) {
  return `${entry.type}/${entry.tmdb_id}`;
}

/* ------------------------------------------------------------------ state */

export async function getState(key, fallback = null) {
  try {
    const row = await one('SELECT value FROM monitor_state WHERE key = $1', [key]);
    return row ? row.value : fallback;
  } catch (err) {
    if (err.code === 'DB_DISABLED') return fallback;
    throw err;
  }
}

export async function setState(key, value) {
  await query(
    `INSERT INTO monitor_state (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, String(value)]
  );
}

/** Returns true when this caller acquired the lock (no other run in flight). */
export async function acquireRunLock(ttlSeconds = 120) {
  const { rows } = await query(
    `INSERT INTO monitor_state (key, value, updated_at) VALUES ('run_lock', $1, now())
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = now()
       WHERE monitor_state.updated_at < now() - ($2 || ' seconds')::interval
     RETURNING key`,
    [new Date().toISOString(), String(ttlSeconds)]
  );
  return rows.length > 0;
}

export async function releaseRunLock() {
  try {
    await query(`UPDATE monitor_state SET value = '0', updated_at = now() WHERE key = 'run_lock'`);
  } catch (err) {
    if (err.code !== 'DB_DISABLED') throw err;
  }
}

/* ---------------------------------------------------------------- entries */

const SNAPSHOT_KEY = 'entries_snapshot';

/**
 * Persist the last good entry list to the database. Simkl is flaky enough
 * that a cold lambda during an outage would otherwise have nothing to serve,
 * and an empty sitemap is worse than a slightly stale one.
 */
async function saveEntriesSnapshot(entries) {
  try {
    const json = JSON.stringify(entries.map((e) => [e.type, e.tmdb_id]));
    await setState(SNAPSHOT_KEY, json);
  } catch (err) {
    if (err.code !== 'DB_DISABLED') console.warn('[monitor] snapshot save failed:', err.message);
  }
}

/** Durable fallback list: whatever the last successful fetch published. */
export async function loadEntriesSnapshot() {
  try {
    const raw = await getState(SNAPSHOT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p) => Array.isArray(p) && (p[0] === 'movie' || p[0] === 'tv'))
      .map((p) => ({ type: p[0], tmdb_id: Number(p[1]) }))
      .filter((e) => Number.isInteger(e.tmdb_id) && e.tmdb_id > 0);
  } catch (err) {
    if (err.code !== 'DB_DISABLED') console.warn('[monitor] snapshot load failed:', err.message);
    return [];
  }
}

/**
 * Titles the sweep walks, deduped.
 *
 * Source order: the same list the sitemap builds from (tmdb.sitemapEntries),
 * then the published sitemap.xml, then the last snapshot we managed to save.
 * All three are tried because sitemapEntries fans out to a dozen Simkl calls
 * and fails intermittently — an empty result would silently no-op the sweep.
 *
 * The sitemap omits titles the monitor has already excluded, so those are
 * re-added from title_health or they would never get the chance to recover.
 */
export async function getEntries() {
  const cached = entriesCache.get('entries');
  if (cached) return cached;

  let raw = [];
  let source = 'primary';
  if (typeof tmdb.sitemapEntries === 'function') {
    for (let attempt = 0; attempt < 3 && raw.length === 0; attempt++) {
      try {
        raw = await tmdb.sitemapEntries();
      } catch (err) {
        if (attempt === 2) console.warn('[monitor] primary entries failed:', err.message);
        else await new Promise((r) => setTimeout(r, 1_500 * (attempt + 1)));
      }
    }
  }

  if (!raw || raw.length === 0) {
    raw = await entriesFromSitemap();
    source = 'sitemap.xml';
  }
  if (!raw || raw.length === 0) {
    raw = await loadEntriesSnapshot();
    source = 'snapshot';
  }

  const seen = new Set();
  const out = [];
  const push = (type, id) => {
    if (type !== 'movie' && type !== 'tv') return;
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) return;
    const key = `${type}/${n}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ type, tmdb_id: n });
  };

  for (const t of raw || []) {
    if (!t || !t.type || !t.tmdb_id) continue;
    push(t.type, t.tmdb_id);
    if (out.length >= MAX_ENTRIES) break;
  }

  // Keep excluded titles in the rotation so they can recover once fixed.
  if (out.length < MAX_ENTRIES) {
    try {
      const rows = await many(
        `SELECT media_type, tmdb_id FROM title_health WHERE excluded = TRUE OR broken = TRUE`
      );
      for (const r of rows) push(r.media_type, r.tmdb_id);
    } catch (err) {
      if (err.code !== 'DB_DISABLED') console.warn('[monitor] excluded re-add failed:', err.message);
    }
  }

  entriesCache.set('entries', out);
  // Refresh the durable snapshot whenever we got a real upstream answer.
  if (source === 'primary' && out.length > 0) await saveEntriesSnapshot(out);
  if (source !== 'primary') console.warn(`[monitor] entries source: ${source} (${out.length})`);
  return out;
}

/** Parse the live sitemap for /title/... URLs. No upstream metadata calls. */
async function entriesFromSitemap() {
  try {
    const res = await fetch(`${SITE}/sitemap.xml`, {
      headers: { 'user-agent': UA },
      signal: timeout(15_000),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const out = [];
    const re = /\/title\/(movie|tv)\/(\d+)/g;
    let m;
    while ((m = re.exec(xml)) !== null) out.push({ type: m[1], tmdb_id: Number(m[2]) });
    return out;
  } catch (err) {
    console.warn('[monitor] sitemap.xml fallback failed:', err.message);
    return [];
  }
}

/** `${type}/${id}` keys of titles that must not appear in the sitemap. */export async function getExcludedKeys() {
  const cached = excludedCache.get('keys');
  if (cached) return cached;
  let set = new Set();
  try {
    const rows = await many(
      `SELECT media_type, tmdb_id FROM title_health WHERE excluded = TRUE`
    );
    set = new Set(rows.map((r) => `${r.media_type}/${r.tmdb_id}`));
  } catch (err) {
    if (err.code !== 'DB_DISABLED') console.warn('[monitor] excluded lookup failed:', err.message);
  }
  excludedCache.set('keys', set);
  return set;
}

/** Only the exclusion set changes as titles are checked; entries are static. */
export function invalidateExcludedCache() {
  excludedCache.del('keys');
}

export function invalidateMonitorCaches() {
  entriesCache.flushAll();
  invalidateExcludedCache();
}

/* ---------------------------------------------------------------- checks */

export async function checkTitleApi(type, id, timeoutMs = 12_000) {
  let res;
  try {
    res = await fetch(`${SITE}/api/title/${type}/${id}`, {
      headers: { 'user-agent': UA },
      signal: timeout(Math.max(2_000, timeoutMs)),
    });
  } catch (err) {
    return { ok: false, detail: `unreachable: ${err.message}`.slice(0, 120) };
  }
  if (res.status === 404) return { ok: false, detail: 'TITLE_NOT_FOUND' };
  if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* fallthrough */
  }
  if (!data?.title) return { ok: false, detail: 'empty payload' };
  return { ok: true, detail: String(data.title).slice(0, 120) };
}

export async function checkStreams(type, id, timeoutMs = 30_000) {
  const qs = type === 'tv' ? '?season=1&episode=1' : '';
  let res;
  try {
    res = await fetch(`${SITE}/api/stream/${type}/${id}${qs}`, {
      headers: { 'user-agent': UA },
      signal: timeout(Math.max(2_000, timeoutMs)),
    });
  } catch (err) {
    return { ok: false, detail: `unreachable: ${err.message}`.slice(0, 120), servers: [] };
  }
  if (!res.ok) return { ok: false, detail: `HTTP ${res.status}`, servers: [] };
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* fallthrough */
  }
  const servers = Array.isArray(data?.servers) ? data.servers.filter((s) => s?.url) : [];
  if (servers.length === 0) return { ok: false, detail: 'NO_SERVERS', servers: [] };
  const ids = [...new Set(servers.map((s) => s.id || s.name || 'unknown'))];
  return {
    ok: true,
    detail: `${servers.length} server${servers.length > 1 ? 's' : ''}: ${ids.join(', ')}`.slice(0, 240),
    servers,
  };
}

function isEmbed(server) {
  return server.type === 'embed' || server.kind === 'embed';
}

/** Probe one stream: does it actually answer with playable bytes? */
async function probeServer(server, budgetMs = 15_000) {
  const cap = Math.max(2_000, budgetMs);
  const embed = isEmbed(server);
  // Direct streams come back as our own signed proxy URL (relative), embeds
  // are absolute third-party pages.
  let url = server.url;
  try {
    url = new URL(server.url, SITE).toString();
  } catch {
    return { id: server.id, ok: false, detail: 'bad url' };
  }
  const headers = { 'user-agent': BROWSER_UA };
  try {
    if (embed) {
      const res = await fetch(url, { headers, signal: timeout(Math.min(10_000, cap)), redirect: 'follow' });
      await res.body?.cancel?.();
      const ok = res.status > 0 && res.status < 400;
      return { id: server.id, ok, detail: `HTTP ${res.status}` };
    }
    const hls = server.hls || url.includes('.m3u8');
    if (hls) {
      const res = await fetch(url, { headers, signal: timeout(Math.min(15_000, cap)), redirect: 'follow' });
      if (!res.ok && res.status !== 206) return { id: server.id, ok: false, detail: `HTTP ${res.status}` };
      const text = await res.text();
      if (!text.startsWith('#EXTM3U')) return { id: server.id, ok: false, detail: 'INVALID_PLAYLIST' };
      const hasSegments = /#EXTINF|#EXT-X-STREAM-INF/.test(text);
      return { id: server.id, ok: hasSegments, detail: hasSegments ? 'HLS ok' : 'EMPTY_PLAYLIST' };
    }
    const res = await fetch(url, {
      headers: { ...headers, range: 'bytes=0-0' },
      signal: timeout(Math.min(12_000, cap)),
      redirect: 'follow',
    });
    await res.body?.cancel?.();
    const ok = res.ok || res.status === 206 || res.status === 416;
    return { id: server.id, ok, detail: `HTTP ${res.status}` };
  } catch (err) {
    return { id: server.id, ok: false, detail: String(err.message).slice(0, 80) };
  }
}

/** Probe up to MAX_PROBES streams. A title "plays" if any probe succeeds. */
export async function probePlayback(servers, budgetMs = 15_000) {
  const picked = [];
  const seen = new Set();
  for (const s of servers) {
    const id = s.id || s.name || 'unknown';
    if (seen.has(id)) continue; // one probe per provider per title
    seen.add(id);
    picked.push(s);
    if (picked.length >= MAX_PROBES) break;
  }
  const probes = await Promise.all(picked.map((s) => probeServer(s, budgetMs)));
  const okCount = probes.filter((p) => p.ok).length;
  const failed = probes.filter((p) => !p.ok);
  return {
    ok: okCount > 0,
    detail:
      probes.length === 0
        ? 'no probes'
        : `${okCount}/${probes.length} alive${failed.length ? ` · failing: ${failed.map((p) => `${p.id} (${p.detail})`).join(', ')}` : ''}`.slice(0, 240),
    probes,
  };
}

/* ------------------------------------------------------------ persistence */

async function loadPrev(type, id) {
  const row = await one(
    `SELECT page_ok, page_detail, page_streak, streams_ok, stream_detail, stream_streak,
            playback_ok, playback_detail, excluded, broken, last_checked_at, last_deep_at
       FROM title_health WHERE media_type = $1 AND tmdb_id = $2`,
    [type, id]
  );
  return row || {};
}

/**
 * Layer 1 + 2 (+ optional layer 3) for one title, then persist the result
 * with streak-based debouncing. Returns the transitions that matter for
 * alerting.
 */

// A failure is only "definitive" when the upstream actually said no. Timeouts,
// 5xx and connection errors are inconclusive: we record them as detail text
// but leave the boolean at its previous value, so a Simkl or network outage
// can't paint healthy titles as broken in the admin panel.
function isNetworkish(detail) {
  return /unreachable|timeout|timed out|aborted|ECONN|ENOTFOUND|EAI_AGAIN|HTTP 5\d\d/i.test(
    String(detail || '')
  );
}

export async function checkAndRecord(entry, { deep = true, forceDeep = false, deadline = 0 } = {}) {
  const type = entry.type;
  const id = Number(entry.tmdb_id);
  const prev = await loadPrev(type, id);

  // Every title always gets all three layers — skipping a layer would leave a
  // permanent blind spot, because the cursor moves past this title and only
  // returns after a full sweep. Instead each layer gets a time allowance that
  // shrinks as the run deadline approaches, so a run can never outlive
  // Vercel's 60s maxDuration: a slow stage is cut short and reported as
  // inconclusive rather than skipped or allowed to blow the budget.
  const timeLeft = () => (deadline ? deadline - Date.now() : Infinity);
  // Reserve room for the layers that follow, and never hand out a timeout so
  // short it can only fail.
  const allowance = (share, floor, cap) => {
    const left = timeLeft();
    if (!left) return cap;
    return Math.max(floor, Math.min(cap, left * share));
  };

  const page = await checkTitleApi(type, id, allowance(0.2, 2_500, 12_000));

  let streams = null;
  if (page.ok) streams = await checkStreams(type, id, allowance(0.55, 3_000, 30_000));

  const resolvedOk = streams ? streams.ok : (prev.streams_ok ?? null);
  const wantDeep =
    deep &&
    streams &&
    resolvedOk === true &&
    (forceDeep ||
      !prev.last_deep_at ||
      Date.now() - Date.parse(prev.last_deep_at) > env.monitorDeepHours * 3_600_000);

  const playback = wantDeep ? await probePlayback(streams.servers, allowance(0.4, 3_000, 15_000)) : null;

  // Layer booleans: `null` means "no conclusive answer this round".
  // The definitive miss must be judged from THIS round's detail, not from the
  // resolved boolean — a stale `false` left behind by a transient 502 would
  // otherwise keep advancing the streak on every blip until a healthy title
  // got excluded.
  const pageMissThisRound = !page.ok && page.detail === 'TITLE_NOT_FOUND';
  const pageOk = page.ok ? true : pageMissThisRound ? false : (prev.page_ok ?? null);
  const streamsOk = !streams
    ? (prev.streams_ok ?? null)
    : streams.ok
      ? true
      : streams.detail === 'NO_SERVERS'
        ? false
        : (prev.streams_ok ?? null);
  const playbackOk = !playback
    ? (prev.playback_ok ?? null)
    : playback.ok
      ? true
      : // All probes dead for a real reason = conclusive; all networkish = unknown.
        playback.probes.some((p) => !isNetworkish(p.detail))
        ? false
        : (prev.playback_ok ?? null);

  // A title counts as playable only if servers resolved AND (when checked)
  // at least one of them answered.
  const playableOk = streamsOk === false ? false : playback ? playbackOk : streamsOk;

  // Streaks only advance on conclusive failures, so a transient 5xx or a
  // network blip can never hide a healthy title from the sitemap.
  const definitivePageMiss = pageMissThisRound;
  const pageStreak = pageOk === true ? 0 : definitivePageMiss ? (prev.page_streak || 0) + 1 : prev.page_streak || 0;
  const excluded = pageStreak >= PAGE_STREAK_LIMIT;

  const definitiveStreamMiss = streamsOk === false || playbackOk === false;
  const streamStreak =
    playableOk === null
      ? prev.stream_streak || 0
      : playableOk
        ? 0
        : definitiveStreamMiss
          ? (prev.stream_streak || 0) + 1
          : prev.stream_streak || 0;
  const broken = playableOk === null ? Boolean(prev.broken) : streamStreak >= STREAM_STREAK_LIMIT;

  const streamDetail = [streams?.detail, playback?.detail].filter(Boolean).join(' · ').slice(0, 400);
  const deepRan = Boolean(playback);

  const saved = await saveResult({
    type,
    id,
    page,
    pageOk,
    pageStreak,
    streamsOk,
    streamDetail: streams || playback ? streamDetail : (prev.stream_detail ?? null),
    streamStreak,
    playback,
    playbackOk,
    prev,
    excluded,
    broken,
    deepRan,
  });

  if (deepRan && playback?.probes?.length) await recordProviderProbes(playback.probes);

  return {
    key: `${type}/${id}`,
    page: pageOk,
    streams: playableOk,
    deep: deepRan,
    excluded: saved.excluded,
    broken: saved.broken,
    excludedNew: Boolean(saved.excluded) && !prev.excluded,
    brokenNew: Boolean(saved.broken) && !prev.broken,
    recovered: (Boolean(prev.excluded) && !saved.excluded) || (Boolean(prev.broken) && !saved.broken),
    detail: streamDetail || page.detail,
  };
}

async function saveResult(r) {
  const playbackOk = r.playbackOk;
  const playbackDetail = r.playback ? r.playback.detail.slice(0, 400) : (r.prev.playback_detail ?? null);
  const lastDeepAt = r.deepRan ? new Date().toISOString() : (r.prev.last_deep_at ?? null);

  const { rows } = await query(
    `INSERT INTO title_health (
        media_type, tmdb_id, page_ok, page_detail, page_streak,
        streams_ok, stream_detail, stream_streak,
        playback_ok, playback_detail, excluded, broken,
        last_checked_at, last_deep_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now(), $13)
     ON CONFLICT (media_type, tmdb_id) DO UPDATE SET
        page_ok = EXCLUDED.page_ok,
        page_detail = EXCLUDED.page_detail,
        page_streak = EXCLUDED.page_streak,
        streams_ok = EXCLUDED.streams_ok,
        stream_detail = EXCLUDED.stream_detail,
        stream_streak = EXCLUDED.stream_streak,
        playback_ok = EXCLUDED.playback_ok,
        playback_detail = EXCLUDED.playback_detail,
        excluded = EXCLUDED.excluded,
        broken = EXCLUDED.broken,
        last_checked_at = EXCLUDED.last_checked_at,
        last_deep_at = EXCLUDED.last_deep_at
     RETURNING excluded, broken`,
    [
      r.type,
      r.id,
      r.pageOk,
      r.page.detail.slice(0, 400),
      r.pageStreak,
      r.streamsOk,
      r.streamDetail,
      r.streamStreak,
      playbackOk,
      playbackDetail,
      r.excluded,
      r.broken,
      lastDeepAt,
    ]
  );
  invalidateExcludedCache();
  return rows[0] || { excluded: r.excluded, broken: r.broken };
}

async function recordProviderProbes(probes) {
  for (const p of probes) {
    const providerId = String(p.id || 'unknown').slice(0, 80);
    const failed = p.ok ? 0 : 1;
    try {
      await query(
        `INSERT INTO provider_health (provider_id, checks, failures, last_ok_at, last_failure_at, last_failure_detail, updated_at)
         VALUES ($1, 1, $2,
                 CASE WHEN $2 = 0 THEN now() END,
                 CASE WHEN $2 = 1 THEN now() END,
                 CASE WHEN $2 = 1 THEN $3 END,
                 now())
         ON CONFLICT (provider_id) DO UPDATE SET
           checks = provider_health.checks + 1,
           failures = provider_health.failures + EXCLUDED.failures,
           last_ok_at = CASE WHEN EXCLUDED.failures = 0 THEN now() ELSE provider_health.last_ok_at END,
           last_failure_at = CASE WHEN EXCLUDED.failures = 1 THEN now() ELSE provider_health.last_failure_at END,
           last_failure_detail = CASE WHEN EXCLUDED.failures = 1 THEN EXCLUDED.last_failure_detail ELSE provider_health.last_failure_detail END,
           updated_at = now()`,
        [providerId, failed, p.ok ? null : String(p.detail || '').slice(0, 200)]
      );
    } catch (err) {
      if (err.code !== 'DB_DISABLED') console.warn('[monitor] provider probe write failed:', err.message);
    }
  }
}

/* --------------------------------------------------------------- sweeping */

export async function runBatch({ budgetMs, concurrency, forceDeep = false } = {}) {
  const budget = clamp(Number(budgetMs) || env.monitorBudgetMs, 5_000, 45_000);
  const workers = clamp(Number(concurrency) || env.monitorConcurrency, 1, 8);

  // The clock starts before the entry fetch: on a cold cache sitemapEntries()
  // can take 30s+, and the whole run has to finish inside maxDuration.
  const startedAt = Date.now();
  const deadline = startedAt + budget;

  const entries = await getEntries();
  if (entries.length === 0) {
    return { ok: true, entries: 0, processed: 0, note: 'no sitemap entries available' };
  }

  let cursor = Number(await getState('cursor', '0')) || 0;
  if (cursor >= entries.length) cursor = 0;

  let index = cursor;
  let stop = false;
  const results = [];

  // Don't start a title unless there's enough budget left to give it a real
  // check; otherwise the cursor would advance past titles we barely probed.
  // Sized to fit a typical title (0.4s page + 5s streams) with probe time to
  // spare — the per-stage allowance shrinks on its own as the deadline nears.
  const MIN_SLICE_MS = 10_000;

  const worker = async () => {
    while (!stop) {
      if (deadline - Date.now() < MIN_SLICE_MS) {
        stop = true;
        return;
      }
      const i = index++;
      if (i >= entries.length) {
        stop = true;
        return;
      }
      try {
        results.push(await checkAndRecord(entries[i], { deep: true, forceDeep, deadline }));
      } catch (err) {
        results.push({ key: keyOf(entries[i]), error: String(err.message).slice(0, 160) });
      }
    }
  };

  await Promise.all(Array.from({ length: workers }, () => worker()));

  const next = Math.min(index, entries.length);
  const wrapped = next >= entries.length;
  let sweeps = Number(await getState('sweeps', '0')) || 0;
  await setState('cursor', String(wrapped ? 0 : next));
  if (wrapped) {
    sweeps += 1;
    await setState('sweeps', String(sweeps));
    await setState('last_sweep_at', new Date().toISOString());
  }
  await setState('last_run_at', new Date().toISOString());

  const errors = results.filter((r) => r.error);
  const excludedNew = results.filter((r) => r.excludedNew).map((r) => r.key);
  const brokenNew = results.filter((r) => r.brokenNew).map((r) => r.key);
  const recovered = results.filter((r) => r.recovered).map((r) => r.key);
  const brokenTotal = results.filter((r) => r.streams === false).length;

  if (excludedNew.length || brokenNew.length) await notifyTransition({ excludedNew, brokenNew, recovered });

  return {
    ok: true,
    entries: entries.length,
    cursorBefore: cursor,
    cursorAfter: next,
    processed: results.length,
    healthy: results.length - brokenTotal - errors.length,
    broken: brokenTotal,
    errors: errors.length,
    errorSamples: errors.slice(0, 3).map((e) => `${e.key}: ${e.error}`),
    deep: results.filter((r) => r.deep).length,
    excludedNew,
    brokenNew,
    recovered,
    sweeps,
    wrapped,
    elapsedMs: Date.now() - startedAt,
  };
}

async function notifyTransition({ excludedNew, brokenNew, recovered }) {
  const url = env.monitorWebhookUrl;
  if (!url) return;
  const parts = [];
  if (excludedNew.length) parts.push(`hidden from sitemap: ${excludedNew.slice(0, 10).join(', ')}`);
  if (brokenNew.length) parts.push(`no playable servers: ${brokenNew.slice(0, 10).join(', ')}`);
  if (recovered.length) parts.push(`recovered: ${recovered.slice(0, 10).join(', ')}`);
  const message = `MovieVault monitor — ${parts.join(' | ')}`;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: message, text: message, title: 'MovieVault monitor' }),
      signal: timeout(8_000),
    });
  } catch (err) {
    console.warn('[monitor] webhook failed:', err.message);
  }
}

/* ----------------------------------------------------------------- status */

export async function getStatus() {
  const totals = await one(`
    SELECT
      count(*)::int AS total,
      count(*) FILTER (WHERE page_ok IS TRUE)::int AS page_ok,
      count(*) FILTER (WHERE page_ok IS FALSE)::int AS page_bad,
      count(*) FILTER (WHERE streams_ok IS TRUE)::int AS streams_ok,
      count(*) FILTER (WHERE streams_ok IS FALSE)::int AS streams_bad,
      count(*) FILTER (WHERE playback_ok IS FALSE)::int AS playback_bad,
      count(*) FILTER (WHERE excluded)::int AS excluded,
      count(*) FILTER (WHERE broken)::int AS broken,
      count(*) FILTER (WHERE last_checked_at IS NULL)::int AS unchecked,
      max(last_checked_at) AS last_checked_at
      FROM title_health
  `);

  const broken = await many(`
    SELECT media_type, tmdb_id, stream_detail, stream_streak, playback_detail, last_checked_at
      FROM title_health
     WHERE broken = TRUE
     ORDER BY last_checked_at DESC NULLS LAST
     LIMIT 30
  `);

  const excluded = await many(`
    SELECT media_type, tmdb_id, page_detail, page_streak, last_checked_at
      FROM title_health
     WHERE excluded = TRUE
     ORDER BY last_checked_at DESC NULLS LAST
     LIMIT 30
  `);

  const providers = await many(`
    SELECT provider_id, checks, failures, last_ok_at, last_failure_at, last_failure_detail
      FROM provider_health
     ORDER BY (failures::float / NULLIF(checks, 0)) DESC NULLS LAST, checks DESC
     LIMIT 20
  `);

  const entries = await getEntries();

  return {
    ok: true,
    site: SITE,
    totals: {
      entries: entries.length,
      ...totals,
      lastCheckedAt: totals?.last_checked_at || null,
    },
    cursor: Number(await getState('cursor', '0')) || 0,
    sweeps: Number(await getState('sweeps', '0')) || 0,
    lastRunAt: (await getState('last_run_at')) || null,
    lastSweepAt: (await getState('last_sweep_at')) || null,
    config: {
      budgetMs: env.monitorBudgetMs,
      concurrency: env.monitorConcurrency,
      deepHours: env.monitorDeepHours,
      pageStreakLimit: PAGE_STREAK_LIMIT,
      streamStreakLimit: STREAM_STREAK_LIMIT,
    },
    broken: broken.map((r) => ({
      type: r.media_type,
      id: r.tmdb_id,
      detail: r.stream_detail,
      streak: r.stream_streak,
      playback: r.playback_detail,
      lastCheckedAt: r.last_checked_at,
    })),
    excluded: excluded.map((r) => ({
      type: r.media_type,
      id: r.tmdb_id,
      detail: r.page_detail,
      streak: r.page_streak,
      lastCheckedAt: r.last_checked_at,
    })),
    providers: providers.map((p) => ({
      id: p.provider_id,
      checks: Number(p.checks),
      failures: Number(p.failures),
      rate: Number(p.checks) ? Number((p.failures / p.checks).toFixed(3)) : 0,
      lastOkAt: p.last_ok_at,
      lastFailureAt: p.last_failure_at,
      lastFailureDetail: p.last_failure_detail,
    })),
  };
}

/** Admin action: forget a title's health row so it rejoins the sitemap. */
export async function resetTitle(type, id) {
  const { rowCount } = await query(
    'DELETE FROM title_health WHERE media_type = $1 AND tmdb_id = $2',
    [type, Number(id)]
  );
  invalidateMonitorCaches();
  return rowCount > 0;
}
