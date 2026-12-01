import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { ObjectId } from 'mongodb';
import type { Ctx } from '../context.js';
import type { JobHandlers } from './queue.js';

/** Handlers for one-off jobs enqueued by services. */
export function jobHandlers(ctx: Ctx): JobHandlers {
  return {
    'announcement.send': ({ announcementId }) =>
      ctx.services.notifications.sendAnnouncement(new ObjectId(announcementId)),
    'push.user': async ({ userId, title, body, data }) => {
      await ctx.services.notifications.pushToUsers([userId], {
        title,
        body,
        ...(data ? { data } : {}),
      });
    },
    'push.followers': ({ hostId, roomId }) =>
      ctx.services.notifications.pushFollowersGoLive(hostId, roomId),
    'sightguard.live': (job) => ctx.services.sightguard.runLiveJob(job),
    'sightguard.video': (job) => ctx.services.sightguard.runVideoJob(job),
    'games.end_sessions': async (scope) => {
      await ctx.services.games.runEndSessions(scope);
    },
    'games.purchase': ({ rechargeId }) => ctx.services.games.reportPurchase(rechargeId),
    'users.erase': ({ uid }) => ctx.services.users.eraseExternal(uid),
    'devices.cascade_continue': ({ cascadeId }) => ctx.services.deviceBans.continueWalk(cascadeId),
    'devices.auto_cascade': (job) => ctx.services.deviceBans.runAutoCascade(job),
  };
}

/**
 * Recurring work. With BullMQ, a repeatable job fires once per interval across the whole
 * cluster no matter how many replicas run a worker — the deployment is leader-free.
 */
export const TICKS: { name: string; everyMs: number; run: (ctx: Ctx) => Promise<unknown> }[] = [
  { name: 'pk.sweep', everyMs: 2_000, run: (ctx) => ctx.services.pk.sweep() },
  // Coin bags past their window, in an ended live, or fully grabbed: close and refund.
  { name: 'coinBags.sweep', everyMs: 5_000, run: (ctx) => ctx.services.coinBags.sweep() },
  // Songs that ended while every player was hidden; deadlines are `youtube.current.endsAt`.
  { name: 'youtube.sweep', everyMs: 2_000, run: (ctx) => ctx.services.youtube.sweep() },
  { name: 'live.sweep', everyMs: 30_000, run: (ctx) => ctx.services.live.sweepStale() },
  // Timed account and device bans that ran out, and device walks whose worker went away.
  { name: 'devices.sweep', everyMs: 60_000, run: (ctx) => ctx.services.deviceBans.sweep() },
  // Agency hosts' cameras, read from the SFU (`live.agencyCameraOffEndSec`).
  { name: 'live.camera', everyMs: 15_000, run: (ctx) => ctx.services.live.sweepCameraOff() },
  // Expired tier packages come off first, so decorations worn through that tier follow.
  {
    name: 'store.sweep',
    everyMs: 60 * 60_000,
    run: async (ctx) => {
      await ctx.services.tierPackages.sweep();
      await ctx.services.store.sweepExpired();
    },
  },
  // The AsadSoft catalogue: games added or withdrawn on their side. Admins can also sync now.
  { name: 'games.sync', everyMs: 60 * 60_000, run: (ctx) => ctx.services.games.syncTick() },
  // Hourly is enough: members are also rolled lazily on their first earning in a new month.
  {
    name: 'agencies.reset',
    everyMs: 60 * 60_000,
    run: (ctx) => ctx.services.agencies.monthlyReset(),
  },
];

const TICK_QUEUE = 'bb-ticks';

export class TickScheduler {
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly ctx: Ctx) {}

  async start(connection: ConnectionOptions | null): Promise<void> {
    if (!connection) {
      // No Redis (local dev): run ticks in-process. Do not run more than one such replica.
      this.ctx.log.warn('REDIS_URL not set — running scheduled jobs in-process');
      for (const t of TICKS) {
        let running = false;
        this.timers.push(
          setInterval(() => {
            if (running) return;
            running = true;
            t.run(this.ctx)
              .catch((err: unknown) => this.ctx.log.error({ err, job: t.name }, 'tick failed'))
              .finally(() => (running = false));
          }, t.everyMs),
        );
      }
      return;
    }
    this.queue = new Queue(TICK_QUEUE, {
      connection,
      defaultJobOptions: { removeOnComplete: true, removeOnFail: 100 },
    });
    for (const t of TICKS) {
      await this.queue.upsertJobScheduler(t.name, { every: t.everyMs }, { name: t.name });
    }
    const byName = new Map(TICKS.map((t) => [t.name, t]));
    this.worker = new Worker(
      TICK_QUEUE,
      async (job) => {
        await byName.get(job.name)?.run(this.ctx);
      },
      { connection, concurrency: TICKS.length },
    );
    this.worker.on('failed', (job, err) =>
      this.ctx.log.error({ err, job: job?.name }, 'tick failed'),
    );
  }

  async stop(): Promise<void> {
    this.timers.forEach(clearInterval);
    await this.worker?.close();
    await this.queue?.close();
  }
}
