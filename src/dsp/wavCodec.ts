/**
 * Pure TypeScript WAV PCM decoder/encoder (16-bit PCM) and Opus/WebM audio exporter.
 */

export interface DecodedAudio {
  samples: Float32Array;
  sampleRate: number;
  channels: number;
  bitDepth: number;
  durationSec: number;
}

/**
 * Parses standard RIFF/WAVE PCM (8, 16, 24, 32-bit int and 32-bit float) directly,
 * falling back to Web Audio `decodeAudioData` for compressed containers.
 */
export async function decodeAudioFile(arrayBuffer: ArrayBuffer): Promise<DecodedAudio> {
  const view = new DataView(arrayBuffer);
  if (
    arrayBuffer.byteLength >= 44 &&
    view.getUint32(0, false) === 0x52494646 && // "RIFF"
    view.getUint32(8, false) === 0x57415645 // "WAVE"
  ) {
    try {
      return parseWavBuffer(view, arrayBuffer);
    } catch {
      // fall through to Web Audio decodeAudioData
    }
  }

  const AudioCtxCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtxCtor();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const mono = mixToMono(decoded);
    return {
      samples: mono,
      sampleRate: decoded.sampleRate,
      channels: decoded.numberOfChannels,
      bitDepth: 32,
      durationSec: mono.length / decoded.sampleRate,
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

function parseWavBuffer(view: DataView, buffer: ArrayBuffer): DecodedAudio {
  let offset = 12;
  let audioFormat = 1;
  let channels = 1;
  let sampleRate = 44100;
  let bitDepth = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.byteLength) {
    const chunkId = view.getUint32(offset, false);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyOffset = offset + 8;

    if (chunkId === 0x666d7420) {
      // "fmt "
      audioFormat = view.getUint16(bodyOffset, true);
      channels = view.getUint16(bodyOffset + 2, true);
      sampleRate = view.getUint32(bodyOffset + 4, true);
      bitDepth = view.getUint16(bodyOffset + 14, true);
      if (audioFormat === 0xfffe && chunkSize >= 40) {
        audioFormat = view.getUint16(bodyOffset + 24, true);
      }
    } else if (chunkId === 0x64617461) {
      // "data"
      dataOffset = bodyOffset;
      dataSize = Math.min(chunkSize, buffer.byteLength - bodyOffset);
      break;
    }

    offset = bodyOffset + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || (audioFormat !== 1 && audioFormat !== 3)) {
    throw new Error("Unsupported WAV format");
  }

  const bytesPerSample = bitDepth / 8;
  const frameCount = Math.floor(dataSize / (bytesPerSample * channels));
  const mono = new Float32Array(frameCount);

  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      const pos = dataOffset + (i * channels + ch) * bytesPerSample;
      let val = 0;
      if (audioFormat === 3 && bitDepth === 32) {
        val = view.getFloat32(pos, true);
      } else if (bitDepth === 8) {
        val = (view.getUint8(pos) - 128) / 128;
      } else if (bitDepth === 16) {
        val = view.getInt16(pos, true) / 32768;
      } else if (bitDepth === 24) {
        const b0 = view.getUint8(pos);
        const b1 = view.getUint8(pos + 1);
        const b2 = view.getUint8(pos + 2);
        let raw = (b2 << 16) | (b1 << 8) | b0;
        if (raw & 0x800000) raw |= ~0xffffff;
        val = raw / 8388608;
      } else if (bitDepth === 32) {
        val = view.getInt32(pos, true) / 2147483648;
      }
      sum += val;
    }
    mono[i] = sum / channels;
  }

  return {
    samples: mono,
    sampleRate,
    channels,
    bitDepth,
    durationSec: frameCount / sampleRate,
  };
}

export function mixToMono(buffer: AudioBuffer): Float32Array {
  const len = buffer.length;
  const chCount = buffer.numberOfChannels;
  if (chCount === 1) {
    return new Float32Array(buffer.getChannelData(0));
  }
  const out = new Float32Array(len);
  for (let ch = 0; ch < chCount; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      out[i] += data[i] / chCount;
    }
  }
  return out;
}

/**
 * Encodes mono Float32 samples into a standard 16-bit PCM RIFF/WAVE Blob.
 */
export function encodeWav16BitPcm(samples: Float32Array, sampleRate: number): Blob {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  // RIFF header
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");

  // fmt chunk
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);

  // data chunk
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    // Mirror the decoder's symmetric 1/32768 scale and round, so decode -> encode
    // reproduces 16-bit input exactly; +1.0 saturates to 32767.
    const scaled = Math.round(samples[i] * 0x8000);
    view.setInt16(offset, Math.max(-0x8000, Math.min(0x7fff, scaled)), true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/**
 * Encodes mono Float32 samples to compact Opus/WebM via Web Audio MediaRecorder.
 */
export async function encodeOpusWebm(
  samples: Float32Array,
  sampleRate: number,
): Promise<{ blob: Blob; mimeType: string; extension: string }> {
  const candidates = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/webm"];
  const mimeType =
    typeof MediaRecorder !== "undefined"
      ? (candidates.find((c) => MediaRecorder.isTypeSupported(c)) ?? "")
      : "";

  if (!mimeType) {
    throw new Error("Opus/WebM MediaRecorder codec is unavailable in this browser.");
  }

  const AudioCtxCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtxCtor({ sampleRate });
  const audioBuffer = ctx.createBuffer(1, samples.length, sampleRate);
  audioBuffer.getChannelData(0).set(samples);

  const src = ctx.createBufferSource();
  src.buffer = audioBuffer;
  const dest = ctx.createMediaStreamDestination();
  src.connect(dest);

  const chunks: BlobPart[] = [];
  const recorder = new MediaRecorder(dest.stream, {
    mimeType,
    audioBitsPerSecond: 96000,
  });

  const finished = new Promise<Blob>((resolve, reject) => {
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };
    recorder.onerror = () => reject(new Error("Opus/WebM encoding failed"));
    recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
  });

  recorder.start(50);
  src.start(0);
  src.onended = () => {
    setTimeout(() => {
      if (recorder.state !== "inactive") recorder.stop();
    }, 60);
  };

  try {
    const blob = await finished;
    const extension = mimeType.includes("ogg") ? "ogg" : "webm";
    return { blob, mimeType, extension };
  } finally {
    await ctx.close().catch(() => {});
  }
}
