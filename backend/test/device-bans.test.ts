import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, key, type Harness } from './helpers/harness.js';

/**
 * Device walks ("ban with devices"), ported from new_alo_live's device-bans e2e. Each test
 * builds its own little graph of accounts and phones so they don't reach into each other.
 */
let h: Harness;
const MOD = { since: new Date('2026-01-01T00:00:00Z'), by: 'boss' };
const ADMIN = () => h.as('boss', 'admin');
const SUPER = () => h.as('root', 'superadmin');

beforeAll(async () => {
  h = await createHarness();
  await h.user('boss', { adminRole: 'admin' });
  await h.user('root', { adminRole: 'superadmin' });
  await h.user('mod', { platformModerator: MOD });
  await h.user('mod3', { platformModerator: MOD });
});
afterAll(async () => h.close());

const status = async (uid: string) => (await h.ctx.col.users.findOne({ _id: uid }))!;
const setLimits = (v: Record<string, unknown>) =>
  h.ctx.services.config.set('deviceBans', v, 'boss');
const users = (...ids: string[]) => Promise.all(ids.map((id) => h.user(id)));
const open = (deviceKey: string) =>
  h.ctx.col.deviceBans.findOne({ $or: [{ deviceKey }, { installKey: deviceKey }], open: true });

describe('ban with devices', () => {
  // alice─D1─bob─D2─carol─D3─dave─D4─staffy (support staff); erin elsewhere on D5.
  const k: Record<string, string> = {};
  let cascadeId: string;
  let banKey: string;

  beforeAll(async () => {
    await users('alice', 'bob', 'carol', 'dave', 'erin');
    await h.user('staffy', { adminRole: 'support' });
    k.D1 = await h.link('alice', 'phone-d1');
    await h.link('bob', 'phone-d1');
    k.D2 = await h.link('bob', 'phone-d2');
    await h.link('carol', 'phone-d2');
    k.D3 = await h.link('carol', 'phone-d3');
    await h.link('dave', 'phone-d3');
    k.D4 = await h.link('dave', 'phone-d4');
    await h.link('staffy', 'phone-d4');
    k.D5 = await h.link('erin', 'phone-d5');
  });

  it('previews exactly what the walk then does, writing nothing', async () => {
    const preview = await h.api.get('/v1/admin/users/alice/device-ban-preview?days=7').set(ADMIN());
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({
      cascadeId: null,
      status: 'completed',
      accountsBanned: 4,
      devicesBanned: 4,
      alreadyBannedAccounts: 0,
      depthReached: 4,
    });
    expect(preview.body.accountsSkipped).toEqual([
      expect.objectContaining({ uid: 'staffy', reason: expect.stringMatching(/Staff account/) }),
    ]);
    // Staff may block a phone staff use, with a warning.
    expect(preview.body.warnings.join(' ')).toMatch(/staff or moderator/);
    expect(await h.ctx.col.deviceBans.countDocuments()).toBe(0);
    expect(await h.ctx.col.deviceCascades.countDocuments()).toBe(0);
    expect((await status('bob')).status).toBe('active');

    const revokedBefore = h.auth.revoked.length;
    const host = await h.user('hoster');
    const live = await h.api.post('/v1/live').set(h.as(host._id)).send({ type: 'video' });
    const roomId = new ObjectId(live.body.room.id as string);
    await h.ctx.col.roomPresence.insertOne({ roomId, identity: 'bob', joinedAt: h.clock.now() });

    banKey = key();
    const ban = await h.api
      .post('/v1/admin/users/alice/ban')
      .set(ADMIN())
      .set('Idempotency-Key', banKey)
      .send({ reason: 'Fraud ring', days: 7, banDevices: true });
    expect(ban.status, JSON.stringify(ban.body)).toBe(200);
    const { cascadeId: id, replayed, ...rest } = ban.body.devices;
    const { cascadeId: _p, replayed: _r, ...previewRest } = preview.body;
    expect(rest).toEqual(previewRest);
    expect(replayed).toBe(false);
    cascadeId = id;

    for (const uid of ['alice', 'bob', 'carol', 'dave']) {
      const u = await status(uid);
      expect(u.status).toBe('banned');
      expect(u.ban).toMatchObject({ reason: 'Fraud ring', cascadeId, by: 'boss' });
      expect(u.ban!.until!.getTime()).toBe(h.clock.now().getTime() + 7 * 86_400_000);
    }
    expect((await status('alice')).ban!.source).toBeUndefined();
    expect((await status('bob')).ban!.source).toBe('device_cascade');
    expect((await status('staffy')).status).toBe('active');
    expect((await status('erin')).status).toBe('active');
    for (const d of ['D1', 'D2', 'D3', 'D4']) {
      const row = await open(k[d]!);
      expect(row).toMatchObject({ cascadeId, source: 'cascade', originUserId: 'alice' });
      expect(row!.until!.getTime()).toBe(h.clock.now().getTime() + 7 * 86_400_000);
    }
    expect(await open(k.D5!)).toBeNull();

    // Cut off: sessions revoked and out of the live they watched.
    expect(h.auth.revoked.slice(revokedBefore)).toEqual(
      expect.arrayContaining(['alice', 'bob', 'carol', 'dave']),
    );
    expect(h.livekit.removed).toContainEqual(
      expect.objectContaining({ identity: 'bob', room: live.body.room.livekitRoom }),
    );
    expect(await h.ctx.col.roomPresence.countDocuments({ identity: 'bob' })).toBe(0);

    // One audit row for the ban itself, one per account and device the walk reached.
    const audit = (action: string) => h.ctx.col.auditLogs.countDocuments({ action });
    expect(await audit('user.ban')).toBe(1);
    expect(await audit('device.walk_ban_user')).toBe(3);
    expect(await audit('device.walk_ban_device')).toBe(4);
  });

  it('replays a retried request instead of walking again', async () => {
    const again = await h.api
      .post('/v1/admin/users/alice/ban')
      .set(ADMIN())
      .set('Idempotency-Key', banKey)
      .send({ reason: 'Fraud ring', days: 7, banDevices: true });
    expect(again.status).toBe(200);
    expect(again.body.devices).toMatchObject({ cascadeId, replayed: true, accountsBanned: 4 });
    expect(again.body.replayed).toBe(true);
    expect(await h.ctx.col.deviceCascades.countDocuments()).toBe(1);
    expect(await h.ctx.col.auditLogs.countDocuments({ action: 'user.ban' })).toBe(1);
  });

  it('refuses a blocked phone to everyone, staff included, and to new accounts', async () => {
    const onD4 = { 'X-Device-Id': 'phone-d4', 'X-Platform': 'android' };
    const staffOnD4 = await h.api.get('/v1/me').set(h.as('staffy', 'support')).set(onD4);
    expect(staffOnD4.status).toBe(403);
    expect(staffOnD4.body.error.code).toBe('device_banned');
    expect((await h.api.get('/v1/me').set(h.as('staffy', 'support'))).status).toBe(200);

    const signup = await h.api
      .post('/v1/auth/session')
      .set(h.as('newbie'))
      .set({ 'X-Device-Id': 'phone-d1', 'X-Platform': 'android' })
      .send({});
    expect(signup.status).toBe(403);
    expect(signup.body.error).toMatchObject({
      code: 'device_banned',
      details: { scope: 'device', reason: 'Fraud ring' },
    });
    expect(await h.ctx.col.users.findOne({ _id: 'newbie' })).toBeNull();

    const banned = await h.api.post('/v1/auth/session').set(h.as('erin')).send({});
    expect(banned.status).toBe(200);
    const bob = await h.api.post('/v1/auth/session').set(h.as('bob')).send({});
    expect(bob.status).toBe(403);
    expect(bob.body.error).toMatchObject({ code: 'account_banned', details: { scope: 'account' } });

    const statusOf = (headers: Record<string, string>) =>
      h.api.post('/v1/auth/device-status').set(headers).send({});
    expect((await statusOf({ 'X-Device-Id': 'phone-d2' })).body).toMatchObject({
      blocked: true,
      identified: true,
      reason: 'Fraud ring',
    });
    expect((await statusOf({ 'X-Device-Id': 'phone-d5' })).body).toMatchObject({ blocked: false });
    expect((await statusOf({})).body).toMatchObject({ blocked: false, identified: false });
    expect(JSON.stringify((await statusOf({ 'X-Device-Id': 'phone-d2' })).body)).not.toContain(
      'dk_',
    );
  });

  it('lists walks and devices for staff', async () => {
    const walks = await h.api.get('/v1/admin/device-cascades').set(ADMIN());
    expect(walks.status).toBe(200);
    expect(walks.body.items[0]).toMatchObject({
      id: cascadeId,
      kind: 'user',
      status: 'completed',
      accountsBanned: 4,
      devicesBanned: 4,
      root: expect.objectContaining({ id: 'alice' }),
    });
    const detail = await h.api.get(`/v1/admin/device-cascades/${cascadeId}`).set(ADMIN());
    expect(detail.body.summary.accountsSkipped[0].uid).toBe('staffy');

    const blocked = await h.api.get('/v1/admin/devices?status=blocked').set(ADMIN());
    expect(blocked.body.total).toBe(4);
    const device = await h.api.get(`/v1/admin/devices/${k.D4}`).set(ADMIN());
    expect(device.body.ban).toMatchObject({ reason: 'Fraud ring', source: 'cascade' });
    expect(device.body.accounts.map((a: { uid: string }) => a.uid).sort()).toEqual([
      'dave',
      'staffy',
    ]);
    const byUser = await h.api.get('/v1/admin/devices?q=alice&status=all').set(ADMIN());
    expect(byUser.body.items.map((d: { deviceKey: string }) => d.deviceKey)).toEqual([k.D1]);
    const support = await h.api.get('/v1/admin/devices').set(h.as('staffy', 'support'));
    expect(support.status).toBe(403);
  });

  it('revert unbans what the walk banned and lifts its blocks', async () => {
    const revert = await h.api
      .post(`/v1/admin/device-cascades/${cascadeId}/revert`)
      .set(ADMIN())
      .send({ reason: 'Wrong family' });
    expect(revert.status, JSON.stringify(revert.body)).toBe(200);
    expect(revert.body).toMatchObject({ usersUnbanned: 4, devicesUnblocked: 4 });
    for (const uid of ['alice', 'bob', 'carol', 'dave'])
      expect((await status(uid)).status).toBe('active');
    expect(await h.ctx.col.deviceBans.countDocuments({ open: true })).toBe(0);
    const again = await h.api
      .post(`/v1/admin/device-cascades/${cascadeId}/revert`)
      .set(ADMIN())
      .send({ reason: 'Twice' });
    expect(again.status).toBe(409);
  });
});

describe('walk rules', () => {
  it('leaves earlier bans as they were, and revert leaves them too', async () => {
    await users('r1', 'r2', 'r3');
    await h.link('r1', 'phone-f1');
    await h.link('r2', 'phone-f1');
    await h.link('r2', 'phone-f2');
    await h.link('r3', 'phone-f2');
    await h.ctx.services.users.ban('r2', { reason: 'Earlier ban', until: null, by: 'boss' });

    const ban = await h.api
      .post('/v1/moderator/users/r1/ban')
      .set(h.as('mod'))
      .set('Idempotency-Key', key())
      .send({ reason: 'Alt ring', banDevices: true });
    expect(ban.status, JSON.stringify(ban.body)).toBe(200);
    expect(ban.body.devices).toMatchObject({
      accountsBanned: 2,
      alreadyBannedAccounts: 1,
      devicesBanned: 2,
    });
    expect((await status('r2')).ban).toMatchObject({ reason: 'Earlier ban' });
    expect((await status('r2')).ban!.cascadeId).toBeUndefined();
    expect((await status('r3')).ban).toMatchObject({
      reason: 'Alt ring',
      source: 'device_cascade',
    });

    const revert = await h.api
      .post(`/v1/admin/device-cascades/${ban.body.devices.cascadeId}/revert`)
      .set(ADMIN())
      .send({ reason: 'Appeal accepted' });
    expect(revert.body).toMatchObject({ usersUnbanned: 2, devicesUnblocked: 2 });
    expect((await status('r2')).status).toBe('banned');
    expect((await status('r3')).status).toBe('active');
    // Platform moderators can't revert (no dashboard).
    expect(
      (
        await h.api
          .post(`/v1/admin/device-cascades/${ban.body.devices.cascadeId}/revert`)
          .set(h.as('mod'))
          .send({ reason: 'Me too' })
      ).status,
    ).toBe(403);
  });

  it('stops at a limit and resumes with fresh limits', async () => {
    await setLimits({ maxDepth: 1 });
    try {
      await users('s1', 's2', 's3');
      await h.link('s1', 'phone-g1');
      await h.link('s2', 'phone-g1');
      await h.link('s2', 'phone-g2');
      await h.link('s3', 'phone-g2');
      const ban = await h.api
        .post('/v1/admin/users/s1/ban')
        .set(ADMIN())
        .send({ reason: 'Deep ring', days: null, banDevices: true });
      expect(ban.body.devices).toMatchObject({
        status: 'truncated',
        truncationReason: 'max_depth',
        accountsBanned: 2,
        devicesBanned: 1,
      });
      expect((await status('s3')).status).toBe('active');
      const id = ban.body.devices.cascadeId as string;

      const resume = await h.api.post(`/v1/admin/device-cascades/${id}/resume`).set(ADMIN());
      expect(resume.status, JSON.stringify(resume.body)).toBe(200);
      expect(resume.body).toMatchObject({
        status: 'completed',
        accountsBanned: 3,
        devicesBanned: 2,
      });
      expect((await status('s3')).ban).toMatchObject({ reason: 'Deep ring', cascadeId: id });
      expect((await h.api.post(`/v1/admin/device-cascades/${id}/resume`).set(ADMIN())).status).toBe(
        409,
      );
    } finally {
      await setLimits({});
    }
  });

  it('follows only the newest neighbours of a crowded phone, with a warning', async () => {
    await setLimits({ fanout: 2 });
    try {
      await users('c0', 'c1', 'c2', 'c3');
      await h.link('c0', 'phone-crowd');
      for (const uid of ['c1', 'c2', 'c3']) {
        h.clock.advance(1);
        await h.link(uid, 'phone-crowd');
      }
      const preview = await h.api.get('/v1/admin/users/c0/device-ban-preview').set(ADMIN());
      // c0 itself, then the two newest of the others.
      expect(preview.body.accountsBanned).toBe(3);
      expect(preview.body.warnings.join(' ')).toMatch(/more than 2 accounts/);
    } finally {
      await setLimits({});
    }
  });

  it('continues in the background past its time budget', async () => {
    await setLimits({ inlineBudgetMs: 0 });
    try {
      await users('t1', 't2', 't3');
      await h.link('t1', 'phone-h1');
      await h.link('t2', 'phone-h1');
      await h.link('t2', 'phone-h2');
      await h.link('t3', 'phone-h2');
      const ban = await h.api
        .post('/v1/admin/users/t1/ban')
        .set(ADMIN())
        .send({ reason: 'Slow ring', days: 30, banDevices: true });
      expect(ban.body.devices).toMatchObject({ status: 'queued', queued: true });
      await h.jobs.drain();
      const doc = await h.ctx.col.deviceCascades.findOne({ _id: ban.body.devices.cascadeId });
      expect(doc).toMatchObject({ status: 'completed', leaseUntil: null });
      expect(doc!.bannedUserIds.sort()).toEqual(['t1', 't2', 't3']);
      expect(doc!.bannedDeviceKeys).toHaveLength(2);
    } finally {
      await setLimits({});
    }
  });

  it('unbanning the account lifts the blocks its ban made, not the other bans', async () => {
    await users('u1', 'u2');
    const phone = await h.link('u1', 'phone-i1');
    await h.link('u2', 'phone-i1');
    await h.api
      .post('/v1/admin/users/u1/ban')
      .set(ADMIN())
      .send({ reason: 'Short fuse', days: null, banDevices: true })
      .expect(200);
    expect(await open(phone)).not.toBeNull();
    await h.api.post('/v1/admin/users/u1/unban').set(ADMIN()).expect(204);
    expect(await open(phone)).toBeNull();
    expect((await status('u1')).status).toBe('active');
    expect((await status('u2')).status).toBe('banned');
  });

  it('timed blocks end with the ban', async () => {
    await users('v1');
    const phone = await h.link('v1', 'phone-j1');
    await h.api
      .post('/v1/admin/users/v1/ban')
      .set(ADMIN())
      .send({ reason: 'One day out', days: 1, banDevices: true })
      .expect(200);
    h.clock.advance(86_401);
    // Ran out: no longer counted even before the sweep closes it.
    await users('v2');
    const other = await h.api.get('/v1/me').set(h.as('v2')).set('X-Device-Id', 'phone-j1');
    expect(other.status).toBe(200);
    const swept = await h.ctx.services.deviceBans.sweep();
    expect(swept.devices).toBeGreaterThanOrEqual(1);
    expect(await h.ctx.col.deviceBans.findOne({ deviceKey: phone })).toMatchObject({
      open: false,
      liftReason: 'expired',
    });
    expect((await status('v1')).status).toBe('active');
  });

  it('only a super admin bans staff, and nobody bans themselves', async () => {
    await h.user('staffer', { adminRole: 'support' });
    const asAdmin = await h.api
      .post('/v1/admin/users/staffer/ban')
      .set(ADMIN())
      .send({ reason: 'Rogue staff', days: null });
    expect(asAdmin.status).toBe(403);
    expect(asAdmin.body.error.code).toBe('target_protected');
    const self = await h.api
      .post('/v1/admin/users/boss/ban')
      .set(ADMIN())
      .send({ reason: 'Oops', days: null });
    expect(self.status).toBe(400);
    const asSuper = await h.api
      .post('/v1/admin/users/staffer/ban')
      .set(SUPER())
      .send({ reason: 'Rogue staff', days: 1 });
    expect(asSuper.status).toBe(200);
    await h.api.post('/v1/admin/users/staffer/unban').set(SUPER()).expect(204);
  });
});

describe('automatic walks', () => {
  it('blocks the new phone of a banned account that signs in', async () => {
    await users('w1', 'w2');
    await h.ctx.services.users.ban('w1', { reason: 'Spam', until: null, by: 'boss' });
    const phone = await h.link('w2', 'phone-k1');
    const signIn = await h.api
      .post('/v1/auth/session')
      .set(h.as('w1'))
      .set({ 'X-Device-Id': 'phone-k1', 'X-Platform': 'android' })
      .send({ device: { model: 'Pixel 8', manufacturer: 'Google', isPhysicalDevice: true } });
    expect(signIn.status).toBe(403);
    expect(signIn.body.error.code).toBe('account_banned');
    // The link was written although the sign-in was refused.
    expect(await h.ctx.col.devices.findOne({ userId: 'w1', deviceKey: phone })).toMatchObject({
      model: 'Pixel 8',
      manufacturer: 'Google',
      isPhysicalDevice: true,
    });
    await h.jobs.drain();
    expect(await open(phone)).toMatchObject({ source: 'auto', originUserId: 'w1', until: null });
    expect((await status('w2')).ban).toMatchObject({ source: 'device_cascade' });
    const walk = await h.ctx.col.deviceCascades.findOne({ kind: 'auto', rootId: phone });
    expect(walk).toMatchObject({ actorId: null, status: 'completed' });
    // Unbanning the account lifts what its sign-in set off.
    await h.api.post('/v1/admin/users/w1/unban').set(ADMIN()).expect(204);
    expect(await open(phone)).toBeNull();
  });

  it('flags instead when staff or a moderator uses that phone', async () => {
    await users('x1');
    const phone = await h.link('mod3', 'phone-l1');
    await h.ctx.services.users.ban('x1', { reason: 'Spam', until: null, by: 'boss' });
    await h.api
      .post('/v1/auth/session')
      .set(h.as('x1'))
      .set('X-Device-Id', 'phone-l1')
      .send({})
      .expect(403);
    await h.jobs.drain();
    expect(await open(phone)).toBeNull();
    expect(await h.ctx.col.deviceCascades.findOne({ rootId: phone })).toMatchObject({
      kind: 'auto_flagged',
      status: 'flagged_for_review',
      staffUserIds: ['mod3'],
    });
    expect((await status('mod3')).status).toBe('active');
  });
});

describe('unban conflicts', () => {
  it('an agency owner can’t lift a ban on their own host', async () => {
    await h.user('owner', { platformModerator: MOD });
    const agencyId = new ObjectId();
    await h.ctx.col.agencies.insertOne({
      _id: agencyId,
      code: 'HA-TEST0001',
      name: 'Test agency',
      ownerId: 'owner',
      logoUrl: null,
      commissionRate: 0.05,
      status: 'active',
      memberCount: 1,
      period: { key: '2026-03', diamonds: 0, liveSeconds: 0, commission: 0, gifts: 0 },
      lifetime: { diamonds: 0, liveSeconds: 0, commission: 0, gifts: 0 },
      createdAt: h.clock.now(),
      updatedAt: h.clock.now(),
    });
    await h.user('hostY');
    await h.ctx.col.users.updateOne({ _id: 'hostY' }, { $set: { agencyId } });
    await h.ctx.services.users.ban('hostY', { reason: 'Spam', until: null, by: 'boss' });
    expect((await status('hostY')).ban!.agencyId).toEqual(agencyId);
    // Leaving the agency doesn't get around it: the ban keeps the agency.
    await h.ctx.col.users.updateOne({ _id: 'hostY' }, { $set: { agencyId: null } });

    const owner = await h.api.post('/v1/moderator/users/hostY/unban').set(h.as('owner'));
    expect(owner.status).toBe(403);
    expect(owner.body.error.code).toBe('unban_conflict');
    const other = await h.api.post('/v1/moderator/users/hostY/unban').set(h.as('mod'));
    expect(other.status).toBe(200);
  });
});
