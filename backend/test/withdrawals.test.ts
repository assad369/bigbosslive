import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { migrateToBdt } from '../scripts/bdt-withdrawals.js';
import { createHarness, key, type Harness } from './helpers/harness.js';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  // Defaults: whole lakhs (100000), video ৳900 / audio ৳800 per lakh.
  await h.user('host', { wallet: { diamonds: 1_000_000 } });
  await h.user('voice', { wallet: { diamonds: 1_000_000 } });
  await h.user('untyped', { wallet: { diamonds: 1_000_000 } });
  await h.user('plain', { wallet: { diamonds: 1_000_000 } });
  await h.user('boss');
  await h.user('fin', { adminRole: 'finance' });
  const agency = await h.ctx.services.agencies.create(
    { name: 'Payout', owner: 'boss', logoUrl: null, commissionRate: 0.05 },
    'fin',
  );
  await h.ctx.services.agencies.addMember(agency._id, 'host', 'fin', 'video');
  await h.ctx.services.agencies.addMember(agency._id, 'voice', 'fin', 'audio');
  await h.ctx.services.agencies.addMember(agency._id, 'untyped', 'fin');
});
afterAll(async () => h.close());

const request = (diamonds: number, as = 'host', k = key(), method = 'mobile_wallet') =>
  h.api
    .post('/v1/withdrawals')
    .set(h.as(as))
    .set('Idempotency-Key', k)
    .send({ diamonds, method, account: { provider: 'bKash', number: '01700000000' } });
const balance = async (uid: string) =>
  (await h.ctx.col.users.findOne({ _id: uid }))!.wallet.diamonds;

describe('withdrawals', () => {
  let id: string;

  it('is for agency hosts with a host type only', async () => {
    const plain = await request(100_000, 'plain');
    expect(plain.status).toBe(403);
    expect(plain.body.error.code).toBe('withdrawal_agency_only');
    const untyped = await request(100_000, 'untyped');
    expect(untyped.status).toBe(403);
    expect(untyped.body.error.code).toBe('withdrawal_host_type_missing');
    // The owner is not a member.
    expect((await request(100_000, 'boss')).body.error.code).toBe('withdrawal_agency_only');
    expect(await balance('plain')).toBe(1_000_000);

    const q = await h.api.get('/v1/withdrawals/quote').set(h.as('plain'));
    expect(q.body).toMatchObject({ refusal: { code: 'withdrawal_agency_only' }, bdtPerLakh: null });
  });

  it('quotes the host type rate in whole lakhs', async () => {
    const q = await h.api.get('/v1/withdrawals/quote').set(h.as('host'));
    expect(q.body).toEqual({
      refusal: null,
      hostType: 'video',
      bdtPerLakh: 900,
      stepDiamonds: 100_000,
      minDiamonds: 100_000,
      maxDiamonds: 1_000_000,
    });
  });

  it('refuses amounts that are not whole lakhs, and PayPal', async () => {
    const odd = await request(150_000);
    expect(odd.status).toBe(400);
    expect(odd.body.error.code).toBe('withdrawal_not_round');
    expect((await request(50_000)).body.error.code).toBe('withdrawal_not_round');
    expect((await request(100_000, 'host', key(), 'paypal')).status).toBe(422);
    expect(await balance('host')).toBe(1_000_000);
  });

  it('pays a video host ৳900 per lakh, holds the diamonds and allows one pending', async () => {
    const res = await request(200_000);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      diamonds: 200_000,
      amountBdt: 1800,
      bdtPerLakh: 900,
      hostType: 'video',
      status: 'pending',
    });
    id = res.body.id;
    expect(await balance('host')).toBe(800_000);
    const second = await request(100_000);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('withdrawal_pending');
  });

  it('pays an audio host ৳800 per lakh', async () => {
    const res = await request(300_000, 'voice');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ amountBdt: 2400, bdtPerLakh: 800, hostType: 'audio' });
  });

  it('never exposes payout account details in the user list', async () => {
    const mine = await h.api.get('/v1/withdrawals').set(h.as('host'));
    expect(mine.body.items[0].account).toBeUndefined();
    expect(mine.body.items[0].amountBdt).toBe(1800);
  });

  it('the admin list sums pending payouts in taka', async () => {
    const list = await h.api.get('/v1/admin/withdrawals').set(h.as('fin', 'finance'));
    expect(list.body.pending).toEqual({ diamonds: 500_000, bdt: 4200 });
  });

  it('rejecting releases the hold exactly once', async () => {
    const r1 = await h.api
      .post(`/v1/admin/withdrawals/${id}/review`)
      .set(h.as('fin', 'finance'))
      .send({ action: 'reject', note: 'wrong number' });
    expect(r1.status).toBe(200);
    const r2 = await h.api
      .post(`/v1/admin/withdrawals/${id}/review`)
      .set(h.as('fin', 'finance'))
      .send({ action: 'reject' });
    expect(r2.status).toBe(404);
    expect(await balance('host')).toBe(1_000_000);
    const note = await h.ctx.col.notifications.findOne({ userId: 'host', type: 'withdrawal' });
    expect(note!.body).toContain('wrong number');
  });

  it('approve → paid keeps the diamonds out and says the taka amount', async () => {
    const res = await request(100_000);
    await h.api
      .post(`/v1/admin/withdrawals/${res.body.id}/review`)
      .set(h.as('fin', 'finance'))
      .send({ action: 'mark_paid' })
      .expect(404); // must approve first
    await h.api
      .post(`/v1/admin/withdrawals/${res.body.id}/review`)
      .set(h.as('fin', 'finance'))
      .send({ action: 'approve' })
      .expect(200);
    const paid = await h.api
      .post(`/v1/admin/withdrawals/${res.body.id}/review`)
      .set(h.as('fin', 'finance'))
      .send({ action: 'mark_paid' });
    expect(paid.body.withdrawal.status).toBe('paid');
    expect(await balance('host')).toBe(900_000);
    const note = await h.ctx.col.notifications.findOne(
      { userId: 'host', type: 'withdrawal', body: /paid/ },
      { sort: { _id: -1 } },
    );
    expect(note!.body).toContain('৳900');
  });

  it('only staff set a host type, audited', async () => {
    const agency = await h.ctx.col.agencies.findOne({ ownerId: 'boss' });
    await h.api
      .put(`/v1/admin/agencies/${agency!._id}/members/untyped/host-type`)
      .set(h.as('fin', 'finance'))
      .send({ hostType: 'audio' })
      .expect(204);
    const q = await h.api.get('/v1/withdrawals/quote').set(h.as('untyped'));
    expect(q.body).toMatchObject({ refusal: null, hostType: 'audio', bdtPerLakh: 800 });
    const audit = await h.ctx.col.agencyAudit.findOne({
      agencyId: agency!._id,
      action: 'host_type_set',
    });
    expect(audit).toMatchObject({ targetUserId: 'untyped', meta: { from: null, to: 'audio' } });
    const membership = await h.api.get('/v1/agencies/membership').set(h.as('untyped'));
    expect(membership.body.membership.hostType).toBe('audio');
  });

  it('rejects a minimum that is not a whole step', async () => {
    const res = await h.api
      .put('/v1/admin/config/economy')
      .set(h.as('fin', 'admin'))
      .send({ minWithdrawDiamonds: 150_000 });
    expect(res.status).toBe(400);
  });
});

describe('BDT migration', () => {
  it('drops the dollar, converts packages and re-prices open withdrawals', async () => {
    const raw = h.ctx.db.db;
    await raw
      .collection('app_config')
      .updateOne(
        { _id: 'economy' as never },
        { $set: { value: { diamondsPerUsd: 10_000, minWithdrawDiamonds: 50_000 } } },
        { upsert: true },
      );
    await raw.collection('recharge_packages').insertOne({
      _id: new ObjectId(),
      sku: 'legacy_pack',
      diamonds: 100,
      bonusDiamonds: 0,
      priceUsd: 0.99,
      active: true,
      sortOrder: 9,
    });
    const open = new ObjectId();
    const done = new ObjectId();
    await raw.collection('withdrawals').insertMany([
      {
        _id: open,
        userId: 'voice',
        diamonds: 200_000,
        amountUsd: 20,
        status: 'approved',
        idempotencyKey: 'legacy-open',
      },
      {
        _id: done,
        userId: 'plain',
        diamonds: 50_000,
        amountUsd: 5,
        status: 'paid',
        idempotencyKey: 'legacy-done',
      },
    ]);

    const report = await migrateToBdt(h.ctx.db);
    expect(report).toMatchObject({ packages: 1, withdrawalsRepriced: 1, withdrawalsArchived: 1 });
    const economy = await raw.collection('app_config').findOne({ _id: 'economy' as never });
    expect(economy!.value).toEqual({ minWithdrawDiamonds: 100_000 });
    const pack = await raw.collection('recharge_packages').findOne({ sku: 'legacy_pack' });
    expect(pack).toMatchObject({ priceBdt: 121 });
    expect(pack!.priceUsd).toBeUndefined();
    expect(await raw.collection('withdrawals').findOne({ _id: open })).toMatchObject({
      amountBdt: 1600,
      bdtPerLakh: 800,
      hostType: 'audio',
      legacyAmountUsd: 20,
    });
    expect(await raw.collection('withdrawals').findOne({ _id: done })).toMatchObject({
      amountBdt: null,
      legacyAmountUsd: 5,
    });
    // The API never returns the dollar figure.
    const mine = await h.api.get('/v1/withdrawals').set(h.as('plain'));
    expect(mine.body.items[0].legacyAmountUsd).toBeUndefined();

    const again = await migrateToBdt(h.ctx.db);
    expect(again).toMatchObject({ packages: 0, withdrawalsRepriced: 0, withdrawalsArchived: 0 });
    h.ctx.services.config.invalidate();
    expect((await h.ctx.services.config.get('economy')).minWithdrawDiamonds).toBe(100_000);
  });
});
