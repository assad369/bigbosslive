import 'dart:io';

import 'package:device_info_plus/device_info_plus.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:uuid/uuid.dart';

/// Which phone this is, as the server's device bans see it.
///
/// - [installId] (`X-Device-Id`): a random id for this install, kept in secure storage. On
///   iOS that is the Keychain, so it survives deleting and reinstalling the app.
/// - [platformId] (`X-Device-Platform-Id`): ANDROID_ID on Android (survives a reinstall),
///   identifierForVendor on iOS. The server only ever stores a hash of it.
/// - [details]: model, maker and versions, sent once at sign-in for the moderators' device
///   list. Never part of the identity.
@immutable
class DeviceIdentity {
  const DeviceIdentity({
    required this.installId,
    required this.platform,
    this.platformId,
    this.details = const {},
  });

  /// A fixed identity (tests).
  const DeviceIdentity.fixed(this.installId, {this.platform = 'android'})
    : platformId = null,
      details = const {};

  final String installId;
  final String? platformId;

  /// `android` or `ios`.
  final String platform;
  final Map<String, Object?> details;

  /// Sent on every API request.
  Map<String, String> get headers => {
    'X-Device-Id': installId,
    'X-Device-Platform-Id': ?platformId,
    'X-Platform': platform,
  };

  /// Sent in the socket handshake next to the token.
  Map<String, Object?> get socketAuth => {
    'deviceId': installId,
    'platformId': ?platformId,
    'platform': platform,
  };

  static const _secureKey = 'bb.install_id';

  /// The id older builds kept in SharedPreferences. Adopted so the server keeps recognising
  /// this phone (its device links and any block on it) after the update.
  static const legacyPrefsKey = 'bb.device_id';

  static const _channel = MethodChannel('bigboss/device');

  static const _storage = FlutterSecureStorage(
    // Not synced or restored onto another phone: the id names this one.
    iOptions: IOSOptions(
      accessibility: KeychainAccessibility.first_unlock_this_device,
    ),
  );

  static Future<DeviceIdentity> load() async {
    final prefs = await SharedPreferences.getInstance();
    final installId = await resolveInstallId(
      readSecure: () => _storage.read(key: _secureKey),
      writeSecure: (v) => _storage.write(key: _secureKey, value: v),
      readLegacy: () async => prefs.getString(legacyPrefsKey),
      writeLegacy: (v) => prefs.setString(legacyPrefsKey, v),
    );
    final platform = Platform.isIOS ? 'ios' : 'android';
    final (platformId, details) = await _platformInfo();
    return DeviceIdentity(
      installId: installId,
      platform: platform,
      platformId: platformId,
      details: details,
    );
  }

  /// Secure storage first, then the id an older build saved, else a new one. The id is
  /// written to both, so a secure storage that fails later (a reset Android keystore) still
  /// finds the same id. Never throws.
  @visibleForTesting
  static Future<String> resolveInstallId({
    required Future<String?> Function() readSecure,
    required Future<void> Function(String) writeSecure,
    required Future<String?> Function() readLegacy,
    required Future<void> Function(String) writeLegacy,
  }) async {
    String? secure;
    try {
      secure = await readSecure();
    } catch (e) {
      debugPrint('secure install id unreadable: $e');
    }
    if (_usable(secure)) {
      await _quietly(() => writeLegacy(secure!));
      return secure!;
    }
    String? legacy;
    try {
      legacy = await readLegacy();
    } catch (_) {}
    final id = _usable(legacy) ? legacy! : 'bb-${const Uuid().v4()}';
    await _quietly(() => writeSecure(id));
    await _quietly(() => writeLegacy(id));
    return id;
  }

  static bool _usable(String? id) => id != null && id.trim().length >= 8;

  static Future<void> _quietly(Future<void> Function() fn) async {
    try {
      await fn();
    } catch (e) {
      debugPrint('install id not saved: $e');
    }
  }

  static Future<(String?, Map<String, Object?>)> _platformInfo() async {
    String? appVersion;
    try {
      final info = await PackageInfo.fromPlatform();
      appVersion = '${info.version}+${info.buildNumber}';
    } catch (_) {}
    try {
      final plugin = DeviceInfoPlugin();
      if (Platform.isAndroid) {
        final a = await plugin.androidInfo;
        String? androidId;
        try {
          androidId = await _channel.invokeMethod<String>('androidId');
        } catch (e) {
          debugPrint('ANDROID_ID unavailable: $e');
        }
        return (
          _clean(androidId),
          _details(
            model: a.model,
            manufacturer: a.manufacturer,
            osVersion: 'Android ${a.version.release}',
            appVersion: appVersion,
            isPhysicalDevice: a.isPhysicalDevice,
          ),
        );
      }
      if (Platform.isIOS) {
        final i = await plugin.iosInfo;
        return (
          _clean(i.identifierForVendor),
          _details(
            model: i.utsname.machine,
            manufacturer: 'Apple',
            osVersion: 'iOS ${i.systemVersion}',
            appVersion: appVersion,
            isPhysicalDevice: i.isPhysicalDevice,
          ),
        );
      }
    } catch (e) {
      debugPrint('device info unavailable: $e');
    }
    return (null, _details(appVersion: appVersion));
  }

  static String? _clean(String? id) {
    final v = id?.trim();
    return v == null || v.isEmpty ? null : v;
  }

  static Map<String, Object?> _details({
    String? model,
    String? manufacturer,
    String? osVersion,
    String? appVersion,
    bool? isPhysicalDevice,
  }) {
    String? cap(String? s) {
      final v = s?.trim();
      if (v == null || v.isEmpty) return null;
      return v.length > 120 ? v.substring(0, 120) : v;
    }

    return {
      'model': ?cap(model),
      'manufacturer': ?cap(manufacturer),
      'osVersion': ?cap(osVersion),
      'appVersion': ?cap(appVersion),
      'isPhysicalDevice': ?isPhysicalDevice,
    };
  }
}
