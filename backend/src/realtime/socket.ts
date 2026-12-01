import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { SOCKET } from '@bigboss/shared';
import type { Ctx } from '../context.js';
import { deviceKeysOf, keysOf } from '../lib/device-identity.js';

interface SocketData {
  uid: string;
  /** The phone's keys: a device block reaches its sockets through `device:<key>`. */
  deviceKeys: string[];
}

/**
 * Socket.IO server. Clients authenticate in the handshake with their Firebase ID token and
 * their phone's ids (`auth: { token, deviceId, platformId, platform }`, as the HTTP headers).
 * Every socket joins `user:<uid>` and `device:<key>`, which is how services address a user,
 * or a blocked phone, on any replica through the Redis adapter. Banned accounts and blocked
 * phones are refused (`account_banned` / `device_banned`).
 */
export function attachSocketServer(ctx: Ctx, http: HttpServer): Server {
  const io = new Server(http, {
    path: '/socket.io',
    cors: { origin: ctx.env.NODE_ENV === 'production' ? ctx.env.CORS_ORIGINS : true },
    pingInterval: 25_000,
    pingTimeout: 20_000,
    maxHttpBufferSize: 64 * 1024,
    connectionStateRecovery: { maxDisconnectionDuration: 2 * 60_000 },
  });

  if (ctx.redis) {
    const pub = ctx.redis.duplicate();
    const sub = ctx.redis.duplicate();
    io.adapter(createAdapter(pub, sub));
  }

  const authenticate = async (socket: Socket, next: (err?: Error) => void) => {
    const auth = (socket.handshake.auth ?? {}) as Record<string, unknown>;
    const token = auth.token;
    if (typeof token !== 'string' || !token) return next(new Error('unauthorized'));
    try {
      const verified = await ctx.auth.verifyIdToken(token);
      const user = await ctx.col.users.findOne(
        { _id: verified.uid },
        { projection: { status: 1, ban: 1 } },
      );
      if (!user || user.status === 'deleted') return next(new Error('forbidden'));
      if (user.status === 'banned') {
        const until = user.ban?.until;
        // The app stops retrying on these and shows the Banned screen.
        if (!until || until > ctx.clock.now()) return next(new Error('account_banned'));
        await ctx.services.users.liftExpiredBan(verified.uid);
      }
      const device = deviceKeysOf({
        installId: auth.deviceId,
        platformId: auth.platformId,
        platform: auth.platform,
      });
      if (await ctx.services.deviceBans.findActiveBan(device))
        return next(new Error('device_banned'));
      if (await ctx.services.maintenance.blocks(verified.uid)) {
        return next(new Error('maintenance'));
      }
      const data = socket.data as SocketData;
      data.uid = verified.uid;
      data.deviceKeys = keysOf(device);
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  };

  // ── App namespace: personal events + live directory ────────────────────────────
  const app = io.of(SOCKET.namespaces.app);
  app.use(authenticate);
  app.on('connection', (socket) => {
    const { uid, deviceKeys } = socket.data as SocketData;
    void socket.join([`user:${uid}`, ...deviceKeys.map((k) => `device:${k}`)]);
    socket.on(SOCKET.app.subscribeRooms, () => void socket.join('rooms'));
    socket.on(SOCKET.app.unsubscribeRooms, () => void socket.leave('rooms'));
    socket.on(SOCKET.app.chatTyping, async (payload: unknown) => {
      const conversationId = (payload as { conversationId?: unknown })?.conversationId;
      if (typeof conversationId !== 'string') return;
      const peer = await ctx.services.chat.isParticipant(uid, conversationId).catch(() => null);
      if (peer)
        ctx.realtime.toUser(SOCKET.namespaces.app, peer, SOCKET.app.chatTyping, {
          conversationId,
          uid,
        });
    });
  });

  ctx.realtime.bind(io);
  return io;
}
