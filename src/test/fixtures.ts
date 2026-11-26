/**
 * Helpers for loading the sample captures checked into `public/assets/aistudio/`.
 * Fixture file names carry a content-hash suffix (e.g. `coin.sound_119a3c28.json`),
 * so tests look them up by their stable prefix.
 */
import fs from "node:fs";
import path from "node:path";

export const FIXTURE_DIR = path.resolve(import.meta.dirname, "../../public/assets/aistudio");

export function listFixtures(predicate: (name: string) => boolean): string[] {
  return fs.readdirSync(FIXTURE_DIR).filter(predicate).sort();
}

export function fixturePath(prefix: string, ext: string): string {
  const match = fs
    .readdirSync(FIXTURE_DIR)
    .find((name) => name.startsWith(`${prefix}_`) && name.endsWith(ext));
  if (!match) throw new Error(`No fixture matching ${prefix}_*${ext} in ${FIXTURE_DIR}`);
  return path.join(FIXTURE_DIR, match);
}

export function readFixtureText(prefix: string, ext = ".json"): string {
  return fs.readFileSync(fixturePath(prefix, ext), "utf8");
}

export function readFixtureJson(prefix: string): unknown {
  return JSON.parse(readFixtureText(prefix, ".json"));
}

/** Reads a fixture into a standalone ArrayBuffer (not a view onto Node's shared pool). */
export function readFixtureArrayBuffer(prefix: string, ext: string): ArrayBuffer {
  const buf = fs.readFileSync(fixturePath(prefix, ext));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

/** Generates a mono sine tone. */
export function sine(hz: number, sampleRate: number, durationSec: number, amp = 0.5): Float32Array {
  const n = Math.round(sampleRate * durationSec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * hz * i) / sampleRate);
  return out;
}

/** Deterministic xorshift PRNG so noise-based tests are reproducible. */
export function seededRandom(seed = 0x9e3779b9): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

/** Converts a frequency ratio to cents. */
export function cents(measuredHz: number, expectedHz: number): number {
  return 1200 * Math.log2(measuredHz / expectedHz);
}
