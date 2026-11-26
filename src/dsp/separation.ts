import { fftInPlace, hannWindow, ifftInPlace } from "./fft";

export interface StftData {
  fftSize: number;
  hopSize: number;
  sampleLength: number;
  frameCount: number;
  binCount: number;
  win: Float32Array;
  real: Float32Array[];
  imag: Float32Array[];
  mag: Float32Array[];
}

/**
 * Computes Hann-windowed STFT frames preserving full complex spectra for phase-accurate
 * weighted overlap-add (WOLA) inverse reconstruction.
 */
export function computeStft(samples: Float32Array, fftSize = 1024, hopSize = 256): StftData {
  const win = hannWindow(fftSize);
  const binCount = (fftSize >> 1) + 1;
  const frameCount = Math.max(1, Math.ceil((samples.length + fftSize) / hopSize));
  const half = fftSize >> 1;

  const real: Float32Array[] = Array.from({ length: frameCount });
  const imag: Float32Array[] = Array.from({ length: frameCount });
  const mag: Float32Array[] = Array.from({ length: frameCount });

  for (let f = 0; f < frameCount; f++) {
    const re = new Float32Array(fftSize);
    const im = new Float32Array(fftSize);
    const start = f * hopSize - half;
    for (let i = 0; i < fftSize; i++) {
      const idx = start + i;
      if (idx >= 0 && idx < samples.length) {
        re[i] = samples[idx] * win[i];
      }
    }
    fftInPlace(re, im);

    const m = new Float32Array(binCount);
    for (let k = 0; k < binCount; k++) {
      m[k] = Math.hypot(re[k], im[k]);
    }
    real[f] = re;
    imag[f] = im;
    mag[f] = m;
  }

  return {
    fftSize,
    hopSize,
    sampleLength: samples.length,
    frameCount,
    binCount,
    win,
    real,
    imag,
    mag,
  };
}

/**
 * Applies a time-frequency mask `[frame][bin]` (`0..1`) to an STFT and synthesizes PCM via
 * Hann WOLA (COLA-normalized by window squared sum).
 */
export function reconstructMaskedStft(stft: StftData, mask: Float32Array[]): Float32Array {
  const { fftSize, hopSize, sampleLength, frameCount, binCount, win, real, imag } = stft;
  const out = new Float32Array(sampleLength);
  const normAcc = new Float32Array(sampleLength);
  const half = fftSize >> 1;
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);

  for (let f = 0; f < frameCount; f++) {
    const fRe = real[f];
    const fIm = imag[f];
    const fMask = mask[f];

    re[0] = fRe[0] * fMask[0];
    im[0] = fIm[0] * fMask[0];
    for (let k = 1; k < binCount - 1; k++) {
      const g = fMask[k];
      const mr = fRe[k] * g;
      const mi = fIm[k] * g;
      re[k] = mr;
      im[k] = mi;
      // Conjugate mirror symmetry for real output
      re[fftSize - k] = mr;
      im[fftSize - k] = -mi;
    }
    const nyq = binCount - 1;
    re[nyq] = fRe[nyq] * fMask[nyq];
    im[nyq] = fIm[nyq] * fMask[nyq];

    ifftInPlace(re, im);

    const start = f * hopSize - half;
    for (let i = 0; i < fftSize; i++) {
      const dst = start + i;
      if (dst >= 0 && dst < sampleLength) {
        const w = win[i];
        out[dst] += re[i] * w;
        normAcc[dst] += w * w;
      }
    }
  }

  for (let i = 0; i < sampleLength; i++) {
    if (normAcc[i] > 1e-6) {
      out[i] /= normAcc[i];
    }
  }
  return out;
}

function medianInPlace(arr: Float32Array, len: number): number {
  if (len <= 0) return 0;
  for (let i = 1; i < len; i++) {
    const key = arr[i];
    let j = i - 1;
    while (j >= 0 && arr[j] > key) {
      arr[j + 1] = arr[j];
      j--;
    }
    arr[j + 1] = key;
  }
  const mid = len >> 1;
  if ((len & 1) === 1) return arr[mid];
  return 0.5 * (arr[mid - 1] + arr[mid]);
}

export interface RepetResult {
  detected: boolean;
  periodFrames: number;
  periodSec: number;
  confidence: number;
  background: Float32Array;
  foreground: Float32Array;
}

/**
 * Stage 1 (REPET — Repeating Pattern Extraction Technique):
 * Estimates repeating loop lag via spectrogram beat-spectrum autocorrelation, builds a
 * repeating background model via phase-aligned median across cycles, and applies a soft
 * Wiener time-frequency mask to separate repeating background loops from sparse/non-repeating events.
 */
export function repetSeparate(
  samples: Float32Array,
  sampleRate: number,
  options?: { minPeriodSec?: number; maxPeriodSec?: number; fftSize?: number; hopSize?: number },
): RepetResult {
  const fftSize = options?.fftSize ?? 1024;
  const hopSize = options?.hopSize ?? 256;
  const stft = computeStft(samples, fftSize, hopSize);
  const { frameCount, binCount, mag } = stft;
  const secPerFrame = hopSize / sampleRate;

  const minLag = Math.max(4, Math.round((options?.minPeriodSec ?? 0.14) / secPerFrame));
  const maxLag = Math.min(
    Math.floor(frameCount / 2.2),
    Math.round((options?.maxPeriodSec ?? 1.8) / secPerFrame),
  );

  if (maxLag <= minLag + 2 || frameCount < 16) {
    return {
      detected: false,
      periodFrames: 0,
      periodSec: 0,
      confidence: 0,
      background: new Float32Array(samples.length),
      foreground: samples.slice(),
    };
  }

  // Focus periodicity matching on 80 Hz .. 5500 Hz where melodic/siren loops live
  const hzPerBin = sampleRate / fftSize;
  const minBin = Math.max(1, Math.floor(80 / hzPerBin));
  const maxBin = Math.min(binCount - 1, Math.ceil(5500 / hzPerBin));
  const usedBins = Math.max(1, maxBin - minBin + 1);

  // Compress magnitude (log1p power) & L2-normalize each frame so loud bursts don't dominate similarity
  const frameNorm: Float32Array[] = Array.from({ length: frameCount });
  for (let f = 0; f < frameCount; f++) {
    const vec = new Float32Array(usedBins);
    let sq = 0;
    for (let b = 0; b < usedBins; b++) {
      const v = Math.log1p(mag[f][minBin + b] * 8);
      vec[b] = v;
      sq += v * v;
    }
    const inv = sq > 1e-10 ? 1 / Math.sqrt(sq) : 0;
    if (inv > 0) {
      for (let b = 0; b < usedBins; b++) vec[b] *= inv;
    }
    frameNorm[f] = vec;
  }

  // Fast coarse + fine beat spectrum B[lag] with frame stride
  const frameStride = frameCount > 1200 ? 3 : frameCount > 500 ? 2 : 1;
  const lagStep = maxLag - minLag > 180 ? 2 : 1;
  const evalLag = (lag: number): number => {
    let sumSim = 0;
    let count = 0;
    const limit = frameCount - lag;
    for (let f = 0; f < limit; f += frameStride) {
      const a = frameNorm[f];
      const b = frameNorm[f + lag];
      let dot = 0;
      for (let k = 0; k < usedBins; k++) dot += a[k] * b[k];
      sumSim += dot;
      count++;
    }
    return count > 0 ? sumSim / count : 0;
  };

  const beatSpec = new Float32Array(maxLag + 1);
  let meanBeat = 0;
  let beatCount = 0;
  for (let lag = minLag; lag <= maxLag; lag += lagStep) {
    const score = evalLag(lag);
    beatSpec[lag] = score;
    meanBeat += score;
    beatCount++;
  }
  if (lagStep > 1) {
    for (let lag = minLag + 1; lag < maxLag; lag += 2) {
      beatSpec[lag] = 0.5 * (beatSpec[lag - 1] + beatSpec[Math.min(maxLag, lag + 1)]);
    }
  }
  meanBeat /= Math.max(1, beatCount);

  let bestLag = minLag;
  let bestScore = -1;
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (beatSpec[lag] >= beatSpec[lag - 1] && beatSpec[lag] >= beatSpec[lag + 1]) {
      if (beatSpec[lag] > bestScore) {
        bestScore = beatSpec[lag];
        bestLag = lag;
      }
    }
  }
  // Exact lag refinement around coarse peak
  if (lagStep > 1 || frameStride > 1) {
    let refinedLag = bestLag;
    let refinedScore = -1;
    for (let lag = Math.max(minLag, bestLag - 2); lag <= Math.min(maxLag, bestLag + 2); lag++) {
      const s = evalLag(lag);
      beatSpec[lag] = s;
      if (s > refinedScore) {
        refinedScore = s;
        refinedLag = lag;
      }
    }
    bestLag = refinedLag;
    bestScore = refinedScore;
  }

  // If sub-harmonic half-period is almost equally strong, prefer the shorter fundamental loop period
  const halfLag = Math.round(bestLag / 2);
  if (halfLag >= minLag && beatSpec[halfLag] > bestScore * 0.93) {
    bestLag = halfLag;
    bestScore = beatSpec[halfLag];
  }

  const confidence = Math.max(0, bestScore - meanBeat);
  if (bestScore < 0.72 || confidence < 0.045) {
    return {
      detected: false,
      periodFrames: 0,
      periodSec: 0,
      confidence,
      background: new Float32Array(samples.length),
      foreground: samples.slice(),
    };
  }

  // Build repeating spectrogram model R[r][k] using phase-aligned median across cycles
  const numCycles = Math.ceil(frameCount / bestLag);
  const scratch = new Float32Array(numCycles);
  const repeatingModel: Float32Array[] = Array.from(
    { length: bestLag },
    () => new Float32Array(binCount),
  );

  for (let r = 0; r < bestLag; r++) {
    const rModel = repeatingModel[r];
    for (let k = 0; k < binCount; k++) {
      let n = 0;
      for (let idx = r; idx < frameCount; idx += bestLag) {
        scratch[n++] = mag[idx][k];
      }
      rModel[k] = n > 0 ? medianInPlace(scratch, n) : 0;
    }
  }

  // Compute soft Wiener repeating mask M_bg & residual foreground mask M_fg = 1 - M_bg
  const bgMask: Float32Array[] = Array.from({ length: frameCount });
  const fgMask: Float32Array[] = Array.from({ length: frameCount });
  const eps = 1e-12;

  for (let f = 0; f < frameCount; f++) {
    const rModel = repeatingModel[f % bestLag];
    const fMag = mag[f];
    const mb = new Float32Array(binCount);
    const mf = new Float32Array(binCount);
    for (let k = 0; k < binCount; k++) {
      const s = fMag[k];
      const bgFloor = rModel[k] * 1.08;
      const w = Math.min(s, bgFloor);
      const fgMag = Math.max(0, s - bgFloor);
      const w2 = w * w;
      const fg2 = fgMag * fgMag;
      const m = w2 / (w2 + fg2 + eps);
      mb[k] = m;
      mf[k] = 1 - m;
    }
    bgMask[f] = mb;
    fgMask[f] = mf;
  }

  const background = reconstructMaskedStft(stft, bgMask);
  const foreground = reconstructMaskedStft(stft, fgMask);

  return {
    detected: true,
    periodFrames: bestLag,
    periodSec: bestLag * secPerFrame,
    confidence,
    background,
    foreground,
  };
}

export interface HpssResult {
  harmonic: Float32Array;
  percussive: Float32Array;
  harmonicRatio: number;
}

/**
 * Stage 2 (HPSS — Harmonic-Percussive Source Separation):
 * Applies horizontal (time) median filtering to isolate melodic/sustained ridges and
 * vertical (frequency) median filtering to isolate short broadband percussive spikes,
 * reconstructing both streams cleanly via Wiener soft masking.
 */
export function hpssSeparate(
  samples: Float32Array,
  options?: { fftSize?: number; hopSize?: number; timeKernel?: number; freqKernel?: number },
): HpssResult {
  const fftSize = options?.fftSize ?? 1024;
  const hopSize = options?.hopSize ?? 256;
  const timeKernel = options?.timeKernel ?? 13; // ~70ms at 48kHz/256 hop so fast staccato notes stay harmonic
  const freqKernel = options?.freqKernel ?? 15; // ~700Hz vertical span for broadband bursts

  const stft = computeStft(samples, fftSize, hopSize);
  const { frameCount, binCount, mag } = stft;
  if (frameCount < 3) {
    return {
      harmonic: samples.slice(),
      percussive: new Float32Array(samples.length),
      harmonicRatio: 1,
    };
  }

  const halfT = timeKernel >> 1;
  const halfF = freqKernel >> 1;
  const scratchT = new Float32Array(timeKernel);
  const scratchF = new Float32Array(freqKernel);

  const maskH: Float32Array[] = Array.from({ length: frameCount });
  const maskP: Float32Array[] = Array.from({ length: frameCount });
  const eps = 1e-12;
  let totalH = 0;
  let totalP = 0;

  for (let f = 0; f < frameCount; f++) {
    const mh = new Float32Array(binCount);
    const mp = new Float32Array(binCount);
    const fMag = mag[f];

    for (let k = 0; k < binCount; k++) {
      // Horizontal median across time
      let nt = 0;
      const t0 = Math.max(0, f - halfT);
      const t1 = Math.min(frameCount - 1, f + halfT);
      for (let ti = t0; ti <= t1; ti++) {
        scratchT[nt++] = mag[ti][k];
      }
      const hVal = medianInPlace(scratchT, nt);

      // Vertical median across frequency
      let nf = 0;
      const k0 = Math.max(0, k - halfF);
      const k1 = Math.min(binCount - 1, k + halfF);
      for (let ki = k0; ki <= k1; ki++) {
        scratchF[nf++] = fMag[ki];
      }
      const pVal = medianInPlace(scratchF, nf);

      const h2 = hVal * hVal;
      const p2 = pVal * pVal;
      const wh = h2 / (h2 + p2 + eps);
      mh[k] = wh;
      mp[k] = 1 - wh;
      totalH += fMag[k] * wh;
      totalP += fMag[k] * (1 - wh);
    }

    maskH[f] = mh;
    maskP[f] = mp;
  }

  const harmonic = reconstructMaskedStft(stft, maskH);
  const percussive = reconstructMaskedStft(stft, maskP);
  const harmonicRatio = totalH / Math.max(1e-9, totalH + totalP);

  return { harmonic, percussive, harmonicRatio };
}
