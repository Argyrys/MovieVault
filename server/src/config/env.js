import 'dotenv/config';

const required = ['DATABASE_URL', 'JWT_SECRET'];

for (const key of required) {
  if (!process.env[key]) {
    console.warn(`[env] Missing ${key} - check server/.env (copy from .env.example)`);
  }
}

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: Number(process.env.PORT) || 5000,
  clientUrl: process.env.CLIENT_URL || 'http://localhost:5173',
  clientOrigins: (process.env.CLIENT_URL || 'http://localhost:5173').split(',').map((s) => s.trim()).filter(Boolean),
  databaseUrl: process.env.DATABASE_URL || '',
  tmdbApiKey: process.env.TMDB_API_KEY || '',
  tmdbBaseUrl: process.env.TMDB_BASE_URL || 'https://api.themoviedb.org/3',
  tmdbImageBaseUrl: process.env.TMDB_IMAGE_BASE_URL || 'https://image.tmdb.org/t/p',
  metadataProvider: (process.env.METADATA_PROVIDER || 'tmdb').toLowerCase(),
  simklClientId: process.env.SIMKL_CLIENT_ID || '',
  simklClientSecret: process.env.SIMKL_CLIENT_SECRET || '',
  simklAccessToken: process.env.SIMKL_ACCESS_TOKEN || '',
  simklRefreshToken: process.env.SIMKL_REFRESH_TOKEN || '',
  jwtSecret: process.env.JWT_SECRET || 'insecure-dev-secret',
  adminEmail: process.env.ADMIN_EMAIL || 'admin@movievault.local',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  // Monitoring (services/monitor.js + routes/monitor.js)
  cronSecret: process.env.CRON_SECRET || '',
  monitorToken: process.env.MONITOR_TOKEN || '',
  monitorWebhookUrl: process.env.MONITOR_WEBHOOK_URL || '',
  monitorBudgetMs: Number(process.env.MONITOR_BUDGET_MS) || 40_000,
  monitorConcurrency: Number(process.env.MONITOR_CONCURRENCY) || 6,
  monitorDeepHours: Number(process.env.MONITOR_DEEP_HOURS) || 72,
  monitorMinIntervalMs: Number(process.env.MONITOR_MIN_INTERVAL_MS) || 60_000,
};
