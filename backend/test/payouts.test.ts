import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  await h.user('fin', { adminRole: 'finance' });
});
afterAll(async () => h.close());

describe('host agencies', () => {
  it('owner approves applications and the monthly reset archives each period once', async () => {
    await h.user('owner');
    await h.user('member');
    const agency = await h.ctx.services.agencies.create(
      { name: 'Royal', owner: 'owner', logoUrl: null, commissionRate: 0.05 },
      'fin',
    );
    await h.api.post(`/v1/agencies/${agency._id}/join`).set(h.as('member')).expect(202);
    const reqs = await h.api.get('/v1/agencies/mine/requests').set(h.as('owner'));
    expect(reqs.body.items).toHaveLength(1);
    await h.api
      .post(`/v1/agencies/mine/requests/${reqs.body.items[0].id}`)
      .set(h.as('owner'))
      .send({ approve: true })
      .expect(204);
    expect((await h.ctx.col.agencies.findOne({ _id: agency._id }))!.memberCount).toBe(1);

    const now = h.ctx.clock.now();
    await h.ctx.services.agencies.recordLiveTime(
      agency._id,
      'member',
      new Date(now.getTime() - 3600_000),
      now,
    );
    await h.ctx.db.withTransaction((s) =>
      h.ctx.services.agencies.recordEarnings(s, {
        agencyId: agency._id,
        userId: 'member',
        diamonds: 700,
        commission: 35,
        gifts: 1,
        periodKey: h.ctx.services.agencies.currentPeriodKey(),
        at: now,
      }),
    );
    const before = await h.api.get('/v1/agencies/mine').set(h.as('owner'));
    expect(before.body.totals).toMatchObject({
      members: 1,
      periodDiamonds: 700,
      periodLiveSeconds: 3600,
      periodCommission: 35,
      lifetimeDiamonds: 700,
    });

    h.clock.set(new Date('2026-04-01T00:30:00Z'));
    expect(await h.ctx.services.agencies.monthlyReset()).toEqual({ rolled: 1 });
    expect(await h.ctx.services.agencies.monthlyReset()).toEqual({ rolled: 0 });
    const archived = await h.ctx.col.agencyPeriods.find({ agencyId: agency._id }).toArray();
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({ periodKey: '2026-03', diamonds: 700, liveSeconds: 3600 });
    const after = await h.api.get('/v1/agencies/mine').set(h.as('owner'));
    expect(after.body.totals.periodDiamonds).toBe(0);
  });

  it('a member released by staff can leave, which decrements the count', async () => {
    // Members join locked: leaving needs a platform unlock first.
    expect((await h.api.post('/v1/agencies/leave').set(h.as('member'))).status).toBe(403);
    await h.ctx.services.agencies.unlock('staff', 'member');
    await h.api.post('/v1/agencies/leave').set(h.as('member')).expect(204);
    const agency = await h.ctx.col.agencies.findOne({ ownerId: 'owner' });
    expect(agency!.memberCount).toBe(0);
    expect((await h.ctx.col.users.findOne({ _id: 'member' }))!.agencyId).toBeNull();
  });
});
