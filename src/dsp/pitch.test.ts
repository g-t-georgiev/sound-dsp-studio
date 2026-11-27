/**
 * Pitch detection is internal to analyzer.ts (YIN + spectral multi-f0), so these
 * tests drive it through the public `analyzeSingleSegment` entry point and read
 * back `pitchFrames`, classification and the emitted SoundAsset.
 */
import { describe, expect, it } from "vite-plus/test";
import { validateSoundAsset, type SoundSequenceAsset } from "../audio/SoundAsset";
import {
  cents,
  readFixtureArrayBuffer,
  readFixtureJson,
  seededRandom,
  sine,
} from "../test/fixtures";
import {
  analyzeSingleSegment,
  computeQuantizationMetrics,
  rdpSimplifySweep,
  segmentAudioBuffer,
  type TimingConfig,
} from "./analyzer";
import { decodeAudioFile } from "./wavCodec";

const SR = 48000;
const ARCADE: TimingConfig = { mode: "fixed", fpsBasis: 60.60606, snapToFrame: true };

function analyze(samples: Float32Array, sampleRate = SR) {
  return analyzeSingleSegment(
    { samples, startSec: 0, endSec: samples.length / sampleRate, silenceBeforeMs: 0 },
    sampleRate,
    0,
    ARCADE,
  );
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/** Strongest f0 of every voiced frame within [fromSec, toSec). */
function dominantF0s(
  frames: ReturnType<typeof analyze>["pitchFrames"],
  fromSec = 0,
  toSec = Infinity,
): number[] {
  return frames
    .filter((f) => f.timeSec >= fromSec && f.timeSec < toSec && f.f0s.length > 0)
    .map((f) => f.f0s.reduce((a, b) => (b.strength > a.strength ? b : a)).hz);
}

describe("pitch detection on synthetic tones", () => {
  it.each([50, 55, 60, 65, 110, 220, 440, 880, 1760, 3520])(
    "finds a %i Hz sine within 5 cents",
    (hz) => {
      const seg = analyze(sine(hz, SR, 0.4));
      // Skip the padded edges where the analysis window straddles silence.
      const f0 = dominantF0s(seg.pitchFrames, 0.05, 0.35);
      expect(f0.length).toBeGreaterThan(20);
      expect(Math.abs(cents(median(f0), hz))).toBeLessThan(5);
    },
  );

  it.each([
    [44100, 523.25],
    [44100, 50],
    [96000, 440],
    [96000, 50],
    [22050, 50],
  ])("works at a %i Hz sample rate (%f Hz tone)", (rate, hz) => {
    const seg = analyze(sine(hz, rate, 0.4), rate);
    expect(Math.abs(cents(median(dominantF0s(seg.pitchFrames, 0.05, 0.35)), hz))).toBeLessThan(5);
  });

  it("is insensitive to level", () => {
    const quiet = analyze(sine(330, SR, 0.4, 0.02));
    expect(Math.abs(cents(median(dominantF0s(quiet.pitchFrames, 0.05, 0.35)), 330))).toBeLessThan(
      5,
    );
  });

  it("tracks a rising glide monotonically", () => {
    const dur = 0.5;
    const out = new Float32Array(SR * dur);
    let phase = 0;
    for (let i = 0; i < out.length; i++) {
      const hz = 300 + (900 - 300) * (i / out.length);
      phase += (2 * Math.PI * hz) / SR;
      out[i] = 0.4 * Math.sin(phase);
    }
    const seg = analyze(out);
    const frames = seg.pitchFrames.filter(
      (f) => f.timeSec > 0.05 && f.timeSec < 0.45 && f.f0s.length,
    );
    for (const f of frames) {
      const expected = 300 + 600 * (f.timeSec / dur);
      expect(Math.abs(cents(f.f0s[0].hz, expected))).toBeLessThan(50);
    }
  });

  it("reports no pitch for silence", () => {
    const seg = analyze(new Float32Array(SR * 0.3));
    expect(seg.pitchFrames.every((f) => f.f0s.length === 0)).toBe(true);
    expect(validateSoundAsset(seg.asset).valid).toBe(true);
  });

  it("classifies white noise as broadband noise and emits a noise track", () => {
    const rnd = seededRandom(1);
    const noise = Float32Array.from({ length: SR * 0.5 }, () => (rnd() * 2 - 1) * 0.3);
    const seg = analyze(noise);
    expect(seg.isBroadbandNoise).toBe(true);
    expect(seg.detectedClassification).toBe("noise");
    expect(seg.noiseRatio).toBeGreaterThan(0.9);
    const asset = seg.asset as SoundSequenceAsset;
    expect(asset.tracks.some((t) => t.kind === "noise")).toBe(true);
    expect(validateSoundAsset(asset).valid).toBe(true);
  });

  /**
   * Sums tones with short fades so the attack/release transients stay small. Each tone is
   * a sine, or a sum of harmonics when `partials` gives their relative levels.
   */
  function chord(
    hzs: number[],
    durationSec = 0.5,
    amp = 0.3,
    partials = [1],
    fadeSec = 0.01,
  ): Float32Array {
    const tones = hzs.flatMap((hz) =>
      partials.map((level, h) => sine(hz * (h + 1), SR, durationSec, amp * level)),
    );
    const fade = SR * fadeSec;
    return tones[0].map(
      (_, i) =>
        tones.reduce((sum, t) => sum + t[i], 0) *
        Math.min(1, i / fade, (tones[0].length - 1 - i) / fade),
    );
  }

  /** At least `minShare` of the frames in [fromSec, toSec) hold exactly `notes`, in order. */
  function expectTriadFrames(
    seg: ReturnType<typeof analyze>,
    notes: number[],
    fromSec: number,
    toSec: number,
    minShare: number,
  ) {
    const body = seg.pitchFrames.filter((f) => f.timeSec >= fromSec && f.timeSec < toSec);
    expect(body.length).toBeGreaterThan(5);
    const exact = body.filter(
      (f) =>
        f.f0s.length === notes.length &&
        f.f0s.every((v, i) => Math.abs(cents(v.hz, notes[i])) < 12),
    );
    expect(exact.length / body.length).toBeGreaterThanOrEqual(minShare);
  }

  // Regression: two voices a fifth apart repeat at their common divisor (110 Hz), which
  // YIN reported as the root with a stray 379 Hz side voice instead of the two notes.
  it.each([
    [220, 330],
    [440, 660],
    [200, 300],
  ])("separates a %i + %i Hz chord instead of reporting its missing fundamental", (lo, hi) => {
    const seg = analyze(chord([lo, hi]));
    const body = seg.pitchFrames.filter((f) => f.timeSec >= 0.03 && f.timeSec < 0.47);
    expect(body.length).toBeGreaterThan(90);
    for (const f of body) {
      expect(f.f0s).toHaveLength(2);
      expect(Math.abs(cents(f.f0s[0].hz, lo))).toBeLessThan(10);
      expect(Math.abs(cents(f.f0s[1].hz, hi))).toBeLessThan(10);
    }
    // Nothing at the common divisor, bar the last frame whose window is mostly padding.
    const inner = seg.pitchFrames.filter((f) => f.timeSec >= 0.01 && f.timeSec < 0.49);
    for (const f of inner.flatMap((p) => p.f0s)) {
      expect(Math.abs(cents(f.hz, lo / 2))).toBeGreaterThan(100);
    }
    const asset = seg.asset as SoundSequenceAsset;
    expect(asset.tracks.filter((t) => t.kind !== "noise")).toHaveLength(2);
  });

  it("still reports a real low fundamental with strong harmonics as one voice", () => {
    const seg = analyze(chord([110, 220, 330]));
    const f0 = dominantF0s(seg.pitchFrames, 0.05, 0.45);
    expect(f0.length).toBeGreaterThan(80);
    expect(Math.abs(cents(median(f0), 110))).toBeLessThan(10);
    // Its harmonics used to leave a stray ~379 Hz shoulder voice in a quarter of the frames.
    const body = seg.pitchFrames.filter((f) => f.timeSec >= 0.05 && f.timeSec < 0.45);
    expect(body.every((f) => f.f0s.length === 1)).toBe(true);
  });

  // Regression: voices a third apart sit closer than the 16 ms window resolves, so a
  // triad came out as one or two smeared voices (220/275/330 Hz read as 220 + 330 or a
  // bogus 182 Hz). Triads from G3 up must give all three notes in nearly every frame.
  it.each([
    ["A3 just major", [220, 275, 330]],
    ["G3 major", [196, 246.94, 293.66]],
    ["A3 minor", [220, 261.63, 329.63]],
    ["C4 major", [261.63, 329.63, 392]],
    ["A4 major", [440, 554.37, 659.26]],
    ["A5 major", [880, 1108.73, 1318.51]],
  ])("reads all three notes of a %s triad", (_name, notes) => {
    const seg = analyze(chord(notes));
    const body = seg.pitchFrames.filter((f) => f.timeSec >= 0.03 && f.timeSec < 0.47);
    const exact = body.filter(
      (f) => f.f0s.length === 3 && f.f0s.every((v, i) => Math.abs(cents(v.hz, notes[i])) < 12),
    );
    expect(exact.length / body.length).toBeGreaterThan(0.9);
    const asset = seg.asset as SoundSequenceAsset;
    expect(asset.tracks.filter((t) => t.kind !== "noise")).toHaveLength(3);
  });

  // Regression: below G3 a triad's voices sit 20-35 Hz apart, closer than even the 85 ms
  // chord window parts, so E2-F3 triads came out as one or two voices at made-up pitches
  // (E2 major as 108 / 126 Hz). Their voices also beat slower than the 16 ms RMS window,
  // which split every note at each beat.
  it.each([
    ["E2 major", [82.41, 103.83, 123.47], [1]],
    ["A2 major", [110, 138.59, 164.81], [1]],
    ["C3 major", [130.81, 164.81, 196], [1]],
    ["E3 minor", [164.81, 196, 246.94], [1]],
    ["E2 major (harmonic-rich)", [82.41, 103.83, 123.47], [1, 0.5, 0.33, 0.25]],
    ["A2 major (harmonic-rich)", [110, 138.59, 164.81], [1, 0.5, 0.33, 0.25]],
    // Its fifth's root (294 Hz) used to resolve to "196 Hz", the next voice down.
    ["G3 major (harmonic-rich)", [196, 246.94, 293.66], [1, 0.5, 0.33, 0.25]],
  ])("reads all three notes of a low %s triad as one note each", (_name, notes, partials) => {
    const seg = analyze(chord(notes, 0.5, 0.2, partials));
    expectTriadFrames(seg, notes, 0.03, 0.47, 0.9);
    const tones = (seg.asset as SoundSequenceAsset).tracks.filter((t) => t.kind !== "noise");
    expect(tones.map((t) => t.events.length)).toEqual([1, 1, 1]);
  });

  it.each([
    [110, 25],
    [150, 10],
  ])("keeps a slow vibrato on a low %i Hz note (±%i Hz) as one voice", (mid, depth) => {
    // A slow, shallow wobble on a low note fills the 171 ms low chord window with FM
    // sidebands that look like close chord voices; it must stay one voice.
    const out = new Float32Array(SR * 0.6);
    let phase = 0;
    for (let i = 0; i < out.length; i++) {
      phase += (2 * Math.PI * (mid + depth * Math.sin((2 * Math.PI * 8 * i) / SR))) / SR;
      out[i] = 0.4 * Math.sin(phase);
    }
    const voiced = analyze(out).pitchFrames.filter((f) => f.f0s.length > 0);
    expect(voiced.length).toBeGreaterThan(120);
    expect(voiced.filter((f) => f.f0s.length > 1).length).toBeLessThanOrEqual(2);
  });

  // Regression: a stab shorter than the 85 ms chord window straddled the gaps and the stabs
  // either side, failed the steadiness check, and left YIN beating between the voices
  // (A3 major stabs read as 172/275, 195, 211 Hz...). Chord windows now stay inside the note.
  it.each([
    ["A3 major", [220, 275, 330], 0.06],
    ["A4 major", [440, 554.37, 659.26], 0.06],
    ["C3 major", [130.81, 164.81, 196], 0.1],
    ["G2 major", [98, 123.47, 146.83], 0.1],
    ["E2 major", [82.41, 103.83, 123.47], 0.17],
  ])("reads short, choppy %s stabs as one chord per stab", (_name, notes, stabSec) => {
    const stab = chord(notes, stabSec, 0.3, [1], 0.005);
    const gap = Math.round(SR * 0.04);
    const out = new Float32Array(stab.length * 4 + gap * 3);
    for (let k = 0; k < 4; k++) out.set(stab, k * (stab.length + gap));
    const seg = analyze(out);
    for (let k = 0; k < 4; k++) {
      const start = (k * (stab.length + gap)) / SR;
      expectTriadFrames(seg, notes, start + 0.012, start + stabSec - 0.012, 0.95);
    }
    const tones = (seg.asset as SoundSequenceAsset).tracks.filter((t) => t.kind !== "noise");
    expect(tones.map((t) => t.events.length)).toEqual([4, 4, 4]);
  });

  it("follows alternating choppy chords without mixing their notes", () => {
    const c4 = [261.63, 329.63, 392];
    const f4 = [349.23, 440, 523.25];
    const gap = Math.round(SR * 0.03);
    const stabLen = Math.round(SR * 0.07);
    const out = new Float32Array((stabLen + gap) * 4);
    [c4, f4, c4, f4].forEach((notes, k) =>
      out.set(chord(notes, 0.07, 0.3, [1], 0.005), k * (stabLen + gap)),
    );
    const seg = analyze(out);
    [c4, f4, c4, f4].forEach((notes, k) => {
      const start = (k * (stabLen + gap)) / SR;
      expectTriadFrames(seg, notes, start + 0.012, start + 0.07 - 0.012, 0.95);
    });
  });

  it("does not split a fast single-voice vibrato into chord voices", () => {
    // A ±80 Hz, 12 Hz wobble sweeps a whole cycle inside the 85 ms chord window, which
    // would smear it into several peaks; it must stay one voice.
    const out = new Float32Array(SR * 0.4);
    let phase = 0;
    for (let i = 0; i < out.length; i++) {
      phase += (2 * Math.PI * (260 + 80 * Math.sin((2 * Math.PI * 12 * i) / SR))) / SR;
      out[i] = 0.4 * Math.sin(phase);
    }
    const voiced = analyze(out).pitchFrames.filter((f) => f.f0s.length > 0);
    expect(voiced.length).toBeGreaterThan(90);
    expect(voiced.filter((f) => f.f0s.length > 1).length).toBeLessThanOrEqual(2);
  });

  it("keeps each sustained triad voice as one note instead of 18 ms fragments", () => {
    // The voices beat 55 Hz apart, which dented the 8 ms envelope every 18 ms and used
    // to be read as a re-attack on every beat.
    const asset = analyze(chord([220, 275, 330])).asset as SoundSequenceAsset;
    const tones = asset.tracks.filter((t) => t.kind !== "noise");
    expect(tones.map((t) => t.events.length)).toEqual([1, 1, 1]);
  });

  it("still splits a repeated note at a 10 ms gap", () => {
    const note = sine(440, SR, 0.2, 0.3);
    const fade = SR * 0.005;
    for (let i = 0; i < note.length; i++) {
      note[i] *= Math.min(1, i / fade, (note.length - 1 - i) / fade);
    }
    const gap = Math.round(SR * 0.01);
    const out = new Float32Array(note.length * 3 + gap * 2);
    for (let k = 0; k < 3; k++) out.set(note, k * (note.length + gap));
    const asset = analyze(out).asset as SoundSequenceAsset;
    const tones = asset.tracks.filter((t) => t.kind !== "noise");
    expect(tones).toHaveLength(1);
    expect(tones[0].events).toHaveLength(3);
    for (const e of tones[0].events) {
      expect(Math.abs(cents(e.sweep[Math.floor(e.sweep.length / 2)][1], 440))).toBeLessThan(25);
    }
  });

  it("picks the soft (sine-like) builtin wave for a sine", () => {
    expect(analyze(sine(440, SR, 0.4)).wavetable.bestWave).toBe("soft");
  });
});

describe("LFO siren detection", () => {
  it("recognises a triangle-swept siren and recovers its rate and range", () => {
    const dur = 2;
    const rateHz = 4;
    const out = new Float32Array(SR * dur);
    let phase = 0;
    for (let i = 0; i < out.length; i++) {
      const t = i / SR;
      const tri = 1 - 4 * Math.abs(((t * rateHz) % 1) - 0.5); // -1..1
      phase += (2 * Math.PI * (600 + 200 * tri)) / SR;
      out[i] = 0.4 * Math.sin(phase);
    }
    const seg = analyze(out);
    expect(seg.detectedClassification).toBe("lfo_loop");
    expect(seg.lfoDiagnostics?.shape).toBe("triangle");
    expect(seg.lfoDiagnostics!.rateHz).toBeCloseTo(rateHz, 0);
    expect(Math.abs(cents(seg.lfoDiagnostics!.loHz, 400))).toBeLessThan(50);
    expect(Math.abs(cents(seg.lfoDiagnostics!.hiHz, 800))).toBeLessThan(50);
    expect(seg.asset.kind).toBe("loop");
    expect(validateSoundAsset(seg.asset).valid).toBe(true);
  });
});

describe("pitch detection on sample captures", () => {
  /**
   * `captured-sound-untangle-2-2-synth.wav` is the rendered output of
   * `captured-sound-untangle-2-2.sound.json` (one `soft` voice, sustained notes),
   * so re-analysing the WAV must land back on the authored note pitches.
   */
  it("re-detects the authored notes of untangle-2-2 from its rendered WAV", async () => {
    const decoded = await decodeAudioFile(
      readFixtureArrayBuffer("captured-sound-untangle-2-2-synth", ".wav"),
    );
    const source = readFixtureJson("captured-sound-untangle-2-2.sound") as SoundSequenceAsset;
    const seg = analyze(decoded.samples, decoded.sampleRate);

    // Compare every steady span of the authored sweeps (two consecutive points
    // within 10 cents, at least 20 ms apart) with the detected pitch over that span.
    let spans = 0;
    for (const evt of source.tracks[0].events) {
      const start = evt.delaySec ?? 0;
      for (let i = 1; i < evt.sweep.length; i++) {
        const [t0, hz0] = evt.sweep[i - 1];
        const [t1, hz1] = evt.sweep[i];
        if (t1 - t0 < 0.02 || Math.abs(cents(hz1, hz0)) > 10) continue;
        const detected = dominantF0s(seg.pitchFrames, start + t0 + 0.004, start + t1 - 0.004);
        expect(detected.length).toBeGreaterThan(0);
        expect(Math.abs(cents(median(detected), (hz0 + hz1) / 2))).toBeLessThan(10);
        spans++;
      }
    }
    expect(spans).toBeGreaterThanOrEqual(4);
  });

  it("produces a valid, FPS-quantised SoundAsset from the untangle-2-2 capture", async () => {
    const decoded = await decodeAudioFile(
      readFixtureArrayBuffer("captured-sound-untangle-2-2-synth", ".wav"),
    );
    const seg = analyze(decoded.samples, decoded.sampleRate);
    expect(seg.detectedClassification).toBe("sequence");
    expect(validateSoundAsset(seg.asset)).toEqual({ valid: true, errors: [] });
    const asset = seg.asset as SoundSequenceAsset;
    expect(asset.timing?.fpsBasis).toBe(ARCADE.fpsBasis);
    expect(asset.timing?.durationFrames).toBe(seg.quantization.framesCount);
    expect(asset.durationSec).toBeCloseTo(seg.quantization.framesCount / ARCADE.fpsBasis, 3);
  });

  it.each(["captured-sound-1-1-synth", "captured-sound-3-1-synth", "captured-sound-2-4-raw"])(
    "analyses %s into a valid SoundAsset with voiced frames",
    async (prefix) => {
      const decoded = await decodeAudioFile(readFixtureArrayBuffer(prefix, ".wav"));
      const seg = analyze(decoded.samples, decoded.sampleRate);
      expect(validateSoundAsset(seg.asset).errors).toEqual([]);
      expect(seg.pitchFrames.some((f) => f.f0s.length > 0)).toBe(true);
      for (const f of seg.pitchFrames.flatMap((p) => p.f0s)) {
        expect(f.hz).toBeGreaterThan(40);
        expect(f.hz).toBeLessThan(8000);
      }
    },
  );
});

describe("analysis always terminates", () => {
  // Regression: at 0.408 s the polyphony search picked a 738 Hz peak, resolved it to a
  // 425 Hz root and suppressed that root's harmonics, which left the 738 Hz bin intact, so
  // the same bin won every pass and analysis never returned.
  it("analyses captured-sound-3-2-synth in well under a few seconds", async () => {
    const decoded = await decodeAudioFile(
      readFixtureArrayBuffer("captured-sound-3-2-synth", ".wav"),
    );
    const t0 = performance.now();
    const seg = analyze(decoded.samples, decoded.sampleRate);
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(validateSoundAsset(seg.asset).errors).toEqual([]);
    expect(seg.pitchFrames.every((f) => f.f0s.length <= 3)).toBe(true);
  }, 10_000);
});

describe("segmentAudioBuffer", () => {
  it("splits two tones separated by silence and reports the gap", () => {
    const tone = sine(440, SR, 0.2);
    const gap = new Float32Array(SR * 0.3);
    const buf = new Float32Array(tone.length * 2 + gap.length);
    buf.set(tone, 0);
    buf.set(tone, tone.length + gap.length);
    const segs = segmentAudioBuffer(buf, SR);
    expect(segs).toHaveLength(2);
    expect(segs[0].startSec).toBeCloseTo(0, 2);
    expect(segs[1].startSec).toBeCloseTo(0.5, 1);
    expect(segs[1].silenceBeforeMs).toBeGreaterThan(250);
    expect(segs[1].silenceBeforeMs).toBeLessThan(320);
  });

  it("returns nothing for empty input and the whole buffer for a sub-frame clip", () => {
    expect(segmentAudioBuffer(new Float32Array(0), SR)).toEqual([]);
    const tiny = sine(440, SR, 0.001);
    expect(segmentAudioBuffer(tiny, SR)).toEqual([
      { samples: tiny, startSec: 0, endSec: tiny.length / SR, silenceBeforeMs: 0 },
    ]);
  });
});

describe("analysis helpers", () => {
  it("computeQuantizationMetrics snaps to whole frames", () => {
    const q = computeQuantizationMetrics(0.25, ARCADE);
    expect(q.framesCount).toBe(15);
    expect(q.snappedSec).toBeCloseTo(15 / 60.60606, 4);
    expect(q.lockToFps).toBe(true);
    expect(computeQuantizationMetrics(0.001, { ...ARCADE, mode: "variable" })).toMatchObject({
      framesCount: 1,
      lockToFps: false,
    });
  });

  it("rdpSimplifySweep drops collinear points and keeps corners", () => {
    // RDP runs in (time, log2 Hz) space, so an exponential glide is a straight line.
    const glide = Array.from(
      { length: 20 },
      (_, i) => [i * 0.01, 200 * 2 ** (i / 19)] as [number, number],
    );
    expect(rdpSimplifySweep(glide)).toEqual([
      [0, 200],
      [0.19, 400],
    ]);
    // A nearly-flat run collapses to its average pitch.
    expect(
      rdpSimplifySweep([
        [0, 440],
        [0.05, 441],
        [0.1, 442],
      ]),
    ).toEqual([
      [0, 441],
      [0.1, 441],
    ]);
    const vee: [number, number][] = [
      [0, 300],
      [0.1, 200],
      [0.13, 150],
      [0.2, 225],
      [0.26, 300],
    ];
    const simplified = rdpSimplifySweep(vee);
    expect(simplified[0]).toEqual([0, 300]);
    expect(simplified.at(-1)).toEqual([0.26, 300]);
    expect(simplified).toContainEqual([0.13, 150]);
  });
});
