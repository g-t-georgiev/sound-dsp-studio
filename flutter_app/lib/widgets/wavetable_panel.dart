import 'dart:math' as math;
import 'package:flutter/material.dart';
import '../dsp/dsp_analyzer.dart';
import '../dsp/sound_engine_synth.dart';
import '../models/sound_asset.dart';
import '../theme/studio_theme.dart';

class WavetablePanel extends StatelessWidget {
  final WavetableMatchResult wavetable;
  final String selectedWave; // 'auto' | builtin | customWaveKey
  final String customWaveKey;
  final ValueChanged<String> onSelectWave;

  const WavetablePanel({
    super.key,
    required this.wavetable,
    required this.selectedWave,
    required this.customWaveKey,
    required this.onSelectWave,
  });

  static const List<String> _builtins = ['soft', 'buzz', 'rasp', 'pulse'];

  @override
  Widget build(BuildContext context) {
    final effectiveWave = selectedWave == 'auto'
        ? (wavetable.useCustomWave ? customWaveKey : wavetable.bestWave)
        : selectedWave;

    final activeTable = effectiveWave == customWaveKey
        ? wavetable.extractedTable32
        : (kBuiltinWaves[effectiveWave] ?? wavetable.extractedTable32);

    final activeHarmonics = SoundEngineOfflineSynth.computeWaveHarmonicMags(
      activeTable,
      count: 16,
    );
    final maxActiveH = activeHarmonics.fold<double>(1e-6, math.max);
    final maxCapH = wavetable.capturedHarmonics16.fold<double>(1e-6, math.max);
    final bestSimPct = ((wavetable.similarities[wavetable.bestWave] ?? 0.0) * 100)
        .toStringAsFixed(1);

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
              Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    'Harmonic Spectrum (H1–H16) & 32-Step Fallback Wavetable',
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: StudioColors.textPrimary,
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text.rich(
                    TextSpan(
                      style: const TextStyle(
                        fontSize: 11,
                        color: StudioColors.textSecondary,
                      ),
                      children: [
                        const TextSpan(text: 'Best preset match: '),
                        TextSpan(
                          text: wavetable.bestWave,
                          style: const TextStyle(
                            fontFamily: 'monospace',
                            color: StudioColors.cyanHover,
                          ),
                        ),
                        TextSpan(text: ' ($bestSimPct% cosine similarity)'),
                        if (wavetable.extractedHarmonicSpec != null)
                          const TextSpan(
                            text: ' · Full-precision Fourier harmonicWaves ready',
                          ),
                      ],
                    ),
                  ),
                ],
              ),
              Container(
                padding: const EdgeInsets.all(3),
                decoration: BoxDecoration(
                  color: StudioColors.bgCanvas,
                  borderRadius: BorderRadius.circular(8),
                  border: Border.all(color: StudioColors.borderSubtle),
                ),
                child: Wrap(
                  spacing: 2,
                  children: [
                    _WaveSelectBtn(
                      label: 'Auto',
                      selected: selectedWave == 'auto',
                      onTap: () => onSelectWave('auto'),
                    ),
                    for (final name in _builtins)
                      _WaveSelectBtn(
                        label: name,
                        selected: selectedWave == name,
                        onTap: () => onSelectWave(name),
                      ),
                    _WaveSelectBtn(
                      label: 'custom (full H1–H16)',
                      selected: selectedWave == customWaveKey,
                      activeColor: StudioColors.amberText,
                      onTap: () => onSelectWave(customWaveKey),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          LayoutBuilder(
            builder: (context, constraints) {
              final twoCol = constraints.maxWidth >= 680;
              final staircase = _buildStaircaseCard(effectiveWave, activeTable);
              final harmonics = _buildHarmonicsCard(
                activeHarmonics,
                maxActiveH,
                maxCapH,
              );
              if (twoCol) {
                return Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(child: staircase),
                    const SizedBox(width: 14),
                    Expanded(child: harmonics),
                  ],
                );
              }
              return Column(
                children: [
                  staircase,
                  const SizedBox(height: 12),
                  harmonics,
                ],
              );
            },
          ),
        ],
      ),
    );
  }

  Widget _buildStaircaseCard(String effectiveWave, List<int> activeTable) {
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
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                'Staircase Fallback Table ($effectiveWave)',
                style: const TextStyle(
                  fontSize: 11,
                  color: StudioColors.textSecondary,
                ),
              ),
              const Text(
                '32 steps · 0..15 (4-bit)',
                style: TextStyle(
                  fontSize: 11,
                  fontFamily: 'monospace',
                  color: StudioColors.textSecondary,
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          SizedBox(
            height: 110,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                for (var i = 0; i < activeTable.length; i++)
                  Expanded(
                    child: Container(
                      margin: const EdgeInsets.symmetric(horizontal: 1),
                      height: math.max(4.0, (activeTable[i] / 15.0) * 110.0),
                      decoration: BoxDecoration(
                        color: StudioColors.cyanPrimary.withValues(alpha: 0.85),
                        borderRadius: const BorderRadius.vertical(
                          top: Radius.circular(1),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(height: 10),
          SelectableText(
            '[${activeTable.join(', ')}]',
            style: const TextStyle(
              fontSize: 10,
              fontFamily: 'monospace',
              color: StudioColors.textSecondary,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildHarmonicsCard(
    List<double> activeHarmonics,
    double maxActiveH,
    double maxCapH,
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
          const Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                'Harmonics H1–H16',
                style: TextStyle(
                  fontSize: 11,
                  color: StudioColors.textSecondary,
                ),
              ),
              Text(
                'Amber: Captured · Cyan: Selected Wave',
                style: TextStyle(
                  fontSize: 10,
                  fontFamily: 'monospace',
                  color: StudioColors.textSecondary,
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          SizedBox(
            height: 110,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                for (var i = 0; i < 16; i++)
                  Expanded(
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.end,
                      children: [
                        Expanded(
                          child: Row(
                            mainAxisAlignment: MainAxisAlignment.center,
                            crossAxisAlignment: CrossAxisAlignment.end,
                            children: [
                              Container(
                                width: 5,
                                height: math.max(
                                  2.0,
                                  (wavetable.capturedHarmonics16[i] / maxCapH) *
                                      92.0,
                                ),
                                color: StudioColors.amber.withValues(alpha: 0.85),
                              ),
                              const SizedBox(width: 2),
                              Container(
                                width: 5,
                                height: math.max(
                                  2.0,
                                  (activeHarmonics[i] / maxActiveH) * 92.0,
                                ),
                                color: StudioColors.cyan.withValues(alpha: 0.85),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          'H${i + 1}',
                          style: const TextStyle(
                            fontSize: 8.5,
                            fontFamily: 'monospace',
                            color: StudioColors.textMuted,
                          ),
                        ),
                      ],
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(height: 10),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              for (final n in _builtins)
                Text(
                  '$n: ${((wavetable.similarities[n] ?? 0.0) * 100).toStringAsFixed(0)}%',
                  style: const TextStyle(
                    fontSize: 10.5,
                    fontFamily: 'monospace',
                    color: StudioColors.textSecondary,
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _WaveSelectBtn extends StatelessWidget {
  final String label;
  final bool selected;
  final Color activeColor;
  final VoidCallback onTap;

  const _WaveSelectBtn({
    required this.label,
    required this.selected,
    this.activeColor = StudioColors.cyanHover,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(5),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
        decoration: BoxDecoration(
          color: selected ? StudioColors.bgSurfaceHover : Colors.transparent,
          borderRadius: BorderRadius.circular(5),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 11,
            fontFamily: 'monospace',
            fontWeight: FontWeight.w500,
            color: selected ? activeColor : StudioColors.textSecondary,
          ),
        ),
      ),
    );
  }
}
