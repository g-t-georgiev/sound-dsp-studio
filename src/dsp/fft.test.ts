import { describe, expect, it } from "vite-plus/test";
import { seededRandom, sine } from "../test/fixtures";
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

function naiveDft(re: Float32Array, im: Float32Array): { re: Float64Array; im: Float64Array } {
  const n = re.length;
  const outRe = new Float64Array(n);
  const outIm = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    for (let t = 0; t < n; t++) {
      const a = (-2 * Math.PI * k * t) / n;
      outRe[k] += re[t] * Math.cos(a) - im[t] * Math.sin(a);
      outIm[k] += re[t] * Math.sin(a) + im[t] * Math.cos(a);
    }
  }
  return { re: outRe, im: outIm };
}

function randomSignal(n: number, seed: number): Float32Array {
  const rnd = seededRandom(seed);
  return Float32Array.from({ length: n }, () => rnd() * 2 - 1);
}

const ones = (n: number) => new Float32Array(n).fill(1);

describe("fftInPlace", () => {
  it.each([2, 4, 8, 64, 512])("matches a naive DFT for n = %i", (n) => {
    const re = randomSignal(n, n);
    const im = randomSignal(n, n + 1);
    const ref = naiveDft(re, im);
    fftInPlace(re, im);
    const tol = 1e-4 * Math.sqrt(n);
    for (let k = 0; k < n; k++) {
      expect(Math.abs(re[k] - ref.re[k])).toBeLessThan(tol);
      expect(Math.abs(im[k] - ref.im[k])).toBeLessThan(tol);
    }
  });

  it("is a no-op for length 0 and 1", () => {
    const re = Float32Array.of(3);
    const im = Float32Array.of(4);
    fftInPlace(re, im);
    expect([re[0], im[0]]).toEqual([3, 4]);
    expect(() => fftInPlace(new Float32Array(0), new Float32Array(0))).not.toThrow();
  });

  it("maps an impulse to a flat spectrum and DC to bin 0", () => {
    const re = new Float32Array(16);
    const im = new Float32Array(16);
    re[0] = 1;
    fftInPlace(re, im);
    for (let k = 0; k < 16; k++) {
      expect(re[k]).toBeCloseTo(1, 6);
      expect(im[k]).toBeCloseTo(0, 6);
    }

    const dc = ones(16);
    const dcIm = new Float32Array(16);
    fftInPlace(dc, dcIm);
    expect(dc[0]).toBeCloseTo(16, 5);
    for (let k = 1; k < 16; k++) expect(Math.hypot(dc[k], dcIm[k])).toBeLessThan(1e-5);
  });

  it("satisfies Parseval's theorem", () => {
    const n = 1024;
    const re = randomSignal(n, 7);
    const im = new Float32Array(n);
    const timeEnergy = re.reduce((s, v) => s + v * v, 0);
    fftInPlace(re, im);
    let freqEnergy = 0;
    for (let k = 0; k < n; k++) freqEnergy += re[k] * re[k] + im[k] * im[k];
    expect(freqEnergy / n).toBeCloseTo(timeEnergy, 2);
  });

  it("gives identical results on repeated calls (twiddle cache is not corrupted)", () => {
    const a = randomSignal(256, 3);
    const b = Float32Array.from(a);
    const aIm = new Float32Array(256);
    const bIm = new Float32Array(256);
    fftInPlace(a, aIm);
    fftInPlace(b, bIm);
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(Array.from(aIm)).toEqual(Array.from(bIm));
  });
});

describe("ifftInPlace", () => {
  it.each([8, 256, 4096])("inverts fftInPlace for n = %i", (n) => {
    const original = randomSignal(n, 11);
    const re = Float32Array.from(original);
    const im = new Float32Array(n);
    fftInPlace(re, im);
    ifftInPlace(re, im);
    for (let i = 0; i < n; i++) {
      expect(re[i]).toBeCloseTo(original[i], 4);
      expect(Math.abs(im[i])).toBeLessThan(1e-4);
    }
  });
});

describe("hannWindow", () => {
  it("is zero at both ends, one at the centre, and symmetric", () => {
    const w = hannWindow(9);
    expect(w[0]).toBeCloseTo(0, 7);
    expect(w[8]).toBeCloseTo(0, 7);
    expect(w[4]).toBeCloseTo(1, 7);
    for (let i = 0; i < 9; i++) expect(w[i]).toBeCloseTo(w[8 - i], 7);
  });

  it("has a coherent gain of about 0.5", () => {
    const w = hannWindow(4096);
    expect(w.reduce((s, v) => s + v, 0) / 4096).toBeCloseTo(0.5, 3);
  });

  it("degenerates to ones for length <= 1", () => {
    expect(Array.from(hannWindow(1))).toEqual([1]);
    expect(hannWindow(0)).toHaveLength(0);
  });
});

describe("magnitude spectra", () => {
  const sr = 48000;
  const fftSize = 4096;
  const binHz = sr / fftSize;

  it("a bin-centred sine with a rectangular window reads back its amplitude", () => {
    const bin = 100;
    const tone = sine(bin * binHz, sr, fftSize / sr, 0.8);
    const mag = computeMagnitudeSpectrum(tone, ones(fftSize), fftSize);
    expect(mag).toHaveLength(fftSize / 2);
    expect(mag[bin]).toBeCloseTo(0.8, 3);
    expect(mag[bin + 5]).toBeLessThan(1e-3);
  });

  it("the Hann window halves the reading (coherent gain) at the right bin", () => {
    const bin = 200;
    const tone = sine(bin * binHz, sr, fftSize / sr, 0.8);
    const mag = computeMagnitudeSpectrum(tone, hannWindow(fftSize), fftSize);
    let peak = 0;
    for (let k = 1; k < mag.length; k++) if (mag[k] > mag[peak]) peak = k;
    expect(peak).toBe(bin);
    expect(mag[bin]).toBeCloseTo(0.4, 2);
  });

  it("computeMagnitudeSpectrumInto reuses caller buffers and zero-pads short frames", () => {
    const re = new Float32Array(fftSize).fill(99);
    const im = new Float32Array(fftSize).fill(99);
    const out = new Float32Array(fftSize / 2);
    const short = sine(1000, sr, 0.01);
    const result = computeMagnitudeSpectrumInto(
      short,
      hannWindow(short.length),
      fftSize,
      re,
      im,
      out,
    );
    expect(result).toBe(out);
    const fresh = computeMagnitudeSpectrum(short, hannWindow(short.length), fftSize);
    for (let k = 0; k < out.length; k++) expect(out[k]).toBeCloseTo(fresh[k], 6);
  });

  it("computeCenteredComplexSpectrum normalises by the window sum and keeps zero phase", () => {
    const len = 2048;
    const bin = 40; // bin-centred within the zero-padded fftSize
    const hz = bin * binHz;
    // Cosine whose peak sits at the window centre -> purely real, positive spectrum.
    const frame = Float32Array.from(
      { length: len },
      (_, i) => 0.6 * Math.cos((2 * Math.PI * hz * (i - len / 2)) / sr),
    );
    const { real, imag, mag } = computeCenteredComplexSpectrum(frame, hannWindow(len), fftSize);
    expect(mag[bin]).toBeCloseTo(0.6, 2);
    expect(real[bin]).toBeGreaterThan(0.59);
    expect(Math.abs(imag[bin])).toBeLessThan(0.01);
  });
});

describe("spectralFlatness", () => {
  const sr = 48000;
  const n = 4096;

  it("is near 0 for a pure tone and high for white noise", () => {
    const tone = computeMagnitudeSpectrum(sine(1000, sr, n / sr), hannWindow(n), n);
    const rnd = seededRandom(42);
    const noise = Float32Array.from({ length: n }, () => rnd() * 2 - 1);
    const noiseMag = computeMagnitudeSpectrum(noise, hannWindow(n), n);
    expect(spectralFlatness(tone)).toBeLessThan(0.01);
    expect(spectralFlatness(noiseMag)).toBeGreaterThan(0.45);
  });

  it("is 1 for a perfectly flat spectrum", () => {
    expect(spectralFlatness(new Float32Array(64).fill(0.3))).toBeCloseTo(1, 6);
  });

  it("returns 0 for an empty bin range", () => {
    expect(spectralFlatness(new Float32Array(64).fill(1), 10, 10)).toBe(0);
    expect(spectralFlatness(new Float32Array(4).fill(1), 8)).toBe(0);
  });

  // KNOWN BUG: the `arithMean <= eps` guard is meant to return 0 for silence, but
  // summing 1e-12 epsilons rounds arithMean just above eps, so an all-zero spectrum
  // scores 1.0 (maximally noise-like). Remove `.fails` once the guard is fixed.
  it.fails("returns 0 for an all-zero (silent) spectrum", () => {
    expect(spectralFlatness(new Float32Array(64))).toBe(0);
  });
});

describe("parabolicBinInterpolate", () => {
  it("recovers an off-bin frequency far better than the integer peak bin", () => {
    const sr = 48000;
    const fftSize = 4096;
    const binHz = sr / fftSize;
    const trueBin = 123.3;
    const mag = computeMagnitudeSpectrum(
      sine(trueBin * binHz, sr, fftSize / sr),
      hannWindow(fftSize),
      fftSize,
    );
    let peak = 0;
    for (let k = 1; k < mag.length; k++) if (mag[k] > mag[peak]) peak = k;
    expect(peak).toBe(123);
    const refined = parabolicBinInterpolate(mag, peak);
    // Parabolic fitting on a Hann main lobe has a small known bias (~0.05 bin).
    expect(Math.abs(refined - trueBin)).toBeLessThan(0.1);
    expect(Math.abs(refined - trueBin)).toBeLessThan(Math.abs(peak - trueBin) / 3);
  });

  it("returns the bin unchanged at the edges or on a flat top", () => {
    const flat = new Float32Array(8).fill(1);
    expect(parabolicBinInterpolate(flat, 0)).toBe(0);
    expect(parabolicBinInterpolate(flat, 7)).toBe(7);
    expect(parabolicBinInterpolate(flat, 3)).toBe(3);
  });

  it("clamps the offset to half a bin", () => {
    // Not a real peak: steep ramp would extrapolate beyond +/-0.5.
    const ramp = Float32Array.of(0, 1, 2, 3.0001);
    const r = parabolicBinInterpolate(ramp, 2);
    expect(r).toBeGreaterThanOrEqual(1.5);
    expect(r).toBeLessThanOrEqual(2.5);
  });
});
