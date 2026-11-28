/** Load ffmpeg.wasm from same-origin files. Multi-thread core needs cross-origin isolation. */

function assetUrl(path) {
  const base = new URL(import.meta.env.BASE_URL, window.location.href);
  return new URL(path, base).href;
}

let loading = null;

export function ffmpegIsolated() {
  return self.crossOriginIsolated === true;
}

export async function loadFfmpeg(onLog) {
  if (loading) return loading;
  loading = (async () => {
    const { FFmpeg } = await import(/* @vite-ignore */ assetUrl('vendor/ffmpeg/index.js'));
    const { toBlobURL } = await import(/* @vite-ignore */ assetUrl('vendor/util/index.js'));
    const ffmpeg = new FFmpeg();
    if (onLog) ffmpeg.on('log', ({ message }) => onLog(message));
    const mt = ffmpegIsolated();
    const dir = assetUrl(mt ? 'vendor/core-mt/' : 'vendor/core/');
    const config = {
      coreURL: await toBlobURL(new URL('ffmpeg-core.js', dir).href, 'text/javascript'),
      wasmURL: await toBlobURL(new URL('ffmpeg-core.wasm', dir).href, 'application/wasm'),
    };
    if (mt) {
      config.workerURL = await toBlobURL(new URL('ffmpeg-core.worker.js', dir).href, 'text/javascript');
    }
    await ffmpeg.load(config);
    return { ffmpeg, multithreaded: mt };
  })().catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

export async function extractWav(file, start, end, onLog) {
  const { ffmpeg, multithreaded } = await loadFfmpeg(onLog);
  const input = 'in-audio.bin';
  const output = 'speech.wav';
  await ffmpeg.writeFile(input, new Uint8Array(await file.arrayBuffer()));
  try {
    const code = await ffmpeg.exec([
      '-ss', start.toFixed(3),
      '-to', end.toFixed(3),
      '-i', input,
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-f', 'wav',
      output,
    ]);
    if (code !== 0) throw new Error(`ffmpeg завершился с кодом ${code}`);
    const data = await ffmpeg.readFile(output);
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    return { bytes, multithreaded };
  } finally {
    await ffmpeg.deleteFile(input).catch(() => {});
    await ffmpeg.deleteFile(output).catch(() => {});
  }
}
