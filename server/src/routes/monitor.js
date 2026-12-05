import { Router } from 'express';
import { env } from '../config/env.js';
import { one } from '../db/pool.js';
import { asyncHandler } from '../middleware/errors.js';
import { runBatch, acquireRunLock, releaseRunLock, getState, setState } from '../services/monitor.js';

const router = Router();

const MAX_RUNS_PER_DAY = Number(process.env.MONITOR_MAX_RUNS_PER_DAY) || 300;
const LOCK_TTL_SECONDS = 120;

/**
 * Who may trigger a sweep. Vercel's daily cron sends `Authorization: Bearer
 * ${CRON_SECRET}` when that variable exists; a CI schedule can send
 * MONITOR_TOKEN. With neither configured the endpoint stays open (it is
 * throttled and capped below) so the sweep works out of the box, matching the
 * posture of /api/ping-search.
 */
function authorized(req) {
  const accepted = [env.monitorToken, env.cronSecret].filter(Boolean);
  if (accepted.length === 0) return true;
  const provided = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || String(req.query.token || '');
  return Boolean(provided) && accepted.includes(provided);
}

/** One run per MONITOR_MIN_INTERVAL_MS, at most MAX_RUNS_PER_DAY. */
async function allowRun() {
  const now = Date.now();
  const lastRun = await getState('last_run_at');
  if (lastRun) {
    const parsed = Date.parse(lastRun);
    if (Number.isFinite(parsed) && now - parsed < env.monitorMinIntervalMs) return false;
  }
  const today = new Date().toISOString().slice(0, 10);
  const countedDay = await getState('runs_day');
  if (countedDay !== today) {
    await setState('runs_day', today);
    await setState('runs_today', '0');
    return true;
  }
  const runs = Number(await getState('runs_today', '0')) || 0;
  return runs < MAX_RUNS_PER_DAY;
}

async function countRun() {
  const today = new Date().toISOString().slice(0, 10);
  const countedDay = await getState('runs_day');
  if (countedDay !== today) {
    await setState('runs_day', today);
    await setState('runs_today', '1');
    return;
  }
  const runs = Number(await getState('runs_today', '0')) || 0;
  await setState('runs_today', String(runs + 1));
}

router.get(
  '/run',
  asyncHandler(async (req, res) => {
    if (!authorized(req)) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid monitor token.' });
    }
    try {
      await one('SELECT 1');
    } catch (err) {
      return res.status(503).json({
        error: 'DB_DISABLED',
        message: 'Database not connected — the monitor needs DATABASE_URL.',
      });
    }
    if (!(await allowRun())) {
      return res.json({ ok: true, throttled: true, message: 'Run interval/day cap reached.' });
    }
    const locked = await acquireRunLock(LOCK_TTL_SECONDS);
    if (!locked) {
      return res.json({ ok: true, locked: true, message: 'A monitor run is already in flight.' });
    }
    try {
      const out = await runBatch({});
      await countRun();
      res.json(out);
    } finally {
      await releaseRunLock();
    }
  })
);

export default router;
