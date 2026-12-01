import { SHORT_ID_PATTERN, type AdminRole } from '@bigboss/shared';
import { Router } from 'express';
import { z } from 'zod';
import type { Ctx } from '../context.js';
import { accountBanned, requireAuth, requireToken } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/http.js';
import { requestDevice } from '../lib/device-identity.js';
import { deviceDetailsInput } from '../modules/devices/device-registry.service.js';
import {
  currentUser,
  cursorQuery,
  pageQuery,
  parseBody,
  parseParams,
  parseQuery,
  uidParam,
} from '../lib/http.js';
import { unauthorized } from '../lib/errors.js';
import { consentInput, profileInput } from '../modules/users/users.service.js';
import { toMeUser } from '../modules/users/users.presenter.js';
import { moderationFor } from '../modules/moderation/authority.js';
import { pushTokenInput } from '../modules/notifications/notifications.service.js';
import { reportInput } from '../modules/moderation/moderation.service.js';

/** Session bootstrap, the caller's own profile, other users' profiles, follows and blocks. */
export function accountRoutes(ctx: Ctx): Router {
  const r = Router();
  const auth = requireAuth(ctx);
  const {
    users,
    follows,
    levels,
    notifications,
    moderation,
    gifts,
    maintenance,
    config,
    devices,
    deviceBans,
  } = ctx.services;

  /** `tokenRole` is the verified claim: in-app staff powers never come from the Mongo mirror. */
  const me = async (uid: string, tokenRole: AdminRole | null) => {
    const user = await users.get(uid);
    return toMeUser(
      user,
      await levels.progress(user),
      ctx.clock.now(),
      await maintenance.hasAccess(uid),
      moderationFor(user, tokenRole, await config.get('platformModerators')),
    );
  };

  /**
   * Call after every Firebase sign-in and app launch. Creates the profile on first call.
   *
   * Bans are checked here, before anything is created, so a blocked phone can't make new
   * accounts and a banned account lands on the Banned screen. The phone is linked to an
   * existing account first, even when the sign-in is then refused: a banned account's new
   * phone is exactly the link device walks need.
   */
  r.post('/auth/session', requireToken(ctx), async (req, res) => {
    const token = req.token;
    if (!token) throw unauthorized();
    // The admin dashboard bootstraps here too. Staff still see the maintenance screen in the
    // app unless they are on the list (`maintenanceAccess`).
    if (!token.adminRole) await maintenance.assertOpen(token.uid);
    const { device: details, ...input } = parseBody(
      req,
      profileInput.partial().extend({ device: deviceDetailsInput.optional() }).default({}),
    );
    const device = requestDevice(req);
    const existing = await ctx.col.users.findOne(
      { _id: token.uid },
      { projection: { status: 1, ban: 1 } },
    );
    if (existing && existing.status !== 'deleted')
      await devices.record(token.uid, device, 'session', details);
    await deviceBans.assertDeviceAllowed(device);
    if (existing?.status === 'banned') {
      const until = existing.ban?.until;
      if (!until || until > ctx.clock.now()) {
        await deviceBans.onBannedSignIn(token.uid, device);
        throw accountBanned(existing);
      }
      await users.liftExpiredBan(token.uid);
    }
    const { user, created } = await users.ensureProfile(token, input);
    if (created) await devices.record(user._id, device, 'session', details);
    res.status(created ? 201 : 200).json({ user: await me(user._id, token.adminRole), created });
  });

  /**
   * Whether this phone is blocked, asked before sign-in so a blocked phone goes straight to
   * the Banned screen. Anonymous; never echoes the device's keys.
   */
  r.post(
    '/auth/device-status',
    createRateLimiter(ctx.redis, { windowMs: 5 * 60_000, limit: 30, prefix: 'device-status' }),
    async (req, res) => {
      res.json(await deviceBans.status(req));
    },
  );

  r.get('/me', auth, async (req, res) => {
    const auth = currentUser(req);
    res.json({ user: await me(auth.uid, auth.adminRole) });
  });

  r.patch('/me', auth, async (req, res) => {
    const patch = parseBody(req, profileInput.partial());
    const auth = currentUser(req);
    await users.updateProfile(auth.uid, patch);
    res.json({ user: await me(auth.uid, auth.adminRole) });
  });

  // The consent screen: the current Terms version.
  r.post('/me/consent', auth, async (req, res) => {
    const input = parseBody(req, consentInput);
    const auth = currentUser(req);
    await users.recordConsent(auth.uid, input);
    res.json({ user: await me(auth.uid, auth.adminRole) });
  });

  // Banned accounts can still delete themselves (Play's account-deletion rule).
  r.delete('/me', requireAuth(ctx, { forDeletion: true }), async (req, res) => {
    await users.deleteAccount(currentUser(req).uid);
    res.status(204).end();
  });

  r.get('/me/blocked', auth, async (req, res) => {
    res.json({ items: await users.blockedList(currentUser(req).uid) });
  });

  r.post('/me/push-tokens', auth, async (req, res) => {
    const { token, platform } = parseBody(req, pushTokenInput);
    await notifications.registerToken(currentUser(req).uid, token, platform);
    res.status(204).end();
  });

  r.delete('/me/push-tokens', auth, async (req, res) => {
    const { token } = parseBody(req, z.object({ token: z.string().min(1) }));
    await notifications.removeToken(currentUser(req).uid, token);
    res.status(204).end();
  });

  r.get('/users/search', auth, async (req, res) => {
    const { q, limit } = parseQuery(
      req,
      z.object({
        q: z.string().trim().min(1).max(40),
        limit: z.coerce.number().int().min(1).max(50).default(20),
      }),
    );
    res.json({ items: await users.search(q, limit) });
  });

  r.get('/users/:uid', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    // A shared profile link carries the short ID people see (`/u/<shortId>`).
    const target = SHORT_ID_PATTERN.test(uid) ? (await users.resolve(uid))._id : uid;
    res.json({ user: await users.publicProfile(target, currentUser(req).uid) });
  });

  r.post('/users/:uid/follow', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    res.json(await follows.follow(currentUser(req).uid, uid));
  });

  r.delete('/users/:uid/follow', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    res.json(await follows.unfollow(currentUser(req).uid, uid));
  });

  r.get('/users/:uid/followers', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { cursor, limit } = parseQuery(req, cursorQuery);
    res.json(await follows.list(uid, 'followers', cursor, limit));
  });

  r.get('/users/:uid/following', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { cursor, limit } = parseQuery(req, cursorQuery);
    res.json(await follows.list(uid, 'following', cursor, limit));
  });

  r.post('/users/:uid/block', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    await users.block(currentUser(req).uid, uid);
    res.status(204).end();
  });

  r.delete('/users/:uid/block', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    await users.unblock(currentUser(req).uid, uid);
    res.status(204).end();
  });

  r.get('/users/:uid/contributors', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { period } = parseQuery(
      req,
      z.object({ period: z.enum(['live', 'day', 'week', 'month', 'all']).default('live') }),
    );
    // The profile's "Top supporters": the user's current live, empty once it ends.
    if (period === 'live') {
      res.json(await gifts.liveSupporters(uid));
      return;
    }
    const days = { day: 1, week: 7, month: 30, all: null }[period];
    const since = days ? new Date(ctx.clock.now().getTime() - days * 86_400_000) : null;
    res.json({ items: await gifts.topContributors(uid, since) });
  });

  r.get('/users/:uid/live-history', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    if (uid !== currentUser(req).uid && !currentUser(req).adminRole)
      throw unauthorized('You can only view your own history');
    const { page, pageSize } = parseQuery(req, pageQuery);
    res.json(await ctx.services.live.history(uid, page, pageSize));
  });

  // One month of history grouped by local day (the Broadcasting History screen).
  r.get('/users/:uid/live-history/monthly', auth, async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    if (uid !== currentUser(req).uid && !currentUser(req).adminRole)
      throw unauthorized('You can only view your own history');
    const { month, tz } = parseQuery(
      req,
      z.object({
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
          .optional(),
        tz: z
          .string()
          .regex(/^[+-](0\d|1[0-4]):[0-5]\d$/)
          .default('+00:00'),
      }),
    );
    res.json(await ctx.services.liveSummary.monthly(uid, month, tz));
  });

  r.post('/reports', auth, async (req, res) => {
    const input = parseBody(req, reportInput);
    const report = await moderation.report(currentUser(req).uid, input);
    res.status(201).json({ id: String(report._id) });
  });

  return r;
}
