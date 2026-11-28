/** Decode, slice and turn WAV bytes into the 16 kHz mono Whisper expects. */

export async function decodeAudioFile(file) {
  const ctx = new AudioContext();
  try {
    const raw = await file.arrayBuffer();
    return await ctx.decodeAudioData(raw.slice(0));
  } finally {
    await ctx.close();
  }
}

export async function sliceStereo(audioBuffer, start, end, sampleRate = 48000) {
  const duration = Math.max(0.05, end - start);
  const frames = Math.max(1, Math.ceil(duration * sampleRate));
  const offline = new OfflineAudioContext(2, frames, sampleRate);
  const source = offline.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(offline.destination);
  source.start(0, Math.max(0, start), duration);
  return offline.startRendering();
}

export async function sliceMono16k(audioBuffer, start, end) {
  const duration = Math.max(0.05, end - start);
  const rate = 16000;
  const frames = Math.max(1, Math.ceil(duration * rate));
  const offline = new OfflineAudioContext(1, frames, rate);
  const source = offline.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(offline.destination);
  source.start(0, Math.max(0, start), duration);
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0).slice();
}

export function wavToMonoFloat32(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 44 || String.fromCharCode(...bytes.slice(0, 4)) !== 'RIFF') {
    throw new Error('FFmpeg вернул не WAV');
  }
  let offset = 12;
  let channels = 1;
  let bits = 16;
  let dataOffset = 0;
  let dataSize = 0;
  let audioFormat = 1;
  while (offset + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      audioFormat = view.getUint16(offset + 8, true);
      channels = view.getUint16(offset + 10, true) || 1;
      bits = view.getUint16(offset + 22, true) || 16;
    } else if (id === 'data') {
      dataOffset = offset + 8;
      dataSize = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (!dataSize) throw new Error('В WAV нет звука');
  const bytesPerSample = bits / 8;
  const sampleCount = Math.floor(dataSize / (bytesPerSample * channels));
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      const at = dataOffset + (i * channels + channel) * bytesPerSample;
      if (bits === 16) sum += view.getInt16(at, true) / 32768;
      else if (bits === 32 && audioFormat === 3) sum += view.getFloat32(at, true);
      else if (bits === 32) sum += view.getInt32(at, true) / 2147483648;
      else sum += (bytes[at] - 128) / 128;
    }
    out[i] = sum / channels;
  }
  return out;
}
