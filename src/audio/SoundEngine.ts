import {
  BUILTIN_WAVES,
  SIM_FPS,
  SoundAssetModel,
  computePeriodicWaveUnitRms,
  computeWaveFourierSeries,
  parseSoundAsset,
  resolveEventDelaySec,
  resolveLoopTiming,
  resolveSequenceTimeScale,
  type AudioPlaybackHandle,
  type BuiltinWaveName,
  type HarmonicWaveSpec,
  type PlayAudioDataOptions,
  type SoundAsset,
  type SoundNoiseTrackConfig,
  type SoundSequenceTrack,
  type SoundSweep,
  type WaveRef,
  type WaveTable,
} from "./SoundAsset";

export { computePeriodicWaveUnitRms, computeWaveFourierSeries };

const WAVES = BUILTIN_WAVES;
type WaveName = BuiltinWaveName;
type Sweep = Array<[number, number]>;

interface ScheduledToneNodes {
  stopNode: AudioScheduledSourceNode;
  disconnectNodes: AudioNode[];
}

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private enabled: boolean = true;
  private volume: number = 0.75;
  private waves = new Map<string, PeriodicWave>();
  private customWaveTables = new Map<string, WaveTable>();
  private customHarmonicWaves = new Map<string, HarmonicWaveSpec>();
  private activeAudioData = new Map<string, Set<{ stop: () => void }>>();

  constructor(private readonly createAudioContext?: () => AudioContext | null) {}

  private initCtx() {
    if (!this.ctx) {
      let created: AudioContext | null = null;
      if (this.createAudioContext) {
        created = this.createAudioContext();
      } else if (typeof window !== "undefined") {
        const AudioCtxCtor =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioCtxCtor) created = new AudioCtxCtor();
      }

      if (created) {
        this.ctx = created;
        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.setValueAtTime(this.enabled ? this.volume : 0, this.ctx.currentTime);
        this.masterGain.connect(this.ctx.destination);
      }
    }

    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  public registerWave(name: string, table: WaveTable): void {
    if (!name || table.length < 2) return;
    this.customWaveTables.set(
      name,
      table.map((v) => Math.max(0, Math.min(15, v))),
    );
    this.waves.delete(name);
  }

  public registerWaves(tables?: Record<string, WaveTable>): void {
    if (!tables) return;
    for (const [name, table] of Object.entries(tables)) {
      this.registerWave(name, table);
    }
  }

  public registerHarmonicWaves(waves?: Record<string, HarmonicWaveSpec>): void {
    if (!waves) return;
    for (const [name, spec] of Object.entries(waves)) {
      if (!name || spec.real.length < 2 || spec.imag.length < 2) continue;
      this.customHarmonicWaves.set(name, spec);
      this.waves.delete(name);
    }
  }

  public waveForContext(
    ctx: BaseAudioContext,
    name: WaveRef,
    cache?: Map<string, PeriodicWave>,
  ): PeriodicWave {
    if (cache) {
      const cached = cache.get(name);
      if (cached) return cached;
    }
    const harmonicSpec = this.customHarmonicWaves.get(name);
    if (harmonicSpec) {
      const real = new Float32Array(harmonicSpec.real);
      const imag = new Float32Array(harmonicSpec.imag);
      const periodic = ctx.createPeriodicWave(real, imag);
      if (cache) cache.set(name, periodic);
      return periodic;
    }
    const table: WaveTable =
      this.customWaveTables.get(name) ??
      (name in WAVES ? WAVES[name as WaveName] : undefined) ??
      WAVES.soft;
    const { real, imag } = computeWaveFourierSeries(table, 64);
    const periodic = ctx.createPeriodicWave(real, imag);
    if (cache) cache.set(name, periodic);
    return periodic;
  }

  private scheduleGainEnvelope(
    gain: GainNode,
    level: number,
    t0: number,
    end: number,
    rel: number,
    timeScale: number,
    envelope?: SoundSweep,
  ): void {
    if (envelope && envelope.length >= 2) {
      const firstGain = Math.max(0, level * envelope[0][1]);
      gain.gain.setValueAtTime(firstGain, t0);
      const fadeStart = Math.max(t0, end - Math.min(0.005, rel));
      for (let i = 1; i < envelope.length; i++) {
        const ptTime = Math.min(fadeStart, t0 + envelope[i][0] * timeScale);
        if (ptTime >= t0) {
          gain.gain.linearRampToValueAtTime(Math.max(0, level * envelope[i][1]), ptTime);
        }
      }
      if (end > fadeStart) {
        gain.gain.linearRampToValueAtTime(0, end);
      } else {
        gain.gain.setValueAtTime(0, end);
      }
    } else {
      gain.gain.setValueAtTime(level, t0);
      gain.gain.setValueAtTime(level, Math.max(t0, end - rel));
      gain.gain.linearRampToValueAtTime(0, end);
    }
  }

  private scheduleToneNodesOnContext(
    ctx: BaseAudioContext,
    dest: AudioNode,
    waveCache: Map<string, PeriodicWave>,
    waveName: WaveRef,
    sweep: Sweep,
    level: number,
    baseTime: number,
    delay = 0,
    releaseSec = 0.01,
    timeScale = 1,
    envelope?: SoundSweep,
  ): ScheduledToneNodes | null {
    if (sweep.length === 0) return null;
    const t0 = baseTime + delay;
    const end = t0 + sweep[sweep.length - 1][0];
    const rel = Math.max(0, Math.min(releaseSec, Math.max(0, end - t0)));
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.setPeriodicWave(this.waveForContext(ctx, waveName, waveCache));
    osc.frequency.setValueAtTime(sweep[0][1], t0);
    for (const [at, hz] of sweep.slice(1)) {
      osc.frequency.linearRampToValueAtTime(hz, t0 + at);
    }
    this.scheduleGainEnvelope(gain, level, t0, end, rel, timeScale, envelope);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(t0);
    osc.stop(end + 0.01);
    return { stopNode: osc, disconnectNodes: [osc, gain] };
  }

  private scheduleNoiseNodesOnContext(
    ctx: BaseAudioContext,
    dest: AudioNode,
    noiseCfg: SoundNoiseTrackConfig | undefined,
    sweep: Sweep,
    level: number,
    baseTime: number,
    delay = 0,
    releaseSec = 0.01,
    timeScale = 1,
    envelope?: SoundSweep,
  ): ScheduledToneNodes | null {
    if (sweep.length === 0) return null;
    const t0 = baseTime + delay;
    const dur = Math.max(0.015, sweep[sweep.length - 1][0]);
    const end = t0 + dur;
    const rel = Math.max(0, Math.min(releaseSec, dur));

    const fc = Math.max(
      80,
      Math.min(ctx.sampleRate * 0.42, noiseCfg?.centerHz ?? sweep[0][1] ?? 1800),
    );
    const q = Math.max(0.4, noiseCfg?.q ?? 1.1);
    const expectedBpRms = Math.sqrt((Math.PI * fc) / (3 * q * ctx.sampleRate));
    const makeup = Math.min(3.2, Math.max(1.0, 0.707 / Math.max(0.08, expectedBpRms)));

    const sampleCount = Math.max(64, Math.ceil((dur + 0.02) * ctx.sampleRate));
    const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    let seed = 0x517cc1b7;
    for (let i = 0; i < sampleCount; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      data[i] = ((seed / 0xffffffff) * 2 - 1) * makeup;
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(fc, t0);
    filter.Q.setValueAtTime(q, t0);

    const gain = ctx.createGain();
    this.scheduleGainEnvelope(gain, level, t0, end, rel, timeScale, envelope);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(dest);
    src.start(t0);
    src.stop(end + 0.01);
    return { stopNode: src, disconnectNodes: [src, filter, gain] };
  }

  private ready(): boolean {
    this.initCtx();
    return !!this.ctx && this.enabled && !!this.masterGain;
  }

  public setVolume(volume: number) {
    this.volume = Math.max(0, Math.min(1, volume));
    if (this.masterGain && this.ctx && this.enabled) {
      this.masterGain.gain.setValueAtTime(this.volume, this.ctx.currentTime);
    }
  }

  public getVolume(): number {
    return this.volume;
  }

  public playAudioData(
    input: SoundAsset | SoundAssetModel | string,
    options: PlayAudioDataOptions = {},
  ): AudioPlaybackHandle {
    const asset: SoundAsset =
      input instanceof SoundAssetModel ? input.data : parseSoundAsset(input);
    const tag = options.tag ?? asset.id;
    if (options.replaceTag ?? true) {
      this.stopAudioData(tag);
    }
    this.registerWaves(asset.customWaves);
    this.registerHarmonicWaves(asset.harmonicWaves);

    if (!this.ready() || !this.ctx || !this.masterGain) {
      return {
        id: asset.id,
        kind: asset.kind,
        tag,
        active: false,
        stop: () => {},
        finished: Promise.resolve(),
      };
    }

    if (asset.kind === "sequence") {
      return this.playSequenceAsset(asset, tag, options);
    }
    return this.playLoopAsset(asset, tag, options);
  }

  public stopAudioData(tag?: string): void {
    if (tag === undefined) {
      this.stopAllAudioData();
      return;
    }
    const entries = this.activeAudioData.get(tag);
    if (!entries) return;
    for (const entry of Array.from(entries)) {
      entry.stop();
    }
    this.activeAudioData.delete(tag);
  }

  public stopAllAudioData(): void {
    for (const tag of Array.from(this.activeAudioData.keys())) {
      this.stopAudioData(tag);
    }
  }

  private registerActiveEntry(tag: string, entry: { stop: () => void }): void {
    let bucket = this.activeAudioData.get(tag);
    if (!bucket) {
      bucket = new Set();
      this.activeAudioData.set(tag, bucket);
    }
    bucket.add(entry);
  }

  private unregisterActiveEntry(tag: string, entry: { stop: () => void }): void {
    const bucket = this.activeAudioData.get(tag);
    if (!bucket) return;
    bucket.delete(entry);
    if (bucket.size === 0) {
      this.activeAudioData.delete(tag);
    }
  }

  public scheduleTracksOnContext(
    ctx: BaseAudioContext,
    dest: AudioNode,
    waveCache: Map<string, PeriodicWave>,
    tracks: readonly SoundSequenceTrack[],
    baseTime: number,
    baseOffsetSec: number,
    timeScale: number,
    levelScale: number,
    fpsBasis: number,
    activeNodes?: Set<ScheduledToneNodes>,
  ): number {
    let maxEndSec = 0;
    for (const track of tracks) {
      for (const evt of track.events) {
        const delay = baseOffsetSec + resolveEventDelaySec(evt, fpsBasis) * timeScale;
        const scaledSweep: Sweep = evt.sweep.map(([at, hz]) => [at * timeScale, hz]);
        const level = Math.max(0, Math.min(1, (evt.level ?? track.level) * levelScale));
        const releaseSec = (evt.releaseSec ?? 0.01) * timeScale;
        const nodes =
          track.kind === "noise"
            ? this.scheduleNoiseNodesOnContext(
                ctx,
                dest,
                track.noise,
                scaledSweep,
                level,
                baseTime,
                delay,
                releaseSec,
                timeScale,
                evt.envelope,
              )
            : this.scheduleToneNodesOnContext(
                ctx,
                dest,
                waveCache,
                evt.wave ?? track.wave,
                scaledSweep,
                level,
                baseTime,
                delay,
                releaseSec,
                timeScale,
                evt.envelope,
              );
        if (nodes && activeNodes) {
          activeNodes.add(nodes);
          nodes.stopNode.onended = () => {
            activeNodes.delete(nodes);
          };
        }
        const eventEnd = delay - baseOffsetSec + scaledSweep[scaledSweep.length - 1][0];
        if (eventEnd > maxEndSec) maxEndSec = eventEnd;
      }
    }
    return maxEndSec;
  }

  private stopScheduledNodes(nodes: Iterable<ScheduledToneNodes>): void {
    for (const item of nodes) {
      try {
        item.stopNode.stop();
      } catch {
        // ignore already stopped
      }
      for (const node of item.disconnectNodes) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
    }
  }

  private playSequenceAsset(
    asset: Extract<SoundAsset, { kind: "sequence" }>,
    tag: string,
    options: PlayAudioDataOptions,
  ): AudioPlaybackHandle {
    const ctx = this.ctx!;
    const masterGain = this.masterGain!;
    const timeScale = resolveSequenceTimeScale(asset, options);
    const levelScale = options.level ?? 1;
    const fpsBasis = asset.timing?.fpsBasis ?? SIM_FPS;
    const activeNodes = new Set<ScheduledToneNodes>();

    const eventsEndSec = this.scheduleTracksOnContext(
      ctx,
      masterGain,
      this.waves,
      asset.tracks,
      ctx.currentTime,
      0,
      timeScale,
      levelScale,
      fpsBasis,
      activeNodes,
    );
    const totalDurationSec = Math.max(asset.durationSec * timeScale, eventsEndSec);

    let isActive = true;
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let resolveFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });

    const entry = {
      stop: () => {
        if (settled) return;
        settled = true;
        isActive = false;
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        this.stopScheduledNodes(activeNodes);
        activeNodes.clear();
        this.unregisterActiveEntry(tag, entry);
        resolveFinished();
      },
    };

    this.registerActiveEntry(tag, entry);

    timerId = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        isActive = false;
        timerId = null;
        activeNodes.clear();
        this.unregisterActiveEntry(tag, entry);
        resolveFinished();
      },
      Math.max(0, totalDurationSec * 1000),
    );

    return {
      id: asset.id,
      kind: asset.kind,
      tag,
      get active() {
        return isActive;
      },
      stop: entry.stop,
      finished,
    };
  }

  private playLoopAsset(
    asset: Extract<SoundAsset, { kind: "loop" }>,
    tag: string,
    options: PlayAudioDataOptions,
  ): AudioPlaybackHandle {
    const ctx = this.ctx!;
    const masterGain = this.masterGain!;
    const level = Math.max(0, Math.min(1, asset.level * (options.level ?? 1)));
    const { rateHz, periodSec } = resolveLoopTiming(asset, options);

    let isActive = true;
    let settled = false;
    let resolveFinished!: () => void;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });

    if (asset.loopMode === "lfo" && asset.lfo) {
      const { shape, loHz, hiHz } = asset.lfo;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const lfo = ctx.createOscillator();
      const depth = ctx.createGain();
      const gain = ctx.createGain();

      osc.setPeriodicWave(this.waveForContext(ctx, asset.wave, this.waves));
      lfo.type = shape === "sawtooth_up" || shape === "sawtooth_down" ? "sawtooth" : shape;
      const falling = shape === "sawtooth_down";

      osc.frequency.setValueAtTime((loHz + hiHz) / 2, now);
      depth.gain.setValueAtTime(((hiHz - loHz) / 2) * (falling ? -1 : 1), now);
      lfo.frequency.setValueAtTime(rateHz, now);
      gain.gain.setValueAtTime(level, now);

      lfo.connect(depth);
      depth.connect(osc.frequency);
      osc.connect(gain);
      gain.connect(masterGain);
      osc.start(now);
      lfo.start(now);

      const entry = {
        stop: () => {
          if (settled) return;
          settled = true;
          isActive = false;
          for (const node of [osc, lfo]) {
            try {
              node.stop();
              node.disconnect();
            } catch {
              // ignore
            }
          }
          for (const node of [depth, gain]) {
            try {
              node.disconnect();
            } catch {
              // ignore
            }
          }
          this.unregisterActiveEntry(tag, entry);
          resolveFinished();
        },
      };

      this.registerActiveEntry(tag, entry);

      return {
        id: asset.id,
        kind: asset.kind,
        tag,
        get active() {
          return isActive;
        },
        stop: entry.stop,
        finished,
      };
    }

    const pattern = asset.pattern!;
    const fpsBasis = asset.timing?.fpsBasis ?? SIM_FPS;
    const rawPeriodSec =
      pattern.periodSec ?? (pattern.framesPerCycle ? pattern.framesPerCycle / fpsBasis : periodSec);
    const timeScale = rawPeriodSec > 0 ? periodSec / rawPeriodSec : 1;
    const levelScale = options.level ?? 1;
    const activeNodes = new Set<ScheduledToneNodes>();

    let nextCycleTime = ctx.currentTime;
    const scheduleCycle = (cycleTime: number) => {
      const offsetSec = Math.max(0, cycleTime - ctx.currentTime);
      this.scheduleTracksOnContext(
        ctx,
        masterGain,
        this.waves,
        pattern.tracks,
        ctx.currentTime,
        offsetSec,
        timeScale,
        levelScale,
        fpsBasis,
        activeNodes,
      );
    };

    scheduleCycle(nextCycleTime);
    nextCycleTime += periodSec;

    const lookaheadTimer = setInterval(() => {
      if (settled) return;
      while (nextCycleTime < ctx.currentTime + 0.12) {
        scheduleCycle(nextCycleTime);
        nextCycleTime += periodSec;
      }
    }, 25);

    const entry = {
      stop: () => {
        if (settled) return;
        settled = true;
        isActive = false;
        clearInterval(lookaheadTimer);
        this.stopScheduledNodes(activeNodes);
        activeNodes.clear();
        this.unregisterActiveEntry(tag, entry);
        resolveFinished();
      },
    };

    this.registerActiveEntry(tag, entry);

    return {
      id: asset.id,
      kind: asset.kind,
      tag,
      get active() {
        return isActive;
      },
      stop: entry.stop,
      finished,
    };
  }

  /**
   * Renders any `SoundAsset` via `OfflineAudioContext` into a mono `AudioBuffer`
   * for exact A/B comparison, waveform overlay, and WAV/Opus export.
   */
  public async renderAssetOffline(
    asset: SoundAsset,
    options: PlayAudioDataOptions & { sampleRate?: number; loopCycles?: number } = {},
  ): Promise<AudioBuffer> {
    this.registerWaves(asset.customWaves);
    this.registerHarmonicWaves(asset.harmonicWaves);
    const sampleRate = options.sampleRate ?? 48000;
    const waveCache = new Map<string, PeriodicWave>();

    if (asset.kind === "sequence") {
      const timeScale = resolveSequenceTimeScale(asset, options);
      const fpsBasis = asset.timing?.fpsBasis ?? SIM_FPS;
      let maxEnd = asset.durationSec * timeScale;
      for (const track of asset.tracks) {
        for (const evt of track.events) {
          const d = resolveEventDelaySec(evt, fpsBasis) * timeScale;
          const last = evt.sweep[evt.sweep.length - 1][0] * timeScale;
          if (d + last > maxEnd) maxEnd = d + last;
        }
      }
      const totalSec = Math.max(0.05, maxEnd + 0.015);
      const offline = new OfflineAudioContext(1, Math.ceil(totalSec * sampleRate), sampleRate);
      const master = offline.createGain();
      master.gain.setValueAtTime(1, 0);
      master.connect(offline.destination);

      this.scheduleTracksOnContext(
        offline,
        master,
        waveCache,
        asset.tracks,
        0,
        0,
        timeScale,
        options.level ?? 1,
        fpsBasis,
      );
      return offline.startRendering();
    }

    const { rateHz, periodSec } = resolveLoopTiming(asset, options);
    const loopCycles = options.loopCycles ?? Math.max(1, Math.round(1.5 / periodSec));
    const totalSec = Math.max(0.05, periodSec * loopCycles);
    const offline = new OfflineAudioContext(1, Math.ceil(totalSec * sampleRate), sampleRate);
    const master = offline.createGain();
    master.gain.setValueAtTime(1, 0);
    master.connect(offline.destination);

    if (asset.loopMode === "lfo" && asset.lfo) {
      const { shape, loHz, hiHz } = asset.lfo;
      const level = Math.max(0, Math.min(1, asset.level * (options.level ?? 1)));
      const osc = offline.createOscillator();
      const lfo = offline.createOscillator();
      const depth = offline.createGain();
      const gain = offline.createGain();

      osc.setPeriodicWave(this.waveForContext(offline, asset.wave, waveCache));
      lfo.type = shape === "sawtooth_up" || shape === "sawtooth_down" ? "sawtooth" : shape;
      const falling = shape === "sawtooth_down";

      osc.frequency.setValueAtTime((loHz + hiHz) / 2, 0);
      depth.gain.setValueAtTime(((hiHz - loHz) / 2) * (falling ? -1 : 1), 0);
      lfo.frequency.setValueAtTime(rateHz, 0);
      gain.gain.setValueAtTime(level, 0);

      lfo.connect(depth);
      depth.connect(osc.frequency);
      osc.connect(gain);
      gain.connect(master);
      osc.start(0);
      lfo.start(0);
      osc.stop(totalSec);
      lfo.stop(totalSec);
      return offline.startRendering();
    }

    const pattern = asset.pattern!;
    const fpsBasis = asset.timing?.fpsBasis ?? SIM_FPS;
    const rawPeriodSec =
      pattern.periodSec ?? (pattern.framesPerCycle ? pattern.framesPerCycle / fpsBasis : periodSec);
    const timeScale = rawPeriodSec > 0 ? periodSec / rawPeriodSec : 1;

    for (let c = 0; c < loopCycles; c++) {
      this.scheduleTracksOnContext(
        offline,
        master,
        waveCache,
        pattern.tracks,
        0,
        c * periodSec,
        timeScale,
        options.level ?? 1,
        fpsBasis,
      );
    }
    return offline.startRendering();
  }
}

export type PlaybackStatus = "idle" | "playing" | "paused";

export interface ActivePlaybackState {
  itemKey: string;
  assetId: string;
  mode: "raw" | "synth";
  status: PlaybackStatus;
  loop: boolean;
  elapsedSec: number;
  durationSec: number;
}

/**
 * Dedicated pausable/resumable Web Audio player for DSP Workbench playback.
 * Uses a dedicated AudioContext whose `suspend()` / `resume()` freezes and resumes the
 * exact oscillator/LFO/buffer phase without discarding playback progress.
 */
export class SharedSoundPlayer {
  private ctx: AudioContext | null = null;
  private stopCurrentNodes: (() => void) | null = null;
  private startCtxTime = 0;
  private durationSec = 0;
  private loop = false;
  private status: PlaybackStatus = "idle";
  private itemKey = "";
  private assetId = "";
  private mode: "raw" | "synth" = "synth";
  private rawBufferSource: AudioBufferSourceNode | null = null;
  private onEndedCb?: () => void;

  constructor(private readonly engine: SoundEngine) {}

  private ensureContext(): AudioContext {
    if (!this.ctx || this.ctx.state === "closed") {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtxCtor();
    }
    return this.ctx;
  }

  public async playAsset(
    asset: SoundAsset,
    opts: {
      itemKey: string;
      loop: boolean;
      targetFps?: number;
      onEnded?: () => void;
    },
  ): Promise<void> {
    this.stop();
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") await ctx.resume();

    this.engine.registerWaves(asset.customWaves);
    this.engine.registerHarmonicWaves(asset.harmonicWaves);
    this.itemKey = opts.itemKey;
    this.assetId = asset.id;
    this.mode = "synth";
    this.loop = opts.loop;
    this.status = "playing";
    this.onEndedCb = opts.onEnded;

    if (asset.kind === "sequence") {
      const timeScale = resolveSequenceTimeScale(asset, { targetFps: opts.targetFps });
      const rendered = await this.engine.renderAssetOffline(asset, {
        sampleRate: ctx.sampleRate,
        targetFps: opts.targetFps,
      });
      if (this.itemKey !== opts.itemKey || this.status !== "playing") return;

      const src = ctx.createBufferSource();
      src.buffer = rendered;
      src.loop = opts.loop;
      const gain = ctx.createGain();
      gain.gain.value = 1.0;
      src.connect(gain);
      gain.connect(ctx.destination);

      this.durationSec = Math.max(0.02, asset.durationSec * timeScale);
      this.startCtxTime = ctx.currentTime;
      this.rawBufferSource = src;

      src.onended = () => {
        if (this.rawBufferSource === src && !this.loop && this.status === "playing") {
          this.stop();
          this.onEndedCb?.();
        }
      };

      src.start(ctx.currentTime);
      this.stopCurrentNodes = () => {
        try {
          src.stop();
          src.disconnect();
          gain.disconnect();
        } catch {
          // ignore
        }
        this.rawBufferSource = null;
      };
      return;
    }

    // Loop asset (LFO or pattern)
    const { rateHz, periodSec } = resolveLoopTiming(asset, { targetFps: opts.targetFps });
    this.durationSec = periodSec;
    this.startCtxTime = ctx.currentTime;

    if (asset.loopMode === "lfo" && asset.lfo) {
      const { shape, loHz, hiHz } = asset.lfo;
      const waveCache = new Map<string, PeriodicWave>();
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const lfo = ctx.createOscillator();
      const depth = ctx.createGain();
      const gain = ctx.createGain();

      osc.setPeriodicWave(this.engine.waveForContext(ctx, asset.wave, waveCache));
      lfo.type = shape === "sawtooth_up" || shape === "sawtooth_down" ? "sawtooth" : shape;
      const falling = shape === "sawtooth_down";

      osc.frequency.setValueAtTime((loHz + hiHz) / 2, now);
      depth.gain.setValueAtTime(((hiHz - loHz) / 2) * (falling ? -1 : 1), now);
      lfo.frequency.setValueAtTime(rateHz, now);
      gain.gain.setValueAtTime(Math.max(0, Math.min(1, asset.level)), now);

      lfo.connect(depth);
      depth.connect(osc.frequency);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      lfo.start(now);

      const oneShotWatcher = window.setInterval(() => {
        if (
          !this.loop &&
          this.status === "playing" &&
          ctx.currentTime - this.startCtxTime >= periodSec
        ) {
          this.stop();
          this.onEndedCb?.();
        }
      }, 25);

      this.stopCurrentNodes = () => {
        window.clearInterval(oneShotWatcher);
        for (const node of [osc, lfo]) {
          try {
            node.stop();
            node.disconnect();
          } catch {
            // ignore
          }
        }
        for (const node of [depth, gain]) {
          try {
            node.disconnect();
          } catch {
            // ignore
          }
        }
      };
      return;
    }

    // Pattern loop rendered cleanly per cycle for gapless loop + pause/resume
    const rendered = await this.engine.renderAssetOffline(asset, {
      sampleRate: ctx.sampleRate,
      targetFps: opts.targetFps,
      loopCycles: 1,
    });
    if (this.itemKey !== opts.itemKey || this.status !== "playing") return;

    const src = ctx.createBufferSource();
    src.buffer = rendered;
    src.loop = opts.loop;
    src.connect(ctx.destination);
    this.rawBufferSource = src;
    src.onended = () => {
      if (this.rawBufferSource === src && !this.loop && this.status === "playing") {
        this.stop();
        this.onEndedCb?.();
      }
    };
    src.start(ctx.currentTime);
    this.stopCurrentNodes = () => {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore
      }
      this.rawBufferSource = null;
    };
  }

  public async playRawPcm(
    samples: Float32Array,
    sampleRate: number,
    opts: {
      itemKey: string;
      assetId: string;
      loop: boolean;
      eqBand?: { loHz: number; hiHz: number; gainDb?: number } | null;
      onEnded?: () => void;
    },
  ): Promise<void> {
    this.stop();
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") await ctx.resume();

    this.itemKey = opts.itemKey;
    this.assetId = opts.assetId;
    this.mode = "raw";
    this.loop = opts.loop;
    this.status = "playing";
    this.onEndedCb = opts.onEnded;

    const buf = ctx.createBuffer(1, samples.length, sampleRate);
    buf.getChannelData(0).set(samples);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = opts.loop;

    const cleanupNodes: AudioNode[] = [src];
    if (opts.eqBand) {
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = Math.max(20, opts.eqBand.loHz);
      hp.Q.value = 1.2;

      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = Math.min(
        sampleRate * 0.45,
        Math.max(hp.frequency.value + 30, opts.eqBand.hiHz),
      );
      lp.Q.value = 1.2;

      const gain = ctx.createGain();
      gain.gain.value = Math.pow(10, (opts.eqBand.gainDb ?? 0) / 20);

      src.connect(hp);
      hp.connect(lp);
      lp.connect(gain);
      gain.connect(ctx.destination);
      cleanupNodes.push(hp, lp, gain);
    } else {
      src.connect(ctx.destination);
    }

    this.durationSec = Math.max(0.02, samples.length / sampleRate);
    this.startCtxTime = ctx.currentTime;
    this.rawBufferSource = src;

    src.onended = () => {
      if (this.rawBufferSource === src && !this.loop && this.status === "playing") {
        this.stop();
        this.onEndedCb?.();
      }
    };
    src.start(ctx.currentTime);

    this.stopCurrentNodes = () => {
      try {
        src.stop();
      } catch {
        // ignore
      }
      for (const node of cleanupNodes) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
      this.rawBufferSource = null;
    };
  }

  public async renderFilteredRawPcm(
    samples: Float32Array,
    sampleRate: number,
    eqBand: { loHz: number; hiHz: number; gainDb?: number },
  ): Promise<Float32Array> {
    const offline = new OfflineAudioContext(1, Math.max(1, samples.length), sampleRate);
    const buf = offline.createBuffer(1, samples.length, sampleRate);
    buf.getChannelData(0).set(samples);
    const src = offline.createBufferSource();
    src.buffer = buf;

    const hp = offline.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = Math.max(20, eqBand.loHz);
    hp.Q.value = 1.2;

    const lp = offline.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = Math.min(
      sampleRate * 0.45,
      Math.max(hp.frequency.value + 30, eqBand.hiHz),
    );
    lp.Q.value = 1.2;

    const gain = offline.createGain();
    gain.gain.value = Math.pow(10, (eqBand.gainDb ?? 0) / 20);

    src.connect(hp);
    hp.connect(lp);
    lp.connect(gain);
    gain.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return new Float32Array(rendered.getChannelData(0));
  }

  public async pause(): Promise<void> {
    if (this.status !== "playing" || !this.ctx) return;
    await this.ctx.suspend();
    this.status = "paused";
  }

  public async resume(): Promise<void> {
    if (this.status !== "paused" || !this.ctx) return;
    await this.ctx.resume();
    this.status = "playing";
  }

  public setLoop(loop: boolean): void {
    this.loop = loop;
    if (this.rawBufferSource) {
      this.rawBufferSource.loop = loop;
    }
  }

  public stop(): void {
    if (this.stopCurrentNodes) {
      this.stopCurrentNodes();
      this.stopCurrentNodes = null;
    }
    this.status = "idle";
    this.itemKey = "";
    this.assetId = "";
    this.durationSec = 0;
  }

  public getState(): ActivePlaybackState | null {
    if (this.status === "idle" || !this.ctx) return null;
    const rawElapsed = Math.max(0, this.ctx.currentTime - this.startCtxTime);
    const elapsedSec =
      this.durationSec > 0
        ? this.loop
          ? rawElapsed % this.durationSec
          : Math.min(this.durationSec, rawElapsed)
        : 0;
    return {
      itemKey: this.itemKey,
      assetId: this.assetId,
      mode: this.mode,
      status: this.status,
      loop: this.loop,
      elapsedSec,
      durationSec: this.durationSec,
    };
  }
}

export const soundEngine = new SoundEngine();
export const sharedPlayer = new SharedSoundPlayer(soundEngine);
export default soundEngine;
