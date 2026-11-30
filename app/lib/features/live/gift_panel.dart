import 'dart:async';
import 'dart:math';

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/network/api_client.dart';
import '../../core/network/api_exception.dart';
import '../../core/providers.dart';
import '../../core/theme/bb_colors.dart';
import '../../core/widgets/frame_view.dart';
import '../../core/widgets/widgets.dart';
import '../../models/models.dart';
import 'live_controls.dart';
import 'live_room_controller.dart';

final giftsProvider = FutureProvider<List<Gift>>(
  (ref) => ref.watch(economyRepo).gifts(),
);

/// Bottom sheet for sending gifts in a room. Each tap is its own idempotent transaction; a
/// retry of a send that got no answer reuses its key, so it can't be charged twice.
///
/// Anyone in the room can be gifted: the host and guests on stage are offered first, and
/// "Viewers" adds someone who is watching. Several chips can be picked at once, and "All on
/// stage" / "Everyone" gift a whole group in one send (confirmed once, since it multiplies
/// the price); the server skips whoever left meanwhile.
class GiftPanel extends ConsumerStatefulWidget {
  const GiftPanel({
    super.key,
    required this.roomId,
    required this.myUid,
    required this.hostId,
    required this.stage,
    this.preselected,
  });
  final String roomId;
  final String myUid;
  final String hostId;

  /// The host and the guests on stage.
  final List<UserBrief> stage;

  /// Who to gift first, e.g. the person whose profile was tapped (on stage or watching).
  final UserBrief? preselected;

  static Future<void> show(
    BuildContext context, {
    required String roomId,
    required String myUid,
    required String hostId,
    required List<UserBrief> stage,
    UserBrief? preselected,
  }) => showModalBottomSheet<void>(
    context: context,
    backgroundColor: BBColors.espresso,
    isScrollControlled: true,
    builder: (_) => GiftPanel(
      roomId: roomId,
      myUid: myUid,
      hostId: hostId,
      stage: stage,
      preselected: preselected,
    ),
  );

  @override
  ConsumerState<GiftPanel> createState() => _GiftPanelState();
}

/// Who a send goes to: the people picked on the chips, everyone on stage, or everyone here.
enum _Target { picked, stage, everyone }

class _GiftPanelState extends ConsumerState<GiftPanel> {
  Gift? _selected;
  int _qty = 1;
  bool _sending = false;

  /// The person chips: the tapped person first, then the stage, then viewers picked here.
  late final List<UserBrief> _receivers = _initialReceivers();

  /// The chips selected while [_target] is [_Target.picked].
  late final Set<String> _picked = {
    if (_receivers.isNotEmpty) _receivers.first.id,
  };
  _Target _target = _Target.picked;

  late final Set<String> _stageIds = {for (final u in widget.stage) u.id};

  /// The host and the guests on stage, without me.
  late final List<String> _stageOthers = [
    for (final u in widget.stage)
      if (u.id != widget.myUid) u.id,
  ];

  /// "Everyone": the stage, then the viewers, without me and capped. Null until loaded.
  List<String>? _everyone;
  bool _everyoneCapped = false;
  bool _loadingEveryone = false;

  /// The last send that got no answer (network or timeout). Tapping Send again with the same
  /// gift, quantity and receivers retries *that* send; anything else is a new gift.
  ({String intent, String key})? _unanswered;

  /// The group send last confirmed: repeat taps of the same combo don't ask again.
  String? _confirmed;

  int get _cap =>
      ref.read(appConfigProvider).value?.maxGiftReceivers ??
      AppConfig.defaultMaxGiftReceivers;

  /// Who the next send goes to.
  List<String> get _targets => switch (_target) {
    _Target.picked => [
      for (final r in _receivers)
        if (_picked.contains(r.id)) r.id,
    ],
    _Target.stage => _stageOthers,
    _Target.everyone => _everyone ?? const [],
  };

  List<UserBrief> _initialReceivers() {
    final first = widget.preselected;
    final out = <UserBrief>[
      if (first != null && first.id != widget.myUid) first,
    ];
    for (final u in widget.stage) {
      if (u.id != widget.myUid && out.every((o) => o.id != u.id)) out.add(u);
    }
    return out;
  }

  String? _tag(UserBrief u) {
    if (u.id == widget.hostId) return 'Host';
    if (_stageIds.contains(u.id)) return 'Guest';
    return null;
  }

  /// A person chip: picks or unpicks them. After a group choice it starts a fresh pick.
  void _toggle(String id) {
    setState(() {
      if (_target != _Target.picked) {
        _target = _Target.picked;
        _picked
          ..clear()
          ..add(id);
      } else if (!_picked.remove(id)) {
        if (_picked.length >= _cap) {
          showMessage(context, 'A gift can go to at most $_cap people');
          return;
        }
        _picked.add(id);
      }
    });
  }

  void _toggleStage() => setState(
    () => _target = _target == _Target.stage ? _Target.picked : _Target.stage,
  );

  /// Everyone in the room: the stage plus the viewers, up to the server's receiver cap.
  Future<void> _toggleEveryone() async {
    if (_target == _Target.everyone) {
      setState(() => _target = _Target.picked);
      return;
    }
    if (_loadingEveryone) return;
    setState(() => _loadingEveryone = true);
    try {
      final cap = _cap;
      final viewers = await ref
          .read(liveRepo)
          .viewers(widget.roomId, limit: cap);
      final ids = <String>{..._stageOthers, for (final v in viewers) v.id}
        ..remove(widget.myUid);
      if (!mounted) return;
      if (ids.isEmpty) {
        showMessage(context, 'No one else is here yet');
        return;
      }
      setState(() {
        _everyone = ids.take(cap).toList();
        _everyoneCapped = ids.length > cap;
        _target = _Target.everyone;
      });
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _loadingEveryone = false);
    }
  }

  Future<void> _pickViewer() async {
    final picked = await showModalBottomSheet<UserBrief>(
      context: context,
      backgroundColor: BBColors.espresso,
      isScrollControlled: true,
      builder: (_) => ViewerPickerSheet(
        roomId: widget.roomId,
        exclude: {widget.myUid, for (final r in _receivers) r.id},
      ),
    );
    if (picked == null || !mounted) return;
    setState(() {
      if (_receivers.every((r) => r.id != picked.id)) _receivers.add(picked);
      if (_target != _Target.picked) {
        _target = _Target.picked;
        _picked.clear();
      }
      if (_picked.length < _cap) _picked.add(picked.id);
    });
  }

  /// The receiver left the room: drop the chip so the next tap can't pick them again.
  void _dropReceiver(String id) {
    setState(() {
      _receivers.removeWhere((r) => r.id == id);
      _picked.remove(id);
    });
  }

  /// A group gift multiplies the price: say the total once before charging it.
  Future<bool> _confirmGroup(Gift gift, int people) async {
    final total = gift.price * _qty * people;
    final firstOnly = _target == _Target.everyone && _everyoneCapped;
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text('Send to $people people?'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '${gift.name} ×$_qty to each'
              '${firstOnly ? ' (the first $people in this live)' : ''}.',
            ),
            const SizedBox(height: 8),
            Row(children: [const Text('Total  '), DiamondAmount(total)]),
            const SizedBox(height: 8),
            const Text(
              'Anyone who leaves before it lands isn’t gifted or charged for.',
              style: TextStyle(fontSize: 12),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(c, false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(c, true),
            child: const Text('Send'),
          ),
        ],
      ),
    );
    return ok ?? false;
  }

  Future<void> _send() async {
    final gift = _selected;
    final ids = _targets;
    if (gift == null || ids.isEmpty || _sending) return;
    final group = ids.length > 1;
    final intent = '${gift.id}:$_qty:${([...ids]..sort()).join(',')}';
    if (group && _confirmed != intent) {
      if (!await _confirmGroup(gift, ids.length) || !mounted) return;
      _confirmed = intent;
    }
    setState(() => _sending = true);
    final key = _unanswered?.intent == intent
        ? _unanswered!.key
        : ApiClient.newIdempotencyKey();
    _unanswered = null;
    try {
      final sent = await ref
          .read(economyRepo)
          .sendGift(
            giftId: gift.id,
            quantity: _qty,
            receiverIds: ids,
            roomId: widget.roomId,
            // A group send skips who left instead of failing for everyone.
            skipAbsent: group,
            idempotencyKey: key,
          );
      final me = ref.read(sessionProvider).value;
      if (me != null) {
        ref
            .read(sessionProvider.notifier)
            .replace(me.withDiamonds(sent.diamonds));
      }
      final gone = ids.length - sent.receiverCount;
      if (group && gone > 0 && mounted) {
        showMessage(
          context,
          'Sent to ${sent.receiverCount} — $gone had left the live',
        );
      }
    } on ApiException catch (e) {
      if (e.isNetwork) _unanswered = (intent: intent, key: key);
      if (!mounted) return;
      if (e.code == agencyMemberGiftBlocked || e.code == giftSendBlocked) {
        // Joined an agency (or was locked by staff) since this session loaded: pick up the
        // change so the panel shows why, and say it.
        showError(context, e);
        unawaited(ref.read(sessionProvider.notifier).refresh());
      } else if (e.code == 'receiver_not_in_room') {
        if (!group) _dropReceiver(ids.single);
        showError(context, e);
      } else if (e.insufficientBalance) {
        final go = await showDialog<bool>(
          context: context,
          builder: (c) => AlertDialog(
            title: const Text('Not enough diamonds'),
            content: const Text('Recharge to keep the gifts flowing.'),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(c, false),
                child: const Text('Later'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(c, true),
                child: const Text('Recharge'),
              ),
            ],
          ),
        );
        if ((go ?? false) && mounted) unawaited(context.push('/wallet'));
      } else {
        showError(context, e);
      }
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final gifts = ref.watch(giftsProvider);
    final me = ref.watch(sessionProvider).value;
    final diamonds = me?.wallet.diamonds ?? 0;
    // Agency hosts and agency admins earn gifts but can't send them, and staff may lock anyone
    // from gifting (the server refuses both).
    final locked = me?.giftSendBlocked ?? false;
    final blocked = locked || me?.profile.agencyId != null;
    final targets = _targets;
    final gift = _selected;
    // Keeps the receiver cap ([_cap]) loaded.
    ref.watch(appConfigProvider);
    return SafeArea(
      child: SizedBox(
        height: MediaQuery.sizeOf(context).height * 0.5,
        child: Column(
          children: [
            SizedBox(
              height: 48,
              child: ListView(
                scrollDirection: Axis.horizontal,
                padding: const EdgeInsets.symmetric(horizontal: 12),
                children: [
                  // "All on stage" only when it means more than one person.
                  if (_stageOthers.length > 1)
                    _GroupChip(
                      icon: Icons.groups_rounded,
                      label: 'All on stage · ${_stageOthers.length}',
                      selected: _target == _Target.stage,
                      onTap: _toggleStage,
                    ),
                  _GroupChip(
                    icon: Icons.public_rounded,
                    label: _target == _Target.everyone
                        ? 'Everyone · ${_everyone?.length ?? 0}'
                        : 'Everyone',
                    selected: _target == _Target.everyone,
                    loading: _loadingEveryone,
                    onTap: _toggleEveryone,
                  ),
                  if (_receivers.isEmpty)
                    const Padding(
                      padding: EdgeInsets.only(right: 8),
                      child: Center(
                        child: Text(
                          'No one to gift yet',
                          style: TextStyle(
                            color: BBColors.champagne,
                            fontSize: 13,
                          ),
                        ),
                      ),
                    ),
                  for (final r in _receivers)
                    Padding(
                      padding: const EdgeInsets.only(right: 8),
                      child: FilterChip(
                        avatar: BBAvatar.user(r, size: 22),
                        label: _ReceiverLabel(
                          name: r.displayName,
                          tag: _tag(r),
                        ),
                        showCheckmark: false,
                        selected:
                            _target == _Target.picked && _picked.contains(r.id),
                        onSelected: (_) => _toggle(r.id),
                      ),
                    ),
                  Center(
                    child: ActionChip(
                      avatar: const Icon(
                        Icons.group_add_rounded,
                        size: 18,
                        color: BBColors.goldLight,
                      ),
                      label: const Text('Viewers'),
                      tooltip: 'Gift someone who is watching',
                      onPressed: _pickViewer,
                    ),
                  ),
                ],
              ),
            ),
            Expanded(
              child: gifts.when(
                loading: () => const Center(child: CircularProgressIndicator()),
                error: (e, _) => Center(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        e.toString(),
                        textAlign: TextAlign.center,
                        style: const TextStyle(color: BBColors.champagne),
                      ),
                      TextButton(
                        onPressed: () => ref.invalidate(giftsProvider),
                        child: const Text('Retry'),
                      ),
                    ],
                  ),
                ),
                data: (items) => GridView.builder(
                  padding: const EdgeInsets.all(12),
                  gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                    crossAxisCount: 4,
                    mainAxisSpacing: 8,
                    crossAxisSpacing: 8,
                    childAspectRatio: 0.72,
                  ),
                  itemCount: items.length,
                  itemBuilder: (_, i) {
                    final g = items[i];
                    final selected = _selected?.id == g.id;
                    return InkWell(
                      borderRadius: BorderRadius.circular(14),
                      onTap: () => setState(() => _selected = g),
                      child: AnimatedContainer(
                        duration: const Duration(milliseconds: 150),
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(14),
                          color: selected
                              ? BBColors.goldTint
                              : Colors.transparent,
                          border: Border.all(
                            color: selected
                                ? BBColors.goldLight
                                : BBColors.champagneTint,
                          ),
                        ),
                        padding: const EdgeInsets.all(6),
                        child: Column(
                          children: [
                            Expanded(
                              child: CachedNetworkImage(
                                imageUrl: g.iconUrl,
                                errorWidget: (_, _, _) => const Icon(
                                  Icons.card_giftcard,
                                  color: BBColors.goldLight,
                                ),
                              ),
                            ),
                            Text(
                              g.name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                color: BBColors.ivory,
                                fontSize: 11,
                              ),
                            ),
                            Text(
                              '💎 ${g.price}',
                              style: const TextStyle(
                                color: BBColors.goldLight,
                                fontSize: 11,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                          ],
                        ),
                      ),
                    );
                  },
                ),
              ),
            ),
            // A group send multiplies the price: show what it comes to.
            if (!blocked && gift != null && targets.length > 1)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 2, 16, 0),
                child: Row(
                  children: [
                    Text(
                      'To ${targets.length} people · ',
                      style: const TextStyle(
                        color: BBColors.champagne,
                        fontSize: 12,
                      ),
                    ),
                    DiamondAmount(
                      gift.price * _qty * targets.length,
                      style: const TextStyle(
                        color: BBColors.goldLight,
                        fontSize: 12,
                      ),
                    ),
                  ],
                ),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
              child: Row(
                children: [
                  InkWell(
                    onTap: () => context.push('/wallet'),
                    child: DiamondAmount(
                      diamonds,
                      style: const TextStyle(
                        color: BBColors.goldLight,
                        fontSize: 15,
                      ),
                    ),
                  ),
                  const SizedBox(width: 12),
                  // No quantity to pick when nothing can be sent.
                  if (blocked)
                    Expanded(
                      child: Align(
                        alignment: Alignment.centerRight,
                        child: _GiftingBlocked(locked: locked),
                      ),
                    )
                  else ...[
                    const Spacer(),
                    DropdownButton<int>(
                      value: _qty,
                      dropdownColor: BBColors.espresso,
                      underline: const SizedBox(),
                      style: const TextStyle(
                        color: BBColors.ivory,
                        fontWeight: FontWeight.w700,
                      ),
                      items: const [1, 10, 66, 99, 188, 520, 999]
                          .map(
                            (q) =>
                                DropdownMenuItem(value: q, child: Text('×$q')),
                          )
                          .toList(),
                      onChanged: (q) => setState(() => _qty = q ?? 1),
                    ),
                    const SizedBox(width: 12),
                    SizedBox(
                      width: 110,
                      child: GoldButton(
                        label: 'Send',
                        height: 44,
                        loading: _sending,
                        onPressed: gift == null || targets.isEmpty
                            ? null
                            : _send,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The server's refusal code for an agency member sending a gift.
const agencyMemberGiftBlocked = 'agency_member_gift_blocked';

/// The server's refusal code for a user staff locked from gifting.
const giftSendBlocked = 'gift_send_blocked';

/// In place of Send for agency members and locked users: why they can't gift.
class _GiftingBlocked extends StatelessWidget {
  const _GiftingBlocked({required this.locked});

  /// Staff locked this account; otherwise the agency rule applies.
  final bool locked;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: locked
        ? 'Gifting is locked on your account. Contact support.'
        : 'Agency hosts receive gifts but can’t send them',
    child: Container(
      height: 44,
      padding: const EdgeInsets.symmetric(horizontal: 12),
      decoration: BoxDecoration(
        color: BBColors.scrim,
        borderRadius: BorderRadius.circular(22),
        border: Border.all(color: BBColors.champagneVeil),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          const Icon(Icons.lock_rounded, size: 16, color: BBColors.champagne),
          const SizedBox(width: 6),
          Flexible(
            child: Text(
              locked ? 'Gifting locked' : 'Agency hosts can’t gift',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                color: BBColors.champagne,
                fontSize: 12,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
        ],
      ),
    ),
  );
}

/// "All on stage" / "Everyone": one choice that gifts a whole group.
class _GroupChip extends StatelessWidget {
  const _GroupChip({
    required this.icon,
    required this.label,
    required this.selected,
    required this.onTap,
    this.loading = false,
  });
  final IconData icon;
  final String label;
  final bool selected;
  final bool loading;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(right: 8),
    child: ChoiceChip(
      avatar: loading
          ? const SizedBox.square(
              dimension: 16,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : Icon(icon, size: 18, color: BBColors.goldLight),
      label: Text(label),
      showCheckmark: false,
      selected: selected,
      onSelected: (_) => onTap(),
    ),
  );
}

class _ReceiverLabel extends StatelessWidget {
  const _ReceiverLabel({required this.name, this.tag});
  final String name;
  final String? tag;

  @override
  Widget build(BuildContext context) {
    final t = tag;
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 120),
          child: Text(name, maxLines: 1, overflow: TextOverflow.ellipsis),
        ),
        if (t != null) ...[
          const SizedBox(width: 4),
          Text(
            t,
            style: const TextStyle(
              color: BBColors.goldLight,
              fontSize: 10,
              fontWeight: FontWeight.w700,
            ),
          ),
        ],
      ],
    );
  }
}

/// The people watching the live, to pick one to gift. Pops with the chosen [UserBrief].
class ViewerPickerSheet extends ConsumerStatefulWidget {
  const ViewerPickerSheet({
    super.key,
    required this.roomId,
    this.exclude = const {},
  });
  final String roomId;

  /// Me and anyone already offered as a receiver.
  final Set<String> exclude;

  @override
  ConsumerState<ViewerPickerSheet> createState() => _ViewerPickerSheetState();
}

class _ViewerPickerSheetState extends ConsumerState<ViewerPickerSheet> {
  late Future<List<UserBrief>> _viewers = _load();

  Future<List<UserBrief>> _load() async {
    final rows = await ref.read(liveRepo).viewers(widget.roomId);
    return rows.where((u) => !widget.exclude.contains(u.id)).toList();
  }

  @override
  Widget build(BuildContext context) => SafeArea(
    child: SizedBox(
      height: MediaQuery.sizeOf(context).height * 0.5,
      child: Column(
        children: [
          const Padding(
            padding: EdgeInsets.fromLTRB(16, 14, 16, 6),
            child: Text(
              'Gift a viewer',
              style: TextStyle(
                color: BBColors.ivory,
                fontSize: 16,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          Expanded(
            child: FutureBuilder<List<UserBrief>>(
              future: _viewers,
              builder: (context, snap) {
                if (snap.hasError) {
                  return ErrorView(
                    error: snap.error!,
                    onRetry: () => setState(() => _viewers = _load()),
                  );
                }
                final items = snap.data;
                if (items == null) {
                  return const Center(child: CircularProgressIndicator());
                }
                if (items.isEmpty) {
                  return const EmptyState(
                    icon: Icons.visibility_outlined,
                    title: 'No other viewers right now',
                  );
                }
                return ListView(
                  children: [
                    for (final v in items)
                      UserTile(
                        user: v,
                        onTap: () => Navigator.of(context).pop(v),
                      ),
                  ],
                );
              },
            ),
          ),
        ],
      ),
    ),
  );
}

/// Queued, full-screen gift celebrations plus a sliding banner.
class GiftOverlay extends StatefulWidget {
  const GiftOverlay({super.key, required this.gifts, this.muted = false});
  final Stream<GiftEvent> gifts;

  /// The viewer silenced the room (speaker off): gift animations play without sound.
  final bool muted;

  @override
  State<GiftOverlay> createState() => _GiftOverlayState();
}

class _GiftOverlayState extends State<GiftOverlay> {
  final _queue = <GiftEvent>[];
  GiftEvent? _current;
  StreamSubscription<GiftEvent>? _sub;

  @override
  void initState() {
    super.initState();
    _sub = widget.gifts.listen((g) {
      _enqueue(g);
      if (_current == null) _next();
    });
  }

  /// Each celebration takes seconds, so a busy room would fall minutes behind. A combo of the
  /// same gift from the same sender folds into one, and past [_maxQueued] the oldest waiting
  /// celebration is dropped.
  static const _maxQueued = 8;

  void _enqueue(GiftEvent g) {
    final last = _queue.isEmpty ? null : _queue.last;
    if (last != null &&
        last.gift.id == g.gift.id &&
        last.sender?.id == g.sender?.id) {
      _queue[_queue.length - 1] = GiftEvent(
        id: last.id,
        sender: last.sender,
        gift: last.gift,
        quantity: last.quantity + g.quantity,
        receiverNames: {...last.receiverNames, ...g.receiverNames}.toList(),
        receiverCount: max(last.receiverCount, g.receiverCount),
      );
      return;
    }
    _queue.add(g);
    if (_queue.length > _maxQueued) _queue.removeAt(0);
  }

  // A gift stays up until its banner beat and its animation (if any) have both finished.
  bool _bannerDone = false;
  bool _effectDone = false;
  int _seq = 0;
  Timer? _beat;

  static bool _animated(Gift gift) =>
      gift.animationUrl != null &&
      MediaFormat.resolve(gift.animationFormat, gift.animationUrl!) !=
          MediaFormat.none;

  void _next() {
    if (!mounted) return;
    _beat?.cancel();
    setState(() {
      _current = _queue.isEmpty ? null : _queue.removeAt(0);
      _seq++;
    });
    final g = _current;
    if (g == null) return;
    _bannerDone = false;
    _effectDone = !_animated(g.gift);
    _beat = Timer(const Duration(milliseconds: 2200), () {
      _bannerDone = true;
      _maybeAdvance();
    });
  }

  void _onEffectDone() {
    _effectDone = true;
    _maybeAdvance();
  }

  void _maybeAdvance() {
    if (_bannerDone && _effectDone) _next();
  }

  @override
  void dispose() {
    _sub?.cancel();
    _beat?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final g = _current;
    return IgnorePointer(
      child: AnimatedSwitcher(
        duration: const Duration(milliseconds: 300),
        child: g == null
            ? const SizedBox.shrink()
            : Stack(
                key: ValueKey(g.id),
                children: [
                  if (_animated(g.gift))
                    Positioned.fill(
                      child: EffectView(
                        key: ValueKey(_seq),
                        url: g.gift.animationUrl!,
                        format: g.gift.animationFormat,
                        fit: BoxFit.contain,
                        sound: !widget.muted,
                        onDone: _onEffectDone,
                      ),
                    )
                  else if (g.gift.price >= 499)
                    Center(
                      child: TweenAnimationBuilder<double>(
                        tween: Tween(begin: 0.3, end: 1),
                        duration: const Duration(milliseconds: 600),
                        curve: Curves.elasticOut,
                        builder: (_, s, child) =>
                            Transform.scale(scale: s, child: child),
                        child: SizedBox(
                          width: 180,
                          height: 180,
                          child: CachedNetworkImage(imageUrl: g.gift.iconUrl),
                        ),
                      ),
                    ),
                  Positioned(
                    left: 12,
                    // Over the top bar's stats row, so it never covers the animation.
                    top:
                        MediaQuery.paddingOf(context).top +
                        LiveTopBar.statsRowTop,
                    child: TweenAnimationBuilder<double>(
                      tween: Tween(begin: -1, end: 0),
                      duration: const Duration(milliseconds: 350),
                      curve: Curves.easeOutCubic,
                      builder: (_, x, child) => FractionalTranslation(
                        translation: Offset(x, 0),
                        child: child,
                      ),
                      child: Container(
                        padding: const EdgeInsets.fromLTRB(4, 4, 14, 4),
                        decoration: BoxDecoration(
                          gradient: BBColors.goldGradient,
                          borderRadius: BorderRadius.circular(30),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            BBAvatar.user(g.sender, size: 32),
                            const SizedBox(width: 8),
                            Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    ConstrainedBox(
                                      constraints: const BoxConstraints(
                                        maxWidth: 140,
                                      ),
                                      child: Text(
                                        g.sender?.displayName ?? 'Someone',
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(
                                          fontWeight: FontWeight.w800,
                                          color: BBColors.ink,
                                          fontSize: 13,
                                        ),
                                      ),
                                    ),
                                    if ((g.sender?.vipTier ?? 0) > 0) ...[
                                      const SizedBox(width: 4),
                                      VipTag(g.sender!.vipTier),
                                    ],
                                  ],
                                ),
                                Text(
                                  'sent ${g.gift.name}',
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    color: BBColors.bronzeDeep,
                                    fontSize: 11,
                                  ),
                                ),
                              ],
                            ),
                            const SizedBox(width: 8),
                            SizedBox(
                              width: 34,
                              height: 34,
                              child: CachedNetworkImage(
                                imageUrl: g.gift.iconUrl,
                              ),
                            ),
                            Text(
                              ' ×${g.quantity}',
                              style: const TextStyle(
                                fontWeight: FontWeight.w900,
                                color: BBColors.ink,
                                fontSize: 18,
                                fontStyle: FontStyle.italic,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ],
              ),
      ),
    );
  }
}
