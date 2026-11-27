import 'dart:typed_data';
import 'dart:math' as math;
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import '../dsp/dsp_analyzer.dart';
import '../models/sound_asset.dart';
import '../theme/studio_theme.dart';

class CanvasTimeRange {
  final double startSec;
  final double endSec;

  const CanvasTimeRange({required this.startSec, required this.endSec});
}

class WaveformPitchCanvas extends StatefulWidget {
  final AnalyzedSegment segment;
  /// Playhead position in seconds; null hides it. Listened to directly so
  /// playhead movement repaints only the playhead layer.
  final ValueListenable<double>? playhead;
  final String? selectedTrackId;
  final String? isolatedTrackId;
  final ({double loHz, double hiHz})? eqBandHz;
  final CanvasTimeRange? selectedRange;
  final ValueChanged<String?>? onSelectTrack;
  final ValueChanged<CanvasTimeRange?>? onSelectRange;

  const WaveformPitchCanvas({
    super.key,
    required this.segment,
    this.playhead,
    this.selectedTrackId,
    this.isolatedTrackId,
    this.eqBandHz,
    this.selectedRange,
    this.onSelectTrack,
    this.onSelectRange,
  });

  @override
  State<WaveformPitchCanvas> createState() => _WaveformPitchCanvasState();
}

class _WaveformPitchCanvasState extends State<WaveformPitchCanvas> {
  static const double _minHz = 60.0;
  static const double _maxHz = 6800.0;

  String? _hoveredTrackId;
  double? _dragOriginX;
  bool _dragMoved = false;
  CanvasTimeRange? _dragPreview;
  ({double t, double hz, String? trackLabel})? _probe;

  double _hzToY(double hz, double pitchTop, double pitchH) {
    final minLog = math.log(_minHz) / math.ln2;
    final maxLog = math.log(_maxHz) / math.ln2;
    final clamped = hz.clamp(_minHz, _maxHz);
    final norm = ((math.log(clamped) / math.ln2) - minLog) / (maxLog - minLog);
    return pitchTop + pitchH - norm * pitchH;
  }

  static double _pointToSegmentDistSq(
    double px,
    double py,
    double x1,
    double y1,
    double x2,
    double y2,
  ) {
    final dx = x2 - x1;
    final dy = y2 - y1;
    final lenSq = dx * dx + dy * dy;
    if (lenSq <= 1e-6) return (px - x1) * (px - x1) + (py - y1) * (py - y1);
    final t = (((px - x1) * dx + (py - y1) * dy) / lenSq).clamp(0.0, 1.0);
    final projX = x1 + t * dx;
    final projY = y1 + t * dy;
    return (px - projX) * (px - projX) + (py - projY) * (py - projY);
  }

  String? _findNearestTrackAtPoint(
    double mx,
    double my,
    double width,
    double height,
  ) {
    final asset = widget.segment.asset;
    if (asset is! SoundSequenceAsset) return null;
    final waveH = (height * 0.42).floorToDouble();
    final pitchTop = waveH + 10.0;
    final pitchH = math.max(20.0, height - pitchTop - 20.0);
    final dur = math.max(0.02, widget.segment.durationSec);
    final fps = asset.timing?.fpsBasis ?? 60.0;

    String? bestId;
    double bestDistSq = 14.0 * 14.0;

    for (final tr in asset.tracks) {
      for (final evt in tr.events) {
        if (evt.sweep.isEmpty) continue;
        final delay = evt.resolveDelaySec(fps);
        for (var i = 0; i < evt.sweep.length; i++) {
          final x1 = ((delay + evt.sweep[i].offsetSec) / dur) * width;
          final y1 = _hzToY(evt.sweep[i].hz, pitchTop, pitchH);
          if (i == evt.sweep.length - 1) {
            final dSq = (mx - x1) * (mx - x1) + (my - y1) * (my - y1);
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              bestId = tr.id;
            }
          } else {
            final x2 = ((delay + evt.sweep[i + 1].offsetSec) / dur) * width;
            final y2 = _hzToY(evt.sweep[i + 1].hz, pitchTop, pitchH);
            final dSq = _pointToSegmentDistSq(mx, my, x1, y1, x2, y2);
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              bestId = tr.id;
            }
          }
        }
      }
    }
    return bestId;
  }

  String? _trackName(String id) {
    final asset = widget.segment.asset;
    if (asset is! SoundSequenceAsset) return null;
    for (final tr in asset.tracks) {
      if (tr.id == id) return tr.name ?? tr.id;
    }
    return null;
  }

  void _updateProbe(Offset pos, Size size) {
    final x = pos.dx.clamp(0.0, size.width);
    final y = pos.dy;
    final dur = widget.segment.durationSec;
    final t = ((x / math.max(1.0, size.width)) * dur).clamp(0.0, dur);
    final waveH = size.height * 0.42;
    final pitchTop = waveH + 10.0;
    final pitchH = math.max(1.0, size.height - pitchTop - 20.0);
    final norm = (1.0 - (y - pitchTop) / pitchH).clamp(0.0, 1.0);
    final minLog = math.log(_minHz) / math.ln2;
    final maxLog = math.log(_maxHz) / math.ln2;
    final hz = math.pow(2.0, minLog + norm * (maxLog - minLog)).toDouble();
    final nearId = _findNearestTrackAtPoint(x, y, size.width, size.height);
    setState(() {
      _hoveredTrackId = nearId;
      _probe = (
        t: t,
        hz: hz,
        trackLabel: nearId != null ? _trackName(nearId) : null,
      );
    });
  }

  @override
  Widget build(BuildContext context) {
    final activeRange = _dragPreview ?? widget.selectedRange;

    return Container(
      decoration: BoxDecoration(
        color: StudioColors.bgCanvas,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: StudioColors.borderSubtle),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          SizedBox(
            height: 248,
            width: double.infinity,
            child: LayoutBuilder(
              builder: (context, constraints) {
                final size = Size(constraints.maxWidth, constraints.maxHeight);
                return MouseRegion(
                  cursor: _hoveredTrackId != null && !_dragMoved
                      ? SystemMouseCursors.click
                      : SystemMouseCursors.precise,
                  onHover: (evt) => _updateProbe(evt.localPosition, size),
                  onExit: (_) => setState(() {
                    _probe = null;
                    _hoveredTrackId = null;
                  }),
                  child: GestureDetector(
                    onTapUp: (details) {
                      if (widget.onSelectTrack == null) return;
                      final pos = details.localPosition;
                      final near = _findNearestTrackAtPoint(
                        pos.dx,
                        pos.dy,
                        size.width,
                        size.height,
                      );
                      if (near != null) {
                        widget.onSelectTrack!(
                          near == widget.selectedTrackId ? null : near,
                        );
                      } else if (pos.dy > size.height * 0.42) {
                        widget.onSelectTrack!(null);
                      }
                    },
                    onHorizontalDragStart: widget.onSelectRange == null
                        ? null
                        : (details) {
                            _dragOriginX = details.localPosition.dx.clamp(0.0, size.width);
                            _dragMoved = false;
                          },
                    onHorizontalDragUpdate: widget.onSelectRange == null
                        ? null
                        : (details) {
                            if (_dragOriginX == null) return;
                            final x = details.localPosition.dx.clamp(0.0, size.width);
                            if ((x - _dragOriginX!).abs() >= 6.0) {
                              _dragMoved = true;
                              final tA = (_dragOriginX! / size.width) * widget.segment.durationSec;
                              final tB = (x / size.width) * widget.segment.durationSec;
                              setState(() {
                                _dragPreview = CanvasTimeRange(
                                  startSec: math.min(tA, tB),
                                  endSec: math.max(tA, tB),
                                );
                              });
                            }
                          },
                    onHorizontalDragEnd: widget.onSelectRange == null
                        ? null
                        : (_) {
                            if (_dragMoved &&
                                _dragPreview != null &&
                                (_dragPreview!.endSec - _dragPreview!.startSec) >= 0.025) {
                              widget.onSelectRange!(_dragPreview);
                            }
                            setState(() {
                              _dragOriginX = null;
                              _dragMoved = false;
                              _dragPreview = null;
                            });
                          },
                    // The cue drawing is expensive for long cues (every
                    // pitch frame and sweep point), so it sits behind its own
                    // RepaintBoundary and only repaints when its inputs
                    // change. The playhead moves every 30 ms and is drawn on
                    // a separate, cheap layer on top.
                    child: Stack(
                      children: [
                        RepaintBoundary(
                          child: CustomPaint(
                            size: size,
                            painter: _WaveformPitchPainter(
                              segment: widget.segment,
                              selectedTrackId: widget.selectedTrackId,
                              isolatedTrackId: widget.isolatedTrackId,
                              hoveredTrackId: _hoveredTrackId,
                              eqBandHz: widget.eqBandHz,
                              activeRange: activeRange,
                            ),
                          ),
                        ),
                        if (widget.playhead != null)
                          CustomPaint(
                            size: size,
                            painter: _PlayheadPainter(
                              playhead: widget.playhead!,
                              durationSec: widget.segment.durationSec,
                            ),
                          ),
                      ],
                    ),
                  ),
                );
              },
            ),
          ),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            decoration: const BoxDecoration(
              border: Border(
                top: BorderSide(color: StudioColors.borderSubtle),
              ),
            ),
            child: Row(
              children: [
                const Expanded(
                  child: Text(
                    'Waveform (Gray) · Multi-f0 (Amber) · Click Line to Isolate · Drag Time Range to Slice Cue',
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11,
                      fontFamily: 'monospace',
                      color: StudioColors.textSecondary,
                    ),
                  ),
                ),
                const SizedBox(width: 10),
                Text(
                  _probe != null
                      ? '${_probe!.trackLabel != null ? '[${_probe!.trackLabel}] ' : ''}'
                          't = ${_probe!.t.toStringAsFixed(3)} s · ${_probe!.hz.toStringAsFixed(1)} Hz'
                      : 'Click line to isolate · Drag to select slice',
                  style: const TextStyle(
                    fontSize: 11,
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
}

class _WaveformPitchPainter extends CustomPainter {
  final AnalyzedSegment segment;
  final String? selectedTrackId;
  final String? isolatedTrackId;
  final String? hoveredTrackId;
  final ({double loHz, double hiHz})? eqBandHz;
  final CanvasTimeRange? activeRange;

  static const double _minHz = 60.0;
  static const double _maxHz = 6800.0;

  _WaveformPitchPainter({
    required this.segment,
    required this.selectedTrackId,
    required this.isolatedTrackId,
    required this.hoveredTrackId,
    required this.eqBandHz,
    required this.activeRange,
  });

  double _hzToY(double hz, double pitchTop, double pitchH) {
    final minLog = math.log(_minHz) / math.ln2;
    final maxLog = math.log(_maxHz) / math.ln2;
    final clamped = hz.clamp(_minHz, _maxHz);
    final norm = ((math.log(clamped) / math.ln2) - minLog) / (maxLog - minLog);
    return pitchTop + pitchH - norm * pitchH;
  }

  @override
  void paint(Canvas canvas, Size size) {
    final w = size.width;
    final h = size.height;
    final waveH = (h * 0.42).floorToDouble();
    final pitchTop = waveH + 10.0;
    final pitchH = math.max(20.0, h - pitchTop - 20.0);
    final dur = math.max(0.02, segment.durationSec);

    // Background
    canvas.drawRect(
      Offset.zero & size,
      Paint()..color = StudioColors.bgCanvas,
    );

    // Time grid
    final gridPaint = Paint()
      ..color = const Color(0x1A94A3B8)
      ..strokeWidth = 1.0;
    for (var i = 1; i < 6; i++) {
      final x = (i / 6.0) * w;
      canvas.drawLine(Offset(x, 0), Offset(x, h - 18), gridPaint);
    }

    // Divider
    canvas.drawLine(
      Offset(0, waveH + 4),
      Offset(w, waveH + 4),
      Paint()
        ..color = const Color(0x3394A3B8)
        ..strokeWidth = 1.0,
    );

    // Broadband noise spans shading
    final noiseFill = Paint()..color = const Color(0x24F59E0B);
    for (final span in segment.noiseSpans) {
      final x0 = (span.startSec / dur) * w;
      final x1 = (span.endSec / dur) * w;
      canvas.drawRect(
        Rect.fromLTWH(x0, 0, math.max(2.0, x1 - x0), h - 18),
        noiseFill,
      );
    }

    // Raw PCM waveform envelope, from a cached min/max summary so a
    // multi-minute cue doesn't rescan millions of samples on every paint.
    final peaks = _WaveformPeaks.of(segment.samples);
    if (peaks != null) {
      final midY = waveH / 2.0;
      final wavePaint = Paint()
        ..color = StudioColors.textMuted
        ..strokeWidth = 1.0;
      final cols = w.floor();
      for (var x = 0; x < cols; x++) {
        final b0 = (x * peaks.bins / cols).floor();
        final b1 = math.max(b0 + 1, ((x + 1) * peaks.bins / cols).floor());
        final mm = peaks.range(b0, b1);
        canvas.drawLine(
          Offset(x.toDouble(), midY - mm.max * (waveH * 0.44)),
          Offset(x.toDouble(), midY - mm.min * (waveH * 0.44)),
          wavePaint,
        );
      }
    }

    // Active EQ bandpass shading
    if (eqBandHz != null) {
      final yHi = _hzToY(eqBandHz!.hiHz, pitchTop, pitchH);
      final yLo = _hzToY(eqBandHz!.loHz, pitchTop, pitchH);
      final shade = Paint()..color = const Color(0xB80F172A);
      if (yHi > pitchTop) {
        canvas.drawRect(Rect.fromLTWH(0, pitchTop, w, yHi - pitchTop), shade);
      }
      if (yLo < pitchTop + pitchH) {
        canvas.drawRect(
          Rect.fromLTWH(0, yLo, w, pitchTop + pitchH - yLo),
          shade,
        );
      }
      final edgePaint = Paint()
        ..color = StudioColors.cyan.withValues(alpha: 0.55)
        ..strokeWidth = 1.0;
      canvas.drawLine(Offset(0, yHi), Offset(w, yHi), edgePaint);
      canvas.drawLine(Offset(0, yLo), Offset(w, yLo), edgePaint);
    }

    // Frequency reference grid
    for (final refHz in const [100, 300, 1000, 3000, 6000]) {
      final y = _hzToY(refHz.toDouble(), pitchTop, pitchH);
      canvas.drawLine(
        Offset(0, y),
        Offset(w, y),
        Paint()..color = const Color(0x1494A3B8),
      );
      _drawLabel(
        canvas,
        '${refHz}Hz',
        Offset(6, math.max(pitchTop + 2, y - 12)),
        StudioColors.textMuted,
      );
    }

    // Multi-f0 dots (amber)
    final f0Paint = Paint()..color = StudioColors.amber.withValues(alpha: 0.40);
    for (final fr in segment.pitchFrames) {
      if (fr.isNoise) continue;
      final x = (fr.timeSec / dur) * w;
      for (final f0 in fr.f0s) {
        final y = _hzToY(f0.hz, pitchTop, pitchH);
        canvas.drawRect(Rect.fromLTWH(x - 1, y - 1, 2.5, 2.5), f0Paint);
      }
    }

    // Sequence tracks / LFO curves
    final focusId = isolatedTrackId ?? selectedTrackId;
    final asset = segment.asset;
    if (asset is SoundSequenceAsset) {
      final fps = asset.timing?.fpsBasis ?? 60.0;
      for (var tIdx = 0; tIdx < asset.tracks.length; tIdx++) {
        final tr = asset.tracks[tIdx];
        final color = StudioColors.trackPalette[tIdx % StudioColors.trackPalette.length];
        final isSel = tr.id == selectedTrackId;
        final isHov = tr.id == hoveredTrackId;
        final dimmed = focusId != null && tr.id != focusId;

        final strokePaint = Paint()
          ..color = color.withValues(alpha: dimmed ? 0.24 : 1.0)
          ..style = PaintingStyle.stroke
          ..strokeWidth = isSel ? 3.2 : isHov ? 2.8 : 2.0;
        final fillPaint = Paint()
          ..color = color.withValues(alpha: dimmed ? 0.24 : 1.0)
          ..style = PaintingStyle.fill;

        for (final evt in tr.events) {
          if (evt.sweep.isEmpty) continue;
          final delay = evt.resolveDelaySec(fps);
          if (tr.kind == 'noise') {
            final x0 = (delay / dur) * w;
            final x1 = ((delay + evt.sweep.last.offsetSec) / dur) * w;
            final yc = _hzToY(evt.sweep.first.hz, pitchTop, pitchH);
            canvas.drawRect(
              Rect.fromLTWH(x0, math.max(pitchTop, yc - 12), math.max(3.0, x1 - x0), 24),
              Paint()..color = const Color(0x28F59E0B),
            );
          }

          final path = Path();
          for (var pi = 0; pi < evt.sweep.length; pi++) {
            final pt = evt.sweep[pi];
            final x = ((delay + pt.offsetSec) / dur) * w;
            final y = _hzToY(pt.hz, pitchTop, pitchH);
            if (pi == 0) {
              path.moveTo(x, y);
            } else {
              path.lineTo(x, y);
            }
          }
          canvas.drawPath(path, strokePaint);

          for (final pt in evt.sweep) {
            final x = ((delay + pt.offsetSec) / dur) * w;
            final y = _hzToY(pt.hz, pitchTop, pitchH);
            canvas.drawCircle(Offset(x, y), isSel ? 3.8 : 2.6, fillPaint);
          }
        }
      }
    } else if (asset is SoundLoopAsset && asset.lfo != null) {
      final lfo = asset.lfo!;
      final rate = lfo.rateHz ?? (lfo.periodSec != null ? 1.0 / lfo.periodSec! : 2.0);
      final path = Path();
      for (var x = 0; x < w.floor(); x++) {
        final t = (x / w) * dur;
        final ph = (t * rate) % 1.0;
        double mod = 0.5;
        switch (lfo.shape) {
          case LfoShape.triangle:
            mod = ph < 0.5 ? ph * 2.0 : 2.0 - ph * 2.0;
            break;
          case LfoShape.sawtoothUp:
            mod = ph;
            break;
          case LfoShape.sawtoothDown:
            mod = 1.0 - ph;
            break;
          case LfoShape.sine:
            mod = 0.5 + 0.5 * math.sin(ph * 2.0 * math.pi);
            break;
          case LfoShape.square:
            mod = ph < 0.5 ? 1.0 : 0.0;
            break;
        }
        final hz = lfo.loHz + mod * (lfo.hiHz - lfo.loHz);
        final y = _hzToY(hz, pitchTop, pitchH);
        if (x == 0) {
          path.moveTo(x.toDouble(), y);
        } else {
          path.lineTo(x.toDouble(), y);
        }
      }
      canvas.drawPath(
        path,
        Paint()
          ..color = StudioColors.cyan
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2.0,
      );
    }

    // Active dragged/selected time range
    if (activeRange != null) {
      final rx0 = (activeRange!.startSec / dur) * w;
      final rx1 = (activeRange!.endSec / dur) * w;
      final spanW = math.max(2.0, rx1 - rx0);
      canvas.drawRect(
        Rect.fromLTWH(rx0, 0, spanW, h - 18),
        Paint()..color = StudioColors.cyan.withValues(alpha: 0.14),
      );
      final borderPaint = Paint()
        ..color = StudioColors.cyan
        ..strokeWidth = 1.5;
      canvas.drawLine(Offset(rx0, 0), Offset(rx0, h - 18), borderPaint);
      canvas.drawLine(Offset(rx1, 0), Offset(rx1, h - 18), borderPaint);
      final lbl =
          '${activeRange!.startSec.toStringAsFixed(2)}s–${activeRange!.endSec.toStringAsFixed(2)}s '
          '(${(activeRange!.endSec - activeRange!.startSec).toStringAsFixed(2)}s)';
      final boxX = math.max(4.0, math.min(w - 148.0, rx0 + 4));
      canvas.drawRect(
        Rect.fromLTWH(boxX, 4, 142, 16),
        Paint()..color = const Color(0xD9080B11),
      );
      _drawLabel(canvas, lbl, Offset(boxX + 4, 6), StudioColors.cyanHover);
    }

    // Footer time axis
    _drawLabel(canvas, '0.00s', Offset(6, h - 14), StudioColors.textMuted);
    _drawLabel(
      canvas,
      '${(dur / 2.0).toStringAsFixed(2)}s',
      Offset(w / 2.0 - 16, h - 14),
      StudioColors.textMuted,
    );
    _drawLabel(
      canvas,
      '${dur.toStringAsFixed(2)}s',
      Offset(w - 42, h - 14),
      StudioColors.textMuted,
    );
  }

  void _drawLabel(Canvas canvas, String text, Offset pos, Color color) {
    final tp = TextPainter(
      text: TextSpan(
        text: text,
        style: TextStyle(
          fontSize: 10,
          fontFamily: 'monospace',
          color: color,
        ),
      ),
      textDirection: TextDirection.ltr,
    )..layout();
    tp.paint(canvas, pos);
  }

  @override
  bool shouldRepaint(covariant _WaveformPitchPainter old) =>
      !identical(old.segment, segment) ||
      old.selectedTrackId != selectedTrackId ||
      old.isolatedTrackId != isolatedTrackId ||
      old.hoveredTrackId != hoveredTrackId ||
      old.eqBandHz != eqBandHz ||
      old.activeRange?.startSec != activeRange?.startSec ||
      old.activeRange?.endSec != activeRange?.endSec;
}

class _PlayheadPainter extends CustomPainter {
  final ValueListenable<double> playhead;
  final double durationSec;

  _PlayheadPainter({required this.playhead, required this.durationSec})
      : super(repaint: playhead);

  @override
  void paint(Canvas canvas, Size size) {
    final dur = math.max(0.02, durationSec);
    final ph = playhead.value;
    if (ph < 0 || ph > dur) return;
    final px = (ph / dur) * size.width;
    canvas.drawLine(
      Offset(px, 0),
      Offset(px, size.height - 18),
      Paint()
        ..color = const Color(0xFFF8FAFC)
        ..strokeWidth = 1.5,
    );
  }

  @override
  bool shouldRepaint(covariant _PlayheadPainter old) =>
      old.playhead != playhead || old.durationSec != durationSec;
}

/// Fixed-resolution min/max summary of a sample buffer, computed once per
/// buffer and cached for as long as the buffer is alive.
class _WaveformPeaks {
  static const int _maxBins = 4096;
  static final Expando<_WaveformPeaks> _cache = Expando('waveformPeaks');

  final Float32List mins;
  final Float32List maxs;
  int get bins => mins.length;

  _WaveformPeaks._(this.mins, this.maxs);

  static _WaveformPeaks? of(Float32List samples) {
    if (samples.isEmpty) return null;
    final cached = _cache[samples];
    if (cached != null) return cached;
    final n = samples.length;
    final bins = math.min(_maxBins, n);
    final mins = Float32List(bins);
    final maxs = Float32List(bins);
    for (var b = 0; b < bins; b++) {
      final start = (b * n) ~/ bins;
      final end = math.max(start + 1, ((b + 1) * n) ~/ bins);
      var lo = 0.0, hi = 0.0;
      for (var i = start; i < end; i++) {
        final v = samples[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      mins[b] = lo;
      maxs[b] = hi;
    }
    return _cache[samples] = _WaveformPeaks._(mins, maxs);
  }

  ({double min, double max}) range(int b0, int b1) {
    final end = math.min(bins, b1);
    var lo = 0.0, hi = 0.0;
    for (var b = math.min(b0, bins - 1); b < end; b++) {
      if (mins[b] < lo) lo = mins[b];
      if (maxs[b] > hi) hi = maxs[b];
    }
    return (min: lo, max: hi);
  }
}
