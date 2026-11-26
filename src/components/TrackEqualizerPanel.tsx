import React from "react";
import { Layers, Sliders, Trash2, Volume2, Wand2 } from "lucide-react";
import type { BuiltinWaveName, SoundSequenceTrack, WaveRef } from "../audio/SoundAsset";

const TRACK_COLORS = ["#22D3EE", "#A78BFA", "#34D399", "#F472B6"];
const BUILTIN_WAVES_LIST: BuiltinWaveName[] = ["soft", "buzz", "rasp", "pulse"];

export interface TrackEqState {
  gainDb: number;
  loCutHz: number;
  hiCutHz: number;
}

interface TrackEqualizerPanelProps {
  tracks: readonly SoundSequenceTrack[];
  selectedTrackId: string | null;
  isolatedTrackId: string | null;
  eqState: TrackEqState;
  customWaveKey: string;
  hasCustomWave: boolean;
  onSelectTrack: (trackId: string | null) => void;
  onToggleIsolate: (trackId: string) => void;
  onExtractTrack?: (trackId: string) => void;
  onDeleteTrack: (trackId: string) => void;
  onChangeTrackWave: (trackId: string, wave: WaveRef) => void;
  onChangeEq: (trackId: string, nextEq: TrackEqState) => void;
  onTransposeTrack: (trackId: string, ratio: number) => void;
  onSmoothTrack: (trackId: string) => void;
}

export function computeTrackHzBounds(track: SoundSequenceTrack): {
  minHz: number;
  maxHz: number;
} {
  let minHz = Infinity;
  let maxHz = -Infinity;
  for (const evt of track.events) {
    for (const [, hz] of evt.sweep) {
      if (hz < minHz) minHz = hz;
      if (hz > maxHz) maxHz = hz;
    }
  }
  if (!Number.isFinite(minHz) || !Number.isFinite(maxHz)) {
    return { minHz: 200, maxHz: 1200 };
  }
  return { minHz: Math.round(minHz), maxHz: Math.round(maxHz) };
}

export const TrackEqualizerPanel: React.FC<TrackEqualizerPanelProps> = ({
  tracks,
  selectedTrackId,
  isolatedTrackId,
  eqState,
  customWaveKey,
  hasCustomWave,
  onSelectTrack,
  onToggleIsolate,
  onExtractTrack,
  onDeleteTrack,
  onChangeTrackWave,
  onChangeEq,
  onTransposeTrack,
  onSmoothTrack,
}) => {
  const selectedTrack = tracks.find((t) => t.id === selectedTrackId) ?? null;

  return (
    <div className="bg-[#0F1521] border border-slate-800 rounded-xl p-4 flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Sliders className="w-4 h-4 text-cyan-400 shrink-0" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
            Frequency Lines · Isolate &amp; Equalizer ({tracks.length} Track
            {tracks.length === 1 ? "" : "s"})
          </h3>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onSelectTrack(null)}
            className={`px-2.5 py-1 text-[11px] font-medium rounded-md border transition-colors cursor-pointer ${
              selectedTrackId === null
                ? "bg-slate-800 border-cyan-500/50 text-cyan-300"
                : "border-slate-700 text-slate-400 hover:text-slate-200"
            }`}
          >
            All Mixed
          </button>

          {tracks.map((tr, idx) => {
            const { minHz, maxHz } = computeTrackHzBounds(tr);
            const isSel = tr.id === selectedTrackId;
            const isIso = tr.id === isolatedTrackId;
            const dotColor = TRACK_COLORS[idx % TRACK_COLORS.length];

            return (
              <button
                key={tr.id}
                type="button"
                onClick={() => onSelectTrack(isSel ? null : tr.id)}
                className={`px-2.5 py-1 text-[11px] font-mono tabular-nums rounded-md border transition-colors flex items-center gap-1.5 cursor-pointer ${
                  isSel
                    ? "bg-slate-800 border-cyan-500/60 text-slate-100"
                    : "bg-[#080B11] border-slate-800 text-slate-300 hover:border-slate-700"
                }`}
              >
                <span
                  className="inline-block w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: dotColor }}
                />
                <span>{tr.name ?? tr.id}</span>
                <span className="text-slate-400">
                  {minHz}–{maxHz}Hz
                </span>
                {isIso && <span className="text-emerald-400 font-semibold">· SOLO</span>}
              </button>
            );
          })}
        </div>
      </div>

      {selectedTrack ? (
        <div className="bg-[#080B11] border border-slate-800 rounded-lg p-3.5 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
            <div className="text-xs font-mono text-slate-300">
              Editing{" "}
              <span className="text-cyan-300 font-semibold">
                {selectedTrack.name ?? selectedTrack.id}
              </span>{" "}
              · {selectedTrack.events.length} event(s) · wave:{" "}
              <span className="text-amber-300">{selectedTrack.wave}</span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => onToggleIsolate(selectedTrack.id)}
                className={`px-3 py-1 text-xs font-semibold rounded-md border transition-colors flex items-center gap-1.5 cursor-pointer ${
                  isolatedTrackId === selectedTrack.id
                    ? "bg-emerald-500/20 border-emerald-400/60 text-emerald-300"
                    : "border-slate-700 text-slate-200 hover:bg-slate-800"
                }`}
              >
                <Volume2 className="w-3.5 h-3.5" />
                <span>
                  {isolatedTrackId === selectedTrack.id ? "Isolated (Solo Active)" : "Isolate Line"}
                </span>
              </button>

              <button
                type="button"
                onClick={() => onSmoothTrack(selectedTrack.id)}
                className="px-2.5 py-1 text-xs font-medium rounded-md border border-slate-700 text-slate-200 hover:bg-slate-800 transition-colors flex items-center gap-1 cursor-pointer"
                title="Smooth high-frequency pitch jitter on this track"
              >
                <Wand2 className="w-3 h-3 text-cyan-400" />
                <span>Smooth Line</span>
              </button>

              {onExtractTrack && tracks.length > 1 && (
                <button
                  type="button"
                  onClick={() => onExtractTrack(selectedTrack.id)}
                  className="px-2.5 py-1 text-xs font-medium rounded-md border border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/15 transition-colors flex items-center gap-1 cursor-pointer"
                  title="Extract this track into its own standalone Cue"
                >
                  <Layers className="w-3 h-3" />
                  <span>Extract Line → Cue</span>
                </button>
              )}

              {tracks.length > 1 && (
                <button
                  type="button"
                  onClick={() => onDeleteTrack(selectedTrack.id)}
                  className="px-2.5 py-1 text-xs font-medium rounded-md border border-rose-500/40 text-rose-300 hover:bg-rose-500/15 transition-colors flex items-center gap-1 cursor-pointer"
                  title="Remove overlapping track from asset"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Remove Track</span>
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-center">
            {/* Gain EQ */}
            <label className="flex flex-col gap-1 text-[11px] font-mono tabular-nums text-slate-400">
              <div className="flex justify-between">
                <span>Track Gain EQ</span>
                <span className="text-cyan-300">
                  {eqState.gainDb >= 0 ? "+" : ""}
                  {eqState.gainDb.toFixed(1)} dB
                </span>
              </div>
              <input
                type="range"
                min={-18}
                max={12}
                step={0.5}
                value={eqState.gainDb}
                onChange={(e) =>
                  onChangeEq(selectedTrack.id, {
                    ...eqState,
                    gainDb: Number(e.target.value),
                  })
                }
                className="accent-cyan-400 cursor-pointer"
              />
            </label>

            {/* Lo-Cut Highpass */}
            <label className="flex flex-col gap-1 text-[11px] font-mono tabular-nums text-slate-400">
              <div className="flex justify-between">
                <span>Lo-Cut (Highpass)</span>
                <span className="text-cyan-300">{eqState.loCutHz} Hz</span>
              </div>
              <input
                type="range"
                min={40}
                max={2000}
                step={10}
                value={eqState.loCutHz}
                onChange={(e) => {
                  const nextLo = Math.min(Number(e.target.value), eqState.hiCutHz - 40);
                  onChangeEq(selectedTrack.id, { ...eqState, loCutHz: nextLo });
                }}
                className="accent-cyan-400 cursor-pointer"
              />
            </label>

            {/* Hi-Cut Lowpass */}
            <label className="flex flex-col gap-1 text-[11px] font-mono tabular-nums text-slate-400">
              <div className="flex justify-between">
                <span>Hi-Cut (Lowpass)</span>
                <span className="text-cyan-300">{eqState.hiCutHz} Hz</span>
              </div>
              <input
                type="range"
                min={160}
                max={6800}
                step={20}
                value={eqState.hiCutHz}
                onChange={(e) => {
                  const nextHi = Math.max(Number(e.target.value), eqState.loCutHz + 40);
                  onChangeEq(selectedTrack.id, { ...eqState, hiCutHz: nextHi });
                }}
                className="accent-cyan-400 cursor-pointer"
              />
            </label>

            {/* Pitch Shift & Wave */}
            <div className="flex flex-col gap-1.5 text-[11px] font-mono text-slate-400">
              <div className="flex items-center justify-between gap-2">
                <span>Pitch / Wave</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onTransposeTrack(selectedTrack.id, 0.5)}
                    className="px-1.5 py-0.5 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 cursor-pointer"
                    title="Shift down 1 octave"
                  >
                    ÷2
                  </button>
                  <button
                    type="button"
                    onClick={() => onTransposeTrack(selectedTrack.id, Math.pow(2, -1 / 12))}
                    className="px-1.5 py-0.5 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 cursor-pointer"
                    title="Down 1 semitone"
                  >
                    -1st
                  </button>
                  <button
                    type="button"
                    onClick={() => onTransposeTrack(selectedTrack.id, Math.pow(2, 1 / 12))}
                    className="px-1.5 py-0.5 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 cursor-pointer"
                    title="Up 1 semitone"
                  >
                    +1st
                  </button>
                  <button
                    type="button"
                    onClick={() => onTransposeTrack(selectedTrack.id, 2)}
                    className="px-1.5 py-0.5 rounded border border-slate-700 text-slate-200 hover:bg-slate-800 cursor-pointer"
                    title="Shift up 1 octave"
                  >
                    ×2
                  </button>
                </div>
              </div>
              <div className="flex items-center gap-1">
                {BUILTIN_WAVES_LIST.map((w) => (
                  <button
                    key={w}
                    type="button"
                    onClick={() => onChangeTrackWave(selectedTrack.id, w)}
                    className={`flex-1 py-1 text-[10px] rounded border transition-colors cursor-pointer ${
                      selectedTrack.wave === w
                        ? "bg-cyan-500/20 border-cyan-400/60 text-cyan-200"
                        : "border-slate-800 text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {w}
                  </button>
                ))}
                {hasCustomWave && (
                  <button
                    type="button"
                    onClick={() => onChangeTrackWave(selectedTrack.id, customWaveKey)}
                    className={`px-2 py-1 text-[10px] rounded border transition-colors cursor-pointer ${
                      selectedTrack.wave === customWaveKey ||
                      selectedTrack.wave.startsWith("captured-wave-")
                        ? "bg-amber-500/20 border-amber-400/60 text-amber-200"
                        : "border-slate-800 text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    custom
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-slate-400">
          Click any colored frequency line on the canvas above (or select a track chip) to
          solo/isolate it with bandpass EQ, adjust gain, transpose octaves, or remove overlapping
          clutter.
        </p>
      )}
    </div>
  );
};
