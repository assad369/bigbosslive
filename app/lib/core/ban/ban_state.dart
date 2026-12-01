import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../network/api_exception.dart';

/// Why this app can't be used: the account is banned, or this phone is blocked.
///
/// It comes from a 403 `account_banned` / `device_banned` on any request, from the
/// `account:banned` socket event, from a refused socket handshake, or from the device check
/// before sign-in. The router then shows the Banned screen.
@immutable
class BanInfo {
  const BanInfo({required this.isDevice, this.reason, this.until});

  /// The phone is blocked (every account on it), not only this account.
  final bool isDevice;
  final String? reason;

  /// Null: until lifted.
  final DateTime? until;

  static const codes = {'account_banned', 'device_banned'};

  static bool isBanCode(String code) => codes.contains(code);

  /// From an error's `details` (`BanDetails`) or the socket payload. [code] decides the
  /// scope when the details don't say.
  factory BanInfo.fromDetails(Object? details, {String? code}) {
    final d = details is Map ? details : const {};
    final scope = d['scope'];
    final until = d['until'];
    final reason = d['reason'];
    return BanInfo(
      isDevice: scope == 'device' || (scope == null && code == 'device_banned'),
      reason: reason is String && reason.trim().isNotEmpty ? reason : null,
      until: until is String ? DateTime.tryParse(until) : null,
    );
  }

  factory BanInfo.fromException(ApiException e) =>
      BanInfo.fromDetails(e.details, code: e.code);

  @override
  bool operator ==(Object other) =>
      other is BanInfo &&
      other.isDevice == isDevice &&
      other.reason == reason &&
      other.until == until;

  @override
  int get hashCode => Object.hash(isDevice, reason, until);
}

class BanController extends Notifier<BanInfo?> {
  @override
  BanInfo? build() => null;

  /// A ban with no reason (a refused socket) never hides one that has the details.
  void set(BanInfo ban) {
    final current = state;
    if (current != null &&
        ban.reason == null &&
        current.reason != null &&
        current.isDevice == ban.isDevice) {
      return;
    }
    state = ban;
  }

  void clear() => state = null;
}

final banProvider = NotifierProvider<BanController, BanInfo?>(
  BanController.new,
);
