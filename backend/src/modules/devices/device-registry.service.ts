import { z } from 'zod';
import type { Ctx } from '../../context.js';
import type { DeviceDoc } from '../../db/schema.js';
import type { DeviceKeys } from '../../lib/device-identity.js';

/** What the app reports about the phone at sign-in. Display only, never part of the key. */
export const deviceDetailsInput = z
  .object({
    model: z.string().trim().max(120).nullish(),
    manufacturer: z.string().trim().max(120).nullish(),
    osVersion: z.string().trim().max(120).nullish(),
    appVersion: z.string().trim().max(120).nullish(),
    isPhysicalDevice: z.boolean().nullish(),
  })
  .strip();

export type DeviceDetails = z.infer<typeof deviceDetailsInput>;

/** `requireAuth` re-records a device it has seen for an account at most this often. */
const REQUEST_RECORD_INTERVAL_SEC = 6 * 3600;
const LOCAL_SEEN_MAX = 20_000;

/**
 * The account↔device graph (`devices`): which accounts signed in on which phones. Device
 * walks follow it, so a link must be written even when the sign-in is then refused: a banned
 * account's new phone is exactly the link that matters.
 */
export class DeviceRegistryService {
  /** Without Redis (dev, tests): which `(uid, deviceKey)` were recorded lately, per process. */
  private seen = new Map<string, number>();

  constructor(private readonly ctx: Ctx) {}

  /** Upsert the link. Does nothing without a device key; never throws. */
  async record(
    uid: string,
    device: DeviceKeys,
    source: DeviceDoc['source'],
    details: DeviceDetails = {},
  ): Promise<void> {
    if (!device.deviceKey) return;
    const now = this.ctx.clock.now();
    const $set: Partial<DeviceDoc> = { lastSeenAt: now, source };
    if (device.installKey) $set.installKey = device.installKey;
    if (device.platform) $set.platform = device.platform;
    for (const k of ['model', 'manufacturer', 'osVersion', 'appVersion'] as const) {
      const v = details[k];
      if (v) $set[k] = v;
    }
    if (typeof details.isPhysicalDevice === 'boolean')
      $set.isPhysicalDevice = details.isPhysicalDevice;
    const $setOnInsert: Partial<DeviceDoc> = {
      userId: uid,
      deviceKey: device.deviceKey,
      firstSeenAt: now,
    };
    for (const k of [
      'installKey',
      'platform',
      'model',
      'manufacturer',
      'osVersion',
      'appVersion',
      'isPhysicalDevice',
    ] as const)
      if (!(k in $set)) $setOnInsert[k] = null;
    try {
      await this.ctx.col.devices.updateOne(
        { deviceKey: device.deviceKey, userId: uid },
        { $set, $setOnInsert, $inc: { seenCount: 1 } },
        { upsert: true },
      );
    } catch (err) {
      // Two first requests racing on the unique index: the other one wrote it.
      this.ctx.log.warn({ err, uid }, 'device link not recorded');
    }
  }

  /**
   * From `requireAuth`: record the link at most once per account and device every few hours
   * (Redis `SET NX`, or a bounded per-process map without Redis). Fire-and-forget.
   */
  touch(uid: string, device: DeviceKeys): void {
    if (!device.deviceKey) return;
    const id = `${uid}:${device.deviceKey}`;
    void this.claim(id)
      .then((first) => (first ? this.record(uid, device, 'request') : undefined))
      .catch((err: unknown) => this.ctx.log.warn({ err, uid }, 'device touch failed'));
  }

  private async claim(id: string): Promise<boolean> {
    if (this.ctx.redis) {
      const ok = await this.ctx.redis.set(
        `dev:seen:${id}`,
        '1',
        'EX',
        REQUEST_RECORD_INTERVAL_SEC,
        'NX',
      );
      return ok === 'OK';
    }
    const now = Date.now();
    const at = this.seen.get(id);
    if (at && now - at < REQUEST_RECORD_INTERVAL_SEC * 1000) return false;
    if (this.seen.size >= LOCAL_SEEN_MAX) this.seen.clear();
    this.seen.set(id, now);
    return true;
  }

  /** An account's devices, newest first. */
  devicesOf(uid: string, limit = 50): Promise<DeviceDoc[]> {
    return this.ctx.col.devices
      .find({ userId: uid, deviceKey: { $type: 'string' } })
      .sort({ lastSeenAt: -1 })
      .limit(limit)
      .toArray();
  }

  /** The accounts on a device, newest first. */
  accountsOn(deviceKey: string, limit = 200): Promise<DeviceDoc[]> {
    return this.ctx.col.devices.find({ deviceKey }).sort({ lastSeenAt: -1 }).limit(limit).toArray();
  }

  /** The newest link for each key: what the device looks like. */
  async latest(keys: string[]): Promise<Map<string, DeviceDoc>> {
    if (!keys.length) return new Map();
    const rows = await this.ctx.col.devices
      .aggregate<DeviceDoc>([
        { $match: { deviceKey: { $in: keys } } },
        { $sort: { lastSeenAt: -1 } },
        { $group: { _id: '$deviceKey', doc: { $first: '$$ROOT' } } },
        { $replaceRoot: { newRoot: '$doc' } },
      ])
      .toArray();
    return new Map(rows.map((r) => [r.deviceKey, r]));
  }

  async accountCounts(keys: string[]): Promise<Map<string, number>> {
    if (!keys.length) return new Map();
    const rows = await this.ctx.col.devices
      .aggregate<{ _id: string; n: number }>([
        { $match: { deviceKey: { $in: keys } } },
        { $group: { _id: '$deviceKey', n: { $sum: 1 } } },
      ])
      .toArray();
    return new Map(rows.map((r) => [r._id, r.n]));
  }
}

/** "Samsung SM-A515F", else a fallback by platform. */
export function deviceName(d: Pick<DeviceDoc, 'manufacturer' | 'model' | 'platform'>): string {
  const maker = d.manufacturer?.trim();
  const model = d.model?.trim();
  if (model)
    return maker && !model.toLowerCase().startsWith(maker.toLowerCase())
      ? `${maker} ${model}`
      : model;
  if (d.platform === 'android') return 'Android phone';
  if (d.platform === 'ios') return 'iPhone';
  return 'Unknown device';
}
