import { createServer } from 'node:http';
import { Redis } from 'ioredis';
import client from 'prom-client';
import { createApp } from './app.js';
import { buildContext } from './bootstrap.js';
import { loadEnv } from './config/env.js';
import { ensureIndexes } from './db/indexes.js';
import { connectMongo } from './db/mongo.js';
import { createAsadSoftGateway } from './infra/asadsoft.js';
import { createFcmGateway, createFirebaseAuth, noopPush } from './infra/firebase.js';
import { createIapGateway } from './infra/iap.js';
import { createLiveKitGateway } from './infra/livekit.js';
import { createSightGuardGateway } from './infra/sightguard.js';
import { createS3Storage } from './infra/storage.js';
import { createYouTubeGateway } from './infra/youtube.js';
import { BullJobQueue, InlineJobQueue } from './jobs/queue.js';
import { jobHandlers, TickScheduler } from './jobs/scheduler.js';
import { DrainState } from './lib/drain-state.js';
import { createLogger } from './lib/logger.js';
import { attachSocketServer } from './realtime/socket.js';

async function main(): Promise<void> {
  const env = loadEnv();
  const log = createLogger({
    level: env.LOG_LEVEL,
    pretty: env.NODE_ENV === 'development',
    instance: env.INSTANCE_ID,
  });
  client.collectDefaultMetrics({ prefix: 'bb_' });

  const db = await connectMongo(env.MONGODB_URI, env.MONGODB_DB);
  await ensureIndexes(db);
  log.info('mongo connected, indexes ensured');

  // BullMQ requires maxRetriesPerRequest: null on its connections.
  const redis = env.REDIS_URL
    ? new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: true })
    : null;
  const bullConnection = env.REDIS_URL ? { url: env.REDIS_URL, maxRetriesPerRequest: null } : null;

  const firebaseConfigured = Boolean(env.FIREBASE_PROJECT_ID);
  const jobs = bullConnection ? new BullJobQueue(bullConnection, log) : new InlineJobQueue(log);

  const ctx = buildContext({
    env,
    log,
    db,
    redis,
    auth: firebaseConfigured
      ? createFirebaseAuth(env)
      : {
          verifyIdToken: () => Promise.reject(new Error('Firebase is not configured')),
          setAdminRole: () => Promise.reject(new Error('Firebase is not configured')),
          setPassword: () => Promise.reject(new Error('Firebase is not configured')),
          revokeSessions: async () => undefined,
          deleteUser: async () => undefined,
        },
    livekit: createLiveKitGateway(env),
    push: firebaseConfigured ? createFcmGateway(env) : noopPush,
    // Resolved per call: dashboard settings override env `S3_*` without a restart.
    storage: createS3Storage(() => ctx.services.storageSettings.resolve()),
    iap: createIapGateway(env),
    sightguard: createSightGuardGateway(env),
    youtube: createYouTubeGateway(env),
    asadsoft: createAsadSoftGateway(env),
    jobs,
  });
  if (ctx.sightguard.enabled)
    log.info({ live: ctx.sightguard.liveEnabled }, 'SightGuard moderation enabled');
  if (!ctx.youtube.configured) log.warn('YouTube music disabled: YOUTUBE_API_KEY is unset');
  if (!firebaseConfigured)
    log.warn('FIREBASE_PROJECT_ID not set — authentication will reject every request');

  if (!ctx.asadsoft.configured) log.warn('Games disabled: ASADSOFT_* are unset');

  const handlers = jobHandlers(ctx);
  const scheduler = new TickScheduler(ctx);
  if (env.JOBS_ENABLED) {
    if (jobs instanceof BullJobQueue) jobs.startWorker(handlers);
    await scheduler.start(bullConnection);
  }
  if (jobs instanceof InlineJobQueue) jobs.setHandlers(handlers);

  const drain = new DrainState();
  const app = createApp(ctx, { drain });
  const server = createServer(app);
  // Keep-alive longer than typical load-balancer idle timeouts (60s) to avoid 502s.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  const io = attachSocketServer(ctx, server);

  server.listen(env.PORT, () =>
    log.info({ port: env.PORT, env: env.NODE_ENV }, 'BigBoss Live API listening'),
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const drainMs = env.SHUTDOWN_DRAIN_SECONDS * 1000;
    log.info({ signal, drainSeconds: env.SHUTDOWN_DRAIN_SECONDS }, 'shutting down');
    const force = setTimeout(() => process.exit(1), drainMs + 25_000);
    force.unref();
    try {
      // Fail readiness first and keep serving, so the load balancer moves traffic elsewhere.
      drain.draining = true;
      if (drainMs > 0) await new Promise((resolve) => setTimeout(resolve, drainMs));
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await scheduler.stop();
      await jobs.close();
      await redis?.quit();
      await db.close();
      log.info('shutdown complete');
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled rejection'));
}

main().catch((err: unknown) => {
  console.error('fatal startup error', err);
  process.exit(1);
});
