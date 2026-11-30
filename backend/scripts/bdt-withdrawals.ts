/**
 * 2026-11-30 BDT migration: the dollar is gone, withdrawals pay in taka (৳) per lakh diamonds.
 *
 * - `economy.diamondsPerUsd` is removed (the schema strips it anyway; this keeps the document
 *   honest), and a saved `minWithdrawDiamonds` is rounded up to a whole withdrawal step, since
 *   a minimum that isn't a whole step would make the stored `economy` document invalid.
 * - Recharge packages: `priceUsd` becomes `priceBdt` at `USD_TO_BDT`, rounded to whole taka.
 *   It is only the fallback shown when the store price can't load; admins can edit it.
 * - Withdrawals: `amountUsd` moves to `legacyAmountUsd` (never returned by the API).
 *   - pending / approved rows are re-priced in taka at the host's rate (audio, the lower one,
 *     when the host type isn't known), because they will be paid in taka;
 *   - paid / rejected rows keep `amountBdt: null` (shown as "—").
 *
 * Safe to re-run: every step only touches documents that still have an old field. It works on
 * raw collections because the typed ones no longer know the old field names.
 */
import { bdtPayout, LAKH } from '@bigboss/shared';
import type { Database } from '../src/db/mongo.js';

/** The fixed conversion for old package prices (about ৳122 to the dollar). */
export const USD_TO_BDT = 122;

export interface BdtReport {
  configUpdated: boolean;
  packages: number;
  withdrawalsRepriced: number;
  withdrawalsArchived: number;
}

export async function migrateToBdt(db: Database): Promise<BdtReport> {
  const raw = db.db;
  const report: BdtReport = {
    configUpdated: false,
    packages: 0,
    withdrawalsRepriced: 0,
    withdrawalsArchived: 0,
  };

  // ── Config ────────────────────────────────────────────────────────────────
  const config = raw.collection<{ _id: string; value?: Record<string, unknown> }>('app_config');
  const economy = await config.findOne({ _id: 'economy' });
  const value = economy?.value ?? {};
  const step = typeof value.withdrawStepDiamonds === 'number' ? value.withdrawStepDiamonds : LAKH;
  const videoRate = typeof value.videoBdtPerLakh === 'number' ? value.videoBdtPerLakh : 900;
  const audioRate = typeof value.audioBdtPerLakh === 'number' ? value.audioBdtPerLakh : 800;
  if (economy) {
    const set: Record<string, unknown> = {};
    const min = value.minWithdrawDiamonds;
    if (typeof min === 'number' && min % step !== 0)
      set['value.minWithdrawDiamonds'] = Math.max(step, Math.ceil(min / step) * step);
    if ('diamondsPerUsd' in value || Object.keys(set).length) {
      const r = await config.updateOne(
        { _id: 'economy' },
        {
          $unset: { 'value.diamondsPerUsd': '' },
          $set: { ...set, updatedAt: new Date(), updatedBy: 'migration' },
        },
      );
      report.configUpdated = r.modifiedCount > 0;
    }
  }

  // ── Recharge packages ─────────────────────────────────────────────────────
  const packages = raw.collection('recharge_packages');
  for await (const p of packages.find({ priceUsd: { $exists: true } })) {
    const usd = typeof p.priceUsd === 'number' ? p.priceUsd : 0;
    await packages.updateOne(
      { _id: p._id },
      { $set: { priceBdt: Math.max(1, Math.round(usd * USD_TO_BDT)) }, $unset: { priceUsd: '' } },
    );
    report.packages++;
  }

  // ── Withdrawals ───────────────────────────────────────────────────────────
  const withdrawals = raw.collection('withdrawals');
  const members = raw.collection('agency_members');
  for await (const w of withdrawals.find({ amountUsd: { $exists: true } })) {
    const open = w.status === 'pending' || w.status === 'approved';
    const set: Record<string, unknown> = {
      legacyAmountUsd: w.amountUsd,
      amountBdt: null,
      bdtPerLakh: null,
      hostType: null,
    };
    if (open) {
      const member = await members.findOne(
        { userId: w.userId },
        { projection: { hostType: 1 }, sort: { joinedAt: -1 } },
      );
      const hostType =
        member?.hostType === 'video' ? 'video' : member?.hostType === 'audio' ? 'audio' : null;
      const rate = hostType === 'video' ? videoRate : audioRate;
      set.amountBdt = bdtPayout(Number(w.diamonds) || 0, rate);
      set.bdtPerLakh = rate;
      set.hostType = hostType;
      report.withdrawalsRepriced++;
    } else {
      report.withdrawalsArchived++;
    }
    await withdrawals.updateOne({ _id: w._id }, { $set: set, $unset: { amountUsd: '' } });
  }
  return report;
}
