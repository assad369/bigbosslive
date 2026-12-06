import { ObjectId, type Filter } from 'mongodb';
import { z } from 'zod';
import { SOCKET, type ChatMessage } from '@bigboss/shared';
import type { Ctx } from '../../context.js';
import type { ConversationDoc, MessageDoc } from '../../db/schema.js';
import { badRequest, forbidden, isDuplicateKeyError, notFound } from '../../lib/errors.js';
import { afterCursor, encodeCursor } from '../../lib/http.js';
import type { AuthUser } from '../../middleware/auth.js';

export const sendMessageInput = z
  .object({
    toUserId: z.string().min(1).max(128),
    type: z.enum(['text', 'image']),
    text: z.string().trim().max(2000).nullable().default(null),
    mediaUrl: z.url().nullable().default(null),
    clientId: z.string().min(8).max(64).nullable().default(null),
  })
  .refine(
    (m) => (m.type === 'text' ? Boolean(m.text) && m.mediaUrl === null : Boolean(m.mediaUrl)),
    // A text message carrying a mediaUrl would skip the image check but still render.
    'Text messages need text and no mediaUrl; image messages need mediaUrl',
  );

/** Inbox photos are uploaded to this folder (`POST /uploads/presign` kind `chat`). */
export const CHAT_MEDIA_FOLDER = 'chat';

const pairKey = (a: string, b: string) => [a, b].sort().join(':');

/**
 * Matches the conversation whose preview shows `msg`: by id, or for previews written before
 * the id was stored, by sender and time.
 */
const isLatest = (msg: MessageDoc): Filter<ConversationDoc> => ({
  $or: [
    { 'lastMessage.id': msg._id },
    {
      'lastMessage.id': { $exists: false },
      'lastMessage.senderId': msg.senderId,
      'lastMessage.at': msg.createdAt,
    },
  ],
});

/** The inbox preview of an unsent latest message. */
export const UNSENT_PREVIEW = 'Message unsent';

export function toChatMessage(m: MessageDoc): ChatMessage {
  // An unsent message keeps its content on the server (report evidence), never on the wire.
  const unsent = Boolean(m.unsentAt);
  return {
    id: String(m._id),
    conversationId: String(m.conversationId),
    senderId: m.senderId,
    type: m.type,
    text: unsent ? null : m.text,
    mediaUrl: unsent ? null : m.mediaUrl,
    unsent,
    createdAt: m.createdAt.toISOString(),
  };
}

/** One-to-one direct messages. Delivery is Socket.IO to online devices plus FCM push. */
export class ChatService {
  constructor(private readonly ctx: Ctx) {}

  async conversationWith(uid: string, other: string): Promise<ConversationDoc> {
    if (uid === other) throw badRequest('You cannot message yourself');
    await this.ctx.services.users.get(other);
    const key = pairKey(uid, other);
    const now = this.ctx.clock.now();
    const res = await this.ctx.col.conversations.findOneAndUpdate(
      { key },
      {
        $setOnInsert: {
          _id: new ObjectId(),
          key,
          participants: [uid, other].sort() as [string, string],
          lastMessage: null,
          unread: { [uid]: 0, [other]: 0 },
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true, returnDocument: 'after' },
    );
    return res!;
  }

  async send(actor: AuthUser, input: z.infer<typeof sendMessageInput>): Promise<ChatMessage> {
    const senderId = actor.uid;
    if (await this.ctx.services.users.isBlockedEitherWay(senderId, input.toUserId))
      throw forbidden('You cannot message this user');
    // Phone numbers as the admin allows (`moderation.phoneNumbers*`); links and messenger
    // handles stay blocked.
    const phones = this.ctx.services.moderation.phonePolicy('inbox', actor);
    const text = input.text
      ? await this.ctx.services.moderation.assertClean(input.text, 'message', { phones })
      : null;
    const messageId = new ObjectId();
    const ref = { type: 'message', messageId: String(messageId) } as const;
    if (input.text)
      await this.ctx.services.sightguard.assertText(
        'private_chat',
        input.text,
        senderId,
        ref,
        phones,
      );
    if (
      input.mediaUrl &&
      !(await this.ctx.storage.isOwnUpload(input.mediaUrl, CHAT_MEDIA_FOLDER, senderId))
    )
      throw badRequest('Photos must be uploaded from this account');
    if (input.type === 'image' && input.mediaUrl)
      await this.ctx.services.sightguard.assertImageUrl(
        'chat_media',
        input.mediaUrl,
        senderId,
        ref,
      );
    const conv = await this.conversationWith(senderId, input.toUserId);
    const now = this.ctx.clock.now();
    const doc: MessageDoc = {
      _id: messageId,
      conversationId: conv._id,
      senderId,
      type: input.type,
      text,
      mediaUrl: input.mediaUrl,
      clientId: input.clientId,
      deletedFor: [],
      createdAt: now,
    };
    try {
      await this.ctx.col.messages.insertOne(doc);
    } catch (err) {
      // Client retry with the same clientId: return the stored message.
      if (isDuplicateKeyError(err) && input.clientId) {
        const existing = await this.ctx.col.messages.findOne({
          conversationId: conv._id,
          senderId,
          clientId: input.clientId,
        });
        if (existing) return toChatMessage(existing);
      }
      throw err;
    }
    await this.ctx.col.conversations.updateOne(
      { _id: conv._id },
      {
        $set: {
          lastMessage: {
            id: doc._id,
            text: text ?? '📷 Photo',
            senderId,
            type: input.type,
            at: now,
          },
          updatedAt: now,
        },
        $inc: { [`unread.${input.toUserId}`]: 1 },
      },
    );
    const message = toChatMessage(doc);
    this.ctx.realtime.toUser(
      SOCKET.namespaces.app,
      input.toUserId,
      SOCKET.app.chatMessage,
      message,
    );
    this.ctx.realtime.toUser(SOCKET.namespaces.app, senderId, SOCKET.app.chatMessage, message);

    const sender = await this.ctx.col.users.findOne(
      { _id: senderId },
      { projection: { displayName: 1 } },
    );
    await this.ctx.jobs.enqueue('push.user', {
      userId: input.toUserId,
      title: sender?.displayName ?? 'New message',
      body: text ?? '📷 Photo',
      data: { type: 'chat', conversationId: String(conv._id), senderId },
    });
    return message;
  }

  async conversations(uid: string, cursor: string | undefined, limit: number) {
    const rows = await this.ctx.col.conversations
      .find({ participants: uid, lastMessage: { $ne: null }, ...afterCursor(cursor, 'updatedAt') })
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();
    const page = rows.slice(0, limit);
    const others = page.map((c) =>
      c.participants[0] === uid ? c.participants[1] : c.participants[0],
    );
    const briefs = await this.ctx.services.users.briefs(others);
    const last = page.at(-1);
    return {
      items: page.map((c, i) => ({
        id: String(c._id),
        peer: briefs.get(others[i]!) ?? null,
        lastMessage: c.lastMessage
          ? {
              text: c.lastMessage.text,
              senderId: c.lastMessage.senderId,
              type: c.lastMessage.type,
              at: c.lastMessage.at.toISOString(),
            }
          : null,
        unread: c.unread[uid] ?? 0,
        updatedAt: c.updatedAt.toISOString(),
      })),
      nextCursor:
        rows.length > limit && last ? encodeCursor(last.updatedAt, String(last._id)) : null,
    };
  }

  private async assertParticipant(uid: string, conversationId: ObjectId): Promise<ConversationDoc> {
    const conv = await this.ctx.col.conversations.findOne({ _id: conversationId });
    if (!conv || !conv.participants.includes(uid)) throw notFound('Conversation');
    return conv;
  }

  async messages(uid: string, conversationId: ObjectId, cursor: string | undefined, limit: number) {
    await this.assertParticipant(uid, conversationId);
    const rows = await this.ctx.col.messages
      .find({
        conversationId,
        deletedFor: { $ne: uid },
        // `null` also matches rows written before the field existed.
        removedAt: null,
        ...afterCursor(cursor),
      })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(toChatMessage),
      nextCursor:
        rows.length > limit && last ? encodeCursor(last.createdAt, String(last._id)) : null,
    };
  }

  async markRead(uid: string, conversationId: ObjectId): Promise<void> {
    const conv = await this.assertParticipant(uid, conversationId);
    await this.ctx.col.conversations.updateOne(
      { _id: conversationId },
      { $set: { [`unread.${uid}`]: 0 } },
    );
    const peer = conv.participants[0] === uid ? conv.participants[1] : conv.participants[0];
    this.ctx.realtime.toUser(SOCKET.namespaces.app, peer, SOCKET.app.chatRead, {
      conversationId: String(conversationId),
      by: uid,
      at: this.ctx.clock.now().toISOString(),
    });
  }

  async deleteMessage(uid: string, messageId: ObjectId): Promise<void> {
    const msg = await this.ctx.col.messages.findOne({ _id: messageId });
    if (!msg) throw notFound('Message');
    await this.assertParticipant(uid, msg.conversationId);
    await this.ctx.col.messages.updateOne({ _id: messageId }, { $addToSet: { deletedFor: uid } });
  }

  /**
   * The sender takes a message back: both sides see a placeholder from now on, and the inbox
   * preview too if it was the latest. No time limit. Only the sender may; anyone else (and a
   * message moderation removed) gets 404. A repeat is a no-op. The content is kept so a report
   * filed later still snapshots it. A push that already went out can't be recalled.
   */
  async unsend(uid: string, messageId: ObjectId): Promise<void> {
    const msg = await this.ctx.col.messages.findOne({ _id: messageId });
    if (!msg || msg.senderId !== uid || msg.removedAt || msg.deletedFor.includes(uid))
      throw notFound('Message');
    if (msg.unsentAt) return;
    const res = await this.ctx.col.messages.updateOne(
      { _id: messageId, unsentAt: null, removedAt: null },
      { $set: { unsentAt: this.ctx.clock.now() } },
    );
    if (!res.modifiedCount) return;
    const conv = await this.ctx.col.conversations.findOneAndUpdate(
      { _id: msg.conversationId, ...isLatest(msg) },
      { $set: { 'lastMessage.text': UNSENT_PREVIEW, 'lastMessage.type': 'text' } },
    );
    const participants =
      conv?.participants ??
      (
        await this.ctx.col.conversations.findOne(
          { _id: msg.conversationId },
          { projection: { participants: 1 } },
        )
      )?.participants ??
      [];
    for (const p of participants)
      this.ctx.realtime.toUser(SOCKET.namespaces.app, p, SOCKET.app.chatMessageUnsent, {
        conversationId: String(msg.conversationId),
        messageId: String(messageId),
      });
  }

  /**
   * Removes a message for both sides after moderation rejected it. If it was the latest one,
   * the conversation preview stops showing it. Returns the sender, or null if already gone.
   */
  async systemRemove(messageId: ObjectId): Promise<string | null> {
    const now = this.ctx.clock.now();
    const msg = await this.ctx.col.messages.findOneAndUpdate(
      { _id: messageId, removedAt: null },
      { $set: { removedAt: now } },
    );
    if (!msg) return null;
    const conv = await this.ctx.col.conversations.findOneAndUpdate(
      { _id: msg.conversationId, ...isLatest(msg) },
      { $set: { 'lastMessage.text': 'Message removed', 'lastMessage.type': 'text' } },
    );
    const participants =
      conv?.participants ??
      (
        await this.ctx.col.conversations.findOne(
          { _id: msg.conversationId },
          { projection: { participants: 1 } },
        )
      )?.participants ??
      [];
    for (const uid of participants)
      this.ctx.realtime.toUser(SOCKET.namespaces.app, uid, SOCKET.app.chatMessageRemoved, {
        conversationId: String(msg.conversationId),
        messageId: String(messageId),
      });
    return msg.senderId;
  }

  async unreadTotal(uid: string): Promise<number> {
    const [row] = await this.ctx.col.conversations
      .aggregate<{ total: number }>([
        { $match: { participants: uid } },
        { $group: { _id: null, total: { $sum: { $ifNull: [`$unread.${uid}`, 0] } } } },
      ])
      .toArray();
    return row?.total ?? 0;
  }

  async isParticipant(uid: string, conversationId: string): Promise<string | null> {
    if (!ObjectId.isValid(conversationId)) return null;
    const conv = await this.ctx.col.conversations.findOne(
      { _id: new ObjectId(conversationId), participants: uid },
      { projection: { participants: 1 } },
    );
    if (!conv) return null;
    return conv.participants[0] === uid ? conv.participants[1] : conv.participants[0];
  }
}
