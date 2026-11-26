/**
 * Browser-side AudioCaptureBackend implementation mirroring the Flutter AudioCaptureBackend
 * contract so users can test live mic, tab/system loopback, WAV import, and fixture capture
 * directly inside the interactive companion workbench.
 */

export type CaptureInputSource = "system_loopback" | "microphone";
export type CaptureState = "idle" | "recording" | "paused" | "stopping";

export interface CapturedBufferResult {
  samples: Float32Array;
  sampleRate: number;
  source: CaptureInputSource;
  sourceLabel: string;
}

export interface AudioInputDeviceOption {
  deviceId: string;
  label: string;
}

interface DocumentWithPolicy extends Document {
  permissionsPolicy?: { allowsFeature?: (feature: string) => boolean };
  featurePolicy?: { allowsFeature?: (feature: string) => boolean };
}

/**
 * Checks whether the current browsing context allows `display-capture` (`getDisplayMedia`).
 * Embedded iframes often disallow `display-capture` via Permissions-Policy even when running over HTTPS.
 */
export function isDisplayCaptureAllowed(): boolean {
  if (typeof document === "undefined") return true;
  const doc = document as DocumentWithPolicy;
  const policy = doc.permissionsPolicy ?? doc.featurePolicy;
  if (policy && typeof policy.allowsFeature === "function") {
    try {
      return policy.allowsFeature("display-capture");
    } catch {
      return true;
    }
  }
  return true;
}

export async function listAudioInputDevices(): Promise<AudioInputDeviceOption[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === "audioinput")
      .map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || `Audio Input ${idx + 1}`,
      }));
  } catch {
    return [];
  }
}

export class WebAudioCaptureManager {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private silentSink: GainNode | null = null;
  private chunks: Float32Array[] = [];
  private state: CaptureState = "idle";
  private activeSource: CaptureInputSource = "microphone";
  private meterTimer: number | null = null;
  private stopPromise: Promise<CapturedBufferResult> | null = null;
  private onMeter?: (dbfs: number) => void;
  private onState?: (state: CaptureState) => void;

  constructor(callbacks: {
    onMeter?: (dbfs: number) => void;
    onState?: (state: CaptureState) => void;
  }) {
    this.onMeter = callbacks.onMeter;
    this.onState = callbacks.onState;
  }

  public getState(): CaptureState {
    return this.state;
  }

  public async startCapture(
    source: CaptureInputSource,
    options?: { deviceId?: string },
  ): Promise<void> {
    if (this.stopPromise) {
      await this.stopPromise;
    }
    this.cleanup();
    this.activeSource = source;
    this.chunks = [];

    try {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtxCtor({ sampleRate: 48000 });

      if (source === "system_loopback") {
        if (!isDisplayCaptureAllowed()) {
          throw new Error(
            "System audio capture (display-capture) is blocked by this embedded preview's Permissions-Policy. Open the app in a standalone browser tab (or local dev server on port 3300), use Microphone / Virtual Audio Cable, or run the native Flutter + Rust WASAPI desktop app.",
          );
        }
        if (!navigator.mediaDevices?.getDisplayMedia) {
          throw new Error("System/Tab audio loopback requires getDisplayMedia support.");
        }
        try {
          this.stream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (
            msg.toLowerCase().includes("permissions policy") ||
            msg.toLowerCase().includes("display-capture")
          ) {
            throw new Error(
              "System audio capture (display-capture) is disallowed by the browser/iframe Permissions-Policy. Open in a standalone browser tab (e.g., localhost:3300), select Microphone / Stereo Mix, or use the Flutter + Rust WASAPI app.",
            );
          }
          throw err;
        }
        const audioTracks = this.stream.getAudioTracks();
        if (audioTracks.length === 0) {
          throw new Error(
            "No audio track shared. Enable 'Share tab audio' or 'Share system audio' in the browser picker.",
          );
        }
      } else {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Microphone capture requires getUserMedia support.");
        }
        const audioConstraints: MediaTrackConstraints = {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        };
        if (options?.deviceId) {
          audioConstraints.deviceId = { exact: options.deviceId };
        }
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraints,
        });
      }

      if (this.ctx.state === "suspended") {
        await this.ctx.resume();
      }

      this.sourceNode = this.ctx.createMediaStreamSource(this.stream);
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.processorNode = this.ctx.createScriptProcessor(2048, 1, 1);

      this.silentSink = this.ctx.createGain();
      this.silentSink.gain.value = 0;

      this.processorNode.onaudioprocess = (ev) => {
        if (this.state !== "recording") return;
        const input = ev.inputBuffer.getChannelData(0);
        this.chunks.push(new Float32Array(input));
      };

      this.sourceNode.connect(this.analyser);
      this.analyser.connect(this.processorNode);
      this.processorNode.connect(this.silentSink);
      this.silentSink.connect(this.ctx.destination);

      this.setState("recording");
      this.startMeterLoop();
    } catch (err) {
      this.cleanup();
      if (this.state !== "idle") {
        this.setState("idle");
      }
      throw err;
    }
  }

  public pauseCapture(): void {
    if (this.state === "recording") {
      this.setState("paused");
    }
  }

  public resumeCapture(): void {
    if (this.state === "paused") {
      this.setState("recording");
    }
  }

  private yieldForPaint(): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => window.setTimeout(done, 0));
      }
      window.setTimeout(done, 48);
    });
  }

  public async stopCapture(): Promise<CapturedBufferResult> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (this.state === "idle") {
      return {
        samples: new Float32Array(0),
        sampleRate: 48000,
        source: this.activeSource,
        sourceLabel:
          this.activeSource === "system_loopback"
            ? "System Loopback (48000 Hz)"
            : "Microphone (48000 Hz)",
      };
    }

    const run = (async (): Promise<CapturedBufferResult> => {
      const sampleRate = this.ctx?.sampleRate ?? 48000;
      const source = this.activeSource;

      if (this.processorNode) {
        this.processorNode.onaudioprocess = null;
      }
      if (this.meterTimer !== null) {
        window.clearInterval(this.meterTimer);
        this.meterTimer = null;
      }
      this.setState("stopping");
      this.onMeter?.(-90);

      // Let React commit and paint the disabled "Stopping..." button before merging chunks.
      await this.yieldForPaint();

      const capturedChunks = this.chunks;
      this.chunks = [];

      const cleanupDone = this.cleanupAsync();

      let totalLen = 0;
      for (let i = 0; i < capturedChunks.length; i++) {
        totalLen += capturedChunks[i].length;
      }

      const merged = new Float32Array(totalLen);
      let offset = 0;
      let sliceStart = typeof performance !== "undefined" ? performance.now() : 0;
      for (let i = 0; i < capturedChunks.length; i++) {
        const c = capturedChunks[i];
        merged.set(c, offset);
        offset += c.length;
        if (
          (i & 255) === 255 &&
          typeof performance !== "undefined" &&
          performance.now() - sliceStart > 12
        ) {
          await new Promise<void>((r) => window.setTimeout(r, 0));
          sliceStart = performance.now();
        }
      }

      await cleanupDone;

      const label =
        source === "system_loopback"
          ? `System Loopback (${sampleRate} Hz)`
          : `Microphone (${sampleRate} Hz)`;

      return {
        samples: merged,
        sampleRate,
        source,
        sourceLabel: label,
      };
    })();

    this.stopPromise = run;
    try {
      return await run;
    } finally {
      this.stopPromise = null;
      this.onMeter?.(-90);
      this.setState("idle");
    }
  }

  private setState(next: CaptureState): void {
    this.state = next;
    this.onState?.(next);
  }

  private startMeterLoop(): void {
    if (this.meterTimer !== null) window.clearInterval(this.meterTimer);
    const buf = new Float32Array(1024);
    this.meterTimer = window.setInterval(() => {
      if (!this.analyser || this.state !== "recording") {
        this.onMeter?.(-90);
        return;
      }
      this.analyser.getFloatTimeDomainData(buf);
      let sumSq = 0;
      for (let i = 0; i < buf.length; i++) sumSq += buf[i] * buf[i];
      const rms = Math.sqrt(sumSq / buf.length);
      const dbfs = rms > 1e-5 ? Math.max(-90, Math.min(0, 20 * Math.log10(rms))) : -90;
      this.onMeter?.(dbfs);
    }, 33);
  }

  private async cleanupAsync(): Promise<void> {
    if (this.meterTimer !== null) {
      window.clearInterval(this.meterTimer);
      this.meterTimer = null;
    }
    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      try {
        this.processorNode.disconnect();
      } catch {
        // ignore
      }
    }
    for (const node of [this.analyser, this.sourceNode, this.silentSink]) {
      try {
        node?.disconnect();
      } catch {
        // ignore
      }
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    const ctxToClose = this.ctx;
    this.processorNode = null;
    this.analyser = null;
    this.sourceNode = null;
    this.silentSink = null;
    this.stream = null;
    this.ctx = null;

    if (ctxToClose && ctxToClose.state !== "closed") {
      try {
        await Promise.race([
          ctxToClose.close(),
          new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
        ]);
      } catch {
        // ignore
      }
    }
  }

  public cleanup(): void {
    void this.cleanupAsync();
  }
}
