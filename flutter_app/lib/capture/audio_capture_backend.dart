import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import '../src/rust/api/studio.dart' as rust;

enum CaptureInputSource {
  systemLoopback,
  microphone,
}

enum CaptureState {
  idle,
  recording,
  paused,
  stopping,
}

class CapturedAudioBuffer {
  final Float32List monoSamples;
  final int sampleRate;
  final CaptureInputSource? source;
  final String sourceLabel;

  const CapturedAudioBuffer({
    required this.monoSamples,
    required this.sampleRate,
    this.source,
    required this.sourceLabel,
  });

  double get durationSec => monoSamples.length / sampleRate;
}

/// Platform-agnostic capture backend contract.
/// Windows 11 implements via Rust WASAPI eRender loopback + eCapture mic;
/// macOS (ScreenCaptureKit/CoreAudio) and Linux (PipeWire/PulseAudio) implement
/// the same interface cleanly.
abstract class AudioCaptureBackend {
  String get backendName;
  bool get supportsSystemLoopback;
  bool get supportsMicrophone;

  Stream<double> get meterDbfsStream;
  Stream<CaptureState> get stateStream;

  Future<void> startCapture(CaptureInputSource source);
  Future<void> pauseCapture();
  Future<void> resumeCapture();
  Future<CapturedAudioBuffer> stopCapture();

  Future<CapturedAudioBuffer> importWavFile(String filePath);
  Future<void> dispose();
}

/// Cross-platform WAV PCM reader (supports 8/16/24/32-bit int and 32-bit float).
Future<CapturedAudioBuffer> decodeWavFileToMono(String filePath) async {
  final bytes = await File(filePath).readAsBytes();
  final data = ByteData.sublistView(bytes);
  if (bytes.length < 44) {
    throw const FormatException('Invalid WAV file: header too short');
  }

  int offset = 12;
  int audioFormat = 1;
  int channels = 1;
  int sampleRate = 48000;
  int bitDepth = 16;
  int dataOffset = -1;
  int dataSize = 0;

  while (offset + 8 <= bytes.length) {
    final chunkId = String.fromCharCodes(bytes.sublist(offset, offset + 4));
    final chunkSize = data.getUint32(offset + 4, Endian.little);
    final bodyOffset = offset + 8;

    if (chunkId == 'fmt ') {
      audioFormat = data.getUint16(bodyOffset, Endian.little);
      channels = data.getUint16(bodyOffset + 2, Endian.little);
      sampleRate = data.getUint32(bodyOffset + 4, Endian.little);
      bitDepth = data.getUint16(bodyOffset + 14, Endian.little);
      if (audioFormat == 0xFFFE && chunkSize >= 40) {
        audioFormat = data.getUint16(bodyOffset + 24, Endian.little);
      }
    } else if (chunkId == 'data') {
      dataOffset = bodyOffset;
      dataSize = chunkSize.clamp(0, bytes.length - bodyOffset);
      break;
    }
    offset = bodyOffset + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || (audioFormat != 1 && audioFormat != 3)) {
    throw const FormatException('Unsupported WAV PCM encoding');
  }

  final bytesPerSample = bitDepth ~/ 8;
  final frameCount = dataSize ~/ (bytesPerSample * channels);
  final mono = Float32List(frameCount);

  for (var i = 0; i < frameCount; i++) {
    double sum = 0.0;
    for (var ch = 0; ch < channels; ch++) {
      final pos = dataOffset + (i * channels + ch) * bytesPerSample;
      double v = 0.0;
      if (audioFormat == 3 && bitDepth == 32) {
        v = data.getFloat32(pos, Endian.little);
      } else if (bitDepth == 16) {
        v = data.getInt16(pos, Endian.little) / 32768.0;
      } else if (bitDepth == 24) {
        int raw = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16);
        if ((raw & 0x800000) != 0) raw |= ~0xFFFFFF;
        v = raw / 8388608.0;
      } else if (bitDepth == 32) {
        v = data.getInt32(pos, Endian.little) / 2147483648.0;
      } else if (bitDepth == 8) {
        v = (bytes[pos] - 128) / 128.0;
      }
      sum += v;
    }
    mono[i] = sum / channels;
  }

  return CapturedAudioBuffer(
    monoSamples: mono,
    sampleRate: sampleRate,
    source: null,
    sourceLabel: filePath.split(Platform.pathSeparator).last,
  );
}

/// Windows 11 native backend backed by Rust flutter_rust_bridge WASAPI engine.
class WindowsWasapiBackend implements AudioCaptureBackend {
  @override
  String get backendName => 'Windows 11 WASAPI (Rust FRB)';
  @override
  bool get supportsSystemLoopback => true;
  @override
  bool get supportsMicrophone => true;

  final _meterController = StreamController<double>.broadcast();
  final _stateController = StreamController<CaptureState>.broadcast();
  Timer? _meterPollTimer;
  CaptureInputSource _activeSource = CaptureInputSource.systemLoopback;

  @override
  Stream<double> get meterDbfsStream => _meterController.stream;
  @override
  Stream<CaptureState> get stateStream => _stateController.stream;

  @override
  Future<void> startCapture(CaptureInputSource source) async {
    _activeSource = source;
    await rust.startWasapiCapture(
      loopback: source == CaptureInputSource.systemLoopback,
    );
    _stateController.add(CaptureState.recording);
    _meterPollTimer?.cancel();
    _meterPollTimer = Timer.periodic(const Duration(milliseconds: 33), (_) async {
      // Polls the atomic peak dBFS written by the Rust capture thread.
      final level = await rust.pollCaptureLevelDbfs();
      if (!_meterController.isClosed) _meterController.add(level);
    });
  }

  @override
  Future<void> pauseCapture() async {
    await rust.setCapturePaused(paused: true);
    _stateController.add(CaptureState.paused);
  }

  @override
  Future<void> resumeCapture() async {
    await rust.setCapturePaused(paused: false);
    _stateController.add(CaptureState.recording);
  }

  @override
  Future<CapturedAudioBuffer> stopCapture() async {
    _meterPollTimer?.cancel();
    _stateController.add(CaptureState.stopping);
    try {
      final pcm = await rust.stopWasapiCapture();
      return CapturedAudioBuffer(
        monoSamples: pcm.samples,
        sampleRate: pcm.sampleRate,
        source: _activeSource,
        sourceLabel: _activeSource == CaptureInputSource.systemLoopback
            ? 'WASAPI Loopback (${pcm.sampleRate ~/ 1000} kHz)'
            : 'WASAPI Microphone (${pcm.sampleRate ~/ 1000} kHz)',
      );
    } finally {
      _stateController.add(CaptureState.idle);
    }
  }

  @override
  Future<CapturedAudioBuffer> importWavFile(String filePath) =>
      decodeWavFileToMono(filePath);

  @override
  Future<void> dispose() async {
    _meterPollTimer?.cancel();
    await _meterController.close();
    await _stateController.close();
  }
}

/// Future macOS backend stub (ScreenCaptureKit audio + CoreAudio input).
class MacOsCoreAudioBackend implements AudioCaptureBackend {
  @override
  String get backendName => 'macOS ScreenCaptureKit / CoreAudio';
  @override
  bool get supportsSystemLoopback => true;
  @override
  bool get supportsMicrophone => true;

  final _meterController = StreamController<double>.broadcast();
  final _stateController = StreamController<CaptureState>.broadcast();

  @override
  Stream<double> get meterDbfsStream => _meterController.stream;
  @override
  Stream<CaptureState> get stateStream => _stateController.stream;

  @override
  Future<void> startCapture(CaptureInputSource source) async =>
      throw UnimplementedError('ScreenCaptureKit plugin hook pending macOS build.');

  @override
  Future<void> pauseCapture() async => _stateController.add(CaptureState.paused);

  @override
  Future<void> resumeCapture() async =>
      _stateController.add(CaptureState.recording);

  @override
  Future<CapturedAudioBuffer> stopCapture() async =>
      throw UnimplementedError('ScreenCaptureKit plugin hook pending macOS build.');

  @override
  Future<CapturedAudioBuffer> importWavFile(String filePath) =>
      decodeWavFileToMono(filePath);

  @override
  Future<void> dispose() async {
    await _meterController.close();
    await _stateController.close();
  }
}

/// Future Linux backend stub (PipeWire / PulseAudio monitor source).
class LinuxPipeWireBackend implements AudioCaptureBackend {
  @override
  String get backendName => 'Linux PipeWire / PulseAudio';
  @override
  bool get supportsSystemLoopback => true;
  @override
  bool get supportsMicrophone => true;

  final _meterController = StreamController<double>.broadcast();
  final _stateController = StreamController<CaptureState>.broadcast();

  @override
  Stream<double> get meterDbfsStream => _meterController.stream;
  @override
  Stream<CaptureState> get stateStream => _stateController.stream;

  @override
  Future<void> startCapture(CaptureInputSource source) async =>
      throw UnimplementedError('PipeWire monitor hook pending Linux build.');

  @override
  Future<void> pauseCapture() async => _stateController.add(CaptureState.paused);

  @override
  Future<void> resumeCapture() async =>
      _stateController.add(CaptureState.recording);

  @override
  Future<CapturedAudioBuffer> stopCapture() async =>
      throw UnimplementedError('PipeWire monitor hook pending Linux build.');

  @override
  Future<CapturedAudioBuffer> importWavFile(String filePath) =>
      decodeWavFileToMono(filePath);

  @override
  Future<void> dispose() async {
    await _meterController.close();
    await _stateController.close();
  }
}

class CaptureBackendFactory {
  static AudioCaptureBackend createForCurrentPlatform() {
    if (Platform.isWindows) return WindowsWasapiBackend();
    if (Platform.isMacOS) return MacOsCoreAudioBackend();
    if (Platform.isLinux) return LinuxPipeWireBackend();
    return WindowsWasapiBackend();
  }
}
