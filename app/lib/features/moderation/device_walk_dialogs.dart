import 'package:flutter/material.dart';

import '../../core/theme/bb_colors.dart';
import '../../core/widgets/widgets.dart';
import '../../models/models.dart';

/// From this many accounts, confirming a walk takes a second, explicit tick.
const confirmTwiceFrom = 5;

/// Shows what a device walk would do (the server's dry run) and asks to go ahead. A walk that
/// bans [confirmTwiceFrom] accounts or more needs a second, explicit confirmation.
Future<bool> confirmDeviceWalk(
  BuildContext context, {
  required String title,
  required DeviceBanSummary preview,
  required String confirmLabel,
}) async {
  final p = preview;
  final big = p.accountsBanned >= confirmTwiceFrom;
  var sure = !big;
  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) => StatefulBuilder(
      builder: (ctx, setLocal) => AlertDialog(
        title: Text(title),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _Count(
                n: p.accountsBanned,
                one: 'account will be banned',
                many: 'accounts will be banned',
              ),
              _Count(
                n: p.devicesBanned,
                one: 'device will be blocked',
                many: 'devices will be blocked',
              ),
              if (p.alreadyBanned > 0)
                Text(
                  '${p.alreadyBanned} already banned (left as they are).',
                  style: const TextStyle(color: BBColors.inkMuted),
                ),
              if (p.truncated) ...[
                const SizedBox(height: 8),
                const Text(
                  'This reaches a limit and stops early. Staff can carry it on.',
                  style: TextStyle(color: BBColors.danger),
                ),
              ],
              if (p.accountsSkipped.isNotEmpty) ...[
                const SizedBox(height: 12),
                Text(
                  'Not banned (${p.accountsSkipped.length}):',
                  style: const TextStyle(fontWeight: FontWeight.w700),
                ),
                for (final s in p.accountsSkipped.take(5))
                  Text(
                    '• ${s.user?.displayName ?? s.uid}: ${s.reason}',
                    style: const TextStyle(color: BBColors.inkMuted),
                  ),
                if (p.accountsSkipped.length > 5)
                  Text(
                    '…and ${p.accountsSkipped.length - 5} more',
                    style: const TextStyle(color: BBColors.inkMuted),
                  ),
              ],
              if (p.devicesSkipped > 0)
                Text(
                  '${p.devicesSkipped} device(s) left alone (yours, or used by staff or a moderator).',
                  style: const TextStyle(color: BBColors.inkMuted),
                ),
              if (big) ...[
                const SizedBox(height: 8),
                CheckboxListTile(
                  contentPadding: EdgeInsets.zero,
                  value: sure,
                  onChanged: (v) => setLocal(() => sure = v ?? false),
                  title: Text('Yes, ban ${p.accountsBanned} accounts'),
                ),
              ],
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            key: const Key('walk-confirm'),
            style: FilledButton.styleFrom(backgroundColor: BBColors.danger),
            onPressed: sure ? () => Navigator.pop(ctx, true) : null,
            child: Text(confirmLabel),
          ),
        ],
      ),
    ),
  );
  return ok ?? false;
}

/// After a walk: a one-line result, and the skipped accounts with their reasons if any.
Future<void> showDeviceWalkOutcome(
  BuildContext context,
  DeviceBanSummary result,
) async {
  showMessage(
    context,
    result.replayed ? 'Already done · ${result.summary}' : result.summary,
  );
  if (result.accountsSkipped.isEmpty) return;
  await showDialog<void>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text('${result.accountsSkipped.length} account(s) not banned'),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            for (final s in result.accountsSkipped)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Text('• ${s.user?.displayName ?? s.uid}: ${s.reason}'),
              ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('OK'),
        ),
      ],
    ),
  );
}

class _Count extends StatelessWidget {
  const _Count({required this.n, required this.one, required this.many});
  final int n;
  final String one;
  final String many;

  @override
  Widget build(BuildContext context) => Text.rich(
    TextSpan(
      children: [
        TextSpan(
          text: '$n ',
          style: const TextStyle(fontWeight: FontWeight.w800),
        ),
        TextSpan(text: n == 1 ? one : many),
      ],
    ),
  );
}
