import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { io as connect, type Socket } from 'socket.io-client';
import { SOCKET } from '@bigboss/shared';
import { createApp } from '../src/app.js';
import { attachSocketServer } from '../src/realtime/socket.js';
import { createHarness, tokenFor, type Harness } from './helpers/harness.js';

let h: Harness;
let server: Server;
let url: string;
const sockets: Socket[] = [];

beforeAll(async () => {
  h = await createHarness();
  await h.user('ana');
  await h.user('bo');
  server = createServer(createApp(h.ctx));
  attachSocketServer(h.ctx, server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  sockets.forEach((s) => s.close());
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await h.close();
});

function open(
  uid: string | null,
  namespace = '',
  device: Record<string, string> = {},
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect(`${url}${namespace}`, {
      auth: uid ? { token: tokenFor(uid), ...device } : {},
      transports: ['websocket'],
      reconnection: false,
    });
    sockets.push(s);
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}

describe('socket.io', () => {
  it('rejects unauthenticated handshakes', async () => {
    await expect(open(null)).rejects.toThrow(/unauthorized/);
  });

  it('delivers chat messages to the recipient in real time', async () => {
    const bo = await open('bo');
    const received = new Promise<{ text: string; senderId: string }>((resolve) =>
      bo.on(SOCKET.app.chatMessage, resolve),
    );
    await h.api
      .post('/v1/chat/messages')
      .set(h.as('ana'))
      .send({ toUserId: 'bo', type: 'text', text: 'Live now?' })
      .expect(201);
    expect(await received).toMatchObject({ text: 'Live now?', senderId: 'ana' });
  });

  it('tells both sides when a message is unsent', async () => {
    const ana = await open('ana');
    const bo = await open('bo');
    const sent = await h.api
      .post('/v1/chat/messages')
      .set(h.as('ana'))
      .send({ toUserId: 'bo', type: 'text', text: 'oops' })
      .expect(201);
    const expected = {
      conversationId: sent.body.message.conversationId,
      messageId: sent.body.message.id,
    };
    const toBo = new Promise((resolve) => bo.on(SOCKET.app.chatMessageUnsent, resolve));
    const toAna = new Promise((resolve) => ana.on(SOCKET.app.chatMessageUnsent, resolve));
    await h.api
      .post(`/v1/chat/messages/${sent.body.message.id}/unsend`)
      .set(h.as('ana'))
      .expect(204);
    expect(await toBo).toEqual(expected);
    expect(await toAna).toEqual(expected);
  });

  it('relays typing indicators only between participants', async () => {
    const ana = await open('ana');
    const bo = await open('bo');
    const conv = await h.api.post('/v1/chat/conversations').set(h.as('ana')).send({ userId: 'bo' });
    const typing = new Promise((resolve) => bo.on(SOCKET.app.chatTyping, resolve));
    ana.emit(SOCKET.app.chatTyping, { conversationId: conv.body.id });
    expect(await typing).toEqual({ conversationId: conv.body.id, uid: 'ana' });
  });

  it('pushes live-directory updates to subscribers', async () => {
    const ana = await open('ana');
    ana.emit(SOCKET.app.subscribeRooms);
    await new Promise((r) => setTimeout(r, 50));
    const upserted = new Promise<{ id: string }>((resolve) =>
      ana.on(SOCKET.app.roomUpserted, resolve),
    );
    const res = await h.api.post('/v1/live').set(h.as('bo')).send({ title: 'Going live' });
    expect((await upserted).id).toBe(res.body.room.id);
  });

  it('tells a banned account, closes its sockets, and refuses it after', async () => {
    await h.user('cy');
    const s = await open('cy');
    const told = new Promise<unknown>((resolve) => s.on(SOCKET.app.accountBanned, resolve));
    const closed = new Promise<void>((resolve) => s.on('disconnect', () => resolve()));
    await h.ctx.services.users.ban('cy', { reason: 'Spam', until: null, by: 'admin' });
    expect(await told).toEqual({ reason: 'Spam', until: null, scope: 'account' });
    await closed;
    await expect(open('cy')).rejects.toThrow(/account_banned/);
  });

  it('cuts off every socket on a blocked phone and refuses it after', async () => {
    await h.user('dee');
    await h.user('eve', { adminRole: 'admin' });
    await h.user('fay');
    const key = await h.link('fay', 'phone-sock-1');
    const onPhone = { deviceId: 'phone-sock-1', platform: 'android' };
    // Another account on the same phone, not linked yet: reached through the device room.
    const s = await open('dee', '', onPhone);
    const told = new Promise<unknown>((resolve) => s.on(SOCKET.app.accountBanned, resolve));
    const res = await h.api
      .post(`/v1/admin/devices/${key}/ban`)
      .set(h.as('eve', 'admin'))
      .send({ reason: 'Fraud phone', days: null });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await told).toMatchObject({ reason: 'Fraud phone', scope: 'device' });
    await expect(open('dee', '', onPhone)).rejects.toThrow(/device_banned/);
    await expect(open('dee')).resolves.toBeTruthy();
  });

  it('turns away users not on the maintenance list while maintenance is on', async () => {
    await h.ctx.services.maintenance.add(['ana'], 'admin');
    await h.ctx.services.config.set('app', { maintenance: true }, 'admin');
    try {
      await expect(open('bo')).rejects.toThrow(/maintenance/);
      await expect(open('ana')).resolves.toBeTruthy();
    } finally {
      await h.ctx.services.config.set('app', { maintenance: false }, 'admin');
    }
  });
});
