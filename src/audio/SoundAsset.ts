export const SIM_FPS = 60;
export const ARCADE_REFRESH_HZ = 60.60606;
export const GAME_START_FRAMES = 252;

/** Built-in 32-step wavetable names provided by SoundEngine. */
export type BuiltinWaveName = "soft" | "buzz" | "rasp" | "pulse";

/** Any built-in wavetable name or a custom wave key declared in `customWaves`. */
export type WaveRef = BuiltinWaveName | (string & {});

/** A 32-step (or custom-length) 4-bit wavetable with integer sample levels 0-15. */
export type WaveTable = readonly number[];

/** One linear-ramp frequency point: seconds from event start, frequency in Hz. */
export type SweepPoint = readonly [offsetSec: number, hz: number];

/** Piecewise-linear frequency curve fed into `SoundEngine.tone()`. */
export type SoundSweep = readonly SweepPoint[];

/** LFO shapes supported by `SoundEngine` continuous looping sirens/tones. */
export type LfoShape = "triangle" | "sawtooth_up" | "sawtooth_down" | "sine" | "square";

/**
 * Links a recorded or authored sound back to a simulation/display frame rate
 * (such as the arcade's 60.60606 Hz or the 60 Hz simulation base).
 */
export interface SoundTimingBasis {
  fpsBasis: number;
  durationFrames?: number;
  lockToFps?: boolean;
}

/** Complex harmonic partials [0..N] where index k corresponds to harmonic k (0 = DC). */
export interface HarmonicWaveSpec {
  real: readonly number[];
  imag: readonly number[];
}

export interface SoundAssetBase {
  version: 1;
  id: string;
  name: string;
  /** Optional custom 4-bit (0-15) wavetables referenced by tracks or loop carrier. */
  customWaves?: Record<string, WaveTable>;
  /** Optional full-precision Fourier partial waves (real/imag) eliminating 4-bit quantization loss. */
  harmonicWaves?: Record<string, HarmonicWaveSpec>;
  /** Frame-rate metadata captured or configured by the external analyzer. */
  timing?: SoundTimingBasis;
}

export interface SoundSequenceEvent {
  /** Delay from sequence start in seconds (may overlap other events/tracks). */
  delaySec?: number;
  /** Frame offset at `timing.fpsBasis`, used if `delaySec` is omitted. */
  delayFrames?: number;
  /** Piecewise-linear frequency points: [[offsetSec, hz], ...]. */
  sweep: SoundSweep;
  /** Optional piecewise-linear relative amplitude points: [[offsetSec, gainMultiplier 0..1], ...]. */
  envelope?: SoundSweep;
  /** Optional per-event gain override (0-1); falls back to track `level`. */
  level?: number;
  /** Optional per-event waveform override; falls back to track `wave`. */
  wave?: WaveRef;
  /** Optional click-free release ramp duration in seconds (default 0.01). */
  releaseSec?: number;
}

export interface SoundNoiseTrackConfig {
  centerHz?: number;
  q?: number;
}

export interface SoundSequenceTrack {
  id: string;
  name?: string;
  kind?: "tone" | "noise";
  wave: WaveRef;
  level: number;
  noise?: SoundNoiseTrackConfig;
  events: readonly SoundSequenceEvent[];
}

/**
 * Discrete, multi-sweep, or polyphonic overlapping sound cue (e.g. intro tune,
 * death sound, extra life dual-voice beeps, alternating chomp).
 */
export interface SoundSequenceAsset extends SoundAssetBase {
  kind: "sequence";
  durationSec: number;
  /** Whether the sound is intended to stretch/fit a caller-provided target duration. */
  scalable?: boolean;
  tracks: readonly SoundSequenceTrack[];
}

export interface SoundLfoConfig {
  shape: LfoShape;
  loHz: number;
  hiHz: number;
  /** LFO modulation cycles per second (Hz). Optional if `periodSec` or `framesPerCycle` is set. */
  rateHz?: number;
  /** Duration of one LFO cycle in seconds. Optional if `rateHz` or `framesPerCycle` is set. */
  periodSec?: number;
  /** Number of frames per cycle at `timing.fpsBasis` (e.g. 25 frames @ 60.60606 Hz). */
  framesPerCycle?: number;
}

export interface SoundPatternLoopConfig {
  periodSec?: number;
  framesPerCycle?: number;
  tracks: readonly SoundSequenceTrack[];
}

/**
 * Continuous looping sound: either an LFO-swept carrier (sirens) or a
 * repeating multi-track loop pattern synced to a period / frame count.
 */
export interface SoundLoopAsset extends SoundAssetBase {
  kind: "loop";
  wave: WaveRef;
  level: number;
  loopMode: "lfo" | "pattern";
  lfo?: SoundLfoConfig;
  pattern?: SoundPatternLoopConfig;
}

export type SoundAsset = SoundSequenceAsset | SoundLoopAsset;

export interface PlayAudioDataOptions {
  /** Override sequence total duration in seconds (stretches/compresses events & sweeps). */
  targetDurationSec?: number;
  /** Explicit playback speed multiplier (> 0). */
  playbackRate?: number;
  /** Active simulation FPS (e.g. `ARCADE_REFRESH_HZ` or `SIM_FPS`) for FPS-locked assets. */
  targetFps?: number;
  /** Gain multiplier applied to track/loop levels (default 1). */
  level?: number;
  /** Playback group tag used for stopping/replacing active instances (defaults to `asset.id`). */
  tag?: string;
  /** Stop any currently active playback sharing `tag` before starting (default `true`). */
  replaceTag?: boolean;
}

export interface AudioPlaybackHandle {
  readonly id: string;
  readonly kind: SoundAsset["kind"];
  readonly tag: string;
  readonly active: boolean;
  stop: () => void;
  finished: Promise<void>;
}

export interface SoundAssetValidationResult {
  valid: boolean;
  errors: string[];
}

export const DEFAULT_FPS_BASES = {
  sim: SIM_FPS,
  arcade: ARCADE_REFRESH_HZ,
} as const;

/**
 * Built-in 32-step, 4-bit wavetables (values 0-15) used by `SoundEngine`.
 */
export const BUILTIN_WAVES: Record<BuiltinWaveName, readonly number[]> = {
  soft: Array.from({ length: 32 }, (_, i) =>
    Math.round(7.5 + 7.5 * Math.sin((i / 32) * 2 * Math.PI)),
  ),
  buzz: Array.from({ length: 32 }, (_, i) =>
    i < 12 ? Math.round((i / 11) * 15) : Math.round(15 - ((i - 12) / 19) * 15),
  ),
  rasp: Array.from({ length: 32 }, (_, i) =>
    i < 4 ? 15 : i < 8 ? 3 : i < 20 ? Math.round(15 - ((i - 8) / 11) * 12) : i < 24 ? 12 : 0,
  ),
  pulse: Array.from({ length: 32 }, (_, i) => (i < 10 ? 15 : i < 14 ? 8 : 0)),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      errors.push(
        `${prefix}.${key} is not permitted by sound-asset.schema.json (additionalProperties: false).`,
      );
    }
  }
}

function validateTracks(tracks: unknown, prefix: string, errors: string[]): void {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    errors.push(`${prefix} must be a non-empty array.`);
    return;
  }
  tracks.forEach((track, ti) => {
    const tPath = `${prefix}[${ti}]`;
    if (!isRecord(track)) {
      errors.push(`${tPath} must be an object.`);
      return;
    }
    checkAllowedKeys(
      track,
      ["id", "name", "kind", "wave", "level", "noise", "events"],
      tPath,
      errors,
    );
    if (typeof track.id !== "string" || track.id.length === 0) {
      errors.push(`${tPath}.id must be a non-empty string.`);
    }
    if (track.name !== undefined && typeof track.name !== "string") {
      errors.push(`${tPath}.name must be a string.`);
    }
    if (track.kind !== undefined && track.kind !== "tone" && track.kind !== "noise") {
      errors.push(`${tPath}.kind must be 'tone' or 'noise'.`);
    }
    if (typeof track.wave !== "string" || track.wave.length === 0) {
      errors.push(`${tPath}.wave must be a non-empty string.`);
    }
    if (!isFiniteNonNegative(track.level) || track.level > 1) {
      errors.push(`${tPath}.level must be a finite number in [0, 1].`);
    }
    if (track.noise !== undefined) {
      if (!isRecord(track.noise)) {
        errors.push(`${tPath}.noise must be an object.`);
      } else {
        checkAllowedKeys(track.noise, ["centerHz", "q"], `${tPath}.noise`, errors);
        if (track.noise.centerHz !== undefined && !isFinitePositive(track.noise.centerHz)) {
          errors.push(`${tPath}.noise.centerHz must be > 0.`);
        }
        if (track.noise.q !== undefined && !isFinitePositive(track.noise.q)) {
          errors.push(`${tPath}.noise.q must be > 0.`);
        }
      }
    }
    if (!Array.isArray(track.events) || track.events.length === 0) {
      errors.push(`${tPath}.events must be a non-empty array.`);
      return;
    }
    track.events.forEach((evt, ei) => {
      const ePath = `${tPath}.events[${ei}]`;
      if (!isRecord(evt)) {
        errors.push(`${ePath} must be an object.`);
        return;
      }
      checkAllowedKeys(
        evt,
        ["delaySec", "delayFrames", "sweep", "envelope", "level", "wave", "releaseSec"],
        ePath,
        errors,
      );
      if (evt.delaySec !== undefined && !isFiniteNonNegative(evt.delaySec)) {
        errors.push(`${ePath}.delaySec must be >= 0.`);
      }
      if (evt.delayFrames !== undefined && !isFiniteNonNegative(evt.delayFrames)) {
        errors.push(`${ePath}.delayFrames must be >= 0.`);
      }
      if (evt.level !== undefined && (!isFiniteNonNegative(evt.level) || evt.level > 1)) {
        errors.push(`${ePath}.level must be a finite number in [0, 1].`);
      }
      if (evt.wave !== undefined && (typeof evt.wave !== "string" || evt.wave.length === 0)) {
        errors.push(`${ePath}.wave must be a non-empty string.`);
      }
      if (evt.releaseSec !== undefined && !isFiniteNonNegative(evt.releaseSec)) {
        errors.push(`${ePath}.releaseSec must be >= 0.`);
      }
      if (evt.envelope !== undefined) {
        if (!Array.isArray(evt.envelope) || evt.envelope.length === 0) {
          errors.push(`${ePath}.envelope must be a non-empty array of [offsetSec, gain] pairs.`);
        } else {
          evt.envelope.forEach((pt, pi) => {
            if (
              !Array.isArray(pt) ||
              pt.length !== 2 ||
              !isFiniteNonNegative(pt[0]) ||
              !isFiniteNonNegative(pt[1])
            ) {
              errors.push(`${ePath}.envelope[${pi}] must be [offsetSec >= 0, gain >= 0].`);
            }
          });
        }
      }
      if (!Array.isArray(evt.sweep) || evt.sweep.length === 0) {
        errors.push(`${ePath}.sweep must be a non-empty array of [offsetSec, hz] pairs.`);
        return;
      }
      evt.sweep.forEach((pt, pi) => {
        if (
          !Array.isArray(pt) ||
          pt.length !== 2 ||
          !isFiniteNonNegative(pt[0]) ||
          !isFinitePositive(pt[1])
        ) {
          errors.push(`${ePath}.sweep[${pi}] must be [offsetSec >= 0, hz > 0].`);
        }
      });
    });
  });
}

/** Validates an untrusted JSON object strictly against `docs/sound-asset.schema.json`. */
export function validateSoundAsset(raw: unknown): SoundAssetValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { valid: false, errors: ["SoundAsset must be a JSON object."] };
  }
  if (raw.version !== 1) errors.push("version must be 1.");
  if (typeof raw.id !== "string" || raw.id.length === 0) {
    errors.push("id must be a non-empty string.");
  }
  if (typeof raw.name !== "string" || raw.name.length === 0) {
    errors.push("name must be a non-empty string.");
  }

  if (raw.timing !== undefined) {
    if (!isRecord(raw.timing)) {
      errors.push("timing must be an object.");
    } else {
      checkAllowedKeys(raw.timing, ["fpsBasis", "durationFrames", "lockToFps"], "timing", errors);
      if (!isFinitePositive(raw.timing.fpsBasis)) {
        errors.push("timing.fpsBasis must be a positive finite number.");
      }
      if (
        raw.timing.durationFrames !== undefined &&
        !isFiniteNonNegative(raw.timing.durationFrames)
      ) {
        errors.push("timing.durationFrames must be >= 0.");
      }
      if (raw.timing.lockToFps !== undefined && typeof raw.timing.lockToFps !== "boolean") {
        errors.push("timing.lockToFps must be a boolean.");
      }
    }
  }

  if (raw.customWaves !== undefined) {
    if (!isRecord(raw.customWaves)) {
      errors.push("customWaves must be an object mapping wave names to step arrays.");
    } else {
      for (const [waveName, table] of Object.entries(raw.customWaves)) {
        if (
          !Array.isArray(table) ||
          table.length < 2 ||
          table.some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 15)
        ) {
          errors.push(`customWaves.${waveName} must be an array (>= 2) of numbers in [0, 15].`);
        }
      }
    }
  }

  if (raw.harmonicWaves !== undefined) {
    if (!isRecord(raw.harmonicWaves)) {
      errors.push("harmonicWaves must be an object mapping wave names to { real, imag } partials.");
    } else {
      for (const [waveName, spec] of Object.entries(raw.harmonicWaves)) {
        if (
          !isRecord(spec) ||
          !Array.isArray(spec.real) ||
          !Array.isArray(spec.imag) ||
          spec.real.length < 2 ||
          spec.real.length !== spec.imag.length ||
          spec.real.some((v) => typeof v !== "number" || !Number.isFinite(v)) ||
          spec.imag.some((v) => typeof v !== "number" || !Number.isFinite(v))
        ) {
          errors.push(
            `harmonicWaves.${waveName} must have matching finite numeric real[] and imag[] arrays (len >= 2).`,
          );
        }
      }
    }
  }

  if (raw.kind === "sequence") {
    checkAllowedKeys(
      raw,
      [
        "version",
        "id",
        "name",
        "kind",
        "durationSec",
        "scalable",
        "customWaves",
        "harmonicWaves",
        "timing",
        "tracks",
      ],
      "root",
      errors,
    );
    if (!isFinitePositive(raw.durationSec)) {
      errors.push("sequence.durationSec must be a positive finite number.");
    }
    if (raw.scalable !== undefined && typeof raw.scalable !== "boolean") {
      errors.push("sequence.scalable must be a boolean.");
    }
    validateTracks(raw.tracks, "tracks", errors);
  } else if (raw.kind === "loop") {
    checkAllowedKeys(
      raw,
      [
        "version",
        "id",
        "name",
        "kind",
        "wave",
        "level",
        "loopMode",
        "customWaves",
        "harmonicWaves",
        "timing",
        "lfo",
        "pattern",
      ],
      "root",
      errors,
    );
    if (typeof raw.wave !== "string" || raw.wave.length === 0) {
      errors.push("loop.wave must be a non-empty string.");
    }
    if (!isFiniteNonNegative(raw.level) || raw.level > 1) {
      errors.push("loop.level must be a finite number in [0, 1].");
    }
    if (raw.loopMode === "lfo") {
      if (raw.pattern !== undefined) {
        errors.push("loop.pattern must not be set when loopMode is 'lfo'.");
      }
      if (!isRecord(raw.lfo)) {
        errors.push("loop.lfo is required when loopMode is 'lfo'.");
      } else {
        checkAllowedKeys(
          raw.lfo,
          ["shape", "loHz", "hiHz", "rateHz", "periodSec", "framesPerCycle"],
          "loop.lfo",
          errors,
        );
        const validShapes = ["triangle", "sawtooth_up", "sawtooth_down", "sine", "square"];
        if (typeof raw.lfo.shape !== "string" || !validShapes.includes(raw.lfo.shape)) {
          errors.push(`loop.lfo.shape must be one of: ${validShapes.join(", ")}.`);
        }
        if (!isFinitePositive(raw.lfo.loHz) || !isFinitePositive(raw.lfo.hiHz)) {
          errors.push("loop.lfo.loHz and hiHz must be positive finite numbers.");
        }
        if (raw.lfo.rateHz !== undefined && !isFinitePositive(raw.lfo.rateHz)) {
          errors.push("loop.lfo.rateHz must be > 0.");
        }
        if (raw.lfo.periodSec !== undefined && !isFinitePositive(raw.lfo.periodSec)) {
          errors.push("loop.lfo.periodSec must be > 0.");
        }
        if (raw.lfo.framesPerCycle !== undefined && !isFinitePositive(raw.lfo.framesPerCycle)) {
          errors.push("loop.lfo.framesPerCycle must be > 0.");
        }
        const hasTiming =
          isFinitePositive(raw.lfo.rateHz) ||
          isFinitePositive(raw.lfo.periodSec) ||
          isFinitePositive(raw.lfo.framesPerCycle);
        if (!hasTiming) {
          errors.push("loop.lfo requires at least one of rateHz, periodSec, or framesPerCycle.");
        }
      }
    } else if (raw.loopMode === "pattern") {
      if (raw.lfo !== undefined) {
        errors.push("loop.lfo must not be set when loopMode is 'pattern'.");
      }
      if (!isRecord(raw.pattern)) {
        errors.push("loop.pattern is required when loopMode is 'pattern'.");
      } else {
        checkAllowedKeys(
          raw.pattern,
          ["periodSec", "framesPerCycle", "tracks"],
          "loop.pattern",
          errors,
        );
        if (raw.pattern.periodSec !== undefined && !isFinitePositive(raw.pattern.periodSec)) {
          errors.push("loop.pattern.periodSec must be > 0.");
        }
        if (
          raw.pattern.framesPerCycle !== undefined &&
          !isFinitePositive(raw.pattern.framesPerCycle)
        ) {
          errors.push("loop.pattern.framesPerCycle must be > 0.");
        }
        const hasPeriod =
          isFinitePositive(raw.pattern.periodSec) || isFinitePositive(raw.pattern.framesPerCycle);
        if (!hasPeriod) {
          errors.push("loop.pattern requires positive periodSec or framesPerCycle.");
        }
        validateTracks(raw.pattern.tracks, "pattern.tracks", errors);
      }
    } else {
      errors.push("loop.loopMode must be 'lfo' or 'pattern'.");
    }
  } else {
    errors.push("kind must be 'sequence' or 'loop'.");
  }

  return { valid: errors.length === 0, errors };
}

export function isSoundAsset(raw: unknown): raw is SoundAsset {
  return validateSoundAsset(raw).valid;
}

export function parseSoundAsset(input: unknown): SoundAsset {
  const parsed: unknown = typeof input === "string" ? JSON.parse(input) : input;
  const result = validateSoundAsset(parsed);
  if (!result.valid) {
    throw new Error(`Invalid SoundAsset: ${result.errors.join(" ")}`);
  }
  return parsed as SoundAsset;
}

export function resolveSequenceTimeScale(
  asset: SoundSequenceAsset,
  options: PlayAudioDataOptions = {},
): number {
  const playbackRate =
    options.playbackRate !== undefined &&
    Number.isFinite(options.playbackRate) &&
    options.playbackRate > 0
      ? options.playbackRate
      : 1;

  if (
    options.targetDurationSec !== undefined &&
    Number.isFinite(options.targetDurationSec) &&
    options.targetDurationSec > 0 &&
    asset.durationSec > 0
  ) {
    return options.targetDurationSec / asset.durationSec / playbackRate;
  }

  let fpsScale = 1;
  if (
    options.targetFps !== undefined &&
    Number.isFinite(options.targetFps) &&
    options.targetFps > 0 &&
    asset.timing &&
    asset.timing.fpsBasis > 0 &&
    (asset.timing.lockToFps ?? true)
  ) {
    fpsScale = asset.timing.fpsBasis / options.targetFps;
  }

  return fpsScale / playbackRate;
}

export function resolveLoopTiming(
  asset: SoundLoopAsset,
  options: PlayAudioDataOptions = {},
): { rateHz: number; periodSec: number } {
  const playbackRate =
    options.playbackRate !== undefined &&
    Number.isFinite(options.playbackRate) &&
    options.playbackRate > 0
      ? options.playbackRate
      : 1;

  let fpsMultiplier = 1;
  if (
    options.targetFps !== undefined &&
    Number.isFinite(options.targetFps) &&
    options.targetFps > 0 &&
    asset.timing &&
    asset.timing.fpsBasis > 0 &&
    (asset.timing.lockToFps ?? true)
  ) {
    fpsMultiplier = options.targetFps / asset.timing.fpsBasis;
  }

  const speedScale = playbackRate * fpsMultiplier;
  const fpsBasis = asset.timing?.fpsBasis;

  let basePeriodSec = 1;
  if (asset.loopMode === "lfo" && asset.lfo) {
    if (asset.lfo.rateHz && asset.lfo.rateHz > 0) {
      basePeriodSec = 1 / asset.lfo.rateHz;
    } else if (asset.lfo.periodSec && asset.lfo.periodSec > 0) {
      basePeriodSec = asset.lfo.periodSec;
    } else if (asset.lfo.framesPerCycle && asset.lfo.framesPerCycle > 0 && fpsBasis) {
      basePeriodSec = asset.lfo.framesPerCycle / fpsBasis;
    }
  } else if (asset.loopMode === "pattern" && asset.pattern) {
    if (asset.pattern.periodSec && asset.pattern.periodSec > 0) {
      basePeriodSec = asset.pattern.periodSec;
    } else if (asset.pattern.framesPerCycle && asset.pattern.framesPerCycle > 0 && fpsBasis) {
      basePeriodSec = asset.pattern.framesPerCycle / fpsBasis;
    }
  }

  const periodSec = basePeriodSec / speedScale;
  return {
    periodSec,
    rateHz: 1 / periodSec,
  };
}

export function resolveEventDelaySec(
  event: SoundSequenceEvent,
  fpsBasis: number = SIM_FPS,
): number {
  if (event.delaySec !== undefined) return event.delaySec;
  if (event.delayFrames !== undefined && fpsBasis > 0) {
    return event.delayFrames / fpsBasis;
  }
  return 0;
}

export class SoundAssetModel {
  public readonly data: SoundAsset;

  constructor(input: string | SoundAsset) {
    this.data = parseSoundAsset(input);
  }

  public get id(): string {
    return this.data.id;
  }

  public get kind(): SoundAsset["kind"] {
    return this.data.kind;
  }

  public toJSON(): SoundAsset {
    return this.data;
  }

  public stringify(pretty = true): string {
    return JSON.stringify(this.data, null, pretty ? 2 : undefined);
  }

  public effectiveTiming(options: PlayAudioDataOptions = {}): {
    durationSec?: number;
    rateHz?: number;
    periodSec?: number;
  } {
    if (this.data.kind === "sequence") {
      const scale = resolveSequenceTimeScale(this.data, options);
      return { durationSec: this.data.durationSec * scale };
    }
    return resolveLoopTiming(this.data, options);
  }
}

/** Computes the 64-harmonic staircase Fourier coefficients for a 32-step 4-bit wavetable. */
export function computeWaveFourierSeries(
  table: WaveTable,
  harmonics = 64,
): {
  real: Float32Array;
  imag: Float32Array;
} {
  const n = table.length;
  const real = new Float32Array(harmonics + 1);
  const imag = new Float32Array(harmonics + 1);
  for (let k = 1; k <= harmonics; k++) {
    const w = 2 * Math.PI * k;
    for (let i = 0; i < n; i++) {
      const v = (table[i] - 7.5) / 7.5;
      const t0 = i / n;
      const t1 = (i + 1) / n;
      real[k] += (2 * v * (Math.sin(w * t1) - Math.sin(w * t0))) / w;
      imag[k] += (2 * v * (Math.cos(w * t0) - Math.cos(w * t1))) / w;
    }
  }
  return { real, imag };
}

/**
 * Computes the unit RMS of a Web Audio `PeriodicWave` after Web Audio's default peak=1 normalization.
 */
export function computePeriodicWaveUnitRms(
  real: readonly number[] | Float32Array,
  imag: readonly number[] | Float32Array,
): number {
  const n = Math.min(real.length, imag.length);
  const len = 512;
  const cycle = new Float32Array(len);
  let maxAbs = 0;
  for (let i = 0; i < len; i++) {
    const ph = (i / len) * 2 * Math.PI;
    let v = 0;
    for (let k = 1; k < n; k++) {
      v += real[k] * Math.cos(k * ph) + imag[k] * Math.sin(k * ph);
    }
    cycle[i] = v;
    if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
  }
  if (maxAbs <= 1e-9) return 0.707;
  let sumSq = 0;
  const norm = 1 / maxAbs;
  for (let i = 0; i < len; i++) {
    const s = cycle[i] * norm;
    sumSq += s * s;
  }
  return Math.max(0.15, Math.sqrt(sumSq / len));
}
