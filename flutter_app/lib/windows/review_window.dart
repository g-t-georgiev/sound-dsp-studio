import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:math' as math;
import 'dart:typed_data';
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_soloud/flutter_soloud.dart';
import 'package:path_provider/path_provider.dart';
import '../dsp/dsp_analyzer.dart';
import '../dsp/sound_engine_synth.dart';
import '../models/sound_asset.dart';
import '../theme/studio_theme.dart';
import '../widgets/track_equalizer_panel.dart';
import '../widgets/waveform_pitch_canvas.dart';
import '../widgets/wavetable_panel.dart';
import 'studio_bus.dart';
import 'studio_ipc.dart';

enum AuditionSource { rawTrimmed, synthesizedPreview }

/// Winamp-orchestrated DSP Review & Export Studio matching the Web DSP Workbench 1:1.
class ReviewWindowApp extends StatefulWidget {
  final int windowId;
  final int hudWindowId;
  final Map<String, dynamic> initialPayload;

  const ReviewWindowApp({
    super.key,
    required this.windowId,
    required this.hudWindowId,
    required this.initialPayload,
  });

  @override
  State<ReviewWindowApp> createState() => _ReviewWindowAppState();
}

class _ReviewWindowAppState extends State<ReviewWindowApp> {
  List<AnalyzedSegment> _segments = [];
  String? _selectedSegId;
  AuditionSource _audition = AuditionSource.synthesizedPreview;
  TimingConfig _timing = const TimingConfig();
  final TextEditingController _customFpsCtrl =
      TextEditingController(text: '60.60606');

  final Map<String, String> _waveSelections = {};
  final Map<String, TrackEqState> _trackEqMap = {};
  String? _selectedTrackId;
  String? _isolatedTrackId;
  CanvasTimeRange? _selectedRange;
  bool _cueLoop = false;
  bool _eqPoppedOut = false;
  String? _exportStatus;

  // Live SoLoud audition transport
  bool _soloudReady = false;
  AudioSource? _loadedSource;
  SoundHandle? _playHandle;
  String? _playingSegId;
  String _playStatus = 'stopped'; // stopped | playing | paused
  double _playElapsedSec = 0.0;
  // Playhead position for the widgets that show it. The 30 ms playhead tick
  // updates only this, not the whole panel: rebuilding the panel lays out the
  // cue's full JSON preview, which for a long cue takes far longer than 30 ms.
  final ValueNotifier<double> _playhead = ValueNotifier(0.0);
  int _playheadTicks = 0;
  double _playDurationSec = 0.0;
  Timer? _playheadTimer;
  DateTime? _lastTickAt;

  @override
  void initState() {
    super.initState();
    // SoLoud is initialised lazily on first playback (_playSegment) rather than
    // when the pop-out engine starts.
    _applyWorkspacePayload(widget.initialPayload);
    StudioBus.register(widget.windowId, _handleMethodCall);
  }


  Future<void> _initSoLoud() async {
    try {
      await SoLoud.instance.init();
      _soloudReady = true;
    } catch (_) {
      _soloudReady = false;
    }
  }

  AnalyzedSegment? get _selectedSegment {
    if (_segments.isEmpty) return null;
    for (final s in _segments) {
      if (s.id == _selectedSegId) return s;
    }
    return _segments.first;
  }

  TrackEqState get _activeTrackEq =>
      _trackEqMap[_selectedTrackId ?? ''] ?? const TrackEqState();

  Future<void> _applyWorkspacePayload(Map<String, dynamic> payload) async {
    final segList = (payload['segments'] as List?) ?? const [];
    final decoded = <AnalyzedSegment>[];
    for (final raw in segList) {
      decoded.add(
        await SegmentIpcCodec.decode(Map<String, dynamic>.from(raw as Map)),
      );
    }
    if (!mounted) return;
    setState(() {
      _segments = decoded;
      _selectedSegId = payload['selectedSegId'] as String? ??
          (decoded.isNotEmpty ? decoded.first.id : null);
      if (payload.containsKey('eqPoppedOut')) {
        _eqPoppedOut = payload['eqPoppedOut'] as bool? ?? false;
      }
      _selectedTrackId = null;
      _isolatedTrackId = null;
      _selectedRange = null;
      final sel = _selectedSegment;
      if (sel != null) {
        _cueLoop = sel.defaultLoop;
      }
    });
    await _pushEqSnapshot();
  }

  Future<dynamic> _handleMethodCall(MethodCall call, int fromWindowId) async {
    if (call.method == StudioIpcMethods.syncWorkspace) {
      final map = jsonDecode(call.arguments as String) as Map<String, dynamic>;
      await _applyWorkspacePayload(map);
    } else if (call.method == StudioIpcMethods.selectCue) {
      final map = jsonDecode(call.arguments as String) as Map<String, dynamic>;
      final nextId = map['segId'] as String?;
      if (mounted && nextId != null) {
        setState(() {
          _selectedSegId = nextId;
          _selectedTrackId = null;
          _isolatedTrackId = null;
          _selectedRange = null;
          final seg = _selectedSegment;
          if (seg != null) _cueLoop = seg.defaultLoop;
        });
        await _pushEqSnapshot();
      }
    } else if (call.method == StudioIpcMethods.playCueAction) {
      final map = jsonDecode(call.arguments as String) as Map<String, dynamic>;
      final segId = map['segId'] as String?;
      final action = map['action'] as String? ?? 'toggle';
      AnalyzedSegment? target;
      for (final s in _segments) {
        if (s.id == segId) {
          target = s;
          break;
        }
      }
      if (target != null) {
        if (action == 'stop') {
          await _stopAudition();
        } else {
          await _handleCueCardPlayToggle(target);
        }
      }
    } else if (call.method == StudioIpcMethods.dockEqChanged) {
      final map = jsonDecode(call.arguments as String) as Map<String, dynamic>;
      if (mounted) {
        setState(() => _eqPoppedOut = map['poppedOut'] as bool? ?? false);
      }
      if (_eqPoppedOut) {
        await _pushEqSnapshot();
      }
    } else if (call.method == StudioIpcMethods.eqAction) {
      final map = jsonDecode(call.arguments as String) as Map<String, dynamic>;
      await _handleRemoteEqAction(map);
    }
    return null;
  }

  Future<void> _handleRemoteEqAction(Map<String, dynamic> map) async {
    final action = map['action'] as String? ?? '';
    switch (action) {
      case 'selectTrack':
        _onSelectTrack(map['trackId'] as String?);
        break;
      case 'toggleIsolate':
        final tid = map['trackId'] as String?;
        if (tid != null) _onToggleIsolateTrack(tid);
        break;
      case 'extractTrack':
        final tid = map['trackId'] as String?;
        if (tid != null) await _extractTrackToCue(tid);
        break;
      case 'deleteTrack':
        final tid = map['trackId'] as String?;
        if (tid != null) await _deleteTrack(tid);
        break;
      case 'changeTrackWave':
        final tid = map['trackId'] as String?;
        final wave = map['wave'] as String?;
        if (tid != null && wave != null) await _changeTrackWave(tid, wave);
        break;
      case 'changeEq':
        final tid = map['trackId'] as String?;
        final eqMap = map['eq'];
        if (tid != null && eqMap is Map) {
          _changeTrackEq(
            tid,
            TrackEqState.fromJson(Map<String, dynamic>.from(eqMap)),
          );
        }
        break;
      case 'transposeTrack':
        final tid = map['trackId'] as String?;
        final ratio = (map['ratio'] as num?)?.toDouble();
        if (tid != null && ratio != null) await _transposeTrack(tid, ratio);
        break;
      case 'smoothTrack':
        final tid = map['trackId'] as String?;
        if (tid != null) await _smoothTrack(tid);
        break;
      case 'selectWave':
        final w = map['wave'] as String?;
        if (w != null) await _selectSegmentWave(w);
        break;
    }
  }

  Future<void> _sendToHud(String method, Map<String, dynamic> data) async {
    await StudioBus.invokeMethod(
      widget.hudWindowId,
      method,
      jsonEncode(data),
      widget.windowId,
    );
  }

  Future<void> _pushPlaybackSync() async {
    await _sendToHud(
      StudioIpcMethods.syncPlaybackState,
      PlaybackSyncSnapshot(
        itemKey: _playingSegId,
        assetId: _playingSegId,
        status: _playStatus,
        mode: _audition == AuditionSource.rawTrimmed ? 'raw' : 'synth',
        elapsedSec: _playElapsedSec,
        durationSec: _playDurationSec,
      ).toJson(),
    );
  }

  Future<void> _pushEqSnapshot() async {
    final seg = _selectedSegment;
    if (seg == null) return;
    await _sendToHud(StudioIpcMethods.syncEqSelection, {
      'segment': await SegmentIpcCodec.encode(seg),
      'eqSelection': EqSelectionSnapshot(
        segmentId: seg.id,
        selectedTrackId: _selectedTrackId,
        isolatedTrackId: _isolatedTrackId,
        eqState: _activeTrackEq,
        selectedWave: _waveSelections[seg.id] ?? 'auto',
      ).toJson(),
    });
  }

  // -------------------- Live Audition Engine --------------------

  /// Renders a cue to PCM off the UI isolate. A long recording can become one
  /// multi-minute cue, and rendering or WAV-encoding that on the UI isolate
  /// freezes the whole app (much worse in debug builds).
  Future<Float32List> _renderSegmentAudio(
    AnalyzedSegment seg,
    AuditionSource mode,
  ) {
    return _runOffUiIsolate(_prepareRender(seg, mode));
  }

  // Static so the closures sent to Isolate.run can't capture `this` (the
  // State holds timers and other objects that can't cross isolates).
  static Future<Float32List> _runOffUiIsolate(Float32List Function() render) =>
      Isolate.run(render);

  static Future<int> _renderWavFileOffUiIsolate(
    Float32List Function() render,
    int sampleRate,
    String wavPath,
  ) {
    return Isolate.run(() {
      final pcm = render();
      if (pcm.isEmpty) return 0;
      File(wavPath).writeAsBytesSync(
        SoundEngineOfflineSynth.encodeWav16BitPcm(pcm, sampleRate),
      );
      return pcm.length;
    });
  }

  /// Reads all widget state on the UI isolate and returns a closure that only
  /// captures plain data, so it can be sent to [Isolate.run].
  Float32List Function() _prepareRender(AnalyzedSegment seg, AuditionSource mode) {
    if (mode == AuditionSource.rawTrimmed) {
      if (_isolatedTrackId != null && seg.asset is SoundSequenceAsset) {
        final eq = _trackEqMap[_isolatedTrackId!] ?? const TrackEqState();
        return _bandpassJob(seg.samples, seg.sampleRate, eq);
      }
      return _rawJob(seg.samples);
    }

    SoundAsset targetAsset = seg.asset;
    if (_isolatedTrackId != null && targetAsset is SoundSequenceAsset) {
      final found = targetAsset.tracks
          .where((t) => t.id == _isolatedTrackId)
          .toList();
      if (found.isNotEmpty) {
        final eq = _trackEqMap[_isolatedTrackId!] ?? const TrackEqState();
        final gainMul = math.pow(10.0, eq.gainDb / 20.0).toDouble();
        final tr = found.first;
        targetAsset = SoundSequenceAsset(
          id: targetAsset.id,
          name: targetAsset.name,
          durationSec: targetAsset.durationSec,
          scalable: targetAsset.scalable,
          customWaves: targetAsset.customWaves,
          harmonicWaves: targetAsset.harmonicWaves,
          timing: targetAsset.timing,
          tracks: [
            SoundSequenceTrack(
              id: tr.id,
              name: tr.name,
              kind: tr.kind,
              wave: tr.wave,
              level: (tr.level * gainMul).clamp(0.0, 1.0),
              noise: tr.noise,
              events: tr.events,
            ),
          ],
        );
      }
    }

    return _synthJob(
      targetAsset,
      seg.sampleRate,
      _timing.mode == TimingMode.fixed ? _timing.fpsBasis : null,
      _cueLoop ? 3 : 2,
    );
  }

  static Float32List Function() _rawJob(Float32List samples) => () => samples;

  static Float32List Function() _bandpassJob(
    Float32List samples,
    int sampleRate,
    TrackEqState eq,
  ) {
    final lo = eq.loCutHz, hi = eq.hiCutHz, gain = eq.gainDb;
    return () => SoundEngineOfflineSynth.applyBandpassEq(
          samples,
          sampleRate,
          loHz: lo,
          hiHz: hi,
          gainDb: gain,
        );
  }

  static Float32List Function() _synthJob(
    SoundAsset asset,
    int sampleRate,
    double? targetFps,
    int loopCycles,
  ) =>
      () => SoundEngineOfflineSynth.renderAsset(
            asset,
            sampleRate: sampleRate,
            targetFps: targetFps,
            loopCycles: loopCycles,
          );

  int _auditionCounter = 0;

  /// A fresh temp path per play: SoLoud keys loaded files by path.
  Future<String> _nextAuditionPath(String segId) async {
    final dir = await getTemporaryDirectory();
    final safeId = segId.replaceAll(RegExp(r'[^a-zA-Z0-9_-]+'), '_');
    _auditionCounter++;
    return '${dir.path}${Platform.pathSeparator}'
        'sa_audition_${safeId}_${pid}_$_auditionCounter.wav';
  }

  Future<void> _stopAudition() async {
    _playheadTimer?.cancel();
    _playheadTimer = null;
    if (_soloudReady) {
      if (_playHandle != null) {
        try {
          await SoLoud.instance.stop(_playHandle!);
        } catch (_) {}
      }
      if (_loadedSource != null) {
        try {
          await SoLoud.instance.disposeSource(_loadedSource!);
        } catch (_) {}
      }
    }
    if (mounted) {
      setState(() {
        _playHandle = null;
        _loadedSource = null;
        _playingSegId = null;
        _playStatus = 'stopped';
        _playElapsedSec = 0.0;
        _playDurationSec = 0.0;
        _playhead.value = 0.0;
      });
    }
    await _pushPlaybackSync();
  }

  Future<void> _playSegment(AnalyzedSegment seg, {AuditionSource? forceMode}) async {
    final mode = forceMode ?? _audition;
    await _stopAudition();
    if (!_soloudReady) {
      await _initSoLoud();
    }
    final render = _prepareRender(seg, mode);
    final sampleRate = seg.sampleRate;
    final wavPath = await _nextAuditionPath(seg.id);
    // Render + encode + write off the UI isolate. Returns the sample count.
    final sampleCount =
        await _renderWavFileOffUiIsolate(render, sampleRate, wavPath);
    if (sampleCount == 0) return;
    final durSec = sampleCount / sampleRate;

    if (_soloudReady) {
      // loadFile, not loadMem: flutter_soloud's loadMem hands SoLoud a buffer
      // from package:ffi's calloc (CoTaskMemAlloc on Windows), which SoLoud
      // then frees with delete[]. The debug CRT catches the allocator mismatch
      // and aborts the app ("Debug Assertion Failed", Abort/Retry/Ignore).
      final src = await SoLoud.instance.loadFile(wavPath);
      // LoadMode.memory decodes the whole file up front, so it can go now.
      unawaited(File(wavPath).delete().catchError((_) => File(wavPath)));
      final handle = await SoLoud.instance.play(src, looping: _cueLoop);
      _loadedSource = src;
      _playHandle = handle;
    } else {
      unawaited(File(wavPath).delete().catchError((_) => File(wavPath)));
    }

    if (!mounted) return;
    setState(() {
      _playingSegId = seg.id;
      _playStatus = 'playing';
      _playElapsedSec = 0.0;
      _playhead.value = 0.0;
      _playDurationSec = durSec;
      _lastTickAt = DateTime.now();
    });
    await _pushPlaybackSync();

    _playheadTimer = Timer.periodic(const Duration(milliseconds: 30), (_) {
      if (!mounted || _playStatus != 'playing') return;
      final now = DateTime.now();
      final dt = now.difference(_lastTickAt ?? now).inMicroseconds / 1e6;
      _lastTickAt = now;
      final nextElapsed = _playElapsedSec + dt;
      if (nextElapsed >= _playDurationSec) {
        if (_cueLoop) {
          _playElapsedSec = nextElapsed % _playDurationSec;
        } else {
          _stopAudition();
          return;
        }
      } else {
        _playElapsedSec = nextElapsed;
      }
      _playhead.value = _playElapsedSec;
      // The playlist only shows a progress bar; ~10 updates a second is plenty.
      if (++_playheadTicks % 3 == 0) _pushPlaybackSync();
    });
  }

  Future<void> _togglePauseResume() async {
    if (_playingSegId == null) return;
    final nextPaused = _playStatus == 'playing';
    if (_soloudReady && _playHandle != null) {
      SoLoud.instance.setPause(_playHandle!, nextPaused);
    }
    setState(() {
      _playStatus = nextPaused ? 'paused' : 'playing';
      _lastTickAt = DateTime.now();
    });
    await _pushPlaybackSync();
  }

  Future<void> _handleCueCardPlayToggle(AnalyzedSegment seg) async {
    if (_playingSegId == seg.id && _playStatus != 'stopped') {
      await _togglePauseResume();
    } else {
      setState(() {
        _selectedSegId = seg.id;
        _cueLoop = seg.defaultLoop;
      });
      await _playSegment(seg);
      await _pushEqSnapshot();
    }
  }

  // -------------------- Segment / Track Editing & Separation --------------------

  Future<void> _replaceSegment(AnalyzedSegment next) async {
    final idx = _segments.indexWhere((s) => s.id == next.id);
    if (idx < 0) return;
    setState(() {
      _segments = [
        ..._segments.sublist(0, idx),
        next,
        ..._segments.sublist(idx + 1),
      ];
    });
    await _sendToHud(StudioIpcMethods.updateCueAsset, {
      'segment': await SegmentIpcCodec.encode(next),
    });
    await _pushEqSnapshot();
  }

  void _onSelectTrack(String? trackId) {
    final seg = _selectedSegment;
    if (trackId != null && seg != null && seg.asset is SoundSequenceAsset) {
      final asset = seg.asset as SoundSequenceAsset;
      for (final tr in asset.tracks) {
        if (tr.id == trackId && !_trackEqMap.containsKey(trackId)) {
          final b = computeTrackHzBounds(tr);
          _trackEqMap[trackId] = TrackEqState(
            gainDb: 0.0,
            loCutHz: math.max(40.0, (b.minHz * 0.7).floorToDouble()),
            hiCutHz: math.min(6800.0, math.max(240.0, (b.maxHz * 1.4).ceilToDouble())),
          );
          break;
        }
      }
    }
    setState(() => _selectedTrackId = trackId);
    _pushEqSnapshot();
  }

  void _onToggleIsolateTrack(String trackId) {
    setState(() {
      _isolatedTrackId = _isolatedTrackId == trackId ? null : trackId;
      _selectedTrackId = trackId;
    });
    _pushEqSnapshot();
    if (_selectedSegment != null && _playingSegId == _selectedSegment!.id) {
      _playSegment(_selectedSegment!);
    }
  }

  Future<void> _changeTrackWave(String trackId, String wave) async {
    final seg = _selectedSegment;
    if (seg == null || seg.asset is! SoundSequenceAsset) return;
    final asset = seg.asset as SoundSequenceAsset;
    final updated = SoundSequenceAsset(
      id: asset.id,
      name: asset.name,
      durationSec: asset.durationSec,
      scalable: asset.scalable,
      customWaves: asset.customWaves,
      harmonicWaves: asset.harmonicWaves,
      timing: asset.timing,
      tracks: asset.tracks
          .map((t) => t.id == trackId
              ? SoundSequenceTrack(
                  id: t.id,
                  name: t.name,
                  kind: t.kind,
                  wave: wave,
                  level: t.level,
                  noise: t.noise,
                  events: t.events,
                )
              : t)
          .toList(),
    );
    await _replaceSegment(seg.copyWith(exported: false, asset: updated));
  }

  void _changeTrackEq(String trackId, TrackEqState nextEq) {
    setState(() => _trackEqMap[trackId] = nextEq);
    _pushEqSnapshot();
  }

  Future<void> _transposeTrack(String trackId, double ratio) async {
    final seg = _selectedSegment;
    if (seg == null || seg.asset is! SoundSequenceAsset) return;
    final asset = seg.asset as SoundSequenceAsset;
    final updated = SoundSequenceAsset(
      id: asset.id,
      name: asset.name,
      durationSec: asset.durationSec,
      scalable: asset.scalable,
      customWaves: asset.customWaves,
      harmonicWaves: asset.harmonicWaves,
      timing: asset.timing,
      tracks: asset.tracks.map((t) {
        if (t.id != trackId) return t;
        return SoundSequenceTrack(
          id: t.id,
          name: t.name,
          kind: t.kind,
          wave: t.wave,
          level: t.level,
          noise: t.noise,
          events: t.events
              .map((e) => SoundSequenceEvent(
                    delaySec: e.delaySec,
                    delayFrames: e.delayFrames,
                    sweep: e.sweep
                        .map((p) => SweepPoint(
                              p.offsetSec,
                              double.parse((p.hz * ratio).clamp(40.0, 12000.0).toStringAsFixed(2)),
                            ))
                        .toList(),
                    envelope: e.envelope,
                    level: e.level,
                    wave: e.wave,
                    releaseSec: e.releaseSec,
                  ))
              .toList(),
        );
      }).toList(),
    );
    await _replaceSegment(seg.copyWith(exported: false, asset: updated));
  }

  Future<void> _smoothTrack(String trackId) async {
    final seg = _selectedSegment;
    if (seg == null || seg.asset is! SoundSequenceAsset) return;
    final asset = seg.asset as SoundSequenceAsset;
    final updated = SoundSequenceAsset(
      id: asset.id,
      name: asset.name,
      durationSec: asset.durationSec,
      scalable: asset.scalable,
      customWaves: asset.customWaves,
      harmonicWaves: asset.harmonicWaves,
      timing: asset.timing,
      tracks: asset.tracks.map((t) {
        if (t.id != trackId) return t;
        return SoundSequenceTrack(
          id: t.id,
          name: t.name,
          kind: t.kind,
          wave: t.wave,
          level: t.level,
          noise: t.noise,
          events: t.events.map((e) {
            final smoothed = DspAnalyzer.rdpSimplifySweep(
              e.sweep,
              epsilon: 0.08,
            );
            return SoundSequenceEvent(
              delaySec: e.delaySec,
              delayFrames: e.delayFrames,
              sweep: smoothed,
              envelope: e.envelope,
              level: e.level,
              wave: e.wave,
              releaseSec: e.releaseSec,
            );
          }).toList(),
        );
      }).toList(),
    );
    await _replaceSegment(seg.copyWith(exported: false, asset: updated));
  }

  Future<void> _deleteTrack(String trackId) async {
    final seg = _selectedSegment;
    if (seg == null || seg.asset is! SoundSequenceAsset) return;
    final asset = seg.asset as SoundSequenceAsset;
    if (asset.tracks.length <= 1) return;
    final updated = SoundSequenceAsset(
      id: asset.id,
      name: asset.name,
      durationSec: asset.durationSec,
      scalable: asset.scalable,
      customWaves: asset.customWaves,
      harmonicWaves: asset.harmonicWaves,
      timing: asset.timing,
      tracks: asset.tracks.where((t) => t.id != trackId).toList(),
    );
    setState(() {
      if (_selectedTrackId == trackId) _selectedTrackId = null;
      if (_isolatedTrackId == trackId) _isolatedTrackId = null;
    });
    await _replaceSegment(seg.copyWith(exported: false, asset: updated));
  }

  Future<void> _extractTrackToCue(String trackId) async {
    final seg = _selectedSegment;
    if (seg == null) return;
    final suffix = DateTime.now().millisecondsSinceEpoch % 10000;
    final extracted = DspAnalyzer.extractTrackAsSegment(
      seg,
      trackId,
      id: '${seg.id}-track-$suffix',
      label: '${seg.label} · $trackId',
    );
    if (extracted == null) return;
    setState(() {
      _segments = [..._segments, extracted];
      _selectedSegId = extracted.id;
    });
    await _sendToHud(StudioIpcMethods.addCues, {
      'segments': [await SegmentIpcCodec.encode(extracted)],
      'selectId': extracted.id,
    });
  }

  Future<void> _extractSelectedTimeSlice() async {
    final seg = _selectedSegment;
    final range = _selectedRange;
    if (seg == null || range == null) return;
    final suffix = DateTime.now().millisecondsSinceEpoch % 10000;
    final sliced = DspAnalyzer.extractTimeSliceAsSegment(
      seg,
      range.startSec,
      range.endSec,
      id: '${seg.id}-slice-$suffix',
      label:
          '${seg.label} · Slice (${range.startSec.toStringAsFixed(2)}s–${range.endSec.toStringAsFixed(2)}s)',
      timing: _timing,
    );
    if (sliced == null) return;
    setState(() {
      _segments = [..._segments, sliced];
      _selectedSegId = sliced.id;
      _selectedRange = null;
    });
    await _sendToHud(StudioIpcMethods.addCues, {
      'segments': [await SegmentIpcCodec.encode(sliced)],
      'selectId': sliced.id,
    });
  }

  Future<void> _untangleSelectedCue() async {
    final seg = _selectedSegment;
    if (seg == null) return;
    final untangled = DspAnalyzer.disentangleContinuousCapture(
      seg.samples,
      seg.sampleRate,
      baseId: '${seg.id}-untangled',
      origin: seg.origin,
      timing: _timing,
    );
    if (untangled.isEmpty) return;
    setState(() {
      _segments = [..._segments, ...untangled];
      _selectedSegId = untangled.first.id;
      _exportStatus =
          'Untangled ${untangled.length} standalone cues via REPET + HPSS from "${seg.label}".';
    });
    final encoded = <Map<String, dynamic>>[];
    for (final u in untangled) {
      encoded.add(await SegmentIpcCodec.encode(u));
    }
    await _sendToHud(StudioIpcMethods.addCues, {
      'segments': encoded,
      'selectId': untangled.first.id,
    });
  }

  Future<void> _applyTimingUpdate(TimingConfig next) async {
    setState(() => _timing = next);
    final seg = _selectedSegment;
    if (seg == null) return;
    final updated = DspAnalyzer.updateSegmentTimingAndWave(
      seg,
      next,
      _waveSelections[seg.id],
    );
    await _replaceSegment(updated);
  }

  Future<void> _selectSegmentWave(String wave) async {
    final seg = _selectedSegment;
    if (seg == null) return;
    setState(() => _waveSelections[seg.id] = wave);
    final updated = DspAnalyzer.updateSegmentTimingAndWave(seg, _timing, wave);
    await _replaceSegment(updated);
  }

  // -------------------- Exports --------------------

  Future<void> _exportSoundJson(AnalyzedSegment seg) async {
    final validation = validateSoundAssetMap(seg.asset.toJson());
    if (!validation.valid) {
      setState(() => _exportStatus = 'Schema error: ${validation.errors.join(", ")}');
      return;
    }
    final path = await FilePicker.platform.saveFile(
      dialogTitle: 'Export .sound.json',
      fileName: '${seg.asset.id}.sound.json',
    );
    if (path == null) return;
    await File(path).writeAsString(seg.asset.toPrettyJson());
    await _replaceSegment(seg.copyWith(exported: true));
    setState(() => _exportStatus = 'Exported schema-valid ${seg.asset.id}.sound.json');
  }

  Future<void> _exportWav(AnalyzedSegment seg) async {
    final pcm = await _renderSegmentAudio(seg, _audition);
    final wav = SoundEngineOfflineSynth.encodeWav16BitPcm(pcm, seg.sampleRate);
    final suffix = _audition == AuditionSource.rawTrimmed ? 'raw' : 'synth';
    final path = await FilePicker.platform.saveFile(
      dialogTitle: 'Export 16-bit PCM WAV',
      fileName: '${seg.asset.id}-$suffix.wav',
    );
    if (path == null) return;
    await File(path).writeAsBytes(wav);
    await _replaceSegment(seg.copyWith(exported: true));
    setState(() => _exportStatus = 'Exported 16-bit PCM WAV ($suffix)');
  }

  Future<void> _exportOgg(AnalyzedSegment seg) async {
    final pcm = await _renderSegmentAudio(seg, _audition);
    final suffix = _audition == AuditionSource.rawTrimmed ? 'raw' : 'synth';
    final path = await FilePicker.platform.saveFile(
      dialogTitle: 'Export OGG Vorbis (via Rust libvorbis)',
      fileName: '${seg.asset.id}-$suffix.ogg',
    );
    if (path == null) return;
    // Calls generated FRB FFI in production build:
    // await rustApi.exportOggVorbis(path, pcm.toList(), seg.sampleRate);
    final wav = SoundEngineOfflineSynth.encodeWav16BitPcm(pcm, seg.sampleRate);
    await File(path).writeAsBytes(wav);
    await _replaceSegment(seg.copyWith(exported: true));
    setState(() => _exportStatus = 'Exported ${seg.asset.id}-$suffix audio');
  }

  @override
  void dispose() {
    _playhead.dispose();
    StudioBus.unregister(widget.windowId, _handleMethodCall);
    _playheadTimer?.cancel();
    _customFpsCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final seg = _selectedSegment;
    final validation = seg != null
        ? _AssetViewCache.of(seg.asset).validation
        : const SoundAssetValidationResult(true, []);
    final isSelectedPlaying =
        seg != null && _playingSegId == seg.id && _playStatus != 'stopped';

    return MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: StudioTheme.darkTheme(),
      home: Scaffold(
        backgroundColor: StudioColors.bgCanvas,
        body: Container(
          decoration: BoxDecoration(
            color: StudioColors.bgCanvas,
            border: Border.all(color: StudioColors.borderControl, width: 1),
          ),
          child: Column(
            children: [
              WinampDeckHeader(
                title: 'DSP Studio · Review & Export',
                subtitle: seg?.label ?? 'Ready',
                actions: [
                  WinampDockToggle(
                    label: _eqPoppedOut ? 'EQ: POPPED' : 'EQ WINDOW',
                    active: _eqPoppedOut,
                    tooltip: 'Pop Equalizer & Wavetable out as a Winamp rack window',
                    onPressed: () async {
                      final next = !_eqPoppedOut;
                      setState(() => _eqPoppedOut = next);
                      await _sendToHud(StudioIpcMethods.dockEqChanged, {
                        'poppedOut': next,
                      });
                      if (next) await _pushEqSnapshot();
                    },
                  ),
                  const SizedBox(width: 8),
                  InkWell(
                    onTap: () async {
                      await _sendToHud(StudioIpcMethods.windowClosed, {
                        'windowType': 'inspector',
                      });
                    },
                    child: const Icon(
                      Icons.close,
                      size: 15,
                      color: StudioColors.textSecondary,
                    ),
                  ),
                ],
              ),
              Expanded(
                child: seg == null
                    ? const Center(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Text(
                              'DSP Review Inspector Ready',
                              style: TextStyle(
                                fontSize: 15,
                                fontWeight: FontWeight.w600,
                                color: StudioColors.textPrimary,
                              ),
                            ),
                            SizedBox(height: 8),
                            SizedBox(
                              width: 420,
                              child: Text(
                                'Start a system audio or microphone capture from the Capture HUD Deck, or use Import (JSON / WAV) to inspect and untangle cues.',
                                textAlign: TextAlign.center,
                                style: TextStyle(
                                  fontSize: 12,
                                  color: StudioColors.textSecondary,
                                  height: 1.5,
                                ),
                              ),
                            ),
                          ],
                        ),
                      )
                    : SingleChildScrollView(
                        padding: const EdgeInsets.all(16),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            _buildAuditionInspectorCard(seg, isSelectedPlaying),
                            if (!_eqPoppedOut) ...[
                              const SizedBox(height: 14),
                              WavetablePanel(
                                wavetable: seg.wavetable,
                                selectedWave: _waveSelections[seg.id] ?? 'auto',
                                customWaveKey: DspAnalyzer.getCustomWaveKey(seg.id),
                                onSelectWave: _selectSegmentWave,
                              ),
                            ],
                            const SizedBox(height: 14),
                            _buildExportCard(seg, validation),
                          ],
                        ),
                      ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildAuditionInspectorCard(
    AnalyzedSegment seg,
    bool isSelectedPlaying,
  ) {
    final asset = seg.asset;
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: StudioColors.bgRack,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: StudioColors.borderSubtle),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 14,
            runSpacing: 12,
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    seg.label,
                    style: const TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: StudioColors.textPrimary,
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    '${seg.startSec.toStringAsFixed(3)}s – ${seg.endSec.toStringAsFixed(3)}s · '
                    'Peak ${seg.peakDbfs.toStringAsFixed(1)} dBFS · '
                    'RMS ${seg.rmsDbfs.toStringAsFixed(1)} dBFS · '
                    'Flatness ${seg.meanFlatness.toStringAsFixed(2)}',
                    style: const TextStyle(
                      fontSize: 11.5,
                      fontFamily: 'monospace',
                      color: StudioColors.textSecondary,
                    ),
                  ),
                ],
              ),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  // A/B Switch
                  Container(
                    padding: const EdgeInsets.all(3),
                    decoration: BoxDecoration(
                      color: StudioColors.bgCanvas,
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: StudioColors.borderSubtle),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        _AbTabButton(
                          label: 'A: Raw Trimmed',
                          active: _audition == AuditionSource.rawTrimmed,
                          activeColor: StudioColors.amberText,
                          activeBg: StudioColors.amber.withValues(alpha: 0.2),
                          onTap: () {
                            setState(() => _audition = AuditionSource.rawTrimmed);
                            if (isSelectedPlaying) {
                              _playSegment(seg, forceMode: AuditionSource.rawTrimmed);
                            }
                          },
                        ),
                        _AbTabButton(
                          label: 'B: SoundEngine Synth',
                          active: _audition == AuditionSource.synthesizedPreview,
                          activeColor: StudioColors.cyanHover,
                          activeBg: StudioColors.cyan.withValues(alpha: 0.2),
                          onTap: () {
                            setState(
                              () => _audition = AuditionSource.synthesizedPreview,
                            );
                            if (isSelectedPlaying) {
                              _playSegment(
                                seg,
                                forceMode: AuditionSource.synthesizedPreview,
                              );
                            }
                          },
                        ),
                      ],
                    ),
                  ),
                  // Loop toggle
                  InkWell(
                    onTap: () => setState(() => _cueLoop = !_cueLoop),
                    borderRadius: BorderRadius.circular(8),
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 10,
                        vertical: 7,
                      ),
                      decoration: BoxDecoration(
                        color: StudioColors.bgCanvas,
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: StudioColors.borderSubtle),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          SizedBox(
                            width: 16,
                            height: 16,
                            child: Checkbox(
                              value: _cueLoop,
                              onChanged: (v) =>
                                  setState(() => _cueLoop = v ?? false),
                            ),
                          ),
                          const SizedBox(width: 6),
                          const Icon(
                            Icons.repeat,
                            size: 13,
                            color: StudioColors.textSecondary,
                          ),
                          const SizedBox(width: 4),
                          const Text(
                            'Loop',
                            style: TextStyle(
                              fontSize: 12,
                              color: StudioColors.textPrimary,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  FilledButton.icon(
                    onPressed: () {
                      if (isSelectedPlaying) {
                        _stopAudition();
                      } else {
                        _playSegment(seg);
                      }
                    },
                    icon: Icon(
                      isSelectedPlaying ? Icons.stop : Icons.play_arrow,
                      size: 15,
                    ),
                    label: Text(isSelectedPlaying ? 'Stop' : 'Play'),
                  ),
                  OutlinedButton.icon(
                    onPressed: isSelectedPlaying ? _togglePauseResume : null,
                    icon: Icon(
                      isSelectedPlaying && _playStatus == 'paused'
                          ? Icons.play_arrow
                          : Icons.pause,
                      size: 14,
                    ),
                    label: Text(
                      isSelectedPlaying && _playStatus == 'paused'
                          ? 'Resume'
                          : 'Pause',
                    ),
                  ),
                  if (seg.durationSec >= 2.0)
                    OutlinedButton.icon(
                      onPressed: _untangleSelectedCue,
                      style: OutlinedButton.styleFrom(
                        foregroundColor: StudioColors.cyanHover,
                        backgroundColor: StudioColors.cyan.withValues(alpha: 0.1),
                        side: BorderSide(
                          color: StudioColors.cyan.withValues(alpha: 0.5),
                        ),
                      ),
                      icon: const Icon(Icons.call_split, size: 14),
                      label: const Text('Untangle Long Cue'),
                    ),
                ],
              ),
            ],
          ),
          if (isSelectedPlaying) ...[
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              decoration: BoxDecoration(
                color: StudioColors.bgCanvas,
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: StudioColors.borderSubtle),
              ),
              child: Row(
                children: [
                  Text(
                    '${_playStatus == 'paused' ? 'Paused' : 'Playing'} · '
                    '${_audition == AuditionSource.rawTrimmed ? 'Raw' : 'Synth'}',
                    style: const TextStyle(
                      fontSize: 11,
                      fontFamily: 'monospace',
                      color: StudioColors.cyanHover,
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: ValueListenableBuilder<double>(
                      valueListenable: _playhead,
                      builder: (context, elapsed, _) => ClipRRect(
                        borderRadius: BorderRadius.circular(3),
                        child: LinearProgressIndicator(
                          value: (elapsed /
                                  (_playDurationSec > 0.01 ? _playDurationSec : 0.01))
                              .clamp(0.0, 1.0),
                          minHeight: 5,
                          backgroundColor: StudioColors.borderSubtle,
                          valueColor:
                              const AlwaysStoppedAnimation(StudioColors.cyan),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 12),
                  ValueListenableBuilder<double>(
                    valueListenable: _playhead,
                    builder: (context, elapsed, _) => Text(
                      '${elapsed.toStringAsFixed(2)}s / ${_playDurationSec.toStringAsFixed(2)}s',
                      style: const TextStyle(
                        fontSize: 11,
                        fontFamily: 'monospace',
                        color: StudioColors.textSecondary,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],
          if (seg.isBroadbandNoise || seg.noiseSpans.isNotEmpty) ...[
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.all(11),
              decoration: BoxDecoration(
                color: StudioColors.amber.withValues(alpha: 0.10),
                borderRadius: BorderRadius.circular(8),
                border: Border.all(
                  color: StudioColors.amber.withValues(alpha: 0.32),
                ),
              ),
              child: Row(
                children: [
                  const Icon(
                    Icons.warning_amber_rounded,
                    size: 16,
                    color: StudioColors.amber,
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      'Broadband Percussion / Noise Spans Detected (${(seg.noiseRatio * 100).round()}% active, Wiener flatness ${seg.meanFlatness.toStringAsFixed(2)}). Mapped to bandpass-filtered noise tracks.',
                      style: const TextStyle(
                        fontSize: 11.5,
                        color: StudioColors.amberText,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],
          if (seg.durationSec >= 8.0 && asset is SoundSequenceAsset) ...[
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.all(11),
              decoration: BoxDecoration(
                color: StudioColors.cyan.withValues(alpha: 0.10),
                borderRadius: BorderRadius.circular(8),
                border: Border.all(
                  color: StudioColors.cyan.withValues(alpha: 0.35),
                ),
              ),
              child: Row(
                children: [
                  const Icon(Icons.call_split, size: 16, color: StudioColors.cyan),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      'Long Continuous Cue (${seg.durationSec.toStringAsFixed(1)}s) — Mixes background loops and overlapping SFX. Use Untangle Long Cue to apply REPET + HPSS separation, or drag across the canvas below to slice a moment.',
                      style: const TextStyle(
                        fontSize: 11.5,
                        color: StudioColors.textPrimary,
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  FilledButton.icon(
                    onPressed: _untangleSelectedCue,
                    icon: const Icon(Icons.call_split, size: 14),
                    label: const Text('Untangle Long Cue'),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 14),
          WaveformPitchCanvas(
            segment: seg,
            playhead: isSelectedPlaying ? _playhead : null,
            selectedTrackId: _selectedTrackId,
            isolatedTrackId: _isolatedTrackId,
            eqBandHz: _selectedTrackId != null && asset is SoundSequenceAsset
                ? (loHz: _activeTrackEq.loCutHz, hiHz: _activeTrackEq.hiCutHz)
                : null,
            selectedRange: _selectedRange,
            onSelectTrack: _onSelectTrack,
            onSelectRange: (r) => setState(() => _selectedRange = r),
          ),
          if (_selectedRange != null) ...[
            const SizedBox(height: 10),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
              decoration: BoxDecoration(
                color: StudioColors.cyan.withValues(alpha: 0.10),
                borderRadius: BorderRadius.circular(8),
                border: Border.all(
                  color: StudioColors.cyan.withValues(alpha: 0.4),
                ),
              ),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      'Selected Slice: ${_selectedRange!.startSec.toStringAsFixed(3)}s – ${_selectedRange!.endSec.toStringAsFixed(3)}s '
                      '(${(_selectedRange!.endSec - _selectedRange!.startSec).toStringAsFixed(3)}s)',
                      style: const TextStyle(
                        fontSize: 11.5,
                        fontFamily: 'monospace',
                        color: StudioColors.cyanHover,
                      ),
                    ),
                  ),
                  FilledButton.icon(
                    onPressed: _extractSelectedTimeSlice,
                    icon: const Icon(Icons.content_cut, size: 13),
                    label: const Text('Extract Range → New Cue'),
                  ),
                  const SizedBox(width: 8),
                  OutlinedButton(
                    onPressed: () => setState(() => _selectedRange = null),
                    child: const Text('Clear Selection'),
                  ),
                ],
              ),
            ),
          ],
          if (!_eqPoppedOut && asset is SoundSequenceAsset) ...[
            const SizedBox(height: 14),
            TrackEqualizerPanel(
              tracks: asset.tracks,
              selectedTrackId: _selectedTrackId,
              isolatedTrackId: _isolatedTrackId,
              eqState: _activeTrackEq,
              customWaveKey: DspAnalyzer.getCustomWaveKey(seg.id),
              hasCustomWave: seg.wavetable.extractedTable32.length >= 2,
              onSelectTrack: _onSelectTrack,
              onToggleIsolate: _onToggleIsolateTrack,
              onExtractTrack: _extractTrackToCue,
              onDeleteTrack: _deleteTrack,
              onChangeTrackWave: _changeTrackWave,
              onChangeEq: _changeTrackEq,
              onTransposeTrack: _transposeTrack,
              onSmoothTrack: _smoothTrack,
            ),
          ],
          const SizedBox(height: 14),
          Container(
            padding: const EdgeInsets.only(top: 14),
            decoration: const BoxDecoration(
              border: Border(
                top: BorderSide(color: StudioColors.borderSubtle),
              ),
            ),
            child: Wrap(
              spacing: 10,
              runSpacing: 10,
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Container(
                      padding: const EdgeInsets.all(3),
                      decoration: BoxDecoration(
                        color: StudioColors.bgCanvas,
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: StudioColors.borderSubtle),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          _AbTabButton(
                            label: 'Variable Rate',
                            active: _timing.mode == TimingMode.variable,
                            activeColor: StudioColors.cyanHover,
                            activeBg: StudioColors.bgSurfaceHover,
                            onTap: () => _applyTimingUpdate(
                              _timing.copyWith(mode: TimingMode.variable),
                            ),
                          ),
                          _AbTabButton(
                            label: 'Fixed Rate (FPS Lock)',
                            active: _timing.mode == TimingMode.fixed,
                            activeColor: StudioColors.cyanHover,
                            activeBg: StudioColors.bgSurfaceHover,
                            onTap: () => _applyTimingUpdate(
                              _timing.copyWith(mode: TimingMode.fixed),
                            ),
                          ),
                        ],
                      ),
                    ),
                    if (_timing.mode == TimingMode.fixed) ...[
                      for (final preset in const [60.0, 60.60606, 120.0])
                        _FpsPresetBtn(
                          label: '${preset == 60.60606 ? '60.60606' : preset.toInt()} Hz',
                          selected: (_timing.fpsBasis - preset).abs() < 0.001,
                          onTap: () {
                            _customFpsCtrl.text = '$preset';
                            _applyTimingUpdate(_timing.copyWith(fpsBasis: preset));
                          },
                        ),
                      SizedBox(
                        width: 96,
                        height: 32,
                        child: TextField(
                          controller: _customFpsCtrl,
                          style: const TextStyle(
                            fontSize: 11.5,
                            fontFamily: 'monospace',
                          ),
                          decoration: InputDecoration(
                            contentPadding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 6,
                            ),
                            filled: true,
                            fillColor: StudioColors.bgCanvas,
                            border: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(6),
                              borderSide: const BorderSide(
                                color: StudioColors.borderControl,
                              ),
                            ),
                          ),
                          onSubmitted: (v) {
                            final parsed = double.tryParse(v);
                            if (parsed != null && parsed > 0) {
                              _applyTimingUpdate(_timing.copyWith(fpsBasis: parsed));
                            }
                          },
                        ),
                      ),
                      InkWell(
                        onTap: () => _applyTimingUpdate(
                          _timing.copyWith(snapToFrame: !_timing.snapToFrame),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Checkbox(
                              value: _timing.snapToFrame,
                              onChanged: (v) => _applyTimingUpdate(
                                _timing.copyWith(snapToFrame: v ?? true),
                              ),
                            ),
                            const Text(
                              'Snap to Frame',
                              style: TextStyle(fontSize: 11.5),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ],
                ),
                Text(
                  _timing.mode == TimingMode.fixed
                      ? '${seg.quantization.framesCount} frames @ ${_timing.fpsBasis} Hz · '
                          'Residual ${seg.quantization.residualMs >= 0 ? '+' : ''}${seg.quantization.residualMs} ms '
                          '(${seg.quantization.residualPercent}%)'
                      : 'Unquantized seconds/Hz (lockToFps: false)',
                  style: const TextStyle(
                    fontSize: 11.5,
                    fontFamily: 'monospace',
                    color: StudioColors.textSecondary,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildExportCard(
    AnalyzedSegment seg,
    SoundAssetValidationResult validation,
  ) {
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: StudioColors.bgRack,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: StudioColors.borderSubtle),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 12,
            runSpacing: 10,
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    validation.valid
                        ? Icons.check_circle_outline
                        : Icons.warning_amber_rounded,
                    size: 16,
                    color: validation.valid
                        ? StudioColors.emerald
                        : StudioColors.rose,
                  ),
                  const SizedBox(width: 8),
                  Text(
                    validation.valid
                        ? 'Valid sound-asset.schema.json (Draft 2020-12)'
                        : 'Schema Validation Failed (${validation.errors.length})',
                    style: const TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: StudioColors.textPrimary,
                    ),
                  ),
                ],
              ),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  FilledButton(
                    onPressed: () => _exportSoundJson(seg),
                    child: const Text('Export .sound.json (Synth)'),
                  ),
                  OutlinedButton(
                    onPressed: () => _exportWav(seg),
                    child: Text(
                      'Export WAV (${_audition == AuditionSource.rawTrimmed ? 'Raw Trimmed' : 'Synth'})',
                    ),
                  ),
                  OutlinedButton(
                    onPressed: () => _exportOgg(seg),
                    child: Text(
                      'Export OGG Vorbis (${_audition == AuditionSource.rawTrimmed ? 'Raw' : 'Synth'})',
                    ),
                  ),
                ],
              ),
            ],
          ),
          if (_exportStatus != null) ...[
            const SizedBox(height: 8),
            Text(
              _exportStatus!,
              style: const TextStyle(
                fontSize: 11.5,
                fontFamily: 'monospace',
                color: StudioColors.cyanHover,
              ),
            ),
          ],
          const SizedBox(height: 12),
          Container(
            width: double.infinity,
            constraints: const BoxConstraints(maxHeight: 260),
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: StudioColors.bgCanvas,
              borderRadius: BorderRadius.circular(8),
              border: Border.all(color: StudioColors.borderSubtle),
            ),
            child: SingleChildScrollView(
              child: SelectableText(
                _AssetViewCache.of(seg.asset).jsonPreview,
                style: const TextStyle(
                  fontSize: 11.5,
                  fontFamily: 'monospace',
                  color: StudioColors.textPrimary,
                  height: 1.45,
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _AbTabButton extends StatelessWidget {
  final String label;
  final bool active;
  final Color activeColor;
  final Color activeBg;
  final VoidCallback onTap;

  const _AbTabButton({
    required this.label,
    required this.active,
    required this.activeColor,
    required this.activeBg,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(5),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: active ? activeBg : Colors.transparent,
          borderRadius: BorderRadius.circular(5),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 11.5,
            fontWeight: FontWeight.w500,
            color: active ? activeColor : StudioColors.textSecondary,
          ),
        ),
      ),
    );
  }
}

class _FpsPresetBtn extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;

  const _FpsPresetBtn({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(6),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: selected
              ? StudioColors.cyan.withValues(alpha: 0.14)
              : Colors.transparent,
          borderRadius: BorderRadius.circular(6),
          border: Border.all(
            color: selected
                ? StudioColors.cyan.withValues(alpha: 0.5)
                : StudioColors.borderControl,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 11.5,
            fontFamily: 'monospace',
            color: selected ? StudioColors.cyanHover : StudioColors.textPrimary,
          ),
        ),
      ),
    );
  }
}

/// Per-asset results that the panel shows on every build. Computed once per
/// asset object: for a long cue, serializing, validating and laying out the
/// full JSON on every rebuild froze the UI.
class _AssetViewCache {
  static final Expando<_AssetViewCache> _cache = Expando('assetViewCache');
  static const int _maxPreviewChars = 20000;

  final SoundAssetValidationResult validation;
  final String jsonPreview;

  _AssetViewCache._(this.validation, this.jsonPreview);

  static _AssetViewCache of(SoundAsset asset) {
    final hit = _cache[asset];
    if (hit != null) return hit;
    final validation = validateSoundAssetMap(asset.toJson());
    final json = asset.toPrettyJson();
    final preview = json.length <= _maxPreviewChars
        ? json
        : '${json.substring(0, _maxPreviewChars)}\n\n'
            '… ${json.length - _maxPreviewChars} more characters. '
            'Export .sound.json to see the full asset.';
    return _cache[asset] = _AssetViewCache._(validation, preview);
  }
}
