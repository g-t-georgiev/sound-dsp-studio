import { describe, expect, it } from "vite-plus/test";
import { listFixtures, readFixtureJson, readFixtureText } from "../test/fixtures";
import {
  ARCADE_REFRESH_HZ,
  BUILTIN_WAVES,
  SoundAssetModel,
  computePeriodicWaveUnitRms,
  computeWaveFourierSeries,
  isSoundAsset,
  parseSoundAsset,
  resolveEventDelaySec,
  resolveLoopTiming,
  resolveSequenceTimeScale,
  validateSoundAsset,
  type SoundLoopAsset,
  type SoundSequenceAsset,
} from "./SoundAsset";

/** `foo.sound_abcd1234.json` -> `foo.sound` */
const fixturePrefix = (file: string) => file.replace(/_[0-9a-f]{8}\.json$/, "");
const assetFixtures = listFixtures((f) => /\.sound_[0-9a-f]{8}\.json$/.test(f)).map(fixturePrefix);

function minimalSequence(): Record<string, unknown> {
  return {
    version: 1,
    id: "test-seq",
    name: "Test Sequence",
    kind: "sequence",
    durationSec: 0.5,
    tracks: [
      {
        id: "lead",
        wave: "soft",
        level: 0.5,
        events: [{ delaySec: 0, sweep: [[0, 440]] }],
      },
    ],
  };
}

function minimalLfoLoop(): Record<string, unknown> {
  return {
    version: 1,
    id: "test-siren",
    name: "Test Siren",
    kind: "loop",
    wave: "soft",
    level: 0.2,
    loopMode: "lfo",
    lfo: { shape: "triangle", loHz: 400, hiHz: 800, rateHz: 4 },
  };
}

function minimalPatternLoop(): Record<string, unknown> {
  return {
    version: 1,
    id: "test-pattern",
    name: "Test Pattern",
    kind: "loop",
    wave: "buzz",
    level: 0.2,
    loopMode: "pattern",
    pattern: {
      periodSec: 0.25,
      tracks: [{ id: "t", wave: "buzz", level: 0.3, events: [{ sweep: [[0, 220]] }] }],
    },
  };
}

/** Deep-clones `base` and applies `mutate` so each case starts from a valid asset. */
function variant(
  base: () => Record<string, unknown>,
  mutate: (a: any) => void,
): Record<string, unknown> {
  const a = structuredClone(base());
  mutate(a);
  return a;
}

describe("validateSoundAsset: sample captures", () => {
  it("finds the sample assets", () => {
    expect(assetFixtures.length).toBeGreaterThanOrEqual(30);
  });

  it.each(assetFixtures)("%s is a valid SoundAsset", (prefix) => {
    const result = validateSoundAsset(readFixtureJson(prefix));
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it.each(assetFixtures)("%s survives a parse -> stringify -> parse round trip", (prefix) => {
    const text = readFixtureText(prefix);
    const model = new SoundAssetModel(text);
    expect(model.id).toBe(JSON.parse(text).id);
    expect(parseSoundAsset(model.stringify())).toEqual(JSON.parse(text));
    expect(JSON.parse(model.stringify(false))).toEqual(model.toJSON());
  });

  it("rejects the JSON schema file that sits next to the assets", () => {
    const result = validateSoundAsset(readFixtureJson("sound-asset.schema"));
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("version must be 1.");
  });

  it("covers both sequence and lfo loop kinds", () => {
    const kinds = new Set(
      assetFixtures.map((p) => {
        const a = readFixtureJson(p) as { kind: string; loopMode?: string };
        return a.kind === "loop" ? `loop:${a.loopMode}` : a.kind;
      }),
    );
    expect(kinds).toContain("sequence");
    expect(kinds).toContain("loop:lfo");
  });
});

describe("validateSoundAsset: minimal valid assets", () => {
  it.each([
    ["sequence", minimalSequence],
    ["lfo loop", minimalLfoLoop],
    ["pattern loop", minimalPatternLoop],
  ])("accepts a minimal %s", (_name, make) => {
    expect(validateSoundAsset(make())).toEqual({ valid: true, errors: [] });
  });

  it("accepts every optional field when well formed", () => {
    const a = variant(minimalSequence, (s) => {
      s.scalable = true;
      s.timing = { fpsBasis: ARCADE_REFRESH_HZ, durationFrames: 30, lockToFps: false };
      s.customWaves = { mine: [0, 15, 7] };
      s.harmonicWaves = { mine: { real: [0, 1], imag: [0, 0] } };
      s.tracks[0].name = "Lead";
      s.tracks[0].kind = "tone";
      s.tracks[0].wave = "mine";
      s.tracks.push({
        id: "hat",
        kind: "noise",
        wave: "soft",
        level: 0,
        noise: { centerHz: 6000, q: 2 },
        events: [
          {
            delayFrames: 3,
            sweep: [[0, 1]],
            envelope: [
              [0, 1],
              [0.05, 0],
            ],
            level: 1,
            wave: "pulse",
            releaseSec: 0,
          },
        ],
      });
    });
    expect(validateSoundAsset(a)).toEqual({ valid: true, errors: [] });
  });
});

describe("validateSoundAsset: rejections", () => {
  it.each([null, undefined, 42, "x", [], [minimalSequence()]])(
    "rejects non-object input %j",
    (input) => {
      expect(validateSoundAsset(input)).toEqual({
        valid: false,
        errors: ["SoundAsset must be a JSON object."],
      });
    },
  );

  const cases: Array<[string, () => Record<string, unknown>, (a: any) => void, string]> = [
    ["version 2", minimalSequence, (a) => (a.version = 2), "version must be 1."],
    ["string version", minimalSequence, (a) => (a.version = "1"), "version must be 1."],
    ["missing id", minimalSequence, (a) => delete a.id, "id must be a non-empty string."],
    ["empty name", minimalSequence, (a) => (a.name = ""), "name must be a non-empty string."],
    [
      "unknown kind",
      minimalSequence,
      (a) => (a.kind = "oneshot"),
      "kind must be 'sequence' or 'loop'.",
    ],
    [
      "unknown root key on a sequence",
      minimalSequence,
      (a) => (a.loopMode = "lfo"),
      "root.loopMode is not permitted",
    ],
    [
      "unknown root key on a loop",
      minimalLfoLoop,
      (a) => (a.tracks = []),
      "root.tracks is not permitted",
    ],
    [
      "zero durationSec",
      minimalSequence,
      (a) => (a.durationSec = 0),
      "sequence.durationSec must be a positive finite number.",
    ],
    [
      "infinite durationSec",
      minimalSequence,
      (a) => (a.durationSec = Infinity),
      "sequence.durationSec must be a positive finite number.",
    ],
    [
      "non-boolean scalable",
      minimalSequence,
      (a) => (a.scalable = 1),
      "sequence.scalable must be a boolean.",
    ],
    ["empty tracks", minimalSequence, (a) => (a.tracks = []), "tracks must be a non-empty array."],
    [
      "track not an object",
      minimalSequence,
      (a) => (a.tracks = [3]),
      "tracks[0] must be an object.",
    ],
    [
      "empty track id",
      minimalSequence,
      (a) => (a.tracks[0].id = ""),
      "tracks[0].id must be a non-empty string.",
    ],
    [
      "track level > 1",
      minimalSequence,
      (a) => (a.tracks[0].level = 1.5),
      "tracks[0].level must be a finite number in [0, 1].",
    ],
    [
      "negative track level",
      minimalSequence,
      (a) => (a.tracks[0].level = -0.1),
      "tracks[0].level must be a finite number in [0, 1].",
    ],
    [
      "bad track kind",
      minimalSequence,
      (a) => (a.tracks[0].kind = "drum"),
      "tracks[0].kind must be 'tone' or 'noise'.",
    ],
    [
      "empty track wave",
      minimalSequence,
      (a) => (a.tracks[0].wave = ""),
      "tracks[0].wave must be a non-empty string.",
    ],
    [
      "noise q of 0",
      minimalSequence,
      (a) => (a.tracks[0].noise = { q: 0 }),
      "tracks[0].noise.q must be > 0.",
    ],
    [
      "noise centerHz negative",
      minimalSequence,
      (a) => (a.tracks[0].noise = { centerHz: -1 }),
      "tracks[0].noise.centerHz must be > 0.",
    ],
    [
      "unknown noise key",
      minimalSequence,
      (a) => (a.tracks[0].noise = { gain: 1 }),
      "tracks[0].noise.gain is not permitted",
    ],
    [
      "unknown track key",
      minimalSequence,
      (a) => (a.tracks[0].pan = 0),
      "tracks[0].pan is not permitted",
    ],
    [
      "empty events",
      minimalSequence,
      (a) => (a.tracks[0].events = []),
      "tracks[0].events must be a non-empty array.",
    ],
    [
      "unknown event key",
      minimalSequence,
      (a) => (a.tracks[0].events[0].pitch = 1),
      "tracks[0].events[0].pitch is not permitted",
    ],
    [
      "negative delaySec",
      minimalSequence,
      (a) => (a.tracks[0].events[0].delaySec = -0.01),
      "tracks[0].events[0].delaySec must be >= 0.",
    ],
    [
      "negative delayFrames",
      minimalSequence,
      (a) => (a.tracks[0].events[0].delayFrames = -1),
      "tracks[0].events[0].delayFrames must be >= 0.",
    ],
    [
      "event level > 1",
      minimalSequence,
      (a) => (a.tracks[0].events[0].level = 2),
      "tracks[0].events[0].level must be a finite number in [0, 1].",
    ],
    [
      "empty event wave",
      minimalSequence,
      (a) => (a.tracks[0].events[0].wave = ""),
      "tracks[0].events[0].wave must be a non-empty string.",
    ],
    [
      "negative releaseSec",
      minimalSequence,
      (a) => (a.tracks[0].events[0].releaseSec = -1),
      "tracks[0].events[0].releaseSec must be >= 0.",
    ],
    [
      "empty sweep",
      minimalSequence,
      (a) => (a.tracks[0].events[0].sweep = []),
      "tracks[0].events[0].sweep must be a non-empty array",
    ],
    [
      "sweep hz of 0",
      minimalSequence,
      (a) => (a.tracks[0].events[0].sweep = [[0, 0]]),
      "tracks[0].events[0].sweep[0] must be [offsetSec >= 0, hz > 0].",
    ],
    [
      "sweep triple",
      minimalSequence,
      (a) => (a.tracks[0].events[0].sweep = [[0, 440, 1]]),
      "tracks[0].events[0].sweep[0] must be [offsetSec >= 0, hz > 0].",
    ],
    [
      "sweep negative offset",
      minimalSequence,
      (a) =>
        (a.tracks[0].events[0].sweep = [
          [0, 440],
          [-1, 440],
        ]),
      "tracks[0].events[0].sweep[1] must be",
    ],
    [
      "empty envelope",
      minimalSequence,
      (a) => (a.tracks[0].events[0].envelope = []),
      "tracks[0].events[0].envelope must be a non-empty array",
    ],
    [
      "negative envelope gain",
      minimalSequence,
      (a) => (a.tracks[0].events[0].envelope = [[0, -1]]),
      "tracks[0].events[0].envelope[0] must be [offsetSec >= 0, gain >= 0].",
    ],
    ["timing not an object", minimalSequence, (a) => (a.timing = 60), "timing must be an object."],
    [
      "timing fpsBasis 0",
      minimalSequence,
      (a) => (a.timing = { fpsBasis: 0 }),
      "timing.fpsBasis must be a positive finite number.",
    ],
    [
      "timing lockToFps string",
      minimalSequence,
      (a) => (a.timing = { fpsBasis: 60, lockToFps: "yes" }),
      "timing.lockToFps must be a boolean.",
    ],
    [
      "timing negative durationFrames",
      minimalSequence,
      (a) => (a.timing = { fpsBasis: 60, durationFrames: -1 }),
      "timing.durationFrames must be >= 0.",
    ],
    [
      "unknown timing key",
      minimalSequence,
      (a) => (a.timing = { fpsBasis: 60, hz: 60 }),
      "timing.hz is not permitted",
    ],
    [
      "customWaves level 16",
      minimalSequence,
      (a) => (a.customWaves = { w: [0, 16] }),
      "customWaves.w must be an array (>= 2) of numbers in [0, 15].",
    ],
    [
      "customWaves single step",
      minimalSequence,
      (a) => (a.customWaves = { w: [5] }),
      "customWaves.w must be an array (>= 2)",
    ],
    [
      "customWaves as array",
      minimalSequence,
      (a) => (a.customWaves = [[0, 15]]),
      "customWaves must be an object",
    ],
    [
      "harmonicWaves length mismatch",
      minimalSequence,
      (a) => (a.harmonicWaves = { h: { real: [0, 1, 0], imag: [0, 1] } }),
      "harmonicWaves.h must have matching",
    ],
    [
      "harmonicWaves NaN",
      minimalSequence,
      (a) => (a.harmonicWaves = { h: { real: [0, NaN], imag: [0, 0] } }),
      "harmonicWaves.h must have matching",
    ],
    [
      "loop level > 1",
      minimalLfoLoop,
      (a) => (a.level = 1.01),
      "loop.level must be a finite number in [0, 1].",
    ],
    [
      "loop empty wave",
      minimalLfoLoop,
      (a) => (a.wave = ""),
      "loop.wave must be a non-empty string.",
    ],
    [
      "bad loopMode",
      minimalLfoLoop,
      (a) => (a.loopMode = "random"),
      "loop.loopMode must be 'lfo' or 'pattern'.",
    ],
    [
      "lfo with pattern",
      minimalLfoLoop,
      (a) => (a.pattern = minimalPatternLoop().pattern),
      "loop.pattern must not be set when loopMode is 'lfo'.",
    ],
    [
      "lfo missing",
      minimalLfoLoop,
      (a) => delete a.lfo,
      "loop.lfo is required when loopMode is 'lfo'.",
    ],
    [
      "bad lfo shape",
      minimalLfoLoop,
      (a) => (a.lfo.shape = "noise"),
      "loop.lfo.shape must be one of",
    ],
    [
      "lfo loHz 0",
      minimalLfoLoop,
      (a) => (a.lfo.loHz = 0),
      "loop.lfo.loHz and hiHz must be positive finite numbers.",
    ],
    [
      "lfo without any rate",
      minimalLfoLoop,
      (a) => delete a.lfo.rateHz,
      "loop.lfo requires at least one of rateHz, periodSec, or framesPerCycle.",
    ],
    [
      "lfo negative periodSec",
      minimalLfoLoop,
      (a) => (a.lfo.periodSec = -1),
      "loop.lfo.periodSec must be > 0.",
    ],
    [
      "unknown lfo key",
      minimalLfoLoop,
      (a) => (a.lfo.depth = 1),
      "loop.lfo.depth is not permitted",
    ],
    [
      "pattern with lfo",
      minimalPatternLoop,
      (a) => (a.lfo = minimalLfoLoop().lfo),
      "loop.lfo must not be set when loopMode is 'pattern'.",
    ],
    [
      "pattern missing",
      minimalPatternLoop,
      (a) => delete a.pattern,
      "loop.pattern is required when loopMode is 'pattern'.",
    ],
    [
      "pattern without period",
      minimalPatternLoop,
      (a) => delete a.pattern.periodSec,
      "loop.pattern requires positive periodSec or framesPerCycle.",
    ],
    [
      "pattern bad tracks",
      minimalPatternLoop,
      (a) => (a.pattern.tracks = []),
      "pattern.tracks must be a non-empty array.",
    ],
  ];

  it.each(cases)("rejects %s", (_name, base, mutate, expected) => {
    const result = validateSoundAsset(variant(base, mutate));
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes(expected))).toBe(true);
  });

  it("collects every error instead of stopping at the first", () => {
    const result = validateSoundAsset(
      variant(minimalSequence, (a) => {
        a.version = 0;
        a.id = "";
        a.durationSec = -1;
        a.tracks[0].level = 9;
      }),
    );
    expect(result.errors).toHaveLength(4);
  });

  it("isSoundAsset mirrors validateSoundAsset", () => {
    expect(isSoundAsset(minimalSequence())).toBe(true);
    expect(isSoundAsset(variant(minimalSequence, (a) => (a.kind = "x")))).toBe(false);
  });
});

describe("parseSoundAsset", () => {
  it("accepts a JSON string or an already-parsed object", () => {
    const asset = minimalSequence();
    expect(parseSoundAsset(JSON.stringify(asset))).toEqual(asset);
    expect(parseSoundAsset(asset)).toBe(asset);
  });

  it("throws with every validation message joined", () => {
    expect(() => parseSoundAsset({ version: 1 })).toThrowError(
      /^Invalid SoundAsset: id must be a non-empty string\. name must be a non-empty string\./,
    );
  });

  it("surfaces JSON syntax errors", () => {
    expect(() => parseSoundAsset("{not json")).toThrow(SyntaxError);
  });

  it("SoundAssetModel refuses invalid input", () => {
    expect(() => new SoundAssetModel("{}")).toThrow(/Invalid SoundAsset/);
  });
});

describe("timing resolution", () => {
  const seq = (timing?: SoundSequenceAsset["timing"]): SoundSequenceAsset => ({
    ...(minimalSequence() as unknown as SoundSequenceAsset),
    durationSec: 2,
    timing,
  });

  it("resolveSequenceTimeScale defaults to 1", () => {
    expect(resolveSequenceTimeScale(seq())).toBe(1);
  });

  it("targetDurationSec wins and is divided by playbackRate", () => {
    expect(resolveSequenceTimeScale(seq(), { targetDurationSec: 1 })).toBe(0.5);
    expect(resolveSequenceTimeScale(seq(), { targetDurationSec: 1, playbackRate: 2 })).toBe(0.25);
    expect(
      resolveSequenceTimeScale(seq({ fpsBasis: 60 }), { targetDurationSec: 4, targetFps: 120 }),
    ).toBe(2);
  });

  it("ignores non-positive or non-finite overrides", () => {
    for (const bad of [0, -1, NaN, Infinity]) {
      expect(resolveSequenceTimeScale(seq(), { playbackRate: bad })).toBe(1);
      expect(resolveSequenceTimeScale(seq(), { targetDurationSec: bad })).toBe(1);
    }
  });

  it("FPS-locked sequences scale from their basis to the target FPS", () => {
    const locked = seq({ fpsBasis: ARCADE_REFRESH_HZ });
    expect(resolveSequenceTimeScale(locked, { targetFps: 60 })).toBeCloseTo(
      ARCADE_REFRESH_HZ / 60,
      10,
    );
    expect(
      resolveSequenceTimeScale(seq({ fpsBasis: 60, lockToFps: false }), { targetFps: 30 }),
    ).toBe(1);
    expect(resolveSequenceTimeScale(seq(), { targetFps: 30 })).toBe(1);
  });

  it("SoundAssetModel.effectiveTiming scales sequence duration", () => {
    const model = new SoundAssetModel(seq({ fpsBasis: 60 }));
    expect(model.effectiveTiming({ targetFps: 120 }).durationSec).toBeCloseTo(1, 10);
  });

  const loop = (
    lfo: Partial<NonNullable<SoundLoopAsset["lfo"]>>,
    timing?: SoundLoopAsset["timing"],
  ) =>
    ({
      ...(minimalLfoLoop() as unknown as SoundLoopAsset),
      lfo: { shape: "triangle", loHz: 1, hiHz: 2, ...lfo },
      timing,
    }) as SoundLoopAsset;

  it("resolveLoopTiming prefers rateHz, then periodSec, then framesPerCycle", () => {
    expect(resolveLoopTiming(loop({ rateHz: 4, periodSec: 1 })).periodSec).toBe(0.25);
    expect(resolveLoopTiming(loop({ periodSec: 0.5, framesPerCycle: 10 })).rateHz).toBe(2);
    const frames = resolveLoopTiming(loop({ framesPerCycle: 25 }, { fpsBasis: ARCADE_REFRESH_HZ }));
    expect(frames.periodSec).toBeCloseTo(25 / ARCADE_REFRESH_HZ, 10);
  });

  it("resolveLoopTiming speeds up with playbackRate and FPS lock", () => {
    const l = loop({ rateHz: 4 }, { fpsBasis: 60 });
    expect(resolveLoopTiming(l, { playbackRate: 2 }).rateHz).toBe(8);
    expect(resolveLoopTiming(l, { targetFps: 30 }).rateHz).toBe(2);
    const unlocked = loop({ rateHz: 4 }, { fpsBasis: 60, lockToFps: false });
    expect(resolveLoopTiming(unlocked, { targetFps: 30 }).rateHz).toBe(4);
  });

  it("resolveLoopTiming reads pattern loop periods", () => {
    const pattern = minimalPatternLoop() as unknown as SoundLoopAsset;
    expect(resolveLoopTiming(pattern).periodSec).toBe(0.25);
  });

  it("the siren-eyes sample keeps its authored 3.8 Hz rate at any FPS (lockToFps false)", () => {
    const siren = parseSoundAsset(readFixtureJson("siren-eyes.sound")) as SoundLoopAsset;
    const t = resolveLoopTiming(siren, { targetFps: 30 });
    expect(t.rateHz).toBeCloseTo(3.8, 10);
    expect(new SoundAssetModel(siren).effectiveTiming().periodSec).toBeCloseTo(1 / 3.8, 10);
  });

  it("resolveEventDelaySec prefers seconds, then frames, else 0", () => {
    expect(resolveEventDelaySec({ sweep: [], delaySec: 0.1, delayFrames: 30 })).toBe(0.1);
    expect(resolveEventDelaySec({ sweep: [], delayFrames: 30 })).toBe(0.5);
    expect(resolveEventDelaySec({ sweep: [], delayFrames: 30 }, 30)).toBe(1);
    expect(resolveEventDelaySec({ sweep: [], delayFrames: 30 }, 0)).toBe(0);
    expect(resolveEventDelaySec({ sweep: [] })).toBe(0);
  });

  it("captured sample delayFrames agree with their delaySec at the recorded fpsBasis", () => {
    const asset = parseSoundAsset(
      readFixtureJson("captured-sound-untangle-2-2.sound"),
    ) as SoundSequenceAsset;
    const fps = asset.timing!.fpsBasis;
    for (const evt of asset.tracks.flatMap((t) => t.events)) {
      if (evt.delayFrames === undefined || evt.delaySec === undefined) continue;
      expect(resolveEventDelaySec({ ...evt, delaySec: undefined }, fps)).toBeCloseTo(
        evt.delaySec,
        2,
      );
    }
  });
});

describe("wavetables", () => {
  it.each(Object.entries(BUILTIN_WAVES))(
    "builtin %s is 32 integer steps in [0, 15]",
    (_n, table) => {
      expect(table).toHaveLength(32);
      for (const v of table) {
        expect(Number.isInteger(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(15);
      }
    },
  );

  it("builtin waves pass custom-wave validation", () => {
    const a = variant(minimalSequence, (s) => (s.customWaves = { ...BUILTIN_WAVES }));
    expect(validateSoundAsset(a).valid).toBe(true);
  });

  it("computeWaveFourierSeries matches the analytic square-wave series", () => {
    const square = Array.from({ length: 32 }, (_, i) => (i < 16 ? 15 : 0));
    const { real, imag } = computeWaveFourierSeries(square, 9);
    expect(real[0]).toBe(0);
    expect(imag[0]).toBe(0);
    for (let k = 1; k <= 9; k++) {
      const mag = Math.hypot(real[k], imag[k]);
      if (k % 2 === 1) {
        expect(mag).toBeCloseTo(4 / (Math.PI * k), 4);
        expect(real[k]).toBeCloseTo(0, 4); // odd-symmetric -> pure sine terms
      } else {
        expect(mag).toBeCloseTo(0, 5);
      }
    }
  });

  it("computeWaveFourierSeries of a flat table is silent", () => {
    const { real, imag } = computeWaveFourierSeries(
      Array.from({ length: 32 }, () => 15),
      16,
    );
    for (let k = 1; k <= 16; k++) {
      expect(Math.abs(real[k]) + Math.abs(imag[k])).toBeLessThan(1e-5);
    }
  });

  it("computeWaveFourierSeries fundamental of the soft wave dominates", () => {
    const { real, imag } = computeWaveFourierSeries(BUILTIN_WAVES.soft, 8);
    const h1 = Math.hypot(real[1], imag[1]);
    for (let k = 2; k <= 8; k++) expect(Math.hypot(real[k], imag[k])).toBeLessThan(h1 * 0.1);
  });

  it("computePeriodicWaveUnitRms gives 1/sqrt(2) for a sine", () => {
    expect(computePeriodicWaveUnitRms([0, 0], [0, 1])).toBeCloseTo(Math.SQRT1_2, 4);
    expect(computePeriodicWaveUnitRms([0, 3], [0, 0])).toBeCloseTo(Math.SQRT1_2, 4);
  });

  it("computePeriodicWaveUnitRms of a band-limited square is reduced by Gibbs overshoot", () => {
    const { real, imag } = computeWaveFourierSeries(
      Array.from({ length: 32 }, (_, i) => (i < 16 ? 15 : 0)),
      31,
    );
    const rms = computePeriodicWaveUnitRms(real, imag);
    // Peak-normalising a band-limited square overshoots ~18% (Gibbs), so RMS ~= 1 / 1.18.
    expect(rms).toBeGreaterThan(0.8);
    expect(rms).toBeLessThan(0.9);
  });

  it("computePeriodicWaveUnitRms falls back to 0.707 for silence and floors at 0.15", () => {
    expect(computePeriodicWaveUnitRms([0, 0, 0], [0, 0, 0])).toBe(0.707);
    // A single very narrow spike: RMS of a near-impulse is tiny, so the floor applies.
    const n = 256;
    const spike = Array.from({ length: n }, (_, k) => (k === 0 ? 0 : 1));
    expect(
      computePeriodicWaveUnitRms(
        spike,
        Array.from({ length: n }, () => 0),
      ),
    ).toBe(0.15);
  });
});
