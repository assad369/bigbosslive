import { createHash, timingSafeEqual } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { Filter } from 'mongodb';
import { z } from 'zod';
import {
  ADMIN_PASSWORD_MAX_LENGTH,
  ADMIN_PASSWORD_MIN_LENGTH,
  ADMIN_ROLES,
  ADMIN_UPLOAD_KIND_NAMES,
  ADMIN_UPLOAD_KINDS,
  CURRENCIES,
  GAME_ID_PATTERN,
  MAX_COSMETICS_PER_BATCH,
  MAX_GRANT_DAYS,
  COIN_BAG_STATUSES,
  DELETION_REQUEST_STATUSES,
  MAX_LEVEL,
  MAX_VIP_TIER,
  REPORT_STATUSES,
  REPORT_TARGETS,
  ROOM_STATUSES,
  ROOM_TYPES,
  HOST_TYPES,
  SHORT_ID_PATTERN,
  USER_STATUSES,
  WITHDRAWAL_STATUSES,
  MEDIA_TYPES,
  type AdminUploadKind,
  type DeviceBanSummary,
  type MediaType,
} from '@bigboss/shared';
import type { Ctx } from '../context.js';
import type { LiveRoomDoc, UserDoc } from '../db/schema.js';
import { NoEmailLoginError, WeakPasswordError } from '../infra/firebase.js';
import { requireAuth } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/http.js';
import {
  hasPermission,
  permissionsFor,
  requireAnyAdmin,
  requirePermission as can,
  type Permission,
} from '../middleware/rbac.js';
import {
  currentUser,
  cursorQuery,
  idempotencyKey,
  objectIdString,
  pageQuery,
  parseBody,
  parseParams,
  parsePatch,
  parseQuery,
  toObjectId,
  uidParam,
} from '../lib/http.js';
import { AppError, badRequest, forbidden, notFound } from '../lib/errors.js';
import { addDays } from '../lib/time.js';
import { DEVICE_KEY_PATTERN } from '../lib/device-identity.js';
import { once } from '../lib/idempotency.js';
import { banActorOf } from '../modules/devices/device-ban.service.js';
import { CONFIG_SCHEMAS, type ConfigKey } from '../modules/config/config.service.js';
import { giftInput } from '../modules/gifts/gifts.service.js';
import { levelConfigInput } from '../modules/levels/levels.service.js';
import { cosmeticInput, cosmeticListQuery } from '../modules/store/store.service.js';
import {
  tierPackageGrantInput,
  tierPackageInput,
  tierPackageListQuery,
} from '../modules/vip/tier-packages.service.js';
import { resolveFrame } from '../modules/users/users.presenter.js';
import { agencyInput } from '../modules/agencies/agencies.service.js';
import { announcementInput } from '../modules/notifications/notifications.service.js';
import { bannerInput } from '../modules/banners/banners.service.js';
import {
  gamePatchInput,
  gamesBlockInput,
  gamesSettingsInput,
} from '../modules/games/games.service.js';
import { dayRangeQuery, transactionsQuery } from '../modules/games/games-stats.service.js';
import { rechargePackageInput } from '../modules/wallet/iap.service.js';
import { toLiveRoom } from '../modules/live/live.presenter.js';
import { resolveDeletionInput } from '../modules/users/deletion-requests.service.js';
import { giftBlockInput } from '../modules/users/users.service.js';

const idParams = z.object({ id: objectIdString });
const gameParam = z.object({ gameId: z.string().regex(GAME_ID_PATTERN) });
const dateRange = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() });
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where each admin upload lands and who may make it: the permission that guards the
 * entity the file belongs to, so uploading is never broader than saving.
 */
const ADMIN_UPLOAD_TARGETS: Record<AdminUploadKind, { folder: string; permission: Permission }> = {
  'gift-icon': { folder: 'admin/gifts/icons', permission: 'catalog.manage' },
  'gift-animation': { folder: 'admin/gifts/animations', permission: 'catalog.manage' },
  'tier-badge': { folder: 'admin/tiers/badges', permission: 'catalog.manage' },
  'cosmetic-asset': { folder: 'admin/cosmetics/assets', permission: 'catalog.manage' },
  'cosmetic-preview': { folder: 'admin/cosmetics/previews', permission: 'catalog.manage' },
  'level-icon': { folder: 'admin/levels', permission: 'catalog.manage' },
  'game-icon': { folder: 'admin/games', permission: 'games.manage' },
  'agency-logo': { folder: 'admin/agencies', permission: 'agencies.manage' },
  banner: { folder: 'admin/banners', permission: 'config.manage' },
  announcement: { folder: 'admin/announcements', permission: 'notifications.send' },
};

/** Keys are random UUIDs, so an object never changes and the CDN may cache it forever. */
const IMMUTABLE = 'public, max-age=31536000, immutable';

/** Admin API for the dashboard. Every route is permission-gated; every write is audited. */
export function adminRoutes(ctx: Ctx): Router {
  const r = Router();
  r.use(requireAuth(ctx, { duringMaintenance: true }), requireAnyAdmin());
  const s = ctx.services;
  const audit = (
    req: Request,
    action: string,
    type: string,
    id: string | null,
    payload?: unknown,
  ) => s.audit.record(req, action, { type, id }, payload);
  const oid = (req: Request) => toObjectId(parseParams(req, idParams).id);
  const adminBanInput = z.object({
    reason: z.string().trim().min(3).max(300),
    days: z.number().int().min(1).max(3650).nullable(),
    /** Also block every phone the account used, and walk on from them. */
    banDevices: z.boolean().default(false),
  });
  const previewQuery = z.object({ days: z.coerce.number().int().min(1).max(3650).optional() });
  /**
   * Nobody bans themselves; only super admins (`admins.manage`) ban staff; a device walk needs
   * `devices.ban` too.
   */
  const assertCanBan = async (req: Request, uid: string, banDevices: boolean) => {
    const me = currentUser(req);
    if (uid === me.uid) throw badRequest('You can’t ban your own account');
    const target = await ctx.col.users.findOne(
      { _id: uid, status: { $ne: 'deleted' } },
      { projection: { adminRole: 1 } },
    );
    if (!target) throw notFound('User');
    if (target.adminRole && !hasPermission(me.adminRole, 'admins.manage'))
      throw new AppError(403, 'target_protected', 'Only a super admin can ban a staff account');
    if (banDevices && !hasPermission(me.adminRole, 'devices.ban')) throw forbidden();
  };
  /**
   * A filter box takes a short ID or a uid. A short ID becomes its uid (any account status, so
   * banned users' history still shows); anything else is used as typed.
   */
  const uidOf = async (input: string | undefined): Promise<string | undefined> => {
    const v = input?.trim();
    if (!v) return undefined;
    if (!SHORT_ID_PATTERN.test(v)) return v;
    const user = await ctx.col.users.findOne({ shortId: v }, { projection: { _id: 1 } });
    return user?._id ?? v;
  };

  r.get('/me', (req, res) => {
    const me = currentUser(req);
    res.json({
      uid: me.uid,
      displayName: me.user.displayName,
      avatarUrl: me.user.avatarUrl,
      role: me.adminRole,
      permissions: permissionsFor(me.adminRole),
    });
  });

  /** Presigned direct-to-bucket upload for catalog/engagement media; the client PUTs bytes. */
  r.post('/uploads/presign', async (req, res) => {
    const { kind, contentType, size } = parseBody(
      req,
      z.object({
        kind: z.enum(ADMIN_UPLOAD_KIND_NAMES),
        contentType: z.string().trim().toLowerCase(),
        size: z.number().int().positive(),
      }),
    );
    const target = ADMIN_UPLOAD_TARGETS[kind];
    if (!hasPermission(currentUser(req).adminRole, target.permission)) throw forbidden();
    const spec = ADMIN_UPLOAD_KINDS[kind];
    if (!(spec.types as readonly string[]).includes(contentType))
      throw badRequest(`Unsupported file type for ${kind}`);
    if (size > spec.maxBytes)
      throw badRequest(`File is too large (max ${Math.round(spec.maxBytes / 1024 / 1024)} MB)`);
    res.json(
      await ctx.storage.presignUpload({
        folder: target.folder,
        ownerId: currentUser(req).uid,
        contentType,
        ext: MEDIA_TYPES[contentType as MediaType].ext,
        contentLength: size,
        cacheControl: IMMUTABLE,
      }),
    );
  });

  // ── Dashboard ────────────────────────────────────────────────────────────────
  r.get('/stats/overview', can('dashboard.view'), async (_req, res) => {
    res.json(await s.stats.overview());
  });

  r.get('/stats/series', can('dashboard.view'), async (req, res) => {
    const { days } = parseQuery(
      req,
      z.object({ days: z.coerce.number().int().min(1).max(180).default(30) }),
    );
    res.json({ items: await s.stats.series(days) });
  });

  // ── Users ──────────────────────────────────────────────────────────────────
  /**
   * Resolve one user by short id or uid for pickers (agency owner, add host). Returns only
   * the public brief plus agency ties, so any staff role may use it.
   */
  r.get('/users/lookup', async (req, res) => {
    const { q } = parseQuery(req, z.object({ q: z.string().trim().min(1).max(128) }));
    const user = await s.users.resolve(q);
    const [owned, member] = await Promise.all([
      s.agencies.byOwner(user._id),
      ctx.col.agencyMembers.findOne({ userId: user._id }),
    ]);
    res.json({
      user: (await s.users.briefs([user._id])).get(user._id) ?? null,
      ownsAgencyId: owned ? String(owned._id) : null,
      memberOfAgencyId: member ? String(member.agencyId) : null,
    });
  });

  r.get('/users', can('users.read'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({
        q: z.string().trim().max(100).optional(),
        status: z.enum(USER_STATUSES).optional(),
        agent: z.enum(['true', 'false']).optional(),
        /** Users wearing an unexpired tier package of this tier. */
        tier: z.coerce.number().int().min(1).max(MAX_VIP_TIER).optional(),
        sort: z.enum(['new', 'level', 'diamonds']).default('new'),
      }),
    );
    const filter: Filter<UserDoc> = {};
    if (q.status) filter.status = q.status;
    if (q.agent) filter.isAgent = q.agent === 'true';
    if (q.tier) {
      filter['vip.tier'] = q.tier;
      filter['vip.expiresAt'] = { $gt: ctx.clock.now() };
    }
    if (q.q) {
      const term = q.q.trim();
      filter.$or = [
        { _id: term },
        { shortId: term },
        { displayNameLower: { $regex: `^${escape(term.toLowerCase())}` } },
        { email: term.toLowerCase() },
        { phone: term },
      ];
    }
    const sort = {
      new: { createdAt: -1 },
      level: { 'level.level': -1 },
      diamonds: { 'wallet.diamonds': -1 },
    }[q.sort] as Record<string, 1 | -1>;
    const [items, total] = await Promise.all([
      ctx.col.users
        .find(filter)
        .sort(sort)
        .skip((q.page - 1) * q.pageSize)
        .limit(q.pageSize)
        .toArray(),
      ctx.col.users.countDocuments(filter),
    ]);
    res.json({ items, total, page: q.page, pageSize: q.pageSize });
  });

  r.get('/users/:uid', can('users.read'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const user = await ctx.col.users.findOne({ _id: uid });
    if (!user) throw notFound('User');
    const [devices, agencyMember, progress, liveRoom] = await Promise.all([
      s.deviceViews.devicesOf(uid, []),
      ctx.col.agencyMembers.findOne({ userId: uid }),
      s.levels.progress(user),
      user.liveRoomId ? ctx.col.liveRooms.findOne({ _id: user.liveRoomId }) : null,
    ]);
    res.json({ user, devices, agencyMember, levelProgress: progress, liveRoom });
  });

  r.get('/users/:uid/ledger', can('wallet.read'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const q = parseQuery(
      req,
      z.object({
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        currency: z.enum(CURRENCIES).optional(),
      }),
    );
    const page = await s.wallet.ledger(uid, { ...q, withMeta: true });
    // Name the other side of a gift or commission row instead of leaving a raw uid.
    const otherOf = (m: Record<string, unknown> | null | undefined) => {
      const v = m?.from ?? m?.host;
      return typeof v === 'string' ? v : null;
    };
    const briefs = await s.users.briefs(page.items.flatMap((i) => otherOf(i.meta) ?? []));
    res.json({
      ...page,
      items: page.items.map((i) => {
        const other = otherOf(i.meta);
        return { ...i, counterparty: other ? (briefs.get(other) ?? null) : null };
      }),
    });
  });

  r.patch('/users/:uid', can('users.edit'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const patch = parseBody(
      req,
      z.object({
        displayName: z.string().trim().min(2).max(30).optional(),
        bio: z.string().max(160).optional(),
        avatarUrl: z.url().nullable().optional(),
      }),
    );
    const user = await s.users.updateProfile(uid, patch);
    await audit(req, 'user.edit', 'user', uid, patch);
    res.json({ user });
  });

  /**
   * Ban an account; with `banDevices`, also every phone it used and the accounts on them (a
   * device walk, `devices.ban` too). An `Idempotency-Key` makes a retry return the first result.
   */
  r.post('/users/:uid/ban', can('users.moderate'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const input = parseBody(req, adminBanInput);
    const actor = banActorOf(req);
    await assertCanBan(req, uid, input.banDevices);
    const key = req.header('idempotency-key') ? idempotencyKey(req) : null;
    const until = input.days ? addDays(ctx.clock.now(), input.days) : null;
    let devices: DeviceBanSummary | null = null;
    let replayed = false;
    if (input.banDevices) {
      devices = await s.deviceBans.banUserWithDevices(
        actor,
        uid,
        { reason: input.reason, until },
        key ? `admin_ban:${uid}:${key}` : null,
      );
      replayed = devices.replayed;
    } else if (key) {
      replayed = (
        await once(ctx, 'admin_ban', currentUser(req).uid, `${uid}:${key}`, async () => {
          await s.users.ban(uid, { reason: input.reason, until, by: currentUser(req).uid });
          return true;
        })
      ).replayed;
    } else await s.users.ban(uid, { reason: input.reason, until, by: currentUser(req).uid });
    if (!replayed)
      await audit(req, 'user.ban', 'user', uid, {
        reason: input.reason,
        days: input.days,
        ...(devices
          ? {
              banDevices: true,
              cascadeId: devices.cascadeId,
              accountsBanned: devices.accountsBanned,
              devicesBanned: devices.devicesBanned,
            }
          : {}),
      });
    res.json({ until: until?.toISOString() ?? null, devices, replayed });
  });

  /** What ban-with-devices would do: the same walk, writing nothing. */
  r.get('/users/:uid/device-ban-preview', can('users.moderate'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { days } = parseQuery(req, previewQuery);
    await assertCanBan(req, uid, true);
    const until = days ? addDays(ctx.clock.now(), days) : null;
    res.json(await s.deviceBans.preview(banActorOf(req), { kind: 'user', id: uid }, until));
  });

  r.post('/users/:uid/unban', can('users.moderate'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    await s.deviceBans.assertMayLift(banActorOf(req), [uid]);
    await s.users.unban(uid, { by: currentUser(req).uid, reason: 'Unbanned by staff' });
    await audit(req, 'user.unban', 'user', uid);
    res.status(204).end();
  });

  r.get('/users/:uid/devices', can('users.read'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    res.json({ items: await s.deviceViews.devicesOf(uid, []) });
  });

  r.post('/users/:uid/short-id', can('users.edit'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { shortId } = parseBody(req, z.object({ shortId: z.string().trim() }));
    await s.users.setShortId(uid, shortId);
    await audit(req, 'user.short_id', 'user', uid, { shortId });
    res.status(204).end();
  });

  r.post('/users/:uid/recharge', can('wallet.adjust'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { diamonds, note } = parseBody(
      req,
      z.object({
        diamonds: z.number().int().positive().max(1_000_000_000),
        note: z.string().trim().max(300).default(''),
      }),
    );
    const result = await s.wallet.recharge({
      uid,
      diamonds,
      source: 'admin',
      adminId: currentUser(req).uid,
      note,
      idempotencyKey: `admin:${currentUser(req).uid}:${idempotencyKey(req)}`,
    });
    if (!result.replayed) await audit(req, 'wallet.recharge', 'user', uid, { diamonds, note });
    res.json({ rechargeId: String(result.recharge._id), replayed: result.replayed });
  });

  r.post('/users/:uid/wallet/adjust', can('wallet.adjust'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const input = parseBody(
      req,
      z.object({
        currency: z.enum(CURRENCIES),
        delta: z.number().int(),
        note: z.string().trim().min(3).max(300),
      }),
    );
    const balance = await s.wallet.adjust({ uid, ...input, adminId: currentUser(req).uid });
    await audit(req, 'wallet.adjust', 'user', uid, input);
    res.json({ balance });
  });

  // ── Platform moderators (app users who moderate from the app) ─────────────────
  r.get('/platform-moderators', can('users.read'), async (req, res) => {
    const q = parseQuery(req, cursorQuery);
    res.json(await s.platformModerators.list(q.cursor, q.limit));
  });

  r.post('/platform-moderators', can('moderators.manage'), async (req, res) => {
    const { user } = parseBody(req, z.object({ user: z.string().trim().min(1).max(128) }));
    const target = await s.users.resolve(user);
    if (await s.platformModerators.setFlag(target._id, true, currentUser(req).uid))
      await audit(req, 'user.platform_moderator', 'user', target._id, { enabled: true });
    res.status(204).end();
  });

  r.post('/users/:uid/platform-moderator', can('moderators.manage'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { enabled } = parseBody(req, z.object({ enabled: z.boolean() }));
    if (await s.platformModerators.setFlag(uid, enabled, currentUser(req).uid))
      await audit(req, 'user.platform_moderator', 'user', uid, { enabled });
    res.status(204).end();
  });

  r.post('/users/:uid/agent', can('agents.manage'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { isAgent } = parseBody(req, z.object({ isAgent: z.boolean() }));
    await s.wallet.setAgent(uid, isAgent);
    await audit(req, 'user.agent', 'user', uid, { isAgent });
    res.status(204).end();
  });

  // ── User tier packages (VIP / VVIP / Crown / King) ────────────────────────────
  r.get('/users/:uid/tier-packages', can('users.read'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    res.json({ items: await s.tierPackages.mine(uid) });
  });

  r.post('/users/:uid/tier-packages', can('users.edit'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { packageId, days } = parseBody(req, tierPackageGrantInput);
    const result = await s.tierPackages.grant(
      uid,
      toObjectId(packageId),
      days,
      currentUser(req).uid,
      idempotencyKey(req),
    );
    if (!result.replayed) await audit(req, 'user.tier_package.grant', 'user', uid, result);
    res.json(result);
  });

  r.delete('/users/:uid/tier-packages', can('users.edit'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { packageIds } = await s.tierPackages.revokeAll(uid);
    if (packageIds.length) {
      await audit(req, 'user.tier_package.revoke_all', 'user', uid, { packageIds });
    }
    res.json({ removed: packageIds.length });
  });

  r.delete('/users/:uid/tier-packages/:packageId', can('users.edit'), async (req, res) => {
    const { uid, packageId } = parseParams(req, uidParam.extend({ packageId: objectIdString }));
    await s.tierPackages.revoke(uid, toObjectId(packageId));
    await audit(req, 'user.tier_package.revoke', 'user', uid, { packageId });
    res.status(204).end();
  });

  // ── User decorations (frames, entrance effects, …) ──────────────────────────────
  r.get('/users/:uid/cosmetics', can('users.read'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const user = await ctx.col.users.findOne({ _id: uid }, { projection: { vip: 1, equipped: 1 } });
    if (!user) throw notFound('User');
    res.json({
      items: await s.store.wardrobe(uid, { allTypes: true }),
      frame: resolveFrame(user, ctx.clock.now()),
    });
  });

  r.post('/users/:uid/cosmetics', can('users.edit'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { cosmeticId, days } = parseBody(
      req,
      z.object({
        cosmeticId: objectIdString,
        days: z.number().int().min(1).max(MAX_GRANT_DAYS).optional(),
      }),
    );
    const result = await s.store.grantCosmetic(
      uid,
      toObjectId(cosmeticId),
      days,
      currentUser(req).uid,
      idempotencyKey(req),
    );
    if (!result.replayed) await audit(req, 'user.cosmetic.grant', 'user', uid, result);
    res.json(result);
  });

  r.delete('/users/:uid/cosmetics/:cosmeticId', can('users.edit'), async (req, res) => {
    const { uid, cosmeticId } = parseParams(req, uidParam.extend({ cosmeticId: objectIdString }));
    await s.store.revokeCosmetic(uid, toObjectId(cosmeticId));
    await audit(req, 'user.cosmetic.revoke', 'user', uid, { cosmeticId });
    res.status(204).end();
  });

  r.post('/users/:uid/level/recalculate', can('users.edit'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    res.json(await s.levels.recalculate(uid));
  });

  // ── Admin team (superadmin only) ─────────────────────────────────────────────────
  r.get('/admins', can('admins.manage'), async (_req, res) => {
    res.json({
      items: await ctx.col.users
        .find({ adminRole: { $type: 'string' } })
        .project({
          displayName: 1,
          shortId: 1,
          email: 1,
          adminRole: 1,
          avatarUrl: 1,
          lastSeenAt: 1,
        })
        .toArray(),
    });
  });

  r.post('/admins', can('admins.manage'), async (req, res) => {
    const { uid, role } = parseBody(
      req,
      z.object({ uid: z.string().min(1).max(128), role: z.enum(ADMIN_ROLES).nullable() }),
    );
    if (uid === currentUser(req).uid) throw badRequest('You cannot change your own role');
    await s.users.get(uid);
    await ctx.auth.setAdminRole(uid, role);
    await ctx.col.users.updateOne({ _id: uid }, { $set: { adminRole: role } });
    await audit(req, 'admin.role', 'user', uid, { role });
    res.status(204).end();
  });

  // Sets another admin's dashboard password and signs them out everywhere. Your own password
  // is changed in the dashboard with the current one (Firebase re-authentication).
  r.post('/admins/:uid/password', can('admins.manage'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { password } = parseBody(
      req,
      z.object({
        password: z.string().min(ADMIN_PASSWORD_MIN_LENGTH).max(ADMIN_PASSWORD_MAX_LENGTH),
      }),
    );
    if (uid === currentUser(req).uid) {
      throw badRequest('Change your own password from your profile menu');
    }
    // Only admin accounts: this must never become a way to take over an app user.
    const target = await ctx.col.users.findOne(
      { _id: uid, adminRole: { $type: 'string' } },
      { projection: { _id: 1 } },
    );
    if (!target) throw notFound('Admin');
    try {
      await ctx.auth.setPassword(uid, password);
    } catch (err) {
      if (err instanceof NoEmailLoginError) {
        throw new AppError(400, 'no_email_login', 'This admin has no email sign-in');
      }
      if (err instanceof WeakPasswordError) {
        throw new AppError(400, 'weak_password', err.message);
      }
      throw err;
    }
    // No payload: the password is never written anywhere.
    await audit(req, 'admin.password_reset', 'user', uid);
    res.status(204).end();
  });

  // ── Live ───────────────────────────────────────────────────────────────────
  r.get('/live', can('live.read'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.merge(dateRange).extend({
        status: z.enum(ROOM_STATUSES).default('live'),
        type: z.enum(ROOM_TYPES).optional(),
        hostId: z.string().optional(),
      }),
    );
    const filter: Filter<LiveRoomDoc> = { status: q.status };
    if (q.type) filter.type = q.type;
    const hostId = await uidOf(q.hostId);
    if (hostId) filter.hostId = hostId;
    if (q.from || q.to)
      filter.startedAt = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lt: q.to } : {}) };
    const [rooms, total] = await Promise.all([
      ctx.col.liveRooms
        .find(filter)
        .sort(q.status === 'live' ? { viewerCount: -1 } : { startedAt: -1 })
        .skip((q.page - 1) * q.pageSize)
        .limit(q.pageSize)
        .toArray(),
      ctx.col.liveRooms.countDocuments(filter),
    ]);
    const briefs = await s.users.briefs(rooms.map((x) => x.hostId));
    res.json({
      items: rooms.map((x) => ({
        ...toLiveRoom(x, briefs.get(x.hostId)),
        endReason: x.endReason,
        endedBy: x.endedBy,
        giftCount: x.giftCount,
        // Absent on rooms from before these counters existed: null, not 0.
        totalJoins: x.totalJoins ?? null,
        uniqueViewers: x.uniqueViewers ?? null,
        chatMessages: x.chatMessages ?? null,
        reactions: x.reactions ?? null,
        durationSec: Math.round(
          ((x.endedAt ?? ctx.clock.now()).getTime() - x.startedAt.getTime()) / 1000,
        ),
      })),
      total,
      page: q.page,
      pageSize: q.pageSize,
    });
  });

  r.get('/live/:id', can('live.read'), async (req, res) => {
    const id = oid(req);
    const [room, viewers, pk] = await Promise.all([
      s.live.detail(id),
      s.live.viewers(id, 200),
      s.pk.forRoom(id),
    ]);
    res.json({ room, viewers, pk });
  });

  /** The post-live summary of an ended room (409 `live_running` while it is live). */
  r.get('/live/:id/summary', can('live.read'), async (req, res) => {
    const me = currentUser(req);
    res.json({ summary: await s.liveSummary.summary(oid(req), { uid: me.uid, canReadAll: true }) });
  });

  r.post('/live/:id/end', can('live.moderate'), async (req, res) => {
    const id = oid(req);
    const ended = await s.live.end(id, 'admin', currentUser(req).uid);
    if (!ended) throw badRequest('Room is not live');
    await audit(req, 'live.end', 'room', String(id));
    res.status(204).end();
  });

  r.get('/pk', can('live.read'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({
        status: z
          .enum(['pending', 'active', 'ended', 'rejected', 'cancelled', 'expired'])
          .optional(),
        uid: z.string().optional(),
      }),
    );
    res.json(await s.pk.list(q, q.page, q.pageSize));
  });

  r.post('/pk/:id/end', can('live.moderate'), async (req, res) => {
    await s.pk.end(oid(req), 'admin');
    await audit(req, 'pk.end', 'pk', parseParams(req, idParams).id);
    res.status(204).end();
  });

  // ── Coin bags ─────────────────────────────────────────────────────────────────
  r.get('/coin-bags', can('coinBags.read'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({
        status: z.enum(COIN_BAG_STATUSES).optional(),
        uid: z.string().trim().optional(),
      }),
    );
    res.json(
      await s.coinBags.adminList(
        { status: q.status, uid: await uidOf(q.uid || undefined) },
        q.page,
        q.pageSize,
      ),
    );
  });

  r.get('/coin-bags/:id/grabs', can('coinBags.read'), async (req, res) => {
    res.json(await s.coinBags.adminGrabs(oid(req)));
  });

  r.post('/coin-bags/:id/cancel', can('coinBags.manage'), async (req, res) => {
    const { reason } = parseBody(req, z.object({ reason: z.string().trim().min(3).max(200) }));
    const bag = await s.coinBags.cancel(oid(req), currentUser(req).uid, reason);
    await audit(req, 'coin_bag.cancel', 'coin_bag', String(bag._id), {
      reason,
      releaserId: bag.releaserId,
      refunded: bag.refundedAmount,
    });
    res.json({ status: bag.status, refunded: bag.refundedAmount });
  });

  // ── Gifts & economy catalog ─────────────────────────────────────────────────────
  r.get('/gifts', can('catalog.manage'), async (_req, res) => {
    res.json({ items: await s.gifts.listAll() });
  });

  r.post('/gifts', can('catalog.manage'), async (req, res) => {
    const gift = await s.gifts.create(parseBody(req, giftInput));
    await audit(req, 'gift.create', 'gift', gift.id, gift);
    res.status(201).json({ gift });
  });

  r.patch('/gifts/:id', can('catalog.manage'), async (req, res) => {
    const patch = parsePatch(req, giftInput);
    const gift = await s.gifts.update(oid(req), patch);
    await audit(req, 'gift.update', 'gift', gift.id, patch);
    res.json({ gift });
  });

  r.get('/gift-transactions', can('wallet.read'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.merge(dateRange).extend({
        senderId: z.string().optional(),
        receiverId: z.string().optional(),
        roomId: objectIdString.optional(),
      }),
    );
    const [senderId, receiverId] = await Promise.all([uidOf(q.senderId), uidOf(q.receiverId)]);
    res.json(
      await s.gifts.history(
        { ...q, senderId, receiverId, roomId: q.roomId ? toObjectId(q.roomId) : undefined },
        q.page,
        q.pageSize,
      ),
    );
  });

  r.get('/recharges', can('wallet.read'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.merge(dateRange).extend({
        uid: z.string().optional(),
        agentId: z.string().optional(),
        source: z.enum(['agent', 'admin', 'iap']).optional(),
      }),
    );
    res.json(await s.wallet.listRecharges(q, q.page, q.pageSize));
  });

  r.get('/recharge-packages', can('catalog.manage'), async (_req, res) => {
    res.json({ items: await s.iap.packages(true) });
  });

  r.post('/recharge-packages', can('catalog.manage'), async (req, res) => {
    const pkg = await s.iap.upsertPackage(null, parseBody(req, rechargePackageInput));
    await audit(req, 'recharge_package.create', 'recharge_package', String(pkg._id), pkg);
    res.status(201).json({ package: pkg });
  });

  r.put('/recharge-packages/:id', can('catalog.manage'), async (req, res) => {
    const pkg = await s.iap.upsertPackage(oid(req), parseBody(req, rechargePackageInput));
    await audit(req, 'recharge_package.update', 'recharge_package', String(pkg._id), pkg);
    res.json({ package: pkg });
  });

  r.get('/levels', can('catalog.manage'), async (_req, res) => {
    res.json({ items: await s.levels.configs() });
  });

  r.put('/levels', can('catalog.manage'), async (req, res) => {
    const { items } = parseBody(req, z.object({ items: z.array(levelConfigInput).max(MAX_LEVEL) }));
    const saved = await s.levels.replaceAll(items);
    await audit(req, 'levels.replace', 'levels', null, { count: saved.length });
    res.json({ items: saved, relevelRecommended: true });
  });

  r.post('/levels/relevel', can('catalog.manage'), async (req, res) => {
    const result = await s.levels.relevelAll();
    await audit(req, 'levels.relevel', 'levels', null, result);
    res.json(result);
  });

  // ── Tier packages catalog ───────────────────────────────────────────────────
  r.get('/tier-packages', can('catalog.manage'), async (req, res) => {
    const q = parseQuery(req, pageQuery.merge(tierPackageListQuery));
    res.json(await s.tierPackages.adminList(q, q.page, q.pageSize));
  });

  r.post('/tier-packages', can('catalog.manage'), async (req, res) => {
    const item = await s.tierPackages.create(parseBody(req, tierPackageInput));
    await audit(req, 'tier_package.create', 'tier_package', item.id, item);
    res.status(201).json({ item });
  });

  r.patch('/tier-packages/:id', can('catalog.manage'), async (req, res) => {
    const patch = parsePatch(req, tierPackageInput);
    const item = await s.tierPackages.update(oid(req), patch);
    await audit(req, 'tier_package.update', 'tier_package', item.id, patch);
    res.json({ item });
  });

  r.delete('/tier-packages/:id', can('catalog.manage'), async (req, res) => {
    const id = oid(req);
    await s.tierPackages.remove(id);
    await audit(req, 'tier_package.delete', 'tier_package', String(id));
    res.status(204).end();
  });

  r.get('/cosmetics', can('catalog.manage'), async (req, res) => {
    const q = parseQuery(req, pageQuery.merge(cosmeticListQuery));
    res.json(await s.store.adminCosmetics(q, q.page, q.pageSize));
  });

  r.post('/cosmetics', can('catalog.manage'), async (req, res) => {
    const item = await s.store.createCosmetic(parseBody(req, cosmeticInput));
    await audit(req, 'cosmetic.create', 'cosmetic', item.id, item);
    res.status(201).json({ item });
  });

  /** Bulk upload: many decorations in one request, all or nothing. */
  r.post('/cosmetics/bulk', can('catalog.manage'), async (req, res) => {
    const { items: inputs } = parseBody(
      req,
      z.object({ items: z.array(cosmeticInput).min(1).max(MAX_COSMETICS_PER_BATCH) }),
    );
    const items = await s.store.createCosmetics(inputs);
    await audit(req, 'cosmetic.bulk_create', 'cosmetic', null, {
      count: items.length,
      ids: items.map((i) => i.id),
    });
    res.status(201).json({ items });
  });

  r.patch('/cosmetics/:id', can('catalog.manage'), async (req, res) => {
    const patch = parsePatch(req, cosmeticInput);
    const item = await s.store.updateCosmetic(oid(req), patch);
    await audit(req, 'cosmetic.update', 'cosmetic', item.id, patch);
    res.json({ item });
  });

  r.delete('/cosmetics/:id', can('catalog.manage'), async (req, res) => {
    const id = oid(req);
    await s.store.deleteCosmetic(id);
    await audit(req, 'cosmetic.delete', 'cosmetic', String(id));
    res.status(204).end();
  });

  // ── Agencies ────────────────────────────────────────────────────────────────
  r.get('/agencies', can('agencies.manage'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({
        q: z.string().max(40).optional(),
        status: z.enum(['active', 'suspended']).optional(),
      }),
    );
    const result = await s.agencies.list(q, q.page, q.pageSize);
    const owners = await s.users.briefs(result.items.map((a) => a.ownerId));
    res.json({
      ...result,
      items: result.items.map((a) => ({ ...a, owner: owners.get(a.ownerId) ?? null })),
    });
  });

  r.post('/agencies', can('agencies.manage'), async (req, res) => {
    const agency = await s.agencies.create(parseBody(req, agencyInput), currentUser(req).uid);
    await audit(req, 'agency.create', 'agency', String(agency._id), agency);
    res.status(201).json({ agency });
  });

  r.patch('/agencies/:id', can('agencies.manage'), async (req, res) => {
    const patch = parsePatch(
      req,
      agencyInput.omit({ owner: true }).extend({ status: z.enum(['active', 'suspended']) }),
    );
    const agency = await s.agencies.update(oid(req), patch, currentUser(req).uid);
    await audit(req, 'agency.update', 'agency', String(agency._id), patch);
    res.json({ agency });
  });

  r.get('/agencies/:id', can('agencies.manage'), async (req, res) => {
    const id = oid(req);
    const { periodKey } = parseQuery(
      req,
      z.object({
        periodKey: z
          .string()
          .regex(/^\d{4}-\d{2}$/)
          .optional(),
      }),
    );
    const [agency, members, history, rank] = await Promise.all([
      s.agencies.get(id),
      s.agencies.members(id),
      s.agencies.history(id, periodKey),
      s.agencies.rankOf(id),
    ]);
    res.json({
      agency,
      owner: (await s.users.briefs([agency.ownerId])).get(agency.ownerId) ?? null,
      members,
      history,
      rank,
      currentPeriod: s.agencies.currentPeriodKey(),
    });
  });

  r.get('/agencies/:id/audit', can('agencies.manage'), async (req, res) => {
    res.json(await s.agencies.auditLog(oid(req), parseQuery(req, cursorQuery)));
  });

  r.post('/agencies/:id/members', can('agencies.manage'), async (req, res) => {
    // `user` is a short id or uid; `userId` is accepted from older dashboard builds.
    const body = parseBody(
      req,
      z
        .object({
          user: z.string().trim().min(1).max(128).optional(),
          userId: z.string().trim().min(1).max(128).optional(),
          hostType: z.enum(HOST_TYPES).nullish(),
        })
        .refine((b) => b.user ?? b.userId, 'user is required'),
    );
    const uid = await s.agencies.addMember(
      oid(req),
      (body.user ?? body.userId)!,
      currentUser(req).uid,
      body.hostType ?? null,
    );
    await audit(req, 'agency.add_member', 'agency', parseParams(req, idParams).id, {
      userId: uid,
      hostType: body.hostType ?? null,
    });
    res.status(204).end();
  });

  r.delete('/agencies/:id/members/:uid', can('agencies.manage'), async (req, res) => {
    const { id, uid } = parseParams(req, idParams.extend({ uid: z.string().min(1).max(128) }));
    const member = await ctx.col.agencyMembers.findOne({ userId: uid });
    if (!member || String(member.agencyId) !== id) throw notFound('Member');
    await s.agencies.removeMember(uid, currentUser(req).uid);
    await audit(req, 'agency.remove_member', 'agency', id, { uid });
    res.status(204).end();
  });

  /** Video or audio host: sets the withdrawal rate. Staff only (hosts pick it when joining). */
  r.put('/agencies/:id/members/:uid/host-type', can('agencies.manage'), async (req, res) => {
    const { id, uid } = parseParams(req, idParams.extend({ uid: z.string().min(1).max(128) }));
    const { hostType } = parseBody(req, z.object({ hostType: z.enum(HOST_TYPES) }));
    const member = await ctx.col.agencyMembers.findOne({ userId: uid });
    if (!member || String(member.agencyId) !== id) throw notFound('Member');
    await s.agencies.setHostType(currentUser(req).uid, uid, hostType);
    await audit(req, 'agency.member_host_type', 'agency', id, { uid, hostType });
    res.status(204).end();
  });

  r.post('/agencies/:id/members/:uid/unlock', can('agencies.manage'), async (req, res) => {
    const { id, uid } = parseParams(req, idParams.extend({ uid: z.string().min(1).max(128) }));
    const member = await ctx.col.agencyMembers.findOne({ userId: uid });
    if (!member || String(member.agencyId) !== id) throw notFound('Member');
    await s.agencies.unlock(currentUser(req).uid, uid);
    await audit(req, 'agency.unlock_member', 'agency', id, { uid });
    res.status(204).end();
  });

  r.post('/agencies/monthly-reset', can('agencies.manage'), async (req, res) => {
    const result = await s.agencies.monthlyReset();
    await audit(req, 'agency.monthly_reset', 'agency', null, result);
    res.json(result);
  });

  // ── Withdrawals ───────────────────────────────────────────────────────────────
  r.get('/withdrawals', can('withdrawals.read'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({
        status: z.enum(WITHDRAWAL_STATUSES).optional(),
        uid: z.string().optional(),
      }),
    );
    res.json(await s.withdrawals.list(q, q.page, q.pageSize));
  });

  r.post('/withdrawals/:id/review', can('withdrawals.review'), async (req, res) => {
    const { action, note } = parseBody(
      req,
      z.object({
        action: z.enum(['approve', 'reject', 'mark_paid']),
        note: z.string().trim().max(300).nullable().default(null),
      }),
    );
    const w = await s.withdrawals.review(oid(req), currentUser(req).uid, action, note);
    await audit(req, `withdrawal.${action}`, 'withdrawal', String(w._id), { note });
    res.json({ withdrawal: w });
  });

  // ── Moderation ───────────────────────────────────────────────────────────────
  r.get('/reports', can('reports.read'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({
        status: z.enum(REPORT_STATUSES).optional(),
        targetType: z.enum(REPORT_TARGETS).optional(),
      }),
    );
    const [result, urgentOpen] = await Promise.all([
      s.moderation.listReports(q, q.page, q.pageSize),
      s.moderation.urgentOpenCount(),
    ]);
    const briefs = await s.users.briefs(
      result.items.flatMap((x) => [
        x.reporterId,
        ...(x.targetType === 'user' ? [x.targetId] : []),
        ...(x.snapshot?.authorId ? [x.snapshot.authorId] : []),
      ]),
    );
    res.json({
      ...result,
      // Open child-safety reports, whatever the filter: the page shows a banner.
      urgentOpen,
      items: result.items.map((x) => ({
        ...x,
        priority: x.priority ?? 'normal',
        author: x.snapshot?.authorId ? (briefs.get(x.snapshot.authorId) ?? null) : null,
        ...x,
        reporter: briefs.get(x.reporterId) ?? null,
        targetUser: x.targetType === 'user' ? (briefs.get(x.targetId) ?? null) : null,
      })),
    });
  });

  r.post('/reports/:id/resolve', can('reports.resolve'), async (req, res) => {
    const input = parseBody(
      req,
      z.object({
        status: z.enum(['resolved', 'dismissed']),
        action: z.string().trim().min(1).max(60),
        note: z.string().trim().max(500).nullable().default(null),
      }),
    );
    const report = await s.moderation.resolveReport(oid(req), {
      ...input,
      by: currentUser(req).uid,
    });
    await audit(req, 'report.resolve', 'report', String(report._id), input);
    res.json({ report });
  });

  // ── Web account-deletion requests (Play's deletion URL) ─────────────────────────
  r.get('/deletion-requests', can('accounts.delete'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({ status: z.enum(DELETION_REQUEST_STATUSES).optional() }),
    );
    const result = await s.deletionRequests.list(q, q.page, q.pageSize);
    const briefs = await s.users.briefs(
      result.items.flatMap((x) => (x.resolvedUid ? [x.resolvedUid] : [])),
    );
    res.json({
      ...result,
      items: result.items.map((x) => ({
        ...x,
        resolvedUser: x.resolvedUid ? (briefs.get(x.resolvedUid) ?? null) : null,
      })),
    });
  });

  r.post('/deletion-requests/:id/resolve', can('accounts.delete'), async (req, res) => {
    const input = parseBody(req, resolveDeletionInput);
    const done = await s.deletionRequests.resolve(oid(req), currentUser(req).uid, input);
    await audit(req, `account.deletion_${input.action}`, 'deletion_request', String(done._id), {
      uid: done.resolvedUid,
      note: input.note,
    });
    res.json({ request: done });
  });

  r.get('/feed', can('feed.moderate'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({
        status: z.enum(['active', 'hidden', 'removed']).optional(),
        authorId: z.string().optional(),
      }),
    );
    res.json(await s.feed.adminList(q, q.page, q.pageSize));
  });

  r.post('/feed/:id/status', can('feed.moderate'), async (req, res) => {
    const { status } = parseBody(
      req,
      z.object({ status: z.enum(['active', 'hidden', 'removed']) }),
    );
    await s.feed.setStatus(oid(req), status);
    await audit(req, 'feed.status', 'post', parseParams(req, idParams).id, { status });
    res.status(204).end();
  });

  // ── Devices and device walks ───────────────────────────────────────────────────
  const deviceParams = z.object({ deviceKey: z.string().regex(DEVICE_KEY_PATTERN) });
  // Blocks and resumes walk the device graph: their own limit per staff member.
  const walkLimiter = createRateLimiter(ctx.redis, {
    windowMs: 3_600_000,
    limit: 30,
    prefix: 'device-walk',
    byUser: true,
  });

  r.get('/devices', can('devices.ban'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({
        q: z.string().trim().max(80).optional(),
        status: z.enum(['blocked', 'all']).default('blocked'),
      }),
    );
    res.json(await s.deviceViews.list(q));
  });

  r.get('/devices/:deviceKey', can('devices.ban'), async (req, res) => {
    res.json(await s.deviceViews.detail(parseParams(req, deviceParams).deviceKey));
  });

  r.get('/devices/:deviceKey/ban-preview', can('devices.ban'), async (req, res) => {
    const { deviceKey } = parseParams(req, deviceParams);
    const { days } = parseQuery(req, previewQuery);
    const actor = banActorOf(req);
    await s.deviceBans.assertDeviceBannable(actor, deviceKey);
    const until = days ? addDays(ctx.clock.now(), days) : null;
    res.json(await s.deviceBans.preview(actor, { kind: 'device', id: deviceKey }, until));
  });

  /** Block a device and walk from it: the accounts on it, their other phones, and so on. */
  r.post('/devices/:deviceKey/ban', can('devices.ban'), walkLimiter, async (req, res) => {
    const { deviceKey } = parseParams(req, deviceParams);
    const input = parseBody(
      req,
      z.object({ reason: adminBanInput.shape.reason, days: adminBanInput.shape.days }),
    );
    const actor = banActorOf(req);
    await s.deviceBans.assertDeviceBannable(actor, deviceKey);
    const key = req.header('idempotency-key') ? idempotencyKey(req) : null;
    const result = await s.deviceBans.banDevice(
      actor,
      deviceKey,
      { reason: input.reason, until: input.days ? addDays(ctx.clock.now(), input.days) : null },
      key ? `admin_device_ban:${deviceKey}:${key}` : null,
    );
    if (!result.replayed)
      await audit(req, 'device.ban', 'device', deviceKey, {
        reason: input.reason,
        days: input.days,
        cascadeId: result.cascadeId,
        accountsBanned: result.accountsBanned,
        devicesBanned: result.devicesBanned,
      });
    res.json(result);
  });

  /** Lift one device block. The accounts on it stay as they are. Audited by the service. */
  r.post('/devices/:deviceKey/unban', can('devices.ban'), async (req, res) => {
    const { deviceKey } = parseParams(req, deviceParams);
    const { reason } = parseBody(req, z.object({ reason: z.string().trim().min(3).max(300) }));
    res.json(await s.deviceBans.unblockDevice(banActorOf(req), deviceKey, reason));
  });

  r.get('/device-cascades', can('devices.ban'), async (req, res) => {
    const q = parseQuery(
      req,
      cursorQuery.extend({
        status: z
          .enum(['running', 'queued', 'completed', 'truncated', 'flagged_for_review', 'reverted'])
          .optional(),
      }),
    );
    res.json(await s.deviceViews.cascades(q));
  });

  const cascadeParams = z.object({ id: z.string().regex(/^csc_[0-9a-f-]{36}$/) });

  r.get('/device-cascades/:id', can('devices.ban'), async (req, res) => {
    res.json(await s.deviceViews.cascade(parseParams(req, cascadeParams).id));
  });

  /** Go on with a walk that stopped at a limit (fresh limits, the walk's own rules). */
  r.post('/device-cascades/:id/resume', can('devices.ban'), walkLimiter, async (req, res) => {
    const { id } = parseParams(req, cascadeParams);
    res.json(await s.deviceBans.resume(banActorOf(req), id));
  });

  /** Unban what the walk banned (if still its ban) and lift its device blocks. */
  r.post(
    '/device-cascades/:id/revert',
    can('devices.ban'),
    can('users.moderate'),
    async (req, res) => {
      const { id } = parseParams(req, cascadeParams);
      const { reason } = parseBody(req, z.object({ reason: z.string().trim().min(3).max(300) }));
      res.json(await s.deviceBans.revert(banActorOf(req), id, reason));
    },
  );

  // ── Notifications & banners ────────────────────────────────────────────────────
  r.get('/announcements', can('notifications.send'), async (req, res) => {
    const q = parseQuery(req, pageQuery);
    res.json(await s.notifications.announcements(q.page, q.pageSize));
  });

  r.post('/announcements', can('notifications.send'), async (req, res) => {
    const ann = await s.notifications.createAnnouncement(
      currentUser(req).uid,
      parseBody(req, announcementInput),
    );
    await audit(req, 'announcement.create', 'announcement', String(ann._id), {
      title: ann.title,
      audience: ann.audience,
    });
    res.status(202).json({ announcement: ann });
  });

  r.get('/banners', can('config.manage'), async (_req, res) => {
    res.json({ items: await s.banners.all() });
  });

  r.post('/banners', can('config.manage'), async (req, res) => {
    const banner = await s.banners.upsert(null, parseBody(req, bannerInput));
    await audit(req, 'banner.create', 'banner', String(banner._id), banner);
    res.status(201).json({ banner });
  });

  r.put('/banners/:id', can('config.manage'), async (req, res) => {
    const banner = await s.banners.upsert(oid(req), parseBody(req, bannerInput));
    await audit(req, 'banner.update', 'banner', String(banner._id), banner);
    res.json({ banner });
  });

  r.delete('/banners/:id', can('config.manage'), async (req, res) => {
    await s.banners.remove(oid(req));
    await audit(req, 'banner.delete', 'banner', parseParams(req, idParams).id);
    res.status(204).end();
  });

  // ── Games (AsadSoft) ──────────────────────────────────────────────────────
  r.get('/games', can('games.read'), async (_req, res) => {
    const [items, settings, integration] = await Promise.all([
      s.games.catalog(),
      s.games.settings(),
      s.games.integration(),
    ]);
    res.json({ items, settings, integration });
  });

  r.post('/games/sync', can('games.manage'), async (req, res) => {
    const result = await s.games.syncCatalog(currentUser(req).uid);
    await audit(req, 'game.sync', 'game', null, result);
    res.json({ ...result, items: await s.games.catalog() });
  });

  /** The master switch and global rules. Turning games off ends every open session. */
  r.put('/games/settings', can('games.manage'), async (req, res) => {
    const input = parseBody(req, gamesSettingsInput);
    const settings = await s.games.updateSettings(input, currentUser(req).uid);
    await audit(req, 'game.settings', 'game', null, input);
    res.json({ settings });
  });

  r.patch('/games/:gameId', can('games.manage'), async (req, res) => {
    const { gameId } = parseParams(req, gameParam);
    const patch = parsePatch(req, gamePatchInput);
    const game = await s.games.update(gameId, patch, currentUser(req).uid);
    await audit(req, 'game.update', 'game', gameId, patch);
    res.json({ game });
  });

  r.get('/games/stats/overview', can('games.read'), async (req, res) => {
    const q = parseQuery(req, dayRangeQuery.partial());
    res.json(await s.gamesStats.overview(q.from && q.to ? { from: q.from, to: q.to } : undefined));
  });

  r.get('/games/stats/daily', can('games.read'), async (req, res) => {
    const { from, to } = parseQuery(req, dayRangeQuery);
    res.json({ items: await s.gamesStats.daily(from, to) });
  });

  r.get('/games/stats/by-game', can('games.read'), async (req, res) => {
    const { from, to } = parseQuery(req, dayRangeQuery);
    res.json({ items: await s.gamesStats.byGame(from, to) });
  });

  r.get('/games/stats/top-players', can('games.read'), async (req, res) => {
    const { from, to, side, limit } = parseQuery(
      req,
      dayRangeQuery.extend({
        side: z.enum(['winners', 'losers']).default('winners'),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      }),
    );
    res.json({ items: await s.gamesStats.topPlayers(from, to, side, limit) });
  });

  r.get('/games/transactions', can('games.read'), async (req, res) => {
    res.json(await s.gamesStats.transactions(parseQuery(req, transactionsQuery)));
  });

  r.get('/games/blocked', can('games.read'), async (req, res) => {
    res.json(await s.games.blocked(parseQuery(req, cursorQuery)));
  });

  /** A player's games figures; `:uid` also takes a short id. Also for staff who can block. */
  r.get('/games/players/:uid', async (req, res) => {
    const role = currentUser(req).adminRole;
    if (!hasPermission(role, 'games.read') && !hasPermission(role, 'games.block'))
      throw forbidden();
    const { uid } = z.object({ uid: z.string().trim().min(1).max(128) }).parse(req.params);
    res.json(await s.gamesStats.player(uid));
  });

  r.post('/users/:uid/games-block', can('games.block'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { reason } = parseBody(req, gamesBlockInput);
    const block = await s.games.block(uid, reason, currentUser(req).uid);
    await audit(req, 'user.games_block', 'user', uid, { reason });
    res.json({ block });
  });

  r.delete('/users/:uid/games-block', can('games.block'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    await s.games.unblock(uid);
    await audit(req, 'user.games_unblock', 'user', uid);
    res.status(204).end();
  });

  r.post('/users/:uid/gift-block', can('gifts.block'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    const { reason } = parseBody(req, giftBlockInput);
    const block = await s.users.blockGifting(uid, reason, currentUser(req).uid);
    await audit(req, 'user.gift_block', 'user', uid, { reason });
    res.json({ block });
  });

  r.delete('/users/:uid/gift-block', can('gifts.block'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    await s.users.unblockGifting(uid);
    await audit(req, 'user.gift_unblock', 'user', uid);
    res.status(204).end();
  });

  // ── Config & audit ────────────────────────────────────────────────────────────
  r.get('/config', can('config.manage'), async (_req, res) => {
    res.json(await s.config.all());
  });

  r.put('/config/:key', can('config.manage'), async (req, res) => {
    const { key } = z
      .object({ key: z.enum(Object.keys(CONFIG_SCHEMAS) as [ConfigKey, ...ConfigKey[]]) })
      .parse(req.params);
    const value = await s.config.set(key, req.body, currentUser(req).uid);
    if (key === 'economy') s.levels.invalidate();
    await audit(req, 'config.update', 'config', key, value);
    res.json({ value });
  });

  // ── Maintenance access: users who may use the app while `app.maintenance` is on ──
  r.get('/maintenance/access', can('config.manage'), async (_req, res) => {
    res.json({ items: await s.maintenance.list() });
  });

  r.post('/maintenance/access', can('config.manage'), async (req, res) => {
    const { users } = parseBody(
      req,
      z.object({ users: z.array(z.string().trim().min(1).max(128)).min(1).max(100) }),
    );
    const result = await s.maintenance.add(users, currentUser(req).uid);
    await audit(req, 'maintenance.access_add', 'config', 'maintenance_access', {
      added: result.added.map((u) => u.id),
      notFound: result.notFound,
    });
    res.json(result);
  });

  r.delete('/maintenance/access/:uid', can('config.manage'), async (req, res) => {
    const { uid } = parseParams(req, uidParam);
    await s.maintenance.remove(uid, currentUser(req).uid);
    await audit(req, 'maintenance.access_remove', 'user', uid);
    res.status(204).end();
  });

  // ── Storage (R2) credentials: config.manage plus a passcode ──────────────────
  // The passcode is short, so only failed guesses are counted and capped per admin.
  const passcodeLimit = createRateLimiter(ctx.redis, {
    windowMs: 15 * 60_000,
    limit: 5,
    prefix: 'admin-passcode',
    byUser: true,
    skipSuccessful: true,
  });
  const digest = (v: string) => createHash('sha256').update(v).digest();
  const expectedPasscode = digest(ctx.env.STORAGE_SETTINGS_PASSCODE);
  const requirePasscode = (req: Request, _res: Response, next: NextFunction) => {
    const given = req.get('x-admin-passcode') ?? '';
    if (!timingSafeEqual(digest(given), expectedPasscode)) throw forbidden('Incorrect passcode');
    next();
  };
  const storageGuard = [can('config.manage'), passcodeLimit, requirePasscode];

  r.get('/storage', ...storageGuard, async (_req, res) => {
    res.json(await s.storageSettings.view());
  });

  r.put('/storage', ...storageGuard, async (req, res) => {
    const { secretChanged } = await s.storageSettings.set(req.body, currentUser(req).uid);
    const view = await s.storageSettings.view();
    const { accountId, bucket, accessKeyId, publicBaseUrl } = view;
    await audit(req, 'storage.update', 'config', 'storage', {
      accountId,
      bucket,
      accessKeyId,
      publicBaseUrl,
      secretChanged,
    });
    res.json(view);
  });

  r.post('/storage/test', ...storageGuard, async (_req, res) => {
    try {
      await ctx.storage.verify();
    } catch (err) {
      // "Not configured" stays a 503; SDK errors (bad keys, missing bucket) are shown to the admin.
      if (err instanceof AppError || !(err instanceof Error)) throw err;
      throw badRequest(`Bucket check failed: ${err.name}${err.message ? ` — ${err.message}` : ''}`);
    }
    res.json({ ok: true });
  });

  // Admin uploads PUT straight from the browser, so the bucket must allow the dashboard origins.
  r.post('/storage/cors', ...storageGuard, async (req, res) => {
    const origins = ctx.env.CORS_ORIGINS;
    if (!origins.length)
      throw badRequest('Set CORS_ORIGINS on the API to the dashboard origin(s) first');
    try {
      await ctx.storage.applyCors(origins);
    } catch (err) {
      if (err instanceof AppError || !(err instanceof Error)) throw err;
      if (err.name === 'AccessDenied')
        throw badRequest(
          'The R2 token may not edit CORS: give it Admin Read & Write, or paste the rule under ' +
            'R2 → bucket → Settings → CORS policy',
        );
      throw badRequest(`CORS update failed: ${err.name}${err.message ? ` — ${err.message}` : ''}`);
    }
    await audit(req, 'storage.cors', 'config', 'storage', { origins });
    res.json({ ok: true, origins });
  });

  r.delete('/storage', ...storageGuard, async (req, res) => {
    await s.storageSettings.clear();
    await audit(req, 'storage.reset', 'config', 'storage');
    res.json(await s.storageSettings.view());
  });

  r.get('/audit', can('audit.read'), async (req, res) => {
    const q = parseQuery(
      req,
      pageQuery.extend({
        adminId: z.string().trim().max(128).optional(),
        action: z.string().trim().max(80).optional(),
        domain: z
          .string()
          .trim()
          .regex(/^[a-z_]{1,40}$/)
          .optional(),
        targetId: z.string().trim().max(128).optional(),
        actorKind: z.enum(['staff', 'platform_moderator', 'system']).optional(),
        from: z.coerce.date().optional(),
        to: z.coerce.date().optional(),
      }),
    );
    res.json(await s.audit.list(q, q.page, q.pageSize));
  });

  return r;
}
