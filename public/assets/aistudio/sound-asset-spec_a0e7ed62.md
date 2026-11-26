# SoundAsset v1 & `SoundEngine` Contract Specification

This document is the self-contained contract between **`SoundEngine`** (`src/audio/SoundEngine.ts` + `src/audio/SoundAsset.ts`) and external tools such as the **Windows 11 Flutter audio recorder/analyzer**.

Any `.sound.json` file conforming to this specification and [`docs/sound-asset.schema.json`](./sound-asset.schema.json) can be validated with `parseSoundAsset()` and played directly with:

```ts
import soundEngine, { SoundAssetModel, type SoundAsset } from "./audio/SoundEngine";

const handle = soundEngine.playAudioData(assetJson, {
  targetFps: 60.60606, // optional: links timing to ARCADE_REFRESH_HZ or SIM_FPS (60)
});
```

---

## 1. Synthesis Model (What `SoundEngine` Can Reproduce)

`SoundEngine` emulates a 3-voice, **32-step 4-bit wavetable** sound chip over Web Audio:

1. **Wavetable Synthesis (`PeriodicWave`)**:
   - Each waveform is an array of integers in **`0..15`** (32 steps recommended; minimum 2 steps).
   - `SoundEngine` computes a **64-harmonic staircase Fourier series** from the step table (preserving 4-bit quantization harmonics past harmonic 16) and loads it via `AudioContext.createPeriodicWave(real, imag)`.
2. **Envelope & Frequency Ramps (`tone()`)**:
   - Each discrete event plays one `OscillatorNode` whose frequency follows piecewise-linear ramps (`linearRampToValueAtTime`) across `[offsetSec, hz]` pairs.
   - Amplitude stays flat at `level` (`0..1`), then linearly ramps to `0` over `releaseSec` (default `0.01 s` / `10 ms`) at the end of the sweep to avoid clicks.
3. **Continuous Modulation (`LFO` Loops)**:
   - A single wavetable carrier `OscillatorNode` centered at `(loHz + hiHz) / 2` modulated by an LFO `OscillatorNode` through a `GainNode` of `±(hiHz - loHz) / 2` running at `rateHz`.
4. **Current Synthesis Limits**:
   - **Tonal wavetables only**: there is currently no white/bandpass noise generator (`AudioBufferSourceNode`). If the external analyzer detects broadband non-harmonic noise (such as the noise burst in an arcade coin insert sound), it should flag that region rather than trying to force it into a single pitch curve.
   - Normalized `level` values should be in **`0.0 .. 1.0`** (existing game SFX use `0.05 .. 0.22`).

---

## 2. Built-in 32-Step Wavetables (`BUILTIN_WAVES`)

If your Flutter DSP analyzer compares a recorded harmonic spectrum (`H1..H16`) against `SoundEngine` presets, these are the exact 32-step `0..15` integer arrays exported by `BUILTIN_WAVES`:

```json
{
  "soft": [
    8, 9, 10, 12, 13, 14, 14, 15, 15, 15, 14, 14, 13, 12, 10, 9, 8, 6, 5, 3, 2, 1, 1, 0, 0, 0, 1, 1,
    2, 3, 5, 6
  ],
  "buzz": [
    0, 1, 3, 4, 5, 7, 8, 10, 11, 12, 14, 15, 15, 14, 13, 13, 12, 11, 10, 9, 9, 8, 7, 6, 6, 5, 4, 3,
    2, 2, 1, 0
  ],
  "rasp": [
    15, 15, 15, 15, 3, 3, 3, 3, 15, 14, 13, 12, 11, 10, 8, 7, 6, 5, 4, 3, 12, 12, 12, 12, 0, 0, 0,
    0, 0, 0, 0, 0
  ],
  "pulse": [
    15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 8, 8, 8, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0
  ]
}
```

- **`"soft"`**: quantized sine (melody, sirens, eat-ghost, eat-fruit, high octave).
- **`"buzz"`**: lopsided triangle (bass, death wobble, coin).
- **`"rasp"`**: notched saw (chomp / waka).
- **`"pulse"`**: hollow asymmetric pulse (extra life `375 Hz` beep).
- If none match closely, extract one fundamental period from the recording, normalize & quantize to 32 integer steps (`0..15`), and embed it in `customWaves` under a custom key.

---

## 3. Frame-Rate Constants & Timing Rules

| Constant            | Value       | Meaning                                                                                  |
| :------------------ | :---------- | :--------------------------------------------------------------------------------------- |
| `SIM_FPS`           | `60`        | Simulation frame basis used to turn seconds into ticks (`src/game/constants.ts`)         |
| `ARCADE_REFRESH_HZ` | `60.606_06` | Original arcade CRT refresh rate (real-time loop default when `arcadeRefreshRate` is on) |
| `GAME_START_FRAMES` | `252`       | `PLAYER_ONE (135)` + `READY_FRAMES_GAME_START (117)` = `4.2 s` at `60 Hz`                |

How `playAudioData(asset, options)` resolves timing:

- **`options.targetDurationSec`** (sequences): stretches or compresses every `delaySec` / `delayFrames` and `sweep` timestamp by `targetDurationSec / asset.durationSec` (replaces hardcoded intro stretching).
- **`options.targetFps`** (when `asset.timing.lockToFps !== false`):
  - For **`kind: "sequence"`**: scales delays and sweep durations by `asset.timing.fpsBasis / options.targetFps`.
  - For **`kind: "loop"`**: scales `rateHz` by `options.targetFps / asset.timing.fpsBasis` (and `periodSec` inversely).
- **Frame-count precedence on `loop`**: `resolveLoopTiming()` reads `lfo.rateHz`, else `1 / lfo.periodSec`, else `timing.fpsBasis / lfo.framesPerCycle`. For example, a `0.4125 s` siren cycle snapped to **`25` frames at `60.60606 Hz`** plays at `60.60606 / 25 = 2.42424 Hz` (and drops proportionally if switched to `60 Hz`).

---

## 4. Two Output Asset Variants

### A. Overlapping / Multi-Voice Sequences (`kind: "sequence"`)

Use `kind: "sequence"` for discrete cues, frequency sweeps, and **simultaneous overlapping voices** (for example, `playIntro()` melody + bass, `playDeath()` wobble + dual chirps, `playExtraLife()` `375 Hz` + `3000 Hz` octaves). Each voice goes into its own entry in `tracks[]` so overlapping notes never collide.

```json
{
  "version": 1,
  "id": "intro-captured",
  "name": "Intro Theme (Dual Voice)",
  "kind": "sequence",
  "durationSec": 4.05,
  "scalable": true,
  "timing": {
    "fpsBasis": 60,
    "durationFrames": 243,
    "lockToFps": true
  },
  "tracks": [
    {
      "id": "melody",
      "name": "Lead Melody",
      "wave": "soft",
      "level": 0.16,
      "events": [
        {
          "delaySec": 0.0,
          "sweep": [
            [0, 493.88],
            [0.115, 493.88]
          ]
        },
        {
          "delaySec": 0.128,
          "sweep": [
            [0, 987.77],
            [0.115, 987.77]
          ]
        }
      ]
    },
    {
      "id": "bass",
      "name": "Root/Octave Bass",
      "wave": "buzz",
      "level": 0.12,
      "events": [
        {
          "delaySec": 0.0,
          "sweep": [
            [0, 123.47],
            [0.102, 123.47]
          ]
        },
        {
          "delaySec": 0.128,
          "sweep": [
            [0, 246.94],
            [0.102, 246.94]
          ]
        }
      ]
    }
  ]
}
```

### B. Continuous Loops (`kind: "loop"`)

#### 1. LFO-Modulated Loop (`loopMode: "lfo"`)

Use when pitch modulates periodically between `loHz` and `hiHz` (`triangle`, `sawtooth_up`, `sawtooth_down`, `sine`, or `square`):

```json
{
  "version": 1,
  "id": "siren-normal-0",
  "name": "Normal Siren Stage 0",
  "kind": "loop",
  "wave": "soft",
  "level": 0.07,
  "loopMode": "lfo",
  "timing": {
    "fpsBasis": 60.60606,
    "lockToFps": true
  },
  "lfo": {
    "shape": "triangle",
    "loHz": 440,
    "hiHz": 1000,
    "periodSec": 0.42,
    "framesPerCycle": 25
  }
}
```

#### 2. Multi-Event Pattern Loop (`loopMode: "pattern"`)

Use when a repeating sound contains rhythmic steps, alternating sweeps, or multi-voice hits that cannot be represented by one LFO (played via sample-accurate Web Audio lookahead):

```json
{
  "version": 1,
  "id": "waka-loop",
  "name": "Alternating Chomp Loop",
  "kind": "loop",
  "wave": "rasp",
  "level": 0.2,
  "loopMode": "pattern",
  "timing": {
    "fpsBasis": 60.60606,
    "lockToFps": true
  },
  "pattern": {
    "framesPerCycle": 14,
    "tracks": [
      {
        "id": "chomp",
        "wave": "rasp",
        "level": 0.2,
        "events": [
          {
            "delaySec": 0.0,
            "sweep": [
              [0, 1090],
              [0.11, 530]
            ]
          },
          {
            "delaySec": 0.115,
            "sweep": [
              [0, 410],
              [0.11, 1000]
            ]
          }
        ]
      }
    ]
  }
}
```

---

## 5. Flutter App Minimal Context Checklist

If building the Windows 11 Flutter audio capture/analyzer in a separate repository or session, provide these files from this repo as context:

1. **`docs/sound-asset-spec.md`** (this file) — complete architecture & DSP mapping rules
2. **`docs/sound-asset.schema.json`** — exact JSON validation schema
3. **`src/audio/SoundAsset.ts`** — exact TypeScript interfaces, `BUILTIN_WAVES`, and timing resolution logic
4. **`src/audio/SoundEngine.ts`** — reference synthesis implementation (`wave()`, `tone()`, `updateSiren()`, `playAudioData()`)
