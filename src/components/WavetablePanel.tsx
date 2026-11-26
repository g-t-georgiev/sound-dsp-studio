import React from "react";
import { BUILTIN_WAVES, type BuiltinWaveName, type WaveRef } from "../audio/SoundAsset";
import { computeWaveFourierSeries } from "../audio/SoundEngine";
import type { WavetableMatchResult } from "../dsp/analyzer";

interface WavetablePanelProps {
  wavetable: WavetableMatchResult;
  selectedWave: WaveRef | "auto";
  customWaveKey: string;
  onSelectWave: (wave: WaveRef | "auto") => void;
}

const BUILTIN_NAMES: BuiltinWaveName[] = ["soft", "buzz", "rasp", "pulse"];

export const WavetablePanel: React.FC<WavetablePanelProps> = ({
  wavetable,
  selectedWave,
  customWaveKey,
  onSelectWave,
}) => {
  const effectiveWave =
    selectedWave === "auto"
      ? wavetable.useCustomWave
        ? customWaveKey
        : wavetable.bestWave
      : selectedWave;

  const activeTable =
    effectiveWave === customWaveKey
      ? wavetable.extractedTable32
      : (BUILTIN_WAVES[effectiveWave as BuiltinWaveName] ?? wavetable.extractedTable32);

  const { real, imag } = computeWaveFourierSeries(activeTable, 16);
  const activeHarmonics = Array.from({ length: 16 }, (_, i) =>
    Math.hypot(real[i + 1], imag[i + 1]),
  );
  const maxActiveH = Math.max(1e-6, ...activeHarmonics);
  const maxCapH = Math.max(1e-6, ...wavetable.capturedHarmonics16);

  return (
    <div className="bg-[#0F1521] border border-slate-800 rounded-xl p-5 flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold text-slate-100">
            Harmonic Spectrum (H1–H16) &amp; 32-Step Fallback Wavetable
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Best preset match: <span className="font-mono text-cyan-300">{wavetable.bestWave}</span>{" "}
            ({(wavetable.similarities[wavetable.bestWave] * 100).toFixed(1)}% cosine similarity)
            {wavetable.extractedHarmonicSpec ? " · Full-precision Fourier harmonicWaves ready" : ""}
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#080B11] border border-slate-800 rounded-lg">
          <button
            type="button"
            onClick={() => onSelectWave("auto")}
            className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              selectedWave === "auto"
                ? "bg-slate-800 text-cyan-300"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            Auto
          </button>
          {BUILTIN_NAMES.map((name) => (
            <button
              key={name}
              type="button"
              onClick={() => onSelectWave(name)}
              className={`px-2.5 py-1 text-xs font-mono rounded-md transition-colors cursor-pointer ${
                selectedWave === name
                  ? "bg-slate-800 text-cyan-300"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              {name}
            </button>
          ))}
          <button
            type="button"
            onClick={() => onSelectWave(customWaveKey)}
            className={`px-2.5 py-1 text-xs font-mono rounded-md transition-colors cursor-pointer ${
              selectedWave === customWaveKey
                ? "bg-slate-800 text-amber-300"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            custom (full H1–H16)
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* 32-Step Staircase Plot */}
        <div className="bg-[#080B11] border border-slate-800/80 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-400 mb-3">
            <span>Staircase Fallback Table ({effectiveWave})</span>
            <span className="font-mono tabular-nums">32 steps · 0..15 (4-bit)</span>
          </div>
          <div className="h-32 flex items-end gap-[2px]">
            {activeTable.map((val, idx) => (
              <div
                key={idx}
                title={`Step ${idx}: ${val}/15`}
                className="flex-1 bg-cyan-500/80 hover:bg-cyan-300 transition-colors rounded-t-[1px]"
                style={{ height: `${Math.max(4, (val / 15) * 100)}%` }}
              />
            ))}
          </div>
          <div className="mt-3 font-mono text-[11px] text-slate-400 break-all leading-relaxed">
            [{activeTable.join(", ")}]
          </div>
        </div>

        {/* H1..H16 Spectrum Comparison */}
        <div className="bg-[#080B11] border border-slate-800/80 rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-400 mb-3">
            <span>Harmonics H1–H16</span>
            <span className="font-mono text-[11px]">Amber: Captured · Cyan: Selected Wave</span>
          </div>
          <div className="h-32 flex items-end gap-1.5">
            {Array.from({ length: 16 }, (_, i) => {
              const capH = (wavetable.capturedHarmonics16[i] / maxCapH) * 100;
              const refH = (activeHarmonics[i] / maxActiveH) * 100;
              return (
                <div key={i} className="flex-1 h-full flex flex-col justify-end items-center gap-1">
                  <div className="w-full flex-1 flex items-end justify-center gap-[2px]">
                    <div
                      className="w-1.5 bg-amber-400/85 rounded-t-[1px]"
                      style={{ height: `${Math.max(2, capH)}%` }}
                      title={`Captured H${i + 1}: ${(wavetable.capturedHarmonics16[i] * 100).toFixed(1)}%`}
                    />
                    <div
                      className="w-1.5 bg-cyan-400/85 rounded-t-[1px]"
                      style={{ height: `${Math.max(2, refH)}%` }}
                      title={`Selected H${i + 1}: ${((activeHarmonics[i] / maxActiveH) * 100).toFixed(1)}%`}
                    />
                  </div>
                  <span className="text-[9px] font-mono text-slate-500">H{i + 1}</span>
                </div>
              );
            })}
          </div>
          <div className="mt-3 grid grid-cols-4 gap-2 text-[11px] font-mono tabular-nums text-slate-400">
            {BUILTIN_NAMES.map((n) => (
              <div key={n}>
                {n}: {(wavetable.similarities[n] * 100).toFixed(0)}%
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
