import 'dart:io';

import 'package:flutter/material.dart';
import 'capture/audio_capture_backend.dart';
import 'src/rust/frb_generated.dart';
import 'windows/hud_window.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();

  // Only the main HUD window talks to the Rust WASAPI engine.
  if (Platform.isWindows) {
    await RustLib.init();
  }

  final backend = CaptureBackendFactory.createForCurrentPlatform();
  runApp(HudWindowApp(backend: backend));
}
