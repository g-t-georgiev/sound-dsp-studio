import React, { useRef, useState } from "react";
import {
  AlertTriangle,
  ExternalLink,
  Loader2,
  Mic,
  Pause,
  Play,
  Square,
  Volume2,
} from "lucide-react";
import type {
  AudioInputDeviceOption,
  CaptureInputSource,
  CaptureState,
} from "../capture/audioCaptureManager";
import { SplitImportButton, type ImportFileFormat } from "./SplitImportButton";

interface MiniHudBarProps {
  source: CaptureInputSource;
  onSourceChange: (src: CaptureInputSource) => void;
  audioDevices: AudioInputDeviceOption[];
  selectedDeviceId: string;
  onDeviceChange: (deviceId: string) => void;
  displayCaptureBlocked: boolean;
  captureState: CaptureState;
  dbfs: number;
  elapsedSec: number;
  onStart: () => void;
  onPauseResume: () => void;
  onStop: () => void;
  onWavFileSelected: (file: File) => void;
  onJsonFilesSelected: (files: FileList) => void;
  errorMsg: string | null;
}

export const MiniHudBar: React.FC<MiniHudBarProps> = ({
  source,
  onSourceChange,
  audioDevices,
  selectedDeviceId,
  onDeviceChange,
  displayCaptureBlocked,
  captureState,
  dbfs,
  elapsedSec,
  onStart,
  onPauseResume,
  onStop,
  onWavFileSelected,
  onJsonFilesSelected,
  errorMsg,
}) => {
  const wavInputRef = useRef<HTMLInputElement | null>(null);
  const jsonInputRef = useRef<HTMLInputElement | null>(null);
  const [importFormat, setImportFormat] = useState<ImportFileFormat>("json");
  const meterPct = Math.max(0, Math.min(100, ((dbfs + 60) / 60) * 100));
  const standaloneUrl = typeof window !== "undefined" ? window.location.href : "#";

  const handleImportTrigger = (fmt: ImportFileFormat) => {
    setImportFormat(fmt);
    if (fmt === "wav") {
      wavInputRef.current?.click();
    } else {
      jsonInputRef.current?.click();
    }
  };

  return (
    <section
      aria-label="Always-On-Top Mini Capture HUD Preview"
      className="bg-[#0F1521]/95 border border-slate-800 rounded-xl px-4 py-3 flex flex-col gap-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <Volume2 className="w-4 h-4 text-cyan-400 shrink-0" />
          <label className="sr-only" htmlFor="hud-input-source">
            Audio Input Source
          </label>
          <select
            id="hud-input-source"
            value={source}
            disabled={captureState !== "idle"}
            onChange={(e) => onSourceChange(e.target.value as CaptureInputSource)}
            className="bg-[#080B11] border border-slate-700/80 text-slate-100 text-xs font-medium rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-cyan-500 disabled:opacity-50"
          >
            <option value="system_loopback">
              {displayCaptureBlocked
                ? "System Audio Loopback (Blocked in iFrame)"
                : "System Audio Loopback"}
            </option>
            <option value="microphone">Microphone / Audio Input</option>
          </select>

          {source === "microphone" && audioDevices.length > 0 && (
            <select
              aria-label="Audio Input Device"
              value={selectedDeviceId}
              disabled={captureState !== "idle"}
              onChange={(e) => onDeviceChange(e.target.value)}
              className="bg-[#080B11] border border-slate-700/80 text-slate-200 text-xs rounded-lg px-2.5 py-2 max-w-[220px] truncate focus:outline-none focus:ring-2 focus:ring-cyan-500 disabled:opacity-50"
            >
              <option value="">Default Input Device</option>
              {audioDevices.map((dev) => (
                <option key={dev.deviceId} value={dev.deviceId}>
                  {dev.label}
                </option>
              ))}
            </select>
          )}

          <input
            ref={wavInputRef}
            type="file"
            accept=".wav,audio/wav,audio/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onWavFileSelected(f);
              e.target.value = "";
            }}
          />

          <input
            ref={jsonInputRef}
            type="file"
            accept=".json,.sound.json,application/json"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                onJsonFilesSelected(e.target.files);
              }
              e.target.value = "";
            }}
          />
        </div>

        {/* Live dBFS Level Meter */}
        <div className="flex-1 min-w-[180px] max-w-md flex flex-col gap-1">
          <div className="h-2 w-full bg-[#080B11] border border-slate-800 rounded-sm overflow-hidden">
            <div
              className={`h-full transition-[width] duration-75 ${
                dbfs > -6 ? "bg-amber-400" : "bg-cyan-400"
              }`}
              style={{ width: `${meterPct}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-400">
            <span className="flex items-center gap-1.5">
              {captureState === "recording" && (
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-rose-500" />
              )}
              {captureState === "stopping" && (
                <Loader2 className="w-3 h-3 text-amber-400 animate-spin" />
              )}
              <span>
                {captureState === "idle"
                  ? "Standby"
                  : captureState === "recording"
                    ? "Capturing"
                    : captureState === "paused"
                      ? "Paused"
                      : "Stopping..."}
              </span>
            </span>
            <span>
              {dbfs.toFixed(1)} dBFS · {elapsedSec.toFixed(1)} s
            </span>
          </div>
        </div>

        {/* Transport & Split Import Controls */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {captureState === "idle" ? (
            <>
              <button
                type="button"
                onClick={onStart}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-cyan-500 text-slate-950 hover:bg-cyan-400 transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                <span>Start Capture</span>
              </button>
              <SplitImportButton
                format={importFormat}
                onFormatChange={setImportFormat}
                onImport={handleImportTrigger}
              />
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={captureState === "stopping"}
                onClick={onPauseResume}
                className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-700 text-slate-200 hover:bg-slate-800/70 disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
              >
                {captureState === "paused" ? (
                  <>
                    <Play className="w-3.5 h-3.5" />
                    <span>Resume</span>
                  </>
                ) : (
                  <>
                    <Pause className="w-3.5 h-3.5" />
                    <span>Pause</span>
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={captureState === "stopping"}
                aria-busy={captureState === "stopping"}
                onClick={onStop}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-rose-500 text-white hover:bg-rose-400 disabled:bg-rose-500/60 disabled:text-white/80 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5 cursor-pointer"
              >
                {captureState === "stopping" ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Stopping...</span>
                  </>
                ) : (
                  <>
                    <Square className="w-3.5 h-3.5" />
                    <span>Stop &amp; Review</span>
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>

      {source === "system_loopback" && displayCaptureBlocked && (
        <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs text-amber-200 leading-relaxed max-w-3xl">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span>
              Browser <span className="font-mono">display-capture</span> is blocked inside embedded
              iframes by Permissions-Policy. Open this app in its own browser tab (or run locally on{" "}
              <span className="font-mono">localhost:3300</span>), switch to{" "}
              <span className="font-semibold">Microphone / Audio Input</span> (supports Stereo Mix /
              Virtual Audio Cable), or use the Windows WASAPI backend in{" "}
              <span className="font-mono">flutter_app/</span>.
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href={standaloneUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-amber-400/50 text-amber-200 hover:bg-amber-500/20 transition-colors flex items-center gap-1.5 whitespace-nowrap"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Open Standalone Tab</span>
            </a>
            <button
              type="button"
              onClick={() => onSourceChange("microphone")}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-amber-400 text-slate-950 hover:bg-amber-300 transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Mic className="w-3.5 h-3.5" />
              <span>Switch to Mic / Loopback Device</span>
            </button>
          </div>
        </div>
      )}

      {errorMsg && !(source === "system_loopback" && displayCaptureBlocked) && (
        <div className="text-xs text-amber-400 font-mono">{errorMsg}</div>
      )}
    </section>
  );
};
