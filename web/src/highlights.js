/**
 * Highlight selection ported from luna/clipper/highlights.py (AGPL-3.0-or-later).
 * The model sees numbered transcript segments and answers with segment numbers.
 */

export const MIN_CLIP_SECONDS = 15;
export const MAX_CLIP_SECONDS = 60;
const WINDOW_CHARS = 40_000;
const WINDOW_OVERLAP_SEGMENTS = 8;
const ATTEMPTS = 3;
const LEAD_IN = 0.15;
const TAIL_OUT = 0.35;
const SNAP_SEGMENTS = 3;
const SNAP_MAX_GAP = 2.5;

export const PROMPT = `You select the strongest moments from a video transcript and turn them into standalone short vertical clips.

{context}Each transcript line is a segment: its number, its start time, then what was said.

Pick the {count} strongest moments, not the {count} most evenly spaced ones. Coverage is worthless when the clip is weak on its own; a viewer scrolls past in two seconds.

A clip earns a high score when:
- it opens on a hook a stranger understands at once: a claim, a hard number, a question, a conflict, a promise, a surprise;
- it carries one complete idea, answer, story or punchline and ends after it lands, not mid-thought;
- it makes sense with no surrounding context, so every name and reference inside it is explained or readable on its own;
- it is concrete: money, numbers, places, steps, names instead of vague talk.

Take points away when:
- the speaker greets, introduces himself or the channel, or announces the topic ("в этом видео", "привет, меня зовут", "сегодня поговорим");
- it is small talk, filler, an ad read, a like and subscribe reminder, or a link in the description;
- the same point is repeated twice inside the clip;
- the clip starts or ends in the middle of a sentence. Auto-captions split lines wherever they fit, so if the chosen first line starts mid-thought, take the line before it too, and if the last line stops mid-thought, take the line after it.

Length: {low} to {high} seconds, counted from the first line's time to the next line after the last one. Clips must not overlap.
{language_instruction}

Answer with JSON only, in this shape:
{"clips": [{"first": <segment number>, "last": <segment number>, "score": <0-100>, "title": "...", "caption": "..."}]}

Transcript:
{lines}
`;

export const RERANK_PROMPT = `You rank candidate clips cut from one video and keep the best {keep}.

{context}What makes a clip strong: it opens on a hook a stranger understands at once, carries one complete idea and ends after it lands. What makes it weak: greetings, channel intros, topic announcements, small talk, ad reads, subscribe reminders, starting or ending mid-sentence. Concrete numbers, money, places and steps beat vague talk.

Candidates, one per line: id | time range | model title | opening words.
{candidates}

Reply with JSON only:
{"picks": [{"id": <candidate id>, "score": <0-100>, "reason": "<short why>"}]}

Return exactly {keep} picks ordered best first, using only the ids listed above.
`;

export const TOPUP_PROMPT = `You previously selected {have} valid clip(s) from this transcript, so we still need {need} more non-overlapping clip(s).

{context}Already selected time ranges (DO NOT repeat or overlap these):
{picked}

Pick {ask} NEW clips from the unused parts of the transcript. Hold the same bar as the first pass: a stranger must understand the hook in the first seconds, one complete idea, and no greetings, ads or topic announcements. Each clip {low} to {high} seconds, non-overlapping, scored 0-100.
{language_instruction}

Answer with JSON only, in this shape:
{"clips": [{"first": <segment number>, "last": <segment number>, "score": <0-100>, "title": "...", "caption": "..."}]}

Transcript:
{lines}
`;

const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}️⭐⭕⬛⬜⤴⤵]/gu;
const HASHTAG = /(?<!\w)#\w+/g;
const DASH = /\s*[—–]\s*/g;
const TERMINAL = ['.', '!', '?', '…', '。'];
const JUNK = /^(?:\[?(?:музыка|аплодисменты|смех|закадровый смех|music|applause|laughter)\]?)$|субтитры\s+(?:сделал|создавал|подготовил|редактор)|продолжение\s+следует|подписывайтесь\s+на\s+канал|спасибо\s+за\s+просмотр/i;
const SENTENCE_END = /[.!?…。]+(?=\s|$)/;

export function clipLanguageInstruction(lang) {
  const resolved = String(lang || 'en').toLowerCase().startsWith('ru') ? 'ru' : 'en';
  if (resolved === 'ru') {
    return (
      'Write every clip title (at most 8 words) and caption (1-2 plain sentences, ' +
      'no hashtags, no emoji) strictly in natural, engaging Russian. Even if parts ' +
      'of the transcript are in another language or non-Latin script, translate and ' +
      'adapt the title and caption cleanly into natural Russian.'
    );
  }
  return (
    'Write every clip title (at most 8 words) and caption (1-2 plain sentences, ' +
    'no hashtags, no emoji) strictly in natural English. Even if parts of the ' +
    'transcript are in another language or non-Latin script, translate and adapt ' +
    'the title and caption cleanly into natural English.'
  );
}

export function formatContext(context) {
  if (!context) return '';
  const lines = [];
  const title = String(context.title || '').trim();
  const channel = String(context.channel || '').trim();
  const description = String(context.description || '').trim();
  if (title) lines.push(`Video: "${title}"`);
  if (channel) lines.push(`Channel: ${channel}`);
  if (description) lines.push(`Description: ${description.slice(0, 300)}`);
  return lines.length ? `${lines.join('\n')}\n\n` : '';
}

export function cleanCaption(caption) {
  if (!caption) return '';
  let text = String(caption).replace(EMOJI, '');
  text = text.replace(HASHTAG, '');
  text = text.replace(DASH, ', ');
  text = text.replace(/([!?.,;:]),/g, '$1');
  text = text.replace(/\s+/g, ' ').trim();
  return text.replace(/^[,;:\s]+|[,;:\s]+$/g, '');
}

function isJunk(text) {
  const cleaned = String(text || '').split(/\s+/).filter(Boolean).join(' ');
  if (!cleaned || !/[\p{L}\p{N}_]/u.test(cleaned)) return true;
  if (cleaned.length > 140) return false;
  return JUNK.test(cleaned);
}

function endsSentence(text) {
  const trimmed = String(text || '').trimEnd();
  return TERMINAL.some((mark) => trimmed.endsWith(mark));
}

function formatTs(seconds) {
  const safe = Math.max(0, seconds);
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${secs.toFixed(1).padStart(4, '0')}`;
}

function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (_, key) => (values[key] == null ? '' : String(values[key])));
}

export function parseClips(raw) {
  const first = String(raw).indexOf('{');
  const last = String(raw).lastIndexOf('}');
  if (first < 0 || last < first) throw new Error(`no JSON object in the reply: ${String(raw).slice(0, 200)}`);
  const clips = JSON.parse(raw.slice(first, last + 1)).clips;
  if (!Array.isArray(clips)) throw new Error('the reply has no clips list');
  return clips.filter((clip) => clip && typeof clip === 'object');
}

export function parsePicks(raw) {
  const first = String(raw).indexOf('{');
  const last = String(raw).lastIndexOf('}');
  if (first < 0 || last < first) throw new Error(`no JSON object in the reply: ${String(raw).slice(0, 200)}`);
  const picks = JSON.parse(raw.slice(first, last + 1)).picks;
  if (!Array.isArray(picks)) throw new Error('the reply has no picks list');
  return picks.filter((pick) => pick && typeof pick === 'object');
}

function windowsOf(segments) {
  const windows = [];
  let start = 0;
  while (start < segments.length) {
    let size = 0;
    let end = start;
    while (end < segments.length && (end === start || size + segments[end].text.length + 16 <= WINDOW_CHARS)) {
      size += segments[end].text.length + 16;
      end += 1;
    }
    windows.push([start, end]);
    if (end >= segments.length) break;
    start = Math.max(start + 1, end - WINDOW_OVERLAP_SEGMENTS);
  }
  return windows;
}

function trimToSentenceStart(segments, first, start, end) {
  const segment = segments[first];
  const text = String(segment.text);
  const length = segment.end - segment.start;
  if (length <= 0 || !text) return start;
  const match = SENTENCE_END.exec(text);
  if (!match) return start;
  const offset = match.index + match[0].length;
  const ratio = offset / Math.max(1, text.length);
  if (ratio > 0.7) return start;
  const trimmed = segment.start + length * ratio;
  if (end - trimmed < MIN_CLIP_SECONDS * 0.7) return start;
  return Math.max(start, trimmed);
}

function trimToSentenceEnd(segments, last, start, end) {
  const segment = segments[last];
  const text = String(segment.text);
  const length = segment.end - segment.start;
  if (length <= 0 || !text) return end;
  const match = SENTENCE_END.exec(text);
  if (!match) return end;
  const offset = match.index + match[0].length;
  const ratio = offset / Math.max(1, text.length);
  if (ratio < 0.25) return end;
  const trimmed = segment.start + length * ratio;
  if (trimmed - start < MIN_CLIP_SECONDS * 0.7) return end;
  return Math.min(end, trimmed + TAIL_OUT);
}

export function toHighlight(clip, segments, windowStart, windowStop, duration, snapSentences = false) {
  let first;
  let last;
  try {
    first = Number.parseInt(clip.first, 10);
    last = Number.parseInt(clip.last, 10);
  } catch {
    return null;
  }
  if (!Number.isFinite(first) || !Number.isFinite(last)) return null;
  first = Math.max(first, windowStart);
  last = Math.min(last, windowStop - 1);
  if (first > last) return null;
  if (segments[last].end - segments[first].start > MAX_CLIP_SECONDS) {
    const fits = [];
    for (let i = first; i <= last; i += 1) {
      if (segments[i].end - segments[first].start <= MAX_CLIP_SECONDS) fits.push(i);
    }
    const ends = fits.filter((i) => /[.!?。]$/.test(String(segments[i].text).trimEnd()));
    const pool = ends.length ? ends : fits;
    last = pool.length ? pool[pool.length - 1] : first;
  }
  while (segments[last].end - segments[first].start < MIN_CLIP_SECONDS) {
    if (last + 1 < segments.length && segments[last + 1].end - segments[first].start <= MAX_CLIP_SECONDS) {
      last += 1;
    } else if (first > 0 && segments[last].end - segments[first - 1].start <= MAX_CLIP_SECONDS) {
      first -= 1;
    } else {
      break;
    }
  }
  if (snapSentences) {
    for (let step = 0; step < SNAP_SEGMENTS; step += 1) {
      if (first <= Math.max(windowStart, 0)) break;
      const previous = segments[first - 1];
      if (endsSentence(previous.text)) break;
      if (segments[first].start - previous.end > SNAP_MAX_GAP) break;
      if (segments[last].end - previous.start > MAX_CLIP_SECONDS) break;
      first -= 1;
    }
    for (let step = 0; step < SNAP_SEGMENTS; step += 1) {
      if (last + 1 >= segments.length || last + 1 >= windowStop) break;
      if (endsSentence(segments[last].text)) break;
      if (segments[last + 1].start - segments[last].end > SNAP_MAX_GAP) break;
      if (segments[last + 1].end - segments[first].start > MAX_CLIP_SECONDS) break;
      last += 1;
    }
  }
  let start = Math.max(0, segments[first].start - LEAD_IN);
  if (first > 0 && segments[first - 1].end <= segments[first].start) {
    start = Math.max(start, segments[first - 1].end);
  }
  let end = segments[last].end + TAIL_OUT;
  if (last + 1 < segments.length && segments[last + 1].start >= segments[last].end) {
    end = Math.min(end, segments[last + 1].start);
  }
  if (snapSentences) {
    start = trimToSentenceStart(segments, first, start, end);
    end = trimToSentenceEnd(segments, last, start, end);
  }
  if (duration) end = Math.min(end, duration);
  let score = 50;
  const parsedScore = Number(clip.score);
  if (Number.isFinite(parsedScore)) score = Math.max(0, Math.min(100, Math.round(parsedScore)));
  const title = cleanCaption(clip.title) || 'Highlight';
  return {
    start_time: Math.round(start * 100) / 100,
    end_time: Math.round(end * 100) / 100,
    score,
    title,
    caption: cleanCaption(clip.caption) || title,
  };
}

export function dropOverlaps(highlights) {
  const kept = [];
  const ordered = [...highlights].sort((a, b) => b.score - a.score);
  for (const item of ordered) {
    const length = item.end_time - item.start_time;
    const clashes = kept.some((other) => {
      const overlap = Math.min(item.end_time, other.end_time) - Math.max(item.start_time, other.start_time);
      const shorter = Math.min(length, other.end_time - other.start_time);
      return overlap > 0.5 * shorter;
    });
    if (!clashes) kept.push(item);
  }
  return kept;
}

function hasUnusedSpan(highlights, duration) {
  if (!highlights.length) return duration >= MIN_CLIP_SECONDS;
  let cursor = 0;
  for (const item of [...highlights].sort((a, b) => a.start_time - b.start_time)) {
    if (item.start_time - cursor >= MIN_CLIP_SECONDS) return true;
    cursor = Math.max(cursor, item.end_time);
  }
  return duration - cursor >= MIN_CLIP_SECONDS;
}

function excerpt(highlight, segments, limit = 16) {
  const words = [];
  for (const segment of segments) {
    if (segment.end <= highlight.start_time) continue;
    if (segment.start >= highlight.end_time) break;
    words.push(...String(segment.text).split(/\s+/));
    if (words.length >= limit) break;
  }
  return words.slice(0, limit).join(' ');
}

function formatWindow(segments, start, stop) {
  const lines = [];
  for (let i = start; i < stop; i += 1) {
    lines.push(`${i} [${formatTs(segments[i].start)}] ${segments[i].text}`);
  }
  return lines.join('\n');
}

async function askModel(prompt, llm, parser) {
  let error = null;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    try {
      const raw = await llm(prompt);
      return parser(raw);
    } catch (err) {
      error = err;
    }
  }
  throw new Error(`The AI model could not pick clips: ${error?.message || error}`);
}

function prepareSegments(transcript) {
  const cleaned = [];
  for (const source of transcript.segments || []) {
    const text = String(source.text || '').split(/\s+/).filter(Boolean).join(' ');
    if (!text) continue;
    const segment = { start: Number(source.start), end: Number(source.end), text };
    if (!Number.isFinite(segment.start) || !Number.isFinite(segment.end)) continue;
    if (isJunk(segment.text)) continue;
    if (cleaned.length && segment.text.length >= 40 && cleaned[cleaned.length - 1].text === segment.text) continue;
    cleaned.push(segment);
  }
  return cleaned;
}

/**
 * @param {object} transcript segments plus optional duration
 * @param {{ numClips?: number, clipLanguage?: string, context?: object, llm: (prompt: string) => Promise<string>, snapSentences?: boolean, rerank?: boolean }} options
 */
export async function getHighlights(transcript, options) {
  const llm = options.llm;
  const numClips = options.numClips || 3;
  const langRule = clipLanguageInstruction(options.clipLanguage);
  const contextText = formatContext(options.context);
  const segments = prepareSegments(transcript);
  if (!segments.length) return { highlights: [] };
  const duration = Number(transcript.duration) || segments[segments.length - 1].end;
  const windows = windowsOf(segments);
  const target = Math.min(numClips, Math.max(1, Math.floor(duration / MIN_CLIP_SECONDS)));
  const wanted = numClips + 2;
  const found = [];
  const succeeded = [];
  let error = null;

  for (const [windowStart, windowStop] of windows) {
    const span = segments[windowStop - 1].end - segments[windowStart].start;
    const count = windows.length === 1
      ? wanted
      : Math.min(10, Math.max(2, Math.ceil(wanted * span / Math.max(duration, 1))));
    const lines = formatWindow(segments, windowStart, windowStop);
    const prompt = fill(PROMPT, {
      count,
      low: MIN_CLIP_SECONDS.toFixed(0),
      high: MAX_CLIP_SECONDS.toFixed(0),
      language_instruction: langRule,
      context: contextText,
      lines,
    });
    try {
      const clips = await askModel(prompt, llm, parseClips);
      succeeded.push([windowStart, windowStop]);
      for (const clip of clips) {
        const highlight = toHighlight(clip, segments, windowStart, windowStop, duration, options.snapSentences);
        if (highlight) found.push(highlight);
      }
    } catch (err) {
      error = err;
    }
  }

  if (!found.length && error) throw error;
  let highlights = dropOverlaps(found);

  if (highlights.length > 0 && highlights.length < target && succeeded.length && hasUnusedSpan(highlights, duration)) {
    for (const [windowStart, windowStop] of succeeded) {
      const missing = target - highlights.length;
      if (missing <= 0) break;
      const picked = [...highlights]
        .sort((a, b) => a.start_time - b.start_time)
        .map((item) => `- ${formatTs(item.start_time)} - ${formatTs(item.end_time)}: ${item.title || 'Highlight'}`)
        .join('\n');
      const prompt = fill(TOPUP_PROMPT, {
        have: highlights.length,
        need: missing,
        ask: Math.min(10, missing + 1),
        picked,
        low: MIN_CLIP_SECONDS.toFixed(0),
        high: MAX_CLIP_SECONDS.toFixed(0),
        language_instruction: langRule,
        context: contextText,
        lines: formatWindow(segments, windowStart, windowStop),
      });
      try {
        const extra = await askModel(prompt, llm, parseClips);
        for (const clip of extra) {
          const highlight = toHighlight(clip, segments, windowStart, windowStop, duration, options.snapSentences);
          if (highlight) found.push(highlight);
        }
        highlights = dropOverlaps(found);
      } catch {
        /* one failed top-up does not discard the clips we already have */
      }
    }
  }

  if (options.rerank !== false && highlights.length > numClips) {
    highlights = await rerank(highlights, segments, numClips, llm, contextText);
  }
  return { highlights };
}

async function rerank(highlights, segments, numClips, llm, contextText) {
  const candidates = highlights
    .map((item, index) => (
      `${index}. ${formatTs(item.start_time)}-${formatTs(item.end_time)} | ${String(item.title || '').slice(0, 70)} | ${excerpt(item, segments)}`
    ))
    .join('\n');
  const prompt = fill(RERANK_PROMPT, {
    keep: numClips,
    context: contextText,
    candidates,
  });
  let picks;
  try {
    picks = await askModel(prompt, llm, parsePicks);
  } catch {
    return highlights;
  }
  const ordered = [];
  const used = new Set();
  for (const pick of picks) {
    const index = Number.parseInt(pick.id, 10);
    if (!Number.isInteger(index) || index < 0 || index >= highlights.length || used.has(index)) continue;
    used.add(index);
    const item = { ...highlights[index] };
    const score = Number(pick.score);
    if (Number.isFinite(score)) item.score = Math.max(0, Math.min(100, Math.round(score)));
    ordered.push(item);
  }
  if (!ordered.length) return highlights;
  const rest = highlights.filter((_, index) => !used.has(index));
  return ordered.slice(0, Math.max(1, numClips)).concat(rest);
}
