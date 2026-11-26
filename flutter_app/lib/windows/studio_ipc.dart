import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';
import 'dart:ui';
import 'package:path_provider/path_provider.dart';
import '../dsp/dsp_analyzer.dart';
import '../models/sound_asset.dart';
import '../widgets/track_equalizer_panel.dart';

/// Standard Winamp docked desktop window geometry & IPC message names.
class WinampDockGeometry {
  static const Offset hudOrigin = Offset(72, 42);
  static const Size hudSize = Size(760, 100);

  static const Offset playlistOrigin = Offset(72, 152);
  static const Size playlistSize = Size(326, 710);

  static const Offset inspectorOrigin = Offset(408, 152);
  static const Size inspectorSize = Size(920, 710);

  static const Offset eqOrigin = Offset(408, 496);
  static const Size eqSize = Size(920, 366);
}

class StudioIpcMethods {
  static const String syncWorkspace = 'studio.syncWorkspace';
  static const String selectCue = 'studio.selectCue';
  static const String playCueAction = 'studio.playCueAction';
  static const String resegmentBatch = 'studio.resegmentBatch';
  static const String clearCues = 'studio.clearCues';
  static const String markCueExported = 'studio.markCueExported';
  static const String updateCueAsset = 'studio.updateCueAsset';
  static const String addCues = 'studio.addCues';
  static const String syncPlaybackState = 'studio.syncPlaybackState';
  static const String syncEqSelection = 'studio.syncEqSelection';
  static const String eqAction = 'studio.eqAction';
  static const String dockEqChanged = 'studio.dockEqChanged';
  static const String windowClosed = 'studio.windowClosed';
}

/// Persists raw PCM to a fast temp f32 file so cross-window IPC
/// stays instant even for long 60s+ gameplay captures.
class PcmTempBridge {
  static Future<String> writeSamples(String key, Float32List samples) async {
    final dir = await getTemporaryDirectory();
    final safeKey = key.replaceAll(RegExp(r'[^a-zA-Z0-9_-]+'), '_');
    final file = File('${dir.path}${Platform.pathSeparator}sa_pcm_$safeKey.f32');
    final bytes = samples.buffer.asUint8List(
      samples.offsetInBytes,
      samples.lengthInBytes,
    );
    await file.writeAsBytes(bytes, flush: false);
    return file.path;
  }

  static Future<Float32List> readSamples(String? path) async {
    if (path == null || path.isEmpty) return Float32List(0);
    final f = File(path);
    if (!await f.exists()) return Float32List(0);
    final bytes = await f.readAsBytes();
    final aligned = Uint8List.fromList(bytes);
    return aligned.buffer.asFloat32List(0, aligned.lengthInBytes ~/ 4);
  }
}

/// Serializes an AnalyzedSegment for HUD <-> panel messages.
///
/// The panels share the HUD's isolate, so segments travel by reference through
/// [_live] instead of being re-analyzed from a temp PCM file on every sync.
class SegmentIpcCodec {
  static final Map<String, AnalyzedSegment> _live = {};

  /// Drops cached segments that are no longer in the workspace.
  static void retainOnly(Iterable<String> ids) {
    final keep = ids.toSet();
    _live.removeWhere((id, _) => !keep.contains(id));
  }

  static Future<Map<String, dynamic>> encode(AnalyzedSegment seg) async {
    _live[seg.id] = seg;
    return {
      'id': seg.id,
      'live': true,
      'label': seg.label,
      'exported': seg.exported,
    };
  }

  /// File-based encoding (temp PCM + asset JSON), kept for exports/tools that
  /// need a self-contained form.
  static Future<Map<String, dynamic>> encodeDetached(AnalyzedSegment seg) async {
    final pcmPath = seg.samples.isNotEmpty
        ? await PcmTempBridge.writeSamples(seg.id, seg.samples)
        : '';
    return {
      'id': seg.id,
      'label': seg.label,
      'origin': seg.origin.wireLabel,
      'exported': seg.exported,
      'defaultLoop': seg.defaultLoop,
      'sampleRate': seg.sampleRate,
      'pcmPath': pcmPath,
      'startSec': seg.startSec,
      'endSec': seg.endSec,
      'durationSec': seg.durationSec,
      'silenceBeforeMs': seg.silenceBeforeMs,
      'assetJson': jsonEncode(seg.asset.toJson()),
    };
  }

  static Future<AnalyzedSegment> decode(Map<String, dynamic> map) async {
    if (map['live'] == true) {
      final cached = _live[map['id']];
      if (cached != null) return cached;
    }
    final pcmPath = map['pcmPath'] as String? ?? '';
    final samples = await PcmTempBridge.readSamples(pcmPath);
    final sr = (map['sampleRate'] as num?)?.toInt() ?? 48000;
    final assetMap = jsonDecode(map['assetJson'] as String) as Map<String, dynamic>;
    final asset = SoundAsset.fromJson(assetMap);

    final originStr = map['origin'] as String? ?? 'recording';
    final origin = originStr == 'wav_import'
        ? SegmentOrigin.wavImport
        : originStr == 'json_import'
            ? SegmentOrigin.jsonImport
            : SegmentOrigin.recording;

    final id = map['id'] as String? ?? asset.id;
    final label = map['label'] as String? ?? asset.name;
    final startSec = (map['startSec'] as num?)?.toDouble() ?? 0.0;
    final endSec = (map['endSec'] as num?)?.toDouble() ??
        (startSec + samples.length / sr);

    final analyzed = samples.isNotEmpty
        ? DspAnalyzer.analyzeSingleSegment(
            samples,
            sr,
            id: id,
            label: label,
            startSec: startSec,
            endSec: endSec,
            silenceBeforeMs: (map['silenceBeforeMs'] as num?)?.toDouble() ?? 0.0,
            origin: origin,
            timing: TimingConfig(
              mode: (asset.timing?.lockToFps ?? true)
                  ? TimingMode.fixed
                  : TimingMode.variable,
              fpsBasis: asset.timing?.fpsBasis ?? kArcadeRefreshHz,
              snapToFrame: true,
            ),
          )
        : DspAnalyzer.createSegmentFromSoundAsset(
            asset,
            id: id,
            label: label,
            origin: origin,
            sampleRate: sr,
          );

    return analyzed.copyWith(
      exported: (map['exported'] as bool?) ?? (origin == SegmentOrigin.jsonImport),
      defaultLoop: (map['defaultLoop'] as bool?) ?? analyzed.defaultLoop,
      asset: asset,
    );
  }
}

class PlaybackSyncSnapshot {
  final String? itemKey;
  final String? assetId;
  final String status; // 'playing' | 'paused' | 'stopped'
  final String mode; // 'raw' | 'synth'
  final double elapsedSec;
  final double durationSec;

  const PlaybackSyncSnapshot({
    this.itemKey,
    this.assetId,
    required this.status,
    required this.mode,
    required this.elapsedSec,
    required this.durationSec,
  });

  Map<String, dynamic> toJson() => {
        'itemKey': itemKey,
        'assetId': assetId,
        'status': status,
        'mode': mode,
        'elapsedSec': elapsedSec,
        'durationSec': durationSec,
      };

  factory PlaybackSyncSnapshot.fromJson(Map<String, dynamic> json) =>
      PlaybackSyncSnapshot(
        itemKey: json['itemKey'] as String?,
        assetId: json['assetId'] as String?,
        status: json['status'] as String? ?? 'stopped',
        mode: json['mode'] as String? ?? 'synth',
        elapsedSec: (json['elapsedSec'] as num?)?.toDouble() ?? 0.0,
        durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0.0,
      );
}

class EqSelectionSnapshot {
  final String segmentId;
  final String? selectedTrackId;
  final String? isolatedTrackId;
  final TrackEqState eqState;
  final String selectedWave;

  const EqSelectionSnapshot({
    required this.segmentId,
    this.selectedTrackId,
    this.isolatedTrackId,
    required this.eqState,
    required this.selectedWave,
  });

  Map<String, dynamic> toJson() => {
        'segmentId': segmentId,
        'selectedTrackId': selectedTrackId,
        'isolatedTrackId': isolatedTrackId,
        'eqState': eqState.toJson(),
        'selectedWave': selectedWave,
      };

  factory EqSelectionSnapshot.fromJson(Map<String, dynamic> json) =>
      EqSelectionSnapshot(
        segmentId: json['segmentId'] as String? ?? '',
        selectedTrackId: json['selectedTrackId'] as String?,
        isolatedTrackId: json['isolatedTrackId'] as String?,
        eqState: json['eqState'] is Map
            ? TrackEqState.fromJson(
                Map<String, dynamic>.from(json['eqState'] as Map),
              )
            : const TrackEqState(),
        selectedWave: json['selectedWave'] as String? ?? 'auto',
      );
}
