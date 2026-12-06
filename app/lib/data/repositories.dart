import 'dart:io';

import '../core/config/legal.dart';
import '../core/network/api_client.dart';
import '../core/utils/json.dart';
import '../features/coin_bag/coin_bag_models.dart';
import '../features/wallet/withdrawal_rules.dart';
import '../models/models.dart';

/// Typed wrappers over the REST API, one per domain. Screens never touch [ApiClient] directly.
class AccountRepository {
  AccountRepository(this._api);
  final ApiClient _api;

  /// After every sign-in and app launch. Carries the phone's model and versions (display
  /// only) for the moderators' device list.
  Future<MeUser> session({String? displayName}) async {
    final device = _api.device.details;
    final j = await _api.post(
      '/auth/session',
      body: {
        'displayName': ?displayName,
        if (device.isNotEmpty) 'device': device,
      },
    );
    return MeUser.fromJson(j.obj('user'));
  }

  /// Whether this phone is blocked, asked before sign-in. Anonymous.
  Future<({bool blocked, String? reason, DateTime? until})>
  deviceStatus() async {
    final j = await _api.post('/auth/device-status');
    return (
      blocked: j.flag('blocked'),
      reason: j.strOrNull('reason'),
      until: j.date('until'),
    );
  }

  Future<MeUser> me() async =>
      MeUser.fromJson((await _api.get('/me')).obj('user'));

  Future<MeUser> updateProfile(Map<String, Object?> patch) async =>
      MeUser.fromJson((await _api.patch('/me', body: patch)).obj('user'));

  /// [contentType] is the type sniffed from the file's bytes, when known.
  Future<String> uploadAvatar(File file, {String? contentType}) => _api.upload(
    kind: 'avatar',
    file: file,
    contentType: contentType ?? _mime(file.path),
  );

  /// The consent screen: the current Terms version.
  Future<MeUser> consent() async {
    final j = await _api.post(
      '/me/consent',
      body: {'termsVersion': kTermsVersion},
    );
    return MeUser.fromJson(j.obj('user'));
  }

  /// The date of birth, given once from Edit profile. Optional; it gates nothing.
  Future<MeUser> setBirthday(DateTime birthday) => updateProfile({
    'birthday':
        '${birthday.year.toString().padLeft(4, '0')}-'
        '${birthday.month.toString().padLeft(2, '0')}-'
        '${birthday.day.toString().padLeft(2, '0')}',
  });

  Future<void> registerPushToken(String token, String platform) => _api.post(
    '/me/push-tokens',
    body: {'token': token, 'platform': platform},
  );

  Future<void> removePushToken(String token) =>
      _api.delete('/me/push-tokens', body: {'token': token});

  Future<PublicUser> user(String uid) async =>
      PublicUser.fromJson((await _api.get('/users/$uid')).obj('user'));

  Future<List<UserBrief>> search(String q) async => (await _api.get(
    '/users/search',
    query: {'q': q},
  )).list('items', UserBrief.fromJson);

  Future<void> follow(String uid, bool follow) => follow
      ? _api.post('/users/$uid/follow')
      : _api.delete('/users/$uid/follow');

  Future<Paged<UserBrief>> follows(
    String uid,
    String direction, {
    String? cursor,
  }) async => Paged.fromJson(
    await _api.get('/users/$uid/$direction', query: {'cursor': cursor}),
    UserBrief.fromJson,
  );

  Future<void> block(String uid, bool block) =>
      block ? _api.post('/users/$uid/block') : _api.delete('/users/$uid/block');

  Future<List<UserBrief>> blocked() async =>
      (await _api.get('/me/blocked')).list('items', UserBrief.fromJson);

  Future<void> report({
    required String targetType,
    required String targetId,
    required String reason,
    String details = '',
  }) => _api.post(
    '/reports',
    body: {
      'targetType': targetType,
      'targetId': targetId,
      'reason': reason,
      'details': details,
    },
  );

  /// The profile's "Top supporters": gifters of [uid]'s current live, ranked. `live` is
  /// false (and the list empty) while they are not live; the list resets when a live ends.
  Future<({bool live, List<({UserBrief? user, int diamonds})> items})>
  liveSupporters(String uid) async {
    final j = await _api.get(
      '/users/$uid/contributors',
      query: {'period': 'live'},
    );
    return (
      live: j['live'] == true,
      items: j.list(
        'items',
        (i) => (
          user: i.objOrNull('user') == null
              ? null
              : UserBrief.fromJson(i.obj('user')),
          diamonds: i.integer('diamonds'),
        ),
      ),
    );
  }
}

String _mime(String path) {
  final p = path.toLowerCase();
  if (p.endsWith('.png')) return 'image/png';
  if (p.endsWith('.webp')) return 'image/webp';
  if (p.endsWith('.gif')) return 'image/gif';
  if (p.endsWith('.mp4')) return 'video/mp4';
  if (p.endsWith('.m4a')) return 'audio/mp4';
  if (p.endsWith('.aac')) return 'audio/aac';
  return 'image/jpeg';
}

class ContentRepository {
  ContentRepository(this._api);
  final ApiClient _api;

  Future<AppConfig> appConfig() async =>
      AppConfig.fromJson(await _api.get('/config/app'));
  Future<List<BannerItem>> banners(String placement) async => (await _api.get(
    '/banners',
    query: {'placement': placement},
  )).list('items', BannerItem.fromJson);
  Future<List<LeaderboardEntry>> leaderboard(
    String kind,
    String period,
  ) async => (await _api.get(
    '/leaderboards/$kind',
    query: {'period': period},
  )).list('items', LeaderboardEntry.fromJson);
  Future<String> upload(String kind, File file) =>
      _api.upload(kind: kind, file: file, contentType: _mime(file.path));
}

class LiveRepository {
  LiveRepository(this._api);
  final ApiClient _api;

  Future<Paged<LiveRoom>> list({
    required String tab,
    String? type,
    int page = 1,
  }) async => Paged.fromJson(
    await _api.get(
      '/live',
      query: {'tab': tab, 'type': type, 'page': page, 'pageSize': 30},
    ),
    LiveRoom.fromJson,
  );

  /// A null [title] or [coverUrl] lets the server default them to the host's
  /// display name and avatar.
  Future<LiveSession> start({
    String? title,
    required String type,
    String? coverUrl,
  }) async => LiveSession.fromJson(
    await _api.post(
      '/live',
      body: {'title': ?title, 'type': type, 'coverUrl': coverUrl},
    ),
  );

  /// [password] unlocks a locked room that has one. [resume] is a reconnect of someone
  /// already watching: the room doesn't see their entrance again.
  Future<LiveSession> join(
    String roomId, {
    String? password,
    bool resume = false,
  }) async => LiveSession.fromJson(
    await _api.post(
      '/live/$roomId/join',
      body: password == null && !resume
          ? null
          : {'password': ?password, if (resume) 'resume': true},
    ),
  );

  /// A platform moderator takes a free seat without approval, or leaves it. Returns
  /// whether they are hidden from the room afterwards (stealth).
  Future<bool> platformModeratorStage(
    String roomId, {
    required bool onStage,
  }) async => (await _api.post(
    '/live/$roomId/platform-moderator/stage',
    body: {'onStage': onStage},
  )).flag('hidden');
  Future<RoomDetail> detail(String roomId) async =>
      RoomDetail.fromJson((await _api.get('/live/$roomId')).obj('room'));
  Future<void> heartbeat(String roomId) => _api.post('/live/$roomId/heartbeat');
  Future<void> chat(String roomId, String text, {String? replyToId}) =>
      _api.post(
        '/live/$roomId/chat',
        body: {'type': 'text', 'text': text, 'replyToId': ?replyToId},
      );
  Future<void> voiceChat(
    String roomId,
    File file,
    int durationSec, {
    String? replyToId,
  }) async {
    final url = await _api.upload(
      kind: 'voice',
      file: file,
      contentType: _mime(file.path),
    );
    await _api.post(
      '/live/$roomId/chat',
      body: {
        'type': 'voice',
        'voiceUrl': url,
        'durationSec': durationSec,
        'replyToId': ?replyToId,
      },
    );
  }

  /// YouTube songs that match [q], or the video a pasted link names.
  Future<YtSearchPage> youtubeSearch(
    String roomId,
    String q, {
    String? pageToken,
  }) async => YtSearchPage.fromJson(
    await _api.get(
      '/live/$roomId/youtube/search',
      query: {'q': q, 'pageToken': ?pageToken},
    ),
  );

  /// A YouTube command (`play`, `enqueue`, `pause`, `next`, …). Retries are safe:
  /// skips, removes and moves name the song they act on.
  Future<YouTubeUpdate> youtube(
    String roomId,
    Map<String, Object?> command,
  ) async => YouTubeUpdate.fromJson(
    await _api.post('/live/$roomId/youtube', body: command),
  );

  /// This device's player reached the end of [qid]; the server checks its own clock.
  Future<YouTubeUpdate> youtubeEnded(String roomId, String qid) async =>
      YouTubeUpdate.fromJson(
        await _api.post('/live/$roomId/youtube/ended', body: {'qid': qid}),
      );

  Future<void> deleteChat(String roomId, String messageId) =>
      _api.delete('/live/$roomId/chat/$messageId');

  /// One batch of reactions (at most 20 in total, see `MAX_REACTIONS_PER_REQUEST`).
  Future<void> react(String roomId, Map<LiveReaction, int> counts) => _api.post(
    '/live/$roomId/reactions',
    body: {
      'items': [
        for (final MapEntry(key: type, value: count) in counts.entries)
          {'type': type.name, 'count': count},
      ],
    },
  );

  /// Host only. Locking without a [password] admits nobody new.
  Future<RoomDetail> setLock(
    String roomId, {
    required bool locked,
    String? password,
  }) async => RoomDetail.fromJson(
    (await _api.post(
      '/live/$roomId/lock',
      body: {'locked': locked, 'password': password},
    )).obj('room'),
  );
  Future<Json> end(String roomId) async =>
      (await _api.post('/live/$roomId/end')).obj('summary');
  Future<List<UserBrief>> viewers(String roomId, {int? limit}) async =>
      (await _api.get(
        '/live/$roomId/viewers',
        query: {if (limit != null) 'limit': '$limit'},
      )).list('items', UserBrief.fromJson);

  /// People the signed-in host banned from their lives, and lifting one.
  Future<List<LiveBan>> liveBans() async =>
      (await _api.get('/live/bans')).list('items', LiveBan.fromJson);
  Future<void> liftLiveBan(String uid) => _api.delete('/live/bans/$uid');
  Future<void> kick(String roomId, String uid, {int? banMinutes = 60}) =>
      _api.post(
        '/live/$roomId/kick',
        body: {'userId': uid, 'banMinutes': banMinutes},
      );
  Future<void> setModerator(String roomId, String uid, bool enabled) =>
      _api.post(
        '/live/$roomId/moderators',
        body: {'userId': uid, 'enabled': enabled},
      );
  Future<void> requestSeat(String roomId) =>
      _api.post('/live/$roomId/seats/request');
  Future<void> cancelSeatRequest(String roomId) =>
      _api.delete('/live/$roomId/seats/request');
  Future<List<SeatRequest>> seatRequests(String roomId) async =>
      (await _api.get('/live/$roomId/seats/requests'))
          .list('items', SeatRequest.fromJson);
  Future<void> decideSeat(String roomId, String uid, bool accept) =>
      _api.post('/live/$roomId/seats/requests/$uid', body: {'accept': accept});
  Future<void> inviteToSeat(String roomId, String uid) =>
      _api.post('/live/$roomId/seats/invite', body: {'userId': uid});
  Future<void> respondToSeatInvite(String roomId, bool accept) =>
      _api.post('/live/$roomId/seats/invite/respond', body: {'accept': accept});
  Future<void> leaveSeat(String roomId) =>
      _api.post('/live/$roomId/seats/leave');
  Future<void> manageSeat(String roomId, int index, String action) =>
      _api.post('/live/$roomId/seats/$index', body: {'action': action});

  /// Shows seated guest [uid] in the host's stage spot, or restores the layout (null).
  /// Returns the room's swap as the server now has it.
  Future<String?> swapStage(String roomId, String? uid) async =>
      (await _api.post(
        '/live/$roomId/stage/swap',
        body: {'userId': uid},
      )).strOrNull('swappedUid');

  Future<Json?> pkForRoom(String roomId) async {
    final j = await _api.get('/live/$roomId/pk');
    return j.isEmpty ? null : j;
  }

  Future<PkBattle> pkInvite(String opponentId, int durationSec) async =>
      PkBattle.fromJson(
        (await _api.post(
          '/pk/invite',
          body: {'opponentId': opponentId, 'durationSec': durationSec},
        )).obj('battle'),
      );
  Future<PkBattle> pkRandom(int durationSec) async => PkBattle.fromJson(
    (await _api.post(
      '/pk/random',
      body: {'durationSec': durationSec},
    )).obj('battle'),
  );
  Future<void> pkRespond(String battleId, bool accept) =>
      _api.post('/pk/$battleId/respond', body: {'accept': accept});
  Future<void> pkCancel(String battleId) => _api.post('/pk/$battleId/cancel');
  Future<void> pkEnd(String battleId) => _api.post('/pk/$battleId/end');
  Future<void> pkNextRound(String battleId) =>
      _api.post('/pk/$battleId/next-round');
  Future<List<PkCandidate>> pkHosts({String tab = 'all'}) async =>
      (await _api.get(
        '/pk/hosts',
        query: {'tab': tab},
      )).list('items', PkCandidate.fromJson);

  /// One month of [uid]'s ended lives, grouped by the local day each started. [month] is
  /// the first of the month; days follow the device's current UTC offset.
  Future<LiveHistoryMonth> monthlyHistory(
    String uid,
    DateTime month, {
    Duration? utcOffset,
  }) async {
    final offset = utcOffset ?? DateTime.now().timeZoneOffset;
    return LiveHistoryMonth.fromJson(
      await _api.get(
        '/users/$uid/live-history/monthly',
        query: {'month': historyMonthKey(month), 'tz': utcOffsetLabel(offset)},
      ),
    );
  }

  /// How an ended live went (host or staff only; 409 while it is still running).
  Future<LiveSummary> summary(String roomId) async => LiveSummary.fromJson(
    (await _api.get('/live/$roomId/summary')).obj('summary'),
  );
}

/// `2026-03` for March 2026.
String historyMonthKey(DateTime month) =>
    '${month.year.toString().padLeft(4, '0')}-${month.month.toString().padLeft(2, '0')}';

/// `+06:00` / `-03:30` for a UTC offset, as the history endpoint takes it.
String utcOffsetLabel(Duration offset) {
  final minutes = offset.inMinutes;
  final sign = minutes < 0 ? '-' : '+';
  final abs = minutes.abs();
  String two(int n) => n.toString().padLeft(2, '0');
  return '$sign${two(abs ~/ 60)}:${two(abs % 60)}';
}

class EconomyRepository {
  EconomyRepository(this._api);
  final ApiClient _api;

  Future<List<Gift>> gifts() async =>
      (await _api.get('/gifts')).list('items', Gift.fromJson);

  // Money-moving calls take the caller's [idempotencyKey] (one per user intent, reused on a
  // manual retry). Without one, a key is minted per call, which only covers network retries.

  /// One gift to [receiverIds]. With [skipAbsent] (a group send in a room) the server
  /// drops who left and charges only for the rest: `receiverCount` says how many it reached.
  Future<({int diamonds, int receiverCount})> sendGift({
    required String giftId,
    required int quantity,
    required List<String> receiverIds,
    String? roomId,
    bool skipAbsent = false,
    String? idempotencyKey,
  }) async {
    final j = await _api.post(
      '/gifts/send',
      idempotent: true,
      idempotencyKey: idempotencyKey,
      body: {
        'giftId': giftId,
        'quantity': quantity,
        'receiverIds': receiverIds,
        'roomId': roomId,
        if (skipAbsent) 'skipAbsent': true,
      },
    );
    return (
      diamonds: j.integer('diamonds'),
      receiverCount: j.integer('receiverCount', receiverIds.length),
    );
  }

  Future<Wallet> wallet() async => Wallet.fromJson(await _api.get('/wallet'));
  Future<Paged<LedgerEntry>> ledger({String? currency, String? cursor}) async =>
      Paged.fromJson(
        await _api.get(
          '/wallet/ledger',
          query: {'currency': currency, 'cursor': cursor},
        ),
        LedgerEntry.fromJson,
      );
  Future<List<RechargePackage>> packages() async =>
      (await _api.get('/wallet/packages'))
          .list('items', RechargePackage.fromJson);

  /// Store receipts are verified with a key derived from the purchase itself, so every
  /// redelivery of the same purchase is the same request to the server.
  Future<Json> verifyGoogle(
    String productId,
    String token, {
    required String idempotencyKey,
  }) => _api.post(
    '/wallet/iap/verify',
    idempotencyKey: idempotencyKey,
    body: {'store': 'google', 'productId': productId, 'purchaseToken': token},
  );
  Future<Json> verifyApple(
    String transactionId, {
    required String idempotencyKey,
  }) => _api.post(
    '/wallet/iap/verify',
    idempotencyKey: idempotencyKey,
    body: {'store': 'apple', 'transactionId': transactionId},
  );

  Future<UserBrief> agentLookup(String shortId) async => UserBrief.fromJson(
    (await _api.get('/agent/lookup/${Uri.encodeComponent(shortId)}'))
        .obj('user'),
  );
  Future<int> agentRecharge(
    String target,
    int diamonds, {
    String? idempotencyKey,
  }) async => (await _api.post(
    '/agent/recharge',
    idempotent: true,
    idempotencyKey: idempotencyKey,
    body: {'target': target, 'diamonds': diamonds},
  )).integer('agentStock');
  Future<Paged<AgentRecharge>> agentHistory({
    String? cursor,
    String? shortId,
  }) async => Paged.fromJson(
    await _api.get('/agent/history', query: {'cursor': cursor, 'q': shortId}),
    AgentRecharge.fromJson,
  );

  /// Diamonds the platform added to the agent's own stock, newest first.
  Future<Paged<AgentStockTopup>> agentStockHistory({String? cursor}) async =>
      Paged.fromJson(
        await _api.get('/agent/stock-history', query: {'cursor': cursor}),
        AgentStockTopup.fromJson,
      );
  Future<AgentSummary> agentSummary() async =>
      AgentSummary.fromJson(await _api.get('/agent/summary'));

  /// The shop for one tier (1 VIP, 2 VVIP, 3 Crown, 4 King).
  Future<List<TierPackage>> tierPackages(int tier) async => (await _api.get(
    '/store/tier-packages',
    query: {'tier': '$tier'},
  )).list('items', TierPackage.fromJson);

  /// The user's packages of one tier, newest first, with the worn one marked.
  Future<List<OwnedTierPackage>> myTierPackages(int tier) async =>
      (await _api.get(
        '/store/tier-packages/mine',
        query: {'tier': '$tier'},
      )).list('items', OwnedTierPackage.fromJson);

  /// Buy (or renew) a package and wear it. Returns the new diamond balance.
  Future<int> buyTierPackage(String id, {String? idempotencyKey}) async =>
      (await _api.post(
        '/store/tier-packages/$id/purchase',
        idempotent: true,
        idempotencyKey: idempotencyKey,
      )).integer('diamonds');

  /// Wear an owned package; null takes the current one off.
  Future<void> wearTierPackage(String? id) =>
      _api.post('/store/tier-packages/wear', body: {'packageId': id});
  Future<List<StoreItem>> storeItems({String? type}) async => (await _api.get(
    '/store/items',
    query: {'type': type},
  )).list('items', StoreItem.fromJson);
  Future<Json> buyItem(String id, {String? idempotencyKey}) => _api.post(
    '/store/items/$id/purchase',
    idempotent: true,
    idempotencyKey: idempotencyKey,
  );

  /// What the user may wear: items they own, then items their tier includes
  /// (`viaVip`, available until the worn tier package ends).
  Future<
    List<({StoreItem item, DateTime? expiresAt, bool equipped, bool viaVip})>
  >
  owned() async => (await _api.get('/store/mine')).list(
    'items',
    (j) => (
      item: StoreItem.fromJson(j.obj('item')),
      expiresAt: j.date('expiresAt'),
      equipped: j.flag('equipped'),
      viaVip: j.str('source') == 'vip',
    ),
  );
  Future<void> equip(String? itemId, String type) =>
      _api.post('/store/equip', body: {'itemId': itemId, 'type': type});

  Future<Json> requestWithdrawal({
    required int diamonds,
    required String method,
    required Map<String, String> account,
    String? idempotencyKey,
  }) => _api.post(
    '/withdrawals',
    idempotent: true,
    idempotencyKey: idempotencyKey,
    body: {'diamonds': diamonds, 'method': method, 'account': account},
  );
  Future<List<Json>> withdrawals() async =>
      (await _api.get('/withdrawals')).list('items', (j) => j);

  /// Who may withdraw, at which rate per lakh, in which steps.
  Future<WithdrawalQuote> withdrawalQuote() async =>
      WithdrawalQuote.fromJson(await _api.get('/withdrawals/quote'));

  /// AsadSoft games, each with its lock for me. [inLive] lists the live room's games.
  Future<List<GameInfo>> games({bool inLive = false}) async => (await _api.get(
    '/games',
    query: {'context': inLive ? 'live' : 'app'},
  )).list('items', GameInfo.fromJson);

  /// Opens a provider session. No money moves here (AsadSoft calls our wallet when the
  /// player stakes), so no idempotency key: a retry just opens a fresh session.
  Future<GameLaunch> launchGame(
    String gameId, {
    bool inLive = false,
    String language = 'en',
  }) async => GameLaunch.fromJson(
    await _api.post(
      '/games/${Uri.encodeComponent(gameId)}/launch',
      body: {'context': inLive ? 'live' : 'app', 'language': language},
    ),
  );
}

/// Host agencies: browsing and joining as a host, and running one as its owner or admin.
class AgencyRepository {
  AgencyRepository(this._api);
  final ApiClient _api;

  // Everyone
  Future<List<TopAgency>> top({int limit = 20}) async => (await _api.get(
    '/agencies/top',
    query: {'limit': limit},
  )).list('items', TopAgency.fromJson);
  Future<List<AgencySummary>> search(String q) async => (await _api.get(
    '/agencies',
    query: {'q': q},
  )).list('items', AgencySummary.fromJson);
  Future<AgencyMembership?> membership() async {
    final m = (await _api.get('/agencies/membership')).objOrNull('membership');
    return m == null ? null : AgencyMembership.fromJson(m);
  }

  /// Apply to an agency as a `video` or `audio` host (sets the withdrawal rate).
  Future<void> apply(String agencyId, {required String hostType}) =>
      _api.post('/agencies/$agencyId/join', body: {'hostType': hostType});
  Future<void> leave() => _api.post('/agencies/leave');
  Future<List<AgencyInvitation>> myInvitations() async =>
      (await _api.get('/agencies/invitations'))
          .list('items', AgencyInvitation.fromJson);

  /// Accepting names the host type (`video` / `audio`) picked in the join dialog.
  Future<void> respondInvitation(
    String id, {
    required bool accept,
    String? hostType,
  }) => _api.post(
    '/agencies/invitations/$id',
    body: {'accept': accept, 'hostType': ?hostType},
  );

  // Owner and agency admins
  Future<AgencyDashboard> dashboard() async =>
      AgencyDashboard.fromJson(await _api.get('/agencies/mine'));
  Future<AgencySummary> updateProfile({String? name, String? logoUrl}) async =>
      AgencySummary.fromJson(
        (await _api.patch(
          '/agencies/mine',
          body: {'name': ?name, 'logoUrl': ?logoUrl},
        )).obj('agency'),
      );
  Future<String> uploadLogo(File file) => _api.upload(
    kind: 'agency-logo',
    file: file,
    contentType: _mime(file.path),
  );
  Future<List<AgencyMember>> members() async =>
      (await _api.get('/agencies/mine/members'))
          .list('items', AgencyMember.fromJson);
  Future<void> removeMember(String uid) =>
      _api.delete('/agencies/mine/members/$uid');
  Future<void> setRole(String uid, String role) =>
      _api.post('/agencies/mine/members/$uid/role', body: {'role': role});
  Future<void> lock(String uid) =>
      _api.post('/agencies/mine/members/$uid/lock');
  Future<void> setTarget(String uid, int? minutes) => _api.put(
    '/agencies/mine/members/$uid/target',
    body: {'minutes': minutes},
  );
  Future<AgencyAnalytics> hostAnalytics(String uid, {int days = 30}) async =>
      AgencyAnalytics.fromJson(
        await _api.get(
          '/agencies/mine/members/$uid/analytics',
          query: {'days': days},
        ),
      );
  Future<Paged<AgencyGiftRow>> hostGifts(String uid, {String? cursor}) async =>
      Paged.fromJson(
        await _api.get(
          '/agencies/mine/members/$uid/gifts',
          query: {'cursor': cursor},
        ),
        AgencyGiftRow.fromJson,
      );
  Future<Paged<AgencySessionRow>> hostSessions(
    String uid, {
    String? cursor,
  }) async => Paged.fromJson(
    await _api.get(
      '/agencies/mine/members/$uid/sessions',
      query: {'cursor': cursor},
    ),
    AgencySessionRow.fromJson,
  );
  Future<List<AgencyRequest>> requests() async =>
      (await _api.get('/agencies/mine/requests'))
          .list('items', AgencyRequest.fromJson);
  Future<void> decideRequest(String id, {required bool approve}) =>
      _api.post('/agencies/mine/requests/$id', body: {'approve': approve});
  Future<List<AgencyInvitation>> invitations() async =>
      (await _api.get('/agencies/mine/invitations'))
          .list('items', AgencyInvitation.fromJson);
  Future<AgencyInvitation> invite(String shortId) async =>
      AgencyInvitation.fromJson(
        (await _api.post(
          '/agencies/mine/invitations',
          body: {'target': shortId},
        )).obj('invitation'),
      );
  Future<void> cancelInvitation(String id) =>
      _api.delete('/agencies/mine/invitations/$id');
  Future<AgencyAnalytics> analytics({int days = 30}) async =>
      AgencyAnalytics.fromJson(
        await _api.get('/agencies/mine/analytics', query: {'days': days}),
      );
  Future<AgencyLeaderboard> leaderboard({String? periodKey}) async =>
      AgencyLeaderboard.fromJson(
        await _api.get(
          '/agencies/mine/leaderboard',
          query: {'periodKey': periodKey},
        ),
      );
  Future<Paged<AgencyAuditRow>> audit({String? cursor}) async => Paged.fromJson(
    await _api.get('/agencies/mine/audit', query: {'cursor': cursor}),
    AgencyAuditRow.fromJson,
  );
}

class SocialRepository {
  SocialRepository(this._api);
  final ApiClient _api;

  Future<Paged<Conversation>> conversations({String? cursor}) async =>
      Paged.fromJson(
        await _api.get('/chat/conversations', query: {'cursor': cursor}),
        Conversation.fromJson,
      );
  Future<String> conversationWith(String uid) async =>
      (await _api.post('/chat/conversations', body: {'userId': uid})).str('id');
  Future<Paged<ChatMessage>> messages(
    String conversationId, {
    String? cursor,
  }) async => Paged.fromJson(
    await _api.get(
      '/chat/conversations/$conversationId/messages',
      query: {'cursor': cursor, 'limit': 30},
    ),
    ChatMessage.fromJson,
  );
  Future<ChatMessage> send({
    required String to,
    String? text,
    String? mediaUrl,
    required String clientId,
  }) async => ChatMessage.fromJson(
    (await _api.post(
      '/chat/messages',
      body: {
        'toUserId': to,
        'type': mediaUrl != null ? 'image' : 'text',
        'text': text,
        'mediaUrl': mediaUrl,
        'clientId': clientId,
      },
    )).obj('message'),
  );
  Future<void> markRead(String conversationId) =>
      _api.post('/chat/conversations/$conversationId/read');

  /// Takes back a message the caller sent; both sides then see a placeholder.
  Future<void> unsend(String messageId) =>
      _api.post('/chat/messages/$messageId/unsend');

  Future<Paged<FeedPost>> feed(
    String tab, {
    String? cursor,
    String? authorId,
  }) async => Paged.fromJson(
    await _api.get(
      '/feed',
      query: {'tab': tab, 'cursor': cursor, 'authorId': authorId},
    ),
    FeedPost.fromJson,
  );
  Future<FeedPost> createPost(String text, List<String> imageUrls) async =>
      FeedPost.fromJson(
        (await _api.post(
          '/feed',
          body: {
            'text': text,
            'media': [
              for (final u in imageUrls) {'url': u, 'type': 'image'},
            ],
          },
        )).obj('post'),
      );
  Future<FeedPost> post(String id) async =>
      FeedPost.fromJson((await _api.get('/feed/$id')).obj('post'));
  Future<void> deletePost(String id) => _api.delete('/feed/$id');
  Future<int> like(String id, bool like) async =>
      (like
              ? await _api.post('/feed/$id/like')
              : await _api.delete('/feed/$id/like'))
          .integer('likeCount');
  Future<Paged<FeedComment>> comments(String id, {String? cursor}) async =>
      Paged.fromJson(
        await _api.get('/feed/$id/comments', query: {'cursor': cursor}),
        FeedComment.fromJson,
      );
  Future<FeedComment> comment(String id, String text) async =>
      FeedComment.fromJson(
        (await _api.post(
          '/feed/$id/comments',
          body: {'text': text},
        )).obj('comment'),
      );

  Future<Paged<AppNotification>> notifications({String? cursor}) async =>
      Paged.fromJson(
        await _api.get('/notifications', query: {'cursor': cursor}),
        AppNotification.fromJson,
      );
  Future<({int notifications, int chat})> unreadCounts() async {
    final j = await _api.get('/notifications/unread-count');
    return (notifications: j.integer('notifications'), chat: j.integer('chat'));
  }

  Future<void> markAllNotificationsRead() =>
      _api.post('/notifications/read', body: {'ids': 'all'});
}

/// The Moderation panel (`/moderator/*`), for platform moderators. Every rule is the
/// server's; a refusal comes back as an [ApiException] whose message is shown as is.
class ModerationRepository {
  ModerationRepository(this._api);
  final ApiClient _api;

  /// [status] is `all`, `banned` or `active`. An empty [query] lists the newest accounts.
  Future<Paged<ModeratedUser>> search({
    String query = '',
    String status = 'all',
    String? cursor,
  }) async => Paged.fromJson(
    await _api.get(
      '/moderator/users',
      query: {'q': query, 'status': status, 'cursor': cursor},
    ),
    ModeratedUser.fromJson,
  );

  Future<ModeratedUser> user(String uid) async => ModeratedUser.fromJson(
    (await _api.get('/moderator/users/$uid')).obj('user'),
  );

  /// [days] is 1, 7 or 30; null bans until lifted. With [banDevices], every phone the
  /// account used is blocked and the walk goes on to the accounts on them. Keep one
  /// [idempotencyKey] per ban the moderator means, so a retry after a timeout never bans (or
  /// walks) twice.
  Future<({ModeratedUser user, DeviceBanSummary? devices, bool replayed})> ban(
    String uid, {
    required String reason,
    int? days,
    bool banDevices = false,
    required String idempotencyKey,
  }) async {
    final j = await _api.post(
      '/moderator/users/$uid/ban',
      body: {'reason': reason, 'days': days, 'banDevices': banDevices},
      idempotent: true,
      idempotencyKey: idempotencyKey,
    );
    return (
      user: ModeratedUser.fromJson(j.obj('user')),
      devices: switch (j.objOrNull('devices')) {
        final d? => DeviceBanSummary.fromJson(d),
        null => null,
      },
      replayed: j.flag('replayed'),
    );
  }

  Future<ModeratedUser> unban(String uid) async => ModeratedUser.fromJson(
    (await _api.post('/moderator/users/$uid/unban')).obj('user'),
  );

  Future<List<ModeratedDevice>> devices(String uid) async =>
      (await _api.get('/moderator/users/$uid/devices'))
          .list('items', ModeratedDevice.fromJson);

  /// What banning [uid] with its devices would do. Writes nothing.
  Future<DeviceBanSummary> deviceBanPreview(String uid, {int? days}) async =>
      DeviceBanSummary.fromJson(
        await _api.get(
          '/moderator/users/$uid/device-ban-preview',
          query: {'days': days},
        ),
      );

  /// What blocking one device would do. Writes nothing.
  Future<DeviceBanSummary> blockDevicePreview(
    String deviceKey, {
    int? days,
  }) async => DeviceBanSummary.fromJson(
    await _api.get(
      '/moderator/devices/$deviceKey/ban-preview',
      query: {'days': days},
    ),
  );

  /// Block one device and walk from it. Moderators never unblock: staff do, in the dashboard.
  Future<DeviceBanSummary> banDevice(
    String deviceKey, {
    required String reason,
    int? days,
    required String idempotencyKey,
  }) async => DeviceBanSummary.fromJson(
    await _api.post(
      '/moderator/devices/$deviceKey/ban',
      body: {'reason': reason, 'days': days},
      idempotent: true,
      idempotencyKey: idempotencyKey,
    ),
  );

  Future<List<ModeratedRoomBan>> roomBans(String uid) async =>
      (await _api.get('/moderator/users/$uid/room-bans'))
          .list('items', ModeratedRoomBan.fromJson);

  Future<void> liftRoomBan(String hostId, String uid) =>
      _api.delete('/moderator/room-bans/$hostId/$uid');

  /// End someone's live for everyone in it.
  Future<void> endLive(String roomId) =>
      _api.post('/moderator/live/$roomId/end');
}

/// Coin bags in lives (`/coin-bags`).
class CoinBagRepository {
  CoinBagRepository(this._api);
  final ApiClient _api;

  /// The release options, whether I may release, and the server's clock.
  Future<({CoinBagConfig config, String? serverNow})> config() async {
    final j = await _api.get('/coin-bags/config');
    return (
      config: CoinBagConfig.fromJson(j),
      serverNow: j.strOrNull('serverNow'),
    );
  }

  /// Running bags (newest first) and what I already grabbed from them.
  Future<({List<CoinBag> bags, Map<String, int> grabbed, String? serverNow})>
  active() async {
    final j = await _api.get('/coin-bags/active');
    final grabbed = j.obj('grabbed');
    return (
      bags: [
        for (final b in (j['items'] as List?) ?? const []) ?CoinBag.tryParse(b),
      ],
      grabbed: {
        for (final e in grabbed.entries)
          if (e.value is num) e.key: (e.value as num).toInt(),
      },
      serverNow: j.strOrNull('serverNow'),
    );
  }

  /// Puts [amount] diamonds into a bag in [roomId], split into [shareCount] shares. Keyed:
  /// a retry with the same [idempotencyKey] returns the same bag and charges once.
  Future<({CoinBag bag, int balance})> release({
    required String roomId,
    required int amount,
    required int shareCount,
    required String idempotencyKey,
  }) async {
    final j = await _api.post(
      '/coin-bags',
      idempotent: true,
      idempotencyKey: idempotencyKey,
      body: {'roomId': roomId, 'amount': amount, 'shareCount': shareCount},
    );
    final bag = CoinBag.tryParse(j['bag']);
    if (bag == null) throw const FormatException('Malformed coin bag');
    return (bag: bag, balance: j.integer('balance'));
  }

  /// One share, once: a repeat returns the share I already have (`duplicate`).
  Future<CoinBagGrab> grab(String bagId) async {
    final j = await _api.post('/coin-bags/$bagId/grab');
    return (
      amount: j.integer('amount'),
      remote: j.flag('remote'),
      balance: j.integer('balance'),
      duplicate: j.flag('duplicate'),
    );
  }
}
