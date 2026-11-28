import { sliceMono16k, wavToMonoFloat32 } from './audio.js';
import { extractWav } from './ffmpeg.js';

const LANGUAGES = { ru: 'russian', en: 'english' };

function chunksToSegments(chunks, offset) {
  const pieces = [];
  for (const chunk of chunks || []) {
    const text = String(chunk.text || '').trim();
    const [rawStart, rawEnd] = chunk.timestamp || [];
    if (!text || rawStart == null) continue;
    const start = Number(rawStart) + offset;
    const end = (rawEnd == null ? Number(rawStart) + 0.3 : Number(rawEnd)) + offset;
    if (end <= start) continue;
    pieces.push({ start, end, text });
  }
  if (!pieces.length) return [];
  const phrase = pieces.some((piece) => piece.text.split(/\s+/).length > 3 || piece.end - piece.start > 2.2);
  if (phrase) {
    return pieces.map((piece) => ({ ...piece, words: null }));
  }
  const segments = [];
  let current = [];
  const flush = () => {
    if (!current.length) return;
    segments.push({
      start: current[0].start,
      end: current[current.length - 1].end,
      text: current.map((word) => word.text).join(' '),
      words: current.slice(),
    });
    current = [];
  };
  for (const word of pieces) {
    if (current.length) {
      const gap = word.start - current[current.length - 1].end;
      const previous = current[current.length - 1].text;
      if (gap > 0.6 || current.length >= 12 || /[.!?…]$/.test(previous)) flush();
    }
    current.push(word);
  }
  flush();
  return segments;
}

function runWorker(samples, language, model, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./whisper.worker.js', import.meta.url), { type: 'module' });
    const copy = samples.slice();
    const finish = (error, value) => {
      worker.terminate();
      if (error) reject(error);
      else resolve(value);
    };
    worker.onerror = (event) => finish(new Error(event.message || 'Whisper worker упал'));
    worker.onmessage = (event) => {
      const data = event.data || {};
      if (data.type === 'progress') onProgress?.(data);
      else if (data.type === 'result') finish(null, data);
      else if (data.type === 'error') finish(new Error(data.message || 'Ошибка расшифровки'));
    };
    worker.postMessage({ samples: copy, language, model }, [copy.buffer]);
  });
}

export async function transcribeFile({ file, audioBuffer, start, end, language, model, onProgress, onLog }) {
  if (end - start > 20 * 60) {
    throw new Error('Фрагмент длиннее 20 минут. Сузьте начало и конец: модель считается в браузере.');
  }
  let samples = null;
  let via = '';
  onProgress?.({ detail: 'Извлекаю звук через ffmpeg.wasm…' });
  try {
    const extracted = await extractWav(file, start, end);
    samples = wavToMonoFloat32(extracted.bytes);
    via = extracted.multithreaded ? 'ffmpeg.wasm (потоки)' : 'ffmpeg.wasm';
    onLog?.(`FFmpeg извлёк аудио, ${samples.length} сэмплов, ${via}.`);
  } catch (error) {
    onLog?.(`FFmpeg не извлёк звук (${error.message}). Беру декодер браузера.`);
    if (!audioBuffer) throw error;
    samples = await sliceMono16k(audioBuffer, start, end);
    via = 'WebAudio';
  }
  onProgress?.({ detail: 'Загружаю Whisper и расшифровываю на устройстве…' });
  const result = await runWorker(samples, LANGUAGES[language] || 'russian', model || 'tiny', onProgress);
  const segments = chunksToSegments(result.chunks, start);
  if (!segments.length && result.text) {
    segments.push({ start, end, text: String(result.text).trim(), words: null });
  }
  return {
    text: String(result.text || '').trim(),
    segments,
    device: result.device,
    via,
  };
}
