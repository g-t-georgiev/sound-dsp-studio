/**
 * Fast Radix-2 Cooley-Tukey FFT and spectral utilities for client-side DSP.
 */

export function hannWindow(length: number): Float32Array {
  const win = new Float32Array(length);
  if (length <= 1) {
    win.fill(1);
    return win;
  }
  const factor = (2 * Math.PI) / (length - 1);
  for (let i = 0; i < length; i++) {
    win[i] = 0.5 * (1 - Math.cos(factor * i));
  }
  return win;
}

interface FftTables {
  bitRev: Uint32Array;
  cos: Float32Array;
  sin: Float32Array;
}

const fftTableCache = new Map<number, FftTables>();

function getFftTables(n: number): FftTables {
  let cached = fftTableCache.get(n);
  if (cached) return cached;

  const bitRev = new Uint32Array(n);
  let j = 0;
  for (let i = 0; i < n; i++) {
    bitRev[i] = j;
    let m = n >> 1;
    while (m >= 1 && j >= m) {
      j -= m;
      m >>= 1;
    }
    j += m;
  }

  // Pack twiddles sequentially by butterfly stage (total n - 1 entries)
  const cos = new Float32Array(n);
  const sin = new Float32Array(n);
  let offset = 0;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angleStep = (-2 * Math.PI) / size;
    for (let k = 0; k < half; k++) {
      const ang = angleStep * k;
      cos[offset + k] = Math.cos(ang);
      sin[offset + k] = Math.sin(ang);
    }
    offset += half;
  }

  cached = { bitRev, cos, sin };
  fftTableCache.set(n, cached);
  return cached;
}

export function fftInPlace(real: Float32Array, imag: Float32Array): void {
  const n = real.length;
  if (n <= 1) return;

  const { bitRev, cos, sin } = getFftTables(n);

  // Bit-reversal permutation
  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (i < j) {
      const tr = real[i];
      real[i] = real[j];
      real[j] = tr;
      const ti = imag[i];
      imag[i] = imag[j];
      imag[j] = ti;
    }
  }

  // Butterfly stages using precomputed twiddle factors
  let offset = 0;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const wReal = cos[offset + k];
        const wImag = sin[offset + k];
        const idx1 = start + k;
        const idx2 = idx1 + half;
        const r2 = real[idx2];
        const i2 = imag[idx2];
        const tReal = wReal * r2 - wImag * i2;
        const tImag = wReal * i2 + wImag * r2;

        real[idx2] = real[idx1] - tReal;
        imag[idx2] = imag[idx1] - tImag;
        real[idx1] += tReal;
        imag[idx1] += tImag;
      }
    }
    offset += half;
  }
}

export function ifftInPlace(real: Float32Array, imag: Float32Array): void {
  const n = real.length;
  if (n <= 1) return;
  for (let i = 0; i < n; i++) {
    imag[i] = -imag[i];
  }
  fftInPlace(real, imag);
  const invN = 1 / n;
  for (let i = 0; i < n; i++) {
    real[i] *= invN;
    imag[i] = -imag[i] * invN;
  }
}

export function computeMagnitudeSpectrumInto(
  frame: Float32Array,
  window: Float32Array,
  fftSize: number,
  realScratch: Float32Array,
  imagScratch: Float32Array,
  magOut?: Float32Array,
): Float32Array {
  realScratch.fill(0);
  imagScratch.fill(0);
  const copyLen = Math.min(frame.length, window.length, fftSize);
  for (let i = 0; i < copyLen; i++) {
    realScratch[i] = frame[i] * window[i];
  }
  fftInPlace(realScratch, imagScratch);
  const bins = fftSize >> 1;
  const mag = magOut ?? new Float32Array(bins);
  const norm = 2 / fftSize;
  for (let k = 0; k < bins; k++) {
    mag[k] = Math.hypot(realScratch[k], imagScratch[k]) * norm;
  }
  return mag;
}

export function computeMagnitudeSpectrum(
  frame: Float32Array,
  window: Float32Array,
  fftSize: number,
): Float32Array {
  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);
  return computeMagnitudeSpectrumInto(frame, window, fftSize, real, imag);
}

/**
 * Computes zero-phase (FFT-shifted) complex spectrum normalized by window sum so
 * harmonic phases around the window center remain coherent across harmonics.
 */
export function computeCenteredComplexSpectrum(
  frame: Float32Array,
  window: Float32Array,
  fftSize: number,
): { real: Float32Array; imag: Float32Array; mag: Float32Array } {
  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);
  const len = Math.min(frame.length, window.length, fftSize);
  const half = len >> 1;
  let winSum = 0;
  for (let i = 0; i < len; i++) {
    const v = frame[i] * window[i];
    winSum += window[i];
    // FFT-shift: index half maps to bin-aligned t=0
    const dst = (i - half + fftSize) & (fftSize - 1);
    real[dst] = v;
  }
  fftInPlace(real, imag);
  const bins = fftSize >> 1;
  const mag = new Float32Array(bins);
  const norm = winSum > 1e-9 ? 2 / winSum : 2 / fftSize;
  for (let k = 0; k < bins; k++) {
    real[k] *= norm;
    imag[k] *= norm;
    mag[k] = Math.hypot(real[k], imag[k]);
  }
  return { real, imag, mag };
}

/**
 * Wiener Spectral Flatness in [0, 1].
 * Pure tones approach 0; broadband white/pink noise approaches 0.5 - 1.0.
 */
export function spectralFlatness(mag: Float32Array, minBin = 2, maxBin?: number): number {
  const end = Math.min(mag.length, maxBin ?? mag.length);
  if (end <= minBin) return 0;
  let logSum = 0;
  let arithSum = 0;
  let rawPowerSum = 0;
  const count = end - minBin;
  const eps = 1e-12;
  for (let i = minBin; i < end; i++) {
    const raw = mag[i] * mag[i];
    const p = raw + eps;
    rawPowerSum += raw;
    logSum += Math.log(p);
    arithSum += p;
  }
  // Test the un-padded power: summing `eps` terms can round arithMean just above
  // eps, which used to make an all-zero (silent) spectrum score as maximally flat.
  if (rawPowerSum / count <= eps) return 0;
  const geoMean = Math.exp(logSum / count);
  const arithMean = arithSum / count;
  return Math.max(0, Math.min(1, geoMean / arithMean));
}

export function parabolicBinInterpolate(mag: Float32Array, bin: number): number {
  if (bin <= 0 || bin >= mag.length - 1) return bin;
  const alpha = mag[bin - 1];
  const beta = mag[bin];
  const gamma = mag[bin + 1];
  const denom = alpha - 2 * beta + gamma;
  if (Math.abs(denom) < 1e-12) return bin;
  const delta = (0.5 * (alpha - gamma)) / denom;
  return bin + Math.max(-0.5, Math.min(0.5, delta));
}
