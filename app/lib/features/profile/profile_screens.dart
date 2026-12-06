import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:uuid/uuid.dart';

import '../../core/config/env.dart';
import '../../core/deep_links/deep_link.dart';
import '../../core/deep_links/share_link.dart';
import '../../core/media/avatar_picker.dart';
import '../../core/providers.dart';
import '../../core/theme/bb_colors.dart';
import '../../core/utils/format.dart';
import '../../core/widgets/wallet_balance.dart';
import '../../core/widgets/widgets.dart';
import '../../models/models.dart';
import '../store/tier_packages_screen.dart';
import 'birthday_tile.dart';

final userProvider = FutureProvider.autoDispose.family<PublicUser, String>(
  (ref, uid) => ref.watch(accountRepo).user(uid),
);
final _supportersProvider = FutureProvider.autoDispose.family(
  (ref, String uid) => ref.watch(accountRepo).liveSupporters(uid),
);
final _blockedProvider = FutureProvider.autoDispose(
  (ref) => ref.watch(accountRepo).blocked(),
);

/// People the signed-in user banned from their lives ("Remove from live", "Ban from my
/// lives"). Unblocking someone lifts their ban too, so both lists reload together.
final _liveBansProvider = FutureProvider.autoDispose(
  (ref) => ref.watch(liveRepo).liveBans(),
);
final _versionProvider = FutureProvider((_) => PackageInfo.fromPlatform());

class MeScreen extends ConsumerWidget {
  const MeScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final me = ref.watch(meProvider);
    final unread = ref.watch(unreadProvider).value;
    final p = me.profile;
    return Scaffold(
      body: RefreshIndicator(
        onRefresh: () => ref.read(sessionProvider.notifier).refresh(),
        child: ListView(
          padding: EdgeInsets.zero,
          children: [
            Container(
              padding: EdgeInsets.fromLTRB(
                20,
                MediaQuery.paddingOf(context).top + 16,
                20,
                20,
              ),
              decoration: const BoxDecoration(
                gradient: BBColors.champagneGradient,
              ),
              child: Column(
                children: [
                  Row(
                    children: [
                      const Spacer(),
                      IconButton(
                        tooltip: 'Notifications',
                        onPressed: () => context.push('/notifications'),
                        icon: Badge(
                          isLabelVisible: (unread?.notifications ?? 0) > 0,
                          label: Text('${unread?.notifications ?? 0}'),
                          child: const Icon(Icons.notifications_none_rounded),
                        ),
                      ),
                      IconButton(
                        tooltip: 'Settings',
                        onPressed: () => context.push('/settings'),
                        icon: const Icon(Icons.settings_outlined),
                      ),
                    ],
                  ),
                  BBAvatar.user(p.brief, size: 92),
                  const SizedBox(height: 12),
                  Text(
                    p.brief.displayName,
                    textAlign: TextAlign.center,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.headlineSmall,
                  ),
                  const SizedBox(height: 6),
                  Wrap(
                    alignment: WrapAlignment.center,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    spacing: 6,
                    runSpacing: 4,
                    children: [
                      Text(
                        'ID ${p.brief.shortId}',
                        style: const TextStyle(color: BBColors.inkMuted),
                      ),
                      LevelBadge(p.brief.level),
                      VipBadge(p.brief.vipTier),
                    ],
                  ),
                  const SizedBox(height: 16),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                    children: [
                      _Stat(
                        'Followers',
                        p.followers,
                        () => context.push('/user/${p.id}/followers'),
                      ),
                      _Stat(
                        'Following',
                        p.following,
                        () => context.push('/user/${p.id}/following'),
                      ),
                    ],
                  ),
                  const SizedBox(height: 16),
                  _LevelCard(progress: me.levelProgress),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.all(16),
              child: Row(
                children: [
                  Expanded(
                    child: _WalletTile(
                      label: 'Diamonds',
                      child: DiamondAmount(
                        me.wallet.diamonds,
                        style: const TextStyle(fontSize: 18),
                      ),
                      onTap: () => context.push('/wallet'),
                    ),
                  ),
                ],
              ),
            ),
            const _MenuCard(
              children: [
                Padding(
                  padding: EdgeInsets.fromLTRB(16, 14, 16, 0),
                  child: Align(
                    alignment: AlignmentDirectional.centerStart,
                    child: Text(
                      'Packages',
                      style: TextStyle(
                        fontWeight: FontWeight.w700,
                        fontSize: 15,
                      ),
                    ),
                  ),
                ),
                TierPackageTiles(),
              ],
            ),
            if (me.isPlatformModerator) ...[
              const SizedBox(height: 12),
              _MenuCard(
                children: [
                  _MenuItem(
                    icon: Icons.gavel_rounded,
                    label: 'Moderation · find and ban accounts',
                    onTap: () => context.push('/moderation'),
                  ),
                ],
              ),
            ],
            const SizedBox(height: 12),
            _MenuCard(
              children: [
                _MenuItem(
                  icon: Icons.storefront_outlined,
                  label: 'Store · frames & entries',
                  onTap: () => context.push('/store'),
                ),
                _MenuItem(
                  icon: Icons.casino_outlined,
                  label: 'Games',
                  onTap: () => context.push('/games'),
                ),
                _MenuItem(
                  icon: Icons.emoji_events_outlined,
                  label: 'Rankings',
                  onTap: () => context.push('/leaderboard'),
                ),
              ],
            ),
            const SizedBox(height: 12),
            _MenuCard(
              children: [
                _MenuItem(
                  icon: Icons.history_rounded,
                  label: 'Broadcasting History',
                  onTap: () => context.push('/history'),
                ),
                _MenuItem(
                  icon: Icons.groups_2_outlined,
                  label: 'Host agency',
                  onTap: () => context.push('/agency'),
                ),
                if (me.isAgent)
                  _MenuItem(
                    icon: Icons.storefront_rounded,
                    label:
                        'Agent recharge · ${Fmt.diamonds(me.wallet.agentStock)} stock',
                    onTap: () => context.push('/agent'),
                  ),
                _MenuItem(
                  icon: Icons.account_balance_outlined,
                  label: 'Withdraw diamonds',
                  onTap: () => context.push('/wallet/withdraw'),
                ),
              ],
            ),
            const SizedBox(height: 32),
          ],
        ),
      ),
    );
  }
}

class _LevelCard extends StatelessWidget {
  const _LevelCard({required this.progress});
  final LevelProgress progress;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.all(14),
    decoration: BoxDecoration(
      color: BBColors.surface,
      borderRadius: BorderRadius.circular(16),
      border: Border.all(color: BBColors.border),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            LevelBadge(progress.level),
            const Spacer(),
            Text(
              progress.isMaxLevel
                  ? 'Max level'
                  : 'Next at ${Fmt.compact(progress.nextLevelPoints ?? 0)}',
              style: const TextStyle(color: BBColors.inkMuted, fontSize: 12),
            ),
          ],
        ),
        const SizedBox(height: 10),
        ClipRRect(
          borderRadius: BorderRadius.circular(6),
          child: LinearProgressIndicator(
            value: progress.fraction,
            minHeight: 8,
            backgroundColor: BBColors.surfaceMuted,
            valueColor: const AlwaysStoppedAnimation(BBColors.gold),
          ),
        ),
        const SizedBox(height: 6),
        Text(
          '${Fmt.full(progress.points)} points · recharge and receive gifts to level up',
          style: const TextStyle(color: BBColors.inkSubtle, fontSize: 11),
        ),
      ],
    ),
  );
}

class _Stat extends StatelessWidget {
  const _Stat(this.label, this.value, this.onTap);
  final String label;
  final int value;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) => InkWell(
    onTap: onTap,
    borderRadius: BorderRadius.circular(12),
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
      child: Column(
        children: [
          Text(
            Fmt.compact(value),
            style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 18),
          ),
          Text(label, style: const TextStyle(color: BBColors.inkMuted)),
        ],
      ),
    ),
  );
}

class _WalletTile extends StatelessWidget {
  const _WalletTile({
    required this.label,
    required this.child,
    required this.onTap,
  });
  final String label;
  final Widget child;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) => Card(
    child: InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(18),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(label, style: const TextStyle(color: BBColors.inkMuted)),
            const SizedBox(height: 6),
            // Large balances shrink to fit a half-width tile rather than overflow it.
            FittedBox(fit: BoxFit.scaleDown, child: child),
          ],
        ),
      ),
    ),
  );
}

class _MenuCard extends StatelessWidget {
  const _MenuCard({required this.children});
  final List<Widget> children;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 16),
    child: Card(child: Column(children: children)),
  );
}

class _MenuItem extends StatelessWidget {
  const _MenuItem({
    required this.icon,
    required this.label,
    required this.onTap,
  });
  final IconData icon;
  final String label;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) => ListTile(
    leading: Icon(icon),
    title: Text(label),
    trailing: const Icon(
      Icons.chevron_right_rounded,
      color: BBColors.inkSubtle,
    ),
    onTap: onTap,
  );
}

/// Opens a profile from its short ID (a shared `/u/<shortId>` link): the API resolves it,
/// then the usual profile shows under its uid.
class UserByShortIdScreen extends ConsumerWidget {
  const UserByShortIdScreen({super.key, required this.shortId});
  final String shortId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final user = ref.watch(userProvider(shortId));
    return switch (user) {
      AsyncData(:final value) => UserProfileScreen(uid: value.id),
      _ => Scaffold(
        appBar: AppBar(),
        body: AsyncView(
          value: user,
          onRetry: () => ref.invalidate(userProvider(shortId)),
          data: (_) => const SizedBox.shrink(),
        ),
      ),
    };
  }
}

class UserProfileScreen extends ConsumerWidget {
  const UserProfileScreen({super.key, required this.uid});
  final String uid;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final user = ref.watch(userProvider(uid));
    final me = ref.watch(meProvider);
    final isMe = me.id == uid;
    final myDiamonds = isMe ? me.wallet.diamonds : null;
    return Scaffold(
      appBar: AppBar(
        actions: [
          if (user.value?.brief case final u? when u.shortId.isNotEmpty)
            Builder(
              builder: (anchor) => IconButton(
                tooltip: 'Share',
                icon: const Icon(Icons.share_rounded),
                onPressed: () => shareDeepLink(
                  anchor,
                  ProfileLink(u.shortId),
                  'Follow ${u.displayName} on BigBoss Live',
                ),
              ),
            ),
          if (!isMe)
            PopupMenuButton<String>(
              onSelected: (v) async {
                try {
                  if (v == 'report') {
                    await ReportSheet.show(
                      context,
                      targetType: 'user',
                      targetId: uid,
                    );
                  }
                  if (v == 'block') {
                    // Unblocking also lifts a ban from my lives (server side).
                    await ref
                        .read(accountRepo)
                        .block(uid, !(user.value?.isBlocked ?? false));
                    ref.invalidate(userProvider(uid));
                  }
                  if (v == 'live_unban') {
                    await ref.read(liveRepo).liftLiveBan(uid);
                    ref.invalidate(userProvider(uid));
                    if (context.mounted) {
                      showMessage(context, 'They can join your lives again');
                    }
                  }
                } catch (e) {
                  if (context.mounted) showError(context, e);
                }
              },
              itemBuilder: (_) => [
                const PopupMenuItem(value: 'report', child: Text('Report')),
                PopupMenuItem(
                  value: 'block',
                  child: Text(
                    user.value?.isBlocked ?? false ? 'Unblock' : 'Block',
                  ),
                ),
                if ((user.value?.liveBanned ?? false) &&
                    !(user.value?.isBlocked ?? false))
                  const PopupMenuItem(
                    value: 'live_unban',
                    child: Text('Unban from my lives'),
                  ),
              ],
            ),
        ],
      ),
      body: AsyncView(
        value: user,
        onRetry: () => ref.invalidate(userProvider(uid)),
        data: (u) => RefreshIndicator(
          onRefresh: () {
            ref.invalidate(_supportersProvider(uid));
            return ref.refresh(userProvider(uid).future);
          },
          child: ListView(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.all(20),
            children: [
              Center(child: BBAvatar.user(u.brief, size: 100, live: u.isLive)),
              const SizedBox(height: 12),
              Center(
                child: Text(
                  u.brief.displayName,
                  style: Theme.of(context).textTheme.headlineSmall,
                ),
              ),
              const SizedBox(height: 6),
              Wrap(
                alignment: WrapAlignment.center,
                crossAxisAlignment: WrapCrossAlignment.center,
                spacing: 6,
                runSpacing: 4,
                children: [
                  Text(
                    'ID ${u.brief.shortId}',
                    style: const TextStyle(color: BBColors.inkMuted),
                  ),
                  LevelBadge(u.brief.level),
                  VipBadge(u.brief.vipTier),
                ],
              ),
              // My own balance follows `wallet:updated`; anyone else's is as of loading.
              if ((myDiamonds ?? u.diamonds) case final diamonds?)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Center(child: WalletBalance(diamonds, size: 15)),
                ),
              if (u.bio.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 12),
                  child: Text(u.bio, textAlign: TextAlign.center),
                ),
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                children: [
                  _Stat(
                    'Followers',
                    u.followers,
                    () => context.push('/user/$uid/followers'),
                  ),
                  _Stat(
                    'Following',
                    u.following,
                    () => context.push('/user/$uid/following'),
                  ),
                ],
              ),
              const SizedBox(height: 20),
              if (!isMe) _ProfileActions(user: u),
              if (u.isLive && u.liveRoomId != null) ...[
                const SizedBox(height: 12),
                FilledButton.icon(
                  onPressed: () => context.push('/live/${u.liveRoomId}'),
                  icon: const Icon(Icons.live_tv_rounded),
                  label: const Text('Watch live now'),
                ),
              ],
              const SizedBox(height: 24),
              Text(
                'Top supporters · this live',
                style: Theme.of(context).textTheme.titleMedium,
              ),
              _Supporters(uid: uid),
            ],
          ),
        ),
      ),
    );
  }
}

/// Follow and Message, each busy while its request runs so repeat taps don't stack up.
class _ProfileActions extends ConsumerStatefulWidget {
  const _ProfileActions({required this.user});
  final PublicUser user;
  @override
  ConsumerState<_ProfileActions> createState() => _ProfileActionsState();
}

class _ProfileActionsState extends ConsumerState<_ProfileActions> {
  bool _following = false;
  bool _opening = false;

  Future<void> _follow(bool follow) async {
    if (_following) return;
    setState(() => _following = true);
    try {
      await ref.read(accountRepo).follow(widget.user.id, follow);
      ref.invalidate(userProvider(widget.user.id));
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _following = false);
    }
  }

  Future<void> _message() async {
    if (_opening) return;
    setState(() => _opening = true);
    try {
      final id = await ref.read(socialRepo).conversationWith(widget.user.id);
      if (mounted) {
        unawaited(context.push('/chat/$id', extra: widget.user.brief));
      }
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _opening = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final u = widget.user;
    return Row(
      children: [
        Expanded(
          child: u.isFollowing
              ? OutlinedButton(
                  onPressed: _following ? null : () => _follow(false),
                  child: const Text('Following'),
                )
              : GoldButton(
                  label: 'Follow',
                  height: 48,
                  loading: _following,
                  onPressed: () => _follow(true),
                ),
        ),
        const SizedBox(width: 12),
        Expanded(
          child: OutlinedButton.icon(
            icon: _opening
                ? const SizedBox.square(
                    dimension: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.chat_bubble_outline_rounded),
            label: const Text('Message'),
            onPressed: u.isBlocked || _opening ? null : _message,
          ),
        ),
      ],
    );
  }
}

/// Gifters of this user's current live, ranked; empty once the live ends.
class _Supporters extends ConsumerWidget {
  const _Supporters({required this.uid});
  final String uid;

  static const _medals = ['🥇', '🥈', '🥉'];

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final result = ref.watch(_supportersProvider(uid));
    Widget note(String text) => Padding(
      padding: const EdgeInsets.all(16),
      child: Text(text, style: const TextStyle(color: BBColors.inkSubtle)),
    );
    return result.when(
      loading: () => const Padding(
        padding: EdgeInsets.all(16),
        child: Center(child: CircularProgressIndicator()),
      ),
      error: (e, _) => const SizedBox.shrink(),
      data: (r) {
        final items = [
          for (final c in r.items)
            if (c.user != null) (user: c.user!, diamonds: c.diamonds),
        ];
        if (!r.live) {
          return note(
            'Supporters of the current live show here. '
            'The list resets when the live ends.',
          );
        }
        if (items.isEmpty) return note('No gifts in this live yet');
        return Column(
          children: [
            for (final (i, c) in items.take(10).indexed)
              UserTile(
                user: c.user,
                subtitle: i < _medals.length
                    ? '${_medals[i]} #${i + 1}'
                    : '#${i + 1}',
                trailing: DiamondAmount(c.diamonds),
              ),
          ],
        );
      },
    );
  }
}

/// Tappable user card inside a live room: follow, profile, report, moderation.
/// Report flow used for users, rooms, posts and comments.
class ReportSheet extends ConsumerStatefulWidget {
  const ReportSheet({
    super.key,
    required this.targetType,
    required this.targetId,
    this.initialReason = 'spam',
  });
  final String targetType;
  final String targetId;

  /// Preselected reason (`child_safety` from Settings → Safety).
  final String initialReason;

  static Future<void> show(
    BuildContext context, {
    required String targetType,
    required String targetId,
    String initialReason = 'spam',
  }) => showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    // The sheet's own context: the caller's sits inside a Scaffold, which removes the
    // keyboard inset, so the field would end up under the keyboard.
    builder: (sheet) => Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(sheet).bottom),
      child: ReportSheet(
        targetType: targetType,
        targetId: targetId,
        initialReason: initialReason,
      ),
    ),
  );

  /// A safety concern about nothing in particular (Settings → Safety). Its id is new each
  /// time, so one open concern never blocks the next, and details are required.
  static Future<void> showConcern(BuildContext context) => show(
    context,
    targetType: 'concern',
    targetId: const Uuid().v4(),
    initialReason: 'child_safety',
  );

  @override
  ConsumerState<ReportSheet> createState() => _ReportSheetState();
}

/// Report reasons, in the order shown. Mirrors `REPORT_REASONS` in `packages/shared`
/// (`test/legal_contract_test.dart`); child safety comes first.
const reportReasons = {
  'child_safety': 'Child sexual exploitation or endangerment',
  'spam': 'Spam or scam',
  'harassment': 'Harassment or bullying',
  'nudity': 'Nudity or sexual content',
  'violence': 'Violence',
  'hate': 'Hate speech',
  'underage': 'Underage user',
  'other': 'Something else',
};

class _ReportSheetState extends ConsumerState<ReportSheet> {
  late String _reason = widget.initialReason;
  final _details = TextEditingController();
  bool _busy = false;

  bool get _concern => widget.targetType == 'concern';

  @override
  void dispose() {
    _details.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy) return;
    if (_concern && _details.text.trim().length < 10) {
      showMessage(context, 'Describe what happened (at least 10 characters).');
      return;
    }
    setState(() => _busy = true);
    try {
      await ref
          .read(accountRepo)
          .report(
            targetType: widget.targetType,
            targetId: widget.targetId,
            reason: _reason,
            details: _details.text.trim(),
          );
      if (!mounted) return;
      // The messenger outlives the sheet; this context is gone once it pops.
      final messenger = ScaffoldMessenger.of(context);
      Navigator.of(context).pop();
      messenger
        ..hideCurrentSnackBar()
        ..showSnackBar(
          const SnackBar(
            content: Text(
              'Thanks. Our safety team reviews every report, child safety first.',
            ),
          ),
        );
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => SafeArea(
    // Seven reasons, a field and a button don't fit a small phone with the keyboard up.
    child: SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            _concern ? 'Report a safety concern' : 'Report',
            style: Theme.of(context).textTheme.titleLarge,
          ),
          const SizedBox(height: 8),
          RadioGroup<String>(
            groupValue: _reason,
            onChanged: (v) => setState(() => _reason = v ?? 'spam'),
            child: Column(
              children: [
                for (final e in reportReasons.entries)
                  RadioListTile<String>(
                    value: e.key,
                    title: Text(e.value),
                    dense: true,
                    contentPadding: EdgeInsets.zero,
                  ),
              ],
            ),
          ),
          if (_reason == 'child_safety')
            const Padding(
              padding: EdgeInsets.only(bottom: 8),
              child: Text(
                'If a child is in immediate danger, contact your local police or '
                'emergency services now.',
                style: TextStyle(color: BBColors.danger, fontSize: 13),
              ),
            ),
          TextField(
            controller: _details,
            maxLength: 1000,
            maxLines: 3,
            decoration: InputDecoration(
              hintText: _concern
                  ? 'What happened, and who was involved (name or ID)?'
                  : 'Anything else we should know? (optional)',
            ),
          ),
          const SizedBox(height: 8),
          GoldButton(
            label: 'Submit report',
            loading: _busy,
            onPressed: _submit,
          ),
        ],
      ),
    ),
  );
}

class FollowListScreen extends ConsumerWidget {
  const FollowListScreen({
    super.key,
    required this.uid,
    required this.direction,
  });
  final String uid;
  final String direction;

  @override
  Widget build(BuildContext context, WidgetRef ref) => Scaffold(
    appBar: AppBar(
      title: Text(direction == 'followers' ? 'Followers' : 'Following'),
    ),
    body: PagedList<UserBrief>(
      load: (cursor) =>
          ref.read(accountRepo).follows(uid, direction, cursor: cursor),
      itemBuilder: (context, u) =>
          UserTile(user: u, onTap: () => context.push('/user/${u.id}')),
      empty: const EmptyState(
        icon: Icons.people_outline,
        title: 'Nobody here yet',
      ),
    ),
  );
}

class SearchScreen extends ConsumerStatefulWidget {
  const SearchScreen({super.key});
  @override
  ConsumerState<SearchScreen> createState() => _SearchScreenState();
}

class _SearchScreenState extends ConsumerState<SearchScreen> {
  List<UserBrief>? _results;
  Object? _error;
  Timer? _debounce;

  /// Only the latest query's answer is shown; a slow earlier one must not overwrite it.
  int _seq = 0;

  @override
  void dispose() {
    _debounce?.cancel();
    super.dispose();
  }

  void _onChanged(String q) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 350), () async {
      final seq = ++_seq;
      if (q.trim().isEmpty) {
        return setState(() {
          _results = null;
          _error = null;
        });
      }
      try {
        final r = await ref.read(accountRepo).search(q.trim());
        if (mounted && seq == _seq) {
          setState(() {
            _results = r;
            _error = null;
          });
        }
      } catch (e) {
        if (mounted && seq == _seq) setState(() => _error = e);
      }
    });
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: TextField(
        autofocus: true,
        onChanged: _onChanged,
        decoration: const InputDecoration(
          hintText: 'Search name or ID',
          prefixIcon: Icon(Icons.search),
        ),
      ),
    ),
    body: _error != null
        ? ErrorView(error: _error!)
        : _results == null
        ? const EmptyState(
            icon: Icons.person_search_outlined,
            title: 'Find people',
            message: 'Search by display name or BigBoss ID',
          )
        : _results!.isEmpty
        ? const EmptyState(icon: Icons.search_off_rounded, title: 'No matches')
        : ListView(
            children: [
              for (final u in _results!)
                UserTile(user: u, onTap: () => context.push('/user/${u.id}')),
            ],
          ),
  );
}

class _SectionLabel extends StatelessWidget {
  const _SectionLabel(this.text);
  final String text;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
    child: Text(
      text.toUpperCase(),
      style: const TextStyle(
        color: BBColors.inkSubtle,
        fontSize: 12,
        fontWeight: FontWeight.w700,
        letterSpacing: 0.6,
      ),
    ),
  );
}

/// Legal pages open in an in-app browser tab, so the app is still there behind them.
Future<void> _open(String url) =>
    launchUrl(Uri.parse(url), mode: LaunchMode.inAppBrowserView);

class SettingsScreen extends ConsumerWidget {
  const SettingsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cfg = ref.watch(appConfigProvider).value;
    final version = ref.watch(_versionProvider).value;
    return Scaffold(
      appBar: AppBar(title: const Text('Settings')),
      body: ListView(
        children: [
          ListTile(
            leading: const Icon(Icons.edit_outlined),
            title: const Text('Edit profile'),
            onTap: () => context.push('/settings/profile'),
          ),
          ListTile(
            leading: const Icon(Icons.block_outlined),
            title: const Text('Blocked & banned users'),
            onTap: () => context.push('/settings/blocked'),
          ),
          const Divider(),
          const _SectionLabel('Safety'),
          ListTile(
            leading: const Icon(Icons.shield_outlined),
            title: const Text('Report a child safety concern'),
            subtitle: const Text('Exploitation or endangerment of a minor'),
            onTap: () => ReportSheet.showConcern(context),
          ),
          ListTile(
            leading: const Icon(Icons.child_care_outlined),
            title: const Text('Child safety standards'),
            onTap: () => _open(cfg?.childSafetyUrl ?? Env.childSafetyUrl),
          ),
          ListTile(
            leading: const Icon(Icons.groups_outlined),
            title: const Text('Community guidelines'),
            onTap: () => _open(
              cfg?.communityGuidelinesUrl ?? Env.communityGuidelinesUrl,
            ),
          ),
          const Divider(),
          ListTile(
            leading: const Icon(Icons.description_outlined),
            title: const Text('Terms of service'),
            onTap: () => _open(cfg?.termsUrl ?? Env.termsUrl),
          ),
          ListTile(
            leading: const Icon(Icons.privacy_tip_outlined),
            title: const Text('Privacy policy'),
            onTap: () => _open(cfg?.privacyUrl ?? Env.privacyUrl),
          ),
          ListTile(
            leading: const Icon(Icons.support_agent_outlined),
            title: const Text('Contact support'),
            onTap: () => launchUrl(
              Uri.parse('mailto:${cfg?.supportEmail ?? Env.supportEmail}'),
            ),
          ),
          const Divider(),
          ListTile(
            leading: const Icon(Icons.logout_rounded),
            title: const Text('Sign out'),
            onTap: () async {
              await ref.read(sessionProvider.notifier).signOut();
            },
          ),
          if (version != null)
            Padding(
              padding: const EdgeInsets.all(24),
              child: Center(
                child: Text(
                  'BigBoss Live ${version.version} (${version.buildNumber})',
                  style: const TextStyle(color: BBColors.inkSubtle),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class EditProfileScreen extends ConsumerStatefulWidget {
  const EditProfileScreen({super.key});
  @override
  ConsumerState<EditProfileScreen> createState() => _EditProfileScreenState();
}

class _EditProfileScreenState extends ConsumerState<EditProfileScreen> {
  late final MeUser me = ref.read(meProvider);
  late final _name = TextEditingController(text: me.brief.displayName);
  late final _bio = TextEditingController(text: me.profile.bio);
  late String? _gender = me.profile.gender;
  PickedAvatar? _avatar;
  bool _saving = false;

  @override
  void dispose() {
    _name.dispose();
    _bio.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    try {
      String? avatarUrl;
      if (_avatar != null) {
        avatarUrl = await ref
            .read(accountRepo)
            .uploadAvatar(_avatar!.file, contentType: _avatar!.contentType);
      }
      final updated = await ref.read(accountRepo).updateProfile({
        'displayName': _name.text.trim(),
        'bio': _bio.text.trim(),
        'gender': _gender,
        'avatarUrl': ?avatarUrl,
      });
      ref.read(sessionProvider.notifier).replace(updated);
      if (mounted) context.pop();
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Edit profile')),
    body: ListView(
      padding: const EdgeInsets.all(20),
      children: [
        Center(
          child: GestureDetector(
            onTap: () async {
              try {
                // Keeps GIFs animated; the picker's own resizing would flatten them.
                final picked = await pickAvatar();
                if (picked != null && mounted) {
                  setState(() => _avatar = picked);
                }
              } on AvatarTooLarge catch (e) {
                if (context.mounted) showMessage(context, e.toString());
              } on AvatarUnreadable catch (e) {
                if (context.mounted) showMessage(context, e.toString());
              } catch (_) {
                if (context.mounted) {
                  showMessage(context, 'Couldn\'t open your photos');
                }
              }
            },
            child: Stack(
              children: [
                _avatar != null
                    ? CircleAvatar(
                        radius: 48,
                        backgroundImage: FileImage(_avatar!.file),
                      )
                    : BBAvatar.user(me.brief, size: 96),
                const Positioned(
                  right: 0,
                  bottom: 0,
                  child: CircleAvatar(
                    radius: 16,
                    backgroundColor: BBColors.gold,
                    child: Icon(
                      Icons.camera_alt_rounded,
                      size: 16,
                      color: BBColors.ink,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 24),
        TextField(
          controller: _name,
          maxLength: 30,
          decoration: const InputDecoration(labelText: 'Display name'),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _bio,
          maxLength: 160,
          maxLines: 3,
          decoration: const InputDecoration(labelText: 'Bio'),
        ),
        const SizedBox(height: 12),
        DropdownButtonFormField<String?>(
          initialValue: _gender,
          decoration: const InputDecoration(labelText: 'Gender'),
          items: const [
            DropdownMenuItem(value: null, child: Text('Prefer not to say')),
            DropdownMenuItem(value: 'female', child: Text('Female')),
            DropdownMenuItem(value: 'male', child: Text('Male')),
            DropdownMenuItem(value: 'other', child: Text('Other')),
          ],
          onChanged: (v) => setState(() => _gender = v),
        ),
        const SizedBox(height: 12),
        const BirthdayTile(),
        const SizedBox(height: 24),
        GoldButton(label: 'Save', loading: _saving, onPressed: _save),
      ],
    ),
  );
}

class BlockedUsersScreen extends ConsumerStatefulWidget {
  const BlockedUsersScreen({super.key});
  @override
  ConsumerState<BlockedUsersScreen> createState() => _BlockedUsersScreenState();
}

class _BlockedUsersScreenState extends ConsumerState<BlockedUsersScreen> {
  final _busy = <String>{};

  Future<void> _run(String uid, Future<void> Function() action) async {
    if (!_busy.add(uid)) return;
    setState(() {});
    try {
      await action();
      // Unblocking also lifts a live ban, so both lists can change.
      ref
        ..invalidate(_blockedProvider)
        ..invalidate(_liveBansProvider)
        ..invalidate(userProvider(uid));
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      _busy.remove(uid);
      if (mounted) setState(() {});
    }
  }

  void _unblock(String uid) =>
      _run(uid, () => ref.read(accountRepo).block(uid, false));

  void _unban(String uid) =>
      _run(uid, () => ref.read(liveRepo).liftLiveBan(uid));

  Future<void> _reload() => Future.wait([
    ref.refresh(_blockedProvider.future),
    ref.refresh(_liveBansProvider.future),
  ]);

  @override
  Widget build(BuildContext context) {
    final blocked = ref.watch(_blockedProvider);
    final bans = ref.watch(_liveBansProvider);
    return Scaffold(
      appBar: AppBar(title: const Text('Blocked & banned users')),
      body: AsyncView(
        value: blocked,
        onRetry: () => ref.invalidate(_blockedProvider),
        data: (items) {
          final banned = bans.value ?? const <LiveBan>[];
          return RefreshIndicator(
            onRefresh: _reload,
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              children: [
                if (items.isEmpty && banned.isEmpty && !bans.isLoading) ...[
                  const SizedBox(height: 80),
                  const EmptyState(
                    icon: Icons.block_outlined,
                    title: 'You have not blocked or banned anyone',
                  ),
                ],
                if (items.isNotEmpty) const _SectionLabel('Blocked'),
                for (final u in items)
                  UserTile(
                    key: ValueKey('block:${u.id}'),
                    user: u,
                    trailing: TextButton(
                      onPressed: _busy.contains(u.id)
                          ? null
                          : () => _unblock(u.id),
                      child: const Text('Unblock'),
                    ),
                  ),
                if (banned.isNotEmpty)
                  const _SectionLabel('Banned from your lives'),
                for (final b in banned)
                  if (b.user case final u?)
                    UserTile(
                      key: ValueKey('ban:${b.userId}'),
                      user: u,
                      subtitle: b.until == null
                          ? 'Until you unban them'
                          : 'Until ${Fmt.dateTime(b.until!)}',
                      trailing: TextButton(
                        onPressed: _busy.contains(b.userId)
                            ? null
                            : () => _unban(b.userId),
                        child: const Text('Unban'),
                      ),
                    ),
                if (bans.hasError)
                  ListTile(
                    title: const Text('Could not load your live bans'),
                    trailing: TextButton(
                      onPressed: () => ref.invalidate(_liveBansProvider),
                      child: const Text('Retry'),
                    ),
                  ),
              ],
            ),
          );
        },
      ),
    );
  }
}
