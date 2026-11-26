import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { listFixtures, readFixtureArrayBuffer, sine } from "../test/fixtures";
import { decodeAudioFile, encodeWav16BitPcm, mixToMono } from "./wavCodec";

interface WavSpec {
  format: number; // 1 = PCM int, 3 = IEEE float, 0xfffe = extensible
  channels: number;
  sampleRate: number;
  bitDepth: number;
  /** Interleaved raw sample bytes. */
  data: Uint8Array;
  /** Chunks inserted between fmt and data, e.g. LIST. */
  extraChunks?: Array<{ id: string; body: Uint8Array }>;
  /** Sub-format for WAVE_FORMAT_EXTENSIBLE. */
  subFormat?: number;
  /** Override the data chunk's declared size. */
  declaredDataSize?: number;
}

/** Builds a RIFF/WAVE file byte-for-byte so every decoder branch can be exercised. */
function buildWav(spec: WavSpec): ArrayBuffer {
  const fmtSize = spec.format === 0xfffe ? 40 : 16;
  const extras = spec.extraChunks ?? [];
  const extrasBytes = extras.reduce((n, c) => n + 8 + c.body.length + (c.body.length % 2), 0);
  const total = 12 + 8 + fmtSize + extrasBytes + 8 + spec.data.length;
  const buf = new ArrayBuffer(total);
  const v = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const ascii = (o: number, s: string) =>
    [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));

  ascii(0, "RIFF");
  v.setUint32(4, total - 8, true);
  ascii(8, "WAVE");
  let o = 12;
  ascii(o, "fmt ");
  v.setUint32(o + 4, fmtSize, true);
  const blockAlign = (spec.channels * spec.bitDepth) / 8;
  v.setUint16(o + 8, spec.format, true);
  v.setUint16(o + 10, spec.channels, true);
  v.setUint32(o + 12, spec.sampleRate, true);
  v.setUint32(o + 16, spec.sampleRate * blockAlign, true);
  v.setUint16(o + 20, blockAlign, true);
  v.setUint16(o + 22, spec.bitDepth, true);
  if (fmtSize === 40) {
    v.setUint16(o + 24, 22, true); // cbSize
    v.setUint16(o + 26, spec.bitDepth, true); // valid bits
    v.setUint32(o + 28, 0, true); // channel mask
    v.setUint16(o + 32, spec.subFormat ?? 1, true); // GUID's first two bytes = format tag
  }
  o += 8 + fmtSize;
  for (const c of extras) {
    ascii(o, c.id);
    v.setUint32(o + 4, c.body.length, true);
    u8.set(c.body, o + 8);
    o += 8 + c.body.length + (c.body.length % 2);
  }
  ascii(o, "data");
  v.setUint32(o + 4, spec.declaredDataSize ?? spec.data.length, true);
  u8.set(spec.data, o + 8);
  return buf;
}

function bytes(write: (v: DataView) => void, length: number): Uint8Array {
  const buf = new ArrayBuffer(length);
  write(new DataView(buf));
  return new Uint8Array(buf);
}

async function blobBytes(blob: Blob): Promise<ArrayBuffer> {
  return blob.arrayBuffer();
}

describe("encodeWav16BitPcm", () => {
  it("writes a canonical 44-byte mono PCM header", async () => {
    const blob = encodeWav16BitPcm(new Float32Array(100), 22050);
    expect(blob.type).toBe("audio/wav");
    expect(blob.size).toBe(44 + 200);
    const v = new DataView(await blobBytes(blob));
    const str = (o: number) => String.fromCharCode(...new Uint8Array(v.buffer, o, 4));
    expect(str(0)).toBe("RIFF");
    expect(v.getUint32(4, true)).toBe(36 + 200);
    expect(str(8)).toBe("WAVE");
    expect(str(12)).toBe("fmt ");
    expect(v.getUint32(16, true)).toBe(16);
    expect(v.getUint16(20, true)).toBe(1); // PCM
    expect(v.getUint16(22, true)).toBe(1); // mono
    expect(v.getUint32(24, true)).toBe(22050);
    expect(v.getUint32(28, true)).toBe(44100); // byte rate
    expect(v.getUint16(32, true)).toBe(2); // block align
    expect(v.getUint16(34, true)).toBe(16);
    expect(str(36)).toBe("data");
    expect(v.getUint32(40, true)).toBe(200);
  });

  it("maps full scale to the int16 limits and clamps overs", async () => {
    const blob = encodeWav16BitPcm(Float32Array.of(1, -1, 0, 2, -3, 0.5, -0.5), 8000);
    const v = new DataView(await blobBytes(blob));
    const s = (i: number) => v.getInt16(44 + i * 2, true);
    expect([s(0), s(1), s(2), s(3), s(4)]).toEqual([32767, -32768, 0, 32767, -32768]);
    expect(s(5)).toBe(16383);
    expect(s(6)).toBe(-16384);
  });

  it("encodes an empty buffer as a header-only file", async () => {
    const blob = encodeWav16BitPcm(new Float32Array(0), 48000);
    expect(blob.size).toBe(44);
    const decoded = await decodeAudioFile(await blobBytes(blob));
    expect(decoded.samples).toHaveLength(0);
    expect(decoded.durationSec).toBe(0);
  });
});

describe("decodeAudioFile: RIFF/WAVE parsing", () => {
  it("round-trips encodeWav16BitPcm within two LSBs", async () => {
    const original = sine(997, 48000, 0.05, 0.9);
    const decoded = await decodeAudioFile(await blobBytes(encodeWav16BitPcm(original, 48000)));
    expect(decoded).toMatchObject({ sampleRate: 48000, channels: 1, bitDepth: 16 });
    expect(decoded.samples).toHaveLength(original.length);
    expect(decoded.durationSec).toBeCloseTo(0.05, 6);
    for (let i = 0; i < original.length; i++) {
      // Up to 1 LSB from truncation plus the 32767-vs-32768 scale mismatch.
      expect(Math.abs(decoded.samples[i] - original[i])).toBeLessThanOrEqual(2 / 32768);
    }
  });

  it("decodes 8-bit unsigned PCM", async () => {
    const wav = buildWav({
      format: 1,
      channels: 1,
      sampleRate: 8000,
      bitDepth: 8,
      data: Uint8Array.of(0, 128, 255),
    });
    const { samples, bitDepth } = await decodeAudioFile(wav);
    expect(bitDepth).toBe(8);
    expect(Array.from(samples)).toEqual([-1, 0, 127 / 128]);
  });

  it("decodes 24-bit signed PCM, including negative sign extension", async () => {
    const data = bytes((v) => {
      const put = (o: number, x: number) => {
        v.setUint8(o, x & 0xff);
        v.setUint8(o + 1, (x >> 8) & 0xff);
        v.setUint8(o + 2, (x >> 16) & 0xff);
      };
      put(0, 0x400000); // +0.5
      put(3, -0x800000); // -1
      put(6, -1); // -1 LSB
    }, 9);
    const { samples } = await decodeAudioFile(
      buildWav({ format: 1, channels: 1, sampleRate: 48000, bitDepth: 24, data }),
    );
    expect(samples[0]).toBeCloseTo(0.5, 7);
    expect(samples[1]).toBe(-1);
    expect(samples[2]).toBeCloseTo(-1 / 8388608, 12);
  });

  it("decodes 32-bit integer PCM", async () => {
    const data = bytes((v) => {
      v.setInt32(0, 0x40000000, true);
      v.setInt32(4, -0x80000000, true);
    }, 8);
    const { samples } = await decodeAudioFile(
      buildWav({ format: 1, channels: 1, sampleRate: 48000, bitDepth: 32, data }),
    );
    expect(Array.from(samples)).toEqual([0.5, -1]);
  });

  it("decodes 32-bit IEEE float", async () => {
    const data = bytes((v) => {
      v.setFloat32(0, 0.25, true);
      v.setFloat32(4, -0.75, true);
    }, 8);
    const { samples } = await decodeAudioFile(
      buildWav({ format: 3, channels: 1, sampleRate: 44100, bitDepth: 32, data }),
    );
    expect(Array.from(samples)).toEqual([0.25, -0.75]);
  });

  it("decodes WAVE_FORMAT_EXTENSIBLE using its sub-format", async () => {
    const data = bytes((v) => v.setFloat32(0, 0.125, true), 4);
    const { samples } = await decodeAudioFile(
      buildWav({
        format: 0xfffe,
        subFormat: 3,
        channels: 1,
        sampleRate: 96000,
        bitDepth: 32,
        data,
      }),
    );
    expect(Array.from(samples)).toEqual([0.125]);
  });

  it("averages stereo to mono and reports the source channel count", async () => {
    const data = bytes((v) => {
      v.setInt16(0, 16384, true); // L frame 0
      v.setInt16(2, -16384, true); // R frame 0
      v.setInt16(4, 16384, true); // L frame 1
      v.setInt16(6, 16384, true); // R frame 1
    }, 8);
    const decoded = await decodeAudioFile(
      buildWav({ format: 1, channels: 2, sampleRate: 48000, bitDepth: 16, data }),
    );
    expect(decoded.channels).toBe(2);
    expect(Array.from(decoded.samples)).toEqual([0, 0.5]);
    expect(decoded.durationSec).toBeCloseTo(2 / 48000, 12);
  });

  it("skips unknown chunks, honouring odd-size padding", async () => {
    const data = bytes((v) => v.setInt16(0, -32768, true), 2);
    const wav = buildWav({
      format: 1,
      channels: 1,
      sampleRate: 48000,
      bitDepth: 16,
      data,
      extraChunks: [
        { id: "LIST", body: new Uint8Array(5) }, // odd -> one pad byte
        { id: "junk", body: new Uint8Array(12) },
      ],
    });
    expect(Array.from((await decodeAudioFile(wav)).samples)).toEqual([-1]);
  });

  it("tolerates a data chunk that claims more bytes than the file holds", async () => {
    const data = bytes((v) => {
      v.setInt16(0, 8192, true);
      v.setInt16(2, 8192, true);
    }, 4);
    const wav = buildWav({
      format: 1,
      channels: 1,
      sampleRate: 48000,
      bitDepth: 16,
      data,
      declaredDataSize: 0x7ffffff0,
    });
    expect(Array.from((await decodeAudioFile(wav)).samples)).toEqual([0.25, 0.25]);
  });

  it("drops a trailing partial frame", async () => {
    const data = Uint8Array.of(0, 0x40, 0, 0x40, 0xff); // 2.5 16-bit frames
    const wav = buildWav({ format: 1, channels: 1, sampleRate: 48000, bitDepth: 16, data });
    expect((await decodeAudioFile(wav)).samples).toHaveLength(2);
  });
});

describe("decodeAudioFile: Web Audio fallback", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubAudioContext(result: { channels: Float32Array[]; sampleRate: number }) {
    const close = vi.fn(() => Promise.resolve());
    const decodeAudioData = vi.fn(async (_data: ArrayBuffer) => ({
      length: result.channels[0].length,
      numberOfChannels: result.channels.length,
      sampleRate: result.sampleRate,
      getChannelData: (ch: number) => result.channels[ch],
    }));
    class FakeAudioContext {
      decodeAudioData = decodeAudioData;
      close = close;
    }
    vi.stubGlobal("window", { AudioContext: FakeAudioContext });
    return { close, decodeAudioData };
  }

  it("hands non-RIFF input (e.g. the m4a captures) to decodeAudioData", async () => {
    const m4a = readFixtureArrayBuffer("Video_Project_3", ".m4a");
    const stub = stubAudioContext({ channels: [Float32Array.of(0.5, -0.5)], sampleRate: 44100 });
    const decoded = await decodeAudioFile(m4a);
    expect(stub.decodeAudioData).toHaveBeenCalledOnce();
    // The decoder receives a copy so the caller's buffer is not detached.
    expect(stub.decodeAudioData.mock.calls[0][0]).not.toBe(m4a);
    expect(m4a.byteLength).toBeGreaterThan(0);
    expect(decoded).toEqual({
      samples: Float32Array.of(0.5, -0.5),
      sampleRate: 44100,
      channels: 1,
      bitDepth: 32,
      durationSec: 2 / 44100,
    });
    expect(stub.close).toHaveBeenCalledOnce();
  });

  it("falls back for unsupported WAV encodings such as ADPCM", async () => {
    const wav = buildWav({
      format: 2,
      channels: 1,
      sampleRate: 8000,
      bitDepth: 4,
      data: new Uint8Array(4),
    });
    const stub = stubAudioContext({ channels: [new Float32Array(3)], sampleRate: 8000 });
    await decodeAudioFile(wav);
    expect(stub.decodeAudioData).toHaveBeenCalledOnce();
  });

  it("closes the context even when decoding fails", async () => {
    const stub = stubAudioContext({ channels: [new Float32Array(1)], sampleRate: 8000 });
    stub.decodeAudioData.mockRejectedValueOnce(new Error("EncodingError"));
    await expect(decodeAudioFile(new ArrayBuffer(16))).rejects.toThrow("EncodingError");
    expect(stub.close).toHaveBeenCalledOnce();
  });
});

describe("mixToMono", () => {
  const fakeBuffer = (channels: Float32Array[]) =>
    ({
      length: channels[0].length,
      numberOfChannels: channels.length,
      getChannelData: (ch: number) => channels[ch],
    }) as unknown as AudioBuffer;

  it("returns a copy of a mono channel", () => {
    const ch = Float32Array.of(0.1, 0.2);
    const out = mixToMono(fakeBuffer([ch]));
    expect(out).toEqual(ch);
    expect(out).not.toBe(ch);
  });

  it("averages multiple channels", () => {
    const out = mixToMono(
      fakeBuffer([
        Float32Array.of(1, 0, 0.5),
        Float32Array.of(-1, 0, 0.5),
        Float32Array.of(0, 0.6, 0.5),
      ]),
    );
    expect(out[0]).toBeCloseTo(0, 7);
    expect(out[1]).toBeCloseTo(0.2, 7);
    expect(out[2]).toBeCloseTo(0.5, 7);
  });
});

describe("decodeAudioFile: sample captures", () => {
  const wavFixtures = listFixtures((f) => f.endsWith(".wav")).map((f) =>
    f.replace(/_[0-9a-f]{8}\.wav$/, ""),
  );

  it("finds the WAV captures", () => {
    expect(wavFixtures.length).toBeGreaterThanOrEqual(15);
  });

  it.each(wavFixtures)("%s decodes as 48 kHz 16-bit mono with sane levels", async (prefix) => {
    const buf = readFixtureArrayBuffer(prefix, ".wav");
    const declaredBytes = new DataView(buf).getUint32(40, true);
    const decoded = await decodeAudioFile(buf);
    expect(decoded).toMatchObject({ sampleRate: 48000, channels: 1, bitDepth: 16 });
    expect(decoded.samples).toHaveLength(declaredBytes / 2);
    expect(decoded.durationSec).toBeCloseTo(declaredBytes / 2 / 48000, 9);
    let peak = 0;
    for (const s of decoded.samples) peak = Math.max(peak, Math.abs(s));
    expect(peak).toBeGreaterThan(0.001);
    expect(peak).toBeLessThanOrEqual(1);
  });

  it.each([
    "captured-sound-1-1-synth",
    "captured-sound-3-1-synth",
    "captured-sound-untangle-2-2-synth",
  ])("%s re-encodes to the same header and within one LSB per sample", async (prefix) => {
    const original = readFixtureArrayBuffer(prefix, ".wav");
    const decoded = await decodeAudioFile(original);
    const reencoded = await blobBytes(encodeWav16BitPcm(decoded.samples, decoded.sampleRate));
    expect(reencoded.byteLength).toBe(original.byteLength);
    expect(new Uint8Array(reencoded, 0, 44)).toEqual(new Uint8Array(original, 0, 44));
    const a = new Int16Array(original.slice(44));
    const b = new Int16Array(reencoded.slice(44));
    for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - b[i])).toBeLessThanOrEqual(1);
  });

  // KNOWN BUG: decode divides by 32768 but encode multiplies positives by 32767 and
  // truncates, so decode -> encode lowers every positive sample by 1 LSB instead of
  // reproducing the file. Remove `.fails` once the encoder rounds / uses a symmetric scale.
  it.fails("captured-sound-1-1-synth re-encodes bit-exactly", async () => {
    const original = readFixtureArrayBuffer("captured-sound-1-1-synth", ".wav");
    const decoded = await decodeAudioFile(original);
    const reencoded = await blobBytes(encodeWav16BitPcm(decoded.samples, decoded.sampleRate));
    expect(new Uint8Array(reencoded)).toEqual(new Uint8Array(original));
  });
});
