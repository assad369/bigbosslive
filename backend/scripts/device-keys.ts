/**
 * 2026-12-01 device keys: devices are known by hashed keys (`lib/device-identity.ts`) instead
 * of the raw `X-Device-Id`.
 *
 * - `devices`: each row with a raw `deviceId` gets `deviceKey = installKey = installKeyOf(id)`
 *   (old apps only ever sent the install id). Rows that now share a key with an existing row
 *   of the same account are merged into it (earliest first-seen, latest last-seen). Ids the
 *   new rules refuse (placeholders such as `unknown`) are dropped: they never named one phone.
 * - `device_bans`: each old block (`_id` = raw id, permanent) becomes an open block on that
 *   install key (`source: 'legacy'`), keeping its reason, author and date.
 *
 * Safe to re-run: it only touches rows that still have the old shape. The old `deviceId`
 * indexes are dropped by `ensureIndexes` before it runs.
 */
import { ObjectId, type Document } from 'mongodb';
import type { Database } from '../src/db/mongo.js';
import { installKeyOf, normalizeDeviceId } from '../src/lib/device-identity.js';

export interface DeviceKeysReport {
  devicesConverted: number;
  devicesMerged: number;
  devicesDropped: number;
  bansConverted: number;
  bansAlreadyOpen: number;
  bansUnreadable: number;
}

export async function migrateDeviceKeys(db: Database): Promise<DeviceKeysReport> {
  const report: DeviceKeysReport = {
    devicesConverted: 0,
    devicesMerged: 0,
    devicesDropped: 0,
    bansConverted: 0,
    bansAlreadyOpen: 0,
    bansUnreadable: 0,
  };
  // Raw collections: the typed ones no longer know `deviceId`.
  const devices = db.db.collection<Document>('devices');
  const bans = db.db.collection<Document>('device_bans');

  const old = devices.find({ deviceId: { $type: 'string' }, deviceKey: { $exists: false } });
  for await (const row of old) {
    const id = normalizeDeviceId(row.deviceId);
    if (!id) {
      await devices.deleteOne({ _id: row._id });
      report.devicesDropped++;
      continue;
    }
    const key = installKeyOf(id);
    const twin = await devices.findOne({ deviceKey: key, userId: row.userId });
    if (twin) {
      await devices.updateOne({ _id: twin._id }, [
        {
          $set: {
            firstSeenAt: { $min: ['$firstSeenAt', { $literal: row.firstSeenAt }] },
            lastSeenAt: { $max: ['$lastSeenAt', { $literal: row.lastSeenAt }] },
          },
        },
      ]);
      await devices.deleteOne({ _id: row._id });
      report.devicesMerged++;
      continue;
    }
    await devices.updateOne(
      { _id: row._id },
      {
        $set: {
          deviceKey: key,
          installKey: key,
          platform: row.platform ?? null,
          model: null,
          manufacturer: null,
          osVersion: null,
          appVersion: null,
          isPhysicalDevice: null,
          seenCount: 1,
          source: 'migration',
        },
        $unset: { deviceId: '' },
      },
    );
    report.devicesConverted++;
  }

  for await (const ban of bans.find({ open: { $exists: false } })) {
    const id = normalizeDeviceId(String(ban._id));
    if (!id) {
      report.bansUnreadable++;
      continue;
    }
    const key = installKeyOf(id);
    try {
      await bans.insertOne({
        _id: new ObjectId(),
        deviceKey: key,
        installKey: key,
        reason: ban.reason ?? 'Blocked before device keys',
        by: ban.by ?? null,
        at: ban.createdAt ?? new Date(),
        until: null,
        source: 'legacy',
        cascadeId: 'legacy',
        originUserId: null,
        open: true,
        liftedAt: null,
        liftedBy: null,
        liftReason: null,
      });
      report.bansConverted++;
    } catch (err) {
      // That device already has an open block (one per device).
      if ((err as { code?: number }).code !== 11000) throw err;
      report.bansAlreadyOpen++;
    }
    await bans.deleteOne({ _id: ban._id });
  }
  return report;
}
