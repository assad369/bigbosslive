import 'package:bigboss_live/core/device/device_identity.dart';
import 'package:bigboss_live/core/realtime/socket_service.dart';
import 'package:flutter_test/flutter_test.dart';

/// In-memory stores for [DeviceIdentity.resolveInstallId].
class _Stores {
  _Stores({this.secure, this.legacy, this.secureFails = false});
  String? secure;
  String? legacy;
  bool secureFails;

  Future<String> resolve() => DeviceIdentity.resolveInstallId(
    readSecure: () async {
      if (secureFails) throw Exception('keystore reset');
      return secure;
    },
    writeSecure: (v) async {
      if (secureFails) throw Exception('keystore reset');
      secure = v;
    },
    readLegacy: () async => legacy,
    writeLegacy: (v) async => legacy = v,
  );
}

void main() {
  group('install id', () {
    test('an update keeps the id older builds saved', () async {
      final s = _Stores(legacy: 'bb-1234-old-install');
      expect(await s.resolve(), 'bb-1234-old-install');
      expect(s.secure, 'bb-1234-old-install');
    });

    test('the secure copy wins, and is mirrored', () async {
      final s = _Stores(secure: 'bb-keychain-id-1', legacy: 'bb-other-id-22');
      expect(await s.resolve(), 'bb-keychain-id-1');
      expect(s.legacy, 'bb-keychain-id-1');
    });

    test('a fresh install gets a new id, saved in both places', () async {
      final s = _Stores();
      final id = await s.resolve();
      expect(id, startsWith('bb-'));
      expect(s.secure, id);
      expect(s.legacy, id);
      expect(await s.resolve(), id);
    });

    test('a broken secure storage falls back to the saved id', () async {
      final s = _Stores(legacy: 'bb-1234-old-install', secureFails: true);
      expect(await s.resolve(), 'bb-1234-old-install');
    });
  });

  test('headers and the socket handshake carry the same ids', () {
    const d = DeviceIdentity(
      installId: 'bb-install-1',
      platformId: 'a1b2c3',
      platform: 'ios',
    );
    expect(d.headers, {
      'X-Device-Id': 'bb-install-1',
      'X-Device-Platform-Id': 'a1b2c3',
      'X-Platform': 'ios',
    });
    expect(d.socketAuth, {
      'deviceId': 'bb-install-1',
      'platformId': 'a1b2c3',
      'platform': 'ios',
    });
    expect(
      const DeviceIdentity.fixed('bb-x').headers
          .containsKey('X-Device-Platform-Id'),
      isFalse,
    );
  });

  test('a ban refusal of the socket handshake is recognised', () {
    expect(
      SocketService.refusalOf({'message': 'account_banned'}),
      'account_banned',
    );
    expect(SocketService.refusalOf('device_banned'), 'device_banned');
    expect(SocketService.refusalOf('unauthorized'), isNull);
  });
}
