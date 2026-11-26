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
import type { DspWorkerRequest, DspWorkerResponse } from "./dspWorker";

type GateMode = "auto" | "-36" | "-28" | "-20" | "-14";

interface PendingJob {
  resolve: (segments: AnalyzedSegment[]) => void;
  reject: (err: Error) => void;
  onProgress?: (msg: string, done: number, total: number) => void;
}

class DspAsyncClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingJob>();

  private getWorker(): Worker | null {
    if (typeof Worker === "undefined") return null;
    if (this.worker) return this.worker;
    try {
      const w = new Worker(new URL("./dspWorker.ts", import.meta.url), { type: "module" });
      w.onmessage = (ev: MessageEvent<DspWorkerResponse>) => {
        const msg = ev.data;
        const job = this.pending.get(msg.id);
        if (!job) return;
        if (msg.type === "progress") {
          job.onProgress?.(msg.message, msg.done, msg.total);
        } else if (msg.type === "result") {
          this.pending.delete(msg.id);
          job.resolve(msg.segments);
        } else if (msg.type === "error") {
          this.pending.delete(msg.id);
          job.reject(new Error(msg.error));
        }
      };
      w.onerror = () => {
        for (const [id, job] of this.pending.entries()) {
          job.reject(new Error("DSP worker failed."));
          this.pending.delete(id);
        }
        w.terminate();
        if (this.worker === w) this.worker = null;
      };
      this.worker = w;
      return w;
    } catch {
      return null;
    }
  }

  private runInWorker(
    req: DspWorkerRequest,
    onProgress?: (msg: string, done: number, total: number) => void,
  ): Promise<AnalyzedSegment[]> | null {
    const w = this.getWorker();
    if (!w) return null;
    return new Promise<AnalyzedSegment[]>((resolve, reject) => {
      this.pending.set(req.id, { resolve, reject, onProgress });
      w.postMessage(req);
    });
  }

  public async analyzeBuffer(
    samples: Float32Array,
    sampleRate: number,
    gateMode: GateMode,
    minGapMs: number,
    timing: TimingConfig,
    origin: SegmentOrigin,
    batchNum: number,
    onProgress?: (msg: string, done: number, total: number) => void,
  ): Promise<AnalyzedSegment[]> {
    const id = this.nextId++;
    const workerPromise = this.runInWorker(
      {
        type: "analyzeBuffer",
        id,
        samples,
        sampleRate,
        gateMode,
        minGapMs,
        timing,
        origin,
        batchNum,
      },
      onProgress,
    );
    if (workerPromise) return workerPromise;

    onProgress?.("Detecting segments & silence boundaries...", 0, 1);
    await new Promise((r) => setTimeout(r, 0));
    const rawSegs = segmentAudioBuffer(samples, sampleRate, {
      adaptiveGate: gateMode === "auto",
      silenceThresholdDbfs: gateMode === "auto" ? -44 : Number(gateMode),
      minSilenceGapMs: minGapMs,
    });
    const out: AnalyzedSegment[] = [];
    for (let i = 0; i < rawSegs.length; i++) {
      onProgress?.(`Analyzing cue ${i + 1} of ${rawSegs.length}...`, i, rawSegs.length);
      await new Promise((r) => setTimeout(r, 0));
      out.push(
        analyzeSingleSegment(
          rawSegs[i],
          sampleRate,
          i,
          timing,
          false,
          origin,
          `${batchNum}-${i + 1}`,
        ),
      );
    }
    return out;
  }

  public async untangleBuffer(
    samples: Float32Array,
    sampleRate: number,
    timing: TimingConfig,
    origin: SegmentOrigin,
    batchTag: string,
    onProgress?: (msg: string, done: number, total: number) => void,
  ): Promise<AnalyzedSegment[]> {
    const id = this.nextId++;
    const workerPromise = this.runInWorker(
      {
        type: "untangle",
        id,
        samples,
        sampleRate,
        timing,
        origin,
        batchTag,
      },
      onProgress,
    );
    if (workerPromise) return workerPromise;

    onProgress?.("Separating repeating loops & foreground SFX...", 0, 1);
    await new Promise((r) => setTimeout(r, 0));
    return disentangleContinuousCapture(samples, sampleRate, timing, origin, batchTag);
  }

  public async createFromAsset(
    asset: SoundAsset,
    samples: Float32Array,
    sampleRate: number,
    origin: "json_import",
    timing: TimingConfig,
    uniqueId: string,
  ): Promise<AnalyzedSegment> {
    const id = this.nextId++;
    const workerPromise = this.runInWorker({
      type: "createFromAsset",
      id,
      asset,
      samples,
      sampleRate,
      origin,
      timing,
      uniqueId,
    });
    if (workerPromise) {
      const segs = await workerPromise;
      return segs[0];
    }
    await new Promise((r) => setTimeout(r, 0));
    return createSegmentFromSoundAsset(asset, samples, sampleRate, origin, timing, uniqueId);
  }

  public terminate(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.pending.clear();
  }
}

export const dspClient = new DspAsyncClient();
