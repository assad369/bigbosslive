import type { Filter } from 'mongodb';
import {
  SHORT_ID_PATTERN,
  type AdminDevice,
  type DeviceAccount,
  type DeviceBanInfo,
  type DeviceCascadeDetail,
  type DeviceCascadeRow,
  type DeviceCascadeStatus,
  type ModeratedDevice,
} from '@bigboss/shared';
import type { Ctx } from '../../context.js';
import type { DeviceBanDoc, DeviceCascadeDoc, DeviceDoc, UserDoc } from '../../db/schema.js';
import { DEVICE_KEY_PATTERN } from '../../lib/device-identity.js';
import { notFound } from '../../lib/errors.js';
import { afterCursor, encodeCursor } from '../../lib/http.js';
import { isPlatformModerator } from '../moderation/authority.js';
import { deviceName } from './device-registry.service.js';

/** How many of the newest links "all devices" groups, so the list never scans the whole graph. */
const RECENT_LINKS = 5000;

/**
 * Read side of devices and device walks: the moderator panel's device list, and the admin's
 * Devices and Walks pages.
 */
export class DeviceViewsService {
  constructor(private readonly ctx: Ctx) {}

  /** The active block per key (matched on either key). */
  async activeBans(keys: string[]): Promise<Map<string, DeviceBanInfo>> {
    if (!keys.length) return new Map();
    const now = this.ctx.clock.now();
    const rows = await this.ctx.col.deviceBans
      .find({
        open: true,
        $and: [
          { $or: [{ deviceKey: { $in: keys } }, { installKey: { $in: keys } }] },
          { $or: [{ until: null }, { until: { $gt: now } }] },
        ],
      })
      .toArray();
    const out = new Map<string, DeviceBanInfo>();
    for (const r of rows) {
      const info = banInfo(r);
      if (keys.includes(r.deviceKey)) out.set(r.deviceKey, info);
      if (r.installKey && keys.includes(r.installKey) && !out.has(r.installKey))
        out.set(r.installKey, info);
    }
    return out;
  }

  /** Devices as one list: the newest link of each, with account counts and blocks. */
  private async present(rows: DeviceDoc[], actorKeys: string[]): Promise<AdminDevice[]> {
    const keys = rows.map((r) => r.deviceKey);
    const [counts, bans] = await Promise.all([
      this.ctx.services.devices.accountCounts(keys),
      this.activeBans(keys),
    ]);
    return rows.map((r) => ({
      deviceKey: r.deviceKey,
      installKey: r.installKey,
      name: deviceName(r),
      platform: r.platform,
      model: r.model ?? null,
      osVersion: r.osVersion ?? null,
      appVersion: r.appVersion ?? null,
      isPhysicalDevice: r.isPhysicalDevice ?? null,
      firstSeenAt: r.firstSeenAt.toISOString(),
      lastSeenAt: r.lastSeenAt.toISOString(),
      accountCount: counts.get(r.deviceKey) ?? 0,
      ban: bans.get(r.deviceKey) ?? (r.installKey ? bans.get(r.installKey) : undefined) ?? null,
      isYours:
        actorKeys.includes(r.deviceKey) ||
        (r.installKey !== null && actorKeys.includes(r.installKey)),
    }));
  }

  /** An account's devices, newest first. */
  async devicesOf(uid: string, actorKeys: string[]): Promise<AdminDevice[]> {
    return this.present(await this.ctx.services.devices.devicesOf(uid, 50), actorKeys);
  }

  /** The same, as a platform moderator sees it (no install key). */
  async moderatedDevicesOf(uid: string, actorKeys: string[]): Promise<ModeratedDevice[]> {
    return (await this.devicesOf(uid, actorKeys)).map(
      ({ installKey: _i, firstSeenAt: _f, ...rest }) => rest,
    );
  }

  /**
   * The admin's device list. `q` is a device key (`dk_…`, also matched as an install key), a
   * short id or a uid (that account's devices). Without `q`: blocked devices newest first, or
   * every device among the newest links.
   */
  async list(q: { q?: string; status: 'blocked' | 'all'; page: number; pageSize: number }) {
    const term = q.q?.trim() ?? '';
    const skip = (q.page - 1) * q.pageSize;
    if (term) {
      let rows: DeviceDoc[];
      if (DEVICE_KEY_PATTERN.test(term)) {
        const latest = await this.ctx.col.devices
          .find({ $or: [{ deviceKey: term }, { installKey: term }] })
          .sort({ lastSeenAt: -1 })
          .limit(200)
          .toArray();
        const seen = new Set<string>();
        rows = latest.filter((r) => !seen.has(r.deviceKey) && seen.add(r.deviceKey));
        if (!rows.length) {
          // A blocked key with no link left (a migrated legacy block).
          const ban = await this.ctx.col.deviceBans.findOne(
            { $or: [{ deviceKey: term }, { installKey: term }] },
            { sort: { at: -1 } },
          );
          if (ban) rows = [placeholderDevice(ban)];
        }
      } else {
        const user = await this.ctx.col.users.findOne(
          SHORT_ID_PATTERN.test(term) ? { $or: [{ shortId: term }, { _id: term }] } : { _id: term },
          { projection: { _id: 1 } },
        );
        rows = user ? await this.ctx.services.devices.devicesOf(user._id, 200) : [];
      }
      let items = await this.present(rows, []);
      if (q.status === 'blocked') items = items.filter((d) => d.ban);
      return {
        items: items.slice(skip, skip + q.pageSize),
        total: items.length,
        page: q.page,
        pageSize: q.pageSize,
      };
    }

    if (q.status === 'blocked') {
      const now = this.ctx.clock.now();
      const filter: Filter<DeviceBanDoc> = {
        open: true,
        $or: [{ until: null }, { until: { $gt: now } }],
      };
      const [bans, total] = await Promise.all([
        this.ctx.col.deviceBans
          .find(filter)
          .sort({ at: -1, _id: -1 })
          .skip(skip)
          .limit(q.pageSize)
          .toArray(),
        this.ctx.col.deviceBans.countDocuments(filter),
      ]);
      const latest = await this.ctx.services.devices.latest(bans.map((b) => b.deviceKey));
      const items = await this.present(
        bans.map((b) => latest.get(b.deviceKey) ?? placeholderDevice(b)),
        [],
      );
      return { items, total, page: q.page, pageSize: q.pageSize };
    }

    const [groups] = await this.ctx.col.devices
      .aggregate<{ rows: DeviceDoc[]; total: { n: number }[] }>([
        { $sort: { lastSeenAt: -1 } },
        { $limit: RECENT_LINKS },
        { $group: { _id: '$deviceKey', doc: { $first: '$$ROOT' }, at: { $max: '$lastSeenAt' } } },
        { $match: { _id: { $type: 'string' } } },
        { $sort: { at: -1, _id: -1 } },
        {
          $facet: {
            rows: [{ $skip: skip }, { $limit: q.pageSize }, { $replaceRoot: { newRoot: '$doc' } }],
            total: [{ $count: 'n' }],
          },
        },
      ])
      .toArray();
    const items = await this.present(groups?.rows ?? [], []);
    return { items, total: groups?.total[0]?.n ?? 0, page: q.page, pageSize: q.pageSize };
  }

  /** One device: what it looks like, its block, the last blocks, and the accounts on it. */
  async detail(deviceKey: string) {
    const [links, history] = await Promise.all([
      this.ctx.services.devices.accountsOn(deviceKey, 201),
      this.ctx.col.deviceBans
        .find({ $or: [{ deviceKey }, { installKey: deviceKey }] })
        .sort({ at: -1 })
        .limit(10)
        .toArray(),
    ]);
    if (!links.length && !history.length) throw notFound('Device');
    const truncated = links.length > 200;
    const rows = links.slice(0, 200);
    const [device] = await this.present([rows[0] ?? placeholderDevice(history[0]!)], []);
    const users = (await this.ctx.col.users
      .find(
        { _id: { $in: rows.map((r) => r.userId) } },
        { projection: { status: 1, ban: 1, adminRole: 1, platformModerator: 1 } },
      )
      .toArray()) as Pick<UserDoc, '_id' | 'status' | 'ban' | 'adminRole' | 'platformModerator'>[];
    const byId = new Map(users.map((u) => [u._id, u]));
    const briefs = await this.ctx.services.users.briefs(rows.map((r) => r.userId));
    const accounts: DeviceAccount[] = rows.map((r) => {
      const u = byId.get(r.userId);
      return {
        uid: r.userId,
        user: briefs.get(r.userId) ?? null,
        status: u?.status ?? 'deleted',
        ban: u?.ban
          ? {
              reason: u.ban.reason,
              until: u.ban.until?.toISOString() ?? null,
              source: u.ban.source ?? null,
            }
          : null,
        isStaff: Boolean(u?.adminRole),
        isPlatformModerator: u ? isPlatformModerator(u) : false,
        firstSeenAt: r.firstSeenAt.toISOString(),
        lastSeenAt: r.lastSeenAt.toISOString(),
      };
    });
    return {
      device: device!,
      ban: device!.ban,
      history: history.map((b) => ({
        ...banInfo(b),
        open: b.open,
        by: b.by,
        liftedAt: b.liftedAt?.toISOString() ?? null,
        liftedBy: b.liftedBy,
        liftReason: b.liftReason,
      })),
      accounts,
      truncated,
    };
  }

  /** Device walks, newest first (cursor-paged). */
  async cascades(q: { status?: DeviceCascadeStatus; cursor?: string; limit: number }) {
    const filter: Filter<DeviceCascadeDoc> = {
      ...(q.status ? { status: q.status } : {}),
      ...(afterCursor(q.cursor, 'startedAt', true) as Filter<DeviceCascadeDoc>),
    };
    const docs = await this.ctx.col.deviceCascades
      .find(filter)
      .sort({ startedAt: -1, _id: -1 })
      .limit(q.limit + 1)
      .toArray();
    const page = docs.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: await this.rows(page),
      nextCursor: docs.length > q.limit && last ? encodeCursor(last.startedAt, last._id) : null,
    };
  }

  async cascade(id: string): Promise<DeviceCascadeDetail> {
    const doc = await this.ctx.col.deviceCascades.findOne({ _id: id });
    if (!doc) throw notFound('Device walk');
    const [row] = await this.rows([doc]);
    return {
      ...row!,
      summary: await this.ctx.services.deviceBans.summary(doc, { replayed: false }),
      bannedUserIds: doc.bannedUserIds,
      bannedDeviceKeys: doc.bannedDeviceKeys,
    };
  }

  private async rows(docs: DeviceCascadeDoc[]): Promise<DeviceCascadeRow[]> {
    const briefs = await this.ctx.services.users.briefs(
      docs
        .flatMap((d) => [d.actorId, d.rootKind === 'user' ? d.rootId : d.originUserId])
        .filter((u): u is string => Boolean(u)),
    );
    return docs.map((d) => {
      const rootUid = d.rootKind === 'user' ? d.rootId : d.originUserId;
      return {
        id: d._id,
        kind: d.kind,
        rootKind: d.rootKind,
        rootId: d.rootId,
        root: rootUid ? (briefs.get(rootUid) ?? null) : null,
        actor: d.actorId ? (briefs.get(d.actorId) ?? null) : null,
        actorId: d.actorId,
        actorRole: d.actorRole,
        reason: d.reason,
        until: d.until?.toISOString() ?? null,
        status: d.status,
        accountsBanned: d.bannedUserIds.length,
        devicesBanned: d.bannedDeviceKeys.length,
        skipped: d.skipped.length,
        truncationReason: d.truncationReason,
        staffUserIds: d.staffUserIds,
        startedAt: d.startedAt.toISOString(),
        finishedAt: d.finishedAt?.toISOString() ?? null,
        revertedAt: d.revertedAt?.toISOString() ?? null,
        revertReason: d.revertReason,
      };
    });
  }
}

function banInfo(b: DeviceBanDoc): DeviceBanInfo {
  return {
    reason: b.reason,
    until: b.until?.toISOString() ?? null,
    at: b.at.toISOString(),
    source: b.source,
    cascadeId: b.cascadeId,
  };
}

/** A blocked key nobody is linked to any more: shown with what the block knows. */
function placeholderDevice(b: DeviceBanDoc): DeviceDoc {
  return {
    userId: '',
    deviceKey: b.deviceKey,
    installKey: b.installKey,
    platform: null,
    model: null,
    manufacturer: null,
    osVersion: null,
    appVersion: null,
    isPhysicalDevice: null,
    firstSeenAt: b.at,
    lastSeenAt: b.at,
    seenCount: 0,
    source: 'migration',
  };
}
