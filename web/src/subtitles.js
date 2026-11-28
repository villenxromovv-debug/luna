/**
 * Burned-in caption layout ported from luna/clipper/subtitles.py (MIT).
 * Presets: classic, bold, plate, top, accent, shadow, mono, karaoke.
 */

export const SUBTITLE_STYLES = {
  classic: { font_scale: 0.055, stroke_scale: 0.10, fill: 'white', stroke_fill: 'black', anchor_y: 0.86, uppercase: false, plate: false, plate_fill: [0, 0, 0, 170], plate_padding: 0.55, plate_radius: 0.30 },
  bold: { font_scale: 0.07, stroke_scale: 0.18, fill: 'white', stroke_fill: 'black', anchor_y: 0.86, uppercase: false, plate: false, plate_fill: [0, 0, 0, 170], plate_padding: 0.55, plate_radius: 0.30 },
  plate: { font_scale: 0.055, stroke_scale: 0.06, fill: 'white', stroke_fill: 'black', anchor_y: 0.86, uppercase: false, plate: true, plate_fill: [0, 0, 0, 170], plate_padding: 0.55, plate_radius: 0.30 },
  top: { font_scale: 0.055, stroke_scale: 0.10, fill: 'white', stroke_fill: 'black', anchor_y: 0.30, uppercase: false, plate: false, plate_fill: [0, 0, 0, 170], plate_padding: 0.55, plate_radius: 0.30 },
  accent: { font_scale: 0.055, stroke_scale: 0.12, fill: 'white', stroke_fill: [255, 226, 0], anchor_y: 0.86, uppercase: false, plate: false, plate_fill: [0, 0, 0, 170], plate_padding: 0.55, plate_radius: 0.30 },
  shadow: { font_scale: 0.062, stroke_scale: 0, fill: 'white', stroke_fill: 'black', anchor_y: 0.86, uppercase: false, plate: false, plate_fill: [0, 0, 0, 170], plate_padding: 0.55, plate_radius: 0.30, shadow: true },
  mono: { font_scale: 0.048, stroke_scale: 0.08, fill: 'white', stroke_fill: 'black', anchor_y: 0.86, uppercase: true, plate: false, plate_fill: [0, 0, 0, 170], plate_padding: 0.55, plate_radius: 0.30 },
  karaoke: { font_scale: 0.062, stroke_scale: 0.14, fill: 'white', stroke_fill: 'black', anchor_y: 0.86, uppercase: false, plate: false, plate_fill: [0, 0, 0, 170], plate_padding: 0.55, plate_radius: 0.30, karaoke: true, highlight_fill: [255, 226, 0] },
};

export const STYLE_LABELS = {
  classic: 'Классика',
  bold: 'Жирный',
  plate: 'Плашка',
  top: 'Сверху',
  accent: 'Акцент',
  shadow: 'Тень',
  mono: 'Моно',
  karaoke: 'Караоке',
};

const MIN_WORDS = 2;
const MAX_WORDS = 4;
const MIN_SCREEN_SECONDS = 0.6;
const MAX_SCREEN_SECONDS = 3.2;
const MIN_CHUNK_SECONDS = 0.35;
const CUE_MAX_GAP = 0.45;
const CLOSERS = new Set(`"'»”’)]}`.split(''));
const PUNCT = new Set(',;:.!?…—–'.split(''));

export function resolveStyle(name) {
  return SUBTITLE_STYLES[name] || SUBTITLE_STYLES.classic;
}

export function normalizeText(text) {
  let cleaned = String(text || '').split(/\s+/).filter(Boolean).join(' ');
  while (cleaned.startsWith('>>') || cleaned.startsWith('››') || cleaned.startsWith('>') || cleaned.startsWith('›')) {
    cleaned = cleaned.replace(/^[>›]+/, '').trimStart();
  }
  return cleaned;
}

function endsWithPunctuation(word) {
  let bare = word;
  while (bare && CLOSERS.has(bare.at(-1))) bare = bare.slice(0, -1);
  return Boolean(bare) && PUNCT.has(bare.at(-1));
}

export function chunkText(text) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const chunks = [];
  let index = 0;
  while (index < words.length) {
    const window = Math.min(MAX_WORDS, words.length - index);
    let take = window;
    for (let candidate = window; candidate >= MIN_WORDS; candidate -= 1) {
      if (endsWithPunctuation(words[index + candidate - 1])) {
        take = candidate;
        break;
      }
    }
    chunks.push(words.slice(index, index + take));
    index += take;
  }
  rebalance(chunks);
  return chunks;
}

function rebalance(chunks) {
  let index = 0;
  while (index < chunks.length) {
    const chunk = chunks[index];
    let guard = 0;
    while (chunk.length < MIN_WORDS && chunks.length > 1 && guard < MAX_WORDS) {
      guard += 1;
      const previous = index > 0 ? chunks[index - 1] : null;
      const following = index + 1 < chunks.length ? chunks[index + 1] : null;
      if (previous && previous.length > MIN_WORDS) {
        chunk.unshift(previous.pop());
      } else if (following && following.length > MIN_WORDS) {
        chunk.push(following.shift());
      } else if (previous && previous.length + chunk.length <= MAX_WORDS) {
        previous.push(...chunk);
        chunks.splice(index, 1);
        index -= 1;
        break;
      } else if (following && chunk.length + following.length <= MAX_WORDS) {
        chunk.push(...following);
        chunks.splice(index + 1, 1);
      } else {
        break;
      }
    }
    index += 1;
  }
}

export function mergeShortChunks(chunks, duration) {
  const merged = chunks.map((chunk) => chunk.slice());
  let index = 0;
  while (index < merged.length && merged.length > 1) {
    const totalWords = merged.reduce((sum, chunk) => sum + chunk.length, 0) || 1;
    if (duration * merged[index].length / totalWords >= MIN_CHUNK_SECONDS) {
      index += 1;
      continue;
    }
    const neighbours = [];
    if (index > 0) neighbours.push(index - 1);
    if (index + 1 < merged.length) neighbours.push(index + 1);
    neighbours.sort((a, b) => merged[a].length - merged[b].length);
    const target = neighbours.find((j) => merged[j].length + merged[index].length <= MAX_WORDS);
    if (target == null) {
      index += 1;
      continue;
    }
    if (target < index) {
      merged[target].push(...merged[index]);
      merged.splice(index, 1);
      index = Math.max(0, target);
    } else {
      merged[target].unshift(...merged[index]);
      merged.splice(index, 1);
    }
  }
  return merged;
}

export function allocateWindows(start, end, wordCounts) {
  const count = wordCounts.length;
  if (!count) return [];
  const total = Math.max(0, end - start);
  const weights = wordCounts.map((words) => Math.max(1, words | 0));
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0 || weightSum <= 0) return weights.map(() => [start, start]);
  const raw = weights.map((weight) => total * weight / weightSum);
  let durations = raw.map((seconds) => Math.min(MAX_SCREEN_SECONDS, Math.max(MIN_SCREEN_SECONDS, seconds)));
  const targetTotal = durations.reduce((sum, seconds) => sum + seconds, 0);
  const minimumTotal = count * MIN_SCREEN_SECONDS;
  if (targetTotal > total) {
    if (total >= minimumTotal && targetTotal > minimumTotal) {
      const surplus = (total - minimumTotal) / (targetTotal - minimumTotal);
      durations = durations.map((seconds) => MIN_SCREEN_SECONDS + (seconds - MIN_SCREEN_SECONDS) * surplus);
    } else {
      durations = raw;
    }
  }
  const windows = [];
  let cursor = start;
  durations.forEach((seconds, index) => {
    let windowEnd = Math.min(end, cursor + seconds);
    if (index === count - 1) windowEnd = Math.max(cursor, windowEnd);
    windows.push([cursor, windowEnd]);
    cursor = windowEnd;
  });
  return windows;
}

export function karaokeWindows(start, end, words) {
  if (!words.length) return [];
  const weights = words.map((word) => Math.max(1, String(word).length));
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const duration = Math.max(0, end - start);
  const windows = [];
  let cursor = start;
  weights.forEach((weight, index) => {
    const step = duration * weight / weightSum;
    const windowEnd = index === weights.length - 1 ? end : Math.min(end, cursor + step);
    windows.push([cursor, windowEnd]);
    cursor = windowEnd;
  });
  return windows;
}

function groupWords(words) {
  const inside = words
    .filter((word) => String(word.text || '').trim())
    .map((word) => ({ start: Number(word.start), end: Number(word.end), text: String(word.text).trim() }))
    .filter((word) => Number.isFinite(word.start) && Number.isFinite(word.end))
    .sort((a, b) => a.start - b.start);
  const cues = [];
  let current = [];
  const flush = () => {
    if (!current.length) return;
    cues.push({
      start: current[0].start,
      end: current[current.length - 1].end,
      text: current.map((word) => word.text).join(' '),
      words: current.slice(),
    });
    current = [];
  };
  for (const word of inside) {
    if (current.length) {
      const gap = word.start - current[current.length - 1].end;
      const previous = current[current.length - 1].text;
      if (gap > CUE_MAX_GAP || current.length >= MAX_WORDS) flush();
      else if (/[.!?…]$/.test(previous)) flush();
    }
    current.push(word);
  }
  flush();
  return cues;
}

export function buildScreens(segments, styleName) {
  const preset = resolveStyle(styleName);
  const screens = [];
  for (const segment of segments || []) {
    const timed = Array.isArray(segment.words) && segment.words.length ? groupWords(segment.words) : null;
    let cues;
    if (timed && timed.length) {
      cues = timed;
    } else {
      const text = normalizeText(segment.text);
      const start = Number(segment.start);
      const end = Number(segment.end);
      if (!text || !(end > start)) continue;
      const chunks = mergeShortChunks(chunkText(text), end - start);
      const windows = allocateWindows(start, end, chunks.map((chunk) => chunk.length));
      cues = chunks.map((chunk, index) => {
        const [cueStart, cueEnd] = windows[index];
        const words = karaokeWindows(cueStart, cueEnd, chunk).map(([wordStart, wordEnd], wordIndex) => ({
          start: wordStart,
          end: wordEnd,
          text: chunk[wordIndex],
        }));
        return { start: cueStart, end: cueEnd, text: chunk.join(' '), words };
      });
    }
    for (const cue of cues) {
      const text = preset.uppercase ? cue.text.toUpperCase() : cue.text;
      screens.push({
        start: cue.start,
        end: cue.end,
        text,
        words: (cue.words || []).map((word) => ({
          ...word,
          text: preset.uppercase ? String(word.text).toUpperCase() : word.text,
        })),
      });
    }
  }
  for (let index = 0; index < screens.length - 1; index += 1) {
    screens[index].end = Math.min(screens[index].end, screens[index + 1].start);
  }
  return screens.filter((screen) => screen.end > screen.start && screen.text);
}

export function screenAt(screens, time) {
  return (screens || []).find((screen) => time >= screen.start && time < screen.end) || null;
}

export function cssColor(value) {
  if (Array.isArray(value)) {
    const [r, g, b, a] = value;
    if (a == null) return `rgb(${r}, ${g}, ${b})`;
    return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
  }
  return value;
}

function roundRect(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

export function drawScreen(ctx, width, height, screen, styleName, time) {
  if (!screen) return;
  const preset = resolveStyle(styleName);
  const text = screen.text;
  let size = Math.max(12, Math.round(Math.min(width, height) * preset.font_scale));
  const maxWidth = width * 0.9;
  const fontOf = (px) => `700 ${px}px Inter, "Segoe UI", sans-serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.font = fontOf(size);
  const floor = Math.max(1, Math.floor(size * 0.85));
  while (size > floor && ctx.measureText(text).width > maxWidth) {
    size -= 1;
    ctx.font = fontOf(size);
  }
  const metrics = ctx.measureText(text);
  const textWidth = metrics.width;
  const ascent = metrics.actualBoundingBoxAscent || size * 0.8;
  const descent = metrics.actualBoundingBoxDescent || size * 0.22;
  const textHeight = ascent + descent;
  const stroke = preset.stroke_scale > 0 ? Math.max(1, Math.round(size * preset.stroke_scale)) : 0;
  const pad = preset.plate ? Math.round(size * preset.plate_padding) : Math.ceil(stroke);
  const boxW = textWidth + pad * 2;
  const boxH = textHeight + pad * 2;
  const x = Math.max(8, (width - boxW) / 2);
  let y = height * preset.anchor_y - boxH;
  y = Math.max(8, Math.min(y, height - boxH - 8));
  if (preset.plate) {
    const radius = Math.min(Math.round(size * preset.plate_radius), boxW / 2, boxH / 2);
    roundRect(ctx, x, y, boxW, boxH, radius);
    ctx.fillStyle = cssColor(preset.plate_fill);
    ctx.fill();
  }
  const tx = x + pad;
  const ty = y + pad - (metrics.actualBoundingBoxAscent ? 0 : size * 0.05);
  const paint = (piece, cursor, fill) => {
    if (preset.shadow) {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.66)';
      ctx.shadowBlur = Math.max(2, size * 0.08);
      ctx.shadowOffsetX = Math.max(2, size * 0.04);
      ctx.shadowOffsetY = Math.max(2, size * 0.06);
    } else {
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
    }
    if (stroke) {
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      ctx.lineWidth = stroke * 2;
      ctx.strokeStyle = cssColor(preset.stroke_fill);
      ctx.strokeText(piece, cursor, ty);
    }
    ctx.fillStyle = fill;
    ctx.fillText(piece, cursor, ty);
    ctx.shadowColor = 'transparent';
  };
  if (preset.karaoke && screen.words && screen.words.length > 1) {
    const space = ctx.measureText(' ').width;
    let cursor = tx;
    const active = screen.words.findIndex((word) => time >= word.start && time < word.end);
    screen.words.forEach((word, index) => {
      const fill = index === active ? cssColor(preset.highlight_fill || [255, 226, 0]) : cssColor(preset.fill);
      paint(word.text, cursor, fill);
      cursor += ctx.measureText(word.text).width + space;
    });
    return;
  }
  paint(text, tx, cssColor(preset.fill));
}
