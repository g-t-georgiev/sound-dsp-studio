import React, { useEffect, useMemo, useRef, useState } from "react";
import { resolveEventDelaySec } from "../audio/SoundAsset";
import type { AnalyzedSegment } from "../dsp/analyzer";

export interface CanvasTimeRange {
  startSec: number;
  endSec: number;
}

interface WaveformPitchCanvasProps {
  segment: AnalyzedSegment;
  playheadSec: number | null;
  selectedTrackId?: string | null;
  isolatedTrackId?: string | null;
  eqBandHz?: { loHz: number; hiHz: number } | null;
  selectedRange?: CanvasTimeRange | null;
  onSelectTrack?: (trackId: string | null) => void;
  onSelectRange?: (range: CanvasTimeRange | null) => void;
}

const TRACK_COLORS = ["#22D3EE", "#A78BFA", "#34D399", "#F472B6"];
const MIN_HZ = 60;
const MAX_HZ = 6800;

function pointToSegmentDistSq(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return (px - x1) * (px - x1) + (py - y1) * (py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return (px - projX) * (px - projX) + (py - projY) * (py - projY);
}

export const WaveformPitchCanvas: React.FC<WaveformPitchCanvasProps> = ({
  segment,
  playheadSec,
  selectedTrackId = null,
  isolatedTrackId = null,
  eqBandHz = null,
  selectedRange = null,
  onSelectTrack,
  onSelectRange,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hoveredTrackId, setHoveredTrackId] = useState<string | null>(null);
  const [dragPreviewRange, setDragPreviewRange] = useState<CanvasTimeRange | null>(null);
  const dragRef = useRef<{ originX: number; active: boolean; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  const [probe, setProbe] = useState<{
    t: number;
    hz: number;
    trackLabel?: string;
  } | null>(null);

  const trackLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    if (segment.asset.kind === "sequence") {
      for (const tr of segment.asset.tracks) {
        map.set(tr.id, tr.name ?? tr.id);
      }
    }
    return map;
  }, [segment]);

  const activeRange = dragPreviewRange ?? selectedRange;

  const findNearestTrackAtPoint = (
    mouseX: number,
    mouseY: number,
    width: number,
    height: number,
  ): string | null => {
    if (segment.asset.kind !== "sequence") return null;
    const waveH = Math.floor(height * 0.42);
    const pitchTop = waveH + 10;
    const pitchH = height - pitchTop - 20;
    const dur = Math.max(0.02, segment.durationSec);
    const minLog = Math.log2(MIN_HZ);
    const maxLog = Math.log2(MAX_HZ);
    const hzToY = (hz: number) => {
      const clamped = Math.max(MIN_HZ, Math.min(MAX_HZ, hz));
      const norm = (Math.log2(clamped) - minLog) / (maxLog - minLog);
      return pitchTop + pitchH - norm * pitchH;
    };

    const fps = segment.asset.timing?.fpsBasis ?? 60;
    let bestId: string | null = null;
    let bestDistSq = 14 * 14;

    for (const tr of segment.asset.tracks) {
      for (const evt of tr.events) {
        if (evt.sweep.length === 0) continue;
        const delay = resolveEventDelaySec(evt, fps);
        for (let i = 0; i < evt.sweep.length; i++) {
          const [tA, hzA] = evt.sweep[i];
          const x1 = ((delay + tA) / dur) * width;
          const y1 = hzToY(hzA);
          if (i === evt.sweep.length - 1) {
            const dSq = (mouseX - x1) ** 2 + (mouseY - y1) ** 2;
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              bestId = tr.id;
            }
          } else {
            const [tB, hzB] = evt.sweep[i + 1];
            const x2 = ((delay + tB) / dur) * width;
            const y2 = hzToY(hzB);
            const dSq = pointToSegmentDistSq(mouseX, mouseY, x1, y1, x2, y2);
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              bestId = tr.id;
            }
          }
        }
      }
    }

    return bestId;
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(300, Math.floor(rect.width));
    const height = Math.max(200, Math.floor(rect.height));
    canvas.width = width * dpr;
    canvas.height = height * dpr;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = "#080B11";
    ctx.fillRect(0, 0, width, height);

    const waveH = Math.floor(height * 0.42);
    const pitchTop = waveH + 10;
    const pitchH = height - pitchTop - 20;
    const dur = Math.max(0.02, segment.durationSec);

    // Subtle coordinate grid
    ctx.strokeStyle = "rgba(148, 163, 184, 0.1)";
    ctx.lineWidth = 1;
    for (let i = 1; i < 6; i++) {
      const x = (i / 6) * width;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height - 18);
      ctx.stroke();
    }

    // Divider between waveform & pitch plane
    ctx.strokeStyle = "rgba(148, 163, 184, 0.2)";
    ctx.beginPath();
    ctx.moveTo(0, waveH + 4);
    ctx.lineTo(width, waveH + 4);
    ctx.stroke();

    // Broadband noise spans shading
    for (const span of segment.noiseSpans) {
      const x0 = (span.startSec / dur) * width;
      const x1 = (span.endSec / dur) * width;
      ctx.fillStyle = "rgba(245, 158, 11, 0.14)";
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), height - 18);
    }

    // Raw PCM envelope
    const samples = segment.samples;
    const step = Math.max(1, Math.floor(samples.length / width));
    const midY = waveH / 2;
    ctx.strokeStyle = "#64748B";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x < width; x++) {
      const start = Math.floor((x / width) * samples.length);
      const end = Math.min(samples.length, start + step);
      let min = 0;
      let max = 0;
      for (let i = start; i < end; i++) {
        if (samples[i] < min) min = samples[i];
        if (samples[i] > max) max = samples[i];
      }
      ctx.moveTo(x, midY - max * (waveH * 0.44));
      ctx.lineTo(x, midY - min * (waveH * 0.44));
    }
    ctx.stroke();

    // Pitch plane (log scale 60 Hz - 6800 Hz)
    const minLog = Math.log2(MIN_HZ);
    const maxLog = Math.log2(MAX_HZ);
    const hzToY = (hz: number) => {
      const clamped = Math.max(MIN_HZ, Math.min(MAX_HZ, hz));
      const norm = (Math.log2(clamped) - minLog) / (maxLog - minLog);
      return pitchTop + pitchH - norm * pitchH;
    };

    // Active EQ bandpass cutoff shading
    if (eqBandHz) {
      const yHi = hzToY(eqBandHz.hiHz);
      const yLo = hzToY(eqBandHz.loHz);
      ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
      if (yHi > pitchTop) {
        ctx.fillRect(0, pitchTop, width, yHi - pitchTop);
      }
      if (yLo < pitchTop + pitchH) {
        ctx.fillRect(0, yLo, width, pitchTop + pitchH - yLo);
      }
      ctx.save();
      ctx.strokeStyle = "rgba(34, 211, 238, 0.55)";
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      for (const yEdge of [yHi, yLo]) {
        ctx.beginPath();
        ctx.moveTo(0, yEdge);
        ctx.lineTo(width, yEdge);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Grid lines for 100, 300, 1000, 3000, 6000 Hz
    ctx.fillStyle = "#64748B";
    ctx.font = "10px 'JetBrains Mono', monospace";
    for (const refHz of [100, 300, 1000, 3000, 6000]) {
      const y = hzToY(refHz);
      ctx.strokeStyle = "rgba(148, 163, 184, 0.08)";
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
      ctx.fillText(`${refHz}Hz`, 6, Math.max(pitchTop + 10, y - 3));
    }

    // Detected multi-f0 points
    for (const fr of segment.pitchFrames) {
      if (fr.isNoise) continue;
      const x = (fr.timeSec / dur) * width;
      for (const f0 of fr.f0s) {
        const y = hzToY(f0.hz);
        ctx.fillStyle = "rgba(245, 158, 11, 0.38)";
        ctx.fillRect(x - 1, y - 1, 2.5, 2.5);
      }
    }

    // Simplified SoundAsset output overlay (interactive selectable curves & bandpass noise bands)
    const focusTrackId = isolatedTrackId ?? selectedTrackId;
    if (segment.asset.kind === "sequence") {
      const fps = segment.asset.timing?.fpsBasis ?? 60;
      segment.asset.tracks.forEach((tr, tIdx) => {
        const color = TRACK_COLORS[tIdx % TRACK_COLORS.length];
        const isSelected = tr.id === selectedTrackId;
        const isHovered = tr.id === hoveredTrackId;
        const dimmed = focusTrackId !== null && tr.id !== focusTrackId;

        ctx.save();
        ctx.globalAlpha = dimmed ? 0.24 : 1;
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = isSelected ? 3.2 : isHovered ? 2.8 : 2;
        if (isSelected || isHovered) {
          ctx.shadowColor = color;
          ctx.shadowBlur = 8;
        }
        if (tr.kind === "noise") {
          ctx.setLineDash([5, 3]);
        }

        for (const evt of tr.events) {
          const delay = resolveEventDelaySec(evt, fps);
          if (evt.sweep.length === 0) continue;

          if (tr.kind === "noise") {
            const x0 = (delay / dur) * width;
            const x1 = ((delay + evt.sweep[evt.sweep.length - 1][0]) / dur) * width;
            const yCenter = hzToY(evt.sweep[0][1]);
            ctx.fillStyle = "rgba(245, 158, 11, 0.16)";
            ctx.fillRect(x0, Math.max(pitchTop, yCenter - 12), Math.max(3, x1 - x0), 24);
            ctx.fillStyle = color;
          }

          ctx.beginPath();
          evt.sweep.forEach(([at, hz], pi) => {
            const x = ((delay + at) / dur) * width;
            const y = hzToY(hz);
            if (pi === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          ctx.stroke();

          for (const [at, hz] of evt.sweep) {
            const x = ((delay + at) / dur) * width;
            const y = hzToY(hz);
            ctx.beginPath();
            ctx.arc(x, y, isSelected ? 3.8 : 2.6, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.restore();
      });
    } else if (
      segment.asset.kind === "loop" &&
      segment.asset.loopMode === "lfo" &&
      segment.asset.lfo
    ) {
      const { shape, loHz, hiHz, rateHz, periodSec } = segment.asset.lfo;
      const effectiveRate = rateHz ?? (periodSec ? 1 / periodSec : 2);
      ctx.strokeStyle = "#22D3EE";
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let x = 0; x < width; x++) {
        const t = (x / width) * dur;
        const phase = (t * effectiveRate) % 1;
        let mod = 0.5;
        if (shape === "triangle") mod = phase < 0.5 ? phase * 2 : 2 - phase * 2;
        else if (shape === "sawtooth_up") mod = phase;
        else if (shape === "sawtooth_down") mod = 1 - phase;
        else if (shape === "sine") mod = 0.5 + 0.5 * Math.sin(phase * 2 * Math.PI);
        else if (shape === "square") mod = phase < 0.5 ? 1 : 0;
        const hz = loHz + mod * (hiHz - loHz);
        const y = hzToY(hz);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    // Selected or Dragged Time Range Overlay
    if (activeRange) {
      const rx0 = (Math.min(activeRange.startSec, activeRange.endSec) / dur) * width;
      const rx1 = (Math.max(activeRange.startSec, activeRange.endSec) / dur) * width;
      const rSpan = Math.max(2, rx1 - rx0);
      ctx.save();
      ctx.fillStyle = "rgba(34, 211, 238, 0.14)";
      ctx.fillRect(rx0, 0, rSpan, height - 18);
      ctx.strokeStyle = "#22D3EE";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(rx0, 0);
      ctx.lineTo(rx0, height - 18);
      ctx.moveTo(rx1, 0);
      ctx.lineTo(rx1, height - 18);
      ctx.stroke();
      const label = `${activeRange.startSec.toFixed(2)}s–${activeRange.endSec.toFixed(2)}s (${(activeRange.endSec - activeRange.startSec).toFixed(2)}s)`;
      ctx.fillStyle = "rgba(8, 11, 17, 0.85)";
      ctx.fillRect(Math.min(width - 148, Math.max(4, rx0 + 4)), 4, 142, 16);
      ctx.fillStyle = "#67E8F9";
      ctx.font = "10px 'JetBrains Mono', monospace";
      ctx.fillText(label, Math.min(width - 144, Math.max(8, rx0 + 8)), 15);
      ctx.restore();
    }

    // Playhead
    if (playheadSec !== null && playheadSec >= 0 && playheadSec <= dur) {
      const px = (playheadSec / dur) * width;
      ctx.strokeStyle = "#F8FAFC";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, height - 18);
      ctx.stroke();
    }

    // Footer time axis
    ctx.fillStyle = "#64748B";
    ctx.fillText("0.00s", 6, height - 4);
    ctx.fillText(`${(dur / 2).toFixed(2)}s`, width / 2 - 14, height - 4);
    ctx.fillText(`${dur.toFixed(2)}s`, width - 38, height - 4);
  }, [
    segment,
    playheadSec,
    selectedTrackId,
    isolatedTrackId,
    hoveredTrackId,
    eqBandHz,
    activeRange,
  ]);

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!onSelectRange || e.button !== 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    dragRef.current = { originX: x, active: true, moved: false };
    suppressClickRef.current = false;
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const y = e.clientY - rect.top;
    const t = Math.max(0, Math.min(segment.durationSec, (x / rect.width) * segment.durationSec));
    const waveH = rect.height * 0.42;
    const pitchTop = waveH + 10;
    const pitchH = rect.height - pitchTop - 20;
    const norm = Math.max(0, Math.min(1, 1 - (y - pitchTop) / Math.max(1, pitchH)));
    const hz = Math.pow(2, Math.log2(MIN_HZ) + norm * (Math.log2(MAX_HZ) - Math.log2(MIN_HZ)));

    if (dragRef.current?.active && onSelectRange) {
      if (Math.abs(x - dragRef.current.originX) >= 6) {
        dragRef.current.moved = true;
        const tA = (dragRef.current.originX / rect.width) * segment.durationSec;
        const tB = t;
        setDragPreviewRange({
          startSec: Number(Math.min(tA, tB).toFixed(3)),
          endSec: Number(Math.max(tA, tB).toFixed(3)),
        });
      }
    }

    const nearId = findNearestTrackAtPoint(x, y, rect.width, rect.height);
    if (nearId !== hoveredTrackId) setHoveredTrackId(nearId);
    setProbe({
      t,
      hz,
      trackLabel: nearId ? trackLabelMap.get(nearId) : undefined,
    });
  };

  const finishDrag = () => {
    if (!dragRef.current?.active) return;
    const wasMoved = dragRef.current.moved;
    dragRef.current = null;
    if (wasMoved && dragPreviewRange && onSelectRange) {
      suppressClickRef.current = true;
      if (dragPreviewRange.endSec - dragPreviewRange.startSec >= 0.025) {
        onSelectRange(dragPreviewRange);
      }
    }
    setDragPreviewRange(null);
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (!onSelectTrack) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const nearId = findNearestTrackAtPoint(x, y, rect.width, rect.height);
    if (nearId) {
      onSelectTrack(nearId === selectedTrackId ? null : nearId);
    } else if (y > rect.height * 0.42) {
      onSelectTrack(null);
    }
  };

  return (
    <div className="relative bg-[#080B11] border border-slate-800 rounded-lg overflow-hidden select-none">
      <canvas
        ref={canvasRef}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={finishDrag}
        onClick={handleCanvasClick}
        onMouseLeave={() => {
          finishDrag();
          setProbe(null);
          setHoveredTrackId(null);
        }}
        className={`w-full h-64 block ${hoveredTrackId && !dragRef.current?.moved ? "cursor-pointer" : "cursor-crosshair"}`}
      />
      <div className="px-3 py-1.5 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-400">
        <span>
          Waveform (Gray) · Multi-f0 (Amber) · Click Line to Isolate · Drag Time Range to Slice Cue
        </span>
        <span>
          {probe
            ? `${probe.trackLabel ? `[${probe.trackLabel}] ` : ""}t = ${probe.t.toFixed(3)} s · ${probe.hz.toFixed(1)} Hz`
            : "Click line to isolate · Drag to select slice"}
        </span>
      </div>
    </div>
  );
};
