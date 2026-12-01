import 'dart:async';

import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';
import 'package:socket_io_client/socket_io_client.dart' as io;

import '../config/env.dart';

/// One Socket.IO connection to the app namespace for the signed-in user.
///
/// Personal events (chat, notifications, wallet) arrive here; the server addresses them to
/// `user:<uid>`. Auth runs on every (re)connect with a fresh Firebase ID token.
class SocketService {
  SocketService({this.deviceAuth = const {}, this.onRefused});

  /// This phone's ids, sent in the handshake so a device block reaches its sockets.
  final Map<String, Object?> deviceAuth;

  /// The server refused the handshake for good: `account_banned` or `device_banned`. No
  /// retry follows (it would only be refused again).
  final void Function(String code)? onRefused;

  io.Socket? _socket;
  final _events = StreamController<SocketEvent>.broadcast();
  Timer? _retry;
  int _failures = 0;
  bool _roomsWanted = false;

  Stream<SocketEvent> get events => _events.stream;
  Stream<Map<String, dynamic>> on(String name) =>
      _events.stream.where((e) => e.name == name).map((e) => e.data);

  bool get connected => _socket?.connected ?? false;

  static const forwarded = [
    'chat:message',
    'chat:read',
    'chat:typing',
    'chat:message_removed',
    'chat:message_unsent',
    'notification:new',
    'wallet:updated',
    'rooms:upserted',
    'rooms:ended',
    // Gifts announced to every live room (the banner).
    'gift:announcement',
    // Coin bags, to everyone (`SOCKET.app.coinBag*`).
    'coinbag:released',
    'coinbag:updated',
    'coinbag:closed',
    // This account was banned, or this phone blocked (`BanDetails`); the server then closes
    // the socket.
    'account:banned',
  ];

  void connect() {
    if (_socket != null) return;
    final socket = io.io(
      Env.apiUrl,
      io.OptionBuilder()
          .setTransports(['websocket'])
          .setPath('/socket.io')
          .disableAutoConnect()
          .enableReconnection()
          .setReconnectionDelay(1000)
          .setReconnectionDelayMax(10000)
          .setAuthFn((cb) {
            final user = FirebaseAuth.instance.currentUser;
            if (user == null) return cb({...deviceAuth});
            user
                .getIdToken()
                .then((t) => cb({...deviceAuth, 'token': t}))
                .catchError((Object _) => cb({...deviceAuth}));
          })
          .build(),
    );
    for (final name in forwarded) {
      socket.on(name, (data) {
        if (data is Map) {
          _events.add(SocketEvent(name, Map<String, dynamic>.from(data)));
        }
      });
    }
    socket.onConnect((_) {
      _failures = 0;
      // Server-side room membership is per connection; restore it after every reconnect.
      if (_roomsWanted) socket.emit('rooms:subscribe');
    });
    socket.onConnectError((e) {
      debugPrint('socket connect error: $e');
      final refused = refusalOf(e);
      if (refused != null) {
        // Banned: stop here instead of knocking every few seconds.
        _retry?.cancel();
        _retry = null;
        if (identical(_socket, socket)) {
          _socket = null;
          socket.dispose();
        }
        onRefused?.call(refused);
        return;
      }
      // A handshake the server rejects (e.g. a token that failed to verify) destroys the
      // socket and the client stops reconnecting. Retry it ourselves with backoff.
      if (socket.active || !identical(_socket, socket)) return;
      _retry?.cancel();
      final delay = Duration(seconds: 1 << _failures.clamp(0, 5));
      _failures++;
      _retry = Timer(delay, () {
        if (identical(_socket, socket)) socket.connect();
      });
    });
    _socket = socket;
    socket.connect();
  }

  /// `account_banned` / `device_banned` when a handshake error says so.
  @visibleForTesting
  static String? refusalOf(Object? error) {
    final text = '$error';
    for (final code in const ['account_banned', 'device_banned']) {
      if (text.contains(code)) return code;
    }
    return null;
  }

  void emit(String event, [Object? data]) => _socket?.emit(event, data);

  /// Follow the live directory (`rooms:*`). Kept across reconnects.
  void subscribeRooms() {
    if (_roomsWanted) return;
    _roomsWanted = true;
    emit('rooms:subscribe');
  }

  void unsubscribeRooms() {
    if (!_roomsWanted) return;
    _roomsWanted = false;
    emit('rooms:unsubscribe');
  }

  void disconnect() {
    _retry?.cancel();
    _retry = null;
    _failures = 0;
    _roomsWanted = false;
    final socket = _socket;
    _socket = null;
    socket?.dispose();
  }

  Future<void> dispose() async {
    disconnect();
    await _events.close();
  }
}

class SocketEvent {
  const SocketEvent(this.name, this.data);
  final String name;
  final Map<String, dynamic> data;
}
