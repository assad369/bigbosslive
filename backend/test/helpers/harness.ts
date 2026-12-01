import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import supertest from 'supertest';
import { inject } from 'vitest';
import { CURRENT_TERMS_VERSION, type AdminRole } from '@bigboss/shared';
import { createApp } from '../../src/app.js';
import { buildContext } from '../../src/bootstrap.js';
import { loadEnv } from '../../src/config/env.js';
import type { Ctx } from '../../src/context.js';
import { ensureIndexes } from '../../src/db/indexes.js';
import { wrapDb } from '../../src/db/mongo.js';
import type { UserDoc } from '../../src/db/schema.js';
import {
  NoEmailLoginError,
  type AuthProvider,
  type PushGateway,
  type PushMessage,
} from '../../src/infra/firebase.js';
import type {
  AsadSoftGame,
  AsadSoftGateway,
  AsadSoftLaunch,
  AsadSoftLaunchInput,
  AsadSoftPurchase,
} from '../../src/infra/asadsoft.js';
import type { IapGateway } from '../../src/infra/iap.js';
import type { LiveKitGateway, TokenRequest } from '../../src/infra/livekit.js';
import {
  InvalidWebhookSignatureError,
  ModerationUnavailableError,
  type ModerationRequest,
  type ModerationVerdict,
  type SightGuardGateway,
  type WebhookEvent,
} from '../../src/infra/sightguard.js';
import {
  isOwnUploadUrl,
  isPlatformAssetUrl,
  uploadHeaders,
  type PresignUploadOptions,
  type StorageGateway,
} from '../../src/infra/storage.js';
import {
  youtubeQuota,
  youtubeUnavailable,
  type YouTubeGateway,
  type YtSearchPage,
  type YtVideo,
} from '../../src/infra/youtube.js';
import { InlineJobQueue } from '../../src/jobs/queue.js';
import { deviceKeysOf } from '../../src/lib/device-identity.js';
import { jobHandlers } from '../../src/jobs/scheduler.js';
import { createLogger } from '../../src/lib/logger.js';
import type { Clock } from '../../src/lib/time.js';

/** Controllable clock. Starts at a fixed instant so tests are deterministic. */
export class TestClock implements Clock {
  private t = new Date('2026-03-15T12:00:00.000Z').getTime();
  now() {
    return new Date(this.t);
  }
  advance(seconds: number) {
    this.t += seconds * 1000;
  }
  set(date: Date) {
    this.t = date.getTime();
  }
}

/** Token format understood by the fake verifier: `test:<uid>` or `test:<uid>:<adminRole>`. */
export const tokenFor = (uid: string, role?: AdminRole) => `test:${uid}${role ? `:${role}` : ''}`;

export class FakeAuth implements AuthProvider {
  roles = new Map<string, AdminRole | null>();
  revoked: string[] = [];
  deleted: string[] = [];
  async verifyIdToken(token: string) {
    const [prefix, uid, role] = token.split(':');
    if (prefix !== 'test' || !uid) throw new Error('bad token');
    const claim = this.roles.has(uid)
      ? this.roles.get(uid)!
      : ((role as AdminRole | undefined) ?? null);
    return {
      uid,
      email: `${uid}@example.com`,
      phone: null,
      name: `User ${uid}`,
      picture: null,
      adminRole: claim,
    };
  }
  async setAdminRole(uid: string, role: AdminRole | null) {
    this.roles.set(uid, role);
  }
  passwords = new Map<string, string>();
  /** Accounts without an email sign-in. */
  noEmail = new Set<string>();
  async setPassword(uid: string, password: string) {
    if (this.noEmail.has(uid)) throw new NoEmailLoginError();
    this.passwords.set(uid, password);
    this.revoked.push(uid);
  }
  async revokeSessions(uid: string) {
    this.revoked.push(uid);
  }
  async deleteUser(uid: string) {
    this.deleted.push(uid);
  }
}

export class FakeLiveKit implements LiveKitGateway {
  readonly url = 'wss://livekit.test';
  tokens: TokenRequest[] = [];
  data: { room: string; topic: string; payload: unknown; identities?: string[] }[] = [];
  removed: { room: string; identity: string }[] = [];
  permissions: {
    room: string;
    identity: string;
    canPublish: boolean;
    hidden: boolean;
    metadata?: Record<string, unknown>;
  }[] = [];
  mutes: { room: string; identity: string; kind: 'audio' | 'video'; muted: boolean }[] = [];
  deletedRooms: string[] = [];
  forwards: { src: string; identity: string; dest: string; active: boolean }[] = [];
  webhookEvent: unknown = null;
  /** Who `listParticipants` reports per room; a room missing here throws (LiveKit outage). */
  connected = new Map<string, Set<string>>();
  /** `cameraState` per `room/identity`; `error` throws (LiveKit outage). Default `on`. */
  cameras = new Map<string, 'on' | 'off' | 'absent' | 'error'>();

  async createToken(req: TokenRequest) {
    this.tokens.push(req);
    return `lk-token-${req.identity}-${req.room}`;
  }
  async sendData(room: string, topic: string, payload: unknown, identities?: string[]) {
    this.data.push({ room, topic, payload, ...(identities ? { identities } : {}) });
  }
  async removeParticipant(room: string, identity: string) {
    this.removed.push({ room, identity });
  }
  async listParticipants(room: string) {
    const ids = this.connected.get(room);
    if (!ids) throw new Error('livekit unavailable');
    return [...ids];
  }
  async updateParticipant(
    room: string,
    identity: string,
    update: { canPublish: boolean; hidden: boolean; metadata?: Record<string, unknown> },
  ) {
    this.permissions.push({ room, identity, ...update });
  }
  async muteTracks(room: string, identity: string, kind: 'audio' | 'video', muted: boolean) {
    this.mutes.push({ room, identity, kind, muted });
  }
  async cameraState(room: string, identity: string) {
    const state = this.cameras.get(`${room}/${identity}`) ?? 'on';
    if (state === 'error') throw new Error('livekit unavailable');
    return state;
  }
  async deleteRoom(room: string) {
    this.deletedRooms.push(room);
  }
  async forwardParticipant(src: string, identity: string, dest: string) {
    this.forwards.push({ src, identity, dest, active: true });
  }
  async unforwardParticipant(src: string, identity: string, dest: string) {
    this.forwards.push({ src, identity, dest, active: false });
  }
  async receiveWebhook(body: string, auth: string | undefined) {
    if (auth !== 'valid-signature') throw new Error('bad signature');
    return JSON.parse(body);
  }
  topics(topic: string) {
    return this.data.filter((d) => d.topic === topic);
  }
}

export class FakePush implements PushGateway {
  sent: { tokens: string[]; message: PushMessage }[] = [];
  invalid = new Set<string>();
  async sendToTokens(tokens: string[], message: PushMessage) {
    this.sent.push({ tokens, message });
    const invalidTokens = tokens.filter((t) => this.invalid.has(t));
    return {
      successCount: tokens.length - invalidTokens.length,
      failureCount: invalidTokens.length,
      invalidTokens,
    };
  }
}

export const fakeStorage: StorageGateway & {
  last?: PresignUploadOptions;
  corsOrigins?: string[];
  /** Every `deleteOwnerUploads` call, in order. */
  erased: { ownerId: string; folders: string[]; keep: string[] }[];
} = {
  erased: [],
  async presignUpload(opts) {
    fakeStorage.last = opts;
    const key = `${opts.folder}/${opts.ownerId}/${randomUUID()}.${opts.ext}`;
    return {
      uploadUrl: `https://s3.test/${key}?sig=1`,
      publicUrl: `https://cdn.test/${key}`,
      key,
      expiresIn: 300,
      headers: uploadHeaders(opts),
    };
  },
  isOwnUpload: async (url, folder, ownerId) =>
    isOwnUploadUrl('https://cdn.test', url, folder, ownerId),
  isPlatformAsset: async (url) => isPlatformAssetUrl('https://cdn.test', url),
  async deleteOwnerUploads(ownerId, folders, keep) {
    fakeStorage.erased.push({ ownerId, folders, keep: [...keep] });
    return 0;
  },
  verify: async () => undefined,
  async applyCors(origins) {
    fakeStorage.corsOrigins = origins;
  },
};

/**
 * Scripted SightGuard. Content listed in `verdicts` (by text or URL) gets that verdict, the
 * rest is allowed. `outage` makes every check fail as unavailable. Webhooks verify when the
 * `sightguard-signature` header is `valid-signature`.
 */
export class FakeSightGuard implements SightGuardGateway {
  enabled = true;
  liveEnabled = true;
  /** `refused`: a non-retryable error, as for a revoked key or a missing scope. */
  outage: false | 'down' | 'invalid_media' | 'refused' = false;
  verdicts = new Map<string, ModerationVerdict>();
  checks: { kind: 'text' | 'image'; content: string; req: ModerationRequest }[] = [];
  videos: { url: string; req: ModerationRequest }[] = [];
  live: { op: 'start' | 'end'; room: string; hostIdentity?: string }[] = [];

  reject(content: string, ...categories: string[]) {
    this.verdicts.set(content, { decision: 'reject', categories });
  }
  reset() {
    this.enabled = true;
    this.liveEnabled = true;
    this.outage = false;
    this.verdicts.clear();
    this.checks = [];
    this.videos = [];
    this.live = [];
  }
  private verdict(kind: 'text' | 'image', content: string, req: ModerationRequest) {
    this.checks.push({ kind, content, req });
    if (this.outage === 'refused') throw new Error('403 forbidden: missing scope');
    if (this.outage) throw new ModerationUnavailableError('down', this.outage === 'invalid_media');
    return this.verdicts.get(content) ?? { decision: 'allow' as const, categories: [] };
  }
  async moderateText(text: string, req: ModerationRequest) {
    return this.verdict('text', text, req);
  }
  async moderateImageUrl(url: string, req: ModerationRequest) {
    return this.verdict('image', url, req);
  }
  async submitVideo(url: string, req: ModerationRequest) {
    if (this.outage) throw new ModerationUnavailableError('down');
    this.videos.push({ url, req });
  }
  async startLive(input: { room: string; hostIdentity: string }) {
    if (this.outage) throw new ModerationUnavailableError('down');
    this.live.push({ op: 'start', room: input.room, hostIdentity: input.hostIdentity });
  }
  async endLive(room: string) {
    if (this.outage) throw new ModerationUnavailableError('down');
    this.live.push({ op: 'end', room });
  }
  verifyWebhook(
    rawBody: string | Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): WebhookEvent {
    if (headers['sightguard-signature'] !== 'valid-signature')
      throw new InvalidWebhookSignatureError('signature mismatch');
    return JSON.parse(rawBody.toString()) as WebhookEvent;
  }
}

export class FakeIap implements IapGateway {
  google = new Map<string, { productId: string; orderId: string }>();
  apple = new Map<string, { productId: string }>();
  consumed: string[] = [];
  async verifyGoogle(productId: string, token: string) {
    const p = this.google.get(token);
    if (!p || p.productId !== productId) throw Object.assign(new Error('invalid'), { status: 402 });
    return { store: 'google' as const, productId, transactionId: p.orderId };
  }
  async consumeGoogle(_productId: string, token: string) {
    this.consumed.push(token);
  }
  async verifyApple(transactionId: string) {
    const p = this.apple.get(transactionId);
    if (!p) throw new Error('invalid');
    return { store: 'apple' as const, productId: p.productId, transactionId };
  }
}

/** Test values for the AsadSoft env: launch and the wallet callbacks are configured. */
export const ASADSOFT_TEST_ENV = {
  ASADSOFT_API_URL: 'https://asadsoft.test/api/v1',
  ASADSOFT_API_KEY: 'ask_live_test_key',
  ASADSOFT_API_SECRET: 'test-operator-api-secret-0123456789',
  ASADSOFT_WALLET_TOKEN: 'test-wallet-token-0123456789abcdef',
};

/** In-memory AsadSoft. Set `failWith` to make launch and listGames throw it. */
export class FakeAsadSoft implements AsadSoftGateway {
  configured = true;
  games: AsadSoftGame[] = [
    {
      gameId: 'greedy-star2',
      name: 'Greedy Star 2',
      category: 'casual',
      thumbnailUrl: null,
      sortOrder: 1,
    },
    {
      gameId: 'royal-teen-patti',
      name: 'Royal Teen Patti',
      category: 'card',
      thumbnailUrl: null,
      sortOrder: 2,
    },
  ];
  readonly launches: AsadSoftLaunchInput[] = [];
  readonly ended: { sessionId: string; token: string }[] = [];
  readonly purchases: AsadSoftPurchase[] = [];
  failWith: Error | null = null;
  private seq = 0;

  async listGames() {
    if (this.failWith) throw this.failWith;
    return this.games;
  }
  async launch(input: AsadSoftLaunchInput): Promise<AsadSoftLaunch> {
    if (this.failWith) throw this.failWith;
    this.launches.push(input);
    const sessionId = `sess-${++this.seq}`;
    return {
      sessionId,
      gameUrl: `https://games.asadsoft.test/${input.gameId}/?token=jwt-${sessionId}&lang=${input.language}`,
      expiresAt: new Date(Date.now() + 4 * 3600_000),
    };
  }
  async endSession(sessionId: string, token: string) {
    this.ended.push({ sessionId, token });
  }
  async reportPurchases(rows: AsadSoftPurchase[]) {
    this.purchases.push(...rows);
    return { recorded: rows.length, duplicates: 0 };
  }
}

/** In-memory YouTube. `failing` simulates an outage, `quota` a spent quota. */
export class FakeYouTube implements YouTubeGateway {
  configured = true;
  readonly videosById = new Map<string, YtVideo>();
  /** Query → ids, in result order. */
  readonly results = new Map<string, string[]>();
  readonly calls: { method: 'search' | 'videos'; arg: string }[] = [];
  failing = false;
  quota = false;

  add(v: Partial<YtVideo> & { videoId: string }): YtVideo {
    const video: YtVideo = {
      title: `Song ${v.videoId}`,
      channel: 'Channel',
      channelId: 'UC_channel',
      durationSec: 200,
      embeddable: true,
      privacyStatus: 'public',
      liveBroadcastContent: 'none',
      ageRestricted: false,
      regionAllowed: null,
      regionBlocked: null,
      ...v,
    };
    this.videosById.set(video.videoId, video);
    return video;
  }

  private check() {
    if (!this.configured || this.failing) throw youtubeUnavailable();
    if (this.quota) throw youtubeQuota();
  }

  async search(q: string): Promise<YtSearchPage> {
    this.check();
    this.calls.push({ method: 'search', arg: q });
    return { ids: this.results.get(q) ?? [], nextPageToken: null };
  }

  async videos(ids: readonly string[]): Promise<YtVideo[]> {
    this.check();
    this.calls.push({ method: 'videos', arg: ids.join(',') });
    return ids.map((id) => this.videosById.get(id)).filter((v): v is YtVideo => v !== undefined);
  }
}

export interface Harness {
  ctx: Ctx;
  api: ReturnType<typeof supertest>;
  clock: TestClock;
  auth: FakeAuth;
  livekit: FakeLiveKit;
  push: FakePush;
  iap: FakeIap;
  sightguard: FakeSightGuard;
  youtube: FakeYouTube;
  asadsoft: FakeAsadSoft;
  jobs: InlineJobQueue;
  client: MongoClient;
  /** Insert a user directly (bypassing the API) with optional overrides. */
  user(uid: string, overrides?: DeepPartial<UserDoc>): Promise<UserDoc>;
  /**
   * Record that `uid` signed in on the phone with this install id (and platform id), as
   * `/auth/session` would. Returns the device key.
   */
  link(
    uid: string,
    installId: string,
    opts?: { platformId?: string; platform?: string },
  ): Promise<string>;
  as(uid: string, role?: AdminRole): { Authorization: string };
  close(): Promise<void>;
}

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? (T[K] extends Date ? T[K] : DeepPartial<T[K]>) : T[K];
};

let shortIdSeq = 20_000_000;
export const ADULT_BIRTHDAY = new Date('1990-01-01T00:00:00Z');

export async function createHarness(): Promise<Harness> {
  const uri = inject('mongoUri');
  const client = new MongoClient(uri);
  await client.connect();
  const db = wrapDb(client, `bb_test_${randomUUID().replace(/-/g, '').slice(0, 16)}`);
  await ensureIndexes(db);

  const env = loadEnv({
    NODE_ENV: 'test',
    MONGODB_URI: uri,
    LOG_LEVEL: 'silent',
    AGENCY_RESET_TIMEZONE: 'UTC',
    GAMES_REPORT_TIMEZONE: 'UTC',
    ...ASADSOFT_TEST_ENV,
  });
  const log = createLogger({ level: process.env.LOG_LEVEL ?? 'silent' });
  const clock = new TestClock();
  const auth = new FakeAuth();
  const livekit = new FakeLiveKit();
  const push = new FakePush();
  const iap = new FakeIap();
  const sightguard = new FakeSightGuard();
  const youtube = new FakeYouTube();
  const asadsoft = new FakeAsadSoft();
  const jobs = new InlineJobQueue(log);

  const ctx = buildContext({
    env,
    log,
    db,
    redis: null,
    auth,
    livekit,
    push,
    storage: fakeStorage,
    iap,
    sightguard,
    youtube,
    asadsoft,
    jobs,
    clock,
  });
  jobs.setHandlers(jobHandlers(ctx));
  const app = createApp(ctx);

  const user = async (uid: string, o: DeepPartial<UserDoc> = {}): Promise<UserDoc> => {
    const now = clock.now();
    const doc: UserDoc = {
      _id: uid,
      shortId: o.shortId ?? String(shortIdSeq++),
      displayName: o.displayName ?? `User ${uid}`,
      displayNameLower: (o.displayName ?? `User ${uid}`).toLowerCase(),
      avatarUrl: null,
      bio: '',
      gender: null,
      // Adults who accepted the current terms, unless a test says otherwise.
      birthday: 'birthday' in o ? ((o.birthday as Date | null) ?? null) : ADULT_BIRTHDAY,
      termsAcceptedVersion:
        'termsAcceptedVersion' in o ? (o.termsAcceptedVersion ?? null) : CURRENT_TERMS_VERSION,
      termsAcceptedAt: now,
      country: o.country ?? 'BD',
      email: null,
      phone: null,
      status: o.status ?? 'active',
      ban: null,
      adminRole: o.adminRole ?? null,
      platformModerator: (o.platformModerator as UserDoc['platformModerator']) ?? null,
      isAgent: o.isAgent ?? false,
      wallet: { diamonds: 0, agentStock: 0, ...o.wallet },
      stats: {
        followers: 0,
        following: 0,
        totalRecharged: 0,
        totalReceived: 0,
        totalSent: 0,
        liveSeconds: 0,
        ...o.stats,
      },
      level: { level: 0, points: 0, ...o.level },
      vip: { tier: 0, expiresAt: null, ...o.vip } as UserDoc['vip'],
      equipped: {
        frameId: null,
        entryAnimationId: null,
        frameUrl: null,
        frameFormat: 'none',
      },
      agencyId: null,
      liveRoomId: null,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      deletedAt: null,
    };
    await db.col.users.insertOne(doc);
    return doc;
  };

  return {
    ctx,
    api: supertest(app),
    clock,
    auth,
    livekit,
    push,
    iap,
    sightguard,
    youtube,
    asadsoft,
    jobs,
    client,
    user,
    async link(uid, installId, opts = {}) {
      const device = deviceKeysOf({ installId, platform: 'android', ...opts });
      if (!device.deviceKey) throw new Error(`unusable test device id ${installId}`);
      await ctx.services.devices.record(uid, device, 'session', { model: 'Test Phone' });
      return device.deviceKey;
    },
    as: (uid, role) => ({ Authorization: `Bearer ${tokenFor(uid, role)}` }),
    async close() {
      await jobs.drain();
      await db.db.dropDatabase();
      await client.close();
    },
  };
}

let keySeq = 0;
/** Fresh idempotency key. */
export const key = () => `test-key-${Date.now()}-${keySeq++}`;
