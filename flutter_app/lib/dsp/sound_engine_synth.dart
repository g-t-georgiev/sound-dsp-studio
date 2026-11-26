import 'dart:math' as math;
import 'dart:typed_data';
import '../models/sound_asset.dart';

/// Offline SoundEngine-accurate PCM synthesizer in Dart:
/// - 32-step 4-bit wavetable -> 64-harmonic staircase Fourier series
/// - Piecewise-linear frequency ramps + 10ms click-free release
/// - Continuous LFO modulation (triangle, sawtooth_up, sawtooth_down, sine, square)
class SoundEngineOfflineSynth {
  static const int harmonics = 64;

  /// Computes normalized single-cycle waveform from the 64-harmonic Fourier series
  /// matching SoundEngine.wave() in src/audio/SoundEngine.ts.
  static Float32List buildFourierCycleTable(
    List<int> waveTable4Bit, {
    int tableLen = 2048,
  }) {
    final n = waveTable4Bit.length;
    final real = Float64List(harmonics + 1);
    final imag = Float64List(harmonics + 1);

    for (var k = 1; k <= harmonics; k++) {
      final w = 2.0 * math.pi * k;
      for (var i = 0; i < n; i++) {
        final v = (waveTable4Bit[i].clamp(0, 15) - 7.5) / 7.5;
        final t0 = i / n;
        final t1 = (i + 1) / n;
        real[k] += (2.0 * v * (math.sin(w * t1) - math.sin(w * t0))) / w;
        imag[k] += (2.0 * v * (math.cos(w * t0) - math.cos(w * t1))) / w;
      }
    }

    final cycle = Float32List(tableLen);
    double maxAbs = 0.0;
    for (var s = 0; s < tableLen; s++) {
      final phase = (s / tableLen) * 2.0 * math.pi;
      double acc = 0.0;
      for (var k = 1; k <= harmonics; k++) {
        acc += real[k] * math.cos(k * phase) + imag[k] * math.sin(k * phase);
      }
      cycle[s] = acc;
      if (acc.abs() > maxAbs) maxAbs = acc.abs();
    }
    if (maxAbs > 1.0) {
      for (var s = 0; s < tableLen; s++) {
        cycle[s] /= maxAbs;
      }
    }
    return cycle;
  }

  /// Computes normalized single-cycle waveform directly from full-precision Fourier real/imag arrays.
  static Float32List buildHarmonicCycleTable(
    HarmonicWaveSpec spec, {
    int tableLen = 2048,
  }) {
    final n = math.min(spec.real.length, spec.imag.length);
    final cycle = Float32List(tableLen);
    double maxAbs = 0.0;
    for (var s = 0; s < tableLen; s++) {
      final phase = (s / tableLen) * 2.0 * math.pi;
      double acc = 0.0;
      for (var k = 1; k < n; k++) {
        acc += spec.real[k] * math.cos(k * phase) + spec.imag[k] * math.sin(k * phase);
      }
      cycle[s] = acc;
      if (acc.abs() > maxAbs) maxAbs = acc.abs();
    }
    if (maxAbs > 1e-9) {
      for (var s = 0; s < tableLen; s++) {
        cycle[s] /= maxAbs;
      }
    }
    return cycle;
  }

  /// Computes H1..Hn harmonic magnitudes for a 32-step 4-bit staircase wavetable.
  static List<double> computeWaveHarmonicMags(
    List<int> waveTable4Bit, {
    int count = 16,
  }) {
    final n = waveTable4Bit.length;
    final mags = List<double>.filled(count, 0.0);
    for (var k = 1; k <= count; k++) {
      final w = 2.0 * math.pi * k;
      double re = 0.0;
      double im = 0.0;
      for (var i = 0; i < n; i++) {
        final v = (waveTable4Bit[i].clamp(0, 15) - 7.5) / 7.5;
        final t0 = i / n;
        final t1 = (i + 1) / n;
        re += (2.0 * v * (math.sin(w * t1) - math.sin(w * t0))) / w;
        im += (2.0 * v * (math.cos(w * t0) - math.cos(w * t1))) / w;
      }
      mags[k - 1] = math.sqrt(re * re + im * im);
    }
    return mags;
  }

  /// Applies biquad highpass + lowpass + gain EQ matching Web Audio raw track isolation.
  static Float32List applyBandpassEq(
    Float32List samples,
    int sampleRate, {
    required double loHz,
    required double hiHz,
    double gainDb = 0.0,
  }) {
    final out = Float32List.fromList(samples);
    if (out.isEmpty) return out;
    final safeLo = loHz.clamp(20.0, sampleRate * 0.42);
    final safeHi = hiHz.clamp(safeLo + 30.0, sampleRate * 0.45);
    const q = 1.2;

    // 2nd-order Highpass at safeLo
    final wHp = 2.0 * math.pi * safeLo / sampleRate;
    final aHp = math.sin(wHp) / (2.0 * q);
    final cHp = math.cos(wHp);
    final hpB0 = (1.0 + cHp) / 2.0;
    final hpB1 = -(1.0 + cHp);
    final hpB2 = (1.0 + cHp) / 2.0;
    final hpA0 = 1.0 + aHp;
    final hpA1 = -2.0 * cHp;
    final hpA2 = 1.0 - aHp;

    double hx1 = 0, hx2 = 0, hy1 = 0, hy2 = 0;
    for (var i = 0; i < out.length; i++) {
      final x = out[i];
      final y = (hpB0 * x + hpB1 * hx1 + hpB2 * hx2 - hpA1 * hy1 - hpA2 * hy2) /
          hpA0;
      hx2 = hx1;
      hx1 = x;
      hy2 = hy1;
      hy1 = y;
      out[i] = y;
    }

    // 2nd-order Lowpass at safeHi
    final wLp = 2.0 * math.pi * safeHi / sampleRate;
    final aLp = math.sin(wLp) / (2.0 * q);
    final cLp = math.cos(wLp);
    final lpB0 = (1.0 - cLp) / 2.0;
    final lpB1 = 1.0 - cLp;
    final lpB2 = (1.0 - cLp) / 2.0;
    final lpA0 = 1.0 + aLp;
    final lpA1 = -2.0 * cLp;
    final lpA2 = 1.0 - aLp;
    final linearGain = math.pow(10.0, gainDb / 20.0).toDouble();

    double lx1 = 0, lx2 = 0, ly1 = 0, ly2 = 0;
    for (var i = 0; i < out.length; i++) {
      final x = out[i];
      final y = (lpB0 * x + lpB1 * lx1 + lpB2 * lx2 - lpA1 * ly1 - lpA2 * ly2) /
          lpA0;
      lx2 = lx1;
      lx1 = x;
      ly2 = ly1;
      ly1 = y;
      out[i] = (y * linearGain).clamp(-1.0, 1.0);
    }
    return out;
  }

  static Float32List renderAsset(
    SoundAsset asset, {
    int sampleRate = 48000,
    double? targetFps,
    int loopCycles = 3,
  }) {
    final waveCache = <String, Float32List>{};
    Float32List resolveCycle(String waveRef) {
      return waveCache.putIfAbsent(waveRef, () {
        final harmonicSpec = asset.harmonicWaves?[waveRef];
        if (harmonicSpec != null) {
          return buildHarmonicCycleTable(harmonicSpec);
        }
        final table = asset.customWaves?[waveRef] ??
            kBuiltinWaves[waveRef] ??
            kBuiltinWaves['soft']!;
        return buildFourierCycleTable(table);
      });
    }

    if (asset is SoundSequenceAsset) {
      final totalSamples =
          math.max(1, (asset.durationSec * sampleRate).ceil());
      final out = Float32List(totalSamples);
      final fps = asset.timing?.fpsBasis ?? kSimFps;

      for (final track in asset.tracks) {
        final isNoise = track.kind == 'noise';
        for (final evt in track.events) {
          if (evt.sweep.isEmpty) continue;
          final delay = evt.resolveDelaySec(fps);
          final endOffset = evt.sweep.last.offsetSec;
          final rel = (evt.releaseSec ?? 0.01).clamp(0.0, endOffset);
          final lvl = (evt.level ?? track.level).clamp(0.0, 1.0);
          final cycle = isNoise ? null : resolveCycle(evt.wave ?? track.wave);

          final startSample = (delay * sampleRate).round();
          final endSample = ((delay + endOffset) * sampleRate).round();
          double phase = 0.0;
          var seed = 0x517cc1b7;
          final fc = (track.noise?.centerHz ?? evt.sweep.first.hz).clamp(80.0, sampleRate * 0.42);
          final q = (track.noise?.q ?? 1.1).clamp(0.4, 12.0);
          final w0 = 2.0 * math.pi * fc / sampleRate;
          final alpha = math.sin(w0) / (2.0 * q);
          final b0 = alpha / (1.0 + alpha);
          final b2 = -alpha / (1.0 + alpha);
          final a1 = (-2.0 * math.cos(w0)) / (1.0 + alpha);
          final a2 = (1.0 - alpha) / (1.0 + alpha);
          final expectedBpRms = math.sqrt((math.pi * fc) / (3.0 * q * sampleRate));
          final noiseMakeup = (0.707 / math.max(0.08, expectedBpRms)).clamp(1.0, 3.2);
          double x1 = 0.0, x2 = 0.0, y1 = 0.0, y2 = 0.0;

          for (var s = startSample; s < endSample && s < out.length; s++) {
            if (s < 0) continue;
            final t = (s - startSample) / sampleRate;
            final relGain = t > endOffset - rel && rel > 1e-6
                ? ((endOffset - t) / rel).clamp(0.0, 1.0)
                : 1.0;
            final envGain = evt.envelope != null && evt.envelope!.isNotEmpty
                ? _sampleEnvelopeGain(evt.envelope!, t) * relGain
                : relGain;
            if (isNoise) {
              seed = (seed * 1664525 + 1013904223) & 0xffffffff;
              final x0 = ((seed / 0xffffffff) * 2.0 - 1.0) * noiseMakeup;
              final y0 = b0 * x0 + b2 * x2 - a1 * y1 - a2 * y2;
              x2 = x1;
              x1 = x0;
              y2 = y1;
              y1 = y0;
              out[s] += y0 * lvl * envGain;
            } else {
              final hz = _sampleSweepHz(evt.sweep, t);
              final idx = (phase * cycle!.length).floor() % cycle.length;
              out[s] += cycle[idx] * lvl * envGain;
              phase = (phase + hz / sampleRate) % 1.0;
            }
          }
        }
      }
      return out;
    }

    final loop = asset as SoundLoopAsset;
    final timing = loop.resolveLoopTiming(targetFps: targetFps);
    final totalSec = timing.periodSec * loopCycles;
    final totalSamples = math.max(1, (totalSec * sampleRate).ceil());
    final out = Float32List(totalSamples);
    final cycle = resolveCycle(loop.wave);

    if (loop.loopMode == 'lfo' && loop.lfo != null) {
      final lfo = loop.lfo!;
      final center = (lfo.loHz + lfo.hiHz) * 0.5;
      final depth = (lfo.hiHz - lfo.loHz) * 0.5;
      double oscPhase = 0.0;
      for (var s = 0; s < totalSamples; s++) {
        final t = s / sampleRate;
        final lfoPhase = (t * timing.rateHz) % 1.0;
        final mod = _sampleLfo(lfo.shape, lfoPhase);
        final hz = (center + depth * mod).clamp(20.0, 20000.0);
        final idx = (oscPhase * cycle.length).floor() % cycle.length;
        out[s] = cycle[idx] * loop.level;
        oscPhase = (oscPhase + hz / sampleRate) % 1.0;
      }
      return out;
    }

    return out;
  }

  static double _sampleEnvelopeGain(List<SweepPoint> env, double t) {
    if (t <= env.first.offsetSec) return env.first.hz;
    for (var i = 1; i < env.length; i++) {
      final prev = env[i - 1];
      final curr = env[i];
      if (t <= curr.offsetSec) {
        final span = curr.offsetSec - prev.offsetSec;
        if (span <= 1e-9) return curr.hz;
        final alpha = (t - prev.offsetSec) / span;
        return (prev.hz + (curr.hz - prev.hz) * alpha).clamp(0.0, 1.5);
      }
    }
    return env.last.hz.clamp(0.0, 1.5);
  }

  static double _sampleSweepHz(List<SweepPoint> sweep, double t) {
    if (t <= sweep.first.offsetSec) return sweep.first.hz;
    for (var i = 1; i < sweep.length; i++) {
      final prev = sweep[i - 1];
      final curr = sweep[i];
      if (t <= curr.offsetSec) {
        final span = curr.offsetSec - prev.offsetSec;
        if (span <= 1e-9) return curr.hz;
        final alpha = (t - prev.offsetSec) / span;
        return prev.hz + (curr.hz - prev.hz) * alpha;
      }
    }
    return sweep.last.hz;
  }

  static double _sampleLfo(LfoShape shape, double phase) {
    switch (shape) {
      case LfoShape.sine:
        return math.sin(phase * 2.0 * math.pi);
      case LfoShape.triangle:
        return phase < 0.25
            ? phase * 4.0
            : phase < 0.75
                ? 2.0 - phase * 4.0
                : phase * 4.0 - 4.0;
      case LfoShape.sawtoothUp:
        return phase * 2.0 - 1.0;
      case LfoShape.sawtoothDown:
        return 1.0 - phase * 2.0;
      case LfoShape.square:
        return phase < 0.5 ? 1.0 : -1.0;
    }
  }

  /// Encodes mono Float32 samples into 16-bit PCM RIFF/WAVE bytes.
  static Uint8List encodeWav16BitPcm(Float32List samples, int sampleRate) {
    final dataBytes = samples.length * 2;
    final buffer = Uint8List(44 + dataBytes);
    final view = ByteData.sublistView(buffer);

    buffer.setRange(0, 4, 'RIFF'.codeUnits);
    view.setUint32(4, 36 + dataBytes, Endian.little);
    buffer.setRange(8, 12, 'WAVE'.codeUnits);
    buffer.setRange(12, 16, 'fmt '.codeUnits);
    view.setUint32(16, 16, Endian.little);
    view.setUint16(20, 1, Endian.little);
    view.setUint16(22, 1, Endian.little);
    view.setUint32(24, sampleRate, Endian.little);
    view.setUint32(28, sampleRate * 2, Endian.little);
    view.setUint16(32, 2, Endian.little);
    view.setUint16(34, 16, Endian.little);
    buffer.setRange(36, 40, 'data'.codeUnits);
    view.setUint32(40, dataBytes, Endian.little);

    var offset = 44;
    for (var i = 0; i < samples.length; i++) {
      final clamped = samples[i].clamp(-1.0, 1.0);
      final intVal = (clamped < 0 ? clamped * 32768.0 : clamped * 32767.0).round();
      view.setInt16(offset, intVal, Endian.little);
      offset += 2;
    }
    return buffer;
  }
}
