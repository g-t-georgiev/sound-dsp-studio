import 'dart:math' as math;
import 'package:flutter/material.dart';
import '../models/sound_asset.dart';
import '../theme/studio_theme.dart';

class TrackEqState {
  final double gainDb;
  final double loCutHz;
  final double hiCutHz;

  const TrackEqState({
    this.gainDb = 0.0,
    this.loCutHz = 40.0,
    this.hiCutHz = 6800.0,
  });

  TrackEqState copyWith({
    double? gainDb,
    double? loCutHz,
    double? hiCutHz,
  }) =>
      TrackEqState(
        gainDb: gainDb ?? this.gainDb,
        loCutHz: loCutHz ?? this.loCutHz,
        hiCutHz: hiCutHz ?? this.hiCutHz,
      );

  Map<String, dynamic> toJson() => {
        'gainDb': gainDb,
        'loCutHz': loCutHz,
        'hiCutHz': hiCutHz,
      };

  factory TrackEqState.fromJson(Map<String, dynamic> json) => TrackEqState(
        gainDb: (json['gainDb'] as num?)?.toDouble() ?? 0.0,
        loCutHz: (json['loCutHz'] as num?)?.toDouble() ?? 40.0,
        hiCutHz: (json['hiCutHz'] as num?)?.toDouble() ?? 6800.0,
      );
}

({int minHz, int maxHz}) computeTrackHzBounds(SoundSequenceTrack track) {
  double minHz = double.infinity;
  double maxHz = double.negativeInfinity;
  for (final evt in track.events) {
    for (final pt in evt.sweep) {
      if (pt.hz < minHz) minHz = pt.hz;
      if (pt.hz > maxHz) maxHz = pt.hz;
    }
  }
  if (!minHz.isFinite || !maxHz.isFinite) {
    return (minHz: 200, maxHz: 1200);
  }
  return (minHz: minHz.round(), maxHz: maxHz.round());
}

class TrackEqualizerPanel extends StatelessWidget {
  final List<SoundSequenceTrack> tracks;
  final String? selectedTrackId;
  final String? isolatedTrackId;
  final TrackEqState eqState;
  final String customWaveKey;
  final bool hasCustomWave;
  final ValueChanged<String?> onSelectTrack;
  final ValueChanged<String> onToggleIsolate;
  final ValueChanged<String>? onExtractTrack;
  final ValueChanged<String> onDeleteTrack;
  final void Function(String trackId, String wave) onChangeTrackWave;
  final void Function(String trackId, TrackEqState nextEq) onChangeEq;
  final void Function(String trackId, double ratio) onTransposeTrack;
  final ValueChanged<String> onSmoothTrack;

  const TrackEqualizerPanel({
    super.key,
    required this.tracks,
    required this.selectedTrackId,
    required this.isolatedTrackId,
    required this.eqState,
    required this.customWaveKey,
    required this.hasCustomWave,
    required this.onSelectTrack,
    required this.onToggleIsolate,
    this.onExtractTrack,
    required this.onDeleteTrack,
    required this.onChangeTrackWave,
    required this.onChangeEq,
    required this.onTransposeTrack,
    required this.onSmoothTrack,
  });

  static const List<String> _builtinWaves = ['soft', 'buzz', 'rasp', 'pulse'];

  @override
  Widget build(BuildContext context) {
    SoundSequenceTrack? selectedTrack;
    for (final t in tracks) {
      if (t.id == selectedTrackId) {
        selectedTrack = t;
        break;
      }
    }

    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: StudioColors.bgRack,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: StudioColors.borderSubtle),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 8,
            runSpacing: 8,
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(Icons.tune, size: 15, color: StudioColors.cyan),
                  const SizedBox(width: 8),
                  Text(
                    'FREQUENCY LINES · ISOLATE & EQUALIZER (${tracks.length} Track${tracks.length == 1 ? '' : 's'})',
                    style: const TextStyle(
                      fontSize: 11,
                      fontWeight: FontWeight.w600,
                      letterSpacing: 0.7,
                      color: StudioColors.textPrimary,
                    ),
                  ),
                ],
              ),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  _TrackChipButton(
                    label: 'All Mixed',
                    selected: selectedTrackId == null,
                    onPressed: () => onSelectTrack(null),
                  ),
                  for (var idx = 0; idx < tracks.length; idx++)
                    Builder(
                      builder: (ctx) {
                        final tr = tracks[idx];
                        final bounds = computeTrackHzBounds(tr);
                        final isSel = tr.id == selectedTrackId;
                        final isIso = tr.id == isolatedTrackId;
                        final color = StudioColors
                            .trackPalette[idx % StudioColors.trackPalette.length];
                        return _TrackChipButton(
                          dotColor: color,
                          label: '${tr.name ?? tr.id}  ${bounds.minHz}–${bounds.maxHz}Hz',
                          soloBadge: isIso,
                          selected: isSel,
                          onPressed: () => onSelectTrack(isSel ? null : tr.id),
                        );
                      },
                    ),
                ],
              ),
            ],
          ),
          const SizedBox(height: 10),
          if (selectedTrack != null)
            _buildSelectedTrackEditor(context, selectedTrack)
          else
            const Text(
              'Click any colored frequency line on the canvas above (or select a track chip) to solo/isolate it with bandpass EQ, adjust gain, transpose octaves, or remove overlapping clutter.',
              style: TextStyle(
                fontSize: 11,
                color: StudioColors.textSecondary,
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildSelectedTrackEditor(
    BuildContext context,
    SoundSequenceTrack track,
  ) {
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: StudioColors.bgCanvas,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: StudioColors.borderSubtle),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // Header row
          Container(
            padding: const EdgeInsets.only(bottom: 10),
            decoration: const BoxDecoration(
              border: Border(
                bottom: BorderSide(color: StudioColors.borderSubtle),
              ),
            ),
            child: Wrap(
              spacing: 8,
              runSpacing: 8,
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text.rich(
                  TextSpan(
                    style: const TextStyle(
                      fontSize: 11,
                      fontFamily: 'monospace',
                      color: StudioColors.textSecondary,
                    ),
                    children: [
                      const TextSpan(text: 'Editing '),
                      TextSpan(
                        text: track.name ?? track.id,
                        style: const TextStyle(
                          color: StudioColors.cyanHover,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      TextSpan(
                        text: ' · ${track.events.length} event(s) · wave: ',
                      ),
                      TextSpan(
                        text: track.wave,
                        style: const TextStyle(
                          color: StudioColors.amberText,
                        ),
                      ),
                    ],
                  ),
                ),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    _ActionChip(
                      icon: Icons.volume_up,
                      label: isolatedTrackId == track.id
                          ? 'Isolated (Solo Active)'
                          : 'Isolate Line',
                      active: isolatedTrackId == track.id,
                      activeColor: StudioColors.emerald,
                      onPressed: () => onToggleIsolate(track.id),
                    ),
                    _ActionChip(
                      icon: Icons.auto_fix_high,
                      label: 'Smooth Line',
                      onPressed: () => onSmoothTrack(track.id),
                    ),
                    if (onExtractTrack != null && tracks.length > 1)
                      _ActionChip(
                        icon: Icons.layers,
                        label: 'Extract Line → Cue',
                        active: true,
                        activeColor: StudioColors.cyan,
                        onPressed: () => onExtractTrack!(track.id),
                      ),
                    if (tracks.length > 1)
                      _ActionChip(
                        icon: Icons.delete_outline,
                        label: 'Remove Track',
                        activeColor: StudioColors.rose,
                        active: true,
                        onPressed: () => onDeleteTrack(track.id),
                      ),
                  ],
                ),
              ],
            ),
          ),
          const SizedBox(height: 12),
          // Sliders & Pitch/Wave controls
          LayoutBuilder(
            builder: (context, constraints) {
              final wide = constraints.maxWidth >= 660;
              final colW = wide
                  ? (constraints.maxWidth - 36) / 4
                  : (constraints.maxWidth - 12) / 2;
              return Wrap(
                spacing: 12,
                runSpacing: 10,
                children: [
                  SizedBox(
                    width: colW,
                    child: _EqSlider(
                      label: 'Track Gain EQ',
                      valueLabel:
                          '${eqState.gainDb >= 0 ? '+' : ''}${eqState.gainDb.toStringAsFixed(1)} dB',
                      min: -18,
                      max: 12,
                      divisions: 60,
                      value: eqState.gainDb.clamp(-18.0, 12.0),
                      onChanged: (v) => onChangeEq(
                        track.id,
                        eqState.copyWith(gainDb: v),
                      ),
                    ),
                  ),
                  SizedBox(
                    width: colW,
                    child: _EqSlider(
                      label: 'Lo-Cut (Highpass)',
                      valueLabel: '${eqState.loCutHz.round()} Hz',
                      min: 40,
                      max: 2000,
                      divisions: 196,
                      value: eqState.loCutHz.clamp(40.0, 2000.0),
                      onChanged: (v) => onChangeEq(
                        track.id,
                        eqState.copyWith(
                          loCutHz: math.min(v, eqState.hiCutHz - 40),
                        ),
                      ),
                    ),
                  ),
                  SizedBox(
                    width: colW,
                    child: _EqSlider(
                      label: 'Hi-Cut (Lowpass)',
                      valueLabel: '${eqState.hiCutHz.round()} Hz',
                      min: 160,
                      max: 6800,
                      divisions: 332,
                      value: eqState.hiCutHz.clamp(160.0, 6800.0),
                      onChanged: (v) => onChangeEq(
                        track.id,
                        eqState.copyWith(
                          hiCutHz: math.max(v, eqState.loCutHz + 40),
                        ),
                      ),
                    ),
                  ),
                  SizedBox(
                    width: colW,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            const Text(
                              'Pitch / Wave',
                              style: TextStyle(
                                fontSize: 10,
                                fontFamily: 'monospace',
                                color: StudioColors.textSecondary,
                              ),
                            ),
                            Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                _MiniPitchBtn(
                                  '÷2',
                                  () => onTransposeTrack(track.id, 0.5),
                                ),
                                _MiniPitchBtn(
                                  '-1st',
                                  () => onTransposeTrack(
                                    track.id,
                                    math.pow(2.0, -1.0 / 12.0).toDouble(),
                                  ),
                                ),
                                _MiniPitchBtn(
                                  '+1st',
                                  () => onTransposeTrack(
                                    track.id,
                                    math.pow(2.0, 1.0 / 12.0).toDouble(),
                                  ),
                                ),
                                _MiniPitchBtn(
                                  '×2',
                                  () => onTransposeTrack(track.id, 2.0),
                                ),
                              ],
                            ),
                          ],
                        ),
                        const SizedBox(height: 6),
                        Wrap(
                          spacing: 4,
                          runSpacing: 4,
                          children: [
                            for (final w in _builtinWaves)
                              _WaveChoicePill(
                                label: w,
                                selected: track.wave == w,
                                onTap: () => onChangeTrackWave(track.id, w),
                              ),
                            if (hasCustomWave)
                              _WaveChoicePill(
                                label: 'custom',
                                selected: track.wave == customWaveKey ||
                                    track.wave.startsWith('captured-wave-'),
                                accent: StudioColors.amber,
                                onTap: () => onChangeTrackWave(
                                  track.id,
                                  customWaveKey,
                                ),
                              ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ],
              );
            },
          ),
        ],
      ),
    );
  }
}

class _TrackChipButton extends StatelessWidget {
  final Color? dotColor;
  final String label;
  final bool soloBadge;
  final bool selected;
  final VoidCallback onPressed;

  const _TrackChipButton({
    this.dotColor,
    required this.label,
    this.soloBadge = false,
    required this.selected,
    required this.onPressed,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onPressed,
      borderRadius: BorderRadius.circular(6),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        decoration: BoxDecoration(
          color: selected ? StudioColors.bgSurfaceHover : StudioColors.bgCanvas,
          borderRadius: BorderRadius.circular(6),
          border: Border.all(
            color: selected
                ? StudioColors.cyan.withValues(alpha: 0.6)
                : StudioColors.borderSubtle,
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (dotColor != null) ...[
              Container(
                width: 7,
                height: 7,
                decoration: BoxDecoration(
                  color: dotColor,
                  shape: BoxShape.circle,
                ),
              ),
              const SizedBox(width: 6),
            ],
            Text(
              label,
              style: TextStyle(
                fontSize: 11,
                fontFamily: 'monospace',
                color: selected ? StudioColors.textPrimary : StudioColors.textSecondary,
              ),
            ),
            if (soloBadge) ...[
              const SizedBox(width: 5),
              const Text(
                '· SOLO',
                style: TextStyle(
                  fontSize: 11,
                  fontFamily: 'monospace',
                  fontWeight: FontWeight.w700,
                  color: StudioColors.emerald,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _ActionChip extends StatelessWidget {
  final IconData icon;
  final String label;
  final bool active;
  final Color activeColor;
  final VoidCallback onPressed;

  const _ActionChip({
    required this.icon,
    required this.label,
    this.active = false,
    this.activeColor = StudioColors.cyan,
    required this.onPressed,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onPressed,
      borderRadius: BorderRadius.circular(6),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
        decoration: BoxDecoration(
          color: active ? activeColor.withValues(alpha: 0.14) : Colors.transparent,
          borderRadius: BorderRadius.circular(6),
          border: Border.all(
            color: active
                ? activeColor.withValues(alpha: 0.5)
                : StudioColors.borderControl,
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              icon,
              size: 13,
              color: active ? activeColor : StudioColors.cyan,
            ),
            const SizedBox(width: 5),
            Text(
              label,
              style: TextStyle(
                fontSize: 11,
                fontWeight: FontWeight.w600,
                color: active ? activeColor : StudioColors.textPrimary,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _EqSlider extends StatelessWidget {
  final String label;
  final String valueLabel;
  final double min;
  final double max;
  final int divisions;
  final double value;
  final ValueChanged<double> onChanged;

  const _EqSlider({
    required this.label,
    required this.valueLabel,
    required this.min,
    required this.max,
    required this.divisions,
    required this.value,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Text(
              label,
              style: const TextStyle(
                fontSize: 10,
                fontFamily: 'monospace',
                color: StudioColors.textSecondary,
              ),
            ),
            Text(
              valueLabel,
              style: const TextStyle(
                fontSize: 10,
                fontFamily: 'monospace',
                color: StudioColors.cyanHover,
              ),
            ),
          ],
        ),
        SliderTheme(
          data: SliderTheme.of(context).copyWith(
            trackHeight: 2.5,
            thumbShape: const RoundSliderThumbShape(enabledThumbRadius: 5.5),
            overlayShape: const RoundSliderOverlayShape(overlayRadius: 10),
          ),
          child: Slider(
            min: min,
            max: max,
            divisions: divisions,
            value: value,
            onChanged: onChanged,
          ),
        ),
      ],
    );
  }
}

class _MiniPitchBtn extends StatelessWidget {
  final String label;
  final VoidCallback onPressed;

  const _MiniPitchBtn(this.label, this.onPressed);

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(left: 4),
      child: InkWell(
        onTap: onPressed,
        borderRadius: BorderRadius.circular(4),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(4),
            border: Border.all(color: StudioColors.borderControl),
          ),
          child: Text(
            label,
            style: const TextStyle(
              fontSize: 10,
              fontFamily: 'monospace',
              color: StudioColors.textPrimary,
            ),
          ),
        ),
      ),
    );
  }
}

class _WaveChoicePill extends StatelessWidget {
  final String label;
  final bool selected;
  final Color accent;
  final VoidCallback onTap;

  const _WaveChoicePill({
    required this.label,
    required this.selected,
    this.accent = StudioColors.cyan,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(4),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
        decoration: BoxDecoration(
          color: selected ? accent.withValues(alpha: 0.18) : Colors.transparent,
          borderRadius: BorderRadius.circular(4),
          border: Border.all(
            color: selected
                ? accent.withValues(alpha: 0.6)
                : StudioColors.borderSubtle,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 10,
            fontFamily: 'monospace',
            color: selected ? accent : StudioColors.textSecondary,
          ),
        ),
      ),
    );
  }
}
