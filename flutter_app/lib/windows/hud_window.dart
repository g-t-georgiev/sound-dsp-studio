import 'dart:isolate';
import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:window_manager/window_manager.dart';
import '../capture/audio_capture_backend.dart';
import '../dsp/dsp_analyzer.dart';
import '../models/sound_asset.dart';
import '../theme/studio_theme.dart';
import '../widgets/split_import_button.dart';
import 'eq_window.dart';
import 'playlist_window.dart';
import 'review_window.dart';
import 'studio_bus.dart';
import 'studio_ipc.dart';

/// Master Winamp-style Capture HUD Deck (`window_manager`). PL, DSP and EQ are
/// docked panels in this same window and talk to it through [StudioBus].
class HudWindowApp extends StatefulWidget {
  final AudioCaptureBackend backend;

  const HudWindowApp({super.key, required this.backend});

  @override
  State<HudWindowApp> createState() => _HudWindowAppState();
}

class _HudWindowAppState extends State<HudWindowApp> with WindowListener {
  CaptureInputSource _source = CaptureInputSource.systemLoopback;
  CaptureState _state = CaptureState.idle;
  bool _stoppingInProgress = false;
  double _dbfs = -90.0;
  Duration _elapsed = Duration.zero;
  Timer? _clockTimer;
  StreamSubscription<double>? _meterSub;
  StreamSubscription<CaptureState>? _stateSub;

  // Shared workspace state coordinated across Winamp sub-windows
  CapturedAudioBuffer? _lastRawBatch;
  // Id prefix of the cues that came from [_lastRawBatch], so re-segmenting
  // replaces only those cues and leaves earlier takes alone.
  String? _lastBatchPrefix;
  int _batchCounter = 0;
  String _gateMode = 'auto';
  int _minGapMs = 85;
  String _sourceLabel = 'Ready';
  List<AnalyzedSegment> _segments = [];
  String? _selectedSegId;

  // Docked panels (PL / DSP / EQ). A panel's id is set the first time it is
  // shown; it then stays mounted (offstage while hidden) so it keeps its state.
  int? _playlistWinId;
  int? _inspectorWinId;
  int? _eqWinId;
  // Panel widgets are built once and reused, so the HUD's 30 Hz meter and
  // clock rebuilds don't rebuild the (heavy) panels too.
  Widget? _playlistPanel;
  Widget? _inspectorPanel;
  Widget? _eqPanel;
  bool _plVisible = false;
  bool _dspVisible = false;
  bool _eqPoppedOut = false;
  bool _isFullScreen = false;

  @override
  void initState() {
    super.initState();
    windowManager.addListener(this);
    _configureHudWindow();
    StudioBus.register(StudioPanelIds.hud, _handleSubWindowMessage);
    _meterSub = widget.backend.meterDbfsStream.listen((v) {
      if (mounted) setState(() => _dbfs = v);
    });
    _stateSub = widget.backend.stateStream.listen((s) {
      if (!mounted) return;
      if (_stoppingInProgress && s == CaptureState.idle) return;
      setState(() => _state = s);
    });
  }

  Future<void> _configureHudWindow() async {
    await windowManager.ensureInitialized();
    const options = WindowOptions(
      size: Size(760, 100),
      center: false,
      backgroundColor: StudioColors.bgCanvas,
      skipTaskbar: false,
      titleBarStyle: TitleBarStyle.hidden,
      alwaysOnTop: true,
    );
    await windowManager.waitUntilReadyToShow(options, () async {
      await windowManager.setAsFrameless();
      await windowManager.setResizable(false);
      await windowManager.setPosition(WinampDockGeometry.hudOrigin);
      await windowManager.setAlwaysOnTop(true);
      await windowManager.show();
    });
  }

  Future<Map<String, dynamic>> _buildWorkspacePayload() async {
    final encodedSegs = <Map<String, dynamic>>[];
    for (final s in _segments) {
      encodedSegs.add(await SegmentIpcCodec.encode(s));
    }
    return {
      'sourceLabel': _sourceLabel,
      'selectedSegId': _selectedSegId,
      'hasRawBatch': _lastRawBatch != null,
      'gateMode': _gateMode,
      'minGapMs': _minGapMs,
      'eqPoppedOut': _eqPoppedOut,
      'segments': encodedSegs,
    };
  }

  Future<void> _broadcastWorkspace() async {
    SegmentIpcCodec.retainOnly(_segments.map((s) => s.id));
    final payloadJson = jsonEncode(await _buildWorkspacePayload());
    if (_playlistWinId != null) {
      await StudioBus.invokeMethod(
        _playlistWinId!,
        StudioIpcMethods.syncWorkspace,
        payloadJson,
      );
    }
    if (_inspectorWinId != null) {
      await StudioBus.invokeMethod(
        _inspectorWinId!,
        StudioIpcMethods.syncWorkspace,
        payloadJson,
      );
    }
  }

  // Panel layout inside the HUD window (logical pixels).
  static const double _hudHeight = 100;
  static const double _plWidth = 326;
  static const double _rightWidth = 920;
  static const double _panelHeight = 710;
  static const double _eqHeight = 366;
  static const double _dspWithEqHeight = 474;

  bool get _rightColumnVisible => _dspVisible || _eqPoppedOut;

  double get _rightX => _plVisible ? _plWidth : 0;

  double get _dspHeight => _eqPoppedOut ? _dspWithEqHeight : _panelHeight;

  Size _desiredWindowSize() {
    if (!_plVisible && !_rightColumnVisible) return WinampDockGeometry.hudSize;
    final width = math.max<double>(
      WinampDockGeometry.hudSize.width,
      (_plVisible ? _plWidth : 0.0) + (_rightColumnVisible ? _rightWidth : 0.0),
    );
    final rightHeight = _dspVisible
        ? _dspHeight + (_eqPoppedOut ? _eqHeight : 0.0)
        : (_eqPoppedOut ? _eqHeight : 0.0);
    final panelsHeight = math.max<double>(_plVisible ? _panelHeight : 0.0, rightHeight);
    return Size(width, _hudHeight + panelsHeight);
  }

  Future<void> _resizeForPanels() async {
    // Full screen fills the monitor; the docked size is applied on leaving it.
    if (_isFullScreen) return;
    await windowManager.setSize(_desiredWindowSize());
  }

  // Keep the button's icon in sync if full screen changes some other way.
  @override
  void onWindowEnterFullScreen() {
    if (mounted && !_isFullScreen) setState(() => _isFullScreen = true);
  }

  @override
  void onWindowLeaveFullScreen() {
    if (mounted && _isFullScreen) setState(() => _isFullScreen = false);
  }

  Future<void> _toggleFullScreen() async {
    final enter = !_isFullScreen;
    setState(() => _isFullScreen = enter);
    await windowManager.setFullScreen(enter);
    if (!enter) {
      // Restore the docked size and spot, in case panels were toggled meanwhile.
      await _resizeForPanels();
    }
  }

  /// Title-bar button (minimize / full screen / close), styled like close.
  Widget _windowButton({
    required String tooltip,
    required IconData icon,
    required VoidCallback onTap,
  }) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        onTap: onTap,
        child: Icon(icon, size: 15, color: StudioColors.textSecondary),
      ),
    );
  }

  Future<void> _ensurePlaylistWindow({bool show = true}) async {
    if (_playlistWinId == null) {
      final payload = await _buildWorkspacePayload();
      if (!mounted) return;
      setState(() {
        _playlistWinId = StudioPanelIds.playlist;
        _playlistPanel = PlaylistWindowApp(
          windowId: StudioPanelIds.playlist,
          hudWindowId: StudioPanelIds.hud,
          initialPayload: payload,
        );
        if (show) _plVisible = true;
      });
    } else if (show && !_plVisible) {
      setState(() => _plVisible = true);
    }
    await _resizeForPanels();
  }

  Future<void> _ensureInspectorWindow({bool show = true}) async {
    if (_inspectorWinId == null) {
      final payload = await _buildWorkspacePayload();
      if (!mounted) return;
      setState(() {
        _inspectorWinId = StudioPanelIds.inspector;
        _inspectorPanel = ReviewWindowApp(
          windowId: StudioPanelIds.inspector,
          hudWindowId: StudioPanelIds.hud,
          initialPayload: payload,
        );
        if (show) _dspVisible = true;
      });
    } else if (show && !_dspVisible) {
      setState(() => _dspVisible = true);
    }
    await _resizeForPanels();
  }

  Future<void> _ensureEqWindow() async {
    if (_eqWinId == null) {
      setState(() {
        _eqWinId = StudioPanelIds.eq;
        _eqPanel = const EqWindowApp(
          windowId: StudioPanelIds.eq,
          hudWindowId: StudioPanelIds.hud,
          initialPayload: {},
        );
      });
    }
    await _resizeForPanels();
  }

  Future<void> _togglePlaylistDock() async {
    if (_plVisible) {
      setState(() => _plVisible = false);
      await _resizeForPanels();
    } else {
      await _ensurePlaylistWindow(show: true);
    }
  }

  Future<void> _toggleInspectorDock() async {
    if (_dspVisible) {
      setState(() => _dspVisible = false);
      await _resizeForPanels();
    } else {
      await _ensureInspectorWindow(show: true);
    }
  }

  Future<void> _toggleEqDock() async {
    final next = !_eqPoppedOut;
    setState(() => _eqPoppedOut = next);
    if (next) {
      await _ensureEqWindow();
    } else {
      await _resizeForPanels();
    }
    if (_inspectorWinId != null) {
      await StudioBus.invokeMethod(
        _inspectorWinId!,
        StudioIpcMethods.dockEqChanged,
        jsonEncode({'poppedOut': next}),
      );
    }
  }

  Future<dynamic> _handleSubWindowMessage(
    MethodCall call,
    int fromWindowId,
  ) async {
    final argsStr = call.arguments as String? ?? '{}';
    final map = jsonDecode(argsStr) as Map<String, dynamic>;

    switch (call.method) {
      case StudioIpcMethods.selectCue:
        _selectedSegId = map['segId'] as String?;
        if (_playlistWinId != null && fromWindowId != _playlistWinId) {
          await StudioBus.invokeMethod(
            _playlistWinId!,
            StudioIpcMethods.selectCue,
            argsStr,
          );
        }
        if (_inspectorWinId != null && fromWindowId != _inspectorWinId) {
          await StudioBus.invokeMethod(
            _inspectorWinId!,
            StudioIpcMethods.selectCue,
            argsStr,
          );
        }
        break;

      case StudioIpcMethods.playCueAction:
        await _ensureInspectorWindow(show: true);
        if (_inspectorWinId != null) {
          await StudioBus.invokeMethod(
            _inspectorWinId!,
            StudioIpcMethods.playCueAction,
            argsStr,
          );
        }
        break;

      case StudioIpcMethods.syncPlaybackState:
        if (_playlistWinId != null) {
          await StudioBus.invokeMethod(
            _playlistWinId!,
            StudioIpcMethods.syncPlaybackState,
            argsStr,
          );
        }
        break;

      case StudioIpcMethods.resegmentBatch:
        _gateMode = map['gateMode'] as String? ?? 'auto';
        _minGapMs = (map['minGapMs'] as num?)?.toInt() ?? 85;
        await _analyzeRawBatch(_lastRawBatch, resegment: true);
        break;

      case StudioIpcMethods.clearCues:
        _segments = [];
        _selectedSegId = null;
        _lastRawBatch = null;
        _lastBatchPrefix = null;
        _sourceLabel = 'Ready';
        await _broadcastWorkspace();
        break;

      case StudioIpcMethods.updateCueAsset:
        final seg = await SegmentIpcCodec.decode(
          Map<String, dynamic>.from(map['segment'] as Map),
        );
        final idx = _segments.indexWhere((s) => s.id == seg.id);
        if (idx >= 0) {
          _segments[idx] = seg;
        }
        if (_playlistWinId != null) {
          await StudioBus.invokeMethod(
            _playlistWinId!,
            StudioIpcMethods.syncWorkspace,
            jsonEncode(await _buildWorkspacePayload()),
          );
        }
        break;

      case StudioIpcMethods.addCues:
        final incoming = (map['segments'] as List?) ?? const [];
        for (final item in incoming) {
          _segments.add(
            await SegmentIpcCodec.decode(
                Map<String, dynamic>.from(item as Map)),
          );
        }
        _selectedSegId = map['selectId'] as String? ?? _selectedSegId;
        await _broadcastWorkspace();
        break;

      case StudioIpcMethods.dockEqChanged:
        final popped = map['poppedOut'] as bool? ?? false;
        if (mounted) setState(() => _eqPoppedOut = popped);
        if (popped) {
          await _ensureEqWindow();
        } else {
          await _resizeForPanels();
        }
        if (_inspectorWinId != null && fromWindowId != _inspectorWinId) {
          await StudioBus.invokeMethod(
            _inspectorWinId!,
            StudioIpcMethods.dockEqChanged,
            argsStr,
          );
        }
        break;

      case StudioIpcMethods.syncEqSelection:
        if (_eqPoppedOut && _eqWinId != null) {
          await StudioBus.invokeMethod(
            _eqWinId!,
            StudioIpcMethods.syncEqSelection,
            argsStr,
          );
        }
        break;

      case StudioIpcMethods.eqAction:
        if (_inspectorWinId != null) {
          await StudioBus.invokeMethod(
            _inspectorWinId!,
            StudioIpcMethods.eqAction,
            argsStr,
          );
        }
        break;

      case StudioIpcMethods.windowClosed:
        final wType = map['windowType'] as String?;
        if (mounted) {
          setState(() {
            if (wType == 'playlist') _plVisible = false;
            if (wType == 'inspector') _dspVisible = false;
          });
          await _resizeForPanels();
        }
        break;
    }
    return null;
  }

  /// Segments [batch] into cues and adds them after the cues already loaded.
  /// With [resegment], the cues from the previous analysis of the same batch
  /// are replaced instead. A batch with no sound adds nothing and keeps the
  /// existing cues.
  Future<void> _analyzeRawBatch(
    CapturedAudioBuffer? batch, {
    SegmentOrigin origin = SegmentOrigin.recording,
    bool resegment = false,
  }) async {
    if (batch == null || batch.monoSamples.isEmpty) return;

    final threshDbfs =
        _gateMode == 'auto' ? -44.0 : (double.tryParse(_gateMode) ?? -44.0);
    // Segmentation + per-cue analysis is heavy (seconds to minutes for long
    // captures, far longer in debug builds). Run it off the UI isolate so the
    // HUD keeps painting. Only plain locals are captured by the closure.
    final samples = batch.monoSamples;
    final sampleRate = batch.sampleRate;
    final options = SegmentationOptions(
      silenceThresholdDbfs: threshDbfs,
      minSilenceGapMs: _minGapMs,
      minSegmentMs: 45,
      adaptiveGate: _gateMode == 'auto',
    );
    final stamp = '${DateTime.now().millisecondsSinceEpoch % 100000}'
        '-${++_batchCounter}';
    final prefix = 'captured-sound-$stamp-';
    final nextSegs = await Isolate.run(() {
      final slices = DspAnalyzer.segmentAudioBuffer(
        samples,
        sampleRate,
        options: options,
      );
      final segs = <AnalyzedSegment>[];
      for (var i = 0; i < slices.length; i++) {
        final sl = slices[i];
        segs.add(DspAnalyzer.analyzeSingleSegment(
          sl.samples,
          sampleRate,
          id: 'captured-sound-$stamp-${i + 1}',
          label: 'Segment ${i + 1} (${sl.startSec.toStringAsFixed(2)}s)',
          startSec: sl.startSec,
          endSec: sl.endSec,
          silenceBeforeMs: sl.silenceBeforeMs,
          origin: origin,
        ));
      }
      return segs;
    });
    if (!mounted) return;
    if (nextSegs.isEmpty) {
      // Nothing above the gate: keep what's loaded rather than wiping it.
      if (!resegment) {
        _sourceLabel = 'No sound detected · ${batch.sourceLabel}';
        await _broadcastWorkspace();
      }
      return;
    }

    final oldPrefix = resegment ? _lastBatchPrefix : null;
    _lastRawBatch = batch;
    _lastBatchPrefix = prefix;
    _sourceLabel = batch.sourceLabel;
    _segments = [
      ..._segments.where(
        (s) => oldPrefix == null || !s.id.startsWith(oldPrefix),
      ),
      ...nextSegs,
    ];
    _selectedSegId = nextSegs.first.id;
    await _ensurePlaylistWindow(show: true);
    await _ensureInspectorWindow(show: true);
    await _broadcastWorkspace();
  }

  Future<void> _onStartOrResume() async {
    if (_stoppingInProgress || _state == CaptureState.stopping) return;
    if (_state == CaptureState.paused) {
      await widget.backend.resumeCapture();
      _startClock();
      return;
    }
    await widget.backend.startCapture(_source);
    _elapsed = Duration.zero;
    _startClock();
  }

  Future<void> _onPause() async {
    if (_stoppingInProgress || _state != CaptureState.recording) return;
    await widget.backend.pauseCapture();
    _clockTimer?.cancel();
  }

  Future<void> _onStop() async {
    if (_stoppingInProgress ||
        _state == CaptureState.idle ||
        _state == CaptureState.stopping) {
      return;
    }
    _stoppingInProgress = true;
    _clockTimer?.cancel();
    setState(() {
      _state = CaptureState.stopping;
      _dbfs = -90.0;
    });
    // Allow Flutter to paint the disabled "Stopping..." button before FFI/DSP teardown
    await Future<void>.delayed(const Duration(milliseconds: 16));
    try {
      final buffer = await widget.backend.stopCapture();
      await _analyzeRawBatch(buffer, origin: SegmentOrigin.recording);
    } finally {
      _stoppingInProgress = false;
      if (mounted) {
        setState(() => _state = CaptureState.idle);
      }
    }
  }

  Future<void> _pickAndOpenImport(ImportFileFormat format) async {
    if (format == ImportFileFormat.wav) {
      final res = await FilePicker.platform.pickFiles(
        type: FileType.custom,
        allowedExtensions: ['wav'],
      );
      if (res == null || res.files.single.path == null) return;
      final buffer = await widget.backend.importWavFile(res.files.single.path!);
      await _analyzeRawBatch(buffer, origin: SegmentOrigin.wavImport);
      return;
    }

    final res = await FilePicker.platform.pickFiles(
      type: FileType.custom,
      allowedExtensions: ['json'],
    );
    if (res == null || res.files.single.path == null) return;
    final rawText = await File(res.files.single.path!).readAsString();
    final decoded = jsonDecode(rawText) as Map<String, dynamic>;
    final validation = validateSoundAssetMap(decoded);
    if (!validation.valid) return;

    final asset = SoundAsset.fromJson(decoded);
    final seg = DspAnalyzer.createSegmentFromSoundAsset(
      asset,
      id: asset.id,
      label: asset.name,
      origin: SegmentOrigin.jsonImport,
    );
    _sourceLabel = res.files.single.name;
    _segments = [..._segments.where((s) => s.id != seg.id), seg];
    _selectedSegId = seg.id;
    await _ensurePlaylistWindow(show: true);
    await _ensureInspectorWindow(show: true);
    await _broadcastWorkspace();
  }

  void _startClock() {
    _clockTimer?.cancel();
    _clockTimer = Timer.periodic(const Duration(milliseconds: 100), (_) {
      if (mounted) {
        setState(() => _elapsed += const Duration(milliseconds: 100));
      }
    });
  }

  @override
  void dispose() {
    _clockTimer?.cancel();
    _meterSub?.cancel();
    _stateSub?.cancel();
    windowManager.removeListener(this);
    StudioBus.unregister(StudioPanelIds.hud, _handleSubWindowMessage);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final normLevel = ((_dbfs + 60.0) / 60.0).clamp(0.0, 1.0);
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: StudioTheme.darkTheme(),
      home: Scaffold(
        backgroundColor: StudioColors.bgCanvas,
        body: Stack(
          children: [
            Positioned(
              key: const ValueKey('hud-deck'),
              left: 0,
              top: 0,
              right: 0,
              height: _hudHeight,
              child: RepaintBoundary(child: _buildDeck(normLevel)),
            ),
            ..._buildPanels(),
          ],
        ),
      ),
    );
  }

  List<Widget> _buildPanels() {
    Widget panel(String key, Rect rect, bool visible, Widget child) {
      return Positioned.fromRect(
        key: ValueKey(key),
        rect: rect,
        child: Offstage(
          offstage: !visible,
          // Own layer, so the HUD's 30 Hz meter/clock repaints don't
          // repaint the (heavy) panels too.
          child: TickerMode(
            enabled: visible,
            child: RepaintBoundary(child: child),
          ),
        ),
      );
    }

    return [
      if (_playlistPanel != null)
        panel(
          'panel-playlist',
          const Rect.fromLTWH(0, _hudHeight, _plWidth, _panelHeight),
          _plVisible,
          _playlistPanel!,
        ),
      if (_inspectorPanel != null)
        panel(
          'panel-inspector',
          Rect.fromLTWH(_rightX, _hudHeight, _rightWidth, _dspHeight),
          _dspVisible,
          _inspectorPanel!,
        ),
      if (_eqPanel != null)
        panel(
          'panel-eq',
          Rect.fromLTWH(
            _rightX,
            _hudHeight + (_dspVisible ? _dspHeight : 0),
            _rightWidth,
            _eqHeight,
          ),
          _eqPoppedOut,
          _eqPanel!,
        ),
    ];
  }

  Widget _buildDeck(double normLevel) {
    return Container(
          decoration: BoxDecoration(
            color: StudioColors.bgRack,
            border: Border.all(color: StudioColors.borderControl, width: 1),
          ),
          child: Column(
            children: [
              WinampDeckHeader(
                title: 'SoundAsset Studio · Capture Deck',
                subtitle: widget.backend.backendName,
                actions: [
                  WinampDockToggle(
                    label: 'PL',
                    active: _plVisible,
                    tooltip: 'Toggle Playlist (Loaded Cues) window',
                    onPressed: _togglePlaylistDock,
                  ),
                  const SizedBox(width: 4),
                  WinampDockToggle(
                    label: 'DSP',
                    active: _dspVisible,
                    tooltip: 'Toggle DSP Studio (Review & Export) window',
                    onPressed: _toggleInspectorDock,
                  ),
                  const SizedBox(width: 4),
                  WinampDockToggle(
                    label: 'EQ',
                    active: _eqPoppedOut,
                    tooltip: 'Pop Equalizer & Wavetable Rack window in/out',
                    onPressed: _toggleEqDock,
                  ),
                  const SizedBox(width: 8),
                  _windowButton(
                    tooltip: 'Minimize',
                    icon: Icons.remove,
                    onTap: () => windowManager.minimize(),
                  ),
                  const SizedBox(width: 6),
                  _windowButton(
                    tooltip: _isFullScreen ? 'Exit full screen' : 'Full screen',
                    icon: _isFullScreen ? Icons.fullscreen_exit : Icons.fullscreen,
                    onTap: _toggleFullScreen,
                  ),
                  const SizedBox(width: 6),
                  _windowButton(
                    tooltip: 'Close Sound Asset Studio',
                    icon: Icons.close,
                    onTap: () => windowManager.close(),
                  ),
                ],
              ),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: Row(
                    children: [
                      // Capture-only input selector (loopback / mic)
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 10),
                        decoration: BoxDecoration(
                          color: StudioColors.bgCanvas,
                          borderRadius: BorderRadius.circular(8),
                          border: Border.all(color: StudioColors.borderControl),
                        ),
                        child: DropdownButtonHideUnderline(
                          child: DropdownButton<CaptureInputSource>(
                            value: _source,
                            dropdownColor: StudioColors.bgRack,
                            style: const TextStyle(
                              fontSize: 12,
                              color: StudioColors.textPrimary,
                            ),
                            items: const [
                              DropdownMenuItem(
                                value: CaptureInputSource.systemLoopback,
                                child: Text('System Audio Loopback'),
                              ),
                              DropdownMenuItem(
                                value: CaptureInputSource.microphone,
                                child: Text('Microphone'),
                              ),
                            ],
                            onChanged: _state == CaptureState.idle
                                ? (v) => setState(() => _source = v!)
                                : null,
                          ),
                        ),
                      ),
                      const SizedBox(width: 12),
                      // Live dBFS Level Meter
                      Expanded(
                        child: Column(
                          mainAxisAlignment: MainAxisAlignment.center,
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            ClipRRect(
                              borderRadius: BorderRadius.circular(2),
                              child: LinearProgressIndicator(
                                value: normLevel,
                                minHeight: 6,
                                backgroundColor: StudioColors.bgCanvas,
                                valueColor: AlwaysStoppedAnimation(
                                  _dbfs > -6
                                      ? StudioColors.amber
                                      : StudioColors.cyanPrimary,
                                ),
                              ),
                            ),
                            const SizedBox(height: 5),
                            Text(
                              _state == CaptureState.stopping
                                  ? 'Stopping capture · ${(_elapsed.inMilliseconds / 1000).toStringAsFixed(1)}s · ${_segments.length} cue(s)'
                                  : '${_dbfs.toStringAsFixed(1)} dBFS · ${(_elapsed.inMilliseconds / 1000).toStringAsFixed(1)}s · ${_segments.length} cue(s)',
                              style: TextStyle(
                                fontSize: 10.5,
                                fontFamily: 'monospace',
                                color: _state == CaptureState.stopping
                                    ? StudioColors.amber
                                    : StudioColors.textSecondary,
                              ),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(width: 12),
                      // Transport & Split Import Buttons
                      if (_state == CaptureState.idle) ...[
                        FilledButton.icon(
                          onPressed: _onStartOrResume,
                          icon: const Icon(Icons.fiber_manual_record, size: 13),
                          label: const Text('Start Capture'),
                        ),
                        const SizedBox(width: 8),
                        SplitImportButton(
                          enabled: true,
                          onImport: _pickAndOpenImport,
                        ),
                      ] else ...[
                        OutlinedButton.icon(
                          onPressed: _state == CaptureState.stopping
                              ? null
                              : (_state == CaptureState.paused
                                  ? _onStartOrResume
                                  : _onPause),
                          icon: Icon(
                            _state == CaptureState.paused
                                ? Icons.play_arrow
                                : Icons.pause,
                            size: 14,
                          ),
                          label: Text(
                            _state == CaptureState.paused ? 'Resume' : 'Pause',
                          ),
                        ),
                        const SizedBox(width: 8),
                        FilledButton.icon(
                          onPressed:
                              _state == CaptureState.stopping ? null : _onStop,
                          style: FilledButton.styleFrom(
                            backgroundColor: StudioColors.rose,
                            foregroundColor: Colors.white,
                            disabledBackgroundColor:
                                StudioColors.rose.withValues(alpha: 0.45),
                            disabledForegroundColor: Colors.white70,
                          ),
                          icon: _state == CaptureState.stopping
                              ? const SizedBox(
                                  width: 14,
                                  height: 14,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                    color: Colors.white70,
                                  ),
                                )
                              : const Icon(Icons.stop, size: 14),
                          label: Text(
                            _state == CaptureState.stopping
                                ? 'Stopping...'
                                : 'Stop & Review',
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ],
          ),
        );
  }
}
