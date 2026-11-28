import { Muxer, ArrayBufferTarget } from 'mp4-muxer';
import { sliceStereo } from './audio.js';
import { drawCrop, seekVideo, targetSize } from './crop.js';
import { loadFfmpeg } from './ffmpeg.js';
import { buildScreens, drawScreen, screenAt } from './subtitles.js';

const FPS = 24;

async function supportedVideo(width, height) {
  const candidates = ['prefer-hardware', 'prefer-software'];
  for (const hardwareAcceleration of candidates) {
    const config = {
      codec: 'avc1.420028',
      width,
      height,
      bitrate: 2_200_000,
      framerate: FPS,
      avc: { format: 'avc' },
      latencyMode: 'quality',
      hardwareAcceleration,
    };
    const support = await VideoEncoder.isConfigSupported(config);
    if (support.supported) return support.config || config;
  }
  throw new Error('Этот Chrome не кодирует H.264 выбранного размера.');
}

async function supportedAudio() {
  const config = {
    codec: 'mp4a.40.2',
    sampleRate: 48000,
    numberOfChannels: 2,
    bitrate: 128_000,
  };
  if (typeof AudioEncoder === 'undefined') return null;
  const support = await AudioEncoder.isConfigSupported(config);
  return support.supported ? (support.config || config) : null;
}

function paint(ctx, video, screenTime, options, screens) {
  drawCrop(ctx, video, options.cropMode, options.cropMode === 'face' ? options.faceBias : null);
  drawScreen(ctx, ctx.canvas.width, ctx.canvas.height, screenAt(screens, screenTime), options.style, screenTime);
}

async function encodeAudio(muxer, audioBuffer, start, end) {
  const config = await supportedAudio();
  if (!config || !audioBuffer) return false;
  const rendered = await sliceStereo(audioBuffer, start, end, 48000);
  const frames = rendered.length;
  const left = rendered.getChannelData(0);
  const right = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : left;
  let failed = null;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
    error: (error) => { failed = error; },
  });
  encoder.configure(config);
  const chunkFrames = 2048;
  for (let offset = 0; offset < frames; offset += chunkFrames) {
    const count = Math.min(chunkFrames, frames - offset);
    const interleaved = new Float32Array(count * 2);
    for (let i = 0; i < count; i += 1) {
      interleaved[i * 2] = left[offset + i];
      interleaved[i * 2 + 1] = right[offset + i];
    }
    const data = new AudioData({
      format: 'f32',
      sampleRate: 48000,
      numberOfFrames: count,
      numberOfChannels: 2,
      timestamp: Math.round((offset / 48000) * 1_000_000),
      data: interleaved,
    });
    encoder.encode(data);
    data.close();
    if (failed) throw failed;
  }
  await encoder.flush();
  if (failed) throw failed;
  encoder.close();
  return true;
}

async function muxWithFfmpeg(videoBlob, file, start, end, onLog) {
  const { ffmpeg } = await loadFfmpeg();
  await ffmpeg.writeFile('video.mp4', new Uint8Array(await videoBlob.arrayBuffer()));
  await ffmpeg.writeFile('source.bin', new Uint8Array(await file.arrayBuffer()));
  try {
    const code = await ffmpeg.exec([
      '-i', 'video.mp4',
      '-ss', start.toFixed(3),
      '-to', end.toFixed(3),
      '-i', 'source.bin',
      '-map', '0:v:0',
      '-map', '1:a:0?',
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-shortest',
      'out.mp4',
    ]);
    if (code !== 0) throw new Error(`ffmpeg не склеил звук (${code})`);
    const data = await ffmpeg.readFile('out.mp4');
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    return new Blob([bytes], { type: 'video/mp4' });
  } finally {
    await ffmpeg.deleteFile('video.mp4').catch(() => {});
    await ffmpeg.deleteFile('source.bin').catch(() => {});
    await ffmpeg.deleteFile('out.mp4').catch(() => {});
  }
}

export async function exportMp4(options) {
  if (typeof VideoEncoder === 'undefined') {
    throw new Error('Нужен Chrome или Edge на компьютере: в этом браузере нет WebCodecs.');
  }
  const { video, trimStart, trimEnd, onProgress, onLog } = options;
  const duration = Math.max(0.2, trimEnd - trimStart);
  const total = Math.max(1, Math.round(duration * FPS));
  const { w, h } = targetSize(options.aspect);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { alpha: false });
  const screens = buildScreens(options.segments || [], options.style);
  await document.fonts.load('700 64px Inter').catch(() => {});

  const audioChunks = [];
  let audioMeta = null;
  if (options.audioBuffer && await supportedAudio()) {
    try {
      const rendered = await sliceStereo(options.audioBuffer, trimStart, trimEnd, 48000);
      const audioConfig = await supportedAudio();
      let audioError = null;
      const audioEncoder = new AudioEncoder({
        output: (chunk, meta) => {
          audioChunks.push(chunk);
          if (meta) audioMeta = meta;
        },
        error: (error) => { audioError = error; },
      });
      audioEncoder.configure(audioConfig);
      const frames = rendered.length;
      const left = rendered.getChannelData(0);
      const right = rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : left;
      const chunkFrames = 2048;
      for (let offset = 0; offset < frames; offset += chunkFrames) {
        const count = Math.min(chunkFrames, frames - offset);
        const interleaved = new Float32Array(count * 2);
        for (let i = 0; i < count; i += 1) {
          interleaved[i * 2] = left[offset + i];
          interleaved[i * 2 + 1] = right[offset + i];
        }
        const data = new AudioData({
          format: 'f32',
          sampleRate: 48000,
          numberOfFrames: count,
          numberOfChannels: 2,
          timestamp: Math.round((offset / 48000) * 1_000_000),
          data: interleaved,
        });
        audioEncoder.encode(data);
        data.close();
        if (audioError) throw audioError;
      }
      await audioEncoder.flush();
      audioEncoder.close();
      if (audioError) throw audioError;
    } catch (error) {
      audioChunks.length = 0;
      onLog?.(`Кодировщик AAC не собрал звук (${error.message}). Доклею через ffmpeg.wasm.`);
    }
  }

  const videoConfig = await supportedVideo(w, h);
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: w, height: h, frameRate: FPS },
    audio: audioChunks.length ? { codec: 'aac', numberOfChannels: 2, sampleRate: 48000 } : undefined,
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });
  let videoError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (error) => { videoError = error; },
  });
  encoder.configure(videoConfig);

  for (let index = 0; index < total; index += 1) {
    const time = Math.min(trimEnd, trimStart + index / FPS);
    await seekVideo(video, time);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    paint(ctx, video, time, options, screens);
    const frame = new VideoFrame(canvas, {
      timestamp: Math.round((index / FPS) * 1_000_000),
      duration: Math.round(1_000_000 / FPS),
      alpha: 'discard',
    });
    encoder.encode(frame, { keyFrame: index % (FPS * 2) === 0 });
    frame.close();
    if (videoError) throw videoError;
    onProgress?.((index + 1) / total);
  }
  await encoder.flush();
  if (videoError) throw videoError;
  encoder.close();

  for (const chunk of audioChunks) muxer.addAudioChunk(chunk, audioMeta);
  muxer.finalize();
  const videoBlob = new Blob([muxer.target.buffer], { type: 'video/mp4' });
  if (options.audioBuffer && !audioChunks.length && options.file && options.file.size <= 200 * 1024 * 1024) {
    return muxWithFfmpeg(videoBlob, options.file, trimStart, trimEnd, onLog);
  }
  return videoBlob;
}
