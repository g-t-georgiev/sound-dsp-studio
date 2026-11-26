import type { SoundAsset } from "../audio/SoundAsset";
import {
  analyzeSingleSegment,
  createSegmentFromSoundAsset,
  disentangleContinuousCapture,
  segmentAudioBuffer,
  type AnalyzedSegment,
  type SegmentOrigin,
  type TimingConfig,
} from "./analyzer";

export type DspWorkerRequest =
  | {
      type: "analyzeBuffer";
      id: number;
      samples: Float32Array;
      sampleRate: number;
      gateMode: "auto" | "-36" | "-28" | "-20" | "-14";
      minGapMs: number;
      timing: TimingConfig;
      origin: SegmentOrigin;
      batchNum: number;
    }
  | {
      type: "untangle";
      id: number;
      samples: Float32Array;
      sampleRate: number;
      timing: TimingConfig;
      origin: SegmentOrigin;
      batchTag: string;
    }
  | {
      type: "createFromAsset";
      id: number;
      asset: SoundAsset;
      samples: Float32Array;
      sampleRate: number;
      origin: "json_import";
      timing: TimingConfig;
      uniqueId: string;
    };

export type DspWorkerResponse =
  | {
      type: "progress";
      id: number;
      done: number;
      total: number;
      message: string;
    }
  | {
      type: "result";
      id: number;
      segments: AnalyzedSegment[];
    }
  | {
      type: "error";
      id: number;
      error: string;
    };

self.onmessage = (ev: MessageEvent<DspWorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.type === "analyzeBuffer") {
      self.postMessage({
        type: "progress",
        id: req.id,
        done: 0,
        total: 1,
        message: "Detecting segments & silence boundaries...",
      } satisfies DspWorkerResponse);

      const rawSegs = segmentAudioBuffer(req.samples, req.sampleRate, {
        adaptiveGate: req.gateMode === "auto",
        silenceThresholdDbfs: req.gateMode === "auto" ? -44 : Number(req.gateMode),
        minSilenceGapMs: req.minGapMs,
      });

      const segments: AnalyzedSegment[] = [];
      for (let idx = 0; idx < rawSegs.length; idx++) {
        self.postMessage({
          type: "progress",
          id: req.id,
          done: idx,
          total: Math.max(1, rawSegs.length),
          message: `Analyzing cue ${idx + 1} of ${rawSegs.length}...`,
        } satisfies DspWorkerResponse);

        segments.push(
          analyzeSingleSegment(
            rawSegs[idx],
            req.sampleRate,
            idx,
            req.timing,
            false,
            req.origin,
            `${req.batchNum}-${idx + 1}`,
          ),
        );
      }

      self.postMessage({
        type: "result",
        id: req.id,
        segments,
      } satisfies DspWorkerResponse);
    } else if (req.type === "untangle") {
      self.postMessage({
        type: "progress",
        id: req.id,
        done: 0,
        total: 1,
        message: "Separating repeating loops & foreground SFX...",
      } satisfies DspWorkerResponse);

      const segments = disentangleContinuousCapture(
        req.samples,
        req.sampleRate,
        req.timing,
        req.origin,
        req.batchTag,
      );

      self.postMessage({
        type: "result",
        id: req.id,
        segments,
      } satisfies DspWorkerResponse);
    } else if (req.type === "createFromAsset") {
      const seg = createSegmentFromSoundAsset(
        req.asset,
        req.samples,
        req.sampleRate,
        req.origin,
        req.timing,
        req.uniqueId,
      );

      self.postMessage({
        type: "result",
        id: req.id,
        segments: [seg],
      } satisfies DspWorkerResponse);
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      id: req.id,
      error: err instanceof Error ? err.message : String(err),
    } satisfies DspWorkerResponse);
  }
};
