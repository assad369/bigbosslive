import { ObjectId, type Filter } from 'mongodb';
import { z } from 'zod';
import { bdtPayout, LAKH, type HostType, type WithdrawalStatus } from '@bigboss/shared';
import type { Ctx } from '../../context.js';
import type { WithdrawalDoc } from '../../db/schema.js';
import { AppError, conflict, forbidden, isDuplicateKeyError, notFound } from '../../lib/errors.js';
import type { ConfigValue } from '../config/config.service.js';

export const withdrawalInput = z.object({
  diamonds: z.number().int().positive(),
  // PayPal pays in dollars: payouts are in taka only, so new requests can't pick it.
  method: z.enum(['bank', 'mobile_wallet', 'other']),
  account: z
    .record(z.string().min(1).max(40), z.string().trim().min(1).max(200))
    .refine(
      (a) => Object.keys(a).length > 0 && Object.keys(a).length <= 10,
      'Account details required',
    ),
});

/** The legacy dollar figure stays in the database only. */
const HIDE_LEGACY = { legacyAmountUsd: 0 } as const;

/** Why a user may not withdraw right now (any amount). */
export interface WithdrawalRefusal {
  code: 'withdrawals_disabled' | 'withdrawal_agency_only' | 'withdrawal_host_type_missing';
  message: string;
}

/** Everything the Withdraw screen needs before the user picks an amount. */
export interface WithdrawalQuote {
  refusal: WithdrawalRefusal | null;
  hostType: HostType | null;
  /** BDT per lakh diamonds for this host; null when they can't withdraw. */
  bdtPerLakh: number | null;
  stepDiamonds: number;
  minDiamonds: number;
  /** The largest whole-step amount the balance covers (0 below the minimum). */
  maxDiamonds: number;
}

/**
 * Who may withdraw and at what rate: agency hosts only, priced by their host type. Pure, so the
 * quote the app shows and the request can't disagree.
 */
export function withdrawalTerms(
  input: {
    enabled: boolean;
    agencyMember: boolean;
    hostType: HostType | null;
    balance: number;
  },
  economy: Pick<
    ConfigValue<'economy'>,
    'videoBdtPerLakh' | 'audioBdtPerLakh' | 'withdrawStepDiamonds' | 'minWithdrawDiamonds'
  >,
): WithdrawalQuote {
  const step = economy.withdrawStepDiamonds;
  const min = economy.minWithdrawDiamonds;
  const fits = Math.floor(input.balance / step) * step;
  let refusal: WithdrawalRefusal | null = null;
  if (!input.enabled)
    refusal = { code: 'withdrawals_disabled', message: 'Withdrawals are temporarily disabled' };
  else if (!input.agencyMember)
    refusal = { code: 'withdrawal_agency_only', message: 'Only agency hosts can withdraw' };
  else if (!input.hostType)
    refusal = {
      code: 'withdrawal_host_type_missing',
      message: 'Your host type (video or audio) is not set yet. Please contact support.',
    };
  const hostType = input.agencyMember ? input.hostType : null;
  let bdtPerLakh: number | null = null;
  if (!refusal)
    bdtPerLakh = hostType === 'video' ? economy.videoBdtPerLakh : economy.audioBdtPerLakh;
  return {
    refusal,
    hostType,
    bdtPerLakh,
    stepDiamonds: step,
    minDiamonds: min,
    maxDiamonds: fits >= min ? fits : 0,
  };
}

/** `৳1,23,456.50` (lakh grouping; whole taka without decimals). */
export function formatBdt(amount: number): string {
  const whole = Number.isInteger(amount);
  const n = amount.toLocaleString('en-IN', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return '৳' + n;
}

/**
 * Diamond withdrawals, paid in BDT. Only agency hosts withdraw, in whole steps of
 * `economy.withdrawStepDiamonds` (1 lakh), at their host type's rate per lakh. Requesting moves the diamonds out of the balance immediately (a "hold"), so
 * a user can never spend or double-withdraw diamonds under review. Rejection releases the hold;
 * approval and payout only change status. At most one pending request per user.
 */
export class WithdrawalsService {
  constructor(private readonly ctx: Ctx) {}

  /** The caller's withdrawal terms (`GET /withdrawals/quote`). */
  async quote(uid: string): Promise<WithdrawalQuote> {
    const [features, economy, user] = await Promise.all([
      this.ctx.services.config.get('features'),
      this.ctx.services.config.get('economy'),
      this.ctx.services.users.get(uid),
    ]);
    const member = user.agencyId
      ? await this.ctx.col.agencyMembers.findOne(
          { agencyId: user.agencyId, userId: uid },
          { projection: { hostType: 1 } },
        )
      : null;
    return withdrawalTerms(
      {
        enabled: features.withdrawalsEnabled,
        agencyMember: Boolean(member),
        hostType: member?.hostType ?? null,
        balance: user.wallet.diamonds,
      },
      economy,
    );
  }

  async request(
    uid: string,
    rawKey: string,
    input: z.infer<typeof withdrawalInput>,
  ): Promise<WithdrawalDoc> {
    const idempotencyKey = `${uid}:${rawKey}`;
    // A retry returns the original, even if the terms changed since.
    const existing = await this.ctx.col.withdrawals.findOne(
      { idempotencyKey },
      { projection: HIDE_LEGACY },
    );
    if (existing) return existing;

    const [terms, economy] = await Promise.all([
      this.quote(uid),
      this.ctx.services.config.get('economy'),
    ]);
    if (terms.refusal) {
      if (terms.refusal.code === 'withdrawals_disabled') throw forbidden(terms.refusal.message);
      throw new AppError(403, terms.refusal.code, terms.refusal.message);
    }
    const step = economy.withdrawStepDiamonds;
    if (input.diamonds % step !== 0) {
      const lakhs = step / LAKH;
      const hint = Number.isInteger(lakhs) ? ' (' + lakhs + ' lakh)' : '';
      throw new AppError(
        400,
        'withdrawal_not_round',
        'Withdrawals must be whole multiples of ' + step + ' diamonds' + hint,
      );
    }
    if (input.diamonds < economy.minWithdrawDiamonds)
      throw new AppError(
        400,
        'withdrawal_below_min',
        'Minimum withdrawal is ' + economy.minWithdrawDiamonds + ' diamonds',
      );
    const bdtPerLakh = terms.bdtPerLakh!;

    const doc: WithdrawalDoc = {
      _id: new ObjectId(),
      userId: uid,
      diamonds: input.diamonds,
      amountBdt: bdtPayout(input.diamonds, bdtPerLakh),
      bdtPerLakh,
      hostType: terms.hostType,
      method: input.method,
      account: input.account,
      status: 'pending',
      idempotencyKey,
      note: null,
      reviewedBy: null,
      reviewedAt: null,
      createdAt: this.ctx.clock.now(),
    };
    try {
      await this.ctx.db.withTransaction(async (session) => {
        await this.ctx.col.withdrawals.insertOne(doc, { session });
        await this.ctx.services.wallet.debit(session, {
          uid,
          currency: 'diamonds',
          amount: input.diamonds,
          reason: 'withdrawal_hold',
          refId: String(doc._id),
        });
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        const raced = await this.ctx.col.withdrawals.findOne(
          { idempotencyKey },
          { projection: HIDE_LEGACY },
        );
        if (raced) return raced;
        throw conflict('You already have a pending withdrawal', 'withdrawal_pending');
      }
      throw err;
    }
    return doc;
  }

  async mine(uid: string, limit = 50) {
    return this.ctx.col.withdrawals
      .find({ userId: uid }, { projection: { account: 0, ...HIDE_LEGACY } })
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
  }

  async list(filter: { status?: WithdrawalStatus; uid?: string }, page: number, pageSize: number) {
    const q: Filter<WithdrawalDoc> = {};
    if (filter.status) q.status = filter.status;
    if (filter.uid) q.userId = filter.uid;
    const [items, total, pendingSum] = await Promise.all([
      this.ctx.col.withdrawals
        .find(q, { projection: HIDE_LEGACY })
        .sort({ createdAt: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
      this.ctx.col.withdrawals.countDocuments(q),
      this.ctx.col.withdrawals
        .aggregate<{ diamonds: number; bdt: number }>([
          { $match: { status: 'pending' } },
          { $group: { _id: null, diamonds: { $sum: '$diamonds' }, bdt: { $sum: '$amountBdt' } } },
        ])
        .toArray(),
    ]);
    const briefs = await this.ctx.services.users.briefs(items.map((i) => i.userId));
    return {
      items: items.map((i) => ({ ...i, user: briefs.get(i.userId) ?? null })),
      total,
      page,
      pageSize,
      pending: {
        diamonds: pendingSum[0]?.diamonds ?? 0,
        bdt: Math.round((pendingSum[0]?.bdt ?? 0) * 100) / 100,
      },
    };
  }

  async review(
    id: ObjectId,
    adminId: string,
    action: 'approve' | 'reject' | 'mark_paid',
    note: string | null,
  ): Promise<WithdrawalDoc> {
    const now = this.ctx.clock.now();
    if (action === 'reject') {
      const result = await this.ctx.db.withTransaction(async (session) => {
        const w = await this.ctx.col.withdrawals.findOneAndUpdate(
          { _id: id, status: { $in: ['pending', 'approved'] } },
          { $set: { status: 'rejected', note, reviewedBy: adminId, reviewedAt: now } },
          { session, returnDocument: 'after', projection: HIDE_LEGACY },
        );
        if (!w) throw notFound('Reviewable withdrawal');
        await this.ctx.services.wallet.credit(session, {
          uid: w.userId,
          currency: 'diamonds',
          amount: w.diamonds,
          reason: 'withdrawal_release',
          refId: String(w._id),
        });
        return w;
      });
      await this.notify(result);
      return result;
    }
    const from: WithdrawalStatus = action === 'approve' ? 'pending' : 'approved';
    const to: WithdrawalStatus = action === 'approve' ? 'approved' : 'paid';
    const w = await this.ctx.col.withdrawals.findOneAndUpdate(
      { _id: id, status: from },
      { $set: { status: to, note, reviewedBy: adminId, reviewedAt: now } },
      { returnDocument: 'after', projection: HIDE_LEGACY },
    );
    if (!w) throw notFound(`Withdrawal in status "${from}"`);
    await this.notify(w);
    return w;
  }

  private async notify(w: WithdrawalDoc): Promise<void> {
    const copy: Record<WithdrawalStatus, string> = {
      pending: 'Your withdrawal is under review',
      approved: 'Your withdrawal was approved and will be paid soon',
      paid:
        w.amountBdt === null
          ? 'Your withdrawal has been paid'
          : 'Your withdrawal of ' + formatBdt(w.amountBdt) + ' has been paid',
      rejected: `Your withdrawal was declined${w.note ? `: ${w.note}` : ''}. Diamonds were returned.`,
    };
    await this.ctx.services.notifications
      .notify(w.userId, {
        type: 'withdrawal',
        title: 'Withdrawal update',
        body: copy[w.status],
        data: { withdrawalId: String(w._id), status: w.status },
      })
      .catch(() => undefined);
  }
}
