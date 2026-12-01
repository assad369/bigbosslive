import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { ObjectId, type Filter } from 'mongodb';
import { SOCKET, type BanDetails, type DeviceBanSummary } from '@bigboss/shared';
import type { Ctx } from '../../context.js';
import type {
  AuditLogDoc,
  DeviceBanDoc,
  DeviceCascadeDoc,
  DeviceTruncation,
  UserDoc,
  WalkNode,
  WalkSkip,
} from '../../db/schema.js';
import {
  AppError,
  badRequest,
  conflict,
  forbidden,
  isDuplicateKeyError,
  notFound,
} from '../../lib/errors.js';
import {
  DEVICE_KEY_PATTERN,
  keysOf,
  requestDevice,
  type DeviceKeys,
} from '../../lib/device-identity.js';
import { clientIp, currentUser } from '../../lib/http.js';
import { hasPermission } from '../../middleware/rbac.js';
import type { AuditActor } from '../admin/audit.service.js';
import { isPlatformModerator } from '../moderation/authority.js';
import { banValue } from '../users/users.service.js';

/**
 * Who bans: a staff member, a platform moderator, or the system (an automatic walk).
 * A walk keeps its actor's rules for its whole life, also when it is resumed or continues in
 * the background.
 */
export interface BanActor {
  /** Null for the system. */
  uid: string | null;
  auditRole: AuditLogDoc['adminRole'];
  /** Staff with `users.moderate`: may ban platform moderators, and block phones they use. */
  isStaff: boolean;
  /** `admins.manage`: may ban staff accounts. */
  canBanStaff: boolean;
  /** The actor's own phone: never blocked by its own user. */
  deviceKeys: string[];
  ip: string;
}

export const SYSTEM_ACTOR: BanActor = {
  uid: null,
  auditRole: 'system',
  isStaff: false,
  canBanStaff: false,
  deviceKeys: [],
  ip: '',
};

/** The actor behind an authenticated request. */
export function banActorOf(req: Request): BanActor {
  const me = currentUser(req);
  return {
    uid: me.uid,
    auditRole: me.adminRole ?? (isPlatformModerator(me.user) ? 'platform_moderator' : 'user'),
    isStaff: hasPermission(me.adminRole, 'users.moderate'),
    canBanStaff: hasPermission(me.adminRole, 'admins.manage'),
    deviceKeys: keysOf(me.device),
    ip: clientIp(req),
  };
}

/** Why a walk left an account or a device alone. Shown to the moderator as is. */
export const SKIP = {
  SELF: 'This is your own account.',
  OWN_DEVICE: 'This is the device you are using.',
  STAFF: 'Staff account: only a super admin can ban it.',
  PROTECTED: 'Platform moderator: only staff can ban one.',
  STAFF_DEVICE: 'A staff account or platform moderator uses this device.',
  GONE: 'Account not found or deleted.',
} as const;

/** Walks write in batches of this many accounts or devices. */
const BATCH = 100;
/** A run holds its walk this long; a walk whose lease ran out is picked up again. */
const LEASE_MS = 5 * 60_000;
const MAX_WARNINGS = 50;

interface Limits {
  maxUsers: number;
  maxDevices: number;
  maxDepth: number;
  fanout: number;
}

/** One run over a walk: its saved state, plus what this run has used of its limits. */
interface Run {
  doc: DeviceCascadeDoc;
  apply: boolean;
  actor: BanActor;
  limits: Limits;
  deadline: number | null;
  usersSeen: number;
  devicesSeen: number;
  visitedUsers: Set<string>;
  visitedDevices: Set<string>;
  timedOut: boolean;
}

type WalkUser = Pick<UserDoc, '_id' | 'status' | 'ban' | 'adminRole' | 'platformModerator'>;

const short = (key: string) => key.slice(0, 11);

/** Accounts cut off at once after a batch is banned. */
const ENFORCE_CONCURRENCY = 8;

/** Run `fn` over `items`, at most `limit` at a time. */
async function eachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Device bans and device walks, ported from new_alo_live.
 *
 * - A **device ban** blocks one phone: every request from it is refused (`device_banned`),
 *   whichever account it uses, and no account can be created on it.
 * - **Ban with devices** bans an account, then walks breadth-first: every phone it used,
 *   every other account on those phones, their phones, and so on, within the `deviceBans`
 *   limits. Blocking one device walks the same way from that device.
 * - A walk is recorded (`device_cascades`), can be previewed (the same walk, writing
 *   nothing), resumed when it stopped at a limit, and reverted.
 * - When a banned account signs in on a phone that isn't blocked, an automatic walk blocks
 *   that phone (never when staff or a platform moderator uses it: flagged for review).
 *
 * Rules every walk keeps: nobody bans their own account or blocks their own phone; only staff
 * ban platform moderators, and only super admins ban staff; for anyone else a phone that staff
 * or a platform moderator uses is skipped. Accounts and phones already banned are left exactly
 * as they were (still walked through). Device blocks last as long as the account ban.
 */
export class DeviceBanService {
  constructor(private readonly ctx: Ctx) {}

  // ── Enforcement ───────────────────────────────────────────────────────────────

  /** The block on this phone, if one is active. */
  async findActiveBan(device: DeviceKeys): Promise<Pick<DeviceBanDoc, 'reason' | 'until'> | null> {
    const keys = keysOf(device);
    if (!keys.length && !device.legacyId) return null;
    const now = this.ctx.clock.now();
    const or: Filter<DeviceBanDoc>[] = [];
    if (keys.length)
      or.push({
        open: true,
        $and: [
          { $or: [{ deviceKey: { $in: keys } }, { installKey: { $in: keys } }] },
          { $or: [{ until: null }, { until: { $gt: now } }] },
        ],
      });
    // A block from before the keys existed (raw id as `_id`), until the `2026-12-01-device-keys`
    // migration has converted it. Remove once that migration ran everywhere.
    if (device.legacyId)
      or.push({ _id: device.legacyId as unknown as ObjectId, open: { $exists: false } });
    const row = await this.ctx.col.deviceBans.findOne(
      { $or: or },
      { projection: { reason: 1, until: 1 } },
    );
    if (!row) return null;
    return { reason: row.reason, until: row.until ?? null };
  }

  /** 403 `device_banned` when this phone is blocked. A request without a device id passes. */
  async assertDeviceAllowed(device: DeviceKeys): Promise<void> {
    const ban = await this.findActiveBan(device);
    if (!ban) return;
    const details: BanDetails = {
      reason: ban.reason,
      until: ban.until?.toISOString() ?? null,
      scope: 'device',
    };
    throw new AppError(403, 'device_banned', 'This device is blocked', details);
  }

  /** `POST /auth/device-status`: whether the phone asking is blocked. Never echoes keys. */
  async status(req: Request) {
    const device = requestDevice(req);
    const ban = await this.findActiveBan(device);
    return {
      blocked: Boolean(ban),
      identified: keysOf(device).length > 0,
      reason: ban?.reason ?? null,
      until: ban?.until?.toISOString() ?? null,
    };
  }

  /** Tell the blocked phones' sockets and close them, whichever account they use. */
  private cutOff(keys: string[], ban: { reason: string; until: Date | null }): void {
    const details: BanDetails = {
      reason: ban.reason,
      until: ban.until?.toISOString() ?? null,
      scope: 'device',
    };
    for (const key of new Set(keys)) {
      const room = `device:${key}`;
      this.ctx.realtime.toRoom(SOCKET.namespaces.app, room, SOCKET.app.accountBanned, details);
      this.ctx.realtime.disconnectRoom(SOCKET.namespaces.app, room);
    }
  }

  // ── Starting a walk ───────────────────────────────────────────────────────────

  /**
   * The walk a ban would run, without running it: same rules, same limits, nothing written.
   * `root` is an account (ban with devices) or a device (block a device).
   */
  async preview(
    actor: BanActor,
    root: { kind: 'user' | 'device'; id: string },
    until: Date | null,
  ): Promise<DeviceBanSummary> {
    const doc = this.newDoc(actor, {
      kind: root.kind,
      root,
      reason: '',
      until,
      source: root.kind === 'user' ? 'cascade' : 'manual',
      originUserId: root.kind === 'user' ? root.id : null,
      idempotencyKey: null,
    });
    const run = await this.runFor(doc, actor, false, null);
    await this.walk(run);
    doc.status = doc.truncationReason ? 'truncated' : 'completed';
    return this.summary(doc, { replayed: false, preview: true });
  }

  /**
   * Ban `uid` and walk from it. The caller checked that the actor may ban that account.
   * Keyed: the same actor and key return the first walk's result (`replayed`).
   */
  async banUserWithDevices(
    actor: BanActor,
    uid: string,
    ban: { reason: string; until: Date | null },
    key: string | null,
  ): Promise<DeviceBanSummary> {
    return this.start(actor, key, {
      kind: 'user',
      root: { kind: 'user', id: uid },
      ...ban,
      source: 'cascade',
      originUserId: uid,
      idempotencyKey: key,
    });
  }

  /** Block one device and walk from it. Check `assertDeviceBannable` first. */
  async banDevice(
    actor: BanActor,
    deviceKey: string,
    ban: { reason: string; until: Date | null },
    key: string | null,
  ): Promise<DeviceBanSummary> {
    return this.start(actor, key, {
      kind: 'device',
      root: { kind: 'device', id: deviceKey },
      ...ban,
      source: 'manual',
      originUserId: null,
      idempotencyKey: key,
    });
  }

  /** May this actor block this device? 400 own phone, 404 unknown, 403 a protected account on it. */
  async assertDeviceBannable(actor: BanActor, deviceKey: string): Promise<void> {
    if (!DEVICE_KEY_PATTERN.test(deviceKey)) throw badRequest('Invalid device key');
    const known = await this.ctx.col.devices.findOne(
      { deviceKey },
      { projection: { installKey: 1 } },
    );
    if (
      actor.deviceKeys.includes(deviceKey) ||
      (known?.installKey && actor.deviceKeys.includes(known.installKey))
    )
      throw badRequest('You can’t block the device you’re using');
    if (!known) throw notFound('Device');
    if (!actor.isStaff && (await this.protectedOn([deviceKey])).size)
      throw new AppError(403, 'target_protected', SKIP.STAFF_DEVICE);
  }

  private async start(
    actor: BanActor,
    key: string | null,
    spec: Parameters<DeviceBanService['newDoc']>[1],
  ): Promise<DeviceBanSummary> {
    if (key) {
      const done = await this.byKey(actor, key);
      if (done) return this.summary(done, { replayed: true });
    }
    const doc = this.newDoc(actor, spec);
    try {
      await this.ctx.col.deviceCascades.insertOne(doc);
    } catch (err) {
      if (key && isDuplicateKeyError(err)) {
        const raced = await this.byKey(actor, key);
        if (raced) return this.summary(raced, { replayed: true });
      }
      throw err;
    }
    const { inlineBudgetMs } = await this.ctx.services.config.get('deviceBans');
    await this.execute(doc, actor, inlineBudgetMs);
    return this.summary(doc, { replayed: false });
  }

  private byKey(actor: BanActor, key: string) {
    return this.ctx.col.deviceCascades.findOne({ actorId: actor.uid, idempotencyKey: key });
  }

  private newDoc(
    actor: BanActor,
    spec: {
      kind: DeviceCascadeDoc['kind'];
      root: { kind: 'user' | 'device'; id: string };
      reason: string;
      until: Date | null;
      source: DeviceCascadeDoc['source'];
      originUserId: string | null;
      idempotencyKey: string | null;
    },
  ): DeviceCascadeDoc {
    const now = this.ctx.clock.now();
    const fromUser = spec.root.kind === 'user';
    return {
      _id: `csc_${randomUUID()}`,
      actorId: actor.uid,
      actorRole: actor.auditRole,
      actorDeviceKeys: actor.deviceKeys,
      idempotencyKey: spec.idempotencyKey,
      kind: spec.kind,
      rootKind: spec.root.kind,
      rootId: spec.root.id,
      reason: spec.reason,
      until: spec.until,
      source: spec.source,
      originUserId: spec.originUserId,
      actorIsStaff: actor.isStaff,
      actorCanBanStaff: actor.canBanStaff,
      status: 'running',
      bannedUserIds: [],
      bannedDeviceKeys: [],
      alreadyBannedUserIds: [],
      alreadyBannedDeviceKeys: [],
      skipped: [],
      failures: [],
      warnings: [],
      pendingUsers: fromUser ? [{ id: spec.root.id, depth: 0 }] : [],
      pendingDevices: fromUser ? [] : [{ id: spec.root.id, depth: 1 }],
      visitedUserIds: fromUser ? [spec.root.id] : [],
      visitedDeviceKeys: fromUser ? [] : [spec.root.id],
      depthBase: 0,
      depthReached: 0,
      truncationReason: null,
      leaseUntil: new Date(now.getTime() + LEASE_MS),
      staffUserIds: [],
      startedAt: now,
      finishedAt: null,
      revertedAt: null,
      revertedBy: null,
      revertReason: null,
    };
  }

  // ── Running a walk ────────────────────────────────────────────────────────────

  private async runFor(
    doc: DeviceCascadeDoc,
    actor: BanActor,
    apply: boolean,
    budgetMs: number | null,
  ): Promise<Run> {
    const cfg = await this.ctx.services.config.get('deviceBans');
    return {
      doc,
      apply,
      actor,
      limits: {
        maxUsers: cfg.maxUsers,
        maxDevices: cfg.maxDevices,
        maxDepth: cfg.maxDepth,
        fanout: cfg.fanout,
      },
      deadline: budgetMs === null ? null : Date.now() + budgetMs,
      usersSeen: 0,
      devicesSeen: 0,
      visitedUsers: new Set(doc.visitedUserIds),
      visitedDevices: new Set(doc.visitedDeviceKeys),
      timedOut: false,
    };
  }

  /**
   * Walk until done, a limit, or the time budget; then save where it stands. A walk that ran
   * out of time continues in the background (`devices.cascade_continue`). An error stops it as
   * `truncated` with the error among its failures, so staff can resume it.
   */
  private async execute(doc: DeviceCascadeDoc, actor: BanActor, budgetMs: number): Promise<void> {
    const run = await this.runFor(doc, actor, true, budgetMs);
    try {
      await this.walk(run);
    } catch (err) {
      this.ctx.log.error({ err, cascadeId: doc._id }, 'device walk failed');
      doc.failures.push({
        kind: doc.rootKind,
        id: doc.rootId,
        reason: `Walk stopped: ${err instanceof Error ? err.message : String(err)}`,
      });
      await this.finish(run, 'truncated');
      return;
    }
    if (doc.truncationReason) await this.finish(run, 'truncated');
    else if (run.timedOut) {
      await this.finish(run, 'queued');
      await this.ctx.jobs
        .enqueue('devices.cascade_continue', { cascadeId: doc._id })
        .catch((err: unknown) =>
          this.ctx.log.error({ err, cascadeId: doc._id }, 'device walk not queued'),
        );
    } else await this.finish(run, 'completed');
  }

  private async walk(run: Run): Promise<void> {
    const d = run.doc;
    let first = true;
    while (d.pendingUsers.length || d.pendingDevices.length) {
      // Always one batch, so even a zero budget moves the walk on.
      if (!first && run.deadline !== null && Date.now() >= run.deadline) {
        run.timedOut = true;
        return;
      }
      first = false;
      if (d.pendingUsers.length) {
        const room = run.limits.maxUsers - run.usersSeen;
        if (room <= 0) return this.truncate(d, 'max_users');
        const chunk = d.pendingUsers.splice(0, Math.min(BATCH, room));
        await this.guarded(d.pendingUsers, chunk, () => this.usersChunk(run, chunk));
      } else {
        const tooDeep = (n: WalkNode) => n.depth - d.depthBase > run.limits.maxDepth;
        if (tooDeep(d.pendingDevices[0]!)) return this.truncate(d, 'max_depth');
        const room = run.limits.maxDevices - run.devicesSeen;
        if (room <= 0) return this.truncate(d, 'max_devices');
        let n = 0;
        const most = Math.min(BATCH, room, d.pendingDevices.length);
        while (n < most && !tooDeep(d.pendingDevices[n]!)) n++;
        const chunk = d.pendingDevices.splice(0, n);
        await this.guarded(d.pendingDevices, chunk, () => this.devicesChunk(run, chunk));
      }
      if (run.apply) await this.save(run);
    }
  }

  /** A batch that throws goes back to the front of its queue, so a resume retries it. */
  private async guarded(queue: WalkNode[], chunk: WalkNode[], fn: () => Promise<void>) {
    try {
      await fn();
    } catch (err) {
      queue.unshift(...chunk);
      throw err;
    }
  }

  private truncate(d: DeviceCascadeDoc, reason: DeviceTruncation): void {
    d.truncationReason = reason;
  }

  private warn(d: DeviceCascadeDoc, message: string): void {
    if (d.warnings.length < MAX_WARNINGS) d.warnings.push(message);
  }

  /** May this actor ban this account at all? The reason it may not, else null. */
  private refusal(actor: BanActor, u: Pick<UserDoc, 'adminRole' | 'platformModerator'>) {
    if (u.adminRole) return actor.canBanStaff ? null : SKIP.STAFF;
    if (isPlatformModerator(u)) return actor.isStaff ? null : SKIP.PROTECTED;
    return null;
  }

  private bannedNow(u: Pick<UserDoc, 'status' | 'ban'>, now: Date): boolean {
    return u.status === 'banned' && (!u.ban?.until || u.ban.until > now);
  }

  private async usersChunk(run: Run, nodes: WalkNode[]): Promise<void> {
    const d = run.doc;
    const now = this.ctx.clock.now();
    const docs = (await this.ctx.col.users
      .find(
        { _id: { $in: nodes.map((n) => n.id) } },
        { projection: { status: 1, ban: 1, adminRole: 1, platformModerator: 1 } },
      )
      .toArray()) as WalkUser[];
    const byId = new Map(docs.map((u) => [u._id, u]));
    const toBan: string[] = [];
    const expand: WalkNode[] = [];
    for (const node of nodes) {
      run.usersSeen++;
      const u = byId.get(node.id);
      const isRoot = d.rootKind === 'user' && node.id === d.rootId;
      if (!u || u.status === 'deleted') {
        d.failures.push({ kind: 'user', id: node.id, reason: SKIP.GONE });
        continue;
      }
      if (run.actor.uid && node.id === run.actor.uid) {
        d.skipped.push({ kind: 'user', id: node.id, reason: SKIP.SELF });
        continue;
      }
      const refusal = this.refusal(run.actor, u);
      if (refusal) {
        // Not followed either: a protected account's other phones are none of this walk's business.
        d.skipped.push({ kind: 'user', id: node.id, reason: refusal });
        continue;
      }
      expand.push(node);
      // Already banned: left as it is (its own reason and length), but walked through.
      if (!isRoot && this.bannedNow(u, now)) d.alreadyBannedUserIds.push(node.id);
      else toBan.push(node.id);
    }
    if (toBan.length) {
      if (run.apply) {
        const banned = await this.banAccounts(run, toBan);
        d.bannedUserIds.push(...banned);
        const raced = toBan.filter((id) => !banned.includes(id));
        d.alreadyBannedUserIds.push(...raced);
      } else d.bannedUserIds.push(...toBan);
    }
    if (!expand.length) return;
    const neighbours = await this.neighbours(
      'userId',
      'deviceKey',
      expand.map((n) => n.id),
      run.limits.fanout,
    );
    for (const node of expand) {
      const keys = neighbours.get(node.id) ?? [];
      if (keys.length > run.limits.fanout) {
        this.warn(
          d,
          `An account has used more than ${run.limits.fanout} devices; only the ${run.limits.fanout} most recent were followed.`,
        );
        keys.length = run.limits.fanout;
      }
      for (const key of keys) {
        if (run.visitedDevices.has(key)) continue;
        run.visitedDevices.add(key);
        d.pendingDevices.push({ id: key, depth: node.depth + 1 });
      }
    }
  }

  private async devicesChunk(run: Run, nodes: WalkNode[]): Promise<void> {
    const d = run.doc;
    const now = this.ctx.clock.now();
    const keys = nodes.map((n) => n.id);
    const [latest, protectedOn, banned] = await Promise.all([
      this.ctx.services.devices.latest(keys),
      this.protectedOn(keys),
      this.activelyBanned(keys, now),
    ]);
    const toBan: { key: string; installKey: string | null }[] = [];
    const expand: WalkNode[] = [];
    for (const node of nodes) {
      run.devicesSeen++;
      d.depthReached = Math.max(d.depthReached, node.depth);
      const installKey = latest.get(node.id)?.installKey ?? null;
      const own =
        run.actor.deviceKeys.includes(node.id) ||
        (installKey !== null && run.actor.deviceKeys.includes(installKey));
      if (own) {
        d.skipped.push({ kind: 'device', id: node.id, reason: SKIP.OWN_DEVICE });
        continue;
      }
      const staffHere = protectedOn.get(node.id) ?? 0;
      if (staffHere) {
        if (!run.actor.isStaff) {
          d.skipped.push({ kind: 'device', id: node.id, reason: SKIP.STAFF_DEVICE });
          continue;
        }
        this.warn(
          d,
          `Device ${short(node.id)} is also used by ${staffHere} staff or moderator account(s): they can’t use it while it is blocked, but stay unbanned.`,
        );
      }
      expand.push(node);
      if (banned.has(node.id)) d.alreadyBannedDeviceKeys.push(node.id);
      else toBan.push({ key: node.id, installKey });
    }
    if (toBan.length) {
      if (run.apply) {
        const blocked = await this.banDevices(run, toBan);
        d.bannedDeviceKeys.push(...blocked);
        d.alreadyBannedDeviceKeys.push(
          ...toBan.map((t) => t.key).filter((k) => !blocked.includes(k)),
        );
      } else d.bannedDeviceKeys.push(...toBan.map((t) => t.key));
    }
    if (!expand.length) return;
    const neighbours = await this.neighbours(
      'deviceKey',
      'userId',
      expand.map((n) => n.id),
      run.limits.fanout,
    );
    for (const node of expand) {
      const uids = neighbours.get(node.id) ?? [];
      if (uids.length > run.limits.fanout) {
        this.warn(
          d,
          `Device ${short(node.id)} has more than ${run.limits.fanout} accounts; only the ${run.limits.fanout} most recent were followed.`,
        );
        uids.length = run.limits.fanout;
      }
      for (const uid of uids) {
        if (run.visitedUsers.has(uid)) continue;
        run.visitedUsers.add(uid);
        d.pendingUsers.push({ id: uid, depth: node.depth });
      }
    }
  }

  /** For each `from` value, its newest `fanout + 1` neighbours (one more, to tell there are more). */
  private async neighbours(
    from: 'userId' | 'deviceKey',
    to: 'userId' | 'deviceKey',
    ids: string[],
    fanout: number,
  ): Promise<Map<string, string[]>> {
    const rows = await this.ctx.col.devices
      .aggregate<{ _id: string; n: string[] }>([
        { $match: { [from]: { $in: ids }, deviceKey: { $type: 'string' } } },
        { $sort: { lastSeenAt: -1 } },
        { $group: { _id: `$${from}`, n: { $push: `$${to}` } } },
        { $project: { n: { $slice: ['$n', fanout + 1] } } },
      ])
      .toArray();
    return new Map(rows.map((r) => [r._id, r.n]));
  }

  /** How many staff or platform moderator accounts use each device (all accounts, not fanout). */
  private async protectedOn(keys: string[]): Promise<Map<string, number>> {
    const links = await this.ctx.col.devices
      .aggregate<{ _id: string; uids: string[] }>([
        { $match: { deviceKey: { $in: keys } } },
        { $group: { _id: '$deviceKey', uids: { $addToSet: '$userId' } } },
      ])
      .toArray();
    const all = [...new Set(links.flatMap((l) => l.uids))];
    if (!all.length) return new Map();
    const staff = new Set(
      await this.ctx.col.users.distinct('_id', {
        _id: { $in: all },
        status: { $ne: 'deleted' },
        $or: [{ adminRole: { $type: 'string' } }, { platformModerator: { $type: 'object' } }],
      } as Filter<UserDoc>),
    );
    const out = new Map<string, number>();
    for (const l of links) {
      const n = l.uids.filter((u) => staff.has(u)).length;
      if (n) out.set(l._id, n);
    }
    return out;
  }

  /** Which of these keys a device block covers now (by either key). */
  private async activelyBanned(keys: string[], now: Date): Promise<Set<string>> {
    const rows = await this.ctx.col.deviceBans
      .find(
        {
          open: true,
          $and: [
            { $or: [{ deviceKey: { $in: keys } }, { installKey: { $in: keys } }] },
            { $or: [{ until: null }, { until: { $gt: now } }] },
          ],
        },
        { projection: { deviceKey: 1, installKey: 1 } },
      )
      .toArray();
    const out = new Set<string>();
    for (const r of rows) {
      out.add(r.deviceKey);
      if (r.installKey) out.add(r.installKey);
    }
    return new Set(keys.filter((k) => out.has(k)));
  }

  private auditActor(actor: BanActor): AuditActor {
    return { id: actor.uid, role: actor.auditRole, ip: actor.ip };
  }

  /**
   * Ban these accounts, each only if it still isn't (someone else may have banned it since it
   * was read); the walk's root account is always (re)banned. Returns those banned, then cuts
   * them off.
   */
  private async banAccounts(run: Run, uids: string[]): Promise<string[]> {
    const d = run.doc;
    const now = this.ctx.clock.now();
    const by = run.actor.uid ?? 'system';
    const banned: string[] = [];
    await this.ctx.db.withTransaction(async (session) => {
      banned.length = 0;
      for (const uid of uids) {
        const isRoot = d.rootKind === 'user' && uid === d.rootId;
        const filter: Filter<UserDoc> = isRoot
          ? { _id: uid, status: { $ne: 'deleted' } }
          : {
              _id: uid,
              $or: [{ status: 'active' }, { status: 'banned', 'ban.until': { $lte: now } }],
            };
        const value = banValue({
          reason: d.reason,
          until: d.until,
          by,
          at: now,
          cascadeId: d._id,
          ...(isRoot ? {} : { source: 'device_cascade' as const }),
        });
        const res = await this.ctx.col.users.updateOne(
          filter,
          [{ $set: { status: 'banned', updatedAt: now, ban: value } }],
          { session },
        );
        if (res.modifiedCount) banned.push(uid);
      }
      // The route audits the root ban itself (`user.ban` / `moderator.user_ban`).
      await this.ctx.services.audit.recordMany(
        this.auditActor(run.actor),
        banned
          .filter((uid) => !(d.rootKind === 'user' && uid === d.rootId))
          .map((uid) => ({
            action: 'device.walk_ban_user',
            target: { type: 'user', id: uid },
            payload: { cascadeId: d._id, reason: d.reason, until: d.until },
          })),
        session,
      );
    });
    // Each cut-off calls Firebase and LiveKit: a few at a time keeps a batch within budget.
    await eachLimit(banned, ENFORCE_CONCURRENCY, (uid) =>
      this.ctx.services.users.enforceBan(uid, { reason: d.reason, until: d.until, by }),
    );
    return banned;
  }

  /**
   * Block these devices. One open block per device (unique index): when another block won
   * the race, the device counts as already blocked. Returns the keys blocked here.
   */
  private async banDevices(
    run: Run,
    items: { key: string; installKey: string | null }[],
  ): Promise<string[]> {
    const d = run.doc;
    const blocked: string[] = [];
    for (const item of items) {
      const now = this.ctx.clock.now();
      try {
        const done = await this.ctx.db.withTransaction(async (session) => {
          // An expired block still holds the unique slot: close it first.
          await this.ctx.col.deviceBans.updateMany(
            { deviceKey: item.key, open: true, until: { $lte: now } },
            { $set: { open: false, liftedAt: now, liftedBy: null, liftReason: 'expired' } },
            { session },
          );
          const res = await this.ctx.col.deviceBans.updateOne(
            { deviceKey: item.key, open: true },
            {
              $setOnInsert: {
                _id: new ObjectId(),
                deviceKey: item.key,
                installKey: item.installKey,
                reason: d.reason,
                by: run.actor.uid,
                at: now,
                until: d.until,
                source: d.source,
                cascadeId: d._id,
                originUserId: d.originUserId,
                open: true,
                liftedAt: null,
                liftedBy: null,
                liftReason: null,
              },
            },
            { upsert: true, session },
          );
          if (!res.upsertedCount) return false;
          await this.ctx.services.audit.recordMany(
            this.auditActor(run.actor),
            [
              {
                action: 'device.walk_ban_device',
                target: { type: 'device', id: item.key },
                payload: { cascadeId: d._id, reason: d.reason, until: d.until, source: d.source },
              },
            ],
            session,
          );
          return true;
        });
        if (done) blocked.push(item.key);
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
      }
    }
    const keys = blocked.flatMap((k) => {
      const install = items.find((i) => i.key === k)?.installKey;
      return install ? [k, install] : [k];
    });
    if (keys.length) this.cutOff(keys, { reason: d.reason, until: d.until });
    return blocked;
  }

  /** Save the walk's progress, and renew its lease. */
  private async save(run: Run): Promise<void> {
    const d = run.doc;
    d.visitedUserIds = [...run.visitedUsers];
    d.visitedDeviceKeys = [...run.visitedDevices];
    d.leaseUntil = new Date(this.ctx.clock.now().getTime() + LEASE_MS);
    const { _id, ...rest } = d;
    await this.ctx.col.deviceCascades.updateOne({ _id }, { $set: rest });
  }

  private async finish(run: Run, status: 'completed' | 'truncated' | 'queued'): Promise<void> {
    const d = run.doc;
    d.status = status;
    const now = this.ctx.clock.now();
    if (status === 'queued') {
      // Free for the continue job now; the sweep re-queues it if that job never comes.
      d.leaseUntil = new Date(now.getTime() + LEASE_MS);
    } else {
      d.leaseUntil = null;
      d.finishedAt = now;
    }
    d.visitedUserIds = [...run.visitedUsers];
    d.visitedDeviceKeys = [...run.visitedDevices];
    const { _id, ...rest } = d;
    await this.ctx.col.deviceCascades.updateOne({ _id }, { $set: rest });
  }

  // ── Background, resume, revert ────────────────────────────────────────────────

  /** The actor a walk keeps: its own rules, acting as `as` (who resumed it) or as itself. */
  private actorOf(doc: DeviceCascadeDoc, as?: BanActor): BanActor {
    return {
      uid: as ? as.uid : doc.actorId,
      auditRole: as ? as.auditRole : (doc.actorRole as AuditLogDoc['adminRole']),
      ip: as ? as.ip : '',
      isStaff: doc.actorIsStaff,
      canBanStaff: doc.actorCanBanStaff,
      deviceKeys: doc.actorDeviceKeys,
    };
  }

  /** `devices.cascade_continue`: claim the walk with a lease, walk on, and hand off again if needed. */
  async continueWalk(cascadeId: string): Promise<void> {
    const now = this.ctx.clock.now();
    const doc = await this.ctx.col.deviceCascades.findOneAndUpdate(
      {
        _id: cascadeId,
        $or: [{ status: 'queued' }, { status: 'running', leaseUntil: { $lte: now } }],
      },
      { $set: { status: 'running', leaseUntil: new Date(now.getTime() + LEASE_MS) } },
      { returnDocument: 'after' },
    );
    if (!doc) return;
    const { inlineBudgetMs } = await this.ctx.services.config.get('deviceBans');
    // Twelve times the request's budget (a minute by default): nobody waits on this one.
    await this.execute(doc, this.actorOf(doc), Math.min(60_000, inlineBudgetMs * 12));
  }

  /** Go on with a walk that stopped at a limit, with fresh limits. */
  async resume(actor: BanActor, cascadeId: string): Promise<DeviceBanSummary> {
    const now = this.ctx.clock.now();
    const current = await this.ctx.col.deviceCascades.findOne({ _id: cascadeId });
    if (!current) throw notFound('Device walk');
    if (current.status !== 'truncated')
      throw conflict('Only a walk that stopped at a limit can be resumed', 'walk_not_truncated');
    const doc = await this.ctx.col.deviceCascades.findOneAndUpdate(
      { _id: cascadeId, status: 'truncated' },
      {
        $set: {
          status: 'running',
          leaseUntil: new Date(now.getTime() + LEASE_MS),
          // Past a depth limit, count the hops afresh from where it stopped.
          depthBase:
            current.truncationReason === 'max_depth' ? current.depthReached : current.depthBase,
          truncationReason: null,
          finishedAt: null,
        },
      },
      { returnDocument: 'after' },
    );
    if (!doc) throw conflict('This walk changed; reload it', 'walk_changed');
    const { inlineBudgetMs } = await this.ctx.services.config.get('deviceBans');
    await this.execute(doc, this.actorOf(doc, actor), inlineBudgetMs);
    await this.ctx.services.audit
      .recordMany(this.auditActor(actor), [
        {
          action: 'device.walk_resume',
          target: { type: 'device_walk', id: cascadeId },
          payload: { status: doc.status },
        },
      ])
      .catch((err: unknown) => this.ctx.log.error({ err }, 'audit write failed'));
    return this.summary(doc, { replayed: false });
  }

  /**
   * Undo a walk: unban the accounts whose ban is still this walk's, and lift its device
   * blocks. Bans from before the walk, or made since, are left alone.
   */
  async revert(actor: BanActor, cascadeId: string, reason: string) {
    const doc = await this.ctx.col.deviceCascades.findOne({ _id: cascadeId });
    if (!doc) throw notFound('Device walk');
    if (doc.status === 'running' || doc.status === 'queued')
      throw conflict('This walk is still running', 'walk_running');
    if (doc.status === 'reverted')
      throw conflict('This walk was already reverted', 'walk_reverted');
    if (doc.status === 'flagged_for_review')
      throw conflict('This walk banned nothing', 'walk_flagged');
    const users = await this.ctx.col.users
      .find(
        { _id: { $in: doc.bannedUserIds }, status: 'banned', 'ban.cascadeId': cascadeId },
        { projection: { adminRole: 1 } },
      )
      .toArray();
    if (!actor.canBanStaff && users.some((u) => u.adminRole))
      throw forbidden('This walk banned staff: only a super admin can revert it');
    await this.assertMayLift(
      actor,
      users.map((u) => u._id),
    );
    const now = this.ctx.clock.now();
    const claimed = await this.ctx.col.deviceCascades.updateOne(
      { _id: cascadeId, status: doc.status },
      {
        $set: { status: 'reverted', revertedAt: now, revertedBy: actor.uid, revertReason: reason },
      },
    );
    if (!claimed.modifiedCount) throw conflict('This walk changed; reload it', 'walk_changed');
    const unbanned = await this.ctx.col.users.updateMany(
      { _id: { $in: users.map((u) => u._id) }, status: 'banned', 'ban.cascadeId': cascadeId },
      { $set: { status: 'active', ban: null, updatedAt: now } },
    );
    const lifted = await this.ctx.col.deviceBans.updateMany(
      { cascadeId, open: true },
      {
        $set: {
          open: false,
          liftedAt: now,
          liftedBy: actor.uid,
          liftReason: `Reverted: ${reason}`,
        },
      },
    );
    const result = {
      cascadeId,
      status: 'reverted' as const,
      usersUnbanned: unbanned.modifiedCount,
      devicesUnblocked: lifted.modifiedCount,
    };
    await this.ctx.services.audit
      .recordMany(this.auditActor(actor), [
        {
          action: 'device.walk_revert',
          target: { type: 'device_walk', id: cascadeId },
          payload: { reason, ...result },
        },
      ])
      .catch((err: unknown) => this.ctx.log.error({ err }, 'audit write failed'));
    return result;
  }

  // ── Unblocking ────────────────────────────────────────────────────────────────

  /** Staff lift one device block. The accounts on it stay as they are. */
  async unblockDevice(actor: BanActor, deviceKey: string, reason: string) {
    if (!DEVICE_KEY_PATTERN.test(deviceKey)) throw badRequest('Invalid device key');
    const now = this.ctx.clock.now();
    const filter: Filter<DeviceBanDoc> = {
      open: true,
      $and: [
        { $or: [{ deviceKey }, { installKey: deviceKey }] },
        { $or: [{ until: null }, { until: { $gt: now } }] },
      ],
    };
    const active = await this.ctx.col.deviceBans.find(filter).toArray();
    if (!active.length) throw conflict('This device isn’t blocked', 'device_not_blocked');
    const accounts = await this.ctx.col.devices.distinct('userId', { deviceKey });
    await this.assertMayLift(actor, accounts);
    const res = await this.ctx.col.deviceBans.updateMany(
      { _id: { $in: active.map((b) => b._id) }, open: true },
      { $set: { open: false, liftedAt: now, liftedBy: actor.uid, liftReason: reason } },
    );
    const previous = active[0]!;
    await this.ctx.services.audit
      .recordMany(this.auditActor(actor), [
        {
          action: 'device.unban',
          target: { type: 'device', id: deviceKey },
          payload: {
            reason,
            previous: {
              reason: previous.reason,
              until: previous.until,
              cascadeId: previous.cascadeId,
            },
          },
        },
      ])
      .catch((err: unknown) => this.ctx.log.error({ err }, 'audit write failed'));
    return { deviceKey, unblocked: res.modifiedCount > 0, accountsOnDevice: accounts.length };
  }

  /**
   * An account was unbanned: lift the device blocks its ban made (ban with devices, and the
   * automatic walks its sign-ins set off). Accounts those walks banned stay banned.
   */
  async liftForUnbannedUser(uid: string, opts: { by: string; reason: string }): Promise<number> {
    const now = this.ctx.clock.now();
    const rows = await this.ctx.col.deviceBans
      .find({ originUserId: uid, open: true }, { projection: { deviceKey: 1, cascadeId: 1 } })
      .toArray();
    if (!rows.length) return 0;
    await this.ctx.col.deviceBans.updateMany(
      { _id: { $in: rows.map((r) => r._id) }, open: true },
      {
        $set: {
          open: false,
          liftedAt: now,
          liftedBy: opts.by,
          liftReason: `Account unbanned: ${opts.reason}`,
        },
      },
    );
    await this.ctx.services.audit
      .recordMany(
        { id: opts.by === 'system' ? null : opts.by, role: 'system', ip: '' },
        rows.map((r) => ({
          action: 'device.unban',
          target: { type: 'device', id: r.deviceKey },
          payload: { cascadeId: r.cascadeId, via: 'account_unban', uid },
        })),
      )
      .catch((err: unknown) => this.ctx.log.error({ err }, 'audit write failed'));
    return rows.length;
  }

  /**
   * Conflict of interest: an agency owner can't lift a ban on a host of their own agency, also
   * after removing the host (`ban.agencyId` keeps the agency from ban time). Super admins can.
   */
  async assertMayLift(actor: BanActor, uids: string[]): Promise<void> {
    if (actor.canBanStaff || !actor.uid || !uids.length) return;
    const owned = await this.ctx.col.agencies.distinct('_id', { ownerId: actor.uid });
    if (!owned.length) return;
    const hit = await this.ctx.col.users.countDocuments(
      {
        _id: { $in: uids },
        $or: [{ agencyId: { $in: owned } }, { 'ban.agencyId': { $in: owned } }],
      },
      { limit: 1 },
    );
    if (hit)
      throw new AppError(
        403,
        'unban_conflict',
        'You can’t lift a ban on a host of your own agency; ask another moderator',
      );
  }

  // ── Automatic walks ───────────────────────────────────────────────────────────

  /**
   * A banned account signed in on a phone that isn't blocked: queue a walk from that phone.
   * One per phone at a time (job id). Never throws.
   */
  async onBannedSignIn(uid: string, device: DeviceKeys): Promise<void> {
    try {
      if (!device.deviceKey) return;
      const { autoCascade } = await this.ctx.services.config.get('deviceBans');
      if (!autoCascade || (await this.findActiveBan(device))) return;
      await this.ctx.jobs.enqueue(
        'devices.auto_cascade',
        { uid, deviceKey: device.deviceKey },
        { jobId: `auto_${device.deviceKey}` },
      );
    } catch (err) {
      this.ctx.log.error({ err, uid }, 'automatic device walk not queued');
    }
  }

  /** `devices.auto_cascade`. Flags instead of banning when staff or a moderator uses the phone. */
  async runAutoCascade(job: { uid: string; deviceKey: string }): Promise<void> {
    const now = this.ctx.clock.now();
    const user = await this.ctx.col.users.findOne(
      { _id: job.uid },
      { projection: { status: 1, ban: 1, shortId: 1 } },
    );
    if (!user || !this.bannedNow(user, now) || !user.ban) return;
    const device = { deviceKey: job.deviceKey, installKey: null, platform: null, legacyId: null };
    if (await this.findActiveBan(device)) return;
    const cfg = await this.ctx.services.config.get('deviceBans');
    if (!cfg.autoCascade) return;
    const onDevice = await this.ctx.col.devices.distinct('userId', { deviceKey: job.deviceKey });
    const staff = await this.ctx.col.users.distinct('_id', {
      _id: { $in: onDevice.filter((u) => u !== job.uid) },
      status: { $ne: 'deleted' },
      $or: [{ adminRole: { $type: 'string' } }, { platformModerator: { $type: 'object' } }],
    } as Filter<UserDoc>);
    const reason = `Automatic: banned account ${user.shortId} signed in on this device.`;
    const spec = {
      root: { kind: 'device' as const, id: job.deviceKey },
      reason,
      until: user.ban.until,
      source: 'auto' as const,
      originUserId: job.uid,
      idempotencyKey: null,
    };
    if (staff.length) {
      const doc = this.newDoc(SYSTEM_ACTOR, { ...spec, kind: 'auto_flagged' });
      doc.status = 'flagged_for_review';
      doc.staffUserIds = staff;
      doc.pendingDevices = [];
      doc.leaseUntil = null;
      doc.finishedAt = now;
      await this.ctx.col.deviceCascades.insertOne(doc);
      await this.ctx.services.audit
        .recordMany(this.auditActor(SYSTEM_ACTOR), [
          {
            action: 'device.walk_flagged',
            target: { type: 'device', id: job.deviceKey },
            payload: { cascadeId: doc._id, uid: job.uid, staffUserIds: staff },
          },
        ])
        .catch((err: unknown) => this.ctx.log.error({ err }, 'audit write failed'));
      return;
    }
    const doc = this.newDoc(SYSTEM_ACTOR, { ...spec, kind: 'auto' });
    await this.ctx.col.deviceCascades.insertOne(doc);
    await this.execute(doc, SYSTEM_ACTOR, cfg.inlineBudgetMs);
  }

  // ── Sweep ─────────────────────────────────────────────────────────────────────

  /**
   * `devices.sweep` (every minute): close device blocks that ran out, lift account bans that
   * ran out, and re-queue walks whose worker went away.
   */
  async sweep(): Promise<{ devices: number; accounts: number; walks: number }> {
    const now = this.ctx.clock.now();
    const expired = await this.ctx.col.deviceBans
      .find({ open: true, until: { $lte: now } }, { projection: { deviceKey: 1, cascadeId: 1 } })
      .limit(500)
      .toArray();
    if (expired.length) {
      await this.ctx.col.deviceBans.updateMany(
        { _id: { $in: expired.map((e) => e._id) }, open: true },
        { $set: { open: false, liftedAt: now, liftedBy: null, liftReason: 'expired' } },
      );
      await this.ctx.services.audit
        .recordMany(
          this.auditActor(SYSTEM_ACTOR),
          expired.map((e) => ({
            action: 'device.ban_expired',
            target: { type: 'device', id: e.deviceKey },
            payload: { cascadeId: e.cascadeId },
          })),
        )
        .catch((err: unknown) => this.ctx.log.error({ err }, 'audit write failed'));
    }

    const lapsed = await this.ctx.col.users
      .find({ status: 'banned', 'ban.until': { $lte: now } }, { projection: { _id: 1 } })
      .limit(500)
      .toArray();
    let accounts = 0;
    for (const u of lapsed) if (await this.ctx.services.users.liftExpiredBan(u._id)) accounts++;

    const stale = await this.ctx.col.deviceCascades
      .find(
        { status: { $in: ['queued', 'running'] }, leaseUntil: { $lte: now } },
        { projection: { _id: 1 } },
      )
      .limit(20)
      .toArray();
    for (const w of stale)
      await this.ctx.jobs
        .enqueue('devices.cascade_continue', { cascadeId: w._id })
        .catch((err: unknown) => this.ctx.log.error({ err }, 'device walk not re-queued'));
    return { devices: expired.length, accounts, walks: stale.length };
  }

  // ── Presenting ────────────────────────────────────────────────────────────────

  async summary(
    d: DeviceCascadeDoc,
    opts: { replayed: boolean; preview?: boolean },
  ): Promise<DeviceBanSummary> {
    const userSkips = d.skipped.filter((s) => s.kind === 'user');
    const briefs = await this.ctx.services.users.briefs(userSkips.map((s) => s.id));
    const failures: WalkSkip[] = d.failures;
    return {
      cascadeId: opts.preview ? null : d._id,
      status: d.status,
      devicesBanned: d.bannedDeviceKeys.length,
      accountsBanned: d.bannedUserIds.length,
      alreadyBannedAccounts: d.alreadyBannedUserIds.length,
      alreadyBannedDevices: d.alreadyBannedDeviceKeys.length,
      accountsSkipped: userSkips.map((s) => ({
        uid: s.id,
        user: briefs.get(s.id) ?? null,
        reason: s.reason,
      })),
      devicesSkipped: d.skipped
        .filter((s) => s.kind === 'device')
        .map((s) => ({ deviceKey: s.id, reason: s.reason })),
      failures: failures.map((f) => ({ kind: f.kind, id: f.id, reason: f.reason })),
      warnings: d.warnings.slice(0, MAX_WARNINGS),
      truncated: d.status === 'truncated',
      truncationReason: d.truncationReason,
      depthReached: d.depthReached,
      queued: d.status === 'queued' || d.status === 'running',
      replayed: opts.replayed,
    };
  }
}
