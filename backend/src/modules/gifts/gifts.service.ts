import { ObjectId, type ClientSession, type Filter } from 'mongodb';
import { z } from 'zod';
import {
  ANIMATION_FORMATS,
  GIFT_BROADCAST_RECEIVERS,
  LIVEKIT_TOPICS,
  MAX_GIFT_RECEIVERS,
  MAX_VIP_TIER,
  SOCKET,
  vipTierLabel,
  type Gift,
} from '@bigboss/shared';
import type { Ctx } from '../../context.js';
import type { GiftDoc, GiftTransactionDoc, LiveRoomDoc } from '../../db/schema.js';
import {
  agencyMemberGiftBlocked,
  badRequest,
  forbidden,
  giftSendBlocked,
  isDuplicateKeyError,
  notFound,
  receiverNotInRoom,
  receiversNotInRoom,
} from '../../lib/errors.js';
import { dayKey } from '../../lib/time.js';
import { activeVipTier, type UserBrief } from '../users/users.presenter.js';

/** Payload of `SOCKET.app.giftAnnouncement`. */
export interface GiftAnnouncement {
  /** The gift transaction id: clients drop repeats. */
  id: string;
  roomId: string | null;
  sender: UserBrief;
  /** The first `GIFT_BROADCAST_RECEIVERS`; [receiverCount] counts them all. */
  receivers: { id: string; displayName: string }[];
  receiverCount: number;
  gift: { id: string; name: string; iconUrl: string };
  quantity: number;
  totalCost: number;
  at: string;
}

export const giftInput = z.object({
  name: z.string().trim().min(1).max(40),
  price: z.number().int().min(1).max(10_000_000),
  iconUrl: z.url(),
  animationUrl: z.url().nullable().default(null),
  animationFormat: z.enum(ANIMATION_FORMATS).default('none'),
  category: z.string().trim().min(1).max(30).default('popular'),
  sortOrder: z.number().int().default(0),
  active: z.boolean().default(true),
  vipTierRequired: z.number().int().min(0).max(MAX_VIP_TIER).default(0),
});

export const sendGiftInput = z.object({
  giftId: z.string().regex(/^[a-f0-9]{24}$/i),
  quantity: z.number().int().min(1).max(9999),
  receiverIds: z.array(z.string().min(1).max(128)).min(1).max(MAX_GIFT_RECEIVERS),
  /**
   * A group send ("All on stage", "Everyone"): receivers who left the room, or can't receive,
   * are dropped and not charged for, instead of failing the whole gift.
   */
  skipAbsent: z.boolean().default(false),
  roomId: z
    .string()
    .regex(/^[a-f0-9]{24}$/i)
    .nullable()
    .default(null),
});
export type SendGiftInput = z.infer<typeof sendGiftInput>;

export interface SendGiftResult {
  transactionId: string;
  totalCost: number;
  diamonds: number;
  /** How many people were gifted (and charged for). */
  receiverCount: number;
  replayed: boolean;
}

const CATALOG_TTL_MS = 60_000;

export function toGift(g: GiftDoc): Gift {
  return {
    id: String(g._id),
    name: g.name,
    price: g.price,
    iconUrl: g.iconUrl,
    animationUrl: g.animationUrl,
    animationFormat: g.animationFormat,
    category: g.category,
    sortOrder: g.sortOrder,
    active: g.active,
    vipTierRequired: g.vipTierRequired,
  };
}

export class GiftsService {
  private catalogCache: { gifts: Gift[]; at: number } | null = null;

  constructor(private readonly ctx: Ctx) {}

  async catalog(): Promise<Gift[]> {
    if (this.catalogCache && Date.now() - this.catalogCache.at < CATALOG_TTL_MS)
      return this.catalogCache.gifts;
    const docs = await this.ctx.col.gifts
      .find({ active: true })
      .sort({ category: 1, sortOrder: 1, price: 1 })
      .toArray();
    const gifts = docs.map(toGift);
    this.catalogCache = { gifts, at: Date.now() };
    return gifts;
  }

  // ── Admin catalog management ───────────────────────────────────────────────

  async listAll() {
    return (await this.ctx.col.gifts.find().sort({ category: 1, sortOrder: 1 }).toArray()).map(
      toGift,
    );
  }

  async create(input: z.infer<typeof giftInput>): Promise<Gift> {
    const now = this.ctx.clock.now();
    const doc: GiftDoc = { _id: new ObjectId(), ...input, createdAt: now, updatedAt: now };
    await this.ctx.col.gifts.insertOne(doc);
    this.catalogCache = null;
    return toGift(doc);
  }

  async update(id: ObjectId, input: Partial<z.infer<typeof giftInput>>): Promise<Gift> {
    const res = await this.ctx.col.gifts.findOneAndUpdate(
      { _id: id },
      { $set: { ...input, updatedAt: this.ctx.clock.now() } },
      { returnDocument: 'after' },
    );
    if (!res) throw notFound('Gift');
    this.catalogCache = null;
    return toGift(res);
  }

  /** Gifts are deactivated, never deleted — transactions reference them forever. */
  async deactivate(id: ObjectId): Promise<void> {
    await this.update(id, { active: false });
  }

  // ── Sending ──────────────────────────────────────────────────────────────

  /**
   * Send a gift to one or more receivers, atomically and idempotently.
   *
   * One transaction: record the gift (unique idempotency key) → debit the sender → for each
   * receiver credit diamonds after platform + agency commission, bump `totalReceived`, recalc
   * level, and credit the agency owner's commission. A retry with the same key returns the
   * original result without charging again. Level moves for receivers only.
   */
  async send(senderId: string, rawKey: string, input: SendGiftInput): Promise<SendGiftResult> {
    const idempotencyKey = `${senderId}:${rawKey}`;
    const replay = await this.replay(senderId, idempotencyKey);
    if (replay) return replay;

    const skip = input.skipAbsent && input.roomId !== null;
    let receiverIds = [...new Set(input.receiverIds)];
    if (receiverIds.includes(senderId)) {
      if (!skip) throw badRequest('You cannot send a gift to yourself');
      receiverIds = receiverIds.filter((id) => id !== senderId);
    }

    const economy = await this.ctx.services.config.get('economy');
    if (input.quantity > economy.maxGiftQuantity)
      throw badRequest(`Quantity cannot exceed ${economy.maxGiftQuantity}`);
    if (receiverIds.length > economy.maxGiftReceivers)
      throw badRequest(`A gift can go to at most ${economy.maxGiftReceivers} people`);

    const gift = await this.ctx.col.gifts.findOne({ _id: new ObjectId(input.giftId) });
    if (!gift?.active) throw notFound('Gift');

    const sender = await this.ctx.services.users.get(senderId);
    // Agency members (never the owner, who has no `agencyId`) receive gifts only.
    if (sender.agencyId) throw agencyMemberGiftBlocked();
    if (sender.giftBlock) throw giftSendBlocked();
    if (gift.vipTierRequired > activeVipTier(sender.vip, this.ctx.clock.now())) {
      throw forbidden(
        `This gift requires ${vipTierLabel(gift.vipTierRequired) ?? `tier ${gift.vipTierRequired}`}`,
      );
    }

    let receivers = await this.ctx.col.users
      .find(
        { _id: { $in: receiverIds }, status: 'active' },
        { projection: { _id: 1, agencyId: 1 } },
      )
      .toArray();
    if (receivers.length !== receiverIds.length && !skip) throw notFound('Receiver');

    let room: LiveRoomDoc | null = null;
    if (input.roomId) {
      room = await this.ctx.col.liveRooms.findOne({
        _id: new ObjectId(input.roomId),
        status: 'live',
      });
      if (!room) throw notFound('Live room');
      // Only people in the room: the host, guests on stage and viewers watching right now.
      if (skip) {
        // A group send charges only for the people still here, so never more than confirmed.
        const here = await this.ctx.services.live.presentOf(
          room,
          receivers.map((r) => r._id),
        );
        receivers = receivers.filter((r) => here.has(r._id));
        if (!receivers.length) throw receiversNotInRoom();
      } else {
        const absent = await this.ctx.services.live.firstAbsent(room, receiverIds);
        if (absent) {
          const brief = (await this.ctx.services.users.briefs([absent])).get(absent);
          throw receiverNotInRoom(brief?.displayName ?? 'This user');
        }
      }
    }
    // Keep the order the sender gave (the stage first), not the database's.
    const order = new Map(receiverIds.map((id, i) => [id, i]));
    receivers.sort((a, b) => order.get(a._id)! - order.get(b._id)!);

    // Resolve agency commission rates up front (reads outside the transaction are fine:
    // rates are configuration, not balances).
    const agencyIds = receivers.map((r) => r.agencyId).filter((a): a is ObjectId => Boolean(a));
    const agencies = agencyIds.length
      ? await this.ctx.col.agencies.find({ _id: { $in: agencyIds }, status: 'active' }).toArray()
      : [];
    const agencyById = new Map(agencies.map((a) => [String(a._id), a]));

    const perReceiverCost = gift.price * input.quantity;
    const totalCost = perReceiverCost * receivers.length;
    if (!Number.isSafeInteger(totalCost)) throw badRequest('Gift total too large');

    const txId = new ObjectId();
    const now = this.ctx.clock.now();
    const doc: GiftTransactionDoc = {
      _id: txId,
      senderId,
      idempotencyKey,
      giftId: gift._id,
      giftName: gift.name,
      unitPrice: gift.price,
      quantity: input.quantity,
      receivers: receivers.map((r) => {
        // Everyone pays the platform fee. Only members of an active agency also pay its
        // commission: a non-member (the agency owner included) loses the platform fee alone.
        const agency = r.agencyId ? agencyById.get(String(r.agencyId)) : undefined;
        const agencyRate = agency ? Math.min(agency.commissionRate, economy.maxAgencyRate) : 0;
        const platformFee = Math.floor(perReceiverCost * economy.platformFeeRate);
        const agencyFee = Math.floor(perReceiverCost * agencyRate);
        return {
          userId: r._id,
          cost: perReceiverCost,
          diamonds: perReceiverCost - platformFee - agencyFee,
          platformFee,
          agencyFee,
          agencyId: agency ? agency._id : null,
        };
      }),
      totalCost,
      roomId: room?._id ?? null,
      pkBattleId: room?.pkBattleId ?? null,
      createdAt: now,
    };

    let diamonds: number;
    try {
      diamonds = await this.ctx.db.withTransaction(async (session) => {
        await this.ctx.col.giftTransactions.insertOne(doc, { session });
        const refId = String(txId);
        const balance = await this.ctx.services.wallet.debit(session, {
          uid: senderId,
          currency: 'diamonds',
          amount: totalCost,
          reason: 'gift_sent',
          refId,
          inc: { 'stats.totalSent': totalCost },
        });
        const periodKey = this.ctx.services.agencies.currentPeriodKey();
        const dayToday = dayKey(now, this.ctx.env.AGENCY_RESET_TIMEZONE);
        for (const r of doc.receivers) {
          await this.ctx.services.wallet.credit(session, {
            uid: r.userId,
            currency: 'diamonds',
            amount: r.diamonds,
            reason: 'gift_received',
            refId,
            meta: { from: senderId, gift: gift.name, quantity: input.quantity },
            inc: { 'stats.totalReceived': r.cost },
          });
          await this.ctx.services.levels.recalculate(r.userId, session);
          await this.bumpToday(session, r.userId, r.diamonds, dayToday);
          if (r.agencyId) {
            const agency = agencyById.get(String(r.agencyId))!;
            if (r.agencyFee > 0) {
              await this.ctx.services.wallet.credit(session, {
                uid: agency.ownerId,
                currency: 'diamonds',
                amount: r.agencyFee,
                reason: 'agency_commission',
                refId,
                meta: { host: r.userId, agencyId: String(agency._id) },
              });
            }
            await this.ctx.services.agencies.recordEarnings(session, {
              agencyId: r.agencyId,
              userId: r.userId,
              diamonds: r.diamonds,
              commission: r.agencyFee,
              gifts: input.quantity,
              periodKey,
              at: now,
            });
          }
          if (room && room.hostId === r.userId) {
            await this.ctx.col.liveRooms.updateOne(
              { _id: room._id },
              { $inc: { giftDiamonds: r.diamonds, giftCount: input.quantity } },
              { session },
            );
          }
        }
        return balance;
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        // A concurrent retry with the same key won the race.
        const raced = await this.replay(senderId, idempotencyKey);
        if (raced) return raced;
      }
      throw err;
    }

    await this.afterSend(doc, room, gift).catch((err: unknown) =>
      this.ctx.log.error({ err, txId: String(txId) }, 'post-gift side effects failed'),
    );
    return {
      transactionId: String(txId),
      totalCost,
      diamonds,
      receiverCount: doc.receivers.length,
      replayed: false,
    };
  }

  private async replay(senderId: string, idempotencyKey: string): Promise<SendGiftResult | null> {
    const existing = await this.ctx.col.giftTransactions.findOne({ idempotencyKey });
    if (!existing) return null;
    const { diamonds } = await this.ctx.services.wallet.balances(senderId);
    return {
      transactionId: String(existing._id),
      totalCost: existing.totalCost,
      diamonds,
      receiverCount: existing.receivers.length,
      replayed: true,
    };
  }

  /**
   * Side effects that must not roll back a committed gift: PK scoring, the room broadcast and
   * the platform-wide announcement. None of them may fail the gift.
   */
  private async afterSend(
    tx: GiftTransactionDoc,
    room: LiveRoomDoc | null,
    gift: GiftDoc,
  ): Promise<void> {
    if (tx.pkBattleId) {
      for (const r of tx.receivers) {
        await this.ctx.services.pk.addScore(tx.pkBattleId, r.userId, tx.senderId, r.cost);
      }
    }
    // Packets and the chat row name only the first few receivers of a group gift.
    const named = tx.receivers.slice(0, GIFT_BROADCAST_RECEIVERS);
    const briefs = await this.ctx.services.users.briefs([
      tx.senderId,
      ...named.map((r) => r.userId),
    ]);
    if (room) {
      // The committed total, so clients set (not add to) the "diamonds this live" counter.
      const after = await this.ctx.col.liveRooms.findOne(
        { _id: room._id },
        { projection: { giftDiamonds: 1 } },
      );
      // The chat row. Without it the broadcast still goes out and clients write their own line.
      const message = await this.ctx.services.live
        .giftMessage(room, tx, gift, briefs)
        .catch((err: unknown) => {
          this.ctx.log.warn({ err, txId: String(tx._id) }, 'gift chat message failed');
          return null;
        });
      await this.ctx.livekit
        .sendData(room.livekitRoom, LIVEKIT_TOPICS.gift, {
          transactionId: String(tx._id),
          sender: briefs.get(tx.senderId) ?? null,
          receivers: named.map((r) => briefs.get(r.userId) ?? { id: r.userId }),
          receiverCount: tx.receivers.length,
          gift: toGift(gift),
          quantity: tx.quantity,
          totalCost: tx.totalCost,
          roomGiftDiamonds: after?.giftDiamonds ?? null,
          message,
        })
        .catch((err: unknown) => this.ctx.log.warn({ err }, 'gift broadcast failed'));
    }
    await this.announce(tx, gift, briefs).catch((err: unknown) =>
      this.ctx.log.warn({ err, txId: String(tx._id) }, 'gift announcement failed'),
    );
  }

  /**
   * The platform-wide gift banner: every app socket gets `gift:announcement` (the app shows it
   * in live rooms) when the gift is worth at least `live.giftBannerMinDiamonds`. Through the
   * Redis adapter in production, so it reaches sockets on every replica.
   */
  private async announce(
    tx: GiftTransactionDoc,
    gift: GiftDoc,
    briefs: Map<string, UserBrief>,
  ): Promise<void> {
    const { giftBannerMinDiamonds } = await this.ctx.services.config.get('live');
    if (tx.totalCost < giftBannerMinDiamonds) return;
    const sender = briefs.get(tx.senderId);
    if (!sender) return;
    const announcement: GiftAnnouncement = {
      id: String(tx._id),
      roomId: tx.roomId ? String(tx.roomId) : null,
      sender,
      receivers: tx.receivers.slice(0, GIFT_BROADCAST_RECEIVERS).map((r) => ({
        id: r.userId,
        displayName: briefs.get(r.userId)?.displayName ?? 'User',
      })),
      receiverCount: tx.receivers.length,
      gift: { id: String(gift._id), name: gift.name, iconUrl: gift.iconUrl },
      quantity: tx.quantity,
      totalCost: tx.totalCost,
      at: tx.createdAt.toISOString(),
    };
    this.ctx.realtime.broadcast(SOCKET.namespaces.app, SOCKET.app.giftAnnouncement, announcement);
  }

  /** Today's day key for `users.giftsToday` (the agency reset zone). */
  todayKey(): string {
    return dayKey(this.ctx.clock.now(), this.ctx.env.AGENCY_RESET_TIMEZONE);
  }

  /**
   * Add a gift's credited diamonds to the receiver's `giftsToday`, starting over when the stored
   * day is not `key`. One pipeline update, so it can't race with itself inside the transaction.
   */
  private async bumpToday(session: ClientSession, uid: string, diamonds: number, key: string) {
    await this.ctx.col.users.updateOne(
      { _id: uid },
      [
        {
          $set: {
            giftsToday: {
              key,
              diamonds: {
                $cond: [
                  { $eq: ['$giftsToday.key', key] },
                  { $add: ['$giftsToday.diamonds', diamonds] },
                  diamonds,
                ],
              },
            },
          },
        },
      ],
      { session },
    );
  }

  async history(
    filter: { senderId?: string; receiverId?: string; roomId?: ObjectId; from?: Date; to?: Date },
    page: number,
    pageSize: number,
  ) {
    const q: Filter<GiftTransactionDoc> = {};
    if (filter.senderId) q.senderId = filter.senderId;
    if (filter.receiverId) q['receivers.userId'] = filter.receiverId;
    if (filter.roomId) q.roomId = filter.roomId;
    if (filter.from || filter.to)
      q.createdAt = {
        ...(filter.from ? { $gte: filter.from } : {}),
        ...(filter.to ? { $lt: filter.to } : {}),
      };
    const [items, total] = await Promise.all([
      this.ctx.col.giftTransactions
        .find(q)
        .sort({ createdAt: -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
      this.ctx.col.giftTransactions.countDocuments(q),
    ]);
    // Join what a person reads: names instead of uids, the gift's icon, the room's title.
    const giftIds = [...new Set(items.map((t) => String(t.giftId)))].map((id) => new ObjectId(id));
    const roomIds = [...new Set(items.flatMap((t) => (t.roomId ? [String(t.roomId)] : [])))].map(
      (id) => new ObjectId(id),
    );
    const [briefs, gifts, rooms] = await Promise.all([
      this.ctx.services.users.briefs(
        items.flatMap((t) => [t.senderId, ...t.receivers.map((r) => r.userId)]),
      ),
      giftIds.length
        ? this.ctx.col.gifts
            .find({ _id: { $in: giftIds } }, { projection: { iconUrl: 1 } })
            .toArray()
        : [],
      roomIds.length
        ? this.ctx.col.liveRooms
            .find(
              { _id: { $in: roomIds } },
              { projection: { title: 1, hostId: 1, type: 1, startedAt: 1 } },
            )
            .toArray()
        : [],
    ]);
    const iconOf = new Map(gifts.map((g) => [String(g._id), g.iconUrl]));
    const roomOf = new Map(rooms.map((r) => [String(r._id), r]));
    return {
      items: items.map(({ idempotencyKey: _key, ...t }) => {
        const room = t.roomId ? roomOf.get(String(t.roomId)) : undefined;
        return {
          ...t,
          sender: briefs.get(t.senderId) ?? null,
          giftIconUrl: iconOf.get(String(t.giftId)) ?? null,
          receivers: t.receivers.map((r) => ({ ...r, user: briefs.get(r.userId) ?? null })),
          room: room
            ? {
                id: String(room._id),
                title: room.title,
                type: room.type,
                hostId: room.hostId,
                startedAt: room.startedAt,
              }
            : null,
        };
      }),
      total,
      page,
      pageSize,
    };
  }

  /** Top gifters to a user (profile "contributors" list), optionally since a date. */
  async topContributors(receiverId: string, since: Date | null, limit = 20) {
    const rows = await this.ctx.col.giftTransactions
      .aggregate<{ _id: string; total: number }>([
        {
          $match: {
            'receivers.userId': receiverId,
            ...(since ? { createdAt: { $gte: since } } : {}),
          },
        },
        { $unwind: '$receivers' },
        { $match: { 'receivers.userId': receiverId } },
        { $group: { _id: '$senderId', total: { $sum: '$receivers.cost' } } },
        { $sort: { total: -1 } },
        { $limit: limit },
      ])
      .toArray();
    const briefs = await this.ctx.services.users.briefs(rows.map((r) => r._id));
    return rows.map((r) => ({ user: briefs.get(r._id) ?? null, diamonds: r.total }));
  }

  /**
   * Top gifters to a user during their current live (profile "Top supporters"). Scoped to
   * `users.liveRoomId`, so the list is empty once the live ends and the next live starts at
   * zero; a resumed room keeps its `_id`, so a reconnect keeps the list.
   */
  async liveSupporters(receiverId: string, limit = 20) {
    const user = await this.ctx.col.users.findOne(
      { _id: receiverId },
      { projection: { liveRoomId: 1 } },
    );
    const roomId = user?.liveRoomId ?? null;
    if (!roomId) return { live: false, items: [] };
    const rows = await this.ctx.col.giftTransactions
      .aggregate<{ _id: string; total: number }>([
        { $match: { roomId, 'receivers.userId': receiverId } },
        { $unwind: '$receivers' },
        { $match: { 'receivers.userId': receiverId } },
        { $group: { _id: '$senderId', total: { $sum: '$receivers.cost' } } },
        { $sort: { total: -1, _id: 1 } },
        { $limit: limit },
      ])
      .toArray();
    const briefs = await this.ctx.services.users.briefs(rows.map((r) => r._id));
    return {
      live: true,
      items: rows.map((r) => ({ user: briefs.get(r._id) ?? null, diamonds: r.total })),
    };
  }

  /** Global rich (senders) / charm (receivers) leaderboards. */
  async leaderboard(kind: 'rich' | 'charm', since: Date, limit = 50) {
    const pipeline =
      kind === 'rich'
        ? [
            { $match: { createdAt: { $gte: since } } },
            { $group: { _id: '$senderId', total: { $sum: '$totalCost' } } },
          ]
        : [
            { $match: { createdAt: { $gte: since } } },
            { $unwind: '$receivers' },
            { $group: { _id: '$receivers.userId', total: { $sum: '$receivers.cost' } } },
          ];
    const rows = await this.ctx.col.giftTransactions
      .aggregate<{ _id: string; total: number }>([
        ...pipeline,
        { $sort: { total: -1 } },
        { $limit: limit },
      ])
      .toArray();
    const briefs = await this.ctx.services.users.briefs(rows.map((r) => r._id));
    return rows.map((r, i) => ({
      rank: i + 1,
      user: briefs.get(r._id) ?? null,
      diamonds: r.total,
    }));
  }
}
