import {
  BUILTIN_WAVES,
  type BuiltinWaveName,
  type HarmonicWaveSpec,
  type LfoShape,
  type SoundAsset,
  type SoundLoopAsset,
  type SoundSequenceAsset,
  type SoundSequenceEvent,
  type SoundSequenceTrack,
  type SweepPoint,
  type WaveRef,
  computePeriodicWaveUnitRms,
  computeWaveFourierSeries,
} from "../audio/SoundAsset";
import {
  computeCenteredComplexSpectrum,
  computeMagnitudeSpectrum,
  computeMagnitudeSpectrumInto,
  fftInPlace,
  hannWindow,
  ifftInPlace,
  parabolicBinInterpolate,
  spectralFlatness,
} from "./fft";
import { hpssSeparate, repetSeparate } from "./separation";

export interface SegmentationOptions {
  /** Minimum RMS threshold in dBFS below which audio is considered silence (default -44 dBFS). */
  silenceThresholdDbfs: number;
  /** Minimum continuous silence gap in ms before splitting segments (default 85 ms). */
  minSilenceGapMs: number;
  /** Minimum segment duration in ms to retain (default 45 ms). */
  minSegmentMs: number;
  /** Automatically adapt gate threshold above ambient noise floor (default true). */
  adaptiveGate: boolean;
}

export interface TimingConfig {
  mode: "variable" | "fixed";
  fpsBasis: number;
  snapToFrame: boolean;
}

export interface WavetableMatchResult {
  bestWave: BuiltinWaveName;
  similarities: Record<BuiltinWaveName, number>;
  extractedTable32: number[];
  extractedHarmonicSpec?: HarmonicWaveSpec;
  capturedHarmonics16: number[];
  useCustomWave: boolean;
  customWaveThreshold: number;
}

export interface NoiseSpan {
  startSec: number;
  endSec: number;
  flatness: number;
  centerHz?: number;
}

export interface PitchFrame {
  timeSec: number;
  rms: number;
  fastRms: number;
  flatness: number;
  isNoise: boolean;
  f0s: Array<{ hz: number; strength: number }>;
}

export interface QuantizationMetrics {
  fpsBasis: number;
  lockToFps: boolean;
  snapToFrame: boolean;
  framesCount: number;
  snappedSec: number;
  rawSec: number;
  residualMs: number;
  residualPercent: number;
}

export type SegmentOrigin = "recording" | "wav_import" | "json_import";

export interface AnalyzedSegment {
  id: string;
  label: string;
  origin: SegmentOrigin;
  exported: boolean;
  defaultLoop: boolean;
  samples: Float32Array;
  sampleRate: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  silenceBeforeMs: number;
  peakDbfs: number;
  rmsDbfs: number;
  isBroadbandNoise: boolean;
  noiseRatio: number;
  meanFlatness: number;
  noiseSpans: NoiseSpan[];
  pitchFrames: PitchFrame[];
  wavetable: WavetableMatchResult;
  detectedClassification: "lfo_loop" | "pattern_loop" | "sequence" | "noise";
  lfoDiagnostics?: {
    periodSec: number;
    rateHz: number;
    loHz: number;
    hiHz: number;
    shape: LfoShape;
    autocorrPeak: number;
  };
  quantization: QuantizationMetrics;
  asset: SoundAsset;
}

const DEFAULT_SEG_OPTS: SegmentationOptions = {
  silenceThresholdDbfs: -44,
  minSilenceGapMs: 85,
  minSegmentMs: 45,
  adaptiveGate: true,
};

export function getCustomWaveKey(segmentId: string): string {
  const clean = segmentId.replace(/^captured-sound-/, "").replace(/[^a-zA-Z0-9-]+/g, "");
  return `captured-wave-${clean || "1"}`;
}

function amplitudeToDbfs(amp: number): number {
  if (amp <= 1e-7) return -140;
  return 20 * Math.log10(amp);
}

/**
 * Splits a continuous mono capture into discrete audio segments while tracking
 * sample-accurate silence gaps between sounds, adapting to ambient noise floors.
 */
export function segmentAudioBuffer(
  samples: Float32Array,
  sampleRate: number,
  options: Partial<SegmentationOptions> = {},
): Array<{
  samples: Float32Array;
  startSec: number;
  endSec: number;
  silenceBeforeMs: number;
}> {
  const opts = { ...DEFAULT_SEG_OPTS, ...options };
  const frameLen = Math.max(128, Math.round(sampleRate * 0.01)); // 10ms energy frames
  const explicitThreshAmp = Math.pow(10, opts.silenceThresholdDbfs / 20);
  const minSilenceFrames = Math.max(1, Math.round(opts.minSilenceGapMs / 10));
  const minSegFrames = Math.max(1, Math.round(opts.minSegmentMs / 10));

  const frameCount = Math.floor(samples.length / frameLen);
  if (frameCount === 0) {
    return samples.length > 0
      ? [{ samples, startSec: 0, endSec: samples.length / sampleRate, silenceBeforeMs: 0 }]
      : [];
  }

  const frameRms = new Float32Array(frameCount);
  const framePeak = new Float32Array(frameCount);
  let globalPeak = 0;

  for (let f = 0; f < frameCount; f++) {
    const start = f * frameLen;
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < frameLen; i++) {
      const s = samples[start + i];
      sumSq += s * s;
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
    }
    frameRms[f] = Math.sqrt(sumSq / frameLen);
    framePeak[f] = peak;
    if (peak > globalPeak) globalPeak = peak;
  }

  let effectiveThreshAmp = explicitThreshAmp;
  if (opts.adaptiveGate && frameCount >= 20 && globalPeak > 1e-4) {
    const sortedRms = Array.from(frameRms).sort((a, b) => a - b);
    const floorAmp = sortedRms[Math.floor(sortedRms.length * 0.12)] ?? 0;
    const relativeGate = Math.min(globalPeak * 0.14, Math.max(floorAmp * 2.6, globalPeak * 0.038));
    effectiveThreshAmp = Math.max(explicitThreshAmp, relativeGate);
  }

  const active = new Uint8Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    active[f] =
      frameRms[f] >= effectiveThreshAmp || framePeak[f] >= effectiveThreshAmp * 2.6 ? 1 : 0;
  }

  // Bridge short silence gaps < minSilenceFrames
  let i = 0;
  while (i < frameCount) {
    if (active[i] === 0) {
      let j = i;
      while (j < frameCount && active[j] === 0) j++;
      if (i > 0 && j < frameCount && j - i < minSilenceFrames) {
        for (let k = i; k < j; k++) active[k] = 1;
      }
      i = j;
    } else {
      i++;
    }
  }

  const segments: Array<{
    samples: Float32Array;
    startSec: number;
    endSec: number;
    silenceBeforeMs: number;
  }> = [];

  let prevEndSample = 0;
  let f = 0;
  while (f < frameCount) {
    if (active[f] === 1) {
      let endF = f;
      while (endF < frameCount && active[endF] === 1) endF++;
      if (endF - f >= minSegFrames) {
        const pad = Math.round(sampleRate * 0.008);
        const startSample = Math.max(0, f * frameLen - pad);
        const endSample = Math.min(samples.length, endF * frameLen + pad);
        const silenceBeforeMs = Math.max(0, ((startSample - prevEndSample) / sampleRate) * 1000);
        segments.push({
          samples: samples.slice(startSample, endSample),
          startSec: startSample / sampleRate,
          endSec: endSample / sampleRate,
          silenceBeforeMs,
        });
        prevEndSample = endSample;
      }
      f = endF;
    } else {
      f++;
    }
  }

  if (segments.length === 0 && globalPeak > 1e-4) {
    segments.push({
      samples: samples.slice(),
      startSec: 0,
      endSec: samples.length / sampleRate,
      silenceBeforeMs: 0,
    });
  }

  return segments;
}

interface YinBuffers {
  re: Float32Array;
  im: Float32Array;
  cRe: Float32Array;
  cIm: Float32Array;
  diff: Float32Array;
  cmndf: Float32Array;
}

/** Reusable YIN work buffers keyed by FFT size, so long recordings avoid GC stalls. */
type YinScratch = Map<number, YinBuffers>;

function createYinScratch(): YinScratch {
  return new Map();
}

function getYinBuffers(fftN: number, scratch?: YinScratch): YinBuffers {
  let bufs = scratch?.get(fftN);
  if (!bufs) {
    bufs = {
      re: new Float32Array(fftN),
      im: new Float32Array(fftN),
      cRe: new Float32Array(fftN),
      cIm: new Float32Array(fftN),
      diff: new Float32Array((fftN >> 1) + 2),
      cmndf: new Float32Array((fftN >> 1) + 2),
    };
    scratch?.set(fftN, bufs);
  }
  return bufs;
}

/**
 * Exact O(N log N) FFT-accelerated YIN Cumulative Mean Normalized Difference Function (CMNDF) pitch detector.
 * Lags are limited to half the frame, so the lowest detectable pitch is about
 * `2 * sampleRate / frame.length` regardless of `minHz`.
 */
function detectYinPitch(
  frame: Float32Array,
  sampleRate: number,
  minHz = 65,
  maxHz = 3800,
  scratch?: YinScratch,
): { hz: number; clarity: number } | null {
  const frameLen = frame.length;
  const halfLen = frameLen >> 1;
  const minTau = Math.max(4, Math.floor(sampleRate / maxHz));
  const maxTau = Math.min(halfLen - 2, Math.ceil(sampleRate / minHz));
  if (maxTau <= minTau + 2) return null;

  let fftN = 1024;
  while (fftN <= frameLen + maxTau) fftN <<= 1;
  const { re, im, cRe, cIm, diff, cmndf } = getYinBuffers(fftN, scratch);

  re.fill(0);
  im.fill(0);
  for (let i = 0; i < halfLen; i++) {
    const s = frame[i];
    re[i] = s;
    im[i] = s;
  }
  for (let i = halfLen; i < frameLen; i++) {
    im[i] = frame[i];
  }

  fftInPlace(re, im);

  const halfFft = fftN >> 1;
  cRe[0] = re[0] * im[0];
  cIm[0] = 0;
  cRe[halfFft] = re[halfFft] * im[halfFft];
  cIm[halfFft] = 0;

  for (let k = 1; k < halfFft; k++) {
    const j = fftN - k;
    const zr = re[k];
    const zi = im[k];
    const wr = re[j];
    const wi = im[j];
    const ar = 0.5 * (zr + wr);
    const ai = 0.5 * (zi - wi);
    const br = 0.5 * (zi + wi);
    const bi = 0.5 * (wr - zr);
    const cr = ar * br + ai * bi;
    const ci = ar * bi - ai * br;
    cRe[k] = cr;
    cIm[k] = ci;
    cRe[j] = cr;
    cIm[j] = -ci;
  }

  ifftInPlace(cRe, cIm);

  let e0 = 0;
  for (let i = 0; i < halfLen; i++) {
    const s = frame[i];
    e0 += s * s;
  }
  let eTau = e0;
  for (let tau = 1; tau <= maxTau; tau++) {
    const outS = frame[tau - 1];
    const inS = frame[tau - 1 + halfLen];
    eTau += inS * inS - outS * outS;
    const d = e0 + eTau - 2 * cRe[tau];
    diff[tau] = d > 0 ? d : 0;
  }

  cmndf[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxTau; tau++) {
    runningSum += diff[tau];
    cmndf[tau] = runningSum > 1e-12 ? (diff[tau] * tau) / runningSum : 1;
  }

  let tauEstimate = -1;
  for (let tau = minTau; tau < maxTau; tau++) {
    if (cmndf[tau] < 0.22) {
      while (tau + 1 < maxTau && cmndf[tau + 1] < cmndf[tau]) {
        tau++;
      }
      tauEstimate = tau;
      break;
    }
  }

  if (tauEstimate < 0) {
    let bestVal = 1;
    for (let tau = minTau; tau < maxTau; tau++) {
      if (cmndf[tau] < bestVal && cmndf[tau] <= cmndf[tau - 1] && cmndf[tau] <= cmndf[tau + 1]) {
        bestVal = cmndf[tau];
        tauEstimate = tau;
      }
    }
    if (tauEstimate < 0 || bestVal > 0.36) return null;
  }

  let betterTau = tauEstimate;
  if (tauEstimate > 1 && tauEstimate < maxTau) {
    const s0 = cmndf[tauEstimate - 1];
    const s1 = cmndf[tauEstimate];
    const s2 = cmndf[tauEstimate + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-12) {
      betterTau = tauEstimate + Math.max(-0.5, Math.min(0.5, (s2 - s0) / denom));
    }
  }

  const hz = sampleRate / Math.max(1, betterTau);
  const clarity = Math.max(0, Math.min(1, 1 - cmndf[tauEstimate]));
  return hz >= minHz && hz <= maxHz ? { hz, clarity } : null;
}

function peakNearHz(
  mag: Float32Array,
  targetHz: number,
  freqPerBin: number,
  radiusBins = 3,
): { hz: number; mag: number; bin: number } {
  const center = Math.round(targetHz / freqPerBin);
  let bestBin = Math.max(1, Math.min(mag.length - 1, center));
  let bestMag = 0;
  for (
    let b = Math.max(1, center - radiusBins);
    b <= Math.min(mag.length - 1, center + radiusBins);
    b++
  ) {
    if (mag[b] > bestMag) {
      bestMag = mag[b];
      bestBin = b;
    }
  }
  const interpBin = parabolicBinInterpolate(mag, bestBin);
  return { hz: interpBin * freqPerBin, mag: bestMag, bin: bestBin };
}

/** RMS of consecutive `blockSize`-sample blocks. */
function blockRmsEnvelope(samples: Float32Array, blockSize: number): Float32Array {
  const env = new Float32Array(Math.ceil(samples.length / blockSize));
  for (let k = 0; k < env.length; k++) {
    const begin = k * blockSize;
    const end = Math.min(samples.length, begin + blockSize);
    let sq = 0;
    for (let i = begin; i < end; i++) sq += samples[i] * samples[i];
    env[k] = Math.sqrt(sq / Math.max(1, end - begin));
  }
  return env;
}

/** Envelope block length (2 ms) used to find the gaps between notes. */
function envelopeBlockSize(sampleRate: number): number {
  return Math.max(32, Math.round(sampleRate * 0.002));
}

/**
 * Notes are separated by 8 ms or more below a tenth of their level. Beating chord voices
 * dip lower than that too, but only for a millisecond or two.
 */
const NOTE_GAP_SEC = 0.008;
const NOTE_GAP_LEVEL = 0.1;

/**
 * Multi-f0 YIN + zero-padded STFT pitch extractor:
 * uses crisp 16ms Hann windows zero-padded to 4096 bins at 4.0ms hops (plus 8ms fast RMS),
 * corrects H2 > H1 subharmonic octaves cleanly, and recovers quiet upper-octave voices.
 */
function extractPitchFrames(
  samples: Float32Array,
  sampleRate: number,
): {
  frames: PitchFrame[];
  noiseSpans: NoiseSpan[];
  noiseRatio: number;
  meanFlatness: number;
  hopSec: number;
} {
  const durSec = samples.length / Math.max(1, sampleRate);
  const winSize = sampleRate >= 40000 ? 768 : 512; // 16 ms window for sharp sweeps
  const lowWinSize = sampleRate >= 40000 ? 2048 : 1024; // 42.7 ms window cleanly separates 67/101/135/202 Hz
  // YIN only searches lags up to half its window, so the fallback window must span
  // two periods of the 48 Hz floor (2048 samples at 48 kHz, ~43 ms).
  let yinLongWin = 1024;
  while (yinLongWin < (2 * sampleRate) / 48 + 4) yinLongWin <<= 1;
  const fastWinSize = Math.max(128, Math.round(sampleRate * 0.008)); // 8 ms RMS envelope window
  const fftSize = sampleRate >= 40000 ? 4096 : 2048;
  // Preserve 4.0ms crisp resolution up to 6s; adapt hop for long continuous gameplay buffers
  const targetHopSec = durSec > 20 ? 0.016 : durSec > 10 ? 0.01 : durSec > 6 ? 0.006 : 0.004;
  const hopSize = Math.max(128, Math.round(sampleRate * targetHopSec));
  const hopSec = hopSize / Math.max(1, sampleRate);
  const win = hannWindow(winSize);
  const lowWin = hannWindow(lowWinSize);
  // Chord window spans the whole FFT (85 ms at 48 kHz, no zero padding): its main lobe is
  // ±2 bins, narrow enough to keep a triad's voices 50 Hz apart in separate peaks.
  const chordWinSize = fftSize;
  // Below G3 a triad's voices sit only 20-35 Hz apart (E2 major is 82/104/123 Hz), which
  // the 85 ms window still blurs into one lobe. Low chords get a window twice as long
  // (171 ms at 48 kHz), again spanning its own FFT.
  const lowChordFftSize = fftSize * 2;
  const lowChordFreqPerBin = sampleRate / lowChordFftSize;
  // Lowest strong partial that sends a frame to the low chord window.
  const lowChordMaxHz = 260;
  // Shortest chord window worth searching: a 32 ms window still parts voices a major
  // third apart from A3 up, which a short stab cut off by gaps may leave.
  const minChordWinSize = Math.round(lowWinSize * 0.75);
  // The low chord window's halves are long enough to each hold a whole cycle of a fast
  // vibrato and so look alike, and so can its quarters, depending on the vibrato's phase.
  // Its 21 ms eighths cannot: some pair differs (cosine 0.04-0.05 for a 12 Hz, ±80 Hz
  // wobble), while a beating low triad's eighths all stay at 0.56 or more.
  const minLowChordPieceCos = 0.4;
  // With the eighths guarding against vibrato, the halves only need to roughly agree: a low
  // triad's beats are too slow to average out over 85 ms, so its halves differ by up to 0.9.
  const minLowChordHalfCos = 0.88;
  const freqPerBin = sampleRate / fftSize;
  const skirtBins = Math.max(8, Math.round((fftSize / winSize) * 1.9));

  const minBin = Math.max(2, Math.floor(48 / freqPerBin));
  const maxBin = Math.min((fftSize >> 1) - 1, Math.ceil(6500 / freqPerBin));
  const flatMaxBin = Math.min((fftSize >> 1) - 1, Math.ceil(8500 / freqPerBin));

  const frames: PitchFrame[] = [];
  const padLen = Math.max(lowChordFftSize, yinLongWin);
  const padHalf = padLen >> 1;
  const padded = new Float32Array(samples.length + padLen);
  padded.set(samples, padHalf);

  // Preallocate reusable FFT + YIN scratch buffers to avoid GC stalls on long recordings
  const yinScratch = createYinScratch();
  const reScratch = new Float32Array(fftSize);
  const imScratch = new Float32Array(fftSize);
  const mag = new Float32Array(fftSize >> 1);
  const lowMag = new Float32Array(fftSize >> 1);
  const chordMag = new Float32Array(fftSize >> 1);
  const lowChordMag = new Float32Array(lowChordFftSize >> 1);
  const lowChordRe = new Float32Array(lowChordFftSize);
  const lowChordIm = new Float32Array(lowChordFftSize);
  const halfMagA = new Float32Array(fftSize >> 1);
  const halfMagB = new Float32Array(fftSize >> 1);
  // The eighths only need to show a sweep, so a half-size FFT (2x zero padding) will do.
  const pieceFftSize = fftSize >> 1;
  const pieceRe = new Float32Array(pieceFftSize);
  const pieceIm = new Float32Array(pieceFftSize);
  const pieceMags = Array.from({ length: 8 }, () => new Float32Array(pieceFftSize >> 1));
  const pieceMinBin = Math.max(2, Math.floor((48 * pieceFftSize) / sampleRate));
  const pieceMaxBin = Math.min(
    (pieceFftSize >> 1) - 1,
    Math.ceil((6500 * pieceFftSize) / sampleRate),
  );
  const residualBuf = new Float32Array(lowChordFftSize >> 1);
  const hannCache = new Map<number, Float32Array>();
  const cachedHann = (len: number): Float32Array => {
    let w = hannCache.get(len);
    if (!w) hannCache.set(len, (w = hannWindow(len)));
    return w;
  };

  let noiseFrameCount = 0;
  let activeFrameCount = 0;
  let flatnessSum = 0;

  let peakSignalRms = 0;
  for (let i = 0; i < samples.length; i += 16) {
    const a = Math.abs(samples[i]);
    if (a > peakSignalRms) peakSignalRms = a;
  }
  const minActiveRms = Math.max(0.0035, peakSignalRms * 0.025);

  // 2 ms RMS envelope. Chord windows are kept inside the current note: a short, choppy
  // stab's 85 ms window would otherwise straddle the gaps and the stabs either side, and
  // its smeared spectrum failed the steadiness check, leaving YIN to beat between voices.
  const envBlock = envelopeBlockSize(sampleRate);
  const envRms = blockRmsEnvelope(samples, envBlock);
  const noteGapBlocks = Math.round((NOTE_GAP_SEC * sampleRate) / envBlock);
  /** Window of up to `targetLen` samples around `center` that stays inside its note. */
  const noteWindowAround = (center: number, targetLen: number): { start: number; len: number } => {
    const cb = Math.min(envRms.length - 1, Math.floor(center / envBlock));
    let level = 0;
    for (let k = Math.max(0, cb - 5); k <= Math.min(envRms.length - 1, cb + 5); k++) {
      if (envRms[k] > level) level = envRms[k];
    }
    const quiet = level * NOTE_GAP_LEVEL;
    const reach = Math.ceil(targetLen / envBlock);
    let loBlock = cb;
    let hiBlock = cb;
    let run = 0;
    for (let k = cb; k >= Math.max(0, cb - reach); k--) {
      if (envRms[k] >= quiet) {
        loBlock = k;
        run = 0;
      } else if (++run >= noteGapBlocks) break;
    }
    run = 0;
    for (let k = cb; k <= Math.min(envRms.length - 1, cb + reach); k++) {
      if (envRms[k] >= quiet) {
        hiBlock = k;
        run = 0;
      } else if (++run >= noteGapBlocks) break;
    }
    const lo = loBlock * envBlock;
    const hi = Math.min(samples.length, (hiBlock + 1) * envBlock);
    // Even lengths keep the two halves of the steadiness check equal.
    const len = Math.min(targetLen, hi - lo) & ~1;
    const start = Math.max(lo, Math.min(hi - len, center - (len >> 1)));
    return { start, len };
  };

  for (let center = 0; center < samples.length; center += hopSize) {
    const winStart = center + padHalf - (winSize >> 1);
    const slice = padded.subarray(winStart, winStart + winSize);
    const fastStart = center + padHalf - (fastWinSize >> 1);
    const fastSlice = padded.subarray(fastStart, fastStart + fastWinSize);

    let sumSq = 0;
    for (let i = 0; i < winSize; i++) sumSq += slice[i] * slice[i];
    const rms = Math.sqrt(sumSq / winSize);

    let fastSumSq = 0;
    for (let i = 0; i < fastWinSize; i++) fastSumSq += fastSlice[i] * fastSlice[i];
    const fastRms = Math.sqrt(fastSumSq / fastWinSize);

    const timeSec = center / sampleRate;

    if (rms < minActiveRms && fastRms < minActiveRms * 1.15) {
      frames.push({ timeSec, rms, fastRms, flatness: 0, isNoise: false, f0s: [] });
      continue;
    }

    activeFrameCount++;
    computeMagnitudeSpectrumInto(slice, win, fftSize, reScratch, imScratch, mag);
    let lowMagComputed = false;
    const getLowMag = (): Float32Array => {
      if (!lowMagComputed) {
        const lowStart = center + padHalf - (lowWinSize >> 1);
        const lowSlice = padded.subarray(lowStart, lowStart + lowWinSize);
        computeMagnitudeSpectrumInto(lowSlice, lowWin, fftSize, reScratch, imScratch, lowMag);
        lowMagComputed = true;
      }
      return lowMag;
    };
    // Fills `out` with the spectrum of a Hann window of up to `targetLen` samples kept
    // inside the current note, zero-padded to `n` samples, and returns the window, or null
    // when it is too short or unsteady. A long window smears a fast sweep into a fan of
    // false voices, so it is only trusted when its two halves show the same spectrum.
    const cosineSimilarityOver = (
      a: Float32Array,
      b: Float32Array,
      lo = minBin,
      hi = maxBin,
    ): number => {
      let dot = 0;
      let normA = 0;
      let normB = 0;
      for (let k = lo; k <= hi; k++) {
        dot += a[k] * b[k];
        normA += a[k] * a[k];
        normB += b[k] * b[k];
      }
      return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 1;
    };
    const steadyChordSpectrum = (
      targetLen: number,
      n: number,
      re: Float32Array,
      im: Float32Array,
      out: Float32Array,
      minHalfCos = 0.95,
    ): { start: number; len: number } | null => {
      const { start, len } = noteWindowAround(center, targetLen);
      if (len < minChordWinSize) return null;
      const half = len >> 1;
      const halfWin = cachedHann(half);
      for (const [offset, halfOut] of [
        [0, halfMagA],
        [half, halfMagB],
      ] as const) {
        const s = start + offset + padHalf;
        computeMagnitudeSpectrumInto(
          padded.subarray(s, s + half),
          halfWin,
          fftSize,
          reScratch,
          imScratch,
          halfOut,
        );
      }
      if (cosineSimilarityOver(halfMagA, halfMagB) < minHalfCos) return null;
      const s = start + padHalf;
      computeMagnitudeSpectrumInto(padded.subarray(s, s + len), cachedHann(len), n, re, im, out);
      return { start, len };
    };
    /** Whether all eight pieces of a window show the same spectrum (see minLowChordPieceCos). */
    const windowPiecesAgree = (start: number, len: number, minCos: number): boolean => {
      const pieces = pieceMags.length;
      const piece = Math.floor(len / pieces);
      const pieceWin = cachedHann(piece);
      for (let q = 0; q < pieces; q++) {
        const s = start + q * piece + padHalf;
        computeMagnitudeSpectrumInto(
          padded.subarray(s, s + piece),
          pieceWin,
          pieceFftSize,
          pieceRe,
          pieceIm,
          pieceMags[q],
        );
      }
      for (let a = 0; a < pieces; a++) {
        for (let b = a + 1; b < pieces; b++) {
          const c = cosineSimilarityOver(pieceMags[a], pieceMags[b], pieceMinBin, pieceMaxBin);
          if (c < minCos) return false;
        }
      }
      return true;
    };

    const flatness = spectralFlatness(mag, minBin, flatMaxBin);
    flatnessSum += flatness;

    let maxMag = 0;
    let totalMag = 0;
    let totalEnergy = 0;
    for (let b = minBin; b < flatMaxBin; b++) {
      const m = mag[b];
      if (m > maxMag) maxMag = m;
      totalMag += m;
      totalEnergy += m * m;
    }
    const meanMag = totalMag / Math.max(1, flatMaxBin - minBin);
    const crestFactor = meanMag > 1e-9 ? maxMag / meanMag : 1;

    // Verify true f0/2 sub-fundamental using crisp 42.7ms low-band spectrum when halfHz < 420 Hz
    const resolveSubharmonicRoot = (candidateHz: number): number => {
      if (candidateHz < 115) return candidateHz;
      const halfHz = candidateHz * 0.5;
      if (halfHz < 52) return candidateHz;
      const spec = halfHz < 420 ? getLowMag() : mag;
      const pHalf = peakNearHz(spec, halfHz, freqPerBin, 4);
      const pMain = peakNearHz(spec, candidateHz, freqPerBin, 4);
      const bH = pHalf.bin;
      const bM = pMain.bin;
      if (bH <= 3 || bH >= spec.length - 4 || bM <= bH + 2) return candidateHz;
      if (spec[bH] < spec[bH - 1] || spec[bH] < spec[bH + 1]) return candidateHz;
      // The ±4-bin search reaches ±47 Hz, so the peak found may be a neighbouring voice
      // rather than the sub-octave: G3 major's 196 Hz turned its 294 Hz fifth into "196".
      if (Math.abs(pHalf.hz - halfHz) > halfHz * 0.06) return candidateHz;

      let valleyMin = pHalf.mag;
      for (let b = bH + 1; b < bM; b++) {
        if (spec[b] < valleyMin) valleyMin = spec[b];
      }
      const pOneHalf = peakNearHz(spec, candidateHz * 1.5, freqPerBin, 5);
      let valley15 = pOneHalf.mag;
      for (let b = bM + 1; b < pOneHalf.bin; b++) {
        if (spec[b] < valley15) valley15 = spec[b];
      }
      const hasOddHarmonic = pOneHalf.mag >= pMain.mag * 0.19 && pOneHalf.mag >= valley15 * 1.35;
      if (!hasOddHarmonic) return candidateHz;

      const strongOdd = pOneHalf.mag >= pMain.mag * 0.34 && pOneHalf.mag >= valley15 * 1.45;
      const minHalfRatio = halfHz < 78 ? (strongOdd ? 0.17 : 0.28) : 0.14;
      if (pHalf.mag < pMain.mag * minHalfRatio || pHalf.mag < valleyMin * 1.45) {
        return candidateHz;
      }
      return pHalf.hz;
    };

    let yinCandidate = detectYinPitch(slice, sampleRate, 120, 4200, yinScratch);
    if (!yinCandidate || yinCandidate.clarity < 0.56 || yinCandidate.hz < 195) {
      const longStart = center + padHalf - (yinLongWin >> 1);
      const longSlice = padded.subarray(longStart, longStart + yinLongWin);
      const longYin = detectYinPitch(longSlice, sampleRate, 48, 2200, yinScratch);
      if (longYin) {
        const subharmonicJump =
          yinCandidate && yinCandidate.clarity >= 0.44 && longYin.hz < yinCandidate.hz * 0.65;
        if (!yinCandidate || yinCandidate.clarity < 0.54) {
          yinCandidate = longYin;
        } else if (subharmonicJump) {
          // Accept a YIN sub-octave jump ONLY if the 42.7ms spectrum confirms a true sub-fundamental peak
          const checked = resolveSubharmonicRoot(yinCandidate.hz);
          if (checked < yinCandidate.hz * 0.68) {
            yinCandidate = {
              hz: checked,
              clarity: Math.max(yinCandidate.clarity, longYin.clarity),
            };
          }
        } else if (longYin.clarity > yinCandidate.clarity + 0.05) {
          yinCandidate = longYin;
        }
      }
    }

    const isNoise =
      flatness > 0.25 && crestFactor < 10 && (!yinCandidate || yinCandidate.clarity < 0.65);

    if (isNoise) {
      noiseFrameCount++;
      frames.push({ timeSec, rms, fastRms, flatness, isNoise: true, f0s: [] });
      continue;
    }

    // The spectrum the polyphony search runs on, and its bin grid: the 16 ms one at first,
    // swapped for a chord spectrum in chord mode below.
    let residual = residualBuf.subarray(0, fftSize >> 1);
    residual.set(mag);
    let sFreqPerBin = freqPerBin;
    let sMinBin = minBin;
    let sMaxBin = maxBin;
    let sFlatMaxBin = flatMaxBin;
    const f0s: Array<{ hz: number; strength: number }> = [];

    // Widest suppression radius, in bins; narrowed when searching the 85 ms chord spectrum,
    // whose main lobe is far narrower than the 16 ms one the radii below were sized for.
    let lobeCapBins = Infinity;
    // Suppresses harmonics while preserving strong independent upper-octave voices (e.g. 539 Hz over 135 Hz bass)
    const suppressHarmonics = (f0Hz: number) => {
      const baseBin = f0Hz / sFreqPerBin;
      const maxHarmRadiusH2 =
        f0Hz < 160
          ? Math.max(5, Math.floor(baseBin * 0.65))
          : Math.max(4, Math.floor(baseBin * 0.55));
      const maxHarmRadiusUpper = Math.max(3, Math.floor(baseBin * 0.42));
      const probeHarmPeak = (harmIdx: number): number => {
        const cb = Math.round(baseBin * harmIdx);
        if (cb <= 0 || cb >= residual.length) return 0;
        const probeR = Math.min(3, maxHarmRadiusUpper);
        let pk = 0;
        for (
          let k = Math.max(0, cb - probeR);
          k <= Math.min(residual.length - 1, cb + probeR);
          k++
        ) {
          if (residual[k] > pk) pk = residual[k];
        }
        return pk;
      };
      const harmPeaks = new Float32Array(21);
      for (let h = 1; h <= 20; h++) harmPeaks[h] = probeHarmPeak(h);

      for (let h = 1; h <= 20; h++) {
        const centerBin = Math.round(baseBin * h);
        if (centerBin >= residual.length) break;
        const rawRadius =
          h <= 3 ? Math.max(5, Math.ceil(4.5 + h * 1.8)) : Math.max(3, Math.ceil(2.5 + h * 1.05));
        const cap = h <= 2 ? maxHarmRadiusH2 : maxHarmRadiusUpper;
        const radius = Math.min(rawRadius, cap, lobeCapBins);

        const localPeak = harmPeaks[h];

        // Preserve strong independent upper-octave voices (>= 330 Hz) sitting on h >= 3 of a bass line
        let keepFloor = 0;
        if (h >= 3 && f0Hz * h >= 330) {
          const step = f0Hz < 125 && h >= 4 ? 2 : 1;
          const prevNeighbor = harmPeaks[Math.max(1, h - step)];
          const nextNeighbor = h + step <= 20 ? harmPeaks[h + step] : 0;
          const neighborCeiling = Math.max(prevNeighbor, nextNeighbor);
          if (localPeak > Math.max(maxMag * 0.24, neighborCeiling * 2.5)) {
            keepFloor = neighborCeiling * 0.48;
          }
        }

        for (
          let k = Math.max(0, centerBin - radius);
          k <= Math.min(residual.length - 1, centerBin + radius);
          k++
        ) {
          residual[k] = keepFloor > 0 ? Math.max(0, residual[k] - keepFloor) : 0;
        }
      }
    };

    // Step 1: Anchor primary pitch using YIN; only FFT-refine >= 175 Hz, and guard < 180 Hz against pure beat ghosts
    // Missing fundamental: voices a fifth or fourth apart (220 + 330 Hz, 440 + 660 Hz)
    // repeat at their common divisor, so YIN locks onto a period (110 / 220 Hz) with no
    // energy of its own. Leave such chords to the spectral polyphony search below. The
    // check runs in the 42.7 ms spectrum's own scale, where a real fundamental is never
    // this weak; above 180 Hz the cheap 16 ms spectrum screens frames first.
    const isMissingFundamental = (hz: number): boolean => {
      if (hz >= 180 && peakNearHz(mag, hz, freqPerBin, 4).mag >= maxMag * 0.08) return false;
      const lowSpec = getLowMag();
      let lowPeak = 0;
      for (let b = minBin; b < flatMaxBin; b++) if (lowSpec[b] > lowPeak) lowPeak = lowSpec[b];
      return peakNearHz(lowSpec, hz, freqPerBin, 2).mag < lowPeak * 0.08;
    };

    // Close chord: strong peaks nearer than the 16 ms window resolves (a major triad's
    // 220/275/330 Hz are 55 Hz apart). YIN beats between such voices and reports a period
    // that is neither voice, so unless it found a genuine low root under all the peaks
    // (a bass note's own harmonics are just as close), use the polyphony search.
    const closeHz = (3 * sampleRate) / winSize;
    let closeChord = false;
    let lowestStrongHz = Infinity;
    let lowPeakMag = 0;
    // Spectrum the close-chord scan and root check read: the 42.7 ms one, or the low chord
    // spectrum when that resolves a low cluster.
    let rootSpec = getLowMag();
    let rootFreqPerBin = freqPerBin;
    const scanCloseChord = (spec: Float32Array, fpb: number, nbhd: number) => {
      const lo = Math.max(2, Math.floor(48 / fpb));
      const hi = Math.min(spec.length - 1, Math.ceil(6500 / fpb));
      const flatHi = Math.min(spec.length - 1, Math.ceil(8500 / fpb));
      closeChord = false;
      lowestStrongHz = Infinity;
      lowPeakMag = 0;
      for (let b = lo; b < flatHi; b++) if (spec[b] > lowPeakMag) lowPeakMag = spec[b];
      let prevHz = -Infinity;
      for (let b = lo + nbhd; b <= hi - nbhd; b++) {
        const m = spec[b];
        if (m < lowPeakMag * 0.3) continue;
        let isPeak = true;
        for (let k = b - nbhd; k <= b + nbhd && isPeak; k++) if (spec[k] > m) isPeak = false;
        if (!isPeak) continue;
        const hz = parabolicBinInterpolate(spec, b) * fpb;
        if (hz < lowestStrongHz) lowestStrongHz = hz;
        if (hz - prevHz < closeHz) closeChord = true;
        prevHz = hz;
      }
    };
    if (maxMag > 0) scanCloseChord(rootSpec, freqPerBin, 3);
    // Low cluster: the 42.7 ms window cannot part a low triad's voices at all (one broad
    // lobe, or YIN's beat period), so look again in the 171 ms low chord window and, when
    // that shows close voices, search it for the chord.
    // A clear YIN period that is a real spectral peak is a single (if wobbling) note: a
    // low triad's beats leave YIN at 0.92 clarity at best, or on their common period, which
    // has no energy of its own. A slow vibrato is too shallow for the eighths to catch.
    const clearSingleNote =
      !!yinCandidate && yinCandidate.clarity >= 0.96 && !isMissingFundamental(yinCandidate.hz);
    let lowChordLen = 0;
    if (maxMag > 0 && lowestStrongHz < lowChordMaxHz && !clearSingleNote) {
      const lowWindow = steadyChordSpectrum(
        lowChordFftSize,
        lowChordFftSize,
        lowChordRe,
        lowChordIm,
        lowChordMag,
        minLowChordHalfCos,
      );
      if (lowWindow) {
        const saved = { closeChord, lowestStrongHz, lowPeakMag };
        scanCloseChord(lowChordMag, lowChordFreqPerBin, 2);
        if (closeChord && windowPiecesAgree(lowWindow.start, lowWindow.len, minLowChordPieceCos)) {
          lowChordLen = lowWindow.len;
          rootSpec = lowChordMag;
          rootFreqPerBin = lowChordFreqPerBin;
        } else {
          ({ closeChord, lowestStrongHz, lowPeakMag } = saved);
        }
      }
    }
    // A genuine root is its own spectral peak, not the shoulder of a neighbouring voice.
    const hasLowRootAt = (hz: number): boolean => {
      if (hz > lowestStrongHz * 1.03) return false;
      const spec = rootSpec;
      const p = peakNearHz(spec, hz, rootFreqPerBin, 2);
      return (
        p.mag >= lowPeakMag * 0.08 &&
        p.mag >= spec[p.bin - 1] &&
        p.mag >= spec[p.bin + 1] &&
        Math.abs(p.hz - hz) / hz < 0.03
      );
    };

    let missingFundamental = false;
    if (yinCandidate && yinCandidate.clarity >= 0.62) {
      let refinedHz = yinCandidate.hz;
      let validPrimary = true;
      if (isMissingFundamental(yinCandidate.hz) || (closeChord && !hasLowRootAt(yinCandidate.hz))) {
        validPrimary = false;
        missingFundamental = true;
      } else if (yinCandidate.hz < 180) {
        const lowSpec = getLowMag();
        const pYin = peakNearHz(lowSpec, yinCandidate.hz, freqPerBin, 2);
        const pH2 = peakNearHz(lowSpec, yinCandidate.hz * 2, freqPerBin, 2);
        if (pYin.mag < maxMag * 0.045 && pH2.mag < maxMag * 0.1) {
          validPrimary = false;
        }
      } else {
        const pLocal = peakNearHz(residual, yinCandidate.hz, freqPerBin, 4);
        if (
          pLocal.mag > maxMag * 0.1 &&
          Math.abs(pLocal.hz - yinCandidate.hz) / Math.max(1, yinCandidate.hz) < 0.25
        ) {
          refinedHz = pLocal.hz;
        }
      }

      if (validPrimary) {
        refinedHz = resolveSubharmonicRoot(refinedHz);
        if (refinedHz >= 48 && refinedHz <= 6500) {
          const pRoot = peakNearHz(
            refinedHz < 260 ? getLowMag() : residual,
            refinedHz,
            freqPerBin,
            3,
          );
          const strength = Math.max(yinCandidate.clarity, pRoot.mag / Math.max(1e-6, maxMag));
          f0s.push({ hz: refinedHz, strength: Math.min(1, strength) });
          suppressHarmonics(refinedHz);
        }
      }
    }

    // Step 2: Polyphony search for concurrent voices (using suppressed residual spectrum)
    // Chord mode: partials closer than the 16 ms window resolves, either a chord's voices
    // (220/275/330 Hz) or a low root's own harmonics (110/220/330 Hz), smear into lobes
    // that wobble as they beat and leave stray shoulders (the old "379 Hz" voice). Search
    // the 85 ms chord spectrum instead, rescale the relative thresholds to it, and redo
    // any YIN root's harmonic suppression there.
    // Low clusters use the 171 ms low chord spectrum found above; any window is kept inside
    // the current note, so a short stab is searched over just its own samples.
    let chordLen = 0;
    let chordFftSize = fftSize;
    let chordSpec = chordMag;
    if (lowChordLen > 0) {
      chordLen = lowChordLen;
      chordFftSize = lowChordFftSize;
      chordSpec = lowChordMag;
    } else if (missingFundamental || closeChord) {
      chordLen =
        steadyChordSpectrum(chordWinSize, fftSize, reScratch, imScratch, chordMag)?.len ?? 0;
    }
    const chordMode = chordLen > 0;
    let skirtRatio = 2.95;
    // A Hann window's main lobe spans ±2 bins of its own length; a shorter window
    // zero-padded to the FFT spreads it over proportionally more bins.
    let chordSkirtBins = 3;
    if (chordMode) {
      sFreqPerBin = sampleRate / chordFftSize;
      sMinBin = Math.max(2, Math.floor(48 / sFreqPerBin));
      sMaxBin = Math.min((chordFftSize >> 1) - 1, Math.ceil(6500 / sFreqPerBin));
      sFlatMaxBin = Math.min((chordFftSize >> 1) - 1, Math.ceil(8500 / sFreqPerBin));
      residual = residualBuf.subarray(0, chordFftSize >> 1);
      residual.set(chordSpec);
      maxMag = 0;
      totalEnergy = 0;
      for (let b = sMinBin; b < sFlatMaxBin; b++) {
        const m = chordSpec[b];
        if (m > maxMag) maxMag = m;
        totalEnergy += m * m;
      }
      // Neighbouring voices' lobes still overlap a little, so a peak only needs to
      // double the valley beside it.
      skirtRatio = 2;
      const padding = chordFftSize / chordLen;
      lobeCapBins = Math.round(2 * padding);
      chordSkirtBins = Math.round(3 * padding);
      for (const f of f0s) suppressHarmonics(f.hz);
    }
    const maxVoices = 3;
    // Each pass must consume the winning peak, otherwise the same bin wins forever:
    // a candidate's harmonics are suppressed at its *resolved* hz (e.g. a sub-octave
    // root), which need not cover bestBin. Clear bestBin itself and cap the passes.
    let passes = 0;
    while (f0s.length < maxVoices && passes++ < 12) {
      if (f0s.length > 0) {
        let remEnergy = 0;
        for (let b = sMinBin; b < sFlatMaxBin; b++) {
          remEnergy += residual[b] * residual[b];
        }
        if (remEnergy < totalEnergy * 0.06) {
          break;
        }
      }

      let bestScore = 0;
      let bestBase = 0;
      let bestSkirtFloor = 0;
      let bestWideSkirtFloor = 0;
      let bestBin = -1;

      for (let b = sMinBin; b <= sMaxBin; b++) {
        const base = residual[b];
        if (base < maxMag * (f0s.length === 0 ? 0.1 : 0.13)) continue;
        if (base < residual[b - 1] || base < residual[b + 1]) continue;

        let harmonicScore = base;
        let weightSum = 1;
        for (let h = 2; h <= 4; h++) {
          const hb = Math.round(b * h);
          if (hb >= residual.length) break;
          const localMax = Math.max(
            residual[Math.max(0, hb - 1)],
            residual[hb],
            residual[Math.min(residual.length - 1, hb + 1)],
          );
          harmonicScore += (localMax * 0.55) / Math.sqrt(h);
          weightSum += 0.55 / Math.sqrt(h);
        }

        let wideSkirtFloor: number;
        let narrowSkirtFloor: number;
        if (chordMode) {
          // Neighbouring voices sit only ~4 bins away, so a fixed offset can land on the
          // next peak. Measure the deepest valley on each side within the skirt instead.
          let leftValley = base;
          let rightValley = base;
          for (let k = 1; k <= chordSkirtBins; k++) {
            leftValley = Math.min(leftValley, residual[Math.max(sMinBin, b - k)]);
            rightValley = Math.min(rightValley, residual[Math.min(sMaxBin, b + k)]);
          }
          wideSkirtFloor = narrowSkirtFloor = Math.max(leftValley, rightValley);
        } else {
          wideSkirtFloor = Math.max(
            residual[Math.max(minBin, b - skirtBins)],
            residual[Math.min(maxBin, b + skirtBins)],
          );
          narrowSkirtFloor = Math.max(
            residual[Math.max(minBin, b - 6)],
            residual[Math.min(maxBin, b + 6)],
          );
        }
        const skirtFloor = base >= maxMag * 0.8 ? wideSkirtFloor : narrowSkirtFloor;
        if (f0s.length > 0 && base < skirtFloor * skirtRatio) {
          continue;
        }

        const normalized = harmonicScore / weightSum;
        const isSharpCrest = base >= maxMag * 0.8 && base >= skirtFloor * 3.8;
        const effectiveScore = isSharpCrest ? Math.max(normalized, base * 0.85) : normalized;
        if (effectiveScore > bestScore) {
          bestScore = effectiveScore;
          bestBase = base;
          bestSkirtFloor = skirtFloor;
          bestWideSkirtFloor = wideSkirtFloor;
          bestBin = b;
        }
      }

      const threshold = f0s.length === 0 ? maxMag * 0.11 : maxMag * 0.2;
      if (bestBin < 0 || bestScore < threshold) break;

      // In chord mode, interpolate on the untouched chord spectrum: an earlier voice's
      // suppression may have zeroed the flank of this peak, which skews the parabola.
      const rawHz =
        parabolicBinInterpolate(chordMode ? chordSpec : residual, bestBin) * sFreqPerBin;
      let hz = resolveSubharmonicRoot(rawHz);
      if (
        hz < rawHz * 0.7 &&
        f0s.some((existing) => Math.abs(existing.hz - hz) / Math.min(existing.hz, hz) < 0.2)
      ) {
        hz = rawHz;
      }

      if (hz >= 48 && hz <= 6500) {
        // Reject weak <85 Hz secondary candidates unless clearly supported as a real peak in the 42.7ms spectrum
        let rejectWeakSub = false;
        if (f0s.length > 0 && hz < 85) {
          const pLow = peakNearHz(getLowMag(), hz, freqPerBin, 3);
          if (pLow.mag < maxMag * 0.22 && bestBase < maxMag * 0.22) {
            rejectWeakSub = true;
          }
        }
        // The 85 ms chord spectrum resolves voices a minor third apart, so allow closer ones.
        const minSep = chordMode ? 0.12 : bestScore < maxMag * 0.86 ? 0.22 : 0.08;
        const duplicate = f0s.some(
          (existing) => Math.abs(existing.hz - hz) / Math.min(existing.hz, hz) < minSep,
        );
        const isStrongIndependentCrest =
          bestBase >= bestSkirtFloor * 4.2 && bestBase >= maxMag * 0.8;
        const isCleanWideCrest = bestBase >= bestWideSkirtFloor * 3.6 && bestBase >= maxMag * 0.55;
        const harmonicArtifact = f0s.some((existing) => {
          const ratio = hz > existing.hz ? hz / existing.hz : existing.hz / hz;
          if (ratio >= 1.75 && ratio <= 2.75 && !isCleanWideCrest && bestScore < maxMag * 0.78) {
            return true;
          }
          const nearestInt = Math.round(ratio);
          const tol = nearestInt <= 3 ? 0.18 : 0.09;
          if (nearestInt < 2 || nearestInt > 6 || Math.abs(ratio - nearestInt) >= tol) {
            return false;
          }
          if (nearestInt >= 3 && isStrongIndependentCrest) return false;
          return bestScore < maxMag * (nearestInt <= 3 ? 0.75 : 0.55);
        });

        if (!rejectWeakSub && !duplicate && !harmonicArtifact) {
          f0s.push({ hz, strength: Math.min(1, bestScore / Math.max(1e-6, maxMag)) });
        }
      }

      suppressHarmonics(hz);
      const clearBins = chordMode ? Math.max(2, lobeCapBins) : 2;
      for (
        let k = Math.max(0, bestBin - clearBins);
        k <= Math.min(residual.length - 1, bestBin + clearBins);
        k++
      ) {
        residual[k] = 0;
      }
    }

    f0s.sort((a, b) => a.hz - b.hz);
    frames.push({ timeSec, rms, fastRms, flatness, isNoise: false, f0s });
  }

  const noiseSpans: NoiseSpan[] = [];
  const minNoiseSpanSec = Math.max(0.024, hopSec * 2.1);
  let spanStart = -1;
  let spanFlatSum = 0;
  let spanCount = 0;

  for (let i = 0; i < frames.length; i++) {
    if (frames[i].isNoise) {
      if (spanStart < 0) {
        spanStart = frames[i].timeSec;
        spanFlatSum = frames[i].flatness;
        spanCount = 1;
      } else {
        spanFlatSum += frames[i].flatness;
        spanCount++;
      }
    } else if (spanStart >= 0) {
      const endSec = frames[i].timeSec;
      if (endSec - spanStart >= minNoiseSpanSec) {
        noiseSpans.push({
          startSec: Number(spanStart.toFixed(4)),
          endSec: Number(endSec.toFixed(4)),
          flatness: Number((spanFlatSum / spanCount).toFixed(3)),
        });
      }
      spanStart = -1;
    }
  }
  if (spanStart >= 0) {
    const endSec = frames[frames.length - 1].timeSec + hopSec;
    if (endSec - spanStart >= minNoiseSpanSec) {
      noiseSpans.push({
        startSec: Number(spanStart.toFixed(4)),
        endSec: Number(endSec.toFixed(4)),
        flatness: Number((spanFlatSum / spanCount).toFixed(3)),
      });
    }
  }

  const noiseRatio = activeFrameCount > 0 ? noiseFrameCount / activeFrameCount : 0;
  const meanFlatness = activeFrameCount > 0 ? flatnessSum / activeFrameCount : 0;

  return { frames, noiseSpans, noiseRatio, meanFlatness, hopSec };
}

/**
 * Matches phase-aligned harmonic partials H1..H16 against built-in wavetables using
 * strict linear similarity (>= 0.972), preserving full-precision `harmonicWaves` + 32-step
 * fallback wavetable whenever the real timbre deviates (e.g. Namco WSG staircase waves).
 */
function matchHarmonicsToBuiltinWave(
  rawHarmonics16: Float32Array,
  complexReal?: Float32Array,
  complexImag?: Float32Array,
  observedMask?: Float32Array,
): WavetableMatchResult {
  const builtinNames: BuiltinWaveName[] = ["soft", "buzz", "rasp", "pulse"];
  const similarities: Record<BuiltinWaveName, number> = {
    soft: 0,
    buzz: 0,
    rasp: 0,
    pulse: 0,
  };

  const hasLowGap =
    observedMask !== undefined &&
    (observedMask[0] <= 0 || observedMask[1] <= 0 || observedMask[2] <= 0);
  const maskedVec = new Float32Array(16);
  for (let h = 0; h < 16; h++) {
    maskedVec[h] = !observedMask || observedMask[h] > 0 ? rawHarmonics16[h] : 0;
  }
  const normH = normalizeVector(rawHarmonics16);

  // Upper-harmonic energy check relative to fundamental H1
  let upperEnergy = 0;
  for (let h = 1; h < 8; h++) upperEnergy += rawHarmonics16[h] * rawHarmonics16[h];
  const thdRatio = Math.sqrt(upperEnergy) / Math.max(1e-9, rawHarmonics16[0]);

  let bestWave: BuiltinWaveName = "soft";
  let bestSim = -1;
  for (const name of builtinNames) {
    const { real, imag } = computeWaveFourierSeries(BUILTIN_WAVES[name], 16);
    const refVec = new Float32Array(16);
    const maskedRef = new Float32Array(16);
    for (let h = 1; h <= 16; h++) {
      const m = Math.hypot(real[h], imag[h]);
      refVec[h - 1] = m;
      maskedRef[h - 1] = !observedMask || observedMask[h - 1] > 0 ? m : 0;
    }
    const sim = observedMask
      ? cosineSimilarity(normalizeVector(maskedVec), normalizeVector(maskedRef))
      : cosineSimilarity(normH, normalizeVector(refVec));
    similarities[name] = Number(sim.toFixed(4));
    if (sim > bestSim) {
      bestSim = sim;
      bestWave = name;
    }
  }

  // Pure sine/triangle tones with < 14% THD cleanly map to built-in "soft"
  if (thdRatio < 0.14 && similarities.soft >= 0.975) {
    bestWave = "soft";
    bestSim = similarities.soft;
  }

  const harmCount = 16;
  const specReal = Array.from({ length: harmCount + 1 }, () => 0);
  const specImag = Array.from({ length: harmCount + 1 }, () => 0);
  let maxH = 0;
  for (let h = 0; h < harmCount; h++) {
    if (rawHarmonics16[h] > maxH) maxH = rawHarmonics16[h];
  }
  const scale = maxH > 1e-9 ? 1 / maxH : 1;

  for (let h = 1; h <= harmCount; h++) {
    const taper = h > 12 ? 1 - (h - 12) / 5 : 1;
    if (complexReal && complexImag) {
      specReal[h] = Number((complexReal[h - 1] * scale * taper).toFixed(5));
      specImag[h] = Number((complexImag[h - 1] * scale * taper).toFixed(5));
    } else {
      specImag[h] = Number((rawHarmonics16[h - 1] * scale * taper).toFixed(5));
    }
  }

  const wave32 = new Float32Array(32);
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < 32; i++) {
    const phase = (i / 32) * 2 * Math.PI;
    let sum = 0;
    for (let h = 1; h <= 12; h++) {
      const taper = h > 8 ? 1 - (h - 8) / 5 : 1;
      sum += (specReal[h] * Math.cos(h * phase) + specImag[h] * Math.sin(h * phase)) * taper;
    }
    wave32[i] = sum;
    if (sum < minVal) minVal = sum;
    if (sum > maxVal) maxVal = sum;
  }

  const span = maxVal - minVal;
  const extractedTable32 = Array.from(wave32, (v) =>
    span > 1e-7 ? Math.max(0, Math.min(15, Math.round(((v - minVal) / span) * 15))) : 8,
  );

  // Strict linear harmonic similarity threshold; disallow custom wave if H1..H3 had masked zero-holes
  const customWaveThreshold = 0.972;
  return {
    bestWave,
    similarities,
    extractedTable32,
    extractedHarmonicSpec: { real: specReal, imag: specImag },
    capturedHarmonics16: Array.from(normH, (v) => Number(v.toFixed(4))),
    useCustomWave: !hasLowGap && bestSim < customWaveThreshold,
    customWaveThreshold,
  };
}

function measureHarmonicsAtFrames(
  samples: Float32Array,
  sampleRate: number,
  targets: Array<{
    timeSec: number;
    f0: number;
    weight: number;
    maskedHz?: number[];
    isFastSweep?: boolean;
  }>,
): { mags: Float32Array; real: Float32Array; imag: Float32Array; observed: Float32Array } {
  const anySteady = targets.some((t) => !t.isFastSweep);
  const winSize = anySteady ? (sampleRate >= 40000 ? 1024 : 512) : sampleRate >= 40000 ? 512 : 256; // 10.7 ms window avoids smearing fast sweeps like Coin
  const fftSize = sampleRate >= 40000 ? 4096 : 2048;
  const win = hannWindow(winSize);
  const freqPerBin = sampleRate / fftSize;
  const avgMags = new Float32Array(16);
  const avgReal = new Float32Array(16);
  const avgImag = new Float32Array(16);
  const harmWeightSums = new Float32Array(16);

  for (const { timeSec, f0, weight, maskedHz } of targets) {
    if (f0 <= 0) continue;
    const centerSample = Math.round(timeSec * sampleRate);
    const start = Math.max(0, Math.min(samples.length - winSize, centerSample - (winSize >> 1)));
    const slice = samples.subarray(start, Math.min(samples.length, start + winSize));
    const { real, imag, mag } = computeCenteredComplexSpectrum(slice, win, fftSize);

    // Determine fundamental phase alignment so relative harmonic phases align coherently across probes
    const b1 = peakNearHz(mag, f0, freqPerBin, 2).bin;
    const b2 = peakNearHz(mag, f0 * 2, freqPerBin, 2).bin;
    const useH2Ref = mag[b1] < mag[b2] * 0.2 && mag[b2] > 1e-6;
    const refBin = useH2Ref ? b2 : b1;
    // Web Audio uses a*cos + b*sin; FFT phase has b = -imag. Align ref harmonic to sin (+imag_wa)
    const waRealRef = real[refBin];
    const waImagRef = -imag[refBin];
    const phiRef = Math.atan2(waImagRef, waRealRef);
    const shiftPerH = useH2Ref ? (Math.PI / 2 - phiRef) * 0.5 : Math.PI / 2 - phiRef;

    for (let h = 1; h <= 16; h++) {
      const harmHz = f0 * h;
      const targetBin = Math.round(harmHz / freqPerBin);
      if (targetBin >= mag.length) break;
      // Skip any upper harmonic that directly collides with a concurrent other track's fundamental/2nd harmonic
      if (
        h >= 2 &&
        maskedHz &&
        maskedHz.some(
          (otherHz) =>
            Math.abs(harmHz - otherHz) <= Math.max(55, otherHz * 0.11) ||
            Math.abs(harmHz - otherHz * 2) <= Math.max(70, otherHz * 2 * 0.08),
        )
      ) {
        continue;
      }

      let peakMag = 0;
      let peakBin = targetBin;
      for (let b = Math.max(1, targetBin - 2); b <= Math.min(mag.length - 1, targetBin + 2); b++) {
        if (mag[b] > peakMag) {
          peakMag = mag[b];
          peakBin = b;
        }
      }
      avgMags[h - 1] += peakMag * weight;

      const a = real[peakBin];
      const b = -imag[peakBin];
      const rot = h * shiftPerH;
      const cosR = Math.cos(rot);
      const sinR = Math.sin(rot);
      avgReal[h - 1] += (a * cosR - b * sinR) * weight;
      avgImag[h - 1] += (a * sinR + b * cosR) * weight;
      harmWeightSums[h - 1] += weight;
    }
  }

  for (let h = 0; h < 16; h++) {
    if (harmWeightSums[h] > 1e-9) {
      avgMags[h] /= harmWeightSums[h];
      avgReal[h] /= harmWeightSums[h];
      avgImag[h] /= harmWeightSums[h];
    }
  }
  return { mags: avgMags, real: avgReal, imag: avgImag, observed: harmWeightSums };
}

/**
 * Estimates wavetable timbre using steady monophonic frames whenever available so
 * concurrent melody+bass harmonies don't pollute single-oscillator spectra.
 */
function analyzeWavetable(
  samples: Float32Array,
  sampleRate: number,
  frames: PitchFrame[],
): WavetableMatchResult {
  const soloFrames = frames.filter((fr) => !fr.isNoise && fr.f0s.length === 1);
  const pool =
    soloFrames.length >= 2 ? soloFrames : frames.filter((fr) => !fr.isNoise && fr.f0s.length > 0);

  if (pool.length === 0) {
    return {
      bestWave: "soft",
      similarities: { soft: 0, buzz: 0, rasp: 0, pulse: 0 },
      extractedTable32: [...BUILTIN_WAVES.soft],
      capturedHarmonics16: Array.from({ length: 16 }, () => 0),
      useCustomWave: false,
      customWaveThreshold: 0.972,
    };
  }

  // Prefer frames where f0 is locally steady (minimal sweep blur) + strong RMS
  const scored = pool.map((fr, idx) => {
    const prev = pool[Math.max(0, idx - 1)];
    const next = pool[Math.min(pool.length - 1, idx + 1)];
    const f0 = fr.f0s[0].hz;
    const sweepDelta = Math.abs(next.f0s[0].hz - prev.f0s[0].hz) / Math.max(1, f0);
    const slopePenalty = 1 + sweepDelta * 8;
    const score = (fr.rms * fr.f0s[0].strength) / slopePenalty;
    return { timeSec: fr.timeSec, f0, weight: score, isFastSweep: sweepDelta > 0.14 };
  });

  scored.sort((a, b) => b.weight - a.weight);
  const { mags, real, imag, observed } = measureHarmonicsAtFrames(
    samples,
    sampleRate,
    scored.slice(0, 4),
  );
  return matchHarmonicsToBuiltinWave(mags, real, imag, observed);
}

function normalizeVector(vec: Float32Array): Float32Array {
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  const out = new Float32Array(vec.length);
  if (norm > 1e-9) {
    for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  }
  return out;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) dot += a[i] * b[i];
  return Math.max(0, Math.min(1, dot));
}

/**
 * Ramer-Douglas-Peucker simplification on [offsetSec, hz] sweep points using
 * normalized time + log2-frequency perpendicular distance.
 */
export function rdpSimplifySweep(points: SweepPoint[], epsilon = 0.025): SweepPoint[] {
  if (points.length <= 2) return points;
  const tSpan = Math.max(0.02, points[points.length - 1][0] - points[0][0]);

  const first = points[0];
  const last = points[points.length - 1];
  const x1 = first[0] / tSpan;
  const y1 = Math.log2(first[1]);
  const x2 = last[0] / tSpan;
  const y2 = Math.log2(last[1]);

  let maxDist = -1;
  let maxIdx = -1;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);

  for (let i = 1; i < points.length - 1; i++) {
    const px = points[i][0] / tSpan;
    const py = Math.log2(points[i][1]);
    const dist =
      len > 1e-9
        ? Math.abs(dy * px - dx * py + x2 * y1 - y2 * x1) / len
        : Math.hypot(px - x1, py - y1);
    if (dist > maxDist) {
      maxDist = dist;
      maxIdx = i;
    }
  }

  if (maxDist > epsilon && maxIdx > 0) {
    const left = rdpSimplifySweep(points.slice(0, maxIdx + 1), epsilon);
    const right = rdpSimplifySweep(points.slice(maxIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }

  const avgHz = Number((points.reduce((acc, p) => acc + p[1], 0) / points.length).toFixed(2));
  const hzSpread = Math.abs(last[1] - first[1]) / Math.max(1, first[1]);
  if (hzSpread < 0.015) {
    return [
      [Number(first[0].toFixed(4)), avgHz],
      [Number(last[0].toFixed(4)), avgHz],
    ];
  }
  return [
    [Number(first[0].toFixed(4)), Number(first[1].toFixed(2))],
    [Number(last[0].toFixed(4)), Number(last[1].toFixed(2))],
  ];
}

/**
 * Linear Ramer-Douglas-Peucker simplification on [offsetSec, gainMultiplier] envelope points.
 */
function rdpSimplifyLinearEnvelope(points: SweepPoint[], epsilon = 0.045): SweepPoint[] {
  if (points.length <= 2) {
    return points.map(([t, g]) => [
      Number(t.toFixed(4)),
      Number(Math.max(0, Math.min(1.2, g)).toFixed(3)),
    ]);
  }
  const tSpan = Math.max(0.02, points[points.length - 1][0] - points[0][0]);
  const first = points[0];
  const last = points[points.length - 1];
  const x1 = first[0] / tSpan;
  const y1 = first[1];
  const x2 = last[0] / tSpan;
  const y2 = last[1];
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);

  let maxDist = -1;
  let maxIdx = -1;
  for (let i = 1; i < points.length - 1; i++) {
    const px = points[i][0] / tSpan;
    const py = points[i][1];
    const dist =
      len > 1e-9
        ? Math.abs(dy * px - dx * py + x2 * y1 - y2 * x1) / len
        : Math.hypot(px - x1, py - y1);
    if (dist > maxDist) {
      maxDist = dist;
      maxIdx = i;
    }
  }

  if (maxDist > epsilon && maxIdx > 0) {
    const left = rdpSimplifyLinearEnvelope(points.slice(0, maxIdx + 1), epsilon);
    const right = rdpSimplifyLinearEnvelope(points.slice(maxIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }

  return [
    [Number(first[0].toFixed(4)), Number(Math.max(0, Math.min(1.2, first[1])).toFixed(3))],
    [Number(last[0].toFixed(4)), Number(Math.max(0, Math.min(1.2, last[1])).toFixed(3))],
  ];
}

function estimateSpectralCentroidHz(
  samples: Float32Array,
  sampleRate: number,
  startSec: number,
  endSec: number,
): number {
  const s0 = Math.max(0, Math.floor(startSec * sampleRate));
  const s1 = Math.min(samples.length, Math.ceil(endSec * sampleRate));
  if (s1 - s0 < 64) return 1800;
  const fftSize = 1024;
  const mid = (s0 + s1) >> 1;
  const sliceStart = Math.max(0, Math.min(samples.length - fftSize, mid - (fftSize >> 1)));
  const slice = samples.subarray(sliceStart, Math.min(samples.length, sliceStart + fftSize));
  const win = hannWindow(slice.length);
  const mag = computeMagnitudeSpectrum(slice, win, fftSize);
  const hzPerBin = sampleRate / fftSize;
  let num = 0;
  let den = 0;
  for (let b = 2; b < mag.length; b++) {
    const hz = b * hzPerBin;
    if (hz > 12000) break;
    const p = mag[b] * mag[b];
    num += hz * p;
    den += p;
  }
  return den > 1e-12 ? Math.round(Math.max(120, Math.min(9000, num / den))) : 1800;
}

/**
 * Autocorrelation periodic cycle detector for stationary LFO loops (triangle & sawtooth sirens).
 * Rejects signals with strong linear pitch drift, amplitude decay, silent interruptions, or tail chirps.
 */
function detectLfoLoop(
  frames: PitchFrame[],
  hopSec = 0.004,
): {
  periodSec: number;
  rateHz: number;
  loHz: number;
  hiHz: number;
  shape: LfoShape;
  autocorrPeak: number;
} | null {
  const valid = frames.filter((f) => !f.isNoise && f.f0s.length >= 1);
  if (valid.length < 24 || valid.length < frames.length * 0.78) return null;
  const silentFrames = frames.filter((f) => f.rms < 0.004).length;
  if (frames.length > 0 && silentFrames / frames.length > 0.16) return null;

  // True continuous LFO loops are predominantly monophonic with continuous pitch transitions (unlike polyphonic arpeggios/songs)
  const polyFrames = valid.filter((f) => f.f0s.length > 1).length;
  if (polyFrames / valid.length > 0.14) return null;

  const maxStepGap = Math.max(0.055, hopSec * 4.5);
  let jumpCount = 0;
  for (let i = 1; i < valid.length; i++) {
    if (valid[i].timeSec - valid[i - 1].timeSec > maxStepGap) return null;
    if (Math.abs(Math.log2(valid[i].f0s[0].hz / Math.max(1, valid[i - 1].f0s[0].hz))) > 0.55) {
      jumpCount++;
    }
  }
  if (jumpCount / valid.length > 0.12) return null;

  // Reject non-stationary decaying sequences using linear-trend + wide median drift checks
  const sortedAllHz = valid.map((f) => f.f0s[0].hz).sort((a, b) => a - b);
  const medAll = sortedAllHz[Math.floor(sortedAllHz.length / 2)];
  const headCount = Math.max(6, Math.floor(valid.length * 0.35));
  const tailStart = Math.max(0, valid.length - headCount);
  const headHz = valid
    .slice(0, headCount)
    .map((f) => f.f0s[0].hz)
    .sort((a, b) => a - b);
  const tailHz = valid
    .slice(tailStart)
    .map((f) => f.f0s[0].hz)
    .sort((a, b) => a - b);
  const medHeadHz = headHz[Math.floor(headHz.length / 2)];
  const medTailHz = tailHz[Math.floor(tailHz.length / 2)];
  if (Math.abs(medTailHz - medHeadHz) / Math.max(1, medAll) > 0.28) return null;

  // Compute linear regression R^2 & total normalized drift across voiced frames
  let meanT = 0;
  let meanHz = 0;
  for (const f of valid) {
    meanT += f.timeSec;
    meanHz += f.f0s[0].hz;
  }
  meanT /= valid.length;
  meanHz /= valid.length;
  let sTT = 0;
  let sTH = 0;
  let sHH = 0;
  for (const f of valid) {
    const dt0 = f.timeSec - meanT;
    const dh0 = f.f0s[0].hz - meanHz;
    sTT += dt0 * dt0;
    sTH += dt0 * dh0;
    sHH += dh0 * dh0;
  }
  if (sTT > 1e-6 && sHH > 1e-3) {
    const slope = sTH / sTT;
    const r2 = (sTH * sTH) / (sTT * sHH);
    const totalSpanSec = valid[valid.length - 1].timeSec - valid[0].timeSec;
    const trendRatio = Math.abs(slope * totalSpanSec) / Math.max(1, medAll);
    if (r2 > 0.38 && trendRatio > 0.2) return null;
  }

  const rmsHeadCount = Math.max(6, Math.floor(valid.length * 0.4));
  const rmsTailStart = Math.max(0, Math.floor(valid.length * 0.75));
  const headRms = valid
    .slice(0, rmsHeadCount)
    .map((f) => f.fastRms)
    .sort((a, b) => a - b);
  const tailRms = valid
    .slice(rmsTailStart)
    .map((f) => f.fastRms)
    .sort((a, b) => a - b);
  const medHeadRms = headRms[Math.floor(headRms.length / 2)];
  const medTailRms = tailRms[Math.floor(tailRms.length / 2)];
  if (medHeadRms > 1e-4 && medTailRms < medHeadRms * 0.72) return null;

  const times = valid.map((f) => f.timeSec);
  const totalTime = times[times.length - 1] - times[0];
  if (totalTime < 0.25) return null;

  const dt = 0.004;
  const n = Math.floor(totalTime / dt);
  if (n < 50) return null;

  const series = new Float32Array(n);
  let ptr = 0;
  for (let i = 0; i < n; i++) {
    const t = times[0] + i * dt;
    while (ptr < valid.length - 2 && valid[ptr + 1].timeSec < t) ptr++;
    const f0 = valid[ptr].f0s[0].hz;
    const f1 = valid[Math.min(valid.length - 1, ptr + 1)].f0s[0].hz;
    const span = valid[Math.min(valid.length - 1, ptr + 1)].timeSec - valid[ptr].timeSec;
    const alpha = span > 1e-6 ? Math.max(0, Math.min(1, (t - valid[ptr].timeSec) / span)) : 0;
    series[i] = f0 * (1 - alpha) + f1 * alpha;
  }

  // Smooth 1-to-2 frame pitch outliers (5-pt median on subharmonic glitches) before taking lo/hi bounds
  const smoothed = Float32Array.from(series);
  for (let i = 2; i < n - 2; i++) {
    const win5 = [series[i - 2], series[i - 1], series[i], series[i + 1], series[i + 2]].sort(
      (a, b) => a - b,
    );
    if (Math.abs(series[i] - win5[2]) / Math.max(1, win5[2]) > 0.08) {
      smoothed[i] = win5[2];
    }
  }
  if (n >= 4) {
    if (Math.abs(smoothed[0] - smoothed[2]) / Math.max(1, smoothed[2]) > 0.08) {
      smoothed[0] = smoothed[2];
    }
    if (Math.abs(smoothed[1] - smoothed[2]) / Math.max(1, smoothed[2]) > 0.08) {
      smoothed[1] = smoothed[2];
    }
    if (Math.abs(smoothed[n - 1] - smoothed[n - 3]) / Math.max(1, smoothed[n - 3]) > 0.08) {
      smoothed[n - 1] = smoothed[n - 3];
    }
  }

  // Reject non-periodic tail chirps jumping well outside the repeating body bounds
  const bodyEnd = Math.floor(n * 0.8);
  const bodySorted = Float32Array.from(smoothed.subarray(0, bodyEnd)).sort();
  const bodyLo = bodySorted[Math.floor(bodySorted.length * 0.02)];
  const bodyHi = bodySorted[Math.floor(bodySorted.length * 0.98)];
  let tailOutliers = 0;
  for (let i = bodyEnd; i < n; i++) {
    if (smoothed[i] > bodyHi * 1.28 || smoothed[i] < bodyLo * 0.72) {
      tailOutliers++;
    }
  }
  if (tailOutliers > Math.max(3, (n - bodyEnd) * 0.25)) return null;

  const sortedSeries = Float32Array.from(smoothed).sort();
  const loHz = sortedSeries[Math.min(n - 1, Math.floor(n * 0.02))];
  const hiHz = sortedSeries[Math.max(0, Math.floor(n * 0.98))];
  let mean = 0;
  const trim = n >= 16 ? 2 : 0;
  for (let i = trim; i < n - trim; i++) {
    mean += smoothed[i];
  }
  mean /= Math.max(1, n - trim * 2);
  const p10Hz = sortedSeries[Math.floor(n * 0.1)];
  const p90Hz = sortedSeries[Math.floor(n * 0.9)];
  if (
    hiHz / Math.max(1, loHz) < 1.15 ||
    hiHz / Math.max(1, loHz) > 10 ||
    p90Hz / Math.max(1, p10Hz) < 1.12
  ) {
    return null;
  }

  const centered = new Float32Array(n);
  let varSum = 0;
  for (let i = 0; i < n; i++) {
    centered[i] = smoothed[i] - mean;
    varSum += centered[i] * centered[i];
  }
  if (varSum < 1e-3) return null;

  const minLag = Math.max(12, Math.floor(0.08 / dt));
  const maxLag = Math.min(Math.floor(n * 0.55), Math.ceil(1.5 / dt));
  const ac = new Float32Array(maxLag + 1);

  for (let lag = minLag; lag <= maxLag; lag++) {
    let num = 0;
    let d1 = 0;
    let d2 = 0;
    for (let i = 0; i < n - lag; i++) {
      num += centered[i] * centered[i + lag];
      d1 += centered[i] * centered[i];
      d2 += centered[i + lag] * centered[i + lag];
    }
    const denom = Math.sqrt(d1 * d2);
    ac[lag] = denom > 1e-9 ? num / denom : 0;
  }

  let bestLag = -1;
  let bestAc = 0;
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (ac[lag] > ac[lag - 1] && ac[lag] >= ac[lag + 1] && ac[lag] > bestAc) {
      bestAc = ac[lag];
      bestLag = lag;
      if (bestAc >= 0.78) break;
    }
  }

  if (bestLag < 0 || bestAc < 0.66) return null;

  const periodSec = bestLag * dt;
  const rateHz = 1 / periodSec;

  const cycleNorm = new Float32Array(bestLag);
  const counts = new Uint16Array(bestLag);
  for (let i = 0; i < n; i++) {
    const phaseIdx = i % bestLag;
    cycleNorm[phaseIdx] += (smoothed[i] - loHz) / Math.max(1, hiHz - loHz);
    counts[phaseIdx]++;
  }
  for (let i = 0; i < bestLag; i++) {
    cycleNorm[i] /= Math.max(1, counts[i]);
  }

  const shape = fitBestLfoShape(cycleNorm);
  return {
    periodSec: Number(periodSec.toFixed(4)),
    rateHz: Number(rateHz.toFixed(4)),
    loHz: Math.round(loHz),
    hiHz: Math.round(hiHz),
    shape,
    autocorrPeak: Number(bestAc.toFixed(3)),
  };
}

function fitBestLfoShape(cycle: Float32Array): LfoShape {
  const n = cycle.length;
  const shapes: LfoShape[] = ["triangle", "sawtooth_up", "sawtooth_down", "sine", "square"];
  let bestShape: LfoShape = "triangle";
  let lowestError = Infinity;

  for (const shape of shapes) {
    for (let shift = 0; shift < n; shift += Math.max(1, Math.floor(n / 16))) {
      let err = 0;
      for (let i = 0; i < n; i++) {
        const phase = ((i + shift) % n) / n;
        let target = 0.5;
        if (shape === "sine") {
          target = 0.5 + 0.5 * Math.sin(phase * 2 * Math.PI);
        } else if (shape === "triangle") {
          target = phase < 0.5 ? phase * 2 : 2 - phase * 2;
        } else if (shape === "sawtooth_up") {
          target = phase;
        } else if (shape === "sawtooth_down") {
          target = 1 - phase;
        } else if (shape === "square") {
          target = phase < 0.5 ? 1 : 0;
        }
        const diff = cycle[i] - target;
        err += diff * diff;
      }
      if (err < lowestError) {
        lowestError = err;
        bestShape = shape;
      }
    }
  }

  return bestShape;
}

function medianSmoothHz(
  points: Array<{ timeSec: number; hz: number; rms: number; fastRms: number }>,
): void {
  if (points.length < 3) return;
  const pass1 = points.map((p) => p.hz);
  for (let i = 1; i < points.length - 1; i++) {
    const a = pass1[i - 1];
    const b = pass1[i];
    const c = pass1[i + 1];
    const med = [a, b, c].sort((x, y) => x - y)[1];
    if (Math.abs(b - med) / Math.max(1, med) > 0.08) {
      points[i].hz = med;
    }
  }
  // Pass 2: linearly interpolate any 1-to-2 frame deep octave/2x harmonic glitch inside a consistent trajectory
  if (points.length >= 5) {
    const pass2 = points.map((p) => p.hz);
    for (let i = 1; i < points.length - 2; i++) {
      const prev = points[i - 1].hz;
      const next = pass2[i + 2];
      if (pass2[i] < prev * 0.68 && pass2[i] < next * 0.68 && next >= prev * 0.72) {
        points[i].hz = Number(((prev + next) * 0.5).toFixed(2));
        if (pass2[i + 1] < prev * 0.68 && pass2[i + 1] < next * 0.68) {
          points[i + 1].hz = Number((prev * 0.35 + next * 0.65).toFixed(2));
        }
      } else if (pass2[i] > prev * 1.48 && pass2[i] > next * 1.48 && next <= prev * 1.45) {
        points[i].hz = Number(((prev + next) * 0.5).toFixed(2));
        if (pass2[i + 1] > prev * 1.48 && pass2[i + 1] > next * 1.48) {
          points[i + 1].hz = Number((prev * 0.35 + next * 0.65).toFixed(2));
        }
      }
    }
  }
}

function waveUnitRms(wave: WaveRef): number {
  if (wave === "soft") return 0.711;
  if (wave === "buzz") return 0.614;
  if (wave === "rasp") return 0.754;
  if (wave === "pulse") return 0.901;
  return 0.72;
}

/**
 * Separates concurrent multi-f0 frames into independent voice tracks without creating
 * spurious zombie bridges or harmonic ghost tracks, preserving per-track harmonicWaves,
 * time-varying amplitude envelopes, and un-voiced bandpass noise bursts.
 */
function buildSequenceTracks(
  frames: PitchFrame[],
  samples: Float32Array,
  sampleRate: number,
  defaultWave: WaveRef,
  timing: TimingConfig,
  avgRms: number,
  harmonicWavesOut: Record<string, HarmonicWaveSpec>,
  customWavesOut: Record<string, number[]>,
  noiseSpans: NoiseSpan[],
  customWavePrefix: string,
  hopSec = 0.004,
): SoundSequenceTrack[] {
  interface ContourPoint {
    timeSec: number;
    hz: number;
    rms: number;
    fastRms: number;
  }
  interface ActiveContour {
    id: number;
    points: ContourPoint[];
    lastTime: number;
    lastHz: number;
    recentPeakFastRms: number;
    minFastRmsSincePeak: number;
    recentPeakRms: number;
    minRmsSincePeak: number;
    recentPeakTime: number;
  }

  // Low chord voices beat slower than the 16 ms RMS window (C3 major's 131/165/196 Hz every
  // ~30 ms, E2 major's every ~48 ms), so it halves on every beat. Their notes are split
  // only at a real gap in the 2 ms envelope.
  const envBlock = envelopeBlockSize(sampleRate);
  const envRms = blockRmsEnvelope(samples, envBlock);
  const noteGapBlocks = Math.round((NOTE_GAP_SEC * sampleRate) / envBlock);
  const hasNoteGap = (fromSec: number, toSec: number, level: number): boolean => {
    const quiet = level * NOTE_GAP_LEVEL;
    let run = 0;
    const last = Math.min(envRms.length - 1, Math.floor((toSec * sampleRate) / envBlock));
    for (let k = Math.max(0, Math.floor((fromSec * sampleRate) / envBlock)); k <= last; k++) {
      if (envRms[k] >= quiet) run = 0;
      else if (++run >= noteGapBlocks) return true;
    }
    return false;
  };
  const slowBeatSec = 0.024;

  const finishedContours: ActiveContour[] = [];
  let activeContours: ActiveContour[] = [];
  let nextContourId = 1;
  const maxContourGapSec = Math.max(0.0155, hopSec * 2.15);

  for (const fr of frames) {
    // Expire stale contours before matching so an old pitch cannot leap across a different intervening note
    const liveContours: ActiveContour[] = [];
    for (const c of activeContours) {
      if (fr.timeSec - c.lastTime > maxContourGapSec) {
        finishedContours.push(c);
      } else {
        liveContours.push(c);
      }
    }
    activeContours = liveContours;

    if (fr.isNoise || fr.f0s.length === 0) {
      continue;
    }

    const usedContours = new Set<number>();
    const unmatchedF0: number[] = [];

    // Match voices to contours closest-pair first rather than in pitch order: with a
    // triad (220/275/330 Hz) the middle voice is within the match radius of both of its
    // neighbours, and taking voices in order let it steal the top voice's contour, which
    // broke every voice into short fragments.
    const pairs: Array<{ candidate: number; c: ActiveContour; diff: number; hz: number }> = [];
    fr.f0s.forEach((candidate, candidateIdx) => {
      const soloFrame = fr.f0s.length === 1 && activeContours.length === 1;
      const maxRatioDiff = soloFrame ? 0.42 : 0.26;

      for (const c of activeContours) {
        let predictedHz = c.lastHz;
        if (c.points.length >= 2) {
          const prev = c.points[c.points.length - 2];
          const slope = c.lastHz - prev.hz;
          if (Math.abs(slope) / Math.max(1, prev.hz) > 0.04) {
            predictedHz = Math.max(60, Math.min(6500, c.lastHz + slope * 0.85));
          }
        }
        const rawDiff = Math.abs(candidate.hz - c.lastHz) / Math.max(1, c.lastHz);
        const predDiff = Math.abs(candidate.hz - predictedHz) / Math.max(1, predictedHz);
        const ratioDiff = Math.min(rawDiff, predDiff);
        if (ratioDiff < maxRatioDiff) {
          pairs.push({ candidate: candidateIdx, c, diff: ratioDiff, hz: candidate.hz });
        } else if (soloFrame && candidate.hz > c.lastHz * 1.68 && candidate.hz < c.lastHz * 2.35) {
          // Single-frame H2 octave jump during a continuous sweep without amplitude dip snaps back to f0
          const halfCand = candidate.hz * 0.5;
          const halfDiff = Math.min(
            Math.abs(halfCand - c.lastHz) / Math.max(1, c.lastHz),
            Math.abs(halfCand - predictedHz) / Math.max(1, predictedHz),
          );
          if (halfDiff < 0.22) {
            pairs.push({ candidate: candidateIdx, c, diff: halfDiff, hz: halfCand });
          }
        }
      }
    });
    pairs.sort((a, b) => a.diff - b.diff);
    const matchFor = new Map<number, { c: ActiveContour; hz: number }>();
    const claimed = new Set<number>();
    for (const pair of pairs) {
      if (matchFor.has(pair.candidate) || claimed.has(pair.c.id)) continue;
      matchFor.set(pair.candidate, { c: pair.c, hz: pair.hz });
      claimed.add(pair.c.id);
    }

    fr.f0s.forEach((candidate, candidateIdx) => {
      const match = matchFor.get(candidateIdx);
      const bestC = match?.c ?? null;
      const matchedHz = match?.hz ?? candidate.hz;
      if (bestC) {
        if (fr.fastRms >= bestC.recentPeakFastRms) {
          bestC.recentPeakFastRms = fr.fastRms;
          bestC.minFastRmsSincePeak = fr.fastRms;
          bestC.recentPeakRms = fr.rms;
          bestC.minRmsSincePeak = fr.rms;
          bestC.recentPeakTime = fr.timeSec;
        } else {
          bestC.minFastRmsSincePeak = Math.min(bestC.minFastRmsSincePeak, fr.fastRms);
          bestC.minRmsSincePeak = Math.min(bestC.minRmsSincePeak, fr.rms);
        }
        let closestVoicesHz = Infinity;
        for (let v = 1; v < fr.f0s.length; v++) {
          closestVoicesHz = Math.min(closestVoicesHz, Math.abs(fr.f0s[v].hz - fr.f0s[v - 1].hz));
        }
        // Use 8ms fastRms so 10ms inter-note gaps (e.g. extra-life, intro staccato) split cleanly
        const sharpReattack =
          bestC.points.length >= 3 &&
          bestC.minFastRmsSincePeak < bestC.recentPeakFastRms * 0.5 &&
          fr.fastRms > bestC.minFastRmsSincePeak * 1.65 &&
          // Voices a few tens of Hz apart beat, so the 8 ms envelope of a sustained chord
          // dips to ~0.3 of its peak and recovers every beat period (18-20 ms for a triad
          // around 200-300 Hz). A real gap between chord notes empties the 8 ms window
          // or halves the 16 ms one; a beat does neither.
          (fr.f0s.length < 2 ||
            (1 / closestVoicesHz > slowBeatSec
              ? hasNoteGap(bestC.recentPeakTime, fr.timeSec, bestC.recentPeakFastRms)
              : bestC.minFastRmsSincePeak < bestC.recentPeakFastRms * 0.15 ||
                bestC.minRmsSincePeak < bestC.recentPeakRms * 0.5));

        if (sharpReattack) {
          finishedContours.push(bestC);
          activeContours = activeContours.filter((c) => c.id !== bestC.id);
          const fresh: ActiveContour = {
            id: nextContourId++,
            points: [{ timeSec: fr.timeSec, hz: matchedHz, rms: fr.rms, fastRms: fr.fastRms }],
            lastTime: fr.timeSec,
            lastHz: matchedHz,
            recentPeakFastRms: fr.fastRms,
            minFastRmsSincePeak: fr.fastRms,
            recentPeakRms: fr.rms,
            minRmsSincePeak: fr.rms,
            recentPeakTime: fr.timeSec,
          };
          activeContours.push(fresh);
          usedContours.add(fresh.id);
        } else {
          bestC.points.push({
            timeSec: fr.timeSec,
            hz: matchedHz,
            rms: fr.rms,
            fastRms: fr.fastRms,
          });
          bestC.lastTime = fr.timeSec;
          bestC.lastHz = matchedHz;
          usedContours.add(bestC.id);
        }
      } else {
        unmatchedF0.push(candidate.hz);
      }
    });

    for (const hz of unmatchedF0) {
      activeContours.push({
        id: nextContourId++,
        points: [{ timeSec: fr.timeSec, hz, rms: fr.rms, fastRms: fr.fastRms }],
        lastTime: fr.timeSec,
        lastHz: hz,
        recentPeakFastRms: fr.fastRms,
        minFastRmsSincePeak: fr.fastRms,
        recentPeakRms: fr.rms,
        minRmsSincePeak: fr.rms,
        recentPeakTime: fr.timeSec,
      });
    }

    const stillAlive: ActiveContour[] = [];
    for (const c of activeContours) {
      if (usedContours.has(c.id) || fr.timeSec - c.lastTime <= maxContourGapSec) {
        stillAlive.push(c);
      } else {
        finishedContours.push(c);
      }
    }
    activeContours = stillAlive;
  }

  for (const c of activeContours) finishedContours.push(c);

  const initialValid = finishedContours.filter((c) => {
    if (c.points.length < 3) return false;
    const meanRms = c.points.reduce((acc, p) => acc + p.fastRms, 0) / c.points.length;
    const dur = c.points[c.points.length - 1].timeSec - c.points[0].timeSec;
    if (dur <= 0.022 && meanRms < avgRms * 0.55) return false;
    if (c.points.length <= 4 && dur < 0.016 && meanRms < avgRms * 0.8) return false;
    return true;
  });

  // Prune tiny overlapping subharmonic/harmonic glitch ticks (< 30ms) that sit beside a stronger sustained contour
  const contourMedHz = (c: ActiveContour) => {
    const sorted = c.points.map((p) => p.hz).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  const validContours = initialValid.filter((c) => {
    const dur = c.points[c.points.length - 1].timeSec - c.points[0].timeSec;
    const meanRms = c.points.reduce((acc, p) => acc + p.fastRms, 0) / c.points.length;
    if (
      dur > 0.045 ||
      (dur > 0.032 && meanRms >= avgRms * 0.65) ||
      c.points.length > 11 ||
      (c.points.length > 7 && meanRms >= avgRms * 0.55)
    ) {
      return true;
    }
    const cStart = c.points[0].timeSec;
    const cEnd = c.points[c.points.length - 1].timeSec;
    const cHz = contourMedHz(c);
    const shadowedByConcurrent = initialValid.some((other) => {
      if (other.id === c.id) return false;
      const oDur = other.points[other.points.length - 1].timeSec - other.points[0].timeSec;
      if (oDur < Math.max(0.055, dur * 1.8)) return false;
      const oStart = other.points[0].timeSec;
      const oEnd = other.points[other.points.length - 1].timeSec;
      if (oStart >= cEnd + 0.008 || oEnd <= cStart - 0.008) return false;
      const oHz = contourMedHz(other);
      const ratio = oHz > cHz ? oHz / Math.max(1, cHz) : cHz / Math.max(1, oHz);
      return (ratio >= 1.32 && ratio <= 2.38) || (ratio >= 2.75 && ratio <= 4.25);
    });
    return !shadowedByConcurrent;
  });

  // Helper to emit pure broadband noise spans that aren't already covered by tonal contours
  const buildNoiseTrack = (): SoundSequenceTrack | null => {
    const significantSpans = noiseSpans.filter((sp) => {
      if (sp.endSec - sp.startSec < 0.028) return false;
      const overlappedByTone = validContours.some((c) => {
        const cStart = c.points[0].timeSec;
        const cEnd = c.points[c.points.length - 1].timeSec;
        return cStart < sp.endSec - 0.01 && cEnd > sp.startSec + 0.01;
      });
      return !overlappedByTone;
    });
    if (significantSpans.length === 0) return null;

    const events: SoundSequenceEvent[] = significantSpans.map((sp) => {
      const spanFrames = frames.filter(
        (fr) => fr.timeSec >= sp.startSec && fr.timeSec <= sp.endSec,
      );
      const peakRms = Math.max(0.01, ...spanFrames.map((fr) => fr.fastRms));
      const meanRms =
        spanFrames.length > 0
          ? spanFrames.reduce((a, b) => a + b.fastRms, 0) / spanFrames.length
          : peakRms;
      const dur = Math.max(0.03, Number((sp.endSec - sp.startSec).toFixed(4)));
      const rawEnv: SweepPoint[] = spanFrames.map((fr) => [
        Math.max(0, fr.timeSec - sp.startSec),
        Math.min(1, fr.fastRms / peakRms),
      ]);
      if (rawEnv.length > 0 && dur > rawEnv[rawEnv.length - 1][0]) {
        rawEnv.push([dur, rawEnv[rawEnv.length - 1][1]]);
      }
      const simplifiedEnv =
        rawEnv.length >= 2 ? rdpSimplifyLinearEnvelope(rawEnv, 0.05).slice(0, 14) : undefined;
      const centerHz =
        sp.centerHz ?? estimateSpectralCentroidHz(samples, sampleRate, sp.startSec, sp.endSec);
      const delayFrames = Math.max(0, Math.round(sp.startSec * timing.fpsBasis));
      const delaySec =
        timing.mode === "fixed" && timing.snapToFrame
          ? Number((delayFrames / timing.fpsBasis).toFixed(5))
          : Number(sp.startSec.toFixed(4));
      const evt: SoundSequenceEvent = {
        delaySec,
        level: Number(Math.max(0.04, Math.min(0.9, peakRms / 0.707)).toFixed(3)),
        releaseSec: 0.012,
        sweep: [
          [0, centerHz],
          [dur, centerHz],
        ],
        ...(simplifiedEnv && meanRms < peakRms * 0.88 ? { envelope: simplifiedEnv } : {}),
      };
      if (timing.mode === "fixed") evt.delayFrames = delayFrames;
      return evt;
    });

    const firstCenter =
      significantSpans[0].centerHz ??
      estimateSpectralCentroidHz(
        samples,
        sampleRate,
        significantSpans[0].startSec,
        significantSpans[0].endSec,
      );
    return {
      id: "noise-1",
      name: "Noise / Percussion",
      kind: "noise",
      wave: "soft",
      level: Number(Math.max(0.05, Math.min(0.85, avgRms / 0.707)).toFixed(3)),
      noise: { centerHz: firstCenter, q: 1.1 },
      events,
    };
  };

  if (validContours.length === 0) {
    const noiseOnlyTrack = buildNoiseTrack();
    if (noiseOnlyTrack) {
      return [noiseOnlyTrack];
    }
    const fallbackContours = finishedContours.filter((c) => c.points.length >= 2);
    if (fallbackContours.length === 0) {
      return [
        {
          id: "voice-1",
          name: "Primary Voice",
          wave: defaultWave,
          level: Math.max(
            0.06,
            Math.min(0.85, Number((avgRms / waveUnitRms(defaultWave)).toFixed(3))),
          ),
          events: [
            {
              delaySec: 0,
              releaseSec: 0.03,
              sweep: [
                [0, 440],
                [0.08, 440],
              ],
            },
          ],
        },
      ];
    }
    validContours.push(...fallbackContours);
  }

  interface PreparedContour {
    start: number;
    end: number;
    medianHz: number;
    waveSignature: string;
    points: ContourPoint[];
  }

  let prepared: PreparedContour[] = validContours
    .map((c) => {
      medianSmoothHz(c.points);
      const sortedHz = [...c.points].map((p) => p.hz).sort((a, b) => a - b);
      const medianHz = sortedHz[Math.floor(sortedHz.length / 2)];
      return {
        start: c.points[0].timeSec,
        end: c.points[c.points.length - 1].timeSec + 0.005,
        medianHz,
        waveSignature: "soft",
        points: c.points,
      };
    })
    .sort((a, b) => a.start - b.start || b.medianHz - a.medianHz);

  // Merge adjacent fragments of the exact same fast sweep (including brief 2x onset steps & low-frequency V-turnarounds)
  const stitched: PreparedContour[] = [];
  for (const cur of prepared) {
    const prev = stitched[stitched.length - 1];
    if (prev && cur.start >= prev.end - 0.025 && cur.start - prev.end <= 0.024) {
      const prevDur = prev.end - prev.start;
      const curDur = cur.end - cur.start;
      const prevEndHz = prev.points[prev.points.length - 1].hz;
      const curStartHz = cur.points[0].hz;
      const prevSlope = prevEndHz - prev.points[0].hz;
      const curSlope = cur.points[cur.points.length - 1].hz - curStartHz;
      const prevTailRms = prev.points[prev.points.length - 1].fastRms;
      const curHeadRms = cur.points[0].fastRms;
      // A gap between two notes can leave the dip itself as prev's tail, which the old
      // tail-vs-head test then read as "no dip"; also compare the boundary with prev's body.
      const prevBodyRms = prev.points.map((p) => p.fastRms).sort((a, b) => a - b)[
        prev.points.length >> 1
      ];
      const boundaryMinRms = Math.min(
        ...prev.points.slice(-3).map((p) => p.fastRms),
        ...cur.points.slice(0, 3).map((p) => p.fastRms),
      );
      const noAmpDip = curHeadRms >= prevTailRms * 0.68 && boundaryMinRms >= prevBodyRms * 0.3;
      const smallBoundaryOverlap = cur.start >= prev.end - 0.012;
      const steppedOnsetContinuation =
        prevDur <= 0.036 &&
        curSlope / Math.max(1, curStartHz) > 0.25 &&
        curStartHz >= prev.medianHz * 1.4 &&
        curStartHz <= prev.medianHz * 2.6;
      const continuesUp =
        curSlope / Math.max(1, curStartHz) > 0.2 &&
        (prevSlope >= -25 || prevDur < 0.045) &&
        curStartHz >= prevEndHz * 0.85 &&
        curStartHz <= prevEndHz * 3.2;
      const continuesDown =
        prevSlope <= 0 &&
        curSlope < 0 &&
        curStartHz <= prevEndHz * 1.15 &&
        curStartHz >= prevEndHz * 0.45;
      const vTurnaround =
        smallBoundaryOverlap &&
        prevDur >= 0.05 &&
        curDur >= 0.05 &&
        prevSlope < -80 &&
        curSlope > 80 &&
        prevEndHz < 160 &&
        curStartHz <= prevEndHz * 2.8;
      if (
        noAmpDip &&
        ((smallBoundaryOverlap && (continuesUp || continuesDown)) ||
          steppedOnsetContinuation ||
          vTurnaround)
      ) {
        const cleanPrevPts = prev.points.filter((p) => p.timeSec < cur.start - 0.001);
        const mergedPts = [...cleanPrevPts, ...cur.points];
        const sortedHz = mergedPts.map((p) => p.hz).sort((a, b) => a - b);
        prev.points = mergedPts;
        prev.end = Math.max(prev.end, cur.end);
        prev.medianHz = sortedHz[Math.floor(sortedHz.length / 2)];
        continue;
      }
    }
    stitched.push(cur);
  }
  prepared = stitched;

  interface TrackBucket {
    contours: PreparedContour[];
  }
  const buckets: TrackBucket[] = [];

  for (const item of prepared) {
    let targetBucket: TrackBucket | null = null;
    let bestPitchDist = Infinity;

    for (const bucket of buckets) {
      const lastInBucket = bucket.contours[bucket.contours.length - 1];
      const overlapSec = lastInBucket.end - item.start;

      const bucketMedian =
        bucket.contours.reduce((acc, c) => acc + c.medianHz, 0) / bucket.contours.length;
      const pitchDist = Math.abs(Math.log2(item.medianHz / bucketMedian));
      // Same-register note transitions tolerate slight 42ms frame overlaps; cross-register voices require <= 18ms
      const allowedOverlap = pitchDist <= 0.65 ? 0.042 : 0.018;
      if (overlapSec > allowedOverlap) continue;
      if (pitchDist < bestPitchDist) {
        bestPitchDist = pitchDist;
        targetBucket = bucket;
      }
    }

    // Open a dedicated register track when pitch jumps > ~1 octave from existing non-overlapping voices
    // (bass-register parts < 320 Hz naturally span ~1.45 octaves across bass lines without being separate instruments)
    if (targetBucket && buckets.length < 4) {
      const targetMedian =
        targetBucket.contours.reduce((acc, c) => acc + c.medianHz, 0) /
        targetBucket.contours.length;
      const bothBassRegister = item.medianHz < 320 && targetMedian < 320;
      if (bestPitchDist > (bothBassRegister ? 1.45 : 1.02)) {
        targetBucket = null;
      }
    }

    if (!targetBucket) {
      if (buckets.length < 4) {
        targetBucket = { contours: [] };
        buckets.push(targetBucket);
      } else {
        targetBucket = buckets.reduce((best, cur) =>
          cur.contours[cur.contours.length - 1].end < best.contours[best.contours.length - 1].end
            ? cur
            : best,
        );
      }
    }

    if (targetBucket.contours.length > 0) {
      const prev = targetBucket.contours[targetBucket.contours.length - 1];
      const boundaryOverlap = prev.end - item.start;
      if (boundaryOverlap > -0.002 && boundaryOverlap <= 0.045) {
        prev.end = Math.max(prev.start + 0.015, item.start - 0.002);
      }
    }
    targetBucket.contours.push(item);
  }

  buckets.sort((a, b) => {
    const medA = a.contours.reduce((s, c) => s + c.medianHz, 0) / a.contours.length;
    const medB = b.contours.reduce((s, c) => s + c.medianHz, 0) / b.contours.length;
    return medB - medA;
  });

  const globalLevel = Math.max(
    0.05,
    Math.min(0.85, Number((avgRms / waveUnitRms(defaultWave)).toFixed(3))),
  );

  // Collect concurrent f0 frequencies per time slice across buckets so bass wavetable probes exclude upper-voice harmonics
  const findConcurrentHzAt = (timeSec: number, excludeBucketIdx: number): number[] => {
    const hzList: number[] = [];
    for (let bi = 0; bi < buckets.length; bi++) {
      if (bi === excludeBucketIdx) continue;
      for (const oc of buckets[bi].contours) {
        if (timeSec >= oc.start - 0.006 && timeSec <= oc.end + 0.006) {
          let nearest = oc.points[0];
          let minDt = Infinity;
          for (const op of oc.points) {
            const dt = Math.abs(op.timeSec - timeSec);
            if (dt < minDt) {
              minDt = dt;
              nearest = op;
            }
          }
          if (nearest) hzList.push(nearest.hz);
          break;
        }
      }
    }
    return hzList;
  };

  const toneTracks: SoundSequenceTrack[] = buckets.map((bucket, idx) => {
    let trackWave: WaveRef = defaultWave;
    let unitRms = waveUnitRms(trackWave);

    if (bucket.contours.length > 0) {
      // Gather candidate steady probe frames, strongly preferring solo frames without concurrent upper/lower tracks
      const soloProbes: Array<{
        timeSec: number;
        f0: number;
        weight: number;
        maskedHz?: number[];
        isFastSweep?: boolean;
      }> = [];
      const maskedProbes: Array<{
        timeSec: number;
        f0: number;
        weight: number;
        maskedHz?: number[];
        isFastSweep?: boolean;
      }> = [];

      for (const c of bucket.contours) {
        const pts = c.points;
        const step = Math.max(1, Math.floor(pts.length / 5));
        for (let pi = 0; pi < pts.length; pi += step) {
          const p = pts[pi];
          const prevP = pts[Math.max(0, pi - 1)];
          const nextP = pts[Math.min(pts.length - 1, pi + 1)];
          const sweepDelta = Math.abs(nextP.hz - prevP.hz) / Math.max(1, p.hz);
          const slopePenalty = 1 + sweepDelta * 6;
          const baseWeight = p.fastRms / slopePenalty;
          const concurrent = findConcurrentHzAt(p.timeSec, idx);
          if (concurrent.length === 0) {
            soloProbes.push({
              timeSec: p.timeSec,
              f0: p.hz,
              weight: baseWeight,
              isFastSweep: sweepDelta > 0.14,
            });
          } else {
            maskedProbes.push({
              timeSec: p.timeSec,
              f0: p.hz,
              weight: baseWeight,
              maskedHz: concurrent,
              isFastSweep: sweepDelta > 0.14,
            });
          }
        }
      }

      const chosenPool =
        soloProbes.length >= 2
          ? soloProbes.sort((a, b) => b.weight - a.weight).slice(0, 8)
          : [...soloProbes, ...maskedProbes].sort((a, b) => b.weight - a.weight).slice(0, 8);

      if (chosenPool.length > 0) {
        const { mags, real, imag, observed } = measureHarmonicsAtFrames(
          samples,
          sampleRate,
          chosenPool,
        );
        const match = matchHarmonicsToBuiltinWave(mags, real, imag, observed);
        if (match.useCustomWave && match.extractedHarmonicSpec) {
          const key = buckets.length === 1 ? customWavePrefix : `${customWavePrefix}-t${idx + 1}`;
          trackWave = key;
          harmonicWavesOut[key] = match.extractedHarmonicSpec;
          customWavesOut[key] = match.extractedTable32;
          unitRms = computePeriodicWaveUnitRms(
            match.extractedHarmonicSpec.real,
            match.extractedHarmonicSpec.imag,
          );
        } else {
          trackWave = match.bestWave;
          unitRms = waveUnitRms(trackWave);
        }
      }
    }

    const events: SoundSequenceEvent[] = bucket.contours.map((c) => {
      const t0 = c.start;
      const rawSweep: SweepPoint[] = c.points
        .filter((p) => p.timeSec <= c.end + 0.001)
        .map((p) => [Math.max(0, Number((p.timeSec - t0).toFixed(4))), Number(p.hz.toFixed(2))]);
      if (rawSweep.length === 0) {
        rawSweep.push([0, Number(c.medianHz.toFixed(2))]);
      }
      const last = rawSweep[rawSweep.length - 1];
      const dur = Math.max(0.018, Number((c.end - t0).toFixed(4)));
      if (dur > last[0]) {
        rawSweep.push([dur, last[1]]);
      }
      const rdpEps = dur > 0.3 ? 0.012 : 0.018;
      const simplified = rdpSimplifySweep(rawSweep, rdpEps);

      let peakFastRms = 0;
      let rmsSum = 0;
      for (const p of c.points) {
        if (p.fastRms > peakFastRms) peakFastRms = p.fastRms;
        rmsSum += p.fastRms;
      }
      const contourRms = rmsSum / c.points.length;

      // Measure body amplitude modulation (excluding final 1-point tail drop)
      const bodyEndIdx = Math.max(2, c.points.length - 1);
      let minBodyRms = Infinity;
      for (let i = 0; i < bodyEndIdx; i++) {
        if (c.points[i].fastRms < minBodyRms) minBodyRms = c.points[i].fastRms;
      }
      const hasEnvelope = c.points.length >= 4 && dur >= 0.05 && minBodyRms < peakFastRms * 0.84;
      let envelope: SweepPoint[] | undefined;
      if (hasEnvelope && peakFastRms > 1e-5) {
        const rawEnv: SweepPoint[] = c.points
          .filter((p) => p.timeSec <= c.end + 0.001)
          .map((p) => [
            Math.max(0, Number((p.timeSec - t0).toFixed(4))),
            Math.min(1, Number((p.fastRms / peakFastRms).toFixed(3))),
          ]);
        if (rawEnv.length > 0 && dur > rawEnv[rawEnv.length - 1][0]) {
          rawEnv.push([dur, rawEnv[rawEnv.length - 1][1]]);
        }
        const simplifiedEnv = rdpSimplifyLinearEnvelope(rawEnv, 0.045);
        if (simplifiedEnv.length >= 2 && simplifiedEnv.length <= 18) {
          envelope = simplifiedEnv;
        } else if (simplifiedEnv.length > 18) {
          envelope = rdpSimplifyLinearEnvelope(rawEnv, 0.08).slice(0, 18);
        }
      }

      const tailPoints = c.points.slice(Math.max(1, Math.floor(c.points.length * 0.65)));
      const tailRms = tailPoints.reduce((acc, p) => acc + p.fastRms, 0) / tailPoints.length;
      const isDecaying = !envelope && tailRms < peakFastRms * 0.55;
      const releaseSec = envelope
        ? 0.008
        : isDecaying
          ? Math.max(0.015, Math.min(dur * 0.85, Number((dur * 0.6).toFixed(3))))
          : 0.01;

      const minSignificantOverlap = Math.min(0.035, dur * 0.45);
      let simultaneousTracks = 1;
      for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
        if (bIdx === idx) continue;
        const overlaps = buckets[bIdx].contours.some((other) => {
          const ov = Math.min(c.end, other.end) - Math.max(c.start, other.start);
          return ov >= minSignificantOverlap;
        });
        if (overlaps) simultaneousTracks++;
      }
      const polyAtten = simultaneousTracks > 1 ? 1 / Math.sqrt(simultaneousTracks) : 1;
      // Calibrate level against peakFastRms when envelope is present so envelope * level matches fastRms 1:1
      const refRms = envelope ? peakFastRms : contourRms;
      const evtLevel = Number(
        Math.max(0.03, Math.min(0.95, (refRms / Math.max(0.15, unitRms)) * polyAtten)).toFixed(3),
      );

      const delayFrames = Math.max(0, Math.round(t0 * timing.fpsBasis));
      const delaySec =
        timing.mode === "fixed" && timing.snapToFrame
          ? Number((delayFrames / timing.fpsBasis).toFixed(5))
          : Number(t0.toFixed(4));

      const evt: SoundSequenceEvent = {
        delaySec,
        level: evtLevel,
        releaseSec,
        sweep: simplified,
        ...(envelope ? { envelope } : {}),
      };
      if (timing.mode === "fixed") {
        evt.delayFrames = delayFrames;
      }
      return evt;
    });

    const roleName =
      buckets.length === 1
        ? "Primary Voice"
        : idx === 0
          ? "Lead Melody"
          : idx === buckets.length - 1
            ? "Bass / Low Voice"
            : `Harmony ${idx + 1}`;

    return {
      id: idx === 0 ? "melody" : idx === buckets.length - 1 ? "bass" : `voice-${idx + 1}`,
      name: roleName,
      wave: trackWave,
      level: globalLevel,
      events,
    };
  });

  const extraNoiseTrack = buildNoiseTrack();
  return extraNoiseTrack ? [...toneTracks, extraNoiseTrack] : toneTracks;
}

export function computeQuantizationMetrics(
  rawDurationSec: number,
  timing: TimingConfig,
): QuantizationMetrics {
  const framesCount = Math.max(1, Math.round(rawDurationSec * timing.fpsBasis));
  const snappedSec = framesCount / timing.fpsBasis;
  const residualMs = (snappedSec - rawDurationSec) * 1000;
  const residualPercent =
    rawDurationSec > 0 ? ((snappedSec - rawDurationSec) / rawDurationSec) * 100 : 0;

  return {
    fpsBasis: timing.fpsBasis,
    lockToFps: timing.mode === "fixed",
    snapToFrame: timing.snapToFrame,
    framesCount,
    snappedSec: Number(snappedSec.toFixed(5)),
    rawSec: Number(rawDurationSec.toFixed(5)),
    residualMs: Number(residualMs.toFixed(3)),
    residualPercent: Number(residualPercent.toFixed(3)),
  };
}

/**
 * Full single-segment DSP analysis returning a validated SoundAsset + diagnostics.
 */
export function analyzeSingleSegment(
  rawSeg: {
    samples: Float32Array;
    startSec: number;
    endSec: number;
    silenceBeforeMs: number;
  },
  sampleRate: number,
  index: number,
  timing: TimingConfig,
  forceCustomWave = false,
  origin: SegmentOrigin = "recording",
  uniqueSuffix?: string,
  customLabel?: string,
): AnalyzedSegment {
  const { samples, startSec, endSec, silenceBeforeMs } = rawSeg;
  const rawDurationSec = samples.length / sampleRate;

  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
    sumSq += samples[i] * samples[i];
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
  const peakDbfs = Number(amplitudeToDbfs(peak).toFixed(1));
  const rmsDbfs = Number(amplitudeToDbfs(rms).toFixed(1));

  const { frames, noiseSpans, noiseRatio, meanFlatness, hopSec } = extractPitchFrames(
    samples,
    sampleRate,
  );
  for (const sp of noiseSpans) {
    sp.centerHz = estimateSpectralCentroidHz(samples, sampleRate, sp.startSec, sp.endSec);
  }
  const wavetable = analyzeWavetable(samples, sampleRate, frames);
  const useCustom = forceCustomWave || wavetable.useCustomWave;
  const tagNum = uniqueSuffix ?? `${index + 1}`;
  const idSlug = `captured-sound-${tagNum}`;
  const customWaveKey = getCustomWaveKey(idSlug);
  const waveRef: WaveRef = useCustom ? customWaveKey : wavetable.bestWave;

  const isBroadbandNoise = noiseRatio >= 0.68 && frames.filter((f) => f.f0s.length > 0).length < 4;
  const lfoMatch = !isBroadbandNoise ? detectLfoLoop(frames, hopSec) : null;

  const label =
    customLabel ??
    (isBroadbandNoise
      ? `Noise Burst ${index + 1}`
      : lfoMatch
        ? `Looping Tone ${index + 1}`
        : `Sound Cue ${index + 1}`);

  let quantization: QuantizationMetrics;
  let asset: SoundAsset;
  let detectedClassification: AnalyzedSegment["detectedClassification"];

  if (lfoMatch) {
    detectedClassification = "lfo_loop";
    quantization = computeQuantizationMetrics(lfoMatch.periodSec, timing);
    const effectivePeriod =
      timing.mode === "fixed" && timing.snapToFrame ? quantization.snappedSec : lfoMatch.periodSec;
    const unitRms =
      useCustom && wavetable.extractedHarmonicSpec
        ? computePeriodicWaveUnitRms(
            wavetable.extractedHarmonicSpec.real,
            wavetable.extractedHarmonicSpec.imag,
          )
        : waveUnitRms(waveRef);

    const loopAsset: SoundLoopAsset = {
      version: 1,
      id: idSlug,
      name: label,
      kind: "loop",
      wave: waveRef,
      level: Number(Math.max(0.05, Math.min(0.92, rms / Math.max(0.15, unitRms))).toFixed(3)),
      loopMode: "lfo",
      timing: {
        fpsBasis: timing.fpsBasis,
        lockToFps: timing.mode === "fixed",
      },
      lfo: {
        shape: lfoMatch.shape,
        loHz: lfoMatch.loHz,
        hiHz: lfoMatch.hiHz,
        periodSec: Number(effectivePeriod.toFixed(5)),
        rateHz: Number((1 / effectivePeriod).toFixed(4)),
        ...(timing.mode === "fixed" ? { framesPerCycle: quantization.framesCount } : {}),
      },
    };
    if (useCustom) {
      loopAsset.customWaves = { [customWaveKey]: wavetable.extractedTable32 };
      if (wavetable.extractedHarmonicSpec) {
        loopAsset.harmonicWaves = { [customWaveKey]: wavetable.extractedHarmonicSpec };
      }
    }
    asset = loopAsset;
  } else {
    detectedClassification = isBroadbandNoise ? "noise" : "sequence";
    quantization = computeQuantizationMetrics(rawDurationSec, timing);
    const effectiveDuration =
      timing.mode === "fixed" && timing.snapToFrame
        ? quantization.snappedSec
        : Number(rawDurationSec.toFixed(4));

    const harmonicWavesOut: Record<string, HarmonicWaveSpec> = {};
    const customWavesOut: Record<string, number[]> = {};
    const tracks = buildSequenceTracks(
      frames,
      samples,
      sampleRate,
      waveRef,
      timing,
      rms,
      harmonicWavesOut,
      customWavesOut,
      noiseSpans,
      customWaveKey,
      hopSec,
    );
    const seqAsset: SoundSequenceAsset = {
      version: 1,
      id: idSlug,
      name: label,
      kind: "sequence",
      durationSec: Math.max(0.02, effectiveDuration),
      scalable: true,
      timing: {
        fpsBasis: timing.fpsBasis,
        ...(timing.mode === "fixed" ? { durationFrames: quantization.framesCount } : {}),
        lockToFps: timing.mode === "fixed",
      },
      tracks,
    };
    if (Object.keys(customWavesOut).length > 0) {
      seqAsset.customWaves = customWavesOut;
    } else if (useCustom) {
      seqAsset.customWaves = { [customWaveKey]: wavetable.extractedTable32 };
    }
    if (Object.keys(harmonicWavesOut).length > 0) {
      seqAsset.harmonicWaves = harmonicWavesOut;
    } else if (useCustom && wavetable.extractedHarmonicSpec) {
      seqAsset.harmonicWaves = { [customWaveKey]: wavetable.extractedHarmonicSpec };
    }
    asset = seqAsset;
  }

  return {
    id: idSlug,
    label,
    origin,
    exported: false,
    defaultLoop: asset.kind === "loop",
    samples,
    sampleRate,
    startSec: Number(startSec.toFixed(4)),
    endSec: Number(endSec.toFixed(4)),
    durationSec: Number(rawDurationSec.toFixed(4)),
    silenceBeforeMs: Number(silenceBeforeMs.toFixed(1)),
    peakDbfs,
    rmsDbfs,
    isBroadbandNoise,
    noiseRatio: Number(noiseRatio.toFixed(3)),
    meanFlatness: Number(meanFlatness.toFixed(3)),
    noiseSpans,
    pitchFrames: frames,
    wavetable,
    detectedClassification,
    lfoDiagnostics: lfoMatch ?? undefined,
    quantization,
    asset,
  };
}

/**
 * Splits and separates a continuous overlapping gameplay recording (such as a 49-second stream
 * containing music phrases, changing siren loops, and overlaid SFX bursts) along low-energy valleys
 * and acoustic/background regime changes, extracting clean solo background loops and foreground SFX bursts.
 */
export function disentangleContinuousCapture(
  samples: Float32Array,
  sampleRate: number,
  timing: TimingConfig,
  origin: SegmentOrigin = "recording",
  batchPrefix = "untangle",
): AnalyzedSegment[] {
  const frameLen = Math.max(128, Math.round(sampleRate * 0.01)); // 10ms energy frames
  const frameCount = Math.floor(samples.length / frameLen);
  if (frameCount < 30) {
    return [
      analyzeSingleSegment(
        { samples, startSec: 0, endSec: samples.length / sampleRate, silenceBeforeMs: 0 },
        sampleRate,
        0,
        timing,
        false,
        origin,
        `${batchPrefix}-1`,
      ),
    ];
  }

  const frameRms = new Float32Array(frameCount);
  let globalPeak = 0;
  for (let f = 0; f < frameCount; f++) {
    const start = f * frameLen;
    let sumSq = 0;
    for (let i = 0; i < frameLen; i++) {
      const s = samples[start + i];
      sumSq += s * s;
      if (Math.abs(s) > globalPeak) globalPeak = Math.abs(s);
    }
    frameRms[f] = Math.sqrt(sumSq / frameLen);
  }

  // Stage 1: Valley splitter + musical-phrase grouping (bridges <= 110ms gaps between staccato phrases)
  const valleyThresh = Math.max(0.028, globalPeak * 0.065);
  const rawRanges: Array<{ startFrame: number; endFrame: number }> = [];
  let f = 0;
  while (f < frameCount) {
    while (f < frameCount && frameRms[f] < valleyThresh) f++;
    if (f >= frameCount) break;
    const segStart = f;
    let segEnd = f;
    while (f < frameCount) {
      if (frameRms[f] >= valleyThresh) {
        segEnd = f + 1;
        f++;
      } else {
        let gapEnd = f;
        while (gapEnd < frameCount && frameRms[gapEnd] < valleyThresh) gapEnd++;
        if (gapEnd - f >= 4) {
          break; // >= 40ms valley
        }
        f = gapEnd;
      }
    }
    if (segEnd - segStart >= 5) {
      rawRanges.push({ startFrame: segStart, endFrame: segEnd });
    }
  }

  // Merge adjacent short musical phrases separated by brief rests (< 190ms), preserving major scene transitions
  const macroRanges: Array<{ startFrame: number; endFrame: number }> = [];
  for (const r of rawRanges) {
    const prev = macroRanges[macroRanges.length - 1];
    if (prev) {
      const gapFrames = r.startFrame - prev.endFrame;
      const prevLen = prev.endFrame - prev.startFrame;
      const curLen = r.endFrame - r.startFrame;
      if (gapFrames <= 19 && prevLen < 460 && curLen < 240) {
        prev.endFrame = r.endFrame;
        continue;
      }
    }
    macroRanges.push({ ...r });
  }

  if (macroRanges.length === 0) {
    macroRanges.push({ startFrame: 0, endFrame: frameCount });
  }

  // Stage 2: Split long continuous macro sections at sustained acoustic/background regime shifts
  const subSections: Array<{ startFrame: number; endFrame: number }> = [];
  const winFrames = 100; // 1.0s sliding window
  const hopFrames = 25; // 0.25s hop

  for (const macro of macroRanges) {
    const macroLen = macro.endFrame - macro.startFrame;
    if (macroLen < 560) {
      subSections.push(macro);
      continue;
    }

    const winStats: Array<{ centerFrame: number; floorRms: number; centroidHz: number }> = [];
    for (let wf = macro.startFrame; wf + winFrames <= macro.endFrame; wf += hopFrames) {
      const sliceRms = Array.from(frameRms.subarray(wf, wf + winFrames)).sort((a, b) => a - b);
      const floorRms = sliceRms[Math.floor(sliceRms.length * 0.2)];
      const centerSample = Math.floor((wf + winFrames / 2) * frameLen);
      const fftStart = Math.max(0, Math.min(samples.length - 1024, centerSample - 512));
      const spec = computeMagnitudeSpectrum(
        samples.subarray(fftStart, Math.min(samples.length, fftStart + 1024)),
        hannWindow(1024),
        1024,
      );
      let cNum = 0;
      let cDen = 0;
      const hzPerBin = sampleRate / 1024;
      for (let b = 2; b < spec.length; b++) {
        const hz = b * hzPerBin;
        if (hz > 6000) break;
        const p = spec[b] * spec[b];
        cNum += hz * p;
        cDen += p;
      }
      const centroidHz = cDen > 1e-12 ? cNum / cDen : 500;
      winStats.push({ centerFrame: wf + Math.floor(winFrames / 2), floorRms, centroidHz });
    }

    const splitPoints: number[] = [macro.startFrame];
    for (let wi = 3; wi < winStats.length - 3; wi++) {
      const before = winStats.slice(Math.max(0, wi - 4), wi);
      const after = winStats.slice(wi, Math.min(winStats.length, wi + 4));
      const floorBefore = before.map((s) => s.floorRms).sort((a, b) => a - b)[
        Math.floor(before.length / 2)
      ];
      const floorAfter = after.map((s) => s.floorRms).sort((a, b) => a - b)[
        Math.floor(after.length / 2)
      ];
      const centBefore = before.map((s) => s.centroidHz).sort((a, b) => a - b)[
        Math.floor(before.length / 2)
      ];
      const centAfter = after.map((s) => s.centroidHz).sort((a, b) => a - b)[
        Math.floor(after.length / 2)
      ];

      const floorShift = Math.abs(
        Math.log(Math.max(1e-4, floorAfter) / Math.max(1e-4, floorBefore)),
      );
      const pitchShift = Math.abs(Math.log2(Math.max(60, centAfter) / Math.max(60, centBefore)));

      // Only split long continuous sections at genuine acoustic regime changes (avoid chopping mid-siren SFX bursts)
      if (floorShift > 0.56 || (pitchShift > 0.95 && floorShift > 0.22)) {
        const candidateFrame = winStats[wi].centerFrame;
        const lastSplit = splitPoints[splitPoints.length - 1];
        if (candidateFrame - lastSplit >= 320 && macro.endFrame - candidateFrame >= 200) {
          let minF = candidateFrame;
          let minR = Infinity;
          for (
            let sf = Math.max(macro.startFrame, candidateFrame - 15);
            sf <= Math.min(macro.endFrame - 1, candidateFrame + 15);
            sf++
          ) {
            if (frameRms[sf] < minR) {
              minR = frameRms[sf];
              minF = sf;
            }
          }
          splitPoints.push(minF);
        }
      }
    }
    splitPoints.push(macro.endFrame);

    for (let si = 0; si < splitPoints.length - 1; si++) {
      subSections.push({ startFrame: splitPoints[si], endFrame: splitPoints[si + 1] });
    }
  }

  // Stage 3: Within each section, run the 3-Stage Algorithmic Pipeline:
  // (1) REPET repeating background extraction -> (2) HPSS harmonic/percussive foreground split
  // -> (3) Common-Fate harmonic summation & pitch contour synthesis per isolated source.
  const computeRms = (buf: Float32Array): number => {
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
    return Math.sqrt(s / Math.max(1, buf.length));
  };

  const results: AnalyzedSegment[] = [];
  let seqIdx = 0;

  for (let secIdx = 0; secIdx < subSections.length; secIdx++) {
    const sec = subSections[secIdx];
    const startSample = sec.startFrame * frameLen;
    const endSample = Math.min(samples.length, sec.endFrame * frameLen);
    const secSamples = samples.slice(startSample, endSample);
    const secDur = secSamples.length / sampleRate;
    const secStartSec = startSample / sampleRate;

    const secRmsSorted = Array.from(frameRms.subarray(sec.startFrame, sec.endFrame)).sort(
      (a, b) => a - b,
    );
    const p10Amp = secRmsSorted[Math.floor(secRmsSorted.length * 0.1)] ?? 0;
    const floorAmp = secRmsSorted[Math.floor(secRmsSorted.length * 0.2)] ?? 0;
    const p90Amp = secRmsSorted[Math.floor(secRmsSorted.length * 0.9)] ?? 0;
    const hasContinuousFloor = p10Amp > Math.max(0.03, floorAmp * 0.55);
    const hasMixedBgAndFg =
      secDur >= 1.5 && hasContinuousFloor && floorAmp > 0.035 && p90Amp > floorAmp * 1.42;

    // Try REPET on sustained sections >= 1.5s that actually have a continuous background floor or strong stationary loop
    const repet = secDur >= 1.5 ? repetSeparate(secSamples, sampleRate) : null;
    const bgRms = repet?.detected ? computeRms(repet.background) : 0;
    const fgRms = repet?.detected ? computeRms(repet.foreground) : 0;
    const hasStationaryBg =
      repet !== null &&
      repet.detected &&
      bgRms > 0.02 &&
      fgRms > 0.018 &&
      ((p10Amp >= 0.048 && repet.confidence >= 0.055) ||
        (repet.confidence >= 0.135 && bgRms >= fgRms * 0.75));

    if (repet && hasStationaryBg) {
      // Stage 1 output: Isolated repeating background loop (capped around ~2.5s for crisp LFO/pattern fit)
      const bgSampleCap = Math.min(
        repet.background.length,
        Math.max(Math.round(sampleRate * 1.5), Math.round(repet.periodSec * sampleRate * 4)),
      );
      const bgClip = repet.background.slice(0, Math.min(repet.background.length, bgSampleCap));
      results.push(
        analyzeSingleSegment(
          {
            samples: bgClip,
            startSec: secStartSec,
            endSec: secStartSec + bgClip.length / sampleRate,
            silenceBeforeMs: 0,
          },
          sampleRate,
          seqIdx,
          timing,
          false,
          origin,
          `${batchPrefix}-${++seqIdx}`,
          `Sec ${secIdx + 1} · BG Loop REPET (${secStartSec.toFixed(1)}s)`,
        ),
      );

      // Segment the non-repeating REPET foreground by onset energy clusters
      let fgPeak = 0;
      for (let i = 0; i < repet.foreground.length; i++) {
        const a = Math.abs(repet.foreground[i]);
        if (a > fgPeak) fgPeak = a;
      }
      const fgGateDb = Math.max(-30, Math.min(-14, amplitudeToDbfs(fgPeak * 0.22)));
      const fgEvents = segmentAudioBuffer(repet.foreground, sampleRate, {
        adaptiveGate: false,
        silenceThresholdDbfs: fgGateDb,
        minSilenceGapMs: 55,
        minSegmentMs: 55,
      });

      const rankedEvents = fgEvents
        .map((ev) => ({ ev, rms: computeRms(ev.samples) }))
        .filter((x) => x.rms > Math.max(0.025, bgRms * 0.35))
        .sort((a, b) => b.rms * b.ev.samples.length - a.rms * a.ev.samples.length)
        .slice(0, 3)
        .sort((a, b) => a.ev.startSec - b.ev.startSec);

      let fgMelodyCount = 0;
      let fgBurstCount = 0;
      for (const { ev } of rankedEvents) {
        const evGlobalStart = secStartSec + ev.startSec;
        const hpss =
          ev.samples.length >= Math.round(sampleRate * 0.08)
            ? hpssSeparate(ev.samples)
            : {
                harmonic: ev.samples,
                percussive: new Float32Array(ev.samples.length),
                harmonicRatio: 1,
              };
        const hRms = computeRms(hpss.harmonic);
        const pRms = computeRms(hpss.percussive);

        // Stage 2 + 3: Emit Harmonic Melody vs Percussive Burst cleanly without duplicating a single tonal chirp
        if (hpss.harmonicRatio >= 0.54 || hRms >= pRms * 1.18) {
          fgMelodyCount++;
          results.push(
            analyzeSingleSegment(
              {
                samples: hpss.harmonicRatio >= 0.85 ? ev.samples : hpss.harmonic,
                startSec: evGlobalStart,
                endSec: evGlobalStart + ev.samples.length / sampleRate,
                silenceBeforeMs: 0,
              },
              sampleRate,
              seqIdx,
              timing,
              false,
              origin,
              `${batchPrefix}-${++seqIdx}`,
              `Sec ${secIdx + 1} · FG Melody ${fgMelodyCount} (${evGlobalStart.toFixed(1)}s)`,
            ),
          );
        } else if (hpss.harmonicRatio <= 0.34 || pRms >= hRms * 1.45) {
          fgBurstCount++;
          results.push(
            analyzeSingleSegment(
              {
                samples: hpss.harmonicRatio <= 0.15 ? ev.samples : hpss.percussive,
                startSec: evGlobalStart,
                endSec: evGlobalStart + ev.samples.length / sampleRate,
                silenceBeforeMs: 0,
              },
              sampleRate,
              seqIdx,
              timing,
              false,
              origin,
              `${batchPrefix}-${++seqIdx}`,
              `Sec ${secIdx + 1} · FG Burst ${fgBurstCount} (${evGlobalStart.toFixed(1)}s)`,
            ),
          );
        } else {
          if (hRms > 0.028) {
            fgMelodyCount++;
            results.push(
              analyzeSingleSegment(
                {
                  samples: hpss.harmonic,
                  startSec: evGlobalStart,
                  endSec: evGlobalStart + ev.samples.length / sampleRate,
                  silenceBeforeMs: 0,
                },
                sampleRate,
                seqIdx,
                timing,
                false,
                origin,
                `${batchPrefix}-${++seqIdx}`,
                `Sec ${secIdx + 1} · FG Melody ${fgMelodyCount} (${evGlobalStart.toFixed(1)}s)`,
              ),
            );
          }
          if (pRms > 0.032) {
            fgBurstCount++;
            results.push(
              analyzeSingleSegment(
                {
                  samples: hpss.percussive,
                  startSec: evGlobalStart,
                  endSec: evGlobalStart + ev.samples.length / sampleRate,
                  silenceBeforeMs: 0,
                },
                sampleRate,
                seqIdx,
                timing,
                false,
                origin,
                `${batchPrefix}-${++seqIdx}`,
                `Sec ${secIdx + 1} · FG Burst ${fgBurstCount} (${evGlobalStart.toFixed(1)}s)`,
              ),
            );
          }
        }
      }
      continue;
    }

    if (!hasMixedBgAndFg) {
      results.push(
        analyzeSingleSegment(
          {
            samples: secSamples,
            startSec: secStartSec,
            endSec: secStartSec + secDur,
            silenceBeforeMs: 0,
          },
          sampleRate,
          seqIdx,
          timing,
          false,
          origin,
          `${batchPrefix}-${++seqIdx}`,
          `Section ${secIdx + 1} (${secStartSec.toFixed(1)}s–${(secStartSec + secDur).toFixed(1)}s)`,
        ),
      );
      continue;
    }

    // Fallback when non-periodic continuous floor has overlaid foreground spikes:
    // Find quiet solo background span (<= floorAmp * 1.32) — prefer longest span >= 0.70s for clean LFO lock
    let bestQuietStart = -1;
    let bestQuietEnd = -1;
    let qStart = -1;
    for (let rf = sec.startFrame; rf < sec.endFrame; rf++) {
      if (frameRms[rf] <= floorAmp * 1.32) {
        if (qStart < 0) qStart = rf;
      } else {
        if (qStart >= 0 && rf - qStart > bestQuietEnd - bestQuietStart) {
          bestQuietStart = qStart;
          bestQuietEnd = rf;
        }
        qStart = -1;
      }
    }
    if (qStart >= 0 && sec.endFrame - qStart > bestQuietEnd - bestQuietStart) {
      bestQuietStart = qStart;
      bestQuietEnd = sec.endFrame;
    }

    if (bestQuietEnd - bestQuietStart < 70 && sec.endFrame - sec.startFrame >= 120) {
      const scanLen = 110;
      let lowestBurstFrac = Infinity;
      for (let sf = sec.startFrame; sf + scanLen <= sec.endFrame; sf += 10) {
        let loud = 0;
        for (let k = sf; k < sf + scanLen; k++) {
          if (frameRms[k] > floorAmp * 1.38) loud++;
        }
        if (loud < lowestBurstFrac) {
          lowestBurstFrac = loud;
          bestQuietStart = sf;
          bestQuietEnd = sf + scanLen;
        }
      }
    }

    if (bestQuietEnd - bestQuietStart >= 45) {
      const padF = Math.min(6, Math.floor((bestQuietEnd - bestQuietStart) / 6));
      const qS = (bestQuietStart + padF) * frameLen;
      const qE = Math.min(samples.length, (bestQuietEnd - padF) * frameLen);
      results.push(
        analyzeSingleSegment(
          {
            samples: samples.slice(qS, qE),
            startSec: qS / sampleRate,
            endSec: qE / sampleRate,
            silenceBeforeMs: 0,
          },
          sampleRate,
          seqIdx,
          timing,
          false,
          origin,
          `${batchPrefix}-${++seqIdx}`,
          `Sec ${secIdx + 1} · BG Solo (${(qS / sampleRate).toFixed(1)}s)`,
        ),
      );
    }

    const burstRaw: Array<{ sF: number; eF: number; peak: number }> = [];
    let bStart = -1;
    let bPeak = 0;
    for (let rf = sec.startFrame; rf < sec.endFrame; rf++) {
      if (frameRms[rf] > floorAmp * 1.45) {
        if (bStart < 0) {
          bStart = rf;
          bPeak = frameRms[rf];
        } else if (frameRms[rf] > bPeak) {
          bPeak = frameRms[rf];
        }
      } else if (bStart >= 0) {
        if (rf - bStart >= 4) {
          burstRaw.push({ sF: bStart, eF: rf, peak: bPeak });
        }
        bStart = -1;
      }
    }
    if (bStart >= 0 && sec.endFrame - bStart >= 4) {
      burstRaw.push({ sF: bStart, eF: sec.endFrame, peak: bPeak });
    }

    const mergedBursts: typeof burstRaw = [];
    for (const b of burstRaw) {
      const prev = mergedBursts[mergedBursts.length - 1];
      if (prev && b.sF - prev.eF <= 12) {
        prev.eF = b.eF;
        prev.peak = Math.max(prev.peak, b.peak);
      } else {
        mergedBursts.push({ ...b });
      }
    }

    const pickedBursts = mergedBursts
      .sort((a, b) => b.peak * (b.eF - b.sF) - a.peak * (a.eF - a.sF))
      .slice(0, 2)
      .sort((a, b) => a.sF - b.sF);

    for (let bi = 0; bi < pickedBursts.length; bi++) {
      const b = pickedBursts[bi];
      const padSamples = Math.round(sampleRate * 0.015);
      const bS = Math.max(0, b.sF * frameLen - padSamples);
      const bE = Math.min(samples.length, b.eF * frameLen + padSamples);
      const bClip = samples.slice(bS, bE);
      const hpss = bClip.length >= Math.round(sampleRate * 0.08) ? hpssSeparate(bClip) : null;
      const emitHarm = hpss && hpss.harmonicRatio >= 0.4;
      results.push(
        analyzeSingleSegment(
          {
            samples: hpss ? (emitHarm ? hpss.harmonic : hpss.percussive) : bClip,
            startSec: bS / sampleRate,
            endSec: bE / sampleRate,
            silenceBeforeMs: 0,
          },
          sampleRate,
          seqIdx,
          timing,
          false,
          origin,
          `${batchPrefix}-${++seqIdx}`,
          `Sec ${secIdx + 1} · FG ${emitHarm ? "Melody" : "SFX"} ${bi + 1} (${(bS / sampleRate).toFixed(1)}s)`,
        ),
      );
    }
  }

  return results.slice(0, 48);
}

/**
 * Extracts a user-selected [startSec, endSec] time region from an existing segment as a fresh Cue.
 */
export function extractTimeSliceAsSegment(
  parentSeg: AnalyzedSegment,
  sliceStartSec: number,
  sliceEndSec: number,
  timing: TimingConfig,
  uniqueSuffix: string,
): AnalyzedSegment | null {
  const s0 = Math.max(0, Math.min(parentSeg.durationSec, sliceStartSec));
  const s1 = Math.max(0, Math.min(parentSeg.durationSec, sliceEndSec));
  if (s1 - s0 < 0.025) return null;
  const idx0 = Math.max(0, Math.floor(s0 * parentSeg.sampleRate));
  const idx1 = Math.min(parentSeg.samples.length, Math.ceil(s1 * parentSeg.sampleRate));
  if (idx1 - idx0 < 128) return null;

  return analyzeSingleSegment(
    {
      samples: parentSeg.samples.slice(idx0, idx1),
      startSec: parentSeg.startSec + s0,
      endSec: parentSeg.startSec + s1,
      silenceBeforeMs: 0,
    },
    parentSeg.sampleRate,
    0,
    timing,
    false,
    parentSeg.origin,
    uniqueSuffix,
    `${parentSeg.label} [${s0.toFixed(2)}s–${s1.toFixed(2)}s]`,
  );
}

/**
 * Extracts a single isolated frequency track from a sequence cue into its own standalone Cue.
 */
export function extractTrackAsSegment(
  parentSeg: AnalyzedSegment,
  trackId: string,
  timing: TimingConfig,
  uniqueSuffix: string,
  renderedMonoPcm: Float32Array,
): AnalyzedSegment | null {
  if (parentSeg.asset.kind !== "sequence") return null;
  const targetTrack = parentSeg.asset.tracks.find((t) => t.id === trackId);
  if (!targetTrack) return null;

  const waveRef = targetTrack.wave;
  const customWaves: Record<string, readonly number[]> = {};
  const harmonicWaves: Record<string, HarmonicWaveSpec> = {};
  if (parentSeg.asset.customWaves?.[waveRef]) {
    customWaves[waveRef] = parentSeg.asset.customWaves[waveRef];
  }
  if (parentSeg.asset.harmonicWaves?.[waveRef]) {
    harmonicWaves[waveRef] = parentSeg.asset.harmonicWaves[waveRef];
  }

  const soloAsset: SoundSequenceAsset = {
    version: 1,
    id: `extracted-${uniqueSuffix}`,
    name: `${parentSeg.label} · ${targetTrack.name ?? targetTrack.id}`,
    kind: "sequence",
    durationSec: parentSeg.asset.durationSec,
    scalable: parentSeg.asset.scalable,
    timing: parentSeg.asset.timing,
    ...(Object.keys(customWaves).length > 0 ? { customWaves } : {}),
    ...(Object.keys(harmonicWaves).length > 0 ? { harmonicWaves } : {}),
    tracks: [targetTrack],
  };

  return createSegmentFromSoundAsset(
    soloAsset,
    renderedMonoPcm,
    parentSeg.sampleRate,
    "json_import",
    timing,
    soloAsset.id,
  );
}

/**
 * Hydrates a cue directly from a validated SoundAsset (imported .sound.json),
 * preserving its exact SoundAsset definition while computing waveform/spectrum diagnostics.
 */
export function createSegmentFromSoundAsset(
  asset: SoundAsset,
  samples: Float32Array,
  sampleRate: number,
  origin: "json_import",
  timing: TimingConfig,
  uniqueId?: string,
): AnalyzedSegment {
  const rawDurationSec = samples.length / sampleRate;
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
    sumSq += samples[i] * samples[i];
  }
  const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
  const { frames, noiseSpans, noiseRatio, meanFlatness } = extractPitchFrames(samples, sampleRate);
  const wavetable = analyzeWavetable(samples, sampleRate, frames);

  const lfoPeriod =
    asset.kind === "loop" && asset.loopMode === "lfo" && asset.lfo
      ? (asset.lfo.periodSec ?? (asset.lfo.rateHz ? 1 / asset.lfo.rateHz : rawDurationSec))
      : undefined;

  const baseSec = asset.kind === "sequence" ? asset.durationSec : (lfoPeriod ?? rawDurationSec);
  const assetTiming: TimingConfig = asset.timing
    ? {
        mode: asset.timing.lockToFps === false ? "variable" : "fixed",
        fpsBasis: asset.timing.fpsBasis,
        snapToFrame: timing.snapToFrame,
      }
    : timing;
  const quantization = computeQuantizationMetrics(baseSec, assetTiming);

  return {
    id: uniqueId ?? `${origin}-${asset.id}`,
    label: asset.name,
    origin,
    exported: false,
    defaultLoop: asset.kind === "loop",
    samples,
    sampleRate,
    startSec: 0,
    endSec: Number(rawDurationSec.toFixed(4)),
    durationSec: Number(rawDurationSec.toFixed(4)),
    silenceBeforeMs: 0,
    peakDbfs: Number(amplitudeToDbfs(peak).toFixed(1)),
    rmsDbfs: Number(amplitudeToDbfs(rms).toFixed(1)),
    isBroadbandNoise: false,
    noiseRatio: Number(noiseRatio.toFixed(3)),
    meanFlatness: Number(meanFlatness.toFixed(3)),
    noiseSpans,
    pitchFrames: frames,
    wavetable,
    detectedClassification:
      asset.kind === "loop" ? (asset.loopMode === "lfo" ? "lfo_loop" : "pattern_loop") : "sequence",
    lfoDiagnostics:
      asset.kind === "loop" && asset.loopMode === "lfo" && asset.lfo && lfoPeriod
        ? {
            periodSec: lfoPeriod,
            rateHz: 1 / lfoPeriod,
            loHz: asset.lfo.loHz,
            hiHz: asset.lfo.hiHz,
            shape: asset.lfo.shape,
            autocorrPeak: 1,
          }
        : undefined,
    quantization,
    asset,
  };
}

/**
 * Re-applies TimingConfig (Variable vs Fixed Rate, FPS basis, Snap-to-Frame) or
 * custom wavetable override to an already analyzed segment without re-running FFT.
 */
export function updateSegmentTimingAndWave(
  seg: AnalyzedSegment,
  timing: TimingConfig,
  waveOverride?: WaveRef | "auto",
): AnalyzedSegment {
  const customWaveKey = getCustomWaveKey(seg.id);
  const existingWave = seg.asset.kind === "loop" ? seg.asset.wave : seg.asset.tracks[0]?.wave;
  const resolvedWave: WaveRef =
    waveOverride === "auto"
      ? seg.wavetable.useCustomWave
        ? customWaveKey
        : seg.wavetable.bestWave
      : !waveOverride
        ? (existingWave ?? (seg.wavetable.useCustomWave ? customWaveKey : seg.wavetable.bestWave))
        : waveOverride;

  const needsPrimaryCustom = resolvedWave === customWaveKey;

  if (seg.asset.kind === "loop" && seg.asset.loopMode === "lfo" && seg.asset.lfo) {
    const rawPeriod =
      seg.lfoDiagnostics?.periodSec ??
      seg.asset.lfo.periodSec ??
      (seg.asset.lfo.rateHz ? 1 / seg.asset.lfo.rateHz : 0.4);
    const quantization = computeQuantizationMetrics(rawPeriod, timing);
    const effectivePeriod =
      timing.mode === "fixed" && timing.snapToFrame ? quantization.snappedSec : rawPeriod;

    const updated: SoundLoopAsset = {
      ...seg.asset,
      wave: resolvedWave,
      timing: {
        fpsBasis: timing.fpsBasis,
        lockToFps: timing.mode === "fixed",
      },
      lfo: {
        ...seg.asset.lfo,
        periodSec: Number(effectivePeriod.toFixed(5)),
        rateHz: Number((1 / effectivePeriod).toFixed(4)),
        framesPerCycle: timing.mode === "fixed" ? quantization.framesCount : undefined,
      },
    };
    if (updated.lfo && updated.lfo.framesPerCycle === undefined) {
      delete updated.lfo.framesPerCycle;
    }
    if (needsPrimaryCustom) {
      updated.customWaves = { [customWaveKey]: seg.wavetable.extractedTable32 };
      if (seg.wavetable.extractedHarmonicSpec) {
        updated.harmonicWaves = { [customWaveKey]: seg.wavetable.extractedHarmonicSpec };
      }
    } else if (!seg.asset.customWaves?.[resolvedWave] && !seg.asset.harmonicWaves?.[resolvedWave]) {
      delete updated.customWaves;
      delete updated.harmonicWaves;
    }
    return { ...seg, quantization, asset: updated };
  }

  if (seg.asset.kind === "sequence") {
    const baseDur = seg.origin === "json_import" ? seg.asset.durationSec : seg.durationSec;
    const quantization = computeQuantizationMetrics(baseDur, timing);
    const effectiveDuration =
      timing.mode === "fixed" && timing.snapToFrame ? quantization.snappedSec : baseDur;

    const updatedTracks = seg.asset.tracks.map((tr, ti) => ({
      ...tr,
      wave: ti === 0 && waveOverride !== undefined ? resolvedWave : tr.wave,
      events: tr.events.map((evt) => {
        const baseDelay = evt.delaySec ?? 0;
        const delayFrames = Math.max(0, Math.round(baseDelay * timing.fpsBasis));
        const nextDelay =
          timing.mode === "fixed" && timing.snapToFrame
            ? Number((delayFrames / timing.fpsBasis).toFixed(5))
            : baseDelay;
        const copy: SoundSequenceEvent = {
          ...evt,
          delaySec: nextDelay,
        };
        if (timing.mode === "fixed") {
          copy.delayFrames = delayFrames;
        } else {
          delete copy.delayFrames;
        }
        return copy;
      }),
    }));

    const referencedWaves = new Set(updatedTracks.map((t) => t.wave));
    const nextCustomWaves: Record<string, readonly number[]> = {};
    const nextHarmonicWaves: Record<string, HarmonicWaveSpec> = {};
    for (const wKey of referencedWaves) {
      if (wKey === customWaveKey) {
        nextCustomWaves[wKey] = seg.wavetable.extractedTable32;
        if (seg.wavetable.extractedHarmonicSpec) {
          nextHarmonicWaves[wKey] = seg.wavetable.extractedHarmonicSpec;
        }
      } else {
        if (seg.asset.customWaves?.[wKey]) nextCustomWaves[wKey] = seg.asset.customWaves[wKey];
        if (seg.asset.harmonicWaves?.[wKey])
          nextHarmonicWaves[wKey] = seg.asset.harmonicWaves[wKey];
      }
    }

    const updated: SoundSequenceAsset = {
      ...seg.asset,
      durationSec: Math.max(0.02, Number(effectiveDuration.toFixed(5))),
      timing: {
        fpsBasis: timing.fpsBasis,
        lockToFps: timing.mode === "fixed",
        ...(timing.mode === "fixed" ? { durationFrames: quantization.framesCount } : {}),
      },
      tracks: updatedTracks,
    };
    if (Object.keys(nextCustomWaves).length > 0) {
      updated.customWaves = nextCustomWaves;
    } else {
      delete updated.customWaves;
    }
    if (Object.keys(nextHarmonicWaves).length > 0) {
      updated.harmonicWaves = nextHarmonicWaves;
    } else {
      delete updated.harmonicWaves;
    }
    return { ...seg, quantization, asset: updated };
  }

  return seg;
}
