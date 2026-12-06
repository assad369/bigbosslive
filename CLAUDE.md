# CLAUDE.md

Guidance for anyone (human or agent) changing this repository. Read the relevant section before
touching money, live rooms, PK or games: those rules exist because the naive version is wrong.

## Layout

npm workspaces: `packages/shared`, `backend`, `admin`, `link-web`. The Flutter app in `app/` is
separate (pub). `packages/shared` must be built (`npm run build:shared`) before the others
typecheck. It holds the API types, `SOCKET` and `LIVEKIT_TOPICS` names, and the colour tokens.

## Commands

```bash
npm run lint | format:check | typecheck
npm test -w backend                      # MONGOMS_SYSTEM_BINARY=/path/to/mongod to skip the download
npm run dev:backend | dev:admin | dev:link
npm test -w link-web                     # node:test via tsx
cd app && flutter analyze && flutter test && dart format lib test
```

## Backend conventions (`backend/src`)

- **Layering:** `routes/*` (HTTP, validation, auth) → `modules/<domain>/*.service.ts` (business
  rules) → MongoDB via `ctx.col.<collection>`. Services reach each other through `ctx.services`,
  resolved at call time, so there are no import cycles.
- **Validation:** every body/query/param goes through zod (`parseBody/parseQuery/parseParams` in
  `lib/http.ts`). Express 5's `req.query` is read-only, so parse it and never assign to it.
- **Errors:** throw `AppError` helpers from `lib/errors.ts`. Anything else becomes a generic 500.
- **Auth:** `requireAuth` (Firebase ID token → user doc → account ban and device-ban checks,
  see "Device bans"). Admin access
  comes from the **token's** `adminRole` custom claim, never the Mongo mirror. Permissions live
  in `middleware/rbac.ts` (`PERMISSIONS`). Every admin write calls `audit(...)`.
- **Admin passwords:** an admin changes their own in the dashboard (profile menu), where Firebase
  re-authenticates with the current password client-side. A superadmin sets another admin's
  password with `POST /admin/admins/:uid/password` (`auth.setPassword`, which revokes their
  sessions). It never targets yourself or a non-admin, and the audit row has no payload.
- **Routers mounted at `/v1`** must scope `requireAuth` to their own prefixes
  (`r.use(['/gifts', …], requireAuth(ctx))`), or unknown routes turn into 401s instead of 404s.
- **Infra is behind interfaces** (`infra/*`): Firebase auth, FCM, LiveKit, S3, IAP. Tests swap in
  fakes (`test/helpers/harness.ts`). Never call an SDK directly from a service.
- **Storage settings:** R2 credentials are editable at `/admin/storage` (`config.manage` plus the
  `X-Admin-Passcode` header, matched against `STORAGE_SETTINGS_PASSCODE`, with failed guesses
  rate limited). They live in `app_config._id: 'storage'`, outside `CONFIG_SCHEMAS`, and override
  env `S3_*`. The secret is never returned or written to the audit log.
- **Maintenance mode:** while `app.maintenance` is on, only uids on the admin's list
  (`app_config._id: 'maintenance_access'`, outside `CONFIG_SCHEMAS`, `MaintenanceService`)
  get through. `requireAuth` answers everyone else with 503 `maintenance`, and so do the
  socket handshake and `/auth/session`. The admin router opts out (`duringMaintenance`), and
  `/auth/session` lets admin-claim tokens through for the dashboard. Staff get no app pass.
  The app gates on `me.maintenanceAccess`, and `ApiClient.onMaintenance` reacts to a 503
  arriving mid-session.
- **Time:** use `ctx.clock.now()`, never `new Date()`, in anything a test may need to control.
- **Pagination:** cursor lists sort `{ field: -1, _id: -1 }` and filter with `afterCursor()`.
  The `_id` tiebreak is required, because rows sharing a timestamp would otherwise be skipped.
- **Short IDs:** new accounts are numbered from `FIRST_SHORT_ID` (200) on the
  `user_short_id_v2` counter. Older accounts keep their 8-digit ids. Anything that accepts a
  short id uses `SHORT_ID_PATTERN` (1–12 digits) and resolves it with `users.resolve()`, which
  also accepts a uid. Admins assign ids (`setShortId`) matching `ASSIGNABLE_SHORT_ID_PATTERN`:
  from 1 upward, no `0` and no leading zero, so `1` and `01` never both exist.

## Money and invariants (read before changing)

- **Every balance change goes through `WalletService.debit/credit`** inside a transaction
  (`ctx.db.withTransaction`). Each writes a conditional `$inc` (it can never go negative) plus a
  `ledger` row. Nothing else may `$inc` a `wallet.*` field.
- **Idempotency:** gifts (`gift_transactions.idempotencyKey`), recharges, withdrawals,
  and VIP/cosmetic purchases (`lib/idempotency.ts` `once()`) are keyed by a client
  `Idempotency-Key`, scoped to the user. A retry returns the original result. Unique indexes are
  the guard, not read-then-write.
- **Level rule:** points = `stats.totalRecharged` + ⌊`stats.totalReceived` × `receivedLevelWeight`⌋.
  Only recharges (agent/admin/IAP) and gifts *received* move level. Gifts sent, game bets,
  purchases, agency commission and admin corrections (`wallet.adjust`) must **not**. Recalculate
  inside the same transaction that moved the counter. Thresholds live in `level_configs`.
- **One currency:** diamonds (`wallet.diamonds`) are bought, spent, earned and withdrawn.
  There are no beans. `agent_stock` is only an agent's resale inventory.
- **Diamond amounts are shown without thousands separators** (`1234567`): `Fmt.diamonds` in
  the app, `diamonds()` / `<Money unit="diamonds">` in the admin (`StatCard plain`, since
  antd's `Statistic` regroups digits). `Fmt.full` / `num()` stay for stars, points and counts.
- **Money is BDT (৳) only.** There is no USD anywhere: payouts (`amountBdt`) and package
  fallback prices (`priceBdt`) are taka, shown with lakh grouping by `Fmt.bdt` in the app and
  `bdt()` / `<Money unit="bdt">` in the admin (`৳1,00,000`). Store prices come from the store,
  in the buyer's currency. Migration `2026-11-30-bdt-withdrawals` (`scripts/bdt-withdrawals.ts`)
  moved old dollar figures to `legacyAmountUsd`, which the API never returns.
- **Gift split:** receiver diamonds = cost − platform fee − agency fee. The platform fee
  (`economy.platformFeeRate`, 2% by default) applies to every receiver. Only a member of an
  active agency pays the agency fee, whose rate is capped by `economy.maxAgencyRate`, so a
  non-member loses the platform fee alone. The agency owner's commission is credited in the same
  transaction. PK scoring and broadcasts run *after* commit and must not fail the gift.
- **Withdrawals** move diamonds out at request time (a hold). Rejection releases them. At most one
  pending request per user (partial unique index).
  - **Agency hosts only** (an `agency_members` row; the owner isn't one): others get 403
    `withdrawal_agency_only`, a member with no `hostType` 403 `withdrawal_host_type_missing`.
  - **Whole lakhs:** `diamonds` must be a multiple of `economy.withdrawStepDiamonds` (100000),
    else 400 `withdrawal_not_round`; `minWithdrawDiamonds` must itself be a whole step.
  - **Rate per lakh by host type:** `economy.videoBdtPerLakh` (900) / `audioBdtPerLakh` (800).
    `amountBdt = bdtPayout(diamonds, rate)` (shared, integer paisa, rounded down); the row
    snapshots `bdtPerLakh` and `hostType`.
  - One rule (`withdrawalTerms`) feeds both `GET /withdrawals/quote` (the app's Withdraw screen)
    and the request, so they can't disagree. PayPal is gone (dollars); legacy rows keep it.
  - Any diamond a host holds can be withdrawn, bought ones included, so the rates must keep a
    withdrawn diamond worth far less than a recharged one.
- **After commit:** side effects that must not run for a rolled-back write go through
  `onCommit(session, fn)` (`lib/after-commit.ts`). `WalletService` uses it to push seated
  users' new balances to their live room (`publishSeatBalances`).

## Host agencies

- The owner is `agencies.ownerId` and never a member row. Members are `role: 'host' | 'admin'`.
  `AgenciesService.actor()` gates every `/agencies/mine/*` call. Owner-only actions are
  settings, roles, lock and targets. Agency admins handle applications, invitations and plain
  hosts.
- Hosts join only with consent: an application they send, or an invitation they accept.
  `addMemberIn` cancels the user's other pending applications and invitations in the same
  transaction. An agency owner can't be a host anywhere.
- A locked host can't `leave`. Only platform staff unlock (`/admin/agencies/:id/members/:uid/unlock`).
- Counters move inside the gift transaction (`recordEarnings`): the member's period and lifetime,
  `agency_daily_stats`, and the agency's own `period`/`lifetime`. A stale `period.key` reads as
  zero and is rolled forward, never back. Live time is split across zoned days.
- The home ranking (`/agencies/top`) sorts by this month's agency diamonds. It is cached for 15 s
  and dropped on create, update and monthly reset.
- Every agency action writes `agency_audit`.
- Members join **locked** (`addMemberIn`, audited as a `system` `host_locked`). Migration
  `2026-11-10-agency-members-locked` locked the members who joined before.
- Agency members (hosts and agency admins, anyone with `users.agencyId`) can't send gifts:
  `GiftsService.send` answers 403 `agency_member_gift_blocked` before anything is charged.
  The owner has no `agencyId` and still gifts. The app's gift panel shows the block, and the
  join flows say both rules first (`confirmAgencyJoin`).
- **Host type** (`agency_members.hostType`, `video` | `audio`) sets the withdrawal rate. The
  host picks it in `confirmAgencyJoin` (it returns the type) when applying (`hostType` on the
  request, copied at approval) or accepting an invitation; staff pick it when adding a member.
  Only platform staff change it (`PUT /admin/agencies/:id/members/:uid/host-type`, audited and
  `agency_audit` `host_type_set`); owners and agency admins can't. Older apps send none, and
  members from before have none: they can't withdraw until staff set it.
- **Staff gift lock** (`users.giftBlock`, `gifts.block`: moderators and admins): `POST/DELETE
  /admin/users/:uid/gift-block` (reason 3–200, audited `user.gift_block` / `gift_unblock`).
  `GiftsService.send` answers 403 `gift_send_blocked` before anything is charged, and coin bag
  release is refused too. Receiving is unaffected. `/me.giftSendBlocked` drives the gift panel.

## Tier packages (VIP / VVIP / Crown / King) & cosmetics

- **Tiers:** `vipTier` 1/2/3/4 = VIP/VVIP/Crown/King (`VIP_TIERS`; King moved from 3 to 4 in
  migration `2026-11-10-tier-packages`). Higher tiers sort first in viewer lists and on the
  Popular tab (`liveRooms.hostVipTier`).
- **Model:** a tier package (`tier_packages`, `TierPackagesService` in `modules/vip`) is badge
  artwork sold for `durationDays`.
  - A user may own many (`user_tier_packages`, one row per package; buying again extends it) and
    wears one at a time.
  - The worn one is `users.vip` = `{ tier, expiresAt, packageId, badge }`, and that sets their
    tier. Any owned, unexpired package may be worn, a lower tier included.
  - `TierPackagesService` is the only writer of `users.vip`. Each write (`writeSlot`) also
    re-ranks the host's live room and, after commit, re-mints their LiveKit metadata
    (`LiveService.refreshIdentity`).
- **Expiry and edits:**
  - `activeVipTier()` / `activeBadge()` ignore an expired slot, and the hourly `store.sweep`
    clears it and drops the room rank.
  - A package's `tier` never changes after creation.
  - Editing the artwork re-syncs `vip.badge` on everyone wearing it.
  - A package is deleted only while nobody holds it. Otherwise it is deactivated, and grants may
    still use it.
- **The badge:** three renditions in their own fields (`badge.imageUrl/svgaUrl/mp4Url`, plus
  `blendMode`). Each URL's extension must match its field (`checkBadge`); an extensionless URL
  keeps its slot. Briefs, LiveKit metadata, PK hosts and room hosts carry `badge`.
- **App rendering:** `TierBadgeView` (`core/widgets/tier_badge.dart`) plays MP4 > SVGA > image.
  - Every failure falls to the next rendition.
  - MP4s are muted, looping, `mixWithOthers`, played from `TierBadgeVideoCache`, and metered by
    `VideoBadgeBudget` (6 at once, 3 while a live room is connected).
  - `additive` is a luminance-to-alpha `ColorFiltered`.
  - `BBAvatar` draws the badge at the photo's bottom-right (`AvatarBadgeSlot`: `size × 0.36`,
    none below 28). Chat rows show it inline (`InlineTierBadge`) with `showBadge: false` on the
    avatar, so it never appears twice. Tier pills and tints come from `VipTier`
    (`core/vip_tier.dart`).
- **Purchase:** idempotent (`once()`, scope `tier_package`) and debited as `vip_purchase`, so it
  never moves level.
- **Admin:** grants (`POST /admin/users/:uid/tier-packages`) are keyed by `Idempotency-Key`,
  scoped to the admin, audited once, free, and worn at once.
- **No tier frame or tier entrance effect:** tiers carry neither. `resolveFrame()` is the
  equipped store frame only, never read from `equipped` directly. The entrance effect at
  `/join` is the equipped entry animation only. The app plays effects via `EffectView`.
- **The decoration library (`cosmetics`):**
  - It is unlimited and paged in the admin.
  - A decoration with `vipIncluded` is a tier perk: holders of `vipTierRequired`+ wear it free
    without an ownership row, and it can't be bought.
  - Equipping records `equipped.<slot>VipTier` (0 = owned, else the entitling tier) and
    `equipped.<slot>ExpiresAt` (the ownership's expiry, null when worn through a tier).
    Readers go through `slotWearable()` (`resolveFrame()`, `resolveRoomBackground()`,
    `entryEffectFor()`), which drops an item the moment its tier lapses **or its ownership
    expires**, before `store.sweep` clears the slot. Buying or granting more days re-syncs
    the slot's expiry.
- **Slots:** `frame`, `entry_animation` and `room_background` (`EQUIPPABLE_COSMETIC_TYPES`).
  An equipped background is snapshotted onto the host's room as `decorBackgroundUrl` at
  go-live and on every change; a background the host sets for one live (`backgroundUrl`)
  still wins (`effectiveBackground`). `chat_bubble` has no design yet: it is left out of the
  app's store and wardrobe (`STORE_COSMETIC_TYPES`) and the admin can't create new ones.
- **Equip** (`StoreService.equip`) reads ownership and writes the slot in one transaction.
  Every equip, unequip, grant, revoke, edit and sweep re-mints live identity
  (`LiveService.refreshIdentities`, only for users live or watching now).
- **`store.sweep`** queries the users' own slots (`*ExpiresAt`, `*VipTier`) in batches.
  It never scans `user_cosmetics`, whose expired rows are kept: re-reading the same oldest
  batch is how it used to stall.
- **App store:** `GET /store/items` carries the caller's `owned` / `ownedUntil` / `equipped`.
  Tiles show Equipped / Owned; an owned item opens Equip / Take off / Extend; a tier-locked
  item sends to `/vip` instead of the buy dialog. Equip and unequip share one busy key per
  slot (`equip:<type>`) across the store tabs and Mine.
- **Editing a decoration:**
  - It re-syncs its wearers (`syncEquipped`).
  - Its type never changes.
  - Frames can't be MP4 (`FRAME_FORMATS`), and the format must match the file's extension.
- **Decoration grants** (`/admin/users/:uid/cosmetics`) are keyed and audited like tier package
  grants. A granted frame or entrance effect is equipped at once. A decoration is deleted only
  while nobody holds or wears it.

## Live rooms

- One live room per host (partial unique index on `status: 'live'`). `start()` resumes an existing
  room instead of failing.
- LiveKit identity == uid. Tokens are minted server-side with metadata (level, tier, badge, role) and
  `canUpdateOwnMetadata: false`. Publish rights go only to the host and seated guests. A role
  change (seated, unseated, made room admin) re-mints the participant's grant and metadata via
  `livekit.updateParticipant` in the same call path.
- Video stage size is `live.videoSeatCount` (host included, max `MAX_VIDEO_SEATS` = 13). Seat
  mutes (`muted`, `videoMuted`) are enforced on the SFU with `livekit.muteTracks`; unmuting is
  left to the guest's client.
- Host-spot swap: `live_rooms.swappedUid` puts a seated guest in the host's (largest) stage
  spot and the host in theirs (`POST /live/:id/stage/swap`, null restores). Host, room admins
  and staff with `live.moderate` (staff audited as `live.stage_swap`). It rides in
  `bb.seats { kind: 'seats', swappedUid }` and room detail, and `vacateSeatOf` clears it when
  that guest leaves the seat. The app orders `stage`/`displaySeats` by it (`activeSwap`, only
  while the guest is present) and swaps on long-press; PK ignores it.
- The bottom-bar phone of the host, room admins and platform moderators / `live.moderate`
  staff (`canManageStage`) opens `ParticipantsSheet` on WAITING (VIEWS / WAITING / STAGE /
  ADMINS; WAITING only for them, as the server refuses the queue to others). Their own seat
  action (Join, Cancel request, Go on stage, Leave) is the sheet's pill. Seat-request pushes
  reach only the host and `moderatorIds`, so the open sheet polls the queue for a hidden
  moderator.
- Stage order is join order: `occupySeat` stamps `seats.$.seatedAt` (cleared on vacate) and
  the app sorts guests by it (`LiveRoomController.stage`, falling back to the index for
  rooms without it), because a newcomer gets the lowest free index. Guest tiles show their
  spot (`spotOf`, 1-based among present guests) and no level. The tile ✕
  (`canRemoveFromStage`) is for the host, room admins (not on another admin) and
  `canModerateLive` actors. `manageSeat` refuses a room admin on another admin's seat but
  exempts the host and `canModerateLive` (a visible platform moderator is itself in
  `moderatorIds`), as `kick` does. Staff seat actions (`POST /live/:id/seats/:index`) need
  `live.moderate` and are audited as `live.seat_manage`.
- `/join` returns the joiner's own `entry` (the `bb.entry` payload, which goes out before
  they connect), and the app adds the joiner's own "joined" line once on connect
  (`_announceMyJoin`). The server echo for the same uid is then ignored. The controller's
  `entries` stream replays that own entrance to subscribers for a few seconds, because
  `EntryEffectOverlay` / `EntryBanner` mount only once the room has rendered.
- No entrance twice: `/join` with `resume: true` (the app's `_recover()`), or by someone who
  already has a `room_presence` row, broadcasts no `bb.entry` and returns `entry: null`.
- Room admins = `moderatorIds`, appointed by the host, a platform moderator or `live.moderate`
  staff (`setModerator`; non-hosts audited as `live.moderator_set`). Only staff take the role
  from a protected account. They manage seats and requests and can remove people, but can't act
  on the host or other admins, lock the room or appoint admins. Kicking an admin revokes the
  role.
- Room lock (`locked`, `passwordHash`) is host-only and enforced at `/join`: staff, room admins
  and seated guests pass; others need the password (scrypt-hashed, guesses rate limited).
  Lock changes push `rooms:upserted` so home cards show the lock.
- Two records gate `/join` for a host's lives: a room ban (`room_bans`, per host across all
  their lives, from "Remove from live" (60 min) or "Ban from my lives" (`until: null`)) and a
  profile block either way (`blocks`). Both must be liftable from the app: `UsersService.unblock`
  also deletes the unblocker's own room ban, the profile shows "Unban from my lives" on
  `liveBanned`, and Settings → Blocked & banned users lists `GET /live/bans` (active only) with
  Unban (`DELETE /live/bans/:uid`). `ActiveLiveNotifier.attach` never reuses a session that is
  over (kicked, ended, failed), so reopening the room re-runs `/join`.
- Viewer counts come from `room_presence` rows maintained by LiveKit webhooks and recomputed on
  each event, so they are idempotent under redelivery.
- In-room chat goes through `POST /live/:id/chat` (moderated) and is fanned out on the data
  channel. Messages are kept in `live_messages` (7-day TTL) so replies, deletes and reports can
  reference them. Voice messages must be the sender's own `voice` upload
  (`storage.isOwnUpload`). Clients must ignore data packets that have a participant sender.
  Only server packets (`participant == null`) are trusted.
- Room gifts go only to people in the room: the host, seated guests, or viewers with a
  `room_presence` row (`LiveService.firstAbsent`, else 400 `receiver_not_in_room`). Each one
  is saved as a `live_messages` row (`type: 'gift'`, `_id` = the gift transaction id, so never
  twice) and rides inside the `bb.gift` packet as `message`, not as a `bb.chat` packet. Older
  apps would show it twice. The app falls back to a local line when `message` is missing.
- Group gifts: one send can reach many people (`GiftPanel`: multi-select chips, "All on
  stage", "Everyone" = the stage plus `/live/:id/viewers?limit=`), up to
  `economy.maxGiftReceivers` (default 100, ceiling `MAX_GIFT_RECEIVERS`; the app reads it as
  `/config/app` `gifts.maxReceivers`). A group send passes `skipAbsent`: the server drops
  who left (`LiveService.presentOf`) and charges only the rest, so never more than the user
  confirmed, and returns `receiverCount`. The app confirms a group send once per combo.
  `bb.gift`, the chat row and the announcement name the first `GIFT_BROADCAST_RECEIVERS`
  plus `receiverCount`, so a whole-room gift stays inside a LiveKit packet.
- Reactions are emoji: `LIVE_REACTIONS` (`packages/shared`) is the append-only list and the
  app's `LiveReaction` mirrors it (`app/test/live_reactions_contract_test.dart`).
  `POST /live/:id/reactions` takes `{ items: [{type, count}] }` (at most
  `MAX_REACTIONS_PER_REQUEST` in total, one request per client flush); a bare `{ count }` from
  older apps means `love`. `bb.reaction` carries both `items` and the total `count`, so older
  apps still float hearts. The heart opens `ReactionTrayButton`; `ReactionLayer` draws them.
  `bb.reaction` also names the sender (`user`, the chat metadata; never for a hidden
  moderator), and the app writes a "sent ❤️×3" chat row (`ChatKind.reaction`, local, not
  saved), merging one sender's burst into one row. Own taps write the row at once.
- Stage tiles, audio seats and the host's top-bar 💎 (and its stars) show the **wallet
  balance** (`diamonds` in room detail seats and the `bb.seats` `balances` packet).
  Diamonds received from gifts today (`users.giftsToday {key, diamonds}`, bumped in the gift
  transaction by `GiftsService`, day key in `AGENCY_RESET_TIMEZONE`; a stale key reads as
  zero) still ride beside it as `todayDiamonds` and feed admin stats.
- Swiping the room right hides the chat and left shows it (`ChatSwipeDetector`); swipes
  from the system edge zones are left to back navigation.
- Rooms with no heartbeat for `live.staleAfterSec` are ended by the `live.sweep` job.
- An agency host's (`users.agencyId`) video live ends after `live.agencyCameraOffEndSec`
  (300 s; 0 = off) with the camera off (`endReason: 'camera_off'`, audited as
  `live.camera_off_end`). The `live.camera` tick (15 s, `sweepCameraOff`) reads the camera
  from the SFU (`livekit.cameraState`), never from the app, and keeps the spell on
  `live_rooms.cameraOffSince`. A host LiveKit can't see or answer for is left to the
  heartbeat sweep. The host alone gets `bb.system {kind: 'camera_off_warning', endsInSec}`
  when it starts and in the last minute; the app shows `CameraOffBanner`.
- Broadcasting History and the post-live summary are in `LiveSummaryService`
  (`modules/live/live-summary.service.ts`):
  - `GET /users/:uid/live-history/monthly?month=YYYY-MM&tz=±HH:mm` groups ended lives by
    local start day.
  - `GET /live/:id/summary` is for the host, or staff with `live.read`, and answers 409
    while the room is live. It aggregates `gift_transactions` and `follows`. The first read
    after `endedAt + SUMMARY_SETTLE_MS` freezes it on `live_rooms.summary`; earlier reads
    are `final: false`.
  - Room counters `totalJoins`, `uniqueViewers` (deduped by `live_viewers`, 90-day TTL),
    `chatMessages` and `reactions` are absent on older rooms and read as null.
  - The app's `/history` is `BroadcastHistoryScreen`. Ending a live opens
    `/live-summary/:id`.
- Mic, camera and flip are in the bottom bar (`LiveBottomBar`) for the host and seated guests;
  on a narrow phone the chat field becomes a button and the row scales down, never
  dropping the heart (pink, `BBColors.heart`). The rail keeps the rest. Own reaction taps
  flush every 350 ms (`LiveRoomController.reactionBatch`), within the server's limit of
  30 requests per 10 s. Speaking shows as `SpeakingBars` on tiles, a red `SpeakingWave` around
  a stage tile's camera-off avatar, and `SpeakingGlow` on the solo full-screen host's
  (`speaking_indicator.dart`), driven by `c.speakers`; they animate only while active. A stage
  tile whose camera is off (`seat.videoMuted`, or connected without `isCameraOn`) gets a
  `BBColors.liveRed` border.
- Gift and entrance effects keep the clip's own sound (`EffectView(sound: true)`), mixed with
  LiveKit (`mixWithOthers`, never taking the audio session). Everything else (frames, looping
  cosmetics) is silent: `SvgaMovieCache` drops audio unless retained `withAudio`. The room's
  speaker toggle (`roomAudioOn`) disables remote audio tracks and mutes effects on this device.

## Coin bags (`modules/coin-bags`)

- A user in a live puts diamonds in a bag (`POST /coin-bags`, keyed by `Idempotency-Key`
  through `once()`, scope `coin_bag`), split at release into `shareCount` random shares
  (`splitShares`, "double average", each ≥ `minShare`, exact sum) in `coin_bag_shares`.
  Rules live in the `coinBags` config key; `features.coinBagsEnabled`
  (off by default) gates releasing only, never grabbing or refunds.
- Who: anyone present (host, seated, `room_presence`) in an unlocked live, except agency
  members (403 `agency_member_coin_bag_blocked`, like gifts) and agents. One running bag
  per releaser (partial unique `activeSlot`), `maxActiveGlobal` across the platform.
- Grab (`POST /coin-bags/:id/grab`) after `countdownSec`, within `grabWindowSec`: once per
  user per bag (partial unique `bagId + claimedBy`; a repeat answers 200 `duplicate`), never
  the releaser, only from the bag's room or as the host of another live (`remote`).
- `CoinBagsService.close` is the only end: unclaimed shares go back to the releaser in one
  transaction (3 s grace after expiry); the fee never does. The `coinBags.sweep` tick (5 s)
  closes expired, room-ended and fully grabbed bags, and `LiveService.end` closes its room's.
  Staff cancel with `coinBags.manage` (audited `coin_bag.cancel`).
- Money: `coin_bag_release` / `coin_bag_grab` / `coin_bag_refund` through the wallet. None
  moves level.
- Realtime: `coinbag:released|updated|closed` to every app socket (updated coalesced per
  second), with `serverNow` so every phone counts down alike, plus a `bb.system
  {kind: 'coin_bag'}` chat line in the bag's room. Summaries never carry share amounts.
- App (`features/coin_bag/`): `CoinBagFloatingButton` above the chat, `CoinBagReleaseBanner`,
  the rail button, `showCoinBagSheet`, `CoinBagReleaseSheet` (one key per intent) and
  `CoinBagResultDialog`. Tapping a bag elsewhere hops there (`pushReplacement`), after
  leaving a seat; a host grabs remotely.

## Platform moderators (`modules/moderation`)

- **Who:** app users with `users.platformModerator` (`{since, by}`), granted and revoked by
  admins with `moderators.manage` (user page, or Community → Platform moderators; audited as
  `user.platform_moderator`). The flag never gives dashboard access. `requireAuth` reloads
  the user on every request, so a revoke applies at once; it also calls
  `LiveService.dropHidden` so a stealth session can't outlive the role, and
  `LiveService.dropRoomAdmin` so it leaves no room-admin role behind in any live.
- **Room admin everywhere:** a platform moderator who joins a live visibly is added to its
  `moderatorIds` (`addAutoAdmin`, announced once, token role `moderator`). A hidden one is not,
  because the admin list would give them away. Staff are never auto-admins.
- **One rule, in `authority.ts`:** `canModerateLive` = platform moderator **or** staff with
  `live.moderate` (the token claim, never the Mongo mirror); `canModerateUsers` likewise
  with `users.moderate`. `routes/live.ts actor()` uses it for every in-room moderation route,
  so support and finance staff no longer kick or delete chat. `/me.moderation` sends the
  same answer to the app (`MeModeration`); the app never re-derives it from a role name.
- **Protected accounts** (`isProtected`: staff or platform moderators): hosts, room admins
  and platform moderators can't remove, mute or delete the messages of one, or ban one, and a
  device walk skips them. Only staff can (`target_protected`). Moderators and staff pass
  host room bans, blocks and the lock at `/join`.
- **Moderation panel** (`routes/moderator.ts`, `/v1/moderator/*`; app `/moderation`):
  search (short id, uid, name prefix; cursor-paged), ban for 1/7/30 days or until lifted
  with a 3–200 character reason (`assertClean`), unban, devices, ban with devices and device
  blocks (previewed first; see "Device bans"), the hosts' live bans with Lift, and ending
  any live (`endReason: 'moderator'`). Bans are keyed by `Idempotency-Key` and capped per
  moderator per hour (`platformModerators.banRateLimitPerHour`, counted from the
  `moderator.user_ban` / `moderator.device_ban` rows, one per request however far it walks).
  Every write is audited with `adminRole: 'platform_moderator'`. Only staff unblock devices,
  revert or resume walks (dashboard).
- In a room, anything a platform moderator or staff member does in a live they don't host
  (kick, ban, chat delete, seat actions, swap, YouTube, appointing admins) is audited
  (`auditOutsider`), even while they are one of its admins.
- **Stealth and self-stage** (both off by default, `platformModerators.stealthEnabled` /
  `selfStageEnabled`; staff never get them):
  - A platform moderator in the audience joins with a **hidden** LiveKit grant
    (`stealth: true`): no `bb.entry`, no join line, no count.
  - The hidden bit lives on the `room_presence` row, copied from the webhook's
    `permission.hidden`, so it survives a redeploy. Viewer counts, `viewers()` and the join
    announcement skip hidden rows.
  - LiveKit replaces the whole permission, so `updateParticipant` always states `hidden`
    (`syncParticipant` → `hiddenIn`): a role change elsewhere in the room never reveals a
    watching moderator. Only the host and guests are always visible: an admin role doesn't
    reveal one. Seated, they are visible; back in the audience, hidden again.
  - `POST /live/:id/platform-moderator/stage {onStage}` takes the lowest free seat without
    approval (the seat cap applies) or leaves it, and returns `hidden`. Taking the seat makes
    them a room admin; leaving it with stealth on takes them off `moderatorIds` quietly (a
    `moderator` packet without `user`, so no chat line) before the re-mint hides them.
  - Chat from a hidden moderator carries `mod: true` (set by the server); the app draws a
    MOD chip. Turning stealth off doesn't reveal someone already connected.

## Device bans (`modules/devices`, ported from new_alo_live)

- **Identity** (`lib/device-identity.ts`): the app sends `X-Device-Id` (install id, in the
  iOS Keychain / Android secure storage, adopting the old SharedPreferences `bb.device_id`),
  `X-Device-Platform-Id` (ANDROID_ID via the `bigboss/device` channel, iOS
  identifierForVendor) and `X-Platform`; the socket handshake sends the same in `auth`. The
  server hashes them: `deviceKey` (platform id, else install id) and `installKey` (install
  id), `dk_<32 hex>`. Raw platform ids are never stored. Placeholders (`unknown`,
  `9774d56d682e549c`, one repeated character) are no id. A ban matches either key.
- **Graph:** `devices` = one row per account and device (`DeviceRegistryService.record`),
  written by `/auth/session` on every call **before** any ban check (a banned account's new
  phone is the link that matters), and by `requireAuth` at most once per account and device
  every 6 h (Redis `SET NX`). Model/OS/app version come from `/auth/session`'s `device` body
  (display only). Rows outlive deletion only for banned accounts.
- **Blocks:** `device_bans`, one open row per device (partial unique on `open: true`),
  history kept; active = `open && (until == null || until > now)`. `requireAuth` checks
  every request (indexed query, no cache), `/auth/session` checks before `ensureProfile` (a
  blocked phone can't make accounts), and so does the socket handshake. Refusals are 403
  `device_banned` / `account_banned` with `details: BanDetails {reason, until, scope}`.
- **Walks** (`DeviceBanService`, `device_cascades`): "ban with devices" bans the account,
  then breadth-first: its phones, the accounts on them, their phones… within the
  `deviceBans` config (`maxUsers`, `maxDevices`, `maxDepth` device hops, `fanout` newest
  neighbours, `inlineBudgetMs`, `autoCascade`). Blocking one device walks the same way.
  - The preview is the same walk with `apply: false` (writes nothing), so numbers match.
  - Never the actor's own account or phone (either key). Platform moderators are banned
    only by staff (`users.moderate`), staff accounts only by `admins.manage`; skipped
    accounts aren't followed. A phone a protected account uses is skipped for non-staff
    actors (`STAFF_DEVICE`), blocked with a warning for staff.
  - Already-banned accounts and phones are left as they are (reason, length, cascadeId)
    but walked through; the root account is always re-banned. Device blocks get the
    account ban's `until`.
  - Writes go in transactions with their audit rows (`device.walk_ban_user` /
    `device.walk_ban_device`; the route audits the root once). Enforcement runs after.
  - Keyed by `Idempotency-Key` (unique `{actorId, idempotencyKey}` on the walk, claimed
    before anything is banned): a retry returns the stored summary with `replayed`.
  - Past `inlineBudgetMs` the walk saves its frontier, answers `queued`, and
    `devices.cascade_continue` finishes it under a lease (`leaseUntil`). A limit stops it as
    `truncated` (staff resume with fresh limits); an error too, with a failure entry.
  - **Revert** unbans accounts whose ban still carries the walk's `cascadeId` and lifts its
    blocks; later or earlier bans are untouched.
- **Automatic walks:** a banned account signing in on an unblocked phone queues
  `devices.auto_cascade` (job id per phone). It walks from that phone as the system
  (`source: 'auto'`, `originUserId`), or, when staff or a moderator uses the phone, records
  a `flagged_for_review` walk and bans nothing.
- **Enforcement** (`UsersService.enforceBan`): revoke Firebase sessions, end the own live,
  `LiveService.evictEverywhere` (seats, room admin, presence, LiveKit), then
  `account:banned` to `user:<uid>` and the sockets closed. A blocked phone's sockets (rooms
  `device:<key>`) get `account:banned {scope: 'device'}` and are closed, whatever account.
- **Unban:** `UsersService.unban` lifts the blocks with that `originUserId` (its own walk and
  the automatic walks it set off); accounts a walk reached stay banned. Staff unblock one
  device (`POST /admin/devices/:key/unban`, reason required). An agency owner can't lift a
  ban on a host of their agency, matched on `agencyId` or the `ban.agencyId` stamped at ban
  time (`assertMayLift`, 403 `unban_conflict`); super admins can.
- **`devices.sweep`** (60 s) closes expired blocks (`device.ban_expired`), lifts expired
  account bans, and re-queues walks whose lease ran out.
- **App:** `ApiClient.onBanned` (any 403 ban code), the `account:banned` event and a refused
  handshake set `banProvider`; the router sends it to `/banned` (device or account copy).
  Login asks `POST /auth/device-status` first (fails open). Sign-out clears the ban state
  after Firebase signs out. Moderation: `BanSheet` "Also block their devices" and the
  devices screen's Block both preview (`confirmDeviceWalk`, a second tick from 5 accounts).
- **Admin:** `BanModal` (with devices + preview), Device bans page (Devices tab with the
  account drawer and history; Walks tab with Resume / Revert), user page devices table.
- Migration `2026-12-01-device-keys` converts raw-id `devices` rows and legacy blocks;
  `findActiveBan` still matches an unconverted legacy block (`_id` = raw id) meanwhile.
  `ensureIndexes` drops the old `deviceId` indexes (`OBSOLETE_INDEXES`).

## YouTube music (`modules/youtube`)

- Every device plays the song through YouTube's official IFrame player, synced to the server
  state. Nothing is extracted or mixed into a microphone.
- `YouTubeService` is the only writer of `live_rooms.youtube` (`{ current, queue, rev }`). Each
  write is one update conditional on `youtube.rev`, then a full snapshot on `bb.youtube`.
  Clients keep the highest rev (`mergeYouTube`), and so does the room detail on join and poll.
- Host, room admins and staff control it (staff actions are audited). The client names only a
  video id, which is checked with the Data API (`ytRefusal`: blocked lists, embeddable, public,
  not live, not age-restricted, region, length) before it is accepted. Skips, removes and moves
  name their `qid`, so retries are no-ops.
- A song ends only when the server clock agrees: `POST /live/:id/youtube/ended` (anyone in the
  room, 3 s slack) or the `youtube.sweep` tick on `current.endsAt`. `endsAt` never leaves the server.
- Searches spend quota (100 of 10,000 daily units): they are cached in `youtube_cache` and rate
  limited. A pasted link or bare id costs one lookup. The API is behind `infra/youtube.ts`
  (`FakeYouTube` in tests).
- Off unless `YOUTUBE_API_KEY` is set and `features.youtubeEnabled` is on. Rules are the private
  `youtube` config key. The flag gates starting a song, never stopping one.
- App: `LiveYouTubeCard` (`features/live/youtube_player.dart`) wraps `assets/youtube/player.html`
  in `webview_flutter`, loaded with base URL `https://$LINK_HOST/` so YouTube accepts the embed
  (error 153 otherwise). The player is at least 200×200, never takes touches, and never plays
  hidden, in the background or in the mini-player (it lives on the room screen only). It follows
  the room speaker toggle. Controls live in `YouTubeSheet`.

## PK battles

- State machine: pending → active → ended, or pending → rejected/cancelled/expired. The only
  terminal writers are `terminatePending` and `end`, and both clear `pkLive` in the same update.
- Battles run in rounds (`pk.maxRounds`, best of N). Active rounds are `live` (gifts score only
  between `scoringOpensAt` and `endsAt`) or `paused` until a host calls `next-round`. Rounds won
  decide the winner, total score breaks ties. Round transitions are conditional on `round`.
  The partial unique index on `participantUids` (pkLive: true) enforces one battle per host.
- Deadlines are timestamps enforced by `pk.sweep`, with no in-memory timers.
- Cross-room video is SFU forwarding (`livekit.forwardParticipant`). Clients never connect to the
  other room.

## Games (AsadSoft)

Games come from the provider AsadSoft; we are its operator. `docs/GAMES.md` has the setup and
the full contract.

- **Money moves only through the wallet callbacks** at `/v1/webhooks/asadsoft/{balance,debit,credit}`
  (`routes/asadsoft-wallet.ts`, `GameWalletService`).
  - They are mounted before the JSON parser. Auth is a Bearer token plus an HMAC
    `X-Signature` over the raw bytes, and they fail closed without the `ASADSOFT_*` env.
  - Replies use the provider's shape (`{ success, balance, data }` / `{ success: false, error }`),
    not ours.
  - The top-level `balance` is required: AsadSoft reads it.
- **`txId` is the idempotency:** `game_wallet_txs._id`, claimed first in the transaction that
  moves the diamonds.
  - A replay returns the stored reply, and must be a 200 for an applied call: a 4xx on a
    retried debit reads as "nothing moved" on their side.
  - Refusals are stored too.
  - `refTxId` reverses at most the original, once. An unseen original gets a tombstone and is
    refused (409) when it arrives.
  - Credits are floored.
- **The stake gate:** a debit without `refTxId` (stake, bet, transfer-in) is refused if the
  player may not play: games off, game off or withdrawn, blocked, level too low, inactive.
  - Its rule is `gameLock()` (`modules/games/access.ts`), the same one launch and the app's
    list use.
  - Credits and reversals are never gated.
- **Game money never moves level:** it uses the `game_*` ledger reasons.
- **Stats** (`game_player_days`, `game_user_stats`) are `$inc`'d in the same transaction as the
  money. A reversal nets out of the kind it reverses.
  - Keep them per player. A per-game daily row would make every stake in a busy room
    write-conflict.
- **Launch** (`GamesService.launch`):
  - The API key stays on the server.
  - The playerId is the uid (no `:`, since AsadSoft builds txIds from it).
  - Each session's token is kept in `game_sessions` (TTL) so a block or switch-off can end it
    (`games.end_sessions`). AsadSoft has no API-key route for that.
- **Admin:**
  - `games.read` reads; `games.manage` changes the catalogue and settings
    (`PUT /admin/games/settings` writes `features.gamesEnabled` and the `games` config key).
  - `games.block` (moderators, admins) blocks a player (`users.gamesBlock`).
  - New catalogue rows sync in disabled.
- **The app** (`features/games/`):
  - A game is a 75% bottom sheet (`GameSheet`) on the root navigator.
  - `game_host_bridge.dart` injects a `message` listener plus a no-op `flutter_inappwebview`
    stub, because the provider's bridge only knows `postMessage` and flutter_inappwebview.
  - Every way out goes through `REQUEST_EXIT` (`GameExitController`). Never pop the sheet
    directly while a game is loaded.

## Share links

- `DEEP_LINK_ROUTES` (`packages/shared`) is the contract: `https://<LINK_HOST>/<prefix>/<id>`.
  Adding a kind touches it, `modules/share` (preview), the app's `DeepLink` and the Android
  manifest prefixes; `app/test/deep_link_test.dart` checks the prefixes.
- `link-web` serves the `.well-known` files and the preview page. It reads the anonymous
  `GET /v1/share/preview/:kind/:id`, which is mounted before the global `/v1` limit and limited
  per visitor when `LINK_SERVICE_KEY` matches. Never serve a placeholder AASA.
- In the app, links and push taps go through `pendingRouteProvider` and `_dispatchPending`
  (`app.dart`), which waits for sign-in and the boot screens. Never `router.push` them directly.
  Flutter's own deep linking is off on both platforms (`DeepLinkService` handles them).
- `LINK_HOST` is one dart-define for Dart and the Android manifest. On iOS it is the Runner
  `LINK_HOST` build setting.

## Store compliance: age, consent, deletion, reports (`docs/PLAY_STORE.md`)

- **Age and consent:** `/me.needsConsent` (`termsAcceptedVersion` behind
  `CURRENT_TERMS_VERSION`) sends the app to `/consent` (Terms only, where the user confirms
  `MIN_USER_AGE`+) before anything else (`redirectFor`); `POST /me/consent` takes the terms
  version (409 `terms_outdated`). The date of birth is an optional profile field given once
  from Edit profile (`BirthdayTile`, `PATCH /me`, `birthday_locked` after; only an implausible
  date is refused, 400 `invalid_birthday`). **It gates nothing**: no feature, games and
  withdrawals included, checks a date of birth or an age. Bump
  `CURRENT_TERMS_VERSION` and the app's `kTermsVersion` together
  (`app/test/legal_contract_test.dart`).
- **Account deletion** (`UsersService.deleteAccount`) must keep what the privacy policy and
  `/delete-account` promise. The app has **no** delete button (the client removed it from
  Settings and the Banned screen); users ask on link-web's form or by email, and staff resolve
  it. `DELETE /me` stays for older builds. Profile fields, follows, blocks, posts, comments,
  likes and sent DMs go now; the Firebase user and uploads go in the retried `users.erase` job.
  Ledger, gifts, withdrawals, reports and audit rows stay. A pending withdrawal blocks it (409).
  Banned users can delete (`requireAuth(ctx, { forDeletion: true })`). Media an
  urgent report points to is kept as evidence.
- **Web deletion requests:** `POST /v1/account-deletion-requests` (anonymous, in `shareRoutes`,
  its own per-visitor limit, same answer whatever matches) from link-web's `/delete-account`
  form; staff resolve them in admin → Deletion requests (`accounts.delete`).
- **Reports:** reasons are `REPORT_REASONS`; `child_safety` is `priority: 'urgent'`, sorts
  first, logs `child_safety_report` and audits `report.child_safety`. Message, post and comment
  reports store a `snapshot`; the legacy `message` target resolves to `live_message` or `dm`
  (a DM is only copied for a participant). `concern` needs details and a client uuid.
- **Inbox media:** a `text` message may not carry `mediaUrl`, and an image must be the sender's
  own upload in `CHAT_MEDIA_FOLDER`; otherwise it would skip the image check.
- **Unsend** (`POST /chat/messages/:id/unsend`, `ChatService.unsend`): sender only (others
  404), no time limit, a repeat is a no-op. It sets `messages.unsentAt`; `toChatMessage` then
  sends `unsent: true` with no text or media, but the content stays in the DB so a later report
  still snapshots it. The preview becomes "Message unsent" when it was the latest
  (`conversations.lastMessage.id`, falling back to sender + time on older previews), and
  `chat:message_unsent` goes to both. The unread count and a delivered push are left alone.
  `DELETE /chat/messages/:id` is still "hide for me".
- **Legal pages** live in link-web (`src/legal/`, operator details in `operator.ts`), linked
  from `/config/app` (`termsUrl`, `privacyUrl`, `communityGuidelinesUrl`, `childSafetyUrl`,
  `deleteAccountUrl`). They must stay true to the code: if a feature changes what is collected,
  shown, kept or paid out, change the page in the same commit.

## Content moderation (SightGuard)

- Setup and the channel table are in `docs/sightguard.md`. It is off unless `SIGHTGUARD_ENABLED`.
  The SDK is behind `infra/sightguard.ts` (`FakeSightGuard` in tests) and is vendored as
  `backend/vendor/*.tgz`.
- Policy lives in `SightGuardService` only.
  - Text and most images fail **open**.
  - Avatars and live covers/backgrounds fail **closed**, with 503 `moderation_unavailable`.
  - A reject is 422 `content_rejected`.
  - The word filter (`assertClean`) still runs first. It refuses phone numbers, links and
    messenger handles everywhere, except phone numbers in inbox messages and live chat when
    the admin allows them (see below).
- **Phone numbers in chats** (`modules/moderation/phone-sharing.ts`, ported from new_alo_live):
  `moderation.phoneNumbersInboxEnabled` (on) / `phoneNumbersLiveEnabled` (off),
  `phoneNumbersMinLevel`, and `phoneNumbersExemptRoles` (`PHONE_EXEMPT_ROLES`: the token's
  admin claim, never the Mongo mirror, plus `platform_moderator`), edited in Settings →
  Moderation.
  - `ChatService.send` and `LiveService.chat` build one lazy `moderation.phonePolicy(where,
    actor)` and pass it to both `assertClean` (`{ phones }`) and SightGuard. A refused number
    is 422 `contact_number_not_allowed` with the reason ("from level N"). The policy fails
    closed.
  - SightGuard's `text.contact_info` is overridden only when it is the sole rejecting reason,
    every flagged span is a phone number (6+ digits, Bengali digits too), and the text has no
    e-mail (`isPhoneOnlyRejection`). Links, handles and e-mails stay blocked.
  - The app filters nothing itself; it shows the server's message, and the inbox hands a
    refused text back to the composer.
- Uploads never pass through the API, so images are checked **by URL** when the URL is saved.
  Profile and room fields are checked only when they change. Platform `admin/` assets are skipped.
- A `review` verdict publishes now. Each check sends a `ContentRef` (ids allocated *before* the
  check) as metadata, so a later `review.completed` or `video.completed` reject can undo exactly
  that content. A new moderated entry point needs a ref type and an undo case in
  `SightGuardEventsService`.
- Webhooks (`POST /v1/webhooks/sightguard`) are deduped by the `sightguard_events` insert. A
  failed handler drops the row so the retry runs. Undo and room actions are conditional updates,
  so replaying them is safe.
- Live actions go through `LiveService.system*`, which uses actor `system` and writes
  `AuditService.recordSystem`. The host is never evicted (their live is ended, `endReason:
  'moderation'`). In a PK, the opponent's violation applies to the opponent's own room. A host
  seat never gets a mute flag, because nothing could clear it.
- Uploaded (post) videos are sent only with `SIGHTGUARD_VIDEO_ENABLED` (off; the key has no
  `moderate:video`). Live-stream supervision is separate: it needs
  `SIGHTGUARD_LIVEKIT_CONNECTION_ID`, unset in production for now.
- Bans need `SIGHTGUARD_AUTO_BAN`, and staff are never auto-banned. Supervision start/end and
  video submits are `sightguard.*` jobs, so they never block or fail the user action.

## Realtime & jobs

- Socket.IO namespace: `/` (personal events and the live directory).
- `wallet:updated` (`{ reason, diamonds }`) goes to every user whose diamonds moved, once
  per transaction after commit (`WalletService.track`). The app applies `diamonds` at once
  and debounces a full `/me` refresh.
- Wallets are public. The profile endpoint (`GET /users/:uid`) sends `diamonds`, and a
  seated user's balance rides `bb.seats`. Stars are display-only: one per
  `app.diamondsPerStar` (default 100,000), exposed through `/config/app`.
- Gift banner: after commit, `GiftsService.announce` broadcasts `gift:announcement` to every
  app socket for gifts worth at least `live.giftBannerMinDiamonds` (0 = all). It never fails
  the gift. The app shows it only in a live room (`GiftBannerOverlay`: dedupes by id, keeps
  the newest 20 waiting). Sockets join
  `user:<uid>`. Emit through `ctx.realtime`, which uses the Redis adapter in production.
- One-off jobs (`jobs/queue.ts`) and repeatable ticks (`jobs/scheduler.ts`) run on BullMQ, so
  they are leader-free across replicas. Without Redis they run in-process (dev only).
- Production runs API replicas on several servers (`docker-compose.coolify.node.yml`) behind
  HAProxy on Engine 1 (`docker-compose.coolify.edge.yml`); see `docs/COOLIFY.md` §10.1. Jobs run
  only in the Engine 2 main app (`JOBS_ENABLED=false` on the nodes). Nothing may keep state in
  process memory that another replica needs: share it through Redis or MongoDB. On SIGTERM a
  replica fails `/readyz` for `SHUTDOWN_DRAIN_SECONDS` before closing.

## Admin dashboard (`admin/`)

- Data access goes through `lib/api.ts` (`get`/`send`) + TanStack Query. Server lists use
  `ServerTable`, and forms use `FormModal`.
- Gate UI with `useAuth().can(permission)`. The server enforces it regardless.
- Colours come from `src/theme.ts` (`brand.palette`) only.
- It is an installable PWA (`vite-plugin-pwa` in `vite.config.ts`). The service worker
  precaches the app shell and caches Google Fonts, **never** the API, Firebase or uploaded
  media. Updates wait for the admin's Reload (`PwaUpdater`), so an open form is never lost.
  Icons come from `public/favicon.svg` via `npm run pwa-assets -w admin` (committed).
  `sw.js`, `workbox-*.js` and the manifest stay `no-cache` in `nginx.conf` and `vercel.json`.

## Flutter app (`app/`)

- Colours: `BBColors` only (`lib/core/theme/bb_colors.dart`). It mirrors
  `packages/shared/src/theme.ts`, so change both together.
- API calls go through repositories (`lib/data/repositories.dart`), never `ApiClient` from
  widgets. Money-moving calls pass `idempotent: true`, and screens keep one
  `ApiClient.newIdempotencyKey()` per user *intent* (passed as `idempotencyKey:`), reused
  when the user retries after an error and dropped on success. A timeout on a keyed
  request may have gone through; minting a new key per tap would charge twice.
- In-app purchases go through `IapService` (`lib/core/iap/`), which listens for the app's
  lifetime. Never `completePurchase` on iOS before the server credited the purchase
  (finishing a transaction is final); on Android acknowledging is safe and unconsumed
  purchases are re-verified on start.
- The router's redirect (`redirectFor`) shows the splash only while nothing has loaded.
  A provider reloading with a value is not "booting": treating it as such sent users
  through `/splash` on every token refresh and dropped the live room.
- `flutter_webrtc` is vendored in `app/third_party/flutter_webrtc` (via `dependency_overrides`)
  with an Android patch: an exception in a native `PeerConnection.Observer` callback aborts
  the process. Bump it together with `livekit_client`, re-apply the patch, and read its
  `PATCHES.md` first.
- Camera filters (Whitening & Beautify, the default, plus colour looks) run natively on the
  capture track in the local plugin `app/plugins/bb_camera_filter` (Android GL, iOS Core
  Image), so preview, viewers and PK forwarding all get the same picture. The catalogue is
  `lib/features/live/camera_filters.dart`, and choices persist via `CameraFilterPrefs`.
  Capture restarts make a new native track (publish, camera back on, flip, rejoin): re-apply
  after each, and `CameraFilterChannel.clear` before the camera stops. On Android,
  `LocalVideoTrack` releases frames a processor returns, so a processor must never release
  its own output.
- Define providers at top level. A provider created inside `build()` is a new provider every
  frame.
- `flutter analyze` must be clean and `dart format` stable. Both are enforced in CI.
