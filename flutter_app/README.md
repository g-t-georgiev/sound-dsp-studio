# SoundAsset DSP Studio (Flutter Desktop + Rust WASAPI)

Cross-platform Flutter desktop audio capture & DSP analyzer targeting **Windows 11** first (via Rust `flutter_rust_bridge` + WASAPI `eRender` loopback & `eCapture` mic) with clean `AudioCaptureBackend` abstraction for macOS (`ScreenCaptureKit`/`CoreAudio`) and Linux (`PipeWire`/`PulseAudio`) backends.

## Winamp-Style Multi-Window Architecture

Orchestrated with `window_manager` and `desktop_multi_window` in matching obsidian (`#080B11` / `#0F1521`) & cyan (`#22D3EE`) styling:

- `lib/main.dart`: Multi-window router launching `hud`, `playlist`, `inspector`, or `eq` desktop windows.
- `lib/theme/studio_theme.dart`: Shared Web-parity colors (`StudioColors`), dark theme (`StudioTheme`), frameless Winamp deck chrome (`WinampDeckHeader`), and `[PL]` / `[DSP]` / `[EQ]` dock toggles (`WinampDockToggle`).
- `lib/windows/studio_ipc.dart`: Fast temp-PCM bridge + typed cross-window IPC methods synchronizing cue selection, playback state, batch segmentation settings, and pop-out EQ rack state.
- `lib/windows/hud_window.dart`: Always-on-top Master Capture HUD Deck (`Start Capture`, `Pause/Resume`, `Stop & Review`, loopback/mic selector, live dBFS meter, `SplitImportButton`, and `[PL]/[DSP]/[EQ]` window dock toggles).
- `lib/windows/playlist_window.dart`: Docked Winamp Playlist (`Loaded Cues`) with Silence Split Sensitivity controls (`Gate` & `Gap`), scrollable cue cards, Play/Pause/Stop transport, and unsaved cue protection.
- `lib/windows/review_window.dart`: DSP Studio (`Review & Export`) with `A: Raw Trimmed` / `B: SoundEngine Synth` audition (`flutter_soloud`), Loop/Pause/Playhead tracking, REPET + HPSS `Untangle Long Cue`, interactive Waveform & Pitch Canvas, Variable/Fixed FPS lock, and `.sound.json` / 16-bit WAV / OGG Vorbis export.
- `lib/windows/eq_window.dart`: Pop-out Equalizer & Harmonic Wavetable Rack (`[DOCK IN DSP]` toggles cleanly back inside the DSP Studio window).
- `lib/widgets/waveform_pitch_canvas.dart`: `CustomPaint` waveform envelope + logarithmic Multi-f0 pitch plane with clickable track curves and horizontal drag time-range slicing.
- `lib/widgets/track_equalizer_panel.dart`: Per-track isolation (`· SOLO`), bandpass EQ (`Gain`, `Lo-Cut`, `Hi-Cut`), pitch transpose (`÷2`, `-1st`, `+1st`, `×2`), `Smooth Line`, `Extract Line → Cue`, and per-track wave selection.
- `lib/widgets/wavetable_panel.dart`: Interactive 32-step 4-bit staircase waveform & dual H1–H16 harmonic spectrum comparison (`soft`, `buzz`, `rasp`, `pulse`, `custom`).
- `lib/dsp/dsp_analyzer.dart` & `rust/src/dsp_analyzer.rs`: 3-stage REPET (repeating pattern background extraction) + HPSS (harmonic/percussive separation) + multi-f0 common-fate grouping + RDP sweep simplification.

## Running Locally on Windows 11

Prerequisites: Flutter (stable) with Windows desktop support, Visual Studio 2022 with the "Desktop development with C++" workload, and Rust via rustup (`x86_64-pc-windows-msvc`).

```bash
cd flutter_app
flutter pub get
flutter run -d windows
```

The Rust crate in `rust/` is compiled and bundled automatically by the `rust_builder/` plugin (cargokit) during `flutter build windows` / `flutter run`. The generated bridge code (`lib/src/rust/`, `rust/src/frb_generated.rs`) is committed; after changing anything under `rust/src/api/`, regenerate it with:

```bash
cargo install flutter_rust_bridge_codegen --version 2.13.0 --locked
flutter_rust_bridge_codegen generate
```

The codegen and the `flutter_rust_bridge` Dart/Rust packages must stay on the same version (pinned to 2.13.0).

CI builds the Windows release on every push touching `flutter_app/` (`.github/workflows/flutter-windows.yml`) and uploads the runnable folder as an artifact.
