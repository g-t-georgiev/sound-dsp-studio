import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:sound_asset_studio/dsp/dsp_analyzer.dart';
import 'package:sound_asset_studio/models/sound_asset.dart';

// Mirrors the chord cases in src/dsp/pitch.test.ts, so the Flutter analyzer keeps reading
// low and choppy chords the same way as the web one.

const _sr = 48000;

double _cents(double a, double b) => 1200 * math.log(a / b) / math.ln2;

/// Sums tones (a sine, or harmonics at the relative [partials] levels) with short fades.
Float32List _chord(
  List<double> hzs,
  double durationSec, {
  double amp = 0.3,
  List<double> partials = const [1],
  double fadeSec = 0.01,
}) {
  final n = (_sr * durationSec).round();
  final fade = _sr * fadeSec;
  final out = Float32List(n);
  for (var i = 0; i < n; i++) {
    var sum = 0.0;
    for (final hz in hzs) {
      for (var h = 0; h < partials.length; h++) {
        sum +=
            amp * partials[h] * math.sin(2 * math.pi * hz * (h + 1) * i / _sr);
      }
    }
    out[i] = sum * math.min(1.0, math.min(i / fade, (n - 1 - i) / fade));
  }
  return out;
}

AnalyzedSegment _analyze(Float32List samples) =>
    DspAnalyzer.analyzeSingleSegment(samples, _sr, id: 'test', label: 'test');

/// Share of the frames in [fromSec, toSec) that hold exactly [notes], in order.
double _exactShare(
  AnalyzedSegment seg,
  List<double> notes,
  double fromSec,
  double toSec,
) {
  final body = seg.pitchFrames
      .where((f) => f.timeSec >= fromSec && f.timeSec < toSec)
      .toList();
  expect(body.length, greaterThan(5));
  final exact = body.where((f) {
    if (f.f0s.length != notes.length) return false;
    for (var i = 0; i < notes.length; i++) {
      if (_cents(f.f0s[i].hz, notes[i]).abs() >= 12) return false;
    }
    return true;
  }).length;
  return exact / body.length;
}

List<int> _eventsPerTone(AnalyzedSegment seg) {
  final asset = seg.asset as SoundSequenceAsset;
  return asset.tracks
      .where((t) => t.kind != 'noise')
      .map((t) => t.events.length)
      .toList();
}

void main() {
  const harmonic = [1.0, 0.5, 0.33, 0.25];
  final lowTriads = <String, (List<double>, List<double>)>{
    'E2 major': ([82.41, 103.83, 123.47], const [1.0]),
    'A2 major': ([110, 138.59, 164.81], const [1.0]),
    'C3 major': ([130.81, 164.81, 196], const [1.0]),
    'E3 minor': ([164.81, 196, 246.94], const [1.0]),
    'E2 major (harmonic-rich)': ([82.41, 103.83, 123.47], harmonic),
    'G3 major (harmonic-rich)': ([196, 246.94, 293.66], harmonic),
  };

  group('low triads', () {
    lowTriads.forEach((name, triad) {
      test('reads all three notes of a low $name triad', () {
        final (notes, partials) = triad;
        final seg = _analyze(_chord(notes, 0.5, amp: 0.2, partials: partials));
        expect(_exactShare(seg, notes, 0.03, 0.47), greaterThanOrEqualTo(0.9));
        expect(_eventsPerTone(seg), [1, 1, 1]);
      });
    });

    test('keeps a slow vibrato on a low note as one voice', () {
      final out = Float32List(_sr * 6 ~/ 10);
      var phase = 0.0;
      for (var i = 0; i < out.length; i++) {
        phase +=
            2 *
            math.pi *
            (110 + 25 * math.sin(2 * math.pi * 8 * i / _sr)) /
            _sr;
        out[i] = 0.4 * math.sin(phase);
      }
      final voiced = _analyze(out).pitchFrames
          .where((f) => f.f0s.isNotEmpty)
          .toList();
      expect(voiced.length, greaterThan(120));
      expect(
        voiced.where((f) => f.f0s.length > 1).length,
        lessThanOrEqualTo(2),
      );
    });
  });

  group('short, choppy chords', () {
    final stabs = <String, (List<double>, double)>{
      'A3 major': ([220, 275, 330], 0.06),
      'A4 major': ([440, 554.37, 659.26], 0.06),
      'C3 major': ([130.81, 164.81, 196], 0.1),
    };
    stabs.forEach((name, stabCase) {
      test('reads $name stabs as one chord per stab', () {
        final (notes, stabSec) = stabCase;
        final stab = _chord(notes, stabSec, fadeSec: 0.005);
        final gap = (_sr * 0.04).round();
        final out = Float32List(stab.length * 4 + gap * 3);
        for (var k = 0; k < 4; k++) {
          out.setRange(
            k * (stab.length + gap),
            k * (stab.length + gap) + stab.length,
            stab,
          );
        }
        final seg = _analyze(out);
        for (var k = 0; k < 4; k++) {
          final start = k * (stab.length + gap) / _sr;
          expect(
            _exactShare(seg, notes, start + 0.012, start + stabSec - 0.012),
            greaterThanOrEqualTo(0.95),
          );
        }
        expect(_eventsPerTone(seg), [4, 4, 4]);
      });
    });
  });
}
