import 'dart:convert';
import 'package:flutter/material.dart';
import 'capture/audio_capture_backend.dart';
import 'windows/eq_window.dart';
import 'windows/hud_window.dart';
import 'windows/playlist_window.dart';
import 'windows/review_window.dart';

void main(List<String> args) {
  WidgetsFlutterBinding.ensureInitialized();

  // desktop_multi_window passes ['multi_window', windowIdStr, jsonArgs]
  if (args.firstOrNull == 'multi_window' && args.length >= 3) {
    final windowId = int.tryParse(args[1]) ?? 1;
    final payload = jsonDecode(args[2]) as Map<String, dynamic>;
    final hudWindowId = (payload['hudWindowId'] as num?)?.toInt() ?? 0;
    final windowType = payload['windowType'] as String? ?? 'inspector';

    switch (windowType) {
      case 'playlist':
        runApp(PlaylistWindowApp(
          windowId: windowId,
          hudWindowId: hudWindowId,
          initialPayload: payload,
        ));
        return;
      case 'eq':
        runApp(EqWindowApp(
          windowId: windowId,
          hudWindowId: hudWindowId,
          initialPayload: payload,
        ));
        return;
      case 'inspector':
      case 'review':
      default:
        runApp(ReviewWindowApp(
          windowId: windowId,
          hudWindowId: hudWindowId,
          initialPayload: payload,
        ));
        return;
    }
  }

  final backend = CaptureBackendFactory.createForCurrentPlatform();
  runApp(HudWindowApp(backend: backend));
}
