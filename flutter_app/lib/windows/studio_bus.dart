import 'dart:async';

import 'package:flutter/services.dart';

/// Handler signature shared by the HUD and its panels.
typedef StudioBusHandler = Future<dynamic> Function(
  MethodCall call,
  int fromWindowId,
);

/// Panel ids. 0 is the HUD itself.
class StudioPanelIds {
  static const int hud = 0;
  static const int playlist = 1;
  static const int inspector = 2;
  static const int eq = 3;
}

/// In-process message bus between the HUD and its docked panels.
///
/// PL, DSP and EQ used to be separate `desktop_multi_window` engines, but
/// running several Flutter engines in one process crashes inside the engine in
/// release builds (ANGLE/D3D11 race on a new engine's raster thread). They now
/// live in the HUD's single engine and talk through this bus, which keeps the
/// old `invokeMethod(targetId, method, args)` shape.
class StudioBus {
  static final Map<int, StudioBusHandler> _handlers = {};
  static final Map<int, List<Completer<void>>> _waiters = {};

  static void register(int id, StudioBusHandler handler) {
    _handlers[id] = handler;
    final waiting = _waiters.remove(id);
    if (waiting != null) {
      for (final c in waiting) {
        if (!c.isCompleted) c.complete();
      }
    }
  }

  static void unregister(int id, StudioBusHandler handler) {
    if (_handlers[id] == handler) _handlers.remove(id);
  }

  /// Delivers [method] to panel [targetId]. If that panel is still mounting,
  /// waits briefly for it to register. Always delivered asynchronously.
  static Future<dynamic> invokeMethod(
    int targetId,
    String method, [
    dynamic arguments,
    int fromWindowId = StudioPanelIds.hud,
  ]) async {
    await Future<void>.delayed(Duration.zero);
    var handler = _handlers[targetId];
    if (handler == null) {
      final c = Completer<void>();
      _waiters.putIfAbsent(targetId, () => []).add(c);
      try {
        await c.future.timeout(const Duration(seconds: 3));
      } on TimeoutException {
        _waiters[targetId]?.remove(c);
        return null;
      }
      handler = _handlers[targetId];
      if (handler == null) return null;
    }
    return handler(MethodCall(method, arguments), fromWindowId);
  }
}
