import 'dart:convert';
import 'package:desktop_multi_window/desktop_multi_window.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:window_manager/window_manager.dart';
import '../dsp/dsp_analyzer.dart';
import '../models/sound_asset.dart';
import '../theme/studio_theme.dart';
import '../widgets/track_equalizer_panel.dart';
import '../widgets/wavetable_panel.dart';
import 'studio_ipc.dart';

/// Pop-out Winamp Equalizer & Harmonic Wavetable Rack synchronized with ReviewWindow.
class EqWindowApp extends StatefulWidget {
  final int windowId;
  final int hudWindowId;
  final Map<String, dynamic> initialPayload;

  const EqWindowApp({
    super.key,
    required this.windowId,
    required this.hudWindowId,
    required this.initialPayload,
  });

  @override
  State<EqWindowApp> createState() => _EqWindowAppState();
}

class _EqWindowAppState extends State<EqWindowApp> {
  AnalyzedSegment? _segment;
  EqSelectionSnapshot _eqSnap = const EqSelectionSnapshot(
    segmentId: '',
    eqState: TrackEqState(),
    selectedWave: 'auto',
  );

  @override
  void initState() {
    super.initState();
    _configureFrameless();
    _applyPayload(widget.initialPayload);
    DesktopMultiWindow.setMethodHandler(_handleMethodCall);
  }

  Future<void> _configureFrameless() async {
    await windowManager.ensureInitialized();
    await windowManager.setAsFrameless();
  }

  Future<void> _applyPayload(Map<String, dynamic> payload) async {
    AnalyzedSegment? seg;
    if (payload['segment'] is Map) {
      seg = await SegmentIpcCodec.decode(
        Map<String, dynamic>.from(payload['segment'] as Map),
      );
    }
    final eqRaw = payload['eqSelection'];
    if (!mounted) return;
    setState(() {
      if (seg != null || payload.containsKey('segment')) {
        _segment = seg;
      }
      if (eqRaw is Map) {
        _eqSnap = EqSelectionSnapshot.fromJson(Map<String, dynamic>.from(eqRaw));
      }
    });
  }

  Future<dynamic> _handleMethodCall(MethodCall call, int fromWindowId) async {
    if (call.method == StudioIpcMethods.syncEqSelection) {
      final map = jsonDecode(call.arguments as String) as Map<String, dynamic>;
      await _applyPayload(map);
    }
    return null;
  }

  Future<void> _emitEqAction(String action, Map<String, dynamic> data) async {
    await DesktopMultiWindow.invokeMethod(
      widget.hudWindowId,
      StudioIpcMethods.eqAction,
      jsonEncode({'action': action, ...data}),
    );
  }

  @override
  Widget build(BuildContext context) {
    final seg = _segment;
    final asset = seg?.asset;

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
                title: 'Equalizer & Wavetable Rack',
                subtitle: seg?.label ?? 'No Cue Selected',
                actions: [
                  WinampDockToggle(
                    label: 'DOCK IN DSP',
                    active: true,
                    tooltip: 'Dock Equalizer & Wavetable back inside DSP Studio',
                    onPressed: () async {
                      await DesktopMultiWindow.invokeMethod(
                        widget.hudWindowId,
                        StudioIpcMethods.dockEqChanged,
                        jsonEncode({'poppedOut': false}),
                      );
                      await WindowController.fromWindowId(widget.windowId).hide();
                    },
                  ),
                  const SizedBox(width: 8),
                  InkWell(
                    onTap: () async {
                      await DesktopMultiWindow.invokeMethod(
                        widget.hudWindowId,
                        StudioIpcMethods.dockEqChanged,
                        jsonEncode({'poppedOut': false}),
                      );
                      await WindowController.fromWindowId(widget.windowId).hide();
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
                        child: Text(
                          'Select a cue in the Playlist or DSP Studio to edit tracks and harmonics.',
                          style: TextStyle(
                            fontSize: 12,
                            color: StudioColors.textSecondary,
                          ),
                        ),
                      )
                    : SingleChildScrollView(
                        padding: const EdgeInsets.all(14),
                        child: Column(
                          children: [
                            if (asset is SoundSequenceAsset) ...[
                              TrackEqualizerPanel(
                                tracks: asset.tracks,
                                selectedTrackId: _eqSnap.selectedTrackId,
                                isolatedTrackId: _eqSnap.isolatedTrackId,
                                eqState: _eqSnap.eqState,
                                customWaveKey: DspAnalyzer.getCustomWaveKey(seg.id),
                                hasCustomWave:
                                    seg.wavetable.extractedTable32.length >= 2,
                                onSelectTrack: (trackId) => _emitEqAction(
                                  'selectTrack',
                                  {'trackId': trackId},
                                ),
                                onToggleIsolate: (trackId) => _emitEqAction(
                                  'toggleIsolate',
                                  {'trackId': trackId},
                                ),
                                onExtractTrack: (trackId) => _emitEqAction(
                                  'extractTrack',
                                  {'trackId': trackId},
                                ),
                                onDeleteTrack: (trackId) => _emitEqAction(
                                  'deleteTrack',
                                  {'trackId': trackId},
                                ),
                                onChangeTrackWave: (trackId, wave) =>
                                    _emitEqAction('changeTrackWave', {
                                  'trackId': trackId,
                                  'wave': wave,
                                }),
                                onChangeEq: (trackId, nextEq) => _emitEqAction(
                                  'changeEq',
                                  {'trackId': trackId, 'eq': nextEq.toJson()},
                                ),
                                onTransposeTrack: (trackId, ratio) =>
                                    _emitEqAction('transposeTrack', {
                                  'trackId': trackId,
                                  'ratio': ratio,
                                }),
                                onSmoothTrack: (trackId) => _emitEqAction(
                                  'smoothTrack',
                                  {'trackId': trackId},
                                ),
                              ),
                              const SizedBox(height: 14),
                            ],
                            WavetablePanel(
                              wavetable: seg.wavetable,
                              selectedWave: _eqSnap.selectedWave,
                              customWaveKey: DspAnalyzer.getCustomWaveKey(seg.id),
                              onSelectWave: (w) =>
                                  _emitEqAction('selectWave', {'wave': w}),
                            ),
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
}
