import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateDeviceKeys } from '../scripts/device-keys.js';
import { installKeyOf } from '../src/lib/device-identity.js';
import { createHarness, type Harness } from './helpers/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => h.close());

describe('2026-12-01-device-keys migration', () => {
  it('converts raw device rows and blocks, and a legacy block holds until then', async () => {
    const raw = h.ctx.db.db;
    const t0 = new Date('2026-01-01T00:00:00Z');
    const t1 = new Date('2026-02-01T00:00:00Z');
    await h.user('legacy1');
    await h.user('legacy2');
    await raw.collection('devices').insertMany([
      {
        userId: 'legacy1',
        deviceId: 'bb-old-phone',
        platform: 'android',
        firstSeenAt: t0,
        lastSeenAt: t0,
      },
      {
        userId: 'legacy2',
        deviceId: 'bb-old-phone',
        platform: 'android',
        firstSeenAt: t0,
        lastSeenAt: t1,
      },
      { userId: 'legacy2', deviceId: 'unknown', platform: null, firstSeenAt: t0, lastSeenAt: t0 },
    ]);
    // legacy1 already has a keyed row for the same phone: merged into it.
    await h.link('legacy1', 'bb-old-phone');
    await raw
      .collection<{ _id: string }>('device_bans')
      .insertOne({ _id: 'bb-blocked-phone', reason: 'Old fraud', by: 'boss', createdAt: t0 });

    // Before the migration, the old block still refuses that phone.
    await h.user('newcomer');
    const before = await h.api
      .get('/v1/me')
      .set(h.as('newcomer'))
      .set('X-Device-Id', 'BB-BLOCKED-PHONE');
    expect(before.body.error?.code).toBe('device_banned');

    const report = await migrateDeviceKeys(h.ctx.db);
    expect(report).toEqual({
      devicesConverted: 1,
      devicesMerged: 1,
      devicesDropped: 1,
      bansConverted: 1,
      bansAlreadyOpen: 0,
      bansUnreadable: 0,
    });
    const key = installKeyOf('bb-old-phone');
    expect(await h.ctx.col.devices.countDocuments({ deviceKey: key })).toBe(2);
    expect(await h.ctx.col.devices.findOne({ userId: 'legacy2' })).toMatchObject({
      deviceKey: key,
      installKey: key,
      lastSeenAt: t1,
      source: 'migration',
    });
    expect(await h.ctx.col.devices.countDocuments({ deviceId: { $exists: true } } as never)).toBe(
      0,
    );
    expect(
      await h.ctx.col.deviceBans.findOne({ deviceKey: installKeyOf('bb-blocked-phone') }),
    ).toMatchObject({ open: true, source: 'legacy', reason: 'Old fraud', until: null, by: 'boss' });

    const after = await h.api
      .get('/v1/me')
      .set(h.as('newcomer'))
      .set('X-Device-Id', 'bb-blocked-phone');
    expect(after.body.error?.code).toBe('device_banned');

    expect(await migrateDeviceKeys(h.ctx.db)).toEqual({
      devicesConverted: 0,
      devicesMerged: 0,
      devicesDropped: 0,
      bansConverted: 0,
      bansAlreadyOpen: 0,
      bansUnreadable: 0,
    });
  });
});
