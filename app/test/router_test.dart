import 'dart:async';

import 'package:bigboss_live/core/ban/ban_state.dart';
import 'package:bigboss_live/core/network/api_exception.dart';
import 'package:bigboss_live/core/providers.dart';
import 'package:bigboss_live/core/router/app_router.dart';
import 'package:bigboss_live/models/models.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

final _me = MeUser.fromJson({
  'id': 'u1',
  'shortId': '201',
  'displayName': 'Boss',
  'wallet': {'diamonds': 1},
  'levelProgress': {'level': 1},
});

final _config = AppConfig.fromJson({
  'app': {
    'minSupportedBuild': {'android': 5, 'ios': 3},
  },
});

/// A provider that has a value and is loading again, as after a dependency changed. Built
/// through a real container because `copyWithPrevious` is internal to Riverpod.
Future<AsyncValue<T>> _reloading<T>(T value) async {
  final container = ProviderContainer();
  addTearDown(container.dispose);
  var first = true;
  final never = Completer<T>();
  final p = FutureProvider<T>((ref) {
    if (!first) return never.future;
    first = false;
    return Future.value(value);
  });
  container.listen(p, (_, _) {});
  await container.read(p.future);
  container.invalidate(p);
  return container.read(p);
}

String? _redirect(
  String location, {
  AsyncValue<AppConfig>? config,
  required AsyncValue<MeUser?> session,
  int build = 10,
  bool isIOS = false,
  BanInfo? ban,
}) => redirectFor(
  location: location,
  config: config ?? AsyncData(_config),
  session: session,
  build: build,
  isIOS: isIOS,
  ban: ban,
);

final _unconsented = MeUser.fromJson({
  'id': 'u2',
  'shortId': '202',
  'displayName': 'New',
  'wallet': {'diamonds': 0},
  'levelProgress': {'level': 0},
  'needsConsent': true,
});

void main() {
  group('consent and age', () {
    test('a user who owes consent goes to /consent, from anywhere', () {
      final session = AsyncData<MeUser?>(_unconsented);
      expect(_redirect('/home', session: session), '/consent');
      expect(_redirect('/live/r1', session: session), '/consent');
      expect(_redirect('/splash', session: session), '/consent');
      expect(_redirect('/consent', session: session), isNull);
    });

    test('once consent is given, /consent leads home', () {
      expect(_redirect('/consent', session: AsyncData(_me)), '/home');
    });
  });

  group('redirectFor', () {
    test('boots on the splash screen until there is something to decide', () {
      expect(_redirect('/live/r1', session: const AsyncLoading()), '/splash');
      expect(
        _redirect(
          '/home',
          config: const AsyncLoading(),
          session: AsyncData(_me),
        ),
        '/splash',
      );
      expect(_redirect('/splash', session: const AsyncLoading()), isNull);
    });

    test('a session reload keeps the user where they are', () async {
      // Regression: every token refresh used to bounce through /splash to /home, dropping
      // the navigation stack and with it the live room.
      final session = await _reloading<MeUser?>(_me);
      expect(session.isLoading, isTrue);
      expect(session.hasValue, isTrue);
      expect(_redirect('/live/r1', session: session), isNull);

      final config = await _reloading<AppConfig>(_config);
      expect(
        _redirect('/chat/c1', config: config, session: AsyncData(_me)),
        isNull,
      );
    });

    test('signed-out users go to login and stay on the auth screens', () {
      const out = AsyncData<MeUser?>(null);
      expect(_redirect('/home', session: out), '/login');
      expect(_redirect('/login', session: out), isNull);
      expect(_redirect('/otp', session: out), isNull);
    });

    test('signed-in users leave the boot screens for home', () {
      for (final loc in ['/splash', '/login', '/offline', '/maintenance']) {
        expect(_redirect(loc, session: AsyncData(_me)), '/home');
      }
      expect(_redirect('/wallet', session: AsyncData(_me)), isNull);
    });

    test('bans go to the banned screen', () {
      for (final code in ['account_banned', 'device_banned']) {
        expect(
          _redirect(
            '/home',
            session: AsyncError(ApiException(403, code, 'x'), StackTrace.empty),
          ),
          '/banned',
        );
      }
    });

    test('a ban from any request, the socket or the device check wins', () {
      const ban = BanInfo(isDevice: true, reason: 'Fraud');
      // Signed in and anywhere in the app (a live room included).
      expect(
        _redirect('/live/r1', session: AsyncData(_me), ban: ban),
        '/banned',
      );
      // Signed out: a blocked phone never reaches sign-in.
      expect(
        _redirect('/login', session: const AsyncData(null), ban: ban),
        '/banned',
      );
    });

    test('ban details read from errors and socket payloads', () {
      final device = BanInfo.fromException(
        const ApiException(403, 'device_banned', 'x', {
          'reason': 'Fraud',
          'until': '2026-12-08T00:00:00.000Z',
          'scope': 'device',
        }),
      );
      expect(device.isDevice, isTrue);
      expect(device.reason, 'Fraud');
      expect(device.until, DateTime.utc(2026, 12, 8));
      // Older servers sent no scope: the code says it.
      expect(
        BanInfo.fromException(const ApiException(403, 'device_banned', 'x'))
            .isDevice,
        isTrue,
      );
      expect(BanInfo.fromDetails({'scope': 'account'}).isDevice, isFalse);
    });

    test('a network or server failure offers a retry, not a new sign-in', () {
      expect(
        _redirect(
          '/splash',
          session: const AsyncError(
            ApiException(0, 'network', 'offline'),
            StackTrace.empty,
          ),
        ),
        '/offline',
      );
      expect(
        _redirect(
          '/splash',
          session: const AsyncError(
            ApiException(503, 'error', 'down'),
            StackTrace.empty,
          ),
        ),
        '/offline',
      );
      expect(
        _redirect(
          '/splash',
          session: const AsyncError(
            ApiException(401, 'unauthorized', 'no'),
            StackTrace.empty,
          ),
        ),
        '/login',
      );
    });

    test('maintenance lets only listed users through', () {
      final on = AsyncData(
        AppConfig.fromJson({
          'app': {'maintenance': true},
        }),
      );
      final listed = MeUser.fromJson({
        'id': 'u2',
        'shortId': '202',
        'displayName': 'Tester',
        'wallet': {'diamonds': 1},
        'levelProgress': {'level': 1},
        'maintenanceAccess': true,
      });
      expect(
        _redirect('/live/r1', config: on, session: AsyncData(listed)),
        isNull,
      );
      expect(
        _redirect('/maintenance', config: on, session: AsyncData(listed)),
        '/home',
      );
      expect(
        _redirect('/live/r1', config: on, session: AsyncData(_me)),
        '/maintenance',
      );

      // Signing in stays open, so listed users can get in.
      const out = AsyncData<MeUser?>(null);
      expect(_redirect('/login', config: on, session: out), isNull);
      expect(_redirect('/otp', config: on, session: out), isNull);
      expect(_redirect('/home', config: on, session: out), '/maintenance');
      expect(
        _redirect('/maintenance', config: on, session: out),
        '/maintenance',
      );
    });

    test('a maintenance rejection from the server shows the screen', () {
      const err = ApiException(503, 'maintenance', 'Back soon');
      expect(
        _redirect('/login', session: const AsyncError(err, StackTrace.empty)),
        '/maintenance',
      );
    });

    test('maintenance and minimum build are enforced per platform', () {
      final maintenance = AppConfig.fromJson({
        'app': {'maintenance': true},
      });
      expect(
        _redirect(
          '/home',
          config: AsyncData(maintenance),
          session: AsyncData(_me),
        ),
        '/maintenance',
      );
      expect(_redirect('/home', session: AsyncData(_me), build: 4), '/update');
      expect(
        _redirect('/home', session: AsyncData(_me), build: 4, isIOS: true),
        isNull,
      );
      // Unknown build number (0) never forces an update.
      expect(_redirect('/home', session: AsyncData(_me), build: 0), isNull);
    });
  });

  test('push payloads map to routes', () {
    expect(routeForLink({'type': 'live', 'roomId': 'abc'}), '/live/abc');
    expect(routeForLink({'type': 'chat', 'conversationId': 'c1'}), '/chat/c1');
    expect(
      routeForLink({'type': 'chat', 'conversationId': 'c1', 'senderId': 'u9'}),
      '/chat/c1?peer=u9',
    );
    expect(routeForLink({'type': 'follow', 'userId': 'u1'}), '/user/u1');
    expect(routeForLink({'type': 'withdrawal'}), '/wallet');
    expect(routeForLink({'type': 'system'}), '/notifications');
    expect(routeForLink({'url': 'https://evil.example'}), isNull);
    expect(routeForLink({}), isNull);
  });

  test('bigboss:// links open only known screens', () {
    expect(routeForLink({'url': 'bigboss://vip'}), '/vip');
    expect(routeForLink({'url': 'bigboss://vip/crown'}), '/vip/crown');
    expect(routeForLink({'url': 'bigboss://post/p1'}), '/post/p1');
    expect(routeForLink({'link': 'bigboss://user/u1'}), '/user/u1');
    expect(
      routeForLink({'url': 'bigboss://wallet?tab=diamonds'}),
      '/wallet?tab=diamonds',
    );
    // Screens that need in-memory arguments, and auth screens, are not linkable.
    expect(routeForLink({'url': 'bigboss://games/play'}), '/games');
    expect(routeForLink({'url': 'bigboss://otp'}), isNull);
    expect(routeForLink({'url': 'bigboss://splash'}), isNull);
    expect(routeForLink({'url': 'bigboss://'}), isNull);
  });

  test('providers retry only network failures, briefly', () {
    const offline = ApiException(0, 'network', 'offline');
    expect(providerRetry(0, offline), const Duration(milliseconds: 500));
    expect(providerRetry(2, offline), const Duration(seconds: 2));
    expect(providerRetry(3, offline), isNull);
    expect(
      providerRetry(0, const ApiException(403, 'account_banned', 'x')),
      isNull,
    );
    expect(providerRetry(0, StateError('bug')), isNull);
  });
}
