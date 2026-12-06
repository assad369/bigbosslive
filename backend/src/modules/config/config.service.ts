import { z } from 'zod';
import { MAX_GIFT_RECEIVERS, MAX_VIDEO_SEATS, PHONE_EXEMPT_ROLES } from '@bigboss/shared';
import type { Ctx } from '../../context.js';
import { badRequest } from '../../lib/errors.js';

/**
 * Admin-editable runtime configuration, stored in `app_config` as one document per key.
 * Every key has a zod schema with defaults, so a missing or partial document still yields a
 * complete, valid config — and an admin can never save a value the server cannot read.
 */
export const CONFIG_SCHEMAS = {
  economy: z
    .object({
      /**
       * Share of each gift's diamond value the platform keeps, from every receiver (2% by
       * default). Agency members also pay their agency's commission; nobody else does.
       */
      platformFeeRate: z.number().min(0).max(0.9).default(0.02),
      /** Upper bound applied to any agency's commission rate. */
      maxAgencyRate: z.number().min(0).max(0.5).default(0.1),
      /** Level points per diamond of gifts received (recharges always count 1:1). */
      receivedLevelWeight: z.number().min(0).max(10).default(1),
      /**
       * Withdrawal rates in BDT per 1 lakh (100,000) diamonds, by the agency host's type
       * (`agency_members.hostType`). Only agency hosts withdraw. Keep a withdrawn diamond worth
       * far less than a bought one, or recharge-then-withdraw pays out.
       */
      videoBdtPerLakh: z.number().positive().max(100_000).multipleOf(0.01).default(900),
      audioBdtPerLakh: z.number().positive().max(100_000).multipleOf(0.01).default(800),
      /** Withdrawals are whole multiples of this many diamonds (1 lakh). */
      withdrawStepDiamonds: z.number().int().positive().default(100_000),
      /** Smallest withdrawal, in diamonds; a multiple of `withdrawStepDiamonds`. */
      minWithdrawDiamonds: z.number().int().positive().default(100_000),
      maxGiftQuantity: z.number().int().min(1).max(9999).default(999),
      /** Most receivers in one gift send ("Everyone" in a live is capped here). */
      maxGiftReceivers: z.number().int().min(1).max(MAX_GIFT_RECEIVERS).default(100),
    })
    .superRefine((v, c) => {
      if (v.minWithdrawDiamonds % v.withdrawStepDiamonds !== 0)
        c.addIssue({
          code: 'custom',
          path: ['minWithdrawDiamonds'],
          message: 'The minimum withdrawal must be a whole multiple of the withdrawal step',
        });
    }),
  features: z.object({
    pkEnabled: z.boolean().default(true),
    /**
     * AsadSoft games, everywhere. Off: the app lists none, launch refuses, open sessions are
     * ended and every new stake is refused at the wallet callback (wins still pay).
     */
    gamesEnabled: z.boolean().default(true),
    feedEnabled: z.boolean().default(true),
    audioRoomsEnabled: z.boolean().default(true),
    withdrawalsEnabled: z.boolean().default(true),
    adsEnabled: z.boolean().default(false),
    /** Hosts and room admins play YouTube songs in a live (needs YOUTUBE_API_KEY). */
    youtubeEnabled: z.boolean().default(false),
    /** Viewers drop coin bags into lives (rules: the `coinBags` key). Off stops new bags only. */
    coinBagsEnabled: z.boolean().default(false),
  }),
  app: z.object({
    minSupportedBuild: z
      .object({ android: z.number().int().min(0), ios: z.number().int().min(0) })
      .default({ android: 0, ios: 0 }),
    latestVersion: z.string().default('1.0.0'),
    maintenance: z.boolean().default(false),
    maintenanceMessage: z.string().max(500).default(''),
    supportEmail: z.string().default('developerasad46@gmail.com'),
    // Legal pages are served by link-web on the share-link host (`/legal/*`).
    termsUrl: z.string().default('https://bigbosslive.ctll.online/legal/terms'),
    privacyUrl: z.string().default('https://bigbosslive.ctll.online/legal/privacy'),
    communityGuidelinesUrl: z
      .string()
      .default('https://bigbosslive.ctll.online/legal/community-guidelines'),
    childSafetyUrl: z.string().default('https://bigbosslive.ctll.online/legal/child-safety'),
    deleteAccountUrl: z.string().default('https://bigbosslive.ctll.online/delete-account'),
    /** Display only: a wallet shows one star per this many diamonds (1 lakh by default). */
    diamondsPerStar: z.number().int().positive().default(100_000),
  }),
  live: z.object({
    /** A live room with no heartbeat for this long is closed by the sweeper. */
    staleAfterSec: z.number().int().min(30).max(3600).default(90),
    audioSeatCount: z.number().int().min(2).max(16).default(8),
    /** People on a video stage, host included. */
    videoSeatCount: z.number().int().min(2).max(MAX_VIDEO_SEATS).default(9),
    seatRequestTtlSec: z.number().int().min(10).max(600).default(60),
    followerPushOnGoLive: z.boolean().default(true),
    /** Gifts worth at least this many diamonds are announced in every live room (0 = all). */
    giftBannerMinDiamonds: z.number().int().min(0).max(100_000_000).default(0),
    /**
     * A video live whose host is an agency member ends once their camera has been off this
     * long (checked on the SFU, so a modified app can't hide it). 0 turns the rule off.
     */
    agencyCameraOffEndSec: z.number().int().min(0).max(3600).default(300),
  }),
  moderation: z.object({
    /** Extra words masked in chat, comments, posts and profile text (case-insensitive). */
    blockedWords: z.array(z.string().trim().min(2).max(40)).max(2000).default([]),
    /** Reject text containing phone numbers or URLs (anti-solicitation). */
    blockContactInfo: z.boolean().default(true),
    /**
     * Phone numbers in private messages and in live chat (`modules/moderation/phone-sharing.ts`).
     * Links, messenger handles and e-mails stay blocked either way.
     */
    phoneNumbersInboxEnabled: z.boolean().default(true),
    phoneNumbersLiveEnabled: z.boolean().default(false),
    /** Senders below this level can't share a phone number (exempt roles always can). */
    phoneNumbersMinLevel: z.number().int().min(0).max(1000).default(0),
    /** Staff roles (the token claim) and `platform_moderator` that skip the level rule. */
    phoneNumbersExemptRoles: z
      .array(z.enum(PHONE_EXEMPT_ROLES))
      .max(PHONE_EXEMPT_ROLES.length)
      .default(['superadmin', 'admin', 'moderator', 'platform_moderator']),
  }),
  pk: z.object({
    /** Allowed round lengths. */
    durationsSec: z.array(z.number().int().min(60).max(1800)).min(1).default([60, 180, 300, 600]),
    inviteTtlSec: z.number().int().min(10).max(120).default(30),
    /** A battle is decided by rounds won; it ends early once one host has a majority. */
    maxRounds: z.number().int().min(1).max(10).default(3),
    /** Countdown before each round during which gifts do not score. */
    leadInSec: z.number().int().min(0).max(10).default(3),
    /** Between rounds, the battle ends if no host starts the next round within this time. */
    pauseTimeoutSec: z.number().int().min(10).max(900).default(120),
  }),
  /**
   * Platform moderators (app users with `users.platformModerator`). Private: the app only
   * learns the two switches through `/me.moderation`, and only for people who moderate.
   */
  platformModerators: z.object({
    /**
     * Platform moderators join lives as hidden LiveKit participants: no viewer count, join
     * line or entrance. Turning it off does not reveal one already connected.
     */
    stealthEnabled: z.boolean().default(false),
    /** Platform moderators may take a free seat without the host's approval. */
    selfStageEnabled: z.boolean().default(false),
    /** Account and device bans one platform moderator may issue per hour. */
    banRateLimitPerHour: z.number().int().min(1).max(500).default(30),
  }),
  /**
   * Device walks ("ban with devices", device blocks, automatic walks): how far one may reach.
   * Private. A walk that hits a limit stops as `truncated` and staff can resume it.
   */
  deviceBans: z.object({
    /** Accounts one run may examine. */
    maxUsers: z.number().int().min(1).max(20_000).default(2000),
    /** Devices one run may examine. */
    maxDevices: z.number().int().min(1).max(5000).default(500),
    /** Device hops from where the walk started. */
    maxDepth: z.number().int().min(1).max(10).default(4),
    /** Newest neighbours followed per account or device (a shared phone can have hundreds). */
    fanout: z.number().int().min(1).max(1000).default(200),
    /**
     * How long a ban request may walk before the rest continues in the background (ms). 0
     * hands off after the first batch.
     */
    inlineBudgetMs: z.number().int().min(0).max(60_000).default(5000),
    /**
     * When a banned account signs in on a phone that isn't blocked, block that phone and ban
     * the other accounts on it (never when staff or a platform moderator uses it: flagged).
     */
    autoCascade: z.boolean().default(true),
  }),
  /**
   * AsadSoft games rules (`features.gamesEnabled` is the master switch). Only
   * `liveRoomEnabled` reaches the app, as the `gamesInLive` feature of `/config/app`.
   */
  games: z.object({
    /** Lowest user level allowed to play. A game's own `minLevel` overrides it. */
    minLevel: z.number().int().min(0).max(999).default(0),
    /** Offer games in the live room's Games sheet. */
    liveRoomEnabled: z.boolean().default(true),
    /** List games the player's level doesn't reach yet, with a lock (else hide them). */
    showLocked: z.boolean().default(true),
  }),
  /** Coin bags (`features.coinBagsEnabled`). The app reads them from `/coin-bags/config`. */
  coinBags: z
    .object({
      /** Diamonds a bag can hold (the releaser picks one). */
      amountOptions: z
        .array(z.number().int().min(100).max(100_000_000))
        .min(1)
        .max(8)
        .default([10_000, 50_000, 100_000, 500_000]),
      /** How many people a bag can be split between. */
      shareOptions: z.array(z.number().int().min(1).max(500)).min(1).max(8).default([10, 20, 50]),
      /** Kept by the platform on release, never refunded. */
      feeRate: z.number().min(0).max(0.5).default(0.1),
      /** The smallest share, in diamonds. */
      minShare: z.number().int().min(1).max(1_000_000).default(1),
      /** Countdown before a bag can be grabbed. */
      countdownSec: z.number().int().min(10).max(300).default(30),
      /** How long it can be grabbed; unclaimed shares then go back to the releaser. */
      grabWindowSec: z.number().int().min(30).max(1800).default(180),
      /** Bags running at once across the platform. */
      maxActiveGlobal: z.number().int().min(1).max(500).default(20),
    })
    .superRefine((v, c) => {
      const pool =
        Math.min(...v.amountOptions) - Math.floor(Math.min(...v.amountOptions) * v.feeRate);
      if (pool < Math.max(...v.shareOptions) * v.minShare)
        c.addIssue({
          code: 'custom',
          path: ['amountOptions'],
          message:
            'The smallest amount, after the fee, must cover the most shares × the smallest share',
        });
    }),
  /** YouTube music in lives (`features.youtubeEnabled`). Private: never sent to the app. */
  youtube: z.object({
    /** YouTube's own filter for search results. */
    safeSearch: z.enum(['none', 'moderate', 'strict']).default('moderate'),
    /** ISO country code videos are checked against ('' = no region check). */
    regionCode: z
      .union([z.literal(''), z.string().regex(/^[A-Z]{2}$/, 'A two-letter country code, like BD')])
      .default(''),
    /** Longest song accepted, in seconds. */
    maxDurationSec: z
      .number()
      .int()
      .min(60)
      .max(3 * 3600)
      .default(900),
    /** How long a search is answered from the cache (a search costs 100 of 10,000 daily units). */
    searchCacheSec: z
      .number()
      .int()
      .min(300, 'At least 5 minutes, or the quota runs out')
      .max(7 * 86_400)
      .default(21_600),
    blockedVideoIds: z
      .array(z.string().regex(/^[A-Za-z0-9_-]{11}$/, 'A YouTube video id has 11 characters'))
      .max(5000)
      .default([]),
    blockedChannelIds: z
      .array(z.string().regex(/^UC[A-Za-z0-9_-]{22}$/, 'A channel id starts with UC'))
      .max(5000)
      .default([]),
  }),
} as const;

export type ConfigKey = keyof typeof CONFIG_SCHEMAS;
export type ConfigValue<K extends ConfigKey> = z.output<(typeof CONFIG_SCHEMAS)[K]>;

const CACHE_TTL_MS = 30_000;

export class ConfigService {
  private cache = new Map<ConfigKey, { value: unknown; at: number }>();

  constructor(private readonly ctx: Ctx) {}

  async get<K extends ConfigKey>(key: K): Promise<ConfigValue<K>> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as ConfigValue<K>;
    const doc = await this.ctx.col.appConfig.findOne({ _id: key });
    const parsed = CONFIG_SCHEMAS[key].safeParse(doc?.value ?? {});
    // A stored value that no longer validates (schema evolved) falls back to defaults, loudly.
    if (!parsed.success)
      this.ctx.log.error({ key, issues: parsed.error.issues }, 'stored config invalid');
    const value = (parsed.success ? parsed.data : CONFIG_SCHEMAS[key].parse({})) as ConfigValue<K>;
    this.cache.set(key, { value, at: Date.now() });
    return value;
  }

  async set<K extends ConfigKey>(key: K, input: unknown, adminId: string): Promise<ConfigValue<K>> {
    const parsed = CONFIG_SCHEMAS[key].safeParse(input);
    if (!parsed.success) {
      throw badRequest(
        `Invalid ${key} config`,
        parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    await this.ctx.col.appConfig.updateOne(
      { _id: key },
      { $set: { value: parsed.data, updatedAt: this.ctx.clock.now(), updatedBy: adminId } },
      { upsert: true },
    );
    this.cache.delete(key);
    return parsed.data as ConfigValue<K>;
  }

  async all(): Promise<{ [K in ConfigKey]: ConfigValue<K> }> {
    const keys = Object.keys(CONFIG_SCHEMAS) as ConfigKey[];
    const values = await Promise.all(keys.map((k) => this.get(k)));
    return Object.fromEntries(keys.map((k, i) => [k, values[i]])) as {
      [K in ConfigKey]: ConfigValue<K>;
    };
  }

  invalidate(): void {
    this.cache.clear();
  }
}
