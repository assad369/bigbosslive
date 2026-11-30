import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:in_app_purchase/in_app_purchase.dart';

import '../../core/iap/iap_service.dart';
import '../../core/network/api_client.dart';
import '../../core/network/api_exception.dart';
import '../../core/providers.dart';
import '../../core/theme/bb_colors.dart';
import '../../core/utils/format.dart';
import '../../core/utils/json.dart';
import '../../core/widgets/widgets.dart';
import '../../models/models.dart';
import 'withdrawal_rules.dart';

final _packagesProvider = FutureProvider.autoDispose(
  (ref) => ref.watch(economyRepo).packages(),
);
final _withdrawalsProvider = FutureProvider.autoDispose(
  (ref) => ref.watch(economyRepo).withdrawals(),
);

final _withdrawalQuoteProvider = FutureProvider.autoDispose(
  (ref) => ref.watch(economyRepo).withdrawalQuote(),
);

class WalletScreen extends ConsumerStatefulWidget {
  const WalletScreen({super.key});
  @override
  ConsumerState<WalletScreen> createState() => _WalletScreenState();
}

enum _StoreState { loading, ready, unavailable }

class _WalletScreenState extends ConsumerState<WalletScreen> {
  StreamSubscription<IapEvent>? _events;
  Map<String, ProductDetails> _products = {};
  _StoreState _store = _StoreState.loading;

  IapService get _iap => ref.read(iapProvider);

  @override
  void initState() {
    super.initState();
    // Purchases are processed by the app-wide IapService (so none are lost when this screen
    // closes); the screen only reports what happened to the one the user started here.
    _events = _iap.events.listen(_onEvent);
    unawaited(_loadStore());
  }

  @override
  void dispose() {
    _events?.cancel();
    super.dispose();
  }

  Future<void> _loadStore() async {
    if (_store != _StoreState.loading) {
      setState(() => _store = _StoreState.loading);
    }
    try {
      if (!await _iap.isAvailable()) {
        if (mounted) setState(() => _store = _StoreState.unavailable);
        return;
      }
      final packages = await ref.read(_packagesProvider.future);
      final res = packages.isEmpty
          ? null
          : await _iap.products(packages.map((p) => p.sku).toSet());
      if (!mounted) return;
      setState(() {
        _store = _StoreState.ready;
        _products = {
          for (final p in res?.productDetails ?? const <ProductDetails>[])
            p.id: p,
        };
      });
    } catch (e) {
      if (mounted) setState(() => _store = _StoreState.unavailable);
    }
  }

  void _buy(RechargePackage pkg) {
    final product = _products[pkg.sku];
    if (product == null) {
      return showMessage(
        context,
        'This package is not available in your store',
      );
    }
    unawaited(_iap.buy(product));
  }

  void _onEvent(IapEvent event) {
    if (!mounted) return;
    switch (event) {
      case IapCredited(:final diamonds):
        if (diamonds > 0) {
          showMessage(context, '💎 ${Fmt.diamonds(diamonds)} diamonds added');
        }
      case IapPending():
        showMessage(
          context,
          'Payment pending. Your diamonds arrive as soon as it clears.',
        );
      case IapCancelled():
        break;
      case IapFailed(:final error):
        showError(context, error);
    }
  }

  @override
  Widget build(BuildContext context) {
    final me = ref.watch(meProvider);
    final packages = ref.watch(_packagesProvider);
    return Scaffold(
      appBar: AppBar(
        title: const Text('Wallet'),
        actions: [
          TextButton(
            onPressed: () => context.push('/wallet/ledger'),
            child: const Text('History'),
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: () => ref.read(sessionProvider.notifier).refresh(),
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            Container(
              padding: const EdgeInsets.all(20),
              decoration: BoxDecoration(
                gradient: BBColors.goldGradient,
                borderRadius: BorderRadius.circular(22),
                boxShadow: const [
                  BoxShadow(
                    color: BBColors.goldShadow,
                    blurRadius: 20,
                    offset: Offset(0, 8),
                  ),
                ],
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    'Diamonds',
                    style: TextStyle(
                      color: BBColors.bronzeDeep,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 6),
                  FittedBox(
                    fit: BoxFit.scaleDown,
                    child: DiamondAmount(
                      me.wallet.diamonds,
                      style: const TextStyle(fontSize: 32, color: BBColors.ink),
                    ),
                  ),
                  const SizedBox(height: 8),
                  Align(
                    alignment: AlignmentDirectional.centerEnd,
                    child: TextButton(
                      style: TextButton.styleFrom(
                        foregroundColor: BBColors.ink,
                      ),
                      onPressed: () => context.push('/wallet/withdraw'),
                      child: const Text('Withdraw →'),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 20),
            Text('Recharge', style: Theme.of(context).textTheme.titleMedium),
            const SizedBox(height: 8),
            if (_store == _StoreState.unavailable)
              const Card(
                child: Padding(
                  padding: EdgeInsets.all(14),
                  child: Text(
                    'The app store is not available on this device. You can also recharge through an official BigBoss agent.',
                    style: TextStyle(color: BBColors.inkMuted),
                  ),
                ),
              ),
            packages.when(
              loading: () => const Padding(
                padding: EdgeInsets.all(24),
                child: Center(child: CircularProgressIndicator()),
              ),
              error: (e, _) => ErrorView(
                error: e,
                onRetry: () {
                  ref.invalidate(_packagesProvider);
                  unawaited(_loadStore());
                },
              ),
              data: (items) => ValueListenableBuilder<String?>(
                valueListenable: _iap.buying,
                builder: (context, buying, _) => GridView.builder(
                  shrinkWrap: true,
                  physics: const NeverScrollableScrollPhysics(),
                  itemCount: items.length,
                  // Height from the content and the user's text size, not a fixed aspect
                  // ratio, so tiles don't overflow on narrow phones or with large text.
                  gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                    crossAxisCount: 3,
                    mainAxisSpacing: 10,
                    crossAxisSpacing: 10,
                    mainAxisExtent:
                        24 + MediaQuery.textScalerOf(context).scale(96),
                  ),
                  itemBuilder: (context, i) => _PackageTile(
                    package: items[i],
                    price: _products[items[i].sku]?.price,
                    buying: buying == items[i].sku,
                    onTap: buying != null || _store != _StoreState.ready
                        ? null
                        : () => _buy(items[i]),
                  ),
                ),
              ),
            ),
            const SizedBox(height: 16),
            const Text(
              'Diamonds are BigBoss Live’s virtual currency for gifts, items and games. '
              'Agency hosts can withdraw diamonds in whole lakhs, paid in taka (৳) at the '
              'rate for their host type shown on the Withdraw screen, after review, under the '
              'Terms of Service.',
              style: TextStyle(color: BBColors.inkSubtle, fontSize: 12),
            ),
          ],
        ),
      ),
    );
  }
}

class _PackageTile extends StatelessWidget {
  const _PackageTile({
    required this.package,
    required this.price,
    required this.buying,
    required this.onTap,
  });
  final RechargePackage package;
  final String? price;
  final bool buying;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) => Semantics(
    button: true,
    enabled: onTap != null,
    label:
        '${Fmt.diamonds(package.diamonds)} diamonds, ${price ?? Fmt.bdt(package.priceBdt)}',
    excludeSemantics: true,
    child: InkWell(
      borderRadius: BorderRadius.circular(16),
      onTap: onTap,
      child: Container(
        decoration: BoxDecoration(
          color: BBColors.surface,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: BBColors.champagneDeep),
        ),
        padding: const EdgeInsets.all(8),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Text('💎', style: TextStyle(fontSize: 26)),
            FittedBox(
              fit: BoxFit.scaleDown,
              child: Text(
                Fmt.diamonds(package.diamonds),
                style: const TextStyle(
                  fontWeight: FontWeight.w800,
                  fontSize: 16,
                ),
              ),
            ),
            if (package.bonusDiamonds > 0)
              FittedBox(
                fit: BoxFit.scaleDown,
                child: Text(
                  '+${Fmt.diamonds(package.bonusDiamonds)} bonus',
                  style: const TextStyle(
                    color: BBColors.success,
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            const SizedBox(height: 4),
            if (buying)
              const SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            else
              FittedBox(
                fit: BoxFit.scaleDown,
                child: Text(
                  price ?? Fmt.bdt(package.priceBdt),
                  style: const TextStyle(
                    color: BBColors.bronze,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
          ],
        ),
      ),
    ),
  );
}

class LedgerScreen extends ConsumerStatefulWidget {
  const LedgerScreen({super.key});
  @override
  ConsumerState<LedgerScreen> createState() => _LedgerScreenState();
}

class _LedgerScreenState extends ConsumerState<LedgerScreen> {
  String? _currency;

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Transactions')),
    body: Column(
      children: [
        // Only agents have a second ledger (their resale stock) to filter by.
        if (ref.watch(meProvider.select((m) => m.isAgent)))
          Padding(
            padding: const EdgeInsets.all(12),
            child: SegmentedButton<String?>(
              segments: const [
                ButtonSegment(value: null, label: Text('All')),
                ButtonSegment(value: 'diamonds', label: Text('Diamonds')),
                ButtonSegment(value: 'agent_stock', label: Text('Agent stock')),
              ],
              selected: {_currency},
              onSelectionChanged: (s) => setState(() => _currency = s.first),
            ),
          ),
        Expanded(
          child: PagedList<LedgerEntry>(
            key: ValueKey(_currency),
            separator: true,
            load: (cursor) => ref
                .read(economyRepo)
                .ledger(currency: _currency, cursor: cursor),
            empty: const EmptyState(
              icon: Icons.receipt_long_outlined,
              title: 'No transactions yet',
            ),
            itemBuilder: (_, e) => ListTile(
              leading: CircleAvatar(
                backgroundColor: BBColors.champagne,
                child: Text(e.currency == 'agent_stock' ? '📦' : '💎'),
              ),
              title: Text(
                e.label.isEmpty
                    ? 'Transaction'
                    : e.label[0].toUpperCase() + e.label.substring(1),
              ),
              subtitle: Text(Fmt.ago(e.createdAt)),
              trailing: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  Text(
                    '${e.delta > 0 ? '+' : ''}${Fmt.diamonds(e.delta)}',
                    style: TextStyle(
                      fontWeight: FontWeight.w800,
                      color: e.delta > 0 ? BBColors.success : BBColors.danger,
                    ),
                  ),
                  Text(
                    'bal ${Fmt.diamonds(e.balanceAfter)}',
                    style: const TextStyle(
                      color: BBColors.inkSubtle,
                      fontSize: 11,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ],
    ),
  );
}

class WithdrawScreen extends ConsumerStatefulWidget {
  const WithdrawScreen({super.key});
  @override
  ConsumerState<WithdrawScreen> createState() => _WithdrawScreenState();
}

class _WithdrawScreenState extends ConsumerState<WithdrawScreen> {
  final _provider = TextEditingController(text: 'bKash');
  final _number = TextEditingController();
  final _name = TextEditingController();
  String _method = 'mobile_wallet';
  bool _busy = false;

  /// The amount, in withdrawal steps (lakhs by default). Only whole steps can be picked.
  int _steps = 1;

  /// One key per withdrawal the user means to make: kept across their retries (a timed-out
  /// request may already be on the server), dropped once it succeeds or the form changes.
  String? _opKey;

  static String _defaultProvider(String method) => switch (method) {
    'mobile_wallet' => 'bKash',
    _ => '',
  };

  @override
  void initState() {
    super.initState();
    for (final c in [_provider, _number, _name]) {
      c.addListener(_formChanged);
    }
  }

  void _formChanged() => _opKey = null;

  @override
  void dispose() {
    for (final c in [_provider, _number, _name]) {
      c.dispose();
    }
    super.dispose();
  }

  void _setSteps(int steps) => setState(() {
    _steps = steps;
    _opKey = null;
  });

  String? _validate(int diamonds, WithdrawalQuote quote, int available) {
    final amount = withdrawalAmountProblem(diamonds, quote, available);
    if (amount != null) return amount;
    if (_provider.text.trim().isEmpty) {
      return _method == 'bank' ? 'Enter your bank name' : 'Enter the provider';
    }
    if (_number.text.trim().isEmpty) return 'Enter your payout details';
    if (_name.text.trim().isEmpty) return 'Enter the account holder name';
    return null;
  }

  Future<void> _submit(WithdrawalQuote quote) async {
    if (_busy) return;
    final diamonds = _steps * quote.stepDiamonds;
    final available = ref.read(meProvider).wallet.diamonds;
    final problem = _validate(diamonds, quote, available);
    if (problem != null) return showMessage(context, problem);
    final payout = bdtPayout(diamonds, quote.bdtPerLakh!);
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Request withdrawal?'),
        content: Text(
          '${amountLabel(diamonds)} diamonds for ${Fmt.bdt(payout)}, to '
          '${_provider.text.trim()} ${_number.text.trim()} (${_name.text.trim()}). '
          'The diamonds are held until the request is reviewed.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(c, false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(c, true),
            child: const Text('Request'),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() => _busy = true);
    final key = _opKey ??= ApiClient.newIdempotencyKey();
    try {
      final res = await ref
          .read(economyRepo)
          .requestWithdrawal(
            diamonds: diamonds,
            method: _method,
            account: {
              'provider': _provider.text.trim(),
              'number': _number.text.trim(),
              'name': _name.text.trim(),
            },
            idempotencyKey: key,
          );
      await ref.read(sessionProvider.notifier).refresh();
      if (!mounted) return;
      ref
        ..invalidate(_withdrawalsProvider)
        ..invalidate(_withdrawalQuoteProvider);
      _opKey = null;
      setState(() => _steps = 1);
      showMessage(
        context,
        'Request submitted · ${Fmt.bdt(res.dbl('amountBdt'))}. We review within 3 business days.',
      );
    } on ApiException catch (e) {
      if (!mounted) return;
      showError(context, e);
      // The rules changed under us (host type, minimum, step): show the current ones.
      if (e.status == 400 || e.status == 403) {
        ref.invalidate(_withdrawalQuoteProvider);
      }
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Widget _form(WithdrawalQuote quote, int available) {
    final step = quote.stepDiamonds;
    final minSteps = (quote.minDiamonds + step - 1) ~/ step;
    final maxSteps = available ~/ step;
    if (maxSteps < minSteps) {
      return Card(
        child: ListTile(
          leading: const Icon(Icons.info_outline_rounded),
          title: Text(
            'You need at least ${amountLabel(quote.minDiamonds)} diamonds to withdraw',
          ),
          subtitle: Text(
            'Withdrawals are in whole ${stepLabel(step)} amounts at '
            '${Fmt.bdt(quote.bdtPerLakh!)} per lakh.',
          ),
        ),
      );
    }
    final steps = _steps.clamp(minSteps, maxSteps);
    final diamonds = steps * step;
    final presets = <int>{
      minSteps,
      for (final p in const [2, 5, 10]) p,
      maxSteps,
    }.where((p) => p >= minSteps && p <= maxSteps).toList()..sort();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Card(
          child: ListTile(
            title: Text(
              quote.hostType == 'video' ? 'Video host rate' : 'Audio host rate',
            ),
            subtitle: Text('Whole ${stepLabel(step)} amounts only'),
            trailing: Text(
              '${Fmt.bdt(quote.bdtPerLakh!)} / lakh',
              style: const TextStyle(fontWeight: FontWeight.w700),
            ),
          ),
        ),
        const SizedBox(height: 12),
        Text('Amount', style: Theme.of(context).textTheme.titleSmall),
        const SizedBox(height: 8),
        Row(
          children: [
            IconButton.outlined(
              tooltip: 'Less',
              onPressed: steps > minSteps ? () => _setSteps(steps - 1) : null,
              icon: const Icon(Icons.remove_rounded),
            ),
            Expanded(
              child: Column(
                children: [
                  Text(
                    amountLabel(diamonds),
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      fontSize: 18,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  Text(
                    '= ${Fmt.bdt(bdtPayout(diamonds, quote.bdtPerLakh!))}',
                    style: const TextStyle(
                      color: BBColors.success,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ],
              ),
            ),
            IconButton.outlined(
              tooltip: 'More',
              onPressed: steps < maxSteps ? () => _setSteps(steps + 1) : null,
              icon: const Icon(Icons.add_rounded),
            ),
          ],
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 8,
          children: [
            for (final p in presets)
              ChoiceChip(
                label: Text(
                  p == maxSteps && p > 10 ? 'All' : stepLabel(p * step),
                ),
                selected: p == steps,
                onSelected: (_) => _setSteps(p),
              ),
          ],
        ),
        const SizedBox(height: 12),
        DropdownButtonFormField<String>(
          initialValue: _method,
          decoration: const InputDecoration(labelText: 'Method'),
          items: const [
            DropdownMenuItem(
              value: 'mobile_wallet',
              child: Text('Mobile wallet'),
            ),
            DropdownMenuItem(value: 'bank', child: Text('Bank transfer')),
          ],
          onChanged: (v) => setState(() {
            final next = v ?? 'mobile_wallet';
            // Don't carry "bKash" into a bank request.
            if (_provider.text.trim() == _defaultProvider(_method)) {
              _provider.text = _defaultProvider(next);
            }
            _method = next;
            _opKey = null;
          }),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _provider,
          decoration: InputDecoration(
            labelText: _method == 'bank'
                ? 'Bank name'
                : 'Provider (bKash, Nagad…)',
          ),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _number,
          keyboardType: TextInputType.text,
          decoration: const InputDecoration(labelText: 'Account number'),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _name,
          decoration: const InputDecoration(labelText: 'Account holder name'),
        ),
        const SizedBox(height: 20),
        GoldButton(
          label: 'Request withdrawal',
          loading: _busy,
          onPressed: () {
            if (_steps != steps) _steps = steps;
            unawaited(_submit(quote));
          },
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final me = ref.watch(meProvider);
    final history = ref.watch(_withdrawalsProvider);
    final quote = ref.watch(_withdrawalQuoteProvider);
    return Scaffold(
      appBar: AppBar(title: const Text('Withdraw diamonds')),
      body: RefreshIndicator(
        onRefresh: () async {
          ref
            ..invalidate(_withdrawalsProvider)
            ..invalidate(_withdrawalQuoteProvider);
          await ref.read(sessionProvider.notifier).refresh();
        },
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            Card(
              child: ListTile(
                title: const Text('Available'),
                trailing: DiamondAmount(
                  me.wallet.diamonds,
                  style: const TextStyle(fontSize: 18),
                ),
              ),
            ),
            const SizedBox(height: 16),
            quote.when(
              loading: () => const Padding(
                padding: EdgeInsets.all(16),
                child: Center(child: CircularProgressIndicator()),
              ),
              error: (e, _) => ErrorView(
                error: e,
                onRetry: () => ref.invalidate(_withdrawalQuoteProvider),
              ),
              data: (q) => q.canWithdraw
                  ? _form(q, me.wallet.diamonds)
                  : Card(
                      child: ListTile(
                        leading: const Icon(Icons.lock_outline_rounded),
                        title: Text(
                          q.refusalMessage ?? 'Withdrawals are not available',
                        ),
                        subtitle: q.refusalCode == 'withdrawal_agency_only'
                            ? const Text(
                                'Join a host agency to withdraw what you earn.',
                              )
                            : null,
                      ),
                    ),
            ),
            const SizedBox(height: 24),
            Text('Requests', style: Theme.of(context).textTheme.titleMedium),
            history.when(
              loading: () => const Padding(
                padding: EdgeInsets.all(16),
                child: Center(child: CircularProgressIndicator()),
              ),
              error: (e, _) => ErrorView(
                error: e,
                onRetry: () => ref.invalidate(_withdrawalsProvider),
              ),
              data: (items) => Column(
                children: [
                  if (items.isEmpty)
                    const Padding(
                      padding: EdgeInsets.all(16),
                      child: Text(
                        'No requests yet',
                        style: TextStyle(color: BBColors.inkSubtle),
                      ),
                    ),
                  for (final w in items)
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      title: Text(
                        [
                          '${Fmt.diamonds(w.integer('diamonds'))} diamonds',
                          if (w['amountBdt'] is num)
                            Fmt.bdt(w['amountBdt'] as num),
                        ].join(' · '),
                      ),
                      subtitle: Text(Fmt.ago(w.date('createdAt'))),
                      trailing: Chip(label: Text(w.str('status'))),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

final _agentSummaryProvider = FutureProvider.autoDispose<AgentSummary>(
  (ref) => ref.read(economyRepo).agentSummary(),
);

/// Agent (reseller) tool: transfer diamonds from stock to a user by BigBoss ID, and the
/// history of those transfers.
class AgentRechargeScreen extends ConsumerStatefulWidget {
  const AgentRechargeScreen({super.key});
  @override
  ConsumerState<AgentRechargeScreen> createState() =>
      _AgentRechargeScreenState();
}

class _AgentRechargeScreenState extends ConsumerState<AgentRechargeScreen> {
  final _history = PagedListController<AgentRecharge>();

  @override
  Widget build(BuildContext context) => DefaultTabController(
    length: 2,
    child: Scaffold(
      appBar: AppBar(
        title: const Text('Agent recharge'),
        bottom: const TabBar(
          tabs: [
            Tab(text: 'Recharge'),
            Tab(text: 'History'),
          ],
        ),
      ),
      body: TabBarView(
        children: [
          _AgentRechargeForm(
            onRecharged: () {
              ref.invalidate(_agentSummaryProvider);
              unawaited(_history.refresh());
            },
          ),
          _AgentHistory(controller: _history),
        ],
      ),
    ),
  );
}

class _AgentRechargeForm extends ConsumerStatefulWidget {
  const _AgentRechargeForm({required this.onRecharged});
  final VoidCallback onRecharged;
  @override
  ConsumerState<_AgentRechargeForm> createState() => _AgentRechargeFormState();
}

class _AgentRechargeFormState extends ConsumerState<_AgentRechargeForm>
    with AutomaticKeepAliveClientMixin {
  static const _quickAmounts = [100, 500, 1000, 5000, 10000];
  final _id = TextEditingController();
  final _amount = TextEditingController();
  UserBrief? _target;
  bool _busy = false;
  bool _looking = false;

  /// Kept for one (recipient, amount) transfer across the agent's retries, so a timed-out
  /// recharge that already went through isn't sent twice.
  ({String intent, String key})? _op;

  @override
  bool get wantKeepAlive => true;

  @override
  void dispose() {
    _id.dispose();
    _amount.dispose();
    super.dispose();
  }

  Future<void> _lookup() async {
    final id = _id.text.trim();
    if (id.isEmpty) return;
    setState(() => _looking = true);
    try {
      final u = await ref.read(economyRepo).agentLookup(id);
      // The agent may have typed another ID meanwhile; never show (and later pay) a stale
      // lookup next to a different number.
      if (mounted && _id.text.trim() == id) setState(() => _target = u);
    } catch (e) {
      if (!mounted || _id.text.trim() != id) return;
      setState(() => _target = null);
      showError(context, e);
    } finally {
      if (mounted) setState(() => _looking = false);
    }
  }

  Future<void> _recharge() async {
    final amount = int.tryParse(_amount.text.trim()) ?? 0;
    final target = _target;
    if (target == null || amount <= 0) return;
    final stock = ref.read(meProvider).wallet.agentStock;
    if (amount > stock) {
      showMessage(context, 'Not enough stock (${Fmt.diamonds(stock)} 💎)');
      return;
    }
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Confirm recharge'),
        content: Text(
          'Send 💎 ${Fmt.diamonds(amount)} to ${target.displayName} (ID ${target.shortId})?',
        ),
        actions: [
          TextButton(
            onPressed: () => c.pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(onPressed: () => c.pop(true), child: const Text('Send')),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() => _busy = true);
    final intent = '${target.id}:$amount';
    final op = _op?.intent == intent
        ? _op!
        : (intent: intent, key: ApiClient.newIdempotencyKey());
    _op = op;
    try {
      await ref
          .read(economyRepo)
          .agentRecharge(target.id, amount, idempotencyKey: op.key);
      _op = null;
      await ref.read(sessionProvider.notifier).refresh();
      if (!mounted) return;
      _amount.clear();
      widget.onRecharged();
      showMessage(context, 'Recharged ${target.displayName}');
    } catch (e) {
      if (mounted) showError(context, e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final me = ref.watch(meProvider);
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Container(
          padding: const EdgeInsets.all(18),
          decoration: BoxDecoration(
            gradient: BBColors.goldGradient,
            borderRadius: BorderRadius.circular(20),
          ),
          child: Row(
            children: [
              const Icon(Icons.verified, color: BBColors.ivory),
              const SizedBox(width: 8),
              const Expanded(
                child: Text(
                  'Agent stock',
                  style: TextStyle(
                    color: BBColors.ivory,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              DiamondAmount(
                me.wallet.agentStock,
                style: const TextStyle(color: BBColors.ivory, fontSize: 20),
              ),
            ],
          ),
        ),
        const SizedBox(height: 16),
        TextField(
          controller: _id,
          keyboardType: TextInputType.number,
          inputFormatters: [FilteringTextInputFormatter.digitsOnly],
          decoration: InputDecoration(
            labelText: 'User BigBoss ID',
            suffixIcon: _looking
                ? const Padding(
                    padding: EdgeInsets.all(14),
                    child: SizedBox.square(
                      dimension: 18,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  )
                : IconButton(
                    tooltip: 'Look up',
                    onPressed: _lookup,
                    icon: const Icon(Icons.search),
                  ),
          ),
          onChanged: (_) {
            if (_target != null) setState(() => _target = null);
          },
          onSubmitted: (_) => _lookup(),
        ),
        if (_target != null)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Card(child: UserTile(user: _target!)),
          ),
        const SizedBox(height: 12),
        TextField(
          controller: _amount,
          keyboardType: TextInputType.number,
          inputFormatters: [FilteringTextInputFormatter.digitsOnly],
          decoration: const InputDecoration(labelText: 'Diamonds'),
          onChanged: (_) => setState(() {}),
        ),
        const SizedBox(height: 10),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            for (final a in _quickAmounts)
              ChoiceChip(
                label: Text('💎 ${Fmt.diamonds(a)}'),
                selected: _amount.text == '$a',
                onSelected: (_) => setState(() => _amount.text = '$a'),
              ),
          ],
        ),
        const SizedBox(height: 20),
        GoldButton(
          label: 'Recharge',
          loading: _busy,
          onPressed: _target == null ? null : _recharge,
        ),
      ],
    );
  }
}

/// The two lists under the agent's History tab.
enum _AgentHistoryView { sent, received }

class _AgentHistory extends ConsumerStatefulWidget {
  const _AgentHistory({required this.controller});
  final PagedListController<AgentRecharge> controller;
  @override
  ConsumerState<_AgentHistory> createState() => _AgentHistoryState();
}

class _AgentHistoryState extends ConsumerState<_AgentHistory>
    with AutomaticKeepAliveClientMixin {
  final _search = TextEditingController();
  String? _shortId;
  var _view = _AgentHistoryView.sent;

  @override
  bool get wantKeepAlive => true;

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  void _apply() {
    final q = _search.text.trim();
    setState(() => _shortId = q.isEmpty ? null : q);
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final summaryAsync = ref.watch(_agentSummaryProvider);
    final summary = summaryAsync.value;
    String cell(int? v, {bool diamonds = true}) => summary == null
        ? '—'
        : diamonds
        ? '💎 ${Fmt.diamonds(v ?? 0)}'
        : Fmt.full(v ?? 0);
    final segments = Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 0),
      child: SizedBox(
        width: double.infinity,
        child: SegmentedButton<_AgentHistoryView>(
          showSelectedIcon: false,
          segments: const [
            ButtonSegment(
              value: _AgentHistoryView.sent,
              icon: Icon(Icons.north_east_rounded, size: 18),
              label: Text('Sent to users'),
            ),
            ButtonSegment(
              value: _AgentHistoryView.received,
              icon: Icon(Icons.south_west_rounded, size: 18),
              label: Text('Stock received'),
            ),
          ],
          selected: {_view},
          onSelectionChanged: (v) => setState(() => _view = v.first),
        ),
      ),
    );
    if (_view == _AgentHistoryView.received) {
      return Column(
        children: [
          segments,
          const Expanded(child: _AgentStockHistory()),
        ],
      );
    }
    return Column(
      children: [
        segments,
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 8),
          child: Row(
            children: [
              // "—" while loading or failed, never a misleading zero.
              _SummaryCell(
                label: 'Transfers',
                value: cell(summary?.count, diamonds: false),
              ),
              _SummaryCell(label: 'Today', value: cell(summary?.todayDiamonds)),
              _SummaryCell(
                label: 'This month',
                value: cell(summary?.monthDiamonds),
              ),
              _SummaryCell(
                label: 'All time',
                value: cell(summary?.totalDiamonds),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: TextField(
            controller: _search,
            keyboardType: TextInputType.number,
            inputFormatters: [FilteringTextInputFormatter.digitsOnly],
            textInputAction: TextInputAction.search,
            decoration: InputDecoration(
              isDense: true,
              hintText: 'Filter by user ID',
              prefixIcon: const Icon(Icons.search),
              suffixIcon: _shortId == null
                  ? null
                  : IconButton(
                      tooltip: 'Clear filter',
                      icon: const Icon(Icons.close),
                      onPressed: () {
                        _search.clear();
                        _apply();
                      },
                    ),
            ),
            onSubmitted: (_) => _apply(),
          ),
        ),
        Expanded(
          child: PagedList<AgentRecharge>(
            key: ValueKey(_shortId),
            controller: widget.controller,
            separator: true,
            load: (cursor) => ref
                .read(economyRepo)
                .agentHistory(cursor: cursor, shortId: _shortId),
            empty: EmptyState(
              icon: Icons.history,
              title: _shortId == null
                  ? 'No recharges yet'
                  : 'No recharges to ID $_shortId',
            ),
            itemBuilder: (_, r) => ListTile(
              leading: BBAvatar.user(r.user, fallbackName: '?'),
              title: Text(
                r.user?.displayName ?? 'Unknown user',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontWeight: FontWeight.w700),
              ),
              subtitle: Text(
                [
                  if (r.user != null) 'ID ${r.user!.shortId}',
                  if (r.createdAt != null) Fmt.dateTime(r.createdAt!),
                ].join(' · '),
                style: const TextStyle(color: BBColors.inkSubtle),
              ),
              trailing: Text(
                '+💎 ${Fmt.diamonds(r.diamonds)}',
                style: const TextStyle(
                  color: BBColors.success,
                  fontWeight: FontWeight.w800,
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

/// Diamonds the platform added to the agent's own stock.
class _AgentStockHistory extends ConsumerWidget {
  const _AgentStockHistory();

  @override
  Widget build(BuildContext context, WidgetRef ref) =>
      PagedList<AgentStockTopup>(
        separator: true,
        load: (cursor) =>
            ref.read(economyRepo).agentStockHistory(cursor: cursor),
        empty: const EmptyState(
          icon: Icons.inventory_2_outlined,
          title: 'No stock top-ups yet',
        ),
        itemBuilder: (_, t) => ListTile(
          leading: const CircleAvatar(
            backgroundColor: BBColors.goldOutline,
            child: Icon(Icons.inventory_2_rounded, color: BBColors.goldDeep),
          ),
          title: const Text(
            'Stock top-up',
            style: TextStyle(fontWeight: FontWeight.w700),
          ),
          subtitle: Text(
            [
              if (t.createdAt != null) Fmt.dateTime(t.createdAt!),
              'Stock after 💎 ${Fmt.diamonds(t.stockAfter)}',
            ].join(' · '),
            style: const TextStyle(color: BBColors.inkSubtle),
          ),
          trailing: Text(
            '+💎 ${Fmt.diamonds(t.diamonds)}',
            style: const TextStyle(
              color: BBColors.success,
              fontWeight: FontWeight.w800,
            ),
          ),
        ),
      );
}

class _SummaryCell extends StatelessWidget {
  const _SummaryCell({required this.label, required this.value});
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) => Expanded(
    child: Column(
      children: [
        FittedBox(
          fit: BoxFit.scaleDown,
          child: Text(
            value,
            maxLines: 1,
            style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 14),
          ),
        ),
        Text(
          label,
          style: const TextStyle(color: BBColors.inkSubtle, fontSize: 11),
        ),
      ],
    ),
  );
}
