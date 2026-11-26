import 'dart:convert';
import 'package:desktop_multi_window/desktop_multi_window.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:window_manager/window_manager.dart';
import '../dsp/dsp_analyzer.dart';
import '../models/sound_asset.dart';
import '../theme/studio_theme.dart';
import 'studio_ipc.dart';

class PlaylistWindowApp extends StatefulWidget {
  final int windowId;
  final int hudWindowId;
  final Map<String, dynamic> initialPayload;

  const PlaylistWindowApp({
    super.key,
    required this.windowId,
    required this.hudWindowId,
    required this.initialPayload,
  });

  @override
  State<PlaylistWindowApp> createState() => _PlaylistWindowAppState();
}

class _PlaylistWindowAppState extends State<PlaylistWindowApp> {
  String _sourceLabel = 'No Active Batch';
  String? _selectedSegId;
  bool _hasRawBatch = false;
  String _gateMode = 'auto';
  int _minGapMs = 85;
  List<AnalyzedSegment> _segments = [];
  PlaybackSyncSnapshot? _playback;

  @override
  void initState() {
    super.initState();
    _configureFrameless();
    _applyWorkspacePayload(widget.initialPayload);
    DesktopMultiWindow.setMethodHandler(_handleMethodCall);
  }

  Future<void> _configureFrameless() async {
    await windowManager.ensureInitialized();
    await windowManager.setAsFrameless();
  }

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
      _sourceLabel = payload['sourceLabel'] as String? ?? 'Capture Session';
      _selectedSegId = payload['selectedSegId'] as String?;
      _hasRawBatch = payload['hasRawBatch'] as bool? ?? false;
      _gateMode = payload['gateMode'] as String? ?? 'auto';
      _minGapMs = (payload['minGapMs'] as num?)?.toInt() ?? 85;
      _segments = decoded;
    });
  }

  Future<dynamic> _handleMethodCall(MethodCall call, int fromWindowId) async {
    if (call.method == StudioIpcMethods.syncWorkspace) {
      final map = jsonDecode(call.arguments as String) as Map<String, dynamic>;
      await _applyWorkspacePayload(map);
    } else if (call.method == StudioIpcMethods.selectCue) {
      final map = jsonDecode(call.arguments as String) as Map<String, dynamic>;
      if (mounted) {
        setState(() => _selectedSegId = map['segId'] as String?);
      }
    } else if (call.method == StudioIpcMethods.syncPlaybackState) {
      final map = jsonDecode(call.arguments as String) as Map<String, dynamic>;
      if (mounted) {
        setState(() => _playback = PlaybackSyncSnapshot.fromJson(map));
      }
    }
    return null;
  }

  Future<void> _sendToHud(String method, Map<String, dynamic> data) async {
    await DesktopMultiWindow.invokeMethod(
      widget.hudWindowId,
      method,
      jsonEncode(data),
    );
  }

  Future<void> _requestClearCues() async {
    final unsavedCount = _segments.where((s) => !s.exported).length;
    if (unsavedCount == 0) {
      await _sendToHud(StudioIpcMethods.clearCues, {});
      return;
    }
    if (!mounted) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: StudioColors.bgRack,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(12),
          side: const BorderSide(color: StudioColors.borderControl),
        ),
        title: const Text(
          'Clear Loaded Cues?',
          style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
        ),
        content: Text(
          'You have $unsavedCount unsaved cue(s) from captures or imports. Clearing the playlist will discard unexported cues.',
          style: const TextStyle(fontSize: 12, color: StudioColors.textSecondary),
        ),
        actions: [
          OutlinedButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: StudioColors.rose),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Clear All Cues'),
          ),
        ],
      ),
    );
    if (confirmed == true) {
      await _sendToHud(StudioIpcMethods.clearCues, {});
    }
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: StudioTheme.darkTheme(),
      home: Scaffold(
        backgroundColor: StudioColors.bgCanvas,
        body: Container(
          decoration: BoxDecoration(
            color: StudioColors.bgRack,
            border: Border.all(color: StudioColors.borderControl, width: 1),
          ),
          child: Column(
            children: [
              WinampDeckHeader(
                title: 'Playlist · Loaded Cues',
                subtitle: _sourceLabel,
                actions: [
                  Text(
                    '${_segments.length}',
                    style: const TextStyle(
                      fontSize: 11,
                      fontFamily: 'monospace',
                      color: StudioColors.textSecondary,
                    ),
                  ),
                  if (_segments.isNotEmpty) ...[
                    const SizedBox(width: 8),
                    InkWell(
                      onTap: _requestClearCues,
                      borderRadius: BorderRadius.circular(4),
                      child: Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 6,
                          vertical: 2,
                        ),
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(4),
                          border: Border.all(color: StudioColors.borderControl),
                        ),
                        child: const Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Icon(
                              Icons.delete_outline,
                              size: 12,
                              color: StudioColors.textSecondary,
                            ),
                            SizedBox(width: 4),
                            Text(
                              'Clear',
                              style: TextStyle(
                                fontSize: 10,
                                color: StudioColors.textSecondary,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                  const SizedBox(width: 6),
                  InkWell(
                    onTap: () async {
                      await _sendToHud(StudioIpcMethods.windowClosed, {
                        'windowType': 'playlist',
                      });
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
              if (_hasRawBatch)
                Container(
                  margin: const EdgeInsets.fromLTRB(10, 10, 10, 0),
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: StudioColors.bgCanvas,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(color: StudioColors.borderSubtle),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Text(
                        'SILENCE SPLIT SENSITIVITY',
                        style: TextStyle(
                          fontSize: 10,
                          fontFamily: 'monospace',
                          letterSpacing: 0.7,
                          color: StudioColors.textSecondary,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Row(
                        children: [
                          Expanded(
                            child: _CompactDropdown<String>(
                              value: _gateMode,
                              items: const [
                                DropdownMenuItem(value: 'auto', child: Text('Gate: Auto')),
                                DropdownMenuItem(value: '-36', child: Text('Gate: -36 dB')),
                                DropdownMenuItem(value: '-28', child: Text('Gate: -28 dB')),
                                DropdownMenuItem(value: '-20', child: Text('Gate: -20 dB')),
                                DropdownMenuItem(value: '-14', child: Text('Gate: -14 dB')),
                              ],
                              onChanged: (v) {
                                if (v == null) return;
                                setState(() => _gateMode = v);
                                _sendToHud(StudioIpcMethods.resegmentBatch, {
                                  'gateMode': v,
                                  'minGapMs': _minGapMs,
                                });
                              },
                            ),
                          ),
                          const SizedBox(width: 6),
                          Expanded(
                            child: _CompactDropdown<int>(
                              value: _minGapMs,
                              items: const [
                                DropdownMenuItem(value: 35, child: Text('Gap: 35 ms')),
                                DropdownMenuItem(value: 60, child: Text('Gap: 60 ms')),
                                DropdownMenuItem(value: 85, child: Text('Gap: 85 ms')),
                                DropdownMenuItem(value: 140, child: Text('Gap: 140 ms')),
                              ],
                              onChanged: (v) {
                                if (v == null) return;
                                setState(() => _minGapMs = v);
                                _sendToHud(StudioIpcMethods.resegmentBatch, {
                                  'gateMode': _gateMode,
                                  'minGapMs': v,
                                });
                              },
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              Expanded(
                child: _segments.isEmpty
                    ? const Center(
                        child: Padding(
                          padding: EdgeInsets.all(24),
                          child: Text(
                            'No cues loaded. Record audio from the Capture Deck or import a JSON/WAV file.',
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              fontSize: 12,
                              color: StudioColors.textSecondary,
                              height: 1.5,
                            ),
                          ),
                        ),
                      )
                    : ListView.separated(
                        padding: const EdgeInsets.all(10),
                        itemCount: _segments.length,
                        separatorBuilder: (_, __) => const SizedBox(height: 8),
                        itemBuilder: (ctx, i) {
                          final seg = _segments[i];
                          final active = seg.id == _selectedSegId;
                          final isCueActive = _playback != null &&
                              _playback!.status != 'stopped' &&
                              (_playback!.itemKey == seg.id ||
                                  _playback!.assetId == seg.asset.id);
                          final isPlaying =
                              isCueActive && _playback!.status == 'playing';
                          final isPaused =
                              isCueActive && _playback!.status == 'paused';
                          final asset = seg.asset;
                          final metaSummary = asset is SoundSequenceAsset
                              ? '${asset.tracks.length} track(s)'
                              : (asset is SoundLoopAsset && asset.lfo != null)
                                  ? 'lfo · ${asset.lfo!.loHz.round()}-${asset.lfo!.hiHz.round()}Hz'
                                  : (asset is SoundLoopAsset
                                      ? asset.loopMode
                                      : 'sequence');

                          return InkWell(
                            onTap: () {
                              setState(() => _selectedSegId = seg.id);
                              _sendToHud(StudioIpcMethods.selectCue, {
                                'segId': seg.id,
                              });
                            },
                            borderRadius: BorderRadius.circular(8),
                            child: Container(
                              padding: const EdgeInsets.all(10),
                              decoration: BoxDecoration(
                                color: active
                                    ? StudioColors.bgSurfaceHover
                                    : StudioColors.bgCanvas.withValues(alpha: 0.72),
                                borderRadius: BorderRadius.circular(8),
                                border: Border.all(
                                  color: active
                                      ? StudioColors.cyan.withValues(alpha: 0.55)
                                      : StudioColors.borderSubtle,
                                ),
                              ),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Row(
                                    children: [
                                      Expanded(
                                        child: Text(
                                          seg.label,
                                          overflow: TextOverflow.ellipsis,
                                          style: const TextStyle(
                                            fontSize: 12,
                                            fontWeight: FontWeight.w600,
                                            color: StudioColors.textPrimary,
                                          ),
                                        ),
                                      ),
                                      const SizedBox(width: 8),
                                      Text(
                                        '${seg.durationSec.toStringAsFixed(3)}s',
                                        style: const TextStyle(
                                          fontSize: 11,
                                          fontFamily: 'monospace',
                                          color: StudioColors.cyanHover,
                                        ),
                                      ),
                                    ],
                                  ),
                                  const SizedBox(height: 4),
                                  Text.rich(
                                    TextSpan(
                                      style: const TextStyle(
                                        fontSize: 10.5,
                                        fontFamily: 'monospace',
                                        color: StudioColors.textSecondary,
                                      ),
                                      children: [
                                        TextSpan(
                                          text:
                                              '${seg.asset.kind} · $metaSummary · ${seg.origin.wireLabel}',
                                        ),
                                        if (!seg.exported)
                                          const TextSpan(
                                            text: ' · unsaved',
                                            style: TextStyle(
                                              color: StudioColors.amber,
                                            ),
                                          ),
                                      ],
                                    ),
                                  ),
                                  if (isCueActive && _playback != null) ...[
                                    const SizedBox(height: 7),
                                    ClipRRect(
                                      borderRadius: BorderRadius.circular(2),
                                      child: LinearProgressIndicator(
                                        value: (_playback!.elapsedSec /
                                                (_playback!.durationSec > 0.01
                                                    ? _playback!.durationSec
                                                    : 0.01))
                                            .clamp(0.0, 1.0),
                                        minHeight: 3,
                                        backgroundColor: StudioColors.borderSubtle,
                                        valueColor: const AlwaysStoppedAnimation(
                                          StudioColors.cyan,
                                        ),
                                      ),
                                    ),
                                  ],
                                  const SizedBox(height: 8),
                                  Container(
                                    padding: const EdgeInsets.only(top: 7),
                                    decoration: const BoxDecoration(
                                      border: Border(
                                        top: BorderSide(
                                          color: StudioColors.borderSubtle,
                                        ),
                                      ),
                                    ),
                                    child: Row(
                                      children: [
                                        _CuePlayButton(
                                          icon: isPlaying
                                              ? Icons.pause
                                              : Icons.play_arrow,
                                          label: isPlaying
                                              ? 'Pause'
                                              : isPaused
                                                  ? 'Resume'
                                                  : 'Play',
                                          active: isPlaying || isPaused,
                                          amber: isPaused,
                                          onTap: () => _sendToHud(
                                            StudioIpcMethods.playCueAction,
                                            {
                                              'segId': seg.id,
                                              'action': 'toggle',
                                            },
                                          ),
                                        ),
                                        const SizedBox(width: 6),
                                        _CueStopButton(
                                          enabled: isCueActive,
                                          onTap: () => _sendToHud(
                                            StudioIpcMethods.playCueAction,
                                            {
                                              'segId': seg.id,
                                              'action': 'stop',
                                            },
                                          ),
                                        ),
                                      ],
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          );
                        },
                      ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _CompactDropdown<T> extends StatelessWidget {
  final T value;
  final List<DropdownMenuItem<T>> items;
  final ValueChanged<T?> onChanged;

  const _CompactDropdown({
    required this.value,
    required this.items,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: StudioColors.bgRack,
        borderRadius: BorderRadius.circular(5),
        border: Border.all(color: StudioColors.borderControl),
      ),
      child: DropdownButtonHideUnderline(
        child: DropdownButton<T>(
          value: value,
          isDense: true,
          isExpanded: true,
          dropdownColor: StudioColors.bgRack,
          style: const TextStyle(
            fontSize: 10.5,
            fontFamily: 'monospace',
            color: StudioColors.textPrimary,
          ),
          items: items,
          onChanged: onChanged,
        ),
      ),
    );
  }
}

class _CuePlayButton extends StatelessWidget {
  final IconData icon;
  final String label;
  final bool active;
  final bool amber;
  final VoidCallback onTap;

  const _CuePlayButton({
    required this.icon,
    required this.label,
    required this.active,
    required this.amber,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final accent = amber ? StudioColors.amber : StudioColors.cyan;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(5),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
        decoration: BoxDecoration(
          color: active ? accent.withValues(alpha: 0.16) : Colors.transparent,
          borderRadius: BorderRadius.circular(5),
          border: Border.all(
            color: active
                ? accent.withValues(alpha: 0.6)
                : StudioColors.borderControl,
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              icon,
              size: 13,
              color: active ? accent : StudioColors.textPrimary,
            ),
            const SizedBox(width: 4),
            Text(
              label,
              style: TextStyle(
                fontSize: 11,
                fontWeight: FontWeight.w500,
                color: active ? accent : StudioColors.textPrimary,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _CueStopButton extends StatelessWidget {
  final bool enabled;
  final VoidCallback onTap;

  const _CueStopButton({required this.enabled, required this.onTap});

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: enabled ? onTap : null,
      borderRadius: BorderRadius.circular(5),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(5),
          border: Border.all(
            color: enabled
                ? StudioColors.borderControl
                : StudioColors.borderSubtle,
          ),
        ),
        child: Text(
          'Stop',
          style: TextStyle(
            fontSize: 11,
            fontWeight: FontWeight.w500,
            color: enabled
                ? StudioColors.textSecondary
                : StudioColors.textMuted.withValues(alpha: 0.45),
          ),
        ),
      ),
    );
  }
}
