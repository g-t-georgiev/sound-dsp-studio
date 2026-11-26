import 'dart:convert';
import 'dart:math' as math;

const double kSimFps = 60.0;
const double kArcadeRefreshHz = 60.60606;
const int kGameStartFrames = 252;

enum LfoShape {
  triangle,
  sawtoothUp,
  sawtoothDown,
  sine,
  square;

  String toJson() {
    switch (this) {
      case LfoShape.triangle:
        return 'triangle';
      case LfoShape.sawtoothUp:
        return 'sawtooth_up';
      case LfoShape.sawtoothDown:
        return 'sawtooth_down';
      case LfoShape.sine:
        return 'sine';
      case LfoShape.square:
        return 'square';
    }
  }

  static LfoShape fromJson(String value) {
    switch (value) {
      case 'triangle':
        return LfoShape.triangle;
      case 'sawtooth_up':
        return LfoShape.sawtoothUp;
      case 'sawtooth_down':
        return LfoShape.sawtoothDown;
      case 'sine':
        return LfoShape.sine;
      case 'square':
        return LfoShape.square;
      default:
        throw FormatException('Unsupported LfoShape: $value');
    }
  }
}

/// Exact built-in 32-step, 4-bit (0..15) wavetables matching SoundEngine.ts.
final Map<String, List<int>> kBuiltinWaves = {
  'soft': List<int>.generate(
    32,
    (i) => (7.5 + 7.5 * math.sin((i / 32.0) * 2.0 * math.pi)).round(),
  ),
  'buzz': List<int>.generate(
    32,
    (i) => i < 12
        ? ((i / 11.0) * 15.0).round()
        : (15.0 - ((i - 12) / 19.0) * 15.0).round(),
  ),
  'rasp': List<int>.generate(
    32,
    (i) => i < 4
        ? 15
        : i < 8
            ? 3
            : i < 20
                ? (15.0 - ((i - 8) / 11.0) * 12.0).round()
                : i < 24
                    ? 12
                    : 0,
  ),
  'pulse': List<int>.generate(32, (i) => i < 10 ? 15 : i < 14 ? 8 : 0),
};

class SoundTimingBasis {
  final double fpsBasis;
  final double? durationFrames;
  final bool lockToFps;

  const SoundTimingBasis({
    required this.fpsBasis,
    this.durationFrames,
    this.lockToFps = true,
  });

  Map<String, dynamic> toJson() => {
        'fpsBasis': fpsBasis,
        if (durationFrames != null) 'durationFrames': durationFrames,
        'lockToFps': lockToFps,
      };

  factory SoundTimingBasis.fromJson(Map<String, dynamic> json) =>
      SoundTimingBasis(
        fpsBasis: (json['fpsBasis'] as num).toDouble(),
        durationFrames: (json['durationFrames'] as num?)?.toDouble(),
        lockToFps: (json['lockToFps'] as bool?) ?? true,
      );
}

class SweepPoint {
  final double offsetSec;
  final double hz;

  const SweepPoint(this.offsetSec, this.hz);

  List<double> toJson() => [offsetSec, hz];

  factory SweepPoint.fromJson(List<dynamic> arr) =>
      SweepPoint((arr[0] as num).toDouble(), (arr[1] as num).toDouble());
}

class HarmonicWaveSpec {
  final List<double> real;
  final List<double> imag;

  const HarmonicWaveSpec({required this.real, required this.imag});

  Map<String, dynamic> toJson() => {
        'real': real,
        'imag': imag,
      };

  factory HarmonicWaveSpec.fromJson(Map<String, dynamic> json) =>
      HarmonicWaveSpec(
        real: (json['real'] as List).map((e) => (e as num).toDouble()).toList(),
        imag: (json['imag'] as List).map((e) => (e as num).toDouble()).toList(),
      );
}

class SoundNoiseTrackConfig {
  final double? centerHz;
  final double? q;

  const SoundNoiseTrackConfig({this.centerHz, this.q});

  Map<String, dynamic> toJson() => {
        if (centerHz != null) 'centerHz': centerHz,
        if (q != null) 'q': q,
      };
}

class SoundSequenceEvent {
  final double? delaySec;
  final double? delayFrames;
  final List<SweepPoint> sweep;
  final List<SweepPoint>? envelope;
  final double? level;
  final String? wave;
  final double? releaseSec;

  const SoundSequenceEvent({
    this.delaySec,
    this.delayFrames,
    required this.sweep,
    this.envelope,
    this.level,
    this.wave,
    this.releaseSec,
  });

  double resolveDelaySec([double fpsBasis = kSimFps]) {
    if (delaySec != null) return delaySec!;
    if (delayFrames != null && fpsBasis > 0) return delayFrames! / fpsBasis;
    return 0.0;
  }

  Map<String, dynamic> toJson() => {
        if (delaySec != null) 'delaySec': delaySec,
        if (delayFrames != null) 'delayFrames': delayFrames,
        'sweep': sweep.map((p) => p.toJson()).toList(),
        if (envelope != null && envelope!.isNotEmpty)
          'envelope': envelope!.map((p) => p.toJson()).toList(),
        if (level != null) 'level': level,
        if (wave != null) 'wave': wave,
        if (releaseSec != null) 'releaseSec': releaseSec,
      };
}

class SoundSequenceTrack {
  final String id;
  final String? name;
  final String? kind; // 'tone' | 'noise'
  final String wave;
  final double level;
  final SoundNoiseTrackConfig? noise;
  final List<SoundSequenceEvent> events;

  const SoundSequenceTrack({
    required this.id,
    this.name,
    this.kind,
    required this.wave,
    required this.level,
    this.noise,
    required this.events,
  });

  Map<String, dynamic> toJson() => {
        'id': id,
        if (name != null) 'name': name,
        if (kind != null) 'kind': kind,
        'wave': wave,
        'level': level,
        if (noise != null) 'noise': noise!.toJson(),
        'events': events.map((e) => e.toJson()).toList(),
      };
}

class SoundLfoConfig {
  final LfoShape shape;
  final double loHz;
  final double hiHz;
  final double? rateHz;
  final double? periodSec;
  final double? framesPerCycle;

  const SoundLfoConfig({
    required this.shape,
    required this.loHz,
    required this.hiHz,
    this.rateHz,
    this.periodSec,
    this.framesPerCycle,
  });

  Map<String, dynamic> toJson() => {
        'shape': shape.toJson(),
        'loHz': loHz,
        'hiHz': hiHz,
        if (rateHz != null) 'rateHz': rateHz,
        if (periodSec != null) 'periodSec': periodSec,
        if (framesPerCycle != null) 'framesPerCycle': framesPerCycle,
      };
}

class SoundPatternLoopConfig {
  final double? periodSec;
  final double? framesPerCycle;
  final List<SoundSequenceTrack> tracks;

  const SoundPatternLoopConfig({
    this.periodSec,
    this.framesPerCycle,
    required this.tracks,
  });

  Map<String, dynamic> toJson() => {
        if (periodSec != null) 'periodSec': periodSec,
        if (framesPerCycle != null) 'framesPerCycle': framesPerCycle,
        'tracks': tracks.map((t) => t.toJson()).toList(),
      };
}

sealed class SoundAsset {
  int get version => 1;
  String get id;
  String get name;
  String get kind;
  Map<String, List<int>>? get customWaves;
  Map<String, HarmonicWaveSpec>? get harmonicWaves;
  SoundTimingBasis? get timing;

  Map<String, dynamic> toJson();

  String toPrettyJson() => const JsonEncoder.withIndent('  ').convert(toJson());

  static SoundAsset fromJson(Map<String, dynamic> raw) {
    final customRaw = raw['customWaves'];
    Map<String, List<int>>? customWaves;
    if (customRaw is Map) {
      customWaves = customRaw.map(
        (k, v) => MapEntry(
          k.toString(),
          (v as List).map((e) => (e as num).round().clamp(0, 15)).toList(),
        ),
      );
    }

    final harmRaw = raw['harmonicWaves'];
    Map<String, HarmonicWaveSpec>? harmonicWaves;
    if (harmRaw is Map) {
      harmonicWaves = harmRaw.map(
        (k, v) => MapEntry(
          k.toString(),
          HarmonicWaveSpec.fromJson(Map<String, dynamic>.from(v as Map)),
        ),
      );
    }

    final timingRaw = raw['timing'];
    final timing = timingRaw is Map
        ? SoundTimingBasis.fromJson(Map<String, dynamic>.from(timingRaw))
        : null;

    SoundSequenceTrack parseTrack(Map<String, dynamic> trMap) {
      final noiseRaw = trMap['noise'];
      final eventsRaw = (trMap['events'] as List?) ?? const [];
      return SoundSequenceTrack(
        id: trMap['id'] as String? ?? 'track',
        name: trMap['name'] as String?,
        kind: trMap['kind'] as String?,
        wave: trMap['wave'] as String? ?? 'soft',
        level: (trMap['level'] as num?)?.toDouble() ?? 0.25,
        noise: noiseRaw is Map
            ? SoundNoiseTrackConfig(
                centerHz: (noiseRaw['centerHz'] as num?)?.toDouble(),
                q: (noiseRaw['q'] as num?)?.toDouble(),
              )
            : null,
        events: eventsRaw.map((eRaw) {
          final eMap = Map<String, dynamic>.from(eRaw as Map);
          final envRaw = eMap['envelope'] as List?;
          return SoundSequenceEvent(
            delaySec: (eMap['delaySec'] as num?)?.toDouble(),
            delayFrames: (eMap['delayFrames'] as num?)?.toDouble(),
            sweep: ((eMap['sweep'] as List?) ?? const [])
                .map((p) => SweepPoint.fromJson(p as List))
                .toList(),
            envelope: envRaw
                ?.map((p) => SweepPoint.fromJson(p as List))
                .toList(),
            level: (eMap['level'] as num?)?.toDouble(),
            wave: eMap['wave'] as String?,
            releaseSec: (eMap['releaseSec'] as num?)?.toDouble(),
          );
        }).toList(),
      );
    }

    if (raw['kind'] == 'loop') {
      final lfoRaw = raw['lfo'];
      final patRaw = raw['pattern'];
      return SoundLoopAsset(
        id: raw['id'] as String? ?? 'loop-asset',
        name: raw['name'] as String? ?? 'Loop Asset',
        wave: raw['wave'] as String? ?? 'soft',
        level: (raw['level'] as num?)?.toDouble() ?? 0.25,
        loopMode: raw['loopMode'] as String? ?? 'lfo',
        customWaves: customWaves,
        harmonicWaves: harmonicWaves,
        timing: timing,
        lfo: lfoRaw is Map
            ? SoundLfoConfig(
                shape: LfoShape.fromJson(
                  lfoRaw['shape'] as String? ?? 'triangle',
                ),
                loHz: (lfoRaw['loHz'] as num?)?.toDouble() ?? 220.0,
                hiHz: (lfoRaw['hiHz'] as num?)?.toDouble() ?? 880.0,
                rateHz: (lfoRaw['rateHz'] as num?)?.toDouble(),
                periodSec: (lfoRaw['periodSec'] as num?)?.toDouble(),
                framesPerCycle: (lfoRaw['framesPerCycle'] as num?)?.toDouble(),
              )
            : null,
        pattern: patRaw is Map
            ? SoundPatternLoopConfig(
                periodSec: (patRaw['periodSec'] as num?)?.toDouble(),
                framesPerCycle: (patRaw['framesPerCycle'] as num?)?.toDouble(),
                tracks: ((patRaw['tracks'] as List?) ?? const [])
                    .map((t) => parseTrack(Map<String, dynamic>.from(t as Map)))
                    .toList(),
              )
            : null,
      );
    }

    return SoundSequenceAsset(
      id: raw['id'] as String? ?? 'seq-asset',
      name: raw['name'] as String? ?? 'Sequence Asset',
      durationSec: (raw['durationSec'] as num?)?.toDouble() ?? 0.5,
      scalable: raw['scalable'] as bool?,
      customWaves: customWaves,
      harmonicWaves: harmonicWaves,
      timing: timing,
      tracks: ((raw['tracks'] as List?) ?? const [])
          .map((t) => parseTrack(Map<String, dynamic>.from(t as Map)))
          .toList(),
    );
  }
}

class SoundSequenceAsset extends SoundAsset {
  @override
  final String id;
  @override
  final String name;
  @override
  String get kind => 'sequence';
  final double durationSec;
  final bool? scalable;
  @override
  final Map<String, List<int>>? customWaves;
  @override
  final Map<String, HarmonicWaveSpec>? harmonicWaves;
  @override
  final SoundTimingBasis? timing;
  final List<SoundSequenceTrack> tracks;

  SoundSequenceAsset({
    required this.id,
    required this.name,
    required this.durationSec,
    this.scalable,
    this.customWaves,
    this.harmonicWaves,
    this.timing,
    required this.tracks,
  });

  @override
  Map<String, dynamic> toJson() => {
        'version': 1,
        'id': id,
        'name': name,
        'kind': 'sequence',
        'durationSec': durationSec,
        if (scalable != null) 'scalable': scalable,
        if (customWaves != null && customWaves!.isNotEmpty)
          'customWaves': customWaves,
        if (harmonicWaves != null && harmonicWaves!.isNotEmpty)
          'harmonicWaves': harmonicWaves!.map((k, v) => MapEntry(k, v.toJson())),
        if (timing != null) 'timing': timing!.toJson(),
        'tracks': tracks.map((t) => t.toJson()).toList(),
      };
}

class SoundLoopAsset extends SoundAsset {
  @override
  final String id;
  @override
  final String name;
  @override
  String get kind => 'loop';
  final String wave;
  final double level;
  final String loopMode; // 'lfo' | 'pattern'
  @override
  final Map<String, List<int>>? customWaves;
  @override
  final Map<String, HarmonicWaveSpec>? harmonicWaves;
  @override
  final SoundTimingBasis? timing;
  final SoundLfoConfig? lfo;
  final SoundPatternLoopConfig? pattern;

  SoundLoopAsset({
    required this.id,
    required this.name,
    required this.wave,
    required this.level,
    required this.loopMode,
    this.customWaves,
    this.harmonicWaves,
    this.timing,
    this.lfo,
    this.pattern,
  });

  ({double rateHz, double periodSec}) resolveLoopTiming({
    double? targetFps,
    double playbackRate = 1.0,
  }) {
    double fpsMultiplier = 1.0;
    if (targetFps != null &&
        targetFps > 0 &&
        timing != null &&
        timing!.fpsBasis > 0 &&
        timing!.lockToFps) {
      fpsMultiplier = targetFps / timing!.fpsBasis;
    }
    final speedScale = playbackRate * fpsMultiplier;
    final fpsBasis = timing?.fpsBasis;

    double basePeriodSec = 1.0;
    if (loopMode == 'lfo' && lfo != null) {
      if (lfo!.rateHz != null && lfo!.rateHz! > 0) {
        basePeriodSec = 1.0 / lfo!.rateHz!;
      } else if (lfo!.periodSec != null && lfo!.periodSec! > 0) {
        basePeriodSec = lfo!.periodSec!;
      } else if (lfo!.framesPerCycle != null &&
          lfo!.framesPerCycle! > 0 &&
          fpsBasis != null) {
        basePeriodSec = lfo!.framesPerCycle! / fpsBasis;
      }
    } else if (loopMode == 'pattern' && pattern != null) {
      if (pattern!.periodSec != null && pattern!.periodSec! > 0) {
        basePeriodSec = pattern!.periodSec!;
      } else if (pattern!.framesPerCycle != null &&
          pattern!.framesPerCycle! > 0 &&
          fpsBasis != null) {
        basePeriodSec = pattern!.framesPerCycle! / fpsBasis;
      }
    }
    final period = basePeriodSec / speedScale;
    return (periodSec: period, rateHz: 1.0 / period);
  }

  @override
  Map<String, dynamic> toJson() => {
        'version': 1,
        'id': id,
        'name': name,
        'kind': 'loop',
        'wave': wave,
        'level': level,
        'loopMode': loopMode,
        if (customWaves != null && customWaves!.isNotEmpty)
          'customWaves': customWaves,
        if (harmonicWaves != null && harmonicWaves!.isNotEmpty)
          'harmonicWaves': harmonicWaves!.map((k, v) => MapEntry(k, v.toJson())),
        if (timing != null) 'timing': timing!.toJson(),
        if (loopMode == 'lfo' && lfo != null) 'lfo': lfo!.toJson(),
        if (loopMode == 'pattern' && pattern != null)
          'pattern': pattern!.toJson(),
      };
}

class SoundAssetValidationResult {
  final bool valid;
  final List<String> errors;

  const SoundAssetValidationResult(this.valid, this.errors);
}

/// Validates a SoundAsset JSON map strictly against sound-asset schema rules.
SoundAssetValidationResult validateSoundAssetMap(Map<String, dynamic> raw) {
  final errors = <String>[];

  bool isPosNum(dynamic v) => v is num && v.isFinite && v > 0;
  bool isNonNegNum(dynamic v) => v is num && v.isFinite && v >= 0;

  if (raw['version'] != 1) errors.add('version must be 1.');
  if (raw['id'] is! String || (raw['id'] as String).isEmpty) {
    errors.add('id must be a non-empty string.');
  }
  if (raw['name'] is! String || (raw['name'] as String).isEmpty) {
    errors.add('name must be a non-empty string.');
  }

  if (raw['customWaves'] != null) {
    if (raw['customWaves'] is! Map) {
      errors.add('customWaves must be an object.');
    } else {
      (raw['customWaves'] as Map).forEach((k, v) {
        if (v is! List ||
            v.length < 2 ||
            v.any((s) => s is! num || s < 0 || s > 15)) {
          errors.add('customWaves.$k must be an array (>=2) of values 0..15.');
        }
      });
    }
  }

  if (raw['harmonicWaves'] != null) {
    if (raw['harmonicWaves'] is! Map) {
      errors.add('harmonicWaves must be an object.');
    } else {
      (raw['harmonicWaves'] as Map).forEach((k, v) {
        if (v is! Map ||
            v['real'] is! List ||
            v['imag'] is! List ||
            (v['real'] as List).length < 2 ||
            (v['real'] as List).length != (v['imag'] as List).length) {
          errors.add(
              'harmonicWaves.$k must have matching real[] and imag[] arrays (len >= 2).');
        }
      });
    }
  }

  if (raw['timing'] != null) {
    final t = raw['timing'];
    if (t is! Map || !isPosNum(t['fpsBasis'])) {
      errors.add('timing.fpsBasis must be > 0.');
    }
  }

  void checkTracks(dynamic tracks, String prefix) {
    if (tracks is! List || tracks.isEmpty) {
      errors.add('$prefix must be a non-empty array.');
      return;
    }
    for (var ti = 0; ti < tracks.length; ti++) {
      final tr = tracks[ti];
      if (tr is! Map) {
        errors.add('$prefix[$ti] must be an object.');
        continue;
      }
      if (tr['id'] is! String || (tr['id'] as String).isEmpty) {
        errors.add('$prefix[$ti].id must be non-empty.');
      }
      if (tr['kind'] != null && tr['kind'] != 'tone' && tr['kind'] != 'noise') {
        errors.add('$prefix[$ti].kind must be tone or noise.');
      }
      if (tr['wave'] is! String || (tr['wave'] as String).isEmpty) {
        errors.add('$prefix[$ti].wave must be non-empty.');
      }
      if (!isNonNegNum(tr['level']) || (tr['level'] as num) > 1) {
        errors.add('$prefix[$ti].level must be in [0, 1].');
      }
      final events = tr['events'];
      if (events is! List || events.isEmpty) {
        errors.add('$prefix[$ti].events must be non-empty.');
        continue;
      }
      for (var ei = 0; ei < events.length; ei++) {
        final evt = events[ei];
        if (evt is! Map) {
          errors.add('$prefix[$ti].events[$ei] must be an object.');
          continue;
        }
        final env = evt['envelope'];
        if (env != null && (env is! List || env.isEmpty)) {
          errors.add('$prefix[$ti].events[$ei].envelope must be a non-empty list.');
        }
        final sweep = evt['sweep'];
        if (sweep is! List || sweep.isEmpty) {
          errors.add('$prefix[$ti].events[$ei].sweep must be non-empty.');
        } else {
          for (var pi = 0; pi < sweep.length; pi++) {
            final pt = sweep[pi];
            if (pt is! List ||
                pt.length != 2 ||
                !isNonNegNum(pt[0]) ||
                !isPosNum(pt[1])) {
              errors.add(
                  '$prefix[$ti].events[$ei].sweep[$pi] must be [offset >= 0, hz > 0].');
            }
          }
        }
      }
    }
  }

  final kind = raw['kind'];
  if (kind == 'sequence') {
    if (!isPosNum(raw['durationSec'])) {
      errors.add('sequence.durationSec must be > 0.');
    }
    checkTracks(raw['tracks'], 'tracks');
  } else if (kind == 'loop') {
    if (raw['wave'] is! String || (raw['wave'] as String).isEmpty) {
      errors.add('loop.wave must be non-empty.');
    }
    if (!isNonNegNum(raw['level']) || (raw['level'] as num) > 1) {
      errors.add('loop.level must be in [0, 1].');
    }
    final mode = raw['loopMode'];
    if (mode == 'lfo') {
      final lfo = raw['lfo'];
      if (lfo is! Map) {
        errors.add('loop.lfo is required when loopMode == lfo.');
      } else {
        const shapes = {
          'triangle',
          'sawtooth_up',
          'sawtooth_down',
          'sine',
          'square',
        };
        if (!shapes.contains(lfo['shape'])) {
          errors.add('loop.lfo.shape invalid.');
        }
        if (!isPosNum(lfo['loHz']) || !isPosNum(lfo['hiHz'])) {
          errors.add('loop.lfo.loHz and hiHz must be > 0.');
        }
        if (!isPosNum(lfo['rateHz']) &&
            !isPosNum(lfo['periodSec']) &&
            !isPosNum(lfo['framesPerCycle'])) {
          errors.add(
              'loop.lfo requires rateHz, periodSec, or framesPerCycle.');
        }
      }
    } else if (mode == 'pattern') {
      final pat = raw['pattern'];
      if (pat is! Map) {
        errors.add('loop.pattern is required when loopMode == pattern.');
      } else {
        if (!isPosNum(pat['periodSec']) && !isPosNum(pat['framesPerCycle'])) {
          errors.add('loop.pattern requires periodSec or framesPerCycle.');
        }
        checkTracks(pat['tracks'], 'pattern.tracks');
      }
    } else {
      errors.add('loop.loopMode must be lfo or pattern.');
    }
  } else {
    errors.add('kind must be sequence or loop.');
  }

  return SoundAssetValidationResult(errors.isEmpty, errors);
}
