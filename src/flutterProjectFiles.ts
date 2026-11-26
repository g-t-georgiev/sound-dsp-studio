// Each source is imported lazily (one small chunk per file) so the ~360 kB of
// Flutter/Rust text is only downloaded when a file is viewed or zipped.
const readmeMd = () => import("../flutter_app/README.md?raw").then((m) => m.default);
const pubspecYaml = () => import("../flutter_app/pubspec.yaml?raw").then((m) => m.default);
const mainDart = () => import("../flutter_app/lib/main.dart?raw").then((m) => m.default);
const studioThemeDart = () =>
  import("../flutter_app/lib/theme/studio_theme.dart?raw").then((m) => m.default);
const soundAssetDart = () =>
  import("../flutter_app/lib/models/sound_asset.dart?raw").then((m) => m.default);
const captureBackendDart = () =>
  import("../flutter_app/lib/capture/audio_capture_backend.dart?raw").then((m) => m.default);
const soundEngineSynthDart = () =>
  import("../flutter_app/lib/dsp/sound_engine_synth.dart?raw").then((m) => m.default);
const dspAnalyzerDart = () =>
  import("../flutter_app/lib/dsp/dsp_analyzer.dart?raw").then((m) => m.default);
const studioIpcDart = () =>
  import("../flutter_app/lib/windows/studio_ipc.dart?raw").then((m) => m.default);
const hudWindowDart = () =>
  import("../flutter_app/lib/windows/hud_window.dart?raw").then((m) => m.default);
const playlistWindowDart = () =>
  import("../flutter_app/lib/windows/playlist_window.dart?raw").then((m) => m.default);
const reviewWindowDart = () =>
  import("../flutter_app/lib/windows/review_window.dart?raw").then((m) => m.default);
const eqWindowDart = () =>
  import("../flutter_app/lib/windows/eq_window.dart?raw").then((m) => m.default);
const splitImportButtonDart = () =>
  import("../flutter_app/lib/widgets/split_import_button.dart?raw").then((m) => m.default);
const waveformPitchCanvasDart = () =>
  import("../flutter_app/lib/widgets/waveform_pitch_canvas.dart?raw").then((m) => m.default);
const trackEqualizerPanelDart = () =>
  import("../flutter_app/lib/widgets/track_equalizer_panel.dart?raw").then((m) => m.default);
const wavetablePanelDart = () =>
  import("../flutter_app/lib/widgets/wavetable_panel.dart?raw").then((m) => m.default);
const cargoToml = () => import("../flutter_app/rust/Cargo.toml?raw").then((m) => m.default);
const rustLibRs = () => import("../flutter_app/rust/src/lib.rs?raw").then((m) => m.default);
const rustWasapiRs = () =>
  import("../flutter_app/rust/src/wasapi_capture.rs?raw").then((m) => m.default);
const rustDspRs = () =>
  import("../flutter_app/rust/src/dsp_analyzer.rs?raw").then((m) => m.default);

export interface FlutterProjectFile {
  path: string;
  language: "dart" | "rust" | "yaml" | "toml" | "markdown";
  summary: string;
  /** Fetches the file's source on demand so it stays out of the main bundle. */
  load: () => Promise<string>;
}

export const FLUTTER_PROJECT_FILES: readonly FlutterProjectFile[] = [
  {
    path: "flutter_app/README.md",
    language: "markdown",
    summary: "Winamp multi-window orchestration, REPET+HPSS DSP & Windows 11 build guide",
    load: readmeMd,
  },
  {
    path: "flutter_app/pubspec.yaml",
    language: "yaml",
    summary: "window_manager, desktop_multi_window, flutter_rust_bridge, flutter_soloud",
    load: pubspecYaml,
  },
  {
    path: "flutter_app/lib/main.dart",
    language: "dart",
    summary: "Multi-window router launching Capture HUD, Playlist, DSP Studio & EQ Rack",
    load: mainDart,
  },
  {
    path: "flutter_app/lib/theme/studio_theme.dart",
    language: "dart",
    summary: "Web-matched dark obsidian/cyan design tokens, WinampDeckHeader & dock toggles",
    load: studioThemeDart,
  },
  {
    path: "flutter_app/lib/windows/studio_ipc.dart",
    language: "dart",
    summary: "Cross-window Winamp dock geometry, IPC contracts & fast temp-PCM bridge",
    load: studioIpcDart,
  },
  {
    path: "flutter_app/lib/windows/hud_window.dart",
    language: "dart",
    summary: "Always-on-top Master Capture HUD Deck with [PL]/[DSP]/[EQ] window toggles",
    load: hudWindowDart,
  },
  {
    path: "flutter_app/lib/windows/playlist_window.dart",
    language: "dart",
    summary: "Docked Playlist (Loaded Cues) with Silence Split Sensitivity & Play/Pause/Stop cards",
    load: playlistWindowDart,
  },
  {
    path: "flutter_app/lib/windows/review_window.dart",
    language: "dart",
    summary: "DSP Studio window with A/B SoLoud playback, REPET+HPSS untangling, FPS lock & export",
    load: reviewWindowDart,
  },
  {
    path: "flutter_app/lib/windows/eq_window.dart",
    language: "dart",
    summary: "Pop-out Winamp Equalizer & Harmonic Wavetable Rack window",
    load: eqWindowDart,
  },
  {
    path: "flutter_app/lib/widgets/split_import_button.dart",
    language: "dart",
    summary: "Reusable split-button widget supporting JSON (default) and WAV imports",
    load: splitImportButtonDart,
  },
  {
    path: "flutter_app/lib/widgets/waveform_pitch_canvas.dart",
    language: "dart",
    summary: "CustomPaint waveform + log pitch canvas with selectable tracks & range slicing",
    load: waveformPitchCanvasDart,
  },
  {
    path: "flutter_app/lib/widgets/track_equalizer_panel.dart",
    language: "dart",
    summary: "Track frequency chips, bandpass EQ, isolation solo, transpose & line smoothing",
    load: trackEqualizerPanelDart,
  },
  {
    path: "flutter_app/lib/widgets/wavetable_panel.dart",
    language: "dart",
    summary: "32-step staircase waveform & H1-H16 harmonic spectrum comparison panel",
    load: wavetablePanelDart,
  },
  {
    path: "flutter_app/lib/capture/audio_capture_backend.dart",
    language: "dart",
    summary: "Platform-agnostic AudioCaptureBackend + Windows/macOS/Linux/WAV backends",
    load: captureBackendDart,
  },
  {
    path: "flutter_app/lib/models/sound_asset.dart",
    language: "dart",
    summary: "SoundAsset v1 Dart classes, fromJson, kBuiltinWaves, and JSON Schema validator",
    load: soundAssetDart,
  },
  {
    path: "flutter_app/lib/dsp/sound_engine_synth.dart",
    language: "dart",
    summary: "64-harmonic Fourier synth, H1-H16 analyzer, bandpass EQ & 16-bit PCM WAV writer",
    load: soundEngineSynthDart,
  },
  {
    path: "flutter_app/lib/dsp/dsp_analyzer.dart",
    language: "dart",
    summary: "Pure-Dart FFT, REPET+HPSS disentanglement, multi-f0 tracking & wavetable extraction",
    load: dspAnalyzerDart,
  },
  {
    path: "flutter_app/rust/Cargo.toml",
    language: "toml",
    summary: "Rust FFI crate dependencies (wasapi, rustfft, hound, vorbis_rs)",
    load: cargoToml,
  },
  {
    path: "flutter_app/rust/src/wasapi_capture.rs",
    language: "rust",
    summary: "Windows 11 WASAPI eRender loopback + eCapture mic with silence-gap zero padding",
    load: rustWasapiRs,
  },
  {
    path: "flutter_app/rust/src/dsp_analyzer.rs",
    language: "rust",
    summary: "Off-thread rustfft STFT/WOLA, REPET background extraction, HPSS & RDP simplification",
    load: rustDspRs,
  },
  {
    path: "flutter_app/rust/src/lib.rs",
    language: "rust",
    summary: "FRB FFI entrypoints for WASAPI capture, REPET+HPSS separation & WAV/OGG export",
    load: rustLibRs,
  },
];

const contentCache = new Map<string, Promise<string>>();

/** Loads (and caches) the source text of one project file. */
export function loadFlutterFileContent(file: FlutterProjectFile): Promise<string> {
  let pending = contentCache.get(file.path);
  if (!pending) {
    pending = file.load();
    pending.catch(() => contentCache.delete(file.path));
    contentCache.set(file.path, pending);
  }
  return pending;
}
