import readmeMd from "../flutter_app/README.md?raw";
import pubspecYaml from "../flutter_app/pubspec.yaml?raw";
import mainDart from "../flutter_app/lib/main.dart?raw";
import studioThemeDart from "../flutter_app/lib/theme/studio_theme.dart?raw";
import soundAssetDart from "../flutter_app/lib/models/sound_asset.dart?raw";
import captureBackendDart from "../flutter_app/lib/capture/audio_capture_backend.dart?raw";
import soundEngineSynthDart from "../flutter_app/lib/dsp/sound_engine_synth.dart?raw";
import dspAnalyzerDart from "../flutter_app/lib/dsp/dsp_analyzer.dart?raw";
import studioIpcDart from "../flutter_app/lib/windows/studio_ipc.dart?raw";
import hudWindowDart from "../flutter_app/lib/windows/hud_window.dart?raw";
import playlistWindowDart from "../flutter_app/lib/windows/playlist_window.dart?raw";
import reviewWindowDart from "../flutter_app/lib/windows/review_window.dart?raw";
import eqWindowDart from "../flutter_app/lib/windows/eq_window.dart?raw";
import splitImportButtonDart from "../flutter_app/lib/widgets/split_import_button.dart?raw";
import waveformPitchCanvasDart from "../flutter_app/lib/widgets/waveform_pitch_canvas.dart?raw";
import trackEqualizerPanelDart from "../flutter_app/lib/widgets/track_equalizer_panel.dart?raw";
import wavetablePanelDart from "../flutter_app/lib/widgets/wavetable_panel.dart?raw";
import cargoToml from "../flutter_app/rust/Cargo.toml?raw";
import rustLibRs from "../flutter_app/rust/src/lib.rs?raw";
import rustWasapiRs from "../flutter_app/rust/src/wasapi_capture.rs?raw";
import rustDspRs from "../flutter_app/rust/src/dsp_analyzer.rs?raw";

export interface FlutterProjectFile {
  path: string;
  language: "dart" | "rust" | "yaml" | "toml" | "markdown";
  summary: string;
  content: string;
}

export const FLUTTER_PROJECT_FILES: readonly FlutterProjectFile[] = [
  {
    path: "flutter_app/README.md",
    language: "markdown",
    summary: "Winamp multi-window orchestration, REPET+HPSS DSP & Windows 11 build guide",
    content: readmeMd,
  },
  {
    path: "flutter_app/pubspec.yaml",
    language: "yaml",
    summary: "window_manager, desktop_multi_window, flutter_rust_bridge, flutter_soloud",
    content: pubspecYaml,
  },
  {
    path: "flutter_app/lib/main.dart",
    language: "dart",
    summary: "Multi-window router launching Capture HUD, Playlist, DSP Studio & EQ Rack",
    content: mainDart,
  },
  {
    path: "flutter_app/lib/theme/studio_theme.dart",
    language: "dart",
    summary: "Web-matched dark obsidian/cyan design tokens, WinampDeckHeader & dock toggles",
    content: studioThemeDart,
  },
  {
    path: "flutter_app/lib/windows/studio_ipc.dart",
    language: "dart",
    summary: "Cross-window Winamp dock geometry, IPC contracts & fast temp-PCM bridge",
    content: studioIpcDart,
  },
  {
    path: "flutter_app/lib/windows/hud_window.dart",
    language: "dart",
    summary: "Always-on-top Master Capture HUD Deck with [PL]/[DSP]/[EQ] window toggles",
    content: hudWindowDart,
  },
  {
    path: "flutter_app/lib/windows/playlist_window.dart",
    language: "dart",
    summary: "Docked Playlist (Loaded Cues) with Silence Split Sensitivity & Play/Pause/Stop cards",
    content: playlistWindowDart,
  },
  {
    path: "flutter_app/lib/windows/review_window.dart",
    language: "dart",
    summary: "DSP Studio window with A/B SoLoud playback, REPET+HPSS untangling, FPS lock & export",
    content: reviewWindowDart,
  },
  {
    path: "flutter_app/lib/windows/eq_window.dart",
    language: "dart",
    summary: "Pop-out Winamp Equalizer & Harmonic Wavetable Rack window",
    content: eqWindowDart,
  },
  {
    path: "flutter_app/lib/widgets/split_import_button.dart",
    language: "dart",
    summary: "Reusable split-button widget supporting JSON (default) and WAV imports",
    content: splitImportButtonDart,
  },
  {
    path: "flutter_app/lib/widgets/waveform_pitch_canvas.dart",
    language: "dart",
    summary: "CustomPaint waveform + log pitch canvas with selectable tracks & range slicing",
    content: waveformPitchCanvasDart,
  },
  {
    path: "flutter_app/lib/widgets/track_equalizer_panel.dart",
    language: "dart",
    summary: "Track frequency chips, bandpass EQ, isolation solo, transpose & line smoothing",
    content: trackEqualizerPanelDart,
  },
  {
    path: "flutter_app/lib/widgets/wavetable_panel.dart",
    language: "dart",
    summary: "32-step staircase waveform & H1-H16 harmonic spectrum comparison panel",
    content: wavetablePanelDart,
  },
  {
    path: "flutter_app/lib/capture/audio_capture_backend.dart",
    language: "dart",
    summary: "Platform-agnostic AudioCaptureBackend + Windows/macOS/Linux/WAV backends",
    content: captureBackendDart,
  },
  {
    path: "flutter_app/lib/models/sound_asset.dart",
    language: "dart",
    summary: "SoundAsset v1 Dart classes, fromJson, kBuiltinWaves, and JSON Schema validator",
    content: soundAssetDart,
  },
  {
    path: "flutter_app/lib/dsp/sound_engine_synth.dart",
    language: "dart",
    summary: "64-harmonic Fourier synth, H1-H16 analyzer, bandpass EQ & 16-bit PCM WAV writer",
    content: soundEngineSynthDart,
  },
  {
    path: "flutter_app/lib/dsp/dsp_analyzer.dart",
    language: "dart",
    summary: "Pure-Dart FFT, REPET+HPSS disentanglement, multi-f0 tracking & wavetable extraction",
    content: dspAnalyzerDart,
  },
  {
    path: "flutter_app/rust/Cargo.toml",
    language: "toml",
    summary: "Rust FFI crate dependencies (wasapi, rustfft, hound, vorbis_rs)",
    content: cargoToml,
  },
  {
    path: "flutter_app/rust/src/wasapi_capture.rs",
    language: "rust",
    summary: "Windows 11 WASAPI eRender loopback + eCapture mic with silence-gap zero padding",
    content: rustWasapiRs,
  },
  {
    path: "flutter_app/rust/src/dsp_analyzer.rs",
    language: "rust",
    summary: "Off-thread rustfft STFT/WOLA, REPET background extraction, HPSS & RDP simplification",
    content: rustDspRs,
  },
  {
    path: "flutter_app/rust/src/lib.rs",
    language: "rust",
    summary: "FRB FFI entrypoints for WASAPI capture, REPET+HPSS separation & WAV/OGG export",
    content: rustLibRs,
  },
];
