import 'dart:math' as math;
import 'dart:typed_data';
import '../models/sound_asset.dart';
import 'sound_engine_synth.dart';

class SegmentationOptions {
  final double silenceThresholdDbfs;
  final int minSilenceGapMs;
  final int minSegmentMs;
  final bool adaptiveGate;

  const SegmentationOptions({
    this.silenceThresholdDbfs = -44.0,
    this.minSilenceGapMs = 85,
    this.minSegmentMs = 45,
    this.adaptiveGate = true,
  });
}

enum TimingMode { variable, fixed }

class TimingConfig {
  final TimingMode mode;
  final double fpsBasis;
  final bool snapToFrame;

  const TimingConfig({
    this.mode = TimingMode.fixed,
    this.fpsBasis = kArcadeRefreshHz,
    this.snapToFrame = true,
  });

  TimingConfig copyWith({
    TimingMode? mode,
    double? fpsBasis,
    bool? snapToFrame,
  }) =>
      TimingConfig(
        mode: mode ?? this.mode,
        fpsBasis: fpsBasis ?? this.fpsBasis,
        snapToFrame: snapToFrame ?? this.snapToFrame,
      );
}

class WavetableMatchResult {
  final String bestWave;
  final Map<String, double> similarities;
  final List<int> extractedTable32;
  final HarmonicWaveSpec? extractedHarmonicSpec;
  final List<double> capturedHarmonics16;
  final bool useCustomWave;
  final double customWaveThreshold;

  const WavetableMatchResult({
    required this.bestWave,
    required this.similarities,
    required this.extractedTable32,
    this.extractedHarmonicSpec,
    required this.capturedHarmonics16,
    required this.useCustomWave,
    this.customWaveThreshold = 0.972,
  });
}

class NoiseSpan {
  final double startSec;
  final double endSec;
  final double flatness;
  final double? centerHz;

  const NoiseSpan({
    required this.startSec,
    required this.endSec,
    required this.flatness,
    this.centerHz,
  });
}

class F0Candidate {
  final double hz;
  final double strength;

  const F0Candidate(this.hz, this.strength);
}

class PitchFrame {
  final double timeSec;
  final double rms;
  final double fastRms;
  final double flatness;
  final bool isNoise;
  final List<F0Candidate> f0s;

  const PitchFrame({
    required this.timeSec,
    required this.rms,
    required this.fastRms,
    required this.flatness,
    required this.isNoise,
    required this.f0s,
  });
}

class QuantizationMetrics {
  final double fpsBasis;
  final bool lockToFps;
  final bool snapToFrame;
  final int framesCount;
  final double snappedSec;
  final double rawSec;
  final double residualMs;
  final double residualPercent;

  const QuantizationMetrics({
    required this.fpsBasis,
    required this.lockToFps,
    required this.snapToFrame,
    required this.framesCount,
    required this.snappedSec,
    required this.rawSec,
    required this.residualMs,
    required this.residualPercent,
  });
}

enum SegmentOrigin {
  recording('recording'),
  wavImport('wav_import'),
  jsonImport('json_import');

  final String wireLabel;
  const SegmentOrigin(this.wireLabel);
}

class AnalyzedSegment {
  final String id;
  final String label;
  final SegmentOrigin origin;
  final bool exported;
  final bool defaultLoop;
  final Float32List samples;
  final int sampleRate;
  final double startSec;
  final double endSec;
  final double durationSec;
  final double silenceBeforeMs;
  final double peakDbfs;
  final double rmsDbfs;
  final bool isBroadbandNoise;
  final double noiseRatio;
  final double meanFlatness;
  final List<NoiseSpan> noiseSpans;
  final List<PitchFrame> pitchFrames;
  final WavetableMatchResult wavetable;
  final String detectedClassification; // lfo_loop | pattern_loop | sequence | noise
  final QuantizationMetrics quantization;
  final SoundAsset asset;

  const AnalyzedSegment({
    required this.id,
    required this.label,
    required this.origin,
    required this.exported,
    required this.defaultLoop,
    required this.samples,
    required this.sampleRate,
    required this.startSec,
    required this.endSec,
    required this.durationSec,
    required this.silenceBeforeMs,
    required this.peakDbfs,
    required this.rmsDbfs,
    required this.isBroadbandNoise,
    required this.noiseRatio,
    required this.meanFlatness,
    required this.noiseSpans,
    required this.pitchFrames,
    required this.wavetable,
    required this.detectedClassification,
    required this.quantization,
    required this.asset,
  });

  AnalyzedSegment copyWith({
    String? id,
    String? label,
    bool? exported,
    bool? defaultLoop,
    QuantizationMetrics? quantization,
    SoundAsset? asset,
  }) =>
      AnalyzedSegment(
        id: id ?? this.id,
        label: label ?? this.label,
        origin: origin,
        exported: exported ?? this.exported,
        defaultLoop: defaultLoop ?? this.defaultLoop,
        samples: samples,
        sampleRate: sampleRate,
        startSec: startSec,
        endSec: endSec,
        durationSec: durationSec,
        silenceBeforeMs: silenceBeforeMs,
        peakDbfs: peakDbfs,
        rmsDbfs: rmsDbfs,
        isBroadbandNoise: isBroadbandNoise,
        noiseRatio: noiseRatio,
        meanFlatness: meanFlatness,
        noiseSpans: noiseSpans,
        pitchFrames: pitchFrames,
        wavetable: wavetable,
        detectedClassification: detectedClassification,
        quantization: quantization ?? this.quantization,
        asset: asset ?? this.asset,
      );
}

class _StftData {
  final int fftSize;
  final int hopSize;
  final int nBins;
  final int nFrames;
  final int sampleLen;
  final Float32List real;
  final Float32List imag;
  final Float32List mag;

  const _StftData({
    required this.fftSize,
    required this.hopSize,
    required this.nBins,
    required this.nFrames,
    required this.sampleLen,
    required this.real,
    required this.imag,
    required this.mag,
  });
}

class DspAnalyzer {
  static String getCustomWaveKey(String segmentId) {
    final clean = segmentId
        .replaceFirst(RegExp(r'^captured-sound-'), '')
        .replaceAll(RegExp(r'[^a-zA-Z0-9-]+'), '');
    return 'captured-wave-${clean.isEmpty ? '1' : clean}';
  }

  static double _ampToDbfs(double amp) {
    if (amp <= 1e-7) return -140.0;
    return 20.0 * math.log(amp) / math.ln10;
  }

  static double _round4(double v) => (v * 10000.0).roundToDouble() / 10000.0;

  /// RMS of consecutive [blockSize]-sample blocks.
  static Float64List _blockRmsEnvelope(Float32List samples, int blockSize) {
    final env = Float64List((samples.length + blockSize - 1) ~/ blockSize);
    for (var k = 0; k < env.length; k++) {
      final begin = k * blockSize;
      final end = math.min(samples.length, begin + blockSize);
      var sq = 0.0;
      for (var i = begin; i < end; i++) {
        sq += samples[i] * samples[i];
      }
      env[k] = math.sqrt(sq / math.max(1, end - begin));
    }
    return env;
  }

  /// Envelope block length (2 ms) used to find the gaps between notes.
  static int _envelopeBlockSize(int sampleRate) => math.max(32, (sampleRate * 0.002).round());

  /// Notes are separated by 8 ms or more below a tenth of their level. Beating chord voices
  /// dip lower than that too, but only for a millisecond or two.
  static const double _noteGapSec = 0.008;
  static const double _noteGapLevel = 0.1;

  static Float32List _hannWindow(int n) {
    final w = Float32List(n);
    for (var i = 0; i < n; i++) {
      w[i] = 0.5 * (1.0 - math.cos((2.0 * math.pi * i) / (n - 1)));
    }
    return w;
  }

  /// Iterative radix-2 Cooley-Tukey in-place FFT.
  static void fftInPlace(Float64List real, Float64List imag) {
    final n = real.length;
    var j = 0;
    for (var i = 1; i < n; i++) {
      var bit = n >> 1;
      while ((j & bit) != 0) {
        j ^= bit;
        bit >>= 1;
      }
      j ^= bit;
      if (i < j) {
        final tr = real[i];
        real[i] = real[j];
        real[j] = tr;
        final ti = imag[i];
        imag[i] = imag[j];
        imag[j] = ti;
      }
    }

    for (var len = 2; len <= n; len <<= 1) {
      final ang = (-2.0 * math.pi) / len;
      final wLenRe = math.cos(ang);
      final wLenIm = math.sin(ang);
      final half = len >> 1;
      for (var i = 0; i < n; i += len) {
        var wRe = 1.0;
        var wIm = 0.0;
        for (var k = 0; k < half; k++) {
          final evenIdx = i + k;
          final oddIdx = evenIdx + half;
          final uRe = real[evenIdx];
          final uIm = imag[evenIdx];
          final vRe = real[oddIdx] * wRe - imag[oddIdx] * wIm;
          final vIm = real[oddIdx] * wIm + imag[oddIdx] * wRe;
          real[evenIdx] = uRe + vRe;
          imag[evenIdx] = uIm + vIm;
          real[oddIdx] = uRe - vRe;
          imag[oddIdx] = uIm - vIm;
          final nextRe = wRe * wLenRe - wIm * wLenIm;
          wIm = wRe * wLenIm + wIm * wLenRe;
          wRe = nextRe;
        }
      }
    }
  }

  static void ifftInPlace(Float64List real, Float64List imag) {
    final n = real.length;
    for (var i = 0; i < n; i++) {
      imag[i] = -imag[i];
    }
    fftInPlace(real, imag);
    final inv = 1.0 / n;
    for (var i = 0; i < n; i++) {
      real[i] *= inv;
      imag[i] = -imag[i] * inv;
    }
  }

  static void _computeMagSpectrumInto(
    Float32List samples,
    int startSample,
    Float32List win,
    int fftSize,
    Float64List re,
    Float64List im,
    Float64List outMag,
  ) {
    re.fillRange(0, fftSize, 0.0);
    im.fillRange(0, fftSize, 0.0);
    final winLen = win.length;
    for (var i = 0; i < winLen; i++) {
      final idx = startSample + i;
      if (idx >= 0 && idx < samples.length) {
        re[i] = samples[idx] * win[i];
      }
    }
    fftInPlace(re, im);
    final half = fftSize >> 1;
    final scale = 2.0 / winLen;
    for (var k = 0; k < half; k++) {
      outMag[k] = math.sqrt(re[k] * re[k] + im[k] * im[k]) * scale;
    }
  }

  static Float64List _computeMagSpectrum(
    Float32List samples,
    int centerSample,
    Float32List win, {
    int? fftSize,
  }) {
    final n = fftSize ?? win.length;
    final re = Float64List(n);
    final im = Float64List(n);
    final mag = Float64List(n >> 1);
    _computeMagSpectrumInto(
      samples,
      centerSample - (win.length >> 1),
      win,
      n,
      re,
      im,
      mag,
    );
    return mag;
  }

  static ({double hz, double mag, int bin}) _peakNearHz(
    Float64List mag,
    double targetHz,
    double freqPerBin, [
    int radiusBins = 3,
  ]) {
    final center = (targetHz / freqPerBin).round();
    var bestBin = center.clamp(1, mag.length - 1);
    var bestMag = 0.0;
    final lo = math.max(1, center - radiusBins);
    final hi = math.min(mag.length - 1, center + radiusBins);
    for (var b = lo; b <= hi; b++) {
      if (mag[b] > bestMag) {
        bestMag = mag[b];
        bestBin = b;
      }
    }
    final interpBin = _parabolicBin(mag, bestBin);
    return (hz: interpBin * freqPerBin, mag: bestMag, bin: bestBin);
  }

  static ({double hz, double clarity})? _detectYinPitch(
    Float32List samples,
    int startSample,
    int frameLen,
    int sampleRate,
    _YinScratch scratch, {
    double minHz = 65.0,
    double maxHz = 3800.0,
  }) {
    final halfLen = frameLen >> 1;
    final minTau = math.max(4, (sampleRate / maxHz).floor());
    final maxTau = math.min(halfLen - 2, (sampleRate / minHz).ceil());
    if (maxTau <= minTau + 2 || startSample < 0 || startSample + frameLen > samples.length) {
      return null;
    }

    final Float64List diff;
    final Float64List cmndf;

    if (frameLen <= 2048 && maxTau < halfLen) {
      final fftN = frameLen + maxTau < 1024 ? 1024 : (frameLen + maxTau < 2048 ? 2048 : 4096);
      final re = scratch.re(fftN);
      final im = scratch.im(fftN);
      final cRe = scratch.cRe(fftN);
      final cIm = scratch.cIm(fftN);
      diff = scratch.diff(maxTau + 1);
      cmndf = scratch.cmndf(maxTau + 1);

      re.fillRange(0, fftN, 0.0);
      im.fillRange(0, fftN, 0.0);
      for (var i = 0; i < halfLen; i++) {
        final s = samples[startSample + i];
        re[i] = s;
        im[i] = s;
      }
      for (var i = halfLen; i < frameLen; i++) {
        im[i] = samples[startSample + i];
      }
      fftInPlace(re, im);

      final halfFft = fftN >> 1;
      cRe[0] = re[0] * im[0];
      cIm[0] = 0.0;
      cRe[halfFft] = re[halfFft] * im[halfFft];
      cIm[halfFft] = 0.0;

      for (var k = 1; k < halfFft; k++) {
        final j = fftN - k;
        final zr = re[k];
        final zi = im[k];
        final wr = re[j];
        final wi = im[j];
        final ar = 0.5 * (zr + wr);
        final ai = 0.5 * (zi - wi);
        final br = 0.5 * (zi + wi);
        final bi = 0.5 * (wr - zr);
        final cr = ar * br + ai * bi;
        final ci = ar * bi - ai * br;
        cRe[k] = cr;
        cIm[k] = ci;
        cRe[j] = cr;
        cIm[j] = -ci;
      }
      ifftInPlace(cRe, cIm);

      var e0 = 0.0;
      for (var i = 0; i < halfLen; i++) {
        final s = samples[startSample + i];
        e0 += s * s;
      }
      var eTau = e0;
      for (var tau = 1; tau <= maxTau; tau++) {
        final outS = samples[startSample + tau - 1];
        final inS = samples[startSample + tau - 1 + halfLen];
        eTau += inS * inS - outS * outS;
        final d = e0 + eTau - 2.0 * cRe[tau];
        diff[tau] = d > 0.0 ? d : 0.0;
      }
    } else {
      diff = scratch.diff(maxTau + 1);
      cmndf = scratch.cmndf(maxTau + 1);
      for (var tau = 1; tau <= maxTau; tau++) {
        var sum = 0.0;
        for (var i = 0; i < halfLen; i++) {
          final d = samples[startSample + i] - samples[startSample + i + tau];
          sum += d * d;
        }
        diff[tau] = sum;
      }
    }

    cmndf[0] = 1.0;
    var runningSum = 0.0;
    for (var tau = 1; tau <= maxTau; tau++) {
      runningSum += diff[tau];
      cmndf[tau] = runningSum > 1e-12 ? (diff[tau] * tau) / runningSum : 1.0;
    }

    var tauEstimate = -1;
    for (var tau = minTau; tau < maxTau; tau++) {
      if (cmndf[tau] < 0.22) {
        while (tau + 1 < maxTau && cmndf[tau + 1] < cmndf[tau]) {
          tau++;
        }
        tauEstimate = tau;
        break;
      }
    }

    if (tauEstimate < 0) {
      var bestVal = 1.0;
      for (var tau = minTau; tau < maxTau; tau++) {
        if (cmndf[tau] < bestVal &&
            cmndf[tau] <= cmndf[tau - 1] &&
            cmndf[tau] <= cmndf[tau + 1]) {
          bestVal = cmndf[tau];
          tauEstimate = tau;
        }
      }
      if (tauEstimate < 0 || bestVal > 0.36) return null;
    }

    var betterTau = tauEstimate.toDouble();
    if (tauEstimate > 1 && tauEstimate < maxTau) {
      final s0 = cmndf[tauEstimate - 1];
      final s1 = cmndf[tauEstimate];
      final s2 = cmndf[tauEstimate + 1];
      final denom = 2.0 * (2.0 * s1 - s2 - s0);
      if (denom.abs() > 1e-12) {
        betterTau = tauEstimate + ((s2 - s0) / denom).clamp(-0.5, 0.5);
      }
    }

    final hz = sampleRate / math.max(1.0, betterTau);
    final clarity = (1.0 - cmndf[tauEstimate]).clamp(0.0, 1.0);
    return (hz >= minHz && hz <= maxHz) ? (hz: hz, clarity: clarity) : null;
  }

  static double _spectralFlatness(Float64List mag, int minBin, int maxBin) {
    final end = math.min(maxBin, mag.length);
    if (end <= minBin) return 0.0;
    double logSum = 0.0;
    double arithSum = 0.0;
    final count = end - minBin;
    for (var i = minBin; i < end; i++) {
      final p = mag[i] * mag[i] + 1e-12;
      logSum += math.log(p);
      arithSum += p;
    }
    final geo = math.exp(logSum / count);
    final arith = arithSum / count;
    if (arith <= 1e-12) return 0.0;
    return (geo / arith).clamp(0.0, 1.0);
  }

  static double _parabolicBin(Float64List mag, int bin) {
    if (bin <= 0 || bin >= mag.length - 1) return bin.toDouble();
    final a = mag[bin - 1];
    final b = mag[bin];
    final c = mag[bin + 1];
    final denom = a - 2.0 * b + c;
    if (denom.abs() < 1e-12) return bin.toDouble();
    return bin + (0.5 * (a - c) / denom).clamp(-0.5, 0.5);
  }

  /// Splits continuous mono PCM into discrete audio segments using RMS + adaptive gate.
  static List<({Float32List samples, double startSec, double endSec, double silenceBeforeMs})>
      segmentAudioBuffer(
    Float32List samples,
    int sampleRate, {
    SegmentationOptions options = const SegmentationOptions(),
  }) {
    final frameLen = math.max(128, (sampleRate * 0.01).round());
    final explicitThresh = math.pow(10.0, options.silenceThresholdDbfs / 20.0).toDouble();
    final minSilFrames = math.max(1, (options.minSilenceGapMs / 10.0).round());
    final minSegFrames = math.max(1, (options.minSegmentMs / 10.0).round());

    final frameCount = samples.length ~/ frameLen;
    if (frameCount == 0) {
      return samples.isNotEmpty
          ? [
              (
                samples: samples,
                startSec: 0.0,
                endSec: samples.length / sampleRate,
                silenceBeforeMs: 0.0
              )
            ]
          : [];
    }

    final frameRms = Float32List(frameCount);
    final framePeak = Float32List(frameCount);
    double globalPeak = 0.0;

    for (var f = 0; f < frameCount; f++) {
      final start = f * frameLen;
      double sumSq = 0.0;
      double peak = 0.0;
      for (var i = 0; i < frameLen; i++) {
        final s = samples[start + i];
        sumSq += s * s;
        final abs = s.abs();
        if (abs > peak) peak = abs;
      }
      frameRms[f] = math.sqrt(sumSq / frameLen);
      framePeak[f] = peak;
      if (peak > globalPeak) globalPeak = peak;
    }

    double effThresh = explicitThresh;
    if (options.adaptiveGate && frameCount >= 20 && globalPeak > 1e-4) {
      final sorted = frameRms.toList()..sort();
      final floorAmp = sorted[(sorted.length * 0.12).floor()];
      final relGate = math.min(
        globalPeak * 0.14,
        math.max(floorAmp * 2.6, globalPeak * 0.038),
      );
      effThresh = math.max(explicitThresh, relGate);
    }

    final active = List<bool>.generate(
      frameCount,
      (f) => frameRms[f] >= effThresh || framePeak[f] >= effThresh * 2.8,
    );

    // Bridge brief gaps < minSilFrames
    var i = 0;
    while (i < frameCount) {
      if (!active[i]) {
        var j = i;
        while (j < frameCount && !active[j]) {
          j++;
        }
        if (i > 0 && j < frameCount && j - i < minSilFrames) {
          for (var k = i; k < j; k++) {
            active[k] = true;
          }
        }
        i = j;
      } else {
        i++;
      }
    }

    final out = <({Float32List samples, double startSec, double endSec, double silenceBeforeMs})>[];
    final padSamples = (sampleRate * 0.008).round();
    var prevEnd = 0;
    var f = 0;
    while (f < frameCount) {
      if (active[f]) {
        var endF = f;
        while (endF < frameCount && active[endF]) {
          endF++;
        }
        if (endF - f >= minSegFrames) {
          final startS = math.max(0, f * frameLen - padSamples);
          final endS = math.min(samples.length, endF * frameLen + padSamples);
          final silMs = ((startS - prevEnd).clamp(0, samples.length) / sampleRate) * 1000.0;
          out.add((
            samples: Float32List.sublistView(samples, startS, endS),
            startSec: startS / sampleRate,
            endSec: endS / sampleRate,
            silenceBeforeMs: silMs,
          ));
          prevEnd = endS;
        }
        f = endF;
      } else {
        f++;
      }
    }

    if (out.isEmpty && globalPeak > 1e-4) {
      return [
        (
          samples: samples,
          startSec: 0.0,
          endSec: samples.length / sampleRate,
          silenceBeforeMs: 0.0
        )
      ];
    }
    return out;
  }

  /// Ramer-Douglas-Peucker simplification for log2 Hz pitch trajectories.
  static List<SweepPoint> rdpSimplifySweep(
    List<SweepPoint> points, {
    double epsilon = 0.025,
  }) {
    if (points.length <= 2) return points;
    final tSpan = math.max(0.02, points.last.offsetSec - points.first.offsetSec);
    final x1 = points.first.offsetSec / tSpan;
    final y1 = math.log(math.max(20.0, points.first.hz)) / math.ln2;
    final x2 = points.last.offsetSec / tSpan;
    final y2 = math.log(math.max(20.0, points.last.hz)) / math.ln2;
    final dx = x2 - x1;
    final dy = y2 - y1;
    final len = math.sqrt(dx * dx + dy * dy);

    double maxDist = -1.0;
    int maxIdx = 0;
    for (var idx = 1; idx < points.length - 1; idx++) {
      final px = points[idx].offsetSec / tSpan;
      final py = math.log(math.max(20.0, points[idx].hz)) / math.ln2;
      final d = len > 1e-9
          ? (dy * px - dx * py + x2 * y1 - y2 * x1).abs() / len
          : math.sqrt((px - x1) * (px - x1) + (py - y1) * (py - y1));
      if (d > maxDist) {
        maxDist = d;
        maxIdx = idx;
      }
    }

    if (maxDist > epsilon && maxIdx > 0) {
      final left = rdpSimplifySweep(points.sublist(0, maxIdx + 1), epsilon: epsilon);
      final right = rdpSimplifySweep(points.sublist(maxIdx), epsilon: epsilon);
      return [...left.sublist(0, left.length - 1), ...right];
    }
    return [points.first, points.last];
  }

  static QuantizationMetrics computeQuantizationMetrics(
    double rawSec,
    TimingConfig timing,
  ) {
    final safeFps = math.max(1.0, timing.fpsBasis);
    final lockToFps = timing.mode == TimingMode.fixed;
    final snapToFrame = lockToFps && timing.snapToFrame;
    final exactFrames = rawSec * safeFps;
    final framesCount = lockToFps
        ? (snapToFrame ? math.max(1, exactFrames.round()) : _round4(exactFrames).round())
        : math.max(1, exactFrames.round());
    final snappedSec = snapToFrame ? framesCount / safeFps : rawSec;
    final resMs = (snappedSec - rawSec) * 1000.0;
    final resPct = rawSec > 0 ? ((snappedSec - rawSec) / rawSec) * 100.0 : 0.0;
    return QuantizationMetrics(
      fpsBasis: safeFps,
      lockToFps: lockToFps,
      snapToFrame: snapToFrame,
      framesCount: framesCount,
      snappedSec: _round4(snappedSec),
      rawSec: _round4(rawSec),
      residualMs: (resMs * 100).roundToDouble() / 100,
      residualPercent: (resPct * 100).roundToDouble() / 100,
    );
  }

  static double _cosineSim(List<double> a, List<double> b) {
    double dot = 0.0, na = 0.0, nb = 0.0;
    final n = math.min(a.length, b.length);
    for (var i = 0; i < n; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    if (na < 1e-12 || nb < 1e-12) return 0.0;
    return dot / math.sqrt(na * nb);
  }

  /// Extracts harmonic magnitudes H1..H16 & 32-step wavetable matching captured timbre.
  static WavetableMatchResult _extractWavetable(
    Float32List samples,
    int sampleRate,
    List<PitchFrame> frames,
  ) {
    final soloFrames = frames.where((fr) => !fr.isNoise && fr.f0s.length == 1).toList();
    final pool = soloFrames.length >= 2
        ? soloFrames
        : frames.where((fr) => !fr.isNoise && fr.f0s.isNotEmpty).toList();

    final h16 = List<double>.filled(16, 0.0);
    final observed = List<double>.filled(16, 0.0);

    if (pool.isEmpty) {
      h16[0] = 1.0;
      return WavetableMatchResult(
        bestWave: 'soft',
        similarities: const {'soft': 0, 'buzz': 0, 'rasp': 0, 'pulse': 0},
        extractedTable32: List<int>.from(kBuiltinWaves['soft']!),
        capturedHarmonics16: List<double>.filled(16, 0.0),
        useCustomWave: false,
        customWaveThreshold: 0.972,
      );
    }

    final scored = <({double timeSec, double f0, double weight, bool isFastSweep})>[];
    for (var idx = 0; idx < pool.length; idx++) {
      final fr = pool[idx];
      final prev = pool[math.max(0, idx - 1)];
      final next = pool[math.min(pool.length - 1, idx + 1)];
      final f0 = fr.f0s.first.hz;
      final sweepDelta = (next.f0s.first.hz - prev.f0s.first.hz).abs() / math.max(1.0, f0);
      final slopePenalty = 1.0 + sweepDelta * 8.0;
      final weight = (fr.rms * fr.f0s.first.strength) / slopePenalty;
      scored.add((
        timeSec: fr.timeSec,
        f0: f0,
        weight: weight,
        isFastSweep: sweepDelta > 0.14,
      ));
    }
    scored.sort((a, b) => b.weight.compareTo(a.weight));
    final probes = scored.take(4).toList();

    final anySteady = probes.any((p) => !p.isFastSweep);
    final winSize = anySteady
        ? (sampleRate >= 40000 ? 1024 : 512)
        : (sampleRate >= 40000 ? 512 : 256);
    final fftSize = sampleRate >= 40000 ? 4096 : 2048;
    final win = _hannWindow(winSize);
    final freqPerBin = sampleRate / fftSize;

    for (final pr in probes) {
      final center = (pr.timeSec * sampleRate).round();
      final mag = _computeMagSpectrum(samples, center, win, fftSize: fftSize);
      for (var k = 1; k <= 16; k++) {
        final targetHz = pr.f0 * k;
        if (targetHz >= sampleRate * 0.45) break;
        final cBin = (targetHz / freqPerBin).round();
        double peak = 0.0;
        for (var b = math.max(1, cBin - 2); b <= math.min(mag.length - 1, cBin + 2); b++) {
          if (mag[b] > peak) peak = mag[b];
        }
        h16[k - 1] += peak * pr.weight;
        observed[k - 1] += pr.weight;
      }
    }

    for (var k = 0; k < 16; k++) {
      if (observed[k] > 1e-9) {
        h16[k] /= observed[k];
      }
    }

    final hasLowGap = observed[0] <= 0 || observed[1] <= 0 || observed[2] <= 0;
    final maxH = h16.reduce(math.max);
    final scale = maxH > 1e-9 ? 1.0 / maxH : 1.0;

    final real = List<double>.filled(17, 0.0);
    final imag = List<double>.filled(17, 0.0);
    for (var h = 1; h <= 16; h++) {
      final taper = h > 12 ? 1.0 - (h - 12) / 5.0 : 1.0;
      imag[h] = ((h16[h - 1] * scale * taper) * 100000.0).roundToDouble() / 100000.0;
    }

    final normH16 = List<double>.from(h16);
    if (maxH > 1e-9) {
      for (var k = 0; k < 16; k++) {
        normH16[k] /= maxH;
      }
    }

    double upperEnergy = 0.0;
    for (var h = 1; h < 8; h++) {
      upperEnergy += h16[h] * h16[h];
    }
    final thdRatio = math.sqrt(upperEnergy) / math.max(1e-9, h16[0]);

    // Reconstruct normalized 32-step 4-bit (0..15) wavetable
    final rawCycle = List<double>.filled(32, 0.0);
    double minVal = double.infinity;
    double maxVal = -double.infinity;
    for (var i = 0; i < 32; i++) {
      final ph = (i / 32.0) * 2.0 * math.pi;
      double acc = 0.0;
      for (var h = 1; h <= 12; h++) {
        final taper = h > 8 ? 1.0 - (h - 8) / 5.0 : 1.0;
        acc += (real[h] * math.cos(h * ph) + imag[h] * math.sin(h * ph)) * taper;
      }
      rawCycle[i] = acc;
      if (acc < minVal) minVal = acc;
      if (acc > maxVal) maxVal = acc;
    }
    final span = maxVal - minVal;
    final table32 = rawCycle
        .map((v) => span > 1e-7
            ? (((v - minVal) / span) * 15.0).round().clamp(0, 15)
            : 8)
        .toList();

    final sims = <String, double>{};
    String bestWave = 'soft';
    double bestSim = -1.0;
    final maskedH16 = List<double>.generate(
      16,
      (k) => observed[k] > 0 ? normH16[k] : 0.0,
    );
    for (final entry in kBuiltinWaves.entries) {
      final waveH = SoundEngineOfflineSynth.computeWaveHarmonicMags(entry.value, count: 16);
      final maskedRef = List<double>.generate(
        16,
        (k) => observed[k] > 0 ? waveH[k] : 0.0,
      );
      final sim = _cosineSim(maskedH16, maskedRef);
      sims[entry.key] = _round4(sim);
      if (sim > bestSim) {
        bestSim = sim;
        bestWave = entry.key;
      }
    }

    if (thdRatio < 0.14 && (sims['soft'] ?? 0.0) >= 0.975) {
      bestWave = 'soft';
      bestSim = sims['soft']!;
    }

    const customThreshold = 0.972;
    return WavetableMatchResult(
      bestWave: bestWave,
      similarities: sims,
      extractedTable32: table32,
      extractedHarmonicSpec: HarmonicWaveSpec(real: real, imag: imag),
      capturedHarmonics16: normH16.map(_round4).toList(),
      useCustomWave: !hasLowGap && bestSim < customThreshold,
      customWaveThreshold: customThreshold,
    );
  }

  static ({
    List<PitchFrame> pitchFrames,
    List<NoiseSpan> noiseSpans,
    double meanFlatness,
    double noiseRatio,
    double peakDbfs,
    double rmsDbfs,
    double hopSec,
  }) _extractFeatures(Float32List samples, int sampleRate) {
    double peak = 0.0;
    double sumSq = 0.0;
    for (var i = 0; i < samples.length; i++) {
      final s = samples[i];
      sumSq += s * s;
      final abs = s.abs();
      if (abs > peak) peak = abs;
    }
    final peakDbfs = ((_ampToDbfs(peak)) * 10).roundToDouble() / 10;
    final rmsDbfs =
        ((_ampToDbfs(math.sqrt(sumSq / math.max(1, samples.length)))) * 10).roundToDouble() / 10;

    final durSec = samples.length / math.max(1, sampleRate);
    final winSize = sampleRate >= 40000 ? 768 : 512;
    final lowWinSize = sampleRate >= 40000 ? 2048 : 1024;
    final yinLongWin = sampleRate >= 40000 ? 1536 : 1024;
    final fastWinSize = math.max(128, (sampleRate * 0.008).round());
    final fftSize = sampleRate >= 40000 ? 4096 : 2048;

    final targetHopSec = durSec > 20.0
        ? 0.016
        : durSec > 10.0
            ? 0.010
            : durSec > 6.0
                ? 0.006
                : 0.004;
    final hopSamples = math.max(128, (sampleRate * targetHopSec).round());
    final hopSec = hopSamples / math.max(1, sampleRate);
    final win = _hannWindow(winSize);
    final lowWin = _hannWindow(lowWinSize);
    // Chord window spans the whole FFT (85 ms at 48 kHz, no zero padding): its main lobe
    // is ±2 bins, narrow enough to keep a triad's voices 50 Hz apart in separate peaks.
    final chordWinSize = fftSize;
    // Below G3 a triad's voices sit only 20-35 Hz apart (E2 major is 82/104/123 Hz), which
    // the 85 ms window still blurs into one lobe. Low chords get a window twice as long
    // (171 ms at 48 kHz), again spanning its own FFT.
    final lowChordFftSize = fftSize * 2;
    final lowChordFreqPerBin = sampleRate / lowChordFftSize;
    // Lowest strong partial that sends a frame to the low chord window.
    const lowChordMaxHz = 260.0;
    // Shortest chord window worth searching: a 32 ms window still parts voices a major
    // third apart from A3 up, which a short stab cut off by gaps may leave.
    final minChordWinSize = (lowWinSize * 0.75).round();
    // The low chord window's halves are long enough to each hold a whole cycle of a fast
    // vibrato and so look alike, and so can its quarters, depending on the vibrato's phase.
    // Its 21 ms eighths cannot: some pair differs (cosine 0.04-0.05 for a 12 Hz, ±80 Hz
    // wobble), while a beating low triad's eighths all stay at 0.56 or more.
    const minLowChordPieceCos = 0.4;
    // With the eighths guarding against vibrato, the halves only need to roughly agree: a
    // low triad's beats are too slow to average out over 85 ms, so its halves differ by up
    // to 0.9.
    const minLowChordHalfCos = 0.88;
    final freqPerBin = sampleRate / fftSize;

    final minBin = math.max(2, (48.0 / freqPerBin).floor());
    final maxBin = math.min((fftSize ~/ 2) - 1, (6500.0 / freqPerBin).ceil());
    final flatMaxBin = math.min((fftSize ~/ 2) - 1, (8500.0 / freqPerBin).ceil());
    final skirtBins = math.max(8, ((fftSize / winSize) * 1.9).round());

    final padHalf = lowWinSize >> 1;
    final padded = Float32List(samples.length + lowWinSize);
    padded.setRange(padHalf, padHalf + samples.length, samples);

    final yinScratch = _YinScratch();
    final reScratch = Float64List(fftSize);
    final imScratch = Float64List(fftSize);
    final mag = Float64List(fftSize >> 1);
    final lowMag = Float64List(fftSize >> 1);
    final chordMag = Float64List(fftSize >> 1);
    final lowChordMag = Float64List(lowChordFftSize >> 1);
    final lowChordRe = Float64List(lowChordFftSize);
    final lowChordIm = Float64List(lowChordFftSize);
    final halfMagA = Float64List(fftSize >> 1);
    final halfMagB = Float64List(fftSize >> 1);
    // The eighths only need to show a sweep, so a half-size FFT (2x zero padding) will do.
    final pieceFftSize = fftSize >> 1;
    final pieceRe = Float64List(pieceFftSize);
    final pieceIm = Float64List(pieceFftSize);
    final pieceMags = List.generate(8, (_) => Float64List(pieceFftSize >> 1));
    final pieceMinBin = math.max(2, (48.0 * pieceFftSize / sampleRate).floor());
    final pieceMaxBin =
        math.min((pieceFftSize >> 1) - 1, (6500.0 * pieceFftSize / sampleRate).ceil());
    final residualBuf = Float64List(lowChordFftSize >> 1);
    final hannCache = <int, Float32List>{};
    Float32List cachedHann(int len) => hannCache.putIfAbsent(len, () => _hannWindow(len));

    final minActiveRms = math.max(0.0035, peak * 0.025);

    // 2 ms RMS envelope. Chord windows are kept inside the current note: a short, choppy
    // stab's 85 ms window would otherwise straddle the gaps and the stabs either side, and
    // its smeared spectrum failed the steadiness check, leaving YIN to beat between voices.
    final envBlock = _envelopeBlockSize(sampleRate);
    final envRms = _blockRmsEnvelope(samples, envBlock);
    final noteGapBlocks = (_noteGapSec * sampleRate / envBlock).round();
    // Window of up to [targetLen] samples around [center] that stays inside its note.
    ({int start, int len}) noteWindowAround(int center, int targetLen) {
      final cb = math.min(envRms.length - 1, center ~/ envBlock);
      var level = 0.0;
      for (var k = math.max(0, cb - 5); k <= math.min(envRms.length - 1, cb + 5); k++) {
        if (envRms[k] > level) level = envRms[k];
      }
      final quiet = level * _noteGapLevel;
      final reach = (targetLen + envBlock - 1) ~/ envBlock;
      var loBlock = cb;
      var hiBlock = cb;
      var run = 0;
      for (var k = cb; k >= math.max(0, cb - reach); k--) {
        if (envRms[k] >= quiet) {
          loBlock = k;
          run = 0;
        } else if (++run >= noteGapBlocks) {
          break;
        }
      }
      run = 0;
      for (var k = cb; k <= math.min(envRms.length - 1, cb + reach); k++) {
        if (envRms[k] >= quiet) {
          hiBlock = k;
          run = 0;
        } else if (++run >= noteGapBlocks) {
          break;
        }
      }
      final lo = loBlock * envBlock;
      final hi = math.min(samples.length, (hiBlock + 1) * envBlock);
      // Even lengths keep the two halves of the steadiness check equal.
      final len = math.min(targetLen, hi - lo) & ~1;
      final start = math.max(lo, math.min(hi - len, center - (len >> 1)));
      return (start: start, len: len);
    }

    final frames = <PitchFrame>[];
    final noiseSpans = <NoiseSpan>[];
    double flatSum = 0.0;
    int activeCount = 0;
    int noiseCount = 0;

    for (var center = 0; center < samples.length; center += hopSamples) {
      final tSec = center / sampleRate;
      final winStart = center + padHalf - (winSize >> 1);
      double sumSqWin = 0.0;
      for (var i = 0; i < winSize; i++) {
        final s = padded[winStart + i];
        sumSqWin += s * s;
      }
      final rms = math.sqrt(sumSqWin / winSize);

      final fastStart = center + padHalf - (fastWinSize >> 1);
      double fastSumSq = 0.0;
      for (var i = 0; i < fastWinSize; i++) {
        final s = padded[fastStart + i];
        fastSumSq += s * s;
      }
      final fastRms = math.sqrt(fastSumSq / fastWinSize);

      if (rms < minActiveRms && fastRms < minActiveRms * 1.15) {
        frames.add(PitchFrame(
          timeSec: tSec,
          rms: rms,
          fastRms: fastRms,
          flatness: 0.0,
          isNoise: false,
          f0s: const [],
        ));
        continue;
      }

      activeCount++;
      _computeMagSpectrumInto(padded, winStart, win, fftSize, reScratch, imScratch, mag);
      var lowMagComputed = false;
      Float64List getLowMag() {
        if (!lowMagComputed) {
          final lowStart = center + padHalf - (lowWinSize >> 1);
          _computeMagSpectrumInto(padded, lowStart, lowWin, fftSize, reScratch, imScratch, lowMag);
          lowMagComputed = true;
        }
        return lowMag;
      }

      double cosineSimilarityOver(Float64List a, Float64List b, [int? lo, int? hi]) {
        var dot = 0.0;
        var normA = 0.0;
        var normB = 0.0;
        for (var k = lo ?? minBin; k <= (hi ?? maxBin); k++) {
          dot += a[k] * b[k];
          normA += a[k] * a[k];
          normB += b[k] * b[k];
        }
        return normA > 0.0 && normB > 0.0 ? dot / math.sqrt(normA * normB) : 1.0;
      }

      // Fills [out] with the spectrum of a Hann window of up to [targetLen] samples kept
      // inside the current note, zero-padded to [n] samples, and returns the window, or null
      // when it is too short or unsteady. A long window smears a fast sweep into a fan of
      // false voices, so it is only trusted when its two halves show the same spectrum.
      ({int start, int len})? steadyChordSpectrum(
        int targetLen,
        int n,
        Float64List re,
        Float64List im,
        Float64List out, {
        double minHalfCos = 0.95,
      }) {
        final w = noteWindowAround(center, targetLen);
        if (w.len < minChordWinSize) return null;
        final half = w.len >> 1;
        final halfWin = cachedHann(half);
        _computeMagSpectrumInto(
            padded, w.start + padHalf, halfWin, fftSize, reScratch, imScratch, halfMagA);
        _computeMagSpectrumInto(
            padded, w.start + half + padHalf, halfWin, fftSize, reScratch, imScratch, halfMagB);
        if (cosineSimilarityOver(halfMagA, halfMagB) < minHalfCos) return null;
        _computeMagSpectrumInto(padded, w.start + padHalf, cachedHann(w.len), n, re, im, out);
        return w;
      }

      // Whether all eight pieces of a window show the same spectrum (see minLowChordPieceCos).
      bool windowPiecesAgree(int start, int len, double minCos) {
        final pieces = pieceMags.length;
        final piece = len ~/ pieces;
        final pieceWin = cachedHann(piece);
        for (var q = 0; q < pieces; q++) {
          _computeMagSpectrumInto(padded, start + q * piece + padHalf, pieceWin, pieceFftSize,
              pieceRe, pieceIm, pieceMags[q]);
        }
        for (var a = 0; a < pieces; a++) {
          for (var b = a + 1; b < pieces; b++) {
            final c = cosineSimilarityOver(pieceMags[a], pieceMags[b], pieceMinBin, pieceMaxBin);
            if (c < minCos) return false;
          }
        }
        return true;
      }

      final flat = _spectralFlatness(mag, minBin, flatMaxBin);
      flatSum += flat;

      double maxMag = 0.0;
      double totalMag = 0.0;
      double totalEnergy = 0.0;
      for (var b = minBin; b < flatMaxBin; b++) {
        final m = mag[b];
        if (m > maxMag) maxMag = m;
        totalMag += m;
        totalEnergy += m * m;
      }
      final meanMag = totalMag / math.max(1, flatMaxBin - minBin);
      final crestFactor = meanMag > 1e-9 ? maxMag / meanMag : 1.0;

      double resolveSubharmonicRoot(double candidateHz) {
        if (candidateHz < 115.0) return candidateHz;
        final halfHz = candidateHz * 0.5;
        if (halfHz < 52.0) return candidateHz;
        final spec = halfHz < 420.0 ? getLowMag() : mag;
        final pHalf = _peakNearHz(spec, halfHz, freqPerBin, 4);
        final pMain = _peakNearHz(spec, candidateHz, freqPerBin, 4);
        final bH = pHalf.bin;
        final bM = pMain.bin;
        if (bH <= 3 || bH >= spec.length - 4 || bM <= bH + 2) return candidateHz;
        if (spec[bH] < spec[bH - 1] || spec[bH] < spec[bH + 1]) return candidateHz;
        // The ±4-bin search reaches ±47 Hz, so the peak found may be a neighbouring voice
        // rather than the sub-octave: G3 major's 196 Hz turned its 294 Hz fifth into "196".
        if ((pHalf.hz - halfHz).abs() > halfHz * 0.06) return candidateHz;

        var valleyMin = pHalf.mag;
        for (var b = bH + 1; b < bM; b++) {
          if (spec[b] < valleyMin) valleyMin = spec[b];
        }
        final pOneHalf = _peakNearHz(spec, candidateHz * 1.5, freqPerBin, 5);
        var valley15 = pOneHalf.mag;
        for (var b = bM + 1; b < pOneHalf.bin; b++) {
          if (spec[b] < valley15) valley15 = spec[b];
        }
        final hasOddHarmonic =
            pOneHalf.mag >= pMain.mag * 0.19 && pOneHalf.mag >= valley15 * 1.35;
        if (!hasOddHarmonic) return candidateHz;

        final strongOdd = pOneHalf.mag >= pMain.mag * 0.34 && pOneHalf.mag >= valley15 * 1.45;
        final minHalfRatio = halfHz < 78.0 ? (strongOdd ? 0.17 : 0.28) : 0.14;
        if (pHalf.mag < pMain.mag * minHalfRatio || pHalf.mag < valleyMin * 1.45) {
          return candidateHz;
        }
        return pHalf.hz;
      }

      var yinCand = _detectYinPitch(
        padded,
        winStart,
        winSize,
        sampleRate,
        yinScratch,
        minHz: 120.0,
        maxHz: 4200.0,
      );
      if (yinCand == null || yinCand.clarity < 0.56 || yinCand.hz < 195.0) {
        final longStart = center + padHalf - (yinLongWin >> 1);
        final longYin = _detectYinPitch(
          padded,
          longStart,
          yinLongWin,
          sampleRate,
          yinScratch,
          minHz: 52.0,
          maxHz: 2200.0,
        );
        if (longYin != null) {
          final subJump =
              yinCand != null && yinCand.clarity >= 0.44 && longYin.hz < yinCand.hz * 0.65;
          if (yinCand == null || yinCand.clarity < 0.54) {
            yinCand = longYin;
          } else if (subJump) {
            final checked = resolveSubharmonicRoot(yinCand.hz);
            if (checked < yinCand.hz * 0.68) {
              yinCand = (hz: checked, clarity: math.max(yinCand.clarity, longYin.clarity));
            }
          } else if (longYin.clarity > yinCand.clarity + 0.05) {
            yinCand = longYin;
          }
        }
      }

      final isNoise = flat > 0.25 &&
          crestFactor < 10.0 &&
          (yinCand == null || yinCand.clarity < 0.65);

      if (isNoise) {
        noiseCount++;
        frames.add(PitchFrame(
          timeSec: tSec,
          rms: rms,
          fastRms: fastRms,
          flatness: flat,
          isNoise: true,
          f0s: const [],
        ));
        continue;
      }

      // The spectrum the polyphony search runs on, and its bin grid: the 16 ms one at first,
      // swapped for a chord spectrum in chord mode below.
      var residual = Float64List.sublistView(residualBuf, 0, fftSize >> 1);
      residual.setAll(0, mag);
      var sFreqPerBin = freqPerBin;
      var sMinBin = minBin;
      var sMaxBin = maxBin;
      var sFlatMaxBin = flatMaxBin;
      final candidates = <F0Candidate>[];

      // Widest suppression radius, in bins; narrowed when searching the 85 ms chord
      // spectrum, whose main lobe is far narrower than the 16 ms one the radii were sized for.
      var lobeCapBins = 1 << 30;
      void suppressHarmonics(double f0Hz) {
        final baseBin = f0Hz / sFreqPerBin;
        final maxH2R = f0Hz < 160.0
            ? math.max(5, (baseBin * 0.65).floor())
            : math.max(4, (baseBin * 0.55).floor());
        final maxUpperR = math.max(3, (baseBin * 0.42).floor());
        final harmPeaks = Float64List(21);
        for (var h = 1; h <= 20; h++) {
          final cb = (baseBin * h).round();
          if (cb <= 0 || cb >= residual.length) break;
          final probeR = math.min(3, maxUpperR);
          double pk = 0.0;
          for (var k = math.max(0, cb - probeR);
              k <= math.min(residual.length - 1, cb + probeR);
              k++) {
            if (residual[k] > pk) pk = residual[k];
          }
          harmPeaks[h] = pk;
        }
        for (var h = 1; h <= 20; h++) {
          final cb = (baseBin * h).round();
          if (cb >= residual.length) break;
          final rawR = h <= 3
              ? math.max(5, (4.5 + h * 1.8).ceil())
              : math.max(3, (2.5 + h * 1.05).ceil());
          final cap = h <= 2 ? maxH2R : maxUpperR;
          final r = math.min(math.min(rawR, cap), lobeCapBins);
          final localPeak = harmPeaks[h];
          double keepFloor = 0.0;
          if (h >= 3 && f0Hz * h >= 330.0) {
            final step = f0Hz < 125.0 && h >= 4 ? 2 : 1;
            final prevN = harmPeaks[math.max(1, h - step)];
            final nextN = h + step <= 20 ? harmPeaks[h + step] : 0.0;
            final neighborCeil = math.max(prevN, nextN);
            if (localPeak > math.max(maxMag * 0.24, neighborCeil * 2.5)) {
              keepFloor = neighborCeil * 0.48;
            }
          }
          for (var k = math.max(0, cb - r);
              k <= math.min(residual.length - 1, cb + r);
              k++) {
            residual[k] = keepFloor > 0.0 ? math.max(0.0, residual[k] - keepFloor) : 0.0;
          }
        }
      }

      // Missing fundamental: voices a fifth or fourth apart (220 + 330 Hz, 440 + 660 Hz)
      // repeat at their common divisor, so YIN locks onto a period (110 / 220 Hz) with no
      // energy of its own. Leave such chords to the spectral polyphony search below. The
      // check runs in the 42.7 ms spectrum's own scale, where a real fundamental is never
      // this weak; above 180 Hz the cheap 16 ms spectrum screens frames first.
      bool isMissingFundamental(double hz) {
        if (hz >= 180.0 && _peakNearHz(mag, hz, freqPerBin, 4).mag >= maxMag * 0.08) {
          return false;
        }
        final lowSpec = getLowMag();
        var lowPeak = 0.0;
        for (var b = minBin; b < flatMaxBin; b++) {
          if (lowSpec[b] > lowPeak) lowPeak = lowSpec[b];
        }
        return _peakNearHz(lowSpec, hz, freqPerBin, 2).mag < lowPeak * 0.08;
      }

      // Close chord: strong peaks nearer than the 16 ms window resolves (a major triad's
      // 220/275/330 Hz are 55 Hz apart). YIN beats between such voices and reports a period
      // that is neither voice, so unless it found a genuine low root under all the peaks
      // (a bass note's own harmonics are just as close), use the polyphony search.
      final closeHz = (3.0 * sampleRate) / winSize;
      var closeChord = false;
      var lowestStrongHz = double.infinity;
      var lowPeakMag = 0.0;
      // Spectrum the close-chord scan and root check read: the 42.7 ms one, or the low
      // chord spectrum when that resolves a low cluster.
      var rootSpec = getLowMag();
      var rootFreqPerBin = freqPerBin;
      void scanCloseChord(Float64List spec, double fpb, int nbhd) {
        final lo = math.max(2, (48.0 / fpb).floor());
        final hi = math.min(spec.length - 1, (6500.0 / fpb).ceil());
        final flatHi = math.min(spec.length - 1, (8500.0 / fpb).ceil());
        closeChord = false;
        lowestStrongHz = double.infinity;
        lowPeakMag = 0.0;
        for (var b = lo; b < flatHi; b++) {
          if (spec[b] > lowPeakMag) lowPeakMag = spec[b];
        }
        var prevHz = double.negativeInfinity;
        for (var b = lo + nbhd; b <= hi - nbhd; b++) {
          final m = spec[b];
          if (m < lowPeakMag * 0.3) continue;
          var isPeak = true;
          for (var k = b - nbhd; k <= b + nbhd && isPeak; k++) {
            if (spec[k] > m) isPeak = false;
          }
          if (!isPeak) continue;
          final hz = _parabolicBin(spec, b) * fpb;
          if (hz < lowestStrongHz) lowestStrongHz = hz;
          if (hz - prevHz < closeHz) closeChord = true;
          prevHz = hz;
        }
      }

      if (maxMag > 0.0) scanCloseChord(rootSpec, freqPerBin, 3);
      // Low cluster: the 42.7 ms window cannot part a low triad's voices at all (one broad
      // lobe, or YIN's beat period), so look again in the 171 ms low chord window and, when
      // that shows close voices, search it for the chord. A clear YIN period that is a real
      // spectral peak is a single (if wobbling) note: a low triad's beats leave YIN at 0.92
      // clarity at best, or on their common period, which has no energy of its own. A slow
      // vibrato is too shallow for the eighths to catch.
      final clearSingleNote =
          yinCand != null && yinCand.clarity >= 0.96 && !isMissingFundamental(yinCand.hz);
      var lowChordLen = 0;
      if (maxMag > 0.0 && lowestStrongHz < lowChordMaxHz && !clearSingleNote) {
        final lowWindow = steadyChordSpectrum(
          lowChordFftSize,
          lowChordFftSize,
          lowChordRe,
          lowChordIm,
          lowChordMag,
          minHalfCos: minLowChordHalfCos,
        );
        if (lowWindow != null) {
          final saved = (closeChord, lowestStrongHz, lowPeakMag);
          scanCloseChord(lowChordMag, lowChordFreqPerBin, 2);
          if (closeChord &&
              windowPiecesAgree(lowWindow.start, lowWindow.len, minLowChordPieceCos)) {
            lowChordLen = lowWindow.len;
            rootSpec = lowChordMag;
            rootFreqPerBin = lowChordFreqPerBin;
          } else {
            (closeChord, lowestStrongHz, lowPeakMag) = saved;
          }
        }
      }

      // A genuine root is its own spectral peak, not the shoulder of a neighbouring voice.
      bool hasLowRootAt(double hz) {
        if (hz > lowestStrongHz * 1.03) return false;
        final spec = rootSpec;
        final p = _peakNearHz(spec, hz, rootFreqPerBin, 2);
        return p.mag >= lowPeakMag * 0.08 &&
            p.mag >= spec[p.bin - 1] &&
            p.mag >= spec[p.bin + 1] &&
            (p.hz - hz).abs() / hz < 0.03;
      }

      var missingFundamental = false;
      if (yinCand != null && yinCand.clarity >= 0.62) {
        var refinedHz = yinCand.hz;
        var validPrimary = true;
        if (isMissingFundamental(yinCand.hz) || (closeChord && !hasLowRootAt(yinCand.hz))) {
          validPrimary = false;
          missingFundamental = true;
        } else if (yinCand.hz < 180.0) {
          final lowSpec = getLowMag();
          final pYin = _peakNearHz(lowSpec, yinCand.hz, freqPerBin, 2);
          final pH2 = _peakNearHz(lowSpec, yinCand.hz * 2.0, freqPerBin, 2);
          if (pYin.mag < maxMag * 0.045 && pH2.mag < maxMag * 0.1) {
            validPrimary = false;
          }
        } else {
          final pLocal = _peakNearHz(residual, yinCand.hz, freqPerBin, 4);
          if (pLocal.mag > maxMag * 0.1 &&
              (pLocal.hz - yinCand.hz).abs() / math.max(1.0, yinCand.hz) < 0.25) {
            refinedHz = pLocal.hz;
          }
        }
        if (validPrimary) {
          refinedHz = resolveSubharmonicRoot(refinedHz);
          if (refinedHz >= 48.0 && refinedHz <= 6500.0) {
            final pRoot = _peakNearHz(
              refinedHz < 260.0 ? getLowMag() : residual,
              refinedHz,
              freqPerBin,
              3,
            );
            final strength = math.max(yinCand.clarity, pRoot.mag / math.max(1e-6, maxMag));
            candidates.add(F0Candidate(refinedHz, strength.clamp(0.0, 1.0)));
            suppressHarmonics(refinedHz);
          }
        }
      }

      // Chord mode: partials closer than the 16 ms window resolves, either a chord's voices
      // (220/275/330 Hz) or a low root's own harmonics (110/220/330 Hz), smear into lobes
      // that wobble as they beat and leave stray shoulders (the old "379 Hz" voice). Search
      // the 85 ms chord spectrum instead, rescale the relative thresholds to it, and redo
      // any YIN root's harmonic suppression there.
      // Low clusters use the 171 ms low chord spectrum found above; any window is kept
      // inside the current note, so a short stab is searched over just its own samples.
      var chordLen = 0;
      var chordFftSize = fftSize;
      var chordSpec = chordMag;
      if (lowChordLen > 0) {
        chordLen = lowChordLen;
        chordFftSize = lowChordFftSize;
        chordSpec = lowChordMag;
      } else if (missingFundamental || closeChord) {
        chordLen =
            steadyChordSpectrum(chordWinSize, fftSize, reScratch, imScratch, chordMag)?.len ?? 0;
      }
      final chordMode = chordLen > 0;
      var skirtRatio = 2.95;
      // A Hann window's main lobe spans ±2 bins of its own length; a shorter window
      // zero-padded to the FFT spreads it over proportionally more bins.
      var chordSkirtBins = 3;
      if (chordMode) {
        sFreqPerBin = sampleRate / chordFftSize;
        sMinBin = math.max(2, (48.0 / sFreqPerBin).floor());
        sMaxBin = math.min((chordFftSize >> 1) - 1, (6500.0 / sFreqPerBin).ceil());
        sFlatMaxBin = math.min((chordFftSize >> 1) - 1, (8500.0 / sFreqPerBin).ceil());
        residual = Float64List.sublistView(residualBuf, 0, chordFftSize >> 1);
        residual.setAll(0, chordSpec);
        maxMag = 0.0;
        totalEnergy = 0.0;
        for (var b = sMinBin; b < sFlatMaxBin; b++) {
          final m = chordSpec[b];
          if (m > maxMag) maxMag = m;
          totalEnergy += m * m;
        }
        // Neighbouring voices' lobes still overlap a little, so a peak only needs to
        // double the valley beside it.
        skirtRatio = 2.0;
        final padding = chordFftSize / chordLen;
        lobeCapBins = (2 * padding).round();
        chordSkirtBins = (3 * padding).round();
        for (final c in candidates) {
          suppressHarmonics(c.hz);
        }
      }

      // Each pass must consume the winning peak or the loop can spin forever:
      // a rejected candidate's harmonics are suppressed at its *resolved* hz,
      // which may not touch bestBin. Clear bestBin itself and cap the passes.
      var passes = 0;
      while (candidates.length < 3 && passes++ < 12) {
        if (candidates.isNotEmpty) {
          var remE = 0.0;
          for (var b = sMinBin; b < sFlatMaxBin; b++) {
            remE += residual[b] * residual[b];
          }
          if (remE < totalEnergy * 0.06) break;
        }
        double bestScore = 0.0;
        double bestBase = 0.0;
        double bestSkirt = 0.0;
        double bestWideSkirt = 0.0;
        int bestBin = -1;

        for (var b = sMinBin; b <= sMaxBin; b++) {
          final base = residual[b];
          if (base < maxMag * (candidates.isEmpty ? 0.10 : 0.13)) continue;
          if (base < residual[b - 1] || base < residual[b + 1]) continue;

          var hScore = base;
          var wSum = 1.0;
          for (var h = 2; h <= 4; h++) {
            final hb = (b * h).round();
            if (hb >= residual.length) break;
            final lMax = math.max(
              residual[math.max(0, hb - 1)],
              math.max(residual[hb], residual[math.min(residual.length - 1, hb + 1)]),
            );
            final w = 0.55 / math.sqrt(h);
            hScore += lMax * w;
            wSum += w;
          }

          double wideSkirt;
          double narrowSkirt;
          if (chordMode) {
            // Neighbouring voices sit only ~4 bins away, so a fixed offset can land on the
            // next peak. Measure the deepest valley on each side within the skirt instead.
            var leftValley = base;
            var rightValley = base;
            for (var k = 1; k <= chordSkirtBins; k++) {
              leftValley = math.min(leftValley, residual[math.max(sMinBin, b - k)]);
              rightValley = math.min(rightValley, residual[math.min(sMaxBin, b + k)]);
            }
            wideSkirt = narrowSkirt = math.max(leftValley, rightValley);
          } else {
            wideSkirt = math.max(
              residual[math.max(minBin, b - skirtBins)],
              residual[math.min(maxBin, b + skirtBins)],
            );
            narrowSkirt = math.max(
              residual[math.max(minBin, b - 6)],
              residual[math.min(maxBin, b + 6)],
            );
          }
          final skirt = base >= maxMag * 0.8 ? wideSkirt : narrowSkirt;
          if (candidates.isNotEmpty && base < skirt * skirtRatio) continue;

          final normalized = hScore / wSum;
          final isSharp = base >= maxMag * 0.8 && base >= skirt * 3.8;
          final effScore = isSharp ? math.max(normalized, base * 0.85) : normalized;
          if (effScore > bestScore) {
            bestScore = effScore;
            bestBase = base;
            bestSkirt = skirt;
            bestWideSkirt = wideSkirt;
            bestBin = b;
          }
        }

        final thresh = candidates.isEmpty ? maxMag * 0.11 : maxMag * 0.20;
        if (bestBin < 0 || bestScore < thresh) break;

        // In chord mode, interpolate on the untouched chord spectrum: an earlier voice's
        // suppression may have zeroed the flank of this peak, which skews the parabola.
        final rawHz = _parabolicBin(chordMode ? chordSpec : residual, bestBin) * sFreqPerBin;
        var hz = resolveSubharmonicRoot(rawHz);
        if (hz < rawHz * 0.7 &&
            candidates.any((ex) => (ex.hz - hz).abs() / math.min(ex.hz, hz) < 0.2)) {
          hz = rawHz;
        }

        if (hz >= 48.0 && hz <= 6500.0) {
          var rejectWeakSub = false;
          if (candidates.isNotEmpty && hz < 85.0) {
            final pLow = _peakNearHz(getLowMag(), hz, freqPerBin, 3);
            if (pLow.mag < maxMag * 0.22 && bestBase < maxMag * 0.22) {
              rejectWeakSub = true;
            }
          }
          // The 85 ms chord spectrum resolves voices a minor third apart, so allow closer ones.
          final minSep = chordMode ? 0.12 : bestScore < maxMag * 0.86 ? 0.22 : 0.08;
          final dup = candidates.any((ex) => (ex.hz - hz).abs() / math.min(ex.hz, hz) < minSep);
          final isStrongInd = bestBase >= bestSkirt * 4.2 && bestBase >= maxMag * 0.8;
          final isCleanWide = bestBase >= bestWideSkirt * 3.6 && bestBase >= maxMag * 0.55;
          final harmArt = candidates.any((ex) {
            final ratio = hz > ex.hz ? hz / ex.hz : ex.hz / hz;
            if (ratio >= 1.75 && ratio <= 2.75 && !isCleanWide && bestScore < maxMag * 0.78) {
              return true;
            }
            final nearestInt = ratio.round();
            final tol = nearestInt <= 3 ? 0.18 : 0.09;
            if (nearestInt < 2 || nearestInt > 6 || (ratio - nearestInt).abs() >= tol) {
              return false;
            }
            if (nearestInt >= 3 && isStrongInd) return false;
            return bestScore < maxMag * (nearestInt <= 3 ? 0.75 : 0.55);
          });

          if (!rejectWeakSub && !dup && !harmArt) {
            candidates.add(F0Candidate(hz, (bestScore / math.max(1e-6, maxMag)).clamp(0.0, 1.0)));
          }
        }
        suppressHarmonics(hz);
        final clearBins = chordMode ? math.max(2, lobeCapBins) : 2;
        for (var k = math.max(0, bestBin - clearBins);
            k <= math.min(residual.length - 1, bestBin + clearBins);
            k++) {
          residual[k] = 0.0;
        }
      }

      candidates.sort((a, b) => a.hz.compareTo(b.hz));
      frames.add(PitchFrame(
        timeSec: tSec,
        rms: rms,
        fastRms: fastRms,
        flatness: flat,
        isNoise: false,
        f0s: candidates,
      ));
    }

    final minNoiseSpanSec = math.max(0.024, hopSec * 2.1);
    double spanStart = -1.0;
    double spanFlatSum = 0.0;
    int spanCount = 0;
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].isNoise) {
        if (spanStart < 0.0) {
          spanStart = frames[i].timeSec;
          spanFlatSum = frames[i].flatness;
          spanCount = 1;
        } else {
          spanFlatSum += frames[i].flatness;
          spanCount++;
        }
      } else if (spanStart >= 0.0) {
        final endSec = frames[i].timeSec;
        if (endSec - spanStart >= minNoiseSpanSec) {
          noiseSpans.add(NoiseSpan(
            startSec: _round4(spanStart),
            endSec: _round4(endSec),
            flatness: (spanFlatSum / spanCount * 1000).roundToDouble() / 1000,
          ));
        }
        spanStart = -1.0;
      }
    }
    if (spanStart >= 0.0 && frames.isNotEmpty) {
      final endSec = frames.last.timeSec + hopSec;
      if (endSec - spanStart >= minNoiseSpanSec) {
        noiseSpans.add(NoiseSpan(
          startSec: _round4(spanStart),
          endSec: _round4(endSec),
          flatness: (spanFlatSum / spanCount * 1000).roundToDouble() / 1000,
        ));
      }
    }

    return (
      pitchFrames: frames,
      noiseSpans: noiseSpans,
      meanFlatness: activeCount > 0 ? flatSum / activeCount : 0.0,
      noiseRatio: activeCount > 0 ? noiseCount / activeCount : 0.0,
      peakDbfs: peakDbfs,
      rmsDbfs: rmsDbfs,
      hopSec: hopSec,
    );
  }

  /// Tracks common-fate frequency trajectories across frames + emits broadband noise tracks.
  static List<SoundSequenceTrack> _buildTracksFromFrames(
    List<PitchFrame> frames,
    List<NoiseSpan> noiseSpans,
    String waveRef,
    double totalDur,
  ) {
    final activeChains = <List<({double t, double hz, double rms})>>[];
    final finishedChains = <List<({double t, double hz, double rms})>>[];

    for (final fr in frames) {
      if (fr.isNoise || fr.f0s.isEmpty) {
        for (final ch in activeChains) {
          if (ch.length >= 2) finishedChains.add(ch);
        }
        activeChains.clear();
        continue;
      }

      final usedCand = List<bool>.filled(fr.f0s.length, false);
      final nextActive = <List<({double t, double hz, double rms})>>[];

      for (final ch in activeChains) {
        final last = ch.last;
        int bestIdx = -1;
        double bestRatioErr = 0.24; // ~3.7 semitones max frame jump
        for (var ci = 0; ci < fr.f0s.length; ci++) {
          if (usedCand[ci]) continue;
          final candHz = fr.f0s[ci].hz;
          final ratioErr = ((candHz / last.hz) - 1.0).abs();
          if (ratioErr < bestRatioErr) {
            bestRatioErr = ratioErr;
            bestIdx = ci;
          }
        }
        if (bestIdx >= 0) {
          usedCand[bestIdx] = true;
          ch.add((t: fr.timeSec, hz: fr.f0s[bestIdx].hz, rms: fr.rms));
          nextActive.add(ch);
        } else {
          if (ch.length >= 2) finishedChains.add(ch);
        }
      }

      for (var ci = 0; ci < fr.f0s.length; ci++) {
        if (!usedCand[ci] && nextActive.length < 4) {
          nextActive.add([(t: fr.timeSec, hz: fr.f0s[ci].hz, rms: fr.rms)]);
        }
      }
      activeChains
        ..clear()
        ..addAll(nextActive);
    }

    for (final ch in activeChains) {
      if (ch.length >= 2) finishedChains.add(ch);
    }

    // Group non-overlapping chains into up to 4 clean tracks sorted by mean pitch
    finishedChains.sort((a, b) => a.first.t.compareTo(b.first.t));
    final trackBuckets = <List<List<({double t, double hz, double rms})>>>[];
    for (final ch in finishedChains) {
      int target = -1;
      for (var ti = 0; ti < trackBuckets.length; ti++) {
        final lastEnd = trackBuckets[ti].last.last.t;
        final prevMean = trackBuckets[ti].last.map((p) => p.hz).reduce((a, b) => a + b) /
            trackBuckets[ti].last.length;
        final curMean = ch.map((p) => p.hz).reduce((a, b) => a + b) / ch.length;
        if (ch.first.t >= lastEnd - 0.005 && (curMean / prevMean - 1.0).abs() < 0.65) {
          target = ti;
          break;
        }
      }
      if (target >= 0) {
        trackBuckets[target].add(ch);
      } else if (trackBuckets.length < 4) {
        trackBuckets.add([ch]);
      }
    }

    final tracks = <SoundSequenceTrack>[];
    for (var ti = 0; ti < trackBuckets.length; ti++) {
      final bucket = trackBuckets[ti];
      final events = <SoundSequenceEvent>[];
      double peakRms = 0.0;
      for (final ch in bucket) {
        final startT = ch.first.t;
        final rawPts = ch.map((p) => SweepPoint(_round4(p.t - startT), _round4(p.hz))).toList();
        if (rawPts.length < 2) continue;
        final simplified = rdpSimplifySweep(rawPts, epsilon: 0.025);
        for (final p in ch) {
          if (p.rms > peakRms) peakRms = p.rms;
        }
        final envPts = <SweepPoint>[];
        if (ch.length >= 3) {
          double localPeak = 1e-6;
          for (final p in ch) {
            if (p.rms > localPeak) localPeak = p.rms;
          }
          final step = math.max(1, ch.length ~/ 12);
          for (var i = 0; i < ch.length; i += step) {
            envPts.add(SweepPoint(
              _round4(ch[i].t - startT),
              _round4((ch[i].rms / localPeak).clamp(0.02, 1.0)),
            ));
          }
        }
        events.add(SoundSequenceEvent(
          delaySec: _round4(startT),
          sweep: simplified,
          envelope: envPts.isEmpty ? null : envPts,
          releaseSec: 0.012,
        ));
      }
      if (events.isNotEmpty) {
        tracks.add(SoundSequenceTrack(
          id: 'track-${ti + 1}',
          name: ti == 0 ? 'Primary Pitch' : 'Harmonic Layer ${ti + 1}',
          kind: 'tone',
          wave: waveRef,
          level: (peakRms * 1.15).clamp(0.08, 0.72),
          events: events,
        ));
      }
    }

    if (noiseSpans.isNotEmpty && tracks.length < 4) {
      final noiseEvents = noiseSpans.map((sp) {
        final cHz = (sp.centerHz ?? 1400.0).clamp(120.0, 6200.0);
        final dur = math.max(0.03, sp.endSec - sp.startSec);
        return SoundSequenceEvent(
          delaySec: _round4(sp.startSec),
          sweep: [SweepPoint(0.0, _round4(cHz)), SweepPoint(_round4(dur), _round4(cHz))],
          releaseSec: 0.015,
        );
      }).toList();
      tracks.add(SoundSequenceTrack(
        id: 'noise-burst',
        name: 'Broadband Noise',
        kind: 'noise',
        wave: 'soft',
        level: 0.24,
        noise: SoundNoiseTrackConfig(
          centerHz: _round4(noiseSpans.first.centerHz ?? 1400.0),
          q: 1.2,
        ),
        events: noiseEvents,
      ));
    }

    if (tracks.isEmpty) {
      tracks.add(SoundSequenceTrack(
        id: 'track-1',
        name: 'Primary Pitch',
        kind: 'tone',
        wave: waveRef,
        level: 0.25,
        events: [
          SoundSequenceEvent(
            delaySec: 0.0,
            sweep: [SweepPoint(0.0, 440.0), SweepPoint(_round4(math.max(0.08, totalDur)), 440.0)],
            releaseSec: 0.015,
          )
        ],
      ));
    }
    return tracks;
  }

  static LfoShape _fitBestLfoShape(Float32List cycle) {
    final n = cycle.length;
    const shapes = LfoShape.values;
    var bestShape = LfoShape.triangle;
    var lowestError = double.infinity;
    final shiftStep = math.max(1, n ~/ 16);

    for (final shape in shapes) {
      for (var shift = 0; shift < n; shift += shiftStep) {
        var err = 0.0;
        for (var i = 0; i < n; i++) {
          final phase = ((i + shift) % n) / n;
          var target = 0.5;
          switch (shape) {
            case LfoShape.sine:
              target = 0.5 + 0.5 * math.sin(phase * 2.0 * math.pi);
              break;
            case LfoShape.triangle:
              target = phase < 0.5 ? phase * 2.0 : 2.0 - phase * 2.0;
              break;
            case LfoShape.sawtoothUp:
              target = phase;
              break;
            case LfoShape.sawtoothDown:
              target = 1.0 - phase;
              break;
            case LfoShape.square:
              target = phase < 0.5 ? 1.0 : 0.0;
              break;
          }
          final diff = cycle[i] - target;
          err += diff * diff;
        }
        if (err < lowestError) {
          lowestError = err;
          bestShape = shape;
        }
      }
    }
    return bestShape;
  }

  /// Detects periodic stationary LFO frequency wobble while filtering out songs, decay chirps & jumps.
  static ({LfoShape shape, double loHz, double hiHz, double periodSec})? _detectLfo(
    List<PitchFrame> frames, [
    double hopSec = 0.004,
  ]) {
    final valid = frames.where((f) => !f.isNoise && f.f0s.isNotEmpty).toList();
    if (valid.length < 24 || valid.length < frames.length * 0.78) return null;
    final silentFrames = frames.where((f) => f.rms < 0.004).length;
    if (frames.isNotEmpty && silentFrames / frames.length > 0.16) return null;

    final polyFrames = valid.where((f) => f.f0s.length > 1).length;
    if (polyFrames / valid.length > 0.14) return null;

    final maxStepGap = math.max(0.055, hopSec * 4.5);
    var jumpCount = 0;
    for (var i = 1; i < valid.length; i++) {
      if (valid[i].timeSec - valid[i - 1].timeSec > maxStepGap) return null;
      final logRatio =
          (math.log(valid[i].f0s.first.hz / math.max(1.0, valid[i - 1].f0s.first.hz)) /
                  math.ln2)
              .abs();
      if (logRatio > 0.55) jumpCount++;
    }
    if (jumpCount / valid.length > 0.12) return null;

    final sortedAllHz = valid.map((f) => f.f0s.first.hz).toList()..sort();
    final medAll = sortedAllHz[sortedAllHz.length ~/ 2];
    final headCount = math.max(6, (valid.length * 0.35).floor());
    final tailStart = math.max(0, valid.length - headCount);
    final headHz = valid.sublist(0, headCount).map((f) => f.f0s.first.hz).toList()..sort();
    final tailHz = valid.sublist(tailStart).map((f) => f.f0s.first.hz).toList()..sort();
    final medHeadHz = headHz[headHz.length ~/ 2];
    final medTailHz = tailHz[tailHz.length ~/ 2];
    if ((medTailHz - medHeadHz).abs() / math.max(1.0, medAll) > 0.28) return null;

    var meanT = 0.0;
    var meanHz = 0.0;
    for (final f in valid) {
      meanT += f.timeSec;
      meanHz += f.f0s.first.hz;
    }
    meanT /= valid.length;
    meanHz /= valid.length;
    var sTT = 0.0;
    var sTH = 0.0;
    var sHH = 0.0;
    for (final f in valid) {
      final dt0 = f.timeSec - meanT;
      final dh0 = f.f0s.first.hz - meanHz;
      sTT += dt0 * dt0;
      sTH += dt0 * dh0;
      sHH += dh0 * dh0;
    }
    if (sTT > 1e-6 && sHH > 1e-3) {
      final slope = sTH / sTT;
      final r2 = (sTH * sTH) / (sTT * sHH);
      final totalSpanSec = valid.last.timeSec - valid.first.timeSec;
      final trendRatio = (slope * totalSpanSec).abs() / math.max(1.0, medAll);
      if (r2 > 0.38 && trendRatio > 0.20) return null;
    }

    final rmsHeadCount = math.max(6, (valid.length * 0.4).floor());
    final rmsTailStart = math.max(0, (valid.length * 0.75).floor());
    final headRms = valid.sublist(0, rmsHeadCount).map((f) => f.fastRms).toList()..sort();
    final tailRms = valid.sublist(rmsTailStart).map((f) => f.fastRms).toList()..sort();
    final medHeadRms = headRms[headRms.length ~/ 2];
    final medTailRms = tailRms[tailRms.length ~/ 2];
    if (medHeadRms > 1e-4 && medTailRms < medHeadRms * 0.72) return null;

    final totalTime = valid.last.timeSec - valid.first.timeSec;
    if (totalTime < 0.25) return null;
    const dt = 0.004;
    final n = (totalTime / dt).floor();
    if (n < 50) return null;

    final series = Float32List(n);
    var ptr = 0;
    for (var i = 0; i < n; i++) {
      final t = valid.first.timeSec + i * dt;
      while (ptr < valid.length - 2 && valid[ptr + 1].timeSec < t) {
        ptr++;
      }
      final nextPtr = math.min(valid.length - 1, ptr + 1);
      final f0 = valid[ptr].f0s.first.hz;
      final f1 = valid[nextPtr].f0s.first.hz;
      final span = valid[nextPtr].timeSec - valid[ptr].timeSec;
      final alpha = span > 1e-6 ? ((t - valid[ptr].timeSec) / span).clamp(0.0, 1.0) : 0.0;
      series[i] = f0 * (1.0 - alpha) + f1 * alpha;
    }

    final smoothed = Float32List.fromList(series);
    for (var i = 2; i < n - 2; i++) {
      final win5 = [series[i - 2], series[i - 1], series[i], series[i + 1], series[i + 2]]
        ..sort();
      if ((series[i] - win5[2]).abs() / math.max(1.0, win5[2]) > 0.08) {
        smoothed[i] = win5[2];
      }
    }
    if (n >= 4) {
      if ((smoothed[0] - smoothed[2]).abs() / math.max(1.0, smoothed[2]) > 0.08) {
        smoothed[0] = smoothed[2];
      }
      if ((smoothed[1] - smoothed[2]).abs() / math.max(1.0, smoothed[2]) > 0.08) {
        smoothed[1] = smoothed[2];
      }
      if ((smoothed[n - 1] - smoothed[n - 3]).abs() / math.max(1.0, smoothed[n - 3]) > 0.08) {
        smoothed[n - 1] = smoothed[n - 3];
      }
    }

    final bodyEnd = (n * 0.8).floor();
    final bodySorted = smoothed.sublist(0, bodyEnd)..sort();
    final bodyLo = bodySorted[(bodySorted.length * 0.02).floor()];
    final bodyHi = bodySorted[(bodySorted.length * 0.98).floor()];
    var tailOutliers = 0;
    for (var i = bodyEnd; i < n; i++) {
      if (smoothed[i] > bodyHi * 1.28 || smoothed[i] < bodyLo * 0.72) tailOutliers++;
    }
    if (tailOutliers > math.max(3, (n - bodyEnd) * 0.25)) return null;

    final sortedSeries = smoothed.toList()..sort();
    final loHz = sortedSeries[math.min(n - 1, (n * 0.02).floor())];
    final hiHz = sortedSeries[math.max(0, (n * 0.98).floor())];
    var mean = 0.0;
    final trim = n >= 16 ? 2 : 0;
    for (var i = trim; i < n - trim; i++) {
      mean += smoothed[i];
    }
    mean /= math.max(1, n - trim * 2);
    final p10Hz = sortedSeries[(n * 0.1).floor()];
    final p90Hz = sortedSeries[(n * 0.9).floor()];
    if (hiHz / math.max(1.0, loHz) < 1.15 ||
        hiHz / math.max(1.0, loHz) > 10.0 ||
        p90Hz / math.max(1.0, p10Hz) < 1.12) {
      return null;
    }

    final centered = Float64List(n);
    var varSum = 0.0;
    for (var i = 0; i < n; i++) {
      final c = smoothed[i] - mean;
      centered[i] = c;
      varSum += c * c;
    }
    if (varSum < 1e-3) return null;

    final minLag = math.max(12, (0.08 / dt).floor());
    final maxLag = math.min((n * 0.55).floor(), (1.5 / dt).ceil());
    final ac = Float64List(maxLag + 1);
    for (var lag = minLag; lag <= maxLag; lag++) {
      var num = 0.0;
      var d1 = 0.0;
      var d2 = 0.0;
      for (var i = 0; i < n - lag; i++) {
        num += centered[i] * centered[i + lag];
        d1 += centered[i] * centered[i];
        d2 += centered[i + lag] * centered[i + lag];
      }
      final denom = math.sqrt(d1 * d2);
      ac[lag] = denom > 1e-9 ? num / denom : 0.0;
    }

    var bestLag = -1;
    var bestAc = 0.0;
    for (var lag = minLag + 1; lag < maxLag; lag++) {
      if (ac[lag] > ac[lag - 1] && ac[lag] >= ac[lag + 1] && ac[lag] > bestAc) {
        bestAc = ac[lag];
        bestLag = lag;
        if (bestAc >= 0.78) break;
      }
    }
    if (bestLag < 0 || bestAc < 0.66) return null;

    final periodSec = bestLag * dt;
    final cycleNorm = Float32List(bestLag);
    final counts = Uint16List(bestLag);
    for (var i = 0; i < n; i++) {
      final pIdx = i % bestLag;
      cycleNorm[pIdx] += (smoothed[i] - loHz) / math.max(1.0, hiHz - loHz);
      counts[pIdx]++;
    }
    for (var i = 0; i < bestLag; i++) {
      cycleNorm[i] /= math.max(1, counts[i]);
    }
    final shape = _fitBestLfoShape(cycleNorm);

    return (
      shape: shape,
      loHz: loHz.roundToDouble(),
      hiHz: hiHz.roundToDouble(),
      periodSec: _round4(periodSec),
    );
  }

  static AnalyzedSegment analyzeSingleSegment(
    Float32List samples,
    int sampleRate, {
    required String id,
    required String label,
    double startSec = 0.0,
    double? endSec,
    double silenceBeforeMs = 0.0,
    SegmentOrigin origin = SegmentOrigin.recording,
    TimingConfig timing = const TimingConfig(),
  }) {
    final safeEnd = endSec ?? (startSec + samples.length / sampleRate);
    final durSec = math.max(0.02, samples.length / sampleRate);
    final feat = _extractFeatures(samples, sampleRate);
    final waveMatch = _extractWavetable(samples, sampleRate, feat.pitchFrames);
    final quant = computeQuantizationMetrics(durSec, timing);
    final isNoise = feat.noiseRatio >= 0.68 &&
        feat.pitchFrames.where((f) => f.f0s.isNotEmpty).length < 4;
    final lfoDiag = !isNoise ? _detectLfo(feat.pitchFrames, feat.hopSec) : null;
    final customKey = getCustomWaveKey(id);
    final waveRef = waveMatch.useCustomWave ? customKey : waveMatch.bestWave;

    final timingBasis = SoundTimingBasis(
      fpsBasis: quant.fpsBasis,
      durationFrames: quant.lockToFps ? quant.framesCount.toDouble() : null,
      lockToFps: quant.lockToFps,
    );

    final customWaves =
        waveMatch.useCustomWave ? {customKey: waveMatch.extractedTable32} : null;
    final harmonicWaves = waveMatch.useCustomWave && waveMatch.extractedHarmonicSpec != null
        ? {customKey: waveMatch.extractedHarmonicSpec!}
        : null;

    late final SoundAsset asset;
    late final String classification;

    if (lfoDiag != null) {
      classification = 'lfo_loop';
      asset = SoundLoopAsset(
        id: id,
        name: label,
        wave: waveRef,
        level: 0.28,
        loopMode: 'lfo',
        customWaves: customWaves,
        harmonicWaves: harmonicWaves,
        timing: timingBasis,
        lfo: SoundLfoConfig(
          shape: lfoDiag.shape,
          loHz: lfoDiag.loHz,
          hiHz: lfoDiag.hiHz,
          rateHz: _round4(1.0 / lfoDiag.periodSec),
          periodSec: lfoDiag.periodSec,
          framesPerCycle: quant.lockToFps
              ? _round4(lfoDiag.periodSec * quant.fpsBasis)
              : null,
        ),
      );
    } else {
      classification = isNoise ? 'noise' : 'sequence';
      final tracks = _buildTracksFromFrames(
        feat.pitchFrames,
        feat.noiseSpans,
        waveRef,
        durSec,
      );
      asset = SoundSequenceAsset(
        id: id,
        name: label,
        durationSec: quant.lockToFps && quant.snapToFrame ? quant.snappedSec : _round4(durSec),
        scalable: true,
        customWaves: customWaves,
        harmonicWaves: harmonicWaves,
        timing: timingBasis,
        tracks: tracks,
      );
    }

    return AnalyzedSegment(
      id: id,
      label: label,
      origin: origin,
      exported: origin == SegmentOrigin.jsonImport,
      defaultLoop: lfoDiag != null,
      samples: samples,
      sampleRate: sampleRate,
      startSec: _round4(startSec),
      endSec: _round4(safeEnd),
      durationSec: _round4(durSec),
      silenceBeforeMs: silenceBeforeMs.roundToDouble(),
      peakDbfs: feat.peakDbfs,
      rmsDbfs: feat.rmsDbfs,
      isBroadbandNoise: isNoise,
      noiseRatio: _round4(feat.noiseRatio),
      meanFlatness: _round4(feat.meanFlatness),
      noiseSpans: feat.noiseSpans,
      pitchFrames: feat.pitchFrames,
      wavetable: waveMatch,
      detectedClassification: classification,
      quantization: quant,
      asset: asset,
    );
  }

  // -------------------- STFT + REPET + HPSS Separation --------------------

  static _StftData _computeStft(
    Float32List samples, {
    int fftSize = 1024,
    int hopSize = 256,
  }) {
    final nBins = fftSize ~/ 2 + 1;
    final nFrames =
        samples.length <= fftSize ? 1 : (samples.length - fftSize) ~/ hopSize + 1;
    final win = _hannWindow(fftSize);
    final total = nFrames * nBins;
    final stftReal = Float32List(total);
    final stftImag = Float32List(total);
    final stftMag = Float32List(total);
    final re = Float64List(fftSize);
    final im = Float64List(fftSize);

    for (var f = 0; f < nFrames; f++) {
      final offset = f * hopSize;
      for (var i = 0; i < fftSize; i++) {
        final s = offset + i < samples.length ? samples[offset + i] : 0.0;
        re[i] = s * win[i];
        im[i] = 0.0;
      }
      fftInPlace(re, im);
      final base = f * nBins;
      for (var k = 0; k < nBins; k++) {
        stftReal[base + k] = re[k];
        stftImag[base + k] = im[k];
        stftMag[base + k] = math.sqrt(re[k] * re[k] + im[k] * im[k]);
      }
    }

    return _StftData(
      fftSize: fftSize,
      hopSize: hopSize,
      nBins: nBins,
      nFrames: nFrames,
      sampleLen: samples.length,
      real: stftReal,
      imag: stftImag,
      mag: stftMag,
    );
  }

  static Float32List _reconstructMaskedStft(_StftData stft, Float32List mask) {
    final fftSize = stft.fftSize;
    final hopSize = stft.hopSize;
    final nBins = stft.nBins;
    final win = _hannWindow(fftSize);
    final out = Float32List(stft.sampleLen);
    final wNorm = Float32List(stft.sampleLen);
    final re = Float64List(fftSize);
    final im = Float64List(fftSize);

    for (var f = 0; f < stft.nFrames; f++) {
      final base = f * nBins;
      re[0] = stft.real[base] * mask[base];
      im[0] = 0.0;
      final nyq = nBins - 1;
      re[nyq] = stft.real[base + nyq] * mask[base + nyq];
      im[nyq] = 0.0;
      for (var k = 1; k < nyq; k++) {
        final w = mask[base + k];
        final r = stft.real[base + k] * w;
        final i = stft.imag[base + k] * w;
        re[k] = r;
        im[k] = i;
        re[fftSize - k] = r;
        im[fftSize - k] = -i;
      }
      ifftInPlace(re, im);
      final offset = f * hopSize;
      for (var i = 0; i < fftSize; i++) {
        final idx = offset + i;
        if (idx >= stft.sampleLen) break;
        final w = win[i];
        out[idx] += re[i] * w;
        wNorm[idx] += w * w;
      }
    }

    for (var i = 0; i < stft.sampleLen; i++) {
      if (wNorm[i] > 1e-6) out[i] /= wNorm[i];
    }
    return out;
  }

  static double _medianInPlace(Float32List buf, int len) {
    if (len <= 0) return 0.0;
    for (var i = 1; i < len; i++) {
      final key = buf[i];
      var j = i - 1;
      while (j >= 0 && buf[j] > key) {
        buf[j + 1] = buf[j];
        j--;
      }
      buf[j + 1] = key;
    }
    final mid = len >> 1;
    if ((len & 1) == 1) return buf[mid];
    return 0.5 * (buf[mid - 1] + buf[mid]);
  }

  static ({Float32List bgMask, Float32List fgMask, double periodSec, double confidence})?
      _repetSeparate(
    _StftData stft,
    int sampleRate,
  ) {
    final secPerFrame = stft.hopSize / sampleRate;
    final minLag = math.max(4, (0.14 / secPerFrame).round());
    final maxLag = math.min(stft.nFrames ~/ 2, (1.8 / secPerFrame).round());
    if (maxLag <= minLag + 2 || stft.nFrames < 16) return null;

    final hzPerBin = sampleRate / stft.fftSize;
    final minBin = math.max(1, (80.0 / hzPerBin).floor());
    final maxBin = math.min(stft.nBins - 1, (5500.0 / hzPerBin).ceil());
    final usedBins = math.max(1, maxBin - minBin + 1);

    final feats = Float32List(stft.nFrames * usedBins);
    final norms = Float32List(stft.nFrames);
    for (var f = 0; f < stft.nFrames; f++) {
      final mBase = f * stft.nBins;
      final fBase = f * usedBins;
      double sq = 0.0;
      for (var b = 0; b < usedBins; b++) {
        final v = math.log(1.0 + stft.mag[mBase + minBin + b] * 8.0);
        feats[fBase + b] = v;
        sq += v * v;
      }
      norms[f] = math.max(1e-6, math.sqrt(sq));
    }

    final frameStride = stft.nFrames > 1200
        ? 3
        : stft.nFrames > 500
            ? 2
            : 1;
    final lagStep = maxLag - minLag > 180 ? 2 : 1;

    double evalLag(int lag) {
      double acc = 0.0;
      int cnt = 0;
      final limit = stft.nFrames - lag;
      for (var f = 0; f < limit; f += frameStride) {
        final a = f * usedBins;
        final b = (f + lag) * usedBins;
        double dot = 0.0;
        for (var k = 0; k < usedBins; k++) {
          dot += feats[a + k] * feats[b + k];
        }
        acc += dot / (norms[f] * norms[f + lag]);
        cnt++;
      }
      return cnt > 0 ? acc / cnt : 0.0;
    }

    final beatSpec = Float64List(maxLag + 1);
    double sumSim = 0.0;
    int simCnt = 0;
    for (var lag = minLag; lag <= maxLag; lag += lagStep) {
      final s = evalLag(lag);
      beatSpec[lag] = s;
      sumSim += s;
      simCnt++;
    }
    if (lagStep > 1) {
      for (var lag = minLag + 1; lag < maxLag; lag += 2) {
        beatSpec[lag] = 0.5 * (beatSpec[lag - 1] + beatSpec[math.min(maxLag, lag + 1)]);
      }
    }

    int bestLag = minLag;
    double bestSim = -1.0;
    for (var lag = minLag + 1; lag < maxLag; lag++) {
      if (beatSpec[lag] >= beatSpec[lag - 1] &&
          beatSpec[lag] >= beatSpec[lag + 1] &&
          beatSpec[lag] > bestSim) {
        bestSim = beatSpec[lag];
        bestLag = lag;
      }
    }
    if (bestSim < 0.0) bestSim = beatSpec[minLag];

    if (lagStep > 1 || frameStride > 1) {
      final lo = math.max(minLag, bestLag - 2);
      final hi = math.min(maxLag, bestLag + 2);
      var refinedLag = bestLag;
      var refinedScore = -1.0;
      for (var lag = lo; lag <= hi; lag++) {
        final s = evalLag(lag);
        beatSpec[lag] = s;
        if (s > refinedScore) {
          refinedScore = s;
          refinedLag = lag;
        }
      }
      bestLag = refinedLag;
      bestSim = refinedScore;
    }

    final halfLag = (bestLag * 0.5).round();
    if (halfLag >= minLag && beatSpec[halfLag] > bestSim * 0.93) {
      bestLag = halfLag;
      bestSim = beatSpec[halfLag];
    }

    final avgSim = simCnt > 0 ? sumSim / simCnt : 0.0;
    final conf = math.max(0.0, bestSim - avgSim);
    if (bestSim < 0.68 || conf < 0.045) return null;

    final total = stft.nFrames * stft.nBins;
    final bgMask = Float32List(total);
    final fgMask = Float32List(total);
    final scratch = Float32List((stft.nFrames ~/ bestLag) + 3);

    for (var pos = 0; pos < bestLag; pos++) {
      for (var b = 0; b < stft.nBins; b++) {
        var len = 0;
        for (var f = pos; f < stft.nFrames; f += bestLag) {
          scratch[len++] = stft.mag[f * stft.nBins + b];
        }
        final bgMed = _medianInPlace(scratch, len);
        final bgCap = bgMed * 1.08;
        for (var f = pos; f < stft.nFrames; f += bestLag) {
          final idx = f * stft.nBins + b;
          final v = stft.mag[idx];
          final bg = math.min(bgCap, v);
          final fg = math.max(0.0, v - bg);
          final bg2 = bg * bg;
          final fg2 = fg * fg;
          final denom = bg2 + fg2 + 1e-12;
          bgMask[idx] = bg2 / denom;
          fgMask[idx] = fg2 / denom;
        }
      }
    }

    return (
      bgMask: bgMask,
      fgMask: fgMask,
      periodSec: bestLag * secPerFrame,
      confidence: conf,
    );
  }

  static ({Float32List harmMask, Float32List percMask, double harmonicRatio}) _hpssSeparate(
    _StftData stft, {
    Float32List? fgMask,
    int timeKernel = 13,
    int freqKernel = 15,
  }) {
    final tRad = timeKernel >> 1;
    final fRad = freqKernel >> 1;
    final total = stft.nFrames * stft.nBins;
    final harmMask = Float32List(total);
    final percMask = Float32List(total);
    final tBuf = Float32List(timeKernel);
    final fBuf = Float32List(freqKernel);
    double totalH = 0.0;
    double totalP = 0.0;

    for (var f = 0; f < stft.nFrames; f++) {
      final base = f * stft.nBins;
      for (var b = 0; b < stft.nBins; b++) {
        var tLen = 0;
        final tStart = math.max(0, f - tRad);
        final tEnd = math.min(stft.nFrames - 1, f + tRad);
        for (var tf = tStart; tf <= tEnd; tf++) {
          final idx = tf * stft.nBins + b;
          tBuf[tLen++] = stft.mag[idx] * (fgMask != null ? fgMask[idx] : 1.0);
        }
        final hVal = _medianInPlace(tBuf, tLen);

        var fLen = 0;
        final bStart = math.max(0, b - fRad);
        final bEnd = math.min(stft.nBins - 1, b + fRad);
        for (var fb = bStart; fb <= bEnd; fb++) {
          final idx = base + fb;
          fBuf[fLen++] = stft.mag[idx] * (fgMask != null ? fgMask[idx] : 1.0);
        }
        final pVal = _medianInPlace(fBuf, fLen);

        final h2 = hVal * hVal;
        final p2 = pVal * pVal;
        final denom = h2 + p2 + 1e-12;
        final outer = fgMask != null ? fgMask[base + b] : 1.0;
        final wh = h2 / denom;
        harmMask[base + b] = outer * wh;
        percMask[base + b] = outer * (1.0 - wh);
        final m = stft.mag[base + b] * outer;
        totalH += m * wh;
        totalP += m * (1.0 - wh);
      }
    }
    return (
      harmMask: harmMask,
      percMask: percMask,
      harmonicRatio: totalH / math.max(1e-9, totalH + totalP),
    );
  }

  /// Disentangles long overlapping gameplay recordings using valley/regime slicing + REPET + HPSS.
  static List<AnalyzedSegment> disentangleContinuousCapture(
    Float32List samples,
    int sampleRate, {
    String baseId = 'captured-sound-untangle',
    SegmentOrigin origin = SegmentOrigin.recording,
    TimingConfig timing = const TimingConfig(),
  }) {
    final frameLen = math.max(128, (sampleRate * 0.01).round());
    final frameCount = samples.length ~/ frameLen;
    if (frameCount < 30) {
      return [
        analyzeSingleSegment(
          samples,
          sampleRate,
          id: '$baseId-1',
          label: 'Sound Cue 1',
          startSec: 0.0,
          endSec: samples.length / sampleRate,
          origin: origin,
          timing: timing,
        )
      ];
    }

    final frameRms = Float32List(frameCount);
    double globalPeak = 0.0;
    for (var f = 0; f < frameCount; f++) {
      final start = f * frameLen;
      double sumSq = 0.0;
      for (var i = 0; i < frameLen; i++) {
        final s = samples[start + i];
        sumSq += s * s;
        if (s.abs() > globalPeak) globalPeak = s.abs();
      }
      frameRms[f] = math.sqrt(sumSq / frameLen);
    }

    final valleyThresh = math.max(0.028, globalPeak * 0.065);
    final rawRanges = <({int startFrame, int endFrame})>[];
    var f = 0;
    while (f < frameCount) {
      while (f < frameCount && frameRms[f] < valleyThresh) {
        f++;
      }
      if (f >= frameCount) break;
      final segStart = f;
      var segEnd = f;
      while (f < frameCount) {
        if (frameRms[f] >= valleyThresh) {
          segEnd = f + 1;
          f++;
        } else {
          var gapEnd = f;
          while (gapEnd < frameCount && frameRms[gapEnd] < valleyThresh) {
            gapEnd++;
          }
          if (gapEnd - f >= 4) break;
          f = gapEnd;
        }
      }
      if (segEnd - segStart >= 5) {
        rawRanges.add((startFrame: segStart, endFrame: segEnd));
      }
    }

    final macroRanges = <({int startFrame, int endFrame})>[];
    for (final r in rawRanges) {
      if (macroRanges.isNotEmpty) {
        final prev = macroRanges.last;
        final gapFrames = r.startFrame - prev.endFrame;
        final prevLen = prev.endFrame - prev.startFrame;
        final curLen = r.endFrame - r.startFrame;
        if (gapFrames <= 19 && prevLen < 460 && curLen < 240) {
          macroRanges[macroRanges.length - 1] =
              (startFrame: prev.startFrame, endFrame: r.endFrame);
          continue;
        }
      }
      macroRanges.add(r);
    }
    if (macroRanges.isEmpty) {
      macroRanges.add((startFrame: 0, endFrame: frameCount));
    }

    final subSections = <({int startFrame, int endFrame})>[];
    const winFrames = 100;
    const hopFrames = 25;
    final regimeWin = _hannWindow(1024);

    for (final macro in macroRanges) {
      if (macro.endFrame - macro.startFrame < 560) {
        subSections.add(macro);
        continue;
      }
      final winStats = <({int centerFrame, double floorRms, double centroidHz})>[];
      for (var wf = macro.startFrame; wf + winFrames <= macro.endFrame; wf += hopFrames) {
        final sliceRms = frameRms.sublist(wf, wf + winFrames)..sort();
        final floorRms = sliceRms[(sliceRms.length * 0.2).floor()];
        final centerSample = ((wf + winFrames / 2) * frameLen).floor();
        final spec = _computeMagSpectrum(samples, centerSample, regimeWin);
        var cNum = 0.0;
        var cDen = 0.0;
        final hzPerBin = sampleRate / 1024.0;
        for (var b = 2; b < spec.length; b++) {
          final hz = b * hzPerBin;
          if (hz > 6000.0) break;
          final p = spec[b] * spec[b];
          cNum += hz * p;
          cDen += p;
        }
        final centroidHz = cDen > 1e-12 ? cNum / cDen : 500.0;
        winStats.add((
          centerFrame: wf + (winFrames ~/ 2),
          floorRms: floorRms,
          centroidHz: centroidHz,
        ));
      }

      final splitPoints = <int>[macro.startFrame];
      for (var wi = 3; wi < winStats.length - 3; wi++) {
        final before = winStats.sublist(math.max(0, wi - 4), wi);
        final after = winStats.sublist(wi, math.min(winStats.length, wi + 4));
        final fbList = before.map((s) => s.floorRms).toList()..sort();
        final faList = after.map((s) => s.floorRms).toList()..sort();
        final cbList = before.map((s) => s.centroidHz).toList()..sort();
        final caList = after.map((s) => s.centroidHz).toList()..sort();
        final floorBefore = fbList[fbList.length ~/ 2];
        final floorAfter = faList[faList.length ~/ 2];
        final centBefore = cbList[cbList.length ~/ 2];
        final centAfter = caList[caList.length ~/ 2];
        final floorShift =
            (math.log(math.max(1e-4, floorAfter) / math.max(1e-4, floorBefore))).abs();
        final pitchShift =
            (math.log(math.max(60.0, centAfter) / math.max(60.0, centBefore)) / math.ln2).abs();
        if (floorShift > 0.56 || (pitchShift > 0.95 && floorShift > 0.22)) {
          final cand = winStats[wi].centerFrame;
          if (cand - splitPoints.last >= 320 && macro.endFrame - cand >= 200) {
            var minF = cand;
            var minR = double.infinity;
            for (var sf = math.max(macro.startFrame, cand - 15);
                sf <= math.min(macro.endFrame - 1, cand + 15);
                sf++) {
              if (frameRms[sf] < minR) {
                minR = frameRms[sf];
                minF = sf;
              }
            }
            splitPoints.add(minF);
          }
        }
      }
      splitPoints.add(macro.endFrame);
      for (var si = 0; si < splitPoints.length - 1; si++) {
        subSections.add((startFrame: splitPoints[si], endFrame: splitPoints[si + 1]));
      }
    }

    double computeRms(Float32List buf) {
      double s = 0.0;
      for (var i = 0; i < buf.length; i++) {
        s += buf[i] * buf[i];
      }
      return math.sqrt(s / math.max(1, buf.length));
    }

    final out = <AnalyzedSegment>[];
    var cueIdx = 1;

    for (var si = 0; si < subSections.length && out.length < 48; si++) {
      final sec = subSections[si];
      final startSample = sec.startFrame * frameLen;
      final endSample = math.min(samples.length, sec.endFrame * frameLen);
      final secSamples = Float32List.sublistView(samples, startSample, endSample);
      final secDur = secSamples.length / sampleRate;
      final secStartSec = startSample / sampleRate;

      final secRmsSorted = frameRms.sublist(sec.startFrame, sec.endFrame)..sort();
      final p10Amp = secRmsSorted.isNotEmpty
          ? secRmsSorted[(secRmsSorted.length * 0.1).floor()]
          : 0.0;
      final floorAmp = secRmsSorted.isNotEmpty
          ? secRmsSorted[(secRmsSorted.length * 0.2).floor()]
          : 0.0;
      final p90Amp = secRmsSorted.isNotEmpty
          ? secRmsSorted[(secRmsSorted.length * 0.9).floor()]
          : 0.0;
      final hasContinuousFloor = p10Amp > math.max(0.03, floorAmp * 0.55);
      final hasMixedBgAndFg =
          secDur >= 1.5 && hasContinuousFloor && floorAmp > 0.035 && p90Amp > floorAmp * 1.42;

      final stft = secDur >= 1.5 ? _computeStft(secSamples) : null;
      final repet = stft != null ? _repetSeparate(stft, sampleRate) : null;
      final bgPcm = (stft != null && repet != null)
          ? _reconstructMaskedStft(stft, repet.bgMask)
          : null;
      final fgPcm = (stft != null && repet != null)
          ? _reconstructMaskedStft(stft, repet.fgMask)
          : null;
      final bgRms = bgPcm != null ? computeRms(bgPcm) : 0.0;
      final fgRms = fgPcm != null ? computeRms(fgPcm) : 0.0;
      final hasStationaryBg = repet != null &&
          bgRms > 0.02 &&
          fgRms > 0.018 &&
          ((p10Amp >= 0.048 && repet.confidence >= 0.055) ||
              (repet.confidence >= 0.135 && bgRms >= fgRms * 0.75));

      if (hasStationaryBg && bgPcm != null && fgPcm != null) {
        final clipSamples = math.min(
          bgPcm.length,
          math.max((sampleRate * 1.5).round(), (repet.periodSec * sampleRate * 4).round()),
        );
        out.add(analyzeSingleSegment(
          Float32List.sublistView(bgPcm, 0, clipSamples),
          sampleRate,
          id: '$baseId-${cueIdx++}',
          label: 'Sec ${si + 1} · BG Loop REPET (${secStartSec.toStringAsFixed(1)}s)',
          startSec: secStartSec,
          endSec: secStartSec + clipSamples / sampleRate,
          origin: origin,
          timing: timing,
        ));

        double fgPeak = 0.0;
        for (var i = 0; i < fgPcm.length; i++) {
          final a = fgPcm[i].abs();
          if (a > fgPeak) fgPeak = a;
        }
        final fgGateDb = _ampToDbfs(fgPeak * 0.22).clamp(-30.0, -14.0);
        final fgEvents = segmentAudioBuffer(
          fgPcm,
          sampleRate,
          options: SegmentationOptions(
            silenceThresholdDbfs: fgGateDb,
            minSilenceGapMs: 55,
            minSegmentMs: 55,
            adaptiveGate: false,
          ),
        );
        final ranked = fgEvents
            .map((ev) => (ev: ev, rms: computeRms(ev.samples)))
            .where((x) => x.rms > math.max(0.025, bgRms * 0.35))
            .toList()
          ..sort((a, b) => (b.rms * b.ev.samples.length).compareTo(a.rms * a.ev.samples.length));
        final picked = ranked.take(3).toList()
          ..sort((a, b) => a.ev.startSec.compareTo(b.ev.startSec));

        var melCount = 0;
        var burstCount = 0;
        for (final item in picked) {
          if (out.length >= 48) break;
          final ev = item.ev;
          final evGlobalStart = secStartSec + ev.startSec;
          final evSamples = ev.samples;
          final useHpss = evSamples.length >= (sampleRate * 0.08).round();
          if (!useHpss) {
            melCount++;
            out.add(analyzeSingleSegment(
              evSamples,
              sampleRate,
              id: '$baseId-${cueIdx++}',
              label: 'Sec ${si + 1} · FG Melody $melCount (${evGlobalStart.toStringAsFixed(1)}s)',
              startSec: evGlobalStart,
              endSec: evGlobalStart + evSamples.length / sampleRate,
              origin: origin,
              timing: timing,
            ));
            continue;
          }
          final evStft = _computeStft(evSamples);
          final hpss = _hpssSeparate(evStft);
          final harmPcm = _reconstructMaskedStft(evStft, hpss.harmMask);
          final percPcm = _reconstructMaskedStft(evStft, hpss.percMask);
          final hRms = computeRms(harmPcm);
          final pRms = computeRms(percPcm);

          if (hpss.harmonicRatio >= 0.54 || hRms >= pRms * 1.18) {
            melCount++;
            out.add(analyzeSingleSegment(
              hpss.harmonicRatio >= 0.85 ? evSamples : harmPcm,
              sampleRate,
              id: '$baseId-${cueIdx++}',
              label: 'Sec ${si + 1} · FG Melody $melCount (${evGlobalStart.toStringAsFixed(1)}s)',
              startSec: evGlobalStart,
              endSec: evGlobalStart + evSamples.length / sampleRate,
              origin: origin,
              timing: timing,
            ));
          } else if (hpss.harmonicRatio <= 0.34 || pRms >= hRms * 1.45) {
            burstCount++;
            out.add(analyzeSingleSegment(
              hpss.harmonicRatio <= 0.15 ? evSamples : percPcm,
              sampleRate,
              id: '$baseId-${cueIdx++}',
              label: 'Sec ${si + 1} · FG Burst $burstCount (${evGlobalStart.toStringAsFixed(1)}s)',
              startSec: evGlobalStart,
              endSec: evGlobalStart + evSamples.length / sampleRate,
              origin: origin,
              timing: timing,
            ));
          } else {
            if (hRms > 0.028) {
              melCount++;
              out.add(analyzeSingleSegment(
                harmPcm,
                sampleRate,
                id: '$baseId-${cueIdx++}',
                label: 'Sec ${si + 1} · FG Melody $melCount (${evGlobalStart.toStringAsFixed(1)}s)',
                startSec: evGlobalStart,
                endSec: evGlobalStart + evSamples.length / sampleRate,
                origin: origin,
                timing: timing,
              ));
            }
            if (pRms > 0.032 && out.length < 48) {
              burstCount++;
              out.add(analyzeSingleSegment(
                percPcm,
                sampleRate,
                id: '$baseId-${cueIdx++}',
                label: 'Sec ${si + 1} · FG Burst $burstCount (${evGlobalStart.toStringAsFixed(1)}s)',
                startSec: evGlobalStart,
                endSec: evGlobalStart + evSamples.length / sampleRate,
                origin: origin,
                timing: timing,
              ));
            }
          }
        }
        continue;
      }

      if (!hasMixedBgAndFg) {
        out.add(analyzeSingleSegment(
          secSamples,
          sampleRate,
          id: '$baseId-${cueIdx++}',
          label: 'Section ${si + 1} (${secStartSec.toStringAsFixed(1)}s–${(secStartSec + secDur).toStringAsFixed(1)}s)',
          startSec: secStartSec,
          endSec: secStartSec + secDur,
          origin: origin,
          timing: timing,
        ));
        continue;
      }

      // Fallback when non-periodic continuous floor has overlaid foreground spikes
      var bestQuietStart = -1;
      var bestQuietEnd = -1;
      var qStart = -1;
      for (var rf = sec.startFrame; rf < sec.endFrame; rf++) {
        if (frameRms[rf] <= floorAmp * 1.32) {
          if (qStart < 0) qStart = rf;
        } else {
          if (qStart >= 0 && rf - qStart > bestQuietEnd - bestQuietStart) {
            bestQuietStart = qStart;
            bestQuietEnd = rf;
          }
          qStart = -1;
        }
      }
      if (qStart >= 0 && sec.endFrame - qStart > bestQuietEnd - bestQuietStart) {
        bestQuietStart = qStart;
        bestQuietEnd = sec.endFrame;
      }
      if (bestQuietEnd - bestQuietStart >= 45) {
        final padF = math.min(6, (bestQuietEnd - bestQuietStart) ~/ 6);
        final qS = (bestQuietStart + padF) * frameLen;
        final qE = math.min(samples.length, (bestQuietEnd - padF) * frameLen);
        out.add(analyzeSingleSegment(
          Float32List.sublistView(samples, qS, qE),
          sampleRate,
          id: '$baseId-${cueIdx++}',
          label: 'Sec ${si + 1} · BG Solo (${(qS / sampleRate).toStringAsFixed(1)}s)',
          startSec: qS / sampleRate,
          endSec: qE / sampleRate,
          origin: origin,
          timing: timing,
        ));
      }

      final burstRaw = <({int sF, int eF, double peak})>[];
      var bStart = -1;
      var bPeak = 0.0;
      for (var rf = sec.startFrame; rf < sec.endFrame; rf++) {
        if (frameRms[rf] > floorAmp * 1.45) {
          if (bStart < 0) {
            bStart = rf;
            bPeak = frameRms[rf];
          } else if (frameRms[rf] > bPeak) {
            bPeak = frameRms[rf];
          }
        } else if (bStart >= 0) {
          if (rf - bStart >= 4) burstRaw.add((sF: bStart, eF: rf, peak: bPeak));
          bStart = -1;
        }
      }
      if (bStart >= 0 && sec.endFrame - bStart >= 4) {
        burstRaw.add((sF: bStart, eF: sec.endFrame, peak: bPeak));
      }

      final mergedBursts = <({int sF, int eF, double peak})>[];
      for (final b in burstRaw) {
        if (mergedBursts.isNotEmpty && b.sF - mergedBursts.last.eF <= 12) {
          final prev = mergedBursts.last;
          mergedBursts[mergedBursts.length - 1] =
              (sF: prev.sF, eF: b.eF, peak: math.max(prev.peak, b.peak));
        } else {
          mergedBursts.add(b);
        }
      }
      mergedBursts.sort((a, b) =>
          (b.peak * (b.eF - b.sF)).compareTo(a.peak * (a.eF - a.sF)));
      final pickedBursts = mergedBursts.take(2).toList()
        ..sort((a, b) => a.sF.compareTo(b.sF));

      final padSamples = (sampleRate * 0.015).round();
      for (var bi = 0; bi < pickedBursts.length && out.length < 48; bi++) {
        final b = pickedBursts[bi];
        final bS = math.max(0, b.sF * frameLen - padSamples);
        final bE = math.min(samples.length, b.eF * frameLen + padSamples);
        final bClip = Float32List.sublistView(samples, bS, bE);
        if (bClip.length >= (sampleRate * 0.08).round()) {
          final bStft = _computeStft(bClip);
          final hpss = _hpssSeparate(bStft);
          final emitHarm = hpss.harmonicRatio >= 0.4;
          final iso = _reconstructMaskedStft(bStft, emitHarm ? hpss.harmMask : hpss.percMask);
          out.add(analyzeSingleSegment(
            iso,
            sampleRate,
            id: '$baseId-${cueIdx++}',
            label: 'Sec ${si + 1} · FG ${emitHarm ? 'Melody' : 'SFX'} ${bi + 1} (${(bS / sampleRate).toStringAsFixed(1)}s)',
            startSec: bS / sampleRate,
            endSec: bE / sampleRate,
            origin: origin,
            timing: timing,
          ));
        } else {
          out.add(analyzeSingleSegment(
            bClip,
            sampleRate,
            id: '$baseId-${cueIdx++}',
            label: 'Sec ${si + 1} · FG SFX ${bi + 1} (${(bS / sampleRate).toStringAsFixed(1)}s)',
            startSec: bS / sampleRate,
            endSec: bE / sampleRate,
            origin: origin,
            timing: timing,
          ));
        }
      }
    }

    return out.take(48).toList();
  }

  static AnalyzedSegment? extractTimeSliceAsSegment(
    AnalyzedSegment source,
    double sliceStartSec,
    double sliceEndSec, {
    required String id,
    required String label,
    TimingConfig timing = const TimingConfig(),
  }) {
    final s0 = (sliceStartSec.clamp(0.0, source.durationSec) * source.sampleRate).floor();
    final s1 = (sliceEndSec.clamp(0.0, source.durationSec) * source.sampleRate).ceil();
    if (s1 - s0 < (source.sampleRate * 0.02).round()) return null;
    return analyzeSingleSegment(
      Float32List.sublistView(source.samples, s0, s1),
      source.sampleRate,
      id: id,
      label: label,
      startSec: source.startSec + sliceStartSec,
      endSec: source.startSec + sliceEndSec,
      origin: source.origin,
      timing: timing,
    );
  }

  static AnalyzedSegment? extractTrackAsSegment(
    AnalyzedSegment source,
    String trackId, {
    required String id,
    required String label,
  }) {
    final asset = source.asset;
    if (asset is! SoundSequenceAsset) return null;
    final trIdx = asset.tracks.indexWhere((t) => t.id == trackId);
    if (trIdx < 0) return null;
    final tr = asset.tracks[trIdx];
    final isolatedAsset = SoundSequenceAsset(
      id: id,
      name: label,
      durationSec: asset.durationSec,
      scalable: asset.scalable,
      customWaves: asset.customWaves,
      harmonicWaves: asset.harmonicWaves,
      timing: asset.timing,
      tracks: [tr],
    );
    return AnalyzedSegment(
      id: id,
      label: label,
      origin: source.origin,
      exported: false,
      defaultLoop: false,
      samples: source.samples,
      sampleRate: source.sampleRate,
      startSec: source.startSec,
      endSec: source.endSec,
      durationSec: source.durationSec,
      silenceBeforeMs: 0.0,
      peakDbfs: source.peakDbfs,
      rmsDbfs: source.rmsDbfs,
      isBroadbandNoise: tr.kind == 'noise',
      noiseRatio: source.noiseRatio,
      meanFlatness: source.meanFlatness,
      noiseSpans: source.noiseSpans,
      pitchFrames: source.pitchFrames,
      wavetable: source.wavetable,
      detectedClassification: tr.kind == 'noise' ? 'noise' : 'sequence',
      quantization: source.quantization,
      asset: isolatedAsset,
    );
  }

  static AnalyzedSegment createSegmentFromSoundAsset(
    SoundAsset asset, {
    required String id,
    required String label,
    SegmentOrigin origin = SegmentOrigin.jsonImport,
    int sampleRate = 48000,
  }) {
    final pcm = SoundEngineOfflineSynth.renderAsset(asset, sampleRate: sampleRate);
    final dur = pcm.length / sampleRate;
    final feat = _extractFeatures(pcm, sampleRate);
    final waveMatch = _extractWavetable(pcm, sampleRate, feat.pitchFrames);
    final timingCfg = TimingConfig(
      mode: (asset.timing?.lockToFps ?? true) ? TimingMode.fixed : TimingMode.variable,
      fpsBasis: asset.timing?.fpsBasis ?? kSimFps,
      snapToFrame: true,
    );
    return AnalyzedSegment(
      id: id,
      label: label.isNotEmpty ? label : asset.name,
      origin: origin,
      exported: origin == SegmentOrigin.jsonImport,
      defaultLoop: asset is SoundLoopAsset,
      samples: pcm,
      sampleRate: sampleRate,
      startSec: 0.0,
      endSec: _round4(dur),
      durationSec: _round4(dur),
      silenceBeforeMs: 0.0,
      peakDbfs: feat.peakDbfs,
      rmsDbfs: feat.rmsDbfs,
      isBroadbandNoise: false,
      noiseRatio: feat.noiseRatio,
      meanFlatness: feat.meanFlatness,
      noiseSpans: feat.noiseSpans,
      pitchFrames: feat.pitchFrames,
      wavetable: waveMatch,
      detectedClassification: asset is SoundLoopAsset ? 'lfo_loop' : 'sequence',
      quantization: computeQuantizationMetrics(dur, timingCfg),
      asset: asset,
    );
  }

  static AnalyzedSegment updateSegmentTimingAndWave(
    AnalyzedSegment seg,
    TimingConfig timing,
    String? selectedWave,
  ) {
    final quant = computeQuantizationMetrics(seg.durationSec, timing);
    final customKey = getCustomWaveKey(seg.id);
    final resolvedWave = (selectedWave == null || selectedWave == 'auto')
        ? (seg.wavetable.useCustomWave ? customKey : seg.wavetable.bestWave)
        : selectedWave;
    final timingBasis = SoundTimingBasis(
      fpsBasis: quant.fpsBasis,
      durationFrames: quant.lockToFps ? quant.framesCount.toDouble() : null,
      lockToFps: quant.lockToFps,
    );

    final isCustom = resolvedWave == customKey || resolvedWave.startsWith('captured-wave-');
    final customWaves =
        isCustom ? {resolvedWave: seg.wavetable.extractedTable32} : null;
    final harmonicWaves = isCustom && seg.wavetable.extractedHarmonicSpec != null
        ? {resolvedWave: seg.wavetable.extractedHarmonicSpec!}
        : null;

    final asset = seg.asset;
    late final SoundAsset nextAsset;
    if (asset is SoundSequenceAsset) {
      nextAsset = SoundSequenceAsset(
        id: asset.id,
        name: asset.name,
        durationSec:
            quant.lockToFps && quant.snapToFrame ? quant.snappedSec : _round4(seg.durationSec),
        scalable: asset.scalable,
        customWaves: customWaves ?? asset.customWaves,
        harmonicWaves: harmonicWaves ?? asset.harmonicWaves,
        timing: timingBasis,
        tracks: asset.tracks
            .map((t) => SoundSequenceTrack(
                  id: t.id,
                  name: t.name,
                  kind: t.kind,
                  wave: t.kind == 'noise' ? t.wave : resolvedWave,
                  level: t.level,
                  noise: t.noise,
                  events: t.events,
                ))
            .toList(),
      );
    } else {
      final loop = asset as SoundLoopAsset;
      nextAsset = SoundLoopAsset(
        id: loop.id,
        name: loop.name,
        wave: resolvedWave,
        level: loop.level,
        loopMode: loop.loopMode,
        customWaves: customWaves ?? loop.customWaves,
        harmonicWaves: harmonicWaves ?? loop.harmonicWaves,
        timing: timingBasis,
        lfo: loop.lfo != null
            ? SoundLfoConfig(
                shape: loop.lfo!.shape,
                loHz: loop.lfo!.loHz,
                hiHz: loop.lfo!.hiHz,
                rateHz: loop.lfo!.rateHz,
                periodSec: loop.lfo!.periodSec,
                framesPerCycle: quant.lockToFps && loop.lfo!.periodSec != null
                    ? _round4(loop.lfo!.periodSec! * quant.fpsBasis)
                    : null,
              )
            : null,
        pattern: loop.pattern,
      );
    }

    return seg.copyWith(
      exported: false,
      quantization: quant,
      asset: nextAsset,
    );
  }
}

class _YinScratch {
  final re1024 = Float64List(1024);
  final im1024 = Float64List(1024);
  final cRe1024 = Float64List(1024);
  final cIm1024 = Float64List(1024);

  final re2048 = Float64List(2048);
  final im2048 = Float64List(2048);
  final cRe2048 = Float64List(2048);
  final cIm2048 = Float64List(2048);

  final re4096 = Float64List(4096);
  final im4096 = Float64List(4096);
  final cRe4096 = Float64List(4096);
  final cIm4096 = Float64List(4096);

  final _diff = Float64List(2050);
  final _cmndf = Float64List(2050);

  Float64List re(int n) => n == 1024 ? re1024 : (n == 2048 ? re2048 : re4096);
  Float64List im(int n) => n == 1024 ? im1024 : (n == 2048 ? im2048 : im4096);
  Float64List cRe(int n) => n == 1024 ? cRe1024 : (n == 2048 ? cRe2048 : cRe4096);
  Float64List cIm(int n) => n == 1024 ? cIm1024 : (n == 2048 ? cIm2048 : cIm4096);
  Float64List diff(int len) => len <= _diff.length ? _diff : Float64List(len);
  Float64List cmndf(int len) => len <= _cmndf.length ? _cmndf : Float64List(len);
}

