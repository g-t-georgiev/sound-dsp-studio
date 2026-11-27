# Sound DSP Studio

A browser tool for turning recorded or imported audio into compact, chip-style game sound assets.

It captures audio from the microphone or a file, analyzes it (FFT, multi-voice pitch tracking, and REPET + HPSS source separation in a Web Worker), fits the result to a 3-voice, 32-step, 4-bit wavetable synth model, and exports a `.sound.json` file (SoundAsset v1) plus WAV/Opus renders that a game's `SoundEngine` can play back.

## Getting started

Requires [Bun](https://bun.sh).

```sh
bun install
bun run dev      # http://localhost:3000
```

Other scripts:

| Script          | What it does                        |
| :-------------- | :---------------------------------- |
| `bun run build` | Production build into `dist/`       |
| `bun run lint`  | Lint plus `tsc --noEmit` type check |
| `bun run fmt`   | Format the source                   |

## Layout

- `src/audio/` contains the SoundAsset types and validator (`SoundAsset.ts`) and the reference synth (`SoundEngine.ts`).
- `src/dsp/` contains the analyzer, FFT, source separation, WAV codec and the worker that runs them.
- `src/capture/` handles microphone and file capture.
- `docs/` holds the SoundAsset v1 contract: [`sound-asset-spec.md`](docs/sound-asset-spec.md) and the JSON Schema [`sound-asset.schema.json`](docs/sound-asset.schema.json).
- `public/assets/aistudio/` has sample captures and exported `.sound.json` assets.
- `flutter_app/` is an early, unbuilt Windows desktop port (Flutter + Rust/WASAPI). See its own [README](flutter_app/README.md), and [`docs/FLUTTER_WORKFLOW.md`](docs/FLUTTER_WORKFLOW.md) for how to set up, run, test, build and find the executable.
