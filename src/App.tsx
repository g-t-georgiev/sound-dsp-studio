import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Pause,
  Play,
  Repeat,
  Scissors,
  Split,
  Square,
  Trash2,
} from "lucide-react";
import {
  ARCADE_REFRESH_HZ,
  parseSoundAsset,
  validateSoundAsset,
  type HarmonicWaveSpec,
  type SoundAsset,
  type WaveRef,
} from "./audio/SoundAsset";
import soundEngine, { sharedPlayer, type ActivePlaybackState } from "./audio/SoundEngine";
import {
  isDisplayCaptureAllowed,
  listAudioInputDevices,
  WebAudioCaptureManager,
  type AudioInputDeviceOption,
  type CaptureInputSource,
  type CaptureState,
} from "./capture/audioCaptureManager";
import { MiniHudBar } from "./components/MiniHudBar";
import {
  computeTrackHzBounds,
  TrackEqualizerPanel,
  type TrackEqState,
} from "./components/TrackEqualizerPanel";
import { WaveformPitchCanvas, type CanvasTimeRange } from "./components/WaveformPitchCanvas";
import { WavetablePanel } from "./components/WavetablePanel";
import {
  extractTimeSliceAsSegment,
  extractTrackAsSegment,
  getCustomWaveKey,
  updateSegmentTimingAndWave,
  type AnalyzedSegment,
  type SegmentOrigin,
  type TimingConfig,
} from "./dsp/analyzer";
import { dspClient } from "./dsp/dspClient";
import { decodeAudioFile, encodeOpusWebm, encodeWav16BitPcm, mixToMono } from "./dsp/wavCodec";

// The Flutter/Rust code explorer is loaded on demand so the workbench does not pay for it.
const FlutterCodeExplorer = lazy(() =>
  import("./components/FlutterCodeExplorer").then((m) => ({ default: m.FlutterCodeExplorer })),
);

type WorkspaceTab = "flutter" | "workbench";
type AuditionSource = "raw" | "synth";

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("flutter");

  // Capture HUD state
  const [inputSource, setInputSource] = useState<CaptureInputSource>("system_loopback");
  const [audioDevices, setAudioDevices] = useState<AudioInputDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [displayCaptureBlocked, setDisplayCaptureBlocked] = useState<boolean>(
    () => !isDisplayCaptureAllowed(),
  );
  const [captureState, setCaptureState] = useState<CaptureState>("idle");
  const [dbfs, setDbfs] = useState<number>(-90);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const captureMgrRef = useRef<WebAudioCaptureManager | null>(null);
  const clockTimerRef = useRef<number | null>(null);
  const captureCounterRef = useRef<number>(1);

  // Review & DSP state (starts empty - no default loaded cue)
  const [sourceLabel, setSourceLabel] = useState<string>("No cues loaded");
  const [timing, setTiming] = useState<TimingConfig>({
    mode: "fixed",
    fpsBasis: ARCADE_REFRESH_HZ,
    snapToFrame: true,
  });
  const [customFpsInput, setCustomFpsInput] = useState<string>("60.60606");
  const [segments, setSegments] = useState<AnalyzedSegment[]>([]);
  const [selectedSegId, setSelectedSegId] = useState<string | null>(null);
  const [waveSelections, setWaveSelections] = useState<Record<string, WaveRef | "auto">>({});
  const [cueLoopMap, setCueLoopMap] = useState<Record<string, boolean>>({});

  // Shared A/B playback state
  const [auditionSource, setAuditionSource] = useState<AuditionSource>("synth");
  const [playbackState, setPlaybackState] = useState<ActivePlaybackState | null>(null);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [dspBusyMessage, setDspBusyMessage] = useState<string | null>(null);
  const dspJobIdRef = useRef<number>(0);
  const [clearWarningOpen, setClearWarningOpen] = useState(false);

  // Interactive track isolation & Equalizer state
  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [isolatedTrackId, setIsolatedTrackId] = useState<string | null>(null);
  const [trackEqMap, setTrackEqMap] = useState<Record<string, TrackEqState>>({});
  const [selectedTimeRange, setSelectedTimeRange] = useState<CanvasTimeRange | null>(null);

  // Segmentation gate & gap controls for re-splitting recorded/imported audio batches
  const [segGateMode, setSegGateMode] = useState<"auto" | "-36" | "-28" | "-20" | "-14">("auto");
  const [segMinGapMs, setSegMinGapMs] = useState<number>(85);
  const [lastRawBatch, setLastRawBatch] = useState<{
    batchPrefix: string;
    samples: Float32Array;
    sampleRate: number;
    label: string;
    origin: SegmentOrigin;
  } | null>(null);

  // Keep live playback progress synced in DSP Workbench
  useEffect(() => {
    let rafId = 0;
    const sync = () => {
      const next = sharedPlayer.getState();
      setPlaybackState((prev) => {
        if (!next && !prev) return prev;
        if (!next) return null;
        if (
          prev &&
          prev.itemKey === next.itemKey &&
          prev.status === next.status &&
          prev.loop === next.loop &&
          Math.abs(prev.elapsedSec - next.elapsedSec) < 0.01
        ) {
          return prev;
        }
        return next;
      });
      rafId = requestAnimationFrame(sync);
    };
    rafId = requestAnimationFrame(sync);
    return () => cancelAnimationFrame(rafId);
  }, []);

  useEffect(() => {
    const mgr = new WebAudioCaptureManager({
      onMeter: (val) => setDbfs(val),
      onState: (st) => setCaptureState(st),
    });
    captureMgrRef.current = mgr;
    listAudioInputDevices().then(setAudioDevices);

    return () => {
      mgr.cleanup();
      if (clockTimerRef.current !== null) window.clearInterval(clockTimerRef.current);
      sharedPlayer.stop();
    };
  }, []);

  const appendAnalyzedAudio = async (
    samples: Float32Array,
    sampleRate: number,
    label: string,
    origin: SegmentOrigin,
    timingOverride?: TimingConfig,
  ) => {
    const jobId = ++dspJobIdRef.current;
    const activeTiming = timingOverride ?? timing;
    const batchNum = captureCounterRef.current++;
    const batchPrefix = `captured-sound-${batchNum}-`;
    setDspBusyMessage("Detecting segments & silence boundaries...");
    await new Promise<void>((r) => window.setTimeout(r, 0));
    try {
      const analyzed = await dspClient.analyzeBuffer(
        samples,
        sampleRate,
        segGateMode,
        segMinGapMs,
        activeTiming,
        origin,
        batchNum,
        (msg) => {
          if (dspJobIdRef.current === jobId) {
            setDspBusyMessage(msg);
          }
        },
      );
      if (dspJobIdRef.current !== jobId) return;
      if (analyzed.length === 0) return;
      setLastRawBatch({ batchPrefix, samples, sampleRate, label, origin });
      setSourceLabel(label);
      setSegments((prev) => [...prev, ...analyzed]);
      setCueLoopMap((prev) => {
        const next = { ...prev };
        for (const seg of analyzed) {
          next[seg.id] = seg.defaultLoop;
        }
        return next;
      });
      setSelectedSegId(analyzed[0].id);
    } catch (err) {
      if (dspJobIdRef.current === jobId) {
        setCaptureError(err instanceof Error ? err.message : "Audio analysis failed.");
      }
    } finally {
      if (dspJobIdRef.current === jobId) {
        setDspBusyMessage(null);
      }
    }
  };

  const handleResegmentLastBatch = async (
    nextGateMode: "auto" | "-36" | "-28" | "-20" | "-14",
    nextMinGapMs: number,
  ) => {
    setSegGateMode(nextGateMode);
    setSegMinGapMs(nextMinGapMs);
    if (!lastRawBatch) return;

    const jobId = ++dspJobIdRef.current;
    const batchSnapshot = lastRawBatch;
    const batchNum = captureCounterRef.current++;
    const nextPrefix = `captured-sound-${batchNum}-`;
    setDspBusyMessage("Re-segmenting audio batch...");

    try {
      const reanalyzed = await dspClient.analyzeBuffer(
        batchSnapshot.samples,
        batchSnapshot.sampleRate,
        nextGateMode,
        nextMinGapMs,
        timing,
        batchSnapshot.origin,
        batchNum,
        (msg) => {
          if (dspJobIdRef.current === jobId) {
            setDspBusyMessage(msg);
          }
        },
      );
      if (dspJobIdRef.current !== jobId || reanalyzed.length === 0) return;

      const oldPrefix = batchSnapshot.batchPrefix;
      setLastRawBatch({ ...batchSnapshot, batchPrefix: nextPrefix });
      setSegments((prev) => [...prev.filter((s) => !s.id.startsWith(oldPrefix)), ...reanalyzed]);
      setCueLoopMap((prev) => {
        const next = { ...prev };
        for (const seg of reanalyzed) {
          next[seg.id] = seg.defaultLoop;
        }
        return next;
      });
      setSelectedSegId(reanalyzed[0].id);
    } catch (err) {
      if (dspJobIdRef.current === jobId) {
        setCaptureError(err instanceof Error ? err.message : "Re-segmentation failed.");
      }
    } finally {
      if (dspJobIdRef.current === jobId) {
        setDspBusyMessage(null);
      }
    }
  };

  const applyTimingUpdate = (nextTiming: TimingConfig) => {
    setTiming(nextTiming);
    setSegments((prev) =>
      prev.map((seg) =>
        updateSegmentTimingAndWave(seg, nextTiming, waveSelections[seg.id] ?? "auto"),
      ),
    );
  };

  const handleStartCapture = async () => {
    setCaptureError(null);
    if (!captureMgrRef.current || captureState !== "idle") {
      return;
    }
    try {
      await captureMgrRef.current.startCapture(inputSource, {
        deviceId: selectedDeviceId || undefined,
      });
      if (inputSource === "microphone") {
        listAudioInputDevices().then(setAudioDevices);
      }
      setElapsedSec(0);
      if (clockTimerRef.current !== null) window.clearInterval(clockTimerRef.current);
      clockTimerRef.current = window.setInterval(() => {
        setElapsedSec((prev) => prev + 0.1);
      }, 100);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Audio capture failed.";
      if (
        msg.toLowerCase().includes("permissions policy") ||
        msg.toLowerCase().includes("permissions-policy") ||
        msg.toLowerCase().includes("display-capture")
      ) {
        setDisplayCaptureBlocked(true);
      }
      setCaptureError(msg);
    }
  };

  const handlePauseResumeCapture = () => {
    if (!captureMgrRef.current || captureState === "stopping" || captureState === "idle") return;
    if (captureState === "recording") {
      captureMgrRef.current.pauseCapture();
      if (clockTimerRef.current !== null) {
        window.clearInterval(clockTimerRef.current);
        clockTimerRef.current = null;
      }
    } else if (captureState === "paused") {
      captureMgrRef.current.resumeCapture();
      clockTimerRef.current = window.setInterval(() => {
        setElapsedSec((prev) => prev + 0.1);
      }, 100);
    }
  };

  const handleStopCapture = async () => {
    if (captureState === "stopping" || captureState === "idle") return;
    if (clockTimerRef.current !== null) {
      window.clearInterval(clockTimerRef.current);
      clockTimerRef.current = null;
    }
    if (!captureMgrRef.current) return;
    try {
      const result = await captureMgrRef.current.stopCapture();
      if (result.samples.length === 0) {
        setCaptureError("No audio samples were captured.");
        return;
      }
      setActiveTab("workbench");
      await appendAnalyzedAudio(result.samples, result.sampleRate, result.sourceLabel, "recording");
    } catch (err) {
      setCaptureError(err instanceof Error ? err.message : "Failed to stop audio capture.");
    }
  };

  const handleWavFileSelected = async (file: File) => {
    setCaptureError(null);
    setActiveTab("workbench");
    setDspBusyMessage(`Decoding ${file.name}...`);
    try {
      const buf = await file.arrayBuffer();
      const decoded = await decodeAudioFile(buf);
      await appendAnalyzedAudio(
        decoded.samples,
        decoded.sampleRate,
        `${file.name} (${decoded.sampleRate} Hz · ${decoded.bitDepth}-bit)`,
        "wav_import",
      );
    } catch (err) {
      setDspBusyMessage(null);
      setCaptureError(err instanceof Error ? err.message : "Failed to decode audio file.");
    }
  };

  const handleJsonFilesSelected = async (files: FileList) => {
    setCaptureError(null);
    const jobId = ++dspJobIdRef.current;
    setDspBusyMessage(`Importing ${files.length} .sound.json file(s)...`);
    try {
      const imported: AnalyzedSegment[] = [];
      for (const file of Array.from(files)) {
        const text = await file.text();
        const asset = parseSoundAsset(text);
        const rendered = await soundEngine.renderAssetOffline(asset, {
          sampleRate: 48000,
          loopCycles: asset.kind === "loop" ? 3 : 1,
        });
        const mono = mixToMono(rendered);
        const origin: SegmentOrigin = "json_import";
        const uid = `${origin}-${asset.id}-${captureCounterRef.current++}`;
        const seg = await dspClient.createFromAsset(asset, mono, 48000, origin, timing, uid);
        if (dspJobIdRef.current !== jobId) return;
        imported.push(seg);
      }
      if (imported.length > 0 && dspJobIdRef.current === jobId) {
        setSourceLabel(
          imported.length === 1
            ? `Imported ${imported[0].label}`
            : `Imported ${imported.length} .sound.json files`,
        );
        setSegments((prev) => [...prev, ...imported]);
        setCueLoopMap((prev) => {
          const next = { ...prev };
          for (const seg of imported) {
            next[seg.id] = seg.defaultLoop;
          }
          return next;
        });
        setSelectedSegId(imported[0].id);
        setActiveTab("workbench");
      }
    } catch (err) {
      if (dspJobIdRef.current === jobId) {
        setCaptureError(
          err instanceof Error ? err.message : "Invalid .sound.json file against schema.",
        );
      }
    } finally {
      if (dspJobIdRef.current === jobId) {
        setDspBusyMessage(null);
      }
    }
  };

  const selectedSegment = useMemo(
    () => segments.find((s) => s.id === selectedSegId) ?? segments[0] ?? null,
    [segments, selectedSegId],
  );

  // Reset track selection, isolation & canvas range when switching to a different cue
  useEffect(() => {
    setSelectedTrackId(null);
    setIsolatedTrackId(null);
    setSelectedTimeRange(null);
  }, [selectedSegment?.id]);

  const activeTrackEqState = useMemo((): TrackEqState => {
    if (!selectedSegment || selectedSegment.asset.kind !== "sequence" || !selectedTrackId) {
      return { gainDb: 0, loCutHz: 60, hiCutHz: 6800 };
    }
    const existing = trackEqMap[`${selectedSegment.id}:${selectedTrackId}`];
    if (existing) return existing;
    const tr = selectedSegment.asset.tracks.find((t) => t.id === selectedTrackId);
    if (!tr) return { gainDb: 0, loCutHz: 60, hiCutHz: 6800 };
    const { minHz, maxHz } = computeTrackHzBounds(tr);
    return {
      gainDb: 0,
      loCutHz: Math.max(40, Math.round(minHz * 0.72)),
      hiCutHz: Math.min(6800, Math.max(200, Math.round(maxHz * 1.45))),
    };
  }, [selectedSegment, selectedTrackId, trackEqMap]);

  const activeEqBandForRaw = useMemo(() => {
    if (!isolatedTrackId || !selectedSegment || selectedSegment.asset.kind !== "sequence") {
      return null;
    }
    const key = `${selectedSegment.id}:${isolatedTrackId}`;
    const eq = trackEqMap[key];
    if (eq) {
      return { loHz: eq.loCutHz, hiHz: eq.hiCutHz, gainDb: eq.gainDb };
    }
    const tr = selectedSegment.asset.tracks.find((t) => t.id === isolatedTrackId);
    if (!tr) return null;
    const { minHz, maxHz } = computeTrackHzBounds(tr);
    return {
      loHz: Math.max(40, Math.round(minHz * 0.72)),
      hiHz: Math.min(6800, Math.max(200, Math.round(maxHz * 1.45))),
      gainDb: 0,
    };
  }, [isolatedTrackId, selectedSegment, trackEqMap]);

  const auditionAsset = useMemo((): SoundAsset | null => {
    if (!selectedSegment) return null;
    if (selectedSegment.asset.kind === "sequence" && isolatedTrackId) {
      const soloTrack = selectedSegment.asset.tracks.find((t) => t.id === isolatedTrackId);
      if (soloTrack) {
        return { ...selectedSegment.asset, tracks: [soloTrack] };
      }
    }
    return selectedSegment.asset;
  }, [selectedSegment, isolatedTrackId]);

  const schemaValidation = useMemo(
    () =>
      selectedSegment ? validateSoundAsset(selectedSegment.asset) : { valid: true, errors: [] },
    [selectedSegment],
  );

  const selectedCueLoop = selectedSegment
    ? (cueLoopMap[selectedSegment.id] ?? selectedSegment.defaultLoop)
    : false;

  const isSelectedCuePlaying =
    !!selectedSegment &&
    !!playbackState &&
    (playbackState.itemKey === selectedSegment.id ||
      playbackState.assetId === selectedSegment.asset.id);

  const playheadSec = isSelectedCuePlaying && playbackState ? playbackState.elapsedSec : null;

  const startPlaybackForSelectedCue = async (
    mode: AuditionSource,
    overrideAsset?: SoundAsset,
    overrideEqBand?: { loHz: number; hiHz: number; gainDb?: number } | null,
  ) => {
    if (!selectedSegment) return;
    const targetAsset = overrideAsset ?? auditionAsset ?? selectedSegment.asset;
    const targetEq = overrideEqBand === undefined ? activeEqBandForRaw : overrideEqBand;
    if (mode === "raw") {
      await sharedPlayer.playRawPcm(selectedSegment.samples, selectedSegment.sampleRate, {
        itemKey: selectedSegment.id,
        assetId: selectedSegment.asset.id,
        loop: selectedCueLoop,
        eqBand: targetEq,
        onEnded: () => setPlaybackState(null),
      });
    } else {
      await sharedPlayer.playAsset(targetAsset, {
        itemKey: selectedSegment.id,
        loop: selectedCueLoop,
        targetFps: timing.mode === "fixed" ? timing.fpsBasis : undefined,
        onEnded: () => setPlaybackState(null),
      });
    }
    setPlaybackState(sharedPlayer.getState());
  };

  const handleStartOrStopCueAudition = async (overrideSource?: AuditionSource) => {
    if (!selectedSegment) return;
    const mode = overrideSource ?? auditionSource;

    if (!overrideSource && isSelectedCuePlaying && playbackState?.status !== "idle") {
      sharedPlayer.stop();
      setPlaybackState(null);
      return;
    }

    await startPlaybackForSelectedCue(mode);
  };

  const handlePauseResumeCueAudition = async () => {
    if (!isSelectedCuePlaying || !playbackState) return;
    if (playbackState.status === "playing") {
      await sharedPlayer.pause();
    } else if (playbackState.status === "paused") {
      await sharedPlayer.resume();
    }
    setPlaybackState(sharedPlayer.getState());
  };

  const handleToggleCueLoop = (nextLoop: boolean) => {
    if (!selectedSegment) return;
    setCueLoopMap((prev) => ({ ...prev, [selectedSegment.id]: nextLoop }));
    if (isSelectedCuePlaying) {
      sharedPlayer.setLoop(nextLoop);
      setPlaybackState(sharedPlayer.getState());
    }
  };

  const handleCueCardPlayToggle = async (seg: AnalyzedSegment) => {
    const activeForSeg =
      playbackState && (playbackState.itemKey === seg.id || playbackState.assetId === seg.asset.id);

    if (activeForSeg && playbackState?.status === "playing") {
      await sharedPlayer.pause();
      setPlaybackState(sharedPlayer.getState());
      return;
    }
    if (activeForSeg && playbackState?.status === "paused") {
      await sharedPlayer.resume();
      setPlaybackState(sharedPlayer.getState());
      return;
    }

    const switchingSelection = selectedSegment?.id !== seg.id;
    if (switchingSelection) {
      setSelectedSegId(seg.id);
    }

    const loop = cueLoopMap[seg.id] ?? seg.defaultLoop;
    const useIso = !switchingSelection && !!isolatedTrackId && seg.asset.kind === "sequence";
    const soloTrack =
      !switchingSelection && isolatedTrackId && seg.asset.kind === "sequence"
        ? seg.asset.tracks.find((t) => t.id === isolatedTrackId)
        : undefined;
    const targetAsset: SoundAsset =
      soloTrack && seg.asset.kind === "sequence"
        ? { ...seg.asset, tracks: [soloTrack] }
        : seg.asset;
    const eqBand = useIso ? activeEqBandForRaw : null;

    if (auditionSource === "raw") {
      await sharedPlayer.playRawPcm(seg.samples, seg.sampleRate, {
        itemKey: seg.id,
        assetId: seg.asset.id,
        loop,
        eqBand,
        onEnded: () => setPlaybackState(null),
      });
    } else {
      await sharedPlayer.playAsset(targetAsset, {
        itemKey: seg.id,
        loop,
        targetFps: timing.mode === "fixed" ? timing.fpsBasis : undefined,
        onEnded: () => setPlaybackState(null),
      });
    }
    setPlaybackState(sharedPlayer.getState());
  };

  const handleCueCardStop = (seg: AnalyzedSegment) => {
    const activeForSeg =
      playbackState && (playbackState.itemKey === seg.id || playbackState.assetId === seg.asset.id);
    if (activeForSeg) {
      sharedPlayer.stop();
      setPlaybackState(null);
    }
  };

  // Clear cues with unsaved capture/upload check
  const unsavedCues = useMemo(() => segments.filter((s) => !s.exported), [segments]);

  const handleRequestClearCues = () => {
    if (segments.length === 0) return;
    if (unsavedCues.length > 0) {
      setClearWarningOpen(true);
      return;
    }
    executeClearCues();
  };

  const executeClearCues = () => {
    dspJobIdRef.current++;
    setDspBusyMessage(null);
    sharedPlayer.stop();
    setPlaybackState(null);
    setSegments([]);
    setSelectedSegId(null);
    setWaveSelections({});
    setCueLoopMap({});
    setSelectedTimeRange(null);
    setLastRawBatch(null);
    setSourceLabel("No cues loaded");
    setClearWarningOpen(false);
  };

  const handleSelectWave = (wave: WaveRef | "auto") => {
    if (!selectedSegment) return;
    setWaveSelections((prev) => ({ ...prev, [selectedSegment.id]: wave }));
    setSegments((prev) =>
      prev.map((s) =>
        s.id === selectedSegment.id ? updateSegmentTimingAndWave(s, timing, wave) : s,
      ),
    );
  };

  // Interactive frequency track selection & EQ mutation handlers
  const handleSelectTrack = (trackId: string | null) => {
    setSelectedTrackId(trackId);
    if (!trackId && isolatedTrackId) {
      setIsolatedTrackId(null);
      if (isSelectedCuePlaying && selectedSegment) {
        void startPlaybackForSelectedCue(auditionSource, selectedSegment.asset, null);
      }
    }
  };

  const handleToggleIsolateTrack = (trackId: string) => {
    if (!selectedSegment || selectedSegment.asset.kind !== "sequence") return;
    const nextIso = isolatedTrackId === trackId ? null : trackId;
    setIsolatedTrackId(nextIso);
    if (isSelectedCuePlaying) {
      if (nextIso) {
        const soloTrack = selectedSegment.asset.tracks.find((t) => t.id === nextIso);
        const soloAsset = soloTrack
          ? { ...selectedSegment.asset, tracks: [soloTrack] }
          : selectedSegment.asset;
        const eqKey = `${selectedSegment.id}:${nextIso}`;
        const eq = trackEqMap[eqKey];
        const eqBand = eq
          ? { loHz: eq.loCutHz, hiHz: eq.hiCutHz, gainDb: eq.gainDb }
          : soloTrack
            ? (() => {
                const { minHz, maxHz } = computeTrackHzBounds(soloTrack);
                return {
                  loHz: Math.max(40, Math.round(minHz * 0.72)),
                  hiHz: Math.min(6800, Math.max(200, Math.round(maxHz * 1.45))),
                  gainDb: 0,
                };
              })()
            : null;
        void startPlaybackForSelectedCue(auditionSource, soloAsset, eqBand);
      } else {
        void startPlaybackForSelectedCue(auditionSource, selectedSegment.asset, null);
      }
    }
  };

  const updateSelectedSequenceTracks = (
    updater: (
      tracks: SoundAsset["kind"] extends never
        ? never
        : Extract<SoundAsset, { kind: "sequence" }>["tracks"],
    ) => Extract<SoundAsset, { kind: "sequence" }>["tracks"],
    extraCustomWave?: { key: string; table: readonly number[] },
    extraHarmonicWave?: { key: string; spec: HarmonicWaveSpec },
  ) => {
    if (!selectedSegment || selectedSegment.asset.kind !== "sequence") return;
    const seqAsset = selectedSegment.asset;
    const nextTracks = updater(seqAsset.tracks);
    const nextAsset: SoundAsset = {
      ...seqAsset,
      tracks: nextTracks,
      ...(extraCustomWave
        ? { customWaves: { ...seqAsset.customWaves, [extraCustomWave.key]: extraCustomWave.table } }
        : {}),
      ...(extraHarmonicWave
        ? {
            harmonicWaves: {
              ...seqAsset.harmonicWaves,
              [extraHarmonicWave.key]: extraHarmonicWave.spec,
            },
          }
        : {}),
    };
    setSegments((prev) =>
      prev.map((s) => (s.id === selectedSegment.id ? { ...s, asset: nextAsset } : s)),
    );
  };

  const handleDeleteTrack = (trackId: string) => {
    if (!selectedSegment || selectedSegment.asset.kind !== "sequence") return;
    if (selectedSegment.asset.tracks.length <= 1) return;
    updateSelectedSequenceTracks((tracks) => tracks.filter((t) => t.id !== trackId));
    if (selectedTrackId === trackId) setSelectedTrackId(null);
    if (isolatedTrackId === trackId) setIsolatedTrackId(null);
  };

  const handleChangeTrackWave = (trackId: string, wave: WaveRef) => {
    if (!selectedSegment) return;
    const customKey = getCustomWaveKey(selectedSegment.id);
    updateSelectedSequenceTracks(
      (tracks) => tracks.map((t) => (t.id === trackId ? { ...t, wave } : t)),
      wave === customKey
        ? { key: customKey, table: selectedSegment.wavetable.extractedTable32 }
        : undefined,
      wave === customKey && selectedSegment.wavetable.extractedHarmonicSpec
        ? { key: customKey, spec: selectedSegment.wavetable.extractedHarmonicSpec }
        : undefined,
    );
  };

  const handleChangeTrackEq = (trackId: string, nextEq: TrackEqState) => {
    if (!selectedSegment) return;
    const key = `${selectedSegment.id}:${trackId}`;
    const prevGainDb = (trackEqMap[key] ?? activeTrackEqState).gainDb;
    const gainRatio = Math.pow(10, (nextEq.gainDb - prevGainDb) / 20);
    setTrackEqMap((prev) => ({ ...prev, [key]: nextEq }));

    if (Math.abs(nextEq.gainDb - prevGainDb) > 0.01) {
      updateSelectedSequenceTracks((tracks) =>
        tracks.map((tr) => {
          if (tr.id !== trackId) return tr;
          return {
            ...tr,
            level: Number(Math.max(0.01, Math.min(1, tr.level * gainRatio)).toFixed(3)),
            events: tr.events.map((evt) => ({
              ...evt,
              level:
                evt.level !== undefined
                  ? Number(Math.max(0.01, Math.min(1, evt.level * gainRatio)).toFixed(3))
                  : undefined,
            })),
          };
        }),
      );
    }
  };

  const handleTransposeTrack = (trackId: string, ratio: number) => {
    updateSelectedSequenceTracks((tracks) =>
      tracks.map((tr) => {
        if (tr.id !== trackId) return tr;
        return {
          ...tr,
          events: tr.events.map((evt) => ({
            ...evt,
            sweep: evt.sweep.map(([at, hz]) => [
              at,
              Number(Math.max(40, Math.min(8000, hz * ratio)).toFixed(2)),
            ]),
          })),
        };
      }),
    );
  };

  const handleSmoothTrack = (trackId: string) => {
    updateSelectedSequenceTracks((tracks) =>
      tracks.map((tr) => {
        if (tr.id !== trackId) return tr;
        return {
          ...tr,
          events: tr.events.map((evt) => {
            if (evt.sweep.length <= 2) return evt;
            const smoothed = evt.sweep.map(([at, hz], i, arr) => {
              if (i === 0 || i === arr.length - 1) return [at, hz] as const;
              const avg = (arr[i - 1][1] + hz * 2 + arr[i + 1][1]) / 4;
              return [at, Number(avg.toFixed(2))] as const;
            });
            return { ...evt, sweep: smoothed };
          }),
        };
      }),
    );
  };

  const insertDerivedSegmentsAfter = (
    parentId: string,
    derived: AnalyzedSegment[],
    selectFirst = true,
  ) => {
    if (derived.length === 0) return;
    setSegments((prev) => {
      const idx = prev.findIndex((s) => s.id === parentId);
      if (idx < 0) return [...prev, ...derived];
      return [...prev.slice(0, idx + 1), ...derived, ...prev.slice(idx + 1)];
    });
    setCueLoopMap((prev) => {
      const next = { ...prev };
      for (const seg of derived) {
        next[seg.id] = seg.defaultLoop;
      }
      return next;
    });
    if (selectFirst) {
      setSelectedSegId(derived[0].id);
    }
  };

  const handleUntangleSelectedCue = async () => {
    if (!selectedSegment) return;
    const targetSeg = selectedSegment;
    const jobId = ++dspJobIdRef.current;
    const batchTag = `untangle-${captureCounterRef.current++}`;
    setDspBusyMessage(`Untangling "${targetSeg.label}"...`);
    try {
      const untangled = await dspClient.untangleBuffer(
        targetSeg.samples,
        targetSeg.sampleRate,
        timing,
        targetSeg.origin,
        batchTag,
        (msg) => {
          if (dspJobIdRef.current === jobId) {
            setDspBusyMessage(msg);
          }
        },
      );
      if (dspJobIdRef.current !== jobId) return;
      insertDerivedSegmentsAfter(targetSeg.id, untangled, true);
      setExportStatus(`Untangled ${untangled.length} standalone cues from "${targetSeg.label}"`);
    } catch (err) {
      if (dspJobIdRef.current === jobId) {
        setCaptureError(err instanceof Error ? err.message : "Failed to untangle cue.");
      }
    } finally {
      if (dspJobIdRef.current === jobId) {
        setDspBusyMessage(null);
      }
    }
  };

  const handleExtractTimeSlice = () => {
    if (!selectedSegment || !selectedTimeRange) return;
    const sliceSeg = extractTimeSliceAsSegment(
      selectedSegment,
      selectedTimeRange.startSec,
      selectedTimeRange.endSec,
      timing,
      `slice-${captureCounterRef.current++}`,
    );
    if (!sliceSeg) {
      setExportStatus("Selected time slice is too short (minimum 25 ms).");
      return;
    }
    setSelectedTimeRange(null);
    insertDerivedSegmentsAfter(selectedSegment.id, [sliceSeg], true);
    setExportStatus(`Extracted time slice cue "${sliceSeg.label}"`);
  };

  const handleExtractTrackToCue = async (trackId: string) => {
    if (!selectedSegment || selectedSegment.asset.kind !== "sequence") return;
    const targetTrack = selectedSegment.asset.tracks.find((t) => t.id === trackId);
    if (!targetTrack) return;
    const customWaves =
      selectedSegment.asset.customWaves?.[targetTrack.wave] !== undefined
        ? { [targetTrack.wave]: selectedSegment.asset.customWaves[targetTrack.wave] }
        : undefined;
    const harmonicWaves =
      selectedSegment.asset.harmonicWaves?.[targetTrack.wave] !== undefined
        ? { [targetTrack.wave]: selectedSegment.asset.harmonicWaves[targetTrack.wave] }
        : undefined;
    const soloAsset: SoundAsset = {
      ...selectedSegment.asset,
      customWaves,
      harmonicWaves,
      tracks: [targetTrack],
    };
    const rendered = await soundEngine.renderAssetOffline(soloAsset, {
      sampleRate: selectedSegment.sampleRate,
      targetFps: timing.mode === "fixed" ? timing.fpsBasis : undefined,
    });
    const mono = mixToMono(rendered);
    const extracted = extractTrackAsSegment(
      selectedSegment,
      trackId,
      timing,
      `track-${captureCounterRef.current++}`,
      mono,
    );
    if (!extracted) return;
    setIsolatedTrackId(null);
    insertDerivedSegmentsAfter(selectedSegment.id, [extracted], true);
    setExportStatus(`Extracted track "${targetTrack.name ?? targetTrack.id}" into standalone cue`);
  };

  const triggerDownloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const markSegmentExported = (segId: string) => {
    setSegments((prev) => prev.map((s) => (s.id === segId ? { ...s, exported: true } : s)));
  };

  const handleExportJson = () => {
    if (!selectedSegment) return;
    const validation = validateSoundAsset(selectedSegment.asset);
    if (!validation.valid) {
      setExportStatus(`Schema error: ${validation.errors[0]}`);
      return;
    }
    const json = JSON.stringify(selectedSegment.asset, null, 2);
    triggerDownloadBlob(
      new Blob([json], { type: "application/json" }),
      `${selectedSegment.asset.id}.sound.json`,
    );
    markSegmentExported(selectedSegment.id);
    setExportStatus(`Exported ${selectedSegment.asset.id}.sound.json (schema valid)`);
  };

  const handleExportAudio = async (format: "wav" | "opus") => {
    if (!selectedSegment) return;
    setExportStatus(
      `Rendering ${auditionSource === "raw" ? "raw" : "synthesized"} ${format.toUpperCase()}...`,
    );
    try {
      let samples = selectedSegment.samples;
      let sampleRate = selectedSegment.sampleRate;
      if (auditionSource === "raw" && activeEqBandForRaw) {
        samples = await sharedPlayer.renderFilteredRawPcm(samples, sampleRate, activeEqBandForRaw);
      } else if (auditionSource === "synth") {
        const rendered = await soundEngine.renderAssetOffline(
          auditionAsset ?? selectedSegment.asset,
          {
            sampleRate: 48000,
            targetFps: timing.mode === "fixed" ? timing.fpsBasis : undefined,
          },
        );
        samples = mixToMono(rendered);
        sampleRate = rendered.sampleRate;
      }

      const suffix = auditionSource === "raw" ? "raw" : "synth";
      if (format === "wav") {
        const wavBlob = encodeWav16BitPcm(samples, sampleRate);
        triggerDownloadBlob(wavBlob, `${selectedSegment.asset.id}-${suffix}.wav`);
        setExportStatus(`Exported ${selectedSegment.asset.id}-${suffix}.wav (16-bit PCM)`);
      } else {
        const opus = await encodeOpusWebm(samples, sampleRate);
        triggerDownloadBlob(opus.blob, `${selectedSegment.asset.id}-${suffix}.${opus.extension}`);
        setExportStatus(
          `Exported ${selectedSegment.asset.id}-${suffix}.${opus.extension} (${opus.mimeType})`,
        );
      }
      markSegmentExported(selectedSegment.id);
    } catch (err) {
      setExportStatus(err instanceof Error ? err.message : "Audio export failed");
    }
  };

  return (
    <div className="min-h-screen bg-[#080B11] text-slate-100 flex flex-col">
      {/* Top Bar Contract: Brand wordmark — 2 clean nav links */}
      <header className="border-b border-slate-800/90 bg-[#0B0F17]/95 sticky top-0 z-30 backdrop-blur-sm">
        <div className="max-w-[1440px] mx-auto px-6 h-14 flex items-center justify-between gap-8">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab("flutter");
            }}
            className="text-base font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
          >
            SoundAsset Studio
          </a>

          <nav className="flex items-center gap-6 text-sm font-medium">
            <button
              type="button"
              onClick={() => setActiveTab("flutter")}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                activeTab === "flutter"
                  ? "text-cyan-300 border-cyan-400"
                  : "text-slate-400 border-transparent hover:text-slate-200"
              }`}
            >
              Flutter &amp; Rust Codebase
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("workbench")}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                activeTab === "workbench"
                  ? "text-cyan-300 border-cyan-400"
                  : "text-slate-400 border-transparent hover:text-slate-200"
              }`}
            >
              Capture &amp; DSP Workbench
            </button>
          </nav>
        </div>
      </header>

      <main className="flex-1 max-w-[1440px] w-full mx-auto px-6 py-6 flex flex-col gap-6">
        {activeTab === "flutter" && (
          <Suspense
            fallback={
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Loading project explorer…</span>
              </div>
            }
          >
            <FlutterCodeExplorer />
          </Suspense>
        )}

        {activeTab === "workbench" && (
          <>
            <MiniHudBar
              source={inputSource}
              onSourceChange={(src) => {
                setCaptureError(null);
                setInputSource(src);
              }}
              audioDevices={audioDevices}
              selectedDeviceId={selectedDeviceId}
              onDeviceChange={setSelectedDeviceId}
              displayCaptureBlocked={displayCaptureBlocked}
              captureState={captureState}
              dbfs={dbfs}
              elapsedSec={elapsedSec}
              onStart={() => void handleStartCapture()}
              onPauseResume={handlePauseResumeCapture}
              onStop={() => void handleStopCapture()}
              onWavFileSelected={handleWavFileSelected}
              onJsonFilesSelected={handleJsonFilesSelected}
              errorMsg={captureError}
            />

            {dspBusyMessage && (
              <div
                role="status"
                aria-live="polite"
                className="bg-cyan-500/10 border border-cyan-500/35 rounded-xl px-4 py-2.5 flex items-center gap-3 text-xs font-mono text-cyan-200"
              >
                <Loader2 className="w-4 h-4 text-cyan-400 animate-spin shrink-0" />
                <span>{dspBusyMessage}</span>
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:items-stretch">
              {/* Segments Sidebar (scrolls internally, bounded to DSP Review Inspector height) */}
              <aside className="lg:col-span-3 lg:relative min-h-[260px]">
                <div className="lg:absolute lg:inset-0 bg-[#0F1521] border border-slate-800 rounded-xl p-4 flex flex-col gap-3 max-h-[70vh] lg:max-h-none overflow-hidden">
                  <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2.5 shrink-0">
                    <div className="min-w-0">
                      <h2 className="text-sm font-semibold text-slate-100">Loaded Cues</h2>
                      <p className="text-[11px] text-slate-400 truncate max-w-[170px]">
                        {sourceLabel}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs font-mono tabular-nums text-slate-400">
                        {segments.length}
                      </span>
                      {segments.length > 0 && (
                        <button
                          type="button"
                          onClick={handleRequestClearCues}
                          title="Clear loaded cues"
                          className="px-2 py-1 text-[11px] font-medium rounded-md border border-slate-700 text-slate-300 hover:text-rose-300 hover:border-rose-500/40 transition-colors flex items-center gap-1 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Clear</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {lastRawBatch && (
                    <div className="bg-[#080B11] border border-slate-800/80 rounded-lg p-2.5 flex flex-col gap-1.5 shrink-0">
                      <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400">
                        Silence Split Sensitivity
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        <select
                          aria-label="Noise gate threshold"
                          value={segGateMode}
                          disabled={dspBusyMessage !== null}
                          onChange={(e) =>
                            void handleResegmentLastBatch(
                              e.target.value as "auto" | "-36" | "-28" | "-20" | "-14",
                              segMinGapMs,
                            )
                          }
                          className="bg-[#0F1521] border border-slate-700/80 text-slate-200 text-[11px] font-mono rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-cyan-500 disabled:opacity-50"
                        >
                          <option value="auto">Gate: Auto</option>
                          <option value="-36">Gate: -36 dB</option>
                          <option value="-28">Gate: -28 dB</option>
                          <option value="-20">Gate: -20 dB</option>
                          <option value="-14">Gate: -14 dB</option>
                        </select>
                        <select
                          aria-label="Minimum silence gap"
                          value={segMinGapMs}
                          disabled={dspBusyMessage !== null}
                          onChange={(e) =>
                            void handleResegmentLastBatch(segGateMode, Number(e.target.value))
                          }
                          className="bg-[#0F1521] border border-slate-700/80 text-slate-200 text-[11px] font-mono rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-cyan-500 disabled:opacity-50"
                        >
                          <option value={35}>Gap: 35 ms</option>
                          <option value={60}>Gap: 60 ms</option>
                          <option value={85}>Gap: 85 ms</option>
                          <option value={140}>Gap: 140 ms</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {segments.length === 0 ? (
                    <p className="text-xs text-slate-400 py-8 text-center leading-relaxed">
                      No cues loaded. Record audio or import a JSON or WAV file to inspect and edit
                      it here.
                    </p>
                  ) : (
                    <div className="flex-1 min-h-0 overflow-y-auto pr-1 flex flex-col gap-2">
                      {segments.map((seg) => {
                        const active = selectedSegment?.id === seg.id;
                        const isCueActive =
                          !!playbackState &&
                          (playbackState.itemKey === seg.id ||
                            playbackState.assetId === seg.asset.id);
                        const isPlaying = isCueActive && playbackState?.status === "playing";
                        const isPaused = isCueActive && playbackState?.status === "paused";
                        const metaSummary =
                          seg.asset.kind === "sequence"
                            ? `${seg.asset.tracks.length} track(s)`
                            : seg.asset.lfo
                              ? `lfo · ${Math.round(seg.asset.lfo.loHz)}-${Math.round(seg.asset.lfo.hiHz)}Hz`
                              : `${seg.asset.loopMode ?? "pattern"}`;

                        return (
                          <div
                            key={seg.id}
                            role="button"
                            tabIndex={0}
                            onClick={() => setSelectedSegId(seg.id)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                setSelectedSegId(seg.id);
                              }
                            }}
                            className={`text-left px-3 py-2.5 rounded-lg border transition-colors cursor-pointer flex flex-col gap-2 shrink-0 ${
                              active
                                ? "bg-slate-800/80 border-cyan-500/50 text-slate-100"
                                : "bg-[#080B11]/60 border-slate-800/80 text-slate-300 hover:border-slate-700"
                            }`}
                          >
                            <div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-semibold truncate">{seg.label}</span>
                                <span className="text-[11px] font-mono tabular-nums text-cyan-300 shrink-0">
                                  {seg.durationSec.toFixed(3)}s
                                </span>
                              </div>
                              <div className="mt-1 text-[11px] font-mono tabular-nums text-slate-400 flex flex-wrap items-center gap-1.5">
                                <span>{seg.asset.kind}</span>
                                <span>·</span>
                                <span>{metaSummary}</span>
                                <span>·</span>
                                <span>{seg.origin}</span>
                                {!seg.exported && (
                                  <>
                                    <span>·</span>
                                    <span className="text-amber-400">unsaved</span>
                                  </>
                                )}
                              </div>
                              {isCueActive && playbackState && (
                                <div className="mt-2 h-1 w-full bg-slate-800 rounded-full overflow-hidden">
                                  <div
                                    className="h-full bg-cyan-400 transition-[width] duration-75"
                                    style={{
                                      width: `${Math.min(
                                        100,
                                        (playbackState.elapsedSec /
                                          Math.max(0.01, playbackState.durationSec)) *
                                          100,
                                      )}%`,
                                    }}
                                  />
                                </div>
                              )}
                            </div>

                            <div
                              className="flex items-center gap-1.5 pt-1.5 border-t border-slate-800/80"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => void handleCueCardPlayToggle(seg)}
                                className={`px-2.5 py-1 text-[11px] font-medium rounded-md border transition-colors flex items-center gap-1 cursor-pointer ${
                                  isPlaying
                                    ? "border-cyan-500/60 bg-cyan-500/15 text-cyan-200"
                                    : isPaused
                                      ? "border-amber-500/50 bg-amber-500/15 text-amber-200"
                                      : "border-slate-700 text-slate-200 hover:bg-slate-800"
                                }`}
                              >
                                {isPlaying ? (
                                  <>
                                    <Pause className="w-3 h-3" />
                                    <span>Pause</span>
                                  </>
                                ) : isPaused ? (
                                  <>
                                    <Play className="w-3 h-3" />
                                    <span>Resume</span>
                                  </>
                                ) : (
                                  <>
                                    <Play className="w-3 h-3" />
                                    <span>Play</span>
                                  </>
                                )}
                              </button>

                              <button
                                type="button"
                                disabled={!isCueActive}
                                onClick={() => handleCueCardStop(seg)}
                                className="px-2 py-1 text-[11px] font-medium rounded-md border border-slate-700 text-slate-400 hover:text-slate-200 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
                              >
                                Stop
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </aside>

              {/* Main Review & Export Inspector */}
              {selectedSegment ? (
                <section className="lg:col-span-9 flex flex-col gap-5">
                  {/* Audition & Timing Bar */}
                  <div className="bg-[#0F1521] border border-slate-800 rounded-xl p-5 flex flex-col gap-4">
                    <div className="flex flex-wrap items-center justify-between gap-4">
                      <div>
                        <h2 className="text-base font-semibold text-slate-100">
                          {selectedSegment.label}
                        </h2>
                        <div className="text-xs font-mono tabular-nums text-slate-400 mt-0.5 flex flex-wrap items-center gap-2">
                          <span>
                            {selectedSegment.startSec.toFixed(3)}s –{" "}
                            {selectedSegment.endSec.toFixed(3)}s
                          </span>
                          <span>·</span>
                          <span>Peak {selectedSegment.peakDbfs} dBFS</span>
                          <span>·</span>
                          <span>RMS {selectedSegment.rmsDbfs} dBFS</span>
                          <span>·</span>
                          <span>Flatness {selectedSegment.meanFlatness.toFixed(2)}</span>
                        </div>
                      </div>

                      {/* A/B Audition + Pause/Resume + Loop Controls */}
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="flex items-center gap-1 p-1 bg-[#080B11] border border-slate-800 rounded-lg">
                          <button
                            type="button"
                            onClick={() => {
                              setAuditionSource("raw");
                              if (isSelectedCuePlaying) handleStartOrStopCueAudition("raw");
                            }}
                            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                              auditionSource === "raw"
                                ? "bg-amber-500/20 text-amber-300"
                                : "text-slate-400 hover:text-slate-200"
                            }`}
                          >
                            A: Raw Trimmed
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setAuditionSource("synth");
                              if (isSelectedCuePlaying) handleStartOrStopCueAudition("synth");
                            }}
                            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                              auditionSource === "synth"
                                ? "bg-cyan-500/20 text-cyan-300"
                                : "text-slate-400 hover:text-slate-200"
                            }`}
                          >
                            B: SoundEngine Synth
                          </button>
                        </div>

                        <label className="flex items-center gap-1.5 px-2.5 py-2 text-xs text-slate-200 bg-[#080B11] border border-slate-800 rounded-lg cursor-pointer select-none whitespace-nowrap">
                          <input
                            type="checkbox"
                            checked={selectedCueLoop}
                            onChange={(e) => handleToggleCueLoop(e.target.checked)}
                            className="accent-cyan-400"
                          />
                          <Repeat className="w-3.5 h-3.5 text-slate-400" />
                          <span>Loop</span>
                        </label>

                        <button
                          type="button"
                          onClick={() => handleStartOrStopCueAudition()}
                          className="px-4 py-2 text-xs font-semibold rounded-lg bg-cyan-500 text-slate-950 hover:bg-cyan-400 transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          {isSelectedCuePlaying ? (
                            <>
                              <Square className="w-3.5 h-3.5" />
                              <span>Stop</span>
                            </>
                          ) : (
                            <>
                              <Play className="w-3.5 h-3.5" />
                              <span>Play</span>
                            </>
                          )}
                        </button>

                        <button
                          type="button"
                          disabled={!isSelectedCuePlaying}
                          onClick={handlePauseResumeCueAudition}
                          className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700 text-slate-200 hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          {isSelectedCuePlaying && playbackState?.status === "paused" ? (
                            <>
                              <Play className="w-3.5 h-3.5 text-cyan-300" />
                              <span>Resume</span>
                            </>
                          ) : (
                            <>
                              <Pause className="w-3.5 h-3.5" />
                              <span>Pause</span>
                            </>
                          )}
                        </button>

                        {selectedSegment.durationSec >= 2.0 && (
                          <button
                            type="button"
                            disabled={dspBusyMessage !== null}
                            onClick={() => void handleUntangleSelectedCue()}
                            title="Disentangle long overlapping gameplay audio into solo background loops and foreground SFX cues"
                            className="px-3.5 py-2 text-xs font-semibold rounded-lg border border-cyan-500/50 bg-cyan-500/10 text-cyan-300 hover:bg-cyan-500/20 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                          >
                            <Split className="w-3.5 h-3.5" />
                            <span>Untangle Long Cue</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Shared Playback Progress Ribbon */}
                    {isSelectedCuePlaying && playbackState && (
                      <div className="bg-[#080B11] border border-slate-800 rounded-lg px-3.5 py-2 flex items-center gap-3">
                        <span className="text-[11px] font-mono text-cyan-300 whitespace-nowrap">
                          {playbackState.status === "paused" ? "Paused" : "Playing"} ·{" "}
                          {playbackState.mode === "raw" ? "Raw" : "Synth"}
                        </span>
                        <div className="flex-1 h-1.5 bg-slate-800 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-cyan-400 transition-[width] duration-75"
                            style={{
                              width: `${Math.min(
                                100,
                                (playbackState.elapsedSec /
                                  Math.max(0.01, playbackState.durationSec)) *
                                  100,
                              )}%`,
                            }}
                          />
                        </div>
                        <span className="text-[11px] font-mono tabular-nums text-slate-400 whitespace-nowrap">
                          {playbackState.elapsedSec.toFixed(2)}s /{" "}
                          {playbackState.durationSec.toFixed(2)}s
                        </span>
                      </div>
                    )}

                    {/* Broadband Noise Notice */}
                    {(selectedSegment.isBroadbandNoise ||
                      selectedSegment.noiseSpans.length > 0) && (
                      <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg px-4 py-3 flex items-start gap-3">
                        <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                        <div className="text-xs text-amber-200 leading-relaxed">
                          <span className="font-semibold">
                            Broadband Percussion / Noise Spans Detected
                          </span>{" "}
                          ({Math.round(selectedSegment.noiseRatio * 100)}% of active frames, Wiener
                          flatness {selectedSegment.meanFlatness.toFixed(2)}). Un-voiced regions are
                          mapped to bandpass-filtered{" "}
                          <span className="font-mono text-amber-100">kind: &quot;noise&quot;</span>{" "}
                          tracks tuned to their spectral centroid.
                        </div>
                      </div>
                    )}

                    {/* Long Continuous Recording Callout */}
                    {selectedSegment.durationSec >= 8.0 &&
                      selectedSegment.asset.kind === "sequence" && (
                        <div className="bg-cyan-500/10 border border-cyan-500/35 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-start gap-3 min-w-0 flex-1">
                            <Split className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
                            <div className="text-xs text-cyan-100 leading-relaxed">
                              <span className="font-semibold">
                                Long Continuous Cue Detected (
                                {selectedSegment.durationSec.toFixed(1)}
                                s)
                              </span>{" "}
                              — Continuous gameplay audio mixes background loops and overlapping
                              SFX. Use <span className="font-semibold">Untangle Long Cue</span> to
                              split solo loops and foreground effects into separate cues, or drag
                              across the canvas below to slice a specific moment.
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={dspBusyMessage !== null}
                            onClick={() => void handleUntangleSelectedCue()}
                            className="px-3 py-1.5 text-xs font-semibold rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                          >
                            <Split className="w-3.5 h-3.5" />
                            <span>Untangle Long Cue</span>
                          </button>
                        </div>
                      )}

                    {/* Waveform & Multi-f0 Pitch Canvas */}
                    <WaveformPitchCanvas
                      segment={selectedSegment}
                      playheadSec={playheadSec}
                      selectedTrackId={selectedTrackId}
                      isolatedTrackId={isolatedTrackId}
                      eqBandHz={
                        selectedTrackId && selectedSegment.asset.kind === "sequence"
                          ? {
                              loHz: activeTrackEqState.loCutHz,
                              hiHz: activeTrackEqState.hiCutHz,
                            }
                          : null
                      }
                      selectedRange={selectedTimeRange}
                      onSelectTrack={handleSelectTrack}
                      onSelectRange={setSelectedTimeRange}
                    />

                    {/* Time-Range Slice Action Bar */}
                    {selectedTimeRange && (
                      <div className="bg-cyan-500/10 border border-cyan-500/40 rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
                        <div className="text-xs font-mono tabular-nums text-cyan-200">
                          Selected Slice:{" "}
                          <span className="font-semibold">
                            {selectedTimeRange.startSec.toFixed(3)}s –{" "}
                            {selectedTimeRange.endSec.toFixed(3)}s
                          </span>{" "}
                          ({(selectedTimeRange.endSec - selectedTimeRange.startSec).toFixed(3)}
                          s)
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={handleExtractTimeSlice}
                            className="px-3 py-1.5 text-xs font-semibold rounded-md bg-cyan-500 text-slate-950 hover:bg-cyan-400 transition-colors flex items-center gap-1.5 cursor-pointer"
                          >
                            <Scissors className="w-3.5 h-3.5" />
                            <span>Extract Range → New Cue</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setSelectedTimeRange(null)}
                            className="px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-700 text-slate-300 hover:bg-slate-800 transition-colors cursor-pointer"
                          >
                            Clear Selection
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Frequency Track Isolation & Equalizer Bar */}
                    {selectedSegment.asset.kind === "sequence" && (
                      <TrackEqualizerPanel
                        tracks={selectedSegment.asset.tracks}
                        selectedTrackId={selectedTrackId}
                        isolatedTrackId={isolatedTrackId}
                        eqState={activeTrackEqState}
                        customWaveKey={getCustomWaveKey(selectedSegment.id)}
                        hasCustomWave={selectedSegment.wavetable.extractedTable32.length >= 2}
                        onSelectTrack={handleSelectTrack}
                        onToggleIsolate={handleToggleIsolateTrack}
                        onExtractTrack={handleExtractTrackToCue}
                        onDeleteTrack={handleDeleteTrack}
                        onChangeTrackWave={handleChangeTrackWave}
                        onChangeEq={handleChangeTrackEq}
                        onTransposeTrack={handleTransposeTrack}
                        onSmoothTrack={handleSmoothTrack}
                      />
                    )}

                    {/* Variable vs Fixed Rate FPS Controls */}
                    <div className="border-t border-slate-800 pt-4 flex flex-wrap items-center justify-between gap-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="flex items-center gap-1 p-1 bg-[#080B11] border border-slate-800 rounded-lg">
                          <button
                            type="button"
                            onClick={() => applyTimingUpdate({ ...timing, mode: "variable" })}
                            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                              timing.mode === "variable"
                                ? "bg-slate-800 text-cyan-300"
                                : "text-slate-400 hover:text-slate-200"
                            }`}
                          >
                            Variable Rate
                          </button>
                          <button
                            type="button"
                            onClick={() => applyTimingUpdate({ ...timing, mode: "fixed" })}
                            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                              timing.mode === "fixed"
                                ? "bg-slate-800 text-cyan-300"
                                : "text-slate-400 hover:text-slate-200"
                            }`}
                          >
                            Fixed Rate (FPS Lock)
                          </button>
                        </div>

                        {timing.mode === "fixed" && (
                          <>
                            {[60, 60.60606, 120].map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                onClick={() => {
                                  setCustomFpsInput(String(preset));
                                  applyTimingUpdate({ ...timing, fpsBasis: preset });
                                }}
                                className={`px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg border transition-colors cursor-pointer ${
                                  Math.abs(timing.fpsBasis - preset) < 0.001
                                    ? "bg-cyan-500/15 border-cyan-500/50 text-cyan-300"
                                    : "border-slate-700 text-slate-300 hover:bg-slate-800"
                                }`}
                              >
                                {preset} Hz
                              </button>
                            ))}

                            <input
                              type="number"
                              step="0.00001"
                              min="1"
                              value={customFpsInput}
                              aria-label="Custom FPS Hz"
                              onChange={(e) => {
                                setCustomFpsInput(e.target.value);
                                const v = Number(e.target.value);
                                if (Number.isFinite(v) && v > 0) {
                                  applyTimingUpdate({ ...timing, fpsBasis: v });
                                }
                              }}
                              className="w-24 bg-[#080B11] border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-100 focus:outline-none focus:ring-2 focus:ring-cyan-500"
                            />

                            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer ml-1">
                              <input
                                type="checkbox"
                                checked={timing.snapToFrame}
                                onChange={(e) =>
                                  applyTimingUpdate({ ...timing, snapToFrame: e.target.checked })
                                }
                                className="accent-cyan-400"
                              />
                              <span>Snap to Frame</span>
                            </label>
                          </>
                        )}
                      </div>

                      <div className="text-xs font-mono tabular-nums text-slate-400">
                        {timing.mode === "fixed" ? (
                          <span>
                            {selectedSegment.quantization.framesCount} frames @ {timing.fpsBasis} Hz
                            · Residual {selectedSegment.quantization.residualMs >= 0 ? "+" : ""}
                            {selectedSegment.quantization.residualMs} ms (
                            {selectedSegment.quantization.residualPercent}%)
                          </span>
                        ) : (
                          <span>Unquantized seconds/Hz (lockToFps: false)</span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Wavetable H1..H16 & 32-step Inspector */}
                  <WavetablePanel
                    wavetable={selectedSegment.wavetable}
                    selectedWave={waveSelections[selectedSegment.id] ?? "auto"}
                    customWaveKey={getCustomWaveKey(selectedSegment.id)}
                    onSelectWave={handleSelectWave}
                  />

                  {/* Schema-Validated .sound.json & Audio Export */}
                  <div className="bg-[#0F1521] border border-slate-800 rounded-xl p-5 flex flex-col gap-4">
                    <div className="flex flex-wrap items-center justify-between gap-4">
                      <div className="flex items-center gap-2">
                        {schemaValidation.valid ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                        ) : (
                          <AlertTriangle className="w-4 h-4 text-rose-400" />
                        )}
                        <span className="text-sm font-semibold text-slate-100">
                          {schemaValidation.valid
                            ? "Valid sound-asset.schema.json (Draft 2020-12)"
                            : `Schema Validation Failed (${schemaValidation.errors.length})`}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={handleExportJson}
                          className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-cyan-500 text-slate-950 hover:bg-cyan-400 transition-colors cursor-pointer"
                        >
                          Export .sound.json (Synth)
                        </button>
                        <button
                          type="button"
                          onClick={() => handleExportAudio("wav")}
                          className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700 text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
                        >
                          Export WAV ({auditionSource === "raw" ? "Raw Trimmed" : "Synth"})
                        </button>
                        <button
                          type="button"
                          onClick={() => handleExportAudio("opus")}
                          className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700 text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
                        >
                          Export Opus / WebM ({auditionSource === "raw" ? "Raw" : "Synth"})
                        </button>
                      </div>
                    </div>

                    {exportStatus && (
                      <div className="text-xs font-mono text-cyan-300">{exportStatus}</div>
                    )}

                    <pre className="bg-[#080B11] border border-slate-800 rounded-lg p-4 text-xs font-mono text-slate-300 overflow-auto max-h-72 leading-relaxed">
                      {JSON.stringify(selectedSegment.asset, null, 2)}
                    </pre>
                  </div>
                </section>
              ) : (
                <section className="lg:col-span-9 min-h-[260px] bg-[#0F1521] border border-slate-800 rounded-xl p-10 flex flex-col items-center justify-center text-center gap-3">
                  <h2 className="text-base font-semibold text-slate-100">
                    DSP Review Inspector Ready
                  </h2>
                  <p className="text-xs text-slate-400 max-w-lg leading-relaxed">
                    Start a system audio or microphone capture, or use the{" "}
                    <span className="font-mono text-slate-200">Import (JSON / WAV)</span> split
                    button above to load audio or sound data into the inspector.
                  </p>
                </section>
              )}
            </div>
          </>
        )}
      </main>

      {/* Unsaved Captures / Uploads Warning Modal */}
      {clearWarningOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-warning-title"
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="bg-[#0F1521] border border-slate-700 rounded-xl max-w-md w-full p-6 flex flex-col gap-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <h3 id="clear-warning-title" className="text-sm font-semibold text-slate-100">
                  Unsaved Captures or Imported Files
                </h3>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  You have {unsavedCues.length} cue(s) that have not been exported yet. Clearing the
                  loaded cues list will permanently discard them:
                </p>
              </div>
            </div>

            <ul className="bg-[#080B11] border border-slate-800 rounded-lg p-3 max-h-36 overflow-auto flex flex-col gap-1 text-xs font-mono text-amber-300">
              {unsavedCues.map((c) => (
                <li key={c.id} className="truncate">
                  · {c.label} ({c.origin})
                </li>
              ))}
            </ul>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setClearWarningOpen(false)}
                className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-700 text-slate-200 hover:bg-slate-800 transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={executeClearCues}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-rose-500 text-white hover:bg-rose-400 transition-colors cursor-pointer"
              >
                Discard &amp; Clear All
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
